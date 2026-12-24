import { test } from "node:test";
import assert from "node:assert/strict";

import { parseGate, normalizeGate, parseGateFile, gatesFromArgs, evaluateGates, combineVerdicts, describeGates, gateRun, describeRunGates, gateNames } from "../src/gates.js";
import { suiteArgs, SUITES } from "../src/suites.js";
import { runMatrix } from "../src/runner.js";
import { tasks } from "../src/tasks/registry.js";

const names = { tasks: ["health", "restock6"], capabilities: ["tool-use", "arithmetic"], families: ["restock", "wordmath"] };

test("parseGate reads the grammar and resolves the subject: capability, task, family level, breaking point, overall, counts", () => {
  assert.deepEqual(parseGate("tool-use>=80", names), { kind: "capability", subject: "tool-use", level: null, mode: "harness", op: ">=", value: 80, label: "tool-use@harness >= 80%" });
  assert.equal(parseGate("tool-use @ toolOnly >= 75 %", names).mode, "toolOnly");
  assert.equal(parseGate("health>=100", names).kind, "task");
  assert.deepEqual(parseGate("restock:6 >= 50", names), { kind: "family", subject: "restock", level: 6, mode: "harness", op: ">=", value: 50, label: "restock:6@harness >= 50%" });
  assert.deepEqual(parseGate("break:restock>=12", names), { kind: "break", subject: "restock", level: null, mode: "harness", op: ">=", value: 12, label: "break:restock@harness >= 12" });
  assert.equal(parseGate("overall@noHarness>=40", names).kind, "overall");
  assert.deepEqual(parseGate("errors<=0", names), { kind: "errors", subject: "errors", level: null, mode: null, op: "<=", value: 0, label: "errors <= 0" });
  assert.equal(parseGate("errors@harness=0", names).mode, "harness", "= reads as the count's <=");
  assert.equal(parseGate("regressions<=0", names).kind, "regressions");
  assert.equal(parseGate("anything>=1").kind, "capability", "with no names to check against, a bare word is a capability");
  assert.throws(() => parseGate("nope>=1", names), /unknown gate subject "nope"/);
  assert.throws(() => parseGate("tally:20>=1", names), /unknown family "tally"/);
  assert.throws(() => parseGate("tool-use>80", names), /inclusive/);
  assert.throws(() => parseGate("tool-use<=80", names), /rate to reach/);
  assert.throws(() => parseGate("errors>=1", names), /count to stay under/);
  assert.throws(() => parseGate("tool-use@nomode>=1", names), /unknown mode/);
  assert.throws(() => parseGate("tool-use", names), /cannot read gate/);
});

