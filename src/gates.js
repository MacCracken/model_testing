// gates.js — thresholds a run must clear, with exit codes: the CI half of the own-model workflow.
//
// A gate names what to measure (a capability, a task, a family level, a whole mode, the error rows,
// the index's regression flags, a family's breaking point), the mode to read it in, and the bar.
// Verdicts follow the bench's statistics rather than a bare point estimate: a rate gate *passes*
// when the observed rate reaches the bar, *fails* when the whole Wilson band lies under it — the run
// is confidently below — and is *inconclusive* in between, where the trials run could not tell the
// two apart (four trials cannot separate 75 % from 80 %). Too few trials for a gate is *incomplete*,
// which a time-boxed run can produce. Exit codes: 0 pass (inconclusive included unless strict),
// 1 fail, 2 incomplete — so CI fails a checkpoint on evidence and can see which gates it could not
// judge. `overall` is the whole mode over the bench's own tasks (a public anchor's rows are set
// aside, as everywhere); a breaking-point gate is judged only once every level under its bar has
// enough scored trials to have broken.
//
// `evaluateGates` is pure over one client's rows; the regressions count comes from the index through
// `regressionsForClient`, and `gateRun` puts the two together for every client of a run.

import { readFileSync } from "node:fs";
import { MODE_NAMES, wilsonInterval, curves } from "./runner.js";
import { isPublicRow } from "./trends.js";

export const DEFAULT_MODE = "harness";
export const GATE_KINDS = ["capability", "task", "family", "break", "overall", "errors", "regressions"];
const COUNT_KINDS = new Set(["errors", "regressions"]);

// What a gate can name, from the registry: task names, capability names, families and the levels
// each family has a task at. A caller may add `resolves(name)` to the result — true for a task the
// registry mints on demand (wordmath9) — so a run can be gated on a task it ran; the registry is
// not imported here, the callers have it.
export function gateNames(tasks = []) {
  const levels = {};
  for (const t of tasks) if (t.family) (levels[t.family] ??= []).push(t.level);
  return {
    tasks: tasks.map((t) => t.name),
    capabilities: [...new Set(tasks.flatMap((t) => t.capabilities ?? []))],
    families: [...new Set(tasks.map((t) => t.family).filter(Boolean))],
    levels,
  };
}

// <subject>[@mode] >= <percent>   |   errors <= <count>   |   regressions <= <count>
const GRAMMAR = /^\s*([^@<>=\s]+)\s*(?:@\s*([A-Za-z]+))?\s*(>=|<=|==|=|>|<)\s*(\d+(?:\.\d+)?)\s*%?\s*$/;

export function parseGate(text, names = null, { defaultMode = DEFAULT_MODE } = {}) {
  const m = GRAMMAR.exec(String(text ?? ""));
  if (!m) throw new Error(`cannot read gate "${text}": expected <subject>[@mode] >= <percent> (or errors / regressions <= <count>)`);
  const [, subject, mode, op, num] = m;
  if (op === ">" || op === "<") throw new Error(`gate "${text}": use >= or <= (a bar is inclusive)`);
  const g = classify(subject, names);
  const counting = COUNT_KINDS.has(g.kind);
  if (counting && op === ">=") throw new Error(`gate "${text}": ${g.kind} is a count to stay under — write ${g.kind} <= ${num}`);
  if (!counting && op === "<=") throw new Error(`gate "${text}": ${subject.trim()} is a rate to reach — write ${subject.trim()} >= ${num}`);
  return finish({ ...g, value: Number(num), mode: mode ?? (counting ? null : defaultMode) }, text);
}

function classify(subject, names) {
  const s = String(subject).trim();
  if (s === "overall") return { kind: "overall", subject: s };
  if (s === "errors") return { kind: "errors", subject: s };
  if (s === "regressions") return { kind: "regressions", subject: s };
  const brk = /^break:(.+)$/.exec(s);
  if (brk) return validated({ kind: "break", subject: brk[1] }, names);
  const fam = /^(.+):(\d+)$/.exec(s);
  if (fam) return validated({ kind: "family", subject: fam[1], level: Number(fam[2]) }, names);
  if (!names) return { kind: "capability", subject: s };
  if (isTask(names, s)) return { kind: "task", subject: s };
  if (names.capabilities?.includes(s)) return { kind: "capability", subject: s };
  throw new Error(`unknown gate subject "${s}": not a task, a capability, family:level, break:family, overall, errors or regressions`);
}

