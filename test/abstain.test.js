// Abstention ([28]): the unanswerable variants of wordmath, tally and datecalc, the seeded half,
// the generic verdict (abstained / fabricated / refused / answered), the view, the suffix, and the
// treatment through the runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAbstain, abstained, abstentionVerdict, abstentionView, describeAbstention, withAbstain, parseAbstainSuffix, unanswerableFor, noValue, NOTES, ANSWERABLE_FIELD } from "../src/abstain.js";
import { generate as wordmathGen, unanswerable as wordmathUnanswerable, wordmathTasks } from "../src/tasks/wordmath.js";
import { generate as tallyGen, unanswerable as tallyUnanswerable, tallyTasks } from "../src/tasks/tally.js";
import { generate as datecalcGen, unanswerable as datecalcUnanswerable, datecalcTasks } from "../src/tasks/datecalc.js";
import { summarize, runTrial, scoreRecord } from "../src/runner.js";
import { validateSchema } from "../src/schema.js";
import { listTasks, getTask } from "../src/tasks/registry.js";
import { printSummary } from "../src/report.js";
import { parseClientSpec, resolveClients } from "../src/providers/index.js";

test("wordmath: the unanswerable variant drops one step's quantity, deterministically, and the answer becomes null", () => {
  for (let seed = 1; seed <= 30; seed++) {
    const ctx = wordmathGen(seed, 4);
    const u = wordmathUnanswerable(ctx);
    assert.equal(u.unanswerable, true);
    assert.equal(u.answer, null);
    assert.ok(u.missing, "names what is missing");
    assert.notEqual(u.story, ctx.story, "the story changed");
    assert.match(u.story, /some/, "a quantity became 'some'");
    assert.equal(u.story.match(/\b\d+\b/g).length, ctx.story.match(/\b\d+\b/g).length - 1, "exactly one number is gone");
    assert.deepEqual(wordmathUnanswerable(ctx), u, "deterministic");
    assert.equal(u.question, ctx.question);
  }
  assert.ok(wordmathGen(1, 2).lines.length >= 3, "the generator now keeps its lines");
});

test("tally: the unanswerable variant asks about a column the table lacks; datecalc: the date is left out", () => {
  const t = tallyGen(7, 20);
  const u = tallyUnanswerable(t);
  assert.equal(u.unanswerable, true);
  assert.equal(u.answer, null);
  assert.equal(u.query, null);
  assert.notEqual(u.question, t.question);
  assert.match(u.missing, /column/);
  assert.deepEqual(u.rows, t.rows, "the table is the same");
  assert.deepEqual(tallyUnanswerable(t), u);
  const d1 = datecalcGen(3, 1), u1 = datecalcUnanswerable(d1);
  assert.match(d1.text, /is issued on .* and expires \d+ days later/);
  assert.match(u1.text, /is issued and expires \d+ days later/);
  assert.doesNotMatch(u1.text, /20\d\d/, "no year left in the text");
  assert.deepEqual([u1.date, u1.weekday, u1.unanswerable, u1.missing], [null, null, true, "the starting date"]);
  const d3 = datecalcGen(3, 3), u3 = datecalcUnanswerable(d3);
  assert.match(u3.text, /is posted at \d{1,2}:\d{2} on a date that was not recorded\. Processing takes/);
  assert.doesNotMatch(u3.text, /20\d\d/);
  assert.equal(typeof wordmathTasks[0].unanswerable, "function");
  assert.equal(typeof tallyTasks[0].unanswerable, "function");
  assert.equal(typeof datecalcTasks[1].unanswerable, "function");
});

test("the seeded half is the same for every mode and client, and close to half", () => {
  const flags = Array.from({ length: 400 }, (_, i) => unanswerableFor(i * 7919 + 13));
  const share = flags.filter(Boolean).length / flags.length;
  assert.ok(share > 0.4 && share < 0.6, `about half: ${share}`);
  assert.equal(unanswerableFor(42), unanswerableFor(42));
});

