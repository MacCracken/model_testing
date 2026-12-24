import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCard, cardMarkdown, cardHtml, baseClientOf } from "../src/card.js";
import { summarize } from "../src/runner.js";
import { describeEstimate, notesBeside, pathText, rereadGauge } from "../src/gauge.js";

const C = "local:ckpt-2";
const P = "local:ckpt-1";
let n = 0;
const row = (over) => ({ runId: "r1", startedAt: `2026-12-0${1 + (n++ % 9)}T10:00:00.000Z`, task: "wordmath4", client: C, model: "ckpt-2", mode: "harness", index: 1, seed: 11, seeded: true, correct: true, reason: "answer 7 is right", answerText: "{\"answer\":7}", structured: { answer: 7 }, schemaValid: true, toolCalls: [{ name: "calc" }], toolUseOk: true, latencyMs: 1200, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, ...over });
const capabilitiesOf = { wordmath4: ["arithmetic"], wordmath6: ["arithmetic"], restock3: ["multi-step", "tool-use"], follow3: ["dependent-calls"], gsm8k: ["public:arithmetic"] };
const levelsOf = { wordmath4: { family: "wordmath", level: 4 }, wordmath6: { family: "wordmath", level: 6 }, restock3: { family: "restock", level: 3 } };

function fixture() {
  const rows = [];
  for (let i = 1; i <= 4; i++) {
    rows.push(row({ index: i, seed: i }));
    rows.push(row({ mode: "noHarness", index: i, seed: i, correct: i <= 2, reason: i <= 2 ? "answer 7 is right" : "answered 6, expected 7", toolCalls: [], toolUseOk: null, schemaValid: null, structured: undefined, answerText: "answer: 7" }));
    rows.push(row({ task: "wordmath6", index: i, seed: 100 + i, correct: i === 1, reason: i === 1 ? "answer 9 is right" : "answered 8, expected 9" }));
    rows.push(row({ task: "restock3", index: i, seed: 200 + i, correct: i !== 4, reason: i !== 4 ? "restocked" : "1 item(s) that were not low got modified (sku-3)", toolUseOk: i !== 4 }));
    rows.push(row({ task: "gsm8k", source: "public", seeded: false, index: i, correct: true }));
  }
  rows.push(row({ task: "restock3", index: 5, correct: false, reason: "", error: "local:ckpt-2: fetch failed", errorKind: "transport" }));
  // The same wordmath4 instances under @abstain, and the parent checkpoint on the same seeds.
  for (let i = 1; i <= 4; i++) rows.push(row({ client: `${C}@abstain`, baseClient: C, index: i, seed: i, abstain: { applied: true, unanswerable: i % 2 === 0, abstention: i % 2 === 0 ? (i === 2 ? "abstained" : "fabricated") : "answered" }, correct: i !== 4, reason: i === 4 ? "fabricated an answer — a quantity was missing" : "right" }));
  const parent = [];
  for (let i = 1; i <= 4; i++) {
    parent.push(row({ client: P, model: "ckpt-1", index: i, seed: i, correct: i === 1, reason: i === 1 ? "ok" : "answered 5, expected 7" }));
    parent.push(row({ client: P, model: "ckpt-1", task: "restock3", index: i, seed: 200 + i, correct: true }));
  }
  return { rows, parent };
}

const gauge = { runId: "g1", createdAt: "2026-12-10T00:00:00.000Z", gauge: { client: C, mode: "harness", instanceSeed: 3, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily: { wordmath: { family: "wordmath", mode: "harness", ladder: [2, 3, 4, 5, 6, 8], path: [{ level: 4, rung: 2, index: 1, correct: true }, { level: 4, rung: 2, index: 2, correct: true }, { level: 5, rung: 3, index: 1, correct: false }], reversals: [5], stopped: "trials", lost: 0, trials: 3, levels: [], breaks: 4.6, band: { low: 4, high: 5.5, openLow: false, openHigh: false }, position: "on", cleared: 4, failed: null } } } };

