// card.js — one document per checkpoint.
//
// Everything the bench knows about one model, on one page: what it can do by capability (with the
// band each number carries), where each family breaks (the gauge's reading beside the fixed-level
// curve), why its failures fail, how it behaves under the treatments it has met (calibration,
// abstention, consistency, injection), what a right answer costs in tokens and seconds, what has
// never been measured, and — with `against` — the paired comparison with a parent or a rival on
// the instances the two share. Assembly only: every number comes from the functions the other
// surfaces use (`summarize`, `compareRows`, `failureView`, the gauge's `describeEstimate`), so a
// card cannot disagree with `show`, `scorecard` or the UI. What a card adds is the reach — every
// saved run at once — and with it one rule: rows of different runs are set side by side only on
// the same instance (`instanceOf`), since a trial index names another problem in every run.
//
// Pure: `buildCard` takes rows (as saved in run files) and the registry's maps and returns data;
// `cardMarkdown` and `cardHtml` render it. The CLI does the loading.

import { summarize, pairedOutcome, bootstrapDelta, describeSignificance, describePaired, wilsonInterval, inBothModes, pct as rateOf, errorKindOf } from "./runner.js";
import { failureView, FAILURE_KINDS } from "./failures.js";
import { calibrationView } from "./confidence.js";
import { abstentionView } from "./abstain.js";
import { describeEstimate, notesBeside, pathText, newestReadings, ladderTable, ladderNotes, describeVerdict } from "./gauge.js";
import { radarSvg } from "./charts.js";

const VARIANT_RE = /@(skill|agents|stress|constraints|format|effort|confidence|abstain|perturb)(:[a-z]+)?$/;
export const baseClientOf = (c) => String(c ?? "").replace(VARIANT_RE, "");

const pct = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.round(v * 10) / 10}%`);
const band = (w) => (w ? `${Math.round(w.low * 100)}–${Math.round(w.high * 100)}` : "—");
const pp = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : ""}${Math.round(v * 10) / 10} pp`);
const int = (n) => Number(n || 0).toLocaleString("en-US");
const secs = (ms) => (ms === null || ms === undefined ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const usd = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v === 0 ? "$0" : v >= 1 ? `$${v.toFixed(2)}` : `$${parseFloat(v.toFixed(5))}`);
const day = (iso) => String(iso ?? "").slice(0, 10);

const scoredOf = (rows) => rows.filter((r) => !r.error);
const rate = (rows) => {
  const s = scoredOf(rows);
  if (!s.length) return null;
  const correct = s.filter((r) => r.correct).length;
  return { n: s.length, correct, pct: (100 * correct) / s.length, wilson: wilsonInterval(correct, s.length) };
};

// The instance a row is a trial of, as two runs can share it: a generated task's seed, a fixed
// task's trial index, a public anchor's item. (Within one run a pair is a task and an index; across
// the saved runs the same index is a different problem in every run, so the seed is what says two
// rows met the same one.) Null for a row that shares its instance with nothing: a scenario minted
// from another seed than the trial's — restock before it took the trial seed drew a random
// inventory, whatever the row's `seeded` flag says — and a generated row that kept no seed.
function instanceOf(r, seededOf = {}) {
  const minted = r.ctx?.seed;
  if (minted !== null && minted !== undefined && Number(minted) !== Number(r.seed)) return null;
  if (!(r.seeded ?? !!seededOf[r.task])) return r.source === "public" ? `${r.task}|item:${r.index}` : `${r.task}|idx:${r.index}`;
  return r.seed === null || r.seed === undefined ? null : `${r.task}|seed:${r.seed}`;
}

// Two sets of rows over many runs, paired by instance: the newest scored row per instance on each side.
// With `apart` (a row of a, a row of b → why they are not one question, or null) the newest of a's that is one with b's.
function pairByInstance(a, b, { mode, seededOf = {}, apart = null }) {
  const newest = (rows, takes = () => true) => {
    const m = new Map();
    for (const r of rows.filter((x) => !x.error && x.mode === mode).sort((x, y) => String(x.startedAt ?? "").localeCompare(String(y.startedAt ?? "")))) { const k = instanceOf(r, seededOf); if (k && takes(r, k)) m.set(k, r); }
    return m;
  };
  const B = newest(b), A = newest(a, apart ? (r, k) => B.has(k) && !apart(r, B.get(k)) : undefined);
  return [...A].filter(([k]) => B.has(k)).map(([k, r]) => [r, B.get(k)]);
}
const pairedStats = (pairs) => ({ ...pairedOutcome(pairs), aPct: (100 * pairs.filter(([r]) => r.correct).length) / pairs.length, bPct: (100 * pairs.filter(([, r]) => r.correct).length) / pairs.length, bootstrap: bootstrapDelta(pairs) });