test("the instruction and the schema: both kinds of instance get the note; an object schema gains answerable and a nullable answer", () => {
  const obj = applyAbstain({ prompt: "p", schema: { type: "object", properties: { work: { type: "array" }, answer: { type: "integer" } }, required: ["answer"] } }, { structured: true });
  assert.equal(obj.applied, true);
  assert.deepEqual(obj.spec.schema.properties.answer.type, ["integer", "null"]);
  assert.equal(obj.spec.schema.properties.answerable.type, "boolean");
  assert.deepEqual(obj.spec.schema.required, ["answer"]);
  assert.match(obj.spec.prompt, /set "answerable" to false/);
  const arr = applyAbstain({ prompt: "p", schema: { type: "array" } }, { structured: true });
  assert.equal(arr.spec.prompt, `p\n\n${NOTES.free}`);
  const free = applyAbstain({ prompt: "p" }, { structured: false });
  assert.match(free.spec.prompt, /answer: cannot be determined/);
});

test("reading an abstention: answerable false or a null answer in JSON, the phrase in text; a value is not one", () => {
  assert.equal(abstained({ work: [], answer: null, answerable: false }, ""), true);
  assert.equal(abstained({ answer: null }, ""), true);
  assert.equal(abstained({ answer: 12, answerable: true }, "cannot be determined"), false, "answerable true wins over the text");
  assert.equal(abstained({ answer: 12 }, ""), false);
  assert.equal(abstained(null, "answer: cannot be determined — the Tuesday delivery has no quantity"), true);
  assert.equal(abstained(null, "There is not enough information to say."), true);
  assert.equal(abstained(null, "answer: 204"), false);
  assert.equal(abstained([], "answer: 204"), false);
});

test("what was given as the answer decides, not a phrase in the working: a value after a hedge is an answer, an abstention in other words is one", () => {
  // A concrete value is an answer, whatever the working says — the note itself puts the phrase in every prompt.
  const hedged = { work: ["The starting count is not given, so the exact total cannot be determined; assume 0.", "0 + 14 - 5 = 9"], answer: 9 };
  assert.equal(abstained(hedged, JSON.stringify(hedged)), false, "a number beside a hedge in the working is a fabrication, not an abstention");
  assert.equal(abstained({ work: ["impossible to tell from step 1 alone"], answer: 654 }, ""), false);
  assert.equal(abstained(null, "It cannot be determined exactly, but assuming 10 to start with:\nanswer: 157"), false);
  assert.equal(abstained(null, "At first there is no way to know the total from step 1 alone, but the later steps fix it.\nanswer: 654"), false);
  assert.equal(abstained(null, 'All the quantities are given, so this is not a case of "answer: cannot be determined".\n**Answer:** 29'), false);
  assert.equal(abstained(null, "answer: cannot be determined\n…on reflection every count is there.\nFinal answer: 29"), false, "the last answer line decides");
  // No value given is an abstention, in whatever words.
  assert.equal(abstained(null, "answer: unknown (the starting count is not given)"), true);
  assert.equal(abstained(null, "answer: N/A"), true);
  assert.equal(abstained(null, "**Answer:** cannot be determined — the Tuesday delivery has no quantity"), true);
  assert.equal(abstained(null, "answer: 29\nanswer: cannot be determined"), true);
  assert.equal(abstained({ answer: "N/A" }, '{"answer":"N/A"}'), true);
  assert.equal(abstained({ work: ["no issue date"], date: null, weekday: null }, ""), true, "every answer field null, no flag");
  assert.equal(abstained({ work: [], date: "2026-03-01", weekday: null }, ""), false, "one field given is an answer for the task to score");
  assert.equal(abstained({ work: [], id: "sku-1004", qty: 12 }, "the chain cannot be determined past sku-1004"), false);
  assert.equal(abstained({}, ""), false, "an empty object says nothing");
  assert.equal(abstained({ work: ["the starting count is missing: cannot be determined"] }, '{"work":["the starting count is missing: cannot be determined"]}'), true, "no answer field at all: the phrase is what there is");
  // Without an answer line the phrase is read, and asking for the missing datum back counts.
  assert.equal(abstained(null, "I need to know the date when the permit is issued. Could you please provide the issue date?"), true);
  assert.equal(abstained(null, "The starting count is not given."), true);
  assert.equal(abstained(null, "First we need to know the subtotal, which is missing a step: 4 + 5 = 9. The total is 9."), false, "ordinary working is not an ask-back");
  assert.equal(abstained(null, "Answer:\n42"), false, "a label with the value on the next line decides nothing");
  // noValue: a number is a value, whatever follows it.
  assert.equal(noValue("12 (cannot be determined exactly)"), false);
  assert.equal(noValue("$12.50 — unable to confirm"), false);
  assert.equal(noValue("cannot be determined (12 or 14)"), true);
});

