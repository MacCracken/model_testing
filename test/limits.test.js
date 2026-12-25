// A run's two limits — --timeout, the time of one request (or of one arm's trial), and --max-cost,
// what the run may spend — and what a bare local provider on a command line stands for. The rules are
// tested as functions; the commands run as child processes against a fake OpenAI-compatible endpoint
// on an ephemeral port, with an empty environment: nothing here reaches a model, a daemon or a webserver.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "hb-limits-"));
process.env.RESULTS_DIR = join(scratch, "results-here");
process.env.BENCH_JUDGE = "";
for (const k of Object.keys(process.env)) if (/_API_KEY$|_TIMEOUT_MS$/.test(k)) delete process.env[k];

const { parseArgs, flagNumber } = await import("../src/args.js");
const { buildClient, resolveClients, limitsOf, describeLimits, expandServed, offeredModels, registerLocalEndpoints, PROVIDERS } = await import("../src/providers/index.js");
const { patientFetch } = await import("../src/providers/transport.js");
const { checkClientWith, PING_TIMEOUT_MS } = await import("../src/preflight.js");
const { costCap, costCapFor, describeCap, describeSpent, pricingFor } = await import("../src/prices.js");
const { runMatrix, planMatrix } = await import("../src/runner.js");
const { runGauge, gaugeCommand, describeGauge, stopNote, unfinishedFamilies } = await import("../src/gauge.js");
const { holesOf, fillCommand } = await import("../src/holes.js");
const { readOutcome, secondPass, afterCut, savedByAttempt, spawnJob, loadQueue, addJob, saveQueue, runQueue, retryJob, describeQueue } = await import("../src/queue.js");
const { queueCommand } = await import("../src/cli-extra.js");
const { parseGaugeArgs } = await import("../src/gauge-cli.js");
const { buildCard } = await import("../src/card.js");

after(() => rmSync(scratch, { recursive: true, force: true }));