test("a gate file takes objects or strings, a default mode and minTrials; the command line adds to it", () => {
  const file = parseGateFile(JSON.stringify({ name: "n", minTrials: 4, mode: "toolOnly", strict: true, gates: [
    { capability: "tool-use", min: 80 }, { task: "health", min: 100, mode: "harness" }, { family: "restock", level: 6, min: 50 },
    { family: "restock", noBreakBelow: 12 }, { overall: true, min: 70 }, { errors: 0 }, { regressions: { max: 1 } }, "arithmetic >= 75",
  ] }), names);
  assert.equal(file.name, "n"); assert.equal(file.minTrials, 4); assert.equal(file.strict, true);
  assert.deepEqual(file.gates.map((g) => g.label), ["tool-use@toolOnly >= 80%", "health@harness >= 100%", "restock:6@toolOnly >= 50%", "break:restock@toolOnly >= 12", "overall@toolOnly >= 70%", "errors <= 0", "regressions <= 1", "arithmetic@toolOnly >= 75%"]);
  assert.deepEqual(parseGateFile("[\"tool-use>=1\"]", names).gates.map((g) => g.label), ["tool-use@harness >= 1%"], "a bare array works too");
  assert.throws(() => parseGateFile("{", names), /not JSON/);
  assert.throws(() => parseGateFile("{}", names), /"gates" array/);
  assert.throws(() => normalizeGate({ capability: "tool-use" }, names), /needs "min"/);
  assert.throws(() => normalizeGate({ potato: 1 }, names), /cannot read gate/);
  const fromArgs = gatesFromArgs({ gate: ["overall>=70", "errors<=0"], strict: false, minTrials: 2 }, names);
  assert.deepEqual(fromArgs.gates.map((g) => g.label), ["overall@harness >= 70%", "errors <= 0"]);
  assert.equal(fromArgs.minTrials, 2); assert.equal(fromArgs.file, null);
  assert.equal(gatesFromArgs({ gate: ["overall>=70"] }, names, { fallbackMinTrials: 4 }).minTrials, 4, "the run's trials per cell is the floor when nothing says otherwise");
  assert.equal(gatesFromArgs({ gate: ["overall>=70"] }, names).minTrials, 1);
  assert.equal(parseGateFile("[\"tool-use>=1\"]", names).minTrials, null, "a file without minTrials leaves the floor to the run");
  assert.throws(() => gatesFromArgs({ gates: "/no/such/file.json" }, names), /cannot read gate file/);
  const real = gateNames(tasks);
  assert.ok(real.capabilities.includes("tool-use") && real.tasks.includes("restock6") && real.families.includes("restock"));
  const nightly = gatesFromArgs({ gates: new URL("../gates/nightly.json", import.meta.url).pathname }, real);
  assert.equal(nightly.name, "nightly"); assert.equal(nightly.minTrials, 4); assert.ok(nightly.gates.length >= 10);
});

const capabilitiesOf = { health: ["tool-use"], wordmath4: ["arithmetic"], restock3: ["multi-step"], restock6: ["multi-step"], restock12: ["multi-step"] };
const levelsOf = { restock3: { family: "restock", level: 3 }, restock6: { family: "restock", level: 6 }, restock12: { family: "restock", level: 12 } };
const row = (task, correct, i, over = {}) => ({ task, mode: "harness", client: "c", index: i, correct, error: null, reason: correct ? "ok" : "no", ...over });
const many = (task, n, k, over) => Array.from({ length: n }, (_, i) => row(task, i < k, i + 1, over));

