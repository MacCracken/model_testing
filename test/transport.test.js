import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { Client } from "../src/providers/client.js";
import { causeOf, FETCH_SILENCE_MS, patientFetch } from "../src/providers/transport.js";
import { errorKindOf, errorSourceOf, runTrial } from "../src/runner.js";
import { describeCutOff } from "../src/failures.js";
import net from "node:net";

// A server on a port of its own that answers by path; every test closes it.
async function serving(handler, use) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { return await use(`http://127.0.0.1:${server.address().port}`); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}
const sse = (o) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`;
const delta = (d, finish = null) => sse({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const hi = [{ role: "user", content: "hi" }];
const clientAt = (url, timeoutMs, extra = {}) => new Client({ name: "local:m", model: "m", apiKey: "k", url, timeoutMs, ...extra });

test("a client allowed longer than fetch waits sends its requests through node:http, any other through fetch", () => {
  assert.equal(clientAt("http://x", FETCH_SILENCE_MS + 1).fetchImpl, patientFetch);
  assert.equal(clientAt("http://x", 900_000).fetchImpl, patientFetch);
  assert.equal(clientAt("http://x", FETCH_SILENCE_MS).fetchImpl, fetch, "the local default stays on fetch: the client's own timer is as short");
  assert.equal(clientAt("http://x", 120_000).fetchImpl, fetch);
  const own = async () => null;
  assert.equal(clientAt("http://x", 900_000, { fetchImpl: own }).fetchImpl, own);
});

test("the long way round gives the same reply: headers, body and stream", async () => {
  await serving(async (req, res) => {
    let body = "";
    for await (const piece of req) body += piece;
    const asked = JSON.parse(body);
    if (req.headers.authorization !== "Bearer k" || req.method !== "POST" || Number(req.headers["content-length"]) !== Buffer.byteLength(body)) { res.statusCode = 400; res.end("{}"); return; }
    res.setHeader("Content-Type", "text/event-stream");
    res.write(delta({ reasoning: "hm" }));
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"${asked.messages[0].content} — gr`);
    setTimeout(() => { res.write("üß\"}}]}\n\n"); res.end(delta({}, "stop") + sse({ choices: [], usage: { total_tokens: 3 } }) + sse("[DONE]")); }, 20);
  }, async (url) => {
    const seen = [];
    for (const timeoutMs of [60_000, 900_000]) {
      const r = await clientAt(`${url}/v1/chat/completions?x=1`, timeoutMs).chat([{ role: "user", content: "é" }]);
      seen.push({ text: r.text, usage: r.usage, reasoningChars: r.reasoningChars, finishReason: r.finishReason });
    }
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[1], { text: "é — grüß", usage: { total_tokens: 3 }, reasoningChars: 2, finishReason: "stop" });
  });
});

test("what goes wrong on the long way is reported as on the short one", async () => {
  await serving((req, res) => {
    if (req.url === "/400") { res.statusCode = 400; res.end(JSON.stringify({ error: { message: "too long" } })); return; }
    if (req.url === "/308") { res.statusCode = 308; res.setHeader("Location", "/elsewhere"); res.end(); return; }
    res.write(delta({ content: "half an ans" }));
    setTimeout(() => res.destroy(), 20);
  }, async (url) => {
    await assert.rejects(clientAt(`${url}/400`, 900_000).chat(hi), /^Error: HTTP 400 from local:m: too long$/);
    await assert.rejects(clientAt(`${url}/308`, 900_000).chat(hi), /^Error: HTTP 308 from local:m/);
    await assert.rejects(clientAt(`${url}/cut`, 900_000).chat(hi), (err) => {
      assert.match(err.message, /^local:m: .+ — the stream from http.+ ended early$/);
      assert.equal(err.cutOff.answerChars, 11);
      assert.equal(err.cutOff.tail, "half an ans");
      return true;
    });
  });
  // Nobody there: both ways say which address, and why (at a name with two addresses, too: below).
  const gone = await serving(() => {}, async (url) => url);
  for (const timeoutMs of [60_000, 900_000]) await assert.rejects(clientAt(gone, timeoutMs).chat(hi), /^Error: local:m: .*ECONNREFUSED.* — is http:\/\/127\.0\.0\.1:\d+ reachable\?$/);
});

