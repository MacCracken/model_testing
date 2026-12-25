// prices.js — cost in currency. A price table (`models/prices.json`, or PRICES_FILE) gives per-token
// prices by model id; a row is priced when it runs from its usage, and the run keeps that number
// with the entry's date, so a run costs what it cost on its day. The bench cannot verify a price:
// the table says where each came from and when, and a model without an entry runs unpriced —
// the cost view says how many rows had no price rather than pretending.
//
// An entry carries two dates. `asOf` is the day its rates were read as they stand: it moves when a
// rate moves and at no other time, because a row records it and `repricedCost` takes it for the
// identity of the price the row paid. `checked` is the last day the entry was held against the
// provider's list and found unchanged — the date an upkeep pass moves.
//
// An entry may carry `tiers`, for a provider that bills a long prompt at another rate. The size
// that counts is one request's, and a row is often several (a tool loop, a dialogue, sub-agents):
// the row's sum crosses a threshold no request of it came near. So a tiered entry is read request
// by request (`requestsOf`), the row's cost says how many each rate billed (`cost.tiers`), and a
// row that kept no usage per request is priced at the base rates and says when that may be too
// little (`cost.mayBeUnderstated`). An entry without tiers is priced on the row's sum, as ever.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addUsage } from "./usage.js";
import { editDistance } from "./args.js";

const DEFAULT_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "models", "prices.json");
let cache = null;

export function pricesFile() {
  return process.env.PRICES_FILE ?? DEFAULT_FILE;
}

// The long-prompt rules of an entry, read strictly: a rule misread is a wrong price on every row it
// touches, so whatever it does not say is an error naming the entry and never a default. A rule is
//   over: N | from: N   the threshold, in prompt tokens (cached ones included): more than N, or N and more
//   bills               "request" — every token of a request that reaches it, the answer's too — or
//                       "excess" — only the prompt tokens past it; the rest, and the answer, at the base rate
//   input, cachedInput, output   its rates, per the entry's `per` (no output on an "excess" rule)
// Kept in order of size, with `least` (the smallest prompt a rule applies to) and `rule`, the name
// a row records: "over 100000", "from 200000", and "past 100000" for an "excess" rule — a prompt of
// exactly N has no token past N, so there `from` N and `over` N are the same rule.
const TIER_KEYS = ["over", "from", "bills", "input", "cachedInput", "output"];
function readTiers(raw, base, fail) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || !raw.length) fail("tiers must be a list with at least one rule");
  const tiers = raw.map((t, i) => {
    const bad = (why) => fail(`tier ${i + 1}: ${why}`);
    if (!t || typeof t !== "object" || Array.isArray(t)) bad("a rule must be an object");
    const unknown = Object.keys(t).filter((k) => !TIER_KEYS.includes(k));
    if (unknown.length) bad(`unknown field ${unknown.map((k) => `"${k}"`).join(", ")} (a rule has ${TIER_KEYS.join(", ")})`);
    const side = ["over", "from"].filter((k) => t[k] !== undefined);
    if (side.length !== 1) bad(`needs one threshold: "over" (more prompt tokens than that) or "from" (that many or more)`);
    const at = t[side[0]];
    if (!Number.isInteger(at) || at < 1) bad(`"${side[0]}" must be a whole number of prompt tokens, not ${JSON.stringify(at)}`);
    if (t.bills !== "request" && t.bills !== "excess") bad(`"bills" must be "request" (every token of the request) or "excess" (the prompt tokens past the threshold), not ${JSON.stringify(t.bills)}`);
    if (t.bills === "excess" && t.output !== undefined) bad(`an "excess" rule bills prompt tokens only: it takes no output rate`);
    // A cached rate the base has and the rule leaves out would bill cached tokens at the full input rate in silence.
    for (const k of ["input", ...(base.cachedInput !== null || t.cachedInput !== undefined ? ["cachedInput"] : []), ...(t.bills === "request" ? ["output"] : [])]) {
      if (typeof t[k] !== "number" || !(t[k] >= 0)) bad(`needs its ${k} rate as a number, not ${JSON.stringify(t[k])}`);
    }
    const excess = t.bills === "excess";
    return { rule: `${excess ? "past" : side[0]} ${at}`, least: excess || side[0] === "over" ? at + 1 : at, bills: t.bills, input: t.input, cachedInput: t.cachedInput ?? null, output: t.output ?? base.output };
  });
  if (tiers.some((t, i) => i > 0 && t.least <= tiers[i - 1].least)) fail("tiers must go up: each threshold above the one before it");
  if (tiers.some((t) => t.bills !== tiers[0].bills)) fail(`tiers must all bill the same way ("request" or "excess")`);
  return tiers;
}

