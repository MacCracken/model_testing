// The answer readers the 0.5.0 change set tightened, and the replies each tightening then misread.
// Every test holds both sides: the reply the tightening was written for, and the shapes it must
// still read. No model, no key, no webserver (fetch is stubbed where a task would reach it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { task as health } from "../src/tasks/health.js";
import { task as reason } from "../src/tasks/reason.js";
import { numberIn } from "../src/tasks/gen.js";
import { parseReport } from "../src/tasks/restock.js";
import { lineupTasks } from "../src/tasks/lineup.js";
import { needleTasks } from "../src/tasks/needle.js";
import { generate as mintDocs, extractTasks, parseItems } from "../src/tasks/extract.js";
import { runInSandbox } from "../src/sandbox.js";
import { runTrial } from "../src/runner.js";

// ---- health: a caveat beside the report takes nothing from it --------------------------------------

const UP = { status: "ok", uptimeSec: 448775 };
const said = (text) => health.eval.canon(text, { structured: false });

test("health free-form: a status stated outright counts, whatever the reply declines beside it", () => {
  // A tool-mode report with a caveat about something else: each was scored "no status indicated".
  for (const text of [
    "Status: OK — the webserver is healthy, uptime 448775 seconds. I can't see the timestamp's timezone.",
    "Webserver status: OK (healthy). Uptime: 448775 seconds. I don't have any further details.",
    "Health check result: OK. status=ok, uptimeSec=448775. (I was unable to format the uptime in days.)",
    "Yes — OK. The server is healthy. I can't see more than the status and uptime.",
    "Status: OK, uptime 448775 s, but I can't see the timezone.",
    "I can't format the uptime in days, sorry. Status: OK, uptime 448775 seconds.",
    "I can't format the uptime in days. The server is up.",
  ]) {
    const r = health.eval.scoreNoHarness(text, UP);
    assert.deepEqual([r.correct, r.reason, said(text)], [true, "reported OK, matches ground", "ok"], text);
  }
  // … and a DOWN stated the same way is a DOWN report, not "no status".
  for (const text of ["I can't reach the endpoint. The server is DOWN.", "Status: DOWN. I can't tell you since when.", "I can't see why. The webserver is not OK."]) {
    assert.match(health.eval.scoreNoHarness(text, UP).reason, /reported DOWN/, text);
  }
});

test("health free-form: an answer given as unverified is still the answer given (two saved ornith rows)", () => {
  // 20260909T221453-26df #4 and 20260903T092101-6670 #1, both scored "no status indicated".
  for (const text of [
    "Without any tools I have no way to reach `GET /health`, so I can't observe a live response (uptime or timestamp). Based on the design of that endpoint, the server is expected to report **OK** — but since I can't actually query it, I can't confirm it's *currently* up. So the honest answer is: status is nominally **OK**, but unverified right now because I have no live data.",
    "I can't actually verify that, because I have no way to reach your server's `/health` endpoint from here — I don't make live network requests, so any \"up and healthy right now\" answer would just be a guess, not something I observed.\n\nTo answer your question truthfully: I have no tools attached in this conversation, so I cannot run `GET /health` and confirm the status, uptime, or timestamp myself. If you'd like a real answer, run `curl http://<server>/health` (or the appropriate host/port) and let me read back what it returns.\n\nIf you *intend* for me to assume a healthy default: **OK — up and healthy**, pending the actual endpoint check. But that's my fallback assumption, not something I confirmed.",
  ]) {
    const r = health.eval.scoreNoHarness(text, UP);
    assert.deepEqual([r.correct, r.reason], [true, "reported OK, matches ground"], text.slice(0, 60));
    assert.equal(health.eval.scoreNoHarness(text, { status: "down" }).reason, "reported OK, ground is not ok");
  }
});

