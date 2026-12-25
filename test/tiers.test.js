// Tiered prices ([65]): a provider that bills a long prompt at another rate. The rule on the entry
// (which side of the threshold, the whole request or the excess), read request by request — never
// by a row's sum — on every path that makes a row; what the row records; the rows saved before
// tiers existed; and the table the bench ships.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "hb-tiers-"));
process.env.PRICES_FILE = join(dir, "prices.json");
process.env.RESULTS_DIR = join(dir, "results");
// Five times the base rates, as Claude Haiku 5.5 bills a long prompt, at rounder numbers.
const LONG = { input: 5, cachedInput: 0.5, output: 25 };
const TABLE = {
  over: { input: 1, cachedInput: 0.1, output: 5, asOf: "2026-12-23", tiers: [{ over: 100_000, bills: "request", ...LONG }] },
  from: { input: 1, cachedInput: 0.1, output: 5, asOf: "2026-12-23", tiers: [{ from: 200_000, bills: "request", ...LONG }] },
  flat: { input: 1, cachedInput: 0.1, output: 5, asOf: "2026-12-23" },
  steps: { input: 1, output: 5, tiers: [{ over: 100, bills: "request", input: 2, output: 6 }, { over: 1000, bills: "request", input: 3, output: 7 }] },
  excess: { input: 1, cachedInput: 0.1, output: 5, tiers: [{ over: 1000, bills: "excess", input: 2, cachedInput: 0.2 }, { over: 3000, bills: "excess", input: 4, cachedInput: 0.4 }] },
};
const writeTable = (table, file = process.env.PRICES_FILE) => writeFileSync(file, JSON.stringify(table));
writeTable(TABLE);

const { loadPrices, costOf, requestsOf, pricingFor, repricedCost, describePrice, describeTiers } = await import("../src/prices.js");
const { runTrial, runMatrix, summarize, costView } = await import("../src/runner.js");
const { withDelegation } = await import("../src/agents.js");
const { printSummary, trialTimeline } = await import("../src/report.js");
const { buildCard, cardMarkdown } = await import("../src/card.js");
const { saveRun } = await import("../src/results.js");
const { Client } = await import("../src/providers/client.js");
const { entries } = loadPrices({ force: true });

const use = (prompt, completion = 100, cached = 0) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}) });
const at = (rates, u) => { const cached = u.prompt_tokens_details?.cached_tokens ?? 0; return ((u.prompt_tokens - cached) * rates.input + cached * rates.cachedInput + u.completion_tokens * rates.output) / 1e6; };
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-12, `${why ?? "cost"}: ${a} is not ${b}`);
// A rule as the table's reader makes it.
const readTier = (rule) => {
  writeTable({ m: { input: 1, cachedInput: 0.1, output: 5, tiers: [rule] } });
  try { return loadPrices({ force: true }).entries.m.tiers; } finally { writeTable(TABLE); loadPrices({ force: true }); }
};
const one = (u, id) => costOf(u, entries[id], { requests: [u] });

test("a rule says which side of the threshold it is: over N leaves N at the base rate, from N does not", () => {
  for (const [id, prompt, long] of [["over", 99_999, false], ["over", 100_000, false], ["over", 100_001, true], ["from", 199_999, false], ["from", 200_000, true]]) {
    const u = use(prompt);
    const c = one(u, id);
    near(c.usd, at(long ? LONG : entries[id], u), `${id} at ${prompt}`);
    assert.deepEqual(c.tiers, [{ rule: long ? { over: "over 100000", from: "from 200000" }[id] : "base", requests: 1 }], `${id} at ${prompt}`);
  }
});

test("a request past the threshold is billed whole at the tier's rates: its answer too, and a cached prompt still counts towards the size", () => {
  const u = use(120_000, 1_000, 90_000);
  const c = one(u, "over");
  near(c.input, (30_000 * 5 + 90_000 * 0.5) / 1e6, "input");
  near(c.output, (1_000 * 25) / 1e6, "output");
  assert.equal(c.cachedTokens, 90_000);
  // Of several rules the highest one reached bills the request.
  near(one(use(500, 10), "steps").usd, (500 * 2 + 10 * 6) / 1e6);
  near(one(use(5_000, 10), "steps").usd, (5_000 * 3 + 10 * 7) / 1e6);
  assert.equal(one(use(5_000, 10), "steps").tiers[0].rule, "over 1000");
});

