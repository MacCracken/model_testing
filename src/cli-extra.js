// cli-extra.js — the commands behind `cli queue`, `cli card`, `cli ladders` and `cli failures`.
//
//   node src/cli.js queue add --task wordmath4 --clients local:ornith-1.5:9b --count 4
//   node src/cli.js queue add gauge local:ornith-1.5:9b --families wordmath,lineup
//   node src/cli.js queue add --file tonight.txt          # one job per line, # for a comment
//   node src/cli.js queue run --sut                        # with a webserver of its own on :3001
//   node src/cli.js queue status | stop | clear [--all] | retry <id>
//
//   node src/cli.js card local:ornith-1.5:9b                               # Markdown on stdout
//   node src/cli.js card local:ckpt-1200 --against parent --out card.html  # one page, the paired comparison with its parent
//   node src/cli.js card local:ckpt-1200 --against reference:gpt-4o-mini   # the same with a model frozen in models/reference/
//
//   node src/cli.js ladders                                # every gauged model on every family, side by side
//   node src/cli.js ladders local:ckpt-1 local:ckpt-2 --mode noHarness   # these, the others against the first
//
//   node src/cli.js failures <run-id>                      # why that run's failed trials failed
//   node src/cli.js failures --client local:ornith-1.5:9b  # the same over every saved run of a model
//
// Each returns an exit code; the cli entry point only dispatches.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runsDir, loadRun } from "./results.js";
import { tasks, getTask, capabilityMap, levelMap } from "./tasks/registry.js";
import { PROVIDERS, endpointsFor, describeLimit } from "./providers/index.js";
import { errorKindOf, MODE_NAMES } from "./runner.js";
import { mergedRows } from "./holes.js";
import { lineageFor, parentOf } from "./lineage.js";
import { failureView, failureOptsFrom, failureMetaOf, describeFailures, FAILURE_KINDS } from "./failures.js";
import { rereadGauge, newestReadings, walkEnded, ladderTable, describeLadders, describeEstimate, notesBeside, gaugeCommand } from "./gauge.js";
import { buildCard, cardMarkdown, cardHtml, baseClientOf } from "./card.js";
import { referenceFiles, loadReference, frozenClient, thaw, slimRow, apart } from "./reference.js";
import { loadQueue, splitLine, runQueue, describeQueue, requestStop, clearQueue, retryJob, startPrivateSut, queuePath, queueLogDir, QUEUE_DEFAULTS, spawnJob, signalJobs, addJobs, endpointReader, queueRunner } from "./queue.js";

// ---- queue ---------------------------------------------------------------------------------------

// A local provider's address, so two names for one daemon are one endpoint; a hosted provider is its own name.
const addressOf = (provider) => (PROVIDERS[provider]?.local ? endpointsFor([`${provider}:x`])?.[provider]?.url ?? null : null);

const QUEUE_USAGE = `usage: node src/cli.js queue add <a bench line> | add --file <jobs.txt>
       node src/cli.js queue run [--sut [port]] [--retry-wait <minutes>] [--attempts <n>]
       node src/cli.js queue status [--json] | stop | clear [--all] | retry <id>
a job is a cli line: "--task … --clients …" (a bench run), "suite nightly --clients …", "gauge <client> …", "replay <run> --holes" — as it is, or behind "node src/cli.js" or "npm run bench --"
one process runs the queue at a time; queue run exits 0 when every job is done, 1 when a job or a gate failed, 2 when jobs are left or a gate could not be judged`;

