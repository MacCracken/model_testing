// The provider side's edges: a client list that does not resolve as written (two treatments on one
// client, a client that is not there), the arms' own time limit, endpoint addresses given in
// their shorter forms, the `.env` file as a shell would read it and where it is looked for, the
// version stamp taken from the checkout, and the preflight's check of the anchors cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// A key and an endpoint set before the registry loads, and (below) a provider whose key no .env
// holds, so the cases do not depend on the machine's own settings.
process.env.OPENAI_API_KEY = "sk-test";
process.env.LOCAL_ENDPOINTS = "fixes-ep=http://127.0.0.1:9/v1";
const { parseClientSpec, resolveClients, unresolvedClients, describeUnresolved, buildClient, parseLocalEndpoints, unreadLocalEndpoints, endpointUrl, keyEnvFor, PROVIDERS } = await import("../src/providers/index.js");
const { parseEnvText, envFilePath, PROJECT_ROOT } = await import("../src/util.js");
const { benchVersions, describeCommit } = await import("../src/version.js");
const { preflight, checkAnchors } = await import("../src/preflight.js");

const SUFFIXES = ["@skill:preload", "@agents:required", "@stress:flaky", "@constraints:medium", "@format:work", "@effort:high", "@confidence", "@abstain", "@perturb:typos"];

test("two treatments on one client are refused in either order, and a single one still parses", () => {
  let pairs = 0;
  for (const a of SUFFIXES) for (const b of SUFFIXES) {
    if (a === b) continue;
    pairs += 1;
    assert.throws(() => parseClientSpec(`local:m${a}${b}`), /one variant per client/, `local:m${a}${b}`);
  }
  assert.equal(pairs, 72);
  // The orders the peeling used to let through: the second treatment was dropped without a word.
  assert.throws(() => resolveClients("local:m@stress:flaky@skill:preload"), /one variant per client/, "ran as local:m@skill:preload");
  assert.throws(() => resolveClients("local:m@confidence@effort:high"), /one variant per client/);
  assert.throws(() => resolveClients("local:m@perturb:typos@abstain"), /one variant per client/);
  for (const s of SUFFIXES) assert.equal(resolveClients(`local:m${s}`)[0].name, `local:m${s}`);
  // An "@" or a ":" inside the model id is not a suffix.
  assert.deepEqual(parseClientSpec("vllm:ckpt@step-1000@abstain"), { provider: "vllm", model: "ckpt@step-1000", abstain: "half" });
  assert.deepEqual(parseClientSpec("local:hf.co/org/model:Q4_K_M@confidence"), { provider: "local", model: "hf.co/org/model:Q4_K_M", confidence: "asked" });
});

test("unresolvedClients names every client resolveClients leaves out, with the reason", () => {
  PROVIDERS.keyless = { baseUrl: "http://127.0.0.1:9/v1/chat/completions", auth: (key) => `Bearer ${key}`, models: ["big"] };
  const spec = "openai:gpt-4o-mini,keyless:big,nowhere:ckpt-1200,opnai:gpt-4o,OpenAI:gpt-4o-mini,fixes-ep,fixes-ep:ckpt,local:foo@abstain,local";
  assert.deepEqual(resolveClients(spec).map((c) => c.name).slice(0, 3), ["openai:gpt-4o-mini", "fixes-ep:ckpt", "local:foo@abstain"], "the rest are dropped in silence");
  const missing = unresolvedClients(spec);
  assert.deepEqual(missing.map((u) => u.spec), ["keyless:big", "nowhere:ckpt-1200", "opnai:gpt-4o", "OpenAI:gpt-4o-mini", "fixes-ep"]);
  assert.equal(missing[0].why, "KEYLESS_API_KEY is not set");
  assert.match(missing[1].why, /^unknown provider "nowhere" — not a built-in provider or a LOCAL_ENDPOINTS name \(openai, .*fixes-ep.*\)$/);
  assert.match(missing[2].why, /^unknown provider "opnai"/);
  assert.equal(missing[3].why, 'unknown provider "OpenAI" — provider names are lower-case: openai');
  assert.equal(missing[4].why, "fixes-ep has no default models — name one as fixes-ep:<model>");
  assert.deepEqual(describeUnresolved(missing.slice(0, 1)), ["keyless:big: KEYLESS_API_KEY is not set"]);
  // Everything resolves: nothing to say. A variant is judged by its base; the other shapes of a spec are read too.
  assert.deepEqual(unresolvedClients("openai:gpt-4o-mini,local:m@effort:low,local"), []);
  assert.deepEqual(unresolvedClients(["openai:gpt-4o-mini", { provider: "keyless", model: "x" }]), [{ spec: "keyless:x", why: "KEYLESS_API_KEY is not set" }]);
  assert.deepEqual(unresolvedClients("keyless:x@abstain"), [{ spec: "keyless:x@abstain", why: "KEYLESS_API_KEY is not set" }]);
  assert.deepEqual(unresolvedClients(""), []);
  assert.deepEqual(unresolvedClients(null), []);
  assert.equal(keyEnvFor("claude-code"), "ANTHROPIC_API_KEY");
  assert.equal(keyEnvFor("deepseek"), "DEEPSEEK_API_KEY");
});

