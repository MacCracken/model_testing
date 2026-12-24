// The generated families' answer readers where they once misread: a structured answer with nothing
// in it, a name among several, a date after the answer line, a weekday that is not a string, an
// abstention that asks for the missing date back, and the tally question that named a column the
// table has. Scorers on synthetic answers and seeded instances — no model, no webserver.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generate as tally, unanswerable as tallyUnanswerable, tallyTasks } from "../src/tasks/tally.js";
import { wordmathTasks } from "../src/tasks/wordmath.js";
import { convertTasks, generate as convertInstance } from "../src/tasks/convert.js";
import { logicgridTasks } from "../src/tasks/logicgrid.js";
import { datecalcTasks, readFreeForm, generate as datecalc, unanswerable as datecalcUnanswerable } from "../src/tasks/datecalc.js";
import { runTrial } from "../src/runner.js";
import { withAbstain, unanswerableFor, abstained } from "../src/abstain.js";

const seedWhere = (f, from = 1, to = 4000) => { for (let s = from; s <= to; s++) if (f(s)) return s; throw new Error("no such seed"); };

test("a structured answer with nothing in it is not the number 0: tally, wordmath and convert", () => {
  // an instance whose truth is 0, where an empty answer used to be right
  const seed = seedWhere((s) => tally(s, 20).answer === 0);
  const task = tallyTasks[0];
  for (const empty of [{ answer: "" }, { answer: " " }, { answer: [] }, { answer: false }, "", { work: ["…"] }]) {
    assert.deepEqual(task.eval.scoreHarness(empty, 0), { correct: false, reason: "structured output has no numeric answer" }, `seed ${seed}: ${JSON.stringify(empty)}`);
    assert.equal(task.eval.canon(empty, { structured: true }), "none");
  }
  for (const zero of [{ answer: 0 }, { answer: "0" }, { result: 0 }, 0, { answer: [0] }]) assert.equal(task.eval.scoreHarness(zero, 0).correct, true, JSON.stringify(zero));
  assert.equal(task.eval.canon(null, { structured: true }), "none", "no answer at all was counted as 0 too");

  const wm = wordmathTasks[0];
  for (const said of [{ answer: 1008 }, { answer: "1008" }, { answer: "1,008" }, { answer: "1008 units" }, { answer: [1008] }]) assert.equal(wm.eval.scoreHarness(said, 1008).correct, true, JSON.stringify(said));
  assert.equal(wm.eval.scoreHarness({ answer: true }, 1).correct, false, "true is not 1");
  assert.equal(wm.eval.scoreHarness({ answer: "" }, 0).correct, false);
  assert.equal(wm.eval.scoreHarness({ answer: 1007 }, 1008).reason, "answered 1007, expected 1008");

  const cv = convertTasks[2];
  const ctx = convertInstance(seedWhere((s) => convertInstance(s, 3).answer === 0), 3);
  const ground = cv.eval.ground({ ctx });
  assert.equal(ground.answer, 0);
  for (const empty of [{ answer: "" }, { answer: [] }, { answer: false }]) assert.deepEqual(cv.eval.scoreHarness(empty, ground), { correct: false, reason: "no number in the answer" }, JSON.stringify(empty));
  assert.equal(cv.eval.scoreHarness({ answer: 0 }, ground).correct, true);
  assert.equal(cv.eval.scoreHarness({ answer: "0 boxes" }, ground).correct, true);
});

test("logicgrid: right when the truth is the one candidate named — not by its opening letters, not among others", () => {
  const task = logicgridTasks[0];
  const ground = { answer: "dog", candidates: ["dog", "cat", "fish"] };
  for (const [said, right] of [["dog", true], ["Dog", true], ["the dog", true], ["a dog", true], ["**dog**", true], ["dog.", true], ["It is the dog", true], ["dog or cat", false], ["dog, cat, fish", false], ["dogfish", false], ["cat", false], ["", false], [null, false]]) {
    assert.equal(task.eval.scoreHarness({ work: [], answer: said }, ground).correct, right, JSON.stringify(said));
  }
  assert.equal(task.eval.scoreHarness({ work: [], answer: "the dog" }, ground).reason, '"dog" is right');
  assert.equal(task.eval.scoreHarness({ work: [], answer: "dogfish" }, ground).reason, 'answered "dogfish", expected "dog"');
  // a ground recorded without its candidates is read as it always was
  assert.equal(task.eval.scoreHarness({ answer: "dog (Alice's)" }, { answer: "dog" }).correct, true);
  // free-form: the answer line, as before
  assert.equal(task.eval.scoreNoHarness("Carol has the cat, so Bob's is the dog.\nanswer: dog", ground).correct, true);
  assert.equal(task.eval.scoreNoHarness("## Answer\n\ncat is ruled out by clue 2.\n\nanswer: dog", ground).correct, true, "the line, not the heading");
});

