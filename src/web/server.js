// server.js — the benchmark control plane: launch runs and review results from a browser.
//
// This is NOT the system under test. `webserver/` is the target the tasks probe; this server
// drives the benchmark against it and stays on a different port so the two never collide.
//
//   node src/cli.js serve --port 4000
//
// Dependency-free (node:http), consistent with the rest of the project. There is no login: the
// server is this machine's own tool, bound to loopback, and answers only requests addressed to
// one of its own names — see "who may ask" below.

import "../env.js";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { readdirSync, statSync } from "node:fs";
import { hostname as machineName, networkInterfaces } from "node:os";
import { extname, join, normalize, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { indexRuns, queryRuns, countRuns, cellHistory, measurementRows, rawQuery, fillsOf, holderGone, ownerRecord, INTERRUPTED_NOTE } from "../store.js";
import { withFills, gaugeRefusal, fillCommand, limitFlags, trialKeysOf, trialsAgain, listedTrials, highestIndex } from "../holes.js";
import { listSkills } from "../skills.js";
import { lineageOf, loadLineage, familyMembers, parentOf } from "../lineage.js";
import { seriesFor, regressionsFor, parentGaps, familyScorecard, lineageStats, varianceBySetting, stabilityOverTime, instanceRows } from "../trends.js";
import { tasks as registeredTasks, listTasks, getTask, taskInfo, families, capabilityMap, levelMap, seededMap } from "../tasks/registry.js";
import { endpointsFor, describeProviders, resolveClients, expandServed, unresolvedClients, describeUnresolved, limitsOf, describeLimit } from "../providers/index.js";
import { runMatrix, planMatrix, summarize, capabilityStats, trialKey, MODE_NAMES, DEFAULT_MODES } from "../runner.js";
import { describeSkipped, describeCapped, resolveJudge } from "../bench.js";
import { flagNumber } from "../args.js";
import { preflight, checkClientWith, checkServer, describeTools } from "../preflight.js";
import { newRunId, saveRun, loadRun, deleteRun, runHeader, runsDir } from "../results.js";
import { pricingFor, costCapFor, money } from "../prices.js";
import { runLimitLines } from "../report.js";
import { benchVersions } from "../version.js";
import { thermalState, sampleEnvironment } from "../thermal.js";
import { rowsToCsv, cellsToCsv } from "../export.js";
import { newestReadings } from "../gauge.js";
import { savedGauges } from "../cli-extra.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");
const SRC_DIR = resolve(PUBLIC_DIR, "..", "..");
const SUT_PORT = process.env.SUT_PORT ?? process.env.PORT ?? 3000;
const SUT_BASE = `http://localhost:${SUT_PORT}`;

// Source modules the browser may import, so the UI summarizes runs with the runner's own code
// (see runner.js). Served under /lib/ and nowhere else.
// Every module the page imports, and every module those import in turn, must be listed here, or
// the browser's import graph fails and the UI goes blank — test/browser-lib.test.js checks
// runner.js's graph, test/web-server.test.js the page's own imports.
const BROWSER_LIB = new Set(["runner.js", "schema.js", "json.js", "tasks/gen.js", "format.js", "charts.js", "confidence.js", "abstain.js", "usage.js", "failures.js", "gauge.js", "asked.js"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// What the registry knows of a set of tasks, for a summary or a scorecard made here — minted
// levels (wordmath9) included, since a saved run or the index may name one.
const tagsFor = (names) => ({ capabilitiesOf: capabilityMap(names), levelsOf: levelMap(names), seededOf: seededMap(names) });
const tasksIn = (rows) => [...new Set((rows ?? []).map((r) => r.task))];
const REGISTERED = new Set(registeredTasks.map((t) => t.name));

// ---- live run state ------------------------------------------------------------------------
// Runs live in memory while executing and are flushed to results/runs/ as they progress, so a
// reload mid-run still shows where things got to.

const active = new Map();   // id -> { run, controller, subscribers:Set<res>, inFlight:Set<trialKey>, stopping }

function broadcast(id, event) {
  const entry = active.get(id);
  if (!entry) return;
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of entry.subscribers) {
    try { res.write(payload); } catch { entry.subscribers.delete(res); }
  }
}

// ---- a run nothing is running ----------------------------------------------------------------
//
// A live run's file says "running" after every trial. When its server stops between two trials
// (a crash, a reboot, a kill) nothing writes the last status, and the file would say "running"
// for good: its scored rows never indexed, so they reach no scorecard, and the page that opens it
// waiting on a run nobody is running. Such a file is settled where it is met — on a load, in a
// listing, when `serve` starts — as "interrupted", finished when it was last written, so its rows
// are indexed and `replay --holes` can run the rest.
//
// Two bench servers can share one results directory (the UI and a preview of it), so "not in
// flight here" is not enough: a run names the process that holds it (`owner`: its pid and when it
// started) and is settled only when that process is gone — which a pid that answers does not
// settle by itself: after a reboot, or once the numbers have come round, it is some other
// process's. A file without an owner (written before runs named one) is settled once nothing has
// written it for longer than a trial takes.
// The rule and the sentence are the store's (`holderGone`; `settleStaleRuns` settles the same
// files in the same words).
const INTERRUPTED = INTERRUPTED_NOTE;
// "Longer than a trial takes": twice the request timeout — ten minutes at a local endpoint's default five.
const STALE_AFTER_MS = 10 * 60_000;
const staleAfterMs = () => { const t = Number(process.env.BENCH_TIMEOUT_MS); return t > 0 ? 2 * t : STALE_AFTER_MS; };
const interruptedNote = (run) => {
  const scored = (run.rows ?? []).filter((r) => !r.error).length;
  const total = run.progress?.total ?? run.planned?.length ?? null;
  return `${INTERRUPTED} — ${scored}${total ? ` of ${total}` : ""} trial${(total ?? scored) === 1 ? " was" : "s were"} scored; run the rest with: node src/cli.js replay ${run.id} --holes${limitFlags(run.config)}`;
};

const ownerGone = (run, mtimeMs, now) => holderGone(run, { mtimeMs, now, olderThanMs: staleAfterMs() });

// The run as it should be read: itself, or — when it says "running" and whoever ran it is gone —
// settled and saved once. A run in flight here, or held by another live server, comes back as is.
function settled(run, { now = Date.now() } = {}) {
  if (!run || run.status !== "running" || active.has(run.id)) return run;
  let saved;
  try { saved = statSync(join(runsDir(), `${run.id}.json`)).mtime; } catch { return run; }
  if (!ownerGone(run, saved.getTime(), now)) return run;
  const rows = run.rows ?? [];
  const next = {
    ...run,
    status: "interrupted",
    finishedAt: saved.toISOString(), // its last save: the last trial it finished
    progress: { completed: rows.length, total: run.progress?.total ?? run.planned?.length ?? rows.length },
    warnings: [...(run.warnings ?? []), interruptedNote(run)],
    summary: summarize(rows, tagsFor(tasksIn(rows))),
  };
  try { saveRun(next); } catch { /* a results directory that cannot be written: shown settled, asked again next time */ }
  return next;
}

/** Settle every run file a stopped server left "running". → [{ id, completed, total }] */
export function settleOrphans() {
  let ids;
  try { indexRuns(); ids = rawQuery("select id from runs where status = 'running'").map((r) => r.id); }
  catch { ids = runFileIds(); }
  const out = [];
  for (const id of ids) {
    const run = loadRun(id);
    const after = settled(run);
    if (after && after !== run) out.push({ id, completed: after.rows.length, total: after.progress?.total ?? null });
  }
  return out;
}

// Every .json under the runs directory, newest first by name (ids start with a timestamp). Some
// are not runs (a stray document, a half-written file) — `loadRun` says which.
function runFileIds() {
  try { return readdirSync(runsDir()).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).sort().reverse(); }
  catch { return []; }
}

