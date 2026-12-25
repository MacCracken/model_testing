// reference.js — known models' rows and gauge walks on one instance seed, frozen into a small tracked file.
//
// A new checkpoint is set against known models by instance: the same trial of the same task, minted
// from one instance seed. The known side needs its result files for that, or a hosted route to run it
// again, and a route retires its models. So what a comparison reads of those rows is copied into
// `models/reference/<seed>.json`, and a checkpoint that ran on the seed pairs with it offline.
//
// The file: per client, per saved run a row was taken from (its date, the code that made it and the
// code that last scored it, the model's knobs, the judge), a line per task and mode, whose columns are
// parallel — trial indexes, right or wrong, a print of the question, the canonical answer, the failure
// kind, tokens, cost — and a line per finished gauge walk. The instance a trial met is not written: it
// is what the file's seed, the task and the index give (`seedFor`), and a row whose own seed is not
// that one is never frozen. Lines keep their order, so a second freeze reads as a diff. Six models with
// 4,100 rows and 120 walks come to 270 KB, about 65 bytes a row.
//
// Rows on one seed were made by different versions of the bench, and some of what a model is shown was
// reworded between them on purpose. `askedOf` says what a row was asked in two short prints, and a
// pair forms only where both agree; the rest is set aside with the reason, never compared.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROJECT_ROOT } from "./util.js";
import { writeFileAtomic } from "./results.js";
import { printOf, toolPrints } from "./asked.js";
import { getTask } from "./tasks/registry.js";
import { seedFor } from "./tasks/gen.js";
import { remint as remintLog } from "./tasks/needle.js";
import { remint as remintDocs } from "./tasks/extract.js";
import { buildSystemPrompt, rowErrorKind } from "./runner.js";
import { failureKindOf, failureOptsFrom, failureMetaOf } from "./failures.js";
import { newestReadings, walkEnded } from "./gauge.js";

const FORMAT = 1;

// ---- what a row was asked -------------------------------------------------------------------------

// The ids the webserver mints per trial: the same inventory, log or document is another id in every run.
const MINTED = /\b(scn|log|doc)-[0-9a-f]{8}\b/g;
const anyId = (text) => String(text ?? "").replace(MINTED, "$1-*");

// A long prompt is cut in the record, its whole length said at the cut: the head and that length are
// what it is known by, whether a row keeps it whole or not.
const HEAD = 20_000;
const CUT = /\n…\[prompt truncated in the record: (\d+) characters in total\]$/;
function headOf(prompt) {
  const text = anyId(prompt), cut = text.match(CUT);
  return [(cut ? text.slice(0, cut.index) : text).slice(0, HEAD), cut ? Number(cut[1]) : text.length];
}

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

// What the webserver held for the trial, which the prompt only names: an inventory (on the row), a log
// or the documents (a print of each; a row from before the print was kept has them minted again from
// its seed). The question about a log goes along, since it stands at the end of a prompt that was cut.
function heldOf(ctx) {
  if (Array.isArray(ctx?.items)) return ctx.items;
  if (Array.isArray(ctx?.docs)) {
    const again = ctx.docs.every((d) => d.print) ? [] : remintDocs(ctx).docs;
    return [ctx.truth, ctx.docs.map((d, i) => [d.name, d.print ?? printOf(again[i].text)])];
  }
  if (ctx?.tokens && ctx.key) return [ctx.question, ctx.key, ctx.answer, ctx.print ?? printOf(logOf(ctx))];
  return null;
}
// The first rows kept their log, or the head of it, and it is not the one their seed mints today: theirs
// is what they searched.
function logOf(ctx) {
  const again = remintLog(ctx).text, kept = String(ctx.text ?? "").replace(/\n…\[context truncated in the record: \d+ characters in total\]$/, "");
  return again.startsWith(kept) ? again : kept;
}

// The user's later turns, where the task writes them down. One that reacts to the model's answer is
// another text for another answer, and says nothing about the question.
function laterTurns(row, spec) {
  const script = typeof spec.turns === "function" ? spec.turns(row.ctx ?? {}) : spec.turns ?? [];
  return script.map((turn, i) => (typeof turn === "function" ? "reacts" : anyId(row.dialogue?.[i + 1]?.user)));
}

