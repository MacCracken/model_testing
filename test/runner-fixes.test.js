// What the runner's statistics may count and what its records must hold: an error row is no
// answer, a comparison reads the rows that have a counterpart, a treatment's delta reads the trials
// it touched, a dialogue's row covers every turn, and a run announces the plan it will execute.
// Fake clients and synthetic rows — no model, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  summarize, curves, capabilityStats, instanceVariance, instanceKey, stampSeeded, twoByTwo, describePower, describeSignificance, describeUnmatched,
  deltaBetween, runTrial, runMatrix, planMatrix, scoreRecord, trialKey, sampleSizeFor,
} from "../src/runner.js";
import { evaluateGates, parseGate } from "../src/gates.js";

const row = (over = {}) => ({ task: "t", mode: "harness", client: "c", model: "m", index: 1, correct: true, toolCalls: [], latencyMs: 10, error: null, ...over });
const errRow = (over = {}) => row({ correct: false, error: "c: fetch failed — is http://x/v1/chat/completions reachable?", errorKind: "transport", latencyMs: 300_000, ...over });

// ---- an error row is a trial with no answer ----------------------------------------------------

test("the headline numbers of a mode and a cell leave error rows out: they count in runs and errorPct only", () => {
  const rows = [
    row({ index: 1, latencyMs: 10, toolCalls: [{}], schemaValid: true }),
    row({ index: 2, latencyMs: 20, toolCalls: [{}], schemaValid: true }),
    row({ index: 3, latencyMs: 30, correct: false, schemaValid: false }),
    errRow({ index: 4 }),
    errRow({ task: "dead", index: 1 }), errRow({ task: "dead", index: 2 }),
  ];
  const s = summarize(rows);
  const m = s.byMode.harness;
  assert.deepEqual([m.runs, m.scored, m.errors, m.correct], [6, 3, 3, 2]);
  assert.equal(m.errorPct, 50);
  assert.ok(Math.abs(m.correctPct - 200 / 3) < 1e-9, "two of the three answers, not two of six rows");
  assert.ok(Math.abs(m.toolUsePct - 200 / 3) < 1e-9);
  assert.ok(Math.abs(m.schemaValidPct - 200 / 3) < 1e-9);
  assert.deepEqual([m.avgLatencyMs, m.latencyP50Ms, m.latencyP95Ms, m.latencyMaxMs], [20, 20, 30, 30], "a five-minute timeout is not a latency");
  const cell = (task) => s.cells.find((c) => c.task === task);
  assert.deepEqual([cell("t").runs, cell("t").scored, cell("t").errors, cell("t").errorPct], [4, 3, 1, 25]);
  assert.deepEqual([cell("dead").runs, cell("dead").scored, cell("dead").errors, cell("dead").correctPct, cell("dead").errorPct], [2, 0, 2, 0, 100]);
});

test("an outage is not a breaking point, a 0 % capability, a discordant pair or a flaky cell", () => {
  const levelsOf = { lineup4: { family: "lineup", level: 4 }, lineup6: { family: "lineup", level: 6 } };
  const capabilitiesOf = { lineup4: ["ordering"], lineup6: ["ordering"] };
  const rows = [];
  for (let i = 1; i <= 4; i++) rows.push(row({ task: "lineup4", index: i }), errRow({ task: "lineup6", index: i }));
  const s = summarize(rows, { levelsOf, capabilitiesOf });
  const curve = s.curves.lineup.byClient.c.harness;
  assert.deepEqual(curve.points.map((p) => [p.level, p.correct, p.runs]), [[4, 4, 4]], "the level that never answered has no point");
  assert.equal(curve.breakingPoint, null);
  assert.deepEqual(curves(rows, levelsOf).lineup.byClient.c.harness.points.map((p) => p.level), [4], "the function itself drops them, whoever calls it");
  // The gate on the same rows reads the same curve.
  const gate = evaluateGates([parseGate("break:lineup@harness>=8")], { rows, levelsOf, capabilitiesOf }).results[0];
  assert.equal(gate.breakingPoint, curve.breakingPoint);
  const cap = s.capabilities.ordering.byClient.c.byMode.harness;
  assert.deepEqual([cap.correct, cap.runs, cap.correctPct], [4, 4, 100]);
  assert.equal(capabilityStats(rows, capabilitiesOf).ordering.byMode.harness.runs, 4);

  // Pairs: an error on one side is no pair; the two sides count the answers they have.
  const paired = [
    errRow({ mode: "noHarness", index: 1 }), row({ mode: "noHarness", index: 2, correct: false }), row({ mode: "noHarness", index: 3 }), row({ mode: "noHarness", index: 4 }),
    row({ index: 1 }), row({ index: 2 }), row({ index: 3 }), row({ index: 4, correct: false }),
  ];
  const d = summarize(paired).delta.overall;
  assert.deepEqual([d.noHarnessRuns, d.harnessRuns, d.noHarnessCorrect, d.harnessCorrect], [3, 4, 2, 3]);
  assert.deepEqual([d.paired.n, d.paired.onlyTreat, d.paired.onlyBase], [3, 1, 1], "the timeout against a pass is not an 'up'");

  // Flakiness: passes and an error are not passes and failures.
  const cell = summarize([row({ index: 1, canon: "x" }), row({ index: 2, canon: "x" }), errRow({ index: 3 })]).cells[0];
  assert.deepEqual([cell.repeatedInstances, cell.flaky, cell.agreementPct], [1, false, 100]);
  assert.equal(instanceVariance([row({ canon: "x" }), errRow()]).repeatedInstances, 0, "one answer and one error is one trial of the instance");
});

