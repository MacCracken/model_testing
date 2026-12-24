import { test } from "node:test";
import assert from "node:assert/strict";
import { newStaircase, fitThreshold, estimateOf, runGauge, describeGauge, describeEstimate, pathText, rereadGauge, stopNote, clockNote, clockAdvice, CLOCK_ADVICE, WRITING_ADVICE, steadyNote, notesBeside, gaugeArgs, gaugeCommand, unfinishedFamilies } from "../src/gauge.js";
import { seedFor } from "../src/tasks/gen.js";
import { trialKey } from "../src/runner.js";

// A model that passes every level under `limit` and fails the rest.
const walkWith = (stairs, passes) => { for (let s = stairs.next(); s; s = stairs.next()) stairs.record(passes(s.level, s)); return stairs; };

test("the staircase climbs after two passes, steps down after a miss, and settles around the break", () => {
  const s = walkWith(newStaircase({ ladder: [2, 3, 4, 5, 6, 8, 10, 12] }), (level) => level <= 5);
  assert.equal(s.trials[0].level, 5);                       // the lower middle of an eight-rung ladder
  assert.deepEqual(s.trials.slice(0, 4).map((t) => [t.level, t.correct]), [[5, true], [5, true], [6, false], [5, true]]);
  assert.equal(s.stopped, "reversals");
  assert.equal(s.reversals.length, 4);
  assert.ok(s.trials.every((t) => t.level === 5 || t.level === 6), "it never leaves the two rungs around the break");
  // The index is the n-th trial at that level: the instance number two checkpoints share.
  assert.deepEqual(s.trials.filter((t) => t.level === 6).map((t) => t.index), [1, 2, 3].slice(0, s.trials.filter((t) => t.level === 6).length));
});

test("the staircase ends at an edge it is pinned to, and at its trial budget", () => {
  const all = walkWith(newStaircase({ ladder: [1, 2, 3], maxTrials: 40 }), () => true);
  assert.equal(all.stopped, "ceiling");
  assert.equal(all.trials.at(-1).level, 3);
  assert.equal(all.trials.filter((t) => t.level === 3).length, 4);
  const none = walkWith(newStaircase({ ladder: [1, 2, 3], maxTrials: 40 }), () => false);
  assert.equal(none.stopped, "floor");
  assert.equal(none.trials.filter((t) => t.level === 1).length, 4);
  // A coin that alternates never reverses twice the same way within eight trials: the budget ends it.
  let i = 0;
  const cut = walkWith(newStaircase({ ladder: [1, 2, 3, 4, 5, 6, 7, 8, 9], maxTrials: 8, maxReversals: 99 }), () => i++ % 3 !== 2);
  assert.equal(cut.stopped, "trials");
  assert.equal(cut.trials.length, 8);
  assert.equal(cut.next(), null);
  // A start level that is on the ladder is honoured; one that is not falls back to the middle.
  assert.equal(newStaircase({ ladder: [2, 4, 6, 8], start: 8 }).next().level, 8);
  assert.equal(newStaircase({ ladder: [2, 4, 6, 8], start: 5 }).next().level, 4);
  assert.throws(() => newStaircase({ ladder: [] }), /ladder/);
});

test("fitThreshold places the half-way rung between the last pass and the first miss, and survives separable data", () => {
  const pts = (pairs) => pairs.flatMap(([rung, pass, fail]) => [...Array(pass).fill({ rung, correct: true }), ...Array(fail).fill({ rung, correct: false })]);
  const clean = fitThreshold(pts([[0, 2, 0], [1, 2, 0], [2, 2, 0], [3, 0, 2], [4, 0, 2]]), 5);
  assert.ok(clean.x0 > 2 && clean.x0 < 3, `x0 ${clean.x0}`);
  const noisy = fitThreshold(pts([[0, 4, 0], [1, 3, 1], [2, 2, 2], [3, 1, 3], [4, 0, 4]]), 5);
  assert.ok(Math.abs(noisy.x0 - 2) <= 0.3, `x0 ${noisy.x0}`);
  assert.ok(fitThreshold(pts([[2, 4, 0], [3, 4, 0]]), 4).x0 > 3.5, "all passes: the crossing is past the top");
  assert.ok(fitThreshold(pts([[0, 0, 4]]), 4).x0 < -0.5, "all misses: under the bottom");
  assert.equal(fitThreshold([], 4), null);
});

test("estimateOf: the break as a level with a band, the plain cleared and failed levels, and the open ends", () => {
  const ladder = [2, 3, 4, 5, 6, 8, 10, 12];
  const s = walkWith(newStaircase({ ladder }), (level) => level <= 5);
  const e = estimateOf(s.trials, ladder);
  assert.equal(e.position, "on");
  assert.ok(e.breaks > 5 && e.breaks < 6, `breaks ${e.breaks}`);
  assert.ok(e.band.low <= e.breaks && e.breaks <= e.band.high);
  assert.equal(e.cleared, 5);
  assert.equal(e.failed, 6);
  assert.deepEqual(e.levels.map((l) => l.level), [5, 6]);
  assert.deepEqual(estimateOf(s.trials, ladder), e, "nothing in the reading is drawn: the same walk reads the same");

  const over = estimateOf(walkWith(newStaircase({ ladder }), () => true).trials, ladder);
  assert.equal(over.position, "over");
  assert.equal(over.cleared, 12);
  assert.equal(over.failed, null);
  assert.equal(describeEstimate({ ...over, ladder, stopped: "ceiling" }), "clears the ladder (≥ 12)");
  const under = estimateOf(walkWith(newStaircase({ ladder }), () => false).trials, ladder);
  assert.equal(under.position, "under");
  assert.equal(describeEstimate({ ...under, ladder, stopped: "floor" }), "under the ladder (< 2)");
  // Three of four at the top is not a break: the crossing lies past the last rung, and the reading says how firmly.
  const firm = [2, 3, 4].flatMap((level) => [{ level, correct: true }, { level, correct: true }]).concat([{ level: 4, correct: true }, { level: 4, correct: false }]);
  const held = estimateOf(firm, [2, 3, 4]);
  assert.equal(held.position, "over");
  assert.equal(describeEstimate({ ...held, ladder: [2, 3, 4], stopped: "trials" }), "clears the ladder (≥ 4; 3/4 there)");
  // Half and half at the top is a break, and it is on the ladder: the top rung's own tally does not say "clears".
  const even = estimateOf([{ level: 3, correct: true }, { level: 3, correct: true }, { level: 4, correct: true }, { level: 4, correct: false }, { level: 4, correct: true }, { level: 4, correct: false }], [2, 3, 4]);
  assert.equal(even.position, "on");
  assert.equal(even.breaks, 4);
  // Between two rungs a level apart by more than one, the level is interpolated.
  const wide = estimateOf(walkWith(newStaircase({ ladder }), (level) => level <= 8).trials, ladder);
  assert.ok(wide.breaks > 8 && wide.breaks < 10, `breaks ${wide.breaks}`);
  assert.equal(estimateOf([], ladder).breaks, null);
});

