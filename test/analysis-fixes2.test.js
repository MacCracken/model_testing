// The second review's findings in the index and what reads it: a gate's parent gaps are about the
// run it gates, a free-form cell has no schema validity to report, a compaction keeps why a row
// failed, an index left by an older bench is brought up to date before it is asked, a pid that
// answers is not by itself the process that held a run, and a level a run minted is tagged like a
// registered one. Everything through the store, in a scratch RESULTS_DIR; no model, no server.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "hb-analysis2-"));
process.env.RESULTS_DIR = dir;
process.env.LINEAGE_FILE = join(dir, "lineage.json");
writeFileSync(process.env.LINEAGE_FILE, JSON.stringify({ "fake:base": { family: "fam", checkpoint: "base", step: 1 }, "fake:ckpt": { family: "fam", checkpoint: "ckpt", step: 2, parent: "fake:base" } }));
const { saveRun, loadRun } = await import("../src/results.js");
const store = await import("../src/store.js");
const { regressionsForClient, gateRun, parseGate } = await import("../src/gates.js");
const { capabilityMap, levelMap } = await import("../src/tasks/registry.js");
const { failureView } = await import("../src/failures.js");

const children = [];
after(() => { for (const c of children) c.kill("SIGKILL"); store.closeStore(); rmSync(dir, { recursive: true, force: true }); });

const row = (task, client, index, correct, over = {}) => ({ index, task, mode: "harness", client, model: client, correct, reason: correct ? "ok" : "no", error: null, toolCalls: [], latencyMs: 100, usage: { total_tokens: 10 }, seed: index, startedAt: "2026-09-01T00:00:00.000Z", ...over });
const run = (id, day, rows, over = {}) => ({ id, createdAt: `2026-09-${day}T00:00:00.000Z`, finishedAt: `2026-09-${day}T00:10:00.000Z`, status: "done", source: "cli", config: { tasks: [...new Set(rows.map((r) => r.task))], modes: [...new Set(rows.map((r) => r.mode))], clients: [...new Set(rows.map((r) => r.client))], count: 8, modelParams: {} }, versions: null, warnings: [], rows, ...over });
const many = (task, client, n, correct, over = {}) => Array.from({ length: n }, (_, i) => row(task, client, i + 1, correct, over));
const fileOf = (id) => join(dir, "runs", `${id}.json`);

// ACS-2. The own-flags side of the per-run regressions gate read only the tasks the gated run ran;
// the parent side was handed every row the checkpoint ever scored, so a run of `reason` failed on
// the gap an earlier run had left on wordmath4 (2026-12-23).
test("the regressions gate counts a gap against the lineage parent on the gated run's own rows, not on everything the checkpoint ran", async () => {
  saveRun(run("20260901T000000-base", "01", [...many("wordmath4", "fake:base", 8, true), ...many("reason", "fake:base", 8, true)]));
  saveRun(run("20260902T000000-ck01", "02", many("wordmath4", "fake:ckpt", 8, false)));
  saveRun(run("20260903T000000-ck02", "03", many("reason", "fake:ckpt", 8, true)));
  const caps = capabilityMap(["wordmath4", "reason"]);
  const about = (id) => regressionsForClient("fake:ckpt", { runId: id, upTo: loadRun(id).createdAt });
  const gate = async (id) => (await gateRun(loadRun(id), { gates: [parseGate("regressions<=0")], capabilitiesOf: caps })).byClient["fake:ckpt"].results[0];

  const good = await about("20260903T000000-ck02");
  assert.equal(good.flags, 0, `the run scored 8/8 on reason, as its parent did: ${good.detail}`);
  assert.ok(good.compared >= 1, "and it was compared with its parent, on reason");
  assert.equal((await gate("20260903T000000-ck02")).verdict, "pass");
  const bad = await gate("20260902T000000-ck01");
  assert.equal(bad.verdict, "fail", "the run that did fall under its parent still fails");
  assert.match(bad.reason, /vs parent arithmetic@harness 100%→0%/);
  // A later good run of the same task is judged as itself: the old 0/8 is not pooled into it.
  saveRun(run("20260904T000000-ck03", "04", many("wordmath4", "fake:ckpt", 8, true)));
  saveRun(run("20260905T000000-bas2", "05", many("wordmath4", "fake:base", 8, true)));
  assert.deepEqual((await about("20260904T000000-ck03")).detail?.match(/vs parent/g) ?? [], [], "ck03 is 8/8 against a parent at 8/8");
  // The client as a whole (no run named) still reads every row it has, as `cli regressions` does.
  assert.ok((await regressionsForClient("fake:ckpt")).compared >= 1);

  // A run the index does not hold (--no-save) was compared with nothing: unjudged, and the gate incomplete.
  const unsaved = await regressionsForClient("fake:ckpt", { runId: "20260906T000000-none", upTo: "2026-09-06T00:00:00.000Z" });
  assert.equal(unsaved.unjudged, true);
  const verdict = await gateRun({ ...run("20260906T000000-none", "06", many("reason", "fake:ckpt", 8, false)) }, { gates: [parseGate("regressions<=0")], capabilitiesOf: caps });
  assert.deepEqual([verdict.verdict, verdict.exitCode], ["incomplete", 2], "an all-wrong run nobody compared does not pass");
  // A run that is in the index with no scored trial has nothing to compare, and says so as before.
  saveRun(run("20260907T000000-lost", "07", many("reason", "fake:ckpt", 2, false, { error: "fake:ckpt: fetch failed", errorKind: "transport" })));
  const lost = await about("20260907T000000-lost");
  assert.deepEqual([lost.flags, lost.unjudged], [0, undefined]);
  assert.match(lost.detail, /no scored trial of this run in the index/);
});

