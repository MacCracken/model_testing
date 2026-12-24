import { test } from "node:test";
import assert from "node:assert/strict";

import { getTask } from "../src/tasks/registry.js";

// The reason task is a control: no tools, fixed ground truth. Its scorers are pure functions of
// (answer, ground), so we can drive them without a live server.

test("reason scorers: all answers correct in both modes", () => {
  const t = getTask("reason");
  const ground = t.eval.ground; // ["56", "8", "Thursday"]

  const harness = t.eval.scoreHarness({ answers: [
    { question: "Q1", answer: "56" },
    { question: "Q2", answer: "8" },
    { question: "Q3", answer: "Thursday" },
  ] }, ground);
  assert.equal(harness.correct, true, harness.reason);

  const noH = t.eval.scoreNoHarness("1) 56\n2) 8\n3) Thursday", ground);
  assert.equal(noH.correct, true, noH.reason);
});

test("reason harness scorer: a wrong answer fails", () => {
  const t = getTask("reason");
  const ground = t.eval.ground;
  const r = t.eval.scoreHarness({ answers: [{ question: "Q1", answer: "65" }] }, ground);
  assert.equal(r.correct, false);
  // Only Q1 was answered (wrongly), so 0 of the 3 ground answers are matched.
  assert.match(r.reason, /0\/3/);
});

test("reason harness scorer: missing answer fails", () => {
  const t = getTask("reason");
  const ground = t.eval.ground;
  const r = t.eval.scoreHarness({ answers: [{ question: "Q2", answer: "8" }] }, ground);
  assert.equal(r.correct, false);
  // Q2 is answered, but Q1 and Q3 are missing, so only 1 of 3 matches.
  assert.match(r.reason, /1\/3/);
});

test("reason noHarness scorer: partial answers are not full credit", () => {
  const t = getTask("reason");
  const ground = t.eval.ground;
  const r = t.eval.scoreNoHarness("1) 56\n2) 8", ground);
  assert.equal(r.correct, false);
  assert.match(r.reason, /2\/3/);
});

// The control task's two modes must lean the same way: the value itself is the answer, with or
// without its unit, a full stop or its working — and never a digit inside another number.

test("reason noHarness scorer reads each answer on its own line, as a whole token", () => {
  const t = getTask("reason");
  const ground = t.eval.ground;
  // "8" inside the working of question 1, or inside 18, is not the answer to question 2.
  for (const wrong of ["1) 7 × 8 = 56\n2) 10\n3) Thursday", "1) 56\n2) 18\n3) Thursday", "1) 56\n2) 0.8\n3) Thursday", "1) 7 × 8 = 56 2) 10 3) Thursday"]) {
    const r = t.eval.scoreNoHarness(wrong, ground);
    assert.equal(r.correct, false, wrong);
    assert.match(r.reason, /2\/3/, wrong);
    assert.equal(t.eval.canon(wrong, { structured: false }), "101", wrong);
  }
  for (const right of [
    "1) 56\n2) 3 + 5 = 8 marbles\n3) Thursday",
    "1) 56.\n2) 8.\n3) Thursday.",
    "1) 56\n2) 8 (= 3 + 5)\n3) Thursday (Mon + 3 = Thu)",
    "Q1: 56\nQ2: 8\nQ3: Thursday",
    "1) 56 2) 8 3) Thursday",
    "The answers are 56, 8, and Thursday.",
    "1. **56**\n2. **8**\nThursday",
  ]) {
    const r = t.eval.scoreNoHarness(right, ground);
    assert.equal(r.correct, true, `${right}: ${r.reason}`);
  }
});

test("reason harness scorer reads the value out of an answer string", () => {
  const t = getTask("reason");
  const ground = t.eval.ground;
  const S = (answers) => ({ answers: answers.map((answer, i) => ({ question: `Q${i + 1}`, answer })) });
  for (const right of [
    ["56", "8 marbles", "Thursday"],
    ["56", "8", "Thursday."],
    ["7 × 8 = 56", "3 + 5 = 8", "X is Thursday"],
    [56, 8, "Thursday"],
    ["56", "8 marbles (3 red + 5 green)", "Thursday (three days after Monday)"],
  ]) {
    const r = t.eval.scoreHarness(S(right), ground);
    assert.equal(r.correct, true, `${JSON.stringify(right)}: ${r.reason}`);
    assert.equal(t.eval.canon(S(right), { structured: true }), "56|8|thursday");
  }
  // A string with several values in it and no stated result is not any one of them.
  for (const wrong of [["56", "18", "Thursday"], ["7 × 8 = 56", "10", "Thursday"], ["56", "8 × 7", "Thursday"], ["56", "8", "Monday or Thursday"]]) {
    assert.equal(t.eval.scoreHarness(S(wrong), ground).correct, false, JSON.stringify(wrong));
  }
});

test("reason answer key is arithmetically right (the marbles question is 3 + 5, not the total)", () => {
  const t = getTask("reason");
  assert.deepEqual(t.eval.ground, ["56", "8", "Thursday"]);
});
