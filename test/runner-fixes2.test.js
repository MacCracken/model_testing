// A comparison's pairs are trials both sides answered, a client is an arm by what it ran, and a
// treatment's delta is never the difference between trials it did not touch. Synthetic rows — no
// model, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, compareRows, describeSetAside, describePaired, deltaFor, pairRows } from "../src/runner.js";
import { printSummary } from "../src/report.js";

const row = (over = {}) => ({ task: "t", mode: "harness", client: "c", model: "m", index: 1, correct: true, toolCalls: [], latencyMs: 10, error: null, ...over });
const errRow = (over = {}) => row({ correct: false, error: "c: fetch failed — is http://x/v1/chat/completions reachable?", errorKind: "transport", latencyMs: 300_000, ...over });
const six = [1, 2, 3, 4, 5, 6];
const printed = (summary) => { const lines = []; printSummary(summary, { log: (l) => lines.push(l) }); return lines.join("\n"); };

// ---- compareRows: an error row is no answer -------------------------------------------------------

test("compareRows: an outage on one side is no pair — six passes against six transport errors is not a significant drop", () => {
  const a = six.map((i) => row({ client: "a", index: i }));
  const b = six.map((i) => errRow({ client: "b", index: i }));
  const c = compareRows(a, b);
  assert.equal(c.pairs, 0);
  assert.equal(c.overall, null, "no pair, so no rate and no McNemar");
  assert.deepEqual(c.byTask, {});
  assert.deepEqual([c.setAside, c.errorsA, c.errorsB], [6, 0, 6], "the six trials both sides ran are set aside, and counted");
  assert.deepEqual(c.setAsideByTask, { t: 6 });
  assert.deepEqual([c.unpairedA, c.unpairedB], [0, 0], "every trial had its counterpart: none is one side's only");
  // The other way round an outage is not a significant improvement either.
  const back = compareRows(b, a);
  assert.deepEqual([back.pairs, back.overall, back.setAside, back.errorsA, back.errorsB], [0, null, 6, 6, 0]);
});

test("compareRows: only the pairs both sides answered count, per task and overall", () => {
  // x: A right on 1–4 and wrong on 5–6; B errors on 1–2, right on 3–6. y: A errors on 1, B answers all four.
  const a = [...six.map((i) => row({ task: "x", client: "a", index: i, correct: i <= 4 })), errRow({ task: "y", client: "a", index: 1 }), ...[2, 3, 4].map((i) => row({ task: "y", client: "a", index: i, correct: false }))];
  const b = [...six.map((i) => (i <= 2 ? errRow({ task: "x", client: "b", index: i }) : row({ task: "x", client: "b", index: i }))), ...[1, 2, 3, 4].map((i) => row({ task: "y", client: "b", index: i }))];
  const c = compareRows(a, b);
  assert.equal(c.pairs, 4 + 3);
  assert.deepEqual([c.setAside, c.errorsA, c.errorsB], [3, 1, 2]);
  assert.deepEqual(c.setAsideByTask, { x: 2, y: 1 });
  assert.deepEqual([c.byTask.x.n, c.byTask.x.aPct, c.byTask.x.bPct, c.byTask.x.onlyBase, c.byTask.x.onlyTreat], [4, 50, 100, 0, 2], "trials 3–6 of x: the two B lost are not A-only wins");
  assert.deepEqual([c.byTask.y.n, c.byTask.y.aPct, c.byTask.y.bPct], [3, 0, 100]);
  assert.deepEqual([c.overall.n, c.overall.onlyBase, c.overall.onlyTreat], [7, 0, 5]);
  assert.match(describePaired(c.overall), /^paired 7: 5 up · 0 down/);
  // Rows with no error at all compare as they always did, with nothing set aside.
  const clean = compareRows(a.filter((r) => !r.error && r.task === "x"), six.map((i) => row({ task: "x", client: "b", index: i })));
  assert.deepEqual([clean.pairs, clean.setAside, clean.errorsA, clean.errorsB, clean.unpairedA, clean.unpairedB], [6, 0, 0, 0, 0, 0]);
  assert.deepEqual(clean.setAsideByTask, {});
});