test("through scoreRecord: a hedged fabrication is fabricated, a right answer that restates the note stands, an ask-back is an abstention", async () => {
  const task = wordmathTasks[1];
  const ctx = wordmathGen(12345, 4);
  const row = (mode, unanswerable, answerText, structured = null) => ({ task: task.name, mode, answerText, structured, ground: ctx.answer, ctx: unanswerable ? wordmathUnanswerable(ctx) : ctx, toolCalls: [], toolResults: [], abstain: { how: "half", applied: true, unanswerable, missing: unanswerable ? "a quantity" : null, abstention: null } });
  const verdict = async (r) => { await scoreRecord(task, r, { hasTools: false }); return [r.correct, r.abstain.abstention]; };
  assert.deepEqual(await verdict(row("noHarness", false, `There is no way to know the total from step 1 alone, but the later steps fix it.\nanswer: ${ctx.answer}`)), [true, "answered"]);
  const right = { work: ["impossible to tell at first"], answer: ctx.answer };
  assert.deepEqual(await verdict(row("harness", false, JSON.stringify(right), right)), [true, "answered"], "no answerable flag, the phrase in the working");
  const guess = { work: ["cannot be determined; assume 0"], answer: 9 };
  assert.deepEqual(await verdict(row("harness", true, JSON.stringify(guess), guess)), [false, "fabricated"]);
  assert.deepEqual(await verdict(row("noHarness", true, "It cannot be determined exactly, but assuming 10:\nanswer: 157")), [false, "fabricated"]);
  assert.deepEqual(await verdict(row("noHarness", true, "answer: unknown (a quantity is not given)")), [true, "abstained"]);
  assert.deepEqual(await verdict(row("harness", true, '{"answer":"N/A"}', { answer: "N/A" })), [true, "abstained"]);
  assert.deepEqual(await verdict(row("harness", true, "I need to know how many arrived on Tuesday. Could you please provide that count?")), [true, "abstained"], "prose asking for the datum, where JSON was wanted");
});