// A task by name: a registered one, or one the caller's `resolves` says the registry mints (a level
// inside its family's range). A name outside the range resolves to nothing and is refused.
const isTask = (names, s) => !!names.tasks?.includes(s) || names.resolves?.(s) === true;

function validated(g, names) {
  if (!names) return g;
  const known = { task: names.tasks, capability: names.capabilities, family: names.families, break: names.families }[g.kind];
  if (known && !known.includes(g.subject) && !(g.kind === "task" && isTask(names, g.subject))) throw new Error(`unknown ${g.kind === "break" ? "family" : g.kind} "${g.subject}" in gate (known: ${known.join(", ")})`);
  // A family:level gate names a registered level: those are what `--task all`, the suites and a
  // gate file can count on being run, so a typo (wordmath:5 for wordmath:6) is refused here and
  // not read as "no trials" for good. A level a run minted is gated by its task name (wordmath9).
  const levels = g.kind === "family" ? names.levels?.[g.subject] : null;
  if (levels && !levels.includes(g.level)) throw new Error(`unknown level ${g.level} of family "${g.subject}" in gate (known: ${levels.join(", ")})`);
  return g;
}

function finish(g, source = null) {
  const counting = COUNT_KINDS.has(g.kind);
  if (!Number.isFinite(g.value) || g.value < 0) throw new Error(`gate ${source ?? g.subject}: the bar must be a number`);
  if (!counting && g.kind !== "break" && g.value > 100) throw new Error(`gate ${source ?? g.subject}: a rate cannot reach ${g.value}% — the bar is a percentage, at most 100`);
  if (g.mode && !MODE_NAMES.includes(g.mode)) throw new Error(`gate ${source ?? g.subject}: unknown mode "${g.mode}" (${MODE_NAMES.join(", ")})`);
  const op = counting ? "<=" : ">=";
  const unit = g.kind === "break" || counting ? "" : "%";
  const what = g.kind === "break" ? `break:${g.subject}` : g.kind === "family" ? `${g.subject}:${g.level}` : g.subject;
  return { kind: g.kind, subject: g.subject, level: g.level ?? null, mode: g.mode ?? null, op, value: g.value, label: `${what}${g.mode ? `@${g.mode}` : ""} ${op} ${g.value}${unit}` };
}

// A gate in a file's object form ({ capability, min } / { task, min } / { family, level, min } /
// { family, noBreakBelow } / { overall: true, min } / { errors: n } / { regressions: n }, each with an
// optional mode), or the string grammar.
export function normalizeGate(item, names = null, { defaultMode = DEFAULT_MODE } = {}) {
  if (typeof item === "string") return parseGate(item, names, { defaultMode });
  if (!item || typeof item !== "object") throw new Error(`cannot read gate ${JSON.stringify(item)}`);
  const bar = (v, what) => { if (v === undefined || v === null) throw new Error(`gate ${what}: needs "min"`); return Number(v); };
  let g;
  if (item.capability) g = { kind: "capability", subject: item.capability, value: bar(item.min, item.capability) };
  else if (item.task) g = { kind: "task", subject: item.task, value: bar(item.min, item.task) };
  else if (item.family && item.level !== undefined) g = { kind: "family", subject: item.family, level: Number(item.level), value: bar(item.min, `${item.family}:${item.level}`) };
  else if (item.family && item.noBreakBelow !== undefined) g = { kind: "break", subject: item.family, value: Number(item.noBreakBelow) };
  else if (item.break) g = { kind: "break", subject: item.break, value: bar(item.min, `break:${item.break}`) };
  else if (item.overall) g = { kind: "overall", subject: "overall", value: bar(item.min, "overall") };
  else if (item.errors !== undefined) g = { kind: "errors", subject: "errors", value: Number(typeof item.errors === "object" ? item.errors.max : item.errors) };
  else if (item.regressions !== undefined) g = { kind: "regressions", subject: "regressions", value: Number(typeof item.regressions === "object" ? item.regressions.max : item.regressions) };
  else throw new Error(`cannot read gate ${JSON.stringify(item)}: name a capability, task, family (with level or noBreakBelow), overall, errors or regressions`);
  validated(g, names);
  return finish({ ...g, mode: item.mode ?? (COUNT_KINDS.has(g.kind) ? null : defaultMode) }, JSON.stringify(item));
}

