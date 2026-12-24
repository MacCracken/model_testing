// Tolerant JSON extraction.
//
// Harness mode scores the model's *final message* as JSON. Models — especially small local
// ones — routinely wrap that JSON in prose or a ```json fence. Being strict here would score
// formatting rather than capability, so we peel the common wrappers before giving up.

import { validateSchema } from "./schema.js";

export function parseJSONLoose(text) {
  if (text === null || text === undefined) return null;
  if (typeof text === "object") return text;

  const s = String(text).trim();
  if (!s) return null;

  // An answer that is a JSON object or array as a whole is the answer: a fence inside one of its
  // strings (the code family's fenced `code` value, a ```[1, 2]``` quoted in the working) is
  // content, and peeling it would return a fragment. A bare string or number is read on the path
  // below, as it always was.
  const whole = tryParse(s);
  if (whole !== null && typeof whole === "object") return whole;

  // Each candidate is tried as is, then as its first balanced {...} or [...] block.
  const candidates = candidatesIn(s);
  for (const c of candidates) {
    const direct = tryParse(c);
    if (direct !== undefined) return direct;
    const slice = firstJSONSlice(c);
    const parsed = slice === null ? undefined : tryParse(c.slice(slice.start, slice.end));
    if (parsed !== undefined) return parsed;
  }

  // Nothing yet: the first block of each may have been prose — a regex class (`[^a-z0-9]+`), a
  // footnote — with the answer after it. A second pass steps over such blocks. It is a pass of its
  // own so that it only ever finds an answer where there was none, and never changes one. A block
  // that starts like JSON and does not parse is an answer gone wrong: what follows it may be its own
  // pieces (a stray bracket closes it early), and a piece must not be scored as the whole.
  for (const c of candidates) {
    for (const value of blocksIn(c)) return value;
  }
  return null;
}

// The answer in a reply that was asked for one JSON value of a known shape. `first` is what
// parseJSONLoose read, which knows no shape, and it is the answer unless it is incomplete: not the
// kind of value asked for, or without a field the schema requires. A model that writes its working
// as one value and the whole answer as another has given the answer, so an incomplete first value
// gives way to the first other value of the reply that fits. The form decides, never whether the
// answer is right; and it is the first that fits, not the best of several, so a second complete
// answer changes nothing. Every place that reads a structured answer goes through here once the
// schema is known: the scorer, live and in a re-score, a scripted user, a constraint's check.
export function readAnswer(text, first, schema) {
  if (first === null || first === undefined || typeof text !== "string" || !schema || typeof schema !== "object") return first;
  if (first.answerable === false) return first; // an abstention, whatever fields it leaves out
  if (!incomplete(first, schema)) return first;
  for (const c of candidatesIn(text.trim())) {
    const direct = tryParse(c);
    for (const value of direct !== undefined ? [direct] : blocksIn(c)) {
      if (validateSchema(value, schema).valid && onlyNamed(value, schema)) return value;
    }
  }
  return first;
}

// Not the kind of value asked for, or without something it must hold. A field of the wrong type is
// no gap: the scorers read a `work` that is a string, and such an answer is the model's answer.
function incomplete(value, schema) {
  if (schema.type && !validateSchema(value, { type: schema.type }).valid) return true;
  if (Array.isArray(value)) return value.length < (schema.minItems ?? 0) || (!!schema.items && value.some((v) => incomplete(v, schema.items)));
  if (typeof value !== "object" || value === null) return false;
  return (schema.required ?? []).some((k) => value[k] === undefined || value[k] === null);
}

// The fields a treatment of the bench's own asks for beside the task's schema.
const TREATMENT_FIELDS = new Set(["work", "confidence", "answerable", "attestation", "ref"]);

// Does the value hold only fields the schema names? A record a tool returned, quoted on the way to
// an answer, often fits the schema with fields to spare: that is the tool's text, not an answer.
function onlyNamed(value, schema, top = true) {
  if (Array.isArray(value)) return !schema.items || value.every((v) => onlyNamed(v, schema.items, false));
  if (typeof value !== "object" || value === null || !schema.properties) return true;
  return Object.entries(value).every(([k, v]) => (schema.properties[k] ? onlyNamed(v, schema.properties[k], false) : top && TREATMENT_FIELDS.has(k)));
}

// Where a value is looked for, in order: fenced blocks first — the ```json ones before the rest,
// since a model may fence its working before its answer — then the whole text.
function candidatesIn(s) {
  const fences = [...s.matchAll(/```([A-Za-z]*)[ \t]*\r?\n?([\s\S]*?)```/g)].map((m) => ({ lang: m[1].toLowerCase(), body: m[2].trim() }));
  return [...fences.filter((f) => f.lang === "json").map((f) => f.body), ...fences.filter((f) => f.lang !== "json").map((f) => f.body), s].filter(Boolean);
}

// The values of the balanced blocks of a text, one after another: a block that is not JSON is stepped
// over. The list ends at a block that starts like JSON and does not parse (see above), and at one
// that is the value of a key: it stands in an object that a stray bracket closed too early, and is
// a piece of the answer, not a value of the reply.
function* blocksIn(c) {
  for (let from = 0, slice; (slice = firstJSONSlice(c, from)) !== null; from = slice.end) {
    if (isKeyed(c, slice.start)) return;
    const block = c.slice(slice.start, slice.end);
    const parsed = tryParse(block);
    if (parsed !== undefined) yield parsed;
    else if (/^(?:\{\s*"|\[\s*[{"])/.test(block)) return;
  }
}

// Is what starts at `at` the value of a key — `"items": [`, also with the stray bracket between the
// two — rather than a value of its own? After a whole value a closing bracket never follows a colon.
function isKeyed(s, at) {
  let i = at - 1;
  while (i >= 0 && /[\s\]}]/.test(s[i])) i--;
  if (s[i] !== ":") return false;
  do i--; while (i >= 0 && /\s/.test(s[i]));
  return s[i] === '"';
}

function tryParse(s) {
  try { return JSON.parse(s); } catch { return undefined; }
}

// Scan for the first balanced {...} or [...] block at or after `from` → { start, end } or null,
// respecting string state across the whole string. A naive scan that only hunts for the first "{"
// can land inside a quoted string (e.g.
// the model writes `sure — try {"a":1}` first, then the real answer later) and slice the wrong
// block. So we find the first candidate brace anywhere, but bracket-tracking must account for
// quotes from the start of the scan onward.
function firstJSONSlice(s, from = 0) {
  let start = -1, inStr = false, esc = false;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{" || ch === "[") { start = i; break; }
  }
  if (start === -1) return null;

  const open = s[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;

  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return null;
}
