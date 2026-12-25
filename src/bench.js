// bench.js — run tasks in one or more modes against one or more clients, score, and record.
//
// Usage:
//   node src/bench.js --task health --mode harness --clients openai:gpt-4o-mini
//   node src/bench.js --task all --modes noHarness,harness --clients local:ornith-1.5:9b --count 3
//   node src/bench.js --task health,reason,regex --modes noHarness,harness --clients openai:gpt-4o-mini --count 8 --parallel 8
//   node src/bench.js --task wordmath4,tally60 --modes noHarness,harness --clients openai:gpt-4o-mini --count 4 --instance-seed 7   # same problems every run
//   node src/bench.js --task hello --clients local            # every model the local daemon lists
//   node src/bench.js --task all --clients openai:gpt-6-luna --effort none --count 4 --max-cost 5 --timeout 300   # start no trial past five dollars; five minutes a request
//
// Flags are written "--flag value". A flag this command does not read, a --flag=value, a flag
// without its value and a number that is not one are errors (args.js); so is a named client that
// does not resolve, unless --skip-missing says to run without it.
//
// Every run is saved under results/runs/ (so the web UI can review it too); --json also prints
// the rows to stdout, --no-save skips persistence. Ctrl-C (or a kill) stops the run after the trials
// in flight and saves what completed as "cancelled", to be filled with --replay <run> --holes.

import "./env.js";
import { resolve as resolvePath } from "node:path";
import { indexRuns, scoredInstances, instanceKey } from "./store.js";
import { lineageOf } from "./lineage.js";
import { getTask, tasks as allTasks, capabilityMap, levelMap } from "./tasks/registry.js";
import { endpointsFor, resolveClients, expandServed, configuredProviders, unresolvedClients, describeUnresolved, modelNote, whyUnresolved, limitsOf, describeLimits } from "./providers/index.js";
import { runMatrix, planMatrix, trialKey, isStructuredMode, describeSignificance, compareRows, describePaired, describePairs, describeSetAside, describeTreated, rowErrorKind, MODE_NAMES, DEFAULT_MODES } from "./runner.js";
import { preflight, checkClientWith, checkServer } from "./preflight.js";
import { holesOf, stillOpen, describeHoles, describeFill, gaugeRefusal, fillCommand, trialKeysOf, trialsAgain, listedTrials, trialsPerCell, highestIndex } from "./holes.js";
import { newRunId, saveRun, loadRun, resultsRoot } from "./results.js";
import { pricingFor, costCapFor, describeCap, describeReached } from "./prices.js";
import { describeCutOff } from "./failures.js";
import { parseArgs } from "./args.js";
import { benchVersions } from "./version.js";
import { thermalState, sampleEnvironment, thermalSummary } from "./thermal.js";
import { makeJudge } from "./judge.js";
import { envValue } from "./util.js";
import { gatesFromArgs, gateNames, gateRun, describeRunGates } from "./gates.js";
import { schemaText } from "./report.js";

// The judge model for open-ended tasks: --judge provider:model, else BENCH_JUDGE, else none.
// It keeps a limit of its own, whatever --timeout gives the models under test and whatever a replayed
// run recorded for them: BENCH_TIMEOUT_MS a request when that is set, else its route's default (two
// minutes hosted, five local). A grade is a short answer, and a judge that hangs is no miss of theirs.
export function resolveJudge(spec) {
  const chosen = spec || envValue("BENCH_JUDGE");
  if (!chosen) return null;
  const [client] = resolveClients(chosen);
  // The reason by name where there is one: a retired id, a key that is not set, an unknown provider.
  if (!client) throw new Error(`--judge ${chosen}: ${whyUnresolved(chosen) ?? "no usable client (unknown provider, missing key, or a harness arm)"}`);
  if (client.structuredOnly) throw new Error(`--judge ${chosen}: a harness arm cannot be the judge`);
  return makeJudge(client);
}

function fail(msg) {
  console.error(JSON.stringify({ ok: false, error: msg }));
  process.exit(1);
}

// main() as an entry point runs it: an error (a bad flag included) is one JSON line on stderr and
// exit 1. `cli bench`, `cli replay` and `cli suite` call this in their own process — a wrapper
// process would have to pass signals on, and a Ctrl-C would reach the run twice.
export const run = (argv, opts) => main(argv, opts).catch((err) => fail(err.message));

// The flags a run reads (parseArgs keys); anything else on its command line is an error.
export const BENCH_FLAGS = ["task", "mode", "provider", "model", "clients", "count", "parallel", "instanceSeed", "json", "noSave", "temperature", "seed", "modelParam", "judge", "replay", "gate", "gates", "timeBox", "timeout", "maxCost", "strict", "minTrials", "effort", "noPreflight", "endpointWaits", "holes", "skipMissing"];

