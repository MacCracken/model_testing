import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePiEvents, piFailure, PiClient } from "../src/harness/pi.js";
import { parseCodexEvents, CodexClient } from "../src/harness/codex.js";
import { runTrial } from "../src/runner.js";
import { getTask } from "../src/tasks/registry.js";

const ID = "6587ee8e-6a23-4a37-b342-c5a9799d9964";
// Trimmed from a real `pi --mode json -p` run on 2026-09-04 (openai/gpt-4o-mini, bash tool).
const PI = [
  { type: "session", version: 3, id: "s" },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text: "goal" }] } },
  { type: "message_update", usage: {}, assistantMessageEvent: { type: "toolcall_delta", delta: "{" } },
  { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "call_1|fc_1", name: "bash", arguments: { command: "curl -s 'http://localhost:3000/api/hello?name=alice'" } }], provider: "openai", model: "gpt-4o-mini", usage: { input: 593, output: 32, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 625, cost: { total: 0.0001 } } } },
  { type: "message_end", message: { role: "toolResult", toolCallId: "call_1|fc_1", toolName: "bash", content: [{ type: "text", text: `{"message":"Hello, alice!","id":"${ID}"}` }], isError: false } },
  { type: "turn_end", message: { role: "assistant", content: [] } },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "```json\n{\"message\":\"Hello, alice!\",\"id\":\"" + ID + "\"}\n```" }], provider: "openai", model: "gpt-4o-mini", usage: { input: 664, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 704, cost: { total: 0.0002 } } } },
  { type: "agent_end", messages: [] },
].map((e) => JSON.stringify(e)).join("\n");

test("parsePiEvents folds message_end events into calls, results, the final text, usage and cost", () => {
  const p = parsePiEvents(PI);
  assert.equal(p.model, "gpt-4o-mini");
  assert.equal(p.provider, "openai");
  assert.deepEqual(p.toolCalls, [{ id: "call_1|fc_1", name: "bash", arguments: { command: "curl -s 'http://localhost:3000/api/hello?name=alice'" } }]);
  assert.equal(p.toolResults.length, 1);
  assert.equal(p.toolResults[0].ok, true);
  assert.match(p.toolResults[0].content, /Hello, alice!/);
  assert.match(p.text, /alice/);
  assert.deepEqual(p.usage, { prompt_tokens: 1257, completion_tokens: 72, total_tokens: 1329, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } });
  assert.ok(Math.abs(p.costUsd - 0.0003) < 1e-9);
  // Two assistant messages are two model responses; the answer is the last one's text.
  assert.equal(p.rounds, 2);
  assert.equal(piFailure(p), null);
});

// Pi's own accounting (pi-ai's Usage): `input` leaves the cached part out and `output` already
// holds the reasoning part, so cache reads join the prompt and reasoning is only a detail.
test("parsePiEvents counts cache reads in the prompt and reasoning as a detail of the output, never twice", () => {
  const p = parsePiEvents(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: { input: 100, output: 50, cacheRead: 400, cacheWrite: 20, reasoning: 30, totalTokens: 570 } } }));
  assert.deepEqual(p.usage, { prompt_tokens: 520, completion_tokens: 50, total_tokens: 570, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 30 } });
  // A provider with no reasoning breakdown leaves the detail off — not reported is not zero.
  const bare = parsePiEvents(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: { input: 7, output: 3 } } }));
  assert.deepEqual(bare.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});

test("a pi arm trial runs through a stub binary with the provider split out of the model id", async () => {
  const stub = join(mkdtempSync(join(tmpdir(), "pi-stub-")), "pi.js");
  writeFileSync(stub, `const a = process.argv.slice(2); const need = [["--mode","json"],["--provider","openai"],["--model","gpt-4o-mini"],["--api-key","k"],["--tools","bash"]]; for (const [f,v] of need) { const i = a.indexOf(f); if (i === -1 || a[i+1] !== v) { process.stderr.write("bad " + f + " " + a.join(" ")); process.exit(3); } } if (!a.at(-1).includes("A webserver runs at")) { process.stderr.write("no goal"); process.exit(4); } process.stdout.write(${JSON.stringify(PI)});`);
  const client = new PiClient({ name: "pi:openai/gpt-4o-mini", model: "openai/gpt-4o-mini", command: `${process.execPath} ${stub}`, apiKey: "k" });
  const row = await runTrial({ task: getTask("lookup"), mode: "harness", client });
  assert.equal(row.error, null, row.error ?? "");
  assert.equal(row.harness, "pi");
  assert.equal(row.model, "openai/gpt-4o-mini");
  assert.deepEqual(row.ground[0], { name: "alice", ids: [ID] });
  assert.equal(row.usage.total_tokens, 1329);
});