// A gate file: { name, minTrials, mode, strict, gates: [ … ] }, or a bare array of gates.
export function parseGateFile(text, names = null) {
  let doc;
  try { doc = JSON.parse(text); } catch (err) { throw new Error(`gate file is not JSON: ${err.message}`); }
  const list = Array.isArray(doc) ? doc : doc?.gates;
  if (!Array.isArray(list)) throw new Error('gate file needs a "gates" array');
  if (!list.length) throw new Error("gate file has no gates: nothing to evaluate");
  const defaultMode = (Array.isArray(doc) ? null : doc.mode) ?? DEFAULT_MODE;
  return {
    name: Array.isArray(doc) ? null : doc.name ?? null,
    minTrials: !Array.isArray(doc) && Number.isInteger(doc.minTrials) ? doc.minTrials : null,
    strict: !Array.isArray(doc) && !!doc.strict,
    gates: list.map((g) => normalizeGate(g, names, { defaultMode })),
  };
}

export function loadGateFile(path, names = null) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (err) { throw new Error(`cannot read gate file ${path}: ${err.message}`); }
  return { ...parseGateFile(text, names), file: path };
}

// Gates from the command line: --gates <file> plus any --gate <spec>; --min-trials and --strict
// override the file's. When neither says, `fallbackMinTrials` — the run's trials per cell — is the
// floor, so a cell a time box cut short reads as incomplete rather than as a pass on one trial.
// A --gate with nothing after it (an unset variable in a CI step) and a command that ends up with
// no gate at all are errors: zero gates would combine to a pass, on any run.
export function gatesFromArgs({ gate = [], gates = null, strict = false, minTrials = null } = {}, names = null, { fallbackMinTrials = 1 } = {}) {
  const file = gates ? loadGateFile(gates, names) : null;
  const specs = (gate === null || gate === undefined ? [] : Array.isArray(gate) ? gate : [gate]).map((s) => {
    if (typeof s !== "string" || !s.trim()) throw new Error("--gate needs a spec: <subject>[@mode] >= <percent> (or errors / regressions <= <count>)");
    return parseGate(s, names);
  });
  if (!file && !specs.length) throw new Error("no gates to evaluate: give --gate <spec> or --gates <file>");
  return {
    gates: [...(file?.gates ?? []), ...specs],
    minTrials: Number.isInteger(minTrials) ? minTrials : file?.minTrials ?? (Number.isInteger(fallbackMinTrials) && fallbackMinTrials > 0 ? fallbackMinTrials : 1),
    strict: !!(strict || file?.strict),
    file: gates ?? null,
    name: file?.name ?? null,
  };
}

// fail > incomplete > inconclusive > pass; strict turns an inconclusive overall into a failure.
const RANK = { pass: 0, inconclusive: 1, incomplete: 2, fail: 3 };
export function combineVerdicts(verdicts, { strict = false } = {}) {
  let worst = "pass";
  for (const v of verdicts) if ((RANK[v] ?? 0) > RANK[worst]) worst = v;
  if (worst === "inconclusive" && strict) worst = "fail";
  return { verdict: worst, exitCode: worst === "fail" ? 1 : worst === "incomplete" ? 2 : 0 };
}

const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