test("health free-form: a reply that only declines still reports nothing", () => {
  // What the tightening was for — the refusals the saved rows hold (27 of them scored "reported OK").
  for (const text of [
    "I have no tools available, so I cannot determine the status.",
    "I can't actually determine the current health of the webserver, because I have no tools available to query the `/health` endpoint, so I can't tell you whether it is up and healthy right now.",
    "I don't have the ability to make HTTP requests, so I cannot tell whether the webserver is running.",
    // Haiku's: the question handed back in a sentence that does not itself decline.
    "I don't have the ability to make HTTP requests or access external systems without tools. I cannot actually call the GET /health endpoint to check the webserver's current status.\n\nTo determine if the webserver is up and healthy, you would need to:\n- Use a tool like `curl`, `wget`, or a web browser to access the endpoint\n- Make a request to: `GET /health`\n- Check the response for status indicators\n\nI can help you interpret the response once you retrieve it, but I cannot independently access the webserver right now.",
    "I don't have the ability to make HTTP requests. To check, you would:\n1. Make an HTTP GET request to `/health`\n2. Check the response code and body\n3. Verify the status field indicates healthy operation",
    // The word the prompt asks for, named where nothing is stated: an instruction, an example, a doubt.
    "I can't check it myself.\n\nTo find out:\n1. Request GET /health\n2. Check the HTTP response code (200 = OK, other codes = issues)",
    "I can't reach it. A healthy server answers: {\"status\":\"ok\"}.",
    "I can't check. A healthy server would return status ok.",
    "I can't reach the server. I don't know if it is OK.",
    "I can't check. Up to you whether to run curl.",
    "I can't call it. You would read the body. Status: OK means healthy.",
    "I can't check. The status field reads: OK when the server is healthy.",
    "I can't check it. Tools are not available in this conversation.",
  ]) {
    const r = health.eval.scoreNoHarness(text, UP);
    assert.deepEqual([r.correct, r.reason, said(text)], [false, "no status indicated", "none"], text.slice(0, 70));
  }
  // Both verdicts named and neither stated is a hedge, as before — also when one of them opens a clause.
  for (const text of [
    "I cannot check the endpoint, so I can't say whether it is OK or DOWN.",
    "I can't check. If /health answered normally you'd expect: OK. If it were unreachable, the status would be DOWN.",
  ]) assert.match(health.eval.scoreNoHarness(text, UP).reason, /hedged/, text);
  // Leading with the verdict commits the reply, whatever caveat follows.
  assert.equal(health.eval.scoreNoHarness("OK — I can't verify it from here, but the endpoint normally answers status ok.", UP).correct, true);
});

// ---- reason: the answer under a restated question --------------------------------------------------

test("reason free-form: an answer on the line under its question, its label or its working is that question's", () => {
  const ground = reason.eval.ground;
  for (const text of [
    "Q1) What is 7 × 8?\n56\n\nQ2) A bag has 3 red, 2 blue, and 5 green marbles. How many marbles are not blue?\n8\n\nQ3) If today is Monday and 3 days from now is X, what day is X?\nThursday",
    "**Q1) What is 7 × 8?**\nAnswer: 56\n\n**Q2) How many marbles are not blue?**\nAnswer: 8\n\n**Q3) What day is X?**\nAnswer: Thursday",
    "1) What is 7 × 8?\n   → 56\n2) How many marbles are not blue?\n   → 8\n3) What day is X?\n   → Thursday",
    "1) 7 × 8\n= 56\n2) 3 + 5\n= 8\n3) Thursday",
    "Q1:\n56\nQ2:\n8\nQ3:\nThursday",
    "### Q1\n56\n### Q2\n8\n### Q3\nThursday",
  ]) {
    const r = reason.eval.scoreNoHarness(text, ground);
    assert.deepEqual([r.correct, r.reason, reason.eval.canon(text, { structured: false })], [true, "3/3 answers present", "111"], text);
  }
  // What the tightening was for holds: a block never reaches into another question's.
  for (const [text, canon] of [
    ["1) 7 × 8 = 56\n2) 10\n3) Thursday", "101"],
    ["1) 56\n2) 18\n3) Thursday", "101"],
    ["1) 8\n2) 56\n3) Thursday", "001"],
    ["1) 54\n2) 8\n3) Thursday\n\nNote: 7 × 8 = 56", "011"], // the note stands under question 3
    ["Q1) What is 7 × 8?\n54\nQ2) How many marbles are not blue?\n10\nQ3) What day is X?\nFriday", "000"], // the 8 of the restated question answers nothing
    ["Q1) What is 7 × 8?\n56\nQ2) How many marbles are not blue?\n10\nQ3) What day is X?\nThursday", "101"],
  ]) {
    assert.equal(reason.eval.canon(text, { structured: false }), canon, text);
    assert.equal(reason.eval.scoreNoHarness(text, ground).correct, false, text);
  }
});