test("evaluateGates: pass on the rate, fail when the band tops out under the bar, inconclusive in between, incomplete below minTrials", () => {
  const rows = [...many("health", 16, 14), ...many("wordmath4", 16, 9), ...many("restock6", 8, 5), ...many("restock3", 4, 4), ...many("restock12", 4, 0)];
  const g = (s) => parseGate(s, { tasks: Object.keys(capabilitiesOf), capabilities: ["tool-use", "arithmetic", "multi-step"], families: ["restock"] });
  const r = evaluateGates([g("tool-use>=80"), g("arithmetic>=90"), g("multi-step>=75"), g("health>=100"), g("restock:6>=50"), g("restock:12>=50"), g("break:restock>=12"), g("break:restock>=30"), g("overall>=50"), g("errors<=0")], { rows, capabilitiesOf, levelsOf, minTrials: 4 });
  const by = Object.fromEntries(r.results.map((x) => [x.label, x]));
  assert.equal(by["tool-use@harness >= 80%"].verdict, "pass");
  assert.equal(by["tool-use@harness >= 80%"].pct, 87.5);
  assert.equal(by["arithmetic@harness >= 90%"].verdict, "fail", "9/16 has a band that tops out well under 90");
  assert.match(by["arithmetic@harness >= 90%"].reason, /tops out under 90%/);
  assert.equal(by["multi-step@harness >= 75%"].verdict, "inconclusive", "9/16 against 75: the band reaches the bar");
  assert.equal(by["health@harness >= 100%"].verdict, "fail", "14/16 cannot be 100%");
  assert.equal(by["restock:6@harness >= 50%"].verdict, "pass");
  assert.equal(by["restock:12@harness >= 50%"].verdict, "fail", "0/4 has a band under 50");
  assert.equal(by["break:restock@harness >= 12"].verdict, "pass", "it breaks at 12, not below");
  assert.match(by["break:restock@harness >= 12"].reason, /breaks at 12/);
  assert.equal(by["break:restock@harness >= 30"].verdict, "fail");
  assert.equal(by["overall@harness >= 50%"].verdict, "pass");
  assert.equal(by["errors <= 0"].verdict, "pass");
  assert.equal(r.verdict, "fail"); assert.equal(r.exitCode, 1);
  assert.deepEqual(r.counts, { pass: 5, fail: 4, inconclusive: 1, incomplete: 0 });

  // Too few trials: incomplete, exit 2; error rows leave the rates and feed the errors gate; cancelled rows count for nothing.
  const thin = evaluateGates([g("tool-use>=80"), g("errors<=0")], { rows: [...many("health", 2, 2), row("health", false, 3, { error: "HTTP 500", reason: "exception" }), row("health", false, 4, { error: "cancelled before completing", reason: "cancelled" })], capabilitiesOf, levelsOf, minTrials: 4 });
  assert.equal(thin.results[0].verdict, "incomplete"); assert.match(thin.results[0].reason, /2 trial\(s\), the gate needs 4/);
  assert.equal(thin.results[1].verdict, "fail"); assert.match(thin.results[1].reason, /1 error row\(s\) of 3/);
  assert.equal(thin.trials, 3); assert.equal(thin.cancelled, 1);
  assert.equal(thin.verdict, "fail", "a failure outranks an incomplete gate");
  assert.equal(evaluateGates([g("tool-use>=80")], { rows: [], capabilitiesOf, levelsOf }).exitCode, 2);
  // Strict: inconclusive becomes a failure at the top level only.
  const strict = evaluateGates([g("multi-step>=75")], { rows, capabilitiesOf, levelsOf, minTrials: 4, strict: true });
  assert.equal(strict.results[0].verdict, "inconclusive"); assert.equal(strict.verdict, "fail"); assert.equal(strict.exitCode, 1);
  assert.match(describeGates(strict, { client: "c" }), /gates for c: FAIL \(strict: inconclusive counts as a failure\)/);
  // The regressions gate reads the count it is handed, and is incomplete without one.
  assert.equal(evaluateGates([g("regressions<=0")], { rows, regressions: { flags: 2, compared: 6, detail: "tool-use@harness 90%→60%" } }).results[0].verdict, "fail");
  assert.equal(evaluateGates([g("regressions<=0")], { rows, regressions: { flags: 0, compared: 3 } }).verdict, "pass");
  assert.equal(evaluateGates([g("regressions<=0")], { rows }).verdict, "incomplete");
  // Modes are honoured: a noHarness gate sees only noHarness rows.
  const modes = evaluateGates([g("overall@noHarness>=50")], { rows: [...many("health", 4, 4), ...many("health", 4, 0, { mode: "noHarness" })], capabilitiesOf, levelsOf, minTrials: 4 });
  assert.equal(modes.results[0].verdict, "fail");
  assert.deepEqual(combineVerdicts(["pass", "inconclusive"]), { verdict: "inconclusive", exitCode: 0 });
  assert.deepEqual(combineVerdicts(["incomplete", "inconclusive"]), { verdict: "incomplete", exitCode: 2 });
  assert.deepEqual(combineVerdicts([]), { verdict: "pass", exitCode: 0 });
});

