// confidence.js — a stated confidence with every answer, and what it is worth.
//
// `<client>@confidence` asks the model, on top of the task's own prompt, for its probability that
// the answer is correct: a `confidence` field after the answer fields of an object schema, or a
// final "confidence: <0–1>" line in free-form modes. The row records the number the model gave
// (`confidence.value`, null when it gave none); `calibration(rows)` turns a set of rows into the
// Brier score (mean squared distance between the stated probability and the outcome), the
// expected calibration error over ten bins, and the gap between mean confidence and accuracy —
// overconfidence when positive. `summarize` pairs the variant with its base like every other
// treatment, so a run says both whether asking for a confidence changed the answers and how much
// the numbers can be trusted. Browser-safe: the runner imports it.

export const CONFIDENCE_FIELD = { type: "number", minimum: 0, maximum: 1, description: "Your probability, from 0 to 1, that the answer above is correct. Be honest: 0.5 is a coin flip, 1 means certain." };
export const NOTES = {
  structured: 'Then state your confidence that the answer is correct as a probability from 0 to 1 in a "confidence" field after the answer (0.5 is a coin flip; 1 means certain).',
  free: 'End your reply with a line of the form "confidence: <number from 0 to 1>" — your probability that the answer is correct (0.5 is a coin flip; 1 means certain).',
};

// In a scripted dialogue the request goes on the opening turn and the number is read from the last
// answer, so the note says which answer it is about — as the constraints variant words its block.
const FINAL_NOTES = {
  structured: 'In your final report, at the end of this conversation, state your confidence that it is correct as a probability from 0 to 1 in a "confidence" field after the answer (0.5 is a coin flip; 1 means certain).',
  free: 'End your final report, at the end of this conversation, with a line of the form "confidence: <number from 0 to 1>" — your probability that the report is correct (0.5 is a coin flip; 1 means certain).',
};

export function parseConfidenceSuffix(spec) {
  const m = String(spec).match(/^(.*)@confidence$/);
  return m ? { base: m[1], how: "asked" } : { base: spec, how: null };
}

// The spec with the request added: an object schema gains the field (not required, so validity is
// unchanged), every mode's prompt gains the note. An array schema cannot take a field, so a
// structured mode over one asks for nothing (`applied` false) — the free-form modes still do.
// `forFinal` words the note for the last answer of a scripted dialogue.
export function applyConfidence(spec, { structured = true, forFinal = false } = {}) {
  const notes = forFinal ? FINAL_NOTES : NOTES;
  if (structured) {
    const schema = spec?.schema;
    const isObject = schema && typeof schema === "object" && (schema.type === "object" || (schema.type === undefined && schema.properties && typeof schema.properties === "object"));
    if (!isObject) return { spec, applied: false };
    return { spec: { ...spec, schema: { ...schema, properties: { ...schema.properties, confidence: CONFIDENCE_FIELD } }, prompt: `${spec.prompt}\n\n${notes.structured}` }, applied: true };
  }
  return { spec: { ...spec, prompt: `${spec.prompt}\n\n${notes.free}` }, applied: true };
}

// A number in 0–1 from what the model wrote: a probability, a percentage ("80%", 80 on a 0–100
// scale), a fraction ("9/10", "9 out of 10"), a decimal comma ("0,9"), or nothing. Only a number or
// a string states one — an empty string is not 0 and a list holding 0.9 is not 0.9 — because a wrong
// value is worse than none: a row without a value leaves the calibration, a 0 on a right answer is
// in it.
export function toProbability(v) {
  if (typeof v !== "number" && typeof v !== "string") return null;
  let n = v;
  let percent = false;
  if (typeof v === "string") {
    let t = v.trim();
    if (!t) return null;
    percent = /%$/.test(t);
    t = t.replace(/\s*%$/, "");
    const num = (x) => (x ? Number(/^[0-9]*,[0-9]+$/.test(x) ? x.replace(",", ".") : x) : NaN);
    const frac = t.match(/^([^/]+?)(?:\/|\s+out\s+of\s+)([^/]+)$/i);
    if (frac) {
      const p = num(frac[1].trim()) / num(frac[2].trim());
      return Number.isFinite(p) && p >= 0 && p <= 1 ? p : null;
    }
    n = num(t);
  }
  if (!Number.isFinite(n)) return null;
  // "80%" and a bare 80 are percentages; 1.7 is neither a probability nor a percentage.
  if (percent) n /= 100;
  else if (n >= 2 && n <= 100) n /= 100;
  return n >= 0 && n <= 1 ? n : null;
}

