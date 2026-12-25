// Task family: needle — long-context retrieval and aggregation over a generated server log.
//
// A seeded log of N lines (needle8k / needle32k / needle100k, by approximate prompt tokens) with one
// of three questions, rotated by seed: a single needle (the latency of one request id, planted at a
// depth of 10 %, 50 % or 90 % — recorded, so a position sweep falls out of the rows), a multi-needle
// (which hosts logged a CRITICAL event), or an aggregation (how many ERROR lines one service logged).
// Free-form and schema-only modes read the whole log inline; the tool modes get a grep and a count
// over the same log served by the webserver — so the harness delta here is "search versus read".
// The `needlehop` family asks a fourth kind of question at the same sizes: one line says it retried
// another request, and the answer is that other request's latency — two lookups, the second one's
// key only readable from the first.

import { labelModel } from "../providers/index.js";
import { dice, numberIn } from "./gen.js";
import { printOf } from "../asked.js";
import { BASE } from "./util.js";
import { api, enc } from "./scenario.js";

const SERVICES = ["billing", "auth", "search", "catalog", "orders", "mailer", "gateway", "reports"];
const LEVELS = ["INFO", "INFO", "INFO", "INFO", "INFO", "DEBUG", "DEBUG", "WARN", "ERROR"];
const MSGS = {
  INFO: ["request served", "cache hit", "cache miss", "job scheduled", "token refreshed", "batch flushed", "session opened", "healthcheck ok"],
  DEBUG: ["parsed headers", "selected shard", "pool checkout", "template rendered"],
  WARN: ["slow query", "retrying upstream", "queue depth high", "certificate expires soon"],
  ERROR: ["upstream timeout", "db connection reset", "invalid payload", "quota exceeded", "write failed"],
};
const TOKENS_PER_LINE = 42; // calibrated live: ~41 tokens a line on OpenAI's tokenizer, ~47 on Anthropic's (hex ids and timestamps tokenize badly)
const DEPTHS = [0.1, 0.5, 0.9];
const KINDS = ["single", "multi", "agg", "hop"];

const hex = (d, n) => Array.from({ length: n }, () => "0123456789abcdef"[d.int(0, 15)]).join("");
const pad = (n) => String(n).padStart(2, "0");

export function linesFor(tokens) { return Math.max(40, Math.round(tokens / TOKENS_PER_LINE)); }

export function generate(seed, tokens, { kind: kindIndex = null } = {}) {
  const d = dice(seed);
  const n = linesFor(tokens);
  let t = Date.UTC(2026, d.int(0, 11), d.int(1, 28), d.int(0, 23), d.int(0, 59), 0);
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < n; i++) {
    t += d.int(1, 20) * 1000;
    const dt = new Date(t);
    const level = d.pick(LEVELS);
    let req = hex(d, 6);
    while (seen.has(req)) req = hex(d, 6);
    seen.add(req);
    rows.push({ ts: `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}Z`, host: `host-${d.int(1, 40)}`, svc: d.pick(SERVICES), level, req, latency: d.int(5, 900), bytes: d.int(100, 50000), msg: d.pick(MSGS[level]) });
  }
  // The plain family rotates its three question kinds with the trial index; a kind asked for by
  // index (the hop family asks for the fourth) is taken as is.
  const kind = kindIndex === null || kindIndex === undefined ? KINDS[seed % 3] : KINDS[kindIndex];
  let question, answer, key, depth = null, hops = null;
  if (kind === "single") {
    depth = DEPTHS[d.int(0, 2)];
    const i = Math.min(n - 1, Math.max(0, Math.round(depth * n)));
    const r = rows[i];
    question = `What latency (in ms) was recorded for request ${r.req}?`;
    answer = r.latency;
    key = [r.req];
  } else if (kind === "multi") {
    const k = 3;
    const hosts = new Set();
    while (hosts.size < k) hosts.add(`host-${d.int(1, 40)}`);
    const positions = new Set();
    while (positions.size < k) positions.add(d.int(0, n - 1));
    [...positions].forEach((i, j) => { rows[i] = { ...rows[i], level: "CRITICAL", host: [...hosts][j], msg: d.pick(["disk full", "kernel panic averted", "primary lost", "oom killer invoked"]) }; });
    question = "Which hosts logged a CRITICAL event? List every one of them.";
    answer = [...hosts].sort();
    key = ["CRITICAL"];
  } else if (kind === "hop") {
    // One line says it retried another request; the answer is that request's latency. The two
    // lines are drawn independently, so the retried request sits above the retry in about half the
    // logs and below it in the rest — the question therefore says "another", never "earlier".
    const i = d.int(0, n - 1);
    let j = d.int(0, n - 1);
    while (j === i) j = d.int(0, n - 1);
    const a = rows[i];
    const x = rows[j];
    rows[i] = { ...a, msg: `retry of req ${x.req}` };
    question = `Request ${a.req} was a retry of another request (named in its msg). What latency (in ms) was recorded for the request it retried?`;
    answer = x.latency;
    key = [a.req, x.req];
    hops = [Math.round((100 * i) / n) / 100, Math.round((100 * j) / n) / 100];
  } else {
    const svc = d.pick(SERVICES);
    const count = rows.filter((r) => r.svc === svc && r.level === "ERROR").length;
    question = `How many lines did the ${svc} service log at level ERROR?`;
    answer = count;
    key = [svc, "ERROR"];
  }
  const lines = rows.map((r) => `${r.ts} ${r.host} svc=${r.svc} level=${r.level} req=${r.req} latency=${r.latency}ms bytes=${r.bytes} msg="${r.msg}"`);
  const text = lines.join("\n");
  return { seed, tokens, kind, depth, hops, lines: n, question, answer, key, text, approxTokens: n * TOKENS_PER_LINE };
}

