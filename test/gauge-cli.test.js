// `cli gauge` end to end: gaugeMain in this process, against a fake OpenAI-compatible endpoint on an
// ephemeral port standing in for a model, RESULTS_DIR in a temp directory. No hosted route is asked
// anything (the keys the shell exports are deleted before the providers load), no daemon and no
// webserver: the walks are over wordmath, which has neither tools nor a server behind it, and the
// fake reads each prompt against the instances minted here, so it passes or misses by level.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";

const dir = mkdtempSync(join(tmpdir(), "gauge-cli-"));
process.env.RESULTS_DIR = dir;
process.env.BENCH_JUDGE = "";
for (const k of Object.keys(process.env)) if (/_API_KEY$/.test(k)) delete process.env[k];

// ---- a model that is not one -----------------------------------------------------------------
// `behave({ level, index, answer, n })` says what the n-th trial request gets: "pass" (the right
// number), "miss" (a wrong one), "drop" (the socket closed: a transport error) or { status, body }
// (a refusal). A request that is no trial — the preflight's ping — is answered "OK".
const PROMPTS = new Map(); // prompt → { level, index, answer }
const model = { behave: () => "pass", trials: [], n: 0 };
function fakeEndpoint() {
  const srv = createServer(async (req, res) => {
    if (req.url.endsWith("/models")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "m" }] })); }
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    const prompt = String(json.messages?.at(-1)?.content ?? "");
    const info = PROMPTS.get(prompt) ?? null;
    let text = "OK";
    if (info) {
      model.trials.push(`${info.level}#${info.index}`);
      const how = model.behave({ ...info, n: ++model.n });
      if (how === "drop") return req.socket.destroy();
      if (typeof how === "object") { res.writeHead(how.status, { "Content-Type": "application/json" }); return res.end(JSON.stringify(how.body)); }
      text = `answer: ${how === "pass" ? info.answer : info.answer + 1}`;
    }
    if (!json.stream) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })); }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n`);
    return res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}
const endpoint = await fakeEndpoint();
const closed = await fakeEndpoint();
const deadPort = closed.address().port;
await new Promise((r) => closed.close(r)); // a port nothing answers on
// Should anything here ever ask for the webserver or the daemon, it asks nobody.
process.env.SUT_PORT = String(deadPort);
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${deadPort}/v1`;

const { registerLocalEndpoints } = await import("../src/providers/index.js");
registerLocalEndpoints({ fakeg: `http://127.0.0.1:${endpoint.address().port}/v1/chat/completions`, deadg: `http://127.0.0.1:${deadPort}/v1/chat/completions` });
const { gaugeMain, parseGaugeArgs, chooseFamilies, resolveStart } = await import("../src/gauge-cli.js");
const { gaugeCommand, describeGauge, rereadGauge } = await import("../src/gauge.js");
const { families, getTask } = await import("../src/tasks/registry.js");
const { seedFor } = await import("../src/tasks/gen.js");
const { trialKey, compareRows } = await import("../src/runner.js");

after(() => { endpoint.closeAllConnections?.(); endpoint.close(); rmSync(dir, { recursive: true, force: true }); });

// Every wordmath instance a walk on instance seed 7 can meet, by its prompt.
const SEED = 7;
const wordmath = families().find((f) => f.family === "wordmath");
for (const level of wordmath.ladder) {
  const task = wordmath.taskFor(level);
  for (let index = 1; index <= 16; index++) {
    const ctx = await task.setup({ mode: "noHarness", index, seed: seedFor(SEED, task.name, index), client: { name: "fakeg:m", model: "m" } });
    PROMPTS.set(task.noHarness.prompt(ctx), { level, index, answer: ctx.answer });
  }
}

const runFiles = () => (existsSync(join(dir, "runs")) ? readdirSync(join(dir, "runs")).filter((f) => f.endsWith(".json")) : []);
const readRun = (id) => JSON.parse(readFileSync(join(dir, "runs", `${id}.json`), "utf8"));
// One gauge command: its exit code, what it printed, and the run it saved (if it saved one).
async function gauge(args, { behave = () => "pass", signals = undefined } = {}) {
  Object.assign(model, { behave, trials: [], n: 0 });
  const before = new Set(runFiles());
  const out = [], err = [];
  const code = await gaugeMain(args, { log: (s) => out.push(String(s)), error: (s) => err.push(String(s)), ...(signals ? { signals } : {}) });
  const made = runFiles().filter((f) => !before.has(f));
  return { code, out: out.join("\n"), err: err.join("\n"), run: made.length ? readRun(made[0].replace(/\.json$/, "")) : null, asked: [...model.trials] };
}
const WALK = ["fakeg:m", "--families", "wordmath", "--mode", "noHarness", "--instance-seed", String(SEED), "--no-preflight"];

