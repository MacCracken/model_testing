// Runs that can be left alone: whose failure an error row records, the stop on an endpoint that
// stays down, and the questions a run asks before it starts. Fake clients and injected checks — no
// model, no server, no waiting (the waits are handed in).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runMatrix, errorKindOf, errorSourceOf, ENDPOINT_WAITS_MS } from "../src/runner.js";
import { preflight, checkClientWith, checkServer } from "../src/preflight.js";
import { pingClient } from "../src/probe.js";
import { describeSkipped, describeErrors, describeLost } from "../src/bench.js";
import { tasks } from "../src/tasks/registry.js";
import { readFileSync, readdirSync } from "node:fs";

const task = (name, extra = {}) => ({
  name,
  noHarness: { prompt: "hi" },
  eval: { ground: "ok", scoreNoHarness: (o) => ({ correct: String(o).trim() === "ok", reason: "free" }) },
  ...extra,
});

// A client whose endpoint answers while `up()` says so.
const makeClient = (name, up) => ({
  name, model: name, calls: 0,
  async chat() {
    this.calls++;
    if (!up(this.calls)) throw new Error(`${name}: fetch failed — is http://localhost:11434/v1/chat/completions reachable?`);
    return { text: "ok", toolCalls: [], finishReason: "stop", usage: null };
  },
});
const noWait = { waitsMs: [1, 1, 1], sleep: async () => {} };

test("an error row says whose failure it was", () => {
  const kinds = {
    "local:ornith-1.5:9b: fetch failed — is http://localhost:11434/v1/chat/completions reachable?": ["transport", "endpoint"],
    "HTTP 404 from local:gemma4:31b-mlx: model 'gemma4:31b-mlx' not found": ["transport", "endpoint"],
    'HTTP 500 from local:qwen3.8:27b-mlx: Post "http://127.0.0.1:55887/v1/completions": EOF': ["transport", "endpoint"],
    "HTTP 401 from llamacpp:ornith: Invalid API Key": ["transport", "endpoint"],
    "HTTP 429 from openai:gpt-4o-mini: Rate limit reached": ["transport", "endpoint"],
    "terminated": ["transport", "endpoint"],
    "local:x: terminated — the stream from http://h/v1/chat/completions ended early": ["transport", "endpoint"],
    // Every stream failure the client throws closes the same way, whatever went wrong inside it.
    "local:x: no finish_reason and no [DONE] — the stream from http://h/v1/chat/completions ended early": ["transport", "endpoint"],
    "local:x: the provider reported an error mid-stream: upstream worker crashed — the stream from http://h/v1/chat/completions ended early": ["transport", "endpoint"],
    "local:x: an empty reply — the stream from http://h/v1/chat/completions ended early": ["transport", "endpoint"],
    "fetch failed": ["transport", "server"], // a task's own fetch: the webserver it runs against
    // Somebody else's clock is not the bench's: the route gave up, whatever words it used for it.
    "HTTP 504 from local:m: Request timed out.": ["transport", "endpoint"],
    "HTTP 408 from openai:gpt-4o-mini: Request timed out": ["transport", "endpoint"],
    "HTTP 400 from openai:gpt-4o-mini: image download timed out after 5 s": ["request", "endpoint"],
    "local:x: the provider reported an error mid-stream: upstream request timed out — the stream from http://h/v1/chat/completions ended early": ["transport", "endpoint"],
    "local:x: fetch failed (connection timed out) — is http://h reachable?": ["transport", "endpoint"],
    "the tool's own request timed out waiting for a lock": ["bench", "server"],
    'claude-code exited 1: MCP server "bench" connection timed out after 30000ms': ["bench", "endpoint"], // an arm that died, in its program's last words
    "codex: stream disconnected before completion: request timed out after 60 s": ["bench", "endpoint"],
    "pi timed out after 80.5ms": ["timeout", "server"],
    "request timed out": ["timeout", "server"], // the client's own timer, in rows from before it named itself there
    "local:m: request timed out after 300 s": ["timeout", "endpoint"],
    "HTTP 400 from openai:gpt-4o-mini: Unrecognized request argument supplied: reasoning_effort": ["request", "endpoint"],
    "cancelled before completing": ["cancelled", "server"],
    "POST /api/logs → 500": ["bench", "server"],
    'task "reason" has no "toolOnly" spec': ["bench", "server"],
  };
  for (const [message, [kind, source]] of Object.entries(kinds)) {
    assert.equal(errorKindOf(message), kind, message);
    assert.equal(errorSourceOf(message, message.split(": ")[0]), source, message);
  }
  assert.equal(errorKindOf(""), null);
  assert.equal(errorKindOf("This operation was aborted", { cancelled: true }), "cancelled");
  // A variant's errors carry its base client's name (the wrappers call the base client): the
  // source is read against the endpoint, not the variant's label.
  assert.equal(errorSourceOf("local:m: fetch failed — is http://x reachable?", "local:m@abstain"), "server", "the variant's own name does not match");
  assert.equal(errorSourceOf("local:m: fetch failed — is http://x reachable?", "local:m"), "endpoint");
  // A judge that names itself is neither the model's endpoint nor the webserver.
  assert.equal(errorSourceOf("judge openai:gpt-4o-mini: HTTP 429 from openai:gpt-4o-mini: Rate limit reached", "local:m"), "judge");
  assert.equal(errorSourceOf("judge openai:gpt-4o-mini: openai:gpt-4o-mini: fetch failed — is https://api.openai.com/v1 reachable?", "local:m"), "judge");
  // A judge's: its outage is one, its clock is one, and a request it refuses is not the route under test refusing.
  assert.deepEqual(["HTTP 504 from openai:j: Request timed out", "openai:j: request timed out after 120 s", "HTTP 400 from openai:j: no"].map((m) => errorKindOf(`judge openai:j: ${m}`)), ["transport", "timeout", "bench"]);
  assert.equal(describeErrors([{ error: "fetch failed", errorKind: "transport" }, { error: "x: fetch failed — is y reachable?" }, { error: "request timed out" }, { error: null }]), "2 transport, 1 timeout");
});