// A row says which tools it was told of (`row.tools`) only since this file came. One that does not say was
// told of the task's tools as they read then, but for `calc`, the one tool whose text had changed before:
// until when, and its print. A tool reworded from now on needs an entry here too, for the rows that do
// not say (test/reference.test.js holds the prints of today).
const TOOLS_BEFORE = { calc: [["2026-09-10T08:16", "calc:1mhwzdh"], ["2026-12-23", "calc:1whv2nk"]] };
function toolsOf(row, spec) {
  if (Array.isArray(row.tools)) return row.tools;
  const today = toolPrints(typeof spec.tools === "function" ? spec.tools(row.ctx ?? {}) : spec.tools);
  return today.map((tool) => TOOLS_BEFORE[tool.split(":")[0]]?.find(([until]) => String(row.startedAt ?? "") < until)?.[1] ?? tool);
}

/**
 * What a row was asked, as two prints: `asked` — the system prompt with its schema, the prompt, the
 * user's scripted turns and what the webserver held for the trial — and `tools`, the tools it was told
 * of (empty: none). Two rows of one instance were asked the same thing when both agree. Null for a row
 * that cannot say: its text was compacted away, its task or mode is gone, or a harness arm ran it,
 * whose own prompt the row does not keep.
 *
 * Not in it: what a tool does with a call, and the limits a trial ran under.
 */
export function askedOf(row, task) {
  const spec = task?.[row?.mode];
  if (!spec || typeof row.prompt !== "string" || row.harness) return null;
  try {
    const tools = toolsOf(row, spec);
    return {
      asked: printOf(JSON.stringify(sorted([anyId(row.system), headOf(row.prompt), laterTurns(row, spec), heldOf(row.ctx)]))),
      tools: toolsPrint(tools),
    };
  } catch { return null; }
}
const toolsPrint = (tools) => (tools.length ? printOf(tools.join(" ")) : "");

/**
 * What today's bench would ask at one trial, as `askedOf` gives it. A task that needs the webserver to
 * be minted has its tools alone (`asked` null: not known here); null where nothing can be told (an
 * anchor set that is not in the cache, a task or mode that is gone).
 */
export async function askedToday({ task: name, mode, index, seed }) {
  const task = taskOrNull(name), spec = task?.[mode];
  if (!spec) return null;
  try {
    if (task.server) return { asked: null, tools: toolsPrint(toolPrints(typeof spec.tools === "function" ? spec.tools({}) : spec.tools)) };
    const ctx = typeof task.setup === "function" ? await task.setup({ mode, index, seed, client: {} }) : null;
    const text = (v) => (typeof v === "function" ? v(ctx ?? {}) : v);
    return askedOf({ mode, ctx, prompt: text(spec.prompt), system: buildSystemPrompt({ ...spec, system: text(spec.system) }, mode), tools: toolPrints(text(spec.tools)) }, task);
  } catch { return null; }
}

const taskOrNull = (name) => { try { return getTask(name); } catch { return null; } };

// ---- a row, cut down --------------------------------------------------------------------------------

// Answers are compared for being the same, so a long one is kept as its length and its print.
const ANSWER_MAX = 24;
const shortAnswer = (canon) => (typeof canon !== "string" ? null : canon.length <= ANSWER_MAX ? canon : `${canon.length}#${printOf(canon)}`);

// Who graded a judged task's rows of a run: the judge of its last re-score that had one, else the run's.
const judgeOf = (header) => header?.rescored?.findLast((note) => note.judge)?.judge ?? header?.config?.judge ?? null;

/**
 * A saved row as a comparison reads it, in the shape a frozen one is read back in. `header` is its
 * run's (config, versions). A row with no answer keeps its error and is asked nothing.
 */