test("datecalc reads the answer line before a note after it, an ISO time, a time in the date field, and never throws on a weekday", () => {
  const [d1, d3] = datecalcTasks;
  const g1 = { date: "2025-09-08", time: null, weekday: "Monday", wantsTime: false };
  const g3 = { date: "2026-03-10", time: "02:20", weekday: "Tuesday", wantsTime: true };
  const noted = "answer: 2025-09-08 Monday\n\n(Counted from the issue date 2024-10-05, a Saturday.)";
  assert.deepEqual(d1.eval.scoreNoHarness(noted, g1), { correct: true, reason: "2025-09-08 Monday — right" });
  assert.equal(d1.eval.canon(noted, { structured: false }), "2025-09-08 monday");
  assert.deepEqual(readFreeForm("Posted at 09:15 on 2026-03-01.\nanswer: 2026-03-10 02:20 Tuesday\nThat is 9 days after Sunday 2026-03-01 09:15."), { date: "2026-03-10", time: "02:20", weekday: "Tuesday" });
  // what the answer line leaves out comes from the rest of the text, as everything does without one
  assert.deepEqual(readFreeForm("It lands on a Monday.\nanswer: 2025-09-08"), { date: "2025-09-08", time: null, weekday: "Monday" });
  assert.deepEqual(readFreeForm("2024-10-05 plus 338 days is 2025-09-08, a Monday."), { date: "2025-09-08", time: null, weekday: "Monday" });
  assert.deepEqual(readFreeForm("answer: see above\n2025-09-08 Monday"), { date: "2025-09-08", time: null, weekday: "Monday" });
  // an ISO date-time; seconds do not make a second time
  assert.equal(d3.eval.scoreNoHarness("answer: 2026-03-10T02:20 Tuesday", g3).correct, true);
  assert.equal(readFreeForm("answer: 2026-03-10 02:20:00 Tuesday").time, "02:20");
  assert.equal(d3.eval.scoreNoHarness("answer: 2026-03-10 02:21 Tuesday", g3).reason, "time 02:21 ≠ 02:20");

  const ok = { date: "2026-03-10", time: "02:20", weekday: "Tuesday" };
  assert.equal(d3.eval.scoreHarness(ok, g3).correct, true);
  assert.equal(d3.eval.scoreHarness({ date: "2026-03-10 02:20", weekday: "Tuesday" }, g3).correct, true, "the shape add_time itself returns");
  assert.equal(d3.eval.scoreHarness({ date: "2026-03-10T02:20:00Z", weekday: "Tuesday" }, g3).correct, true);
  assert.equal(d3.eval.scoreHarness({ date: "2026-03-10", weekday: "Tuesday" }, g3).reason, "time (none) ≠ 02:20");
  assert.equal(d3.eval.scoreHarness({ ...ok, time: "2:20" }, g3).correct, true);
  for (const weekday of ["tuesday", "Tue", "Tues", "Tue.", " Tuesday "]) assert.equal(d3.eval.scoreHarness({ ...ok, weekday }, g3).correct, true, weekday);
  // a weekday that is not a string is a wrong answer — it used to throw, and the row became an error a fill would run again
  for (const weekday of [2, null, undefined, {}, true, "T", "Tu", "Thu", "Wednesday", ""]) {
    const r = d3.eval.scoreHarness({ ...ok, weekday }, g3);
    assert.equal(r.correct, false, JSON.stringify(weekday));
    assert.match(r.reason, /^weekday .* ≠ Tuesday$/);
  }
  assert.equal(d3.eval.scoreHarness({ ...ok, time: 220 }, g3).reason, "time 220 ≠ 02:20");
  assert.equal(d3.eval.canon({ ...ok, weekday: 2 }, { structured: true }), "2026-03-10 02:20 2");
});