test("every arm's own time limit is read as the bench's clock", () => {
  const dir = new URL("../src/harness/", import.meta.url);
  const labels = readdirSync(dir).flatMap((f) => [...readFileSync(new URL(f, dir), "utf8").matchAll(/runChild\(argv, \{[^}]*label: "([^"]+)"/g)].map((m) => m[1]));
  assert.ok(labels.length >= 4, labels.join());
  for (const label of labels) assert.equal(errorKindOf(`${label} timed out after 300000ms`), "timeout", label);
});

test("a trial that dies in transport records the kind and the source; a scored trial records neither", async () => {
  const dead = makeClient("local:m", () => false);
  const { rows } = await runMatrix({ tasks: [task("t")], modes: ["noHarness"], clients: [dead], count: 1 });
  assert.deepEqual([rows[0].errorKind, rows[0].errorSource, rows[0].correct], ["transport", "endpoint", false]);
  const fine = await runMatrix({ tasks: [task("t")], modes: ["noHarness"], clients: [makeClient("local:m", () => true)], count: 1 });
  assert.deepEqual([fine.rows[0].error, fine.rows[0].errorKind, fine.rows[0].errorSource], [null, null, null]);
  // The webserver being down reaches a row through a task's setup.
  const serverTask = task("s", { server: true, setup: async () => { throw new TypeError("fetch failed"); } });
  const s = await runMatrix({ tasks: [serverTask], modes: ["noHarness"], clients: [makeClient("local:m", () => true)], count: 1 });
  assert.deepEqual([s.rows[0].errorKind, s.rows[0].errorSource], ["transport", "server"]);
});

test("a trial cut off in the middle of its reply keeps how far it had got; a cancelled one and a judge's do not", async () => {
  const cutOff = { ttftMs: 44_000, ttfaMs: null, reasoningChars: 90_000, answerChars: 0, tail: "Wait, " };
  const dying = (message) => ({ name: "local:m", model: "m", async chat() { throw Object.assign(new Error(message), { cutOff }); } });
  const one = async (client, over = {}) => (await runMatrix({ tasks: [task("t", over.task)], modes: ["noHarness"], clients: [client], count: 1, ...over.run })).rows[0];
  const late = await one(dying("local:m: request timed out after 900 s"));
  assert.deepEqual([late.errorKind, late.errorSource, late.failure, late.cutOff], ["timeout", "endpoint", { kind: "delivery", detail: "timeout" }, cutOff]);
  assert.deepEqual((await one(dying("local:m: aborted — the stream from http://x ended early"))).cutOff, cutOff);
  assert.equal((await one(makeClient("local:m", () => true))).cutOff, null, "an answered trial has none");
  assert.equal((await one(makeClient("local:m", () => false))).cutOff, null, "nobody there: there was no reply to cut");
  const stop = new AbortController();
  const stopped = { name: "local:m", model: "m", async chat() { stop.abort(new Error("cancelled")); throw Object.assign(new Error("cancelled"), { cutOff }); } };
  const { rows } = await runMatrix({ tasks: [task("t")], modes: ["noHarness"], clients: [stopped], count: 1, signal: stop.signal });
  for (const r of rows) assert.equal(r.cutOff ?? null, null);
  const { makeJudge } = await import("../src/judge.js");
  const judge = makeJudge(dying("local:m: request timed out after 900 s"));
  await assert.rejects(judge({ rubric: "r", answer: "a", ground: "g", task: "t" }), (err) => /^judge /.test(err.message) && err.cutOff === undefined);
});

test("a finished run tells an outage from a model that ran out of time, and says what to do about each", () => {
  const ok = { correct: true }, lost = { error: "local:m: fetch failed (ECONNREFUSED) — is http://h reachable?", errorKind: "transport" };
  const late = (ttftMs) => ({ error: "local:m: request timed out after 300 s", errorKind: "timeout", errorSource: "endpoint", ...(ttftMs === undefined ? {} : { cutOff: { ttftMs } }) });
  const judge = { error: "judge openai:j: openai:j: request timed out after 120 s", errorKind: "timeout", errorSource: "judge" };
  assert.deepEqual(describeLost([ok, { error: "HTTP 400 from local:m: no", errorKind: "request" }], "r-1"), [], "a refusal is neither: it would be refused again");
  assert.deepEqual(describeLost([ok, lost, judge], "r-1"), ["1 transport, 1 timeout error row(s) are not the model's doing — run them again with: node src/bench.js --replay r-1 --holes"]);
  assert.deepEqual(describeLost([ok, late(44_000), late(111_000)], "r-1"), ["2 trial(s) ran out of time (2 while still writing): no answer, so not in the correct %, but counted as a failure of the model's — see what one was writing with: node src/cli.js show r-1 --trial 2"]);
  assert.deepEqual(describeLost([late(null)], "r-1"), ["1 trial(s) ran out of time (1 before a first token): no answer, so not in the correct %, but counted as a failure of the model's — run them again under a longer limit with: node src/bench.js --replay r-1 --holes --timeout <seconds> (BENCH_TIMEOUT_MS, or ARM_TIMEOUT_MS for a harness arm, sets it for every run)"]);
  const both = describeLost([lost, late(null), late(9), late()], "r-1");
  assert.equal(both.length, 2);
  // A run that was not saved can be neither shown nor filled.
  assert.deepEqual(describeLost([lost, late(9)], "r-1", { saved: false }), ["1 transport error row(s) are not the model's doing", "1 trial(s) ran out of time (1 while still writing): no answer, so not in the correct %, but counted as a failure of the model's"]);
  assert.match(both[1], /^3 trial\(s\) ran out of time \(1 while still writing, 1 before a first token\).*--trial 3; run them again under a longer limit/);
});

test("an endpoint that stays down costs three error rows, not the matrix: the rest is skipped and the run is partial", async () => {
  const dead = makeClient("local:gone", () => false);
  const events = [];
  let checks = 0;
  const r = await runMatrix({
    tasks: [task("a"), task("b")], modes: ["noHarness"], clients: [dead], count: 4,
    checkClient: async () => { checks++; return { ok: false, note: 'the route does not list "gone"' }; },
    breaker: noWait, onEvent: (e) => events.push(e),
  });
  assert.equal(r.rows.length, 3, "three transport errors tripped it");
  assert.ok(r.rows.every((x) => x.errorKind === "transport"));
  assert.equal(checks, 4, "checked at once and after each of the three waits");
  assert.equal(r.partial, true);
  assert.deepEqual(r.down, [{ key: "local:gone", note: 'the route does not list "gone"' }]);
  const skippedDown = r.skipped.filter((s) => s.why === "endpoint down");
  assert.equal(skippedDown.reduce((n, s) => n + s.trials, 0), 5, "the other five trials were never started");
  assert.deepEqual(events.filter((e) => e.type === "endpoint").map((e) => e.state), ["checking", "down"]);
  assert.equal(events.at(-1).partial, true);
  assert.match(describeSkipped(skippedDown)[0], /for local:gone: \d trials? not run — its endpoint stopped answering/);
  assert.equal(dead.calls, 3, "nothing was sent to an endpoint that was given up on");
});

test("an endpoint that comes back is waited for, and the matrix goes on", async () => {
  // Down for calls 3 to 5, then up: the check says no once, yes the second time.
  const flaky = makeClient("local:flaky", (n) => n < 3 || n > 5);
  let checks = 0;
  const waited = [];
  const r = await runMatrix({
    tasks: [task("a")], modes: ["noHarness"], clients: [flaky], count: 10,
    checkClient: async () => ({ ok: ++checks >= 2, note: checks >= 2 ? "answered in 0.1 s" : "fetch failed" }),
    breaker: { waitsMs: [7, 8, 9], sleep: async (ms) => { waited.push(ms); } },
  });
  assert.equal(r.partial, false);
  assert.equal(r.rows.length, 10, "every trial ran");
  assert.equal(r.rows.filter((x) => x.errorKind === "transport").length, 3, "the three that met the outage stay as its record");
  assert.equal(r.rows.filter((x) => x.correct).length, 7);
  assert.deepEqual(waited, [7], "one wait, then it was back");
  assert.deepEqual(r.down, []);
});

// What every treatment wrapper is to the matrix: the base client under another name, calling the
// base client — which names itself, the base, in its errors.
const variantOf = (client, suffix) => ({ ...client, name: `${client.name}@${suffix}`, baseName: client.name, chat: (...args) => client.chat(...args) });

test("a variant is its base client's endpoint: its transport errors trip the stop, and base and variant share one verdict", async () => {
  const dead = makeClient("local:gone", () => false);
  let checks = 0, serverChecks = 0;
  const events = [];
  const r = await runMatrix({
    tasks: [task("a"), task("b")], modes: ["noHarness"], clients: [variantOf(dead, "abstain")], count: 4,
    checkClient: async () => { checks++; return { ok: false, note: "down" }; },
    checkServer: async () => { serverChecks++; return { ok: true, note: "up" }; },
    breaker: noWait, onEvent: (e) => events.push(e),
  });
  assert.equal(r.rows.length, 3, "three rows, not the matrix");
  assert.ok(r.rows.every((x) => x.client === "local:gone@abstain" && x.errorKind === "transport" && x.errorSource === "endpoint"), "the model's endpoint, not the webserver");
  assert.deepEqual([checks, serverChecks], [4, 0], "the endpoint was asked, the webserver was not");
  assert.equal(r.partial, true);
  assert.deepEqual(r.down, [{ key: "local:gone", note: "down" }]);
  const skippedDown = r.skipped.filter((s) => s.why === "endpoint down");
  assert.equal(skippedDown.reduce((n, s) => n + s.trials, 0), 5);
  assert.ok(skippedDown.every((s) => s.client === "local:gone@abstain" && s.endpoint === "local:gone"), "the skip names the variant and the endpoint it runs on");
  assert.deepEqual(events.filter((e) => e.type === "endpoint").map((e) => `${e.key}:${e.state}`), ["local:gone:checking", "local:gone:down"]);
  assert.equal(dead.calls, 3);

  // Base and variant in one run: breadth first they alternate, the third failure in a row is the
  // endpoint's whichever name it came under, and neither sends another request.
  const both = makeClient("local:gone", () => false);
  const two = await runMatrix({
    tasks: [task("a")], modes: ["noHarness"], clients: [both, variantOf(both, "effort:high")], count: 4,
    checkClient: async () => ({ ok: false, note: "down" }), breaker: noWait,
  });
  assert.deepEqual(two.rows.map((x) => x.client), ["local:gone", "local:gone@effort:high", "local:gone"]);
  assert.equal(both.calls, 3);
  assert.deepEqual(two.down.map((d) => d.key), ["local:gone"], "one verdict for the endpoint");
  assert.equal(two.skipped.filter((s) => s.why === "endpoint down").reduce((n, s) => n + s.trials, 0), 5);

  // An answer under either name proves the endpoint up.
  const flaky = makeClient("local:flaky", (n) => n % 3 === 0);
  let asked = 0;
  const ok = await runMatrix({ tasks: [task("a")], modes: ["noHarness"], clients: [flaky, variantOf(flaky, "confidence")], count: 6, checkClient: async () => { asked++; return { ok: false, note: "down" }; }, breaker: noWait });
  assert.equal(ok.rows.length, 12);
  assert.equal(asked, 0, "two failures and an answer, over and over: never three in a row");
});

test("a judge's failure is charged to neither the model's endpoint nor the webserver", async () => {
  const judged = task("explain", { server: true, eval: { ground: "ok", scoreNoHarness: () => { throw new Error("judge openai:gpt-4o-mini: openai:gpt-4o-mini: fetch failed — is https://api.openai.com/v1/chat/completions reachable?"); } } });
  let checks = 0;
  const check = async () => { checks++; return { ok: false, note: "down" }; };
  const r = await runMatrix({ tasks: [judged], modes: ["noHarness"], clients: [makeClient("local:m", () => true)], count: 5, checkClient: check, checkServer: check, breaker: noWait });
  assert.equal(r.rows.length, 5, "the model answered every time: nothing is skipped");
  assert.ok(r.rows.every((x) => x.errorKind === "transport" && x.errorSource === "judge"));
  assert.equal(checks, 0);
  assert.equal(r.partial, false);
});

test("errors that are not transport never trip the stop, an answer in between resets the count, and no check means no stop", async () => {
  const timeouts = { name: "local:slow", model: "slow", async chat() { throw new Error("request timed out"); } };
  let checks = 0;
  const check = async () => { checks++; return { ok: false, note: "down" }; };
  const slow = await runMatrix({ tasks: [task("a")], modes: ["noHarness"], clients: [timeouts], count: 6, checkClient: check, breaker: noWait });
  assert.equal(slow.rows.length, 6, "a model that thinks too long is not an outage");
  assert.equal(checks, 0);
  // Two failures, an answer, two failures, an answer …: never three in a row.
  const blips = makeClient("local:blips", (n) => n % 3 === 0);
  const b = await runMatrix({ tasks: [task("a")], modes: ["noHarness"], clients: [blips], count: 9, checkClient: check, breaker: noWait });
  assert.equal(b.rows.length, 9);
  assert.equal(checks, 0);
  // Without a check handed in (the browser, a test) the matrix behaves as it always did.
  const plain = await runMatrix({ tasks: [task("a")], modes: ["noHarness"], clients: [makeClient("local:gone", () => false)], count: 5 });
  assert.equal(plain.rows.length, 5);
  assert.equal(plain.partial, false);
});

test("the webserver going down skips the tasks that run against it and leaves the others alone", async () => {
  let serverUp = true;
  const client = makeClient("local:m", () => true);
  const backed = task("backed", { server: true, setup: async () => { if (!serverUp) throw new TypeError("fetch failed"); return {}; } });
  const pure = task("pure");
  const r = await runMatrix({
    tasks: [backed, pure], modes: ["noHarness"], clients: [client], count: 6,
    checkServer: async () => ({ ok: false, note: "nothing answers at http://localhost:3000" }),
    breaker: noWait,
    onEvent: (e) => { if (e.type === "trial" && e.completed === 2) serverUp = false; }, // after trial 1 of both
  });
  const by = (name) => r.rows.filter((x) => x.task === name);
  assert.equal(by("pure").length, 6, "a task that needs no server runs to the end");
  assert.ok(by("pure").every((x) => x.correct));
  assert.equal(by("backed").filter((x) => x.errorKind === "transport").length, 3);
  assert.equal(by("backed").length, 4, "one good trial, three that met the outage, two never started");
  assert.deepEqual(r.down.map((d) => d.key), ["the webserver"]);
  assert.match(describeSkipped(r.skipped.filter((s) => s.why === "endpoint down"))[0], /backed\/noHarness for local:m: 2 trials not run — the webserver stopped answering/);
});

test("a check tripped by the last trials is let go: the run ends without waiting and is not partial", async () => {
  const dead = makeClient("local:gone", () => false);
  const t0 = performance.now();
  const r = await runMatrix({ tasks: [task("a")], modes: ["noHarness"], clients: [dead], count: 3, checkClient: async () => ({ ok: false, note: "down" }), breaker: { waitsMs: [60_000] } });
  assert.ok(performance.now() - t0 < 2000, "no minute-long wait with nothing left to run");
  assert.equal(r.rows.length, 3);
  assert.equal(r.partial, false, "nothing was skipped");
  assert.deepEqual(ENDPOINT_WAITS_MS, [30_000, 120_000, 300_000]);
});

test("pingClient: not listed is a no without a request; listed or unlistable is judged by the answer; a hung server is a no", async () => {
  let asked = 0;
  const client = { name: "local:m", model: "m", async chat(_m, _t, { signal } = {}) { asked++; if (this.hang) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))); return { text: "OK" }; } };
  const missing = await pingClient(client, { listModels: async () => ["other", "another"] });
  assert.equal(missing.ok, false);
  assert.match(missing.note, /does not list "m" \(it lists other, another\)/);
  assert.equal(asked, 0);
  assert.equal((await pingClient(client, { listModels: async () => ["m"] })).ok, true);
  assert.equal((await pingClient(client, { listModels: async () => null })).ok, true, "a route that lists nothing is judged by whether it answers");
  assert.match((await pingClient(client, {})).note, /answered in/);
  const dead = { name: "local:m", model: "m", async chat() { throw new Error("local:m: fetch failed — is http://x reachable?"); } };
  assert.deepEqual(await pingClient(dead, { listModels: async () => null }), { ok: false, note: "local:m: fetch failed — is http://x reachable?" });
  client.hang = true;
  const hung = await pingClient(client, { timeoutMs: 30 });
  assert.equal(hung.ok, false);
  assert.match(hung.note, /no answer within/);
  const thinking = { name: "local:t", model: "t", async chat() { return { text: "", reasoningChars: 412 } } };
  assert.equal((await pingClient(thinking, {})).ok, true, "a thinking model that spent its answer on reasoning still answered");
});

