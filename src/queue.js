// queue.js — unattended multi-job sessions: bench lines run one at a time per endpoint.
//
// A night of local runs is a list of jobs, and the first list ran as a shell loop in a scratch
// folder: it could not tell a refused preflight from a finished run, re-ran nothing, and was gone
// with the folder. This is that loop in the bench. A job is a `cli.js` line (`bench …`, `suite …`,
// `gauge …`, `replay …`); jobs that share an endpoint run one after another — a second model on the
// same daemon evicts the first — while jobs on different hosts run side by side. A job the
// preflight refuses (exit 2, "not started") waits and is tried again instead of failing the queue;
// a job that ends `partial` is followed by one second pass (a `--holes` fill of a matrix run, the
// unfinished families of a gauge walked again); a job cut before its first trial completed goes
// back in line; a finished job is recorded, so a queue that is stopped or killed resumes where it
// was — under what its cut attempt left of its --max-cost, where that attempt's saved run says what it
// spent (`afterCut`). The queue is one JSON file under the results root (`queue.json`). Every change to it —
// the runner's, and `queue add`, `stop`, `clear` and `retry` from another terminal — is read,
// made and written under a lock file beside it, and the file is renamed into place, so no reader
// sees half a queue and no writer loses another's change. The file names the process running it
// (`runner`): a second `queue run` is refused while that process lives and takes over when it is
// gone. Every job's output is kept under `queue-logs/`.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, statSync, createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { uptime } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resultsRoot } from "./results.js";
import { describeSpent, describeUncounted, money } from "./prices.js";

export const QUEUE_DEFAULTS = { retryWaitMs: 5 * 60_000, maxAttempts: 6 };
// The cli subcommands a job may be. A line that starts with a flag is a bench line.
export const JOB_COMMANDS = ["bench", "suite", "gauge", "replay", "aggregate"];

export const queuePath = () => join(resultsRoot(), "queue.json");
export const queueLogDir = () => join(resultsRoot(), "queue-logs");

export function loadQueue(path = queuePath()) {
  if (!existsSync(path)) return { jobs: [], stop: false, next: 1 };
  try {
    const q = JSON.parse(readFileSync(path, "utf8"));
    const runner = Number.isInteger(q.runner?.pid) ? { runner: q.runner } : {};
    return { jobs: Array.isArray(q.jobs) ? q.jobs : [], stop: !!q.stop, next: Number.isInteger(q.next) ? q.next : (q.jobs?.length ?? 0) + 1, ...runner };
  } catch (err) {
    throw new Error(`${path} is not a readable queue file (${err.message}) — fix or remove it`);
  }
}

export function saveQueue(queue, path = queuePath()) {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(queue, null, 2));
  renameSync(tmp, path);
}

// ---- who else is here: processes, the lock, the runner ---------------------------------------------

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } };

// When the process that has `pid` now started (ms), or null where that cannot be asked (no `ps`).
// A pid outlives its process: the number in a file may by now belong to something else, and the
// start time is what tells them apart. `etime` is the one column every ps prints alike —
// [[days-]hours:]minutes:seconds since it started — which is how store.js asks the same of a run's holder.
function processStart(pid, now = Date.now()) {
  try {
    const out = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const m = out.status === 0 ? /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(out.stdout ?? "") : null;
    return m ? now - (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
  } catch { return null; }
}

/**
 * Is the process a record names still that process? It must be alive; the record (`since`) must
 * not be older than this machine's boot; and the process must not have started after the record
 * was written — that would be another process given the same pid. A minute of slack forgives a
 * clock set right in between. `exact` asks for more, for a record written as the process was
 * started and a caller about to signal it: a start time that can be read and lies within five
 * seconds of `since`. Where nothing can be told (no `ps`) a live pid is the process — except to `exact`.
 */
export function sameProcess(pid, since, { exact = false, slackMs = exact ? 5000 : 60_000, now = Date.now() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return false;
  const at = Date.parse(since ?? "");
  if (Number.isFinite(at) && at < now - uptime() * 1000 - slackMs) return false;
  const started = processStart(pid, now);
  if (started === null || !Number.isFinite(at)) return !exact;
  return exact ? Math.abs(started - at) <= slackMs : started <= at + slackMs;
}

// SIGKILL cannot be caught, so a job cannot pass it on to what it started (an arm's agent, the MCP
// bridge, a sandbox child): it goes to the job's whole group, which spawnJob made the job the leader of.
const killGroup = (pid) => {
  try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); return true; }
  catch { try { process.kill(pid, "SIGKILL"); return true; } catch { return false; } }
};

// One change at a time, across processes. The lock is a file created exclusively beside the queue
// and held for one read-change-write, a millisecond or so — so a lock that is older than `staleMs`,
// or whose holder is gone, was left by a process that died inside its change, and is taken. One
// that can be neither waited out nor taken (a directory this user cannot write) is an error by
// name, not a wait without end.
const LOCK_STALE_MS = 5000;
const held = new Set();
const pauseSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
function withLock(path, fn, { staleMs = LOCK_STALE_MS } = {}) {
  const lock = `${path}.lock`;
  if (held.has(lock)) return fn(); // a change made from inside a change is part of it
  mkdirSync(join(path, ".."), { recursive: true });
  for (const giveUp = Date.now() + 3 * staleMs + 1000; ; ) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() > giveUp) throw new Error(`${lock} is held and cannot be taken — remove it if no queue command is running`);
      let stale = false;
      try { const holder = Number(readFileSync(lock, "utf8")); stale = Date.now() - statSync(lock).mtimeMs > staleMs || (holder > 0 && !alive(holder)); } catch { /* released between the two looks */ }
      if (stale) { try { unlinkSync(lock); } catch { /* another waiter took it first */ } } else pauseSync(5);
    }
  }
  held.add(lock);
  try { return fn(); } finally { held.delete(lock); try { unlinkSync(lock); } catch { /* taken as stale: nothing to release */ } }
}

