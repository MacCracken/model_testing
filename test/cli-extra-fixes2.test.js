// `cli card` and `cli failures` over saved runs: a run is read together with its fills, and an
// argument that matches nothing is an error, not an empty answer. The run files are written to a
// scratch directory the commands are pointed at; nothing here reads the results directory, a
// provider or a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { savedRowsOf, cardCommand, failuresCommand } from "../src/cli-extra.js";

const C = "local:ckpt-2";
const row = (over) => ({ task: "wordmath4", client: C, model: "ckpt-2", mode: "harness", index: 1, seed: 11, seeded: true, correct: true, reason: "answer 7 is right", answerText: "{\"answer\":7}", structured: { answer: 7 }, schemaValid: true, toolCalls: [{ name: "calc" }], toolUseOk: true, canon: "7", baseClient: null, latencyMs: 900, startedAt: "2026-12-01T10:00:00.000Z", ...over });
const lost = (over) => row({ correct: false, reason: "exception", answerText: null, structured: null, schemaValid: null, toolCalls: [], toolUseOk: null, canon: null, error: `${C}: fetch failed`, errorKind: "transport", errorSource: "endpoint", ...over });
const run = (id, rows, over = {}) => ({ id, createdAt: `2026-12-${id.slice(1).padStart(2, "0")}T00:00:00.000Z`, status: "done", source: "cli", config: { tasks: [...new Set(rows.map((r) => r.task))], modes: ["harness"], clients: [...new Set(rows.map((r) => r.client))], count: 4 }, rows, ...over });

function scratch(runs) {
  const dir = mkdtempSync(join(tmpdir(), "bench-card-"));
  for (const r of runs) writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r));
  writeFileSync(join(dir, "broken.json"), "{ not json");
  const said = { out: [], err: [] };
  return { dir, said, io: { dir, log: (m) => said.out.push(String(m)), error: (m) => said.err.push(String(m)), now: new Date("2026-12-23T00:00:00Z") }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// R1: the base and its @abstain variant on four trials; the base lost trials 3 and 4 to the
// endpoint. R2 fills trial 3, R3 — a fill of the fill — fills trial 4 after losing it once more.
const V = `${C}@abstain`;
const variant = (i) => row({ client: V, baseClient: C, index: i, seed: i, correct: i !== 2, reason: i === 2 ? "fabricated an answer — a quantity was missing" : "right", abstain: { how: "half", applied: true, unanswerable: i % 2 === 0, abstention: i === 2 ? "fabricated" : i === 4 ? "abstained" : "answered" } });
const R1 = run("r1", [row({ index: 1, seed: 1 }), row({ index: 2, seed: 2 }), lost({ index: 3, seed: 3 }), lost({ index: 4, seed: 4 }), ...[1, 2, 3, 4].map(variant)]);
const R2 = run("r2", [row({ index: 3, seed: 3, startedAt: "2026-12-02T10:00:00.000Z" }), lost({ index: 4, seed: 4 })], { parent: { id: "r1", kind: "fill" } });
const R3 = run("r3", [row({ index: 4, seed: 4, correct: false, reason: "answered 6, expected 7", startedAt: "2026-12-03T10:00:00.000Z" })], { parent: { id: "r2", kind: "fill" } });
// A fill whose parent's file is gone is all that is left of that measurement; a replay is a run of its own.
const R4 = run("r4", [row({ index: 1, seed: 41 })], { parent: { id: "gone", kind: "fill" } });
const R5 = run("r5", [row({ index: 1, seed: 1, mode: "noHarness", toolCalls: [], startedAt: "2026-12-05T10:00:00.000Z" })], { parent: { id: "r1", kind: "replay" } });

test("savedRowsOf reads a run together with its fills: one row a trial, under the id of the run the fills belong to", () => {
  const s = scratch([R1, R2, R3, R4, R5]);
  try {
    const { rows, runs } = savedRowsOf([C], { dir: s.dir });
    assert.equal(runs, 3, "r1 with its two fills, the orphaned fill, the replay");
    const base = rows.filter((r) => r.client === C && r.mode === "harness" && r.runId === "r1");
    assert.deepEqual(base.map((r) => [r.index, !!r.error, r.correct]), [[1, false, true], [2, false, true], [3, false, true], [4, false, false]], "each hole is the scored row a fill has for it");
    assert.equal(rows.filter((r) => r.error).length, 0, "a hole a fill closed is not an error row beside a scored one");
    assert.deepEqual([...new Set(rows.map((r) => r.runId))].sort(), ["r1", "r4", "r5"]);
    assert.equal(rows.length, 4 + 4 + 1 + 1);
  } finally { s.done(); }
});

test("cli card: a closed hole is no lost row, and a treated trial still pairs with the base row a fill supplied", async () => {
  const s = scratch([R1, R2, R3]);
  try {
    assert.equal(await cardCommand([C], s.io), 0);
    const md = s.said.out.join("\n");
    assert.match(md, /4 scored trials over 1 run, /);
    assert.doesNotMatch(md, /lost to errors|\d+ infra|\d+ timed out/);
    assert.match(md, /\*\*harness: 75%\*\* \[[^\]]+\] over 4 trials/);
    assert.match(md, /\| harness \| 1\/4 · 25% \|/);
    assert.match(md, /\| abstain \| 75% → 75% \| 0 pp \([^|]*4 vs 4 trials\) \| paired 4: 1 up · 1 down[^|]* · in 1 run \|/);
    // The coverage is about the registered tasks: a level only a gauge would mint is not listed.
    assert.match(md, /No scored harness row for: [^\n]*\bwordmath6\b/);
    assert.doesNotMatch(md.split("\n").find((l) => l.startsWith("No scored harness row for")), /wordmath9|wordmath5\b/);
  } finally { s.done(); }
});

