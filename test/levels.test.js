// Open levels: a family with a numeric knob mints `<family><level>` on demand. The registry's part
// (names, ranges, the maps) and the instances themselves — minted here at the ends of each range
// and along each ladder, the scenario families against the webserver run in-process.
import { test, after } from "node:test";
import assert from "node:assert/strict";

process.env.PORT = "0";
const { server } = await import("../webserver/server.js");
await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
process.env.SUT_PORT = String(server.address().port);
const { tasks, getTask, families, listTasks, taskInfo, capabilityMap, levelMap, seededMap } = await import("../src/tasks/registry.js");
const { MODE_NAMES, runTrial, summarize, planMatrix } = await import("../src/runner.js");
const { seedFor } = await import("../src/tasks/gen.js");
after(() => server.close());

const fam = (name) => families().find((f) => f.family === name);
const ctxOf = (task, seed, mode = "harness") => task.setup({ mode, index: 1, seed, client: { name: "fake:m", model: "m" } });

test("a registered name is the registered task, and a minted level is one object however often it is asked for", () => {
  for (const t of tasks) assert.equal(getTask(t.name), t);
  const a = getTask("wordmath9");
  assert.equal(getTask("wordmath9"), a);
  assert.deepEqual([a.name, a.family, a.level], ["wordmath9", "wordmath", 9]);
  assert.equal(tasks.some((t) => t.name === "wordmath9"), false, "minting adds nothing to the registered list: `all`, the suites and the gates are unchanged");
  assert.equal(listTasks().length, tasks.length);
});

test("names: plain levels, sizes in thousands for the needles, and an error that says the range", () => {
  assert.deepEqual([getTask("needle64k").level, getTask("needlehop16k").family], [64000, "needlehop"]);
  assert.equal(getTask("restock20").maxRounds, 48);
  assert.throws(() => getTask("wordmath99"), /wordmath mints wordmath1 to wordmath12/);
  assert.throws(() => getTask("wordmath0"), /wordmath mints/);
  assert.throws(() => getTask("needle64"), /named in thousands of tokens, e\.g\. needle4k/);
  assert.throws(() => getTask("needle1k"), /needle mints needle2k to needle400k/);
  assert.throws(() => getTask("wordmath4k"), /levels are plain numbers/);
  assert.throws(() => getTask("lineup9"), /lineup mints lineup4 to lineup7/);
  // A tiered family is hand-built levels: nothing mints between them.
  for (const n of ["code5", "extract7", "dialogue9", "toolpick9", "convert0", "logicgrid5", "datecalc2"]) assert.throws(() => getTask(n), new RegExp(`^Error: unknown task: ${n}$`));
  assert.throws(() => getTask("nosuch3"), /^Error: unknown task: nosuch3$/);
  assert.throws(() => getTask("wordmath04"), /did you mean wordmath4\?/);
});

test("families(): every family with a level, its ladder in ascending order with the registered levels on it", () => {
  const all = families();
  assert.deepEqual(all.map((f) => f.family).sort(), [...new Set(tasks.filter((t) => t.family).map((t) => t.family))].sort());
  for (const f of all) {
    assert.deepEqual(f.ladder, [...f.ladder].sort((a, b) => a - b), f.family);
    for (const l of f.levels) assert.ok(f.ladder.includes(l), `${f.family} ${l} is on its ladder`);
    for (const l of f.ladder) {
      const t = f.taskFor(l);
      assert.deepEqual([t.family, t.level, t.name], [f.family, l, f.nameOf(l)]);
      if (f.open) assert.ok(l >= f.min && l <= f.max, `${f.family} ${l} is inside its range`);
    }
    if (!f.open) { assert.deepEqual(f.ladder, f.levels); assert.throws(() => f.taskFor(f.levels.at(-1) + 1), /has no level/); }
  }
  assert.equal(fam("code").open, false);
  assert.equal(fam("restock").open, true);
});

