// sandbox.js — run untrusted JavaScript against a test set in a child Node process that can touch
// nothing and holds nothing worth taking. This is the code family's harness axis (the `run_tests`
// tool) and its scorer (the hidden tests), and it stays zero-dependency. The layers, outermost
// first:
//
//   - Node's permission model (`--permission`) denies the child the file system, child processes,
//     workers and native addons (and, on a Node recent enough to cover them, the network and the
//     inspector); the heap is capped (`--max-old-space-size`), the run is cut by wall-clock time,
//     and its output is capped.
//   - The child starts with an empty environment: no key the bench loaded from `.env` is in it,
//     and no NODE_OPTIONS of the parent's can stop it starting.
//   - The child is sent the code and the tests' arguments and never their expected values. It
//     reports what each call returned; the comparison is made here. A candidate that took the
//     child over entirely could still only say what its function returned.
//   - The candidate runs in a bare `vm` context (no `process`, no `require`, a stub `console`, a
//     `module.exports` for the CommonJS habit; a leading `export` is stripped for the ESM one).
//     `vm` is not a security boundary by itself — Node says so, and a realm can be climbed out of
//     through any of Node's own JavaScript that runs on its behalf (the stack-trace formatter
//     handed a Proxy, a dynamic import called at the bottom of the stack) — so the child gives
//     that nothing to work with: its own code is strict and never reads a property of a value the
//     candidate made (errors are described by a function compiled inside the realm, the results
//     come back as one string), stack traces are off in the realm, code generation from strings is
//     off outside it (`--disallow-code-generation-from-strings`: a leaked constructor compiles
//     nothing), `process` and `require` are deleted from the child's globals before the candidate
//     loads, and the child writes its one line and exits synchronously, so no promise reaction or
//     tick of the candidate's ever runs.
//
// It is not a container: a candidate can still burn its CPU budget or exhaust the heap — both are
// reported as a failure, never as a crash of the bench. The heap cap is V8's and covers the heap
// only: a typed array's buffer and WebAssembly memory live outside it (the realm keeps both — a
// correct answer may use a typed array). That memory is bounded from here instead: while the
// child runs, its resident size is read every WATCH_MS (`ps`), and past RSS_FACTOR × the heap cap
// it is killed and the run reported as out of memory. Between two readings a candidate can still
// commit what it touches in that time, and where there is no `ps` (Windows) the watch ends at its
// first failure and only the wall clock bounds memory outside the heap.

import { spawn, execFile } from "node:child_process";

// `nodePath`: the Node binary the child runs on (this process's when null).
export const SANDBOX_DEFAULTS = { timeoutMs: 3000, memoryMb: 128, maxOutput: 64 * 1024, maxFailures: 3, nodePath: null };
const SENTINEL = "@@bench-sandbox@@";
const WATCH_MS = 100, RSS_FACTOR = 4;

