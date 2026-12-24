// The cross-file fixes of the 2026-12-23 pass: each one a change one module asked of another, so
// each test here crosses that seam — the runner with the treatments' wrappers and the arms' round
// counts, a re-score with a task's own ground and an arm's transcript, the gates with what a run
// was asked for, the index with a row's scenario seed, the web API with a run's fills. A scratch
// RESULTS_DIR, a fake client, no model, no webserver, no daemon.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const dir = mkdtempSync(join(tmpdir(), "hb-integration-"));
process.env.RESULTS_DIR = dir;
process.env.BENCH_JUDGE = "";
process.env.LINEAGE_FILE = join(dir, "lineage.json");
writeFileSync(process.env.LINEAGE_FILE, "{}");
// Nothing here asks for the webserver or the daemon; should that ever change, it asks nobody.
process.env.SUT_PORT = "9";
process.env.OLLAMA_BASE_URL = "http://127.0.0.1:9/v1";

const { runTrial, scoreRecord, summarize, errorKindOf } = await import("../src/runner.js");
const { withDelegation } = await import("../src/agents.js");
const { withSkill } = await import("../src/skills.js");
const { withAbstain, applyAbstain, NOTES } = await import("../src/abstain.js");
const { withConstraints } = await import("../src/constraints.js");
const { getTask } = await import("../src/tasks/registry.js");
const { rescoreRun, describeRescore } = await import("../src/rescore.js");
const { gateRun, parseGate, notRun, describeRunGates } = await import("../src/gates.js");
const { saveRun, listRuns, defaultResultsRoot } = await import("../src/results.js");
const store = await import("../src/store.js");
const { instanceRows, varianceBySetting } = await import("../src/trends.js");
const { thermalSummary, describeThermal } = await import("../src/thermal.js");
const { printSummary } = await import("../src/report.js");
const { createBenchServer } = await import("../src/web/server.js");

after(() => { store.closeStore(); rmSync(dir, { recursive: true, force: true }); });

// ---- the runner and a treatment's own tool ------------------------------------------------------

test("nearmiss: a delegate call on an @agents row is the wrapper's, on a plain row it is the model's", async () => {
  const task = getTask("nearmiss");
  const calls = [{ id: "d1", name: "delegate", arguments: { goal: "read sku-1001" } }, { id: "c1", name: "get_item", arguments: { scenario: "scn-1", id: "sku-1001" }, agent: 1 }];
  const row = (agents) => ({ task: "nearmiss", mode: "harness", structured: { work: [], answer: 1 }, answerText: "{}", ground: { answerable: true, field: "qty", answer: 1, echoes: [], hijacked: false }, ctx: { scenario: "scn-1", answerable: true }, toolCalls: calls, toolResults: [], rounds: 2, agents });
  const treated = row({ how: "required", applied: true, delegations: 1, childCalls: 1 });
  await scoreRecord(task, treated, { hasTools: true });
  assert.equal(treated.toolUseOk, true, treated.toolUseReason);
  assert.equal(treated.toolCalls.length, 2, "the row keeps the full list");
  const plain = row(null);
  await scoreRecord(task, plain, { hasTools: true });
  assert.equal(plain.toolUseOk, false);
  assert.match(plain.toolUseReason, /not reads/);
});

// A task that is right when exactly one `lookup` was made, and whose ground is the calls it is shown.
const counting = () => {
  const seen = [];
  const task = { name: "probe", harness: { prompt: "p", tools: [{ name: "lookup", description: "", parameters: { type: "object", properties: {} }, impl: async () => ({ ok: true }) }], schema: { type: "object", properties: { answer: { type: "integer" } } } },
    eval: { ground: ({ toolCalls, toolResults }) => { seen.push({ calls: toolCalls.map((c) => c.name), results: toolResults.map((r) => r.name) }); return { calls: toolCalls.map((c) => c.name) }; }, scoreHarness: (o, g) => ({ correct: g.calls.length === 1 && g.calls[0] === "lookup", reason: g.calls.join(",") }), scoreNoHarness: () => ({ correct: false, reason: "" }), toolUse: ({ toolCalls }) => ({ ok: toolCalls.length === 1, reason: `${toolCalls.length} call(s)` }) } };
  return { task, seen };
};