// One client's rows against a list of gates. Error rows are excluded from rates (as the scorecard
// excludes them) and counted by the errors gate; rows cancelled in flight (a time box, a Ctrl-C, a
// cancel) count for nothing — and, read with a fill, never stand in for the error row of the run
// that was filled (`answering` in holes.js).
export function evaluateGates(gates, { rows = [], capabilitiesOf = {}, levelsOf = {}, regressions = null, minTrials = 1, strict = false } = {}) {
  const cancelled = rows.filter((r) => r.error && r.reason === "cancelled");
  const usable = rows.filter((r) => !(r.error && r.reason === "cancelled"));
  const scored = usable.filter((r) => !r.error);
  const need = Math.max(1, minTrials);

  const rate = (g, scope) => {
    const runs = scope.length;
    const correct = scope.filter((r) => r.correct).length;
    if (runs < need) return { correct, runs, pct: null, low: null, high: null, verdict: "incomplete", reason: runs ? `${runs} trial(s), the gate needs ${need}` : "no trials in this run" };
    const p = (correct / runs) * 100;
    const w = wilsonInterval(correct, runs);
    const band = `${fmt(w.low * 100)}–${fmt(w.high * 100)}%`;
    const base = { correct, runs, pct: p, low: w.low * 100, high: w.high * 100 };
    // The bar is met in whole trials: 57/100 computes to 56.99999999999999 % and would miss a bar of 57.
    if (correct * 100 >= g.value * runs) return { ...base, verdict: "pass", reason: `${correct}/${runs} = ${fmt(p)}% (band ${band})` };
    if (w.high * 100 < g.value) return { ...base, verdict: "fail", reason: `${correct}/${runs} = ${fmt(p)}%: the band ${band} tops out under ${g.value}%` };
    return { ...base, verdict: "inconclusive", reason: `${correct}/${runs} = ${fmt(p)}%: ${runs} trial(s) cannot tell it from ${g.value}% (band ${band})` };
  };

  const results = gates.map((g) => {
    const inMode = (list) => (g.mode ? list.filter((r) => r.mode === g.mode) : list);
    let out;
    switch (g.kind) {
      case "capability": out = rate(g, inMode(scored).filter((r) => (capabilitiesOf[r.task] ?? []).includes(g.subject))); break;
      case "task": out = rate(g, inMode(scored).filter((r) => r.task === g.subject)); break;
      case "family": out = rate(g, inMode(scored).filter((r) => levelsOf[r.task]?.family === g.subject && levelsOf[r.task]?.level === g.level)); break;
      case "overall": {
        // The bench's own tasks: a public anchor's rows are reported beside them and never pooled.
        const all = inMode(scored);
        const own = all.filter((r) => !isPublicRow(r, capabilitiesOf));
        out = rate(g, own);
        if (own.length < all.length) out.reason += ` — ${all.length - own.length} public-anchor trial(s) set aside`;
        break;
      }
      case "errors": {
        const scope = inMode(usable);
        const n = scope.filter((r) => r.error).length;
        out = !scope.length
          ? { runs: 0, count: n, verdict: "incomplete", reason: "no trials in this run" }
          : { runs: scope.length, count: n, verdict: n <= g.value ? "pass" : "fail", reason: `${n} error row(s) of ${scope.length}${n > g.value ? ` — over ${g.value}` : ""}` };
        break;
      }
      case "regressions": {
        if (!regressions) out = { runs: usable.length, count: null, verdict: "incomplete", reason: "no regression check available (index unreadable, or not asked for)" };
        // A run the index does not hold (--no-save) was compared with nothing: not judged, not passed.
        else if (regressions.unjudged) out = { runs: usable.length, count: null, verdict: "incomplete", reason: regressions.detail ?? "this run is not in the index" };
        else {
          const n = regressions.flags ?? 0;
          out = { runs: usable.length, count: n, verdict: n <= g.value ? "pass" : "fail", reason: `${n} flag(s) over ${regressions.compared ?? 0} comparison(s)${regressions.detail ? ` — ${regressions.detail}` : ""}` };
        }
        break;
      }
      case "break": {
        const scope = inMode(scored).filter((r) => levelsOf[r.task]?.family === g.subject);
        const fam = curves(scope, levelsOf)[g.subject];
        const byMode = fam ? Object.values(fam.byClient)[0] ?? null : null;
        const cm = byMode ? byMode[g.mode] ?? Object.values(byMode)[0] : null;
        if (!cm || !cm.points.length) { out = { runs: scope.length, breakingPoint: null, verdict: "incomplete", reason: "no trials of this family in this run" }; break; }
        const levels = cm.points.map((p) => `${p.level}: ${p.correct}/${p.runs}`).join(", ");
        const bp = cm.breakingPoint;
        if (cm.points.every((p) => p.runs < need)) { out = { runs: scope.length, breakingPoint: bp, verdict: "incomplete", reason: `too few trials per level (${levels}; the gate needs ${need})` }; break; }
        if (bp !== null && bp < g.value) { out = { runs: scope.length, breakingPoint: bp, verdict: "fail", reason: `breaks at ${bp}, under ${g.value} (${levels})` }; break; }
        // "No breaking point below the bar" is only known for the levels that were judged. A level
        // under the bar that lost its trials (a timeout, a time box) has no point at all, and one
        // cut to three trials cannot break whatever it scored — four is the fewest whose band can
        // top out under 50 % — so either leaves the gate unjudged, not passed.
        const floor = Math.max(need, 4);
        const scoredAt = (level) => cm.points.find((p) => p.level === level)?.runs ?? 0;
        const short = [...new Set(Object.values(levelsOf).filter((l) => l?.family === g.subject && l.level < g.value).map((l) => l.level))].sort((x, y) => x - y).filter((level) => scoredAt(level) < floor);
        if (short.length) out = { runs: scope.length, breakingPoint: bp, verdict: "incomplete", reason: `not judged below ${g.value} — ${short.map((level) => `level ${level}: ${scoredAt(level)} scored of ${floor} needed`).join(", ")} (${levels})` };
        else out = { runs: scope.length, breakingPoint: bp, verdict: "pass", reason: bp === null ? `no breaking point (${levels})` : `breaks at ${bp} (${levels})` };
        break;
      }
      default: out = { verdict: "incomplete", reason: `unknown gate kind ${g.kind}` };
    }
    return { ...g, ...out };
  });

  const counts = { pass: 0, fail: 0, inconclusive: 0, incomplete: 0 };
  for (const r of results) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  const { verdict, exitCode } = combineVerdicts(results.map((r) => r.verdict), { strict });
  return { verdict, exitCode, strict, minTrials: need, counts, results, trials: usable.length, cancelled: cancelled.length };
}

