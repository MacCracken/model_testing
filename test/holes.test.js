// A run's holes — the rows that errored and the trials that never started — the fill that runs
// exactly those again on the same seeds, and coverage over indexed rows. No model, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runMatrix, planMatrix, trialKey } from "../src/runner.js";
import { holesOf, describeHoles, describeFill, coverage, coverageTable, FILLABLE } from "../src/holes.js";
import { parseArgs } from "../src/args.js";

const task = (name) => ({
  name, seeded: true,
  setup: async ({ seed }) => ({ seed }),
  noHarness: { prompt: (ctx) => `seed ${ctx.seed}` },
  eval: { ground: "ok", scoreNoHarness: (o) => ({ correct: String(o).trim() === "ok", reason: "free" }) },
});
const client = (name, up = () => true) => ({
  name, model: name, calls: 0,
  async chat() { this.calls++; if (!up(this.calls)) throw new Error(`${name}: fetch failed — is http://h reachable?`); return { text: "ok", toolCalls: [], finishReason: "stop", usage: null }; },
});
const saved = (rows, config) => ({ id: "20260919T000000-aaaa", status: "done", config, rows });

test("the holes of a run: error rows worth running again and planned trials with no row; a scored row or a refusal is not one", async () => {
  const tasks = [task("a"), task("b")];
  const c = client("local:m");
  const cells = planMatrix({ tasks, modes: ["noHarness"], clients: [c], count: 3 }).cells;
  const row = (t, index, extra = {}) => ({ task: t, mode: "noHarness", client: "local:m", index, correct: true, error: null, ...extra });
  const run = saved([
    row("a", 1), row("a", 2, { correct: false }), // scored, right or wrong: not holes
    row("a", 3, { correct: false, error: "local:m: fetch failed — is http://h reachable?", errorKind: "transport" }),
    row("b", 1, { correct: false, error: "request timed out" }), // an older row: the kind is read from the message
    row("b", 2, { correct: false, error: "HTTP 400 from local:m: reasoning_effort is not supported", errorKind: "request" }),
    // b#3 never started (a time box)
  ], { tasks: ["a", "b"], modes: ["noHarness"], clients: ["local:m"], count: 3 });
  const holes = holesOf(run, { cells });
  assert.deepEqual(holes.map((h) => [h.task, h.index, h.why]), [["a", 3, "transport"], ["b", 1, "timeout"], ["b", 3, "not run"]]);
  assert.equal(holes[0].key, trialKey({ task: "a", mode: "noHarness", client: "local:m", index: 3 }));
  assert.equal(describeHoles(holes), "1 transport, 1 timeout, 1 not run");
  assert.equal(describeHoles([]), "none");
  assert.ok(!FILLABLE.includes("request"), "a refusal would only repeat");
  assert.deepEqual(holesOf(run, { cells, kinds: ["transport"] }).map((h) => h.why), ["transport", "not run"]);
  // A trial with both an error row and a scored row (a retry inside one file) is answered.
  const twice = saved([row("a", 1, { correct: false, error: "fetch failed" }), row("a", 1)], { count: 1 });
  assert.deepEqual(holesOf(twice, { cells: cells.slice(0, 1), count: 1 }), []);
  // A run that was itself a fill was only ever asked for its `only` list.
  const fill = saved([row("a", 3, { correct: false, error: "fetch failed" })], { count: 3, only: [trialKey({ task: "a", mode: "noHarness", client: "local:m", index: 3 }), trialKey({ task: "b", mode: "noHarness", client: "local:m", index: 3 })] });
  assert.deepEqual(holesOf(fill, { cells }).map((h) => `${h.task}#${h.index}:${h.why}`), ["a#3:transport", "b#3:not run"]);
});

