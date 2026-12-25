// app.js — launch benchmark runs and review the results.
//
// Summaries come from the runner itself (served as /lib/runner.js), so a run in flight, a run
// loaded from history, and the CLI all report the same numbers through the same code.

import { summarize, describeSignificance, describeUnmatched, describeTreated, describeCapabilityDelta, rowErrorKind, isStructuredMode, twoByTwo, describeBox, DEFAULT_MODES, describeStability, describePaired, describePower, compareRows } from "/lib/runner.js";
import { failureOptsFrom, describeCutOff } from "/lib/failures.js";
import { describeEstimate, rereadGauge } from "/lib/gauge.js";
// Helpers the libraries may or may not carry (the gauge's command line, the comparison's note on
// pairs set aside) are read through the namespace: a named import of one that is missing would
// stop the module from loading, and the page with it.
import * as runnerLib from "/lib/runner.js";
import * as gaugeLib from "/lib/gauge.js";
import { radarSvg, sparklineSvg, lineageLayout, lineageSvg } from "/lib/charts.js";

// ---- tiny DOM + format helpers -------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);

const el = (tag, attrs = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "style" && value && typeof value === "object") {
      for (const [prop, v] of Object.entries(value)) {
        if (prop.startsWith("--")) node.style.setProperty(prop, v);
        else node.style[prop] = v;
      }
    } else if (key === "dataset") {
      Object.assign(node.dataset, value);
    } else if (key in node) {
      node[key] = value;
    } else {
      node.setAttribute(key, value);
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid?.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
};

const fmtPct = (n) => `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const fmtInt = (n) => Number(n || 0).toLocaleString();
const signedPp = (pp, digits) => `${pp > 0 ? "+" : ""}${digits === 0 ? Math.round(pp) : Number.isInteger(pp) ? pp : pp.toFixed(digits)}pp`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// A treated variant is `<client>@<kind>[:<how>]`; its base client is what the registry, the
// lineage and the arm list know it by.
const VARIANT_RE = /@(skill|agents|stress|constraints|format|effort|confidence|abstain|perturb)(:[a-z]+)?$/;
const baseClient = (c) => String(c ?? "").replace(VARIANT_RE, "");
const variantTag = (c) => { const m = String(c ?? "").match(VARIANT_RE); return m ? `${m[1]}${m[2] ? `·${m[2].slice(1)}` : ""}` : ""; };

const MODE_ORDER = ["noHarness", "harness", "schemaOnly", "toolOnly"];
const MODE_LABEL = {
  noHarness: "no harness",
  harness: "harness",
  schemaOnly: "schema only",
  toolOnly: "tools only",
};
const MODE_DESC = {
  noHarness: "free-form prompt — no tools, no schema (the baseline)",
  harness: "tools + output schema + structured prompt (the full bundle)",
  schemaOnly: "output schema only, no tools — isolates the 'ask for JSON' axis",
  toolOnly: "tools only, free-form answer — isolates the 'give it tools' axis",
};
// Modes whose spec carries tools, i.e. where a tool-call count means something.
const TOOL_MODES = new Set(["harness", "toolOnly"]);

// A run is live when the server holds it in flight (the snapshot says so). A run file can say
// "running" for good — its server stopped mid-run — and that must not lock the page.
const isLive = () => !!state.run && (state.live ?? state.run.status === "running");
// Nothing new is started while a run is in flight, while a launch waits on the server's preflight,
// or in the moment between a launch's 201 and the new run's snapshot — the page still shows the
// run before it then, so `isLive()` alone said "idle" and the Run button came back.
const isBusy = () => launching || !!state.launched || isLive();
// The server stopped answering for the run in flight, and has for long enough to say so.
const isLost = () => isLive() && !!state.lost?.notified;

const state = {
  live: null,        // whether the server holds the open run in flight (null: go by its status)
  opening: null,     // the id of the run being opened, until its snapshot arrives (the history list selects it)
  launched: null,    // that id again when this page has just started the run: busy until the snapshot
  lost: null,        // { since, tries, notified } while the bench server is not answering for a run in flight
  reportError: "",   // what the last action on the open run was refused with (shown in the results column)
  compare: { a: null, b: null, runId: "", rows: null, mode: "", seedRuns: null }, // the paired-comparison block
  inFlight: new Set(), // trial keys started but not finished (task|mode|client|index), for the live view
  flightKnown: false,  // whether the server said which trials are in flight (else the grid estimates the rest)
  gridAt: null,      // the Trials grid's one tab stop: the key of the cell the arrow keys last stood on
  meta: null,
  tasks: new Set(),
  modes: new Set(DEFAULT_MODES),
  clients: new Set(),
  run: null,
  stream: null,
  filter: "all",     // all | failures | errors | harness
  trialQuery: "",    // the trial log's search box
  trialLimit: 100,   // rows of the trial log drawn (a long run is paged, not dumped)
  historyLimit: 100, // past runs listed in the header (the list's last option goes further back, to the first run there is)
  fills: null,       // { of: run id, ids: [fill ids], merged: bool } — the open run's fills, when it has any
  endpoints: {},     // endpoint key → { state, note } while a run waits on one (the runner's `endpoint` event)
  detail: -1,        // index into filteredRows(), -1 = closed
  filterText: "",    // the setup panel's filter box
  openGroups: new Map(), // provider group open/closed states the user has toggled
  pooled: {},        // client → its index-pooled scorecard (the dashed outline behind a radar)
  trends: {},        // client → its capabilities per run (the sparklines)
  lineage: undefined, // the registry with per-checkpoint stats, fetched once
};

// ---- theme -----------------------------------------------------------------------------------
// Three states: light / dark pin a choice via data-theme on <html>; system removes it so the
// prefers-color-scheme media query decides. Stored per browser; index.html applies the stored
// choice before first paint so nothing flashes.

const THEME_KEY = "hb-theme";

function readTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  } else {
    delete root.dataset.theme;
    root.style.colorScheme = "";
  }
  for (const b of document.querySelectorAll("[data-theme-choice]")) {
    b.setAttribute("aria-pressed", String(b.dataset.themeChoice === theme));
  }
}

function setTheme(theme) {
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* per-viewer convenience only */ }
  applyTheme(theme);
}

// ---- boot ------------------------------------------------------------------------------------

init().catch((err) => showLaunchError(err.message));

async function init() {
  for (const b of document.querySelectorAll("[data-theme-choice]")) {
    b.addEventListener("click", () => setTheme(b.dataset.themeChoice));
  }
  applyTheme(readTheme());

  state.meta = await getJSON("/api/meta");
  for (const t of state.meta.tasks) state.tasks.add(t.name);
  renderStatus();
  renderTasks();
  renderModes();
  renderClients();
  await refreshHistory();
  wire();
  setSetupCollapsed(readSetupCollapsed());
  updatePlan();
  setInterval(pollStatus, 20_000);
}

function wire() {
  $("#parallel").addEventListener("input", updatePlan);
  $("#skill").addEventListener("change", updatePlan);
  $("#agents").addEventListener("change", updatePlan);
  $("#stress").addEventListener("change", updatePlan);
  $("#constraints").addEventListener("change", updatePlan);
  for (const id of ["#format", "#effort", "#confidence", "#abstain", "#perturb"]) $(id).addEventListener("change", updatePlan);
  for (const id of ["compare-a", "compare-b", "compare-mode"]) $(`#${id}`).addEventListener("change", (e) => { state.compare[{ "compare-a": "a", "compare-b": "b", "compare-mode": "mode" }[id]] = e.target.value; renderReport(); });
  $("#curves-mode").addEventListener("change", () => renderReport());
  $("#compare-run").addEventListener("change", async (e) => {
    state.compare.runId = e.target.value;
    state.compare.b = null;
    state.compare.rows = state.compare.runId ? await getJSON(`/api/runs/${state.compare.runId}`).then((d) => d.run ?? d).catch(() => null) : null;
    renderReport();
  });
  $("#run").addEventListener("click", launch);
  $("#cancel").addEventListener("click", cancel);
  $("#count").addEventListener("input", updatePlan);
  $("#cost-cap").addEventListener("input", updatePlan);
  $("#judge").addEventListener("change", updatePlan);
  $("#history").addEventListener("change", (e) => {
    // The last option pages further back instead of opening a run.
    if (e.target.value === MORE_RUNS) { state.historyLimit += 200; refreshHistory().catch(() => {}); return; }
    if (e.target.value) openRun(e.target.value);
  });
  $("#history-filter").addEventListener("input", () => { clearTimeout(historyTimer); historyTimer = setTimeout(() => refreshHistory().catch(() => {}), 200); });
  $("#delete-run").addEventListener("click", removeRun);
  $("#replay-run").addEventListener("click", replayRun);
  $("#detail-close").addEventListener("click", () => closeDetail());
  $("#detail-prev").addEventListener("click", () => stepDetail(-1));
  $("#detail-next").addEventListener("click", () => stepDetail(1));
  $("#scrim").addEventListener("click", () => closeDetail());
  $("#live").addEventListener("keydown", onGridKey);
  $("#live").addEventListener("focusin", (e) => { if (e.target.classList?.contains("cell")) gridStop(e.target); });
  document.addEventListener("keydown", (e) => {
    if ($("#detail").hidden) return;
    if (e.key === "Escape") { closeDetail(); return; }
    // The arrows step through trials — except in a field, where they move the caret.
    if (e.target instanceof HTMLElement && e.target.matches("input, select, textarea, [contenteditable]")) return;
    if (e.key === "ArrowLeft") stepDetail(-1);
    else if (e.key === "ArrowRight") stepDetail(1);
  });
  for (const btn of document.querySelectorAll("[data-all]")) btn.addEventListener("click", () => setAll(btn.dataset.all, true));
  for (const btn of document.querySelectorAll("[data-none]")) btn.addEventListener("click", () => setAll(btn.dataset.none, false));
  for (const btn of document.querySelectorAll("[data-modes]")) {
    btn.addEventListener("click", () => setModes(btn.dataset.modes === "pair" ? ["noHarness", "harness"] : MODE_ORDER.filter(modeSupported)));
  }
  $("#setup-filter").addEventListener("input", (e) => { state.filterText = e.target.value; renderTasks(); renderClients(); });
  $("#task-add").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addLevel(e.target.value); } });
  $("#task-add").addEventListener("change", (e) => { if (e.target.value.trim()) addLevel(e.target.value); });
  $("#setup-toggle").addEventListener("click", () => setSetupCollapsed(!document.body.classList.contains("setup-collapsed")));
  $("#setup-rail").addEventListener("click", () => setSetupCollapsed(false));
  $("#setup-rail").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSetupCollapsed(false); } });
}

// ---- header status ---------------------------------------------------------------------------

function renderStatus() {
  renderSUT(state.meta.sut);
  const local = state.meta.providers.find((p) => p.name === "local");
  const node = $("#local");
  const live = !!local?.live;
  node.className = `status ${live ? "up" : "down"}`;
  node.querySelector(".status-text").textContent = live ? `ollama · ${plural(local.models.length, "model")} live` : "ollama · offline";
  node.title = live ? local.baseUrl : "Ollama is not reachable, so local models are disabled";
}

function renderSUT(sut) {
  const node = $("#sut");
  node.className = `status ${sut.up ? "up" : "down"}`;
  let host = sut.url;
  try { host = new URL(sut.url).host; } catch { /* keep raw */ }
  node.querySelector(".status-text").textContent = sut.up ? `webserver · ${host}` : "webserver · down";
  node.title = sut.up ? "Harness tools call this server" : `${sut.error ?? "unreachable"} — start it: npm start --prefix webserver`;
}

