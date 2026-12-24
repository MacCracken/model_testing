import { test } from "node:test";
import assert from "node:assert/strict";

import { Client } from "../src/providers/client.js";

// A fetch stand-in that streams the given SSE body in a few pieces, like a real connection.
function sseFetch(lines, { status = 200 } = {}) {
  const body = lines.map((l) => `data: ${typeof l === "string" ? l : JSON.stringify(l)}\n\n`).join("");
  return async () => {
    const encoder = new TextEncoder();
    const parts = [body.slice(0, 40), body.slice(40, 90), body.slice(90)];
    const stream = new ReadableStream({
      start(controller) { for (const p of parts) if (p) controller.enqueue(encoder.encode(p)); controller.close(); },
    });
    return new Response(stream, { status, headers: { "Content-Type": "text/event-stream" } });
  };
}

const chunk = (delta, finish = null) => ({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] });

test("streams text: reasoning marks first token, content marks first answer, usage from the trailing chunk", async () => {
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: sseFetch([
    chunk({ role: "assistant", content: "", reasoning: "thinking" }),
    chunk({ content: "Hel" }),
    chunk({ content: "lo" }, "stop"),
    { id: "x", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    "[DONE]",
  ]) });
  const r = await client.chat([{ role: "user", content: "hi" }]);
  assert.equal(r.text, "Hello");
  assert.equal(r.finishReason, "stop");
  assert.deepEqual(r.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  assert.ok(typeof r.ttftMs === "number" && r.ttftMs >= 0);
  assert.ok(typeof r.ttfaMs === "number" && r.ttfaMs >= r.ttftMs);
  assert.deepEqual(r.toolCalls, []);
});

test("streams tool calls: arguments split across chunks are reassembled by index", async () => {
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: sseFetch([
    chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "hello", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"na" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "me\":\"alice\"}" } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "health", arguments: "{}" } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]) });
  const r = await client.chat([{ role: "user", content: "go" }], [{ name: "hello", parameters: {} }, { name: "health", parameters: {} }]);
  assert.equal(r.finishReason, "tool_calls");
  assert.deepEqual(r.toolCalls, [
    { id: "call_a", name: "hello", arguments: { name: "alice" } },
    { id: "call_b", name: "health", arguments: {} },
  ]);
  assert.equal(r.usage, null, "no usage chunk was sent");
});

test("the request asks for a stream with usage, and stream=false keeps the old path", async () => {
  let seen = null;
  const streaming = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async (_url, init) => { seen = JSON.parse(init.body); return sseFetch([chunk({ content: "ok" }, "stop"), "[DONE]"])(); } });
  await streaming.chat([{ role: "user", content: "hi" }]);
  assert.equal(seen.stream, true);
  assert.deepEqual(seen.stream_options, { include_usage: true });

  const plain = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", stream: false, fetchImpl: async (_url, init) => { seen = JSON.parse(init.body); return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { total_tokens: 3 } }), { status: 200 }); } });
  const r = await plain.chat([{ role: "user", content: "hi" }]);
  assert.equal(seen.stream, undefined);
  assert.equal(r.text, "ok");
  assert.equal(r.ttftMs, null);
});

test("runWithTools keeps the first round's timings", async () => {
  let round = 0;
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async () => {
    round += 1;
    return round === 1
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "noop", arguments: "{}" } }] }, "tool_calls"), "[DONE]"])()
      : sseFetch([chunk({ content: "{\"ok\":1}" }, "stop"), "[DONE]"])();
  } });
  const r = await client.runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "done" }], "");
  assert.equal(r.rounds, 2);
  assert.deepEqual(r.structured, { ok: 1 });
  assert.ok(typeof r.ttftMs === "number");
  // The loop's turns: what the model said each round, which calls it made, and when.
  assert.equal(r.turns.length, 2);
  assert.deepEqual(r.turns.map((t) => [t.round, t.calls, t.text, t.finishReason]), [[1, ["c1"], "", "tool_calls"], [2, [], "{\"ok\":1}", "stop"]]);
  assert.ok(r.turns.every((t) => typeof t.ms === "number" && t.ms >= 0));
  assert.ok(r.turns[1].ms >= r.turns[0].ms);
});

test("runWithTools out of rounds asks once more without tools and records that forced turn", async () => {
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async (_url, init) => {
    const body = JSON.parse(init.body);
    return body.tools
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c9", function: { name: "noop", arguments: "{}" } }] }, "tool_calls"), "[DONE]"])()
      : sseFetch([chunk({ content: "final" }, "stop"), "[DONE]"])();
  } });
  const r = await client.runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "done" }], "", { maxRounds: 2 });
  assert.equal(r.finishReason, "max_rounds");
  assert.equal(r.text, "final");
  assert.deepEqual(r.turns.map((t) => [t.round, t.calls.length, t.forced ?? false]), [[1, 1, false], [2, 1, false], [3, 0, true]]);
});