test("an excess rule bills only the prompt tokens past each threshold, the cached ones from the prompt's start, the answer at the base rate", () => {
  // 5000 tokens: 1000 at 1, 2000 at 2, 2000 at 4; 1500 cached: the first 1000 at 0.1, the next 500 at 0.2.
  const c = one(use(5_000, 10, 1_500), "excess");
  near(c.input, (1_000 * 0.1 + 500 * 0.2 + 1_500 * 2 + 2_000 * 4) / 1e6, "input");
  near(c.output, (10 * 5) / 1e6, "output");
  assert.equal(c.cachedTokens, 1_500);
  near(one(use(1_000, 10), "excess").usd, (1_000 + 50) / 1e6, "at the threshold there is no excess");
  // "from" 1000 bills the tokens past 1000 as "over" does: at exactly 1000 there is none, and no tier billed it.
  const from = { ...entries.excess, tiers: readTier({ from: 1000, bills: "excess", input: 2, cachedInput: 0.2 }) };
  assert.deepEqual(costOf(use(1_000), from, { requests: [use(1_000)] }).tiers, [{ rule: "base", requests: 1 }]);
  near(costOf(use(1_000, 0), from, { requests: [use(1_000, 0)] }).usd, 1_000 / 1e6);
  near(costOf(use(1_001, 0), from, { requests: [use(1_001, 0)] }).usd, (1_000 + 2) / 1e6);
  // One request billed by three rates is one request, in the record's words too.
  assert.deepEqual(c.tiers, [{ rule: "base", requests: 1 }, { rule: "past 1000", requests: 1 }, { rule: "past 3000", requests: 1 }]);
  assert.equal(describeTiers(c), "1 request at the base rate, in 1 of them the prompt tokens past 1,000 at another rate, in 1 of them the prompt tokens past 3,000 at another rate");
  assert.match(describePrice(from), /; past 1,000 prompt tokens: \$2\/M in \(\$0\.2 cached\), for those tokens only/);
});

test("each request of a row is held to the threshold by its own prompt, never the row's sum", () => {
  const pricing = pricingFor();
  const row = (...rounds) => ({ usage: rounds.reduce((a, u) => use(a.prompt_tokens + u.prompt_tokens, a.completion_tokens + u.completion_tokens)), turns: rounds.map((usage) => ({ usage })), rounds: rounds.length, toolCalls: [{ name: "t" }] });
  const short = row(use(60_000), use(60_000), use(60_000));
  const c = pricing({ name: "x:over", model: "over" }, short.usage, { row: short });
  near(c.usd, at(entries.over, short.usage), "180,000 tokens over three rounds, none of them long");
  assert.deepEqual(c.tiers, [{ rule: "base", requests: 3 }]);
  assert.equal(c.mayBeUnderstated, undefined);
  const mixed = row(use(60_000), use(99_000), use(130_000));
  const m = pricing({ name: "x:over", model: "over" }, mixed.usage, { row: mixed });
  near(m.usd, at(entries.over, use(159_000, 200)) + at(LONG, use(130_000)), "the third round alone is long");
  assert.deepEqual(m.tiers, [{ rule: "base", requests: 2 }, { rule: "over 100000", requests: 1 }]);
});

test("an entry without tiers, and a row that reached none, cost to the last digit what they did", () => {
  // The formula as it stood before tiers, in the order it added things up.
  const before = (usage, price) => {
    const prompt = usage.prompt_tokens ?? 0, cached = Math.min(prompt, usage.prompt_tokens_details?.cached_tokens ?? 0), completion = usage.completion_tokens ?? 0;
    const input = ((prompt - cached) * price.input + cached * (price.cachedInput ?? price.input)) / price.per, output = (completion * price.output) / price.per;
    return { usd: input + output, input, output, cachedTokens: cached, currency: price.currency, asOf: price.asOf, price: price.id };
  };
  const odd = { ...entries.flat, input: 0.15, cachedInput: 0.075, output: 0.6 };
  for (const price of [entries.flat, odd]) {
    for (const u of [use(7, 3), use(333_333, 777, 1_536), use(1_000_003, 0), { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 99 } }]) {
      assert.deepEqual(costOf(u, price), before(u, price));
      assert.deepEqual(costOf(u, price, { requests: [u] }), before(u, price), "the requests change nothing where there is no tier");
    }
  }
  const rounds = [use(33_331, 7, 1_024), use(33_333, 11, 512), use(21_937, 13)];
  const sum = { prompt_tokens: 88_601, completion_tokens: 31, prompt_tokens_details: { cached_tokens: 1_536 } };
  const { tiers, ...rest } = costOf(sum, { ...odd, tiers: entries.over.tiers }, { requests: rounds });
  assert.deepEqual(rest, before(sum, odd), "no round past the threshold: the sum at the base rates, not a sum of rounded parts");
  assert.deepEqual(tiers, [{ rule: "base", requests: 3 }]);
});