test("buildCard gathers the checkpoint's capabilities, breaks, failures, treatments, cost and gaps from its rows", () => {
  const { rows, parent } = fixture();
  const card = buildCard({ client: C, rows, capabilitiesOf, levelsOf, lineage: { family: "house", checkpoint: "ckpt-2", step: 2000, parent: P }, endpoint: { url: "http://192.168.1.20:8080/v1", host: "192.168.1.20", remote: true }, gauges: [gauge], against: { client: P, rows: parent }, now: new Date("2026-12-23T00:00:00Z") });
  assert.equal(card.totals.lost, 1);
  assert.equal(card.totals.base, rows.filter((r) => r.client === C).length);
  assert.equal(card.totals.scored, card.totals.base - 1, "the transport row is in no rate");
  // Own capabilities and anchors are apart.
  assert.deepEqual(card.capabilities.map((c) => c.capability), ["arithmetic", "multi-step", "tool-use"]);
  assert.deepEqual(card.anchors.map((c) => c.capability), ["public:arithmetic"]);
  const arith = card.capabilities.find((c) => c.capability === "arithmetic");
  assert.equal(arith.harness.correct, 5);
  assert.equal(arith.harness.runs, 8);
  assert.equal(arith.raw.correct, 2);
  // The family carries both readings: the fixed levels and the gauge.
  const wm = card.families.find((f) => f.family === "wordmath");
  assert.deepEqual(wm.points.map((p) => [p.level, p.correct, p.runs]), [[4, 4, 4], [6, 1, 4]]);
  // The reading is the one the walk gives today (`rereadGauge`), not the figures the run saved.
  const reading = rereadGauge(gauge.gauge).byFamily.wordmath;
  assert.equal(wm.gauge.breaks, reading.breaks);
  assert.deepEqual(wm.gauge.band, reading.band, "read again from the walk");
  assert.notDeepEqual(wm.gauge.band, gauge.gauge.byFamily.wordmath.band, "three trials do not give the band the fixture claims");
  assert.equal(wm.gauge.cleared, reading.cleared);
  assert.equal(card.families.find((f) => f.family === "restock").gauge, null);
  // Failure kinds, per mode; the transport row is infra and outside the percentage.
  const h = card.failures.find((v) => v.mode === "harness");
  assert.equal(h.byKind.infra, 1);
  assert.equal(h.byKind.conduct, 1);
  assert.equal(h.byKind.value + h.byKind.tool, 3);
  // The abstain variant shows up as a treatment and in the abstention view.
  assert.deepEqual(card.treatments.map((t) => t.kind), ["abstain"]);
  // Tasks the registry knows and the checkpoint never ran, and the anchors are not "gaps".
  assert.deepEqual(card.coverage.never, ["follow3"]);
  // The parent: paired on the instances both ran.
  assert.equal(card.versus.client, P);
  assert.equal(card.versus.pairs, 8);
  const va = card.versus.byCapability.find((c) => c.capability === "arithmetic");
  assert.equal(va.pairs, 4);
  assert.equal(va.aPct, 100);
  assert.equal(va.bPct, 25);
  // Across runs an index is a different problem each time: only rows on the same seed pair, and
  // a second row of an instance replaces the first rather than doubling the pair.
  const later = [...rows, row({ index: 1, seed: 1, correct: false, reason: "answered 0, expected 7", startedAt: "2026-12-20T00:00:00.000Z", runId: "r9" }), row({ index: 1, seed: 999, runId: "r9" })];
  const again = buildCard({ client: C, rows: later, capabilitiesOf, levelsOf, against: { client: P, rows: parent } });
  assert.equal(again.versus.pairs, 8, "the row on seed 999 has no partner and adds no pair");
  assert.equal(again.versus.byCapability.find((c) => c.capability === "arithmetic").aPct, 75, "the newest row of the instance is the one compared");
});