// A name given twice is one task (or mode): twice in the matrix it would run every trial twice
// under one trial key, and nothing pairs on a key that is not unique.
export function resolveTasks(spec) {
  if (!spec) return allTasks;
  const names = (Array.isArray(spec) ? spec : String(spec).split(","))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (!names.length || names.includes("all")) return allTasks;
  return [...new Set(names)].map(getTask);
}

export function resolveModes(spec) {
  if (!spec) return [...DEFAULT_MODES];
  const modes = (Array.isArray(spec) ? spec : String(spec).split(","))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (!modes.length) return [...DEFAULT_MODES];
  for (const m of modes) {
    if (!MODE_NAMES.includes(m)) throw new Error(`--mode must be one of ${MODE_NAMES.join(", ")}, got "${m}"`);
  }
  return [...new Set(modes)];
}

// The determinism knobs from the CLI, keeping only the ones actually given.
// `--model-param key=value` covers everything else a provider accepts (e.g. `think=false` for
// Ollama's thinking models); values parse as JSON when they can, else stay strings.
export function modelParamsFrom({ temperature, seed, modelParam, effort } = {}) {
  const params = {};
  if (Number.isFinite(temperature)) params.temperature = temperature;
  if (Number.isFinite(seed)) params.seed = seed;
  // The reasoning-effort knob for the whole run; translated per provider when the client is built.
  if (effort) params.effort = effort;
  for (const kv of modelParam ?? []) {
    const eq = String(kv).indexOf("=");
    if (eq === -1) throw new Error(`--model-param expects key=value, got "${kv}"`);
    const key = kv.slice(0, eq).trim();
    const raw = kv.slice(eq + 1).trim();
    let value = raw;
    try { value = JSON.parse(raw); } catch { /* keep the string */ }
    params[key] = value;
  }
  return params;
}

// Human-readable note for each (task, mode) pair a run skips: the task has no such spec, it is
// graded by a judge the run does not have, an arm cannot run it, or its endpoint went down. A
// variant shares its base client's endpoint, so "its endpoint" covers both names.
export function describeSkipped(skipped) {
  return skipped.map((s) => (s.why === "endpoint down"
    ? `${s.task}/${s.mode} for ${s.client}: ${s.trials} trial${s.trials === 1 ? "" : "s"} not run — ${s.endpoint === s.client || String(s.client).startsWith(`${s.endpoint}@`) ? "its endpoint" : s.endpoint} stopped answering`
    : s.why === "no judge"
      ? `${s.task}/${s.mode} skipped: graded by a judge and the run has none (--judge provider:model or BENCH_JUDGE)`
      : s.client
        ? `${s.task}/${s.mode} skipped for ${s.client}: ${s.why === "multi-turn" ? "a harness arm cannot take a user's scripted turns" : "a harness arm runs structured modes only"}`
        : `${s.task}/${s.mode} skipped: the task declares no ${s.mode} spec`));
}

// What a run's error rows were, by whose failure: "12 transport, 3 timeout". Rows from before the
// kind was recorded are read from their message.
export function describeErrors(rows) {
  const by = {};
  for (const r of rows) if (r.error) { const k = rowErrorKind(r); by[k] = (by[k] ?? 0) + 1; }
  return Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
}

/**
 * What a finished run says of the trials that gave no answer, one line each for four different
 * things. An outage — the endpoint, the webserver, the judge — is not the model's doing, and a fill
 * runs it again. A model that ran out of time is outside the percentages too, but failures.js counts
 * it as a failure of the model's, so it is not called an outage here: the line says how far the
 * replies had got, and a longer limit is advised only where one had not begun. A tool call the
 * server could not read is the model's failure in the same way, and a fill may well get past it. A
 * prompt the provider's filter flagged is neither: the endpoint was up, and the model never saw it. A
 * run that is not saved (`saved: false`) has nothing to show or to fill, so its lines name no
 * command. `maxCost` and `timeoutSec` are the run's own limits, which its fill is given too.
 */
