// usage.js — token usage, summed: across the rounds of a tool loop, the turns of a dialogue, a
// parent and its sub-agents.
//
// There were three copies of this sum (the client's loop, the runner's dialogue, the delegate
// wrapper), and each kept only the three totals. The details a provider reports beside them —
// `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens` — were
// dropped on every row that went through a loop, so a harness row was priced with no cached input
// while the free-form row beside it kept its discount, and reasoning tokens were recorded in one
// mode only. One sum, details included, field by field. A detail object stays absent when neither
// side reported it, so "not reported" never reads as zero. Node-free: served as /lib/usage.js.

const sumFields = (a, b) => {
  if (!a && !b) return undefined;
  const out = {};
  for (const src of [a, b]) {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = (out[k] ?? 0) + v;
    }
  }
  return out;
};

/** The sum of two usage records (either may be null). Totals always; details where either side has them. */
export function addUsage(a, b) {
  if (!b) return a ?? null;
  if (!a) return { ...b };
  const out = {
    prompt_tokens: (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0),
    completion_tokens: (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0),
    total_tokens: (a.total_tokens ?? 0) + (b.total_tokens ?? 0),
  };
  for (const key of ["prompt_tokens_details", "completion_tokens_details"]) {
    const d = sumFields(a[key], b[key]);
    if (d) out[key] = d;
  }
  return out;
}