test("compareRows: which trial meets which is decided by the rows a side has, not by which of them were scored", () => {
  // Two runs that share client c1; in B it lost every trial, and B also ran c2. Dropping B's error
  // rows first would leave c1 against c2 by task and index — two models, read as one's replay.
  const a = six.map((i) => row({ client: "c1", index: i }));
  const b = [...six.map((i) => errRow({ client: "c1", index: i })), ...six.map((i) => row({ client: "c2", index: i, correct: false }))];
  const c = compareRows(a, b);
  assert.deepEqual([c.pairs, c.setAside, c.unpairedA, c.unpairedB, c.errorsB], [0, 6, 0, 6, 6]);
  // An error row with no counterpart is counted as an error row and is nobody's only trial.
  const lone = compareRows([row({ index: 1 }), errRow({ index: 2 })], [row({ index: 1 }), row({ index: 3 })]);
  assert.deepEqual([lone.pairs, lone.setAside, lone.errorsA, lone.unpairedA, lone.unpairedB], [1, 0, 1, 0, 1]);
  // The mode filter comes first: an error row in another mode is not in the count.
  const moded = compareRows([row({ index: 1 }), errRow({ index: 1, mode: "noHarness" })], [row({ index: 1 })], { mode: "harness" });
  assert.deepEqual([moded.pairs, moded.errorsA, moded.setAside], [1, 0, 0]);
});

test("compareRows: a trial with several rows is one trial — the scored row answers for it, else the latest", () => {
  // A gauge's walk: the lost attempt and the trial run again share task and index.
  const walk = (lost) => [
    row({ task: "wordmath5", index: 1 }), row({ task: "wordmath5", index: 2 }),
    ...(lost ? [errRow({ task: "wordmath6", index: 1, error: "HTTP 500" })] : []),
    row({ task: "wordmath6", index: 1, correct: false }), row({ task: "wordmath5", index: 3 }), row({ task: "wordmath6", index: 2, correct: false }),
  ];
  const c = compareRows(walk(false), walk(true));
  assert.deepEqual([c.pairs, c.unpairedA, c.unpairedB, c.setAside, c.errorsB], [5, 0, 0, 0, 0], "the retry answers for the lost trial: five shared instances, five pairs");
  assert.deepEqual([c.overall.both, c.overall.neither], [3, 2]);
  // A fill read beside the run it fills: the hole and the fill's scored row are one trial.
  const parent = [row({ index: 1 }), row({ index: 2 }), errRow({ index: 3 }), errRow({ index: 4 })];
  const fill = [row({ index: 3, correct: false }), errRow({ index: 4, error: "c: request timed out after 120 s", errorKind: "timeout" })];
  const other = [1, 2, 3, 4].map((i) => row({ client: "d", index: i }));
  const f = compareRows(other, [...parent, ...fill]);
  assert.deepEqual([f.pairs, f.setAside, f.errorsB], [3, 1, 1], "trial 3 is the fill's answer; trial 4 was lost twice and is one error row, the later");
  assert.deepEqual([f.overall.aPct, f.overall.bPct, f.overall.onlyBase], [100, (2 / 3) * 100, 1]);
  // The scored row stands wherever it sits among the attempts, and a second scored row is not this measurement's.
  const again = compareRows([row({ index: 1 })], [row({ index: 1, correct: false }), errRow({ index: 1 }), row({ index: 1, correct: true })]);
  assert.deepEqual([again.pairs, again.overall.onlyBase, again.errorsB], [1, 1, 0]);
  // pairRows itself keeps its rule: two scored rows under one key are ambiguous (rows pooled over runs), so nothing pairs.
  assert.equal(pairRows([row({ index: 1 })], [row({ index: 1 }), row({ index: 1 })]).length, 0);
});

test("describeSetAside is the one phrasing for what a comparison left out because a side has no answer", () => {
  const a = six.map((i) => row({ client: "a", index: i }));
  const b = six.map((i) => (i <= 2 ? errRow({ client: "b", index: i }) : row({ client: "b", index: i })));
  assert.equal(describeSetAside(compareRows(a, b)), "2 pairs set aside — an error row is no answer (error rows: 0 in A, 2 in B)");
  assert.equal(describeSetAside(compareRows(a, b), { a: "parent", b: "replay" }), "2 pairs set aside — an error row is no answer (error rows: 0 in parent, 2 in replay)");
  assert.equal(describeSetAside(compareRows(a, a)), "", "nothing left out, nothing said");
  assert.equal(describeSetAside(null), "");
  // A result from before the counts existed reads as nothing set aside.
  assert.equal(describeSetAside({ pairs: 4, unpairedA: 0, unpairedB: 0 }), "");
});

// ---- deltaFor --------------------------------------------------------------------------------------

