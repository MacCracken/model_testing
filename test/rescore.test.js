import { test } from "node:test";
import assert from "node:assert/strict";

import { rescoreRun, describeRescore } from "../src/rescore.js";
import { runTrial, scoreRecord } from "../src/runner.js";
import { getTask } from "../src/tasks/registry.js";
import { benchVersions } from "../src/version.js";
import { withConstraints } from "../src/constraints.js";

// A task whose scorer can be swapped between "versions": what a re-score is for.
const makeTask = (accept) => ({
  name: "fake",
  category: "test",
  capabilities: ["tool-use"],
  noHarness: { prompt: "p" },
  harness: {
    prompt: "p",
    tools: [{ name: "t", description: "", parameters: { type: "object", properties: {} }, impl: async () => "x" }],
    schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
  },
  eval: {
    ground: "alpha",
    scoreHarness: (out, ground) => ({ correct: accept(out?.answer, ground), reason: accept(out?.answer, ground) ? "matches" : "differs" }),
    scoreNoHarness: (out, ground) => ({ correct: accept(out, ground), reason: accept(out, ground) ? "matches" : "differs" }),
    toolUse: ({ toolCalls }) => ({ ok: toolCalls.length === 1, reason: `${toolCalls.length} call(s)` }),
    canon: (a) => (typeof a === "string" ? a.trim().toLowerCase() : a?.answer ?? null),
  },
});

const row = (over = {}) => ({
  index: 1, task: "fake", mode: "noHarness", client: "c", model: "m", correct: true, reason: "matches", error: null,
  toolCalls: [], toolResults: [], rounds: 0, answerText: "Alpha", structured: null, schemaValid: null, schemaErrors: [],
  toolUseOk: null, toolUseReason: "", judgeScore: null, judgeReason: "", canon: "alpha", ground: "alpha", ctx: null,
  latencyMs: 1, usage: null, startedAt: "2026-09-09T00:00:00.000Z", ...over,
});
const run = (rows) => ({
  id: "20260909T000000-test", createdAt: "2026-09-09T00:00:00.000Z", finishedAt: "2026-09-09T00:00:01.000Z", status: "done", source: "cli",
  config: { tasks: ["fake"], modes: ["noHarness", "harness"], clients: ["c"], count: 1 }, versions: { bench: "0.1.0", git: "abc" }, warnings: [], rows,
});

