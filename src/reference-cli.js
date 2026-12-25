// reference-cli.js — `cli reference`: known models frozen on one instance seed, and a checkpoint set against them.
//
//   node src/cli.js reference                                     # what is frozen, and how old it is
//   node src/cli.js reference freeze --clients openai:gpt-4o-mini,local:qwen3.8:27b-mlx         # a dry run
//   node src/cli.js reference freeze --clients openai:gpt-4o-mini,local:qwen3.8:27b-mlx --yes   # writes models/reference/2026.json
//   node src/cli.js reference compare local:ckpt-1 [--against gpt-4o-mini] [--mode noHarness]
//   node src/cli.js reference check                               # do the frozen verdicts still stand? exit 1 when one does not
//
// The checkpoint's side is its own saved runs on the file's instance seed (a suite, a gauge); the
// other side is the file alone. reference.js holds what a frozen row is and when two rows pair;
// the pairing's figures and words are `compareRows` and `comparisonText`, the gauges' `ladderTable`.

import { statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { parseArgs } from "./args.js";
import { PROJECT_ROOT } from "./util.js";
import { benchVersions, describeCommit, scorersChangedSince } from "./version.js";
import { compareRows, consistencyOf, costStats, trialKey } from "./runner.js";
import { answering } from "./holes.js";
import { comparisonText } from "./report.js";
import { fmtUsd } from "./prices.js";
import { newestReadings, walkEnded, ladderTable, describeLadders, gaugeCommand } from "./gauge.js";
import { savedRowsOf, gaugeOf, runIn, badMode } from "./cli-extra.js";
import { baseClientOf } from "./card.js";
import { CAVEAT } from "./anchors.js";
import { levelMap } from "./tasks/registry.js";
import { loadReference, saveReference, referenceText, referenceFiles, referencePath, emptyReference, freezeClient, thaw, frozenClient, rowsOnSeed, slimRow, apart, pairable, outdated, checkFrozen, changesOf } from "./reference.js";

const USAGE = `usage: node src/cli.js reference [--file <file>]                      # what is frozen
       node src/cli.js reference freeze --clients a,b [--instance-seed 2026] [--out <file>] [--yes]
       node src/cli.js reference compare <client> [--against <model>] [--mode harness] [--instance-seed N | --file <file>]
       node src/cli.js reference check [--file <file>]`;
const SEED = 2026; // the instance seed the saved runs share

const listOf = (v) => [...new Set(String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
const day = (iso) => String(iso ?? "").slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const tally = (items) => { const m = new Map(); for (const k of items) m.set(k, (m.get(k) ?? 0) + 1); return [...m]; };
const counted = (items) => tally(items).map(([k, n]) => `${k} ${n}`).join(", ");
const someOf = (files) => `${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}`;
const shown = (path) => { const r = relative(PROJECT_ROOT, path); return r.startsWith("..") || isAbsolute(r) ? path : r; };
const codeOf = (v) => [v?.bench, describeCommit(v)].filter(Boolean).join(" · ") || "an unknown version";
const knobsOf = (params) => Object.entries(params ?? {}).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ") || "the defaults";
// The model's knobs are part of what was measured: said where they are not the defaults, or not one setting.
const settings = (list) => { const all = [...new Set(list.map(knobsOf))]; return all.length > 1 ? `under ${all.length} settings: ${all.join("; ")}` : all[0] && all[0] !== "the defaults" ? `with ${all[0]}` : ""; };

// `dir` is the runs directory to read (the results directory's own when not given), `changedSince` what
// git says of the scorers' files: both are what a test hands in.
export async function referenceCommand(rest, { log = console.log, error = console.error, dir = null, now = new Date(), changedSince = scorersChangedSince } = {}) {
  const [sub, ...more] = rest[0] && !rest[0].startsWith("--") ? rest : [null, ...rest];
  const ctx = { log, dir, now, changedSince };
  try {
    if (sub === null) return await list(parseArgs(more, { command: "reference", allow: ["file"], positionals: 0 }), ctx);
    if (sub === "freeze") return freeze(parseArgs(more, { command: "reference freeze", allow: ["clients", "instanceSeed", "out", "yes"], positionals: 0 }), ctx);
    if (sub === "compare") return compare(parseArgs(more, { command: "reference compare", allow: ["against", "mode", "instanceSeed", "file"], positionals: 1 }), ctx);
    if (sub === "check") return check(parseArgs(more, { command: "reference check", allow: ["file"], positionals: 0 }), ctx);
    throw new Error(`no "${sub}" here\n${USAGE}`);
  } catch (err) {
    error(`reference: ${err.message}`);
    return 1;
  }
}

const leftOut = (left) => Object.entries(left).map(([why, n]) => `${plural(n, "row")} ${why}`).join("; ");
const saved = (clients, dir) => savedRowsOf(clients, dir ? { dir } : {});
const filesOf = (args) => {
  const files = args.file ? [args.file] : referenceFiles();
  if (!files.length) throw new Error(`nothing is frozen in ${shown(referencePath(SEED)).replace(/\/[^/]*$/, "")} — freeze some models with: node src/cli.js reference freeze --clients a,b --yes`);
  return files;
};

// A file to read from: one that holds no model is an error, not an empty answer.
const opened = (path) => {
  const file = loadReference(path);
  if (!Object.keys(file.clients).length) throw new Error(`${shown(path)} holds no model — freeze some with: node src/cli.js reference freeze --clients a,b --yes`);
  return file;
};

// ---- the list ------------------------------------------------------------------------------------------

async function list(args, { log, dir, changedSince }) {
  for (const path of filesOf(args)) {
    const file = opened(path), refs = Object.keys(file.clients).map((name) => thaw(file, name));
    log(`${shown(path)} · instance seed ${file.instanceSeed} · ${plural(refs.length, "model")} · ${Math.round(statSync(path).size / 1024)} KB`);
    const { old: aged, unsure } = await outdated(refs.flatMap((r) => r.rows)), old = new Set(aged);
    for (const ref of refs) {
      const { rows, gauges, frozen } = ref, runs = Object.entries(ref.runs), dates = runs.map(([, r]) => day(r.at)).sort();
      const own = new Set(rows.filter((r) => r.source !== "public").map((r) => r.task)), anchors = new Set(rows.filter((r) => r.source === "public").map((r) => r.task));
      const versions = (key) => [...new Set(runs.map(([, r]) => (key === "by" ? r.by : r.scored?.by ?? r.by)).map(codeOf))].join(", ");
      log(`\n${ref.client} — frozen ${day(frozen.at)} by ${codeOf(frozen.by)}`);
      log(`  rows       ${rows.length} · ${counted(rows.map((r) => r.mode)) || "none"} · ${plural(own.size, "own task")}${anchors.size ? `, ${plural(anchors.size, "public anchor")}` : ""}`);
      const walks = [...new Set(gauges.map((g) => g.gauge.mode))].map((mode) => { const f = gauges.filter((g) => g.gauge.mode === mode).flatMap((g) => Object.keys(g.gauge.byFamily)).sort(); return `${mode}: ${f.length} (${f.join(", ")})`; });
      log(`  gauged     ${walks.length ? `families in ${walks.join(" · ")}` : "no finished walk"}`);
      log(`  measured   ${dates[0]}${dates.at(-1) === dates[0] ? "" : ` → ${dates.at(-1)}`} in ${plural(runs.length, "run")} · bench ${versions("by")}`);
      log(`  scored by  ${versions("scored")}`);
      const knobs = settings(runs.map(([, r]) => r.params));
      if (knobs) log(`  run        ${knobs}`);
      const mine = rows.filter((r) => old.has(r));
      if (mine.length) log(`  older than a change in what a model is shown: ${plural(mine.length, "row")}, which today's rows do not pair with — ${counted(mine.map((r) => r.task).sort((a, b) => a.localeCompare(b, "en", { numeric: true })))}`);
      const again = Object.keys(ref.runs).filter((id) => (runIn(dir, id)?.rescored?.at(-1)?.at ?? "") > frozen.at);
      if (again.length) log(`  re-scored since the freeze: ${again.join(", ")} — reference check names every verdict that moved`);
    }
    if (unsure) log(`\n${plural(unsure, "row")} of tasks that need the webserver ${unsure === 1 ? "is" : "are"} held against the newest row of the same trial in this file, not against today's prompt: a change since that one is not seen here (compare sets such a row aside)`);
    for (const line of aging(refs, changedSince)) log(`\n${line}`);
  }
  return 0;
}

const stampKey = (v) => [v?.bench, v?.git, v?.scorers].join(" ");

// How many runs have verdicts that were last derived by scorers that have changed since, by the stamp on
// the run or on its last re-score, and which files changed; `unsure` are the runs of another bench
// version whose commit git does not know here.
function lastScored(runs, changedSince) {
  const by = runs.map((r) => r.scored?.by ?? r.by), today = benchVersions().bench, moved = new Map(by.map((v) => [stampKey(v), v]));
  for (const [k, v] of moved) moved.set(k, changedSince(v));
  return { of: runs.length, behind: by.filter((v) => moved.get(stampKey(v))?.length).length, unsure: by.filter((v) => !moved.get(stampKey(v)) && v?.bench !== today).length, files: [...new Set([...moved.values()].flatMap((files) => files ?? []))].sort() };
}
const unsureOf = (s) => `${s.unsure} of ${plural(s.of, "run")} last scored by another version of the bench, at a commit git does not know here: whether the scorers changed since is not known`;

// Whether the verdicts may have been overtaken by the code that gives them: a line for each version the
// models were frozen by that the scorers have moved on from, and one for verdicts that were older than
// the scorers on the day they were frozen.
function aging(refs, changedSince) {
  const today = benchVersions(), L = [];
  for (const code of new Set(refs.map((r) => stampKey(r.frozen.by)))) {
    const those = refs.filter((r) => stampKey(r.frozen.by) === code), by = those[0].frozen.by, changed = changedSince(by);
    const who = `the freeze of ${those.length === refs.length && refs.length > 1 ? "them all" : those.map((r) => r.client).join(", ")}`;
    if (changed?.length) L.push(`the scorers' code is newer than ${who} (${describeCommit(by)}): ${someOf(changed)} changed since. Score the saved runs again (rescore --all, then --yes); reference check then names every verdict that moved`);
    else if (changed) {
      const s = lastScored(those.flatMap((r) => Object.values(r.runs)), changedSince);
      if (s.behind) L.push(`the scorers' code is newer than the verdicts of ${those.map((r) => r.client).join(", ")}: ${s.behind} of ${plural(s.of, "run")} last scored before ${someOf(s.files)} changed, and frozen so. Score the saved runs again (rescore --all, then --yes); reference check then names every verdict that moved`);
      else if (s.unsure) L.push(`${those.map((r) => r.client).join(", ")}: ${unsureOf(s)}`);
    } else if (by?.bench !== today.bench) L.push(`the scorers' code may be newer than ${who}: bench ${by?.bench ?? "?"} froze it, this is ${today.bench ?? "?"}, and git does not know the commit`);
  }
  return L;
}

// ---- freeze ----------------------------------------------------------------------------------------------

function freeze(args, { log, dir, now, changedSince }) {
  const clients = listOf(args.clients), seed = args.instanceSeed ?? SEED;
  if (!clients.length) throw new Error(`freeze needs the models: --clients a,b\n${USAGE}`);
  if (seed < 0) throw new Error(`--instance-seed takes a whole number of 0 or more, got ${seed}`);
  const treated = clients.filter((c) => baseClientOf(c) !== c);
  if (treated.length) throw new Error(`${treated.join(", ")}: a reference is a plain model, not a treated one — ask for ${[...new Set(treated.map(baseClientOf))].join(", ")}`);
  const path = args.out ?? referencePath(seed);
  let file = emptyReference(seed), there = false;
  try { statSync(path); there = true; } catch { /* the first freeze */ }
  if (there) file = loadReference(path);
  if (file.instanceSeed !== seed) throw new Error(`${shown(path)} holds instance seed ${file.instanceSeed}, not ${seed}: name another file with --out`);

  const all = saved(clients, dir), by = benchVersions();
  log(`instance seed ${seed} → ${shown(path)}`);
  for (const client of clients) {
    const { block, left, unanswered, walks, cut } = freezeClient(all, client, seed, { now, by });
    const without = leftOut(left), errors = Object.entries(unanswered);
    if (!block) {
      const seeds = [...new Set(all.rows.filter((r) => r.client === client).map((r) => all.headers.get(r.savedIn)?.config?.instanceSeed))].filter(Number.isInteger).sort((a, b) => a - b);
      throw new Error(`${client} has nothing to freeze on instance seed ${seed}${without ? `: ${without}` : seeds.length ? ` — its saved runs are on ${seeds.join(", ")}` : " — no saved row of it"}`);
    }
    const before = file.clients[client] ? thaw(file, client) : null;
    file.clients[client] = block;
    const after = thaw(file, client), { rows } = after;
    log(`\n${client}`);
    log(`  ${plural(rows.length, "scored row")} (${counted(rows.map((r) => r.mode)) || "none"}) over ${plural(new Set(rows.map((r) => r.task)).size, "task")}, ${plural(walks, "gauge walk")}, from ${plural(Object.keys(block.runs).length, "run")}: ${rows.filter((r) => r.correct).length} right`);
    const knobs = settings(Object.values(block.runs).map((r) => r.params));
    if (knobs) log(`  run ${knobs}`);
    if (without) log(`  left out: ${without}`);
    if (errors.length) log(`  never answered, so not in the file: ${plural(errors.reduce((n, [, k]) => n + k, 0), "trial")} with error rows only (${errors.map(([kind, k]) => `${kind} ${k}`).join(", ")})`);
    if (cut.length) log(`  walks cut before they ended, left out: ${cut.join(", ")}`);
    if (!before) { log("  new in the file"); continue; }
    const c = changesOf(before, after);
    const what = [c.added && `${c.added} added`, c.dropped && `${c.dropped} dropped`, c.newer && `${c.newer} from a newer run`, c.flips.length && plural(c.flips.length, "verdict") + " changed", c.otherwise && `${c.otherwise} otherwise changed`, c.walks.length && `walks: ${c.walks.join(", ")}`].filter(Boolean);
    log(`  against what is frozen (${day(before.frozen.at)}): ${what.join(" · ") || "nothing changed"}`);
    for (const f of c.flips) log(`    ${f}`);
  }
  // A verdict is as old as the scorers that gave it, whatever the day it is frozen on.
  const s = lastScored(clients.flatMap((c) => Object.values(file.clients[c].runs)), changedSince);
  if (s.behind) log(`\nlast scored before the scorers' code changed (${someOf(s.files)}): ${s.behind} of ${plural(s.of, "run")} — score them again first (rescore --all, then --yes), or the file starts with older verdicts than this bench gives`);
  if (s.unsure) log(`\n${unsureOf(s)}`);
  const kept = Object.keys(file.clients).filter((c) => !clients.includes(c));
  log(`\n${kept.length ? `kept as they are: ${kept.join(", ")}\n` : ""}${Math.round(Buffer.byteLength(referenceText(file)) / 1024)} KB${args.yes ? "" : ` — dry run: add --yes to write ${shown(path)}`}`);
  if (args.yes) { saveReference(path, file); log(`written: ${shown(path)}`); }
  return 0;
}

// ---- compare ----------------------------------------------------------------------------------------------

function compare(args, { log, dir }) {
  const [client] = args._, mode = args.mode ?? "harness";
  if (!client) throw new Error(`compare needs the client\n${USAGE}`);
  if (badMode(mode)) throw new Error(badMode(mode));
  const path = args.file ?? (args.instanceSeed !== undefined ? referencePath(args.instanceSeed) : onlyFile(filesOf(args)));
  const file = opened(path), seed = file.instanceSeed, names = Object.keys(file.clients);
  if (args.instanceSeed !== undefined && args.instanceSeed !== seed) throw new Error(`${shown(path)} holds instance seed ${seed}, not ${args.instanceSeed}`);
  const against = args.against ? [...new Set(listOf(args.against).map((n) => frozenClient(names, n)))] : names.filter((n) => n !== client);
  if (!against.length) throw new Error(args.against ? `--against "${args.against}" names no model — frozen: ${names.join(", ")}` : `${shown(path)} holds no other model than ${client}`);

  const all = saved([baseClientOf(client)], dir);
  const { rows: every, left } = rowsOnSeed(all, client, seed), live = every.filter((r) => r.mode === mode);
  const mine = all.gauges.filter((g) => g.client === client);
  // A finished walk on the file's seed comes before a newer one on another: it met the frozen one's instances.
  const onSeed = Object.entries(newestReadings(mine.filter((g) => g.gauge.instanceSeed === seed), { client, mode })).filter(([, r]) => walkEnded(r));
  const readings = { ...newestReadings(mine, { client, mode }), ...Object.fromEntries(onSeed) };
  const gauged = Object.values(readings).some((r) => r.trials);
  // Its knobs, where its rows here were all made under one setting: a gauge walked without them would be of another.
  const ran = [...new Set(live.map((r) => r.runId))].map((id) => all.headers.get(id)?.config?.modelParams ?? {});
  const params = new Set(ran.map(knobsOf)).size === 1 ? ran[0] : {};
  if (!live.length && !gauged) throw new Error(`no saved ${mode} row of ${client} on instance seed ${seed}${every.length ? ` — it has ${counted(every.map((r) => r.mode))}` : leftOut(left) ? `: ${leftOut(left)}` : ` — run it there first: node src/cli.js suite standard --clients ${client} --instance-seed ${seed}`}`);

  let compared = 0;
  against.forEach((name, i) => {
    const ref = thaw(file, name), frozen = ref.rows.filter((r) => r.mode === mode);
    const walked = newestReadings(ref.gauges, { client: name, mode });
    if (i) log("");
    if (!frozen.length && !Object.keys(walked).length) {
      if (args.against) throw new Error(`${name} has nothing frozen in ${mode} mode${ref.rows.length ? ` — it has ${counted(ref.rows.map((r) => r.mode))}` : ""}`);
      log(`${name}: nothing frozen in ${mode} mode`);
      return;
    }
    compared += 1;
    const under = (rows, paramsOf) => { const s = settings([...new Set(rows.map((r) => r.runId))].map(paramsOf)); return s ? ` · run ${s}` : ""; };
    log(`A = ${name} · frozen ${day(ref.frozen.at)} in ${shown(path)}${under(frozen, (id) => ref.runs[id]?.params)}`);
    log(`B = ${client} · ${mode} · its saved runs on instance seed ${seed}${under(live, (id) => all.headers.get(id)?.config?.modelParams)}${leftOut(left) ? ` · left out: ${leftOut(left)}` : ""}`);
    const anchor = (r) => r.source === "public";
    const own = pairable(frozen.filter((r) => !anchor(r)), live.filter((r) => !anchor(r)));
    log(`\nthe bench's own tasks: ${paired(own, mode)}`);
    if (frozen.some(anchor) && live.some(anchor)) log(`\npublic anchors, apart and never pooled with the above (${CAVEAT}): ${paired(pairable(frozen.filter(anchor), live.filter(anchor)), mode)}`);
    log(`\nwhere each breaks: ${ladders({ name, walked, ref }, { client, readings, gauged, params }, { mode, seed })}`);
    // A walk is read as a whole: where the two walks were asked one trial in two ways, the readings differ for that too.
    const levels = levelMap([...frozen, ...live].map((r) => r.task));
    const walk = (rows, side) => rows.filter((r) => !r.error && r.runId === side[levels[r.task]?.family]?.runId);
    const met = new Map(walk(live, readings).map((r) => [`${r.task}|${r.index}`, r]));
    const otherwise = [...new Set(walk(frozen, walked).filter((r) => { const mine = met.get(`${r.task}|${r.index}`); return mine && apart(r, mine); }).map((r) => levels[r.task].family))].sort();
    if (otherwise.length) log(`not the same questions in ${otherwise.join(", ")}: the two walks met some trial there in other words, over other material or with tools described otherwise, so the two readings may differ for that`);
  });
  if (!compared) throw new Error(`no model in ${shown(path)} has anything frozen in ${mode} mode`);
  return 0;
}

const onlyFile = (files) => { if (files.length > 1) throw new Error(`${files.length} files are frozen (${files.map(shown).join(", ")}): say which with --instance-seed`); return files[0]; };

// The paired trials of one frozen model as `compare` prints them, what was set aside, and — over the
// pairs — how often the two gave one answer, how each fails, and what a trial took.
function paired({ a, b, aside }, mode) {
  const because = tally(aside.map((x) => x.why)).map(([why]) => {
    const those = aside.filter((x) => x.why === why), n = those.filter((x) => x.frozenAt < x.at).length;
    const older = n === those.length ? "A's rows are the older" : n ? `the older row is A's in ${n}, B's in ${those.length - n}` : "B's rows are the older";
    return `${plural(those.length, "trial")} not compared — ${why}: ${counted(those.map((x) => x.task))} (${older})`;
  });
  const c = compareRows(a, b, { levelsOf: levelMap([...new Set(a.map((r) => r.task))]) });
  const text = comparisonText(c, { mode, aside: because, none: aside.length ? "nothing pairs — no trial both sides answered was the same question to both" : null });
  if (!c.pairs) return text;
  const inB = new Map(b.filter((r) => !r.error).map((r) => [`${r.task}|${r.index}`, r]));
  const pairs = a.map((r) => [r, inB.get(`${r.task}|${r.index}`)]).filter(([, r]) => r);
  const [left, right] = [0, 1].map((side) => pairs.map((p) => p[side]));
  const same = consistencyOf(left, right), wrong = consistencyOf(left.filter((r) => !r.correct), right.filter((r) => !r.correct));
  const fails = (rows) => {
    const kinds = tally(rows.filter((r) => r.failure).map((r) => r.failure)).sort((x, y) => y[1] - x[1]), rest = kinds.slice(4).reduce((n, [, k]) => n + k, 0);
    return `${kinds.slice(0, 4).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}${rest ? `, other kinds ${rest}` : ""}`;
  };
  // A right answer's cost is over the priced trials alone (`costStats`): rows from before the price table carry none.
  const took = (rows) => {
    const tokens = rows.map((r) => r.tokens).filter((n) => n !== null), { costPerCorrectUsd: each, priced } = costStats(rows.map((r) => ({ correct: r.correct, cost: { usd: r.cost } })));
    return `${tokens.length ? `${Math.round(tokens.reduce((x, y) => x + y, 0) / tokens.length).toLocaleString("en-US")} tokens a trial` : "no token count"}${each !== null ? `, ${fmtUsd(each)} a right answer${priced < rows.length ? ` (over the ${priced} priced)` : ""}` : ""}`;
  };
  return [text, same.pairs ? `same answer on ${same.same} of ${plural(same.pairs, "pair")} that have one to compare${wrong.pairs ? `, and on ${wrong.same} of the ${wrong.pairs} both got wrong` : ""}` : "", `misses: A ${fails(left)} · B ${fails(right)}`, `A ${took(left)} · B ${took(right)}`].filter(Boolean).join("\n");
}

// The gauges side by side as `cli ladders` prints them, or what is missing for it and the line that walks it.
function ladders(a, b, { mode, seed }) {
  if (!Object.keys(a.walked).length) return `no finished ${mode} walk of ${a.name} is frozen`;
  if (b.gauged) return `the newest finished walk of each family\n${describeLadders(ladderTable([{ name: "A", readings: a.walked }, { name: "B", readings: b.readings }]), { beside: true })}`;
  const { gauge } = a.ref.gauges.find((g) => g.gauge.mode === mode);
  const line = gaugeCommand({ gauge: { ...gauge, client: b.client, byFamily: a.walked }, config: { clients: [b.client], modes: [mode], instanceSeed: seed, modelParams: b.params, gauge: gauge.settings } });
  return `${b.client} has no ${mode} gauge here — walk it on the same instances with:\n${line}`;
}

// ---- check --------------------------------------------------------------------------------------------------

function check(args, { log, dir }) {
  let differ = 0, checked = 0;
  for (const path of filesOf(args)) {
    const file = opened(path);
    for (const name of Object.keys(file.clients)) {
      const c = checkFrozen(thaw(file, name), (id) => {
        const run = runIn(dir, id);
        return run && { rows: answering(run.rows.filter((r) => r.client === name), trialKey).map((r) => slimRow({ ...r, savedIn: id }, run)), walks: run.gauge?.client === name ? gaugeOf(run).gauge.byFamily : {} };
      });
      log(`${shown(path)} · ${name}: ${plural(c.checked, "frozen verdict")} read again from the saved runs, ${c.differ.length ? `${c.differ.length} no longer as frozen` : "none of them changed"}${c.unseen ? ` · ${c.unseen} not checked: their runs are not on this machine` : ""}`);
      for (const d of c.differ) log(`  ${d}`);
      if (c.differ.length) log(`  take them with: node src/cli.js reference freeze --clients ${name} --instance-seed ${file.instanceSeed}${args.file ? ` --out ${args.file}` : ""} --yes`);
      differ += c.differ.length;
      checked += c.checked;
    }
  }
  if (!checked) log("nothing was checked: none of the runs the rows came from is on this machine");
  return differ ? 1 : checked ? 0 : 2;
}