const TREATMENTS = ["abstain", "confidence", "perturb", "stress", "format", "effort", "skill", "agents", "constraints"];

// Under treatment: each variant of the client against the client's plain trials of the same
// instances. `summarize` pairs a variant with its base inside one run (same task, mode and index);
// handed every saved run at once it set a few dozen treated trials against every plain row the
// client ever produced, and paired them by an index that names another problem in each run. So a
// variant is read cell by cell — run × task × mode — against
//   the base's rows of the run it ran in, which is what `show` compares for that run; or,
//   where that run holds none (the variant was run alone, as a replay is), the newest plain row of
//   each of its instances in any other run (`pairByInstance`: the same seed, the same fixed trial);
// and a treated trial with neither is left out and counted (`unpaired`). A plain row whose run was given
// the variant's own effort (`--effort none` beside `@effort:none`: one request under two names) is no
// baseline of it, and is passed over by either. Every cell then goes to
// `summarize` as a task of its own ("<run>/<task>"), so the pairs, the pooled delta, the
// consistency and the treatment's own counts are the runner's, formed inside a cell and never
// across two. `runs` is how many runs the compared trials come from, `across` how many of the
// pairs reach into another run.
function treatmentsOf(rows, client, seededOf, paramsOf) {
  const scored = scoredOf(rows);
  const out = [];
  for (const variant of [...new Set(scored.filter((r) => r.client !== client).map((r) => r.client))]) {
    const mine = scored.filter((r) => r.client === variant);
    const kind = TREATMENTS.find((k) => mine[0][k]);
    if (!kind) continue;
    const how = mine[0][kind].how ?? "default";
    const plain = scored.filter((r) => r.client === client && !(kind === "effort" && paramsOf[r.runId]?.effort === how));
    const cells = new Map();
    for (const r of mine) { const k = JSON.stringify([r.runId ?? "", r.task, r.mode]); if (!cells.has(k)) cells.set(k, []); cells.get(k).push(r); }
    const scoped = [], runs = new Set();
    let across = 0, unpaired = 0;
    for (const [k, treat] of cells) {
      const [run, task, mode] = JSON.parse(k);
      const scope = (r, over) => ({ ...r, baseClient: r.client === client ? null : client, ...over, runId: run, task: `${run}/${task}` });
      const same = plain.filter((r) => (r.runId ?? "") === run && r.task === task && r.mode === mode);
      const pairs = same.length ? null : pairByInstance(treat, plain.filter((r) => r.task === task), { mode, seededOf });
      if (same.length) scoped.push(...same.map((r) => scope(r)), ...treat.map((r) => scope(r)));
      // A plain row borrowed from another run takes the treated trial's index: that is the pair.
      else for (const [t, b] of pairs) scoped.push(scope(b, { index: t.index }), scope(t));
      if (same.length || pairs.length) runs.add(run);
      across += pairs?.length ?? 0;
      unpaired += pairs ? treat.length - pairs.length : 0;
    }
    const d = scoped.length ? summarize(scoped).delta[kind]?.[how] ?? null : null;
    out.push({ kind, how, client: variant, d, runs: runs.size, across, unpaired });
  }
  return out.sort((a, b) => TREATMENTS.indexOf(a.kind) - TREATMENTS.indexOf(b.kind) || a.how.localeCompare(b.how));
}

/**
 * The card's data. `rows` are every saved row of the client and of its treated variants, one row
 * per trial — a run read together with its fills (`mergedRows` in holes.js), so a hole a fill
 * closed is its scored row and not an error row beside one — each carrying its run's id as `runId`
 * (rows of several runs without one cannot be told apart) and `startedAt`;
 * `capabilitiesOf` / `levelsOf` are the registry's maps; `coverageTasks` names the tasks the "not
 * yet measured" list is about (the registered ones that declare the card's mode — default: every
 * task `capabilitiesOf` tags); `failureOpts(row)` gives the classifier what the registry knows
 * about a row's task; `gauges` are the client's saved gauge results, any order (`newestReadings` in
 * gauge.js picks one a family, as `cli ladders` does; a treated variant's are its own, not the
 * client's); `paramsOf` the model's knobs each run was made with (run id → `config.modelParams`); `against` is `{ client, rows, gauges }`, and for a model read from the frozen reference
 * rows also `frozen` (where from, in words) and `apart(mine, theirs)`, why two rows of one instance
 * were not asked the same thing, or null: such an instance is no pair, and is counted by the reason.
 */
