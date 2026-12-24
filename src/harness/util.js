// harness/util.js — what every real-harness arm shares.
//
// A real harness brings its own tools, so the bench's function tools never run. Tasks whose truth
// is read from tool results (`lookup`, `chain`, and `hello`'s per-name greetings) still need to
// know what the webserver actually served during the trial. When the harness's transcript carries
// its tool outputs (Claude Code's Bash results do; Thoth's events do not), the webserver's JSON
// replies can be recovered from that text and re-expressed as the bench tools' own result shape,
// so the tasks' ground() functions work unchanged.

import { schemaHint } from "../schema.js";

// The prompt a real harness gets: the task's goal plus the same schema instruction the synthetic
// harness receives (the schema is part of the treatment, so both arms see it worded the same).
// The playbook as the model sees it, wherever it is delivered.
export function skillBlock(skill) {
  return `# Skill: ${skill.name}\nA playbook for this job. Follow it.\n\n${skill.text}`;
}

// An arm with a native channel for the playbook (a system-prompt flag, an AGENTS.md) takes it when
// the variant asks for "native"; otherwise the playbook rides in the goal prompt.
export function nativeSkill(skill) {
  return skill?.how === "native" && skill.text ? skill : null;
}

// The playbook an arm carries in its goal prompt: none when it went in through the arm's native
// channel, and none when the variant is on demand and the arm holds the bench's tools — there the
// playbook is the `load_skill` tool, and a second copy in the prompt would make the row's
// "loaded: 0" mean nothing.
export function goalSkill(skill, { native = null, sharedTools = false } = {}) {
  if (native || (sharedTools && skill?.how === "ondemand")) return null;
  return skill ?? null;
}

// `treated.schema` is the schema the synthetic harness was asked for on this trial (a format or
// abstain variant changes it), preferred over the spec's own; `treated.abstain` is the abstain
// variant's note, which rides along like the confidence request.
export function goalPrompt(task, mode, fallback, ctx = null, skill = null, constraints = null, confidence = null, treated = {}) {
  let goal = typeof task?.goal === "function" ? task.goal(ctx ?? {}) : (task?.goal ?? fallback);
  // A confidence variant's request rides along the same way.
  if (typeof confidence === "string" && confidence) goal = `${goal}\n\n${confidence}`;
  if (typeof treated?.abstain === "string" && treated.abstain) goal = `${goal}\n\n${treated.abstain}`;
  // A constraints variant adds verifiable formatting requirements, the same ones the synthetic
  // harness puts on its prompt.
  if (Array.isArray(constraints) && constraints.length) goal = `${goal}\n\nFormatting requirements — every one of them must be met:\n${constraints.map((c, i) => `${i + 1}. ${c}`).join("\n")}`;
  // A skilled variant of an arm gets the playbook in the prompt — whatever `goalSkill` left of it:
  // an arm that brings its own tools has no tool to load it from, so "on demand" means preload
  // there, and "native" arrives here only when the arm has no channel of its own.
  if (skill?.text) goal = `${goal}\n\n${skillBlock(skill)}`;
  const schema = treated?.schema ?? task?.[mode]?.schema;
  if (!schema) return goal;
  return `${goal}\n\nReturn your final answer as a JSON value that is an instance of this JSON Schema (a value that validates against it — not the schema itself):\n${schemaHint(schema)}\nReply with that JSON value only — no prose, no markdown fences.`;
}

// Every `{ "message": "Hello, <name>!", "id": "…" }` object found in a blob of tool output.
export function greetingsIn(text) {
  const found = [];
  const re = /\{[^{}]*"message"\s*:\s*"[^"]*"[^{}]*\}/g;
  for (const m of String(text ?? "").match(re) ?? []) {
    let obj;
    try { obj = JSON.parse(m); } catch { continue; }
    const message = String(obj.message ?? "");
    const id = String(obj.id ?? "");
    const name = (message.match(/^Hello, (.+)!$/) ?? [])[1] ?? "";
    if (message && id) found.push({ name, message, id });
  }
  return found;
}

// What the webserver itself says it served in a time window (GET /api/recent), for harnesses whose
// tool output does not carry the raw reply — a model piping curl through jq, a harness whose events
// omit tool results. Empty when the endpoint is missing (an older webserver) or unreachable.
export async function recentGreetings(base, since, until) {
  try {
    const url = new URL("/api/recent", base);
    if (since) url.searchParams.set("since", since);
    if (until) url.searchParams.set("until", until);
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data?.responses ?? []).map((r) => ({ name: String(r.name ?? ""), message: String(r.message ?? ""), id: String(r.id ?? "") })).filter((g) => g.id);
  } catch {
    return [];
  }
}