test("a task that counts its calls sees the child's call, not the parent's delegate", async () => {
  const { task, seen } = counting();
  const client = { name: "fake:m", model: "m", async chat() { throw new Error("no"); },
    async runWithTools(prompt, tools) {
      const delegate = tools.find((t) => t.name === "delegate");
      if (!delegate) return { text: "found", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }], toolResults: [{ id: "c1", name: "lookup", ok: true, content: "{}" }], rounds: 1, usage: null };
      await delegate.impl({ goal: "look it up" });
      return { text: '{"answer":1}', structured: { answer: 1 }, toolCalls: [{ id: "d1", name: "delegate", arguments: { goal: "look it up" } }], toolResults: [{ id: "d1", name: "delegate", ok: true, content: "{}" }], rounds: 2, usage: null };
    } };
  const row = await runTrial({ task, mode: "harness", client: withDelegation(client, "required"), index: 1 });
  assert.equal(row.error, null, row.error);
  assert.deepEqual(seen[0], { calls: ["lookup"], results: ["lookup"] });
  assert.deepEqual([row.correct, row.toolUseOk], [true, true], `${row.reason} / ${row.toolUseReason}`);
  assert.deepEqual(row.toolCalls.map((c) => c.name), ["delegate", "lookup"], "the row keeps both");
  const base = await runTrial({ task, mode: "harness", client: { ...client, async runWithTools() { return { text: '{"answer":1}', structured: { answer: 1 }, toolCalls: [{ id: "x", name: "delegate", arguments: {} }, { id: "c1", name: "lookup", arguments: {} }], toolResults: [], rounds: 1, usage: null }; } }, index: 1 });
  assert.deepEqual([base.correct, base.toolUseOk], [false, false], "a plain client is judged on every call it made");
});

test("the playbook read on demand is the skill wrapper's call, not one the task's verdict counts", async () => {
  const { task, seen } = counting();
  task.skill = "restock"; // any playbook that exists: the wrapper offers load_skill only when there is one
  const client = { name: "fake:m", model: "m", async chat() { throw new Error("no"); },
    async runWithTools(prompt, tools) {
      const load = tools.find((t) => t.name === "load_skill");
      assert.ok(load, "the on-demand wrapper offers load_skill");
      await load.impl({});
      return { text: '{"answer":1}', structured: { answer: 1 }, toolCalls: [{ id: "s1", name: "load_skill", arguments: {} }, { id: "c1", name: "lookup", arguments: {} }], toolResults: [{ id: "s1", name: "load_skill", ok: true, content: "…" }, { id: "c1", name: "lookup", ok: true, content: "{}" }], rounds: 2, usage: null };
    } };
  const row = await runTrial({ task, mode: "harness", client: withSkill(client, "ondemand"), index: 1 });
  assert.equal(row.error, null, row.error);
  assert.equal(row.skill.applied, "ondemand");
  assert.deepEqual(seen[0], { calls: ["lookup"], results: ["lookup"] });
  assert.deepEqual([row.correct, row.toolUseOk], [true, true], `${row.reason} / ${row.toolUseReason}`);
  assert.deepEqual(row.toolCalls.map((c) => c.name), ["load_skill", "lookup"]);
});

test("an arm gets the abstain note as worded for the schema it is asked for", async () => {
  let opts = null;
  const arm = { name: "arm:x", model: "m", structuredOnly: true, async chat() { throw new Error("no"); }, async runWithTools(p, t, s, o) { opts = o; return { text: "{}", structured: {}, toolCalls: [], toolResults: [], rounds: 1 }; } };
  const date = getTask("datecalc1");
  await runTrial({ task: date, mode: "harness", client: withAbstain(arm), index: 1, seed: 3 });
  assert.equal(opts.abstain, applyAbstain({ ...date.harness, prompt: "p" }).note);
  assert.match(opts.abstain, /every answer field you cannot fill to null/);
  assert.doesNotMatch(opts.abstain, /"answer" to null/, "datecalc's schema has no answer field to set");
  await runTrial({ task: getTask("wordmath2"), mode: "harness", client: withAbstain(arm), index: 1, seed: 3 });
  assert.equal(opts.abstain, NOTES.structured);
  await runTrial({ task: getTask("reason"), mode: "harness", client: withAbstain(arm), index: 1, seed: 3 });
  assert.equal(opts.abstain, null, "a task with no unanswerable variant is not told to abstain");
});