const fam = (family, ladder, extra = {}) => ({ family, ladder, taskFor: (level) => ({ name: `${family}${level}`, harness: {}, noHarness: {} }), ...extra });
const client = { name: "fake:model", model: "model" };

test("runGauge walks every family, mints each trial from the run seed, the level's task and the n-th visit, and reads the break", async () => {
  const seen = [];
  const runOne = async ({ task, mode, index, seed }) => {
    seen.push({ task: task.name, index, seed });
    const level = Number(task.name.replace(/\D+/, ""));
    return { task: task.name, mode, client: client.name, index, correct: task.name.startsWith("alpha") ? level <= 4 : true, reason: "" };
  };
  const { rows, gauge, partial } = await runGauge({ client, families: [fam("alpha", [2, 3, 4, 5, 6]), fam("beta", [1, 2])], instanceSeed: 11, runOne, parallel: 2 });
  assert.equal(partial, false);
  assert.equal(gauge.instanceSeed, 11);
  assert.deepEqual(Object.keys(gauge.byFamily), ["alpha", "beta"]);
  const a = gauge.byFamily.alpha;
  assert.equal(a.stopped, "reversals");
  assert.equal(a.cleared, 4);
  assert.equal(a.failed, 5);
  assert.ok(a.breaks > 4 && a.breaks < 5);
  assert.equal(gauge.byFamily.beta.position, "over");
  assert.equal(gauge.byFamily.beta.stopped, "ceiling");
  // Every trial's seed is the run seed, the task name and the visit number — nothing about the walk.
  for (const s of seen) assert.equal(s.seed, seedFor(11, s.task, s.index));
  assert.equal(rows.length, seen.length);
  assert.ok(rows.every((r) => r.gauge && typeof r.gauge.level === "number" && r.gauge.family));
  // Two models that disagree still meet the same instances at the levels they share.
  const other = [];
  await runGauge({ client, families: [fam("alpha", [2, 3, 4, 5, 6])], instanceSeed: 11, runOne: async ({ task, mode, index, seed }) => { other.push({ task: task.name, index, seed }); return { task: task.name, mode, index, correct: Number(task.name.slice(5)) <= 3 }; } });
  const key = (s) => `${s.task}#${s.index}`;
  const mine = new Map(seen.filter((s) => s.task.startsWith("alpha")).map((s) => [key(s), s.seed]));
  const shared = other.filter((s) => mine.has(key(s)));
  assert.ok(shared.length >= 2);
  for (const s of shared) assert.equal(s.seed, mine.get(key(s)));
  const text = describeGauge(gauge);
  assert.match(text, /alpha .*breaks at 4\.\d/);
  assert.match(text, /beta .*clears the ladder \(≥ 2\)/);
  assert.match(pathText(a), /×/);
});

test("runGauge: an outage is not a miss — the trial is run again, and three in a row end the family as partial; a timeout is a miss", async () => {
  let n = 0;
  const flaky = async ({ task, mode, index }) => (++n === 2
    ? { task: task.name, mode, index, correct: false, error: "fetch failed", errorKind: "transport" }
    : { task: task.name, mode, index, correct: true });
  const ok = await runGauge({ client, families: [fam("alpha", [1, 2])], instanceSeed: 1, runOne: flaky });
  assert.equal(ok.partial, false);
  assert.equal(ok.gauge.byFamily.alpha.lost, 1);
  assert.equal(ok.rows.length, ok.gauge.byFamily.alpha.trials + 1, "the lost row is kept, not counted");
  assert.equal(ok.gauge.byFamily.alpha.position, "over");

  const down = await runGauge({ client, families: [fam("alpha", [1, 2, 3])], instanceSeed: 1, runOne: async ({ task, mode, index }) => ({ task: task.name, mode, index, correct: false, error: "fetch failed", errorKind: "transport" }) });
  assert.equal(down.partial, true);
  assert.equal(down.gauge.byFamily.alpha.stopped, "endpoint");
  assert.equal(down.gauge.byFamily.alpha.trials, 0);
  assert.equal(down.rows.length, 3);
  assert.match(describeGauge(down.gauge), /not gauged — endpoint/);

  const slow = await runGauge({ client, families: [fam("alpha", [1, 2, 3])], instanceSeed: 1, runOne: async ({ task, mode, index }) => ({ task: task.name, mode, index, correct: false, error: "request timed out", errorKind: "timeout" }) });
  assert.equal(slow.partial, false);
  assert.equal(slow.gauge.byFamily.alpha.stopped, "floor");
  assert.equal(slow.gauge.byFamily.alpha.position, "under");

  // A judge that timed out is the judge's failure, not the model's miss (failures.js files it as infra): the trial is run again.
  let judged = 0;
  const judge = await runGauge({ client, families: [fam("alpha", [1, 2])], instanceSeed: 1, runOne: async ({ task, mode, index }) => (++judged === 1
    ? { task: task.name, mode, index, correct: false, error: "judge openai:j: openai:j: request timed out after 120 s", errorKind: "timeout", errorSource: "judge" }
    : { task: task.name, mode, index, correct: true }) });
  assert.equal(judge.gauge.byFamily.alpha.lost, 1, "the judge's timeout is a lost trial");
  assert.equal(judge.gauge.byFamily.alpha.position, "over", "and no miss in the walk");
  assert.equal(judge.rows[0].gauge.lost, true);

  // A thrown runOne is a bench error row, not a crash; a missing spec ends the family with the reason.
  const thrown = await runGauge({ client, families: [fam("alpha", [1])], instanceSeed: 1, runOne: async () => { throw new Error("boom"); } });
  assert.equal(thrown.gauge.byFamily.alpha.stopped, "endpoint");
  assert.equal(thrown.rows[0].errorKind, "bench");
  const noSpec = await runGauge({ client, mode: "toolOnly", families: [fam("alpha", [1])], instanceSeed: 1, runOne: async () => ({ correct: true }) });
  assert.match(noSpec.gauge.byFamily.alpha.stopped, /declares no toolOnly spec/);
});