/**
 * Read, change, write, as one step no other process can come between: the queue is read again under
 * the lock for every change, so the runner's update and a `queue add` from another terminal both
 * land whichever order they come in. A `change` that throws writes nothing.
 */
export function updateQueue(path, change, lock) {
  return withLock(path, () => {
    const queue = loadQueue(path);
    const out = change(queue);
    saveQueue(queue, path);
    return out;
  }, lock);
}

// The queue files this process is running: its own pid in a file's `runner` is a live runner only for these.
const active = new Set();
const liveRunner = (queue, path) => {
  const r = queue.runner;
  return r && (r.pid === process.pid ? active.has(resolve(path)) : sameProcess(r.pid, r.startedAt)) ? r : null;
};

const alreadyRunning = (r) => new Error(`a queue is already running here (pid ${r.pid}, since ${r.startedAt}) — it picks up what "queue add" hands it, and "queue stop" ends it after its jobs in flight`);

/**
 * The process running this queue file — { pid, startedAt } — or null when none is (a record whose
 * process is gone counts as none). With `refuse` a live one is thrown, as the error `runQueue`
 * gives: for a caller with something to start before the queue (a webserver of its own).
 */
export function queueRunner(path = queuePath(), { refuse = false } = {}) {
  const r = liveRunner(loadQueue(path), path);
  if (r && refuse) throw alreadyRunning(r);
  return r;
}

/** A line of text as an argv: quotes group, a backslash escapes, a leading "#" is a comment. */
export function splitLine(line) {
  const out = [];
  let cur = "", quote = null, has = false;
  const s = String(line ?? "").trim();
  if (!s || s.startsWith("#")) return [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; has = true; }
    else if (ch === "\\" && i + 1 < s.length) { cur += s[++i]; has = true; }
    else if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ""; has = false; }
    else cur += ch;
  }
  if (quote) throw new Error(`unclosed ${quote} in: ${s}`);
  if (cur || has) out.push(cur);
  return out;
}

// The package's own scripts, as the command each runs: `npm run bench -- …` is a cli line, `npm run
// one -- …` a bench line. A line copied from the README is a job whichever way it was written there.
const NPM_SCRIPTS = { bench: [], one: ["bench"], aggregate: ["aggregate"] };
const SCRIPT_FILES = { cli: [], bench: ["bench"], aggregate: ["aggregate"] };

/**
 * A job's argv as the cli takes it: a leading `node src/cli.js` or `npm run bench --` is dropped,
 * `node src/bench.js` / `npm run one --` and `node src/aggregate.js` / `npm run aggregate --` are
 * the `bench` and `aggregate` commands, and a bare flag line is a bench line.
 */
export function normalizeJob(argv) {
  let a = [...argv];
  if (a[0] === "npm" && a[1] === "run" && Object.hasOwn(NPM_SCRIPTS, a[2] ?? "")) a = [...NPM_SCRIPTS[a[2]], ...a.slice(a[3] === "--" ? 4 : 3)];
  else {
    if (a[0] === "node" || /(^|\/)node$/.test(a[0] ?? "")) a = a.slice(1);
    const file = (a[0] ?? "").match(/(?:^|\/)src\/(bench|aggregate|cli)\.js$/)?.[1];
    if (file) a = [...SCRIPT_FILES[file], ...a.slice(1)];
  }
  if (!a.length) throw new Error("an empty job");
  if (a[0].startsWith("-")) a = ["bench", ...a];
  if (!JOB_COMMANDS.includes(a[0])) throw new Error(`a job is one of ${JOB_COMMANDS.join(", ")} — got "${a[0]}"`);
  if (a.includes("--json")) throw new Error("a job cannot use --json: the queue reads the run's own closing lines");
  return a;
}

// The value a job's command will take: of a flag given twice, the last (args.js).
const valueOf = (argv, flag) => { const i = argv.lastIndexOf(flag); return i !== -1 && argv[i + 1] ? argv[i + 1].trim() : null; };
// The same line with that value in its place, or the flag added at the end.
const withFlag = (argv, flag, value) => { const i = argv.lastIndexOf(flag); return i === -1 ? [...argv, flag, value] : argv.with(i + 1, value); };
const providerOf = (client) => String(client).split("@")[0].split(":")[0];

// The clients a job names: --clients a,b (bench, suite, replay) with the --against of a `suite focus`,
// which runs both sides, or the first positional of a gauge.
export function clientsOfJob(argv) {
  const listed = (flag) => { const i = argv.indexOf(flag); return i !== -1 && argv[i + 1] ? argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean) : []; };
  const named = [...listed("--clients"), ...listed("--against")];
  if (named.length) return named;
  if (argv[0] === "gauge" && argv[1] && !argv[1].startsWith("-")) return argv[1].split(",").map((s) => s.trim()).filter(Boolean);
  const p = argv.indexOf("--provider"), m = argv.indexOf("--model");
  if (p !== -1 && argv[p + 1]) return [`${argv[p + 1]}${m !== -1 && argv[m + 1] ? `:${argv[m + 1]}` : ""}`];
  return [];
}