test("parseGaugeArgs: a flag it does not know, a flag without its value and a number that is not one are errors; a family named twice is one", () => {
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--famlies", "wordmath"]), /unknown flag --famlies/);
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--families"]), /--families needs a value/);
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--trials", "1"]), /--trials must be a whole number of at least 2, got "1"/);
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--budget", "soon"]), /--budget must be a number/);
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--start", "wordmath"]), /--start takes family=level pairs, got "wordmath"/);
  assert.throws(() => parseGaugeArgs(["fakeg:m", "--start", "wordmath=4=5"]), /--start takes family=level pairs/);
  assert.deepEqual(parseGaugeArgs(["fakeg:m", "--families", "wordmath, lineup,wordmath"]).families, ["wordmath", "lineup"]);
  // A start level is kept as written: the families chosen say what it names.
  assert.deepEqual(parseGaugeArgs(["fakeg:m", "--start", "needle=16k,wordmath=4"]).start, { needle: "16k", wordmath: "4" });
  const a = parseGaugeArgs(["fakeg:m", "--mode", "noHarness", "--trials", "12", "--reversals", "3", "--instance-seed", "7", "--temperature", "0", "--json", "--no-save"]);
  assert.deepEqual([a._, a.mode, a.trials, a.reversals, a.instanceSeed, a.temperature, a.json, a.noSave], [["fakeg:m"], "noHarness", 12, 3, 7, 0, true, true]);
});