// An entry's own keys. The first six decide what a row costs: one of them misspelled ("tier",
// "cachedinput") used to be dropped without a word, and every row of the model carried the wrong price
// from then on — the row keeps the price of its day, and a cost cap counts in it. So a key that reads
// like one of those is an error by name, as a rule's unknown field is. Any other key is the owner's own
// business (a table of one's own may carry a region, a contract, a comment) and changes no price: it is
// named once a file, in case it was meant for the bench, and one that opens with "_" is a note and is not.
// Beside a rate that is missing, which reads as 0, such a key is the likelier place for it: an error too.
const PRICE_KEYS = ["input", "output", "cachedInput", "tiers", "per", "currency"];
const ENTRY_KEYS = [...PRICE_KEYS, "asOf", "checked", "source", "note"];
const letters = (key) => key.toLowerCase().replace(/[^a-z]/g, "");
// A slip of the same word: its letters in another case or with other marks between them, or one edit away
// from them (two in a long word). "per" is short enough for one edit to make another word of it.
const slipOf = (key) => PRICE_KEYS.find((k) => { const [a, b] = [letters(key), letters(k)]; return a === b || (b.length > 3 && editDistance(a, b) <= (b.length > 8 ? 2 : 1)); }) ?? null;
const named = new Set(); // the files whose own keys have been named
function checkEntryKeys(raw, file) {
  const strange = [];
  for (const [id, e] of Object.entries(raw)) {
    if (id.startsWith("_") || !e || typeof e !== "object") continue;
    const own = Object.keys(e).filter((key) => !ENTRY_KEYS.includes(key) && !key.startsWith("_"));
    const fail = (key, why) => { throw new Error(`price table ${file}: ${id}: unknown field "${key}" — ${why} (a note of your own may be called anything that starts with "_")`); };
    for (const key of own) if (slipOf(key)) fail(key, `did you mean "${slipOf(key)}"? As it stands the model would be priced without it`);
    const without = ["input", "output"].find((k) => e[k] === undefined);
    if (own.length && without) fail(own[0], `and no "${without}", which would be read as a price of 0`);
    strange.push(...own.map((key) => `${id}: ${key}`));
  }
  if (!strange.length || named.has(file)) return;
  named.add(file);
  console.error(`price table ${file}: fields the bench does not read, taken for notes of your own: ${strange.slice(0, 6).join(", ")}${strange.length > 6 ? `, and ${strange.length - 6} more` : ""} (an entry has ${ENTRY_KEYS.join(", ")}; start a note of your own with "_" and it is not named here)`);
}

export function loadPrices({ force = false } = {}) {
  if (cache && !force) return cache;
  const file = pricesFile();
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (err) { throw new Error(`price table ${file} is not valid JSON: ${err.message}`); }
  }
  checkEntryKeys(raw, file);
  const entries = {};
  for (const [id, e] of Object.entries(raw)) {
    if (id.startsWith("_") || !e || typeof e !== "object") continue;
    entries[id] = {
      id,
      input: Number(e.input ?? 0),
      output: Number(e.output ?? 0),
      cachedInput: e.cachedInput === undefined || e.cachedInput === null ? null : Number(e.cachedInput),
      per: Number(e.per ?? 1_000_000),
      currency: e.currency ?? "USD",
      asOf: e.asOf ?? null,
      checked: e.checked ?? null,
      source: e.source ?? null,
      note: e.note ?? null,
    };
    entries[id].tiers = readTiers(e.tiers, entries[id], (why) => { throw new Error(`price table ${file}: ${id}: ${why}`); });
  }
  cache = { file, entries };
  return cache;
}

