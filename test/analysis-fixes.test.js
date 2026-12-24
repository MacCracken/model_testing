// The index read as measurements: a run and its fills are one, error rows are not wrong answers,
// a gate's regressions are about the run it gates — and the index's own upkeep (columns added
// later, a run a stopped server left "running"). Everything through the store, in a scratch
// RESULTS_DIR; no model, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "hb-analysis-"));
process.env.RESULTS_DIR = dir;
process.env.LINEAGE_FILE = join(dir, "lineage.json");
writeFileSync(process.env.LINEAGE_FILE, "{}");
const { saveRun, loadRun, listRuns } = await import("../src/results.js");
const store = await import("../src/store.js");
const { regressionsForClient, gateRun, parseGate } = await import("../src/gates.js");
const { seriesFor, regressionsFor } = await import("../src/trends.js");
const { listTasks } = await import("../src/tasks/registry.js");
const caps = Object.fromEntries(listTasks().map((t) => [t.name, t.capabilities]));

const row = (task, client, index, correct, over = {}) => ({ index, task, mode: "harness", client, model: client, correct, reason: correct ? "ok" : "no", error: null, toolCalls: [], latencyMs: 100, usage: { total_tokens: 10 }, seed: index, startedAt: "2026-09-01T00:00:00.000Z", ...over });
const lost = (task, client, index, why = "fetch failed — is http://h reachable?") => row(task, client, index, false, { reason: "exception", error: `${client}: ${why}`, errorKind: /timed out/.test(why) ? "timeout" : "transport", latencyMs: 5, usage: null });
const run = (id, day, rows, over = {}) => ({ id, createdAt: `2026-09-${day}T00:00:00.000Z`, finishedAt: `2026-09-${day}T00:10:00.000Z`, status: "done", source: "cli", config: { tasks: [...new Set(rows.map((r) => r.task))], modes: ["harness"], clients: [...new Set(rows.map((r) => r.client))], count: 4 }, versions: null, warnings: [], rows, ...over });
const many = (task, client, pattern, from = 1) => [...pattern].map((ch, i) => (ch === "x" ? lost(task, client, from + i) : row(task, client, from + i, ch === "1")));

test("the pooled cell views read scored trials, and a run with its fill is one measurement", () => {
  // The parent lost all four dialogue trials to the endpoint; its fill scored them 4/4.
  saveRun(run("20260911T000000-pare", "11", [...many("dialogue2", "a:m", "xxxx"), ...many("chain", "a:m", "11xx"), ...many("lookup", "a:m", "xxxx")]));
  saveRun(run("20260919T000000-fill", "19", many("dialogue2", "a:m", "1111"), { parent: { id: "20260911T000000-pare", kind: "fill" } }));
  const c = store.cellHistory({ task: "dialogue2", client: "a:m" });
  assert.deepEqual([c.correct, c.trials, c.errors, c.runs, c.correctPct], [4, 4, 0, 1, 100], "4/4 over one measurement — not 4/8 across two runs");
  assert.deepEqual(c.history.map((h) => [h.run_id, h.correct, h.runs, h.errors, h.created_at.slice(0, 10)]), [["20260911T000000-pare", 4, 4, 0, "2026-09-11"]], "the entry is the run that was filled, on its own date");
  // Error rows nothing has filled are counted beside the rate, never in it.
  const half = store.cellHistory({ task: "chain", client: "a:m" });
  assert.deepEqual([half.correct, half.trials, half.errors, half.correctPct], [2, 2, 2, 100]);
  assert.equal(store.trend({ task: "chain", client: "a:m" })[0].avg_latency_ms, 100, "latency is of the scored trials");
  // A cell that only ever lost its trials is not the model's worst cell: it has no scored trial.
  const all = store.cellHistory({ task: "lookup", client: "a:m" });
  assert.deepEqual([all.correct, all.trials, all.errors, all.correctPct], [0, 0, 4, null]);
  const worst = store.worstCells({ minTrials: 1, limit: 50 }).filter((w) => w.client === "a:m");
  assert.deepEqual(worst.map((w) => [w.task, w.correct, w.trials, w.errors, w.run_count]), [["dialogue2", 4, 4, 0, 1], ["chain", 2, 2, 2, 1]]);
  assert.deepEqual(store.worstCells({ minTrials: 4, limit: 50 }).filter((w) => w.client === "a:m").map((w) => w.task), ["dialogue2"], "the floor is of scored trials");
});