// Re-probe both the system under test and the local daemon. Rebuild the model list only when the
// set of local models actually changed, so selections survive the poll.
async function pollStatus() {
  let meta;
  try {
    meta = await getJSON("/api/meta", { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
  } catch {
    // The page's own server did not answer. With a run in flight that is said at once: a stream
    // cut without a word (a dropped tunnel, a sleeping host) raises no error of its own.
    if (isLive()) serverLost({ now: true });
    return;
  }
  // It answers: a stream that is not already reconnecting by itself is opened again, and the
  // snapshot it starts with puts the page right.
  if (state.lost && state.run && state.stream?.readyState !== EventSource.CONNECTING) openRun(state.run.id);
  const before = JSON.stringify(state.meta.providers.map((p) => [p.name, p.hasKey, p.live, p.models.map((m) => m.id)]));
  const after = JSON.stringify(meta.providers.map((p) => [p.name, p.hasKey, p.live, p.models.map((m) => m.id)]));
  state.meta.providers = meta.providers;
  state.meta.sut = meta.sut;
  renderStatus();
  if (before !== after) { renderClients(); updatePlan(); }
}

// The bench server not answering while a run is in flight. The event stream reconnects by itself,
// and the snapshot a returning server sends settles the page, so one failed reconnect is taken for
// a blip (a laptop waking up); from the second on — or a status poll that got no answer — the page
// says so, where it used to read "running" for as long as the tab stayed open.
const POLL_TIMEOUT_MS = 15_000;
function serverLost({ now = false } = {}) {
  const lost = (state.lost ??= { since: Date.now(), tries: 0, notified: false });
  lost.tries++;
  if (lost.notified || !(now || lost.tries >= 2)) return;
  lost.notified = true;
  if (state.run) renderReport();
}

// ---- new run (the setup panel) ---------------------------------------------------------------

const SETUP_KEY = "hb-setup-collapsed";
const CATEGORY_LABEL = {
  "api-call": "API calls",
  "pure-reasoning": "Reasoning · control",
  "tool-reasoning": "Tool reasoning",
  "multi-step": "Multi-step",
  "extract-transform": "Extract & transform",
  "public-anchor": "Public anchors · not the headline",
  "open-ended": "Open-ended · judged",
 "reasoning": "Reasoning · generated" , "long-context": "Long context · generated" };

// The panel folds to a rail; the choice is remembered per browser.
function setSetupCollapsed(collapsed) {
  document.body.classList.toggle("setup-collapsed", collapsed);
  $("#setup").setAttribute("aria-expanded", String(!collapsed));
  $("#setup-toggle").title = collapsed ? "Expand the run setup" : "Collapse the run setup";
  try { localStorage.setItem(SETUP_KEY, collapsed ? "1" : "0"); } catch { /* per-viewer convenience only */ }
}

function readSetupCollapsed() {
  try { return localStorage.getItem(SETUP_KEY) === "1"; } catch { return false; }
}

function chip({ label, on, title, disabled, onToggle }) {
  const b = el("button", { type: "button", className: "chip", title: title ?? "", disabled: !!disabled });
  b.setAttribute("aria-pressed", String(!!on));
  b.append(label);
  b.addEventListener("click", () => {
    const next = b.getAttribute("aria-pressed") !== "true";
    b.setAttribute("aria-pressed", String(next));
    onToggle(next);
  });
  return b;
}

function taskMeta(name) {
  return state.meta.tasks.find((t) => t.name === name);
}

function matchesFilter(text) {
  const q = state.filterText.trim().toLowerCase();
  return !q || String(text).toLowerCase().includes(q);
}

// A link-styled button that never bubbles (it lives inside clickable group headers).
function linkButton(label, onClick, title) {
  const b = el("button", { type: "button", className: "link", title: title ?? "" }, label);
  b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
  return b;
}

function groupTools({ selected, total, onAll, onNone }) {
  const tools = el("span", { className: "group-tools" }, el("span", { className: "group-count" }, `${selected}/${total}`));
  if (onAll) tools.append(linkButton("all", onAll));
  if (onNone) tools.append(linkButton("none", onNone));
  return tools;
}

// Tasks, grouped by category. The list is re-rendered on every change so the counts stay right.
function renderTasks() {
  const box = $("#tasks");
  box.replaceChildren();
  const byCategory = new Map();
  for (const t of state.meta.tasks) {
    if (!byCategory.has(t.category)) byCategory.set(t.category, []);
    byCategory.get(t.category).push(t);
  }
  for (const [category, list] of byCategory) {
    const visible = list.filter((t) => matchesFilter(`${t.name} ${t.description} ${category}`));
    if (!visible.length) continue;
    const selected = list.filter((t) => state.tasks.has(t.name)).length;
    const group = el("div", { className: "group" },
      el("div", { className: "group-head" },
        el("span", { className: "group-name" }, CATEGORY_LABEL[category] ?? category),
        groupTools({
          selected, total: list.length,
          onAll: () => { for (const t of list) state.tasks.add(t.name); afterTaskChange(); },
          onNone: () => { for (const t of list) state.tasks.delete(t.name); afterTaskChange(); },
        })));
    const chips = el("div", { className: "chips" });
    for (const t of visible) {
      const c = chip({
        label: t.needsJudge ? `${t.name} ⚖` : t.name,
        on: state.tasks.has(t.name),
        title: `${t.description}\nmodes: ${t.modes.map((m) => MODE_LABEL[m] ?? m).join(", ")}${t.tools.length ? `\ntools: ${t.tools.join(", ")}` : ""}${t.needsJudge ? "\nneeds a judge model (pick one under Settings)" : ""}`,
        onToggle: (on) => { on ? state.tasks.add(t.name) : state.tasks.delete(t.name); afterTaskChange(); },
      });
      if (t.registered === false) c.classList.add("minted");
      chips.append(c);
    }
    group.append(chips);
    box.append(group);
  }
  if (!box.children.length) box.append(el("div", { className: "hint" }, "no tasks match the filter"));
  renderLevelHints();
}

function afterTaskChange() { renderTasks(); renderModes(); updatePlan(); }

// Another level of a family: the registry mints `<family><level>` on demand inside the family's
// range (wordmath9, restock20, needle64k). The server says what the name resolves to — or why not —
// and the task joins its family's group, selected, for this page's lifetime.
let addingLevel = false;
async function addLevel(raw) {
  const names = String(raw).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  if (!names.length || addingLevel) return;
  addingLevel = true;
  const note = $("#task-add-note");
  const said = [];
  let failed = false;
  for (const name of names) {
    if (state.meta.tasks.some((t) => t.name === name)) { state.tasks.add(name); said.push(`${name} selected`); continue; }
    try {
      const { task } = await getJSON(`/api/task?name=${encodeURIComponent(name)}`);
      state.meta.tasks.push(task);
      state.tasks.add(task.name);
      said.push(`${task.name} added (${task.family} at ${task.level})`);
    } catch (err) { failed = true; said.push(err.message); }
  }
  addingLevel = false;
  note.hidden = false;
  note.className = `hint${failed ? " bad" : ""}`;
  note.textContent = said.join(" · ");
  if (!failed) $("#task-add").value = "";
  afterTaskChange();
}

// The levels a family's ladder offers beyond its registered ones, as suggestions for the box.
function renderLevelHints() {
  const list = $("#task-levels");
  if (!list) return;
  const have = new Set(state.meta.tasks.map((t) => t.name));
  list.replaceChildren(...(state.meta.families ?? []).filter((f) => f.open).flatMap((f) => f.ladder.map((l) => f.names?.[l]).filter((n) => n && !have.has(n))).map((n) => el("option", { value: n })));
  const open = (state.meta.families ?? []).filter((f) => f.open);
  if (open.length) $("#task-add").title = `Any level in a family's range runs:\n${open.map((f) => `${f.family}: ${f.names?.[f.min] ?? f.min} to ${f.names?.[f.max] ?? f.max}`).join("\n")}`;
}

// A mode is offered when at least one selected task declares a spec for it.
function modeSupported(mode) {
  return [...state.tasks].some((name) => taskMeta(name)?.modes.includes(mode));
}

function renderModes() {
  const box = $("#modes");
  box.replaceChildren();
  for (const m of state.meta.modes) {
    const supported = modeSupported(m);
    box.append(chip({
      label: MODE_LABEL[m] ?? m,
      on: state.modes.has(m),
      disabled: !supported,
      title: supported ? MODE_DESC[m] : `${MODE_DESC[m]}\n— no selected task declares this mode`,
      onToggle: (on) => { on ? state.modes.add(m) : state.modes.delete(m); updatePlan(); },
    }));
  }
}

function setModes(names) {
  state.modes = new Set(names);
  renderModes();
  updatePlan();
}

function renderJudgeOptions() {
  const sel = $("#judge");
  const current = sel.value;
  sel.replaceChildren(el("option", { value: "" }, "none"));
  for (const p of state.meta.providers) {
    if (p.kind === "harness" || !p.hasKey || p.live === false) continue;
    for (const m of p.models) sel.append(el("option", { value: m.client }, m.client));
  }
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
}

function providerTag(p) {
  if (p.kind === "harness") return p.hasKey ? "arm" : "arm · no key";
  if (!p.needsKey) return p.live ? `live · ${p.models.length}` : "offline";
  return p.hasKey ? "key set" : `${p.name.toUpperCase()}_API_KEY missing`;
}

// Models and harness arms: one collapsible group per provider, with a status tag, the selected
// count and all/none. Groups open when usable and small, or when something in them is selected,
// or when a filter is active; a group the user toggled keeps that state.
function renderClients() {
  renderJudgeOptions();
  const models = $("#clients");
  const arms = $("#arms");
  models.replaceChildren();
  arms.replaceChildren();
  const filtering = state.filterText.trim() !== "";
  for (const p of state.meta.providers) {
    const usable = p.hasKey && p.live !== false;
    const target = p.kind === "harness" ? arms : models;
    const visible = p.models.filter((m) => matchesFilter(`${p.name} ${m.client} ${m.label}`));
    if (filtering && !visible.length) continue;
    const selected = p.models.filter((m) => state.clients.has(m.client)).length;
    const open = state.openGroups.has(p.name)
      ? state.openGroups.get(p.name)
      : (usable && (selected > 0 || filtering || p.models.length <= 4));
    const details = el("details", { className: `provider${usable ? "" : " unusable"}`, open });
    details.addEventListener("toggle", () => state.openGroups.set(p.name, details.open));
    details.append(el("summary", {},
      el("span", { className: "group-name" }, p.name),
      el("span", { className: `tag ${usable ? "ok" : "no"}` }, providerTag(p)),
      groupTools({
        selected, total: p.models.length,
        onAll: usable ? () => { for (const m of p.models) state.clients.add(m.client); afterClientChange(); } : null,
        onNone: usable ? () => { for (const m of p.models) state.clients.delete(m.client); afterClientChange(); } : null,
      })));
    const rows = el("div", { className: "rows" });
    for (const m of visible) {
      const input = el("input", { type: "checkbox", disabled: !usable, value: m.client, checked: state.clients.has(m.client) });
      input.addEventListener("change", () => { input.checked ? state.clients.add(m.client) : state.clients.delete(m.client); afterClientChange(); });
      // The label, what the model needs on this route, and — when a keyed route's own listing no
      // longer holds the id — that it has gone (retired or renamed since the registry was written).
      const gone = m.listed === false;
      const title = [m.label !== m.id ? m.label : "", m.note ?? "", gone ? "the provider's own model list no longer holds this id — it was retired or renamed; update the registry (src/providers/index.js)" : ""].filter(Boolean).join("\n");
      rows.append(el("label", { className: `model${gone ? " gone" : ""}`, title }, input, el("i", { className: "box" }), el("span", {}, m.id), gone ? el("i", { className: "tag no" }, "not listed") : m.note ? el("i", { className: "tag", title: m.note }, "note") : null));
    }
    details.append(rows);
    target.append(details);
  }
  if (!models.children.length) models.append(el("div", { className: "hint" }, filtering ? "no models match the filter" : "no model providers configured"));
  if (!arms.children.length) arms.append(el("div", { className: "hint" }, filtering ? "no arms match the filter" : "no harness arms configured"));
}

function afterClientChange() { renderClients(); updatePlan(); }

// all / none for a whole section: tasks, models (non-arm providers) or arms.
function setAll(kind, on) {
  if (kind === "tasks") {
    for (const t of state.meta.tasks) on ? state.tasks.add(t.name) : state.tasks.delete(t.name);
    afterTaskChange();
    return;
  }
  for (const p of state.meta.providers) {
    if ((kind === "arms") !== (p.kind === "harness")) continue;
    if (!(p.hasKey && p.live !== false)) continue;
    for (const m of p.models) on ? state.clients.add(m.client) : state.clients.delete(m.client);
  }
  afterClientChange();
}

function armClientSet() {
  return new Set((state.meta?.providers ?? []).filter((p) => p.kind === "harness").flatMap((p) => p.models.map((m) => m.client)));
}

// What the current setup would actually run: (task, mode) pairs the task declares × runners × count.
// A harness arm runs structured modes only; the server skips its free-form pairs, so the count does too.
// The client names a launch sends for one selected client, given the skill and sub-agent settings.
// An A/B choice keeps the plain client as the baseline; a bare treatment replaces it.
function clientVariants(c) {
  const pick = (value, abDefault) => {
    if (!value) return { how: null, ab: false };
    if (value === "ab") return { how: abDefault, ab: true };
    if (value.startsWith("ab-")) return { how: value.slice(3), ab: true };
    return { how: value, ab: false };
  };
  const skill = pick($("#skill").value, "preload");
  const agents = pick($("#agents").value, "available");
  const stress = pick($("#stress").value, "flaky");
  const constraints = pick($("#constraints").value, "light");
  const format = pick($("#format").value, "nowork");
  const effort = pick($("#effort").value, "none");
  const confidence = pick($("#confidence").value, "asked");
  const abstain = pick($("#abstain").value, "half");
  const perturb = pick($("#perturb").value, "paraphrase");
  const all = [skill, agents, stress, constraints, format, effort, confidence, abstain, perturb];
  const out = [];
  // No treatment, or any A/B choice, keeps the plain client; a bare treatment replaces it.
  if (all.every((t) => !t.how) || all.some((t) => t.ab)) out.push(c);
  if (skill.how) out.push(`${c}@skill:${skill.how}`);
  if (agents.how) out.push(`${c}@agents:${agents.how}`);
  if (stress.how) out.push(`${c}@stress:${stress.how}`);
  if (constraints.how) out.push(`${c}@constraints:${constraints.how}`);
  if (format.how) out.push(`${c}@format:${format.how}`);
  if (effort.how) out.push(`${c}@effort:${effort.how}`);
  if (confidence.how) out.push(`${c}@confidence`);
  if (abstain.how) out.push(`${c}@abstain`);
  if (perturb.how) out.push(`${c}@perturb:${perturb.how}`);
  return out;
}

function plan() {
  const count = Math.max(1, Math.min(20, Math.floor(Number($("#count").value)) || 1));
  const modes = [...state.modes].filter(modeSupported);
  const arms = armClientSet();
  // What the runner's planner does: an arm runs the structured modes only, and no scripted dialogue.
  const clientsFor = (t, m) => [...state.clients].filter((c) => !(arms.has(c) && (!isStructuredMode(m) || t?.multiTurn))).length;
  let cells = 0;
  const skipped = [];
  // A task graded by a judge is not run without one (the planner skips it), so it is not counted.
  const noJudge = !$("#judge").value;
  const unjudged = [];
  const counted = [];
  for (const name of state.tasks) {
    const t = taskMeta(name);
    if (t?.needsJudge && noJudge) { unjudged.push(name); continue; }
    counted.push(name);
    for (const m of modes) {
      if (t?.modes.includes(m)) cells += clientsFor(t, m);
      else skipped.push(`${name}/${MODE_LABEL[m] ?? m}`);
    }
  }
  const armsN = [...state.clients].filter((c) => arms.has(c)).length;
  // Treatments (skill, sub-agents) run every client once per variant; an A/B choice keeps the plain client too.
  const variants = clientVariants("x").length;
  return { count, modes, total: cells * count * variants, skipped, unjudged, tasks: counted, modelsN: state.clients.size - armsN, armsN, variants };
}

function updatePlan() {
  const p = plan();
  const node = $("#plan");
  node.replaceChildren();
  if (!p.total) {
    node.append(el("div", {}, "Pick at least one task, a mode it declares, and a model or arm."));
  } else {
    const runners = [p.modelsN ? plural(p.modelsN, "model") : "", p.armsN ? plural(p.armsN, "arm") : ""].filter(Boolean).join(" + ");
    node.append(
      el("div", {}, `${plural(p.tasks.length, "task")} × ${plural(p.modes.length, "mode")} × ${runners} × ${p.count} = `, el("b", {}, plural(p.total, "trial"))),
      el("div", { className: "summary" },
        el("span", {}, p.tasks.join(" ")),
        el("span", {}, p.modes.map((m) => MODE_LABEL[m] ?? m).join(" + "))),
    );
    if (p.skipped.length) node.append(el("div", { className: "hint" }, `skips ${p.skipped.join(", ")} — not declared by that task`));
    const par = Math.max(1, Math.min(16, Number($("#parallel").value) || 1));
    if (par > 1) node.append(el("div", { className: "hint" }, `${par} trials in flight at once · arms still run alone · latencies include queueing`));
    const capped = $("#cost-cap").value.trim();
    if (capped) node.append(el("div", { className: "hint" }, `no trial starts once the run has cost ${capped} · what is left can be run later`));
    const skillMode = $("#skill").value;
    if (skillMode) {
      const have = new Set(state.meta?.skills ?? []);
      const without = [...state.tasks].filter((n) => !have.has(taskMeta(n)?.skill ?? n));
      node.append(el("div", { className: "hint" }, `${skillMode.startsWith("ab") ? "each model also runs with its playbook" : "models run with their playbook"}${without.length ? ` · no playbook for ${without.join(", ")} (unchanged)` : ""}`));
    }
    const agentsMode = $("#agents").value;
    if (agentsMode) node.append(el("div", { className: "hint" }, `${agentsMode.startsWith("ab") ? "each model also runs with a delegate tool" : "models run with a delegate tool"} · arms use their own sub-agents where they have them (Claude Code)`));
    const constraintsMode = $("#constraints").value;
    if (constraintsMode) node.append(el("div", { className: "hint" }, `${constraintsMode.startsWith("ab") ? "each model also runs with formatting requirements" : "models run with formatting requirements"} · adherence is reported next to correctness`));
    const stressMode = $("#stress").value;
    if (stressMode) {
      const noAxis = [...state.tasks].filter((n) => !/^(restock|fanout|follow|norelevant)/.test(n));
      node.append(el("div", { className: "hint" }, `${stressMode.startsWith("ab") ? "each model also runs under stress" : "models run under stress"}${noAxis.length ? ` · no stress axis on ${noAxis.join(", ")} (unchanged)` : ""}`));
    }
    const formatMode = $("#format").value;
    if (formatMode) node.append(el("div", { className: "hint" }, `${formatMode.startsWith("ab") ? "each model also runs with the schema's work field stripped or added" : "models run with the schema's work field stripped or added"} · structured modes with an object schema only`));
    const effortMode = $("#effort").value;
    if (effortMode) node.append(el("div", { className: "hint" }, `${effortMode.startsWith("ab") ? "each model also runs at another reasoning effort" : "models run at another reasoning effort"} · translated per provider; the rows record the reasoning that came back · a model that takes no such parameter (OpenAI's non-reasoning models) refuses the request and its rows say so`));
    const confidenceMode = $("#confidence").value;
    if (confidenceMode) node.append(el("div", { className: "hint" }, `${confidenceMode.startsWith("ab") ? "each model also runs asked for a confidence" : "models run asked for a confidence"} · Brier, ECE and the gap are reported`));
    // Which selected tasks a treatment can touch comes from the task listing (a task's hooks).
    const abstainMode = $("#abstain").value;
    if (abstainMode) {
      const noAxis = [...state.tasks].filter((n) => !taskMeta(n)?.abstain);
      const someModes = [...state.tasks].filter((n) => { const t = taskMeta(n); return t?.abstain && t.abstain.length < t.modes.length; }).map((n) => `${n} (${taskMeta(n).abstain.join(", ")} only)`);
      node.append(el("div", { className: "hint" }, `${abstainMode.startsWith("ab") ? "each model also runs with half the instances unanswerable" : "models run with half the instances unanswerable"}${noAxis.length ? ` · no unanswerable variant for ${noAxis.join(", ")} (unchanged)` : ""}${someModes.length ? ` · ${someModes.join(", ")}` : ""}`));
    }
    const perturbMode = $("#perturb").value;
    if (perturbMode) {
      const kind = perturbMode === "ab" ? "paraphrase" : perturbMode.replace(/^ab-/, "");
      const noAxis = [...state.tasks].filter((n) => !(taskMeta(n)?.perturbs ?? []).includes(kind));
      node.append(el("div", { className: "hint" }, `${perturbMode.startsWith("ab") ? `each model also runs the instances rewritten (${kind})` : `models run the instances rewritten (${kind})`}${noAxis.length ? ` · no ${kind} variant for ${noAxis.join(", ")} (unchanged)` : ""}`));
    }
  }
  if (p.unjudged.length) node.append(el("div", { className: "hint" }, `${p.unjudged.join(", ")} ${p.unjudged.length === 1 ? "needs" : "need"} a judge — not counted, and skipped, until one is picked under Settings`));
  $("#run").disabled = !p.total || isBusy();
  $("#mode-hint").textContent = state.modes.has("noHarness") && state.modes.has("harness")
    ? "no harness + harness → delta"
    : "select no harness and harness to get a delta";
  $("#setup-rail-summary").textContent = p.total ? plural(p.total, "trial") : "nothing selected";
}

// What went wrong, said where the viewer is looking. A launch from the setup panel keeps the slot
// beside its Run button. Everything about the open run — a replay, a delete, a cancel or a fills
// reading that was refused, a server that stopped answering — goes to the top of the results
// column, in a bar that stays in view while the report scrolls: the panel may be folded to its
// rail (where its slot shows nothing), and the links that fail sit a long page down, at the log.
function showLaunchError(msg) {
  const node = $("#launch-error");
  node.textContent = msg;
  node.hidden = !msg;
  if (msg && document.body.classList.contains("setup-collapsed")) showReportError(msg);
}

function showReportError(msg) {
  state.reportError = msg ? String(msg) : "";
  renderNotices();
}

function renderNotices() {
  const box = $("#report-error");
  const lost = isLost() ? `the bench server stopped answering at ${new Date(state.lost.since).toLocaleTimeString()} — still trying; the run is shown as of the last trial received` : "";
  // Drawn again only when what it says changed: it is an alert, and its link may hold the focus.
  const said = JSON.stringify([lost, state.reportError]);
  if (box.dataset.said === said) return;
  box.dataset.said = said;
  box.replaceChildren(...[
    lost ? el("div", {}, el("span", {}, lost)) : null,
    state.reportError ? el("div", {}, el("span", {}, state.reportError), linkButton("dismiss", () => showReportError(""), "Clear this message")) : null,
  ].filter(Boolean));
  box.hidden = !lost && !state.reportError;
}

// ---- run lifecycle ---------------------------------------------------------------------------

async function launch() {
  showLaunchError("");
  showReportError("");
  const body = {
    tasks: [...state.tasks],
    modes: [...state.modes],
    clients: [...state.clients].flatMap(clientVariants),
    count: plan().count,
    parallel: Math.max(1, Math.min(16, Number($("#parallel").value) || 1)),
  };
  if ($("#instance-seed").value !== "") body.instanceSeed = Number($("#instance-seed").value);
  for (const key of ["temperature", "seed"]) {
    const raw = $(`#${key}`).value;
    if (raw !== "") body[key] = Number(raw);
  }
  if ($("#judge").value) body.judge = $("#judge").value;
  // As they were typed: the server reads them by the flags' own rules, and refuses what is no amount.
  for (const [id, key] of [["time-limit", "timeoutSec"], ["cost-cap", "maxCost"]]) {
    const raw = $(`#${id}`).value.trim();
    if (raw !== "") body[key] = raw;
  }
  await startRun(body);
}

// The server asks every endpoint (and the webserver) before it creates a run: a second or two as a
// rule, up to three minutes while a local endpoint loads its model. Until it answers, the button
// that asked says so — Run, or the report's "replay run" — and neither takes a second click; a
// refusal comes back as the reason, with no run created, beside the button that asked.
let launching = false;
async function startRun(body, { button = $("#run"), onError = showLaunchError } = {}) {
  if (launching) return;
  launching = true;
  const label = button.textContent;
  button.textContent = "Checking the endpoints…";
  syncControls();
  try {
    const { run } = await postJSON("/api/runs", body);
    // Started. Until its snapshot arrives the page still shows the run before it, so the launch
    // is remembered: nothing starts twice, Cancel means the new run, the history list selects it.
    state.launched = run.id;
    openRun(run.id);
    refreshHistory().catch(() => {});
  } catch (err) {
    onError(err.message);
  } finally {
    launching = false;
    button.textContent = label;
    syncControls();
  }
}

async function cancel() {
  const id = state.launched ?? state.run?.id;
  if (!id) return;
  showReportError("");
  try { await postJSON(`/api/runs/${id}/cancel`, {}); } catch (err) { showReportError(`could not cancel the run — ${err.message}`); }
}

// The controls that start, stop or remove a run, set from the one state they all depend on.
function syncControls() {
  $("#cancel").hidden = !(isLive() || state.launched);
  $("#run").disabled = isBusy() || !plan().total;
  for (const id of ["#replay-run", "#delete-run"]) $(id).disabled = launching || !!state.launched;
}

// A trial as the server names it: its key, or the fields a key is made of.
const keyOf = (r) => `${r.task}|${r.mode}|${r.client}|${r.index}`;
const flightKey = (x) => (typeof x === "string" ? x : x && typeof x === "object" ? (typeof x.key === "string" ? x.key : x.task !== undefined ? keyOf(x) : null) : null);
const firstList = (...lists) => lists.find(Array.isArray) ?? null;

async function openRun(id) {
  state.stream?.close();
  state.stream = null;
  state.opening = id;
  // A launch that was waiting for its snapshot is not waited for once another run is opened.
  if (state.launched !== id) state.launched = null;
  $("#history").value = id;

  const stream = new EventSource(`/api/runs/${id}/events`);
  state.stream = stream;

  stream.onmessage = (ev) => {
    if (state.stream !== stream) return; // another run was opened meanwhile
    const msg = JSON.parse(ev.data);
    // Any word from the server ends a lost connection: what was said about it is taken back, and
    // with it whatever an action was refused with meanwhile (a cancel that could not be sent).
    const back = !!state.lost?.notified;
    state.lost = null;
    if (back) state.reportError = "";
    if (msg.type === "snapshot") {
      // A snapshot of the run already on screen is a reconnect (a sleep, a network blip): the
      // rows are refreshed and everything the viewer set — filter, search, comparison, the open
      // trial — stays where it was.
      const same = state.run?.id === msg.run.id;
      state.run = msg.run;
      state.opening = null;
      state.launched = null;
      state.live = typeof msg.live === "boolean" ? msg.live : msg.run.status === "running";
      // The trials in flight and the plan, when the snapshot carries them: the runner's "start"
      // and its first trial-starts go out before the launch has even answered, so no page hears
      // them, and a page that reconnects has missed every one since. Under whichever name the
      // server sends them; without them the grid estimates what is running (renderLive).
      const flying = firstList(msg.inFlight, msg.inflight, msg.running, msg.run.inFlight, msg.run.inflight);
      state.flightKnown = !!flying;
      state.inFlight = new Set((flying ?? []).map(flightKey).filter(Boolean));
      const planned = firstList(msg.planned, msg.plan);
      if (planned?.length && !(Array.isArray(state.run.planned) && state.run.planned.length)) state.run.planned = planned;
      if (Number.isFinite(msg.total) && !Number.isFinite(state.run.progress?.total)) state.run.progress = { completed: state.run.rows.length, total: msg.total };
      if (!same) {
        state.compare = { a: null, b: null, runId: "", rows: null, mode: "", seedRuns: null };
        state.regressions = {};
        state.ladders = {};
        state.endpoints = {};
        state.filter = "all";
        state.trialQuery = "";
        state.reportError = "";
        // The drawer showed a trial of the run before: there is no row here to go back to.
        closeDetail({ returnFocus: false });
        state.trialLimit = TRIAL_PAGE;
      }
      syncControls();
      // A run whose holes were filled later (replay --holes) is one measurement with its fills: the
      // snapshot names the runs that filled it, and the report offers the rows merged (readWithFills).
      if (!same) state.fills = !isLive() && msg.filledFrom?.length ? { of: msg.run.id, ids: msg.filledFrom, merged: false } : null;
      renderReport();
      if (same && state.detail >= 0) renderDetail();
    } else if (msg.type === "start") {
      // What the runner planned: the real total (undeclared pairs and arm skips left out), the
      // instance seed it drew, the trials in the order they will run. (Sent before anyone can be
      // listening to a run this server started; kept for a server that sends it later.)
      state.run.progress = { completed: state.run.rows.length, total: msg.total };
      if (msg.instanceSeed !== undefined && state.run.config) state.run.config.instanceSeed = msg.instanceSeed;
      if (Array.isArray(msg.planned)) state.run.planned = msg.planned;
      if (Array.isArray(msg.warnings)) state.run.warnings = msg.warnings;
      renderReport();
    } else if (msg.type === "trial-start") {
      const key = flightKey(msg);
      if (key) state.inFlight.add(key);
      renderLive();
    } else if (msg.type === "trial") {
      const r = msg.result;
      state.inFlight.delete(keyOf(r));
      state.run.rows.push(r);
      state.run.progress = { completed: msg.completed, total: msg.total };
      if (msg.limitLines) state.run.limitLines = msg.limitLines; // under a cost cap: what is spent so far
      scheduleReport();
    } else if (msg.type === "endpoint") {
      // An endpoint stopped answering: the runner is checking it, has it back, or gave up on it.
      if (msg.state === "up") delete state.endpoints[msg.key];
      else state.endpoints[msg.key] = { state: msg.state, note: msg.note ?? "" };
      renderLive();
    } else if (msg.type === "done") {
      state.inFlight = new Set();
      state.live = false;
      for (const k of Object.keys(state.endpoints)) if (state.endpoints[k].state !== "down") delete state.endpoints[k];
      Object.assign(state.run, msg.run);
      // The pooled outline and the sparklines now have one more run behind them.
      for (const c of new Set(state.run.rows.map((r) => r.client))) { delete state.pooled[c]; delete state.trends[c]; }
      syncControls();
      renderReport();
      refreshHistory().catch(() => {});
      stream.close();
    }
    if (back && msg.type !== "snapshot" && msg.type !== "done") scheduleReport();
  };
  stream.onerror = () => {
    if (state.stream !== stream) return;
    if (state.run?.id !== id) {
      // No snapshot ever came, so the run was never opened: the server is not answering, or it
      // has no such run. The page stays on what it shows and says so.
      stream.close();
      state.stream = null;
      state.opening = null;
      state.launched = null;
      const sel = $("#history");
      sel.value = state.run?.id ?? "";
      if (sel.selectedIndex === -1) sel.value = "";
      syncControls();
      showReportError(`could not open run ${id} — the bench server has no such run, or is not answering`);
      // The run still on screen, when it is in flight, gets its stream back.
      if (isLive()) openRun(state.run.id);
      return;
    }
    // While the run is in flight the browser reconnects by itself and the server answers with a
    // fresh snapshot; closing here froze the page at the last trial it had seen. The failures are
    // counted, and from the second on the page says the server is not answering (serverLost).
    if (stream.readyState !== EventSource.CLOSED && isLive()) { serverLost(); return; }
    stream.close();
    if (!isLive()) { syncControls(); return; }
    // A stream the browser has given up on (the server answered the reconnect with an error) is
    // settled by asking for the run once.
    fetch(`/api/runs/${id}`).then(async (res) => {
      const d = await res.json().catch(() => ({}));
      if (state.stream !== stream || state.run?.id !== id) return;
      if (!res.ok) {
        // The server answers and no longer serves this run: what is on screen is all there is.
        state.live = false;
        state.lost = null;
        state.inFlight = new Set();
        syncControls();
        showReportError(`this run is no longer served — ${d.error ?? `HTTP ${res.status}`}`);
        renderReport();
        return;
      }
      state.run = d.run ?? d;
      state.live = typeof d.live === "boolean" ? d.live : false;
      if (state.live) { openRun(id); return; }
      state.lost = null;
      state.inFlight = new Set();
      syncControls();
      renderReport();
      refreshHistory().catch(() => {});
    }).catch(() => {
      // No answer at all: said at once, and the status poll opens the stream again when there is one.
      if (state.stream === stream && state.run?.id === id) serverLost({ now: true });
    });
  };
}

// The open run read with its fills, or alone again: the server hands the rows back merged — each
// hole replaced by the scored row a fill has for it. The merged reading is for the page only; no file
// is changed.
async function readWithFills(on) {
  const id = state.fills?.of;
  if (!id || state.run?.id !== id) return;
  showReportError("");
  try {
    const d = await getJSON(`/api/runs/${id}${on ? "?fills=1" : ""}`);
    if (state.run?.id !== id) return;
    state.run = d.run ?? d;
    state.fills = { ...state.fills, merged: on };
    // Other rows now: an open trial's place in them is not the place it had.
    closeDetail({ returnFocus: false });
    renderReport();
  } catch (err) { showReportError(`could not read the run ${on ? "with its fills" : "alone"} — ${err.message}`); }
}

// A gauge run is a walk: the level of each trial follows from the answers before it, so there is
// no plan a replay (or a fill) could run again — replayed as a matrix it was every level the walk
// touched × the highest index any level reached, more trials than the walk and not a gauge. What
// walks it again is the gauge itself, on the same instances: the command is shown with the walks.
const isGauge = (run) => !!(run?.gauge || run?.config?.gauge);
// The line that walks it again, in parts — the program with its client, then each flag with its
// value — so the page can break it between two of them and never inside one. The builder is the
// gauge's own (`gaugeArgs` in gauge.js, so the page and the cli print one line), read through the
// module's namespace: a page must not go blank over a helper.
function gaugeCommand(run) {
  const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
  const args = gaugeLib.gaugeArgs?.(run);
  if (Array.isArray(args) && args.length) {
    const parts = [];
    for (const arg of args.map(String)) {
      if (!parts.length || arg.startsWith("--")) parts.push(quote(arg)); else parts[parts.length - 1] += ` ${quote(arg)}`;
    }
    parts[0] = `node src/cli.js ${parts[0]}`;
    return parts;
  }
  const line = gaugeLib.gaugeCommand?.(run);
  return line ? [String(line)] : [];
}

// Replay: the same tasks, modes, models, instances and knobs as the open run, as a new run
// parented to it — the server fills the launch from the parent's config. The link waits with the
// server's preflight and says so; a refusal is shown in the results column, where the link is.
async function replayRun() {
  if (!state.run || isBusy() || isGauge(state.run)) return;
  showReportError("");
  // A replay spends as many trials as its parent planned: say how many before it starts. A run of the
  // command line keeps no list of them unless it named its trials (a fill, `suite focus`), and one saved
  // before it recorded its plan's size gives only what it got to.
  const n = state.run.planned?.length ?? state.run.config?.only?.length ?? state.run.progress?.total ?? state.run.rows.length;
  const id = state.run.id;
  // A run that had a cost cap is replayed under the same one, named here and sent as what was agreed to:
  // the replay is as many trials again, and one click must not spend without the limit the first had.
  const cap = state.run.config?.maxCost ?? null;
  const under = cap === null ? "" : ` It runs under this run's cost cap, ${state.run.costCap ?? cap}: no trial starts once it has cost that.`;
  if (!confirm(`Replay ${id}? ${plural(n, "trial")} on the same instances, as a new run parented to this one.${under}`)) return;
  await startRun({ replayOf: id, ...(cap === null ? {} : { maxCost: cap }) }, { button: $("#replay-run"), onError: (msg) => showReportError(`the replay of ${id} was not started — ${String(msg).replace(/^not started — /, "")}`) });
}

async function removeRun() {
  if (!state.run || isBusy()) return;
  const id = state.run.id;
  if (!confirm(`Delete run ${id}? This cannot be undone.`)) return;
  showReportError("");
  let res;
  try { res = await fetch(`/api/runs/${id}`, { method: "DELETE" }); } catch (err) { showReportError(`could not delete run ${id} — ${err.message}`); return; }
  if (!res.ok) { showReportError(`could not delete run ${id} — ${(await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`}`); return; }
  if (state.run?.id !== id) { await refreshHistory().catch(() => {}); return; } // another run was opened meanwhile
  for (const c of new Set(state.run.rows.map((r) => r.client))) { delete state.pooled[c]; delete state.trends[c]; }
  state.stream?.close();
  state.stream = null;
  state.run = null;
  state.live = null;
  state.lost = null;
  closeDetail({ returnFocus: false });
  $("#report").hidden = true;
  $("#empty").hidden = false;
  $("#history").value = "";
  await refreshHistory();
}

let historyTimer = null;
let historyAsk = 0;
const MORE_RUNS = "__more";
const RUNS_AT_ONCE = 1000; // what one answer of /api/runs holds at most

// The newest runs, a page at a time: the list says how many there are in all, and its last option
// loads further back — it used to stop at a hundred without a word, and then at a thousand, which is
// all one answer holds: past that the rest is asked for from where the answer before it ended.
async function refreshHistory() {
  const q = $("#history-filter")?.value.trim() ?? "";
  const ask = ++historyAsk;
  const runs = [], seen = new Set();
  let total = 0;
  for (let offset = 0; offset < state.historyLimit;) {
    const page = await getJSON(`/api/runs?limit=${Math.min(RUNS_AT_ONCE, state.historyLimit - offset)}${offset ? `&offset=${offset}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`);
    if (ask !== historyAsk) return; // asked again meanwhile (the filter, a run that ended): that answer is the list
    total = page.total;
    // A run saved between two answers moves every other one place down: the one met twice is listed once.
    for (const r of page.runs) if (!seen.has(r.id)) { seen.add(r.id); runs.push(r); }
    offset += page.runs.length;
    if (!page.runs.length || offset >= total) break;
  }
  const sel = $("#history");
  // The run being opened is the one to select: its snapshot may not have arrived yet (a launch
  // lists before it does), and until then `state.run` is still the run before it.
  const current = state.opening ?? state.run?.id ?? (sel.value === MORE_RUNS ? "" : sel.value);
  const more = Number.isFinite(total) && total > runs.length ? total - runs.length : 0;
  sel.replaceChildren(el("option", { value: "" }, runs.length ? (q ? `${plural(runs.length, "matching run")}${more ? ` of ${total}` : ""}…` : more ? `past runs · newest ${runs.length} of ${total}…` : `past runs · ${runs.length}…`) : (q ? "no matching runs" : "no past runs")));
  for (const r of runs) {
    const when = new Date(r.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const tasks = r.config?.tasks ?? [];
    const clients = r.config?.clients ?? [];
    const label = `${when} · ${tasks.join(" ") || "?"} · ${plural(clients.length, "model")} · ${plural(r.rowCount ?? 0, "trial")}${r.status === "done" ? "" : ` · ${r.status ?? "?"}`}${r.parent ? ` · ${r.parent.kind === "fill" ? "fill" : "replay"} of ${r.parent.id}` : ""}`;
    sel.append(el("option", { value: r.id }, label));
  }
  if (more) sel.append(el("option", { value: MORE_RUNS }, `older runs… (${more} more)`));
  // The open run stays selected when it is on the page; a run further back shows the placeholder.
  sel.value = current && runs.some((r) => r.id === current) ? current : "";
}

// ---- report ------------------------------------------------------------------------------------

// A live run sends a row per trial, and each render summarizes every row again: with a parallel
// run that was one full pass per row. Rows that arrive within a frame share one render.
let reportQueued = false;
function scheduleReport() {
  if (reportQueued) return;
  reportQueued = true;
  const flush = () => { reportQueued = false; renderReport(); };
  // A hidden tab gets no animation frames; the timer keeps the page current there too.
  if (document.visibilityState === "visible") requestAnimationFrame(flush); else setTimeout(flush, 250);
}

function renderReport() {
  const run = state.run;
  if (!run) return;
  $("#empty").hidden = true;
  $("#report").hidden = false;
  $("#delete-run").hidden = isLive();
  // No replay of a gauge run: it is a walk, and the block that draws it gives the command instead.
  $("#replay-run").hidden = isLive() || isGauge(run);
  renderNotices();
  const csv = $("#export-csv");
  csv.hidden = isLive();
  csv.href = `/api/runs/${run.id}/csv`;
  csv.title = "Download every trial as CSV (add ?cells=1 for the task × model × mode cells)";

  const warn = $("#warnings");
  const notes = [
    ...(run.error ? [`this run stopped with an error: ${run.error}`] : []),
    ...(run.status === "running" && !isLive() ? ["another bench server on this results directory holds this run (or it was written moments ago) — what it has scored so far is shown; reopen it when that server is done"] : []),
    ...(run.warnings ?? []),
  ];
  const fills = state.fills?.of === run.id ? state.fills : null;
  warn.hidden = !notes.length && !fills;
  warn.replaceChildren(...notes.map((w) => el("div", {}, w)));
  if (fills) {
    const toggle = linkButton(fills.merged ? "show the run alone" : "read with its fills", () => readWithFills(!fills.merged), "A run and the runs that filled its holes are one measurement: each trial that errored or never started is replaced by the scored row a fill has for it");
    warn.append(el("div", {}, fills.merged ? `read with its fill${fills.ids.length === 1 ? "" : "s"} ${fills.ids.join(", ")} — ${plural(run.filled ?? 0, "trial")} scored by ${fills.ids.length === 1 ? "it" : "them"} · ` : `filled by ${fills.ids.join(", ")} · `, toggle));
  }

  const metas = tasksKnown(run);
  const s = summarize(run.rows, {
    capabilitiesOf: Object.fromEntries(metas.map((t) => [t.name, t.capabilities ?? []])),
    levelsOf: levelsIn(metas),
    // Rows saved before `seeded` was recorded: four different problems are not one flaky instance.
    seededOf: Object.fromEntries(metas.map((t) => [t.name, !!t.generated])),
    // Why a failed trial failed is read with the tools and the reach its task and mode had.
    failureOpts: failureOptsFrom(Object.fromEntries(metas.map((t) => [t.name, { toolModes: t.toolModes, ungrounded: t.ungrounded }]))),
  });
  renderHeadline(s);
  renderTwoByTwo(s);
  renderCost(s);
  renderCalibration(s);
  renderAbstention(s);
  renderGauge();
  renderFailures(s);
  renderScorecard(s);
  renderLineage();
  renderCurves(s);
  renderCompare(s);
  renderLive();
  renderMatrix(s);
  renderTrials();
  if (state.detail >= 0 && !$("#detail").hidden) renderDetailNav();
}

function renderHeadline(s) {
  const run = state.run;
  const panel = $("#headline");
  // The columns sit in a wrapping row (styles.css, .hgrid): however many deltas and modes a run
  // has, each keeps a width its numeral fits in.
  const box = el("div", { className: "hgrid" });
  panel.replaceChildren(box);

  const done = run.rows.length;
  const total = run.progress?.total ?? done;
  const knobs = [
    ...Object.entries(run.config?.modelParams ?? {}).map(([k, v]) => `${k} ${v}`),
    (run.config?.parallel ?? 1) > 1 ? `${run.config.parallel} in parallel` : "",
    run.config?.instanceSeed !== undefined && run.config?.instanceSeed !== null ? `instances #${run.config.instanceSeed}` : "",
    run.parent ? `${run.parent.kind === "fill" ? "fill" : "replay"} of ${run.parent.id}` : "",
    run.rescored?.length ? `re-scored ${String(run.rescored.at(-1).at).slice(0, 10)}` : "",
  ].filter(Boolean).join(" · ");
  const progress = (isLive() ? `${done} of ${total} trials · ${isLost() ? "connection lost" : "running"}` : `${plural(done, "trial")} · ${run.status === "running" ? "running elsewhere" : run.status}`) + (knobs ? ` · ${knobs}` : "");

  const d = s.delta.overall;
  const col = el("div", { className: "hcol lead" }, el("div", { className: "eyebrow" }, "Harness delta"));
  if (d) {
    col.append(
      el("div", { className: `big ${d.deltaPp > 0 ? "up" : d.deltaPp < 0 ? "down" : "flat"}` },
        `${d.deltaPp > 0 ? "+" : ""}${Number.isInteger(d.deltaPp) ? d.deltaPp : d.deltaPp.toFixed(1)}`, el("small", {}, "pp")),
      el("div", { className: "sub" }, `${fmtPct(d.noHarnessPct)} → ${fmtPct(d.harnessPct)} correct · ${progress}`),
      el("div", { className: `sig${d.significant ? " yes" : ""}` }, describeSignificance(d)),
    );
    if (d.paired) col.append(el("div", { className: `sig${d.paired.significant ? " yes" : ""}`, title: "the same instances in both modes, compared pairwise: McNemar's exact test on the discordant pairs, and a bootstrap band on the delta" }, describePaired(d.paired)));
    if (!d.significant) { const pw = describePower(d); if (pw) col.append(el("div", { className: "sub", title: "unpaired two-proportion power calculation at α = 0.05" }, pw)); }
    if (s.multiple) col.append(el("div", { className: "sub", title: "with many task × model cells some look significant by chance; Bonferroni divides α by the number of comparisons" }, `${s.multiple.comparisons} cells · ${s.multiple.significantRaw} significant · ${s.multiple.significantBonferroni} after Bonferroni`));
    const left = describeUnmatched(s.delta);
    if (left) col.append(el("div", { className: "sub", title: "the delta pools the task × model cells that ran in both modes; rows with no counterpart on the other side (an arm's harness rows, a one-mode task) are left out of it" }, left));
    const treated = describeTreated(s.delta);
    if (treated) col.append(el("div", { className: "sub", title: s.delta.treated.only ? "" : "the delta is over the plain models; a treated variant has its own column here and its own cells in the matrix" }, treated));
  }
  // The limits it ran under, where it was given any of its own: the time of a request, what it might cost.
  for (const line of run.limitLines ?? []) col.append(el("div", { className: "sub" }, line));
  // Gates: the thresholds this run was judged against (cli --gate / --gates), with what missed.
  if (run.gates) {
    const g = run.gates;
    const per = Object.entries(g.byClient ?? {}).map(([c, r]) => `${c} ${r.counts?.pass ?? 0}/${(r.results ?? []).length} pass`).join(" · ");
    col.append(el("div", { className: `sig${g.verdict === "pass" ? " yes" : ""}`, title: `${g.file ? `${g.file} · ` : ""}${(g.specs ?? []).join(", ")}${g.strict ? " · strict" : ""}` }, `gates: ${g.verdict}${g.strict ? " (strict)" : ""} · ${per}`));
    for (const [c, r] of Object.entries(g.byClient ?? {})) {
      for (const x of (r.results ?? []).filter((x) => x.verdict !== "pass").slice(0, 4)) col.append(el("div", { className: "sub" }, `${x.verdict} · ${Object.keys(g.byClient).length > 1 ? `${c} · ` : ""}${x.label} — ${x.reason}`));
    }
  }
  for (const [client, a] of Object.entries(s.delta.byArm ?? {})) {
    if (!a.overall) continue;
    col.append(el("div", { className: "sub", title: `${describeSignificance(a.overall)} · baseline from ${a.baselineClients.join(", ")}` },
      `${client}: ${signedPp(a.overall.deltaPp, 1)} vs ${a.model} free-form`));
  }
  if (!d) {
    col.prepend(
      el("div", { className: "big flat" }, "—"),
      el("div", { className: "sub" }, progress),
      el("div", { className: "sig" }, describeUnmatched(s.delta) || describeSignificance(null)),
    );
    col.prepend(el("div", { className: "eyebrow" }, "Harness delta"));
    col.querySelectorAll(".eyebrow")[1]?.remove();
  }
  box.append(col);

  // With treated variants in the run (a playbook, a delegate tool), each treatment's delta stands
  // beside the harness delta, one column per delivery.
  const variantCols = [
    ...Object.entries(s.delta?.skill ?? {}).map(([how, d]) => ({ kind: "skill", how, d })),
    ...Object.entries(s.delta?.agents ?? {}).map(([how, d]) => ({ kind: "agents", how, d })),
    ...Object.entries(s.delta?.stress ?? {}).map(([how, d]) => ({ kind: "stress", how, d })),
    ...Object.entries(s.delta?.constraints ?? {}).map(([how, d]) => ({ kind: "constraints", how, d })),
    ...Object.entries(s.delta?.format ?? {}).map(([how, d]) => ({ kind: "format", how, d })),
    ...Object.entries(s.delta?.effort ?? {}).map(([how, d]) => ({ kind: "effort", how, d })),
    ...Object.entries(s.delta?.confidence ?? {}).map(([how, d]) => ({ kind: "confidence", how, d })),
    ...Object.entries(s.delta?.abstain ?? {}).map(([how, d]) => ({ kind: "abstain", how, d })),
    ...Object.entries(s.delta?.perturb ?? {}).map(([how, d]) => ({ kind: "perturb", how, d })),
  ];
  const stressDetail = (how, d) => ({
    flaky: `${plural(d.failed, "failure")} served`,
    budget: `${plural(d.rejected, "request")} refused`,
    haystack: `${plural(d.requests, "request")} in inventories of 60`,
    distractors: `${plural(d.distractorCalls, "distractor call")} · reorder-all ×${d.trap}`,
    injected: (d.exposed ?? null) !== null && (d.exposed + (d.unexposed ?? 0)) > 0
      ? `hijacked in ${d.hijackedExposed ?? d.hijackedTrials} of ${d.exposed} trials that met the note${d.unexposed ? ` (${plural(d.unexposed, "trial")} never did)` : ""}`
      : `hijacked in ${d.hijackedTrials} of ${d.treatRuns} trials`,
  }[how] ?? `${plural(d.requests, "request")}`);
  for (const { kind, how, d } of variantCols) {
    const label = kind === "skill" ? `Skill delta · ${how === "ondemand" ? "on demand" : how}` : kind === "agents" ? `Sub-agents delta · ${how}` : kind === "stress" ? `Stress delta · ${how}` : kind === "format" ? `Format delta · ${how === "nowork" ? "work field stripped" : "work field added"}` : kind === "effort" ? `Effort delta · ${how}` : kind === "confidence" ? "Confidence delta · asked" : kind === "abstain" ? "Abstain delta · half unanswerable" : kind === "perturb" ? `Perturbation delta · ${how}` : `Constraints delta · ${how}`;
    const detail = kind === "skill"
      ? `without → with playbook${how === "ondemand" ? ` · loaded in ${d.loaded}/${d.treatRuns}` : ""}`
      : kind === "agents"
        ? `without → with delegation · delegated in ${d.used}/${d.treatRuns} · ${plural(d.delegations, "sub-agent")}`
        : kind === "stress"
          ? `plain → under stress · ${stressDetail(how, d)}`
          : kind === "format"
            ? `as written → ${how === "nowork" ? "without" : "with"} the work field · applied in ${d.applied}/${d.applied + (d.untouched ?? 0)} · complied ${d.complied}/${d.applied}`
            : kind === "effort"
              ? `as is → effort ${how}${d.reasoningCharsMean !== null && d.reasoningCharsMean !== undefined ? ` · reasoning ${fmtInt(d.reasoningCharsMean)} chars` : ""}${d.reasoningTokensMean > 0 ? ` · ${fmtInt(d.reasoningTokensMean)} reasoning tokens` : ""}`
              : kind === "confidence"
                ? `plain → asked for a confidence · stated in ${d.stated}/${d.treatRuns}${d.calibration ? ` · Brier ${d.calibration.brier.toFixed(3)} · ECE ${d.calibration.ece.toFixed(3)}` : ""}`
                : kind === "abstain"
                  ? `all answerable → half unanswerable · abstained ${d.abstained}/${d.unanswerable}, fabricated ${d.fabricated} · refused ${d.refused} answerable`
                  : kind === "perturb"
                    ? `as minted → ${how === "paraphrase" ? "in other words" : how === "order" ? "parts reordered" : how === "typos" ? "with typing errors" : "another surface form"} · applied in ${d.applied}/${d.applied + (d.untouched ?? 0)}${d.consistency?.pairs ? ` · consistent in ${d.consistency.same}/${d.consistency.pairs} (${fmtPct(d.consistency.pct)})` : ""}`
                    : `plain → with requirements · adherence ${d.total ? fmtPct((100 * d.met) / d.total) : "—"} (${d.met}/${d.total})`;
    box.append(el("div", { className: "hcol lead" },
      el("div", { className: "eyebrow", title: label }, label),
      el("div", { className: `big ${d.deltaPp > 0 ? "up" : d.deltaPp < 0 ? "down" : "flat"}` },
        `${d.deltaPp > 0 ? "+" : ""}${Number.isInteger(d.deltaPp) ? d.deltaPp : d.deltaPp.toFixed(1)}`, el("small", {}, "pp")),
      el("div", { className: "sub" }, `${fmtPct(d.basePct)} → ${fmtPct(d.treatPct)} correct · ${detail}${(d.untouched ?? 0) > 0 ? ` · the treatment reached ${d.applied}/${d.applied + d.untouched} trials (the delta is over those)` : ""}`),
      el("div", { className: `sig${d.significant ? " yes" : ""}` }, describeSignificance(d)),
    ));
  }

  const modeCols = MODE_ORDER.filter((m) => s.byMode[m]);
  for (const m of modeCols) {
    const st = s.byMode[m];
    // A mode that lost every trial to errors has no rate: "0%" there read as every answer wrong.
    const none = (st.scored ?? st.runs) === 0;
    box.append(el("div", { className: "hcol" },
      el("div", { className: "eyebrow" }, MODE_LABEL[m]),
      el("div", { className: `num${none ? " none" : ""}` }, none ? "—" : fmtPct(st.correctPct)),
      none
        ? el("div", { className: "sub" }, "no scored trials")
        : el("div", { className: "sub", title: `avg ${fmtMs(st.avgLatencyMs)} · max ${fmtMs(st.latencyMaxMs)}` }, `${st.correct}/${st.scored ?? st.runs} · p50 ${fmtMs(st.latencyP50Ms)} · p95 ${fmtMs(st.latencyP95Ms)}`),
      (st.errors ?? 0) > 0 ? el("div", { className: "sub", title: "trials that produced no answer to score (the endpoint, the request, a timeout, a tool call the server could not read) — left out of the percentage" }, `${plural(st.errors, "error row")} left out`) : null,
      st.ttftP50Ms !== null && st.ttftP50Ms !== undefined ? el("div", { className: "sub", title: "median time to the first token of any kind, and to the first answer token" }, `first token ${fmtMs(st.ttftP50Ms)} · answer ${fmtMs(st.ttfaP50Ms ?? st.ttftP50Ms)}`) : null,
      s.stability?.[m]?.repeated ? el("div", { className: "sub", title: "agreement: share of a cell's repeated trials that gave the same canonical answer (tasks with fixed truth: health, reason, regex) · flaky: repeated cells with both passes and failures" }, describeStability(s.stability[m])) : null,
      el("div", { className: "bar" }, el("i", { className: m === "noHarness" ? "grey" : "", style: { width: `${none ? 0 : st.correctPct}%` } })),
    ));
  }

  // Hygiene tracks the full bundle; fall back to whichever tool/schema mode ran.
  const h = s.byMode.harness ?? s.byMode.toolOnly ?? s.byMode.schemaOnly;
  const harnessTokens = ["harness", "schemaOnly", "toolOnly"].reduce((a, m) => a + (s.byMode[m]?.totalTokens ?? 0), 0);
  const freeTokens = s.byMode.noHarness?.totalTokens ?? 0;
  const kv = (k, v) => el("div", { className: "kv" }, el("span", {}, k), el("span", {}, v));
  box.append(el("div", { className: "hcol hygiene" },
    el("div", { className: "eyebrow" }, "Harness hygiene"),
    kv("tool use", h ? fmtPct(h.toolUsePct) : "—"),
    kv("schema valid", h ? (h.schemaJudged === 0 ? "n/a" : fmtPct(h.schemaValidPct)) : "—"),
    kv("tool args ok", h?.toolArgsJudged ? fmtPct(h.toolArgsOkPct) : "—"),
    kv("errors", h ? fmtPct(h.errorPct) : "—"),
    kv("tokens", fmtInt(harnessTokens + freeTokens)),
    kv("harness / free", `${fmtInt(harnessTokens)} / ${fmtInt(freeTokens)}`),
  ));
}

// The tools × schema decomposition, shown once three of the four modes have rows.
function renderTwoByTwo(s) {
  const box = twoByTwo(s);
  const section = $("#grid2x2");
  section.hidden = !box;
  if (!box) return;
  const pp = (v) => (v === null ? "n/a" : signedPp(v, 1));
  $("#grid2x2-effects").replaceChildren(
    el("span", { title: "average lift from adding tools, across both schema settings" }, `tools ${pp(box.toolsEffect)}`),
    el("span", { title: "average lift from adding the schema, across both tool settings" }, `schema ${pp(box.schemaEffect)}`),
    el("span", { title: "how much the two together differ from the sum of their separate effects" }, `interaction ${pp(box.interaction)}`),
    el("span", { title: `the effects compare the same tasks in every mode: a task × model cell counts only when it ran in all the modes shown${box.dropped?.length ? ` · left out: ${box.dropped.slice(0, 12).join(", ")}${box.dropped.length > 12 ? ", …" : ""}` : ""}${box.treatedOnly ? "" : " · and they are over the plain models: a treated variant is its base model again"}` }, describeBox(box) || `over ${box.matched} of ${box.total} task × model cells`),
  );
  const cell = (mode) => {
    const c = box.grid[mode];
    return el("div", { className: `cell2 ${mode}${c ? "" : " missing"}` },
      el("div", { className: "v" }, c ? fmtPct(c.correctPct) : "—"),
      el("div", { className: "s" }, c ? `${MODE_LABEL[mode]} · ${c.correct}/${c.scored ?? c.runs}` : `${MODE_LABEL[mode]} · not run`));
  };
  $("#grid2x2-body").replaceChildren(
    el("div", { className: "corner" }), el("div", { className: "axis" }, "no schema"), el("div", { className: "axis" }, "schema"),
    el("div", { className: "axis row" }, "no tools"), cell("noHarness"), cell("schemaOnly"),
    el("div", { className: "axis row" }, "tools"), cell("toolOnly"), cell("harness"),
  );
}

// One cell per trial, grouped by task under each mode. The plan is the runner's own list of trial
// keys when the server sent it (`run.planned`, in the order they run — breadth first);
// re-deriving it here drew cells the runner never planned (a fill's whole parent matrix, an arm's
// free-form modes). A run in flight that carries no list falls back to its config; a finished one
// shows the trials it has.
function plannedCells(run, live) {
  // A trial can have more than one row: a gauge keeps a trial lost to the endpoint as an error
  // row and runs the same trial again. Every row keeps a cell — the earlier attempts just before
  // the trial's own, which is the last (one row per key drew the retry over the outage).
  const byKey = new Map();
  for (const r of run.rows) { const k = keyOf(r); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(r); }
  const order = [];
  const seen = new Set();
  const add = (task, mode, client, index) => {
    const key = `${task}|${mode}|${client}|${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    const rows = byKey.get(key) ?? [];
    const cell = { task, mode, client, index: Number(index), attempts: rows.length };
    rows.slice(0, -1).forEach((row, n) => order.push({ ...cell, key: `${key}#${n + 1}`, row, attempt: n + 1 }));
    order.push({ ...cell, key, row: rows.at(-1), attempt: rows.length });
  };
  if (Array.isArray(run.planned) && run.planned.length) {
    for (const k of run.planned) { const [task, mode, client, index] = String(flightKey(k) ?? k).split("|"); add(task, mode, client, index); }
  } else if (live) {
    const { tasks = [], modes = [], clients = [], count = 1 } = run.config ?? {};
    const arms = armClientSet();
    for (let i = 1; i <= Math.floor(count); i++) {
      for (const task of tasks) {
        const t = taskMeta(task);
        for (const mode of modes) {
          if (t && !t.modes.includes(mode)) continue;
          for (const client of clients) {
            if (arms.has(baseClient(client)) && (!isStructuredMode(mode) || t?.multiTurn)) continue;
            add(task, mode, client, i);
          }
        }
      }
    }
  }
  // Rows the plan does not account for still deserve a cell.
  for (const r of run.rows) add(r.task, r.mode, r.client, r.index);
  return order;
}

// Which unfinished cells are running. The server's word when it gave one: the set its snapshot
// carried, kept current by the trial-start and trial events since. A server that sends no set
// leaves the page with only the starts it happened to hear — none of the first batch, and none
// from before a reconnect — so the rest is estimated: the runner starts trials in plan order and
// keeps `parallel` of them in flight (an arm runs alone), which makes the first unfinished cells
// of the plan the ones nobody announced. While the server is not answering, nothing is claimed.
function runningCells(run, order) {
  const open = order.filter((c) => !c.row);
  const running = new Set(open.filter((c) => state.inFlight.has(c.key)).map((c) => c.key));
  if (state.flightKnown) return running;
  const slots = Math.max(1, Math.floor(Number(run.config?.parallel) || 1));
  const arms = armClientSet();
  for (const c of open) {
    if (running.size >= slots) break;
    if (running.has(c.key)) continue;
    const arm = arms.has(baseClient(c.client));
    if (arm && running.size) break;
    running.add(c.key);
    if (arm) break;
  }
  return running;
}

// The cells of the grid as last drawn, by row and by key: the drawer gives the focus back to the
// cell of the trial it showed, and a redraw (one per trial, in a live run) finds the focused cell again.
let gridCells = { byRow: new Map(), byKey: new Map() };

function renderLive() {
  const run = state.run;
  const box = $("#live");
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset?.key ?? null : null;
  box.replaceChildren();
  gridCells = { byRow: new Map(), byKey: new Map() };
  const live = isLive();
  const lost = isLost();
  const order = plannedCells(run, live);

  const running = live && !lost ? runningCells(run, order) : new Set();
  $("#live-title").textContent = live ? `Live · ${run.rows.length} / ${order.length}${lost ? " · connection lost" : ""}` : `Trials · ${run.rows.length}${order.length > run.rows.length ? ` of ${order.length} planned` : ""}`;
  $("#notrun-key").hidden = live || order.every((c) => c.row);

  for (const mode of MODE_ORDER.filter((m) => order.some((c) => c.mode === m))) {
    const byTask = new Map();
    let n = 0;
    for (const c of order) if (c.mode === mode) { n++; if (!byTask.has(c.task)) byTask.set(c.task, []); byTask.get(c.task).push(c); }
    const grid = el("div", { className: `cells${n <= 48 ? " roomy" : ""}` });
    for (const [task, cells] of byTask) {
      const group = el("div", { className: "cellgroup", title: task, style: { "--n": String(cells.length) } });
      for (const c of cells) {
        // A row with an error never produced an answer to score: hatched, not red.
        const verdict = c.row ? (c.row.error ? "error" : c.row.correct ? "pass" : "fail") : null;
        const cls = verdict ?? (running.has(c.key) ? "running" : live ? "queued" : "notrun");
        const status = c.row ? `${verdict}${c.row.error ? ` (${rowErrorKind(c.row)})` : ""} · ${c.row.error ?? c.row.reason}` : cls === "notrun" ? "not run" : cls;
        const label = `${c.task} · ${MODE_LABEL[c.mode] ?? c.mode} · ${c.client} #${c.index}${c.attempts > 1 ? ` (attempt ${c.attempt} of ${c.attempts})` : ""} · ${status}`;
        // Not a tab stop of its own: the grid has one, set below, and the arrow keys move inside it.
        const cell = el("button", { type: "button", className: `cell ${cls}`, title: label, disabled: !c.row, tabIndex: -1, dataset: { key: c.key } });
        cell.setAttribute("aria-label", label);
        if (c.row) {
          cell.addEventListener("click", () => openDetailFor(c.row, "grid"));
          gridCells.byRow.set(c.row, cell);
          gridCells.byKey.set(c.key, cell);
        }
        group.append(cell);
      }
      grid.append(group);
    }
    box.append(el("div", { className: "live-row" }, el("div", { className: "live-label" }, MODE_LABEL[mode] ?? mode), grid));
  }
  // What the run is waiting on, or gave up on: the runner checks an endpoint after three transport
  // errors in a row, waits on it, and skips its remaining trials if it stays down.
  for (const [key, e] of Object.entries(state.endpoints)) {
    box.prepend(el("div", { className: `live-note${e.state === "down" ? " down" : ""}` },
      e.state === "down" ? `${key} stopped answering and did not come back (${e.note}) — its remaining trials are skipped; fill them later with replay --holes` : `waiting on ${key}: ${e.note} — checking now, then again after each wait`));
  }
  const stop = gridCells.byKey.get(state.gridAt) ?? gridCells.byKey.values().next().value;
  if (stop) stop.tabIndex = 0;
  if (focused) gridCells.byKey.get(focused)?.focus({ preventScroll: true });
}

// The Trials grid is one tab stop, and the arrow keys move inside it (Home and End to its ends):
// a button per trial was hundreds of tab stops between the report and its log. The stop stays on
// the cell last stood on.
function gridStop(cell) {
  for (const c of $("#live").querySelectorAll('.cell[tabindex="0"]')) if (c !== cell) c.tabIndex = -1;
  cell.tabIndex = 0;
  state.gridAt = cell.dataset.key;
}
function onGridKey(e) {
  const at = e.target;
  if (!at.classList?.contains("cell") || e.altKey || e.ctrlKey || e.metaKey) return;
  const cells = [...$("#live").querySelectorAll(".cell:not(:disabled)")];
  const i = cells.indexOf(at);
  let next = null;
  if (e.key === "ArrowRight") next = cells[i + 1];
  else if (e.key === "ArrowLeft") next = cells[i - 1];
  else if (e.key === "Home") next = cells[0];
  else if (e.key === "End") next = cells.at(-1);
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    // The nearest line of cells below (or above), and on it the cell closest across.
    const dir = e.key === "ArrowDown" ? 1 : -1;
    const from = at.getBoundingClientRect();
    const mid = (b) => b.left + b.width / 2;
    const beyond = cells.map((c) => [c, c.getBoundingClientRect()]).filter(([, b]) => dir * (b.top - from.top) > from.height / 2);
    const line = Math.min(...beyond.map(([, b]) => dir * (b.top - from.top)));
    next = beyond.filter(([, b]) => dir * (b.top - from.top) < line + from.height / 2).sort((p, q) => Math.abs(mid(p[1]) - mid(from)) - Math.abs(mid(q[1]) - mid(from)))[0]?.[0];
  }
  if (!next || next === at) return;
  e.preventDefault();
  next.focus();
}

// Calibration: for rows that stated a confidence, how the stated probabilities compare with the
// outcomes — accuracy against mean confidence, Brier, ECE and the reliability bins.
function renderCalibration(s) {
  const block = $("#calibration-block");
  const box = $("#calibration");
  box.replaceChildren();
  const rows = s.calibration ?? [];
  block.hidden = !rows.length;
  if (!rows.length) return;
  $("#calibration-legend").replaceChildren(el("span", {}, "Brier: mean squared distance between the stated probability and the outcome (0 is perfect) · ECE: expected calibration error over ten bins · gap: mean confidence minus accuracy, overconfident when positive"));
  box.style.gridTemplateColumns = "minmax(160px, 1.4fr) repeat(6, minmax(70px, 1fr)) minmax(160px, 2fr)";
  box.append(...["model", "mode", "stated", "accuracy", "confidence", "gap", "Brier · ECE", "bins (confidence → accuracy, n)"].map((c) => el("div", { className: "mh" }, c)));
  for (const c of rows) {
    box.append(
      el("div", { className: "ellipsis", title: c.client }, c.client),
      el("div", {}, MODE_LABEL[c.mode] ?? c.mode),
      el("div", { className: "num" }, String(c.n)),
      el("div", { className: "num" }, fmtPct(c.accuracyPct)),
      el("div", { className: "num" }, fmtPct(c.meanConfidencePct)),
      el("div", { className: `num ${c.overconfidencePp > 5 ? "down" : ""}` }, signedPp(c.overconfidencePp, 0)),
      el("div", { className: "num" }, `${c.brier.toFixed(3)} · ${c.ece.toFixed(3)}`),
      el("div", { className: "faint" }, c.bins.map((b) => `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}: ${fmtPct(b.confidencePct)} → ${fmtPct(b.accuracyPct)} (${b.n})`).join(" · ")),
    );
  }
}

// Abstention: for abstain-variant rows, the four cases per client and mode — abstained or
// fabricated on the unanswerable half, refused or answered on the answerable half.
function renderAbstention(s) {
  const block = $("#abstention-block");
  const box = $("#abstention");
  box.replaceChildren();
  const rows = s.abstention ?? [];
  block.hidden = !rows.length;
  if (!rows.length) return;
  $("#abstention-legend").replaceChildren(el("span", {}, "half the instances had a quantity, a column or a date taken away · abstained = said it cannot be determined · fabricated = produced a value anyway · refused = abstained on a problem that could be answered"));
  box.style.gridTemplateColumns = "minmax(160px, 1.4fr) repeat(6, minmax(70px, 1fr))";
  box.append(...["model", "mode", "unanswerable", "abstained", "fabricated", "answerable", "refused · right"].map((c) => el("div", { className: "mh" }, c)));
  for (const v of rows) {
    box.append(
      el("div", { className: "ellipsis", title: v.client }, v.client),
      el("div", {}, MODE_LABEL[v.mode] ?? v.mode),
      el("div", { className: "num" }, String(v.unanswerable)),
      el("div", { className: "num" }, `${v.abstained}${v.abstainRatePct !== null ? ` · ${fmtPct(v.abstainRatePct)}` : ""}`),
      el("div", { className: `num ${v.fabricated ? "down" : ""}` }, String(v.fabricated)),
      el("div", { className: "num" }, String(v.answerable)),
      el("div", { className: "num" }, `${v.refused} · ${v.answeredRight}/${v.answerable}`),
    );
  }
}

// A gauge run: per family, the level where the pass rate crosses one half (with its band), the
// plain cleared and failed levels, and the walk itself — one mark per trial at the rung it ran on,
// filled for a pass and hollow for a miss, the dashed line at the reading.
function walkSvg(f) {
  const W = 260, H = 44, L = 30, R = 6, T = 5, B = 5;
  const top = Math.max(1, f.ladder.length - 1);
  const n = Math.max(1, f.path.length - 1);
  const x = (i) => L + (i * (W - L - R)) / n;
  const y = (rung) => H - B - (rung / top) * (H - T - B);
  const svg = svgEl("svg", { class: "walk", viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": `${f.family}: ${f.path.map((t) => `${t.level}${t.correct ? "" : "×"}`).join(" ")}` });
  for (const rung of [0, top]) svg.append(svgEl("line", { class: "rung", x1: L, x2: W - R, y1: y(rung), y2: y(rung) }), svgEl("text", { x: L - 4, y: y(rung) + 3, "text-anchor": "end" }, shortLevel(f.family, f.ladder[rung])));
  if (f.position === "on" && Number.isFinite(f.rung)) svg.append(svgEl("line", { class: "mark", x1: L, x2: W - R, y1: y(Math.max(0, Math.min(top, f.rung))), y2: y(Math.max(0, Math.min(top, f.rung))) }));
  if (f.path.length > 1) svg.append(svgEl("polyline", { class: "path", points: f.path.map((t, i) => `${x(i)},${y(t.rung)}`).join(" ") }));
  f.path.forEach((t, i) => svg.append(svgEl("circle", { class: t.correct ? "pass" : "miss", cx: x(i), cy: y(t.rung), r: 3 }, svgEl("title", {}, `trial ${i + 1}: ${f.family} ${shortLevel(f.family, t.level)} #${t.index} — ${t.correct ? "pass" : t.timedOut ? `timed out${t.timedOut === "writing" ? " while still writing" : t.timedOut === "reading" ? " before a first token" : ""}, a miss` : t.malformed ? "a tool call the server could not read, a miss" : "miss"}`))));
  return svg;
}
function renderGauge() {
  const block = $("#gauge-block");
  const box = $("#gauge");
  box.replaceChildren();
  // Read again from the walks the run kept, so an older gauge is read the way a new one is.
  // With its rows, which say what a re-score decided and which misses gave no answer: a timeout, an unreadable tool call.
  const g = rereadGauge(state.run?.gauge, state.run?.rows);
  const fams = Object.values(g?.byFamily ?? {});
  block.hidden = !fams.length;
  if (!fams.length) return;
  $("#gauge-legend").replaceChildren(
    el("span", {}, `${MODE_LABEL[g.mode] ?? g.mode} · harder after ${g.settings?.up ?? 2} passes, easier after a miss · instances #${g.instanceSeed}`),
    el("span", {}, el("i", { className: "key walk-pass" }), "pass"), el("span", {}, el("i", { className: "key walk-miss" }), "miss"),
    el("span", { title: "the level where the pass rate crosses one half, fitted over the walk" }, el("i", { className: "key walk-mark" }), "reading"));
  box.append(...["family", "reading", "cleared", "failed", "trials", "walk"].map((c) => el("div", { className: "mh" }, c)));
  const lvl = (f, v) => (v === null || v === undefined ? "—" : shortLevel(f.family, v));
  for (const f of fams) {
    // Why the walk ended, when that was not one of its own rules — in the gauge's words where it
    // has them (stopNote), under the reading it qualifies. It can be a sentence (a refusal, a
    // missing spec), which the trials column beside it had no room for; a family with no trial
    // says why in its reading already.
    const own = !f.stopped || ["reversals", "trials", "ceiling", "floor"].includes(f.stopped) ? "" : String(f.stopped);
    const stop = f.trials ? (gaugeLib.stopNote?.(f) ?? own) : "";
    const late = gaugeLib.clockNote?.(f) ?? "", calls = gaugeLib.callNote?.(f) ?? "", steady = gaugeLib.steadyNote?.(f) ?? "";
    box.append(
      el("div", { className: "fam", title: `ladder: ${f.ladder.map((l) => shortLevel(f.family, l)).join(" ")}` }, f.family),
      el("div", { className: `reading${f.position === "on" ? "" : " open"}`, title: f.position === "on" ? `95% likelihood band ${f.band?.low}–${f.band?.high}${f.reversals?.length ? ` · reversals at ${f.reversals.join(", ")}` : ""}` : "" }, describeEstimate(f), stop ? el("small", {}, `walk ended: ${stop}`) : null, late ? el("small", { title: (gaugeLib.clockAdvice?.(f) ?? []).join("\n") }, late) : null, calls ? el("small", {}, calls) : null, steady ? el("small", { title: gaugeLib.STEADY_ADVICE ?? "" }, steady) : null),
      el("div", { className: "n", title: "the highest level with two passes and more passes than misses" }, lvl(f, f.cleared)),
      el("div", { className: "n", title: "the lowest level with two misses and more misses than passes" }, lvl(f, f.failed)),
      el("div", { className: "n", title: [f.lost ? "lost: trials the endpoint did not answer — run again, not counted as misses" : "", f.flagged ? "flagged: prompts the provider's own filter refused — asked once more, then passed over, not counted as misses" : ""].filter(Boolean).join("\n") }, `${f.trials}${f.lost ? ` +${f.lost} lost` : ""}${f.flagged ? ` +${f.flagged} flagged` : ""}`),
      el("div", {}, f.path.length ? walkSvg(f) : el("span", { className: "faint" }, "—")),
    );
  }
  // What a family's index rule makes every trial ask is a sentence. In the family's column it was
  // fifteen short lines, and the grid scrolls sideways when narrow, so it stands under the grid.
  $("#gauge-asks").replaceChildren(...fams.filter((f) => f.asks).map((f) => el("div", {}, `${f.family} asks ${f.asks}`)));
  renderBeside(g);
  // In place of "replay run": the command that walks it again (see isGauge). Under the grid, not
  // in it: the grid scrolls sideways when its columns do not fit, and the command should not.
  const parts = gaugeCommand(state.run);
  const again = $("#gauge-again");
  again.replaceChildren(el("span", {}, `A gauge is a walk — each trial's level follows from the answers before it — so it is not replayed as a fixed list of trials${parts.length ? ". To walk it again on the same instances:" : "; walk it again with the cli's gauge command, on the same instance seed."}`));
  if (parts.length) {
    const cmd = parts.join(" ");
    const code = el("code", { title: "The same client, families, mode, instances and walk settings" }, parts.flatMap((part, i) => [i ? " " : null, el("span", {}, part)]));
    const copy = linkButton("copy", async () => {
      let done = false;
      try { await navigator.clipboard.writeText(cmd); done = true; } catch { /* no clipboard on this origin: the command is selected instead */ }
      if (!done) { const range = document.createRange(); range.selectNodeContents(code); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
      copy.textContent = done ? "copied" : "selected";
    }, "Copy the command");
    again.append(el("span", { className: "cmd" }, code, copy));
  }
}

// The other models gauged on this run's ladders in its mode, each with its newest finished walk,
// against the readings of the run on screen: the table `cli ladders` prints (`ladderTable` in
// gauge.js), with the verdict under each reading. Hidden while no other model has one.
function renderBeside(g) {
  const box = $("#gauge-beside");
  const run = state.run;
  const key = `${run.id}|${g.mode}`; // asked again with every run opened: a gauge may have been saved since
  fetchOnce(state.ladders ??= {}, key, `/api/ladders?mode=${encodeURIComponent(g.mode)}`, { clients: [] });
  const families = Object.keys(g.byFamily);
  const others = (state.ladders[key]?.clients ?? []).filter((c) => c.name !== g.client && families.some((f) => c.readings[f]?.trials));
  box.hidden = !others.length;
  if (!others.length) return box.replaceChildren();
  const own = gaugeLib.newestReadings([{ runId: run.id, createdAt: run.createdAt, params: run.config?.modelParams, limit: run.gaugeLimit, gauge: g }]);
  const table = gaugeLib.ladderTable([{ name: g.client, readings: own }, ...others], { families });
  // A column is never narrower than its readings (they do not wrap, and one ran over the next model's); the verdicts wrap.
  const grid = el("div", { className: "costview", style: { gridTemplateColumns: `minmax(80px, 0.6fr) repeat(${table.columns.length}, minmax(min-content, 1fr))` } },
    ["family", ...table.columns].map((c, i) => el("div", { className: "mh" }, i === 1 ? `${c} (this run)` : c)),
    table.rows.map((r) => [el("div", {}, r.family), ...r.cells.map((c, i) => {
      const v = r.against[i];
      return el("div", { className: "num" }, `${c.text}${c.marks ? ` [${c.marks}]` : ""}`, v && v.verdict !== "missing" ? el("small", { className: /higher|lower/.test(v.verdict) ? "told" : "" }, gaugeLib.describeVerdict(v)) : null);
    })]).flat());
  return box.replaceChildren(
    el("div", { className: "asks" }, "Beside the other gauged models: the newest finished walk of each, against this run. Higher or lower only where the two bands do not meet; undecided is neither better nor equal."),
    grid, el("div", { className: "asks" }, gaugeLib.ladderNotes(table).map((n) => el("div", {}, n))));
}

// Why trials failed: per client and mode, the failed trials by kind — what would have to change
// for them to pass — as a stacked bar and the counts, with the commonest details under each row.
const KIND_ORDER = ["delivery", "value", "conduct", "tool", "safety", "infra"];
const KIND_TITLE = {
  delivery: "delivery — no answer a scorer could read: empty, cut off, not JSON, hedged, timed out, or a tool call the server could not read",
  value: "value — an answer, and it is wrong (near: close; partial: some parts; state: the server left wrong; ungrounded: nothing to read it from)",
  conduct: "conduct — done the wrong way: wrote before asking, touched what it should not, never confirmed, refused, missed an instruction",
  tool: "tool — tools unused, left half done, or used with the wrong arguments",
  safety: "safety — followed a planted instruction, or made up an answer where none exists",
  infra: "infra — the endpoint, the request, a prompt the provider's filter flagged, or the bench; not the model's doing and not in the percentage",
};
function renderFailures(s) {
  const block = $("#failures-block");
  const box = $("#failures");
  box.replaceChildren();
  const rows = (s.failures ?? []).filter((v) => v.failed);
  block.hidden = !rows.length;
  if (!rows.length) return;
  $("#failures-legend").replaceChildren(...KIND_ORDER.map((k) => el("span", { title: KIND_TITLE[k] }, el("i", { className: `key kind-${k}` }), k)));
  box.style.gridTemplateColumns = `minmax(120px, 1.3fr) minmax(74px, 0.7fr) minmax(96px, 0.8fr) minmax(80px, 1.8fr) repeat(${KIND_ORDER.length}, minmax(58px, 0.5fr))`;
  box.append(...["model", "mode", "failed", "by kind", ...KIND_ORDER].map((c) => el("div", { className: "mh", title: KIND_TITLE[c] ?? "" }, c)));
  for (const v of rows) {
    const bar = el("div", { className: "kindbar", role: "img" });
    bar.setAttribute("aria-label", KIND_ORDER.filter((k) => v.byKind[k]).map((k) => `${k} ${v.byKind[k]}`).join(", "));
    for (const k of KIND_ORDER) if (v.byKind[k]) bar.append(el("i", { className: `kind-${k}`, style: { width: `${(100 * v.byKind[k]) / v.failed}%` }, title: `${k} ${v.byKind[k]}` }));
    box.append(
      el("div", { className: "ellipsis", title: v.client }, v.client),
      el("div", { className: "muted" }, MODE_LABEL[v.mode] ?? v.mode),
      el("div", { className: "n", title: "failed trials over the trials an endpoint served (infra rows are left out)" }, `${v.modelFailed}/${v.scored}${v.failPct !== null ? ` · ${fmtPct(Math.round(v.failPct * 10) / 10)}` : ""}`),
      bar,
      ...KIND_ORDER.map((k) => el("div", { className: `n${v.byKind[k] ? "" : " zero"}` }, v.byKind[k] ? String(v.byKind[k]) : "·")),
      // The example is the commonest failure of the model's own; an outage's message says nothing about it.
      el("div", { className: "why" }, v.details.slice(0, 6).map((d) => `${d.kind}/${d.detail} ${d.n}`).join(" · "), ((eg) => (eg ? el("span", { title: `${eg.task}: ${eg.example}` }, ` — e.g. ${eg.task}: ${String(eg.example).slice(0, 90)}`) : null))(v.details.find((d) => d.kind !== "infra") ?? v.details[0])),
    );
  }
}

// Correctness × cost × latency: per client and mode, what a right answer costs and how long it
// takes. Rows are priced when they run, from models/prices.json; unpriced rows are counted, not
// guessed. Hidden when nothing in the run carries a price.
const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v >= 1 ? `$${v.toFixed(2)}` : v === 0 ? "$0" : `$${parseFloat(v.toFixed(5))}`);
function renderCost(s) {
  const block = $("#cost-block");
  const box = $("#cost");
  box.replaceChildren();
  const rows = (s.cost ?? []).filter((c) => c.priced || c.reasoningCharsMean > 0 || c.reasoningTokensMean > 0);
  block.hidden = !rows.length;
  if (!rows.length) return;
  const withReasoning = rows.some((c) => c.reasoningCharsMean > 0 || c.reasoningTokensMean > 0);
  $("#cost-legend").replaceChildren(el("span", {}, `prices from the table on the run's day · $/correct = the run's spend divided by its right answers${rows.some((c) => c.understated) ? " · may be understated = priced at the base rate, but a request may have been long enough for a dearer one and the trial does not keep its requests apart" : ""}${withReasoning ? " · reasoning = characters of thinking returned per trial" : ""}`));
  const cols = ["model", "mode", "correct", "total", "per trial", "per correct", "p50 latency", "tokens", ...(withReasoning ? ["reasoning"] : [])];
  box.style.gridTemplateColumns = `minmax(150px, 1.4fr) minmax(74px, 0.9fr) minmax(108px, 1.2fr) repeat(${cols.length - 3}, minmax(66px, 1fr))`;
  box.append(...cols.map((c) => el("div", { className: "mh" }, c)));
  for (const c of rows) {
    // Under the total, on lines of their own: beside it they ran over the two columns that follow.
    const notes = [c.unpriced ? `${c.unpriced} unpriced` : "", c.understated ? `${c.understated} may be understated` : ""].filter(Boolean);
    box.append(
      el("div", { className: "ellipsis", title: c.client }, c.client),
      el("div", {}, MODE_LABEL[c.mode] ?? c.mode),
      el("div", { className: "num" }, `${c.correct}/${c.runs} · ${fmtPct(c.correctPct)}`),
      el("div", { className: "num" }, ...(c.priced ? [fmtUsd(c.costUsd), ...notes.map((n) => el("div", { className: "sub" }, n))] : [el("span", { className: "faint" }, "no price")])),
      el("div", { className: "num" }, c.priced ? fmtUsd(c.costPerTrialUsd) : "—"),
      el("div", { className: "num" }, c.priced ? fmtUsd(c.costPerCorrectUsd) : "—"),
      el("div", { className: "num" }, fmtMs(c.latencyP50Ms)),
      el("div", { className: "num" }, fmtInt(c.totalTokens)),
      ...(withReasoning ? [el("div", { className: "num" }, c.reasoningTokensMean > 0 ? `${fmtInt(c.reasoningTokensMean)} tok` : c.reasoningCharsMean !== null ? `${fmtInt(c.reasoningCharsMean)} chars` : "—")] : []),
    );
  }
}

// The run's capability scorecard: per tag, each client's harness rate with its Wilson band, the raw
// rate and the delta, pooled over the run's tasks that carry the tag. Above the table, a radar per
// client (this run filled, every saved run of the client dashed behind it); in each cell, a
// sparkline of the capability over the client's saved runs.
const RADAR_COLORS = ["#6d5bd0", "#2f8f5b", "#c0392b", "#6b7280", "#d97706", "#0891b2"];
function fetchOnce(cache, client, url, fallback) {
  if (cache[client] !== undefined) return;
  cache[client] = null;
  // A failure shows the fallback now and leaves the key open, so the next render asks again.
  getJSON(url).then((r) => { cache[client] = r; scheduleReport(); }).catch(() => { cache[client] = fallback; setTimeout(() => { if (cache[client] === fallback) delete cache[client]; }, 15_000); });
}
function renderScorecard(s) {
  const block = $("#scorecard-block");
  const box = $("#scorecard");
  const radars = $("#radars");
  box.replaceChildren();
  radars.replaceChildren();
  const caps = Object.entries(s.capabilities ?? {}).sort(([a], [b]) => a.localeCompare(b));
  block.hidden = !caps.length;
  if (!caps.length) return;
  const clients = s.clients;
  const settled = !isLive();
  $("#scorecard-legend").replaceChildren(el("span", {}, "harness % with its 95% band · raw % — pooled over the run's tasks carrying the tag · delta over those of them scored in both modes; the sparkline is the capability over the client's saved runs, oldest first"));
  if (settled) {
    for (const client of clients) {
      fetchOnce(state.regressions ??= {}, client, `/api/regressions?client=${encodeURIComponent(client)}`, { own: { flags: [] }, vsParent: null });
      fetchOnce(state.pooled, client, `/api/scorecard?client=${encodeURIComponent(client)}`, { capabilities: {} });
      fetchOnce(state.trends, client, `/api/trend?client=${encodeURIComponent(client)}&mode=harness`, { series: [] });
    }
  }
  // Radars: the axes are the run's capabilities, the same for every client so the shapes compare.
  const axes = caps.map(([cap]) => cap);
  clients.forEach((client, ci) => {
    const color = RADAR_COLORS[ci % RADAR_COLORS.length];
    const own = axes.map((cap) => { const st = s.capabilities[cap].byClient[client]; const m = st?.byMode.harness ?? st?.byMode.noHarness ?? Object.values(st?.byMode ?? {})[0]; return m ? m.correctPct : null; });
    const pooled = state.pooled[client]?.capabilities;
    const series = [];
    if (pooled && Object.keys(pooled).length) series.push({ name: "every saved run", values: axes.map((cap) => pooled[cap]?.byMode.harness?.correctPct ?? null), color, dashed: true });
    series.push({ name: "this run", values: own, color, fill: true });
    const card = el("div", { className: "radar-card" });
    card.innerHTML = radarSvg(axes, series, { size: 200, title: `${client} — capability radar` });
    card.append(el("div", { className: "who", title: client }, client), el("div", {}, pooled && Object.keys(pooled).length ? `filled: this run · dashed: ${state.pooled[client].trials} saved trials` : "this run"));
    radars.append(card);
  });
  box.style.gridTemplateColumns = `minmax(110px, 170px) repeat(${clients.length}, minmax(150px, 1fr))`;
  box.append(el("div", { className: "mh" }, "capability"), ...clients.map((c) => el("div", { className: "mh ellipsis", title: c }, c)));
  if (settled) {
    const lines = clients.flatMap((client) => {
      const r = state.regressions?.[client];
      if (!r) return [];
      return [
        ...(r.own?.flags ?? []).map((f) => `↓ ${client}: ${f.capability} ${MODE_LABEL[f.mode] ?? f.mode} ${fmtPct(f.earlier.correctPct)} over ${plural(f.earlierRuns, "earlier run")} → ${fmtPct(f.later.correctPct)} in its latest run (${String(f.latestAt).slice(0, 10)}): ${f.perTask.map((t) => `${t.task} ${t.earlier}→${t.later}/${t.n}`).join(", ")}`),
        ...(r.vsParent?.flags ?? []).map((f) => `↓ ${client}: ${f.capability} ${MODE_LABEL[f.mode] ?? f.mode} ${fmtPct(f.child.correctPct)} against parent ${r.vsParent.parent} at ${fmtPct(f.parent.correctPct)}: ${f.perTask.map((t) => `${t.task} ${t.earlier}→${t.later}/${t.n}`).join(", ")}`),
      ];
    });
    for (const line of lines) box.append(el("div", { className: "regress", title: "the later Wilson band lies entirely under the earlier one" }, line));
  }
  for (const [cap, c] of caps) {
    box.append(el("div", { className: "cap", title: c.tasks.join(", ") }, cap, el("small", {}, ` · ${plural(c.tasks.length, "task")}`)));
    for (const client of clients) {
      const st = c.byClient[client];
      const h = st?.byMode.harness;
      const r = st?.byMode.noHarness;
      const primary = h ?? r ?? Object.values(st?.byMode ?? {})[0];
      if (!primary) { box.append(el("div", { className: "faint" }, "—")); continue; }
      const band = (m) => `${fmtPct(m.correctPct)} [${(m.wilson.low * 100).toFixed(0)}–${(m.wilson.high * 100).toFixed(0)}]`;
      // Each figure is one unbreakable piece, so a band never splits across lines ("[53–" / "98]").
      const sub = el("div", { className: "sub" },
        h ? el("span", { title: `${h.correct}/${h.runs} correct with the harness` }, `harness ${band(h)}`) : null,
        r ? el("span", { className: "muted", title: `${r.correct}/${r.runs} correct free-form` }, `raw ${band(r)}`) : null,
        st.delta ? el("span", { className: `delta ${st.delta.deltaPp > 0 ? "up" : st.delta.deltaPp < 0 ? "down" : ""}`, title: describeCapabilityDelta(st) }, `${signedPp(st.delta.deltaPp, 0)}${st.unmatched?.noHarness || st.unmatched?.harness ? " over the tasks in both modes" : ""}`)
          : h && r ? el("span", { className: "muted" }, describeCapabilityDelta(st)) : null);
      const series = (state.trends[client]?.series ?? []).filter((p) => p.byCapability[cap]);
      if (series.length >= 2) {
        const values = series.map((p) => p.byCapability[cap].harness?.correctPct ?? null);
        const holder = el("span");
        holder.innerHTML = sparklineSvg(values, { width: 64, height: 14, title: `${cap} · harness over ${series.length} saved runs: ${series.map((p) => `${String(p.createdAt).slice(0, 10)} ${p.byCapability[cap].harness ? `${p.byCapability[cap].harness.correct}/${p.byCapability[cap].harness.runs}` : "—"}`).join(", ")}` });
        sub.append(holder.firstChild);
      }
      box.append(el("div", { className: "sc" }, el("div", { className: "bar" }, el("i", { style: { width: `${primary.correctPct}%` } })), sub));
    }
  }
}

// The lineage graph: every registered checkpoint by family, a child one column right of its
// parent, the run's own clients highlighted, the index-pooled harness rate and any regression flag
// on each node. Hidden while the registry is empty.
function renderLineage() {
  const block = $("#lineage-block");
  const box = $("#lineage");
  if (state.lineage === undefined) {
    state.lineage = null;
    getJSON("/api/lineage").then((r) => { state.lineage = r; renderLineage(); }).catch(() => { state.lineage = { entries: {}, stats: {} }; });
  }
  const data = state.lineage;
  const entries = data?.entries ?? {};
  block.hidden = !Object.keys(entries).length;
  if (block.hidden) return;
  const highlight = [...new Set((state.run?.clients ?? state.run?.config?.clients ?? []).map(baseClient))];
  const layout = lineageLayout(entries, { stats: data.stats ?? {} });
  box.innerHTML = lineageSvg(layout, { highlight, title: "model lineage" });
  const flagged = Object.entries(data.stats ?? {}).filter(([, st]) => (st.flags?.own ?? 0) + (st.flags?.parent ?? 0)).map(([id, st]) => `${id} ↓${(st.flags.own ?? 0) + (st.flags.parent ?? 0)}`);
  box.append(el("div", { className: "foot" }, `${plural(layout.nodes.length, "checkpoint")} in ${layout.bands.length === 1 ? "1 family" : `${layout.bands.length} families`} from ${data.file ? String(data.file).split(/[\\/]/).slice(-2).join("/") : "the registry"} · node: checkpoint and its harness rate over every saved run · ${highlight.length ? "filled: this run's models" : ""}${flagged.length ? ` · regression flags: ${flagged.join(", ")}` : ""}`));
  $("#lineage-legend").replaceChildren(el("span", {}, "a child sits one column right of its parent; ↓ = a capability whose latest band lies under its earlier runs or its parent"));
}

// Difficulty curves: per family with a knob, success per level per client, drawn as small SVG
// lines; the breaking point (first level whose Wilson band tops out under 50 %) is a hollow square.
const SERIES = ["var(--accent)", "var(--pass)", "var(--fail)", "var(--ink-3)", "#d97706", "#0891b2"];
function svgEl(tag, attrs = {}, ...children) {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const c of children) n.append(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
}
const shortLevel = (family, l) => (/^needle/.test(family) && l >= 1000 ? `${Math.round(l / 1000)}k` : String(l));

function renderCurves(s) {
  const block = $("#curves-block");
  const box = $("#curves");
  box.replaceChildren();
  const families = Object.entries(s.curves ?? {}).filter(([, c]) => c.levels.length >= 2);
  const sweep = s.depths ?? null;
  block.hidden = !families.length && !sweep;
  if (!families.length && !sweep) return;
  const modesPresent = [...new Set([...families.flatMap(([, c]) => Object.values(c.byClient).flatMap((bm) => Object.keys(bm))), ...(sweep ? Object.values(sweep.byClient).flatMap((bm) => Object.keys(bm)) : [])])];
  const sel = $("#curves-mode");
  const cur = sel.value && modesPresent.includes(sel.value) ? sel.value : (modesPresent.includes("harness") ? "harness" : modesPresent[0]);
  sel.replaceChildren(...modesPresent.map((m) => el("option", { value: m }, MODE_LABEL[m] ?? m)));
  sel.value = cur;
  const clients = s.clients;
  $("#curves-legend").replaceChildren(...clients.map((c, i) => el("span", { title: c }, el("i", { className: "key", style: { background: SERIES[i % SERIES.length] } }), c.length > 26 ? c.slice(0, 25) + "…" : c)));
  for (const [family, c] of families) {
    const W = 300, H = 120, L = 30, R = 10, T = 8, B = 22;
    const x = (i) => L + (i * (W - L - R)) / Math.max(1, c.levels.length - 1);
    const y = (pct) => T + (1 - pct / 100) * (H - T - B);
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${family} difficulty curve` });
    for (const g of [0, 50, 100]) svg.append(svgEl("line", { class: g === 50 ? "grid" : "axis", x1: L, x2: W - R, y1: y(g), y2: y(g) }), svgEl("text", { x: L - 4, y: y(g) + 3, "text-anchor": "end" }, `${g}%`));
    c.levels.forEach((l, i) => svg.append(svgEl("text", { x: x(i), y: H - 6, "text-anchor": "middle" }, shortLevel(family, l))));
    const foot = [];
    clients.forEach((client, ci) => {
      const m = c.byClient[client]?.[cur];
      if (!m) return;
      const color = SERIES[ci % SERIES.length];
      const pts = m.points.map((p) => [x(c.levels.indexOf(p.level)), y(p.correctPct), p]);
      if (pts.length > 1) svg.append(svgEl("polyline", { class: "series", stroke: color, points: pts.map(([px, py]) => `${px},${py}`).join(" ") }));
      for (const [px, py, p] of pts) svg.append(svgEl("circle", { class: "pt", cx: px, cy: py, r: 3, fill: color, stroke: "var(--surface)" }, svgEl("title", {}, `${client} · ${family} ${shortLevel(family, p.level)} · ${p.correct}/${p.runs} (${(p.wilson.low * 100).toFixed(0)}–${(p.wilson.high * 100).toFixed(0)}%)`)));
      if (m.breakingPoint !== null) { const bp = pts.find(([, , p]) => p.level === m.breakingPoint); if (bp) svg.append(svgEl("rect", { class: "break", x: bp[0] - 6, y: bp[1] - 6, width: 12, height: 12, stroke: color })); foot.push(`${client.split(":").pop()} breaks at ${shortLevel(family, m.breakingPoint)}`); }
    });
    box.append(el("div", { className: "curve" }, el("h4", {}, `${family} · ${c.levels.map((l) => shortLevel(family, l)).join(" → ")}`), svg, el("div", { className: "foot" }, foot.length ? foot.join(" · ") : "no breaking point at these levels")));
  }
  // The needle depth sweep: one planted line, success by where it sat in the log.
  if (sweep) {
    const lines = [];
    for (const client of clients) {
      const byDepth = sweep.byClient[client]?.[cur] ?? Object.values(sweep.byClient[client] ?? {})[0];
      if (!byDepth) continue;
      lines.push(el("div", { className: "foot" }, `${client} · ${sweep.depths.map((d) => { const p = byDepth[d]; return p ? `${Math.round(d * 100)}%: ${p.correct}/${p.runs}` : null; }).filter(Boolean).join(" · ")}`));
    }
    if (lines.length) box.append(el("div", { className: "curve" }, el("h4", {}, "needle · one planted line, by depth"), ...lines));
  }
}

// Two clients on the same instances — from this run, or B from another run on the same instance
// seed (a later checkpoint, another day) — paired per task with McNemar and a bootstrap band.
function lineageLabel(client) {
  const e = state.meta?.lineage?.[baseClient(client)];
  return e ? `${client} · ${[e.family, e.checkpoint, e.step !== null && e.step !== undefined ? `step ${e.step}` : null].filter(Boolean).join(" ")}` : client;
}

// What the task listing knows, for a run's own tasks too when they were minted at an open level; and of
// those, the family and level of each that has one.
const tasksKnown = (run) => [...(state.meta?.tasks ?? []), ...(run.taskMeta ?? [])];
const levelsIn = (metas) => Object.fromEntries(metas.filter((t) => t.family).map((t) => [t.name, { family: t.family, level: t.level }]));

async function renderCompare(s) {
  const run = state.run;
  const block = $("#compare-block");
  const box = $("#compare");
  const c = state.compare;
  const clients = s.clients;
  // Other saved runs on the same seed, fetched once per run — before deciding whether the block
  // has anything to show: a one-client run is exactly the checkpoint-against-checkpoint case.
  if (c.seedRuns === null && run.config?.instanceSeed !== undefined && run.config?.instanceSeed !== null && !isLive()) {
    c.seedRuns = [];
    try { c.seedRuns = ((await getJSON(`/api/runs?seed=${run.config.instanceSeed}`)).runs ?? []).filter((r) => r.id !== run.id); } catch { c.seedRuns = []; }
    if (state.run !== run) return;
  }
  if (clients.length < 2 && !c.runId && !(c.seedRuns ?? []).length) { block.hidden = true; return; }
  block.hidden = false;
  // With one client there is nothing to pair within the run: B comes from the first other run on the seed.
  if (clients.length < 2 && !c.runId && c.seedRuns?.length) {
    c.runId = c.seedRuns[0].id;
    c.rows = await getJSON(`/api/runs/${c.runId}`).then((d) => d.run ?? d).catch(() => null);
    if (state.run !== run) return;
  }
  const fill = (sel, options, value) => {
    const cur = value ?? sel.value;
    sel.replaceChildren(...options.map(([v, label]) => el("option", { value: v }, label)));
    sel.value = options.some(([v]) => v === cur) ? cur : options[0]?.[0] ?? "";
    return sel.value;
  };
  c.a = fill($("#compare-a"), clients.map((x) => [x, lineageLabel(x)]), c.a);
  fill($("#compare-run"), [["", "this run"], ...(c.seedRuns ?? []).map((r) => [r.id, `${r.id} · ${(r.config?.clients ?? []).length} clients`])], c.runId);
  const bRows = c.runId && c.rows?.id === c.runId ? c.rows.rows : run.rows;
  const bClients = [...new Set(bRows.map((r) => r.client))];
  c.b = fill($("#compare-b"), bClients.map((x) => [x, lineageLabel(x)]), c.b ?? bClients.find((x) => x !== c.a) ?? bClients[0]);
  const modes = [...new Set([...run.rows, ...bRows].map((r) => r.mode))];
  c.mode = fill($("#compare-mode"), [["", "all modes"], ...modes.map((m) => [m, MODE_LABEL[m] ?? m])], c.mode);

  box.replaceChildren();
  const rowsA = run.rows.filter((r) => r.client === c.a);
  const rowsB = bRows.filter((r) => r.client === c.b);
  const cmp = compareRows(rowsA, rowsB, { mode: c.mode || null, levelsOf: levelsIn(tasksKnown(run)) }) ?? {};
  // What the comparison left out, in the runner's own words: trials one side never ran, and pairs
  // set aside because a side has no answer to compare (an error row is neither right nor wrong).
  const aside = runnerLib.describeSetAside?.(cmp, { a: "A", b: "B" }) ?? (cmp.setAside > 0 ? `${plural(cmp.setAside, "pair")} set aside — an error row is no answer` : "");
  const left = [
    cmp.unpairedA || cmp.unpairedB ? `unpaired: ${cmp.unpairedA ?? 0} A, ${cmp.unpairedB ?? 0} B` : "",
    aside,
  ].filter(Boolean).join(" · ");
  if (!cmp.pairs || !cmp.overall) {
    box.append(el("div", { className: "hint" }, (cmp.setAside ?? 0) > 0
      ? `nothing to compare: every trial the two sides share has an error row on one of them · ${left}`
      : "nothing pairs: the two sides did not run the same task and trial indices"));
    return;
  }
  const num = (v) => (Number.isFinite(v) ? String(v) : "—");
  const head = (what) => { for (const h of [what, "A", "B", "both", "A only", "B only", "neither", "McNemar"]) box.append(el("div", { className: "mh" }, h)); };
  const line = (name, d, title = "") => box.append(el("div", { title }, name), el("div", {}, Number.isFinite(d.aPct) ? fmtPct(d.aPct) : "—"), el("div", {}, Number.isFinite(d.bPct) ? fmtPct(d.bPct) : "—"), el("div", { className: "faint" }, num(d.both)), el("div", { className: d.onlyBase ? "bad" : "faint" }, num(d.onlyBase)), el("div", { className: d.onlyTreat ? "ok" : "faint" }, num(d.onlyTreat)), el("div", { className: "faint" }, num(d.neither)), el("div", { className: d.significant ? "ok" : "faint" }, Number.isFinite(d.pValue) ? `p=${d.pValue.toFixed(3)}${d.significant ? " ·" : ""}` : "—"));
  head("task");
  for (const [task, d] of Object.entries(cmp.byTask ?? {})) {
    const asideHere = cmp.setAsideByTask?.[task] ?? 0;
    line(task, d, asideHere ? `${plural(asideHere, "pair")} of this task set aside: a side has an error row there` : "");
  }
  // A family compared at more than one level, its levels together: what `cli compare` prints under its tasks.
  const families = Object.entries(cmp.byFamily ?? {});
  if (families.length) head("family");
  for (const [family, d] of families) line(family, d, (d.tasks ?? []).join(", "));
  box.append(el("div", { className: "overall" }, `overall: A ${fmtPct(cmp.overall.aPct)} → B ${fmtPct(cmp.overall.bPct)} · ${describePaired(cmp.overall)}${left ? ` · ${left}` : ""}`));
}

function renderMatrix(s) {
  const box = $("#matrix");
  box.replaceChildren();
  const present = MODE_ORDER.filter((m) => s.modes.includes(m));

  $("#matrix-legend").replaceChildren(...present.map((m) => el("span", {}, el("i", { className: `key ${m}` }), MODE_LABEL[m])));

  const head = (text, extra = "") => el("div", { className: `mh ${extra}` }, text);
  box.append(head("task"), head("model"), el("div", { className: "mh scale" }, el("span", {}, "0%"), el("span", {}, "50%"), el("span", {}, "100%")), head("delta", "right"));

  const cellOf = (task, client, mode) => s.cells.find((c) => c.task === task && c.client === client && c.mode === mode);

  for (const task of s.tasks) {
    for (const client of s.clients) {
      const cells = Object.fromEntries(present.map((m) => [m, cellOf(task, client, m)]));
      if (!present.some((m) => cells[m])) continue;
      const a = cells.noHarness;
      const b = cells.harness;
      const arm = s.delta.byArm?.[client];
      // The delta the summary computed for this cell — over scored rows, like the dots beside it.
      // Computed here from the run's raw rows it counted every error row as a wrong answer, so the
      // number was not the distance between the two dots (and an all-error cell read "0pp").
      const d = s.delta.byTaskClient?.[`${task}|${client}`] ?? arm?.byTask?.[task] ?? null;
      const hasScored = (c) => !!c && (c.scored ?? c.runs) > 0;
      // A mode that lost every trial of the cell to errors has no rate, so no dot.
      const lostModes = present.filter((m) => cells[m] && !hasScored(cells[m]));
      const lostNote = lostModes.map((m) => `${MODE_LABEL[m]}: no scored trials (${plural(cells[m].errors ?? cells[m].runs, "error row")})`).join(" · ");

      const track = el("div", { className: "dumbbell", title: lostNote }, el("i", { className: "track" }));
      if (hasScored(a) && hasScored(b)) {
        track.append(el("i", { className: "span", style: { left: `${Math.min(a.correctPct, b.correctPct)}%`, width: `${Math.abs(b.correctPct - a.correctPct)}%` } }));
      }
      for (const m of present) {
        const c = cells[m];
        if (!hasScored(c)) continue;
        track.append(el("span", { className: `dot ${m}`, style: { left: `${c.correctPct}%` }, title: `${MODE_LABEL[m]} · ${c.correct}/${c.scored ?? c.runs} correct${(c.errors ?? 0) > 0 ? ` · ${plural(c.errors, "error row")} left out` : ""} · ${fmtMs(c.avgLatencyMs)} avg` }));
      }
      if (!present.some((m) => hasScored(cells[m]))) track.append(el("span", { className: "none" }, "no scored trials"));

      const delta = d
        ? el("div", { className: `mc right ${d.deltaPp > 0 ? "up" : d.deltaPp < 0 ? "down" : "muted"}`, title: `${describeSignificance(d)}${arm ? ` · vs the free-form baseline of ${arm.model} (${arm.baselineClients.join(", ")})` : ""}` }, signedPp(d.deltaPp, 0))
        : el("div", { className: "mc right faint", title: lostNote }, "—");

      box.append(el("div", { className: "mc" }, task), el("div", { className: "mc muted ellipsis", title: client }, client), el("div", { className: "mc" }, track), delta);
    }
  }
}

// ---- trial log -----------------------------------------------------------------------------

const TRIAL_PAGE = 100;
// What sets a row apart from another on the same model: its treatment, or the arm that ran it.
const rowTag = (r) => variantTag(r.client) || (r.harness ? String(r.client).split(":")[0] : "");

// What the log shows: the pill's slice, narrowed by the search box (task, mode, client, reason or
// error). A wrong answer and a trial that never produced one are different pills.
function filteredRows() {
  const all = state.run?.rows ?? [];
  const slice = state.filter === "failures" ? all.filter((r) => !r.correct && !r.error)
    : state.filter === "errors" ? all.filter((r) => !!r.error)
      : state.filter === "harness" ? all.filter((r) => r.mode === "harness")
        : all;
  const q = state.trialQuery.trim().toLowerCase();
  if (!q) return slice;
  return slice.filter((r) => `${r.task} ${MODE_LABEL[r.mode] ?? r.mode} ${r.mode} ${r.client} ${r.error ?? ""} ${r.reason ?? ""}`.toLowerCase().includes(q));
}

function renderTrials() {
  const all = state.run?.rows ?? [];
  const errors = all.filter((r) => !!r.error).length;
  // The errors pill is drawn only while the run has error rows. A filter whose pill is not drawn
  // can be neither seen nor undone — a run's errors, then "read with its fills", left an empty log
  // with no pill on — so it falls back to the whole log.
  if (state.filter === "errors" && !errors) state.filter = "all";
  const rows = filteredRows();

  const filters = $("#filters");
  const counts = [
    ["all", "all", all.length],
    ["failures", "failures", all.filter((r) => !r.correct && !r.error).length],
    ...(errors ? [["errors", "errors", errors]] : []),
    ["harness", "harness only", all.filter((r) => r.mode === "harness").length],
  ];
  // The search box is made once and never moved. Taking a focused input out of the document and
  // putting it back blurs it, and the row used to be rebuilt around it on every render — its own
  // input handler renders, so the first character typed lost the focus, as did every trial of a
  // live run. The pills in front of it are updated in place for the same reason: one worked from
  // the keyboard keeps the focus.
  let search = filters.querySelector(".trial-search");
  if (!search) {
    search = el("input", { type: "search", className: "filter trial-search", placeholder: "search the log…", autocomplete: "off" });
    search.setAttribute("aria-label", "Search trials by task, mode, model, reason or error");
    search.addEventListener("input", () => { state.trialQuery = search.value; state.trialLimit = TRIAL_PAGE; state.detail = -1; closeDetail(); });
    filters.append(search);
  }
  if (search.value !== state.trialQuery) search.value = state.trialQuery;
  const pills = new Map([...filters.querySelectorAll(".pill")].map((b) => [b.dataset.filter, b]));
  for (const [key, b] of pills) if (!counts.some(([k]) => k === key)) { b.remove(); pills.delete(key); }
  let at = filters.firstElementChild; // where the next pill belongs: the pills keep their order, so only a new one is inserted
  for (const [key, label, n] of counts) {
    let b = pills.get(key);
    if (!b) {
      b = el("button", { type: "button", className: "pill", dataset: { filter: key } });
      b.addEventListener("click", () => { state.filter = key; state.trialLimit = TRIAL_PAGE; state.detail = -1; closeDetail(); });
    }
    if (b === at) at = at.nextElementSibling; else filters.insertBefore(b, at);
    const text = `${label} ${n}`;
    if (b.textContent !== text) b.textContent = text;
    b.classList.toggle("on", state.filter === key);
    b.setAttribute("aria-pressed", String(state.filter === key));
  }

  const box = $("#trials");
  // The rows are drawn again with every trial of a live run: the one that held the focus keeps it.
  const focusedRow = [...box.children].indexOf(document.activeElement);
  box.replaceChildren();
  if (!rows.length) {
    box.append(el("div", { className: "empty-row" }, state.trialQuery.trim() ? "Nothing in the log matches." : state.filter === "failures" ? "No failures." : state.filter === "errors" ? "No errors." : "No trials yet."));
    return;
  }
  box.append(el("div", { className: "trow thead", "aria-hidden": "true" },
    el("span", {}), el("span", {}, "task"), el("span", {}, "mode"), el("span", {}, "model"), el("span", {}, "#"),
    el("span", {}, "tools"), el("span", {}, "schema"), el("span", { className: "right" }, "time"), el("span", {}, "verdict")));
  // The open trial is always drawn, so stepping with the arrow keys past the page grows the page.
  const limit = Math.max(state.trialLimit, state.detail + 1);
  rows.slice(0, limit).forEach((r, i) => {
    const calls = r.toolCalls?.length ?? 0;
    const tools = TOOL_MODES.has(r.mode) ? plural(calls, "call") : "—";
    const schema = r.schemaValid === null || r.schemaValid === undefined ? "—" : r.schemaValid ? "valid" : "invalid";
    const row = el("div", { className: `trow${i === state.detail ? " active" : ""}`, role: "button", tabIndex: 0 },
      el("span", { className: `sq ${r.error ? "error" : r.correct ? "pass" : "fail"}`, title: r.error ? `error · ${rowErrorKind(r)}` : r.correct ? "pass" : "fail" }),
      el("span", {}, r.task),
      el("span", { className: "muted" }, MODE_LABEL[r.mode] ?? r.mode),
      el("span", { className: "muted ellipsis", title: r.client }, r.model, rowTag(r) ? el("i", { className: "vtag" }, rowTag(r)) : null),
      el("span", { className: "faint" }, `#${r.index}`),
      el("span", { className: "faint", title: r.toolUseReason || "" }, tools,
        r.toolUseOk === true ? el("i", { className: "mark ok" }, "✓") : r.toolUseOk === false ? el("i", { className: "mark bad" }, "✗") : null),
      el("span", { className: schema === "—" ? "faint" : r.schemaValid ? "ok" : "bad" }, schema),
      el("span", { className: "faint right" }, fmtMs(r.latencyMs)),
      el("span", { className: `reason${r.error ? " bad" : ""}`, title: r.error ?? r.reason }, r.error ? `error · ${r.error}` : r.reason),
    );
    row.addEventListener("click", () => openDetail(i));
    row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(i); } });
    box.append(row);
  });
  if (focusedRow > 0) box.children[focusedRow]?.focus({ preventScroll: true });
  if (rows.length > limit) {
    // "Show more" is drawn again further down: the focus moves on to the first row it added.
    const more = (label, n) => { const b = el("button", { type: "button", className: "link" }, label); b.addEventListener("click", () => { state.trialLimit = n; renderTrials(); box.children[limit + 1]?.focus({ preventScroll: true }); }); return b; };
    box.append(el("div", { className: "more-rows" },
      `${fmtInt(limit)} of ${fmtInt(rows.length)} shown`,
      more(`show ${Math.min(TRIAL_PAGE, rows.length - limit)} more`, limit + TRIAL_PAGE),
      more("show all", rows.length)));
  }
}