test("rereadGauge recomputes every family's reading from the walk it kept, whatever the saved reading said", async () => {
  const { rereadGauge } = await import("../src/gauge.js");
  const { gauge } = await runGauge({ client, families: [fam("alpha", [2, 3, 4, 5, 6])], instanceSeed: 11, runOne: async ({ task, mode, index }) => ({ task: task.name, mode, index, correct: Number(task.name.slice(5)) <= 4 }) });
  const stale = { ...gauge, byFamily: { alpha: { ...gauge.byFamily.alpha, position: "over", breaks: 99, cleared: 6 } } };
  const again = rereadGauge(stale);
  assert.deepEqual(again.byFamily.alpha, gauge.byFamily.alpha, "the same walk reads the same, band included");
  assert.equal(rereadGauge(null), null);
  assert.deepEqual(rereadGauge({ mode: "harness" }), { mode: "harness" });
});

test("runGauge stops between trials at its deadline and on a cancelled signal", async () => {
  let t = 0;
  const timed = await runGauge({ client, families: [fam("alpha", [1, 2, 3, 4, 5])], instanceSeed: 1, now: () => t, deadline: 3, runOne: async ({ task, mode, index }) => { t++; return { task: task.name, mode, index, correct: true }; } });
  assert.equal(timed.gauge.byFamily.alpha.stopped, "budget");
  assert.equal(timed.gauge.byFamily.alpha.trials, 3);
  assert.equal(timed.partial, false, "a budget is a planned stop: what ran is read");
  const ac = new AbortController();
  const cut = await runGauge({ client, families: [fam("alpha", [1, 2, 3, 4, 5])], instanceSeed: 1, signal: ac.signal, runOne: async ({ task, mode, index }) => { ac.abort(); return { task: task.name, mode, index, correct: true }; } });
  assert.equal(cut.gauge.byFamily.alpha.stopped, "cancelled");
  assert.equal(cut.partial, true);
});

// ---- the reading against its own tallies ---------------------------------------------------------

const L8 = [2, 3, 4, 5, 6, 8, 10, 12];
const walked = (s) => s.trials.map((t) => `${t.level}${t.correct ? "+" : "-"}`).join(" ");
const reading = (trials, ladder, extra = {}) => { const e = estimateOf(trials, ladder); return { e, text: describeEstimate({ ...e, ladder, ...extra }) }; };
const tallyOf = (e, level) => { const l = e.levels.find((x) => x.level === level); return l ? `${l.correct}/${l.runs}` : null; };

test("a top rung failed every time is never \"clears the ladder\": one early stumble no longer pushes the crossing past it", () => {
  // Everything up to 10 passes but the second trial at 5; 12 fails both times.
  const seen = {};
  const s = walkWith(newStaircase({ ladder: L8 }), (level) => { seen[level] = (seen[level] ?? 0) + 1; return level !== 12 && !(level === 5 && seen[5] === 2); });
  assert.equal(walked(s), "5+ 5- 4+ 4+ 5+ 5+ 6+ 6+ 8+ 8+ 10+ 10+ 12- 10+ 10+ 12-");
  const { e, text } = reading(s.trials, L8);
  assert.equal(tallyOf(e, 12), "0/2");
  assert.equal(e.position, "on", "the top rung's own trials say it breaks there");
  assert.deepEqual([e.cleared, e.failed], [10, 12]);
  assert.ok(e.breaks > 10 && e.breaks <= 12, `breaks ${e.breaks} lies between the level cleared and the level failed`);
  assert.doesNotMatch(text, /clears the ladder/);
  assert.match(text, /^breaks at 1[012]/);
  // Half and half at the top of a two-rung ladder, after a stumble on the bottom one.
  const two = [true, false, false, true, true, false, true, true, true, true, false, true, true];
  const t = newStaircase({ ladder: [1, 2], start: 1 });
  for (const o of two) t.record(o);
  assert.equal(walked(t), "1+ 1- 1- 1+ 1+ 2- 1+ 1+ 2+ 2+ 2- 1+ 1+");
  const half = reading(t.trials, [1, 2]);
  assert.equal(tallyOf(half.e, 2), "2/4");
  assert.equal(half.e.position, "on");
  assert.doesNotMatch(half.text, /clears the ladder/);
});