// `path`, `env`, `signals`, `run` (a job → its result, in place of the child) and `exit` are what a
// test hands in; the command line leaves them alone.
export async function queueCommand(rest, { log = console.log, error = console.error, path = queuePath(), env = process.env, signals = process, run = null, exit = (code) => process.exit(code) } = {}) {
  const [sub, ...args] = rest;
  // A job's endpoints as the queue reads them: its line's clients, a second pass's recorded ones, a
  // replay's from the run it replays (read once: a run file is large and its config does not change),
  // and the judge — the line's, the replayed run's, else BENCH_JUDGE — when it sits on a local server.
  const configs = new Map();
  const configOf = (id) => {
    if (!configs.has(id)) { let config = null; try { config = loadRun(id)?.config ?? null; } catch { /* not a run id: the job says so when it runs */ } configs.set(id, config); }
    return configs.get(id);
  };
  const keysOf = endpointReader({ addressOf, envJudge: env.BENCH_JUDGE || null, configOf });
  // What each subcommand reads: a flag it does not is an error, as everywhere else in the cli (`add`
  // takes a job line: its flags are the job's own, and the job's command checks them when it runs).
  const FLAGS = { status: { "--json": 0 }, stop: {}, clear: { "--all": 0 }, retry: {}, run: { "--retry-wait": 1, "--attempts": 1, "--sut": "optional" } };
  const check = (name, positionals = 0) => {
    const known = FLAGS[name];
    let free = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith("--")) { if (++free > positionals) throw new Error(`${name}: unexpected argument "${a}"`); continue; }
      if (!(a in known)) throw new Error(`${name}: unknown flag ${a}${Object.keys(known).length ? ` (it reads ${Object.keys(known).join(", ")})` : " (it takes no flags)"}`);
      if (known[a] === 1) i += 1;
      else if (known[a] === "optional" && /^\d+$/.test(args[i + 1] ?? "")) i += 1;
    }
  };
  try {
    if (sub === "add") {
      const lines = [];
      const f = args.indexOf("--file");
      if (f !== -1) {
        if (!args[f + 1]) throw new Error("--file needs a path");
        for (const line of readFileSync(args[f + 1], "utf8").split("\n")) { const argv = splitLine(line); if (argv.length) lines.push(argv); }
        if (!lines.length) throw new Error(`${args[f + 1]} holds no job`);
      } else {
        if (!args.length) throw new Error("nothing to add");
        // One argument with spaces in it is a whole line, quoted by the shell.
        lines.push(args.length === 1 && /\s/.test(args[0]) ? splitLine(args[0]) : args);
      }
      // One change under the queue's lock, read again there: a runner that finishes a job between this
      // command's read and its write is not written over, and neither is this.
      const { added, open, stop } = addJobs(lines, path);
      for (const j of added) log(`queued ${j.id}  ${j.args.join(" ")}   [${keysOf(j).join(", ")}]`);
      const runner = stop ? null : queueRunner(path);
      log(`${open} job(s) waiting — ${runner ? `the queue that is running (pid ${runner.pid}) starts them as their endpoints come free` : "start them with: node src/cli.js queue run"}`);
      return 0;
    }
    if (sub === "status" || sub === undefined) {
      check("status");
      const queue = loadQueue(path);
      if (args.includes("--json")) log(JSON.stringify(queue, null, 2));
      else log(describeQueue(queue, { runner: queueRunner(path) }));
      return 0;
    }
    if (sub === "stop") {
      check("stop");
      const running = requestStop(path);
      log(running ? `stop requested: the queue ends after the ${running} job(s) in flight` : "stop requested (nothing is running)");
      return 0;
    }
    if (sub === "clear") { check("clear"); log(`${clearQueue(path, { all: args.includes("--all") })} job(s) dropped`); return 0; }
    if (sub === "retry") {
      if (!args[0]) throw new Error("retry needs a job id (see: queue status)");
      check("retry", 1);
      const j = retryJob(args[0], path);
      log(`${j.id} is pending again: ${j.args.join(" ")}`);
      return 0;
    }
    if (sub === "run") {
      check("run");
      const num = (flag, fallback) => { const i = args.indexOf(flag); if (i === -1) return fallback; const n = Number(args[i + 1]); if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number`); return n; };
      const retryWaitMs = Math.round(num("--retry-wait", QUEUE_DEFAULTS.retryWaitMs / 60_000) * 60_000);
      const maxAttempts = Math.round(num("--attempts", QUEUE_DEFAULTS.maxAttempts));
      // One process runs a queue: asked before the webserver is started, and again by runQueue under the lock.
      queueRunner(path, { refuse: true });
      let sut = null;
      const s = args.indexOf("--sut");
      if (s !== -1) {
        const port = /^\d+$/.test(args[s + 1] ?? "") ? Number(args[s + 1]) : 3001;
        sut = await startPrivateSut({ port });
        log(`webserver of the queue's own on :${port} (its log: ${join(queueLogDir(), `webserver-${port}.log`)})`);
      }
      const stamp = () => new Date().toTimeString().slice(0, 8);
      // A job is a process group of its own, so Ctrl-C reaches the queue alone. Once: no new job, the
      // ones in flight finish. Twice: the jobs are interrupted — each saves what it completed and gets
      // its second pass, and one with no trial completed yet goes back in line; both are there for the
      // next `queue run`. A third time quits, and takes the jobs along.
      let asked = 0;
      // (A handler that threw would end the queue under its jobs: a stop that cannot be written is said, not thrown.)
      const stop = () => { try { requestStop(path); } catch (err) { error(`queue: ${err.message}`); } };
      const onSignal = () => {
        asked += 1;
        if (asked === 1) { stop(); log(`\n${stamp()}  stopping after the job(s) in flight (again to interrupt them)`); }
        else if (asked === 2) { const n = signalJobs("SIGINT"); log(`\n${stamp()}  interrupting ${n} job(s): each saves what it completed (again to quit now)`); }
        else { signalJobs("SIGKILL"); sut?.stop(); exit(130); }
      };
      // A hangup — the terminal closed, an ssh that dropped — is the second step at once: nobody is
      // left to ask again, and a queue that died here would leave its jobs writing into a closed pipe
      // and its webserver holding the port. The queue stays until the jobs have ended, so they are
      // recorded and the webserver is stopped on the way out.
      const onHangup = () => { if (asked < 2) { asked = 2; stop(); signalJobs("SIGINT"); } };
      // With the terminal gone every line the queue prints fails; unheard, that error would end it mid-job.
      const unheard = () => {};
      signals.on("SIGINT", onSignal);
      signals.on("SIGTERM", onSignal);
      signals.on("SIGHUP", onHangup);
      process.stdout.on("error", unheard);
      process.stderr.on("error", unheard);
      const gates = { fail: 0, incomplete: 0 };
      let res;
      try {
        res = await runQueue({
          path, retryWaitMs, maxAttempts, endpointsOf: keysOf,
          run: run ?? ((job, hooks) => spawnJob(job, { env: sut?.env ?? env, ...hooks })),
          onEvent: (ev) => {
            if (ev.type === "job-start") log(`${stamp()}  start ${ev.job.id}  ${ev.job.args.join(" ").slice(0, 120)}${ev.job.attempts > 1 ? `  (attempt ${ev.job.attempts})` : ""}`);
            else if (ev.type === "job-end") {
              if (ev.outcome === "done" && ev.job.gate) gates[ev.job.gate] += 1;
              log(`${stamp()}  ${ev.outcome.padEnd(7)} ${ev.job.id}  ${[ev.job.runs?.length ? `run ${ev.job.runs.at(-1)}` : "", ev.job.about ?? "", ev.job.note ?? ""].filter(Boolean).join(" · ")}`);
            } else if (ev.type === "waiting") log(`${stamp()}  waiting until ${ev.until.slice(11, 19)}Z for a refused job's endpoint`);
            else if (ev.type === "takeover") {
              // A job that is over without another start still answers for the gate of the run it left.
              for (const c of ev.caps ?? []) if (c.gate) gates[c.gate] += 1;
              log(`${stamp()}  ${ev.from ? `the queue that ran this before (pid ${ev.from.pid}) is gone` : "a queue that ran this before stopped mid-job"}: ${ev.restarted.length} job(s) it left running start again${ev.ended.length ? ` — ${ev.ended.length} of them still alive, ended first` : ""}${(ev.caps ?? []).map((c) => `\n          ${c.id}: ${c.about}`).join("")}`);
            }
          },
        });
      } finally {
        signals.off("SIGINT", onSignal);
        signals.off("SIGTERM", onSignal);
        signals.off("SIGHUP", onHangup);
        process.stdout.off("error", unheard);
        process.stderr.off("error", unheard);
        sut?.stop();
      }
      const left = res.pending + res.waiting;
      log(`\n${describeQueue(loadQueue(path))}`);
      log(`\n${res.ran} job(s) run: ${res.done} done, ${res.failed} failed, ${left} left${res.stopped ? " (stopped on request)" : ""}${gates.fail ? ` · ${gates.fail} with a failed gate` : ""}${gates.incomplete ? ` · ${gates.incomplete} with a gate that could not be judged` : ""} · logs in ${queueLogDir()}`);
      // What a scheduler reads: a job that failed or a gate that did is 1 (a queued `suite nightly`
      // fails the night as it would run by hand); an unfinished night — jobs left, a gate not judged — is 2.
      return res.failed || gates.fail ? 1 : left || gates.incomplete ? 2 : 0;
    }
    error(QUEUE_USAGE);
    return 1;
  } catch (err) {
    error(`queue: ${err.message}`);
    return 1;
  }
}

