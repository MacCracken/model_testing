// A model whose route takes no function tools the way a run would send them. gpt-6-luna and the other
// current OpenAI models want the reasoning effort at "none" beside a tool; without it every trial of a
// tool mode came back as HTTP 400, and the run said so when it was over. The rule is in the registry
// (MODEL_TOOLS), the note `cli list` prints is worded from it, and the preflight holds the plan to it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "hb-route-tools-"));
process.env.RESULTS_DIR = join(dir, "results");
for (const k of Object.keys(process.env)) if (/_API_KEY$/.test(k)) delete process.env[k];
Object.assign(process.env, { OPENAI_API_KEY: "sk-test", LOCAL_ENDPOINTS: "mine=http://127.0.0.1:9/v1" });
after(() => rmSync(dir, { recursive: true, force: true }));

const { resolveClients, toolsRefused, modelNote, MODEL_TOOLS, MODEL_LABELS } = await import("../src/providers/index.js");
const { preflight, checkTools, describeTools } = await import("../src/preflight.js");
const { planMatrix } = await import("../src/runner.js");
const { getTask } = await import("../src/tasks/registry.js");
const { readOutcome } = await import("../src/queue.js");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cells = (spec, { tasks = ["health", "reason"], modes = ["noHarness", "harness"], modelParams = {} } = {}) => planMatrix({ tasks: tasks.map(getTask), modes, clients: resolveClients(spec, { modelParams }) }).cells;
const found = (spec, over) => checkTools(cells(spec, over)).map((u) => [u.client, u.rule, u.effort, u.modes, u.tasks]);

test("a plan is held to what each model's route takes: with no effort, one that is asked for, and the one that is right", () => {
  const luna = "openai:gpt-6-luna";
  assert.deepEqual(found(luna), [[luna, "effort none", null, ["harness"], ["health"]]], "health's tools; reason has none, and a free-form mode sends none");
  assert.deepEqual(found(luna, { modelParams: { effort: "low" } }), [[luna, "effort none", "low", ["harness"], ["health"]]]);
  // However the effort is given: for the run, by the parameter's own name, as the treatment.
  for (const [spec, modelParams] of [[luna, { effort: "none" }], [luna, { reasoning_effort: "none" }], [`${luna}@effort:none`, {}], [`${luna}@abstain`, { effort: "none" }]]) assert.deepEqual(found(spec, { modelParams }), [], `${spec} ${JSON.stringify(modelParams)}`);
  assert.deepEqual(found(luna, { modes: ["noHarness", "schemaOnly"] }), []);
  assert.deepEqual(found("openai:gpt-6-astra", { modelParams: { effort: "none" }, modes: ["harness", "toolOnly"] }), [["openai:gpt-6-astra", "never", "none", ["harness", "toolOnly"], ["health"]]], "no effort helps");
  // Off unless asked for: the saved runs hold its tool trials by the hundred, and three refusals under "low".
  assert.deepEqual(found("openai:gpt-5.4-mini"), []);
  assert.deepEqual(found("openai:gpt-5.4-mini,openai:gpt-5.4-mini@effort:low").map((x) => x[0]), ["openai:gpt-5.4-mini@effort:low"], "the base beside it runs");
  assert.deepEqual(found("openai:gpt-4o-mini,mine:gpt-6-luna,codex:gpt-6-astra"), [], "a model with no rule, a server of one's own, an arm");
  // A treatment that brings a tool sends one where the task has none, wherever a tool loop runs.
  assert.deepEqual(found(`${luna}@agents`, { tasks: ["reason"] }), [[`${luna}@agents:available`, "effort none", null, ["harness"], ["reason"]]]);
  assert.deepEqual(found(`${luna}@skill:ondemand`, { tasks: ["regex"], modes: ["schemaOnly"] }).map((x) => x[3]), [["schemaOnly"]]);
  assert.deepEqual(found(`${luna}@skill:ondemand`, { tasks: ["reason"] }), [], "no playbook, so no tool to load it with");
  assert.equal(toolsRefused(null), null);
});

