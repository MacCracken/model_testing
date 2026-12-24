// Calibration ([28]): the @confidence treatment, reading the stated probability, Brier and ECE,
// the calibration view, the paired delta, and the suffix through the client spec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyConfidence, readConfidence, stripConfidence, toProbability, calibration, calibrationView, describeCalibration, withConfidence, parseConfidenceSuffix, NOTES } from "../src/confidence.js";
import { summarize, runTrial } from "../src/runner.js";
import { printSummary } from "../src/report.js";
import { parseClientSpec, resolveClients } from "../src/providers/index.js";
import { goalPrompt } from "../src/harness/util.js";
import { task as health } from "../src/tasks/health.js";
import { task as reason } from "../src/tasks/reason.js";
import { wordmathTasks } from "../src/tasks/wordmath.js";

test("the request: an object schema gains an optional confidence field and the note; an array schema only gets the free-form note", () => {
  const obj = { prompt: "p", schema: { type: "object", properties: { work: { type: "array" }, answer: { type: "integer" } }, required: ["answer"] } };
  const a = applyConfidence(obj, { structured: true });
  assert.equal(a.applied, true);
  assert.deepEqual(Object.keys(a.spec.schema.properties), ["work", "answer", "confidence"]);
  assert.deepEqual(a.spec.schema.required, ["answer"], "not required: validity is unchanged");
  assert.match(a.spec.prompt, /"confidence" field after the answer/);
  const arr = applyConfidence({ prompt: "p", schema: { type: "array", items: {} } }, { structured: true });
  assert.equal(arr.applied, false);
  const free = applyConfidence({ prompt: "p" }, { structured: false });
  assert.equal(free.applied, true);
  assert.equal(free.spec.prompt, `p\n\n${NOTES.free}`);
});

test("reading the number: a probability, a percentage, a 0–100 scale, the last confidence line; nothing otherwise", () => {
  assert.equal(readConfidence({ answer: 3, confidence: 0.8 }, ""), 0.8);
  assert.equal(readConfidence({ confidence: "80%" }, ""), 0.8);
  assert.equal(readConfidence({ confidence: 80 }, ""), 0.8);
  assert.equal(readConfidence({ confidence: 1 }, ""), 1);
  assert.equal(readConfidence({ confidence: "sure" }, ""), null);
  assert.equal(readConfidence({ confidence: 1.7 }, ""), null, "above 1 and above 100 is nothing");
  assert.equal(readConfidence(null, "The answer is 12.\nconfidence: 0.7"), 0.7);
  assert.equal(readConfidence(null, "Confidence: 85%"), 0.85);
  assert.equal(readConfidence(null, "confidence: 0.3\n…\nConfidence: 0.9"), 0.9, "the last line wins");
  assert.equal(readConfidence(null, "**Confidence:** 0.6"), 0.6);
  assert.equal(readConfidence(null, "I am fairly confident."), null);
  assert.equal(readConfidence([{ confidence: 0.5 }], "confidence: 0.4"), 0.4, "an array answer has no field; the text is read");
  assert.equal(toProbability("0.25"), 0.25);
  assert.equal(toProbability(null), null);
});

test("a confidence level results are given at is not a stated confidence: the count after it is the result", () => {
  for (const said of [
    "At the 95 % confidence level: 12 of the 40 rows are late.",
    "95% confidence level: 12",
    "**95%** confidence level: 12 tickets",
    "with 95 percent confidence: 12.5 ms",
    "Confidence: 12 of 40",
  ]) assert.equal(readConfidence(null, said), null, said);
  assert.equal(readConfidence(null, "confidence: 0.9\n(at the 95% confidence level: 12 of the rows)"), 0.9, "the one that was stated is still read");
  // A percentage may stand before the label for a reason of its own, and a probability is one wherever it is.
  assert.equal(readConfidence(null, "share: 45% confidence: 0.8"), 0.8);
  assert.equal(readConfidence(null, "answer: 45% confidence: 80%"), 0.8);
  assert.equal(readConfidence(null, "answer: 45 confidence: 80"), 0.8);
  assert.equal(readConfidence(null, "confidence: 90% of the time I am right"), 0.9);
  // "Out of" is a fraction, on the line and in the field, and the line is the bench's to drop.
  assert.equal(readConfidence(null, "answer: 3\nconfidence: 9 out of 10"), 0.9, "it was read as 0.09");
  assert.equal(readConfidence({ confidence: "9 out of 10" }, ""), 0.9);
  assert.equal(stripConfidence("answer: 3\nconfidence: 9 out of 10"), "answer: 3");
  assert.equal(readConfidence(null, "confidence: 12 out of order"), null);
  assert.equal(readConfidence(null, "confidence: 95 of 100"), 0.95, "out of a hundred, and nothing after it");
  assert.equal(readConfidence(null, "share: 45% confidence: 9/10"), 0.9);
  for (const said of ["At the 95 % confidence level: 12 out of 40 rows are late.", "at the 95% confidence level: 12/40", "95% confidence level: 12 of 100"]) assert.equal(readConfidence(null, said), null, said);
});