test("the maps cover the registered tasks and the names given, and leave an unknown name out", () => {
  const caps = capabilityMap(["wordmath9", "bogus7"]);
  assert.deepEqual(caps.wordmath9, getTask("wordmath4").capabilities);
  assert.equal("bogus7" in caps, false);
  assert.equal(Object.keys(capabilityMap()).length, tasks.length);
  assert.deepEqual(levelMap(["needle64k"]).needle64k, { family: "needle", level: 64000 });
  assert.equal(seededMap(["restock20"]).restock20, true);
  assert.equal(seededMap().health, false);
  const info = taskInfo("restock20");
  assert.deepEqual([info.name, info.family, info.level, info.registered, info.range.min, info.range.max], ["restock20", "restock", 20, false, 1, 30]);
  assert.equal(taskInfo("restock6").registered, true);
  assert.equal(taskInfo("health").range, null);
  assert.equal(taskInfo("bogus7"), null);
  assert.deepEqual(taskInfo("lookup").ungrounded, ["noHarness", "schemaOnly"]);
});

test("generated families mint a sound instance at both ends of their range: a prompt for every mode and a truth", async () => {
  for (const name of ["wordmath", "tally", "lineup"]) {
    const f = fam(name);
    for (const level of [f.min, f.max, ...f.ladder]) {
      const task = f.taskFor(level);
      for (const seed of [1, 2, 3]) {
        const ctx = await ctxOf(task, seedFor(seed, task.name, 1));
        for (const mode of MODE_NAMES) {
          if (!task[mode]) continue;
          const prompt = typeof task[mode].prompt === "function" ? task[mode].prompt(ctx) : task[mode].prompt;
          assert.ok(typeof prompt === "string" && prompt.length > 20, `${task.name}/${mode}`);
        }
        const ground = typeof task.eval.ground === "function" ? await task.eval.ground({ mode: "harness", toolCalls: [], toolResults: [], structured: null, answerText: "", ctx }) : task.eval.ground;
        assert.ok(ground !== null && ground !== undefined, `${task.name} has a truth`);
      }
    }
  }
  // The knob is what the instance is made of.
  assert.equal((await ctxOf(getTask("tally150"), 7)).rows.length, 150);
  assert.equal((await ctxOf(getTask("lineup7"), 7)).names.length, 7);
  const twelve = await ctxOf(getTask("wordmath12"), 7);
  assert.equal(twelve.steps, 12);
  assert.ok(twelve.ops.length >= 12 && Number.isInteger(twelve.answer), "at least twelve operations, and an integer at the end of them");
});

test("scenario families mint what the level says, at both ends: the webserver holds that many low items, ids, hops and pages", async () => {
  for (const low of [1, 4, 20, 30]) {
    const ctx = await ctxOf(getTask(`restock${low}`), 11);
    assert.equal(ctx.items.filter((i) => i.qty < i.min).length, low, `restock${low}`);
  }
  for (const n of [2, 6, 16]) {
    const ctx = await ctxOf(getTask(`fanout${n}`), 11);
    assert.equal(new Set(ctx.ids).size, n, `fanout${n} asks for ${n} distinct items`);
    assert.ok(ctx.ids.every((id) => ctx.items.some((i) => i.id === id)));
  }
  for (const hops of [2, 10, 16]) {
    const task = getTask(`follow${hops}`);
    const ctx = await ctxOf(task, 11);
    const ground = await task.eval.ground({ mode: "harness", toolCalls: [], toolResults: [], structured: null, answerText: "", ctx });
    assert.ok(ground?.end?.id, `follow${hops} lands somewhere`);
    assert.equal(ground.path.length, hops + 1, `follow${hops} visits ${hops + 1} items`);
    assert.equal(new Set(ground.path).size, hops + 1, "without passing an item twice");
    assert.equal(task.maxRounds, hops + 4);
  }
  for (const pages of [2, 5, 7]) {
    const ctx = await ctxOf(getTask(`paged${pages}`), 11);
    assert.deepEqual([ctx.pages, ctx.size, ctx.low.length], [pages, pages * 8, pages * 2], `paged${pages}`);
  }
  for (const k of [4, 6]) {
    const ctx = await ctxOf(getTask(`clarify${k}`), 11);
    assert.equal(ctx.items.filter((i) => i.qty < i.min).length, k, `clarify${k} has ${k} candidates`);
  }
});