test("the words name the model, where it would fail, and what to add — on the page, the setting", () => {
  const say = (spec, over, how) => checkTools(cells(spec, over)).map((u) => describeTools(u, how));
  const many = ["health", "hello", "lookup", "regex", "chain"];
  assert.deepEqual(say("openai:gpt-6-luna", { tasks: many }), ["openai:gpt-6-luna: this route takes gpt-6-luna's function tools only with reasoning off, and this run sends it some in harness (health, hello, lookup, regex, … 5 tasks) with no effort given: every one of those trials would come back as HTTP 400 — add --effort none, or name it openai:gpt-6-luna@effort:none"]);
  assert.match(say("openai:gpt-6-luna@abstain")[0], /— add --effort none$/, "one treatment a client: it cannot be named at an effort too");
  assert.match(say("openai:gpt-6-luna@effort:low")[0], /with the effort at low: .* — name it openai:gpt-6-luna@effort:none$/, "the run's own effort would lose to the variant's");
  assert.match(say("openai:gpt-6-astra", { modes: ["harness", "toolOnly"] })[0], /does not take gpt-6-astra's function tools at all, and this run sends it some in harness and toolOnly \(health\): .* — leave out those modes, or the model$/);
  assert.match(say("openai:gpt-6-luna", {}, { page: true })[0], /— set effort to none under Settings$/);
  assert.match(say("openai:gpt-6-luna@abstain", {}, { page: true })[0], /— a treated model cannot be given that here: run it from the command line with --effort none$/);
});

test("beside a model that may refuse the effort, the advice is for the one model and not for the run", () => {
  // The registry's own notes: Gemini's route refuses --effort none, which the plain advice would have sent it.
  process.env.GEMINI_API_KEY = "x";
  try {
    const say = (spec, how) => checkTools(cells(spec)).map((u) => describeTools(u, how).split("HTTP 400 — ")[1]);
    const own = "name it openai:gpt-6-luna@effort:none (--effort none would go to every model of this run, and not each takes it)";
    for (const beside of ["gemini:gemini-3.8-flash", "openai:gpt-4o-mini", "mine:m"]) assert.deepEqual(say(`openai:gpt-6-luna,${beside}`), [own], beside);
    assert.deepEqual(say("openai:gpt-6-luna@abstain,openai:gpt-4o-mini"), ["run it apart from the other models, with --effort none"]);
    assert.deepEqual(say("openai:gpt-6-luna,openai:gpt-4o-mini", { page: true }), ["set effort to none under Settings, in a run without the other models: the setting goes to every model picked"]);
    // Models that take it, and an arm, which has its own way to its model, leave the short advice right.
    assert.deepEqual(say("openai:gpt-6-luna,openai:gpt-5.4-mini,codex:gpt-6-astra"), ["add --effort none, or name it openai:gpt-6-luna@effort:none"]);
  } finally { delete process.env.GEMINI_API_KEY; }
});

test("no example command in the documents or a file's head is one the preflight refuses", () => {
  let held = 0;
  for (const file of ["README.md", "CLAUDE.md", "src/bench.js", "src/aggregate.js", "src/cli.js"]) {
    for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
      const flag = (name) => line.match(new RegExp(`node src/bench\\.js .*?--${name} ([^\\s#]+)`))?.[1];
      const clients = flag("clients"), names = flag("task");
      if (!clients?.startsWith("openai:") || !names) continue;
      held++;
      const plan = { modes: (flag("modes") ?? flag("mode") ?? "noHarness,harness").split(","), modelParams: flag("effort") ? { effort: flag("effort") } : {}, tasks: names === "all" ? ["health", "reason"] : names.split(",") };
      assert.deepEqual(found(clients, plan), [], `${file}: ${line}`);
    }
  }
  assert.ok(held > 5, `${held} examples read`);
});

test("the note a model carries is worded from its rule, and stays what it was", () => {
  assert.equal(modelNote("gpt-6-luna"), "function tools on this route need reasoning off: run the tool modes with --effort none");
  assert.equal(modelNote("gpt-6-sol"), modelNote("gpt-6-luna"));
  assert.equal(modelNote("gpt-6.1-terra"), "takes function tools only on OpenAI's Responses route, which the bench does not speak: free-form and schema-only modes only");
  assert.equal(modelNote("gpt-6-astra"), modelNote("gpt-6.1-terra"));
  assert.equal(modelNote("gpt-5.4-mini"), null, "it needs nothing until an effort is asked for");
  for (const [model, rule] of Object.entries(MODEL_TOOLS)) assert.ok(MODEL_LABELS[model] && ["effort none", "no effort", "never"].includes(rule), model);
});