// ---- comparisons read the rows that have a counterpart ------------------------------------------

test("the harness headline pools only task × model cells scored in both modes; what is left out is counted", () => {
  const rows = [];
  const add = (client, model, mode, task, correct, n, over = {}) => { for (let i = 1; i <= n; i++) rows.push(row({ client, model, mode, task, index: i, correct: i <= correct, ...over })); };
  add("openai:m", "m", "noHarness", "lookup", 1, 4);
  add("openai:m", "m", "harness", "lookup", 4, 4);
  add("pi:openai/m", "openai/m", "harness", "lookup", 0, 4); // an arm: harness rows only, its delta is byArm's
  add("openai:m", "m", "noHarness", "ifeval", 0, 4); // a task with no harness mode
  const s = summarize(rows);
  const d = s.delta.overall;
  assert.deepEqual([d.noHarnessRuns, d.harnessRuns, d.noHarnessCorrect, d.harnessCorrect], [4, 4, 1, 4]);
  assert.equal(d.paired.n, d.noHarnessRuns, "the paired line beneath covers the same rows");
  assert.deepEqual(s.delta.unmatched, { noHarness: 4, harness: 4 });
  assert.equal(s.delta.byTask.ifeval, null);
  assert.deepEqual([s.delta.byTask.lookup.noHarnessRuns, s.delta.byTask.lookup.harnessRuns], [4, 4]);
  assert.deepEqual([s.delta.byClient["openai:m"].noHarnessRuns, s.delta.byClient["openai:m"].harnessRuns], [4, 4], "ifeval's free-form rows are not this client's baseline");
  assert.equal(s.delta.byClient["pi:openai/m"], null);
  assert.equal(s.delta.byArm["pi:openai/m"].overall.deltaPp, -25, "the arm keeps its own comparison");
  // Nothing matched: no headline, and the counts say what there was.
  const lone = summarize(rows.filter((r) => r.task === "ifeval" || r.client === "pi:openai/m"));
  assert.equal(lone.delta.overall, null);
  assert.deepEqual(lone.delta.unmatched, { noHarness: 4, harness: 4 });
  assert.deepEqual(summarize(rows.filter((r) => r.client === "openai:m" && r.task === "lookup")).delta.unmatched, { noHarness: 0, harness: 0 });
  // One phrasing for the report and the UI.
  assert.equal(describeUnmatched(s.delta), "4 free-form and 4 harness rows left out: no counterpart in the other mode (a harness arm has its own comparison; a task with one mode has none)");
  assert.match(describeUnmatched(lone.delta), /^no task × model cell has scored rows in both modes — 4 free-form and 4 harness rows with no counterpart/);
  assert.equal(describeUnmatched({ overall: s.delta.overall, unmatched: { noHarness: 0, harness: 1 } }), "1 harness row left out: no counterpart in the other mode (a harness arm has its own comparison; a task with one mode has none)");
  assert.equal(describeUnmatched(summarize(rows.filter((r) => r.client === "openai:m" && r.task === "lookup")).delta), "");
  assert.equal(describeUnmatched({ overall: null }), "", "a summary saved before the count was kept says nothing");
});