const stripVariant = (s) => String(s ?? "").replace(/@(skill|agents|stress|constraints|format|effort|confidence|abstain|perturb)(:[a-z]+)?$/, "");
const globMatch = (pattern, s) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(s);

// The entry for a client: its id exactly; then a wildcard that names the route (`vllm:*` — a
// pattern with a ":" in it, held against the client id); then its model id (any `provider/` prefix
// dropped); then a wildcard over the model id. The route's wildcard comes before the bare model id
// because a local server names an open-weights model by the id a hosted route is priced under
// (`vllm serve openai/gpt-oss-20b`): served locally it costs what `vllm:*` says, not Groq's rate.
// Null when nothing matches.
export function priceFor(clientName, { model = null, entries = loadPrices().entries } = {}) {
  const client = stripVariant(clientName);
  const m = model ?? client.slice(client.indexOf(":") + 1);
  const bare = String(m).includes("/") ? String(m).slice(String(m).lastIndexOf("/") + 1) : String(m);
  if (entries[client]) return entries[client];
  const globs = Object.entries(entries).filter(([key]) => key.includes("*"));
  for (const [key, e] of globs) if (key.includes(":") && globMatch(key, client)) return e;
  for (const key of [m, bare]) if (entries[key]) return entries[key];
  for (const [key, e] of globs) if (globMatch(key, client) || globMatch(key, m) || globMatch(key, bare)) return e;
  return null;
}

// A usage's three counts as they are billed; a cached count can be no larger than its prompt.
const tokensOf = (usage) => {
  const prompt = usage.prompt_tokens ?? 0;
  return { prompt, cached: Math.min(prompt, usage.prompt_tokens_details?.cached_tokens ?? 0), completion: usage.completion_tokens ?? 0 };
};
// Those counts at one set of rates: cached prompt tokens at the cached rate when there is one, the
// rest at the input rate, completions at the output rate.
const atRates = ({ prompt, cached, completion }, rates, per) => ({
  input: ((prompt - cached) * rates.input + cached * (rates.cachedInput ?? rates.input)) / per,
  output: (completion * rates.output) / per,
});

// One request laid on the rules its prompt reaches: [rule (null: the base rates), counts] pairs.
function billedBy(request, tiers) {
  const t = tokensOf(request);
  const met = tiers.filter((x) => t.prompt >= x.least);
  if (!met.length) return [[null, t]];
  if (met[0].bills === "request") return [[met.at(-1), t]];
  // "excess": the prompt in slices, each rule from its threshold up to the next. A cache holds a
  // prompt's beginning, so the cached tokens fill the slices from the bottom.
  const cuts = [0, ...met.map((x) => x.least - 1), t.prompt];
  return [null, ...met].map((x, i) => {
    const [from, to] = [cuts[i], cuts[i + 1]];
    return [x, { prompt: to - from, cached: Math.max(0, Math.min(t.cached, to) - from), completion: x ? 0 : t.completion }];
  });
}

/**
 * The cost of a row's usage at a price. `requests` is that usage request by request (`requestsOf`),
 * or null where it is not known; only an entry with tiers reads it. What such an entry adds to the
 * cost: `tiers`, how many requests each rule billed ([{ rule, requests }], "base" for the entry's
 * own rates, null where the requests are not known; under "excess" rules one request is billed by
 * several), and `mayBeUnderstated` when they are not and the row's whole prompt could have held one
 * that reached a threshold — a usage that gives only its total (Thoth's) is read at that total.
 */