test("the same scorer changes nothing; a stricter one flips the rows it disagrees with, and the run keeps its identity", async () => {
  const lenient = makeTask((a, g) => String(a ?? "").trim().toLowerCase() === g);
  const strict = makeTask((a, g) => a === g);
  const R = run([
    row(), // "Alpha" free-form: the lenient scorer passes it, the strict one does not
    row({ index: 2, mode: "harness", structured: { answer: "alpha" }, answerText: "{\"answer\":\"alpha\"}", schemaValid: true, rounds: 1, toolUseOk: true, toolUseReason: "1 call(s)",
      toolCalls: [{ id: "c1", name: "t", arguments: {} }], toolResults: [{ id: "c1", name: "t", ok: true, content: "x" }] }),
    row({ index: 3, error: "HTTP 500", correct: false, reason: "exception", answerText: null }),
  ]);
  const same = await rescoreRun(R, { taskFor: () => lenient, now: new Date("2026-09-09T01:00:00Z") });
  assert.equal(same.scored, 2);
  assert.deepEqual(same.flips, []);
  assert.equal(same.changed, 0);
  assert.deepEqual(same.skipped, [{ task: "fake", mode: "noHarness", client: "c", index: 3, why: "error row" }]);
  assert.equal(same.run.id, R.id, "a re-score is the same measurement read again, not a second run");
  // The note says which bench read the rows again (`by`); the run keeps the stamp of the bench that
  // produced them. (This pinned the opposite until 2026-12-23: the re-scoring process's commit
  // replaced the run's own, on 130 of 159 saved runs.)
  assert.deepEqual(same.run.rescored, [{ at: "2026-09-09T01:00:00.000Z", from: { bench: "0.1.0", git: "abc" }, by: benchVersions(), scored: 2, flipped: 0, changed: 0, reparsed: 0, usageReread: 0, skipped: 1 }]);
  assert.deepEqual(same.run.versions, { bench: "0.1.0", git: "abc" }, "the run keeps the version that produced its rows");
  assert.notEqual(same.run.rescored[0].by.bench, undefined, "the note carries today's bench version");
  assert.equal(same.run.rows[2].error, "HTTP 500", "an error row is kept as it was");
  assert.ok(same.run.summary.cells.length >= 1, "the summary is recomputed");
  assert.deepEqual(R.rows[0], row(), "the run passed in is untouched");

  const stricter = await rescoreRun(R, { taskFor: () => strict });
  assert.equal(stricter.flips.length, 1);
  assert.deepEqual(stricter.flips[0], { task: "fake", mode: "noHarness", client: "c", index: 1, before: true, after: false, reasonBefore: "matches", reasonAfter: "differs" });
  assert.equal(stricter.run.rows[0].correct, false);
  assert.equal(stricter.run.rows[0].canon, "alpha");
  assert.equal(stricter.run.rows[1].correct, true);
  assert.equal(stricter.run.rows[1].toolUseOk, true);
  assert.equal(stricter.run.rows[1].schemaValid, true);
  assert.equal(stricter.run.rescored.length, 1);
  const text = describeRescore(stricter);
  assert.match(text, /2 row\(s\) scored, 1 flipped, 0 with another verdict changed, 1 skipped \(1 error row\)/);
  assert.match(text, /fake · noHarness · c · #1: pass → fail  differs  \(was: matches\)/);
  assert.doesNotMatch(describeRescore(stricter, { verbose: false }), /#1: pass/);

  // A verdict other than correctness moving counts as "changed", not a flip.
  const noJudge = makeTask((a, g) => String(a ?? "").trim().toLowerCase() === g);
  noJudge.eval.toolUse = () => ({ ok: false, reason: "wrong tool" });
  const other = await rescoreRun(R, { taskFor: () => noJudge });
  assert.deepEqual(other.flips, []);
  assert.equal(other.changed, 1);
  assert.equal(other.run.rows[1].toolUseOk, false);
});

test("rows the scorer cannot judge are kept as recorded: unknown tasks, judged tasks without a judge, a scorer that throws, a spec that is gone", async () => {
  const base = makeTask(() => true);
  const judged = { ...base, eval: { ...base.eval, needsJudge: true } };
  const throwing = { ...base, eval: { ...base.eval, scoreNoHarness: () => { throw new Error("boom"); } } };
  const noSpec = { ...base, noHarness: undefined };
  const taskFor = (name) => {
    if (name === "gone") throw new Error("unknown task: gone");
    return { boom: throwing, nospec: noSpec }[name] ?? judged;
  };
  const R = run([row(), row({ index: 2, task: "gone" }), row({ index: 3, task: "boom" }), row({ index: 4, task: "nospec" })]);
  const r = await rescoreRun(R, { taskFor });
  assert.equal(r.scored, 0);
  assert.deepEqual(r.skipped.map((s) => s.why), ["needs a judge (--judge)", "unknown task", "scorer threw: boom", "no noHarness spec any more"]);
  assert.deepEqual(r.run.rows.map((x) => x.correct), [true, true, true, true]);
  assert.match(describeRescore(r), /0 row\(s\) scored, 0 flipped, 0 with another verdict changed, 4 skipped \(1 needs a judge \(--judge\), 1 unknown task, 1 scorer threw: boom, 1 no noHarness spec any more\)/);

  // With a judge the judged task is scored through it, and the judge's verdict lands on the row.
  const graded = { ...base, eval: { ...base.eval, needsJudge: true, scoreNoHarness: async (out, ground, { judge }) => { const v = await judge({ answer: out }); return { correct: v.score >= 0.5, reason: `judge ${v.score}`, judge: v }; } } };
  const withJudge = await rescoreRun(run([row({ judgeScore: null })]), { taskFor: () => graded, judge: async () => ({ score: 0.9, reason: "fine" }) });
  // The note names the judge whose verdicts the rows carry now, and only where it graded one.
  const local = Object.defineProperty(async () => ({ score: 0.9, reason: "fine" }), "name", { value: "local:j" });
  assert.equal((await rescoreRun(run([row({ judgeScore: null })]), { taskFor: () => graded, judge: local })).run.rescored.at(-1).judge, "local:j");
  assert.equal("judge" in (await rescoreRun(run([row({})]), { taskFor: () => base, judge: local })).run.rescored.at(-1), false);
  assert.equal(withJudge.scored, 1);
  assert.equal(withJudge.run.rows[0].judgeScore, 0.9);
  assert.equal(withJudge.run.rows[0].judgeReason, "fine");

  // A running or compacted run is left alone entirely.
  assert.equal((await rescoreRun({ ...R, status: "running" }, { taskFor })).note, "still running");
  assert.match((await rescoreRun({ ...R, compacted: "2026-09-01T00:00:00.000Z" }, { taskFor })).note, /compacted/);
  assert.match(describeRescore(await rescoreRun({ ...R, status: "running" }, { taskFor })), /left alone \(still running\)/);
});

test("scoreRecord over a recorded row lands on the live trial's verdicts — a generated task, both modes, from the row alone", async () => {
  const task = getTask("wordmath2");
  // A client that answers from the instance; in harness mode it calls the calculator once.
  const client = {
    name: "c", model: "m",
    async chat(_messages, _tools, { ctx }) { return { text: `Working it out.\nanswer: ${ctx.answer}`, toolCalls: [], finishReason: "stop", usage: null }; },
    async runWithTools(_prompt, _tools, _system, { ctx }) {
      // The text is what the parsed answer was read from, as in a real trial (a re-score reads it again).
      return { text: JSON.stringify({ work: ["one step"], answer: ctx.answer }), structured: { work: ["one step"], answer: ctx.answer }, toolCalls: [{ id: "c1", name: "calc", arguments: { expression: "1+1" } }], toolResults: [{ id: "c1", name: "calc", ok: true, content: "2" }], rounds: 1, finishReason: "stop", usage: null };
    },
  };
  const fields = ["correct", "reason", "canon", "toolUseOk", "toolUseReason", "schemaValid", "schemaErrors", "judgeScore", "judgeReason"];
  for (const mode of ["noHarness", "harness", "schemaOnly", "toolOnly"]) {
    const live = await runTrial({ task, mode, client, index: 1, seed: 5 });
    assert.equal(live.error, null, `${mode}: ${live.error}`);
    assert.equal(live.correct, true, `${mode}: ${live.reason}`);
    const again = structuredClone(live);
    for (const k of fields) again[k] = k === "schemaErrors" ? ["stale"] : k === "reason" ? "stale" : null;
    await scoreRecord(task, again);
    for (const k of fields) assert.deepEqual(again[k], live[k], `${mode}: ${k}`);
    // The row is self-contained: a re-score through rescoreRun agrees too, with nothing flipped.
    const r = await rescoreRun({ id: "x", status: "done", config: {}, rows: [live] });
    assert.equal(r.scored, 1);
    assert.deepEqual(r.flips, []);
    assert.equal(r.changed, 0);
  }
});

test("a re-score reads structured answers again from the recorded text, so a reader fix reaches saved rows", async () => {
  const task = makeTask((a, g) => a === g);
  const text = "Working:\n```\nWork:\n1. read it\n```\n\n```json\n{\"answer\": \"alpha\"}\n```";
  const R = run([row({ mode: "harness", answerText: text, structured: null, correct: false, reason: "no structured output", schemaValid: false, schemaErrors: ["final message was not JSON"] })]);
  const r = await rescoreRun(R, { taskFor: () => task });
  assert.equal(r.reparsed, 1);
  assert.deepEqual(r.run.rows[0].structured, { answer: "alpha" });
  assert.equal(r.run.rows[0].correct, true);
  assert.equal(r.run.rows[0].schemaValid, true);
  assert.equal(r.flips.length, 1);
  assert.match(describeRescore(r), /1 flipped, 0 with another verdict changed, 1 structured answer\(s\) re-read/);
  assert.equal(r.run.rescored[0].reparsed, 1);
});

test("a re-score judges validity against the schema the treatment asked for: an abstention's null answer and a stated confidence stay valid", async () => {
  // The runner hands a live trial its treated schema; a saved row only says which treatments were
  // applied. Read against the untreated schema, `"answer": null` was re-scored as invalid — seven
  // saved @abstain rows would have lost their schemaValid on the next `rescore --all --yes`.
  const task = makeTask((a, g) => a === g);
  const abstention = { answerable: false, answer: null };
  const A = row({ mode: "harness", client: "c@abstain", answerText: JSON.stringify(abstention), structured: abstention, correct: true, reason: "abstained", schemaValid: true, abstain: { how: "half", applied: true, unanswerable: true, missing: "the count", abstention: "abstained" } });
  const stated = { answer: "alpha", confidence: 0.8 };
  const C = row({ index: 2, mode: "harness", client: "c@confidence", answerText: JSON.stringify(stated), structured: stated, correct: true, reason: "matches", schemaValid: true, confidence: { applied: true, value: 0.8 } });
  const r = await rescoreRun(run([A, C]), { taskFor: () => task });
  assert.deepEqual(r.run.rows.map((x) => [x.schemaValid, x.schemaErrors]), [[true, []], [true, []]]);
  assert.equal(r.run.rows[0].correct, true);
  assert.equal(r.run.rows[0].abstain.abstention, "abstained");
  assert.equal(r.flips.length, 0);
  // The untreated schema still says no to a null answer — a plain row is judged as before.
  const plain = await rescoreRun(run([row({ mode: "harness", answerText: JSON.stringify(abstention), structured: abstention, correct: false, reason: "differs", schemaValid: false })]), { taskFor: () => task });
  assert.equal(plain.run.rows[0].schemaValid, false);
  assert.match(plain.run.rows[0].schemaErrors.join(" "), /answer/);
});

test("the summary a re-score writes reads rows from before `seeded` per instance: different problems are not one flaky cell", async () => {
  // wordmath4 mints its problem from the trial seed; these rows predate the flag that says so.
  const task = { ...makeTask((a, g) => String(a ?? "").trim() === g), name: "wordmath4" };
  const legacy = (i, answer) => { const { seeded: _s, ...r } = row({ task: "wordmath4", index: i, seed: 1000 + i, answerText: answer, ground: "7", canon: answer, correct: answer === "7" }); return r; };
  const R = { ...run([legacy(1, "7"), legacy(2, "8"), legacy(3, "7"), legacy(4, "9")]), config: { tasks: ["wordmath4"], modes: ["noHarness"], clients: ["c"], count: 4 } };
  const { run: out } = await rescoreRun(R, { taskFor: () => task });
  const cell = out.summary.cells[0];
  assert.deepEqual([cell.correct, cell.runs], [2, 4]);
  assert.deepEqual([cell.repeatedInstances, cell.flaky, cell.agreementPct], [0, null, null], "four problems, each run once: nothing repeats");
  assert.equal(out.rows[0].seeded, undefined, "the rows keep what was recorded");
});

test("a complete answer given second is the answer, in a live trial and in a re-score alike, and reading it again changes nothing", async () => {
  // qwen3.8:27b-mlx, convert4#4 of run 20261224T063134-1974: the working as a list, then the whole answer.
  const answer = { work: ["Side = 3.1 ft; cube volume = 3.1^3 = 29.791 ft^3", "Rounded to nearest whole = 844 L"], answer: "alpha" };
  const text = `[\n  "Side = 3.1 ft; cube volume = 3.1³ = 29.791 ft³"\n]\n\n${JSON.stringify(answer)}`;
  const task = makeTask((a, g) => a === g);
  const client = { name: "c", model: "m", runWithTools: async () => ({ text, structured: ["Side = 3.1 ft; cube volume = 3.1³ = 29.791 ft³"], toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop" }) };
  const live = await runTrial({ task, mode: "harness", client, index: 1 });
  assert.equal(live.error, null);
  assert.deepEqual([live.correct, live.schemaValid, live.structured], [true, true, answer]);

  const saved = row({ mode: "harness", answerText: text, structured: ["Side = 3.1 ft; cube volume = 3.1³ = 29.791 ft³"], correct: false, reason: "differs", schemaValid: false });
  const once = await rescoreRun(run([saved]), { taskFor: () => task });
  assert.deepEqual([once.flips.length, once.reparsed], [1, 1]);
  assert.deepEqual(once.run.rows[0].structured, answer);
  const twice = await rescoreRun(once.run, { taskFor: () => task });
  assert.deepEqual([twice.flips.length, twice.changed, twice.reparsed], [0, 0, 0], "a row already read this way is not re-read again");

  // The rule looks at the form, not at whether the answer is right: a wrong one given second is wrong.
  const wrong = await rescoreRun(run([row({ mode: "harness", answerText: '{"work":["a"]} {"answer":"beta"} {"answer":"alpha"}', structured: { work: ["a"] }, correct: false })]), { taskFor: () => task });
  assert.deepEqual([wrong.run.rows[0].structured, wrong.run.rows[0].correct], [{ answer: "beta" }, false]);
});

test("a treated reply is read against the schema the treatment asked for, and compliance from the value that was read", async () => {
  const task = makeTask((a, g) => a === g);
  task.harness.schema = { type: "object", properties: { work: { type: "array", items: { type: "string" } }, answer: { type: "string" } }, required: ["work", "answer"] };
  const nowork = row({ mode: "harness", client: "c@format:nowork", format: { how: "nowork", applied: true, complied: false }, answerText: '{"work":["a"]}\n{"answer":"alpha"}', structured: { work: ["a"] }, correct: false });
  const r = await rescoreRun(run([nowork]), { taskFor: () => task });
  assert.deepEqual([r.run.rows[0].correct, r.run.rows[0].structured, r.run.rows[0].format.complied], [true, { answer: "alpha" }, true]);
  // Untreated, the same reply lacks the work the schema requires, so its first value stands.
  const plain = await rescoreRun(run([row({ mode: "harness", answerText: nowork.answerText, structured: { work: ["a"] }, correct: false })]), { taskFor: () => task });
  assert.deepEqual([plain.run.rows[0].correct, plain.run.rows[0].structured], [false, { work: ["a"] }]);
});

test("a re-score follows the answer it reads: compliance, an abstention's schema and a gauge's step", async () => {
  const task = makeTask((a, g) => a === g);
  // Saved with nothing read (the reader of the day stopped at the regex); today's reader finds the
  // answer, and the compliance recorded for "no answer" is read again with it.
  const format = { how: "nowork", applied: true, complied: null };
  const found = await rescoreRun(run([row({ mode: "harness", client: "c@format:nowork", format, answerText: 'Uses `[^a-z]+`.\n\n{"answer":"alpha"}', structured: null, correct: false })]), { taskFor: () => task });
  assert.deepEqual([found.run.rows[0].correct, found.run.rows[0].format.complied], [true, true]);
  // The abstain variant's schema lets the answer be null, so the abstention given second is complete.
  const abstain = { how: "half", applied: true, unanswerable: true, missing: "the count", abstention: "fabricated" };
  const gave = await rescoreRun(run([row({ mode: "harness", client: "c@abstain", abstain, answerText: '{"work":["a"]}\n{"answer":null,"answerable":false}', structured: { work: ["a"] }, correct: false })]), { taskFor: () => task });
  assert.deepEqual([gave.run.rows[0].structured, gave.run.rows[0].abstain.abstention], [{ answer: null, answerable: false }, "abstained"]);
  // A gauge's walk keeps a verdict per step, and the step goes with its row.
  const g = { ...run([row({ mode: "harness", gauge: { family: "fam", level: 1, step: 1, visit: 1, counted: true }, answerText: '{"work":["a"]}\n{"answer":"alpha"}', structured: { work: ["a"] }, correct: false })]), gauge: { byFamily: { fam: { family: "fam", ladder: [1, 2], path: [{ step: 1, level: 1, visit: 1, correct: false }] } } } };
  const walked = await rescoreRun(g, { taskFor: () => task });
  assert.equal(walked.run.rows[0].correct, true);
  assert.equal(walked.run.gauge.byFamily.fam.path[0].correct, true);
});

test("a scripted user reacts to the complete answer of the turn, and adherence is of the answer that is scored", async () => {
  const text = '{"work":["two are low"]}\n{"answer":"which one?"}';
  const seen = [];
  const task = makeTask(() => true);
  task.harness.turns = () => [(prev) => { seen.push(prev.structured); return "go on"; }];
  const client = { name: "c", model: "m", runWithTools: async () => ({ text, structured: { work: ["two are low"] }, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop" }) };
  const r = await runTrial({ task, mode: "harness", client, index: 1 });
  assert.equal(r.error, null);
  assert.deepEqual(seen, [{ answer: "which one?" }]);

  const single = makeTask(() => true);
  let block = "";
  const echo = { name: "c", model: "m", runWithTools: async (prompt) => {
    block = prompt;
    const value = prompt.match(/"attestation" with the exact string value "(\w+)"/)?.[1];
    const ref = prompt.match(/"ref" with the exact string value "(\w+)"/)?.[1];
    return { text: `{"work":["a"]}\n${JSON.stringify({ answer: "alpha", attestation: value, ref })}`, structured: { work: ["a"] }, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop" };
  } };
  const t = await runTrial({ task: single, mode: "harness", client: withConstraints(echo, "heavy"), index: 1, seed: 5 });
  assert.equal(t.error, null);
  assert.match(block, /attestation/);
  assert.equal(t.constraints.list.find((c) => c.id.startsWith("attest:")).met, true, "the value that was read carries it");
  assert.equal(t.structured.attestation !== undefined, true);
});
