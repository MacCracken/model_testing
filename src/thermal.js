// thermal.js — the machine's thermal state, recorded with a run so a slow local row is
// explainable. A laptop serving a model through Ollama runs hot, and macOS answers by lowering
// the CPU and GPU clocks (thermal pressure); the same model then takes twelve seconds on one
// trial and three hundred on the next, and the daemon can stop answering for a minute. Nothing in
// the model's row says why. `thermalState()` takes two readings, neither needing privileges:
// `pmset -g therm` for the CPU speed and scheduler limits macOS is imposing (100 when none is
// published), and the process-level thermal state (`NSProcessInfo.thermalState`: 0 nominal, 1 fair,
// 2 serious, 3 critical) as `level`. On Apple Silicon pmset publishes nothing at all, so the level
// is the only signal there; `recorded` says whether either source answered, because a sample with
// no reading is not a sample without pressure. Null off macOS. The entry points sample it at the
// start and end of a run (`run.env.thermal`) and hand `sampleEnvironment` to `runMatrix`, which
// stamps every trial's start state on its row (`row.env.thermal`); `summarize` pools those into
// `summary.thermal` and the report prints a line when any trial ran under pressure. Node-side.

import { spawnSync } from "node:child_process";

export const THERMAL_LEVELS = ["nominal", "fair", "serious", "critical"];

// The lines pmset prints under pressure: "CPU_Speed_Limit = 63", "CPU_Available_CPUs = 8",
// "CPU_Scheduler_Limit = 100". When nothing has been recorded it prints notes instead.
export function parseTherm(text) {
  const t = String(text ?? "");
  const num = (key) => { const m = t.match(new RegExp(`${key}\\s*=\\s*(\\d+)`)); return m ? Number(m[1]) : null; };
  const speed = num("CPU_Speed_Limit"), scheduler = num("CPU_Scheduler_Limit"), cpus = num("CPU_Available_CPUs");
  const speedLimitPct = speed ?? 100, schedulerLimitPct = scheduler ?? 100;
  return { speedLimitPct, schedulerLimitPct, availableCpus: cpus, pressure: speedLimitPct < 100 || schedulerLimitPct < 100, recorded: speed !== null || scheduler !== null };
}

// The thermal state as osascript prints it: one digit, 0 to 3. Anything else is no reading.
export function parseLevel(out) {
  const s = String(out ?? "").trim();
  return /^[0-3]$/.test(s) ? Number(s) : null;
}

// Both readings from the machine. Each is a synchronous spawn (the second about 50 ms), so a
// reading younger than `maxAgeMs` is handed out again rather than taken per trial.
//
// An osascript that gives no level — not there, or past its two seconds on a loaded machine — is
// not asked again at once: the spawn blocks the event loop, and a helper that hangs would hold
// every sample (and every stream being timed) for those two seconds. But it is asked again, after
// LEVEL_RETRY_MS and then twice as long each time it fails, up to LEVEL_RETRY_MAX_MS. It used to be
// never: on Apple Silicon the level is the only signal, a loaded machine is when the helper is slow
// and when the reading matters, and one unanswered call left every later row of the process — days
// of them under `serve` — without a reading.
export const LEVEL_RETRY_MS = 5 * 60_000;
export const LEVEL_RETRY_MAX_MS = 30 * 60_000;
const spawned = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: "utf8", timeout: 2000 }).stdout; } catch { return null; } };
// `run` and `now` stand in for the spawn and the clock (tests); each reader keeps its own state.
export function machineReader({ run = spawned, now = Date.now } = {}) {
  let last = null, retryAt = 0, wait = LEVEL_RETRY_MS;
  return (maxAgeMs = 0) => {
    const ms = now();
    if (last && ms - last.ms < maxAgeMs) return last;
    const text = run("pmset", ["-g", "therm"]);
    let level = null;
    if (ms >= retryAt) {
      level = parseLevel(run("osascript", ["-l", "JavaScript", "-e", 'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState']));
      if (level === null) { retryAt = ms + wait; wait = Math.min(wait * 2, LEVEL_RETRY_MAX_MS); }
      else wait = LEVEL_RETRY_MS;
    }
    last = { ms, at: new Date(ms).toISOString(), text, level };
    return last;
  };
}
const readMachine = machineReader();

