import { test } from "node:test";
import assert from "node:assert/strict";
import { generate, perturb, unanswerable, storageStays, wordmathTasks } from "../src/tasks/wordmath.js";

const [, wordmath4] = wordmathTasks;
const score = (ctx, n) => [wordmath4.eval.scoreHarness({ work: [], answer: n }, ctx.answer, { ctx }), wordmath4.eval.scoreNoHarness(`answer: ${n}`, ctx.answer, { ctx })];
const seeds = (steps, n = 400) => Array.from({ length: n }, (_, i) => generate(i + 1, steps));
// The other reading worked out from the story's own structure, not from `ops`: a halving moves nothing out.
const total = (p) => {
  let n = 0;
  for (const e of p.events) n += e.kind === "open" || e.kind === "in" ? e.n : e.kind === "out" ? -e.n : e.kind === "vans" ? e.vans * e.each : e.kind === "plusone" ? 1 : 0;
  return n * Number(p.question.match(/accounts for (\d+)/)?.[1] ?? 1);
};

test("a library problem with a halving takes both totals: the books in storage gone, or still in the library", () => {
  let library = 0;
  for (const steps of [2, 4, 8, 12]) for (const p of seeds(steps)) {
    const half = p.events.some((e) => e.kind === "half");
    if (!/the library/.test(p.question) || !half) { assert.equal(storageStays(p), null, p.question); continue; }
    library++;
    assert.equal(storageStays(p), total(p), p.story);
    assert.notEqual(total(p), p.answer);
    for (const r of score(p, p.answer)) assert.deepEqual([r.correct, r.reason], [true, `answer ${p.answer} is right`]);
    for (const r of score(p, total(p))) { assert.equal(r.correct, true); assert.match(r.reason, /still in the library \(\d+ without them\)/); }
    for (const r of score(p, p.answer + 1 === total(p) ? p.answer + 2 : p.answer + 1)) { assert.equal(r.correct, false); assert.match(r.reason, /^answered \d+, expected \d+$/); }
  }
  assert.ok(library > 100, `${library} library problems`);
});

test("the other places are read one way: the total with storage counted is wrong there, and so is any second total with no halving", () => {
  let other = 0;
  for (const p of seeds(6)) if (!/the library/.test(p.question) && p.events.some((e) => e.kind === "half")) { other++; for (const r of score(p, total(p))) assert.equal(r.correct, false, p.question); }
  assert.ok(other > 50);
});

test("a row saved before the events were recorded is read from its story and operations, and a rewording keeps both totals", () => {
  for (const p of seeds(6)) {
    const { events: _e, scene: _s, lines: _l, ...old } = p;
    assert.equal(storageStays(old), storageStays(p));
    for (const kind of ["paraphrase", "format", "typos"]) { const q = perturb(p, kind, 9); if (q) assert.equal(storageStays(q), storageStays(p), kind); }
  }
});

test("a problem with a quantity missing has no second total, and a scorer handed no context reads one", () => {
  for (const p of seeds(4, 100)) assert.equal(storageStays(unanswerable(p)), null);
  const p = seeds(4).find((x) => storageStays(x) !== null);
  assert.equal(wordmath4.eval.scoreHarness({ answer: storageStays(p) }, p.answer).correct, false);
  assert.equal(wordmath4.eval.scoreHarness({ answer: p.answer }, p.answer).correct, true);
});