// The environment's two limits, set for one test and put back.
async function withEnv(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (o) => { for (const [k, v] of Object.entries(o)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set(vars);
  try { return await fn(); } finally { set(before); }
}

// ---- the time limit ---------------------------------------------------------------------------

test("--timeout and --max-cost are numbers above 0, a limit no longer than a day, by one rule for bench and gauge", () => {
  assert.deepEqual(parseArgs(["--timeout", "900", "--max-cost", "0.5"]), { _: [], timeout: 900, maxCost: 0.5 });
  for (const bad of ["0", "-3", "5m"]) assert.throws(() => parseArgs(["--timeout", bad]), new RegExp(`--timeout takes a number above 0, at most 86400, got "${bad}"`));
  // Milliseconds by mistake: a timer handed more than it can hold fires at once.
  assert.throws(() => parseArgs(["--timeout", "2700000"]), /--timeout takes a number above 0, at most 86400/);
  assert.throws(() => parseArgs(["--max-cost", "$5"]), /--max-cost takes a number above 0, got "\$5"/);
  assert.equal(flagNumber("--timeout", "900"), 900);
  assert.throws(() => flagNumber("--max-cost", "0"), /--max-cost takes a number above 0, got "0"/);
});

test("a client's limit: the flag, else the environment's, else the one the replayed run recorded, else the default — a variant's is its base client's", async () => {
  const spec = "local:m,local:m@abstain,thoth:default";
  const at = (opts) => limitsOf(resolveClients(spec, opts));
  const limits = { "local:m@abstain": 700_000, "thoth:default": 800_000, "local:other": 1 };
  assert.deepEqual(at({}), { "local:m": 300_000, "local:m@abstain": 300_000, "thoth:default": 300_000 });
  assert.deepEqual(at({ limits }), { "local:m": 700_000, "local:m@abstain": 700_000, "thoth:default": 800_000 }, "a run of the variant alone knows its base client's limit");
  await withEnv({ BENCH_TIMEOUT_MS: "45000", ARM_TIMEOUT_MS: "60000" }, () => {
    assert.deepEqual(at({ limits }), { "local:m": 45_000, "local:m@abstain": 45_000, "thoth:default": 60_000 });
    assert.deepEqual(at({ limits, timeoutMs: 900_000 }), { "local:m": 900_000, "local:m@abstain": 900_000, "thoth:default": 900_000 });
  });
  await withEnv({ BENCH_TIMEOUT_MS: "soon" }, () => assert.equal(at({ limits })["local:m"], 700_000, "a value that is no number sets nothing"));
  await withEnv({ OPENAI_API_KEY: "sk-test" }, () => assert.equal(buildClient({ provider: "openai", model: "gpt-4o-mini" }).timeoutMs, 120_000));
});

test("a limit over five minutes goes through the transport that waits for a silent server, whoever set it", () => {
  const [client] = resolveClients("local:m", { timeoutMs: 900_000 });
  assert.equal(client.fetchImpl, patientFetch);
  assert.equal(resolveClients("local:m", { limits: { "local:m": 900_000 } })[0].fetchImpl, patientFetch);
  assert.equal(resolveClients("local:m", { timeoutMs: 300_000 })[0].fetchImpl, fetch);
});

test("the recorded limits in words: the ones that are not the default, a limit a phrase", async () => {
  assert.deepEqual(describeLimits({ "local:m": 300_000, "codex:x": 300_000 }), []);
  assert.deepEqual(describeLimits(undefined), [], "a run saved before they were recorded");
  assert.deepEqual(describeLimits({ "local:m": 900_000, "local:m@abstain": 900_000, "codex:x": 1_200_000, "openai:gpt-4o-mini": 300_000 }), [
    "900 s a request (default 300 s) for local:m, local:m@abstain",
    "1200 s a trial (default 300 s) for codex:x",
    "300 s a request (default 120 s) for openai:gpt-4o-mini",
  ]);
  assert.deepEqual(describeLimits({ "elsewhere:ckpt": 300_000 }), [], "an endpoint only the shell that ran it knows is a local one");
});

test("the preflight's ping does not run under --timeout", async () => {
  const pinged = [];
  const check = checkClientWith({ ping: async (c, o) => { pinged.push([c.timeoutMs, o.timeoutMs]); return { ok: true, note: "" }; } });
  await check(resolveClients("local:m@abstain", { timeoutMs: 1000 })[0]);
  assert.deepEqual(pinged, [[300_000, PING_TIMEOUT_MS.local]]);
});

test("a gauge given --timeout is walked again under it; one that was not carries no limit", () => {
  const run = (gauge) => ({ config: { clients: ["local:m"], modes: ["harness"], instanceSeed: 7, gauge: { families: ["wordmath"], maxTrials: 16, ...gauge }, limits: { "local:m": 900_000 } } });
  assert.equal(gaugeCommand(run({ timeoutSec: 900 })), "node src/cli.js gauge local:m --families wordmath --mode harness --instance-seed 7 --trials 16 --timeout 900");
  assert.doesNotMatch(gaugeCommand(run({})), /--timeout/);
});

// ---- the cost cap -----------------------------------------------------------------------------

const usd = (n) => ({ cost: { usd: n } });
test("costCap: the first trial always may start, then none whose price as the dearest so far would pass the amount", () => {
  const cap = costCap(10);
  assert.equal(cap.may(), true);
  cap.begin();
  assert.equal(cap.may(), false, "nothing known yet: a second trial waits for the first one's price");
  cap.end(usd(3));
  assert.equal(cap.may(), true); cap.begin();                       // 3 spent, 1 in flight
  assert.equal(cap.may(), true, "3 + 2 × 3 = 9"); cap.begin();      // 2 in flight
  assert.equal(cap.may(), false, "3 + 3 × 3 = 12");
  cap.end(usd(1)); cap.end(usd(1));                                 // 5 spent
  assert.equal(cap.may(), true, "they were cheaper than the dearest: there is room again");
  cap.begin(); cap.end({ error: "timed out", cost: null });
  cap.begin(); cap.end({ cost: { usd: 0, unpriced: "no usage" } });
  assert.deepEqual(cap.spent(), { amount: 5, currency: "USD", unseen: 2 }, "a row with no usage is counted, not priced");
  assert.equal(costCap(0.01).may(), true, "however small the amount");

  // Three trials of a tenth are the whole of 0.3, though the doubles add up to a hair more.
  const tenths = costCap(0.3);
  let n = 0;
  while (tenths.may()) { tenths.begin(); tenths.end(usd(0.1)); n++; }
  assert.equal(n, 3);
  // Clients that cost nothing hold nobody up and never reach it.
  const free = costCap(1, { paid: false });
  for (let i = 0; i < 50; i++) { assert.equal(free.may(), true); free.begin(); }
  for (let i = 0; i < 50; i++) free.end(usd(0));
  assert.equal(free.may(), true);
});

test("a cap is refused by name for a client with no price, and for two currencies; a client priced at 0 is fine", () => {
  const e = (id, input, currency) => ({ id, input, output: input, cachedInput: null, per: 1e6, currency });
  const table = { file: "prices.json", entries: { "a:x": e("a:x", 1, "USD"), "b:x": e("b:x", 1, "EUR"), "free:*": e("free:*", 0, "USD"), "bad:x": e("bad:x", NaN, "USD") } };
  const clients = (...names) => names.map((name) => ({ name, model: "x" }));
  assert.throws(() => costCapFor(5, clients("a:x", "ghost:x", "bad:x"), { table }), /^Error: --max-cost cannot hold for ghost:x, bad:x: no price in prices\.json — add an entry, or run without the cap$/);
  assert.throws(() => costCapFor(5, clients("a:x", "b:x"), { table }), /^Error: --max-cost is one amount in one currency, and these clients are priced in 2: a:x in USD, b:x in EUR$/);
  assert.equal(costCapFor(5, clients("b:x", "free:x", "b:x@abstain"), { table }).currency, "EUR", "a variant is priced as its base, and 0 is 0 in any currency");
  const free = costCapFor(5, clients("free:x"), { table });
  free.begin();
  assert.equal(free.may(), true);
});

test("the cap counts a trial the runner could not price: at its client's own entry, or as unseen where its tokens do not say", async () => {
  const e = (id, rate) => ({ id, input: rate, output: rate, cachedInput: null, per: 1e6, currency: "USD" });
  const table = { file: "prices.json", entries: { "claude-x": e("claude-x", 1), "thoth:default": e("thoth:default", 5), "free:*": e("free:*", 0) } };
  // An arm's row is priced by the model it was routed to, here a dated id the table does not list.
  const arm = { name: "claude-code:claude-x", model: "claude-x", structuredOnly: true, runWithTools: async () => ({ text: "{}", structured: {}, toolCalls: [], toolResults: [], usage: { prompt_tokens: 1e6, completion_tokens: 0, total_tokens: 1e6 }, harness: { kind: "claude-code", model: "claude-x-20260101" } }) };
  const job = { name: "t", capabilities: [], goal: "g", harness: { prompt: "p", schema: { type: "object" }, extract: "structured" }, eval: { ground: 1, scoreHarness: () => ({ correct: true, reason: "ok" }) } };
  const cap = costCapFor(3, [arm], { table });
  const r = await runMatrix({ tasks: [job], modes: ["harness"], clients: [arm], count: 6, instanceSeed: 1, pricing: pricingFor(table), cap });
  assert.deepEqual([r.rows[0].model, r.rows[0].cost], ["claude-x-20260101", null], "the row itself stays unpriced");
  assert.deepEqual([r.rows.length, r.capped, cap.spent()], [3, true, { amount: 3, currency: "USD", unseen: 0 }]);

  // Thoth reports one total: what was read and what was written cost differently, and 0 is neither.
  const thoth = { name: "thoth:default", model: "default" }, usage = { total_tokens: 2e6 };
  const blind = costCapFor(1, [thoth], { table });
  blind.begin(); blind.end({ client: thoth.name, usage, cost: pricingFor(table)(thoth, usage) });
  assert.deepEqual(blind.spent(), { amount: 0, currency: "USD", unseen: 1 });
  // A client priced at 0 bills nobody for a trial that timed out.
  const free = costCapFor(1, [{ name: "free:m", model: "m" }], { table });
  free.begin(); free.end({ client: "free:m", error: "free:m: request timed out after 300 s", cost: null });
  assert.equal(free.spent().unseen, 0);
  assert.doesNotMatch(describeCap(free)[1], /here/);
});

test("the closing lines: the amount, what ended there, and what the cap does not see", () => {
  const cap = costCap(5);
  cap.begin(); cap.end(usd(2.123456)); cap.begin(); cap.end({ error: "x", cost: null });
  assert.equal(describeSpent(5, cap.spent()), "$2.12346 of $5.00 spent");
  assert.equal(describeSpent(5, { amount: 0.5, currency: "EUR" }), "0.50 EUR of 5.00 EUR spent");
  const [line, unseen] = describeCap(cap, { judge: "openai:j" });
  assert.equal(line, "cost cap: $2.12346 of $5.00 spent");
  assert.match(unseen, /does not see a judge's calls \(this run's judge is openai:j\), the preflight's pings, or a trial that ended without its usage \(1 here: /);
  assert.equal(describeCap(cap, { reached: "2 of 9 trials completed" })[0], "cost cap: $2.12346 of $5.00 spent — reached: 2 of 9 trials completed");
  // Cut by something else with no room for another trial: a second pass would start past the cap.
  assert.doesNotMatch(describeCap(cap, { cutShort: true })[0], /reached/);
  cap.begin(); cap.end(usd(2));
  assert.match(describeCap(cap, { cutShort: true })[0], / — reached: no further trial fits under it$/);

  // Stopped short of its amount, it says why; the queue reads its own line whichever it is.
  const short = costCap(6);
  short.begin(); short.end(usd(3)); short.begin(); short.end(usd(0.5));
  const said = describeCap(short, { reached: "2 of 9 trials completed" })[0];
  assert.equal(said, "cost cap: $3.50 of $6.00 spent, and another trial as dear as the dearest so far ($3.00) would pass it — reached: 2 of 9 trials completed");
  assert.equal(readOutcome({ code: 0, stdout: `saved: results/runs/r-1.json\n${said}\n` }).note, "cost cap: $3.50 of $6.00 spent, and another trial as dear as the dearest so far ($3.00) would pass it: stopped there, with no second pass");
  // An answer can come without its usage too, so the line does not call every such trial an error.
  const mute = costCap(5);
  mute.begin(); mute.end({ correct: true, error: null, usage: null, cost: { usd: 0, unpriced: "no usage" } });
  assert.match(describeCap(mute)[1], /\(1 here: an error, a timeout or a reply without its token counts, /);
});

// A task and a client whose trials cost what `price` says and last `ms`; `peak` is the most in flight.
const task = { name: "t", capabilities: [], noHarness: { prompt: "p" }, eval: { ground: 1, scoreNoHarness: () => ({ correct: true, reason: "ok" }) } };
function meter({ price = () => 1, ms = 5 } = {}) {
  const m = { started: 0, inFlight: 0, peak: 0 };
  const client = { name: "c:m", model: "m", async chat() {
    const n = ++m.started;
    m.peak = Math.max(m.peak, ++m.inFlight);
    await new Promise((r) => setTimeout(r, ms));
    m.inFlight -= 1;
    return { text: "1", toolCalls: [], usage: { total_tokens: n } };
  } };
  return Object.assign(m, { client, pricing: (_c, usage) => ({ usd: price(usage.total_tokens) }) });
}

test("the matrix stops at its cost cap with trials still planned; what was not started is a hole", async () => {
  const go = (m, cap, { count = 12, parallel = 4 } = {}) => runMatrix({ tasks: [task], modes: ["noHarness"], clients: [m.client], count, parallel, instanceSeed: 1, pricing: m.pricing, cap });
  const m = meter();
  const cap = costCap(5);
  const r = await go(m, cap);
  assert.deepEqual([r.rows.length, r.capped, r.partial, r.skipped, cap.spent().amount], [5, true, false, [], 5]);
  assert.ok(m.peak > 1, "it still ran in parallel");
  const run = { config: { count: 12, instanceSeed: 1 }, rows: r.rows };
  const holes = holesOf(run, { cells: planMatrix({ tasks: [task], modes: ["noHarness"], clients: [m.client], count: 12 }).cells });
  assert.deepEqual([holes.length, new Set(holes.map((h) => h.why))], [7, new Set(["not run"])]);

  // A dear trial early holds the rest back only until they turn out cheap.
  const uneven = meter({ price: (n) => (n === 1 ? 3 : 0.5) });
  const u = await go(uneven, costCap(6));
  assert.deepEqual([u.rows.length, u.capped], [2, true], "3 + 0.5 + 3 would pass 6");
  // A run that fits is not stopped, nor is one that costs nothing — and that one keeps its parallelism.
  const fits = await go(meter(), costCap(12));
  assert.deepEqual([fits.rows.length, fits.capped], [12, false]);
  const free = meter({ price: () => 0 });
  const f = await go(free, costCap(1, { paid: false }));
  assert.deepEqual([f.rows.length, f.capped, free.peak], [12, false, 4]);
  // The first trial may start whatever it costs, and it alone.
  const dear = await go(meter({ price: () => 50 }), costCap(1));
  assert.deepEqual([dear.rows.length, dear.capped], [1, true]);
  // A trial it waited for can be the one that found the endpoint gone: what waited is skipped, not sent there.
  const gone = { name: "c:m", model: "m", chat: async () => { await new Promise((r) => setTimeout(r, 2)); throw new Error("c:m: fetch failed (ECONNREFUSED) — is http://127.0.0.1:9/v1 reachable?"); } };
  const out = await runMatrix({ tasks: [task], modes: ["noHarness"], clients: [gone], count: 6, parallel: 4, cap: costCap(5), checkClient: async () => ({ ok: false, note: "down" }), breaker: { waitsMs: [] } });
  assert.deepEqual([out.rows.length, out.partial, out.capped, out.skipped.map((s) => [s.why, s.trials])], [3, true, false, [["endpoint down", 3]]]);
  // Told to stop while it waits for a price, the matrix is cancelled, not capped.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const cut = await runMatrix({ tasks: [task], modes: ["noHarness"], clients: [meter({ ms: 60 }).client], count: 4, parallel: 4, cap: costCap(1), signal: stop.signal });
  assert.equal(cut.capped, false);
});

const fam = (family) => ({ family, ladder: [1, 2, 3], taskFor: (level) => ({ name: `${family}${level}`, harness: {} }) });
test("a gauge's walks share the cap: it ends them with a reason of its own, said beside the reading, and leaves nothing to walk again", async () => {
  const cap = costCap(6);
  let inFlight = 0, peak = 0;
  const runOne = async ({ task: t, index }) => { peak = Math.max(peak, ++inFlight); await new Promise((r) => setTimeout(r, 3)); inFlight -= 1; return { task: t.name, index, correct: true, ...usd(1) }; };
  const r = await runGauge({ client: { name: "c:m" }, families: [fam("a"), fam("b"), fam("d")], instanceSeed: 1, parallel: 2, runOne, cap });
  assert.deepEqual([r.rows.length, cap.spent().amount, r.capped, r.partial, peak], [6, 6, true, false, 2]);
  const by = r.gauge.byFamily;
  assert.deepEqual([by.a.stopped, by.b.stopped, by.d.stopped, by.d.trials], ["cost", "cost", "cost", 0]);
  assert.equal(stopNote(by.a), "cost cap reached");
  const text = describeGauge(r.gauge);
  assert.match(text, /^a .*\[.*cost cap reached.*\]$/m);
  assert.match(text, /^d .*not gauged — cost cap reached/m);
  assert.deepEqual(unfinishedFamilies({ config: { gauge: { families: ["a", "b", "d"] } }, gauge: r.gauge }), [], "a planned stop, like its minutes");
  assert.equal((await runGauge({ client: { name: "c:m" }, families: [fam("a")], instanceSeed: 1, runOne })).capped, false);
});

test("a card keeps the last gauge that read a family over a later one that its cap ended first", async () => {
  const walk = (families, cap) => runGauge({ client: { name: "c:m" }, families, instanceSeed: 1, cap, runOne: async ({ task: t, index }) => ({ task: t.name, index, correct: !t.name.endsWith("3"), ...usd(1) }) });
  const [full, cut] = [await walk([fam("b")], null), await walk([fam("a"), fam("b")], costCap(1))];
  assert.deepEqual([cut.gauge.byFamily.b.trials, cut.gauge.byFamily.b.stopped], [0, "cost"]);
  const card = buildCard({ client: "c:m", gauges: [{ runId: "old", createdAt: "2026-12-01", gauge: full.gauge }, { runId: "new", createdAt: "2026-12-02", gauge: cut.gauge }] });
  assert.deepEqual(card.families.map((f) => [f.family, f.gauge.runId]), [["a", "new"], ["b", "old"]]);
  const only = buildCard({ client: "c:m", gauges: [{ runId: "new", createdAt: "2026-12-02", gauge: cut.gauge }] });
  assert.equal(only.families.find((f) => f.family === "b").gauge.stopped, "cost", "with nothing older, it says why there is no reading");
});

// ---- the queue --------------------------------------------------------------------------------

const SAVED = "saved: results/runs/r-1.json\n";
const REACHED = 'cost cap: $4.50 of $5.00 spent — reached: 9 of 20 trials completed; the run is saved as "budget" — run the rest with: node src/bench.js --replay r-1 --holes --max-cost 5\n';
const PARTIAL = 'partial: desk:b stopped answering — 4 trial(s) were not run; the run is saved as "partial"\n';

test("a queue gives a capped job no second pass past its cap: none once it was reached, what is left of it after an outage", async () => {
  const done = readOutcome({ code: 0, stdout: SAVED + REACHED });
  assert.deepEqual(done, { outcome: "done", runId: "r-1", note: "cost cap: $4.50 of $5.00 spent: stopped there, with no second pass" });
  // An outage in the same run changes nothing about the money, and its exit code is not a gate's.
  assert.deepEqual(readOutcome({ code: 2, stdout: SAVED + REACHED + PARTIAL }), done);
  assert.equal(readOutcome({ code: 1, stdout: `${SAVED}${REACHED}verdict: FAIL (exit 1)\n` }).gate, "fail");
  assert.equal(readOutcome({ code: 2, stdout: `${SAVED}${REACHED}verdict: INCOMPLETE (exit 2)\n` }).gate, "incomplete");

  const out = readOutcome({ code: 2, stdout: `${SAVED}cost cap: 1.25 EUR of 5.00 EUR spent\n${PARTIAL}` });
  assert.deepEqual([out.outcome, out.spent], ["partial", 1.25]);
  assert.deepEqual(secondPass(["bench", "--task", "health", "--clients", "desk:b", "--timeout", "900", "--max-cost", "5"], out).args, ["bench", "--replay", "r-1", "--holes", "--timeout", "900", "--max-cost", "3.75"]);
  assert.deepEqual(secondPass(["gauge", "desk:b", "--max-cost", "5"], { ...out, unfinished: ["follow"], instanceSeed: 7 }).args, ["gauge", "desk:b", "--max-cost", "3.75", "--families", "follow", "--instance-seed", "7"]);
  assert.equal(secondPass(["bench", "--max-cost", "5"], { ...out, spent: undefined }), null, "nobody knows what is left");
  // Of a flag given twice the job's command took the last, and so does what follows it.
  assert.deepEqual(secondPass(["bench", "--max-cost", "5", "--timeout", "9", "--max-cost", "2", "--timeout", "60"], out).args, ["bench", "--replay", "r-1", "--holes", "--timeout", "60", "--max-cost", "0.75"]);
  assert.deepEqual(parseGaugeArgs(secondPass(["gauge", "desk:b", "--max-cost", "5", "--max-cost", "2"], { ...out, unfinished: ["follow"] }).args.slice(1)).maxCost, 0.75);

  // Through the queue: one job, one run, and nothing queued behind it.
  const path = join(scratch, "capped-queue.json");
  const q = loadQueue(path);
  addJob(q, ["--task", "health", "--clients", "desk:b", "--max-cost", "5"]);
  saveQueue(q, path);
  const res = await runQueue({ path, run: async () => ({ code: 2, stdout: SAVED + REACHED + PARTIAL, stderr: "" }) });
  assert.deepEqual([res.ran, res.done, loadQueue(path).jobs.length], [1, 1, 1]);
});

// A queue that died left its job marked "running", and the next one started it again under its whole
// --max-cost: five dollars approved, and up to ten spent.
test("a job cut with its queue goes on under what its attempt's saved run left of the cap, stops where nothing is left, and says so where nobody knows", async () => {
  const ARGS = ["bench", "--task", "health", "--max-cost", "9", "--clients", "desk:b", "--max-cost", "5"];
  const spent = (amount, over = {}) => ({ id: "r-cut", spent: { amount, currency: "USD", unseen: 0, ...over } });
  const some = afterCut(ARGS, spent(1.25, { unseen: 2 }));
  assert.deepEqual(some.args, [...ARGS.slice(0, -1), "3.75"], "the last of a flag given twice is the one that counted");
  assert.equal(some.about, "its cut attempt (run r-cut): $1.25 of $5.00 spent (2 trial(s) gave no usage to price) — started again under the 3.75 that is left");
  for (const all of [5, 5.5]) assert.deepEqual([afterCut(ARGS, spent(all)).done, afterCut(ARGS, spent(all)).args], [true, ARGS]);
  for (const run of [null, { id: "r-old" }]) assert.deepEqual([afterCut(ARGS, run).args, /not known .*: started again under its whole --max-cost 5, which does not count that$/.test(afterCut(ARGS, run).about)], [ARGS, true]);
  assert.equal(afterCut(["bench", "--task", "health"], spent(1)), null, "no cap, nothing to say");
  // A cap that ended the attempt short of its amount, and what is left where a trial costs more than that:
  // a new attempt may always start its first trial, and would pass the amount with it.
  const costing = (...usd) => usd.map((v) => ({ cost: { usd: v } }));
  const said = (run) => { const r = afterCut(ARGS, run); return [!!r.done, r.args === ARGS, r.about.split(" — ").slice(1).join(" — ")]; };
  assert.deepEqual(said({ ...spent(4.5), status: "budget" }), [true, true, "its cost cap ended it, so it is not started again"]);
  assert.deepEqual(said({ ...spent(4, { currency: "EUR" }), status: "partial", rows: costing(1.5, 2.5, 0) }), [true, true, "another trial as dear as its dearest (2.50 EUR) would pass its cost cap, so it is not started again"]);
  assert.deepEqual(said({ ...spent(4), status: "partial", rows: [...costing(1, 1), { cost: { usd: 9, unpriced: true } }, { error: "x" }, null] }), [false, false, "started again under the 1 that is left"], "one more of the dearest just fits");

  // Through the queue: four jobs left running by a process that is gone, and the runs two of them saved.
  const dir = mkdtempSync(join(scratch, "cut-")), path = join(dir, "queue.json"), started = new Date(Date.now() - 60_000).toISOString();
  mkdirSync(join(dir, "runs"));
  const q = loadQueue(path);
  for (const n of ["part", "all", "lost", "free"]) addJob(q, ["--task", "health", "--clients", `${n}:m`, ...(n === "free" ? [] : ["--max-cost", "5"])]);
  for (const j of q.jobs) Object.assign(j, { status: "running", attempts: 1, startedAt: started });
  q.jobs[0].about = "fills r-0";
  const save = (id, queueJob, amount) => writeFileSync(join(dir, "runs", `${id}.json`), JSON.stringify({ id, status: "cancelled", finishedAt: started, config: { queueJob }, spent: { amount, currency: "USD", unseen: 0 }, rows: [] }));
  save("r-1", `q1 ${started}`, 2);
  save("r-2", `q2 ${started}`, 5);
  save("r-3", "q3 2026-01-01T00:00:00.000Z", 4); // another day's q3
  writeFileSync(join(dir, "runs", "r-4.json"), `{ "queueJob": "q3 ${started}", half a run`);
  saveQueue(q, path);
  const ran = [], events = [];
  const res = await runQueue({ path, onEvent: (e) => events.push(e), run: async (job) => {
    // What its process is told is what the file says: the attempt is found by it.
    assert.equal(job.startedAt, loadQueue(path).jobs.find((j) => j.id === job.id).startedAt);
    assert.notEqual(job.startedAt, started);
    ran.push([job.id, job.args.slice(5).join(" ")]); return { code: 0, stdout: `saved: results/runs/again-${job.id}.json\n`, stderr: "" };
  } });
  assert.deepEqual(ran.sort(), [["q1", "--max-cost 3"], ["q3", "--max-cost 5"], ["q4", ""]]);
  assert.deepEqual([res.ran, res.done], [3, 4]);
  const jobs = loadQueue(path).jobs;
  assert.deepEqual(jobs.map((j) => j.runs), [["r-1", "again-q1"], ["r-2"], ["again-q3"], ["again-q4"]]);
  assert.equal(jobs[0].about, "fills r-0; its cut attempt (run r-1): $2.00 of $5.00 spent — started again under the 3 that is left", "it outlasts the attempt, beside what a second pass is for");
  assert.match(jobs[1].note, /\(run r-2\): \$5\.00 of \$5\.00 spent — nothing is left of its cost cap, so it is not started again$/);
  assert.equal(jobs[1].about, undefined, "what the attempt came to, not what the job is for: a retry puts its own word there");
  retryJob("q2", path);
  assert.doesNotMatch(describeQueue(loadQueue(path)), /not started again/);
  assert.match(jobs[2].about, /^what its cut attempt spent is not known/);
  assert.equal(jobs[3].about, undefined);
  const over = events.find((e) => e.type === "takeover");
  assert.deepEqual([over.restarted, over.caps.map((c) => c.id)], [["q1", "q3", "q4"], ["q1", "q2", "q3"]]);
});

test("a run says which attempt of which job it is, so a queue that takes over can find it; queue run prints what became of the cap", async () => {
  const box = sandbox(), results = join(box.dir, "results");
  const job = { id: "q7", attempts: 1, startedAt: new Date().toISOString(), args: ["bench", ...REASON, "--clients", "fake:m", "--count", "2", "--max-cost", "3"] };
  const env = { PATH: process.env.PATH, HOME: box.dir, BENCH_ENV_FILE: "", RESULTS_DIR: results, LOCAL_ENDPOINTS: `fake=http://127.0.0.1:${port}/v1`, PRICES_FILE: join(box.dir, "prices.json") };
  const ended = await spawnJob(job, { env, logDir: join(box.dir, "logs") });
  assert.equal(ended.code, 0, ended.stderr);
  const [id] = box.runs().map((f) => f.replace(/\.json$/, ""));
  assert.equal(savedByAttempt(job, join(results, "runs"))?.id, id);
  assert.equal(savedByAttempt({ ...job, startedAt: new Date(Date.now() + 5).toISOString() }, join(results, "runs")), null, "another attempt at the same job");
  assert.equal(savedByAttempt(job, join(box.dir, "nowhere")), null);
  const gauge = await box.node(CLI, ["gauge", "fake:m", "--families", "wordmath", "--mode", "noHarness", "--no-preflight", "--trials", "2"], { BENCH_QUEUE_JOB: "q8 then" });
  assert.equal(gauge.run.config.queueJob, "q8 then");
  assert.equal((await box.node(BENCH, [...REASON, "--clients", "fake:m"])).run.config.queueJob, undefined);

  // The queue died before it heard of that run.
  const path = join(results, "queue.json");
  saveQueue({ jobs: [{ ...job, status: "running", runs: [] }], stop: false, next: 8 }, path);
  const out = [];
  assert.equal(await queueCommand(["run"], { path, env: {}, log: (s) => out.push(s), error: (s) => out.push(s), signals: { on() {}, off() {} }, run: async (j) => ({ code: 0, stdout: `ran ${j.args.at(-1)}`, stderr: "" }) }), 0, out.join("\n"));
  assert.match(out.join("\n"), new RegExp(`a queue that ran this before stopped mid-job: 1 job\\(s\\) it left running start again\n +q7: its cut attempt \\(run ${id}\\): \\$2\\.00 of \\$3\\.00 spent — started again under the 1 that is left`));
});

test("a job that is over with its cut attempt still answers for the gate of the run that attempt saved", async () => {
  const started = new Date(Date.now() - 60_000).toISOString();
  for (const [gates, gate, code] of [[{ verdict: "fail", exitCode: 1 }, "fail", 1], [{ verdict: "incomplete", exitCode: 2 }, "incomplete", 2], [{ verdict: "pass", exitCode: 0 }, undefined, 0], [undefined, undefined, 0]]) {
    const dir = mkdtempSync(join(scratch, "cut-gate-")), path = join(dir, "queue.json");
    mkdirSync(join(dir, "runs"));
    writeFileSync(join(dir, "runs", "r-1.json"), JSON.stringify({ id: "r-1", status: "budget", finishedAt: started, config: { queueJob: `q1 ${started}` }, spent: { amount: 4, currency: "USD", unseen: 0 }, gates, rows: [] }));
    saveQueue({ jobs: [{ id: "q1", args: ["bench", "--task", "health", "--clients", "desk:b", "--gate", "overall >= 90", "--max-cost", "5"], status: "running", attempts: 1, startedAt: started, runs: [] }], stop: false, next: 2 }, path);
    const out = [];
    const exit = await queueCommand(["run"], { path, env: {}, log: (s) => out.push(s), error: (s) => out.push(s), signals: { on() {}, off() {} }, run: async () => assert.fail("started again") });
    assert.deepEqual([exit, loadQueue(path).jobs[0].gate, loadQueue(path).jobs[0].status], [code, gate, "done"], out.join("\n"));
    assert.equal(/with a failed gate/.test(out.join("\n")), gate === "fail");
  }
});

test("queue add takes a gauge line with a limit of its own", async () => {
  const path = join(scratch, "gauge-queue.json");
  const err = [];
  assert.equal(await queueCommand(["add", "gauge", "local:a", "--families", "needle", "--timeout", "900"], { path, env: {}, log: () => {}, error: (s) => err.push(s) }), 0, err.join("\n"));
  const [job] = loadQueue(path).jobs;
  assert.deepEqual(job.args, ["gauge", "local:a", "--families", "needle", "--timeout", "900"]);
});

// ---- a bare local provider, and the model lists -------------------------------------------------

test("a bare local provider is the models its server lists, the registry's picks first, each under the treatment named; one that cannot be read is said, never guessed", async () => {
  registerLocalEndpoints({ limbench: "http://127.0.0.1:9/v1/chat/completions" });
  const own = PROVIDERS.local.models[1];
  const asked = [];
  const list = async (provider) => { asked.push(provider); return provider === "local" ? ["zeta:1b", own] : null; };
  const r = await expandServed("local,openai:gpt-4o-mini, local@skill:preload,limbench,openai", { list });
  assert.deepEqual(r.spec, [`local:${own}`, "local:zeta:1b", "openai:gpt-4o-mini", `local:${own}@skill:preload`, "local:zeta:1b@skill:preload", "openai"], "a hosted provider's bare name stays its curated defaults");
  assert.deepEqual(asked, ["local", "limbench"], "a server is asked once");
  assert.deepEqual(r.unread.map((u) => u.spec), ["limbench"]);
  assert.match(r.unread[0].why, /could not be read from http:\/\/127\.0\.0\.1:9\/v1\/models .*name a model: limbench:<model>/);
  assert.deepEqual((await expandServed([{ provider: "local", model: "m" }, "local:a", "local@nonsense"], { list })).spec, [{ provider: "local", model: "m" }, "local:a", "local@nonsense"], "nothing else is touched");
});

test("a research model is no search model", () => {
  const ids = ["magistral-research-1", "Research-LM", "gpt-4o-search-preview", "websearch-1", "o4-mini-deep-research"];
  assert.deepEqual(offeredModels("mistral", ids), ["magistral-research-1", "Research-LM"]);
});

// ---- the commands -------------------------------------------------------------------------------

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BENCH = join(root, "src/bench.js"), CLI = join(root, "src/cli.js");

// One server that is a model, a judge and the webserver's /health: `m`, `n` answer `reason` after
// `delays[model]` ms, `judge` grades 1. Each trial's usage is 60 tokens, a dollar at the prices below.
const delays = {};
const models = { ids: ["m", "n", "judge"] };
const srv = createServer(async (req, res) => {
  const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.url === "/health") return json({ status: "ok", uptimeSec: 7200, timestamp: new Date().toISOString() });
  if (req.url.endsWith("/models")) return json({ data: models.ids.map((id) => ({ id })) });
  let body = ""; for await (const c of req) body += c;
  const { model } = JSON.parse(body);
  await new Promise((r) => setTimeout(r, delays[model] ?? 0));
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: model === "judge" ? '{"score": 1, "reason": "fine"}' : "1. 56\n2. 8\n3. Thursday" }, finish_reason: "stop" }] })}\n\n`);
  return res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\ndata: [DONE]\n\n`);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