test("measurementRows folds a fill into its root, applies the dates to the measurement, and the index lists a run's fills", () => {
  // p (09-11) ← fill (09-19) from the test above; add a fill of that fill, a replay, and an orphan fill.
  saveRun(run("20260920T000000-fil2", "20", many("lookup", "a:m", "10", 1), { parent: { id: "20260919T000000-fill", kind: "fill" } }));
  saveRun(run("20260921T000000-repl", "21", many("chain", "a:m", "1111"), { parent: { id: "20260911T000000-pare", kind: "replay" } }));
  saveRun(run("20260922T000000-orph", "22", many("chain", "a:m", "0000"), { parent: { id: "20260101T000000-gone", kind: "fill" } }));
  const rows = store.measurementRows({ client: "a:m" });
  const byRun = (list) => Object.fromEntries([...new Set(list.map((r) => r.runId))].map((id) => [id, list.filter((r) => r.runId === id).length]));
  assert.deepEqual(byRun(rows), { "20260911T000000-pare": 2 + 4 + 2, "20260921T000000-repl": 4, "20260922T000000-orph": 4 }, "both fills are the parent's; a replay is a second measurement; a fill whose parent is gone stays a run of its own");
  assert.ok(rows.every((r) => r.runId !== "20260911T000000-pare" || r.createdAt.startsWith("2026-09-11")));
  assert.ok(rows.every((r) => typeof r.correct === "boolean" && r.index >= 1 && r.params && typeof r.params === "object"), "scored rows, shaped for trends.js");
  // A cutoff between the parent and its fill: the measurement is before it, so none of its rows come back.
  assert.deepEqual(Object.keys(byRun(store.measurementRows({ client: "a:m", since: "2026-09-15" }))), ["20260921T000000-repl", "20260922T000000-orph"]);
  assert.deepEqual(Object.keys(byRun(store.measurementRows({ client: "a:m", upTo: "2026-09-11T00:00:00.000Z" }))), ["20260911T000000-pare"]);
  assert.equal(byRun(store.measurementRows({ client: "a:m", upTo: "2026-09-11T00:00:00.000Z" }))["20260911T000000-pare"], 8, "its fills come with it, whatever their own dates");
  assert.deepEqual(store.measurementRows({ clients: [] }), []);
  assert.equal(store.measurementRows({ clients: ["a:m", "nobody"] }).length, rows.length);
  // One point per measurement in the series a sparkline draws.
  assert.deepEqual(seriesFor(rows, caps, { mode: "harness" }).map((p) => p.runId), ["20260911T000000-pare", "20260921T000000-repl", "20260922T000000-orph"]);

  assert.deepEqual(store.fillsOf("20260911T000000-pare").map((h) => [h.id, h.parent.id]), [["20260919T000000-fill", "20260911T000000-pare"], ["20260920T000000-fil2", "20260919T000000-fill"]], "oldest first, the fill of the fill included; the replay is not one");
  assert.deepEqual(store.fillsOf("20260921T000000-repl"), []);
  const merged = store.runWithFills("20260911T000000-pare");
  assert.deepEqual(merged.filledFrom, ["20260919T000000-fill", "20260920T000000-fil2"]);
  assert.deepEqual(merged.rows.map((r) => `${r.task}#${r.index}:${r.error ? "lost" : r.correct ? "pass" : "fail"}`), [
    "dialogue2#1:pass", "dialogue2#2:pass", "dialogue2#3:pass", "dialogue2#4:pass", "chain#1:pass", "chain#2:pass", "chain#3:lost", "chain#4:lost", "lookup#1:pass", "lookup#2:fail", "lookup#3:lost", "lookup#4:lost",
  ]);
  assert.equal(merged.filled, 6);
  assert.equal(loadRun("20260911T000000-pare").rows.filter((r) => r.error).length, 10, "the parent's file is as it was");
  assert.equal(store.runWithFills("20260101T000000-gone"), null);
  assert.deepEqual(store.runWithFills("20260921T000000-repl").filledFrom, []);
});

