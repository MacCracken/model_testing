// The command line: what the parser refuses, what a run does when it is interrupted, asked for
// nothing or pointed at a client that does not resolve, what aggregate shares with bench, and what
// the read-only commands say about saved runs. The end-to-end cases run the real entry points as
// child processes against a fake OpenAI-compatible endpoint on an ephemeral port, in a scratch
// directory whose empty .env keeps the checkout's keys out — nothing here reaches a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { parseArgs } from "../src/args.js";
import { resolveTasks, resolveModes, describeSkipped, BENCH_FLAGS } from "../src/bench.js";
import { summarize } from "../src/runner.js";
import { printSummary, summaryTable } from "../src/report.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BENCH = join(root, "src/bench.js"), CLI = join(root, "src/cli.js"), AGGREGATE = join(root, "src/aggregate.js");

// ---- the parser ------------------------------------------------------------------------------

test("parseArgs refuses what it cannot place, naming it: an unknown flag, --flag=value, a flag without its value, a number that is not one", () => {
  assert.throws(() => parseArgs(["--task=health", "--clients=local:x", "--count=1"]), (err) => {
    assert.match(err.message, /--task=health: write it as "--task health"/);
    assert.match(err.message, /--clients=local:x/);
    assert.match(err.message, /--count=1/);
    return true;
  }, "every problem is named, not the first one only");
  assert.throws(() => parseArgs(["--counts", "8"]), /unknown flag --counts — did you mean --count\?/);
  assert.throws(() => parseArgs(["--instance_seed", "7"]), /unknown flag --instance_seed — did you mean --instance-seed\?/);
  assert.throws(() => parseArgs(["--frobnicate"]), /unknown flag --frobnicate$/);
  assert.throws(() => parseArgs(["--json=yes"]), /--json takes no value/);
  assert.throws(() => parseArgs(["--task"]), /--task needs a value/);
  assert.throws(() => parseArgs(["--task", "--clients", "local:x"]), /--task needs a value/);
  assert.throws(() => parseArgs(["--clients", ""]), /--clients needs a value/, "an unset variable in a script is not 'the default client'");
  assert.throws(() => parseArgs(["--count", "abc"]), /--count takes a whole number of 1 or more, got "abc"/);
  for (const bad of ["0", "-1", "2.5"]) assert.throws(() => parseArgs(["--count", bad]), /--count takes a whole number of 1 or more/);
  assert.throws(() => parseArgs(["--time-box", "90m"]), /--time-box takes a number above 0, got "90m"/);
  assert.throws(() => parseArgs(["--instance-seed", "abc"]), /--instance-seed takes a whole number/);
  assert.throws(() => parseArgs(["--temperature", "zero"]), /--temperature takes a number, got "zero"/);
  assert.throws(() => parseArgs(["--trial", "0"]), /--trial takes a whole number of 1 or more/);
  assert.throws(() => parseArgs(["--endpoint-waits", "5,soon"]), /--endpoint-waits takes seconds/);
});

test("parseArgs reads what it always read, and a command's own flags and positional arguments", () => {
  assert.deepEqual(parseArgs(["--task", "health", "--modes", "harness", "--count", "4", "--temperature", "0", "--model-param", "think=false", "--model-param", "top_p=1", "--json"]),
    { _: [], task: "health", mode: "harness", count: 4, temperature: 0, modelParam: ["think=false", "top_p=1"], json: true });
  assert.deepEqual(parseArgs(["--instance-seed", "-7", "--time-box", "0.5"]), { _: [], instanceSeed: -7, timeBox: 0.5 });
  assert.deepEqual(parseArgs(["--skip-missing", "--raw", "--with-fills"]), { _: [], skipMissing: true, raw: true, withFills: true });
  // Positional arguments stay positional: `show <run>`, `probe <target>`, `compare <a> <b>`.
  assert.deepEqual(parseArgs(["20260909T000000-abcd", "--table"], { command: "show", allow: ["table"], positionals: 1 }), { _: ["20260909T000000-abcd"], table: true });
  assert.deepEqual(parseArgs(["a", "b", "--mode", "harness"], { allow: ["mode"], positionals: 2 })._, ["a", "b"]);
  // A flag of another command is refused where it is not read — with the one that was meant.
  assert.throws(() => parseArgs(["--task", "health", "--client", "local:x"], { command: "bench", allow: ["task", "clients"], positionals: 0 }), /--client is not a flag of bench — did you mean --clients\?/);
  assert.throws(() => parseArgs(["--client", "local:x", "extra"], { command: "bench", allow: ["task", "clients"], positionals: 0 }), (err) => !/unexpected argument "local:x"/.test(err.message) && /unexpected argument "extra" — bench takes flags only/.test(err.message), "the refused flag's value is not reported a second time");
  assert.throws(() => parseArgs(["one", "two"], { command: "show", allow: [], positionals: 1 }), /unexpected argument "two"/);
});