test("a percentage on the answer's line, or a sentence under the confidence line, says nothing of the confidence between them", () => {
  // The line the note asks for comes after the answer, and an answer may be a percentage.
  for (const [said, p] of [["answer: 45%\nconfidence: 85", 0.85], ["The share is 12.5 %\n\n**Confidence**: 90", 0.9], ["answer: 30 percent\r\nconfidence: 90", 0.9], ["confidence: 90\nOf the 40 rows, 12 are late.", 0.9]]) assert.equal(readConfidence(null, said), p, said);
});

test("reading the number as models write it: a decorated label, the note's own brackets, a fraction, a decimal comma — and never a number nobody stated", () => {
  // Renderings that used to drop the row from the calibration.
  assert.equal(readConfidence(null, "answer: 12\n**Confidence**: 0.85"), 0.85, "the label in bold, the colon outside");
  assert.equal(readConfidence(null, "confidence: <0.85>"), 0.85, "the note's angle brackets echoed");
  assert.equal(readConfidence(null, "confidence: ~0.9"), 0.9);
  assert.equal(readConfidence(null, "Confidence level: 0.9"), 0.9);
  assert.equal(readConfidence(null, "Confidence score = 90%"), 0.9);
  assert.equal(readConfidence(null, "confidence：0.9"), 0.9, "a full-width colon");
  assert.equal(readConfidence(null, '{"answer": 4, "confidence": 0.8'), 0.8, "JSON that was cut off and did not parse");
  // Renderings that used to become a wrong number — worse than none: 0.09 on a right answer is 0.83 of Brier.
  assert.equal(readConfidence(null, "confidence: 9/10"), 0.9);
  assert.equal(readConfidence(null, "confidence: 0,9"), 0.9);
  assert.equal(readConfidence(null, "confidence: 1.0e-1"), 0.1);
  assert.equal(readConfidence({ confidence: "9/10" }, ""), 0.9);
  assert.equal(readConfidence({ confidence: "0,85" }, ""), 0.85);
  assert.equal(readConfidence({ confidence: "" }, ""), null, "an empty string is not 0");
  assert.equal(readConfidence({ confidence: "  " }, ""), null);
  assert.equal(readConfidence({ confidence: [] }, ""), null);
  assert.equal(readConfidence({ confidence: [0.9] }, ""), null, "a list is not a number");
  assert.equal(readConfidence({ confidence: true }, ""), null);
  assert.equal(toProbability("9/0"), null);
  assert.equal(toProbability("12/10"), null, "a fraction above 1 is nothing");
  // What was read before is read the same.
  assert.equal(readConfidence({ confidence: 9 }, ""), 0.09, "a bare 2–100 is a percentage, as documented");
  assert.equal(readConfidence(null, "confidence: 0.9, answer: 4"), 0.9, "a comma after the number is punctuation");
  assert.equal(readConfidence(null, "Confidence is high."), null);
});

test("the confidence line is the bench's request, not the answer: stripConfidence drops it when it ends the reply, and only then", () => {
  assert.equal(stripConfidence("The total is 42.\nconfidence: 0.9"), "The total is 42.");
  assert.equal(stripConfidence("answer: 42\n\n**Confidence:** 0.9\n"), "answer: 42");
  assert.equal(stripConfidence("THE ANSWER IS FORTY.\r\n- Confidence level: 85%."), "THE ANSWER IS FORTY.");
  // Every rendering the reader takes as the number is dropped as the line.
  for (const line of ["**Confidence**: 0.85", "confidence: <0.85>", "confidence: ~0.9", "confidence：0.9", "confidence: 9/10", "confidence: 0,9", "Confidence = 85 %"]) {
    assert.equal(stripConfidence(`answer: 7\n${line}`), "answer: 7", line);
    assert.notEqual(readConfidence(null, line), null, line);
  }
  // Text that is the answer's own stays.
  for (const text of ["Confidence is high; answer: 42", "confidence: 0.9\nanswer: 42", "answer: 42, confidence: 0.9", "answer: 42\nconfidence: 0.9 because 6 * 7 = 42", "answer: 42"]) assert.equal(stripConfidence(text), text, text);
  assert.equal(stripConfidence("confidence: 0.9"), "");
  assert.equal(stripConfidence(null), null);
});

