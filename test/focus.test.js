// `cli suite focus`: the suite sized by what its trials can tell. The plan is tested as pure functions
// over fabricated walks and latencies; the command runs end to end as child processes against a fake
// OpenAI-compatible endpoint on an ephemeral port, with an empty environment — gauged, planned, run,
// replayed for another model, filled, gated and queued. Nothing here reaches a model, a daemon or a webserver.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "hb-focus-"));
process.env.RESULTS_DIR = join(scratch, "results-here");
process.env.BENCH_JUDGE = "";
for (const k of Object.keys(process.env)) if (/_API_KEY$|_TIMEOUT_MS$/.test(k)) delete process.env[k];

const { levelsAround, readingsOf, speedsOf, planFocus, focusNotes, describeFocus, focusCommand } = await import("../src/focus.js");
const { newStaircase, estimateOf } = await import("../src/gauge.js");
const { runMatrix, pairedPower, pairedGap, mcnemarExact, compareRows, describePairs, trialKey } = await import("../src/runner.js");
const { trialsAgain, trialKeysOf, trialsPerCell, holesOf } = await import("../src/holes.js");
const { replayArgs } = await import("../src/bench.js");
const { replayLaunch } = await import("../src/web/server.js");
const { clientsOfJob, endpointsOfJob, normalizeJob, readOutcome } = await import("../src/queue.js");
const { families, getTask } = await import("../src/tasks/registry.js");
const { seedFor } = await import("../src/tasks/gen.js");

after(() => rmSync(scratch, { recursive: true, force: true }));

const fam = (name) => families().find((f) => f.family === name);
// A walk over a family's ladder by a model that passes where `passes` says so, read as a gauge reads it.
function walked(name, passes, { ladder = fam(name).ladder, step = {}, over = {}, ...stairs } = {}) {
  const s = newStaircase({ ladder, ...stairs });
  for (let at = s.next(), n = 1; at; at = s.next(), n++) s.record(passes(at.level, n), step);
  return { family: name, ladder, path: s.trials, stopped: s.stopped, ...estimateOf(s.trials, ladder), params: {}, limit: null, instanceSeed: 7, runId: "g", at: "2026-12-01", ...over };
}
const upTo = (limit) => (level) => level <= limit;
const levels = (name, ...readings) => { const at = levelsAround(fam(name), readings); return at && [at.levels, at.place, at.minted, at.refused]; };

// A walk refused at its first request: no counted trial, no reading.
const nothing = { family: "needle", ladder: fam("needle").ladder, path: [], stopped: "refused", refused: { level: 16000, error: "HTTP 400 too long" }, ...estimateOf([], fam("needle").ladder), params: {}, limit: null, instanceSeed: 7 };

// ---- which levels ------------------------------------------------------------------------------

test("a reading on the ladder takes the two rungs around it; one that falls on a rung takes that and the next harder, or the next easier at the top", () => {
  const r = walked("wordmath", upTo(5));
  assert.ok(r.breaks > 5 && r.breaks < 6, String(r.breaks));
  assert.deepEqual(levels("wordmath", r), [[5, 6], "around", null, null]);
  assert.deepEqual(levels("wordmath", { ...r, breaks: 8.5 }), [[8, 10], "around", null, null], "rungs a gauge walks, not 8 and 9");
  assert.deepEqual(levels("wordmath", { ...r, breaks: 8 }), [[8, 10], "around", null, null]);
  assert.deepEqual(levels("extract", { ...r, breaks: 4 }), [[3, 4], "around", null, null], "nothing over a tiered family's last level");
  assert.deepEqual(levels("restock", { ...r, breaks: 3 }), [[3, 4], "around", null, null], "on the bottom rung it is not under it");
  assert.deepEqual(levels("follow", { ...r, breaks: 12 }), [[10, 12], "around", null, null], "a break read on the top rung of an open family is not over it: nothing is minted");
});

test("a family the model clears: the top and one minted level over it where the family is open, else the top alone; the same from the bottom", () => {
  assert.deepEqual(levels("follow", walked("follow", () => true)), [[12, 14], "cleared", 14, null], "a step as wide as the ladder's last");
  assert.deepEqual(levels("tally", walked("tally", () => true)), [[200, 250], "cleared", 250, null]);
  assert.deepEqual(levels("needle", walked("needle", () => true)), [[100000, 136000], "cleared", 136000, null]);
  assert.equal(getTask(fam("needle").nameOf(136000)).name, "needle136k", "a level the family can name");
  assert.deepEqual(levels("wordmath", walked("wordmath", () => true)), [[12], "cleared", null, null], "twelve is as far as it mints");
  assert.deepEqual(levels("convert", walked("convert", () => true)), [[4], "cleared", null, null], "a tiered family mints nothing");
  assert.deepEqual(levels("restock", walked("restock", () => false)), [[2, 3], "failed", 2, null]);
  assert.deepEqual(levels("needle", walked("needle", () => false)), [[2000, 4000], "failed", 2000, null], "no further down than the family mints");
  assert.deepEqual(levels("tally", walked("tally", () => false)), [[20], "failed", null, null]);
});

test("a bound, a refusal and a ladder that has grown since: the levels start where the walk stopped, and never at a size the route refused", () => {
  const cut = walked("fanout", () => true, { maxTrials: 3 });
  assert.equal(cut.position, "above");
  assert.deepEqual(levels("fanout", cut), [[8, 12], "above", null, null]);
  assert.deepEqual(levels("fanout", walked("fanout", () => false, { start: 12, maxTrials: 2 })), [[6, 8], "below", null, null]);
  // Passed at 32k, refused at 64k: 32k is the hardest there is on this route, and nothing is minted past it.
  const refused = walked("needle", () => true, { start: 16000, maxTrials: 3, over: { stopped: "refused", refused: { level: 64000, error: "HTTP 400" } } });
  assert.deepEqual(levels("needle", refused), [[32000], "cleared", null, 64000]);
  assert.equal(levelsAround(fam("needle"), [{ ...refused, refused: { level: 4000 } }]), null, "no level is left");
  assert.equal(levelsAround(fam("needle"), [nothing]), null, "a walk with no counted trial is no reading");
  // Gauged when the ladder ended at 8, and cleared: today that is a bound inside the ladder.
  const old = walked("wordmath", () => true, { ladder: [2, 4, 6, 8] });
  assert.equal(old.position, "over");
  assert.deepEqual(levels("wordmath", old), [[8, 10], "above", null, null]);
});