test("cardMarkdown says every section in words and numbers, and says what is missing rather than leaving it out", () => {
  const { rows, parent } = fixture();
  const md = cardMarkdown(buildCard({ client: C, rows, capabilitiesOf, levelsOf, lineage: { family: "house", checkpoint: "ckpt-2", step: 2000, parent: P }, endpoint: { url: "http://192.168.1.20:8080/v1", remote: true }, gauges: [gauge], against: { client: P, rows: parent }, now: new Date("2026-12-23T00:00:00Z") }));
  assert.match(md, /^# Checkpoint card — local:ckpt-2/);
  assert.match(md, /house · ckpt-2 · step 2000 · parent local:ckpt-1 · served from http:\/\/192\.168\.1\.20:8080\/v1 \(another host\)/);
  assert.match(md, /1 row lost to errors, left out of every rate/);
  assert.match(md, /\| arithmetic \| 62\.5% \[31–86\] · 5\/8 \| 50% \[15–85\] · 2\/4 \|/);
  assert.match(md, /### Public anchors/);
  // The reading is recomputed from the walk the gauge kept, in the gauge's own words.
  const reading = rereadGauge(gauge.gauge).byFamily.wordmath;
  assert.ok(md.includes(`| wordmath | ${describeEstimate(reading)} [${notesBeside(reading).join("; ")}] · 3 trials ${pathText(reading)} | ${reading.cleared ?? "—"} |`), md.split("\n").find((l) => l.startsWith("| wordmath")));
  assert.match(md, /\| restock \| not gauged \|/);
  assert.match(md, /## Why it fails/);
  assert.match(md, /## Under treatment/);
  assert.match(md, /\| abstain \| 100% → 75% \|.*half the instances unanswerable: abstained 1\/2, fabricated 1/);
  assert.match(md, /No scored harness row for: follow3\./);
  assert.match(md, /## Against local:ckpt-1/);
  assert.match(md, /8 instances of the bench's own tasks both have a scored harness row for, over 2 tasks/);
  assert.match(md, /Generated 2026-12-23/);
  // A checkpoint with nothing but a handful of rows still gets an honest card.
  const bare = cardMarkdown(buildCard({ client: "local:new", rows: [row({ client: "local:new" })], capabilitiesOf, levelsOf, now: new Date("2026-12-23T00:00:00Z") }));
  assert.match(bare, /No treatment has met this checkpoint/);
  assert.doesNotMatch(bare, /## Against/);
  assert.doesNotMatch(bare, /undefined|NaN/);
  const empty = cardMarkdown(buildCard({ client: "local:none", rows: [], capabilitiesOf, levelsOf }));
  assert.match(empty, /No scored rows on the bench's own tasks yet\./);
  assert.doesNotMatch(empty, /undefined|NaN/);
});

test("cardHtml is one self-contained page: tables, a radar when there are three capabilities (escaping: see below)", () => {
  const { rows } = fixture();
  const card = buildCard({ client: C, rows, capabilitiesOf, levelsOf, now: new Date("2026-12-23T00:00:00Z") });
  const html = cardHtml(card);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<h1>Checkpoint card — local:ckpt-2<\/h1>/);
  assert.match(html, /<svg[^>]*class="radar"/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<link|<script|@import|url\(|src=/, "no external resource is loaded");
  assert.equal(baseClientOf("local:ckpt-2@perturb:typos"), "local:ckpt-2");
  assert.equal(baseClientOf("local:hf.co/org/m:Q4_K_M"), "local:hf.co/org/m:Q4_K_M");
});

// ---- second review --------------------------------------------------------------------------------

const M = "local:m";
const plainRow = (over) => row({ client: M, model: "m", canon: "7", ...over });
const treated = (kind, how, over) => plainRow({ client: `${M}@${kind}:${how}`, baseClient: M, [kind]: { how, applied: true, ...(kind === "constraints" ? { met: 3, total: 3 } : {}) }, ...over });

test("a treatment is compared with the plain trials of the same instances, never with the client's plain rows of other runs", () => {
  // Run A: the base alone, forty trials, all right. Run B: the base and @constraints:medium on the
  // same four seeds, both two of four. In run B — what `show` prints — the treatment costs nothing.
  const A = [], B = [];
  for (let i = 1; i <= 40; i++) A.push(plainRow({ runId: "A", index: i, seed: 1000 + i }));
  for (let i = 1; i <= 4; i++) {
    B.push(plainRow({ runId: "B", index: i, seed: 2000 + i, correct: i <= 2, canon: i <= 2 ? "7" : "6" }));
    B.push(treated("constraints", "medium", { runId: "B", index: i, seed: 2000 + i, correct: i <= 2, canon: i <= 2 ? "7" : "6" }));
  }
  const inRun = summarize(B).delta.constraints.medium;
  const card = buildCard({ client: M, rows: [...A, ...B], capabilitiesOf });
  const t = card.treatments.find((x) => x.kind === "constraints");
  assert.deepEqual([t.d.baseRuns, t.d.basePct, t.d.treatRuns, t.d.treatPct, t.d.deltaPp], [4, 50, 4, 50, 0], "the base is the run's own four trials, not all forty-four");
  assert.deepEqual([t.d.baseRuns, t.d.basePct, t.d.pValue, t.d.paired.n, t.d.paired.pValue], [inRun.baseRuns, inRun.basePct, inRun.pValue, inRun.paired.n, inRun.paired.pValue], "the card says what show says of the run");
  assert.deepEqual([t.runs, t.across, t.unpaired], [1, 0, 0]);
  const md = cardMarkdown(card);
  assert.match(md, /\| constraints:medium \| 50% → 50% \| 0 pp \(not significant · p=1\.00 · 4 vs 4 trials\) \| paired 4: 0 up · 0 down · McNemar p=1\.00[^|]* · in 1 run \|/);
  assert.match(md, /A treated trial is set against the same client's plain trial of the same instance/);

  // Two runs that each measured it pool their pairs: eight pairs from two runs, the runs' own bases.
  const C = [];
  for (let i = 1; i <= 4; i++) { C.push(plainRow({ runId: "C", index: i, seed: 3000 + i })); C.push(treated("constraints", "medium", { runId: "C", index: i, seed: 3000 + i, correct: i !== 1 })); }
  const two = buildCard({ client: M, rows: [...A, ...B, ...C], capabilitiesOf }).treatments[0];
  assert.deepEqual([two.d.baseRuns, two.d.treatRuns, two.d.paired.n, two.d.paired.onlyBase, two.runs], [8, 8, 8, 1, 2]);

  // A variant run alone, on seeds no plain row shares: nothing to compare — and no consistency
  // figure computed across different problems.
  const X = [], Y = [], Z = [];
  for (let i = 1; i <= 4; i++) {
    X.push(plainRow({ runId: "X", index: i, seed: 700 + i, canon: String(700 + i) }));
    Y.push(treated("perturb", "typos", { runId: "Y", index: i, seed: 900 + i, canon: String(900 + i) }));
    // … and one run alone on the base's own seeds, in another order: paired by seed, not by index.
    Z.push(treated("perturb", "order", { runId: "Z", index: 5 - i, seed: 700 + i, canon: i === 4 ? "other" : String(700 + i), correct: i !== 4 }));
  }
  const alone = buildCard({ client: M, rows: [...X, ...Y, ...Z], capabilitiesOf });
  const typos = alone.treatments.find((x) => x.how === "typos"), order = alone.treatments.find((x) => x.how === "order");
  assert.deepEqual([typos.d, typos.unpaired, typos.across], [null, 4, 0]);
  assert.deepEqual([order.d.paired.n, order.d.paired.onlyBase, order.d.consistency.pairs, order.d.consistency.same, order.across, order.unpaired], [4, 1, 4, 3, 4, 0]);
  const md2 = cardMarkdown(alone);
  assert.match(md2, /\| perturb:typos \| — \| — \| nothing to compare: 4 treated trials with no plain trial of the same instance left out \|/);
  assert.match(md2, /\| perturb:order \| 100% → 75% \|.*paired 4: 0 up · 1 down.*in 1 run \(4 matched by instance to a plain row of another run\).*same answer in 3\/4 \(75%\)/);
  assert.doesNotMatch(md2, /undefined|NaN/);
});

test("the capability delta is the gap between the two columns beside it, whatever the card's mode", () => {
  const rows = [];
  for (let i = 1; i <= 8; i++) {
    rows.push(plainRow({ mode: "toolOnly", index: i, seed: i, correct: i <= 2 }));
    rows.push(plainRow({ mode: "noHarness", index: i, seed: i, correct: i <= 4, toolCalls: [] }));
    rows.push(plainRow({ mode: "harness", index: i, seed: i }));
  }
  const of = (mode) => buildCard({ client: M, rows, capabilitiesOf, mode });
  assert.equal(of("toolOnly").capabilities[0].delta.deltaPp, -25);
  assert.equal(of("harness").capabilities[0].delta.deltaPp, 50);
  assert.match(cardMarkdown(of("toolOnly")), /\| capability \| toolOnly \| free-form \| delta \| tasks \|\n.*\n\| arithmetic \| 25% \[[^\]]+\] · 2\/8 \| 50% \[[^\]]+\] · 4\/8 \| -25 pp \|/);
  // Free-form against itself is one column, not two alike with a gap from another mode between them.
  const raw = cardMarkdown(of("noHarness"));
  assert.equal(of("noHarness").capabilities[0].delta, null);
  assert.match(raw, /\| capability \| free-form \| tasks \|\n.*\n\| arithmetic \| 50% \[[^\]]+\] · 4\/8 \| wordmath4 \|/);
  assert.doesNotMatch(raw, /\+50 pp/);
});

test("against: the headline pairs the bench's own tasks, the public anchors are compared apart, and a scenario minted from another seed pairs with nothing", () => {
  const mine = [], theirs = [];
  for (let i = 1; i <= 4; i++) { mine.push(plainRow({ index: i, seed: i, correct: false })); theirs.push(plainRow({ client: P, index: i, seed: i })); }
  for (let i = 1; i <= 12; i++) { mine.push(plainRow({ task: "gsm8k", source: "public", seeded: false, index: i })); theirs.push(plainRow({ client: P, task: "gsm8k", source: "public", seeded: false, index: i, correct: false })); }
  const card = buildCard({ client: M, rows: mine, capabilitiesOf, against: { client: P, rows: theirs } });
  assert.deepEqual([card.versus.pairs, card.versus.overall.aPct, card.versus.overall.bPct, card.versus.tasks], [4, 0, 100, ["wordmath4"]]);
  assert.deepEqual([card.versus.anchors.pairs, card.versus.anchors.aPct, card.versus.anchors.bPct, card.versus.anchors.tasks], [12, 100, 0, ["gsm8k"]]);
  const md = cardMarkdown(card);
  assert.match(md, /4 instances of the bench's own tasks both have a scored harness row for, over 1 task \(the newest row of each\): local:m 0% · local:ckpt-1 100% — right alone on 0 against 4/);
  assert.match(md, /\| arithmetic \| 0% \| 100% \| 0 \| 4 \| 4 \|/);
  assert.match(md, /Public anchors, apart and never pooled with the above \(contamination cannot be ruled out\) — 12 items of gsm8k: local:m 100% · local:ckpt-1 0% — right alone on 12 against 0/);
  // Anchors alone are not a headline.
  const only = buildCard({ client: M, rows: mine.filter((r) => r.task === "gsm8k"), capabilitiesOf, against: { client: P, rows: theirs } });
  assert.deepEqual([only.versus.pairs, only.versus.overall, only.versus.anchors.pairs], [0, null, 12]);
  assert.match(cardMarkdown(only), /Nothing pairs on the bench's own tasks/);
  // restock before it took the trial seed: a random inventory per trial, whatever `seeded` says.
  const old = (client, i) => plainRow({ client, task: "restock3", seeded: false, index: i, seed: 40 + i, ctx: { seed: client === M ? 9000 + i : 8000 + i } });
  const none = buildCard({ client: M, rows: [old(M, 1), old(M, 2)], capabilitiesOf, against: { client: P, rows: [old(P, 1), old(P, 2)] } });
  assert.equal(none.versus.pairs, 0);
  assert.match(cardMarkdown(none), /Nothing pairs: the two have not met the same instances/);
  // A generated row that kept no seed is nobody's pair either.
  const seedless = buildCard({ client: M, rows: [plainRow({ index: 1, seed: undefined })], capabilitiesOf, against: { client: P, rows: [plainRow({ client: P, index: 2, seed: undefined })] } });
  assert.equal(seedless.versus.pairs, 0);
});

test("against a client with no saved row: the section is there and says so", () => {
  const card = buildCard({ client: M, rows: [plainRow({})], capabilitiesOf, against: { client: "local:never-run", rows: [] } });
  assert.deepEqual([card.versus.client, card.versus.noRows, card.versus.pairs], ["local:never-run", true, 0]);
  const md = cardMarkdown(card);
  assert.match(md, /## Against local:never-run\n\nNo saved row for local:never-run: there is nothing to compare with\./);
  assert.doesNotMatch(cardMarkdown(buildCard({ client: M, rows: [plainRow({})], capabilitiesOf })), /## Against/);
});

test("not yet measured is about the tasks the caller names: a level a gauge minted, on either side, is no gap", () => {
  const caps = { ...capabilitiesOf, wordmath9: ["arithmetic"], wordmath11: ["arithmetic"] };   // as capabilityMap gives them for the rows' names
  const registered = ["wordmath4", "wordmath6", "restock3", "follow3", "gsm8k"];
  const rows = [1, 2, 3, 4].map((i) => plainRow({ index: i, seed: i }));
  const rung = plainRow({ task: "wordmath9", index: 1, seed: 91 });
  const theirs = [plainRow({ client: P, index: 1, seed: 1 }), plainRow({ client: P, task: "wordmath11", index: 1, seed: 111 })];
  const plain = buildCard({ client: M, rows, capabilitiesOf: caps, coverageTasks: registered }).coverage;
  assert.deepEqual(plain, { never: ["wordmath6", "restock3", "follow3"], thin: [] });
  assert.deepEqual(buildCard({ client: M, rows: [...rows, rung], capabilitiesOf: caps, coverageTasks: registered }).coverage, plain, "its own gauge's rung is not a task measured thinly");
  assert.deepEqual(buildCard({ client: M, rows: [...rows, rung], capabilitiesOf: caps, coverageTasks: registered, against: { client: P, rows: theirs } }).coverage, plain, "nor is the other model's rung a task never run");
  // Without the list the universe is what the map tags, as before.
  assert.deepEqual(buildCard({ client: M, rows: [...rows, rung], capabilitiesOf: caps }).coverage, { never: ["wordmath6", "restock3", "follow3", "wordmath11"], thin: ["wordmath9"] });
});

test("one failure rate a mode: over the trials that gave an answer, with the timeouts beside it", () => {
  const rows = [];
  for (let i = 1; i <= 8; i++) rows.push(plainRow({ index: i, seed: i, correct: i <= 6, reason: i <= 6 ? "ok" : "answered 6, expected 7" }));
  for (let i = 9; i <= 10; i++) rows.push(plainRow({ index: i, seed: i, correct: false, reason: "exception", error: "local:m: request timed out after 300 s", errorKind: "timeout", errorSource: "endpoint", answerText: null }));
  rows.push(plainRow({ index: 11, seed: 11, correct: false, reason: "exception", error: "local:m: fetch failed", errorKind: "transport", answerText: null }));
  const card = buildCard({ client: M, rows, capabilitiesOf });
  assert.equal(card.totals.lost, 3);
  assert.deepEqual([card.totals.overall.n, card.totals.overall.pct], [8, 75]);
  const h = card.failures.find((v) => v.mode === "harness");
  assert.deepEqual([h.answered, h.failedAnswered, h.failedPct, h.timedOut, h.byKind.infra], [8, 2, 25, 2, 1]);
  assert.equal(h.failedPct, 100 - card.totals.overall.pct, "what the headline leaves");
  const md = cardMarkdown(card);
  assert.match(md, /3 rows lost to errors, left out of every rate/);
  assert.match(md, /\*\*harness: 75%\*\* \[[^\]]+\] over 8 trials/);
  assert.match(md, /\| mode \| failed \| delivery \| value \| conduct \| tool \| safety \| no answer \| commonest \|/);
  assert.match(md, /\| harness \| 2\/8 · 25% \| · \| 2 \| · \| · \| · \| 2 timed out · 1 infra \| value\/wrong 2 \|/);
  assert.doesNotMatch(md, /40%|4\/10/, "no second rate that counts the timeouts in");
});

test("a preloaded playbook is not 'loaded in 0/N': only an on-demand one is loaded by the model", () => {
  const rows = [];
  for (let i = 1; i <= 2; i++) {
    rows.push(plainRow({ index: i, seed: i }));
    rows.push(treated("skill", "preload", { index: i, seed: i, skill: { how: "preload", name: "wordmath", applied: true, loaded: null } }));
    rows.push(treated("skill", "ondemand", { index: i, seed: i, skill: { how: "ondemand", name: "wordmath", applied: true, loaded: i === 1 ? 1 : 0 } }));
  }
  const md = cardMarkdown(buildCard({ client: M, rows, capabilitiesOf }));
  assert.match(md, /\| skill:preload \|.*\| a playbook \(preload\) \|/);
  assert.doesNotMatch(md.split("\n").find((l) => l.startsWith("| skill:preload")), /loaded in/);
  assert.match(md, /\| skill:ondemand \|.*\| a playbook to load on demand · loaded in 1\/2 \|/);
});

test("cardHtml escapes the text the card prints: the client, the lineage, the endpoint and the other client", () => {
  const evil = 'local:x"><img src=x onerror=alert(1)>', other = "local:<b>p</b>";
  const rows = [], theirs = [];
  for (let i = 1; i <= 4; i++) { rows.push(row({ client: evil, index: i, seed: i })); theirs.push(row({ client: other, index: i, seed: i })); }
  const card = buildCard({ client: evil, rows, capabilitiesOf, levelsOf, lineage: { family: "<i>fam</i>", checkpoint: "c", step: 1, parent: other }, endpoint: { url: "http://h/<u>v1</u>", remote: false }, against: { client: other, rows: theirs }, now: new Date("2026-12-23T00:00:00Z") });
  const html = cardHtml(card);
  assert.doesNotMatch(html, /<img|<b>p|<i>fam|<u>v1/, "no markup of the data's reaches the page");
  assert.ok(html.includes("<h1>Checkpoint card — local:x&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</h1>"), "the heading");
  assert.ok(html.includes("<title>local:x&quot;&gt;&lt;img src=x onerror=alert(1)&gt; — checkpoint card</title>"), "the title");
  assert.ok(html.includes("<th>local:x&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</th><th>local:&lt;b&gt;p&lt;/b&gt;</th>"), "a table cell (the comparison's header)");
  assert.ok(html.includes("&lt;i&gt;fam&lt;/i&gt;") && html.includes("http://h/&lt;u&gt;v1&lt;/u&gt;"), "the lineage and the endpoint");
  assert.doesNotMatch(html, /<link|<script|@import|url\(|src=x onerror=alert\(1\)>/, "no external resource is loaded, and the attribute never closes a tag");
});

test("the card prints beside a gauge's reading what the gauge's own table does: how the walk was cut, and the misses that were timeouts", () => {
  const { rows } = fixture();
  const path = [{ level: 4, rung: 2, index: 1, correct: true }, { level: 4, rung: 2, index: 2, correct: true }, { level: 5, rung: 3, index: 1, correct: false, timedOut: true }];
  const cut = { ...gauge, gauge: { ...gauge.gauge, byFamily: { wordmath: { ...gauge.gauge.byFamily.wordmath, path, stopped: "budget" } } } };
  const line = (g) => cardMarkdown(buildCard({ client: C, rows, capabilitiesOf, levelsOf, gauges: [g] })).split("\n").find((l) => l.startsWith("| wordmath"));
  assert.match(line(cut), / \[budget; 1 of 1 miss timed out; or no break: a steady 67% right fits this walk too\] · 3 trials /);
  assert.match(line(gauge), / \[or no break: a steady 67% right fits this walk too\] · 3 trials /);
  const clear = [1, 2, 3, 4].map((index) => ({ level: 8, rung: 5, index, correct: true }));
  assert.match(line({ ...gauge, gauge: { ...gauge.gauge, byFamily: { wordmath: { ...gauge.gauge.byFamily.wordmath, path: clear, stopped: "ceiling" } } } }), /clears the ladder \(≥ 8\) · 4 trials /);
});