// ---- launching -------------------------------------------------------------------------------

let stopping = false; // `serve` was told to stop: nothing new is started while the runs in flight save

// A validated launch resolved into what a run needs: the task objects, the clients, the judge, the
// cost cap and the trials the runner will plan. Throws (→ 400) on a launch that could start nothing,
// so nothing is asked of an endpoint and no run file is written for it.
async function prepare({ tasks, modes, clients, count, parallel = 1, instanceSeed = null, modelParams = {}, judge: judgeSpec = null, only: listed = null, trialsOf = null, timeoutSec = null, maxCost = null, limits = null }) {
  const taskObjs = tasks.map(getTask);
  // A bare local provider is what its server lists now, as on the command line. The page names every
  // model it sends; a script that posts `"clients": ["local"]` got the list written into the registry.
  const served = await expandServed(clients);
  // The launch's own time limit, or `limits`: what the run being replayed recorded, which a replay
  // runs under where the environment sets none.
  const clientObjs = served.spec.length ? resolveClients(served.spec, { modelParams, timeoutMs: timeoutSec ? Math.max(1, Math.round(timeoutSec * 1000)) : null, limits }) : [];
  // Why each client that did not resolve did not — the same lines the CLI prints.
  const missing = describeUnresolved([...served.unread, ...unresolvedClients(served.spec)]);
  // Nothing left to run because a server did not answer: the preflight's no, met one question earlier.
  if (!clientObjs.length && served.unread.length) throw Object.assign(new Error(`not started — ${missing.join("; ")}`), { status: 503, problems: missing });
  if (!clientObjs.length) throw new Error(`no usable clients — ${missing.length ? missing.join("; ") : "check the model names and that the provider's API key is set in .env"}`);
  const judge = resolveJudge(judgeSpec);
  // The runner's own plan, counted the way it will run it (`only` narrows it to named trials).
  const plan = planMatrix({ tasks: taskObjs, modes, clients: clientObjs, count, judge: !!judge });
  // A run that names its trials per task is asked them of the models of this launch; a fill of one, its own list.
  const only = listed ?? (trialsOf ? trialKeysOf(trialsOf, { modes, clients: clientObjs.map((c) => c.name) }) : null);
  const wanted = only ? new Set(only) : null;
  const startsIn = ({ task, mode, client }) => Array.from({ length: count }, (_, i) => trialKey({ task: task.name, mode, client: client.name, index: i + 1 })).filter((key) => !wanted || wanted.has(key)).length;
  const cells = plan.cells.filter(startsIn);
  const total = cells.reduce((n, cell) => n + startsIn(cell), 0);
  if (!total) {
    const notes = describeSkipped(plan.skipped);
    throw new Error(wanted && plan.total
      ? "nothing to run — none of the trials this replay names can be planned here (a task, mode or model of its parent is missing)"
      : `nothing to run — ${notes.length ? `${notes.slice(0, 3).join("; ")}${notes.length > 3 ? `; and ${notes.length - 3} more` : ""}` : "no selected task declares any of the selected modes"}`);
  }
  // Read here, not when the run starts: a price table that cannot be read (a tier rule that says too
  // little) refuses the launch by name, as it does on the command line, and leaves no empty run.
  const pricing = pricingFor();
  // Refused by name, before anything is asked of anybody, where it could not hold (a model with no price).
  const cap = maxCost ? costCapFor(maxCost, clientObjs, { as: "the cost cap" }) : null;
  // What was asked for, as the CLI records it: a gate over the run answers for a client that did
  // not resolve too (`notRun` in gates.js), instead of passing on the ones that did.
  const requestedClients = clients.map((c) => (typeof c === "string" ? c.trim() : `${c.provider}${c.model === undefined ? "" : `:${c.model}`}`)).filter(Boolean);
  return { tasks, taskObjs, modes, clientObjs, requestedClients, count, parallel, instanceSeed, modelParams, judge, only, trialsOf, missing, cells, total, pricing, timeoutSec, maxCost, cap };
}