export function costOf(usage, price, { requests = null } = {}) {
  if (!usage || !price) return null;
  const per = price.per || 1_000_000;
  const all = tokensOf(usage);
  let { input, output } = atRates(all, price, per);
  let cachedTokens = all.cached;
  let tiered = null;
  if (price.tiers) {
    const parts = (requests ?? []).flatMap((r) => billedBy(r, price.tiers));
    // No request past a threshold: the row's sum at the base rates, to the digit what it cost before there were tiers.
    if (parts.some(([rule]) => rule)) {
      input = output = cachedTokens = 0;
      for (const [rule, counts] of parts) {
        const c = atRates(counts, rule ?? price, per);
        input += c.input;
        output += c.output;
        cachedTokens += counts.cached;
      }
    }
    const billed = [null, ...price.tiers].map((t) => ({ rule: t?.rule ?? "base", requests: requests ? parts.filter(([rule]) => rule === t).length : null }));
    tiered = {
      tiers: requests ? billed.filter((b) => b.requests) : billed.slice(0, 1),
      ...(!requests && (usage.prompt_tokens ?? usage.total_tokens ?? 0) >= price.tiers[0].least ? { mayBeUnderstated: true } : {}),
    };
  }
  return { usd: input + output, input, output, cachedTokens, currency: price.currency, asOf: price.asOf, price: price.id, ...tiered };
}

/**
 * The requests a row is made of, each as its own usage: a tool loop's rounds (`turns`), a free-form
 * dialogue's user turns, a sub-agent's rounds. Taken only when they add up to the row's own prompt
 * and completion tokens — otherwise some request is not among them. A row with none of these is one
 * request where it can have been nothing else: no arm (which counts its own way or not at all), no
 * dialogue, no tool call, no second round. Null when the requests are not known.
 */
export function requestsOf(row) {
  const usage = row?.usage;
  if (!usage) return null;
  const kept = [...(row.turns ?? []), ...(row.dialogue ?? [])].map((t) => t?.usage).concat((row.agents?.children ?? []).flatMap((c) => c?.requests ?? [])).filter(Boolean);
  if (kept.length) {
    const sum = kept.reduce((a, u) => addUsage(a, u), null);
    return (sum.prompt_tokens ?? 0) === (usage.prompt_tokens ?? 0) && (sum.completion_tokens ?? 0) === (usage.completion_tokens ?? 0) ? kept : null;
  }
  const single = !row.harness && !row.turns?.length && !row.dialogue && !row.toolCalls?.length && !(row.rounds > 1) && row.finishReason !== "max_rounds";
  return single ? [usage] : null;
}

// A tool-loop row saved before the loop kept its usage details has them only on its rounds
// (`row.turns[].usage`): the row's own usage is the three totals, so it was priced as if no prompt
// token had been cached. The rounds summed back into one usage — only when they account for the
// row exactly (their prompt and completion tokens add up to the row's; a row with delegated
// children does not, its children's rounds are not in `turns`) and bring a detail the row lacks.
// Null otherwise: nothing to rebuild, or nothing that can be trusted.
export function usageFromTurns(row) {
  const usage = row?.usage;
  if (!usage || usage.prompt_tokens_details || usage.completion_tokens_details) return null;
  const rounds = (row.turns ?? []).map((t) => t?.usage).filter(Boolean);
  if (!rounds.some((u) => u.prompt_tokens_details || u.completion_tokens_details)) return null;
  const sum = rounds.reduce((a, u) => addUsage(a, u), null);
  return sum.prompt_tokens === (usage.prompt_tokens ?? 0) && sum.completion_tokens === (usage.completion_tokens ?? 0) ? sum : null;
}