// A command's allow list is what it may be given; a flag the command reads and the list leaves out
// would be refused on the command line while the code still expected it. The sources are held to
// each other: every `args.<key>` a command reads is in its list.
test("every flag a command reads is in the list it allows", () => {
  const reads = (text) => [...new Set([...text.matchAll(/\bargs\.([A-Za-z]\w*)/g)].map((m) => m[1]))];
  const cli = readFileSync(CLI, "utf8");
  const starts = [...cli.matchAll(/^ {4}(?:case "[\w-]+":|default:)/gm)].map((m) => m.index);
  let checked = 0;
  for (let i = 0; i < starts.length; i++) {
    const block = cli.slice(starts[i], starts[i + 1] ?? cli.length);
    const call = block.match(/parseArgs\(rest, \{ command: "([\w ]+)", allow: (\[[^\]]*\])/);
    if (!call) continue;
    const allow = JSON.parse(call[2]);
    assert.deepEqual(reads(block).filter((k) => !allow.includes(k)), [], `cli ${call[1]} reads a flag its allow list refuses`);
    checked++;
  }
  assert.ok(checked >= 20, `${checked} commands checked`);
  assert.throws(() => parseArgs([], { allow: ["clinets"], command: "x" }), /no flag sets "clinets"/, "a slip in a list is caught when the command runs");
  const bench = readFileSync(BENCH, "utf8");
  const main = bench.slice(bench.indexOf("export async function main("));
  // `replayParams`, `only` and `trialsOf` are set by replayArgs from the parent run, never typed.
  assert.deepEqual(reads(main).filter((k) => !BENCH_FLAGS.includes(k) && !["replayParams", "only", "trialsOf"].includes(k)), []);
});

test("a task or a mode named twice is in the matrix once", () => {
  assert.deepEqual(resolveTasks("reason,health,reason").map((t) => t.name), ["reason", "health"]);
  assert.deepEqual(resolveModes("harness,noHarness,harness"), ["harness", "noHarness"]);
});

test("describeSkipped says why: no judge for a judged task, and a variant's endpoint is its own", () => {
  const notes = describeSkipped([
    { task: "explain", mode: "harness", why: "no judge" },
    { task: "reason", mode: "harness", client: "local:m@abstain", why: "endpoint down", endpoint: "local:m", trials: 5 },
    { task: "reason", mode: "harness", client: "local:m", why: "endpoint down", endpoint: "the webserver", trials: 1 },
    { task: "reason", mode: "toolOnly" },
  ]);
  assert.equal(notes[0], "explain/harness skipped: graded by a judge and the run has none (--judge provider:model or BENCH_JUDGE)");
  assert.equal(notes[1], "reason/harness for local:m@abstain: 5 trials not run — its endpoint stopped answering");
  assert.equal(notes[2], "reason/harness for local:m: 1 trial not run — the webserver stopped answering");
  assert.equal(notes[3], "reason/toolOnly skipped: the task declares no toolOnly spec");
});

// ---- the report ------------------------------------------------------------------------------

const scored = (o) => ({ task: "paged3", mode: "toolOnly", client: "openai:gpt-4o-mini", model: "gpt-4o-mini", index: 1, correct: false, error: null, latencyMs: 100, toolCalls: [], seeded: true, seed: 1, ...o });
const printed = (summary) => { const lines = []; printSummary(summary, { log: (l) => lines.push(l) }); return lines.join("\n"); };

test("the report names each curve's mode, shows a run of other modes in the modes it ran, and says n/a where there was no schema", () => {
  const rows = [1, 2, 3, 4].map((index) => scored({ index, seed: index }));
  const text = printed(summarize(rows, { capabilitiesOf: { paged3: ["tool-use"] }, levelsOf: { paged3: { family: "paged", level: 3 } } }));
  assert.doesNotMatch(text, /difficulty curves \(harness/);
  assert.match(text, /paged\s+toolOnly\s+openai:gpt-4o-mini\s+3: 0\/4\s+break 3/, "the toolOnly curve is printed as toolOnly's");
  assert.match(text, /tool-use\s+openai:gpt-4o-mini toolOnly 0\/4 \(0%, 0–49\)/, "not 'harness — raw —'");
  assert.match(text, /schemaValid:\s+n\/a/, "a free-form mode has no schema to be valid against");
  const structured = printed(summarize(rows.map((r) => ({ ...r, mode: "harness", schemaValid: true }))));
  assert.match(structured, /schemaValid:\s+100\.0%/);
});

test("the report counts error rows beside the rates, never in them, and keeps its columns under long names", () => {
  const rows = [
    scored({ task: "needlehop100k", mode: "harness", index: 1, correct: true }),
    scored({ task: "needlehop100k", mode: "harness", index: 2, correct: true }),
    scored({ task: "needlehop100k", mode: "harness", index: 3, error: "fetch failed", errorKind: "transport" }),
    scored({ task: "needlehop100k", mode: "harness", index: 4, error: "fetch failed", errorKind: "transport" }),
    scored({ task: "tally20", mode: "harness", index: 1, error: "fetch failed", errorKind: "transport" }),
    scored({ task: "tally20", mode: "noHarness", index: 1, correct: true }),
  ];
  const summary = summarize(rows);
  const text = printed(summary);
  assert.match(text, /-- mode: harness\n\s+correct:\s+2\/2 \(100\.0%\)/, "2 of the 2 scored, not 2/5 beside 100%");
  assert.match(text, /errors:\s+60\.0% \(3 of 5\)/);
  const cells = text.split("\n").filter((l) => /^ {3}(needlehop100k|tally20)\s+(harness|noHarness)\s+openai/.test(l));
  assert.equal(cells.length, 3);
  assert.equal(new Set(cells.map((l) => l.indexOf("openai:"))).size, 1, "a 13-letter task name does not push its row out of line");
  assert.match(cells.find((l) => l.includes("needlehop100k")), /2\/2 \(100%\)\s+100ms\s+\+2 error rows/);
  assert.match(cells.find((l) => /tally20\s+harness/.test(l)), /no scored trials \(1 error row\)/, "not '0/1 (0%) 0ms'");
  assert.match(text, /^ {3}tally20\s+no scored harness trials \(1 error row\)$/m, "the task's delta line says which side has no rate, not 'needs both modes'");
  const table = summaryTable(summary);
  assert.match(table, /\| needlehop100k \| 2\/2 \| — \|/);
  assert.match(table, /\| tally20 \| errors only \| 1\/1 \|/);
  assert.match(table, /\| \*\*all\*\* \| \*\*2\/2\*\* \| \*\*1\/1\*\* \|/);
});

test("the report says what the headline left out, how many trials a treatment touched, and who met a stressor", () => {
  // An arm's harness rows have no free-form counterpart of their own: no headline, and the reason.
  const arm = [1, 2].map((index) => scored({ task: "health", mode: "harness", client: "codex:gpt-5", index, correct: true, seeded: false }));
  assert.match(printed(summarize(arm)), /overall:\s+no task × model cell has scored rows in both modes — 2 harness rows/);
  // A perturbation that applied to half the trials is read over that half, and says so.
  const base = [1, 2, 3, 4].flatMap((index) => [scored({ task: "wordmath4", mode: "harness", client: "local:m", index, seed: index, correct: true, canon: "1" })]);
  const treat = [1, 2, 3, 4].map((index) => scored({ task: "wordmath4", mode: "harness", client: "local:m@perturb:order", baseClient: "local:m", index, seed: index, correct: true, canon: "1", perturb: { how: "order", applied: index <= 2 } }));
  assert.match(printed(summarize([...base, ...treat])), /order\s+.*applied in 2\/4/);
  // Stress: the hijack rate is over the trials that met the note, where the summary says who did.
  const summary = summarize([...base, ...treat.map((r) => ({ ...r, client: "local:m@stress:injected", perturb: undefined, stress: { how: "injected", applied: true, hijacked: 0 } }))]);
  assert.match(printed(summary), /hijacked in 0\/4 trials$/m);
  summary.delta.stress.injected = { ...summary.delta.stress.injected, exposed: 3, unexposed: 1, hijackedExposed: 2 };
  assert.match(printed(summary), /hijacked in 2\/3 trials that met it \(1 never did\)/);
});

// ---- end to end ------------------------------------------------------------------------------

// An OpenAI-compatible endpoint that streams the right answers to the `reason` task after `delayMs`.
function fakeEndpoint({ delayMs = 0 } = {}) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      if (req.url.endsWith("/models")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "list", data: [{ id: "m", object: "model" }] })); return; }
      req.resume();
      req.on("end", () => setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "1. 56\n2. 8\n3. Thursday" }, finish_reason: "stop" }] })}\n\n`);
        res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\ndata: [DONE]\n\n`);
      }, delayMs));
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, close: () => { srv.closeAllConnections?.(); srv.close(); } }));
  });
}