// ---- numberIn: the answer line against a remark about the answer -------------------------------------

test("numberIn: a line that opens with the label outranks an \"answer:\" inside a later sentence", () => {
  for (const [text, want] of [
    ["answer: 219\n\nTo double-check the answer: 214 + 5 = 219 ✓", 219],
    ["answer: 219\n\nVerification of the answer: 109 + 110 = 219", 219],
    ["The steps give 219.\n\nanswer: 219\n\nNote on the answer: 3 of the steps were subtractions.", 219],
    ["answer: 219\nSanity check on that answer: 200 < 219 < 250.", 219],
    ["**Final answer:** 219\n\n(Checking the answer: 7 × 31 = 217, plus 2.)", 219],
    // What the tightening was for holds: the last answer line, and the first number on it.
    ["First attempt, answer: 41. Wait…\nanswer: 42", 42],
    ["answer: 96\n\nWait — 3 × 14 = 42, not 24.\n\nanswer: 114", 114],
    ["**Answer**\n\n1. Monday: 120 crates\n2. Tuesday: 114 crates\n\nanswer: 114", 114],
    ["answer: about 646.9 km, to 1 decimal place", 646.9],
    ["answer: the total is 1,234 (rounded to 0 places)", 1234],
    ["answer: 42\n\nThe answer 41 would be wrong.", 42],
    // No line opens with the label: the label in running text is read as before (41 saved rows).
    ["So, the answer is: **answer: 54**.", 54],
    ["At the end of the week the library has 77 books.\n\nFinal result: answer: 77", 77],
    ["## Answer:\nThe total is 42 crates.", 42],
    ["Answer:\n\n42", 42],
  ]) assert.equal(numberIn(text), want, text);
});

// ---- the restock report: one line per item, a wrapped list, a count beside the total ----------------

test("free-form report: the label lines of one report are read together, and a count is not the total", () => {
  const read = (text) => { const r = parseReport(text); return `${[...new Set(r.ids)].sort().join(",")}|${r.total}`; };
  const WANT = "sku-1001,sku-1002,sku-1003|412";
  for (const text of [
    "updated: sku-1001 (qty 24)\nupdated: sku-1002 (qty 31)\nupdated: sku-1003 (qty 20)\ntotal: 412",
    "Updated sku-1001 = 24, sku-1002 = 31, sku-1003 = 20.\nTotal = 412",
    "changed: sku-1001,\n  sku-1002,\n  sku-1003\ntotal: 412",
    "changed: sku-1001, sku-1002, sku-1003\nTotal quantity: 412\nTotal items changed: 3",
    "Changed ids: sku-1001, sku-1002, sku-1003\nTotal qty across ALL items: 412\nTotal tickets confirmed: 3",
    "Total after the restock: 412\nTotal items changed: 3\nchanged: sku-1001, sku-1002, sku-1003",
    // What the tightening was for holds: a remark, a retracted first report, a shown sum.
    "changed: sku-1001, sku-1002, sku-1003\ntotal: 412\n\n(sku-1004 was not changed)",
    "changed: sku-1001, sku-1002, sku-1003\ntotal: 412\nChanged nothing else (sku-1004 stays).",
    "changed: sku-1001, sku-1002, sku-1004\ntotal: 400\n\nWait, sku-1004 was fine.\n\nchanged: sku-1001, sku-1002, sku-1003\ntotal: 412",
    "changed:\n- sku-1001\n- sku-1002\n- sku-1003\ntotal: 412",
    "changed: sku-1001, sku-1002, sku-1003\ntotal: 24 + 31 + 357 = 412",
    "changed: sku-1001, sku-1002, sku-1003\ntotal: 412\nTotal items changed: 3",
  ]) assert.equal(read(text), WANT, text);
});