test("deltaFor reads the scored rows, as the summary's own cell delta does", () => {
  const rows = [
    ...[1, 2, 3, 4].map((i) => row({ mode: "noHarness", index: i, correct: i === 1 })),
    row({ index: 1 }), row({ index: 2 }), errRow({ index: 3 }), errRow({ index: 4 }),
    ...[1, 2].map((i) => row({ task: "dead", mode: "noHarness", index: i })), ...[1, 2].map((i) => errRow({ task: "dead", index: i })),
  ];
  const pick = (d) => d && [d.noHarnessRuns, d.harnessRuns, d.noHarnessCorrect, d.harnessCorrect, d.deltaPp, d.pValue, d.paired?.n, d.paired?.onlyTreat];
  const cell = rows.filter((r) => r.task === "t");
  assert.deepEqual(pick(deltaFor(cell)), pick(summarize(rows).delta.byTaskClient["t|c"]));
  assert.deepEqual(pick(deltaFor(cell)), [4, 2, 1, 2, 75, deltaFor(cell).pValue, 2, 1], "two harness answers, both right — the two lost trials are not two misses");
  assert.equal(deltaFor(rows.filter((r) => r.task === "dead")), null, "a side with error rows only has no rate to compare");
});

// ---- a harness arm is a client that ran no free-form trial ------------------------------------------

test("a client whose free-form trials all errored is not a harness arm: it ran them", () => {
  const rows = [];
  for (let i = 1; i <= 4; i++) {
    rows.push(row({ task: "lookup", client: "local:ornith-1.5:9b", model: "ornith-1.5:9b", mode: "noHarness", index: i, correct: i === 1 }));
    rows.push(row({ task: "lookup", client: "local:ornith-1.5:9b", model: "ornith-1.5:9b", index: i }));
    // The same model on a second endpoint: down for its free-form cells, back for its harness cells.
    rows.push(errRow({ task: "lookup", client: "mlx:ornith-1.5:9b", model: "ornith-1.5:9b", mode: "noHarness", index: i }));
    rows.push(row({ task: "lookup", client: "mlx:ornith-1.5:9b", model: "ornith-1.5:9b", index: i }));
  }
  const s = summarize(rows);
  assert.deepEqual(s.delta.byArm, {}, "no arm in this run: nobody is credited with another endpoint's baseline");
  assert.doesNotMatch(printed(s), /harness arms vs the free-form baseline/);
  assert.equal(s.delta.byClient["mlx:ornith-1.5:9b"], null, "its own comparison has no scored free-form side");
});

test("a real arm keeps its comparison, with the rates over the scored rows of both sides", () => {
  const rows = [];
  for (let i = 1; i <= 4; i++) {
    // The baseline lost a trial, and so did the arm: neither is a miss.
    rows.push(i === 4 ? errRow({ task: "lookup", client: "openai:m", model: "m", mode: "noHarness", index: i }) : row({ task: "lookup", client: "openai:m", model: "m", mode: "noHarness", index: i, correct: i === 1 }));
    rows.push(row({ task: "lookup", client: "openai:m", model: "m", index: i }));
    rows.push(i === 1 ? errRow({ task: "lookup", client: "pi:openai/m", model: "openai/m", index: i }) : row({ task: "lookup", client: "pi:openai/m", model: "openai/m", index: i, harness: "pi" }));
  }
  const arm = summarize(rows).delta.byArm["pi:openai/m"];
  assert.ok(arm, "harness rows only, and a baseline of the same model in the run");
  assert.deepEqual([arm.overall.noHarnessCorrect, arm.overall.noHarnessRuns, arm.overall.harnessCorrect, arm.overall.harnessRuns], [1, 3, 3, 3]);
  assert.deepEqual(arm.baselineClients, ["openai:m"]);
  assert.equal(summarize(rows).delta.byArm["openai:m"], undefined);
});

// ---- a treatment's delta is over the trials it touched, or there is none ----------------------------

const variant = (kind, how, over = {}) => ({ client: `c@${kind}:${how}`, baseClient: "c", [kind]: { how, applied: true }, ...over });
// A @perturb:order cell of four trials: the hook applied to trials 3 and 4 (which then fail), 1 and
// 2 saw the base prompt and pass. `lost` are the base's trials that are error rows.
const partCell = (task, lost = []) => [1, 2, 3, 4].flatMap((i) => [
  lost.includes(i) ? errRow({ task, index: i }) : row({ task, index: i }),
  row({ task, index: i, correct: i <= 2, ...variant("perturb", "order", { perturb: { how: "order", applied: i >= 3 } }) }),
]);