test("every failure that is the endpoint's is filed as the endpoint's, on both ways", async () => {
  // A raw server, for replies no http module would send.
  const raw = async (reply, use) => {
    const server = net.createServer((socket) => { socket.on("error", () => {}); socket.once("data", () => reply(socket)); });
    await new Promise((resolve) => server.listen(0, resolve));
    try { return await use(server.address().port); } finally { await new Promise((resolve) => server.close(resolve)); }
  };
  const fails = async (url, extra = {}) => {
    const seen = [];
    for (const timeoutMs of [60_000, 900_000]) {
      const message = await clientAt(url, timeoutMs, extra).chat(hi).then(() => "answered", (err) => err.message);
      seen.push([errorKindOf(message), errorSourceOf(message, "local:m")]);
      assert.doesNotMatch(message, /: {2}—/, "a failure with no reason in it");
    }
    return seen;
  };
  const endpoint = [["transport", "endpoint"], ["transport", "endpoint"]];
  // `localhost` is two addresses, and node:http's error for two refusals has an empty message.
  const closed = await raw(() => {}, async (port) => port);
  assert.deepEqual(await fails(`http://localhost:${closed}/v1`), endpoint);
  await assert.rejects(clientAt(`http://localhost:${closed}/v1`, 900_000).chat(hi), /^Error: local:m: fetch failed \(ECONNREFUSED\) — is http:\/\/localhost:\d+\/v1 reachable\?$/);
  await raw((s) => s.end("hello there\r\n\r\n"), async (port) => {
    assert.deepEqual(await fails(`http://localhost:${port}`), endpoint, "not HTTP");
    assert.deepEqual(await fails(`https://localhost:${port}`), endpoint, "not TLS");
  });
  await raw((s) => s.destroy(), async (port) => assert.deepEqual(await fails(`http://localhost:${port}`), endpoint, "closed before a reply"));
  await raw((s) => s.end("HTTP/1.1 500 Oops\r\nContent-Length: 500\r\n\r\n{\"error\":"), async (port) => assert.deepEqual(await fails(`http://localhost:${port}`), endpoint, "an error's body cut short"));
  await raw((s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"choices\":"), async (port) => assert.deepEqual(await fails(`http://localhost:${port}`, { stream: false }), endpoint, "a whole completion cut short"));
  await raw((s) => s.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"), async (port) => assert.deepEqual(await fails(`http://localhost:${port}`), endpoint, "another protocol, refused at once"));
  // A status no Response can carry is an error like any other, not the end of the process.
  await raw((s) => s.end("HTTP/1.1 600 Odd\r\nContent-Length: 2\r\n\r\n{}"), async (port) => assert.equal((await fails(`http://localhost:${port}`))[1][0], "transport"));
  // A connection nobody answered is an outage: only the bench's own clocks are the model's timeout.
  assert.deepEqual(["local:m: fetch failed (ETIMEDOUT) — is http://h reachable?", "connect ETIMEDOUT 10.0.0.9:80", "local:m: request timed out after 900 s", "pi timed out after 240000ms"].map((m) => errorKindOf(m)), ["transport", "transport", "timeout", "timeout"]);
});

test("each request has a connection of its own, says who is asking, and asks for plain text", async () => {
  const sockets = new Set(), seen = [];
  await serving((req, res) => {
    sockets.add(req.socket.remotePort);
    seen.push(req.headers);
    res.setHeader("Connection", "keep-alive");
    res.end(delta({ content: "ok" }, "stop") + sse("[DONE]"));
  }, async (url) => { for (let i = 0; i < 3; i++) assert.equal((await clientAt(url, 900_000).chat(hi)).text, "ok"); });
  assert.equal(sockets.size, 3);
  assert.deepEqual([seen[0]["user-agent"], seen[0]["accept-encoding"], seen[0].authorization], ["node", "identity", "Bearer k"]);
});

test("an aborted request ends with the reason it was aborted for, before the reply and in the middle of it", async () => {
  await serving((req, res) => { if (req.url === "/silent") return; res.write("a"); }, async (url) => {
    const before = new AbortController();
    const waiting = patientFetch(`${url}/silent`, { body: "{}", signal: before.signal });
    setTimeout(() => before.abort(new Error("time box")), 20);
    await assert.rejects(waiting, /^Error: time box$/);
    await assert.rejects(patientFetch(`${url}/silent`, { body: "{}", signal: before.signal }), /^Error: time box$/, "aborted before it was sent");
    const during = new AbortController();
    const res = await patientFetch(`${url}/talking`, { body: "{}", signal: during.signal });
    const reader = res.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "a");
    setTimeout(() => during.abort(new Error("time box")), 20);
    await assert.rejects(reader.read(), /^Error: time box$/);
  });
});

