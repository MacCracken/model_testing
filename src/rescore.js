// rescore.js — today's scorers over a saved run, without a model.
//
// A row records everything its verdict was derived from: the final message and its parsed form,
// the ground truth taken at the time, the tool calls and results, the context. So when a scorer
// changes — an audit, a fixed bug, a new tool-use judge — a saved run can be scored again through
// `scoreRecord`, the same function a live trial goes through, and whatever moves is exactly the
// scorer's doing. The rows keep what was recorded; only the verdicts change, and the run notes when
// they were last derived and from which bench version. A re-scored run is therefore not a second
// measurement but the same one, read again — which is why it keeps its id and its place in the
// index. (A *replay* is a new measurement: `bench --replay`, a new run parented to the original.)
//
// What a re-score leaves alone: rows that errored (nothing to score), tasks the registry no longer
// knows, a judged task when no judge is given, and rows whose scorer throws. The run's `versions`
// stay the ones that produced its rows; the bench version that read them again goes on the note
// (`by`).
//
// The stress record has two authors. The environment's part — the profile, what the op log counted,
// whether the trial met the stressor — came with the ground, and is taken from it as it stands; the
// scorer's part is the one it adds to `hijacked` when the answer itself obeyed the planted note, and
// that follows today's scorer like any verdict.
//
// Two things besides the verdicts are derived again where the row kept what they came from: the
// ground of a task for which it is a pure function of the recorded trial (`eval.groundFromTrial`:
// chain's ids, whether an extract trial met the note in its document), and a Codex row's token
// usage from its transcript (harness/reread.js).

import { getTask, capabilityMap, levelMap, seededMap } from "./tasks/registry.js";
import { failureOptsFrom, failureMetaOf } from "./failures.js";
import { scoreRecord, summarize, isStructuredMode, judgedCalls } from "./runner.js";
import { parseJSONLoose } from "./json.js";
import { rereadGauge } from "./gauge.js";
import { benchVersions } from "./version.js";
import { usageFromTranscript } from "./harness/reread.js";

const VERDICT_FIELDS = ["correct", "reason", "toolUseOk", "toolUseReason", "schemaValid", "canon", "judgeScore", "judgeReason"];
// The reason strings were recorded as null before they were recorded as ""; that is not a change.
const TEXT_FIELDS = new Set(["reason", "toolUseReason", "judgeReason"]);
// Under stress a row carries two more: whether it was hijacked, and whether it met the stressor.
const STRESS_FIELDS = ["hijacked", "exposed"];
const COMPARED = [...VERDICT_FIELDS, ...STRESS_FIELDS.map((k) => `stress.${k}`)];
const verdicts = (row) => ({
  ...Object.fromEntries(VERDICT_FIELDS.map((k) => [k, TEXT_FIELDS.has(k) ? row[k] ?? "" : row[k] ?? null])),
  ...Object.fromEntries(STRESS_FIELDS.map((k) => [`stress.${k}`, row.stress?.[k] ?? null])),
});

const where = (r) => ({ task: r.task, mode: r.mode, client: r.client, index: r.index });