test("two clients: the levels around the middle of their readings, whichever way round, and an end of the ladder only where both are past it", () => {
  const low = { ...walked("wordmath", upTo(3)), breaks: 3.5 }, high = { ...walked("wordmath", upTo(8)), breaks: 9 };
  assert.deepEqual(levels("wordmath", low, high), [[5, 6], "around", null, null], "rungs 1.5 and 5.5: between the fourth and the fifth");
  assert.deepEqual(levels("wordmath", high, low), levels("wordmath", low, high));
  const top = walked("wordmath", () => true), floor = walked("wordmath", () => false);
  assert.deepEqual(levels("wordmath", top, { ...high, breaks: 8.5 }), [[10, 12], "around", null, null], "one clears, the other breaks near the top");
  assert.deepEqual(levels("wordmath", top, top), [[12], "cleared", null, null]);
  assert.deepEqual(levels("dialogue", walked("dialogue", () => true), walked("dialogue", () => false)), [[3, 4], "around", null, null]);
  assert.deepEqual(levels("wordmath", floor, top), [[5, 6], "around", null, null]);
  // What one route refuses is no pair, whatever the other takes.
  const refused = walked("needle", () => true, { maxTrials: 3, over: { stopped: "refused", refused: { level: 32000, error: "HTTP 400" } } });
  assert.deepEqual(levels("needle", refused, walked("needle", () => true)).slice(0, 2), [[16000], "cleared"]);
  assert.deepEqual(levels("needle", refused, walked("needle", upTo(32000))).slice(0, 2), [[16000], "cleared"], "a break past the refused size is past this ladder: 8k and 16k would both be passed");
  // Refused before a trial was counted, it is no reading of the model but still an answer of its route.
  assert.deepEqual(levels("needle", nothing, walked("needle", () => true)), [[8000], "cleared", null, 16000]);
});

// ---- how long ------------------------------------------------------------------------------------

const levelsOf = { wordmath5: { family: "wordmath", level: 5 }, wordmath6: { family: "wordmath", level: 6 }, convert4: { family: "convert", level: 4 } };
const timed = (task, latencyMs, over = {}) => ({ task, mode: "harness", client: "c", latencyMs, error: null, correct: true, runId: "r", ...over });

test("a trial's time is the mean of the saved ones at its level: a timeout took its time and is counted as lost, an outage did not", () => {
  const rows = [
    timed("wordmath5", 1000), timed("wordmath5", 3000), timed("wordmath6", 5000),
    timed("wordmath6", 300_000, { error: "c: request timed out after 300 s", errorKind: "timeout" }),
    timed("wordmath6", 9, { error: "c: fetch failed", errorKind: "transport" }),
    timed("wordmath6", 9000, { error: "judge j: request timed out after 5 s", errorKind: "timeout", errorSource: "judge" }),
    timed("wordmath5", 77, { mode: "noHarness" }), timed("health", 5), timed("wordmath5", 50, { client: "d" }),
  ];
  assert.deepEqual(speedsOf(rows, { mode: "harness", levelsOf }), { times: {
    c: { wordmath: [{ level: 5, ms: 2000, n: 2, lost: 0 }, { level: 6, ms: 152_500, n: 2, lost: 1 }] },
    d: { wordmath: [{ level: 5, ms: 50, n: 1, lost: 0 }] },
  }, borrowed: {} });
});

test("the times are read from trials under this run's knobs where a family has any, and one that has none is said to borrow", () => {
  const rows = [timed("wordmath5", 1000, { runId: "plain" }), timed("wordmath5", 60_000, { runId: "high" }), timed("wordmath5", 7, { client: "d", runId: "plain" })];
  const paramsOf = { plain: {}, high: { temperature: 0, effort: "high" } };
  const ms = (params) => { const s = speedsOf(rows, { mode: "harness", levelsOf, paramsOf, params }); return [s.times.c.wordmath[0].ms, s.borrowed]; };
  assert.deepEqual(ms({}), [1000, {}]);
  assert.deepEqual(ms({ effort: "high", temperature: 0 }), [60_000, { d: ["wordmath"] }], "in whatever order they were given");
  assert.deepEqual(ms({ effort: "low" }), [30_500, { c: ["wordmath"], d: ["wordmath"] }]);
  // One family run under these knobs does not hide what is known of the others.
  const some = speedsOf([...rows, timed("convert4", 9000, { runId: "plain" })], { mode: "harness", levelsOf, paramsOf, params: { effort: "high", temperature: 0 } });
  assert.deepEqual([some.times.c.wordmath[0].ms, some.times.c.convert, some.borrowed.c], [60_000, [{ level: 4, ms: 9000, n: 1, lost: 0 }], ["convert"]]);
});

