// A provider that refuses a request in the middle of its stream. The refusal arrives where an
// outage's error arrives, and was filed as one: a strike against the endpoint, and "not the model's
// doing — run them again" for a prompt that would be refused every time. The error object says which
// it is; the client reads it and writes it into the message, and the row's kind follows from there.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync(join(tmpdir(), "hb-refusals-"));
process.env.RESULTS_DIR = dir;
const { Client } = await import("../src/providers/client.js");
const { runMatrix, runTrial, errorKindOf, rowErrorKind } = await import("../src/runner.js");
const { refusalIn, failureOf, failureView, describeFailures } = await import("../src/failures.js");
const { runGauge, rereadGauge, describeGauge, notesBeside, readingMarks, walkEnded, unfinishedFamilies } = await import("../src/gauge.js");
const { holesOf, FILLABLE } = await import("../src/holes.js");
const { describeLost } = await import("../src/bench.js");
const { rowsToCsv } = await import("../src/export.js");
const { saveRun } = await import("../src/results.js");
const store = await import("../src/store.js");
after(() => { store.closeStore(); rmSync(dir, { recursive: true, force: true }); });

const URL_ = "https://api.openai.com/v1/chat/completions";
const SAID = "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting";
// The row as run 20261224T211348-b1da holds it, saved before the code was read.
const SAVED = `openai:gpt-5.4-mini: the provider reported an error mid-stream: ${SAID} — the stream from ${URL_} ended early`;
const FLAGGED = { message: SAID, type: "invalid_request_error", param: null, code: "invalid_prompt" };
const TOO_LONG = { message: "This model's maximum context length is 2048 tokens.", type: "invalid_request_error", param: "messages", code: "context_length_exceeded" };

