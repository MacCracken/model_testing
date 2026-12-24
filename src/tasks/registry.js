// Task registry: imports task definitions and exposes them in a uniform shape.
//
// Each task provides:
//   - name / category / description
//   - noHarness: { prompt }                                  // raw free-form call
//   - harness:   { system, prompt, tools, schema }           // structured call
//   - optionally schemaOnly / toolOnly specs for the two decomposition axes
//   - eval: { ground, scoreHarness, scoreNoHarness }
//
// `ground` is a function of the trial ({ mode, toolCalls, toolResults, structured, answerText }),
// called after the model answers, or a constant for tasks with fixed truth.

import { MODE_NAMES } from "../runner.js";
import { PERTURB_KINDS } from "../perturb.js";
import { toolModesOf, groundedIn } from "../failures.js";
import { task as healthTask } from "./health.js";
import { task as helloTask } from "./hello.js";
import { task as reasonTask } from "./reason.js";
import { task as lookupTask } from "./lookup.js";
import { task as regexTask } from "./regex.js";
import { task as chainTask } from "./chain.js";
import { task as transformTask } from "./transform.js";
import { task as explainTask } from "./explain.js";
import { restockTasks, makeRestock } from "./restock.js";
import { wordmathTasks, makeWordmath } from "./wordmath.js";
import { convertTasks } from "./convert.js";
import { lineupTasks, makeLineup } from "./lineup.js";
import { codeTasks } from "./code.js";
import { toolpickTasks } from "./toolpick.js";
import { datecalcTasks } from "./datecalc.js";
import { logicgridTasks } from "./logicgrid.js";
import { tallyTasks, makeTally } from "./tally.js";
import { fanoutTasks, makeFanout } from "./fanout.js";
import { followTasks, makeFollow } from "./follow.js";
import { task as norelevantTask } from "./norelevant.js";
import { needleTasks, needlehopTasks, makeNeedle } from "./needle.js";
import { extractTasks } from "./extract.js";
import { dialogueTasks } from "./dialogue.js";
import { clarifyTasks, makeClarify } from "./clarify.js";
import { task as nearmissTask } from "./nearmiss.js";
import { pagedTasks, makePaged } from "./paged.js";
import { task as typedTask } from "./typed.js";
import { publicTasks } from "./public.js";

export const tasks = [
  healthTask, helloTask, reasonTask, lookupTask, regexTask, chainTask, transformTask, explainTask,
  ...restockTasks, ...wordmathTasks, ...convertTasks, ...datecalcTasks, ...logicgridTasks, ...lineupTasks, ...tallyTasks, ...codeTasks,
  ...fanoutTasks, ...followTasks, ...toolpickTasks, norelevantTask, ...needleTasks, ...needlehopTasks, ...extractTasks, ...dialogueTasks, ...clarifyTasks,
  nearmissTask, ...pagedTasks, typedTask,
  ...publicTasks,
];

// ---- families and open levels ----------------------------------------------------------------
//
// A family with a numeric knob is a factory registered at a few levels (`[3, 6, 12, 30].map(make)`);
// the levels in between and beyond are the same factory at another number. `getTask` mints
// `<family><level>` on demand within the range the family declares here, so `wordmath9`,
// `restock20`, `follow10` or `needle64k` run, replay, re-score and index like any task and pool
// into the family's curve through `family` / `level`. The registered levels stay what `--task all`,
// the suites and the gates list; a minted task is named, never implied. Ranges are what the
// generator or the webserver can mint (a scenario holds at most 60 items, 30 of them low; lineup
// draws from eight names and enumerates orders; a fanout or a chain runs inside a 20-item
// scenario). `ladder` is what a gauge's staircase climbs: the registered levels and the steps
// between them. The tiered families (code, convert, datecalc, extract, dialogue, toolpick) are
// hand-built levels, not a knob: their ladder is their registered levels and nothing else mints.
//
// A range starts where the family's question is well posed, not where the factory stops throwing.
// tally asks about a region drawn apart from the rows: with five rows about one question in seventeen
// is about a region with no ticket in it, and with ten about one in seventy-five (scored against
// 0, so "there are none" is a miss); at twenty it is under two in a thousand, which is where the registered
// levels start and so where the range and the ladder do. follow's unanswerable variant cuts a
// pointer before the last hop, and a one-hop chain has none to cut — the landing item stays the
// answer and the honest answer would be scored a fabrication — so a chain is two hops or more.
//
// `gauge` is what a staircase needs to know about a family whose task reads the trial index.
// needle picks its question kind from it ((index − 1) % 3: the planted line, the CRITICAL hosts,
// the ERROR count), which over a matrix's six trials covers each kind twice — but a staircase
// numbers a level's visits 1, 2, 3 …, so every climb would ask "single, multi" on each rung and
// meet the count only on a third visit: the walk would follow the kind of question, not the size
// of the log. `index(visit)` gives the trial index of the n-th visit — every third one, so every
// visit asks the first kind, and trial n is still the instance a matrix run meets at that index —
// and `asks` says so wherever the reading is printed.
const OPEN = {
  wordmath: { make: makeWordmath, min: 1, max: 12, ladder: [2, 3, 4, 5, 6, 8, 10, 12] },
  tally: { make: makeTally, min: 20, max: 300, ladder: [20, 40, 60, 100, 150, 200] },
  lineup: { make: makeLineup, min: 4, max: 7, ladder: [4, 5, 6, 7] },
  restock: { make: makeRestock, min: 1, max: 30, ladder: [3, 4, 6, 8, 12, 16, 20, 30] },
  fanout: { make: makeFanout, min: 2, max: 16, ladder: [2, 4, 6, 8, 12, 16] },
  follow: { make: makeFollow, min: 2, max: 16, ladder: [2, 3, 4, 6, 8, 10, 12] },
  paged: { make: makePaged, min: 2, max: 7, ladder: [2, 3, 4, 5, 6, 7] },
  clarify: { make: makeClarify, min: 2, max: 6, ladder: [2, 3, 4, 5, 6] },
  // The needle families are sized in tokens and named in thousands: needle64k is 64 000 tokens.
  needle: {
    make: (t) => makeNeedle(t, `${t / 1000}k`), min: 2000, max: 400000, unit: 1000, suffix: "k", ladder: [4000, 8000, 16000, 32000, 64000, 100000],
    gauge: { index: (visit) => 3 * visit - 2, asks: "one kind of question at every trial: the latency recorded for one planted request (trial indexes 1, 4, 7 … — the other two kinds, the CRITICAL hosts and the ERROR count, are not walked)" },
  },
  needlehop: { make: (t) => makeNeedle(t, `${t / 1000}k`, { hop: true }), min: 2000, max: 400000, unit: 1000, suffix: "k", ladder: [4000, 8000, 16000, 32000, 64000, 100000] },
};

