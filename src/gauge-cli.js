// gauge-cli.js — `cli gauge <client>`: the staircase of gauge.js driven against a real client, and
// its result saved as an ordinary run.
//
//   node src/cli.js gauge local:ornith-1.5:9b                          # every family, harness mode
//   node src/cli.js gauge local:ornith-1.5:9b --families wordmath,lineup --mode noHarness
//   node src/cli.js gauge vllm:ckpt-1200 --trials 12 --budget 45 --instance-seed 7 --parallel 2
//
// A gauge run is a run like any other — rows, config, versions, a summary — so `show`, `compare`,
// `curve`, `trend`, the index and the UI read it; `config.gauge` holds the walk's settings,
// `run.gauge` the reading per family and `run.planned` the trials of the walk in the order it ran
// them. Two checkpoints gauged on the same instance seed meet the same instances at every level
// they share (trial n at a level is minted from the seed, the level's task name and n), so a later
// `compare` pairs them. What a gauge run is not is a matrix: its tasks are the levels the walk
// happened to visit and its trials stop where the staircase did, so it has no holes and is never
// replayed as tasks × count — `gaugeCommand` (gauge.js) is the line that walks it again. The
// preflight runs first, as for any run; an endpoint that stops answering mid-walk ends its
// families as `endpoint` and the run is saved `partial` (exit 2); a request the route refuses (a
// prompt past its context, a parameter it does not take) ends that family's walk where it stood,
// with the refusal in the run's warnings, and is no outage; a prompt the provider's filter flags is
// asked once more and then passed over.

import "./env.js";
import { families as allFamilies, capabilityMap, levelMap } from "./tasks/registry.js";
import { resolveClients, expandServed, endpointsFor, whyUnresolved, limitsOf, describeLimits } from "./providers/index.js";
import { runTrial, summarize, isStructuredMode, MODE_NAMES, trialKey } from "./runner.js";
import { runGauge, describeGauge, describeEstimate, notesBeside, stopNote, unfinishedFamilies, GAUGE_DEFAULTS } from "./gauge.js";
import { preflight, checkClientWith } from "./preflight.js";
import { resolve } from "node:path";
import { newRunId, saveRun, resultsRoot } from "./results.js";
import { pricingFor, costCapFor, describeCap, describeReached } from "./prices.js";
import { flagNumber } from "./args.js";
import { describeCutOff } from "./failures.js";
import { benchVersions } from "./version.js";
import { thermalState, sampleEnvironment } from "./thermal.js";
import { lineageOf } from "./lineage.js";
import { modelParamsFrom, resolveJudge } from "./bench.js";

const USAGE = `usage: node src/cli.js gauge <client> [--families a,b | all] [--mode harness] [--trials 16] [--reversals 4]
                                [--budget <minutes>] [--max-cost <amount>] [--timeout <seconds>] [--instance-seed N] [--parallel N]
                                [--start family=level,…]
                                [--temperature T] [--seed S] [--effort level] [--model-param k=v] [--judge provider:model]
                                [--json] [--no-save] [--no-preflight] [--list]`;

/**
 * The gauge's own flags. Unknown flags and missing values are errors: a mistyped flag must not
 * silently gauge something else. `--start` pairs are kept as written (`needle=16k`): which family
 * and which level they name is settled against the families chosen (`resolveStart`). A family
 * named twice is one family.
 */