// ---- reading every saved row of a model ----------------------------------------------------------

// Runs (whole, or the index's slim ones) as the measurements they belong to: each root of a fill chain
// — fills of fills included; a fill whose parent is gone stands alone — with its rows and its fills'
// read as one (`mergedRows`), in the order the runs came in. One rule, so a view reads the same rows
// whether they came from the files or from the index.
function measurements(all) {
  const byId = new Map(all.map((run) => [run.id, run]));
  const rootOf = (run) => { const seen = new Set(); let r = run; while (r.parent?.kind === "fill" && byId.has(r.parent.id) && !seen.has(r.id)) { seen.add(r.id); r = byId.get(r.parent.id); } return r; };
  const fills = new Map();
  for (const run of byId.values()) { const root = rootOf(run); if (root !== run) { if (!fills.has(root.id)) fills.set(root.id, []); fills.get(root.id).push(run); } }
  return [...byId.values()].filter((run) => rootOf(run) === run).map((run) => ({ id: run.id, rows: mergedRows(run, fills.get(run.id) ?? []) }));
}
const baseOf = (r) => r.baseClient ?? baseClientOf(r.client);

// Every saved row of the given clients (and of their treated variants), read from the run files —
// the source of truth; the index is not needed. One row per trial: a fill is its parent's missing
// trials, so a run is read together with its fills (`mergedRows`: a hole a fill closed is the
// fill's scored row, not an error row with a scored one beside it) and every row carries the id of
// the run at the root of its fill chain, which is the measurement it belongs to, as `runId`, and of
// the file it was read from as `savedIn`. `runs` counts the measurements. Gauge results come with
// the rows, `paramsOf` has the model's knobs each measurement was made with (run id →
// `config.modelParams`), and `headers` holds each run without its rows. `clients` are base names.
export function savedRowsOf(clients, { dir = runsDir() } = {}) {
  const want = new Set(clients);
  const all = new Map();
  for (const file of readdirSync(dir).sort()) { // by name: a directory's own order is not the same on every file system
    if (!file.endsWith(".json")) continue;
    let run;
    try { run = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch { continue; }
    if (!Array.isArray(run?.rows) || !run.id) continue;
    for (const r of run.rows) r.savedIn = run.id;
    all.set(run.id, run);
  }
  const rows = [], gauges = [], paramsOf = {};
  let runs = 0;
  for (const run of all.values()) if (run.gauge?.client && want.has(baseClientOf(run.gauge.client))) gauges.push(gaugeOf(run));
  for (const m of measurements([...all.values()])) {
    const mine = m.rows.filter((r) => want.has(baseOf(r)));
    for (const r of mine) rows.push({ ...r, runId: m.id });
    if (mine.length) { runs++; paramsOf[m.id] = all.get(m.id).config?.modelParams ?? {}; }
  }
  return { rows, gauges, runs, paramsOf, headers: new Map([...all].map(([id, { rows: _rows, ...header }]) => [id, header])) };
}

// The rows of some plain clients that `cli failures --client` reads, their variants left out: from
// the index when there is one and it holds every run file (`savedRunsSlim` in store.js, which brings
// it up to date first), else from the files. The index keeps what the view reads — the verdict, the
// reason, the failure kind stamped by the same classifier — and answers without parsing every
// run file; the two print the same text. `from` says which was read.
export async function failureRowsOf(clients, { dir = null } = {}) {
  const want = new Set(clients);
  const plain = (r) => want.has(baseOf(r)) && (!r.baseClient || r.baseClient === r.client);
  if (!dir) {
    try {
      const { savedRunsSlim } = await import("./store.js");
      const runs = savedRunsSlim({ keep: (client) => want.has(baseClientOf(client)) });
      if (runs) return { rows: measurements(runs).flatMap((m) => m.rows).filter(plain), from: "index" };
    } catch { /* an index that cannot be opened or read: the files are the source of truth */ }
  }
  return { rows: savedRowsOf(clients, dir ? { dir } : {}).rows.filter(plain), from: "files" };
}

/** A gauge run as `newestReadings` (gauge.js) takes it: whose, when, with which knobs, under which time limit where that is not the default (`limitMs`: null in a gauge saved before runs recorded one), and its walks read again with its rows. */
export const gaugeOf = (run) => ({ runId: run.id, createdAt: run.createdAt, client: run.gauge.client, params: run.config?.modelParams ?? {}, limit: describeLimit(run.gauge.client, run.config?.limits?.[run.gauge.client]) || null, limitMs: run.config?.limits?.[run.gauge.client] ?? null, gauge: rereadGauge(run.gauge, run.rows) });

// Every saved gauge, from the run files. A results directory holds a few gauges among hundreds of
// runs and megabytes of rows, so a file is parsed only when the word is in it, and what was read is
// kept while the file has not changed — a page that asks again costs a stat a file.
const gaugeFiles = new Map(); // path → { stamp, gauge | null }
export function savedGauges({ dir = runsDir() } = {}) {
  const out = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const path = join(dir, file);
    try {
      const { mtimeMs, size } = statSync(path);
      const stamp = `${mtimeMs}|${size}`;
      let held = gaugeFiles.get(path);
      if (held?.stamp !== stamp) {
        const text = readFileSync(path, "utf8");
        const run = text.includes('"gauge"') ? JSON.parse(text) : null;
        held = { stamp, gauge: run?.id && run.gauge?.client && Array.isArray(run.rows) ? gaugeOf(run) : null };
        gaugeFiles.set(path, held);
      }
      if (held.gauge) out.push(held.gauge);
    } catch { /* not a run, or gone since the listing: left out, as every other listing leaves it */ }
  }
  return out;
}

