import { test } from "node:test";
import assert from "node:assert/strict";

import { parseJSONLoose, readAnswer } from "../src/json.js";

test("brackets in the prose before the answer are stepped over: a regex class, a footnote — and a broken object is not read by its pieces", () => {
  // ornith-1.5:9b, code2#5 of run 20261224T040032-99c4: valid JSON after a sentence that quotes a regex.
  assert.deepEqual(parseJSONLoose('All 3 tests pass.\n- **Run replacement:** `[^a-z0-9]+` matches any run.\n\nNow the final answer:\n\n{"work": ["a"], "code": "x"}'), { work: ["a"], code: "x" });
  assert.deepEqual(parseJSONLoose("As {the clues} say [1], see [note a]: {\"answer\": 4}"), [1], "a block that is JSON still wins where it stands first, as before");
  assert.deepEqual(parseJSONLoose("As {the clues} say, see [note a]: {\"answer\": 4}"), { answer: 4 });
  // The work array never closed: nothing inside it is taken for the answer.
  assert.equal(parseJSONLoose('{"work": ["read all", "quantities": [{"id": "sku-1", "qty": 3}, {"id": "sku-2", "qty": 4}]}'), null);
  assert.equal(parseJSONLoose('[{"question": "a", "answer": 1}, {"question": "b" "answer": 2}]'), null);
  assert.equal(parseJSONLoose("no [brackets here"), null);
});

