import "../env.js";
import { Client } from "./client.js";
import { ThothClient } from "../harness/thoth.js";
import { ClaudeCodeClient } from "../harness/claude-code.js";
import { PiClient } from "../harness/pi.js";
import { CodexClient } from "../harness/codex.js";
import { ARM_TIMEOUT_MS } from "../harness/util.js";
import { envValue } from "../util.js";
import { listedAs } from "../probe.js";
import { withSkill, parseSkillSuffix } from "../skills.js";
import { withDelegation, parseAgentsSuffix } from "../agents.js";
import { withStress, parseStressSuffix } from "../stress.js";
import { withConstraints, parseConstraintsSuffix } from "../constraints.js";
import { withFormat, parseFormatSuffix } from "../format.js";
import { withEffort, parseEffortSuffix, effortParams } from "../effort.js";
import { withConfidence, parseConfidenceSuffix } from "../confidence.js";
import { withAbstain, parseAbstainSuffix } from "../abstain.js";
import { withPerturb, parsePerturbSuffix } from "../perturb.js";

// Provider registry: maps a stable provider name -> a list of models to try, plus the URL and
// auth scheme. Kept here so CLI flags and the web UI can select providers/tasks/models without
// touching the client code. Add entries freely; the bench just iterates them.
//
// URLs are *full* chat-completions endpoints (the client POSTs here directly).

const PROVIDERS = {
  openai: {
    baseUrl: "https://api.openai.com/v1/chat/completions",
    auth: (key) => `Bearer ${key}`,
    // Cheapest first. gpt-4o-mini stays for continuity with the saved runs until OpenAI retires
    // it (2027-01-14). The current flagship takes function tools only on the Responses route,
    // which this client does not speak, so it is not offered here (see MODEL_NOTES).
    models: ["gpt-6-luna", "gpt-5.4-mini", "gpt-6-sol", "gpt-4o-mini"],
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com/v1/chat/completions",
    // Anthropic supports the OpenAI-compatible route at the URL above; auth is Bearer on the
    // key. This lets the same client drive Anthropic models.
    auth: (key) => `Bearer ${key}`,
    // The model list is Anthropic's own route, which wants its own headers — and hands out twenty
    // models a page, newest first, unless asked for more: an older id still served (the alias
    // below) is off the first page.
    listHeaders: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    listQuery: "limit=1000",
    // Cheapest first; claude-haiku-4-5 stays for continuity with the saved runs.
    models: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-4-5"],
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1/chat/completions",
    auth: (key) => `Bearer ${key}`,
    models: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1/chat/completions",
    auth: (key) => `Bearer ${key}`,
    models: ["deepseek-flash", "deepseek-v4-pro"],
  },
  // Gemini through its OpenAI-compatible route (GEMINI_API_KEY). The model list is a fallback: with
  // a key, the live list is probed from the route's /models like a local daemon's.
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    auth: (key) => `Bearer ${key}`,
    models: ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-helium", "gemini-4-carbon"],
    probeModels: true,
    // Google's listing spells every id `models/<id>`; the bench names the model by its id.
    listPrefix: "models/",
  },
  mistral: {
    baseUrl: "https://api.mistral.ai/v1/chat/completions",
    auth: (key) => `Bearer ${key}`,
    // Pinned versions, so a row names the weights it measured; the -latest aliases move.
    models: ["mistral-small-2603", "mistral-large-4-0"],
    probeModels: true,
  },
  xai: {
    baseUrl: "https://api.x.ai/v1/chat/completions",
    auth: (key) => `Bearer ${key}`,
    models: ["grok-4.3", "grok-4.7"],
    probeModels: true,
  },
  // A real agent harness as the harness arm (see harness/thoth.js). Needs no key; THOTH_CMD says
  // how to invoke it (e.g. `ssh -n arch cd ~/Repos/thoth && thoth`). Structured modes only.
  thoth: {
    baseUrl: envValue("THOTH_CMD", "thoth"),
    auth: () => "",
    needsKey: false,
    harness: "thoth",
    models: ["default"],
  },
  // Claude Code as the harness arm (see harness/claude-code.js): `claude -p --bare`, Bash only,
  // permissions bypassed. Uses ANTHROPIC_API_KEY; CLAUDE_CODE_CMD overrides the binary.
  "claude-code": {
    baseUrl: envValue("CLAUDE_CODE_CMD", "claude"),
    auth: () => "",
    keyEnv: "ANTHROPIC_API_KEY",
    harness: "claude-code",
    models: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-4-5"],
  },
  // Pi as the harness arm (see harness/pi.js): model ids are `provider/model`; the key for that
  // provider (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …) is passed to Pi with --api-key.
  pi: {
    baseUrl: envValue("PI_CMD", "pi"),
    auth: () => "",
    needsKey: false,
    harness: "pi",
    models: ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5", "openai/gpt-4o-mini"],
  },
  // The same arms with the bench's tools shared over MCP (see harness/toolbridge.js): no shell for
  // Claude Code, the shell beside the shared tools for Codex; every bench tool call runs in the
  // bench and is scored by the task's tool-use verdict. Labelled apart from bring-your-own.
  "claude-code-mcp": {
    baseUrl: envValue("CLAUDE_CODE_CMD", "claude"),
    auth: () => "",
    keyEnv: "ANTHROPIC_API_KEY",
    harness: "claude-code",
    sharedTools: true,
    models: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-4-5"],
  },
  "codex-mcp": {
    baseUrl: envValue("CODEX_CMD", "codex"),
    auth: () => "",
    needsKey: false,
    harness: "codex",
    sharedTools: true,
    models: ["gpt-5.4-mini"],
  },
  // Codex CLI as the harness arm (see harness/codex.js). Authenticates through `codex login`.
  codex: {
    baseUrl: envValue("CODEX_CMD", "codex"),
    auth: () => "",
    needsKey: false,
    harness: "codex",
    models: ["gpt-6-astra", "gpt-5.4-mini"],
  },
  local: {
    // Read like a named endpoint's address: the daemon's root, `…/v1` or the full route.
    baseUrl: endpointUrl(envValue("OLLAMA_BASE_URL", "http://localhost:11434/v1/chat/completions")) ?? envValue("OLLAMA_BASE_URL"),
    // Ollama ignores auth entirely, so there is no key to configure.
    auth: () => "Bearer local",
    needsKey: false,
    // Fallback list; the live set is probed from Ollama's /v1/models where it's reachable.
    models: ["ornith-1.5:9b", "gemma4:12b-mlx", "gemma4:31b-mlx", "qwen3.8:27b-mlx", "muse-glimmer:30b-mlx"],
    local: true,
  },
};

