// gauge.js — the level where a model breaks, found adaptively.
//
// A fixed matrix spends four trials on every level in every mode, most of them where the model is
// plainly at 0 % or 100 %. A gauge spends them where the answer is: per family a staircase over
// the family's ladder of levels — harder after two passes in a row, easier after a miss — which
// walks to the level the model starts failing at and stays around it. A dozen or two trials a
// family give one number that cannot saturate: the level where the model passes half the time,
// with a band. That is what a 27 B model at a minute a trial can afford, and what makes a
// checkpoint comparable with its parent: both meet the same instances at the levels they share
// (trial n at a level is minted from the run's instance seed, the level's task name and n).
//
// The pieces: `newStaircase` (the walk, pure), `fitThreshold` / `estimateOf` (the reading, pure,
// with a likelihood band), `runGauge` (the walk driven against a client through a `runOne` the
// caller supplies — the bench's runTrial, or a fake in a test), `describeGauge` (the table) and
// `gaugeCommand` (the cli line that walks a saved gauge again: a walk is not a matrix, so it is
// never filled or replayed as one). Nothing here knows about files, the registry or the network.

import { seedFor } from "./tasks/gen.js";
import { wilsonInterval, rowErrorKind } from "./runner.js";
import { MODEL_ERRORS } from "./failures.js";

export const GAUGE_DEFAULTS = { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 };

// A prompt the provider's filter flagged says nothing of the level: it is asked this many times in all,
// then the walk takes the level's next instance; and after so many instances in a row that were all
// flagged, the filter is what the walk is measuring, and it ends.
const FLAG_ASKS = 2, FLAG_INSTANCES = 3;

/**
 * A transformed staircase over `ladder` (levels, ascending difficulty). After `up` passes in a row
 * at a rung it moves one rung harder; after a miss, one rung easier. It ends after `maxReversals`
 * changes of direction, after `maxTrials` trials, or when it is pinned to an end of the ladder:
 * `edge` passes in a row on the top rung (the model clears the ladder) or `edge` misses on the
 * bottom rung with no pass there (it is under the ladder).
 *
 * next() → { level, rung, index, visit } for the trial to run now (visit: this is the n-th trial at
 * that level; index: the instance number it runs, the visit itself unless the family says otherwise
 * through `indexFor(visit)`), or null when the walk is over; record(correct) takes its outcome, and
 * skip() goes on to the level's next instance without one.
 *
 * `indexFor` exists for a family whose task reads the trial index: needle picks its question kind
 * from it, so visits numbered 1, 2, 3 would ask a different kind of question each time and the walk
 * would follow the kind, not the level. The family names the indexes that ask one kind.
 */
export function newStaircase({ ladder, start = null, up = GAUGE_DEFAULTS.up, maxTrials = GAUGE_DEFAULTS.maxTrials, maxReversals = GAUGE_DEFAULTS.maxReversals, edge = GAUGE_DEFAULTS.edge, indexFor = null } = {}) {
  if (!Array.isArray(ladder) || !ladder.length) throw new Error("a staircase needs a ladder of at least one level");
  const top = ladder.length - 1;
  const instance = (visit) => { const i = typeof indexFor === "function" ? indexFor(visit) : visit; return Number.isInteger(i) && i >= 1 ? i : visit; };
  // Start at the named level when it is on the ladder, else in the middle (the lower middle of an
  // even ladder: a first miss costs less than a first pass tells).
  let rung = start !== null && ladder.includes(start) ? ladder.indexOf(start) : Math.floor(top / 2);
  const trials = [];
  const reversals = [];
  const seen = new Map(); // level → trials run at it
  let streak = 0;         // passes in a row at the current rung
  let direction = 0;      // +1 after a move up, -1 after a move down
  let topPasses = 0;      // passes in a row on the top rung
  let bottomMisses = 0;   // misses on the bottom rung since the last pass there
  let stopped = null;

  const state = {
    ladder, trials, reversals,
    get done() { return stopped !== null; },
    get stopped() { return stopped; },
    next() {
      if (stopped) return null;
      const level = ladder[rung];
      const visit = (seen.get(level) ?? 0) + 1;
      return { level, rung, index: instance(visit), visit };
    },
    record(correct, { timedOut = false, malformed = false } = {}) {
      if (stopped) return;
      const level = ladder[rung];
      const visit = (seen.get(level) ?? 0) + 1;
      seen.set(level, visit);
      trials.push({ level, rung, index: instance(visit), correct: !!correct, ...(timedOut ? { timedOut } : {}), ...(malformed ? { malformed } : {}) });
      let move = 0;
      if (correct) {
        streak++;
        if (rung === 0) bottomMisses = 0;
        if (rung === top) topPasses++;
        if (streak >= up) { streak = 0; if (rung < top) move = 1; }
      } else {
        streak = 0;
        topPasses = 0;
        if (rung === 0) bottomMisses++;
        if (rung > 0) move = -1;
      }
      if (move) {
        if (direction && move !== direction) reversals.push(level);
        direction = move;
        rung += move;
      }
      if (reversals.length >= maxReversals) stopped = "reversals";
      else if (topPasses >= edge) stopped = "ceiling";
      else if (bottomMisses >= edge) stopped = "floor";
      else if (trials.length >= maxTrials) stopped = "trials";
    },
    skip() { const level = ladder[rung]; seen.set(level, (seen.get(level) ?? 0) + 1); },
    stop(why) { if (!stopped) stopped = why; },
  };
  return state;
}

// ---- the reading ---------------------------------------------------------------------------------

const logistic = (x, x0, k) => 1 / (1 + Math.exp(k * (x - x0)));
const SLOPES = [0.75, 1, 1.5, 2, 3, 4, 6];
const PULL = 0.02; // what a unit of slope costs a fit

// How well every crossing on the grid explains the points, each under the slope that does best
// there: [{ x0, k, ll }], x0 from one rung under the ladder to one over it. The curve falls with
// the rung (p = 1 / (1 + e^(k (x − x0)))); a weak pull on the slope settles ties.
function profile(points, rungs) {
  const top = rungs - 1;
  const out = [];
  for (let x0 = -1; x0 <= top + 1 + 1e-9; x0 += 0.05) {
    let best = null;
    for (const k of SLOPES) {
      let ll = -PULL * k; // of two fits that explain the data alike, the gentler slope
      for (const p of points) {
        const pr = Math.min(1 - 1e-9, Math.max(1e-9, logistic(p.rung, x0, k)));
        ll += Math.log(p.correct ? pr : 1 - pr);
      }
      if (!best || ll > best.ll + 1e-12) best = { x0: Math.round(x0 * 100) / 100, k, ll };
    }
    out.push(best);
  }
  return out;
}
// The best crossing of a profile inside [min, max] (the lowest of equals).
const bestOf = (prof, min = -Infinity, max = Infinity) => prof.reduce((best, p) => (p.x0 < min - 1e-9 || p.x0 > max + 1e-9 || (best && p.ll <= best.ll + 1e-12) ? best : p), null);

