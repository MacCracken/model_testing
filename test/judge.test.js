import { test } from "node:test";
import assert from "node:assert/strict";

import { makeJudge } from "../src/judge.js";
import { getTask } from "../src/tasks/registry.js";
import { runTrial, summarize } from "../src/runner.js";

const fakeClient = (reply) => ({ name: "judge:fake", async chat(messages) { fakeClient.last = messages; return { text: reply, toolCalls: [], finishReason: "stop", usage: { total_tokens: 20 } }; } });

test("makeJudge asks for JSON, reads the score and reports which model judged", async () => {
  const judge = makeJudge(fakeClient('```json\n{"score": 0.8, "reason": "fine"}\n```'));
  const v = await judge({ rubric: "be right", answer: "an answer", ground: { status: "ok" }, task: "explain" });
  assert.equal(v.score, 0.8);
  assert.equal(v.reason, "fine");
  assert.equal(v.judge, "judge:fake");
  const user = fakeClient.last.find((m) => m.role === "user").content;
  assert.match(user, /Rubric:/);
  assert.match(user, /"status":"ok"/);
  assert.match(user, /an answer/);
  await assert.rejects(makeJudge(fakeClient("no json here"))({ rubric: "r", answer: "a", ground: {} }), /returned no score/);
});

const grade = (reply) => makeJudge(fakeClient(reply))({ rubric: "r", answer: "a", ground: {} });

test("a grade on another scale is refused, not clamped into full marks", async () => {
  // 2 out of 10 clamped to 1 would pass an answer the judge failed.
  await assert.rejects(grade('{"score": 2, "reason": "2 out of 10: wrong status, wrong uptime"}'), /judge judge:fake returned a score outside 0–1: 2$/);
  await assert.rejects(grade('{"score": 1.4, "reason": "fine"}'), /outside 0–1: 1\.4/);
  await assert.rejects(grade('{"score": 20, "reason": "20/100"}'), /outside 0–1: 20/);
  await assert.rejects(grade('{"score": "3", "reason": "3 of 10"}'), /outside 0–1: 3/);
  await assert.rejects(grade('{"score": -0.2, "reason": "below"}'), /outside 0–1: -0\.2/);
  // Float noise at the ends is still the end, and a numeric string is a number.
  assert.equal((await grade('{"score": 1.0000001, "reason": "noise"}')).score, 1);
  assert.equal((await grade('{"score": -0.0000001, "reason": "noise"}')).score, 0);
  assert.equal((await grade('{"score": "0.75", "reason": "quoted"}')).score, 0.75);
  assert.equal((await grade('{"score": 0, "reason": "wrong"}')).score, 0);
});

test("a reply that declines to grade is no score, never a zero or a pass", async () => {
  for (const reply of ['{"score": null, "reason": "cannot grade: the answer is empty"}', '{"score": true, "reason": "ok"}', '{"score": false}', '{"score": [0.1]}', '{"score": ""}', '{"score": "high"}', '{"reason": "no score at all"}']) {
    await assert.rejects(grade(reply), /judge judge:fake returned no score/, reply);
  }
});

test("a thinking judge's verdict is read after its reasoning, not out of it", async () => {
  assert.equal((await grade('<think>{"score": 0.1} is what a harsh grader would say</think>\n{"score": 0.9, "reason": "ok"}')).score, 0.9);
  assert.equal((await grade('<think>\nthe uptime matches {7200}\n</think>\n{"score": 1, "reason": "all three"}')).score, 1);
});

test("a judge call that fails says it was the judge's, so it is not read as the model's endpoint", async () => {
  const dead = (message) => makeJudge({ name: "openai:gpt-4o-mini", async chat() { throw new Error(message); } })({ rubric: "r", answer: "a", ground: {} });
  await assert.rejects(dead("HTTP 429 from https://api.openai.com/v1/chat/completions: rate limited"), (err) => {
    assert.equal(err.message, "judge openai:gpt-4o-mini: HTTP 429 from https://api.openai.com/v1/chat/completions: rate limited");
    assert.match(err.cause?.message ?? "", /^HTTP 429/);
    return true;
  });
  await assert.rejects(dead("fetch failed"), /^Error: judge openai:gpt-4o-mini: fetch failed$/);
  // Through a trial: the row's error names the judge, and its source is never the model's endpoint.
  const { errorSourceOf } = await import("../src/runner.js");
  const t = getTask("explain");
  const task = { ...t, eval: { ...t.eval, ground: async () => ({ status: "ok", uptimeSec: 3600 }) } };
  const client = { name: "local:m", model: "m", async chat() { return { text: "Healthy, up about an hour.", toolCalls: [], finishReason: "stop", usage: null }; } };
  const judge = makeJudge({ name: "openai:gpt-4o-mini", async chat() { throw new Error("HTTP 503 from https://api.openai.com/v1/chat/completions: overloaded"); } });
  const row = await runTrial({ task, mode: "noHarness", client, judge });
  assert.match(row.error, /^judge openai:gpt-4o-mini: HTTP 503/);
  assert.notEqual(errorSourceOf(row.error, client.name), "endpoint");
  assert.notEqual(row.errorSource, "endpoint");
});

test("explain scorers grade through the judge and refuse to run without one", async () => {
  const t = getTask("explain");
  const ground = { status: "ok", uptimeSec: 7200 };
  const high = async () => ({ score: 1, reason: "all three" });
  const low = async () => ({ score: 0.25, reason: "only the verdict" });
  const good = await t.eval.scoreHarness({ explanation: "It is healthy and has been up about two hours." }, ground, { judge: high });
  assert.equal(good.correct, true);
  assert.match(good.reason, /judge 1\.00/);
  const bad = await t.eval.scoreNoHarness("It is up. 7200 seconds.", ground, { judge: low });
  assert.equal(bad.correct, false);
  assert.equal((await t.eval.scoreHarness({ explanation: "" }, ground, { judge: high })).correct, false);
  await assert.rejects(t.eval.scoreHarness({ explanation: "x" }, ground, {}), /needs a judge/);
});

test("runTrial hands the judge to the scorer and records its verdict; without one the row errors", async () => {
  const t = getTask("explain");
  const task = { ...t, eval: { ...t.eval, ground: async () => ({ status: "ok", uptimeSec: 3600 }) } };
  const client = { name: "c", model: "m", async chat() { return { text: "Healthy, up about an hour.", toolCalls: [], finishReason: "stop", usage: null }; }, async runWithTools() { return { text: "{}", structured: {}, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: null }; } };
  const row = await runTrial({ task, mode: "noHarness", client, judge: async () => ({ score: 0.9, reason: "clear and right" }) });
  assert.equal(row.correct, true);
  assert.equal(row.judgeScore, 0.9);
  assert.equal(row.judgeReason, "clear and right");
  const none = await runTrial({ task, mode: "noHarness", client });
  assert.equal(none.correct, false);
  assert.match(none.error, /needs a judge/);
  const s = summarize([row, none]);
  assert.equal(s.byMode.noHarness.judged, 1);
  assert.equal(s.byMode.noHarness.judgeMeanScore, 0.9);
});

test("explain formats uptime in human units", async () => {
  const { humanUptime } = await import("../src/tasks/explain.js");
  assert.equal(humanUptime(90), "about 2 minutes");
  assert.equal(humanUptime(7200), "about 2.0 hours");
  assert.equal(humanUptime(3 * 86400), "about 3.0 days");
});
