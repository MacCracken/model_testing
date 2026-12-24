// harness/pi.js — Pi (pi.dev, the minimal coding agent) as the harness arm.
//
// `pi --mode json -p '<prompt>'` runs one non-interactive turn and prints JSONL events. Everything a
// trial needs is on the `message_end` events: an assistant message carries text and/or `toolCall`
// blocks plus `usage` (tokens and a cost computed from the rates Pi has for the model); a
// `toolResult` message carries the tool's output with `isError`. Tool outputs are present, so the
// webserver's replies can be recovered and every task scored (see harness/util.js).
//
// Pi's tools are limited to `bash` here; `-nc` keeps AGENTS.md / CLAUDE.md out of the prompt and
// `--no-session` leaves nothing behind. Pi reads its API key from its own auth store or `--api-key`;
// the arm passes the bench's key for the model's provider (`PROVIDER_API_KEY`), so the same key
// that drives the synthetic arm drives Pi. Model ids are `provider/model`, as Pi spells them.
//
// In JSON mode Pi exits 0 even when the run failed: a request that errors (a 429, a bad key) or is
// aborted ends the stream with an assistant message whose `stopReason` says so, an `errorMessage`
// and empty text. Its auto-retry leaves such messages mid-stream before a success, so only the
// LAST assistant message decides whether the run produced an answer: one that errored, or that
// still carries a tool call nobody answered, is a run that died — an error, never a wrong answer.

import { parseJSONLoose } from "../json.js";
import { goalPrompt, goalSkill, synthesizeToolResults, recentGreetings, splitCommand, runChild, eventTimings, skillBlock, nativeSkill, armTimeout, exitNote, ARM_TIMEOUT_MS } from "./util.js";
import { BASE } from "../tasks/util.js";