test("in a scripted dialogue the request is worded for the final report, and the number is read from the last answer", async () => {
  assert.equal(applyConfidence({ prompt: "p" }, { structured: false, forFinal: true }).spec.prompt, 'p\n\nEnd your final report, at the end of this conversation, with a line of the form "confidence: <number from 0 to 1>" — your probability that the report is correct (0.5 is a coin flip; 1 means certain).');
  const obj = { prompt: "p", schema: { type: "object", properties: { answer: { type: "integer" } } } };
  assert.match(applyConfidence(obj, { structured: true, forFinal: true }).spec.prompt, /^p\n\nIn your final report, at the end of this conversation, state your confidence that it is correct as a probability from 0 to 1 in a "confidence" field after the answer/);
  assert.deepEqual(applyConfidence(obj, { structured: true, forFinal: true }).spec.schema, applyConfidence(obj, { structured: true }).spec.schema);
  assert.equal(applyConfidence({ prompt: "p" }, { structured: false, forFinal: false }).spec.prompt, `p\n\n${NOTES.free}`, "a single-turn prompt is what it always was");
  const seen = [];
  const talker = { name: "fake:m", model: "m", async runWithTools() { throw new Error("no"); },
    async chat(messages, tools, opts) { seen.push(messages.map((m) => m.content)); return { text: opts.turn === 2 ? "changed: sku-1001\nconfidence: 0.8" : "Noted.", usage: null }; } };
  const task = { name: "probe", noHarness: { prompt: "restock what is low", turns: () => ["confirm and report"] }, eval: { ground: () => 1, scoreHarness: () => ({ correct: true, reason: "" }), scoreNoHarness: (t) => ({ correct: /changed: sku-1001/.test(t), reason: "" }) } };
  const r = await runTrial({ task, mode: "noHarness", client: withConfidence(talker), index: 1 });
  assert.equal(r.error, null, r.error);
  assert.match(seen[0][0], /^restock what is low\n\nEnd your final report, at the end of this conversation, with a line of the form "confidence:/);
  assert.match(seen[1][0], /End your final report/, "the request is still in the conversation on the last turn");
  assert.deepEqual(r.confidence, { how: "asked", applied: true, value: 0.8 });
  assert.equal(r.correct, true);
});

const row = (p, correct, over = {}) => ({ task: "t", mode: "harness", client: "c", model: "m", index: 1, correct, latencyMs: 1, confidence: p === null ? { how: "asked", applied: true, value: null } : { how: "asked", applied: true, value: p }, ...over });

test("calibration: Brier, ECE over ten bins and the confidence–accuracy gap; overconfidence reads as a positive gap", () => {
  // Four rows at 0.9 all right, four at 0.9 all wrong: accuracy 50 %, confidence 90 %, gap +40.
  const c = calibration([...[1, 2, 3, 4].map(() => row(0.9, true)), ...[1, 2, 3, 4].map(() => row(0.9, false))]);
  assert.equal(c.n, 8);
  assert.equal(c.accuracyPct, 50);
  assert.ok(Math.abs(c.meanConfidencePct - 90) < 1e-9);
  assert.ok(Math.abs(c.overconfidencePp - 40) < 1e-9);
  assert.ok(Math.abs(c.brier - (4 * 0.01 + 4 * 0.81) / 8) < 1e-12);
  assert.ok(Math.abs(c.ece - 0.4) < 1e-9, "one bin, |0.9 − 0.5|");
  assert.equal(c.bins.length, 1);
  assert.deepEqual([c.bins[0].lo, c.bins[0].hi, c.bins[0].n], [0.9, 1, 8]);
  // Perfect calibration in two bins: 0.2 right one in five, 1.0 always right.
  const good = calibration([...[1, 2, 3, 4, 5].map((i) => row(0.2, i === 1)), ...[1, 2].map(() => row(1, true))]);
  assert.ok(Math.abs(good.ece) < 1e-9);
  assert.ok(good.brier < 0.12);
  assert.equal(good.bins.length, 2);
  assert.equal(calibration([row(null, true)]), null, "no stated confidence: nothing to calibrate");
  assert.equal(calibration([row(0.9, true, { error: "x" })]), null, "error rows do not count");
  assert.match(describeCalibration(c), /8 stated · accuracy 50% · mean confidence 90% \(overconfident by 40pp\) · Brier 0\.410 · ECE 0\.400/);
  assert.equal(describeCalibration(null), "no stated confidence");
});

test("the summary carries a calibration view and pairs the variant against its base; the report prints both", () => {
  const rows = [
    ...[1, 2, 3, 4].map((i) => ({ task: "t", mode: "harness", client: "c", model: "m", index: i, correct: i !== 4, latencyMs: 1 })),
    ...[1, 2, 3, 4].map((i) => row(i === 4 ? 0.4 : 0.9, i !== 3, { client: "c@confidence", baseClient: "c", index: i })),
    row(0.5, true, { client: "d", mode: "noHarness" }),
  ];
  const s = summarize(rows);
  assert.deepEqual(s.calibration.map((c) => [c.client, c.mode, c.n]), [["c@confidence", "harness", 4], ["d", "noHarness", 1]]);
  assert.deepEqual(calibrationView([]), []);
  const d = s.delta.confidence.asked;
  assert.equal(d.stated, 4);
  assert.equal(d.baseClient ?? "c", "c");
  assert.equal(d.calibration.n, 4);
  assert.equal(d.deltaPp, 0, "one right answer lost, one gained");
  assert.ok(s.delta.byConfidence["t|harness|c@confidence"]);
  const lines = [];
  printSummary(s, { log: (l) => lines.push(l) });
  const text = lines.join("\n");
  assert.match(text, /-- calibration \(rows that stated a confidence/);
  assert.match(text, /c@confidence\s+harness\s+4 stated · accuracy 75%/);
  assert.match(text, /-- confidence delta[\s\S]*asked[\s\S]*stated in 4\/4/);
});

test("the treatment through the runner: the field on a structured answer, the line on a free-form one, an arm's goal note", async () => {
  const seen = [];
  const client = {
    name: "fake:m", model: "m",
    async chat(messages) { seen.push(messages.at(-1).content); return { text: "1. 42\n2. no\n3. Tuesday\nconfidence: 0.75", usage: null }; },
    async runWithTools(prompt, tools, system) { seen.push(prompt); return { text: JSON.stringify({ status: "ok", uptimeSec: 5, confidence: 0.6 }), structured: { status: "ok", uptimeSec: 5, confidence: 0.6 }, toolCalls: [{ name: "health", arguments: {} }], toolResults: [{ name: "health", ok: true, content: "{}" }], rounds: 1, usage: null };
    },
  };
  const c = withConfidence(client);
  assert.deepEqual([c.name, c.baseName, c.confidence], ["fake:m@confidence", "fake:m", "asked"]);
  // reason needs no server: its truth is fixed and its free-form mode has no tools.
  const free = await runTrial({ task: reason, mode: "noHarness", client: c, index: 1 });
  assert.equal(free.error, null);
  assert.deepEqual(free.confidence, { how: "asked", applied: true, value: 0.75 });
  assert.match(seen[0], /confidence: <number from 0 to 1>/);
  const wm = wordmathTasks[0];
  const structured = await runTrial({ task: wm, mode: "harness", client: { ...c, async runWithTools(prompt, tools, system) { seen.push(system); return { text: JSON.stringify({ work: [], answer: 1, confidence: 0.7 }), structured: { work: [], answer: 1, confidence: 0.7 }, toolCalls: [], toolResults: [], rounds: 1, usage: null }; } }, index: 1, seed: 3 });
  assert.equal(structured.confidence.applied, true);
  assert.equal(structured.confidence.value, 0.7);
  assert.match(seen[1], /"confidence"/, "the schema hint carries the field");
  assert.equal(structured.schemaValid, true, "the field is optional: validity is unchanged");
  const plain = await runTrial({ task: reason, mode: "noHarness", client, index: 1 });
  assert.equal(plain.confidence, null);
  // An arm gets the note in its goal prompt.
  assert.match(goalPrompt(health, "harness", "fallback", null, null, null, NOTES.structured), /"confidence" field after the answer/);
  assert.doesNotMatch(goalPrompt(health, "harness", "fallback"), /confidence/);
});

test("the suffix: @confidence parses alone, resolves to a paired variant, and refuses to stack", () => {
  assert.deepEqual(parseConfidenceSuffix("openai:gpt-4o-mini@confidence"), { base: "openai:gpt-4o-mini", how: "asked" });
  assert.deepEqual(parseConfidenceSuffix("openai:gpt-4o-mini"), { base: "openai:gpt-4o-mini", how: null });
  assert.deepEqual(parseClientSpec("local:m@confidence"), { provider: "local", model: "m", confidence: "asked" });
  assert.throws(() => parseClientSpec("local:m@format:work@confidence"), /one variant per client/);
  const [base, variant] = resolveClients("local:ornith-1.5:9b,local:ornith-1.5:9b@confidence");
  assert.equal(variant.name, "local:ornith-1.5:9b@confidence");
  assert.equal(variant.baseName, base.name);
});