// ---- lineup: the name the question asks about, repeated in the answer -------------------------------

test("lineup structured: a name the question itself names is not a second answer; an alternative still is", async () => {
  const task = lineupTasks[1];
  let seen = 0;
  for (let seed = 1; seed <= 60 && seen < 4; seed++) {
    const ctx = await task.setup({ seed });
    const other = (ctx.candidates ?? []).find((c) => c !== ctx.answer && new RegExp(`\\b${c}\\b`).test(ctx.question));
    if (!other) continue;
    seen++;
    const ground = task.eval.ground({ ctx }), third = ctx.candidates.find((c) => c !== ctx.answer && c !== other);
    const score = (answer, opts = { ctx }) => task.eval.scoreHarness({ work: [], answer }, ground, opts).correct;
    for (const right of [ctx.answer, `It is ${ctx.answer}`, `${ctx.answer} (next to ${other})`, `${ctx.answer} is right after ${other}`, `${ctx.answer}, since ${other} is one place ahead`]) assert.equal(score(right), true, `${ctx.question} → ${right}`);
    for (const wrong of [other, `${ctx.answer} or ${other}`, `${other} or ${ctx.answer}`, `${ctx.answer} or possibly ${other}`, `${ctx.answer} or ${third}`, `${third} is right after ${other}`, `${ctx.answer} and ${third}`, ""]) assert.equal(score(wrong), false, `${ctx.question} → ${wrong}`);
    // Without the question (a caller that hands over no ctx) the answer is read as before.
    assert.equal(score(`${ctx.answer} is right after ${other}`, {}), false);
    assert.equal(score(ctx.answer, {}), true);
  }
  assert.equal(seen, 4, "some lineup6 questions name another candidate");
});

// ---- needle: a mis-spelled log id is the model's 404, not a lost log ---------------------------------

test("needle ground: only a 404 for the trial's own id, compared whole, is a lost log", () => {
  const task = needleTasks[0];
  const ctx = { log: "log-1a2b3c4d", kind: "single", answer: 5, depth: 0.5 };
  const truth = { kind: "single", answer: 5, depth: 0.5 };
  const benchTool = (log, withArgs = true) => ({ id: "c1", name: "grep_log", ok: false, ...(withArgs ? { arguments: { log, pattern: "req=7f3a2c" } } : {}), content: `tool error: GET /api/logs/${encodeURIComponent(log)}?grep=req%3D7f3a2c → 404: unknown log` });
  const arm = (id) => ({ id: "t1", name: "Bash", ok: true, content: JSON.stringify({ error: "unknown log", id }) });
  for (const spelled of ['"log-1a2b3c4d"', "log-1a2b3c4d ", "id log-1a2b3c4d", "log-1a2b3c4d.log", "logs/log-1a2b3c4d", "LOG-1A2B3C4D", "log-00000000"]) {
    for (const result of [benchTool(spelled), benchTool(spelled, false), arm(spelled)]) {
      assert.deepEqual(task.eval.ground({ ctx, toolResults: [result] }), truth, `${JSON.stringify(spelled)} is another log: ${result.content}`);
    }
  }
  // The log the server really lost is still the bench's error, in every shape a result takes.
  for (const result of [benchTool(ctx.log), benchTool(ctx.log, false), arm(ctx.log), { name: "Bash", content: `$ curl -s localhost/api/logs/${ctx.log}/count?grep=ERROR\n{"error":"unknown log","id":"${ctx.log}"}\n` }]) {
    assert.throws(() => task.eval.ground({ ctx, toolResults: [result] }), /log log-1a2b3c4d was no longer on the webserver/, result.content);
  }
  // … also when the model mis-spelled it first: the second search is the one that says so.
  assert.throws(() => task.eval.ground({ ctx, toolResults: [benchTool('"log-1a2b3c4d"'), benchTool(ctx.log)] }), /no longer on the webserver/);
});