test("the 2×2 pools the task × model cells that ran in every mode shown, and says which it left out", () => {
  const rows = [];
  const add = (task, mode, correct, n, client = "c") => { for (let i = 1; i <= n; i++) rows.push(row({ task, mode, client, index: i, correct: i <= correct })); };
  // reason has no toolOnly, restock3 no schemaOnly: neither axis is measured on both.
  add("reason", "noHarness", 4, 4); add("reason", "schemaOnly", 4, 4); add("reason", "harness", 4, 4);
  add("restock3", "noHarness", 0, 4); add("restock3", "toolOnly", 4, 4); add("restock3", "harness", 4, 4);
  assert.equal(twoByTwo(summarize(rows)), null, "no cell ran all four modes: there is no 2×2 to draw");
  // A task that ran all four carries the box alone.
  add("health", "noHarness", 2, 4); add("health", "schemaOnly", 2, 4); add("health", "toolOnly", 4, 4); add("health", "harness", 4, 4);
  const box = twoByTwo(summarize(rows));
  assert.deepEqual([box.toolsEffect, box.schemaEffect, box.interaction], [50, 0, 0]);
  assert.deepEqual(box.grid.noHarness, { runs: 4, correct: 2, correctPct: 50 });
  assert.deepEqual([box.matched, box.total, box.dropped], [1, 3, ["reason|c", "restock3|c"]]);
  // An arm has structured cells only: it leaves the free-form contrast alone.
  add("health", "harness", 0, 4, "arm"); add("health", "schemaOnly", 0, 4, "arm");
  const withArm = twoByTwo(summarize(rows));
  assert.deepEqual([withArm.toolsEffect, withArm.schemaEffect, withArm.matched], [50, 0, 1]);
  // Error rows are no answers here either.
  for (let i = 5; i <= 8; i++) rows.push(errRow({ task: "health", mode: "noHarness", index: i }));
  assert.deepEqual(twoByTwo(summarize(rows)).grid.noHarness, { runs: 4, correct: 2, correctPct: 50 });
});

test("describePower keeps the direction of the gap, never recommends what Fisher cannot pass, and reaches its 80 %", () => {
  const d = (n1, x1, n2, x2) => deltaBetween(
    Array.from({ length: n1 }, (_, i) => row({ mode: "noHarness", index: i + 1, correct: i < x1 })),
    Array.from({ length: n2 }, (_, i) => row({ mode: "harness", index: i + 1, correct: i < x2 })),
  );
  const n = (text) => Number(/run about (\d+) per side/.exec(text)?.[1]);
  const down = describePower(d(10, 9, 10, 6)), up = describePower(d(10, 6, 10, 9));
  assert.match(down, /^to see a 30 pp gap from 90% down to 60% at 80% power, run about \d+ per side$/);
  assert.match(up, /from 60% up to 90%/);
  assert.equal(n(down), n(up), "a 30-point drop from 90 % needs what a 30-point rise to 90 % needs");
  assert.ok(n(describePower(d(20, 19, 20, 13))) < 60, "not the figure for a 4.5-point gap");
  assert.ok(Number.isFinite(n(describePower(d(8, 8, 8, 5)))), "a full baseline still gets a figure");
  assert.match(describePower(d(8, 8, 8, 8)), /10 pp gap from 100% down to 90%/, "the default gap turns round at the ceiling");
  assert.ok(n(describePower(d(3, 0, 3, 3))) >= 4, "three per side can never reach p < 0.05");
  // The figure is the normal approximation with the continuity correction, which is what gives the
  // exact test its 80 %: never below the uncorrected one.
  assert.ok(n(describePower({ noHarnessPct: 50, deltaPp: 20 })) > sampleSizeFor({ baselinePct: 50, deltaPp: 20 }));
  assert.equal(describePower(null), "");
});

// ---- instances ---------------------------------------------------------------------------------

