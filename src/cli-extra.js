// cli-extra.js — the commands behind `cli queue`, `cli card` and `cli failures`.
//
//   node src/cli.js queue add --task wordmath4 --clients local:ornith-1.5:9b --count 4
//   node src/cli.js queue add gauge local:ornith-1.5:9b --families wordmath,lineup
//   node src/cli.js queue add --file tonight.txt          # one job per line, # for a comment
//   node src/cli.js queue run --sut                        # with a webserver of its own on :3001
//   node src/cli.js queue status | stop | clear [--all] | retry <id>
//
//   node src/cli.js card local:ornith-1.5:9b                               # Markdown on stdout
//   node src/cli.js card local:ckpt-1200 --against parent --out card.html  # one page, the paired comparison with its parent
//
//   node src/cli.js failures <run-id>                      # why that run's failed trials failed
//   node src/cli.js failures --client local:ornith-1.5:9b  # the same over every saved run of a model
//
// Each returns an exit code; the cli entry point only dispatches.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runsDir, loadRun } from "./results.js";
import { tasks, capabilityMap, levelMap } from "./tasks/registry.js";
import { PROVIDERS, endpointsFor } from "./providers/index.js";
import { errorKindOf, MODE_NAMES } from "./runner.js";
import { mergedRows } from "./holes.js";
import { lineageFor, parentOf } from "./lineage.js";
import { failureView, failureOptsFrom, failureMetaOf, describeFailures, FAILURE_KINDS } from "./failures.js";
import { rereadGauge } from "./gauge.js";
import { buildCard, cardMarkdown, cardHtml, baseClientOf } from "./card.js";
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
            else if (ev.type === "takeover") log(`${stamp()}  ${ev.from ? `the queue that ran this before (pid ${ev.from.pid}) is gone` : "a queue that ran this before stopped mid-job"}: ${ev.restarted.length} job(s) it left running start again${ev.ended.length ? ` — ${ev.ended.length} of them still alive, ended first` : ""}`);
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

// Every saved row of the given clients (and of their treated variants), read from the run files —
// the source of truth; the index is not needed. One row per trial: a fill is its parent's missing
// trials, so a run is read together with its fills (`mergedRows`: a hole a fill closed is the
// fill's scored row, not an error row with a scored one beside it) and every row carries the id of
// the run at the root of its fill chain, which is the measurement it belongs to. `runs` counts
// those. Gauge results come with the rows. `clients` are base names.
export function savedRowsOf(clients, { dir = runsDir() } = {}) {
  const want = new Set(clients);
  const all = new Map();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    let run;
    try { run = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch { continue; }
    if (Array.isArray(run?.rows) && run.id) all.set(run.id, run);
  }
  // The root of a fill chain (fills of fills included); a fill whose parent's file is gone stands alone.
  const rootOf = (run) => { const seen = new Set(); let r = run; while (r.parent?.kind === "fill" && all.has(r.parent.id) && !seen.has(r.id)) { seen.add(r.id); r = all.get(r.parent.id); } return r; };
  const fills = new Map();
  for (const run of all.values()) { const root = rootOf(run); if (root !== run) { if (!fills.has(root.id)) fills.set(root.id, []); fills.get(root.id).push(run); } }
  const rows = [], gauges = [];
  let runs = 0;
  for (const run of all.values()) {
    if (run.gauge?.client && want.has(baseClientOf(run.gauge.client))) gauges.push({ runId: run.id, createdAt: run.createdAt, client: run.gauge.client, gauge: rereadGauge(run.gauge, run.rows) });
    if (rootOf(run) !== run) continue;
    let hit = false;
    for (const r of mergedRows(run, fills.get(run.id) ?? [])) {
      const base = r.baseClient ?? baseClientOf(r.client);
      if (!want.has(base)) continue;
      rows.push({ ...r, runId: run.id });
      hit = true;
    }
    if (hit) runs++;
  }
  return { rows, gauges, runs };
}

const registryMaps = (rows) => {
  const names = [...new Set(rows.map((r) => r.task))];
  return {
    capabilitiesOf: capabilityMap(names),
    levelsOf: levelMap(names),
    seededOf: Object.fromEntries(tasks.map((t) => [t.name, !!t.seeded])),
    failureOpts: failureOptsFrom(failureMetaOf(tasks)),
  };
};

// A saved run by id: from the results directory, or from `dir` when the caller names one.
const runIn = (dir, id) => {
  if (!dir) return loadRun(id);
  try { const run = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")); return Array.isArray(run?.rows) ? run : null; } catch { return null; }
};

// A --mode that names no mode would filter every row away and print an empty table as if it were
// the answer (the rule of cli.js's `modeOrFail`): null when the name is one, else what to say.
const badMode = (value) => (MODE_NAMES.includes(value) ? null : `--mode takes one of ${MODE_NAMES.join(", ")}, got "${value}"`);

// ---- card ----------------------------------------------------------------------------------------

const CARD_USAGE = "usage: node src/cli.js card <client> [--against <client | parent>] [--mode harness] [--out card.md | card.html]";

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
  // Saved rows are kept under base names; the other side may be a variant (`--against x@abstain`),
  // read under its base and compared on the rows of the name given.
  const { rows, gauges } = savedRowsOf([client, ...(against ? [baseClientOf(against)] : [])], dir ? { dir } : {});
  const mine = rows.filter((r) => (r.baseClient ?? baseClientOf(r.client)) === client);
  if (!mine.length) { error(`no saved row for ${client}${baseClientOf(client) !== client ? ` — a card is of a base client, with its variants under "Under treatment": ask for ${baseClientOf(client)}` : " — run something first (node src/cli.js list shows the clients)"}`); return 1; }
  // A comparison that was asked for and cannot be made is an error, not a card without it.
  const theirs = against ? rows.filter((r) => r.client === against) : [];
  if (against && !theirs.length) { error(`no saved row for ${against}${args.against === "parent" ? ` (the parent of ${client} in the lineage registry)` : ""} — nothing to compare ${client} with`); return 1; }
  const provider = client.split(":")[0];
  const card = buildCard({
    client, rows: mine, ...registryMaps(rows), mode,
    // Coverage is about the registered tasks that have the card's mode: a level a gauge minted is no gap.
    coverageTasks: tasks.filter((t) => t[mode]).map((t) => t.name),
    lineage: lineageFor(client), endpoint: endpointsFor([client])?.[provider] ?? null,
    gauges: gauges.filter((g) => baseClientOf(g.client) === client),
    against: against ? { client: against, rows: theirs } : null,
    now,
  });
  if (args.out) {
    const html = /\.html?$/i.test(args.out);
    writeFileSync(args.out, html ? cardHtml(card) : `${cardMarkdown(card)}\n`);
    log(`${html ? "page" : "card"} written to ${args.out}: ${card.totals.scored} scored trials over ${card.totals.runs} run(s), ${card.capabilities.length} capabilities${card.versus ? `, ${card.versus.pairs} instances shared with ${card.versus.client}` : ""}`);
  } else log(cardMarkdown(card));
  return 0;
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
    rows = savedRowsOf(list(args.client), dir ? { dir } : {}).rows.filter((r) => !r.baseClient || r.baseClient === r.client);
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