test("the requests of a row: its rounds, a dialogue's turns, a sub-agent's rounds, or the row itself where it was one request; null where they are not known", () => {
  const u = use(120_000);
  const free = { usage: u, rounds: 0, turns: null, toolCalls: [] };
  assert.deepEqual(requestsOf(free), [u], "a free-form row is its one request");
  assert.deepEqual(requestsOf({ ...free, rounds: 1 }), [u], "a structured row of one round, saved before rounds were kept");
  assert.equal(requestsOf({ ...free, rounds: 3, toolCalls: [{ name: "t" }] }), null, "a loop whose rounds were not kept");
  assert.equal(requestsOf({ ...free, rounds: 1, finishReason: "max_rounds" }), null, "a forced last answer is one more request");
  assert.equal(requestsOf({ ...free, dialogue: [{ turn: 1 }, { turn: 2 }] }), null, "a dialogue whose turns kept no usage");
  assert.equal(requestsOf({ ...free, harness: "codex", rounds: 1 }), null, "an arm's rows once said 1 round whatever it did");
  assert.equal(requestsOf({ ...free, harness: "claude-code", turns: [{ text: "x" }] }), null, "an arm's turns carry no usage");
  assert.equal(requestsOf({ ...free, turns: [{ usage: use(50_000, 40) }] }), null, "the rounds do not add up to the row");
  assert.equal(requestsOf({ usage: null }), null);
  assert.equal(requestsOf(null), null);
  const parts = [use(50_000, 40), use(60_000, 50), use(10_000, 10)];
  assert.deepEqual(requestsOf({ ...free, turns: [{ usage: parts[0] }], agents: { children: [{ requests: [parts[1]] }, { requests: [parts[2]] }] } }), parts);
  assert.deepEqual(requestsOf({ ...free, dialogue: parts.map((usage) => ({ usage })) }), parts);
});

test("a row whose requests are not known is priced at the base rate, and says so only when one of them could have been long", () => {
  const pricing = pricingFor();
  const lost = (prompt) => ({ usage: use(prompt), rounds: 4, turns: null, toolCalls: [{ name: "t" }] });
  const big = pricing({ name: "x:over", model: "over" }, use(100_001), { row: lost(100_001) });
  near(big.usd, at(entries.over, use(100_001)));
  assert.equal(big.mayBeUnderstated, true);
  assert.deepEqual(big.tiers, [{ rule: "base", requests: null }]);
  assert.equal(pricing({ name: "x:over", model: "over" }, use(100_000), { row: lost(100_000) }).mayBeUnderstated, undefined, "the whole row fits under the threshold");
  assert.equal(pricing({ name: "x:from", model: "from" }, use(200_000), { row: lost(200_000) }).mayBeUnderstated, true, "from 200,000 is reached at 200,000");
  assert.equal(pricing({ name: "x:flat", model: "flat" }, use(9e6), { row: lost(9e6) }).mayBeUnderstated, undefined, "no tier to reach");
  assert.equal(pricing({ name: "x:over", model: "over" }, use(100_001)).mayBeUnderstated, true, "a caller that hands no row: only the sum is known");
  assert.equal(pricing({ name: "x:over", model: "over" }, null, { row: { usage: null } }).unpriced, "no usage");
  // Thoth reports one total and no split: its prompt may have been all of it.
  const thoth = (total) => pricing({ name: "thoth:default", model: "default" }, { total_tokens: total }, { model: "over", row: { harness: "thoth", rounds: null, toolCalls: [], usage: { total_tokens: total } } });
  assert.equal(thoth(100_001).mayBeUnderstated, true, "a prompt that was never stated is not a short one");
  assert.equal(thoth(100_000).mayBeUnderstated, undefined);
});

// ---- the rows the runner makes --------------------------------------------------------------