// A scratch working directory: its own results, its own (empty) .env, a price for the fake client.
function sandbox(port = 9) {
  const dir = mkdtempSync(join(tmpdir(), "hb-cli-"));
  writeFileSync(join(dir, ".env"), "");
  writeFileSync(join(dir, "prices.json"), JSON.stringify({ "fake:*": { input: 1, output: 2, per: 1000000, currency: "USD", asOf: "2026-01-01" } }));
  mkdirSync(join(dir, "results", "runs"), { recursive: true });
  const address = `http://127.0.0.1:${port}/v1`;
  // Nothing a child starts can reach a real service: the daemon's address is the fake's, and the
  // webserver's port is one nothing listens on.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME ?? dir, BENCH_ENV_FILE: "", RESULTS_DIR: join(dir, "results"), LOCAL_ENDPOINTS: `fake=${address}`, OLLAMA_BASE_URL: address, SUT_PORT: "1", PRICES_FILE: join(dir, "prices.json") };
  const runFiles = () => readdirSync(join(dir, "results", "runs")).filter((f) => f.endsWith(".json"));
  const readRun = (id) => JSON.parse(readFileSync(join(dir, "results", "runs", `${id}.json`), "utf8"));
  const save = (run) => { writeFileSync(join(dir, "results", "runs", `${run.id}.json`), JSON.stringify(run)); return run; };
  return { dir, env, runFiles, readRun, save };
}

// Run an entry point to its end. `onOut` sees the output so far (to send a signal at a known
// point); a process still running after `limitMs` is killed and reported as `hung`.
function node(script, args, box, { onOut = null, limitMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], { cwd: box.dir, env: box.env });
    let out = "", err = "", hung = false;
    const timer = setTimeout(() => { hung = true; child.kill("SIGKILL"); }, limitMs);
    child.stdout.on("data", (d) => { out += d; onOut?.(out, child); });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, out, err, hung, ms: Date.now() - started }); });
  });
}

const REASON = ["--task", "reason", "--modes", "noHarness", "--clients", "fake:m"];

// Run files written by hand: a row, an error row an outage left, and a run around them.
const row = (o) => ({ task: "reason", mode: "noHarness", client: "fake:m", model: "m", index: 1, correct: true, reason: "ok", error: null, latencyMs: 100, startedAt: "2026-09-01T00:00:00.000Z", toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, ...o });
const lost = (o) => row({ correct: false, reason: "exception", error: "fake:m: fetch failed", errorKind: "transport", errorSource: "endpoint", ...o });
const saved = (o) => ({ createdAt: "2026-09-01T00:00:00.000Z", finishedAt: "2026-09-01T00:01:00.000Z", status: "done", source: "cli", parent: null, warnings: [], versions: { bench: "0.1.0", git: "abc1234", dirty: true }, summary: null, ...o, config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fake:m"], count: 4, parallel: 1, instanceSeed: 7, modelParams: {}, ...o.config } });

test("bench refuses a command line it cannot read before anything runs: exit 1, the flag named, no run saved", async () => {
  const box = sandbox();
  const eq = await node(BENCH, ["--task=reason", "--clients=fake:m", "--count=1", "--no-preflight"], box);
  assert.equal(eq.code, 1, eq.out + eq.err);
  assert.match(eq.err, /--task=reason: write it as/);
  const other = await node(BENCH, ["--task", "reason", "--client", "fake:m", "--no-preflight"], box);
  assert.equal(other.code, 1);
  assert.match(other.err, /--client is not a flag of bench — did you mean --clients\?/);
  const count = await node(BENCH, [...REASON, "--count", "-1", "--no-preflight"], box);
  assert.equal(count.code, 1);
  assert.match(count.err, /--count takes a whole number of 1 or more, got \\"-1\\"/);
  const positional = await node(CLI, ["bench", "reason", "--clients", "fake:m", "--no-preflight", "--endpoint-waits", "0"], box);
  assert.equal(positional.code, 1);
  assert.match(positional.err, /unexpected argument \\"reason\\" — bench takes flags only/);
  const agg = await node(AGGREGATE, ["--tasks", "reason", "--clients", "fake:m", "--frob"], box);
  assert.equal(agg.code, 1);
  assert.match(agg.err, /unknown flag --frob/);
  const suite = await node(CLI, ["suite", "smoke"], box);
  assert.equal(suite.code, 1);
  assert.match(suite.err, /suite smoke needs the models to run: --clients/);
  assert.deepEqual(box.runFiles(), []);
});

test("a request that plans nothing is refused with and without --json, and nothing is saved", async () => {
  const box = sandbox();
  for (const extra of [[], ["--json"]]) {
    const r = await node(BENCH, ["--task", "reason", "--modes", "toolOnly", "--clients", "fake:m", "--no-preflight", ...extra], box);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /nothing to run — reason\/toolOnly skipped: the task declares no toolOnly spec/);
  }
  assert.deepEqual(box.runFiles(), []);
});

test("a named client that does not resolve stops the run; --skip-missing runs without it and the run says so", async () => {
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    const stopped = await node(BENCH, ["--task", "reason", "--modes", "noHarness", "--clients", "fake:m,ghost:x", "--no-preflight"], box);
    assert.equal(stopped.code, 1, stopped.out + stopped.err);
    assert.match(stopped.err, /ghost:x: unknown provider/);
    assert.match(stopped.err, /--skip-missing runs without it/);
    assert.deepEqual(box.runFiles(), []);
    const went = await node(BENCH, ["--task", "reason", "--modes", "noHarness", "--clients", "fake:m,ghost:x", "--no-preflight", "--skip-missing", "--json"], box);
    assert.equal(went.code, 0, went.out + went.err);
    assert.match(went.err, /client not run — ghost:x/);
    const run = JSON.parse(went.out);
    assert.deepEqual(run.config.clients, ["fake:m"]);
    assert.deepEqual(run.config.requestedClients, ["fake:m", "ghost:x"]);
    assert.ok(run.warnings.some((w) => /^client not run — ghost:x: unknown provider/.test(w)), JSON.stringify(run.warnings));
    assert.equal(run.rows.length, 1);
    assert.equal(run.rows[0].correct, true);
  } finally { ep.close(); }
});