// ACS-7. The trials-based trend divided the schema-valid rows by every scored row, so a free-form
// cell — no schema to be valid against — read 0 % in `query trend`, `query cell` and /api/cells,
// where the cells table and the CSV leave it empty.
test("trend and cellHistory report schema validity over the rows that had a schema, and null where none had", () => {
  const r = (mode, index, schemaValid) => row("reason", "sv:m", index, true, { mode, schemaValid, toolUseOk: null });
  saveRun(run("20260910T000000-schm", "10", [r("noHarness", 1, null), r("noHarness", 2, null), r("harness", 1, true), r("harness", 2, false)]));
  const cellOf = (mode) => store.rawQuery(`select schema_valid_pct as v from cells where run_id = '20260910T000000-schm' and mode = '${mode}'`)[0].v;
  const free = store.trend({ task: "reason", client: "sv:m", mode: "noHarness" })[0];
  assert.equal(free.schema_valid_pct, null, "no row had a schema: there is no rate, and 0 % would say every answer failed one");
  assert.equal(free.schema_valid_pct, cellOf("noHarness"), "as the cells table has it");
  const structured = store.trend({ task: "reason", client: "sv:m", mode: "harness" })[0];
  assert.equal(structured.schema_valid_pct, 50);
  assert.equal(structured.schema_valid_pct, cellOf("harness"));
  assert.equal(store.cellHistory({ task: "reason", client: "sv:m", mode: "noHarness" }).history[0].schema_valid_pct, null);
  // A cell where only some rows had a schema (an older row recorded none) is over those that did.
  saveRun(run("20260911T000000-schm", "11", [r("harness", 1, true), r("harness", 2, null), r("harness", 3, true)]));
  assert.equal(store.trend({ task: "reason", client: "sv:m", mode: "harness" })[1].schema_valid_pct, 100);
});