test("a regression flag survives the fill of the run that raised it, and a gate's regressions are about the run it gates", async () => {
  saveRun(run("20260901T000000-r0r0", "01", many("health", "b:m", "11111111")));
  saveRun(run("20260902T000000-r1r1", "02", many("health", "b:m", "11111111")));
  // The latest run: 0/4, and four trials lost.
  saveRun(run("20260903T000000-r2r2", "03", many("health", "b:m", "0000xxxx")));
  const flagsOf = () => regressionsFor(store.measurementRows({ client: "b:m", baseOnly: true }), caps);
  assert.deepEqual(flagsOf().flags.map((f) => [f.capability, f.later.correct, f.later.runs, f.latestRuns]), [["tool-use", 0, 4, ["20260903T000000-r2r2"]]]);
  saveRun(run("20260904T000000-f2f2", "04", many("health", "b:m", "0000", 5), { parent: { id: "20260903T000000-r2r2", kind: "fill" } }));
  assert.deepEqual(flagsOf().flags.map((f) => [f.capability, f.later.correct, f.later.runs, f.latestRuns]), [["tool-use", 0, 8, ["20260903T000000-r2r2"]]], "filling the holes does not erase the flag");

  // The client's index state has one flag. Asked about a run, the gate counts that run's own.
  assert.equal((await regressionsForClient("b:m")).flags, 1);
  const about = (id) => regressionsForClient("b:m", { runId: id, upTo: loadRun(id).createdAt });
  assert.deepEqual(await about("20260902T000000-r1r1"), { flags: 0, compared: 1, runs: 2, detail: null }, "the second run stood at 8/8 against 8/8: the later run's drop is not its");
  assert.equal((await about("20260903T000000-r2r2")).flags, 1);
  assert.equal((await about("20260904T000000-f2f2")).flags, 1, "a fill is gated as the run it fills");
  assert.match((await about("20260901T000000-r0r0")).detail, /no earlier run of these tasks/);
  assert.match((await regressionsForClient("b:m", { runId: "20260101T000000-gone", upTo: "2026-01-01T00:00:00.000Z" })).detail, /no scored trial of this run in the index/);

  const gate = async (id) => (await gateRun(loadRun(id), { gates: [parseGate("regressions<=0")], capabilitiesOf: caps })).byClient["b:m"].results[0];
  assert.equal((await gate("20260902T000000-r1r1")).verdict, "pass");
  const failed = await gate("20260903T000000-r2r2");
  assert.equal(failed.verdict, "fail");
  assert.match(failed.reason, /1 flag\(s\) over 1 comparison\(s\) — tool-use@harness 100%→0%/);
});