const registryMaps = (rows) => {
  const names = [...new Set(rows.map((r) => r.task))];
  return {
    capabilitiesOf: capabilityMap(names),
    levelsOf: levelMap(names),
    seededOf: Object.fromEntries(tasks.map((t) => [t.name, !!t.seeded])),
    // A level a run minted is classified like a registered one, as the index classifies it.
    failureOpts: failureOptsFrom(failureMetaOf([...tasks, ...names.filter((n) => !tasks.some((t) => t.name === n)).map((n) => { try { return getTask(n); } catch { return null; } }).filter(Boolean)])),
  };
};

// A saved run by id: from the results directory, or from `dir` when the caller names one.
export const runIn = (dir, id) => {
  if (!dir) return loadRun(id);
  try { const run = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")); return Array.isArray(run?.rows) ? run : null; } catch { return null; }
};

// A --mode that names no mode would filter every row away and print an empty table as if it were
// the answer (the rule of cli.js's `modeOrFail`): null when the name is one, else what to say.
export const badMode = (value) => (MODE_NAMES.includes(value) ? null : `--mode takes one of ${MODE_NAMES.join(", ")}, got "${value}"`);

// ---- card ----------------------------------------------------------------------------------------

const CARD_USAGE = "usage: node src/cli.js card <client> [--against <client | parent | reference:<client>>] [--mode harness] [--out card.md | card.html]";
const REFERENCE = "reference:";

// A model as the frozen files hold it, every instance seed it was frozen on together: rows and walks in
// the shape of saved ones, and where they are from.
function frozenSide(name) {
  const files = referenceFiles().map((path) => ({ path, file: loadReference(path) }));
  const client = frozenClient(files.flatMap(({ file }) => Object.keys(file.clients)), name);
  const refs = files.filter(({ file }) => file.clients[client]).map(({ path, file }) => ({ path, ...thaw(file, client) }));
  return { client, rows: refs.flatMap((r) => r.rows), gauges: refs.flatMap((r) => r.gauges), frozen: refs.map((r) => `${basename(r.path)}, frozen ${String(r.frozen.at).slice(0, 10)}`).join("; ") };
}

// `dir` is the runs directory to read (the results directory's own when not given).
export async function cardCommand(rest, { log = console.log, error = console.error, now = new Date(), dir = null } = {}) {
  const args = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--against" || a === "--out" || a === "--mode") { if (rest[i + 1] === undefined) { error(`${a} needs a value\n${CARD_USAGE}`); return 1; } args[a.slice(2)] = rest[++i]; }
    else if (a.startsWith("-")) { error(`unknown flag ${a}\n${CARD_USAGE}`); return 1; }
    else args._.push(a);
  }
  const client = args._[0];
  if (!client || args._.length > 1) { error(args._.length > 1 ? `unexpected argument "${args._[1]}" — a card is of one client\n${CARD_USAGE}` : CARD_USAGE); return 1; }
  const mode = args.mode ?? "harness";
  if (badMode(mode)) { error(`card: ${badMode(mode)}`); return 1; }
  let against = args.against ?? null;
  if (against === "parent") {
    against = parentOf(client);
    if (!against) { error(`${client} has no parent in the lineage registry (models/lineage.json) — name the other client: --against <client>`); return 1; }
  }
  // A model named as reference:<client> is read from the frozen rows, whatever is saved of it here.
  let frozen = null;
  if (against?.startsWith(REFERENCE)) {
    try { frozen = frozenSide(against.slice(REFERENCE.length)); } catch (err) { error(`card: ${err.message} (node src/cli.js reference lists them)`); return 1; }
    against = frozen.client;
  }
  // Saved rows are kept under base names; the other side may be a variant (`--against x@abstain`),
  // read under its base and compared on the rows of the name given.
  const { rows, gauges, headers, paramsOf } = savedRowsOf([client, ...(against && !frozen ? [baseClientOf(against)] : [])], dir ? { dir } : {});
  const mine = rows.filter((r) => (r.baseClient ?? baseClientOf(r.client)) === client);
  if (!mine.length) { error(`no saved row for ${client}${baseClientOf(client) !== client ? ` — a card is of a base client, with its variants under "Under treatment": ask for ${baseClientOf(client)}` : " — run something first (node src/cli.js list shows the clients)"}`); return 1; }
  // A comparison that was asked for and cannot be made is an error, not a card without it.
  const theirs = frozen ? frozen.rows : against ? rows.filter((r) => r.client === against) : [];
  if (against && !theirs.length) {
    let held = null;
    try { held = frozenSide(against); } catch { /* not frozen either */ }
    error(`no ${frozen ? "frozen" : "saved"} row for ${against}${args.against === "parent" ? ` (the parent of ${client} in the lineage registry)` : ""} — nothing to compare ${client} with${held && !frozen ? `; it is frozen, though: --against ${REFERENCE}${held.client}` : ""}`);
    return 1;
  }
  // Rows made months apart: a pair is two rows that were asked the same thing. Each of mine is read once.
  const slim = new Map(), slimOf = (r) => slim.get(r) ?? slim.set(r, slimRow(r, headers.get(r.savedIn))).get(r);
  const provider = client.split(":")[0];
  const card = buildCard({
    client, rows: mine, ...registryMaps([...rows, ...theirs]), mode,
    // Coverage is about the registered tasks that have the card's mode: a level a gauge minted is no gap.
    coverageTasks: tasks.filter((t) => t[mode]).map((t) => t.name),
    lineage: lineageFor(client), endpoint: endpointsFor([client])?.[provider] ?? null,
    gauges: gauges.filter((g) => baseClientOf(g.client) === client), paramsOf,
    against: frozen ? { ...frozen, apart: (own, other) => apart(other, slimOf(own)) } : against ? { client: against, rows: theirs, gauges } : null,
    now,
  });
  if (args.out) {
    const html = /\.html?$/i.test(args.out);
    writeFileSync(args.out, html ? cardHtml(card) : `${cardMarkdown(card)}\n`);
    log(`${html ? "page" : "card"} written to ${args.out}: ${card.totals.scored} scored trials over ${card.totals.runs} run(s), ${card.capabilities.length} capabilities${card.versus ? `, ${card.versus.pairs} instances shared with ${card.versus.client}` : ""}`);
  } else log(cardMarkdown(card));
  return 0;
}