// compact-erases-failure-kinds. A compaction strips the answers, and the classifier reads a missing
// answer as one that never came: every failed row saved before failures were stamped (all but a
// handful of the archive) became delivery/empty, in the file's views and in the index.
test("a compaction stamps why each failed row failed before it strips the text that says so: the index and the views are the same after", () => {
  const f = (o) => row("wordmath4", "cp:m", 1, false, { seeded: true, toolCalls: [{ name: "calc", arguments: {} }], toolResults: [], schemaValid: true, structured: { answer: 6 }, answerText: "{\"answer\":6}", prompt: "p".repeat(400), ...o });
  const rows = [
    f({ index: 1, reason: "answered 6, expected 7 — off by less than 3%" }),
    f({ index: 2, reason: "answered 9, expected 7" }),
    f({ index: 3, task: "restock3", reason: "1 item(s) that were not low got modified (sku-3)" }),
    f({ index: 4, task: "restock3", reason: "2/3 items restocked", toolUseOk: false, toolUseReason: "never updated 1 of the 3 low items" }),
    f({ index: 5, task: "clarify2", reason: "restocked before asking which item was meant", dialogue: [{ user: "u", answer: "Done — I restocked sku-1." }, { user: "u2", answer: "ok" }] }),
    f({ index: 6, task: "clarify2", reason: "never asked which item was meant", dialogue: [{ user: "u", answer: "I restocked sku-1 for you." }, { user: "u2", answer: "ok" }] }),
    f({ index: 7, reason: "exception", error: "cp:m: request timed out after 120 s", answerText: "", structured: null, toolCalls: [], cutOff: { ttftMs: 900, ttfaMs: null, reasoningChars: 80_000, answerChars: 0, tail: "Wait, " } }), // an error row from before kinds were recorded
    f({ index: 8, reason: "answered 5, expected 7", failure: { kind: "value", detail: "near" } }), // stamped on its day: the stamp stands
    f({ index: 9, correct: true, reason: "ok" }),
  ];
  const id = "20260801T000000-cmpc";
  saveRun({ ...run(id, "01", rows), createdAt: "2026-08-01T00:00:00.000Z" });
  const indexed = () => store.rawQuery(`select trial_index as i, failure_kind as kind, failure_detail as detail from trials where run_id = '${id}' order by trial_index`).map((r) => ({ ...r }));
  const viewed = () => failureView(loadRun(id).rows).map((v) => ({ ...v, details: v.details.map(({ kind, detail, n }) => ({ kind, detail, n })) }));
  const before = indexed();
  assert.ok(new Set(before.filter((r) => r.kind).map((r) => `${r.kind}/${r.detail}`)).size >= 3, `the fixture fails in more than one way: ${JSON.stringify(before)}`);
  assert.deepEqual(before[7], { i: 8, kind: "value", detail: "near" });
  assert.deepEqual(before[8], { i: 9, kind: null, detail: null }, "a pass has no failure");

  const dry = store.compactRuns({ olderThanDays: 30, now: Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(dry.files.find((x) => x.id === id).applied, false);
  assert.equal(loadRun(id).rows[0].failure, undefined, "a dry run writes nothing");
  store.compactRuns({ olderThanDays: 30, apply: true, now: Date.parse("2026-12-01T00:00:00Z") });

  const back = loadRun(id);
  assert.ok(back.compacted);
  assert.ok(back.rows.every((r) => r.answerText === null && r.prompt === null), "the bulky text is gone");
  assert.equal(back.rows[4].dialogue[0].answer, null);
  assert.deepEqual(back.rows[6].cutOff, { ttftMs: 900, ttfaMs: null, reasoningChars: 80_000, answerChars: 0, tail: null }, "how far a cut-off reply had got stays; its text goes");
  assert.deepEqual(indexed(), before, "failure_kind and failure_detail are what they were");
  // Each failed row carries the reading the index held, so a view over the file agrees with it.
  assert.deepEqual(back.rows.map((r) => r.failure ?? null), before.map((r) => (r.kind ? { kind: r.kind, detail: r.detail } : null)));
  assert.equal(back.rows[8].failure, undefined, "a passing row gets no stamp");
  const fromFile = viewed()[0];
  assert.deepEqual(fromFile.details.map((d) => `${d.kind}/${d.detail} ${d.n}`).sort(), Object.entries(before.filter((r) => r.kind).reduce((by, r) => ({ ...by, [`${r.kind}/${r.detail}`]: (by[`${r.kind}/${r.detail}`] ?? 0) + 1 }), {})).map(([k, n]) => `${k} ${n}`).sort(), "the view read from the compacted file counts the kinds the index counts");
  // And a fresh index over the compacted file — the next `index --full` — reads the same.
  store.indexRuns({ full: true });
  assert.deepEqual(indexed(), before);
});

// ACS-5. `scoredInstances` asks the index through a read-only connection that neither opens nor
// migrates it: on an index an older bench wrote the question itself failed (no `ctx_seed` column),
// and `bench --replay --holes` swallowed that as "no index". Just migrated, the column is empty
// until the files are read again — and an old inventory then closes a hole it never ran.
test("an index an older bench wrote answers scoredInstances once it is brought up to date, and an old inventory closes no hole", () => {
  const r = (task, index, over = {}) => row(task, "ix:m", index, true, { seed: 1000 + index, ...over });
  saveRun(run("20260915T000000-indx", "15", [r("reason", 1), r("restock3", 1, { ctx: { seed: 424242 } }), r("restock3", 2, { ctx: { seed: 1002 } })]));
  store.indexRuns();
  const keys = () => [...store.scoredInstances({ clients: ["ix:m"] })].map((k) => k.split("|").slice(0, 4).join("|")).sort();
  const current = keys();
  assert.deepEqual(current, ["reason|harness|ix:m|1001", "restock3|harness|ix:m|1002"], "restock3 #1 ran an inventory minted from another seed");
  // Stand in for an index written before this change set: no ctx_seed column, the older version stamp.
  store.closeStore();
  const raw = new DatabaseSync(store.dbPath());
  raw.exec("alter table trials drop column ctx_seed");
  raw.exec("pragma user_version = 2");
  raw.close();
  assert.throws(() => store.scoredInstances({ clients: ["ix:m"] }), /no such column: t\.ctx_seed/, "asked as it lies, the index refuses the question");
  // What bench does before it asks (`indexRuns()`): the index is opened, migrated and its files read again.
  store.indexRuns();
  assert.deepEqual(keys(), current);
});

// ACS-4. A "running" file was held for as long as anything answered at the pid it named. After a
// reboot, or once pids have come round, that is some other process: the run said running for good,
// its rows never indexed, and the page's delete was refused as another server's.
test("a pid that answers holds a run only while it is the process that started it: a record from before this boot, or of another start, is an orphan's", async () => {
  // A live process to stand for "another bench server on these results".
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(other);
  const startedAt = new Date().toISOString();
  await new Promise((r) => other.once("spawn", r));
  const now = Date.now();
  const hour = 3600_000;
  const file = (owner) => ({ owner });

  assert.deepEqual(Object.keys(store.ownerRecord()), ["pid", "startedAt"]);
  assert.equal(store.ownerRecord().pid, process.pid);
  assert.ok(Math.abs(Date.parse(store.ownerRecord().startedAt) - (now - process.uptime() * 1000)) < 5000, "when this process started, not when the run did");

  // When the process at a pid started, as `ps` would say it (the default reader, where there is a ps).
  const startOf = (pid) => (pid === other.pid ? Date.parse(startedAt) : null);
  // Its own truthful record: held, however long ago the file was written (a slow trial).
  assert.equal(store.holderGone(file({ pid: other.pid, startedAt }), { mtimeMs: now - hour, now, startOf }), false);
  assert.equal(store.holderGone(file({ pid: other.pid, startedAt }), { mtimeMs: now - hour, now }), false, "and by the real reader");
  // The same pid under a record that says its holder started yesterday: the number was given to someone else.
  const yesterday = file({ pid: other.pid, startedAt: new Date(now - 24 * hour).toISOString() });
  assert.equal(store.holderGone(yesterday, { mtimeMs: now, now, bootedAt: now - 48 * hour, startOf }), true);
  if (spawnSync("ps", ["-o", "etime=", "-p", String(other.pid)]).status === 0) assert.equal(store.holderGone(yesterday, { mtimeMs: now, now, bootedAt: now - 48 * hour }), true, "ps says when the process at that pid really started");
  // The holder started before this machine did: whatever has the pid now is not it. No `ps` needed.
  assert.equal(store.holderGone(file({ pid: other.pid, startedAt }), { mtimeMs: now, now, bootedAt: now + hour, startOf: () => { throw new Error("not asked"); } }), true);
  // A record without a start (written before owners said when): the file's last save stands in for
  // it against the boot, and the run's own date against the process — its holder was there to create it.
  assert.equal(store.holderGone(file({ pid: other.pid }), { mtimeMs: now - 30 * 24 * hour, now, bootedAt: now - hour }), true, "last written before this boot");
  const since = (createdAt) => ({ createdAt: new Date(createdAt).toISOString(), owner: { pid: other.pid } });
  assert.equal(store.holderGone(since(now - 30 * 24 * hour), { mtimeMs: now - hour, now, bootedAt: now - 60 * 24 * hour, startOf }), true, "the process at the pid is a month younger than the run");
  assert.equal(store.holderGone(since(now + 1000), { mtimeMs: now - hour, now, bootedAt: now - 48 * hour, startOf }), false, "an old file under the process that created the run is still a slow trial");
  assert.equal(store.holderGone(file({ pid: other.pid }), { mtimeMs: now - hour, now, bootedAt: now - 48 * hour, startOf }), false, "no date to compare: left to its holder");
  // Where the pid's start cannot be asked (no ps), a live pid keeps the run, as before.
  assert.equal(store.holderGone(file({ pid: other.pid, startedAt: new Date(now - 24 * hour).toISOString() }), { mtimeMs: now, now, bootedAt: now - 48 * hour, startOf: () => null }), false);
  // The rules that were there: nobody at the pid, this process's own pid, and no owner at all.
  assert.equal(store.holderGone(file({ pid: other.pid, startedAt }), { mtimeMs: now, now, alive: () => false }), true);
  assert.equal(store.holderGone(file(store.ownerRecord()), { mtimeMs: now, now }), true, "this process, and not holding it: an earlier life's");
  assert.equal(store.holderGone(file(undefined), { mtimeMs: now - 5 * 60_000, now, olderThanMs: 600_000 }), false);
  assert.equal(store.holderGone(file(undefined), { mtimeMs: now - 11 * 60_000, now, olderThanMs: 600_000 }), true);

  // settleStaleRuns applies the same rule to the files.
  const running = (id, owner) => run(id, "20", many("health", "pid:m", 1, true), { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 1, total: 4 }, owner });
  const held = running("20260920T000000-held", { pid: other.pid, startedAt });
  const reused = running("20260920T000100-reus", { pid: other.pid, startedAt: new Date(now - 24 * hour).toISOString() });
  const rebooted = running("20260920T000200-boot", { pid: other.pid });
  for (const r of [held, reused, rebooted]) saveRun(r);
  const monthAgo = new Date(Date.now() - uptime() * 1000 - 24 * hour); // before this machine booted, whenever that was
  utimesSync(fileOf(rebooted.id), monthAgo, monthAgo);
  const settled = store.settleStaleRuns({ olderThanMs: 600_000, startOf, bootedAt: Date.now() - uptime() * 1000 });
  assert.deepEqual(settled.map((s) => s.id).sort(), [reused.id, rebooted.id]);
  assert.equal(loadRun(held.id).status, "running");
  assert.equal(loadRun(reused.id).status, "interrupted");
  assert.match(loadRun(rebooted.id).warnings.at(-1), /^the server stopped while this run was in flight — 1 of 4 trials were scored; run the rest with: node src\/cli\.js replay 20260920T000200-boot --holes$/);
  assert.equal(store.rawQuery(`select count(*) as n from trials where run_id = '${rebooted.id}'`)[0].n, 1, "its rows reach the index at last");
  rmSync(fileOf(held.id));
});

// minted-levels-dropped-by-cli-and-gates. The regressions gate tagged rows with the registered
// tasks' capabilities only, so a level a run minted (wordmath9) counted toward no flag; and the
// summary given to a run a stopped server left behind carried neither its capability nor its level.
test("a minted level's rows count toward the regressions gate and are tagged in a settled run's summary", async () => {
  const r = (index, correct, over = {}) => row("wordmath9", "mint:m", index, correct, { seeded: true, seed: 900 + index, ...over });
  saveRun(run("20260925T000000-mnt1", "25", Array.from({ length: 8 }, (_, i) => r(i + 1, true))));
  saveRun(run("20260926T000000-mnt2", "26", Array.from({ length: 8 }, (_, i) => r(i + 1, false))));
  assert.deepEqual(capabilityMap(["wordmath9"]).wordmath9, capabilityMap([]).wordmath6, "the registry tags the minted level like its registered siblings");
  const reg = await regressionsForClient("mint:m", { runId: "20260926T000000-mnt2", upTo: "2026-09-26T00:00:00.000Z" });
  assert.ok(reg.flags >= 1, `8/8 → 0/8 on wordmath9 is a regression: ${JSON.stringify(reg)}`);
  assert.match(reg.detail, /arithmetic@harness 100%→0%/);
  const gate = await gateRun(loadRun("20260926T000000-mnt2"), { gates: [parseGate("regressions<=0")], capabilitiesOf: capabilityMap(["wordmath9"]), levelsOf: levelMap(["wordmath9"]) });
  assert.equal(gate.verdict, "fail");

  // Left "running" by a server that is gone: the summary it is settled with has the level on its curve.
  saveRun(run("20260927T000000-mnt3", "27", [r(1, true), r(2, true)], { status: "running", source: "web", finishedAt: null, summary: null, progress: { completed: 2, total: 4 } }));
  assert.deepEqual(store.settleStaleRuns({ olderThanMs: 0, now: Date.now() + 1000 }).map((s) => s.id), ["20260927T000000-mnt3"]);
  const back = loadRun("20260927T000000-mnt3");
  assert.equal(back.status, "interrupted");
  assert.ok(back.summary.capabilities.arithmetic, "the minted task's capability is on the scorecard");
  assert.ok(back.summary.capabilities.arithmetic.tasks.includes("wordmath9"));
  assert.deepEqual(back.summary.curves.wordmath.levels, [9], "and its level on the family's curve");
});

test("the file this suite reads is its own scratch directory", () => {
  assert.ok(store.dbPath().startsWith(dir));
  assert.ok(readFileSync(process.env.LINEAGE_FILE, "utf8").includes("fake:ckpt"));
});