export function slimRow(row, header = null) {
  const task = taskOrNull(row.task);
  const shown = row.error ? null : askedOf(row, task);
  const failure = row.correct || row.error || !task ? null : failureKindOf(row, failureOptsFrom(failureMetaOf([task]))(row));
  return {
    client: row.client, task: row.task, mode: row.mode, index: row.index,
    seed: row.seed ?? null, seeded: task?.seeded === true, source: task?.source ?? row.source ?? null,
    correct: !!row.correct, error: row.error ?? null, canon: row.error ? null : shortAnswer(row.canon),
    failure: failure ? [failure.kind, failure.detail].filter(Boolean).join("/") : null,
    tokens: row.usage?.total_tokens ?? null, cost: typeof row.cost?.usd === "number" ? row.cost.usd : null,
    asked: shown?.asked ?? null, tools: shown?.tools ?? null, judge: task?.eval?.needsJudge ? judgeOf(header) : null,
    runId: row.savedIn ?? row.runId ?? null, startedAt: row.startedAt ?? header?.createdAt ?? null,
  };
}

const cellKey = (r) => `${r.task}|${r.mode}|${r.index}`;
const byAge = (a, b) => String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? "")) || String(a.runId ?? "").localeCompare(String(b.runId ?? ""));

/**
 * One client's saved rows on an instance seed, cut down, oldest first, and what was left out with the
 * reason. `saved` is what `savedRowsOf` (cli-extra.js) gives: rows read one a trial with their fills.
 * On the seed means minted from it: a row says which seed its trial had. A scenario minted from a seed
 * of its own (restock, before it took the trial's) met another inventory under the same index.
 */
export function rowsOnSeed(saved, client, seed) {
  const rows = [], left = {};
  const leave = (why) => { left[why] = (left[why] ?? 0) + 1; };
  for (const r of saved.rows) {
    if (r.client !== client || Number(r.seed) !== seedFor(seed, r.task, r.index)) continue;
    const header = saved.headers.get(r.savedIn);
    if (header?.status === "running") { leave("of a run that is still going"); continue; }
    if (r.ctx?.seed !== undefined && r.ctx.seed !== null && Number(r.ctx.seed) !== Number(r.seed)) { leave("over an inventory minted from another seed than the trial's"); continue; }
    if (r.error) { rows.push(slimRow(r, header)); continue; }
    if (!taskOrNull(r.task)?.[r.mode]) { leave("of a task or mode the bench no longer has"); continue; }
    const slim = slimRow(r, header);
    if (!slim.asked) { leave(r.harness ? "of a harness arm, whose own prompt a row does not keep" : "that no longer say what was asked (compacted)"); continue; }
    rows.push(slim);
  }
  return { rows: rows.sort(byAge), left };
}

// ---- the walk of a gauge, as text ----------------------------------------------------------------------

// "5+ 5+ 6- 5+": the level of each trial and what came of it. A miss that gave no answer says why.
const MISS = { true: "t", writing: "w", reading: "r" }; // a timeout: `clockOf` in gauge.js
const MARK = { t: { timedOut: true }, w: { timedOut: "writing" }, r: { timedOut: "reading" }, m: { malformed: true } };
const walkText = (path) => path.map((s) => `${s.level}${s.correct ? "+" : s.timedOut ? MISS[s.timedOut] : s.malformed ? "m" : "-"}`).join(" ");
const walkPath = (text, ladder) => text.split(" ").filter(Boolean).map((step) => {
  const level = Number(step.slice(0, -1)), mark = step.at(-1);
  return { level, rung: ladder.indexOf(level), correct: mark === "+", ...MARK[mark] };
});

// ---- freezing -------------------------------------------------------------------------------------------

const orNothing = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(typeof v === "object" && !Object.keys(v).length)));
const stampOf = (v) => (v ? orNothing({ bench: v.bench, git: v.git, dirty: v.dirty || null, scorers: v.scorers }) : null);

// "1-4 7": trial indexes, in order.
const rangesOf = (list) => { const out = []; for (const n of list) { const last = out.at(-1); if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]); } return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(" "); };
const fromRanges = (text) => text.split(" ").flatMap((part) => { const [a, b = a] = part.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });

// The columns of one task × mode of one run, a value a trial, in the order of `trials`. A print that is
// the same for all of them is written once, a failure kind with the trials it is of, a cost in millionths
// of a dollar.
function columnsOf(rows) {
  const all = (key) => (rows.some((r) => r[key] !== null) ? rows.map((r) => r[key]) : null);
  const once = (key) => { const list = rows.map((r) => r[key]); return new Set(list).size > 1 ? list.map((p) => p || "-").join(" ") : list[0]; };
  const kinds = [...new Set(rows.map((r) => r.failure).filter(Boolean))].sort();
  return orNothing({
    trials: rangesOf(rows.map((r) => r.index)),
    right: rows.map((r) => (r.correct ? "1" : "0")).join(""),
    asked: once("asked"),
    tools: once("tools"),
    answers: all("canon"),
    failed: Object.fromEntries(kinds.map((kind) => [kind, rangesOf(rows.filter((r) => r.failure === kind).map((r) => r.index))])),
    tokens: all("tokens"),
    cost: all("cost")?.map((usd) => (usd === null ? null : Math.round(usd * 1e6))),
  });
}

const naturally = (a, b) => a.localeCompare(b, "en", { numeric: true });

/**
 * One client as the file holds it: the newest scored row of each trial on the seed, and the newest
 * walk of each family and mode that ended by itself (`walkEnded`). → { block, left, unanswered, walks,
 * cut }: the block (null when there is nothing to freeze), what was left out by reason, the trials that
 * have error rows only, by the kind of the last, and the walks that were cut short and so are not in
 * it. `now` and `by` say when this was frozen and by which code.
 */
export function freezeClient(saved, client, seed, { now = new Date(), by = null } = {}) {
  const { rows, left } = rowsOnSeed(saved, client, seed);
  const newest = new Map();
  for (const r of rows) if (!r.error) newest.set(cellKey(r), r);
  const unanswered = {};
  for (const [k, r] of new Map(rows.map((r) => [cellKey(r), r]))) if (!newest.has(k)) { const kind = rowErrorKind(r); unanswered[kind] = (unanswered[kind] ?? 0) + 1; }
  const runs = {};
  const runOf = (id) => {
    const h = saved.headers.get(id);
    return (runs[id] ??= {
      ...orNothing({ at: h?.createdAt, by: stampOf(h?.versions), scored: h?.rescored?.length ? orNothing({ at: h.rescored.at(-1).at, by: stampOf(h.rescored.at(-1).by) }) : null, params: h?.config?.modelParams }),
      walks: {}, rows: {},
    });
  };
  const cells = new Map();
  for (const r of [...newest.values()].sort((a, b) => a.index - b.index)) {
    const k = JSON.stringify([r.runId, `${r.task} ${r.mode}`]);
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(r);
  }
  for (const [k, cell] of cells) {
    const [id, name] = JSON.parse(k), run = runOf(id);
    if (cell[0].judge) run.judge = cell[0].judge;
    run.rows[name] = columnsOf(cell);
  }
  const mine = saved.gauges.filter((g) => g.client === client && g.gauge.instanceSeed === seed && saved.headers.get(g.runId)?.status !== "running");
  const cut = [];
  let walks = 0;
  for (const mode of [...new Set(mine.map((g) => g.gauge.mode))].sort()) {
    for (const [family, r] of Object.entries(newestReadings(mine, { client, mode }))) {
      if (!walkEnded(r)) { cut.push(`${family} ${mode}`); continue; }
      const run = runOf(r.runId);
      run.gauge = orNothing({ mode, settings: mine.find((g) => g.runId === r.runId).gauge.settings, limit: r.limit });
      run.walks[family] = orNothing({ ladder: r.ladder, path: walkText(r.path), stopped: r.stopped, refused: r.refused, lost: r.lost || null, flagged: r.flagged || null, leftOut: r.leftOut || null });
      walks += 1;
    }
  }
  const ordered = (o) => Object.fromEntries(Object.keys(o).sort(naturally).map((k) => [k, o[k]]));
  for (const id of Object.keys(runs)) runs[id] = orNothing({ ...runs[id], walks: ordered(runs[id].walks), rows: ordered(runs[id].rows) });
  return { block: Object.keys(runs).length ? { frozen: orNothing({ at: now.toISOString(), by: stampOf(by) }), runs: ordered(runs) } : null, left, unanswered, walks, cut };
}

// ---- the file ----------------------------------------------------------------------------------------------