// A saved row priced again, for a view (the row keeps the cost of its day). Two things are put right:
// the cached input a row's rounds kept and its sum lost (`usageFromTurns`), and a long prompt billed
// at the base rate because the table did not hold the tier yet. Always at the table entry the row
// was priced with, and at no other: the entry of the name the row recorded, while it still carries
// the row's date (`asOf` moves when a rate does — a price that has moved since cannot be applied
// backwards) and still gives, for the row's own usage, the input and output cost the row recorded:
// an entry edited in place without its date is not the row's either.
//
// A row saved before tiers existed says so by having no `cost.tiers`: what it paid is reproduced at
// the entry's base rates, and the tiers are then read for it. They may be, because the date says
// they stood that day — writing down a tier that already stood on the asOf day leaves asOf alone,
// a tier the provider adds or moves is a rate change and moves it. A row that records its tiers is
// reproduced with them, and has nothing about them to put right.
//
// → { usage, cost, rebuilt, tiered }: which of the two it was (neither, for a row that is only found
// to be one that may be understated) — or null when there is nothing to say.
const sameUsd = (a, b) => Math.abs(a - b) <= 1e-12 + 1e-9 * Math.abs(b);
export function repricedCost(row, { entries = loadPrices().entries } = {}) {
  const paid = row?.cost;
  const price = paid?.price ? entries[paid.price] : null;
  if (!row?.usage || !price || (price.asOf ?? null) !== (paid.asOf ?? null)) return null;
  const requests = requestsOf(row);
  const untiered = !paid.tiers;
  const then = costOf(row.usage, untiered ? { ...price, tiers: null } : price, { requests });
  // A row that kept its parts is held to both; one that kept only the total, to the total.
  const parts = typeof paid.input === "number" && typeof paid.output === "number";
  if (parts ? !sameUsd(then.input, paid.input) || !sameUsd(then.output, paid.output) : !sameUsd(then.usd, paid.usd ?? NaN)) return null;
  const usage = usageFromTurns(row);
  const cost = costOf(usage ?? row.usage, price, { requests });
  const tiered = untiered && (cost.tiers ?? []).some((t) => t.rule !== "base");
  return usage || tiered || (untiered && cost.mayBeUnderstated) ? { usage: usage ?? row.usage, cost, rebuilt: !!usage, tiered } : null;
}

// What the runner takes: (client, usage) → the row's cost record, or null when unpriced. `row` is
// the trial the usage came from, read for its requests; without it a tiered entry has only the sum.
export function pricingFor({ entries = loadPrices().entries } = {}) {
  return (client, usage, { model = null, row = null } = {}) => {
    const price = priceFor(client?.name ?? client, { model: model ?? client?.model ?? null, entries });
    if (!price) return null;
    return costOf(usage, price, { requests: price.tiers ? requestsOf(row) : null }) ?? { usd: 0, input: 0, output: 0, cachedTokens: 0, currency: price.currency, asOf: price.asOf, price: price.id, unpriced: "no usage" };
  };
}

// Dollars: cents above a dollar, otherwise up to five decimals with the trailing zeros dropped.
export const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v >= 1 ? `$${v.toFixed(2)}` : v === 0 ? "$0" : `$${parseFloat(v.toFixed(5))}`);

// A rule in words: "over 100000" → "over 100,000 prompt tokens", "from 200000" → "200,000 prompt tokens or more", "past 1000" → "past 1,000 prompt tokens".
const grouped = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
const ruleInWords = (rule) => { const [side, n] = String(rule).split(" "); return side === "from" ? `${grouped(n)} prompt tokens or more` : `${side} ${grouped(n)} prompt tokens`; };

// An amount of a cap or against one, in the currency of the entries: to the cent at least, and as far
// as five decimals, since a queue reads what is left of a cap from it.
export const money = (v, currency = "USD") => { const n = v.toFixed(5).replace(/0{1,3}$/, ""); return currency === "USD" ? `$${n}` : `${n} ${currency}`; };

const isFree = (e) => !e.input && !e.output && !e.cachedInput;

// What a finished row cost a cap, as a cost record. The price the row was given, or — where it was given
// none — its tokens at `entry`, its client's own, request by request where the entry has tiers: an
// arm's row is priced by the model it was routed to, and a dated or fallback id the table does not
// list would otherwise spend unseen. Null when it cannot be told: no usage came back, or a total that
// does not say what was read and what was written (Thoth's), which `costOf` makes nothing of. A client
// priced at 0 costs nothing, whatever became of the trial.
function costIn(row, entry) {
  const { cost, usage } = row ?? {};
  const given = cost && !cost.unpriced && Number.isFinite(cost.usd) ? cost : null;
  if (given?.usd > 0) return given;
  if (entry && isFree(entry)) return { usd: 0 };
  if (usage && entry && ![usage.prompt_tokens, usage.completion_tokens].some(Number.isFinite)) return null;
  return given ?? costOf(usage, entry, { requests: entry?.tiers ? requestsOf(row) : null });
}

