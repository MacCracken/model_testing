#!/usr/bin/env node
// cli.js — entry point. Select providers/tasks/modes and dispatch.
//
// Examples:
//   node src/cli.js list
//   node src/cli.js serve --port 4000
//   node src/cli.js bench --task health --mode harness --clients openai:gpt-4o-mini
//   node src/cli.js aggregate --tasks health,hello --modes noHarness,harness
//
// Every command names the flags it reads (`allow` on its parseArgs call) and how many positional
// arguments it takes; anything else on its command line is an error, not a token set aside.

import "./env.js";
import "./store.js";
import { spawn } from "node:child_process";

import { listTasks, getTask, capabilityMap, levelMap, seededMap } from "./tasks/registry.js";
import { failureOptsFrom, failureMetaOf } from "./failures.js";
import { PROVIDERS, hasCredentials, labelModel, describeProviders, unreadLocalEndpoints } from "./providers/index.js";
import { parseArgs } from "./args.js";
import { listRuns, loadRun, saveRun } from "./results.js";
import { summarize, trialKey, MODE_NAMES } from "./runner.js";
import { printSummary, summaryTable, comparisonText } from "./report.js";
import { rowsToCsv, cellsToCsv, traceEvents, traceJsonl } from "./export.js";
import { describeCommit } from "./version.js";
import { thermalSummary } from "./thermal.js";
import { envValue } from "./util.js";
import { writeFileSync } from "node:fs";

function die(message) {
  console.error(message);
  process.exit(1);
}

// A --mode that names no mode would filter every row away and print an empty table as if it were
// the answer. One name, or (`many`) a comma-separated list; undefined when the flag was not given.
function modeOrFail(value, { many = false } = {}) {
  if (value === undefined) return undefined;
  const names = String(value).split(",").map((s) => s.trim()).filter(Boolean);
  const bad = names.filter((m) => !MODE_NAMES.includes(m));
  if (!names.length || bad.length || (!many && names.length > 1)) die(`--mode takes ${many ? "one or more of" : "one of"} ${MODE_NAMES.join(", ")}${many ? " (comma-separated)" : ""}, got "${value}"`);
  return many ? [...new Set(names)] : names[0];
}

// A task by name — a registered one or a level a family mints on demand — or null for a name a
// saved run carries and the registry no longer resolves.
const taskOrNull = (name) => { try { return getTask(name); } catch { return null; } };

// What the registry knows of a run's tasks, for a summary made from saved rows: the capability
// tags, the difficulty levels, and which tasks mint their instance from the trial seed — rows
// saved before `seeded` was recorded are read per instance, as the index reads them.
function tagsFor(rows) {
  const names = [...new Set((rows ?? []).map((r) => r.task))];
  // …and which of a task's modes carry tools or cannot reach the truth, for the failure kinds of
  // rows saved before they were stamped.
  return { capabilitiesOf: capabilityMap(names), levelsOf: levelMap(names), seededOf: seededMap(names), failureOpts: failureOptsFrom(failureMetaOf(names.map(taskOrNull).filter(Boolean))) };
}

// --trial <n> of a run's rows (the parser has already refused anything but a whole number from 1).
function trialOrFail(run, n) {
  const row = run.rows[n - 1];
  if (!row) die(`run ${run.id} has ${run.rows.length} rows; --trial takes 1..${run.rows.length}`);
  return row;
}