/** The saved run a job replays (`replay <run>`, or `--replay <run>` on a bench line), or null. */
export const replayedRun = (argv) => (argv[0] === "replay" && argv[1] && !argv[1].startsWith("-") ? argv[1] : valueOf(argv, "--replay"));

const LOOPBACK = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i;

/**
 * A server's address as an endpoint key: its host and port, whatever the path, with every name of
 * this machine read as one — `http://localhost:11434/v1` and `http://127.0.0.1:11434` are one
 * daemon, and one daemon is one endpoint. Two ports on one host are two servers.
 */
export function endpointKey(address) {
  if (!address) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `http://${address}`);
    return `${LOOPBACK.test(u.hostname) ? "localhost" : u.hostname}:${u.port || (u.protocol === "https:" ? 443 : 80)}`;
  } catch { return String(address); }
}

/**
 * The endpoints a job occupies, as keys: a client's provider, or for a local provider its server
 * (`endpointKey` of its address, so two names for one daemon are one endpoint). `addressOf(provider)`
 * → url or null is injected so this stays testable. `clients` are the names recorded for a job
 * whose line names none (a fill takes its parent's); a job with neither holds the key "*" and runs
 * alone. The judge — `--judge`, else `judge`: the one the run will fall back on — holds its
 * endpoint when that is a local server: a judge model loaded on a daemon evicts the model being
 * measured there. A hosted judge holds nothing: it evicts no one, and with BENCH_JUDGE set it
 * would put every job on one key.
 */
export function endpointsOfJob(argv, addressOf = () => null, { clients = null, judge = null } = {}) {
  const named = clientsOfJob(argv);
  const measured = named.length ? named : clients ?? [];
  if (!measured.length) return ["*"];
  const keyOf = (client) => endpointKey(addressOf(providerOf(client))) ?? providerOf(client);
  const keys = new Set(measured.map(keyOf));
  const judging = valueOf(argv, "--judge") ?? judge;
  if (judging && addressOf(providerOf(judging))) keys.add(keyOf(judging));
  return [...keys].sort();
}

/**
 * How a queue reads a job's endpoints. Beyond the line itself: the clients and judge recorded on
 * the job (a second pass), then those of the saved run it replays (`configOf(runId)` → that run's
 * `config`, or null — a replay takes its parent's clients and judge wherever its line is silent),
 * then `envJudge` (BENCH_JUDGE), which is the order bench itself resolves them in.
 */
export function endpointReader({ addressOf = () => null, envJudge = null, configOf = null } = {}) {
  return (job) => {
    const id = configOf ? replayedRun(job.args) : null;
    const from = id ? configOf(id) : null;
    return endpointsOfJob(job.args, addressOf, { clients: job.clients ?? from?.clients ?? null, judge: job.judge ?? from?.judge ?? envJudge });
  };
}

export function addJob(queue, argv, { now = new Date(), note = null } = {}) {
  const args = normalizeJob(argv);
  const job = { id: `q${queue.next}`, args, status: "pending", attempts: 0, addedAt: now.toISOString(), runs: [], ...(note ? { note } : {}) };
  queue.next += 1;
  queue.jobs.push(job);
  return job;
}

/**
 * Add job lines to the queue file, all or none, as one change under the lock — which is what makes
 * `queue add` safe beside a queue that is running. → { added, open, stop }: the new jobs, how many
 * jobs now wait their turn, and whether the queue has been told to stop.
 */
export function addJobs(argvs, path = queuePath(), opts) {
  return updateQueue(path, (q) => ({ added: argvs.map((argv) => addJob(q, argv, opts)), open: q.jobs.filter((j) => j.status === "pending" || j.status === "waiting").length, stop: q.stop }));
}

// The signals that ask a job to stop. A job that dies of another (SIGKILL from the kernel's memory
// killer, a crash) was not asked anything, and running it again would as likely end the same way.
const ASKED_TO_STOP = new Set(["SIGINT", "SIGTERM", "SIGHUP"]);

/**
 * What a finished job's exit code and closing lines say.
 *   done         the run was saved (a gate may have failed: `gate` says so) — also when it was
 *                stopped by its time box or its cost cap, which are planned stops
 *   refused      the preflight said no, or a bare local provider's server could not say what it holds
 *                (`expandServed`) — nothing ran; try again later
 *   partial      an endpoint went down mid-run and trials were skipped, or the job was stopped with
 *                trials completed — the run is saved and a second pass can finish it
 *                (what a cost cap left of the job's money is `spent`: see `secondPass`)
 *   interrupted  the job was stopped before a trial completed (Ctrl-C in the preflight or the first
 *                trial, a kill): nothing was saved and nothing is wrong with it — it goes back in line
 *   failed       bad arguments or a crash — trying again would repeat it
 */
