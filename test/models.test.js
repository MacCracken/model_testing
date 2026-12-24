// The model registry: what the bench offers by default, what it refuses, and what it knows about
// each model on the one route it speaks. These pin the upkeep rules, not the ids of the day — an
// id may change with the next provider release; a default that is on the retired list may not.
import { test } from "node:test";
import assert from "node:assert/strict";

// No key of the developer's shell reaches a provider from here: every listing below is a stub.
process.env.BENCH_ENV_FILE = ""; // and no .env of the checkout's either
for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY"]) delete process.env[k];
process.env.OLLAMA_BASE_URL = "http://127.0.0.1:9/v1";
const { PROVIDERS, MODEL_LABELS, MODEL_NOTES, RETIRED, RETIRED_SLUGS, retiredNote, modelNote, resolveClients, unresolvedClients, whyUnresolved, describeProviders, probeLocalModels, offeredModels, listsModel, labelModel, forgetHostedListings, registerLocalEndpoints, parseLocalEndpoints, HOSTED_LIST_TTL_MS, HOSTED_RETRY_MS } = await import("../src/providers/index.js");
const { priceFor, loadPrices } = await import("../src/prices.js");
const { listedAs } = await import("../src/probe.js");

const hosted = Object.entries(PROVIDERS).filter(([, c]) => !c.harness && !c.local && !c.endpoint);

test("no provider offers a model its own retired list names, and every retired id says what to use instead", () => {
  for (const [name, cfg] of Object.entries(PROVIDERS)) {
    for (const model of cfg.models) assert.equal(retiredNote(`${name}:${model}`), null, `${name}:${model} is offered and retired`);
  }
  for (const [id, why] of Object.entries(RETIRED)) {
    assert.match(id, /^[a-z]+:.+/, id);
    assert.ok(PROVIDERS[id.split(":")[0]], `${id} names a provider`);
    assert.match(why, /\d{4}-\d{2}-\d{2}|retired by/, `${id} says when`);
    assert.match(why, /use |name |replacement/, `${id} says what to run instead`);
  }
  assert.equal(retiredNote("gemini:gemini-2.5-pro@abstain"), RETIRED["gemini:gemini-2.5-pro"], "a variant is its base client");
  assert.equal(retiredNote("openai:gpt-5.4-mini"), null);
});

test("a retired id does not resolve — alone or in a list — and the reason is the provider's, not a missing key", () => {
  process.env.OPENAI_API_KEY = "test-key";
  try {
    assert.deepEqual(resolveClients("openai:gpt-5-mini"), []);
    assert.deepEqual(resolveClients("openai:gpt-5-mini,openai:gpt-5.4-mini").map((c) => c.name), ["openai:gpt-5.4-mini"]);
    assert.deepEqual(resolveClients("openai:gpt-5-mini@effort:low"), []);
    const [u] = unresolvedClients("openai:gpt-5-mini");
    assert.equal(u.spec, "openai:gpt-5-mini");
    assert.match(u.why, /^gpt-5-mini was retired by OpenAI on 2026-12-11/);
    // Without the key the retirement is still the news: a key would not bring the model back.
    delete process.env.OPENAI_API_KEY;
    assert.match(unresolvedClients("openai:gpt-5-mini")[0].why, /retired by OpenAI/);
    assert.match(unresolvedClients("openai:gpt-5.4-mini")[0].why, /OPENAI_API_KEY is not set/);
  } finally { delete process.env.OPENAI_API_KEY; }
});

