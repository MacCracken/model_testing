// The scorecard and trend views ([49]): a family across its checkpoints, the regressions report
// and its delivery to a file or a webhook, the per-checkpoint stats behind the lineage graph, and
// a @format variant resolving to its checkpoint.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

const dir = mkdtempSync(join(tmpdir(), "hb-views-"));
process.env.LINEAGE_FILE = join(dir, "lineage.json");
const { writeFileSync } = await import("node:fs");
writeFileSync(process.env.LINEAGE_FILE, JSON.stringify({ "v:p": { family: "mine", checkpoint: "p", step: 100 }, "v:c": { family: "mine", checkpoint: "c", step: 200, parent: "v:p" } }));
const { lineageFor, familyMembers, loadLineage } = await import("../src/lineage.js");
const { familyScorecard, regressionsReport, lineageStats, seriesFor } = await import("../src/trends.js");
const { formatRegressions, writeReport, postReport, describeFlag } = await import("../src/notify.js");
const { sparklineText } = await import("../src/charts.js");

const caps = { health: ["tool-use"], reason: ["deduction"], chain: ["tool-use", "multi-step"] };
// rows(client, runId, createdAt, task, mode, correct-pattern)
const rows = (client, runId, at, task, mode, pattern) => [...pattern].map((ch, i) => ({ runId, createdAt: at, task, mode, client, index: i + 1, correct: ch === "1" }));

test("a family scorecard lines the checkpoints up per capability, in registry order, and pools the whole family", () => {
  const byClient = {
    "v:p": [...rows("v:p", "r1", "2026-09-01", "health", "harness", "1111"), ...rows("v:p", "r1", "2026-09-01", "reason", "harness", "1100"), ...rows("v:p", "r1", "2026-09-01", "health", "noHarness", "0000")],
    "v:c": [...rows("v:c", "r2", "2026-09-02", "health", "harness", "1100"), ...rows("v:c", "r2", "2026-09-02", "chain", "harness", "1000")],
  };
  const card = familyScorecard(byClient, caps, familyMembers("mine"));
  assert.deepEqual(card.members.map((m) => m.id), ["v:p", "v:c"]);
  assert.deepEqual(card.capabilities, ["deduction", "multi-step", "tool-use"]);
  assert.equal(card.members[0].byCapability["tool-use"].correctPct, 100);
  assert.equal(card.members[1].byCapability["tool-use"].correct, 3, "chain counts as tool-use too");
  assert.equal(card.members[1].byCapability["tool-use"].runs, 8);
  assert.equal(card.members[1].byCapability.deduction, undefined, "the child never ran a deduction task");
  assert.equal(card.members[0].trials, 12, "trials count every mode");
  assert.equal(card.pooled["tool-use"].byMode.harness.correct, 7);
  assert.equal(card.trials, 20);
  assert.equal(sparklineText(card.members.map((m) => m.byCapability["tool-use"]?.correctPct ?? null)), "█▄");
  assert.equal(familyScorecard(byClient, caps, familyMembers("mine"), { mode: "noHarness" }).members[1].byCapability["tool-use"], undefined);
});

// A client whose latest run fell from 8/8 to 0/8, a checkpoint at 0/8 whose parent stands at 8/8,
// and a client with one run only (nothing to compare).
const all = [
  ...rows("x", "r1", "2026-09-01", "health", "harness", "11111111"),
  ...rows("x", "r2", "2026-09-05", "health", "harness", "00000000"),
  ...rows("v:p", "r3", "2026-09-03", "health", "harness", "11111111"),
  ...rows("v:c", "r4", "2026-09-06", "health", "harness", "00000000"),
  ...rows("solo", "r5", "2026-09-06", "health", "harness", "1010"),
];

test("the regressions report lists every flag flat, sorted by the drop, with the kind and the tasks behind it", () => {
  const rep = regressionsReport(all, caps, loadLineage().entries, { now: new Date("2026-09-10T00:00:00Z") });
  assert.equal(rep.count, 2);
  assert.equal(rep.generatedAt, "2026-09-10T00:00:00.000Z");
  assert.deepEqual(rep.flags.map((f) => [f.kind, f.client, f.capability, f.mode, f.dropPp]), [["own", "x", "tool-use", "harness", 100], ["parent", "v:c", "tool-use", "harness", 100]]);
  const own = rep.flags[0];
  assert.deepEqual([own.from.correct, own.from.runs, own.to.correct, own.to.runs, own.earlierRuns, own.latestRuns, own.latestAt], [8, 8, 0, 8, 1, ["r2"], "2026-09-05"]);
  assert.deepEqual(own.perTask, [{ task: "health", n: 8, earlier: 8, later: 0 }]);
  assert.equal(rep.flags[1].parent, "v:p");
  assert.deepEqual(rep.clients.map((c) => [c.client, c.runs, c.own.flags.length, c.vsParent?.flags.length ?? null]), [["solo", 1, 0, null], ["v:c", 1, 0, 1], ["v:p", 1, 0, null], ["x", 2, 1, null]]);
  assert.equal(regressionsReport(all, caps, loadLineage().entries, { client: "x" }).count, 1);
  assert.equal(regressionsReport(all, caps, {}, { client: "v:c" }).count, 0, "without the registry there is no parent to compare");
  assert.match(describeFlag(own), /^x · tool-use · harness: 100% \(8\/8\) over 1 earlier run\(s\) → 0% \(0\/8\) in r2 \(2026-09-05; −100pp, p=0\.000\) — health 8→0\/8$/);
  assert.match(describeFlag(rep.flags[1]), /^v:c · tool-use · harness: 0% \(0\/8\) against parent v:p at 100% \(8\/8\)/);
});

