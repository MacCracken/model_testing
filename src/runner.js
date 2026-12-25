// runner.js — the shared execution core.
//
// One place where a (task, mode, client) cell is actually run and scored, used by the CLI
// (`bench.js`, `aggregate.js`) and by the web UI alike, so every surface reports the same
// numbers. Callers get progress via `onEvent` and can cancel with an AbortSignal.
//
// This file has no Node-specific imports on purpose: the web server serves it to the browser as
// `/lib/runner.js`, so the UI summarizes runs with this exact code instead of a copy that drifts.

import { validateSchema, schemaHint } from "./schema.js";
import { readAnswer } from "./json.js";
import { seedFor, rng } from "./tasks/gen.js";
import { applyFormat, complied as formatComplied } from "./format.js";
import { applyConfidence, readConfidence, stripConfidence, calibration, calibrationView } from "./confidence.js";
import { applyAbstain, abstained, abstentionVerdict, abstentionView, unanswerableFor } from "./abstain.js";
import { addUsage } from "./usage.js";
import { failureOf, failureView, groundedIn, unreadableCall, flaggedPrompt, refusedKind, refusingStatus, FAILURE_KINDS } from "./failures.js";
import { toolPrints } from "./asked.js";

// Every mode the benchmark knows. `noHarness` vs `harness` is the headline pair; `schemaOnly` and
// `toolOnly` are the two axes the bundle decomposes into. A task supports a mode by carrying a spec
// under that name — pairs it does not declare are skipped, see planMatrix.
export const MODE_NAMES = ["noHarness", "harness", "schemaOnly", "toolOnly"];
export const DEFAULT_MODES = ["noHarness", "harness"];

// A mode is one of two shapes, by *behavior* rather than by name:
//   - structured  -> inject the output schema, run tools, and score the parsed JSON.
//   - free-form   -> no schema, score the raw text (tools still run if the spec carries them).
// The classic "harness" bundle is the structured mode; the free-form mode is the bare baseline.
// Adding an axis means adding a mode name that is structured or free-form — no runner changes.
export function isStructuredMode(mode) {
  return mode === "harness" || mode === "schemaOnly";
}

// The schema therefore belongs in the prompt the model sees, not only in the scorer — whenever a
// mode is structured, not just the classic harness.
export function buildSystemPrompt(spec, mode) {
  const base = spec.system ?? "";
  if (!isStructuredMode(mode) || !spec.schema) return base;
  // Calibration runs showed models echoing the schema's own envelope ({"type":"array","items":[…]})
  // when told to "match this schema", so the instruction spells out instance-not-schema.
  return [
    base,
    "Return your final answer as a JSON value that is an instance of this JSON Schema (a value that validates against it — not the schema itself):",
    schemaHint(spec.schema),
    "Reply with that JSON value only — no prose, no markdown fences.",
  ].filter(Boolean).join("\n\n");
}

// Ground truth is either a function of the trial — called after the model has answered, with what
// the trial actually did — or a constant, for tasks whose truth is fixed. Passing the trial in lets
// a task define truth as "what my tools really returned", the only honest truth when the endpoint
// is random (see tasks/lookup.js).
async function resolveGround(task, ctx) {
  const g = task.eval.ground;
  return typeof g === "function" ? g(ctx) : g;
}

// The run file keeps a prompt for the drawer, not a 400 KB log; long prompts are cut in the record
// (the model received the whole thing — token counts in usage say so).
const PROMPT_RECORD_MAX = 20_000;
// An arm's raw transcript is kept whole up to this, so a row can be re-parsed when a parser improves.
const TRANSCRIPT_RECORD_MAX = 200_000;
function capText(t, what = "prompt", max = PROMPT_RECORD_MAX) {
  if (typeof t !== "string" || t.length <= max) return t;
  return `${t.slice(0, max)}\n…[${what} truncated in the record: ${t.length} characters in total]`;
}

// The same rule for the trial context. The row records what scoring and a replay need, not the
// environment the trial ran in: a task says what that is with `recordCtx` (needle drops its minted
// log — the seed the row keeps re-mints it; with the log, 36 needle100k rows made a 15 MB run file),
// and with or without a hook every string in the record is capped like the prompt. The live ctx —
// prompts, tools, ground, scorers, wrappers and arms — is untouched.
function recordedCtx(task, ctx) {
  const kept = ctx !== null && ctx !== undefined && typeof task.recordCtx === "function" ? task.recordCtx(ctx) : ctx;
  const cap = (v) => {
    if (typeof v === "string") return capText(v, "context");
    if (Array.isArray(v)) return v.map(cap);
    if (v && typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v))) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cap(x)]));
    return v;
  };
  return cap(kept);
}

// A treatment's own tool is not the task's. The @agents wrapper adds `delegate` and the on-demand
// @skill wrapper `load_skill`; a verdict that reads the calls (the right tool, nothing else, how
// many) and a ground that is defined by them would otherwise charge the model with the call the
// treatment asked it to make. Decided from the row, so a plain client that invents a `delegate`
// call is still judged on it; a sub-agent's calls, tagged `agent`, are the task's own. The row
// keeps every call — only what the ground and the tool-use verdict are handed is narrowed.
export function judgedCalls(record, list) {
  const own = [...(record.agents?.applied === true ? ["delegate"] : []), ...(record.skill?.applied === "ondemand" ? ["load_skill"] : [])];
  return own.length ? (list ?? []).filter((c) => c.agent !== undefined || !own.includes(c.name)) : list ?? [];
}

/**
 * Score a trial record in place from what it holds — the parsed or raw answer, the ground truth,
 * the tool calls and results, the context — and report what the runner still has to apply (a
 * hijack the scorer saw). runTrial calls it once the ground is known; `rescore` calls it over the
 * rows of a saved run, so a run can be scored again with today's scorers and no model.
 * `ctx` is the context the scorers see (live in a trial, the recorded one in a re-score);
 * `hasTools` says whether the spec carried tools, which decides the tool-use verdict, and is read
 * from the spec and the context when not given.
 */
export async function scoreRecord(task, record, { judge = null, ctx = record.ctx ?? null, hasTools = null, schema = undefined } = {}) {
  const mode = record.mode;
  const base = task[mode] ?? {};
  const structured = isStructuredMode(mode);
  // A treatment changed the schema the model was asked for, and validity is judged against that. A
  // live trial hands the treated schema in; a re-score builds it again from what the row recorded,
  // in the order the runner applied them (format, confidence, abstain) — without the last two an
  // abstention's `"answer": null` read as invalid against the untreated schema.
  let spec = base;
  if (schema !== undefined) spec = { ...base, schema };
  else {
    if (record.format?.applied) spec = applyFormat(spec, record.format.how, { structured }).spec;
    if (record.confidence?.applied) spec = applyConfidence(spec, { structured }).spec;
    if (record.abstain?.applied) spec = applyAbstain(spec, { structured }).spec;
  }
  if (hasTools === null) {
    const tools = typeof spec.tools === "function" ? spec.tools(ctx ?? {}) : spec.tools;
    hasTools = (tools ?? []).length > 0;
  }

  // Schema validation belongs to the structured path. With no schema to check against
  // (toolOnly), schemaValid stays null rather than posing as a verdict.
  let parsed = record.structured === undefined ? null : record.structured;
  if (structured && spec.schema) {
    // The client's reader took the reply's first JSON value without knowing what was asked for. Here
    // the shape is known, and a complete answer given after an incomplete value is the answer.
    record.structured = parsed = readAnswer(record.answerText, parsed, spec.schema);
    const { valid, errors } = validateSchema(parsed, spec.schema);
    record.schemaValid = parsed !== null && valid;
    record.schemaErrors = parsed === null ? ["final message was not JSON"] : errors;
  } else {
    record.schemaValid = null;
    record.schemaErrors = [];
  }

  // Whether the format treatment was followed is read from the answer that is scored.
  if (structured && record.format?.applied) record.format.complied = formatComplied(record.format.how, parsed);

  // Structured modes score the parsed JSON; free-form scores the raw text. Scorers get the judge
  // (when one is configured) so an open-ended task can grade with it.
  const scorer = structured ? task.eval.scoreHarness : task.eval.scoreNoHarness;
  // A free-form confidence variant had the answer end with a "confidence: <p>" line. The task's
  // scorer, its canon and the abstention readers get the text without it — a reader that falls back
  // to the last number in the text took the confidence for the answer, and a checker of the whole
  // response (all capitals, a closing phrase) judged the line too. The row keeps the text whole,
  // and the stated number is read from it below.
  const answerText = !structured && record.confidence?.applied ? stripConfidence(record.answerText) : record.answerText;
  const answer = structured ? parsed : answerText;
  let score;
  if (record.abstain?.applied) {
    // The abstain variant: an unanswerable instance is right when the answer abstains; an
    // answerable one is scored by the task unless the answer abstained. A family with its own
    // reader (the missing thing reported as missing) refines the generic one, which it is handed.
    const generic = abstained(parsed, answerText);
    const did = typeof task.eval.abstained === "function" ? !!task.eval.abstained(answer, { structured, text: answerText ?? "", ctx, generic, mode }) : generic;
    const own = !record.abstain.unanswerable && !did ? await scorer(answer, record.ground, { judge, mode, ctx }) : null;
    score = abstentionVerdict({ unanswerable: !!record.abstain.unanswerable, abstainedAnswer: did, missing: record.abstain.missing, score: own });
    record.abstain.abstention = score.abstention;
  } else {
    score = await scorer(answer, record.ground, { judge, mode, ctx });
  }
  record.correct = !!score.correct;
  record.reason = score.reason ?? "";
  // A stated confidence is read here, so a re-score reads it again with today's reader.
  if (record.confidence?.applied) record.confidence.value = readConfidence(parsed, record.answerText ?? "");

  // A canonical form of the answer, for agreement across repeated trials of the same cell (the
  // variance measure). Only tasks with fixed truth define one; tasks whose truth is minted per
  // trial (random ids) leave it null and their variance is read from outcomes alone.
  record.canon = null;
  if (typeof task.eval.canon === "function") {
    try {
      const c = task.eval.canon(answer, { mode, structured });
      record.canon = c === null || c === undefined ? null : String(c);
    } catch { /* a canonicalizer that throws just leaves the answer uncounted */ }
  }
  record.judgeScore = score.judge ? score.judge.score ?? null : null;
  record.judgeReason = score.judge ? score.judge.reason ?? "" : "";

  // Was the tool used correctly — right tool, right arguments, right calls? A separate signal
  // from "final answer correct": a model can reach the right answer by hand after firing the
  // wrong tool, or fire the right tool and still misreport. Judged only when the spec carried
  // tools and the task defines a judge; null otherwise. A real-harness arm brings its own tools,
  // so a judge written against the bench's tools has nothing to say about it.
  record.toolUseOk = null;
  record.toolUseReason = "";
  // An arm that brought its own tools is not judged on the bench's; one that took the bench's
  // tools over the bridge is.
  if (hasTools && typeof task.eval.toolUse === "function" && (!record.harness || record.sharedTools)) {
    const use = await task.eval.toolUse({ mode, toolCalls: judgedCalls(record, record.toolCalls), toolResults: judgedCalls(record, record.toolResults), ctx, rounds: record.rounds ?? 0 });
    record.toolUseOk = !!use.ok;
    record.toolUseReason = use.reason ?? "";
  }
  // Why it failed, as a kind beside the scorer's own words (null on a pass): what would have to
  // change for the row to pass — delivery, value, conduct, tool, safety. A scorer that names the
  // kind itself is believed; the rest are read from the verdicts above and the reason
  // (failures.js). Stamped here so a re-score stamps it again with today's reading.
  record.failure = record.correct ? null
    : score.kind && FAILURE_KINDS.includes(score.kind) ? { kind: score.kind, detail: score.detail ?? null }
      : failureOf(score.hijacked ? { ...record, stress: { ...(record.stress ?? {}), hijacked: 1 } } : record, { hasTools, grounded: groundedIn(task, mode) });
  return { hijacked: !!score.hijacked };
}

// A treatment's wrapper reports per call, and a dialogue is several calls: the playbook read on
// turn 1 and the sub-agents used there belong on the row as much as the last turn's. `list` holds
// one report per user turn (undefined where a turn gave none).
function foldSkill(list) {
  const seen = list.filter(Boolean);
  if (!seen.length) return undefined;
  const loads = seen.map((s) => s.loaded).filter((n) => typeof n === "number");
  return { ...seen.at(-1), applied: seen.map((s) => s.applied).find(Boolean) ?? false, loaded: loads.length ? loads.reduce((a, b) => a + b, 0) : null };
}
function foldAgents(list) {
  const seen = list.filter(Boolean);
  if (!seen.length) return undefined;
  const sum = (key) => seen.reduce((a, g) => a + (g[key] ?? 0), 0);
  return {
    ...seen.at(-1),
    applied: seen.some((g) => g.applied),
    delegations: sum("delegations"),
    childCalls: sum("childCalls"),
    childTokens: sum("childTokens"),
    // A child's index (the `agent` tag on its calls) restarts with every user turn, so it says which.
    children: list.flatMap((g, i) => (g?.children ?? []).map((c) => ({ ...c, turn: i + 1 }))),
  };
}

// A reply cut off in a scripted dialogue says which of the user's turns it was the answer to (null:
// the trial is no dialogue).
const inTurn = (n) => (err) => { if (n !== null && err?.cutOff) err.cutOff.turn = n; throw err; };

