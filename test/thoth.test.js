import { test } from "node:test";
import assert from "node:assert/strict";

import { writeFileSync, readFileSync, mkdtempSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseEvents, ThothClient } from "../src/harness/thoth.js";
import { splitCommand, isRemoteCommand } from "../src/harness/util.js";
import { runTrial } from "../src/runner.js";
import { getTask } from "../src/tasks/registry.js";

// A recorded --events stream (shape from thoth 0.44.3 src/events.cyr), with the noise a real
// stream carries: a stderr-ish banner line and a blank line.
const STREAM = [
  "thoth: session log -> /tmp/x.log",
  '{"event":"turn_start","turn":1,"model":"ornith-1.5:9b"}',
  '{"event":"tool_call","turn":1,"name":"web_fetch","args":"{\\"url\\":\\"http://localhost:3000/health\\"}"}',
  '{"event":"tool_result","turn":1,"name":"web_fetch","ok":true,"bytes":88}',
  "",
  '{"event":"response","turn":1,"text":"{\\"status\\":\\"ok\\",\\"uptimeSec\\":42}"}',
  '{"event":"turn_end","turn":1,"ok":true,"tokens":3658,"elapsed_ms":1718}',
].join("\n");

test("parseEvents folds a thoth --events stream into calls, results, text and usage", () => {
  const p = parseEvents(STREAM);
  assert.equal(p.model, "ornith-1.5:9b");
  assert.deepEqual(p.toolCalls, [{ id: "thoth_1", name: "web_fetch", arguments: { url: "http://localhost:3000/health" } }]);
  assert.deepEqual(p.toolResults, [{ id: "thoth_1", name: "web_fetch", ok: true, bytes: 88, content: "" }]);
  assert.equal(p.text, '{"status":"ok","uptimeSec":42}');
  assert.equal(p.tokens, 3658);
  assert.equal(p.error, null);
});

test("parseEvents keeps the response even when it arrives after turn_end, and surfaces errors", () => {
  const late = parseEvents('{"event":"turn_end","turn":1,"ok":true}\n{"event":"response","turn":1,"text":"pong"}');
  assert.equal(late.text, "pong");
  const err = parseEvents('{"event":"turn_start","turn":1,"model":"m"}\n{"event":"error","turn":1,"message":"gateway unreachable","http":502}');
  assert.equal(err.error, "gateway unreachable");
  assert.equal(err.text, null);
});

// The client is exercised through runTrial with a stand-in "thoth" — a script that prints the
// recorded stream — so the whole path from goal prompt to scored row runs without the real binary.
test("a thoth arm trial is scored like any structured trial, with the goal prompt and closed stdin", async () => {
  // A stand-in binary: checks it was given --events and the goal prompt, then prints the stream.
  const stub = join(mkdtempSync(join(tmpdir(), "thoth-stub-")), "thoth.js");
  writeFileSync(stub, `const a = process.argv.slice(2); if (a[0] !== "--events" || !a[1].includes("A webserver runs at")) { process.stderr.write("bad args: " + a.join(" ")); process.exit(3); } process.stdout.write(${JSON.stringify(STREAM)});`);
  const client = new ThothClient({ name: "thoth:test", model: "test", command: `${process.execPath} ${stub}`, timeoutMs: 20_000 });
  const task = { ...getTask("health"), eval: { ...getTask("health").eval, ground: async () => ({ status: "ok", uptimeSec: 40 }) } };
  const row = await runTrial({ task, mode: "harness", client });
  assert.equal(row.error, null, row.error ?? "");
  assert.equal(row.correct, true, row.reason);
  assert.equal(row.toolCalls.length, 1);
  assert.equal(row.usage.total_tokens, 3658);
  assert.equal(row.model, "ornith-1.5:9b", "the model Thoth routed to is recorded");
  assert.equal(row.toolUseOk, null, "the bench's tool judge does not apply to a real harness's own tools");
});

test("a thoth stream with no response event is an error row, never an empty answer scored as a miss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "thoth-died-"));
  const stub = (name, stdout, code = 0) => { const f = join(dir, `${name}.js`); writeFileSync(f, `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code};`); return `${process.execPath} ${f}`; };
  const task = { ...getTask("health"), eval: { ...getTask("health").eval, ground: async () => ({ status: "ok", uptimeSec: 40 }) } };
  const cases = [
    ["the turn ended ok:false", stub("failed", '{"event":"turn_start","turn":1,"model":"m"}\n{"event":"tool_call","turn":1,"name":"web_fetch","args":"{}"}\n{"event":"turn_end","turn":1,"ok":false}\n'), /^thoth: the turn failed with no response/],
    ["the stream was cut", stub("cut", '{"event":"turn_start","turn":1,"model":"m"}\n{"event":"tool_call","turn":1,"name":"web_fetch","args":"{}"}\n'), /^thoth: no response event/],
    ["nothing at all", stub("empty", ""), /^thoth: no response event/],
  ];
  for (const [label, command, message] of cases) {
    const row = await runTrial({ task, mode: "harness", client: new ThothClient({ name: "thoth:test", model: "test", command, timeoutMs: 20_000 }) });
    assert.match(row.error ?? "", message, label);
    assert.equal(row.errorKind, "bench", label);
    assert.equal(row.answerText, null, `${label}: nothing is scored`);
  }
});