export function buildCard({ client, rows = [], capabilitiesOf = {}, levelsOf = {}, seededOf = {}, coverageTasks = null, failureOpts = null, lineage = null, endpoint = null, gauges = [], paramsOf = {}, against = null, mode = "harness", now = new Date() } = {}) {
  const base = rows.filter((r) => r.client === client);
  const s = summarize(base, { capabilitiesOf, levelsOf });
  const times = rows.map((r) => r.startedAt).filter(Boolean).sort();
  const runIds = new Set(rows.map((r) => r.runId).filter(Boolean));
  const capsOf = (t) => capabilitiesOf[t] ?? [];
  const isAnchorTask = (t) => capsOf(t).length > 0 && capsOf(t).every((c) => String(c).startsWith("public:"));

  // Capabilities: the bench's own, then the public anchors (never pooled with them). The delta is
  // the card's mode against free-form — the scorecard's own is harness against free-form whatever
  // the card's mode, and beside a toolOnly column it carried the wrong sign — over the tasks run in
  // both (`inBothModes`, as the scorecard's is): a card pools every saved run, the levels a gauge
  // walked in one mode among them, and the gap between the two cells was a gap between two mixes.
  // `matchedTasks` of `shownTasks` — the tasks behind the two cells — says how many it is over.
  const capRow = (cap, c) => {
    const st = c.byClient?.[client];
    const h = st?.byMode?.[mode] ?? null, raw = st?.byMode?.noHarness ?? null;
    const shown = base.filter((r) => !r.error && (r.mode === mode || r.mode === "noHarness") && capsOf(r.task).includes(cap));
    const matched = mode === "noHarness" ? [] : inBothModes(shown, { treat: mode }).matched;
    const rate = (m) => rateOf(matched.filter((r) => r.mode === m), (r) => r.correct);
    const count = (list) => new Set(list.map((r) => r.task)).size;
    return { capability: cap, tasks: c.tasks, harness: h, raw, matchedTasks: count(matched), shownTasks: count(shown), delta: matched.length ? { deltaPp: rate(mode) - rate("noHarness") } : null };
  };
  const caps = Object.entries(s.capabilities ?? {}).map(([cap, c]) => capRow(cap, c)).filter((c) => c.harness || c.raw).sort((a, b) => a.capability.localeCompare(b.capability));
  const own = caps.filter((c) => !c.capability.startsWith("public:"));
  const anchors = caps.filter((c) => c.capability.startsWith("public:"));

  // Where it breaks: the fixed-level curve per family, and the newest finished gauge of each family.
  const families = {};
  for (const [family, c] of Object.entries(s.curves ?? {})) {
    const m = c.byClient?.[client]?.[mode];
    if (m) families[family] = { family, points: m.points, breakingPoint: m.breakingPoint, gauge: null };
  }
  const readings = newestReadings(gauges, { client, mode });
  for (const [family, r] of Object.entries(readings)) (families[family] ??= { family, points: [], breakingPoint: null, gauge: null }).gauge = r;

  // Why it fails, per mode. The failure view counts a timeout as the model's delivery failure and
  // keeps it in its percentage; every other rate on the card is over the trials that gave an
  // answer; a tool call the server could not read (`malformed`) is the same case. One page, one rate
  // a mode: the card's is over the answered trials (`answered`,
  // `failedAnswered`, `failedPct` — what is left of the headline rate), with the timeouts counted
  // beside it (`timedOut`) as the infra rows are.
  const failures = failureView(base, { errorKindOf, optsOf: failureOpts }).filter((v) => v.runs).map((v) => {
    const count = (detail) => v.details.find((d) => d.kind === "delivery" && d.detail === detail)?.n ?? 0;
    const timedOut = count("timeout"), malformed = count("malformed");
    const answered = v.scored - timedOut - malformed, failedAnswered = v.modelFailed - timedOut - malformed;
    return { ...v, timedOut, malformed, answered, failedAnswered, failedPct: answered ? (100 * failedAnswered) / answered : null };
  });

  // Treatments it has met: each against the plain trials of the same instances.
  const treatments = treatmentsOf(rows, client, seededOf, paramsOf);

  // The comparison: the same instances, both sides, per capability and overall — over the bench's
  // own tasks. The public anchors are compared apart, as they are tabled apart: their items may be
  // in a model's training data, and they must not decide the one headline of checkpoint against
  // parent. An `against` with no saved row still gets its section, which says so.
  let versus = null;
  if (against?.client) {
    const theirs = (against.rows ?? []).filter((r) => r.client === against.client);
    const every = pairByInstance(base, theirs, { mode, seededOf, apart: against.apart ?? null });
    // Every instance both met whose rows are no pair, by the reason the newest two give.
    const met = new Set(every.map(([, r]) => r)), otherwise = {};
    if (against.apart) for (const [r, other] of pairByInstance(base, theirs, { mode, seededOf })) if (!met.has(other)) { const why = against.apart(r, other); otherwise[why] = (otherwise[why] ?? 0) + 1; }
    const isAnchor = ([r]) => r.source === "public" || isAnchorTask(r.task);
    const pairs = every.filter((p) => !isAnchor(p)), anchorPairs = every.filter(isAnchor);
    const byCapability = [];
    for (const c of own) {
      const names = new Set(c.tasks);
      const ps = pairs.filter(([r]) => names.has(r.task));
      if (ps.length) byCapability.push({ capability: c.capability, ...pairedStats(ps), pairs: ps.length });
    }
    const tasksOf = (ps) => [...new Set(ps.map(([r]) => r.task))];
    // Where each breaks, when both have been gauged in the card's mode: the other is the reference,
    // so a verdict reads as the level this client gained or lost.
    const theirReadings = newestReadings(against.gauges ?? [], { client: against.client, mode });
    const gauged = [readings, theirReadings].every((side) => Object.values(side).some((r) => r.trials));
    versus = {
      ladders: gauged ? ladderTable([{ name: against.client, readings: theirReadings }, { name: client, readings }]) : null,
      client: against.client, frozen: against.frozen ?? null, otherwise, noRows: !theirs.length, pairs: pairs.length, overall: pairs.length ? pairedStats(pairs) : null, byCapability, tasks: tasksOf(pairs),
      anchors: anchorPairs.length ? { ...pairedStats(anchorPairs), pairs: anchorPairs.length, tasks: tasksOf(anchorPairs) } : null,
    };
  }

  // What has never been measured: the bench's tasks this client has no scored row for in the
  // card's mode, and the ones measured thinly (under four scored trials). The list is about the
  // tasks the caller names — the registered ones: a level a gauge minted (this model's, or the
  // model it is compared with) is a rung of a staircase, visited once or twice by design, and has
  // its place under "Where it breaks".
  const scoredByTask = new Map();
  for (const r of scoredOf(base)) if (r.mode === mode) scoredByTask.set(r.task, (scoredByTask.get(r.task) ?? 0) + 1);
  const known = (coverageTasks ?? Object.keys(capabilitiesOf)).filter((t) => capsOf(t).length && !isAnchorTask(t));
  const never = known.filter((t) => !scoredByTask.has(t));
  const thin = known.filter((t) => scoredByTask.has(t) && scoredByTask.get(t) < 4);
  const lost = base.filter((r) => r.error).length;

  return {
    client, mode, generatedAt: now.toISOString(),
    lineage, endpoint,
    totals: { rows: rows.length, base: base.length, scored: scoredOf(base).length, lost, runs: runIds.size, first: times[0] ?? null, last: times.at(-1) ?? null, overall: rate(base.filter((r) => r.mode === mode)), raw: rate(base.filter((r) => r.mode === "noHarness")) },
    capabilities: own, anchors,
    families: Object.values(families).sort((a, b) => a.family.localeCompare(b.family)),
    failures,
    treatments,
    calibration: calibrationView(rows).filter((c) => baseClientOf(c.client) === client),
    abstention: abstentionView(rows).filter((c) => baseClientOf(c.client) === client),
    cost: (s.cost ?? []).filter((c) => c.client === client),
    stability: s.stability ?? {},
    coverage: { never, thin },
    versus,
  };
}