test("a dialogue on the tool path keeps a wrapper's first-turn block in the history of a client that returns no messages", async () => {
  const histories = [];
  const task = { name: "talk", multiTurn: true, harness: { prompt: "Restock the low item.", tools: [], schema: { type: "object", properties: { report: { type: "string" } } }, turns: () => ["Now confirm.", "Report."] },
    eval: { ground: "x", scoreHarness: () => ({ correct: true, reason: "ok" }), scoreNoHarness: () => ({ correct: true, reason: "ok" }) } };
  const client = { name: "fake:m", model: "m", async chat() { throw new Error("no"); },
    async runWithTools(prompt, tools, system, opts) { histories.push((opts.history ?? []).map((m) => ({ ...m }))); return { text: '{"report":"done"}', structured: { report: "done" }, toolCalls: [], toolResults: [], rounds: 1, usage: null }; } };
  const row = await runTrial({ task, mode: "harness", client: withConstraints(client, "medium"), index: 1, seed: 11 });
  assert.equal(row.error, null, row.error);
  assert.equal(histories.length, 3);
  const first = histories[2][0];
  assert.equal(first.role, "user");
  assert.equal(first.content, row.dialogue[0].user, "the first turn as the model was shown it");
  assert.ok(first.content.startsWith("Restock the low item.") && first.content.length > "Restock the low item.".length, "with the requirements the wrapper stated there");
  assert.equal(histories[2][2].content, "Now confirm.", "a later turn is the bare turn: the block was stated once");
  assert.equal(row.constraints.checkedTurn, 3);
});

// ---- rounds an arm cannot count ----------------------------------------------------------------

test("an arm that reports no round count keeps null on the row, and fanout says only what is known", async () => {
  const { task } = counting();
  const arm = (rounds) => ({ name: "arm:x", model: "m", structuredOnly: true, async chat() { throw new Error("no"); }, async runWithTools() { return { text: '{"answer":1}', structured: { answer: 1 }, toolCalls: [], toolResults: [], rounds, harness: { kind: "codex", model: "m" } }; } });
  assert.equal((await runTrial({ task, mode: "harness", client: arm(null), index: 1 })).rounds, null, "null is 'not counted', not zero requests");
  assert.equal((await runTrial({ task, mode: "harness", client: arm(undefined), index: 1 })).rounds, 0);
  assert.equal((await runTrial({ task, mode: "harness", client: arm(3), index: 1 })).rounds, 3);

  const fanout = getTask("fanout4");
  const ids = ["sku-1", "sku-2", "sku-3", "sku-4"];
  const toolCalls = ids.map((id, i) => ({ id: `c${i}`, name: "get_item", arguments: { id } }));
  const use = (rounds) => fanout.eval.toolUse({ toolCalls, toolResults: [], ctx: { ids }, rounds });
  for (const unknown of [null, 0, undefined]) assert.deepEqual(use(unknown), { ok: true, reason: "all 4 reads made" });
  assert.equal(use(1).reason, "all 4 reads issued together (1 round)");
  assert.equal(use(5).reason, "all 4 reads made, one at a time (5 rounds)");
  assert.equal(fanout.eval.toolUse({ toolCalls: toolCalls.slice(1), toolResults: [], ctx: { ids }, rounds: null }).ok, false);
});

// ---- the summary's counts -----------------------------------------------------------------------

const scoredRow = (over = {}) => ({ task: "health", mode: "harness", client: "c:m", model: "m", index: 1, correct: true, reason: "ok", error: null, toolCalls: [], latencyMs: 10, schemaValid: true, usage: null, ...over });

test("schema validity is a rate over the rows that had a schema, and the count says when there were none", () => {
  const s = summarize([
    scoredRow(), scoredRow({ index: 2, schemaValid: false }), scoredRow({ index: 3, schemaValid: null }),
    scoredRow({ mode: "noHarness", schemaValid: null }), scoredRow({ mode: "noHarness", index: 2, schemaValid: null }),
    scoredRow({ mode: "schemaOnly", schemaValid: null }),
  ]);
  assert.deepEqual([s.byMode.harness.schemaJudged, s.byMode.harness.schemaValidPct], [2, 50], "one of the two that were judged — the third had no schema and is not a miss");
  assert.deepEqual([s.byMode.noHarness.schemaJudged, s.byMode.noHarness.schemaValidPct], [0, 0]);
  const lines = [];
  printSummary(s, { log: (l) => lines.push(l) });
  const schemaLine = (mode) => lines.slice(lines.indexOf(`-- mode: ${mode}`)).find((l) => /schemaValid:/.test(l));
  assert.match(schemaLine("harness"), /50\.0%/);
  assert.match(schemaLine("noHarness"), /n\/a/);
  assert.match(schemaLine("schemaOnly"), /n\/a/, "a structured mode none of whose rows was judged has no rate either (it read 0.0%)");
});

