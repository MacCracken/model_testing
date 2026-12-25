// The control plane over HTTP: createBenchServer on an ephemeral port, RESULTS_DIR in a temp
// directory, and a fake OpenAI-compatible endpoint (also on an ephemeral port) standing in for a
// model. No hosted route, no daemon and no webserver is asked anything: the launches run `reason`,
// which has no tools and no server behind it, and nothing here calls /api/meta (it probes both).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, existsSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { spawn, spawnSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "web-server-"));
process.env.RESULTS_DIR = dir;
process.env.BENCH_JUDGE = "";
process.env.BENCH_TIMEOUT_MS = "300000"; // whatever .env says: the stale-file guard is twice this, ten minutes

// ---- a model that is not one -----------------------------------------------------------------
// Lists one model and answers "OK". `gate.hold()` makes every trial request wait (the preflight's
// ping still goes through), so a run can be caught in flight; `gate.release()` lets them go.
const PING = "Reply with exactly: OK";
const gate = {
  held: false, waiting: 0, wake: [],
  hold() { this.held = true; },
  release() { this.held = false; for (const w of this.wake.splice(0)) w(); },
  pass() { return this.held ? new Promise((r) => { this.waiting++; this.wake.push(() => { this.waiting--; r(); }); }) : null; },
};
function fakeEndpoint() {
  const srv = createServer(async (req, res) => {
    if (req.url.endsWith("/models")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "m1" }] })); }
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    if (!body.includes(PING)) await gate.pass();
    if (res.destroyed) return undefined;
    if (!json.stream) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })); }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n`);
    return res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}
const model = await fakeEndpoint();
const closed = await fakeEndpoint();
const deadPort = closed.address().port;
await new Promise((r) => closed.close(r)); // a port nothing answers on
// Belt and braces: should anything here ever ask for the webserver or the daemon, it asks nobody.
process.env.SUT_PORT = String(deadPort);
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${deadPort}/v1`;
// A trial of the fake model is 3 + 1 tokens: a dollar.
process.env.PRICES_FILE = join(dir, "prices.json");
writeFileSync(process.env.PRICES_FILE, JSON.stringify({ "fakeep:*": { input: 1, output: 1, per: 4, currency: "USD", asOf: "2026-01-01" } }));

const { registerLocalEndpoints } = await import("../src/providers/index.js");
registerLocalEndpoints({ fakeep: `http://127.0.0.1:${model.address().port}/v1/chat/completions`, deadep: `http://127.0.0.1:${deadPort}/v1/chat/completions` });

const { createBenchServer, validateLaunch, replayLaunch, withParentDefaults, refusal, ownHosts, pageUrl, otherUrls, bindWarning, listRunHeaders, settleOrphans, stopRuns } = await import("../src/web/server.js");
const { indexRuns, rawQuery, closeStore, settleStaleRuns } = await import("../src/store.js");
const { holesOf, gaugeCommandOf } = await import("../src/holes.js");
const { replayArgs } = await import("../src/bench.js");
const { MODEL_TOOLS } = await import("../src/providers/index.js");

const server = createBenchServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

after(() => {
  gate.release();
  for (const s of [server, model]) { s.close(); s.closeAllConnections?.(); }
  closeStore();
  rmSync(dir, { recursive: true, force: true });
});

// A request with every header under the test's control (fetch will not send a foreign Host).
function call(method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { ...(body !== null ? { "Content-Length": Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let text = ""; res.on("data", (d) => (text += d));
      res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text }); });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
const get = (path, headers = {}) => call("GET", path, { headers });
const post = (path, obj, headers = { "Content-Type": "application/json" }) => call("POST", path, { headers, body: JSON.stringify(obj) });
// The first events of a run's stream, up to the one `until` accepts.
function events(id, until) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const req = request({ host: "127.0.0.1", port, path: `/api/runs/${id}/events` }, (res) => {
      let buf = "";
      res.on("data", (d) => {
        buf += d;
        for (let cut = buf.indexOf("\n\n"); cut !== -1; cut = buf.indexOf("\n\n")) {
          const block = buf.slice(0, cut); buf = buf.slice(cut + 2);
          if (!block.startsWith("data: ")) continue;
          seen.push(JSON.parse(block.slice(6)));
          if (until(seen.at(-1))) { req.destroy(); return resolve(seen); }
        }
      });
      res.on("end", () => resolve(seen));
    });
    req.on("error", (err) => (seen.length ? resolve(seen) : reject(err)));
    req.end();
  });
}

const runsPath = join(dir, "runs");
const fileOf = (id) => join(runsPath, `${id}.json`);
const onDisk = (id) => JSON.parse(readFileSync(fileOf(id), "utf8"));
const runFiles = () => (existsSync(runsPath) ? readdirSync(runsPath).filter((f) => f.endsWith(".json")) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, cond, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await cond()) return; await sleep(20); }
  assert.fail(`timed out waiting for ${what}`);
}
const finished = async (id) => { await until(`${id} to finish`, () => onDisk(id).status !== "running"); return onDisk(id); };
const launch = { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 1 };

const row = (over = {}) => ({ task: "reason", mode: "noHarness", client: "fakeep:m1", model: "m1", index: 1, correct: true, reason: "ok", error: null, latencyMs: 5, toolCalls: [], toolResults: [], ...over });
// A run file as a server would have left it; `age` (ms) backdates its last write.
function saved(id, over = {}, { age = 0 } = {}) {
  const run = { id, createdAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", status: "done", source: "web", parent: null,
    config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 4, parallel: 1, instanceSeed: 7, modelParams: {} }, warnings: [], progress: { completed: 1, total: 4 }, summary: null, rows: [row()], ...over };
  writeFileSync(fileOf(id), JSON.stringify(run));
  if (age) { const t = new Date(Date.now() - age); utimesSync(fileOf(id), t, t); }
  return run;
}
const HOUR = 3600_000;

// ---- who may ask -----------------------------------------------------------------------------

test("a request addressed to another name is refused, whatever it asks for", async () => {
  const foreign = await get("/api/runs", { Host: "evil.example.com" });
  assert.equal(foreign.status, 403);
  assert.match(foreign.json.error, /answers only requests addressed to it/);
  assert.equal((await get("/api/runs", { Host: `rebound.evil.example:${port}` })).status, 403, "a rebound name on the right port is still another name");
  assert.equal((await get("/index.html", { Host: "evil.example.com" })).status, 403, "the page itself too");
  // The server's own names, on any port: behind a forwarded port the page is at localhost:8080.
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, "localhost:8080", `[::1]:${port}`, "LOCALHOST"]) assert.equal((await get("/api/runs", { Host: host })).status, 200, host);
});