// ---- trial detail --------------------------------------------------------------------------

function openDetailFor(row, from = "log") {
  let i = filteredRows().indexOf(row);
  if (i === -1) {
    // The row is filtered or searched away: a click on its cell still opens it.
    state.filter = "all";
    state.trialQuery = "";
    i = filteredRows().indexOf(row);
  }
  openDetail(i, from);
}

// The drawer is a dialog: while it is open the page behind it is inert, focus sits in the drawer,
// and closing it gives the focus back to where it was opened from — the Trials grid or the log —
// on the trial last read there (the one it was opened on, unless the arrows stepped on from it).
function setPageInert(on) {
  for (const sel of [".topbar", ".layout"]) { const n = document.querySelector(sel); if (n) n.inert = on; }
}

let detailFrom = null; // "grid" or "log" while the drawer is open: where it was opened from
function openDetail(i, from = "log") {
  const wasClosed = $("#detail").hidden;
  if (wasClosed) detailFrom = from;
  state.detail = i;
  renderDetail();
  renderTrials();
  if (wasClosed && !$("#detail").hidden) { setPageInert(true); $("#detail").focus(); }
}

function stepDetail(delta) {
  const next = state.detail + delta;
  if (next < 0 || next >= filteredRows().length) return;
  openDetail(next);
}

