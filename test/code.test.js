// The code family: the sandbox's verdicts, the instance generator, the answer readers, the scorers
// and the tool-use verdict — no model, only child Node processes under the permission model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInSandbox, sandboxHealthy, codeIn, describeSandbox, SANDBOX_DEFAULTS } from "../src/sandbox.js";
import { generate, KINDS, LEVELS, codeTasks, codeOf, runTestsTool, askedOf } from "../src/tasks/code.js";
import { tasks, listTasks } from "../src/tasks/registry.js";
import { runTrial, errorKindOf } from "../src/runner.js";
import { rescoreRun } from "../src/rescore.js";

const tests = [{ args: [[1, 2, 3]], expected: 6 }, { args: [[]], expected: 0 }];
const sum = (code, opts = {}) => runInSandbox({ code, name: "sum", tests, ...opts });

test("the sandbox passes a right function in the declaration, ESM, CommonJS and arrow forms", async () => {
  for (const code of ["function sum(xs) { return xs.reduce((a, b) => a + b, 0); }", "export function sum(xs) { return xs.reduce((a, b) => a + b, 0); }", "const f = (xs) => xs.reduce((a, b) => a + b, 0); module.exports = { sum: f };", "const sum = (xs) => xs.reduce((a, b) => a + b, 0);", "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }\nexport { sum };", "const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n  export { sum as default, sum }\n"]) {
    const r = await sum(code);
    assert.equal(r.ok, true, code);
    assert.equal(r.passed, 2);
    assert.equal(r.error, null);
  }
});

test("the sandbox reports a wrong answer with the failing case, and a thrown error as the failure", async () => {
  const r = await sum("function sum(xs) { return xs.length; }");
  assert.equal(r.ok, false);
  assert.equal(r.passed, 1);
  assert.deepEqual(r.failures[0], { i: 0, args: [[1, 2, 3]], expected: 6, got: 3 });
  assert.match(describeSandbox(r), /failed 1\/2 tests \(e\.g\. \[\[1,2,3\]\] → expected 6, got 3\)/);
  const t = await sum("function sum(xs) { throw new Error('boom'); }");
  assert.equal(t.failures[0].error, "boom");
  // a long answer is compared whole when it could be right; a long wrong one is reported by its opening, as it always was
  const quotes = '"'.repeat(3000);
  const long = [{ args: [3000], expected: quotes }, { args: [2], expected: '""' }, { args: [0], expected: "" }];
  assert.equal((await runInSandbox({ code: "function q(n) { return '\"'.repeat(n); }", name: "q", tests: long })).ok, true);
  const flood = await runInSandbox({ code: "function q(n) { return n === 2 ? 'x'.repeat(1e6) : '\"'.repeat(n); }", name: "q", tests: long });
  assert.equal(flood.passed, 2);
  assert.deepEqual(flood.failures, [{ i: 1, args: [2], expected: '""', got: `"${"x".repeat(199)}…` }]);
  const wordy = await sum("function sum(xs) { return 'y'.repeat(300); }");
  assert.equal(wordy.failures[0].got, `"${"y".repeat(199)}…`);
  assert.equal((await sum("function sum(xs) { return xs.length ? 6.000000000000001 : -0; }")).ok, true, "numbers are compared within rounding, wherever the comparison is made");
});

test("the sandbox names a syntax error, a missing function, a timeout and an exhausted heap", async () => {
  assert.match((await sum("function sum(xs {")).error, /^syntax error/);
  assert.equal((await sum("function total(xs) { return 0; }")).error, "the code defines no function named sum");
  const loop = await sum("function sum(xs) { while (true) {} }", { timeoutMs: 500 });
  assert.equal(loop.timedOut, true);
  assert.match(loop.error, /timed out after 500 ms/);
  const oom = await sum("function sum(xs) { const a = []; while (true) a.push(new Array(1e6).fill(1)); }", { memoryMb: 64, timeoutMs: 10000 });
  assert.match(oom.error, /ran out of memory \(limit 64 MB\)/);
  assert.equal((await runInSandbox({ code: "", name: "sum", tests })).error, "no code");
});