test("a column added to an existing index, or an index written by another version, is filled by the next pass", () => {
  const files = readdirSync(join(dir, "runs")).filter((f) => f.endsWith(".json")).length;
  assert.deepEqual([store.indexRuns().indexed, store.indexRuns().skipped], [0, files], "nothing to do on an index that is current");
  const errorKinds = () => store.rawQuery("select count(*) as n from trials where error is not null and error_kind is not null")[0].n;
  const before = errorKinds();
  assert.ok(before > 0);
  // Stand in for an index built before `error_kind` existed: drop the column behind the store's back.
  store.closeStore();
  const raw = new DatabaseSync(store.dbPath());
  raw.exec("alter table trials drop column error_kind");
  raw.close();
  let pass = store.indexRuns(); // reopening adds the column back — empty for every run already indexed
  assert.deepEqual([pass.indexed, pass.skipped], [files, 0], "so every file is read again");
  assert.equal(errorKinds(), before, "and the column is filled");
  assert.equal(store.indexRuns().indexed, 0, "once");

  // The same when what the indexer derives changed without a column: the version the index was written under differs.
  store.closeStore();
  const old = new DatabaseSync(store.dbPath());
  old.exec("pragma user_version = 0");
  old.close();
  pass = store.indexRuns();
  assert.deepEqual([pass.indexed, pass.skipped], [files, 0]);
  assert.equal(store.indexRuns().indexed, 0);
});

// Until 2026-12-23 this pinned status "cancelled" and its own wording, while the web server (the one
// caller a "running" file has) settles such a file as "interrupted" with another sentence: one run,
// two readings, by whichever met it first. The store now says what the server says, and — like the
// server — asks the process the run names before it believes the file's age.
test("a run a stopped server left running is settled: interrupted, summarized, indexed, and its holes can be found", () => {
  // As the web server's last per-trial save leaves it: status running, three of four trials, no summary.
  const stale = run("20260905T000000-stal", "05", many("health", "c:m", "110"), { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 3, total: 4 } });
  const live = run("20260906T000000-live", "06", many("health", "c:m", "1"), { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 1, total: 4 } });
  const fresh = run("20260907T000000-fres", "07", many("health", "c:m", "1"), { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 1, total: 4 } });
  for (const r of [stale, live, fresh]) saveRun(r);
  const trialsOf = (id) => store.rawQuery(`select count(*) as n from trials where run_id = '${id}'`)[0].n;
  assert.equal(trialsOf(stale.id), 0, "a running run's trials are not indexed");
  // The stale and the live file were last written an hour ago; the fresh one just now.
  const hourAgo = new Date(Date.now() - 3600_000);
  // A microsecond short of the millisecond, which is how Node 22 stores about half of all times.
  const stored = (hourAgo.getTime() - 0.001) / 1000;
  for (const r of [stale, live]) utimesSync(join(dir, "runs", `${r.id}.json`), stored, stored);

  const settled = store.settleStaleRuns({ olderThanMs: 600_000, isLive: (id) => id === live.id });
  assert.deepEqual(settled, [{ id: stale.id, completed: 3, total: 4 }], "not the run this process holds, not the one another process saved a moment ago");
  const back = loadRun(stale.id);
  assert.equal(back.status, "interrupted", "the status the web server gives a run it finds like this");
  assert.equal(back.finishedAt, hourAgo.toISOString(), "it finished when it was last saved");
  assert.equal(back.rows.length, 3);
  assert.deepEqual(back.progress, { completed: 3, total: 4 });
  assert.equal(back.summary.byMode.harness.correct, 2, "a summary of the rows it holds");
  assert.equal(back.warnings.at(-1), "the server stopped while this run was in flight — 3 of 4 trials were scored; run the rest with: node src/cli.js replay 20260905T000000-stal --holes");
  assert.ok(back.warnings.at(-1).startsWith(store.INTERRUPTED_NOTE));
  assert.equal(trialsOf(stale.id), 3, "and its trials are in the index now");
  assert.equal(store.cellHistory({ task: "health", client: "c:m" }).trials, 3);
  assert.equal(loadRun(live.id).status, "running");
  assert.equal(loadRun(fresh.id).status, "running");
  assert.deepEqual(store.settleStaleRuns({ olderThanMs: 600_000, isLive: (id) => id === live.id }), [], "nothing left to settle");
  // With no guard to hold it back (the server that owned them is gone), the others follow.
  assert.deepEqual(store.settleStaleRuns({ olderThanMs: 0 }).map((s) => s.id).sort(), [live.id, fresh.id].sort());
});