test("an HTTP error on a streamed request still surfaces the provider's message", async () => {
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async () => new Response(JSON.stringify({ error: { message: "bad model" } }), { status: 400 }) });
  await assert.rejects(client.chat([{ role: "user", content: "hi" }]), /HTTP 400 from t: bad model/);
});

test("a turn that stops for a tool call it never made is asked once more, and the row's turns say so", async () => {
  const bodies = [];
  let n = 0;
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    n += 1;
    return n === 1
      ? sseFetch([chunk({ content: "Now I'll extract the fields:" }, "tool_calls"), "[DONE]"])()
      : sseFetch([chunk({ content: "{\"total\":1}" }, "stop"), "[DONE]"])();
  } });
  const r = await client.runWithTools("go", [{ name: "get_document", parameters: {}, impl: async () => "doc" }], "");
  assert.equal(r.text, "{\"total\":1}");
  assert.deepEqual(r.structured, { total: 1 });
  assert.equal(r.rounds, 2);
  assert.deepEqual(r.turns.map((t) => [t.round, t.finishReason, t.retried ?? false]), [[1, "tool_calls", true], [2, "stop", false]]);
  const last = bodies[1].messages.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.content, /stopped for a tool call that never arrived/);
  assert.equal(bodies[1].messages.at(-2).content, "Now I'll extract the fields:");
  // Only once: a second such turn is taken as the answer.
  n = 0;
  const twice = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async () => sseFetch([chunk({ content: "still nothing" }, "tool_calls"), "[DONE]"])() });
  const r2 = await twice.runWithTools("go", [{ name: "get_document", parameters: {}, impl: async () => "doc" }], "");
  assert.equal(r2.text, "still nothing");
  assert.equal(r2.rounds, 2);
});

test("runWithTools continues a conversation handed in as history and hands it back grown as messages", async () => {
  const bodies = [];
  let n = 0;
  const client = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", fetchImpl: async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    n += 1;
    return n === 1
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "noop", arguments: "{}" } }] }, "tool_calls"), "[DONE]"])()
      : sseFetch([chunk({ content: "second answer" }, "stop"), "[DONE]"])();
  } });
  const history = [{ role: "user", content: "first question" }, { role: "assistant", content: "first answer" }];
  const r = await client.runWithTools("second question", [{ name: "noop", parameters: {}, impl: async () => "done" }], "sys", { history });
  assert.deepEqual(bodies[0].messages.map((m) => m.role), ["system", "user", "assistant", "user"], "the history sits between the system prompt and the new turn");
  assert.equal(bodies[0].messages[1].content, "first question");
  assert.equal(r.text, "second answer");
  assert.deepEqual(r.messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "tool", "assistant"], "the returned conversation has no system message and ends with the answer");
  assert.equal(r.messages.at(-1).content, "second answer");
  assert.equal(r.messages[3].tool_calls[0].function.name, "noop");
  assert.equal(r.messages[4].content, "done");
  // Without history the shape is the old one, plus the messages.
  n = 0;
  const single = await client.runWithTools("q", [{ name: "noop", parameters: {}, impl: async () => "done" }], "");
  assert.deepEqual(single.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
});

// ---- a stream that did not finish is an error, not an answer -----------------------------------