export function readOutcome({ code, stdout = "", stderr = "", signal = null }) {
  const runId = [...String(stdout).matchAll(/saved: results\/runs\/([A-Za-z0-9._-]+)\.json/g)].map((m) => m[1]).at(-1) ?? null;
  const text = `${stdout}\n${stderr}`;
  if (/not started — something this run needs is not answering/.test(text)) {
    const why = text.split("\n").filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim()).slice(0, 3).join("; ");
    return { outcome: "refused", runId: null, note: why || "the preflight refused the run" };
  }
  const err = String(stderr).match(/"error":\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? String(stderr).trim().split("\n").filter(Boolean).at(-1) ?? `exit ${code}`;
  // The same outage, met before the preflight: which models `--clients local` stands for is asked of
  // the server. It is what ended the job only where it is in the error the job ended with — under
  // --skip-missing it is a remark on the way.
  if (code === 1 && !runId && /: its model list could not be read from /.test(err)) return { outcome: "refused", runId: null, note: err.slice(0, 300) };
  // Interrupted (Ctrl-C, a kill): the completed trials were saved as a cancelled run and the rest
  // can be run — the same shape as an outage, not a gate that could not be judged. A gauge names
  // the families its walk did not finish and the instance seed, which is what its second pass needs.
  const cut = stdout.match(/^(?:partial|interrupted): (.*)$/m);
  // A run under --max-cost says what it spent, and whether that ended it. One that reached its cap is
  // done, whatever else befell it: a second pass would spend what nobody approved.
  const cost = stdout.match(/^cost cap: \D*(\d+(?:\.\d+)?).*$/m);
  if (cost && runId && / — reached: /.test(cost[0])) {
    const gate = code === 1 ? "fail" : code === 2 && /^verdict: /m.test(stdout) ? "incomplete" : null;
    return { outcome: "done", runId, ...(gate ? { gate } : {}), note: `${cost[0].split(" — reached: ")[0]}: stopped there, with no second pass${gate ? ` — ${gate === "fail" ? "a gate failed" : "a gate could not be judged"}` : ""}` };
  }
  if (cut && runId) {
    const unfinished = (cut[1].match(/not finished: ([^;]+)/)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const seed = cut[1].match(/instances #(\d+)/)?.[1];
    return { outcome: "partial", runId, note: cut[1].slice(0, 200), unfinished, instanceSeed: seed ? Number(seed) : null, ...(cost ? { spent: Number(cost[1]) } : {}) };
  }
  if (/has no holes: every planned trial/.test(stdout)) return { outcome: "done", runId: null, note: "nothing left to fill" };
  if (code === 0) return { outcome: "done", runId, note: runId ? null : "finished without a saved run" };
  if (runId) {
    // A saved run with a non-zero exit: a gate failed (1) or could not be judged (2).
    return { outcome: "done", runId, gate: code === 1 ? "fail" : "incomplete", note: code === 1 ? "a gate failed" : "a gate could not be judged" };
  }
  // Stopped with nothing to save: bench's own word for it, its exit code (130, also after a second
  // signal), or a death by the signal itself — the preflight has no handler installed yet.
  if (signal ? ASKED_TO_STOP.has(signal) : code === 130 || /^interrupted: no trial had completed/m.test(stdout)) {
    return { outcome: "interrupted", runId: null, note: "interrupted before a trial completed — nothing was saved" };
  }
  if (signal) return { outcome: "failed", runId: null, note: `killed by ${signal}` };
  return { outcome: "failed", runId: null, note: err.slice(0, 300) };
}

/** The jobs that can start now: pending (or waiting and due), in order, none sharing an endpoint with a running job or with each other. */
export function startable(queue, { busy = new Set(), now = Date.now(), endpointsOf = endpointReader() } = {}) {
  const taken = new Set(busy);
  const out = [];
  for (const job of queue.jobs) {
    if (job.status !== "pending" && job.status !== "waiting") continue;
    const keys = endpointsOf(job);
    // An earlier job waiting on an endpoint keeps its place: later jobs for that endpoint do not jump it.
    // (A time that cannot be read is no wait at all — a job must not sit behind one for ever.)
    const due = job.status === "pending" || !(Date.parse(job.notBefore ?? "") > now);
    const free = !keys.some((k) => taken.has(k) || taken.has("*")) && !(keys.includes("*") && taken.size);
    for (const k of keys) taken.add(k);
    if (due && free) out.push(job);
  }
  return out;
}

/** The earliest moment after `after` at which a waiting job comes due, or null — the next time the clock alone changes what can start. */
export function nextDue(queue, after = -Infinity) {
  const times = queue.jobs.filter((j) => j.status === "waiting" && j.notBefore).map((j) => Date.parse(j.notBefore)).filter((t) => t > after);
  return times.length ? Math.min(...times) : null;
}

const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));

// Run one job as a child `node src/cli.js <args>`, its output kept in a log file; resolves to
// { code, stdout, stderr } with the closing part of each stream (the lines the outcome is read from).
const inFlight = new Set();

/**
 * Send `signal` to every job this process has in flight; returns how many were signalled. A signal
 * a job can catch goes to the job alone — it ends what it started and saves what it completed.
 * SIGKILL goes to the job's whole group, or what the job started would outlive it.
 */
export function signalJobs(signal = "SIGINT") {
  let n = 0;
  for (const child of inFlight) { try { if (signal === "SIGKILL" && child.pid ? killGroup(child.pid) : child.kill(signal)) n += 1; } catch { /* gone already */ } }
  return n;
}

// One attempt at a job, by a name no other has: a queue file started afresh counts its ids from q1 again.
// The job's process is told it (BENCH_QUEUE_JOB) and writes it on the run it saves (`config.queueJob`),
// which is how a queue that takes over finds what an attempt it never saw the end of had saved.
const attemptOf = (job) => `${job.id} ${job.startedAt ?? ""}`;

