// Where the changes made side by side after 0.5.0 meet: a run's own limits, tiered prices, gauges side by
// side, and the readers (a "malformed" reply — a tool call the server could not read — is the model's
// failure; a treated variant is no second model). Each has tests of its own; these are about what one
// says of another's rows. Rows and walks are made here: no model, no endpoint, no saved run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize, twoByTwo, describeBox } from "../src/runner.js";
import { printSummary, runLimitLines } from "../src/report.js";
import { newStaircase, estimateOf, runGauge, rereadGauge, describeGauge, callNote, notesBeside, readingMarks, newestReadings, ladderTable, ladderNotes, walkEnded } from "../src/gauge.js";
import { laddersCommand, gaugeOf } from "../src/cli-extra.js";
import { buildCard, cardMarkdown } from "../src/card.js";
import { costCapFor, describeCap, pricingFor } from "../src/prices.js";
import { describeLimit } from "../src/providers/index.js";
import { rowsToCsv } from "../src/export.js";

const UNREAD = "local:g: the provider reported an error mid-stream: XML syntax error on line 4: element <function> closed by </parameter> — the stream from http://h/v1/chat/completions ended early";
const row = (over = {}) => ({ task: "t", mode: "harness", client: "local:m", model: "m", index: 1, correct: true, reason: "", latencyMs: 5, toolCalls: [], toolResults: [], usage: null, error: null, ...over });

// ---- the 2×2 and a treated variant ------------------------------------------------------------------

const MODES = ["noHarness", "schemaOnly", "toolOnly", "harness"];
// `right` of four trials per mode, for one task and client.
const cells = (client, right, over = {}) => Object.entries(right).flatMap(([mode, n]) => [1, 2, 3, 4].map((index) => row({ task: over.task ?? "health", client, mode, index, correct: index <= n, ...over })));
const variant = (right, over = {}) => cells("local:m@format:nowork", right, { baseClient: "local:m", format: { how: "nowork", applied: true }, ...over });

test("the 2×2 is over the plain models, as the headline is: a treated variant's cells are left out and counted", () => {
  const plain = cells("local:m", { noHarness: 2, schemaOnly: 2, toolOnly: 4, harness: 4 });
  // The variant loses its schema corners: pooled, that read as the schema's doing (-25 pp of it).
  const rows = [...plain, ...variant({ noHarness: 2, schemaOnly: 0, toolOnly: 4, harness: 2 })];
  const box = twoByTwo(summarize(rows));
  assert.deepEqual([box.toolsEffect, box.schemaEffect, box.interaction, box.matched, box.total, box.treated, box.treatedOnly], [50, 0, 0, 1, 1, 1, false]);
  assert.deepEqual(box.grid, twoByTwo(summarize(plain)).grid);
  assert.equal(describeBox(box), "1 cell of treated variants left out");
  assert.equal(describeBox(twoByTwo(summarize(plain))), "", "every cell of the run: nothing to say");
  const said = [];
  printSummary(summarize(rows), { log: (l) => said.push(l) });
  assert.match(said.join("\n"), /tools effect \+50\.0pp · schema effect \+0\.0pp · interaction \+0\.0pp\n {3}1 cell of treated variants left out/);
});

test("the 2×2's modes are the plain models' own; a run where only variants ran them says so", () => {
  // Three modes for the plain model, four for the variant: the plain box has three corners, not none.
  const three = twoByTwo(summarize([...cells("local:m", { noHarness: 0, toolOnly: 4, harness: 4 }), ...cells("local:m", { noHarness: 1 }, { task: "reason" }), ...variant({ noHarness: 0, schemaOnly: 0, toolOnly: 0, harness: 0 })]));
  assert.deepEqual([three.toolsEffect, three.grid.schemaOnly, three.dropped], [100, null, ["reason|local:m"]]);
  assert.equal(describeBox(three), "over 1 of 2 task × model cells (those scored in every mode shown); 1 cell of treated variants left out");
  const only = twoByTwo(summarize([...cells("local:m", { noHarness: 2, harness: 4 }), ...variant({ noHarness: 0, schemaOnly: 0, toolOnly: 4, harness: 4 })]));
  assert.deepEqual([only.toolsEffect, only.treatedOnly, only.treated], [100, true, 0]);
  assert.match(describeBox(only), /^over 1 of 2 task × model cells .*; of treated variants only: no plain model has a task scored in the modes shown$/);
  assert.equal(twoByTwo(summarize(MODES.slice(0, 2).flatMap((m) => cells("local:m", { [m]: 1 })))), null);
});

// ---- a tool call the server could not read, in a walk -------------------------------------------------