test("describeGates and gateRun: one block per client, marks per verdict, the run's verdict is the worst client's", async () => {
  const rows = [...many("health", 8, 8), ...many("health", 8, 2, { client: "d" })];
  const g = [parseGate("tool-use>=80"), parseGate("regressions<=0")];
  const run = { config: { clients: ["c", "d"] }, rows };
  const seen = [];
  const res = await gateRun(run, { gates: g, minTrials: 4, capabilitiesOf, levelsOf, regressionsFor: async (client) => { seen.push(client); return client === "c" ? { flags: 0, compared: 2 } : { flags: 1, compared: 2, detail: "tool-use@harness 80%→25%" }; } });
  assert.deepEqual(seen, ["c", "d"]);
  assert.equal(res.byClient.c.verdict, "pass");
  assert.equal(res.byClient.d.verdict, "fail");
  assert.equal(res.verdict, "fail"); assert.equal(res.exitCode, 1);
  assert.deepEqual(res.specs, ["tool-use@harness >= 80%", "regressions <= 0"]);
  const text = describeRunGates(res);
  assert.match(text, /gates for c: PASS — 2 pass, 0 fail, 0 inconclusive, 0 incomplete over 8 trial\(s\)\n  ✓ tool-use@harness >= 80%  8\/8 = 100% \(band/);
  assert.match(text, /gates for d: FAIL[\s\S]*✗ tool-use@harness >= 80%  2\/8 = 25%: the band[\s\S]*✗ regressions <= 0\s+1 flag\(s\) over 2 comparison\(s\) — tool-use@harness 80%→25%/);
  assert.match(text, /verdict: FAIL \(exit 1\)$/);
  const one = await gateRun(run, { gates: [parseGate("tool-use>=80")], clients: ["c"], capabilitiesOf, levelsOf });
  assert.deepEqual(Object.keys(one.byClient), ["c"]);
  assert.equal(one.verdict, "pass");
});

test("the nightly suite carries a time box and the gate file unless the command line gives its own", () => {
  assert.ok(SUITES.nightly);
  const argv = suiteArgs("nightly", ["--clients", "vllm:ckpt"]);
  const at = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(at("--time-box"), String(SUITES.nightly.timeBox));
  assert.match(at("--gates"), /gates[\\/]nightly\.json$/);
  const own = suiteArgs("nightly", ["--clients", "vllm:ckpt", "--time-box", "5", "--gate", "overall>=1"]);
  assert.equal(own.filter((a) => a === "--time-box").length, 1); assert.equal(at.call(null, "--time-box"), String(SUITES.nightly.timeBox));
  assert.equal(own[own.indexOf("--time-box") + 1], "5");
  assert.ok(!own.includes("--gates"), "a --gate on the command line replaces the file");
  assert.ok(!suiteArgs("smoke", []).includes("--time-box"), "the other presets are unchanged");
});

test("a time box aborts the matrix: what completed is returned, the rest is cancelled or never started", async () => {
  const task = { name: "slow", capabilities: ["tool-use"], noHarness: { prompt: "p" }, eval: { ground: 1, scoreNoHarness: () => ({ correct: true, reason: "ok" }) } };
  const client = { name: "c", model: "m", async chat(_m, _t, { signal }) { await new Promise((res, rej) => { const t = setTimeout(res, 40); signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }, { once: true }); }); return { text: "1", toolCalls: [], finishReason: "stop", usage: null }; } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  const r = await runMatrix({ tasks: [task], modes: ["noHarness"], clients: [client], count: 20, parallel: 1, signal: controller.signal });
  clearTimeout(timer);
  const done = r.rows.filter((x) => !x.error);
  assert.ok(done.length >= 1 && done.length < 20, `completed ${done.length} of 20`);
  assert.ok(r.rows.every((x) => !x.error || x.reason === "cancelled"));
  const gated = evaluateGates([parseGate("tool-use>=50")], { rows: r.rows, capabilitiesOf: { slow: ["tool-use"] }, minTrials: 20 });
  assert.equal(gated.verdict, "incomplete"); assert.equal(gated.exitCode, 2);
});