const registered = new Map(tasks.map((t) => [t.name, t]));
const minted = new Map(); // name → task, so a minted level is one object for the whole process

const nameOf = (family, level) => { const o = OPEN[family]; return `${family}${o?.suffix ? `${level / o.unit}${o.suffix}` : level}`; };

// `wordmath9` → { family: "wordmath", level: 9 }; `needle64k` → { family: "needle", level: 64000 }.
// Null when the name is not a family and a number. The longest family name wins (needlehop over needle).
function parseLevelName(name) {
  const m = /^([a-z]+?)(\d+)(k?)$/.exec(String(name));
  if (!m) return null;
  const family = Object.keys(OPEN).filter((f) => String(name).startsWith(f) && /^\d+k?$/.test(String(name).slice(f.length))).sort((a, b) => b.length - a.length)[0];
  if (!family) return null;
  const o = OPEN[family];
  const digits = String(name).slice(family.length);
  if (!!o.suffix !== digits.endsWith("k")) return { family, level: null, why: o.suffix ? `sizes are named in thousands of tokens, e.g. ${nameOf(family, o.ladder[0])}` : `levels are plain numbers, e.g. ${nameOf(family, o.ladder[0])}` };
  return { family, level: Number.parseInt(digits, 10) * (o.unit ?? 1) };
}

const rangeText = (family) => { const o = OPEN[family]; return `${nameOf(family, o.min)} to ${nameOf(family, o.max)}`; };

export function getTask(name) {
  const t = registered.get(name) ?? minted.get(name);
  if (t) return t;
  const parsed = parseLevelName(name);
  if (!parsed) throw new Error(`unknown task: ${name}`);
  const o = OPEN[parsed.family];
  if (parsed.level === null) throw new Error(`unknown task: ${name} — ${parsed.family} ${parsed.why}`);
  if (!Number.isInteger(parsed.level) || parsed.level < o.min || parsed.level > o.max) throw new Error(`unknown task: ${name} — ${parsed.family} mints ${rangeText(parsed.family)}`);
  const task = o.make(parsed.level);
  // The factory names its task; a name that would not round-trip is a level this family cannot spell.
  if (task.name !== name) throw new Error(`unknown task: ${name} — did you mean ${task.name}?`);
  minted.set(name, task);
  return task;
}

/**
 * Every family with a level: its registered levels, the ladder a gauge climbs, whether other
 * levels mint on demand (`open`, with `min` / `max`), and `taskFor(level)` — the task at a level.
 * `indexFor(visit)` is the trial index a gauge gives the n-th visit of a level (the visit itself,
 * but for a family that declares a rule) and `asks` what that rule makes every trial ask, or null.
 */