// The shapes a run that died leaves behind. Narration beside a tool call, the tool's result, and
// then either nothing more (the process was killed) or the message Pi's agent loop writes when a
// request fails (pi-agent-core's handleRunFailure: empty text, stopReason "error", errorMessage) —
// after which Pi, in JSON mode, still exits 0.
const piMsg = (message) => JSON.stringify({ type: "message_end", message });
const PI_NARRATION = piMsg({ role: "assistant", content: [{ type: "text", text: "Let me check the health endpoint first." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "curl -s localhost:3000/health" } }], provider: "anthropic", model: "claude-haiku-4-5", stopReason: "toolUse", usage: { input: 600, output: 30, cacheRead: 0, cacheWrite: 0 } });
const PI_RESULT = piMsg({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: '{"status":"ok","uptimeSec":40}' }], isError: false });
const PI_FAILED = piMsg({ role: "assistant", content: [{ type: "text", text: "" }], provider: "anthropic", model: "claude-haiku-4-5", stopReason: "error", errorMessage: "429 rate limited", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const PI_ANSWER = piMsg({ role: "assistant", content: [{ type: "text", text: '{"status":"ok","uptimeSec":40}' }], provider: "anthropic", model: "claude-haiku-4-5", stopReason: "stop", usage: { input: 700, output: 20, cacheRead: 0, cacheWrite: 0 } });

// A stand-in binary that prints a stream, writes to stderr and exits with a code.
function stubBinary(prefix, stdout, { code = 0, stderr = "" } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), `${prefix}-stub-`)), `${prefix}.js`);
  writeFileSync(file, `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`);
  return `${process.execPath} ${file}`;
}
// health with a fixed truth, so a trial needs no webserver.
const HEALTH = { ...getTask("health"), eval: { ...getTask("health").eval, ground: async () => ({ status: "ok", uptimeSec: 40 }) } };

test("parsePiEvents reads the run's outcome off the last assistant message, and takes no answer from a failed one", () => {
  const died = parsePiEvents([PI_NARRATION, PI_RESULT].join("\n"));
  assert.equal(died.last.toolCalls, 1);
  assert.match(piFailure(died), /ended on a tool call/);
  assert.match(piFailure(died, { code: 137 }), /^exited 137/);
  assert.match(piFailure(died, { code: null, killedBy: "SIGKILL", stderr: "" }), /^killed by SIGKILL/);
  const failed = parsePiEvents([PI_NARRATION, PI_RESULT, PI_FAILED].join("\n"));
  assert.equal(failed.last.failed, true);
  assert.equal(piFailure(failed), "429 rate limited");
  // A request that failed on the very first call leaves only the placeholder: no text at all.
  const first = parsePiEvents(PI_FAILED);
  assert.equal(first.text, null);
  assert.equal(first.rounds, 0);
  assert.equal(piFailure(first), "429 rate limited");
  assert.equal(piFailure(parsePiEvents(piMsg({ role: "assistant", content: [], stopReason: "aborted" }))), "request aborted");
  // Pi retries: a failed message mid-stream, then the answer. Only the last message decides.
  const retried = parsePiEvents([PI_NARRATION, PI_RESULT, PI_FAILED, PI_ANSWER].join("\n"));
  assert.equal(piFailure(retried), null);
  assert.equal(retried.text, '{"status":"ok","uptimeSec":40}');
  assert.equal(retried.rounds, 2, "the failed request is not a model response");
  assert.equal(retried.toolCalls.length, 1);
  // A last response with no text is an empty answer, not the narration that came before it.
  const silent = parsePiEvents([PI_NARRATION, PI_RESULT, piMsg({ role: "assistant", content: [], stopReason: "stop" })].join("\n"));
  assert.equal(silent.text, "");
  assert.equal(piFailure(silent), null);
  assert.equal(piFailure(parsePiEvents("")), "no assistant message");
});