after(() => { srv.closeAllConnections?.(); srv.close(); });

const price = (rate, currency = "USD") => ({ input: rate, output: rate, per: 60, currency, asOf: "2026-01-01" });
let boxes = 0;
function sandbox() {
  const dir = join(scratch, `box-${++boxes}`);
  mkdirSync(join(dir, "results", "runs"), { recursive: true });
  writeFileSync(join(dir, "prices.json"), JSON.stringify({ "fake:m": price(1), "fake:n": price(1, "EUR"), "free:*": price(0), "gone:*": price(0) }));
  const at = `http://127.0.0.1:${port}/v1`;
  const env = { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: join(dir, "results"), LOCAL_ENDPOINTS: `fake=${at};free=${at};gone=http://127.0.0.1:9/v1`, OLLAMA_BASE_URL: at, SUT_PORT: String(port), PRICES_FILE: join(dir, "prices.json") };
  const runs = () => readdirSync(join(dir, "results", "runs")).filter((f) => f.endsWith(".json")).sort();
  const readRun = (id) => JSON.parse(readFileSync(join(dir, "results", "runs", `${id}.json`), "utf8"));
  const node = (script, args, extra = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: dir, env: { ...env, ...extra } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => { const id = out.match(/^saved: results\/runs\/(\S+)\.json/m)?.[1] ?? null; resolve({ code, out, err, id, run: id ? readRun(id) : null }); });
  });
  return { dir, runs, readRun, node, save: (run) => writeFileSync(join(dir, "results", "runs", `${run.id}.json`), JSON.stringify(run)) };
}
const REASON = ["--task", "reason", "--modes", "noHarness", "--no-preflight"];