export function describeLost(rows, id, { saved = true, maxCost = null, timeoutSec = null } = {}) {
  const fill = fillCommand(id, { maxCost, timeoutSec });
  const kindOf = rowErrorKind;
  const late = rows.filter((r) => r.error && kindOf(r) === "timeout" && r.errorSource !== "judge" && !/^judge \S/.test(r.error));
  const lost = rows.filter((r) => r.error && !late.includes(r) && ["transport", "timeout"].includes(kindOf(r)));
  const lines = lost.length ? [`${describeErrors(lost)} error row(s) are not the model's doing${saved ? ` — run them again with: ${fill}` : ""}`] : [];
  if (late.length) {
    const writing = late.filter((r) => typeof r.cutOff?.ttftMs === "number");
    const silent = late.filter((r) => r.cutOff && typeof r.cutOff.ttftMs !== "number");
    const how = [writing.length ? `${writing.length} while still writing` : "", silent.length ? `${silent.length} before a first token` : ""].filter(Boolean).join(", ");
    const next = [
      writing.length ? `see what one was writing with: node src/cli.js show ${id} --trial ${rows.indexOf(writing[0]) + 1}` : "",
      writing.length < late.length ? `run them again under a longer limit with: ${fillCommand(id, { maxCost })} --timeout <seconds> (BENCH_TIMEOUT_MS, or ARM_TIMEOUT_MS for a harness arm, sets it for every run)` : "",
    ].filter(Boolean).join("; ");
    lines.push(`${late.length} trial(s) ran out of time${how ? ` (${how})` : ""}: no answer, so not in the correct %, but counted as a failure of the model's${saved ? ` — ${next}` : ""}`);
  }
  const garbled = rows.filter((r) => r.error && kindOf(r) === "malformed").length;
  if (garbled) lines.push(`${garbled} trial(s) ended in a tool call the server could not read: no answer, so not in the correct %, but counted as a failure of the model's${saved ? ` — asked again it may write the call well: ${fill}` : ""}`);
  const flagged = rows.filter((r) => r.error && kindOf(r) === "flagged").length;
  if (flagged) lines.push(`${flagged} trial(s) were refused by the provider, whose filter flagged the prompt: neither an outage nor the model's doing${saved ? ` — asked again it may let the same prompt through: ${fill}` : ""}`);
  return lines;
}

/** What a run says of the cost cap that ended it, in its warnings — one sentence, whether it was started here or from the page. `fill` is the command that runs the rest, for a run that is saved. */
export const describeCapped = (cap, { completed, planned, fill = null }) => `cost cap reached (${describeReached(cap)}): ${completed} of ${planned} trials completed${fill ? ` — run the rest with: ${fill}` : ""}`;

// A replay takes the saved run's tasks, modes, clients, count, parallelism, instance seed and
// judge wherever the command line leaves them unsaid, and its model knobs under any given now:
// the same instances against the same or another model, as a new run parented to the original.
export function replayArgs(run, args = {}) {
  const c = run.config ?? {};
  const out = { replayParams: c.modelParams ?? {} };
  if (args.task === undefined && c.tasks?.length) out.task = c.tasks.join(",");
  if (args.mode === undefined && c.modes?.length) out.mode = c.modes.join(",");
  if (args.clients === undefined && c.clients?.length) out.clients = c.clients.join(",");
  if (args.count === undefined && Number.isInteger(c.count) && c.count >= 1) out.count = c.count;
  if (args.parallel === undefined && Number.isInteger(c.parallel) && c.parallel >= 1) out.parallel = c.parallel;
  if (args.instanceSeed === undefined && Number.isInteger(c.instanceSeed)) out.instanceSeed = c.instanceSeed;
  if (args.judge === undefined && c.judge) out.judge = c.judge;
  // A fill (or a replay of one) ran only the trials it lists, so its replay runs those and not the
  // whole matrix of its configuration. With another task, mode, client or count on the command line
  // the keys would name other trials than the ones asked for: the list is dropped.
  // A run that names its trials per task (`trialsOf`, holes.js) names no model: another one, or another
  // mode, is asked the same trials.
  const again = trialsAgain(c, { tasks: args.task === undefined ? null : String(args.task).split(",").map((s) => s.trim()).filter(Boolean), count: args.count ?? null });
  if (again) out.trialsOf = again;
  const list = listedTrials(c);
  if (list && ["task", "mode", "clients", "count"].every((k) => args[k] === undefined)) out.only = list;
  return out;
}

// The paired reading of a replay against its parent: the same instances, so McNemar applies.
export function describeReplay(parent, run) {
  const c = compareRows(parent.rows ?? [], run.rows ?? [], { levelsOf: levelMap([...new Set((run.rows ?? []).map((r) => r.task))]) });
  const L = [`replay of ${parent.id}: ${c.pairs} paired trial(s) (${c.unpairedA} parent-only, ${c.unpairedB} replay-only)`];
  // An error row is no answer: a pair with one on either side is set aside and counted, never a discordant pair.
  const aside = describeSetAside(c, { a: "parent", b: "replay" });
  if (aside) L.push(aside);
  if (!c.pairs) {
    L.push(c.setAside
      ? `nothing pairs — every trial both runs have is an error row on one side; replay ${parent.id} --holes runs the parent's lost trials again`
      : "nothing pairs — a pair needs the same task and trial index, and the same client when both runs share models; narrow with --clients, --task or --modes");
    return L.join("\n");
  }
  L.push(...describePairs(c, { a: "parent", b: "replay" }));
  if (c.overall) L.push(`overall: parent ${c.overall.aPct.toFixed(1)}% → replay ${c.overall.bPct.toFixed(1)}% · ${describePaired(c.overall)}`);
  return L.join("\n");
}