test("rows saved before `seeded` was recorded are read per instance once the registry says which tasks mint from the seed", () => {
  const legacy = [1, 2, 3, 4].map((i) => { const { error: _e, ...r } = row({ task: "wordmath4", index: i, seed: 1000 + i, canon: String(i * 7), correct: i !== 2 }); return r; });
  assert.equal(legacy[0].seeded, undefined);
  const asSaved = summarize(legacy).cells[0];
  assert.equal(asSaved.repeatedInstances, 1, "without the registry's word four problems read as one");
  const seededOf = { wordmath4: true, health: false };
  const cell = summarize(legacy, { seededOf }).cells[0];
  assert.deepEqual([cell.repeatedInstances, cell.flaky, cell.agreementPct], [0, null, null], "four different word problems have nothing to compare");
  assert.equal(summarize(legacy, { seededOf }).stability.harness.repeated, 0);
  // The stamp is a copy, and a recorded flag is kept.
  const stamped = stampSeeded([...legacy, row({ task: "health", seeded: false }), row({ task: "wordmath4", seeded: false })], seededOf);
  assert.deepEqual(stamped.map((r) => r.seeded), [true, true, true, true, false, false]);
  assert.equal(legacy[0].seeded, undefined);
  assert.equal(stampSeeded(legacy, null), legacy);
  // A context minted from another seed than the trial's (restock before its scenario took the
  // seed: a random inventory per trial) is its own instance, with or without the flag.
  const random = [1, 2, 3].map((i) => row({ task: "restock3", index: i, seed: i === 3 ? undefined : 100 + i, ctx: { scenario: `scn-${i}`, seed: 55_000 + i }, canon: "sku-1001|10", seeded: i === 1 ? false : undefined }));
  assert.deepEqual(random.map(instanceKey), ["own:55001", "own:55002", "own:55003"]);
  assert.equal(summarize(random, { seededOf: { restock3: true } }).cells[0].repeatedInstances, 0);
  assert.equal(instanceKey(row({ seeded: true, seed: 7, ctx: { seed: 7 } })), "seed:7");
  assert.equal(instanceKey(row({ seeded: true, seed: 7 })), "seed:7");
  assert.equal(instanceKey(row({ source: "public", index: 3 })), "item:3");
  assert.equal(instanceKey(row()), "fixed");
  assert.notEqual(instanceKey(row({ seeded: true, index: 1 })), instanceKey(row({ seeded: true, index: 2 })), "a generated row with no seed at all is not one instance with its neighbours");
});

// ---- treatments ----------------------------------------------------------------------------------

const variant = (kind, how, over = {}) => ({ client: `c@${kind}:${how}`, baseClient: "c", [kind]: { how, applied: true }, ...over });

test("a pooled treatment delta keeps its paired test when the variant ran in two modes", () => {
  const rows = [];
  for (const mode of ["noHarness", "harness"]) {
    for (let i = 1; i <= 8; i++) {
      rows.push(row({ task: "restock4", mode, index: i, correct: mode === "noHarness" }));
      rows.push(row({ task: "restock4", mode, index: i, correct: true, ...variant("skill", "preload", { skill: { how: "preload", name: "restock", applied: "preload", loaded: null } }) }));
    }
  }
  const s = summarize(rows);
  const cells = Object.values(s.delta.bySkill);
  assert.deepEqual(cells.map((d) => d.paired.n), [8, 8]);
  const pooled = s.delta.skill.preload;
  assert.equal(pooled.paired.n, cells.reduce((n, d) => n + d.paired.n, 0), "the pool pairs what its cells pair");
  assert.deepEqual([pooled.paired.onlyTreat, pooled.paired.onlyBase], [8, 0]);
  assert.ok(pooled.paired.pValue < 0.05);
  assert.deepEqual([pooled.baseRuns, pooled.treatRuns], [16, 16]);
});