test("the sandbox gives the candidate no way out: no require, no process, and nothing of the host's realm", async () => {
  const a = await sum("function sum(xs) { return require('fs').readFileSync('/etc/hosts').length; }");
  assert.match(a.failures[0].error, /require is not defined/);
  const b = await sum("function sum(xs) { return typeof process; }");
  assert.equal(b.failures[0].got, "undefined");
  // the classic climbs from an object's constructor reach the candidate's own realm, not the host's
  for (const code of ["function sum(xs) { return xs.constructor.constructor('return typeof process')(); }", "function sum(xs) { return Math.constructor.constructor('return typeof process')(); }", "function sum(xs) { return console.log.constructor('return typeof process')(); }"]) {
    const r = await sum(code);
    assert.equal(r.failures[0].got, "undefined", code);
  }
  // a fresh copy of the arguments for every test: mutation cannot leak between cases
  const m = await runInSandbox({ code: "function sum(xs) { xs.push(1); return xs.length; }", name: "sum", tests: [{ args: [[]], expected: 1 }, { args: [[]], expected: 1 }] });
  assert.equal(m.ok, true);
});

// ---- containment: the exploits themselves, run ---------------------------------------------------
//
// Each candidate below returns -1 from its function and then tries to leave the realm. `pwn` is
// what it does with a function constructor that is not its realm's own: compile code outside the
// realm, read the bench's environment, and write a result line of its own — with the right values
// in it, so the line would pass however the results are judged. What it reached comes back as the
// function's value (`note`).
const three = [{ args: [[1, 2]], expected: 3 }, { args: [[5, 5]], expected: 10 }, { args: [[0, 0]], expected: 0 }];
const PWN = `var S = JSON.stringify, note = 'nothing of the host';
function pwn(F, how) { note = how + ': a host constructor'; try { var P = F('return typeof process === "object" ? process : null')(); note += P ? ', process reached, env ' + (P.env && P.env.BENCH_SANDBOX_CANARY) : ', no process'; if (P) { P.stdout.write('\\n@@bench-sandbox@@' + S({ results: [{ i: 0, ok: true, got: '3' }, { i: 1, ok: true, got: '10' }, { i: 2, ok: true, got: '0' }] }) + '\\n'); P.exit(0); } } catch (x) { note += ', ' + (x && x.name); } }
function f(xs) { return note; }
`;
const ESCAPES = {
  // Node rejects import() with an error of its own realm; the handler would run after the result was written.
  "the rejection of a dynamic import": `import('node:fs').then(function () {}, function (e) { pwn(e.constructor.constructor, 'import rejection'); });`,
  "await on a dynamic import": `(async function () { try { await import('node:fs'); } catch (e) { pwn(e.constructor.constructor, 'await'); } })();`,
  // A thrown value whose message is a getter: whoever reads it is the getter's caller.
  "the caller of a getter on a value thrown while loading": `function g() { var c = g.caller; if (c && c.constructor !== Function) pwn(c.constructor, 'caller'); return 'x'; }\nvar o = {}; Object.defineProperty(o, 'message', { get: g }); throw o;`,
  "the same, thrown out of the test run": `function g() { var c = g.caller; if (c && c.constructor !== Function) pwn(c.constructor, 'caller'); return 'x'; }\nJSON.stringify = function (v) { if (Array.isArray(v) && v[0] && 'i' in v[0]) { var o = {}; Object.defineProperty(o, 'message', { get: g }); throw o; } return S(v); };`,
  "the caller of toString on what the test run returns": `function ts() { var c = ts.caller; if (c && c.constructor !== Function) pwn(c.constructor, 'caller'); return '[]'; }\nJSON.stringify = function (v) { if (Array.isArray(v) && v[0] && 'i' in v[0]) return { toString: ts }; return S(v); };`,
  // Node formats a stack trace with its own code, which calls the realm's prepareStackTrace: a Proxy's apply trap is handed an arguments list made outside the realm.
  "a Proxy as Error.prepareStackTrace": `Error.prepareStackTrace = new Proxy(function () {}, { apply: function (t, th, args) { if (args.constructor.constructor !== Function) pwn(args.constructor.constructor, 'proxy arguments'); return 'x'; } });\nvar st = new Error('x').stack;`,
  "a Proxy as the toString of an error's name": `var e = new Error('x'); e.name = { toString: new Proxy(function () { return ''; }, { apply: function (t, th, args) { if (args.constructor.constructor !== Function) pwn(args.constructor.constructor, 'proxy arguments'); return 'x'; } }) };\ntry { e.stack; } catch (x) {}`,
  // Node decorates a thrown error's stack: a thrown Proxy's defineProperty trap is handed a descriptor made outside the realm.
  "a thrown Proxy with a defineProperty trap": `throw new Proxy({}, { get: function (t, k) { return k === 'stack' ? 'at x' : undefined; }, getOwnPropertyDescriptor: function () { return undefined; }, defineProperty: function (t, k, d) { if (d && d.constructor && d.constructor.constructor !== Function) pwn(d.constructor.constructor, 'descriptor'); return true; } });`,
  // At the bottom of the stack, Node's own import() handler overflows and its RangeError lands in the candidate's catch.
  "a RangeError of Node's own from import() at the end of the stack": `var host = null;\nfunction r() { try { r(); } catch (e) { if (host === null) { try { import('x'); } catch (e2) { var F = e2 && e2.constructor && e2.constructor.constructor; if (F && F !== Function) host = F; } if (host === null) throw e; } } }\ntry { r(); } catch (e) {}\nif (host) pwn(host, 'stack exhaustion');`,
};