/**
 * A whole CLI run: the arguments, the preflight, the matrix with pricing and the dead-endpoint
 * stop, the run record, the gates and the exit code. aggregate.js is this same function with
 * another default client list and the full report after the run (`report`), so the two entry
 * points cannot differ in what protects a run or in what a row records. `trialsOf` names the trials
 * of each task for a run that is no rectangle (`suite focus`; see holes.js). Resolves to the run's
 * record, for a caller with something to say of it; to nothing where there was no run.
 */
export async function main(argv = process.argv.slice(2), { source = "cli", everyClient = false, report = null, trialsOf: named = null } = {}) {
  const args = parseArgs(argv, { allow: BENCH_FLAGS, positionals: 0, command: source === "aggregate" ? "aggregate" : "bench" });
  // What the command line itself names, before a replay fills in the rest: a client typed here
  // that does not resolve stops the run; one inherited from the parent is a warning.
  const clientsTyped = args.clients !== undefined || args.provider !== undefined || args.model !== undefined;

  // --replay <run>: the saved run's configuration, each part overridable, and the new run parented to it.
  let parentRun = null;
  if (args.replay) {
    parentRun = loadRun(args.replay);
    if (!parentRun) fail(`unknown run: ${args.replay}`);
    // A gauge run is a walk: its tasks × count is a rectangle it never asked for, so neither a
    // replay nor a fill of it is the same measurement. The gauge line walks it again.
    if (parentRun.config?.gauge) fail(gaugeRefusal(parentRun));
    Object.assign(args, replayArgs(parentRun, args));
  }

  let taskList, modeList;
  try {
    taskList = resolveTasks(args.task);
    modeList = resolveModes(args.mode);
  } catch (err) {
    fail(err.message);
  }

  const trialsOf = named ?? args.trialsOf ?? null;
  const count = trialsOf ? highestIndex(trialsOf) : args.count ?? 1;
  const parallel = args.parallel ?? 1;
  const quiet = !!args.json;

  // --clients takes precedence over --provider/--model. The comparative report's default is every
  // configured model — each provider by its bare name, read as one typed is — and a run's is one named model.
  const modelParams = { ...(args.replayParams ?? {}), ...modelParamsFrom(args) };
  const everyModel = args.clients === undefined && everyClient && !clientsTyped;
  const clientSpec = args.clients ?? (everyModel ? configuredProviders() : [{ provider: args.provider ?? "openai", model: args.model ?? "gpt-4o-mini" }]);
  // This run's time limit (--timeout), of a request for a model and of a trial for an arm. A replay
  // that is given none runs under the limits its parent recorded, unless the environment sets one.
  const timeoutMs = args.timeout ? Math.max(1, Math.round(args.timeout * 1000)) : null;
  let clients, unresolved;
  try {
    // A bare local provider is what its server lists now; one that cannot be read is a client that
    // did not resolve, never a list of ids that may not be there.
    const served = await expandServed(clientSpec);
    if (!quiet) for (const e of served.expanded) console.log(`clients  ${e.spec} is ${e.models.length} model${e.models.length === 1 ? "" : "s"} on its server now: ${e.models.join(", ")}`);
    clients = !served.spec.length ? [] : resolveClients(served.spec, { modelParams, timeoutMs, limits: parentRun?.config?.limits ?? null });
    unresolved = describeUnresolved([...served.unread, ...unresolvedClients(served.spec)]);
  } catch (err) {
    fail(err.message);
  }
  if (!clients.length) fail(`no client resolved — ${unresolved.join("; ") || "no provider has a key or a model listed; name one with --clients provider:model"}`);
  // A named client that does not resolve is not dropped in silence: a typo in one of two would turn
  // an A/B into a single-model run. A list inherited from a replayed run goes on with what resolves, and
  // so does "every configured model" with a local server that is down: it is said, and nobody named it.
  if (unresolved.length && clientsTyped && !args.skipMissing) fail(`${unresolved.join("; ")} (--skip-missing runs without ${unresolved.length === 1 ? "it" : "them"})`);
  for (const line of unresolved) console.error(`client not run — ${line}`);
  const requestedClients = (Array.isArray(clientSpec) ? clientSpec : String(clientSpec).split(",")).map((s) => (typeof s === "string" ? s.trim() : `${s.provider}:${s.model}`)).filter(Boolean);
  if (everyModel && !quiet) console.log(`clients  ${clients.map((c) => c.name).join(", ")}  (every configured model; name some with --clients)`);

  const limits = limitsOf(clients);
  if (!quiet) for (const line of describeLimits(limits)) console.log(`limit  ${line}`);

  // A cost cap (--max-cost <amount>): no trial starts once the rows have cost it (prices.js). A model
  // with no price would run past it unseen, so it is refused here, before anything is asked of it.
  let cap = null;
  if (args.maxCost) try { cap = costCapFor(args.maxCost, clients); } catch (err) { fail(err.message); }

  let judge = null;
  try { judge = resolveJudge(args.judge); } catch (err) { fail(err.message); }

  // Gates (--gate <spec>, --gates <file>) are read before the run so a bad spec fails fast, and
  // evaluated once the run is saved — with an exit code, so a checkpoint can fail CI.
  let gateSpec = null;
  if (args.gate?.length || args.gates) {
    // A task gate may name any task that resolves — a level this run mints (wordmath9) like a
    // registered one; a family:level gate stays on the registered levels (gates.js).
    const names = { ...gateNames(allTasks), resolves: (name) => { try { return !!getTask(name); } catch { return false; } } };
    try { gateSpec = gatesFromArgs(args, names, { fallbackMinTrials: trialsPerCell({ trialsOf, count }) }); } catch (err) { fail(err.message); }
  }
  const capabilitiesOfAll = capabilityMap(taskList.map((t) => t.name));
  const levelsOfAll = levelMap(taskList.map((t) => t.name));

  // The run has no judge: a task graded by one is skipped here as the matrix will skip it, so the
  // plan, the skip notes and a fill's hole list all describe the trials that really start.
  const plan = planMatrix({ tasks: taskList, modes: modeList, clients, count, judge: !!judge });

  // --replay <run> --holes: only what that run was asked for and has no scored row for — the rows
  // that errored and the trials that never started — on the same seeds, as a run parented to it.
  let holes = null;
  if (args.holes) {
    if (!parentRun) fail("--holes fills a saved run: node src/bench.js --replay <run-id> --holes");
    holes = holesOf(parentRun, { cells: plan.cells, count });
    // A hole another run has since scored — an earlier fill, a replay of those tasks — is closed.
    // The index is a convenience here, never a dependency: without it every hole of the run counts,
    // and the fill says so. It is brought up to date first (`indexRuns` opens it, adds the columns
    // an older bench did not write and reads the changed files): asked as it lies, an index from
    // before `ctx_seed` refuses the question, and one just migrated answers it with every seed
    // unknown — an old inventory then closes a hole it never ran.
    const all = holes.length;
    if (all) {
      try { indexRuns(); holes = stillOpen(holes, parentRun, scoredInstances({ clients: clients.map((c) => c.name) }), instanceKey); }
      catch (err) { console.error(`fill  the index could not be read (${err?.message ?? err}) — every hole of ${parentRun.id} counts, one another run has since closed included`); }
    }
    if (!quiet && holes.length < all) console.log(`fill  ${all - holes.length} of ${all} hole(s) in ${parentRun.id} were closed by other runs since`);
    if (!holes.length) {
      if (args.json) console.log(JSON.stringify({ status: "nothing-to-fill", parent: parentRun.id }));
      else console.log(`${parentRun.id} has no holes: every planned trial has a scored row (or a refusal that would repeat)`);
      return;
    }
    if (!quiet) console.log(`fill  ${holes.length} hole(s) in ${parentRun.id}: ${describeHoles(holes)}`);
  }
  // A replay of a fill is limited to the trials the fill ran (`replayArgs`); when the command line
  // changed the matrix, say that the whole of it runs instead.
  const only = holes ? holes.map((h) => h.key) : args.only ?? (trialsOf ? trialKeysOf(trialsOf, { modes: modeList, clients: clients.map((c) => c.name) }) : null);
  if (!quiet && !holes && parentRun) {
    if (args.only) console.log(`replay  limited to the ${only.length} trial(s) ${parentRun.id} ran (it was a fill)`);
    else if (trialsOf) console.log(`replay  the ${only.length} trial(s) ${parentRun.id} names for these tasks, the same instances`);
    else if (Array.isArray(parentRun.config?.only)) console.log(`replay  ${parentRun.id} ran ${parentRun.config.only.length} trial(s) of this matrix; with --task, --modes, --clients or --count given, the whole matrix runs`);
  }
  const skipNotes = describeSkipped(plan.skipped);
  if (!quiet) for (const note of skipNotes) console.log(`skip  ${note}`);
  // With or without --json: a request that plans nothing is refused before anything is saved.
  if (!plan.total) fail(`nothing to run — ${skipNotes.length ? `${skipNotes.slice(0, 3).join("; ")}${skipNotes.length > 3 ? `; and ${skipNotes.length - 3} more` : ""}` : "no selected task declares any of the selected modes"}`);
  // The trials that will start: the plan's, or the listed ones among them; and the cells they are of.
  const listed = only ? new Set(only) : null;
  const startsIn = (c) => (listed ? Array.from({ length: count }, (_, i) => trialKey({ task: c.task.name, mode: c.mode, client: c.client.name, index: i + 1 })).filter((k) => listed.has(k)).length : count);
  const cells = plan.cells.filter(startsIn);
  let planned = cells.reduce((n, c) => n + startsIn(c), 0);
  if (!planned) fail(`nothing to run — none of the ${only.length} trial(s) ${parentRun?.id ?? "the plan"} lists is in this matrix (a task, mode or client it names is not planned here)`);
  if (report && !quiet) console.log(`running ${taskList.length} task(s) x ${modeList.length} mode(s) x ${clients.length} client(s) x ${count} = ${listed ? `${planned} of ${plan.total}` : plan.total} trials\n`);

  // OpenAI's chat route refuses a temperature other than the default on its reasoning models, and
  // function tools with any reasoning_effort but "none"; say so before the rows do.
  if (clients.some((c) => (c.provider === "openai" || String(c.name).startsWith("openai:")) && (c.effort || modelParams.effort)) && modelParams.temperature !== undefined) {
    console.error("note: OpenAI's reasoning models refuse a temperature with reasoning_effort (and function tools with any effort but none); those rows will carry the refusal");
  }
  // What a named model needs on this route (the registry's MODEL_NOTES, from the provider's docs):
  // said once per model before the run, so a refusal in the rows is not the first news of it.
  const noted = new Set();
  for (const c of clients) {
    // An arm reaches its model through its own harness, where these do not apply.
    const note = c.structuredOnly ? null : modelNote(c.model);
    if (!note || noted.has(c.model)) continue;
    noted.add(c.model);
    console.error(`note: ${c.model} — ${note}`);
  }

  // A time box (--time-box <minutes>): when it is up, no more trials start, the ones in flight are
  // cancelled, and what completed is saved (status "timeout") and gated like any run. It starts
  // here, with the preflight inside it — after the paths above that end without a run, so none of
  // them is held open by the timer.
  const controller = new AbortController();
  const timeBoxMs = args.timeBox ? Math.round(args.timeBox * 60_000) : null;
  let timeBoxHit = false;
  const timer = timeBoxMs ? setTimeout(() => { timeBoxHit = true; controller.abort(); }, timeBoxMs) : null;

  // Ask before writing anything: every model's endpoint, and the webserver when a selected task runs
  // against it. A no ends the run here with exit code 2 (not judged) — not as a file of error rows.
  const checkClient = checkClientWith();
  if (!args.noPreflight) {
    const pre = await preflight({ clients, tasks: taskList, cells }, { checkClient });
    // A request the route would refuse is refused here, as any other command line that cannot work is
    // (exit 1): nothing is down, and a queue that waited and asked again would get the same answer.
    if (pre.unfit) {
      if (args.json) { console.log(JSON.stringify({ status: "not-started", problems: pre.problems, checked: pre.checked }, null, 2)); process.exit(1); }
      fail(`not started — ${pre.problems.join("; ")} (--no-preflight runs anyway)`);
    }
    if (!pre.ok) {
      // The queue reads this first line to tell a refusal from a failure (queue.js `readOutcome`).
      const lines = ["not started — something this run needs is not answering:", ...pre.problems.map((p) => `  ${p}`), "(--no-preflight runs anyway)"];
      if (args.json) console.log(JSON.stringify({ status: "not-started", problems: pre.problems, checked: pre.checked }, null, 2));
      else console.error(lines.join("\n"));
      process.exit(2);
    }
    if (!quiet) for (const c of pre.checked) console.log(`ready  ${c.what}: ${c.note}`);
  }

  // Ctrl-C or a kill: the same clean ending as the time box — nothing more starts, the trials in
  // flight are cancelled, what completed is saved. A second signal quits at once.
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    controller.abort();
    console.error("\ninterrupted — saving the completed trials (again to quit without saving)");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // Column widths from the plan, so a long task name does not push its row out of line.
  const wTask = Math.max(8, ...taskList.map((t) => t.name.length));
  const wMode = Math.max(...modeList.map((m) => m.length));
  const wModel = Math.max(...clients.map((c) => String(c.model ?? c.name).length));

  const thermalStart = thermalState();
  const { rows, summary, skipped, instanceSeed, partial, down, capped } = await runMatrix({
    sampleEnv: sampleEnvironment,
    // The same checks mid-run: an endpoint that stops answering is waited on, then given up on.
    checkClient,
    checkServer,
    breaker: args.endpointWaits?.length ? { waitsMs: args.endpointWaits.map((s) => Math.round(s * 1000)) } : {},
    only,
    cap,
    pricing: pricingFor(),
    tasks: taskList,
    modes: modeList,
    clients,
    count,
    parallel,
    instanceSeed: Number.isInteger(args.instanceSeed) ? args.instanceSeed : null,
    judge,
    signal: controller.signal,
    onEvent: (ev) => {
      if (ev.type === "start") { planned = ev.total; return; }
      if (quiet) return;
      if (ev.type === "endpoint") {
        console.log(ev.state === "checking" ? `wait  ${ev.key} stopped answering (${ev.note}); checking, then again after each wait` : ev.state === "up" ? `back  ${ev.key}: ${ev.note}` : `down  ${ev.key}: ${ev.note} — its remaining trials are skipped`);
        return;
      }
      if (ev.type !== "trial") return;
      const r = ev.result;
      // An error row is a trial with no answer, not a wrong one.
      const mark = r.error ? "ERR " : r.correct ? "PASS" : "FAIL";
      const tick = report ? `[${String(ev.completed).padStart(String(ev.total).length)}/${ev.total}] ` : "";
      console.log(
        `${tick}${mark}  ${r.task.padEnd(wTask)} ${r.mode.padEnd(wMode)} ${String(r.model).padEnd(wModel)} #${r.index}  ${String(r.latencyMs).padStart(6)}ms  ${r.reason}`,
      );
      if (r.error) console.log(`      error: ${[r.error, describeCutOff(r)].filter(Boolean).join(" — ")}`);
      else if (!r.correct) console.log(`      answer: ${preview(isStructuredMode(r.mode) ? r.structured ?? r.answerText : r.answerText)}`);
    },
  });

  if (timer) clearTimeout(timer);
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  // The thermal record with what only this side can count: how many samples carried a reading at
  // all, and the highest thermal state — so "no pressure" is never said of trials nobody read.
  summary.thermal = thermalSummary(rows);
  // The time box and the signal both abort; whichever came first names the ending. The cap aborts
  // nothing: it stops a run with no trial in flight, and what comes after that cuts nothing.
  if (capped) timeBoxHit = false;
  if (timeBoxHit || capped) interrupted = false;
  const completed = rows.filter((r) => !(r.error && r.reason === "cancelled")).length;
  // Interrupted before any trial finished: there is nothing to keep, and no empty run to explain.
  if (interrupted && !completed) {
    if (args.json) console.log(JSON.stringify({ status: "interrupted", completed: 0, planned }));
    else console.log("interrupted: no trial had completed — nothing saved");
    process.exit(130);
  }
  const notRun = skipped.filter((s) => s.why === "endpoint down").reduce((n, s) => n + s.trials, 0);
  const id = newRunId();
  const own = { maxCost: args.maxCost, timeoutSec: args.timeout };
  const fillHint = fillCommand(id, own);
  const lost = describeLost(rows, id, { saved: !args.noSave, ...own }); // the trials that gave no answer: an outage's, and the model's own timeouts
  const run = {
    id,
    createdAt: rows[0]?.startedAt ?? new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    // "partial": an endpoint stopped answering and the trials that needed it were not run.
    // "cancelled": stopped by hand (the web launcher's word; its holes are fillable like any).
    // "budget": its cost cap allowed no further trial.
    status: timeBoxHit ? "timeout" : capped ? "budget" : interrupted ? "cancelled" : partial ? "partial" : "done",
    source,
    // A fill is the parent's missing trials, not a second measurement of the ones it has.
    parent: parentRun ? { id: parentRun.id, kind: holes ? "fill" : "replay" } : null,
    config: {
      tasks: taskList.map((t) => t.name),
      modes: modeList,
      clients: clients.map((c) => c.name),
      // What was asked for, when that is more than what ran (a client that did not resolve).
      requestedClients,
      count,
      parallel,
      instanceSeed,
      ...(only ? { only } : {}),
      ...(trialsOf ? { trialsOf } : {}), // of a fill too, beside its shorter `only`: the plan it is part of
      modelParams,
      judge: judge?.name ?? null,
      suite: process.env.BENCH_SUITE ?? null,
      ...(process.env.BENCH_QUEUE_JOB ? { queueJob: process.env.BENCH_QUEUE_JOB } : {}), // the queue's attempt this run is of (queue.js)
      timeBoxMs,
      // What each client ran under, whoever set it: a timeout in the rows is read against this.
      limits,
      ...(args.timeout ? { timeoutSec: args.timeout } : {}), // the flag itself: its fill is given it too
      maxCost: args.maxCost ?? null,
      lineage: lineageOf(clients.map((c) => c.name)),
      endpoints: endpointsFor(clients.map((c) => c.name)),
    },
    versions: benchVersions(),
    env: thermalStart ? { thermal: { start: thermalStart, end: thermalState() } } : null,
    warnings: [
      ...unresolved.map((line) => `client not run — ${line}`),
      ...describeSkipped(skipped),
      ...(timeBoxHit ? [`time box of ${args.timeBox} min reached: ${completed} of ${planned} trials completed`] : []),
      ...(capped ? [describeCapped(cap, { completed, planned, fill: args.noSave ? null : fillHint })] : []),
      ...(interrupted ? [`interrupted: ${completed} of ${planned} trials completed${args.noSave ? "" : ` — run the rest with: ${fillHint}`}`] : []),
      ...down.map((d) => `${d.key} stopped answering and did not come back (${d.note}): ${notRun} trial${notRun === 1 ? "" : "s"} not run`),
      ...lost,
    ],
    progress: { completed: rows.length, total: planned }, // the trials it set out to run: a run cut short did fewer
    // Under a cap: what the rows cost, and how many of them gave no usage to price.
    ...(cap ? { spent: cap.spent() } : {}),
    summary,
    rows,
  };

  if (!args.noSave) saveRun(run);

  // Gates read the saved run (the regressions gate needs it in the index) and set the exit code.
  // A run stopped by hand is not judged: its verdict belongs to the run once filled (`cli gate`).
  if (gateSpec && !interrupted) {
    run.gates = await gateRun(run, { ...gateSpec, capabilitiesOf: capabilitiesOfAll, levelsOf: levelsOfAll });
    if (!args.noSave) saveRun(run);
    process.exitCode = run.gates.exitCode;
  }
  // A partial run was not judged in full: exit 2, unless a gate already said something worse.
  if (partial && !process.exitCode) process.exitCode = 2;
  if (interrupted) process.exitCode = 130;

  if (args.json) {
    console.log(JSON.stringify(run, null, 2));
    return run;
  }

  console.log("");
  if (report) report(summary);
  else {
    for (const mode of summary.modes) {
      const s = summary.byMode[mode];
      const toolArgs = s.toolArgsJudged ? `  args ok ${s.toolArgsOkPct.toFixed(0)}%` : "";
      // Rates are over the scored rows; an error row is counted beside them, never as a miss.
      const scored = s.scored ?? s.runs;
      const errors = s.errors ? `, ${s.errors} error row${s.errors === 1 ? "" : "s"}` : "";
      console.log(`[${mode}] ${s.correct}/${scored} correct (${s.correctPct.toFixed(1)}%)${errors}  schema ${schemaText(s, mode, 0)}  tools ${s.toolUsePct.toFixed(0)}%${toolArgs}  ${s.avgLatencyMs}ms avg · p95 ${s.latencyP95Ms}ms`);
    }
    const d = summary.delta.overall;
    if (d) {
      console.log(`\nharness delta: ${d.noHarnessPct.toFixed(1)}% -> ${d.harnessPct.toFixed(1)}% (${d.deltaPp >= 0 ? "+" : ""}${d.deltaPp.toFixed(1)}pp)  [${describeSignificance(d)}]`);
      const treated = describeTreated(summary.delta);
      if (treated) console.log(`  ${treated}`);
    }
  }
  // `saved: results/runs/<id>.json` is the line a queue reads the run id from (queue.js), so it
  // stays as it is; where the results directory really is goes after it when it is not ./results
  // (RESULTS_DIR, or a command started outside a bench home, whose runs go to the checkout's).
  const where = resolvePath(process.cwd(), "results") === resultsRoot() ? "" : `  (the results directory is ${resultsRoot()})`;
  if (!args.noSave) console.log(`\nsaved: results/runs/${run.id}.json${where}`);
  if (timeBoxHit) console.log(`\ntime box: ${args.timeBox} min reached — ${completed} of ${planned} trials completed${args.noSave ? "" : '; the run is saved as "timeout"'}`);
  // Before "interrupted" and "partial": a queue reads what is left of the cap from it.
  if (cap) console.log(`\n${describeCap(cap, { judge: judge?.name ?? null, cutShort: interrupted || partial, reached: capped ? `${completed} of ${planned} trials completed${args.noSave ? "" : `; the run is saved as "budget" — run the rest with: ${fillHint}`}` : null }).join("\n")}`);
  if (interrupted) console.log(`\ninterrupted: ${completed} of ${planned} trials completed${args.noSave ? "" : `; the run is saved as "cancelled" — run the rest with: ${fillHint}`}${gateSpec ? " (gates not evaluated)" : ""}`);
  if (partial) console.log(`\npartial: ${down.map((d) => d.key).join(", ")} stopped answering — ${notRun} trial(s) were not run${args.noSave ? "" : `; the run is saved as "${run.status}"`}`);
  for (const line of lost) console.log(`\n${line}`);
  if (parentRun) console.log(`\n${holes ? describeFill(parentRun, run, holes) : describeReplay(parentRun, run)}`);
  if (run.gates) console.log(`\n${describeRunGates(run.gates)}`);
  return run;
}

function preview(value, max = 200) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (!s) return "(empty)";
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// Only run the CLI when invoked directly, not when imported by aggregate.js or the web server.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) run();