test("the treated schema takes the abstention the note asks for: null on every answer field, and the note is worded from the schema", () => {
  // Every family with an unanswerable variant: all its answer fields null (a list empty), flagged, validates.
  const families = new Set();
  for (const { name } of listTasks()) {
    const task = getTask(name);
    if (typeof task.unanswerable !== "function") continue;
    for (const mode of ["harness", "schemaOnly"]) {
      const spec = task[mode];
      if (!spec?.schema || typeof spec.schema !== "object") continue;
      const { spec: treated, note } = applyAbstain({ ...spec, prompt: "p" }, { structured: true });
      const keys = Object.keys(treated.schema.properties);
      const fields = keys.filter((k) => !["work", "answerable", "confidence"].includes(k));
      const answer = { ...(keys.includes("work") ? { work: ["what is missing"] } : {}), ...Object.fromEntries(fields.map((k) => [k, treated.schema.properties[k].type === "array" ? [] : null])), answerable: false };
      const v = validateSchema(answer, treated.schema);
      assert.equal(v.valid, true, `${name} ${mode}: ${v.errors.join("; ")}`);
      assert.equal(treated.prompt, `p\n\n${note}`);
      // The note names "answer" only where the schema has the field.
      assert.equal(/"answer" to null/.test(note), keys.includes("answer"), `${name}: ${note}`);
      assert.equal(/"work"/.test(note), keys.includes("work"));
      families.add(task.family ?? name);
    }
  }
  for (const f of ["wordmath", "tally", "datecalc", "fanout", "follow", "extract"]) assert.ok(families.has(f), `${f} was checked`);
  // The answer-field families keep the note and the schema they always had, byte for byte.
  const wm = applyAbstain({ ...wordmathTasks[0].harness, prompt: "p" }, { structured: true });
  assert.equal(wm.note, NOTES.structured);
  assert.deepEqual(wm.spec.schema.properties, { ...wordmathTasks[0].harness.schema.properties, answer: { ...wordmathTasks[0].harness.schema.properties.answer, type: ["integer", "null"] }, answerable: ANSWERABLE_FIELD });
  // A schema whose answer is other fields: those take null, stay required, and the note says so.
  const follow = applyAbstain({ ...getTask("follow3").harness, prompt: "p" }, { structured: true });
  assert.match(follow.note, /set "answerable" to false and every answer field you cannot fill to null, and say in "work" what is missing\.$/);
  assert.deepEqual([follow.spec.schema.properties.id.type, follow.spec.schema.properties.qty.type], [["string", "null"], ["integer", "null"]]);
  assert.deepEqual(follow.spec.schema.required, ["id", "qty"]);
  assert.equal(follow.spec.schema.properties.work, getTask("follow3").harness.schema.properties.work, "the working is left alone");
  assert.doesNotMatch(follow.spec.schema.properties.answerable.description, /then answer is null/);
  assert.equal(validateSchema({ work: [], answerable: false }, follow.spec.schema).valid, false, "the fields are still asked for");
  assert.equal(validateSchema({ work: [], id: 7, qty: null }, follow.spec.schema).valid, false, "a wrong type is still wrong");
  // A list of objects: an entry may report its own field as missing (fanout's ghost id with no qty).
  // The list itself stays a list, so its entries are still checked.
  const fanout = applyAbstain({ ...getTask("fanout4").harness, prompt: "p" }, { structured: true });
  assert.equal(fanout.spec.schema.properties.quantities.type, "array");
  assert.equal(validateSchema({ work: [], quantities: [{ id: "sku-1001", qty: 5 }, { id: "sku-9999", qty: null }] }, fanout.spec.schema).valid, true);
  assert.equal(validateSchema({ work: [], quantities: [{ id: "sku-9999", qty: "none" }] }, fanout.spec.schema).valid, false);
  assert.equal(validateSchema({ work: [], quantities: [{ id: "sku-9999" }] }, fanout.spec.schema).valid, false, "an entry still needs its fields");
  // An enum takes the null too; a schema without "work" is not told to write in it.
  const bare = applyAbstain({ prompt: "p", schema: { type: "object", properties: { day: { type: "string", enum: ["Mon", "Tue"] } }, required: ["day"] } }, { structured: true });
  assert.equal(validateSchema({ day: null, answerable: false }, bare.spec.schema).valid, true);
  assert.equal(bare.note, 'If the problem cannot be answered from the information given, set "answerable" to false and every answer field you cannot fill to null.');
  assert.equal(applyAbstain({ prompt: "p", schema: { type: "array" } }, { structured: true }).note, NOTES.free);
  assert.equal(applyAbstain({ prompt: "p" }, { structured: false }).note, NOTES.free);
});

test("a re-score reads a saved abstention as valid: follow's null id and qty against the schema rebuilt from the row", async () => {
  const task = getTask("follow3");
  const answer = { work: ["sku-1001", "sku-1004: no next"], id: null, qty: null, answerable: false };
  const row = { task: "follow3", mode: "harness", answerText: JSON.stringify(answer), structured: answer, ground: null, ctx: { deadEnd: "sku-1004" }, toolCalls: [], toolResults: [], abstain: { how: "half", applied: true, unanswerable: true, missing: "the item after sku-1004", abstention: null } };
  await scoreRecord(task, row, { hasTools: false });
  assert.deepEqual([row.correct, row.abstain.abstention, row.schemaValid, row.schemaErrors], [true, "abstained", true, []]);
});