/**
 * The rung at which the pass rate crosses one half: a logistic curve falling with the rung, fitted
 * to pass/fail points by a grid search on the likelihood. A grid cannot diverge on separable data
 * (every trial under some rung passed and every one over it failed — the usual case at a dozen
 * trials), where Newton steps would. `points` are { rung, correct }; the result's x0 may lie
 * outside the ladder (under −0.5: never passed on it; over top + 0.5: never failed on it).
 */
export function fitThreshold(points, rungs) {
  if (!points.length) return null;
  return bestOf(profile(points, rungs));
}

// A fractional rung as a level: between two rungs the level is interpolated; past either end it is
// the end's level (the caller says "under" or "over").
function levelAt(ladder, x) {
  const top = ladder.length - 1;
  if (x <= 0) return ladder[0];
  if (x >= top) return ladder[top];
  const lo = Math.floor(x);
  return ladder[lo] + (ladder[lo + 1] - ladder[lo]) * (x - lo);
}

// A crossing is as plausible as the best one while its log-likelihood is within this of the best:
// half the 95 % point of chi-square with one degree of freedom, the usual likelihood interval.
const BAND_DROP = 1.92;

/**
 * What a finished (or cut) staircase says. `breaks` is the level where the pass rate crosses one
 * half (interpolated between rungs) and `band` the levels the walk leaves plausible for it: the
 * crossings whose best fit is within 1.92 log-likelihood units of the best one (the 95 % likelihood
 * interval — exact for a long walk, somewhat narrow for a dozen trials), open at an end
 * (`openLow` / `openHigh`) when the walk cannot bound it there. It is closed above as soon as the
 * walk has misses over its passes, which a resampled band was not: a clean walk has two misses,
 * and one resample in eight drew neither.
 *
 * `position` says where the crossing sits, and the tallies at the two ends of what the walk visited
 * decide it wherever either of them speaks — the reading must not contradict the numbers beside it:
 *   "over"   more passes than misses at the highest level visited, and that is the top rung: the
 *            model clears the ladder;
 *   "above"  the same at a highest level that is not the top (a walk cut short, or started low):
 *            a bound — it breaks above that level, and `breaks` is that level;
 *   "under"  more misses than passes at the lowest level visited, and that is the bottom rung;
 *   "below"  the same at a lowest level that is not the bottom: it breaks below that level;
 *   "on"     neither end says so: the crossing is among the levels visited and `breaks` is it.
 * The curve is fitted inside what the ends allow. Left to itself it placed the crossing past a top
 * rung the model failed every time (one early stumble flattens the slope that much), past a top
 * rung never visited, and under a ladder whose bottom rung was never tried. Only a walk whose two
 * ends both speak — it fails its lowest level and holds its highest, which no falling curve fits —
 * is read by the curve alone.
 *
 * `cleared` is the highest level with two passes and more passes than misses, `failed` the lowest
 * level with two misses and more misses than passes — the plain reading beside the fitted one.
 * `levels` are the tallies with their bands, `reach` the lowest and highest level visited.
 *
 * `steady` is the pass rate (in percent) that would explain a walk read as "on" about as well with
 * no break at all — within the same 1.92 units of the fitted curve — or null when none does. A walk
 * steps down after a single miss, so a model that slips one time in seven at every level is turned
 * back wherever its slips fall, and about a third of its walks read as breaking somewhere.
 */
export function estimateOf(trials, ladder) {
  const scored = trials.filter((t) => typeof t.correct === "boolean" && ladder.includes(t.level));
  const levels = ladder.map((level, rung) => {
    const at = scored.filter((t) => t.level === level);
    const correct = at.filter((t) => t.correct).length;
    return { level, rung, runs: at.length, correct, wilson: wilsonInterval(correct, at.length) };
  }).filter((l) => l.runs);
  if (!scored.length) return { trials: 0, levels, breaks: null, band: null, position: null, cleared: null, failed: null };

  const points = scored.map((t) => ({ rung: ladder.indexOf(t.level), correct: t.correct }));
  const top = ladder.length - 1;
  const lo = levels[0], hi = levels[levels.length - 1];
  const holds = hi.correct > hi.runs - hi.correct;  // more passes than misses at the highest level visited
  const fails = lo.runs - lo.correct > lo.correct;  // more misses than passes at the lowest
  const prof = profile(points, ladder.length);
  // Three of four at the top is not a break: the crossing lies past the last rung. Half and half
  // there is one, and so is none of two, whatever the rungs under it did to the slope.
  const fit = holds && fails ? bestOf(prof) : holds ? bestOf(prof, hi.rung + 0.05) : fails ? bestOf(prof, -Infinity, lo.rung - 0.05) : bestOf(prof, lo.rung, hi.rung);
  const position = fit.x0 > hi.rung + 1e-9 ? (hi.rung === top ? "over" : "above") : fit.x0 < lo.rung - 1e-9 ? (lo.rung === 0 ? "under" : "below") : "on";

  // The band: every crossing the walk does not make clearly less likely than the best one. The
  // reading is always inside it, also when an end's tally held the fit back or made it a bound.
  const peak = bestOf(prof).ll;
  const inside = prof.filter((p) => p.ll >= peak - BAND_DROP);
  const read = Math.min(hi.rung, Math.max(lo.rung, fit.x0)); // past the levels visited the crossing is a bound: the level it is past
  const lowX = Math.min(inside[0].x0, fit.x0, read), highX = Math.max(inside[inside.length - 1].x0, fit.x0, read);

  // One rate for every level, with no break in it, against the curve: a rate over one half only, since
  // under it the model is past its limit everywhere.
  const right = scored.filter((t) => t.correct).length, rate = right / scored.length;
  const flat = (right ? right * Math.log(rate) : 0) + (right < scored.length ? (scored.length - right) * Math.log(1 - rate) : 0);
  const steady = position === "on" && rate > 0.5 && fit.ll + PULL * fit.k - flat < BAND_DROP ? Math.round(100 * rate) : null;

  const cleared = [...levels].reverse().find((l) => l.correct >= 2 && l.correct > l.runs - l.correct)?.level ?? null;
  const failed = levels.find((l) => l.runs - l.correct >= 2 && l.runs - l.correct > l.correct)?.level ?? null;
  const round = (v) => Math.round(v * 10) / 10;
  return {
    trials: scored.length,
    levels,
    breaks: round(levelAt(ladder, read)),
    rung: fit.x0,
    slope: fit.k,
    band: { low: round(levelAt(ladder, lowX)), high: round(levelAt(ladder, highX)), openLow: lowX < -1e-9, openHigh: highX > top + 1e-9 },
    position,
    steady,
    cleared,
    failed,
    reach: { low: lo.level, high: hi.level },
  };
}