// A server's address as the chat-completions route the client posts to. `http://host:8000`,
// `…/v1` and the full route all name the same server, and a bare `host:port` is http — given
// without the route, the client used to post to the address itself and the model list was asked of
// the same URL. Null when it is not an http(s) address at all.
export function endpointUrl(address) {
  let url = String(address ?? "").trim().replace(/\/+$/, "");
  if (!url) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  try { if (!/^https?:$/.test(new URL(url).protocol)) return null; } catch { return null; }
  return /\/chat\/completions$/.test(url) ? url : `${url.replace(/\/v1$/, "")}/v1/chat/completions`;
}

// Named local endpoints — a vLLM, llama.cpp or MLX server serving a checkpoint through the
// OpenAI-compatible route: LOCAL_ENDPOINTS="vllm=http://127.0.0.1:8000/v1;mlx=http://127.0.0.1:8080/v1".
// Each becomes a provider like `local`: no key, models probed live from its /v1/models.
const endpointPart = (part) => {
  const m = String(part).trim().match(/^([a-z][a-z0-9_-]*)\s*=\s*(\S+)$/i);
  const url = m ? endpointUrl(m[2]) : null;
  return url ? [m[1].toLowerCase(), url] : null;
};

export function parseLocalEndpoints(spec) {
  return Object.fromEntries(String(spec ?? "").split(/[;,]/).map(endpointPart).filter(Boolean));
}

// The parts of a LOCAL_ENDPOINTS value that name no endpoint (no `name=`, or not an http address):
// they are left out, so whoever reports on the endpoints can say which.
export function unreadLocalEndpoints(spec) {
  return String(spec ?? "").split(/[;,]/).map((p) => p.trim()).filter((p) => p && !endpointPart(p));
}

