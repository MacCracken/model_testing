// Frozen reference rows: what a row says it was asked (two runs of one instance say the same, a changed
// rendering says something else), what a freeze takes and leaves, the file it writes, and a checkpoint
// set against it with no other result file on the machine. Every row here is a real trial, run against
// the webserver in-process by a client that makes no request.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.PORT = "0";
const { server } = await import("../webserver/server.js");
await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
process.env.SUT_PORT = String(server.address().port);
const { tasks, getTask } = await import("../src/tasks/registry.js");
const { runTrial } = await import("../src/runner.js");
const { seedFor } = await import("../src/tasks/gen.js");
const { toolPrints } = await import("../src/asked.js");
const { remint: remintLog } = await import("../src/tasks/needle.js");
const { askedOf, askedToday, slimRow, freezeClient, thaw, loadReference, referenceText, pairable, outdated } = await import("../src/reference.js");
const { referenceCommand } = await import("../src/reference-cli.js");
const { savedRowsOf, cardCommand } = await import("../src/cli-extra.js");
const { newStaircase, estimateOf, newestReadings, describeLadders, ladderTable } = await import("../src/gauge.js");
const { scorersChangedSince, benchVersions } = await import("../src/version.js");
after(() => server.close());

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const SEED = 2026, KNOWN = "openai:gpt-known", MINE = "local:ckpt-1";
const clone = (v) => structuredClone(v);

