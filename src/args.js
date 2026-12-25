// Shared argument parser for the bench/aggregate/serve CLIs and every `cli` subcommand.
//
// What the parser cannot place is an error that names it, never a token set aside: an unknown flag,
// a `--flag=value`, a flag with no value after it, a number that is not one. `--task=health
// --clients=local:x` used to parse to nothing at all, and the run went to every task on the default
// hosted client. A command also says which flags it reads (`allow`, by key) and how many positional
// arguments it takes, so a flag of another command — `--client` where bench reads `--clients` — is
// refused too, instead of being parsed and never looked at.

const text = "text", flag = "flag", list = "list";
const int = (min = null, max = null) => ({ int: true, min, max });

// flag → [key on the result, kind]. A kind is `flag` (no value), `text`, `list` (repeatable), a
// number rule ({ int, min, max, above }) or `seconds` (a comma-separated list of waits).
//
// A run's two limits are here for `gauge` too, which reads its own flags (`flagNumber`).
// `--timeout` ends at a day: a timer takes no more than 24 days of milliseconds, and one handed more
// fires at once — a limit written in the wrong unit would time out every request it was meant to spare.
const FLAGS = {
  "--task": ["task", text], "--tasks": ["task", text],
  "--mode": ["mode", text], "--modes": ["mode", text],
  "--provider": ["provider", text],
  "--model": ["model", text],
  "--clients": ["clients", text],
  "--count": ["count", int(1)],
  "--parallel": ["parallel", int(1)],
  "--instance-seed": ["instanceSeed", int()],
  "--port": ["port", int(0, 65535)],
  "--host": ["host", text],
  "--open": ["open", flag],
  "--json": ["json", flag],
  "--no-save": ["noSave", flag],
  "--table": ["table", flag],
  "--temperature": ["temperature", {}],
  "--seed": ["seed", int()],
  "--model-param": ["modelParam", list],
  "--judge": ["judge", text],
  "--full": ["full", flag],
  "--older-than": ["olderThan", { min: 0 }],
  "--yes": ["yes", flag],
  "--sql": ["sql", text],
  "--limit": ["limit", int(1)],
  "--q": ["q", text],
  "--since": ["since", text],
  "--client": ["client", text],
  "--a": ["a", text],
  "--b": ["b", text],
  "--parent": ["parent", flag],
  // The other side of a comparison (`reference compare`, `suite focus`), and a file of frozen reference rows to read.
  "--against": ["against", text],
  "--file": ["file", text],
  "--capability": ["capability", text],
  "--cells": ["cells", flag],
  "--out": ["out", text],
  "--replay": ["replay", text],
  "--trial": ["trial", int(1)],
  "--rows": ["rows", flag],
  "--jsonl": ["jsonl", flag],
  "--all": ["all", flag],
  "--gate": ["gate", list],
  "--gates": ["gates", text],
  "--time-box": ["timeBox", { above: 0 }],
  // This run's time limit, in seconds: of one request for a model client, of one trial for an arm.
  "--timeout": ["timeout", { above: 0, max: 86_400 }],
  // What this run may cost, in the currency of its clients' price entries (prices.js).
  "--max-cost": ["maxCost", { above: 0 }],
  "--strict": ["strict", flag],
  "--min-trials": ["minTrials", int(1)],
  "--svg": ["svg", text],
  "--family": ["family", text],
  "--format": ["format", text],
  "--webhook": ["webhook", text],
  "--fail": ["fail", flag],
  "--graph": ["graph", flag],
  "--effort": ["effort", text],
  "--by": ["by", text],
  "--over-time": ["overTime", flag],
  "--reprice": ["reprice", flag],
  // A run asks its endpoints first and stops on one that stays down (see preflight.js).
  "--no-preflight": ["noPreflight", flag],
  "--endpoint-waits": ["endpointWaits", "seconds"],
  // A replay of only a run's holes (the rows that errored and the trials that never started);
  // the coverage table over the index and the commands that fill it.
  "--holes": ["holes", flag], "--errors": ["holes", flag],
  "--min": ["min", int(1)],
  "--fill": ["fill", flag],
  // A client named on the command line that does not resolve stops the run; this runs without it.
  "--skip-missing": ["skipMissing", flag],
  // What `suite focus` plans with (focus.js), beside --against: the families, the trials a family gets,
  // the minutes they are scaled to; and its plan without the run.
  "--families": ["families", text],
  "--trials": ["trials", int(2)],
  "--budget": ["budget", { above: 0 }],
  "--dry-run": ["dryRun", flag],
  // CSV cells as recorded, without the apostrophe that keeps a spreadsheet from reading a formula.
  "--raw": ["raw", flag],
  // A saved run read together with its fills, as the one measurement they are.
  "--with-fills": ["withFills", flag],
};