test("--timeout is the run's own: recorded per client with or without the flag, shown where it is not the default, and taken by a replay unless the flag or the environment says otherwise", async () => {
  const box = sandbox();
  const plain = await box.node(BENCH, [...REASON, "--clients", "fake:m"]);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual(plain.run.config.limits, { "fake:m": 300_000 });
  assert.doesNotMatch(plain.out, /^limit/m);
  assert.doesNotMatch((await box.node(CLI, ["show", plain.id])).out, /time limit/);

  const long = await box.node(CLI, ["bench", ...REASON, "--clients", "fake:m,fake:m@abstain", "--timeout", "900"], { BENCH_TIMEOUT_MS: "1000" });
  assert.equal(long.code, 0, long.err);
  assert.deepEqual(long.run.config.limits, { "fake:m": 900_000, "fake:m@abstain": 900_000 }, "over the environment's");
  assert.match(long.out, /^limit {2}900 s a request \(default 300 s\) for fake:m, fake:m@abstain$/m);
  assert.match((await box.node(CLI, ["show", long.id])).out, /^run .*\ntime limit: 900 s a request \(default 300 s\) for fake:m, fake:m@abstain$/m);

  const replay = (args, extra) => box.node(CLI, ["replay", long.id, "--clients", "fake:m", "--no-preflight", ...args], extra).then((r) => { assert.equal(r.code, 0, r.err); return r.run.config.limits["fake:m"]; });
  assert.equal(await replay([]), 900_000);
  assert.equal(await replay([], { BENCH_TIMEOUT_MS: "450000" }), 450_000);
  assert.equal(await replay(["--timeout", "20"], { BENCH_TIMEOUT_MS: "450000" }), 20_000);
});