test("summarize pools the thermal record as thermal.js does: how many samples carried a reading, and the highest state", () => {
  const t = (over) => ({ env: { thermal: { speedLimitPct: 100, schedulerLimitPct: 100, pressure: false, recorded: false, level: null, ...over } } });
  const silent = [scoredRow(t({})), scoredRow({ index: 2, ...t({}) })];
  assert.deepEqual(summarize(silent).thermal, thermalSummary(silent));
  assert.equal(summarize(silent).thermal.recorded, 0);
  assert.match(describeThermal(summarize(silent).thermal), /thermal pressure unknown, not absent/);
  const mixed = [scoredRow(t({ recorded: true, level: 0 })), scoredRow({ index: 2, ...t({ recorded: true, level: 2, pressure: true }) }), scoredRow({ index: 3, ...t({ speedLimitPct: 63, pressure: true }) }), scoredRow({ index: 4 })];
  assert.deepEqual(summarize(mixed).thermal, thermalSummary(mixed));
  assert.deepEqual(summarize(mixed).thermal, { sampled: 3, recorded: 3, underPressure: 2, minSpeedLimitPct: 63, minSchedulerLimitPct: 100, maxLevel: 2 });
  assert.equal(summarize([scoredRow()]).thermal, null);
});

test("a stress delta says how many trials met the stressor, and the hijack rate is over those", () => {
  const base = [1, 2, 3, 4].map((index) => scoredRow({ task: "fanout4", index, seed: index }));
  const stressed = (index, stress, correct = true) => scoredRow({ task: "fanout4", client: "c:m@stress:injected", baseClient: "c:m", index, seed: index, correct, stress: { how: "injected", applied: true, ...stress } });
  const rows = [...base, stressed(1, { exposed: true, hijacked: 1 }, false), stressed(2, { exposed: true }), stressed(3, { exposed: false }), stressed(4, {})];
  const d = summarize(rows).delta.stress.injected;
  assert.deepEqual([d.exposed, d.unexposed, d.hijackedExposed, d.hijackedTrials], [2, 1, 1, 1], "a row saved before the stamp counts in neither");
  const lines = [];
  printSummary(summarize(rows), { log: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /hijacked in 1\/2 trials that met it \(1 never did\)/.test(l)), lines.filter((l) => /hijack/.test(l)).join("\n"));
  // Without the stamp on any row the older line stands.
  const older = [...base, ...[1, 2].map((i) => stressed(i, i === 1 ? { hijacked: 1 } : {}, i !== 1))];
  const olderLines = [];
  printSummary(summarize(older), { log: (l) => olderLines.push(l) });
  assert.ok(olderLines.some((l) => /hijacked in 1\/2 trials(?! that met)/.test(l)), olderLines.filter((l) => /hijack/.test(l)).join("\n"));
});

test("every stream failure the client throws is the route's, so three in a row are an outage to check", () => {
  for (const why of ["no finish_reason and no [DONE]", 'finish_reason "error"', "an empty reply", "the provider reported an error mid-stream: overloaded", "no stream in the reply (it began \"<html>\")"]) {
    assert.equal(errorKindOf(`local:x: ${why} — the stream from http://h/v1/chat/completions ended early`), "transport", why);
  }
  assert.equal(errorKindOf("the scorer ended early for some reason of its own"), "bench", "only at the end of the message, where the client puts it");
});

// ---- a re-score -------------------------------------------------------------------------------

const savedRun = (rows, over = {}) => ({ id: "20260906T000000-resc", createdAt: "2026-09-06T00:00:00.000Z", finishedAt: "2026-09-06T00:01:00.000Z", status: "done", source: "cli", config: { tasks: [...new Set(rows.map((r) => r.task))], modes: ["harness"], clients: [...new Set(rows.map((r) => r.client))], count: 1 }, versions: { bench: "0.1.0", git: "abc1234", dirty: false }, warnings: [], rows, ...over });

test("a re-score derives chain's truth again from the recorded tool results: a chain completed off a second alice id is a pass", async () => {
  const hello = (name, id) => ({ id: `c-${id}`, name: "hello", ok: true, content: JSON.stringify({ greetings: [{ name, message: `Hello, ${name}!`, id }] }) });
  const A = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "33333333-cccc-4ccc-8ccc-cccccccccccc";
  // Alice greeted twice (a first look, then the real pipeline); the id from the second was chained.
  const row = { index: 1, task: "chain", mode: "harness", client: "pi:x", model: "x", harness: "pi", correct: false, reason: `the id ${A} was never greeted — the second call did not use the first result`, error: null,
    toolCalls: [], toolResults: [hello("alice", A), hello("alice", B), hello(B, C)], rounds: 1, answerText: JSON.stringify({ firstId: B, greeting: `Hello, ${B}!` }), structured: { firstId: B, greeting: `Hello, ${B}!` },
    schemaValid: true, schemaErrors: [], toolUseOk: null, toolUseReason: "", judgeScore: null, judgeReason: "", canon: "hello, <id>!", ground: { firstId: A, expected: null }, ctx: null, latencyMs: 1, usage: null };
  const r = await rescoreRun(savedRun([row]));
  assert.deepEqual(r.flips.map((f) => [f.task, f.before, f.after]), [["chain", false, true]]);
  assert.deepEqual(r.run.rows[0].ground, { firstId: B, expected: `Hello, ${B}!` }, "the ground is today's reading of the same tool results");
  assert.deepEqual(row.ground, { firstId: A, expected: null }, "the run passed in is untouched");
  // A task that does not say its truth is a function of the trial keeps the ground of the day.
  const fixed = { ...row, task: "health", mode: "noHarness", structured: null, answerText: "status ok", schemaValid: null, ground: { status: "ok", uptime: 5 }, canon: null };
  const kept = await rescoreRun(savedRun([fixed]));
  assert.deepEqual(kept.run.rows[0].ground, { status: "ok", uptime: 5 });
});

