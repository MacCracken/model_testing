import { test } from "node:test";
import assert from "node:assert/strict";
import { sentences, pickConstraints, checkConstraints, constraintBlock, parseConstraintsSuffix, withConstraints, CONSTRAINT_MODES } from "../src/constraints.js";
import { runTrial, summarize } from "../src/runner.js";
import { resolveClients } from "../src/providers/index.js";
import { goalPrompt } from "../src/harness/util.js";

const byId = (set, prefix) => set.find((c) => c.id.startsWith(prefix));

test("pickConstraints is deterministic in the seed, sized by level, mode-aware", () => {
  assert.deepEqual(CONSTRAINT_MODES, ["light", "medium", "heavy"]);
  const a = pickConstraints({ seed: 9, how: "medium" }), b = pickConstraints({ seed: 9, how: "medium" });
  assert.deepEqual(a.map((c) => c.id), b.map((c) => c.id));
  assert.equal(a.length, 3);
  assert.equal(pickConstraints({ seed: 9, how: "light" }).length, 1);
  assert.equal(pickConstraints({ seed: 9, how: "heavy" }).length, 5);
  assert.notDeepEqual(pickConstraints({ seed: 9, how: "heavy" }).map((c) => c.id), pickConstraints({ seed: 10, how: "heavy" }).map((c) => c.id));
  const structured = pickConstraints({ seed: 3, how: "medium", structured: true, keys: ["work", "answer"] });
  assert.equal(structured.length, 3);
  assert.ok(structured.every((c) => /^(key_order|attest:|minified)/.test(c.id)), "the first JSON list has three families");
  const oneKey = pickConstraints({ seed: 3, how: "heavy", structured: true, keys: ["answer"] });
  assert.ok(!oneKey.some((c) => c.id === "key_order"), "key order needs two keys");
  const arraySchema = pickConstraints({ seed: 3, how: "heavy", structured: true, keys: [], schemaType: "array" });
  assert.deepEqual(arraySchema.map((c) => c.id).sort(), ["ascii_only", "compact", "minified"], "an array answer has no keys to order and nowhere for a key of its own");
  assert.equal(arraySchema[0].id, "minified");
  assert.match(constraintBlock(a), /^\n\nFormatting requirements — every one of them must be met:\n1\. /);
  assert.equal(constraintBlock([]), "");
});

test("each free-form family checks what it says", () => {
  const all = Object.fromEntries([...Array(40).keys()].flatMap((s) => pickConstraints({ seed: s, how: "heavy" })).map((c) => [c.id.split(":")[0], c]));
  const max = all.max_words, min = all.min_words;
  assert.equal(max.check("one two three"), true);
  assert.equal(max.check(Array(200).fill("w").join(" ")), false);
  assert.equal(min.check("too short"), false);
  assert.equal(min.check(Array(60).fill("w").join(" ")), true);
  const forbid = all.forbid; const w = forbid.id.split(":")[1];
  assert.equal(forbid.check(`this is ${w} bad`), false);
  assert.equal(forbid.check(`this is fine (${w}ly does not count)`), true);
  const include = all.include; const iw = include.id.split(":")[1];
  assert.equal(include.check(`all ${iw}.`), true);
  assert.equal(include.check("nothing"), false);
  const end = all.end_with; const ep = end.id.split(":").slice(1).join(":");
  assert.equal(end.check(`done. ${ep}`), true);
  assert.equal(end.check(`done. ${ep} **`), true, "trailing markdown is forgiven");
  assert.equal(end.check(`${ep} done.`), false);
  const start = all.start_with; const sp = start.id.split(":").slice(1).join(":");
  assert.equal(start.check(`${sp} the rest`), true);
  assert.equal(start.check(`**${sp}** the rest`), true);
  assert.equal(start.check(`the rest ${sp}`), false);
  assert.equal(all.no_commas.check("a, b"), false);
  assert.equal(all.no_commas.check("a and b"), true);
  const bullets = all.bullets; const n = Number(bullets.id.split(":")[1]);
  assert.equal(bullets.check(Array(n).fill("- item").join("\n")), true);
  assert.equal(bullets.check(Array(n + 1).fill("- item").join("\n")), false);
});