test("a timeout says how far the reply had got: still reading, or still writing", async () => {
  await serving((req, res) => {
    if (req.url === "/reading") return;
    res.write(delta({ reasoning: "Wait, let me check again. " }));
    const more = setInterval(() => res.write(delta({ reasoning: "Wait, let me check again. " })), 10);
    res.on("close", () => clearInterval(more));
  }, async (url) => {
    // Both transports: the limit under test is the client's own.
    for (const fetchImpl of [fetch, patientFetch]) {
      await assert.rejects(clientAt(`${url}/reading`, 150, { fetchImpl }).chat(hi), (err) => {
        assert.equal(err.message, "local:m: request timed out after 150 ms");
        assert.deepEqual(err.cutOff, { ttftMs: null, ttfaMs: null, reasoningChars: 0, answerChars: 0, tail: "" });
        return true;
      });
      await assert.rejects(clientAt(`${url}/writing`, 400, { fetchImpl }).chat(hi), (err) => {
        assert.equal(err.message, "local:m: request timed out after 400 ms");
        assert.ok(err.cutOff.ttftMs >= 0 && err.cutOff.ttftMs < 400);
        assert.equal(err.cutOff.ttfaMs, null, "it never began its answer");
        assert.ok(err.cutOff.reasoningChars >= 52, String(err.cutOff.reasoningChars));
        assert.ok(err.cutOff.tail.endsWith("let me check again. ") && err.cutOff.tail.length <= 600);
        return true;
      });
      // A run stopped by hand says nothing about the model's reply; its reason is shared by every trial in flight.
      const stop = new AbortController(), reason = new Error("cancelled");
      const p = clientAt(`${url}/writing`, 60_000, { fetchImpl }).chat(hi, undefined, { signal: stop.signal });
      setTimeout(() => stop.abort(reason), 60);
      await assert.rejects(p, (err) => err === reason && err.cutOff === undefined);
    }
  });
});

test("in a tool loop the cut-off names the request it happened in", async () => {
  let n = 0;
  await serving((_req, res) => {
    n += 1;
    if (n === 1) { res.end(delta({ tool_calls: [{ index: 0, id: "a", function: { name: "noop", arguments: "{}" } }] }) + delta({}, "tool_calls") + sse("[DONE]")); return; }
    res.write(delta({ content: "The answ" }));
  }, async (url) => {
    await assert.rejects(clientAt(url, 200).runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "ok" }], ""), (err) => {
      assert.equal(err.cutOff.round, 2);
      assert.equal(err.cutOff.answerChars, 8);
      return true;
    });
  });
  // The request that follows the last round is one more of them.
  n = 0;
  await serving((_req, res) => {
    n += 1;
    if (n <= 2) res.end(delta({ tool_calls: [{ index: 0, id: `c${n}`, function: { name: "noop", arguments: "{}" } }] }) + delta({}, "tool_calls") + sse("[DONE]"));
  }, async (url) => {
    await assert.rejects(clientAt(url, 200).runWithTools("go", [{ name: "noop", parameters: {}, impl: async () => "ok" }], "", { maxRounds: 2 }), (err) => describeCutOff(err) === "nothing had come back in request 3 of the tool loop");
  });
  // A tool call's arguments count as what was written, sent as text or as an object.
  for (const args of ["{\"path\":\"a\"}", { path: "a" }]) {
    await serving((_req, res) => { res.write(delta({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: args } }] })); }, async (url) => {
      await assert.rejects(clientAt(url, 150).chat(hi), (err) => { assert.deepEqual([err.cutOff.answerChars, err.cutOff.tail], [12, "{\"path\":\"a\"}"]); return true; });
    });
  }
});

test("the cause under a failed fetch is named once", () => {
  assert.equal(causeOf(Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } })), "UND_ERR_HEADERS_TIMEOUT");
  assert.equal(causeOf(Object.assign(new TypeError("fetch failed"), { cause: { errors: [{ code: "ECONNREFUSED" }] } })), "ECONNREFUSED");
  assert.equal(causeOf(new Error("connect ECONNREFUSED 127.0.0.1:1")), null);
  assert.equal(causeOf(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { cause: { code: "ECONNREFUSED" } })), null);
});

test("a refusal sent before a large body was read is read as the refusal, on both ways", async () => {
  await serving((_req, res) => { res.statusCode = 413; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ error: { message: "too large" } })); }, async (url) => {
    const large = [{ role: "user", content: "x".repeat(1_600_000) }];
    for (const timeoutMs of [60_000, 900_000]) {
      const said = await Promise.all(Array.from({ length: 12 }, () => clientAt(url, timeoutMs).chat(large).then(() => "answered", (err) => err.message)));
      assert.deepEqual([...new Set(said)], ["HTTP 413 from local:m: too large"], String(timeoutMs));
    }
  });
});