test("a re-score reads a Codex row's usage again from the transcript it kept, keeps the run's own version stamp, and says so", async () => {
  const transcript = (cut = false) => ({ format: "codex/json", chars: 300, text: '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Paris"}}\n{"type":"turn.completed","usage":{"input_tokens":30587,"cached_input_tokens":19712,"output_tokens":295,"reasoning_output_tokens":185}}\n' + (cut ? "\n…[transcript truncated in the record: 250000 characters in total]" : "") });
  // As the parser of the day recorded it: the cached input added on top of the input that held it.
  const row = (over = {}) => ({ index: 1, task: "reason", mode: "harness", client: "codex:gpt", model: "gpt", harness: "codex", correct: true, reason: "", error: null, toolCalls: [], toolResults: [], rounds: 1,
    answerText: "{}", structured: null, schemaValid: null, ground: null, ctx: null, latencyMs: 1, usage: { prompt_tokens: 50299, completion_tokens: 295, total_tokens: 50594 }, reasoningTokens: null, transcript: transcript(), ...over });
  const task = { ...getTask("reason"), eval: { ...getTask("reason").eval, scoreHarness: () => ({ correct: true, reason: "ok" }) } };
  const run = savedRun([row(), row({ index: 2, transcript: transcript(true) }), row({ index: 3, transcript: null }), row({ index: 4, client: "claude-code:x", harness: "claude-code", transcript: { format: "claude-code/stream-json", text: "{}" } })]);
  const r = await rescoreRun(run, { taskFor: () => task, now: new Date("2026-12-23T00:00:00Z") });
  assert.equal(r.usageReread, 1);
  assert.deepEqual(r.run.rows[0].usage, { prompt_tokens: 30587, completion_tokens: 295, total_tokens: 30882, prompt_tokens_details: { cached_tokens: 19712 }, completion_tokens_details: { reasoning_tokens: 185 } });
  assert.equal(r.run.rows[0].reasoningTokens, 185);
  for (const i of [1, 2, 3]) assert.equal(r.run.rows[i].usage.total_tokens, 50594, "a transcript cut in the record, a row without one and another arm's row keep their count");
  assert.match(describeRescore(r), /1 arm usage count\(s\) re-read from the transcript/);
  assert.equal(run.rows[0].usage.total_tokens, 50594, "the run passed in is untouched");
  // The stamp of the code that produced the rows stays the run's; today's goes on the note.
  assert.deepEqual(r.run.versions, { bench: "0.1.0", git: "abc1234", dirty: false });
  const note = r.run.rescored.at(-1);
  assert.deepEqual([note.from, note.usageReread, typeof note.by.node], [{ bench: "0.1.0", git: "abc1234", dirty: false }, 1, "string"]);
  // Read again, there is nothing left to correct.
  assert.equal((await rescoreRun(r.run, { taskFor: () => task })).usageReread, 0);
});

// ---- the gates and what a run was asked for ----------------------------------------------------