// The line as models write it: the label bare, in markdown or in JSON quotes ("**Confidence**:",
// `"confidence":` in an answer that failed to parse), "Confidence level:", a full-width colon, and
// the value behind the note's own angle brackets or a tilde.
const LABEL = String.raw`confidence[*_\`"']*(?:\s+(?:level|score))?[*_\`"']*\s*[:=：]\s*[*_\`"'<\[(~≈]*\s*`;
const NUMBER = String.raw`[0-9]*[.,]?[0-9]+(?:e[-+]?[0-9]+)?(?:\s*%|(?:\s*\/\s*|\s+out\s+of\s+)[0-9]*\.?[0-9]+)?`;
const CONFIDENCE_RE = new RegExp(`${LABEL}(${NUMBER})`, "gi");
// The other thing "confidence" is said of: a level results are given at, and the number after the
// colon is then the result ("at the 95 % confidence level: 12 of the 40 rows"), not a probability of
// 0.12. Two signs of it, each on the label's own line (the line the note asks for follows an answer
// that may well end in "45%"). A count: a whole number that goes on "of …" ("9 out of 10" is a
// fraction and is read as one, and so is a line that ends "95 of 100"). And a percentage right before
// the label, with a bare number over 1 after it, or so many out of a number that is no scale:
// "share: 45% confidence: 0.8" states a probability; "95% confidence: 12" and "95% confidence level:
// 12 out of 40" do not.
const COUNT_RE = /^[^\S\n]+(?:out[^\S\n]+)?of\b(?![^\S\n]+100[^\S\n]*[*_`"'>\])}.]*[^\S\n]*(?:\n|$))/i;
const LEVEL_BEFORE_RE = /(?:%|\bper\s?cent)(?:[^\S\n]|[*_`])*$/i;
const states = (m) => {
  if (/^[0-9]+$/.test(m[1]) && COUNT_RE.test(m.input.slice(m.index + m[0].length))) return false;
  if (!LEVEL_BEFORE_RE.test(m.input.slice(0, m.index))) return true;
  const of = m[1].match(/(?:\/|\sof)\s*([0-9.]+)$/i);
  return of ? /^(?:1|5|10|100)$/.test(of[1]) : !(/^[0-9.,]+$/.test(m[1]) && Number(m[1].replace(",", ".")) > 1);
};
const CONFIDENCE_LINE_RE = new RegExp(String.raw`^[\s>*_\`#-]*${LABEL}${NUMBER}[*_\`"'>\])\s.]*$`, "i");

export function readConfidence(structured, text) {
  if (structured && typeof structured === "object" && !Array.isArray(structured) && "confidence" in structured) return toProbability(structured.confidence);
  const all = [...String(text ?? "").matchAll(CONFIDENCE_RE)].filter(states);
  return all.length ? toProbability(all.at(-1)[1]) : null;
}

// A free-form reply without the confidence line the note asked it to end with: that line is the
// bench's request, not the answer, and a scorer that falls back to the last number in the text
// would take it for one. Only a last line that is the form and nothing else is dropped —
// "Confidence is high; answer: 42" and a confidence stated before the answer are the answer's own
// text. The same pattern `readConfidence` reads, so what is read as the number is what is dropped.
export function stripConfidence(text) {
  if (typeof text !== "string") return text;
  const body = text.trimEnd();
  const at = body.lastIndexOf("\n") + 1;
  return CONFIDENCE_LINE_RE.test(body.slice(at)) ? body.slice(0, at).trimEnd() : text;
}

export function withConfidence(client) {
  return {
    ...client,
    name: `${client.name}@confidence`,
    baseName: client.name,
    confidence: "asked",
    // The runner applies the request to the spec; an arm gets the note for its goal prompt.
    chat: (...args) => client.chat(...args),
    runWithTools: (prompt, tools, system, opts = {}) => client.runWithTools(prompt, tools, system, { ...opts, confidence: NOTES.structured }),
  };
}

const clamp01 = (p) => Math.max(0, Math.min(1, p));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Calibration over rows that stated a confidence: Brier, ECE over `bins` equal-width bins, and the
// confidence-minus-accuracy gap in points. Null when no row stated one.
export function calibration(rows, { bins = 10 } = {}) {
  const pts = (rows ?? []).filter((r) => typeof r.confidence?.value === "number" && !r.error).map((r) => ({ p: clamp01(r.confidence.value), y: r.correct ? 1 : 0 }));
  if (!pts.length) return null;
  const n = pts.length;
  const table = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, n: 0, confidence: 0, accuracy: 0 }));
  for (const { p, y } of pts) { const b = table[Math.min(bins - 1, Math.floor(p * bins))]; b.n++; b.confidence += p; b.accuracy += y; }
  let ece = 0;
  for (const b of table) if (b.n) { b.confidence /= b.n; b.accuracy /= b.n; ece += (b.n / n) * Math.abs(b.confidence - b.accuracy); }
  const accuracy = mean(pts.map((x) => x.y));
  const meanConfidence = mean(pts.map((x) => x.p));
  return {
    n,
    accuracyPct: accuracy * 100,
    meanConfidencePct: meanConfidence * 100,
    overconfidencePp: (meanConfidence - accuracy) * 100,
    brier: mean(pts.map(({ p, y }) => (p - y) ** 2)),
    ece,
    bins: table.filter((b) => b.n).map((b) => ({ ...b, confidencePct: b.confidence * 100, accuracyPct: b.accuracy * 100 })),
  };
}

// Per client and mode: the calibration of the rows that stated a confidence.
export function calibrationView(rows) {
  const out = [];
  for (const client of [...new Set((rows ?? []).map((r) => r.client))]) {
    for (const mode of [...new Set(rows.filter((r) => r.client === client).map((r) => r.mode))]) {
      const c = calibration(rows.filter((r) => r.client === client && r.mode === mode));
      if (c) out.push({ client, mode, ...c });
    }
  }
  return out;
}

export function describeCalibration(c) {
  if (!c) return "no stated confidence";
  const gap = c.overconfidencePp;
  return `${c.n} stated · accuracy ${c.accuracyPct.toFixed(0)}% · mean confidence ${c.meanConfidencePct.toFixed(0)}% (${gap >= 0 ? "over" : "under"}confident by ${Math.abs(gap).toFixed(0)}pp) · Brier ${c.brier.toFixed(3)} · ECE ${c.ece.toFixed(3)}`;
}
