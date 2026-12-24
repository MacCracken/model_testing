import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { loadQueue, saveQueue, addJob, addJobs, updateQueue, splitLine, normalizeJob, clientsOfJob, endpointsOfJob, endpointKey, endpointReader, replayedRun, readOutcome, startable, nextDue, runQueue, queueRunner, sameProcess, describeQueue, requestStop, clearQueue, retryJob, secondPass, spawnJob, signalJobs } from "../src/queue.js";

const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "hb-queue-")); return { dir, path: join(dir, "queue.json"), done: () => rmSync(dir, { recursive: true, force: true }) }; };
const SAVED = (id) => `PASS  health …\n\nsaved: results/runs/${id}.json\n`;
const REFUSED = (who) => ({ code: 2, stdout: "", stderr: `not started — something this run needs is not answering:\n  ${who}: fetch failed\n` });
const PARTIAL = (id, who) => ({ code: 2, stdout: `${SAVED(id)}\npartial: ${who} stopped answering — 4 trial(s) were not run; the run is saved as "partial"\n`, stderr: "" });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 5000) => { for (const end = Date.now() + ms; !ok(); ) { if (Date.now() > end) throw new Error("waited too long"); await wait(10); } };
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// The pid of a process that has ended: nobody's, for a record a dead queue left behind.
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

// A clock for the queue's waits. Time moves only when a wait runs out: one the queue calls off,
// because a job ended first, moves nothing — so `sleeps` is what the queue sat through with nothing to do.
const fakeClock = (start = 0) => {
  const c = { t: start, sleeps: [], now: () => c.t };
  c.sleep = (ms, signal) => new Promise((done) => setImmediate(() => { if (!signal?.aborted) { c.sleeps.push(ms); c.t += ms; } done(); }));
  return c;
};

// A stand-in for a job's process, for the tests that need a real one: like bench in its first trial,
// it answers SIGINT with bench's own closing line and exit code; left alone it ends as a saved run.
// It starts a child of its own, as an arm or the sandbox would, and writes that pid where the test reads it.
const STAND_IN = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.on("SIGINT", () => { kid.kill(); console.log("interrupted: no trial had completed — nothing saved"); process.exit(130); });
writeFileSync(process.argv[2], String(kid.pid));
setTimeout(() => { kid.kill(); console.log("saved: results/runs/stand-in.json"); process.exit(0); }, 5000);
`;
const standIn = (dir) => {
  const script = join(dir, "stand-in.mjs"), ready = join(dir, "ready");
  writeFileSync(script, STAND_IN);
  return { ready, command: [process.execPath, script, ready], kid: () => Number(readFileSync(ready, "utf8")) };
};

test("a job line: quotes group, a comment is nothing, and a bare flag line is a bench line", () => {
  assert.deepEqual(splitLine(`--task wordmath4 --clients "local:ornith-1.5:9b" --model-param 'think=false'`), ["--task", "wordmath4", "--clients", "local:ornith-1.5:9b", "--model-param", "think=false"]);
  assert.deepEqual(splitLine("  # tonight's jobs"), []);
  assert.deepEqual(splitLine(""), []);
  assert.deepEqual(splitLine(`a "" b\\ c`), ["a", "", "b c"]);
  assert.throws(() => splitLine(`--task "oops`), /unclosed/);
  assert.deepEqual(normalizeJob(["--task", "health"]), ["bench", "--task", "health"]);
  assert.deepEqual(normalizeJob(["node", "src/bench.js", "--task", "health"]), ["bench", "--task", "health"]);
  assert.deepEqual(normalizeJob(["node", "src/cli.js", "suite", "smoke", "--clients", "local:m"]), ["suite", "smoke", "--clients", "local:m"]);
  assert.deepEqual(normalizeJob(["gauge", "local:m"]), ["gauge", "local:m"]);
  // A line as the README writes it: the package's own scripts are the commands they run.
  assert.deepEqual(normalizeJob(["npm", "run", "bench", "--", "--task", "health", "--clients", "local:a"]), ["bench", "--task", "health", "--clients", "local:a"]);
  assert.deepEqual(normalizeJob(["npm", "run", "bench", "--", "suite", "smoke", "--clients", "local:m"]), ["suite", "smoke", "--clients", "local:m"]);
  assert.deepEqual(normalizeJob(["npm", "run", "bench", "gauge", "local:m"]), ["gauge", "local:m"]);
  assert.deepEqual(normalizeJob(["npm", "run", "one", "--", "--task", "health"]), ["bench", "--task", "health"]);
  assert.deepEqual(normalizeJob(["npm", "run", "aggregate", "--", "--tasks", "health"]), ["aggregate", "--tasks", "health"]);
  assert.deepEqual(normalizeJob(["node", "src/aggregate.js", "--tasks", "health"]), ["aggregate", "--tasks", "health"]);
  assert.deepEqual(normalizeJob(splitLine("npm run bench -- --task wordmath4 --clients local:m")), ["bench", "--task", "wordmath4", "--clients", "local:m"]);
  assert.throws(() => normalizeJob(["npm", "run", "serve"]), /a job is one of/);
  assert.throws(() => normalizeJob(["npm", "test"]), /a job is one of/);
  assert.throws(() => normalizeJob(["serve"]), /a job is one of/);
  assert.throws(() => normalizeJob(["--task", "health", "--json"]), /--json/);
  assert.throws(() => normalizeJob([]), /empty/);
});

test("a job's endpoints: its clients' providers, a local provider by its server, a variant by its base", () => {
  assert.deepEqual(clientsOfJob(["bench", "--clients", "local:a@effort:none, openai:gpt-4o-mini"]), ["local:a@effort:none", "openai:gpt-4o-mini"]);
  assert.deepEqual(clientsOfJob(["gauge", "local:ornith-1.5:9b", "--families", "wordmath"]), ["local:ornith-1.5:9b"]);
  assert.deepEqual(clientsOfJob(["bench", "--provider", "openai", "--model", "gpt-4o-mini"]), ["openai:gpt-4o-mini"]);
  // Two names for one daemon are one endpoint however each address is written; two ports are two servers.
  const addr = (p) => ({ local: "http://localhost:11434/v1", ollama2: "http://127.0.0.1:11434/v1/", desk: "http://192.168.1.20:8080/v1", desk2: "http://192.168.1.20:8081/v1" }[p] ?? null);
  assert.deepEqual(endpointsOfJob(["bench", "--clients", "local:a,ollama2:b"], addr), ["localhost:11434"]);
  assert.deepEqual(endpointsOfJob(["bench", "--clients", "desk:ckpt@abstain,openai:gpt-4o-mini"], addr), ["192.168.1.20:8080", "openai"]);
  assert.deepEqual(endpointsOfJob(["bench", "--clients", "desk:a,desk2:b"], addr), ["192.168.1.20:8080", "192.168.1.20:8081"]);
  assert.deepEqual(endpointsOfJob(["bench", "--replay", "20260919T180040-992f", "--holes"], addr), ["*"]);
  for (const same of ["http://localhost:11434/v1", "http://127.0.0.1:11434", "http://LOCALHOST:11434/v1/", "http://[::1]:11434/v1/chat/completions", "http://0.0.0.0:11434", "localhost:11434"]) assert.equal(endpointKey(same), "localhost:11434", same);
  assert.equal(endpointKey("http://localhost:8080/v1"), "localhost:8080");
  assert.equal(endpointKey("https://Models.Example.com/v1"), "models.example.com:443");
  assert.equal(endpointKey(null), null);
});