test("preflight asks each endpoint once and the webserver only when a selected task needs it", async () => {
  const asked = [];
  const checkClient = async (c) => { asked.push(c.baseName ?? c.name); return { ok: !/gone/.test(c.name), note: /gone/.test(c.name) ? "the route does not list it" : "answered in 0.2 s" }; };
  let serverAsked = 0;
  const server = async () => { serverAsked++; return { ok: false, note: "nothing answers at http://localhost:3000" }; };
  const clients = [{ name: "local:m" }, { name: "local:m@abstain", baseName: "local:m" }, { name: "claude-code:haiku", structuredOnly: true }];
  const pure = await preflight({ clients, tasks: [task("pure")] }, { checkClient, server });
  assert.equal(pure.ok, true);
  assert.deepEqual(asked, ["local:m"], "a variant is its base client's endpoint, and an arm is not an endpoint");
  assert.equal(serverAsked, 0, "no selected task runs against the webserver");
  const backed = await preflight({ clients: [{ name: "local:gone" }], tasks: [task("restock3", { server: true }), task("pure")] }, { checkClient, server });
  assert.equal(backed.ok, false);
  assert.deepEqual(backed.problems, ["local:gone: the route does not list it", "the webserver: nothing answers at http://localhost:3000 — needed by restock3"]);
  // The webserver check itself, against nothing and against a stub.
  assert.equal((await checkServer({ base: "http://127.0.0.1:9", timeoutMs: 500 })).ok, false);
  assert.equal((await checkServer({ fetchImpl: async () => ({ ok: true }) })).ok, true);
  assert.match((await checkServer({ fetchImpl: async () => ({ ok: false, status: 503 }) })).note, /HTTP 503/);
  // checkClientWith pings the base client plainly, never the treatment's wrapper; an arm is not pinged.
  const pinged = [];
  const check = checkClientWith({ ping: async (c) => { pinged.push(c.name); return { ok: true, note: "" }; }, resolve: (name) => [{ name, model: name.split(":")[1] }] });
  await check({ name: "local:m@perturb:typos", baseName: "local:m" });
  assert.deepEqual(pinged, ["local:m"]);
  // A local endpoint may have to load the model before it answers: it gets three minutes, a hosted route one.
  const given = [];
  const timed = checkClientWith({ ping: async (c, o) => { given.push([c.name, o.timeoutMs]); return { ok: true, note: "" }; }, resolve: (name) => [{ name }] });
  await timed({ name: "local:qwen3.8:27b-mlx" });
  await timed({ name: "openai:gpt-4o-mini" });
  assert.deepEqual(given, [["local:qwen3.8:27b-mlx", 180_000], ["openai:gpt-4o-mini", 60_000]]);
  assert.match((await check({ name: "codex:x", structuredOnly: true })).note, /not pinged/);
});

test("every task whose module talks to the webserver says so, and no other does", () => {
  // `server: true` is what the preflight and the dead-server stop read; a module that imports the
  // webserver's address or the scenario helpers runs against it.
  const dir = new URL("../src/tasks/", import.meta.url);
  const backedModules = readdirSync(dir).filter((f) => f.endsWith(".js") && !["util.js", "scenario.js", "registry.js", "gen.js"].includes(f))
    .filter((f) => /from "\.\/scenario\.js"|import \{[^}]*\bBASE\b[^}]*\} from "\.\/util\.js"/.test(readFileSync(new URL(f, dir), "utf8")))
    .map((f) => f.replace(/\.js$/, ""));
  const moduleOf = (t) => (t.source === "public" ? "public" : t.family === "needlehop" ? "needle" : t.family ?? t.name);
  for (const t of tasks) assert.equal(!!t.server, backedModules.includes(moduleOf(t)), `${t.name} (module ${moduleOf(t)}.js)`);
  assert.ok(tasks.filter((t) => t.server).length >= 30);
});
