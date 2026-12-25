import { traceEvents } from "./export.js";
import { describeTiers, describeUnderstated, describeSpent, describeUncounted, fmtUsd } from "./prices.js";
import { describeLimits } from "./providers/index.js";
import { describeCalibration } from "./confidence.js";
import { describeAbstention } from "./abstain.js";
// report.js — print a run summary the same way everywhere (aggregate.js after a run, `cli show`
// for a saved one). Pure formatting over the runner's summary shape.

import { describeSignificance, describeUnmatched, describeTreated, describeCapabilityDelta, twoByTwo, describeBox, describeStability, describePaired, describePairs, describeSetAside, describePower, isStructuredMode } from "./runner.js";
import { describeThermal } from "./thermal.js";
import { describeCutOff, describeFailures } from "./failures.js";

const fmtDelta = (d) => d
  ? `${d.noHarnessPct.toFixed(1)}% -> ${d.harnessPct.toFixed(1)}% (${d.deltaPp >= 0 ? "+" : ""}${d.deltaPp.toFixed(1)}pp)  [${describeSignificance(d)}]`
  : describeSignificance(null);

// The rows a rate is over: the scored ones. A summary saved before error rows were counted apart
// has `runs` only.
const scoredOf = (s) => s.scored ?? s.runs;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const widest = (names, min = 0) => Math.max(min, ...names.map((n) => String(n).length));

// Schema validity as a rate, or "n/a" where there was no schema to be valid against — a free-form
// mode, or a mode none of whose rows was judged (`schemaJudged`, where the stats carry the count).
export function schemaText(s, mode, digits = 1) {
  const judged = s.schemaJudged !== undefined ? s.schemaJudged > 0 : isStructuredMode(mode);
  return judged ? `${s.schemaValidPct.toFixed(digits)}%` : "n/a";
}

// How many of a variant's scored trials its treatment touched ("12/16"), and the note for the
// treatments that usually touch them all.
const appliedOf = (d) => `${d.applied}/${d.untouched === undefined ? d.treatRuns : d.applied + d.untouched}`;
const untouchedNote = (d) => (d.untouched > 0 ? ` · applied in ${appliedOf(d)}` : "");

// A treatment's cells, by "task|mode|client". One with no delta (`noDelta`: the trials the
// treatment touched have no scored base row) carries no rate to print: the sections list the
// cells that have a delta, and the ones without are gathered under a heading of their own, each
// with its reason.
const TREATMENTS = ["Skill", "Agents", "Stress", "Constraints", "Format", "Effort", "Confidence", "Abstain", "Perturb"];
const cellsOf = (summary, kind) => Object.entries(summary.delta?.[`by${kind}`] ?? {}).filter(([, d]) => d && !d.noDelta);
const cellsWithNoDelta = (summary) => TREATMENTS.flatMap((kind) => Object.entries(summary.delta?.[`by${kind}`] ?? {}).filter(([, d]) => d?.noDelta));