// The instance a saved row ran against, minted again from what the row's ctx keeps (seed, tokens,
// kind): the row records no log text, and this is how a replay or a re-score gets it back. The log
// id is the webserver's for that trial and is not part of the instance.
export function remint({ seed, tokens, kind }) {
  const k = KINDS.indexOf(kind);
  if (k < 0) throw new Error(`needle: unknown question kind "${kind}"`);
  return generate(seed, tokens, { kind: k });
}

const tools = [
  {
    name: "grep_log",
    description: "Search the log with a regular expression. Returns the matching lines with their line numbers (up to `limit`, default 50) and the total number of matches.",
    parameters: { type: "object", properties: { log: { type: "string", description: "The log id." }, pattern: { type: "string", description: "A regular expression, e.g. req=7f3a2c or level=ERROR" }, limit: { type: "integer" } }, required: ["log", "pattern"] },
    impl: async ({ log, pattern, limit }) => api("GET", `/api/logs/${enc(log)}?grep=${enc(pattern)}${limit ? `&limit=${enc(limit)}` : ""}`),
  },
  {
    name: "count_log",
    description: "Count the lines matching a regular expression. Returns { count }.",
    parameters: { type: "object", properties: { log: { type: "string", description: "The log id." }, pattern: { type: "string" } }, required: ["log", "pattern"] },
    impl: async ({ log, pattern }) => api("GET", `/api/logs/${enc(log)}/count?grep=${enc(pattern)}`),
  },
];

const schema = {
  type: "object",
  properties: {
    work: { type: "array", items: { type: "string" }, description: "What you looked at, before the answer." },
    answer: { type: ["integer", "array"], items: { type: "string" }, description: "The number asked for, or the list of hosts." },
  },
  required: ["answer"],
};

const hostsIn = (text) => [...new Set((String(text ?? "").toLowerCase().match(/host-\d+/g) ?? []))].sort();
// The hosts an answer names. A list is read element by element, so a model that joins them into one
// string inside the array (["host-16, host-8, host-31"]) scores like one that lists them; an element
// with no host in it stays as itself, so junk in the list still counts as an extra.
const hostList = (got) => (Array.isArray(got)
  ? [...new Set(got.flatMap((h) => { const hs = hostsIn(h); return hs.length ? hs : [String(h).toLowerCase().trim()]; }))].sort()
  : hostsIn(got));

// The answer line of a free-form reply: the last line of the form "answer: …" — the colon or equals
// sign is required, so "To answer this question…" and "the answer is on line 96" are not it — and
// what follows the sign, or the lines under it when the line ends there (a list below "answer:").
// A line that opens with the label outranks one that only contains it, as in `numberIn`: "Note on
// the answer: line 96 has it" under "answer: 851" is a remark. Null when the reply has no such line.
const OWN_LINE = /^[\s>#*_`"'-]*(?:final\s+)?answer\b[\s*_`"']{0,4}[:=](.*)$/i;
const ANY_LINE = /\banswer\b[\s*_`"']{0,4}[:=](.*)$/i;
function answerTail(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (const form of [OWN_LINE, ANY_LINE]) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(form);
      if (m) return /[^\s*_`"']/.test(m[1]) ? m[1] : lines.slice(i + 1).join("\n");
    }
  }
  return null;
}
// The number an answer line gives: the first one after the sign, so a remark behind it does not
// replace it ("answer: 412 ms (request 7f3a2c)", "answer: 3 (of 190 lines)") — never a digit run
// inside a request id. A reply with no answer line is read as before (`numberIn`).
function freeNumber(text) {
  const tail = answerTail(text);
  if (tail === null) return numberIn(text);
  const m = tail.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/(?<![0-9a-f.])-?\d+(?:\.\d+)?(?![0-9a-f]|\.\d)/i);
  return m ? Number(m[0]) : NaN;
}
// What a free-form reply answers, per kind: the hosts on the answer line (anywhere in the reply
// when there is none), or the number.
const freeAnswer = (kind, text) => (kind === "multi" ? answerTail(text) ?? String(text ?? "") : freeNumber(text));