const LADDER = [2, 3, 4, 5, 6, 8, 10, 12];
// A gauge run as it is saved: right up to `limit`, and past it whatever `past` makes of the row.
function gaugeRun(id, limit, { client = "local:g", past = { reason: "wrong" }, stopped = null, limits = null, day = 1, before = [] } = {}) {
  const s = newStaircase({ ladder: LADDER, maxTrials: 16 });
  const rows = [...before];
  for (let t = s.next(); t; t = s.next()) {
    const ok = t.level <= limit;
    s.record(ok);
    rows.push(row({ task: `wordmath${t.level}`, client, index: t.index, seed: t.level * 100 + t.index, correct: ok, ...(ok ? {} : past), gauge: { family: "wordmath", level: t.level, step: s.trials.length, visit: t.visit, counted: true } }));
  }
  const f = { family: "wordmath", mode: "harness", ladder: LADDER, path: s.trials, reversals: s.reversals, stopped: stopped ?? s.stopped, lost: before.length, ...estimateOf(s.trials, LADDER) };
  const createdAt = `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  return {
    id, createdAt, status: "done", source: "cli", parent: null, warnings: [], rows,
    config: { tasks: [...new Set(rows.map((r) => r.task))], modes: ["harness"], clients: [client], count: 8, instanceSeed: 2026, modelParams: {}, ...(limits ? { limits } : {}), gauge: { families: ["wordmath"], maxTrials: 16 } },
    gauge: { client, mode: "harness", instanceSeed: 2026, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily: { wordmath: f } },
  };
}
const unread = { error: UNREAD, errorKind: "malformed", reason: "exception" };
const NOTE = "2 of 2 misses were tool calls the server could not read";

test("a walk whose misses were unreadable tool calls says so beside its reading: live, read again, on the ladders and on the card", async () => {
  const fam = { family: "wordmath", ladder: LADDER, taskFor: (level) => ({ name: `wordmath${level}`, harness: { prompt: "p" } }) };
  const live = await runGauge({ client: { name: "local:g", model: "g" }, families: [fam], instanceSeed: 1, runOne: async ({ task, index }) => row({ task: task.name, client: "local:g", index, ...(Number(task.name.slice(8)) <= 5 ? {} : { correct: false, ...unread }) }) });
  assert.equal(callNote(live.gauge.byFamily.wordmath), NOTE);
  assert.match(describeGauge(live.gauge), new RegExp(`▄▄▅×▄▄▅×▄▄ {2}\\[${NOTE}\\]`));

  // Saved before a step kept it: the rows say.
  const run = gaugeRun("g1", 5, { past: unread });
  assert.equal(callNote(run.gauge.byFamily.wordmath), "");
  const r = newestReadings([gaugeOf(run)]).wordmath;
  assert.deepEqual([notesBeside(r), readingMarks(r)], [[NOTE], "m"]);
  const wrong = newestReadings([gaugeOf(gaugeRun("g2", 5, { client: "local:w" }))]).wordmath;
  assert.deepEqual([notesBeside(wrong), readingMarks(wrong), wrong.breaks], [[], "", r.breaks], "the same walk of a model that answers wrong has nothing beside it");
  assert.ok(ladderNotes(ladderTable([{ name: "a", readings: { wordmath: wrong } }, { name: "b", readings: { wordmath: r } }])).some((n) => /^\[m\] a tool call there could not be read by the server/.test(n)));
  const card = buildCard({ client: "local:g", rows: run.rows, gauges: [gaugeOf(run)] });
  assert.match(cardMarkdown(card), new RegExp(`\\| wordmath \\| breaks at 5\\.6 \\(5\\.2–6\\.4\\) \\[${NOTE}\\] · 8 trials`));
});

test("a walk of the days when such a reply was filed as an outage: not called the endpoint's, and said to be without a miss", () => {
  const lost = (over) => row({ task: "wordmath5", client: "local:g", correct: false, reason: "exception", gauge: { family: "wordmath", level: 5, step: 1, visit: 1, counted: false, lost: true }, ...over });
  const run = gaugeRun("old", 12, { before: [lost({ error: UNREAD, errorKind: "transport", errorSource: "endpoint" }), lost({ error: "local:g: fetch failed", errorKind: "transport", errorSource: "endpoint" })] });
  const g = rereadGauge(run.gauge, run.rows), f = g.byFamily.wordmath;
  assert.deepEqual([f.lost, f.leftOut, f.trials], [1, 1, run.gauge.byFamily.wordmath.trials], "the walk stays the one that was walked");
  assert.match(describeGauge(g), /\(1 lost to the endpoint\) {2}\[a tool call the server could not read was run again and not counted: a walk today counts it as a miss\]/);
  assert.equal(readingMarks(f), "m");
  assert.deepEqual(rereadGauge(g, run.rows), g, "read twice it counts once");
  assert.deepEqual(rereadGauge(g).byFamily.wordmath.leftOut, 1, "and keeps it where the rows are not at hand");
  // The CSV of such a row names no endpoint beside the kind that says it was up.
  const csv = rowsToCsv(run).split("\n").filter((l) => /malformed|transport/.test(l)).map((l) => l.match(/(malformed|transport),(\w*),/).slice(1));
  assert.deepEqual(csv, [["malformed", ""], ["transport", "endpoint"]]);
});

// ---- readings and the limits they were taken under -----------------------------------------------------

test("a walk its cost cap ended is a cut one, and a reading taken under another time limit says so", async () => {
  assert.equal(walkEnded({ trials: 5, stopped: "cost" }), false);
  assert.deepEqual([describeLimit("local:m", 900_000), describeLimit("local:m", 300_000), describeLimit("codex:m", 60_000), describeLimit("local:m", undefined)], ["900 s a request (default 300 s)", "", "60 s a trial (default 300 s)", ""]);
  const dir = mkdtempSync(join(tmpdir(), "together-"));
  try {
    mkdirSync(join(dir, "runs"));
    const runs = [
      gaugeRun("a", 5, { client: "local:a", limits: { "local:a": 300_000 } }),
      gaugeRun("b", 8, { client: "local:b", limits: { "local:b": 900_000 } }),
      gaugeRun("c", 12, { client: "local:c", stopped: "cost" }),
    ];
    for (const r of runs) writeFileSync(join(dir, "runs", `${r.id}.json`), JSON.stringify(r));
    const say = async (...args) => { const L = []; assert.equal(await laddersCommand(args, { log: (x) => L.push(x), error: (x) => L.push(x), dir: join(dir, "runs") }), 0, L.join("\n")); return L.join("\n"); };
    const text = await say("local:a", "local:b", "local:c");
    assert.match(text, /by hand, by the provider's filter, by a budget or by a cost cap stands only where no walk finished, marked \[c\]/);
    assert.match(text, /clears >= 12 \[c\]/);
    assert.match(text, /^\[c\] cut: .*a cost cap/m);
    assert.deepEqual(text.split("\n").filter((l) => /time limit/.test(l)), ["local:b was gauged under a time limit of 900 s a request (default 300 s): wordmath"]);
    const json = JSON.parse(await say("local:a", "local:b", "--json")).families[0].readings;
    assert.deepEqual([json["local:a"].limit, json["local:b"].limit], [null, "900 s a request (default 300 s)"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- a cost cap and a price with tiers ------------------------------------------------------------------

const TIERED = { id: "claude-code:x", input: 1, cachedInput: null, output: 1, per: 1e6, currency: "USD", asOf: "2026-12-24", tiers: [{ rule: "over 200000", least: 200_001, bills: "request", input: 2, cachedInput: null, output: 2 }] };
const table = { file: "prices.json", entries: { "claude-code:x": TIERED } };
const arm = { name: "claude-code:x", model: "x" };
const tokens = (n) => ({ prompt_tokens: n, completion_tokens: 0, total_tokens: n });
const spend = (r) => { const cap = costCapFor(1, [arm], { table }); cap.begin(); cap.end({ client: arm.name, harness: "claude-code", ...r }); return cap; };

test("a cap reads a tiered price request by request, and says which trials are in it at a rate that may be too low", () => {
  // Routed to an id the table does not list, so the row has no price: at its client's own entry the
  // 300k request is billed at the long prompt's rate, 0.6 + 0.1.
  const routed = spend({ usage: tokens(400_000), turns: [{ usage: tokens(300_000) }, { usage: tokens(100_000) }], cost: null }).spent();
  assert.deepEqual([routed.amount.toFixed(6), routed.unseen, routed.understated], ["0.700000", 0, undefined]);
  // An arm that does not keep its requests apart: $0.90 at the base rate, up to twice that in truth.
  const usage = tokens(900_000);
  const cost = pricingFor(table)(arm, usage, { row: { harness: "claude-code", usage } });
  assert.equal(cost.mayBeUnderstated, true);
  for (const given of [cost, null]) {
    const cap = spend({ usage, cost: given });
    assert.deepEqual(cap.spent(), { amount: 0.9, currency: "USD", unseen: 0, understated: 1 });
    assert.match(describeCap(cap)[1], /; 1 trial\(s\) are in the amount at the base rate and may have cost more: /);
  }
  // A saved run says it again under its header, with the time limit it was given.
  assert.deepEqual(runLimitLines({ config: { limits: { "local:m": 900_000 }, maxCost: 1 }, spent: { amount: 0.9, currency: "USD", unseen: 2, understated: 1 } }), [
    "time limit: 900 s a request (default 300 s) for local:m",
    "cost cap: $0.90 of $1.00 spent (2 trial(s) gave no usage to price; 1 trial(s) may have cost more: long prompts, requests not kept apart)",
  ]);
  assert.deepEqual(runLimitLines({ config: { limits: { "local:m": 300_000 } } }), []);
  assert.deepEqual(runLimitLines({ config: { maxCost: 1 }, spent: { amount: 1, currency: "USD", unseen: 0 } }), ["cost cap: $1.00 of $1.00 spent"]);
});