test("an arm's time limit is ARM_TIMEOUT_MS, per trial, and not the per-request BENCH_TIMEOUT_MS", () => {
  const arms = [["thoth", "default"], ["pi", "openai/gpt-4o-mini"], ["codex", "gpt-5.4-mini"], ["codex-mcp", "gpt-5.4-mini"], ["claude-code", "claude-haiku-4-5"], ["claude-code-mcp", "claude-haiku-4-5"]];
  const before = { arm: process.env.ARM_TIMEOUT_MS, bench: process.env.BENCH_TIMEOUT_MS, key: process.env.ANTHROPIC_API_KEY };
  try {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    process.env.BENCH_TIMEOUT_MS = "45000";
    delete process.env.ARM_TIMEOUT_MS;
    for (const [provider, model] of arms) assert.equal(buildClient({ provider, model }).timeoutMs, 300_000, `${provider}: five minutes by default, whatever the request timeout`);
    assert.equal(buildClient({ provider: "local", model: "m" }).timeoutMs, 45_000, "a model endpoint still takes the request timeout");
    process.env.ARM_TIMEOUT_MS = "900000";
    for (const [provider, model] of arms) assert.equal(buildClient({ provider, model }).timeoutMs, 900_000, provider);
    assert.equal(buildClient({ provider: "local", model: "m" }).timeoutMs, 45_000);
    process.env.ARM_TIMEOUT_MS = "soon";
    assert.equal(buildClient({ provider: "thoth", model: "default" }).timeoutMs, 300_000, "a value that is not a number is the default");
  } finally {
    for (const [k, v] of [["ARM_TIMEOUT_MS", before.arm], ["BENCH_TIMEOUT_MS", before.bench], ["ANTHROPIC_API_KEY", before.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("an endpoint's address may be the server's root, its /v1 or the full route, with or without a scheme", () => {
  const route = "http://192.168.1.50:11434/v1/chat/completions";
  for (const given of ["http://192.168.1.50:11434", "http://192.168.1.50:11434/", "http://192.168.1.50:11434/v1", "http://192.168.1.50:11434/v1/", route, "192.168.1.50:11434", "192.168.1.50:11434/v1"]) assert.equal(endpointUrl(given), route, given);
  assert.equal(endpointUrl("https://models.example.com/v1"), "https://models.example.com/v1/chat/completions");
  assert.equal(endpointUrl("localhost:8000"), "http://localhost:8000/v1/chat/completions");
  for (const bad of ["", "   ", "not a url", "ftp://host/v1", null]) assert.equal(endpointUrl(bad), null, String(bad));
  // LOCAL_ENDPOINTS: a part without a scheme used to be skipped without a word.
  assert.deepEqual(parseLocalEndpoints("vllm=127.0.0.1:8000/v1; mlx = http://127.0.0.1:8080 ;broken;x=ftp://h"), { vllm: "http://127.0.0.1:8000/v1/chat/completions", mlx: "http://127.0.0.1:8080/v1/chat/completions" });
  // What still cannot be read is named, and an unknown provider's reason carries it.
  assert.deepEqual(unreadLocalEndpoints("vllm=127.0.0.1:8000/v1; mlx = http://127.0.0.1:8080 ;broken;x=ftp://h;;"), ["broken", "x=ftp://h"]);
  assert.deepEqual(unreadLocalEndpoints(""), []);
  const before = process.env.LOCAL_ENDPOINTS;
  try {
    process.env.LOCAL_ENDPOINTS = "ghost http://127.0.0.1:8000/v1";
    assert.match(unresolvedClients("ghost:ckpt")[0].why, /unknown provider "ghost" — .*; LOCAL_ENDPOINTS has a part that could not be read: "ghost http:\/\/127\.0\.0\.1:8000\/v1"$/);
  } finally { if (before === undefined) delete process.env.LOCAL_ENDPOINTS; else process.env.LOCAL_ENDPOINTS = before; }
  // OLLAMA_BASE_URL goes through the same reading (the registry is built at load, so in a child).
  const child = (url) => spawnSync(process.execPath, ["--input-type=module", "-e", `const { PROVIDERS } = await import(${JSON.stringify(join(root, "src/providers/index.js"))}); console.log(PROVIDERS.local.baseUrl);`], { cwd: root, encoding: "utf8", env: { ...process.env, OLLAMA_BASE_URL: url } }).stdout.trim();
  assert.equal(child("http://192.168.1.50:11434/v1"), route, "the client used to post to …/v1 itself");
  assert.equal(child("http://192.168.1.50:11434"), route);
  assert.equal(child(route), route);
  assert.equal(PROVIDERS.local.baseUrl.endsWith("/v1/chat/completions"), true);
});

test("the .env file is read as a shell would source it: export, quotes, trailing comments; values stay literal", () => {
  const env = parseEnvText([
    "# keys",
    "export OPENAI_API_KEY=sk-exported",
    "GROQ_API_KEY=gsk-abc # my groq key",
    'ANTHROPIC_API_KEY="sk-ant-quoted" # work key',
    "BENCH_TIMEOUT_MS=300000\t# five minutes",
    "A=b=c",
    "Q='has # inside'",
    "URL=http://h/x#frag",
    "HASH=abc#def",
    'OPEN="unclosed',
    "EMPTY=",
    "  export   LOCAL_ENDPOINTS=vllm=http://127.0.0.1:8000/v1;mlx=http://127.0.0.1:8080/v1   # two servers",
    "THOTH_CMD=ssh -n arch cd ~/Repos/thoth && ~/.local/bin/thoth",
    "PCT=sk-%41bc",
    'CMD="sh -c \\"echo hi\\" now" # a quoted command that quotes inside itself',
    "no equals sign",
    "",
  ].join("\r\n"));
  assert.deepEqual(env, {
    OPENAI_API_KEY: "sk-exported",          // was a variable named "export OPENAI_API_KEY"
    GROQ_API_KEY: "gsk-abc",                // the note went out as part of the bearer token
    ANTHROPIC_API_KEY: "sk-ant-quoted",     // kept its quotes and the note
    BENCH_TIMEOUT_MS: "300000",             // was not a number, so the default applied unnoticed
    A: "b=c",
    Q: "has # inside",
    URL: "http://h/x#frag",
    HASH: "abc#def",
    OPEN: '"unclosed',
    EMPTY: "",
    LOCAL_ENDPOINTS: "vllm=http://127.0.0.1:8000/v1;mlx=http://127.0.0.1:8080/v1",
    THOTH_CMD: "ssh -n arch cd ~/Repos/thoth && ~/.local/bin/thoth",
    PCT: "sk-%41bc",
    CMD: 'sh -c \\"echo hi\\" now',
  });
});

test("the .env read is the working directory's, else the checkout's own", () => {
  assert.equal(resolve(PROJECT_ROOT), resolve(root));
  const elsewhere = mkdtempSync(join(tmpdir(), "hb-cwd-"));
  const env = {}; // as a command sees it; this file itself runs under the test runner, where no .env is read
  assert.equal(envFilePath({ cwd: elsewhere, root, env, exists: (p) => p === join(elsewhere, ".env") }), join(elsewhere, ".env"), "a .env where the command was started wins");
  assert.equal(envFilePath({ cwd: elsewhere, root, env, exists: () => false }), join(root, ".env"), "none there: the checkout's (nothing was read before)");
  assert.equal(envFilePath({ cwd: root, root, env, exists: () => true }), join(root, ".env"));
  // BENCH_ENV_FILE names another file, and an empty value means none.
  assert.equal(envFilePath({ cwd: elsewhere, root, env: { BENCH_ENV_FILE: "ci.env" }, exists: () => true }), join(elsewhere, "ci.env"));
  assert.equal(envFilePath({ cwd: root, root, env: { BENCH_ENV_FILE: "" }, exists: () => true }), null);
  // Under Node's test runner none is read unless one is named: a test never picks up the developer's keys.
  assert.equal(envFilePath({ cwd: root, root, env: { NODE_TEST_CONTEXT: "child-v8" }, exists: () => true }), null);
  assert.equal(envFilePath({ cwd: root, root, env: { NODE_TEST_CONTEXT: "child-v8", BENCH_ENV_FILE: ".env" }, exists: () => true }), join(root, ".env"));
});

test("a BENCH_ENV_FILE that names a file which cannot be read says so, once, on stderr — and the default .env stays optional", () => {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "hb-env-"))); // as the child's own cwd reads
  writeFileSync(join(elsewhere, "ci.env"), "DEMO_API_KEY=from-ci-env\n");
  // A bare environment: only what the case names. The child loads the file twice over (env.js, then envValue).
  const child = (env) => spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(join(root, "src/env.js"))}); const { loadEnvFile, envValue } = await import(${JSON.stringify(join(root, "src/util.js"))}); loadEnvFile(); console.log(JSON.stringify({ keys: Object.keys(loadEnvFile()), demo: envValue("DEMO_API_KEY", null) }));`], { cwd: elsewhere, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  // A typo, or a name that is relative to another directory: the run went on with no keys and no
  // LOCAL_ENDPOINTS, and the only symptom was "<KEY> is not set" with the key sitting in the file.
  const typo = child({ BENCH_ENV_FILE: "c1.env" });
  assert.equal(typo.status, 0, typo.stderr);
  assert.deepEqual(JSON.parse(typo.stdout), { keys: [], demo: null }, "the run goes on without it, as before");
  assert.equal(typo.stderr, `BENCH_ENV_FILE: cannot read ${join(elsewhere, "c1.env")} (ENOENT) — no env file loaded\n`, "one line, with the path it was looked for at");
  // The file that is there is read without a word; so is "none" (what the tests' children pass), and a missing default .env.
  const named = child({ BENCH_ENV_FILE: "ci.env" });
  assert.deepEqual([JSON.parse(named.stdout), named.stderr], [{ keys: ["DEMO_API_KEY"], demo: "from-ci-env" }, ""]);
  const none = child({ BENCH_ENV_FILE: "" });
  assert.deepEqual([JSON.parse(none.stdout), none.stderr], [{ keys: [], demo: null }, ""]);
  const noDefault = child({ NODE_TEST_CONTEXT: "child-v8" });
  assert.deepEqual([JSON.parse(noDefault.stdout), noDefault.stderr], [{ keys: [], demo: null }, ""]);
  // A directory is not a file either.
  assert.match(child({ BENCH_ENV_FILE: "." }).stderr, /^BENCH_ENV_FILE: cannot read .* \(EISDIR\) — no env file loaded\n$/);
});

test("the version stamp is this checkout's commit wherever the process stands, and says when the code is not that commit", () => {
  const head = (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return null; } })();
  // From another directory — one that is no repository: the stamp used to be null there, and
  // another project's commit from inside that project.
  const elsewhere = mkdtempSync(join(tmpdir(), "hb-cwd-"));
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", `const { benchVersions } = await import(${JSON.stringify(join(root, "src/version.js"))}); console.log(JSON.stringify(benchVersions()));`], { cwd: elsewhere, encoding: "utf8" });
  const v = JSON.parse(out.stdout);
  assert.equal(v.git, head);
  assert.equal(v.bench, benchVersions().bench);
  assert.deepEqual(Object.keys(v), ["bench", "git", "dirty", "scorers", "node", "harness"]);
  // Dirty is about what a run's behaviour comes from — code, playbooks, tables — not the docs, nor the frozen reference rows.
  const changed = head === null ? null : execFileSync("git", ["status", "--porcelain", "--", "src", "webserver", "skills", "models", "gates", "package.json", ":(exclude)models/reference"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().length > 0;
  assert.equal(v.dirty, changed, "true or false under git, null without it");
  // A directory git knows nothing of: no commit, and no claim about its state.
  const bare = benchVersions({ root: elsewhere });
  assert.deepEqual([bare.git, bare.dirty, bare.scorers], [null, null, null]);
  assert.equal(describeCommit({ git: "4505c40", dirty: true }), "4505c40+dirty");
  assert.equal(describeCommit({ git: "4505c40", dirty: false }), "4505c40");
  assert.equal(describeCommit({ git: "4505c40" }), "4505c40", "a run saved before the flag: unknown, shown as the commit");
  assert.equal(describeCommit({ git: null }), null);
});

test("the preflight refuses a run whose anchor sets are not in the cache, before any row is written", async () => {
  const checkClient = async () => ({ ok: true, note: "answered in 0.1 s" });
  const tasks = [{ name: "gsm8k", source: "public" }, { name: "ifeval", source: "public" }, { name: "bfclsimple", source: "public" }, { name: "wordmath4" }];
  const fresh = await preflight({ clients: [{ name: "local:m" }], tasks }, { checkClient, cached: (name) => name === "ifeval" });
  assert.equal(fresh.ok, false);
  assert.deepEqual(fresh.problems, ["the anchors cache: gsm8k, bfclsimple not fetched — run: node src/cli.js anchors fetch gsm8k,bfclsimple"]);
  const ready = await preflight({ clients: [{ name: "local:m" }], tasks }, { checkClient, cached: () => true });
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.checked.at(-1), { what: "the anchors cache", ok: true, sets: ["gsm8k", "ifeval", "bfclsimple"], missing: [], note: "gsm8k, ifeval, bfclsimple fetched" });
  // No anchor selected: nothing is asked, and nothing is said.
  const own = await preflight({ clients: [{ name: "local:m" }], tasks: [{ name: "wordmath4" }] }, { checkClient, cached: () => false });
  assert.equal(own.ok, true);
  assert.deepEqual(own.checked.map((c) => c.what), ["local:m"]);
  assert.equal(checkAnchors([{ name: "wordmath4" }, { name: "homemade", source: "public" }]), null, "a public task with no set of that name is not judged");
  // The real cache test, against an empty directory.
  const before = process.env.ANCHORS_DIR;
  try {
    process.env.ANCHORS_DIR = mkdtempSync(join(tmpdir(), "hb-anchors-"));
    const empty = await preflight({ clients: [], tasks: [{ name: "gsm8k", source: "public" }] }, { checkClient });
    assert.deepEqual(empty.problems, ["the anchors cache: gsm8k not fetched — run: node src/cli.js anchors fetch gsm8k"]);
  } finally { if (before === undefined) delete process.env.ANCHORS_DIR; else process.env.ANCHORS_DIR = before; }
});