function startRun({ tasks, taskObjs, modes, clientObjs, requestedClients = null, count, parallel, instanceSeed, modelParams, judge, only, trialsOf, missing, total, pricing, timeoutSec = null, maxCost = null, cap = null }, { parent = null, checkClient = checkClientWith() } = {}) {
  const controller = new AbortController();
  const names = clientObjs.map((c) => c.name);

  const run = {
    id: newRunId(),
    createdAt: new Date().toISOString(),
    finishedAt: null,
    status: "running",
    source: "web",
    // The process that holds the run while it says "running" (see `settled`): its pid, and when
    // it started — what tells it from a later process that was given the same number.
    owner: ownerRecord(),
    // A replay names the run it re-runs; the index carries it, and the UI labels it.
    parent,
    config: { tasks, modes, clients: names, requestedClients, count, parallel, instanceSeed, ...(only ? { only } : {}), ...(trialsOf ? { trialsOf } : {}), modelParams, judge: judge?.name ?? null, limits: limitsOf(clientObjs), ...(timeoutSec ? { timeoutSec } : {}), maxCost, lineage: lineageOf(names), endpoints: endpointsFor(names) },
    versions: benchVersions(),
    env: (() => { const t = thermalState(); return t ? { thermal: { start: t, end: null } } : null; })(),
    warnings: missing.length ? [`skipped — ${missing.join("; ")}`] : [],
    // The runner's "start" event replaces both with what it planned, before this function returns.
    progress: { completed: 0, total },
    planned: null,
    // Under a cap: what the rows have cost so far, saved with each of them.
    ...(cap ? { spent: cap.spent() } : {}),
    summary: null,
    rows: [],
  };

  // `inFlight`: the trials started and not yet finished. The runner's "start" and its first
  // trial-starts go out before this function returns — before the launch has been answered, so
  // before any page can have subscribed — and a page that reconnects has missed more: the
  // snapshot a subscriber gets carries the plan (on the run) and this set.
  const entry = { run, controller, subscribers: new Set(), inFlight: new Set(), stopping: false };
  active.set(run.id, entry);
  saveRun(run);

  (async () => {
    try {
      await runMatrix({
        // An endpoint that stops answering mid-run is waited on, then given up on.
        checkClient,
        checkServer,
        sampleEnv: sampleEnvironment,
        pricing,
        tasks: taskObjs,
        modes,
        clients: clientObjs,
        count,
        parallel,
        instanceSeed,
        judge,
        only,
        cap,
        signal: controller.signal,
        onEvent: (ev) => {
          if (ev.type === "start") {
            run.progress = { completed: 0, total: ev.total };
            run.config.instanceSeed = ev.instanceSeed; // chosen by the runner when none was given
            // The trials in the order they will run: kept with the run, so a reload draws the same
            // plan and a finished run still shows what was planned and never ran.
            run.planned = ev.planned ?? null;
            run.warnings.push(...describeSkipped(ev.skipped));
            saveRun(run);
            // Nobody can be listening yet (the launch has not been answered): what this says is on
            // the run, which every snapshot carries.
            broadcast(run.id, { type: "start", total: ev.total, instanceSeed: ev.instanceSeed, planned: run.planned, warnings: run.warnings });
          } else if (ev.type === "trial-start") {
            const key = trialKey(ev);
            entry.inFlight.add(key);
            broadcast(run.id, { type: "trial-start", key });
          } else if (ev.type === "trial") {
            entry.inFlight.delete(trialKey(ev.result));
            run.rows.push(ev.result);
            run.progress = { completed: ev.completed, total: ev.total };
            if (cap) run.spent = cap.spent();
            saveRun(run);
            broadcast(run.id, { type: "trial", completed: ev.completed, total: ev.total, result: ev.result, ...(cap ? limitsServed(run) : {}) });
          } else if (ev.type === "endpoint") {
            broadcast(run.id, { type: "endpoint", key: ev.key, state: ev.state, note: ev.note });
          } else if (ev.type === "done") {
            entry.inFlight.clear();
            run.summary = ev.summary;
            // "interrupted": the server was told to stop, not the run. "partial": an endpoint
            // stopped answering and the trials that needed it were not run. "budget": the cost cap
            // allowed no further trial — it stops a run with none in flight, so it names the ending
            // whatever came after, in the words a run of the command line ends with.
            const interrupted = entry.stopping && ev.cancelled && !ev.capped;
            run.status = ev.capped ? "budget" : interrupted ? "interrupted" : ev.cancelled ? "cancelled" : ev.partial ? "partial" : "done";
            if (ev.capped) run.warnings.push(describeCapped(cap, { completed: run.rows.filter((r) => !(r.error && r.reason === "cancelled")).length, planned: ev.total, fill: fillCommand(run.id, run.config) }));
            if (interrupted) run.warnings.push(interruptedNote(run));
            run.warnings.push(...describeSkipped(ev.skipped.filter((k) => k.why === "endpoint down")), ...(ev.down ?? []).map((d) => `${d.key} stopped answering and did not come back (${d.note})`));
          }
        },
      });
    } catch (err) {
      run.status = "error";
      run.error = err?.message ?? String(err);
    } finally {
      run.finishedAt = new Date().toISOString();
      if (run.env?.thermal) run.env.thermal.end = thermalState();
      if (run.status === "running") run.status = "done";
      saveRun(run);
      broadcast(run.id, { type: "done", run: { ...runHeader(run), ...limitsServed(run) } });
      for (const res of entry.subscribers) { try { res.end(); } catch { /* gone */ } }
      active.delete(run.id);
    }
  })();

  return run;
}

/**
 * Stop every run in flight and wait for each to save its last status ("interrupted", with the rows
 * it has) — what `serve` does when it is told to stop. → the number still in flight after `graceMs`
 * (their files say "running" and are settled by the next server).
 */
export async function stopRuns({ graceMs = 5000 } = {}) {
  for (const entry of active.values()) { entry.stopping = true; entry.controller.abort(); }
  const until = Date.now() + graceMs;
  while (active.size && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  return active.size;
}

// ---- http ----------------------------------------------------------------------------------

function sendJSON(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(payload);
}

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("the request body must be a JSON object");
  return body;
}

async function sendFile(res, file) {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  }
}

async function serveStatic(res, urlPath) {
  const rel = normalize(urlPath === "/" ? "/index.html" : urlPath).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC_DIR, rel);
  if (!resolve(file).startsWith(resolve(PUBLIC_DIR))) return sendJSON(res, 403, { error: "forbidden" });
  return sendFile(res, file);
}