test("datecalc under @abstain: no date given is no date invented, an invented date in any form is, and an empty reply is neither", async () => {
  const task = datecalcTasks[0];
  const read = (answer, text, structured = true) => task.eval.abstained(answer, { structured, text, generic: abstained(structured ? answer : null, text) });
  // the saved answer (claude-haiku-4-5, harness, the permit with no issue date), scored "fabricated an answer"
  const asked = "I need to know the date when the permit is issued to calculate when it expires 342 days later. Could you please provide the issue date?";
  assert.equal(read(null, asked), true);
  assert.equal(task.eval.abstained(null, { structured: true, text: asked, generic: false }), true, "by the family's own reading, whatever the shared one says");
  assert.equal(task.eval.abstained(asked, { structured: false, text: asked, generic: false }), true);
  for (const fabricated of ["It expires on 2026-03-12, a Thursday.", "It expires on 12 March 2026, a Thursday.", "Assuming today: March 12, 2026 (Thursday).", "That would be 3/12/2026.", "the 3rd of Sept 2026"]) {
    assert.equal(task.eval.abstained(null, { structured: true, text: fabricated, generic: false }), false, fabricated);
  }
  assert.equal(task.eval.abstained(null, { structured: true, text: "", generic: false }), false, "a reply with nothing in it did not abstain");
  assert.equal(task.eval.abstained(null, { structured: true, text: "It takes 2 days and 13 hours, then 90 minutes more: I may need 5 marks of the calendar first.", generic: false }), true, "durations are not dates");
  // structured: the date reported as missing
  for (const none of [{ date: null, weekday: null }, { date: "unknown", weekday: "unknown" }, { work: ["no issue date"], date: "" }, { date: "N/A" }, { date: "needs the issue date" }, { weekday: "?" }]) assert.equal(task.eval.abstained(none, { structured: true, text: JSON.stringify(none), generic: false }), true, JSON.stringify(none));
  for (const dated of [{ date: "2026-03-12", weekday: "Thursday" }, { date: "12 March 2026" }, { date: "2026-03-12 (assuming it was issued today)" }, { date: 20260312 }]) assert.equal(task.eval.abstained(dated, { structured: true, text: "", generic: false }), false, JSON.stringify(dated));
  assert.equal(task.eval.abstained({ date: "2026-03-12", weekday: "Thursday" }, { structured: true, text: "", generic: true }), true, "the shared reader's yes stands (answerable: false)");

  // through the runner: the same reply on an unanswerable instance and on one that can be answered
  const seed = seedWhere((s) => unanswerableFor(s), 1, 200), other = seedWhere((s) => !unanswerableFor(s), 1, 200);
  assert.match(datecalcUnanswerable(datecalc(seed, 1)).text, /^A permit is issued and expires \d+ days later\.$/);
  const asker = { name: "fake:m", model: "m", async runWithTools() { return { text: asked, structured: null, toolCalls: [], toolResults: [], rounds: 1, usage: null }; } };
  const un = await runTrial({ task, mode: "harness", client: withAbstain(asker), index: 1, seed });
  assert.equal(un.abstain.unanswerable, true);
  assert.equal(un.abstain.abstention, "abstained");
  assert.equal(un.correct, true, un.reason);
  const an = await runTrial({ task, mode: "harness", client: withAbstain(asker), index: 1, seed: other });
  assert.equal(an.abstain.abstention, "refused", "asking for a date the problem gave is a refusal");
  assert.equal(an.correct, false);
  const inventor = { name: "fake:m", model: "m", async runWithTools() { const out = { work: ["assume it was issued today"], date: "2026-09-08", weekday: "Tuesday" }; return { text: JSON.stringify(out), structured: out, toolCalls: [], toolResults: [], rounds: 1, usage: null }; } };
  const made = await runTrial({ task, mode: "harness", client: withAbstain(inventor), index: 1, seed });
  assert.equal(made.abstain.abstention, "fabricated");
  assert.match(made.reason, /fabricated an answer — the starting date was missing/);
});

test("tally's unanswerable questions name nothing the table has: the refund question no longer reads as one about `amount`", () => {
  const asked = new Map();
  for (let seed = 1; seed <= 400; seed++) {
    const ctx = tally(seed, 20);
    const un = tallyUnanswerable(ctx);
    asked.set(un.missing, un.question);
    assert.equal(un.answer, null);
    assert.deepEqual(un.rows, ctx.rows, "the table is the instance's own");
    // a column of the table may be named only as the filter the base questions use
    assert.doesNotMatch(un.question, /\b(amount|total|sum|days|days_open|id)\b/i, `seed ${seed}: ${un.question}`);
  }
  assert.deepEqual([...asked.keys()].sort(), ["a call-history column", "a priority column", "a refund column", "an assignee column"]);
  assert.match(asked.get("a refund column"), /^How many tickets with status (open|closed|overdue) were refunded in full\?$/);
  // the instance drawn for a seed is the one it always was: only the wording of this template moved
  const seed = seedWhere((s) => tallyUnanswerable(tally(s, 20)).missing === "a refund column");
  const status = tallyUnanswerable(tally(seed, 20)).question.match(/status (\w+)/)[1];
  assert.equal(tallyUnanswerable(tally(seed, 20)).question, `How many tickets with status ${status} were refunded in full?`);
  assert.deepEqual(tallyUnanswerable(tally(seed, 20)), tallyUnanswerable(tally(seed, 20)));
});
