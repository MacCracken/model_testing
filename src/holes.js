// holes.js — what a run was asked for and does not have, and the same question over the index.
//
// A planned trial is a hole when no scored row answers for it: its row is an error row (the
// endpoint was down, the request timed out, a time box cancelled it mid-flight) or it never started
// (the box, a cost cap, a cancel, an endpoint the matrix gave up on). `bench --replay <run> --holes`
// runs exactly those again, on the same seeds, as a run parented to the first (`parent.kind: "fill"`) —
// pooled views read the scored rows of both and never count a trial twice, since a hole is by
// definition not a scored row. A refused request (a 400: the route does not take the parameter) is
// not a hole: asking again gets the same refusal. `mergedRows` / `withFills` read a run and its
// fills as the one measurement they are. A gauge run (`config.gauge`) has no holes: it is a walk,
// not a matrix, and `gaugeCommandOf` gives the line that walks it again. Pure functions; Node-free.

import { trialKey, errorKindOf, rowErrorKind } from "./runner.js";
import { seedFor } from "./tasks/gen.js";
import { gaugeCommand } from "./gauge.js";

// Error kinds worth running again. "request" is deterministic, so it is left out. "malformed" (a tool
// call the server could not read) is in for the reason "timeout" is: it is the model's own failure and
// is counted as one, but the trial has no scored row, and asked again the model may write the call well.
// "flagged" (the provider's filter refused the prompt) is in too: what it flagged once it may let through.
export const FILLABLE = ["transport", "timeout", "malformed", "flagged", "cancelled", "bench"];

// The holes of one run. `cells` is `planMatrix(...).cells` for the run's configuration (the caller
// has the task and client objects; a saved run only has their names), `count` its trials per cell.
// A run that was itself a fill (`config.only`) was only ever asked for those trials.
// A gauge run has none: its `config.tasks` are the levels the staircase happened to visit and its
// `count` the most visits any of them got, so the rectangle the two span was never asked for — and
// a timeout the walk counted as a miss is part of its reading, not a trial to run again.
export function holesOf(run, { cells, count = run?.config?.count ?? 1, kinds = FILLABLE } = {}) {
  if (run?.config?.gauge) return [];
  const asked = Array.isArray(run?.config?.only) ? new Set(run.config.only) : null;
  const best = new Map(); // key → the row that answers for it (a scored one wins over an error row)
  for (const row of run?.rows ?? []) {
    const key = trialKey(row);
    if (!best.has(key) || (best.get(key).error && !row.error)) best.set(key, row);
  }
  const holes = [];
  for (const { task, mode, client } of cells ?? []) {
    for (let index = 1; index <= count; index++) {
      const at = { task: task.name ?? task, mode, client: client.name ?? client, index };
      const key = trialKey(at);
      if (asked && !asked.has(key)) continue;
      const row = best.get(key);
      if (row && !row.error) continue;
      const kind = rowErrorKind(row);
      if (row && !kinds.includes(kind)) continue;
      holes.push({ ...at, key, why: row ? kind : "not run" });
    }
  }
  return holes;
}

// A run's own two limits as the flags that give them again, or "".
export const limitFlags = ({ maxCost = null, timeoutSec = null } = {}) => `${timeoutSec ? ` --timeout ${timeoutSec}` : ""}${maxCost ? ` --max-cost ${maxCost}` : ""}`;

// The command that runs a saved run's holes. A run that had a cost cap is filled under one of the same
// size: whoever approved an amount approved no more by pasting the line the run printed. One that was
// given a time limit (`config.timeoutSec`) is filled under it: a fill told nothing takes the
// environment's before the one its parent recorded.
export const fillCommand = (id, limits = {}) => `node src/bench.js --replay ${id} --holes${limitFlags(limits)}`;

// The command that walks a gauge run again: the same client, families, mode, instances and trial
// budget (and reversals, where the walk was given its own), under the same model knobs — what a
// gauge has in place of a fill or a replay, since each of its trials was chosen by the one before.
// On the same instance seed the new walk meets the same instances at every level the two share.
// `families` narrows it (the ones a cut walk left). The page prints the same line under a gauge run.
// The line itself is gauge.js's (`gaugeCommand`), so the cli, the server's refusal and the page
// print one spelling of it; an empty `families` falls back to every family of the run.
export const gaugeCommandOf = (run, { families = null } = {}) =>
  gaugeCommand(run, families?.length ? { families } : {}) ?? "node src/cli.js gauge <client>";

// Why a gauge run is neither filled nor replayed, with the line to run in their place.
export const gaugeRefusal = (run) => `${run.id} is a gauge run: a walk, not a matrix — each trial was chosen by the one before, so it has no holes to fill and no fixed list of trials to replay. Walk it again on the same instances with: ${gaugeCommandOf(run)}`;