test("a running file that names its holder is settled when that process is gone, whatever the file's age", () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid; // a process that has already exited
  const hourAgo = new Date(Date.now() - 3600_000);
  const running = (id, day, pid) => run(id, day, many("health", "c:m", "1"), { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 1, total: 4 }, owner: { pid } });
  // Another live process holds it (a second bench server on these results), though the file is an hour old.
  const held = running("20260908T000000-held", "08", process.ppid);
  // Its server is gone: settled at once, however recently it wrote.
  const gone = running("20260908T000100-gone", "08", dead);
  // Says this process holds it, and this process does not: the pid of an earlier life.
  const mine = running("20260908T000200-mine", "08", process.pid);
  for (const r of [held, gone, mine]) saveRun(r);
  utimesSync(join(dir, "runs", `${held.id}.json`), hourAgo, hourAgo);
  // What can be told beyond "the pid answers" is told in test/analysis-fixes2.test.js; here the
  // machine has been up for longer than the file is old (`bootedAt: 0` — a test machine may have
  // booted within the hour) and nothing says when the process at the pid started.
  const told = { bootedAt: 0, startOf: () => null };
  const settled = store.settleStaleRuns({ olderThanMs: 600_000, ...told });
  assert.deepEqual(settled.map((s) => s.id).sort(), [gone.id, mine.id]);
  assert.equal(loadRun(held.id).status, "running", "an old file under a live owner is a slow trial, not an orphan");
  assert.equal(loadRun(gone.id).status, "interrupted");
  assert.match(loadRun(gone.id).warnings.at(-1), /^the server stopped while this run was in flight — 1 of 4 trials were scored; run the rest with: node src\/cli\.js replay 20260908T000100-gone --holes$/);
  // What this process holds is never settled, whoever the file names.
  saveRun(running("20260908T000300-here", "08", process.pid));
  assert.deepEqual(store.settleStaleRuns({ ...told, isLive: (id) => id === "20260908T000300-here" }), []);
  // The owner's word can be asked of something else (a test, another way to know).
  assert.deepEqual(store.settleStaleRuns({ alive: () => false, isLive: (id) => id === "20260908T000300-here" }).map((s) => s.id), [held.id]);
  assert.deepEqual(store.settleStaleRuns({ olderThanMs: 0 }).map((s) => s.id), ["20260908T000300-here"]);
});

test("a save is all or nothing, and what a cut-short one leaves behind is not a run", () => {
  const r = run("20260908T000000-atom", "08", many("health", "d:m", "1"));
  saveRun(r);
  const p = join(dir, "runs", `${r.id}.json`);
  assert.ok(!existsSync(`${p}.tmp`), "the temporary file is renamed over the run file");
  assert.equal(JSON.parse(readFileSync(p, "utf8")).id, r.id);
  // A process killed mid-write leaves a partial temporary file; the run file is still whole.
  writeFileSync(`${p}.tmp`, '{"id":"20260908T000000-atom","rows":[{"tas');
  writeFileSync(join(dir, "runs", "20260909T000000-half.json.tmp"), '{"id":"20260909T000000-half","conf');
  assert.equal(loadRun(r.id).rows.length, 1);
  assert.ok(!listRuns({ limit: 500 }).some((h) => h.id.includes(".tmp") || h.id === "20260909T000000-half"));
  const pass = store.indexRuns();
  assert.equal(pass.removed, 0);
  assert.equal(store.queryRuns({ q: "half" }).length, 0);
  assert.deepEqual(store.compactRuns({ olderThanDays: 0, now: Date.parse("2027-01-01T00:00:00Z") }).files.filter((f) => /tmp|half/.test(f.id)), []);
  // The next save of the run writes over the leftover.
  saveRun({ ...r, status: "done", rows: [...r.rows, row("health", "d:m", 2, true)] });
  assert.ok(!existsSync(`${p}.tmp`));
  assert.equal(loadRun(r.id).rows.length, 2);
});