// A named endpoint may carry a key: `<NAME>_API_KEY` in .env (the name upper-cased, dashes to
// underscores) is sent as a bearer token when set — a server on the network runs with `--api-key`
// — and the fixed "Bearer local" goes out when it is not, so a keyless local server still works.
export const endpointKeyEnv = (name) => `${String(name).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;

export function registerLocalEndpoints(map) {
  const added = [];
  for (const [name, url] of Object.entries(map)) {
    if (PROVIDERS[name] && !PROVIDERS[name].endpoint) continue; // never shadow a built-in provider
    PROVIDERS[name] = { baseUrl: url, auth: (key) => (key && key !== "local" ? `Bearer ${key}` : "Bearer local"), keyEnv: endpointKeyEnv(name), needsKey: false, local: true, endpoint: true, models: [] };
    added.push(name);
  }
  return added;
}

// Where a run's models are served from: for every local provider among the clients (the Ollama
// daemon and each named endpoint), the server's address without the route, and its host — so a
// row's latency and the thermal record can be read against the right machine.
export function endpointsFor(clientNames) {
  const out = {};
  for (const name of clientNames ?? []) {
    const provider = String(name).split(":")[0];
    const cfg = PROVIDERS[provider];
    if (!cfg || !cfg.local || out[provider]) continue;
    const url = String(cfg.baseUrl).replace(/\/chat\/completions$/, "");
    let host = null;
    try { host = new URL(url).hostname; } catch { host = null; }
    out[provider] = { url, host, remote: host !== null && !/^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/i.test(host) };
  }
  return Object.keys(out).length ? out : null;
}
registerLocalEndpoints(parseLocalEndpoints(envValue("LOCAL_ENDPOINTS", "")));

// Model -> human label for reports. Optional; override by editing this map.
const MODEL_LABELS = {
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-5.4-mini": "GPT-5.4 mini",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-4o-mini": "GPT-4o mini (retires 2027-01-14)",
  "gpt-4.1-mini": "GPT-4.1 mini (retires 2027-01-14)",
  "gpt-4o": "GPT-4o (retires 2027-01-14)",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-haiku-4-5": "Claude Haiku 4.5",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-opus-5": "Claude Opus 5",
  "openai/gpt-oss-20b": "GPT-OSS 20B",
  "openai/gpt-oss-120b": "GPT-OSS 120B",
  "qwen/qwen3.8-27b": "Qwen 3.8 27B",
  "deepseek-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-helium": "Gemini Helium",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "mistral-small-2603": "Mistral Small 4",
  "mistral-large-4-0": "Mistral Large 4",
  "mistral-small-latest": "Mistral Small (latest)",
  "mistral-large-latest": "Mistral Large (latest)",
  "grok-4.3": "Grok 4.3",
  "grok-4.7": "Grok 4.7",
  "ornith-1.5:9b": "Ornith 1.5 9B",
  "gemma4:12b-mlx": "Gemma 4 12B",
  "gemma4:31b-mlx": "Gemma 4 31B",
  "qwen3.8:27b-mlx": "Qwen 3.8 27B",
  "muse-glimmer:30b-mlx": "Muse Glimmer 30B",
  default: "Thoth (its own routed model)",
};

// Model ids a provider no longer serves, read from each provider's deprecations page on
// 2026-12-23. A retired id is refused by name, not just left off a list: several providers keep
// the old id answering and route it to another model (Google answers `gemini-2.5-pro` with
// `gemini-3.8-flash`, xAI the Grok 4 slugs with `grok-4.3`), so a row saved under it would measure
// a model it does not name. Saved runs keep the ids they ran under; this is about new trials.
// Keyed `provider:model`; an arm's ids are its own harness's business and are not listed.
const RETIRED = {
  "openai:gpt-5-mini": "retired by OpenAI on 2026-12-11 — its named replacement is gpt-6.1-terra; gpt-5.4-mini is the nearest id this route runs with tools",
  "openai:gpt-5": "retired by OpenAI on 2026-12-11 — its named replacement is gpt-6.2-sol",
  "openai:gpt-5-nano": "retired by OpenAI on 2026-12-11 — use gpt-6-luna",
  "gemini:gemini-2.5-flash": "shut down by Google on 2026-12-01; the id now answers as gemini-3.5-flash-lite — name that model",
  "gemini:gemini-2.5-pro": "shut down by Google on 2026-12-01; the id now answers as gemini-3.8-flash — name that model",
  "gemini:gemini-4-argon": "retired by Google on 2026-12-15; the id now answers as gemini-4-carbon — name that model",
  "gemini:gemini-3.5-flash": "retired by Google; the id now answers as gemini-3.6-flash — name the model you mean",
  "gemini:gemini-3.7-flash": "retired by Google; the id now answers as gemini-3.8-flash — name that model",
  "groq:gemma2-9b-it": "shut down by Groq on 2025-10-08 — use openai/gpt-oss-20b",
  "groq:llama-3.3-70b-versatile": "shut down by Groq on 2026-08-16 for all but enterprise contracts — use openai/gpt-oss-120b",
  "deepseek:deepseek-chat": "discontinued by DeepSeek on 2026-07-24 — use deepseek-flash",
  "deepseek:deepseek-reasoner": "discontinued by DeepSeek on 2026-07-24 — use deepseek-v4-pro",
  "xai:grok-4": "retired by xAI on 2026-05-15; its slugs now answer as grok-4.3 — name grok-4.3 or grok-4.7",
  "xai:grok-4-fast": "retired by xAI on 2026-05-15; its slugs now answer as grok-4.3 — name that model",
};

// The other slugs a retired model was served under, each → its entry above. xAI's two notes say
// "its slugs" went the same way; these are the names it served Grok 4 and Grok 4 Fast under,
// one by one — a rule over the prefix (`grok-4-…`) would refuse a live model of that shape too.
const RETIRED_SLUGS = {
  "xai:grok-4-0709": "xai:grok-4",
  "xai:grok-4-latest": "xai:grok-4",
  "xai:grok-4-fast-reasoning": "xai:grok-4-fast",
  "xai:grok-4-fast-non-reasoning": "xai:grok-4-fast",
};

/**
 * Why a client's model can no longer be run under its id, or null. A variant is its base client,
 * and the id is read as the probe reads a listing (`listedAs`): with or without a `models/`
 * prefix — `gemini:models/gemini-2.5-pro` passed the listing check and was no retired id here.
 */
export function retiredNote(clientName) {
  const base = String(clientName ?? "").split("@")[0].trim().replace(/^([^:]+:)models\//, "$1");
  return RETIRED[RETIRED_SLUGS[base] ?? base] ?? null;
}

// When a hosted route takes a model's function tools, for the models where that is not "always": what
// the preflight holds a run against before it starts (`toolsRefused`), since on a no every trial of a
// tool mode comes back as an HTTP 400. Keyed by model id.
//   "effort none"  only with the reasoning effort sent as "none" (the model reasons when nothing is said)
//   "no effort"    with "none" or nothing sent: refused only once a run asks for an effort (the saved runs
//                  hold a thousand tool trials of gpt-5.4-mini with nothing sent, and three under
//                  --effort low, each an HTTP 400: 20260910T015431-371d, 20260910T015517-3d4e)
//   "never"        only on another route, which the bench does not speak
const MODEL_TOOLS = {
  "gpt-6-luna": "effort none",
  "gpt-6-sol": "effort none",
  "gpt-5.4-mini": "no effort",
  "gpt-6.1-terra": "never",
  "gpt-6-astra": "never",
};
// The rule in words, for the notes below: a model's note and what the preflight holds it to are one thing.
const TOOLS_NOTE = {
  "effort none": "function tools on this route need reasoning off: run the tool modes with --effort none",
  never: "takes function tools only on OpenAI's Responses route, which the bench does not speak: free-form and schema-only modes only",
};
const toolsNote = (model) => TOOLS_NOTE[MODEL_TOOLS[model]];

// What a model needs on the one route this client speaks (the provider's OpenAI-compatible Chat
// Completions), read from the providers' docs on 2026-12-23: shown by `cli list`, in the UI, and
// printed when a run names the model. Keyed by model id.
const MODEL_NOTES = {
  "gpt-6-luna": toolsNote("gpt-6-luna"),
  "gpt-6-sol": toolsNote("gpt-6-sol"),
  "gpt-6.1-terra": toolsNote("gpt-6.1-terra"),
  "gpt-6-astra": toolsNote("gpt-6-astra"),
  "gpt-4o-mini": "OpenAI retires this id on 2027-01-14",
  "gpt-4.1-mini": "OpenAI retires this id on 2027-01-14",
  "claude-haiku-5-5": "this route refuses a temperature below 1: leave --temperature unset; prompts over 100k tokens bill at five times the listed price",
  "claude-sonnet-5-6": "this route refuses a temperature below 1: leave --temperature unset",
  "claude-opus-5-6": "this route refuses a temperature below 1: leave --temperature unset",
  "claude-fable-5-2": "this route refuses a temperature below 1: leave --temperature unset",
  "gemini-3.5-flash-lite": "reasoning cannot be switched off on this route (--effort none is refused)",
  "gemini-3.8-flash": "reasoning cannot be switched off on this route (--effort none is refused); its list price doubles on 2027-01-01",
  "gemini-helium": "reasoning cannot be switched off on this route; --effort minimal is its lowest",
  "gemini-4-carbon": "reasoning cannot be switched off on this route (--effort none is refused)",
  "deepseek-flash": "priced by time of day: the price table carries the peak rate",
  "deepseek-v4-pro": "priced by time of day: the price table carries the peak rate",
};

/** What a model needs on this route, or null. */
export const modelNote = (model) => MODEL_NOTES[String(model ?? "")] ?? null;

/**
 * Whether a client's route will refuse the function tools it is sent, as it is set up to send them: null
 * when it takes them, else { rule, effort } — the rule of MODEL_TOOLS it breaks and the effort it would
 * send (null: none). Read from the parameters the client really sends, whichever way they were given
 * (--effort, --model-param reasoning_effort=…, @effort:<level>). An arm reaches its model through its
 * own harness and a local server is not the provider's route, so neither is held to a rule here.
 */
export function toolsRefused(client) {
  const cfg = PROVIDERS[client?.provider];
  const rule = cfg && !cfg.harness && !cfg.local && !client.structuredOnly ? MODEL_TOOLS[client.model] : undefined;
  if (!rule) return null;
  const effort = { ...client.modelParams, ...client.effortParams }.reasoning_effort ?? null;
  return (rule === "effort none" && effort === "none") || (rule === "no effort" && (effort === null || effort === "none")) ? null : { rule, effort };
}

export function labelModel(model) {
  return MODEL_LABELS[model] ?? model;
}

// The environment variable a provider's key is read from.
export const keyEnvFor = (provider) => PROVIDERS[provider]?.keyEnv ?? `${String(provider).toUpperCase()}_API_KEY`;

export function apiKeyFor(provider) {
  return envValue(keyEnvFor(provider));
}

// A provider is usable when it needs no key (local) or has one configured.
export function hasCredentials(provider) {
  const cfg = PROVIDERS[provider];
  return !!cfg && (cfg.needsKey === false || !!apiKeyFor(provider));
}

// ---- time limits ---------------------------------------------------------------------------------
//
// A model client's limit is on one request: two minutes for a hosted route, five for a local one —
// a thinking model served locally can spend minutes on a free-form answer (four lineup6 trials of
// ornith hit the old two-minute default). An arm's is on the whole trial — every request and tool
// call the agent makes — so it has a variable of its own: a hosted route's two minutes would sit
// right on the longest arm trials.
export const REQUEST_TIMEOUT_MS = { hosted: 120_000, local: 300_000 };
const isArm = (provider) => !!PROVIDERS[provider]?.harness;
// A provider this shell does not know is a named endpoint of the shell that ran it: a local server.
export const defaultLimitMs = (provider) => (isArm(provider) ? ARM_TIMEOUT_MS : PROVIDERS[provider] && !PROVIDERS[provider].local ? REQUEST_TIMEOUT_MS.hosted : REQUEST_TIMEOUT_MS.local);

// The limit a client runs under: this run's own (--timeout), else the environment's when it sets one
// (BENCH_TIMEOUT_MS, ARM_TIMEOUT_MS), else the one the run being replayed recorded, else the default.
const positive = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const limitMs = (provider, { timeoutMs = null, recordedMs = null } = {}) =>
  positive(timeoutMs) ?? positive(envValue(isArm(provider) ? "ARM_TIMEOUT_MS" : "BENCH_TIMEOUT_MS")) ?? positive(recordedMs) ?? defaultLimitMs(provider);

// The limit a saved run's `config.limits` holds for a client. A variant is its base client, whichever
// of them the run named: a replay of a run of `local:m@abstain` alone knows what local:m ran under.
function recordedLimit(limits, provider, model) {
  const at = Object.entries(limits ?? {}).find(([name]) => {
    let item = null;
    try { item = parseClientSpec(name); } catch { return false; }
    return item.provider === provider && item.model === model;
  });
  return at?.[1] ?? null;
}

/** What each client really runs under, for the run's record (`config.limits`): its name → ms. */
export const limitsOf = (clients) => Object.fromEntries((clients ?? []).filter((c) => positive(c?.timeoutMs)).map((c) => [c.name, c.timeoutMs]));

const spanOf = (ms) => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`);
/** One client's recorded limit in words, "900 s a request (default 300 s)"; empty for the default, or where none was recorded. */
export function describeLimit(name, ms) {
  const provider = String(name).split(":")[0], usual = defaultLimitMs(provider);
  return !positive(ms) || ms === usual ? "" : `${spanOf(ms)} a ${isArm(provider) ? "trial" : "request"} (default ${spanOf(usual)})`;
}
/** The recorded limits that are not the default, one phrase per limit: "900 s a request (default 300 s) for local:m". */
export function describeLimits(limits) {
  const by = new Map();
  for (const [name, ms] of Object.entries(limits ?? {})) {
    const what = describeLimit(name, ms);
    if (what) by.set(what, [...(by.get(what) ?? []), name]);
  }
  return [...by].map(([what, names]) => `${what} for ${names.join(", ")}`);
}