// A row that records a stop, not an attempt: the trial was in flight when a time box, a Ctrl-C or a
// cancel cut it. It says nothing of the trial — not that the endpoint was down, not that it is up.
const cancelledRow = (r) => !!r?.error && (r.reason === "cancelled" || r.errorKind === "cancelled");

// One row per trial, out of rows that may answer for the same trial more than once — a retry inside
// one file, a hole and the row a fill has for it. A scored row stands (the first: a fill runs holes
// only, so a second scored row would be another measurement, not this one's); between error rows
// the latest attempt does — but a cancelled row is no attempt, so it never takes the place of a row
// that records a real error: a fill stopped by hand would otherwise turn its parent's transport
// row into one the errors gate does not count, and a failing gate into a passing one. Rows go in
// oldest first and each trial keeps the place of its first row. `keyOf` names the trial; a row
// with no index cannot be told apart and is never merged.
export function answering(rows, keyOf = trialKey) {
  const at = new Map(); // key → position in `out`
  const out = [];
  for (const row of rows ?? []) {
    const key = row?.index === undefined || row?.index === null ? null : keyOf(row);
    const i = key === null ? undefined : at.get(key);
    if (i === undefined) { if (key !== null) at.set(key, out.length); out.push(row); }
    else if (out[i].error && !(cancelledRow(row) && !cancelledRow(out[i]))) out[i] = row;
  }
  return out;
}

// ---- a run that names its trials --------------------------------------------------------------------
//
// A matrix is a rectangle: every task, `count` trials. A run whose tasks take different trials — eight
// of one level and sixteen of another, or the indexes 1, 4, 7 … that ask one kind of question (`suite
// focus`) — names them per task in `config.trialsOf`: { task: [trial indexes] }, the same for every
// mode and model of the run. Its `config.only` holds the keys that comes to, which is all the runner,
// a fill and the hole list read, and its `config.count` is the highest index. The names carry no
// model, which is what lets a replay for another one run the same trials, and pair with them. A fill
// keeps its parent's names beside its own shorter list: without them its replay for another model was
// every task × the highest index, a rectangle nobody had planned.

/** The keys `trialsOf` comes to over these modes and client names, for `runMatrix`'s `only`. */
export const trialKeysOf = (trialsOf, { modes, clients }) =>
  Object.entries(trialsOf).flatMap(([task, indexes]) => modes.flatMap((mode) => clients.flatMap((client) => indexes.map((index) => trialKey({ task, mode, client, index })))));

/** The count of the matrix that holds them: the highest index any task names. */
export const highestIndex = (trialsOf) => Math.max(...Object.values(trialsOf).flat());

/**
 * What a replay of `config` runs of its `trialsOf`: all of it, or — when it is asked for some of the
 * run's tasks — theirs. Null for a run that names no trials, for a task the run did not have, and when a
 * count is asked for: a rectangle, which the caller then plans as it does for any run.
 */
export function trialsAgain(config, { tasks = null, count = null } = {}) {
  const all = config?.trialsOf;
  if (!all || !Object.keys(all).length || count !== null) return null;
  const names = tasks ?? Object.keys(all);
  return names.length && names.every((t) => Object.hasOwn(all, t)) ? Object.fromEntries(names.map((t) => [t, all[t]])) : null;
}

/**
 * The trials a replay with nothing changed is limited to: those of a run that was asked for some of its
 * matrix, or of its named trials, only — a fill, or a replay of one. Null where the list is the whole plan.
 */
export function listedTrials(config) {
  const only = Array.isArray(config?.only) && config.only.length ? config.only : null;
  return only && config.trialsOf && only.length >= trialKeysOf(config.trialsOf, config).length ? null : only;
}

/** The trials a run asked of a cell — the fewest of any task where it names them per task: the floor a gate over the run falls back on. */
export const trialsPerCell = (config) => (config?.trialsOf ? Math.min(...Object.values(config.trialsOf).map((t) => t.length)) : config?.count ?? 1);