async function probeSUT() {
  try {
    const res = await fetch(`${SUT_BASE}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { up: false, url: SUT_BASE, error: `HTTP ${res.status}` };
    return { up: true, url: SUT_BASE, health: await res.json() };
  } catch (err) {
    return { up: false, url: SUT_BASE, error: err?.message ?? "unreachable" };
  }
}

// ---- who may ask -------------------------------------------------------------------------------
//
// A browser is the way in for anyone who is not at this machine: a page on any site can send a
// request here, and a DNS name rebound to 127.0.0.1 makes such a page same-origin, free to read
// every run and start new ones on the user's keys. So:
//   - every request must be addressed (its Host header) to one of this server's own names. The
//     port is not compared: behind `ssh -L 8080:127.0.0.1:4000` the page is at localhost:8080,
//     and the name alone is what a rebound page cannot have;
//   - a request that changes something must come from this server's own page — or from no page at
//     all (curl, a script): an Origin of another host, or a Sec-Fetch-Site that is not same-origin,
//     is refused;
//   - and its body must be declared JSON, which a cross-site form or a no-cors fetch cannot send
//     without asking first.
const parsed = (text) => { try { return new URL(text); } catch { return null; } };
// A Host header (name, or name:port) as a URL reads it: `hostname` lower case, an IPv6 address in
// brackets and in its short form; `host` with the port when it is not the default.
const hostOf = (header) => parsed(`http://${header}`);
const spelled = (host) => hostOf(String(host).includes(":") && !String(host).startsWith("[") ? `[${host}]` : String(host))?.hostname ?? null;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const isLoopback = (host) => { const name = spelled(host) ?? ""; return LOOPBACK.includes(name) || /^127(\.\d+){3}$/.test(name); };
const isWildcard = (host) => ["0.0.0.0", "[::]"].includes(spelled(host));

/**
 * The names this server answers to when bound to `host`: loopback, and the host it was given — and,
 * bound to every interface, each of this machine's addresses and its name beside the wildcard
 * itself. (A page at http://0.0.0.0:4000 can only be this machine's own: a rebound name is
 * refused as the name it is, and the rules for a request that changes something are untouched.)
 */
export function ownHosts(host = "127.0.0.1") {
  const names = new Set([...LOOPBACK, spelled(host)]);
  if (isWildcard(host)) {
    names.add(spelled(machineName()));
    for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) names.add(spelled(a.address));
  }
  names.delete(null); // a name a URL cannot spell is a name no request can be addressed to
  return names;
}

/**
 * Where this machine's browser finds a server bound to `host`: that address — or, bound to every
 * interface, loopback: a wildcard is an address to listen on, not one to visit, and `--open` must
 * land on a name the Host check takes.
 */
export function pageUrl(host, port) {
  const name = isWildcard(host) ? (spelled(host) === "[::]" ? "[::1]" : "127.0.0.1") : spelled(host) ?? host;
  return `http://${name}:${port}`;
}

/**
 * The other addresses a server bound to every interface answers at (none for a single address):
 * the machine's name and its addresses — the IPv4 ones alone under 0.0.0.0, and never a link-local
 * one, whose zone a browser cannot spell.
 */
export function otherUrls(host, port) {
  if (!isWildcard(host)) return [];
  const v4only = spelled(host) === "0.0.0.0";
  return [...ownHosts(host)].filter((n) => !isLoopback(n) && !isWildcard(n) && !(n.startsWith("[") && (v4only || /^\[fe80:/i.test(n)))).map((n) => `http://${n}:${port}`);
}

/** Why a request is refused, as { status, error } (`unaddressed` when it is the Host that is not ours) — or null when it may go on. */
export function refusal(req, own) {
  const at = typeof req.headers.host === "string" ? hostOf(req.headers.host) : null;
  if (!at || !own.has(at.hostname)) return { status: 403, unaddressed: true, error: "refused: this server answers only requests addressed to it (localhost, 127.0.0.1, or the --host it was started with)" };
  if (req.method === "GET") return null;
  const origin = req.headers.origin;
  if (origin !== undefined && parsed(String(origin))?.host !== at.host) return { status: 403, error: "refused: a request from another origin cannot change anything here" };
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return { status: 403, error: "refused: a request from another site cannot change anything here" };
  const sendsBody = Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"] !== undefined;
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (sendsBody && type !== "application/json") return { status: 415, error: "send JSON: the Content-Type must be application/json" };
  return null;
}

/** What `serve` says when it is bound past loopback, or null. */
export function bindWarning(host) {
  return isLoopback(host) ? null
    : `warning: bound to ${host} — there is no login, so anyone who can reach this address can start runs on your API keys, read every saved run and delete them. Bind 127.0.0.1 (the default) unless the network is yours.`;
}

// ---- the launch body -----------------------------------------------------------------------------

// A field the body leaves unsaid: absent, or the empty value of a form.
const unsaid = (v) => v === undefined || v === null || v === "";

// The launch body of a replay: whatever the body leaves unsaid comes from the parent run's config.
export function withParentDefaults(body, parent) {
  const c = parent.config ?? {};
  const pick = (own, theirs) => (unsaid(own) ? theirs : own);
  return {
    ...body,
    tasks: pick(body.tasks, c.tasks),
    modes: pick(body.modes, c.modes),
    clients: pick(body.clients, c.clients),
    count: pick(body.count, c.count),
    parallel: pick(body.parallel, c.parallel),
    instanceSeed: pick(body.instanceSeed, c.instanceSeed),
    temperature: pick(body.temperature, c.modelParams?.temperature),
    seed: pick(body.seed, c.modelParams?.seed),
    judge: pick(body.judge, c.judge),
    // Whoever approved an amount approved no more by asking for the same trials again.
    maxCost: pick(body.maxCost, c.maxCost),
  };
}

// A run's two limits, each under the rule of its flag (args.js) and refused by the name of its field.
function limitOf(flag, field, raw) {
  if (unsaid(raw)) return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new Error(`${field} takes a number, got ${JSON.stringify(raw)}`);
  return flagNumber(flag, raw, { as: field });
}

export function validateLaunch(body) {
  const tasks = Array.isArray(body.tasks) ? body.tasks.filter(Boolean) : [];
  const modes = Array.isArray(body.modes) ? body.modes.filter((m) => MODE_NAMES.includes(m)) : [];
  const clients = Array.isArray(body.clients) ? body.clients.filter(Boolean) : [];
  // Whole trials: the runner plans cells × count and runs indices 1…count, so a fraction would
  // run more trials than it planned (2.5 → "3 of 2.5").
  const count = Math.max(1, Math.min(20, Math.floor(Number(body.count)) || 1));
  const parallel = Math.max(1, Math.min(16, Math.floor(Number(body.parallel)) || 1));
  const instanceSeed = body.instanceSeed === undefined || body.instanceSeed === null || body.instanceSeed === "" ? null : Math.floor(Number(body.instanceSeed));
  if (instanceSeed !== null && !Number.isFinite(instanceSeed)) throw new Error("instance seed must be an integer");

  if (!tasks.length) throw new Error("select at least one task");
  if (!modes.length) throw new Error("select at least one mode");
  if (!clients.length) throw new Error("select at least one model");
  for (const t of tasks) getTask(t); // throws on unknown task
  if (!tasks.some((t) => modes.some((m) => !!getTask(t)[m]))) {
    throw new Error("none of the selected tasks declares any of the selected modes");
  }
  const modelParams = {};
  for (const key of ["temperature", "seed"]) {
    if (body[key] === undefined || body[key] === null || body[key] === "") continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
    modelParams[key] = n;
  }
  const judgeSpec = typeof body.judge === "string" && body.judge.trim() ? body.judge.trim() : null;
  return { tasks, modes, clients, count, parallel, instanceSeed, modelParams, judge: judgeSpec, timeoutSec: limitOf("--timeout", "time limit (s)", body.timeoutSec), maxCost: limitOf("--max-cost", "cost cap", body.maxCost) };
}

/**
 * The launch of a replay: the parent's configuration under whatever the body says, validated.
 * The launch body itself takes only temperature and seed, but a replay keeps every knob its
 * parent ran under (effort, think, max_tokens …) — dropped, the two runs are different
 * configurations paired as one. And a fill ran a named few of its matrix's trials (`config.only`):
 * its replay is those again, not the matrix. With other tasks, modes, models or another count in
 * the body the keys would name other trials than the ones asked for, and the list is dropped —
 * the rule `replayArgs` in bench.js applies to the command line. A run that names its trials per
 * task (`config.trialsOf`) names no model, so its trials are run again for any. A kept list keeps the
 * count it was made under, past the twenty a launch may ask of a cell: it holds the trials, not the count.
 * A cost cap is where the two differ: a replay there is typed, with or without --max-cost, and here it
 * is one click, so it keeps its parent's cap or takes a lower one, and never a higher.
 */
export function replayLaunch(body, parent) {
  const launch = validateLaunch(withParentDefaults(body, parent));
  launch.modelParams = { ...(parent.config?.modelParams ?? {}), ...launch.modelParams };
  const cap = parent.config?.maxCost ?? null;
  if (cap !== null && launch.maxCost > cap) throw new Error(`cost cap: ${launch.maxCost} is more than the ${cap} that ${parent.id} ran under — a replay keeps that cap or a lower one here; a higher one is given on the command line: node src/cli.js replay ${parent.id} --max-cost <amount>`);
  const count = parent.config?.count, list = listedTrials(parent.config);
  launch.trialsOf = trialsAgain(parent.config, { tasks: unsaid(body.tasks) ? null : launch.tasks, count: unsaid(body.count) ? null : body.count });
  launch.only = list && ["tasks", "modes", "clients", "count"].every((k) => unsaid(body[k])) ? [...list] : null;
  if (launch.trialsOf) launch.count = highestIndex(launch.trialsOf);
  else if (launch.only && Number.isInteger(count) && count >= 1) launch.count = count;
  return launch;
}

// ---- the history listing ---------------------------------------------------------------------

// A listing entry: what the history list and the comparison block show, and nothing a listing of
// hundreds should carry (a run's summary alone was 30 kB of each entry).
const listed = (h) => ({
  id: h.id,
  createdAt: h.createdAt ?? null,
  finishedAt: h.finishedAt ?? null,
  status: h.status ?? null,
  parent: h.parent ?? null,
  rowCount: h.rowCount ?? h.rows?.length ?? 0,
  config: { tasks: h.config?.tasks ?? [], clients: h.config?.clients ?? [], modes: h.config?.modes ?? [], count: h.config?.count ?? null, instanceSeed: h.config?.instanceSeed ?? h.instanceSeed ?? null },
});

const LIST_FILTERS = ["q", "task", "client", "mode", "since", "seed", "parent"];
const MAX_LISTED = 1000; // in one answer: a longer list is asked for a page at a time (`offset`)

// The index knows every run and only runs, and reads a file again only when it changed.
function headersFromIndex(filters, { limit = MAX_LISTED, offset = 0 } = {}) {
  indexRuns();
  return { headers: queryRuns({ ...filters, limit, offset }), total: countRuns(filters) };
}

// Without the index: every file read, newest first, the same filters applied by hand. A .json that
// is not a run (a stray document, a half-written file) is not listed and not counted.
function headersFromFiles({ q, task, client, mode, since, seed, parent } = {}, { limit = MAX_LISTED, offset = 0 } = {}) {
  const needle = q ? String(q).toLowerCase() : null;
  const headers = [];
  for (const id of runFileIds()) {
    const run = loadRun(id);
    if (!run) continue;
    const c = run.config ?? {};
    if (needle && ![run.id, ...(c.tasks ?? []), ...(c.clients ?? [])].some((s) => String(s).toLowerCase().includes(needle))) continue;
    if (task && !(c.tasks ?? []).includes(task)) continue;
    if (client && !(c.clients ?? []).includes(client)) continue;
    if (mode && !(c.modes ?? []).includes(mode)) continue;
    if (since && !(String(run.createdAt ?? "") >= String(since))) continue;
    if (!unsaid(seed) && Number(c.instanceSeed) !== Number(seed)) continue;
    if (parent && run.parent?.id !== String(parent)) continue;
    headers.push(listed(run));
  }
  // By date like the index, not by name: a CLI run is named when it ends and dated when it began.
  headers.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || String(b.id).localeCompare(String(a.id)));
  return { headers: headers.slice(offset, offset + limit), total: headers.length };
}

/**
 * Run headers, newest first: { runs, total, indexed } — `total` the runs that match before `limit`
 * (default 100, at most 1000 in one answer) and `offset` (the runs to skip: where the page before
 * ended), so a list can say how many lie further back and go on to them.
 */
export function listRunHeaders({ limit = null, offset = null, ...given } = {}, { viaIndex = headersFromIndex } = {}) {
  const filters = Object.fromEntries(LIST_FILTERS.filter((k) => !unsaid(given[k])).map((k) => [k, given[k]]));
  const page = { limit: Math.max(1, Math.min(MAX_LISTED, Math.floor(Number(limit)) || 100)), offset: Math.max(0, Math.floor(Number(offset)) || 0) };
  let found;
  try { found = { ...viaIndex(filters, page), indexed: true }; }
  catch (err) { found = { ...headersFromFiles(filters, page), indexed: false, error: err?.message ?? String(err) }; }
  // A file a stopped server left "running" is settled as it is listed (see `settled`).
  const runs = found.headers.map((h) => (h.status === "running" && !active.has(h.id) ? settled(loadRun(h.id)) ?? h : h)).map(listed);
  return { runs, total: found.total, indexed: found.indexed, ...(found.error ? { error: found.error } : {}) };
}

// A run as the page is handed it, with what the page cannot work out (none of it is in the file). The
// listing entry of each task the registry mints on demand (`taskMeta`; wordmath9): the page knows the
// registered tasks from /api/meta and needs these to tag the run's rows the same way. And the limits its
// trials ran under, in the words `cli show` has for them (`limitLines`; `gaugeLimit` for a gauge's own
// column in the table of ladders): the page advises a longer time limit beside a timeout, and which
// one the run had is told from the defaults, which are this side's. `costCap` is its cap as an amount of
// money, for the replay that is about to run under it.
function limitsServed(run) {
  const limitLines = runLimitLines(run);
  return { ...(limitLines.length ? { limitLines } : {}), ...(run.config?.maxCost ? { costCap: money(run.config.maxCost, run.spent?.currency) } : {}) };
}
function servedRun(run) {
  const minted = (run.config?.tasks ?? []).filter((name) => !REGISTERED.has(name)).map(taskInfo).filter(Boolean);
  const gaugeLimit = run.gauge?.client ? describeLimit(run.gauge.client, run.config?.limits?.[run.gauge.client]) : "";
  return { ...run, ...(minted.length ? { taskMeta: minted } : {}), ...limitsServed(run), ...(gaugeLimit ? { gaugeLimit } : {}) };
}

async function handle(req, res, ctx) {
  const { ask } = ctx;
  let refused = refusal(req, ctx.own);
  // Bound to every interface, the names are the machine's addresses as they were at start: one
  // that came up since (a VPN, a new lease) is looked for once before its request is refused.
  if (refused?.unaddressed && isWildcard(ctx.host)) { ctx.own = ownHosts(ctx.host); refused = refusal(req, ctx.own); }
  if (refused) return sendJSON(res, refused.status, { error: refused.error });

  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  if (req.method === "GET" && path === "/api/meta") {
    const [providers, sut] = await Promise.all([describeProviders(), probeSUT()]);
    // Each family's ladder and range, so the page can suggest the levels that mint on demand.
    const fams = families().map((f) => ({ family: f.family, open: f.open, min: f.min, max: f.max, levels: f.levels, ladder: f.ladder, names: Object.fromEntries([...new Set([f.min, f.max, ...f.ladder])].map((l) => [l, f.nameOf(l)])) }));
    return sendJSON(res, 200, { tasks: listTasks(), families: fams, skills: listSkills(), modes: MODE_NAMES, defaultModes: DEFAULT_MODES, providers, sut, lineage: loadLineage().entries });
  }

  if (req.method === "GET" && path === "/api/sut") {
    return sendJSON(res, 200, await probeSUT());
  }

  // One task by name — a registered one, or a level its family mints on demand (wordmath9,
  // needle64k) — as /api/meta lists them; a name nothing resolves answers why not.
  if (req.method === "GET" && path === "/api/task") {
    const name = url.searchParams.get("name") ?? "";
    try { getTask(name); } catch (err) { return sendJSON(res, 404, { error: err?.message ?? `unknown task: ${name}` }); }
    return sendJSON(res, 200, { task: taskInfo(name) });
  }

  // The history: newest first, `?limit=` at a time from `?offset=` on, filtered by q / task / client /
  // mode / since / seed / parent. From the index (kept current on every save); from the files when it cannot be read.
  if (req.method === "GET" && path === "/api/runs") {
    return sendJSON(res, 200, listRunHeaders({ limit: url.searchParams.get("limit"), offset: url.searchParams.get("offset"), ...Object.fromEntries(LIST_FILTERS.map((k) => [k, url.searchParams.get(k)])) }));
  }

  // A client's capability scorecard pooled over the index — or, with ?family=, a lineage family's
  // checkpoints side by side.
  if (req.method === "GET" && path === "/api/scorecard") {
    const client = url.searchParams.get("client");
    const family = url.searchParams.get("family");
    if (!client && !family) return sendJSON(res, 400, { error: "client or family is required" });
    try {
      indexRuns();
      const since = url.searchParams.get("since");
      if (family) {
        const members = familyMembers(family);
        const rowsByClient = {};
        for (const m of members) rowsByClient[m.id] = measurementRows({ client: m.id, baseOnly: true, since });
        return sendJSON(res, 200, { family, ...familyScorecard(rowsByClient, capabilityMap(tasksIn(Object.values(rowsByClient).flat())), members, { mode: url.searchParams.get("mode") ?? "harness" }) });
      }
      const rows = measurementRows({ client, since });
      return sendJSON(res, 200, { client, trials: rows.length, capabilities: capabilityStats(rows, capabilityMap(tasksIn(rows))) });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  // A client's capabilities per run over time — the series behind the sparklines. A run and its
  // fills are one point (`measurementRows`), so a fill never reads as a later run.
  if (req.method === "GET" && path === "/api/trend") {
    const client = url.searchParams.get("client");
    if (!client) return sendJSON(res, 400, { error: "client is required" });
    try {
      indexRuns();
      const mode = url.searchParams.get("mode");
      const rows = measurementRows({ client, since: url.searchParams.get("since") });
      return sendJSON(res, 200, { client, mode: mode ?? null, runs: new Set(rows.map((r) => r.runId)).size, series: seriesFor(rows, capabilityMap(tasksIn(rows)), { mode: mode ?? null, capability: url.searchParams.get("capability") ?? null }) });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  // Variance across settings for a client: agreement and flakiness per instance under each value
  // of a model parameter, pooled over the index.
  if (req.method === "GET" && path === "/api/variance") {
    const client = url.searchParams.get("client");
    if (!client) return sendJSON(res, 400, { error: "client is required" });
    try {
      indexRuns();
      const by = url.searchParams.get("by") ?? "temperature";
      const found = measurementRows({ client, baseOnly: true, since: url.searchParams.get("since") || null });
      // Read per instance as `cli variance` reads them: an inventory minted from another seed than
      // the trial's (restock, before its scenario took it) is never a repeat of one problem.
      const rows = instanceRows(found, seededMap(tasksIn(found)));
      return sendJSON(res, 200, { client, by, settings: varianceBySetting(rows, { by }), overTime: stabilityOverTime(rows, { by }) });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  // The lineage registry with what the index holds per checkpoint — the graph's data.
  if (req.method === "GET" && path === "/api/lineage") {
    try {
      const { file, entries } = loadLineage();
      let stats = {};
      if (Object.keys(entries).length) {
        indexRuns();
        const rows = measurementRows({ clients: Object.keys(entries), baseOnly: true });
        stats = lineageStats(rows, capabilityMap(tasksIn(rows)), entries);
      }
      return sendJSON(res, 200, { file, entries, stats });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  // A client's regressions: latest run against earlier runs, and against its lineage parent.
  if (req.method === "GET" && path === "/api/regressions") {
    const client = url.searchParams.get("client");
    if (!client) return sendJSON(res, 400, { error: "client is required" });
    try {
      indexRuns();
      const fetchRows = (c) => measurementRows({ client: c, baseOnly: true });
      const rows = fetchRows(client);
      const parent = parentOf(client);
      const parentRows = parent ? fetchRows(parent) : [];
      const caps = capabilityMap(tasksIn([...rows, ...parentRows]));
      const own = new Set(rows.map((r) => r.runId)).size >= 2 ? regressionsFor(rows, caps) : { flags: [], compared: 0, latestRuns: [] };
      const vsParent = parent ? { parent, ...parentGaps(rows, parentRows, caps) } : null;
      return sendJSON(res, 200, { client, runs: new Set(rows.map((r) => r.runId)).size, own, vsParent });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  // Every gauged model's newest finished reading per family in one mode, as `cli ladders` reads
  // them: what the page sets beside the gauge run it shows. From the run files — the index holds
  // no walks — each parsed once while it does not change.
  if (req.method === "GET" && path === "/api/ladders") {
    const mode = url.searchParams.get("mode") ?? "harness";
    if (!MODE_NAMES.includes(mode)) return sendJSON(res, 400, { error: `mode takes one of ${MODE_NAMES.join(", ")}, got "${mode}"` });
    try {
      const gauges = savedGauges();
      const clients = [...new Set(gauges.map((g) => g.client))].sort().map((name) => ({ name, readings: newestReadings(gauges, { client: name, mode }) }));
      return sendJSON(res, 200, { mode, clients: clients.filter((c) => Object.keys(c.readings).length) });
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "the saved runs could not be read" });
    }
  }

  // One task × client × mode cell across every run.
  if (req.method === "GET" && path === "/api/cells") {
    const task = url.searchParams.get("task"), client = url.searchParams.get("client"), mode = url.searchParams.get("mode") ?? "harness";
    if (!task || !client) return sendJSON(res, 400, { error: "task and client are required" });
    try {
      indexRuns();
      return sendJSON(res, 200, cellHistory({ task, client, mode }));
    } catch (err) {
      return sendJSON(res, 500, { error: err?.message ?? "index unavailable" });
    }
  }

  if (req.method === "POST" && path === "/api/runs") {
    if (stopping) return sendJSON(res, 503, { error: "not started — the server is stopping" });
    let ready;
    try {
      const body = await readBody(req);
      // A replay: the parent's tasks, modes, models, count, instances and knobs, each overridable
      // by the body, and the new run parented to it.
      const parent = body.replayOf ? loadRun(String(body.replayOf)) : null;
      if (body.replayOf && !parent) return sendJSON(res, 404, { error: `unknown run: ${body.replayOf}` });
      // A gauge run is a walk, not a matrix: replayed as its tasks × count it would run trials the
      // walk never asked for, and no gauge. The answer names the command that walks it again.
      if (parent?.config?.gauge) return sendJSON(res, 400, { error: gaugeRefusal(parent) });
      ready = { launch: await prepare(parent ? { ...replayLaunch(body, parent), limits: parent.config?.limits ?? null } : validateLaunch(body)), parent: parent ? { id: parent.id, kind: "replay" } : null };
    } catch (err) {
      return sendJSON(res, err?.status ?? 400, { error: err?.message ?? String(err), ...(err?.problems ? { problems: err.problems } : {}) });
    }
    // Ask before anything is created: the models' endpoints, the webserver when a selected task
    // runs against it, the cached sets of the anchors. A no ends the launch here, with the reasons
    // and no run file — not as an empty run in the history that says nothing. (A local endpoint
    // loading its model can take minutes to answer; the request waits with it.)
    const checkClient = checkClientWith();
    const pre = await ask({ clients: ready.launch.clientObjs, tasks: ready.launch.taskObjs, cells: ready.launch.cells }, { checkClient });
    // A model whose route would refuse every trial of a tool mode: the launch is wrong, nothing is down.
    if (pre.unfit) { const problems = pre.unfit.map((u) => describeTools(u, { page: true })); return sendJSON(res, 400, { error: `not started — ${problems.join("; ")}`, problems }); }
    if (!pre.ok) return sendJSON(res, 503, { error: `not started — ${pre.problems.join("; ")}`, problems: pre.problems });
    // Whoever asked has gone (the tab was closed during the wait): nobody would see the run start.
    if (stopping) return sendJSON(res, 503, { error: "not started — the server is stopping" });
    if (res.destroyed || req.socket?.destroyed) return undefined;
    const run = startRun(ready.launch, { parent: ready.parent, checkClient });
    return sendJSON(res, 201, { run: runHeader(run) });
  }

  const runMatch = path.match(/^\/api\/runs\/([A-Za-z0-9._-]+)(\/[a-z]+)?$/);
  if (runMatch) {
    const [, id, sub] = runMatch;
    // In flight here, or from its file — settled first when a stopped server left it "running".
    const live = active.get(id);
    const run = live?.run ?? settled(loadRun(id));
    if (!run) return sendJSON(res, 404, { error: `unknown run: ${id}` });

    // The run as its file has it, with the fills there are of it named (`filledFrom`: a fill ran
    // this run's lost trials as a run of its own) so the page can offer the merged reading; with
    // ?fills=1 that reading itself — each hole replaced by the row a fill has for it, `filled` the
    // count, `summary: null` for the page to summarise. A reading: the merged rows are never saved.
    // The run's fills by name go out with its snapshot too: the page opens a run by its stream, and
    // asked for the whole run a second time only to learn whether it had any.
    const fillsNow = () => { if (live) return []; try { indexRuns(); return fillsOf(id); } catch { return []; /* no index: the run as it is */ } };
    if (req.method === "GET" && !sub) {
      const fills = fillsNow();
      if (url.searchParams.get("fills") === "1") {
        const merged = withFills(run, fills.map((h) => loadRun(h.id)).filter(Boolean));
        return sendJSON(res, 200, { run: servedRun(merged), live: !!live });
      }
      return sendJSON(res, 200, { run: servedRun(run), live: !!live, filledFrom: fills.map((h) => h.id) });
    }

    // CSV export: the trial rows by default, the task × model × mode cells with ?cells=1; ?raw=1
    // leaves out the guard on cells a spreadsheet would read as formulas.
    if (req.method === "GET" && sub === "/csv") {
      const cells = url.searchParams.get("cells") === "1";
      const raw = url.searchParams.get("raw") === "1";
      const body = cells ? cellsToCsv(run.id, summarize(run.rows, { seededOf: seededMap(tasksIn(run.rows)) }), { raw }) : rowsToCsv(run, { raw });
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${run.id}${cells ? "-cells" : ""}.csv"`,
        "Cache-Control": "no-store",
      });
      return res.end(body);
    }

    if (req.method === "DELETE" && !sub) {
      if (live) return sendJSON(res, 409, { error: "run is still in progress — cancel it first" });
      // Still "running" after `settled`: another bench server on this results directory holds it.
      if (run.status === "running") return sendJSON(res, 409, { error: `run is in flight on another bench server${run.owner?.pid ? ` (pid ${run.owner.pid})` : ""} — cancel it there` });
      return sendJSON(res, 200, { deleted: deleteRun(id) });
    }

    if (req.method === "POST" && sub === "/cancel") {
      if (!live) return sendJSON(res, 409, { error: "run is not in progress" });
      live.controller.abort();
      return sendJSON(res, 200, { cancelled: true });
    }

    // Server-sent events: replay what has happened, then stream the rest. `live` says whether this
    // server holds the run in flight — a file can say "running" with nothing behind it.
    if (req.method === "GET" && sub === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      // The run carries its plan (`planned`); `inFlight` is the trials running right now — both went
      // out as events before anyone could be listening, and a reconnect has missed them again.
      res.write(`data: ${JSON.stringify({ type: "snapshot", run: servedRun(run), live: !!live, inFlight: live ? [...live.inFlight] : [], filledFrom: fillsNow().map((h) => h.id) })}\n\n`);

      if (!live) {
        res.write(`data: ${JSON.stringify({ type: "done", run: runHeader(run) })}\n\n`);
        return res.end();
      }

      live.subscribers.add(res);
      const keepAlive = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* gone */ } }, 15_000);
      req.on("close", () => { clearInterval(keepAlive); live.subscribers.delete(res); });
      return undefined;
    }
  }

  if (req.method === "GET" && path.startsWith("/lib/")) {
    const name = path.slice("/lib/".length);
    if (!BROWSER_LIB.has(name)) return sendJSON(res, 404, { error: "not found" });
    return sendFile(res, join(SRC_DIR, name));
  }

  if (req.method === "GET") return serveStatic(res, path);
  return sendJSON(res, 405, { error: "method not allowed" });
}

/**
 * The server, not yet listening. `host` is the address it will be bound to (what `--host` gave):
 * requests addressed to any other name are refused. `preflight` is the check a launch waits on.
 */
export function createBenchServer({ host = "127.0.0.1", preflight: ask = preflight } = {}) {
  const ctx = { host, own: ownHosts(host), ask };
  return createServer((req, res) => {
    handle(req, res, ctx).catch((err) => {
      if (!res.headersSent) sendJSON(res, 500, { error: err?.message ?? "internal error" });
      else res.end();
    });
  });
}

export function serve({ port = 4000, host = "127.0.0.1", signals = true } = {}) {
  const server = createBenchServer({ host });
  // Runs a stopped server left "running" are settled before the first page asks for them.
  try {
    for (const s of settleOrphans()) console.log(`settled ${s.id}: the server stopped mid-run, ${s.completed}${s.total ? ` of ${s.total}` : ""} trial(s) kept (interrupted)`);
  } catch { /* best effort: each is settled when it is opened or listed */ }
  // Told to stop (Ctrl-C, a kill): the runs in flight are cancelled and each saves its last status
  // before the process goes, instead of leaving a file that says "running". A second signal quits now.
  if (signals) {
    let asked = false;
    const stop = () => {
      if (asked) process.exit(130);
      asked = stopping = true;
      if (active.size) console.log(`\nstopping — saving ${active.size} run${active.size === 1 ? "" : "s"} in flight (again to quit now)`);
      stopRuns().then(() => process.exit(0), () => process.exit(1));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      // The port it got (asked for 0, it is given one), an IPv6 address as a URL spells it, and —
      // bound to every interface — loopback, with the other addresses it answers at beside it.
      const got = server.address()?.port ?? port;
      const url = pageUrl(host, got);
      console.log(`llm-harness-bench UI  ->  ${url}`);
      const others = otherUrls(host, got);
      if (others.length) console.log(`also answers at       ->  ${others.join("  ")}`);
      console.log(`system under test     ->  ${SUT_BASE}  (start it with: npm start --prefix webserver)`);
      const warning = bindWarning(host);
      if (warning) console.warn(warning);
      resolvePromise({ server, url });
    });
  });
}