test("a request over --timeout is cut there, the advice names the flag, and a fill under a longer one closes the hole; the judge keeps a limit of its own", async () => {
  const box = sandbox();
  delays.m = 700;
  try {
    const late = await box.node(BENCH, [...REASON, "--clients", "fake:m", "--timeout", "0.2"]);
    assert.equal(late.run.rows[0].error, "fake:m: request timed out after 200 ms");
    assert.match(late.out, new RegExp(`longer limit with: node src/bench.js --replay ${late.id} --holes --timeout <seconds>`));
    // A fill that says nothing takes the limit its parent recorded.
    const again = await box.node(BENCH, ["--replay", late.id, "--holes", "--no-preflight"]);
    assert.deepEqual([again.run.config.limits, again.run.rows[0].errorKind], [{ "fake:m": 200 }, "timeout"]);
    const fill = await box.node(BENCH, ["--replay", late.id, "--holes", "--no-preflight", "--timeout", "30"]);
    assert.deepEqual([fill.run.parent, fill.run.rows[0].error], [{ id: late.id, kind: "fill" }, null]);
  } finally { delete delays.m; }

  delays.judge = 900;
  try {
    const judged = await box.node(BENCH, ["--task", "explain", "--modes", "noHarness", "--clients", "fake:m", "--judge", "fake:judge", "--timeout", "0.5", "--no-preflight"]);
    assert.deepEqual([judged.run.rows[0].error, judged.run.rows[0].judgeScore], [null, 1], "a judge slower than the run's limit still grades");
  } finally { delete delays.judge; }
});

