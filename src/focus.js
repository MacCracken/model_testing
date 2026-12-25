// focus.js — `cli suite focus`: a suite sized by what its trials can tell.
//
//   node src/cli.js suite focus --clients local:ckpt-2000 --dry-run                          # the plan, and what it can show
//   node src/cli.js suite focus --clients local:ckpt-2000 --against local:ckpt-1000          # both on the same instances, between where the two break
//   node src/cli.js suite focus --clients local:ckpt-2000 --trials 32 --budget 90            # more trials a family, scaled down to ninety minutes
//
// The standard suite gives every task four trials, most of them at a level this model always passes or
// always fails, and a level like that tells two models apart only once one of them is past it. This
// one asks the model's own gauges first: per family it takes the newest finished reading, one made under
// this run's knobs before any other (`readingsOf`), and spends the family's trials on the two rungs
// around it, where a pass is close to a coin toss and a better or worse model shows soonest. Against
// another client the levels are the ones around the point between the two readings, and both run the
// same instances.
//
// What comes out is a bench run like any other, `config.suite: "focus"`: the tasks are the levels, and
// `config.trialsOf` names the trials of each (holes.js), since a family with one level left has all of
// its trials there and needle runs only the indexes that ask the question its gauge asked. So it is
// replayed, filled, gated and indexed as every run is.
//
// The plan is printed before anything runs, with what it cannot tell: `planFocus` is the plan (pure:
// readings and saved latencies in, levels, trials, minutes and the visible gap out), `describeFocus` its
// text, `focusCommand` the command.

import { parseArgs } from "./args.js";
import { run as benchRun, modelParamsFrom } from "./bench.js";
import { savedRowsOf } from "./cli-extra.js";
import { baseClientOf } from "./card.js";
import { MODEL_ERRORS } from "./failures.js";
import { newestReadings, walkEnded, shortReading, readingMarks, describeEstimate, stopNote, clockNote, callNote, gaugeCommand } from "./gauge.js";
import { chooseFamilies } from "./gauge-cli.js";
import { endpointKey } from "./queue.js";
import { MODE_NAMES, rowErrorKind, isStructuredMode, pairedGap, wilsonInterval, compareRows, describePairs, describePaired, describeSetAside } from "./runner.js";
import { families as allFamilies, getTask, levelMap } from "./tasks/registry.js";
import { limitFlags } from "./holes.js";
import { checkTools, describeTools } from "./preflight.js";
import { parseEffortSuffix } from "./effort.js";
import { PROVIDERS, resolveClients, whyUnresolved, limitsOf, describeLimit, endpointsFor } from "./providers/index.js";

export const FOCUS_TRIALS = 16;
const FEWEST = 2; // one trial at each of two levels: what a family is never scaled under

// ---- which levels ----------------------------------------------------------------------------------

/**
 * The levels to spend a family's trials on, from one reading or from two (a client's and the one it is
 * set against), easiest first. `fam` is a family of the registry; of a walk that counted no trial only
 * the level its route refused is read.
 *
 * Each reading is a point on today's ladder, and the levels are the two rungs around it — around the
 * middle of the two points, where there are two: over one side's limit and under the other's is where
 * they differ most. A point that falls on a rung takes that rung and the next harder one, or the next
 * easier where the ladder ends.
 *
 * A reading at an end of the ladder, or one whose walk stopped short of the break, is a bound, and so is
 * a break at a size the other side's route refused. Where every side is past the same way, the levels
 * are the last one walked and the next one that way — a rung, or in an open family one step past the
 * ladder as wide as its last (follow14 over follow12).
 * Where there is none (the generator's limit, a tiered family, a size the route refused) that one level
 * takes all the trials.
 *
 * → { levels, place, minted, refused }: `place` is "around", "cleared" or "failed" (an end of the ladder),
 * "above" or "below" (a bound inside it); `minted` a level off the ladder, or null; `refused` the
 * level a route would not take, or null. Null when the route refused the whole ladder, or no walk counted a trial.
 */