test("a fill runs exactly the holes, on the seeds the first run gave those trials", async () => {
  const tasks = [task("a"), task("b")];
  // The endpoint dies after four trials (breadth first: a#1 b#1 a#2 b#2), so a#3, b#3 fail in transport.
  const first = await runMatrix({ tasks, modes: ["noHarness"], clients: [client("local:m", (n) => n <= 4)], count: 3, instanceSeed: 7 });
  assert.deepEqual(first.rows.filter((r) => r.error).map((r) => `${r.task}#${r.index}`), ["a#3", "b#3"]);
  const run = saved(first.rows, { tasks: ["a", "b"], modes: ["noHarness"], clients: ["local:m"], count: 3, instanceSeed: 7 });
  const c = client("local:m");
  const cells = planMatrix({ tasks, modes: ["noHarness"], clients: [c], count: 3 }).cells;
  const holes = holesOf(run, { cells });
  const events = [];
  const second = await runMatrix({ tasks, modes: ["noHarness"], clients: [c], count: 3, instanceSeed: 7, only: holes.map((h) => h.key), onEvent: (e) => events.push(e) });
  assert.equal(c.calls, 2, "two requests, not six");
  assert.equal(events[0].total, 2, "the plan announces what will run");
  assert.deepEqual(second.rows.map((r) => `${r.task}#${r.index}`), ["a#3", "b#3"]);
  const seedOf = (rows, key) => rows.find((r) => `${r.task}#${r.index}` === key).seed;
  for (const key of ["a#3", "b#3"]) assert.equal(seedOf(second.rows, key), seedOf(first.rows, key), `${key} is the same instance`);
  assert.match(second.rows[0].prompt, new RegExp(`seed ${seedOf(first.rows, "a#3")}$`));
  const filled = { id: "20260919T000001-bbbb", rows: second.rows };
  assert.equal(describeFill(run, filled, holes), "fill of 20260919T000000-aaaa: 2 of 2 hole(s) now have a scored row (2 right)");
  assert.match(describeFill(run, { id: "x", rows: second.rows.slice(0, 1) }, holes), /1 of 2 hole\(s\) now have a scored row \(1 right\); 1 still open — run the same command on x/);
  // An `only` that names nothing runs nothing.
  const none = await runMatrix({ tasks, modes: ["noHarness"], clients: [client("local:m")], count: 3, only: [] });
  assert.equal(none.rows.length, 0);
});

test("coverage over indexed rows: scored and right per cell, error rows by kind, and the table marks what is short, lost or never run", () => {
  const r = (task, client, correct, error = null, error_kind = null) => ({ run_id: "r1", task, mode: "harness", client, correct: correct ? 1 : 0, error, error_kind });
  const rows = [
    r("code1", "local:a", 1), r("code1", "local:a", 1), r("code1", "local:a", 0), r("code1", "local:a", 1),
    r("code1", "local:b", 0, "local:b: fetch failed — is http://h reachable?"), r("code1", "local:b", 0, "request timed out", "timeout"),
    r("code2", "local:a", 1), r("code2", "local:a", 0, "fetch failed", "transport"),
  ];
  const cells = coverage(rows, { min: 4 });
  const at = (task, c) => cells.find((x) => x.task === task && x.client === c);
  assert.deepEqual([at("code1", "local:a").scored, at("code1", "local:a").correct, at("code1", "local:a").short], [4, 3, false]);
  assert.deepEqual(at("code1", "local:b").lost, { transport: 1, timeout: 1 }, "an old row's kind is read from its message");
  assert.equal(at("code1", "local:b").short, true);
  assert.deepEqual([at("code2", "local:a").scored, at("code2", "local:a").lostTotal, at("code2", "local:a").short], [1, 1, true]);
  const table = coverageTable(cells, { tasks: ["code1", "code2", "code3"], clients: ["local:a", "local:b"], mode: "harness", min: 4 });
  const line = (name) => table.split("\n").find((l) => l.startsWith(name));
  assert.match(line("code1"), /3\/4\s+lost 2$/);
  assert.match(line("code2"), /1\/1 \+1 !\s+·$/);
  assert.equal(line("code3"), undefined, "a task nobody ran is left out of the table");
});

test("--holes and its alias --errors, the preflight switch and the waits parse", () => {
  assert.equal(parseArgs(["--replay", "r1", "--holes"]).holes, true);
  assert.equal(parseArgs(["--replay", "r1", "--errors"]).holes, true);
  assert.equal(parseArgs(["--no-preflight"]).noPreflight, true);
  assert.deepEqual(parseArgs(["--endpoint-waits", "5, 30,120"]).endpointWaits, [5, 30, 120]);
  assert.deepEqual([parseArgs(["--min", "8", "--fill"]).min, parseArgs(["--min", "8", "--fill"]).fill], [8, true]);
});