/**
 * What a row says of the clock, as a step keeps it: false for a trial that was answered, else
 * "writing" — the model had begun its reply and was not done — or "reading", nothing had come back
 * yet, and plain true where the row does not say (an arm's, or one saved before it was recorded).
 */
function clockOf(row) {
  if (rowErrorKind(row) !== "timeout") return false;
  if (!row.cutOff) return true;
  return typeof row.cutOff.ttftMs === "number" ? "writing" : "reading";
}

// What a step keeps of a trial that gave no answer, beside its miss: the clock's part, and whether the
// reply was a tool call the server could not read.
const missOf = (row) => ({ timedOut: clockOf(row), malformed: rowErrorKind(row) === "malformed" });

/**
 * A saved gauge read again with today's `estimateOf`: every family's reading is recomputed from
 * the walk it kept (`path`), as a summary is recomputed from rows — so a change in how a walk is
 * read reaches every saved gauge, and two surfaces never disagree about one.
 */
export function rereadGauge(gauge, rows = null) {
  if (!gauge?.byFamily) return gauge ?? null;
  const byFamily = {};
  // With `rows` (a re-score), each step takes the verdict its row carries now. The levels stay the
  // ones walked: a verdict that moved would have sent the next trial elsewhere, and that trial was
  // never run — the reading is of the trials there are.
  // The rows also say which misses were timeouts and which were unreadable tool calls, which a walk
  // saved before its steps did does not. And they say what the walk's `lost` trials were: a tool call
  // the server could not read was filed as an outage once, and run again. It is the model's failure,
  // so it is counted apart (`leftOut`) and never called the endpoint's.
  const verdict = new Map(), leftOut = new Map();
  for (const r of rows ?? []) {
    if (!r.gauge) continue;
    if (r.gauge.lost) { if (missOf(r).malformed) leftOut.set(r.gauge.family, (leftOut.get(r.gauge.family) ?? 0) + 1); }
    else if (r.gauge.counted !== false && !r.gauge.refused) verdict.set(`${r.gauge.family}|${r.gauge.step}`, { correct: !!r.correct, ...missOf(r) });
  }
  for (const [family, f] of Object.entries(gauge.byFamily)) {
    if (!Array.isArray(f.path) || !Array.isArray(f.ladder)) { byFamily[family] = f; continue; }
    const path = f.path.map((s, i) => {
      const now = verdict.get(`${family}|${i + 1}`);
      if (!now || (now.correct === s.correct && now.timedOut === (s.timedOut ?? false) && now.malformed === (s.malformed ?? false))) return s;
      const { timedOut: _timedOut, malformed: _malformed, ...step } = s;
      return { ...step, correct: now.correct, ...(now.timedOut ? { timedOut: now.timedOut } : {}), ...(now.malformed ? { malformed: true } : {}) };
    });
    const out = leftOut.get(family) ?? 0;
    byFamily[family] = { ...f, path, ...(out ? { lost: Math.max(0, (f.lost ?? 0) + (f.leftOut ?? 0) - out), leftOut: out } : {}), ...estimateOf(path, f.ladder) };
  }
  return { ...gauge, byFamily };
}

// ---- the walk, driven ------------------------------------------------------------------------------

