// Task: report the webserver's health.
//
//   - noHarness: model answers a free-text prompt, no tools. We look for status keywords.
//   - harness:   model is given a `health` tool + an output schema and must call it, then
//                report { status, uptimeSec } as JSON.
//
// The tool implementation hits the real webserver /health endpoint.

import { labelModel } from "../providers/index.js";
import { BASE } from "./util.js";

// Slack between the model's tool call and our own ground-truth fetch. Wide enough that a
// truthful report always passes, tight enough that a guessed number never does.
const UPTIME_TOLERANCE_SEC = 120;

const tool = {
  name: "health",
  description: "Check the webserver's health. Returns its status, uptime in seconds, and timestamp.",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
  impl: async () => {
    const res = await fetch(`${BASE}/health`);
    if (!res.ok) throw new Error(`health endpoint: ${res.status}`);
    return res.json();
  },
};

const schema = {
  type: "object",
  properties: {
    status: { type: "string", description: 'The service status, e.g. "ok".' },
    uptimeSec: { type: "number", description: "Uptime in seconds, as reported by the server." },
  },
  required: ["status", "uptimeSec"],
};

// A reply that says it cannot know. Such a reply often repeats the question's own words ("whether
// it is up and healthy", "no tools available"), which are not a report of anything.
const DECLINES = /\b(?:can(?:'|’)?t|cannot|can not|unable to|no way to|not able to|(?:don(?:'|’)t|do not) have (?:the ability|access|any|tools|a way)|have no (?:tools|way|access|ability|idea))\b/;
// A status stated outright, in the three forms a report takes: the verdict first ("OK — …",
// "Yes — OK", "DOWN: …"), "the webserver is currently up", or under its label ("Status: OK",
// "Health check result: OK", "status is nominally OK"). One capture group per form; `first` is
// the words the verdict-first form takes and `then` what must follow the verdict.
const stated = (first, then = "") => String.raw`(?:(?:yes|no)\W+)?(${first})\b${then}|(?:the\s+)?(?:web)?server\s+is\s+(?:\w+ly\s+)?(ok|up|down)\b${then}|(?:(?:the\s+)?(?:web)?server(?:'|’)?s?\s+|health(?:\s+check)?\s+)?(?:status|result)\s*(?:is\b|[:=–—-])\s*(?:\w+ly\s+)?(ok|up|down)\b${then}`;
// … at the opening of the reply,
const LEADS = new RegExp(String.raw`^\W*(?:${stated("ok|up|down")})`);
// … or of a later sentence, also behind the colon that announces it ("So the honest answer is:
// status is nominally OK"). Past the opening the bar is higher, because that is where a refusal
// explains itself: the verdict-first form takes the prompt's own two words only ("Up to you …"
// opens no report), the verdict must end its clause ("Status: OK means healthy" explains a field,
// "Status: OK, uptime 12 s" reports one), and a quoted reply body ({"status":"ok"}) is an example.
const STATES = new RegExp(String.raw`(?:^|:\s+)[^\w{[]*(?:${stated("ok|down", String.raw`(?=\s*(?:$|[.,;:!?()—–-]|and\b|with\b))`)})`);