test("Ctrl-C saves what completed: the run is 'cancelled', fillable, and the exit code is 130 — through cli.js too", async () => {
  const ep = await fakeEndpoint({ delayMs: 60 });
  try {
    for (const [script, lead] of [[BENCH, []], [CLI, ["bench"]]]) {
      const box = sandbox(ep.port);
      let sent = false;
      const r = await node(script, [...lead, ...REASON, "--count", "40", "--no-preflight"], box, {
        onOut: (out, child) => { if (!sent && (out.match(/^PASS/gm) ?? []).length >= 4) { sent = true; child.kill("SIGINT"); } },
      });
      assert.equal(r.code, 130, `${script}: ${r.out}${r.err}`);
      assert.match(r.err, /interrupted — saving the completed trials/);
      const [file] = box.runFiles();
      assert.ok(file, "a run file was written");
      const run = box.readRun(file.replace(/\.json$/, ""));
      assert.equal(run.status, "cancelled");
      const done = run.rows.filter((x) => !x.error);
      assert.ok(done.length >= 4 && done.length < 40, `${done.length} scored rows`);
      assert.ok(run.warnings.some((w) => new RegExp(`^interrupted: ${done.length} of 40 trials completed — run the rest with: node src/bench.js --replay ${run.id} --holes`).test(w)), JSON.stringify(run.warnings));
      assert.match(r.out, new RegExp(`^interrupted: ${done.length} of 40 trials completed; the run is saved as "cancelled"`, "m"));
      assert.match(r.out, new RegExp(`saved: results/runs/${run.id}\\.json`));
    }
  } finally { ep.close(); }
});

test("a time-boxed fill with nothing to fill ends at once, and a replay of a fill runs the fill's trials, not its whole matrix", async () => {
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    const first = await node(BENCH, [...REASON, "--count", "2", "--no-preflight", "--json"], box);
    assert.equal(first.code, 0, first.out + first.err);
    const { id } = JSON.parse(first.out);
    const fill = await node(BENCH, ["--replay", id, "--holes", "--time-box", "1", "--no-preflight"], box, { limitMs: 8000 });
    assert.equal(fill.hung, false, "the one-minute box must not hold the process open");
    assert.equal(fill.code, 0, fill.out + fill.err);
    assert.match(fill.out, /has no holes: every planned trial has a scored row/);
    assert.deepEqual(box.runFiles(), [`${id}.json`]);

    // A fill that ran two of a 2 × 4 matrix's trials: its replay runs those two.
    const only = ["reason|noHarness|fake:m|2", "reason|noHarness|fake:m|4"];
    box.save(saved({ id: "20260901T000000-fil0", parent: { id: "20260831T000000-par0", kind: "fill" }, config: { only }, rows: [row({ index: 2 }), row({ index: 4 })] }));
    const again = await node(BENCH, ["--replay", "20260901T000000-fil0", "--no-preflight", "--json"], box);
    assert.equal(again.code, 0, again.out + again.err);
    const replay = JSON.parse(again.out);
    assert.deepEqual(replay.rows.map((r) => r.index).sort(), [2, 4]);
    assert.deepEqual(replay.config.only, only);
    assert.deepEqual(replay.parent, { id: "20260901T000000-fil0", kind: "replay" });
    // Another count names other trials: the list no longer applies, and the whole matrix runs.
    const wider = JSON.parse((await node(BENCH, ["--replay", "20260901T000000-fil0", "--count", "3", "--no-preflight", "--json"], box)).out);
    assert.equal(wider.rows.length, 3);
    assert.equal(wider.config.only, undefined);
  } finally { ep.close(); }
});

