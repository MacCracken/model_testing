// The thermal record: the pmset parser under pressure and without one, the state off macOS and
// through an injected reader, the pooled summary and its phrasing, and the runner stamping every
// row from the entry point's hook with the report line that follows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTherm, parseLevel, thermalState, thermalSummary, describeThermal, machineReader, LEVEL_RETRY_MS, LEVEL_RETRY_MAX_MS } from "../src/thermal.js";
import { runMatrix, summarize } from "../src/runner.js";
import { printSummary } from "../src/report.js";
import { task as health } from "../src/tasks/health.js";

const PRESSURE = "2026-09-10 18:12:00 -0700\nCPU_Scheduler_Limit \t= 100\nCPU_Available_CPUs \t= 8\nCPU_Speed_Limit \t= 63\n";
const IDLE = "Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nNote: No CPU power status has been recorded\n";

test("parseTherm reads the limits pmset prints under pressure and reports none when nothing is recorded", () => {
  assert.deepEqual(parseTherm(PRESSURE), { speedLimitPct: 63, schedulerLimitPct: 100, availableCpus: 8, pressure: true, recorded: true });
  assert.deepEqual(parseTherm(IDLE), { speedLimitPct: 100, schedulerLimitPct: 100, availableCpus: null, pressure: false, recorded: false });
  assert.equal(parseTherm("CPU_Scheduler_Limit = 40\nCPU_Speed_Limit = 100").pressure, true, "a scheduler limit is pressure too");
  assert.equal(parseTherm("").pressure, false);
});