test("a hole another run has since scored is closed: the same task, mode, client, trial seed and model knobs", async () => {
  const { stillOpen } = await import("../src/holes.js");
  const { seedFor } = await import("../src/tasks/gen.js");
  const keyOf = ({ task, mode, client, seed, modelParams }) => `${task}|${mode}|${client}|${seed}|${JSON.stringify(modelParams ?? {})}`;
  const run = { config: { instanceSeed: 7, modelParams: { effort: "none" } }, rows: [{ task: "a", mode: "noHarness", client: "local:m", index: 3, seed: 111, error: "fetch failed" }] };
  const holes = [
    { task: "a", mode: "noHarness", client: "local:m", index: 3, key: trialKey({ task: "a", mode: "noHarness", client: "local:m", index: 3 }), why: "transport" },
    { task: "b", mode: "noHarness", client: "local:m", index: 2, key: trialKey({ task: "b", mode: "noHarness", client: "local:m", index: 2 }), why: "not run" },
  ];
  assert.deepEqual(stillOpen(holes, run, new Set(), keyOf), holes, "nothing scored, nothing closed");
  // a#3 was scored elsewhere on its recorded seed; b#2 never started, so its seed comes from the run's.
  const scoredA = new Set([keyOf({ task: "a", mode: "noHarness", client: "local:m", seed: 111, modelParams: { effort: "none" } })]);
  assert.deepEqual(stillOpen(holes, run, scoredA, keyOf).map((h) => h.task), ["b"]);
  const scoredB = new Set([keyOf({ task: "b", mode: "noHarness", client: "local:m", seed: seedFor(7, "b", 2), modelParams: { effort: "none" } })]);
  assert.deepEqual(stillOpen(holes, run, scoredB, keyOf).map((h) => h.task), ["a"]);
  // The same instance under other knobs (thinking on) is another measurement: it closes nothing.
  const otherKnobs = new Set([keyOf({ task: "a", mode: "noHarness", client: "local:m", seed: 111, modelParams: {} })]);
  assert.equal(stillOpen(holes, run, otherKnobs, keyOf).length, 2);
});

test("a run read with its fills: each hole takes the fill's scored row, a hole lost again stays an error row, nothing is counted twice", async () => {
  const { answering, mergedRows, withFills } = await import("../src/holes.js");
  const row = (t, index, extra = {}) => ({ task: t, mode: "noHarness", client: "local:m", index, correct: true, error: null, ...extra });
  const lost = (t, index, why = "fetch failed") => row(t, index, { correct: false, error: why });
  const parent = { id: "p", createdAt: "2026-09-11T00:00:00Z", summary: { stale: true }, rows: [row("a", 1), lost("a", 2), lost("a", 3), row("b", 1, { correct: false })] }; // b#2 never started
  const fill1 = { id: "f1", createdAt: "2026-09-12T00:00:00Z", parent: { id: "p", kind: "fill" }, rows: [row("a", 2, { from: "f1" }), lost("a", 3, "request timed out"), lost("b", 2)] };
  const fill2 = { id: "f2", createdAt: "2026-09-13T00:00:00Z", parent: { id: "f1", kind: "fill" }, rows: [row("a", 3, { correct: false, from: "f2" }), row("b", 2, { from: "f2" })] };

  // One fill: a#2 is scored now, a#3 keeps an error row (the later attempt's), b#2 is appended as the fill ran it.
  const one = mergedRows(parent, [fill1]);
  assert.deepEqual(one.map((r) => `${r.task}#${r.index}:${r.error ? `lost(${r.error})` : r.correct ? "pass" : "fail"}`), ["a#1:pass", "a#2:pass", "a#3:lost(request timed out)", "b#1:fail", "b#2:lost(fetch failed)"]);
  assert.equal(one.length, 5, "one row per trial");
  // The fill of the fill closes the rest, whatever order the fills are handed over in.
  const both = withFills(parent, [fill2, fill1]);
  assert.deepEqual(both.rows.map((r) => `${r.task}#${r.index}:${r.error ? "lost" : r.correct ? "pass" : "fail"}`), ["a#1:pass", "a#2:pass", "a#3:fail", "b#1:fail", "b#2:pass"]);
  assert.deepEqual(both.filledFrom, ["f1", "f2"], "the fills read, oldest first");
  assert.equal(both.filled, 3, "three trials have a scored row from a fill");
  assert.equal(both.summary, null, "the parent's summary described its own rows");
  assert.equal(both.id, "p");
  assert.equal(parent.rows.length, 4, "the parent is not touched");
  // A scored row is never replaced: a fill runs holes only, so a second one is another measurement.
  assert.equal(mergedRows(parent, [{ id: "x", createdAt: "2026-09-14", rows: [row("a", 1, { correct: false })] }])[0].correct, true);
  // No fills: the run as it is, summary included.
  const alone = withFills(parent, []);
  assert.deepEqual([alone.rows, alone.summary, alone.filledFrom, alone.filled], [parent.rows, parent.summary, [], 0]);
  // Rows that carry no index cannot be told apart, so they are never merged into one.
  assert.equal(answering([{ task: "a", mode: "m", client: "c", error: "x" }, { task: "a", mode: "m", client: "c" }]).length, 2);
});