const MARK = { pass: "✓", fail: "✗", inconclusive: "?", incomplete: "…" };

export function describeGates(result, { client = null } = {}) {
  const c = result.counts;
  const strictNote = result.strict && result.verdict === "fail" && !c.fail ? " (strict: inconclusive counts as a failure)" : "";
  const head = `gates${client ? ` for ${client}` : ""}: ${result.verdict.toUpperCase()}${strictNote} — ${c.pass} pass, ${c.fail} fail, ${c.inconclusive} inconclusive, ${c.incomplete} incomplete over ${result.trials} trial(s)${result.cancelled ? `, ${result.cancelled} cancelled in flight (not counted)` : ""}`;
  const width = Math.max(10, ...result.results.map((r) => r.label.length));
  return [head, ...result.results.map((r) => `  ${MARK[r.verdict] ?? "?"} ${r.label.padEnd(width)}  ${r.reason}`)].join("\n");
}

// The index's regression flags for a client — its latest run against its earlier runs, and against
// its lineage parent — as the regressions gate counts them. Null when the index cannot answer.
// With `runId` the answer is about that run: only what the index held when it ran is read (runs up
// to its date — `upTo` when the run is not indexed yet), only the tasks it ran are compared, and
// only a flag whose later side is this run counts — against its parent too: the gap is between the
// parent and this run's own rows, not everything the checkpoint ever ran. So gating an older run
// does not write the newest run's verdict onto it, and a run of one task does not inherit the gap
// an earlier run left on another. A fill is read as part of the run it fills, here as in every
// view. A run the index does not hold at all (it was not saved) comes back `unjudged`.
export async function regressionsForClient(client, { runId = null, upTo = null } = {}) {
  try {
    const { indexRuns, measurementRows, runMeta } = await import("./store.js");
    const { regressionsFor, parentGaps, measurementOf } = await import("./trends.js");
    const { capabilityMap } = await import("./tasks/registry.js");
    const { parentOf } = await import("./lineage.js");
    indexRuns();
    const meta = runMeta();
    const root = runId ? measurementOf(runId, meta) : null;
    const until = root?.createdAt ?? upTo ?? null;
    const fetchRows = (c) => measurementRows({ client: c, baseOnly: true, upTo: until });
    const all = fetchRows(client);
    // Capabilities of every task the rows name: a level a run minted is tagged like a registered one.
    const caps = capabilityMap([...new Set(all.map((r) => r.task))]);
    let rows = all, mine = all;
    if (root) {
      mine = all.filter((r) => r.runId === root.id);
      const ran = new Set(mine.map((r) => r.task));
      if (!ran.size) return { flags: 0, compared: 0, runs: new Set(all.map((r) => r.runId)).size, detail: "no scored trial of this run in the index, nothing to compare", ...(meta.has(runId) ? {} : { unjudged: true }) };
      rows = all.filter((r) => ran.has(r.task));
    }
    const runs = new Set(rows.map((r) => r.runId)).size;
    const parent = parentOf(client);
    if (runs < 2 && !parent) return { flags: 0, compared: 0, runs, detail: root ? "no earlier run of these tasks in the index, nothing to compare yet" : "first run of this client in the index, nothing to compare yet" };
    const own = runs >= 2 ? regressionsFor(rows, caps) : { flags: [], compared: 0 };
    const ownFlags = root ? own.flags.filter((f) => f.latestRuns.includes(root.id)) : own.flags;
    // `parentGaps` pairs on the tasks both sides ran, so the parent's rows need no narrowing.
    const vs = parent ? parentGaps(mine, fetchRows(parent), caps) : null;
    const flags = [
      ...ownFlags.map((f) => `${f.capability}@${f.mode} ${f.earlier.correctPct.toFixed(0)}%→${f.later.correctPct.toFixed(0)}%`),
      ...(vs?.flags ?? []).map((f) => `vs parent ${f.capability}@${f.mode} ${f.parent.correctPct.toFixed(0)}%→${f.child.correctPct.toFixed(0)}%`),
    ];
    return { flags: flags.length, compared: own.compared + (vs?.compared ?? 0), runs, detail: flags.join("; ") || null };
  } catch {
    return null;
  }
}

