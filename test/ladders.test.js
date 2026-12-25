// Gauges side by side: which reading of a family is taken out of many saved walks, how two readings
// are set against each other, and the surfaces that print it — `cli ladders`, `compare` of gauge
// runs, the card's --against. The walks are made here by the staircase itself, answered by a model
// that passes every level up to a limit; no model, no provider and no real results directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newStaircase, estimateOf, walkEnded, newestReadings, shortReading, readingMarks, compareReadings, describeVerdict, ladderTable, ladderNotes, describeLadders } from "../src/gauge.js";
import * as gaugeLib from "../src/gauge.js";
import { laddersCommand, savedGauges, cardCommand } from "../src/cli-extra.js";
import { buildCard, cardMarkdown, cardHtml } from "../src/card.js";
import { seedFor } from "../src/tasks/gen.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const LADDER = [2, 3, 4, 5, 6, 8, 10, 12];
const A = "local:ckpt-1", B = "local:ckpt-2";

// A family as a gauge run keeps it: walked by a model that passes every level up to `limit` (or
// answers `passes(level, n)`), stopped by its own rules or as `stopped` says.
function walked(limit, { ladder = LADDER, maxTrials = 16, stopped = null, passes = (level) => level <= limit, timedOut = false } = {}) {
  const s = newStaircase({ ladder, maxTrials });
  for (let t = s.next(), n = 1; t; t = s.next(), n++) { const ok = passes(t.level, n); s.record(ok, { timedOut: !ok && timedOut }); }
  return { family: "wordmath", mode: "harness", ladder, path: s.trials, reversals: s.reversals, stopped: stopped ?? s.stopped, lost: 0, ...estimateOf(s.trials, ladder) };
}
const reading = (limit, over = {}, seed = 2026) => ({ ...walked(limit, over), instanceSeed: seed, params: {} });
// A saved gauge as `newestReadings` takes it.
const gauge = (day, byFamily, { client = A, mode = "harness", seed = 2026, params = {} } = {}) => ({ runId: `r${day}`, createdAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`, client, params, gauge: { client, mode, instanceSeed: seed, settings: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4 }, byFamily } });
// The run file around one: a row per counted trial, as `cli gauge` saves it.
function run(id, day, byFamily, { client = A, mode = "harness", seed = 2026, params = {}, status = "done" } = {}) {
  const rows = Object.entries(byFamily).flatMap(([family, f]) => f.path.map((s, i) => ({ task: `${family}${s.level}`, mode, client, model: client.slice(6), index: s.index, seed: seedFor(seed, `${family}${s.level}`, s.index), seeded: true, correct: s.correct, reason: s.correct ? "right" : "answered 1, expected 2", answerText: "{\"answer\":1}", structured: { answer: 1 }, schemaValid: true, toolCalls: [], toolUseOk: true, latencyMs: 100, startedAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`, gauge: { family, level: s.level, step: i + 1, visit: s.index, counted: true } })));
  const g = gauge(day, byFamily, { client, mode, seed });
  return { id, createdAt: g.createdAt, status, source: "cli", parent: null, warnings: [], config: { tasks: [...new Set(rows.map((r) => r.task))], modes: [mode], clients: [client], count: 8, instanceSeed: seed, modelParams: params, gauge: { up: 2, maxTrials: 16, maxReversals: 4, edge: 4, families: Object.keys(byFamily) } }, gauge: g.gauge, rows };
}

test("newestReadings: the newest walk that ended by itself; a cut one only where there is no other, one with no trial last", () => {
  const cut = walked(12, { maxTrials: 6, stopped: "endpoint" });
  assert.deepEqual(["reversals", "trials", "ceiling", "floor", "refused", "endpoint", "cancelled", "budget"].map((stopped) => walkEnded({ trials: 3, stopped })), [true, true, true, true, true, false, false, false]);
  assert.equal(walkEnded({ trials: 0, stopped: "refused" }), false, "no counted trial, no reading");
  const none = { family: "tally", ladder: LADDER, path: [], stopped: "cancelled" };
  const saved = [
    gauge(9, { wordmath: cut, lineup: cut }), // newer, cut: wordmath has finished walks, lineup has none
    gauge(3, { wordmath: walked(5) }),
    gauge(7, { wordmath: walked(8), tally: none }),
    gauge(8, { wordmath: { ...cut, stopped: "budget" } }),
    gauge(20, { wordmath: walked(3) }, { client: B }),
    gauge(21, { wordmath: walked(2) }, { client: `${A}@effort:low` }),
    gauge(22, { wordmath: walked(4) }, { mode: "noHarness" }),
  ];
  const mine = newestReadings(saved, { client: A, mode: "harness" });
  assert.deepEqual([mine.wordmath.runId, mine.wordmath.at, mine.wordmath.instanceSeed], ["r7", "2026-12-07T00:00:00.000Z", 2026]);
  assert.equal(shortReading(mine.wordmath), "breaks 9.2 (8.3-10.4)");
  assert.deepEqual([mine.lineup.runId, shortReading(mine.lineup), readingMarks(mine.lineup)], ["r9", "above 8", "c"], "the only walk of it, though an outage cut it — and marked");
  assert.deepEqual([shortReading(mine.tally), readingMarks(mine.tally)], ["-", "c"], "started, and cut before its first trial");
  // Among cut walks the newest that counted something, whatever came after it with nothing.
  assert.equal(newestReadings([gauge(1, { wordmath: cut }), gauge(2, { wordmath: none })]).wordmath.runId, "r1");
  // Read again from the walk (and the rows, when they come along), never as the file saved it.
  const stale = gauge(5, { wordmath: { ...walked(5), breaks: 99, position: "over" } });
  assert.equal(shortReading(newestReadings([stale]).wordmath), "breaks 5.6 (5.2-6.4)");
  const flipped = walked(5).path.map((s, i) => ({ correct: true, gauge: { family: "wordmath", step: i + 1 } }));
  assert.equal(newestReadings([{ ...stale, rows: flipped }]).wordmath.position, "above", "a re-score turned the misses into passes");
});