/**
 * What a run may cost (--max-cost), kept beside the trials: `runMatrix` and `runGauge` ask `may()`
 * before each trial and report `begin()` and `end(row)`. `may()` is no once the finished rows have
 * cost the amount, and already when the trials in flight and this one, each at the price of the
 * dearest so far, would pass it. A trial in flight is never cut, so a run can still end over the cap,
 * by what its last trials cost above the dearest before them. The first trial always may start: nothing
 * is known of it. Until one has shown a price, a second does not start beside it where a client costs
 * anything (`paid`): eight at once would be eight times whatever a trial turns out to be.
 * A no is for now, not for good: with trials in flight the caller asks again as each one ends, and
 * stops when there are none left to wait for. `entryOf` gives a client's price entry by its name, for
 * a row that came without a price (`costIn`).
 */
export function costCap(max, { currency = "USD", paid = true, entryOf = () => null } = {}) {
  const over = max * (1 + 1e-9); // three trials of 0.1 are 0.3, whatever a double makes of it
  let spent = 0, dearest = 0, inFlight = 0, unseen = 0, understated = 0;
  return {
    max, currency,
    may() {
      if (spent >= max || spent + (inFlight + 1) * dearest > over) return false;
      return !(paid && !dearest && inFlight);
    },
    begin() { inFlight += 1; },
    end(row) {
      inFlight -= 1;
      const cost = costIn(row, entryOf(row?.client));
      if (cost === null) { unseen += 1; return; }
      spent += cost.usd;
      dearest = Math.max(dearest, cost.usd);
      if (cost.mayBeUnderstated) understated += 1;
    },
    /**
     * For the run's record: what its rows cost, in which currency, how many rows gave no usage to price
     * and — where there are any — how many are in the amount at a rate that may be too low (`mayBeUnderstated`).
     */
    spent: () => ({ amount: spent, currency, unseen, ...(understated ? { understated } : {}) }),
    dearest: () => dearest,
  };
}

/**
 * The cap of a run over these clients. Throws, naming them, when one has no entry in the price table
 * (its trials would cost nothing here and money there), or when two are priced in different
 * currencies: the cap is one amount. A client priced at 0 spends nothing in any currency. `as` is what
 * the person who gave it calls it: the flag, or the page's field.
 */
export function costCapFor(max, clients, { table = loadPrices(), as = "--max-cost" } = {}) {
  const rates = (e) => [e.input, e.output, e.cachedInput ?? 0];
  const priced = (clients ?? []).map((c) => ({ name: c.name, entry: priceFor(c.name, { model: c.model ?? null, entries: table.entries }) }));
  const without = priced.filter((p) => !p.entry || rates(p.entry).some((r) => !Number.isFinite(r))).map((p) => p.name);
  if (without.length) throw new Error(`${as} cannot hold for ${without.join(", ")}: no price in ${table.file} — add an entry, or run without the cap`);
  const paid = priced.filter((p) => !isFree(p.entry));
  const currencies = [...new Set(paid.map((p) => p.entry.currency))];
  if (currencies.length > 1) throw new Error(`${as} is one amount in one currency, and these clients are priced in ${currencies.length}: ${paid.map((p) => `${p.name} in ${p.entry.currency}`).join(", ")}`);
  const entries = new Map(priced.map((p) => [p.name, p.entry]));
  return costCap(max, { currency: currencies[0] ?? "USD", paid: paid.length > 0, entryOf: (name) => entries.get(name) ?? null });
}

/** "$4.98 of $5.00 spent": a cap's amount against what its run recorded (`run.spent`, or `cap.spent()`). */
export const describeSpent = (max, spent) => `${money(spent.amount, spent.currency)} of ${money(max, spent.currency)} spent`;