test("a needle of any size in range: the log is about that many tokens and the question has its answer", async () => {
  for (const name of ["needle4k", "needle16k", "needlehop4k"]) {
    const task = getTask(name);
    const ctx = await ctxOf(task, 5, "noHarness");
    const tokens = Math.round((ctx.text ?? "").length / 4);
    assert.ok(tokens > task.level * 0.5 && tokens < task.level * 2, `${name}: about ${task.level} tokens, got ~${tokens}`);
    assert.ok(task.noHarness.prompt(ctx).includes(ctx.text.slice(0, 80)), "the free-form prompt carries the log");
  }
});

test("a minted level runs, plans and summarizes like any task: a trial, a row with its family and level, a point on the curve", async () => {
  const task = getTask("wordmath9");
  const seed = seedFor(3, task.name, 1);
  const truth = (await ctxOf(task, seed)).answer;
  const client = { name: "fake:m", model: "m", async chat() { return { text: `answer: ${truth}`, usage: null, finishReason: "stop" }; }, async runWithTools() { return { text: JSON.stringify({ work: [], answer: truth }), structured: { work: [], answer: truth }, toolCalls: [], toolResults: [], rounds: 1, usage: null, finishReason: "stop" }; } };
  const row = await runTrial({ task, mode: "noHarness", client, index: 1, seed });
  assert.equal(row.error, null);
  assert.equal(row.correct, true, row.reason);
  assert.deepEqual([row.task, row.seeded], ["wordmath9", true]);
  const plan = planMatrix({ tasks: [task, getTask("wordmath4")], modes: ["noHarness"], clients: [client], count: 2 });
  assert.equal(plan.total, 4);
  const rows = [row, { ...row, task: "wordmath4", correct: false, reason: "answered 1, expected 2" }];
  const s = summarize(rows, { capabilitiesOf: capabilityMap(rows.map((r) => r.task)), levelsOf: levelMap(rows.map((r) => r.task)) });
  assert.deepEqual(s.curves.wordmath.levels, [4, 9]);
  assert.deepEqual(s.curves.wordmath.byClient["fake:m"].noHarness.points.map((p) => [p.level, p.correct]), [[4, 0], [9, 1]]);
  assert.ok(s.capabilities.arithmetic.tasks.includes("wordmath9"));
});

// ---- a range starts where the question is well posed ---------------------------------------------

test("follow starts at two hops: a one-hop chain has no pointer to cut, so its unanswerable half would still have its answer", async () => {
  const f = fam("follow");
  assert.equal(f.min, 2);
  assert.equal(f.ladder[0], 2);
  assert.throws(() => getTask("follow1"), /^Error: unknown task: follow1 — follow mints follow2 to follow16$/);
  assert.equal(taskInfo("follow1"), null);
  assert.deepEqual([taskInfo("follow3").range.min, taskInfo("follow3").range.max], [2, 16]);
  // At the bottom of the range the unanswerable variant is unanswerable: the cut leaves no landing item.
  for (const level of [f.min, f.ladder[1]]) {
    const task = f.taskFor(level);
    for (let i = 1; i <= 8; i++) {
      const ctx = await task.setup({ mode: "harness", index: i, seed: seedFor(7, task.name, i), client: { name: "fake:m", model: "m" } });
      const cut = await task.unanswerable(ctx);
      const ground = await task.eval.ground({ mode: "harness", toolCalls: [], toolResults: [], structured: null, answerText: "", ctx: cut });
      assert.equal(ground.end ?? null, null, `${task.name} #${i}: cut at ${cut.deadEnd}, and the chain still lands on ${ground.end?.id}`);
      assert.ok(cut.deadEndAt < level, `${task.name} #${i}: the cut is before the last hop`);
    }
  }
});