test("thoth reports no round count: its events carry no marker per model request", async () => {
  const stub = join(mkdtempSync(join(tmpdir(), "thoth-stub-")), "thoth.js");
  writeFileSync(stub, `process.stdout.write(${JSON.stringify(STREAM)});`);
  const resp = await new ThothClient({ command: `${process.execPath} ${stub}`, timeoutMs: 20_000 }).runWithTools("p", [], "", { task: { goal: "g" }, mode: "harness" });
  assert.equal(resp.rounds, null);
});

test("a remote prefix is known by its command word: any path to ssh, behind env, but not a later argument", () => {
  const remote = (cmd) => isRemoteCommand(splitCommand(cmd));
  assert.equal(remote("ssh -n arch cd ~/Repos/thoth && thoth"), true);
  assert.equal(remote("/usr/bin/ssh -n arch thoth"), true);
  assert.equal(remote("env X=1 ssh -n arch thoth"), true);
  assert.equal(remote("/usr/bin/env TERM=dumb LANG=C /opt/bin/autossh -M 0 arch thoth"), true);
  assert.equal(remote("thoth"), false);
  assert.equal(remote("thoth --via ssh"), false, "a local command with an argument named ssh");
  assert.equal(remote("/opt/sshx/thoth"), false);
  assert.equal(remote("env SSH=1 thoth"), false);
  assert.equal(remote("sshpass -p x ssh arch thoth"), false, "a wrapper it cannot know: THOTH_REMOTE=1 says so");
  assert.equal(remote(""), false);
});

// A stand-in ssh that does what sshd does with a command: joins the arguments with spaces and hands
// the line to a shell. Through it the task survives only if the arm quoted it for that shell.
test("the task reaches a remote thoth as one argument, byte for byte, whatever path ssh was named by", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "thoth-ssh-"));
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, '#!/bin/sh\nwhile [ "${1#-}" != "$1" ]; do shift; done\nshift\nexec /bin/sh -c "$*"\n');
  chmodSync(ssh, 0o755);
  const seen = join(dir, "argv.json");
  const marker = join(dir, "INJECTED");
  const thoth = join(dir, "thoth.js");
  writeFileSync(thoth, `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2))); process.stdout.write(${JSON.stringify(STREAM)});`);
  // Everything a shell would act on: quotes, a command substitution, backticks, a backslash, a newline.
  const goal = `Report the uptime $(touch ${marker}) now; don't guess, say "ok" or \`down\` \\ and\nstop && exit.`;
  // `remote: null` reads it off the command, whatever THOTH_REMOTE the operator's .env holds.
  const run = async (command, remote = null) => {
    await new ThothClient({ command, timeoutMs: 20_000, remote }).runWithTools("p", [], "", { task: { goal }, mode: "harness" });
    return JSON.parse(readFileSync(seen, "utf8"));
  };
  for (const prefix of [`${ssh} -n arch`, `env X=1 ${ssh} -n arch`]) {
    assert.deepEqual(await run(`${prefix} ${process.execPath} ${thoth}`), ["--events", goal], prefix);
    assert.equal(existsSync(marker), false, `${prefix}: nothing in the goal ran on the remote side`);
  }
  // A local command is handed the task as it is, even when a later argument is named ssh.
  assert.deepEqual(await run(`${process.execPath} ${thoth} --via ssh`), ["--via", "ssh", "--events", goal]);
  // The operator's word wins over the reading: a wrapper declared remote gets the quoting.
  const wrapper = join(dir, "hop");
  writeFileSync(wrapper, '#!/bin/sh\nexec /bin/sh -c "$*"\n');
  chmodSync(wrapper, 0o755);
  assert.deepEqual(await run(`${wrapper} ${process.execPath} ${thoth}`, true), ["--events", goal]);
  assert.equal(existsSync(marker), false);
});

test("THOTH_REMOTE states it outright; unset or unreadable, the command decides", () => {
  const saved = process.env.THOTH_REMOTE;
  try {
    for (const [value, want] of [["1", true], ["true", true], ["0", false], ["no", false], ["", null], ["maybe", null]]) {
      process.env.THOTH_REMOTE = value;
      assert.equal(new ThothClient({ command: "thoth" }).remote, want, JSON.stringify(value));
    }
    delete process.env.THOTH_REMOTE;
    assert.equal(new ThothClient({ command: "ssh arch thoth" }).remote, null);
    assert.equal(new ThothClient({ command: "ssh arch thoth", remote: false }).remote, false);
  } finally {
    if (saved === undefined) delete process.env.THOTH_REMOTE; else process.env.THOTH_REMOTE = saved;
  }
});

test("the thoth arm refuses free-form modes", async () => {
  const client = new ThothClient({ command: "true" });
  await assert.rejects(client.chat(), /free-form/);
});

test("every task has a goal for real-harness arms", () => {
  for (const name of ["health", "hello", "reason", "lookup", "regex", "chain", "transform", "explain"]) {
    const g = getTask(name).goal;
    assert.ok(typeof g === "string" && g.length > 40, `${name} goal`);
    assert.ok(!/\bthe (hello|lookup|health|regex_match) tool\b/.test(g), `${name} goal must not name a bench function tool`);
  }
});