test("a judge on a local server holds that server: the job does not start beside one being measured there", () => {
  const addr = (p) => ({ local: "http://localhost:11434/v1", mlx: "http://127.0.0.1:8080/v1" }[p] ?? null);
  const judged = ["bench", "--task", "explain", "--clients", "openai:gpt-4o-mini", "--judge", "local:gemma4:12b-mlx"];
  assert.deepEqual(endpointsOfJob(judged, addr), ["localhost:11434", "openai"]);
  // A hosted judge evicts no model: it holds nothing, or BENCH_JUDGE would put every job on one key.
  assert.deepEqual(endpointsOfJob(["bench", "--clients", "local:a", "--judge", "openai:gpt-4o-mini"], addr), ["localhost:11434"]);
  const q = { jobs: [], stop: false, next: 1 };
  addJob(q, ["--task", "wordmath4", "--clients", "local:ornith-1.5:9b", "--count", "8"]);
  addJob(q, judged.slice(1));
  addJob(q, ["--task", "health", "--clients", "openai:gpt-4o-mini"]);
  const read = endpointReader({ addressOf: addr });
  assert.deepEqual(startable(q, { endpointsOf: read }).map((j) => j.id), ["q1"], "the judged job waits for the daemon; the job behind it waits for openai");
  // BENCH_JUDGE is the judge of a job that names none, and the line's own judge comes before it.
  const env = endpointReader({ addressOf: addr, envJudge: "mlx:judge" });
  assert.deepEqual(env({ args: ["bench", "--clients", "openai:gpt-4o-mini"] }), ["localhost:8080", "openai"]);
  assert.deepEqual(env({ args: judged }), ["localhost:11434", "openai"]);
  assert.deepEqual(env({ args: ["gauge", "local:a"] }), ["localhost:11434", "localhost:8080"]);
  // A replay with no client of its own occupies what the run it replays did, judge included; an unknown run is still "*".
  const configOf = (id) => ({ "r-desk": { clients: ["mlx:ckpt@abstain", "openai:gpt-4o-mini"], judge: "local:gemma" } }[id] ?? null);
  const replay = endpointReader({ addressOf: addr, configOf });
  assert.equal(replayedRun(["replay", "r-desk", "--holes"]), "r-desk");
  assert.equal(replayedRun(["bench", "--replay", "r-desk", "--holes"]), "r-desk");
  assert.equal(replayedRun(["bench", "--task", "health"]), null);
  assert.deepEqual(replay({ args: ["replay", "r-desk", "--holes"] }), ["localhost:11434", "localhost:8080", "openai"]);
  assert.deepEqual(replay({ args: ["bench", "--replay", "r-desk", "--clients", "openai:x"] }), ["localhost:11434", "openai"], "the line's clients, the replayed run's judge");
  assert.deepEqual(replay({ args: ["replay", "r-gone", "--holes"] }), ["*"]);
});

test("readOutcome tells a saved run, a refused preflight, a partial run, a failed gate and a bad command apart", () => {
  assert.deepEqual(readOutcome({ code: 0, stdout: SAVED("20261223T010203-ab12") }), { outcome: "done", runId: "20261223T010203-ab12", note: null });
  const refused = readOutcome({ code: 2, stderr: "not started — something this run needs is not answering:\n  local:ornith-1.5:9b: fetch failed\n  the webserver: nothing answers at http://localhost:3000\n(--no-preflight runs anyway)\n" });
  assert.equal(refused.outcome, "refused");
  assert.match(refused.note, /local:ornith-1\.5:9b: fetch failed; the webserver/);
  const partial = readOutcome({ code: 2, stdout: `${SAVED("20261223T010203-cd34")}\npartial: local:m stopped answering — 12 trial(s) were not run; the run is saved as "partial"\n` });
  assert.equal(partial.outcome, "partial");
  assert.equal(partial.runId, "20261223T010203-cd34");
  assert.deepEqual(readOutcome({ code: 1, stdout: SAVED("r1") }), { outcome: "done", runId: "r1", gate: "fail", note: "a gate failed" });
  assert.equal(readOutcome({ code: 2, stdout: SAVED("r2") }).gate, "incomplete");
  const bad = readOutcome({ code: 1, stderr: '{"ok":false,"error":"unknown task: wordmth4"}\n' });
  assert.deepEqual(bad, { outcome: "failed", runId: null, note: "unknown task: wordmth4" });
  assert.equal(readOutcome({ code: 0, stdout: "20260919T180040-992f has no holes: every planned trial has a scored row" }).note, "nothing left to fill");
  // Ctrl-C mid-run: the completed trials were saved as a cancelled run — a fill finishes it.
  const cut = readOutcome({ code: 130, stdout: `${SAVED("cut-1")}\ninterrupted: 5 of 12 trials completed — run the rest with: node src/bench.js --replay cut-1 --holes\n` });
  assert.deepEqual([cut.outcome, cut.runId], ["partial", "cut-1"]);
  // Ctrl-C before any trial completed: bench saves nothing and says so; in the preflight it has no
  // handler yet and dies of the signal. Neither is a failure of the job — it goes back in line.
  const early = readOutcome({ code: 130, stdout: "interrupted: no trial had completed — nothing saved\n", stderr: "\ninterrupted — saving the completed trials (again to quit without saving)\n" });
  assert.deepEqual([early.outcome, early.runId], ["interrupted", null]);
  assert.match(early.note, /interrupted before a trial completed/);
  assert.equal(readOutcome({ code: 130, stdout: "", stderr: "", signal: "SIGINT" }).outcome, "interrupted", "killed in the preflight");
  assert.equal(readOutcome({ code: 130, stdout: "", stderr: "\ninterrupted — saving the completed trials (again to quit without saving)\n" }).outcome, "interrupted", "a second signal: bench quits without saving");
  // A death nobody asked for is not an interruption: running it again would likely end the same way.
  assert.deepEqual(readOutcome({ code: 130, stdout: "", stderr: "", signal: "SIGKILL" }), { outcome: "failed", runId: null, note: "killed by SIGKILL" });
  // bench may say where the results directory is on its saved line.
  assert.equal(readOutcome({ code: 0, stdout: "saved: results/runs/r9.json  (the results directory is /x/results)\n" }).runId, "r9");
  // A run that was replayed prints two ids: the last saved one is the job's.
  assert.equal(readOutcome({ code: 0, stdout: `${SAVED("old")}${SAVED("new")}` }).runId, "new");
});