export function families() {
  const out = [];
  for (const family of [...new Set(tasks.filter((t) => t.family).map((t) => t.family))]) {
    const own = tasks.filter((t) => t.family === family).sort((a, b) => a.level - b.level);
    const levels = own.map((t) => t.level);
    const o = OPEN[family] ?? null;
    const ladder = o ? [...new Set([...o.ladder, ...levels])].sort((a, b) => a - b) : levels;
    out.push({
      family, levels, ladder, open: !!o, min: o?.min ?? levels[0], max: o?.max ?? levels.at(-1),
      indexFor: (visit) => o?.gauge?.index?.(visit) ?? visit, asks: o?.gauge?.asks ?? null,
      nameOf: (level) => (o ? nameOf(family, level) : own.find((t) => t.level === level)?.name ?? `${family}${level}`),
      taskFor: (level) => {
        const reg = own.find((t) => t.level === level);
        if (reg) return reg;
        if (!o) throw new Error(`${family} has no level ${level} — its levels are ${levels.join(", ")}`);
        return getTask(nameOf(family, level));
      },
    });
  }
  return out;
}

// A task by name, or null — for names read out of saved rows, where an unknown one is not an error.
function known(name) {
  try { return getTask(name); } catch { return null; }
}

/**
 * Task name → capability tags, for every registered task and for the `names` given (the tasks of
 * a run or of indexed rows, where a minted level may appear). A name nothing resolves is left out.
 */
export function capabilityMap(names = []) {
  const out = Object.fromEntries(tasks.map((t) => [t.name, t.capabilities ?? []]));
  for (const n of names) if (!(n in out)) { const t = known(n); if (t) out[n] = t.capabilities ?? []; }
  return out;
}

/** Task name → { family, level }, for every registered task with a family and for the `names` given. */
export function levelMap(names = []) {
  const out = Object.fromEntries(tasks.filter((t) => t.family).map((t) => [t.name, { family: t.family, level: t.level }]));
  for (const n of names) if (!(n in out)) { const t = known(n); if (t?.family) out[n] = { family: t.family, level: t.level }; }
  return out;
}

/** Task name → true when the task mints its instance from the trial seed (rows saved before `seeded` was recorded). */
export function seededMap(names = []) {
  const out = Object.fromEntries(tasks.map((t) => [t.name, t.seeded === true]));
  for (const n of names) if (!(n in out)) { const t = known(n); if (t) out[n] = t.seeded === true; }
  return out;
}

// What the UI and `cli list` show. `modes` is the subset of MODE_NAMES the task actually declares
// a spec for — the runner skips any other (task, mode) pair rather than scoring it as an error.
export function listTasks() {
  return tasks.map(describeTask);
}

/** The listing entry of any task by name — a registered one or a minted level — or null. */
export function taskInfo(name) {
  const t = known(name);
  return t ? describeTask(t) : null;
}

function describeTask(t) {
  const open = t.family ? OPEN[t.family] ?? null : null;
  return ({
    name: t.name,
    category: t.category,
    description: t.description ?? "",
    modes: MODE_NAMES.filter((m) => !!t[m]),
    // Tools may depend on the trial's context (restock adds distractor tools under that stress profile).
    tools: (typeof t.harness?.tools === "function" ? t.harness.tools({}) : t.harness?.tools ?? []).map((tool) => tool.name),
    needsJudge: !!t.eval?.needsJudge,
    skill: t.skill ?? t.name, // the playbook name a @skill variant looks for under skills/
    capabilities: t.capabilities ?? [], // what the task measures, for the scorecard
    family: t.family ?? null, // the difficulty family (restock, wordmath, …) and this task's knob value
    level: t.level ?? null,
    // The treatments the task supports: the modes its abstain variant means something in (null
    // when it has no unanswerable variant) and the perturbation kinds its hook can do.
    abstain: typeof t.unanswerable === "function" ? (Array.isArray(t.abstainModes) ? t.abstainModes : MODE_NAMES.filter((m) => !!t[m])) : null,
    perturbs: typeof t.perturb === "function" ? (Array.isArray(t.perturbs) ? t.perturbs : PERTURB_KINDS) : null,
    source: t.source ?? null, // "public" for an anchor set, with the caveat it carries
    caveat: t.caveat ?? null,
    generated: typeof t.setup === "function" && !!t.seeded,
    multiTurn: !!t.multiTurn, // the user's later turns are scripted; arms are skipped
    server: !!t.server, // runs against the webserver: a run checks it is up before it starts
    // The modes whose spec carries tools, and the modes the truth is out of reach in (a tool task
    // on the webserver run without its tools) — what the failure kinds read (failures.js).
    toolModes: toolModesOf(t),
    ungrounded: MODE_NAMES.filter((m) => t[m] && groundedIn(t, m) === false),
    // A family whose other levels mint on demand: the range `<family><level>` resolves in.
    range: open ? { min: open.min, max: open.max, example: nameOf(t.family, open.ladder.find((l) => !tasks.some((x) => x.family === t.family && x.level === l)) ?? open.max) } : null,
    registered: registered.has(t.name),
  });
}