test("chooseFamilies and resolveStart: each family once and only with a spec for the mode; a start level must be a rung of a family being walked", () => {
  const all = families();
  const pick = chooseFamilies(all, { names: ["wordmath", "wordmath", "nosuch", "restock"], mode: "noHarness" });
  assert.deepEqual(pick.chosen.map((f) => f.family), ["wordmath", "restock"]);
  assert.match(pick.skipped.find((s) => s.family === "nosuch").why, /no such family — one of .*wordmath/);
  assert.equal(chooseFamilies(all, { names: ["all"], mode: "harness" }).chosen.length, new Set(all.filter((f) => f.ladder.length > 1).map((f) => f.family)).size);
  // A family with no spec for the mode, and one a harness arm cannot run, are skipped with the reason.
  assert.match(chooseFamilies(all, { names: ["logicgrid"], mode: "toolOnly" }).skipped[0].why, /declares no toolOnly spec/);
  assert.match(chooseFamilies(all, { names: ["dialogue"], mode: "harness", arm: true }).skipped[0].why, /scripted turns/);

  const chosen = all.filter((f) => ["wordmath", "needle"].includes(f.family));
  assert.deepEqual(resolveStart({ wordmath: "4", needle: "16k" }, chosen), { start: { wordmath: 4, needle: 16000 }, problems: [] });
  assert.deepEqual(resolveStart({ needle: "16000" }, chosen).start, { needle: 16000 }, "tokens work too");
  assert.deepEqual(resolveStart(undefined, chosen), { start: {}, problems: [] });
  const off = resolveStart({ wordmath: "7", wordmth: "4", needle: "20k" }, chosen);
  assert.deepEqual(off.start, {});
  assert.match(off.problems[0], /^--start wordmath=7: 7 is not on wordmath's ladder \(2 3 4 5 6 8 10 12\)$/);
  assert.match(off.problems[1], /^--start wordmth=4: wordmth is not a family this gauge walks \(.*wordmath.*\)$/);
  assert.match(off.problems[2], /^--start needle=20k: 20k is not on needle's ladder \(4k 8k 16k 32k 64k 100k\)$/);
});

test("gauge refuses what it cannot place before anything runs: a stray word, a start level off the ladder, an unknown family or mode", async () => {
  // `gauge <client> wordmath` — --families forgotten — used to walk every family.
  const stray = await gauge(["fakeg:m", "wordmath", "--mode", "noHarness", "--no-preflight"]);
  assert.equal(stray.code, 1);
  assert.match(stray.err, /^unexpected argument "wordmath" — a gauge takes one client; did you mean --families wordmath\?/);
  assert.match(stray.err, /usage: node src\/cli\.js gauge/);
  const two = await gauge(["fakeg:m", "another:m", "--no-preflight"]);
  assert.equal(two.code, 1);
  assert.match(two.err, /^unexpected argument "another:m" — a gauge takes one client\n/);
  // A start level that is no rung, and a start for a family that is not walked, used to be dropped without a word.
  const offLadder = await gauge([...WALK, "--start", "wordmath=7"]);
  assert.equal(offLadder.code, 1);
  assert.match(offLadder.err, /--start wordmath=7: 7 is not on wordmath's ladder \(2 3 4 5 6 8 10 12\)/);
  const typo = await gauge([...WALK, "--start", "wordmth=4"]);
  assert.equal(typo.code, 1);
  assert.match(typo.err, /--start wordmth=4: wordmth is not a family this gauge walks \(wordmath\)/);
  const family = await gauge(["fakeg:m", "--families", "wordmth", "--no-preflight"]);
  assert.equal(family.code, 1);
  assert.match(family.err, /--families wordmth: no such family/);
  const mode = await gauge(["fakeg:m", "--families", "wordmath", "--mode", "harnes", "--no-preflight"]);
  assert.equal(mode.code, 1);
  assert.match(mode.err, /--mode must be one of .*harness.*got "harnes"/);
  const flag = await gauge(["fakeg:m", "--famlies", "wordmath"]);
  assert.equal(flag.code, 1);
  assert.match(flag.err, /unknown flag --famlies/);
  const none = await gauge(["nowhere:m", "--families", "wordmath", "--no-preflight"]);
  assert.equal(none.code, 1);
  assert.match(none.err, /no client resolved for "nowhere:m"/);
  for (const r of [stray, two, offLadder, typo, family, mode, flag, none]) assert.deepEqual([r.asked, r.run], [[], null], "no trial ran and no run was saved");
  // The preflight says no when the endpoint is not there: exit 2, nothing saved.
  const dead = await gauge(["deadg:m", "--families", "wordmath", "--mode", "noHarness"]);
  assert.equal(dead.code, 2);
  assert.match(dead.err, /^not started — something this run needs is not answering:/);
  assert.equal(dead.run, null);
  // --list is the ladders: every range starts at a level whose question is well posed.
  const list = await gauge(["--list"]);
  assert.equal(list.code, 0);
  assert.match(list.out, /^tally +20 40 60 100 150 200 +20 60 +20–300$/m);
  assert.match(list.out, /^follow +2 3 4 6 8 10 12 +3 6 +2–16$/m);
});

test("a clean gauge: exit 0, a run saved with the walk as its plan, the settings to walk it again, and every row tagged", async () => {
  const r = await gauge(WALK.filter((a) => a !== "--no-preflight"), { behave: ({ level }) => (level <= 5 ? "pass" : "miss") });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ready {2}fakeg:m: /m, "the preflight asked the endpoint first");
  assert.deepEqual(r.asked, ["5#1", "5#2", "6#1", "5#3", "5#4", "6#2", "5#5", "5#6"]);
  assert.match(r.out, /^walk {2}wordmath: 2 3 4 5 6 8 10 12$/m);
  assert.match(r.out, /^PASS {2}wordmath5 /m);
  assert.match(r.out, /^FAIL {2}wordmath6 /m);
  assert.match(r.out, /^gauge {2}fakeg:m · noHarness · instances #7 · /m);
  assert.match(r.out, /^wordmath {2}2 3 4 … 10 12 +breaks at 5\.6 \(5\.2–6\.4\) +5 +6 +8 {2}\S+$/m);
  assert.match(r.out, new RegExp(`^saved: results/runs/${r.run.id}\\.json`, "m"));
  assert.doesNotMatch(r.out, /^(partial|interrupted):/m);

  const run = r.run;
  assert.equal(run.status, "done");
  assert.deepEqual([run.config.tasks, run.config.modes, run.config.clients, run.config.instanceSeed], [["wordmath5", "wordmath6"], ["noHarness"], ["fakeg:m"], 7]);
  assert.deepEqual(run.config.gauge, { up: 2, maxTrials: 16, maxReversals: 4, edge: 4, families: ["wordmath"], budgetMin: null });
  assert.equal(run.config.count, 6, "the highest trial index a level reached, as before");
  assert.equal(run.config.only, undefined);
  // The plan is the walk: its trials, once each, in the order they ran — not levels × count.
  assert.deepEqual(run.planned, ["wordmath5|noHarness|fakeg:m|1", "wordmath5|noHarness|fakeg:m|2", "wordmath6|noHarness|fakeg:m|1", "wordmath5|noHarness|fakeg:m|3", "wordmath5|noHarness|fakeg:m|4", "wordmath6|noHarness|fakeg:m|2", "wordmath5|noHarness|fakeg:m|5", "wordmath5|noHarness|fakeg:m|6"]);
  assert.deepEqual(run.planned, run.rows.map(trialKey));
  assert.ok(run.planned.length < run.config.tasks.length * run.config.count, "fewer than the rectangle a matrix reader would plan");
  assert.ok(run.rows.every((row) => row.gauge.family === "wordmath" && row.gauge.counted === true && row.error === null));
  assert.deepEqual(run.rows.map((row) => [row.gauge.level, row.gauge.visit, row.index, row.correct]).slice(0, 3), [[5, 1, 1, true], [5, 2, 2, true], [6, 1, 1, false]]);
  assert.deepEqual(run.rows.map((row) => row.seed), run.rows.map((row) => seedFor(7, row.task, row.index)));
  assert.equal(run.progress.completed, 8);
  assert.deepEqual(run.summary.curves.wordmath.levels, [5, 6]);
  const f = run.gauge.byFamily.wordmath;
  assert.deepEqual([f.stopped, f.position, f.cleared, f.failed, f.trials, f.lost], ["reversals", "on", 5, 6, 8, 0]);
  // The saved reading is the one a later surface computes from the walk, and the line walks it again.
  assert.equal(describeGauge(rereadGauge(run.gauge)), describeGauge(run.gauge));
  assert.equal(gaugeCommand(run), "node src/cli.js gauge fakeg:m --families wordmath --mode noHarness --instance-seed 7 --trials 16");
  assert.equal(getTask("wordmath5").name, run.config.tasks[0]);

  // --no-save runs the same walk and writes nothing; --start begins on the rung named, in the family's own spelling.
  const quiet = await gauge([...WALK, "--no-save", "--start", "wordmath=8", "--trials", "4"], { behave: ({ level }) => (level <= 5 ? "pass" : "miss") });
  assert.equal(quiet.code, 0);
  assert.equal(quiet.run, null);
  assert.deepEqual(quiet.asked, ["8#1", "6#1", "5#1", "5#2"]);
  assert.match(quiet.out, /breaks at 5\.\d/);
  assert.doesNotMatch(quiet.out, /saved:/);
});

test("an endpoint that stops answering: the lost trial is tried three times, the run is saved partial with exit 2, and the closing line names the family to walk again", async () => {
  const r = await gauge(WALK, { behave: ({ n }) => (n <= 2 ? "pass" : "drop") });
  assert.equal(r.code, 2);
  assert.deepEqual(r.asked, ["5#1", "5#2", "6#1", "6#1", "6#1"]);
  assert.match(r.out, /^ERR {3}wordmath6 .* — not counted, trying again$/m);
  assert.match(r.out, /^partial: an endpoint stopped answering mid-walk — not finished: wordmath; the run is saved as "partial" \(instances #7\)$/m);
  const run = r.run;
  assert.equal(run.status, "partial");
  const f = run.gauge.byFamily.wordmath;
  assert.deepEqual([f.stopped, f.trials, f.lost, f.position], ["endpoint", 2, 3, "above"]);
  assert.match(r.out, /breaks above 5 \(2\/2 there; not walked higher\) .*\(3 lost to the endpoint\) {2}\[endpoint\]/);
  assert.match(run.warnings.join("\n"), /wordmath: the endpoint stopped answering — the walk ended after 2 trial\(s\)/);
  // Three rows under one trial key, each tagged lost; the plan lists that trial once.
  const lost = run.rows.filter((row) => row.gauge.lost);
  assert.deepEqual(lost.map((row) => [row.task, row.index, row.errorKind, row.gauge.counted]), Array(3).fill(["wordmath6", 1, "transport", false]));
  assert.deepEqual(run.planned, ["wordmath5|noHarness|fakeg:m|1", "wordmath5|noHarness|fakeg:m|2", "wordmath6|noHarness|fakeg:m|1"]);

  // One transient error: the walk goes on, the run is done, and the rows it counted pair one to one
  // with a clean walk on the same instance seed — what the shared seed is for.
  const limit = ({ level }) => (level <= 5 ? "pass" : "miss");
  const clean = await gauge(WALK, { behave: limit });
  const bumpy = await gauge(WALK, { behave: (t) => (t.n === 3 ? "drop" : limit(t)) });
  assert.deepEqual([bumpy.code, bumpy.run.status, bumpy.run.gauge.byFamily.wordmath.lost], [0, "done", 1]);
  assert.equal(bumpy.run.rows.length, clean.run.rows.length + 1);
  assert.deepEqual(bumpy.run.planned, clean.run.planned);
  const counted = (run) => run.rows.filter((row) => row.gauge.counted);
  const pairs = compareRows(counted(clean.run), counted(bumpy.run));
  assert.deepEqual([pairs.pairs, pairs.unpairedA, pairs.unpairedB], [8, 0, 0]);
  assert.equal(describeGauge(bumpy.run.gauge).split("\n").at(-1).replace(/ {2}\(1 lost to the endpoint\)$/, ""), describeGauge(clean.run.gauge).split("\n").at(-1));
});

test("a request the route refuses ends that walk with the reason and is no outage: asked once, exit 0, the run done, the refusal in the warnings", async () => {
  const refusal = { status: 400, body: { error: { message: "This model's maximum context length is 2048 tokens. However, your messages resulted in 2311 tokens.", type: "invalid_request_error" } } };
  const r = await gauge(WALK, { behave: ({ level }) => (level >= 6 ? refusal : "pass") });
  assert.equal(r.code, 0, "nothing to walk again: a second pass would be refused the same way");
  assert.deepEqual(r.asked, ["5#1", "5#2", "6#1"], "the refused request is not sent again");
  assert.match(r.out, /^ERR {3}wordmath6 .*maximum context length.* — refused, not an outage: the walk ends here$/m);
  assert.doesNotMatch(r.out, /^partial:|lost to the endpoint|stopped answering/m);
  assert.match(r.out, /breaks above 5 \(2\/2 there; not walked higher\) .*\[refused at 6: /);
  const run = r.run;
  assert.equal(run.status, "done");
  const f = run.gauge.byFamily.wordmath;
  assert.deepEqual([f.stopped, f.trials, f.lost, f.refused.level, f.refused.task], ["refused", 2, 0, 6, "wordmath6"]);
  assert.match(f.refused.error, /maximum context length is 2048 tokens/);
  assert.equal(run.warnings.length, 1);
  assert.match(run.warnings[0], /^wordmath: the request was refused at wordmath6 — .*maximum context length is 2048 tokens.* — the walk ended there after 2 trial\(s\); asking again would get the same answer$/);
  assert.ok(r.out.includes(run.warnings[0]), "the reason is printed in full under the table");
  const last = run.rows.at(-1);
  assert.deepEqual([last.errorKind, last.gauge.refused, last.gauge.counted, last.gauge.lost], ["request", true, false, undefined]);
  // Refused at the first trial: nothing is gauged, and the warning says where a walk could start instead.
  const first = await gauge(WALK, { behave: () => refusal });
  assert.equal(first.code, 0);
  assert.deepEqual(first.asked, ["5#1"]);
  assert.match(first.out, /not gauged — refused at 5: /);
  assert.match(first.run.warnings[0], /the walk ended there after 0 trial\(s\); asking again would get the same answer \(--start wordmath=4 starts under it\)$/);
});

test("an interrupt stops the walk between trials: what ran is saved as cancelled, exit 130, and the closing line says what was not finished", async () => {
  const signals = new EventEmitter();
  const r = await gauge(WALK, { signals, behave: ({ n }) => { if (n === 2) signals.emit("SIGINT"); return "pass"; } });
  assert.equal(r.code, 130);
  assert.match(r.out, /stopping after the trials in flight/);
  assert.match(r.out, /^interrupted: the walk was stopped — not finished: wordmath; what it reached is saved as "cancelled" \(instances #7\)$/m);
  assert.equal(r.run.status, "cancelled");
  assert.equal(r.run.gauge.byFamily.wordmath.stopped, "cancelled");
  assert.ok(r.run.rows.length >= 1 && r.run.rows.length <= 2);
  assert.match(r.out, /\[cancelled\]/);
  assert.deepEqual([signals.listenerCount("SIGINT"), signals.listenerCount("SIGTERM")], [0, 0], "the handlers are taken off again");
});