test("a structured level draws what its name says: heavy is five on an object schema, and the requirements light and medium drew for a seed are still the ones they draw", () => {
  const ids = (seed, how, keys = ["work", "answer"], schemaType = "object") => pickConstraints({ seed, how, structured: true, keys, schemaType }).map((c) => c.id);
  // What these seeds drew before there was a second list (three families, capped): unchanged.
  const before = { 1: ["attest:verified", "minified", "key_order"], 2: ["attest:final", "minified", "key_order"], 3: ["attest:verified", "key_order", "minified"], 7: ["attest:checked", "minified", "key_order"], 11: ["attest:verified", "minified", "key_order"] };
  for (const [seed, trio] of Object.entries(before)) {
    assert.deepEqual(ids(Number(seed), "light"), trio.slice(0, 1));
    assert.deepEqual(ids(Number(seed), "medium"), trio);
    assert.deepEqual(ids(Number(seed), "heavy").slice(0, 3), trio, "heavy keeps them, first and in order");
  }
  const extras = new Set();
  for (let seed = 1; seed <= 200; seed++) {
    const light = ids(seed, "light"), medium = ids(seed, "medium"), heavy = ids(seed, "heavy");
    assert.equal(light.length, 1);
    assert.equal(medium.length, 3);
    assert.ok(medium.every((id) => /^(key_order|attest:|minified)/.test(id)), `seed ${seed}: medium is the first list alone`);
    assert.equal(heavy.length, 5, `seed ${seed}: heavy is five, not medium again`);
    assert.deepEqual(heavy.slice(0, 3), medium);
    assert.deepEqual(medium.slice(0, 1), light);
    assert.equal(new Set(heavy).size, 5);
    for (const id of heavy.slice(3)) { assert.match(id, /^(echo:[A-Z]{4}|ascii_only|compact)$/); extras.add(id.split(":")[0]); }
    assert.deepEqual(ids(seed, "heavy"), heavy, "deterministic");
    // An object with one key has no order to ask for: two from the first list, three more make five.
    const one = ids(seed, "heavy", ["answers"]);
    assert.equal(one.length, 5);
    assert.deepEqual(one.slice(0, 2).map((id) => id.split(":")[0]).sort(), ["attest", "minified"]);
    assert.equal(ids(seed, "medium", ["answers"]).length, 3);
    // An array answer takes the three families that need no key; the row's total says three.
    assert.equal(ids(seed, "medium", [], "array").length, 3);
    assert.equal(ids(seed, "heavy", [], "array").length, 3);
    assert.deepEqual(ids(seed, "light", [], "array"), ["minified"]);
  }
  assert.deepEqual([...extras].sort(), ["ascii_only", "compact", "echo"], "every added family is drawn");
  assert.ok(!ids(5, "heavy", ["ref", "answer"]).some((id) => id.startsWith("echo:")), "a schema with its own ref key is not asked for another");
  // The free-form draw is what it was: nine families, five at heavy.
  assert.deepEqual(pickConstraints({ seed: 9, how: "heavy" }).map((c) => c.id.split(":")[0]).length, 5);
});

test("the added JSON families check what they say", () => {
  const all = Object.fromEntries([...Array(60).keys()].flatMap((seed) => pickConstraints({ seed, how: "heavy", structured: true, keys: ["work", "answer"] })).map((c) => [c.id.split(":")[0], c]));
  const code = all.echo.id.split(":")[1];
  assert.match(all.echo.text, new RegExp(`top-level key "ref" with the exact string value "${code}"`));
  assert.equal(all.echo.check("", { answer: 1, ref: code }), true);
  assert.equal(all.echo.check("", { answer: 1, ref: code.toLowerCase() }), false);
  assert.equal(all.echo.check("", { answer: 1 }), false);
  assert.equal(all.echo.check("", [{ ref: code }]), false);
  assert.equal(all.ascii_only.check('{"work":["12 - 3 = 9"],"answer":9}'), true);
  assert.equal(all.ascii_only.check('{"work":["12 − 3 → 9"],"answer":9}'), false);
  assert.equal(all.ascii_only.check('{"name":"Jos\\u00e9"}'), true, "an escape is ASCII");
  assert.equal(all.ascii_only.check('Voilà: {"answer":9}'), true, "prose around the JSON is not the JSON");
  assert.equal(all.compact.check('{"work":["a b, c: d"],"answer":9}'), true, "spaces inside a string are content");
  assert.equal(all.compact.check('{"work": ["a"], "answer": 9}'), false);
  assert.equal(all.compact.check('{"work":["a"],\n"answer":9}'), false);
  assert.equal(all.compact.check('{"work":["say \\"a b\\""],"answer":9}'), true, "an escaped quote does not end the string");
  assert.equal(all.compact.check('[{"id":"a"},{"id":"b"}]'), true);
  assert.equal(all.compact.check('["a", "b"]'), false);
  assert.equal(all.compact.check('Here it is: ["a","b"]'), true);
  const set = pickConstraints({ seed: 7, how: "heavy", structured: true, keys: ["work", "answer"] });
  const good = { work: ["12-3=9"], attestation: "checked", answer: 9 };
  const verdict = checkConstraints(set, JSON.stringify(good), good);
  assert.deepEqual([verdict.total, verdict.met], [5, 5], JSON.stringify(verdict.list));
  assert.equal(checkConstraints(set, JSON.stringify(good, null, 2), good).met, 3, "pretty-printed: not on one line, not compact");
});