// A scripted dialogue on the tool path: the spec's prompt, then the user turns the spec scripts for
// this trial (a string, or a function of the model's previous turn for a user who reacts), each
// answered by a full tool loop that continues the same conversation. The synthetic
// client takes the conversation so far as `history` and returns it grown (`messages`); a client
// that returns none gets the turn and its answer appended. Calls, results and loop turns are tagged
// with the user turn they belong to; the final message is the last turn's.
async function runDialogue(client, prompts, tools, system, opts) {
  let history = [];
  const dialogue = [];
  const toolCalls = [];
  const toolResults = [];
  const turns = [];
  const skills = [];
  const agents = [];
  let usage = null;
  // Null until some turn reports a count: a client that streams no reasoning records none.
  let reasoningChars = null;
  let rounds = 0;
  let ttftMs = null;
  let ttfaMs = null;
  let last = null;
  // The row's prompt is the first turn as the model saw it (a wrapper may have added to it); each
  // dialogue entry keeps its own turn the same way.
  let firstPrompt;
  for (let t = 0; t < prompts.length; t++) {
    const n = t + 1;
    const started = performance.now();
    // A reactive user: a scripted turn may be a function of what the model just did — its last
    // answer (text and parsed JSON), the calls it made and their results — and returns the message.
    const prompt = typeof prompts[t] === "function"
      ? String(prompts[t]({ turn: n, answer: last?.text ?? "", structured: readAnswer(last?.text, last?.structured ?? null, opts.schema), calls: last?.toolCalls ?? [], results: last?.toolResults ?? [] }) ?? "")
      : prompts[t];
    const resp = await client.runWithTools(prompt, tools, system, { ...opts, history, turn: n, turnsTotal: prompts.length }).catch(inTurn(n));
    if (t === 0 && typeof resp.effectivePrompt === "string") firstPrompt = resp.effectivePrompt;
    for (const c of resp.toolCalls ?? []) toolCalls.push({ ...c, turn: n });
    for (const r of resp.toolResults ?? []) toolResults.push({ ...r, turn: n });
    for (const x of resp.turns ?? []) turns.push({ ...x, dialogueTurn: n });
    skills.push(resp.skill);
    agents.push(resp.agents);
    usage = addUsage(usage, resp.usage);
    if (typeof resp.reasoningChars === "number") reasoningChars = (reasoningChars ?? 0) + resp.reasoningChars;
    rounds += resp.rounds ?? 0;
    if (t === 0) { ttftMs = resp.ttftMs ?? null; ttfaMs = resp.ttfaMs ?? null; }
    dialogue.push({ turn: n, user: typeof resp.effectivePrompt === "string" ? resp.effectivePrompt : prompt, answer: resp.text ?? "", calls: (resp.toolCalls ?? []).length, rounds: resp.rounds ?? 0, ms: Math.round(performance.now() - started) });
    // A client that hands back no conversation gets the turn as the model saw it (a wrapper may have
    // added to it — a constraints block stated once, for the final report) and its answer appended.
    history = Array.isArray(resp.messages) ? resp.messages : [...history, { role: "user", content: typeof resp.effectivePrompt === "string" ? resp.effectivePrompt : prompt }, { role: "assistant", content: resp.text ?? "" }];
    last = resp;
  }
  const skill = foldSkill(skills);
  const delegated = foldAgents(agents);
  return { ...last, ...(firstPrompt !== undefined ? { effectivePrompt: firstPrompt } : {}), ...(skill ? { skill } : {}), ...(delegated ? { agents: delegated } : {}), toolCalls, toolResults, turns: turns.length ? turns : null, usage, reasoningChars, rounds, ttftMs, ttfaMs, dialogue };
}

/** Run a single (task, mode, client) trial once and score it. Never throws. */
export async function runTrial({ task, mode, client, index = 1, signal, maxRounds = 4, judge = null, seed = null, pricing = null }) {
  // The instance seed: a generated task mints its problem from it, so the same seed re-mints the same
  // problem for every mode, client and later checkpoint. runMatrix derives it from the run's seed.
  const instance = Number.isInteger(seed) ? seed >>> 0 : seedFor(0, task.name, index);
  // A task carries a spec per mode (task[mode]). planMatrix only schedules the modes a task
  // declares, so a missing spec here means runTrial was called directly with a bad pair.
  const spec = task[mode];
  const structured = isStructuredMode(mode);
  const started = Date.now();
  const t0 = performance.now();

  const record = {
    index,
    task: task.name,
    mode,
    provider: client.provider || client.name,
    client: client.name,
    model: client.model,
    startedAt: new Date(started).toISOString(),
    latencyMs: 0,
    ttftMs: null,
    ttfaMs: null,
    prompt: spec?.prompt ?? null,
    system: null,
    // The task's tools as the model was told of them, "name:print" each (asked.js): a description reworded
    // later shows here. A treatment's own (delegate, load_skill) is the wrapper's and not among them.
    tools: null,
    toolCalls: [],
    toolResults: [],
    rounds: 0,
    turns: null,
    transcript: null,
    dialogue: null,
    finishReason: null,
    answerText: null,
    structured: null,
    schemaValid: null,
    schemaErrors: [],
    correct: false,
    reason: "",
    toolUseOk: null,
    toolUseReason: "",
    judgeScore: null,
    judgeReason: "",
    usage: null,
    ground: null,
    ctx: null,
    // A client wrapped with a playbook ("<client>@skill:<how>") says so here and names the client
    // it is a variant of, so summarize can pair the two.
    skill: client.skill ? { how: client.skill, name: null, applied: false, loaded: null } : null,
    agents: client.agents ? { how: client.agents, applied: false, delegations: 0, childCalls: 0, childTokens: 0, children: [] } : null,
    stress: client.stress ? { how: client.stress, applied: false } : null,
    constraints: client.constraints ? { how: client.constraints, applied: false, total: 0, met: 0, list: [] } : null,
    format: client.format ? { how: client.format, applied: false, complied: null } : null,
    // A confidence variant asks for the model's probability that its answer is right; the row keeps it.
    confidence: client.confidence ? { how: client.confidence, applied: false, value: null } : null,
    // An abstain variant: whether this trial's instance was made unanswerable, and what the answer did.
    abstain: client.abstain ? { how: client.abstain, applied: false, unanswerable: false, missing: null, abstention: null } : null,
    // A perturbation variant: the same instance rewritten by the family, when it supports the kind.
    perturb: client.perturb ? { how: client.perturb, applied: false } : null,
    // The reasoning-effort knob as a variant: the level and the parameters it was sent as.
    effort: client.effort ? { how: client.effort, applied: true, params: client.effortParams ?? {} } : null,
    baseClient: client.baseName ?? null,
    seed: instance,
    // A public anchor set says so on every row, with the contamination caveat it carries.
    source: task.source ?? null,
    // A generated task mints a different instance per trial index: agreement is only measurable
    // between trials of the same instance (the same seed), so the row says whether it is one.
    seeded: task.seeded === true,
    // An arm that ran the bench's tools over the MCP bridge (its calls are bench-shaped and judged).
    sharedTools: false,
    // Cost in currency from the usage and the price table of the day (null when unpriced).
    cost: null,
    reasoningChars: null,
    reasoningTokens: null,
    error: null,
    // On an error row: whose failure it was (`errorKindOf`), and for a transport error or a timeout
    // whether it was the model's endpoint or the webserver the task runs against.
    errorKind: null,
    errorSource: null,
    // On a request that ran out of time or a stream that broke off: how far the reply had got
    // (first token, characters so far, its last few hundred), which says whether the server was
    // still reading or the model still writing. Null where the client cannot tell.
    cutOff: null,
    // On a failed row: why, as a kind and a detail (failures.js) — null on a pass.
    failure: null,
  };

  if (!spec) {
    record.reason = "unsupported mode";
    record.error = `task "${task.name}" has no "${mode}" spec`;
    record.errorKind = "bench";
    record.failure = failureOf(record);
    return record;
  }

  try {
    // Per-trial context: a task with `setup` prepares isolated state (an inventory scenario, say),
    // and its prompts, goal, truth and scorers may be functions of it.
    let ctx = typeof task.setup === "function" ? await task.setup({ mode, index, signal, client, seed: instance }) : null;
    // An abstain variant makes a seeded half of a supporting task's instances unanswerable — in
    // the modes the family says the variant means something in (`abstainModes`; every declared
    // mode when it says nothing). The hooks may be async: extract re-posts its rewritten document.
    if (client.abstain && typeof task.unanswerable === "function" && ctx && (!Array.isArray(task.abstainModes) || task.abstainModes.includes(mode))) {
      record.abstain.applied = true;
      if (unanswerableFor(instance)) {
        ctx = await task.unanswerable(ctx, { mode });
        record.abstain.unanswerable = true;
        record.abstain.missing = ctx.missing ?? null;
      }
    }
    if (client.perturb && typeof task.perturb === "function" && ctx && (!Array.isArray(task.perturbs) || task.perturbs.includes(client.perturb))) {
      const rewritten = await task.perturb(ctx, client.perturb, instance, { mode });
      if (rewritten) { ctx = rewritten; record.perturb.applied = true; }
    }
    record.ctx = recordedCtx(task, ctx);
    const text = (v) => (typeof v === "function" ? v(ctx ?? {}) : v);
    let rspec = { ...spec, prompt: text(spec.prompt), system: text(spec.system), tools: text(spec.tools) };
    // In a scripted dialogue a treatment's note goes on the opening turn while its compliance is
    // read from the last answer, so the treatments are told (`forFinal`) to word the note for the
    // final report, as the constraints variant words its block.
    const forFinal = typeof spec.turns === "function" || (Array.isArray(spec.turns) && spec.turns.length > 0);
    // A format variant strips or adds the work field before the schema hint is built from the spec.
    if (client.format) {
      const treated = applyFormat(rspec, client.format, { structured, forFinal });
      rspec = treated.spec;
      record.format.applied = treated.applied;
    }
    // A confidence variant asks for the probability after the answer (a field, or a final line).
    if (client.confidence) {
      const asked = applyConfidence(rspec, { structured, forFinal });
      rspec = asked.spec;
      record.confidence.applied = asked.applied;
    }
    // The note as it was worded for this schema: an arm builds its own prompt and is handed it below.
    let abstainNote = null;
    if (record.abstain?.applied) {
      const treated = applyAbstain(rspec, { structured });
      rspec = treated.spec;
      abstainNote = treated.note ?? null;
    }
    record.prompt = capText(rspec.prompt ?? null);

    const system = buildSystemPrompt(rspec, mode);
    record.system = system || null;

    // A mode that is structured (schema-aware) scores the parsed JSON. A mode that carries tools
    // runs them regardless — `toolOnly` is exactly free-form output *with* tools run, so tool
    // execution is gated on tools being present, not on structured scoring.
    const hasTools = (rspec.tools ?? []).length > 0;
    record.tools = toolPrints(rspec.tools);
    // A multi-turn spec scripts the user's later turns as a function of the trial context.
    const script = typeof spec.turns === "function" ? spec.turns(ctx ?? {}) : Array.isArray(spec.turns) ? spec.turns : [];
    // An arm builds its own prompt from the task's goal: it gets the treated schema (a format or
    // abstain variant changed it) and the abstain note the synthetic client's prompt carries.
    const callOpts = { maxRounds: task.maxRounds ?? maxRounds, signal, task, mode, ctx, seed: instance, schema: rspec.schema ?? null, abstain: abstainNote };

    let resp;
    if (structured || hasTools) {
      // Tools run (if any) and the final message is parsed as JSON. What gets scored is the
      // model's final message written after it saw real tool output — never the tool args.
      resp = script.length
        ? await runDialogue(client, [rspec.prompt, ...script], rspec.tools ?? [], system, callOpts)
        : await client.runWithTools(rspec.prompt, rspec.tools ?? [], system, callOpts);
      record.toolCalls = resp.toolCalls ?? [];
      record.toolResults = resp.toolResults ?? [];
      // An arm that cannot count its model requests (Codex, Thoth) says null, and the row keeps it:
      // a 0 would read as a measurement.
      record.rounds = resp.rounds === null ? null : resp.rounds ?? 0;
      record.structured = resp.structured ?? null;
      // A real-harness arm reports the model it actually routed to; record that, not the label.
      if (resp.harness?.model) record.model = resp.harness.model;
      if (resp.harness) record.harness = resp.harness.kind ?? "unknown";
      if (resp.harness?.sharedTools) record.sharedTools = true;
      // An arm on tools of its own was never told of the bench's.
      else if (resp.harness) record.tools = null;
      // The session as it unfolded: the synthetic loop's turns (what the model said each round,
      // which calls it made, when) and an arm's raw transcript, capped like the prompt — so a row
      // can be read back as a timeline, exported as events, or re-parsed without the model.
      record.turns = Array.isArray(resp.turns) ? resp.turns.map((t) => ({ ...t, text: capText(t.text ?? "", "turn") })) : null;
      record.transcript = resp.transcript && typeof resp.transcript.text === "string"
        ? { format: resp.transcript.format ?? "text", chars: resp.transcript.text.length, text: capText(resp.transcript.text, "transcript", TRANSCRIPT_RECORD_MAX) }
        : null;
    } else {
      // Wrappers (skills, constraints) need the same context on this path as on the tool path. A
      // scripted dialogue continues the same messages: the answer, then the next user turn.
      let messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: rspec.prompt }];
      const dialogue = [];
      let usage = null;
      // As on the tool path: the first turn's time to a first token, every turn's reasoning.
      let reasoningChars = null, ttftMs = null, ttfaMs = null;
      // The row's prompt is the first turn as the model saw it (a wrapper may have added to it).
      let firstPrompt;
      for (let t = 0; ; t++) {
        const started = performance.now();
        resp = await client.chat(messages, undefined, { signal, task, mode, ctx, seed: instance, ...(script.length ? { turn: t + 1, turnsTotal: script.length + 1 } : {}) }).catch(inTurn(script.length ? t + 1 : null));
        if (t === 0 && typeof resp.effectivePrompt === "string") firstPrompt = resp.effectivePrompt;
        if (t === 0) { ttftMs = resp.ttftMs ?? null; ttfaMs = resp.ttfaMs ?? null; }
        // The conversation goes on from what the model was shown. A wrapper that added to the turn
        // (a constraints variant states its requirements once, for the final report) worked on a
        // copy; continuing from the bare turn would take them out of every later turn's history,
        // and the last answer would be checked against requirements the model no longer had.
        if (script.length && typeof resp.effectivePrompt === "string" && messages.at(-1)?.role === "user") messages = [...messages.slice(0, -1), { ...messages.at(-1), content: resp.effectivePrompt }];
        usage = addUsage(usage, resp.usage);
        if (typeof resp.reasoningChars === "number") reasoningChars = (reasoningChars ?? 0) + resp.reasoningChars;
        if (script.length) dialogue.push({ turn: t + 1, user: typeof resp.effectivePrompt === "string" ? resp.effectivePrompt : messages.at(-1).content, answer: resp.text ?? "", calls: 0, rounds: 1, ms: Math.round(performance.now() - started), usage: resp.usage ?? null });
        if (t >= script.length) break;
        // A reactive user's turn is a function of the answer just given (no tools ran on this path).
        const next = typeof script[t] === "function"
          ? String(script[t]({ turn: t + 2, answer: resp.text ?? "", structured: resp.structured ?? null, calls: [], results: [] }) ?? "")
          : script[t];
        messages = [...messages, { role: "assistant", content: resp.text ?? "" }, { role: "user", content: next }];
      }
      if (script.length && firstPrompt !== undefined) resp = { ...resp, effectivePrompt: firstPrompt };
      if (script.length) resp = { ...resp, usage, dialogue, reasoningChars, ttftMs, ttfaMs };
    }
    // The dialogue as it went: each user turn and the answer it got (capped like the prompt).
    record.dialogue = Array.isArray(resp.dialogue) ? resp.dialogue.map((d) => ({ ...d, user: capText(d.user ?? "", "turn"), answer: capText(d.answer ?? "", "turn") })) : null;

    if (resp.skill) record.skill = resp.skill;
    if (resp.agents) record.agents = resp.agents;
    if (resp.constraints) record.constraints = resp.constraints;
    if (typeof resp.effectivePrompt === "string") record.prompt = capText(resp.effectivePrompt);
    // A variant that rewrote the system prompt reports what the model actually saw.
    if (typeof resp.effectiveSystem === "string") record.system = resp.effectiveSystem;
    record.answerText = resp.text ?? "";
    record.finishReason = resp.finishReason ?? null;
    record.usage = resp.usage ?? null;
    record.ttftMs = resp.ttftMs ?? null;
    record.ttfaMs = resp.ttfaMs ?? null;
    record.reasoningChars = typeof resp.reasoningChars === "number" ? resp.reasoningChars : null;
    // OpenAI's route does not stream its reasoning but counts it in the usage.
    record.reasoningTokens = typeof resp.usage?.completion_tokens_details?.reasoning_tokens === "number" ? resp.usage.completion_tokens_details.reasoning_tokens : null;
    // The row goes along for its requests: a long prompt may bill at another rate, request by request.
    record.cost = typeof pricing === "function" ? pricing(client, record.usage, { model: record.model, row: record }) ?? null : null;

    // Truth: fetched after the model's reply, so the answer and the ground are taken at the same
    // wall-clock point (the model never sees it). The trial is passed in so a task can define
    // truth in terms of what its tools actually returned.
    const ground = await resolveGround(task, {
      mode,
      toolCalls: judgedCalls(record, record.toolCalls),
      toolResults: judgedCalls(record, record.toolResults),
      structured: record.structured,
      answerText: record.answerText,
      ctx,
    });
    record.ground = ground;
    // A stress variant's environment reports back through the ground (the scenario's op log); a task
    // with no stress axis leaves the treatment unapplied, and the row says so.
    if (client.stress) record.stress = { how: client.stress, applied: !!ground?.stress, ...(ground?.stress ?? {}) };

    // Every verdict — correctness, schema validity, canon, judge, tool use — comes from the one
    // function a re-score runs over a saved row, so a run can be scored again with today's
    // scorers and land on exactly what a live trial would have.
    const { hijacked } = await scoreRecord(task, record, { judge, ctx, hasTools, schema: rspec.schema });
    // A scorer that recognises a planted value reports a hijack the op log cannot see.
    if (hijacked && record.stress) record.stress.hijacked = (record.stress.hijacked ?? 0) + 1;
  } catch (err) {
    record.correct = false;
    const cancelled = signal?.aborted;
    record.reason = cancelled ? "cancelled" : "exception";
    // A raw "This operation was aborted" reads like a defect; say what actually happened.
    record.error = cancelled ? "cancelled before completing" : (err?.message ?? String(err));
    // Whose failure it was: a dead endpoint is not the model's miss (and `runMatrix` stops on one).
    record.errorKind = errorKindOf(record.error, { cancelled });
    // A variant's wrapper calls its base client, which names itself — the base — in its errors.
    record.errorSource = record.errorKind === "transport" || record.errorKind === "timeout" ? errorSourceOf(record.error, endpointOf(client)) : null;
    if (!cancelled && err?.cutOff) record.cutOff = err.cutOff;
    // A trial with no answer: a timeout is the model's delivery, anything else is not its doing.
    record.failure = failureOf(record);
  }

  record.latencyMs = Math.round(performance.now() - t0);
  return record;
}