const byAge = (a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || String(a.id ?? "").localeCompare(String(b.id ?? ""));

// A run read together with its fills: the run's rows, each hole replaced by the scored row a fill
// has for the same trial, and the trials that never started appended as a fill ran them. A hole a
// fill lost again stays an error row (the later one; the run's own where the fill was only stopped
// on it — see `answering`). `fills` are the fills' run objects — fills of fills included — in any
// order; they are read oldest first.
export function mergedRows(run, fills = []) {
  return answering([...(run?.rows ?? []), ...[...(fills ?? [])].sort(byAge).flatMap((f) => f?.rows ?? [])]);
}

// The run as one measurement: `rows` merged as above, `filledFrom` the fills read (oldest first)
// and `filled` how many trials now have a scored row from one of them. The summary is dropped when
// a fill was read — it described the run's own rows; summarize the merged ones. This is a reading:
// saving the merged rows onto the run would make every pooled view count the fills' rows twice.
export function withFills(run, fills = []) {
  const list = [...(fills ?? [])].filter((f) => f && Array.isArray(f.rows)).sort(byAge);
  if (!list.length) return { ...run, filledFrom: [], filled: 0 };
  const rows = mergedRows(run, list);
  const own = new Set(run.rows ?? []);
  return { ...run, rows, summary: null, filledFrom: list.map((f) => f.id), filled: rows.filter((r) => !r.error && !own.has(r)).length };
}

// The holes nothing has closed since. `scored` is the index's set of scored instances (`keyOf`
// builds a key the same way); a hole's trial seed is its error row's, or — for a trial that never
// started — the one the run's instance seed gives that task and index.
export function stillOpen(holes, run, scored, keyOf) {
  if (!scored?.size) return holes;
  const rowSeed = new Map((run.rows ?? []).map((r) => [trialKey(r), r.seed]));
  const seedOf = (h) => rowSeed.get(h.key) ?? (Number.isInteger(run.config?.instanceSeed) ? seedFor(run.config.instanceSeed, h.task, h.index) : null);
  return holes.filter((h) => !scored.has(keyOf({ task: h.task, mode: h.mode, client: h.client, seed: seedOf(h), modelParams: run.config?.modelParams ?? {} })));
}

// "12 transport, 38 not run" — what the holes are made of.
export function describeHoles(holes) {
  const by = {};
  for (const h of holes) by[h.why] = (by[h.why] ?? 0) + 1;
  return Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ") || "none";
}

// What a fill did with its parent's holes.
export function describeFill(parent, run, holes) {
  const scored = new Set((run.rows ?? []).filter((r) => !r.error).map(trialKey));
  const filled = holes.filter((h) => scored.has(h.key));
  const right = (run.rows ?? []).filter((r) => !r.error && r.correct && holes.some((h) => h.key === trialKey(r))).length;
  const left = holes.length - filled.length;
  return `fill of ${parent.id}: ${filled.length} of ${holes.length} hole(s) now have a scored row (${right} right)${left ? `; ${left} still open — run the same command on ${run.id} to go on` : ""}`;
}

// Coverage over indexed trial rows ({ task, mode, client, correct, error, error_kind }): per cell,
// the scored trials, how many were right, and the error rows by kind. `min` marks a cell short.
export function coverage(rows, { min = 4 } = {}) {
  const cells = new Map();
  for (const r of rows) {
    const key = `${r.task}|${r.mode}|${r.client}`;
    if (!cells.has(key)) cells.set(key, { task: r.task, mode: r.mode, client: r.client, scored: 0, correct: 0, lost: {}, runs: new Set() });
    const c = cells.get(key);
    if (r.run_id) c.runs.add(r.run_id);
    if (r.error) { const k = r.error_kind ?? errorKindOf(r.error) ?? "bench"; c.lost[k] = (c.lost[k] ?? 0) + 1; }
    else { c.scored += 1; if (r.correct) c.correct += 1; }
  }
  return [...cells.values()].map((c) => ({ ...c, runs: [...c.runs], lostTotal: Object.values(c.lost).reduce((a, b) => a + b, 0), short: c.scored < min }));
}

// The coverage as a table: tasks down, clients across, for one mode. `tasks` fixes the row order
// and names the tasks a client never ran ("·"); "3/4" is right/scored, "+2" error rows beside them,
// "lost" a cell with error rows only. A short cell carries a "!".
export function coverageTable(cells, { tasks, clients, mode, min = 4 }) {
  const at = new Map(cells.filter((c) => c.mode === mode).map((c) => [`${c.task}|${c.client}`, c]));
  const show = (c) => (!c ? "·" : c.scored === 0 ? `lost ${c.lostTotal}` : `${c.correct}/${c.scored}${c.lostTotal ? ` +${c.lostTotal}` : ""}${c.scored < min ? " !" : ""}`);
  const width = Math.max(12, ...clients.map((c) => c.length + 2));
  const lines = [`${mode} — right/scored per cell (· never run, +n error rows beside scored ones, ! under ${min} scored)`, `${"task".padEnd(14)}${clients.map((c) => c.padStart(width)).join("")}`];
  for (const t of tasks) {
    if (!clients.some((c) => at.has(`${t}|${c}`))) continue;
    lines.push(`${t.padEnd(14)}${clients.map((c) => show(at.get(`${t}|${c}`)).padStart(width)).join("")}`);
  }
  return lines.join("\n");
}