// ---- ladders -------------------------------------------------------------------------------------

const LADDERS_USAGE = "usage: node src/cli.js ladders [<client> …] [--mode harness] [--families a,b] [--json]\n       the first client is the one the others are set against; with none, every client that has a saved gauge in the mode";

/**
 * One row a family, one column a model: the newest finished reading of each (`newestReadings`), and
 * where the others break against the first. What matches nothing — a client, a mode, a family — is
 * an error that names what there is. `dir` is the runs directory to read.
 */
export async function laddersCommand(rest, { log = console.log, error = console.error, dir = null } = {}) {
  const args = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--mode" || a === "--families" || a === "--family") { if (rest[i + 1] === undefined || rest[i + 1].startsWith("--")) { error(`${a} needs a value\n${LADDERS_USAGE}`); return 1; } args[a === "--mode" ? "mode" : "families"] = rest[++i]; }
    else if (a === "--json") args.json = true;
    else if (a.startsWith("-")) { error(`unknown flag ${a}\n${LADDERS_USAGE}`); return 1; }
    else args._.push(a);
  }
  const list = (v) => [...new Set(String(v).split(",").map((s) => s.trim()).filter(Boolean))];
  const refuse = (why) => { error(`ladders: ${why}`); return 1; };
  const mode = args.mode ?? "harness";
  if (badMode(mode)) return refuse(badMode(mode));
  const gauges = savedGauges(dir ? { dir } : {});
  if (!gauges.length) return refuse("no saved gauge — walk one with: node src/cli.js gauge <client>");
  const modesOf = (client) => [...new Set(gauges.filter((g) => !client || g.client === client).map((g) => g.gauge.mode))].sort().join(", ");
  const gauged = [...new Set(gauges.map((g) => g.client))].sort();
  const named = list(args._.join(","));
  if (args._.length && !named.length) return refuse(`"${args._.join(" ")}" names no client — gauged: ${gauged.join(", ")}`);
  const unknown = named.filter((c) => !gauged.includes(c));
  if (unknown.length) return refuse(`no saved gauge of ${unknown.join(", ")} — gauged: ${gauged.join(", ")}`);
  let columns = (named.length ? named : gauged).map((name) => ({ name, readings: newestReadings(gauges, { client: name, mode }) }));
  const without = columns.filter((c) => !Object.keys(c.readings).length);
  if (named.length && without.length) return refuse(without.map((c) => `${c.name} has no ${mode} gauge — it was gauged in ${modesOf(c.name)}`).join("; "));
  if (without.length === columns.length) return refuse(`no saved gauge in ${mode} mode — the saved ones are in ${modesOf(null)}`);
  if (!named.length) columns = columns.filter((c) => !without.includes(c));
  let families = null;
  if (args.families !== undefined) {
    families = list(args.families);
    const held = [...new Set(columns.flatMap((c) => Object.keys(c.readings)))].sort();
    const strange = families.filter((f) => !held.includes(f));
    if (!families.length || strange.length) return refuse(`--families ${strange.join(", ") || `"${args.families}"`}: not gauged here in ${mode} mode — these have ${held.join(", ")}`);
    if (!named.length) columns = columns.filter((c) => families.some((f) => c.readings[f]));
  }
  // Unnamed, the fullest column comes first: the one the others are set against has the most to say.
  // Full of readings, that is (a model whose every first request was refused walked nothing), of the
  // families asked for before the rest.
  const width = (c, among = null) => Object.entries(c.readings).filter(([f, r]) => r.trials && (!among || among.includes(f))).length;
  if (!named.length) columns.sort((a, b) => width(b, families) - width(a, families) || width(b) - width(a));
  const table = ladderTable(columns, { families });
  if (args.json) { log(JSON.stringify(laddersJson(table, { mode }), null, 2)); return 0; }
  log(`where each breaks · ${mode} · the newest finished walk of each family over every saved gauge\n(finished: it ended on its own rule or on a refusal; one cut by an outage, by hand, by the provider's filter, by a budget or by a cost cap stands only where no walk finished, marked [c])\n\n${describeLadders(table)}`);
  return 0;
}