test("startable: one job per endpoint, in order; a waiting job holds its endpoint's place; a job with no client runs alone", () => {
  const q = { jobs: [], stop: false, next: 1 };
  const a1 = addJob(q, ["--task", "health", "--clients", "local:a"]);
  const a2 = addJob(q, ["--task", "hello", "--clients", "local:b"]);
  const o1 = addJob(q, ["--task", "health", "--clients", "openai:gpt-4o-mini"]);
  assert.deepEqual([a1.id, a2.id, o1.id], ["q1", "q2", "q3"]);
  assert.deepEqual(startable(q).map((j) => j.id), ["q1", "q3"], "the two local jobs share a daemon; the hosted one runs beside the first");
  assert.deepEqual(startable(q, { busy: new Set(["local"]) }).map((j) => j.id), ["q3"]);
  // q1 was refused and waits: q2 does not jump it, q3 is unaffected.
  a1.status = "waiting"; a1.notBefore = new Date(10_000).toISOString();
  assert.deepEqual(startable(q, { now: 5_000 }).map((j) => j.id), ["q3"]);
  assert.equal(nextDue(q), 10_000);
  assert.deepEqual(startable(q, { now: 10_000 }).map((j) => j.id), ["q1", "q3"]);
  const solo = { jobs: [], stop: false, next: 1 };
  addJob(solo, ["replay", "r1", "--holes"]);
  addJob(solo, ["--task", "health", "--clients", "openai:x"]);
  assert.deepEqual(startable(solo).map((j) => j.id), ["q1"], "a job that names no client holds every endpoint");
  assert.deepEqual(startable(solo, { busy: new Set(["openai"]) }).map((j) => j.id), []);
});

test("runQueue runs jobs in order per endpoint, side by side across endpoints, and records what each produced", async () => {
  const s = scratch();
  try {
    const q = loadQueue(s.path);
    addJob(q, ["--task", "health", "--clients", "local:a"]);
    addJob(q, ["--task", "hello", "--clients", "local:b"]);
    addJob(q, ["--task", "health", "--clients", "openai:gpt-4o-mini"]);
    saveQueue(q, s.path);
    const live = new Set(); let peak = 0; const order = [];
    const run = async (job) => {
      const key = endpointsOfJob(job.args)[0];
      assert.ok(!live.has(key), `two jobs on ${key} at once`);
      live.add(key); peak = Math.max(peak, live.size); order.push(job.id);
      await new Promise((r) => setTimeout(r, 15));
      live.delete(key);
      return { code: 0, stdout: SAVED(`run-${job.id}`), stderr: "" };
    };
    const res = await runQueue({ path: s.path, run });
    assert.deepEqual(res, { ran: 3, done: 3, failed: 0, waiting: 0, pending: 0, stopped: false });
    assert.equal(peak, 2);
    assert.ok(order.indexOf("q1") < order.indexOf("q2"));
    const end = loadQueue(s.path);
    assert.deepEqual(end.jobs.map((j) => [j.id, j.status, j.runs]), [["q1", "done", ["run-q1"]], ["q2", "done", ["run-q2"]], ["q3", "done", ["run-q3"]]]);
    assert.match(describeQueue(end), /3 job\(s\): 0 running · 0 pending · 0 waiting · 3 done · 0 failed/);
  } finally { s.done(); }
});

test("runQueue: a refused job waits and is tried again; one that stays refused fails; a partial run gets one holes pass", async () => {
  const s = scratch();
  try {
    const q = loadQueue(s.path);
    addJob(q, ["--task", "health", "--clients", "local:a"]);
    addJob(q, ["--task", "restock3", "--clients", "desk:b"]);
    saveQueue(q, s.path);
    const clock = fakeClock(); const calls = [];
    const refusedOnce = new Set();
    const run = async (job) => {
      calls.push(job.args.join(" "));
      if ((job.args.includes("local:a") || job.args.includes("--holes")) && !refusedOnce.has(job.id)) { refusedOnce.add(job.id); return REFUSED("local:a"); }
      if (job.args.includes("desk:b")) return PARTIAL("part-1", "desk:b");
      if (job.args.includes("--holes")) return { code: 0, stdout: SAVED("fill-1"), stderr: "" };
      return { code: 0, stdout: SAVED("ok-1"), stderr: "" };
    };
    const res = await runQueue({ path: s.path, run, now: clock.now, sleep: clock.sleep, retryWaitMs: 60_000, pollMs: 60_000 });
    assert.equal(res.done, 3);
    assert.equal(res.failed, 0);
    assert.deepEqual(clock.sleeps, [60_000], "the queue slept once, until the refused jobs were due");
    const end = loadQueue(s.path);
    const [a, b, fill] = end.jobs;
    assert.deepEqual([a.status, a.attempts, a.runs], ["done", 2, ["ok-1"]]);
    assert.equal(a.note, null, "the refusal it got past is not what a finished job says");
    assert.equal(b.status, "done");
    assert.match(b.note, /^partial — /);
    assert.deepEqual([fill.args, fill.fill, fill.of, fill.status, fill.runs], [["bench", "--replay", "part-1", "--holes"], true, "q2", "done", ["fill-1"]]);
    assert.deepEqual(calls.filter((c) => c.includes("--holes")).length, 2, "one fill pass (refused once, then run), not a loop");
    // The fill was refused once too: done, it still says what it is for and no longer why it waited.
    assert.deepEqual([fill.attempts, fill.about, fill.note], [2, "fills part-1", null]);
    assert.match(describeQueue(end), /2 attempts · run fill-1 · fills part-1$/m);
    assert.doesNotMatch(describeQueue(end), /fetch failed/);
    // Its line names no client: it holds the endpoint of the job it fills, not every endpoint.
    assert.deepEqual(fill.clients, ["desk:b"]);
    assert.deepEqual(endpointReader()(fill), endpointReader()(b));
    assert.deepEqual(endpointReader()(fill), ["desk"]);

    // A job refused every time gives up after maxAttempts and does not block the rest.
    const q2 = loadQueue(s.path);
    addJob(q2, ["--task", "health", "--clients", "gone:x"]);
    addJob(q2, ["--task", "health", "--clients", "openai:y"]);
    saveQueue(q2, s.path);
    const res2 = await runQueue({ path: s.path, now: clock.now, sleep: clock.sleep, retryWaitMs: 1000, maxAttempts: 3,
      run: async (job) => (job.args.includes("gone:x") ? REFUSED("gone:x") : { code: 0, stdout: SAVED("ok-2"), stderr: "" }) });
    assert.equal(res2.failed, 1);
    const gone = loadQueue(s.path).jobs.find((j) => j.args.includes("gone:x"));
    assert.deepEqual([gone.status, gone.attempts], ["failed", 3]);
    assert.match(gone.note, /refused 3 times/);
    assert.equal(loadQueue(s.path).jobs.find((j) => j.args.includes("openai:y")).status, "done");
  } finally { s.done(); }
});