test("tally starts at twenty rows: under that, too many questions ask for the largest value in a region with no ticket", async () => {
  const { generate } = await import("../src/tasks/tally.js");
  const f = fam("tally");
  assert.equal(f.min, 20);
  assert.equal(f.ladder[0], 20, "the gauge's bottom rung decides \"under the ladder\": it is a level whose questions have answers");
  assert.throws(() => getTask("tally5"), /^Error: unknown task: tally5 — tally mints tally20 to tally300$/);
  assert.throws(() => getTask("tally10"), /tally mints tally20 to tally300/);
  assert.equal(getTask("tally20"), tasks.find((t) => t.name === "tally20"), "the registered level is the bottom of the range");
  // Scored against 0, so "there are none" is a miss: how often the range's own bottom asks that.
  const empty = (n, trials = 2000) => { let bad = 0; for (let i = 1; i <= trials; i++) { const g = generate(seedFor(7, `tally${n}`, i), n); if (g.query?.aggregate === "max_days" && !g.rows.some((r) => r.region === g.query.region)) bad++; } return bad / trials; };
  for (const level of new Set([f.min, f.ladder[0]])) assert.ok(empty(level) < 0.005, `tally${level}: ${(100 * empty(level)).toFixed(2)} % of instances ask about an empty region`);
});

test("needle tells a gauge which trial index every visit of a level runs, so the walk asks one kind of question at every size", async () => {
  const f = fam("needle");
  assert.deepEqual([1, 2, 3, 4].map((v) => f.indexFor(v)), [1, 4, 7, 10]);
  assert.match(f.asks, /one kind of question at every trial: the latency recorded for one planted request/);
  // The real task, at the indexes the rule gives: the same kind of question at every visit of every rung …
  const kinds = new Set(), byVisit = new Set();
  for (const level of [f.ladder[0], f.ladder[2]]) {
    const task = f.taskFor(level);
    for (let visit = 1; visit <= 6; visit++) {
      const ruled = await task.setup({ mode: "noHarness", index: f.indexFor(visit), seed: seedFor(7, task.name, f.indexFor(visit)), client: { name: "fake:m", model: "m" } });
      kinds.add(ruled.kind);
      assert.match(ruled.question, /^What latency \(in ms\) was recorded for request /);
      byVisit.add((await task.setup({ mode: "noHarness", index: visit, seed: seedFor(7, task.name, visit), client: { name: "fake:m", model: "m" } })).kind);
    }
  }
  assert.deepEqual([...kinds], ["single"]);
  assert.deepEqual([...byVisit].sort(), ["agg", "multi", "single"], "numbered by visit, a rung's trials rotate through all three kinds: what the rule is for");
  // … and every other family numbers its visits as before: the n-th visit is trial n.
  for (const other of families().filter((x) => x.family !== "needle")) {
    assert.deepEqual([1, 2, 5].map((v) => other.indexFor(v)), [1, 2, 5], other.family);
    assert.equal(other.asks, null, other.family);
  }
  // Driven: a gauge over the registry's needle family asks the first kind only, and says so in its header.
  const { runGauge, describeGauge } = await import("../src/gauge.js");
  const asked = [];
  const { gauge, rows } = await runGauge({
    client: { name: "fake:m", model: "m" }, families: [f], mode: "noHarness", instanceSeed: 7, maxTrials: 6,
    runOne: async ({ task, mode, index, seed }) => { const ctx = await task.setup({ mode, index, seed, client: { name: "fake:m", model: "m" } }); asked.push(ctx.kind); return { task: task.name, mode, client: "fake:m", index, seed, correct: true }; },
  });
  assert.deepEqual([...new Set(asked)], ["single"]);
  assert.deepEqual(rows.map((r) => [r.task, r.index]).slice(0, 4), [["needle16k", 1], ["needle16k", 4], ["needle32k", 1], ["needle32k", 4]]);
  assert.match(describeGauge(gauge).split("\n")[1], /^ +needle asks one kind of question at every trial: the latency recorded for one planted request/);
});