// Build a Client for a single { provider, model } pair, or null if the credentials are missing.
// `modelParams` (e.g. { temperature, seed }) are sent as-is with every request — the determinism
// knobs, recorded in the run so results stay comparable. `timeoutMs` is this run's own time limit and
// `recordedMs` the replayed run's (see limitMs above).
export function buildClient({ provider, model, modelParams = {}, timeoutMs: ownMs = null, recordedMs = null }) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error(`unknown provider: ${provider}`);
  if (!hasCredentials(provider)) return null;
  const timeoutMs = limitMs(provider, { timeoutMs: ownMs, recordedMs });
  if (cfg.harness === "thoth") return new ThothClient({ name: `${provider}:${model}`, model, command: cfg.baseUrl, timeoutMs });
  if (cfg.harness === "claude-code") return new ClaudeCodeClient({ name: `${provider}:${model}`, model, command: cfg.baseUrl, apiKey: apiKeyFor(provider), sharedTools: !!cfg.sharedTools, timeoutMs });
  if (cfg.harness === "pi") {
    const upstream = model.includes("/") ? model.slice(0, model.indexOf("/")) : null;
    return new PiClient({ name: `${provider}:${model}`, model, command: cfg.baseUrl, apiKey: upstream ? envValue(`${upstream.toUpperCase()}_API_KEY`) || null : null, timeoutMs });
  }
  if (cfg.harness === "codex") return new CodexClient({ name: `${provider}:${model}`, model, command: cfg.baseUrl, sharedTools: !!cfg.sharedTools, timeoutMs });
  const key = apiKeyFor(provider) || "local";
  // A run-level effort knob (--effort) is translated per provider here; the knob itself stays in
  // the run's recorded model params, the translated parameters are what is sent.
  const { effort, ...plain } = modelParams ?? {};
  const sent = effort ? { ...plain, ...effortParams(provider, effort) } : plain;
  return new Client({
    name: `${provider}:${model}`,
    provider,
    model,
    apiKey: key,
    url: cfg.baseUrl,
    headers: { Authorization: cfg.auth(key) },
    modelParams: sent,
    timeoutMs, // the client picks its transport by it: past five minutes, patientFetch (client.js)
  });
}