// The child program. Only its source crosses, with `-e` (no file to read under the permission
// model); it is written as a function so it is parsed with the rest of this file, and it is never
// called here. It reads { code, name, args, limit } from stdin and prints one sentinel-prefixed
// JSON line: { error } or { results: [{ i, got } | { i, got, cut } | { i, error }] }, `got` being
// the JSON text of what call i returned.
function childProgram(SENT) {
  const { runInContext, createContext } = require("node:vm");
  const { writeSync } = require("node:fs");
  const { parse, stringify } = JSON;
  const { isInteger } = Number;
  const { isArray } = Array;
  const { from: bytes } = Buffer;
  const stdin = process.stdin;
  const exit = process.reallyExit;
  for (const k of ["process", "require", "module", "exports", "__filename", "__dirname"]) Reflect.deleteProperty(globalThis, k);
  // One synchronous write, then the exit: nothing the candidate queued gets a turn.
  const out = (r) => { try { const line = bytes("\n" + SENT + stringify(r) + "\n"); for (let at = 0; at < line.length;) at += writeSync(1, line, at); } finally { exit(0); } };

  // Compiled in the realm before the candidate: the globals it may use, stack traces off for good
  // (formatting one runs Node's own code on the candidate's objects; a limit that is no number
  // captures none, and an assignment to it is ignored rather than refused), and the one function
  // that reads a thrown value — inside the realm, returning a string ("S" for a syntax error, "E"
  // otherwise, then the message).
  const BOOT = "var console = { log() {}, error() {}, warn() {}, info() {}, debug() {} }; var module = { exports: {} }; var exports = module.exports;"
    + " Object.defineProperty(Error, 'stackTraceLimit', { get: function () {}, set: function () {}, configurable: false });"
    + " (function (S) { 'use strict'; return function (e) { return (e && e.name === 'SyntaxError' ? 'S' : 'E') + (e && e.message ? S(e.message) : S(e)).slice(0, 200); }; })(String);";

  const run = (job) => {
    const name = typeof job.name === "string" ? job.name : "";
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return out({ error: "bad function name" });
    const all = isArray(job.args) ? job.args : [];
    const limit = isInteger(job.limit) && job.limit > 0 ? job.limit : 4096;
    const src = String(job.code ?? "").replace(/^\s*export\s+default\s+/m, "").replace(/^\s*export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, "").replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, "");
    const context = createContext(Object.create(null));
    const said = runInContext(BOOT, context);
    const why = (e) => { let s; try { s = said(e); } catch { /* a value that cannot be described */ } return typeof s === "string" ? s : "E"; };
    try { runInContext(src, context, { filename: "candidate.js", displayErrors: false }); } catch (e) { const s = why(e); return out({ error: (s[0] === "S" ? "syntax error: " : "error while loading: ") + s.slice(1) }); }
    const runner = "(function () {"
      + " var fn = (typeof " + name + " === 'function') ? " + name + " : ((typeof module.exports === 'function') ? module.exports : (module.exports && module.exports[" + stringify(name) + "]) || (exports && exports[" + stringify(name) + "]));"
      + " if (typeof fn !== 'function') return JSON.stringify({ nofn: true });"
      + " var all = JSON.parse(" + stringify(stringify(all)) + "); var out = [];"
      + " for (var i = 0; i < all.length; i++) { try { var got = fn.apply(null, all[i]); var s; try { s = JSON.stringify(got === undefined ? null : got); } catch (e) { s = JSON.stringify(String(got)); } out.push({ i: i, got: s === undefined ? 'null' : s }); } catch (e) { out.push({ i: i, error: String(e && e.message ? e.message : e).slice(0, 200) }); } }"
      + " return JSON.stringify(out); })()";
    let raw;
    try { raw = runInContext(runner, context, { filename: "tests.js", displayErrors: false }); } catch (e) { return out({ error: "error while running: " + why(e).slice(1) }); }
    // The realm's answer is taken only as a string, and read with this realm's own parser.
    let list;
    try { list = typeof raw === "string" ? parse(raw) : null; } catch { list = null; }
    if (list && list.nofn === true) return out({ error: "the code defines no function named " + name });
    if (!isArray(list)) return out({ error: "unreadable test results" });
    // At most one entry per test, and a text longer than any right answer could be is cut here.
    const results = [];
    for (const r of list) {
      if (results.length >= all.length) break;
      if (!r || !isInteger(r.i) || r.i < 0 || r.i >= all.length) continue;
      if (typeof r.error === "string") results.push({ i: r.i, error: r.error.slice(0, 200) });
      else if (typeof r.got === "string") results.push(r.got.length > limit ? { i: r.i, got: r.got.slice(0, 200), cut: true } : { i: r.i, got: r.got });
    }
    return out({ results });
  };

  let input = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (d) => { input += d; });
  stdin.on("end", () => {
    try {
      let job;
      try { job = parse(input); } catch (e) { out({ error: "bad job: " + e.message }); }
      run(job && typeof job === "object" ? job : {});
    } finally { exit(1); }
  });
}
const CHILD = `"use strict";(${childProgram})(${JSON.stringify(SENTINEL)});`;

const same = (a, b) => {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") { const ka = Object.keys(a).sort(), kb = Object.keys(b).sort(); return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same(a[k], b[k])); }
  return a === b;
};