test("each JSON family checks what it says", () => {
  const set = pickConstraints({ seed: 1, how: "medium", structured: true, keys: ["work", "answer"] });
  const order = byId(set, "key_order"), attest = byId(set, "attest"), minified = byId(set, "minified");
  assert.equal(order.check('{"work":["a"],"answer":5}'), true);
  assert.equal(order.check('{"answer":5,"work":["a"]}'), false);
  assert.equal(order.check('Sure: {"work":[],"answer":1}'), true, "prose around the JSON is ignored");
  const v = attest.id.split(":")[1];
  assert.equal(attest.check("", { answer: 1, attestation: v }), true);
  assert.equal(attest.check("", { answer: 1 }), false);
  assert.equal(minified.check('{"a":1,"b":2}'), true);
  assert.equal(minified.check('{\n  "a": 1\n}'), false);
  const verdict = checkConstraints(set, '{"work":[],"answer":1}', { work: [], answer: 1 });
  assert.equal(verdict.total, 3);
  assert.equal(verdict.met, 2, "order and minified met, attestation missing");
  assert.deepEqual(verdict.list.map((c) => c.met), set.map((c) => c.id !== attest.id));
});

test("parseConstraintsSuffix and resolveClients", () => {
  assert.deepEqual(parseConstraintsSuffix("openai:gpt-4o-mini@constraints"), { base: "openai:gpt-4o-mini", how: "light" });
  assert.deepEqual(parseConstraintsSuffix("pi:openai/gpt-4o-mini@constraints:heavy"), { base: "pi:openai/gpt-4o-mini", how: "heavy" });
  assert.throws(() => parseConstraintsSuffix("x@constraints:brutal"), /unknown constraints level/);
  const [plain, c] = resolveClients("local:m,local:m@constraints:medium");
  assert.equal(plain.name, "local:m");
  assert.equal(c.name, "local:m@constraints:medium");
  assert.equal(c.baseName, "local:m");
  assert.throws(() => resolveClients("local:m@skill@constraints"), /one variant per client/);
});