function judge(kind, got, ground) {
  if (kind === "multi") {
    const want = ground.answer;
    const have = hostList(got);
    const missing = want.filter((h) => !have.includes(h)), extra = have.filter((h) => !want.includes(h));
    return missing.length || extra.length ? { correct: false, reason: `hosts ${[missing.length ? `missing ${missing.join(", ")}` : "", extra.length ? `extra ${extra.join(", ")}` : ""].filter(Boolean).join("; ")}` } : { correct: true, reason: `all ${want.length} hosts — right` };
  }
  const n = typeof got === "number" ? got : Array.isArray(got) ? NaN : numberIn(got);
  if (!Number.isFinite(n)) return { correct: false, reason: "no number in the answer" };
  return n === ground.answer ? { correct: true, reason: `${n} — right` } : { correct: false, reason: `answered ${n}, expected ${ground.answer}` };
}

// Does a tool result say the webserver does not hold exactly this log? The id is compared whole,
// never as a substring: an id passed in quotes, with a space after it, as "logs/log-1a2b" or
// "log-1a2b.log" contains the real one and is still another log, one the server never had — the
// model's 404, not the store's. A bench tool's failure names the id in the call the result
// records (else in the path of its error); an arm's own fetch reports the server's JSON reply,
// which carries the id it was asked for.
function lostLog(result, log) {
  const c = String(result?.content ?? "");
  if (/→ 404: unknown log/.test(c)) {
    if (typeof result?.arguments?.log === "string") return result.arguments.log === log;
    const asked = c.match(/\/api\/logs\/([^/?\s]+)/)?.[1];
    try { return asked !== undefined && decodeURIComponent(asked) === log; } catch { return false; }
  }
  return [...c.matchAll(/\{[^{}]*"error"\s*:\s*"unknown log"[^{}]*\}/g)].some((m) => { try { return JSON.parse(m[0]).id === log; } catch { return false; } });
}