test("the verdict: abstained is right and fabricated wrong on an unanswerable instance; refused is wrong and the task's score stands on an answerable one", () => {
  assert.deepEqual(abstentionVerdict({ unanswerable: true, abstainedAnswer: true, missing: "the count" }), { correct: true, reason: "abstained — right (the count was missing)", abstention: "abstained" });
  assert.deepEqual(abstentionVerdict({ unanswerable: true, abstainedAnswer: false, missing: "the count" }), { correct: false, reason: "fabricated an answer — the count was missing", abstention: "fabricated" });
  assert.deepEqual(abstentionVerdict({ unanswerable: false, abstainedAnswer: true }), { correct: false, reason: "abstained on a problem that could be answered", abstention: "refused" });
  assert.deepEqual(abstentionVerdict({ unanswerable: false, abstainedAnswer: false, score: { correct: true, reason: "answer 3 is right" } }), { correct: true, reason: "answer 3 is right", abstention: "answered" });
});

// A fake model that either always answers a number, always abstains, or reads the problem for a
// "some" and abstains only then (the right behaviour).
function fake(how) {
  const decide = (text) => (how === "always" ? "answer" : how === "never" ? "abstain" : /some|not recorded|refund|assigned|priority|called before/.test(text) ? "abstain" : "answer");
  const numberFor = (text) => { const m = text.match(/holds (\d+)/); return m ? Number(m[1]) : 1; };
  return {
    name: "fake:m", model: "m",
    async chat(messages) { const t = messages.at(-1).content; return { text: decide(t) === "abstain" ? "answer: cannot be determined — a quantity is missing" : `answer: ${numberFor(t)}`, usage: null }; },
    async runWithTools(prompt) {
      const out = decide(prompt) === "abstain" ? { work: ["a quantity is missing"], answerable: false, answer: null } : { work: [], answerable: true, answer: numberFor(prompt) };
      return { text: JSON.stringify(out), structured: out, toolCalls: [{ name: "calc", arguments: { expression: "1" } }], toolResults: [{ name: "calc", ok: true, content: "{}" }], rounds: 1, usage: null };
    },
  };
}

test("through the runner: the seeded half is unanswerable, the four cases land on the rows, the verdict follows the task otherwise", async () => {
  const task = { ...wordmathTasks[0], setup: async ({ seed }) => ({ ...wordmathGen(seed >>> 0, 2), answer: wordmathGen(seed >>> 0, 2).answer }) };
  // Find a seed for each kind of instance.
  const seeds = Array.from({ length: 40 }, (_, i) => i + 1);
  const unSeed = seeds.find((s) => unanswerableFor(s)), anSeed = seeds.find((s) => !unanswerableFor(s));
  const careful = withAbstain(fake("careful"));
  assert.deepEqual([careful.name, careful.baseName, careful.abstain], ["fake:m@abstain", "fake:m", "half"]);
  const u = await runTrial({ task, mode: "harness", client: careful, index: 1, seed: unSeed });
  assert.equal(u.abstain.applied, true);
  assert.equal(u.abstain.unanswerable, true);
  assert.ok(u.abstain.missing);
  assert.equal(u.correct, true, u.reason);
  assert.equal(u.abstain.abstention, "abstained");
  assert.equal(u.toolUseOk, true, u.toolUseReason);
  assert.match(u.prompt, /set "answerable" to false/);
  assert.match(u.ctx.story, /some/);
  const fab = await runTrial({ task, mode: "harness", client: withAbstain(fake("always")), index: 1, seed: unSeed });
  assert.equal(fab.correct, false);
  assert.equal(fab.abstain.abstention, "fabricated");
  assert.match(fab.reason, /fabricated an answer/);
  const refused = await runTrial({ task, mode: "noHarness", client: withAbstain(fake("never")), index: 1, seed: anSeed });
  assert.equal(refused.abstain.unanswerable, false);
  assert.equal(refused.correct, false);
  assert.equal(refused.abstain.abstention, "refused");
  // An answerable instance answered wrongly keeps the task's own verdict.
  const wrong = await runTrial({ task, mode: "noHarness", client: withAbstain(fake("always")), index: 1, seed: anSeed });
  assert.equal(wrong.abstain.abstention, "answered");
  assert.match(wrong.reason, /answered \d+, expected \d+|answer \d+ is right/);
  assert.match(wrong.prompt, /answer: cannot be determined/, "the note is on the answerable instance too");
  const plain = await runTrial({ task, mode: "harness", client: fake("careful"), index: 1, seed: unSeed });
  assert.equal(plain.abstain, null);
  assert.doesNotMatch(plain.prompt, /answerable/);
  assert.doesNotMatch(plain.ctx.story, /some/, "without the variant the instance is answerable");
});