/** The run an attempt at a job saved, or null: found by its name among the run files written since it started. */
export function savedByAttempt(job, dir) {
  const name = attemptOf(job), since = Date.parse(job.startedAt ?? "") - 60_000; // a minute's slack, for a clock set right in between
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse(); } catch { /* no runs yet */ }
  for (const file of files) {
    try {
      if (statSync(join(dir, file)).mtimeMs < since) continue;
      const text = readFileSync(join(dir, file), "utf8");
      const run = text.includes(JSON.stringify(name)) ? JSON.parse(text) : null;
      if (run?.config?.queueJob === name) return run;
    } catch { /* not a run, or gone since the listing */ }
  }
  return null;
}

/**
 * What a job that was cut with its queue may still spend. Its --max-cost is one amount for the job,
 * however many attempts it takes, so the next one gets what `run`, the run the cut attempt saved, says
 * was left: { args, about } — the line to start and what to say of it. With `done` it is not started
 * again, by the rule of a job that lived to say so (`readOutcome`): nothing is left, the cap is what
 * ended the run, or a trial as dear as its dearest would pass what is left — the first trial of a new
 * attempt always may start, and would spend what nobody approved. Then the run is the job's, and so is
 * the verdict of its `gate`. An attempt that was killed saved no run, and then nobody knows what it
 * spent: the job starts under its whole amount, and says so. Null for a job with no cap.
 */
export function afterCut(args, run) {
  const amount = Number(valueOf(args, "--max-cost") ?? NaN);
  if (!Number.isFinite(amount)) return null;
  if (!Number.isFinite(run?.spent?.amount)) return { args, about: `what its cut attempt spent is not known (it left no saved run that says): started again under its whole --max-cost ${amount}, which does not count that` };
  const spent = `its cut attempt (run ${run.id}): ${describeSpent(amount, run.spent)}${describeUncounted(run.spent)}`;
  const left = Number((amount - run.spent.amount).toFixed(5));
  const dearest = (run.rows ?? []).reduce((most, r) => (!r?.cost?.unpriced && r?.cost?.usd > most ? r.cost.usd : most), 0);
  const over = !(left > 0) ? "nothing is left of its cost cap"
    : run.status === "budget" ? "its cost cap ended it"
    : dearest > left * (1 + 1e-9) ? `another trial as dear as its dearest (${money(dearest, run.spent.currency)}) would pass its cost cap`
    : null;
  if (!over) return { args: withFlag(args, "--max-cost", String(left)), about: `${spent} — started again under the ${left} that is left` };
  const gate = { 1: "fail", 2: "incomplete" }[run.gates?.exitCode] ?? null;
  return { args, done: true, ...(gate ? { gate } : {}), about: `${spent} — ${over}, so it is not started again${gate ? ` — ${gate === "fail" ? "a gate failed" : "a gate could not be judged"}` : ""}` };
}

