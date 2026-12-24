import { test } from "node:test";
import assert from "node:assert/strict";
import { addUsage } from "../src/usage.js";

test("addUsage sums the totals and the detail fields, and leaves a detail off when nobody reported it", () => {
  const round = { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010, prompt_tokens_details: { cached_tokens: 1536 }, completion_tokens_details: { reasoning_tokens: 4 } };
  assert.deepEqual(addUsage(round, round), {
    prompt_tokens: 4000, completion_tokens: 20, total_tokens: 4020,
    prompt_tokens_details: { cached_tokens: 3072 }, completion_tokens_details: { reasoning_tokens: 8 },
  });
  const plain = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
  assert.deepEqual(addUsage(plain, plain), { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
  // One side with details, one without: what was reported is kept, nothing is invented.
  assert.deepEqual(addUsage(plain, round).prompt_tokens_details, { cached_tokens: 1536 });
  assert.equal("completion_tokens_details" in addUsage(plain, { ...plain, prompt_tokens_details: { cached_tokens: 2 } }), false);
});

test("addUsage takes a missing side as nothing, never mutates, and ignores what is not a number", () => {
  const a = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, prompt_tokens_details: { cached_tokens: 1, audio_tokens: null, tier: "x" } };
  assert.equal(addUsage(null, null), null);
  assert.equal(addUsage(a, null), a);
  const copy = addUsage(null, a);
  assert.deepEqual(copy, a);
  assert.notEqual(copy, a);
  const sum = addUsage(a, { total_tokens: 4 });
  assert.deepEqual(sum, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 9, prompt_tokens_details: { cached_tokens: 1 } });
  assert.equal(a.prompt_tokens, 3, "the inputs are left as they were");
});