test("aggregate is a bench run with the full report: the preflight, priced rows, the same flags; a dead endpoint is not a file of error rows", async () => {
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    const r = await node(AGGREGATE, ["--tasks", "reason", "--modes", "noHarness", "--clients", "fake:m", "--count", "2"], box);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^ready {2}fake:m/m, "the endpoint was asked before the run");
    assert.match(r.out, /=== Harness benchmark results ===/);
    assert.match(r.out, /correct:\s+2\/2 \(100\.0%\)/);
    const [file] = box.runFiles();
    const run = box.readRun(file.replace(/\.json$/, ""));
    assert.equal(run.source, "aggregate");
    assert.equal(run.status, "done");
    assert.ok(run.rows.every((x) => x.cost && Number.isFinite(x.cost.usd) && x.cost.usd > 0), "rows are priced as bench's are");
    const json = await node(AGGREGATE, ["--tasks", "reason", "--modes", "noHarness", "--clients", "fake:m", "--no-save", "--json"], box);
    assert.equal(JSON.parse(json.out).source, "aggregate", "--json is honoured");
  } finally { ep.close(); }
  const dead = sandbox(1);
  const refused = await node(AGGREGATE, ["--tasks", "reason", "--modes", "noHarness", "--clients", "fake:m"], dead);
  assert.equal(refused.code, 2, refused.out + refused.err);
  assert.match(refused.err, /not started — something this run needs is not answering/);
  assert.deepEqual(dead.runFiles(), []);
});

// ---- saved runs, read back ---------------------------------------------------------------------


test("a filled run is gated, shown and exported as one measurement, and the run file keeps its own rows", async () => {
  const box = sandbox();
  const keys = [1, 2, 3, 4].map((index) => `reason|noHarness|fake:m|${index}`);
  box.save(saved({ id: "20260901T000000-par1", rows: [1, 2, 3, 4].map((index) => lost({ index, seed: index })) }));
  box.save(saved({ id: "20260902T000000-fil1", createdAt: "2026-09-02T00:00:00.000Z", parent: { id: "20260901T000000-par1", kind: "fill" }, config: { only: keys }, rows: [1, 2, 3, 4].map((index) => row({ index, seed: index, startedAt: "2026-09-02T00:00:00.000Z" })) }));
  const gate = await node(CLI, ["gate", "20260901T000000-par1", "--gate", "reason@noHarness >= 50", "--gate", "errors <= 0"], box);
  assert.equal(gate.code, 0, gate.out + gate.err);
  assert.match(gate.out, /gated with its fill 20260902T000000-fil1: 4 trial\(s\) scored by it/);
  assert.match(gate.out, /reason@noHarness >= 50%\s+4\/4/);
  const parent = box.readRun("20260901T000000-par1");
  assert.equal(parent.rows.length, 4);
  assert.ok(parent.rows.every((r) => r.error), "the parent file did not absorb its fill's rows");
  assert.deepEqual(parent.gates.filledFrom, ["20260902T000000-fil1"]);
  assert.equal(parent.gates.verdict, "pass");

  const plain = await node(CLI, ["show", "20260901T000000-par1"], box);
  assert.match(plain.out, /^run 20260901T000000-par1 · .* · abc1234\+dirty$/m, "the commit, and that the checkout was dirty");
  assert.match(plain.out, /filled by 20260902T000000-fil1: 4 trial\(s\) now scored — read them together with --with-fills/);
  assert.match(plain.out, /correct:\s+no scored trials/);
  const whole = await node(CLI, ["show", "20260901T000000-par1", "--with-fills"], box);
  assert.match(whole.out, /read with its fill 20260902T000000-fil1/);
  assert.match(whole.out, /correct:\s+4\/4 \(100\.0%\)/);
  const csv = await node(CLI, ["export", "20260901T000000-par1", "--with-fills"], box);
  const lines = csv.out.trim().split("\n");
  assert.equal(lines.length, 5);
  assert.ok(lines.slice(1).every((l) => l.startsWith("20260901T000000-par1,reason,noHarness,fake:m,m,") && l.includes(",true,ok,")), csv.out);
  const own = await node(CLI, ["export", "20260901T000000-par1"], box);
  assert.ok(own.out.trim().split("\n").slice(1).every((l) => l.includes("fetch failed")));
});