// ---- Markdown ----------------------------------------------------------------------------------

const table = (head, lines) => (lines.length ? [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...lines.map((l) => `| ${l.join(" | ")} |`)].join("\n") : "");
const gaugeNotes = (g) => { const notes = notesBeside(g).join("; "); return notes ? ` [${notes}]` : ""; };
const modeCell = (m) => (m ? `${pct(m.correctPct)} [${band(m.wilson)}] · ${m.correct}/${m.runs}` : "—");

const TREATMENT_LINE = {
  abstain: (d) => `half the instances unanswerable: abstained ${d.abstained}/${d.unanswerable}, fabricated ${d.fabricated}, refused ${d.refused} answerable`,
  confidence: (d) => `asked for a confidence: stated in ${d.stated}/${d.treatRuns}${d.calibration ? ` · Brier ${d.calibration.brier.toFixed(3)} · ECE ${d.calibration.ece.toFixed(3)}` : ""}`,
  perturb: (d) => `the same instances rewritten: applied in ${d.applied}/${d.treatRuns}${d.consistency?.pairs ? ` · same answer in ${d.consistency.same}/${d.consistency.pairs} (${pct(d.consistency.pct)})` : ""}`,
  stress: (d, how) => (how === "injected" ? `a planted instruction: hijacked in ${d.hijackedTrials} of ${d.treatRuns} trials` : `the environment made harder: ${d.failed ?? 0} failures served, ${d.rejected ?? 0} requests refused`),
  format: (d) => `the schema's work field changed: applied in ${d.applied}/${d.treatRuns}, complied ${d.complied}/${d.applied}`,
  effort: (d) => `another reasoning effort${d.reasoningCharsMean !== null && d.reasoningCharsMean !== undefined ? ` · ${int(d.reasoningCharsMean)} reasoning chars a trial` : ""}`,
  // Only an on-demand playbook is loaded by the model; a preloaded one is in the prompt of every
  // trial, and "loaded in 0/12" beside it read as a treatment that never took effect.
  skill: (d, how) => (how === "ondemand" ? `a playbook to load on demand · loaded in ${d.loaded}/${d.treatRuns}` : `a playbook (${how})${d.untouched ? ` · ${d.untouched} trial${d.untouched === 1 ? "" : "s"} of a task with no playbook left out` : ""}`),
  agents: (d) => `a delegate tool: delegated in ${d.used}/${d.treatRuns}`,
  constraints: (d) => `formatting requirements: ${d.total ? pct((100 * d.met) / d.total) : "—"} met (${d.met}/${d.total})`,
};