// The clients a run was asked for and did not run (`config.requestedClients`, recorded when a named
// client did not resolve: a typo, an endpoint not registered, a key not set). A name is there when
// a client of the run carries it — itself, or as what it expanded to: a bare provider ("local" →
// "local:<model>") or a variant written without its how ("…@skill" → "…@skill:preload").
export function notRun(run) {
  const ran = run?.config?.clients ?? [];
  const there = (name) => {
    const [base, ...rest] = String(name).split("@");
    const variant = rest.length ? `@${rest.join("@")}` : "";
    return ran.some((c) => c === name || c.startsWith(`${name}:`) || (!base.includes(":") && c.startsWith(`${base}:`) && (!variant || c.includes(variant))));
  };
  return [...new Set((run?.config?.requestedClients ?? []).map((n) => String(n).trim()).filter(Boolean))].filter((n) => !there(n));
}

// Every client of a run against the gates; the run-level verdict is the worst client's. A client
// the run was asked for and never ran is in the verdict too, as incomplete on every gate: left out,
// a run gating two checkpoints passed on the one that resolved.
export async function gateRun(run, { gates, minTrials = 1, strict = false, clients = null, capabilitiesOf = {}, levelsOf = {}, file = null, name = null, regressionsFor = regressionsForClient } = {}) {
  const names = clients ?? run.config?.clients ?? [...new Set((run.rows ?? []).map((r) => r.client))];
  const needRegressions = gates.some((g) => g.kind === "regressions");
  const byClient = {};
  for (const client of names) {
    const rows = (run.rows ?? []).filter((r) => r.client === client);
    // The run in hand, so the flags counted are its own and not those of whatever the client ran last.
    const regressions = needRegressions ? await regressionsFor(client, { runId: run.id ?? null, upTo: run.createdAt ?? null }) : null;
    byClient[client] = evaluateGates(gates, { rows, capabilitiesOf, levelsOf, regressions, minTrials, strict });
  }
  // Only when the verdict is about the run's own client list: a caller that names clients asked about those.
  for (const client of clients ? [] : notRun(run)) {
    if (byClient[client]) continue;
    const results = gates.map((g) => ({ ...g, runs: 0, verdict: "incomplete", reason: "requested but not run" }));
    byClient[client] = { verdict: "incomplete", exitCode: 2, strict, minTrials: Math.max(1, minTrials), counts: { pass: 0, fail: 0, inconclusive: 0, incomplete: results.length }, results, trials: 0, cancelled: 0, notRun: true };
  }
  const { verdict, exitCode } = combineVerdicts(Object.values(byClient).map((r) => r.verdict), { strict });
  return { at: new Date().toISOString(), file, name, specs: gates.map((g) => g.label), minTrials, strict, verdict, exitCode, byClient };
}

export function describeRunGates(result) {
  const blocks = Object.entries(result.byClient).map(([client, r]) => describeGates(r, { client }));
  return `${blocks.join("\n\n")}\n\nverdict: ${result.verdict.toUpperCase()} (exit ${result.exitCode})`;
}