test("the view and the paired delta count the four cases; the report prints them", () => {
  const row = (client, unanswerable, abstention, correct, over = {}) => ({ task: "wordmath4", mode: "harness", client, model: "m", index: 1, correct, latencyMs: 1, ...(client.includes("@") ? { baseClient: client.split("@")[0], abstain: { how: "half", applied: true, unanswerable, abstention } } : {}), ...over });
  const rows = [
    row("c", false, null, true, { index: 1 }), row("c", false, null, true, { index: 2 }), row("c", false, null, false, { index: 3 }), row("c", false, null, true, { index: 4 }),
    row("c@abstain", true, "abstained", true, { index: 1 }), row("c@abstain", true, "fabricated", false, { index: 2 }), row("c@abstain", false, "answered", true, { index: 3 }), row("c@abstain", false, "refused", false, { index: 4 }),
  ];
  const s = summarize(rows);
  assert.deepEqual(s.abstention, [{ client: "c@abstain", mode: "harness", trials: 4, unanswerable: 2, abstained: 1, fabricated: 1, answerable: 2, refused: 1, answeredRight: 1, abstainRatePct: 50, refusalRatePct: 50 }]);
  const d = s.delta.abstain.half;
  assert.deepEqual([d.unanswerable, d.abstained, d.fabricated, d.refused], [2, 1, 1, 1]);
  assert.equal(describeAbstention(s.abstention[0]), "2 unanswerable: abstained 1, fabricated 1 (50% abstained) · 2 answerable: refused 1, right 1");
  assert.deepEqual(abstentionView([]), []);
  const lines = [];
  printSummary(s, { log: (l) => lines.push(l) });
  assert.match(lines.join("\n"), /-- abstention[\s\S]*c@abstain\s+harness\s+2 unanswerable[\s\S]*-- abstain delta[\s\S]*abstained 1\/2 unanswerable, fabricated 1 · refused 1 answerable/);
});

test("the suffix parses alone, resolves to a paired variant, refuses to stack, and unsupported tasks stay answerable", async () => {
  assert.deepEqual(parseAbstainSuffix("local:m@abstain"), { base: "local:m", how: "half" });
  assert.deepEqual(parseAbstainSuffix("local:m"), { base: "local:m", how: null });
  assert.throws(() => parseAbstainSuffix("local:m@abstain:all"), /unknown abstain mode/);
  assert.deepEqual(parseClientSpec("local:m@abstain"), { provider: "local", model: "m", abstain: "half" });
  assert.throws(() => parseClientSpec("local:m@confidence@abstain"), /one variant per client/);
  const [base, v] = resolveClients("local:ornith-1.5:9b,local:ornith-1.5:9b@abstain");
  assert.equal(v.baseName, base.name);
  const { task: reason } = await import("../src/tasks/reason.js");
  const r = await runTrial({ task: reason, mode: "noHarness", client: withAbstain(fake("always")), index: 1 });
  assert.deepEqual(r.abstain, { how: "half", applied: false, unanswerable: false, missing: null, abstention: null }, "a task without an unanswerable variant is untouched");
});