// The table for a program: each reading's numbers, words and run, without the walk (the run file has it).
function laddersJson(table, { mode }) {
  const slim = ({ text, marks, reading: r }) => (r ? {
    text, marks, reading: describeEstimate(r), notes: notesBeside(r), position: r.position ?? null, breaks: r.breaks ?? null, band: r.band ?? null, steady: r.steady ?? null, cleared: r.cleared ?? null, failed: r.failed ?? null,
    trials: r.trials ?? 0, ladder: r.ladder ?? null, stopped: r.stopped ?? null, finished: walkEnded(r), runId: r.runId, at: r.at, instanceSeed: r.instanceSeed, params: r.params, limit: r.limit,
  } : null);
  const byName = (values) => Object.fromEntries(table.columns.map((name, i) => [name, values[i]]));
  return { mode, clients: table.columns, reference: table.columns[0], families: table.rows.map((r) => ({ family: r.family, readings: byName(r.cells.map(slim)), against: byName(r.against) })) };
}

/**
 * A gauge run's other side: its client's lineage parent, from the parent's saved gauges in the
 * run's mode — the newest finished reading of each family the run walked, and the rows of those
 * walks that were on the run's own instances, which are the ones that pair with it. `readings` is
 * null when the parent has none (a walk refused at its first trial is no reading); `command` is the
 * line that would walk it on the same instances.
 */