export function parseGaugeArgs(argv) {
  const args = { _: [], modelParam: [] };
  const value = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || (v.startsWith("--") && flag !== "--start")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const num = (flag, raw, { min = -Infinity, integer = false } = {}) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) throw new Error(`${flag} must be ${integer ? "a whole number" : "a number"}${min > -Infinity ? ` of at least ${min}` : ""}, got "${raw}"`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--families": case "--family": args.families = [...new Set(value(a, i++).split(",").map((s) => s.trim()).filter(Boolean))]; break;
      case "--mode": case "--modes": args.mode = value(a, i++); break;
      case "--trials": args.trials = num(a, value(a, i++), { min: 2, integer: true }); break;
      case "--reversals": args.reversals = num(a, value(a, i++), { min: 1, integer: true }); break;
      case "--budget": args.budget = num(a, value(a, i++), { min: 0.01 }); break;
      // The same two limits as a bench run's, read by its rule (args.js).
      case "--timeout": args.timeout = flagNumber(a, value(a, i++)); break;
      case "--max-cost": args.maxCost = flagNumber(a, value(a, i++)); break;
      case "--instance-seed": args.instanceSeed = num(a, value(a, i++), { min: 0, integer: true }); break;
      case "--parallel": args.parallel = num(a, value(a, i++), { min: 1, integer: true }); break;
      case "--start": args.start = Object.fromEntries(value(a, i++).split(",").map((p) => { const [f, l, more] = p.split("=").map((x) => x.trim()); if (!f || !l || more !== undefined) throw new Error(`--start takes family=level pairs, got "${p}"`); return [f, l]; })); break;
      case "--temperature": args.temperature = num(a, value(a, i++)); break;
      case "--seed": args.seed = num(a, value(a, i++), { integer: true }); break;
      case "--effort": args.effort = value(a, i++); break;
      case "--model-param": args.modelParam.push(value(a, i++)); break;
      case "--judge": args.judge = value(a, i++); break;
      case "--json": args.json = true; break;
      case "--no-save": args.noSave = true; break;
      case "--no-preflight": args.noPreflight = true; break;
      case "--list": args.list = true; break;
      default:
        if (a.startsWith("-")) throw new Error(`unknown flag ${a}`);
        args._.push(a);
    }
  }
  return args;
}

/** The families a gauge will walk: those named (or all), each once, each with a spec for the mode. → { chosen, skipped: [{ family, why }] }. */
export function chooseFamilies(all, { names = null, mode = "harness", arm = false } = {}) {
  const wanted = [...new Set(names && !names.includes("all") ? names : all.map((f) => f.family))];
  const chosen = [], skipped = [];
  for (const name of wanted) {
    const fam = all.find((f) => f.family === name);
    if (!fam) { skipped.push({ family: name, why: `no such family — one of ${all.map((f) => f.family).join(", ")}` }); continue; }
    let probe;
    try { probe = fam.taskFor(fam.ladder[0]); } catch (err) { skipped.push({ family: name, why: err.message }); continue; }
    if (!probe[mode]) { skipped.push({ family: name, why: `declares no ${mode} spec` }); continue; }
    if (arm && probe.multiTurn) { skipped.push({ family: name, why: "a harness arm cannot take a user's scripted turns" }); continue; }
    if (fam.ladder.length < 2) { skipped.push({ family: name, why: "has one level: nothing to climb" }); continue; }
    chosen.push(fam);
  }
  return { chosen, skipped };
}

// A family's levels as it spells them: plain numbers, or sizes in thousands for the needles ("16k").
const spell = (fam, level) => { const name = fam.nameOf(level); return name.startsWith(fam.family) ? name.slice(fam.family.length) : String(level); };

/**
 * `--start family=level,…` against the families a gauge will walk: every family must be one of
 * them and every level a rung of its ladder, written as a number or the way the family names it
 * (`needle=16k` is `needle=16000`). → { start: { family: level }, problems: [text] }. A staircase
 * handed a level off its ladder starts in the middle without a word, which is why this refuses it.
 */
export function resolveStart(start, chosen) {
  const out = {}, problems = [];
  for (const [family, raw] of Object.entries(start ?? {})) {
    const fam = chosen.find((f) => f.family === family);
    if (!fam) { problems.push(`--start ${family}=${raw}: ${family} is not a family this gauge walks (${chosen.map((f) => f.family).join(", ")})`); continue; }
    const level = fam.ladder.find((l) => String(l) === String(raw) || spell(fam, l) === String(raw) || (String(raw).trim() !== "" && Number(raw) === l));
    if (level === undefined) { problems.push(`--start ${family}=${raw}: ${raw} is not on ${family}'s ladder (${fam.ladder.map((l) => spell(fam, l)).join(" ")})`); continue; }
    out[family] = level;
  }
  return { start: out, problems };
}

/**
 * `signals` is where SIGINT / SIGTERM are listened for (the process; an emitter of its own in a
 * test). → the exit code: 0 done, 1 a command line it cannot place, 2 partial or a refused
 * preflight, 130 interrupted.
 */
