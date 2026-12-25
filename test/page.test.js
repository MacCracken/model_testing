// The page itself (src/web/public/app.js), run in this process against a real bench server: a DOM of
// the few operations it uses stands in for the browser, and every request it makes is written down.
// What is tested is what the page asks the server for — not how it looks.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "bench-page-"));
// Nothing outside this process is asked: no model daemon, no webserver, no key.
Object.assign(process.env, { RESULTS_DIR: join(root, "results"), BENCH_ENV_FILE: "", OLLAMA_BASE_URL: "http://127.0.0.1:9", SUT_PORT: "9", LOCAL_ENDPOINTS: "" });
for (const k of Object.keys(process.env)) if (/_API_KEY$/.test(k)) delete process.env[k];
mkdirSync(join(root, "results", "runs"), { recursive: true });

const { saveRun } = await import("../src/results.js");
const { closeStore } = await import("../src/store.js");
const { createBenchServer } = await import("../src/web/server.js");

// ---- a stand-in for the browser ------------------------------------------------------------------

class Node_ {
  constructor(tag = "") {
    this.tagName = tag; this.nodeType = 1; this.children = []; this.dataset = {}; this.listeners = {}; this.attrs = {}; this.value = ""; this.textContent = ""; this.className = ""; this.hidden = false; this.title = ""; this.innerHTML = "";
    this.style = { setProperty() {} };
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  get options() { return this.children; }
  get firstChild() { return this.children[0] ?? new Node_("#text"); }
  get selectedIndex() { return this.children.findIndex((c) => c.value === this.value); }
  append(...kids) { this.children.push(...kids); }
  prepend(...kids) { this.children.unshift(...kids); }
  insertBefore(kid, next) { const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, kid); return kid; }
  replaceChildren(...kids) { this.children = kids; }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute() {}
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type) { for (const fn of this.listeners[type] ?? []) fn({ target: this, preventDefault() {} }); }
  querySelector() { return new Node_(); }
  querySelectorAll() { return []; }
  matches() { return false; }
  closest() { return null; }
  contains() { return false; }
  remove() {} focus() {} blur() {} scrollIntoView() {} click() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; }
}

const asked = [];     // every request the page made, in order
const byId = new Map();
let server, origin;