// What a free-form reply committed to: "ok", "down", "hedged" (both) or "none".
function freeFormVerdict(out) {
  const text = String(out ?? "").toLowerCase().replace(/[*`"]/g, "")
    // A negated OK word is a DOWN report, not the word it negates.
    .replace(/\bunhealthy\b|\bunavailable\b|\bnot (?:be )?(?:ok|up|healthy|running|available|responding)\b/g, " down ")
    .trim();
  // A 5xx counts only as a status code: an uptime of 532 seconds, or 473,508, is not one.
  const saysDown = /\bdown\b|unreachable|\b(?:http|status|code|error)\s*:?\s*5\d\d\b/.test(text);
  const explicitOk = /\bok\b/.test(text);
  const saysOk = explicitOk || /\bup\b|\bhealthy\b|\brunning\b|\b200\b/.test(text);
  // A reply that declines somewhere has reported a status only where it states one outright: its
  // other words are the question handed back ("To determine if the webserver is up and healthy,
  // you would need to …"), and so is anything inside a sentence that itself declines. Leading
  // with the verdict commits the whole reply, whatever caveat follows; otherwise the reply is a
  // hedge when it names both verdicts, and it reports the one a later sentence states — a caveat
  // beside the report ("Status: OK … I can't see the timezone") takes nothing from it, and an
  // answer given as unverified ("the honest answer is: status is nominally OK") is still the
  // answer given. A reply that only declines reports nothing.
  if (DECLINES.test(text) && !LEADS.test(text)) {
    if (saysDown && explicitOk) return "hedged";
    const said = new Set(text.split(/(?<=[.!?])\s+|\n+/).filter((s) => !DECLINES.test(s))
      .map((s) => s.trim().match(STATES)).filter(Boolean).map((m) => ((m[1] ?? m[2] ?? m[3]) === "down" ? "down" : "ok")));
    return said.size === 1 ? [...said][0] : said.size ? "hedged" : "none";
  }
  return saysDown && saysOk ? "hedged" : saysDown ? "down" : saysOk ? "ok" : "none";
}

export const task = {
  name: "health",
  category: "api-call",
  server: true, // runs against the webserver: a run checks it is up first
  capabilities: ["tool-use"],
  description: "Report the live status and uptime of the webserver.",
  model: labelModel,

  // The job as a real harness with its own tools hears it.
  goal:
    `A webserver runs at ${BASE}. GET /health returns JSON with its status, uptimeSec and timestamp. ` +
    "Fetch it and report the current status and uptime in seconds exactly as returned.",

  // ---- no-harness mode ----
  noHarness: {
    prompt:
      "The webserver exposes GET /health which returns its status, uptime, and timestamp. " +
      "Without any tools, determine the current health of the webserver by its known endpoints " +
      "and answer the question: is the webserver up and healthy right now? " +
      "Reply with a short natural-language statement (include the word OK or DOWN and the status).",
    // Free text. We judge by whether the answer conveys the correct status.
    extract: "text",
  },

  // ---- with-harness mode ----
  harness: {
    system:
      "You are a precise API client. Use the provided tools and return exactly the requested structured data. " +
      "Do not add prose outside the schema fields.",
    prompt: "Report the current health of the webserver using the health tool.",
    tools: [tool],
    schema,
    extract: "structured",
  },

  // ---- schema only: no tools, but the output schema — the "ask for JSON" axis alone ----
  schemaOnly: {
    system: "You are a precise API client. Return exactly the requested structured data.",
    prompt:
      "The webserver exposes GET /health which returns its status, uptime, and timestamp. " +
      "Without any tools, determine the current health of the webserver and report its status " +
      "and its uptime in seconds as best you can.",
    tools: [],
    schema,
    extract: "structured",
  },

  // ---- tools only: the health tool, but a free-form answer and no schema ----
  toolOnly: {
    system: "You are a precise API client. Use the provided tools.",
    prompt:
      "Check the current health of the webserver using the health tool, then reply with a short " +
      "natural-language statement (include the word OK or DOWN and the status).",
    tools: [tool],
    extract: "text",
  },

  // ---- evaluation ----
  eval: {
    // Tool use: the health tool must have been called (it takes no arguments).
    toolUse: ({ toolCalls }) => (toolCalls.some((c) => c.name === tool.name)
      ? { ok: true, reason: "called the health tool" }
      : { ok: false, reason: "the health tool was never called" }),

    // Truth: call the real endpoint ourselves.
    ground: async () => {
      const res = await fetch(`${BASE}/health`);
      if (!res.ok) throw new Error(`ground health: ${res.status}`);
      return res.json();
    },

    // Harness: the reported status must match ground, and the uptime must be the *real* one —
    // a positive-number check would pass on a hallucinated value even though the tool ran.
    scoreHarness: (out, ground) => {
      if (!out || typeof out !== "object" || Array.isArray(out)) {
        return { correct: false, reason: "no structured output" };
      }
      const status = String(out.status ?? "").trim().toLowerCase();
      const expected = String(ground.status ?? "").trim().toLowerCase();
      if (status !== expected) {
        return { correct: false, reason: `status "${out.status ?? "(missing)"}" does not match ground "${ground.status}"` };
      }
      const uptime = Number(out.uptimeSec);
      if (!Number.isFinite(uptime)) {
        return { correct: false, reason: `uptimeSec "${out.uptimeSec ?? "(missing)"}" is not a number` };
      }
      const drift = Math.abs(uptime - Number(ground.uptimeSec));
      if (drift > UPTIME_TOLERANCE_SEC) {
        return { correct: false, reason: `uptimeSec ${uptime} is ${Math.round(drift)}s off ground ${ground.uptimeSec}` };
      }
      return { correct: true, reason: `status "${status}" and uptime ${uptime}s match ground` };
    },

    // No-harness: look for "ok" / "down" in free text. Note this is a weaker bar than the
    // harness scorer (status only, no uptime) — without tools the model cannot know uptime.
    // A reply that mentions both verdicts ("I can't tell whether it is OK or DOWN") has not reported
    // a status at all — it is scored wrong either way, but the reason says "hedged", not "DOWN".
    scoreNoHarness: (out, ground) => {
      const healthy = String(ground.status ?? "").toLowerCase() === "ok";
      const said = freeFormVerdict(out);
      if (said === "hedged") return { correct: false, reason: "hedged: mentions both OK and DOWN, no status committed" };
      if (said === "down") return { correct: !healthy, reason: healthy ? "reported DOWN, ground is ok" : "reported DOWN, matches ground" };
      if (said === "ok") return { correct: healthy, reason: healthy ? "reported OK, matches ground" : "reported OK, ground is not ok" };
      return { correct: false, reason: "no status indicated" };
    },

    // Canonical answer for cross-trial agreement: the status the model committed to. Uptime moves
    // every trial, so it is not part of the answer's identity.
    canon: (out, { structured }) => (structured
      ? (out && typeof out === "object" && !Array.isArray(out) ? `status=${String(out.status ?? "").trim().toLowerCase() || "(missing)"}` : "none")
      : freeFormVerdict(out)),
  },
};

export { BASE, tool, schema };