test("shortReading and readingMarks: a column's worth of a reading, with a sign where the walk could not bound it and a letter for each note", () => {
  const short = (limit, over) => shortReading(reading(limit, over));
  assert.equal(short(12), "clears >= 12");
  assert.equal(short(1), "under 2");
  assert.equal(short(5), "breaks 5.6 (5.2-6.4)");
  assert.equal(short(10), "breaks 11.2 (10.3-12+)");
  assert.equal(short(2, { maxTrials: 6 }), "breaks 2.5 (<2-3.2)");
  assert.equal(short(8, { maxTrials: 6 }), "above 8");
  assert.equal(short(0, { maxTrials: 2 }), "below 4", "two misses on the way down: it breaks below the lowest level tried");
  const sizes = [4000, 8000, 16000, 32000, 64000, 100000];
  assert.equal(short(100000, { ladder: sizes }), "clears >= 100k");
  assert.match(short(16000, { ladder: sizes }), /^breaks 2\d(\.\d)?k \(1\d(\.\d)?k-\d\d(\.\d)?k\)$/);
  for (const nothing of [null, undefined, { stopped: "refused", trials: 0 }, { family: "x", stopped: "reversals" }]) assert.equal(shortReading(nothing), "-");
  assert.equal(readingMarks(reading(5)), "");
  assert.equal(readingMarks(null), "");
  assert.equal(readingMarks(reading(5, { timedOut: "reading" })), "t");
  assert.equal(readingMarks({ ...reading(5, { stopped: "refused" }), refused: { level: 8, error: "HTTP 400" } }), "r");
  // One slip at the first level tried, then passes: a steady rate explains it as well as a break does.
  const slips = reading(0, { ladder: [2, 3, 4], maxTrials: 5, passes: (level, n) => n !== 3 && n !== 5 });
  assert.equal(readingMarks(slips), "s");
  // Whatever else ended a walk before its own rules did is a cut too: it ranks under every finished walk, so it says so.
  for (const stopped of ["endpoint", "cancelled", "budget", "wordmath8 declares no harness spec", "a limit this list has not heard of"]) assert.deepEqual([walkEnded({ ...reading(5), stopped }), readingMarks({ ...reading(5), stopped })], [false, "c"], stopped);
  // The legend holds for a model that did not stop as well as for a slow server: neither is said to be the other.
  assert.match(ladderNotes(ladderTable([{ name: A, readings: { wordmath: reading(5, { timedOut: "writing" }) } }]))[0], /^\[t\] .*the time allowed/);
  assert.equal(readingMarks({ ...slips, stopped: "budget", path: slips.path.map((s) => (s.correct ? s : { ...s, timedOut: true })) }), "cts");
});

test("compareReadings: a difference only where the bands do not meet, with a bound said to be one", () => {
  const at3 = reading(3), at4 = reading(4), at8 = reading(8), clears = reading(12), above8 = reading(8, { maxTrials: 6 }), under = reading(1);
  // 3.6 (3.1-4) and 9.2 (8.3-10.4): apart, by the distance between the readings, either way round.
  assert.deepEqual(compareReadings(at3, at8), { verdict: "higher", by: 5.6, atLeast: false, sameInstances: true });
  assert.deepEqual(compareReadings(at8, at3), { verdict: "lower", by: 5.6, atLeast: false, sameInstances: true });
  assert.equal(describeVerdict(compareReadings(at8, at3)), "lower by 5.6");
  // A side that is itself a bound makes the distance one.
  assert.equal(describeVerdict(compareReadings(at8, clears)), "higher by 2.8 or more");
  assert.equal(describeVerdict(compareReadings(clears, at8)), "lower by 2.8 or more");
  assert.equal(describeVerdict(compareReadings(at3, above8)), "higher by 4.4 or more");
  assert.equal(describeVerdict(compareReadings(under, at3)), "higher by 1.6 or more");
  // Bands that touch meet: 3.6 (3.1-4) and 4.6 (4.1-5) do not, 4.6 (4.1-5) and 5.6 (5-10.8) do.
  assert.equal(compareReadings(at3, at4).verdict, "higher");
  assert.deepEqual([compareReadings(at4, reading(5, { maxTrials: 4 })).verdict, compareReadings(at4, reading(5, { maxTrials: 4 })).why], ["undecided", "the bands meet"]);
  assert.equal(compareReadings(at4, { ...at4 }).verdict, "undecided", "the same reading twice is not shown to be the same limit");
});