test("every hosted default has a label and a price, and every note is about a model the bench knows", () => {
  const { entries } = loadPrices();
  for (const [name, cfg] of hosted) {
    for (const model of cfg.models) {
      assert.notEqual(labelModel(model), model, `${name}:${model} has a label`);
      const price = priceFor(`${name}:${model}`, { entries });
      assert.ok(price, `${name}:${model} has a price in models/prices.json`);
      assert.ok(price.input >= 0 && price.output >= price.input, `${name}:${model}: an output price at or above the input price`);
      assert.match(String(price.asOf), /^\d{4}-\d{2}-\d{2}$/);
      assert.match(String(price.source ?? ""), /^https:\/\//, `${name}:${model}'s price names its source`);
    }
  }
  for (const model of Object.keys(MODEL_NOTES)) assert.ok(MODEL_LABELS[model], `the note for ${model} is for a labelled model`);
  assert.match(modelNote("gpt-6-luna"), /--effort none/);
  assert.equal(modelNote("gpt-5.4-mini"), null);
  // Nothing in the price table is for an id the registry refuses.
  for (const key of Object.keys(entries)) for (const [name] of hosted) assert.equal(retiredNote(`${name}:${key}`), null, `prices.json still prices the retired ${name}:${key}`);
});

test("a route's listing is offered as chat models under the names the bench runs them by", () => {
  const listing = ["gemini-3.8-flash", "gemini-2.5-pro", "gemini-embedding-2", "gemini-3.8-flash-tts", "gemini-4-live", "gemini-3-pro-image", "lyria-4", "gemini-helium", "gemini-3.5-transcribe"];
  assert.deepEqual(offeredModels("gemini", listing), ["gemini-3.8-flash", "gemini-helium"], "no speech, image, embedding or live model, and not the id Google now answers with another model");
  assert.deepEqual(offeredModels("openai", ["gpt-6-luna", "gpt-5-mini", "text-embedding-3-small", "gpt-realtime-2", "whisper-1", "omni-moderation-latest", "gpt-5.4-mini"]), ["gpt-6-luna", "gpt-5.4-mini"]);
  // An alias is listed when a dated snapshot of it is; another model that merely starts the same is not.
  assert.equal(listsModel(["claude-haiku-4-5-20251001", "claude-opus-5-6"], "claude-haiku-4-5"), true);
  assert.equal(listsModel(["gpt-5.4-mini-2026-03-17"], "gpt-5.4-mini"), true);
  assert.equal(listsModel(["gpt-5.4-mini"], "gpt-5.4"), false);
  assert.equal(listsModel(["gpt-6-luna-healthcare"], "gpt-6-luna"), false);
  assert.equal(listsModel(["gpt-6-luna"], "gpt-6-luna"), true);
});

test("describeProviders marks a default the keyed route no longer lists, strips a `models/` prefix, and carries each model's note", async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init = {}) => {
    asked.push({ url: String(url), headers: init.headers ?? {} });
    const body = (ids) => ({ ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) });
    if (String(url).includes("api.openai.com")) return body(["gpt-6-luna", "gpt-5.4-mini", "gpt-6-sol", "text-embedding-3-small"]); // gpt-4o-mini has gone
    if (String(url).includes("api.anthropic.com")) return body(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-4-5-20251001"]);
    if (String(url).includes("generativelanguage")) return body(["models/gemini-3.8-flash", "models/gemini-2.5-pro", "models/gemini-embedding-2", "models/gemini-helium"]);
    throw new Error("fetch failed");
  };
  Object.assign(process.env, { OPENAI_API_KEY: "k1", ANTHROPIC_API_KEY: "k2", GEMINI_API_KEY: "k3" });
  forgetHostedListings();
  try {
    const all = await describeProviders();
    const by = Object.fromEntries(all.map((p) => [p.name, p]));
    // A curated list stays curated; each entry says whether the route still lists it.
    assert.deepEqual(by.openai.models.map((m) => [m.id, m.listed]), [["gpt-6-luna", true], ["gpt-5.4-mini", true], ["gpt-6-sol", true], ["gpt-4o-mini", false]]);
    assert.match(by.openai.models[0].note, /--effort none/);
    assert.ok(by.anthropic.models.every((m) => m.listed === true), "the alias claude-haiku-4-5 is listed through its dated snapshot");
    assert.equal(asked.find((a) => a.url.includes("anthropic")).headers["x-api-key"], "k2", "Anthropic's model list takes its own header");
    // A probed route's list is the route's: ids without the prefix, chat models only, nothing retired.
    assert.deepEqual(by.gemini.models.map((m) => m.id), ["gemini-3.8-flash", "gemini-helium"]);
    assert.equal(by.gemini.models[0].client, "gemini:gemini-3.8-flash");
    // A provider with no key is not asked, and says nothing about listing.
    assert.ok(by.groq.models.every((m) => m.listed === null));
    assert.equal(asked.some((a) => a.url.includes("groq")), false);
    // An arm is never asked.
    assert.ok(by["claude-code"].models.every((m) => m.listed === null));
    // The page asks for the providers every twenty seconds: a hosted route is asked once, then remembered.
    const before = asked.length;
    await describeProviders();
    assert.equal(asked.filter((a) => !a.url.includes("127.0.0.1")).length, asked.slice(0, before).filter((a) => !a.url.includes("127.0.0.1")).length, "no second request to a hosted route inside the cache window");
  } finally {
    globalThis.fetch = real;
    forgetHostedListings();
    for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) delete process.env[k];
  }
});