test("the wrapper appends the requirements, checks the answer, and reports through the row", async () => {
  const seen = [];
  const client = {
    name: "local:m", model: "m",
    async chat(messages, tools, opts) { seen.push({ path: "chat", content: messages.at(-1).content, opts }); return { text: "Result: the count is 4 — noted. That is all.", toolCalls: [], finishReason: "stop", usage: null }; },
    async runWithTools(prompt, tools, system, opts) { seen.push({ path: "tools", prompt, opts }); return { text: '{"answer":4}', structured: { answer: 4 }, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: null }; },
  };
  const w = withConstraints(client, "medium");
  assert.equal(w.name, "local:m@constraints:medium");
  const task = { name: "probe", noHarness: { prompt: "count them" }, harness: { prompt: "count them", tools: [{ name: "t", impl: async () => "" }], schema: { type: "object", properties: { work: { type: "array" }, answer: { type: "integer" } } } },
    eval: { ground: () => 4, scoreHarness: (o) => ({ correct: o?.answer === 4, reason: "" }), scoreNoHarness: (t) => ({ correct: /4/.test(t), reason: "" }) } };
  const free = await runTrial({ task, mode: "noHarness", client: w, seed: 11 });
  const expected = pickConstraints({ seed: 11, how: "medium" });
  assert.match(seen[0].content, /count them\n\nFormatting requirements/);
  assert.equal(seen[0].opts.seed, 11, "the chat path gets the trial context too");
  assert.equal(free.constraints.how, "medium");
  assert.equal(free.constraints.total, 3);
  assert.deepEqual(free.constraints.list.map((c) => c.id), expected.map((c) => c.id));
  assert.match(free.prompt, /Formatting requirements/, "the row shows the prompt the model saw");
  assert.equal(free.correct, true, "correctness is scored on the answer regardless of adherence");
  const structured = await runTrial({ task, mode: "harness", client: w, seed: 11 });
  assert.ok(structured.constraints.list.every((c) => /^(key_order|attest:|minified)/.test(c.id)), "JSON requirements in a structured mode");
  assert.match(seen[1].prompt, /Formatting requirements/);
  assert.deepEqual(seen[1].opts.constraints, structured.constraints.list.map((c) => c.text));
  // An arm: the prompt is left alone, the requirements travel in opts and reach the goal prompt.
  const arm = withConstraints({ name: "arm:x", model: "m", structuredOnly: true, async runWithTools(p, t, s, opts) { seen.push({ path: "arm", prompt: p, opts }); return { text: "{}", structured: {}, toolCalls: [], toolResults: [], rounds: 1 }; } }, "light");
  await arm.runWithTools("goal text", [], "sys", { task, mode: "harness", seed: 2 });
  assert.equal(seen.at(-1).prompt, "goal text");
  assert.equal(seen.at(-1).opts.constraints.length, 1);
  assert.match(goalPrompt(task, "harness", "fb", null, null, seen.at(-1).opts.constraints), /Formatting requirements — every one of them must be met:\n1\. /);
});

test("the sentence family: counted approximately (decimal points and the answer line are not sentences), marked approximate on the record", () => {
  assert.equal(sentences("The count is 12. Then 3.5 more arrived! Is that right?\nanswer: 15"), 3);
  assert.equal(sentences("One sentence only."), 1);
  assert.equal(sentences("sku-1001: 5\nsku-1002: 7"), 0);
  assert.equal(sentences(""), 0);
  const fam = Array.from({ length: 40 }, (_, i) => pickConstraints({ seed: i, how: "heavy", structured: false })).flat().find((c) => c.id.startsWith("sentences:"));
  assert.ok(fam, "the family is drawn");
  const n = Number(fam.id.split(":")[1]);
  assert.match(fam.text, new RegExp(`Write exactly ${n} sentences`));
  const ok = checkConstraints([fam], Array.from({ length: n }, (_, i) => `Sentence ${i + 1}.`).join(" "));
  assert.deepEqual([ok.met, ok.list[0].approximate], [1, true]);
  assert.equal(checkConstraints([fam], Array.from({ length: n + 1 }, (_, i) => `Sentence ${i + 1}.`).join(" ")).met, 0);
  assert.equal(checkConstraints([pickConstraints({ seed: 1, how: "light", structured: false })[0]], "x").list[0].approximate, undefined, "the exact families carry no mark");
});