test("compareReadings: an open side reaches as far as it likes, two ends of one ladder are no difference, and a break that may be none decides nothing", () => {
  const clears = reading(12), above8 = reading(8, { maxTrials: 6 }), open = reading(10), under = reading(1);
  assert.equal(open.band.openHigh, true);
  for (const [a, b, what] of [[clears, above8, "clears against above 8"], [above8, clears, "above 8 against clears"], [open, clears, "a band open above against clears"], [clears, open, "and the other way"], [above8, above8, "above 8 twice"]]) {
    assert.deepEqual([compareReadings(a, b).verdict, compareReadings(a, b).why], ["undecided", "the bands meet"], what);
  }
  assert.deepEqual([compareReadings(clears, clears).verdict, compareReadings(clears, clears).why], ["same", "both clear the ladder"]);
  assert.deepEqual([compareReadings(under, under).verdict, compareReadings(under, under).why], ["same", "both are under the ladder"]);
  // A ladder extended since: the shorter one was never asked above its top. A rung added at the bottom changes nothing.
  const shorter = reading(12, { ladder: [2, 3, 4, 5, 6, 8] });
  assert.deepEqual([compareReadings(shorter, clears).verdict, compareReadings(shorter, clears).why], ["undecided", "their ladders end at 8 and 12"]);
  assert.equal(compareReadings(reading(12, { ladder: LADDER.slice(1) }), clears).verdict, "same");
  // A ladder that starts higher is open below: "under 4" there says nothing against a break at 2.6 here.
  const high = reading(1, { ladder: [4, 5, 6] });
  assert.deepEqual([high.band.low, shortReading(high), compareReadings(high, reading(2)).verdict, compareReadings(reading(2), high).verdict], [4, "under 4", "undecided", "undecided"]);
  // …and so is a break whose band reaches past its own ladder's end, whatever the other ladder holds there.
  const pastBottom = reading(4, { ladder: [4, 5, 6, 8], maxTrials: 3 }), pastTop = reading(6, { ladder: [2, 3, 4, 5, 6, 8] });
  assert.deepEqual([shortReading(pastBottom), shortReading(pastTop)], ["breaks 4.6 (<4-8+)", "breaks 7.2 (6.3-8+)"]);
  assert.equal(compareReadings(reading(2), pastBottom).verdict, "undecided");
  assert.equal(compareReadings(pastTop, open).verdict, "undecided");
  // A bound is a bound though the curve closed its band: "above 10" is not under a cleared twelve, nor "below 5" over a bottom never passed.
  const from = (...tries) => { const path = tries.map(([level, correct], i) => ({ level, rung: LADDER.indexOf(level), index: i + 1, correct })); return { ladder: LADDER, path, stopped: "budget", instanceSeed: 2026, ...estimateOf(path, LADDER) }; };
  const above10 = from([2, false], [2, true], [3, true], [3, false], [4, false], [4, false], [4, true], [4, true], [8, true], [10, true]);
  const below5 = from([5, false], [5, false], [6, false], [8, false], [8, false], [8, true], [8, true]);
  assert.deepEqual([above10, below5].map((r) => [shortReading(r), r.band.openLow || r.band.openHigh]), [["above 10", false], ["below 5", false]]);
  assert.equal(compareReadings(above10, clears).verdict, "undecided");
  assert.equal(compareReadings(under, below5).verdict, "undecided");
  // The walk that read "breaks 7.6 (5.3-11.8)" against a cleared twelve, with a steady 67 % fitting it as
  // well: walked again it cleared the ladder. Its band is closed; the note is what leaves it undecided.
  const slip = { ...reading(5), steady: 67 };
  assert.equal(compareReadings(reading(5), clears).verdict, "higher", "without the note the bands decide");
  assert.deepEqual([compareReadings(slip, clears).verdict, compareReadings(slip, clears).why], ["undecided", "the lower one may be no break: a steady 67% right fits it"]);
  assert.equal(compareReadings(clears, slip).verdict, "undecided");
  assert.equal(compareReadings(reading(2), slip).verdict, "higher", "over a break that stands, no break at all is higher still");
  // Nothing to compare, and which side lacks it.
  assert.deepEqual([[null, clears], [clears, null], [null, null], [{ trials: 0, stopped: "refused" }, clears]].map(([a, b]) => compareReadings(a, b).missing), ["a", "b", "both", "a"]);
  assert.equal(describeVerdict(compareReadings(null, clears), { a: "old", b: "new" }), "new only");
  // The seed: pairs or not, or nobody can say.
  assert.deepEqual([reading(5), reading(5, {}, 2027), { ...reading(5), instanceSeed: null }].map((b) => compareReadings(clears, b).sameInstances), [true, false, null]);
});