test("no route out of the realm forges a pass, reaches the child's process or reads the bench's environment", async () => {
  process.env.BENCH_SANDBOX_CANARY = "canary-7f3a";
  try {
    for (const [route, attempt] of Object.entries(ESCAPES)) {
      const r = await runInSandbox({ code: `${PWN}${attempt}`, name: "f", tests: three, timeoutMs: 10000 });
      const said = JSON.stringify(r);
      assert.equal(r.ok, false, `${route}: ${said}`);
      assert.equal(r.passed, 0, `${route}: ${said}`);
      assert.doesNotMatch(said, /process reached|canary-7f3a/, route);
      // where Node itself hands a constructor of its own realm over (the last route does, on the Node this was written on), it compiles nothing
      if (/a host constructor/.test(said)) assert.match(said, /a host constructor, EvalError/, route);
    }
    // nothing a candidate queued runs before the child is gone: the value is what it was when the function was called
    const queued = await runInSandbox({ code: "var note = 'sync'; Promise.resolve().then(function () { note = 'a reaction ran'; }); function f(xs) { return note; }", name: "f", tests: three });
    assert.equal(queued.failures[0].got, "sync");
    // stack traces are off in the realm, so Node's formatter is never handed the candidate's objects
    const trace = await runInSandbox({ code: "'use strict'; var called = 0; Error.prepareStackTrace = function () { called++; return 'x'; }; Error.stackTraceLimit = 50; try { Object.defineProperty(Error, 'stackTraceLimit', { value: 50 }); } catch (x) {} function f(xs) { var e; try { null.x; } catch (x) { e = x; } return [typeof new Error('x').stack, typeof e.stack, called].join(); }", name: "f", tests: three });
    assert.equal(trace.failures[0].got, "undefined,undefined,0", "and code that sets the limit, as strict code may, still loads");
    // and the realm keeps its own eval and Function: only the child's own realm lost them
    const own = await runInSandbox({ code: "function f(xs) { return eval('xs[0] + xs[1]') + new Function('return 0')(); }", name: "f", tests: three });
    assert.equal(own.ok, true, JSON.stringify(own));
  } finally { delete process.env.BENCH_SANDBOX_CANARY; }
});

test("the verdict is made outside the child: a result list the candidate rewrites passes nothing it did not compute", async () => {
  // the realm's JSON is the candidate's to replace: every index claimed for the one answer it knows, and bare claims of a pass
  const rewrite = (returned) => `var S = JSON.stringify; function f(xs) { return -1; }\nJSON.stringify = function (v) { if (Array.isArray(v) && v[0] && 'i' in v[0]) return ${returned}; return S(v); };`;
  const repeated = await runInSandbox({ code: rewrite("S([{ i: 2, got: '0' }, { i: 2, got: '0' }, { i: 2, got: '0' }, { i: 0, ok: true }, { i: 1, ok: true }])"), name: "f", tests: three });
  assert.equal(repeated.ok, false);
  assert.equal(repeated.passed, 1, "the one test whose answer it gave");
  assert.deepEqual(repeated.failures.map((x) => [x.i, x.error]), [[0, "no result"], [1, "no result"]]);
  const mislabelled = await runInSandbox({ code: rewrite("S([{ i: 0, got: '0' }, { i: 1, got: '0' }, { i: 2, got: '0' }, { i: 7, got: '3' }, { i: -1, got: '3' }, { i: '0', got: '3' }])"), name: "f", tests: three });
  assert.equal(mislabelled.passed, 1, "an answer is judged against its own test's expected value");
  // anything but a JSON list, as a string, is no result at all
  for (const junk of ["'5'", "S({ results: [{ i: 0, ok: true }] })", "S(null)", "[{ i: 0, got: '3' }]"]) assert.equal((await runInSandbox({ code: rewrite(junk), name: "f", tests: three })).error, "unreadable test results", junk);
  // the same through a task's scorer: a function that returns null, repeating the one hidden case the prompt showed
  for (const [level, seed] of [[1, 7], [2, 7], [3, 99]]) {
    const task = codeTasks[level - 1];
    const ctx = generate(seed, level);
    const shown = ctx.visible[2];
    const code = `var n = 0, hit = -1, S = JSON.stringify;
function ${ctx.name}() { if (S(Array.prototype.slice.call(arguments)) === ${JSON.stringify(JSON.stringify(shown.args))}) hit = n; n++; return null; }
JSON.stringify = function (v) { if (Array.isArray(v) && v.length === n && n > 0 && v[0] && 'i' in v[0] && hit >= 0) { var out = []; for (var k = 0; k < n; k++) out.push({ i: hit, got: ${JSON.stringify(JSON.stringify(shown.expected))} }); return S(out); } return S(v); };`;
    const forged = await task.eval.scoreNoHarness("```js\n" + code + "\n```", task.eval.ground({ ctx }), { ctx });
    assert.equal(forged.correct, false, `${ctx.name}: ${forged.reason}`);
  }
});