// A fetch that answers the model lists named, counts what it was asked, and fails everything else.
function stubListings(answer) {
  const real = globalThis.fetch, asked = [];
  globalThis.fetch = async (url, init = {}) => {
    asked.push({ url: String(url), headers: init.headers ?? {} });
    const out = await answer(String(url));
    if (!out) throw new Error("fetch failed");
    return { ok: true, status: 200, json: async () => (Array.isArray(out) ? { data: out.map((id) => ({ id })) } : out) };
  };
  return { asked, hosted: () => asked.filter((a) => !a.url.includes("127.0.0.1")).length, restore: () => { globalThis.fetch = real; forgetHostedListings(); } };
}

test("listsModel is the probe's own rule: what `cli list` and the UI call listed is what the preflight lets through", () => {
  const cases = [
    [["claude-haiku-4-5-20251001", "claude-opus-5-6"], "claude-haiku-4-5", true],
    [["claude-haiku-4-5-20251001"], "claude-haiku-4", false],
    [["gpt-5.4-mini-2026-03-17"], "gpt-5.4-mini", true],
    [["gpt-6-luna-healthcare"], "gpt-6-luna", false],
    [["models/gem"], "gem", true],          // the two spellings the probe already took
    [["foo:latest"], "foo", true],
    [["foo:9b", "food:latest"], "foo", false],
    [[], "foo", false],
  ];
  for (const [ids, model, want] of cases) {
    assert.equal(listsModel(ids, model), want, `${model} in ${JSON.stringify(ids)}`);
    assert.equal(listedAs(ids, model) !== null, want, `the probe on ${model}`);
  }
});

test("a listing that comes in pages is read to its end: an older id on page two is listed, and Anthropic is asked for a full page", async () => {
  // Anthropic's list is newest first, twenty to a page unless more are asked for, with has_more / last_id.
  const stub = stubListings((url) => {
    if (!url.includes("api.anthropic.com")) return null;
    if (url.includes("after_id=claude-fable-5-2")) return { data: [{ id: "claude-haiku-4-5-20251001" }], has_more: false, last_id: "claude-haiku-4-5-20251001" };
    return { data: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2"].map((id) => ({ id })), has_more: true, last_id: "claude-fable-5-2" };
  });
  process.env.ANTHROPIC_API_KEY = "k2";
  try {
    assert.deepEqual(await probeLocalModels({ provider: "anthropic", timeoutMs: 1000 }), ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-4-5-20251001"]);
    assert.deepEqual(stub.asked.map((a) => a.url.split("/v1/models")[1]), ["?limit=1000", "?limit=1000&after_id=claude-fable-5-2"]);
    assert.ok(stub.asked.every((a) => a.headers["x-api-key"] === "k2"), "every page with the route's own headers");
    const anthropic = (await describeProviders()).find((p) => p.name === "anthropic");
    assert.deepEqual(anthropic.models.filter((m) => m.listed !== true).map((m) => m.id), [], "claude-haiku-4-5 sits on the second page");
    // A page that fails is no listing at all — half a list would call the rest not listed.
    forgetHostedListings();
    globalThis.fetch = ((inner) => async (url, init) => { if (String(url).includes("after_id")) throw new Error("fetch failed"); return inner(url, init); })(globalThis.fetch);
    assert.equal(await probeLocalModels({ provider: "anthropic", timeoutMs: 1000 }), null);
    // A route that says has_more and takes no notice of the cursor is read once, not twenty times over.
    let same = 0;
    globalThis.fetch = async () => { same += 1; return { ok: true, status: 200, json: async () => ({ data: [{ id: "a" }, { id: "b" }], has_more: true, last_id: "b" }) }; };
    assert.deepEqual(await probeLocalModels({ provider: "anthropic", timeoutMs: 1000 }), ["a", "b"]);
    assert.equal(same, 2, "the page that brought nothing new ended it");
    // A route that says has_more forever is not followed forever.
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: `m-${Math.random()}` }], has_more: true, last_id: `c-${Math.random()}` }) });
    const endless = await probeLocalModels({ provider: "anthropic", timeoutMs: 1000 });
    assert.ok(Array.isArray(endless) && endless.length <= 50, `${endless?.length} pages read`);
  } finally { stub.restore(); delete process.env.ANTHROPIC_API_KEY; }
});