test("--max-cost ends a run as 'budget' with the time box's exit code; its fill runs the rest under a cap of its own, and cli holes lists it", async () => {
  const box = sandbox();
  const r = await box.node(BENCH, [...REASON, "--clients", "fake:m", "--count", "7", "--parallel", "3", "--max-cost", "3"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.run.status, r.run.rows.length, r.run.config.maxCost, r.run.spent], ["budget", 3, 3, { amount: 3, currency: "USD", unseen: 0 }]);
  assert.deepEqual(r.run.progress, { completed: 3, total: 7 }, "a run cut short says what it set out to do: a replay of it is seven trials, not three");
  const fill = `node src/bench.js --replay ${r.id} --holes --max-cost 3`;
  assert.equal(fillCommand(r.id, { maxCost: 3 }), fill);
  assert.ok(r.out.includes(`cost cap: $3.00 of $3.00 spent — reached: 3 of 7 trials completed; the run is saved as "budget" — run the rest with: ${fill}\n  the cap does not see a judge's calls`), r.out);
  assert.ok(r.run.warnings.includes(`cost cap reached ($3.00 of $3.00 spent): 3 of 7 trials completed — run the rest with: ${fill}`));
  assert.match((await box.node(CLI, ["show", r.id])).out, /^run \S+ · cli · budget · .*\ncost cap: \$3\.00 of \$3\.00 spent$/m);
  const holes = await box.node(CLI, ["holes", "--client", "fake:m", "--task", "reason", "--mode", "noHarness", "--fill"]);
  assert.match(holes.out, new RegExp(`${r.id} {2}budget +4 hole\\(s\\): 4 not run`));
  assert.ok(holes.out.split("\n").includes(fill), holes.out);

  // The rest fits under the next cap: done, and it says what it cost.
  const rest = await box.node(BENCH, ["--replay", r.id, "--holes", "--no-preflight", "--max-cost", "4"]);
  assert.deepEqual([rest.code, rest.run.status, rest.run.rows.map((x) => x.index).sort()], [0, "done", [4, 5, 6, 7]]);
  assert.match(rest.out, /^cost cap: \$4\.00 of \$4\.00 spent$/m);
  // A replay is asked its own price: the parent's cap is not taken over in silence.
  const plain = await box.node(BENCH, ["--replay", r.id, "--no-preflight", "--count", "4"]);
  assert.deepEqual([plain.run.config.maxCost, plain.run.spent, plain.run.rows.length], [null, undefined, 4]);
  // Short of its amount it says why, in the run's warnings as in the closing line.
  const short = await box.node(BENCH, [...REASON, "--clients", "fake:m", "--count", "4", "--max-cost", "2.5"]);
  const why = "$2.00 of $2.50 spent, and another trial as dear as the dearest so far ($1.00) would pass it";
  assert.ok(short.out.includes(`cost cap: ${why} — reached: 2 of 4`), short.out);
  assert.ok(short.run.warnings.some((w) => w.startsWith(`cost cap reached (${why}): 2 of 4`)));
  // An endpoint that went down in the same run: the cap names the ending, every line says so, and exit 2 is the outage's.
  const both = await box.node(BENCH, [...REASON, "--clients", "gone:m,fake:m", "--count", "5", "--max-cost", "3", "--endpoint-waits", "0"]);
  assert.deepEqual([both.code, both.run.status, both.run.rows.length], [2, "budget", 6], both.out);
  assert.match(both.out, /^partial: gone:m stopped answering — 1 trial\(s\) were not run; the run is saved as "budget"$/m);
  assert.equal(readOutcome({ code: both.code, stdout: both.out, stderr: both.err }).outcome, "done");
  // A gate still speaks, as over a run its time box cut.
  const gated = await box.node(BENCH, [...REASON, "--clients", "fake:m", "--count", "4", "--max-cost", "2", "--gate", "reason@noHarness >= 50", "--min-trials", "4"]);
  assert.deepEqual([gated.code, gated.run.status, gated.run.gates.verdict], [2, "budget", "incomplete"]);
});

