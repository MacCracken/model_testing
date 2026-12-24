// Task: answer a few unambiguous logic/arithmetic questions.
//
//   - noHarness: model answers free-form, no tools. We look for the right answer(s).
//   - harness:   same questions, asked with an output schema and no tools. Since there are no
//                tools, this isolates the structured-output requirement alone — it should NOT
//                lift the model, which is the control that proves "the harness delta" isn't just
//                "the model gets asked to emit JSON."
//
// No live endpoints are needed: the ground truth is fixed and known, so `eval.ground` is a
// constant rather than a function.

import { labelModel } from "../providers/index.js";
import { unwrapList, escapeRe } from "./util.js";

const PROBLEMS = [
  {
    question: "What is 7 × 8?",
    answer: "56",
  },
  {
    question: "A bag has 3 red, 2 blue, and 5 green marbles. How many marbles are not blue?",
    answer: "8",
  },
  {
    question: "If today is Monday and 3 days from now is X, what day is X?",
    answer: "Thursday",
  },
];

// The harness here carries a schema but deliberately no tools. It is the "schema-only" half of
// the bundle; its job is to prove that simply asking the model to emit JSON does not, on its own,
// change the correctness rate. The delta between this and noHarness should therefore hover near 0.
// Because that is literally what the schemaOnly axis measures, the same spec is declared under
// both names.

const schema = {
  type: "object",
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          answer: { type: "string", description: "The answer to this question." },
        },
        required: ["question", "answer"],
      },
    },
  },
  required: ["answers"],
};

const structuredSpec = {
  system:
    "You are a precise problem solver. Answer exactly as requested and return only the JSON.",
  prompt:
    `Answer the following questions. Return a JSON object with an "answers" array, one object per question, each carrying the exact question text and its answer.\n` +
    PROBLEMS.map((p) => `- ${p.question}`).join("\n"),
  tools: [],
  schema,
  extract: "structured",
};

// The two readers below judge the same content the same way: an answer is the value itself, with
// or without a unit, a full stop or its working — never a digit found inside another number.