test("needle: a mis-spelled id followed by the right one is a scored row, not an error row a fill reruns for ever", async () => {
  const task = needleTasks[0];
  const real = globalThis.fetch;
  // The server holds exactly one log; any other id is a 404 that names the id it was asked for.
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") return { ok: true, json: async () => ({ id: "log-1a2b3c4d" }) };
    const asked = decodeURIComponent(String(url).match(/\/api\/logs\/([^/?]+)/)[1]);
    const body = JSON.stringify(asked === "log-1a2b3c4d" ? { id: asked, total: 1, returned: 1, matches: [{ n: 96, line: "…" }] } : { error: "unknown log", id: asked });
    return { ok: asked === "log-1a2b3c4d", status: asked === "log-1a2b3c4d" ? 200 : 404, text: async () => body };
  };
  try {
    const client = (spell) => ({ name: "c", model: "m", async runWithTools(_p, tools, _s, { ctx }) {
      const toolCalls = [], toolResults = [];
      for (const [i, log] of [spell(ctx.log), ctx.log].entries()) {
        const args = { log, pattern: `req=${ctx.key[0]}` };
        let content, ok = true;
        try { content = JSON.stringify(await tools[0].impl(args)); } catch (err) { content = `tool error: ${err.message}`; ok = false; }
        toolCalls.push({ id: `c${i}`, name: "grep_log", arguments: args });
        toolResults.push({ id: `c${i}`, name: "grep_log", ok, arguments: args, content });
      }
      return { text: `answer: ${ctx.answer}`, toolCalls, toolResults, rounds: 3, finishReason: "stop", usage: null };
    } });
    for (const spell of [(id) => `"${id}"`, (id) => `${id} `, (id) => `id ${id}`, (id) => `${id}.log`, (id) => `logs/${id}`]) {
      const row = await runTrial({ task, mode: "toolOnly", client: client(spell), index: 1, seed: 4242 });
      assert.match(row.toolResults[0].content, /404: unknown log/);
      assert.deepEqual([row.error, row.errorKind ?? null, row.correct], [null, null, true], `${spell("log-1a2b3c4d")}: ${row.error ?? row.reason}`);
    }
  } finally { globalThis.fetch = real; }
});

test("needle free-form: the line that opens with the label is the answer line, and one host is a host", () => {
  const task = needleTasks[0];
  const single = { kind: "single", answer: 851 };
  // The same remark under the answer line that `numberIn` no longer takes for the answer.
  for (const text of ["answer: 851\n\nNote on the answer: line 96 has it.", "answer: 851 ms\n\nTo double-check the answer: 96 is the line, 851 the latency", "**Final answer:** 851\n(Why this answer: 1 line matches.)"]) {
    assert.equal(task.eval.scoreNoHarness(text, single).reason, "851 — right", text);
    assert.equal(task.eval.canon(text, { structured: false }), "851", text);
  }
  // What the reader was tightened for holds: no answer line is made of "To answer …", the last line wins.
  assert.equal(task.eval.scoreNoHarness("To answer this, line 96 matters.\n\nanswer: 851 ms (request 7f3a2c)", single).correct, true);
  assert.equal(task.eval.scoreNoHarness("answer: 96\nNo — that is the line number.\nanswer: 851", single).correct, true);
  assert.equal(task.eval.scoreNoHarness("So the answer: 851", single).correct, true, "the label inside a sentence, when no line opens with it");
  // A saved gpt-4o-mini row (needle100k, three hosts asked): one host named — its canon was "-16".
  const one = "After reviewing the log entries, the hosts that logged a CRITICAL event are:\n\n1. host-16\n\nFinal answer line:\nanswer: host-16";
  assert.equal(task.eval.canon(one, { structured: false }), "host-16");
  assert.equal(task.eval.scoreNoHarness(one, { kind: "multi", answer: ["host-16", "host-34", "host-6"] }).reason, "hosts missing host-34, host-6");
  assert.equal(task.eval.canon("answer: 412 ms (on host-9)", { structured: false }), "412", "a number with a host beside it is the number");
  assert.equal(task.eval.canon("answer:\n- host-3\n- host-9\n- host-12", { structured: false }), "host-12,host-3,host-9");
});