test("a gate command with no gate in it is an error, not a pass", () => {
  assert.throws(() => gatesFromArgs({ gate: [""] }, names), /--gate needs a spec/, "an unset variable in a CI step");
  assert.throws(() => gatesFromArgs({ gate: [undefined] }, names), /--gate needs a spec/, "--gate with nothing after it");
  assert.throws(() => gatesFromArgs({ gate: ["overall>=70", "  "] }, names), /--gate needs a spec/, "one blank spec among good ones");
  assert.throws(() => gatesFromArgs({}, names), /no gates to evaluate/);
  assert.throws(() => gatesFromArgs({ gate: [] }, names), /no gates to evaluate/);
  assert.throws(() => parseGateFile(JSON.stringify({ name: "empty", gates: [] }), names), /no gates/);
  assert.throws(() => parseGateFile("[]", names), /no gates/);
  assert.equal(gatesFromArgs({ gate: "overall>=70" }, names).gates.length, 1, "a single spec, not in a list, still reads");
  assert.equal(gatesFromArgs({ gate: null, gates: new URL("../gates/nightly.json", import.meta.url).pathname }, gateNames(tasks)).name, "nightly", "a file alone is enough");
});

test("a gate cannot name a level no task is registered at, or a rate over 100", () => {
  const real = gateNames(tasks);
  assert.deepEqual(real.levels.restock, [3, 6, 12, 30]);
  assert.throws(() => parseGate("restock:7 >= 50", real), /unknown level 7 of family "restock" in gate \(known: 3, 6, 12, 30\)/);
  assert.throws(() => normalizeGate({ family: "restock", level: 7, min: 50 }, real), /unknown level 7/);
  assert.equal(parseGate("restock:6 >= 50", real).level, 6);
  assert.equal(parseGate("restock:7 >= 50", names).level, 7, "names without levels (the older shape) check the family only");
  assert.throws(() => parseGate("overall >= 120", real), /at most 100/);
  assert.throws(() => normalizeGate({ capability: "tool-use", min: 101 }, real), /at most 100/);
  assert.equal(parseGate("overall >= 100", real).value, 100);
  assert.equal(parseGate("break:restock >= 300", real).value, 300, "a breaking point is a level, not a rate");
  assert.equal(parseGate("errors <= 250", real).value, 250, "and a count is a count");
});

test("a rate exactly on the bar passes: the bar is met in whole trials, not in floating point", () => {
  const g = (s) => parseGate(s);
  for (const [k, n, bar] of [[57, 100, 57], [29, 50, 58], [29, 100, 29], [58, 100, 58], [87, 150, 58], [114, 200, 57]]) {
    const r = evaluateGates([g(`overall>=${bar}`)], { rows: many("health", n, k), strict: true });
    assert.equal(r.results[0].verdict, "pass", `${k}/${n} against ${bar}`);
    assert.equal(r.exitCode, 0);
  }
  assert.equal(evaluateGates([g("overall>=57")], { rows: many("health", 100, 56) }).results[0].verdict, "inconclusive", "one trial short is still short");
  assert.equal(evaluateGates([g("overall>=87.5")], { rows: many("health", 16, 14) }).results[0].verdict, "pass", "a fractional bar met exactly");
});

