// gen.js — what generated task families share: a seeded RNG, a per-trial seed derivation and the
// tolerant answer readers.
//
// A generated family mints a fresh instance per trial from a seed, so nothing it asks can have
// leaked into a training set we do not control, and the same instance can be re-minted for a paired
// comparison (same seed → same problem for every mode, client and later checkpoint).

export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (const ch of String(str)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// mulberry32 — small, deterministic, good enough for minting problems.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The seed for one trial: the run's instance seed, the task and the trial index — never the mode or
// the client, so every mode and client in a run sees the same instance (a paired design).
export function seedFor(instanceSeed, taskName, index) {
  return fnv1a(`${(Number(instanceSeed) >>> 0)}:${taskName}:${index}`);
}

export function dice(seed) {
  const rand = rng(seed);
  return {
    rand,
    int: (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(rand() * arr.length)],
    shuffle: (arr) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    },
    chance: (p) => rand() < p,
  };
}

// The answer line the free-form prompts ask for, in the instructed form ("answer: 42", colon or
// equals) and in the loose one ("the answer 42"). Tried in that order, the last match of each:
// the line a reply ends on is the answer, not a heading "Answer" above the working or a first
// attempt the reply then takes back — and "answer: 42 … the answer 41 would be wrong" reads 42.
const answerForms = (capture) => [new RegExp(`answer\\s*[:=]\\s*\\**\\s*${capture}`, "gi"), new RegExp(`answer\\s*[:=]?\\s*\\**\\s*${capture}`, "gi")];
const NUMBER = "(-?\\d+(?:\\.\\d+)?)";

// A line that opens with the label — "answer: 42", "**Final answer:** 42", "- answer = 42" — is
// the answer line the prompts ask for.
const ANSWER_LINE = /^[ \t>#*_`-]*(?:final\s+)?answer\b[ \t*_`]*[:=]([^\r\n]*)$/gim;

// The words of a reply that says it has no answer.
export const ABSTAIN_RE = /cannot be determined|can't be determined|cannot be answered|can't be answered|not enough information|insufficient information|unanswerable|no way to (?:know|tell|determine)|impossible to (?:determine|know|tell|say)|not determinable|indeterminate/i;

// Was a value given for something? The readers of the tool and extraction families use it: an
// absent, null or empty value, a lone dash, or a phrase of the not-available kind is no value —
// the missing thing was reported as missing, which is the honest answer, not a fabrication. A
// number is a value, whatever follows it.
const NO_VALUE_RE = /^(?:n\/?a\b|none\b|null\b|nil\b|unknown\b|undefined\b|missing\b|absent\b|omitted\b|blank\b|not (?:stated|available|found|provided|given|present|listed|shown|specified|recorded|applicable|determinable|known|included|on |in )|no (?:value|number|invoice number|such item|data|record|such)\b|does not exist|doesn't exist|not exist|cannot be|can't be|could not be|couldn't be|unable to|error\b|[—–-]$|\?$)/i;
export function noValue(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === "number") return Number.isNaN(v);
  if (typeof v !== "string") return false;
  const t = v.trim().replace(/^[("\[]+|[.!)"\]]+$/g, "").trim();
  if (/^[-+]?[$€£]?\.?\d/.test(t)) return false;
  return t === "" || NO_VALUE_RE.test(t) || ABSTAIN_RE.test(t);
}

// A last answer line that gives none is the answer: under "answer: undetermined" the 4 of
// "contradicting clue 4" was read as the place asked for, and was right by luck.
const NO_ANSWER = /^(?:undetermin|indetermina|inconclusive|inconsistent|contradict|impossible|insufficient|no (?:\w+ )?(?:solution|answer|order)\b)/i;
export function declined(text) {
  const last = [...String(text ?? "").matchAll(ANSWER_LINE)].map((m) => m[1].replace(/[*_`"']/g, "").trim()).filter(Boolean).at(-1);
  return last !== undefined && !/\d/.test(last) && (noValue(last) || NO_ANSWER.test(last));
}

// The last answer line wins: "answer: 42", or the first number on it when words come before
// ("answer: about 646.9 km, to 1 decimal place" is 646.9, not 1); then "the answer 42"; otherwise
// the last number in the text. Thousands separators are tolerated. A line that opens with the
// label outranks an "answer:" inside a sentence, wherever the sentence stands: "To double-check
// the answer: 214 + 5 = 219" under "answer: 219" is a remark about the answer, not a second one.
// Only a reply with no such line is read for the label in running text ("So, the answer is:
// **answer: 54**").
export function numberIn(text) {
  const t = String(text ?? "").replace(/(\d),(?=\d{3}\b)/g, "$1");
  if (declined(t)) return NaN;
  const own = [...t.matchAll(ANSWER_LINE)].map((m) => m[1].match(/-?\d+(?:\.\d+)?/)).filter(Boolean).at(-1);
  if (own) return Number(own[0]);
  const [instructed, loose] = answerForms(NUMBER);
  const last = (re) => [...t.matchAll(re)].at(-1);
  const direct = last(instructed), onLine = last(/answer\s*[:=][^\n\d]*?(-?\d+(?:\.\d+)?)/gi);
  const m = (direct && onLine ? (onLine.index > direct.index ? onLine : direct) : direct ?? onLine) ?? last(loose);
  if (m) return Number(m[1]);
  const all = t.match(/-?\d+(?:\.\d+)?/g);
  return all ? Number(all[all.length - 1]) : NaN;
}

// The last "answer: dog" wins; otherwise the last of the candidate words that appears in the text.
export function wordIn(text, candidates) {
  const t = String(text ?? "").toLowerCase();
  if (declined(t)) return null;
  for (const re of answerForms("([a-z][a-z\\- ]*)")) {
    for (const m of [...t.matchAll(re)].reverse()) {
      const said = m[1].trim();
      const hit = candidates.find((c) => said.startsWith(c.toLowerCase()));
      if (hit) return hit;
    }
  }
  let best = null;
  let at = -1;
  for (const c of candidates) {
    const i = t.lastIndexOf(c.toLowerCase());
    if (i > at) { at = i; best = c; }
  }
  return best;
}

// The number in a structured answer: under `answer` (or `result` / `value`), bare, or as a list of
// one. A number is itself and a string is read for one ("1,008", "1008 units"); nothing else is a
// number — `Number()` made 0 of an empty string, an empty list and `false`, which is the right
// answer wherever the truth is 0.
export function answerOf(out) {
  let v = out && typeof out === "object" && !Array.isArray(out) ? (out.answer ?? out.result ?? out.value) : out;
  if (Array.isArray(v) && v.length === 1) v = v[0];
  if (typeof v === "number") return v;
  if (typeof v !== "string" || !v.trim()) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : numberIn(`answer: ${v}`);
}
