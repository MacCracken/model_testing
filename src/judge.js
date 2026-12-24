// judge.js — LLM-as-judge for open-ended tasks.
//
// A judge is an async function ({ rubric, answer, ground, task }) => { score, reason }, built from a
// synthetic Client. It is asked for strict JSON and its verdict is recorded on the row. Automated
// ground truth still comes first: the judge is handed the facts the task computed, so it grades
// the answer against them rather than against its own beliefs.
//
// A verdict is taken only when it is one: a number from 0 to 1 (or that number as a string). A
// reply without a score, with a null or a boolean for it, or with a grade on another scale (a 7
// out of 10) throws instead — the trial becomes an error row to run again, where coercing it would
// pass or fail the model on a number the judge never gave. Every failure names the judge, and a
// call that did not get through says `judge <name>: …`, so nobody reads it as the model under
// test's endpoint failing.

import { parseJSONLoose } from "./json.js";

const SYSTEM =
  "You are a strict grader. Score the answer against the rubric and the ground truth. " +
  "Reply with JSON only, no prose: {\"score\": <number from 0 to 1>, \"reason\": \"<one sentence>\"}.";

// Float noise at the ends of the scale (1.0000001) is still the end of the scale.
const SCALE_SLACK = 0.01;

// The reply's score as a number, or NaN when it gave none: only a number or a numeric string
// counts (Number(null) is 0 and Number(true) is 1, which would grade an ungraded answer).
function scoreOf(parsed) {
  const raw = parsed?.score;
  if (typeof raw === "number") return raw;
  return typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
}

export function makeJudge(client) {
  const judge = async ({ rubric, answer, ground, task }) => {
    const user = [
      task ? `Task: ${task}` : "",
      `Rubric:\n${rubric}`,
      `Ground truth (facts the answer must agree with):\n${typeof ground === "string" ? ground : JSON.stringify(ground)}`,
      `Answer to grade:\n${typeof answer === "string" ? answer : JSON.stringify(answer)}`,
    ].filter(Boolean).join("\n\n");
    let resp;
    try {
      resp = await client.chat([{ role: "system", content: SYSTEM }, { role: "user", content: user }]);
    } catch (err) {
      throw new Error(`judge ${client.name}: ${err?.message ?? String(err)}`, { cause: err });
    }
    // A thinking judge's reasoning comes first and may hold JSON of its own; the verdict follows it.
    const reply = String(resp?.text ?? "").replace(/^\s*<think>[\s\S]*?<\/think>/i, "");
    const parsed = parseJSONLoose(reply);
    const score = scoreOf(parsed);
    if (!Number.isFinite(score)) throw new Error(`judge ${client.name} returned no score: ${String(resp?.text ?? "").slice(0, 120)}`);
    if (score < -SCALE_SLACK || score > 1 + SCALE_SLACK) throw new Error(`judge ${client.name} returned a score outside 0–1: ${score}`);
    return { score: Math.max(0, Math.min(1, score)), reason: String(parsed?.reason ?? ""), usage: resp?.usage ?? null, judge: client.name };
  };
  Object.defineProperty(judge, "name", { value: client.name });
  return judge;
}