test("a treated cell whose touched trials have no scored base row has no delta, and says why", () => {
  const key = "wordmath4|harness|c@perturb:order";
  // The control: the base answered all four, so the touched trials are compared with their own base trials.
  const whole = summarize(partCell("wordmath4")).delta.byPerturb[key];
  assert.deepEqual([whole.baseRuns, whole.treatRuns, whole.deltaPp, whole.paired.n, whole.paired.onlyBase, whole.applied, whole.untouched], [2, 2, -100, 2, 2, 2, 2]);
  assert.equal(whole.noDelta, undefined);
  // The base lost exactly the touched trials: what is left to compare is the two trials the
  // treatment never reached, and their difference is not the treatment's.
  const s = summarize(partCell("wordmath4", [3, 4]));
  const cell = s.delta.byPerturb[key];
  assert.ok(cell, "the cell keeps its entry");
  assert.deepEqual([cell.deltaPp, cell.paired, cell.basePct, cell.treatPct, cell.pValue], [undefined, undefined, undefined, undefined, undefined], "no delta of any kind");
  assert.match(cell.noDelta, /2 trials the treatment touched.*no scored base row/);
  assert.deepEqual([cell.how, cell.baseClient, cell.applied, cell.untouched, cell.touchedNoBase], ["order", "c", 2, 2, 2]);
  assert.equal(s.delta.perturb, null, "and no pooled delta made of the untouched trials");
  // One touched trial with a base row is enough for a delta, over that trial.
  const one = summarize(partCell("wordmath4", [3])).delta.byPerturb[key];
  assert.deepEqual([one.baseRuns, one.treatRuns, one.paired.n, one.noDelta], [1, 2, 1, undefined]);
});

test("the pool leaves such a cell out and counts what it holds: applied + untouched is its treated rows", () => {
  const rows = [...partCell("wordmath4", [3, 4]), ...partCell("tally20")];
  const s = summarize(rows);
  const pooled = s.delta.perturb.order;
  assert.deepEqual([pooled.baseRuns, pooled.treatRuns, pooled.deltaPp, pooled.paired.n], [2, 2, -100, 2], "tally20's two touched trials, paired with their base");
  assert.deepEqual([pooled.applied, pooled.untouched], [2, 2], "four treated rows in the pool, not six of four");
  assert.equal(pooled.touchedNoBase, 2, "wordmath4's two touched trials, set aside");
  assert.equal(summarize(partCell("tally20")).delta.perturb.order.touchedNoBase, 0);
  // Beside a cell the treatment never reached, the pool has touched trials and none it can
  // compare: no pooled delta rather than one over the untouched cell.
  const never = [1, 2, 3, 4].flatMap((i) => [row({ task: "follow3", index: i }), row({ task: "follow3", index: i, correct: i <= 2, ...variant("perturb", "order", { perturb: { how: "order", applied: false } }) })]);
  const mixed = summarize([...partCell("wordmath4", [3, 4]), ...never]);
  assert.equal(mixed.delta.perturb, null);
  assert.deepEqual([mixed.delta.byPerturb["follow3|harness|c@perturb:order"].applied, mixed.delta.byPerturb["follow3|harness|c@perturb:order"].deltaPp], [0, -50], "the untouched cell still reports over the rows it has");
  // A variant that touched nothing anywhere keeps its pooled entry, so `applied: 0` still shows.
  assert.deepEqual([summarize(never).delta.perturb.order.applied, summarize(never).delta.perturb.order.untouched], [0, 4]);
});

test("the report prints the reason for a cell with no delta instead of a rate, with or without a pool", () => {
  const alone = printed(summarize(partCell("wordmath4", [3, 4])));
  assert.match(alone, /-- treated cells with no delta\n\s+wordmath4\|harness\|c@perturb:order\s+2 trials the treatment touched/);
  assert.doesNotMatch(alone, /-- perturbation delta/);
  const beside = printed(summarize([...partCell("wordmath4", [3, 4]), ...partCell("tally20")]));
  assert.match(beside, /-- perturbation delta[^\n]*\n\s+order\s+100\.0% -> 0\.0% \(-100\.0pp\)/);
  assert.match(beside, /tally20\|harness\|c@perturb:order\s+100\.0% -> 0\.0%/);
  assert.equal(beside.split("\n").filter((l) => /wordmath4\|harness\|c@perturb:order/.test(l)).length, 1, "the cell is listed once, with its reason");
  assert.match(beside, /-- treated cells with no delta\n\s+wordmath4\|harness\|c@perturb:order\s+2 trials the treatment touched/);
  // Every treatment's cells are covered, the ones the report lists no cells for included.
  const abstain = [1, 2, 3, 4].flatMap((i) => [i >= 3 ? errRow({ index: i }) : row({ index: i }), row({ index: i, ...variant("abstain", "half", { abstain: { how: "half", applied: i >= 3 } }) })]);
  assert.match(printed(summarize(abstain)), /-- treated cells with no delta\n\s+t\|harness\|c@abstain:half\s+2 trials the treatment touched/);
  assert.doesNotMatch(printed(summarize(partCell("wordmath4"))), /treated cells with no delta/);
});