test("the break gate is unjudged while a level under the bar has too few scored trials to break", () => {
  const all = { ...levelsOf, restock30: { family: "restock", level: 30 } };
  const g = parseGate("break:restock>=12");
  const judge = (rows, minTrials = 4) => evaluateGates([g, parseGate("restock:6>=50")], { rows, capabilitiesOf, levelsOf: all, minTrials }).results;
  const timedOut = (task) => many(task, 4, 0, { error: "request timed out", errorKind: "timeout", reason: "exception" });
  // Level 6 lost every trial: it has no point on the curve at all.
  let [brk, lvl] = judge([...many("restock3", 4, 4), ...timedOut("restock6"), ...timedOut("restock12")]);
  assert.equal(brk.verdict, "incomplete");
  assert.match(brk.reason, /not judged below 12 — level 6: 0 scored of 4 needed \(3: 4\/4\)/);
  assert.equal(lvl.verdict, "incomplete", "as the rate gate on the same rows says");
  // Level 6 cut to three trials: 0/3 tops out at 56 %, so it could not have broken whatever it scored.
  [brk] = judge([...many("restock3", 4, 4), ...many("restock6", 3, 0), ...many("restock12", 3, 0)]);
  assert.equal(brk.verdict, "incomplete");
  assert.match(brk.reason, /level 6: 3 scored of 4 needed/);
  assert.doesNotMatch(brk.reason, /level 12/, "levels at or over the bar are not this gate's business");
  // The same with minTrials 1 or 2: four is still the fewest trials a level can break on.
  assert.equal(judge([...many("restock3", 2, 2), ...many("restock6", 2, 2)], 2)[0].verdict, "incomplete");
  // A run that left a lower level out is unjudged too — it says nothing about that level.
  assert.match(judge([...many("restock6", 4, 4), ...many("restock12", 4, 4)])[0].reason, /level 3: 0 scored of 4 needed/);
  // Every level under the bar judged: pass, with or without a breaking point at or over it.
  assert.equal(judge([...many("restock3", 4, 4), ...many("restock6", 4, 3)])[0].verdict, "pass");
  assert.match(judge([...many("restock3", 4, 4), ...many("restock6", 4, 3), ...many("restock12", 4, 0)])[0].reason, /^breaks at 12/);
  // A break under the bar is a failure on the evidence there is, whatever else is missing.
  [brk] = judge([...many("restock3", 4, 0), ...timedOut("restock6")]);
  assert.equal(brk.verdict, "fail");
  assert.match(brk.reason, /breaks at 3, under 12/);
  // A higher floor from the gate file applies to the levels as it does to the rates.
  assert.match(judge([...many("restock3", 8, 8), ...many("restock6", 4, 4)], 8)[0].reason, /level 6: 4 scored of 8 needed/);
});

test("overall is the bench's own tasks: a public anchor's rows are set aside, and the reason says so", () => {
  const caps = { ...capabilitiesOf, gsm8k: ["public:arithmetic"] };
  const g = [parseGate("overall>=70")];
  const own = many("health", 4, 4);
  const pooled = evaluateGates(g, { rows: [...own, ...many("gsm8k", 8, 0, { source: "public" })], capabilitiesOf: caps, minTrials: 4 }).results[0];
  assert.deepEqual([pooled.verdict, pooled.correct, pooled.runs], ["pass", 4, 4]);
  assert.match(pooled.reason, /^4\/4 = 100% .* — 8 public-anchor trial\(s\) set aside$/);
  // A row saved before `source` was recorded is known by its task's capabilities.
  assert.equal(evaluateGates(g, { rows: [...own, ...many("gsm8k", 8, 0)], capabilitiesOf: caps, minTrials: 4 }).results[0].runs, 4);
  // The anchors keep their own gates: a public capability is still a capability.
  assert.equal(evaluateGates([parseGate("public:arithmetic>=50")], { rows: many("gsm8k", 8, 0, { source: "public" }), capabilitiesOf: caps, minTrials: 4 }).results[0].verdict, "fail");
  assert.doesNotMatch(evaluateGates(g, { rows: own, capabilitiesOf: caps }).results[0].reason, /set aside/);
  assert.match(evaluateGates(g, { rows: many("gsm8k", 8, 8, { source: "public" }), capabilitiesOf: caps, minTrials: 4 }).results[0].reason, /^no trials in this run — 8 public-anchor/);
});

test("gateRun asks for the regressions of the run in hand, not of whatever the client ran last", async () => {
  const asked = [];
  const run = { id: "20260901T000000-aaaa", createdAt: "2026-09-01T00:00:00.000Z", config: { clients: ["c"] }, rows: many("health", 4, 4) };
  await gateRun(run, { gates: [parseGate("regressions<=0")], regressionsFor: async (client, about) => { asked.push([client, about]); return { flags: 0, compared: 0 }; } });
  assert.deepEqual(asked, [["c", { runId: "20260901T000000-aaaa", upTo: "2026-09-01T00:00:00.000Z" }]]);
});