test("a treatment's delta reads the trials it touched; the untouched ones are counted, not pooled", () => {
  const rows = [];
  // follow3: the perturbation has no meaning there — every treated row saw the base prompt, and
  // happened to do worse. tally20: rewritten, same outcomes.
  for (let i = 1; i <= 8; i++) {
    rows.push(row({ task: "follow3", index: i, correct: true }), row({ task: "follow3", index: i, correct: i <= 4, ...variant("perturb", "order", { perturb: { how: "order", applied: false } }) }));
    rows.push(row({ task: "tally20", index: i, correct: i <= 6, canon: String(i) }), row({ task: "tally20", index: i, correct: i <= 6, canon: String(i), ...variant("perturb", "order") }));
  }
  const s = summarize(rows);
  const pooled = s.delta.perturb.order;
  assert.deepEqual([pooled.baseRuns, pooled.treatRuns, pooled.deltaPp], [8, 8, 0], "the eight untouched rows are not the treatment's effect");
  assert.deepEqual([pooled.applied, pooled.untouched], [8, 8]);
  assert.equal(pooled.paired.n, 8);
  // The untouched cell keeps its entry, so `applied: 0` still shows.
  const untouched = s.delta.byPerturb["follow3|harness|c@perturb:order"];
  assert.deepEqual([untouched.applied, untouched.untouched, untouched.treatRuns], [0, 8, 8]);
  // A cell touched in part (perturb applies per instance) compares the touched trials with the same trials of the base.
  const part = [];
  for (let i = 1; i <= 4; i++) part.push(row({ task: "wordmath4", index: i, correct: i <= 2 }), row({ task: "wordmath4", index: i, correct: i <= 2, ...variant("perturb", "format", { perturb: { how: "format", applied: i <= 2 } }) }));
  const cell = summarize(part).delta.byPerturb["wordmath4|harness|c@perturb:format"];
  assert.deepEqual([cell.baseRuns, cell.treatRuns, cell.basePct, cell.treatPct, cell.applied, cell.untouched], [2, 2, 100, 100, 2, 2]);
  // A variant that touched nothing anywhere still reports, over the rows it has.
  const none = summarize(rows.filter((r) => r.task === "follow3")).delta.perturb.order;
  assert.deepEqual([none.applied, none.untouched, none.treatRuns, none.deltaPp], [0, 8, 8, -50]);
});

// ---- a scripted dialogue -------------------------------------------------------------------------

const TOOL = { name: "noop", description: "", parameters: { type: "object", properties: {} }, impl: async () => "ok" };
const dialogueTask = (over = {}) => ({
  name: "talk",
  noHarness: { prompt: "restock what is low", turns: () => ["change of plan", "now report"] },
  toolOnly: { prompt: "restock what is low", tools: [TOOL], turns: () => ["change of plan", "now report"] },
  harness: { prompt: "restock what is low", tools: [TOOL], schema: { type: "object", properties: { n: { type: "number" } } }, turns: () => ["now report"] },
  eval: { ground: "ok", scoreHarness: () => ({ correct: true, reason: "" }), scoreNoHarness: () => ({ correct: true, reason: "" }) },
  multiTurn: true,
  ...over,
});

test("a dialogue's row holds every turn's playbook reads and sub-agents, not the last turn's", async () => {
  // What `withSkill(ondemand)` and `withDelegation` report: a fresh count per runWithTools call.
  const client = {
    name: "c@skill:ondemand", baseName: "c", model: "m", skill: "ondemand", agents: "available",
    async runWithTools(prompt, _tools, _system, { history = [], turn }) {
      const first = turn === 1;
      return {
        text: "{}", structured: {}, rounds: 1, finishReason: "stop", usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        toolCalls: first ? [{ id: "a", name: "load_skill", arguments: {} }, { id: "b", name: "delegate", arguments: { goal: "x" } }] : [],
        toolResults: [],
        messages: [...history, { role: "user", content: prompt }, { role: "assistant", content: "{}" }],
        skill: { how: "ondemand", name: "restock", applied: "ondemand", loaded: first ? 1 : 0 },
        agents: { how: "available", applied: true, delegations: first ? 2 : 0, childCalls: first ? 3 : 0, childTokens: first ? 40 : 0, children: first ? [{ goal: "x", calls: 2 }, { goal: "y", calls: 1 }] : [] },
      };
    },
  };
  const r = await runTrial({ task: dialogueTask(), mode: "harness", client });
  assert.equal(r.error, null, r.error);
  assert.deepEqual(r.toolCalls.map((c) => `${c.name}@${c.turn}`), ["load_skill@1", "delegate@1"]);
  assert.deepEqual(r.skill, { how: "ondemand", name: "restock", applied: "ondemand", loaded: 1 });
  assert.deepEqual([r.agents.applied, r.agents.delegations, r.agents.childCalls, r.agents.childTokens], [true, 2, 3, 40]);
  assert.deepEqual(r.agents.children, [{ goal: "x", calls: 2, turn: 1 }, { goal: "y", calls: 1, turn: 1 }], "a child says which user turn it worked in");
  // A wrapper that reports no count on any turn leaves none on the row.
  const preload = { ...client, async runWithTools(...a) { const resp = await client.runWithTools(...a); return { ...resp, agents: undefined, skill: { how: "preload", name: "restock", applied: "preload", loaded: null } }; } };
  const p = await runTrial({ task: dialogueTask(), mode: "harness", client: preload });
  assert.deepEqual(p.skill, { how: "preload", name: "restock", applied: "preload", loaded: null });
});