export const KNOWN_FLAGS = Object.keys(FLAGS);
const KNOWN_KEYS = new Set(Object.values(FLAGS).map(([key]) => key));

/** How many letters have to be added, dropped or changed to make one word the other. */
export function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

// The flag someone most likely meant: one the typed flag extends or abbreviates, else one within
// two edits.
function nearest(typed, candidates) {
  const scored = candidates
    .filter((c) => c !== typed)
    .map((c) => ({ c, d: c.startsWith(typed) || typed.startsWith(c) ? 0.5 : editDistance(typed, c) }))
    .filter((x) => x.d <= 2)
    .sort((x, y) => x.d - y.d);
  return scored[0]?.c ?? null;
}

function numberProblem(name, raw, rule) {
  const n = Number(raw);
  const whole = rule.int ? "a whole number" : "a number";
  const range = rule.above !== undefined ? ` above ${rule.above}${rule.max === undefined ? "" : `, at most ${rule.max}`}` : rule.min !== null && rule.min !== undefined ? (rule.max !== null && rule.max !== undefined ? ` from ${rule.min} to ${rule.max}` : ` of ${rule.min} or more`) : "";
  const ok = String(raw).trim() !== "" && Number.isFinite(n)
    && (!rule.int || Number.isInteger(n))
    && (rule.above === undefined || n > rule.above)
    && (rule.min === null || rule.min === undefined || n >= rule.min)
    && (rule.max === null || rule.max === undefined || n <= rule.max);
  return ok ? null : `${name} takes ${whole}${range}, got "${raw}"`;
}

/** One number flag's value under its rule above, for a command that reads its own flags. Throws what `parseArgs` would say, of `as` where the value came under another name (a field of the page). */
export function flagNumber(name, raw, { as = name } = {}) {
  const bad = numberProblem(as, raw, FLAGS[name][1]);
  if (bad) throw new Error(bad);
  return Number(raw);
}

/**
 * Parse an argv into { _: [positionals], <key>: value… }. Throws one Error naming every problem.
 *   allow        the keys this command reads (null: any known flag)
 *   positionals  how many positional arguments it takes (default: any number)
 *   command      its name, for the messages
 */
export function parseArgs(argv, { allow = null, positionals = Infinity, command = null } = {}) {
  // A key in `allow` that no flag sets is a slip in the command, not in what was typed.
  for (const key of allow ?? []) if (!KNOWN_KEYS.has(key)) throw new Error(`parseArgs: no flag sets "${key}"${command ? ` (allow list of ${command})` : ""}`);
  const args = { _: [] };
  const problems = [];
  const allowed = (name) => !allow || allow.includes(FLAGS[name][0]);
  const usable = KNOWN_FLAGS.filter(allowed);
  const hint = (name) => { const n = nearest(name, usable); return n ? ` — did you mean ${n}?` : ""; };
  const here = command ? ` of ${command}` : "";
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (!a.startsWith("--")) { args._.push(a); continue; }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    const known = Object.hasOwn(FLAGS, name) ? FLAGS[name] : null;
    if (!known) { problems.push(`unknown flag ${name}${hint(name)}`); continue; }
    if (!allowed(name)) { problems.push(`${name} is not a flag${here}${hint(name)}`); if (known[1] !== flag && eq === -1 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith("--")) i++; continue; }
    const [key, kind] = known;
    if (eq !== -1) { problems.push(kind === flag ? `${name} takes no value (got "${a}")` : `${a}: write it as "${name} ${a.slice(eq + 1)}"`); continue; }
    if (kind === flag) { args[key] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith("--") || String(value).trim() === "") {
      problems.push(`${name} needs a value`);
      if (value !== undefined && String(value).trim() === "") i++;
      continue;
    }
    i++;
    if (kind === text) args[key] = value;
    else if (kind === list) (args[key] ??= []).push(value);
    else if (kind === "seconds") {
      const waits = String(value).split(",").map((s) => s.trim());
      if (waits.some((s) => s === "" || !Number.isFinite(Number(s)) || Number(s) < 0)) problems.push(`${name} takes seconds separated by commas (30,120,300), got "${value}"`);
      else args[key] = waits.map(Number);
    } else {
      const bad = numberProblem(name, value, kind);
      if (bad) problems.push(bad);
      else args[key] = Number(value);
    }
  }
  if (args._.length > positionals) {
    const extra = args._.slice(positionals);
    problems.push(`unexpected argument${extra.length === 1 ? "" : "s"} ${extra.map((x) => `"${x}"`).join(" ")}${positionals === 0 ? ` — ${command ?? "this command"} takes flags only` : ""}`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  return args;
}