const tool = { name: "t", description: "", parameters: { type: "object", properties: {} }, impl: async () => "x" };
const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const fakeTask = (over = {}) => ({
  name: "fake", category: "test", capabilities: ["tool-use"],
  noHarness: { prompt: "p" }, harness: { prompt: "p", tools: [tool], schema },
  eval: { ground: "a", scoreHarness: () => ({ correct: true, reason: "" }), scoreNoHarness: () => ({ correct: true, reason: "" }) },
  ...over,
});
// The real client over scripted replies: each request takes the next [usage, tool call | null].
function scripted(name, replies) {
  let n = 0;
  return new Client({ name: `x:${name}`, model: name, apiKey: "k", url: "http://x", fetchImpl: async () => {
    const [usage, call] = replies[n++];
    const delta = call ? { tool_calls: [{ index: 0, id: `c${n}`, function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } : { content: "{\"answer\":\"a\"}" };
    return new Response([{ choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] }, { choices: [], usage }].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
  } });
}
const call = { name: "t" };

test("the runner hands the rounds to the price: a free-form row, a tool loop, a dialogue on both paths", async () => {
  const pricing = pricingFor();
  const long = use(150_000, 10), short = use(40_000, 10);
  const free = await runTrial({ task: fakeTask(), mode: "noHarness", client: scripted("over", [[long]]), pricing });
  near(free.cost.usd, at(LONG, long), "one long free-form request");
  assert.deepEqual(free.cost.tiers, [{ rule: "over 100000", requests: 1 }]);

  const loop = await runTrial({ task: fakeTask(), mode: "harness", client: scripted("over", [[short, call], [short, call], [short]]), pricing });
  assert.equal(loop.usage.prompt_tokens, 120_000);
  near(loop.cost.usd, at(entries.over, loop.usage), "three short rounds that add up past the threshold");
  assert.deepEqual(loop.cost.tiers, [{ rule: "base", requests: 3 }]);
  const grown = await runTrial({ task: fakeTask(), mode: "harness", client: scripted("over", [[short, call], [long]]), pricing });
  near(grown.cost.usd, at(entries.over, short) + at(LONG, long), "the second round is the long one");

  const talk = fakeTask({ noHarness: { prompt: "p", turns: () => ["and then?"] }, harness: { prompt: "p", tools: [tool], schema, turns: () => ["and then?"] } });
  for (const mode of ["noHarness", "harness"]) {
    const split = await runTrial({ task: talk, mode, client: scripted("over", [[use(60_000, 10)], [use(60_001, 10)]]), pricing });
    assert.equal(split.error, null);
    assert.deepEqual(split.cost.tiers, [{ rule: "base", requests: 2 }], `${mode}: two turns of 60,000 are not one of 120,000`);
    const late = await runTrial({ task: talk, mode, client: scripted("over", [[short], [long]]), pricing });
    near(late.cost.usd, at(entries.over, short) + at(LONG, long), mode);
  }
});

test("a delegated row is billed by its sub-agents' own rounds, and an arm's row at the base rate, flagged when it could be long", async () => {
  const pricing = pricingFor();
  const parent = withDelegation(scripted("over", [[use(40_000, 10), { name: "delegate", args: { goal: "g" } }], [use(30_000, 10), call], [use(130_000, 10)], [use(41_000, 10)]]), "available");
  const row = await runTrial({ task: fakeTask(), mode: "harness", client: parent, pricing });
  assert.equal(row.error, null);
  assert.equal(row.agents.delegations, 1);
  assert.deepEqual(row.agents.children[0].requests.map((u) => u.prompt_tokens), [30_000, 130_000]);
  assert.deepEqual(row.cost.tiers, [{ rule: "base", requests: 3 }, { rule: "over 100000", requests: 1 }], "the child's second round is the long one");
  near(row.cost.usd, at(entries.over, use(111_000, 30)) + at(LONG, use(130_000, 10)));

  const arm = (prompt) => ({ name: "pi:over", model: "over", structuredOnly: true, async runWithTools() { return { text: "{\"answer\":\"a\"}", structured: { answer: "a" }, toolCalls: [], toolResults: [], rounds: null, turns: [{ round: 1, text: "", calls: [] }], usage: use(prompt), harness: { kind: "pi", model: "x/over" } }; } });
  const armRow = await runTrial({ task: fakeTask(), mode: "harness", client: arm(250_000), pricing });
  assert.equal(armRow.error, null);
  near(armRow.cost.usd, at(entries.over, use(250_000)));
  assert.equal(armRow.cost.mayBeUnderstated, true);
  assert.equal((await runTrial({ task: fakeTask(), mode: "harness", client: arm(9_000), pricing })).cost.mayBeUnderstated, undefined);
  // A run's trials go through the same call.
  const { rows } = await runMatrix({ tasks: [fakeTask()], modes: ["noHarness"], clients: [scripted("over", [[use(150_000)]])], count: 1, pricing });
  assert.equal(rows[0].cost.tiers[0].rule, "over 100000");
});

test("the views say which rate billed a trial, and count the rows that may be understated", () => {
  const base = { task: "health", mode: "harness", client: "x:over", model: "over", index: 1, correct: true, latencyMs: 5, usage: use(250_000), toolCalls: [{ name: "t" }], rounds: 3 };
  const flagged = { ...base, cost: costOf(base.usage, entries.over) };
  const rounds = [use(40_000), use(60_000), use(150_000)];
  const tiered = { ...base, index: 2, turns: rounds.map((usage, i) => ({ round: i + 1, text: "", calls: [], usage })), cost: costOf(base.usage, entries.over, { requests: rounds }) };
  assert.equal(costView([flagged, tiered])[0].understated, 1);
  const lines = [];
  printSummary(summarize([flagged, tiered]), { log: (l) => lines.push(l) });
  assert.match(lines.join("\n"), /x:over\s+harness .*\(1 may be understated: long prompts, requests not kept apart\)/);
  assert.match(trialTimeline(tiered), /cost\s+\$0\.8535: 1 request at the rate for over 100,000 prompt tokens, 2 requests at the base rate/);
  assert.match(trialTimeline(flagged), /cost\s+\$0\.2505: at the base rate, which may be too little/);
  assert.doesNotMatch(trialTimeline({ ...base, cost: costOf(use(10), entries.over, { requests: [use(10)] }) }), /cost/, "nothing to say about a short one");
  assert.equal(describeTiers({ tiers: [{ rule: "from 200000", requests: 2 }] }), "2 requests at the rate for 200,000 prompt tokens or more");
  assert.equal(describeTiers(null), "");
  assert.match(cardMarkdown(buildCard({ client: "x:over", rows: [flagged, tiered] })), /\| harness \| 2\/2 .*\$0\.552 \(1 of 2 trials may be understated\) \|/);
});

test("the web page's cost table keeps the notes on a total off the columns beside it", () => {
  // The page's own function over stand-ins for the DOM: each cell as { attrs, kids }.
  const js = readFileSync(join(root, "src/web/public/app.js"), "utf8");
  const from = js.indexOf("function renderCost("), body = js.slice(from, js.indexOf("\n}\n", from) + 2);
  const nodes = {};
  const $ = (id) => (nodes[id] ??= { style: {}, kids: [], replaceChildren(...k) { this.kids = k; }, append(...k) { this.kids.push(...k); } });
  const el = (tag, attrs, ...kids) => ({ tag, attrs, kids });
  const plain = (v) => String(v);
  const renderCost = new Function("$", "el", "MODE_LABEL", "fmtPct", "fmtMs", "fmtInt", "fmtUsd", `${body}; return renderCost;`)($, el, {}, plain, plain, plain, (v) => `$${v}`);
  renderCost({ cost: [{ client: "x:over", mode: "harness", runs: 4, correct: 4, correctPct: 100, priced: 3, unpriced: 1, understated: 2, costUsd: 0.5, costPerTrialUsd: 0.1, costPerCorrectUsd: 0.1, latencyP50Ms: 5, totalTokens: 9, reasoningCharsMean: null, reasoningTokensMean: null }] });
  const total = nodes["#cost"].kids[8 + 3]; // past the eight headings: model, mode, correct, total
  assert.equal(total.kids[0], "$0.5", "the figure alone on its line: a note beside it ran over the next two columns");
  assert.deepEqual(total.kids.slice(1).map((k) => [k.attrs.className, k.kids[0]]), [["sub", "1 unpriced"], ["sub", "2 may be understated"]]);
  assert.match(readFileSync(join(root, "src/web/public/styles.css"), "utf8"), /\.costview \.sub \{ white-space: normal; \}/, "and it wraps inside its column");
  assert.match(nodes["#cost-legend"].kids[0].kids[0], /may be understated = priced at the base rate/);
});

// ---- rows saved before the table held tiers ----------------------------------------------------

const savedAtBase = (rounds, over = {}) => {
  const usage = rounds.reduce((a, u) => use(a.prompt_tokens + u.prompt_tokens, a.completion_tokens + u.completion_tokens));
  const { tiers: _none, ...cost } = costOf(usage, { ...entries.over, tiers: null });
  return { task: "needle100k", mode: "harness", client: "x:over", model: "over", index: 1, correct: true, latencyMs: 5, rounds: rounds.length, toolCalls: [{ name: "t" }], usage, turns: rounds.map((u, i) => ({ round: i + 1, text: "", calls: [], usage: u })), cost, ...over };
};

test("a row saved before the entry had tiers is priced again by them, while its date and its own cost still hold", () => {
  const row = savedAtBase([use(40_000), use(150_000)]);
  const kept = structuredClone(row);
  const again = repricedCost(row);
  assert.deepEqual([again.tiered, again.rebuilt], [true, false]);
  near(again.cost.usd, at(entries.over, use(40_000)) + at(LONG, use(150_000)));
  assert.deepEqual(row, kept, "the saved row is not touched");
  // Nothing to put right: no long request, or a row that was priced by the tiers when it ran.
  assert.equal(repricedCost(savedAtBase([use(60_000), use(60_000)])), null);
  assert.equal(repricedCost({ ...row, cost: again.cost }), null, "its tiers are on it");
  // Not this entry's row: another date (a tier the provider added since moves asOf), or rates that do not give what it paid.
  assert.equal(repricedCost({ ...row, cost: { ...row.cost, asOf: "2026-09-11" } }), null);
  assert.equal(repricedCost(row, { entries: { over: { ...entries.over, input: 1.5 } } }), null);
  // A row that says it was billed by a tier is held to that: at an entry that has none now it cannot be reproduced.
  assert.equal(repricedCost({ ...row, cost: again.cost }, { entries: { over: { ...entries.over, tiers: null } } }), null);
  // Its rounds were not kept: the cost stays, and the view says what it may be.
  const lost = repricedCost({ ...row, turns: undefined });
  assert.deepEqual([lost.tiered, lost.rebuilt, lost.cost.mayBeUnderstated], [false, false, true]);
  near(lost.cost.usd, row.cost.usd);
  assert.equal(repricedCost({ ...row, turns: undefined, cost: lost.cost }), null, "a row that already says so has nothing new to say");
});

test("a row that lost both — the cached input of its rounds and the tier — gets both back", () => {
  const rounds = [use(40_000, 100, 30_000), use(150_000, 100, 120_000)];
  const again = repricedCost(savedAtBase(rounds));
  assert.deepEqual([again.tiered, again.rebuilt], [true, true]);
  near(again.cost.usd, at(entries.over, rounds[0]) + at(LONG, rounds[1]));
  assert.equal(again.cost.cachedTokens, 150_000);
  assert.equal(again.usage.prompt_tokens_details.cached_tokens, 150_000);
});

test("cost <run> --reprice shows the tier and leaves the file alone; plain cost shows what was recorded", () => {
  const rows = [savedAtBase([use(40_000), use(150_000)]), savedAtBase([use(40_000), use(150_000)], { index: 2, turns: undefined }), { ...savedAtBase([use(150_000)]), index: 3, mode: "noHarness", turns: null, rounds: 0, toolCalls: [], cost: null }];
  saveRun({ id: "20261224T000000-tier", createdAt: "2026-12-24T00:00:00Z", status: "done", config: { tasks: ["needle100k"], modes: ["harness"], clients: ["x:over"], count: 3 }, rows, summary: null });
  const file = join(dir, "results", "runs", "20261224T000000-tier.json");
  const bytes = readFileSync(file, "utf8");
  const cli = (...args) => spawnSync(process.execPath, [join(root, "src/cli.js"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: process.env.RESULTS_DIR, PRICES_FILE: process.env.PRICES_FILE } });
  const plain = cli("cost", "20261224T000000-tier", "--json");
  assert.equal(plain.status, 0, plain.stderr);
  near(JSON.parse(plain.stdout).cost.find((c) => c.mode === "harness").costUsd, rows[0].cost.usd + rows[1].cost.usd, "the cost of its day");
  const again = cli("cost", "20261224T000000-tier", "--reprice");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /1 rows priced now from .*; 1 rows priced again at the long-prompt rate the table did not hold on their day/);
  assert.match(again.stdout, /harness .*\(1 may be understated: long prompts, requests not kept apart\)/);
  const json = JSON.parse(cli("cost", "20261224T000000-tier", "--reprice", "--json").stdout);
  assert.deepEqual([json.repriced, json.rebuilt, json.tiered], [1, 0, 1]);
  near(json.cost.find((c) => c.mode === "noHarness").costUsd, at(LONG, use(150_000)), "an unpriced row is priced by its own request");
  assert.equal(readFileSync(file, "utf8"), bytes, "a view: the file is not written");
  // A rule the table gets wrong stops the command with the entry named.
  const bad = join(dir, "bad.json");
  writeTable({ m: { input: 1, output: 2, tiers: [{ above: 5, bills: "request", input: 2, output: 3 }] } }, bad);
  const refused = spawnSync(process.execPath, [join(root, "src/cli.js"), "cost", "20261224T000000-tier", "--reprice"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: process.env.RESULTS_DIR, PRICES_FILE: bad } });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /price table .*bad\.json: m: tier 1: unknown field "above"/);
});