test("a gauge that ends partial is walked again for the families it did not finish, on the same instances — never filled as a matrix", async () => {
  // What gauge-cli prints: the families cut and the seed the walk drew.
  const closing = (word, rest) => `${SAVED("g-1")}\n\n${word}: ${rest}\n`;
  const partial = readOutcome({ code: 2, stdout: closing("partial", 'an endpoint stopped answering mid-walk — not finished: follow, paged; the run is saved as "partial" (instances #2026)'), stderr: "" });
  assert.deepEqual([partial.outcome, partial.runId, partial.unfinished, partial.instanceSeed], ["partial", "g-1", ["follow", "paged"], 2026]);
  const stopped = readOutcome({ code: 130, stdout: closing("interrupted", 'the walk was stopped — not finished: lineup; what it reached is saved as "cancelled" (instances #7)'), stderr: "" });
  assert.deepEqual([stopped.outcome, stopped.unfinished, stopped.instanceSeed], ["partial", ["lineup"], 7]);
  // A matrix run's partial line names no family: nothing to narrow, and its second pass is the fill.
  const matrix = readOutcome({ code: 2, stdout: `${SAVED("m-1")}\npartial: desk:b stopped answering — 4 trial(s) were not run; the run is saved as "partial"\n`, stderr: "" });
  assert.deepEqual([matrix.unfinished, matrix.instanceSeed], [[], null]);
  assert.deepEqual(secondPass(["bench", "--task", "health", "--clients", "desk:b"], matrix).args, ["bench", "--replay", "m-1", "--holes"]);

  const gauge = ["gauge", "local:a", "--families", "restock,follow,fanout,paged", "--mode", "harness", "--trials", "12"];
  const again = secondPass(gauge, partial);
  assert.deepEqual(again.args, ["gauge", "local:a", "--families", "follow,paged", "--mode", "harness", "--trials", "12", "--instance-seed", "2026"]);
  assert.match(again.note, /walks again what g-1 did not finish: follow, paged/);
  assert.deepEqual(gauge[3], "restock,follow,fanout,paged", "the first job's own line is left as it was");
  // A seed the line already names stands; a gauge with no --families gets the list it needs.
  assert.deepEqual(secondPass(["gauge", "local:a", "--instance-seed", "9"], partial).args, ["gauge", "local:a", "--instance-seed", "9", "--families", "follow,paged"]);

  // A walk stopped after its last family had ended left nothing to walk again: no second pass, where
  // repeating the line would walk every family a second time.
  const late = readOutcome({ code: 130, stdout: closing("interrupted", 'the walk was stopped; what it reached is saved as "cancelled" (instances #7)'), stderr: "" });
  assert.deepEqual([late.outcome, late.unfinished], ["partial", []]);
  assert.equal(secondPass(gauge, late), null);
  const whole = scratch();
  try {
    const q = loadQueue(whole.path);
    addJob(q, gauge);
    saveQueue(q, whole.path);
    let calls = 0;
    const res = await runQueue({ path: whole.path, run: async () => { calls += 1; return { code: 130, stdout: closing("interrupted", 'the walk was stopped; what it reached is saved as "cancelled" (instances #7)'), stderr: "" }; } });
    assert.deepEqual([res.ran, res.done, calls], [1, 1, 1]);
    const jobs = loadQueue(whole.path).jobs;
    assert.equal(jobs.length, 1, "no second pass was queued");
    assert.deepEqual([jobs[0].status, jobs[0].runs], ["done", ["g-1"]]);
    assert.match(jobs[0].note, /the walk was stopped/);
  } finally { whole.done(); }

  const s = scratch();
  try {
    const q = loadQueue(s.path);
    addJob(q, gauge);
    saveQueue(q, s.path);
    const calls = [];
    const res = await runQueue({ path: s.path, now: () => 0, sleep: async () => {}, run: async (job) => {
      calls.push(job.args.join(" "));
      return calls.length === 1
        ? { code: 2, stdout: closing("partial", 'an endpoint stopped answering mid-walk — not finished: follow, paged; the run is saved as "partial" (instances #2026)'), stderr: "" }
        : { code: 0, stdout: SAVED("g-2"), stderr: "" };
    } });
    assert.equal(res.done, 2);
    assert.equal(calls.length, 2, "one second pass, not a loop");
    assert.match(calls[1], /^gauge local:a --families follow,paged .*--instance-seed 2026$/);
    assert.ok(!calls.some((c) => c.includes("--holes")), "a gauge is never handed to --holes");
    const [first, second] = loadQueue(s.path).jobs;
    assert.deepEqual([first.status, second.fill, second.of, second.runs], ["done", true, first.id, ["g-2"]]);
    assert.match(second.about, /walks again what g-1 did not finish: follow, paged/);
    assert.equal(second.clients, undefined, "its line names its client: nothing to record");
  } finally { s.done(); }
});

test("queue subcommands refuse a flag they do not read, before they touch the queue", async () => {
  // Refusals only: each is thrown before the queue file is read or written, so the real queue is not involved.
  const { queueCommand } = await import("../src/cli-extra.js");
  const said = [];
  const io = { log: () => {}, error: (m) => said.push(String(m)) };
  assert.equal(await queueCommand(["status", "--jsn"], io), 1);
  assert.match(said.at(-1), /status: unknown flag --jsn \(it reads --json\)/);
  assert.equal(await queueCommand(["clear", "--everything"], io), 1);
  assert.match(said.at(-1), /clear: unknown flag --everything \(it reads --all\)/);
  assert.equal(await queueCommand(["stop", "--now"], io), 1);
  assert.match(said.at(-1), /stop: unknown flag --now \(it takes no flags\)/);
  assert.equal(await queueCommand(["run", "--parallel", "2"], io), 1);
  assert.match(said.at(-1), /run: unknown flag --parallel/);
  assert.equal(await queueCommand(["status", "extra"], io), 1);
  assert.match(said.at(-1), /status: unexpected argument "extra"/);
});

test("runQueue: a bad command fails without a retry, a stop request ends the queue between jobs, and a restart resumes", async () => {
  const s = scratch();
  try {
    const q = loadQueue(s.path);
    addJob(q, ["--task", "nope", "--clients", "local:a"]);
    addJob(q, ["--task", "health", "--clients", "local:a"]);
    addJob(q, ["--task", "hello", "--clients", "local:a"]);
    saveQueue(q, s.path);
    const run = async (job) => {
      if (job.args.includes("nope")) return { code: 1, stdout: "", stderr: '{"ok":false,"error":"unknown task: nope"}' };
      if (job.args.includes("health")) requestStop(s.path); // someone runs `queue stop` while this job is in flight
      return { code: 0, stdout: SAVED(`run-${job.id}`), stderr: "" };
    };
    const res = await runQueue({ path: s.path, run });
    assert.deepEqual([res.done, res.failed, res.pending, res.stopped], [1, 1, 1, true]);
    assert.equal(loadQueue(s.path).jobs[0].note, "unknown task: nope");
    // A queue that died mid-job left it "running": the next run starts it again, and clears the stop.
    const dead = loadQueue(s.path);
    dead.jobs[2].status = "running";
    saveQueue(dead, s.path);
    const again = await runQueue({ path: s.path, run: async (job) => ({ code: 0, stdout: SAVED(`again-${job.id}`), stderr: "" }) });
    assert.deepEqual([again.ran, again.done, again.pending, again.stopped], [1, 2, 0, false]);
    assert.deepEqual(loadQueue(s.path).jobs[2].runs, ["again-q3"]);
    assert.equal(loadQueue(s.path).jobs[2].note, null, "done: the remark that it was restarted is gone");
    // retry puts a failed job back; clear drops what is finished.
    assert.equal(retryJob("q1", s.path).status, "pending");
    assert.throws(() => retryJob("q99", s.path), /no job q99/);
    assert.equal(clearQueue(s.path), 2);
    assert.deepEqual(loadQueue(s.path).jobs.map((j) => j.id), ["q1"]);
    assert.equal(clearQueue(s.path, { all: true }), 1);
    assert.match(describeQueue(loadQueue(s.path)), /the queue is empty/);
  } finally { s.done(); }
});

