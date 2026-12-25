// preflight.js — is everything a run needs answering? Asked before the matrix starts, and handed to
// `runMatrix` as the checks behind its dead-endpoint stop.
//
// An unattended run once wrote 152 error rows in three seconds against a model that had left the
// server, and three whole runs against a daemon that was down for ninety minutes. None of that says
// anything about a model, so a run now asks first — each model's endpoint (listed, and a plain
// request comes back), the webserver when a selected task runs against it, and the local copy of
// every public set a selected anchor task reads — and refuses to start on a no. Before any of that it
// holds the plan against what a model's route is known to refuse (`checkTools`): that is no outage, and
// no waiting mends it. Mid-run the same endpoint and webserver checks tell an outage from a model's
// failures (see `runMatrix`). Node only: the runner is served to the browser and takes these as functions.

import { existsSync } from "node:fs";
import { pingClient } from "./probe.js";
import { SOURCES, cachePath, metaPath } from "./anchors.js";
import { resolveClients, probeLocalModels, toolsRefused, PROVIDERS, MODEL_TOOLS } from "./providers/index.js";
import { toolModesOf } from "./failures.js";
import { isStructuredMode } from "./runner.js";
import { skillFor } from "./skills.js";
import { BASE } from "./tasks/util.js";

const listModels = (provider) => probeLocalModels({ provider, timeoutMs: 3000 });

// The check for one of a run's clients. A variant (`<client>@abstain`) is its base client's
// endpoint, and a ping goes out plain: the treatment is not what is being asked about. An arm is a
// program on this machine with its own login, not an endpoint — it is not pinged.
// A hosted route answers a ping in a second or two; a local endpoint may have to load the model
// first (an 18 GB model from cold takes the better part of a minute), so it gets three.
// These are the ping's own: --timeout is about the trials, and neither a run that allows a request
// twenty minutes should wait them on a dead server, nor one that allows it ten seconds refuse a model
// still loading — so the client pinged is resolved afresh, without this run's limit.
export const PING_TIMEOUT_MS = { hosted: 60_000, local: 180_000 };

export function checkClientWith({ ping = pingClient, resolve = resolveClients, timeoutMs = null, isLocal = (provider) => !!PROVIDERS[provider]?.local } = {}) {
  return async (client) => {
    if (client?.structuredOnly) return { ok: true, note: "a harness arm (not pinged)" };
    const name = client?.baseName ?? client?.name;
    let base = null;
    try { base = resolve(name)[0] ?? null; } catch { base = null; }
    const provider = String(name ?? "").split(":")[0];
    return ping(base ?? client, { listModels, timeoutMs: timeoutMs ?? (isLocal(provider) ? PING_TIMEOUT_MS.local : PING_TIMEOUT_MS.hosted) });
  };
}