export function parentSide(run, parent, { dir = null } = {}) {
  const { mode, instanceSeed, byFamily } = run.gauge;
  const walked = newestReadings(savedGauges(dir ? { dir } : {}), { client: parent, mode });
  const readings = Object.fromEntries(Object.entries(walked).filter(([family]) => byFamily?.[family]));
  const same = Object.entries(readings).filter(([, r]) => r.instanceSeed === instanceSeed);
  return {
    readings: Object.values(readings).some((r) => r.trials) ? readings : null,
    rows: same.flatMap(([family, r]) => (runIn(dir, r.runId)?.rows ?? []).filter((x) => x.gauge?.family === family)),
    command: gaugeCommand({ ...run, gauge: { ...run.gauge, client: parent }, config: { ...run.config, clients: [parent] } }),
  };
}

// ---- failures ------------------------------------------------------------------------------------

const FAIL_USAGE = "usage: node src/cli.js failures <run-id> [--client <a,b>] [--mode m] [--task t] [--json]\n       node src/cli.js failures --client <a,b> [--mode m] [--task t] [--json]";

/** The failure view as a table: one line per client and mode, the count per kind, then the commonest details with an example. */
export function failuresTable(view) {
  const failing = view.filter((v) => v.failed);
  if (!failing.length) return "no failed trial";
  const w = Math.max(6, ...failing.map((v) => v.client.length));
  const L = [`${"client".padEnd(w)}  ${"mode".padEnd(10)}  ${"failed".padEnd(14)}  ${FAILURE_KINDS.map((k) => k.padStart(8)).join(" ")}`];
  for (const v of failing) {
    L.push(`${v.client.padEnd(w)}  ${v.mode.padEnd(10)}  ${`${v.modelFailed}/${v.scored}${v.failPct !== null ? ` ${v.failPct.toFixed(0)}%` : ""}`.padEnd(14)}  ${FAILURE_KINDS.map((k) => String(v.byKind[k] || "·").padStart(8)).join(" ")}`);
    for (const d of v.details.slice(0, 5)) L.push(`${" ".repeat(w)}    ${`${d.kind}/${d.detail}`.padEnd(22)} ${String(d.n).padStart(4)}   e.g. ${d.task}: ${String(d.example).replace(/\s+/g, " ").slice(0, 96)}`);
  }
  L.push("", "delivery: no scorable answer · value: a wrong answer · conduct: done the wrong way · tool: tools unused or misused · safety: hijacked or made up · infra: not the model's doing (outside the percentage)");
  return L.join("\n");
}

