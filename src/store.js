// store.js — a SQLite index over the run files, for cross-run questions.
//
// The JSON files under results/runs/ stay the source of truth. This index holds the scalar columns
// that queries need — one row per run, per trial and per task × client × mode cell — plus a pointer
// back to the file, and it is rebuilt incrementally from file mtimes. node:sqlite keeps the
// zero-dependency rule. From the callers' point of view everything here is best-effort: a missing
// or broken index never blocks a run from being saved.

import { DatabaseSync } from "node:sqlite";
import { statSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { uptime } from "node:os";
import { spawnSync } from "node:child_process";
import { runsDir, resultsRoot, loadRun, saveRun, writeFileAtomic, onRunSaved } from "./results.js";
import { summarize, rowErrorKind, trialKey } from "./runner.js";
import { tasks as registeredTasks, getTask, capabilityMap, levelMap } from "./tasks/registry.js";
import { failureKindOf, failureOptsFrom, failureMetaOf } from "./failures.js";
import { foldFills } from "./trends.js";
import { answering, withFills, limitFlags } from "./holes.js";

// Rows written before the runner recorded `seeded` get the registry's word, so their agreement is
// read per instance like everyone else's — unless the row's own context says its scenario was
// minted from another seed than the trial's (restock before 2026-09-16 took a random one), in
// which case it was not an instance of the seed and stays unseeded.
const SEEDED = Object.fromEntries(registeredTasks.map((t) => [t.name, t.seeded === true]));
const mintedFromSeed = (r) => r.ctx?.seed === undefined || r.ctx?.seed === null || Number(r.ctx.seed) === Number(r.seed);
export const withSeeded = (rows) => rows.map((r) => (r.seeded === undefined ? { ...r, seeded: (SEEDED[r.task] ?? false) && mintedFromSeed(r) } : r));
// What the registry knows of each task's modes (which carry tools, which cannot reach the truth),
// for classifying the failures of rows saved before they were stamped.
const FAILURE_META = failureMetaOf(registeredTasks);
// Why a failed row failed (failures.js), as a reader over one run's rows: the row's own stamp, or —
// for a row saved before the stamp — read now with what the registry knows of its task and mode
// (a level the run minted included). The index and a compaction read through this one function,
// so the kind a compaction stamps is the kind the index held.
function failureReader(rows) {
  const minted = [...new Set((rows ?? []).map((r) => r.task))].filter((n) => n && !(n in FAILURE_META)).map((n) => { try { return getTask(n); } catch { return null; } }).filter(Boolean);
  const opts = failureOptsFrom(minted.length ? { ...FAILURE_META, ...failureMetaOf(minted) } : FAILURE_META);
  return (r) => (r.correct ? null : failureKindOf(r, { ...opts(r), ...(r.error ? { errorKind: rowErrorKind(r) } : {}) }));
}
// The registry's tags for the tasks some rows name — a minted level like a registered one — for a
// summary made here to carry the scorecard and the curves a live run's does.
const tagsOf = (rows) => { const names = [...new Set((rows ?? []).map((r) => r.task))]; return { capabilitiesOf: capabilityMap(names), levelsOf: levelMap(names) }; };

const SCHEMA = `
create table if not exists runs (
  id text primary key, created_at text, finished_at text, status text, source text,
  tasks text, modes text, clients text, count integer, model_params text, judge text,
  versions text, warnings text, row_count integer, compacted text, file_mtime real, indexed_at text, parallel integer, instance_seed integer, lineage text, suite text
);
create table if not exists trials (
  run_id text not null, idx integer not null, task text, mode text, client text, model text, harness text,
  trial_index integer, correct integer, reason text, error text, tool_calls integer, tool_use_ok integer,
  tool_use_reason text, schema_valid integer, judge_score real, judge_reason text, latency_ms integer,
  ttft_ms integer, ttfa_ms integer, prompt_tokens integer, completion_tokens integer, total_tokens integer,
  rounds integer, finish_reason text, started_at text, canon text, skill text, base_client text, agents text, delegations integer, stress text, seed integer, constraints text, adherence_pct real,
  family text, checkpoint text, step integer, parent text,
  primary key (run_id, idx)
);
create index if not exists trials_by_cell on trials(task, client, mode);
create table if not exists cells (
  run_id text not null, task text, client text, mode text, runs integer, correct integer, correct_pct real,
  tool_use_pct real, tool_args_ok_pct real, schema_valid_pct real, error_pct real, avg_latency_ms integer,
  latency_p50_ms integer, latency_p95_ms integer, ttft_p50_ms integer, total_tokens integer,
  agreement_pct real, distinct_answers integer, flaky integer,
  primary key (run_id, task, client, mode)
);
create index if not exists cells_by_cell on cells(task, client, mode);
`;

let db = null;

export function dbPath() {
  return join(resultsRoot(), "index.sqlite");
}

export function openStore() {
  if (db) return db;
  runsDir(); // ensures the results root exists
  db = new DatabaseSync(dbPath());
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Columns added after an index was first built. `create table if not exists` leaves an existing
// table alone, so each new column is added here when missing — and it would stay NULL for every run
// already indexed, since an index pass skips a file whose mtime it knows. So adding one forgets the
// mtimes: the next `indexRuns()` reads every file again (under a second for a few hundred runs).
const LATER_COLUMNS = {
  runs: { parallel: "integer", instance_seed: "integer", lineage: "text", suite: "text", parent_run: "text", parent_kind: "text", gate_verdict: "text" },
  trials: { canon: "text", skill: "text", base_client: "text", agents: "text", delegations: "integer", stress: "text", seed: "integer", constraints: "text", adherence_pct: "real", family: "text", checkpoint: "text", step: "integer", parent: "text", format: "text", depth: "real", source: "text", cost_usd: "real", effort: "text", error_kind: "text", failure_kind: "text", failure_detail: "text", ctx_seed: "integer", cut_off: "text" },
  cells: { agreement_pct: "real", distinct_answers: "integer", flaky: "integer", cost_usd: "real", scored: "integer" },
};
// Bump when what `indexRun` derives from a file changes without a new column (how `seeded`, an
// error's kind or a failure's is read — the rules of failures.js included: `cli failures --client`
// prints the index's reading for the files' — or what a cell holds). An index written under another
// number is re-read the same way; `pragma user_version` keeps it.
// 3: `ctx_seed` on trials and `scored` on cells; the cells' rates are over scored trials.
// 5: the error kind "malformed" (a tool call the server could not read), filed as transport before.
// 6: the error kind "flagged" (the provider's filter refused the prompt), filed as transport before.
// 7: a free-form reply that closes with no answer ("answer: undetermined") is a problem declined.
// 8: "malformed" in the words of Ollama's parser for Glimmer's calls, filed as transport before.
const INDEX_VERSION = 8;
function migrate(d) {
  let stale = d.prepare("pragma user_version").get().user_version !== INDEX_VERSION;
  for (const [table, cols] of Object.entries(LATER_COLUMNS)) {
    const have = new Set(d.prepare(`pragma table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of Object.entries(cols)) {
      if (!have.has(name)) { d.exec(`alter table ${table} add column ${name} ${type}`); stale = true; }
    }
  }
  if (stale) {
    d.exec("update runs set file_mtime = null");
    d.exec(`pragma user_version = ${INDEX_VERSION}`);
  }
}

// For tests: forget the open handle so a new RESULTS_DIR takes effect.
export function closeStore() {
  try { db?.close(); } catch { /* already closed */ }
  db = null;
}

const flag = (v) => (v === true ? 1 : v === false ? 0 : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const json = (v) => JSON.stringify(v ?? null);

// Index one run (header always; trials and cells only once it is no longer running, so the
// per-trial saves of a live web run stay cheap).
export function indexRun(run, { mtime = null } = {}) {
  const d = openStore();
  d.exec("begin");
  try {
    d.prepare("delete from trials where run_id = ?").run(run.id);
    d.prepare("delete from cells where run_id = ?").run(run.id);
    d.prepare(`insert or replace into runs
      (id, created_at, finished_at, status, source, tasks, modes, clients, count, model_params, judge, versions, warnings, row_count, compacted, file_mtime, indexed_at, parallel, instance_seed, lineage, suite, parent_run, parent_kind, gate_verdict)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.id, run.createdAt ?? null, run.finishedAt ?? null, run.status ?? null, run.source ?? null,
      json(run.config?.tasks ?? []), json(run.config?.modes ?? []), json(run.config?.clients ?? []),
      num(run.config?.count), json(run.config?.modelParams ?? {}), run.config?.judge ?? null,
      json(run.versions ?? null), json(run.warnings ?? []), (run.rows ?? []).length, run.compacted ?? null,
      mtime, new Date().toISOString(), num(run.config?.parallel) ?? 1, num(run.config?.instanceSeed), json(run.config?.lineage ?? {}), run.config?.suite ?? null,
      run.parent?.id ?? null, run.parent?.kind ?? null, run.gates?.verdict ?? null,
    );
    if (run.status !== "running") {
      const ins = d.prepare(`insert into trials
        (run_id, idx, task, mode, client, model, harness, trial_index, correct, reason, error, tool_calls, tool_use_ok, tool_use_reason,
         schema_valid, judge_score, judge_reason, latency_ms, ttft_ms, ttfa_ms, prompt_tokens, completion_tokens, total_tokens, rounds, finish_reason, started_at, canon, skill, base_client, agents, delegations, stress, seed, constraints, adherence_pct, family, checkpoint, step, parent, format, depth, source, cost_usd, effort, error_kind, failure_kind, failure_detail, ctx_seed, cut_off)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const failureOfRow = failureReader(run.rows);
      const lineageOfRow = (r) => run.config?.lineage?.[r.client] ?? run.config?.lineage?.[String(r.client).replace(/@(skill|agents|stress|constraints|format|effort|confidence|abstain|perturb)(:[a-z]+)?$/, "")] ?? null;
      (run.rows ?? []).forEach((r, i) => ins.run(
        run.id, i, r.task ?? null, r.mode ?? null, r.client ?? null, r.model ?? null, r.harness ?? null,
        num(r.index), flag(!!r.correct), r.reason ?? null, r.error ?? null, (r.toolCalls ?? []).length,
        flag(r.toolUseOk === true ? true : r.toolUseOk === false ? false : null), r.toolUseReason ?? null,
        flag(r.schemaValid === true ? true : r.schemaValid === false ? false : null), num(r.judgeScore), r.judgeReason ?? null,
        num(r.latencyMs), num(r.ttftMs), num(r.ttfaMs), num(r.usage?.prompt_tokens), num(r.usage?.completion_tokens),
        num(r.usage?.total_tokens), num(r.rounds), r.finishReason ?? null, r.startedAt ?? null, typeof r.canon === "string" ? r.canon : null,
        r.skill?.how ?? null, r.baseClient ?? null, r.agents?.how ?? null, r.agents ? num(r.agents.delegations) ?? 0 : null, r.stress?.how ?? null, num(r.seed),
        r.constraints?.how ?? null, r.constraints?.total ? (100 * r.constraints.met) / r.constraints.total : null,
        lineageOfRow(r)?.family ?? null, lineageOfRow(r)?.checkpoint ?? null, num(lineageOfRow(r)?.step), lineageOfRow(r)?.parent ?? null,
        r.format?.how ?? null, num(r.ctx?.depth), r.source ?? null, num(r.cost?.usd), r.effort?.how ?? null,
        // Whose failure an error row records; a row from before the kind was recorded is read from its message.
        rowErrorKind(r),
        failureOfRow(r)?.kind ?? null, failureOfRow(r)?.detail ?? null,
        // The seed the trial's scenario was minted from, where its context kept one: the trial's own
        // for every scenario family today, a random one for restock before 2026-09-16 — two such
        // rows on one trial seed are two inventories, never repeats of one, and neither is the
        // instance that seed names now.
        num(r.ctx?.seed),
        // How far a reply had got when it was cut off, less the end of its text: what `describeCutOff` reads.
        r.cutOff ? json({ ...r.cutOff, tail: undefined }) : null,
      ));
      // A cell as `summarize` reads it: `runs` is every trial, `scored` the ones with an answer; the
      // rates and latencies are over the scored ones (null where there was none, or nothing a rate
      // could be of), so an outage is not a 0 % in a `--sql` over this table either.
      const cell = d.prepare(`insert into cells
        (run_id, task, client, mode, runs, scored, correct, correct_pct, tool_use_pct, tool_args_ok_pct, schema_valid_pct, error_pct,
         avg_latency_ms, latency_p50_ms, latency_p95_ms, ttft_p50_ms, total_tokens, agreement_pct, distinct_answers, flaky, cost_usd)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const c of summarize(withSeeded(run.rows ?? [])).cells) {
        const any = c.scored > 0;
        cell.run(run.id, c.task, c.client, c.mode, c.runs, c.scored, c.correct, any ? c.correctPct : null, any ? c.toolUsePct : null,
          c.toolArgsJudged ? c.toolArgsOkPct : null, c.schemaJudged ? c.schemaValidPct : null, c.errorPct, any ? c.avgLatencyMs : null,
          any ? c.latencyP50Ms : null, any ? c.latencyP95Ms : null, c.ttftP50Ms ?? null, c.totalTokens,
          c.agreementPct ?? null, c.distinctAnswers ?? null, flag(c.flaky ?? null), num(c.costUsd));
      }
    }
    d.exec("commit");
  } catch (err) {
    d.exec("rollback");
    throw err;
  }
}

// Bring the index in line with the directory: files whose mtime changed are re-read, files that
// vanished are dropped. `full` re-reads everything.
export function indexRuns({ full = false } = {}) {
  const d = openStore();
  const dir = runsDir();
  const seen = new Set();
  let indexed = 0, skipped = 0;
  const known = new Map(d.prepare("select id, file_mtime from runs").all().map((r) => [r.id, r.file_mtime]));
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const id = f.replace(/\.json$/, "");
    let mtime;
    try { mtime = statSync(join(dir, f)).mtimeMs / 1000; } catch { continue; }
    if (!full && known.has(id) && known.get(id) === mtime) { seen.add(id); skipped++; continue; }
    const run = loadRun(id);
    if (!run) continue; // not a run file (malformed or a stray) — never indexed, never counted
    indexRun(run, { mtime });
    seen.add(id);
    indexed++;
  }
  let removed = 0;
  for (const id of known.keys()) {
    if (seen.has(id)) continue;
    d.prepare("delete from trials where run_id = ?").run(id);
    d.prepare("delete from cells where run_id = ?").run(id);
    d.prepare("delete from runs where id = ?").run(id);
    removed++;
  }
  return { indexed, skipped, removed, path: dbPath() };
}

// ---- queries -----------------------------------------------------------------------------------

function headerOf(row) {
  return {
    id: row.id,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    status: row.status,
    source: row.source,
    config: { tasks: JSON.parse(row.tasks ?? "[]"), modes: JSON.parse(row.modes ?? "[]"), clients: JSON.parse(row.clients ?? "[]"), count: row.count, modelParams: JSON.parse(row.model_params ?? "{}"), judge: row.judge },
    versions: JSON.parse(row.versions ?? "null"),
    warnings: JSON.parse(row.warnings ?? "[]"),
    rowCount: row.row_count,
    compacted: row.compacted,
    parallel: row.parallel ?? 1,
    instanceSeed: row.instance_seed ?? null,
    lineage: JSON.parse(row.lineage ?? "{}"),
    suite: row.suite ?? null,
    parent: row.parent_run ? { id: row.parent_run, kind: row.parent_kind ?? "replay" } : null,
    gates: row.gate_verdict ? { verdict: row.gate_verdict } : null,
  };
}

// The filters a listing takes, as a where clause and its parameters. `q` matches the id, a task
// name or a client name.
function runFilter({ q = null, task = null, client = null, mode = null, since = null, seed = null, parent = null } = {}) {
  const where = [];
  const params = [];
  if (q) { where.push("(id like ? or tasks like ? or clients like ?)"); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (task) { where.push("tasks like ?"); params.push(`%"${task}"%`); }
  if (client) { where.push("clients like ?"); params.push(`%"${client}"%`); }
  if (mode) { where.push("modes like ?"); params.push(`%"${mode}"%`); }
  if (since) { where.push("created_at >= ?"); params.push(since); }
  if (seed !== null && seed !== undefined && seed !== "") { where.push("instance_seed = ?"); params.push(Number(seed)); }
  if (parent) { where.push("parent_run = ?"); params.push(String(parent)); }
  return { clause: where.length ? "where " + where.join(" and ") : "", params };
}

// Run headers, newest first, filtered: `limit` of them (at most 1000 in one answer) from the
// `offset`-th on, so a listing can page back past a thousand. Runs created in the same instant go by
// id, or two pages could hold one of them twice and the other never.
export function queryRuns({ limit = 100, offset = 0, ...filters } = {}) {
  const { clause, params } = runFilter(filters);
  return openStore().prepare(`select * from runs ${clause} order by created_at desc, id desc limit ? offset ?`).all(...params, Math.max(1, Math.min(1000, Number(limit) || 100)), Math.max(0, Math.floor(Number(offset)) || 0)).map(headerOf);
}

// How many runs the same filters match — a listing's total, which `queryRuns` (capped at 1000
// headers) cannot give once more than that many match.
export function countRuns(filters = {}) {
  const { clause, params } = runFilter(filters);
  return openStore().prepare(`select count(*) as n from runs ${clause}`).get(...params).n;
}

// What the index knows of every run's place in a fill chain — the `runs` argument of `foldFills`.
export function runMeta() {
  return new Map(openStore().prepare("select id, parent_run, parent_kind, created_at from runs").all().map((r) => [r.id, { ...r }]));
}

// Scored trial rows with every fill folded into the run it fills: { runId, createdAt, task, mode,
// client, index, correct, seed, ctxSeed, canon, source, params } (`params` the run's model
// parameters; `ctxSeed` the seed the trial's scenario was minted from, null where none was kept).
// Every view that reads rows by run (the trend series, the regression flags, the lineage stats,
// variance over time) takes its rows from here, so none of them can read a fill as a later run.
// `since` and `upTo` are read against the measurement's date — its root run's — which is why they
// apply after folding: a run before the cutoff must not come back as a run of only its fill's
// rows. `baseOnly` leaves the treatment variants out.
export function measurementRows({ client = null, clients = null, since = null, upTo = null, baseOnly = false } = {}) {
  const names = client ? [client] : clients;
  if (names && !names.length) return [];
  const where = ["t.error is null"];
  if (baseOnly) where.push("t.base_client is null");
  if (names) where.push(`t.client in (${names.map(() => "?").join(",")})`);
  const parsed = new Map(); // a run's parameters are one string shared by all its rows
  const paramsOf = (text) => { if (!parsed.has(text)) { let v = {}; try { v = JSON.parse(text ?? "{}") ?? {}; } catch { /* keep {} */ } parsed.set(text, v); } return parsed.get(text); };
  const rows = openStore().prepare(`select t.run_id as runId, r.created_at as createdAt, t.task, t.mode, t.client, t.trial_index as "index", t.correct, t.seed, t.ctx_seed as ctxSeed, t.canon, t.source, r.model_params as params
    from trials t join runs r on r.id = t.run_id where ${where.join(" and ")} order by r.created_at asc, t.run_id asc, t.idx asc`).all(...(names ?? [])).map((r) => ({ ...r, correct: !!r.correct, params: paramsOf(r.params) }));
  return oncePerTrial(foldFills(rows, runMeta())).filter((r) => (!since || String(r.createdAt) >= String(since)) && (!upTo || String(r.createdAt) <= String(upTo)));
}

// A measurement's rows, one per trial (`answering` in holes.js — the reading `mergedRows` gives a
// run file and its fills, here over indexed rows whose `runId` is already the root's).
const oncePerTrial = (rows) => answering(rows, (r) => `${r.runId}|${trialKey(r)}`);

// Does the index hold what a reader of every run file would find? Asked after `indexRuns()`, which has
// just read each file that changed. Not when a file it does not hold is a run all the same (one with
// no config, one saved under another name than its id), nor while a run is still going: its rows are in
// its file after every trial and in the index only once it ends.
function holdsEveryRun() {
  const held = new Map(openStore().prepare("select id, status from runs").all().map((r) => [r.id, r.status]));
  const dir = runsDir();
  return readdirSync(dir).filter((f) => f.endsWith(".json")).every((f) => {
    const status = held.get(f.replace(/\.json$/, ""));
    if (status !== undefined && status !== "running") return true;
    try { const doc = JSON.parse(readFileSync(join(dir, f), "utf8")); return !(Array.isArray(doc?.rows) && doc.id); } catch { return true; } // unreadable: nobody reads it
  });
}

// Every saved run as the failure view needs it — { id, createdAt, parent, rows } in the order of the
// files, each row with its task, mode, client, index, verdict, reason, error, failure kind and cut-off —
// read from the index, or null where the index cannot stand in for the files: there is none, or it
// does not hold them all (`holdsEveryRun`). `keep(client)` names the clients whose rows are wanted; every
// run comes back, rows or none, since a fill's place in its chain is told from the runs between.
export function savedRunsSlim({ keep = () => true } = {}) {
  if (!existsSync(dbPath())) return null;
  indexRuns();
  if (!holdsEveryRun()) return null;
  const d = openStore();
  const runs = new Map(d.prepare("select id, created_at, parent_run, parent_kind from runs").all()
    .map((r) => ({ file: `${r.id}.json`, id: r.id, createdAt: r.created_at, parent: r.parent_run ? { id: r.parent_run, kind: r.parent_kind } : null, rows: [] }))
    .sort((a, b) => (a.file < b.file ? -1 : 1)).map(({ file: _file, ...run }) => [run.id, run]));
  const clients = d.prepare("select distinct client from trials").all().map((r) => r.client).filter((c) => c !== null && keep(c));
  if (!clients.length) return [...runs.values()];
  const rows = d.prepare(`select run_id, task, mode, client, base_client, trial_index, correct, reason, error, error_kind, failure_kind, failure_detail, cut_off
    from trials where client in (${clients.map(() => "?").join(",")}) order by run_id, idx`).all(...clients);
  for (const r of rows) {
    runs.get(r.run_id)?.rows.push({
      task: r.task, mode: r.mode, client: r.client, baseClient: r.base_client, index: r.trial_index, correct: !!r.correct, reason: r.reason, error: r.error,
      errorKind: r.error_kind, failure: r.failure_kind ? { kind: r.failure_kind, detail: r.failure_detail } : null, cutOff: r.cut_off ? JSON.parse(r.cut_off) : null,
    });
  }
  return [...runs.values()];
}

// The fills of a run, oldest first — the fills of its fills included, since a fill that lost trials
// again is filled in turn. Headers, as `queryRuns` gives them.
export function fillsOf(id) {
  const d = openStore();
  const byParent = d.prepare("select * from runs where parent_run = ? and parent_kind = 'fill'");
  const seen = new Set([String(id)]);
  const out = [];
  for (let frontier = [String(id)]; frontier.length;) {
    const next = [];
    for (const parent of frontier) {
      for (const row of byParent.all(parent)) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        out.push(headerOf(row));
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
}

// A saved run read with its fills as one measurement (`withFills` in holes.js: each hole replaced
// by the scored row a fill has for it), or null when there is no such run. The index names the
// fills; when it cannot be read the run comes back alone, with `filledFrom` empty.
export function runWithFills(id) {
  const run = loadRun(id);
  if (!run) return null;
  let fills = [];
  try { indexRuns(); fills = fillsOf(id).map((h) => loadRun(h.id)).filter(Boolean); } catch { /* no index: the run as it is */ }
  return withFills(run, fills);
}

// The trials of some cells as the measurements they belong to: fills folded into the run they
// fill, and each trial read once — a hole a fill closed is a scored trial, not an error row beside
// one. Error rows come back too; the views below count them apart from the rate, as every other
// pooled view does.
function measuredTrials(where, params) {
  const rows = openStore().prepare(`select t.run_id as runId, r.created_at as createdAt, t.task, t.mode, t.client, t.trial_index as "index", t.correct, t.error,
      t.latency_ms as latencyMs, t.total_tokens as totalTokens, t.tool_use_ok as toolUseOk, t.schema_valid as schemaValid
    from trials t join runs r on r.id = t.run_id where ${where.join(" and ")} order by r.created_at asc, t.run_id asc, t.idx asc`).all(...params).map((r) => ({ ...r }));
  return oncePerTrial(foldFills(rows, runMeta()));
}

// One (task, client, mode) cell across runs, oldest first — a trend line. `runs` is the scored
// trials and `errors` the trials still without a scored row; a run and its fills are one entry.
export function trend({ task, client, mode = "harness" }) {
  const byRun = new Map();
  for (const r of measuredTrials(["t.task = ?", "t.client = ?", "t.mode = ?"], [task, client, mode])) (byRun.get(r.runId) ?? byRun.set(r.runId, []).get(r.runId)).push(r);
  const pct = (n, of) => (of ? (100 * n) / of : null);
  return [...byRun.entries()].map(([run_id, rows]) => {
    const scored = rows.filter((r) => !r.error);
    const correct = scored.filter((r) => r.correct).length;
    const judged = scored.filter((r) => r.toolUseOk !== null);
    // Over the rows that had a schema to be valid against — null for a free-form cell, as the cells
    // table and the CSV have it (`schemaJudged` in the runner), never a 0 % no row could have beaten.
    const withSchema = scored.filter((r) => r.schemaValid !== null && r.schemaValid !== undefined);
    return {
      run_id, created_at: rows[0].createdAt, correct, runs: scored.length, errors: rows.length - scored.length, correct_pct: pct(correct, scored.length),
      avg_latency_ms: scored.length ? Math.round(scored.reduce((a, r) => a + (r.latencyMs ?? 0), 0) / scored.length) : null,
      total_tokens: rows.reduce((a, r) => a + (r.totalTokens ?? 0), 0),
      tool_args_ok_pct: pct(judged.filter((r) => r.toolUseOk === 1).length, judged.length),
      schema_valid_pct: pct(withSchema.filter((r) => r.schemaValid === 1).length, withSchema.length),
    };
  }).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.run_id.localeCompare(b.run_id));
}

// The same cell pooled across every run, plus its per-run history.
export function cellHistory({ task, client, mode = "harness" }) {
  const runs = trend({ task, client, mode });
  const correct = runs.reduce((a, r) => a + r.correct, 0);
  const trials = runs.reduce((a, r) => a + r.runs, 0);
  const errors = runs.reduce((a, r) => a + r.errors, 0);
  return { task, client, mode, runs: runs.length, correct, trials, errors, correctPct: trials ? (correct / trials) * 100 : null, first: runs[0]?.created_at ?? null, last: runs.at(-1)?.created_at ?? null, history: runs };
}

// Success by the depth of a single planted line (the needle family's single-needle rows), pooled
// over every run: per client and mode, one row per depth.
export function depthSweep({ client = null, mode = null } = {}) {
  const d = openStore();
  const where = ["depth is not null", "error is null"];
  const params = [];
  if (client) { where.push("client = ?"); params.push(client); }
  if (mode) { where.push("mode = ?"); params.push(mode); }
  return d.prepare(`select client, mode, depth, sum(correct) as correct, count(*) as trials, 100.0 * sum(correct) / count(*) as correct_pct, count(distinct run_id) as run_count
    from trials where ${where.join(" and ")} group by client, mode, depth order by client, mode, depth`).all(...params);
}

// Cells with the lowest pooled correctness — where to look first. `minTrials` is of scored trials,
// so a cell that only ever lost its trials to an outage is not listed as the model's worst.
export function worstCells({ mode = "harness", minTrials = 4, limit = 10 } = {}) {
  const cells = new Map();
  for (const r of measuredTrials(["t.mode = ?"], [mode])) {
    const key = `${r.task}|${r.client}`;
    if (!cells.has(key)) cells.set(key, { task: r.task, client: r.client, mode, correct: 0, trials: 0, errors: 0, runs: new Set() });
    const c = cells.get(key);
    c.runs.add(r.runId);
    if (r.error) c.errors += 1;
    else { c.trials += 1; if (r.correct) c.correct += 1; }
  }
  return [...cells.values()]
    .filter((c) => c.trials >= Math.max(1, minTrials))
    .map(({ runs, ...c }) => ({ ...c, correct_pct: (100 * c.correct) / c.trials, run_count: runs.size }))
    .sort((a, b) => a.correct_pct - b.correct_pct || b.trials - a.trials || a.task.localeCompare(b.task) || a.client.localeCompare(b.client))
    .slice(0, Math.max(1, Number(limit) || 10));
}

// Read-only escape hatch for anything the canned reports do not cover.
export function rawQuery(sql) {
  const ro = new DatabaseSync(dbPath(), { readOnly: true });
  try { return ro.prepare(sql).all(); } finally { ro.close(); }
}

// The instances some indexed run has a scored row for — a task, mode and client on a trial seed,
// under the same model knobs. It is what closes a hole, wherever the hole was left: a fill, a replay
// of those tasks, a later run on the same instance seed. → a Set of `instanceKey`s.
export const instanceKey = ({ task, mode, client, seed, modelParams }) => `${task}|${mode}|${client}|${seed}|${typeof modelParams === "string" ? modelParams : JSON.stringify(modelParams ?? {})}`;
export function scoredInstances({ clients = null } = {}) {
  const q = (v) => String(v).replace(/'/g, "''");
  const where = clients?.length ? ` and t.client in (${clients.map((c) => `'${q(c)}'`).join(",")})` : "";
  // A row whose scenario was minted from another seed than the trial's (restock before it took the
  // seed) ran some other inventory: it cannot close a hole on the instance that seed names today.
  return new Set(rawQuery(`select t.task, t.mode, t.client, t.seed, r.model_params as modelParams from trials t join runs r on r.id = t.run_id where t.error is null and t.seed is not null and (t.ctx_seed is null or t.ctx_seed = t.seed)${where}`).map(instanceKey));
}

// ---- retention -------------------------------------------------------------------------------
//
// Compaction keeps every run file and every scalar (so the index and the tables stay complete) but
// strips the bulky text from old trials: prompts, the final message, tool-result contents. A dry run
// reports what it would do; `apply` rewrites the files and re-indexes them.
// Why a failed row failed is one of those scalars, and for a row saved before failures were
// stamped it is read from the very text that goes (an answer that is gone reads as one that never
// came: delivery/empty). So each failed row without a stamp is given one first — the reading the
// index holds — and keeps it: the kinds are the same before and after, in the index and in
// every view that reads the file.
const BULKY = ["system", "prompt", "answerText", "transcript"];

export function compactRuns({ olderThanDays, apply = false, now = Date.now() } = {}) {
  const days = Number(olderThanDays);
  if (!Number.isFinite(days) || days < 0) throw new Error("compact needs --older-than <days>");
  const cutoff = new Date(now - days * 86400_000).toISOString();
  const dir = runsDir();
  const report = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const id = f.replace(/\.json$/, "");
    const run = loadRun(id);
    if (!run || run.compacted || run.status === "running") continue;
    if (!(run.createdAt && run.createdAt < cutoff)) continue;
    const file = join(dir, f);
    const before = statSync(file).size;
    const failureOfRow = failureReader(run.rows);
    const stripped = { ...run, compacted: new Date(now).toISOString(), rows: run.rows.map((r) => {
      const row = { ...r };
      if (!r.correct) { const why = failureOfRow(r); if (why) row.failure = { kind: why.kind, detail: why.detail ?? null }; }
      for (const k of BULKY) if (k in row) row[k] = null;
      row.toolResults = (r.toolResults ?? []).map((t) => ({ ...t, content: null }));
      if (r.cutOff) row.cutOff = { ...r.cutOff, tail: null };
      if (Array.isArray(r.turns)) row.turns = r.turns.map((t) => ({ ...t, text: null }));
      if (Array.isArray(r.dialogue)) row.dialogue = r.dialogue.map((d) => ({ ...d, user: null, answer: null }));
      return row;
    }) };
    const body = JSON.stringify(stripped);
    const after = Buffer.byteLength(body);
    report.push({ id, createdAt: run.createdAt, bytesBefore: before, bytesAfter: after, applied: apply });
    if (apply) {
      writeFileAtomic(file, body);
      try { indexRun(stripped, { mtime: statSync(file).mtimeMs / 1000 }); } catch { /* the next index pass catches up */ }
    }
  }
  return { cutoff, apply, files: report, savedBytes: report.reduce((a, r) => a + (r.bytesBefore - r.bytesAfter), 0) };
}

// A run file still marked "running" that nothing is running: the server that owned it stopped
// between two trials (Ctrl-C, a crash, a reboot) and its `finally` never wrote the last status.
// Left alone the run stays "running" for good — its scored rows are never indexed, and rescore,
// compact and `cli holes` all pass it by. Settling gives it what happened to it, in the words the
// web server uses when it meets such a file itself (`settled` in web/server.js — the two must
// agree, a run is settled by whichever reads it first): status "interrupted", a finish time from
// the file's last save, a summary of the rows it holds, and a warning that names the fill.
// Three guards keep a live run from being settled under its owner: `isLive(id)` (a server names
// the runs it holds); the process the run names as its holder (`owner`) still being there —
// gone, the run is settled however recently it was written (`holderGone`); and, for a file that
// names no owner (written before runs did), `olderThanMs` — a live run is saved after every trial,
// so only a file untouched for longer than a trial can take is stale (pass twice the request
// timeout). → [{ id, completed, total }]
export const STALE_AFTER_MS = 10 * 60_000;
export const INTERRUPTED_NOTE = "the server stopped while this run was in flight";
// Signal 0 asks whether a process exists; EPERM says it does, as someone else's.
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; } };

// The process that holds a run while its file says "running": its pid and when it started. The pid
// alone names whatever process has that number now — after a reboot, or once the numbers have come
// round, some daemon's — and a run "held" by it would say running for good: never indexed, and
// refused a delete as another server's.
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
export const ownerRecord = () => ({ pid: process.pid, startedAt: PROCESS_STARTED_AT });
// When the process that has `pid` now started (ms), or null where that cannot be asked (no `ps`).
// `etime` is the one column every ps prints alike: [[days-]hours:]minutes:seconds since it started.
function processStartedAt(pid, now = Date.now()) {
  try {
    const out = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const m = out.status === 0 ? /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(out.stdout ?? "") : null;
    return m ? now - (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
  } catch { return null; }
}
// Two readings of one process's start agree to the second; a minute also forgives a clock set right.
const SAME_START_MS = 60_000;

// Is whoever held this "running" file gone? The one rule, for `settleStaleRuns` here and for the
// web server's `settled` (the two must agree: a run is settled by whichever meets it first).
//   - no owner named: gone once nothing has written the file for `olderThanMs`;
//   - this process's own pid, on a run it does not hold (the caller looked): an earlier life's;
//   - nothing answers at the pid: gone;
//   - something does. It is the holder only if it is the same process still. It is not when the
//     holder started — or, for a record that does not say when, last wrote the file — before this
//     machine booted (`bootedAt`); nor when the process at that pid now started (`startOf`) at
//     another time than the holder did — or, for a record that does not say when, after the run
//     was created: its holder was there to create it. Where none of it can be told (no `ps`), the
//     run is left to its holder.
export function holderGone(run, { mtimeMs, now = Date.now(), olderThanMs = STALE_AFTER_MS, alive = processAlive, bootedAt = now - uptime() * 1000, startOf = processStartedAt } = {}) {
  const pid = run?.owner?.pid;
  if (!Number.isInteger(pid)) return now - mtimeMs >= olderThanMs;
  if (pid === process.pid || !alive(pid)) return true;
  const born = Date.parse(run.owner.startedAt ?? "");
  const said = Number.isFinite(born);
  if ((said ? born : mtimeMs) < bootedAt - SAME_START_MS) return true;
  const started = startOf(pid, now);
  if (started === null || started === undefined) return false;
  return said ? Math.abs(started - born) > SAME_START_MS : started > Date.parse(run.createdAt ?? "") + SAME_START_MS; // NaN (no date kept) compares false
}

export function settleStaleRuns({ olderThanMs = STALE_AFTER_MS, now = Date.now(), isLive = () => false, alive = processAlive, bootedAt = undefined, startOf = undefined } = {}) {
  const dir = runsDir();
  let ids;
  try { indexRuns(); ids = openStore().prepare("select id from runs where status = 'running'").all().map((r) => r.id); }
  catch { ids = readdirSync(dir).filter((x) => x.endsWith(".json")).map((f) => f.replace(/\.json$/, "")); }
  const settled = [];
  for (const id of ids) {
    if (isLive(id)) continue;
    let mtimeMs;
    try { mtimeMs = statSync(join(dir, `${id}.json`)).mtimeMs; } catch { continue; }
    const run = loadRun(id);
    if (!run || run.status !== "running") continue;
    if (!holderGone(run, { mtimeMs, now, olderThanMs, alive, bootedAt, startOf })) continue;
    const rows = run.rows ?? [];
    const scored = rows.filter((r) => !r.error).length;
    const total = run.progress?.total ?? run.planned?.length ?? null;
    saveRun({
      ...run,
      status: "interrupted",
      finishedAt: new Date(Math.round(mtimeMs)).toISOString(), // a file time can sit a hair under its millisecond (Node 22's libuv cuts to microseconds)
      progress: { ...(run.progress ?? {}), completed: rows.length, total: total ?? rows.length },
      warnings: [...(run.warnings ?? []), `${INTERRUPTED_NOTE} — ${scored}${total ? ` of ${total}` : ""} trial${(total ?? scored) === 1 ? " was" : "s were"} scored; run the rest with: node src/cli.js replay ${id} --holes${limitFlags(run.config)}`],
      summary: summarize(withSeeded(rows), tagsOf(rows)),
    });
    settled.push({ id, completed: rows.length, total });
  }
  return settled;
}

// Keep the index current as runs are saved. The header goes in on every save; trials and cells
// land when the run stops running. Never let indexing fail a save.
onRunSaved((run, path) => {
  try {
    let mtime = null;
    try { mtime = statSync(path).mtimeMs / 1000; } catch { /* keep null */ }
    indexRun(run, { mtime });
  } catch { /* best effort */ }
});

export { existsSync as _existsSync, readFileSync as _readFileSync };