test("cli card: an effort is measured against trials at another one, not against the same request under the client's plain name", async () => {
  // Four trials under --effort none, the same four of @effort:none in a run of their own, and later two with nothing said.
  const under = (id, over, params, n = 4) => run(id, Array.from({ length: n }, (_, i) => row({ index: i + 1, seed: i + 1, ...over })), { config: { ...R1.config, modelParams: params } });
  const flag = under("r1", {}, { effort: "none" }), named = under("r2", { client: `${C}@effort:none`, baseClient: C, effort: { how: "none", applied: true } }, {}), plain = under("r3", { correct: false }, {}, 2);
  for (const [runs, line] of [[[flag, named], /\| effort:none \| — \| — \| nothing to compare: 4 treated trials with no plain trial of the same instance left out \|/], [[plain, flag, named], /\| effort:none \| 0% → 100% \|.*paired 2: 2 up · 0 down/]]) {
    const s = scratch(runs);
    try { assert.equal(await cardCommand([C], s.io), 0); assert.match(s.said.out.join("\n"), line); } finally { s.done(); }
  }
});

test("cli card refuses what matches nothing: a mode that is none, a client or a comparison with no saved row", async () => {
  const other = "local:ckpt-1";
  const R6 = run("r6", [1, 2].map((i) => row({ client: other, model: "ckpt-1", index: i, seed: i, correct: i === 1 })).concat([1, 2].map((i) => row({ client: `${other}@abstain`, baseClient: other, model: "ckpt-1", index: i, seed: i, abstain: { how: "half", applied: true, unanswerable: false, abstention: "answered" } }))));
  const s = scratch([R1, R2, R3, R6]);
  try {
    assert.equal(await cardCommand([C, "--mode", "harnes"], s.io), 1);
    assert.match(s.said.err.at(-1), /^card: --mode takes one of noHarness, harness, schemaOnly, toolOnly, got "harnes"$/);
    assert.equal(await cardCommand([C, "--against", "local:never-run"], s.io), 1);
    assert.match(s.said.err.at(-1), /^no saved row for local:never-run — nothing to compare local:ckpt-2 with$/);
    assert.equal(await cardCommand(["local:never-run"], s.io), 1);
    assert.match(s.said.err.at(-1), /^no saved row for local:never-run — run something first/);
    assert.equal(await cardCommand([V], s.io), 1);
    assert.match(s.said.err.at(-1), /a card is of a base client, with its variants under "Under treatment": ask for local:ckpt-2$/);
    assert.equal(await cardCommand([C, other], s.io), 1);
    assert.match(s.said.err.at(-1), /^unexpected argument "local:ckpt-1" — a card is of one client/);
    assert.equal(s.said.out.length, 0, "nothing was printed as if it were the card");
    // A variant is a client to compare with: its rows are read under its base.
    const out = join(s.dir, "card.md");
    assert.equal(await cardCommand([C, "--against", `${other}@abstain`, "--out", out], s.io), 0);
    assert.match(s.said.out.at(-1), /2 instances shared with local:ckpt-1@abstain$/);
    assert.match(readFileSync(out, "utf8"), /## Against local:ckpt-1@abstain\n\n2 instances of the bench's own tasks/);
    assert.equal(await cardCommand([C, "--mode", "noHarness"], s.io), 0, "a mode with no row of the client is still a mode");
  } finally { s.done(); }
});

test("cli failures refuses a mode, a task or a client that matches nothing, and filters a run by --client", async () => {
  const s = scratch([R1, R2, R3]);
  try {
    for (const [args, why] of [
      [["--client", C, "--mode", "harnes"], /^failures: --mode takes one of noHarness, harness, schemaOnly, toolOnly, got "harnes"$/],
      [["--client", C, "--mode", "Harness"], /--mode takes one of/],
      [["--client", C, "--mode", "toolOnly"], /^failures: no toolOnly row here — the rows hold harness$/],
      [["--client", C, "--task", "nonsense"], /^failures: --task nonsense: no row of that task here — the rows hold wordmath4$/],
      [["--client", C, "--task", "wordmath4,wordmth6"], /--task wordmth6: no row of that task here/],
      [["r1", "--client", "local:other"], /^run r1 has no row of local:other — its clients: local:ckpt-2, local:ckpt-2@abstain$/],
      [["--client", "local:other"], /^no saved row for local:other$/],
      [["nope"], /^unknown run: nope$/],
      [["r1", "r2"], /^unexpected argument "r2"/],
    ]) {
      const before = s.said.out.length;
      assert.equal(await failuresCommand(args, s.io), 1, args.join(" "));
      assert.match(s.said.err.at(-1), why, args.join(" "));
      assert.equal(s.said.out.length, before, `${args.join(" ")}: no table, no "no failed trial"`);
    }
    // Over a model's saved runs the fills are read with their run: the two lost trials are not infra rows.
    assert.equal(await failuresCommand(["--client", C, "--mode", "harness", "--task", "wordmath4", "--json"], s.io), 0);
    const [v] = JSON.parse(s.said.out.at(-1));
    assert.deepEqual([v.client, v.runs, v.scored, v.modelFailed, v.byKind.infra], [C, 4, 4, 1, 0]);
    // A run by id is its own rows; --client keeps a client and its variants, or one variant by name.
    assert.equal(await failuresCommand(["r1", "--client", C, "--json"], s.io), 0);
    assert.deepEqual(JSON.parse(s.said.out.at(-1)).map((x) => [x.client, x.runs, x.byKind.infra]), [[C, 4, 2], [V, 4, 0]]);
    assert.equal(await failuresCommand(["r1", "--client", V, "--json"], s.io), 0);
    assert.deepEqual(JSON.parse(s.said.out.at(-1)).map((x) => [x.client, x.modelFailed, x.byKind.safety]), [[V, 1, 1]]);
    assert.equal(await failuresCommand(["r1"], s.io), 0);
    assert.match(s.said.out.at(-2), /local:ckpt-2\s+harness\s+0\/2 0%/);
  } finally { s.done(); }
});