test("a walk that never reached an end of the ladder reads as a bound from the levels it visited, not as over or under", () => {
  // --trials 2: two passes at the middle rung, and nothing else.
  const two = reading(walkWith(newStaircase({ ladder: L8, maxTrials: 2 }), () => true).trials, L8);
  assert.equal(two.e.position, "above");
  assert.equal(two.e.breaks, 5, "the bound is the highest level visited");
  assert.deepEqual(two.e.reach, { low: 5, high: 5 });
  assert.equal(two.text, "breaks above 5 (2/2 there; not walked higher)");
  // Started at the bottom, eight passes: the walk is at 5 when its trials run out; 12 was never visited.
  const low = reading(walkWith(newStaircase({ ladder: L8, start: 2, maxTrials: 8 }), () => true).trials, L8);
  assert.equal(low.e.position, "above");
  assert.equal(low.text, "breaks above 5 (2/2 there; not walked higher)");
  assert.equal(low.e.cleared, 5);
  // One miss at the middle rung, then the budget: the bottom rung was never tried.
  const one = reading([{ level: 5, rung: 3, index: 1, correct: false }], L8, { stopped: "budget" });
  assert.equal(one.e.position, "below");
  assert.equal(one.text, "breaks below 5 (0/1 there; not walked lower)");
  // Two misses on the way down, cut: still a bound, from the lowest level visited.
  const down = reading([{ level: 5, correct: false }, { level: 4, correct: false }], L8);
  assert.equal(down.e.position, "below");
  assert.equal(down.text, "breaks below 4 (0/1 there; not walked lower)");
  // The walk that did reach the top and held it is the one that clears the ladder.
  const all = reading(walkWith(newStaircase({ ladder: L8, start: 2 }), () => true).trials, L8);
  assert.equal(all.e.position, "over");
  assert.equal(all.text, "clears the ladder (≥ 12)");
});

test("over and under say the tally at the end unless it is two or more all one way, and name a level whose tally says the opposite", () => {
  // One trial at the top, passed: it holds, and the reading says on how little.
  const thin = reading([...[8, 10].flatMap((level) => [{ level, correct: true }, { level, correct: true }]), { level: 12, correct: true }], L8);
  assert.equal(thin.e.position, "over");
  assert.equal(thin.text, "clears the ladder (≥ 12; 1/1 there)");
  assert.equal(thin.e.cleared, 10, "one pass does not clear a level in the plain reading, and the reading does not pretend it does");
  // Under the ladder on one pass in eight at the bottom — after two lucky passes at 5.
  const lucky = [[5, 1], [5, 1], [6, 1], [6, 0], [5, 0], [4, 1], [4, 0], [3, 0], [2, 0], [2, 0], [2, 0], [2, 1], [2, 0], [2, 0], [2, 0], [2, 0]].map(([level, ok]) => ({ level, correct: !!ok }));
  const u = reading(lucky, L8);
  assert.equal(u.e.position, "under");
  assert.equal(tallyOf(u.e, 2), "1/8");
  assert.equal(u.e.cleared, 5);
  assert.equal(u.text, "under the ladder (< 2; 1/8 there; yet cleared 5)");
  // A level failed under a level cleared, and the curve between them: it says so.
  const mixed = reading([[5, 1], [5, 0], [4, 0], [4, 0], [4, 0], [4, 1], [4, 1], [5, 1], [5, 1], [6, 1], [6, 1], [7, 1], [7, 1], [7, 1], [7, 1]].map(([level, ok]) => ({ level, correct: !!ok })), [4, 5, 6, 7]);
  assert.equal(mixed.e.position, "on");
  assert.match(mixed.text, /^breaks at \d(\.\d)? \(.*; yet failed 4 and cleared 7\)$/);
  // Every complete walk of a short ladder: no reading is over without more passes than misses at
  // the top, or under without more misses than passes at the bottom, and every bound names a level visited.
  const ladder = [1, 2, 3];
  let walks = 0;
  const each = (outcomes) => {
    const s = newStaircase({ ladder, maxTrials: 10 });
    for (const o of outcomes) s.record(o);
    if (!s.done) { each([...outcomes, true]); each([...outcomes, false]); return; }
    walks++;
    const e = estimateOf(s.trials, ladder);
    const top = e.levels.find((l) => l.level === 3), bottom = e.levels.find((l) => l.level === 1);
    if (e.position === "over") assert.ok(top && top.correct > top.runs - top.correct, walked(s));
    if (e.position === "under") assert.ok(bottom && bottom.runs - bottom.correct > bottom.correct, walked(s));
    if (e.position === "above" || e.position === "below") assert.ok(e.levels.some((l) => l.level === e.breaks) && e.breaks !== (e.position === "above" ? 3 : 1), walked(s));
    if (s.stopped === "ceiling" && !(bottom && bottom.runs - bottom.correct > bottom.correct)) assert.equal(e.position, "over", walked(s));
    assert.ok(e.band.low <= e.breaks && e.breaks <= e.band.high, walked(s));
  };
  each([]);
  assert.ok(walks > 500);
});

test("the band is closed on a clean walk: two checkpoints that break at different levels no longer share an open upper end", () => {
  const at = (limit) => estimateOf(walkWith(newStaircase({ ladder: L8 }), (level) => level <= limit).trials, L8);
  const five = at(5), eight = at(8);
  assert.equal(five.band.openHigh, false, "two misses over six passes bound the crossing from above");
  assert.ok(five.band.high < 8, `high ${five.band.high}`);
  assert.ok(five.band.low > 4 && five.band.low < five.breaks);
  assert.equal(eight.band.openHigh, false);
  assert.ok(five.band.high < eight.band.low, `(${five.band.low}–${five.band.high}) and (${eight.band.low}–${eight.band.high}) are apart`);
  assert.match(describeEstimate({ ...five, ladder: L8 }), /^breaks at 5\.\d \(5\.\d–6\.\d\)$/);
  // Where the walk cannot bound it, the band stays open and says so: every trial passed, or half and half at the top.
  assert.equal(at(12).band.openHigh, true);
  const even = estimateOf([{ level: 3, correct: true }, { level: 3, correct: true }, { level: 4, correct: true }, { level: 4, correct: false }, { level: 4, correct: true }, { level: 4, correct: false }], [2, 3, 4]);
  assert.equal(even.band.openHigh, true);
  assert.match(describeEstimate({ ...even, ladder: [2, 3, 4] }), /^breaks at 4 \(.*–>4\)$/);
  assert.equal(at(2).band.openLow, false, "four passes at the bottom bound it from below");
});

// ---- what a row means to the walk -----------------------------------------------------------------