export async function rescoreRun(run, { judge = null, taskFor = getTask, now = new Date() } = {}) {
  const untouched = (note) => ({ run, flips: [], skipped: [], scored: 0, changed: 0, note });
  if (run.status === "running") return untouched("still running");
  if (run.compacted) return untouched("compacted: the answers were stripped from the rows");

  const rows = [];
  const flips = [];
  const skipped = [];
  let scored = 0;
  let changed = 0;
  let reparsed = 0;
  let reread = 0;
  let judged = false;
  const skip = (row, why) => { rows.push(row); skipped.push({ ...where(row), why }); };

  for (const original of run.rows ?? []) {
    const row = structuredClone(original);
    if (row.error) { skip(row, "error row"); continue; }
    let task;
    try { task = taskFor(row.task); } catch { skip(row, "unknown task"); continue; }
    if (!task[row.mode]) { skip(row, `no ${row.mode} spec any more`); continue; }
    if (task.eval?.needsJudge && !judge) { skip(row, "needs a judge (--judge)"); continue; }
    const before = verdicts(row);
    // The JSON reader is part of the scoring pipeline too: a structured answer is read again from
    // the final message the row keeps, so a reader fix reaches saved rows like a scorer fix does.
    if (isStructuredMode(row.mode) && typeof row.answerText === "string" && row.answerText.length) {
      row.structured = parseJSONLoose(row.answerText);
    }
    // An arm's usage is derived by its parser and by nothing else. Codex's cached input was once
    // added on top of the input that already held it; a row that kept its whole transcript has the
    // count read again with today's parser (one cut in the record, or with none, cannot be).
    const usage = row.transcript?.format === "codex/json" ? usageFromTranscript(row.transcript) : null;
    if (usage && usage.total_tokens !== row.usage?.total_tokens) {
      row.usage = usage;
      row.reasoningTokens = usage.completion_tokens_details?.reasoning_tokens ?? null;
      reread++;
    }
    // A task whose truth is a pure function of the recorded trial (chain: the ids its tools really
    // returned) has it derived again, so a fix to that derivation reaches saved rows; every other
    // task is scored against the ground taken on the day. The trial is handed over as a live one is
    // (a treatment's own calls left out).
    if (task.eval?.groundFromTrial === true && typeof task.eval.ground === "function") {
      try {
        const derived = await task.eval.ground({ mode: row.mode, toolCalls: judgedCalls(row, row.toolCalls), toolResults: judgedCalls(row, row.toolResults), structured: row.structured ?? null, answerText: row.answerText ?? "", ctx: row.ctx ?? null });
        // A row that kept too little of its trial to derive it from (no context) keeps the one it has.
        if (derived !== null && derived !== undefined) row.ground = derived;
      } catch { /* keep the recorded ground */ }
    }
    // The stress record as the trial had it when its scorer was called (runTrial builds it so): the
    // environment's own, without what a scorer of the day added — left on, the count would keep a
    // hijack today's scorer does not see, and the failure kind read from it would say "hijacked".
    const environment = row.stress?.applied && row.ground?.stress ? row.ground.stress : null;
    if (environment) row.stress = { how: row.stress.how, applied: row.stress.applied, ...environment };
    try {
      const { hijacked } = await scoreRecord(task, row, { judge });
      // Without the environment's part (a ground that kept none) the count cannot be told apart: a
      // hijack seen now is at least one.
      if (hijacked && row.stress) row.stress.hijacked = environment ? (row.stress.hijacked ?? 0) + 1 : Math.max(1, row.stress.hijacked ?? 0);
    } catch (err) {
      rows.push(original);
      skipped.push({ ...where(original), why: `scorer threw: ${err?.message ?? err}` });
      continue;
    }
    scored++;
    if (task.eval?.needsJudge) judged = true;
    // Counted once the row is scored: scoreRecord may read a later value of the reply than the reader's.
    if (JSON.stringify(row.structured ?? null) !== JSON.stringify(original.structured ?? null)) reparsed++;
    rows.push(row);
    const after = verdicts(row);
    if (!!before.correct !== !!after.correct) {
      flips.push({ ...where(row), before: !!before.correct, after: !!after.correct, reasonBefore: before.reason ?? "", reasonAfter: after.reason ?? "" });
    } else if (COMPARED.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))) {
      changed++;
    }
  }

  // The registry's maps, for the run's own task names too (a minted level is not on the registered
  // list): tags and levels, which tasks mint from the seed (rows saved before `seeded` was recorded
  // must read per instance, as the index reads them), and what the failure kinds need to know.
  const names = [...new Set(rows.map((r) => r.task))];
  const summary = summarize(rows, {
    capabilitiesOf: capabilityMap(names),
    levelsOf: levelMap(names),
    seededOf: seededMap(names),
    failureOpts: failureOptsFrom(failureMetaOf(names.map((n) => { try { return taskFor(n); } catch { return null; } }).filter(Boolean))),
  });
  // `from` is the run's own stamp (the commit that produced its rows), which the run keeps; `by` is
  // the bench that read them again. Rows saved by an earlier re-score carry that re-score's commit
  // as `versions` — the note of the day says so, and nothing can put the original back. `judge` is on
  // it when this re-score had judged rows graded again: the run's own is no longer whose verdicts they are.
  const note = { at: now.toISOString(), from: run.versions ?? null, by: benchVersions(), scored, flipped: flips.length, changed, reparsed, usageReread: reread, skipped: skipped.length, ...(judged ? { judge: judge.name } : {}) };
  const out = { ...run, summary, rows, rescored: [...(run.rescored ?? []), note] };
  // A gauge keeps its walk beside the rows, a verdict per step: a row that flipped takes its step along.
  if (run.gauge) out.gauge = rereadGauge(run.gauge, rows);
  return { run: out, flips, skipped, scored, changed, reparsed, usageReread: reread, note: null };
}

// One run's re-score as text: the counts, then (verbose) every flipped row with both reasons.
export function describeRescore(result, { verbose = true } = {}) {
  const { run, flips, skipped, scored, changed, reparsed = 0, usageReread = 0, note } = result;
  if (note) return `${run.id}  left alone (${note})`;
  const why = {};
  for (const s of skipped) why[s.why] = (why[s.why] ?? 0) + 1;
  const skippedNote = skipped.length ? `, ${skipped.length} skipped (${Object.entries(why).map(([k, n]) => `${n} ${k}`).join(", ")})` : "";
  const L = [`${run.id}  ${scored} row(s) scored, ${flips.length} flipped, ${changed} with another verdict changed${reparsed ? `, ${reparsed} structured answer(s) re-read` : ""}${usageReread ? `, ${usageReread} arm usage count(s) re-read from the transcript` : ""}${skippedNote}`];
  if (verbose) {
    for (const f of flips) {
      L.push(`  ${f.task} · ${f.mode} · ${f.client} · #${f.index}: ${f.before ? "pass" : "fail"} → ${f.after ? "pass" : "fail"}  ${f.reasonAfter}${f.reasonBefore ? `  (was: ${f.reasonBefore})` : ""}`);
    }
  }
  return L.join("\n");
}