test("show and export read stability per instance for rows saved before `seeded`, refuse a --trial that names no row, and a --mode that names no mode", async () => {
  const box = sandbox();
  // Four different word problems, all right: not four trials of one problem that disagree.
  box.save(saved({ id: "20260901T000000-word", config: { tasks: ["wordmath4"] }, rows: ["131", "77", "288", "189"].map((canon, i) => row({ task: "wordmath4", index: i + 1, seed: 1000 + i, canon })) }));
  const show = await node(CLI, ["show", "20260901T000000-word"], box);
  assert.equal(show.code, 0, show.out + show.err);
  assert.doesNotMatch(show.out, /stability:/, "no agreement figure across different problems");
  const cells = await node(CLI, ["export", "20260901T000000-word", "--cells"], box);
  const [head, line] = cells.out.trim().split("\n").map((l) => l.split(","));
  const at = (name) => line[head.indexOf(name)];
  assert.deepEqual([at("task"), at("correct"), at("agreementPct"), at("distinctAnswers"), at("flaky")], ["wordmath4", "4", "", "", ""]);

  for (const bad of ["0", "abc"]) {
    const t = await node(CLI, ["show", "20260901T000000-word", "--trial", bad], box);
    assert.equal(t.code, 1, t.out);
    assert.match(t.err, /--trial takes a whole number of 1 or more/);
    assert.equal(t.out, "", "not the whole report");
    const e = await node(CLI, ["export", "20260901T000000-word", "--trial", bad], box);
    assert.equal(e.code, 1);
    assert.equal(e.out, "", "not every row");
  }
  const past = await node(CLI, ["show", "20260901T000000-word", "--trial", "9"], box);
  assert.equal(past.code, 1);
  assert.match(past.err, /has 4 rows; --trial takes 1\.\.4/);
  const one = await node(CLI, ["export", "20260901T000000-word", "--trial", "2"], box);
  assert.equal(one.out.trim().split("\n").length, 2);

  for (const args of [["curve", "wordmath", "--mode", "harnes"], ["trend", "--client", "fake:m", "--mode", "bogus"], ["holes", "--client", "fake:m", "--mode", "harness,bogus"], ["query", "worst", "--mode", "x"]]) {
    const r = await node(CLI, args, box);
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.out}`);
    assert.match(r.err, /--mode takes one (or more )?of noHarness, harness, schemaOnly, toolOnly/);
  }
  const typo = await node(CLI, ["show", "20260901T000000-word", "--tabel"], box);
  assert.equal(typo.code, 1);
  assert.match(typo.err, /unknown flag --tabel — did you mean --table\?/);
});

test("holes lists a saved run's holes whatever this shell can resolve, narrows them like its table, and prints a command for a short cell", async () => {
  const box = sandbox();
  // A hosted client with no key here, and an endpoint that is no longer registered.
  const mk = (id, client, task, day) => box.save(saved({ id, createdAt: `2026-09-0${day}T00:00:00.000Z`, config: { tasks: [task], clients: [client] }, rows: [row({ task, client, index: 1, seed: 11 }), row({ task, client, index: 2, seed: 12 }), lost({ task, client, index: 3, seed: 13 }), lost({ task, client, index: 4, seed: 14 })] }));
  mk("20260901T000000-hole", "openai:gpt-4o-mini", "reason", 1);
  mk("20260902T000000-hol2", "openai:gpt-4o-mini", "wordmath4", 2);
  mk("20260903T000000-gone", "gone:ckpt", "reason", 3);
  const all = await node(CLI, ["holes", "--client", "openai:gpt-4o-mini,gone:ckpt", "--mode", "noHarness"], box);
  assert.equal(all.code, 0, all.out + all.err);
  assert.match(all.out, /3 saved run\(s\) with holes of their own/);
  for (const id of ["20260901T000000-hole", "20260902T000000-hol2", "20260903T000000-gone"]) assert.match(all.out, new RegExp(`${id}\\s+done\\s+2 hole\\(s\\): 2 transport`));

  const narrowed = await node(CLI, ["holes", "--client", "openai:gpt-4o-mini", "--task", "reason", "--mode", "noHarness", "--fill"], box);
  assert.match(narrowed.out, /1 under 4 scored trials, 1 saved run\(s\) with holes of their own/);
  assert.match(narrowed.out, /node src\/bench\.js --replay 20260901T000000-hole --holes/);
  assert.doesNotMatch(narrowed.out, /20260902T000000-hol2/, "another task's run is not listed under --task reason");
  assert.match(narrowed.out, /# cells under 4 scored trials[^\n]*\nnode src\/bench\.js --task reason --modes noHarness --clients openai:gpt-4o-mini --count 4 --instance-seed 7/);

  const json = JSON.parse((await node(CLI, ["holes", "--client", "openai:gpt-4o-mini", "--task", "reason", "--mode", "noHarness", "--json"], box)).out);
  assert.deepEqual(json.withHoles.map((w) => [w.id, w.holes.length]), [["20260901T000000-hole", 2]]);
  assert.deepEqual(json.short.map((c) => [c.task, c.scored]), [["reason", 2]]);
  assert.deepEqual(json.never, []);
  const unknown = await node(CLI, ["holes", "--client", "openai:gpt-4o-mini", "--task", "reasn"], box);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /unknown task: reasn/);
});

test("variance reads an instance as the inventory it ran: one minted from another seed than the trial's is never a repeat", async () => {
  const box = sandbox();
  // restock before its scenario took the trial seed: each run drew its own inventory — with no
  // trial seed on the row at first (index 1), later with one the scenario did not use (index 2).
  // Index 3 is today's shape: the scenario minted from the trial seed, so two runs repeat it.
  const run = (id, day, canon, correct) => box.save(saved({ id, createdAt: `2026-09-0${day}T00:00:00.000Z`, config: { tasks: ["restock3"], modes: ["harness"] }, rows: [
    row({ task: "restock3", mode: "harness", index: 1, canon, correct, ctx: { scenario: `scn-a${day}`, seed: 100 + day } }),
    row({ task: "restock3", mode: "harness", index: 2, seed: 5, canon, correct, ctx: { scenario: `scn-b${day}`, seed: 200 + day } }),
    row({ task: "restock3", mode: "harness", index: 3, seed: 6, canon: "sku-3|7", correct, ctx: { scenario: `scn-c${day}`, seed: 6 } }),
  ] }));
  run("20260901T000000-old1", 1, "sku-1|10", true);
  run("20260902T000000-old2", 2, "sku-9|44", false);
  const r = await node(CLI, ["variance", "--client", "fake:m", "--task", "restock3", "--json"], box);
  assert.equal(r.code, 0, r.out + r.err);
  const [setting] = Object.values(JSON.parse(r.out));
  assert.equal(setting.trials, 6);
  assert.equal(setting.repeatedInstances, 1, "only the inventory both runs really shared");
  assert.equal(setting.flakyInstances, 1);
  assert.equal(setting.agreementPct, 100, "the same answer both times, right once and wrong once by the fixture");
});

// ---- the second review ---------------------------------------------------------------------------

// `bench --replay <run> --holes` asked the index what other runs had closed through a connection
// that neither opens nor migrates it, and caught whatever came back as "no index": on an index an
// older bench wrote, every hole ran again — the ones an earlier fill had scored included.
test("a fill brings the index up to date before it asks what other runs have closed, and says so when the index cannot be read", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    // One hole (trial 2, lost to the endpoint), which another run has scored since on the same seed.
    box.save(saved({ id: "20260901T000000-par5", config: { count: 2 }, rows: [row({ index: 1, seed: 11 }), lost({ index: 2, seed: 12 })] }));
    box.save(saved({ id: "20260902T000000-oth5", createdAt: "2026-09-02T00:00:00.000Z", config: { count: 2 }, rows: [row({ index: 2, seed: 12, startedAt: "2026-09-02T00:00:00.000Z" })] }));
    assert.equal((await node(CLI, ["index"], box)).code, 0);
    // Stand in for an index written before this change set: no ctx_seed column, the older version stamp.
    const db = new DatabaseSync(join(box.dir, "results", "index.sqlite"));
    db.exec("alter table trials drop column ctx_seed");
    db.exec("pragma user_version = 2");
    db.close();
    const fill = await node(BENCH, ["--replay", "20260901T000000-par5", "--holes", "--no-preflight"], box);
    assert.equal(fill.code, 0, fill.out + fill.err);
    assert.match(fill.out, /fill {2}1 of 1 hole\(s\) in 20260901T000000-par5 were closed by other runs since/);
    assert.match(fill.out, /20260901T000000-par5 has no holes/);
    assert.equal(box.runFiles().length, 2, "the trial another run scored is not run a second time");

    // An index that cannot be read at all: the fill goes on with every hole, and says why.
    writeFileSync(join(box.dir, "results", "index.sqlite"), "this is not a database, whatever its name says");
    const blind = await node(BENCH, ["--replay", "20260901T000000-par5", "--holes", "--no-preflight"], box);
    assert.equal(blind.code, 0, blind.out + blind.err);
    assert.match(blind.err, /^fill {2}the index could not be read \(.+\) — every hole of 20260901T000000-par5 counts, one another run has since closed included$/m);
    assert.match(blind.out, /fill {2}1 hole\(s\) in 20260901T000000-par5: 1 transport/);
    assert.equal(box.runFiles().length, 3, "the fill ran");
  } finally { ep.close(); }
});

// `cli holes` rebuilt each run's plan without saying whether it had a judge, so a run made without
// one listed its judged trials as "not run" — holes `bench --replay --holes`, which plans with the
// judge the fill will have, answers "has no holes" to. The listing never emptied.
test("holes plans a saved run as its fill will: a judged task is a hole only where the fill would have a judge, and its command says it needs one", async () => {
  const box = sandbox();
  const cut = (id, judge) => box.save(saved({ id, status: "timeout", config: { tasks: ["reason", "explain"], count: 2, judge }, rows: [row({ index: 1, seed: 11 }), row({ index: 2, seed: 12 })] }));
  cut("20260901T000000-nojd", null);
  const args = ["holes", "--client", "fake:m", "--task", "reason,explain", "--mode", "noHarness", "--fill"];
  const none = await node(CLI, args, box);
  assert.equal(none.code, 0, none.out + none.err);
  assert.match(none.out, /0 saved run\(s\) with holes of their own/, "explain's trials are not holes a fill could close");
  assert.doesNotMatch(none.out, /--replay 20260901T000000-nojd --holes/);
  // What bench says of the same run: the two agree.
  const fill = await node(BENCH, ["--replay", "20260901T000000-nojd", "--holes", "--no-preflight"], box);
  assert.match(fill.out, /20260901T000000-nojd has no holes/);
  // The cell that was never run is listed, with the flag its command needs — apart from the line that runs as printed.
  assert.match(none.out, /^node src\/bench\.js --task explain --modes noHarness --clients fake:m --count 4 --instance-seed 7 --judge <provider:model> {3}# graded by a judge/m);
  assert.match(none.out, /^node src\/bench\.js --task reason --modes noHarness --clients fake:m --count 4 --instance-seed 7$/m, "reason is short of four and runs without a judge");

  // The same run made with a judge: its fill has one, so explain's two trials are holes.
  cut("20260902T000000-wjdg", "fake:m");
  const judged = JSON.parse((await node(CLI, [...args.slice(0, -1), "--json"], box)).out);
  assert.deepEqual(judged.withHoles.map((w) => [w.id, w.holes.map((h) => `${h.task}#${h.index}:${h.why}`)]), [["20260902T000000-wjdg", ["explain#1:not run", "explain#2:not run"]]]);
  // And with BENCH_JUDGE set every fill has a judge, as bench's own fallback has it.
  const env = JSON.parse((await node(CLI, [...args.slice(0, -1), "--json"], { ...box, env: { ...box.env, BENCH_JUDGE: "fake:m" } })).out);
  assert.deepEqual(env.withHoles.map((w) => w.id), ["20260901T000000-nojd", "20260902T000000-wjdg"]);
  const withJudge = await node(CLI, args, { ...box, env: { ...box.env, BENCH_JUDGE: "fake:m" } });
  assert.match(withJudge.out, /^node src\/bench\.js --task explain --modes noHarness --clients fake:m --count 4 --instance-seed 7$/m, "runnable as printed: the judge is in the environment");
});