// `read` / `readLevel` stand in for the two commands (tests); with either given, nothing is spawned.
// `machine` is the reader of both (a `machineReader`; the process's own unless one is given).
export function thermalState({ platform = process.platform, read = null, readLevel = null, maxAgeMs = 0, machine = readMachine } = {}) {
  if (platform !== "darwin") return null;
  let text = null, level = null, at = new Date().toISOString();
  if (read || readLevel) {
    try { text = read ? read() : ""; level = readLevel ? parseLevel(readLevel()) : null; } catch { return null; }
  } else {
    ({ text, level, at } = machine(maxAgeMs));
  }
  if (typeof text !== "string" && level === null) return null;
  const limits = parseTherm(typeof text === "string" ? text : "");
  // Anything above nominal is thermal pressure in macOS's own terms, whether or not a limit is published.
  return { platform: "darwin", ...limits, level, pressure: limits.pressure || (level ?? 0) >= 1, recorded: limits.recorded || level !== null, at };
}

// What `runMatrix` stamps on a trial: the environment at its start, or null where nothing is read.
// Trials that start within a few seconds of each other share one reading.
export function sampleEnvironment() {
  const thermal = thermalState({ maxAgeMs: 5000 });
  return thermal ? { thermal } : null;
}

// The pooled reading over a run's rows, for the report: how many trials were sampled, for how many
// of them macOS published a reading at all (`recorded` — a sample without one says nothing either
// way), how many ran under pressure, the lowest limits seen, and the highest thermal state where
// any sample carried one.
export function thermalSummary(rows) {
  const sampled = (rows ?? []).map((r) => r?.env?.thermal).filter((t) => t && typeof t.speedLimitPct === "number");
  if (!sampled.length) return null;
  const under = sampled.filter((t) => t.pressure);
  const levels = sampled.map((t) => t.level).filter((l) => typeof l === "number");
  return {
    sampled: sampled.length,
    recorded: sampled.filter((t) => t.recorded || t.pressure).length,
    underPressure: under.length,
    minSpeedLimitPct: Math.min(...sampled.map((t) => t.speedLimitPct)),
    minSchedulerLimitPct: Math.min(...sampled.map((t) => t.schedulerLimitPct ?? 100)),
    ...(levels.length ? { maxLevel: Math.max(...levels) } : {}),
  };
}

export function describeThermal(t) {
  if (!t) return "thermal state not sampled";
  const trials = (n) => `${n} sampled trial${n === 1 ? "" : "s"}`;
  if (t.underPressure) {
    const how = [
      t.minSpeedLimitPct < 100 ? `CPU speed limit down to ${t.minSpeedLimitPct} %` : null,
      t.minSchedulerLimitPct < 100 ? `scheduler limit ${t.minSchedulerLimitPct} %` : null,
      t.maxLevel >= 1 ? `thermal state up to ${THERMAL_LEVELS[t.maxLevel] ?? t.maxLevel}` : null,
    ].filter(Boolean);
    return `${t.underPressure} of ${t.sampled} trials started under thermal pressure${how.length ? ` (${how.join(", ")})` : ""}`;
  }
  // No pressure seen is a finding only where there was a reading to see it in. A summary from
  // before the count was kept cannot say, and reads as unknown too.
  if (!t.recorded) return `macOS published no thermal reading on any of ${trials(t.sampled)} — thermal pressure unknown, not absent`;
  if (t.recorded < t.sampled) return `no thermal pressure on the ${t.recorded} of ${trials(t.sampled)} with a reading (unknown on the rest)`;
  return `no thermal pressure on ${trials(t.sampled)}`;
}