test("a server that refuses a large body and does not read the rest is hung up on, not waited for", async () => {
  // It reads on after a while, so what it gets by then tells the two apart: all of the body from a
  // client still sending, part of it from one that hung up when it had its answer.
  let over;
  const received = new Promise((resolve) => { over = resolve; });
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("close", () => over(socket.bytesRead));
    socket.once("data", () => {
      socket.pause();
      socket.write('HTTP/1.1 413 Too Large\r\nContent-Type: application/json\r\nContent-Length: 33\r\n\r\n{"error":{"message":"too large"}}');
      setTimeout(() => socket.resume(), 400);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(clientAt(`http://127.0.0.1:${server.address().port}`, 900_000).chat([{ role: "user", content: "x".repeat(8_000_000) }]), /^Error: HTTP 413 from local:m: too large$/);
    const bytes = await received;
    assert.ok(bytes < 8_000_000, `${bytes} bytes were sent after the refusal`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a reply is whole at [DONE]: a server that then keeps the connection open, or drops it, takes nothing from it", async () => {
  await serving((req, res) => {
    res.write(delta({ content: "the whole answer" }, "stop") + sse({ choices: [], usage: { total_tokens: 3 } }) + sse("[DONE]"));
    if (req.url === "/drops") setTimeout(() => res.destroy(), 20);
    if (req.url === "/late") setTimeout(() => res.end(sse({ error: { message: "late" } })), 20);
    if (req.url === "/chatters") { const more = setInterval(() => res.write(": ping\n\n"), 100); res.on("close", () => clearInterval(more)); }
  }, async (url) => {
    for (const fetchImpl of [fetch, patientFetch]) for (const path of ["/stays", "/drops", "/late", "/chatters"]) {
      const t0 = performance.now();
      const r = await clientAt(url + path, 5_000, { fetchImpl }).chat(hi);
      assert.deepEqual([r.text, r.usage, r.finishReason], ["the whole answer", { total_tokens: 3 }, "stop"], path);
      assert.ok(performance.now() - t0 < 3_000, `${path}: it does not wait for the client's own clock`);
    }
  });
});

test("a chunk no reader can take ends the request, not only the call", async () => {
  let closed = 0;
  await serving((_req, res) => {
    res.write(delta({ tool_calls: [null] }));
    const more = setInterval(() => res.write(delta({ content: "more" })), 10);
    res.on("close", () => { clearInterval(more); closed += 1; });
  }, async (url) => {
    for (const fetchImpl of [fetch, patientFetch]) await assert.rejects(clientAt(url, 5_000, { fetchImpl }).chat(hi), /ended early$/);
    for (let i = 0; i < 50 && closed < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed, 2, "the server was told to stop sending");
  });
});

test("a request sent unstreamed says nothing about how far its reply had got, however that was asked for", async () => {
  await serving((_req, res) => { res.write('{"choices":[{"message":'); }, async (url) => {
    for (const extra of [{ stream: false }, { modelParams: { stream: false } }]) await assert.rejects(clientAt(url, 150, extra).chat(hi), (err) => /timed out/.test(err.message) && err.cutOff === undefined);
  });
});

test("in a scripted dialogue the cut-off names the user's turn it happened in", async () => {
  let n = 0;
  await serving((_req, res) => { n += 1; if (n % 2) res.end(delta({ content: "ok" }, "stop") + sse("[DONE]")); }, async (url) => {
    const spec = { prompt: "one" };
    const task = { name: "t", noHarness: { ...spec, turns: ["two"] }, toolOnly: { ...spec, turns: ["two"], tools: [{ name: "noop", parameters: {}, impl: async () => "ok" }] }, eval: { ground: "ok", scoreNoHarness: () => ({ correct: true, reason: "" }) } };
    for (const mode of ["noHarness", "toolOnly"]) {
      const row = await runTrial({ task, mode, client: clientAt(url, 200) });
      assert.equal(row.errorKind, "timeout");
      assert.equal(describeCutOff(row), "nothing had come back in turn 2 of the dialogue", mode);
    }
    n = 1;
    const single = await runTrial({ task: { ...task, noHarness: spec }, mode: "noHarness", client: clientAt(url, 200) });
    assert.equal(describeCutOff(single), "nothing had come back");
    assert.ok(!("turn" in single.cutOff));
  });
});