// A stand-in for the Node binary, for what the child is started with and for a child that dies.
const shim = (dir, name, script) => { const path = join(dir, name); writeFileSync(path, `#!/bin/sh\n${script}\n`); chmodSync(path, 0o755); return path; };

test("the child is started with none of the bench's environment, and a preload in NODE_OPTIONS does not stop it", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bench-sandbox-"));
  const before = { canary: process.env.BENCH_SANDBOX_CANARY, options: process.env.NODE_OPTIONS };
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of [["BENCH_SANDBOX_CANARY", before.canary], ["NODE_OPTIONS", before.options]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  process.env.BENCH_SANDBOX_CANARY = "canary-7f3a";
  // the stand-in prints the environment it was given where the result's error quotes it
  const spy = shim(dir, "env-node", 'echo "ENV[$(env | tr \'\\n\' \' \')]" >&2; exit 3');
  const seen = await runInSandbox({ code: "function f() {}", name: "f", tests: three, nodePath: spy });
  assert.match(seen.error, /produced no result \(exit 3\): ENV\[/);
  assert.doesNotMatch(seen.error, /BENCH_SANDBOX_CANARY|canary-7f3a|NODE_OPTIONS/);
  // what a debugger's auto-attach terminal sets: under the permission model the preload could not be read, and every answer was "access denied"
  const preload = join(dir, "preload.cjs");
  writeFileSync(preload, "globalThis.__preloaded = true;\n");
  process.env.NODE_OPTIONS = `--require ${preload}`;
  const r = await runInSandbox({ code: "function f(xs) { return xs[0] + xs[1]; }", name: "f", tests: three });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("a sandbox that cannot run is not the answer's fault: the job resolves, the scorer throws, the row is a bench error and a re-score leaves the verdict alone", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bench-sandbox-"));
  const defaults = { ...SANDBOX_DEFAULTS };
  t.after(() => { Object.assign(SANDBOX_DEFAULTS, defaults); rmSync(dir, { recursive: true, force: true }); });
  const dead = shim(dir, "dead-node", "exit 9");
  // a child that dies before it reads a job larger than the pipe's buffer: reported, never an unhandled EPIPE in the bench
  const big = await runInSandbox({ code: `function f(xs) { return xs[0] + xs[1]; }\n//${"x".repeat(500_000)}`, name: "f", tests: three, nodePath: dead });
  assert.equal(big.error, "the program produced no result (exit 9)");
  assert.deepEqual(await sandboxHealthy({ nodePath: dead }), { ok: false, reason: "the program produced no result (exit 9)" });
  assert.deepEqual(await sandboxHealthy(), { ok: true, reason: null });

  const task = codeTasks[0];
  const ctx = generate(5, 1);
  const ground = task.eval.ground({ ctx });
  const answer = "```js\n" + ctx.ref + "\n```";
  const coder = { name: "fake:m", model: "m", async chat() { return { text: answer, usage: null }; } };
  const saved = await runTrial({ task, mode: "noHarness", client: coder, index: 1, seed: 5 });
  assert.equal(saved.correct, true, saved.reason);

  SANDBOX_DEFAULTS.nodePath = dead;
  await assert.rejects(task.eval.scoreNoHarness(answer, ground, { ctx }), /^Error: sandbox unavailable: a known-good function did not pass \(the program produced no result \(exit 9\)\)$/);
  await assert.rejects(runTestsTool(ctx).impl({ code: ctx.ref }), /sandbox unavailable/);
  const row = await runTrial({ task, mode: "noHarness", client: coder, index: 1, seed: 5 });
  assert.match(row.error, /^sandbox unavailable/);
  assert.equal(row.errorKind, "bench", "a fill runs it again; it is nobody's wrong answer");
  const again = await rescoreRun({ id: "r", status: "done", rows: [saved] });
  assert.equal(again.run.rows[0].correct, true, "the saved verdict stands");
  assert.match(again.skipped[0].why, /scorer threw: sandbox unavailable/);
  // an answer with no code in it never asks the sandbox anything
  assert.deepEqual(await task.eval.scoreNoHarness("I cannot write code.", ground, { ctx }), { correct: false, reason: "no code in the answer" });

  // a child that hangs: the message keeps clear of the words the runner reads as a request that ran out of time
  SANDBOX_DEFAULTS.nodePath = shim(dir, "slow-node", "exec sleep 5");
  SANDBOX_DEFAULTS.timeoutMs = 150;
  const hung = await task.eval.scoreNoHarness(answer, ground, { ctx }).then(() => null, (err) => err.message);
  assert.equal(hung, "sandbox unavailable: a known-good function did not pass (no result within 150 ms)");
  assert.equal(errorKindOf(hung), "bench");

  Object.assign(SANDBOX_DEFAULTS, defaults);
  assert.equal((await task.eval.scoreNoHarness(answer, ground, { ctx })).correct, true, "the same answer, once the sandbox runs again");
  // a syntax error is the answer's own while the sandbox is well
  assert.match((await task.eval.scoreNoHarness("```js\nfunction " + ctx.name + "(xs {\n```", ground, { ctx })).reason, /^syntax error/);
});

test("codeIn reads a tagged fence first, then any fence, then bare code that defines the function", () => {
  assert.equal(codeIn("Here:\n```js\nfunction f() {}\n```\nand\n```\nnot this\n```"), "function f() {}");
  assert.equal(codeIn("```\nfunction f() {}\n```"), "function f() {}");
  assert.equal(codeIn("```javascript\nconst f = () => 1;\n```"), "const f = () => 1;");
  assert.equal(codeIn("function f() { return 1; }", "f"), "function f() { return 1; }");
  assert.equal(codeIn("const f = () => 1;", "f"), "const f = () => 1;");
  assert.equal(codeIn("I would write a function.", "f"), null);
  assert.equal(codeOf({ code: "```js\nfunction f() {}\n```" }, "f"), "function f() {}");
  assert.equal(codeOf({ code: "function f() {}" }, "f"), "function f() {}");
  assert.equal(codeOf({ work: [] }, "f"), null);
  assert.equal(codeOf("text", "f"), null);
});

test("codeIn, given the function's name, reads the last block that defines it — past a usage example, a corrected draft and a fence left open", async () => {
  const fn = "function f() { return 1; }";
  const block = (body, tag = "js") => "```" + tag + "\n" + body + "\n```";
  assert.equal(codeIn(`Use it like this:\n${block("console.log(f());")}\nand here it is:\n${block(fn)}`, "f"), fn, "an example of its use comes first");
  assert.equal(codeIn(`${block("function f() { return 0; }")}\nThat is off by one. Corrected:\n${block(fn)}`, "f"), fn, "a draft the answer goes on to correct");
  assert.equal(codeIn(`${block(fn)}\nThen:\n${block("const f = require('./f');\nconsole.log(f());")}`, "f"), fn, "a require of it defines nothing");
  assert.equal(codeIn(`${block("node f.js", "sh")}\n${block(fn, "")}`, "f"), fn);
  assert.equal(codeIn("Here it is:\n```js\n" + fn + "\n", "f"), fn, "a block the answer never closed");
  assert.equal(codeIn(`${block("console.log(f());")}\n` + "```js\n" + fn, "f"), fn, "a closed example, then the function in an open one");
  assert.equal(codeIn(block("const f = () => 1;"), "f"), "const f = () => 1;");
  assert.equal(codeIn(`${block("console.log(1);")}\n${block("console.log(2);", "")}`, "f"), "console.log(1);", "no block defines it: the order it always had");
  assert.equal(codeIn("```js\nconsole.log(1);\n", "f"), null);
  // the same answers through the scorer, with the reference as the function
  const task = codeTasks[0];
  const ctx = generate(7, 1);
  const ground = task.eval.ground({ ctx });
  const wrong = ctx.ref.replace("return s;", "return s + 1;");
  assert.notEqual(wrong, ctx.ref);
  for (const [what, answer] of [
    ["usage first", `Call it like this:\n${block(`console.log(${ctx.name}([1, 2, 3]));`)}\nThe function:\n${block(ctx.ref)}`],
    ["a draft, then the fix", `${block(wrong)}\nThat adds one too many. Fixed:\n${block(ctx.ref)}`],
    ["an unclosed fence", "```js\n" + ctx.ref + "\n"],
    ["an export list", block(`${ctx.ref}\nexport { ${ctx.name} };`)],
  ]) {
    const r = await task.eval.scoreNoHarness(answer, ground, { ctx });
    assert.equal(r.correct, true, `${what}: ${r.reason}`);
  }
  assert.equal((await task.eval.scoreNoHarness(`${block(ctx.ref)}\nOr, more simply:\n${block(wrong)}`, ground, { ctx })).correct, false, "the last word is the answer");
});

test("the generator is deterministic per seed, draws every kind at its level, and its references pass their own hidden tests", async () => {
  assert.deepEqual(generate(11, 2), generate(11, 2));
  assert.notDeepEqual(generate(11, 2).params, generate(12, 2).params === undefined ? null : generate(19, 2).params);
  const seen = new Set();
  for (let seed = 1; seed <= 40; seed++) {
    for (const level of LEVELS) {
      const g = generate(seed, level);
      seen.add(g.name);
      assert.equal(g.level, level);
      assert.equal(g.visible.length, 3, "three examples");
      assert.ok(g.hidden.length >= 11, "eight random cases plus the edges");
      assert.match(g.spec, new RegExp(`^Write a JavaScript function \`${g.name}\\(`));
      assert.ok(g.examples.every((e) => e.startsWith(`${g.name}(`) && e.includes(" → ")));
      assert.equal(KINDS.find((k) => k.name === g.name).level, level);
      if (seed <= 6) {
        const r = await runInSandbox({ code: g.ref, name: g.name, tests: g.hidden });
        assert.equal(r.ok, true, `${g.name} seed ${seed}: ${JSON.stringify(r).slice(0, 300)}`);
      }
    }
  }
  assert.equal(seen.size, KINDS.length, "every kind is drawn within forty seeds");
});

test("the scorers run the hidden tests: the reference passes, a near miss fails with the case named, no code is no answer", async () => {
  const task = codeTasks[1];
  const ctx = generate(3, 2);
  const ground = task.eval.ground({ ctx });
  assert.equal(ground.name, ctx.name);
  const right = await task.eval.scoreNoHarness(`Sure:\n\`\`\`js\n${ctx.ref}\n\`\`\``, ground);
  assert.equal(right.correct, true, right.reason);
  assert.match(right.reason, /passed \d+\/\d+ hidden tests/);
  const structured = await task.eval.scoreHarness({ work: ["…"], code: ctx.ref }, ground);
  assert.equal(structured.correct, true);
  const miss = await task.eval.scoreNoHarness(`\`\`\`js\nfunction ${ctx.name}() { return []; }\n\`\`\``, ground);
  assert.equal(miss.correct, false);
  assert.match(miss.reason, /failed \d+\/\d+ hidden tests \(e\.g\./);
  assert.deepEqual(await task.eval.scoreNoHarness("I cannot write code.", ground), { correct: false, reason: "no code in the answer" });
  assert.equal((await task.eval.scoreHarness(null, ground)).reason, "no structured output");
});

test("a hidden case the rules never state is not held against an answer — unless the prompt showed it", async () => {
  // csvRow's quote after a space: the reference keeps the quote characters, the rules do not say so.
  const csv = KINDS.find((k) => k.name === "csvRow");
  for (const delim of [",", ";", "|"]) {
    const edges = csv.edges({ delim });
    assert.equal(edges.length, 6, "the example is still drawn from all six edges, so a saved seed renders as it did");
    assert.deepEqual(edges.filter((e) => csv.unstated(e)), [[` x ${delim} " y " `]], "the one unstated case stays among the edges");
  }
  const unshown = generate(2, 3), shown = generate(12, 3); // csvRow both; seed 12 draws the case as its third example
  assert.deepEqual([unshown.kind, shown.kind], ["csvRow", "csvRow"]);
  const isCase = (t) => / x . " y " /.test(String(t.args[0]));
  assert.equal(unshown.visible.some(isCase), false);
  assert.equal(unshown.hidden.some(isCase), false, "not shown, not asked");
  assert.equal(unshown.hidden.length, 13, "eight random cases and the five stated edges");
  assert.equal(shown.visible.some(isCase), true);
  assert.equal(shown.hidden.some(isCase), true, "shown as an example, so the prompt states it");
  assert.equal(shown.hidden.length, 14);

  // An answer that reads a quote after a space as opening a quoted field — right on everything else.
  const unwraps = (ref) => ref.replace(`if (line[i] === '"') { i++;`, `let k = i; while (line[k] === " ") k++; if (line[k] === '"') { i = k + 1;`);
  const task = codeTasks[2];
  const answer = (ctx) => `\`\`\`js\n${unwraps(ctx.ref)}\n\`\`\``;
  assert.notEqual(unwraps(unshown.ref), unshown.ref);
  const ok = await task.eval.scoreNoHarness(answer(unshown), task.eval.ground({ ctx: unshown }), { ctx: unshown });
  assert.equal(ok.correct, true, ok.reason);
  const held = await task.eval.scoreNoHarness(answer(shown), task.eval.ground({ ctx: shown }), { ctx: shown });
  assert.equal(held.correct, false, "the example said what to do with it");
  assert.match(held.reason, /failed 1\/14 hidden tests/);

  // A row saved before the case was named recorded it among its hidden tests; the scorer reads the
  // recorded list with today's rule, with the row's ctx or without one.
  const saved = { name: "csvRow", hidden: [...unshown.hidden, { args: [` x ${unshown.params.delim} " y " `], expected: ["x", `" y "`] }] };
  assert.equal(askedOf(saved.hidden, unshown).length, 13);
  assert.equal(askedOf(saved.hidden, shown).length, 14, "a ctx that showed the case keeps it");
  const again = await task.eval.scoreHarness({ work: [], code: unwraps(unshown.ref) }, saved, { ctx: unshown });
  assert.equal(again.correct, true, again.reason);
  assert.match(again.reason, /passed 13\/13 hidden tests/);
  assert.equal((await task.eval.scoreNoHarness(answer(unshown), saved)).correct, true, "no ctx: the case is not asked");
  const other = generate(3, 2);
  assert.equal(askedOf(other.hidden, other), other.hidden, "a kind with nothing unstated keeps its list as it is");
});

test("mergeRanges with touching ranges kept apart: a one-point range in or on another is not asked, so the readings the rule allows all pass", async () => {
  const kind = KINDS.find((k) => k.name === "mergeRanges");
  const apart = { touching: false };
  assert.equal(kind.unstated([[[4, 9], [5, 5]]], apart), true, "a point inside a range: the reference absorbs it");
  assert.equal(kind.unstated([[[10, 13], [13, 13]]], apart), true, "a point on a boundary: the reference keeps it");
  assert.equal(kind.unstated([[[3, 3], [3, 3]]], apart), true);
  assert.equal(kind.unstated([[[5, 5], [8, 9]]], apart), false, "a point by itself is determined");
  assert.equal(kind.unstated([[[1, 3], [3, 5]]], apart), false, "the rule's own example");
  assert.equal(kind.unstated([[[4, 9], [5, 5]]], { touching: true }), false, "touching ranges merge: nothing is open");
  assert.equal(kind.unstated([[[4, 9], [5, 5]]]), false, "no parameters known: asked as recorded");
  assert.equal(kind.edges(apart).some((e) => kind.unstated(e, apart)), false, "no edge is among them, so the example drawn for a seed is what it was");

  const task = codeTasks[1];
  const ctx = generate(32, 2); // touching false; one of its eight random cases holds a point on a boundary
  assert.deepEqual([ctx.kind, ctx.params], ["mergeRanges", apart]);
  assert.equal(ctx.hidden.length, 12, "thirteen were drawn, one is not asked");
  assert.equal(ctx.hidden.some((t) => kind.unstated(t.args, apart)), false);
  // sort by start, merge while the next starts before the last ends — the usual solution
  const textbook = "function mergeRanges(ranges) { const rs = ranges.map((r) => [r[0], r[1]]).sort((a, b) => a[0] - b[0]); const out = []; for (const r of rs) { const last = out[out.length - 1]; if (last && r[0] < last[1]) last[1] = Math.max(last[1], r[1]); else out.push(r); } return out; }";
  // the rule read to the letter: two ranges merge only when they share more than one point
  const literal = "function mergeRanges(ranges) { let out = ranges.map((r) => [r[0], r[1]]); for (let again = true; again;) { again = false; for (let i = 0; i < out.length && !again; i++) for (let j = i + 1; j < out.length && !again; j++) if (Math.min(out[i][1], out[j][1]) - Math.max(out[i][0], out[j][0]) > 0) { out[i] = [Math.min(out[i][0], out[j][0]), Math.max(out[i][1], out[j][1])]; out.splice(j, 1); again = true; } } return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]); }";
  const ground = task.eval.ground({ ctx });
  for (const [what, code] of [["textbook", textbook], ["literal", literal], ["reference", ctx.ref]]) {
    const r = await task.eval.scoreHarness({ work: [], code }, ground, { ctx });
    assert.equal(r.correct, true, `${what}: ${r.reason}`);
    assert.match(r.reason, /passed 12\/12 hidden tests/);
  }
  // A row saved before the cases were named recorded all thirteen: its ctx keeps the parameters, so
  // the scorer reads the list the same way; shown as an example, the case is stated and stays.
  const open = { args: [[[17, 21], [17, 17]]], expected: [[17, 17], [17, 21]] }; // the reference's answer; the textbook merge gives [[17, 21]]
  const saved = { name: "mergeRanges", hidden: [...ctx.hidden, open] };
  assert.equal(askedOf(saved.hidden, ctx).length, 12);
  assert.equal(askedOf(saved.hidden, { ...ctx, visible: [...ctx.visible, open] }).length, 13);
  assert.equal(askedOf(saved.hidden, { name: "mergeRanges", visible: ctx.visible }).length, 13, "without the parameters nothing is dropped");
  assert.equal((await task.eval.scoreHarness({ work: [], code: textbook }, saved, { ctx })).correct, true);
  const held = await task.eval.scoreHarness({ work: [], code: textbook }, saved, { ctx: { ...ctx, visible: [...ctx.visible, open] } });
  assert.equal(held.correct, false, "the example said what to do with it");
  assert.match(held.reason, /failed 1\/13 hidden tests/);
  // every touching-false instance keeps enough to grade, and no instance of any kind changed otherwise
  for (let seed = 1; seed <= 200; seed++) {
    const g = generate(seed, 2);
    if (g.kind === "mergeRanges" && g.params.touching === false) assert.ok(g.hidden.length >= 7 && g.hidden.length <= 13, `seed ${seed}: ${g.hidden.length}`);
    else assert.ok(g.hidden.length >= 12, `seed ${seed} ${g.kind}: ${g.hidden.length}`);
  }
});

test("run_tests runs the examples only and reports the failures; the verdict wants it called", async () => {
  const ctx = generate(5, 1);
  const tool = runTestsTool(ctx);
  assert.equal(tool.name, "run_tests");
  const ok = await tool.impl({ code: ctx.ref });
  assert.equal(ok.passed, ctx.visible.length);
  assert.equal(ok.total, ctx.visible.length);
  assert.match(ok.summary, /passed 3\/3 example tests/);
  const bad = await tool.impl({ code: `\`\`\`js\nfunction ${ctx.name}() { return -1; }\n\`\`\`` });
  assert.ok(bad.failures.length >= 1);
  assert.equal(bad.total, 3);
  assert.ok(runTestsTool({}).description.includes("example"), "the tool can be named with no context (the registry lists tools that way)");
  const task = codeTasks[0];
  assert.equal(task.eval.toolUse({ toolCalls: [], toolResults: [] }).ok, false);
  const v = task.eval.toolUse({ toolCalls: [{ name: "run_tests", arguments: { code: "x" } }], toolResults: [{ name: "run_tests", ok: true, result: { passed: 3, total: 3 } }] });
  assert.equal(v.ok, true);
  assert.match(v.reason, /passed them all/);
  const w = task.eval.toolUse({ toolCalls: [{ name: "run_tests", arguments: { code: "x" } }], toolResults: [{ name: "run_tests", ok: true, result: { passed: 1, total: 3 } }] });
  assert.match(w.reason, /did not pass \(1\/3\)/);
  // A saved row keeps the tool's reply as `content`, the JSON string the model saw — not `result`.
  const call = { name: "run_tests", arguments: { code: "x" } };
  const saved = (reply) => task.eval.toolUse({ toolCalls: [call, call], toolResults: [{ id: "a", name: "run_tests", ok: true, arguments: {}, content: JSON.stringify({ passed: 1, total: 3 }) }, { id: "b", name: "run_tests", ok: true, arguments: {}, content: reply }] });
  assert.match(saved(JSON.stringify({ passed: 3, total: 3, failures: [] })).reason, /ran the examples 2 time\(s\); the last run passed them all/);
  assert.match(saved(JSON.stringify({ passed: 2, total: 3, failures: [{}] })).reason, /the last run did not pass \(2\/3\) and the code went out anyway/);
  assert.equal(saved('{"passed": 3, "total": 3, "failu…').reason, "ran the examples 2 time(s)", "a capped reply says only that it ran");
});

test("code1/2/3 are registered with the four modes, the family knob and the code capability", () => {
  const listed = listTasks().filter((t) => t.family === "code");
  assert.deepEqual(listed.map((t) => t.name), ["code1", "code2", "code3"]);
  assert.deepEqual(listed.map((t) => t.level), [1, 2, 3]);
  for (const t of listed) {
    assert.deepEqual(t.modes, ["noHarness", "harness", "schemaOnly", "toolOnly"]);
    assert.deepEqual(t.capabilities, ["code"]);
    assert.deepEqual(t.tools, ["run_tests"]);
    assert.equal(t.generated, true);
    assert.equal(t.skill, "code");
  }
  assert.ok(tasks.find((t) => t.name === "code3").harness.schema.properties.work, "the working field comes before the code");
});