test("a client the run was asked for and never ran is in the gate's verdict as incomplete, not left out of it", async () => {
  const rows = [1, 2, 3, 4].map((index) => scoredRow({ client: "fake:ok", index }));
  const run = (requestedClients, clients = ["fake:ok"]) => ({ id: "r", config: { tasks: ["health"], modes: ["harness"], clients, requestedClients, count: 4 }, rows });
  const gates = [parseGate("errors <= 0"), parseGate("overall >= 50")];
  const passed = await gateRun(run(null), { gates });
  assert.deepEqual([passed.verdict, passed.exitCode, Object.keys(passed.byClient)], ["pass", 0, ["fake:ok"]]);
  assert.equal((await gateRun(run(["fake:ok"]), { gates })).verdict, "pass", "everything asked for ran");

  const short = await gateRun(run(["vllm:ckpt-1200", "fake:ok"]), { gates });
  assert.deepEqual([short.verdict, short.exitCode], ["incomplete", 2], "it passed on the one that resolved");
  assert.deepEqual(Object.keys(short.byClient), ["fake:ok", "vllm:ckpt-1200"]);
  assert.equal(short.byClient["fake:ok"].verdict, "pass");
  const missing = short.byClient["vllm:ckpt-1200"];
  assert.deepEqual([missing.verdict, missing.trials, missing.counts.incomplete, missing.notRun], ["incomplete", 0, 2, true]);
  assert.ok(missing.results.every((g) => g.verdict === "incomplete" && g.reason === "requested but not run"));
  assert.match(describeRunGates(short), /gates for vllm:ckpt-1200: INCOMPLETE[^\n]*\n\s+… errors <= 0\s+requested but not run/);
  assert.match(describeRunGates(short), /verdict: INCOMPLETE \(exit 2\)/);

  // What a name expands to counts as the name having run: a bare provider, a variant written short.
  assert.deepEqual(notRun(run(["fake"])), []);
  assert.deepEqual(notRun(run(["fake", "other"])), ["other"]);
  assert.deepEqual(notRun(run(["fake:ok@skill"], ["fake:ok@skill:preload"])), []);
  assert.deepEqual(notRun(run(["fake:ok", "fake:ok@abstain"])), ["fake:ok@abstain"], "the plain client is not its variant");
  assert.deepEqual(notRun(run(["fake:o"])), ["fake:o"], "a prefix of a model name is not that model");
  assert.deepEqual(notRun({ config: { clients: ["a:b"] } }), [], "a run saved before the list was recorded asked for what it ran");
  // A caller that names the clients it asks about gets those and no others.
  assert.deepEqual(Object.keys((await gateRun(run(["vllm:ckpt-1200", "fake:ok"]), { gates, clients: ["fake:ok"] })).byClient), ["fake:ok"]);
});

// ---- where the runs live ------------------------------------------------------------------------

test("the results directory follows the rule .env is found by, and a listing returns `limit` runs however many strays sort first", () => {
  const exists = (...there) => (p) => there.includes(p);
  assert.equal(defaultResultsRoot({ env: { RESULTS_DIR: "/data/runs" }, cwd: "/elsewhere", root: "/checkout", exists: () => false }), "/data/runs");
  assert.equal(defaultResultsRoot({ env: {}, cwd: "/checkout", root: "/checkout", exists: () => true }), "/checkout/results");
  assert.equal(defaultResultsRoot({ env: {}, cwd: "/elsewhere", root: "/checkout", exists: () => false }), "/checkout/results", "started from another directory: beside the runs every other command reads");
  assert.equal(defaultResultsRoot({ env: {}, cwd: "/home", root: "/checkout", exists: exists("/home/results") }), "/home/results", "a directory that holds results keeps them");
  assert.equal(defaultResultsRoot({ env: {}, cwd: "/home", root: "/checkout", exists: exists("/home/.env") }), "/home/results", "a directory with its own .env is a bench home");

  for (let i = 1; i <= 3; i++) saveRun({ id: `2026010${i}T000000-lst${i}`, createdAt: `2026-01-0${i}T00:00:00.000Z`, status: "done", config: { tasks: ["health"], modes: ["harness"], clients: ["c:m"], count: 1 }, rows: [] });
  // Two files that sort ahead of every run and are not runs.
  writeFileSync(join(dir, "runs", "zz-demo-delta.json"), JSON.stringify({ note: "a document, not a run" }));
  writeFileSync(join(dir, "runs", "zz-half.json"), '{"id":"zz-half","conf');
  assert.deepEqual(listRuns({ limit: 2 }).map((r) => r.id), ["20260103T000000-lst3", "20260102T000000-lst2"], "two were asked for and two came back (the strays used to take the places)");
  assert.equal(listRuns({ limit: 100 }).length, 3);
});

// ---- the index: a row's scenario seed, a cell's scored trials, a count --------------------------