// A fill stopped by hand (Ctrl-C, a time box of its own, the page's cancel) saves the hole it was
// on as a "cancelled" row. Read with its parent that row replaced the parent's transport row, the
// errors gate — which counts cancelled rows for nothing — lost sight of the trial, and a gate that
// failed on three lost trials passed with one of them still unscored (2026-12-23).
test("a cancelled row is no evidence about its trial: merged with a fill it never replaces a real error row, and the gate says what the parent's rows said", async () => {
  const { answering, mergedRows, withFills } = await import("../src/holes.js");
  const { gateRun, parseGate, describeRunGates } = await import("../src/gates.js");
  const row = (index, extra = {}) => ({ task: "reason", mode: "noHarness", client: "fake:m", index, correct: true, error: null, ...extra });
  const lost = (index, errorKind = "transport") => row(index, { correct: false, reason: errorKind === "cancelled" ? "cancelled" : "exception", error: errorKind === "cancelled" ? "cancelled before completing" : errorKind === "timeout" ? "fake:m: request timed out after 120 s" : "fake:m: fetch failed", errorKind });
  const parent = { id: "p", createdAt: "2026-01-01T00:00:00Z", config: { clients: ["fake:m"], count: 6 }, rows: [row(1), row(2), row(3), lost(4), lost(5), lost(6)] };
  const stopped = { id: "f", createdAt: "2026-01-02T00:00:00Z", parent: { id: "p", kind: "fill" }, rows: [row(4), row(5), lost(6, "cancelled")] };
  const show = (rows) => rows.map((r) => `${r.index}:${r.error ? r.errorKind : "ok"}`).join(" ");

  assert.equal(show(mergedRows(parent, [stopped])), "1:ok 2:ok 3:ok 4:ok 5:ok 6:transport", "trial 6 keeps the row that says what happened to it");
  const gates = [parseGate("errors <= 0"), parseGate("overall@noHarness >= 50")];
  const before = await gateRun(parent, { gates, minTrials: 4 });
  const after = await gateRun(withFills(parent, [stopped]), { gates, minTrials: 4 });
  assert.deepEqual([before.verdict, before.exitCode], ["fail", 1]);
  assert.deepEqual([after.verdict, after.exitCode], ["fail", 1], "the interrupted fill scored nothing for trial 6: the errors gate still sees it");
  assert.match(describeRunGates(after), /✗ errors <= 0\s+1 error row\(s\) of 6 — over 0/);
  assert.equal(after.byClient["fake:m"].cancelled, 0);

  // A later real error still replaces an earlier one, and anything replaces a cancelled row.
  const at = (rows) => show(answering(rows));
  assert.equal(at([lost(1, "transport"), lost(1, "timeout")]), "1:timeout");
  assert.equal(at([lost(1, "cancelled"), lost(1, "transport")]), "1:transport", "the parent was stopped on it, the fill lost it to the endpoint");
  assert.equal(at([lost(1, "transport"), lost(1, "cancelled"), lost(1, "cancelled")]), "1:transport");
  assert.equal(at([lost(1, "cancelled"), lost(1, "cancelled")]), "1:cancelled");
  assert.equal(answering([lost(1, "cancelled"), { ...lost(1, "cancelled"), from: "later" }])[0].from, "later", "between two stops, the later attempt");
  assert.equal(at([lost(1, "cancelled"), row(1)]), "1:ok");
  assert.equal(at([row(1), lost(1, "cancelled")]), "1:ok", "a scored row stands, as it always did");
  // A row saved before kinds were recorded says it in its reason.
  assert.equal(answering([lost(1), { ...lost(1, "cancelled"), errorKind: undefined }])[0].errorKind, "transport");
  // A trial that never started in the parent and was cut in the fill: the cancelled row is all there is, and it counts for nothing.
  const cut = await gateRun(withFills({ ...parent, rows: parent.rows.slice(0, 5) }, [{ ...stopped, rows: [lost(6, "cancelled")] }]), { gates, minTrials: 4 });
  assert.match(describeRunGates(cut), /over 5 trial\(s\), 1 cancelled in flight \(not counted\)/, "said as what it is — a Ctrl-C is not a time box");
  assert.match(describeRunGates(cut), /✗ errors <= 0\s+2 error row\(s\) of 5/);
});

