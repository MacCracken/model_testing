// What the arms share (harness/util.js) and what crosses between an arm and a treatment: the
// command splitter, the per-trial time limit, how a dead child is described, and an on-demand
// skill reaching a shared-tools arm as a tool — and only as a tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { splitCommand, armTimeout, ARM_TIMEOUT_MS, exitNote, runChild, goalSkill, goalPrompt, shellQuote } from "../src/harness/util.js";
import { sharedToolsNote } from "../src/harness/toolbridge.js";
import { ClaudeCodeClient } from "../src/harness/claude-code.js";
import { CodexClient } from "../src/harness/codex.js";
import { PiClient } from "../src/harness/pi.js";
import { ThothClient } from "../src/harness/thoth.js";
import { usageFromTranscript } from "../src/harness/reread.js";
import { withSkill, skillFor } from "../src/skills.js";
import { task as regex } from "../src/tasks/regex.js";

test("splitCommand reads words the way a shell would: quotes drop wherever they sit, a backslash escapes", { skip: process.platform === "win32" }, () => {
  // The forms the arms document.
  assert.deepEqual(splitCommand("thoth"), ["thoth"]);
  assert.deepEqual(splitCommand("ssh -n arch cd ~/Repos/thoth && thoth"), ["ssh", "-n", "arch", "cd", "~/Repos/thoth", "&&", "thoth"]);
  assert.deepEqual(splitCommand('"/opt/my tools/thoth" --x'), ["/opt/my tools/thoth", "--x"]);
  assert.deepEqual(splitCommand('a "" b'), ["a", "", "b"]);
  assert.deepEqual(splitCommand("--dangerously-bypass-approvals-and-sandbox"), ["--dangerously-bypass-approvals-and-sandbox"]);
  assert.deepEqual(splitCommand(`-c 'key="value"'`), ["-c", 'key="value"']);
  // A quoted part inside a word — how Codex's own documentation writes an override.
  assert.deepEqual(splitCommand('--sandbox workspace-write -c model_reasoning_effort="high"'), ["--sandbox", "workspace-write", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(splitCommand(`-c 'sandbox_workspace_write.network_access=true' -c model="gpt-5.4-mini"`), ["-c", "sandbox_workspace_write.network_access=true", "-c", "model=gpt-5.4-mini"]);
  assert.deepEqual(splitCommand("env FOO='a b'c thoth"), ["env", "FOO=a bc", "thoth"]);
  assert.deepEqual(splitCommand('-c "a b"=c'), ["-c", "a b=c"]);
  // Backslashes: an escaped space joins a word; inside single quotes nothing is special; inside
  // double quotes only what would end or expand them.
  assert.deepEqual(splitCommand("path\\ with\\ space/thoth --x"), ["path with space/thoth", "--x"]);
  assert.deepEqual(splitCommand("'a\\ b' \"c\\\"d\" \"e\\nf\" g\\\"h"), ["a\\ b", 'c"d', "e\\nf", 'g"h']);
  // Nothing a shell would expand or act on is touched — the remote shell does that for Thoth.
  assert.deepEqual(splitCommand("ssh arch 'cd ~/x && FOO=$BAR thoth' | tee"), ["ssh", "arch", "cd ~/x && FOO=$BAR thoth", "|", "tee"]);
  assert.deepEqual(splitCommand(""), []);
  assert.deepEqual(splitCommand("   "), []);
  assert.deepEqual(splitCommand(null), []);
  assert.deepEqual(splitCommand("  thoth\t--events\n"), ["thoth", "--events"]);
  // An unclosed quote takes the rest of the line rather than losing it.
  assert.deepEqual(splitCommand("thoth 'a b"), ["thoth", "a b"]);
});

test("shellQuote survives a shell byte for byte", () => {
  assert.equal(shellQuote("plain"), "'plain'");
  assert.equal(shellQuote("it's $(x) `y`"), "'it'\\''s $(x) `y`'");
});

test("every arm takes its per-trial time limit from the constructor, and a bad value falls back to the default", () => {
  assert.equal(ARM_TIMEOUT_MS, 300_000);
  assert.equal(armTimeout(900_000), 900_000);
  assert.equal(armTimeout("900000"), 900_000, "an environment value arrives as a string");
  for (const bad of [undefined, null, "", "abc", NaN, 0, -5]) assert.equal(armTimeout(bad), ARM_TIMEOUT_MS, String(bad));
  const arms = [
    (o) => new ClaudeCodeClient({ command: "claude", ...o }),
    (o) => new CodexClient({ command: "codex", ...o }),
    (o) => new PiClient({ command: "pi", ...o }),
    (o) => new ThothClient({ command: "thoth", ...o }),
  ];
  for (const make of arms) {
    assert.equal(make({}).timeoutMs, ARM_TIMEOUT_MS);
    assert.equal(make({ timeoutMs: 900_000 }).timeoutMs, 900_000);
    assert.equal(make({ timeoutMs: undefined }).timeoutMs, ARM_TIMEOUT_MS);
    assert.equal(make({ timeoutMs: NaN }).timeoutMs, ARM_TIMEOUT_MS);
  }
});

test("a child's end is described by its exit code or the signal that killed it", { skip: process.platform === "win32" }, async () => {
  assert.equal(exitNote({ code: 1, stderr: "warn\nstream error: reset\n\n" }), "exited 1: stream error: reset");
  assert.equal(exitNote({ code: 137 }), "exited 137");
  assert.equal(exitNote({ code: null, killedBy: "SIGKILL", stderr: "" }), "killed by SIGKILL");
  // A process killed by a signal has no exit code: runChild says which signal.
  const killed = await runChild([process.execPath, "-e", "process.stdout.write('half a line'); process.kill(process.pid, 'SIGKILL'); setTimeout(() => {}, 5000);"], { timeoutMs: 20_000 });
  assert.equal(killed.code, null);
  assert.equal(killed.killedBy, "SIGKILL");
  const clean = await runChild([process.execPath, "-e", "process.stdout.write('a\\nb\\n')"], { timeoutMs: 20_000 });
  assert.deepEqual([clean.code, clean.killedBy, clean.lines.map((l) => l.line)], [0, null, ["a", "b"]]);
});

test("goalSkill keeps the playbook out of the prompt when it has another way in", () => {
  const skill = { name: "regex", text: "STEPS", how: "ondemand" };
  assert.equal(goalSkill(skill, { sharedTools: true }), null, "on demand with the bench's tools: it is the load_skill tool");
  assert.equal(goalSkill(skill, { sharedTools: false }), skill, "an arm with its own tools has nothing to load it from: preload");
  assert.equal(goalSkill({ ...skill, how: "preload" }, { sharedTools: true }).text, "STEPS");
  assert.equal(goalSkill({ ...skill, how: "native" }, { native: skill, sharedTools: true }), null, "it went in through the arm's own channel");
  assert.equal(goalSkill(null, { sharedTools: true }), null);
  assert.match(goalPrompt({ goal: "g" }, "harness", "f", null, goalSkill({ ...skill, how: "preload" }, {})), /# Skill: regex/);
});

test("the shared-tools note tells an arm to read an on-demand playbook, as the system prompt tells the synthetic client", () => {
  const tools = [{ name: "regex_match" }, { name: "load_skill" }];
  assert.match(sharedToolsNote(tools), /regex_match, load_skill\)\. Use them — do not reach the webserver any other way\. The load_skill tool holds a playbook for this job\. Read it before you act\.$/);
  assert.doesNotMatch(sharedToolsNote([{ name: "regex_match" }]), /playbook/);
});

// Stand-ins for the two shared-tools arms: each records the arguments it was started with and
// prints a finished run, so the prompt an arm builds can be read without the real binary.
function stubArm(kind, dir) {
  const seen = join(dir, `${kind}-argv.json`);
  const file = join(dir, `${kind}.js`);
  const out = kind === "claude"
    ? JSON.stringify({ type: "system", subtype: "init", model: "claude-haiku-4-5" }) + "\n" + JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "[]", num_turns: 1, usage: { input_tokens: 5, output_tokens: 1 } }) + "\n"
    : JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "[]" } }) + "\n" + JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } }) + "\n";
  writeFileSync(file, `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2))); process.stdout.write(${JSON.stringify(out)});`);
  const command = `${process.execPath} ${file}`;
  const client = kind === "claude"
    ? new ClaudeCodeClient({ name: "claude-code-mcp:test", command, sharedTools: true, timeoutMs: 20_000 })
    : new CodexClient({ name: "codex-mcp:test", command, cwd: tmpdir(), sharedTools: true, timeoutMs: 20_000 });
  // Claude Code takes the goal after -p, Codex as its last argument.
  const goal = () => { const a = JSON.parse(readFileSync(seen, "utf8")); return kind === "claude" ? a[a.indexOf("-p") + 1] : a.at(-1); };
  return { client, goal };
}