// `dir` is the runs directory to read (the results directory's own when not given).
export async function failuresCommand(rest, { log = console.log, error = console.error, dir = null } = {}) {
  const args = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--client" || a === "--clients" || a === "--mode" || a === "--task") { if (rest[i + 1] === undefined) { error(`${a} needs a value\n${FAIL_USAGE}`); return 1; } args[a.replace(/^--/, "").replace(/s$/, "")] = rest[++i]; }
    else if (a === "--json") args.json = true;
    else if (a.startsWith("-")) { error(`unknown flag ${a}\n${FAIL_USAGE}`); return 1; }
    else args._.push(a);
  }
  // An argument that matches nothing is an error, never "no failed trial": a mistyped mode, task
  // or client would read as a clean result.
  const list = (v) => String(v).split(",").map((s) => s.trim()).filter(Boolean);
  if (args.mode !== undefined && badMode(args.mode)) { error(`failures: ${badMode(args.mode)}`); return 1; }
  if (args._.length > 1) { error(`unexpected argument "${args._[1]}"\n${FAIL_USAGE}`); return 1; }
  let rows;
  if (args._[0]) {
    const run = runIn(dir, args._[0]);
    if (!run) { error(`unknown run: ${args._[0]}`); return 1; }
    rows = run.rows ?? [];
    // In a run a client is one name or a base with its variants: --client keeps both.
    if (args.client) {
      const want = new Set(list(args.client));
      const kept = rows.filter((r) => want.has(r.client) || want.has(r.baseClient ?? baseClientOf(r.client)));
      if (!kept.length) { error(`run ${args._[0]} has no row of ${args.client} — its clients: ${[...new Set(rows.map((r) => r.client))].join(", ") || "none"}`); return 1; }
      rows = kept;
    }
  } else if (args.client) {
    rows = (await failureRowsOf(list(args.client), { dir })).rows;
    if (!rows.length) { error(`no saved row for ${args.client}`); return 1; }
  } else { error(FAIL_USAGE); return 1; }
  if (args.task) {
    const want = list(args.task), held = [...new Set(rows.map((r) => r.task))];
    const unknown = want.filter((t) => !held.includes(t));
    if (!want.length || unknown.length) { error(`failures: --task ${unknown.join(", ") || `"${args.task}"`}: no row of ${unknown.length > 1 ? "those tasks" : "that task"} here — the rows hold ${held.join(", ") || "none"}`); return 1; }
    rows = rows.filter((r) => want.includes(r.task));
  }
  if (args.mode) {
    const held = [...new Set(rows.map((r) => r.mode))];
    if (!held.includes(args.mode)) { error(`failures: no ${args.mode} row here — the rows hold ${held.join(", ") || "none"}`); return 1; }
    rows = rows.filter((r) => r.mode === args.mode);
  }
  const view = failureView(rows, { optsOf: registryMaps(rows).failureOpts, errorKindOf });
  if (args.json) log(JSON.stringify(view, null, 2));
  else { log(failuresTable(view)); const lines = describeFailures(view); if (lines.length) log(`\n${lines.join("\n")}`); }
  return 0;
}