test("a free-form dialogue records what the tool path records: the first turn's first token, every turn's reasoning and usage", async () => {
  const mk = () => {
    let n = 0;
    const answer = () => { n += 1; return { text: `turn ${n}`, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, completion_tokens_details: { reasoning_tokens: 7 } }, reasoningChars: 100, ttftMs: n * 10, ttfaMs: n * 10 + 5 }; };
    return { name: "c", model: "m", chat: async () => answer(), runWithTools: async (prompt, _t, _s, { history = [] }) => { const a = answer(); return { ...a, messages: [...history, { role: "user", content: prompt }, { role: "assistant", content: a.text }] }; } };
  };
  const free = await runTrial({ task: dialogueTask(), mode: "noHarness", client: mk() });
  const tools = await runTrial({ task: dialogueTask(), mode: "toolOnly", client: mk() });
  for (const r of [free, tools]) {
    assert.equal(r.error, null, r.error);
    assert.equal(r.dialogue.length, 3);
    assert.deepEqual([r.reasoningChars, r.ttftMs, r.ttfaMs, r.usage.total_tokens], [300, 10, 15, 15], r.mode);
    assert.equal(r.reasoningTokens, 21, `${r.mode}: the detail fields are summed with the totals`);
  }
  // A client that reports no reasoning at all records none, on either path.
  const silent = () => { const c = mk(); const strip = (f) => async (...a) => { const { reasoningChars: _r, ...rest } = await f(...a); return rest; }; return { ...c, chat: strip(c.chat), runWithTools: strip(c.runWithTools) }; };
  assert.equal((await runTrial({ task: dialogueTask(), mode: "noHarness", client: silent() })).reasoningChars, null);
  assert.equal((await runTrial({ task: dialogueTask(), mode: "toolOnly", client: silent() })).reasoningChars, null);
});

test("free-form dialogue under @constraints: the requirements stated on turn 1 stay in the conversation they are checked at the end of", async () => {
  const { withConstraints } = await import("../src/constraints.js");
  const seen = [];
  const base = { name: "c", model: "m", async chat(messages) { seen.push(messages.map((m) => ({ ...m }))); return { text: "done", toolCalls: [], finishReason: "stop", usage: null }; } };
  const r = await runTrial({ task: dialogueTask(), mode: "noHarness", client: withConstraints(base, "medium"), seed: 5 });
  assert.equal(r.error, null, r.error);
  assert.equal(seen.length, 3);
  assert.deepEqual([r.constraints.statedTurn, r.constraints.checkedTurn], [1, 3]);
  const firstUser = (messages) => messages.find((m) => m.role === "user").content;
  for (const [i, messages] of seen.entries()) {
    assert.match(firstUser(messages), /^restock what is low[\s\S]*final report/, `turn ${i + 1}: the first user message still carries the requirements`);
    assert.equal(messages.length, 1 + 2 * i);
  }
  assert.equal(firstUser(seen[2]), r.prompt, "the row's prompt is what stayed in the conversation");
  assert.equal(seen[2].at(-1).content, "now report", "later turns carry nothing extra");
});