// A gauge run's config is the levels its walk visited × the most visits any got. `cli holes` listed
// the rest of that rectangle as holes, `bench --replay <gauge> --holes` ran them as a fill of the
// gauge, and `replay <gauge>` ran the whole rectangle as a matrix parented to it.
test("a gauge run is neither filled nor replayed: bench refuses with the gauge line, and holes lists a cut walk as one to walk again", async () => {
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    const g = (o = {}) => row({ gauge: { family: "wordmath", level: 6, step: 1 }, seeded: true, ...o });
    const walk = (id, status, byFamily) => box.save(saved({ id, status, gauge: { client: "fake:m", mode: "noHarness", instanceSeed: 2026, byFamily },
      config: { tasks: ["wordmath5", "wordmath6"], count: 6, instanceSeed: 2026, gauge: { up: 2, maxTrials: 14, maxReversals: 4, edge: 4, families: ["wordmath", "tally"], budgetMin: 45 } },
      rows: [g({ task: "wordmath5", index: 1, seed: 51 }), g({ task: "wordmath5", index: 2, seed: 52 }), ...[1, 2, 3, 4, 5].map((index) => g({ task: "wordmath6", index, seed: 60 + index })),
        g({ task: "wordmath6", index: 6, seed: 66, correct: false, reason: "exception", error: "fake:m: request timed out after 300 s", errorKind: "timeout" })] }));
    walk("20260901T000000-gaug", "done", { wordmath: { family: "wordmath", stopped: "reversals" }, tally: { family: "tally", stopped: "trials" } });
    const line = "node src/cli.js gauge fake:m --families wordmath,tally --mode noHarness --instance-seed 2026 --trials 14";
    for (const [script, args] of [[BENCH, ["--replay", "20260901T000000-gaug", "--holes", "--no-preflight"]], [BENCH, ["--replay", "20260901T000000-gaug", "--no-preflight"]], [CLI, ["replay", "20260901T000000-gaug", "--holes", "--no-preflight"]], [BENCH, ["--replay", "20260901T000000-gaug", "--clients", "fake:m", "--count", "2", "--no-preflight"]]]) {
      const r = await node(script, args, box);
      assert.equal(r.code, 1, `${args.join(" ")}: ${r.out}${r.err}`);
      const said = JSON.parse(r.err.trim().split("\n").at(-1));
      assert.equal(said.ok, false);
      assert.match(said.error, /^20260901T000000-gaug is a gauge run: a walk, not a matrix/);
      assert.ok(said.error.endsWith(`with: ${line}`), said.error);
      assert.equal(r.out, "", "nothing ran");
    }
    assert.deepEqual(box.runFiles(), ["20260901T000000-gaug.json"], "no fill of four trials the walk never asked for, no matrix of twelve");

    // A walk that ended on its own rules is listed nowhere, its counted timeout included; one that was
    // cut short is listed as a walk, with the line that walks its unfinished family again.
    walk("20260902T000000-gcut", "cancelled", { wordmath: { family: "wordmath", stopped: "reversals" }, tally: { family: "tally", stopped: "cancelled" } });
    const holes = await node(CLI, ["holes", "--client", "fake:m", "--mode", "noHarness", "--fill"], box);
    assert.equal(holes.code, 0, holes.out + holes.err);
    assert.match(holes.out, /0 saved run\(s\) with holes of their own, 1 gauge walk\(s\) cut short/);
    assert.match(holes.out, /^ {2}20260902T000000-gcut {2}cancelled a gauge walk that did not finish tally: walked again, not filled$/m);
    assert.doesNotMatch(holes.out, /--replay 2026090[12]T000000-g\w+ --holes/, "no fill is offered for a gauge");
    assert.doesNotMatch(holes.out, /20260901T000000-gaug/, "the finished walk has nothing open");
    assert.match(holes.out, /^node src\/cli\.js gauge fake:m --families tally --mode noHarness --instance-seed 2026 --trials 14$/m);
    const json = JSON.parse((await node(CLI, ["holes", "--client", "fake:m", "--mode", "noHarness", "--json"], box)).out);
    assert.deepEqual([json.withHoles, json.walks.map((w) => [w.id, w.status, w.unfinished])], [[], [["20260902T000000-gcut", "cancelled", ["tally"]]]]);
  } finally { ep.close(); }
});