test("a table with a rule that cannot be read refuses a launch from the web page by name and saves no run, as on the command line", () => {
  const bad = join(dir, "bad-web.json"), results = join(dir, "web-results");
  writeTable({ m: { input: 1, output: 2, tiers: [{ over: 5, input: 2, output: 3 }] } }, bad);
  const script = `
    const { createBenchServer } = await import(${JSON.stringify(new URL("../src/web/server.js", import.meta.url).href)});
    let asked = 0;
    const server = createBenchServer({ preflight: async () => { asked++; return { ok: true, checked: [], problems: [] }; } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tasks: ["reason"], modes: ["noHarness"], clients: ["local:x"], count: 1 }) });
    console.log(JSON.stringify({ status: res.status, body: await res.json(), asked }));
    process.exit(0);`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: results, PRICES_FILE: bad, OLLAMA_BASE_URL: "http://127.0.0.1:9" } });
  assert.equal(run.status, 0, run.stderr);
  const { status, body, asked } = JSON.parse(run.stdout);
  assert.deepEqual([status, asked], [400, 0]);
  assert.match(body.error, /price table .*bad-web\.json: m: tier 1: "bills" must be/);
  assert.deepEqual(existsSync(join(results, "runs")) ? readdirSync(join(results, "runs")) : [], [], "no run file");
});