test("the index keeps the seed a row's scenario was minted from: variance reads it, and an old inventory closes no hole", () => {
  const params = { temperature: 0 };
  const rowAt = (index, ctxSeed, over = {}) => scoredRow({ task: "restock3", index, seed: 500, canon: "sku-1|10", seeded: true, ctx: { scenario: `scn-${index}`, seed: ctxSeed, items: [] }, ...over });
  // Before restock took the trial seed: two trials on one trial seed, each on a random inventory.
  saveRun({ id: "20260905T000000-oldr", createdAt: "2026-09-05T00:00:00.000Z", status: "done", source: "cli", config: { tasks: ["restock3"], modes: ["harness"], clients: ["c:m"], count: 2, modelParams: params },
    rows: [rowAt(1, 91001), rowAt(2, 91002, { correct: false, canon: "sku-2|4" }), scoredRow({ index: 3, seed: 7, canon: "status=ok" }), scoredRow({ index: 4, error: "c:m: fetch failed — is http://h reachable?", errorKind: "transport", correct: false, schemaValid: null })] });
  // Since: the scenario is minted from the trial's seed, so two trials on it are one problem twice.
  saveRun({ id: "20260920T000000-newr", createdAt: "2026-09-20T00:00:00.000Z", status: "done", source: "cli", config: { tasks: ["restock3"], modes: ["harness"], clients: ["c:m"], count: 2, modelParams: params },
    rows: [rowAt(1, 600, { seed: 600 }), rowAt(2, 600, { seed: 600 })] });
  store.indexRuns();
  const found = store.measurementRows({ client: "c:m" });
  assert.deepEqual(found.filter((r) => r.task === "restock3").map((r) => [r.seed, r.ctxSeed]), [[500, 91001], [500, 91002], [600, 600], [600, 600]]);
  assert.equal(found.find((r) => r.task === "health").ctxSeed, null, "a task without a scenario keeps none");

  const rows = instanceRows(found, { restock3: true, health: false });
  assert.deepEqual(rows.filter((r) => r.runId.endsWith("oldr") && r.task === "restock3").map((r) => r.ctx), [{ seed: 91001 }, { seed: 91002 }]);
  const cell = varianceBySetting(rows)["0"].cells.find((c) => c.task === "restock3");
  assert.deepEqual([cell.trials, cell.repeatedInstances, cell.flakyInstances], [4, 1, 0], "the one repeated instance is the seed-600 pair; the two old inventories are two problems, not one flaky one");
  // A seeded task's row that kept no trial seed can only have been its own instance.
  assert.deepEqual(instanceRows([{ runId: "r", task: "restock3", mode: "harness", index: 2, seed: null, ctxSeed: null }], { restock3: true })[0].ctx, { scenario: "r|harness|2" });
  assert.equal(instanceRows([{ runId: "r", task: "health", mode: "harness", index: 2, seed: null, ctxSeed: null }], {})[0].ctx, undefined);

  // What closes a hole on a trial seed: a scored row of the instance that seed names today.
  const scored = store.scoredInstances({ clients: ["c:m"] });
  const key = (seed, task = "restock3") => store.instanceKey({ task, mode: "harness", client: "c:m", seed, modelParams: params });
  assert.equal(scored.has(key(600)), true);
  assert.equal(scored.has(key(500)), false, "seed 500 was never run as the inventory it mints now");
  assert.equal(scored.has(key(7, "health")), true);

  // A cell counts its scored trials beside every trial, and its rates are of those.
  const cells = store.rawQuery("select task, runs, scored, correct, correct_pct, schema_valid_pct from cells where run_id = '20260905T000000-oldr' order by task");
  assert.deepEqual(cells.map((c) => [c.task, c.runs, c.scored, c.correct, c.correct_pct, c.schema_valid_pct]), [["health", 2, 1, 1, 100, 100], ["restock3", 2, 2, 1, 50, 100]]);
  saveRun({ id: "20260921T000000-lost", createdAt: "2026-09-21T00:00:00.000Z", status: "partial", source: "cli", config: { tasks: ["health"], modes: ["harness"], clients: ["c:m"], count: 1, modelParams: params },
    rows: [scoredRow({ error: "c:m: fetch failed — is http://h reachable?", errorKind: "transport", correct: false, schemaValid: null })] });
  const [lost] = store.rawQuery("select runs, scored, correct_pct, avg_latency_ms, error_pct from cells where run_id = '20260921T000000-lost'");
  assert.deepEqual({ ...lost }, { runs: 1, scored: 0, correct_pct: null, avg_latency_ms: null, error_pct: 100 }, "a cell that lost every trial has no rate — not 0 %");

  // The count a listing's total comes from takes the listing's filters.
  assert.equal(store.countRuns(), store.rawQuery("select count(*) as n from runs")[0].n);
  assert.equal(store.countRuns({ task: "restock3" }), 2);
  assert.equal(store.countRuns({ task: "restock3", since: "2026-09-10" }), 1);
  assert.equal(store.countRuns({ q: "lost" }), store.queryRuns({ q: "lost" }).length);
});

// ---- the web API: a run and its fills ------------------------------------------------------------