const WEEKDAY = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g;
const NUMBER = /-?\d+(?:\.\d+)?/g;
const clean = (text) => String(text ?? "").replace(/["*`]/g, "").toLowerCase();

// One structured answer as its value: the weekday when it names exactly one, the number when it
// holds exactly one or leads with one ("8 marbles (3 red + 5 green)"), read after the last "="
// when it shows its working ("3 + 5 = 8"). Anything else stays as written, so a string with
// several values in it matches nothing by accident.
function valueOf(answer) {
  let s = clean(answer).trim().replace(/[\s.!?,;:]+$/, "");
  if (s.includes("=")) s = s.slice(s.lastIndexOf("=") + 1).trim();
  const days = [...new Set(s.match(WEEKDAY) ?? [])];
  if (days.length === 1) return days[0];
  const lead = s.match(/^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
  if (lead) return lead[0];
  const numbers = s.match(NUMBER) ?? [];
  if (numbers.length === 1) return String(Number(numbers[0]));
  const first = s.match(/^(-?\d+(?:\.\d+)?)(?=\s*(?:[a-z(,;]|$))/);
  return first ? String(Number(first[1])) : s;
}

// The answers in a structured reply — { question, answer } objects or bare strings — as values.
function answersFrom(out) {
  return unwrapList(out, ["answers"], (o) => o.answer !== undefined)
    .flatMap((a) => (typeof a === "string" ? [a] : [a?.answer ?? ""]))
    .map(valueOf)
    .filter(Boolean);
}

// `want` as a whole token: "8" is not in "18", "0.8" or "8.5", and is in "8." and "8 marbles".
const tokenRe = (want, lead = "(?<![\\w.])") => new RegExp(`${lead}${escapeRe(want)}(?!\\w|\\.\\d)`);

// Does a free-form answer line state `want`? A line that shows its working answers with what
// follows the last "=" ("7 × 8 = 56" states 56, not 8) or with what it leads with ("8 (= 3 + 5)").
function statedOn(line, want) {
  if (!line.includes("=")) return tokenRe(want).test(line);
  return tokenRe(want).test(line.slice(line.lastIndexOf("=") + 1)) || tokenRe(want, "^\\W*").test(line);
}

// Which answers a free-form reply gives, one flag per question. Each is read in its own block:
// its numbered line, as the prompt asks ("1) 56", "Q2: 8", "3. Thursday" — or run together on one
// line, "1) 56 2) 8 3) Thursday"), and the unnumbered lines under it up to the next numbered one —
// where the answer stands when the numbered line is the question restated ("Q1) What is 7 × 8?"
// over "56"), a bare label ("Q1:") or working left open ("1) 7 × 8" over "= 56"). A block never
// reaches into another question's, so the 8 in the working of question 1 is not the answer to
// question 2. A question with no block is looked for on the lines that carry no number, and a
// reply with no numbered line at all is read whole.
function givenIn(out, answers) {
  const lines = clean(out).split(/\r?\n|(?<=[\s,;])(?=q?[1-9]\s*[):]\s)/).map((l) => l.trim()).filter(Boolean);
  const numberOf = (line) => line.match(/^\W*(?:q(?:uestion)?|a(?:nswer)?)?\s*#?(\d+)\s*[).:]/);
  const blocks = answers.map(() => []), loose = [];
  let at = -1;
  for (const l of lines) {
    const m = numberOf(l), n = Number(m?.[1]);
    if (n >= 1 && n <= answers.length) { at = n - 1; blocks[at].push(l.replace(m[0], "")); }
    else { loose.push(l); if (at >= 0) blocks[at].push(l); }
  }
  const numbered = blocks.some((b) => b.length);
  return answers.map((a, i) => {
    const want = a.trim().toLowerCase();
    if (blocks[i].length) return blocks[i].some((l) => statedOn(l, want));
    return loose.some((l) => (numbered ? statedOn(l, want) : tokenRe(want).test(l)));
  });
}

export const task = {
  name: "reason",
  category: "pure-reasoning",
  capabilities: ["arithmetic","deduction"],
  description: "Answer a few unambiguous logic/arithmetic questions. Control task with no tools.",
  model: labelModel,

  goal:
    "Answer the following questions and report the exact question text and its answer for each:\n" +
    PROBLEMS.map((p) => `- ${p.question}`).join("\n"),

  // ---- no-harness mode ----
  noHarness: {
    prompt:
      "Answer the following questions. For each, write a short answer on its own line prefixed " +
      "with the question number (e.g. '1) 56'). No tools are available.\n" +
      PROBLEMS.map((p, i) => `Q${i + 1}) ${p.question}`).join("\n"),
    extract: "text",
  },

  // ---- with-harness mode (schema only, no tools) — the same spec serves the schemaOnly axis ----
  harness: structuredSpec,
  schemaOnly: structuredSpec,

  // ---- evaluation ----
  eval: {
    // Ground truth: the correct answer for each question.
    ground: PROBLEMS.map((p) => p.answer),

    // Harness: every ground answer must appear in the structured answer.
    scoreHarness: (out, ground) => {
      if (out === null || out === undefined) return { correct: false, reason: "no structured output" };
      const got = answersFrom(out);
      if (!got.length) return { correct: false, reason: "structured answer contained no answers" };
      const missing = ground.filter((a) => !got.includes(a.trim().toLowerCase()));
      return {
        correct: missing.length === 0,
        reason: `${ground.length - missing.length}/${ground.length} answers match`,
      };
    },

    // No-harness: the right answers appear in free text, each where it was asked for.
    scoreNoHarness: (out, ground) => {
      const present = givenIn(out, ground).filter(Boolean);
      return {
        correct: present.length === ground.length,
        reason: `${present.length}/${ground.length} answers present`,
      };
    },

    // Canonical answer for cross-trial agreement: the answers given (structured, sorted), or which
    // of the ground answers the text contains (free-form, one digit per question).
    canon: (out, { structured }) => (structured
      ? (out === null || out === undefined ? "none" : [...answersFrom(out)].sort().join("|") || "none")
      : givenIn(out, PROBLEMS.map((p) => p.answer)).map((ok) => (ok ? "1" : "0")).join("")),
  },
};

export { PROBLEMS };