test("a pi run that dies mid-task is an error row, never a wrong answer scored on its narration", async () => {
  const pi = (command) => new PiClient({ name: "pi:anthropic/claude-haiku-4-5", model: "anthropic/claude-haiku-4-5", command, timeoutMs: 20_000 });
  const cases = [
    ["killed after the tool call", stubBinary("pi", [PI_NARRATION, PI_RESULT].join("\n") + "\n", { code: 137 }), /^pi: exited 137/],
    ["the stream just stops, exit 0", stubBinary("pi", [PI_NARRATION, PI_RESULT].join("\n") + "\n"), /^pi: the run ended on a tool call/],
    ["a later request fails, exit 0", stubBinary("pi", [PI_NARRATION, PI_RESULT, PI_FAILED].join("\n") + "\n"), /^pi: 429 rate limited/],
    ["the first request fails, exit 0", stubBinary("pi", PI_FAILED + "\n"), /^pi: 429 rate limited/],
    ["a crash after a complete answer", stubBinary("pi", [PI_NARRATION, PI_RESULT, PI_ANSWER].join("\n") + "\n", { code: 1, stderr: "TypeError: boom\n" }), /^pi: exited 1: TypeError: boom/],
  ];
  for (const [label, command, message] of cases) {
    const row = await runTrial({ task: HEALTH, mode: "harness", client: pi(command) });
    assert.match(row.error ?? "", message, label);
    assert.equal(row.errorKind, "bench", label);
    assert.equal(row.reason, "exception", label);
    assert.equal(row.answerText, null, `${label}: nothing is scored`);
  }
  // The control: a retry that succeeds is an ordinary scored row, with its real round count.
  const ok = await runTrial({ task: HEALTH, mode: "harness", client: pi(stubBinary("pi", [PI_NARRATION, PI_RESULT, PI_FAILED, PI_ANSWER].join("\n") + "\n")) });
  assert.equal(ok.error, null, ok.error ?? "");
  assert.equal(ok.correct, true, ok.reason);
  assert.equal(ok.rounds, 2);
});

// Trimmed to the shapes of the saved `codex exec --json` transcripts (2026-09-09, gpt-5.4-mini).
const CODEX = [
  { type: "thread.started", thread_id: "t" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "error", message: "Model metadata for `x` not found. Defaulting to fallback metadata" } },
  { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "curl -s 'http://localhost:3000/api/hello?name=alice'", aggregated_output: `{"message":"Hello, alice!","id":"${ID}"}\n`, exit_code: 0, status: "completed" } },
  { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "{\"name\":\"alice\",\"id\":\"" + ID + "\"}" } },
  { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10 } },
].map((e) => JSON.stringify(e)).join("\n");

test("parseCodexEvents folds items into calls, results, text and usage, keeping non-fatal errors as warnings", () => {
  const p = parseCodexEvents(CODEX);
  assert.equal(p.toolCalls.length, 1);
  assert.equal(p.toolCalls[0].name, "shell");
  assert.equal(p.toolResults[0].ok, true);
  assert.match(p.toolResults[0].content, /Hello, alice!/);
  assert.match(p.text, /alice/);
  // Cached input is part of input_tokens and reasoning part of output_tokens (OpenAI's
  // convention): details of the totals, so the cached rate can apply — never added on top.
  assert.deepEqual(p.usage, { prompt_tokens: 900, completion_tokens: 50, total_tokens: 950, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 10 } });
  assert.equal(p.errors.length, 1);
  assert.equal(p.failed, null);
  assert.equal(p.completed, true);
  const dead = parseCodexEvents('{"type":"turn.failed","error":{"message":"401 Unauthorized"}}');
  assert.equal(dead.failed, "401 Unauthorized");
  assert.equal(dead.completed, false);
  // A usage record without the breakdown says nothing about it.
  assert.deepEqual(parseCodexEvents('{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":3}}').usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
});