test("a prompt the provider flagged took no time, and is a trial that gave no answer: its share of the pairs is said to be lost", () => {
  const flagged = (task, over = {}) => timed(task, 9, { correct: false, error: "c: the provider refused the prompt mid-stream (invalid_prompt): no — the stream from http://h ended early", errorKind: "flagged", ...over });
  const rows = [timed("wordmath5", 1000), timed("wordmath5", 3000), flagged("wordmath5"), flagged("wordmath5", { errorKind: "transport", error: "c: the provider reported an error mid-stream: Invalid prompt: your prompt was flagged as potentially violating our usage policy." }), timed("wordmath6", 5000), flagged("convert4")];
  const speeds = speedsOf(rows, { mode: "harness", levelsOf });
  assert.deepEqual(speeds, { times: { c: { wordmath: [{ level: 5, ms: 2000, n: 4, lost: 2 }, { level: 6, ms: 5000, n: 1, lost: 0 }] } }, borrowed: {} }, "a row from before the kind had a name too; and no time from a level that has only such rows");
  const p = planFocus({ families: [fam("wordmath")], columns: [{ name: "c", readings: { wordmath: { ...walked("wordmath", upTo(5)), flagged: 4 } } }], speeds: speeds.times });
  const notes = focusNotes(p).join("\n");
  assert.match(notes, /^saved trials that gave no answer at these levels: wordmath5 \(2 of 4\) — expect as large a share of the pairs to be lost$/m);
  assert.match(notes, /^prompts the provider's filter flagged on the walk: wordmath \(4\) — the gauge went on to another instance; here such a trial is an error row, and its pair is gone$/m);
});

test("an effort given to the client or to the run is one asking: the gauge and the times made the one way are read for the other", () => {
  const g = (client, params, limit, day, over = {}) => ({ runId: `${client}-${day}`, createdAt: `2026-12-${day}`, client, params, gauge: { client, mode: "harness", instanceSeed: 7, byFamily: { wordmath: walked("wordmath", upTo(limit), over) } } });
  const read = (gauges, client, params) => { const r = readingsOf(gauges, client, { mode: "harness", params }).wordmath; return r && [r.runId, r.params]; };
  const flag = g("local:a", { effort: "none" }, 5, "01"), named = g("local:a@effort:none", {}, 6, "02"), plain = g("local:a", {}, 8, "03");
  assert.deepEqual(read([flag, plain], "local:a@effort:none"), ["local:a-01", { effort: "none" }], "not the newer one, which is of another setting");
  assert.deepEqual(read([named, plain], "local:a", { effort: "none" }), ["local:a@effort:none-02", { effort: "none" }]);
  assert.deepEqual(read([flag, named, plain], "local:a"), ["local:a-03", {}]);
  // None under these knobs: the newest there is, whose knobs the plan then names. A cut walk stands for a family where no other ended.
  assert.deepEqual(read([flag], "local:a"), ["local:a-01", { effort: "none" }]);
  const cut = g("local:a", {}, 5, "04", { maxTrials: 3, over: { stopped: "cancelled" } });
  assert.deepEqual([read([flag, cut], "local:a")[0], read([cut], "local:a")[0]], ["local:a-01", "local:a-04"]);
  assert.equal(read([flag, plain], "local:a@abstain"), undefined, "another treatment is another subject");
  const rows = [timed("wordmath5", 1000, { client: "local:a", runId: "flag" }), timed("wordmath5", 60_000, { client: "local:a", runId: "plain" })];
  const speeds = speedsOf(rows, { mode: "harness", levelsOf, paramsOf: { flag: { effort: "none" }, plain: {} }, clients: ["local:a@effort:none", "local:a"] });
  assert.deepEqual([Object.values(speeds.times).map((t) => t.wordmath[0].ms), speeds.borrowed], [[1000, 60_000], {}]);
});

// ---- the plan ------------------------------------------------------------------------------------

const speeds = { m: { wordmath: [{ level: 5, ms: 60_000, n: 3, lost: 0 }, { level: 6, ms: 120_000, n: 4, lost: 1 }], follow: [{ level: 12, ms: 30_000, n: 4, lost: 0 }], needle: [{ level: 16000, ms: 1000, n: 2, lost: 0 }], convert: [{ level: 4, ms: 60_000, n: 4, lost: 0 }] } };
const readings = { wordmath: walked("wordmath", upTo(5)), follow: walked("follow", () => true), needle: walked("needle", upTo(16000)), convert: walked("convert", () => true) };
const bounds = { over: walked("wordmath", () => true), above5: walked("wordmath", () => true, { start: 5, maxTrials: 2 }) };
const plan = (over = {}) => planFocus({ families: ["wordmath", "follow", "needle", "convert", "tally"].map(fam), columns: [{ name: "m", readings }], speeds, ...over });

test("the plan: sixteen trials a family whatever its levels, needle on the indexes its gauge asked, a family never gauged left out", () => {
  const p = plan();
  const upto = (n) => Array.from({ length: n }, (_, i) => i + 1);
  assert.deepEqual(p.trialsOf, {
    wordmath5: upto(8), wordmath6: upto(8), follow12: upto(8), follow14: upto(8),
    needle16k: [1, 4, 7, 10, 13, 16, 19, 22], needle32k: [1, 4, 7, 10, 13, 16, 19, 22],
    convert4: upto(16),
  });
  assert.deepEqual([p.trials, p.total, p.pairs, p.skipped], [16, 64, 64, [{ family: "tally", why: "never gauged" }]]);
  assert.deepEqual(p.rows.map((r) => [r.family, r.minutes, r.shows]), [["wordmath", 24, "either"], ["follow", 8, "either"], ["needle", 16 / 60, "either"], ["convert", 16, "drop"]]);
  assert.deepEqual(p.rows[1].levels.map((l) => l.from), [[], [12]], "follow14 was never run: its time is follow12's, and the row says so");
  assert.deepEqual(p.rows[0].levels.map((l) => l.lost), [[], [{ client: "m", n: 4, lost: 1 }]]);
  assert.throws(() => plan({ trials: 15 }), /--trials 15: .*an even number from 2 up/);
  // A walk that counted no trial is no reading, and the reason is the walk's.
  const none = plan({ columns: [{ name: "m", readings: { ...readings, tally: { family: "tally", ladder: fam("tally").ladder, path: [], trials: 0, levels: [], stopped: "refused", refused: { level: 60, error: "HTTP 400 no tools" } } } }] });
  assert.match(none.skipped[0].why, /^not gauged — refused at 60: HTTP 400 no tools$/);
});

test("--budget takes trials from every family alike and drops none; under six pairs, and under four, the plan says a family cannot be read", () => {
  const full = plan();
  assert.ok(Math.abs(full.minutes - 48.27) < 0.01, String(full.minutes));
  const ten = plan({ budgetMin: 31 });
  assert.deepEqual([ten.trials, ten.rows.length, ten.trialsOf.wordmath5.length, ten.trialsOf.convert4.length], [10, 4, 5, 10]);
  assert.ok(ten.minutes <= 31 && plan({ trials: 12 }).minutes > 31, "the most that fits");
  assert.match(describeFocus(ten), /10 trials a family, down from 16 to fit 31 min/);
  assert.equal(plan({ budgetMin: 500 }).trials, 16, "never more than asked for");
  for (const [budgetMin, n] of [[13, 4], [7, 2]]) {
    const p = plan({ budgetMin });
    assert.deepEqual([p.trials, p.rows.length, p.gap], [n, 4, null]);
    const text = describeFocus(p);
    assert.match(text, new RegExp(`^${n} pairs cannot reach p < 0\\.05 whatever they show \\(six is the least\\): no family here can be read on its own\\.`, "m"));
    assert.match(text, /^wordmath .* nothing alone$/m);
  }
  assert.throws(() => plan({ budgetMin: 5 }), /--budget 5: even 2 trials a family take about 7 min over 4 families/);
  // Nothing saved says how long: a budget cannot be held to, and without one the total says what it leaves out.
  const blind = { families: [fam("wordmath"), fam("convert")], speeds: { m: { convert: speeds.m.convert } } };
  assert.throws(() => plan({ ...blind, budgetMin: 60 }), /--budget 60: no saved harness trial says how long one takes on wordmath/);
  assert.match(describeFocus(plan(blind)), /32 trials \(2 families x 16\), at least 16 min, .* — without wordmath, where there is none/);
});

test("two clients share every trial: their times add up, --parallel divides them, and an arm runs alone", () => {
  const both = { m: speeds.m, n: { wordmath: [{ level: 5, ms: 30_000, n: 1, lost: 0 }] } };
  const at = (over = {}, n = {}) => plan({ families: [fam("wordmath")], speeds: both, columns: [{ name: "m", readings }, { name: "n", readings: { wordmath: readings.wordmath }, ...n }], ...over });
  assert.deepEqual([at().total, at().pairs, at().minutes], [32, 16, 8 * (1 + 0.5) + 8 * (2 + 0.5)]);
  assert.equal(at({ parallel: 2 }).minutes, 16);
  assert.equal(at({ parallel: 2 }, { arm: true }).minutes, 8 * (0.5 + 0.5) + 8 * (1 + 0.5));
});

// ---- what it says before the run -------------------------------------------------------------------

test("the notes name each family that is no plain reading, with what follows from it and the line that would settle it", () => {
  const steady = { ...readings.wordmath, steady: 71, breaks: 8.5 };
  const cut = walked("fanout", () => true, { maxTrials: 3, over: { stopped: "cost" } });
  const clock = walked("tally", upTo(60), { step: { timedOut: "reading" } });
  const columns = [{ name: "m", readings: { wordmath: steady, fanout: cut, tally: clock, convert: readings.convert, follow: readings.follow, dialogue: walked("dialogue", () => false) } }];
  const p = plan({ families: ["wordmath", "fanout", "tally", "convert", "follow", "dialogue", "paged", "clarify"].map(fam), columns, speeds: {} });
  const text = focusNotes(p, { timeoutSec: 900 }).join("\n");
  assert.match(text, /^cleared: follow \(follow14\) — the top of the ladder, and in brackets one level over it/m);
  assert.match(text, /^cleared: convert — no harder level to go to, so all 16 trials are at the hardest one, likely near 100 %/m);
  assert.match(text, /^failed from the bottom: dialogue — no easier level to go to, so all 16 trials are at the easiest one/m);
  assert.match(text, /^not at the break: fanout — /m);
  assert.match(text, /^\[s\] may be no break: wordmath \(a steady 71%\) .*\n {4}node src\/cli\.js gauge m --families wordmath --mode harness --trials 24 --reversals 8 --timeout 900$/m);
  assert.match(text, /^\[c\] cut: fanout \(cost cap reached\) .*\n {4}node src\/cli\.js gauge m --families fanout --mode harness --timeout 900$/m);
  assert.match(text, /^\[t\] decided by the clock: tally \(\d of \d misses timed out, before a first token\) — .* here it is an error row, neither right nor wrong/m);
  assert.match(text, /^not planned: paged, clarify — never gauged in harness mode, and a level would be a guess\. .*\n {4}node src\/cli\.js gauge m --families paged,clarify --mode harness --timeout 900$/m);
  assert.deepEqual(focusNotes(plan({ families: [fam("wordmath")], columns: [{ name: "m", readings }], speeds: {} })), [], "a plain reading needs no word");
});

test("the notes set the gauge's knobs, its limit and its instances against this run's", () => {
  const under = { ...readings.wordmath, params: { think: false }, limit: "900 s a request (default 300 s)" };
  const p = plan({ families: [fam("wordmath")], columns: [{ name: "local:m", readings: { wordmath: under } }], speeds: {} });
  const notes = (context) => focusNotes(p, context);
  assert.deepEqual(notes({ params: { think: false }, limits: { "local:m": 900_000 }, instanceSeed: 8 }), []);
  const [knob, limit, seed] = notes({ params: {}, limits: { "local:m": 300_000 }, instanceSeed: 7 });
  assert.match(knob, /^local:m was gauged with think=false on wordmath; this run has none set/);
  assert.match(limit, /^local:m was gauged under a time limit of 900 s a request \(default 300 s\) on wordmath; this run allows the default$/);
  assert.match(seed, /^the gauge's own instances \(#7\): wordmath — /);
});

test("a gauge that recorded no time limit is not said to have had the default", () => {
  const notes = (over) => focusNotes(plan({ families: [fam("wordmath")], columns: [{ name: "local:m", readings: { wordmath: { ...readings.wordmath, ...over } } }], speeds: {} }), { limits: { "local:m": 900_000 } });
  assert.deepEqual(notes({ limitMs: null }), ["the gauge of local:m on wordmath recorded no time limit; this run allows 900 s a request (default 300 s)"]);
  assert.deepEqual(notes({ limitMs: 300_000 }), ["local:m was gauged under the default time limit on wordmath; this run allows 900 s a request (default 300 s)"]);
});

test("a walk whose model was still writing when the clock ran out is not advised a longer limit", () => {
  const notes = (timedOut) => focusNotes(plan({ families: [fam("tally")], columns: [{ name: "m", readings: { tally: walked("tally", upTo(60), { step: { timedOut } }) } }], speeds: {} })).join("\n");
  assert.match(notes("writing"), /^\[t\] decided by the clock: tally .* its pair is gone\. A model that does not stop does so at any limit: see what it was writing before allowing more$/m);
  assert.match(notes("reading"), /^\[t\] .* its pair is gone: allow more with --timeout <seconds>$/m);
});

test("two bounds: the levels are around the middle of where the walks stopped, and the plan does not say they start where one did", () => {
  const p = plan({ families: [fam("wordmath")], columns: [{ name: "m", readings: { wordmath: bounds.over } }, { name: "n", readings: { wordmath: bounds.above5 } }], speeds: {} });
  assert.deepEqual(Object.keys(p.trialsOf), ["wordmath8", "wordmath10"], "neither twelve nor five, where the two stopped");
  assert.match(focusNotes(p).join("\n"), /^not at the break: wordmath — neither walk reached one, so these levels are around the middle of where the two stopped$/m);
  const one = plan({ families: [fam("wordmath")], columns: [{ name: "m", readings: {} }, { name: "n", readings: { wordmath: bounds.above5 } }], speeds: {} });
  assert.match(focusNotes(one).join("\n"), /^not at the break: wordmath — the walk ended before it got there, so these levels start where it stopped$/m, "one walk, whoever it is set against");
});

test("a side whose route refused its first request: nothing is planned from that size up, and it is not called never gauged", () => {
  const two = plan({ families: [fam("needle")], columns: [{ name: "m", readings: { needle: walked("needle", () => true) } }, { name: "n", readings: { needle: nothing } }], speeds: {} });
  assert.deepEqual(Object.keys(two.trialsOf), ["needle8k"], "a trial at 100k would be an error row on n's side, and no pair");
  const text = focusNotes(two).join("\n");
  assert.match(text, /^\[r\] refused by the route: needle \(n: refused at 16000: HTTP 400 too long\) — /m);
  assert.match(text, /^n has no reading on needle \(not gauged — refused at 16000: HTTP 400 too long\): the levels are around m's alone, .*\n {4}node src\/cli\.js gauge n --families needle --mode harness --start needle=8000$/m);
  assert.doesNotMatch(text, /never gauged/);
  // Alone it is not planned, and the line that would put it in starts under the refusal; a walk an outage cut starts anywhere.
  const alone = plan({ families: [fam("needle"), fam("tally")], columns: [{ name: "m", readings: { needle: nothing, tally: { ...nothing, family: "tally", ladder: fam("tally").ladder, stopped: "endpoint", refused: undefined } } }], speeds: {} });
  assert.deepEqual(alone.skipped.map((s) => s.again), [[{ client: "m", start: 8000 }], [{ client: "m", start: null }]]);
  assert.match(focusNotes(alone).join("\n"), /^not planned: needle — not gauged — refused .*\. To gauge it:\n {4}node src\/cli\.js gauge m --families needle --mode harness --start needle=8000\nnot planned: tally — not gauged — endpoint\. To gauge it:\n {4}node src\/cli\.js gauge m --families tally --mode harness$/m);
});

test("one side never gauged: the levels are the other's, and the plan says whose and how to gauge it", () => {
  const p = plan({ families: [fam("wordmath"), fam("tally")], columns: [{ name: "m", readings }, { name: "n", readings: {} }], speeds: {} });
  assert.deepEqual(p.rows.map((r) => r.levels.map((l) => l.task)), [["wordmath5", "wordmath6"]]);
  const text = focusNotes(p).join("\n");
  assert.match(text, /^n was never gauged on wordmath: the levels are around m's reading alone, .*\n {4}node src\/cli\.js gauge n --families wordmath --mode harness$/m);
  assert.match(text, /^not planned: tally .*\n {4}node src\/cli\.js gauge m --families tally --mode harness\n {4}node src\/cli\.js gauge n --families tally --mode harness$/m);
});

test("the text says what the pairs can show, and that one model makes none", () => {
  const text = describeFocus(plan());
  assert.match(text, /^wordmath {2}breaks 5\.\d \(.*\) .* 8 x wordmath5 \+ 8 x wordmath6 {2,}24 {2,}45-55 pp$/m);
  assert.match(text, /^follow .* 8 x follow12 \+ 8 x follow14 {2,}>= 8 {2,}45-55 pp$/m);
  assert.match(text, /^convert .* 16 x convert4 {2,}16 {2,}a drop of 45 pp$/m);
  assert.match(text, /^needle asks one kind of question at every trial/m);
  assert.match(text, /the gap that 16 pairs tell from none four times in five .* 45 pp where every pair that differs differs the same way, 55 pp where the two sides miss independently of each other\. .* The 64 pairs of all families together show 13-27 pp\./);
  assert.match(text, /^one model makes no pair: .* Alone, 8 of 16 right is a rate between 28 and 72 %$/m);
  assert.doesNotMatch(describeFocus(plan({ columns: [{ name: "m", readings }, { name: "n", readings }] })), /one model makes no pair/);
});

// ---- the paired power -------------------------------------------------------------------------------

test("pairedPower is the chance of a McNemar p under 0.05, by enumeration, and pairedGap the least gap that has 80 %", () => {
  // Every (up, down) of n pairs, weighed by the multinomial: the definition, against the sum over discordant pairs.
  const brute = (n, up, down) => {
    const f = (k) => (k < 2 ? 1 : k * f(k - 1));
    let p = 0;
    for (let u = 0; u <= n; u++) for (let d = 0; u + d <= n; d++) if (mcnemarExact(d, u) < 0.05) p += (f(n) / (f(u) * f(d) * f(n - u - d))) * up ** u * down ** d * (1 - up - down) ** (n - u - d);
    return p;
  };
  for (const [n, up, down] of [[6, 0.9, 0], [8, 0.6, 0.1], [12, 0.5, 0.2], [16, 0.64, 0.04], [16, 0.3, 0.3]]) assert.ok(Math.abs(pairedPower({ pairs: n, up, down }) - brute(n, up, down)) < 1e-9, `${n} ${up} ${down}`);
  assert.equal(pairedPower({ pairs: 16, up: 0 }), 0);
  assert.ok(Math.abs(pairedPower({ pairs: 6, up: 1 }) - 1) < 1e-9);
  assert.equal(pairedPower({ pairs: 5, up: 1 }), 0, "five one way are p = 0.0625");
  assert.deepEqual([pairedGap(4), pairedGap(5)], [null, null]);
  assert.deepEqual(pairedGap(16), { oneWay: 45, independent: 55 });
  assert.ok(pairedPower({ pairs: 16, up: 0.45 }) >= 0.8 && pairedPower({ pairs: 16, up: 0.44 }) < 0.8);
  // Past the exact sum the approximation takes over without a step in what is printed.
  assert.deepEqual(pairedGap(301), pairedGap(300));
  assert.ok(pairedGap(5000).independent < 5);
});

test("compareRows with levelsOf pools a family's levels, and describePairs prints them under the tasks", () => {
  const row = (client, task, index, correct) => ({ client, task, mode: "harness", index, correct, error: null });
  const a = [], b = [];
  for (let i = 1; i <= 4; i++) for (const task of ["wordmath5", "wordmath6", "convert4"]) { a.push(row("m", task, i, false)); b.push(row("n", task, i, task !== "convert4")); }
  const c = compareRows(a, b, { levelsOf });
  assert.deepEqual(Object.keys(c.byFamily), ["wordmath"], "a family at one level is its task");
  assert.deepEqual([c.byFamily.wordmath.n, c.byFamily.wordmath.onlyTreat, c.byFamily.wordmath.tasks], [8, 8, ["wordmath5", "wordmath6"]]);
  assert.ok(c.byTask.wordmath5.pValue > 0.05 && c.byFamily.wordmath.significant, "neither level shows alone what the family does");
  assert.deepEqual(compareRows(a, b).byFamily, {});
  assert.deepEqual(describePairs(c), [
    "task         A       B       both  A-only  B-only  neither  McNemar",
    "wordmath5    0%      100%       0       0       4        0  p=0.125",
    "wordmath6    0%      100%       0       0       4        0  p=0.125",
    "convert4     0%      0%         0       0       0        4  p=1.000",
    "",
    "family       A       B       both  A-only  B-only  neither  McNemar",
    "wordmath     0%      100%       0       0       8        0  p=0.008 *",
  ]);
});

test("what the pairs came to counts the trials a cut left one side without, and does not call them error rows", async () => {
  const { describeFocusPairs } = await import("../src/focus.js");
  const row = (client, index, over = {}) => ({ client, task: "wordmath5", mode: "harness", index, correct: true, error: null, ...over });
  assert.match(describeFocusPairs({ rows: [row("m", 1), row("n", 1), row("m", 2)] }, ["m", "n"]), /^1 paired trials \(1 A-only, 0 B-only\)$/m);
  assert.match(describeFocusPairs({ rows: [row("m", 1)] }, ["m", "n"]), /\nnothing pairs — no trial ran on both sides$/);
  assert.match(describeFocusPairs({ rows: [row("m", 1), row("n", 1, { error: "n: fetch failed" })] }, ["m", "n"]), /\nnothing pairs — every trial both sides ran is an error row on one of them$/);
});

// ---- a run that names its trials ---------------------------------------------------------------------

const trialsOf = { wordmath5: [1, 2], needle32k: [1, 4, 22] };
const saved = { id: "20261224T000000-foc1", config: { tasks: Object.keys(trialsOf), modes: ["harness"], clients: ["local:m"], count: 22, instanceSeed: 7, trialsOf, only: trialKeysOf(trialsOf, { modes: ["harness"], clients: ["local:m"] }) }, rows: [] };

test("a replay of a run that names its trials runs them for any model, on the command line and on the page; a count or a task of its own is a matrix again", () => {
  assert.deepEqual(saved.config.only, ["wordmath5|harness|local:m|1", "wordmath5|harness|local:m|2", "needle32k|harness|local:m|1", "needle32k|harness|local:m|4", "needle32k|harness|local:m|22"]);
  assert.deepEqual(replayArgs(saved, {}).trialsOf, trialsOf);
  assert.deepEqual(replayArgs(saved, { clients: "local:n" }).trialsOf, trialsOf);
  assert.deepEqual(replayArgs(saved, { task: "needle32k" }).trialsOf, { needle32k: [1, 4, 22] });
  for (const over of [{ count: 4 }, { task: "wordmath5,health" }, { task: "all" }]) { const r = replayArgs(saved, over); assert.deepEqual([r.trialsOf, r.only], [undefined, undefined], JSON.stringify(over)); }
  assert.equal(trialsAgain({ count: 4 }), null);
  const page = replayLaunch({ replayOf: saved.id, clients: ["local:n"] }, saved);
  assert.deepEqual([page.trialsOf, page.count, page.only], [trialsOf, 22, null], "past the twenty a launch may ask for: the names are the trials");
  assert.deepEqual([replayLaunch({ replayOf: saved.id, count: 3 }, saved).trialsOf, replayLaunch({ replayOf: saved.id, count: 3 }, saved).count], [null, 3]);
  // A fill holds a few of the named trials and the names beside them: replayed as it is it runs its own
  // list, and for another model the names — not every task to the highest index, twice what was planned.
  const part = { id: "p", config: { ...saved.config, only: ["needle32k|harness|local:m|22"] } };
  assert.deepEqual([replayArgs(part, {}).only, replayArgs(saved, {}).only], [part.config.only, undefined]);
  assert.deepEqual([replayArgs(part, { clients: "local:n" }).only, replayArgs(part, { clients: "local:n" }).trialsOf], [undefined, trialsOf]);
  const [same, other] = [{}, { clients: ["local:n"] }].map((body) => replayLaunch({ replayOf: "p", ...body }, part));
  assert.deepEqual([same.only, same.trialsOf, same.count, other.only, other.trialsOf, other.count], [part.config.only, trialsOf, 22, null, trialsOf, 22]);
  // A fill of a run with more than twenty trials a cell keeps its whole list too.
  const fill = { id: "f", config: { ...saved.config, trialsOf: undefined, only: ["needle32k|harness|local:m|22"] } };
  assert.deepEqual([replayLaunch({ replayOf: "f" }, fill).only, replayLaunch({ replayOf: "f" }, fill).count], [["needle32k|harness|local:m|22"], 22]);
  assert.deepEqual([trialsPerCell(saved.config), trialsPerCell({ count: 4 }), trialsPerCell({})], [2, 4, 1]);
  // Its holes are the trials it names, not the rectangle around them.
  const cells = saved.config.tasks.map((name) => ({ task: { name }, mode: "harness", client: { name: "local:m" } }));
  assert.equal(holesOf(saved, { cells }).length, 5);
});

test("named trials run breadth first by their place in the cell, not by their index: a cut costs every cell alike", async () => {
  const task = (name) => ({ name, noHarness: { prompt: "p" }, eval: { ground: 1, scoreNoHarness: () => ({ correct: true, reason: "ok" }) } });
  const client = { name: "c", model: "m", chat: async () => ({ text: "1", toolCalls: [], finishReason: "stop", usage: null }) };
  const only = trialKeysOf({ a: [1, 2, 3], b: [1, 4, 7] }, { modes: ["noHarness"], clients: ["c"] });
  const { rows } = await runMatrix({ tasks: [task("a"), task("b")], modes: ["noHarness"], clients: [client], count: 7, only });
  assert.deepEqual(rows.map((r) => `${r.task}${r.index}`), ["a1", "b1", "a2", "b4", "a3", "b7"]);
});

test("a queued focus suite holds the endpoints of both its sides", () => {
  const job = normalizeJob(["node", "src/cli.js", "suite", "focus", "--clients", "ckpt:a", "--against", "old:b"]);
  assert.deepEqual(clientsOfJob(job), ["ckpt:a", "old:b"]);
  assert.deepEqual(endpointsOfJob(job, (p) => ({ ckpt: "http://10.0.0.2:8000/v1", old: "http://localhost:11434/v1" })[p]), ["10.0.0.2:8000", "localhost:11434"]);
  // The plan comes first in the job's output, and its gauge lines are not why a preflight refused it.
  const p = plan({ columns: [{ name: "m", readings: { ...readings, wordmath: { ...readings.wordmath, steady: 71 } } }] });
  const stdout = describeFocus(p, { notes: focusNotes(p) });
  assert.match(stdout, /node src\/cli\.js gauge/);
  assert.deepEqual(readOutcome({ code: 2, stdout, stderr: "not started — something this run needs is not answering:\n  m: fetch failed\n(--no-preflight runs anyway)" }), { outcome: "refused", runId: null, note: "m: fetch failed" });
  assert.equal(readOutcome({ code: 0, stdout: `${stdout}\nsaved: results/runs/20261224T000000-abcd.json` }).outcome, "done");
});

// ---- the command --------------------------------------------------------------------------------------

test("focus refuses what it cannot plan from, by name, before anything starts", async () => {
  const dir = join(scratch, "none"); mkdirSync(dir, { recursive: true });
  const refused = async (...rest) => { const err = []; const code = await focusCommand(rest, { dir, log: () => assert.fail("nothing to say"), error: (s) => err.push(s), start: () => assert.fail("nothing starts") }); assert.equal(code, 1); return err.join("\n"); };
  assert.match(await refused(), /name it with --clients <client>\nusage: /);
  assert.match(await refused("--clients", "local:a,local:b"), /with: --clients local:a --against local:b$/);
  assert.match(await refused("--clients", "local"), /--clients local: name one model — local:<model>/);
  assert.match(await refused("--clients", "local:a", "--against", "locl:b"), /--against locl:b: unknown provider "locl"/);
  assert.match(await refused("--clients", "local:a", "--against", "local:a"), /that is the client itself/);
  assert.match(await refused("--clients", "local:a", "--mode", "noHarness,harness"), /--mode takes one of .* a reading is of one mode/);
  assert.match(await refused("--clients", "local:a", "--count", "4"), /--count is not a flag of suite focus/);
  assert.match(await refused("--clients", "local:a", "--families", "wordmth"), /--families wordmth: no such family — one of /);
  assert.match(await refused("--clients", "local:a", "--families", "wordmath", "--timeout", "900"), /no saved harness gauge of local:a has a reading for wordmath, and without one a level would be a guess — walk it first with: node src\/cli\.js gauge local:a --families wordmath --mode harness --timeout 900$/);
});

test("a client goes by the name its rows carry, a treatment's short form included; and a run with no answer in it is not offered for pairing", async () => {
  const dir = join(scratch, "named"); mkdirSync(dir, { recursive: true });
  const row = { client: "local:a", task: "wordmath5", mode: "harness", index: 1 };
  writeFileSync(join(dir, "g.json"), JSON.stringify({ id: "g", createdAt: "2026-12-01", rows: [{ ...row, error: null, correct: true, latencyMs: 60_000 }], config: { modelParams: {}, limits: { "local:a": 300_000 } }, gauge: { client: "local:a", mode: "harness", instanceSeed: 7, byFamily: { wordmath: readings.wordmath } } }));
  const run = async (rest, rows = []) => { const out = [], err = [], argv = []; const code = await focusCommand(rest, { dir, log: (s) => out.push(s), error: (s) => err.push(s), start: async (a) => { argv.push(...a); return { id: "r", rows }; } }); return { code, out: out.join("\n"), err: err.join("\n"), argv }; };
  writeFileSync(join(dir, "z.json"), JSON.stringify({ id: "z", createdAt: "2026-12-01", rows: [], config: { modelParams: {} }, gauge: { client: "local:b", mode: "harness", instanceSeed: 7, byFamily: { needle: nothing } } }));
  assert.match((await run(["--clients", "local:b", "--families", "needle"])).err, /^suite focus: nothing to plan, no walk has a reading\nnot planned: needle — not gauged — refused at 16000: .*\n {4}node src\/cli\.js gauge local:b --families needle --mode harness --start needle=8000$/, "not the line that was refused");
  const pair = await run(["--clients", "local:a@skill", "--against", "local:a", "--timeout", "900"]);
  assert.equal(pair.argv[pair.argv.indexOf("--clients") + 1], "local:a@skill:preload,local:a", pair.err);
  assert.match(pair.out, /^A = local:a@skill:preload$/m, "the pairs are looked up by it");
  assert.match(pair.out, /^local:a was gauged under the default time limit on wordmath; this run allows 900 s/m, "the limit it recorded");
  assert.match((await run(["--clients", "local:a", "--against", "thoth"])).out, /^A = local:a\nB = thoth:default$/m, "a provider with one model is that model");
  assert.match((await run(["--clients", "local:a@skill", "--against", "local:a@skill:preload"])).err, /--against local:a@skill:preload: that is the client itself/);
  // The walk of local:a counts for it at another effort, which the plan says, and asked alike the two are one.
  writeFileSync(join(dir, "e.json"), JSON.stringify({ id: "e", createdAt: "2026-12-01", rows: [{ ...row, client: "local:e", error: null, correct: true, latencyMs: 60_000 }], config: { modelParams: { effort: "none" } }, gauge: { client: "local:e", mode: "harness", instanceSeed: 7, byFamily: { wordmath: readings.wordmath } } }));
  const beside = (await run(["--clients", "local:e@effort:none", "--against", "local:a", "--dry-run"])).out;
  assert.doesNotMatch(beside, /never gauged on|local:e.* was gauged with|minutes of local:e/, "gauged under --effort none it is gauged");
  assert.match((await run(["--clients", "local:e", "--dry-run"])).out, /^local:e was gauged with effort=none on wordmath; this run has none set/m);
  assert.match((await run(["--clients", "local:e@effort:none", "--against", "local:e", "--effort", "none"])).err, /--against local:e: that is the client itself, asked the same way \(effort=none\)$/);
  assert.match((await run(["--clients", "local:a", "--effort", "low", "--dry-run"])).out, /^the minutes of local:a on wordmath are from trials with other model parameters than this run's: it has none with these$/m);
  assert.match((await run(["--clients", "local:a"], [{ ...row, error: null, correct: true }])).out, /on the same trials: node src\/cli\.js replay r --clients <client>/);
  assert.doesNotMatch((await run(["--clients", "local:a"], [{ ...row, error: "cancelled before completing" }])).out, /on the same trials: node/);
});

test("the line that pairs another model carries this run's limits, and says that its effort goes along", async () => {
  const dir = join(scratch, "again"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "g.json"), JSON.stringify({ id: "g", createdAt: "2026-12-01", rows: [], config: { modelParams: { effort: "none" } }, gauge: { client: "local:a", mode: "harness", instanceSeed: 7, byFamily: { wordmath: readings.wordmath } } }));
  const last = async (...rest) => { const out = []; await focusCommand(["--clients", ...rest], { dir, log: (s) => out.push(s), error: assert.fail, start: async () => ({ id: "r", config: { timeoutSec: 600, maxCost: 5 }, rows: [{ error: null }] }) }); return out.at(-1); };
  assert.match(await last("local:a@effort:none"), /replay r --clients <client> --timeout 600 --max-cost 5$/, "another model has no recorded limit to fall back on, and nobody approved more");
  assert.match(await last("local:a", "--effort", "none"), /--max-cost 5\n {2}\(it is asked with --effort none too; one that does not take that is set against this one with: suite focus --clients local:a@effort:none --against <client>\)$/);
});

test("a dry run says so where the route would refuse the run's tools, and what the refusal advises is planned from the same gauge", async () => {
  const dir = join(scratch, "tools"); mkdirSync(dir, { recursive: true });
  process.env.OPENAI_API_KEY = "sk-test";
  try {
    writeFileSync(join(dir, "g.json"), JSON.stringify({ id: "g", createdAt: "2026-12-01", rows: [], config: { modelParams: { effort: "none" } }, gauge: { client: "openai:gpt-6-luna", mode: "harness", instanceSeed: 7, byFamily: { wordmath: readings.wordmath } } }));
    const dry = async (...rest) => { const out = []; assert.equal(await focusCommand([...rest, "--families", "wordmath", "--dry-run"], { dir, log: (s) => out.push(s), error: assert.fail, start: assert.fail }), 0); return out.join("\n"); };
    const bare = await dry("--clients", "openai:gpt-6-luna", "--against", "openai:gpt-4o-mini");
    const advice = bare.match(/^as it stands this would not start — openai:gpt-6-luna: this route takes .* in harness \(wordmath5, wordmath6\) .* — name it (\S+) \(--effort none would go to every model/m)?.[1];
    assert.equal(advice, "openai:gpt-6-luna@effort:none", bare);
    assert.doesNotMatch(await dry("--clients", "openai:gpt-6-luna", "--no-preflight"), /would not start/);
    const advised = await dry("--clients", advice, "--against", "openai:gpt-4o-mini");
    assert.match(advised, /^wordmath +breaks 5\.\d .* 8 x wordmath5 \+ 8 x wordmath6 /m);
    assert.doesNotMatch(advised, /would not start|gpt-6-luna\S* was never gauged/);
  } finally { delete process.env.OPENAI_API_KEY; }
});

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src/cli.js");
// Two models that are not: `m` solves wordmath to five steps and `n` to eight, and both convert
// anything. A prompt is looked up among the instances of the seeds used here, 7 to gauge and 11 to run.
const LIMIT = { m: 5, n: 8 };
const PROMPTS = new Map();
for (const seed of [7, 11]) for (const family of ["wordmath", "convert"]) for (const level of fam(family).ladder) {
  const task = fam(family).taskFor(level);
  for (let index = 1; index <= 16; index++) {
    const ctx = await task.setup({ mode: "noHarness", index, seed: seedFor(seed, task.name, index), client: { name: "fake:m", model: "m" } });
    PROMPTS.set(task.noHarness.prompt(ctx), { family, level, answer: ctx.answer });
  }
}
const srv = createServer(async (req, res) => {
  if (req.url.endsWith("/models")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "m" }, { id: "n" }] })); }
  let body = ""; for await (const c of req) body += c;
  const { model, messages } = JSON.parse(body);
  const at = PROMPTS.get(messages.at(-1).content);
  const text = !at ? "OK" : `answer: ${at.family === "wordmath" && at.level > LIMIT[model] ? at.answer + 1 : at.answer}`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
after(() => { srv.closeAllConnections?.(); srv.close(); });

test("end to end: gauged, planned, run, replayed for another model, filled, gated, indexed and queued", async () => {
  const dir = join(scratch, "box"), runs = join(dir, "results", "runs");
  mkdirSync(runs, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: join(dir, "results"), LOCAL_ENDPOINTS: `fake=http://127.0.0.1:${srv.address().port}/v1`, OLLAMA_BASE_URL: "http://127.0.0.1:9", SUT_PORT: "9" };
  const files = () => readdirSync(runs).filter((f) => f.endsWith(".json")).sort();
  const cli = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => { const id = out.match(/^saved: results\/runs\/(\S+)\.json/m)?.[1]; resolve({ code, out, err, id, run: id ? JSON.parse(readFileSync(join(runs, `${id}.json`), "utf8")) : null }); });
  });
  const FOCUS = ["suite", "focus", "--clients", "fake:m", "--mode", "noHarness", "--instance-seed", "11"];
  for (const model of ["m", "n"]) { const g = await cli("gauge", `fake:${model}`, "--families", "wordmath,convert", "--mode", "noHarness", "--instance-seed", "7"); assert.equal(g.code, 0, g.err); }

  // A dry run prints the plan and starts nothing.
  const before = files();
  const dry = await cli(...FOCUS, "--against", "fake:n", "--dry-run");
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /^wordmath .* 8 x wordmath6 \+ 8 x wordmath8 .* 45-55 pp$/m);
  assert.match(dry.out, /^convert .* 16 x convert4 .* a drop of 45 pp$/m);
  assert.match(dry.out, /\ndry run: nothing was started\n$/);
  const asJson = JSON.parse((await cli(...FOCUS, "--dry-run", "--json")).out);
  assert.deepEqual([asJson.trials, Object.keys(asJson.trialsOf), asJson.rows[0].readings[0].position], [16, ["wordmath5", "wordmath6", "convert4"], "on"]);
  assert.deepEqual(files(), before);

  // Two models on the same instances, between where they break: the family shows it.
  const pair = await cli(...FOCUS, "--against", "fake:n");
  assert.equal(pair.code, 0, pair.err);
  assert.ok(pair.out.indexOf("8 x wordmath6 + 8 x wordmath8") < pair.out.indexOf("PASS"), "the plan comes before the run");
  assert.deepEqual([pair.run.config.suite, pair.run.config.clients, pair.run.config.tasks, pair.run.config.count, pair.run.rows.length], ["focus", ["fake:m", "fake:n"], ["wordmath6", "wordmath8", "convert4"], 16, 64]);
  assert.match(pair.out, /^A = fake:m\nB = fake:n\n32 paired trials$/m);
  assert.match(pair.out, /^wordmath +0% +100% +0 +0 +16 +0 {2}p=0\.000 \*$/m);
  const compared = await cli("compare", pair.id, "--a", "fake:m", "--b", "fake:n");
  assert.match(compared.out, /^wordmath +0% +100% +0 +0 +16 +0 {2}p=0\.000 \*$/m, "and so does compare");

  // One model, and another later on the very same trials.
  const alone = await cli(...FOCUS);
  assert.deepEqual([alone.code, alone.run.rows.length, alone.run.config.trialsOf.wordmath5.length], [0, 32, 8], alone.err);
  assert.ok(alone.out.includes(`on the same trials: node src/cli.js replay ${alone.id} --clients <client>`));
  const later = await cli("replay", alone.id, "--clients", "fake:n");
  assert.equal(later.code, 0, later.err);
  assert.deepEqual([later.run.rows.length, later.run.config.trialsOf], [32, alone.run.config.trialsOf]);
  assert.match(later.out, new RegExp(`replay of ${alone.id}: 32 paired trial\\(s\\) \\(0 parent-only, 0 replay-only\\)`));
  assert.match(later.out, /^wordmath +50% +100% +8 +0 +8 +0 {2}p=0\.008 \*$/m);

  // Short of five trials: a fill runs those five, and is no plan of its own.
  const short = { ...alone.run, id: "20261224T000000-shrt", status: "cancelled", rows: alone.run.rows.slice(0, 27) };
  writeFileSync(join(runs, `${short.id}.json`), JSON.stringify(short));
  const fill = await cli("replay", short.id, "--holes");
  assert.equal(fill.code, 0, fill.err);
  // (The run it was cut from scored the same instances, which closes the holes: the index says so.)
  assert.match(fill.out, new RegExp(`5 of 5 hole\\(s\\) in ${short.id} were closed by other runs since`));
  rmSync(join(runs, `${alone.id}.json`)); rmSync(join(runs, `${pair.id}.json`));
  const refill = await cli("replay", short.id, "--holes");
  assert.deepEqual([refill.run.rows.length, refill.run.parent, refill.run.config.trialsOf], [5, { id: short.id, kind: "fill" }, short.config.trialsOf], refill.err);
  assert.deepEqual(refill.run.rows.map(trialKey).sort(), short.config.only.filter((k) => !new Set(short.rows.map(trialKey)).has(k)).sort());
  // The pairs of a run that was cut are in two files: compared alone it says so, and with its fill they are all there.
  const [half, whole] = [await cli("compare", short.id, later.id), await cli("compare", short.id, later.id, "--with-fills")];
  assert.match(half.out, new RegExp(`^${short.id} is compared without its fill ${refill.id}: 5 trial\\(s\\) more are scored there — read them together with --with-fills\nA = `), half.err);
  assert.match(half.out, /^27 paired trials \(0 A-only, 5 B-only\)$/m);
  assert.match(whole.out, new RegExp(`^${short.id} read with its fill ${refill.id}: 5 trial\\(s\\) scored by it\nA = `));
  assert.match(whole.out, /^32 paired trials \(0 A-only, 0 B-only\)$/m);
  assert.match(whole.out, /^wordmath +50% +100% +8 +0 +8 +0 {2}p=0\.008 \*$/m);
  const itself = await cli("compare", short.id, refill.id, "--with-fills");
  assert.deepEqual([itself.code, itself.out], [1, ""]);
  assert.match(itself.err, /is a fill of .* they are one measurement and there is nothing to compare/, "its rows would be paired with themselves");
  assert.doesNotMatch((await cli("compare", short.id, refill.id)).out, /without its fill/);
  // The fill replayed: its five trials again, or for another model the plan it is part of.
  const [five, plan32] = [await cli("replay", refill.id), await cli("replay", refill.id, "--clients", "fake:n")];
  assert.deepEqual([five.run.rows.map(trialKey), five.run.config.trialsOf], [refill.run.rows.map(trialKey), short.config.trialsOf], five.err);
  assert.deepEqual([plan32.run.rows.length, plan32.run.config.only.length], [32, 32], "not three tasks x 16");

  // The gate's floor is what a level was asked for — eight, then three — and not the sixteen, or six, of convert4.
  const gate = await cli("gate", later.id, "--gate", "wordmath5@noHarness >= 50");
  assert.deepEqual([gate.code, /pass/.test(gate.out)], [0, true], gate.out + gate.err);
  const gated = await cli(...FOCUS, "--trials", "6", "--gate", "wordmath5@noHarness >= 50");
  assert.deepEqual([gated.code, gated.run.gates.verdict, gated.run.gates.minTrials], [0, "pass", 3]);

  // As a job of the queue, and in the index as the suite it is.
  assert.equal((await cli("queue", "add", ...FOCUS, "--trials", "4", "--families", "convert")).code, 0);
  const night = await cli("queue", "run");
  assert.equal(night.code, 0, night.out + night.err);
  const indexed = await cli("query", "--sql", "select suite, count(*) as n from runs where suite = 'focus' group by suite");
  assert.match(indexed.out, /'focus'/);
  const [job] = JSON.parse((await cli("queue", "status", "--json")).out).jobs;
  const last = JSON.parse(readFileSync(join(runs, `${job.runs[0]}.json`), "utf8"));
  assert.deepEqual([last.config.suite, last.config.trialsOf], ["focus", { convert4: [1, 2, 3, 4] }]);

  // A mode nobody gauged names the one that was.
  const none = await cli("suite", "focus", "--clients", "fake:m", "--mode", "harness");
  assert.equal(none.code, 1);
  assert.match(none.err, /no saved harness gauge of fake:m has a reading \(gauged in noHarness\), .*node src\/cli\.js gauge fake:m --mode harness/);
});