const ONE_VARIANT = (spec) => `"${spec}": one variant per client — @skill:<how>, @agents:<how>, @stress:<profile>, @constraints:<level>, @format:<how>, @effort:<level>, @confidence, @abstain or @perturb:<kind>, not several`;

// Parse a "provider:model" string into { provider, model }. A bare provider name stays a
// string and is expanded to that provider's default models by resolveClients.
export function parseClientSpec(spec) {
  if (typeof spec !== "string") return spec;
  // A trailing "@skill[:how]" asks for the client wrapped with the task's playbook; "@agents[:how]"
  // for the client with a delegate tool. One variant per client — a treatment is one thing.
  const sk = parseSkillSuffix(spec);
  const ag = parseAgentsSuffix(sk.base);
  const st = parseStressSuffix(ag.base);
  const co = parseConstraintsSuffix(st.base);
  const fo = parseFormatSuffix(co.base);
  const ef = parseEffortSuffix(fo.base);
  const cf = parseConfidenceSuffix(ef.base);
  const ab = parseAbstainSuffix(cf.base);
  const pe = parsePerturbSuffix(ab.base);
  const base = pe.base;
  if (/@(skill|agents|stress|constraints|format|effort|confidence|abstain|perturb)(:|$)/.test(base)) throw new Error(ONE_VARIANT(spec));
  const variant = { ...(sk.how ? { skill: sk.how } : {}), ...(ag.how ? { agents: ag.how } : {}), ...(st.how ? { stress: st.how } : {}), ...(co.how ? { constraints: co.how } : {}), ...(fo.how ? { format: fo.how } : {}), ...(ef.how ? { effort: ef.how } : {}), ...(cf.how ? { confidence: cf.how } : {}), ...(ab.how ? { abstain: ab.how } : {}), ...(pe.how ? { perturb: pe.how } : {}) };
  // The suffixes are peeled in a fixed order, so two written the other way round both come off and
  // the check above sees a clean base: without this one, only the first would be applied.
  if (Object.keys(variant).length > 1) throw new Error(ONE_VARIANT(spec));
  const idx = base.indexOf(":");
  if (idx === -1) return Object.keys(variant).length ? { provider: base, ...variant } : base;
  return { provider: base.slice(0, idx), model: base.slice(idx + 1), ...variant };
}