// `command` is what a job's argv is handed to: this checkout's cli (a test names a stand-in).
export function spawnJob(job, { env = process.env, logDir = queueLogDir(), onSpawn = null, command = [process.execPath, cliPath] } = {}) {
  return new Promise((resolve) => {
    mkdirSync(logDir, { recursive: true });
    const log = createWriteStream(join(logDir, `${job.id}.${job.attempts}.log`));
    log.write(`$ node src/cli.js ${job.args.join(" ")}\n`);
    // A group of its own (not on Windows, where that opens a console): Ctrl-C in the queue's terminal
    // reaches the queue alone, so "stop after the jobs in flight" is what happens. `signalJobs` is
    // how the queue passes a signal on when it is asked a second time.
    const child = spawn(command[0], [...command.slice(1), ...job.args], { env: { ...env, BENCH_QUEUE_JOB: attemptOf(job) }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    inFlight.add(child);
    child.once("close", () => inFlight.delete(child));
    child.once("error", () => inFlight.delete(child));
    onSpawn?.(child);
    const tail = { stdout: "", stderr: "" };
    const keep = (name) => (chunk) => { const s = chunk.toString(); log.write(s); tail[name] = (tail[name] + s).slice(-20_000); };
    child.stdout.on("data", keep("stdout"));
    child.stderr.on("data", keep("stderr"));
    child.on("error", (err) => { log.end(); resolve({ code: 1, stdout: tail.stdout, stderr: `${tail.stderr}\n${err.message}` }); });
    child.on("close", (code, signal) => { log.end(); resolve({ code: code ?? (signal ? 130 : 1), stdout: tail.stdout, stderr: tail.stderr, signal }); });
  });
}

/**
 * The one job that follows a partial one, or null when there is nothing for one to do. A matrix run
 * is filled: `bench --replay <run> --holes` runs its missing trials on the same seeds. A gauge is
 * not a matrix — its next trial depends on the last, so its holes are not trials but walks: the
 * families it did not finish are walked again, on the instance seed the first pass drew, as a gauge
 * run of their own. A gauge stopped after its last walk had ended left none: no second pass, where
 * repeating the line would walk every family again.
 *
 * The two limits of a job's line hold for both its passes. Its --timeout goes with a fill, which
 * would take the environment's before the one its parent recorded; its --max-cost is one amount for
 * the job, so the second pass gets what the first left of it (`out.spent`) — and where nothing is
 * left, or the first did not say, there is no second pass.
 */
export function secondPass(args, out) {
  const amount = valueOf(args, "--max-cost");
  const left = amount === null ? null : Number((Number(amount) - (out.spent ?? NaN)).toFixed(5));
  if (left !== null && !(left > 0)) return null;
  if (args[0] !== "gauge") {
    const timeout = valueOf(args, "--timeout");
    return { args: ["bench", "--replay", out.runId, "--holes", ...(timeout ? ["--timeout", timeout] : []), ...(left !== null ? ["--max-cost", String(left)] : [])], note: `fills ${out.runId}` };
  }
  if (!out.unfinished?.length) return null;
  let next = withFlag(args, "--families", out.unfinished.join(","));
  if (left !== null) next = withFlag(next, "--max-cost", String(left));
  if (Number.isInteger(out.instanceSeed) && !next.includes("--instance-seed")) next = withFlag(next, "--instance-seed", String(out.instanceSeed));
  return { args: next, note: `walks again what ${out.runId} did not finish: ${out.unfinished.join(", ")}` };
}

// A wait that can be called off: the queue wakes for whichever comes first, and the timer of a wait
// that lost must not hold the process open after the queue has drained.
const pause = (ms, signal) => new Promise((done) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});

/**
 * Run the queue until it is drained or told to stop. Jobs start as their endpoints come free; a
 * refused job waits `retryWaitMs` and is tried again up to `maxAttempts` times; a partial job gets
 * one second pass (`secondPass`: a fill of a matrix run, the unfinished families of a gauge); a job
 * stopped before a trial completed goes back in line. The loop wakes for whichever comes first — a
 * running job ending, a waiting job coming due, or `pollMs`, which is how a job added, retried or
 * a stop asked for from another terminal is seen while a long job runs. `run(job, { onSpawn })` →
 * { code, stdout, stderr, signal } is the child (injected in tests), `sleep(ms, signal)` the wait;
 * `onEvent` hears `takeover` (with what is said of a restarted job's cost cap), `job-start`, `job-end`
 * (with the outcome) and `waiting`.
 * One process runs a queue file at a time: this rejects while the runner the file names is alive.
 * Resolves to { ran, done, failed, waiting, pending, stopped }.
 */
export async function runQueue({ path = queuePath(), run = spawnJob, sleep = pause, now = () => Date.now(), retryWaitMs = QUEUE_DEFAULTS.retryWaitMs, maxAttempts = QUEUE_DEFAULTS.maxAttempts, endpointsOf = endpointReader(), onEvent = null, pollMs = 5000 } = {}) {
  // Take the queue over, or leave it to the process that has it. A job the last runner left
  // "running" starts again — a run is one file, saved at its end — and where that job's own process
  // can still be told (its pid, started when the job was) it is ended first: it has lost the pipe
  // its outcome was read from, and a second copy beside it on one daemon is what a queue is for
  // preventing. The process clock, not `now`: a runner is told from a reused pid by when it started.
  const took = updateQueue(path, (q) => {
    const there = liveRunner(q, path);
    if (there) throw alreadyRunning(there);
    const left = q.jobs.filter((j) => j.status === "running").map((j) => ({ id: j.id, pid: j.pid, startedAt: j.startedAt }));
    for (const j of q.jobs) if (j.status === "running") { j.status = "pending"; j.note = "restarted — the queue that was running it stopped"; delete j.pid; }
    const from = q.runner ?? null;
    q.stop = false;
    q.runner = { pid: process.pid, startedAt: new Date().toISOString() };
    return { from, left };
  });
  active.add(resolve(path));
  const orphans = took.left.filter((j) => sameProcess(j.pid, j.startedAt, { exact: true })).map((j) => j.pid);
  for (const pid of orphans) killGroup(pid);
  // A job under a cost cap goes on with what is left of it. Looked up once its own process is gone, which
  // could still have been saving; the runs lie beside the queue file, in the one results directory.
  const caps = [];
  for (const cut of took.left) {
    updateQueue(path, (q) => {
      const j = q.jobs.find((x) => x.id === cut.id);
      const run = j && valueOf(j.args, "--max-cost") !== null ? savedByAttempt(cut, join(dirname(path), "runs")) : null;
      const next = j ? afterCut(j.args, run) : null;
      if (!next) return;
      j.args = next.args;
      if (run && !j.runs.includes(run.id)) j.runs.push(run.id);
      // What the last attempt came to is the note of a job that is over (`retry` replaces it); what a
      // job starts again under outlasts the attempt.
      if (next.done) { j.status = "done"; j.note = next.about; j.finishedAt = run.finishedAt ?? new Date(now()).toISOString(); if (next.gate) j.gate = next.gate; else delete j.gate; }
      else j.about = [j.about, next.about].filter(Boolean).join("; ");
      caps.push({ id: j.id, about: next.about, done: !!next.done, gate: next.gate ?? null });
    });
  }
  if (took.from || took.left.length) onEvent?.({ type: "takeover", from: took.from, restarted: took.left.map((j) => j.id).filter((id) => !caps.some((c) => c.id === id && c.done)), ended: orphans, caps });

  const running = new Map(); // job id → { promise, keys }
  let ran = 0;
  const finish = (job, res) => {
    const out = readOutcome(res);
    const ended = updateQueue(path, (q) => {
      const j = q.jobs.find((x) => x.id === job.id);
      if (!j) return null;
      j.finishedAt = new Date(now()).toISOString();
      j.exit = res.code;
      delete j.pid;
      if (out.runId && !j.runs.includes(out.runId)) j.runs.push(out.runId);
      // The gate is the last saved run's: a clean run after a retry does not keep an old verdict.
      if (out.gate) j.gate = out.gate; else if (out.outcome === "done") delete j.gate;
      const again = out.outcome === "partial" && !j.fill ? secondPass(j.args, out) : null;
      if (out.outcome === "refused") {
        if (j.attempts >= maxAttempts) { j.status = "failed"; j.note = `refused ${j.attempts} times — ${out.note}`; }
        else { j.status = "waiting"; j.notBefore = new Date(now() + retryWaitMs).toISOString(); j.note = out.note; }
      } else if (out.outcome === "interrupted") {
        // Nothing was saved and nothing is wrong with the line: back in line, for this queue if it
        // goes on and for the next `queue run` if it was told to stop. The attempt counts, so a job
        // that is cut every time ends as failed instead of going round for ever.
        if (j.attempts >= maxAttempts) { j.status = "failed"; j.note = `interrupted ${j.attempts} times — ${out.note}`; }
        else { j.status = "pending"; j.note = out.note; }
      } else if (again) {
        // One pass over what the outage cost, as a job of its own right behind this one. Its line may
        // name no client (a fill takes its parent run's), so the names its parent held are recorded
        // on it — names, not keys: a later `queue run` maps them with the addresses it has. Without
        // them it would hold every endpoint, and while it waits for the one that went down nothing
        // else could start anywhere.
        j.status = "done"; j.note = `partial — ${out.note}`;
        const fill = { id: `q${q.next}`, args: again.args, status: "pending", attempts: 0, addedAt: new Date(now()).toISOString(), runs: [], fill: true, of: j.id, about: again.note };
        const named = clientsOfJob(j.args), names = named.length ? named : j.clients ?? [];
        if (names.length && !clientsOfJob(fill.args).length) fill.clients = names;
        const judge = valueOf(j.args, "--judge") ?? j.judge ?? null;
        if (judge && !valueOf(fill.args, "--judge")) fill.judge = judge;
        q.next += 1;
        q.jobs.splice(q.jobs.indexOf(j) + 1, 0, fill);
      } else if (out.outcome === "failed") { j.status = "failed"; j.note = out.note; }
      // `note` is what the last attempt came to, so a clean end clears it: a refusal the job got past,
      // or the remark that it was restarted, says nothing about a job that is done. What a second
      // pass is for, and what a restarted job's cap became, is kept apart (`about`) and outlasts every attempt.
      else { j.status = "done"; j.note = out.outcome === "partial" ? (j.fill ? `still partial after its second pass — ${out.note}` : out.note) : out.note ?? null; }
      return { ...j };
    });
    if (ended) onEvent?.({ type: "job-end", job: ended, outcome: out.outcome });
    return out;
  };

  try {
    let said = null; // the due time last announced: one "waiting" event for it, not one a poll
    for (;;) {
      const q = loadQueue(path);
      const busy = new Set([...running.values()].flatMap((r) => r.keys));
      if (!q.stop) {
        for (const job of startable(q, { busy, now: now(), endpointsOf })) {
          const keys = endpointsOf(job);
          updateQueue(path, (fresh) => { const j = fresh.jobs.find((x) => x.id === job.id); if (j) { j.status = "running"; j.attempts += 1; j.startedAt = new Date(now()).toISOString(); delete j.notBefore; delete j.pid; job.attempts = j.attempts; job.startedAt = j.startedAt; } });
          job.status = "running";
          onEvent?.({ type: "job-start", job: { ...job }, endpoints: keys });
          ran++;
          // The child's pid goes on the job, so a queue that takes this one over can tell whether it still runs.
          // (A help to the next queue, not a need of this one: failing to write it must not look like the job failing.)
          const onSpawn = (child) => { try { if (child?.pid) updateQueue(path, (fresh) => { const j = fresh.jobs.find((x) => x.id === job.id); if (j?.status === "running") j.pid = child.pid; }); } catch { /* the job runs on */ } };
          const promise = Promise.resolve().then(() => run(job, { onSpawn })).catch((err) => ({ code: 1, stdout: "", stderr: String(err?.message ?? err) })).then((res) => { running.delete(job.id); finish(job, res); });
          running.set(job.id, { promise, keys });
          for (const k of keys) busy.add(k);
        }
      }
      const open = q.jobs.some((j) => j.status === "pending" || j.status === "waiting");
      if (!running.size && (q.stop || !open)) break; // told to stop, or drained: nothing running, nothing in line
      // Sleep until something can change, and no longer: the next due time still ahead (one already
      // past belongs to a job held up by another, and waiting 0 ms for it would spin), else the poll.
      const t = now(), due = nextDue(q, t);
      if (due !== null && due !== said && !q.stop) { said = due; onEvent?.({ type: "waiting", until: new Date(due).toISOString() }); }
      const off = new AbortController();
      await Promise.race([...[...running.values()].map((r) => r.promise), sleep(due === null ? pollMs : Math.min(pollMs, due - t), off.signal)]);
      off.abort();
    }
  } finally {
    active.delete(resolve(path));
    try { updateQueue(path, (q) => { if (q.runner?.pid === process.pid) delete q.runner; }); } catch { /* the file is gone or unreadable: nothing to hand back */ }
  }
  const end = loadQueue(path);
  const count = (s) => end.jobs.filter((j) => j.status === s).length;
  return { ran, done: count("done"), failed: count("failed"), waiting: count("waiting"), pending: count("pending"), stopped: end.stop };
}

const ago = (iso, now = Date.now()) => {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;
};

/**
 * The queue as a table: one line per job with its state, attempts, runs, what a second pass is for
 * (`about`) and what its last attempt came to (`note`). `runner` is who runs the queue, when the
 * caller has looked (`queueRunner`): a record, or null for nobody — which, with jobs still marked
 * running, is a queue that was killed, and the line says what picks them up.
 */
export function describeQueue(queue, { now = Date.now(), runner } = {}) {
  if (!queue.jobs.length) return "the queue is empty — add a job with: node src/cli.js queue add --task … --clients …";
  const count = (s) => queue.jobs.filter((j) => j.status === s).length;
  const who = runner ? ` · run by pid ${runner.pid}` : runner === null && count("running") ? ` · no queue is running: "queue run" starts the ${count("running")} left running again` : "";
  const L = [`queue  ${queue.jobs.length} job(s): ${["running", "pending", "waiting", "done", "failed"].map((s) => `${count(s)} ${s}`).join(" · ")}${queue.stop ? " · stop requested" : ""}${who}`];
  for (const j of queue.jobs) {
    const when = j.status === "running" ? `for ${ago(j.startedAt, now)}` : j.status === "waiting" && j.notBefore ? `until ${j.notBefore.slice(11, 16)}Z` : j.finishedAt ? `${ago(j.finishedAt, now)} ago` : "";
    L.push(`${j.id.padEnd(4)} ${j.status.padEnd(8)} ${when.padEnd(12)} ${j.args.join(" ").slice(0, 110)}`);
    const extra = [j.attempts > 1 ? `${j.attempts} attempts` : "", j.runs?.length ? `run ${j.runs.join(", ")}` : "", j.gate ? `gate ${j.gate}` : "", j.about ?? "", j.note ?? ""].filter(Boolean).join(" · ");
    if (extra) L.push(`${" ".repeat(26)} ${extra}`);
  }
  return L.join("\n");
}

/** Ask a running queue to stop after the jobs in flight (it reads the file when a job ends and at every poll). */
export function requestStop(path = queuePath()) {
  return updateQueue(path, (q) => { q.stop = true; return q.jobs.filter((j) => j.status === "running").length; });
}

/** Drop finished jobs (done and failed), or every job that is not running. */
export function clearQueue(path = queuePath(), { all = false } = {}) {
  return updateQueue(path, (q) => {
    const before = q.jobs.length;
    q.jobs = q.jobs.filter((j) => j.status === "running" || (!all && j.status !== "done" && j.status !== "failed"));
    return before - q.jobs.length;
  });
}

/** Put a failed (or done) job back in line. */
export function retryJob(id, path = queuePath()) {
  return updateQueue(path, (q) => {
    const j = q.jobs.find((x) => x.id === id);
    if (!j) throw new Error(`no job ${id} in the queue`);
    if (j.status === "running") throw new Error(`${id} is running`);
    j.status = "pending"; j.attempts = 0; delete j.notBefore; delete j.exit; delete j.gate; j.note = "queued again";
    return j;
  });
}

// ---- a webserver of the queue's own ----------------------------------------------------------------

const sutPath = fileURLToPath(new URL("../webserver/server.js", import.meta.url));

/**
 * Start a private copy of the system under test for the queue's jobs: `node webserver/server.js`
 * on `port` (the webserver reads PORT; the bench reads SUT_PORT, which the returned env sets). The
 * desktop app's preview stops the shared webserver on its own schedule, and every scenario, log
 * and document a run holds there is lost with it — a queue left alone for a night needs one
 * nothing else will stop. Resolves to { env, port, stop } once /health answers; rejects with the
 * server's own words if it does not come up.
 */
export async function startPrivateSut({ port = 3001, timeoutMs = 10_000, logDir = queueLogDir(), fetchImpl = fetch, sharedPort = process.env.SUT_PORT ?? process.env.PORT ?? 3000 } = {}) {
  const health = async () => { try { return (await fetchImpl(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } };
  // A port that already answers is somebody else's server: adopting it would hand the jobs a
  // webserver this queue does not own and cannot keep alive. Running without --sut uses that
  // server only when it is the one the jobs look for anyway (`sharedPort`: SUT_PORT, as
  // tasks/util.js reads it) — on any other port the advice would send the jobs somewhere else.
  if (await health()) throw new Error(`port ${port} already has a webserver — pick another with --sut <port>${String(port) === String(sharedPort) ? ", or run the queue without --sut to use it" : ""}`);
  mkdirSync(logDir, { recursive: true });
  const log = createWriteStream(join(logDir, `webserver-${port}.log`), { flags: "a" });
  // A group of its own, like the jobs: Ctrl-C in the queue's terminal must not take the webserver from
  // under the jobs still in flight. `stop()` ends it by pid.
  const child = spawn(process.execPath, [sutPath], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  let tail = "";
  const keep = (chunk) => { const s = chunk.toString(); log.write(s); tail = (tail + s).slice(-2000); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  // The child never keeps this process alive by itself: a caller that forgets to stop it must not hang.
  child.unref();
  child.stdout.unref?.();
  child.stderr.unref?.();
  let exited = null;
  child.on("exit", (code) => { exited = code ?? 1; log.end(); });
  const stop = () => { if (exited === null) child.kill("SIGTERM"); };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (exited !== null) throw new Error(`the webserver on port ${port} exited (${exited})${tail.trim() ? `: ${tail.trim().split("\n").at(-1)}` : ""} — is the port taken?`);
    if (await health()) break;
    if (Date.now() > deadline) { stop(); throw new Error(`the webserver on port ${port} did not answer /health within ${Math.round(timeoutMs / 1000)} s`); }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { port, env: { ...process.env, SUT_PORT: String(port) }, stop };
}