// One verdict per test, by index, from what the child says each call returned. The child's list
// is data from a process that ran untrusted code: an index it does not name is a failure, one it
// names twice counts once (the first), and nothing in it can say "passed" — that is decided here.
function verdicts(tests, reported) {
  const byIndex = new Map();
  for (const r of Array.isArray(reported) ? reported : []) if (r && Number.isInteger(r.i) && r.i >= 0 && r.i < tests.length && !byIndex.has(r.i)) byIndex.set(r.i, r);
  return tests.map((t, i) => {
    const r = byIndex.get(i);
    if (r && typeof r.error === "string") return { i, ok: false, error: /ERR_ACCESS_DENIED|access denied/i.test(r.error) ? "access denied by the sandbox" : r.error.slice(0, 200) };
    if (!r || typeof r.got !== "string") return { i, ok: false, error: "no result" };
    if (r.cut) return { i, ok: false, got: r.got.slice(0, 200) + "…" };
    let got; try { got = JSON.parse(r.got); } catch { got = r.got; }
    return same(got, t.expected) ? { i, ok: true } : { i, ok: false, got: r.got.length > 200 ? r.got.slice(0, 200) + "…" : got };
  });
}

// Run `code` (which must define a function `name`) against `tests` ([{ args, expected }]).
// Resolves — never rejects — with { ok, passed, total, failures: [{ i, args, expected, got | error }],
// error: string | null, timedOut, ms }.
export function runInSandbox({ code, name, tests, timeoutMs = SANDBOX_DEFAULTS.timeoutMs, memoryMb = SANDBOX_DEFAULTS.memoryMb, maxOutput = SANDBOX_DEFAULTS.maxOutput, maxFailures = SANDBOX_DEFAULTS.maxFailures, nodePath = SANDBOX_DEFAULTS.nodePath ?? process.execPath } = {}) {
  const t0 = Date.now();
  const list = Array.isArray(tests) ? tests : [];
  const total = list.length;
  const done = (r) => ({ ok: false, passed: 0, total, failures: [], error: null, timedOut: false, ...r, ms: Date.now() - t0 });
  if (typeof code !== "string" || !code.trim()) return Promise.resolve(done({ error: "no code" }));
  // The longest JSON text a right answer can have: an expected value's own, with room for every
  // number in it written out in full (0.1 against 0.10000000000000002 is the same answer).
  const limit = Math.max(4096, 200 + 32 * Math.max(0, ...list.map((t) => JSON.stringify(t?.expected ?? null).length)));
  // Room for the child's line: every answer at that length, quoted once more as a JSON string.
  const room = Math.max(maxOutput, total * (2 * limit + 64) + 1024);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(nodePath, ["--permission", "--disallow-code-generation-from-strings", `--max-old-space-size=${memoryMb}`, "-e", CHILD], { stdio: ["pipe", "pipe", "pipe"], env: {} });
    } catch (err) { resolve(done({ error: `could not start the sandbox: ${err.message}` })); return; }
    let stdout = "", stderr = "", timedOut = false, bloated = false, settled = false, asking = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); clearInterval(watch); resolve(done(r)); } };
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    // The watch on memory outside the heap (see the header). `ps` prints the resident size in KiB;
    // an error — no `ps`, or the child already gone — ends the watch. Most runs end before the
    // first reading, so this costs a healthy run nothing.
    const watch = setInterval(() => {
      if (asking || settled || !child.pid) return;
      asking = true;
      execFile("ps", ["-o", "rss=", "-p", String(child.pid)], { timeout: 1000 }, (err, out) => {
        asking = false;
        if (settled) return;
        if (err) { clearInterval(watch); return; }
        if (Number(out) > RSS_FACTOR * memoryMb * 1024) { bloated = true; try { child.kill("SIGKILL"); } catch {} }
      });
    }, WATCH_MS);
    watch.unref?.();
    child.stdout.on("data", (d) => { if (stdout.length < room) stdout += d; });
    child.stderr.on("data", (d) => { if (stderr.length < maxOutput) stderr += d; });
    child.on("error", (err) => finish({ error: `sandbox failed to run: ${err.message}` }));
    child.on("close", (code, signal) => {
      if (bloated) { finish({ error: `ran out of memory (limit ${memoryMb} MB): its resident size passed ${RSS_FACTOR * memoryMb} MB` }); return; }
      if (timedOut) { finish({ error: `timed out after ${timeoutMs} ms`, timedOut: true }); return; }
      const line = stdout.split("\n").reverse().find((l) => l.startsWith(SENTINEL));
      if (!line) {
        if (/out of memory|heap|Allocation failed/i.test(stderr) || signal === "SIGABRT" || code === 134) { finish({ error: `ran out of memory (limit ${memoryMb} MB)` }); return; }
        if (/ERR_ACCESS_DENIED/.test(stderr)) { finish({ error: "access denied by the sandbox" }); return; }
        finish({ error: `the program produced no result (exit ${signal ?? code})${stderr.trim() ? `: ${stderr.trim().split("\n")[0].slice(0, 160)}` : ""}` });
        return;
      }
      let r; try { r = JSON.parse(line.slice(SENTINEL.length)); } catch { r = null; }
      if (!r || typeof r !== "object") { finish({ error: "unreadable result from the sandbox" }); return; }
      if (r.error) { finish({ error: String(r.error).slice(0, 300) }); return; }
      const results = verdicts(list, r.results);
      const passed = results.filter((x) => x.ok).length;
      const failures = results.filter((x) => !x.ok).slice(0, maxFailures).map((x) => ({ i: x.i, args: list[x.i]?.args, expected: list[x.i]?.expected, ...(x.error ? { error: x.error } : { got: x.got }) }));
      finish({ ok: passed === total && total > 0, passed, failures });
    });
    // A child that died before it read its job closes the pipe under the write: that is reported by
    // `close` above, and must not surface as an unhandled stream error in the bench.
    child.stdin.on("error", () => {});
    try { child.stdin.end(JSON.stringify({ code, name, args: list.map((t) => (Array.isArray(t?.args) ? t.args : [])), limit })); } catch {}
  });
}