export const referenceDir = () => process.env.REFERENCE_DIR || join(PROJECT_ROOT, "models", "reference");
export const referencePath = (seed) => join(referenceDir(), `${seed}.json`);
export const emptyReference = (seed) => ({ format: FORMAT, instanceSeed: seed, clients: {} });

/** The frozen files there are, by seed. */
export function referenceFiles(dir = referenceDir()) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((f) => join(dir, f));
}

/** A frozen file. One that is no such file is an error that says why, never an empty one. */
export function loadReference(path) {
  let file;
  try { file = JSON.parse(readFileSync(path, "utf8")); } catch (err) { throw new Error(err?.code === "ENOENT" ? `no such file: ${path}` : `${path} cannot be read: ${err.message}`); }
  if (!Number.isInteger(file?.instanceSeed) || !file.clients || typeof file.clients !== "object") throw new Error(`${path} is not a file of reference rows (no instanceSeed and clients in it)`);
  if (file.format !== FORMAT) throw new Error(`${path} is in format ${file.format}, and this bench reads ${FORMAT}: move it away and freeze the models again`);
  const broken = Object.keys(file.clients).filter((name) => !file.clients[name]?.frozen || !file.clients[name].runs);
  if (broken.length) throw new Error(`${path} is damaged: ${broken.join(", ")} has no runs in it — take it from git again, or move it away and freeze the models again`);
  return file;
}

// A block a level down to the run's tasks and walks, and one line for each of those: a cell that moved
// is one changed line.
const BLOCKS = new Set(["", "clients", "client", "runs", "run", "walks", "rows"]);
const INSIDE = { "": (k) => (k === "clients" ? "clients" : "leaf"), clients: () => "client", client: (k) => (k === "runs" ? "runs" : "leaf"), runs: () => "run", run: (k) => (k === "walks" || k === "rows" ? k : "leaf"), walks: () => "leaf", rows: () => "leaf" };
function textOf(value, kind, pad) {
  if (!BLOCKS.has(kind)) return JSON.stringify(value);
  const lines = Object.entries(value).map(([k, v]) => `${pad} ${JSON.stringify(k)}: ${textOf(v, INSIDE[kind](k), `${pad} `)}`);
  return lines.length ? `{\n${lines.join(",\n")}\n${pad}}` : "{}";
}
export const referenceText = (file) => `${textOf({ ...file, clients: Object.fromEntries(Object.keys(file.clients).sort(naturally).map((k) => [k, file.clients[k]])) }, "", "")}\n`;

export function saveReference(path, file) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, referenceText(file));
}

// ---- reading it ----------------------------------------------------------------------------------------------

/**
 * A frozen client: its rows in `slimRow`'s shape and its walks as `newestReadings` takes them, so
 * everything that compares saved rows and gauges compares these.
 */
export function thaw(file, client) {
  const { frozen, runs } = file.clients[client];
  const rows = [], gauges = [];
  for (const [runId, run] of Object.entries(runs)) {
    for (const [name, c] of Object.entries(run.rows ?? {})) {
      const [task, mode] = name.split(" "), known = taskOrNull(task);
      const each = (text) => { const list = String(text ?? "").split(" "); return (i) => (list.length > 1 ? list[i] : list[0]).replace(/^-$/, ""); };
      const asked = each(c.asked), tools = each(c.tools);
      const failure = new Map(Object.entries(c.failed ?? {}).flatMap(([kind, trials]) => fromRanges(trials).map((index) => [index, kind])));
      fromRanges(c.trials).forEach((index, i) => rows.push({
        client, task, mode, index, seed: seedFor(file.instanceSeed, task, index), seeded: known?.seeded === true, source: known?.source ?? null,
        correct: c.right[i] === "1", error: null, canon: c.answers?.[i] ?? null, failure: failure.get(index) ?? null,
        tokens: c.tokens?.[i] ?? null, cost: typeof c.cost?.[i] === "number" ? c.cost[i] / 1e6 : null,
        asked: asked(i), tools: tools(i), judge: known?.eval?.needsJudge ? run.judge ?? null : null,
        runId, startedAt: run.at ?? null,
      }));
    }
    if (run.gauge) {
      const byFamily = Object.fromEntries(Object.entries(run.walks ?? {}).map(([family, w]) => [family, { family, mode: run.gauge.mode, ladder: w.ladder, path: walkPath(w.path, w.ladder), stopped: w.stopped, lost: w.lost ?? 0, ...(w.flagged ? { flagged: w.flagged } : {}), ...(w.leftOut ? { leftOut: w.leftOut } : {}), ...(w.refused ? { refused: w.refused } : {}) }]));
      gauges.push({ runId, createdAt: run.at ?? null, client, params: run.params ?? {}, limit: run.gauge.limit ?? null, gauge: { client, mode: run.gauge.mode, instanceSeed: file.instanceSeed, settings: run.gauge.settings ?? {}, byFamily } });
    }
  }
  return { client, seed: file.instanceSeed, frozen, runs, rows, gauges };
}