test("thermalState is null off macOS, and on macOS reads through the injected reader with a timestamp", () => {
  assert.equal(thermalState({ platform: "linux" }), null);
  const s = thermalState({ platform: "darwin", read: () => PRESSURE });
  assert.equal(s.platform, "darwin");
  assert.equal(s.speedLimitPct, 63);
  assert.equal(s.pressure, true);
  assert.match(s.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(thermalState({ platform: "darwin", read: () => { throw new Error("no pmset"); } }), null, "a failed read is no record, not a crash");
  assert.equal(thermalState({ platform: "darwin", read: () => 42 }), null);
  assert.equal(s.level, null, "no second reading was asked for");
  assert.equal(s.recorded, true);
});

test("the thermal state level is the reading where pmset publishes nothing: above nominal is pressure, and either source makes a sample recorded", () => {
  assert.deepEqual(["0", "1\n", " 3 ", "", "4", "nominal", null].map(parseLevel), [0, 1, 3, null, null, null, null], "an empty answer is no reading, not nominal");
  // Apple Silicon: pmset prints only its notes.
  const nominal = thermalState({ platform: "darwin", read: () => IDLE, readLevel: () => "0\n" });
  assert.deepEqual([nominal.level, nominal.pressure, nominal.recorded, nominal.speedLimitPct], [0, false, true, 100]);
  const fair = thermalState({ platform: "darwin", read: () => IDLE, readLevel: () => "1\n" });
  assert.deepEqual([fair.level, fair.pressure, fair.recorded], [1, true, true]);
  const serious = thermalState({ platform: "darwin", read: () => PRESSURE, readLevel: () => "2" });
  assert.deepEqual([serious.level, serious.pressure, serious.speedLimitPct], [2, true, 63]);
  // Neither source answered: a sample that says nothing either way.
  const silent = thermalState({ platform: "darwin", read: () => IDLE, readLevel: () => "" });
  assert.deepEqual([silent.level, silent.pressure, silent.recorded], [null, false, false]);
  assert.equal(thermalState({ platform: "darwin", readLevel: () => "2" }).pressure, true, "the level alone is a reading");
  assert.equal(thermalState({ platform: "darwin", read: () => IDLE, readLevel: () => { throw new Error("no osascript"); } }), null);
});

test("the pooled summary and its phrasing", () => {
  const row = (t) => ({ env: t ? { thermal: t } : null });
  assert.equal(thermalSummary([row(null), {}]), null);
  assert.equal(describeThermal(null), "thermal state not sampled");
  const cool = thermalSummary([row({ speedLimitPct: 100, schedulerLimitPct: 100, pressure: false, recorded: true }), row({ speedLimitPct: 100, schedulerLimitPct: 100, pressure: false, recorded: true })]);
  assert.deepEqual(cool, { sampled: 2, recorded: 2, underPressure: 0, minSpeedLimitPct: 100, minSchedulerLimitPct: 100 });
  assert.equal(describeThermal(cool), "no thermal pressure on 2 sampled trials");
  const hot = thermalSummary([row({ speedLimitPct: 100, schedulerLimitPct: 100, pressure: false, recorded: true }), row({ speedLimitPct: 63, schedulerLimitPct: 100, pressure: true, recorded: true }), row({ speedLimitPct: 80, schedulerLimitPct: 50, pressure: true, recorded: true })]);
  assert.deepEqual(hot, { sampled: 3, recorded: 3, underPressure: 2, minSpeedLimitPct: 63, minSchedulerLimitPct: 50 });
  assert.equal(describeThermal(hot), "2 of 3 trials started under thermal pressure (CPU speed limit down to 63 %, scheduler limit 50 %)");
});

test("a sample macOS published nothing for is not a sample without pressure: the summary counts the readings and the phrasing says unknown", () => {
  const row = (t) => ({ env: { thermal: t } });
  // What every saved row carries on this machine: pmset's notes, parsed.
  const unread = { platform: "darwin", ...parseTherm(IDLE), at: "2026-09-12T00:00:00.000Z" };
  const none = thermalSummary(Array.from({ length: 32 }, () => row(unread)));
  assert.deepEqual(none, { sampled: 32, recorded: 0, underPressure: 0, minSpeedLimitPct: 100, minSchedulerLimitPct: 100 });
  assert.equal(describeThermal(none), "macOS published no thermal reading on any of 32 sampled trials — thermal pressure unknown, not absent", "was: no thermal pressure on 32 sampled trials");
  // A summary pooled before the count was kept cannot say either.
  assert.match(describeThermal({ sampled: 3, underPressure: 0, minSpeedLimitPct: 100, minSchedulerLimitPct: 100 }), /unknown, not absent/);
  const read = (level) => thermalState({ platform: "darwin", read: () => IDLE, readLevel: () => String(level) });
  const mixed = thermalSummary([row(unread), row(read(0)), row(read(0))]);
  assert.deepEqual([mixed.sampled, mixed.recorded, mixed.underPressure, mixed.maxLevel], [3, 2, 0, 0]);
  assert.equal(describeThermal(mixed), "no thermal pressure on the 2 of 3 sampled trials with a reading (unknown on the rest)");
  const warm = thermalSummary([row(read(0)), row(read(1)), row(read(2))]);
  assert.deepEqual([warm.recorded, warm.underPressure, warm.maxLevel, warm.minSpeedLimitPct], [3, 2, 2, 100]);
  assert.equal(describeThermal(warm), "2 of 3 trials started under thermal pressure (thermal state up to serious)", "no limit was published, so none is quoted");
});

test("runMatrix stamps every row with the hook's sample, summarize pools it, and the report says so when any trial ran under pressure", async () => {
  const client = { name: "fake:m", model: "m", async chat() { return { text: "ok", usage: null }; }, async runWithTools() { return { text: "{}", structured: {}, toolCalls: [], toolResults: [], rounds: 1, usage: null }; } };
  let n = 0;
  const samples = [{ thermal: { speedLimitPct: 100, schedulerLimitPct: 100, pressure: false } }, { thermal: { speedLimitPct: 63, schedulerLimitPct: 100, pressure: true } }];
  const { rows, summary } = await runMatrix({ tasks: [health], modes: ["noHarness"], clients: [client], count: 2, sampleEnv: () => samples[n++ % 2] });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.env.thermal.speedLimitPct).sort((a, b) => a - b), [63, 100]);
  // The runner pools its own browser-safe copy; held to the fields both shapes of it carry.
  assert.deepEqual([summary.thermal.sampled, summary.thermal.underPressure, summary.thermal.minSpeedLimitPct, summary.thermal.minSchedulerLimitPct], [2, 1, 63, 100]);
  const lines = [];
  printSummary(summary, { log: (l) => lines.push(l) });
  assert.match(lines.join("\n"), /-- thermal: 1 of 2 trials started under thermal pressure \(CPU speed limit down to 63 %/);
  // No hook: no env on the rows, no thermal in the summary, no line.
  const plain = await runMatrix({ tasks: [health], modes: ["noHarness"], clients: [client], count: 1 });
  assert.equal(plain.rows[0].env, null);
  assert.equal(plain.summary.thermal, null);
  const throwing = await runMatrix({ tasks: [health], modes: ["noHarness"], clients: [client], count: 1, sampleEnv: () => { throw new Error("no"); } });
  assert.equal(throwing.rows[0].env, null, "a failing sampler is no record, not a failed trial");
  assert.equal(summarize(rows).thermal.sampled, 2);
});