export async function gaugeMain(argv, { log = console.log, error = console.error, signals = process } = {}) {
  let args;
  try { args = parseGaugeArgs(argv); } catch (err) { error(`${err.message}\n${USAGE}`); return 1; }
  const families = allFamilies();
  if (args.list) {
    log(`${"family".padEnd(12)} ${"levels (a staircase climbs these)".padEnd(44)} registered   range`);
    for (const f of families) log(`${f.family.padEnd(12)} ${f.ladder.join(" ").padEnd(44)} ${f.levels.join(" ").padEnd(12)} ${f.open ? `${f.min}–${f.max}` : "named levels"}`);
    return 0;
  }
  const target = args._[0];
  if (!target) { error(USAGE); return 1; }
  // One client and nothing else without a flag: `gauge <client> wordmath` with --families forgotten
  // used to drop the word and walk every family, hours of it on a local model.
  if (args._.length > 1) {
    const extra = args._.slice(1);
    const named = extra.flatMap((x) => x.split(",")).filter((x) => families.some((f) => f.family === x));
    error(`unexpected argument${extra.length > 1 ? "s" : ""} ${extra.map((x) => `"${x}"`).join(", ")} — a gauge takes one client${named.length ? `; did you mean --families ${named.join(",")}?` : ""}\n${USAGE}`);
    return 1;
  }
  const mode = args.mode ?? "harness";
  if (!MODE_NAMES.includes(mode)) { error(`--mode must be one of ${MODE_NAMES.join(", ")}, got "${mode}"`); return 1; }

  let modelParams, clients, judge, served;
  try {
    modelParams = modelParamsFrom(args);
    // A bare local provider is what its server lists now — one client when it holds one model.
    served = await expandServed(target);
    clients = served.spec.length ? resolveClients(served.spec, { modelParams, timeoutMs: args.timeout ? Math.max(1, Math.round(args.timeout * 1000)) : null }) : [];
    judge = resolveJudge(args.judge); // under a limit of its own (bench.js)
  } catch (err) { error(err.message); return 1; }
  if (served.unread.length) { error(served.unread.map((u) => `${u.spec}: ${u.why}`).join("\n")); return 1; }
  if (clients.length !== 1) { error(clients.length ? `a gauge walks one client at a time — "${target}" resolves to ${clients.length} (${clients.map((c) => c.name).join(", ")})` : `no client resolved for "${target}" — ${whyUnresolved(target) ?? "check the name and its key or endpoint"}`); return 1; }
  const client = clients[0];
  if (client.structuredOnly && !isStructuredMode(mode)) { error(`${client.name} is a harness arm: it runs the structured modes only`); return 1; }

  const { chosen, skipped } = chooseFamilies(families, { names: args.families ?? null, mode, arm: !!client.structuredOnly });
  if (args.families) for (const s of skipped) if (/no such family/.test(s.why)) { error(`--families ${s.family}: ${s.why}`); return 1; }
  if (!chosen.length) { error(`nothing to gauge: no chosen family declares a ${mode} spec`); return 1; }
  const { start, problems: badStart } = resolveStart(args.start, chosen);
  if (badStart.length) { error(badStart.join("\n")); return 1; }
  let cap = null;
  if (args.maxCost) try { cap = costCapFor(args.maxCost, clients); } catch (err) { error(err.message); return 1; }
  const quiet = !!args.json;
  const limits = limitsOf(clients);
  if (!quiet) for (const line of describeLimits(limits)) log(`limit  ${line}`);
  if (!quiet) for (const s of skipped) log(`skip  ${s.family}: ${s.why}`);

  // Ask first, as any run does: the model's endpoint, and the webserver when a family runs against it.
  const checkClient = checkClientWith();
  const probes = chosen.map((f) => f.taskFor(f.ladder[0]));
  if (!args.noPreflight) {
    const pre = await preflight({ clients, tasks: probes, cells: probes.map((task) => ({ task, mode, client })) }, { checkClient });
    if (!pre.ok) {
      if (args.json) log(JSON.stringify({ status: "not-started", problems: pre.problems, checked: pre.checked }, null, 2));
      // A request the route would refuse is a command line that cannot work, not an endpoint to wait for (see bench.js).
      else if (pre.unfit) error(`not started — ${pre.problems.join("; ")} (--no-preflight runs anyway)`);
      else error(["not started — something this run needs is not answering:", ...pre.problems.map((p) => `  ${p}`), "(--no-preflight runs anyway)"].join("\n"));
      return pre.unfit ? 1 : 2;
    }
    if (!quiet) for (const c of pre.checked) log(`ready  ${c.what}: ${c.note}`);
  }

  const controller = new AbortController();
  let interrupted = false;
  const onSignal = () => { if (interrupted) process.exit(130); interrupted = true; if (!quiet) log("\nstopping after the trials in flight — what ran is saved (again to quit now)"); controller.abort(); };
  signals.on("SIGINT", onSignal);
  signals.on("SIGTERM", onSignal);

  const pricing = pricingFor();
  const thermalStart = thermalState();
  const startedAt = new Date();
  const maxTrials = args.trials ?? GAUGE_DEFAULTS.maxTrials;
  const maxReversals = args.reversals ?? GAUGE_DEFAULTS.maxReversals;
  const { rows, gauge, partial, capped } = await runGauge({
    client, families: chosen, mode, instanceSeed: Number.isInteger(args.instanceSeed) ? args.instanceSeed : null,
    parallel: args.parallel ?? 1, maxTrials, maxReversals, start,
    deadline: args.budget ? Date.now() + Math.round(args.budget * 60_000) : null,
    cap,
    signal: controller.signal,
    runOne: async ({ task, index, seed, signal }) => {
      let env = null;
      try { env = sampleEnvironment() ?? null; } catch { env = null; }
      const row = await runTrial({ task, mode, client, index, seed, signal, judge, pricing });
      if (env) row.env = env;
      return row;
    },
    onEvent: quiet ? null : (ev) => {
      if (ev.type === "family-start") log(`walk  ${ev.family}: ${ev.ladder.join(" ")}${ev.asks ? `\n      ${ev.family} asks ${ev.asks}` : ""}`);
      else if (ev.type === "trial") {
        const r = ev.result;
        log(`${r.error ? "ERR " : r.correct ? "PASS" : "FAIL"}  ${String(r.task).padEnd(14)} ${String(r.latencyMs ?? 0).padStart(7)}ms  ${r.error ? `error: ${[r.error, describeCutOff(r)].filter(Boolean).join(" — ")}${ev.counted ? " — counted as a miss" : ev.refused ? " — refused, not an outage: the walk ends here" : ev.flagged ? ` — flagged by the provider's filter, not counted: ${{ again: "asking once more", next: "going on with another instance of the level", ends: "the walk ends here" }[ev.flagged]}` : " — not counted, trying again"}` : r.reason ?? ""}`);
      } else if (ev.type === "family-done") { const beside = notesBeside(ev.result).join("; "); log(`      ${ev.family}: ${describeEstimate(ev.result)}${beside ? ` [${beside}]` : ""}`); }
    },
  });
  signals.off("SIGINT", onSignal);
  signals.off("SIGTERM", onSignal);

  const taskNames = [...new Set(rows.map((r) => r.task))];
  const summary = summarize(rows, { capabilitiesOf: capabilityMap(taskNames), levelsOf: levelMap(taskNames) });
  // "budget": the cost cap ended a walk — the word a matrix run is saved under for it. (A walk's
  // minutes, --budget, are one of its settings: a gauge they end is "done", as it always was.)
  const status = interrupted ? "cancelled" : capped ? "budget" : partial ? "partial" : "done";
  const id = newRunId();
  const walked = Object.values(gauge.byFamily);
  const run = {
    id,
    createdAt: rows[0]?.startedAt ?? startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    status,
    source: "cli",
    parent: null,
    config: {
      tasks: taskNames, modes: [mode], clients: [client.name],
      count: Math.max(1, ...rows.map((r) => r.index ?? 1)), parallel: args.parallel ?? 1,
      instanceSeed: gauge.instanceSeed, modelParams, judge: judge?.name ?? null,
      // The walk's own settings. `count` above is the highest trial index any level reached, which
      // is all a matrix reader needs; it is not a plan — the plan is the walk, below.
      gauge: { ...gauge.settings, families: chosen.map((f) => f.family), budgetMin: args.budget ?? null, ...(Object.keys(start).length ? { start } : {}), ...(args.timeout ? { timeoutSec: args.timeout } : {}) },
      limits, maxCost: args.maxCost ?? null,
      ...(process.env.BENCH_QUEUE_JOB ? { queueJob: process.env.BENCH_QUEUE_JOB } : {}), // the queue's attempt this run is of (queue.js)
      lineage: lineageOf([client.name]), endpoints: endpointsFor([client.name]),
    },
    // What this run set out to do is what it walked: every trial once, in the order the staircases
    // ran them (a trial lost to an outage and run again is one trial). Nothing else was planned.
    planned: [...new Set(rows.map((r) => trialKey(r)))],
    versions: benchVersions(),
    env: thermalStart ? { thermal: { start: thermalStart, end: thermalState() } } : null,
    warnings: [
      ...skipped.map((s) => `${s.family} not gauged: ${s.why}`),
      ...walked.filter((f) => f.stopped === "endpoint").map((f) => `${f.family}: the endpoint stopped answering — the walk ended after ${f.trials} trial(s)`),
      // A refusal is the route's answer, not its absence: say what it said, and how to walk under it.
      ...walked.filter((f) => f.stopped === "refused").map((f) => {
        const fam = chosen.find((c) => c.family === f.family);
        const under = [...f.ladder].reverse().find((l) => l < (f.refused?.level ?? -Infinity));
        return `${f.family}: the request was refused at ${f.refused?.task ?? f.refused?.level} — ${f.refused?.error ?? "no reason given"} — the walk ended there after ${f.trials} trial(s); asking again would get the same answer${!f.trials && fam && under !== undefined ? ` (--start ${f.family}=${spell(fam, under)} starts under it)` : ""}`;
      }),
      ...walked.filter((f) => f.stopped === "flagged").map((f) => `${f.family}: ${stopNote(f)} (last on ${f.refused.task}) — ${f.refused.error} — the walk ended there after ${f.trials} trial(s); it is not the endpoint that is down, and other instances may pass: walk it again with another --instance-seed`),
      ...walked.filter((f) => f.stopped === "budget").map((f) => `${f.family}: the ${args.budget}-minute budget ended the walk after ${f.trials} trial(s)`),
      ...walked.filter((f) => f.stopped === "cost").map((f) => `${f.family}: the cost cap ended the walk after ${f.trials} trial(s) (${describeReached(cap)})`),
    ],
    progress: { completed: rows.length, total: rows.length },
    ...(cap ? { spent: cap.spent() } : {}),
    summary,
    gauge,
    rows,
  };
  if (!args.noSave) saveRun(run);

  if (args.json) log(JSON.stringify(run, null, 2));
  else {
    log(`\n${describeGauge(gauge)}`);
    // A walk the route cut short is not an outage and not a finished walk: its reason in full, under the table.
    for (const w of run.warnings.filter((x) => /the request was refused at|by the provider's filter, on/.test(x))) log(`\n${w}`);
    // The results directory is the checkout's when the command starts somewhere with none of its own: say where.
    if (!args.noSave) log(`\nsaved: results/runs/${run.id}.json${resolve(process.cwd(), "results") === resultsRoot() ? "" : `  (the results directory is ${resultsRoot()})`}`);
    // The families whose walk did not end on its own rule, by name: a queue reads this line and walks them again.
    const cut = unfinishedFamilies(run);
    const left = cut.length ? ` — not finished: ${cut.join(", ")}` : "";
    if (cap) {
      const ended = walked.filter((f) => f.stopped === "cost").map((f) => f.family);
      log(`\n${describeCap(cap, { judge: judge?.name ?? null, cutShort: interrupted || partial, reached: ended.length ? `it ended the walk${ended.length === 1 ? "" : "s"} of ${ended.join(", ")}${args.noSave ? "" : `; the run is saved as "${status}"`}` : null }).join("\n")}`);
    }
    if (interrupted) log(`\ninterrupted: the walk was stopped${left}; what it reached is saved as "cancelled" (instances #${gauge.instanceSeed})`);
    else if (partial) log(`\npartial: an endpoint stopped answering mid-walk${left}; the run is saved as "${status}" (instances #${gauge.instanceSeed})`);
  }
  return interrupted ? 130 : partial ? 2 : 0;
}