// Re-express what the harness fetched as results of the task's own tools, one entry per declared
// tool, carrying both key spellings the bench tools use (`greetings` for hello/chain, `results`
// for lookup) so each task's ground() finds what it expects. Greetings recovered from the tool
// output and those the server logged are merged (by id, output first, server order kept).
export function synthesizeToolResults(task, mode, texts, served = []) {
  const seen = new Set();
  const greetings = [];
  for (const g of [...texts.flatMap(greetingsIn), ...served]) {
    if (!g.id || seen.has(g.id)) continue;
    seen.add(g.id);
    greetings.push(g);
  }
  if (!greetings.length) return [];
  // A task's tools may be a function of the trial context (restock under stress); only the names matter here.
  const declared = typeof task?.[mode]?.tools === "function" ? task[mode].tools({}) : task?.[mode]?.tools ?? [];
  const names = declared.map((t) => t.name).filter((n) => n === "hello" || n === "lookup");
  return names.map((name, i) => ({
    id: `synth_${i + 1}`,
    name,
    ok: true,
    synthesized: true,
    content: JSON.stringify({ greetings, results: greetings.map(({ name: n, id }) => ({ name: n, id })) }),
  }));
}

// Split a command prefix into argv the way a shell would read its words, without running one: a
// quote opens and closes anywhere in a word and is dropped (`-c key="a b"` is `-c`, `key=a b`), a
// backslash outside single quotes takes the next character literally (`my\ tools/thoth`), and a
// quoted empty string is an argument. Nothing else is special — `&&`, `~` and `$VAR` stay as
// written, because Thoth's ssh prefix leaves them for the remote shell. The result is spread
// before the arm's own arguments.
export function splitCommand(cmd) {
  const s = String(cmd ?? "");
  // On Windows a backslash is the path separator, never an escape.
  const escapes = process.platform !== "win32";
  const out = [];
  let word = "";
  let open = false; // a word has begun (a quoted empty string begins one)
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      // Inside double quotes a backslash only escapes what would otherwise end or expand them.
      else if (escapes && quote === '"' && ch === "\\" && /["\\$`]/.test(s[i + 1] ?? "")) word += s[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; open = true; }
    else if (escapes && ch === "\\" && i + 1 < s.length) { word += s[++i]; open = true; }
    else if (/\s/.test(ch)) { if (open) out.push(word); word = ""; open = false; }
    else { word += ch; open = true; }
  }
  if (open) out.push(word);
  return out;
}

// Does a command prefix run its last arguments through a remote shell? Read from the command
// word only — past a leading `env` and its NAME=value assignments — by basename, so
// `/usr/bin/ssh …` and `env X=1 ssh …` count and a local command with a later `ssh` argument
// does not. A wrapper the pattern cannot know (sshpass, a script) is declared by the operator.
export function isRemoteCommand(argv) {
  let i = 0;
  if (/(^|\/)env$/.test(argv?.[0] ?? "")) i = 1;
  while (i > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? "")) i++;
  return /(^|\/)(ssh|autossh)$/.test(argv?.[i] ?? "");
}

// One argument, quoted so a POSIX shell reads it back byte for byte.
export function shellQuote(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

// An arm's time limit is per trial (the whole agent run), so it has its own default rather than
// the per-request one a synthetic client takes.
export const ARM_TIMEOUT_MS = 300_000;
export function armTimeout(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n)) : ARM_TIMEOUT_MS;
}

// Why a child ended badly, in one phrase: its exit code (or the signal that killed it) and the
// last line it wrote to stderr.
export function exitNote({ code, killedBy = null, stderr = "" } = {}) {
  const last = String(stderr ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
  return `${code === null && killedBy ? `killed by ${killedBy}` : `exited ${code}`}${last ? `: ${last}` : ""}`;
}

// Run a child process to completion with a timeout and abort support; resolves with its output
// and exit code (null with `killedBy` when a signal ended it), rejects on timeout, cancellation or
// a spawn failure.
export function runChild(argv, { signal, timeoutMs, env, label = argv[0] } = {}) {
  return new Promise((resolve, reject) => {
    import("node:child_process").then(({ spawn }) => {
      const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env });
      const t0 = performance.now();
      let stdout = "", stderr = "", partial = "";
      // Each complete stdout line with the moment it arrived (ms since spawn) — the arms' event
      // streams are line-delimited, so this is what makes event-level timings possible.
      const lines = [];
      const takeLines = (chunk) => {
        partial += chunk;
        let nl;
        while ((nl = partial.indexOf("\n")) !== -1) {
          lines.push({ t: Math.round(performance.now() - t0), line: partial.slice(0, nl) });
          partial = partial.slice(nl + 1);
        }
      };
      const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`${label} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      const onAbort = () => { child.kill("SIGTERM"); reject(new Error("cancelled")); };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (d) => { const s = String(d); stdout += s; takeLines(s); });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("close", (code, killedBy) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (partial) lines.push({ t: Math.round(performance.now() - t0), line: partial });
        resolve({ stdout, stderr, code, killedBy: killedBy ?? null, lines });
      });
    });
  });
}

// Event-level timings for an arm from its timestamped output lines: the arrival time of the first
// line `isFirstOutput` accepts (the model's first visible action) and of the last line `isAnswer`
// accepts (the final answer). Null when no line qualifies. These are coarser than the synthetic
// client's token-level timings — an arm's event marks a completed message, not its first token.
export function eventTimings(lines, isFirstOutput, isAnswer) {
  let ttftMs = null;
  let ttfaMs = null;
  for (const { t, line } of lines ?? []) {
    const s = line.trim();
    if (!s) continue;
    if (ttftMs === null && isFirstOutput(s)) ttftMs = t;
    if (isAnswer(s)) ttfaMs = t;
  }
  return { ttftMs, ttfaMs };
}