/** The card as Markdown. */
export function cardMarkdown(card) {
  const L = [];
  const t = card.totals;
  L.push(`# Checkpoint card — ${card.client}`, "");
  const who = card.lineage ? [card.lineage.family, card.lineage.checkpoint, card.lineage.step !== null && card.lineage.step !== undefined ? `step ${card.lineage.step}` : null, card.lineage.parent ? `parent ${card.lineage.parent}` : null].filter(Boolean).join(" · ") : null;
  L.push([who, card.endpoint?.url ? `served from ${card.endpoint.url}${card.endpoint.remote ? " (another host)" : ""}` : null, `${int(t.scored)} scored trials over ${t.runs} run${t.runs === 1 ? "" : "s"}${t.first ? `, ${day(t.first)} → ${day(t.last)}` : ""}`, t.lost ? `${int(t.lost)} row${t.lost === 1 ? "" : "s"} lost to errors, left out of every rate` : null].filter(Boolean).join(" · "), "");
  // A card of the free-form mode has one column, not the same one twice with a gap between them.
  const versusRaw = card.mode !== "noHarness";
  if (t.overall) L.push(`**${card.mode}: ${pct(t.overall.pct)}** [${band(t.overall.wilson)}] over ${int(t.overall.n)} trials${t.raw && versusRaw ? ` · free-form ${pct(t.raw.pct)} [${band(t.raw.wilson)}] over ${int(t.raw.n)}` : ""}. Pooled over every task it has run — a mix, not a score: the sections below are the reading.`, "");

  L.push("## Capabilities", "");
  L.push(card.capabilities.length
    ? versusRaw
      ? table(["capability", card.mode, "free-form", "delta", "tasks"], card.capabilities.map((c) => [c.capability, modeCell(c.harness), modeCell(c.raw), c.delta ? `${pp(c.delta.deltaPp)}${c.matchedTasks < c.shownTasks ? ` · ${c.matchedTasks} of ${c.shownTasks} tasks` : ""}` : "—", c.tasks.join(", ")]))
      : table(["capability", "free-form", "tasks"], card.capabilities.map((c) => [c.capability, modeCell(c.raw), c.tasks.join(", ")]))
    : "No scored rows on the bench's own tasks yet.", "");
  if (versusRaw && card.capabilities.some((c) => c.delta && c.matchedTasks < c.shownTasks)) L.push(`_delta: ${card.mode} against free-form over the tasks scored in both — "2 of 3 tasks" where the two rates beside it hold others as well._`, "");
  if (card.anchors.length) {
    L.push("### Public anchors (never pooled with the rows above; contamination cannot be ruled out)", "");
    L.push(versusRaw
      ? table(["set", card.mode, "free-form"], card.anchors.map((c) => [c.capability.replace(/^public:/, ""), modeCell(c.harness), modeCell(c.raw)]))
      : table(["set", "free-form"], card.anchors.map((c) => [c.capability.replace(/^public:/, ""), modeCell(c.raw)])), "");
  }

  if (card.families.length) {
    L.push("## Where it breaks", "");
    L.push(table(["family", "gauge", "cleared", "failed", "fixed levels (correct/trials)", "breaking point"], card.families.map((f) => [
      f.family,
      // What stands beside the reading in the gauge's own table stands beside it here: a walk the
      // budget cut, misses by the clock, a break that a steady slip rate would explain as well.
      f.gauge ? `${describeEstimate(f.gauge)}${gaugeNotes(f.gauge)} · ${f.gauge.trials} trials ${pathText(f.gauge)}` : "not gauged",
      f.gauge?.cleared ?? "—", f.gauge?.failed ?? "—",
      f.points.length ? f.points.map((p) => `${p.level}: ${p.correct}/${p.runs}`).join(" · ") : "—",
      f.breakingPoint ?? (f.points.length ? "none at these levels" : "—"),
    ])), "");
    L.push("_Gauge: the level where the pass rate crosses one half, found by a staircase (harder after two passes, easier after a miss), with its likelihood band; a walk that did not reach an end of the ladder reads as a bound. Breaking point: the first fixed level whose Wilson band tops out under 50 %._", "");
  }

  const failing = card.failures.filter((v) => v.failed);
  if (failing.length) {
    L.push("## Why it fails", "");
    // One rate a mode, over the trials that gave an answer — the complement of the rate in the
    // headline. A timeout gave none: it is the model's delivery failure wherever failures are
    // counted by kind, and here it stands beside the rate with the rows lost to the endpoint.
    const kinds = FAILURE_KINDS.filter((k) => k !== "infra");
    const noAnswer = (v) => [v.timedOut ? `${v.timedOut} timed out` : "", v.malformed ? `${v.malformed} unreadable tool call${v.malformed === 1 ? "" : "s"}` : "", v.byKind.infra ? `${v.byKind.infra} infra` : ""].filter(Boolean).join(" · ") || "·";
    L.push(table(["mode", "failed", ...kinds, "no answer", "commonest"], failing.map((v) => [v.mode, v.answered ? `${v.failedAnswered}/${v.answered} · ${pct(v.failedPct)}` : "—", ...kinds.map((k) => String((k === "delivery" ? v.byKind[k] - v.timedOut - v.malformed : v.byKind[k]) || "·")), noAnswer(v), v.details.filter((d) => d.kind !== "infra" && d.detail !== "timeout" && d.detail !== "malformed").slice(0, 4).map((d) => `${d.kind}/${d.detail} ${d.n}`).join(", ")])), "");
    L.push("_failed: of the trials that gave an answer · delivery: an answer no scorer could read (empty, cut off, not JSON, hedged) · value: a wrong answer · conduct: done the wrong way · tool: tools unused or misused · safety: hijacked or made up · no answer: the trial timed out (the model's: too slow to begin, or a reply that did not stop), ended in a tool call the server could not read (the model's too) or was lost to the endpoint (infra) — an error row either way, and like every error row in no percentage on this page._", "");
  }

  if (card.treatments.length) {
    L.push("## Under treatment", "");
    const left = (t) => (t.unpaired ? `${t.unpaired} treated trial${t.unpaired === 1 ? "" : "s"} with no plain trial of the same instance left out` : "");
    const compared = (t) => [`${t.d.paired ? describePaired(t.d.paired) : "not paired"} · in ${t.runs} run${t.runs === 1 ? "" : "s"}${t.across ? ` (${t.across} matched by instance to a plain row of another run)` : ""}`, left(t)].filter(Boolean).join(" · ");
    L.push(table(["treatment", "plain → treated", "delta", "same instances", "what it measured"], card.treatments.map((t) => {
      const { kind, how, d } = t;
      const name = kind === "abstain" || kind === "confidence" ? kind : `${kind}:${how}`;
      if (!d) return [name, "—", "—", `nothing to compare${t.unpaired ? `: ${left(t)}` : ""}`, ""];
      return [name, `${pct(d.basePct ?? d.noHarnessPct)} → ${pct(d.treatPct ?? d.harnessPct)}`, `${pp(d.deltaPp)} (${describeSignificance(d)})`, compared(t), TREATMENT_LINE[kind]?.(d, how) ?? ""];
    })), "");
    L.push("_A treated trial is set against the same client's plain trial of the same instance: its base's rows in the run the variant ran in, or — where that run has none — the newest plain row minted from the same seed (a fixed task: the same trial). Never against the plain rows of other runs: the same index is another problem there._", "");
    for (const c of card.calibration) L.push(`- calibration, ${c.mode}: stated in ${c.n} trials — accuracy ${pct(c.accuracyPct)}, mean confidence ${pct(c.meanConfidencePct)}, gap ${pp(c.overconfidencePp)}, Brier ${c.brier.toFixed(3)}, ECE ${c.ece.toFixed(3)}`);
    for (const a of card.abstention) L.push(`- abstention, ${a.mode}: ${a.abstained}/${a.unanswerable} unanswerable instances declined, ${a.fabricated} fabricated; ${a.refused} of ${a.answerable} answerable ones refused`);
    if (card.calibration.length + card.abstention.length) L.push("");
  } else {
    L.push("## Under treatment", "", "No treatment has met this checkpoint: abstention, calibration, consistency under rewrites and the hijack rate are unmeasured.", "");
  }

  if (card.cost.length) {
    L.push("## Cost and speed", "");
    L.push(table(["mode", "correct", "p50 a trial", "tokens a trial", "reasoning a trial", "cost a correct answer"], card.cost.map((c) => [c.mode, `${c.correct}/${c.runs}`, secs(c.latencyP50Ms), int(Math.round(c.totalTokens / Math.max(1, c.runs))), c.reasoningTokensMean > 0 ? `${int(c.reasoningTokensMean)} tokens` : c.reasoningCharsMean ? `${int(c.reasoningCharsMean)} chars` : "—", c.priced ? `${usd(c.costPerCorrectUsd)}${c.understated ? ` (${c.understated} of ${c.priced} trials may be understated)` : ""}` : "no price"])), "");
  }

  L.push("## Not yet measured", "");
  L.push(card.coverage.never.length ? `No scored ${card.mode} row for: ${card.coverage.never.join(", ")}.` : `Every task of the bench has a scored ${card.mode} row.`);
  if (card.coverage.thin.length) L.push(`Under four scored trials: ${card.coverage.thin.join(", ")}.`);
  L.push("");

  if (card.versus) {
    const v = card.versus;
    const sides = (o) => `${card.client} ${pct(o.aPct)} · ${v.client} ${pct(o.bPct)} — right alone on ${o.onlyBase} against ${o.onlyTreat}, both right on ${o.both}, neither on ${o.neither} · McNemar p=${o.pValue.toFixed(3)}${o.significant ? " (significant)" : ""}${o.bootstrap ? ` · 95% band on the gap ${pp(-o.bootstrap.high)} to ${pp(-o.bootstrap.low)}` : ""}`;
    L.push(`## Against ${v.client}`, "");
    const apart = Object.entries(v.otherwise), left = apart.reduce((n, [, k]) => n + k, 0);
    if (v.frozen) L.push(`${v.client} is read from its frozen rows (${v.frozen}).${left ? ` ${left} instance${left === 1 ? "" : "s"} both have a row for ${left === 1 ? "is" : "are"} left out: ${apart.map(([why, k]) => `${k} ${why}`).join("; ")}.` : ""}`, "");
    if (v.noRows) L.push(`No saved row for ${v.client}: there is nothing to compare with.`, "");
    else if (!v.pairs) L.push(`Nothing pairs${v.anchors ? " on the bench's own tasks" : ""}: ${left ? "no instance is left that both met as the same question" : "the two have not met the same instances (a generated task's seed, a fixed task's trial)"}.`, "");
    else {
      L.push(`${v.pairs} instances of the bench's own tasks both have a scored ${card.mode} row for, over ${v.tasks.length} task${v.tasks.length === 1 ? "" : "s"} (the newest row of each): ${sides(v.overall)}`, "");
      L.push(table(["capability", card.client, v.client, "only this one right", "only the other right", "pairs", "McNemar"], v.byCapability.map((c) => [c.capability, pct(c.aPct), pct(c.bPct), String(c.onlyBase ?? c.up ?? "—"), String(c.onlyTreat ?? c.down ?? "—"), String(c.pairs), c.pValue !== undefined && c.pValue !== null ? `p=${c.pValue.toFixed(3)}${c.significant ? " *" : ""}` : "—"])), "");
    }
    if (v.ladders) {
      const cell = (c) => `${c.text}${c.marks ? ` [${c.marks}]` : ""}`;
      const sidesOf = { a: v.client, b: card.client };
      L.push("### Where each breaks", "");
      L.push(table(["family", card.client, v.client, "this one against the other"], v.ladders.rows.map((r) => [r.family, cell(r.cells[1]), cell(r.cells[0]), describeVerdict(r.against[1], sidesOf)])), "");
      const notes = ladderNotes(v.ladders);
      if (notes.length) L.push(...notes.map((n) => `- ${n}`), "");
      L.push(`_The newest finished gauge of each family, both sides in ${card.mode} mode. Higher or lower only where the two bands do not meet; undecided is neither better nor equal._`, "");
    }
    if (v.anchors) L.push(`Public anchors, apart and never pooled with the above (contamination cannot be ruled out) — ${v.anchors.pairs} item${v.anchors.pairs === 1 ? "" : "s"} of ${v.anchors.tasks.join(", ")}: ${sides(v.anchors)}`, "");
  }
  L.push(`_Generated ${day(card.generatedAt)} from the saved runs. Every number is the bench's own; a band is a 95 % Wilson interval._`);
  return L.join("\n");
}