test("an on-demand skill reaches a shared-tools arm as the load_skill tool only: the playbook is not also in its prompt", async () => {
  const playbook = skillFor(regex);
  assert.ok(playbook?.text, "regex has a playbook");
  const dir = mkdtempSync(join(tmpdir(), "arm-skill-"));
  for (const kind of ["claude", "codex"]) {
    const { client, goal } = stubArm(kind, dir);
    const opts = { task: regex, mode: "harness" };
    const ondemand = await withSkill(client, "ondemand").runWithTools(regex.harness.prompt, regex.harness.tools, "sys", opts);
    assert.deepEqual([ondemand.skill.how, ondemand.skill.applied, ondemand.skill.loaded], ["ondemand", "ondemand", 0], kind);
    const asked = goal();
    assert.doesNotMatch(asked, /# Skill:/, `${kind}: the playbook is not preloaded`);
    assert.ok(!asked.includes(playbook.text.slice(0, 80)), `${kind}: none of the playbook's text is in the goal`);
    assert.match(asked, /load_skill\)\. Use them/, `${kind}: the tool is named`);
    assert.match(asked, /The load_skill tool holds a playbook for this job\. Read it before you act\./, `${kind}: and the arm is told to read it`);
    // Preload is the other treatment: the playbook in the prompt, no tool.
    const preload = await withSkill(client, "preload").runWithTools(regex.harness.prompt, regex.harness.tools, "sys", opts);
    assert.equal(preload.skill.applied, "preload", kind);
    assert.match(goal(), /# Skill: regex\nA playbook for this job\. Follow it\./, `${kind}: preload puts it in the goal`);
    assert.doesNotMatch(goal(), /load_skill/, kind);
    // And without a skill variant the goal has neither.
    await client.runWithTools(regex.harness.prompt, regex.harness.tools, "sys", opts);
    assert.doesNotMatch(goal(), /# Skill:|load_skill/, kind);
  }
});

test("a saved arm row's usage can be read again from the transcript it kept, when it kept all of it", () => {
  // A saved Codex row recorded input + cached + output + reasoning; the transcript holds the turn.
  const codex = { format: "codex/json", text: '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{}"}}\n{"type":"turn.completed","usage":{"input_tokens":30587,"cached_input_tokens":19712,"cache_write_input_tokens":0,"output_tokens":295,"reasoning_output_tokens":185}}\n' };
  assert.deepEqual(usageFromTranscript(codex), { prompt_tokens: 30587, completion_tokens: 295, total_tokens: 30882, prompt_tokens_details: { cached_tokens: 19712 }, completion_tokens_details: { reasoning_tokens: 185 } });
  const claude = { format: "claude-code/stream-json", text: JSON.stringify({ type: "result", result: "{}", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900 } }) };
  assert.deepEqual(usageFromTranscript(claude), { prompt_tokens: 910, completion_tokens: 5, total_tokens: 915, prompt_tokens_details: { cached_tokens: 900 } });
  const pi = { format: "pi/json", text: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } } }) };
  assert.equal(usageFromTranscript(pi).total_tokens, 10);
  // Nothing to read: no transcript, one cut in the record (the usage was at its end), a stream
  // that never reached its usage, a format with no usage in it.
  assert.equal(usageFromTranscript(null), null);
  assert.equal(usageFromTranscript({ format: "codex/json", text: "" }), null);
  assert.equal(usageFromTranscript({ format: "codex/json", text: `${codex.text.slice(0, 60)}\n…[transcript truncated in the record: 250000 characters in total]` }), null);
  assert.equal(usageFromTranscript({ format: "codex/json", text: codex.text.split("\n")[0] }), null);
  assert.equal(usageFromTranscript({ format: "claude-code/stream-json", text: '{"type":"assistant","message":{"content":[]}}' }), null);
  assert.equal(usageFromTranscript({ format: "thoth/events", text: '{"event":"turn_end","tokens":5}' }), null);
});