// A route that streams a role and then the error, or answers a status with it.
const replying = (error, { status = null, wrap = (e) => ({ error: e }) } = {}) => async () => {
  const body = JSON.stringify(wrap(error));
  return status ? new Response(body, { status }) : new Response(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\ndata: ${body}\n\n`, { status: 200 });
};
const clientFor = (fetchImpl) => new Client({ name: "openai:gpt-5.4-mini", model: "gpt-5.4-mini", apiKey: "k", url: URL_, provider: "openai", fetchImpl });
const said = (error, opts) => clientFor(replying(error, opts)).chat([{ role: "user", content: "hi" }]).then(() => assert.fail("no error"), (err) => err.message);

test("a refusal inside a stream says what was refused, from the error's code; anything else is still an outage", async () => {
  const flagged = await said(FLAGGED);
  assert.equal(flagged, `openai:gpt-5.4-mini: the provider refused the prompt mid-stream (invalid_prompt): ${SAID} — the stream from ${URL_} ended early`);
  assert.equal(errorKindOf(flagged), "flagged");
  const cases = [
    [{ message: "Blocked.", code: "content_filter" }, "flagged"], // the code alone: no wording to know it by
    // The sentence alone. The saved row does not say which code it came under, and read as a refusal of the
    // request it would not be filled and would end a gauge's walk.
    [{ message: SAID, type: "invalid_request_error", code: null }, "flagged"],
    [{ message: SAID, code: 400 }, "flagged"],
    [{ message: SAID }, "flagged"],
    [TOO_LONG, "request"],
    [{ message: "the request exceeds the available context size", type: "exceed_context_size_error", code: 400 }, "request"], // llama.cpp
    [{ message: "max_tokens is too large", type: "BadRequestError", code: 400 }, "request"], // vLLM
    [{ message: "The server had an error while processing your request.", type: "server_error", code: null }, "transport"],
    [{ message: "Overloaded", type: "overloaded_error" }, "transport"],
    [{ message: "Internal", type: "invalid_request_error", code: 500 }, "transport"], // the number comes first
    [{ message: "Too many requests", type: "invalid_request_error", code: 429 }, "transport"],
    [{ message: "You exceeded your current quota", type: "invalid_request_error", code: "insufficient_quota" }, "transport"],
    [{ message: "XML syntax error on line 4: unexpected EOF", type: "invalid_request_error", code: null }, "malformed"], // the model's own failure, whatever type it is sent under
  ];
  for (const [error, kind] of cases) {
    assert.equal(errorKindOf(await said(error)), kind, JSON.stringify(error));
    // The same error as an event of its own (vLLM), or as the whole body under a 200.
    assert.equal(errorKindOf(await said(error, { wrap: (e) => ({ object: "error", ...e }) })), kind, `flat: ${JSON.stringify(error)}`);
  }
  const whole = await clientFor(async () => new Response(JSON.stringify({ error: FLAGGED }), { status: 200 })).chat([{ role: "user", content: "hi" }]).catch((err) => err.message);
  assert.match(whole, /: the provider refused the prompt \(invalid_prompt\): Invalid prompt/);
  assert.deepEqual([refusalIn(null), refusalIn("error"), refusalIn({})], [null, null, null]);
  assert.match(await said({ message: SAID }), /: the provider refused the prompt mid-stream: Invalid prompt/, "no code to name, and none is made up");
});

test("the same refusal before the stream starts, an HTTP 400, is told from a request that would be refused again", async () => {
  const flagged = await said(FLAGGED, { status: 400 });
  assert.match(flagged, /^HTTP 400 from openai:gpt-5\.4-mini: the provider refused the prompt \(invalid_prompt\): Invalid prompt/);
  assert.equal(errorKindOf(flagged), "flagged");
  const long = await said(TOO_LONG, { status: 400 });
  assert.equal(long, `HTTP 400 from openai:gpt-5.4-mini: ${TOO_LONG.message}`, "every other refusal reads as it did");
  assert.equal(errorKindOf(long), "request");
});

test("a row saved as an outage is read for what it was, in every view; a judge's flagged prompt is the judge's", () => {
  const row = (over = {}) => ({ task: "lineup6", mode: "noHarness", client: "openai:gpt-5.4-mini", index: 1, correct: false, reason: "exception", toolCalls: [], ...over });
  const saved = row({ error: SAVED, errorKind: "transport", errorSource: "endpoint", failure: { kind: "infra", detail: "transport" } });
  assert.equal(rowErrorKind(saved), "flagged");
  assert.equal(rowErrorKind(row({ error: `HTTP 400 from openai:gpt-5.4-mini: ${SAID}`, errorKind: "request" })), "flagged", "the wording, where an older row kept no code");
  assert.deepEqual(failureOf(saved), { kind: "infra", detail: "flagged" }, "outside the model's percentages, as an outage is");
  const view = failureView([saved, row({ index: 2, correct: true })]);
  assert.deepEqual([view[0].scored, view[0].modelFailed, view[0].details[0].detail], [1, 0, "flagged"]);
  assert.match(describeFailures(view)[0], /1 infra/);
  assert.match(rowsToCsv({ id: "r", rows: [saved] }).split("\n")[1], /,flagged,,/, "the kind, and no endpoint to blame");
  // It is a hole, beside an outage's and unlike a refusal; and the closing lines tell the three apart.
  const refusal = row({ index: 3, error: `HTTP 400 from openai:gpt-5.4-mini: ${TOO_LONG.message}`, errorKind: "request" });
  const run = { config: { count: 3 }, rows: [saved, row({ index: 2, correct: true }), refusal] };
  assert.ok(FILLABLE.includes("flagged"));
  assert.deepEqual(holesOf(run, { cells: [{ task: { name: "lineup6" }, mode: "noHarness", client: { name: "openai:gpt-5.4-mini" } }] }).map((h) => [h.index, h.why]), [[1, "flagged"]]);
  assert.deepEqual(describeLost(run.rows, "r-1"), ["1 trial(s) were refused by the provider, whose filter flagged the prompt: neither an outage nor the model's doing — asked again it may let the same prompt through: node src/bench.js --replay r-1 --holes"]);
  assert.match(describeLost(run.rows, "r-1", { saved: false })[0], /nor the model's doing$/);

  const judged = `judge openai:j: ${SAVED}`;
  assert.equal(errorKindOf(judged), "transport", "the judge's own trouble, filled like any of it");
  assert.deepEqual(failureOf(row({ error: judged })), { kind: "infra", detail: "judge" });
});

test("an index written before the kind was known is read again: the saved row is no outage there either", () => {
  saveRun({ id: "r-1", createdAt: "2026-12-24T21:13:48.000Z", status: "done", config: { tasks: ["lineup6"], modes: ["noHarness"], clients: ["openai:gpt-5.4-mini"], count: 1 }, rows: [{ task: "lineup6", mode: "noHarness", client: "openai:gpt-5.4-mini", index: 1, correct: false, reason: "exception", error: SAVED, errorKind: "transport" }] });
  const kinds = () => store.rawQuery("select error_kind, failure_detail from trials").map((x) => Object.values(x));
  assert.deepEqual(kinds(), [["flagged", "flagged"]]);
  store.closeStore();
  const old = new DatabaseSync(store.dbPath()); // as the bench of the day before left it
  old.exec("update trials set error_kind = 'transport', failure_detail = 'transport'; pragma user_version = 5");
  old.close();
  store.indexRuns();
  assert.deepEqual(kinds(), [["flagged", "flagged"]]);
});

test("a flagged prompt is no strike against the endpoint", async () => {
  const task = { name: "t", capabilities: [], noHarness: { prompt: "p" }, eval: { ground: 1, scoreNoHarness: () => ({ correct: true, reason: "ok" }) } };
  let asked = 0;
  const go = (client) => runMatrix({ tasks: [task], modes: ["noHarness"], clients: [client], count: 5, instanceSeed: 1, checkClient: async () => { asked++; return { ok: false, note: "down" }; }, breaker: { waitsMs: [] } });
  const r = await go(clientFor(replying(FLAGGED)));
  assert.deepEqual([r.rows.length, r.partial, r.skipped, asked], [5, false, [], 0], "five in a row, and nobody asked whether it is up");
  assert.deepEqual([r.rows[0].errorKind, r.rows[0].errorSource, r.rows[0].failure], ["flagged", null, { kind: "infra", detail: "flagged" }]);
  const down = await go(clientFor(replying({ message: "upstream worker crashed", type: "server_error" })));
  assert.deepEqual([down.rows.length, down.partial, asked], [3, true, 1], "the same wrapper around an outage still trips it");
  assert.equal((await runTrial({ task, mode: "noHarness", client: clientFor(replying(TOO_LONG)) })).errorKind, "request");
});

// ---- the gauge ----------------------------------------------------------------------------------

const fam = { family: "f", ladder: [1, 2, 3], taskFor: (level) => ({ name: `f${level}`, noHarness: { prompt: "p" } }) };
const walk = async (reply, over = {}) => {
  const asked = [], events = [];
  const res = await runGauge({
    client: { name: "openai:m", model: "m" }, families: [fam], mode: "noHarness", instanceSeed: 7, ...over, onEvent: (ev) => { if (ev.type === "trial") events.push(ev.flagged ?? (ev.counted ? "counted" : ev.refused ? "refused" : "lost")); },
    runOne: async ({ task, index }) => { asked.push(`${task.name}#${index}`); const error = reply({ task: task.name, index, n: asked.length }); return { task: task.name, mode: "noHarness", client: "openai:m", index, correct: !error && task.name !== "f3", error: error ?? null, errorKind: error ? errorKindOf(error) : null }; },
  });
  return { ...res, asked, events, f: res.gauge.byFamily.f };
};