// A client that answers what `says(task, index, ctx)` gives, right where it says nothing else.
function client(name, says = () => null, extra = {}) {
  const reply = async (opts) => {
    const { ctx, task, mode } = opts, said = says(task.name, opts.seed, ctx) ?? ctx?.answer ?? "";
    const text = ["harness", "schemaOnly"].includes(mode) ? JSON.stringify({ work: ["x"], answer: said }) : `answer: ${said}`;
    return { text, structured: ["harness", "schemaOnly"].includes(mode) ? JSON.parse(text) : null, toolCalls: [], toolResults: [], rounds: 1, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, ...extra };
  };
  return { name, model: name.split(":")[1], provider: name.split(":")[0], chat: (_m, _t, opts) => reply(opts), runWithTools: (_p, _t, _s, opts) => reply(opts) };
}
const trial = (c, task, mode, index, seed = SEED) => runTrial({ task: getTask(task), mode, client: c, index, seed: seedFor(seed, task, index), pricing: () => ({ usd: 0.00029, currency: "USD" }) });
const matrix = async (c, names, modes, count, seed = SEED) => { const rows = []; for (const t of names) for (const m of modes) if (getTask(t)[m]) for (let i = 1; i <= count; i++) rows.push(await trial(c, t, m, i, seed)); return rows; };
const at = (rows, day) => rows.map((r) => ({ ...r, startedAt: `2026-12-${day}T10:00:00.000Z` }));
const runFile = (id, rows, over = {}) => ({ id, createdAt: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T10:00:00.000Z`, status: "done", source: "cli", parent: null, warnings: [], versions: { bench: "0.5.0", git: "abc1234", dirty: false }, ...over, config: { tasks: [...new Set(rows.map((r) => r.task))], modes: [...new Set(rows.map((r) => r.mode))], clients: [...new Set(rows.map((r) => r.client))], count: 4, instanceSeed: SEED, modelParams: {}, judge: null, ...over.config }, rows });

// A results directory with some runs in it, a place for the frozen file, and what a command printed.
function home(runs = []) {
  const root = mkdtempSync(join(tmpdir(), "hb-ref-")), dir = join(root, "runs"), path = join(root, "reference", `${SEED}.json`);
  mkdirSync(dir);
  const put = (run) => writeFileSync(join(dir, `${run.id}.json`), JSON.stringify(run));
  runs.forEach(put);
  const cmd = async (fn, args, over = {}) => { const out = [], err = []; const code = await fn(args, { dir, log: (m) => out.push(String(m)), error: (m) => err.push(String(m)), now: new Date("2026-12-24T12:00:00Z"), ...over }); return { code, out: out.join("\n"), err: err.join("\n") }; };
  return { root, dir, path, put, reference: (args, over) => cmd(referenceCommand, args, over), card: (args) => cmd(cardCommand, args), done: () => rmSync(root, { recursive: true, force: true }) };
}

// ---- what a row was asked ---------------------------------------------------------------------------

test("one instance gives one print in two runs of today's code, whatever ids the webserver minted and whatever the model answered", async () => {
  const a = client("local:a"), b = client("local:b", () => "Which item do you mean?");
  let compared = 0, cut = 0;
  for (const task of tasks.filter((t) => t.source !== "public" && !t.eval.needsJudge && t.family !== "code")) {
    for (const mode of ["noHarness", "harness", "schemaOnly", "toolOnly"].filter((m) => task[m])) {
      const [x, y] = [await trial(a, task.name, mode, 1), await trial(b, task.name, mode, 1)];
      assert.ok(!x.error && !y.error, `${task.name} ${mode}: ${x.error ?? y.error}`);
      const [p, q] = [askedOf(x, task), askedOf(y, task)];
      assert.ok(p?.asked, `${task.name} ${mode} says what it was asked`);
      assert.deepEqual(p, q, `${task.name} ${mode}`);
      assert.equal(p.tools === "", !(x.tools?.length > 0));
      if (/truncated in the record/.test(x.prompt)) cut++;
      compared++;
    }
  }
  assert.ok(compared > 150 && cut >= 6, `${compared} cells, ${cut} with a prompt the record cuts`);
  // The other trial of the task is another question.
  const other = await trial(a, "wordmath4", "harness", 2);
  assert.notEqual(askedOf(other, getTask("wordmath4")).asked, askedOf(await trial(a, "wordmath4", "harness", 1), getTask("wordmath4")).asked);
});

test("a changed rendering gives another print: the prompt, the schema, a scripted turn, the inventory, a document, a log, a tool", async () => {
  const c = client(MINE);
  const cases = [
    ["wordmath4", "harness", "a word of the prompt", (r) => { r.prompt = r.prompt.replace("Use calc", "Use the calc tool"); }],
    ["wordmath4", "harness", "the schema in the system prompt", (r) => { r.system = r.system.replace('"answer"', '"result"'); }],
    ["dialogue3", "harness", "a turn the user's script holds", (r) => { r.dialogue[1].user += " Thanks."; }],
    ["restock3", "harness", "the inventory behind the same prompt", (r) => { r.ctx.items[0].qty += 1; }],
    ["extract4", "harness", "the layout of a document it fetches", (r) => { r.ctx.docs[0].print = "0000000"; }],
    ["needle8k", "harness", "a line of the log it searches", (r) => { r.ctx.print = "0000000"; }],
    ["needle32k", "noHarness", "the end of a prompt the record cut", (r) => { r.ctx.question = r.ctx.question.replace("latency", "delay"); }],
    ["needle32k", "noHarness", "the length of a prompt the record cut", (r) => { r.prompt = r.prompt.replace(/(\d+) characters in total/, (_, n) => `${Number(n) + 1} characters in total`); }],
  ];
  for (const [name, mode, what, change] of cases) {
    const row = await trial(c, name, mode, 1), before = askedOf(row, getTask(name)), other = clone(row);
    change(other);
    assert.notDeepEqual(other, row, `${what}: the case changes something`);
    assert.notEqual(askedOf(other, getTask(name)).asked, before.asked, what);
    assert.equal(askedOf(other, getTask(name)).tools, before.tools);
  }
  // A tool reworded shows in the other print, and says so on its own.
  const row = await trial(c, "wordmath4", "harness", 1), told = askedOf(row, getTask("wordmath4"));
  assert.deepEqual(row.tools, toolPrints(getTask("wordmath4").harness.tools));
  const reworded = toolPrints(getTask("wordmath4").harness.tools.map((t) => ({ ...t, description: `${t.description} Thanks.` })));
  assert.deepEqual([askedOf({ ...row, tools: reworded }, getTask("wordmath4")).asked, askedOf({ ...row, tools: reworded }, getTask("wordmath4")).tools === told.tools], [told.asked, false]);
  // The turn a reacting user writes is the model's doing, and no part of the question.
  const ask = await trial(c, "clarify2", "harness", 1), reacted = clone(ask);
  reacted.dialogue[1].user = "something else";
  assert.deepEqual(askedOf(reacted, getTask("clarify2")), askedOf(ask, getTask("clarify2")));
});

test("a row from before rows kept their tools and prints is read with what is known of its day", async () => {
  const c = client(MINE), older = (row, startedAt) => { const r = clone(row); r.startedAt = startedAt; delete r.tools; delete r.ctx?.print; r.ctx?.docs?.forEach((d) => delete d.print); return r; };
  for (const [name, mode] of [["wordmath4", "harness"], ["needle8k", "harness"], ["needle32k", "noHarness"], ["extract2", "harness"], ["toolpick13", "toolOnly"], ["restock3", "harness"]]) {
    const row = await trial(c, name, mode, 1);
    assert.deepEqual(askedOf(older(row, "2026-12-24T21:02:00.000Z"), getTask(name)), askedOf(row, getTask(name)), `${name}: the same question, read from an older row`);
  }
  // The first needle rows kept the log itself, cut like a prompt: the same log is the same question, another is another.
  const log = older(await trial(c, "needle32k", "harness", 1), "2026-09-08T20:00:00.000Z"), kept = remintLog(log.ctx).text, cut = (text) => ({ ...log, ctx: { ...log.ctx, text: `${text.slice(0, 20_000)}\n…[context truncated in the record: ${text.length} characters in total]` } });
  assert.equal(askedOf(cut(kept), getTask("needle32k")).asked, askedOf(log, getTask("needle32k")).asked);
  assert.notEqual(askedOf(cut(kept.replace("latency=", "ms=")), getTask("needle32k")).asked, askedOf(log, getTask("needle32k")).asked);
  // `calc` said something else before 0.5.0, and something else again before 2026-09-10.
  const calc = await trial(c, "wordmath4", "harness", 1), told = ["2026-09-09T10:00:00.000Z", "2026-09-19T10:00:00.000Z", "2026-12-24T10:00:00.000Z"].map((d) => askedOf(older(calc, d), getTask("wordmath4")).tools);
  assert.equal(new Set(told).size, 3);
  assert.equal(told[2], askedOf(calc, getTask("wordmath4")).tools);
  // One that cannot say is not guessed at: compacted, of a mode that is gone, or a harness arm's.
  assert.equal(askedOf({ ...calc, prompt: null }, getTask("wordmath4")), null);
  assert.equal(askedOf({ ...calc, mode: "gone" }, getTask("wordmath4")), null);
  assert.equal(askedOf({ ...calc, harness: "codex" }, getTask("wordmath4")), null);
  const arm = await trial(client("codex:m", undefined, { harness: { kind: "codex" } }), "wordmath4", "harness", 1);
  assert.equal(arm.tools, null, "an arm on tools of its own was told of none of the bench's");
});

// A row saved before rows kept their tools does not say which it was told of, and is read as told of
// these. When this fails because a description or a parameter was changed on purpose: add the print it
// had, and the day it changed, to TOOLS_BEFORE in src/reference.js, then the new print here.
test("every tool reads as it did when rows began to keep its print", () => {
  const now = {};
  for (const t of tasks.filter((x) => x.source !== "public")) for (const m of ["harness", "toolOnly"]) for (const p of toolPrints(typeof t[m]?.tools === "function" ? t[m].tools({}) : t[m]?.tools)) { const [name, print] = p.split(":"); (now[name] ??= new Set()).add(print); }
  assert.deepEqual(Object.fromEntries(Object.entries(now).map(([k, v]) => [k, [...v].sort().join(" ")])), PINNED);
});
const PINNED = {
  add_time: "0tp54xj", calc: "19911wo", confirm_restock: "1d3b4ku", convert: "1ryd52f", count_items: "0cig0qw", count_log: "0zlqsrd", count_low_items: "08xxuu4", days_between: "1lrf5sk",
  find_item_by_name: "1wdd6m3", get_document: "0b9p0os", get_item: "1azibmb 1yfpvo8", get_item_min: "1o3vw9s", get_item_name: "1c7xih7", get_item_qty: "1u0pyiz", get_item_status: "1g1u0ln",
  get_item_target: "1xysas3", get_next_item: "0reb106", get_summary: "053p9ik 0o3s3oc", grep_log: "1yfa850", health: "1mxlrjc", hello: "0hd2fiw", list_items: "00scktn 0jl7tn4 0u9xsh2 1r6as4y",
  list_low_items: "02yldco", lookup: "1wmp8gm", query_rows: "1mg6geo", regex_match: "0uue5cw", run_tests: "1j12ivr", set_stock: "1liggw6", update_item: "0jsyobd", word_count: "0kz3tqo",
};

// ---- freezing ------------------------------------------------------------------------------------------

const passUpTo = (limit) => { const s = newStaircase({ ladder: [2, 3, 4, 5, 6, 8, 10, 12] }); for (let t = s.next(); t; t = s.next()) s.record(t.level <= limit, { timedOut: t.level > limit ? "writing" : false }); return { family: "wordmath", mode: "harness", ladder: s.ladder, path: s.trials, reversals: s.reversals, stopped: s.stopped, lost: 0, ...estimateOf(s.trials, s.ladder) }; };
const gaugeOver = (name, walk, mode = "harness") => ({ gauge: { client: name, mode, instanceSeed: SEED, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily: { wordmath: walk } } });

test("a freeze takes the newest scored row of each trial on the seed, and says what it left out", async () => {
  const names = ["wordmath4", "lineup4", "restock3"];
  const first = at(await matrix(client(KNOWN, (t) => (t === "lineup4" ? "nobody" : null)), names, ["harness", "noHarness"], 3), "01");
  const again = at(await matrix(client(KNOWN), ["wordmath4"], ["harness"], 2), "05");
  const own = clone(first.find((r) => r.task === "restock3"));
  own.ctx.seed = 99; own.index = 4; own.seed = seedFor(SEED, "restock3", 4); // an inventory of its own, as before 2026-09-16
  const lost = { ...clone(again[0]), index: 3, seed: seedFor(SEED, "wordmath4", 3), ctx: null, correct: false, error: "local: fetch failed", errorKind: "transport" };
  const h = home([
    runFile("20261201T100000-aaaa", [...first, own, ...at(await matrix(client(`${KNOWN}@abstain`), ["wordmath4"], ["harness"], 1), "02")], { rescored: [{ at: "2026-12-02T00:00:00.000Z", by: { bench: "0.5.0", git: "def5678", dirty: true } }] }),
    runFile("20261205T100000-bbbb", [...again, lost], { config: { modelParams: { effort: "none" } } }),
    runFile("20261206T100000-cccc", at(await matrix(client(KNOWN), ["wordmath4"], ["harness"], 2, 7), "06"), { config: { instanceSeed: 7 } }),
    runFile("20261207T100000-dddd", at(await matrix(client(KNOWN), ["wordmath4"], ["harness"], 2), "07"), { status: "running" }),
    runFile("20261208T100000-eeee", [], { ...gaugeOver(KNOWN, { ...passUpTo(5), flagged: 2 }), config: { clients: [KNOWN] } }),
    runFile("20261209T100000-ffff", [], { ...gaugeOver(KNOWN, { ...passUpTo(3), stopped: "endpoint" }, "noHarness"), config: { clients: [KNOWN] } }),
  ]);
  const saved = savedRowsOf([KNOWN], { dir: h.dir });
  const { block, left, unanswered, walks, cut } = freezeClient(saved, KNOWN, SEED, { now: new Date("2026-12-24T12:00:00Z"), by: { bench: "0.5.0", git: "abc1234", dirty: false } });
  assert.deepEqual(left, { "over an inventory minted from another seed than the trial's": 1, "of a run that is still going": 2 });
  assert.deepEqual(unanswered, {}, "the lost trial was answered in another run");
  assert.deepEqual([walks, cut], [1, ["wordmath noHarness"]], "a walk an outage cut is no reading");
  const ref = thaw({ instanceSeed: SEED, clients: { [KNOWN]: block } }, KNOWN);
  assert.equal(ref.rows.length, 18, "three tasks, two modes, three trials: one row each, none of the variant's, the other seed's or the lost trial's");
  const of = (task, mode, index) => ref.rows.find((r) => r.task === task && r.mode === mode && r.index === index);
  assert.deepEqual([1, 2, 3].map((i) => of("wordmath4", "harness", i).runId.slice(-4)), ["bbbb", "bbbb", "aaaa"], "the newest scored row of each, and an error row replaces nothing");
  // A frozen row is the saved one, cut down: every field a comparison reads comes back.
  const live = first.find((r) => r.task === "lineup4" && r.mode === "harness" && r.index === 2);
  const { startedAt: _a, ...frozen } = of("lineup4", "harness", 2), { startedAt: _b, ...slim } = slimRow({ ...live, savedIn: "20261201T100000-aaaa" });
  assert.deepEqual(frozen, slim);
  assert.deepEqual([frozen.correct, frozen.canon, frozen.failure, frozen.tokens, frozen.cost, frozen.seed], [false, "nobody", "value/wrong", 120, 0.00029, seedFor(SEED, "lineup4", 2)]);
  assert.deepEqual(block.runs["20261205T100000-bbbb"].params, { effort: "none" });
  assert.deepEqual(block.runs["20261201T100000-aaaa"].scored, { at: "2026-12-02T00:00:00.000Z", by: { bench: "0.5.0", git: "def5678", dirty: true } });
  // The walk comes back whole enough to read, and reads as the saved one.
  const reading = (gauges) => newestReadings(gauges, { client: KNOWN, mode: "harness" });
  const table = (gauges) => describeLadders(ladderTable([{ name: "x", readings: reading(gauges) }]));
  assert.equal(table(ref.gauges), table(saved.gauges));
  assert.match(table(ref.gauges), /\[t/, "the clock's part in a miss is kept");
  assert.equal(reading(ref.gauges).wordmath.flagged, 2, "and how many prompts the provider's filter had it pass over");
  h.done();
});

test("the file is a line per task and mode in a steady order, and a second freeze replaces one model and names what changed", async () => {
  const rows = at(await matrix(client(KNOWN), ["wordmath10", "wordmath4", "lineup4", "code1"], ["harness"], 4), "01"), theirs = at(await matrix(client("local:other"), ["wordmath4"], ["harness"], 2), "01");
  const h = home([runFile("20261201T100000-aaaa", [...rows, ...theirs])]);
  const args = ["freeze", "--clients", `${KNOWN},local:other`, "--out", h.path];
  const dry = await h.reference(args);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /openai:gpt-known\n  16 scored rows \(harness 16\) over 4 tasks, 0 gauge walks, from 1 run/);
  assert.match(dry.out, /dry run: add --yes to write/);
  assert.equal(existsSync(h.path), false, "a dry run writes nothing");
  assert.doesNotMatch(dry.out, /last scored before/);
  assert.match((await h.reference(args, { changedSince: (stamp) => (stamp?.git === "abc1234" ? ["src/json.js"] : null) })).out, /last scored before the scorers' code changed \(src\/json\.js\): 2 of 2 runs — score them again first/);
  assert.equal((await h.reference([...args, "--yes"])).code, 0);
  const text = readFileSync(h.path, "utf8"), lines = text.split("\n");
  assert.deepEqual(lines.filter((l) => /harness": /.test(l)).map((l) => l.trim().slice(1).split('"')[0]), ["wordmath4 harness", "code1 harness", "lineup4 harness", "wordmath4 harness", "wordmath10 harness"], "models, then tasks, by name and number");
  const cell = JSON.parse(lines.filter((l) => /"wordmath4 harness": /.test(l)).at(-1).replace(/^.*?: |,$/g, ""));
  assert.deepEqual([cell.trials, cell.right, cell.tokens, cell.cost, cell.asked.split(" ").length, "failed" in cell], ["1-4", "1111", [120, 120, 120, 120], [290, 290, 290, 290], 4, false]);
  assert.equal(referenceText(loadReference(h.path)), text, "read and written again it is the same file");
  // The saved run is re-scored, and a later run answers one trial again.
  const changed = clone(rows);
  changed.find((r) => r.task === "lineup4" && r.index === 3).correct = false;
  h.put(runFile("20261201T100000-aaaa", [...changed, ...theirs.map((r) => ({ ...r, correct: false }))]));
  const second = await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"], { now: new Date("2026-12-25T12:00:00Z") });
  assert.match(second.out, /against what is frozen \(2026-12-24\): 1 verdict changed\n    lineup4 · harness · #3: pass → fail/);
  assert.match(second.out, /kept as they are: local:other/);
  const now = readFileSync(h.path, "utf8").split("\n");
  assert.deepEqual(now.flatMap((l, i) => (l === lines[i] ? [] : [l.trim().slice(0, 17)])), ['"frozen": {"at":"', '"lineup4 harness"'], "two changed lines: the day, and the cell that moved");
  h.done();
});

test("what cannot be frozen is refused by name, and nothing is written", async () => {
  const h = home([runFile("20261201T100000-aaaa", at(await matrix(client(KNOWN), ["wordmath4"], ["harness"], 1), "01")), runFile("20261202T100000-bbbb", (await matrix(client("codex:m", undefined, { harness: { kind: "codex" } }), ["wordmath4"], ["harness"], 2)))]);
  const refused = async (args, re) => { const r = await h.reference([...args, "--out", h.path, "--yes"]); assert.equal(r.code, 1, args.join(" ")); assert.match(r.err, re); assert.equal(existsSync(h.path), false); };
  await refused(["freeze"], /freeze needs the models: --clients a,b/);
  await refused(["freeze", "--clients", " , "], /freeze needs the models/);
  await refused(["freeze", "--clients", `${KNOWN},local:never`], /local:never has nothing to freeze on instance seed 2026 — no saved row of it/);
  await refused(["freeze", "--clients", KNOWN, "--instance-seed", "7"], /has nothing to freeze on instance seed 7 — its saved runs are on 2026/);
  await refused(["freeze", "--clients", `${KNOWN}@abstain`], /a reference is a plain model, not a treated one — ask for openai:gpt-known/);
  await refused(["freeze", "--clients", "codex:m"], /codex:m has nothing to freeze on instance seed 2026: 2 rows of a harness arm, whose own prompt a row does not keep/);
  await refused(["freeze", "--client", KNOWN], /--client is not a flag of reference freeze — did you mean --clients\?/);
  await refused(["thaw"], /no "thaw" here/);
  writeFileSync(join(h.root, "7.json"), JSON.stringify({ format: 1, instanceSeed: 7, clients: {} }));
  assert.match((await h.reference(["freeze", "--clients", KNOWN, "--out", join(h.root, "7.json"), "--yes"])).err, /holds instance seed 7, not 2026/);
  for (const [body, re] of [["{", /cannot be read/], ["{}", /is not a file of reference rows/], [JSON.stringify({ format: 9, instanceSeed: SEED, clients: {} }), /is in format 9, and this bench reads 1/]]) {
    writeFileSync(join(h.root, "bad.json"), body);
    assert.match((await h.reference(["--file", join(h.root, "bad.json")])).err, re);
  }
  // A file that holds no model, or one with nothing in it, is said to be that by every reader, not read as an answer.
  for (const [clients, re] of [[{}, /bad\.json holds no model — freeze some/], [{ [KNOWN]: {} }, /bad\.json is damaged: openai:gpt-known has no runs in it/], [{ [KNOWN]: null }, /is damaged: openai:gpt-known/]]) {
    writeFileSync(join(h.root, "bad.json"), JSON.stringify({ format: 1, instanceSeed: SEED, clients }));
    for (const args of [[], ["compare", KNOWN], ["check"]]) { const r = await h.reference([...args, "--file", join(h.root, "bad.json")]); assert.deepEqual([r.code, re.test(r.err)], [1, true], r.err); }
  }
  h.done();
});

// ---- comparing -----------------------------------------------------------------------------------------

test("a checkpoint with one run on the machine is set against a frozen model: own tasks, anchors and gauges", async () => {
  const names = ["wordmath4", "wordmath6", "lineup4"];
  const anchor = (c, i, correct) => ({ client: c, task: "gsm8k", mode: "harness", index: i, seed: seedFor(SEED, "gsm8k", i), seeded: false, source: "public", prompt: `q${i}`, system: "s", ctx: { position: i, question: `q${i}`, answer: i }, correct, reason: "", error: null, canon: String(i), usage: { total_tokens: 50 }, startedAt: "2026-12-01T10:00:00.000Z" });
  const known = [...at(await matrix(client(KNOWN, (t) => (t === "wordmath6" ? 1 : null)), names, ["harness"], 4), "01"), ...[1, 2, 3].map((i) => anchor(KNOWN, i, true))];
  const freezer = home([runFile("20261201T100000-aaaa", known), runFile("20261202T100000-bbbb", [], { ...gaugeOver(KNOWN, passUpTo(4)), config: { clients: [KNOWN] } })]);
  assert.equal((await freezer.reference(["freeze", "--clients", KNOWN, "--out", freezer.path, "--yes"])).code, 0);

  // Another machine: the tracked file, and the checkpoint's own run. A reworded tool on one task, a trial lost on another.
  const mine = [...at(await matrix(client(MINE, (t) => (t === "lineup4" ? "nobody" : null)), names, ["harness"], 4), "20"), ...[1, 2, 3].map((i) => anchor(MINE, i, i > 1))];
  for (const r of mine) if (r.task === "wordmath4" && r.index > 2) r.tools = ["calc:0000000"];
  Object.assign(mine.find((r) => r.task === "wordmath6" && r.index === 4), { correct: false, error: "local:ckpt-1: fetch failed", errorKind: "transport" });
  const h = home([runFile("20261220T100000-cccc", mine, { config: { clients: [MINE] } })]);
  const env = { PATH: process.env.PATH, HOME: h.root, BENCH_ENV_FILE: "", RESULTS_DIR: h.root, REFERENCE_DIR: dirname(freezer.path) };
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: h.root, env }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.deepEqual(readdirSync(h.dir), ["20261220T100000-cccc.json"]);
  const got = cli("reference", "compare", MINE);
  assert.equal(got.code, 0, got.err);
  assert.match(got.out, /^A = openai:gpt-known · frozen 2026-12-24 in .*2026\.json\nB = local:ckpt-1 · harness · its saved runs on instance seed 2026\n/);
  assert.match(got.out, /the bench's own tasks: 9 paired trials in harness \(0 A-only, 0 B-only\)\n1 pair set aside — an error row is no answer \(error rows: 0 in A, 1 in B\)\n2 trials not compared — given tools that were described otherwise: wordmath4 2 \(A's rows are the older\)/);
  assert.match(got.out, /^wordmath6 +0% +100% +0 +0 +3 +0 +p=0\.250$/m, "what the frozen one missed");
  assert.match(got.out, /\n\nfamily +A +B +both .*\nwordmath +40% +100% +2 +0 +3 +0 +p=0\.250\n\noverall: A 66\.7% → B 55\.6% · paired 9: 3 up · 4 down · McNemar p=1\.00/, "a family frozen at two levels has a line of its own, as in `cli compare`");
  assert.match(got.out, /^same answer on 2 of 9 pairs that have one to compare$/m);
  assert.match(got.out, /^misses: A tool\/unused 3 · B value\/wrong 4$/m);
  assert.match(got.out, /public anchors, apart and never pooled with the above \(.*\): 3 paired trials in harness/);
  assert.match(got.out, /^overall: A 100\.0% → B 66\.7% · paired 3: 0 up · 1 down/m);
  assert.match(got.out, /local:ckpt-1 has no harness gauge here — walk it on the same instances with:\nnode src\/cli\.js gauge local:ckpt-1 --families wordmath --mode harness --instance-seed 2026 --trials 16$/m);
  // Its rows were made under one setting, so the walk is asked for under that one; under two, the line names neither.
  const under = (...params) => { const g = home(params.map((modelParams, i) => runFile(`2026122${i}T100000-cccc`, mine.filter((r) => r.index % params.length === i), { config: { clients: [MINE], modelParams } }))); const r = spawnSync(process.execPath, [CLI, "reference", "compare", MINE], { encoding: "utf8", cwd: g.root, env: { ...env, HOME: g.root, RESULTS_DIR: g.root } }); g.done(); return r.stdout.match(/^node src\/cli\.js gauge .*$/m)?.[0].split("--trials 16")[1]; };
  assert.deepEqual([under({ effort: "none", temperature: 0 }), under({ effort: "none" }, {})], [" --effort none --temperature 0", ""]);
  // Gauged, the table is the one `ladders` prints; and a model is named with or without its provider.
  h.put(runFile("20261221T100000-dddd", [], { ...gaugeOver(MINE, passUpTo(10)), config: { clients: [MINE] } }));
  const walked = cli("reference", "compare", MINE, "--against", "gpt-known");
  assert.match(walked.out, /where each breaks: the newest finished walk of each family\nfamily +A +B +B against A\nwordmath +breaks 4\.\d .* +higher by/);
  assert.doesNotMatch(walked.out, /not the same questions/, "wordmath4 was told of another tool in the matrix, which says nothing of the walks");
  assert.equal(cli("reference", "compare", MINE, "--against", "gpt-known,openai:gpt-known").out, walked.out, "one model by two names is compared once");
  // The card reads the same pairs from the same file, where there is no saved row of the other.
  const card = cli("card", MINE, "--against", "reference:gpt-known");
  assert.equal(card.code, 0, card.err);
  assert.match(card.out, /## Against openai:gpt-known\n\nopenai:gpt-known is read from its frozen rows \(2026\.json, frozen 2026-12-24\)\. 2 instances both have a row for are left out: 2 given tools that were described otherwise\./);
  assert.match(card.out, /9 instances of the bench's own tasks both have a scored harness row for, over 3 tasks .*local:ckpt-1 55\.6% · openai:gpt-known 66\.7% — right alone on 3 against 4/);
  assert.match(card.out, /\| wordmath \| .* \| higher by /);
  const plain = cli("card", MINE, "--against", KNOWN);
  assert.equal(plain.code, 1);
  assert.match(plain.err, /no saved row for openai:gpt-known — nothing to compare local:ckpt-1 with; it is frozen, though: --against reference:openai:gpt-known/);
  assert.match(cli("card", MINE, "--against", "reference:zip").err, /"zip" is not frozen — frozen: openai:gpt-known/);
  // A newer walk on another instance seed does not take the place of the one on the frozen model's.
  const elsewhere = gaugeOver(MINE, passUpTo(2));
  elsewhere.gauge.instanceSeed = 7;
  h.put(runFile("20261223T100000-eeee", [], { ...elsewhere, config: { clients: [MINE], instanceSeed: 7 } }));
  assert.equal(cli("reference", "compare", MINE).out, walked.out);
  // What matches nothing names the problem.
  for (const [args, re] of [[[MINE, "--against", "zip"], /"zip" is not frozen — frozen: openai:gpt-known/], [["local:never"], /no saved harness row of local:never on instance seed 2026 — run it there first: node src\/cli\.js suite standard --clients local:never --instance-seed 2026/], [[MINE, "--mode", "noHarness"], /no saved noHarness row of local:ckpt-1 on instance seed 2026 — it has harness 15/], [[MINE, "--mode", "zip"], /--mode takes one of/], [[], /compare needs the client/], [[MINE, "--instance-seed", "7"], /no such file: .*7\.json/], [[MINE, "--against", ","], /--against "," names no model — frozen: openai:gpt-known/], [[KNOWN], /holds no other model than openai:gpt-known/]]) {
    const r = cli("reference", "compare", ...args);
    assert.deepEqual([r.code, re.test(r.err)], [1, true], `${args.join(" ")}: ${r.err}`);
  }
  freezer.done(); h.done();
});

test("a trial pairs with the newest row that was asked the same thing, and with none graded by another judge", async () => {
  const [frozen] = await matrix(client(KNOWN), ["wordmath4"], ["harness"], 1), slim = (r, over) => ({ ...slimRow(r), ...over });
  const f = slim(frozen, { startedAt: "2026-12-01" }), row = (startedAt, over = {}) => slim({ ...frozen, client: MINE }, { startedAt, ...over });
  const one = pairable([f], [row("2026-12-02", { correct: false }), row("2026-12-03"), row("2026-12-04", { asked: "other" })]);
  assert.deepEqual([one.a.length, one.b.map((r) => r.startedAt), one.aside], [1, ["2026-12-03"], []]);
  const none = pairable([f], [row("2026-12-04", { asked: "other" }), row("2026-12-02", { error: "x" })]);
  assert.deepEqual([none.a, none.b, none.aside], [[], [], [{ task: "wordmath4", why: "asked in other words, or over other material", frozenAt: "2026-12-01", at: "2026-12-04" }]]);
  assert.equal(pairable([{ ...f, judge: "openai:a" }], [row("2026-12-02", { judge: "local:b" })]).aside[0].why, "graded by another judge");
});

test("what the two took: a right answer's cost is over the priced trials, and the kinds of misses past the fourth are counted", async () => {
  const rows = await matrix(client(KNOWN), ["wordmath4"], ["harness"], 6), theirs = rows.map((r) => ({ ...r, client: MINE }));
  for (const r of rows.slice(2)) r.cost = null; // from before there was a price table
  for (const [i, kind] of [["value", "wrong"], ["value", "near"], ["delivery", "empty"], ["delivery", "not-json"], ["tool", "unused"], ["tool", "misused"]].entries()) Object.assign(theirs[i], { correct: false, failure: { kind: kind[0], detail: kind[1] } });
  const h = home([runFile("20261201T100000-aaaa", rows), runFile("20261202T100000-bbbb", theirs)]);
  await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"]);
  const { out, err } = await h.reference(["compare", MINE, "--file", h.path]);
  assert.match(out, /^A 120 tokens a trial, \$0\.00029 a right answer \(over the 2 priced\) · B 120 tokens a trial$/m, err);
  assert.match(out, /^misses: A none · B (\S+ 1, ){4}other kinds 2$/m);
  h.done();
});

test("two walks are said to have met other questions only where a trial of both walks was asked in two ways", async () => {
  const known = await matrix(client(KNOWN), ["wordmath4"], ["harness"], 2), walked = await matrix(client(KNOWN), ["wordmath5"], ["harness"], 2);
  const h = home([runFile("20261201T100000-aaaa", known), runFile("20261202T100000-bbbb", walked, gaugeOver(KNOWN, passUpTo(4)))]);
  await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"]);
  const mine = (rows, reworded) => rows.map((r) => ({ ...r, client: MINE, ...(reworded ? { tools: ["calc:0000000"] } : {}) }));
  const note = async () => (await h.reference(["compare", MINE, "--file", h.path])).out.match(/^not the same questions.*$/m)?.[0] ?? null;
  h.put(runFile("20261220T100000-cccc", mine(known, true))); // a matrix run told of another tool
  h.put(runFile("20261221T100000-dddd", mine(walked, false), gaugeOver(MINE, passUpTo(10))));
  assert.equal(await note(), null);
  h.put(runFile("20261221T100000-dddd", mine(walked, true), gaugeOver(MINE, passUpTo(10))));
  // Nothing pairs, and an error row on the third trial is not the reason the first two do not.
  const none = await matrix(client(KNOWN), ["lineup4"], ["harness"], 3), other = mine(none, true);
  Object.assign(other[2], { correct: false, error: "local:ckpt-1: fetch failed" });
  const apart = home([runFile("20261201T100000-aaaa", none), runFile("20261202T100000-bbbb", other)]);
  await apart.reference(["freeze", "--clients", KNOWN, "--out", apart.path, "--yes"]);
  assert.match((await apart.reference(["compare", MINE, "--file", apart.path])).out, /1 pair set aside .*\n2 trials not compared .*\n\nnothing pairs — no trial both sides answered was the same question to both\n/);
  apart.done();
  assert.match(await note(), /^not the same questions in wordmath: the two walks met some trial there in other words, over other material or with tools described otherwise/);
  h.done();
});

test("a judged row is graded by the judge of its last re-score that had one, else by the run's", async () => {
  const graded = (over) => slimRow({ client: KNOWN, task: "explain", mode: "noHarness", index: 1, prompt: "p", correct: true }, { config: { judge: "openai:a" }, ...over }).judge;
  assert.equal(graded({}), "openai:a");
  assert.equal(graded({ rescored: [{ at: "2026-12-02", judge: "local:b" }, { at: "2026-12-03" }] }), "local:b", "a later re-score without a judge left the row alone");
  assert.equal(slimRow({ client: KNOWN, task: "wordmath4", mode: "harness", index: 1, prompt: "p", correct: true }, { config: { judge: "openai:a" } }).judge, null, "a task no judge grades has none");
});

test("the card says why an instance both met is no pair: a row that does not say what it was asked is not called a reworded one", async () => {
  const known = await matrix(client(KNOWN), ["wordmath4"], ["harness"], 3), h = home([runFile("20261201T100000-aaaa", known)]);
  process.env.REFERENCE_DIR = dirname(h.path);
  try {
    await h.reference(["freeze", "--clients", KNOWN, "--yes"]);
    const arm = await matrix(client("codex:m", undefined, { harness: { kind: "codex" } }), ["wordmath4"], ["harness"], 3);
    h.put(runFile("20261202T100000-bbbb", arm));
    const { out } = await h.card(["codex:m", "--against", "reference:gpt-known"]);
    assert.match(out, /3 instances both have a row for are left out: 3 where a row does not say what it was asked \(compacted, or a harness arm's\)\.\n\nNothing pairs: no instance is left that both met as the same question\./);
    const mixed = known.map((r, i) => ({ ...r, client: MINE, ...(i === 0 ? { prompt: null } : i === 1 ? { prompt: `${r.prompt} Thanks.` } : {}) }));
    h.put(runFile("20261203T100000-cccc", mixed));
    const both = (await h.card([MINE, "--against", "reference:gpt-known"])).out;
    assert.match(both, /2 instances both have a row for are left out: 1 where a row does not say what it was asked .*; 1 asked in other words, or over other material\.\n\n1 instances of the bench's own tasks/);
  } finally { delete process.env.REFERENCE_DIR; h.done(); }
});

// ---- how old it is ------------------------------------------------------------------------------------------

test("the listing names the rows older than a rendering change: by today's question where it can be minted here, else by a newer row in the file", async () => {
  const fresh = await matrix(client(KNOWN), ["wordmath4", "extract1"], ["harness"], 2), old = await matrix(client("local:old"), ["wordmath4", "extract1"], ["harness"], 3);
  for (const r of fresh) assert.deepEqual(await askedToday(r), { ...askedOf(r, getTask(r.task)), ...(r.task === "wordmath4" ? {} : { asked: null }) }, "a task that needs the webserver is not minted: its tools alone are known");
  for (const r of old) r.prompt = r.prompt.replace(/answer|total/i, "result"); // an older wording of both
  const slims = [...at(old, "01"), ...at(fresh, "20")].map((r) => slimRow(r));
  const { old: found, unsure } = await outdated(slims);
  assert.deepEqual(found.map((r) => `${r.client.split(":")[1]} ${r.task} ${r.index}`), ["old wordmath4 1", "old wordmath4 2", "old wordmath4 3", "old extract1 1", "old extract1 2", "old extract1 3"], "the third extract1 has no newer row, and is of the same day as two that are old");
  assert.equal(unsure, 2, "the fresh extract1 rows are the newest there are, and no more is known of them");
  assert.deepEqual(await outdated(slims.filter((r) => r.client === KNOWN)), { old: [], unsure: 2 });
  // With no newer row beside them the minted question still tells; where there is none to mint, nothing is claimed.
  const alone = await outdated(slims.filter((r) => r.client === "local:old"));
  assert.deepEqual([alone.old.map((r) => r.task), alone.unsure], [["wordmath4", "wordmath4", "wordmath4"], 3]);
  // The tools are known without the webserver, so a reworded one shows on a row that has no newer beside it.
  assert.deepEqual((await outdated(slims.filter((r) => r.client === KNOWN).map((r) => ({ ...r, tools: "0000000" })))).old.map((r) => r.task), ["wordmath4", "wordmath4", "extract1", "extract1"]);
  const h = home([runFile("20261201T100000-aaaa", at(old, "01"), { versions: { bench: "0.4.0", git: "0ld0ld0" } }), runFile("20261220T100000-bbbb", at(fresh, "20"))]);
  await h.reference(["freeze", "--clients", `${KNOWN},local:old`, "--out", h.path, "--yes"]);
  const { out, code } = await h.reference(["--file", h.path]);
  assert.equal(code, 0);
  assert.match(out, /instance seed 2026 · 2 models · \d+ KB/);
  assert.match(out, /local:old — frozen 2026-12-24 by .*\n  rows       6 · harness 6 · 2 own tasks\n  gauged     no finished walk\n  measured   2026-12-01 in 1 run · bench 0\.4\.0 · 0ld0ld0\n  scored by  0\.4\.0 · 0ld0ld0\n  older than a change in what a model is shown: 6 rows, which today's rows do not pair with — extract1 3, wordmath4 3/);
  assert.equal(out.match(/older than a change/g).length, 1, "the fresh rows are not");
  assert.match(out, /\n2 rows of tasks that need the webserver are held against the newest row of the same trial in this file, not against today's prompt/);
  h.done();
});

test("check names every frozen verdict the saved runs no longer give, and the listing says when the runs or the scorers have moved on", async () => {
  const rows = at(await matrix(client(KNOWN), ["wordmath4", "lineup4"], ["harness"], 2), "01"), gauged = (walk) => runFile("20261202T100000-bbbb", [], { ...gaugeOver(KNOWN, walk), config: { clients: [KNOWN] } });
  const h = home([runFile("20261201T100000-aaaa", rows), gauged(passUpTo(5))]);
  await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"]);
  const check = () => h.reference(["check", "--file", h.path]);
  const clean = await check();
  assert.deepEqual([clean.code, /5 frozen verdicts read again from the saved runs, none of them changed/.test(clean.out)], [0, true], clean.out);
  const quiet = (await h.reference(["--file", h.path])).out;
  assert.doesNotMatch(quiet, /re-scored since/);
  // A later re-score: one verdict turns, one answer reads otherwise; and the walk's step turns with its row.
  const scored = clone(rows);
  Object.assign(scored.find((r) => r.task === "lineup4" && r.index === 2), { correct: false, reason: "answered x, expected y" });
  scored.find((r) => r.task === "wordmath4" && r.index === 1).canon = "7";
  h.put(runFile("20261201T100000-aaaa", scored, { rescored: [{ at: "2026-12-26T00:00:00.000Z", by: { bench: "0.6.0", git: "def5678" } }] }));
  h.put(gauged(passUpTo(4)));
  const moved = await check();
  assert.equal(moved.code, 1);
  assert.match(moved.out, /3 no longer as frozen/);
  assert.match(moved.out, /lineup4 · harness · #2 \(20261201T100000-aaaa\): frozen as a pass, now a fail/);
  assert.match(moved.out, /wordmath4 · harness · #1 \(20261201T100000-aaaa\): its answer reads otherwise/);
  assert.match(moved.out, /wordmath · harness gauge \(20261202T100000-bbbb\): walked "5\+ /);
  assert.match((await h.reference(["--file", h.path])).out, /re-scored since the freeze: 20261201T100000-aaaa — reference check names every verdict that moved/);
  // The scorers' own files, asked of git: changed since the commit of the freeze, or a commit it does not know.
  const said = async (changedSince) => (await h.reference(["--file", h.path], { changedSince })).out;
  assert.match(await said(() => ["src/json.js", "src/tasks/lineup.js"]), /the scorers' code is newer than the freeze of openai:gpt-known \(.*\): src\/json\.js, src\/tasks\/lineup\.js changed since\. Score the saved runs again/);
  assert.doesNotMatch(await said(() => []), /the scorers' code/);
  // Verdicts that were older than the scorers on the day they were frozen are no younger for the freeze.
  const today = benchVersions().git;
  assert.match(await said((stamp) => ((stamp?.git ?? null) === today ? [] : ["src/json.js"])), /the scorers' code is newer than the verdicts of openai:gpt-known: 2 of 2 runs last scored before src\/json\.js changed, and frozen so/);
  // Without the runs there is nothing to say either way.
  rmSync(join(h.dir, "20261201T100000-aaaa.json")); rmSync(join(h.dir, "20261202T100000-bbbb.json"));
  const blind = await check();
  assert.deepEqual([blind.code, /5 not checked: their runs are not on this machine/.test(blind.out), /nothing was checked/.test(blind.out)], [2, true, true]);
  h.done();
});

test("a run that was compacted since still answers for its verdicts, and one that lost a trial says so on the freeze", async () => {
  const rows = at(await matrix(client(KNOWN, (t, seed) => (seed === seedFor(SEED, "lineup4", 2) ? "nobody" : null)), ["wordmath4", "lineup4"], ["harness"], 2), "01");
  const lost = [[3, "openai:gpt-known: request timed out after 300 s"], [3, "openai:gpt-known: request timed out after 300 s"], [4, "openai:gpt-known: fetch failed"]].map(([index, error]) => ({ ...clone(rows[0]), index, seed: seedFor(SEED, "wordmath4", index), ctx: null, correct: false, error }));
  const h = home([runFile("20261201T100000-aaaa", [...rows, lost[0]]), runFile("20261202T100000-bbbb", lost.slice(1))]);
  const first = await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"]);
  assert.match(first.out, /4 scored rows .*\n  never answered, so not in the file: 2 trials with error rows only \(timeout 1, transport 1\)\n/);
  const check = () => h.reference(["check", "--file", h.path]);
  // What compaction takes (store.js): the texts, not the verdict, the canonical answer or the stamped failure.
  const compacted = rows.map((r) => ({ ...r, prompt: null, system: null, answerText: null, transcript: null }));
  h.put(runFile("20261201T100000-aaaa", compacted, { compacted: "2026-12-26T00:00:00.000Z" }));
  const kept = await check();
  assert.deepEqual([kept.code, /4 frozen verdicts read again from the saved runs, none of them changed/.test(kept.out)], [0, true], kept.out);
  h.put(runFile("20261201T100000-aaaa", compacted.map((r) => (r.task === "lineup4" ? { ...r, correct: !r.correct } : r)), { compacted: "2026-12-26T00:00:00.000Z" }));
  const moved = await check();
  assert.deepEqual([moved.code, moved.out.match(/frozen as a (pass|fail), now a (pass|fail)/g)], [1, ["frozen as a pass, now a fail", "frozen as a fail, now a pass"]], "a verdict that moved is still named");
  h.done();
});

test("runs last scored by a version git does not know are said to be of unknown age, not taken for current", async () => {
  const h = home([runFile("20261201T100000-aaaa", await matrix(client(KNOWN), ["wordmath4"], ["harness"], 1), { versions: { bench: "0.0.1", git: "0ddba11" } })]);
  const today = benchVersions().git, changedSince = (stamp) => ((stamp?.git ?? null) === today ? [] : null);
  const frozen = await h.reference(["freeze", "--clients", KNOWN, "--out", h.path, "--yes"], { changedSince });
  assert.match(frozen.out, /1 of 1 run last scored by another version of the bench, at a commit git does not know here/);
  assert.match((await h.reference(["--file", h.path], { changedSince })).out, /openai:gpt-known: 1 of 1 run last scored by another version/);
  h.done();
});

test("git says which scorers' files changed since a commit, edits not yet committed included, and a frozen file makes no run's code dirty", (t) => {
  const root = mkdtempSync(join(tmpdir(), "hb-git-")), git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try { git("init", "-q"); } catch { t.skip("no git"); return; }
  mkdirSync(join(root, "src", "tasks"), { recursive: true });
  for (const f of ["src/json.js", "src/tasks/tally.js", "src/cli.js"]) writeFileSync(join(root, f), "1\n");
  git("add", "."); git("commit", "-qm", "one");
  const commit = { git: git("rev-parse", "--short", "HEAD") };
  assert.deepEqual(scorersChangedSince(commit, { root }), []);
  mkdirSync(join(root, "models", "reference"), { recursive: true });
  writeFileSync(join(root, "models/reference/2026.json"), "{}\n");
  assert.equal(benchVersions({ root }).dirty, false, "no run reads the reference rows");
  writeFileSync(join(root, "models/prices.json"), "{}\n");
  assert.equal(benchVersions({ root }).dirty, true);
  writeFileSync(join(root, "src/cli.js"), "2\n"); // decides no verdict
  writeFileSync(join(root, "src/json.js"), "2\n"); git("commit", "-qam", "two");
  writeFileSync(join(root, "src/tasks/tally.js"), "2\n");
  assert.deepEqual(scorersChangedSince(commit, { root }), ["src/json.js", "src/tasks/tally.js"]);
  assert.deepEqual([scorersChangedSince({ git: "deadbee" }, { root }), scorersChangedSince({ git: "--output=x" }, { root }), scorersChangedSince(null, { root })], [null, null, null]);
  // A stamp with the scorers' own print is held against that: taken on edits not yet committed, it is no
  // older for the commit that takes them in, and it sees a change where git does not know the commit.
  const stamp = benchVersions({ root });
  assert.match(stamp.scorers, /^[0-9a-f]{12}$/);
  assert.deepEqual([stamp.dirty, scorersChangedSince(stamp, { root })], [true, []]);
  git("commit", "-qam", "three");
  assert.deepEqual([scorersChangedSince({ git: stamp.git }, { root }), scorersChangedSince(stamp, { root })], [["src/tasks/tally.js"], []]);
  writeFileSync(join(root, "src/tasks/tally.js"), "3\n");
  assert.deepEqual(scorersChangedSince(stamp, { root }), ["src/tasks/tally.js"]);
  assert.match(scorersChangedSince({ ...stamp, git: "deadbee" }, { root }).join(), /^the scorers \(which files, git cannot say\)$/);
  rmSync(root, { recursive: true, force: true });
});