const until = async (what, ms = 5000) => { const end = Date.now() + ms; while (!what()) { if (Date.now() > end) throw new Error(`the page never got there: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const at = (sel) => { if (!byId.has(sel)) byId.set(sel, new Node_()); return byId.get(sel); };

before(async () => {
  server = createBenchServer({ host: "127.0.0.1", preflight: async () => ({ ok: true, checked: [], problems: [] }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
  Object.assign(globalThis, {
    // What the page puts off for later (asking again for a scorecard it could not read) does not hold this process open.
    setTimeout: (fn, ms, ...rest) => { const t = realTimeout(fn, ms, ...rest); if (ms > 5000) t.unref(); return t; },
    HTMLElement: Node_,
    document: { querySelector: at, querySelectorAll: () => [], createElement: (t) => new Node_(t), createElementNS: (_n, t) => new Node_(t), createTextNode: (t) => Object.assign(new Node_("#text"), { textContent: t }), addEventListener() {}, documentElement: new Node_("html"), body: new Node_("body"), visibilityState: "hidden", activeElement: null },
    localStorage: { getItem: () => null, setItem() {} },
    confirm: () => true,
    fetch: (url, init) => { asked.push(String(url)); return realFetch(new URL(url, origin), init); },
    setInterval: () => 0, // the status poll: nothing here waits twenty seconds
    // One snapshot and its "done", as the server sends them for a run that is not in flight.
    EventSource: class {
      constructor(url) {
        asked.push(String(url));
        this.readyState = 1;
        realFetch(new URL(url, origin)).then((r) => r.text()).then((body) => { for (const block of body.split("\n\n")) if (block.startsWith("data: ") && this.readyState !== 2) this.onmessage?.({ data: block.slice(6) }); });
      }
      close() { this.readyState = 2; }
    },
  });
  globalThis.EventSource.CLOSED = 2; globalThis.EventSource.CONNECTING = 0;
});
after(() => { server.closeAllConnections?.(); server.close(); closeStore(); rmSync(root, { recursive: true, force: true }); });

const row = (index, over = {}) => ({ task: "wordmath2", mode: "harness", client: "fake:m", model: "m", index, correct: true, reason: "", latencyMs: 5, toolCalls: [], toolResults: [], answerText: "1", structured: { answer: 1 }, schemaValid: true, usage: null, error: null, ...over });
const run = (id, createdAt, rows, over = {}) => ({ id, createdAt, finishedAt: createdAt, status: "done", source: "cli", config: { tasks: ["wordmath2"], modes: ["harness"], clients: ["fake:m"], count: rows.length, parallel: 1, modelParams: {} }, versions: null, warnings: [], progress: { completed: rows.length, total: rows.length }, rows, ...over });

// The page's module, its "/lib/…" imports pointed at the files the server serves under that name.
async function openPage() {
  const src = (f) => new URL(`../src/${f}`, import.meta.url).href;
  const code = readFileSync(new URL("../src/web/public/app.js", import.meta.url), "utf8").replace(/from "\/lib\/([\w./-]+)"/g, (_m, f) => `from ${JSON.stringify(src(f))}`);
  const file = join(root, "app.mjs");
  writeFileSync(file, code);
  await import(pathToFileURL(file).href);
  await until(() => at("#history").listeners.change && at("#history").children.length);
}
const choose = (value) => { at("#history").value = value; at("#history").fire("change"); };
const listed = () => at("#history").children.map((o) => o.value);

const PARENT = "20260101T000000-aaaa", FILL = "20260102T000000-bbbb";
const text = (n) => (n instanceof Node_ ? [n.textContent, ...n.children.map(text)].join(" ") : String(n ?? ""));

test("opening a past run asks the server for it once, and its fills come with it", async () => {
  saveRun(run(PARENT, "2026-01-01T00:00:00.000Z", [row(1), row(2, { correct: false, error: "fake:m: fetch failed", errorKind: "transport" })]));
  saveRun(run(FILL, "2026-01-02T00:00:00.000Z", [row(2)], { parent: { id: PARENT, kind: "fill" } }));
  await openPage();
  asked.length = 0;
  choose(PARENT);
  await until(() => at("#report").hidden === false && asked.some((u) => u.startsWith("/api/runs?"))); // the list is read again once the run is in
  assert.deepEqual(asked.filter((u) => u.startsWith(`/api/runs/${PARENT}`)), [`/api/runs/${PARENT}/events`]);
  assert.match([...byId.values()].filter((n) => n !== at("#history")).map(text).join(" "), new RegExp(FILL), "the report names the run that filled it");
  // A run nobody filled says nothing of the kind.
  choose(FILL);
  await until(() => asked.filter((u) => u.startsWith("/api/runs?")).length === 2);
  assert.deepEqual(asked.filter((u) => u.startsWith(`/api/runs/${FILL}`)), [`/api/runs/${FILL}/events`]);
});

test("the history list goes back past a thousand runs, to the first there is", async () => {
  const day = (i) => new Date(Date.UTC(2026, 1, 1) + i * 60_000).toISOString();
  for (let i = 0; i < 1250; i++) saveRun(run(`20260201T${String(i).padStart(6, "0")}-cccc`, day(i), [row(1)]));
  asked.length = 0;
  at("#history-filter").fire("input"); // typed in: the list is read again, once the typing has stopped
  await until(() => asked.length === 1 && listed().length === 102);
  assert.match(text(at("#history").children[0]), /newest 100 of 1252/);
  asked.length = 0;
  for (let shown = 100; shown < 1252;) {
    choose("__more");
    const want = Math.min(shown + 200, 1252);
    await until(() => listed().filter((v) => v && v !== "__more").length === want);
    shown = want;
  }
  const all = listed().filter(Boolean);
  assert.equal(all.includes("__more"), false, "nothing lies further back");
  assert.equal(new Set(all).size, 1252, "every run once");
  assert.deepEqual(all.slice(-2), [FILL, PARENT]);
  assert.deepEqual(asked.filter((u) => u.includes("offset")), ["/api/runs?limit=100&offset=1000", "/api/runs?limit=300&offset=1000"], "one answer holds a thousand; the rest is asked for from there");
});

test("a tool call the server could not read is named on the page as what it is, whatever the row was stamped", async () => {
  const id = "20260301T000000-dddd";
  const said = "fake:m: the provider reported an error mid-stream: XML syntax error on line 4: unexpected EOF — the stream from http://h/v1/chat/completions ended early";
  saveRun(run(id, "2026-03-01T00:00:00.000Z", [row(1), row(2, { correct: false, error: said, errorKind: "transport", errorSource: "endpoint", failure: { kind: "infra", detail: "transport" } })]));
  asked.length = 0;
  choose(id);
  await until(() => at("#report").hidden === false && asked.some((u) => u.startsWith("/api/runs?")));
  const titles = (n) => (n instanceof Node_ ? [n.title, ...n.children.flatMap(titles)] : []);
  const all = [...byId.values()].flatMap(titles);
  assert.ok(all.includes("error · malformed"), "the trial log's mark");
  assert.ok(all.some((t) => /#2 · error \(malformed\) · /.test(t)), "the grid's cell");
  assert.ok(all.some((t) => /^delivery — .*a tool call the server could not read/.test(t)), "the kind it is counted under says it holds these");
  assert.match(text(at("#failures")), /delivery\/malformed 1/);
});

// What the page posts to start a run: the body of the next POST /api/runs, whatever the server makes of it.
async function posted(act) {
  const real = globalThis.fetch;
  let body = null;
  globalThis.fetch = (url, init) => { if (init?.method === "POST" && String(url) === "/api/runs") body = JSON.parse(init.body); return real(url, init); };
  try { act(); await until(() => body); await until(() => at("#run").textContent !== "Checking the endpoints…" && at("#replay-run").textContent !== "Checking the endpoints…"); return body; } finally { globalThis.fetch = real; }
}

test("Settings has a time limit and a cost cap: sent as they were typed, left out when empty, refused in the setup panel by name", async () => {
  const html = readFileSync(new URL("../src/web/public/index.html", import.meta.url), "utf8");
  for (const [id, label] of [["time-limit", "time limit (s)"], ["cost-cap", "cost cap"]]) assert.match(html, new RegExp(`<label for="${id}"[^>]*>${label.replace(/[()]/g, "\\$&")}</label><input id="${id}" type="text"`));
  const none = await posted(() => at("#run").fire("click"));
  assert.deepEqual(["timeoutSec", "maxCost"].filter((k) => k in none), []);
  at("#time-limit").value = " 900 ";
  at("#cost-cap").value = "$5";
  const body = await posted(() => at("#run").fire("click"));
  assert.deepEqual([body.timeoutSec, body.maxCost], ["900", "$5"], "what was typed, not a blank for what a number field cannot read");
  Object.assign(at("#time-limit"), { value: "" });
  Object.assign(at("#cost-cap"), { value: "" });
});

test("replay run puts the cost cap of the run in front of the person and sends that amount; a run without one says nothing of it", async () => {
  const said = [];
  const confirm = globalThis.confirm;
  globalThis.confirm = (text) => { said.push(text); return true; };
  try {
    for (const [id, maxCost] of [["20260501T000000-aaab", 3], ["20260502T000000-aaac", null]]) {
      const base = run(id, "2026-05-01T00:00:00.000Z", [row(1)], maxCost ? { status: "budget", spent: { amount: 3, currency: "EUR", unseen: 0 } } : {});
      saveRun({ ...base, config: { ...base.config, maxCost } });
      asked.length = 0;
      choose(id);
      await until(() => asked.some((u) => u.startsWith("/api/runs?")));
      const body = await posted(() => at("#replay-run").fire("click"));
      assert.deepEqual(body, { replayOf: id, ...(maxCost ? { maxCost } : {}) });
    }
  } finally { globalThis.confirm = confirm; }
  assert.match(said[0], /as a new run parented to this one\. It runs under this run's cost cap, 3\.00 EUR: no trial starts once it has cost that\.$/);
  assert.match(said[1], /as a new run parented to this one\.$/);
});

test("the replay question counts the trials the run set out to do: the ones it names, or its plan's size where it was cut short", async () => {
  const said = [];
  const confirm = globalThis.confirm;
  globalThis.confirm = (text) => { said.push(text); return false; };
  try {
    const only = [1, 4, 7, 10].map((i) => `wordmath2|harness|fake:m|${i}`);
    for (const [id, config, progress] of [["20260601T000000-aaad", { only, trialsOf: { wordmath2: [1, 4, 7, 10] }, count: 10 }, { completed: 1, total: 1 }], ["20260602T000000-aaae", { count: 9 }, { completed: 1, total: 9 }]]) {
      const base = run(id, "2026-06-01T00:00:00.000Z", [row(1)], { status: "budget", progress });
      saveRun({ ...base, config: { ...base.config, ...config } });
      asked.length = 0;
      choose(id);
      // The question is about the run on the page: asked once that is this one, and no stream of it is open any more.
      await until(() => { at("#replay-run").fire("click"); return said.at(-1)?.includes(id); });
    }
  } finally { globalThis.confirm = confirm; }
  const n = (id) => said.findLast((s) => s.includes(id)).match(/\? (\d+ trials?) on the same instances/)?.[1];
  assert.deepEqual([n("aaad"), n("aaae")], ["4 trials", "9 trials"]);
});

test("the paired comparison has a line for a family met at more than one level, a minted one included", async () => {
  const id = "20260701T000000-aaaf";
  const side = (client, right) => ["wordmath2", "wordmath9", "convert2"].flatMap((task) => [1, 2].map((i) => row(i, { task, client, correct: right })));
  const base = run(id, "2026-07-01T00:00:00.000Z", [...side("fake:m", false), ...side("fake:n", true)]);
  saveRun({ ...base, config: { ...base.config, tasks: ["wordmath2", "wordmath9", "convert2"], clients: ["fake:m", "fake:n"] } });
  choose(id);
  await until(() => /wordmath9/.test(text(at("#compare"))));
  assert.match(text(at("#compare")).replace(/\s+/g, " "), /task A B both .* convert2 0% 100% 0 0 2 0 p=0\.500 family A B both A only B only neither McNemar wordmath 0% 100% 0 0 4 0 p=0\.125 overall: /);
});

test("the page says what a run ran under — its time limit, what it spent of its cap — and why a gauge missed", async () => {
  const id = "20260401T000000-eeee";
  const said = "fake:m: the provider reported an error: error parsing tool call: raw='{' — the stream from http://h/v1/chat/completions ended early";
  const step = (n, level, correct, over = {}) => row(n, { task: `wordmath${level}`, correct, gauge: { family: "wordmath", level, step: n, visit: 1, counted: true }, ...over });
  const path = [{ level: 2, rung: 0, index: 1, correct: true }, { level: 3, rung: 1, index: 2, correct: false }];
  const gauge = { client: "fake:m", mode: "harness", instanceSeed: 7, settings: { up: 1, maxTrials: 2, maxReversals: 4, edge: 4 }, byFamily: { wordmath: { family: "wordmath", mode: "harness", ladder: [2, 3], path, reversals: [], stopped: "cost", lost: 0 } } };
  const base = run(id, "2026-04-01T00:00:00.000Z", [step(1, 2, true), step(2, 3, false, { error: said, errorKind: "malformed" })], { status: "budget", gauge, spent: { amount: 2.5, currency: "USD", unseen: 1 } });
  saveRun({ ...base, config: { ...base.config, tasks: ["wordmath2", "wordmath3"], instanceSeed: 7, limits: { "fake:m": 900_000 }, maxCost: 3, gauge: { families: ["wordmath"], timeoutSec: 900 } } });
  choose(id);
  await until(() => /2 trials · budget/.test(text(at("#headline"))));
  assert.match(text(at("#headline")), /time limit: 900 s a request \(default 300 s\) for fake:m/);
  assert.match(text(at("#headline")), /cost cap: \$2\.50 of \$3\.00 spent \(1 trial\(s\) gave no usage to price\)/);
  assert.match(text(at("#gauge")), /walk ended: cost cap reached.*1 of 1 miss was a tool call the server could not read/);
  assert.match(text(at("#gauge")), /trial 2: wordmath 3 #2 — a tool call the server could not read, a miss/);
});