test("stepping over prose never changes an answer that was already read: a code fence beside it gives up none of its brackets", () => {
  const answer = { work: ["x"], answer: 4 };
  const js = "```js\nconst r = /[^a-z]+/; const xs = [1, 2, 3];\n```";
  assert.deepEqual(parseJSONLoose(`${JSON.stringify(answer)}\n\nThe code I used:\n${js}`), answer);
  assert.deepEqual(parseJSONLoose(`${js}\n\n\`\`\`\n${JSON.stringify(answer)}\n\`\`\``), answer);
  assert.deepEqual(parseJSONLoose(`\`\`\`json\n{"work": [oops], "n": [1]}\n\`\`\`\nCorrected:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``), answer);
});

test("a broken answer closed early by a stray bracket is still no answer: what follows it is its own pieces", () => {
  assert.equal(parseJSONLoose('{"work": ["a", "b"}, "items": [{"id":"sku-1","qty":3}]}'), null);
  assert.equal(parseJSONLoose('{"work": ["a"], "total": 12.5 x}, {"sku": "ITM-1", "qty": 2}'), null);
  assert.equal(parseJSONLoose('[{"id": 1} {"id": 2}] and {"id": 3}'), null);
});

test("parses bare JSON", () => {
  assert.deepEqual(parseJSONLoose('{"a":1}'), { a: 1 });
});

test("parses a JSON array", () => {
  assert.deepEqual(parseJSONLoose('["x","y"]'), ["x", "y"]);
});

test("ignores a ```json fence", () => {
  assert.deepEqual(parseJSONLoose("```json\n{\"a\":1}\n```"), { a: 1 });
});

test("skips leading prose before the object", () => {
  assert.deepEqual(parseJSONLoose("Sure, here it is:\n\n{\"a\":1}"), { a: 1 });
});

test("skips a leading newline and whitespace", () => {
  assert.deepEqual(parseJSONLoose("\n\n   {\"a\":1}"), { a: 1 });
});

test("handles a brace inside a quoted string that precedes the real answer", () => {
  // The naive scan would start at the { inside the quoted string and return invalid JSON.
  assert.deepEqual(parseJSONLoose('here is a value "open {brace}" and then the real answer: {"status":"ok"}'), { status: "ok" });
});

test("handles an opening brace that begins the string but is not the first char", () => {
  assert.deepEqual(parseJSONLoose('here is the data: {"a":1}'), { a: 1 });
});

test("respects quotes and escapes while bracket-matching", () => {
  // A stray } inside a string must not end the slice; only the matching close brace does.
  assert.deepEqual(parseJSONLoose('{"a":"} not a close"}'), { a: "} not a close" });
});

test("returns null for empty input", () => {
  assert.equal(parseJSONLoose(""), null);
  assert.equal(parseJSONLoose("   "), null);
});

test("returns null when there is no object anywhere", () => {
  assert.equal(parseJSONLoose("no json here at all"), null);
  assert.equal(parseJSONLoose("attempt failed, retry"), null);
});

test("passes through a non-string object", () => {
  assert.deepEqual(parseJSONLoose({ a: 1 }), { a: 1 });
});

test("a fenced block that is not JSON does not hide the JSON fence after it; a broken json fence falls through to the prose", () => {
  const worked = "Working:\n```\nWork:\n1. fetched doc-6bbe48f4\n2. \"Issued: 2026-12-04\"\n```\n\n```json\n{\"total\": 664.44}\n```";
  assert.deepEqual(parseJSONLoose(worked), { total: 664.44 });
  assert.deepEqual(parseJSONLoose("```text\nnote\n```\n```json\n[1,2]\n```"), [1, 2]);
  assert.deepEqual(parseJSONLoose("```json\nnot json at all\n```\nthen {\"a\":2}"), { a: 2 });
  assert.equal(parseJSONLoose("```\nno json here\n```"), null);
});

test("an answer that is valid JSON as a whole is read whole, whatever is fenced inside its strings", () => {
  // The code family's answer: a fenced function in a string. The fence's first bracket is not the answer.
  const code = { work: ["count each"], code: "```js\nfunction tally(xs = []) {\n  const seen = {};\n  return xs.length;\n}\n```" };
  assert.deepEqual(parseJSONLoose(JSON.stringify(code)), code);
  const braces = { code: "```js\nconst seen = {};\nfunction f(xs) { return xs; }\n```" };
  assert.deepEqual(parseJSONLoose(JSON.stringify(braces)), braces);
  const inline = { answer: 7, work: ["I checked with ```[1, 2, 3]``` first"] };
  assert.deepEqual(parseJSONLoose(JSON.stringify(inline, null, 2)), inline);
  assert.deepEqual(parseJSONLoose(`  ${JSON.stringify(["```json\n{\"a\":1}\n```"])}\n`), ["```json\n{\"a\":1}\n```"]);
  // A fenced answer and a malformed one are read as before.
  assert.deepEqual(parseJSONLoose("```json\n{\"a\":1}\n```"), { a: 1 });
  assert.equal(parseJSONLoose('{"changed": ["sku-1"], "totalQty": 231-3}'), null, "a fragment of a malformed answer is not the answer");
  assert.equal(parseJSONLoose("42"), 42, "a bare number or string is read as it always was");
  assert.equal(parseJSONLoose('"ok"'), "ok");
});

test("a stray bracket that closes an object early does not make its lists into answers", () => {
  // Both were read by a piece in an earlier version of the second pass: the list is a key's value.
  assert.equal(parseJSONLoose('{]}"work":["asked for west, got 90"],"answer":90}'), null);
  assert.equal(parseJSONLoose('{]}\n  "answers": [ { "question": "7 × 8?", "answer": "56" } ]\n}'), null);
});

const SCHEMA = { type: "object", properties: { work: { type: "array", items: { type: "string" } }, answer: { type: "integer" } }, required: ["answer"] };
const read = (text, schema = SCHEMA) => readAnswer(text, parseJSONLoose(text), schema);

test("an incomplete first value gives way to the first complete one in the reply; a complete one is kept", () => {
  // The two forms the saved runs hold: the working as an object of its own, and as a list.
  assert.deepEqual(read('{"work":["a"]}\n{"answer":4}'), { answer: 4 });
  assert.deepEqual(read('["a", "b"]\n\n{"work": ["a"], "answer": 4}'), { work: ["a"], answer: 4 });
  assert.deepEqual(read('{"work":["a"],"answer":null}\n{"work":["a"],"answer":4}'), { work: ["a"], answer: 4 });
  assert.deepEqual(read('{"work":["a"]}\n{"note":"b"}\n{"answer":4}'), { answer: 4 }, "not only the value right after the first");
  // Fences first, the order the reader has always had — which also finds an answer that stands before
  // the fence, when it is the only complete one.
  assert.deepEqual(read('```json\n{"work":["a"]}\n```\nso {"answer":5}, no:\n```json\n{"answer":4}\n```'), { answer: 4 });
  assert.deepEqual(read('{"answer":4}\n```json\n{"work":["a"]}\n```'), { answer: 4 });
  // The first that fits, never the best of several: a second complete answer changes nothing.
  assert.deepEqual(read('{"answer":4}\n{"answer":5}'), { answer: 4 });
  assert.deepEqual(read('{"work":["a"]}\n{"answer":4}\n{"answer":5}'), { answer: 4 });
  // A field of the wrong type is no gap: that answer is scored as it always was.
  assert.deepEqual(read('{"work":"steps","answer":5}\nCorrection: {"work":["steps"],"answer":4}'), { work: "steps", answer: 5 });
  // None is complete, or none can be read, or there is no text or no schema: the first value stands.
  assert.deepEqual(read('{"work":["a"]}\n{"note":"b"}'), { work: ["a"] });
  assert.equal(read("no json here"), null);
  assert.deepEqual(readAnswer(null, { work: [] }, SCHEMA), { work: [] });
  assert.deepEqual(readAnswer('{"work":["a"]}\n{"answer":4}', { work: ["a"] }, undefined), { work: ["a"] });
});

test("a piece of an answer, a record a tool returned and an abstention's afterthought are not the answer", () => {
  // A piece: inside another value, after a value gone wrong, or the value of a key left outside.
  assert.deepEqual(read('[{"answer":4}]'), [{ answer: 4 }]);
  assert.deepEqual(read('{"work":["a"],"check":{"answer":4}}\n{"note":"done"}'), { work: ["a"], check: { answer: 4 } });
  assert.deepEqual(read('{"work":["a"]}\n{"work":["b" "c"]}\n{"answer":4}'), { work: ["a"] });
  const list = { type: "array", minItems: 2, items: { type: "object", properties: { string: { type: "string" }, matched: { type: "boolean" } }, required: ["string", "matched"] } };
  const rows = '[{"string":"123-45","matched":true},{"string":"abc","matched":false}]';
  assert.deepEqual(read(`{"type":"array","minItems":2},\n "items": ${rows}}`, list), { type: "array", minItems: 2 });
  assert.deepEqual(read(`{"attestation":"final"},"data":}${rows}}`, list), { attestation: "final" });
  assert.deepEqual(read(`["123-45","abc"]\n${rows}`, list), JSON.parse(rows), "entries without the fields asked for are incomplete too");
  // A quoted tool result fits a schema with fields to spare; what a treatment asks for is no such field.
  const landing = { type: "object", properties: { work: { type: "array" }, id: { type: "string" }, qty: { type: "integer" } }, required: ["id", "qty"] };
  assert.deepEqual(read('Visited: ["sku-1","sku-2"]\nThe last call returned {"id":"sku-2","name":"nozzle","qty":1,"next":"sku-3"}', landing), ["sku-1", "sku-2"]);
  assert.deepEqual(read('["a"]\n{"id":"sku-2","qty":1,"attestation":"final","ref":"ABCD"}', landing), { id: "sku-2", qty: 1, attestation: "final", ref: "ABCD" });
  // "answerable": false is an answer, whatever fields it leaves out.
  assert.deepEqual(read('{"work":["the count is missing"],"answerable":false}\nIf it were zero: {"answer":12}'), { work: ["the count is missing"], answerable: false });
});