test("the preflight stops on it before anybody is asked anything; an outage is reported as before", async () => {
  const asked = [];
  const checks = { checkClient: async (c) => { asked.push(c.name); return { ok: true, note: "" }; }, server: async () => { asked.push("webserver"); return { ok: true, note: "" }; } };
  const plan = cells("openai:gpt-6-luna,openai:gpt-4o-mini");
  const ask = (over) => preflight({ clients: [...new Set(plan.map((c) => c.client))], tasks: [getTask("health")], cells: plan, ...over }, checks);
  const no = await ask();
  assert.deepEqual([no.ok, no.unfit.map((u) => u.client), no.problems.length, asked], [false, ["openai:gpt-6-luna"], 1, []]);
  const free = await ask({ cells: plan.filter((c) => c.mode === "noHarness") });
  assert.deepEqual([free.ok, free.unfit, asked], [true, undefined, ["openai:gpt-6-luna", "openai:gpt-4o-mini", "webserver"]], "a fill of its free-form trials alone goes ahead");
});

// The commands, with a fetch that writes down whom it was asked for and answers nobody.
const NOBODY = `--import=data:text/javascript,${encodeURIComponent('globalThis.fetch = async (url) => { console.error("asked " + url); throw new Error("nobody answers"); };')}`;
const cli = (...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(root, "src/cli.js"), ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: join(dir, "results"), OPENAI_API_KEY: "sk-test", OLLAMA_BASE_URL: "http://127.0.0.1:9", SUT_PORT: "9", NODE_OPTIONS: NOBODY } });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", (code) => resolve({ code, out, err }));
});
const runs = () => (existsSync(join(dir, "results", "runs")) ? readdirSync(join(dir, "results", "runs")) : []);

test("bench and gauge stop by name with the flag to add: exit 1, nothing asked, nothing saved, and a queue does not wait and try again", async () => {
  const LUNA = ["--clients", "openai:gpt-6-luna", "--task", "health"];
  const why = /not started — openai:gpt-6-luna: this route takes gpt-6-luna's function tools only with reasoning off.* — add --effort none, or name it openai:gpt-6-luna@effort:none \(--no-preflight runs anyway\)/;
  for (const args of [["bench", ...LUNA], ["gauge", "openai:gpt-6-luna", "--families", "wordmath"]]) {
    const r = await cli(...args);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, why);
    assert.doesNotMatch(r.err, /^asked /m);
    const read = readOutcome({ code: r.code, stdout: r.out, stderr: r.err });
    assert.deepEqual([read.outcome, /function tools only with reasoning off/.test(read.note)], ["failed", true], "asked again it would be refused again");
  }
  const json = await cli("bench", ...LUNA, "--json");
  assert.deepEqual([json.code, JSON.parse(json.out).status, JSON.parse(json.out).problems.length], [1, "not-started", 1]);
  // With the flag, without the tools, or told to go ahead, it gets as far as the endpoint, which is another matter.
  for (const args of [["--effort", "none"], ["--modes", "noHarness"]]) {
    const r = await cli("bench", ...LUNA, ...args);
    assert.deepEqual([r.code, /not started — something this run needs is not answering/.test(r.err), /^asked https:\/\/api\.openai\.com/m.test(r.err)], [2, true, true], r.err);
  }
  // A fill runs the trials it lists: the free-form ones of a run whose tool trials are all there send no tool.
  const row = (mode, over) => ({ task: "health", mode, client: "openai:gpt-6-luna", index: 1, correct: true, error: null, ...over });
  mkdirSync(join(dir, "results", "runs"), { recursive: true });
  writeFileSync(join(dir, "results", "runs", "r-1.json"), JSON.stringify({ id: "r-1", createdAt: "2026-12-24T00:00:00.000Z", status: "done", config: { tasks: ["health"], modes: ["noHarness", "harness"], clients: ["openai:gpt-6-luna"], count: 1, instanceSeed: 7, modelParams: {} }, rows: [row("harness"), row("noHarness", { correct: false, error: "openai:gpt-6-luna: fetch failed", errorKind: "transport" })] }));
  const fill = await cli("bench", "--replay", "r-1", "--holes");
  assert.deepEqual([fill.code, /something this run needs is not answering/.test(fill.err)], [2, true], fill.err);
  rmSync(join(dir, "results", "runs", "r-1.json"));
  const go = await cli("bench", ...LUNA, "--modes", "harness", "--no-preflight", "--no-save", "--endpoint-waits", "0");
  assert.match(go.out, /^ERR /m);
  assert.deepEqual(runs(), []);
});