export function parsePiEvents(ndjson) {
  const toolCalls = [];
  const toolResults = [];
  let text = null;
  let model = null;
  let provider = null;
  let error = null;
  let sawUsage = false;
  let cost = 0;
  // The last assistant message as the stream left it, and how many of them were model responses.
  let last = null;
  let rounds = 0;
  // Details of the totals, kept apart from them and left off when Pi never reported one.
  let cached = null;
  let reasoning = null;
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  for (const line of String(ndjson).split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev;
    try { ev = JSON.parse(t); } catch { continue; }
    if (ev.type === "error") { error = ev.message ?? ev.error ?? "error"; continue; }
    if (ev.type !== "message_end") continue;
    const m = ev.message ?? {};
    if (m.role === "assistant") {
      model = m.model ?? model;
      provider = m.provider ?? provider;
      const failed = m.stopReason === "error" || m.stopReason === "aborted";
      const calls = (m.content ?? []).filter((b) => b.type === "toolCall");
      last = { stopReason: m.stopReason ?? null, errorMessage: m.errorMessage ?? null, failed, toolCalls: calls.length };
      // A failed request's message is Pi's placeholder or a stream cut short — nothing the model
      // finished saying, and no call Pi went on to run. The answer is the last response's own
      // text, so narration written beside an earlier tool call never stands in for it.
      if (!failed) {
        rounds += 1;
        text = (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
        for (const b of calls) toolCalls.push({ id: b.id ?? `pi_${toolCalls.length + 1}`, name: b.name ?? "?", arguments: b.arguments ?? {} });
      }
      if (m.usage) {
        sawUsage = true;
        // Pi reports `input` without the cached part and `output` with the reasoning part: the
        // prompt is the three input counts together, and reasoning is a detail of the output.
        usage.prompt_tokens += (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
        usage.completion_tokens += m.usage.output ?? 0;
        if (typeof m.usage.cacheRead === "number") cached = (cached ?? 0) + m.usage.cacheRead;
        if (typeof m.usage.reasoning === "number") reasoning = (reasoning ?? 0) + m.usage.reasoning;
        cost += m.usage.cost?.total ?? 0;
      }
    } else if (m.role === "toolResult") {
      const content = (m.content ?? []).map((b) => b.text ?? "").join("\n");
      toolResults.push({ id: m.toolCallId ?? `pi_${toolResults.length + 1}`, name: m.toolName ?? "?", ok: !m.isError, content });
    }
  }
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  if (cached !== null) usage.prompt_tokens_details = { cached_tokens: cached };
  if (reasoning !== null) usage.completion_tokens_details = { reasoning_tokens: reasoning };
  return { text, model, provider, usage: sawUsage ? usage : null, costUsd: cost || null, toolCalls, toolResults, error, last, rounds };
}

// Why a parsed run has no answer to score, or null when it has one. The exit code counts too: in
// JSON mode Pi exits 0 on its own failures, so anything else is a crash or a kill.
export function piFailure(p, { code = 0, killedBy = null, stderr = "" } = {}) {
  if (p.last?.failed) return p.last.errorMessage || `request ${p.last.stopReason}`;
  if (code !== 0) return [exitNote({ code, killedBy, stderr }), p.error].filter(Boolean).join("; ");
  if (p.last?.toolCalls) return "the run ended on a tool call, before the model answered";
  if (p.text === null) return p.error ?? "no assistant message";
  return null;
}

export class PiClient {
  constructor({ name = "pi", model = "openai/gpt-5.4-mini", command = process.env.PI_CMD ?? "pi", tools = "bash", apiKey = null, timeoutMs = ARM_TIMEOUT_MS } = {}) {
    this.name = name;
    this.provider = "pi";
    this.model = model;
    this.command = command;
    this.tools = tools;
    this.apiKey = apiKey;
    this.timeoutMs = armTimeout(timeoutMs);
    this.structuredOnly = true;
  }

  async chat() {
    throw new Error("the pi arm only runs structured modes; use a synthetic client for the free-form baseline");
  }

  async runWithTools(prompt, _tools, system, { signal, task, mode, ctx = null, skill = null, constraints = null, confidence = null, abstain = null, schema = null, timeoutMs = this.timeoutMs } = {}) {
    const slash = this.model.indexOf("/");
    const providerName = slash === -1 ? null : this.model.slice(0, slash);
    const modelId = slash === -1 ? this.model : this.model.slice(slash + 1);
    // A native skill goes in through Pi's own system-prompt flag instead of the goal text.
    const native = nativeSkill(skill);
    const argv = [
      ...splitCommand(this.command), "--mode", "json", "-p", "--no-session", "-nc",
      ...(providerName ? ["--provider", providerName] : []), "--model", modelId,
      "--tools", this.tools,
      ...(this.apiKey ? ["--api-key", this.apiKey] : []),
      ...(native ? ["--append-system-prompt", skillBlock(native)] : []),
      goalPrompt(task, mode, prompt, ctx, goalSkill(skill, { native }), constraints, confidence, { abstain, schema }),
    ];
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) delete env[k];
    const t0 = performance.now();
    const startedAt = new Date().toISOString();
    const { stdout, stderr, code, killedBy, lines } = await runChild(argv, { signal, timeoutMs, env, label: "pi" });
    const timing = eventTimings(lines,
      (l) => /"type":"message_update"/.test(l) || (/"type":"message_end"/.test(l) && /"role":"assistant"/.test(l)),
      (l) => /"type":"message_end"/.test(l) && /"role":"assistant"/.test(l) && /"type":"text"/.test(l));
    const endedAt = new Date().toISOString();
    const p = parsePiEvents(stdout);
    const failure = piFailure(p, { code, killedBy, stderr });
    if (failure) throw new Error(`pi: ${failure}`);
    if (p.model) this.model = providerName ? `${providerName}/${p.model}` : p.model;
    const served = await recentGreetings(BASE, startedAt, endedAt);
    const toolResults = [...p.toolResults, ...synthesizeToolResults(task, mode, p.toolResults.map((r) => r.content), served)];
    return {
      ttftMs: timing.ttftMs,
      ttfaMs: timing.ttfaMs,
      skillApplied: native ? "native" : null,
      text: p.text,
      structured: parseJSONLoose(p.text),
      toolCalls: p.toolCalls,
      toolResults,
      // One per assistant message Pi recorded: its model responses.
      rounds: p.rounds,
      finishReason: p.last?.stopReason === "length" ? "length" : "stop",
      usage: p.usage,
      elapsedMs: Math.round(performance.now() - t0),
      transcript: { format: "pi/json", text: stdout },
      harness: { kind: "pi", model: p.model && p.provider ? `${p.provider}/${p.model}` : p.model, provider: p.provider, costUsd: p.costUsd, system },
    };
  }
}
