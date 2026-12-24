// harness/thoth.js — a real agent harness as the harness arm: Thoth, driven one-shot.
//
// Thoth (the operator's own terminal coding agent) runs a task non-interactively with
// `thoth --events '<task>'`, streaming NDJSON: turn_start → tool_call / tool_result … → response
// (or error) → turn_end. This client turns one such run into the same result shape the synthetic
// `Client.runWithTools` returns, so `runTrial` scores it unchanged. Differences from the synthetic
// harness, all deliberate:
//   - Thoth brings its own tools (its shell, daimon's MCP tools); the task's function tools are not
//     sent. The prompt is the task's `goal` — the plain statement of the job plus the endpoint docs —
//     with the same schema instruction the synthetic harness gets.
//   - `tool_result` events carry a name, ok flag and byte count, not the content, so `toolResults`
//     here have empty content. Tasks whose ground truth is read from tool results (`lookup`, `chain`)
//     are scored from what the webserver says it served during the trial (`recentGreetings`).
//   - stdin MUST be closed: in one-shot mode Thoth appends piped stdin to the task and blocks until
//     EOF, which over ssh means forever.
//   - The events carry no marker per model request, so the arm reports no round count
//     (`rounds: null`), and a stream with no `response` event is a run that died, not an answer.
//
// Where Thoth runs is configured, not assumed: THOTH_CMD is the command prefix (default `thoth`),
// e.g. `ssh -n arch cd ~/Repos/thoth && thoth` when it lives on another host. Over ssh the remote
// shell reads the argument list again, so the task is quoted for it; the arm knows a remote prefix
// by its command word (`ssh` or `autossh`, by any path, also behind `env NAME=value …`), and
// THOTH_REMOTE=1 or 0 says so outright for a wrapper it cannot recognise. The model is whatever
// Thoth's config routes to; the `model` reported in the events is recorded on every row.

import { parseJSONLoose } from "../json.js";
import { goalPrompt, synthesizeToolResults, recentGreetings, splitCommand, runChild, eventTimings, isRemoteCommand, shellQuote, armTimeout, exitNote, ARM_TIMEOUT_MS } from "./util.js";
import { BASE } from "../tasks/util.js";

export function parseEvents(ndjson) {
  const toolCalls = [];
  const toolResults = [];
  let text = null;
  let error = null;
  let model = null;
  let tokens = null;
  let turnEnd = null;
  for (const line of String(ndjson).split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev;
    try { ev = JSON.parse(t); } catch { continue; }
    switch (ev.event) {
      case "turn_start": model = ev.model ?? model; break;
      case "tool_call": {
        let args = ev.args ?? {};
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { raw: args }; } }
        toolCalls.push({ id: `thoth_${toolCalls.length + 1}`, name: ev.name ?? "?", arguments: args });
        break;
      }
      case "tool_result": {
        const call = toolCalls[toolResults.length];
        toolResults.push({ id: call?.id ?? `thoth_${toolResults.length + 1}`, name: ev.name ?? call?.name ?? "?", ok: ev.ok !== false, bytes: ev.bytes ?? null, content: "" });
        break;
      }
      case "response": text = ev.text ?? ""; break;
      case "error": error = ev.message ?? "error"; break;
      case "turn_end": turnEnd = ev; if (typeof ev.tokens === "number") tokens = ev.tokens; break;
      default: break;
    }
  }
  return { text, error, model, tokens, turnEnd, toolCalls, toolResults };
}

// THOTH_REMOTE as the operator wrote it: true, false, or null to read it off the command.
const remoteFlag = (v) => (/^(1|true|yes|on)$/i.test(String(v ?? "").trim()) ? true : /^(0|false|no|off)$/i.test(String(v ?? "").trim()) ? false : null);

export class ThothClient {
  constructor({ name = "thoth", model = "thoth", command = process.env.THOTH_CMD ?? "thoth", timeoutMs = ARM_TIMEOUT_MS, remote = remoteFlag(process.env.THOTH_REMOTE) } = {}) {
    this.name = name;
    this.provider = "thoth";
    this.model = model;
    this.command = command;
    this.timeoutMs = armTimeout(timeoutMs);
    // Whether the command hands the task to a remote shell: stated, or null to tell from the command.
    this.remote = typeof remote === "boolean" ? remote : null;
    this.structuredOnly = true;
  }

  // Free-form mode has no meaning for a harness arm — Thoth always brings its tools — so a task's
  // noHarness rows come from the synthetic client for the same model, never from here.
  async chat() {
    throw new Error("the thoth arm only runs structured modes; use a synthetic client for the free-form baseline");
  }

  async runWithTools(prompt, _tools, system, { signal, task, mode, ctx = null, skill = null, constraints = null, confidence = null, abstain = null, schema = null, timeoutMs = this.timeoutMs } = {}) {
    const taskText = goalPrompt(task, mode, prompt, ctx, skill, constraints, confidence, { abstain, schema });

    const prefix = splitCommand(this.command);
    // Over ssh the remote shell re-parses the argument list, so the task text is single-quoted for
    // it; unquoted there, Thoth would get the goal's first word as its task and the shell the rest.
    const remote = this.remote ?? isRemoteCommand(prefix);
    const argv = [...prefix, "--events", remote ? shellQuote(taskText) : taskText];
    const t0 = performance.now();
    const startedAt = new Date().toISOString();
    const { stdout, stderr, code, killedBy, lines } = await runChild(argv, { signal, timeoutMs, label: "thoth" });
    const timing = eventTimings(lines,
      (l) => /"event":"(tool_call|response)"/.test(l),
      (l) => /"event":"response"/.test(l));
    const endedAt = new Date().toISOString();
    const parsed = parseEvents(stdout);
    if (parsed.error) throw new Error(`thoth: ${parsed.error}`);
    if (code !== 0 && !parsed.text) throw new Error(`thoth ${exitNote({ code, killedBy, stderr })}`);
    // No response event means the turn never answered (it failed, or the stream was cut): an
    // error, where an empty answer would be scored as the model's miss.
    if (parsed.text === null) throw new Error(`thoth: ${parsed.turnEnd?.ok === false ? "the turn failed with no response" : "no response event in the stream"}`);
    const text = parsed.text;
    if (parsed.model) this.model = parsed.model;
    // Thoth's events carry no tool-result contents, so what the server served is the only truth.
    const served = await recentGreetings(BASE, startedAt, endedAt);
    return {
      ttftMs: timing.ttftMs,
      ttfaMs: timing.ttfaMs,
      text,
      structured: parseJSONLoose(text),
      toolCalls: parsed.toolCalls,
      toolResults: [...parsed.toolResults, ...synthesizeToolResults(task, mode, [], served)],
      rounds: null,
      finishReason: parsed.turnEnd?.ok === false ? "error" : "stop",
      usage: parsed.tokens === null ? null : { total_tokens: parsed.tokens },
      elapsedMs: Math.round(performance.now() - t0),
      transcript: { format: "thoth/events", text: stdout },
      harness: { kind: "thoth", model: parsed.model, system },
    };
  }
}