/** What that amount does not hold, for a saved run: " (2 trials gave no usage to price; 1 may have cost more: …)", or "". */
export function describeUncounted({ unseen = 0, understated = 0 } = {}) {
  const parts = [unseen ? `${unseen} trial(s) gave no usage to price` : "", understated ? `${understated} trial(s) may have cost more: long prompts, requests not kept apart` : ""].filter(Boolean);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

/** The same of a cap that ended a run, with why, where that was short of its amount: "$3.50 of $6.00 spent, and another trial as dear as the dearest so far ($3.00) would pass it". */
export function describeReached(cap) {
  const spent = cap.spent();
  const short = !cap.may() && spent.amount < cap.max && money(spent.amount) !== money(cap.max);
  return `${describeSpent(cap.max, spent)}${short ? `, and another trial as dear as the dearest so far (${money(cap.dearest(), cap.currency)}) would pass it` : ""}`;
}

/**
 * The closing lines of a run under a cap: what it spent (with `reached`, what the cap ended), and
 * what that amount does not hold. A run that ended for another reason — an outage, a Ctrl-C — with no
 * room left for a further trial (`cutShort`) has reached its cap all the same: a second pass would
 * start past it. The first line is the one a queue reads (queue.js): `cost cap: <amount> of <amount>
 * spent`, and ` — reached: ` after it.
 */
export function describeCap(cap, { reached: ended = null, cutShort = false, judge = null } = {}) {
  const spent = cap.spent(), { unseen, understated } = spent;
  const reached = ended ?? (cutShort && !cap.may() ? "no further trial fits under it" : null);
  return [
    `cost cap: ${reached ? `${describeReached(cap)} — reached: ${reached}` : describeSpent(cap.max, spent)}`,
    `  the cap does not see a judge's calls${judge ? ` (this run's judge is ${judge})` : ""}, the preflight's pings, or a trial that ended without its usage${unseen ? ` (${unseen} here: an error, a timeout or a reply without its token counts, which the provider may bill all the same)` : ""}${understated ? `; ${understated} trial(s) are in the amount at the base rate and may have cost more: a long prompt has a dearer one, and they do not keep their requests apart` : ""}`,
  ];
}

export function describePrice(e) {
  if (!e) return "no price";
  const rates = (r, out = true) => `$${r.input}/M in${(r.cachedInput ?? null) !== null ? ` ($${r.cachedInput} cached)` : ""}${out ? `, $${r.output}/M out` : ""}`;
  const tiers = (e.tiers ?? []).map((t) => `; ${ruleInWords(t.rule)}: ${rates(t, t.bills === "request")}, for ${t.bills === "request" ? "the whole request" : "those tokens only"}`).join("");
  return `${e.id}: ${rates(e)}${tiers}${e.asOf ? `, as of ${e.asOf}` : ""}${e.checked && e.checked !== e.asOf ? `, checked ${e.checked}` : ""}${e.note ? ` — ${e.note}` : ""}`;
}

/** How a tiered price fell on one row, for its timeline; "" when the base rates billed it and nothing is in doubt. */
export function describeTiers(cost) {
  if (cost?.mayBeUnderstated) return "at the base rate, which may be too little: the row does not keep its requests apart, and one of them may have been long enough for the dearer rate";
  const long = (cost?.tiers ?? []).filter((t) => t.rule !== "base");
  if (!long.length) return "";
  const base = cost.tiers.find((t) => t.rule === "base")?.requests ?? 0;
  const count = (n) => `${n} request${n === 1 ? "" : "s"}`;
  // An "excess" rule bills part of a request the base rate bills too: its count is among the base's, not beside it.
  if (long[0].rule.startsWith("past ")) return [`${count(base)} at the base rate`, ...long.map((t) => `in ${t.requests} of them the prompt tokens past ${grouped(t.rule.slice(5))} at another rate`)].join(", ");
  return [...long.map((t) => `${count(t.requests)} at the rate for ${ruleInWords(t.rule)}`), ...(base ? [`${count(base)} at the base rate`] : [])].join(", ");
}

/** The note beside a total that holds such rows, or "" when none. */
export const describeUnderstated = (n) => (n ? `  (${n} may be understated: long prompts, requests not kept apart)` : "");
