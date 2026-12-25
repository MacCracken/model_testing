// export.js — CSV views of a run: one line per trial, or one per task × model × mode cell.
// Plain strings in, plain strings out; no dependencies.

import { rowErrorKind } from "./runner.js";

// A new trial-row column goes at the end, so a column's position never moves under a script that
// reads by it. (The cells below are another table: read them by their header.)
const ROW_COLUMNS = [
  "run", "task", "mode", "client", "model", "index", "correct", "reason", "error",
  "toolCalls", "toolUseOk", "toolUseReason", "schemaValid", "judgeScore", "judgeReason", "latencyMs", "ttftMs", "ttfaMs",
  "promptTokens", "completionTokens", "totalTokens", "rounds", "finishReason", "startedAt", "canon", "skill", "baseClient", "agents", "delegations", "stress", "seed", "constraints", "adherencePct", "format", "formatComplied",
  "errorKind", "errorSource", "effort", "confidence", "abstention", "perturb", "costUsd", "reasoningChars", "depth", "source",
];

// `runs` is every trial of the cell; `scored` the ones with an answer and `errors` the rest. The
// rates and the latency columns are over the scored trials (a cell of two scored and two error rows
// exports runs=4, scored=2, errors=2, correct=2, correctPct=100). `scored` and `errors` sit beside
// `runs`, which they split — the columns after them moved two places when they were added.
const CELL_COLUMNS = [
  "run", "task", "client", "mode", "runs", "scored", "errors", "correct", "correctPct", "toolUsePct", "toolArgsOkPct",
  "schemaValidPct", "errorPct", "avgLatencyMs", "latencyP50Ms", "latencyP95Ms", "ttftP50Ms", "ttfaP50Ms", "totalTokens",
  "agreementPct", "distinctAnswers", "flaky",
];