// Can the sandbox run anything at all here? One known-good function and one test, asked once per
// Node binary while the answer is yes (a no is asked again: a loaded machine is not a broken one).
// A caller that got an error result checks this before it charges the error to the code it ran —
// a child that cannot start says "access denied" or "no result" about every answer alike.
const proven = new Map();
export function sandboxHealthy({ nodePath = SANDBOX_DEFAULTS.nodePath ?? process.execPath } = {}) {
  if (!proven.has(nodePath)) {
    proven.set(nodePath, runInSandbox({ code: "function sum(a, b) { return a + b; }", name: "sum", tests: [{ args: [2, 3], expected: 5 }], nodePath }).then((r) => {
      if (!r.ok) proven.delete(nodePath);
      return { ok: r.ok, reason: r.ok ? null : describeSandbox(r) };
    }));
  }
  return proven.get(nodePath);
}

// The code in an answer. With the function's name: the last fenced block that defines it — an
// example of its use before it, or a draft the answer goes on to correct, is not the answer — a
// block the text opens and never closes included. Otherwise the first fenced block tagged js /
// javascript / ts, else the first fenced block, else the text itself when it defines the function.
// Structured answers hand in `code`.
export function codeIn(text, name = null) {
  const s = String(text ?? "");
  const fences = [...s.matchAll(/```([a-zA-Z]*)[ \t]*\r?\n([\s\S]*?)```/g)];
  const id = name ? String(name).replace(/\$/g, "\\$") : null;
  // `const f = require(…)` in a usage example names the function without defining it.
  const defines = id ? new RegExp(`(?:function\\s+${id}\\b|function\\s*\\*\\s*${id}\\b|(?:const|let|var)\\s+${id}\\s*=(?!\\s*(?:require|await|import)\\b))`) : null;
  if (defines) {
    const last = fences.at(-1);
    const open = (last ? s.slice(last.index + last[0].length) : s).match(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]*)$/);
    const own = [...fences.map((m) => m[2]), ...(open ? [open[1]] : [])].filter((body) => defines.test(body)).at(-1);
    if (own !== undefined) return own.trim();
  }
  const tagged = fences.find((m) => /^(js|javascript|ts|typescript|node)$/i.test(m[1]));
  if (tagged) return tagged[2].trim();
  if (fences.length) return fences[0][2].trim();
  if (defines && defines.test(s)) return s.trim();
  return null;
}

// One line for a sandbox result, for a scorer's reason and the tool's reply.
export function describeSandbox(r, { tests = "test" } = {}) {
  if (!r) return "not run";
  if (r.error) return r.error;
  if (r.ok) return `passed ${r.passed}/${r.total} ${tests}s`;
  const f = r.failures?.[0];
  const detail = f ? ` (e.g. ${JSON.stringify(f.args)} → expected ${JSON.stringify(f.expected)}, ${f.error ? `threw ${f.error}` : `got ${JSON.stringify(f.got)}`})` : "";
  return `failed ${r.total - r.passed}/${r.total} ${tests}s${detail}`;
}