/** The frozen client a name means — its id, or its model without the provider where only one has it — or an error that says what is frozen. */
export function frozenClient(names, asked) {
  const list = [...new Set(names)];
  if (list.includes(asked)) return asked;
  const same = list.filter((n) => n.slice(n.indexOf(":") + 1) === asked);
  if (same.length === 1) return same[0];
  throw new Error(same.length ? `"${asked}" is frozen for ${same.join(" and ")}: name one` : `"${asked}" is not frozen — frozen: ${list.join(", ") || "nothing"}`);
}

// ---- pairing ---------------------------------------------------------------------------------------------------

/** Why two scored rows of one trial are not a pair, or null when they are: they were asked the same thing, and graded alike. */
export function apart(a, b) {
  if (a.asked === null || b.asked === null) return "where a row does not say what it was asked (compacted, or a harness arm's)";
  if (a.asked !== b.asked) return "asked in other words, or over other material";
  if (a.tools !== b.tools) return "given tools that were described otherwise";
  if (a.judge !== b.judge) return "graded by another judge";
  return null;
}

/**
 * A frozen client's rows and a live one's, ready for `compareRows`: `a` and `b` with one row a trial,
 * the live side's the newest that was asked what the frozen one was. A trial where none was is out of
 * both and in `aside`: { task, why, frozenAt, at } each. An error row stands only where nothing was scored.
 */
export function pairable(frozen, live) {
  const byTrial = new Map();
  for (const r of live) { const k = cellKey(r); if (!byTrial.has(k)) byTrial.set(k, []); byTrial.get(k).push(r); }
  const a = [], b = [], aside = [];
  const met = new Set();
  for (const f of frozen) {
    const mine = byTrial.get(cellKey(f)) ?? [], scored = mine.filter((r) => !r.error);
    met.add(cellKey(f));
    const same = scored.findLast((r) => !apart(f, r));
    if (!same && scored.length) { const r = scored.at(-1); aside.push({ task: f.task, why: apart(f, r), frozenAt: f.startedAt, at: r.startedAt }); continue; }
    a.push(f);
    if (mine.length) b.push(same ?? mine.at(-1));
  }
  for (const [k, mine] of byTrial) if (!met.has(k)) b.push(mine.findLast((r) => !r.error) ?? mine.at(-1));
  return { a, b, aside };
}

// ---- how old it is ----------------------------------------------------------------------------------------------

/**
 * The frozen rows that were asked what the bench no longer asks: `rows` are every client's, thawed.
 * Known where today's bench can mint the question here (`askedToday`), and otherwise from the file
 * itself: the newest row of a trial says what its question became, and a row of the same task and mode
 * no younger than one found old is old with it. So where the file holds no newer row, a change is not
 * seen: → { old: the rows, unsure: how many of the others are held against the file alone }.
 */
