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

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addUsage } from "./usage.js";

const DEFAULT_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "models", "prices.json");
let cache = null;

export function pricesFile() {
  return process.env.PRICES_FILE ?? DEFAULT_FILE;
}

export function loadPrices({ force = false } = {}) {
  if (cache && !force) return cache;
  const file = pricesFile();
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (err) { throw new Error(`price table ${file} is not valid JSON: ${err.message}`); }
  }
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

// The cost of one row's usage at a price: cached prompt tokens at the cached rate when the table
// has one, the rest at the input rate, completions at the output rate.
export function costOf(usage, price) {
  if (!usage || !price) return null;
  const prompt = usage.prompt_tokens ?? 0;
  const cached = Math.min(prompt, usage.prompt_tokens_details?.cached_tokens ?? 0);
  const completion = usage.completion_tokens ?? 0;
  const per = price.per || 1_000_000;
  const cachedRate = price.cachedInput ?? price.input;
  const input = ((prompt - cached) * price.input + cached * cachedRate) / per;
  const output = (completion * price.output) / per;
  return { usd: input + output, input, output, cachedTokens: cached, currency: price.currency, asOf: price.asOf, price: price.id };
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

// That row priced again with its rounds' details, for a view (a saved row keeps the cost of its
// day): at the table entry the row was priced with, and at no other. That is the entry of the name
// the row recorded while it still carries the row's date (`asOf` moves when a rate does — a price
// that has moved since cannot be applied backwards) and still gives, for the row's own usage, the
// input and output cost the row recorded: an entry edited in place without its date is not the
// row's either. → { usage, cost } or null.
const sameUsd = (a, b) => Math.abs(a - b) <= 1e-12 + 1e-9 * Math.abs(b);
export function repricedCost(row, { entries = loadPrices().entries } = {}) {
  const usage = usageFromTurns(row);
  const price = row?.cost?.price ? entries[row.cost.price] : null;
  if (!usage || !price || (price.asOf ?? null) !== (row.cost.asOf ?? null)) return null;
  const then = costOf(row.usage, price), paid = row.cost;
  // A row that kept its parts is held to both; one that kept only the total, to the total.
  const parts = typeof paid.input === "number" && typeof paid.output === "number";
  if (parts ? !sameUsd(then.input, paid.input) || !sameUsd(then.output, paid.output) : !sameUsd(then.usd, paid.usd ?? NaN)) return null;
  const c = costOf(usage, price);
  return { usage, cost: { usd: c.usd, input: c.input, output: c.output, cachedTokens: c.cachedTokens, currency: c.currency, asOf: c.asOf, price: c.price } };
}

// What the runner takes: (client, usage) → the row's cost record, or null when unpriced.
export function pricingFor({ entries = loadPrices().entries } = {}) {
  return (client, usage, { model = null } = {}) => {
    const price = priceFor(client?.name ?? client, { model: model ?? client?.model ?? null, entries });
    if (!price) return null;
    const c = costOf(usage, price);
    return c ? { usd: c.usd, input: c.input, output: c.output, cachedTokens: c.cachedTokens, currency: c.currency, asOf: c.asOf, price: c.price } : { usd: 0, input: 0, output: 0, cachedTokens: 0, currency: price.currency, asOf: price.asOf, price: price.id, unpriced: "no usage" };
  };
}

// Dollars: cents above a dollar, otherwise up to five decimals with the trailing zeros dropped.
export const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v >= 1 ? `$${v.toFixed(2)}` : v === 0 ? "$0" : `$${parseFloat(v.toFixed(5))}`);

export function describePrice(e) {
  if (!e) return "no price";
  return `${e.id}: $${e.input}/M in${e.cachedInput !== null ? ` ($${e.cachedInput} cached)` : ""}, $${e.output}/M out${e.asOf ? `, as of ${e.asOf}` : ""}${e.checked && e.checked !== e.asOf ? `, checked ${e.checked}` : ""}${e.note ? ` — ${e.note}` : ""}`;
}