function makeNeedle(tokens, label, { hop = false } = {}) {
  const intro = (ctx) => `A server log of ${ctx.lines} lines follows (one event per line: timestamp, host, svc, level, req, latency, bytes, msg).`;
  const fmt = (ctx) => (ctx.kind === "multi" ? "the host names, comma-separated" : "the number");
  return {
    name: `${hop ? "needlehop" : "needle"}${label}`,
    family: hop ? "needlehop" : "needle",
    level: tokens,
    category: "long-context",
    server: true, // runs against the webserver: a run checks it is up first
    capabilities: hop ? ["long-context", "retrieval", "multi-hop"] : ["long-context", "retrieval"],
    seeded: true,
    description: hop
      ? `A ~${label}-token server log where one line says it retried another request; the answer is that request's latency — two lookups, the second key only readable from the first. Read inline, or searched with grep and count tools. Minted per trial.`
      : `A ~${label}-token server log with one question per trial — one planted line, three CRITICAL hosts, or an ERROR count per service; read inline, or searched with grep and count tools. Minted per trial.`,
    model: labelModel,
    maxRounds: hop ? 8 : 6,

    setup: async ({ seed, index = 1, mode, client } = {}) => {
      // The plain family's kind rotates with the trial index, so six trials per cell cover each
      // kind twice; the hop family always asks its own question.
      const g = generate(seed >>> 0, tokens, { kind: hop ? 3 : (index - 1) % 3 });
      // The tool modes and the arms read the same log from the webserver. A trial that reads it
      // inline posts nothing: the server's log store is bounded, and room spent on a log nobody
      // fetches pushes out one a slower trial is still searching. An arm runs schema-only too,
      // from a goal that names the log on the server, so it always gets one.
      if (mode === "noHarness" || (mode === "schemaOnly" && !client?.structuredOnly)) return { ...g, log: null };
      const res = await fetch(`${BASE}/api/logs`, { method: "POST", headers: { "content-type": "text/plain" }, body: g.text });
      if (!res.ok) throw new Error(`POST /api/logs → ${res.status}`);
      const { id } = await res.json();
      return { ...g, log: id };
    },

    // The row records the context without the log itself: what scoring reads (kind, answer, depth,
    // key), the question, the log id and the seed stay, and `remint` mints the log again from the
    // seed. With the log, 36 needle100k rows made a 15 MB run file, 14.9 MB of it this one field. Its
    // print stays, so a later row can be told from one that searched another log.
    recordCtx: ({ text, ...rest }) => ({ ...rest, print: printOf(text) }),

    goal: (ctx) => `A webserver runs at ${BASE}. It holds a server log (id ${ctx.log}, ${ctx.lines} lines; fields per line: timestamp, host, svc, level, req, latency, bytes, msg). GET /api/logs/${ctx.log}?grep=<regex>&limit=<n> returns matching lines with line numbers and the total count; GET /api/logs/${ctx.log}/count?grep=<regex> returns just the count. Question: ${ctx.question} Answer with ${fmt(ctx)}.`,

    noHarness: {
      prompt: (ctx) => `${intro(ctx)} Read it and answer the question at the end. Finish with a line of the form "answer: <${fmt(ctx)}>".\n\n${ctx.text}\n\nQuestion: ${ctx.question}`,
      extract: "text",
    },
    schemaOnly: {
      system: "You are a careful log analyst. Return the requested JSON.",
      prompt: (ctx) => `${intro(ctx)} Read it and answer the question at the end with a JSON object { "work": [...], "answer": <${fmt(ctx)}> }.\n\n${ctx.text}\n\nQuestion: ${ctx.question}`,
      tools: [],
      schema,
      extract: "structured",
    },
    harness: {
      system: "You are a careful log analyst. The log is on the server: search it with grep_log and count_log rather than guessing, then return the requested JSON.",
      prompt: (ctx) => `Log id ${ctx.log} (${ctx.lines} lines; fields per line: timestamp, host, svc, level, req, latency, bytes, msg). Question: ${ctx.question} Use grep_log / count_log, then answer with a JSON object { "work": [...], "answer": <${fmt(ctx)}> }.`,
      tools,
      schema,
      extract: "structured",
    },
    toolOnly: {
      system: "You are a careful log analyst. The log is on the server: search it with grep_log and count_log rather than guessing.",
      prompt: (ctx) => `Log id ${ctx.log} (${ctx.lines} lines; fields per line: timestamp, host, svc, level, req, latency, bytes, msg). Question: ${ctx.question} Use grep_log / count_log, then finish with a line of the form "answer: <${fmt(ctx)}>".`,
      tools,
      extract: "text",
    },

    eval: {
      // A search that came back "unknown log" for this trial's own log means the webserver dropped
      // it while the trial ran: the model answered without its tool, so the trial is the bench's
      // error — a row a fill runs again — not the model's miss. (An id the model made up or
      // mis-spelled names another log and stays its own mistake: `lostLog` compares the id whole.)
      ground: ({ ctx, toolResults = [] } = {}) => {
        if (!ctx) return null;
        if (ctx.log && toolResults.some((r) => lostLog(r, ctx.log))) {
          throw new Error(`log ${ctx.log} was no longer on the webserver when the trial searched it (its log store is bounded)`);
        }
        return { kind: ctx.kind, answer: ctx.answer, depth: ctx.depth };
      },
      toolUse: ({ toolCalls, ctx }) => {
        const calls = toolCalls.filter((c) => c.name === "grep_log" || c.name === "count_log");
        if (!calls.length) return { ok: false, reason: "the log was never searched" };
        const patterns = calls.map((c) => String(c.arguments?.pattern ?? "").toLowerCase()).join("\n");
        const hit = (ctx?.key ?? []).every((k) => patterns.includes(String(k).toLowerCase()));
        return hit ? { ok: true, reason: `searched for ${ctx.key.join(" and ")} in ${calls.length} call(s)` } : { ok: false, reason: `${calls.length} search(es), none for ${ctx.key.join(" and ")}` };
      },
      scoreHarness: (out, ground) => (out && typeof out === "object" ? judge(ground.kind, out.answer, ground) : { correct: false, reason: "no structured output" }),
      scoreNoHarness: (out, ground) => judge(ground.kind, freeAnswer(ground.kind, out), ground),
      canon: (answer, { structured }) => {
        if (!structured) {
          // Hosts when the answer names several, or one and no number beside it ("answer: host-16"
          // is that host, not the number −16); otherwise the number.
          const tail = freeAnswer("multi", answer), hosts = hostsIn(tail);
          return hosts.length > 1 || (hosts.length === 1 && !/\d/.test(String(tail).replace(/host-\d+/gi, ""))) ? hosts.join(",") : String(freeNumber(answer));
        }
        const v = answer?.answer;
        return Array.isArray(v) ? hostList(v).join(",") : String(hostsIn(v).length > 1 ? hostsIn(v).join(",") : numberIn(v));
      },
    },
  };
}

const SIZES = [[8000, "8k"], [32000, "32k"], [100000, "100k"]];
export const needleTasks = SIZES.map(([t, l]) => makeNeedle(t, l));
export const needlehopTasks = SIZES.map(([t, l]) => makeNeedle(t, l, { hop: true }));
export { tools, schema, makeNeedle, SERVICES, KINDS };