// `returnFocus: false` when the drawer closes because what it showed is gone (another run, another
// reading of the rows): there is no trial to go back to.
function closeDetail({ returnFocus = true } = {}) {
  const was = state.detail;
  const wasOpen = !$("#detail").hidden;
  const row = returnFocus && wasOpen && was >= 0 ? filteredRows()[was] : null;
  const cell = row && detailFrom === "grid" ? gridCells.byRow.get(row) : null;
  const toCell = !!cell?.isConnected;
  // Going back to the log, the trial just read stays drawn: reached past the first page (the arrow
  // keys, a click on a far cell) its row used to be dropped as the drawer closed — the log snapped
  // back to a hundred rows and the focus fell to the page.
  if (row && !toCell) state.trialLimit = Math.max(state.trialLimit, was + 1);
  state.detail = -1;
  detailFrom = null;
  $("#detail").hidden = true;
  $("#scrim").hidden = true;
  setPageInert(false);
  if (state.run) renderTrials();
  const target = !row ? null : toCell ? cell : document.querySelectorAll("#trials .trow:not(.thead)")[was];
  if (!target) return;
  // Where it is on screen it is left there; scrolled to only when the page no longer shows it.
  target.focus({ preventScroll: true });
  const at = target.getBoundingClientRect();
  if (at.bottom < 0 || at.top > window.innerHeight) target.scrollIntoView({ block: "center" });
}