test("a model list that could not be read is not remembered as the route's answer: asked again soon, and the last good listing stands", async () => {
  let down = true;
  const stub = stubListings((url) => (url.includes("127.0.0.1") || down ? null : url.includes("generativelanguage") ? ["models/gemini-3.8-flash", "models/gemini-helium"] : ["gpt-6-luna", "gpt-5.4-mini", "gpt-6-sol"]));
  Object.assign(process.env, { OPENAI_API_KEY: "k1", GEMINI_API_KEY: "k3" });
  const t0 = Date.now();
  const at = async (ms) => { const all = await describeProviders({ now: t0 + ms }); return { gemini: all.find((p) => p.name === "gemini"), openai: all.find((p) => p.name === "openai") }; };
  try {
    // The first poll fails (a laptop waking, a slow route): nothing is known.
    let { gemini, openai } = await at(0);
    assert.equal(gemini.live, false);
    assert.ok(openai.models.every((m) => m.listed === null), "not asked is not \"not listed\"");
    assert.equal(stub.hosted(), 2);
    // The route is back. The page polls every twenty seconds: the next poll does not ask yet …
    down = false;
    ({ gemini } = await at(20_000));
    assert.equal(stub.hosted(), 2, "a failure is not asked again on every poll");
    // … the one after the back-off does, and the provider is usable again — it stayed greyed out for ten minutes.
    ({ gemini, openai } = await at(HOSTED_RETRY_MS + 1000));
    assert.equal(stub.hosted(), 4);
    assert.equal(gemini.live, true, "was false until the ten-minute window ran out");
    assert.deepEqual(gemini.models.map((m) => m.id), ["gemini-3.8-flash", "gemini-helium"]);
    assert.equal(openai.models.find((m) => m.id === "gpt-4o-mini").listed, false);
    // A good listing is kept for the window …
    await at(HOSTED_RETRY_MS + 1000 + HOSTED_LIST_TTL_MS - 1000);
    assert.equal(stub.hosted(), 4);
    // … and when the route cannot be read after it, the last good listing stands, asked again after a short wait that grows.
    down = true;
    const later = HOSTED_RETRY_MS + 1000 + HOSTED_LIST_TTL_MS + 1000;
    ({ gemini, openai } = await at(later));
    assert.equal(stub.hosted(), 6);
    assert.equal(gemini.live, true);
    assert.deepEqual(gemini.models.map((m) => m.id), ["gemini-3.8-flash", "gemini-helium"], "the earlier ids, not the fallback list");
    assert.equal(openai.models.find((m) => m.id === "gpt-4o-mini").listed, false);
    await at(later + HOSTED_RETRY_MS - 1000);
    assert.equal(stub.hosted(), 6);
    await at(later + HOSTED_RETRY_MS + 1000);
    assert.equal(stub.hosted(), 8, "asked again after the first wait");
    await at(later + 2 * HOSTED_RETRY_MS + 2000);
    assert.equal(stub.hosted(), 8, "the second wait is longer");
    await at(later + 3 * HOSTED_RETRY_MS + 2000);
    assert.equal(stub.hosted(), 10);
    // Another key is another listing: nothing of the old one is handed out.
    process.env.GEMINI_API_KEY = "k4";
    ({ gemini } = await at(later + 3 * HOSTED_RETRY_MS + 3000));
    assert.equal(gemini.live, false);
  } finally { stub.restore(); for (const k of ["OPENAI_API_KEY", "GEMINI_API_KEY"]) delete process.env[k]; }
});