export function levelsAround(fam, walks) {
  const refused = Math.min(Infinity, ...walks.map(refusedAt));
  const ladder = fam.ladder.filter((l) => l < refused);
  const readings = walks.filter((r) => r.trials);
  if (!ladder.length || !readings.length) return null;
  const top = ladder.length - 1;
  // A level as a rung of today's ladder, between two rungs where it lies between them: a gauge saved
  // before the ladder changed kept its own.
  const rungOf = (level) => {
    if (level <= ladder[0]) return 0;
    const i = ladder.findIndex((l) => l >= level);
    return i === -1 ? top : i - (ladder[i] - level) / (ladder[i] - ladder[i - 1]);
  };
  const x = readings.reduce((sum, r) => sum + rungOf(r.breaks), 0) / readings.length;
  const up = readings.every((r) => ["over", "above"].includes(r.position) || r.breaks > ladder[top]);
  const down = readings.every((r) => ["under", "below"].includes(r.position) || r.breaks < ladder[0]);
  const past = fam.open && ladder.length > 1; // a family that mints, with a step to go by
  const harder = (i) => (i < top ? ladder[i + 1] : past && refused === Infinity && fam.max > ladder[top] ? Math.min(fam.max, 2 * ladder[top] - ladder[top - 1]) : null);
  const easier = (i) => (i > 0 ? ladder[i - 1] : past && fam.min < ladder[0] ? Math.max(fam.min, 2 * ladder[0] - ladder[1]) : null);

  const i = Math.round(x), on = Math.abs(x - i) < 1e-9;
  // A break that was read is between rungs that were walked: only a bound is followed past the ladder.
  const pair = !on ? [ladder[Math.floor(x)], ladder[Math.ceil(x)]]
    : up ? [ladder[i], harder(i)] : down ? [easier(i), ladder[i]] : i < top ? [ladder[i], ladder[i + 1]] : [ladder[i - 1] ?? null, ladder[i]];
  const levels = pair.filter((l) => l !== null);
  return {
    levels,
    place: up ? (on && i === top ? "cleared" : "above") : down ? (on && i === 0 ? "failed" : "below") : "around",
    minted: levels.find((l) => !fam.ladder.includes(l)) ?? null,
    refused: refused === Infinity ? null : refused,
  };
}

// The level a walk's route refused, or Infinity: also of a walk refused before its first counted trial.
const refusedAt = (r) => (r?.stopped === "refused" && r.refused ? r.refused.level : Infinity);

// ---- whose saved runs are a client's own ---------------------------------------------------------------