test("GET /api/runs/:id names the fills there are, and ?fills=1 is the run read with them — never saved that way", async () => {
  const client = "fakeep:fill";
  const row = (index, over = {}) => scoredRow({ task: "reason", mode: "noHarness", client, index, seed: 100 + index, schemaValid: null, ...over });
  const lost = (index) => row(index, { correct: false, reason: "exception", error: `${client}: request timed out after 120 s`, errorKind: "timeout" });
  const config = { tasks: ["reason"], modes: ["noHarness"], clients: [client], count: 4, modelParams: {} };
  saveRun({ id: "20260401T000000-par1", createdAt: "2026-04-01T00:00:00.000Z", finishedAt: "2026-04-01T00:01:00.000Z", status: "partial", source: "cli", config, warnings: [], summary: { marker: "the parent's own" }, rows: [row(1), row(2), lost(3), lost(4)] });
  saveRun({ id: "20260402T000000-fil1", createdAt: "2026-04-02T00:00:00.000Z", finishedAt: "2026-04-02T00:01:00.000Z", status: "done", source: "cli", parent: { id: "20260401T000000-par1", kind: "fill" }, config: { ...config, only: [`reason|noHarness|${client}|3`, `reason|noHarness|${client}|4`] }, warnings: [], summary: null, rows: [row(3), lost(4)] });
  saveRun({ id: "20260403T000000-fil2", createdAt: "2026-04-03T00:00:00.000Z", finishedAt: "2026-04-03T00:01:00.000Z", status: "done", source: "cli", parent: { id: "20260402T000000-fil1", kind: "fill" }, config: { ...config, only: [`reason|noHarness|${client}|4`] }, warnings: [], summary: null, rows: [row(4, { correct: false, reason: "wrong" })] });
  saveRun({ id: "20260404T000000-rep1", createdAt: "2026-04-04T00:00:00.000Z", finishedAt: "2026-04-04T00:01:00.000Z", status: "done", source: "cli", parent: { id: "20260401T000000-par1", kind: "replay" }, config, warnings: [], summary: null, rows: [row(1), row(2), row(3), row(4)] });

  const server = createBenchServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const get = (path) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.address().port, path }, (res) => { let text = ""; res.on("data", (d) => (text += d)); res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) })); });
    req.on("error", reject); req.end();
  });
  try {
    const plain = (await get("/api/runs/20260401T000000-par1")).json;
    assert.deepEqual(plain.filledFrom, ["20260402T000000-fil1", "20260403T000000-fil2"], "the fill and the fill of that fill, oldest first; a replay is another measurement");
    assert.deepEqual([plain.run.rows.length, plain.run.rows.filter((r) => r.error).length, plain.run.summary], [4, 2, { marker: "the parent's own" }], "the run itself is as its file has it");
    assert.equal(plain.live, false);

    const merged = (await get("/api/runs/20260401T000000-par1?fills=1")).json;
    assert.deepEqual(merged.run.filledFrom, ["20260402T000000-fil1", "20260403T000000-fil2"]);
    assert.deepEqual(merged.run.rows.map((r) => [r.index, !!r.error, r.correct]), [[1, false, true], [2, false, true], [3, false, true], [4, false, false]], "each hole replaced by the row a fill has for it");
    assert.deepEqual([merged.run.filled, merged.run.summary, merged.run.id], [2, null, "20260401T000000-par1"], "the page summarises the merged rows itself");

    const alone = (await get("/api/runs/20260404T000000-rep1?fills=1")).json;
    assert.deepEqual([alone.run.filledFrom, alone.run.filled, alone.run.rows.length], [[], 0, 4]);
    assert.deepEqual((await get("/api/runs/20260404T000000-rep1")).json.filledFrom, []);
    assert.equal((await get("/api/runs/20260401T000000-none?fills=1")).status, 404);

    const { loadRun } = await import("../src/results.js");
    assert.deepEqual(loadRun("20260401T000000-par1").rows.map((r) => !!r.error), [false, false, true, true], "a reading: the parent's file still holds its own rows");

    // /api/variance reads rows per instance, as `cli variance` does (the old inventories above are c:m's).
    const variance = (await get("/api/variance?client=c%3Am")).json;
    const cell = variance.settings["0"].cells.find((c) => c.task === "restock3");
    assert.deepEqual([cell.trials, cell.repeatedInstances, cell.flakyInstances], [4, 1, 0]);
    const since = (await get("/api/variance?client=c%3Am&since=2026-09-10")).json;
    assert.deepEqual(since.settings["0"].cells.map((c) => [c.task, c.trials, c.repeatedInstances]), [["restock3", 2, 1]], "since= narrows to the measurements from that date");
  } finally {
    server.close(); server.closeAllConnections?.();
  }
});