test("describeLadders: a row a family, the first column as the reference, every verdict in its line, and a different seed or setting said", () => {
  const cols = [
    { name: A, readings: { wordmath: reading(5), tally: reading(12), code: reading(3), follow: reading(8), paged: reading(3) } },
    { name: B, readings: { wordmath: reading(12), tally: reading(12), code: reading(4, { maxTrials: 4 }), follow: reading(3, {}, 2027), lineup: reading(4) } },
    { name: "local:c", readings: { wordmath: { ...reading(4, { timedOut: "writing" }), params: { temperature: 0, effort: "low" } }, tally: reading(10) } },
  ];
  const text = describeLadders(ladderTable(cols));
  assert.equal(text, [
    "family    local:ckpt-1           local:ckpt-2          local:c",
    "code      breaks 3.6 (3.1-4)     breaks 4.5 (3.7-5.3)  -",
    "follow    breaks 9.2 (8.3-10.4)  breaks 3.6 (3.1-4)    -",
    "lineup    -                      breaks 4.6 (4.1-5)    -",
    "paged     breaks 3.6 (3.1-4)     -                     -",
    "tally     clears >= 12           clears >= 12          breaks 11.2 (10.3-12+)",
    "wordmath  breaks 5.6 (5.2-6.4)   clears >= 12          breaks 4.6 (4.1-5) [t]",
    "",
    "[t] a miss there was a timeout: the reading is of the time allowed too, not of the model alone",
    "a band with + or < is not bounded on that side: the break may lie past that end of the ladder",
    "local:ckpt-1 and local:ckpt-2 met different instances (#2026 and #2027) in follow: the readings compare, no trial pairs",
    "local:c was gauged with temperature=0, effort=low: wordmath",
    "",
    "local:ckpt-2 against local:ckpt-1",
    "  breaks higher  wordmath by 6.4 or more",
    "  breaks lower   follow by 5.6",
    "  undecided      code — the bands meet",
    "  no difference  tally — both clear the ladder",
    "  not compared   lineup — local:ckpt-1 has no reading",
    "  not compared   paged — local:ckpt-2 has no reading",
    "",
    "local:c against local:ckpt-1",
    "  breaks higher  none",
    "  breaks lower   wordmath by 1",
    "  undecided      tally — the bands meet",
    "  not compared   code, follow, paged — local:c has no reading",
  ].join("\n"));
  assert.doesNotMatch(text, /better|worse/);
  // One model alone is a table and nothing to set it against; `families` picks the rows and their order.
  assert.equal(describeLadders(ladderTable([cols[0]], { families: ["tally", "code"] })), "family  local:ckpt-1\ntally   clears >= 12\ncode    breaks 3.6 (3.1-4)");
  assert.equal(describeLadders(ladderTable([])), "no family was gauged");
  // Two sides with the verdict at the end of the row, and a line that counts them.
  const beside = describeLadders(ladderTable([{ ...cols[0], name: "A" }, { ...cols[1], name: "B" }]), { beside: true });
  assert.match(beside, /^family +A +B +B against A\n/);
  assert.match(beside, /\nwordmath +breaks 5\.6 \(5\.2-6\.4\) +clears >= 12 +higher by 6\.4 or more\n/);
  assert.match(beside, /\ncode .* undecided: the bands meet\n/);
  assert.match(beside, /\nlineup .* B only\npaged .* A only\n/);
  assert.ok(beside.endsWith("\nB breaks higher than A on 1, lower on 1, undecided on 1 (neither is called better), no difference on 1, not compared on 2"), beside);
  assert.deepEqual(ladderNotes(ladderTable([{ name: A, readings: { tally: reading(12) } }])), [], "a clean table needs no legend");
  assert.equal(ladderNotes(ladderTable([{ name: A, readings: { tally: reading(2, { maxTrials: 6 }) } }])).length, 1, "an open lower side is explained too");
});

// ---- the surfaces ------------------------------------------------------------------------------------

function scratch(runs) {
  const root = mkdtempSync(join(tmpdir(), "bench-ladders-"));
  const dir = join(root, "runs");
  mkdirSync(dir);
  for (const r of runs) writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r));
  writeFileSync(join(dir, "broken.json"), "{ \"gauge\": not json");
  writeFileSync(join(root, "lineage.json"), JSON.stringify({ [B]: { family: "house", checkpoint: "ckpt-2", parent: A }, "local:orphan": { family: "house", parent: "local:never" } }));
  const said = { out: [], err: [] };
  const files = () => readdirSync(root, { recursive: true }).sort().map((f) => `${f} ${statSync(join(root, f)).mtimeMs}`);
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: root, env: { PATH: process.env.PATH, HOME: root, BENCH_ENV_FILE: "", RESULTS_DIR: root, LINEAGE_FILE: join(root, "lineage.json") } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  return { root, dir, said, files, cli, io: { dir, log: (m) => said.out.push(String(m)), error: (m) => said.err.push(String(m)), now: new Date("2026-12-24T00:00:00Z") }, done: () => rmSync(root, { recursive: true, force: true }) };
}
const RUNS = [
  run("g1", 1, { wordmath: walked(3), tally: walked(12) }),
  run("g2", 2, { wordmath: walked(5) }),
  run("g3", 3, { wordmath: walked(12, { maxTrials: 6, stopped: "cancelled" }) }, { status: "cancelled" }),
  run("g4", 4, { wordmath: walked(12), tally: walked(12), paged: walked(8) }, { client: B }),
  run("g5", 5, { wordmath: walked(4) }, { client: B, mode: "noHarness" }),
  run("g6", 6, { wordmath: walked(8) }, { client: "local:other", seed: 7 }),
  { id: "m1", createdAt: "2026-12-07T00:00:00.000Z", status: "done", config: { tasks: ["wordmath4"], modes: ["harness"], clients: [A], count: 1, instanceSeed: 2026 }, rows: [{ task: "wordmath4", client: A, mode: "harness", index: 1, correct: true }] },
];