// A gauge run's config.tasks are the levels its staircase visited and config.count the most visits
// any level got: planned as tasks × count, the two saved gauge runs had 18 and 27 "holes" the walk
// never asked for, and `bench --replay <gauge> --holes` ran them as a fill of the gauge (2026-12-23).
test("a gauge run is a walk, not a matrix: it has no holes, and gaugeCommandOf gives the line that walks it again", async () => {
  const { gaugeCommandOf, gaugeRefusal } = await import("../src/holes.js");
  const names = ["wordmath5", "wordmath6", "wordmath8"];
  const tasks = names.map((n) => ({ ...task(n), family: "wordmath", level: Number(n.slice(8)) }));
  const row = (t, index, extra = {}) => ({ task: t, mode: "noHarness", client: "local:m", index, correct: true, error: null, gauge: { family: "wordmath", level: Number(t.slice(8)), step: 1 }, ...extra });
  // The walk: two at 5, six at 6 (one a timeout the walk counted as a miss), one at 8.
  const rows = [row("wordmath5", 1), row("wordmath5", 2), ...[1, 2, 3, 4, 5].map((i) => row("wordmath6", i)), row("wordmath6", 6, { correct: false, error: "local:m: request timed out after 300 s", errorKind: "timeout" }), row("wordmath8", 1, { correct: false })];
  const config = { tasks: names, modes: ["noHarness"], clients: ["local:m"], count: 6, parallel: 1, instanceSeed: 2026, modelParams: {}, judge: null, gauge: { up: 2, maxTrials: 14, maxReversals: 4, edge: 4, families: ["wordmath", "tally"], budgetMin: 45 } };
  const run = { id: "20261224T003152-a4ac", status: "done", config, rows, gauge: { client: "local:m", mode: "noHarness", instanceSeed: 2026, byFamily: {} } };
  const cells = planMatrix({ tasks, modes: ["noHarness"], clients: [client("local:m")], count: 6 }).cells;
  assert.equal(cells.length * 6, 18, "the rectangle its config spans");
  assert.deepEqual(holesOf(run, { cells }), [], "none of it is a hole — not the nine pairs the walk never visited, not the timeout it counted");
  assert.equal(holesOf({ ...run, config: { ...config, gauge: undefined } }, { cells }).length, 10, "the same rows as a matrix run would have ten");
  assert.deepEqual(holesOf({ ...run, status: "cancelled" }, { cells }), [], "cut short or not");

  assert.equal(gaugeCommandOf(run), "node src/cli.js gauge local:m --families wordmath,tally --mode noHarness --instance-seed 2026 --trials 14");
  assert.equal(gaugeCommandOf(run, { families: ["tally"] }), "node src/cli.js gauge local:m --families tally --mode noHarness --instance-seed 2026 --trials 14", "narrowed to what a cut walk left");
  // The knobs the walk ran under come with it: another temperature is another measurement.
  assert.equal(gaugeCommandOf({ config: { ...config, modelParams: { temperature: 0, seed: 11, effort: "low", think: false }, judge: "openai:gpt-4o-mini" } }),
    "node src/cli.js gauge local:m --families wordmath,tally --mode noHarness --instance-seed 2026 --trials 14 --temperature 0 --seed 11 --effort low --model-param think=false --judge openai:gpt-4o-mini");
  // A walk given its own reversals keeps them; a value a shell would split or expand is quoted.
  assert.equal(gaugeCommandOf({ config: { ...config, gauge: { ...config.gauge, maxReversals: 6 }, modelParams: { stop: ["a b"] } } }),
    `node src/cli.js gauge local:m --families wordmath,tally --mode noHarness --instance-seed 2026 --trials 14 --reversals 6 --model-param 'stop=["a b"]'`);
  assert.match(gaugeRefusal(run), /^20261224T003152-a4ac is a gauge run: a walk, not a matrix — .*no holes to fill and no fixed list of trials to replay\. Walk it again on the same instances with: node src\/cli\.js gauge local:m --families wordmath,tally --mode noHarness --instance-seed 2026 --trials 14$/);
  // Every flag of the line is one the gauge reads.
  const { parseGaugeArgs } = await import("../src/gauge-cli.js");
  const parsed = parseGaugeArgs(gaugeCommandOf({ config: { ...config, modelParams: { temperature: 0, think: false } } }).split(" ").slice(3));
  assert.deepEqual([parsed._, parsed.families, parsed.mode, parsed.instanceSeed, parsed.trials, parsed.temperature, parsed.modelParam], [["local:m"], ["wordmath", "tally"], "noHarness", 2026, 14, 0, ["think=false"]]);
});