test("the usage of a saved codex turn is its input plus its output, priced with the cached rate", async () => {
  const { costOf } = await import("../src/prices.js");
  // turn.completed of run 20260909T233610-3e06 (regex, codex-mcp): 86 129 tokens, not 159 709.
  const p = parseCodexEvents('{"type":"turn.completed","usage":{"input_tokens":85545,"cached_input_tokens":73344,"output_tokens":584,"reasoning_output_tokens":236}}');
  assert.equal(p.usage.total_tokens, 86129);
  const cost = costOf(p.usage, { input: 0.25, cachedInput: 0.025, output: 2, per: 1_000_000 });
  assert.equal(cost.cachedTokens, 73344);
  assert.ok(Math.abs(cost.usd - 0.00605185) < 1e-9, String(cost.usd));
});

test("a codex arm trial runs through a stub binary and recovers the lookup ground", async () => {
  const stub = join(mkdtempSync(join(tmpdir(), "codex-stub-")), "codex.js");
  writeFileSync(stub, `const a = process.argv.slice(2); for (const f of ["exec","--json","--ephemeral","-m","-C","--dangerously-bypass-approvals-and-sandbox"]) if (!a.includes(f)) { process.stderr.write("missing " + f); process.exit(3); } process.stdout.write(${JSON.stringify(CODEX)});`);
  const client = new CodexClient({ name: "codex:test", model: "gpt-5-mini", command: `${process.execPath} ${stub}`, cwd: tmpdir() });
  const row = await runTrial({ task: getTask("lookup"), mode: "harness", client });
  assert.equal(row.error, null, row.error ?? "");
  assert.equal(row.harness, "codex");
  assert.deepEqual(row.ground[0], { name: "alice", ids: [ID] });
  assert.equal(row.usage.total_tokens, 950);
  assert.equal(row.reasoningTokens, 10);
});

test("a codex run that stops before turn.completed is an error row, never a wrong answer scored on its commentary", async () => {
  const lines = (evs) => evs.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const started = [
    { type: "thread.started", thread_id: "t" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "I'll query the health endpoint." } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "curl -s localhost:3000/health", aggregated_output: '{"status":"ok","uptimeSec":40}', exit_code: 0, status: "completed" } },
  ];
  const answer = { type: "item.completed", item: { id: "item_2", type: "agent_message", text: '{"status":"ok","uptimeSec":40}' } };
  const done = { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10 } };
  const codex = (command) => new CodexClient({ name: "codex:test", model: "gpt-5-mini", command, cwd: tmpdir(), timeoutMs: 20_000 });
  const cases = [
    ["the process dies after a command", stubBinary("codex", lines(started), { code: 1, stderr: "stream error: connection reset\n" }), /^codex: the run ended before the turn completed \(exited 1: stream error: connection reset\)/],
    ["the stream just stops, exit 0", stubBinary("codex", lines(started)), /^codex: the run ended before the turn completed \(no turn\.completed event\)/],
    ["an answer was written but the turn never closed", stubBinary("codex", lines([...started, answer]), { code: 137 }), /^codex: the run ended before the turn completed \(exited 137\)/],
  ];
  for (const [label, command, message] of cases) {
    const row = await runTrial({ task: HEALTH, mode: "harness", client: codex(command) });
    assert.match(row.error ?? "", message, label);
    assert.equal(row.errorKind, "bench", label);
    assert.equal(row.answerText, null, `${label}: nothing is scored`);
  }
  // A turn that completed with its final message stands, whatever the process did on its way out.
  const ok = await runTrial({ task: HEALTH, mode: "harness", client: codex(stubBinary("codex", lines([...started, answer, done]), { code: 1 })) });
  assert.equal(ok.error, null, ok.error ?? "");
  assert.equal(ok.correct, true, ok.reason);
});

test("codex reports no round count: its stream has no marker per model request", async () => {
  // Four MCP calls from one response are executed one item at a time, so the items alternate
  // started / completed exactly as four separate requests would — the order cannot tell them apart.
  const client = new CodexClient({ name: "codex:test", model: "gpt-5-mini", command: stubBinary("codex", CODEX), cwd: tmpdir(), timeoutMs: 20_000 });
  const resp = await client.runWithTools("p", [], "", { task: { goal: "g" }, mode: "harness" });
  assert.equal(resp.rounds, null);
});