export async function outdated(rows) {
  const today = new Map(), newest = new Map(), oldSince = new Map(), known = new Set();
  for (const r of [...rows].sort(byAge)) newest.set(cellKey(r), r);
  for (const [k, r] of newest) { const now = await askedToday(r); if (now?.asked) known.add(k); today.set(k, { asked: now?.asked ?? r.asked, tools: now?.tools ?? r.tools }); }
  const moved = (r) => { const now = today.get(cellKey(r)); return now.asked !== r.asked || now.tools !== r.tools; };
  const cell = (r) => `${r.task}|${r.mode}`;
  for (const r of rows) if (!known.has(cellKey(r)) && moved(r) && !(oldSince.get(cell(r)) >= r.startedAt)) oldSince.set(cell(r), r.startedAt);
  const old = rows.filter((r) => moved(r) || (!known.has(cellKey(r)) && r.startedAt <= (oldSince.get(cell(r)) ?? "")));
  return { old, unsure: rows.filter((r) => !known.has(cellKey(r))).length - old.filter((r) => !known.has(cellKey(r))).length };
}

/**
 * One frozen client against the saved runs its rows came from: `runOf(id)` gives a run's own rows and
 * walks today — { rows: slim, walks: { family: walk } } — or null when the machine does not have it.
 * A row that was compacted since still has its verdict, and that is all it is held to.
 * → { checked, unseen, differ: [text] }.
 */
export function checkFrozen(ref, runOf) {
  const differ = [];
  let checked = 0, unseen = 0;
  for (const [id, run] of Object.entries(ref.runs)) {
    const mine = ref.rows.filter((r) => r.runId === id), walks = Object.entries(run.walks ?? {});
    const now = runOf(id);
    if (!now) { unseen += mine.length + walks.length; continue; }
    const at = new Map(now.rows.map((r) => [cellKey(r), r]));
    for (const f of mine) {
      const r = at.get(cellKey(f)), name = `${f.task} · ${f.mode} · #${f.index} (${id})`;
      checked += 1;
      if (!r || r.error) { differ.push(`${name}: the run has no scored row for it any more`); continue; }
      if (r.correct !== f.correct) { differ.push(`${name}: frozen as a ${f.correct ? "pass" : "fail"}, now a ${r.correct ? "pass" : "fail"}`); continue; }
      const other = [r.canon !== f.canon ? "its answer reads otherwise" : "", r.failure !== f.failure ? `it fails by ${r.failure ?? "nothing"}, not ${f.failure ?? "nothing"}` : "", r.asked !== null && apart(f, r) ? `its question reads otherwise (${apart(f, r)})` : ""].filter(Boolean);
      if (other.length) differ.push(`${name}: ${other.join("; ")}`);
    }
    for (const [family, w] of walks) {
      checked += 1;
      const r = now.walks[family], path = r?.path ? walkText(r.path) : null;
      if (path !== w.path || r.stopped !== w.stopped) differ.push(`${family} · ${run.gauge.mode} gauge (${id}): ${path ? `walked "${w.path}" as frozen, "${path}" now` : "the run has no such walk any more"}`);
    }
  }
  return { checked, unseen, differ };
}

/** What a second freeze of a client changed, against its first: counts, and the verdicts that moved by name. */
export function changesOf(before, after) {
  const old = new Map(before.rows.map((r) => [cellKey(r), r])), now = new Map(after.rows.map((r) => [cellKey(r), r]));
  const kept = [...now].filter(([k]) => old.has(k)).map(([k, r]) => [old.get(k), r]);
  const walksOf = (ref) => new Map(Object.values(ref.runs).flatMap((run) => Object.entries(run.walks ?? {}).map(([family, w]) => [`${family} ${run.gauge.mode}`, w.path])));
  const was = walksOf(before), is = walksOf(after);
  return {
    added: now.size - kept.length, dropped: old.size - kept.length,
    flips: kept.filter(([a, b]) => a.correct !== b.correct).map(([a, b]) => `${a.task} · ${a.mode} · #${a.index}: ${a.correct ? "pass → fail" : "fail → pass"}${a.runId === b.runId ? "" : ` (${b.runId} in place of ${a.runId})`}`),
    newer: kept.filter(([a, b]) => a.runId !== b.runId).length,
    otherwise: kept.filter(([a, b]) => a.correct === b.correct && a.runId === b.runId && (a.canon !== b.canon || a.failure !== b.failure || apart(a, b))).length,
    walks: [...new Set([...was.keys(), ...is.keys()])].filter((k) => was.get(k) !== is.get(k)).sort(naturally),
  };
}