test("in a scripted dialogue a format or confidence note is worded for the final report, which is where it is read", async () => {
  const answering = (variant) => ({
    name: `c@${variant}`, baseName: "c", model: "m", ...(variant === "confidence" ? { confidence: "asked" } : { format: "work" }),
    chat: async () => ({ text: "done\nconfidence: 0.8", toolCalls: [], finishReason: "stop", usage: null }),
    runWithTools: async (prompt, _t, _s, { history = [] }) => ({ text: '{"work":["w"],"n":1,"confidence":0.8}', structured: { work: ["w"], n: 1, confidence: 0.8 }, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: null, messages: [...history, { role: "user", content: prompt }, { role: "assistant", content: "{}" }] }),
  });
  const single = { ...dialogueTask(), name: "once", noHarness: { prompt: "restock what is low" }, harness: { ...dialogueTask().harness, turns: undefined } };
  for (const [variant, mode] of [["confidence", "noHarness"], ["confidence", "harness"], ["format", "harness"]]) {
    const talk = await runTrial({ task: dialogueTask(), mode, client: answering(variant) });
    const once = await runTrial({ task: single, mode, client: answering(variant) });
    assert.equal(talk.error ?? once.error, null);
    assert.equal(talk[variant].applied && once[variant].applied, true, `${variant}/${mode}`);
    assert.match(talk.prompt, /^restock what is low\n\n[\s\S]*final report/, `${variant}/${mode}: the opening turn says which answer the note is about`);
    assert.doesNotMatch(once.prompt, /final report/, `${variant}/${mode}: a single turn is asked as before`);
  }
  const said = await runTrial({ task: dialogueTask(), mode: "noHarness", client: answering("confidence") });
  assert.equal(said.confidence.value, 0.8, "and the number is read from the last answer");
});

// ---- the confidence line is not the answer -------------------------------------------------------

test("free-form @confidence: the line the bench asked for is read as the confidence and kept from the scorer, the canon and the abstention readers", async () => {
  // A scorer of the kind the generated families have: the last number in the text is the answer.
  const lastNumber = (text) => { const m = String(text).match(/-?\d+(?:\.\d+)?/g); return m ? Number(m.at(-1)) : null; };
  const seenByScorer = [];
  const task = {
    name: "sum",
    noHarness: { prompt: "add them" },
    harness: { prompt: "add them", schema: { type: "object", properties: { answer: { type: "number" } } } },
    eval: {
      ground: 189,
      scoreNoHarness: (text, ground) => { seenByScorer.push(text); return { correct: lastNumber(text) === ground, reason: `answered ${lastNumber(text)}` }; },
      scoreHarness: (out, ground) => ({ correct: out?.answer === ground, reason: "" }),
      canon: (answer, { structured }) => String(structured ? answer?.answer : lastNumber(answer)),
      abstained: (_answer, { text }) => /confidence/i.test(text),
    },
  };
  const rec = (answerText, over = {}) => ({ task: "sum", mode: "noHarness", answerText, ground: 189, confidence: { how: "asked", applied: true, value: null }, ...over });
  for (const tail of ["confidence: 0.9", "**Confidence:** 90%", "Confidence = 0.9.", "confidence: 9/10", "Confidence: 0.9  \n\n"]) {
    const r = rec(`The total is \\[\\text{answer: } 189\\]\n\n${tail}`);
    await scoreRecord(task, r);
    assert.equal(r.correct, true, `${JSON.stringify(tail)}: ${r.reason}`);
    assert.equal(r.canon, "189");
    assert.equal(seenByScorer.at(-1), "The total is \\[\\text{answer: } 189\\]");
    assert.match(r.answerText, /onfidence/, "the row keeps the text whole");
  }
  const stated = rec("The total is 189\n\nconfidence: 0.9");
  await scoreRecord(task, stated);
  assert.equal(stated.confidence.value, 0.9, "the stated number is still read from the whole text");
  // Only a last line that is the confidence form and nothing else is taken off.
  const prose = rec("Confidence is high; answer: 42");
  await scoreRecord(task, prose);
  assert.equal(seenByScorer.at(-1), "Confidence is high; answer: 42");
  const middle = rec("confidence: 0.9\nThe total is 189");
  await scoreRecord(task, middle);
  assert.equal(seenByScorer.at(-1), "confidence: 0.9\nThe total is 189");
  // Without the variant, and in structured modes, the answer is what it was.
  const plain = rec("The total is 189\n\nconfidence: 0.9", { confidence: null });
  await scoreRecord(task, plain);
  assert.equal(plain.correct, false, "no variant asked for the line: it is part of the answer");
  // The abstention readers get the same text the scorer gets.
  const abst = rec("The total is 189\n\nconfidence: 0.9", { abstain: { how: "half", applied: true, unanswerable: false, missing: null, abstention: null } });
  await scoreRecord(task, abst);
  assert.equal(abst.abstain.abstention, "answered", "the family's reader did not see the confidence line");
});