// A saved run, or the run read together with its fills (--with-fills): each hole replaced by the
// scored row a fill has for it. `fills` is the same reading either way, so a plain `show` can say
// that fills exist.
async function loadForReading(id, { withFills = false } = {}) {
  const run = loadRun(id);
  if (!run) die(`unknown run: ${id}`);
  const { runWithFills } = await import("./store.js");
  const merged = runWithFills(id) ?? { ...run, filledFrom: [], filled: 0 };
  return { run, merged, shown: withFills && merged.filledFrom.length ? merged : run };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    // Is an endpoint ready for the bench? Six checks through the bench's own client, a verdict, exit 1 when not.
    case "probe": {
      const args = parseArgs(rest, { command: "probe", allow: ["effort", "json"], positionals: 1 });
      const spec = args._[0];
      if (!spec) { console.error("usage: node src/cli.js probe <provider:model> [--effort none|low|…] [--json]"); process.exit(1); }
      const { resolveClients, probeLocalModels, PROVIDERS, apiKeyFor, whyUnresolved } = await import("./providers/index.js");
      const { probeClient, describeProbe } = await import("./probe.js");
      // A bare local provider (`probe llamacpp`): list what the host serves and say how to probe one.
      if (!spec.includes(":") && PROVIDERS[spec]?.local) {
        const cfg = PROVIDERS[spec];
        const url = cfg.baseUrl.replace(/\/chat\/completions$/, "");
        const ids = await probeLocalModels({ provider: spec, timeoutMs: 4000 });
        if (args.json) { console.log(JSON.stringify({ provider: spec, url, keyEnv: cfg.keyEnv ?? null, keyed: !!apiKeyFor(spec), models: ids ?? [] }, null, 2)); process.exit(ids ? 0 : 1); }
        if (!ids) { console.log(`${spec}: nothing answers at ${url}${cfg.keyEnv ? (apiKeyFor(spec) ? ` (${cfg.keyEnv} set)` : ` (${cfg.keyEnv} not set — a keyed server answers 401)`) : ""}`); process.exit(1); }
        console.log(`${spec} serves ${ids.length} model${ids.length === 1 ? "" : "s"} at ${url}${cfg.keyEnv ? (apiKeyFor(spec) ? ` (${cfg.keyEnv} set)` : "") : ""}`);
        for (const id of ids) console.log(`  ${spec}:${id}`);
        console.log(`probe one with: node src/cli.js probe ${spec}:${ids[0]}`);
        process.exit(0);
      }
      const clients = resolveClients(spec);
      if (!clients.length) { console.error(`no client for "${spec}" — ${whyUnresolved(spec) ?? "unknown provider, or its key is not in .env"}`); process.exit(1); }
      const results = [];
      for (const c of clients) results.push(await probeClient(c, { listModels: (provider) => probeLocalModels({ provider, timeoutMs: 3000 }), effort: args.effort ?? "none" }));
      if (args.json) console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
      else for (const r of results) console.log(describeProbe(r) + (results.length > 1 ? "\n" : ""));
      process.exit(results.every((r) => r.ready) ? 0 : 1);
    }

    case "list": {
      parseArgs(rest, { command: "list", allow: [], positionals: 0 });
      const listed = listTasks();
      // Columns as wide as the longest name, category and mode list, so the descriptions line up.
      const wide = (xs) => Math.max(...xs.map((x) => x.length));
      const [wName, wCategory, wModes] = [wide(listed.map((t) => t.name)), wide(listed.map((t) => t.category)), wide(listed.map((t) => t.modes.join(",")))];
      console.log("Tasks:");
      for (const t of listed) {
        console.log(`  ${t.name.padEnd(wName)} ${t.category.padEnd(wCategory)} modes: ${t.modes.join(",").padEnd(wModes)} ${t.description}`);
      }
      // Every local provider — Ollama and each named endpoint — is probed on its own address, so
      // an endpoint's line says what that server lists, not what the Ollama daemon does.
      const described = await describeProviders();
      console.log("\nProviders:");
      for (const [name, cfg] of Object.entries(PROVIDERS)) {
        const d = described.find((x) => x.name === name);
        const models = d ? d.models.map((m) => m.id) : cfg.models;
        const status = cfg.harness
          ? `harness arm · ${cfg.baseUrl}${cfg.keyEnv ? (hasCredentials(name) ? ` · ${cfg.keyEnv} set` : ` · ${cfg.keyEnv} missing`) : ""}`
          : cfg.needsKey === false
            ? (d?.live ? `live, ${models.length} model(s)${cfg.endpoint ? ` · ${cfg.baseUrl.replace(/\/chat\/completions$/, "")}${d?.keyed ? ` · ${d.keyEnv} set` : ""}` : ""}` : `offline — ${cfg.endpoint ? `nothing answers at ${cfg.baseUrl.replace(/\/chat\/completions$/, "")}${cfg.keyEnv && !d?.keyed ? ` (${cfg.keyEnv} not set)` : ""}` : "showing the fallback list"}`)
            : (hasCredentials(name) ? "key set" : `${name.toUpperCase()}_API_KEY missing`);
        console.log(`  ${name.padEnd(10)} [${status}]`);
        // Beside each model: what it needs on this route (when the provider's docs say something a
        // run would trip on), and — for a keyed hosted route — when its own listing no longer
        // holds the id, which is the day to take it out of the registry.
        const wide = Math.max(30, ...models.map((m) => m.length));
        for (const m of models) {
          const entry = d?.models.find((x) => x.id === m);
          const marks = [entry?.listed === false ? "NOT on the route's list — retired or renamed; update PROVIDERS in src/providers/index.js" : "", entry?.note ?? ""].filter(Boolean).join(" · ");
          console.log(`    ${name}:${m.padEnd(wide)} ${labelModel(m)}${marks ? `  — ${marks}` : ""}`);
        }
      }
      // A part of LOCAL_ENDPOINTS that names no endpoint is left out of the list above; say which.
      for (const part of unreadLocalEndpoints(envValue("LOCAL_ENDPOINTS", ""))) console.log(`  LOCAL_ENDPOINTS: could not read ${JSON.stringify(part)} — write name=http://host:port/v1`);
      break;
    }

    // Review a saved run without the UI: `show` lists recent runs, `show <id>` prints one.
    case "show": {
      const args = parseArgs(rest, { command: "show", allow: ["rows", "trial", "table", "withFills"], positionals: 1 });
      const id = args._[0];
      if (!id) {
        for (const r of listRuns({ limit: 20 })) {
          console.log(`${r.id}  ${r.status.padEnd(11)} ${r.source.padEnd(9)} ${r.config.clients.join(",").padEnd(30)} ${r.config.tasks.join(",")} × ${r.config.modes.join(",")} × ${r.config.count}  (${r.rowCount} rows)${r.parent ? `  ${r.parent.kind === "fill" ? "fill" : "replay"} of ${r.parent.id}` : ""}${r.gates ? `  gates: ${r.gates.verdict}` : ""}`);
        }
        break;
      }
      // --with-fills: the run and its fills as one measurement (each hole replaced by the scored
      // row a fill has for it); without it the run's own rows, and a line saying fills exist.
      const { merged, shown: run } = await loadForReading(id, { withFills: !!args.withFills });
      // One trial as a timeline, or every row numbered so a trial can be picked.
      if (args.rows || args.trial !== undefined) {
        const { trialTimeline } = await import("./report.js");
        if (args.trial !== undefined) {
          console.log(trialTimeline(trialOrFail(run, args.trial)));
        } else {
          const [wTask, wMode, wClient] = ["task", "mode", "client"].map((k) => Math.max(...run.rows.map((r) => String(r[k]).length)));
          run.rows.forEach((r, i) => console.log(`${String(i + 1).padStart(4)}  ${r.error ? "err " : r.correct ? "pass" : "fail"}  ${String(r.task).padEnd(wTask)} ${String(r.mode).padEnd(wMode)} ${String(r.client).padEnd(wClient)} #${String(r.index).padEnd(3)} ${r.error ?? r.reason ?? ""}`));
        }
        break;
      }
      const lineage = run.parent ? ` · ${run.parent.kind === "fill" ? "fill" : "replay"} of ${run.parent.id}` : "";
      const rescored = run.rescored?.length ? ` · re-scored ${String(run.rescored.at(-1).at).slice(0, 10)}` : "";
      const gated = run.gates ? ` · gates ${run.gates.verdict}` : "";
      // The code the run was made with; "+dirty" when the checkout had uncommitted changes.
      const commit = describeCommit(run.versions) ? ` · ${describeCommit(run.versions)}` : "";
      console.log(`run ${run.id} · ${run.source} · ${run.status} · ${run.config.clients.join(", ")} · ${run.rows.length} rows${lineage}${rescored}${gated}${commit}`);
      for (const line of (await import("./report.js")).runLimitLines(run)) console.log(line);
      if (merged.filledFrom.length) {
        console.log(args.withFills
          ? `read with its fill${merged.filledFrom.length === 1 ? "" : "s"} ${merged.filledFrom.join(", ")}: ${merged.filled} trial(s) scored by ${merged.filledFrom.length === 1 ? "it" : "them"} (the run file itself is unchanged)`
          : `filled by ${merged.filledFrom.join(", ")}: ${merged.filled} trial(s) now scored — read them together with --with-fills`);
      }
      for (const w of run.warnings ?? []) console.log(`warning: ${w}`);
      console.log("");
      // Summaries are recomputed from the rows, so a run saved before a scorer's *reporting* changed
      // still prints with today's aggregation; the verdicts themselves are whatever was recorded.
      // The thermal record is pooled here, with the count of samples that carried a reading: only
      // then can the report tell "no pressure" from "nobody could say".
      const summary = { ...summarize(run.rows, tagsFor(run.rows)), thermal: thermalSummary(run.rows) };
      // Where the models were served from (the Ollama daemon and every named endpoint of the run),
      // so latencies and the thermal record are read against the right machine.
      if (run.config?.endpoints) console.log(`served from: ${Object.entries(run.config.endpoints).map(([name, e]) => `${name} → ${e.url}${e.remote ? " (another machine; the thermal record below is this one's)" : ""}`).join(" · ")}`);
      // A gauge run: the reading per family first, read again from the walks the run kept.
      if (run.gauge) {
        const { describeGauge, rereadGauge } = await import("./gauge.js");
        console.log(`${describeGauge(rereadGauge(run.gauge, run.rows))}\n`);
      }
      printSummary(summary);
      if (args.table) console.log(`\n${summaryTable(summary)}`);
      break;
    }

    // The SQLite index over results/runs: rebuild it, ask it questions, or compact old files.
    case "index": {
      const args = parseArgs(rest, { command: "index", allow: ["full"], positionals: 0 });
      const { indexRuns } = await import("./store.js");
      const r = indexRuns({ full: !!args.full });
      console.log(`indexed ${r.indexed}, unchanged ${r.skipped}, removed ${r.removed} → ${r.path}`);
      break;
    }

    case "query": {
      const args = parseArgs(rest, { command: "query", allow: ["sql", "q", "task", "client", "mode", "since", "limit"], positionals: 1 });
      args.mode = modeOrFail(args.mode);
      const { indexRuns, queryRuns, trend, cellHistory, worstCells, rawQuery, depthSweep } = await import("./store.js");
      indexRuns();
      const what = args._[0];
      const table = (rows) => { if (!rows.length) { console.log("(no rows)"); return; } console.table(rows); };
      if (args.sql) { table(rawQuery(args.sql)); break; }
      if (what === "runs") {
        for (const r of queryRuns({ q: args.q, task: args.task, client: args.client, mode: args.mode, since: args.since, limit: args.limit })) {
          console.log(`${r.id}  ${String(r.status).padEnd(11)} ${String(r.source).padEnd(9)} ${r.config.clients.join(",").padEnd(30)} ${r.config.tasks.join(",")} × ${r.config.modes.join(",")} × ${r.config.count}  (${r.rowCount} rows)${r.compacted ? "  compacted" : ""}${r.gates ? `  gates: ${r.gates.verdict}` : ""}`);
        }
      } else if (what === "trend") {
        if (!args.task || !args.client) { console.error("usage: query trend --task <name> --client <provider:model> [--mode harness]"); process.exit(1); }
        table(trend({ task: args.task, client: args.client, mode: args.mode ?? "harness" }));
      } else if (what === "cell") {
        if (!args.task || !args.client) { console.error("usage: query cell --task <name> --client <provider:model> [--mode harness]"); process.exit(1); }
        const c = cellHistory({ task: args.task, client: args.client, mode: args.mode ?? "harness" });
        // `trials` are the scored ones; a trial still without a scored row is counted beside the rate.
        console.log(`${c.task} · ${c.client} · ${c.mode}: ${c.correct}/${c.trials} correct across ${c.runs} run(s)${c.correctPct === null ? "" : ` (${c.correctPct.toFixed(1)}%)`}${c.errors ? `, +${c.errors} trial(s) with no scored row (not counted)` : ""}${c.first ? `, ${c.first.slice(0, 10)} → ${c.last.slice(0, 10)}` : ""}`);
        table(c.history);
      } else if (what === "worst") {
        table(worstCells({ mode: args.mode ?? "harness", limit: args.limit ?? 10 }));
      } else if (what === "depth") {
        // The needle depth sweep pooled over the index: one planted line, success by its depth.
        table(depthSweep({ client: args.client ?? null, mode: args.mode ?? null }).map((r) => ({ ...r, depth: `${Math.round(r.depth * 100)}%`, correct_pct: Math.round(r.correct_pct) })));
      } else {
        console.error("usage: node src/cli.js query runs|trend|cell|worst|depth [--task] [--client] [--mode] [--q] [--since] [--limit] | --sql \"select …\"");
        process.exit(1);
      }
      break;
    }

    // A model's capability scorecard pooled over every saved run in the index.
    case "scorecard": {
      const args = parseArgs(rest, { command: "scorecard", allow: ["family", "mode", "since", "json", "svg"], positionals: 1 });
      args.mode = modeOrFail(args.mode);
      const client = args._[0];
      if (!client && !args.family) { console.error("usage: node src/cli.js scorecard <client> [--since YYYY-MM-DD] [--json] [--svg <file>]\n       node src/cli.js scorecard --family <family> [--mode harness] [--since D] [--json]"); process.exit(1); }
      const { indexRuns, rawQuery, measurementRows } = await import("./store.js");
      const { capabilityStats } = await import("./runner.js");
      const { listTasks } = await import("./tasks/registry.js");
      indexRuns();
      const q = (s) => s.replace(/'/g, "''");
      // --family: a lineage family's checkpoints side by side, per capability, with a trend across them.
      if (args.family) {
        const { familyMembers } = await import("./lineage.js");
        const { familyScorecard } = await import("./trends.js");
        const { sparklineText } = await import("./charts.js");
        const members = familyMembers(args.family);
        if (!members.length) { console.log(`no lineage entries in family ${args.family} (see models/lineage.json)`); break; }
        const mode = args.mode ?? "harness";
        const rowsByClient = {};
        // Rows by measurement: a run and its fills are one run in "n trials in k run(s)".
        for (const m of members) rowsByClient[m.id] = measurementRows({ client: m.id, baseOnly: true, since: args.since ?? null });
        const card = familyScorecard(rowsByClient, capabilityMap([...new Set(Object.values(rowsByClient).flat().map((r) => r.task))]), members, { mode });
        if (args.json) { console.log(JSON.stringify({ family: args.family, ...card }, null, 2)); break; }
        console.log(`family ${args.family} · ${mode} — ${card.members.length} checkpoint(s), ${card.trials} scored trials${args.since ? ` since ${args.since}` : ""}\n`);
        const col = (m) => `${m.checkpoint ?? m.id.split(":").pop()}${m.step !== null ? ` @${m.step}` : ""}`;
        console.log(`${"capability".padEnd(22)} ${card.members.map((m) => col(m).slice(0, 15).padEnd(16)).join("")} trend`);
        for (const cap of card.capabilities) {
          const cells = card.members.map((m) => { const r = m.byCapability[cap]; return (r ? `${r.correct}/${r.runs} ${r.correctPct.toFixed(0)}%` : "—").padEnd(16); });
          console.log(`${cap.padEnd(22)} ${cells.join("")} ${sparklineText(card.members.map((m) => m.byCapability[cap]?.correctPct ?? null))}`);
        }
        console.log(`${"trials".padEnd(22)} ${card.members.map((m) => `${m.trials} in ${m.runs} run(s)`.padEnd(16)).join("")}`);
        console.log("\nper checkpoint in registry order (step, then date), pooled over every saved run; the trend reads left to right across the checkpoints (· = no trials)");
        break;
      }
      const rows = rawQuery(`select t.task, t.mode, t.client, t.idx as trialIndex, t.trial_index as "index", t.correct, r.created_at as createdAt from trials t join runs r on r.id = t.run_id where t.client = '${q(client)}' and t.error is null${args.since ? ` and r.created_at >= '${q(args.since)}'` : ""}`)
        .map((r) => ({ ...r, correct: !!r.correct }));
      if (!rows.length) { console.log(`no trials for ${client}${args.since ? ` since ${args.since}` : ""}`); break; }
      const card = capabilityStats(rows, capabilityMap([...new Set(rows.map((r) => r.task))]));
      // --svg: the radar as a file — harness filled, no harness dashed, one axis per capability.
      if (args.svg) {
        const { radarSvg } = await import("./charts.js");
        const { writeFileSync } = await import("node:fs");
        const axes = Object.keys(card).sort();
        writeFileSync(args.svg, radarSvg(axes, [
          { name: `${client} · no harness`, values: axes.map((a) => card[a].byMode.noHarness?.correctPct ?? null), color: "#888", dashed: true },
          { name: `${client} · harness`, values: axes.map((a) => card[a].byMode.harness?.correctPct ?? null), color: "#6d5bd0", fill: true },
        ], { size: 360, title: `${client} — capability radar over ${rows.length} scored trials` }));
        console.log(`wrote ${args.svg}: ${axes.length} axes over ${rows.length} trials (filled = harness, dashed = no harness)`);
      }
      if (args.json) { console.log(JSON.stringify({ client, trials: rows.length, since: args.since ?? null, capabilities: card }, null, 2)); break; }
      console.log(`${client} — ${rows.length} scored trials${args.since ? ` since ${args.since}` : ""}, ${Object.keys(card).length} capabilities\n`);
      const cell = (m) => (m ? `${String(m.correct).padStart(3)}/${String(m.runs).padEnd(4)} ${m.correctPct.toFixed(0).padStart(3)}%  [${(m.wilson.low * 100).toFixed(0)}–${(m.wilson.high * 100).toFixed(0)}]`.padEnd(24) : "—".padEnd(24));
      console.log(`${"capability".padEnd(22)} ${"harness".padEnd(24)} ${"raw (no harness)".padEnd(24)} ${"delta".padEnd(14)} tasks`);
      for (const [cap, st] of Object.entries(card).sort((a, b) => (b[1].byMode.harness?.correctPct ?? -1) - (a[1].byMode.harness?.correctPct ?? -1))) {
        console.log(`${cap.padEnd(22)} ${cell(st.byMode.harness)} ${cell(st.byMode.noHarness)} ${(st.delta ? `${st.delta.deltaPp >= 0 ? "+" : ""}${st.delta.deltaPp.toFixed(0)}pp ${st.delta.significant ? "*" : ""}${st.unmatched.noHarness || st.unmatched.harness ? "†" : ""}` : "—").padEnd(14)} ${st.tasks.join(",")}`);
      }
      // Pooled over every saved run, most capabilities hold a task run in one mode only (the levels a
      // gauge walked, a run of the harness alone): the rates count it and the gap cannot.
      const left = Object.values(card).filter((st) => st.delta && (st.unmatched.noHarness || st.unmatched.harness));
      if (left.length) console.log("\n† the delta is over the tasks scored in both modes; the rates beside it hold others as well");
      console.log(`${left.length ? "" : "\n"}bands are 95% Wilson intervals; * = Fisher p < 0.05 for the harness delta`);
      break;
    }

    // Difficulty curve of one family pooled over the index: success per level per client, and the
    // breaking point (first level whose Wilson band tops out under 50 %).
    case "curve": {
      const args = parseArgs(rest, { command: "curve", allow: ["mode", "client", "since"], positionals: 1 });
      args.mode = modeOrFail(args.mode);
      const family = args._[0];
      const { listTasks } = await import("./tasks/registry.js");
      const families = [...new Set(listTasks().map((t) => t.family).filter(Boolean))];
      if (!family || !families.includes(family)) { console.error(`usage: node src/cli.js curve <${families.join("|")}> [--mode harness] [--client <c>] [--since D]`); process.exit(1); }
      const { indexRuns, rawQuery } = await import("./store.js");
      const { curves } = await import("./runner.js");
      indexRuns();
      // Every level of the family the index holds: the registered ones and any a run minted (wordmath9).
      const indexed = rawQuery("select distinct task from trials").map((r) => r.task);
      const levelsOf = Object.fromEntries(Object.entries(levelMap(indexed)).filter(([, v]) => v.family === family));
      const q = (s) => s.replace(/'/g, "''");
      const rows = rawQuery(`select t.task, t.mode, t.client, t.correct from trials t join runs r on r.id = t.run_id where t.task in (${Object.keys(levelsOf).map((n) => `'${q(n)}'`).join(",")}) and t.error is null${args.client ? ` and t.client = '${q(args.client)}'` : ""}${args.since ? ` and r.created_at >= '${q(args.since)}'` : ""}`).map((r) => ({ ...r, correct: !!r.correct }));
      if (!rows.length) { console.log(`no trials for ${family}`); break; }
      const c = curves(rows, levelsOf)[family];
      const modes = args.mode ? [args.mode] : ["harness", "noHarness"];
      // The client column as wide as the longest name: a variant's name is longer than any fixed pad.
      const wClient = Math.max(6, ...Object.keys(c.byClient).map((n) => n.length));
      for (const mode of modes) {
        console.log(`\n${family} · ${mode} — correct/trials per level (95% Wilson band); break = first level whose band tops out under 50%`);
        console.log(`${"client".padEnd(wClient)} ${c.levels.map((l) => String(l).padEnd(20)).join("")} break`);
        for (const [client, byMode] of Object.entries(c.byClient)) {
          const m = byMode[mode];
          if (!m) continue;
          const cells = c.levels.map((l) => { const p = m.points.find((x) => x.level === l); return p ? `${p.correct}/${p.runs} ${p.correctPct.toFixed(0)}% [${(p.wilson.low * 100).toFixed(0)}–${(p.wilson.high * 100).toFixed(0)}]`.padEnd(20) : "—".padEnd(20); });
          console.log(`${client.padEnd(wClient)} ${cells.join("")} ${m.breakingPoint ?? "none"}`);
        }
      }
      break;
    }

    // A client's capabilities over time, from the index.
    // Variance across settings: agreement and flakiness per instance under each value of a model
    // parameter (temperature by default), pooled over the index; --over-time gives one point per run.
    case "variance": {
      const args = parseArgs(rest, { command: "variance", allow: ["client", "by", "task", "mode", "since", "overTime", "json"], positionals: 0 });
      if (!args.client) { console.error("usage: node src/cli.js variance --client <c> [--by temperature|seed|effort] [--task t] [--mode m] [--since D] [--over-time] [--json]"); process.exit(1); }
      args.mode = modeOrFail(args.mode);
      const { indexRuns, measurementRows, runWithFills } = await import("./store.js");
      const { varianceBySetting, stabilityOverTime, instanceRows } = await import("./trends.js");
      const { sparklineText } = await import("./charts.js");
      indexRuns();
      const by = args.by ?? "temperature";
      const only = args.task ? args.task.split(",").map((x) => x.trim()).filter(Boolean) : null;
      // Rows by measurement, so a fill is not a point of its own over time.
      const measured = measurementRows({ client: args.client, baseOnly: true, since: args.since ?? null })
        .filter((r) => (!only || only.includes(r.task)) && (!args.mode || r.mode === args.mode));
      const seededOf = seededMap([...new Set(measured.map((r) => r.task))]);
      // The instance a trial ran is its trial seed's — except an inventory minted from a seed of
      // its own (restock, before its scenario took the trial's): different problems, never repeats
      // of one. The scenario's seed is on the row's context and the index carries it (`ctxSeed`,
      // null where the context kept none); only rows from an index that does not (undefined) are
      // looked up in the run files — the trials that would otherwise count as repeats.
      const shared = new Map();
      for (const r of measured) {
        if (!seededOf[r.task] || r.seed === null || r.seed === undefined || r.ctxSeed !== undefined) continue;
        const key = `${r.task}|${r.mode}|${r.seed}`;
        (shared.get(key) ?? shared.set(key, []).get(key)).push(r);
      }
      const minted = new Map();
      for (const id of new Set([...shared.values()].filter((g) => g.length > 1).flat().map((r) => r.runId))) {
        for (const row of runWithFills(id)?.rows ?? []) if (row.ctx?.seed !== undefined && row.ctx?.seed !== null) minted.set(`${id}|${trialKey(row)}`, row.ctx.seed);
      }
      // A seeded task's row that kept no trial seed can only have been its own instance too
      // (`instanceRows`, the mapping /api/variance uses).
      const rows = instanceRows(measured.map((r) => ({ ...r, ctxSeed: r.ctxSeed ?? minted.get(`${r.runId}|${trialKey(r)}`) ?? null })), seededOf);
      if (!rows.length) { console.log(`no trials for ${args.client}`); break; }
      if (args.overTime) {
        const series = stabilityOverTime(rows, { by });
        if (args.json) { console.log(JSON.stringify(series, null, 2)); break; }
        console.log(`${args.client} — stability per run, oldest first (repeated instances: the same problem run more than once within the run)\n`);
        console.log(`${"run".padEnd(24)} ${"date".padEnd(11)} ${by.padEnd(12)} ${"trials".padEnd(7)} ${"correct".padEnd(8)} ${"repeated".padEnd(9)} ${"flaky".padEnd(6)} agreement`);
        for (const p of series) console.log(`${p.runId.padEnd(24)} ${String(p.createdAt).slice(0, 10).padEnd(11)} ${p.setting.padEnd(12)} ${String(p.trials).padEnd(7)} ${`${p.correct}`.padEnd(8)} ${String(p.repeatedInstances).padEnd(9)} ${String(p.flakyInstances).padEnd(6)} ${p.agreementPct === null ? "—" : `${p.agreementPct.toFixed(0)}%`}`);
        const agree = series.map((p) => p.agreementPct);
        console.log(`\nagreement ${sparklineText(agree)} · flaky instances ${series.map((p) => (p.repeatedInstances ? Math.round((100 * p.flakyInstances) / p.repeatedInstances) : null)).map((v) => (v === null ? "·" : v === 0 ? "▁" : v < 25 ? "▃" : v < 50 ? "▅" : "█")).join("")} (one bar per run)`);
        break;
      }
      const table = varianceBySetting(rows, { by });
      if (args.json) { console.log(JSON.stringify(table, null, 2)); break; }
      console.log(`${args.client} — variance across ${by} settings, per instance (a generated task's repeats come from replays and runs on the same instance seed)\n`);
      for (const v of Object.values(table)) {
        console.log(`${by}=${v.value} · ${v.runs} run(s) · ${v.correct}/${v.trials} correct (${((100 * v.correct) / v.trials).toFixed(0)}%) · ${v.repeatedInstances} repeated instance(s), ${v.flakyInstances} flaky · agreement ${v.agreementPct === null ? "— (no repeated instance with a canonical answer)" : `${v.agreementPct.toFixed(0)}% over ${v.canonCells} cell(s)`}`);
        const wTask = Math.max(12, ...v.cells.map((c) => c.task.length));
        console.log(`  ${"task".padEnd(wTask)} ${"mode".padEnd(11)} ${"trials".padEnd(7)} ${"correct".padEnd(8)} ${"repeated".padEnd(9)} ${"flaky".padEnd(6)} ${"agreement".padEnd(10)} distinct/instance`);
        for (const c of v.cells) console.log(`  ${c.task.padEnd(wTask)} ${c.mode.padEnd(11)} ${String(c.trials).padEnd(7)} ${`${c.correct}`.padEnd(8)} ${String(c.repeatedInstances).padEnd(9)} ${String(c.flakyInstances).padEnd(6)} ${(c.agreementPct === null ? "—" : `${c.agreementPct.toFixed(0)}%`).padEnd(10)} ${c.distinctAnswers ?? "—"}`);
        console.log("");
      }
      const vals = Object.values(table).filter((v) => v.agreementPct !== null);
      if (vals.length >= 2) console.log(`agreement by ${by}: ${vals.map((v) => `${v.value} ${v.agreementPct.toFixed(0)}%`).join(" · ")}; flaky instances: ${Object.values(table).map((v) => `${v.value} ${v.flakyInstances}/${v.repeatedInstances}`).join(" · ")}`);
      break;
    }

    case "trend": {
      const args = parseArgs(rest, { command: "trend", allow: ["client", "capability", "mode", "since"], positionals: 0 });
      if (!args.client) { console.error("usage: node src/cli.js trend --client <c> [--capability <cap>] [--mode harness] [--since D]"); process.exit(1); }
      args.mode = modeOrFail(args.mode);
      const { indexRuns, measurementRows } = await import("./store.js");
      const { seriesFor } = await import("./trends.js");
      indexRuns();
      // Rows by measurement: a fill belongs to the run it fills, not to a later point of the series.
      const rows = measurementRows({ client: args.client, since: args.since ?? null });
      if (!rows.length) { console.log(`no trials for ${args.client}`); break; }
      const caps = capabilityMap([...new Set(rows.map((r) => r.task))]);
      const series = seriesFor(rows, caps, { capability: args.capability ?? null, mode: args.mode ?? "harness" });
      const names = [...new Set(series.flatMap((s) => Object.keys(s.byCapability)))].sort();
      console.log(`${args.client} · ${args.mode ?? "harness"} — correct/trials per run\n`);
      // A column per capability, wide enough for its whole name and for a cell ("12/12 100%").
      const wCol = (n) => Math.max(n.length, 10) + 2;
      console.log(`${"run".padEnd(24)} ${"date".padEnd(11)} ${names.map((n) => n.padEnd(wCol(n))).join("")}`);
      for (const s of series) console.log(`${s.runId.padEnd(24)} ${String(s.createdAt).slice(0, 10).padEnd(11)} ${names.map((n) => { const m = s.byCapability[n]?.[args.mode ?? "harness"]; return (m ? `${m.correct}/${m.runs} ${m.correctPct.toFixed(0)}%` : "").padEnd(wCol(n)); }).join("")}`);
      // The same series as sparklines: one bar per run, oldest first.
      const { sparklineText } = await import("./charts.js");
      console.log("");
      for (const n of names) {
        const vals = series.map((s) => s.byCapability[n]?.[args.mode ?? "harness"]?.correctPct ?? null);
        const seen = vals.filter((v) => v !== null);
        console.log(`${n.padEnd(Math.max(22, ...names.map((x) => x.length)))} ${sparklineText(vals)}  ${seen.length ? `${seen[0].toFixed(0)}% → ${seen[seen.length - 1].toFixed(0)}% over ${seen.length} run(s)` : ""}`);
      }
      console.log("\nsparkline: one bar per run, oldest first (· = the run did not carry the capability)");
      break;
    }

    // Regressions: each client's latest run against its earlier runs, and each checkpoint against its
    // lineage parent — flagged when the later band lies entirely under the earlier one.
    case "regressions": {
      const args = parseArgs(rest, { command: "regressions", allow: ["since", "client", "minTrials", "json", "format", "out", "webhook", "fail"], positionals: 0 });
      const { indexRuns, measurementRows } = await import("./store.js");
      const { regressionsReport } = await import("./trends.js");
      const { formatRegressions, writeReport, postReport } = await import("./notify.js");
      const { loadLineage } = await import("./lineage.js");
      indexRuns();
      // Rows by measurement: a fill is never the "latest run" a client's earlier runs are held against.
      const all = measurementRows({ baseOnly: true, since: args.since ?? null });
      const caps = capabilityMap([...new Set(all.map((r) => r.task))]);
      const report = regressionsReport(all, caps, loadLineage().entries, { client: args.client ?? null, since: args.since ?? null, minTrials: args.minTrials ?? 4 });
      process.stdout.write(formatRegressions(report, args.json ? "json" : args.format ?? "text"));
      // Delivered elsewhere: a file a CI step reads (JSON, or Markdown for a step summary), a webhook.
      if (args.out) { writeReport(args.out, report, { format: args.format ?? (/\.md$/i.test(args.out) ? "md" : "json") }); console.error(`wrote ${args.out}`); }
      if (args.webhook) {
        const r = await postReport(args.webhook, report);
        console.error(r.ok ? `posted to ${args.webhook} (HTTP ${r.status})` : `webhook ${args.webhook} failed: ${r.error ?? `HTTP ${r.status}`}`);
        if (!r.ok) process.exitCode = 2;
      }
      if (args.fail && report.count) process.exitCode = 1;
      break;
    }

    // Cost in currency: a saved run's correctness × cost × latency view (rows priced on the run's
    // day; --reprice, for the view only, prices unpriced rows from today's table and puts right a
    // row whose rounds say more than its cost read: cached input, a long prompt's own rate).
    case "cost": {
      const args = parseArgs(rest, { command: "cost", allow: ["reprice", "json"], positionals: 1 });
      const id = args._[0];
      if (!id) { console.error("usage: node src/cli.js cost <run-id> [--reprice] [--json]"); process.exit(1); }
      const { loadRun } = await import("./results.js");
      const { summarize } = await import("./runner.js");
      const { pricingFor, repricedCost, loadPrices, fmtUsd, describeUnderstated } = await import("./prices.js");
      const run = loadRun(id);
      if (!run) { console.error(`unknown run ${id}`); process.exit(1); }
      let rows = run.rows ?? [];
      let repriced = 0, rebuilt = 0, tiered = 0;
      if (args.reprice) {
        const price = pricingFor();
        rows = rows.map((r) => {
          // A tool-loop row saved with the summed usage lost its cached-input detail; its rounds
          // kept it, so the row is priced again at the cached rate. A view: the file is not written.
          const fixed = repricedCost(r);
          if (fixed) { if (fixed.rebuilt) rebuilt++; if (fixed.tiered) tiered++; return { ...r, usage: fixed.usage, cost: fixed.cost }; }
          if (r.cost || r.error) return r;
          const c = price({ name: r.client, model: r.model }, r.usage, { model: r.model, row: r });
          if (c) repriced++;
          return c ? { ...r, cost: c } : r;
        });
      }
      const view = summarize(rows).cost;
      if (args.json) { console.log(JSON.stringify({ run: id, repriced, rebuilt, tiered, table: loadPrices().file, cost: view }, null, 2)); break; }
      const notes = [repriced ? `${repriced} rows priced now from ${loadPrices().file}` : "", rebuilt ? `${rebuilt} tool-loop rows priced again with the cached input their rounds recorded` : "", tiered ? `${tiered} rows priced again at the long-prompt rate the table did not hold on their day` : ""].filter(Boolean);
      console.log(`${id} — correctness × cost × latency${notes.length ? ` (${notes.join("; ")})` : ""}\n`);
      const wModel = Math.max(34, ...view.map((c) => c.client.length));
      console.log(`${"model".padEnd(wModel)} ${"mode".padEnd(11)} ${"correct".padEnd(14)} ${"total".padEnd(10)} ${"per trial".padEnd(11)} ${"per correct".padEnd(12)} ${"p50".padEnd(9)} tokens`);
      const showReasoning = view.some((c) => c.reasoningCharsMean > 0);
      for (const c of view) console.log(`${c.client.padEnd(wModel)} ${c.mode.padEnd(11)} ${`${c.correct}/${c.runs} ${c.correctPct.toFixed(0)}%`.padEnd(14)} ${(c.priced ? fmtUsd(c.costUsd) : "no price").padEnd(10)} ${(c.priced ? fmtUsd(c.costPerTrialUsd) : "—").padEnd(11)} ${(c.priced ? fmtUsd(c.costPerCorrectUsd) : "—").padEnd(12)} ${`${c.latencyP50Ms}ms`.padEnd(9)} ${c.totalTokens}${c.unpriced ? `  (${c.unpriced} unpriced)` : ""}${describeUnderstated(c.understated)}${showReasoning && c.reasoningCharsMean !== null ? `  reasoning ${c.reasoningCharsMean} chars` : ""}`);
      const total = view.reduce((a, c) => a + (c.costUsd ?? 0), 0);
      console.log(`\ntotal ${fmtUsd(total)} over ${view.reduce((a, c) => a + c.priced, 0)} priced trial(s); prices: ${loadPrices().file} (check them against the provider's list — the bench cannot)`);
      break;
    }

    // Public anchor sets: fetch them, list them, or put a client's anchor rates next to its own tasks.
    case "anchors": {
      const args = parseArgs(rest, { command: "anchors", allow: ["full", "since"], positionals: 2 });
      const sub = args._[0];
      const { SOURCES, fetchAnchor, describeAnchor, CAVEAT } = await import("./anchors.js");
      if (sub === "fetch") {
        const names = !args._[1] || args._[1] === "all" ? Object.keys(SOURCES) : args._[1].split(",");
        for (const n of names) { await fetchAnchor(n, { force: !!args.full }); console.log(describeAnchor(n)); }
        console.log(`\n${CAVEAT}`);
        break;
      }
      if (!sub || sub === "list") {
        for (const n of Object.keys(SOURCES)) console.log(describeAnchor(n));
        console.log(`\n${CAVEAT}\nusage: node src/cli.js anchors fetch [all|<name,…>] | anchors list | anchors <client> [--since D]`);
        break;
      }
      const client = sub;
      const { indexRuns, rawQuery } = await import("./store.js");
      const { listTasks } = await import("./tasks/registry.js");
      const { wilsonInterval } = await import("./runner.js");
      indexRuns();
      const q = (s) => s.replace(/'/g, "''");
      const rows = rawQuery(`select t.task, t.mode, t.correct from trials t join runs r on r.id = t.run_id where t.client = '${q(client)}' and t.error is null and t.base_client is null${args.since ? ` and r.created_at >= '${q(args.since)}'` : ""}`).map((r) => ({ ...r, correct: !!r.correct }));
      const tasks = listTasks();
      const own = (cap) => tasks.filter((t) => !t.source && (t.capabilities ?? []).includes(cap)).map((t) => t.name);
      const cell = (rs) => { if (!rs.length) return "—".padEnd(22); const c = rs.filter((r) => r.correct).length; const w = wilsonInterval(c, rs.length); return `${c}/${rs.length} ${((100 * c) / rs.length).toFixed(0)}% [${(w.low * 100).toFixed(0)}–${(w.high * 100).toFixed(0)}]`.padEnd(22); };
      console.log(`${client} — public anchors next to the bench's own tasks for the same capability, pooled over the index${args.since ? ` since ${args.since}` : ""}\n`);
      console.log(`${"anchor".padEnd(14)} ${"mode".padEnd(11)} ${"anchor".padEnd(22)} ${"own tasks".padEnd(22)} capability · own tasks`);
      let any = false;
      for (const [name, src] of Object.entries(SOURCES)) {
        const mine = rows.filter((r) => r.task === name);
        if (!mine.length) continue;
        any = true;
        const ownTasks = own(src.capability);
        for (const mode of [...new Set(mine.map((r) => r.mode))].sort()) {
          const ownRows = rows.filter((r) => r.mode === mode && ownTasks.includes(r.task));
          console.log(`${name.padEnd(14)} ${mode.padEnd(11)} ${cell(mine.filter((r) => r.mode === mode))} ${cell(ownRows)} ${src.capability} · ${ownTasks.join(",") || "(none)"}`);
        }
      }
      if (!any) console.log(`no anchor trials for ${client} — run e.g. node src/bench.js --task gsm8k,ifeval,bfclsimple --modes noHarness,harness --clients ${client} --count 50`);
      console.log(`\n${CAVEAT}`);
      break;
    }

    // The model registry (models/lineage.json) with what the index holds for each entry.
    case "models": {
      const args = parseArgs(rest, { command: "models", allow: ["graph"], positionals: 0 });
      const { loadLineage } = await import("./lineage.js");
      const { indexRuns, rawQuery, measurementRows } = await import("./store.js");
      indexRuns();
      const { file, entries } = loadLineage();
      const counts = Object.fromEntries(rawQuery("select client, count(*) as n, count(distinct run_id) as runs, max(started_at) as last from trials group by client").map((r) => [r.client, r]));
      console.log(`${file} — ${Object.keys(entries).length} entries\n`);
      console.log(`${"client".padEnd(28)} ${"family".padEnd(12)} ${"checkpoint".padEnd(12)} ${"step".padEnd(7)} ${"parent".padEnd(26)} runs   trials  last`);
      for (const e of Object.values(entries)) {
        const c = counts[e.id];
        console.log(`${e.id.padEnd(28)} ${String(e.family ?? "").padEnd(12)} ${String(e.checkpoint ?? "").padEnd(12)} ${String(e.step ?? "").padEnd(7)} ${String(e.parent ?? "").padEnd(26)} ${String(c?.runs ?? 0).padStart(4)}   ${String(c?.n ?? 0).padStart(6)}  ${c?.last ? c.last.slice(0, 10) : "—"}`);
      }
      const unlisted = Object.keys(counts).filter((c) => !entries[c] && !/@/.test(c));
      if (unlisted.length) console.log(`\nclients with runs but no lineage entry: ${unlisted.join(", ")}`);
      // --graph: the registry as a tree per family, each checkpoint with its pooled harness rate.
      if (args.graph && Object.keys(entries).length) {
        const { lineageStats } = await import("./trends.js");
        const { lineageLayout, lineageText } = await import("./charts.js");
        const rows = measurementRows({ clients: Object.keys(entries), baseOnly: true });
        console.log(`\n${lineageText(lineageLayout(entries, { stats: lineageStats(rows, capabilityMap([...new Set(rows.map((r) => r.task))]), entries) }))}`);
      }
      break;
    }

    // Named presets for a fresh checkpoint: node src/cli.js suite smoke --clients vllm:my-ckpt
    case "suite": {
      const { SUITES, suiteArgs } = await import("./suites.js");
      const name = rest[0];
      // The one preset that is no fixed list: it reads the model's gauges and plans from them.
      if (name === "focus") { process.exitCode = await (await import("./focus.js")).focusCommand(rest.slice(1)); break; }
      const usage = () => {
        console.error(`usage: node src/cli.js suite <${Object.keys(SUITES).join("|")}> --clients <c1,c2> [--instance-seed N] [--timeout <seconds>] [--max-cost <amount>] [--judge …]\n       node src/cli.js suite focus --clients <client> [--against <client>] [--mode harness] [--trials 16] [--budget <minutes>] [--dry-run]`);
        for (const [k, s] of Object.entries(SUITES)) console.error(`  ${k.padEnd(9)} ${s.description}`);
        console.error(`  ${"focus".padEnd(9)} per family, the two levels around where this model breaks (its newest gauge), sixteen trials a family; the plan and what it can show are printed first`);
        process.exit(1);
      };
      if (!name || !SUITES[name]) usage();
      const { run, BENCH_FLAGS } = await import("./bench.js");
      // A suite names its tasks, never its models: without --clients the run would fall to
      // bench's default hosted model, which nobody asked for.
      let given;
      try { given = parseArgs(rest.slice(1), { command: `suite ${name}`, allow: BENCH_FLAGS, positionals: 0 }); } catch (err) { console.error(err.message); usage(); }
      if (!given.clients) { console.error(`suite ${name} needs the models to run: --clients <c1,c2>`); usage(); }
      process.env.BENCH_SUITE = name;
      await run(suiteArgs(name, rest.slice(1)));
      break;
    }

    // Paired comparison: two clients in one run, or two runs on the same instance seed.
    case "compare": {
      const args = parseArgs(rest, { command: "compare", allow: ["a", "b", "parent", "mode", "withFills"], positionals: 2 });
      args.mode = modeOrFail(args.mode);
      const { compareRows } = await import("./runner.js");
      const { newestReadings, ladderTable, describeLadders } = await import("./gauge.js");
      const { gaugeOf, parentSide } = await import("./cli-extra.js");
      const [runA, runB] = args._;
      if (!runA) { console.error("usage: node src/cli.js compare <run-id> --a <client> --b <client> [--mode harness] [--with-fills]\n       node src/cli.js compare <run-id-A> <run-id-B> [--mode harness] [--with-fills]   # same instance seed; two gauge runs: where each breaks, family by family, above the paired trials\n       node src/cli.js compare <gauge-run-id> --parent                   # a checkpoint's gauge against its lineage parent's"); process.exit(1); }
      if (runB && args.parent) die("--parent takes one run: compare <run-id> --a <checkpoint> --parent, or compare <gauge-run-id> --parent");
      // Read, they would change nothing here: two runs are compared whole, whoever is named beside them.
      const named = ["a", "b"].filter((k) => args[k] !== undefined).map((k) => `--${k}`);
      if (runB && named.length) die(`${named.join(" and ")} name${named.length === 1 ? "s a client" : " clients"} within one run: compare <run-id> --a <client> --b <client>. Two runs are compared whole, trial by trial — leave ${named.length === 1 ? "it" : "them"} out: compare ${runA} ${runB}${args.mode ? ` --mode ${args.mode}` : ""}`);
      // A run that was cut (a cost cap, a time box, an outage) and then filled has its pairs in two files:
      // read as the one measurement they are with --with-fills, and said where they are not.
      const load = async (id, beside) => {
        const { merged, shown } = await loadForReading(id, { withFills: !!args.withFills });
        const own = merged.filledFrom.includes(beside); // a run set against its own fill: read together, the fill's rows would be paired with themselves
        if (own && args.withFills) die(`${beside} is a fill of ${id}, so with --with-fills they are one measurement and there is nothing to compare — leave the flag out, or name one of them with --a <client> --b <client>`);
        if (merged.filled && !own) console.log(args.withFills
          ? `${id} read with its fill${merged.filledFrom.length === 1 ? "" : "s"} ${merged.filledFrom.join(", ")}: ${merged.filled} trial(s) scored by ${merged.filledFrom.length === 1 ? "it" : "them"}`
          : `${id} is compared without its fill${merged.filledFrom.length === 1 ? "" : "s"} ${merged.filledFrom.join(", ")}: ${merged.filled} trial(s) more are scored there — read them together with --with-fills`);
        return shown;
      };
      const A = await load(runA, runB);
      let rowsA, rowsB, labelA, labelB;
      // Gauge runs: each side's readings, family by family, and whether their trials are of the same instances.
      let ladders = null, apart = false;
      const sideOf = (run) => {
        if (args.mode && args.mode !== run.gauge.mode) die(`${run.id} is a ${run.gauge.mode} gauge: it has no ${args.mode} reading`);
        return newestReadings([gaugeOf(run)]);
      };
      const about = (run) => `${run.id} · ${run.gauge.client} · ${run.gauge.mode} · instances #${run.gauge.instanceSeed}`;
      if (!runB && args.parent && A.gauge) {
        const client = A.gauge.client;
        if (args.b || (args.a && args.a !== client)) die(`${runA} is a gauge of ${client}: compare it with its parent as compare ${runA} --parent`);
        const { parentOf } = await import("./lineage.js");
        const parent = parentOf(client);
        if (!parent) die(`no parent recorded for ${client} in the lineage file`);
        const theirs = parentSide(A, parent);
        if (!theirs.readings) die(`no saved ${A.gauge.mode} gauge of ${parent}, the parent of ${client}, has a reading for the families of ${runA} — walk it on the same instances with: ${theirs.command}`);
        ladders = [theirs.readings, sideOf(A)];
        rowsA = theirs.rows; rowsB = A.rows; labelA = `${parent} · ${A.gauge.mode} · the newest finished gauge of each family`; labelB = about(A);
        apart = !rowsA.length;
      } else if (runB) {
        const B = await load(runB, runA);
        if (A.gauge && B.gauge) {
          ladders = [sideOf(A), sideOf(B)];
          apart = A.gauge.instanceSeed !== B.gauge.instanceSeed;
        } else if (A.config?.instanceSeed !== B.config?.instanceSeed) console.log(`note: instance seeds differ (${A.config?.instanceSeed} vs ${B.config?.instanceSeed}) — generated tasks are not the same problems`);
        rowsA = A.rows; rowsB = B.rows; labelA = ladders ? about(A) : runA; labelB = ladders ? about(B) : runB;
      } else {
        // --parent: compare a checkpoint against the parent its lineage entry names.
        if (args.parent && args.a && !args.b) {
          const { parentOf } = await import("./lineage.js");
          const parent = parentOf(args.a);
          if (!parent) { console.error(`no parent recorded for ${args.a} in the lineage file`); process.exit(1); }
          args.b = args.a; args.a = parent;
        }
        if (!args.a || !args.b) { console.error("compare within a run needs --a <client> --b <client> (or --a <checkpoint> --parent)"); process.exit(1); }
        rowsA = A.rows.filter((r) => r.client === args.a); rowsB = A.rows.filter((r) => r.client === args.b); labelA = args.a; labelB = args.b;
      }
      // Where each breaks comes first: two walks spend their trials at different levels, so the
      // trials they share — paired below — are the overlap of two walks, not the comparison.
      if (ladders) {
        console.log(`A = ${labelA}\nB = ${labelB}\n\n${describeLadders(ladderTable([{ name: "A", readings: ladders[0] }, { name: "B", readings: ladders[1] }]), { beside: true })}\n`);
        if (apart) { console.log("no paired trials: the two sides were gauged on different instances, so no trial of one is a trial of the other — the readings above are the comparison"); break; }
      }
      const c = compareRows(rowsA, rowsB, { mode: args.mode ?? null, levelsOf: levelMap([...new Set(rowsA.map((r) => r.task))]) });
      console.log(`${ladders ? "" : `A = ${labelA}\nB = ${labelB}\n`}${comparisonText(c, { mode: args.mode ?? null })}`);
      break;
    }

    // Replay: the same tasks, modes, models, instances and knobs as a saved run, as a new run
    // parented to it (any of them overridable), then the paired comparison against the parent.
    case "replay": {
      const id = rest[0];
      if (!id || id.startsWith("--")) { console.error("usage: node src/cli.js replay <run-id> [--holes] [--clients c1,c2] [--task t1,t2] [--modes m1,m2] [--count N] [--parallel N] [--timeout <seconds>] [--max-cost <amount>] [--judge …] [--no-save] [--json]"); process.exit(1); }
      await (await import("./bench.js")).run(["--replay", id, ...rest.slice(1)]);
      break;
    }

    // Re-score: today's scorers over a saved run's rows, no model. A dry run prints what would
    // change; --yes writes the new verdicts into the run file (the recorded answers stay).
    case "rescore": {
      const args = parseArgs(rest, { command: "rescore", allow: ["all", "judge", "yes"] });
      const { rescoreRun, describeRescore } = await import("./rescore.js");
      const { resolveJudge } = await import("./bench.js");
      const ids = args.all ? listRuns({ limit: 100000 }).map((r) => r.id) : args._;
      if (!ids.length) { console.error("usage: node src/cli.js rescore <run-id> [<run-id>…] | --all   [--judge provider:model] [--yes]"); process.exit(1); }
      let judge = null;
      try { judge = resolveJudge(args.judge); } catch (err) { console.error(err.message); process.exit(1); }
      const totals = { runs: 0, scored: 0, flips: 0, changed: 0, skipped: 0, usage: 0 };
      for (const id of ids) {
        const run = loadRun(id);
        if (!run) { console.error(`unknown run: ${id}`); if (!args.all) process.exit(1); continue; }
        const r = await rescoreRun(run, { judge });
        totals.runs++; totals.scored += r.scored; totals.flips += r.flips.length; totals.changed += r.changed; totals.skipped += r.skipped.length; totals.usage += r.usageReread ?? 0;
        console.log(describeRescore(r, { verbose: !args.all || r.flips.length > 0 }));
        if (args.yes && r.scored) { saveRun(r.run); console.log(`  written: ${id} now carries today's verdicts (${r.flips.length} flipped)`); }
      }
      if (ids.length > 1) console.log(`\n${totals.runs} run(s): ${totals.scored} rows scored, ${totals.flips} flipped, ${totals.changed} with another verdict changed${totals.usage ? `, ${totals.usage} arm usage count(s) re-read` : ""}, ${totals.skipped} skipped`);
      if (!args.yes) console.log("dry run — add --yes to write the new verdicts into the run file(s)");
      break;
    }

    // Coverage over the index: per task × client, the scored trials, the error rows beside them and
    // the cells never run — and, with --fill, the commands that close the gaps. A saved run's own
    // holes (rows that errored, trials that never started) are filled by replaying just those.
    case "holes": {
      const args = parseArgs(rest, { command: "holes", allow: ["min", "mode", "client", "task", "json", "since", "fill"], positionals: 0 });
      const { indexRuns, rawQuery } = await import("./store.js");
      const { coverage, coverageTable, holesOf, stillOpen, describeHoles, gaugeCommandOf, fillCommand } = await import("./holes.js");
      const { unfinishedFamilies } = await import("./gauge.js");
      const { planMatrix } = await import("./runner.js");
      const { tasks: allTasks } = await import("./tasks/registry.js");
      indexRuns();
      const q = (s) => String(s).replace(/'/g, "''");
      const min = args.min ?? 4;
      const modes = modeOrFail(args.mode, { many: true }) ?? ["harness", "noHarness"];
      // The clients asked for, or every plain client served from a local endpoint — the path this
      // bench is for. Variants and arms have their own, narrower plans; name one to see it.
      const known = rawQuery("select distinct client from trials").map((r) => r.client);
      const clients = args.client
        ? String(args.client).split(",").map((s) => s.trim()).filter(Boolean)
        : known.filter((c) => !c.includes("@") && PROVIDERS[c.split(":")[0]]?.local).sort();
      if (!clients.length) { console.log("no clients to show — name some with --client a,b"); break; }
      const rows = rawQuery(`select run_id, task, mode, client, correct, error, error_kind from trials where client in (${clients.map((c) => `'${q(c)}'`).join(",")})`);
      const cells = coverage(rows, { min });
      const taskNames = (args.task ? String(args.task).split(",").map((s) => s.trim()).filter(Boolean) : allTasks.filter((t) => t.source !== "public").map((t) => t.name));
      const unknown = taskNames.filter((t) => !taskOrNull(t));
      if (unknown.length) die(`unknown task${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
      if (!args.json) for (const mode of modes) console.log(`${coverageTable(cells, { tasks: taskNames, clients, mode, min })}\n`);

      // What is open: cells never run (a task that declares the mode), cells under `min`, and the
      // saved runs that still have holes of their own.
      const declared = (t, mode) => !!taskOrNull(t)?.[mode];
      const at = new Map(cells.map((c) => [`${c.task}|${c.mode}|${c.client}`, c]));
      const never = [], short = [];
      for (const client of clients) for (const mode of modes) for (const t of taskNames) {
        if (!declared(t, mode)) continue;
        const c = at.get(`${t}|${mode}|${client}`);
        if (!c) never.push({ task: t, mode, client });
        else if (c.scored < min) short.push(c);
      }
      const withHoles = [], walks = [];
      // A fill has a judge when its parent names one or BENCH_JUDGE does (bench's own rule); without
      // one a judged task plans no trial — here as there, so what is listed is what a fill can run.
      const envJudge = !!envValue("BENCH_JUDGE");
      const ids = rawQuery(`select distinct t.run_id as id from trials t join runs r on r.id = t.run_id where t.client in (${clients.map((c) => `'${q(c)}'`).join(",")}) and ((t.error is not null and t.error_kind != 'request') or r.status in ('timeout', 'budget', 'partial', 'cancelled', 'interrupted'))${args.since ? ` and r.created_at >= '${q(args.since)}'` : ""} order by id`).map((r) => r.id);
      // The same instance scored anywhere — a fill, a replay of those tasks, a later run on the same
      // seed — closes a hole.
      const { scoredInstances, instanceKey } = await import("./store.js");
      const scoredAnywhere = scoredInstances({ clients });
      const filled = new Set(rawQuery("select parent_run from runs where parent_kind = 'fill'").map((r) => r.parent_run));
      for (const id of ids) {
        const run = loadRun(id);
        if (!run?.config) continue;
        // A gauge run is a walk, not a matrix: nothing of it is filled. One that was cut short is
        // listed with the gauge line that walks it again — whatever its status: a walk the provider's
        // filter ended is no outage, and its run is "done".
        if (run.config.gauge) {
          if (run.config.clients?.some((c) => clients.includes(c))) {
            // The families its walk did not end on its own rule, as the gauge itself names them.
            const unfinished = unfinishedFamilies(run);
            // Cut after its last walk had ended: every family has its reading, and nothing is left to walk.
            if (unfinished.length) walks.push({ id, status: run.status, unfinished, command: gaugeCommandOf(run, { families: unfinished }) });
          }
          continue;
        }
        // The run's plan from its names: a plan reads a client's name and whether it is a harness
        // arm, nothing a live client is needed for — so a run made with a key or an endpoint this
        // shell does not have still lists its holes.
        let plan;
        try {
          plan = planMatrix({
            tasks: run.config.tasks.map(taskOrNull).filter(Boolean),
            modes: run.config.modes,
            clients: run.config.clients.map((name) => ({ name, structuredOnly: !!PROVIDERS[String(name).replace(/@.*$/, "").split(":")[0]]?.harness })),
            count: run.config.count ?? 1,
            judge: !!(run.config.judge || envJudge),
          });
        } catch (err) {
          console.error(`${id}: its plan could not be rebuilt (${err.message}) — its holes are not listed`);
          continue;
        }
        // Narrowed like the table above: the clients shown, and the tasks and modes asked for.
        const mine = holesOf(run, { cells: plan.cells }).filter((h) => clients.includes(h.client) && (!args.task || taskNames.includes(h.task)) && (!args.mode || modes.includes(h.mode)));
        const holes = stillOpen(mine, run, scoredAnywhere, instanceKey);
        if (holes.length) withHoles.push({ id, holes, status: run.status, fills: filled.has(id), maxCost: run.config.maxCost ?? null, timeoutSec: run.config.timeoutSec ?? null });
      }
      if (args.json) { console.log(JSON.stringify({ min, clients, cells, never, short, withHoles, walks }, null, 2)); break; }
      console.log(`open: ${never.length} cell(s) never run, ${short.length} under ${min} scored trials, ${withHoles.length} saved run(s) with holes of their own${walks.length ? `, ${walks.length} gauge walk(s) cut short` : ""}`);
      for (const w of withHoles) console.log(`  ${w.id}  ${String(w.status).padEnd(8)} ${String(w.holes.length).padStart(4)} hole(s): ${describeHoles(w.holes)}${w.fills ? "  (a fill of it exists — its holes are counted on the fill)" : ""}`);
      for (const w of walks) console.log(`  ${w.id}  ${String(w.status).padEnd(8)} a gauge walk${w.unfinished.length ? ` that did not finish ${w.unfinished.join(", ")}` : ""}: walked again, not filled`);
      if (args.fill) {
        console.log("\n# a saved run's holes, on the same instances:");
        for (const w of withHoles.filter((x) => !x.fills)) console.log(fillCommand(w.id, w));
        if (walks.length) console.log("\n# a gauge cut short is walked again — the families it did not finish, on its instance seed:");
        for (const w of walks) console.log(w.command);
        const seed = rawQuery("select instance_seed as s, count(*) as n from runs where instance_seed is not null group by instance_seed order by n desc limit 1")[0]?.s ?? 2026;
        const byClientMode = (list) => { const groups = new Map(); for (const n of list) { const k = `${n.client}|${n.mode}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(n.task); } return groups; };
        // A task graded by a judge runs nothing without one: its command is printed apart, with the
        // flag it needs, so the line beside it runs as printed.
        const needsJudge = (t) => !envJudge && !!taskOrNull(t)?.eval?.needsJudge;
        const commands = (groups) => {
          for (const [k, ts] of groups) {
            const [client, mode] = k.split("|");
            const line = (names, tail = "") => { if (names.length) console.log(`node src/bench.js --task ${names.join(",")} --modes ${mode} --clients ${client} --count ${min} --instance-seed ${seed}${tail}`); };
            line(ts.filter((t) => !needsJudge(t)));
            line(ts.filter(needsJudge), " --judge <provider:model>   # graded by a judge: name one here, or set BENCH_JUDGE");
          }
        };
        const neverGroups = byClientMode(never);
        if (neverGroups.size) console.log(`\n# cells never run (instance seed ${seed}, the one most runs share, so the instances pair with theirs):`);
        commands(neverGroups);
        // A short cell has no trial list to fill, only a count to reach: the cell is run to `min`
        // on the shared seed, which runs again any instance it already scored there. Fill the
        // runs above first — their holes may be what the cell is short of.
        const shortGroups = byClientMode(short);
        if (shortGroups.size) console.log(`\n# cells under ${min} scored trials (after the fills above; instances already scored on seed ${seed} run again):`);
        commands(shortGroups);
      } else if (never.length || short.length || withHoles.length || walks.length) console.log("\n--fill prints the commands that close them");
      break;
    }

    // Gates over a saved run: thresholds with an exit code, no model needed. The verdict is written
    // on the run (--no-save to skip) so the history and the headline show it.
    case "gate": {
      // --with-fills is accepted for symmetry with show and export; a gate always reads the fills.
      const args = parseArgs(rest, { command: "gate", allow: ["gate", "gates", "client", "minTrials", "strict", "json", "noSave", "withFills"], positionals: 1 });
      const id = args._[0];
      if (!id || !(args.gate?.length || args.gates)) {
        console.error("usage: node src/cli.js gate <run-id> --gate <spec>… | --gates <file> [--client <c>] [--min-trials N] [--strict] [--json] [--no-save]\n  spec: <capability|task|family:level|break:family|overall>[@mode] >= <percent>   |   errors <= N   |   regressions <= N\n  the run is judged together with its fills (replay <run> --holes), as one measurement");
        process.exit(1);
      }
      const run = loadRun(id);
      if (!run) { console.error(`unknown run: ${id}`); process.exit(1); }
      const { gatesFromArgs, gateNames, gateRun, describeRunGates } = await import("./gates.js");
      const { trialsPerCell } = await import("./holes.js");
      const { tasks } = await import("./tasks/registry.js");
      // A task gate may name any task the run ran or the registry resolves — a level a run minted
      // (wordmath9) like a registered one; a family:level gate stays on the registered levels.
      const base = gateNames(tasks);
      const names = { ...base, tasks: [...new Set([...base.tasks, ...(run.config?.tasks ?? [])])], resolves: (name) => !!taskOrNull(name) };
      let spec;
      try { spec = gatesFromArgs(args, names, { fallbackMinTrials: trialsPerCell(run.config) }); } catch (err) { console.error(err.message); process.exit(1); }
      const capabilitiesOf = capabilityMap(run.config?.tasks ?? []);
      const levelsOf = levelMap(run.config?.tasks ?? []);
      // The run is judged with its fills, as the one measurement they are: the parent alone still
      // reads its holes as error rows, and a fill alone is a handful of trials. The verdict goes on
      // the run as it was loaded — saving the merged rows would hand the parent file its fills'
      // rows, and every pooled view would then count them twice.
      const { runWithFills } = await import("./store.js");
      const merged = runWithFills(id) ?? run;
      const verdict = await gateRun(merged, { ...spec, clients: args.client ? [args.client] : null, capabilitiesOf, levelsOf });
      run.gates = merged.filledFrom?.length ? { ...verdict, filledFrom: merged.filledFrom } : verdict;
      if (!args.noSave) saveRun(run);
      if (args.json) console.log(JSON.stringify(run.gates, null, 2));
      else {
        if (merged.filledFrom?.length) console.log(`gated with its fill${merged.filledFrom.length === 1 ? "" : "s"} ${merged.filledFrom.join(", ")}: ${merged.filled} trial(s) scored by ${merged.filledFrom.length === 1 ? "it" : "them"}\n`);
        console.log(describeRunGates(run.gates));
      }
      process.exitCode = run.gates.exitCode;
      break;
    }

    case "compact": {
      const args = parseArgs(rest, { command: "compact", allow: ["olderThan", "yes"], positionals: 0 });
      const { compactRuns } = await import("./store.js");
      const r = compactRuns({ olderThanDays: args.olderThan, apply: !!args.yes });
      for (const f of r.files) console.log(`${f.applied ? "compacted" : "would compact"}  ${f.id}  ${(f.bytesBefore / 1024).toFixed(0)} KB → ${(f.bytesAfter / 1024).toFixed(0)} KB`);
      console.log(`${r.files.length} run(s) older than ${r.cutoff.slice(0, 10)}; ${r.apply ? "saved" : "would save"} ${(r.savedBytes / 1024).toFixed(0)} KB${r.apply ? "" : " — add --yes to apply"}`);
      break;
    }

    // CSV export of a saved run: trial rows by default, --cells for the task × model × mode cells.
    case "export": {
      const args = parseArgs(rest, { command: "export", allow: ["jsonl", "trial", "cells", "out", "raw", "withFills"], positionals: 1 });
      const id = args._[0];
      if (!id) { console.error("usage: node src/cli.js export <run-id> [--cells] [--with-fills] [--raw] [--out file.csv]\n  --with-fills: the run read together with its fills\n  --raw: cells as recorded, without the spreadsheet-formula apostrophe"); process.exit(1); }
      const { shown: run } = await loadForReading(id, { withFills: !!args.withFills });
      const csv = { raw: !!args.raw };
      let body;
      if (args.jsonl || args.trial !== undefined) {
        // One trial (or every trial, numbered) as an event log — the transcript protocol.
        if (args.trial !== undefined) {
          const r = trialOrFail(run, args.trial);
          body = args.jsonl ? traceJsonl(r) : rowsToCsv({ id: run.id, rows: [r] }, csv);
        } else {
          body = run.rows.flatMap((r, i) => traceEvents(r).map((e) => JSON.stringify({ trial: i + 1, ...e }))).join("\n") + "\n";
        }
      } else body = args.cells ? cellsToCsv(run.id, summarize(run.rows, { seededOf: tagsFor(run.rows).seededOf }), csv) : rowsToCsv(run, csv);
      if (args.out) { writeFileSync(args.out, body); console.log(`wrote ${args.out}`); }
      else process.stdout.write(body);
      break;
    }

    case "serve":
    case "web": {
      const args = parseArgs(rest, { command: "serve", allow: ["port", "host", "open"], positionals: 0 });
      const { serve } = await import("./web/server.js");
      const { url } = await serve({ port: args.port ?? 4000, host: args.host ?? "127.0.0.1" });
      if (args.open) spawn("open", [url], { stdio: "ignore", detached: true }).unref();
      break;
    }

    // The level where a model breaks, found adaptively: a staircase per family, saved as a run.
    case "gauge":
      process.exitCode = await (await import("./gauge-cli.js")).gaugeMain(rest);
      break;

    // Unattended sessions: bench lines run one at a time per endpoint, refused ones retried.
    case "queue":
      process.exitCode = await (await import("./cli-extra.js")).queueCommand(rest);
      break;

    // Everything the saved runs say about one model, on one page.
    case "card":
      process.exitCode = await (await import("./cli-extra.js")).cardCommand(rest);
      break;

    // Several gauged models on the same ladders, side by side, the others against the first.
    case "ladders":
      process.exitCode = await (await import("./cli-extra.js")).laddersCommand(rest);
      break;

    // Known models' rows on one instance seed, frozen into a tracked file, and a checkpoint set against them offline.
    case "reference":
      process.exitCode = await (await import("./reference-cli.js")).referenceCommand(rest);
      break;

    // Why failed trials failed, by kind — for one run, or over every saved run of a model.
    case "failures":
      process.exitCode = await (await import("./cli-extra.js")).failuresCommand(rest);
      break;

    // bench/aggregate own their flag parsing and run here, in this process: one process is one
    // place for Ctrl-C to land, where a wrapper would have to pass the signal on to a child.
    case "bench":
    case "run":
      await (await import("./bench.js")).run(rest);
      break;

    case "aggregate":
    case "report":
      await (await import("./aggregate.js")).main(rest);
      break;

    default:
      console.log("Usage:");
      console.log("  node src/cli.js list");
      console.log("  node src/cli.js show [<run-id>] [--table] [--with-fills]  # --with-fills: the run read together with its fills, as one measurement");
      console.log("  node src/cli.js show <run-id> --rows | --trial <n>       # the rows numbered, or one trial as a timeline");
      console.log("  node src/cli.js export <run-id> [--cells] [--with-fills] [--raw] [--out file.csv]   # --raw: cells as recorded, without the spreadsheet-formula apostrophe");
      console.log("  node src/cli.js export <run-id> --jsonl [--trial <n>]   # a trial (or every trial) as an event log");
      console.log("  node src/cli.js replay <run-id> [--clients …]          # the same instances again, as a new run parented to this one, with the paired comparison");
      console.log("  node src/cli.js replay <run-id> --holes                # only what that run has no scored row for (rows that errored, trials that never started), same seeds");
      console.log("  node src/cli.js holes [--client a,b] [--min 4] [--fill] # coverage over the index: scored / lost / never run per cell, and the commands that close the gaps");
      console.log("  node src/cli.js rescore <run-id> | --all [--yes]       # today's scorers over saved rows; --yes writes the verdicts back");
      console.log("  node src/cli.js gate <run-id> --gate <spec>… | --gates <file>   # thresholds over a saved run (read with its fills), exit 0 pass / 1 fail / 2 incomplete");
      console.log("  node src/cli.js suite nightly --clients …             # the standard suite, time-boxed and gated by gates/nightly.json (bench: --gate, --gates, --time-box)");
      console.log("  node src/cli.js index [--full]                        # rebuild the SQLite index over results/runs");
      console.log("  node src/cli.js query runs|trend|cell|worst [...]    # cross-run questions (or --sql)");
      console.log("  node src/cli.js compact --older-than <days> [--yes]  # strip prompts/transcripts from old runs");
      console.log("  node src/cli.js scorecard <client> [--since D] [--svg <file>]   # capability scorecard pooled over the index; --svg writes the radar");
      console.log("  node src/cli.js scorecard --family <family> [--mode] # a lineage family's checkpoints side by side, per capability");
      console.log("  node src/cli.js compare <run> --a <c1> --b <c2> | compare <runA> <runB> [--with-fills]   # paired comparison (McNemar), a line per task and per family; two gauge runs: where each breaks, first");
      console.log("  node src/cli.js compare <gauge-run> --parent          # a checkpoint's gauge against its lineage parent's, family by family");
      console.log("  node src/cli.js models [--graph]                      # the lineage registry and what the index holds per checkpoint (--graph: as a tree with rates)");
      console.log("  node src/cli.js anchors fetch [all|gsm8k,ifeval,bfclsimple,bfclmultiple] | anchors list | anchors <client>   # public sets as anchors, next to the own tasks");
      console.log("  node src/cli.js cost <run-id> [--reprice]            # correctness × cost × latency per model and mode (models/prices.json)");
      console.log("  node src/cli.js curve <family> [--mode] [--client]   # success per difficulty level, with the breaking point");
      console.log("  node src/cli.js trend --client <c> [--capability]    # a client's capabilities per run over time, with sparklines");
      console.log("  node src/cli.js variance --client <c> [--by temperature] [--over-time]   # agreement and flakiness per instance under each setting, or per run");
      console.log("  node src/cli.js regressions [--client <c>] [--json|--format md] [--out <file>] [--webhook <url>] [--fail]   # latest run vs earlier runs, and checkpoint vs parent; delivered to a file or a webhook");
      console.log("  node src/cli.js suite smoke|standard|full --clients … # preset runs for a fresh checkpoint");
      console.log("  node src/cli.js suite focus --clients <client> [--against <client>] [--mode harness] [--trials 16] [--budget <min>] [--dry-run]   # trials where the model's gauges say it is near 50 %, with what they can show said first");
      console.log("  node src/cli.js gauge <client> [--families a,b] [--mode harness] [--trials 16] [--budget <min>] [--timeout <s>] [--max-cost <amount>] [--instance-seed N] | gauge --list   # the level where a model breaks, per family: a staircase over the family's ladder");
      console.log("  node src/cli.js ladders [<client> …] [--mode harness] [--families a,b] [--json]   # the gauged models side by side, a row per family, the others against the first");
      console.log("  node src/cli.js queue add <a bench line> | add --file jobs.txt | run [--sut [port]] | status | stop | clear | retry <id>   # jobs one at a time per endpoint; a refused run waits, a partial one gets a second pass, one cut before its first trial goes back in line");
      console.log("  node src/cli.js card <client> [--against <client|parent|reference:<client>>] [--mode harness] [--out card.md|card.html]   # everything the saved runs say about one model, on one page");
      console.log("  node src/cli.js reference [freeze --clients a,b [--yes] | compare <client> [--against <model>] [--mode harness] | check]   # known models' rows on one instance seed in a tracked file (models/reference/), to set a checkpoint against without a hosted call");
      console.log("  node src/cli.js failures <run-id> [--client c] | failures --client <a,b> [--mode m] [--task t]   # why failed trials failed: delivery, value, conduct, tool, safety (infra apart)");
      console.log("      a task is a registered name or any level in a family's range: --task wordmath9,restock20,needle64k (gauge --list shows the ranges)");
      console.log("  node src/cli.js serve [--port 4000] [--host 127.0.0.1] [--open]");
      console.log("  node src/cli.js bench --task <name|all> --modes noHarness,harness,schemaOnly,toolOnly --clients <p:model,...> [--count N] [--temperature T] [--seed S] [--effort none|low|medium|high] [--model-param k=v]... [--skip-missing] [--json]");
      console.log("      --timeout <seconds>: this run's limit, of one request for a model and of one trial for a harness arm; --max-cost <amount>: start no trial past that cost at the prices of models/prices.json (both on bench, aggregate, replay, suite and gauge)");
      console.log("      a bare local provider (--clients local) is every model its server lists now");
      console.log("      flags are written \"--flag value\"; an unknown flag, a --flag=value or a flag without its value is an error. Ctrl-C saves the completed trials as a \"cancelled\" run (replay <run> --holes runs the rest)");
      console.log("  node src/cli.js aggregate [--tasks <name,...>] [--modes ...] [--clients ...] [--count N]");
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error("cli error:", err.message);
  process.exit(1);
});