test("runGauge: a refused request is not an outage — it is not asked again, the walk ends there with the reason, and the gauge is not partial", async () => {
  const msg = "HTTP 400 from http://10.0.0.5:8000/v1/chat/completions: This model's maximum context length is 32768 tokens. However, you requested 41250 tokens";
  const asked = [];
  const runOne = async ({ task, mode, index }) => {
    asked.push(task.name);
    const level = Number(task.name.replace(/\D+/g, ""));
    return level >= 32 ? { task: task.name, mode, client: client.name, index, correct: false, error: msg, errorKind: "request" } : { task: task.name, mode, client: client.name, index, correct: true };
  };
  const { rows, gauge, partial } = await runGauge({ client, families: [fam("needle", [4, 8, 16, 32, 64, 100])], mode: "noHarness", instanceSeed: 7, runOne });
  assert.deepEqual(asked, ["needle16", "needle16", "needle32"], "the refused level is asked once");
  const f = gauge.byFamily.needle;
  assert.equal(partial, false, "a second pass would get the same refusal");
  assert.equal(f.stopped, "refused");
  assert.deepEqual([f.refused.level, f.refused.task], [32, "needle32"]);
  assert.match(f.refused.error, /maximum context length/);
  assert.equal(f.lost, 0, "the endpoint answered: nothing was lost to it");
  assert.equal(f.trials, 2);
  assert.equal(f.position, "above");
  assert.equal(describeEstimate(f), "breaks above 16 (2/2 there; not walked higher)");
  assert.match(stopNote(f), /^refused at 32: HTTP 400 from /);
  const text = describeGauge(gauge);
  assert.match(text, /needle .*breaks above 16 .*\[refused at 32: HTTP 400/);
  assert.doesNotMatch(text, /lost to the endpoint|clears the ladder/);
  assert.deepEqual(rows.map((r) => [r.gauge.counted, !!r.gauge.refused, !!r.gauge.lost]), [[true, false, false], [true, false, false], [false, true, false]]);
  // Refused on the first trial: nothing is gauged, and the reading says why, once.
  const none = await runGauge({ client, families: [fam("needle", [32, 64])], instanceSeed: 7, runOne });
  assert.equal(none.partial, false);
  assert.equal(none.rows.length, 1);
  assert.match(describeEstimate(none.gauge.byFamily.needle), /^not gauged — refused at 32: HTTP 400/);
  assert.equal(describeGauge(none.gauge).match(/refused at 32/g).length, 1);
  // A bench error is still retried, like an outage: the environment failed the trial, and may not the next time.
  let n = 0;
  const bench = await runGauge({ client, families: [fam("alpha", [1, 2])], instanceSeed: 1, runOne: async ({ task, mode, index }) => (++n === 1 ? { task: task.name, mode, index, correct: false, error: "needle: the log is gone", errorKind: "bench" } : { task: task.name, mode, index, correct: true }) });
  assert.equal(bench.gauge.byFamily.alpha.lost, 1);
  assert.equal(bench.gauge.byFamily.alpha.stopped, "ceiling");
});

test("runGauge: every row says what the walk made of it — counted, lost to an outage, or a timeout taken as a miss — and the counted rows are one a trial", async () => {
  let n = 0;
  const runOne = async ({ task, mode, index }) => {
    n++;
    if (n === 3) return { task: task.name, mode, client: client.name, index, correct: false, error: "fake:model: fetch failed", errorKind: "transport" };
    if (n === 6) return { task: task.name, mode, client: client.name, index, correct: false, error: "fake:model: request timed out after 300 s", errorKind: "timeout" };
    return { task: task.name, mode, client: client.name, index, correct: Number(task.name.slice(5)) <= 3 };
  };
  const { rows, gauge } = await runGauge({ client, families: [fam("alpha", [1, 2, 3, 4, 5])], instanceSeed: 7, runOne });
  const lost = rows.filter((r) => r.gauge.lost);
  assert.equal(lost.length, 1);
  assert.deepEqual([lost[0].gauge.counted, lost[0].errorKind], [false, "transport"]);
  // The retry runs the same trial: one key, two rows — and the tag tells them apart.
  const again = rows[rows.indexOf(lost[0]) + 1];
  assert.equal(trialKey(again), trialKey(lost[0]));
  assert.deepEqual([again.gauge.counted, again.gauge.lost, again.gauge.visit, again.gauge.step], [true, undefined, lost[0].gauge.visit, lost[0].gauge.step]);
  const counted = rows.filter((r) => r.gauge.counted);
  assert.equal(counted.length, gauge.byFamily.alpha.trials);
  assert.equal(new Set(counted.map(trialKey)).size, counted.length, "the rows the walk counted are one a trial");
  const slow = rows.find((r) => r.errorKind === "timeout");
  assert.deepEqual([slow.gauge.counted, slow.gauge.lost], [true, undefined], "a timeout is a miss in the walk, and the row says it was counted");
  assert.equal(gauge.byFamily.alpha.path[slow.gauge.step - 1].correct, false);
  // A family named twice is walked once: a second walk would run the same trials under the same keys.
  const twice = await runGauge({ client, families: [fam("alpha", [1, 2, 3]), fam("alpha", [1, 2, 3])], instanceSeed: 7, runOne: async ({ task, mode, index }) => ({ task: task.name, mode, client: client.name, index, correct: true }) });
  assert.equal(twice.rows.length, twice.gauge.byFamily.alpha.trials);
  assert.equal(new Set(twice.rows.map(trialKey)).size, twice.rows.length);
});

test("a family whose task reads the trial index names the index of every visit: the walk asks one kind of question, and says which", async () => {
  // The staircase: the n-th visit of a level runs trial 3n − 2, and the path keeps that index.
  const s = newStaircase({ ladder: [1, 2, 3], indexFor: (visit) => 3 * visit - 2 });
  assert.deepEqual(s.next(), { level: 2, rung: 1, index: 1, visit: 1 });
  s.record(true);
  assert.deepEqual(s.next(), { level: 2, rung: 1, index: 4, visit: 2 });
  s.record(false);
  assert.deepEqual(s.trials.map((t) => t.index), [1, 4]);
  assert.deepEqual(newStaircase({ ladder: [1, 2, 3] }).next(), { level: 2, rung: 1, index: 1, visit: 1 }, "without a rule the index is the visit");
  // A reader whose skill follows the trial index and not the level — wrong on indexes 2, 5, 8 …,
  // right on the rest, at any level. Walked by visit number, every second visit of a rung is a
  // miss, and that reads as a break on the ladder.
  const byKind = async ({ task, mode, index, seed }) => ({ task: task.name, mode, client: client.name, index, seed, correct: (index - 1) % 3 !== 1 });
  const plain = await runGauge({ client, families: [fam("needle", [4, 8, 16, 32, 64, 100])], instanceSeed: 7, runOne: byKind });
  assert.equal(plain.gauge.byFamily.needle.position, "on", "the confound this rule removes");
  assert.match(describeEstimate(plain.gauge.byFamily.needle), /^breaks at 1\d/);
  const asks = "one kind of question at every trial";
  const ruled = await runGauge({ client, families: [fam("needle", [4, 8, 16, 32, 64, 100], { indexFor: (visit) => 3 * visit - 2, asks })], instanceSeed: 7, runOne: byKind });
  assert.ok(ruled.rows.every((r) => (r.index - 1) % 3 === 0), "every trial is of the first kind");
  for (const r of ruled.rows) assert.equal(r.seed, seedFor(7, r.task, r.index), "minted from the index it ran under, so a matrix run meets the same instance at that index");
  assert.deepEqual(ruled.rows.filter((r) => r.task === "needle16").map((r) => [r.index, r.gauge.visit]), [[1, 1], [4, 2]]);
  const f = ruled.gauge.byFamily.needle;
  assert.equal(f.position, "over", "skill that does not vary with the level is not a break");
  assert.equal(f.asks, asks);
  assert.match(describeGauge(ruled.gauge).split("\n")[1], /^ +needle asks one kind of question at every trial$/);
  assert.doesNotMatch(describeGauge(plain.gauge), /asks/);
});

// ---- the line that walks it again ------------------------------------------------------------------

test("gaugeCommand: the cli line that walks a saved gauge again, from the run's config — and null for a run that is no gauge", () => {
  const run = {
    id: "20261224T003152-a4ac", status: "done",
    config: { tasks: ["wordmath5", "wordmath6", "lineup7"], modes: ["noHarness"], clients: ["local:ornith-1.5:9b"], count: 6, parallel: 1, instanceSeed: 2026, modelParams: {}, judge: null, gauge: { up: 2, maxTrials: 14, maxReversals: 4, edge: 4, families: ["wordmath", "tally", "lineup"], budgetMin: 45 } },
    gauge: { client: "local:ornith-1.5:9b", mode: "noHarness", instanceSeed: 2026, settings: { up: 2, maxTrials: 14, maxReversals: 4, edge: 4 }, byFamily: {} },
  };
  assert.equal(gaugeCommand(run), "node src/cli.js gauge local:ornith-1.5:9b --families wordmath,tally,lineup --mode noHarness --instance-seed 2026 --trials 14");
  assert.deepEqual(gaugeArgs(run, { families: ["lineup"] }), ["gauge", "local:ornith-1.5:9b", "--families", "lineup", "--mode", "noHarness", "--instance-seed", "2026", "--trials", "14"]);
  // The model's knobs, the judge, a start level and a reversal count that is not the default are part of the walk.
  const knobs = { ...run, config: { ...run.config, modelParams: { temperature: 0, seed: 7, effort: "low", top_p: 0.9, stop: ["\n\n"] }, judge: "openai:gpt-4o-mini", gauge: { ...run.config.gauge, maxReversals: 6, start: { wordmath: 4, needle: 16000 } } } };
  assert.equal(gaugeCommand(knobs), "node src/cli.js gauge local:ornith-1.5:9b --families wordmath,tally,lineup --mode noHarness --instance-seed 2026 --trials 14 --reversals 6 --start wordmath=4 --temperature 0 --seed 7 --effort low --model-param top_p=0.9 --model-param 'stop=[\"\\n\\n\"]' --judge openai:gpt-4o-mini");
  // A run saved before config.gauge named the families still has them on the reading.
  const old = { config: { modes: ["harness"], clients: ["vllm:ckpt"], instanceSeed: 3 }, gauge: { client: "vllm:ckpt", mode: "harness", instanceSeed: 3, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily: { restock: {}, follow: {} } } };
  assert.equal(gaugeCommand(old), "node src/cli.js gauge vllm:ckpt --families restock,follow --mode harness --instance-seed 3 --trials 16");
  assert.equal(gaugeCommand({ id: "x", config: { tasks: ["reason"], modes: ["noHarness"], clients: ["fake:m"], count: 4 }, rows: [] }), null);
  assert.equal(gaugeArgs(null), null);
  // What a second pass walks: the families an outage or an interrupt cut, and the ones never started —
  // not a walk that ended on its own rule, its budget or a refusal. With nothing left there is no line
  // (without --families it would walk every family).
  const cut = { ...run, gauge: { ...run.gauge, byFamily: { wordmath: { stopped: "reversals" }, tally: { stopped: "endpoint" } } } };
  assert.deepEqual(unfinishedFamilies(cut), ["tally", "lineup"]);
  assert.equal(gaugeCommand(cut, { families: unfinishedFamilies(cut) }), "node src/cli.js gauge local:ornith-1.5:9b --families tally,lineup --mode noHarness --instance-seed 2026 --trials 14");
  const done = { ...run, gauge: { ...run.gauge, byFamily: { wordmath: { stopped: "reversals" }, tally: { stopped: "budget" }, lineup: { stopped: "refused" } } } };
  assert.deepEqual(unfinishedFamilies(done), []);
  assert.equal(gaugeCommand(done, { families: unfinishedFamilies(done) }), null);
  assert.deepEqual(unfinishedFamilies({ gauge: { byFamily: { a: { stopped: "cancelled" }, b: { stopped: "ceiling" } } } }), ["a"]);
});

test("rereadGauge gives a saved gauge today's reading: a position the file recorded from the curve alone is decided again from its tallies", () => {
  // As saved by the bootstrap-band reader: "over" from a fit past the top, with the top failed twice.
  const path = "5+ 5- 4+ 4+ 5+ 5+ 6+ 6+ 8+ 8+ 10+ 10+ 12- 10+ 10+ 12-".split(" ").map((t) => ({ level: Number(t.slice(0, -1)), rung: L8.indexOf(Number(t.slice(0, -1))), correct: t.endsWith("+") }));
  const saved = { client: "fake:model", mode: "noHarness", instanceSeed: 7, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily: { wordmath: { family: "wordmath", mode: "noHarness", ladder: L8, path, reversals: [], stopped: "reversals", lost: 0, trials: 16, levels: [], breaks: 12, rung: 7.05, band: { low: 6.6, high: 12, openLow: false, openHigh: true }, position: "over", cleared: 10, failed: 12 } } };
  const f = rereadGauge(saved).byFamily.wordmath;
  assert.equal(f.position, "on");
  assert.doesNotMatch(describeGauge(rereadGauge(saved)), /clears the ladder/);
  assert.deepEqual(f.reach, { low: 4, high: 12 });
});

test("rereadGauge with a run's rows: a step takes the verdict its row carries now, the lost attempt aside, and the levels walked stay", () => {
  const path = [2, 2, 3, 2, 2, 3].map((level, i) => ({ level, rung: level - 1, index: i + 1, correct: i !== 2 && i !== 5 }));
  const gauge = { byFamily: { code: { family: "code", ladder: [1, 2, 3], path, ...estimateOf(path, [1, 2, 3]) } } };
  const row = (step, correct, extra = {}) => ({ correct, gauge: { family: "code", level: path[step - 1].level, step, counted: true, ...extra } });
  const rows = [row(1, true), row(2, true), row(3, false, { counted: false, lost: true }), row(3, true), row(4, true), row(5, true), row(6, true)];
  const again = rereadGauge(gauge, rows).byFamily.code;
  assert.deepEqual(again.path.map((s) => s.correct), [true, true, true, true, true, true]);
  assert.deepEqual(again.path.map((s) => s.level), [2, 2, 3, 2, 2, 3], "the walk is the one that was run");
  assert.equal(again.position, "over");
  assert.equal(gauge.byFamily.code.path[2].correct, false, "the saved gauge is not written into");
  assert.deepEqual(rereadGauge(gauge).byFamily.code.path, path, "without rows the walk is read as saved");
});

test("a miss by timeout is a miss and is said to be the clock's: on the step, beside the reading, and in a walk saved before the steps kept it", async () => {
  // Two passes at 2 and 3, then a timeout at 4 every time: the walk goes 2 2 3 3 4× 3 3 4×.
  const runOne = async ({ task, index }) => (task.name === "wordmath4"
    ? { task: task.name, index, correct: false, error: "local:slow: request timed out after 300 s", errorKind: "timeout", errorSource: "endpoint" }
    : { task: task.name, index, correct: true });
  const fam = { family: "wordmath", ladder: [2, 3, 4], start: 2, taskFor: (level) => ({ name: `wordmath${level}`, harness: {} }) };
  const { gauge, rows, partial } = await runGauge({ client: { name: "local:slow" }, families: [fam], instanceSeed: 1, maxTrials: 8, runOne });
  const f = gauge.byFamily.wordmath;
  assert.equal(partial, false, "a timeout is no outage");
  assert.deepEqual(f.path.map((s) => [s.level, s.correct, s.timedOut ?? false]), [[2, true, false], [2, true, false], [3, true, false], [3, true, false], [4, false, true], [3, true, false], [3, true, false], [4, false, true]]);
  assert.equal(clockNote(f), "2 of 2 misses timed out");
  const text = describeGauge(gauge);
  assert.match(text.split("\n").find((l) => l.startsWith("wordmath")), / {2}\[2 of 2 misses timed out\]$/);
  assert.match(text.split("\n").at(-1), /longer limit \(--timeout <seconds>; BENCH_TIMEOUT_MS/, "the flag first: it is this walk's own");

  // A gauge saved without the mark gets it from its rows, and reads the same otherwise.
  const old = { ...gauge, byFamily: { wordmath: { ...f, path: f.path.map(({ timedOut: _t, ...s }) => s) } } };
  assert.equal(clockNote(rereadGauge(old).byFamily.wordmath), "");
  assert.deepEqual(rereadGauge(old, rows).byFamily.wordmath.path, f.path);
  assert.deepEqual(rereadGauge(old, rows.map(({ errorKind: _k, ...r }) => r)).byFamily.wordmath.path, f.path, "a row that names no kind is read from its message");
  assert.equal(describeGauge(rereadGauge(old, rows)), text);

  // A wrong answer is not the clock's, and a walk with no timeout prints no word of one.
  const wrong = rereadGauge(gauge, rows.map(({ error: _e, errorKind: _k, ...r }) => r));
  assert.equal(clockNote(wrong.byFamily.wordmath), "");
  assert.doesNotMatch(describeGauge(wrong), /timed out|BENCH_TIMEOUT_MS/);
  assert.equal(clockNote({ path: [{ correct: false, timedOut: true }, { correct: false }, { correct: true }] }), "1 of 2 misses timed out");
  assert.equal(clockNote({ path: [{ correct: false, timedOut: true }] }), "1 of 1 miss timed out");
  assert.equal(clockNote({}), "");
});

test("a timeout in the middle of a reply is told from one before it: on the step, in the note, in the advice, and read again from the rows", async () => {
  // The 9 B's inline `needlehop` walk: right in a minute or two, or writing on until the clock runs out.
  const cut = { 3: { ttftMs: 44_000, ttfaMs: null, reasoningChars: 121_340, answerChars: 0, tail: "Wait, " }, 4: { ttftMs: null, ttfaMs: null, reasoningChars: 0, answerChars: 0, tail: "" } };
  const walked = async (kinds) => {
    let late = 0;
    return runGauge({
      client: { name: "local:m" }, instanceSeed: 1, maxTrials: 8,
      families: [{ family: "needlehop", ladder: [1, 2, 3], start: 2, taskFor: (level) => ({ name: `needlehop${level}`, harness: {} }) }],
      runOne: async ({ task, index }) => (task.name === "needlehop3"
        ? { task: task.name, index, correct: false, error: "local:m: request timed out after 900 s", errorKind: "timeout", errorSource: "endpoint", cutOff: cut[kinds[late++ % kinds.length]] ?? null }
        : { task: task.name, index, correct: true }),
    });
  };
  const loops = await walked([3]);
  const f = loops.gauge.byFamily.needlehop;
  assert.deepEqual(f.path.filter((s) => !s.correct).map((s) => s.timedOut), ["writing", "writing"]);
  assert.equal(clockNote(f), "2 of 2 misses timed out, still writing");
  assert.deepEqual(clockAdvice(f), [WRITING_ADVICE], "a longer limit is not what this walk calls for");
  assert.doesNotMatch(describeGauge(loops.gauge), /BENCH_TIMEOUT_MS/);
  assert.match(describeGauge(loops.gauge), /show <run> --trial <n>/);

  const slow = (await walked([4])).gauge.byFamily.needlehop;
  assert.equal(clockNote(slow), "2 of 2 misses timed out, before a first token");
  assert.deepEqual(clockAdvice(slow), [CLOCK_ADVICE]);

  const both = await walked([3, 4]);
  assert.equal(clockNote(both.gauge.byFamily.needlehop), "2 of 2 misses timed out, 1 still writing and 1 before a first token");
  assert.deepEqual(clockAdvice(both.gauge.byFamily.needlehop), [CLOCK_ADVICE, WRITING_ADVICE]);
  assert.equal(clockNote({ path: [{ correct: false, timedOut: true }, { correct: false, timedOut: "writing" }, { correct: false }] }), "2 of 3 misses timed out, 1 still writing", "a row that does not say is not guessed at");
  assert.deepEqual(clockAdvice({ path: [{ correct: true }, { correct: false }] }), []);

  // Read again from the rows: the same walk, also when the steps say only that they timed out.
  assert.deepEqual(rereadGauge(both.gauge, both.rows).byFamily.needlehop.path, both.gauge.byFamily.needlehop.path);
  const plain = { ...both.gauge, byFamily: { needlehop: { ...both.gauge.byFamily.needlehop, path: both.gauge.byFamily.needlehop.path.map((s) => (s.timedOut ? { ...s, timedOut: true } : s)) } } };
  assert.equal(clockNote(rereadGauge(plain).byFamily.needlehop), "2 of 2 misses timed out");
  assert.deepEqual(rereadGauge(plain, both.rows).byFamily.needlehop.path, both.gauge.byFamily.needlehop.path);
});

test("a break that a steady slip rate explains as well is not claimed: the reading says so, and a real break is left alone", () => {
  const ladder = [2, 3, 4, 6, 8, 10, 12];
  const pathOf = (s) => s.split(" ").map((m, i) => { const level = parseInt(m, 10); return { level, rung: ladder.indexOf(level), index: i + 1, correct: m.endsWith("+") }; });
  // The 27 B's saved `follow` walk: right 9 of 12, its misses at 6, 6, 8 — and 81 of 94 at 6 and 8 hops when counted.
  const slips = estimateOf(pathOf("6+ 6+ 8+ 8+ 10- 8- 6+ 6- 4+ 4+ 6- 4+"), ladder);
  assert.equal(slips.position, "on");
  assert.equal(slips.steady, 67);
  assert.equal(steadyNote(slips), `or no break: a steady ${slips.steady}% right fits this walk too`);
  // Ten passes under the limit and three misses over it: no one rate gives that.
  const real = estimateOf(pathOf("6+ 6+ 8- 6+ 6+ 8- 6+ 6+ 8-"), ladder);
  assert.equal(real.position, "on");
  assert.equal(real.steady, null);
  assert.equal(steadyNote(real), "");
  // Only a reading "on" the ladder claims a break; the others claim none.
  assert.equal(estimateOf(pathOf("10+ 10+ 12- 10+ 10+ 12+ 12+ 12+"), ladder).steady, null);
  assert.equal(steadyNote({}), "");
  assert.deepEqual(notesBeside({ trials: 3, stopped: "budget", steady: 80, path: [{ correct: false, timedOut: true }] }), ["budget", "1 of 1 miss timed out", "or no break: a steady 80% right fits this walk too"]);
});

test("over many seeded walks the note catches most breaks a flat 86% model is read to have, and few of a model that has one", async () => {
  const { dice } = await import("../src/tasks/gen.js");
  const ladder = [2, 3, 4, 6, 8, 10, 12];
  const share = (passAt) => {
    let on = 0, noted = 0;
    for (let i = 1; i <= 300; i++) {
      const d = dice(i * 7919);
      const s = walkWith(newStaircase({ ladder }), (level) => d.int(1, 1000) <= 1000 * passAt(ladder.indexOf(level)));
      const e = estimateOf(s.trials, ladder);
      if (e.position === "on") { on++; if (e.steady !== null) noted++; }
    }
    return { on, noted, pct: (100 * noted) / on };
  };
  const flat = share(() => 0.86);
  assert.ok(flat.on > 60 && flat.on < 150, `a flat model reads as breaking in ${flat.on} of 300 walks`);
  assert.ok(flat.pct > 45, `noted ${flat.noted} of ${flat.on}`);
  const breaks = share((rung) => 1 / (1 + Math.exp(3 * (rung - 3.5))));
  assert.ok(breaks.on > 280, `a model with a limit reads as breaking in ${breaks.on} of 300 walks`);
  assert.ok(breaks.pct < 25, `noted ${breaks.noted} of ${breaks.on}`);
});