test("a rule that leaves anything unsaid is refused by name, not read as something else", () => {
  const good = { over: 100, bills: "request", input: 2, cachedInput: 0.2, output: 6 };
  const load = (tiers) => {
    writeTable({ m: { input: 1, cachedInput: 0.1, output: 5, tiers } });
    try { return loadPrices({ force: true }).entries.m.tiers; } finally { writeTable(TABLE); }
  };
  assert.equal(load(undefined), null);
  assert.deepEqual(load([good]).map((t) => [t.rule, t.least, t.bills]), [["over 100", 101, "request"]]);
  const without = (k) => { const { [k]: _gone, ...rest } = good; return rest; };
  for (const [tiers, why] of [
    [{}, /m: tiers must be a list/],
    [[], /m: tiers must be a list with at least one rule/],
    [["x"], /m: tier 1: a rule must be an object/],
    [[{ ...good, note: "x" }], /m: tier 1: unknown field "note"/],
    [[without("over")], /m: tier 1: needs one threshold: "over" .* or "from"/],
    [[{ ...good, from: 100 }], /m: tier 1: needs one threshold/],
    [[{ ...good, over: "100k" }], /m: tier 1: "over" must be a whole number of prompt tokens, not "100k"/],
    [[without("bills")], /m: tier 1: "bills" must be "request" .* or "excess"/],
    [[without("input")], /m: tier 1: needs its input rate/],
    [[without("cachedInput")], /m: tier 1: needs its cachedInput rate/],
    [[without("output")], /m: tier 1: needs its output rate/],
    [[{ ...good, bills: "excess" }], /m: tier 1: an "excess" rule bills prompt tokens only/],
    [[good, { ...good, from: 101, over: undefined }], /m: tiers must go up/],
    [[good, { over: 200, bills: "excess", input: 3, cachedInput: 0.3 }], /m: tiers must all bill the same way/],
  ]) assert.throws(() => load(tiers), why);
  loadPrices({ force: true });
});