// The raw SSE text as one reply, for the shapes sseFetch's `data:` framing cannot write.
const rawFetch = (body, { status = 200 } = {}) => async () => new Response(new ReadableStream({ start(c) { if (body) c.enqueue(new TextEncoder().encode(body)); c.close(); } }), { status });
const data = (o) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`;
const client = (fetchImpl, opts = {}) => new Client({ name: "local:m", model: "m", apiKey: "k", url: "http://x/v1/chat/completions", fetchImpl, ...opts });
const hi = [{ role: "user", content: "hi" }];
// assert.rejects holds a pattern against "Error: …"; these read the message itself, so ^ and $ mean it.
const says = (re) => (err) => { assert.match(err.message, re); return true; };

test("a provider's error inside a 200 stream throws with the client's name, whatever shape it takes", async () => {
  // OpenAI, vLLM: an error object as a data chunk, after the first tokens.
  await assert.rejects(client(sseFetch([chunk({ content: "The answer is" }), { error: { message: "upstream worker crashed" } }, "[DONE]"])).chat(hi),
    says(/^local:m: the provider reported an error mid-stream: upstream worker crashed — the stream from http:\/\/x\/v1\/chat\/completions ended early$/));
  // The error as the only event.
  await assert.rejects(client(sseFetch([{ error: { message: "model not loaded", type: "server_error" } }])).chat(hi), says(/mid-stream: model not loaded/));
  // Anthropic: `event: error` ahead of the data line.
  await assert.rejects(client(rawFetch(data(chunk({ content: "The" })) + `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`)).chat(hi), says(/mid-stream: Overloaded/));
  await assert.rejects(client(rawFetch(data(chunk({ content: "The" })) + `event: error\ndata: ${JSON.stringify({ message: "slot unavailable" })}\n\n`)).chat(hi), says(/mid-stream: slot unavailable/));
  // llama.cpp: its own SSE field.
  await assert.rejects(client(rawFetch(data(chunk({ content: "The" })) + `error: ${JSON.stringify({ code: 500, message: "context shift failed" })}\n\n`)).chat(hi), says(/mid-stream: context shift failed/));
  // A finish_reason that says so.
  await assert.rejects(client(sseFetch([chunk({ content: "abc" }), chunk({}, "error"), "[DONE]"])).chat(hi), says(/local:m: finish_reason "error" — the stream .* ended early/));
  // "error": null on an ordinary chunk is not an error.
  const fine = await client(sseFetch([{ ...chunk({ content: "ok" }, "stop"), error: null }, "[DONE]"])).chat(hi);
  assert.equal(fine.text, "ok");
});

test("a stream that closes with neither a finish_reason nor [DONE] throws; either marker alone is a finished stream", async () => {
  await assert.rejects(client(sseFetch([chunk({ content: "{\"work\":[\"12 * 4 = 48\"],\"ans" })])).chat(hi), says(/^local:m: no finish_reason and no \[DONE\] — the stream from .* ended early$/));
  await assert.rejects(client(sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "get_item", arguments: "{\"id\":" } }] })])).chat(hi), says(/no finish_reason and no \[DONE\]/), "a call cut off mid-arguments is not a call");
  const finished = await client(sseFetch([chunk({ content: "ok" }, "stop")])).chat(hi);
  assert.deepEqual([finished.text, finished.finishReason], ["ok", "stop"], "a finish_reason without [DONE]");
  const done = await client(sseFetch([chunk({ content: "ok" }), "[DONE]"])).chat(hi);
  assert.deepEqual([done.text, done.finishReason], ["ok", "stop"], "[DONE] without a finish_reason");
});

test("a 200 that is not a stream: an error body throws, a whole completion is read as one, anything else throws", async () => {
  await assert.rejects(client(rawFetch(JSON.stringify({ error: { message: "bad gateway upstream" } }))).chat(hi), says(/^local:m: the provider reported an error: bad gateway upstream — /));
  await assert.rejects(client(rawFetch("")).chat(hi), says(/local:m: an empty reply — /));
  await assert.rejects(client(rawFetch("<html>502 Bad Gateway</html>")).chat(hi), says(/local:m: no stream in the reply \(it began "<html>502 Bad Gateway<\/html>"\)/));
  // A server that ignored `stream: true`: the answer is there, with its usage and its tool calls.
  const whole = await client(rawFetch(JSON.stringify({ choices: [{ message: { content: "OK", tool_calls: [{ id: "c1", function: { name: "noop", arguments: "{\"a\":1}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }, null, 2))).chat(hi);
  assert.equal(whole.text, "OK");
  assert.deepEqual(whole.toolCalls, [{ id: "c1", name: "noop", arguments: { a: 1 } }]);
  assert.deepEqual(whole.usage, { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 });
  assert.equal(whole.ttftMs, null);
});

test("whole tool calls that all arrive at index 0 stay separate calls", async () => {
  const r = await client(sseFetch([
    chunk({ tool_calls: [{ index: 0, id: "call_a", function: { name: "get_item", arguments: "{\"id\":\"a\"}" } }] }),
    chunk({ tool_calls: [{ index: 0, id: "call_b", function: { name: "get_item", arguments: "{\"id\":\"b\"}" } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ])).chat(hi, [{ name: "get_item", parameters: {} }]);
  assert.deepEqual(r.toolCalls, [{ id: "call_a", name: "get_item", arguments: { id: "a" } }, { id: "call_b", name: "get_item", arguments: { id: "b" } }], "was one call named get_itemget_item with no arguments");
  // A call split across chunks that repeats its id is still one call.
  const split = await client(sseFetch([
    chunk({ tool_calls: [{ index: 0, id: "call_a", function: { name: "get_item", arguments: "{\"id\":" } }] }),
    chunk({ tool_calls: [{ index: 0, id: "call_a", function: { arguments: "\"a\"}" } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ])).chat(hi, [{ name: "get_item", parameters: {} }]);
  assert.deepEqual(split.toolCalls, [{ id: "call_a", name: "get_item", arguments: { id: "a" } }]);
});

test("the timeout names the client and how long it waited", async () => {
  const hung = client((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), { timeoutMs: 20 });
  await assert.rejects(hung.chat(hi), says(/^local:m: request timed out after 20 ms$/));
  const cancel = new AbortController();
  const p = client((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), { timeoutMs: 120_000 }).chat(hi, undefined, { signal: cancel.signal });
  cancel.abort(new Error("cancelled"));
  await assert.rejects(p, says(/^cancelled$/), "a cancellation keeps its own reason");
});

// ---- the loop: usage with its details, and a call whose arguments never parsed ------------------

test("runWithTools sums usage across rounds with the cached and reasoning details", async () => {
  const usage = { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010, prompt_tokens_details: { cached_tokens: 1536 }, completion_tokens_details: { reasoning_tokens: 4 } };
  let round = 0;
  const c = client(async () => {
    round += 1;
    return round === 1
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "noop", arguments: "{}" } }] }, "tool_calls"), { choices: [], usage }, "[DONE]"])()
      : sseFetch([chunk({ content: "{\"ok\":1}" }, "stop"), { choices: [], usage }, "[DONE]"])();
  });
  const r = await c.runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "done" }], "");
  assert.deepEqual(r.usage, { prompt_tokens: 4000, completion_tokens: 20, total_tokens: 4020, prompt_tokens_details: { cached_tokens: 3072 }, completion_tokens_details: { reasoning_tokens: 8 } });
  assert.deepEqual(r.turns.map((t) => t.usage.prompt_tokens_details.cached_tokens), [1536, 1536], "each round keeps its own");
  // A route that reports no details gets none invented: not reported is not zero.
  round = 0;
  const bare = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
  const plain = client(async () => {
    round += 1;
    return round === 1
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "noop", arguments: "{}" } }] }, "tool_calls"), { choices: [], usage: bare }, "[DONE]"])()
      : sseFetch([chunk({ content: "x" }, "stop"), { choices: [], usage: bare }, "[DONE]"])();
  });
  assert.deepEqual((await plain.runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "done" }], "")).usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
});

test("a tool call whose arguments are not valid JSON is not run: the model is told, and the row keeps the text", async () => {
  const bodies = [];
  let ran = 0;
  let round = 0;
  const c = client(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    round += 1;
    return round === 1
      ? sseFetch([chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "update_item", arguments: "{\"id\": \"sku-7\", \"qty\": 4" } }] }, "length"), "[DONE]"])()
      : sseFetch([chunk({ content: "done" }, "stop"), "[DONE]"])();
  });
  const r = await c.runWithTools("go", [{ name: "update_item", parameters: {}, impl: async () => { ran += 1; return { ok: true }; } }], "");
  assert.equal(ran, 0, "the impl was run with {} before");
  assert.deepEqual(r.toolCalls, [{ id: "c1", name: "update_item", arguments: {}, rawArguments: "{\"id\": \"sku-7\", \"qty\": 4" }]);
  assert.deepEqual(r.toolResults, [{ id: "c1", name: "update_item", ok: false, arguments: {}, content: "tool error: the arguments were not valid JSON — send the call again with a complete JSON object" }]);
  const replayed = bodies[1].messages.find((m) => m.tool_calls);
  assert.equal(replayed.tool_calls[0].function.arguments, "{}", "the history stays valid JSON for the route");
  assert.match(bodies[1].messages.at(-1).content, /not valid JSON/);
  // No arguments at all is a call with none, on both paths; an array is not an argument object.
  const c2 = client(async () => new Response("{}"));
  assert.deepEqual(c2.readToolArgs({ function: { arguments: "" } }), { arguments: {} });
  assert.deepEqual(c2.readToolArgs({ function: { arguments: "null" } }), { arguments: {} });
  assert.deepEqual(c2.readToolArgs({ function: { arguments: { a: 1 } } }), { arguments: { a: 1 } });
  assert.deepEqual(c2.readToolArgs({ function: { arguments: "[1,2]" } }), { arguments: {}, rawArguments: "[1,2]" });
  assert.deepEqual(c2.parseToolArgs({ function: { arguments: "{\"a\":" } }), {});
  const plain = new Client({ name: "t", model: "m", apiKey: "k", url: "http://x", stream: false, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "c9", function: { name: "f", arguments: "{\"a\":" } }] }, finish_reason: "length" }] })) });
  assert.deepEqual((await plain.chat(hi)).toolCalls, [{ id: "c9", name: "f", arguments: {}, rawArguments: "{\"a\":" }]);
});