test("a request that changes something must come from this server's own page, as JSON", async () => {
  const before = runFiles().length;
  const json = { "Content-Type": "application/json" };
  // What a page on another site can send without asking: a "simple" POST, its body typed as text.
  assert.equal((await post("/api/runs", launch, { "Content-Type": "text/plain", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("/api/runs", launch, { ...json, Origin: "https://evil.example" })).status, 403, "another origin");
  assert.equal((await post("/api/runs", launch, { ...json, Origin: `http://127.0.0.1:${port + 1}` })).status, 403, "the same machine on another port is another origin");
  assert.equal((await post("/api/runs", launch, { ...json, Origin: "null" })).status, 403, "a sandboxed frame");
  assert.equal((await post("/api/runs", launch, { ...json, "Sec-Fetch-Site": "same-site" })).status, 403, "localhost on another port is same-site, not same-origin");
  assert.equal((await post("/api/runs", launch, { ...json, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await call("DELETE", "/api/runs/20260101T000000-none", { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("POST", "/api/runs/20260101T000000-none/cancel", { headers: { Origin: "https://evil.example" } })).status, 403, "a bodiless cross-site POST");
  // A body that is not declared JSON is not read, from anywhere.
  const typed = await post("/api/runs", launch, { "Content-Type": "text/plain" });
  assert.equal(typed.status, 415);
  assert.match(typed.json.error, /application\/json/);
  assert.equal((await post("/api/runs", launch, {})).status, 415, "no Content-Type at all");
  assert.equal(runFiles().length, before, "none of them started a run");

  // The page's own requests go through: same origin, JSON — here to an answer about the launch itself.
  const own = { ...json, Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" };
  const unknown = await post("/api/runs", { ...launch, tasks: ["no-such-task"] }, own);
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /unknown task: no-such-task/);
  assert.equal((await post("/api/runs", { ...launch, tasks: ["no-such-task"] }, { "Content-Type": "application/json; charset=utf-8" })).status, 400, "a charset on the type is still JSON; no Origin is a script, not a page");
  // A DELETE carries no body and needs no type.
  assert.equal((await call("DELETE", "/api/runs/20260101T000000-none", { headers: { Origin: `http://127.0.0.1:${port}` } })).status, 404);
  assert.equal((await post("/api/runs", [1, 2])).status, 400, "a body that is not an object is a bad launch, not a crash");
});

test("refusal, ownHosts and bindWarning: the rule itself", () => {
  const own = ownHosts("127.0.0.1");
  assert.deepEqual([...own].sort(), ["127.0.0.1", "[::1]", "localhost"]);
  const req = (method, headers) => ({ method, headers });
  assert.equal(refusal(req("GET", { host: "localhost:4000" }), own), null);
  assert.equal(refusal(req("GET", {}), own).status, 403, "no Host header");
  assert.equal(refusal(req("GET", { host: "127.0.0.1:4000@evil.example" }), own).status, 403, "the name is what follows the @");
  assert.equal(refusal(req("POST", { host: "localhost:4000", origin: "http://localhost:4000", "content-type": "application/json", "content-length": "2" }), own), null);
  assert.equal(refusal(req("POST", { host: "localhost:8080", origin: "http://localhost:8080", "sec-fetch-site": "same-origin" }), own), null, "a forwarded port: the origin is compared with the Host it was sent to");
  assert.equal(refusal(req("POST", { host: "localhost:4000", "transfer-encoding": "chunked", "content-type": "application/x-www-form-urlencoded" }), own).status, 415);
  assert.equal(refusal(req("POST", { host: "localhost:4000", "sec-fetch-site": "none" }), own), null, "typed into the address bar or sent by a tool");
  // Started with --host: that name is the server's too. Bound to every interface: each of the machine's addresses.
  assert.ok(ownHosts("192.168.1.20").has("192.168.1.20"));
  assert.ok(ownHosts("::1").has("[::1]"));
  assert.equal(refusal(req("GET", { host: "192.168.1.20:4000" }), ownHosts("192.168.1.20")), null);
  assert.equal(refusal(req("GET", { host: "192.168.1.21:4000" }), ownHosts("192.168.1.20")).status, 403);
  const every = ownHosts("0.0.0.0");
  assert.ok(every.has("localhost") && every.size > 3, "loopback, the machine's name and its addresses");
  assert.equal(refusal(req("GET", { host: "evil.example" }), every).status, 403, "still not any name");

  assert.equal(bindWarning("127.0.0.1"), null);
  assert.equal(bindWarning("localhost"), null);
  assert.equal(bindWarning("::1"), null);
  assert.match(bindWarning("0.0.0.0"), /^warning: bound to 0\.0\.0\.0 — there is no login/);
  assert.match(bindWarning("192.168.1.20"), /anyone who can reach this address can start runs/);
});

// `serve --host 0.0.0.0` printed — and `--open` opened — http://0.0.0.0:<port>, a name the Host
// check did not have: the tab showed the 403, whose text promised "the --host it was started with".
test("bound to every interface, the server answers to the wildcard it was given, and the address it shows is loopback", async () => {
  const req = (method, headers) => ({ method, headers });
  for (const [host, header, shown] of [["0.0.0.0", "0.0.0.0:4000", "http://127.0.0.1:4000"], ["::", "[::]:4000", "http://[::1]:4000"]]) {
    const own = ownHosts(host);
    assert.equal(refusal(req("GET", { host: header }), own), null, `${host}: the --host it was started with`);
    assert.equal(pageUrl(host, 4000), shown, "a wildcard is an address to listen on, not one to visit");
    assert.equal(refusal(req("GET", { host: new URL(shown).host }), own), null, "what serve prints and --open opens is a name the server takes");
    assert.equal(refusal(req("GET", { host: "evil.example" }), own).status, 403, "still not any name");
    assert.equal(refusal(req("GET", { host: "rebound.evil.example:4000" }), own).unaddressed, true);
    // A write from another origin is refused there as anywhere: the origin is compared with the Host it was sent to.
    assert.equal(refusal(req("POST", { host: header, origin: "http://evil.example", "content-type": "application/json", "content-length": "2" }), own).status, 403);
    assert.equal(refusal(req("POST", { host: header, origin: `http://${header}`, "content-type": "application/json", "content-length": "2" }), own), null);
    // The other addresses it answers at are named beside it: none of them loopback, the wildcard or a link-local one.
    const others = otherUrls(host, 4000);
    for (const url of others) {
      assert.match(url, /^http:\/\/[^/]+:4000$/);
      assert.equal(refusal(req("GET", { host: new URL(url).host }), own), null, url);
      assert.doesNotMatch(url, /127\.0\.0\.1|localhost|\[::1?\]|0\.0\.0\.0|\[fe80:/i);
    }
  }
  // A single address is shown as it is, an IPv6 one as a URL spells it, and has no others.
  assert.equal(pageUrl("127.0.0.1", 4000), "http://127.0.0.1:4000");
  assert.equal(pageUrl("localhost", 8080), "http://localhost:8080");
  assert.equal(pageUrl("::1", 4000), "http://[::1]:4000");
  assert.equal(pageUrl("192.168.1.20", 4000), "http://192.168.1.20:4000");
  assert.deepEqual(otherUrls("127.0.0.1", 4000), []);
  assert.ok(!ownHosts("127.0.0.1").has("0.0.0.0"), "a server bound to loopback does not answer to the wildcard");

  // Over HTTP: a server made for --host 0.0.0.0 (listening on loopback here, so the test opens nothing to the network).
  const every = createBenchServer({ host: "0.0.0.0" });
  await new Promise((r) => every.listen(0, "127.0.0.1", r));
  try {
    const at = every.address().port;
    const ask = (host) => new Promise((resolve, reject) => { const q = request({ host: "127.0.0.1", port: at, path: "/", headers: { Host: host } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); q.on("error", reject); q.end(); });
    assert.equal(await ask(`0.0.0.0:${at}`), 200, "the page, not a 403 in JSON");
    assert.equal(await ask(new URL(pageUrl("0.0.0.0", at)).host), 200);
    assert.equal(await ask("evil.example"), 403);
  } finally { every.close(); every.closeAllConnections?.(); }
});

// ---- what the page loads -----------------------------------------------------------------------

test("every module the page imports from /lib/ is served, with everything it imports in turn, and none needs Node", async () => {
  const publicDir = new URL("../src/web/public/", import.meta.url);
  const importsOf = (text) => [...text.matchAll(/^\s*import\s[^;]*?from\s*"([^"]+)";/gm), ...text.matchAll(/^\s*import\s*"([^"]+)";/gm)].map((m) => m[1]);
  const queue = [];
  for (const f of readdirSync(publicDir).filter((name) => name.endsWith(".js"))) {
    for (const spec of importsOf(readFileSync(new URL(f, publicDir), "utf8"))) if (spec.startsWith("/lib/")) queue.push([spec, f]);
  }
  assert.ok(queue.some(([spec]) => spec === "/lib/runner.js"), "the page summarizes with the runner's own code");
  const seen = new Set();
  while (queue.length) {
    const [path, from] = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    const got = await get(path);
    assert.equal(got.status, 200, `${path} (imported by ${from}) is not served: one missing module and the page stays blank`);
    for (const spec of importsOf(got.text)) {
      assert.ok(!spec.startsWith("node:"), `${path} imports ${spec}, which a browser cannot load`);
      if (spec.startsWith(".")) queue.push([new URL(spec, `http://x${path}`).pathname, path]);
    }
  }
  assert.equal((await get("/lib/store.js")).status, 404, "nothing else under src/ is handed out");
  assert.equal((await get("/lib/../env.js")).status, 404);
});

// ---- the launch body -------------------------------------------------------------------------

test("validateLaunch floors the trials per cell like the parallelism beside it", () => {
  const count = (v) => validateLaunch({ ...launch, count: v }).count;
  assert.equal(count(2.5), 2, "2.5 used to plan 2.5 trials and run 3");
  assert.equal(count("3"), 3);
  assert.equal(count(0), 1);
  assert.equal(count("abc"), 1);
  assert.equal(count(undefined), 1);
  assert.equal(count(0.4), 1);
  assert.equal(count(99), 20);
  assert.equal(count(20.9), 20);
});

const fill = {
  id: "20260101T000200-fill", parent: { id: "20260101T000000-root", kind: "fill" },
  config: { tasks: ["reason"], modes: ["noHarness", "harness"], clients: ["fakeep:m1"], count: 4, parallel: 1, instanceSeed: 7, modelParams: { temperature: 0, effort: "high", think: false, max_tokens: 512 }, only: ["reason|noHarness|fakeep:m1|3"] },
};

test("a replay keeps every model knob of its parent, the body's own over them", () => {
  const same = replayLaunch({ replayOf: fill.id }, fill);
  assert.deepEqual(same.modelParams, { temperature: 0, effort: "high", think: false, max_tokens: 512 }, "effort and the --model-param keys used to be dropped");
  assert.deepEqual(replayLaunch({ replayOf: fill.id, temperature: 0.7, seed: 11 }, fill).modelParams, { temperature: 0.7, effort: "high", think: false, max_tokens: 512, seed: 11 });
  // The launch body itself still takes temperature and seed and nothing else.
  assert.deepEqual(validateLaunch({ ...launch, temperature: 0, effort: "high", modelParams: { think: false } }).modelParams, { temperature: 0 });
  assert.deepEqual(replayLaunch({ replayOf: "p" }, { id: "p", config: { ...fill.config, modelParams: undefined, only: undefined } }).modelParams, {});
  // What withParentDefaults carried, it still carries.
  assert.equal(withParentDefaults({ replayOf: fill.id }, fill).temperature, 0);
  assert.equal(same.count, 4);
  assert.equal(same.instanceSeed, 7);
});

test("a replay of a fill is the fill's trials, while the body names no other matrix", () => {
  assert.deepEqual(replayLaunch({ replayOf: fill.id }, fill).only, ["reason|noHarness|fakeep:m1|3"]);
  assert.deepEqual(replayLaunch({ replayOf: fill.id, parallel: 4, temperature: 0.2, judge: "", clients: "" }, fill).only, ["reason|noHarness|fakeep:m1|3"], "a knob, or a field left empty, changes no trial");
  assert.equal(replayLaunch({ replayOf: fill.id, clients: ["deadep:m1"] }, fill).only, null, "the keys name the parent's clients");
  for (const over of [{ tasks: ["reason"] }, { modes: ["noHarness"] }, { count: 2 }]) assert.equal(replayLaunch({ replayOf: fill.id, ...over }, fill).only, null, `${Object.keys(over)[0]} given`);
  // One rule on both surfaces: what `bench --replay <fill>` plans, the page's replay plans.
  assert.deepEqual(replayArgs(fill, {}).only, replayLaunch({ replayOf: fill.id }, fill).only);
  assert.deepEqual(replayArgs(fill, {}).replayParams, replayLaunch({ replayOf: fill.id }, fill).modelParams);
  assert.equal(replayArgs(fill, { count: 2 }).only, undefined);
  assert.equal(replayLaunch({ replayOf: "p" }, { id: "p", config: { ...fill.config, only: undefined } }).only, null, "a full run has no list");
});

// ---- launching -------------------------------------------------------------------------------

test("a run records the time limit its models ran under, and a replay from the page takes its parent's where the environment sets none", async () => {
  const first = await post("/api/runs", launch);
  assert.equal(first.status, 201);
  assert.deepEqual((await finished(first.json.run.id)).config.limits, { "fakeep:m1": 300_000 });
  const parent = saved("20260101T000300-long", { config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 1, parallel: 1, instanceSeed: 7, modelParams: {}, limits: { "fakeep:m1": 900_000 } } });
  const replayed = async () => { const r = await post("/api/runs", { replayOf: parent.id }); assert.equal(r.status, 201, r.text); return (await finished(r.json.run.id)).config.limits; };
  assert.deepEqual(await replayed(), { "fakeep:m1": 300_000 }, "BENCH_TIMEOUT_MS is set here, and it comes first");
  const env = process.env.BENCH_TIMEOUT_MS;
  delete process.env.BENCH_TIMEOUT_MS;
  try { assert.deepEqual(await replayed(), { "fakeep:m1": 900_000 }); } finally { process.env.BENCH_TIMEOUT_MS = env; }
});

// The page had no field for either, so a run started there could not be capped, and a replay of one
// that had been capped on the command line started without a cap and without a word (2026-12-24).
test("a launch takes a time limit and a cost cap by the rules of --timeout and --max-cost, each refused by its field's name", async () => {
  const limits = (body) => { const l = validateLaunch({ ...launch, ...body }); return [l.timeoutSec, l.maxCost]; };
  assert.deepEqual(limits({}), [null, null]);
  assert.deepEqual(limits({ timeoutSec: "", maxCost: null }), [null, null], "a field left empty");
  assert.deepEqual(limits({ timeoutSec: 900, maxCost: 2.5 }), [900, 2.5]);
  assert.deepEqual(limits({ timeoutSec: "900", maxCost: " 2.5 " }), [900, 2.5], "as they were typed");
  for (const [body, why] of [
    [{ maxCost: "$5" }, /^cost cap takes a number above 0, got "\$5"$/],
    [{ maxCost: 0 }, /^cost cap takes a number above 0, got "0"$/],
    [{ maxCost: "  " }, /^cost cap takes a number above 0/],
    [{ maxCost: true }, /^cost cap takes a number, got true$/],
    [{ maxCost: [5] }, /^cost cap takes a number, got \[5\]$/],
    [{ timeoutSec: "5m" }, /^time limit \(s\) takes a number above 0, at most 86400, got "5m"$/],
    [{ timeoutSec: 2_700_000 }, /^time limit \(s\) takes a number above 0, at most 86400/],
  ]) assert.throws(() => validateLaunch({ ...launch, ...body }), { message: why }, JSON.stringify(body));

  // The cap that could not hold is refused with the model's name, before anything is asked or written.
  const before = runFiles();
  const r = await post("/api/runs", { ...launch, clients: ["fakeep:m1", "deadep:m1"], maxCost: 5 });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /^the cost cap cannot hold for deadep:m1: no price in .*prices\.json — add an entry, or run without the cap$/);
  assert.deepEqual(runFiles(), before);
});

test("a run started from the page stops at its cost cap as one of the command line does: \"budget\", the same words, and the line that runs the rest under the same limits", async () => {
  const r = await post("/api/runs", { ...launch, count: 5, maxCost: "2", timeoutSec: "900" });
  assert.equal(r.status, 201, r.text);
  const stream = await events(r.json.run.id, (e) => e.type === "done");
  const run = await finished(r.json.run.id);
  assert.deepEqual([run.status, run.rows.length, run.progress], ["budget", 2, { completed: 2, total: 5 }]);
  assert.deepEqual([run.config.maxCost, run.config.timeoutSec, run.config.limits, run.spent], [2, 900, { "fakeep:m1": 900_000 }, { amount: 2, currency: "USD", unseen: 0 }]);
  const fill = `node src/bench.js --replay ${run.id} --holes --timeout 900 --max-cost 2`;
  assert.deepEqual(run.warnings, [`cost cap reached ($2.00 of $2.00 spent): 2 of 5 trials completed — run the rest with: ${fill}`]);
  // The page is told as it goes and at the end, not only when the run is opened again.
  assert.deepEqual([stream.at(-1).run.status, stream.at(-1).run.limitLines.at(-1), stream.at(-1).run.costCap], ["budget", "cost cap: $2.00 of $2.00 spent", "$2.00"]);
  for (const e of stream.filter((x) => x.type === "trial")) assert.match(e.limitLines.at(-1), /^cost cap: \$\d\.00 of \$2\.00 spent$/);

  const plain = await finished((await post("/api/runs", { ...launch, count: 3 })).json.run.id);
  assert.deepEqual([plain.status, plain.config.maxCost, plain.config.timeoutSec, plain.spent], ["done", null, undefined, undefined], "a run given neither has neither");
});

test("a replay of a capped run keeps its cap or takes a lower one, and never starts without one or with a higher", async () => {
  const parent = saved("20260101T000350-capd", { status: "budget", spent: { amount: 2, currency: "USD", unseen: 0 }, config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 4, parallel: 1, instanceSeed: 7, modelParams: {}, maxCost: 2 } });
  const cap = (body) => replayLaunch({ replayOf: parent.id, ...body }, parent).maxCost;
  assert.deepEqual([cap({}), cap({ maxCost: "" }), cap({ maxCost: 2 }), cap({ maxCost: "0.5" }), cap({ clients: ["fakeep:m1"], count: 1 })], [2, 2, 2, 0.5, 2]);
  assert.equal(replayLaunch({ replayOf: "p", maxCost: 9 }, { id: "p", config: { ...parent.config, maxCost: null } }).maxCost, 9, "a run that had none sets no bound");
  assert.throws(() => cap({ maxCost: 3 }), /cost cap: 3 is more than the 2 that 20260101T000350-capd ran under .* node src\/cli\.js replay 20260101T000350-capd --max-cost <amount>$/);

  const r = await post("/api/runs", { replayOf: parent.id });
  assert.equal(r.status, 201, r.text);
  const run = await finished(r.json.run.id);
  assert.deepEqual([run.status, run.rows.length, run.config.maxCost], ["budget", 2, 2], "one click, nothing said of a cap: the parent's");
  assert.equal((await post("/api/runs", { replayOf: parent.id, maxCost: 3 })).status, 400);
  assert.equal((await get(`/api/runs/${parent.id}`)).json.run.costCap, "$2.00", "what the page puts in front of the person");
});

test("a bare local provider posted to the server is what its own server lists now; one that cannot be read is a 503 by name, and a warning beside one that can", async () => {
  const names = async (clients) => { const r = await post("/api/runs", { ...launch, clients }); assert.equal(r.status, 201, r.text); const run = await finished(r.json.run.id); return [run.config.clients, run.config.requestedClients, run.warnings]; };
  assert.deepEqual(await names(["fakeep"]), [["fakeep:m1"], ["fakeep"], []]);
  assert.deepEqual(await names([{ provider: "fakeep" }]), [["fakeep:m1"], ["fakeep"], []], "the same as an object");
  const [clients, , warnings] = await names(["fakeep@abstain", "deadep"]);
  assert.deepEqual(clients, ["fakeep:m1@abstain"]);
  assert.match(warnings.join("\n"), /^skipped — deadep: its model list could not be read from http:\/\/127\.0\.0\.1:\d+\/v1\/models/);
  const before = runFiles();
  const dead = await post("/api/runs", { ...launch, clients: ["local"] }); // the registry's own list for it used to be run
  assert.equal(dead.status, 503);
  assert.match(dead.json.error, /^not started — local: its model list could not be read from /);
  assert.equal(dead.json.problems.length, 1);
  assert.deepEqual(runFiles(), before);
});

test("a launch that would send a model tools its route refuses is a 400 that names the setting, and nothing is asked", async () => {
  assert.equal(MODEL_TOOLS["gpt-6-luna"], "effort none");
  const before = runFiles();
  const real = globalThis.fetch, asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); throw new Error("nobody is to be asked"); };
  process.env.OPENAI_API_KEY = "sk-test";
  try {
    const r = await post("/api/runs", { ...launch, tasks: ["health"], modes: ["noHarness", "harness"], clients: ["openai:gpt-6-luna"] });
    assert.equal(r.status, 400, "nothing is down: the launch is wrong");
    assert.match(r.json.error, /^not started — openai:gpt-6-luna: this route takes gpt-6-luna's function tools only with reasoning off, and this run sends it some in harness \(health\) with no effort given: .* — set effort to none under Settings$/);
  } finally { delete process.env.OPENAI_API_KEY; globalThis.fetch = real; }
  assert.deepEqual([asked, runFiles()], [[], before]);
});

test("a launch the preflight refuses answers 503 with the reasons and writes no run file", async () => {
  const before = runFiles();
  const r = await post("/api/runs", { ...launch, clients: ["deadep:m1"] });
  assert.equal(r.status, 503);
  assert.match(r.json.error, /^not started — deadep:m1: /);
  assert.equal(r.json.problems.length, 1);
  assert.match(r.json.problems[0], /^deadep:m1: .*reachable/);
  assert.equal(r.json.run, undefined);
  await sleep(50);
  assert.deepEqual(runFiles(), before, "no ghost run in the history");
  indexRuns();
  assert.equal(rawQuery("select count(*) as n from runs where status = 'error'")[0].n, 0, "and none in the index");
});

test("the preflight is asked before anything is created, with the run's clients and tasks", async () => {
  let asked = null;
  const refusing = createBenchServer({ preflight: async (what, how) => { asked = { clients: what.clients.map((c) => c.name), tasks: what.tasks.map((t) => t.name), files: runFiles().length, checks: typeof how.checkClient }; return { ok: false, checked: [], problems: ["the webserver: nothing answers", "fakeep:m1: came back empty"] }; } });
  await new Promise((r) => refusing.listen(0, "127.0.0.1", r));
  try {
    const before = runFiles().length;
    const res = await fetch(`http://127.0.0.1:${refusing.address().port}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(launch) });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "not started — the webserver: nothing answers; fakeep:m1: came back empty", problems: ["the webserver: nothing answers", "fakeep:m1: came back empty"] });
    assert.deepEqual(asked, { clients: ["fakeep:m1"], tasks: ["reason"], files: before, checks: "function" });
    assert.equal(runFiles().length, before);
  } finally { refusing.close(); refusing.closeAllConnections?.(); }
});

test("a launch whose asker left while the preflight was waiting starts nothing", async () => {
  let asked = false, answer;
  const waiting = new Promise((r) => (answer = r));
  const slow = createBenchServer({ preflight: async () => { asked = true; await waiting; return { ok: true, checked: [], problems: [] }; } });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  try {
    const before = runFiles().length;
    const gone = new AbortController();
    const sent = fetch(`http://127.0.0.1:${slow.address().port}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(launch), signal: gone.signal }).catch((err) => err.name);
    await until("the preflight to be asked", () => asked);
    gone.abort(); // the tab is closed while a local model loads
    assert.equal(await sent, "AbortError");
    let open = 1;
    await until("the server to see the connection close", async () => { open = await new Promise((r) => slow.getConnections((_e, n) => r(n))); return open === 0; });
    answer();
    await sleep(60);
    assert.equal(runFiles().length, before, "nobody would have seen it start");
  } finally { answer(); slow.close(); slow.closeAllConnections?.(); }
});

test("a launch that could start nothing is a 400 that says why, not an empty run — and nothing is asked for it", async () => {
  let asked = 0;
  const quiet = createBenchServer({ preflight: async () => { asked++; return { ok: true, checked: [], problems: [] }; } });
  await new Promise((r) => quiet.listen(0, "127.0.0.1", r));
  const send = (body) => fetch(`http://127.0.0.1:${quiet.address().port}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(async (res) => ({ status: res.status, json: await res.json() }));
  try {
    const before = runFiles().length;
    const none = await send({ ...launch, clients: ["nowhere:m"] });
    assert.equal(none.status, 400);
    assert.match(none.json.error, /^no usable clients — nowhere:m: unknown provider "nowhere"/, "the reason per client, as the CLI gives it");
    // `explain` is graded by a judge; without one the runner plans none of its trials.
    const judged = await send({ ...launch, tasks: ["explain"] });
    assert.equal(judged.status, 400);
    assert.match(judged.json.error, /^nothing to run — explain\/noHarness skipped/);
    assert.equal(asked, 0, "no endpoint is pinged for a launch with no trials");
    assert.equal(runFiles().length, before);
  } finally { quiet.close(); quiet.closeAllConnections?.(); }
});

test("a launch answers 201 with the runner's plan, floors a fractional count, and the run keeps what was planned", async () => {
  const r = await post("/api/runs", { ...launch, clients: ["fakeep:m1", "nowhere:m"], count: 2.5 });
  assert.equal(r.status, 201);
  const head = r.json.run;
  assert.equal(head.status, "running");
  assert.equal(head.config.count, 2);
  assert.deepEqual(head.planned, ["reason|noHarness|fakeep:m1|1", "reason|noHarness|fakeep:m1|2"], "the runner's own trial keys, in the order they run");
  assert.deepEqual(head.progress, { completed: 0, total: 2 });
  assert.equal(head.owner.pid, process.pid);
  assert.ok(Number.isInteger(head.config.instanceSeed), "the seed the runner drew");
  assert.equal(head.warnings.length, 1);
  assert.match(head.warnings[0], /^skipped — nowhere:m: unknown provider "nowhere"/, "a client that did not resolve is named with the reason");
  // What was asked for is kept beside what ran, as the CLI keeps it: a gate over this run answers for nowhere:m too.
  assert.deepEqual([head.config.clients, head.config.requestedClients], [["fakeep:m1"], ["fakeep:m1", "nowhere:m"]]);

  const run = await finished(head.id);
  assert.equal(run.status, "done");
  assert.equal(run.rows.length, 2, "2.5 used to run three");
  assert.deepEqual(run.progress, { completed: 2, total: 2 });
  assert.deepEqual(run.planned, head.planned, "saved with the run");
  assert.ok(run.summary && run.finishedAt);

  const got = await get(`/api/runs/${head.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.live, false);
  assert.equal(got.json.run.rows.length, 2);
  const stream = await events(head.id, (e) => e.type === "done");
  assert.deepEqual(stream.map((e) => e.type), ["snapshot", "done"]);
  assert.equal(stream[0].live, false);
  assert.deepEqual(stream[0].run.planned, head.planned);
});

test("a replay of a fill over HTTP runs the fill's trials under its knobs and records both", async () => {
  saved(fill.id, { ...fill, source: "cli", rows: [] });
  const r = await post("/api/runs", { replayOf: fill.id });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.run.parent, { id: fill.id, kind: "replay" });
  assert.deepEqual(r.json.run.planned, ["reason|noHarness|fakeep:m1|3"], "one trial, not the matrix of eight");
  assert.deepEqual(r.json.run.progress, { completed: 0, total: 1 });
  const run = await finished(r.json.run.id);
  assert.deepEqual(run.rows.map((x) => `${x.task}|${x.mode}|${x.client}|${x.index}`), ["reason|noHarness|fakeep:m1|3"]);
  assert.deepEqual(run.config.only, ["reason|noHarness|fakeep:m1|3"]);
  assert.deepEqual(run.config.modelParams, { temperature: 0, effort: "high", think: false, max_tokens: 512 });
  assert.equal(run.config.instanceSeed, 7, "the same instances");
  assert.equal((await post("/api/runs", { replayOf: "20260101T000000-gone" })).status, 404);
});

test("a replay of a run that names its trials runs those of the model asked for, past the twenty a launch may ask of a cell", async () => {
  const trialsOf = { reason: [1, 4, 22], wordmath5: [1, 2] };
  const plan = saved("20260101T000250-foc1", { source: "cli", config: { ...fill.config, tasks: Object.keys(trialsOf), modes: ["noHarness"], clients: ["deadep:m1"], count: 22, suite: "focus", trialsOf, only: ["reason|noHarness|deadep:m1|1"] }, rows: [] });
  const r = await post("/api/runs", { replayOf: plan.id, clients: ["fakeep:m1"] });
  assert.equal(r.status, 201, r.text);
  const run = await finished(r.json.run.id);
  const keys = ["reason|noHarness|fakeep:m1|1", "wordmath5|noHarness|fakeep:m1|1", "reason|noHarness|fakeep:m1|4", "wordmath5|noHarness|fakeep:m1|2", "reason|noHarness|fakeep:m1|22"];
  assert.deepEqual([run.planned, run.progress.total, run.rows.length], [keys, 5, 5]);
  assert.deepEqual([run.config.trialsOf, run.config.count, [...run.config.only].sort()], [trialsOf, 22, [...keys].sort()], "so it can be replayed and filled in its turn");
  // A fill of it holds two of the five: its replay is those two, and keeps the names for the next model.
  const part = saved("20260101T000260-foc2", { source: "cli", parent: { id: plan.id, kind: "fill" }, config: { ...run.config, only: [keys[2], keys[4]] }, rows: [] });
  const again = await finished((await post("/api/runs", { replayOf: part.id })).json.run.id);
  assert.deepEqual([again.planned, again.config.only, again.config.trialsOf], [[keys[2], keys[4]], [keys[2], keys[4]], trialsOf]);
});

// "replay run" on a gauge run confirmed 40 trials and started 66: its config.tasks × config.count,
// a fixed matrix parented to the gauge as its replay, with no gauge in it (2026-12-23).
test("a replay of a gauge run is refused with the gauge line that walks it again, and nothing is started", async () => {
  const gauge = saved("20260101T000300-gaug", { source: "cli", config: { tasks: ["wordmath5", "wordmath6"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 6, parallel: 1, instanceSeed: 2026, modelParams: {}, judge: null, gauge: { up: 2, maxTrials: 14, maxReversals: 4, edge: 4, families: ["wordmath"], budgetMin: 45 } },
    gauge: { client: "fakeep:m1", mode: "noHarness", instanceSeed: 2026, byFamily: {} }, rows: [1, 2].map((index) => row({ task: "wordmath5", index })) });
  const before = runFiles();
  for (const body of [{ replayOf: gauge.id }, { replayOf: gauge.id, clients: ["fakeep:m1"], count: 2 }]) {
    const r = await post("/api/runs", body);
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match(r.json.error, /^20260101T000300-gaug is a gauge run: a walk, not a matrix/);
    assert.ok(r.json.error.endsWith(`with: ${gaugeCommandOf(gauge)}`), r.json.error);
  }
  assert.equal(gaugeCommandOf(gauge), "node src/cli.js gauge fakeep:m1 --families wordmath --mode noHarness --instance-seed 2026 --trials 14");
  await sleep(50);
  assert.deepEqual(runFiles(), before, "no matrix of twelve trials parented to the gauge");
  // The same run without its gauge settings is an ordinary parent.
  assert.equal(replayLaunch({ replayOf: gauge.id }, { ...gauge, config: { ...gauge.config, gauge: undefined } }).count, 6);
  rmSync(fileOf(gauge.id));
});

// ---- a run in flight, and a run nothing is running ---------------------------------------------

// The runner's "start" and its first trial-starts go out before the launch is answered, so no page
// can have heard them; the snapshot said which trials were planned and not which were running, and
// with three in parallel the grid showed one pulsing cell and the rest queued — after every
// reconnect too.
test("the snapshot a subscriber gets carries what it missed: the plan, and the trials in flight right now", async () => {
  gate.hold();
  try {
    const r = await post("/api/runs", { ...launch, count: 3, parallel: 2 });
    assert.equal(r.status, 201);
    const id = r.json.run.id;
    await until("two trials to reach the model", () => gate.waiting >= 2);
    const [snapshot] = await events(id, (e) => e.type === "snapshot");
    assert.equal(snapshot.live, true);
    assert.deepEqual(snapshot.run.planned, [1, 2, 3].map((i) => `reason|noHarness|fakeep:m1|${i}`));
    assert.deepEqual([...snapshot.inFlight].sort(), ["reason|noHarness|fakeep:m1|1", "reason|noHarness|fakeep:m1|2"], "both trials of the first batch, not a guess at the first unfinished cell");
    gate.release();
    const run = await finished(id);
    assert.equal(run.rows.length, 3);
    assert.equal(run.inFlight, undefined, "the set is the server's, never written into the run file");
    // A finished run has nothing in flight.
    const [after] = await events(id, (e) => e.type === "snapshot");
    assert.deepEqual([after.live, after.inFlight], [false, []]);
  } finally { gate.release(); }
});

test("live is true only while this server holds the run: snapshot, GET, delete and cancel agree", async () => {
  gate.hold();
  try {
    const r = await post("/api/runs", { ...launch, count: 2 });
    assert.equal(r.status, 201, "the preflight's ping is not held");
    const id = r.json.run.id;
    await until("the first trial to reach the model", () => gate.waiting > 0);
    const got = await get(`/api/runs/${id}`);
    assert.equal(got.json.live, true);
    assert.equal(got.json.run.status, "running");
    const [snapshot] = await events(id, (e) => e.type === "snapshot");
    assert.equal(snapshot.live, true);
    assert.equal(snapshot.run.planned.length, 2);
    // In the history as running, and left alone there: it is held, not orphaned.
    const listedAs = (await get("/api/runs")).json.runs.find((x) => x.id === id);
    assert.equal(listedAs.status, "running");
    assert.deepEqual(settleOrphans(), [], "a run in flight here is nobody's orphan");
    assert.equal((await call("DELETE", `/api/runs/${id}`)).status, 409);

    const cancelled = await post(`/api/runs/${id}/cancel`, {});
    assert.deepEqual([cancelled.status, cancelled.json], [200, { cancelled: true }]);
    const run = await finished(id);
    assert.equal(run.status, "cancelled", "the user's cancel is not the server stopping");
    assert.equal((await get(`/api/runs/${id}`)).json.live, false);
    assert.equal((await post(`/api/runs/${id}/cancel`, {})).status, 409);
  } finally { gate.release(); }
});

test("stopRuns — what serve does on SIGINT — lets a run in flight save itself as interrupted", async () => {
  gate.hold();
  try {
    const r = await post("/api/runs", { ...launch, count: 3 });
    const id = r.json.run.id;
    await until("the first trial to reach the model", () => gate.waiting > 0);
    assert.equal(await stopRuns({ graceMs: 4000 }), 0, "nothing still in flight");
    const run = onDisk(id);
    assert.equal(run.status, "interrupted");
    assert.ok(run.finishedAt);
    assert.equal(run.warnings.at(-1), `the server stopped while this run was in flight — 0 of 3 trials were scored; run the rest with: node src/cli.js replay ${id} --holes`);
    assert.equal(run.planned.length, 3, "the plan is kept, so the trials that never started can be told");
    assert.ok(run.rows.length < 3);
    for (const x of run.rows) assert.equal(x.errorKind, "cancelled", "the trial in flight is a row a fill runs again");
    // What `replay --holes` would run: the trial that was cut and the two that never started.
    assert.deepEqual(holesOf(run, { cells: [{ task: "reason", mode: "noHarness", client: "fakeep:m1" }] }).map((h) => [h.index, h.why]), [[1, "cancelled"], [2, "not run"], [3, "not run"]]);
    assert.equal((await get(`/api/runs/${id}`)).json.live, false);
    indexRuns();
    assert.equal(rawQuery(`select status from runs where id = '${id}'`)[0].status, "interrupted");
  } finally { gate.release(); }
});

test("serve settles what a stopped server left when it starts, and on SIGINT saves the run in flight before it goes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "web-serve-"));
  try {
    mkdirSync(join(scratch, "runs"));
    // Left by an earlier server whose process is gone.
    writeFileSync(join(scratch, "runs", "20260105T000000-left.json"), JSON.stringify({ id: "20260105T000000-left", createdAt: "2026-01-05T00:00:00.000Z", finishedAt: null, status: "running", source: "web", owner: { pid: spawnSync(process.execPath, ["-e", ""]).pid },
      config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 2, modelParams: {} }, warnings: [], progress: { completed: 1, total: 2 }, summary: null, rows: [row()] }));
    // A bench server of its own, with a model that answers the preflight's ping and never a trial.
    const script = `
      import { createServer } from "node:http";
      const model = createServer(async (req, res) => {
        if (req.url.endsWith("/models")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "m1" }] })); }
        let body = ""; for await (const c of req) body += c;
        if (!body.includes(${JSON.stringify(PING)})) return console.log("TRIAL");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) + "\\n\\n");
        res.end("data: [DONE]\\n\\n");
      });
      await new Promise((r) => model.listen(0, "127.0.0.1", r));
      const { registerLocalEndpoints } = await import(${JSON.stringify(new URL("../src/providers/index.js", import.meta.url).href)});
      registerLocalEndpoints({ fakeep: "http://127.0.0.1:" + model.address().port + "/v1/chat/completions" });
      const { serve } = await import(${JSON.stringify(new URL("../src/web/server.js", import.meta.url).href)});
      const { url } = await serve({ port: 0 });
      const res = await fetch(url + "/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(${JSON.stringify({ ...launch, count: 2 })}) });
      console.log("RUN " + res.status + " " + (await res.json()).run?.id);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RESULTS_DIR: scratch, BENCH_JUDGE: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    try {
      await until(`the child's run to be in flight\n${out}\n${err}`, () => /^RUN 201 /m.test(out) && /^TRIAL$/m.test(out), 20_000);
      child.kill("SIGINT");
      assert.deepEqual(await exited, { code: 0, signal: null }, `it leaves by itself once the run is saved\n${out}\n${err}`);
    } finally { child.kill("SIGKILL"); }

    assert.match(out, /^settled 20260105T000000-left: the server stopped mid-run, 1 of 2 trial\(s\) kept \(interrupted\)$/m);
    assert.match(out, /^llm-harness-bench UI {2}-> {2}http:\/\/127\.0\.0\.1:[1-9]\d*$/m, "the port it was given, not the 0 it asked with");
    assert.match(out, /stopping — saving 1 run in flight/);
    const read = (id) => JSON.parse(readFileSync(join(scratch, "runs", `${id}.json`), "utf8"));
    assert.equal(read("20260105T000000-left").status, "interrupted");
    const id = out.match(/^RUN 201 (\S+)$/m)[1];
    const run = read(id);
    assert.equal(run.status, "interrupted", "not left saying running");
    assert.equal(run.owner.pid, child.pid);
    assert.match(run.warnings.at(-1), /^the server stopped while this run was in flight — 0 of 2 trials were scored/);
    assert.deepEqual(run.rows.map((x) => x.errorKind), ["cancelled"]);
    assert.equal(run.planned.length, 2);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("a file left running by a server that is gone is settled when it is loaded: interrupted, finished at its last save, indexed", async () => {
  // Written before runs named their owner: stale once nothing has written it for ten minutes.
  saved("20260102T000000-old1", { status: "running", finishedAt: null }, { age: HOUR });
  const lastSave = statSync(fileOf("20260102T000000-old1")).mtime.toISOString();
  const got = await get("/api/runs/20260102T000000-old1");
  assert.equal(got.json.live, false);
  assert.equal(got.json.run.status, "interrupted");
  const run = onDisk("20260102T000000-old1");
  assert.equal(run.status, "interrupted", "saved, not only shown");
  assert.equal(run.finishedAt, lastSave, "when it last wrote a trial, not when it was found");
  assert.ok(Date.now() - Date.parse(run.finishedAt) >= HOUR);
  assert.deepEqual(run.progress, { completed: 1, total: 4 });
  assert.equal(run.warnings.length, 1);
  assert.equal(run.warnings[0], "the server stopped while this run was in flight — 1 of 4 trials were scored; run the rest with: node src/cli.js replay 20260102T000000-old1 --holes");
  assert.equal(run.summary.byMode.noHarness.correct, 1, "a summary of the rows it holds");
  indexRuns();
  assert.deepEqual({ ...rawQuery("select status, (select count(*) from trials t where t.run_id = r.id) as trials from runs r where id = '20260102T000000-old1'")[0] }, { status: "interrupted", trials: 1 }, "its scored rows reach the index");
  // Once: a second load changes nothing.
  await get("/api/runs/20260102T000000-old1");
  assert.equal(onDisk("20260102T000000-old1").warnings.length, 1);
  // The stream of a settled run says so and ends.
  const stream = await events("20260102T000000-old1", (e) => e.type === "done");
  assert.deepEqual(stream.map((e) => [e.type, e.live ?? null, e.run.status]), [["snapshot", false, "interrupted"], ["done", null, "interrupted"]]);
  // Now it can be deleted like any finished run.
  assert.deepEqual((await call("DELETE", "/api/runs/20260102T000000-old1")).json, { deleted: true });
});

test("the line that runs the rest of a run its server left behind carries the run's own limits", async () => {
  const config = { tasks: ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 4, parallel: 1, instanceSeed: 7, modelParams: {}, maxCost: 5, timeoutSec: 900 };
  for (const [id, settle] of [["20260102T000050-lim1", () => get("/api/runs/20260102T000050-lim1")], ["20260102T000060-lim2", async () => settleStaleRuns()]]) {
    saved(id, { status: "running", finishedAt: null, config }, { age: HOUR });
    await settle();
    assert.match(onDisk(id).warnings[0], new RegExp(`run the rest with: node src/cli.js replay ${id} --holes --timeout 900 --max-cost 5$`));
    rmSync(fileOf(id));
  }
});

test("a running file is settled only when whoever held it is gone", async () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid; // a process that has already exited
  // Another live process holds it (a second bench server on the same results directory), and
  // started it just now: a run older than the process at its pid is not that process's, and a
  // file last written before this machine booted has no live writer (the test below) — so the
  // file is an hour old, or as old as the uptime allows.
  saved("20260102T000100-held", { createdAt: new Date().toISOString(), status: "running", finishedAt: null, owner: { pid: process.ppid } }, { age: Math.min(HOUR, Math.floor(uptime() * 500)) });
  // Its server is gone: settled at once, however recently it wrote.
  saved("20260102T000200-dead", { status: "running", finishedAt: null, owner: { pid: dead } });
  // Says this process holds it, and this process does not: the pid of an earlier life.
  saved("20260102T000300-mine", { status: "running", finishedAt: null, owner: { pid: process.pid } });
  // No owner recorded and written a moment ago: a trial may still be on its way.
  saved("20260102T000400-new1", { status: "running", finishedAt: null });

  const held = await get("/api/runs/20260102T000100-held");
  assert.deepEqual([held.json.run.status, held.json.live], ["running", false], "not in flight here, and not settled under its owner");
  assert.equal(onDisk("20260102T000100-held").status, "running");
  const del = await call("DELETE", "/api/runs/20260102T000100-held");
  assert.equal(del.status, 409);
  assert.match(del.json.error, new RegExp(`in flight on another bench server \\(pid ${process.ppid}\\)`));
  assert.ok(existsSync(fileOf("20260102T000100-held")));

  assert.equal((await get("/api/runs/20260102T000400-new1")).json.run.status, "running");
  assert.equal(onDisk("20260102T000400-new1").status, "running");

  // The sweep `serve` makes when it starts settles the two whose holder is gone, and only those.
  const swept = settleOrphans();
  assert.deepEqual(swept.map((s) => s.id).sort(), ["20260102T000200-dead", "20260102T000300-mine"]);
  assert.deepEqual(swept.find((s) => s.id === "20260102T000200-dead"), { id: "20260102T000200-dead", completed: 1, total: 4 });
  assert.equal(onDisk("20260102T000200-dead").status, "interrupted");
  assert.equal(onDisk("20260102T000300-mine").status, "interrupted");
  assert.deepEqual(settleOrphans(), [], "once");
  for (const id of ["20260102T000100-held", "20260102T000400-new1"]) rmSync(fileOf(id));
});

// A pid that answers was taken for the run's holder for good. After a reboot, or once pids have
// come round, it is another process: the run stayed "running", never indexed, and the page's
// delete answered 409 "in flight on another bench server" for a server that no longer existed.
test("a pid that answers holds a run only as the process that started it: after a reboot or a reused pid the file is settled, and can be deleted", async () => {
  // A live process standing for another bench server on these results; its record says when it started.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const startedAt = new Date().toISOString();
  try {
    await new Promise((r) => other.once("spawn", r));
    const booted = Date.now() - uptime() * 1000;
    const DAY = 24 * HOUR;
    saved("20260103T000100-held", { status: "running", finishedAt: null, owner: { pid: other.pid, startedAt } }, { age: Math.min(HOUR, Math.floor(uptime() * 500)) });
    // The same pid under a holder that started before this machine did: the number is someone else's now.
    saved("20260103T000200-boot", { status: "running", finishedAt: null, owner: { pid: other.pid, startedAt: new Date(booted - DAY).toISOString() } });
    // A record that does not say when its holder started, last written before the boot.
    saved("20260103T000300-old1", { status: "running", finishedAt: null, owner: { pid: other.pid } }, { age: Date.now() - booted + DAY });

    const held = await get("/api/runs/20260103T000100-held");
    assert.deepEqual([held.json.run.status, held.json.live], ["running", false], "its own live holder: left alone");
    assert.equal((await call("DELETE", "/api/runs/20260103T000100-held")).status, 409);

    for (const id of ["20260103T000200-boot", "20260103T000300-old1"]) {
      const got = await get(`/api/runs/${id}`);
      assert.equal(got.json.run.status, "interrupted", `${id}: nothing alive now started — or wrote — before the machine did`);
      assert.equal(onDisk(id).status, "interrupted");
      assert.match(onDisk(id).warnings.at(-1), /^the server stopped while this run was in flight/);
      assert.deepEqual((await call("DELETE", `/api/runs/${id}`)).json, { deleted: true }, "and it is no other server's to refuse the delete for");
    }
    // Without a reboot: the process at the pid started at another time than the record says. That
    // is asked of `ps`; where there is none the run is left to its holder, as it was.
    if (spawnSync("ps", ["-o", "etime=", "-p", String(other.pid)]).status === 0 && uptime() * 1000 > 3 * HOUR) {
      saved("20260103T000400-reus", { status: "running", finishedAt: null, owner: { pid: other.pid, startedAt: new Date(Date.now() - 2 * HOUR).toISOString() } });
      assert.equal((await get("/api/runs/20260103T000400-reus")).json.run.status, "interrupted", "the pid was given to another process since");
      // A record with a pid alone, on a run created in January: the process there now is younger than the run.
      saved("20260103T000500-reu2", { status: "running", finishedAt: null, owner: { pid: other.pid } });
      assert.equal((await get("/api/runs/20260103T000500-reu2")).json.run.status, "interrupted", "its holder was there to create it; this process was not");
      for (const id of ["20260103T000400-reus", "20260103T000500-reu2"]) rmSync(fileOf(id));
    }
    // A launch records both halves of the record.
    const r = await post("/api/runs", launch);
    assert.equal(r.json.run.owner.pid, process.pid);
    assert.ok(Math.abs(Date.parse(r.json.run.owner.startedAt) - (Date.now() - process.uptime() * 1000)) < 5000, "when this server's process started");
    await finished(r.json.run.id);
  } finally { other.kill("SIGKILL"); rmSync(fileOf("20260103T000100-held"), { force: true }); }
});

// ---- the history listing ---------------------------------------------------------------------

test("the history listing pages with ?limit=, says how many runs there are, and carries slim headers", async () => {
  for (const f of runFiles()) rmSync(join(runsPath, f));
  for (let i = 1; i <= 5; i++) saved(`2026020${i}T000000-aaa${i}`, { createdAt: `2026-02-0${i}T00:00:00.000Z`, summary: { big: "x".repeat(5000) }, gates: { verdict: "pass", detail: ["…"] }, config: { tasks: i === 5 ? ["wordmath2"] : ["reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 4, parallel: 1, instanceSeed: i === 2 ? 99 : 7, modelParams: {}, only: ["a|b|c|1"], lineage: { x: 1 } }, parent: i === 3 ? { id: "20260201T000000-aaa1", kind: "replay" } : null });
  writeFileSync(join(runsPath, "zz-demo-delta.json"), JSON.stringify({ note: "a document, not a run" }));
  // Left running by a server that is gone: settled as it is listed.
  saved("20260206T000000-orph", { createdAt: "2026-02-06T00:00:00.000Z", status: "running", finishedAt: null, owner: { pid: spawnSync(process.execPath, ["-e", ""]).pid } });

  const page = (await get("/api/runs?limit=2")).json;
  assert.equal(page.total, 6, "six runs: the stray .json is not one, whatever its name sorts as");
  assert.deepEqual(page.runs.map((r) => r.id), ["20260206T000000-orph", "20260205T000000-aaa5"], "newest first");
  assert.equal(page.runs[0].status, "interrupted");
  assert.equal(onDisk("20260206T000000-orph").status, "interrupted");
  assert.deepEqual(Object.keys(page.runs[1]).sort(), ["config", "createdAt", "finishedAt", "id", "parent", "rowCount", "status"]);
  assert.deepEqual(page.runs[1].config, { tasks: ["wordmath2"], clients: ["fakeep:m1"], modes: ["noHarness"], count: 4, instanceSeed: 7 }, "no summary, no gates, no only-list, no lineage");
  assert.equal(page.runs[1].rowCount, 1);

  const all = (await get("/api/runs")).json;
  assert.deepEqual([all.runs.length, all.total], [6, 6]);
  assert.ok(JSON.stringify(all).length < 2500, "six entries, not six summaries");
  assert.equal((await get("/api/runs?limit=0")).json.runs.length, 6, "a limit that is not one is the default");
  assert.equal((await get("/api/runs?limit=1")).json.runs.length, 1);

  // From where the page before ended: the list in pieces is the list.
  const pieces = [];
  for (let offset = 0; offset < 6; offset += 4) { const p = (await get(`/api/runs?limit=4&offset=${offset}`)).json; assert.equal(p.total, 6); pieces.push(...p.runs.map((r) => r.id)); }
  assert.deepEqual(pieces, all.runs.map((r) => r.id));
  assert.deepEqual((await get("/api/runs?offset=6")).json.runs, [], "past the first run there is nothing");
  assert.equal((await get("/api/runs?offset=-3&limit=1")).json.runs[0].id, all.runs[0].id, "an offset that is not one is none");

  // The filters, each with the count of what matches before the limit.
  const q = (await get("/api/runs?q=wordmath&limit=1")).json;
  assert.deepEqual([q.runs.map((r) => r.id), q.total], [["20260205T000000-aaa5"], 1]);
  const many = (await get("/api/runs?q=reason&limit=2")).json;
  assert.deepEqual([many.runs.length, many.total], [2, 5]);
  assert.deepEqual((await get("/api/runs?seed=99")).json.runs.map((r) => r.id), ["20260202T000000-aaa2"]);
  const replays = (await get("/api/runs?parent=20260201T000000-aaa1")).json;
  assert.deepEqual([replays.runs.map((r) => r.id), replays.runs[0].parent, replays.total], [["20260203T000000-aaa3"], { id: "20260201T000000-aaa1", kind: "replay" }, 1]);
});

test("without the index the listing reads the files: the same runs, the same count, the same filters", () => {
  const broken = { viaIndex: () => { throw new Error("no index here"); } };
  const viaIndex = listRunHeaders({ limit: 3 });
  const viaFiles = listRunHeaders({ limit: 3 }, broken);
  assert.equal(viaIndex.indexed, true);
  assert.deepEqual([viaFiles.indexed, viaFiles.error], [false, "no index here"]);
  assert.equal(viaFiles.total, 6, "the stray .json is skipped, not counted and not taking a place");
  assert.deepEqual(viaFiles.runs, viaIndex.runs);
  assert.deepEqual(listRunHeaders({ limit: 3, offset: 2 }, broken).runs, listRunHeaders({ limit: 3, offset: 2 }).runs, "a page further back too");
  assert.deepEqual(listRunHeaders({ q: "WORDMATH" }, broken).runs.map((r) => r.id), ["20260205T000000-aaa5"]);
  assert.deepEqual(listRunHeaders({ seed: "99" }, broken).runs.map((r) => r.id), ["20260202T000000-aaa2"]);
  assert.deepEqual(listRunHeaders({ parent: "20260201T000000-aaa1" }, broken).runs.map((r) => r.id), ["20260203T000000-aaa3"]);
  assert.deepEqual(listRunHeaders({ task: "wordmath2", client: "fakeep:m1", mode: "noHarness", since: "2026-02-03" }, broken).runs.map((r) => r.id), ["20260205T000000-aaa5"]);
  assert.equal(listRunHeaders({ since: "2026-02-04", limit: 1 }, broken).total, 3);
});

// ---- views -----------------------------------------------------------------------------------

test("the trend and the regressions read a run and its fill as one measurement", async () => {
  const client = "fakeep:trend";
  const rowsOf = (n, correct) => Array.from({ length: n }, (_, i) => row({ client, mode: "harness", index: i + 1, correct, seed: 100 + i }));
  // A run that lost one trial to a timeout, and the fill that ran it again two days later.
  saved("20260301T000000-run1", { createdAt: "2026-03-01T00:00:00.000Z", source: "cli", config: { tasks: ["reason"], modes: ["harness"], clients: [client], count: 4, modelParams: {} },
    rows: [...rowsOf(3, true), row({ client, mode: "harness", index: 4, correct: false, error: `${client}: request timed out after 120 s`, errorKind: "timeout" })] });
  saved("20260303T000000-fil1", { createdAt: "2026-03-03T00:00:00.000Z", source: "cli", parent: { id: "20260301T000000-run1", kind: "fill" }, config: { tasks: ["reason"], modes: ["harness"], clients: [client], count: 4, modelParams: {}, only: [`reason|harness|${client}|4`] },
    rows: [row({ client, mode: "harness", index: 4, correct: true, seed: 103 })] });
  const trend = (await get(`/api/trend?client=${encodeURIComponent(client)}&mode=harness`)).json;
  assert.equal(trend.runs, 1, "the fill is not a later run");
  assert.deepEqual(trend.series.map((p) => [p.runId, p.createdAt]), [["20260301T000000-run1", "2026-03-01T00:00:00.000Z"]], "one point, the run's, on the run's date");
  const [rate] = Object.values(trend.series[0].byCapability).map((byMode) => byMode.harness);
  assert.deepEqual([rate.correct, rate.runs], [4, 4], "with the trial its fill closed");
  const regressions = (await get(`/api/regressions?client=${encodeURIComponent(client)}`)).json;
  assert.equal(regressions.runs, 1);
  assert.deepEqual(regressions.own.flags, [], "one measurement has nothing to regress against");
  const card = (await get(`/api/scorecard?client=${encodeURIComponent(client)}`)).json;
  assert.equal(card.trials, 4, "four scored trials: three of the run's and the one its fill closed");
  const variance = await get(`/api/variance?client=${encodeURIComponent(client)}`);
  assert.equal(variance.status, 200);
  assert.equal((await get("/api/trend")).status, 400);
});

test("/api/ladders: every gauged model's newest finished walk per family in one mode, and a mode that is none is a 400", async () => {
  const walk = (levels, stopped) => ({ family: "wordmath", ladder: [2, 4, 6], stopped, lost: 0, path: levels.map(([level, correct], i) => ({ level, rung: [2, 4, 6].indexOf(level), index: i + 1, correct })) });
  const gauge = (id, client, mode, day, w) => saved(id, { source: "cli", createdAt: `2026-05-${day}T00:00:00.000Z`, config: { tasks: ["wordmath4"], modes: [mode], clients: [client], count: 2, modelParams: { temperature: 0 }, gauge: { families: ["wordmath"] } }, gauge: { client, mode, instanceSeed: 2026, byFamily: { wordmath: w } }, rows: [] });
  const clear = [[4, true], [4, true], [6, true], [6, true], [6, true], [6, true]];
  gauge("20260501T000000-lad1", "fakeep:g1", "harness", "01", walk(clear, "ceiling"));
  gauge("20260502T000000-lad2", "fakeep:g1", "harness", "02", walk(clear.slice(0, 1), "endpoint"));
  gauge("20260503T000000-lad3", "fakeep:g2", "harness", "03", walk([[4, false], [2, true], [2, true], [4, false]], "trials"));
  gauge("20260504T000000-lad4", "fakeep:g3", "noHarness", "04", walk(clear, "ceiling"));
  const r = await get("/api/ladders?mode=harness");
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.mode, "harness");
  assert.deepEqual(r.json.clients.map((c) => [c.name, c.readings.wordmath.runId, c.readings.wordmath.position, c.readings.wordmath.instanceSeed, c.readings.wordmath.params]), [["fakeep:g1", "20260501T000000-lad1", "over", 2026, { temperature: 0 }], ["fakeep:g2", "20260503T000000-lad3", "on", 2026, { temperature: 0 }]]);
  assert.deepEqual((await get("/api/ladders")).json.clients.map((c) => c.name), ["fakeep:g1", "fakeep:g2"], "harness unless told otherwise");
  assert.deepEqual((await get("/api/ladders?mode=noHarness")).json.clients.map((c) => c.name), ["fakeep:g3"]);
  assert.deepEqual((await get("/api/ladders?mode=schemaOnly")).json, { mode: "schemaOnly", clients: [] });
  const bad = await get("/api/ladders?mode=harnes");
  assert.deepEqual([bad.status, bad.json.error], [400, 'mode takes one of noHarness, harness, schemaOnly, toolOnly, got "harnes"']);
  // The page asks this route and draws the answer with the gauge's own table, never with one of its own.
  const page = (await get("/app.js")).text;
  assert.match(page, /`\/api\/ladders\?mode=/);
  assert.match(page, /gaugeLib\.ladderTable\(/);
  assert.match((await get("/")).text, /id="gauge-beside"/);
  for (const n of [1, 2, 3, 4]) rmSync(fileOf(`2026050${n}T000000-lad${n}`));
});

test("the CSV export guards formula-like cells unless ?raw=1, and its cells read a legacy generated task per instance", async () => {
  // Saved before rows recorded `seeded`: two different word problems, one right and one wrong.
  saved("20260310T000000-csv1", { config: { tasks: ["wordmath2"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 2, modelParams: {} },
    rows: [row({ task: "wordmath2", index: 1, seed: 101, canon: "12", reason: "=HYPERLINK(\"http://evil.example\")" }), row({ task: "wordmath2", index: 2, seed: 102, canon: "7", correct: false, reason: "expected 9" })] });
  const guarded = await get("/api/runs/20260310T000000-csv1/csv");
  assert.equal(guarded.status, 200);
  assert.match(guarded.text, /,"'=HYPERLINK\(""http:\/\/evil\.example""\)",/);
  const raw = await get("/api/runs/20260310T000000-csv1/csv?raw=1");
  assert.match(raw.text, /,"=HYPERLINK\(""http:\/\/evil\.example""\)",/);
  const cells = (await get("/api/runs/20260310T000000-csv1/csv?cells=1")).text.trim().split("\n");
  const cell = Object.fromEntries(cells[0].split(",").map((name, i) => [name, cells[1].split(",")[i]]));
  assert.deepEqual([cell.task, cell.runs, cell.correct], ["wordmath2", "2", "1"]);
  assert.deepEqual([cell.flaky, cell.agreementPct], ["", ""], "two problems are not one flaky instance (it used to say flaky, 50 % agreement)");
});

test("a level the registry mints on demand: /api/task describes it, and a run that used one carries its listing entry", async () => {
  const minted = await get("/api/task?name=wordmath9");
  assert.equal(minted.status, 200);
  assert.deepEqual([minted.json.task.name, minted.json.task.family, minted.json.task.level, minted.json.task.registered], ["wordmath9", "wordmath", 9, false]);
  assert.equal((await get("/api/task?name=wordmath2")).json.task.registered, true);
  const none = await get("/api/task?name=wordmath999");
  assert.equal(none.status, 404);
  assert.match(none.json.error, /unknown task: wordmath999 — wordmath mints wordmath1 to wordmath12/);
  assert.equal((await get("/api/task")).status, 404);

  saved("20260311T000000-lvl1", { config: { tasks: ["wordmath9", "reason"], modes: ["noHarness"], clients: ["fakeep:m1"], count: 1, modelParams: {} }, rows: [row({ task: "wordmath9", seed: 5 })] });
  const run = (await get("/api/runs/20260311T000000-lvl1")).json.run;
  assert.deepEqual(run.taskMeta.map((t) => [t.name, t.family, t.level]), [["wordmath9", "wordmath", 9]], "the minted task only; the page has the registered ones");
  assert.equal(onDisk("20260311T000000-lvl1").taskMeta, undefined, "said when the run is served, not written into its file");
  assert.equal((await get("/api/runs/20260310T000000-csv1")).json.run.taskMeta, undefined);
});