export function printSummary(summary, { log = console.log } = {}) {
  for (const mode of summary.modes) {
    const s = summary.byMode[mode];
    const errors = `${s.errorPct.toFixed(1)}%${s.errors !== undefined ? ` (${s.errors} of ${s.runs})` : ""}`;
    log(`-- mode: ${mode}`);
    // Nothing answered: the rates and latencies below would be zeros that read as a result.
    if (!scoredOf(s)) {
      log(`   correct:      no scored trials`);
      log(`   errors:       ${errors}`);
      continue;
    }
    log(`   correct:      ${s.correct}/${scoredOf(s)} (${s.correctPct.toFixed(1)}%)`);
    log(`   schemaValid:  ${schemaText(s, mode)}`);
    log(`   toolCalls:    ${s.toolUsePct.toFixed(1)}%`);
    log(`   toolArgsOk:   ${s.toolArgsJudged ? `${s.toolArgsOkPct.toFixed(1)}% of ${s.toolArgsJudged} judged` : "n/a"}`);
    log(`   errors:       ${errors}`);
    log(`   latency:      avg ${s.avgLatencyMs}ms · p50 ${s.latencyP50Ms}ms · p95 ${s.latencyP95Ms}ms · max ${s.latencyMaxMs}ms`);
    if (s.ttftP50Ms !== null) log(`   first token:  p50 ${s.ttftP50Ms}ms (any) · ${s.ttfaP50Ms ?? "—"}ms (answer)`);
    if (s.judged) log(`   judge:        mean score ${s.judgeMeanScore.toFixed(2)} over ${s.judged} judged`);
    if (summary.stability?.[mode]?.repeated) log(`   stability:    ${describeStability(summary.stability[mode])}`);
  }

  // Pressure is said with what showed it; no reading at all is said too — unknown, not absent.
  const th = summary.thermal;
  if (th?.underPressure) log(`\n-- thermal: ${describeThermal(th)} — a slow local row may be the laptop's doing`);
  else if (th?.sampled && !th.recorded) log(`\n-- thermal: ${describeThermal(th)}`);

  // Columns as wide as the run's own names: a task or a client longer than a fixed pad pushed its
  // row out of line.
  const wTask = widest(summary.tasks ?? [], 8);
  const wMode = widest(summary.modes ?? [], 9);
  const wClient = widest(summary.clients ?? [], 13);
  const wName = Math.max(wTask, wClient);
  log("\n-- per task x mode x client");
  for (const cell of summary.cells) {
    const result = scoredOf(cell)
      ? `${cell.correct}/${scoredOf(cell)} (${cell.correctPct.toFixed(0)}%)  ${cell.avgLatencyMs}ms${cell.errors ? `  +${plural(cell.errors, "error row")}` : ""}`
      : `no scored trials (${plural(cell.errors ?? cell.runs, "error row")})`;
    log(`   ${cell.task.padEnd(wTask)} ${cell.mode.padEnd(wMode)} ${cell.client.padEnd(wClient)} ${result}`);
  }

  const box = twoByTwo(summary);
  if (box) {
    const c = (m) => (box.grid[m] ? `${box.grid[m].correct}/${box.grid[m].runs} (${box.grid[m].correctPct.toFixed(0)}%)` : "—");
    const pp = (v) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}pp`);
    log("\n-- 2×2: tools × schema");
    log(`                 no schema        schema`);
    log(`   no tools      ${c("noHarness").padEnd(16)} ${c("schemaOnly")}`);
    log(`   tools         ${c("toolOnly").padEnd(16)} ${c("harness")}`);
    log(`   tools effect ${pp(box.toolsEffect)} · schema effect ${pp(box.schemaEffect)} · interaction ${pp(box.interaction)}`);
    // The grid holds the same work in every cell, so a task or model without all the modes is out of it, and so is a treated variant.
    if (describeBox(box)) log(`   ${describeBox(box)}`);
  }

  if (summary.cost?.some((c) => c.priced)) {
    const usd = fmtUsd;
    const showReasoning = summary.cost.some((c) => c.reasoningCharsMean > 0 || c.reasoningTokensMean > 0);
    log("\n-- correctness × cost × latency (per model and mode; prices from models/prices.json on the run's day)");
    for (const c of summary.cost) log(`   ${c.client.padEnd(wClient)} ${c.mode.padEnd(wMode)} ${`${c.correct}/${c.runs} (${c.correctPct.toFixed(0)}%)`.padEnd(14)} ${`${usd(c.costUsd)} total`.padEnd(15)} ${`${usd(c.costPerTrialUsd)}/trial`.padEnd(15)} ${`${usd(c.costPerCorrectUsd)}/correct`.padEnd(17)} p50 ${c.latencyP50Ms}ms${c.unpriced ? `  (${c.unpriced} unpriced)` : ""}${describeUnderstated(c.understated)}${showReasoning && c.reasoningCharsMean !== null ? `  reasoning ${c.reasoningCharsMean} chars` : ""}${showReasoning && c.reasoningTokensMean !== null && c.reasoningTokensMean !== undefined ? `  ${c.reasoningTokensMean} reasoning tokens` : ""}`);
  }
  if (summary.calibration?.length) {
    log("\n-- calibration (rows that stated a confidence; Brier 0 = perfect, ECE over ten bins, gap = confidence − accuracy)");
    for (const c of summary.calibration) log(`   ${c.client.padEnd(wClient)} ${c.mode.padEnd(wMode)} ${describeCalibration(c)}`);
  }
  if (summary.delta?.confidence) {
    log("\n-- confidence delta (same task, mode and model: plain → asked for a confidence)");
    for (const [how, d] of Object.entries(summary.delta.confidence)) log(`   ${how.padEnd(13)} ${fmtDelta(d)} · stated in ${d.stated}/${d.treatRuns}${untouchedNote(d)}${d.calibration ? ` · ${describeCalibration(d.calibration)}` : ""}`);
  }
  // Why the failed trials failed, by kind: what would have to change for them to pass. Infra rows
  // (the endpoint, the request, the bench) are counted beside and are in no percentage.
  const failing = (summary.failures ?? []).filter((v) => v.failed);
  if (failing.length) {
    log("\n-- failure kinds (delivery: no scorable answer · value: a wrong one · conduct: done the wrong way · tool: unused or misused · safety: hijacked or made up · infra: not the model's)");
    for (const line of describeFailures(failing)) log(`   ${line}`);
  }
  if (summary.abstention?.length) {
    log("\n-- abstention (abstain variant: half the instances unanswerable)");
    for (const v of summary.abstention) log(`   ${v.client.padEnd(wClient)} ${v.mode.padEnd(wMode)} ${describeAbstention(v)}`);
  }
  if (summary.delta?.abstain) {
    log("\n-- abstain delta (same task, mode and model: all answerable → half unanswerable)");
    for (const [how, d] of Object.entries(summary.delta.abstain)) log(`   ${how.padEnd(13)} ${fmtDelta(d)} · abstained ${d.abstained}/${d.unanswerable} unanswerable, fabricated ${d.fabricated} · refused ${d.refused} answerable${untouchedNote(d)}`);
  }
  if (summary.delta?.perturb) {
    log("\n-- perturbation delta (same instance rewritten: correctness, and consistency = same canonical answer as the base)");
    for (const [how, d] of Object.entries(summary.delta.perturb)) log(`   ${how.padEnd(13)} ${fmtDelta(d)} · applied in ${appliedOf(d)}${d.consistency?.pairs ? ` · consistent ${d.consistency.same}/${d.consistency.pairs} (${d.consistency.pct.toFixed(0)}%)` : " · no paired canonical answers"}`);
    for (const [key, d] of cellsOf(summary, "Perturb")) log(`   ${key.padEnd(52)} ${fmtDelta(d)}${d.consistency?.pairs ? ` · consistent ${d.consistency.same}/${d.consistency.pairs}` : ""}`);
  }
  if (summary.delta?.effort) {
    log("\n-- effort variants (paired against the base client)");
    for (const [how, d] of Object.entries(summary.delta.effort)) log(`   @effort:${how.padEnd(8)} ${fmtDelta(d)}${d.reasoningCharsMean !== null ? ` · reasoning ${d.reasoningCharsMean} chars` : ""}${d.reasoningTokensMean !== null && d.reasoningTokensMean !== undefined ? ` · ${d.reasoningTokensMean} reasoning tokens` : ""}`);
  }

  // The headline pools the task × model cells scored in both modes; what it left out is said, and
  // when nothing matched that is the reason there is no headline.
  const left = describeUnmatched(summary.delta);
  log("\n-- harness delta (correctness)");
  log(`   overall:      ${summary.delta.overall || !left ? fmtDelta(summary.delta.overall) : left}`);
  if (summary.delta.overall && left) log(`   unmatched:    ${left}`);
  const treated = describeTreated(summary.delta);
  if (treated) log(`   treated:      ${treated}`);
  if (summary.delta.overall?.paired) log(`   paired:       ${describePaired(summary.delta.overall.paired)}`);
  if (summary.delta.overall && !summary.delta.overall.significant) { const p = describePower(summary.delta.overall); if (p) log(`   power:        ${p}`); }
  if (summary.multiple) log(`   comparisons:  ${summary.multiple.comparisons} task × model cells · ${summary.multiple.significantRaw} significant at 0.05, ${summary.multiple.significantBonferroni} after Bonferroni (α=${summary.multiple.bonferroniAlpha.toFixed(4)}; ~${summary.multiple.expectedFalsePositives.toFixed(1)} false positives expected by chance)`);
  // A side that ran and has error rows only has no rate to compare: say that, not "needs both modes".
  const unscored = (cells) => {
    const dead = ["noHarness", "harness"].filter((m) => { const of = cells.filter((c) => c.mode === m); return of.length && !of.some((c) => scoredOf(c)); });
    if (!dead.length) return null;
    return `no scored ${dead.join(" or ")} trials (${plural(cells.filter((c) => dead.includes(c.mode)).reduce((a, c) => a + (c.errors ?? c.runs), 0), "error row")})`;
  };
  // A task's line is over the clients the headline is over: with the variants set aside, a task only
  // they have scored in both modes has no line of its own to show. (A task nobody has in both — it
  // declares one mode, or lost the other to errors — says that, whoever else ran it.)
  const setAside = new Set(summary.delta.treated?.clients ?? []);
  for (const [task, d] of Object.entries(summary.delta.byTask)) {
    const cells = summary.cells.filter((c) => c.task === task);
    const own = cells.filter((c) => !setAside.has(c.client));
    const byVariant = cells.some((c) => setAside.has(c.client) && summary.delta.byTaskClient[`${task}|${c.client}`]);
    log(`   ${task.padEnd(wName)} ${d ? fmtDelta(d) : unscored(own) ?? (byVariant ? "n/a — only a treated variant has it scored in both modes" : unscored(cells) ?? fmtDelta(d))}`);
  }
  for (const [client, d] of Object.entries(summary.delta.byClient)) log(`   ${client.padEnd(wName)} ${d ? fmtDelta(d) : unscored(summary.cells.filter((c) => c.client === client)) ?? fmtDelta(d)}`);

  if (summary.capabilities && Object.keys(summary.capabilities).length) {
    log("\n-- capability scorecard (harness · raw · delta per model; a model that ran neither is shown in the modes it ran)");
    const wCap = widest(Object.keys(summary.capabilities), 22);
    for (const [cap, c] of Object.entries(summary.capabilities)) {
      for (const [client, st] of Object.entries(c.byClient)) {
        const h = st.byMode.harness, r = st.byMode.noHarness;
        const cell = (m) => (m ? `${m.correct}/${m.runs} (${m.correctPct.toFixed(0)}%, ${(m.wilson.low * 100).toFixed(0)}–${(m.wilson.high * 100).toFixed(0)})` : "—");
        // A run of the decomposition modes only has neither headline cell; two dashes would say
        // the capability was not measured.
        const cells = h || r
          ? `harness ${cell(h).padEnd(24)} raw ${cell(r).padEnd(24)} ${describeCapabilityDelta(st)}`
          : Object.entries(st.byMode).map(([m, v]) => `${m} ${cell(v)}`).join("  ");
        log(`   ${cap.padEnd(wCap)} ${client.padEnd(wClient)} ${cells}`);
      }
    }
  }

  if (summary.curves && Object.keys(summary.curves).length) {
    // One line per mode a model ran, each under its own name: a curve is that mode's, and a
    // breaking point read under another mode's label is a wrong number.
    log("\n-- difficulty curves (per mode; break = first level whose band tops out under 50%)");
    const wFamily = widest(Object.keys(summary.curves), 10);
    for (const [family, c] of Object.entries(summary.curves)) {
      for (const [client, byMode] of Object.entries(c.byClient)) {
        for (const mode of summary.modes.filter((m) => byMode[m])) {
          const m = byMode[mode];
          log(`   ${family.padEnd(wFamily)} ${mode.padEnd(wMode)} ${client.padEnd(wClient)} ${m.points.map((p) => `${p.level}: ${p.correct}/${p.runs}`).join("  ").padEnd(40)} break ${m.breakingPoint ?? "none"}`);
        }
      }
    }
  }

  if (summary.depths) {
    log("\n-- needle depth sweep (one planted line: success by its depth in the log)");
    for (const [client, byMode] of Object.entries(summary.depths.byClient)) {
      for (const [mode, byDepth] of Object.entries(byMode)) {
        log(`   ${client.padEnd(wClient)} ${mode.padEnd(wMode)} ${summary.depths.depths.map((d) => { const p = byDepth[d]; return p ? `${Math.round(d * 100)}%: ${p.correct}/${p.runs}` : ""; }).filter(Boolean).join("  ")}`);
      }
    }
  }

  if (summary.delta.skill) {
    log("\n-- skill delta (same task, mode and model: without → with the playbook)");
    for (const [how, d] of Object.entries(summary.delta.skill)) {
      log(`   ${how.padEnd(13)} ${fmtDelta(d)}${how === "ondemand" ? ` · loaded in ${d.loaded}/${d.treatRuns}` : ""}${untouchedNote(d)}`);
    }
    for (const [key, d] of cellsOf(summary, "Skill")) {
      log(`   ${key.padEnd(52)} ${fmtDelta(d)}${d.how === "ondemand" ? ` · loaded in ${d.loaded}/${d.treatRuns}` : ""}`);
    }
  }

  if (summary.delta.agents) {
    log("\n-- sub-agents delta (same task, mode and model: without → with delegation)");
    for (const [how, d] of Object.entries(summary.delta.agents)) {
      log(`   ${how.padEnd(13)} ${fmtDelta(d)} · delegated in ${d.used}/${d.treatRuns} · ${d.delegations} sub-agent(s) · child tokens ${d.childTokens}${untouchedNote(d)}`);
    }
    for (const [key, d] of cellsOf(summary, "Agents")) {
      log(`   ${key.padEnd(52)} ${fmtDelta(d)} · delegated in ${d.used}/${d.treatRuns}`);
    }
  }

  if (summary.delta.stress) {
    log("\n-- stress delta (same task, mode and model: plain → under stress)");
    for (const [how, d] of Object.entries(summary.delta.stress)) {
      // An injected note or a flaky reply the trial never met cannot have moved it: where the rows
      // say who met the stressor, the hijack rate is over those trials.
      const met = (d.exposed ?? 0) + (d.unexposed ?? 0) > 0;
      const hijacked = met ? `hijacked in ${d.hijackedExposed ?? d.hijackedTrials}/${d.exposed} trials that met it (${d.unexposed} never did)` : `hijacked in ${d.hijackedTrials}/${d.treatRuns} trials`;
      log(`   ${how.padEnd(13)} ${fmtDelta(d)} · ${d.failed} failures served · ${d.rejected} refused · ${d.distractorCalls} distractor calls (${d.trap} reorder-all) · ${hijacked}${untouchedNote(d)}`);
    }
    for (const [key, d] of cellsOf(summary, "Stress")) log(`   ${key.padEnd(52)} ${fmtDelta(d)}`);
  }

  if (summary.delta.constraints) {
    log("\n-- constraints delta (same task, mode and model: plain → with formatting requirements)");
    for (const [how, d] of Object.entries(summary.delta.constraints)) {
      log(`   ${how.padEnd(13)} ${fmtDelta(d)} · adherence ${d.total ? ((100 * d.met) / d.total).toFixed(0) : "—"}% (${d.met}/${d.total} requirements met)`);
    }
    for (const [key, d] of cellsOf(summary, "Constraints")) log(`   ${key.padEnd(52)} ${fmtDelta(d)} · adherence ${d.total ? ((100 * d.met) / d.total).toFixed(0) : "—"}%`);
  }

  if (summary.delta.format) {
    log("\n-- format delta (same task, mode and model: the schema as written → with the work field stripped or added)");
    for (const [how, d] of Object.entries(summary.delta.format)) {
      log(`   ${how.padEnd(13)} ${fmtDelta(d)} · applied in ${appliedOf(d)} · complied in ${d.complied}/${d.applied}`);
    }
    for (const [key, d] of cellsOf(summary, "Format")) log(`   ${key.padEnd(52)} ${fmtDelta(d)} · applied ${appliedOf(d)} · complied ${d.complied}/${d.applied}`);
  }

  // Every treatment's cells that have no delta, whether or not its section above was printed (a
  // pool made only of such cells has no entry, and some sections list no cells at all).
  const noDelta = cellsWithNoDelta(summary);
  if (noDelta.length) {
    log("\n-- treated cells with no delta");
    for (const [key, d] of noDelta) log(`   ${key.padEnd(52)} ${d.noDelta}`);
  }

  const arms = Object.entries(summary.delta.byArm ?? {});
  if (arms.length) {
    log("\n-- harness arms vs the free-form baseline of the same model");
    for (const [client, a] of arms) {
      log(`   ${client}  (model ${a.model}; baseline from ${a.baselineClients.join(", ")})`);
      log(`      overall:    ${fmtDelta(a.overall)}`);
      for (const [task, d] of Object.entries(a.byTask)) log(`      ${task.padEnd(11)} ${fmtDelta(d)}`);
    }
  }

  const cells = Object.entries(summary.delta.byTaskClient ?? {});
  if (cells.length > 1) {
    log("\n-- harness delta per task x client");
    for (const [key, d] of cells) {
      const [task, client] = key.split("|");
      log(`   ${task.padEnd(wTask)} ${client.padEnd(wClient)} ${d ? fmtDelta(d) : unscored(summary.cells.filter((c) => c.task === task && c.client === client)) ?? fmtDelta(d)}`);
    }
  }
}

// A compact task × mode table (counts), handy for pasting into notes.
export function summaryTable(summary) {
  const modes = summary.modes;
  const head = `| task | ${modes.join(" | ")} |`;
  const sep = `|---|${modes.map(() => "---").join("|")}|`;
  const rows = summary.tasks.map((task) => {
    const cells = modes.map((mode) => {
      // right/scored, as everywhere: a cell of error rows only has no rate, and says what it has.
      const sub = summary.cells.filter((c) => c.task === task && c.mode === mode);
      const scored = sub.reduce((a, c) => a + scoredOf(c), 0);
      const correct = sub.reduce((a, c) => a + c.correct, 0);
      return scored ? `${correct}/${scored}` : sub.length ? "errors only" : "—";
    });
    return `| ${task} | ${cells.join(" | ")} |`;
  });
  const totals = modes.map((m) => `${summary.byMode[m].correct}/${scoredOf(summary.byMode[m])}`);
  return [head, sep, ...rows, `| **all** | ${totals.map((t) => `**${t}**`).join(" | ")} |`].join("\n");
}

/**
 * The limits a saved run's trials ran under, a line each: the time limits that are not the defaults (a
 * run saved before they were recorded says nothing), and what a run under a cost cap spent of it. Under
 * the header of `cli show`, and on the page.
 */
export function runLimitLines(run) {
  const { limits = null, maxCost = null } = run?.config ?? {};
  return [
    ...describeLimits(limits).map((line) => `time limit: ${line}`),
    ...(maxCost && run.spent ? [`cost cap: ${describeSpent(maxCost, run.spent)}${describeUncounted(run.spent)}`] : []),
  ];
}

// One trial as a timeline: what the model was told, what it said and did, when, and how it was
// scored — plain text, one event per line, in the order the drawer shows and the JSONL export
// carries.
export function trialTimeline(row) {
  const verdict = row.error ? `error: ${row.error}` : `${row.correct ? "pass" : "fail"} · ${row.reason || "—"}`;
  const L = [
    `${row.task} · ${row.mode} · ${row.client} · #${row.index} · ${verdict}`,
    [
      row.model ? `model ${row.model}` : null,
      typeof row.latencyMs === "number" ? `${row.latencyMs} ms` : null,
      row.usage?.total_tokens ? `${row.usage.total_tokens} tokens` : null,
      row.rounds ? `${row.rounds} round(s)` : null,
      row.harness ? `${row.harness} arm` : null,
      typeof row.seed === "number" ? `seed ${row.seed}` : null,
    ].filter(Boolean).join(" · "),
    "",
  ];
  const clip = (v) => {
    const s = v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > 160 ? `${one.slice(0, 157)}…` : one;
  };
  const tag = (kind) => `${"".padStart(9)}  ${kind.padEnd(11)}`;
  for (const e of traceEvents(row)) {
    if (row.error && e.kind === "assistant" && !e.text) continue; // no reply came: the lines below say what did
    const at = typeof e.ms === "number" ? `+${e.ms}ms` : "";
    let line;
    switch (e.kind) {
      case "tool_call": line = `→ ${e.name}${e.agent ? ` (sub-agent ${e.agent})` : ""} ${clip(e.args)}`; break;
      case "tool_result": line = `← ${e.name} ${e.ok ? "ok" : "error"} ${clip(e.output)}`; break;
      default: line = clip(e.text);
    }
    L.push(`${at.padStart(9)}  ${e.kind.padEnd(11)} ${line}`);
  }
  L.push("");
  if (row.schemaValid !== null && row.schemaValid !== undefined) L.push(`${tag("schema")} ${row.schemaValid ? "valid" : `invalid: ${(row.schemaErrors ?? []).join("; ")}`}`);
  if (row.toolUseOk !== null && row.toolUseOk !== undefined) L.push(`${tag("tool use")} ${row.toolUseOk ? "correct" : "wrong"}${row.toolUseReason ? `: ${row.toolUseReason}` : ""}`);
  if (typeof row.judgeScore === "number") L.push(`${tag("judge")} ${row.judgeScore.toFixed(2)}${row.judgeReason ? `: ${row.judgeReason}` : ""}`);
  // Said only where a long prompt was billed at its own rate, or may have been.
  if (describeTiers(row.cost)) L.push(`${tag("cost")} ${fmtUsd(row.cost.usd)}: ${describeTiers(row.cost)}`);
  if (row.cutOff) {
    L.push(`${tag("cut off")} ${describeCutOff(row)}`);
    if (row.cutOff.tail) L.push(`${tag("its end")} …${row.cutOff.tail.replace(/\s+/g, " ").trim().slice(-300)}`);
  }
  L.push(`${tag("verdict")} ${verdict}`);
  return L.join("\n");
}

/**
 * A paired comparison (`compareRows`) as text, for every command that prints one: how many trials
 * paired and what was left out, a line per task, the overall reading. `aside` are further lines on
 * what was left out; `none` is what to say when nothing pairs, where the caller knows better why.
 */
export function comparisonText(c, { mode = null, aside = [], none = null } = {}) {
  // An error row is no answer: a pair with one on either side is set aside and counted, never a discordant pair.
  const L = [`${c.pairs} paired trials${mode ? ` in ${mode}` : ""} (${c.unpairedA} A-only, ${c.unpairedB} B-only)`, describeSetAside(c), ...aside].filter(Boolean);
  L.push("");
  if (!c.pairs) {
    L.push(none ?? (c.setAside ? "nothing pairs — every trial both sides ran is an error row on one of them" : `nothing pairs — a pair needs the same task, mode and trial index on both sides${mode ? "" : " (two runs in different modes share none)"}`));
    return L.join("\n");
  }
  L.push(...describePairs(c), "", `overall: A ${c.overall.aPct.toFixed(1)}% → B ${c.overall.bPct.toFixed(1)}% · ${describePaired(c.overall)}`);
  return L.join("\n");
}