test("the line that runs a run's holes keeps the --timeout it was given, over the environment's, wherever it is printed", async () => {
  const box = sandbox();
  const env = { BENCH_TIMEOUT_MS: "300000" };
  const r = await box.node(BENCH, [...REASON, "--clients", "fake:m", "--count", "3", "--timeout", "900", "--max-cost", "1"], env);
  const fill = `node src/bench.js --replay ${r.id} --holes --timeout 900 --max-cost 1`;
  assert.equal(r.run.config.timeoutSec, 900);
  assert.ok(r.out.includes(`run the rest with: ${fill}\n`), r.out);
  const holes = await box.node(CLI, ["holes", "--client", "fake:m", "--task", "reason", "--mode", "noHarness", "--fill"]);
  assert.ok(holes.out.split("\n").includes(fill), holes.out);
  const pasted = await box.node(BENCH, [...fill.split(" ").slice(2), "--no-preflight"], env);
  assert.deepEqual(pasted.run.config.limits, { "fake:m": 900_000 });
  const plain = await box.node(BENCH, [...REASON, "--clients", "fake:m"], env);
  assert.equal(plain.run.config.timeoutSec, undefined, "the environment's is no flag");
});

test("--max-cost is refused by name before anything runs, on bench and on gauge", async () => {
  const box = sandbox();
  const cases = [
    [["--clients", "fake:m,fake:judge", "--max-cost", "5"], /--max-cost cannot hold for fake:judge: no price in .*prices\.json/],
    [["--clients", "fake:m,fake:n", "--max-cost", "5"], /priced in 2: fake:m in USD, fake:n in EUR/],
    [["--clients", "fake:m", "--max-cost", "nothing"], /--max-cost takes a number above 0/],
  ];
  for (const [args, why] of cases) {
    const r = await box.node(BENCH, [...REASON, ...args]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, why);
  }
  const g = await box.node(CLI, ["gauge", "fake:judge", "--families", "wordmath", "--mode", "noHarness", "--no-preflight", "--max-cost", "5"]);
  assert.equal(g.code, 1);
  assert.match(g.err, /--max-cost cannot hold for fake:judge/);
  assert.deepEqual(box.runs(), []);
  const free = await box.node(BENCH, [...REASON, "--clients", "free:m", "--count", "3", "--max-cost", "0.01"]);
  assert.deepEqual([free.code, free.run.status, free.run.rows.length], [0, "done", 3]);
});

