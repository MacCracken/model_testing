// results.js — persist benchmark runs to disk so they can be reviewed later.
//
// One JSON file per run under `results/runs/`. `results/` is gitignored; nothing here assumes
// the directory exists yet.

import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PROJECT_ROOT } from "./util.js";

// Where the runs live: RESULTS_DIR when set; else the working directory's `results/` when the
// command was started somewhere that is a bench home — it has a `results/` already, or a `.env` of
// its own (the rule `.env` itself is found by, `envFilePath` in util.js); else the checkout's. A
// scheduler that starts `node /path/to/src/cli.js …` from another directory takes its keys from the
// checkout, and its runs belong beside the ones every other command reads, not in `<cwd>/results`.
export function defaultResultsRoot({ env = process.env, cwd = process.cwd(), root = PROJECT_ROOT, exists = existsSync } = {}) {
  if (env.RESULTS_DIR) return resolve(env.RESULTS_DIR);
  return exists(resolve(cwd, "results")) || exists(resolve(cwd, ".env")) ? resolve(cwd, "results") : resolve(root, "results");
}

const ROOT = defaultResultsRoot();

const RUNS_DIR = join(ROOT, "runs");

export function runsDir() {
  mkdirSync(RUNS_DIR, { recursive: true });
  return RUNS_DIR;
}

export function resultsRoot() {
  return ROOT;
}

// Listeners run after every successful save (the SQLite index registers one). A listener that
// throws never affects the save.
const saveListeners = [];
export function onRunSaved(fn) {
  saveListeners.push(fn);
}

// Sortable, human-readable id: 20260829T174512-3f9a
export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
  return `${stamp}-${randomUUID().slice(0, 4)}`;
}

function pathFor(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`invalid run id: ${id}`);
  return join(runsDir(), `${id}.json`);
}

// Written beside the file and renamed over it. A live web run is saved after every trial, and a
// save cut short (a kill, a crash, a full disk) would otherwise leave half a JSON document where
// the run was: unreadable, so listed as absent and dropped from the index. The `.tmp` name ends in
// nothing a listing reads, and the next save writes over a leftover one.
export function writeFileAtomic(path, body) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

export function saveRun(run) {
  const p = pathFor(run.id);
  writeFileAtomic(p, JSON.stringify(run, null, 2));
  for (const fn of saveListeners) {
    try { fn(run, p); } catch { /* an index must never block a save */ }
  }
  return run;
}

// A run file that is unparseable, or missing the shape every surface relies on, is treated as
// absent rather than crashing the history listing (a half-written file can look exactly like this).
function isRun(run) {
  return !!run && typeof run === "object" && typeof run.id === "string" && !!run.config && Array.isArray(run.rows);
}

export function loadRun(id) {
  const p = pathFor(id);
  if (!existsSync(p)) return null;
  try {
    const run = JSON.parse(readFileSync(p, "utf8"));
    return isRun(run) ? run : null;
  } catch {
    return null;
  }
}

export function deleteRun(id) {
  const p = pathFor(id);
  if (!existsSync(p)) return false;
  rmSync(p);
  return true;
}

/** Run headers, newest first — everything except the per-trial rows. */
export function listRuns({ limit = 100 } = {}) {
  let files = [];
  try {
    files = readdirSync(runsDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  // Until `limit` runs are in hand, not the first `limit` file names: a .json that is not a run (a
  // stray document, a half-written file) took a place and one run fewer came back.
  const runs = [];
  for (const f of files.sort().reverse()) {
    if (runs.length >= limit) break;
    const run = loadRun(f.replace(/\.json$/, ""));
    if (run) runs.push(runHeader(run));
  }
  return runs;
}

export function runHeader(run) {
  const { rows, ...rest } = run;
  return { ...rest, rowCount: rows?.length ?? 0 };
}