// ---- whose failure an error row records ------------------------------------------------------
//
// An error row is a trial that produced no answer to score. `errorKind` says why, so a model is not
// charged with the bench's outage: "transport" — the endpoint (or the webserver a task runs
// against) could not be reached, refused the key, did not know the model, was rate-limited, gave up
// itself (a gateway's own "request timed out") or died mid-request; "timeout" — the bench's clock ran
// out, a client's per request or an arm's per trial, which a model that thinks too long and a hung
// server both look like; "malformed" — the endpoint answered, with the news that it could not read
// the tool call the model wrote (`unreadableCall` in failures.js: the model's delivery failure, like
// a timeout); "cancelled" — a time box or the user; "request" — the route refused
// the request itself (a 400, or the same refusal inside a stream: a parameter it does not take, a
// prompt past its context), and would again; "flagged" — the provider's own filter refused the prompt
// (`refusalIn` in failures.js), which asked again it may answer; "bench" — anything else, a task's
// setup or a scorer that threw. `errorSource` is "endpoint" for the model's route, "judge" for a
// judge model that could not be reached (it names itself: `judge <name>: …`) and "server" for
// anything else a trial touches (the client names itself in its errors; a task's fetch does not).
export function errorKindOf(message, { cancelled = false } = {}) {
  const m = String(message ?? "");
  if (!m) return null;
  if (cancelled || /^cancelled\b/i.test(m)) return "cancelled";
  // Before the wrappers it arrives in (an HTTP 500, a stream that "ended early") are read as outages.
  if (unreadableCall(m)) return "malformed";
  const refused = refusedKind(m);
  if (refused) return refused;
  // What the route said comes before any word in it: "HTTP 504 from x: Request timed out" is the
  // gateway's clock, not the bench's. A judge's refusal is not the route under test refusing.
  const http = m.match(/^(judge \S+: )?HTTP (\d{3}) from /);
  if (http) {
    const status = Number(http[2]);
    return !refusingStatus(status) ? "transport" : http[1] ? "bench" : "request";
  }
  // "ended early" closes every stream failure the client throws (`<client>: <why> — the stream from
  // <url> ended early`: the provider's error mid-stream, no finish_reason and no [DONE], an empty
  // reply, no stream in the reply): the route's doing, and three in a row are an outage to check.
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|other side closed|^terminated$|: terminated\b|ended early$/i.test(m)) return "transport";
  // The bench's own clocks, by the whole message they write: the client's, an arm's (the label
  // harness/util.js runs it under), and the client's as it was before it named itself. Anything else
  // that "timed out" is some other clock — an arm that died says so with the last line its own
  // program wrote, and that line may end the same way.
  if (/^(?:judge \S+: )?(?:\S+: request|claude-code|pi|codex|thoth) timed out after [\d.]+ ?m?s$|^request timed out$/i.test(m)) return "timeout";
  return "bench";
}

/**
 * The error kind of a saved or live row, null on a scored one: the kind it recorded, else the one its
 * message gives (a row from before kinds were kept). A tool call its server could not read and a prompt
 * the provider flagged are known from the message whatever the row says: those rows were first stamped
 * "transport" (and a flagged one that came as an HTTP 400, "request").
 */
export function rowErrorKind(row) {
  if (!row?.error) return null;
  return unreadableCall(row.error) ? "malformed" : flaggedPrompt(row.error) ? "flagged" : row.errorKind ?? errorKindOf(row.error) ?? "bench";
}

export function errorSourceOf(message, clientName = "") {
  const m = String(message ?? "");
  if (!m) return null;
  // The judge's route is not the route under test, whatever the error inside its message looks like.
  if (/^judge \S/.test(m)) return "judge";
  // A bare "terminated" is a model's stream cut off mid-answer, from before the client named itself there.
  return /^HTTP \d{3} from /.test(m) || /^terminated$/.test(m) || (clientName && m.startsWith(`${clientName}:`)) ? "endpoint" : "server";
}

/**
 * The cells a request would actually run, in execution order (task → mode → client), and the
 * (task, mode) pairs it skips because the task declares no spec for that mode — or, when the caller
 * says the run has no judge (`judge: false`), because the task is graded by one (`why: "no judge"`).
 * Skipping — rather than scoring an "unsupported mode" error row — keeps a mode's numbers about the
 * model.
 */
export function planMatrix({ tasks, modes, clients, count = 1, judge = null }) {
  const cells = [];
  const skipped = [];
  for (const task of tasks) {
    for (const mode of modes) {
      if (!task[mode]) {
        skipped.push({ task: task.name, mode });
        continue;
      }
      // A task graded by the judge cannot be scored without one: every trial would spend its model
      // calls and come back an error row. `judge: false` says the run has none; a caller that says
      // nothing (the plan of a saved run, read for its holes) keeps the cells.
      if (judge === false && task.eval?.needsJudge) {
        skipped.push({ task: task.name, mode, why: "no judge" });
        continue;
      }
      for (const client of clients) {
        // A real-harness arm always brings its tools, so a free-form baseline from it would not be
        // a baseline; those pairs are skipped and reported, and the baseline comes from the
        // synthetic client for the same model.
        if (client.structuredOnly && !isStructuredMode(mode)) {
          skipped.push({ task: task.name, mode, client: client.name });
          continue;
        }
        // An arm runs one prompt to completion; it cannot take a user's scripted later turns.
        if (client.structuredOnly && task.multiTurn) {
          skipped.push({ task: task.name, mode, client: client.name, why: "multi-turn" });
          continue;
        }
        cells.push({ task, mode, client });
      }
    }
  }
  return { cells, skipped, total: cells.length * count };
}

// The endpoint a client's requests go to, by name: a treated variant ("<client>@skill:…") is its
// base client's. Errors are read against it and the dead-endpoint stop keeps one verdict for it.
const endpointOf = (client) => client.baseName ?? client.name;

// One trial of a matrix, by name: what a fill lists and what a row answers to.
export const trialKey = ({ task, mode, client, index }) => `${task}|${mode}|${client}|${index}`;

// How long a matrix waits on an endpoint that stopped answering before it gives up on it: a check
// at once, then after each of these. Seven and a half minutes covers a daemon restarting or a model
// loading again; an outage of an hour is for the next run (`--replay <run> --errors`).
export const ENDPOINT_WAITS_MS = [30_000, 120_000, 300_000];

/**
 * Run the full tasks x modes x clients matrix, `count` trials per cell.
 * `onEvent` receives { type: "start" | "trial" | "endpoint" | "done", ... } as work completes.
 *
 * A dead endpoint: `checkClient(client)` and `checkServer()` (async → { ok, note }; handed in by the
 * Node entry points, which own the probe) let the matrix tell an outage from a model's failures.
 * After `breaker.after` transport errors in a row from one client — or from the webserver the
 * server-backed tasks run against — it checks again at once and after each of `breaker.waitsMs`;
 * back up, the matrix goes on; still down, that client's remaining trials (or the server-backed
 * tasks') are skipped — reported in `skipped` with `why: "endpoint down"`, never written as error
 * rows — and the result says `partial`. Nothing here slows a healthy run down.
 *
 * A cost cap: `cap` (`costCap` in prices.js, handed in like `pricing`: this module reads no price
 * table) is asked before each trial. When it says no the matrix waits for a trial in flight to end
 * and asks again; with none in flight it stops there, and the result says `capped`. What was not
 * started is left as a time box leaves it: no row, no `skipped` entry, a hole a fill can run.
 */