test("a gauge under both limits: the cap ends its walk, the run is a 'budget' run with exit 0, and the line that walks it again keeps the limit", async () => {
  const box = sandbox();
  const r = await box.node(CLI, ["gauge", "fake:m", "--families", "wordmath", "--mode", "noHarness", "--instance-seed", "7", "--no-preflight", "--timeout", "900", "--max-cost", "3"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.run.status, r.run.rows.length, r.run.gauge.byFamily.wordmath.stopped, r.run.spent.amount], ["budget", 3, "cost", 3]);
  assert.deepEqual([r.run.config.limits, r.run.config.gauge.timeoutSec, r.run.config.maxCost], [{ "fake:m": 900_000 }, 900, 3]);
  assert.match(r.out, /^wordmath .*\[cost cap reached\]$/m);
  assert.match(r.out, /^cost cap: \$3\.00 of \$3\.00 spent — reached: it ended the walk of wordmath; the run is saved as "budget"$/m);
  assert.ok(r.run.warnings.includes("wordmath: the cost cap ended the walk after 3 trial(s) ($3.00 of $3.00 spent)"));
  assert.match(gaugeCommand(r.run), / --timeout 900$/);
  assert.equal(readOutcome({ code: r.code, stdout: r.out }).outcome, "done");
});

test("--clients local runs what the daemon lists now, and fails by name when it cannot be read", async () => {
  const box = sandbox();
  models.ids = ["m", "n"];
  try {
    const r = await box.node(BENCH, [...REASON, "--clients", "local"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.run.config.clients, r.run.config.requestedClients], [["local:m", "local:n"], ["local"]]);
    assert.match(r.out, /^clients {2}local is 2 models on its server now: m, n$/m);
    const several = await box.node(CLI, ["gauge", "fake", "--families", "wordmath", "--no-preflight"]);
    assert.equal(several.code, 1);
    assert.match(several.err, /"fake" resolves to 2 \(fake:m, fake:n\)/);
  } finally { models.ids = ["m", "n", "judge"]; }
  const dead = await box.node(BENCH, [...REASON, "--clients", "local"], { OLLAMA_BASE_URL: "http://127.0.0.1:9" });
  assert.equal(dead.code, 1);
  assert.match(dead.err, /local: its model list could not be read from http:\/\/127\.0\.0\.1:9\/v1\/models/);
  const gauge = await box.node(CLI, ["gauge", "gone", "--no-preflight"]);
  assert.equal(gauge.code, 1);
  // To a queue it is the outage a preflight would have met: the job waits for the server, as it does then.
  for (const r of [dead, gauge]) assert.match(JSON.stringify(readOutcome({ code: r.code, stdout: r.out, stderr: r.err })), /^\{"outcome":"refused","runId":null,"note":".*its model list could not be read from /);
  const other = await box.node(BENCH, [...REASON, "--clients", "fake:judge,gone", "--skip-missing", "--max-cost", "1"]);
  assert.deepEqual([other.code, readOutcome({ code: other.code, stdout: other.out, stderr: other.err }).outcome], [1, "failed"], "a remark on the way is not what ended it");
  const without = await box.node(BENCH, [...REASON, "--clients", "fake:m,gone", "--skip-missing"]);
  assert.deepEqual([without.code, without.run.config.clients], [0, ["fake:m"]]);
  assert.ok(without.run.warnings.some((w) => /^client not run — gone: its model list could not be read/.test(w)));
});

test("aggregate with no client named runs what each local server lists now, not the list in the registry, and says which could not be read", async () => {
  const box = sandbox();
  models.ids = ["m", "n"];
  try {
    const r = await box.node(CLI, ["aggregate", ...REASON, "--gate", "errors <= 0"]);
    assert.deepEqual(r.run.config.clients, ["local:m", "local:n", "fake:m", "fake:n", "free:m", "free:n"], r.err);
    assert.match(r.out, /^clients {2}local is 2 models on its server now: m, n$/m);
    assert.match(r.out, /^clients {2}local:m, .*\(every configured model; name some with --clients\)$/m);
    assert.match(r.err, /^client not run — gone: its model list could not be read from http:\/\/127\.0\.0\.1:9\/v1\/models/m);
    assert.ok(r.run.warnings.some((w) => /^client not run — gone: /.test(w)));
    // It was asked for with the rest, so a gate over the run does not pass without it.
    assert.deepEqual([r.run.config.requestedClients, r.run.gates.verdict, r.code], [["local", "fake", "free", "gone"], "incomplete", 2]);
  } finally { models.ids = ["m", "n", "judge"]; }
  // Nothing answers at all: no run of ids that may not be there, and to a queue an outage to wait out.
  const dead = await box.node(CLI, ["aggregate", ...REASON], { OLLAMA_BASE_URL: "http://127.0.0.1:9", LOCAL_ENDPOINTS: "" });
  assert.equal(dead.code, 1);
  assert.match(dead.err, /no client resolved — local: its model list could not be read from /);
  assert.equal(readOutcome({ code: dead.code, stdout: dead.out, stderr: dead.err }).outcome, "refused");
});