test("a queue file that is not JSON is refused by name, and ids keep counting after a clear", () => {
  const s = scratch();
  try {
    writeFileSync(s.path, "{ not json");
    assert.throws(() => loadQueue(s.path), /is not a readable queue file/);
    const q = { jobs: [], stop: false, next: 7 };
    assert.equal(addJob(q, ["--task", "health", "--clients", "local:a"]).id, "q7");
    saveQueue(q, s.path);
    assert.equal(JSON.parse(readFileSync(s.path, "utf8")).next, 8);
  } finally { s.done(); }
});

test("startPrivateSut brings up a webserver of the queue's own and hands the jobs its port", async () => {
  const { startPrivateSut } = await import("../src/queue.js");
  const dir = mkdtempSync(join(tmpdir(), "hb-queue-sut-"));
  // An ephemeral port: ask the OS for a free one, then give it to the webserver. Another process
  // can take the port in between (the suite runs test files side by side), so a lost race picks again.
  const { createServer } = await import("node:net");
  const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  let sut = null, port = null;
  for (let attempt = 0; attempt < 5 && !sut; attempt++) {
    port = await freePort();
    try { sut = await startPrivateSut({ port, logDir: dir }); } catch (err) { if (attempt === 4) throw err; }
  }
  try {
    assert.equal(sut.env.SUT_PORT, String(port));
    const res = await fetch(`http://localhost:${port}/health`);
    assert.equal(res.ok, true);
    // A port that already answers is not adopted: the queue would not own that server.
    await assert.rejects(() => startPrivateSut({ port, logDir: dir, timeoutMs: 3000 }), /already has a webserver/);
    // "Run without --sut to use it" is true only of the port the jobs look at anyway (SUT_PORT): anywhere else it would send them to another server.
    await assert.rejects(() => startPrivateSut({ port, logDir: dir, sharedPort: 3000 }), (err) => /pick another with --sut <port>$/.test(err.message));
    await assert.rejects(() => startPrivateSut({ port, logDir: dir, sharedPort: port }), /or run the queue without --sut to use it$/);
  } finally {
    sut.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a job stopped before its first trial (Q2) -----------------------------------------------------

test("a job interrupted before a trial completed goes back in line, and the next queue run starts it", async () => {
  const s = scratch();
  try {
    addJobs([["--task", "health", "--clients", "local:a"], ["--task", "hello", "--clients", "local:a"]], s.path);
    // Ctrl-C twice at `queue run`: the queue is told to stop, then the job in flight gets SIGINT in its first trial.
    const early = { code: 130, stdout: "interrupted: no trial had completed — nothing saved\n", stderr: "" };
    const res = await runQueue({ path: s.path, run: async () => { requestStop(s.path); return early; } });
    assert.deepEqual([res.ran, res.done, res.failed, res.pending, res.stopped], [1, 0, 0, 2, true]);
    const [cut] = loadQueue(s.path).jobs;
    assert.deepEqual([cut.status, cut.attempts, cut.runs], ["pending", 1, []]);
    assert.match(cut.note, /interrupted before a trial completed/);
    const order = [];
    const again = await runQueue({ path: s.path, run: async (job) => { order.push(job.id); return { code: 0, stdout: SAVED(`run-${job.id}`), stderr: "" }; } });
    assert.deepEqual([again.ran, again.done, again.pending], [2, 2, 0]);
    assert.deepEqual(order, ["q1", "q2"], "it kept its place in line");
    const [done] = loadQueue(s.path).jobs;
    assert.deepEqual([done.status, done.attempts, done.note], ["done", 2, null]);
    // Killed in the preflight, with no stop asked of the queue: tried again at once, and a job that
    // is cut every time ends as failed rather than going round for ever.
    addJobs([["--task", "health", "--clients", "openai:x"]], s.path);
    let tries = 0;
    const loop = await runQueue({ path: s.path, maxAttempts: 3, run: async () => { tries += 1; return { code: 130, stdout: "", stderr: "", signal: "SIGTERM" }; } });
    assert.deepEqual([tries, loop.failed], [3, 1]);
    assert.match(loadQueue(s.path).jobs.at(-1).note, /^interrupted 3 times — /);
  } finally { s.done(); }
});

// ---- what wakes the loop (Q3, Q5) ------------------------------------------------------------------

test("runQueue wakes for a waiting job's due time and for a job added from elsewhere while a long job runs", async () => {
  const s = scratch();
  try {
    // A long job on one endpoint; beside it a job on another that is refused once.
    addJobs([["--task", "health", "--clients", "local:a"], ["--task", "health", "--clients", "openai:x"]], s.path);
    const seen = []; let refused = false;
    const run = async (job) => {
      seen.push(`start ${job.id}#${job.attempts}`);
      // The long job: it ends once the other two have started beside it — or, if nothing wakes the queue while it runs, after five seconds.
      if (job.id === "q1") { await until(() => seen.includes("start q2#2") && seen.includes("start q3#1")).catch(() => {}); seen.push("end q1"); return { code: 0, stdout: SAVED("r1"), stderr: "" }; }
      if (!refused) { refused = true; return REFUSED("openai:x"); }
      return { code: 0, stdout: SAVED(`r-${job.id}`), stderr: "" };
    };
    // `queue add` from another terminal, for an endpoint that is idle by then.
    const adding = setTimeout(() => addJobs([["--task", "hello", "--clients", "vllm:c"]], s.path), 30);
    const res = await runQueue({ path: s.path, run, retryWaitMs: 40, pollMs: 20 });
    clearTimeout(adding);
    assert.deepEqual([res.ran, res.done, res.failed], [4, 3, 0]);
    const at = (what) => seen.indexOf(what);
    assert.ok(at("start q2#2") !== -1 && at("start q2#2") < at("end q1"), `the refused job was tried again when it came due, not when the long job ended: ${seen.join(", ")}`);
    assert.ok(at("start q3#1") !== -1 && at("start q3#1") < at("end q1"), `the added job started on its idle endpoint while the long job ran: ${seen.join(", ")}`);
  } finally { s.done(); }
});

test("a refused job's wait is announced once and slept through in polls, never in a spin", async () => {
  const s = scratch();
  try {
    addJobs([["--task", "health", "--clients", "local:a"]], s.path);
    const clock = fakeClock(); let waits = 0, first = true;
    await runQueue({ path: s.path, now: clock.now, sleep: clock.sleep, onEvent: (e) => { if (e.type === "waiting") waits += 1; },
      run: async () => { if (first) { first = false; return REFUSED("local:a"); } return { code: 0, stdout: SAVED("r"), stderr: "" }; } });
    assert.equal(waits, 1, "one line for one wait, not one a poll");
    assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 5 * 60_000);
    assert.ok(clock.sleeps.every((ms) => ms > 0 && ms <= 5000), "polls of at most pollMs, so a job added meanwhile is seen");

    // A job that is due but stands behind an earlier one that is not: nothing can start until the
    // earlier one's time, and the queue sleeps until then — the due job's own time, already past, is
    // not a time to wake for (0 ms, again and again).
    const q = loadQueue(s.path);
    q.jobs = [];
    const ahead = addJob(q, ["--task", "health", "--clients", "desk:a"]), behind = addJob(q, ["--task", "hello", "--clients", "desk:b"]);
    Object.assign(ahead, { status: "waiting", attempts: 1, notBefore: new Date(3000).toISOString() });
    Object.assign(behind, { status: "waiting", attempts: 1, notBefore: new Date(2000).toISOString() });
    saveQueue(q, s.path);
    const spin = fakeClock(2500); const order = []; let turns = 0;
    const sleep = (ms, signal) => { if (++turns > 50) throw new Error("the queue is spinning"); return spin.sleep(ms, signal); };
    const res = await runQueue({ path: s.path, now: spin.now, sleep, run: async (job) => { order.push([job.id, spin.t]); return { code: 0, stdout: SAVED(`r-${job.id}`), stderr: "" }; } });
    assert.equal(res.done, 2);
    assert.deepEqual(spin.sleeps, [500], "one sleep, to the moment the job ahead comes due");
    assert.deepEqual(order, [[ahead.id, 3000], [behind.id, 3000]]);
  } finally { s.done(); }
});

// ---- the fill's endpoints (Q4) ---------------------------------------------------------------------

test("a fill waiting for the endpoint that went down holds that endpoint only: the rest of the queue goes on", async () => {
  const s = scratch();
  try {
    addJobs([["--task", "restock3", "--clients", "desk:b"], ["--task", "health", "--clients", "openai:x"], ["--task", "health", "--clients", "openai:y"]], s.path);
    const addressOf = (p) => ({ desk: "http://192.168.1.20:8080/v1" }[p] ?? null);
    const endpointsOf = endpointReader({ addressOf });
    const clock = fakeClock(); const starts = [];
    // desk goes down mid-run and stays down: the fill is refused every time (the defaults: 5 minutes, 6 attempts).
    const res = await runQueue({ path: s.path, endpointsOf, now: clock.now, sleep: clock.sleep, run: async (job) => {
      starts.push([job.id, clock.t / 60_000, endpointsOf(job).join()]);
      if (job.args.includes("desk:b")) return PARTIAL("part-1", "desk:b");
      if (job.args.includes("--holes")) return REFUSED("desk:b");
      return { code: 0, stdout: SAVED(`r-${job.id}`), stderr: "" };
    } });
    assert.deepEqual(starts.filter(([id]) => id !== "q4"), [["q1", 0, "192.168.1.20:8080"], ["q2", 0, "openai"], ["q3", 0, "openai"]], "q3 started when q2 ended, not when the fill gave up");
    assert.deepEqual(starts.filter(([id]) => id === "q4").map(([, min, keys]) => [min, keys]), [0, 5, 10, 15, 20, 25].map((min) => [min, "192.168.1.20:8080"]), "the fill waits like any refused job, on its parent's endpoint");
    assert.deepEqual([res.done, res.failed], [3, 1]);
    const fill = loadQueue(s.path).jobs.find((j) => j.fill);
    assert.deepEqual([fill.status, fill.about], ["failed", "fills part-1"]);
    assert.match(fill.note, /^refused 6 times — desk:b: fetch failed/);
    // A judge the parent named goes with the fill: bench takes it from the replayed run, on the same daemon.
    addJobs([["--task", "explain", "--clients", "openai:x", "--judge", "desk:judge"]], s.path);
    await runQueue({ path: s.path, endpointsOf, now: clock.now, sleep: clock.sleep, run: async (job) => (job.fill ? { code: 0, stdout: SAVED("fill-2"), stderr: "" } : PARTIAL("part-2", "openai:x")) });
    const judged = loadQueue(s.path).jobs.at(-1);
    assert.deepEqual([judged.args, judged.clients, judged.judge, endpointsOf(judged)], [["bench", "--replay", "part-2", "--holes"], ["openai:x"], "desk:judge", ["192.168.1.20:8080", "openai"]]);
  } finally { s.done(); }
});

// ---- one runner, and no lost update (Q6) -----------------------------------------------------------

test("one process runs a queue: a second runQueue is refused while the first lives, and takes over when it is gone", async () => {
  const s = scratch();
  try {
    addJobs([["--task", "health", "--clients", "local:a"]], s.path);
    let live = 0, peak = 0, release;
    const held = new Promise((r) => { release = r; });
    const run = async (job) => { live += 1; peak = Math.max(peak, live); await held; live -= 1; return { code: 0, stdout: SAVED(`run-${job.id}`), stderr: "" }; };
    const first = runQueue({ path: s.path, run });
    try {
      await until(() => live === 1);
      assert.equal(queueRunner(s.path)?.pid, process.pid);
      assert.match(describeQueue(loadQueue(s.path), { runner: queueRunner(s.path) }), new RegExp(`run by pid ${process.pid}`));
      await assert.rejects(() => runQueue({ path: s.path, run: async (job) => { peak += 1; return { code: 0, stdout: SAVED(`second-${job.id}`), stderr: "" }; } }), /a queue is already running here \(pid \d+/);
      assert.equal(loadQueue(s.path).jobs[0].status, "running", "the refused runner touched nothing");
    } finally { release(); }
    assert.deepEqual(await first, { ran: 1, done: 1, failed: 0, waiting: 0, pending: 0, stopped: false });
    const [job] = loadQueue(s.path).jobs;
    assert.deepEqual([peak, job.attempts, job.runs], [1, 1, ["run-q1"]], "the job ran once");
    assert.equal(queueRunner(s.path), null);
    assert.equal(loadQueue(s.path).runner, undefined, "a queue that ends hands the file back");

    // A queue that was killed left its record and a job marked running. Its process is gone: taken over.
    const gone = deadPid();
    const q = loadQueue(s.path);
    addJob(q, ["--task", "hello", "--clients", "local:a"]);
    Object.assign(q.jobs[1], { status: "running", attempts: 1, startedAt: new Date().toISOString(), pid: gone });
    q.runner = { pid: gone, startedAt: new Date(Date.now() - 60_000).toISOString() };
    saveQueue(q, s.path);
    assert.equal(queueRunner(s.path), null);
    assert.match(describeQueue(loadQueue(s.path), { runner: null }), /no queue is running: "queue run" starts the 1 left running again/);
    const events = [];
    const next = await runQueue({ path: s.path, onEvent: (e) => events.push(e), run: async (j) => ({ code: 0, stdout: SAVED(`again-${j.id}`), stderr: "" }) });
    assert.deepEqual([next.ran, next.done], [1, 2]);
    const over = events.find((e) => e.type === "takeover");
    assert.deepEqual([over.from.pid, over.restarted, over.ended], [gone, ["q2"], []]);
    assert.deepEqual([loadQueue(s.path).jobs[1].attempts, loadQueue(s.path).jobs[1].pid], [2, undefined]);
  } finally { s.done(); }
});

test("a pid in the queue file is its process only while that process is the one that wrote it", async (t) => {
  // A process that outlives this test's needs; a group of its own, as a job is.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
  const s = scratch();
  try {
    await until(() => isAlive(child.pid));
    if (spawnSync("ps", ["-o", "etime=", "-p", String(child.pid)], { encoding: "utf8" }).status !== 0) return t.skip("no ps here to read a start time from");
    const now = new Date().toISOString(), longAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    assert.equal(sameProcess(child.pid, now), true);
    assert.equal(sameProcess(child.pid, now, { exact: true }), true);
    // The record is minutes older than the process that has the pid now: another process, given the same number.
    assert.equal(sameProcess(child.pid, longAgo), false);
    assert.equal(sameProcess(child.pid, longAgo, { exact: true }), false);
    assert.equal(sameProcess(deadPid(), now), false);
    // A record from before this machine booted names a process that cannot be there any more, ps or no ps.
    assert.equal(sameProcess(child.pid, new Date(Date.now() - (uptime() + 3600) * 1000).toISOString()), false);
    assert.equal(sameProcess(process.pid, new Date(Date.now() - (uptime() + 3600) * 1000).toISOString()), false);

    const stale = { jobs: [], stop: false, next: 1, runner: { pid: child.pid, startedAt: longAgo } };
    addJob(stale, ["--task", "health", "--clients", "local:a"]);
    saveQueue(stale, s.path);
    assert.equal(queueRunner(s.path), null, "a reused pid is not a live runner");
    saveQueue({ ...stale, runner: { pid: child.pid, startedAt: now } }, s.path);
    assert.equal(queueRunner(s.path)?.pid, child.pid);
    await assert.rejects(() => runQueue({ path: s.path, run: async () => ({ code: 0, stdout: SAVED("r"), stderr: "" }) }), new RegExp(`already running here \\(pid ${child.pid}`));
    assert.throws(() => queueRunner(s.path, { refuse: true }), /already running here/);

    // The dead queue's job is still alive (it was silent in a long trial): taking the queue over ends
    // it before the job starts again — two copies on one daemon is what the queue is there to prevent.
    const q = loadQueue(s.path);
    Object.assign(q.jobs[0], { status: "running", attempts: 1, startedAt: now, pid: child.pid });
    q.runner = { pid: deadPid(), startedAt: longAgo };
    saveQueue(q, s.path);
    const exited = new Promise((r) => child.once("exit", (code, signal) => r(signal)));
    const events = [];
    const res = await runQueue({ path: s.path, onEvent: (e) => events.push(e), run: async () => ({ code: 0, stdout: SAVED("r2"), stderr: "" }) });
    assert.equal(await Promise.race([exited, new Promise((r) => setTimeout(() => r("still alive"), 3000).unref())]), "SIGKILL");
    assert.deepEqual(events.find((e) => e.type === "takeover").ended, [child.pid]);
    assert.deepEqual([res.ran, res.done], [1, 1]);
  } finally { try { process.kill(child.pid, "SIGKILL"); } catch { /* ended by the takeover */ } s.done(); }
});

test("a change to the queue file waits for another process's change: queue add beside a runner loses neither", async () => {
  const s = scratch();
  try {
    addJobs([["--task", "health", "--clients", "local:a"]], s.path);
    // Another process — the runner, finishing a job — is inside its change: it has read the queue and holds the lock.
    const holder = join(s.dir, "holder.mjs"), locked = join(s.dir, "locked");
    writeFileSync(holder, `
      import { writeFileSync } from "node:fs";
      const { updateQueue } = await import(process.argv[2]);
      updateQueue(process.argv[3], (q) => {
        writeFileSync(process.argv[4], "locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
        Object.assign(q.jobs[0], { status: "done", runs: ["r1"] });
      });`);
    const child = spawn(process.execPath, [holder, new URL("../src/queue.js", import.meta.url).href, s.path, locked], { stdio: "ignore", env: { PATH: process.env.PATH, RESULTS_DIR: s.dir } });
    const ended = new Promise((r) => child.once("exit", r));
    await until(() => existsSync(locked));
    // `queue add` from this terminal, now: it must wait for that change and build on it.
    const { added } = addJobs([["--task", "hello", "--clients", "local:b"]], s.path);
    assert.equal(await ended, 0);
    const end = loadQueue(s.path);
    assert.deepEqual(end.jobs.map((j) => [j.id, j.status, j.runs]), [["q1", "done", ["r1"]], [added[0].id, "pending", []]], "the runner's update and the added job are both there");
    assert.equal(existsSync(`${s.path}.lock`), false);

    // A lock left by a process that died inside its change is taken, by its dead pid or by its age.
    writeFileSync(`${s.path}.lock`, String(deadPid()));
    assert.equal(updateQueue(s.path, (q) => q.jobs.length), 2);
    writeFileSync(`${s.path}.lock`, String(process.pid));
    utimesSync(`${s.path}.lock`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    assert.equal(updateQueue(s.path, (q) => q.jobs.length), 2);
    // A live holder's fresh lock is waited for (here: until it counts as stale), not walked through.
    writeFileSync(`${s.path}.lock`, String(process.pid));
    const t0 = Date.now();
    updateQueue(s.path, (q) => { q.stop = true; }, { staleMs: 150 });
    assert.ok(Date.now() - t0 >= 100, "the change waited for the lock");
    assert.equal(loadQueue(s.path).stop, true);
    // A change that throws writes nothing and leaves no lock behind.
    assert.throws(() => retryJob("q99", s.path), /no job q99/);
    assert.equal(existsSync(`${s.path}.lock`), false);
  } finally { s.done(); }
});

// ---- real processes: signals (Q2) ------------------------------------------------------------------

test("signalJobs: SIGINT goes to the job, which ends itself; SIGKILL takes the job's own children with it", async () => {
  const s = scratch();
  const job = { id: "q1", attempts: 1, args: ["bench", "--task", "health"] };
  let kid = null;
  try {
    const fake = standIn(s.dir);
    const asked = spawnJob(job, { logDir: s.dir, command: fake.command, env: { PATH: process.env.PATH } });
    await until(() => existsSync(fake.ready));
    assert.equal(signalJobs("SIGINT"), 1);
    const cut = await asked;
    assert.deepEqual([cut.code, readOutcome(cut).outcome], [130, "interrupted"]);
    assert.match(readFileSync(join(s.dir, "q1.1.log"), "utf8"), /interrupted: no trial had completed/);

    rmSync(fake.ready);
    const killed = spawnJob({ ...job, attempts: 2 }, { logDir: s.dir, command: fake.command, env: { PATH: process.env.PATH } });
    await until(() => existsSync(fake.ready) && readFileSync(fake.ready, "utf8") !== "");
    kid = fake.kid();
    assert.ok(isAlive(kid));
    assert.equal(signalJobs("SIGKILL"), 1);
    const res = await killed;
    assert.equal(res.signal, "SIGKILL");
    assert.equal(readOutcome(res).outcome, "failed", "a kill nobody can answer is not an interruption to resume from");
    await until(() => !isAlive(kid), 3000).catch(() => {});
    assert.equal(isAlive(kid), false, "what the job started did not outlive it");
    assert.equal(signalJobs("SIGINT"), 0, "nothing in flight");
  } finally { if (kid) { try { process.kill(kid, "SIGKILL"); } catch { /* gone, as it should be */ } } s.done(); }
});

test("queue run: a hangup stops the queue and interrupts its jobs, waits for them, and leaves them for the next run", async () => {
  const { queueCommand } = await import("../src/cli-extra.js");
  const s = scratch();
  try {
    const said = [];
    const io = { log: (m) => said.push(String(m)), error: (m) => said.push(String(m)), path: s.path, env: {} };
    assert.equal(await queueCommand(["add", "--task", "health", "--clients", "openai:x"], io), 0);
    assert.match(said.join("\n"), /queued q1 {2}bench --task health --clients openai:x {3}\[openai\]\n1 job\(s\) waiting — start them with/);
    const fake = standIn(s.dir);
    const signals = new EventEmitter();
    const running = queueCommand(["run"], { ...io, signals, run: (job, hooks) => spawnJob(job, { ...hooks, logDir: s.dir, command: fake.command, env: { PATH: process.env.PATH } }) });
    await until(() => existsSync(fake.ready));
    assert.equal(loadQueue(s.path).jobs[0].pid > 0, true, "the job's pid is on its record while it runs");
    // A second `queue run` meanwhile is refused, and `queue add` says who will start the job.
    assert.equal(await queueCommand(["run"], io), 1);
    assert.match(said.at(-1), /queue: a queue is already running here \(pid \d+/);
    assert.equal(await queueCommand(["add", "--task", "hello", "--clients", "openai:x"], io), 0);
    assert.match(said.at(-1), new RegExp(`the queue that is running \\(pid ${process.pid}\\) starts them`));
    signals.emit("SIGHUP"); // the terminal closed
    assert.equal(await running, 2, "jobs are left: exit 2");
    const end = loadQueue(s.path);
    assert.deepEqual(end.jobs.map((j) => [j.id, j.status, j.attempts]), [["q1", "pending", 1], ["q2", "pending", 0]]);
    assert.match(end.jobs[0].note, /interrupted before a trial completed/);
    assert.deepEqual([end.stop, end.runner, end.jobs[0].pid], [true, undefined, undefined]);
    assert.equal(signals.listenerCount("SIGHUP") + signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM"), 0, "the handlers are taken off again");
    // The next `queue run` picks both up.
    const code = await queueCommand(["run"], { ...io, signals, run: async (job) => ({ code: 0, stdout: SAVED(`run-${job.id}`), stderr: "" }) });
    assert.equal(code, 0);
    assert.deepEqual(loadQueue(s.path).jobs.map((j) => [j.status, j.runs]), [["done", ["run-q1"]], ["done", ["run-q2"]]]);
  } finally { s.done(); }
});

// ---- queue run's exit code, and what queue add prints (Q8, Q9) -------------------------------------

test("queue run exits 1 when a queued job's gate failed and 2 when one could not be judged", async () => {
  const { queueCommand } = await import("../src/cli-extra.js");
  const s = scratch();
  try {
    const said = [];
    const io = { log: (m) => said.push(String(m)), error: (m) => said.push(String(m)), path: s.path, env: {}, signals: new EventEmitter() };
    const once = async (code) => {
      await queueCommand(["clear", "--all"], io);
      assert.equal(await queueCommand(["add", "suite", "nightly", "--clients", "vllm:ckpt"], io), 0);
      return queueCommand(["run"], { ...io, run: async () => ({ code, stdout: SAVED("r1"), stderr: "" }) });
    };
    // A queued `suite nightly` whose gate failed: the run is saved and the job is done, and the queue says no.
    assert.equal(await once(1), 1);
    assert.match(said.at(-1), /1 job\(s\) run: 1 done, 0 failed, 0 left · 1 with a failed gate/);
    assert.deepEqual([loadQueue(s.path).jobs[0].status, loadQueue(s.path).jobs[0].gate], ["done", "fail"]);
    assert.equal(await once(2), 2);
    assert.match(said.at(-1), /1 with a gate that could not be judged/);
    assert.equal(await once(0), 0);
    // The verdict is the last saved run's: a job run again cleanly does not keep the old one.
    await once(1);
    retryJob("q4", s.path);
    assert.equal(loadQueue(s.path).jobs[0].gate, undefined);
    assert.equal(await queueCommand(["run"], { ...io, run: async () => ({ code: 0, stdout: SAVED("r2"), stderr: "" }) }), 0);
  } finally { s.done(); }
});

test("queue add prints the endpoints a job will hold: a local judge's server with the client's, one daemon once", async () => {
  const { queueCommand } = await import("../src/cli-extra.js");
  const s = scratch();
  try {
    const said = [];
    const io = { log: (m) => said.push(String(m)), error: (m) => said.push(String(m)), path: s.path };
    const keys = () => said.at(-2).match(/\[(.*)\]$/)[1].split(", ");
    await queueCommand(["add", "--task", "explain", "--clients", "openai:gpt-4o-mini"], { ...io, env: {} });
    assert.deepEqual(keys(), ["openai"]);
    // The judge named on the line, or BENCH_JUDGE for a line that names none, is a model on the local daemon.
    await queueCommand(["add", "--task", "explain", "--clients", "openai:gpt-4o-mini", "--judge", "local:gemma4:12b-mlx"], { ...io, env: {} });
    const withJudge = keys();
    assert.equal(withJudge.length, 2);
    assert.match(withJudge.find((k) => k !== "openai"), /^[^/]+:\d+$/, "a server is its host and port, not a URL");
    await queueCommand(["add", "--task", "explain", "--clients", "openai:gpt-4o-mini"], { ...io, env: { BENCH_JUDGE: "local:gemma4:12b-mlx" } });
    assert.deepEqual(keys(), withJudge);
    await queueCommand(["add", "--task", "wordmath4", "--clients", "local:ornith-1.5:9b"], { ...io, env: {} });
    assert.deepEqual(keys(), withJudge.filter((k) => k !== "openai"), "the judge sits on the daemon this job measures on");
    // A hosted judge holds nothing.
    await queueCommand(["add", "--task", "explain", "--clients", "local:a", "--judge", "openai:gpt-4o-mini"], { ...io, env: {} });
    assert.deepEqual(keys(), withJudge.filter((k) => k !== "openai"));
    // A line as the README writes it.
    assert.equal(await queueCommand(["add", "npm", "run", "bench", "--", "--task", "health", "--clients", "openai:x"], { ...io, env: {} }), 0);
    assert.deepEqual(loadQueue(s.path).jobs.at(-1).args, ["bench", "--task", "health", "--clients", "openai:x"]);
  } finally { s.done(); }
});