// Normalize a clients spec into an array of { provider, model } objects / bare provider names.
// Accepts an array of specs, a single "provider:model" string, or a comma-separated string.
export function normalizeClientSpecs(spec) {
  if (!spec) return [];
  const items = Array.isArray(spec) ? spec : String(spec).split(",").map((s) => s.trim());
  return items.filter(Boolean).map(parseClientSpec);
}

// Resolve the full list of clients to run. With no spec, every configured provider/model that
// has credentials. Bare provider names expand to that provider's default models (an entry point
// asks a local server what it holds first: `expandServed`). `timeoutMs` is one limit for every client
// (--timeout), `limits` a replayed run's `config.limits`; a variant takes its base client's.
export function resolveClients(spec, { modelParams = {}, timeoutMs = null, limits = null } = {}) {
  const clients = [];
  const seen = new Set();
  const push = (provider, model, variant = {}) => {
    const key = `${provider}:${model}${variant.skill ? `@skill:${variant.skill}` : ""}${variant.agents ? `@agents:${variant.agents}` : ""}${variant.stress ? `@stress:${variant.stress}` : ""}${variant.constraints ? `@constraints:${variant.constraints}` : ""}${variant.format ? `@format:${variant.format}` : ""}${variant.effort ? `@effort:${variant.effort}` : ""}${variant.confidence ? "@confidence" : ""}${variant.abstain ? "@abstain" : ""}${variant.perturb ? `@perturb:${variant.perturb}` : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    // A retired id is not run: where the provider still answers it, another model does the answering.
    if (retiredNote(`${provider}:${model}`)) return;
    const c = buildClient({ provider, model, modelParams, timeoutMs, recordedMs: recordedLimit(limits, provider, model) });
    if (!c) return;
    clients.push(variant.skill ? withSkill(c, variant.skill) : variant.agents ? withDelegation(c, variant.agents) : variant.stress ? withStress(c, variant.stress) : variant.constraints ? withConstraints(c, variant.constraints) : variant.format ? withFormat(c, variant.format) : variant.effort ? withEffort(c, variant.effort) : variant.confidence ? withConfidence(c) : variant.abstain ? withAbstain(c, variant.abstain) : variant.perturb ? withPerturb(c, variant.perturb) : c);
  };

  if (!spec || (Array.isArray(spec) && !spec.length)) {
    for (const [provider, cfg] of Object.entries(PROVIDERS)) {
      for (const model of cfg.models) push(provider, model);
    }
    return clients;
  }

  for (const item of normalizeClientSpecs(spec)) {
    const provider = typeof item === "string" ? item : item.provider;
    const model = typeof item === "string" ? undefined : item.model;
    const variant = typeof item === "string" ? {} : { skill: item.skill ?? null, agents: item.agents ?? null, stress: item.stress ?? null, constraints: item.constraints ?? null, format: item.format ?? null, effort: item.effort ?? null, confidence: item.confidence ?? null, abstain: item.abstain ?? null, perturb: item.perturb ?? null };
    if (!PROVIDERS[provider]) continue;
    if (model === undefined) {
      for (const m of PROVIDERS[provider].models) push(provider, m, variant);
    } else {
      push(provider, model, variant);
    }
  }
  return clients;
}

// What a client list asks for that resolveClients would leave out, each with the reason:
// [{ spec, why }]. resolveClients skips an unknown provider and one without its key in silence —
// right for "every configured provider", wrong for a client someone named: a typo in one of two
// turned an A/B into a single-model run, and a gate passed without the checkpoint it was for. An
// entry point asks this beside resolveClients and refuses, or warns, by name.
export function unresolvedClients(spec) {
  const items = Array.isArray(spec) ? spec : String(spec ?? "").split(",").map((s) => s.trim());
  const out = [];
  for (const raw of items.filter(Boolean)) {
    const item = parseClientSpec(raw);
    const provider = typeof item === "string" ? item : item.provider;
    const model = typeof item === "string" ? undefined : item.model;
    const said = typeof raw === "string" ? raw : `${provider}${model === undefined ? "" : `:${model}`}`;
    const cfg = PROVIDERS[provider];
    if (!cfg) {
      const lower = String(provider).toLowerCase();
      const unread = unreadLocalEndpoints(envValue("LOCAL_ENDPOINTS", ""));
      out.push({ spec: said, why: PROVIDERS[lower] ? `unknown provider "${provider}" — provider names are lower-case: ${lower}` : `unknown provider "${provider}" — not a built-in provider or a LOCAL_ENDPOINTS name (${Object.keys(PROVIDERS).join(", ")})${unread.length ? `; LOCAL_ENDPOINTS has ${unread.length === 1 ? "a part" : "parts"} that could not be read: ${unread.map((p) => JSON.stringify(p)).join(", ")}` : ""}` });
    } else if (model !== undefined && retiredNote(`${provider}:${model}`)) {
      out.push({ spec: said, why: `${model} was ${retiredNote(`${provider}:${model}`)}` });
    } else if (!hasCredentials(provider)) {
      out.push({ spec: said, why: `${keyEnvFor(provider)} is not set` });
    } else if (model === undefined && !cfg.models.length) {
      out.push({ spec: said, why: `${provider} has no default models — name one as ${provider}:<model>` });
    }
  }
  return out;
}

// One line per client that did not resolve, for an error or a run's warnings.
export const describeUnresolved = (list) => (list ?? []).map((u) => `${u.spec}: ${u.why}`);

// Why one client spec resolves to nothing, or null when unresolvedClients has nothing to say — for
// an entry point that takes a single client (the judge, `cli probe`, the gauge's target) and would
// otherwise print its own guess: a retired judge was refused as "unknown provider, missing key, or
// a harness arm", none of which it was.
export const whyUnresolved = (spec) => unresolvedClients(spec).map((u) => u.why).join("; ") || null;

// Ask an Ollama-compatible server what it actually has loaded, so the UI offers real models
// instead of a list that drifts out of date. Returns null when unreachable.
const LIST_PAGES = 20;
export async function probeLocalModels({ timeoutMs = 1500, provider = "local" } = {}) {
  const cfg = PROVIDERS[provider];
  if (!cfg) return null;
  const url = cfg.baseUrl.replace(/\/chat\/completions$/, "/models");
  // The prefix comes off only where the route is known to add it. A local server's ids are its
  // own: one started from `models/ckpt-1200` lists that name and answers to no other, and the bench
  // offered `ckpt-1200`, which it refuses.
  const named = (id) => (cfg.listPrefix && id.startsWith(cfg.listPrefix) ? id.slice(cfg.listPrefix.length) : id);
  try {
    // A hosted route wants the key; a local daemon ignores the header, and a keyed endpoint needs it.
    const key = apiKeyFor(provider) || null;
    const headers = key ? (cfg.listHeaders ? cfg.listHeaders(key) : { Authorization: cfg.auth(key) }) : null;
    // One deadline for the listing, however many pages it comes in.
    const signal = AbortSignal.timeout(timeoutMs);
    const ids = new Set();
    // A route that pages its listing says so (`has_more`, and `last_id` to ask on from): read to
    // the end, or an id on a later page reads as "not listed". A page that fails is no listing;
    // one that brings nothing new ends it (a route that took no notice of the cursor).
    for (let page = 0, after = null; page < LIST_PAGES; page++) {
      const query = [cfg.listQuery, after ? `after_id=${encodeURIComponent(after)}` : null].filter(Boolean).join("&");
      const res = await fetch(query ? `${url}?${query}` : url, { signal, ...(headers ? { headers } : {}) });
      if (!res.ok) return null;
      const data = await res.json();
      const had = ids.size;
      for (const m of data?.data ?? []) if (m?.id) ids.add(named(String(m.id)));
      if (!data?.has_more || !data.last_id || ids.size === had) break;
      after = data.last_id;
    }
    return ids.size ? [...ids] : null;
  } catch {
    return null;
  }
}

// A server's list as it is offered: the registry's own picks first (the ones it has a label, a price
// and a note for), then whatever else it serves.
const servedModels = (cfg, ids) => [...cfg.models.filter((m) => ids.includes(m)), ...ids.filter((m) => !cfg.models.includes(m))];

/**
 * "Every configured model", as a client list of bare names: the providers that have a key or need none,
 * the harness arms left out (each is an agent with its own tools and its own bill, to be named). What
 * a bare name stands for is one rule wherever it comes from — `expandServed`: a local server's own list,
 * a hosted provider's defaults.
 */
export const configuredProviders = () => Object.entries(PROVIDERS).filter(([name, cfg]) => !cfg.harness && hasCredentials(name)).map(([name]) => name);

/**
 * A client list with every bare local provider — `local`, or a LOCAL_ENDPOINTS name — written out as
 * the models its server lists right now, the ones the UI offers: the registry's list for `local` is
 * what an Ollama held on the day it was written, and a named endpoint has none. A treatment stays on
 * each (`local@abstain`). A server that cannot be read expands to nothing and is in `unread`, as
 * unresolvedClients words it: ids that may not be there are not run in its place. A hosted
 * provider's bare name stays, and is its curated defaults: its route lists everything it sells, and
 * a name of one word should not run — and bill — all of it.
 * → { spec: the list, expanded: [{ spec, models }], unread: [{ spec, why }] }
 */
export async function expandServed(spec, { list = (provider) => probeLocalModels({ provider, timeoutMs: 4000 }) } = {}) {
  const items = (Array.isArray(spec) ? spec : String(spec ?? "").split(",")).map((s) => (typeof s === "string" ? s.trim() : s)).filter(Boolean);
  const out = [], expanded = [], unread = [];
  const asked = new Map(); // one question a server, however many treatments of it are named
  for (const item of items) {
    const read = parseClientSpec(item);
    const provider = typeof read === "string" ? read : read.model === undefined ? read.provider : null;
    const cfg = provider ? PROVIDERS[provider] : null;
    if (!cfg?.local) { out.push(item); continue; }
    // A name with its treatment, or the same as an object ({ provider, … } with no model).
    const said = typeof item === "string" ? item : provider;
    if (!asked.has(provider)) asked.set(provider, await list(provider));
    const ids = asked.get(provider);
    if (!ids?.length) {
      unread.push({ spec: said, why: `its model list could not be read from ${cfg.baseUrl.replace(/\/chat\/completions$/, "/models")} (no answer, a refusal, or no model there) — start the server, or name a model: ${provider}:<model>` });
      continue;
    }
    const models = servedModels(cfg, ids);
    expanded.push({ spec: said, models });
    out.push(...models.map((m) => (typeof item === "string" ? `${provider}:${m}${item.slice(provider.length)}` : { ...item, model: m })));
  }
  return { spec: out, expanded, unread };
}

// Provider metadata for the web UI: which providers are usable, and what models to offer.
// `live` is null for hosted providers, true/false for the local daemon.
// A hosted route lists everything it serves — embeddings, speech, images, realtime — and ids it
// has retired but still answers. What the bench offers from a probed list is the chat models, by
// the names it can run them under. A search model is one named for search: "research" is another
// word, and only the agent sold as deep research is left out by it.
const NOT_CHAT = /(embed|tts|audio|speech|whisper|transcrib|realtime|live|image|vision-preview|moderation|(?<!re)search|banana|lyria|genie|imagen|veo|robotics|computer-use|deep-research|antigravity|aqa|decision|omni|translate|guard)/i;
export const offeredModels = (provider, ids) => ids.filter((id) => !NOT_CHAT.test(id) && !retiredNote(`${provider}:${id}`));

// Whether a route's listing holds a model — the probe's own rule (`listedAs`: the id, the
// spellings a listing uses for it, a dated snapshot of an alias), so `cli list` and the UI cannot
// call a model listed that the preflight then refuses, or the other way round.
export const listsModel = (ids, model) => listedAs(ids, model) !== null;

// A hosted route's listing changes with a release, not by the minute, and the page asks for the
// providers every twenty seconds: one request per provider and key in ten minutes is plenty. A
// local daemon is asked every time (its models come and go, and the answer is a millisecond away).
export const HOSTED_LIST_TTL_MS = 10 * 60_000;
// A listing that could not be read is not the route's answer, and is not kept as one: the last
// listing that was read stands, and the route is asked again after a short wait that doubles while
// it keeps failing, up to the window above. One timeout (a laptop waking up) left a probed provider
// — Gemini, Mistral, xAI — greyed out in the UI for ten minutes; asking on every poll instead
// would hold the page four seconds each time a route is down.
export const HOSTED_RETRY_MS = 30_000;
const hostedLists = new Map(); // provider → { key, at, ids, failed, retryAt }: `ids` the last listing read, at `at`
async function hostedListing(provider, { now = Date.now() } = {}) {
  const key = apiKeyFor(provider) || "";
  const had = hostedLists.get(provider);
  const hit = had && had.key === key ? had : null; // another key is another account's listing
  if (hit && now < (hit.failed ? hit.retryAt : hit.at + HOSTED_LIST_TTL_MS)) return hit.ids;
  const ids = await probeLocalModels({ provider, timeoutMs: 4000 });
  if (ids) hostedLists.set(provider, { key, at: now, ids, failed: 0, retryAt: 0 });
  else {
    const failed = (hit?.failed ?? 0) + 1;
    hostedLists.set(provider, { key, at: hit?.at ?? now, ids: hit?.ids ?? null, failed, retryAt: now + Math.min(HOSTED_LIST_TTL_MS, HOSTED_RETRY_MS * 2 ** (failed - 1)) });
  }
  return ids ?? hit?.ids ?? null;
}
/** Forget the cached hosted listings (tests; a key that was just changed). */
export const forgetHostedListings = () => hostedLists.clear();

export async function describeProviders({ probe = true, now = Date.now() } = {}) {
  // Every local provider (Ollama and any named endpoint) is probed; a hosted one is probed when it
  // opts in (`probeModels`) and has a key, so its list is the route's rather than a fallback.
  const live = {};
  // A keyed hosted provider whose list is curated here (OpenAI, Anthropic, Groq, DeepSeek) is asked
  // too — not to replace the list, but to say which of its defaults the route no longer lists, so
  // a stale id shows in `cli list` the day it goes instead of in a run's error rows.
  const asked = {};
  if (probe) {
    await Promise.all(Object.entries(PROVIDERS).filter(([name, c]) => !c.harness && (c.local || (c.needsKey !== false && hasCredentials(name)))).map(async ([name, c]) => {
      const ids = c.local ? await probeLocalModels({ provider: name, timeoutMs: 1500 }) : await hostedListing(name, { now });
      asked[name] = ids;
      if (c.local || c.probeModels) live[name] = ids && !c.local ? offeredModels(name, ids) : ids;
    }));
  }
  return Object.entries(PROVIDERS).map(([name, cfg]) => ({
    name,
    baseUrl: cfg.baseUrl,
    kind: cfg.harness ? "harness" : "model",
    harness: cfg.harness ?? null,
    sharedTools: !!cfg.sharedTools,
    needsKey: cfg.needsKey !== false,
    hasKey: hasCredentials(name),
    keyEnv: cfg.keyEnv ?? (cfg.endpoint ? endpointKeyEnv(name) : null),
    keyed: !!apiKeyFor(name), // a key is actually set (an endpoint works without one)
    local: !!cfg.local,
    endpoint: !!cfg.endpoint,
    live: cfg.local || cfg.probeModels ? (live[name] ?? null) !== null : null,
    // A probed list is the route's, in the order it is offered everywhere.
    models: (live[name]?.length ? servedModels(cfg, live[name]) : cfg.models).map((model) => ({
      id: model,
      label: labelModel(model),
      client: `${name}:${model}`,
      // What the model needs on this route, when the docs say something a run would trip on.
      // The notes are about this client's route; an arm reaches its model through its own harness.
      note: cfg.harness ? null : modelNote(model),
      // On a keyed hosted route: whether its own listing still holds this id (null: not asked).
      listed: cfg.harness || cfg.local || !asked[name] ? null : listsModel(asked[name], model),
    })),
  }));
}

export { PROVIDERS, MODEL_LABELS, MODEL_NOTES, MODEL_TOOLS, RETIRED, RETIRED_SLUGS };
