import { test } from "node:test";
import assert from "node:assert/strict";
import { fnv1a, rng, seedFor, dice, numberIn, wordIn, answerOf } from "../src/tasks/gen.js";
import { calc, calcTool } from "../src/calc.js";

test("seeds are deterministic and independent of mode and client", () => {
  assert.equal(fnv1a("abc"), fnv1a("abc"));
  assert.notEqual(fnv1a("abc"), fnv1a("abd"));
  assert.equal(seedFor(7, "wordmath4", 2), seedFor(7, "wordmath4", 2));
  assert.notEqual(seedFor(7, "wordmath4", 2), seedFor(7, "wordmath4", 3));
  assert.notEqual(seedFor(7, "wordmath4", 2), seedFor(8, "wordmath4", 2));
  assert.notEqual(seedFor(7, "wordmath4", 2), seedFor(7, "wordmath2", 2));
  const a = rng(42), b = rng(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const d = dice(1);
  for (let i = 0; i < 50; i++) { const v = d.int(3, 5); assert.ok(v >= 3 && v <= 5); }
  assert.deepEqual([...d.shuffle([1, 2, 3, 4])].sort(), [1, 2, 3, 4]);
});

test("numberIn and wordIn read answers leniently", () => {
  assert.equal(numberIn("So the total is 1,234 crates.\nanswer: 496"), 496);
  assert.equal(numberIn("**Answer:** 42"), 42);
  assert.equal(numberIn("There are 12 vans and 1,200 crates"), 1200);
  assert.ok(Number.isNaN(numberIn("no digits here")));
  assert.equal(wordIn("I think Carol has the cat. answer: Bob", ["Alice", "Bob", "Carol"]), "Bob");
  assert.equal(wordIn("Alice? No — it must be Carol.", ["Alice", "Bob", "Carol"]), "Carol");
  assert.equal(wordIn("nothing", ["Alice"]), null);
});

test("the readers take the last answer line: not a heading above the working, not an answer the reply takes back", () => {
  assert.equal(numberIn("answer: 96\n\nWait — 3 × 14 = 42, not 24.\n\nanswer: 114"), 114, "the first attempt was retracted");
  assert.equal(numberIn("**Answer**\n\n1. Monday: 120 crates\n2. Tuesday: 114 crates\n\nanswer: 114"), 114, "a heading, then a numbered list");
  assert.equal(numberIn("## Answer\n3 vans of 14 each is 42.\n\nanswer: 114"), 114);
  assert.equal(numberIn("answer: 42\n\nThe answer 41 would be wrong."), 42, "the instructed form before the loose one");
  assert.equal(numberIn("The answer 41 is tempting but wrong; the answer 42 holds."), 42, "the last loose one when there is no answer line");
  assert.equal(numberIn("Answer:\n\n42"), 42);
  assert.equal(numberIn("answer = -7.5"), -7.5);
  // words between the label and the number: the first number on that line, not the last in the text
  assert.equal(numberIn("answer: about 646.9 km, to 1 decimal place"), 646.9);
  assert.equal(numberIn("answer: 96\nNo — recount.\nanswer: roughly 114 crates"), 114, "the later answer line, whichever form it takes");
  assert.equal(numberIn("answer: the total is 1,234 (rounded to 0 places)"), 1234);
  assert.equal(numberIn("## Answer:\nThe total is 42 crates."), 42, "a label with nothing on its line decides nothing");

  const names = ["Alice", "Bob", "Dave", "Erin", "Frank", "Hank"];
  // the end of a saved lineup6 answer: a heading "Answer", a sentence that opens with another name, then the line
  const tail = "- (6) Frank(3), Hank(4) — adjacent ✓\n\n## Answer\n\nHank is in house 4, so the immediately right house (5) is Bob.\n\nanswer: Bob";
  assert.equal(wordIn(tail, names), "Bob");
  assert.equal(wordIn("answer: Alice\n\nNo: clue 3 rules her out.\n\nanswer: Erin", names), "Erin");
  assert.equal(wordIn("answer: Erin\n\nThe answer Alice would break clue 3.", names), "Erin");
  assert.equal(wordIn("answer: the one in house 4\nthat is Hank", names), "Hank", "an answer line that names nobody falls back to the last name in the text");
  assert.equal(wordIn("The answer is Dave.", names), "Dave");
});

test("answerOf reads a number out of a structured answer and makes none of an empty one", () => {
  for (const [out, want] of [[{ answer: 12 }, 12], [{ result: 5 }, 5], [{ value: "7" }, 7], [12, 12], ["12", 12], [{ answer: "0" }, 0], [{ answer: 0 }, 0], [{ answer: "1,008" }, 1008], [{ answer: "1008 units" }, 1008], [{ answer: [1008] }, 1008], [{ answer: " 3.5 " }, 3.5], [{ answer: "about 12" }, 12], [{ answer: "-4" }, -4]]) assert.equal(answerOf(out), want, JSON.stringify(out));
  // Number() made 0 of each of these — the right answer wherever the truth is 0
  for (const out of [{ answer: "" }, { answer: " " }, { answer: [] }, { answer: false }, { answer: true }, { answer: null }, { answer: {} }, { answer: [1, 2] }, {}, "", [], false, null, undefined, { answer: "none" }, { answer: NaN }]) assert.ok(Number.isNaN(answerOf(out)), JSON.stringify(out) ?? "undefined");
});

test("calc evaluates exactly and rejects what it should", async () => {
  assert.equal(calc("(120 + 35) * 4 - 18"), 602);
  assert.equal(calc("1,200 / 8"), 150);
  assert.equal(calc("-(3+4)×2"), -14);
  assert.equal(calc(" 7 ÷ 2 "), 3.5);
  assert.equal(calc("2 * 3 + 4 * 5"), 26);
  assert.throws(() => calc("2 ** 3"), /expected a number|unexpected/);
  assert.throws(() => calc("5 / 0"), /division by zero/);
  assert.throws(() => calc("process.exit(1)"), /unknown function|expected a number/, "code is not an expression");
  assert.throws(() => calc("(1 + 2"), /missing \)/);
  assert.deepEqual(await calcTool.impl({ expression: "6*7" }), { expression: "6*7", result: 42 });
});