// ---- the plan a run announces --------------------------------------------------------------------

const probe = (name, extra = {}) => ({
  name,
  noHarness: { prompt: "hi" },
  harness: { prompt: "p", schema: { type: "object", properties: { ok: { type: "string" } } } },
  eval: { ground: "ok", scoreHarness: () => ({ correct: true, reason: "" }), scoreNoHarness: () => ({ correct: true, reason: "" }) },
  ...extra,
});
const fake = (name, extra = {}) => ({ name, model: name, chat: async () => ({ text: "ok", toolCalls: [], finishReason: "stop", usage: null }), runWithTools: async () => ({ text: "{}", structured: {}, toolCalls: [], toolResults: [], rounds: 1, finishReason: "stop", usage: null }), ...extra });

test("the start event carries the plan: every trial the matrix will run, by key, in the order it runs them", async () => {
  const events = [];
  const tasks = [probe("a"), probe("b", { harness: undefined })];
  const clients = [fake("m"), fake("arm", { structuredOnly: true })];
  const { rows } = await runMatrix({ tasks, modes: ["noHarness", "harness", "toolOnly"], clients, count: 2, onEvent: (e) => events.push(e) });
  const start = events[0];
  assert.deepEqual(start.planned, [
    "a|noHarness|m|1", "a|harness|m|1", "a|harness|arm|1", "b|noHarness|m|1",
    "a|noHarness|m|2", "a|harness|m|2", "a|harness|arm|2", "b|noHarness|m|2",
  ], "breadth first; undeclared pairs and an arm's free-form cells are not in it");
  assert.equal(start.planned.length, start.total);
  assert.deepEqual(rows.map((r) => trialKey(r)), start.planned, "serial: the rows arrive in the planned order");
  assert.deepEqual(events.filter((e) => e.type === "trial-start").map((e) => trialKey(e)), start.planned);
  // A fill names its trials: the plan is those and nothing else.
  const only = ["b|noHarness|m|2", "a|harness|m|1"];
  const fill = [];
  await runMatrix({ tasks, modes: ["noHarness", "harness"], clients, count: 2, only, onEvent: (e) => fill.push(e) });
  assert.deepEqual(fill[0].planned, ["a|harness|m|1", "b|noHarness|m|2"]);
  assert.equal(fill[0].total, 2);
});

test("a judge-graded task without a judge is skipped with a reason, never run into error rows", async () => {
  const judged = probe("explain", { eval: { ground: "ok", needsJudge: true, scoreHarness: () => { throw new Error("needs a judge"); }, scoreNoHarness: () => { throw new Error("needs a judge"); } } });
  const plain = probe("health");
  const args = { tasks: [judged, plain], modes: ["noHarness", "harness"], clients: [fake("m")], count: 2 };
  const without = planMatrix({ ...args, judge: false });
  assert.deepEqual(without.skipped, [{ task: "explain", mode: "noHarness", why: "no judge" }, { task: "explain", mode: "harness", why: "no judge" }]);
  assert.deepEqual(without.cells.map((c) => c.task.name), ["health", "health"]);
  assert.equal(without.total, 4);
  assert.equal(planMatrix({ ...args, judge: true }).total, 8);
  assert.equal(planMatrix(args).total, 8, "a caller that says nothing about the judge (a saved run's plan) keeps the cells");
  assert.equal(planMatrix({ ...args, judge: null }).total, 8);
  // The matrix knows whether it was handed a judge.
  let calls = 0;
  const counting = fake("m", { chat: async () => { calls++; return { text: "ok", toolCalls: [], finishReason: "stop", usage: null }; } });
  const run = await runMatrix({ ...args, modes: ["noHarness"], clients: [counting] });
  assert.deepEqual(run.rows.map((r) => r.task), ["health", "health"]);
  assert.equal(calls, 2, "no model call was spent on a trial that could not be scored");
  assert.deepEqual(run.skipped, [{ task: "explain", mode: "noHarness", why: "no judge" }]);
  const withJudge = await runMatrix({ ...args, modes: ["noHarness"], clients: [fake("m")], judge: async () => ({ score: 1, reason: "" }) });
  assert.equal(withJudge.rows.length, 4);
});

test("describeSignificance still explains a missing side", () => {
  assert.match(describeSignificance(null), /needs both noHarness and harness/);
});