test("cli ladders: the newest finished walk of each model over every saved run, the first named as the reference, and nothing written", async () => {
  const s = scratch(RUNS);
  try {
    const before = s.files();
    assert.equal(await laddersCommand([A, B], s.io), 0, s.said.err.join("\n"));
    const text = s.said.out.join("\n");
    assert.match(text, /^where each breaks · harness · the newest finished walk of each family over every saved gauge\n\(finished: /);
    assert.match(text, /\nwordmath  breaks 5\.6 \(5\.2-6\.4\)  clears >= 12\n/, "g2: newer than g1, and finished where g3 was cancelled");
    assert.match(text, /\nlocal:ckpt-2 against local:ckpt-1\n  breaks higher  wordmath by 6\.4 or more\n  breaks lower   none\n  no difference  tally — both clear the ladder\n  not compared   paged — local:ckpt-1 has no reading$/);
    // The order named is the order read, a name twice is one column, commas do too.
    assert.equal(await laddersCommand([`${B},${A}`, B, "--families", "wordmath"], s.io), 0);
    assert.match(s.said.out.at(-1), /\nlocal:ckpt-1 against local:ckpt-2\n  breaks higher  none\n  breaks lower   wordmath by 6\.4 or more$/);
    assert.doesNotMatch(s.said.out.at(-1), /tally|paged/);
    // Nobody named: every model gauged in the mode, the one with the most families first.
    assert.equal(await laddersCommand([], s.io), 0);
    assert.match(s.said.out.at(-1), /\nfamily +local:ckpt-2 +local:ckpt-1 +local:other\n/);
    assert.match(s.said.out.at(-1), /local:ckpt-2 and local:other met different instances \(#2026 and #7\) in wordmath: the readings compare, no trial pairs/);
    assert.equal(await laddersCommand(["--families", "tally"], s.io), 0);
    assert.match(s.said.out.at(-1), /\nfamily +local:ckpt-2 +local:ckpt-1\n/, "and only those that walked the family asked for");
    assert.equal(await laddersCommand(["--mode", "noHarness"], s.io), 0);
    assert.match(s.said.out.at(-1), /· noHarness ·[^]*\nfamily +local:ckpt-2\nwordmath +breaks 4\.6 \(4\.1-5\)$/);
    assert.deepEqual(s.files(), before, "a reading writes nothing: no index, no file touched");
  } finally { s.done(); }
});

test("compare of two runs refuses --a and --b, which pick two clients within one, and says what to leave out", () => {
  const s = scratch(RUNS);
  try {
    for (const [args, why] of [
      [["g2", "g4", "--a", A, "--b", B], /^--a and --b name clients within one run: compare <run-id> --a <client> --b <client>\. Two runs are compared whole, trial by trial — leave them out: compare g2 g4$/m],
      [["m1", "m1", "--b", B, "--mode", "harness"], /^--b names a client within one run: .* — leave it out: compare m1 m1 --mode harness$/m],
    ]) {
      const r = s.cli("compare", ...args);
      assert.equal(r.code, 1, r.out);
      assert.match(r.err, why);
      assert.equal(r.out, "", "no comparison is printed as if they had been read");
    }
    assert.equal(s.cli("compare", "g2", "g4").code, 0);
  } finally { s.done(); }
});

test("cli ladders --json: every reading with its numbers, notes, run and seed, and the verdicts against the first", async () => {
  const s = scratch(RUNS);
  try {
    assert.equal(await laddersCommand([A, "local:other", "--json"], s.io), 0);
    const j = JSON.parse(s.said.out.at(-1));
    assert.deepEqual([j.mode, j.reference, j.clients, j.families.map((f) => f.family)], ["harness", A, [A, "local:other"], ["tally", "wordmath"]]);
    const wm = j.families.find((f) => f.family === "wordmath");
    const mine = wm.readings[A];
    assert.deepEqual([mine.runId, mine.instanceSeed, mine.finished, mine.stopped, mine.breaks, mine.position, mine.reading, mine.text, mine.marks, mine.notes], ["g2", 2026, true, "reversals", 5.6, "on", "breaks at 5.6 (5.2–6.4)", "breaks 5.6 (5.2-6.4)", "", []]);
    assert.deepEqual(wm.against, { [A]: null, "local:other": { verdict: "higher", by: 3.6, atLeast: false, sameInstances: false } });
    const tally = j.families.find((f) => f.family === "tally");
    assert.deepEqual([tally.readings["local:other"], tally.against["local:other"].missing], [null, "b"]);
  } finally { s.done(); }
});

test("cli ladders refuses what matches nothing and names what there is; savedGauges reads a file again when it changed", async () => {
  const s = scratch(RUNS), bare = scratch([RUNS.at(-1)]);
  try {
    for (const [args, why] of [
      [["local:never"], /^ladders: no saved gauge of local:never — gauged: local:ckpt-1, local:ckpt-2, local:other$/],
      [[A, "--mode", "noHarness"], /^ladders: local:ckpt-1 has no noHarness gauge — it was gauged in harness$/],
      [["--mode", "toolOnly"], /^ladders: no saved gauge in toolOnly mode — the saved ones are in harness, noHarness$/],
      [["--mode", "harnes"], /^ladders: --mode takes one of noHarness, harness, schemaOnly, toolOnly, got "harnes"$/],
      [[A, "--families", "tally,wordmth"], /^ladders: --families wordmth: not gauged here in harness mode — these have tally, wordmath$/],
      [[A, "--families", ","], /^ladders: --families ",": not gauged here/],
      [["--families"], /^--families needs a value\nusage: /],
      [["--mode", "--json"], /^--mode needs a value/],
      [["--modes", "harness"], /^unknown flag --modes\nusage: /],
    ]) {
      assert.equal(await laddersCommand(args, s.io), 1, args.join(" "));
      assert.match(s.said.err.at(-1), why, args.join(" "));
    }
    assert.equal(await laddersCommand([], bare.io), 1);
    assert.match(bare.said.err.at(-1), /^ladders: no saved gauge — walk one with: node src\/cli\.js gauge <client>$/);
    assert.equal(s.said.out.length + bare.said.out.length, 0, "nothing is printed as if it were the table");
    assert.deepEqual(savedGauges({ dir: s.dir }).map((g) => g.runId).sort(), ["g1", "g2", "g3", "g4", "g5", "g6"]);
    writeFileSync(join(s.dir, "g6.json"), JSON.stringify(run("g6", 6, { wordmath: walked(2), lineup: walked(3) }, { client: "local:other", seed: 7 })));
    assert.deepEqual(Object.keys(savedGauges({ dir: s.dir }).find((g) => g.runId === "g6").gauge.byFamily), ["wordmath", "lineup"]);
    rmSync(join(s.dir, "g6.json"));
    assert.equal(savedGauges({ dir: s.dir }).length, 5);
    // The commands are reachable: the entry point dispatches, exits with the command's code, and its usage names it.
    const r = s.cli("ladders", A, B);
    assert.deepEqual([r.code, /local:ckpt-2 against local:ckpt-1/.test(r.out)], [0, true], r.err);
    assert.equal(s.cli("ladders", "local:never").code, 1);
    assert.match(s.cli("nonsense").out, /node src\/cli\.js ladders \[<client> …\]/);
  } finally { s.done(); bare.done(); }
});

test("cli compare of two gauge runs: where each breaks above the paired trials, and no pairs across two instance seeds", () => {
  const s = scratch(RUNS);
  try {
    const r = s.cli("compare", "g1", "g4");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^A = g1 · local:ckpt-1 · harness · instances #2026\nB = g4 · local:ckpt-2 · harness · instances #2026\n\nfamily +A +B +B against A\npaged +- +breaks 9\.2 \(8\.3-10\.4\) +B only\ntally +clears >= 12 +clears >= 12 +no difference: both clear the ladder\nwordmath +breaks 3\.6 \(3\.1-4\) +clears >= 12 +higher by 8\.4 or more\n/);
    assert.match(r.out, /B breaks higher than A on 1, lower on 0, undecided on 0[^\n]*\n\n\d+ paired trials \(\d+ A-only, \d+ B-only\)\n\n/, "the paired trials stay, under the readings");
    assert.match(r.out, /\nwordmath5 +0% +100% /);
    assert.equal(r.out.match(/^A = /gm).length, 1, "the sides are named once");
    // Another seed: the readings, and no pair of trials that were never the same problem.
    const other = s.cli("compare", "g2", "g6");
    assert.equal(other.code, 0, other.err);
    assert.match(other.out, /\nwordmath .* higher by 3\.6\n/);
    assert.match(other.out, /A and B met different instances \(#2026 and #7\) in wordmath/);
    assert.match(other.out, /\nno paired trials: the two sides were gauged on different instances/);
    assert.doesNotMatch(other.out, /McNemar|note: instance seeds differ/);
    // One model in two modes: what the harness is worth in levels, though no trial pairs.
    const modes = s.cli("compare", "g5", "g4");
    assert.match(modes.out, /^A = g5 · local:ckpt-2 · noHarness [^]*\nwordmath .* higher by 7\.4 or more\n[^]*\n0 paired trials [^]*nothing pairs/);
    const wrong = s.cli("compare", "g1", "g4", "--mode", "noHarness");
    assert.deepEqual([wrong.code, wrong.out, wrong.err], [1, "", "g1 is a harness gauge: it has no noHarness reading\n"]);
    // A gauge against a matrix run is what it was: the trials they share.
    const mixed = s.cli("compare", "g1", "m1");
    assert.match(mixed.out, /^A = g1\nB = m1\n1 paired trials /);
  } finally { s.done(); }
});

test("cli compare <gauge run> --parent: the parent's newest finished walks of the same families, paired where they ran on the run's instances", () => {
  const s = scratch([...RUNS, run("g7", 8, { tally: walked(4) }, { seed: 9 }), run("g8", 9, { wordmath: walked(3) }, { client: "local:orphan" })]);
  try {
    const r = s.cli("compare", "g4", "--parent");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^A = local:ckpt-1 · harness · the newest finished gauge of each family\nB = g4 · local:ckpt-2 · harness · instances #2026\n/);
    assert.match(r.out, /\nwordmath +breaks 5\.6 \(5\.2-6\.4\) +clears >= 12 +higher by 6\.4 or more\n/, "g2's walk: the newest that finished");
    assert.match(r.out, /\ntally +breaks 4\.6 \(4\.1-5\) +clears >= 12 +higher by 7\.4 or more\n/, "g7's, on another seed");
    assert.match(r.out, /A and B met different instances \(#9 and #2026\) in tally/);
    const paired = r.out.slice(r.out.indexOf(" paired trials"));
    assert.match(paired, /\nwordmath5 +100% +100% /);
    assert.doesNotMatch(paired, /\ntally/, "the walk on another seed lends no row to the pairs");
    // What cannot be done is said, with the line that would make it possible.
    const why = (...args) => { const x = s.cli(...args); assert.deepEqual([x.code, x.out], [1, ""], args.join(" ")); return x.err.trim(); };
    assert.equal(why("compare", "g1", "--parent"), "no parent recorded for local:ckpt-1 in the lineage file");
    assert.match(why("compare", "g8", "--parent"), /^no saved harness gauge of local:never, the parent of local:orphan, has a reading for the families of g8 — walk it on the same instances with: .*gauge local:never --families wordmath .*--instance-seed 2026/);
    assert.match(why("compare", "g5", "--parent"), /^no saved noHarness gauge of local:ckpt-1, the parent of local:ckpt-2/);
    assert.match(why("compare", "g4", "--a", A, "--parent"), /^g4 is a gauge of local:ckpt-2: compare it with its parent as compare g4 --parent$/);
    assert.match(why("compare", "g1", "g4", "--parent"), /^--parent takes one run/);
  } finally { s.done(); }
});

test("the card sets the two gauges beside each other when --against is given and both sides have one, and takes the newest finished walk like every other surface", async () => {
  const s = scratch([...RUNS, run("g9", 10, { wordmath: walked(2) }, { client: `${B}@effort:low` })]);
  try {
    assert.equal(await cardCommand([B, "--against", A], s.io), 0, s.said.err.join("\n"));
    const md = s.said.out.at(-1);
    const part = md.slice(md.indexOf("### Where each breaks"));
    assert.ok(md.indexOf("## Against local:ckpt-1") < md.indexOf("### Where each breaks") && md.includes("## Against local:ckpt-1"), "in the comparison's section");
    assert.match(part, /^### Where each breaks\n\n\| family \| local:ckpt-2 \| local:ckpt-1 \| this one against the other \|\n/);
    assert.ok(part.includes("\n| wordmath | clears >= 12 | breaks 5.6 (5.2-6.4) | higher by 6.4 or more |\n"), part);
    assert.ok(part.includes("\n| paged | breaks 9.2 (8.3-10.4) | - | local:ckpt-2 only |\n"), part);
    assert.match(part, /undecided is neither better nor equal/);
    // The card's own table: the walk of the model itself, not a treated variant's newer one.
    assert.match(md, /\| wordmath \| clears the ladder \(≥ 12\) · \d+ trials /);
    // The other way round the same families read the other way, and the cancelled walk of g3 stands for nothing.
    assert.equal(await cardCommand([A, "--against", B], s.io), 0);
    assert.match(s.said.out.at(-1), /\| wordmath \| breaks 5\.6 \(5\.2-6\.4\) \| clears >= 12 \| lower by 6\.4 or more \|/);
    assert.match(s.said.out.at(-1), /\| wordmath \| breaks at 5\.6 \(5\.2–6\.4\) · /);
    assert.equal(await cardCommand([B, "--against", "local:other"], s.io), 0);
    assert.match(s.said.out.at(-1), /- local:other and local:ckpt-2 met different instances \(#7 and #2026\) in wordmath: the readings compare, no trial pairs/);
    // One side never gauged in the card's mode: no section, and no empty table.
    assert.equal(await cardCommand([B, "--against", A, "--mode", "noHarness"], s.io), 0);
    assert.doesNotMatch(s.said.out.at(-1), /### Where each breaks/);
    assert.equal(await cardCommand([B], s.io), 0);
    assert.doesNotMatch(s.said.out.at(-1), /### Where each breaks/);
  } finally { s.done(); }
  const card = buildCard({ client: B, gauges: [gauge(4, { wordmath: walked(12) }, { client: B })], against: { client: A, rows: [], gauges: [gauge(2, { wordmath: walked(5) })] } });
  assert.match(cardMarkdown(card), /\| wordmath \| clears >= 12 \| breaks 5\.6 \(5\.2-6\.4\) \| higher by 6\.4 or more \|/);
  assert.match(cardHtml(card), /<h3>Where each breaks<\/h3>\n<div class="tbl">[^]*<td>clears &gt;= 12<\/td><td>breaks 5\.6 \(5\.2-6\.4\)<\/td><td>higher by 6\.4 or more<\/td>/);
});

// A route that refuses the first request of every family (a parameter it does not take) saves a gauge
// run like any other, with a family list as long as the longest and not one counted trial in it.
const REFUSED = (family) => ({ family, mode: "harness", ladder: LADDER, path: [], reversals: [], stopped: "refused", lost: 0, refused: { level: 5, task: `${family}5`, error: "HTTP 400 from x: no such parameter" }, ...estimateOf([], LADDER) });
const Z = "local:zero";
const refusedRun = (id, day, families, over = {}) => run(id, day, Object.fromEntries(families.map((f) => [f, REFUSED(f)])), { client: Z, ...over });

test("a gauge whose every request was refused has a column and no reading: it is no reference, no other side for --parent or a card", async () => {
  const s = scratch([...RUNS, refusedRun("z1", 11, ["wordmath", "tally", "paged", "lineup", "follow"])]);
  writeFileSync(join(s.root, "lineage.json"), JSON.stringify({ [B]: { family: "house", parent: Z } }));
  try {
    assert.equal(await laddersCommand([], s.io), 0);
    assert.match(s.said.out.at(-1), /\nfamily +local:ckpt-2 +local:ckpt-1 +local:other +local:zero\n/, "five families refused are not fuller than three read");
    assert.match(s.said.out.at(-1), /\nwordmath .* - \[r\]\n/, "it is still shown, with why");
    const r = s.cli("compare", "g4", "--parent");
    assert.deepEqual([r.code, r.out], [1, ""]);
    assert.match(r.err, /^no saved harness gauge of local:zero, the parent of local:ckpt-2, has a reading for the families of g4 — walk it on the same instances with: .*gauge local:zero --families wordmath,tally,paged /);
    // One family read is enough, and the refused ones keep their row and their mark.
    writeFileSync(join(s.dir, "z2.json"), JSON.stringify(run("z2", 12, { tally: walked(4) }, { client: Z })));
    const some = s.cli("compare", "g4", "--parent");
    assert.equal(some.code, 0, some.err);
    assert.match(some.out, /\npaged +- \[r\] +breaks 9\.2[^\n]* B only\n/);
    assert.match(some.out, /\ntally .* higher by 7\.4 or more\n/);
    // The first column has a reading of what was asked for, however many other families another model walked.
    writeFileSync(join(s.dir, "z3.json"), JSON.stringify(run("z3", 13, { code: walked(4), convert: walked(4), restock: walked(4) }, { client: Z })));
    assert.equal(await laddersCommand([], s.io), 0);
    assert.match(s.said.out.at(-1), /\nfamily +local:zero +local:ckpt-2 /, "four families read to three");
    assert.equal(await laddersCommand(["--families", "paged"], s.io), 0);
    assert.match(s.said.out.at(-1), /\nfamily +local:ckpt-2 +local:zero\npaged +breaks 9\.2[^\n]* - \[r\]\n/);
  } finally { s.done(); }
  const other = { client: Z, rows: [], gauges: [gauge(2, { wordmath: REFUSED("wordmath") }, { client: Z })] };
  const mine = [gauge(4, { wordmath: walked(12) }, { client: B })];
  assert.equal(buildCard({ client: B, gauges: mine, against: other }).versus.ladders, null, "nothing to set beside each other");
  assert.equal(buildCard({ client: Z, gauges: other.gauges, against: { client: B, rows: [], gauges: mine } }).versus.ladders, null);
});

test("cli ladders: an argument that names no client is an error, not every client", async () => {
  const s = scratch(RUNS);
  try {
    for (const args of [[","], [""], ["", "--json"]]) {
      assert.equal(await laddersCommand(args, s.io), 1, JSON.stringify(args));
      assert.match(s.said.err.at(-1), /^ladders: ".?" names no client — gauged: local:ckpt-1, local:ckpt-2, local:other$/);
    }
    assert.equal(s.said.out.length, 0);
  } finally { s.done(); }
});

test("cli compare --parent: only the families the run walked, and a parent on other instances throughout lends no pair", () => {
  const s = scratch([...RUNS, run("g7", 8, { tally: walked(4), lineup: walked(4) }, { seed: 9 }), run("g8", 9, { tally: walked(12) }, { client: B })]);
  try {
    const r = s.cli("compare", "g8", "--parent");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\ntally .* higher by 7\.4 or more\n/);
    assert.doesNotMatch(r.out, /\n(wordmath|lineup) /, "the parent's other families are not this run's");
    assert.match(r.out, /\nno paired trials: the two sides were gauged on different instances/);
    assert.doesNotMatch(r.out, /\d paired trials|nothing pairs/);
  } finally { s.done(); }
});

// The page's own function, lifted out of app.js and run on a stand-in for the few names it uses: the
// repository has no DOM, and what is checked here is what it asks for and what it puts in which cell.
function pageBeside({ run: shown, clients }) {
  const src = readFileSync(join(dirname(CLI), "web", "public", "app.js"), "utf8");
  const at = src.indexOf("function renderBeside(g) {");
  const body = src.slice(at, src.indexOf("\n}\n", at) + 3);
  const node = (tag, attrs = {}, ...kids) => ({ tag, ...attrs, kids: kids.flat(Infinity).filter((k) => k !== null && k !== undefined) });
  const box = { hidden: true, kids: [], replaceChildren(...kids) { this.kids = kids; } };
  const asked = [];
  const state = { run: shown };
  const render = new Function("state", "$", "fetchOnce", "gaugeLib", "el", `${body}\nreturn renderBeside;`)(state, () => box, (cache, key, url, fallback) => { asked.push(url); cache[key] = clients ? { clients } : fallback; }, gaugeLib, node);
  render(gaugeLib.rereadGauge(shown.gauge, shown.rows));
  const text = (n) => (typeof n === "string" ? n : [n.tag === "small" ? " / " : "", ...n.kids.map(text)].join(""));
  return { src, box, asked, grid: box.kids[1] ? { ...box.kids[1], cells: box.kids[1].kids.map(text) } : null };
}

test("the page sets the other gauged models beside the run on screen, asks again when a run is opened, and keeps a model with no reading out", () => {
  const readings = (byFamily, client) => gaugeLib.newestReadings([gauge(5, byFamily, { client })]);
  const clients = [{ name: A, readings: readings({ wordmath: walked(12) }, A) }, { name: B, readings: readings({ wordmath: walked(8) }, B) }, { name: Z, readings: readings({ wordmath: REFUSED("wordmath") }, Z) }, { name: "local:other", readings: readings({ tally: walked(8) }, "local:other") }];
  const p = pageBeside({ run: run("g2", 2, { wordmath: walked(5) }), clients });
  assert.deepEqual([p.box.hidden, p.asked], [false, ["/api/ladders?mode=harness"]]);
  assert.deepEqual(p.grid.cells, ["family", `${A} (this run)`, B, "wordmath", "breaks 5.6 (5.2-6.4)", "breaks 9.2 (8.3-10.4) / higher by 3.6"], "the run itself, not its model's newer walk; no column for a model refused, or gauged on other families");
  assert.equal(pageBeside({ run: run("g2", 2, { wordmath: walked(5) }), clients: clients.slice(2) }).box.hidden, true);
  // Readings do not wrap, so a column is as wide as its own; a verdict does.
  assert.match(p.grid.style.gridTemplateColumns, /repeat\(2, minmax\(min-content, 1fr\)\)$/);
  assert.match(readFileSync(join(dirname(CLI), "web", "public", "styles.css"), "utf8"), /\.beside small \{[^}]*white-space: normal/);
  assert.ok(/\n  renderBeside\(g\);\n/.test(p.src), "drawn with the gauge block");
  assert.ok(/\n        state\.regressions = \{\};\n        state\.ladders = \{\};\n/.test(p.src), "another run opened: a gauge may have been saved since");
});