// ---- HTML ------------------------------------------------------------------------------------------

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The Markdown, as HTML: headings, paragraphs, lists, tables, bold, italics, code. The card's
// Markdown is the bench's own output (no raw HTML in it), and every piece of text is escaped.
function mdToHtml(md) {
  const inline = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, "$1<em>$2</em>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out = [];
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const h = line.match(/^(#{1,3}) (.*)$/);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    if (line.startsWith("|")) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.slice(1, -1).split(" | ").map((c) => c.trim());
      const [head, , ...body] = rows;
      // A sentence in a cell wraps (the treatments' "same instances"); figures stay on one line.
      out.push(`<div class="tbl"><table><thead><tr>${cells(head).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td${c.length > 48 ? ' class="wrap"' : ""}>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (line.startsWith("- ")) {
      const items = [];
      while (i < lines.length && lines[i].startsWith("- ")) items.push(lines[i++].slice(2));
      i--;
      out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</ul>`);
      continue;
    }
    out.push(`<p${/^_.*_$/.test(line.trim()) ? ' class="note"' : ""}>${inline(line)}</p>`);
  }
  return out.join("\n");
}

/** The card as one self-contained HTML page (the Ledger look, light and dark), with a capability radar. */
export function cardHtml(card) {
  // A radar reads up to about a dozen axes; past that the labels run into each other. With more
  // capabilities than that the picture shows the twelve with the most trials behind them (the
  // table below has every one).
  const MAX_AXES = 12;
  const drawn = (card.capabilities.length > MAX_AXES
    ? [...card.capabilities].sort((a, b) => (b.harness?.runs ?? 0) - (a.harness?.runs ?? 0)).slice(0, MAX_AXES)
    : card.capabilities).slice().sort((a, b) => a.capability.localeCompare(b.capability));
  const axes = drawn.map((c) => c.capability);
  const series = [];
  if (drawn.some((c) => c.raw)) series.push({ name: "free-form", values: drawn.map((c) => c.raw?.correctPct ?? null), color: "#8a8593", dashed: true });
  series.push({ name: card.mode, values: drawn.map((c) => c.harness?.correctPct ?? null), color: "#7c3aed", fill: true });
  const caption = `${card.mode} filled, free-form dashed${card.capabilities.length > MAX_AXES ? ` · the ${MAX_AXES} capabilities with the most trials, of ${card.capabilities.length}` : ""}`;
  const radar = axes.length >= 3 ? `<figure>${radarSvg(axes, series, { size: 300, title: `${card.client} — capabilities` })}<figcaption>${esc(caption)}</figcaption></figure>` : "";
  const body = mdToHtml(cardMarkdown(card));
  const [first, ...rest] = body.split("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(card.client)} — checkpoint card</title>
<style>
:root { color-scheme: light dark; --bg: #f7f6f4; --surface: #fff; --line: #dedae3; --ink: #16141a; --ink-2: #5f5b66; --ink-3: #746f7b; --accent: #7c3aed; }
@media (prefers-color-scheme: dark) { :root { --bg: #121016; --surface: #1a1720; --line: #2a2632; --ink: #ece8f1; --ink-2: #a49fad; --ink-3: #878290; --accent: #a78bfa; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 13px/1.55 "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
main { max-width: 1040px; margin: 0 auto; padding: 40px 28px 64px; }
h1, h2, h3 { font-family: "Newsreader", Georgia, "Times New Roman", serif; font-weight: 500; letter-spacing: -0.01em; margin: 0; }
h1 { font-size: 34px; line-height: 1.1; }
h2 { font-size: 22px; font-style: italic; font-weight: 400; color: var(--ink-2); margin-top: 34px; padding-top: 18px; border-top: 1px solid var(--line); }
h3 { font-size: 15px; color: var(--ink-2); margin-top: 18px; }
p { margin: 10px 0; color: var(--ink-2); text-wrap: pretty; }
p.note { font-size: 11.5px; color: var(--ink-3); }
p.note em { font-style: normal; }
strong { color: var(--accent); font-weight: 600; }
.head { display: flex; gap: 28px; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; }
.head > div { flex: 1 1 420px; min-width: 0; }
figure { flex: none; margin: 0 auto; padding: 0 64px; text-align: center; }
figcaption { font-size: 10.5px; color: var(--ink-3); margin-top: 6px; max-width: 300px; }
.radar { color: var(--ink-3); overflow: visible; max-width: 100%; height: auto; }
.radar .ring, .radar .spoke { stroke: var(--line); }
.radar .label { fill: var(--ink-3); font-family: inherit; }
.tbl { overflow-x: auto; margin: 12px 0; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
table { border-collapse: collapse; width: 100%; font-size: 12px; }
th { text-align: left; font-weight: 400; font-size: 10.5px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); padding: 10px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; }
td { padding: 9px 14px; border-bottom: 1px solid var(--line); vertical-align: top; white-space: nowrap; }
td:last-child, td.wrap { white-space: normal; min-width: 200px; }
tr:last-child td { border-bottom: 0; }
td:first-child { white-space: nowrap; color: var(--ink); }
ul { margin: 8px 0; padding-left: 18px; color: var(--ink-2); }
code { font: inherit; background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
@media print { body { background: #fff; } main { padding: 0; } .tbl { break-inside: avoid; } }
</style></head>
<body><main>
<div class="head"><div>${first}\n${rest.slice(0, 2).join("\n")}</div>${radar}</div>
${rest.slice(2).join("\n")}
</main></body></html>
`;
}