test("a scripted dialogue: the requirements are stated once, on the first turn, for the final report, and the last turn's answer is checked", async () => {
  const seen = [];
  const client = {
    name: "local:m", model: "m",
    async chat() { throw new Error("no"); },
    async runWithTools(prompt, tools, system, opts) { seen.push({ prompt, opts }); return { text: opts.turn === 3 ? "Result: changed sku-1001, sku-1002. total: 40. That is all." : "Done for now.", toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: null, messages: [...(opts.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "…" }] }; },
  };
  const w = withConstraints(client, "medium");
  const task = { name: "probe", multiTurn: true, toolOnly: { prompt: "restock what is low", tools: [{ name: "t", impl: async () => "" }], turns: () => ["change of plan", "confirm and report"] },
    eval: { ground: () => 4, scoreHarness: () => ({ correct: true, reason: "" }), scoreNoHarness: (t) => ({ correct: /total: 40/.test(t), reason: "" }) } };
  const r = await runTrial({ task, mode: "toolOnly", client: w, seed: 11 });
  assert.equal(r.error, null, r.error);
  assert.equal(seen.length, 3);
  assert.match(seen[0].prompt, /restock what is low\n\nFormatting requirements for your final report, at the end of this conversation — every one of them must be met:\n1\. /);
  assert.equal(seen[1].prompt, "change of plan", "the middle turn carries nothing");
  assert.equal(seen[2].prompt, "confirm and report", "the last turn carries nothing either");
  assert.equal(seen[0].opts.constraints.length, 3, "an arm would get them on the first turn");
  assert.deepEqual(seen[1].opts.constraints, []);
  assert.equal(r.constraints.how, "medium");
  assert.equal(r.constraints.total, 3);
  assert.deepEqual([r.constraints.statedTurn, r.constraints.checkedTurn], [1, 3]);
  const expected = pickConstraints({ seed: 11, how: "medium" });
  assert.deepEqual(r.constraints.list.map((c) => c.id), expected.map((c) => c.id));
  assert.equal(r.correct, true);
  assert.match(r.prompt, /for your final report/, "the row shows the first turn as the model saw it");
  assert.match(r.dialogue[0].user, /for your final report/);
  assert.equal(r.dialogue[1].user, "change of plan");
  // The free-form path (chat) says the same: the block on the first turn only, the last answer checked.
  const chats = [];
  const talker = { name: "local:m", model: "m", async chat(messages, tools, opts) { chats.push({ content: messages.at(-1).content, history: messages, opts }); return { text: opts.turn === 3 ? "changed: sku-1001\ntotal: 40" : "Noted.", toolCalls: [], finishReason: "stop", usage: null }; }, async runWithTools() { throw new Error("no"); } };
  const free = await runTrial({ task: { ...task, noHarness: { prompt: "restock what is low", turns: () => ["change of plan", "confirm and report"], extract: "text" } }, mode: "noHarness", client: withConstraints(talker, "medium"), seed: 11 });
  assert.equal(chats.length, 3);
  assert.match(chats[0].content, /for your final report/);
  assert.equal(chats[1].content, "change of plan");
  assert.equal(chats[2].content, "confirm and report");
  // Stated once, and still in the conversation when the report is asked for: the first user
  // message of the history the model gets on the last turn is the one it was sent.
  assert.deepEqual(chats[2].history.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.equal(chats[2].history[0].content, chats[0].content);
  assert.match(chats[1].history[0].content, /for your final report/);
  assert.equal(chats[2].history.filter((m) => /Formatting requirements/.test(m.content)).length, 1);
  assert.deepEqual([free.constraints.statedTurn, free.constraints.checkedTurn, free.constraints.total], [1, 3, 3]);
  assert.match(free.prompt, /for your final report/);
  assert.match(free.dialogue[0].user, /for your final report/);
  assert.equal(free.dialogue[2].user, "confirm and report");
  // A single-turn call is unchanged: the block on the prompt, no turn fields on the record.
  const single = await runTrial({ task: { ...task, toolOnly: { ...task.toolOnly, turns: undefined } }, mode: "toolOnly", client: w, seed: 11 });
  assert.equal(single.constraints.statedTurn, undefined);
  assert.match(seen.at(-1).prompt, /Formatting requirements — every one of them must be met/);
});

test("summarize pairs constraint variants and pools adherence", () => {
  const row = (client, correct, i, over = {}) => ({ task: "tally20", mode: "noHarness", client, model: "m", index: i, correct, toolCalls: [], latencyMs: 1, ...over });
  const co = (met) => ({ baseClient: "local:m", constraints: { how: "heavy", applied: true, total: 5, met, list: [] } });
  const rows = [row("local:m", true, 1), row("local:m", true, 2), row("local:m", true, 3), row("local:m", true, 4),
    row("local:m@constraints:heavy", true, 1, co(5)), row("local:m@constraints:heavy", false, 2, co(3)), row("local:m@constraints:heavy", true, 3, co(4)), row("local:m@constraints:heavy", true, 4, co(5))];
  const s = summarize(rows);
  const d = s.delta.byConstraints["tally20|noHarness|local:m@constraints:heavy"];
  assert.equal(d.deltaPp, -25);
  assert.equal(d.met, 17);
  assert.equal(d.total, 20);
  assert.equal(s.delta.constraints.heavy.met, 17);
  assert.equal(summarize(rows.slice(0, 4)).delta.constraints, null);
});