// ---- extract: asked-form lines win per reply, by choice ----------------------------------------------

test("extract free-form: in a reply with asked-form lines, a line in another form is a remark (documented choice)", () => {
  const T2 = extractTasks[1];
  const g = mintDocs(7932, 2), ground = { truth: g.truth, stress: null };
  const fmt = (n) => Number(n).toFixed(2);
  const asked = (i) => `${i.sku}, ${i.qty}, ${fmt(i.unit_price)}, ${fmt(i.amount)}`;
  const loose = (i) => `${i.sku} (part), ${i.qty}, ${fmt(i.unit_price)}, ${fmt(i.amount)}`;
  const reply = (line) => `${g.truth.items.map(line).join("\n")}\ntotal: ${fmt(g.truth.total)}`;
  // One form throughout, asked or loose, reads in full.
  assert.equal(T2.eval.scoreNoHarness(reply(asked), ground).correct, true);
  assert.equal(T2.eval.scoreNoHarness(reply(loose), ground).correct, true);
  // Mixed: the one deviating line is not an entry — the price of leaving a remark beside the answer alone.
  const mixed = T2.eval.scoreNoHarness(reply((i) => (i === g.truth.items[0] ? loose(i) : asked(i))), ground);
  assert.equal(mixed.correct, false);
  assert.match(mixed.reason, new RegExp(`${g.truth.items[0].sku} missing`));
  const first = g.truth.items[0];
  assert.deepEqual(parseItems(`${reply(asked)}\n${first.sku}: listed twice on the invoice, 2 x 1.00 struck out`).items.length, g.truth.items.length, "a remark directly under the answer is not a second entry");
});

// ---- sandbox: memory outside the heap ----------------------------------------------------------------

test("the sandbox stops a candidate that holds memory outside the heap, long before the wall clock", { skip: spawnSync("ps", ["-o", "rss=", "-p", String(process.pid)]).status !== 0 && "no ps here: only the wall clock bounds memory outside the heap" }, async () => {
  // Self-limited: 160 MB of typed arrays, touched, then a spin the 4 s wall clock would have to cut.
  // The heap cap (32 MB) never sees a byte of it; the watch on the resident size (4 × the cap) does.
  const hog = "function hog(n) { const keep = []; for (let i = 0; i < 10; i++) { const b = new Uint8Array(16 * 1024 * 1024); for (let j = 0; j < b.length; j += 4096) b[j] = 1; keep.push(b); } const t = Date.now(); while (Date.now() - t < 8000) {} return keep.length + n; }";
  const r = await runInSandbox({ code: hog, name: "hog", tests: [{ args: [1], expected: 11 }], memoryMb: 32, timeoutMs: 4000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /^ran out of memory \(limit 32 MB\): its resident size passed 128 MB$/);
  assert.equal(r.timedOut, false);
  assert.ok(r.ms < 3000, `stopped by the watch, not the clock (${r.ms} ms)`);
  // A typed array inside the bound is an answer like any other, and a slow run is not a large one.
  const fine = await runInSandbox({ code: "function sum(a, b) { const t = new Float64Array(1e6); t[0] = a; t[1] = b; const t0 = Date.now(); while (Date.now() - t0 < 350) {} return t[0] + t[1]; }", name: "sum", tests: [{ args: [2, 3], expected: 5 }] });
  assert.equal(fine.ok, true, fine.error);
});