// A spreadsheet reads a cell that starts with = + - @ (or a tab, or a return) as a formula, and the
// text columns carry what a model, a judge or a planted document wrote. Such a cell gets a leading
// apostrophe — the spreadsheet's own "this is text" — unless it is a plain negative number, which
// an answer may well be. `raw` leaves the bytes alone for a script that wants them.
const FORMULA = /^[=+@\t\r]|^-(?!\d+(\.\d+)?$)/;
function csvField(v, raw = false) {
  if (v === null || v === undefined) return "";
  let s = typeof v === "number" && !Number.isInteger(v) ? v.toFixed(2) : String(v);
  if (!raw && typeof v === "string" && FORMULA.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(columns, records, raw = false) {
  return [columns.join(","), ...records.map((rec) => columns.map((c) => csvField(rec[c], raw)).join(","))].join("\n") + "\n";
}

export function rowsToCsv(run, { raw = false } = {}) {
  return csv(ROW_COLUMNS, run.rows.map((r) => ({
    run: run.id,
    task: r.task,
    mode: r.mode,
    client: r.client,
    model: r.model,
    index: r.index,
    correct: r.correct,
    reason: r.reason,
    error: r.error,
    toolCalls: r.toolCalls?.length ?? 0,
    toolUseOk: r.toolUseOk ?? null,
    toolUseReason: r.toolUseReason ?? "",
    schemaValid: r.schemaValid ?? null,
    judgeScore: r.judgeScore ?? null,
    judgeReason: r.judgeReason ?? "",
    latencyMs: r.latencyMs,
    ttftMs: r.ttftMs ?? null,
    ttfaMs: r.ttfaMs ?? null,
    promptTokens: r.usage?.prompt_tokens ?? null,
    completionTokens: r.usage?.completion_tokens ?? null,
    totalTokens: r.usage?.total_tokens ?? null,
    rounds: r.rounds ?? null,
    finishReason: r.finishReason ?? null,
    startedAt: r.startedAt,
    canon: r.canon ?? null,
    skill: r.skill?.how ?? null,
    baseClient: r.baseClient ?? null,
    agents: r.agents?.how ?? null,
    delegations: r.agents ? r.agents.delegations ?? 0 : null,
    stress: r.stress?.how ?? null,
    seed: r.seed ?? null,
    constraints: r.constraints?.how ?? null,
    adherencePct: r.constraints?.total ? (100 * r.constraints.met) / r.constraints.total : null,
    format: r.format?.how ?? null,
    formatComplied: r.format?.applied ? r.format.complied : null,
    // Whose failure an error row records; a row from before the kind was recorded is read from its message.
    errorKind: rowErrorKind(r),
    // Which side could not be reached. An unreadable tool call was the model's and a flagged prompt the
    // provider's filter's, though a row from before they were told apart names the endpoint.
    errorSource: r.error && !["malformed", "flagged"].includes(rowErrorKind(r)) ? r.errorSource ?? null : null,
    effort: r.effort?.how ?? null,
    confidence: r.confidence?.value ?? null,
    abstention: r.abstain?.abstention ?? null,
    perturb: r.perturb?.how ?? null,
    // A trial's cost is a fraction of a cent: written in full, where two decimals would say 0.00.
    costUsd: Number.isFinite(r.cost?.usd) ? String(Number(r.cost.usd.toFixed(8))) : null,
    reasoningChars: r.reasoningChars ?? null,
    depth: r.ctx?.depth ?? null,
    source: r.source ?? null,
  })), raw);
}

export function cellsToCsv(runId, summary, { raw = false } = {}) {
  // A rate over nothing is left blank, not written as 0: tool-use hygiene where no row was judged,
  // schema validity where no row had a schema to be valid against (a free-form cell), and every
  // rate and latency of a cell that lost all its trials (`scored` 0) — an outage is not a 0 %.
  const blank = { correctPct: null, toolUsePct: null, avgLatencyMs: null, latencyP50Ms: null, latencyP95Ms: null };
  return csv(CELL_COLUMNS, summary.cells.map((c) => ({ run: runId, ...c, toolArgsOkPct: c.toolArgsJudged ? c.toolArgsOkPct : null, schemaValidPct: c.schemaJudged === 0 ? null : c.schemaValidPct, ...(c.scored === 0 ? blank : {}) })), raw);
}

// A trial as an event log — the transcript protocol trace tools speak (one event per line, the
// kinds system / user / assistant / tool_call / tool_result), so a row can be handed to a trace
// viewer or set beside a recording. `seq` is the position; `ms` the time since the trial started
// where the row knows it (the synthetic loop's turns — a dialogue row records them from the start
// of each user turn, so the turns before it are added here). With turns, the order is the session's:
// each turn's text, then the calls it made and their results; without them (an arm, an old row),
// every call and result, then the final message.
export function traceEvents(row) {
  const events = [];
  const push = (kind, payload) => events.push({ seq: events.length, kind, ...payload });
  const calls = row.toolCalls ?? [];
  const results = row.toolResults ?? [];
  const resultFor = (c, i) => (c.id !== undefined && c.id !== null ? results.find((r) => r.id === c.id) : undefined) ?? results[i];
  let i = 0;
  const callEvents = (list) => {
    for (const c of list) {
      push("tool_call", { id: c.id ?? `call_${i + 1}`, name: c.name, args: c.arguments ?? {}, ...(c.agent ? { agent: c.agent } : {}), ...(c.turn ? { turn: c.turn } : {}) });
      const r = resultFor(c, i);
      if (r) push("tool_result", { id: c.id ?? r.id ?? `call_${i + 1}`, name: r.name ?? c.name, ok: r.ok !== false, output: r.content ?? null, ...(c.turn ? { turn: c.turn } : {}) });
      i++;
    }
  };
  // One user turn's worth of loop: the model's text before its calls, the calls and results, the
  // answer — or, without loop turns, the calls then the answer.
  const loop = (loopTurns, ownCalls, finalText, finish, turn = null, base = 0) => {
    const tag = turn ? { turn } : {};
    if (loopTurns.length) {
      const named = new Set();
      loopTurns.forEach((t, ti) => {
        const own = ownCalls.filter((c) => (t.calls ?? []).includes(c.id));
        for (const c of own) named.add(c.id);
        const last = ti === loopTurns.length - 1;
        const reason = t.finishReason ?? finish ?? null;
        if (t.text || !own.length) push("assistant", { text: t.text ?? "", ...(typeof t.ms === "number" ? { ms: base + t.ms } : {}), round: t.round ?? ti + 1, ...tag, ...(last && !own.length && reason !== null ? { finish_reason: reason } : {}) });
        callEvents(own);
      });
      callEvents(ownCalls.filter((c) => !named.has(c.id)));
    } else {
      callEvents(ownCalls);
      push("assistant", { text: finalText ?? "", ...tag, ...(finish !== null && finish !== undefined ? { finish_reason: finish } : {}) });
    }
  };
  if (row.system) push("system", { text: row.system });
  if (Array.isArray(row.dialogue) && row.dialogue.length) {
    // A scripted dialogue: every user turn, then what the model did and said in reply to it. The
    // loop's `ms` restart with each user turn; `base` is the time the turns before this one took.
    let base = 0;
    row.dialogue.forEach((d, di) => {
      const n = d.turn ?? di + 1;
      push("user", { text: di === 0 ? row.prompt ?? d.user ?? "" : d.user ?? "", turn: n });
      loop((row.turns ?? []).filter((t) => t.dialogueTurn === n), calls.filter((c) => c.turn === n), d.answer, di === row.dialogue.length - 1 ? row.finishReason ?? null : null, n, base);
      if (typeof d.ms === "number") base += d.ms;
    });
    return events;
  }
  push("user", { text: row.prompt ?? "" });
  loop(row.turns ?? [], calls, row.answerText, row.finishReason ?? null);
  return events;
}

export function traceJsonl(row) {
  const events = traceEvents(row);
  return events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : "");
}

export { ROW_COLUMNS, CELL_COLUMNS };