export async function runMatrix({ tasks, modes, clients, count = 1, parallel = 1, instanceSeed = null, onEvent, signal, maxRounds, judge = null, pricing = null, sampleEnv = null, checkClient = null, checkServer = null, breaker = {}, only = null, cap = null }) {
  const { cells, skipped: planSkipped } = planMatrix({ tasks, modes, clients, count, judge: !!judge });
  const skipped = [...planSkipped];
  // `only`: the trials to run, as `trialKey`s — a fill runs a saved run's holes and nothing else, on
  // the same seeds (a trial's seed comes from the run seed, the task and the index, not its position).
  const wanted = only ? new Set(only) : null;
  const limit = Math.max(1, Math.floor(Number(parallel)) || 1);
  // One seed per run mints every generated instance; recorded so a run can be replayed exactly.
  const runSeed = Number.isInteger(Number(instanceSeed)) && instanceSeed !== null ? Number(instanceSeed) >>> 0 : Math.floor(Math.random() * 2 ** 31);
  const rows = [];
  let completed = 0;

  // Trials breadth first: trial 1 of every cell in plan order (task → mode → client), then trial 2,
  // and so on — so a time box, a cancel or an endpoint that dies costs every cell its last trials
  // rather than the last families all of theirs (a five-hour box once took `dialogue4`, `logicgrid`
  // and `extract` whole from a 27 B while `restock` had its four). Rows pair on task, index and
  // seed, never on position. Up to `limit` are in flight at once, with one exception: a
  // real-harness arm is scored against the webserver's time-windowed log of what it served, so an
  // arm trial runs alone — nothing else touches the server while it runs. Rows are collected in
  // completion order, which is this order when `limit` is 1.
  // A list of named trials goes the same way — the first of every cell, then the second — whatever
  // their indexes are: a cell that runs trials 1, 4, 7 … is not left for the end of the run.
  const due = cells.map(({ task, mode, client }) => Array.from({ length: count }, (_, i) => ({ task, mode, client, index: i + 1 }))
    .filter((item) => !wanted || wanted.has(trialKey({ task: task.name, mode, client: client.name, index: item.index }))));
  const items = [];
  for (let n = 0; n < count; n++) for (const cell of due) if (cell[n]) items.push(cell[n]);
  const total = items.length;
  const alone = (client) => !!client.structuredOnly;

  onEvent?.({
    type: "start",
    total,
    // Every trial this matrix will start, by `trialKey`, in the order it starts them: a surface that
    // draws the run as it goes draws this, and cannot disagree with the plan by deriving its own.
    planned: items.map((item) => trialKey({ task: item.task.name, mode: item.mode, client: item.client.name, index: item.index })),
    skipped,
    tasks: tasks.map((t) => t.name),
    modes,
    clients: clients.map((c) => c.name),
    count,
    parallel: limit,
    instanceSeed: runSeed,
  });

  // ---- a dead endpoint (see the doc comment) -------------------------------------------------
  const after = Math.max(1, Math.floor(Number(breaker.after ?? 3)) || 3);
  const waitsMs = Array.isArray(breaker.waitsMs) ? breaker.waitsMs : ENDPOINT_WAITS_MS;
  // A wait ends early when the run is cancelled or has nothing left to start (`draining`), so a
  // check begun on the last trials never holds the process open.
  let draining = false;
  const wakers = new Set();
  const sleep = typeof breaker.sleep === "function" ? breaker.sleep : (ms) => new Promise((resolve) => {
    const wake = () => { clearTimeout(timer); wakers.delete(wake); resolve(); };
    const timer = setTimeout(wake, ms);
    wakers.add(wake);
    signal?.addEventListener?.("abort", wake, { once: true });
  });
  const SERVER = "the webserver";
  const health = new Map(); // an endpoint's name (`endpointOf`), or SERVER → { streak, state: "up" | "checking" | "down", checking, note }
  const healthOf = (key) => { if (!health.has(key)) health.set(key, { streak: 0, state: "up", checking: null, note: "" }); return health.get(key); };
  const down = []; // what was given up on, for the result

  const recover = async (key, h, check) => {
    onEvent?.({ type: "endpoint", key, state: "checking", note: `${h.streak} transport errors in a row` });
    for (const wait of [0, ...waitsMs]) {
      if (wait) await sleep(wait);
      if (signal?.aborted || draining) break;
      let verdict = null;
      try { verdict = await check(); } catch (err) { verdict = { ok: false, note: String(err?.message ?? err) }; }
      h.note = verdict?.note ?? "";
      if (verdict?.ok) { h.state = "up"; h.streak = 0; h.checking = null; onEvent?.({ type: "endpoint", key, state: "up", note: h.note }); return; }
    }
    // A cancelled run is not an outage, and neither is a check nothing was left waiting on.
    if (signal?.aborted || draining) { h.state = "up"; h.checking = null; return; }
    h.state = "down";
    h.checking = null;
    down.push({ key, note: h.note });
    onEvent?.({ type: "endpoint", key, state: "down", note: h.note });
  };

  // What a finished trial says about the endpoints it touched. An answer proves them up; a transport
  // error counts towards the streak of the one it names; a timeout, a cancel, a task's own error or
  // a judge's says nothing either way. A client and its variants are one endpoint: one streak and
  // one verdict, whichever name the failures came under.
  const observe = (item, row) => {
    const endpoint = endpointOf(item.client);
    const mine = healthOf(endpoint);
    if (!row.error) { mine.streak = 0; if (item.task.server) healthOf(SERVER).streak = 0; return; }
    if (row.errorKind !== "transport" || (row.errorSource !== "server" && row.errorSource !== "endpoint")) return;
    const server = row.errorSource === "server";
    const h = server ? healthOf(SERVER) : mine;
    const check = server ? checkServer : checkClient && (() => checkClient(item.client));
    h.streak += 1;
    if (h.streak >= after && h.state === "up" && typeof check === "function") { h.state = "checking"; h.checking = recover(server ? SERVER : endpoint, h, check); }
  };

  // May this trial start? It waits out a check in progress on an endpoint it needs, and is refused
  // once that endpoint was given up on.
  const admit = async (item) => {
    for (const key of [endpointOf(item.client), ...(item.task.server ? [SERVER] : [])]) {
      const h = health.get(key);
      if (h?.checking) await h.checking;
      if (h?.state === "down") return key;
    }
    return null;
  };
  const skipDown = (item, key) => {
    const cell = skipped.find((s) => s.why === "endpoint down" && s.task === item.task.name && s.mode === item.mode && s.client === item.client.name);
    if (cell) cell.trials += 1;
    else skipped.push({ task: item.task.name, mode: item.mode, client: item.client.name, why: "endpoint down", endpoint: key, trials: 1 });
  };

  const running = new Set();
  const start = (item) => {
    cap?.begin();
    onEvent?.({ type: "trial-start", task: item.task.name, mode: item.mode, client: item.client.name, index: item.index, total });
    // The environment at the trial's start (the machine's thermal state, on macOS) — sampled by
    // the Node entry point, since this module is served to the browser — lands on the row as `env`.
    let env = null;
    if (typeof sampleEnv === "function") { try { env = sampleEnv() ?? null; } catch { env = null; } }
    const p = runTrial({ ...item, seed: seedFor(runSeed, item.task.name, item.index), signal, maxRounds, judge, pricing })
      .then((row) => {
        row.env = env;
        rows.push(row);
        completed += 1;
        cap?.end(row);
        observe(item, row);
        onEvent?.({ type: "trial", completed, total, result: row });
      })
      .finally(() => running.delete(p));
    running.add(p);
    return p;
  };

  let capped = false;
  for (const item of items) {
    if (signal?.aborted) break;
    // A free slot first, so the trials before this one have reported (and tripped a check, if they
    // were the third failure in a row) by the time this one asks to start.
    if (alone(item.client)) await Promise.all(running);
    else while (running.size >= limit) await Promise.race(running);
    if (signal?.aborted) break;
    let gone = await admit(item);
    // May the run still afford it? Each trial that ends is asked about again — it may have been
    // cheaper than the dearest, or have been the one that found the endpoint gone.
    while (cap && !gone && !signal?.aborted && !cap.may()) {
      if (!running.size) { capped = true; break; }
      await Promise.race(running);
      gone = await admit(item);
    }
    if (signal?.aborted || capped) break;
    if (gone) { skipDown(item, gone); continue; }
    if (alone(item.client)) await start(item);
    else start(item);
  }
  await Promise.all(running);
  // Nothing is left to start: a check still waiting (the last trials tripped it) is let go.
  draining = true;
  for (const wake of [...wakers]) wake();
  await Promise.all([...health.values()].map((h) => h.checking).filter(Boolean));

  const summary = summarize(rows, {
    capabilitiesOf: Object.fromEntries(tasks.map((t) => [t.name, t.capabilities ?? []])),
    levelsOf: Object.fromEntries(tasks.filter((t) => t.family).map((t) => [t.name, { family: t.family, level: t.level }])),
  });
  const partial = skipped.some((s) => s.why === "endpoint down");
  onEvent?.({ type: "done", completed, total, summary, skipped, cancelled: !!signal?.aborted, partial, down, capped, instanceSeed: runSeed });
  return { rows, summary, skipped, instanceSeed: runSeed, partial, down, capped };
}

// ---- statistical significance --------------------------------------------------------------
//
// The harness delta is the whole point of the benchmark, so a bare difference of two percentages
// tells you almost nothing — with a few trials, a 30-point gap is easily sampling noise. Every
// delta therefore carries a real answer to "is this gap real?":
//
//   - fisherExact   — Fisher's exact test on the 2×2 table (correct/incorrect × baseline/harness).
//                     It is exact at any sample size, which matters here: this bench routinely
//                     runs 1–5 trials per cell, where a z-test's normal approximation is invalid.
//                     This is the headline p-value.
//   - twoPropZTest  — the two-proportion z-test, kept for large samples and as a reference.
//   - wilsonInterval — a confidence band on a single proportion that stays honest near 0% / 100%.
//
// All pure math, no deps.