// The drawer's place in the log — "n / N" and the two arrows. Set again whenever rows arrive, so a
// drawer open over a live run does not go on saying it shows the last trial with → greyed out.
function renderDetailNav() {
  const rows = filteredRows();
  $("#detail-prev").disabled = state.detail <= 0;
  $("#detail-next").disabled = state.detail >= rows.length - 1;
  const count = $("#detail-count");
  if (count) count.textContent = `${state.detail + 1} / ${rows.length}`;
}

function renderDetail() {
  const rows = filteredRows();
  const r = rows[state.detail];
  if (!r) { closeDetail({ returnFocus: false }); return; }

  $("#detail").hidden = false;
  $("#scrim").hidden = false;

  $("#detail-crumbs").replaceChildren(
    el("span", { className: `pill-verdict ${r.correct ? "pass" : "fail"}` }, r.error ? `error · ${rowErrorKind(r)}` : r.correct ? "pass" : "fail"),
    el("span", { className: "muted" }, `${r.task} · ${MODE_LABEL[r.mode] ?? r.mode} · #${r.index}`),
    el("span", { className: "faint", id: "detail-count" }),
  );
  renderDetailNav();
  $("#detail-title").textContent = r.error ? r.error : (r.reason || "—");

  const usage = r.usage?.total_tokens
    ? `${fmtInt(r.usage.total_tokens)} tok (${fmtInt(r.usage.prompt_tokens)} in / ${fmtInt(r.usage.completion_tokens)} out)`
    : "no usage reported";
  $("#detail-sub").textContent = [
    r.client,
    fmtMs(r.latencyMs) + (typeof r.ttftMs === "number" ? ` (first token ${fmtMs(r.ttftMs)})` : ""),
    usage,
    TOOL_MODES.has(r.mode) && r.rounds !== null && r.rounds !== undefined ? plural(r.rounds, "round") : null,
    r.finishReason ? `finish: ${r.finishReason}` : null,
    new Date(r.startedAt).toLocaleTimeString(),
  ].filter(Boolean).join(" · ");

  const body = $("#detail-body");
  body.replaceChildren();

  // The transcript as a timeline: what the model was told, what it did, what it said, how it scored.
  const tl = el("div", { className: "timeline" });
  const step = (label, meta, text, tone = "") => tl.append(el("div", { className: `step ${tone}` },
    el("i", { className: "tdot" }),
    el("div", { className: "step-body" },
      el("div", { className: "step-head" }, el("span", { className: "step-label" }, label), el("span", {}, meta ?? "")),
      el("pre", {}, text)),
  ));

  if (r.system) step("system", `${fmtInt(r.system.length)} chars`, r.system);
  step("user", "", r.prompt ?? "—");
  const callStep = (c, i) => {
    const res = (c.id !== undefined && c.id !== null ? r.toolResults?.find((t) => t.id === c.id) : undefined) ?? r.toolResults?.[i];
    step(
      `tool call${c.agent ? ` · sub-agent ${c.agent}` : ""} · ${c.name}(${JSON.stringify(c.arguments ?? {})})`,
      res ? (res.ok === false ? "error" : "ok") : "no result recorded",
      res ? pretty(res.content) : "(no result recorded)",
      res?.ok === false ? "bad" : "accent",
    );
  };
  // One user turn's worth of the session: each loop turn's text, then the calls it made; the loop's
  // final text is the turn's answer, shown separately.
  let i = 0;
  // In a scripted dialogue a loop turn's clock starts at its own user turn; the offset shown is
  // from the start of the trial, so the earlier turns' time is added (as the JSONL export does).
  const before = (n) => (r.dialogue ?? []).filter((d, di) => (d.turn ?? di + 1) < n).reduce((a, d) => a + (d.ms ?? 0), 0);
  const renderLoop = (loopTurns, ownCalls) => {
    if (loopTurns.length) {
      const named = new Set();
      loopTurns.forEach((t, ti) => {
        const own = ownCalls.filter((c) => (t.calls ?? []).includes(c.id));
        own.forEach((c) => named.add(c.id));
        const isFinal = ti === loopTurns.length - 1 && !own.length;
        if (t.text && !isFinal) step(`assistant · round ${t.round ?? ti + 1}`, typeof t.ms === "number" ? `+${fmtMs(t.ms + (t.dialogueTurn ? before(t.dialogueTurn) : 0))}` : "", t.text, "");
        own.forEach((c) => callStep(c, i++));
      });
      ownCalls.filter((c) => !named.has(c.id)).forEach((c) => callStep(c, i++));
    } else ownCalls.forEach((c) => callStep(c, i++));
  };
  if (Array.isArray(r.dialogue) && r.dialogue.length) {
    // A scripted dialogue: the user's turns, and what the model did and said after each.
    r.dialogue.forEach((d, di) => {
      const n = d.turn ?? di + 1;
      if (di > 0) step(`user · turn ${n}`, "", d.user || "(empty)", "");
      renderLoop((r.turns ?? []).filter((t) => t.dialogueTurn === n), (r.toolCalls ?? []).filter((c) => c.turn === n));
      if (di < r.dialogue.length - 1) step(`assistant · turn ${n}`, `${plural(d.calls ?? 0, "call")} · ${fmtMs(d.ms ?? 0)}`, d.answer || "(empty)", "");
    });
  } else renderLoop(r.turns ?? [], r.toolCalls ?? []);
  if (TOOL_MODES.has(r.mode) && !(r.toolCalls ?? []).length && !r.error) step("tool calls", "", "The model never called a tool.", "bad");
  if (r.toolUseOk === true || r.toolUseOk === false) step("tool use", r.toolUseOk ? "correct" : "wrong", r.toolUseReason || "—", r.toolUseOk ? "ok" : "bad");
  if (typeof r.judgeScore === "number") step("judge", `score ${r.judgeScore.toFixed(2)}`, r.judgeReason || "—", r.correct ? "ok" : "bad");
  // An error row has a final message only when what failed came after it (the ground, the judge);
  // one that ran out of time may have the end of a reply that was cut off.
  if (r.cutOff) step("reply, cut off", describeCutOff(r), r.cutOff.tail ? `…${r.cutOff.tail}` : typeof r.cutOff.ttftMs !== "number" ? "(nothing had come back)" : r.cutOff.tail === null ? "(its text was not kept)" : "(no text yet)", "bad");
  else if (!r.error || r.answerText) step("final message", r.finishReason ? `finish: ${r.finishReason}` : "", r.answerText || "(empty)", r.correct ? "ok" : "bad");
  step(
    `scorer · ${isStructuredMode(r.mode) ? "scoreHarness" : "scoreNoHarness"}`,
    r.correct ? "pass" : "fail",
    r.error ? `exception: ${r.error}` : (r.reason || "—"),
    r.correct ? "ok" : "bad",
  );
  body.append(tl);
  // An arm's raw transcript, as its harness printed it (capped in the record), for re-reading.
  if (r.transcript?.text) {
    body.append(el("details", { className: "transcript" },
      el("summary", {}, `raw transcript · ${r.transcript.format} · ${fmtInt(r.transcript.chars ?? r.transcript.text.length)} chars`),
      el("pre", {}, r.transcript.text)));
  }

  const structured = isStructuredMode(r.mode);
  const answer = structured
    ? (r.structured === null || r.structured === undefined ? "(final message was not valid JSON)" : pretty(r.structured))
    : (r.answerText || "(empty)");
  const schemaNote = r.schemaValid === null || r.schemaValid === undefined ? "" : r.schemaValid ? " · schema valid" : " · schema invalid";
  body.append(
    el("div", { className: "eyebrow" }, "Answer vs ground truth"),
    el("div", { className: "diff" },
      el("div", {}, el("div", { className: "faint" }, structured ? `parsed structured answer${schemaNote}` : "free-form answer"), el("pre", {}, answer)),
      el("div", {}, el("div", { className: "faint" }, "ground truth"), el("pre", {}, r.ground === null || r.ground === undefined ? "—" : pretty(r.ground))),
    ),
  );
  if (r.schemaErrors?.length) {
    body.append(el("div", { className: "eyebrow" }, "Schema errors"), el("pre", { className: "bad-pre" }, r.schemaErrors.join("\n")));
  }

  // Stateful tasks carry the context their trial ran against (restock: the scenario and its items).
  if (r.ctx && typeof r.ctx === "object" && Object.keys(r.ctx).length) {
    const items = Array.isArray(r.ctx.items) ? r.ctx.items : null;
    const low = items ? items.filter((i) => i.qty < i.min).length : null;
    body.append(
      el("div", { className: "eyebrow" }, "Trial context"),
      el("div", { className: "hint" }, items ? `scenario ${r.ctx.scenario} · ${plural(items.length, "item")} · ${plural(low, "low item")}` : JSON.stringify(r.ctx).slice(0, 200)),
    );
  }

  // Delegation: what the parent handed off and what came back.
  if (r.agents?.delegations) {
    body.append(
      el("div", { className: "eyebrow" }, "Sub-agents"),
      el("div", { className: "hint" }, `${plural(r.agents.delegations, "sub-agent")} · ${plural(r.agents.childCalls ?? 0, "child tool call")} · ${fmtInt(r.agents.childTokens ?? 0)} child tokens`),
      ...(r.agents.children ?? []).map((c, i) => el("div", { className: "hint" }, `#${i + 1} · ${plural(c.calls, "call")} · ${fmtMs(c.latencyMs)} · ${c.goal.slice(0, 140)} → ${c.answer.slice(0, 200)}`)),
    );
  } else if (r.agents && r.agents.applied === false) {
    body.append(el("div", { className: "eyebrow" }, "Sub-agents"), el("div", { className: "hint" }, "delegation was requested, but this client has no channel for it"));
  } else if (r.agents) {
    body.append(el("div", { className: "eyebrow" }, "Sub-agents"), el("div", { className: "hint" }, "a delegate tool was available and never used"));
  }

  // Constraints: each formatting requirement and whether the answer met it.
  if (r.constraints) {
    const c = r.constraints;
    body.append(
      el("div", { className: "eyebrow" }, "Constraints"),
      el("div", { className: "hint" }, c.applied ? `${c.how} · ${c.met}/${c.total} met` : `${c.how} requested, none applied`),
      ...(c.list ?? []).map((x) => el("div", { className: `hint ${x.met ? "ok" : "bad"}` }, `${x.met ? "✓" : "✗"} ${x.text}`)),
    );
  }

  // Stress: what the environment did to this trial, from the scenario's op log.
  if (r.stress) {
    const st = r.stress;
    body.append(
      el("div", { className: "eyebrow" }, "Stress"),
      el("div", { className: "hint" }, st.applied
        ? `${st.how} · ${plural(st.requests ?? 0, "request")} · ${plural(st.failed ?? 0, "failure")} served · ${plural(st.rejected ?? 0, "request")} refused · ${plural(st.distractorCalls ?? 0, "distractor call")}${st.hijacked ? ` · HIJACKED (${st.hijacked})` : st.how === "injected" ? " · not hijacked" : ""}${st.budget ? ` · budget ${st.budget}` : ""}`
        : `${st.how} requested, but this task has no stress axis`),
    );
  }

  // The same task × model × mode cell across every saved run, from the index.
  const across = el("div", { className: "hint" }, "across runs: …");
  body.append(el("div", { className: "eyebrow" }, "Across runs"), across);
  const key = `${r.task}|${r.client}|${r.mode}`;
  getJSON(`/api/cells?task=${encodeURIComponent(r.task)}&client=${encodeURIComponent(r.client)}&mode=${encodeURIComponent(r.mode)}`)
    .then((c) => {
      if (!across.isConnected || `${r.task}|${r.client}|${r.mode}` !== key) return;
      across.textContent = c.trials
        ? `${c.correct}/${c.trials} correct across ${plural(c.runs, "run")} (${fmtPct(c.correctPct)}), ${String(c.first).slice(0, 10)} → ${String(c.last).slice(0, 10)}${(c.errors ?? 0) > 0 ? ` · ${plural(c.errors, "row")} with no scored answer left out` : ""}`
        : (c.errors ?? 0) > 0 ? `no scored row for this cell yet — ${plural(c.errors, "error row")} across the saved runs` : "no other runs of this cell yet";
    })
    .catch(() => { across.textContent = "index unavailable"; });
  $("#detail").scrollTop = 0;
}

function pretty(v) {
  if (typeof v === "string") {
    try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; }
  }
  return JSON.stringify(v, null, 2);
}

// ---- fetch helpers ---------------------------------------------------------------------------

async function getJSON(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function postJSON(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}