test("a level reading that did not come is asked for again after a wait — a back-off, not a switch thrown for the life of the process", () => {
  // The two commands through a stand-in runner and clock: pmset prints its notes (Apple Silicon),
  // osascript answers with the level unless it is `slow` (past its two seconds: no output).
  let t = Date.parse("2026-12-23T09:00:00Z"), slow = false;
  const asked = [];
  const read = machineReader({ run: (cmd) => { asked.push(cmd); return cmd === "pmset" ? IDLE : slow ? null : "1\n"; }, now: () => t });
  const sample = (afterMs) => { t += afterMs; asked.length = 0; const s = thermalState({ platform: "darwin", machine: read }); return [s.level, s.recorded, s.pressure, asked.includes("osascript")]; };
  assert.deepEqual(sample(0), [1, true, true, true]);
  // One call does not answer while a large model loads.
  slow = true;
  assert.deepEqual(sample(10_000), [null, false, false, true]);
  slow = false;
  // Not asked again at once: a helper that hangs would hold every sample for its two seconds …
  assert.deepEqual(sample(10_000), [null, false, false, false]);
  assert.deepEqual(sample(LEVEL_RETRY_MS - 20_000), [null, false, false, false]);
  // … but asked again: every later sample of the process read "no reading" although the machine was throttling.
  assert.deepEqual(sample(20_000), [1, true, true, true], "was level null for good");
  assert.deepEqual(sample(10_000), [1, true, true, true], "and every sample after it");
  // A helper that keeps failing is asked less and less often, up to the cap.
  slow = true;
  assert.equal(sample(10_000)[3], true);
  assert.equal(sample(LEVEL_RETRY_MS - 1)[3], false);
  assert.equal(sample(1)[3], true, "after the first wait");
  assert.equal(sample(LEVEL_RETRY_MS)[3], false, "the second wait is twice the first");
  assert.equal(sample(LEVEL_RETRY_MS)[3], true);
  for (let i = 0; i < 6; i++) sample(LEVEL_RETRY_MAX_MS);
  assert.equal(sample(LEVEL_RETRY_MAX_MS - 1)[3], false);
  assert.equal(sample(1)[3], true, "never longer than the cap");
  // An answer starts the waits over.
  slow = false;
  assert.deepEqual(sample(LEVEL_RETRY_MAX_MS), [1, true, true, true]);
  slow = true;
  sample(10_000);
  slow = false;
  assert.deepEqual(sample(LEVEL_RETRY_MS), [1, true, true, true]);
  // A reading younger than maxAgeMs is handed out again, as before.
  asked.length = 0;
  t += 1000;
  thermalState({ platform: "darwin", machine: read, maxAgeMs: 5000 });
  assert.deepEqual(asked, []);
  // pmset alone is still a reading while the level is not asked.
  let hot = machineReader({ run: (cmd) => (cmd === "pmset" ? PRESSURE : null), now: () => t });
  const first = thermalState({ platform: "darwin", machine: hot }), second = thermalState({ platform: "darwin", machine: hot });
  assert.deepEqual([first.speedLimitPct, first.level, first.recorded, second.pressure], [63, null, true, true]);
});