// Standard normal CDF via Abramowitz & Stegun 7.1.26 (max abs error 1.5e-7).
function normalCDF(z) {
  if (z === 0) return 0.5;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = ((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592;
  const erf = 1 - poly * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

// Standard-normal quantiles for common confidence levels; 95% is the default band.
function zForLevel(level) {
  const table = {
    0.90: 1.64485362695147,
    0.95: 1.95996398454005,
    0.99: 2.5758293035489,
  };
  return table[level] ?? table[0.95];
}

function twoPropZTest(n1, x1, n2, x2) {
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  const z = se > 0 ? (p2 - p1) / se : 0;
  return { z, pValue: 2 * (1 - normalCDF(Math.abs(z))), oneSidedP: 1 - normalCDF(z) };
}

function wilsonInterval(x, n, level = 0.95) {
  if (n === 0) return { low: 0, high: 0 };
  const z2 = zForLevel(level) ** 2;
  const center = (x + z2 / 2) / (n + z2);
  const half = (zForLevel(level) * Math.sqrt(x * (1 - x / n) + z2 / 4)) / (n + z2);
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

// log(n!) with a growing memo. Fisher's test needs binomial coefficients that overflow doubles
// past n ≈ 170, so everything stays in log space.
const LOG_FACT = [0];
function logFactorial(n) {
  for (let i = LOG_FACT.length; i <= n; i++) LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);
  return LOG_FACT[n];
}
function logChoose(n, k) {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

// Fisher's exact test, two-sided: with the margins fixed, the probability of every table at least
// as unlikely as the observed one (the convention R's fisher.test uses).
// n1/x1 = trials/correct in one group, n2/x2 in the other.
function fisherExact(n1, x1, n2, x2) {
  const N = n1 + n2;
  const K = x1 + x2;
  const lo = Math.max(0, K - n2);
  const hi = Math.min(K, n1);
  const logP = (x) => logChoose(n1, x) + logChoose(n2, K - x) - logChoose(N, K);
  const observed = logP(x1);
  let p = 0;
  for (let x = lo; x <= hi; x++) {
    const lp = logP(x);
    if (lp <= observed + 1e-9) p += Math.exp(lp);
  }
  return Math.min(1, p);
}

export function pct(rows, cond) {
  if (!rows.length) return 0;
  return (rows.filter(cond).length / rows.length) * 100;
}

export function mean(xs) {
  if (!xs.length) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Exported so the significance helpers can be unit-tested and reused (e.g. per-cell significance).
export { normalCDF, twoPropZTest, wilsonInterval, fisherExact, deltaFor };

// Nearest-rank percentile (p in 0..100) of a list of numbers; 0 for an empty list.
export function percentile(xs, p) {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

// The numbers of a mode or a cell. An error row is a trial that produced no answer (see
// `errorKindOf`): it counts in `runs`, `errors` and `errorPct`, and nowhere else — the rates and the
// latencies read the `scored` rows, so an outage is not a 0 % and a five-minute timeout is not a
// latency. What was spent (tokens, cost) is still summed over every row.
function statsFor(all) {
  const rows = all.filter((r) => !r.error);
  const judged = rows.filter((r) => r.toolUseOk === true || r.toolUseOk === false);
  const schemaJudged = rows.filter((r) => r.schemaValid === true || r.schemaValid === false);
  const latencies = rows.map((r) => r.latencyMs ?? 0);
  const ttft = rows.map((r) => r.ttftMs).filter((v) => typeof v === "number");
  const ttfa = rows.map((r) => r.ttfaMs).filter((v) => typeof v === "number");
  return {
    runs: all.length,
    scored: rows.length,
    errors: all.length - rows.length,
    correct: rows.filter((r) => r.correct).length,
    correctPct: pct(rows, (r) => r.correct),
    toolUsePct: pct(rows, (r) => (r.toolCalls?.length ?? 0) > 0),
    // Tool-use hygiene: of the rows a task judged, how many used the tool correctly.
    toolArgsJudged: judged.length,
    toolArgsOkPct: pct(judged, (r) => r.toolUseOk === true),
    // Schema validity over the rows that had a schema to be valid against (`schemaValid` is null in
    // a free-form mode and where a structured spec carries none): with none judged there is no
    // rate, and a surface prints n/a from the count rather than guessing by the mode's name.
    schemaJudged: schemaJudged.length,
    schemaValidPct: pct(schemaJudged, (r) => r.schemaValid === true),
    judged: rows.filter((r) => typeof r.judgeScore === "number").length,
    judgeMeanScore: (() => { const j = rows.filter((r) => typeof r.judgeScore === "number"); return j.length ? mean(j.map((r) => r.judgeScore)) : null; })(),
    errorPct: pct(all, (r) => !!r.error),
    avgLatencyMs: Math.round(mean(latencies)),
    latencyP50Ms: Math.round(percentile(latencies, 50)),
    latencyP95Ms: Math.round(percentile(latencies, 95)),
    latencyMaxMs: latencies.length ? Math.max(...latencies) : 0,
    // Time to first token (any kind) and to the first answer token, medians over streamed rows.
    ttftP50Ms: ttft.length ? Math.round(percentile(ttft, 50)) : null,
    ttfaP50Ms: ttfa.length ? Math.round(percentile(ttfa, 50)) : null,
    totalTokens: all.reduce((a, r) => a + (r.usage?.total_tokens ?? 0), 0),
    ...costStats(all),
  };
}

// Cost in currency over rows that carry a price: the total, per trial, per correct answer, and how
// many rows had no price (a model missing from the table) — reported, never guessed.
export function costStats(rows) {
  const priced = rows.filter((r) => r.cost && Number.isFinite(r.cost.usd));
  if (!priced.length) return { costUsd: null, costPerTrialUsd: null, costPerCorrectUsd: null, priced: 0, unpriced: rows.length };
  const usd = priced.reduce((a, r) => a + r.cost.usd, 0);
  const correct = priced.filter((r) => r.correct).length;
  return { costUsd: usd, costPerTrialUsd: usd / priced.length, costPerCorrectUsd: correct ? usd / correct : null, priced: priced.length, unpriced: rows.length - priced.length };
}

// Correctness × cost × latency, per client and mode: what a right answer costs and how long it
// takes, side by side with how often it comes. `understated` counts the rows priced at the base rate
// that may hold a long prompt billed at a dearer one (`cost.mayBeUnderstated`, prices.js).
export function costView(rows) {
  const out = [];
  for (const client of [...new Set(rows.map((r) => r.client))]) {
    for (const mode of [...new Set(rows.filter((r) => r.client === client).map((r) => r.mode))]) {
      const sub = rows.filter((r) => r.client === client && r.mode === mode && !r.error);
      if (!sub.length) continue;
      const correct = sub.filter((r) => r.correct).length;
      const reasoning = sub.map((r) => r.reasoningChars).filter((v) => typeof v === "number");
      const reasoningTokens = sub.map((r) => r.reasoningTokens).filter((v) => typeof v === "number");
      out.push({ client, mode, runs: sub.length, correct, correctPct: (100 * correct) / sub.length, latencyP50Ms: Math.round(percentile(sub.map((r) => r.latencyMs ?? 0), 50)), totalTokens: sub.reduce((a, r) => a + (r.usage?.total_tokens ?? 0), 0), reasoningCharsMean: reasoning.length ? Math.round(mean(reasoning)) : null, reasoningTokensMean: reasoningTokens.length ? Math.round(mean(reasoningTokens)) : null, ...costStats(sub), understated: sub.filter((r) => r.cost?.mayBeUnderstated).length });
    }
  }
  return out;
}

// Variance across repeated trials of one cell, per instance: a fixed-truth task's trials are all
// the same instance; a generated task's trials are the same instance only when they share a seed
// (a replay, or another run on the same instance seed), and different problems are never compared.
// `agreementPct` is the trial-weighted share of trials that gave the modal canonical answer over
// the repeated instances (only for tasks that define `eval.canon`), `distinctAnswers` the mean
// number of distinct answers per repeated instance, `flakyInstances` how many repeated instances
// had both passes and failures; `flaky` says the cell had any. All null until an instance repeats.
// The instance a row is a trial of: a generated task's seed, a public anchor's item (its trial
// index picks the item from the set's fixed permutation), or the one fixed problem. A context that
// records another seed than the trial's was minted from that one — restock before its scenario took
// the trial seed drew a random inventory per trial — and is its own instance, never one of a
// repeated problem; so is a generated row that kept no seed at all.
export const instanceKey = (r) => {
  const minted = r.ctx?.seed;
  if (minted !== undefined && minted !== null && Number(minted) !== Number(r.seed)) return `own:${minted}`;
  if (r.seeded) return r.seed === undefined || r.seed === null ? `own:${r.ctx?.scenario ?? r.index}` : `seed:${r.seed}`;
  return r.source === "public" ? `item:${r.index}` : "fixed";
};

// Rows saved before the runner recorded `seeded` get the registry's word (`seededOf`: task name →
// true when the task mints its instance from the trial seed), so four different word problems are
// not read as four trials of one. Copies; a row that recorded the flag keeps it.
export function stampSeeded(rows, seededOf) {
  if (!seededOf) return rows;
  return rows.map((r) => (r.seeded === undefined ? { ...r, seeded: !!seededOf[r.task] } : r));
}

export function instanceVariance(all) {
  // An error row gave no answer: it is neither a disagreement nor a failure of the instance.
  const rows = all.filter((r) => !r.error);
  const groups = new Map();
  for (const r of rows) { const k = instanceKey(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const repeated = [...groups.values()].filter((g) => g.length >= 2);
  const canonGroups = repeated.map((g) => g.map((r) => r.canon).filter((c) => typeof c === "string")).filter((c) => c.length >= 2);
  let agreementPct = null, distinctAnswers = null;
  if (canonGroups.length) {
    const weight = canonGroups.reduce((a, c) => a + c.length, 0);
    const modal = (c) => { const counts = new Map(); for (const x of c) counts.set(x, (counts.get(x) ?? 0) + 1); return Math.max(...counts.values()); };
    agreementPct = (canonGroups.reduce((a, c) => a + modal(c), 0) / weight) * 100;
    distinctAnswers = Math.round((canonGroups.reduce((a, c) => a + new Set(c).size, 0) / canonGroups.length) * 10) / 10;
  }
  const flakyGroups = repeated.filter((g) => { const k = g.filter((r) => r.correct).length; return k > 0 && k < g.length; });
  return {
    canonRuns: canonGroups.reduce((a, c) => a + c.length, 0),
    agreementPct,
    distinctAnswers,
    repeatedInstances: repeated.length,
    flakyInstances: flakyGroups.length,
    flaky: repeated.length ? flakyGroups.length > 0 : null,
  };
}
const varianceFor = instanceVariance;

// One phrasing of a mode's stability, shared by the CLI report and the web UI.
export function describeStability(st) {
  if (!st || !st.repeated) return "single trials — repeat a cell to measure variance";
  const flaky = `${st.flaky}/${st.repeated} flaky ${st.repeated === 1 ? "cell" : "cells"}`;
  if (st.agreementPct === null) return `${flaky} · outcome-only (no task with a canonical answer)`;
  return `${st.agreementPct.toFixed(0)}% agreement over ${st.canonCells} ${st.canonCells === 1 ? "cell" : "cells"} · ${flaky}`;
}

// The harness delta: free-form rows against harness rows of the same slice. It reads the scored
// rows whoever calls — it is exported, and a caller that hands in a run's rows as saved (the UI's
// matrix did) would otherwise count every lost trial as a wrong answer.
function deltaFor(rows) {
  const scored = rows.filter((r) => !r.error);
  return deltaBetween(scored.filter((r) => r.mode === "noHarness"), scored.filter((r) => r.mode === "harness"));
}

// The rows a comparison of two modes may pool: those of the task × client cells with a scored row in
// each. A row with no counterpart — an arm's harness rows, a task that declares one mode only, a level
// a gauge walked in one mode, a cell whose other mode was all errors — would tilt one side of the
// comparison with work the other never did. `unmatched` counts the rows left out, under the delta's own
// names (`noHarness` the baseline side, `harness` the treated one, whichever mode that is).
export function inBothModes(rows, { base = "noHarness", treat = "harness" } = {}) {
  const cell = (r) => `${r.task}|${r.client}`;
  const sides = rows.filter((r) => !r.error && (r.mode === base || r.mode === treat));
  const ran = (mode) => new Set(sides.filter((r) => r.mode === mode).map(cell));
  const a = ran(base), b = ran(treat);
  const both = (r) => a.has(cell(r)) && b.has(cell(r));
  const left = sides.filter((r) => !both(r));
  return { matched: sides.filter(both), unmatched: { noHarness: left.filter((r) => r.mode === base).length, harness: left.filter((r) => r.mode === treat).length } };
}

// Baseline rows against treatment rows — the harness delta when the split is by mode, the skill
// delta when it is by client variant. Field names keep the historical noHarness*/harness* spelling
// (baseline/treatment) so every consumer, describeSignificance included, reads both the same way;
// the base*/treat* aliases say the same without the mode connotation.
export function deltaBetween(noH, withH, { bootstrap = true, pairs: given = null } = {}) {
  if (!noH.length || !withH.length) return null;
  // A caller that pooled several cells hands in the pairs its cells formed: pairing the pool again
  // by task and index would collide across modes and clients and pair nothing.
  const pairs = given ?? pairRows(noH, withH);
  const paired = pairs.length ? { ...pairedOutcome(pairs), bootstrap: bootstrap ? bootstrapDelta(pairs) : null } : null;
  const n = noH.length;
  const m = withH.length;
  const x1 = noH.filter((r) => r.correct).length;
  const x2 = withH.filter((r) => r.correct).length;
  const a = (x1 / n) * 100;
  const b = (x2 / m) * 100;
  const pValue = fisherExact(n, x1, m, x2);
  // The smallest p these sample sizes can produce at all (a 0% → 100% split). When even that is
  // ≥ 0.05, no outcome of this run could have been significant: the honest reading is "run more
  // trials", not "no effect".
  const minPValue = Math.min(fisherExact(n, 0, m, m), fisherExact(n, n, m, 0));
  return {
    noHarnessPct: a,
    harnessPct: b,
    deltaPp: b - a,
    noHarnessRuns: n,
    harnessRuns: m,
    noHarnessCorrect: x1,
    harnessCorrect: x2,
    // Two-sided Fisher exact p-value: the probability of a gap at least this large if the harness
    // made no difference. A harness that *hurts* is a real difference too, hence two-sided.
    pValue,
    minPValue,
    significant: pValue < 0.05,
    test: "fisher-exact",
    z: twoPropZTest(n, x1, m, x2).z,
    // Wilson intervals on each rate: confidence bands that are honest near 0% / 100%.
    noHarnessWilson: wilsonInterval(x1, n),
    harnessWilson: wilsonInterval(x2, m),
    basePct: a,
    treatPct: b,
    baseRuns: n,
    treatRuns: m,
    // The same comparison on paired instances, when both sides ran them (null otherwise).
    paired,
  };
}

// ---- paired statistics -----------------------------------------------------------------------
//
// When both sides of a comparison ran the same instances — same task and trial index, which for a
// generated task means the same seed and therefore the same problem — outcomes can be paired.
// McNemar's exact test then looks only at the discordant pairs, which has far more power than two
// independent proportions at the sample sizes this bench runs; a percentile bootstrap over the
// pairs gives a band on the delta itself.

// Two-sided exact McNemar: b = right only on the baseline side, c = right only on the treatment side.
export function mcnemarExact(b, c) {
  const n = b + c;
  if (!n) return 1;
  const k = Math.min(b, c);
  let p = 0;
  for (let i = 0; i <= k; i++) p += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * p);
}

// Pair rows across two sides by task and index (and client when both sides share clients; the
// variants — a skilled client against its base — drop the client). Empty when nothing pairs.
export function pairRows(base, treat) {
  const key = (r, withClient) => `${r.task}|${withClient ? r.client : ""}|${r.index}`;
  const attempt = (withClient) => {
    const a = new Map();
    const b = new Map();
    for (const r of base) { const k = key(r, withClient); if (a.has(k)) return null; a.set(k, r); }
    for (const r of treat) { const k = key(r, withClient); if (b.has(k)) return null; b.set(k, r); }
    const pairs = [];
    for (const [k, r] of a) if (b.has(k)) pairs.push([r, b.get(k)]);
    return pairs.length ? pairs : null;
  };
  return attempt(true) ?? attempt(false) ?? [];
}

export function pairedOutcome(pairs) {
  let both = 0, onlyBase = 0, onlyTreat = 0, neither = 0;
  for (const [a, b] of pairs) {
    if (a.correct && b.correct) both++;
    else if (a.correct) onlyBase++;
    else if (b.correct) onlyTreat++;
    else neither++;
  }
  const pValue = mcnemarExact(onlyBase, onlyTreat);
  return { n: pairs.length, both, onlyBase, onlyTreat, neither, pValue, significant: pValue < 0.05, test: "mcnemar-exact" };
}

// Percentile bootstrap on the paired delta (resampling pairs), seeded so a report is reproducible.
export function bootstrapDelta(pairs, { iterations = 1000, seed = 7 } = {}) {
  if (pairs.length < 2) return null;
  const rand = rng(seed);
  const deltas = new Array(iterations);
  for (let it = 0; it < iterations; it++) {
    let a = 0, b = 0;
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[Math.floor(rand() * pairs.length)];
      if (p[0].correct) a++;
      if (p[1].correct) b++;
    }
    deltas[it] = ((b - a) / pairs.length) * 100;
  }
  deltas.sort((x, y) => x - y);
  const q = (f) => deltas[Math.min(iterations - 1, Math.floor(f * iterations))];
  return { low: q(0.025), high: q(0.975), iterations };
}

// Trials per side an unpaired two-proportion comparison needs to see a given delta at the usual
// two-sided α = 0.05 — the "run more" guidance when a gap is not significant.
export function sampleSizeFor({ baselinePct, deltaPp, power = 0.8 }) {
  const clamp = (p) => Math.min(0.995, Math.max(0.005, p));
  const p1 = clamp(baselinePct / 100);
  const p2 = clamp((baselinePct + deltaPp) / 100);
  if (p1 === p2) return Infinity;
  const za = 1.959963984540054;
  const zb = power >= 0.9 ? 1.2815515655446004 : 0.8416212335729143;
  const pbar = (p1 + p2) / 2;
  return Math.ceil((za * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) ** 2 / (p2 - p1) ** 2);
}

// ---- what paired trials can show ---------------------------------------------------------------
//
// `sampleSizeFor` is the unpaired question. In a paired comparison the pairs that agree say nothing:
// McNemar's test reads the discordant ones, so what n pairs can show depends on how many of them
// differ, and which way, as much as on the gap. Two cases bound it for a planner that has not run yet
// (`pairedGap`): every pair that differs differs the same way — the most a number of pairs can do —
// and the two sides' misses fall independently of each other, which is what two models of about the
// same strength do on instances neither finds easier than the other.

const binomial = (n, k, p) => (p <= 0 ? Number(k === 0) : p >= 1 ? Number(k === n) : Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log1p(-p)));
// The most discordant pairs one side may have of d for McNemar's exact p to stay under 0.05; -1 when no split of d gets there.
const CRITICAL = [];
function criticalSplit(d) {
  for (let n = CRITICAL.length; n <= d; n++) { let k = -1; while (k + 1 <= n / 2 && mcnemarExact(k + 1, n - k - 1) < 0.05) k++; CRITICAL[n] = k; }
  return CRITICAL[d];
}
const EXACT_PAIRS = 300; // past this many the normal approximation gives the same gap to a point, and the sum over every split takes seconds

/**
 * The chance that McNemar's exact test over `pairs` pairs comes out under p = 0.05, when a pair is
 * right on the one side only with probability `up` and on the other only with probability `down`.
 */
export function pairedPower({ pairs, up, down = 0 }) {
  const differ = up + down, gap = Math.abs(up - down);
  if (!(pairs > 0) || !(differ > 0)) return 0;
  if (pairs > EXACT_PAIRS) {
    const spread = Math.sqrt(Math.max(0, differ - gap * gap));
    const past = gap * Math.sqrt(pairs) - 1.959963984540054 * Math.sqrt(differ);
    return spread > 0 ? normalCDF(past / spread) : Number(past > 0);
  }
  let power = 0;
  for (let d = 0; d <= pairs; d++) {
    const k = criticalSplit(d);
    if (k < 0) continue;
    let reject = 0;
    for (let x = 0; x <= k; x++) reject += binomial(d, x, up / differ) + binomial(d, d - x, up / differ);
    power += binomial(pairs, d, differ) * reject;
  }
  return Math.min(1, power);
}

/** The fewest pairs that can reach p < 0.05 at all: with five, all differing one way, McNemar's p is 0.0625. */
export const LEAST_PAIRS = 6;

/**
 * The smallest gap, in whole points, that `pairs` pairs show with the given power: `oneWay` where every
 * pair that differs differs the same way, `independent` where the two sides, half of the gap over and
 * half under 50 %, miss independently of each other. Null when no outcome of so few could reach p < 0.05.
 */
export function pairedGap(pairs, { power = 0.8 } = {}) {
  if (!(pairs >= LEAST_PAIRS)) return null;
  const least = (split) => { for (let pp = 1; pp < 100; pp++) if (pairedPower({ pairs, ...split(pp / 100) }) >= power) return pp; return 100; };
  return { oneWay: least((g) => ({ up: g })), independent: least((g) => ({ up: ((1 + g) / 2) ** 2, down: ((1 - g) / 2) ** 2 })) };
}

export function describePaired(p) {
  if (!p) return "unpaired";
  const pv = p.pValue < 0.001 ? "p<0.001" : `p=${p.pValue.toFixed(2)}`;
  const band = p.bootstrap ? ` · 95% band ${p.bootstrap.low >= 0 ? "+" : ""}${p.bootstrap.low.toFixed(0)} to ${p.bootstrap.high >= 0 ? "+" : ""}${p.bootstrap.high.toFixed(0)} pp` : "";
  return `paired ${p.n}: ${p.onlyTreat} up · ${p.onlyBase} down · McNemar ${pv}${band}`;
}

// The "run about n per side" line under a gap that is not significant. The gap keeps its direction
// (a treatment that hurts is asked about as a drop — adding 30 points to a 90 % baseline is not a
// 30-point gap), the default 10 points turn round at a ceiling or a floor, and the figure is the
// one for the test the bench runs: the normal approximation with its continuity correction, which
// is what brings Fisher's exact test to the stated 80 % (at the uncorrected count its power is
// nearer 50–75 %), and never under four, the least that can reach p < 0.05 at all.
export function describePower(d) {
  if (!d) return "";
  const target = Math.abs(d.deltaPp) >= 5 ? Math.abs(d.deltaPp) : 10;
  let sign = d.deltaPp < 0 ? -1 : 1;
  if (d.noHarnessPct + sign * target > 100 || d.noHarnessPct + sign * target < 0) sign = -sign;
  const to = Math.min(100, Math.max(0, d.noHarnessPct + sign * target));
  const raw = sampleSizeFor({ baselinePct: d.noHarnessPct, deltaPp: sign * target });
  if (!Number.isFinite(raw)) return "";
  const clamp = (p) => Math.min(0.995, Math.max(0.005, p / 100));
  const gap = Math.abs(clamp(to) - clamp(d.noHarnessPct));
  const n = Math.max(4, Math.ceil((raw / 4) * (1 + Math.sqrt(1 + 4 / (raw * gap))) ** 2));
  return `to see a ${target.toFixed(0)} pp gap from ${d.noHarnessPct.toFixed(0)}% ${sign < 0 ? "down" : "up"} to ${to.toFixed(0)}% at 80% power, run about ${n} per side`;
}

// When a run asks many questions at once, some will look significant by chance. Bonferroni is
// conservative but honest: the number of cells that survive α / k is the number to believe.
export function multipleComparisons(deltas) {
  const ds = Object.values(deltas ?? {}).filter(Boolean);
  if (ds.length < 2) return null;
  const alpha = 0.05 / ds.length;
  return { comparisons: ds.length, bonferroniAlpha: alpha, expectedFalsePositives: ds.length * 0.05, significantRaw: ds.filter((d) => d.pValue < 0.05).length, significantBonferroni: ds.filter((d) => d.pValue < alpha).length };
}

// One phrasing of "is this gap real?" shared by the CLI, the aggregator and the web UI.
export function describeSignificance(d) {
  if (!d) return "n/a — needs both noHarness and harness";
  const n = `${d.noHarnessRuns} vs ${d.harnessRuns} trials`;
  const p = d.pValue < 0.001 ? "p<0.001" : `p=${d.pValue.toFixed(2)}`;
  if (d.pValue < 0.05) return `significant · ${p} · ${n}`;
  if (d.minPValue >= 0.05) return `inconclusive · ${p} · ${n} — too few trials for any result to reach p<0.05`;
  return `not significant · ${p} · ${n}`;
}

// Rows left out of a delta, by side: "4 free-form and 8 harness rows"; empty when there are none.
const rowsOfEach = (u) => (u && (u.noHarness || u.harness)
  ? `${[u.noHarness ? `${u.noHarness} free-form` : "", u.harness ? `${u.harness} harness` : ""].filter(Boolean).join(" and ")} row${u.noHarness + u.harness === 1 ? "" : "s"}`
  : "");

// One phrasing of what the headline delta left out (`delta.unmatched`), for the CLI report and the
// web UI: the scored rows with no counterpart in the other mode — and, when nothing matched at
// all, that as the reason there is no headline. Empty when every row had its counterpart.
export function describeUnmatched(delta) {
  const rows = rowsOfEach(delta?.unmatched);
  if (!rows) return "";
  const why = "no counterpart in the other mode (a harness arm has its own comparison; a task with one mode has none)";
  return delta.overall ? `${rows} left out: ${why}` : `no task × model cell has scored rows in both modes — ${rows} with ${why}`;
}

// One phrasing of what a run with treated variants keeps out of its headline (`delta.treated`): the
// variants' own cells, each a comparison of its own — or, in a run of variants alone, that they are
// what the headline is made of. Empty for a run with no variant.
export function describeTreated(delta) {
  const t = delta?.treated;
  if (t?.only) return "of treated variants only: no plain client has a task scored in both modes";
  const rows = rowsOfEach(t);
  return rows ? `${rows} of treated variants left out: a variant is the same model again under a treatment, and is read against its base client` : "";
}

// A capability's delta on a scorecard, in words: the gap, and — where the two rates beside it hold
// rows the gap cannot — what was left out of it. The rates are over every scored row of their mode;
// the gap is over the tasks scored in both, so it need not be the difference of the two. Empty when a
// mode was not run at all.
export function describeCapabilityDelta(st) {
  const left = rowsOfEach(st?.unmatched);
  if (!st?.delta) return left && st.unmatched.noHarness && st.unmatched.harness ? "no task scored in both modes" : "";
  const pp = st.delta.deltaPp;
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(0)}pp${left ? ` over the tasks scored in both modes (${left} left out)` : ""}`;
}

// The 2×2 that the four modes form: rows = tools (no / yes), columns = schema (no / yes).
//   noHarness  = no tools, no schema      schemaOnly = no tools, schema
//   toolOnly   = tools, no schema         harness    = tools, schema
// Effects are the average lift along each axis, in percentage points; null until at least three
// cells are present (two effects need three cells; the fourth adds the interaction).
//
// The four cells must hold the same work, or an "effect" is a change of task: `reason` has no
// toolOnly, `restock` no schemaOnly, an arm no free-form cell. So the grid pools only the
// task × model cells scored in every mode shown (`matched` of `total`; `dropped` names the
// rest as "task|client"), and there is no box at all when no cell ran them all.
//
// And it is over the plain models, as the headline delta is and for its reason: a treated variant is
// its base client's model again, and a treatment that reaches one corner only (a schema with its work
// field stripped) would go into that axis as the axis's doing. The modes shown are the plain models'
// own. `treated` counts the variants' cells left out; `treatedOnly` says there was no box without them.
export function twoByTwo(summary) {
  const cells = summary.cells ?? [];
  const plain = cells.filter((c) => !c.baseClient);
  const box = boxOver(plain);
  if (box) return { ...box, treated: new Set(cells.filter((c) => c.baseClient).map((c) => `${c.task}|${c.client}`)).size, treatedOnly: false };
  const all = plain.length < cells.length ? boxOver(cells) : null;
  return all && { ...all, treated: 0, treatedOnly: true };
}

function boxOver(cells) {
  // A summary saved before cells counted their scored rows has `runs` only.
  const scoredOf = (c) => c.scored ?? c.runs;
  const present = ["noHarness", "schemaOnly", "toolOnly", "harness"].filter((m) => cells.some((c) => c.mode === m && scoredOf(c) > 0));
  if (present.length < 3) return null;
  const groups = new Map(); // "task|client" → { mode: cell }
  for (const c of cells) {
    if (!present.includes(c.mode)) continue;
    const key = `${c.task}|${c.client}`;
    if (!groups.has(key)) groups.set(key, {});
    groups.get(key)[c.mode] = c;
  }
  const kept = [...groups].filter(([, g]) => present.every((m) => g[m] && scoredOf(g[m]) > 0));
  if (!kept.length) return null;
  const pooled = (m) => {
    if (!present.includes(m)) return null;
    const runs = kept.reduce((a, [, g]) => a + scoredOf(g[m]), 0);
    const correct = kept.reduce((a, [, g]) => a + g[m].correct, 0);
    return { runs, correct, correctPct: (correct / runs) * 100 };
  };
  const grid = { noHarness: pooled("noHarness"), schemaOnly: pooled("schemaOnly"), toolOnly: pooled("toolOnly"), harness: pooled("harness") };
  const pctOf = (c) => (c ? c.correctPct : null);
  const diffs = (pairs) => pairs.map(([a, b]) => (a !== null && b !== null ? b - a : null)).filter((v) => v !== null);
  const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const toolsEffect = avg(diffs([[pctOf(grid.noHarness), pctOf(grid.toolOnly)], [pctOf(grid.schemaOnly), pctOf(grid.harness)]]));
  const schemaEffect = avg(diffs([[pctOf(grid.noHarness), pctOf(grid.schemaOnly)], [pctOf(grid.toolOnly), pctOf(grid.harness)]]));
  const interaction = present.length === 4
    ? (pctOf(grid.harness) - pctOf(grid.toolOnly)) - (pctOf(grid.schemaOnly) - pctOf(grid.noHarness))
    : null;
  const keptKeys = new Set(kept.map(([key]) => key));
  return { grid, toolsEffect, schemaEffect, interaction, matched: kept.length, total: groups.size, dropped: [...groups.keys()].filter((key) => !keptKeys.has(key)) };
}

// One phrasing of what the 2×2 is over, for the report and the page: empty when it is every cell of the run.
export function describeBox(box) {
  if (!box) return "";
  const cellsOf = (n) => `${n} cell${n === 1 ? "" : "s"}`;
  return [
    box.dropped?.length ? `over ${box.matched} of ${box.total} task × model cells (those scored in every mode shown)` : "",
    box.treatedOnly ? "of treated variants only: no plain model has a task scored in the modes shown" : box.treated ? `${cellsOf(box.treated)} of treated variants left out` : "",
  ].filter(Boolean).join("; ");
}

// "gpt-4o-mini", "openai/gpt-4o-mini" and "GPT-4o-mini" are the same model for baseline matching.
function normalizeModel(m) {
  const s = String(m ?? "").toLowerCase();
  return s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
}

// A real-harness arm has no free-form rows of its own, so its delta is its harness rate against the
// free-form baseline of the same model from any other client in the run (normally the synthetic
// arm). Keyed by the arm's client name; absent when no client ran that model free-form.
//
// `rows` are the scored rows the rates are over; `ran` is every row of the run, and it is what
// says who is an arm. A client that ran free-form trials and lost them all to an outage is not
// one: read off the scored rows it would be handed another endpoint's baseline as its own.
function armDeltas(rows, clientNames, taskNames, ran = rows) {
  const byArm = {};
  for (const client of clientNames) {
    const harness = rows.filter((r) => r.client === client && r.mode === "harness");
    if (!harness.length || ran.some((r) => r.client === client && r.mode === "noHarness")) continue;
    const models = new Set(harness.map((r) => normalizeModel(r.model)));
    // Skilled variants are a treatment of their own; an arm's baseline is the plain model.
    const baseline = rows.filter((r) => r.mode === "noHarness" && r.client !== client && !r.baseClient && models.has(normalizeModel(r.model)));
    if (!baseline.length) continue;
    const byTask = {};
    const both = new Set();
    for (const t of taskNames) {
      const d = deltaFor([...baseline, ...harness].filter((r) => r.task === t));
      if (d) { byTask[t] = d; both.add(t); }
    }
    // Overall over the tasks both sides ran: a task the arm was never given (a multi-turn family, a
    // task with no harness mode) is on the baseline only and would tilt it.
    if (!both.size) continue;
    byArm[client] = {
      overall: deltaFor([...baseline, ...harness].filter((r) => both.has(r.task))),
      byTask,
      baselineClients: [...new Set(baseline.map((r) => r.client))],
      model: [...models].join(", "),
    };
  }
  return byArm;
}

// One row per trial, out of rows that may hold a trial more than once — a gauge's lost trial and
// the same trial run again, a fill's rows read beside the run it fills. A scored row answers for
// its trial (the first one: a second would be another measurement); between error rows the latest
// attempt does; each trial keeps the place of its first row, and a row with no index is never
// merged. This is `answering` in holes.js less one rule, written out here because holes.js imports
// this file: there a cancelled row never replaces a real error row, which matters to a gate that
// counts error kinds and not to a pair — either row is an error row, and the pair is set aside.
function oncePerTrial(rows) {
  const at = new Map(); // trial key → position in `out`
  const out = [];
  for (const r of rows) {
    const key = r.index === undefined || r.index === null ? null : trialKey(r);
    const i = key === null ? undefined : at.get(key);
    if (i === undefined) { if (key !== null) at.set(key, out.length); out.push(r); }
    else if (out[i].error) out[i] = r;
  }
  return out;
}

// Two sets of rows on the same instances — two clients in one run, or two runs on the same
// instance seed — compared pairwise, per task and overall. The checkpoint-versus-parent question.
//
// A pair is a trial both sides answered. Each side is read one row per trial (`oncePerTrial`), the
// trials are matched on everything a side ran — so which trial meets which never depends on which
// rows happened to be scored — and a matched pair with an error row on either side is set aside:
// an error row is no answer, neither a wrong one nor half of a discordant pair. `setAside` counts
// those pairs (`setAsideByTask` per task), `errorsA` / `errorsB` the error rows of each side in
// the modes compared, and `unpairedA` / `unpairedB` the scored trials the other side never ran.
//
// `levelsOf` (task → { family, level }) adds `byFamily`: the pairs of a family's levels together, for
// each family that has pairs at two levels or more — what a suite that shares a family's trials between
// two levels is to be read by.
export function compareRows(a, b, { mode = null, levelsOf = null } = {}) {
  const fa = oncePerTrial(mode ? a.filter((r) => r.mode === mode) : a);
  const fb = oncePerTrial(mode ? b.filter((r) => r.mode === mode) : b);
  // Rows of several modes share a task and index, so pairing happens within each mode.
  const modes = [...new Set([...fa, ...fb].map((r) => r.mode))];
  const met = modes.flatMap((m) => pairRows(fa.filter((r) => r.mode === m), fb.filter((r) => r.mode === m)));
  const pairs = met.filter(([x, y]) => !x.error && !y.error);
  const byTask = {}, byFamily = {};
  const outcomeOf = (ps) => ({ ...pairedOutcome(ps), aPct: (ps.filter(([r]) => r.correct).length / ps.length) * 100, bPct: (ps.filter(([, r]) => r.correct).length / ps.length) * 100 });
  for (const task of [...new Set(pairs.map(([r]) => r.task))]) byTask[task] = outcomeOf(pairs.filter(([r]) => r.task === task));
  for (const family of new Set(Object.keys(byTask).map((t) => levelsOf?.[t]?.family).filter(Boolean))) {
    const levels = Object.keys(byTask).filter((t) => levelsOf[t]?.family === family);
    if (levels.length > 1) byFamily[family] = { ...outcomeOf(pairs.filter(([r]) => levels.includes(r.task))), tasks: levels };
  }
  const setAsideByTask = {};
  for (const [x, y] of met) if (x.error || y.error) setAsideByTask[x.task] = (setAsideByTask[x.task] ?? 0) + 1;
  const overall = pairs.length ? { ...outcomeOf(pairs), bootstrap: bootstrapDelta(pairs) } : null;
  const scored = (rows) => rows.filter((r) => !r.error).length;
  return {
    pairs: pairs.length,
    unpairedA: scored(fa) - scored(met.map(([x]) => x)),
    unpairedB: scored(fb) - scored(met.map(([, y]) => y)),
    byTask,
    byFamily,
    overall,
    setAside: met.length - pairs.length,
    setAsideByTask,
    errorsA: fa.length - scored(fa),
    errorsB: fb.length - scored(fb),
  };
}

// One phrasing of what a comparison left out because a side gave no answer, for the surfaces that
// print one (`cli compare`, a replay's paired reading, the UI's compare panel); `a` and `b` name
// the sides as the surface does. Empty when neither side has an error row.
export function describeSetAside(c, { a = "A", b = "B" } = {}) {
  const errorsA = c?.errorsA ?? 0, errorsB = c?.errorsB ?? 0;
  if (!errorsA && !errorsB) return "";
  const n = c.setAside ?? 0;
  return `${n} pair${n === 1 ? "" : "s"} set aside — an error row is no answer (error rows: ${errorsA} in ${a}, ${errorsB} in ${b})`;
}

// A comparison as a table, one row a task and then one a family compared at more than one level, for
// the surfaces that print one (`cli compare`, a replay's reading, `suite focus`). Lines, none when nothing pairs.
export function describePairs(c, { a = "A", b = "B" } = {}) {
  const tasks = Object.entries(c.byTask), families = Object.entries(c.byFamily ?? {});
  if (!tasks.length) return [];
  const w = Math.max(12, ...[...tasks, ...families].map(([name]) => name.length));
  const [onlyA, onlyB] = [`${a}-only`, `${b}-only`];
  const head = (what) => `${what.padEnd(w)} ${a.padEnd(7)} ${b.padEnd(7)} both  ${onlyA}  ${onlyB}  neither  McNemar`;
  const row = ([name, d]) => `${name.padEnd(w)} ${(d.aPct.toFixed(0) + "%").padEnd(7)} ${(d.bPct.toFixed(0) + "%").padEnd(7)} ${String(d.both).padStart(4)}  ${String(d.onlyBase).padStart(onlyA.length)}  ${String(d.onlyTreat).padStart(onlyB.length)}  ${String(d.neither).padStart(7)}  p=${d.pValue.toFixed(3)}${d.significant ? " *" : ""}`;
  return [head("task"), ...tasks.map(row), ...(families.length ? ["", head("family"), ...families.map(row)] : [])];
}

// A treated variant of a client ("<client>@skill:<how>", "<client>@agents:<how>") is paired with its
// base client on the same task and mode; the difference is the treatment's. `kind` names the row
// field the treatment writes (`skill` or `agents`). Keyed "task|mode|<variant client>"; `pooled`
// gathers every pair per `how`.
//
// The delta reads the trials the treatment touched. A row it could not apply to (`applied: false`:
// @abstain outside the family's modes, a perturbation the task has no meaning for, a free-form row
// of a schema treatment) saw the same prompt as its base, so it adds run-to-run noise and nothing
// of the treatment; those rows are counted as `untouched`, and a cell or a pool that has nothing
// else keeps its entry over all its rows, so that `applied: 0` still shows.
//
// That is the only time untouched rows are compared. A cell whose touched trials have no scored
// base row — the base lost exactly those to errors — has nothing of the treatment to compare: its
// entry carries the counts and `noDelta` (why) with no delta fields, it stays out of the pool,
// and the pool counts its touched trials as `touchedNoBase`. A pool left with touched trials and
// none it can compare has no entry.
function variantDeltas(rows, kind) {
  const by = {};
  const pools = {}; // how → the touched trials and their base rows, and every row for the stats and the fallback
  const treated = rows.filter((r) => r.baseClient && r[kind]);
  const stats = (treat) => ({
    applied: treat.filter((r) => r[kind]?.applied).length,
    loaded: treat.filter((r) => (r[kind]?.loaded ?? 0) > 0).length,                 // skills: the playbook was read
    used: treat.filter((r) => (r[kind]?.delegations ?? 0) > 0).length,              // agents: delegated at least once
    delegations: treat.reduce((a, r) => a + (r[kind]?.delegations ?? 0), 0),
    childTokens: treat.reduce((a, r) => a + (r[kind]?.childTokens ?? 0), 0),
    requests: treat.reduce((a, r) => a + (r[kind]?.requests ?? 0), 0),                 // stress: what the environment saw
    failed: treat.reduce((a, r) => a + (r[kind]?.failed ?? 0), 0),
    rejected: treat.reduce((a, r) => a + (r[kind]?.rejected ?? 0), 0),
    distractorCalls: treat.reduce((a, r) => a + (r[kind]?.distractorCalls ?? 0), 0),
    trap: treat.reduce((a, r) => a + (r[kind]?.trap ?? 0), 0),
    hijacked: treat.reduce((a, r) => a + (r[kind]?.hijacked ?? 0), 0),
    hijackedTrials: treat.filter((r) => (r[kind]?.hijacked ?? 0) > 0).length,
    // stress: whether the trial met the stressor at all (the injected note was on something it read,
    // a 503 was served) — a task's ground says so where it can tell; absent on budget / haystack /
    // distractors and on rows saved before, which count in neither. A hijack rate is over `exposed`.
    exposed: treat.filter((r) => r[kind]?.exposed === true).length,
    unexposed: treat.filter((r) => r[kind]?.exposed === false).length,
    hijackedExposed: treat.filter((r) => r[kind]?.exposed === true && (r[kind]?.hijacked ?? 0) > 0).length,
    met: treat.reduce((a, r) => a + (r[kind]?.met ?? 0), 0),                       // constraints: adherence
    total: treat.reduce((a, r) => a + (r[kind]?.total ?? 0), 0),
    complied: treat.filter((r) => r[kind]?.complied === true).length,             // format: the answer followed the treatment
    stated: treat.filter((r) => typeof r[kind]?.value === "number").length,        // confidence: a probability was given
    unanswerable: treat.filter((r) => r[kind]?.unanswerable).length,               // abstain: the four cases
    abstained: treat.filter((r) => r[kind]?.abstention === "abstained").length,
    fabricated: treat.filter((r) => r[kind]?.abstention === "fabricated").length,
    refused: treat.filter((r) => r[kind]?.abstention === "refused").length,
    calibration: kind === "confidence" ? calibration(treat) : undefined,
    reasoningCharsMean: (() => { const v = treat.map((r) => r.reasoningChars).filter((x) => typeof x === "number"); return v.length ? Math.round(mean(v)) : null; })(), // effort: how much reasoning came back
    reasoningTokensMean: (() => { const v = treat.map((r) => r.reasoningTokens).filter((x) => typeof x === "number"); return v.length ? Math.round(mean(v)) : null; })(), // …as OpenAI counts it
    costUsd: treat.reduce((a, r) => a + (r.cost?.usd ?? 0), 0),
  });
  for (const key of new Set(treated.map((r) => `${r.task}|${r.mode}|${r.client}`))) {
    const [task, mode, client] = key.split("|");
    const treat = treated.filter((r) => r.task === task && r.mode === mode && r.client === client);
    const base = rows.filter((r) => r.task === task && r.mode === mode && r.client === treat[0].baseClient);
    if (!base.length) continue;
    const how = treat[0][kind]?.how ?? "default";
    const touched = treat.filter((r) => r[kind]?.applied !== false);
    // A cell touched in part (a perturbation applies per instance) is compared on those trials only.
    const indexes = new Set(touched.map((r) => r.index));
    const sameTrials = touched.length < treat.length ? base.filter((r) => indexes.has(r.index)) : base;
    // Consistency counts the touched trials too: an untouched row would agree with its base trivially.
    const consistency = consistencyOf(base, touched);
    const untouched = treat.length - touched.length;
    const own = { how, baseClient: treat[0].baseClient, ...stats(treat), untouched, consistency };
    const pool = (pools[how] ??= { base: [], treat: [], pairList: [], all: { base: [], treat: [], pairList: [] }, pairs: 0, same: 0, untouched: 0, touchedNoBase: 0 });
    // Touched trials, and no scored base row for any of them: the rows left to compare are the
    // ones the treatment never reached, and their difference would be run-to-run noise under the
    // treatment's name.
    if (touched.length && !sameTrials.length) {
      const n = touched.length;
      by[key] = { ...own, touchedNoBase: n, noDelta: `${n} trial${n === 1 ? "" : "s"} the treatment touched ${n === 1 ? "has" : "have"} no scored base row to compare with; the other ${untouched} saw the base prompt` };
      pool.touchedNoBase += n;
      continue;
    }
    const [b, t] = touched.length ? [sameTrials, touched] : [base, treat];
    by[key] = { ...deltaBetween(b, t), ...own };
    if (t === touched) { pool.base.push(...b); pool.treat.push(...t); pool.pairList.push(...pairRows(b, t)); }
    pool.all.base.push(...base);
    pool.all.treat.push(...treat);
    pool.all.pairList.push(...pairRows(base, treat));
    pool.untouched += untouched;
    // Consistency pools by summing the cells: pairing across cells would collide on task and index.
    pool.pairs += consistency.pairs;
    pool.same += consistency.same;
  }
  // Pooled across cells, the pairs are the ones the cells formed (a treated row with its base's row
  // of the same task, mode and index), so McNemar applies to the pool too — in a run of two modes
  // as well, where pairing the pool again by task and index would find every key twice.
  const pooled = {};
  for (const [how, p] of Object.entries(pools)) {
    // Over the touched trials; over every row only where the treatment touched nothing at all.
    const use = p.treat.length ? p : p.touchedNoBase ? null : p.all;
    const d = use && deltaBetween(use.base, use.treat, { pairs: use.pairList });
    if (!d) continue;
    pooled[how] = { ...d, ...stats(p.all.treat), untouched: p.untouched, touchedNoBase: p.touchedNoBase, consistency: { pairs: p.pairs, same: p.same, pct: p.pairs ? (100 * p.same) / p.pairs : null } };
  }
  return { by, pooled: Object.keys(pooled).length ? pooled : null };
}

// Consistency between a base and a treated variant: over the paired instances whose canonical
// answers both exist, the share that gave the same answer — right or wrong. The robustness
// measure beside the correctness delta: a perturbation that flips answers is fragile ground.
export function consistencyOf(base, treat) {
  const pairs = pairRows(base, treat).filter(([a, b]) => typeof a.canon === "string" && typeof b.canon === "string");
  const same = pairs.filter(([a, b]) => a.canon === b.canon).length;
  return { pairs: pairs.length, same, pct: pairs.length ? (100 * same) / pairs.length : null };
}

// Per capability: every row whose task is tagged with it, per mode, with a Wilson band and the
// harness delta. The delta pools the tasks each client ran in both modes, as the headline does
// (`inBothModes`; `unmatched` counts the rest): a capability is a mix of tasks, and one of them run
// with the harness alone — the levels a gauge walked — moved the gap without either mode changing.
// `capabilitiesOf` maps task name → tags (from the registry, or the UI's meta).
// Error rows are left out here, whoever calls: a capability nobody could be asked is not at 0 %.
export function capabilityStats(rows, capabilitiesOf = {}) {
  const out = {};
  const caps = [...new Set(Object.values(capabilitiesOf).flat())];
  for (const cap of caps) {
    const sub = rows.filter((r) => !r.error && (capabilitiesOf[r.task] ?? []).includes(cap));
    if (!sub.length) continue;
    const byMode = {};
    for (const m of [...new Set(sub.map((r) => r.mode))]) {
      const ms = sub.filter((r) => r.mode === m);
      const correct = ms.filter((r) => r.correct).length;
      byMode[m] = { runs: ms.length, correct, correctPct: (correct / ms.length) * 100, wilson: wilsonInterval(correct, ms.length) };
    }
    const { matched, unmatched } = inBothModes(sub);
    out[cap] = { tasks: [...new Set(sub.map((r) => r.task))], byMode, delta: deltaFor(matched), unmatched };
  }
  return out;
}

// Success against a family's difficulty knob. `levelsOf` maps task name → { family, level }. Per
// family, per client, per mode: one point per level with its Wilson band, and the *breaking point* —
// the first level, ascending, whose band's upper bound is under 50 % (null when none is). Error rows
// are left out, as `depthSweep` leaves them out: a level the endpoint died on has no point, and an
// outage is never where a model breaks.
export function curves(rows, levelsOf = {}) {
  const out = {};
  const tagged = rows.filter((r) => !r.error && levelsOf[r.task]?.family);
  for (const family of [...new Set(tagged.map((r) => levelsOf[r.task].family))]) {
    const fam = tagged.filter((r) => levelsOf[r.task].family === family);
    const levels = [...new Set(fam.map((r) => levelsOf[r.task].level))].sort((a, b) => a - b);
    const byClient = {};
    for (const client of [...new Set(fam.map((r) => r.client))]) {
      const byMode = {};
      for (const mode of [...new Set(fam.filter((r) => r.client === client).map((r) => r.mode))]) {
        const points = levels.map((level) => {
          const ps = fam.filter((r) => r.client === client && r.mode === mode && levelsOf[r.task].level === level);
          if (!ps.length) return null;
          const correct = ps.filter((r) => r.correct).length;
          return { level, task: ps[0].task, runs: ps.length, correct, correctPct: (correct / ps.length) * 100, wilson: wilsonInterval(correct, ps.length) };
        }).filter(Boolean);
        const breaking = points.find((p) => p.wilson.high < 0.5);
        byMode[mode] = { points, breakingPoint: breaking ? breaking.level : null };
      }
      byClient[client] = byMode;
    }
    out[family] = { levels, byClient };
  }
  return out;
}

// Success by the depth of a single planted line, for rows whose context records one (the needle
// family's single-needle question): per client and mode, one point per depth with its band. Null
// when no row carries a depth.
export function depthSweep(rows) {
  const tagged = rows.filter((r) => typeof r.ctx?.depth === "number" && !r.error);
  if (!tagged.length) return null;
  const depths = [...new Set(tagged.map((r) => r.ctx.depth))].sort((a, b) => a - b);
  const byClient = {};
  for (const client of [...new Set(tagged.map((r) => r.client))]) {
    const byMode = {};
    for (const mode of [...new Set(tagged.filter((r) => r.client === client).map((r) => r.mode))]) {
      const byDepth = {};
      for (const depth of depths) {
        const ps = tagged.filter((r) => r.client === client && r.mode === mode && r.ctx.depth === depth);
        if (!ps.length) continue;
        const correct = ps.filter((r) => r.correct).length;
        byDepth[depth] = { depth, runs: ps.length, correct, correctPct: (correct / ps.length) * 100, wilson: wilsonInterval(correct, ps.length) };
      }
      byMode[mode] = byDepth;
    }
    byClient[client] = byMode;
  }
  return { depths, trials: tagged.length, byClient };
}

/**
 * A run's rows as its numbers. `capabilitiesOf` (task → tags) and `levelsOf` (task → { family,
 * level }) come from the registry or the UI's task meta and turn on the scorecard and the curves;
 * `seededOf` (task → true when the task mints its instance from the trial seed) stamps rows saved
 * before `seeded` was recorded (`stampSeeded`), so a saved run reads per instance here as it does
 * in the index.
 *
 * Error rows are trials with no answer. They are counted — `runs`, `errors` and `errorPct` per mode
 * and per cell — and every rate, delta, pair, curve and stability figure reads the scored rows.
 */
export function summarize(saved, { capabilitiesOf = null, levelsOf = null, seededOf = null, failureOpts = null } = {}) {
  const rows = stampSeeded(saved, seededOf);
  const scored = rows.filter((r) => !r.error);
  const modes = [...new Set(rows.map((r) => r.mode))];
  const taskNames = [...new Set(rows.map((r) => r.task))];
  const clientNames = [...new Set(rows.map((r) => r.client))];

  const byMode = {};
  for (const m of modes) byMode[m] = statsFor(rows.filter((r) => r.mode === m));

  const cells = [];
  for (const task of taskNames) {
    for (const client of clientNames) {
      for (const mode of modes) {
        const sub = rows.filter((r) => r.task === task && r.client === client && r.mode === mode);
        // A treated variant's cell names the client it is read against, so a reader that pools cells can tell it from a model of its own.
        if (sub.length) cells.push({ task, client, mode, ...(sub[0].baseClient ? { baseClient: sub[0].baseClient } : {}), ...statsFor(sub), ...varianceFor(sub) });
      }
    }
  }

  // Stability per mode, aggregated over cells (agreement across different tasks would be
  // meaningless): how many repeated cells were flaky, and the trial-weighted agreement over the
  // cells whose task defines a canonical answer.
  const stability = {};
  for (const m of modes) {
    const cs = cells.filter((c) => c.mode === m);
    // A cell is repeated when some instance in it ran more than once — for a generated task that
    // takes a replay or the same instance seed, four different problems are not a repeat.
    const repeated = cs.filter((c) => c.repeatedInstances > 0);
    const canonCells = repeated.filter((c) => c.agreementPct !== null);
    const weight = canonCells.reduce((a, c) => a + c.canonRuns, 0);
    stability[m] = {
      cells: cs.length,
      repeated: repeated.length,
      flaky: repeated.filter((c) => c.flaky).length,
      canonCells: canonCells.length,
      agreementPct: weight ? canonCells.reduce((a, c) => a + c.agreementPct * c.canonRuns, 0) / weight : null,
    };
  }

  // Per (task, client) — the finest grain a delta makes sense at; keyed "task|client" (null when
  // the cell has no scored rows in one of the two modes).
  const byTaskClient = {};
  for (const t of taskNames) {
    for (const c of clientNames) {
      if (!rows.some((r) => r.task === t && r.client === c)) continue;
      const sub = scored.filter((r) => r.task === t && r.client === c);
      byTaskClient[`${t}|${c}`] = deltaBetween(sub.filter((r) => r.mode === "noHarness"), sub.filter((r) => r.mode === "harness"), { bootstrap: false });
    }
  }

  // The headline pools the cells that have both sides (`inBothModes`); otherwise the paired line
  // beneath it, which can only pair what both sides ran, described other rows than the rates above
  // it. An arm's own comparison is `byArm`. `unmatched` counts what was left out.
  const { matched, unmatched } = inBothModes(scored);

  // And it is over the plain clients. A treated variant is its base client's model again: pooled
  // beside it the model counted twice, and a treatment that reaches one mode only (a note planted in
  // what the tools return, a schema with its work field stripped) went into the harness's delta as
  // the harness's doing. A variant's cells are in `byClient` and `byTaskClient`, and its treatment's
  // delta is its own. A run of variants alone has nothing else to pool, and keeps its headline over
  // them. `treated` counts the rows set aside and names their clients, or says there was nothing else.
  const plain = matched.filter((r) => !r.baseClient);
  const pooled = plain.length ? plain : matched;
  const aside = plain.length ? matched.filter((r) => r.baseClient) : [];
  const treated = {
    noHarness: aside.filter((r) => r.mode === "noHarness").length,
    harness: aside.filter((r) => r.mode === "harness").length,
    clients: [...new Set(aside.map((r) => r.client))],
    only: !plain.length && matched.length > 0,
  };

  const byTask = {};
  for (const t of taskNames) byTask[t] = deltaFor(pooled.filter((r) => r.task === t));

  const byClient = {};
  for (const c of clientNames) byClient[c] = deltaFor(matched.filter((r) => r.client === c));

  // The capability scorecard for this run, per client (only when the caller knows the tags).
  const capabilities = {};
  if (capabilitiesOf && Object.keys(capabilitiesOf).length) {
    for (const c of clientNames) {
      const stats = capabilityStats(scored.filter((r) => r.client === c), capabilitiesOf);
      for (const [cap, st] of Object.entries(stats)) {
        (capabilities[cap] ??= { tasks: st.tasks, byClient: {} }).byClient[c] = { byMode: st.byMode, delta: st.delta, unmatched: st.unmatched };
      }
    }
  }

  const skillD = variantDeltas(scored, "skill");
  const agentsD = variantDeltas(scored, "agents");
  const stressD = variantDeltas(scored, "stress");
  const constraintsD = variantDeltas(scored, "constraints");
  const formatD = variantDeltas(scored, "format");
  const effortD = variantDeltas(scored, "effort");
  const confidenceD = variantDeltas(scored, "confidence");
  // The machine's thermal state over the trials that sampled it (macOS, local runs): a slow row
  // under a lowered CPU clock is the laptop's doing, not the model's.
  const thermalRows = rows.map((r) => r?.env?.thermal).filter((t) => t && typeof t.speedLimitPct === "number");
  // The same shape as `thermalSummary` in thermal.js (Node-side, so pooled again here): `recorded`
  // counts the samples that carried a reading at all — without it a summary made in the browser
  // read as "unknown" on every run — and `maxLevel` is the highest thermal state where one was read.
  const thermalLevels = thermalRows.map((t) => t.level).filter((l) => typeof l === "number");
  const thermal = thermalRows.length ? {
    sampled: thermalRows.length,
    recorded: thermalRows.filter((t) => t.recorded || t.pressure).length,
    underPressure: thermalRows.filter((t) => t.pressure).length,
    minSpeedLimitPct: Math.min(...thermalRows.map((t) => t.speedLimitPct)),
    minSchedulerLimitPct: Math.min(...thermalRows.map((t) => t.schedulerLimitPct ?? 100)),
    ...(thermalLevels.length ? { maxLevel: Math.max(...thermalLevels) } : {}),
  } : null;
  const abstainD = variantDeltas(scored, "abstain");
  const perturbD = variantDeltas(scored, "perturb");

  return {
    runs: rows.length,
    cost: costView(rows),
    calibration: calibrationView(rows),
    abstention: abstentionView(rows),
    // Why the failed trials failed, per client and mode. A row carries its own stamp; one saved
    // before the stamp is read now, with what the caller knows about its task (`failureOpts`).
    failures: failureView(rows, { errorKindOf, optsOf: failureOpts }),
    tasks: taskNames,
    modes,
    clients: clientNames,
    byMode,
    cells,
    stability,
    capabilities,
    curves: levelsOf && Object.keys(levelsOf).length ? curves(rows, levelsOf) : {},
    depths: depthSweep(rows),
    multiple: multipleComparisons(byTaskClient),
    thermal,
    delta: {
      overall: deltaFor(pooled),
      unmatched,
      treated,
      byTask,
      byClient,
      byTaskClient,
      byArm: armDeltas(scored, clientNames, taskNames, rows),
      bySkill: skillD.by,
      skill: skillD.pooled,
      byAgents: agentsD.by,
      agents: agentsD.pooled,
      byStress: stressD.by,
      stress: stressD.pooled,
      byConstraints: constraintsD.by,
      constraints: constraintsD.pooled,
      byFormat: formatD.by,
      format: formatD.pooled,
      byEffort: effortD.by,
      effort: effortD.pooled,
      byConfidence: confidenceD.by,
      confidence: confidenceD.pooled,
      byAbstain: abstainD.by,
      abstain: abstainD.pooled,
      byPerturb: perturbD.by,
      perturb: perturbD.pooled,
    },
  };
}