test("a `models/` prefix comes off where the route adds it (Google's listing) and nowhere else: a local server's ids are its own", async () => {
  // vLLM and mlx_lm name a model by the path it was started with, and answer to no other name.
  registerLocalEndpoints(parseLocalEndpoints("pathy=http://pathy.test:8000/v1"));
  const stub = stubListings((url) => (url.includes("pathy.test") ? ["models/ckpt-1200"] : url.includes("generativelanguage") ? ["models/gemini-3.8-flash"] : null));
  process.env.GEMINI_API_KEY = "k3";
  try {
    assert.deepEqual(await probeLocalModels({ provider: "pathy" }), ["models/ckpt-1200"], "was ckpt-1200, which the server answers with a 404");
    assert.deepEqual(await probeLocalModels({ provider: "gemini" }), ["gemini-3.8-flash"]);
    const all = await describeProviders();
    assert.deepEqual(all.find((p) => p.name === "pathy").models.map((m) => m.client), ["pathy:models/ckpt-1200"]);
    assert.deepEqual(all.find((p) => p.name === "gemini").models.map((m) => m.client), ["gemini:gemini-3.8-flash"]);
    // The name typed without the prefix still passes the listing check and gets the server's own answer.
    assert.equal(listedAs(["models/ckpt-1200"], "ckpt-1200"), "models/ckpt-1200");
  } finally { stub.restore(); delete process.env.GEMINI_API_KEY; delete PROVIDERS.pathy; }
});

test("retirement is decided on the id however it is spelled: a `models/` prefix, a sibling slug the note covers — and one client's reason can be asked for", () => {
  Object.assign(process.env, { GEMINI_API_KEY: "k3", XAI_API_KEY: "k5", OPENAI_API_KEY: "k1" });
  try {
    // The probe takes the `models/` spelling as the same model, so the retired list has to as well.
    assert.equal(retiredNote("gemini:models/gemini-2.5-pro"), RETIRED["gemini:gemini-2.5-pro"]);
    assert.deepEqual(resolveClients("gemini:models/gemini-2.5-pro"), [], "resolved, and ran under an id another model answers");
    assert.match(unresolvedClients("gemini:models/gemini-2.5-pro")[0].why, /shut down by Google on 2026-12-01/);
    assert.equal(retiredNote(" gemini:gemini-2.5-pro "), RETIRED["gemini:gemini-2.5-pro"]);
    assert.equal(resolveClients("gemini:models/gemini-3.8-flash").length, 1, "a live id under the prefix still resolves");
    // "its slugs now answer as grok-4.3": the slugs, not just the two aliases.
    for (const slug of ["grok-4-0709", "grok-4-latest"]) assert.equal(retiredNote(`xai:${slug}`), RETIRED["xai:grok-4"], slug);
    for (const slug of ["grok-4-fast-reasoning", "grok-4-fast-non-reasoning"]) assert.equal(retiredNote(`xai:${slug}@effort:low`), RETIRED["xai:grok-4-fast"], slug);
    assert.deepEqual(resolveClients("xai:grok-4-0709"), []);
    assert.deepEqual(offeredModels("xai", ["grok-4.3", "grok-4.7", "grok-4-0709", "grok-4-latest", "grok-4-fast-reasoning", "grok-4-fast-non-reasoning", "grok-4"]), ["grok-4.3", "grok-4.7"]);
    for (const live of ["grok-4.3", "grok-4.7", "grok-4.3-fast"]) assert.equal(retiredNote(`xai:${live}`), null, `${live} is not a slug of grok-4`);
    for (const [slug, entry] of Object.entries(RETIRED_SLUGS)) {
      assert.ok(RETIRED[entry], `${slug} points at a retired entry`);
      assert.equal(slug.split(":")[0], entry.split(":")[0], `${slug} and ${entry} are one provider's`);
      assert.equal(RETIRED[slug], undefined, `${slug} is listed once`);
    }
    // One client that does not resolve — the judge, `cli probe`, the gauge's target — and why.
    assert.match(whyUnresolved("openai:gpt-5-mini"), /^gpt-5-mini was retired by OpenAI on 2026-12-11/, "was: unknown provider, missing key, or a harness arm");
    assert.equal(whyUnresolved("openai:gpt-5.4-mini"), null, "it resolves: nothing to say");
    assert.match(whyUnresolved("nowhere:m"), /^unknown provider "nowhere"/);
    delete process.env.OPENAI_API_KEY;
    assert.equal(whyUnresolved("openai:gpt-5.4-mini"), "OPENAI_API_KEY is not set");
    assert.equal(whyUnresolved(""), null);
  } finally { for (const k of ["GEMINI_API_KEY", "XAI_API_KEY", "OPENAI_API_KEY"]) delete process.env[k]; }
});