test("one flagged prompt does not end a gauge's walk: it is asked once more, then passed over for the level's next instance", async () => {
  const clean = await walk(() => null);
  const once = await walk(({ n }) => (n === 2 ? SAVED : null));
  assert.deepEqual([once.asked.slice(0, 3), once.events.slice(0, 3)], [["f2#1", "f2#2", "f2#2"], ["counted", "again", "counted"]]);
  assert.deepEqual([once.f.stopped, once.f.flagged, once.f.lost, once.partial, once.f.breaks], [clean.f.stopped, 1, 0, false, clean.f.breaks]);

  // An instance the filter never lets through: the walk goes on without it, on the same instances otherwise.
  const never = await walk(({ task, index }) => (task === "f2" && index === 2 ? SAVED : null));
  assert.deepEqual(never.asked.slice(0, 5), ["f2#1", "f2#2", "f2#2", "f2#3", "f3#1"]);
  assert.deepEqual([never.f.stopped, never.f.flagged, never.partial], [clean.f.stopped, 2, false]);
  assert.ok(never.f.path.every((t) => t.level !== 2 || t.index !== 2), "no verdict on it, neither a pass nor a miss");
  assert.deepEqual(never.rows.filter((r) => r.gauge.flagged).map((r) => [r.gauge.counted, r.gauge.lost, r.gauge.refused]), [[false, undefined, undefined], [false, undefined, undefined]]);
  assert.match(describeGauge(never.gauge), /\(2 flagged by the provider's filter, not counted\)/);
  assert.equal(describeGauge(rereadGauge(never.gauge, never.rows)), describeGauge(never.gauge));
});

test("a flagged reply is an answer: the outages on either side of it are not three in a row", async () => {
  const DOWN = "openai:m: fetch failed (ECONNRESET)";
  const go = (first) => walk(({ n }) => first[n - 1] ?? null);
  const between = await go([DOWN, DOWN, SAVED, DOWN, DOWN]);
  assert.deepEqual([between.f.stopped === "endpoint", between.partial, between.f.lost, between.f.flagged], [false, false, 4, 1]);
  assert.deepEqual((({ f, partial }) => [f.stopped, partial])(await go([DOWN, DOWN, DOWN])), ["endpoint", true]);
});

test("a filter that takes every prompt ends the walk under its own name, not as an outage; a refusal still ends it at once", async () => {
  const all = await walk(({ n }) => (n > 1 ? SAVED : null));
  assert.deepEqual(all.asked, ["f2#1", "f2#2", "f2#2", "f2#3", "f2#3", "f2#4", "f2#4"]);
  assert.deepEqual(all.events, ["counted", "again", "next", "again", "next", "again", "ends"]);
  assert.deepEqual([all.f.stopped, all.f.trials, all.f.flagged, all.f.refused.task, all.partial], ["flagged", 1, 6, "f2", false]);
  assert.ok(notesBeside(all.f).includes("flagged at 2 by the provider's filter, on 3 instances in a row"));
  assert.deepEqual([walkEnded(all.f), readingMarks(all.f).includes("c")], [false, true], "it says how far it got, and no more");
  assert.deepEqual(unfinishedFamilies({ config: { gauge: { families: ["f"] } }, gauge: all.gauge }), ["f"], "another walk may get through");

  const long = await walk(({ task }) => (task === "f3" ? `openai:m: the provider refused the request mid-stream (context_length_exceeded): too long — the stream from ${URL_} ended early` : null));
  assert.deepEqual([long.f.stopped, long.asked.at(-1), long.asked.filter((a) => a === "f3#1").length, long.f.refused.level], ["refused", "f3#1", 1, 3]);
});

test("cli holes lists a walk the filter ended with the line that walks it again, though its run is no outage's and is saved as done", async () => {
  const all = await walk(({ n }) => (n > 1 ? SAVED : null));
  const rows = all.rows.map((r) => ({ ...r, seed: 1 }));
  const save = (id, gauge) => saveRun({ id, createdAt: "2026-12-24T22:00:00.000Z", status: "done", config: { tasks: ["f2"], modes: ["noHarness"], clients: ["openai:m"], count: 4, instanceSeed: 7, modelParams: {}, gauge: { ...gauge.settings, families: ["f"] } }, gauge, rows });
  save("g-flagged", all.gauge);
  save("g-whole", { ...all.gauge, byFamily: { f: { ...all.f, stopped: "reversals" } } });
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const r = spawnSync(process.execPath, [cli, "holes", "--client", "openai:m", "--task", "health", "--json"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, BENCH_ENV_FILE: "", RESULTS_DIR: dir } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).walks, [{ id: "g-flagged", status: "done", unfinished: ["f"], command: "node src/cli.js gauge openai:m --families f --mode noHarness --instance-seed 7 --trials 16" }]);
});