// A run started with `--task wordmath9` could not be gated on the task it ran: the names a gate may
// use were the registered tasks, and the refusal said "not a task" of one the registry resolves
// (2026-12-23). A task gate now takes any name the caller's `resolves` knows; a family:level gate
// stays on the registered levels, as the documents say.
test("a task gate may name a level the registry mints on demand; a family:level gate stays on the registered levels", async () => {
  const { getTask } = await import("../src/tasks/registry.js");
  const registered = gateNames(tasks);
  const real = { ...registered, resolves: (name) => { try { return !!getTask(name); } catch { return false; } } };
  assert.throws(() => parseGate("wordmath9 >= 50", registered), /unknown gate subject "wordmath9"/, "without `resolves`, the registered names only");
  assert.deepEqual(parseGate("wordmath9@noHarness >= 50", real), { kind: "task", subject: "wordmath9", level: null, mode: "noHarness", op: ">=", value: 50, label: "wordmath9@noHarness >= 50%" });
  assert.equal(parseGate("needle64k >= 50", real).kind, "task");
  assert.equal(normalizeGate({ task: "wordmath9", min: 50 }, real).kind, "task", "in a gate file too");
  assert.equal(parseGate("wordmath6 >= 50", real).kind, "task", "a registered one as before");
  assert.equal(parseGate("arithmetic >= 50", real).kind, "capability");
  // Outside the family's range nothing resolves, and a name that is no task at all is still refused.
  assert.throws(() => parseGate("wordmath99 >= 50", real), /unknown gate subject "wordmath99"/);
  assert.throws(() => normalizeGate({ task: "wordmath99", min: 50 }, real), /unknown task "wordmath99"/);
  assert.throws(() => parseGate("wordmth9 >= 50", real), /unknown gate subject "wordmth9"/);
  // family:level names a registered level — the levels a suite or a gate file can count on being run.
  assert.throws(() => parseGate("wordmath:9 >= 50", real), /unknown level 9 of family "wordmath" in gate \(known: 2, 4, 6\)/);
  assert.equal(parseGate("wordmath:6 >= 50", real).level, 6);

  // And the gate is judged on the minted task's rows like any task's.
  const rows = [1, 2, 3, 4].map((index) => ({ task: "wordmath9", mode: "noHarness", client: "c", index, correct: index !== 4, error: null }));
  const res = evaluateGates([parseGate("wordmath9@noHarness >= 50", real)], { rows, minTrials: 4 });
  assert.deepEqual([res.verdict, res.results[0].correct, res.results[0].runs], ["pass", 3, 4]);
});

// An unsaved run (`bench --no-save --gate "regressions <= 0"`) is not in the index, so nothing was
// compared — which read "0 flag(s) over 0 comparison(s)" and passed, whatever the run scored.
test("the regressions gate is incomplete for a run the index could not compare, not passed on zero comparisons", () => {
  const g = [parseGate("regressions<=0")];
  const rows = [{ task: "health", mode: "harness", client: "c", index: 1, correct: false, error: null }];
  const unjudged = evaluateGates(g, { rows, regressions: { flags: 0, compared: 0, runs: 3, detail: "no scored trial of this run in the index, nothing to compare", unjudged: true } });
  assert.deepEqual([unjudged.verdict, unjudged.exitCode, unjudged.results[0].count], ["incomplete", 2, null]);
  assert.match(unjudged.results[0].reason, /no scored trial of this run in the index/);
  // A run that is in the index and has nothing earlier to compare with is the first of its kind: a pass, as before.
  assert.equal(evaluateGates(g, { rows, regressions: { flags: 0, compared: 0, runs: 1, detail: "first run of this client in the index, nothing to compare yet" } }).verdict, "pass");
});