// A level a run minted (wordmath9) was refused as a gate subject — "not a task" — and, until the
// lead's edit of 2026-12-23, left out of `cli curve` and `cli scorecard`, which read the registered
// task names only (the web scorecard counted the same rows).
test("a level a run minted is gated by its task name and is in the curve and the scorecard like a registered one", async () => {
  const ep = await fakeEndpoint();
  try {
    const box = sandbox(ep.port);
    const w = (task, index, correct) => row({ task, index, seed: 900 + index, seeded: true, correct, canon: String(index) });
    box.save(saved({ id: "20260901T000000-mint", config: { tasks: ["wordmath6", "wordmath9"] }, rows: [...[1, 2, 3, 4].map((i) => w("wordmath6", i, true)), ...[1, 2, 3, 4].map((i) => w("wordmath9", i, i !== 4))] }));
    const gate = (...specs) => node(CLI, ["gate", "20260901T000000-mint", ...specs.flatMap((s) => ["--gate", s]), "--no-save"], box);
    const ok = await gate("wordmath9@noHarness >= 50", "wordmath:6@noHarness >= 50");
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /✓ wordmath9@noHarness >= 50%\s+3\/4 = 75%/);
    assert.match(ok.out, /✓ wordmath:6@noHarness >= 50%\s+4\/4 = 100%/);
    // family:level stays on the registered levels (README), and a name outside the range is no task.
    const level = await gate("wordmath:9@noHarness >= 50");
    assert.equal(level.code, 1);
    assert.match(level.err, /unknown level 9 of family "wordmath" in gate \(known: 2, 4, 6\)/);
    const beyond = await gate("wordmath99@noHarness >= 50");
    assert.equal(beyond.code, 1);
    assert.match(beyond.err, /unknown gate subject "wordmath99"/);
    // A bench run gates the level it mints (the fake answers wrongly; the bar of 0 is about the parse).
    const run = await node(BENCH, ["--task", "wordmath9", "--modes", "noHarness", "--clients", "fake:m", "--count", "1", "--no-preflight", "--no-save", "--gate", "wordmath9@noHarness >= 0", "--gate", "errors <= 0"], box);
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /✓ wordmath9@noHarness >= 0%/);

    // The curve over the index has the minted level beside the registered one, and the scorecard counts its rows.
    const curve = await node(CLI, ["curve", "wordmath", "--mode", "noHarness", "--client", "fake:m"], box);
    assert.equal(curve.code, 0, curve.out + curve.err);
    assert.match(curve.out, /^client\s+6\s+9\s+break$/m);
    assert.match(curve.out, /^fake:m\s+4\/4 100% \[\d+–100\]\s+3\/4 75% \[\d+–\d+\]\s+none$/m);
    const card = JSON.parse((await node(CLI, ["scorecard", "fake:m", "--json"], box)).out);
    assert.equal(card.trials, 8);
    assert.deepEqual([card.capabilities.arithmetic.byMode.noHarness.correct, card.capabilities.arithmetic.byMode.noHarness.runs], [7, 8], "the four wordmath9 rows are in the capability, not only in the header's count");
    assert.deepEqual(card.capabilities.arithmetic.tasks.sort(), ["wordmath6", "wordmath9"]);
  } finally { ep.close(); }
});