// A model's knobs as text, in one order: "effort=low, temperature=0"; "" for none.
const knobs = (params) => Object.entries(params ?? {}).filter(([, v]) => v !== null && v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");

/**
 * A client and the knobs it is asked under, whichever way its effort was given: `m@effort:none` is sent
 * what `m` is under `--effort none`. Beside another model the first is the only way to give one model an
 * effort (`describeTools` in preflight.js says so by name), and the gauge walked the second way is its own.
 */
function askedAs(client, params = {}) {
  const { base, how } = parseEffortSuffix(client);
  return how ? { client: base, params: { ...params, effort: how } } : { client, params: params ?? {} };
}

/**
 * One reading a family of a client under this run's knobs: the newest finished walk made with the same
 * ones, else the newest finished one, as `newestReadings` picks it — a break under other knobs is a
 * poorer guess, and `focusNotes` says when it is one.
 */
export function readingsOf(gauges, client, { mode, params = {} } = {}) {
  const me = askedAs(client, params);
  const mine = gauges.map((g) => ({ ...g, ...askedAs(g.client, g.params) })).filter((g) => g.client === me.client);
  const every = newestReadings(mine, { mode }), own = newestReadings(mine.filter((g) => knobs(g.params) === knobs(me.params)), { mode });
  return { ...every, ...Object.fromEntries(Object.entries(own).filter(([family, r]) => walkEnded(r) || (r.trials && !walkEnded(every[family])))) };
}

// ---- how long a trial takes --------------------------------------------------------------------------

/**
 * What the saved rows say of a trial's time: `times`, client → family → [{ level, ms, n, lost }], levels
 * ascending. `ms` is the mean over the trials the model was given its time for — a timeout and an
 * unreadable tool call took theirs too — and `lost` counts, of the `n` trials, those that gave no answer
 * for a reason that will meet this run as well: these two, and a prompt the provider's filter flagged,
 * which took no time. An outage's rows are in none of them.
 * Rows made under the knobs of this run (`params`, against `paramsOf[runId]`) are read where the client
 * has any in the family: a model thinks for longer or shorter with them, not only better or worse. A
 * family with none is read from what there is, and is in `borrowed` (client → families). `clients` are the
 * names to read for, those of the rows when not given.
 */
export function speedsOf(rows, { mode, levelsOf = {}, paramsOf = {}, params = {}, clients = [...new Set(rows.map((r) => r.client))] } = {}) {
  const times = {}, borrowed = {};
  const flagged = (r) => rowErrorKind(r) === "flagged";
  const told = rows.filter((r) => r.mode === mode && levelsOf[r.task] && Number.isFinite(r.latencyMs) && r.errorSource !== "judge" && (!r.error || flagged(r) || MODEL_ERRORS.includes(rowErrorKind(r))));
  for (const client of clients) {
    const me = askedAs(client, params), byFamily = {};
    for (const r of told) {
      const as = askedAs(r.client, paramsOf[r.runId]);
      if (as.client === me.client) (byFamily[levelsOf[r.task].family] ??= []).push({ r, same: knobs(as.params) === knobs(me.params) });
    }
    for (const [family, mine] of Object.entries(byFamily)) {
      const own = mine.some((x) => x.same), levels = new Map();
      for (const { r } of mine.filter((x) => x.same === own)) {
        const { level } = levelsOf[r.task];
        if (!levels.has(level)) levels.set(level, { level, ms: 0, n: 0, lost: 0, timed: 0 });
        const at = levels.get(level);
        at.n += 1;
        if (r.error) at.lost += 1;
        if (!flagged(r)) at.ms += (r.latencyMs - at.ms) / ++at.timed;
      }
      // A level where the filter took every prompt says nothing of a trial's time.
      const timed = [...levels.values()].filter((l) => l.timed).sort((a, b) => a.level - b.level).map(({ timed: _timed, ...l }) => l);
      if (!timed.length) continue;
      (times[client] ??= {})[family] = timed;
      if (!own) (borrowed[client] ??= []).push(family);
    }
  }
  return { times, borrowed };
}

// The saved time at a level, else at the nearest easier level that has one (so at least that long),
// else at the nearest harder one. Null where the family has none.
const timeAt = (levels, level) => (levels ?? []).find((l) => l.level === level) ?? (levels ?? []).filter((l) => l.level < level).at(-1) ?? levels?.[0] ?? null;

// ---- the plan ----------------------------------------------------------------------------------------

/**
 * `columns` are the clients — `{ name, readings, arm }`, one or two, the first the one the suite is for —
 * and `speeds` the `times` of `speedsOf`. Every family gets the same `trials`, shared evenly by its levels, so
 * that no family is worth more pairs than another; `budgetMin` takes them down two at a time until the
 * estimate fits, never drops a family, and is an error where two a family do not fit or where nothing
 * saved says how long a trial takes. A family no client has a reading for is not planned: it is in
 * `skipped`, since any level named for it would be a guess — with `again`, the walks that would give it
 * one, where it was walked and counted no trial: [{ client, start }], `start` the level under the refused one or null.
 *
 * → { mode, clients, asked, trials, budgetMin, parallel, rows, skipped, trialsOf, total, pairs, minutes, gap,
 *     pooled }. A row is { family, asks, place, minted, refused, readings: [per client, or null], levels:
 * [{ level, task, trials, ms, from, lost }], minutes, shows }: `ms` is one trial's time summed over the
 * clients (null when unknown), `from` the levels it was read at where that is another one. `gap` is
 * `pairedGap` of a family's pairs and `pooled` that of all of them; `shows` says which way a family can
 * differ at all: "either", "drop" (the one level left is one the model clears) or "rise".
 */
export function planFocus({ families, columns, mode = "harness", trials = FOCUS_TRIALS, budgetMin = null, parallel = 1, speeds = {} }) {
  if (!Number.isInteger(trials) || trials < FEWEST || trials % 2) throw new Error(`--trials ${trials}: a family's trials are shared by its two levels, so it takes an even number from ${FEWEST} up`);
  const rows = [], skipped = [];
  for (const fam of families) {
    const readings = columns.map((c) => c.readings[fam.family] ?? null);
    const at = levelsAround(fam, readings.filter(Boolean));
    if (!at) {
      const again = columns.flatMap((c, i) => { const start = refusedAt(readings[i]) === Infinity ? null : fam.ladder.filter((l) => l < refusedAt(readings[i])).at(-1); return readings[i]?.trials || start === undefined ? [] : [{ client: c.name, start }]; });
      skipped.push(readings.some(Boolean) ? { family: fam.family, why: readings.filter(Boolean).map(describeEstimate).join("; "), again } : { family: fam.family, why: "never gauged" });
      continue;
    }
    const levels = at.levels.map((level) => {
      const times = columns.map((c) => timeAt(speeds[c.name]?.[fam.family], level));
      const known = times.every(Boolean);
      return {
        level, task: fam.nameOf(level),
        // An arm runs alone, whatever --parallel says.
        ms: known ? times.reduce((sum, t, i) => sum + t.ms / (columns[i].arm ? 1 : parallel), 0) : null,
        from: known ? [...new Set(times.map((t) => t.level))].filter((l) => l !== level) : [],
        lost: columns.map((c, i) => ({ client: c.name, n: times[i]?.n ?? 0, lost: times[i]?.level === level ? times[i].lost : 0 })).filter((l) => l.lost),
      };
    });
    rows.push({ family: fam.family, asks: fam.asks ?? null, place: at.place, minted: at.minted, refused: at.refused, readings, levels, indexFor: fam.indexFor, shows: at.levels.length > 1 ? "either" : at.place === "failed" || at.place === "below" ? "rise" : at.place === "around" ? "either" : "drop" });
  }

  const minutesOf = (row, n) => row.levels.reduce((sum, l) => sum + (n / row.levels.length) * (l.ms ?? 0), 0) / 60_000;
  const minutes = (n) => rows.reduce((sum, row) => sum + minutesOf(row, n), 0);
  const unknown = rows.filter((r) => r.levels.some((l) => l.ms === null)).map((r) => r.family);
  let n = trials;
  if (budgetMin !== null && rows.length) {
    if (unknown.length) throw new Error(`--budget ${budgetMin}: no saved ${mode} trial says how long one takes ${columns.length > 1 ? "for both clients " : ""}on ${unknown.join(", ")} — leave out --budget and end the run on the clock with --time-box, or name other families with --families`);
    while (n > FEWEST && minutes(n) > budgetMin) n -= 2;
    if (minutes(n) > budgetMin) throw new Error(`--budget ${budgetMin}: even ${FEWEST} trials a family take about ${Math.ceil(minutes(n))} min over ${inFamilies(rows.length)} — give it that much, or name fewer families with --families`);
  }
  const trialsOf = {};
  for (const row of rows) {
    for (const l of row.levels) { l.trials = n / row.levels.length; trialsOf[l.task] = Array.from({ length: l.trials }, (_, v) => row.indexFor?.(v + 1) ?? v + 1); }
    row.minutes = row.levels.some((l) => l.ms === null) ? null : minutesOf(row, n);
    delete row.indexFor;
  }
  const pairs = n * rows.length;
  return { mode, clients: columns.map((c) => c.name), asked: trials, trials: n, budgetMin, parallel, rows, skipped, trialsOf, total: pairs * columns.length, pairs, minutes: minutes(n), unknown, gap: pairedGap(n), pooled: pairedGap(pairs) };
}

// ---- the plan in words -------------------------------------------------------------------------------

const gapText = (g) => (g.oneWay === g.independent ? `${g.oneWay}` : `${g.oneWay}-${g.independent}`);
const mins = (m) => (m < 10 ? String(Math.max(0.1, Math.round(10 * m) / 10)) : String(Math.round(m)));
// A row whose minutes are read, in part, at an easier level than the one it runs.
const atLeast = (r) => r.levels.some((l) => l.from.some((f) => f < l.level));
const inFamilies = (n) => (n === 1 ? "1 family" : `${n} families`);

/** The gauge line for some families of a client, under the knobs and the limit of this run. */
const walkLine = (client, families, mode, { params = {}, timeoutSec = null, start = {}, again = false } = {}) =>
  gaugeCommand({ config: { clients: [client], modes: [mode], modelParams: params, gauge: { families, timeoutSec, start, ...(again ? { maxTrials: 24, maxReversals: 8 } : {}) } } });

/**
 * What a reader needs to know of the levels before paying for them, a line a matter, the families it
 * holds for named in it: a family at an end of its ladder, a reading that is no finished walk, one that
 * may be no break or that the clock decided, one gauged under other knobs, another limit or on these very
 * instances — and the families left out, with the gauge that would put them in.
 */
export function focusNotes(plan, { params = {}, limits = {}, timeoutSec = null, instanceSeed = null } = {}) {
  const { rows, clients, mode, trials } = plan, two = clients.length > 1;
  const L = [];
  const say = (list, words) => { if (list.length) L.push(words(list.join(", "))); };
  const listed = (names) => (names.length > 3 && names.length === rows.length ? "every family" : names.join(", "));
  const where = (place, more = () => true) => rows.filter((r) => r.place === place && more(r));
  const minted = (r) => r.minted !== null, task = (r, level) => r.levels.find((l) => l.level === level).task;

  say(where("cleared", minted).map((r) => `${r.family} (${task(r, r.minted)})`), (f) => `cleared: ${f} — the top of the ladder, and in brackets one level over it, which no gauge walks`);
  say(where("cleared", (r) => !minted(r)).map((r) => r.family), (f) => `cleared: ${f} — no harder level to go to, so all ${trials} trials are at the hardest one, likely near 100 %: a worse model shows there, a better one cannot`);
  say(where("failed", minted).map((r) => `${r.family} (${task(r, r.minted)})`), (f) => `failed from the bottom: ${f} — the bottom of the ladder, and in brackets one level under it, which no gauge walks`);
  say(where("failed", (r) => !minted(r)).map((r) => r.family), (f) => `failed from the bottom: ${f} — no easier level to go to, so all ${trials} trials are at the easiest one, likely near 0 %: a better model shows there, a worse one cannot`);
  const short = [...where("above"), ...where("below")], both = (r) => r.readings.filter((x) => x?.trials).length > 1;
  say(short.filter((r) => !both(r)).map((r) => r.family), (f) => `not at the break: ${f} — the walk ended before it got there, so these levels start where it stopped`);
  say(short.filter(both).map((r) => r.family), (f) => `not at the break: ${f} — neither walk reached one, so these levels are around the middle of where the two stopped`);
  say(rows.flatMap((r) => r.readings.map((x, i) => (refusedAt(x) === Infinity ? "" : `${r.family} (${two ? `${clients[i]}: ` : ""}${stopNote(x)})`)).filter(Boolean)), (f) => `[r] refused by the route: ${f} — nothing from there up is planned: a refusal is no answer`);

  // One reading at a time, with whose it is where there are two.
  const read = (test) => rows.flatMap((r) => r.readings.map((x, i) => (x?.trials ? { family: r.family, x, client: clients[i] } : null)).filter((e) => e && test(e.x, e)));
  const named = (e, what) => `${e.family} (${[two ? e.client : "", what].filter(Boolean).join(": ")})`;
  const lines = (list, opts) => clients.map((c) => [c, [...new Set(list.filter((e) => e.client === c).map((e) => e.family))]]).filter(([, f]) => f.length).map(([c, f]) => walkLine(c, f, mode, { params, timeoutSec, ...opts })).join("\n    ");
  const walkFrom = (client, family, start) => walkLine(client, [family], mode, { params, timeoutSec, start: start === null ? {} : { [family]: start } });
  const steady = read((x) => Number.isFinite(x.steady));
  say(steady.map((e) => named(e, `a steady ${e.x.steady}%`)), (f) => `[s] may be no break: ${f} — one rate of slips at every level fits the walk too; if that is what it is, both levels read about the same here. A longer walk would tell:\n    ${lines(steady, { again: true })}`);
  const cut = read((x) => !walkEnded(x));
  say(cut.map((e) => named(e, stopNote(e.x))), (f) => `[c] cut: ${f} — the reading says how far the walk got when something else ended it. To walk it out:\n    ${lines(cut)}`);
  // A model that was still writing is not given longer first (`clockAdvice` in gauge.js).
  const late = read((x) => clockNote(x)), slow = late.some((e) => e.x.path.some((t) => !t.correct && t.timedOut && t.timedOut !== "writing"));
  say(late.map((e) => named(e, clockNote(e.x))), (f) => `[t] decided by the clock: ${f} — a timeout was a miss to the gauge; here it is an error row, neither right nor wrong, and its pair is gone${slow ? ": allow more with --timeout <seconds>" : ". A model that does not stop does so at any limit: see what it was writing before allowing more"}`);
  say(read((x) => callNote(x)).map((e) => named(e, callNote(e.x))), (f) => `[m] decided by the way calls are written: ${f} — here such a trial is an error row too, and its pair is gone`);
  say(read((x) => x.flagged).map((e) => named(e, String(e.x.flagged))), (f) => `prompts the provider's filter flagged on the walk: ${f} — the gauge went on to another instance; here such a trial is an error row, and its pair is gone`);
  say(rows.flatMap((r) => r.levels.flatMap((l) => l.lost.map((x) => `${l.task} (${two ? `${x.client}: ` : ""}${x.lost} of ${x.n})`))), (f) => `saved trials that gave no answer at these levels: ${f} — expect as large a share of the pairs to be lost`);
  for (const [i, client] of clients.entries()) {
    const mine = rows.filter((r) => !r.readings[i]).map((r) => r.family);
    if (mine.length) L.push(`${client} was never gauged on ${listed(mine)}: the levels are around ${clients[1 - i]}'s reading alone, and may be nowhere near its own. To gauge it:\n    ${walkLine(client, mine, mode, { params, timeoutSec })}`);
    for (const { family, readings, levels } of rows) if (readings[i] && !readings[i].trials) L.push(`${client} has no reading on ${family} (${describeEstimate(readings[i])}): the levels are around ${clients[1 - i]}'s alone, and may be nowhere near its own. To gauge it:\n    ${walkFrom(client, family, refusedAt(readings[i]) === Infinity ? null : levels.at(-1).level)}`);
    // What was gauged is a model under its knobs and its time limit; this run has its own.
    const now = { knobs: knobs(askedAs(client, params).params), limit: describeLimit(client, limits[client]) };
    const apart = (was, is, words) => {
      const by = new Map();
      for (const e of read((x) => was(x) !== is).filter((e) => e.client === client)) by.set(was(e.x), [...(by.get(was(e.x)) ?? []), e.family]);
      for (const [w, f] of by) L.push(words(w, listed(f)));
    };
    apart((x) => knobs(x.params), now.knobs, (w, f) => `${client} was gauged with ${w || "no model parameter set"} on ${f}; this run has ${now.knobs || "none set"}: its break may be elsewhere`);
    // A gauge saved before runs recorded their limit does not say, and is not taken to have had the default.
    apart((x) => x.limit ?? (x.limitMs || !now.limit ? "" : null), now.limit, (w, f) => (w === null ? `the gauge of ${client} on ${f} recorded no time limit` : `${client} was gauged under ${w ? `a time limit of ${w}` : "the default time limit"} on ${f}`) + `; this run allows ${now.limit || "the default"}`);
  }
  // Trials that chose a level and are then counted at it: the reading, repeated, and not a second one.
  const chose = rows.filter((r) => r.readings.some((x) => x?.instanceSeed === instanceSeed && x.path?.some((t) => r.levels.some((l) => l.level === t.level)))).map((r) => r.family);
  if (Number.isInteger(instanceSeed) && chose.length) L.push(`the gauge's own instances (#${instanceSeed}): ${listed(chose)} — some of these trials are the ones that chose the level, so its rate repeats the reading and does not check it; another --instance-seed measures afresh`);

  const never = plan.skipped.filter((s) => s.why === "never gauged").map((s) => s.family);
  say(never, (f) => `not planned: ${f} — never gauged in ${mode} mode, and a level would be a guess. To put ${never.length === 1 ? "it" : "them"} in:\n    ${clients.map((c) => walkLine(c, never, mode, { params, timeoutSec })).join("\n    ")}`);
  for (const s of plan.skipped) if (s.why !== "never gauged") L.push([`not planned: ${s.family} — ${s.why}${s.again?.length ? ". To gauge it:" : ""}`, ...(s.again ?? []).map((a) => walkFrom(a.client, s.family, a.start))].join("\n    "));
  return L;
}

/** What the planned pairs can show, and what they cannot: said before the run, in the terms its comparison will be read in. */
export function focusPower(plan) {
  const { trials, pairs, rows, gap, pooled, clients } = plan;
  const L = [];
  const together = rows.length > 1 ? (pooled ? `The ${pairs} pairs of all families together show ${gapText(pooled)} pp.` : `Nor can the ${pairs} pairs of all families together.`) : "";
  if (gap) {
    L.push(`can show: the gap that ${trials} pairs tell from none four times in five (McNemar's exact test, p < 0.05). ${gap.oneWay === gap.independent ? `That is ${gap.oneWay} pp` : `That is ${gap.oneWay} pp where every pair that differs differs the same way, ${gap.independent} pp where the two sides miss independently of each other`}. A smaller one will mostly read as no difference, which is not to say there is none. ${together}`.trim());
    if (rows.length > 1) L.push(`${rows.length} families are ${rows.length} tests: as many as one in twenty can come out under p = 0.05 with nothing behind it`);
  } else {
    L.push(`${trials} pairs cannot reach p < 0.05 whatever they show (six is the least): no family here can be read on its own. ${together}`.trim());
  }
  if (clients.length < 2) {
    const half = wilsonInterval(trials / 2, trials);
    L.push(`one model makes no pair: they come from the same trials run for another, with --against <client> here or later with replay <this run> --clients <client>. Alone, ${trials / 2} of ${trials} right is a rate between ${Math.round(100 * half.low)} and ${Math.round(100 * half.high)} %`);
  }
  return L;
}

/** The plan as text. `notes` are `focusNotes`' lines. */
export function describeFocus(plan, { notes = [] } = {}) {
  const { rows, clients, trials, asked } = plan;
  const cells = rows.map((r) => [
    r.family,
    ...r.readings.map((x) => `${shortReading(x)}${readingMarks(x) ? ` [${readingMarks(x)}]` : ""}`),
    r.levels.map((l) => `${l.trials} x ${l.task}`).join(" + "),
    r.minutes === null ? "?" : `${atLeast(r) ? ">= " : ""}${mins(r.minutes)}`,
    !plan.gap ? "nothing alone" : r.shows === "either" ? `${gapText(plan.gap)} pp` : `a ${r.shows} of ${plan.gap.oneWay} pp`,
  ]);
  const table = [["family", ...clients.map((c) => (clients.length > 1 ? c : "newest reading")), "runs", "min", "can show"], ...cells];
  const widths = table[0].map((_, i) => Math.max(...table.map((l) => l[i].length)));
  const L = [`focus  ${clients.join(" against ")} · ${plan.mode} · ${trials} trials a family${trials < asked ? `, down from ${asked} to fit ${plan.budgetMin} min` : ""}, ${clients.length > 1 ? "between where the two break" : "around where it breaks"}`, ""];
  L.push(...table.map((l) => l.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd()), "");
  for (const r of rows) if (r.asks) L.push(`${r.family} asks ${r.asks}`);
  const timed = rows.filter((r) => r.minutes !== null);
  const least = rows.some((r) => r.minutes === null || atLeast(r));
  L.push(`${plan.total} trials (${inFamilies(rows.length)} x ${trials}${clients.length > 1 ? ` x ${clients.length} models` : ""}), ${timed.length ? `${least ? "at least" : "about"} ${mins(plan.minutes)} min${plan.parallel > 1 ? ` where the endpoint serves ${plan.parallel} at once` : ""}, by the mean time of the saved trials at each level` : "with no saved trial to tell the minutes from"}${timed.length && plan.unknown.length ? ` — without ${plan.unknown.join(", ")}, where there is none` : ""}. An estimate, not a limit: --time-box <minutes> is one`);
  L.push("", ...focusPower(plan));
  if (notes.length) L.push("", ...notes);
  return L.join("\n");
}

/** What the two sides' pairs came to: a line a level, a line a family, and all of them together. */
export function describeFocusPairs(run, [a, b]) {
  const of = (client) => (run.rows ?? []).filter((r) => r.client === client);
  const c = compareRows(of(a), of(b), { levelsOf: levelMap([...new Set((run.rows ?? []).map((r) => r.task))]) });
  const aside = describeSetAside(c);
  return [`A = ${a}\nB = ${b}\n${c.pairs} paired trials${c.unpairedA || c.unpairedB ? ` (${c.unpairedA} A-only, ${c.unpairedB} B-only)` : ""}${aside ? `\n${aside}` : ""}`, ...describePairs(c), c.overall ? `\noverall: A ${c.overall.aPct.toFixed(1)}% → B ${c.overall.bPct.toFixed(1)}% · ${describePaired(c.overall)}` : `nothing pairs — ${c.setAside ? "every trial both sides ran is an error row on one of them" : "no trial ran on both sides"}`].join("\n");
}

// ---- the command -------------------------------------------------------------------------------------

const USAGE = `usage: node src/cli.js suite focus --clients <client> [--against <client>] [--mode harness] [--families a,b] [--trials ${FOCUS_TRIALS}]
                                      [--budget <minutes>] [--dry-run] [--instance-seed N] [--parallel N] [--timeout <seconds>] [--max-cost <amount>]
                                      [--time-box <minutes>] [--gate …] [--effort level] [--model-param k=v] …   (the flags of a bench run but its tasks, count and replay)`;
// Its own flags, with whether each takes a value; the rest of what it reads goes on to the run as typed.
const OWN = { "--clients": 1, "--against": 1, "--mode": 1, "--modes": 1, "--families": 1, "--trials": 1, "--budget": 1, "--dry-run": 0 };
const PASSED = ["parallel", "instanceSeed", "json", "noSave", "temperature", "seed", "modelParam", "effort", "judge", "gate", "gates", "strict", "minTrials", "timeBox", "timeout", "maxCost", "noPreflight", "endpointWaits"];

const listOf = (text) => [...new Set(String(text).split(",").map((s) => s.trim()).filter(Boolean))];

/** `start(argv, { trialsOf })` runs the bench (a test hands in its own); `dir` is the runs directory to read. → the exit code. */
export async function focusCommand(rest, { log = console.log, error = console.error, dir = null, start = benchRun } = {}) {
  const refuse = (why, usage = false) => { error(`suite focus: ${why}${usage ? `\n${USAGE}` : ""}`); return 1; };
  let args, modelParams;
  try {
    args = parseArgs(rest, { command: "suite focus", allow: ["clients", "against", "mode", "families", "trials", "budget", "dryRun", ...PASSED], positionals: 0 });
    modelParams = modelParamsFrom(args);
  } catch (err) { return refuse(err.message, true); }
  const [named, other] = [args.clients, args.against].map((v) => (v === undefined ? [] : listOf(v)));
  if (!named.length) return refuse("it plans from one model's gauges: name it with --clients <client>", true);
  if (named.length > 1) return refuse(`--clients takes the one model the suite is for${named.length === 2 ? ` — set the two against each other with: --clients ${named[0]} --against ${named[1]}` : `, got ${named.length}`}`);
  if (args.against !== undefined && other.length !== 1) return refuse(`--against takes one client, got "${args.against}"`);
  const mode = args.mode ?? "harness";
  if (!MODE_NAMES.includes(mode)) return refuse(`--mode takes one of ${MODE_NAMES.join(", ")} — a reading is of one mode — got "${mode}"`);

  // Both must be clients this shell can run: a name with a slip in it would otherwise read as one never
  // gauged. From here on a client goes by the name its rows carry (`…@skill` is `…@skill:preload`, `thoth` its one model).
  const names = [...named, ...other], clients = [];
  for (const [i, name] of names.entries()) {
    let found, why;
    try { found = resolveClients(name, { modelParams, timeoutMs: args.timeout ? Math.max(1, Math.round(args.timeout * 1000)) : null }); why = whyUnresolved(name); } catch (err) { return refuse(err.message); }
    if (why || !found.length) return refuse(`${i ? "--against" : "--clients"} ${name}: ${why ?? "no usable client"}`);
    if (found.length > 1) return refuse(`${i ? "--against" : "--clients"} ${name}: name one model — ${name.split("@")[0]}:<model>`);
    if (found[0].structuredOnly && !isStructuredMode(mode)) return refuse(`${name} is a harness arm: it runs the structured modes only`);
    clients.push(found[0]);
    names[i] = found[0].name;
  }
  if (names[1] === names[0]) return refuse(`--against ${other[0]}: that is the client itself`);
  const [me, them] = names.map((n) => askedAs(n, modelParams));
  if (them && me.client === them.client && knobs(me.params) === knobs(them.params)) return refuse(`--against ${other[0]}: that is the client itself, asked the same way (${knobs(me.params)})`);

  const wanted = args.families === undefined ? null : listOf(args.families);
  if (wanted && !wanted.length) return refuse(`--families "${args.families}" names no family`);
  const { chosen, skipped } = chooseFamilies(allFamilies(), { names: wanted, mode, arm: clients.some((c) => c.structuredOnly) });
  const strange = skipped.find((s) => /no such family/.test(s.why));
  if (strange) return refuse(`--families ${strange.family}: ${strange.why}`);

  const { rows, gauges, paramsOf } = savedRowsOf([...new Set(names.map(baseClientOf))], dir ? { dir } : {});
  const columns = clients.map((c) => ({ name: c.name, arm: !!c.structuredOnly, readings: readingsOf(gauges, c.name, { mode, params: modelParams }) }));
  const context = { params: modelParams, limits: limitsOf(clients), timeoutSec: args.timeout ?? null, instanceSeed: args.instanceSeed ?? null };
  if (!columns.some((c) => chosen.some((f) => c.readings[f.family]))) {
    const modes = [...new Set(gauges.filter((g) => [me, them].some((c) => c?.client === askedAs(g.client).client)).map((g) => g.gauge.mode))].filter((m) => m !== mode).sort();
    return refuse(chosen.length
      ? `no saved ${mode} gauge of ${names.join(" or ")} has a reading${wanted ? ` for ${chosen.map((f) => f.family).join(", ")}` : ""}${modes.length ? ` (gauged in ${modes.join(", ")})` : ""}, and without one a level would be a guess — walk it first with: ${walkLine(names[0], wanted ? chosen.map((f) => f.family) : [], mode, context)}`
      : `nothing to plan: ${skipped.map((s) => `${s.family} ${s.why}`).join("; ")}`);
  }

  let plan;
  const speeds = speedsOf(rows, { mode, levelsOf: levelMap([...new Set(rows.map((r) => r.task))]), paramsOf, params: modelParams, clients: names });
  try {
    plan = planFocus({ families: chosen, columns, mode, trials: args.trials ?? FOCUS_TRIALS, budgetMin: args.budget ?? null, parallel: args.parallel ?? 1, speeds: speeds.times });
  } catch (err) { return refuse(err.message); }
  if (!plan.rows.length) return refuse(`nothing to plan, no walk has a reading\n${focusNotes(plan, context).join("\n")}`);
  // A family that has no such mode, or that an arm cannot run, is news only to who asked for it by name.
  if (wanted) plan.skipped.push(...skipped);
  const notes = focusNotes(plan, context);
  for (const [client, families] of Object.entries(speeds.borrowed)) {
    const planned = plan.rows.map((r) => r.family), theirs = planned.filter((f) => families.includes(f));
    if (theirs.length) notes.push(`the minutes of ${client} on ${theirs.length > 3 && theirs.length === planned.length ? "every family" : theirs.join(", ")} are from trials with other model parameters than this run's: it has none with these`);
  }
  const served = names.map((n) => { const p = n.split(":")[0]; return PROVIDERS[p]?.local ? endpointKey(endpointsFor([n])?.[p]?.url) : n; });
  if (names.length > 1 && served[0] === served[1] && baseClientOf(names[0]) !== baseClientOf(names[1])) notes.push(`${names.join(" and ")} are on one server and take turns: where it holds one model at a time every turn loads the other, which the minutes leave out`);

  if (args.dryRun) {
    // What the preflight would refuse without asking anybody (the run itself says it when it starts).
    const cells = plan.rows.flatMap((r) => r.levels.flatMap((l) => clients.map((client) => ({ task: getTask(l.task), mode, client }))));
    if (!args.noPreflight) for (const u of checkTools(cells)) notes.push(`as it stands this would not start — ${describeTools(u)}`);
    log(args.json ? JSON.stringify({ ...plan, rows: plan.rows.map((r) => ({ ...r, readings: r.readings.map((x) => x && { reading: describeEstimate(x), marks: readingMarks(x), position: x.position ?? null, breaks: x.breaks ?? null, runId: x.runId, at: x.at }) })), notes }, null, 2) : `${describeFocus(plan, { notes })}\n\ndry run: nothing was started`);
    return 0;
  }
  // Under --json stdout is the run's alone.
  (args.json ? error : log)(`${describeFocus(plan, { notes })}\n`);
  const argv = [];
  for (let i = 0; i < rest.length; i++) if (Object.hasOwn(OWN, rest[i])) i += OWN[rest[i]]; else argv.push(rest[i]);
  process.env.BENCH_SUITE = "focus";
  const run = await start(["--task", Object.keys(plan.trialsOf).join(","), "--modes", mode, "--clients", names.join(","), ...argv], { trialsOf: plan.trialsOf });
  if (run && !args.json) {
    if (names.length > 1) log(`\n${describeFocusPairs(run, names)}`);
    else if (!args.noSave && run.rows.some((r) => !r.error)) log(`\nto pair another model with this run, on the same trials: node src/cli.js replay ${run.id} --clients <client>${limitFlags(run.config)}${modelParams.effort && !names[0].includes("@") ? `\n  (it is asked with --effort ${modelParams.effort} too; one that does not take that is set against this one with: suite focus --clients ${names[0]}@effort:${modelParams.effort} --against <client>)` : ""}`);
  }
  return process.exitCode ?? 0;
}