export async function checkServer({ base = BASE, timeoutMs = 3000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? { ok: true, note: `${base} is up` } : { ok: false, note: `${base}/health answered HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, note: `nothing answers at ${base} (${err?.message ?? err}) — start it with: node webserver/server.js` };
  }
}

// A public anchor task (`source: "public"`, named for its set) reads the set from `anchors/`,
// which is gitignored: on a fresh checkout nothing is there, the task's setup throws, and every
// one of its trials is an error row — enough to fail `errors <= 0` in the nightly gates whatever
// the checkpoint did. The same test `loadAnchor` makes, without reading the set.
export const anchorCached = (name) => existsSync(metaPath(name)) && existsSync(cachePath(name, "items"));

// One verdict for the selected anchors together, or null when no selected task is one.
export function checkAnchors(tasks, { cached = anchorCached } = {}) {
  const sets = (tasks ?? []).filter((t) => t?.source === "public" && SOURCES[t.name]).map((t) => t.name);
  if (!sets.length) return null;
  const missing = sets.filter((name) => !cached(name));
  return missing.length
    ? { what: "the anchors cache", ok: false, sets, missing, note: `${missing.join(", ")} not fetched — run: node src/cli.js anchors fetch ${missing.join(",")}` }
    : { what: "the anchors cache", ok: true, sets, missing, note: `${sets.join(", ")} fetched` };
}

// Whether a trial of this cell sends its model function tools: the task's own in this mode, or the one a
// treatment brings along — a delegate, a playbook to load — wherever a tool loop runs.
const sendsTools = ({ task, mode, client }) => toolModesOf(task).includes(mode)
  || (isStructuredMode(mode) && (!!client.agents || (client.skill === "ondemand" && !!skillFor(task))));

/**
 * The clients of a plan whose route would refuse the function tools they are sent (`toolsRefused` in
 * providers/index.js), with where: [{ client, model, base, rule, effort, modes, tasks, others }]. Every one of
 * those trials would come back as an HTTP 400 — a run without its harness side, found out when it was over.
 * `others`: the plan holds a model whose rule is not known to take effort "none", so an effort given to
 * the whole run is no advice there: it reaches every model, and some refuse it (Gemini's, gpt-4o-mini).
 */
export function checkTools(cells) {
  const by = new Map();
  const others = (cells ?? []).some(({ client }) => !client.structuredOnly && !["effort none", "no effort"].includes(MODEL_TOOLS[client.model]));
  for (const cell of cells ?? []) {
    const refused = toolsRefused(cell.client);
    if (!refused || !sendsTools(cell)) continue;
    const { name, model, baseName } = cell.client;
    if (!by.has(name)) by.set(name, { client: name, model, base: baseName ?? name, ownEffort: !!cell.client.effort, ...refused, modes: new Set(), tasks: new Set() });
    by.get(name).modes.add(cell.mode);
    by.get(name).tasks.add(cell.task.name);
  }
  return [...by.values()].map((u) => ({ ...u, modes: [...u.modes], tasks: [...u.tasks], others }));
}

/**
 * One of those in words, with what to change. `page` words the advice for the page's run setup, which
 * has an effort setting that makes a variant of each model and no knob for the whole run. Nothing is
 * changed for the person: an effort they did not ask for would be another measurement.
 */
export function describeTools(u, { page = false } = {}) {
  const where = `${u.modes.join(" and ")} (${u.tasks.slice(0, 4).join(", ")}${u.tasks.length > 4 ? `, … ${u.tasks.length} tasks` : ""})`;
  const lost = "every one of those trials would come back as HTTP 400";
  if (u.rule === "never") return `${u.client}: this route does not take ${u.model}'s function tools at all, and this run sends it some in ${where}: ${lost} — leave out ${u.modes.length === 1 ? "that mode" : "those modes"}, or the model`;
  // A client carries one treatment: only a plain one, or one whose treatment is the effort, can be named at another.
  const nameable = u.client === u.base || u.ownEffort;
  const fix = page
    ? (nameable ? `set effort to none under Settings${u.others ? ", in a run without the other models: the setting goes to every model picked" : ""}` : "a treated model cannot be given that here: run it from the command line with --effort none")
    : u.others ? (nameable ? `name it ${u.base}@effort:none (--effort none would go to every model of this run, and not each takes it)` : "run it apart from the other models, with --effort none")
    : [u.ownEffort ? "" : "add --effort none", nameable ? `name it ${u.base}@effort:none` : ""].filter(Boolean).join(", or ");
  return `${u.client}: this route takes ${u.model}'s function tools only with reasoning off, and this run sends it some in ${where} with ${u.effort ? `the effort at ${u.effort}` : "no effort given"}: ${lost} — ${fix}`;
}

// Every distinct endpoint of the run, the webserver when a selected task needs it, and the cached
// set of each selected anchor, asked at once. → { ok, checked: [{ what, ok, note }], problems: [string] }.
// `cells` is the plan ({ task, mode, client } each, of the trials that will start): where it holds one
// the model's route is known to refuse, that is the answer, as `unfit` (`checkTools`) beside its
// problems, and nothing is asked of anybody.
export async function preflight({ clients = [], tasks = [], cells = [] } = {}, { checkClient = checkClientWith(), server = checkServer, cached = anchorCached } = {}) {
  const unfit = checkTools(cells);
  if (unfit.length) return { ok: false, unfit, checked: [], problems: unfit.map((u) => describeTools(u)) };
  const seen = new Map();
  for (const c of clients) {
    const key = c?.baseName ?? c?.name;
    if (key && !seen.has(key) && !c.structuredOnly) seen.set(key, c);
  }
  const jobs = [...seen.entries()].map(async ([what, c]) => ({ what, ...(await checkClient(c)) }));
  const needy = tasks.filter((t) => t.server).map((t) => t.name);
  if (needy.length) jobs.push(server().then((v) => ({ what: "the webserver", needs: needy, ...v })));
  const anchors = checkAnchors(tasks, { cached });
  const checked = [...(await Promise.all(jobs)), ...(anchors ? [anchors] : [])];
  // A client names itself in its own errors; the problem line says it once.
  const said = (c) => (String(c.note).startsWith(`${c.what}: `) ? String(c.note).slice(c.what.length + 2) : c.note);
  const problems = checked.filter((c) => !c.ok).map((c) => `${c.what}: ${said(c)}${c.needs ? ` — needed by ${c.needs.slice(0, 6).join(", ")}${c.needs.length > 6 ? `, … (${c.needs.length} tasks)` : ""}` : ""}`);
  return { ok: problems.length === 0, checked, problems };
}