test("the report is delivered as text, JSON or Markdown, to a file, or to a webhook", async () => {
  const rep = regressionsReport(all, caps, loadLineage().entries, { now: new Date("2026-09-10T00:00:00Z") });
  assert.match(formatRegressions(rep, "text"), /^2 regression flag\(s\) over 4 client\(s\) — 2026-09-10T00:00:00.000Z\nx · tool-use/);
  const md = formatRegressions(rep, "md");
  assert.match(md, /^## Regressions\n/);
  assert.match(md, /\| x \| tool-use \| harness \| 100% \(8\/8\) \| 0% \(0\/8\) \| −100pp \| 0\.000 \| health 8→0\/8 \|/);
  assert.match(md, /\| v:c \| tool-use \| harness \| 100% \(8\/8\) \(parent v:p\) \|/);
  assert.equal(JSON.parse(formatRegressions(rep, "json")).count, 2);
  const none = regressionsReport(all.filter((r) => r.client === "solo"), caps, {});
  assert.match(formatRegressions(none, "text"), /no regressions/);
  assert.match(formatRegressions(none, "md"), /No capability's latest band/);
  const out = join(dir, "nested", "regressions.json");
  writeReport(out, rep);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).flags.length, 2, "JSON by default, directories created");
  const mdFile = join(dir, "summary.md");
  writeReport(mdFile, rep, { format: "md" });
  assert.match(readFileSync(mdFile, "utf8"), /^## Regressions/);
  assert.ok(existsSync(mdFile));

  // A webhook: the JSON lands as the body.
  let received = null;
  const server = createServer((req, res) => { let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => { received = { headers: req.headers, body: JSON.parse(body) }; res.writeHead(202); res.end(); }); });
  await new Promise((r) => server.listen(0, r));
  after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  const r = await postReport(url, rep, { headers: { "x-token": "t" } });
  assert.deepEqual(r, { ok: true, status: 202 });
  assert.equal(received.body.count, 2);
  assert.equal(received.headers["content-type"], "application/json");
  assert.equal(received.headers["x-token"], "t");
  const bad = await postReport("http://127.0.0.1:1/nowhere", rep, { fetchImpl: async () => { throw new Error("refused"); } });
  assert.deepEqual(bad, { ok: false, status: 0, error: "refused" });
  const http500 = await postReport(url, rep, { fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.deepEqual(http500, { ok: false, status: 500 });
});

test("lineage stats: per registered checkpoint, trials, runs, the pooled harness rate and the flag counts; nothing for a checkpoint without runs", () => {
  const stats = lineageStats(all, caps, loadLineage().entries);
  assert.deepEqual(Object.keys(stats).sort(), ["v:c", "v:p"]);
  assert.deepEqual(stats["v:c"], { trials: 8, runs: 1, last: "2026-09-06", harnessN: 8, harnessCorrect: 0, harnessPct: 0, flags: { own: 0, parent: 1 } });
  assert.equal(stats["v:p"].harnessPct, 100);
  assert.deepEqual(stats["v:p"].flags, { own: 0, parent: 0 });
});

test("the series behind a sparkline: one point per run in date order, and a @format variant is still its checkpoint", () => {
  const s = seriesFor(all.filter((r) => r.client === "x"), caps, { mode: "harness" });
  assert.deepEqual(s.map((p) => [p.runId, p.byCapability["tool-use"].harness.correctPct]), [["r1", 100], ["r2", 0]]);
  assert.equal(sparklineText(s.map((p) => p.byCapability["tool-use"]?.harness?.correctPct ?? null)), "█▁");
  assert.equal(lineageFor("v:c@format:work").checkpoint, "c");
  assert.equal(lineageFor("v:c@stress:flaky").checkpoint, "c");
});

test("a fill is folded into the run it fills before rows are read by run: the flag survives the fill, and a run is never compared with its own fill", async () => {
  const { foldFills, measurementOf, regressionsFor } = await import("../src/trends.js");
  // E scored 8/8; the latest run A scored 0/4 and lost four trials; F fills those four.
  const E = rows("x", "E", "2026-09-01", "health", "harness", "11111111");
  const A = rows("x", "A", "2026-09-05", "health", "harness", "0000");
  const fill = (pattern) => rows("x", "F", "2026-09-06", "health", "harness", pattern).map((r) => ({ ...r, index: r.index + 4 }));
  const meta = { E: { parent_run: null, parent_kind: null, created_at: "2026-09-01" }, A: { parent_run: null, parent_kind: null, created_at: "2026-09-05" }, F: { parent_run: "A", parent_kind: "fill", created_at: "2026-09-06" } };

  const before = regressionsFor([...E, ...A], caps);
  assert.deepEqual(before.flags.map((f) => [f.earlier.correct, f.earlier.runs, f.later.correct, f.later.runs, f.latestRuns]), [[4, 4, 0, 4, ["A"]]]);
  // Unfolded, the fill is the latest run and the flag is compared away against its own parent.
  assert.deepEqual(regressionsFor([...E, ...A, ...fill("0000")], caps).flags, [], "the masking this guards against");
  const folded = foldFills([...E, ...A, ...fill("0000")], meta);
  assert.deepEqual([...new Set(folded.map((r) => `${r.runId}@${r.createdAt}`))], ["E@2026-09-01", "A@2026-09-05"], "the fill's rows take the parent's id and date");
  const after = regressionsFor(folded, caps);
  assert.deepEqual(after.flags.map((f) => [f.earlier.correct, f.earlier.runs, f.later.correct, f.later.runs, f.latestRuns]), [[8, 8, 0, 8, ["A"]]], "the same flag, now over the whole measurement");
  assert.deepEqual(after.latestRuns, ["A"]);
  // A fill at 0/4 whose parent's own trials were 4/4 is half of one run, not a regression inside it.
  const half = [...rows("x", "A", "2026-09-05", "health", "harness", "1111"), ...fill("0000")];
  assert.equal(regressionsFor(half, caps).flags.length, 1, "unfolded: a run flagged against its own fill");
  assert.deepEqual(regressionsFor(foldFills(half, meta), caps), { flags: [], compared: 0, latestRuns: [] });
  // One point per measurement in the series.
  assert.deepEqual(seriesFor(foldFills([...E, ...A, ...fill("0000")], meta), caps, { mode: "harness" }).map((p) => [p.runId, p.byCapability["tool-use"].harness.runs]), [["E", 8], ["A", 8]]);

  // The walk: a fill of a fill reaches the root; a replay is a run of its own; a fill whose parent is
  // gone stays one too; a cycle (hand-edited files) ends instead of spinning. A Map works as well.
  const runs = new Map(Object.entries({ ...meta, G: { parent_run: "F", parent_kind: "fill", created_at: "2026-09-07" }, R: { parent_run: "A", parent_kind: "replay", created_at: "2026-09-08" }, O: { parent_run: "gone", parent_kind: "fill", created_at: "2026-09-09" }, C1: { parent_run: "C2", parent_kind: "fill", created_at: "c1" }, C2: { parent_run: "C1", parent_kind: "fill", created_at: "c2" } }));
  assert.deepEqual(measurementOf("G", runs), { id: "A", createdAt: "2026-09-05" });
  assert.deepEqual(measurementOf("R", runs), { id: "R", createdAt: "2026-09-08" });
  assert.deepEqual(measurementOf("O", runs), { id: "O", createdAt: "2026-09-09" });
  assert.equal(measurementOf("C1", runs).id, "C2");
  assert.deepEqual(measurementOf("unknown", runs), { id: "unknown", createdAt: null });
  const kept = { runId: "unknown", createdAt: "t", task: "health" };
  assert.equal(foldFills([kept], runs)[0], kept, "a row of a run the index does not know is left as it is");
});

test("a public anchor's rows stay out of a checkpoint's pooled harness rate", async () => {
  const { isPublicRow } = await import("../src/trends.js");
  const withAnchors = { ...caps, gsm8k: ["public:arithmetic"] };
  const anchor = rows("v:c", "r4", "2026-09-06", "gsm8k", "harness", "1111");
  const stats = lineageStats([...all, ...anchor.map((r) => ({ ...r, source: "public" }))], withAnchors, loadLineage().entries);
  assert.deepEqual([stats["v:c"].trials, stats["v:c"].harnessN, stats["v:c"].harnessCorrect, stats["v:c"].harnessPct], [12, 8, 0, 0], "counted as trials, not pooled");
  // A row from before `source` was recorded is known by its task's capabilities.
  assert.equal(lineageStats([...all, ...anchor], withAnchors, loadLineage().entries)["v:c"].harnessN, 8);
  assert.equal(isPublicRow({ task: "gsm8k" }, withAnchors), true);
  assert.equal(isPublicRow({ task: "health" }, withAnchors), false);
  assert.equal(isPublicRow({ task: "unknown" }, withAnchors), false, "a task the registry does not know is not assumed to be an anchor");
});