const capText = (text, n) => { const t = String(text ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * Gauge one client over families. Each family is `{ family, ladder, taskFor(level) }` — taskFor
 * returns the task object for a level (the registry mints it) — with, where the family needs them,
 * `indexFor(visit)` (the trial index of the n-th visit of a level, see newStaircase) and `asks`
 * (what that index rule makes every trial ask, kept on the result and printed with it).
 * `runOne({ task, mode, client, index, seed, signal })` runs and scores one trial and resolves to
 * its row (the bench's runTrial does). What a row means to the walk:
 *   a pass or a miss        is counted, and so are, as misses, a timeout and a tool call the server
 *                           could not read ("malformed"): the model's own failures to deliver
 *                           (`MODEL_ERRORS` in failures.js);
 *   an outage               (a transport, bench or cancelled error) says nothing about the model:
 *                           the row is kept and tagged `gauge.lost`, the walk does not move and the
 *                           same trial is run again — three in a row end that family ("endpoint")
 *                           and mark the gauge partial;
 *   a flagged prompt        (errorKind "flagged": the provider's filter would not have this one) is
 *                           neither: the row is kept, tagged `gauge.flagged`, and the prompt asked
 *                           once more; flagged again, the walk goes on with the next instance of the
 *                           level. Three instances in a row that never got through end the walk
 *                           ("flagged", the last on the result's `refused`); it is not partial;
 *   a refusal               (errorKind "request": the prompt does not fit the context, the route
 *                           does not take a parameter) is no outage and no better on a second
 *                           asking: the walk ends there ("refused", with the level and the reply
 *                           on the result's `refused`), is not partial, and reads as far as it got.
 * Every row carries `gauge: { family, level, step, visit, counted }`. Families run up to `parallel`
 * at a time (a family named twice is walked once); a family's own trials are sequential, since
 * each decides the next. `deadline` (ms since the epoch) ends every walk between trials
 * ("budget": the minutes), and so does `cap`, the cost cap the walks share (`costCap` in prices.js),
 * once it allows no further trial and none is in flight that could end cheaper than feared ("cost").
 * Never throws for a trial's sake.
 *
 * Resolves to { rows, gauge: { mode, instanceSeed, settings, byFamily }, partial, capped }.
 */
export async function runGauge({ client, families, mode = "harness", instanceSeed, runOne, parallel = 1, maxTrials = GAUGE_DEFAULTS.maxTrials, maxReversals = GAUGE_DEFAULTS.maxReversals, up = GAUGE_DEFAULTS.up, edge = GAUGE_DEFAULTS.edge, start = {}, deadline = null, cap = null, signal = null, onEvent = null, now = () => Date.now() } = {}) {
  if (typeof runOne !== "function") throw new Error("runGauge needs runOne({ task, mode, client, index, seed })");
  const seed = Number.isInteger(Number(instanceSeed)) && instanceSeed !== null && instanceSeed !== undefined ? Number(instanceSeed) >>> 0 : Math.floor(Math.random() * 2 ** 31);
  // One walk a family: a second one would run the same trials again under the same keys.
  const wanted = families.filter((f, i) => families.findIndex((g) => g.family === f.family) === i);
  const rows = [];
  const byFamily = {};
  const inFlight = new Set(); // the trials running now, over every family
  let partial = false;

  const walk = async (fam) => {
    const stairs = newStaircase({ ladder: fam.ladder, start: start[fam.family] ?? fam.start ?? null, up, maxTrials, maxReversals, edge, indexFor: fam.indexFor ?? null });
    let infra = 0;
    let lost = 0;
    let refused = null;
    let flags = 0;          // flagged replies in a row, over the instances asked
    let flagged = 0;
    onEvent?.({ type: "family-start", family: fam.family, ladder: fam.ladder, mode, asks: fam.asks ?? null });
    while (!stairs.done) {
      if (signal?.aborted) { stairs.stop("cancelled"); break; }
      if (deadline !== null && now() >= deadline) { stairs.stop("budget"); break; }
      // Asked again from the top once another walk's trial has ended: the clock and the signal too.
      if (cap && !cap.may()) { if (inFlight.size) { await Promise.race(inFlight); continue; } stairs.stop("cost"); break; }
      const step = stairs.next();
      let task;
      try { task = fam.taskFor(step.level); } catch (err) { stairs.stop(`no task for level ${step.level}: ${err?.message ?? err}`); break; }
      if (!task?.[mode]) { stairs.stop(`${task?.name ?? fam.family} declares no ${mode} spec`); break; }
      onEvent?.({ type: "trial-start", family: fam.family, task: task.name, mode, client: client.name, level: step.level, index: step.index });
      cap?.begin(); // before anything is awaited: two walks waiting on one answer must not both take it
      const trial = (async () => runOne({ task, mode, client, index: step.index, seed: seedFor(seed, task.name, step.index), signal }))()
        .catch((err) => ({ task: task.name, mode, client: client.name, model: client.model ?? client.name, index: step.index, correct: false, reason: "", error: String(err?.message ?? err), errorKind: "bench" }))
        .then((r) => { inFlight.delete(trial); cap?.end(r); return r; });
      inFlight.add(trial);
      const row = await trial;
      row.gauge = { family: fam.family, level: step.level, step: stairs.trials.length + 1, visit: step.visit, counted: false };
      rows.push(row);
      const kind = rowErrorKind(row);
      // A judge's failure is the judge's (failures.js files it as infra): its timeout is not the model's miss.
      const judges = row.errorSource === "judge" || /^judge /.test(String(row.error ?? ""));
      if (kind === "request" && !judges) {
        // The route answered, and said no. Asking again gets the same answer, and every level over
        // this one would get it too when it is the size of the prompt that was refused.
        row.gauge.refused = true;
        refused = { level: step.level, task: task.name, error: capText(row.error, 240) };
        onEvent?.({ type: "trial", family: fam.family, level: step.level, result: row, counted: false, refused: true });
        stairs.stop("refused");
        break;
      }
      if (kind === "flagged") {
        row.gauge.flagged = true;
        flagged++;
        infra = 0; // the endpoint answered: the outages before it and after it are not in a row
        const done = ++flags >= FLAG_ASKS * FLAG_INSTANCES;
        onEvent?.({ type: "trial", family: fam.family, level: step.level, result: row, counted: false, flagged: done ? "ends" : flags % FLAG_ASKS ? "again" : "next" });
        if (done) { refused = { level: step.level, task: task.name, error: capText(row.error, 240) }; stairs.stop("flagged"); }
        else if (flags % FLAG_ASKS === 0) stairs.skip();
        continue;
      }
      if (kind && (!MODEL_ERRORS.includes(kind) || judges)) {
        // Not the model's doing: the walk does not move, and the same trial is tried again. The
        // row says so itself, so a reader of the rows can tell it from the attempt that counted.
        row.gauge.lost = true;
        lost++;
        onEvent?.({ type: "trial", family: fam.family, level: step.level, result: row, counted: false });
        if (++infra >= 3) { stairs.stop("endpoint"); partial = true; }
        continue;
      }
      infra = flags = 0;
      row.gauge.counted = true;
      stairs.record(!!row.correct, missOf(row));
      onEvent?.({ type: "trial", family: fam.family, level: step.level, result: row, counted: true });
    }
    if (stairs.stopped === "cancelled" || stairs.stopped === "budget") partial = partial || stairs.stopped === "cancelled";
    const estimate = estimateOf(stairs.trials, fam.ladder);
    byFamily[fam.family] = { family: fam.family, mode, ladder: fam.ladder, path: stairs.trials, reversals: stairs.reversals, stopped: stairs.stopped, lost, ...(flagged ? { flagged } : {}), ...(fam.asks ? { asks: fam.asks } : {}), ...(refused ? { refused } : {}), ...estimate };
    onEvent?.({ type: "family-done", family: fam.family, result: byFamily[fam.family] });
  };

  // A small pool: up to `parallel` families walking at once.
  const queue = [...wanted];
  const workers = Array.from({ length: Math.max(1, Math.min(Math.floor(parallel) || 1, queue.length || 1)) }, async () => {
    for (let fam = queue.shift(); fam; fam = queue.shift()) await walk(fam);
  });
  await Promise.all(workers);

  const ordered = Object.fromEntries(wanted.filter((f) => byFamily[f.family]).map((f) => [f.family, byFamily[f.family]]));
  return { rows, gauge: { client: client.name, mode, instanceSeed: seed, settings: { up, maxTrials, maxReversals, edge }, byFamily: ordered }, partial, capped: Object.values(ordered).some((f) => f.stopped === "cost") };
}

// ---- the table -------------------------------------------------------------------------------------

const BARS = "▁▂▃▄▅▆▇█";
/** The walk as a strip: one mark per trial, its height the rung, a "×" after a miss ("▃▃▄▄▅×▄▄▅×"). */
export function pathText(result) {
  const top = Math.max(1, result.ladder.length - 1);
  return result.path.map((t) => `${BARS[Math.round((t.rung / top) * (BARS.length - 1))]}${t.correct ? "" : "×"}`).join("");
}

const fmtLevel = (v) => (v === null || v === undefined ? "—" : Number.isInteger(v) ? String(v) : v.toFixed(1));

/**
 * Why a walk ended, when that is not one of its own rules (reversals, the trial budget, an edge of
 * the ladder): "budget" (its minutes), "cost cap reached", "cancelled", "endpoint", "refused at 32000: HTTP 400 …",
 * "flagged at 6 by the provider's filter, on 3 instances in a row", a missing spec.
 * Empty for a walk that ended on its own. Every surface that prints a reading prints this beside it.
 */
export function stopNote(r) {
  if (!r?.stopped || ["reversals", "trials", "ceiling", "floor"].includes(r.stopped)) return "";
  if (r.stopped === "cost") return "cost cap reached";
  if (r.stopped === "flagged") return `flagged${r.refused ? ` at ${fmtLevel(r.refused.level)}` : ""} by the provider's filter, on ${FLAG_INSTANCES} instances in a row`;
  return r.stopped === "refused" && r.refused ? `refused at ${fmtLevel(r.refused.level)}: ${capText(r.refused.error, 100)}` : String(r.stopped);
}

/** What a reading decided by timeouts is worth, and what to do about it: under the table, and on the page. */
export const CLOCK_ADVICE = "a timeout is a miss, but the reading it decided is of the serving speed too: walk again with a longer limit (--timeout <seconds>; BENCH_TIMEOUT_MS, or ARM_TIMEOUT_MS for a harness arm's trial, sets it for every run) to see where the model itself breaks";

/** The same for a reply that was under way: more time is not the first thing to try. */
export const WRITING_ADVICE = "a model still writing when the clock ran out had read its prompt and had not stopped: see what it was writing (show <run> --trial <n>) before giving it longer — one that goes round in circles does so at any limit";

/**
 * How many of a walk's misses were timeouts: "2 of 2 misses timed out", or empty. A timeout is a
 * miss — no answer came in the time given — but it is the clock's as much as the model's: a slow
 * endpoint reading a long prompt can run out of time before the first token, and the same model may
 * pass there under a longer limit. Where the rows say how far the reply had got, so does the note:
 * "before a first token" is that slow endpoint, "still writing" is a model that did not stop. Every
 * surface prints it beside the reading it helped decide.
 */
export function clockNote(r) {
  const misses = (r?.path ?? []).filter((t) => !t.correct);
  const late = misses.filter((t) => t.timedOut);
  if (!late.length) return "";
  const how = [["writing", "still writing"], ["reading", "before a first token"]].map(([was, words]) => {
    const n = late.filter((t) => t.timedOut === was).length;
    return n ? `${n === late.length ? "" : `${n} `}${words}` : "";
  }).filter(Boolean).join(" and ");
  return `${late.length} of ${misses.length} ${misses.length === 1 ? "miss" : "misses"} timed out${how ? `, ${how}` : ""}`;
}

/** The advice a walk's timeouts call for: for a slow reader, for a model that does not stop, for both, or none. */
export function clockAdvice(r) {
  const late = (r?.path ?? []).filter((t) => !t.correct && t.timedOut);
  return [late.some((t) => t.timedOut !== "writing") ? CLOCK_ADVICE : "", late.some((t) => t.timedOut === "writing") ? WRITING_ADVICE : ""].filter(Boolean);
}

/**
 * How many of a walk's misses were tool calls the server could not read: "2 of 3 misses were tool calls
 * the server could not read", or empty. The model's own failure, and so a miss, but of writing a call
 * and not of the task at that level — beside the reading for the reason a timeout is. And how many a
 * walk of the days before they were counted ran again instead (`leftOut` in `rereadGauge`): that
 * reading is without a miss it would have today, so it may be too high.
 */
export function callNote(r) {
  const misses = (r?.path ?? []).filter((t) => !t.correct), n = misses.filter((t) => t.malformed).length;
  const calls = (k) => (k === 1 ? "a tool call" : `${k} tool calls`);
  return [
    n ? `${n} of ${misses.length} ${misses.length === 1 ? "miss" : "misses"} ${n === 1 ? "was a tool call" : "were tool calls"} the server could not read` : "",
    r?.leftOut ? `${calls(r.leftOut)} the server could not read ${r.leftOut === 1 ? "was" : "were"} run again and not counted: a walk today counts ${r.leftOut === 1 ? "it as a miss" : "them as misses"}` : "",
  ].filter(Boolean).join("; ");
}

/** What to do about a break the walk cannot tell from a steady slip rate. */
export const STEADY_ADVICE = "one miss turns a walk back, so a model that slips now and then at every level can read as breaking at one: walk again with --trials 24 --reversals 8, or run two levels at a fixed count, before taking that level for its limit";

/** "or no break: a steady 75% right fits this walk too", when it does (`steady` in estimateOf); else empty. */
export function steadyNote(r) {
  return Number.isFinite(r?.steady) ? `or no break: a steady ${r.steady}% right fits this walk too` : "";
}

/** Everything that belongs beside a reading: why the walk was cut, its timeouts, its unreadable tool calls, a break it cannot show. */
export function notesBeside(r) {
  return [r?.trials ? stopNote(r) : "", clockNote(r), callNote(r), steadyNote(r)].filter(Boolean); // a family with no trial says why in its reading already
}

/**
 * One family's reading in words: "breaks at 7.5 (5–9)", "clears the ladder (≥ 12)", "under the
 * ladder (< 2)", or a bound from the levels the walk visited when the crossing lies past them:
 * "breaks above 5 (2/2 there; not walked higher)". At an end the tally there is part of the
 * reading whenever it is anything but two or more trials all one way, and so is a level whose
 * tally says the opposite ("under the ladder (< 2; 1/8 there; yet cleared 5)": a walk that is not
 * monotone has no reading its own numbers all agree with, so it shows the one that disagrees —
 * "breaks at 5.9 (4.5–>7; yet failed 4 and cleared 7)" when the curve sits between the two).
 */
export function describeEstimate(r) {
  if (!r.trials) return r.stopped ? `not gauged — ${stopNote(r) || r.stopped}` : "not gauged";
  const top = r.ladder[r.ladder.length - 1], bottom = r.ladder[0];
  const levels = r.levels ?? [];
  const there = (l) => `${l.correct}/${l.runs} there`;
  // "4/4 at the top" needs no saying; "3/4" and "1/1" say how firmly.
  const at = (level, clean) => { const l = levels.find((x) => x.level === level); return l && !(l.runs >= 2 && l.correct === clean(l)) ? `; ${there(l)}` : ""; };
  const yet = (word, level) => (level === null || level === undefined ? "" : `; yet ${word} ${fmtLevel(level)}`);
  if (r.position === "over") return `clears the ladder (≥ ${fmtLevel(top)}${at(top, (l) => l.runs)}${yet("failed", r.failed)})`;
  if (r.position === "under") return `under the ladder (< ${fmtLevel(bottom)}${at(bottom, () => 0)}${yet("cleared", r.cleared)})`;
  if (r.position === "above" && levels.length) { const l = levels[levels.length - 1]; return `breaks above ${fmtLevel(l.level)} (${there(l)}; not walked higher${yet("failed", r.failed)})`; }
  if (r.position === "below" && levels.length) { const l = levels[0]; return `breaks below ${fmtLevel(l.level)} (${there(l)}; not walked lower${yet("cleared", r.cleared)})`; }
  const lo = r.band.openLow ? `<${fmtLevel(bottom)}` : fmtLevel(r.band.low);
  const hi = r.band.openHigh ? `>${fmtLevel(top)}` : fmtLevel(r.band.high);
  // A level failed under a level cleared: the curve is a compromise between them, and says so.
  const mixed = r.failed !== null && r.failed !== undefined && r.cleared !== null && r.cleared !== undefined && r.failed < r.cleared;
  return `breaks at ${fmtLevel(r.breaks)} (${lo}–${hi}${mixed ? `; yet failed ${fmtLevel(r.failed)} and cleared ${fmtLevel(r.cleared)}` : ""})`;
}

/** The gauge as a text table: per family the reading, the plain cleared / failed levels, the trials and the walk. */
export function describeGauge(gauge) {
  const fams = Object.values(gauge.byFamily);
  const L = [`gauge  ${gauge.client} · ${gauge.mode} · instances #${gauge.instanceSeed} · up after ${gauge.settings.up} passes, down after a miss · ≤ ${gauge.settings.maxTrials} trials or ${gauge.settings.maxReversals} reversals a family`];
  // A family that asks one kind of question at every trial says which: the reading is about that question.
  for (const f of fams) if (f.asks) L.push(`       ${f.family} asks ${f.asks}`);
  if (!fams.length) { L.push("no family was gauged"); return L.join("\n"); }
  const w = Math.max(6, ...fams.map((f) => f.family.length));
  const wr = Math.max(7, ...fams.map((f) => describeEstimate(f).length));
  L.push(`${"family".padEnd(w)}  ${"ladder".padEnd(20)}  ${"reading".padEnd(wr)}  ${"cleared".padEnd(7)}  ${"failed".padEnd(6)}  trials  walk`);
  for (const f of fams) {
    const ladder = f.ladder.length > 6 ? `${f.ladder.slice(0, 3).join(" ")} … ${f.ladder.slice(-2).join(" ")}` : f.ladder.join(" ");
    const beside = notesBeside(f).join("; ");
    L.push(`${f.family.padEnd(w)}  ${ladder.padEnd(20)}  ${describeEstimate(f).padEnd(wr)}  ${fmtLevel(f.cleared).padEnd(7)}  ${fmtLevel(f.failed).padEnd(6)}  ${String(f.trials).padStart(6)}  ${pathText(f)}${f.lost ? `  (${f.lost} lost to the endpoint)` : ""}${f.flagged ? `  (${f.flagged} flagged by the provider's filter, not counted)` : ""}${beside ? `  [${beside}]` : ""}`);
  }
  L.push(...new Set(fams.flatMap(clockAdvice)));
  if (fams.some(steadyNote)) L.push(STEADY_ADVICE);
  return L.join("\n");
}

// ---- the line that walks it again --------------------------------------------------------------------

/**
 * The families of a saved gauge whose walk a second one could finish: cut by an outage or by hand
 * ("endpoint", "cancelled"), ended by the provider's filter ("flagged", which may let through tomorrow
 * what it flagged today), or never started. A walk that ended on its own rule or on a refusal
 * would end there again, and a budget of minutes or a cost cap is a planned stop: those are read as they stand.
 */
export function unfinishedFamilies(run) {
  const by = run?.gauge?.byFamily ?? {};
  return (run?.config?.gauge?.families ?? Object.keys(by)).filter((f) => !by[f] || ["endpoint", "cancelled", "flagged"].includes(by[f].stopped));
}

/**
 * The cli arguments that walk a saved gauge run again: its client, families, mode, instance seed
 * and settings, read from the run's config (`families` narrows it to some of them — the ones a
 * walk did not finish). A gauge is a walk, not a tasks × count rectangle: the trials it did not
 * run were never asked for, so it has no holes to fill and nothing to replay as a matrix; a
 * surface that is asked for either prints this line instead. Null for a run that is not a gauge,
 * and when `families` is given and empty (nothing is left to walk: without the flag the line
 * would walk every family).
 */
export function gaugeArgs(run, { families = null } = {}) {
  const c = run?.config ?? {};
  const g = c.gauge ?? null;
  const client = c.clients?.[0] ?? run?.gauge?.client ?? null;
  if (!g && !run?.gauge) return null;
  if (!client || (families && !families.length)) return null;
  const fams = [...new Set(families ?? g?.families ?? Object.keys(run?.gauge?.byFamily ?? {}))];
  const args = ["gauge", client];
  if (fams.length) args.push("--families", fams.join(","));
  args.push("--mode", c.modes?.[0] ?? run?.gauge?.mode ?? "harness");
  const seed = c.instanceSeed ?? run?.gauge?.instanceSeed;
  if (Number.isInteger(seed)) args.push("--instance-seed", String(seed));
  const s = { ...run?.gauge?.settings, ...g };
  if (Number.isInteger(s.maxTrials)) args.push("--trials", String(s.maxTrials));
  if (Number.isInteger(s.maxReversals) && s.maxReversals !== GAUGE_DEFAULTS.maxReversals) args.push("--reversals", String(s.maxReversals));
  const starts = Object.entries(g?.start ?? {}).filter(([f]) => fams.includes(f));
  if (starts.length) args.push("--start", starts.map(([f, l]) => `${f}=${l}`).join(","));
  // The limit it was given decided its timeouts, so its misses. (What it may cost or take is the
  // business of whoever walks it again, as with --budget: --max-cost is not in the line.)
  if (Number.isFinite(g?.timeoutSec)) args.push("--timeout", String(g.timeoutSec));
  // The model's knobs are part of what was walked: the same line without them gauges another setting.
  for (const [k, v] of Object.entries(c.modelParams ?? {})) {
    if (v === null || v === undefined) continue;
    if (k === "temperature" || k === "seed" || k === "effort") args.push(`--${k}`, String(v));
    else args.push("--model-param", `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  if (c.judge) args.push("--judge", String(c.judge));
  return args;
}

/** The same as one line to paste: `node src/cli.js gauge <client> --families … --mode … --instance-seed N --trials T`. Null for a run that is not a gauge. */
export function gaugeCommand(run, opts = {}) {
  const args = gaugeArgs(run, opts);
  // Quoted only where a shell would otherwise split or expand the word (a JSON model parameter).
  return args ? `node src/cli.js ${args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ")}` : null;
}

// ---- gauges side by side -------------------------------------------------------------------------------
//
// Several models walked up one ladder, or a checkpoint and its parent: which breaks higher, and by
// how much. `cli ladders`, `compare` of two gauge runs, the card's --against and the page all print
// what is worked out here, from the readings above and never from a reading of their own.

/**
 * Did this walk end by itself? On one of its own rules (reversals, the trial budget, an end of the
 * ladder), or on a refusal, which a second walk would meet again. One stopped by an outage, by hand,
 * by the provider's filter, by --budget's minutes or by its cost cap says how far it had got when
 * something else ended it, so it stands for a family only where no walk of it ended by itself. A walk with no counted trial reads as nothing.
 */
export const walkEnded = (r) => !!r?.trials && ["reversals", "trials", "ceiling", "floor", "refused"].includes(r.stopped);

/**
 * One reading a family out of many saved gauges, any order: the newest walk that ended by itself
 * (`walkEnded`), else the newest that counted a trial, else the newest there is. `gauges` are
 * `{ runId, createdAt, client, gauge, rows?, params?, limit? }` (`params` the model's knobs of that run,
 * `limit` its time limit in words where it was not the default, `limitMs` the one it recorded, if it did);
 * `client` and `mode` narrow them. → { family: the reading, with runId, at, instanceSeed, params, limit, limitMs }.
 */
export function newestReadings(gauges, { client = null, mode = null } = {}) {
  const rank = (r) => (walkEnded(r) ? 2 : r.trials ? 1 : 0);
  const out = {};
  for (const g of [...gauges].sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))) {
    if (client && (g.client ?? g.gauge?.client ?? client) !== client) continue;
    if (mode && (g.gauge?.mode ?? mode) !== mode) continue;
    for (const [family, r] of Object.entries(rereadGauge(g.gauge, g.rows ?? null)?.byFamily ?? {})) {
      if (out[family] && rank(r) < rank(out[family])) continue;
      out[family] = { ...r, runId: g.runId ?? null, at: g.createdAt ?? null, instanceSeed: g.gauge.instanceSeed ?? null, params: g.params ?? {}, limit: g.limit ?? null, limitMs: g.limitMs ?? null };
    }
  }
  return out;
}

// A level short enough for a column: sizes in thousands (57600 → "57.6k"), the rest as they are.
const shortNumber = (v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : String(v));

/**
 * A reading short enough for a column: "clears >= 12", "breaks 8.5 (7.4-10.8)", "above 8", "below
 * 4", "under 2" (the bottom of the ladder), "-" where there is none. A band the walk could not
 * bound keeps the ladder's end with the sign that says so: "(7.8-12+)", "(<2-5)".
 */
export function shortReading(r) {
  if (!r?.trials || !r.ladder?.length || !r.position) return "-";
  const top = r.ladder[r.ladder.length - 1], bottom = r.ladder[0];
  if (r.position === "over") return `clears >= ${shortNumber(top)}`;
  if (r.position === "under") return `under ${shortNumber(bottom)}`;
  if (r.position !== "on") return `${r.position} ${shortNumber(r.breaks)}`;
  return `breaks ${shortNumber(r.breaks)} (${r.band.openLow ? `<${shortNumber(bottom)}` : shortNumber(r.band.low)}-${r.band.openHigh ? `${shortNumber(top)}+` : shortNumber(r.band.high)})`;
}

// What stands beside a reading (`notesBeside`), as one letter each, and what the letters mean.
const MARKS = {
  c: "cut: an outage, a stop by hand, a budget, a cost cap, the provider's filter or the like ended the walk before its own rules did, so it says how far it got",
  r: "the route refused a request, and would again: the walk says how far it got",
  t: "a miss there was a timeout: the reading is of the time allowed too, not of the model alone",
  m: "a tool call there could not be read by the server: the reading is of the model's way of writing one too, not of the task alone (an older walk left it out)",
  s: "or no break at all: a steady rate of slips fits the walk as well",
};
const OPEN_MARK = "a band with + or < is not bounded on that side: the break may lie past that end of the ladder";
export function readingMarks(r) {
  // Whatever `stopNote` names but a refusal is a cut, not a list of them: `walkEnded` ranks such a
  // walk under every finished one, and a reading ranked as cut must not stand unmarked.
  const refused = r?.stopped === "refused";
  return [stopNote(r) && !refused ? "c" : "", refused ? "r" : "", clockNote(r) ? "t" : "", callNote(r) ? "m" : "", steadyNote(r) ? "s" : ""].join("");
}

/**
 * Two readings of one family: where `b` breaks against `a`.
 *   "higher" / "lower"  the bands do not meet; `by` is the distance between the two readings, and
 *                       `atLeast` says it is a bound (a side that clears the ladder, or breaks
 *                       above or below what its walk visited, is a bound itself);
 *   "undecided"         the bands meet, which is neither better nor equal. A side the walk could not
 *                       bound reaches as far as it likes that way, so "clears" against "above 8" is
 *                       undecided, and so is a break low on the ladder whose band is open above;
 *   "same"              both clear a ladder with the same top, or both are under the same bottom:
 *                       this ladder does not tell them apart;
 *   "missing"           one side has no reading; `missing` says which ("a", "b" or "both").
 * A break that a steady rate of slips explains as well (`steady`) may be no break, so its side is
 * open above: nothing is called better than a reading that is not sure there is a limit.
 * `why` is the reason in words for a verdict that is no distance. `sameInstances`: the two
 * were gauged on one instance seed, so their trials pair at the levels both visited; false: the
 * readings compare, the trials do not; null where a side does not say.
 */
export function compareReadings(a, b) {
  const seeds = [a?.instanceSeed, b?.instanceSeed];
  const sameInstances = seeds.every(Number.isInteger) ? seeds[0] === seeds[1] : null;
  const has = [a, b].map((r) => shortReading(r) !== "-");
  if (!has[0] || !has[1]) return { verdict: "missing", missing: has[0] ? "b" : has[1] ? "a" : "both", sameInstances };
  const top = [a, b].map((r) => r.ladder[r.ladder.length - 1]), bottom = [a, b].map((r) => r.ladder[0]);
  const both = (position) => a.position === position && b.position === position;
  if (both("over") && top[0] === top[1]) return { verdict: "same", why: "both clear the ladder", sameInstances };
  if (both("under") && bottom[0] === bottom[1]) return { verdict: "same", why: "both are under the ladder", sameInstances };
  const over = (r) => r.position === "over" || r.position === "above", under = (r) => r.position === "under" || r.position === "below";
  const low = (r) => (under(r) || r.band.openLow ? -Infinity : r.band.low), high = (r) => (over(r) || r.band.openHigh ? Infinity : r.band.high);
  const verdict = low(b) > high(a) ? "higher" : low(a) > high(b) ? "lower" : "undecided";
  if (verdict === "undecided") return { verdict, why: both("over") ? `their ladders end at ${shortNumber(top[0])} and ${shortNumber(top[1])}` : "the bands meet", sameInstances };
  const [less, more] = verdict === "higher" ? [a, b] : [b, a];
  if (steadyNote(less)) return { verdict: "undecided", why: `the lower one may be no break: a steady ${less.steady}% right fits it`, sameInstances };
  return { verdict, by: Math.round(10 * (more.breaks - less.breaks)) / 10, atLeast: over(more) || under(less), sameInstances };
}

/** A verdict of `compareReadings` in words; `a` and `b` are the sides as the surface names them. */
export function describeVerdict(v, { a = "A", b = "B" } = {}) {
  if (v.verdict === "missing") return v.missing === "both" ? "neither gauged" : `${v.missing === "a" ? b : a} only`;
  if (v.verdict === "same" || v.verdict === "undecided") return `${v.verdict === "same" ? "no difference" : "undecided"}: ${v.why}`;
  return `${v.verdict} by ${shortNumber(v.by)}${v.atLeast ? " or more" : ""}`;
}

/**
 * Readings side by side. `columns` are `{ name, readings: { family: reading } }` (as
 * `newestReadings` gives them); the first is the one the others are set against. `families` picks
 * the rows and their order (default: every family a column has, by name).
 * → { columns: [name], rows: [{ family, cells: [{ text, marks, reading }], against: [null, verdict…] }] }.
 */
export function ladderTable(columns, { families = null } = {}) {
  const names = families ?? [...new Set(columns.flatMap((c) => Object.keys(c.readings)))].sort();
  return {
    columns: columns.map((c) => c.name),
    rows: names.map((family) => {
      const cells = columns.map((c) => { const reading = c.readings[family] ?? null; return { text: shortReading(reading), marks: readingMarks(reading), reading }; });
      return { family, cells, against: cells.map((c, i) => (i ? compareReadings(cells[0].reading, c.reading) : null)) };
    }),
  };
}

/** What a reader of a table needs under it: its marks, the knobs and the time limit a column was gauged with, and which families met other instances. */
export function ladderNotes(table) {
  const cells = table.rows.flatMap((r) => r.cells);
  const L = Object.entries(MARKS).filter(([m]) => cells.some((c) => c.marks.includes(m))).map(([m, words]) => `[${m}] ${words}`);
  if (cells.some((c) => /\(<|\+\)$/.test(c.text))) L.push(OPEN_MARK);
  const grouped = (pairs) => { const m = new Map(); for (const [k, family] of pairs) m.set(k, [...(m.get(k) ?? []), family]); return [...m]; };
  table.columns.forEach((name, i) => {
    // The model's knobs are part of what was walked: a column gauged with some is another setting.
    const knobs = (r) => Object.entries(r.cells[i].reading?.params ?? {}).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
    for (const [set, families] of grouped(table.rows.map((r) => [knobs(r), r.family]).filter(([k]) => k))) L.push(`${name} was gauged with ${set}: ${families.join(", ")}`);
    // So is the time it was given: what one side was allowed fifteen minutes for, the other had to answer in five.
    for (const [limit, families] of grouped(table.rows.map((r) => [r.cells[i].reading?.limit, r.family]).filter(([k]) => k))) L.push(`${name} was gauged under a time limit of ${limit}: ${families.join(", ")}`);
    const apart = table.rows.filter((r) => r.against[i]?.sameInstances === false && r.against[i].verdict !== "missing").map((r) => [`#${r.cells[0].reading.instanceSeed} and #${r.cells[i].reading.instanceSeed}`, r.family]);
    for (const [seeds, families] of grouped(apart)) L.push(`${table.columns[0]} and ${name} met different instances (${seeds}) in ${families.join(", ")}: the readings compare, no trial pairs`);
  });
  return L;
}

// One column against the first, by verdict: the two that name a difference always, the rest where there are any.
function againstLines(table, i) {
  const [a, b] = [table.columns[0], table.columns[i]];
  const of = (verdict) => table.rows.map((r) => ({ family: r.family, v: r.against[i] })).filter((x) => x.v.verdict === verdict);
  const by = (verdict) => of(verdict).map((x) => `${x.family} ${describeVerdict(x.v).replace(/^\w+ /, "")}`).join(", ") || "none";
  const L = [`${b} against ${a}`, `  breaks higher  ${by("higher")}`, `  breaks lower   ${by("lower")}`];
  for (const [verdict, label] of [["undecided", "undecided    "], ["same", "no difference"]]) {
    const all = of(verdict);
    for (const why of new Set(all.map((x) => x.v.why))) L.push(`  ${label}  ${all.filter((x) => x.v.why === why).map((x) => x.family).join(", ")} — ${why}`);
  }
  const missing = of("missing");
  for (const side of ["a", "b"]) { const only = missing.filter((x) => x.v.missing === side); if (only.length) L.push(`  not compared   ${only.map((x) => x.family).join(", ")} — ${side === "a" ? a : b} has no reading`); }
  return L;
}

/**
 * The table as text: a row a family, a column a model, the notes that belong to it, and what the
 * comparison comes to — a block per further column against the first, or (`beside`, for two columns)
 * the verdict at the end of each row and one line that counts them.
 */
export function describeLadders(table, { beside = false } = {}) {
  if (!table.rows.length) return "no family was gauged";
  const [a, b] = table.columns;
  const text = (c) => `${c.text}${c.marks ? ` [${c.marks}]` : ""}`;
  const lines = [["family", ...table.columns, ...(beside ? [`${b} against ${a}`] : [])], ...table.rows.map((r) => [r.family, ...r.cells.map(text), ...(beside ? [describeVerdict(r.against[1], { a, b })] : [])])];
  const widths = lines[0].map((_, i) => Math.max(...lines.map((l) => l[i].length)));
  const L = lines.map((l) => l.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
  const notes = ladderNotes(table);
  if (notes.length) L.push("", ...notes);
  if (beside) { const n = (verdict) => table.rows.filter((r) => r.against[1].verdict === verdict).length; L.push("", `${b} breaks higher than ${a} on ${n("higher")}, lower on ${n("lower")}, undecided on ${n("undecided")} (neither is called better), no difference on ${n("same")}${n("missing") ? `, not compared on ${n("missing")}` : ""}`); }
  else for (let i = 1; i < table.columns.length; i++) L.push("", ...againstLines(table, i));
  return L.join("\n");
}