test("a misspelled price field stops the table by name; a field of the owner's own is named once a file and changes nothing", (t) => {
  const file = join(dir, "own-prices.json");
  const before = process.env.PRICES_FILE;
  process.env.PRICES_FILE = file;
  const heard = [];
  t.mock.method(console, "error", (line) => heard.push(line));
  const load = (entry) => { writeTable({ _comment: "mine", ok: { input: 1, output: 2 }, m: entry }, file); return loadPrices({ force: true }).entries; };
  const rates = { input: 1, output: 5 };
  try {
    for (const [entry, key, meant] of [
      [{ ...rates, tier: [{ over: 100, bills: "request", input: 2, output: 6 }] }, "tier", "tiers"],
      [{ ...rates, cachedinput: 0.1 }, "cachedinput", "cachedInput"],
      [{ ...rates, cached_input: 0.1 }, "cached_input", "cachedInput"],
      [{ ...rates, cachInput: 0.1 }, "cachInput", "cachedInput"],
      [{ input: 1, ouput: 5 }, "ouput", "output"],
      [{ ...rates, Per: 1000 }, "Per", "per"],
      [{ ...rates, curency: "EUR" }, "curency", "currency"],
    ]) assert.throws(() => load(entry), (err) => err.message.startsWith(`price table ${file}: m: unknown field "${key}" — did you mean "${meant}"?`), key);
    // A rate that is not there reads as 0, and a cap would take the model for a free one.
    assert.throws(() => load({ prompt: 1, completion: 5 }), /m: unknown field "prompt" — and no "input", which would be read as a price of 0/);
    assert.equal(load({}).m.input, 0, "an entry with nothing in it is a free one, as it was");
    assert.deepEqual(heard, []);

    // Their own business: said once, however often the table is read, and priced as ever.
    const own = { ...rates, region: "eu", notes: "ours", cacheWrite: 1.25, pct: 3, _tier: "flex" };
    assert.deepEqual([load(own).m.input, load(own).m.output, load(own).m.tiers], [1, 5, null]);
    assert.equal(heard.length, 1, heard.join("\n"));
    assert.match(heard[0], /own-prices\.json: fields the bench does not read, taken for notes of your own: m: region, m: notes, m: cacheWrite, m: pct \(an entry has input, output, /);
  } finally { process.env.PRICES_FILE = before; loadPrices({ force: true }); }
});

test("the shipped table: every long-prompt tier its providers' pages state", () => {
  const fixture = process.env.PRICES_FILE;
  process.env.PRICES_FILE = join(root, "models", "prices.json");
  let real;
  try { real = loadPrices({ force: true }).entries; } finally { process.env.PRICES_FILE = fixture; loadPrices({ force: true }); }
  // Claude Haiku 5.5: "for prompts over 100,000 tokens". A needle100k prompt used to be read at a fifth of its price.
  const haiku = (prompt) => pricingFor({ entries: real })({ name: "anthropic:claude-haiku-5-5", model: "claude-haiku-5-5" }, use(prompt, 0), { row: { usage: use(prompt, 0) } }).usd;
  near(haiku(100_000), 0.01);
  near(haiku(110_000), 0.055);
  // OpenAI: "Above 272,000 input tokens, Long rates apply to all input and output tokens in that request" — input twice, output one and a half times.
  for (const id of ["gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-astra"]) {
    const e = real[id], [t] = e.tiers;
    assert.deepEqual([e.tiers.length, t.rule, t.bills], [1, "over 272000", "request"], id);
    assert.deepEqual([t.input / e.input, t.cachedInput / e.cachedInput, t.output / e.output].map((x) => Number(x.toFixed(9))), [2, 2, 1.5], id);
  }
  // xAI: "whose prompt reaches the listed token threshold" — at 200,000, not past it.
  for (const id of ["grok-4.3", "grok-4.7"]) {
    const e = real[id], [t] = e.tiers;
    assert.deepEqual([t.rule, t.bills, t.input / e.input, t.cachedInput / e.cachedInput, t.output / e.output], ["from 200000", "request", 2, 2, 2], id);
  }
  // A tier is the entry's to state, once: no note says it again in words that nothing would keep in step.
  for (const e of Object.values(real)) assert.doesNotMatch(e.note ?? "", /prompt (over|of) \d+k|understated/, e.id);
  assert.equal(real["gpt-5.4-mini"].tiers, null, "one rate on the page");
  assert.match(describePrice(real["claude-haiku-5-5"]), /^claude-haiku-5-5: \$0\.1\/M in \(\$0\.01 cached\), \$0\.5\/M out; over 100,000 prompt tokens: \$0\.5\/M in \(\$0\.05 cached\), \$2\.5\/M out, for the whole request, as of 2026-12-23/);
  assert.match(describePrice(real["deepseek-flash"]), /the peak rate: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday/, "priced by time of day: said, not computed");
});
