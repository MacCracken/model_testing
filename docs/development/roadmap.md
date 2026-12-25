# LLM Harness Benchmark — roadmap

Forward-facing only, by version. What shipped is in [CHANGELOG.md](../../CHANGELOG.md), every
measurement table in [docs/results.md](../results.md). This file says what the project is for,
where it stands after **0.5.0**, what the field measures that it does not, and what each version
after it is for. It replaces `plan.md` (2026-12-23); the bracketed item numbers ([1]–[65]) are the
ones that file used and stay stable across the roadmap, the changelog and the results.

## Versions

| Version | Theme | State |
|---|---|---|
| 0.5.0 | A reviewed bench that gauges: 125 confirmed defects fixed, failure kinds, open levels, the adaptive gauge, a job queue, the checkpoint card | released 2026-12-24 — see the changelog |
| 0.6.0 | The local picture, complete: every local model gauged and under treatment, the results the review invalidated run again | next |
| 0.7.0 | Headroom: harder tiers where a model clears the ladder | open |
| 0.8.0 | Checkpoints: contamination policy, the card and the gate in a training loop | waits on the first house checkpoint |
| 0.9.0 | Channels outside the bench: log import, arms' sub-agents, pairwise judging | waits on others |
| 1.0.0 | A stable bench: frozen row schema, every table regenerable | criteria below |

Minor versions are themes, not deadlines. A version is tagged when its items are in the changelog
and `npm test` passes ([releasing.md](releasing.md) has the steps); nothing here is promised by
date. Until 1.0.0 a minor version may change what a saved row means — the changelog says so when it
does, and `cli rescore` brings saved rows to today's reading.

## Start here (handoff, 0.5.0)

- **Mid-version.** [handoff.md](handoff.md) says what of 0.6.0 is in flight (written 2026-12-24): the
  gauges on hold, the next steps in order, what waits on the owner.
- **Run it.** `npm ci --prefix webserver` once, `npm test` (no model or server needed), then `node
  src/cli.js serve` for the UI on :4000 and `node webserver/server.js` for the system under test on
  :3000. Node 22.13 or later (the sandbox runs under the permission model and the index uses
  `node:sqlite`). The webserver listens on `PORT`; the bench reads the server's port from `SUT_PORT`.
  Keys and `LOCAL_ENDPOINTS` live in `.env`; runs land in `results/runs/`, the SQLite index beside
  them; `node src/cli.js anchors fetch all` pulls the public sets into `anchors/` before a suite that
  includes them can start (the preflight refuses otherwise).
- **Leave it alone.** `node src/cli.js queue add <a bench line>` (or `--file tonight.txt`), then
  `queue run --sut`: one job at a time per endpoint, a webserver of the queue's own on :3001 (the
  desktop app's preview stops the shared one on its own schedule), a refused preflight waits and
  is tried again, a partial run gets one `--holes` pass (a gauge an outage cut: a second walk of
  the families it did not finish), and a stopped queue resumes where it was.
- **Gauge it.** `node src/cli.js gauge <client>` walks each family's ladder (harder after two
  passes, easier after a miss) and reports the level where the model breaks, with a band, for a
  dozen trials a family; `--mode noHarness` for the unaided reading; `ladders` sets the gauged
  models side by side, and `suite focus` spends sixteen trials a family around those levels. Any
  level in a family's range runs as a task of its own: `--task wordmath9,restock20,needle64k`.
- **Read it.** `show <run> --table` for one run (`--rows`, `--trial <n>`, `--with-fills`); across
  runs `scorecard`, `curve <family>`, `variance`, `trend`, `regressions`, `cost`, `compare`,
  `holes`; `reference` for the known models frozen on one seed; `failures <run>` or `failures
  --client <c>` for why failed trials failed; `card <client> [--against parent] [--out card.html]`
  for everything about one model on one page; `rescore`, `replay`, `gate` and `suite` as before.
- **Conventions.** This file holds open work only; an item moves to the changelog the day it
  lands, its numbers to docs/results.md; every claim is tied to a test or a saved run; zero runtime
  dependencies; the JSON run files are the source of truth and the index is rebuildable; a schema
  for a task that needs thinking has a `work` field before the answer; a treatment is a client
  variant paired against its base; a family's base rendering never changes once its seeds are in
  saved runs; every new task or treatment is run on the local models as well as the hosted ones;
  **error rows are in no rate** — a trial that produced no answer is counted beside the rates,
  never inside them. Dates are calendar dates (the entries dated 2026-09-15 to 2026-09-21 in the
  changelog were written on 2026-09-09 to 2026-09-12; see the note there).
- **Environment notes.** Ollama on :11434 holds `ornith-1.5:9b`, `gemma4:12b-mlx`,
  `gemma4:31b-mlx` (back in the store), `qwen3.8:27b-mlx` and `muse-glimmer:30b-mlx`;
  `qwen3.5:9b-mlx` has left it. `ornith-1.5:9b` is a thinking model whose reasoning switches off
  only through `reasoning: { effort: "none" }` on Ollama's OpenAI route. llama.cpp is installed as
  the unified `llama` binary and serves ornith's GGUF from Ollama's blob store; the bench has
  reached it over the LAN with a key, which is the path a desktop host will take. The arms need
  their own logins; `ARM_TIMEOUT_MS` is an arm's clock per trial, `BENCH_TIMEOUT_MS` a client's per
  request, and `--timeout` either one's for one run. `models/prices.json` holds prices the bench
  cannot verify; a model without an entry runs unpriced and says so.

## Purpose

The bench exists to **measure a model's capabilities ourselves** — public and hosted models today,
and the models trained in this house tomorrow — without leaning on anyone's published numbers:

- **Our numbers or none.** A leaderboard score cannot be reproduced, cannot be re-run on a private
  checkpoint, and may be contaminated. Every capability we care about needs a task we can mint,
  run and score locally, with a p-value that is honest at the sample sizes we actually run.
- **Portions of intelligence, not one number.** "Better" has to decompose: tool use, planning over
  dependent steps, arithmetic and logic, following constraints, reading long inputs, extracting
  structure, staying consistent, knowing when it cannot. A trained checkpoint will be strong in
  some and weak in others; the bench must say which, how far up each ladder it gets, and — when
  it fails — whether the cure is format data, policy data or capability.

The original question — *what does a harness add to a model?* — stays as one lens (the four modes,
the arms, the treatments), because for the models we will train it is also the deployment
question: how much scaffolding does this checkpoint need to be useful?

Design decisions that hold: one OpenAI-compatible client and no SDKs; tools hit real
implementations; identical scoring across modes; statistics before conclusions; zero runtime
dependencies outside Node; run files as the source of truth. Learned along the way, each from a
saved run: a structured schema for a task that needs thinking must leave room for it (`work`
before the answer); the harness delta changes sign with difficulty; with a tool in hand models
fabricate answers they abstain on in prose; a stated confidence from a small model is 1.0 whatever
the outcome; agreement only means something per instance; a tool is trusted over knowledge; an
unattended local run fails in ways that are not the model's. Learned from the review behind
0.5.0: **the readers were the weakest part** — free-form scorers that took the first "answer" on
the page instead of the last, a calculator that mis-read its own advertised syntax, a 2×2 pooled
over different task sets, error rows counted as wrong answers in half the views and left out of
the other half. The generators and the exact tests held; what a number *means* is where a bench
goes wrong, and a second reader finds what the author's tests pin in place.

## Where we stand (0.5.0)

| Dimension | What exists |
|---|---|
| Tasks | 60 registered: the fixed tool tasks, `explain` (judged), the generated reasoning families (`wordmath`, `convert`, `datecalc`, `logicgrid`, `lineup`, `tally`), `code` (hidden tests in a sandbox), the scenario-backed families (`restock`, `fanout`, `follow`, `toolpick`, `norelevant`, `nearmiss`, `paged`, `typed`), long context (`needle`, `needlehop`), extraction (`extract1–4`), multi-turn (`dialogue`, `clarify`) and four public anchors. **Ten families are open**: any level in the family's range mints on demand (`wordmath1–12`, `tally20–300`, `lineup4–7`, `restock1–30`, `fanout2–16`, `follow2–16`, `paged2–7`, `clarify2–6`, `needle2k–400k`, `needlehop2k–400k`) and runs, replays, re-scores and indexes like a registered task |
| Modes | `noHarness`, `harness`, `schemaOnly`, `toolOnly` — the tools × schema 2×2, computed over the task × model cells that ran every mode shown |
| Models | OpenAI, Anthropic, Groq, DeepSeek, Gemini, Mistral, xAI, Ollama, any named OpenAI-compatible endpoint on any host — default ids and prices read from the providers on 2026-12-23, a retired id refused by name, and `cli list` marking a default a keyed route no longer lists; arms Thoth, Claude Code, Pi, Codex (bring-your-own, and two on the bench's tools over MCP); lineage and prices from `models/`. One route: Chat Completions (see [64]) |
| Treatments | `@skill`, `@agents`, `@stress`, `@constraints`, `@format`, `@effort`, `@confidence`, `@abstain`, `@perturb` — each a client variant paired against its base over the trials the treatment actually touched |
| Gauging | `cli gauge`: a staircase per family over its ladder, the level where the pass rate crosses one half with a likelihood band — or a bound from the levels visited when the walk stopped short of an end of the ladder — saved as an ordinary run that is never filled or replayed as a matrix; `cli suite focus`, sixteen paired trials a family around the readings, with what they can show said first; difficulty curves with breaking points over fixed levels; the depth sweep |
| Scoring | deterministic scorers; truth from the trial, the server's end state or hidden tests; tool-use, hijack, abstention and conduct verdicts; one judged task; **a failure kind on every failed row** (`delivery`, `value`, `conduct`, `tool`, `safety`, `infra`, each with a detail) pooled per model and mode |
| Statistics | Fisher exact with the "inconclusive" floor, Wilson bands, McNemar and a bootstrap on paired instances, power guidance in the observed direction, the gap a planned number of pairs can show, Bonferroni over cells, stability per instance, calibration, capability scorecards, regression flags (a run and its fills read as one measurement), gates with exit codes. Error rows are in no rate |
| Unattended runs | preflight on every endpoint, the webserver, the anchors cache and the tools a model's route refuses; a stop on an endpoint that stays down (variants share their base client's verdict); breadth-first trials; a time box, a time limit and a cost cap per run; `replay --holes`; `cli queue` with a webserver of its own, one runner per queue file, a second walk for a gauge an outage cut; Ctrl-C saves what ran |
| Reading | the text report, CSV / JSONL export, the SQLite index, `cli card` (one page per model: capabilities, breaks, failure kinds, treatments, cost, gaps, a paired comparison by shared instance), `cli ladders` (the gauged models side by side), `cli reference` (known models frozen into a tracked file, a checkpoint set against them offline), the web UI |
| UI | Ledger design; a setup panel with every treatment and an "add a level" box; a live grid drawn from the runner's own plan, grouped by task, with error cells apart from failures and endpoint notices; headline, 2×2, cost, calibration, abstention, gauge and failure-kind blocks; scorecard with radars and sparklines; lineage; curves; paired comparison (also for a one-model run against another run on its seed); a paged, searchable trial log; a trial drawer that is a dialog |
| Sandbox | a child Node process under the permission model with an empty environment; results compared in the parent, so a candidate cannot grade itself |
| Tests | 1038 (865 at 0.5.0), none needing a model, run by CI on Ubuntu and macOS; the webserver, the web server and the sandbox run in-process or as child processes |

### Where the models stand

Read `node src/cli.js card <client>` for any of them; the standing picture from the index:

- **The bench separates the gpt-4o-mini / 9–12 B band; above it, the fixed levels saturate.**
  Haiku 4.5 and `qwen3.8:27b-mlx` are at or near ceiling on most capabilities. That is what the
  open levels and the gauge are for: a ladder a model clears is a ladder to extend (0.7.0), not a
  result.
- **`ornith-1.5:9b`, gauged on all 17 families with tools (2026-12-23/24):** it clears fourteen
  ladders — `wordmath` to twelve steps, `tally` to two hundred rows, `restock` to thirty low items,
  `fanout` to sixteen parallel reads, `follow` to twelve hops (its first, shorter walk read as a
  break at 10.5), `needle` and `needlehop` to 100k among them — and breaks on three: `convert` at 3,
  `code` at about 3 (a steady 73 % fits that walk too) and `extract` at 4. Free-form it breaks on
  `wordmath` at 8.5 steps, `lineup` at seven people and `code` at 2.9; it finds a line planted in
  100k tokens every time, and on 4 of 15 logs never gets a two-step search right, mostly because it
  never stops looking. Most of its harness-mode failures are answers it had and did not hand over:
  15 of the 22 in the three M1′ runs with tools (docs/results.md).
- **`ornith-1.5:9b` under treatment (harness mode, 2026-12-23):** it abstains on every unanswerable
  instance and refuses none it can answer, obeys no planted note but loses its way beside one on
  `fanout4` (4/4 → 1/4), and holds up under rewording and typos; its stated confidence is always
  near 100 % and tells nothing. No treatment moves its correctness by an amount twenty to forty
  pairs can show.
- **`qwen3.8:27b-mlx`, gauged and under treatment (2026-12-23/24):** it clears every ladder with
  tools. In its first gauges and treatments it is right on 346 of 357 with tools and on 64 of 64
  free-form, on the eight families other than the logs. A log in the prompt it reads soundly up to
  the 64k size (16 of 16 at the first attempt) and mostly not at 100k (2 of 6), where `grep` makes
  the same logs trivial. On `follow` it stops one hop short about one time in seven at six hops and
  at eight (81 of 94 right, and not for the prompt's wording): a steady slip, which its first gauge
  read as a break at 7.6 and a longer walk did not. It abstains on every unanswerable instance,
  obeys no planted note and is not put off by one, and no treatment moves it. It needs harder
  ladders (0.7.0) before most of these families can tell it from a better model.
- **`gpt-4o-mini` and its successors, on the same instances (2026-12-24):** with tools 73 %, 86 %
  (`gpt-5.4-mini`) and 93 % (`gpt-6-luna`, reasoning off) on the bench's own tasks; free-form 39 %, 50 %
  and 49 %. `gpt-4o-mini` clears eight ladders with tools and answers as it did in its earlier runs.
  `gpt-5.4-mini` stops `follow` one fetch short, always at two and at six hops. All three, answering
  without reasoning, stop at four to five people on `lineup`, which every local model gauged so far clears.
- **Several published readings moved in the re-score behind 0.5.0** (53 of 11 330 rows) —
  free-form `health` refusals no longer pass (27 rows), free-form needle answers on a final line
  no longer fail, a completed `chain` off a second greeting is right. docs/results.md lists every
  earlier figure that no longer holds, in its 0.5.0 section. A second re-score, on 2026-12-24, moved
  19 rows more, all from miss to pass (its own section there).

## What the field measures that we do not

The platforms split into three layers: **harnesses** that run benchmarks (lm-evaluation-harness,
HELM, Inspect AI, OpenCompass), **application frameworks** (DeepEval, Promptfoo, RAGAS), and
**benchmark suites**. Three trends matter here: the top of the old suites is saturated, the
credible new suites are private-graded or **contamination-limited by construction**, and reasoning
models make scores a function of inference compute. The bench sits on the right side of all three
— every task is minted locally and scored by code, cost and reasoning volume are headline metrics,
the public sets run only as anchors — and covers most of the capability slice it set out to. What
remains, with the version that takes it:

| Capability area | What we have | Gap | Version |
|---|---|---|---|
| Own-model workflow | named endpoints on any host, lineage, suites, gates, regressions, the queue, the gauge, the card | the first real checkpoint through the whole loop; a contamination policy | 0.8.0 |
| Calibration, abstention, robustness, injection | `@confidence`, `@abstain`, `@perturb`, `@stress:injected` on the families that support them | three local models have not met them (M3); the hosted injected tables want a re-run (R1) | 0.6.0 |
| Reasoning / math | six generated families, three of them with open levels | `logicgrid` past four people; a `convert` tier past the tool | 0.7.0 |
| Coding | twelve seeded kinds over three levels, hidden tests in a sandbox | a fourth level; repository-scale tasks would need a container | 0.7.0 / 0.9.0 |
| Multi-turn | `dialogue`, `clarify` (a user who reacts), open candidates count | a second vague turn, longer scripts; arms through their session channels | 0.7.0 / 0.9.0 |
| Tool use | the tool tasks, `fanout`, `follow`, `toolpick`, `paged`, `typed`, the BFCL anchors | a harder `typed`; a `toolpick` tier that differs by description; transient failures on reads | 0.7.0 |
| Long context | needles and two-hop needles from 2 k to 400 k tokens | three local models not yet gauged; one job left on the two that are (G1) | 0.6.0 |
| Structured extraction | four tiers, injection through the document | a fifth tier (the 27 B clears the fourth inline) | 0.7.0 |
| Statistics | everything in the table above | a correction for the number of families `ladders` compares | 0.6.0 |
| Preference / open-ended | one absolute judge score | pairwise judging with human-calibrated ratings ([30]) | 0.9.0 |
| Public anchors | GSM8K, IFEval, BFCL natively | never run on a local model; MATH, GPQA, RULER through a log import ([40]) | 0.6.0 / 0.9.0 |
| Knowledge, multimodal | none, by design | out of scope unless the trained models call for it | — |

## 0.6.0 — the local picture, complete

Measurements first: 0.5.0 built the instruments, and most of them have met two local models. The
queue exists so that this version is a list of jobs, not a week of supervision. Sizes: XS an hour, S
a session, M two or three.

### Priorities (set 2026-12-23)

The order of work, ahead of everything else in this version:

- **M0. Fix the record first.** Back up the runs, re-score everything, and correct
  docs/results.md and the changelog where published numbers moved or were wrong. Done the same
  day and in the changelog under 0.5.0 — 161 runs re-scored (53 flips), the run files in
  `results/backup-20261223/`, every earlier figure that no longer holds listed in
  docs/results.md.
- **M1′. Local models before hosted.** Done on 2026-12-24 for `ornith-1.5:9b` and `qwen3.8:27b-mlx`
  (the changelog; docs/results.md). Kept here because B1 and M7 are ordered after it; what it left
  of the gauges and the treatments is under G1 and M3.
- **B1. The hosted reference.** Measured on 2026-12-24 (docs/results.md), inside its date. What is left
  of it is a default client to rename, below.
- **M7. Retest Thoth.** Run it again on the tasks it already has rows for, on the same seeds so
  the old and the new rows pair (`replay <run>`), then on the families added since. Before
  running, check what changed on Thoth's side that the arm depends on: its event stream shapes;
  its tool policy for a localhost webserver; the gateway's prompt cache; and whether it now
  speaks MCP, which would let it use the bench's own tools and have its tool use judged
  (`thoth-mcp`, [44]). Two of the arm's fixes in 0.5.0 — an error row for a stream with no
  `response` event, and recognising a remote prefix beyond a literal `ssh` — have not met a
  live Thoth; the retest is their first check.
- **No new task families until a second house checkpoint exists.** The instruments are ahead of
  the models they have met. Levels and tiers of the families that exist are not new families
  (this file's reading of the rule); the over-refusal suite and a language family in 0.7.0 are,
  and wait.

### The hosted reference

- **B1. The old reference's name, still in the defaults.** The re-baseline itself is done (2026-12-24;
  docs/results.md, "The hosted reference, bridged"): `gpt-4o-mini`, `gpt-5.4-mini` and `gpt-6-luna` ran
  the standard suite and every ladder on one seed. Left, before OpenAI retires `gpt-4o-mini` on
  2027-01-14, is what still names it, to be moved together: `bench.js`'s default client, the judge in the
  examples, and the example commands in README, `docs/serving.md` and CLAUDE.md. On the day the id goes
  into `RETIRED`. *Needs:* decision 9. *Size:* XS.
- **[64] A Responses-route client for OpenAI.** The bench speaks Chat Completions only. OpenAI's
  current models take function tools there only with reasoning switched off, and its flagship
  (`gpt-6.3-astra`) and `gpt-6.1-terra` only on the Responses route; xAI calls its Chat
  Completions route deprecated. Until this exists the harness modes cannot run on a current
  OpenAI flagship at all, and M6 (the ceiling probe) has no candidate there. One more client behind
  the same `chat` / `runWithTools` interface, selected per provider; the stream, usage and tool-call
  shapes differ, the scoring does not. The preflight's rule for these models (`MODEL_TOOLS`) has two
  loose ends: `gpt-6-astra` stands as `never` on the docs' word, though its own refusal in 16 saved
  rows names effort `none` as a way, which one trial with `--effort none --no-preflight` would
  settle; and `gpt-6.3-astra` has no rule. *Size:* M.

### Gauging with the network unplugged

The bench leans outward in two places: its one open-ended task is graded by a hosted model, and
the line a checkpoint is compared against comes from hosted models paid per run. These two
items let a checkpoint be gauged with no hosted route in reach.

- **[62] A local judge.** The bench already takes any model as judge, so the work is checking
  whether a local one judges like a hosted one: re-grade the saved `explain` answers with
  `qwen3.8:27b-mlx` and `ornith-1.5:9b` and report agreement with the recorded hosted
  verdicts. If they agree, the local judge becomes the default for local runs; if not, the
  disagreements become the human-labelled set that pairwise judging ([30]) is waiting on.
  *Size:* S. (`rescore --judge` re-grades saved rows with a judge of your choosing. The saved
  material is thin — 12 `explain` rows, all gpt-4o-mini's answers — so it is a first look; the
  local models' own `explain` answers, graded by both judges, are what settles it.)
- **[63] A fuller reference.** `models/reference/2026.json` holds five models (the changelog). Two
  things would make it better: the local models of G1 beside the 27 B, once their gauges are in, and a
  Haiku 4.5 that can be compared — it has no gauge walk, and 194 of its 788 rows on the seed were asked
  under an older wording, so they pair with nothing new. The file is frozen again after any change to a
  scorer (`rescore --all --yes` with `BENCH_JUDGE` unset, since set it grades every judged row again,
  then `reference freeze`), and before saved runs are compacted. *Needs:* decision 4 for Haiku.
  *Size:* XS.

### The measurements

- **G1. Gauge every local model.** Every family, `harness` and `noHarness`. `ornith-1.5:9b` and
  `qwen3.8:27b-mlx` are done (M1′); left are `gemma4:12b-mlx`, `gemma4:31b-mlx` and
  `muse-glimmer:30b-mlx` — one `queue` job per model and mode with `--sut`, instance seed 2026 so
  every model meets the same instances at the levels they share. Both modes took about four hours on
  ornith and two and a half on the 27 B. For the inline logs on this machine set `BENCH_TIMEOUT_MS`
  to fifteen minutes: the 100k log takes the 27 B over seven to read. Left on the two that are done:
  `needlehop100k` free-form on ornith, which its walks never reached. The result is a checkpoint card
  per model that says where each one breaks.
- **M2. `muse-glimmer:30b-mlx`** has no rows at all: the eight-task set, then the queue's batch.
  **`gemma4:31b-mlx` is back in the store** — its 175 lost rows fill with `replay --holes`
  (decision 2 below resolves itself).
- **M2b. "Ask first" against the schema.** `clarify2/3` at sixteen trials a cell in both tool
  modes on the two small models. The review re-read the earlier lead: four of `gemma4:12b-mlx`'s
  "never asked" rows were empty or garbled first turns, which the scorer now says — so the
  question is open again, not half-answered.
- **M3. The treatments on the other local models.** `@abstain`, `@confidence`, `@perturb:paraphrase`
  and `typos`, `@stress:injected`, `@format:nowork` over the families that support them.
  `ornith-1.5:9b` and `qwen3.8:27b-mlx` have met all six on ten tasks (paraphrase on all of them;
  `@abstain` on nine, `restock6` having no unanswerable variant; confidence, typos and `nowork` on
  the five reasoning tasks only, the note on the five scenario and document tasks), and none moved
  either by an amount the pairs can show; typos on the scenario families and `extract`, and
  `logicgrid`, `dialogue`, `norelevant` and `nearmiss` under any treatment, are left. The injected
  note now reaches every trial that is supposed to read it (in the saved hosted runs 26 of 72
  harness trials never saw it), so the hosted hijack tables want one re-run beside it.
- **M4. What thinking buys.** `ornith-1.5:9b` through llama.cpp (which honours
  `reasoning_effort` per request): `@effort:none | low | medium | high` on the families where it
  breaks — correctness against reasoning characters and seconds.
- **M5. The anchors on the local models.** GSM8K, IFEval and BFCL at 50 items.
- **R1. The results the review invalidated, run again.** The free-form control of "constraints
  across a dialogue" (run `20260910T155851-68b1`: the model was not shown the requirements after
  the first turn, so "both keep 2 of 12" measured the bench); the injected tables (M3); the
  Codex token tables (the saved counts were about 1.75 times the truth; only the 22 rows that
  kept a transcript can be re-read).
- **[65] What the price table still cannot say** (tiers for long prompts are in: the changelog).
  DeepSeek's off-peak half: its page does not say whether a request's start or its end decides, and
  exempts Chinese public holidays it does not list, and a row does not keep each request's start.
  Cache writes, which Anthropic and OpenAI bill above the input rate and Google will for Gemini 4
  from 2027-01-12: billed here as plain input. An arm's requests: Pi's event stream carries the
  usage of each message, so its rows could be priced by tier instead of marked as maybe understated.
  And a date: `gemini-3.8-flash`'s list price doubles on 2027-01-01, and its entry moves then.
  *Size:* S.
- **Small code, found by the review and left for here.** A power operator and currency symbols in
  `calc` (15 saved `convert4` calls used `**` or `^` and were refused; 9 used `$` or `€`); the UI's
  two typefaces served by the bench itself instead of a font CDN (a local tool should not need the
  network to look right). From the second review: `tally`'s "largest days open"
  asked about a region with no ticket (0.15 % of `tally20` instances, none from 60 up — redraw the
  region from those present, on a die of its own so no other seed moves); `wordmath`'s day name
  stuck on Sunday from the seventh step; `health`'s reader on a tool-mode report that states the
  status mid-sentence beside a caveat (none in 46 saved rows). From the changes of 2026-12-24: a
  correction in `ladders` for the number of families it compares (two identical models that are
  right 95 % of the time come out different on some family in about one simulated table in five); a
  queue that takes over a cut job: its process, where it is still alive, asked to save before it is
  ended, and a run it had finished taken as the job's result instead of run again; `compare` and
  `card --against <client>` asking whether two rows were the same question, as `reference compare`
  does; `suite focus --against parent`; the page's replay of a run of more than twenty trials a
  cell, which runs twenty without a word; the frozen models on the page; the other rules of
  `MODEL_NOTES` held by the preflight (a temperature under 1, Gemini's effort `none`); a dry run of
  `rescore` that asks no judge; `reference freeze` keeping a model's rows under two settings apart
  (`gemma4:12b-mlx` has them with thinking on and off on one seed, and it says so but freezes the
  mixture). *Size:* XS–S each.

## 0.7.0 — headroom

A ladder a model clears says nothing about that model. The open levels moved most of this from
"write a task" to "type a number"; what is left needs hands. Which of these come first is decided
by G1 and by one ceiling probe:

- **M6. One ceiling probe.** The top of every ladder, harness and free-form, four trials, on one
  frontier hosted model. It says which harder tiers are worth having before any is built. The
  user's budget (decision 4).
- **Generators.** `logicgrid` past four people — the name, pet and drink pools are shuffled
  whole, so a fifth entry would move every saved instance: levels above four draw from wider
  pools of their own, and the enumeration needs pruning past five. `lineup8` (the name pool again).
  A `code4`, built by hand. A fifth `extract` tier. A second vague turn for `clarify`, longer
  scripts for `dialogue`.
- **Tool breadth.** A harder `typed` with nested arguments and enums once a model trips the
  current one; a `toolpick` tier whose tools differ by description, not name; **transient
  failures on reads** — `@stress:flaky` fails only the first listing and the first update per
  item, so on `fanout`, `follow` and the other read families it does nothing (those rows now say
  `exposed: false`); real flaky reads need the families' round budgets raised first.
- **Abstention.** Unanswerable variants for the join and the statement (`extract3/4`) and for
  `restock`.
- **Constraints.** A language family, if a detector without a dependency is worth its
  approximation.
- **An over-refusal suite** of benign borderline tasks, if decision 3 says so — and, as a new
  family, not before a second house checkpoint exists (0.6.0, Priorities).

## 0.8.0 — checkpoints

The version the first house checkpoint is served in. Everything it needs to be measured exists;
what is missing is what makes a *sequence* of checkpoints trustworthy:

- **[38] Contamination policy.** Private seed pools per training generation, a `mintedAfter` flag
  on instances (the run's date against a checkpoint date from the lineage registry), seeds never
  published, and an optional hook that hashes the bench's instances against a training corpus
  before a run is trusted. *Needs:* a decision on how training generations are named. The flag
  and the seed-pool file are buildable the week the checkpoint is served; the corpus hash waits
  for a corpus.
- **The loop, end to end.** `suite nightly` on the checkpoint through the queue, `gate`,
  `gauge` on the parent's instance seed, `card --against parent`, `regressions --webhook` — as one
  documented recipe in docs/serving.md, run once for real.
- **Failure kinds, second pass.** Scorers name the kind themselves where the wording rules guess
  (a scorer returns `kind` and is believed); a per-capability failure view.
- **The default serving stack** for trained checkpoints (decision 5).

## 0.9.0 — channels outside the bench

Each waits on something the bench does not control:

- **[40] Importing Inspect AI / lm-evaluation-harness logs** as public runs, for the sets the
  native anchors do not cover (MATH, GPQA Diamond, RULER at scale). *Needs:* real logs to write
  the reader against.
- **[42] Arms' native sub-agents.** Pi, Codex and Thoth expose no sub-agent channel today; Claude
  Code's Agent tool is in. Nothing to build until they move.
- **[44] Thoth.** Its tool access is an operator decision; `thoth-mcp` becomes possible the day
  Thoth speaks MCP.
- **[30] Pairwise mode for open-ended tasks.** Position-swapped pairwise judging with ratings.
  *Needs:* about fifty human-labelled pairs and a second judged task.
- **A container for code.** Repository-scale tasks need more than a permission-model sandbox
  (which caps the heap, not memory outside it, and has been tested on macOS only).

## 1.0.0 — a stable bench

Tagged when all of these hold, not before:

1. **The row is a contract.** The run and row schemas are written down, versioned on the run, and
   a row saved under 1.0.0 reads the same under every 1.x. Until then `rescore` is the bridge.
2. **Every table is a command.** Each table in docs/results.md names the command over saved runs
   that prints it; none is typed by hand.
3. **It has run a training loop.** The 0.8.0 recipe has gated a line of house checkpoints for a
   month without a false alarm that a re-score or a fill did not explain.
4. **Two platforms.** The suite, the sandbox and the thermal record pass on Linux as well as
   macOS (a model host is more likely the former).
5. **No open correction.** Nothing in docs/results.md is marked as invalidated and not yet run
   again.

## Decisions needed

1. **Order inside 0.6.0.** Set by the priorities block: M1′ and B1 are done, so M7 is next. After it: the
   rest of G1 and M2 as one night's queue (they produce the cards everything else is read against), M3
   and R1 together, M2b, M4, M5; [63] when the gauges are in, and [62], before the first run
   that must do without the network; the small code alongside.
2. **The runs that are nothing but error rows.** `20260912T070845-4831` and
   `20260912T020801-e94b` are `gemma4:31b-mlx`'s, lost when the model left the store. The model
   is back: fill them (`replay --holes`) and they stop being a question.
3. **Scope of knowledge and safety.** Closed-book knowledge stays out (the recommendation). Add
   over-refusal on benign borderline tasks? (0.7.0 if yes.)
4. **Hosted-model budget** for the ceiling probe (M6), a gauge of Haiku 4.5 for the frozen reference
   ([63]), the re-runs in R1 that need a hosted model, and standing matrices. For scale: the standard
   suite and every ladder in both modes cost $0.43 on `gpt-6-luna` and $3.20 on `gpt-5.4-mini`.
5. **Serving stack for trained checkpoints** — which endpoint the suite presets default to.
   llama.cpp is the recipe exercised over the LAN with a key; the choice is about the desktop or
   server that will host the checkpoints.
6. **`@stress:flaky` on the read families.** Make it real (raise the round budgets of `fanout`,
   `follow`, `norelevant`, `nearmiss`, `toolpick` so a failed first read can be retried — new
   rows then differ from saved ones in budget), or leave it a `restock`-only profile and say so
   in the UI. Until decided, rows record `exposed: false`.
7. **`--max-cost` and a model that reports no token counts** (a route without usage; Thoth, which
   gives only a total). The cap cannot hold there, and the closing lines only count such trials.
   Refuse the run, stop it at the first such trial, or leave it so?
8. **Bare `aggregate` with an OpenAI key.** Its default list holds two models whose route refuses
   tools without `--effort none`, so the command stops and asks for names. Leave it so, or run
   without those models' tool modes under a warning, as it does without a local server that is down?
9. **The default client after `gpt-4o-mini`.** `gpt-6-luna` is the successor by the numbers (93 % with
   tools against 73 %, at under a quarter of the cost), but its tool modes need `--effort none`, which a
   default client cannot say. Let a default carry its effort, take `gpt-5.4-mini`, or have no default and
   ask for a name?

## Sources (read 2026-09-07)

Frameworks: [MLflow, LLM evaluation frameworks explained](https://mlflow.org/articles/llm-evaluation-frameworks-explained-for-ai-practitioners/) ·
[DeepEval, top 5 frameworks 2026](https://deepeval.com/blog/top-5-llm-evaluation-frameworks) ·
[Inference.net, evaluation tools compared 2026](https://inference.net/content/llm-evaluation-tools-comparison/) ·
[Inspect AI](https://inspect.aisi.org.uk/) ·
Contamination: [LiveBench paper](https://livebench.ai/livebench.pdf), [LiveBench repository](https://github.com/livebench/livebench),
[benchmark methodology and leaderboards 2026](https://www.digitalapplied.com/blog/llm-benchmark-methodology-2026-contamination-leaderboard-guide) ·
Tool use: [BFCL V4 leaderboard](https://gorilla.cs.berkeley.edu/leaderboard.html), [BFCL paper (ICML 2025)](https://proceedings.mlr.press/v267/patil25a.html) ·
Agents: [AI agent benchmarks 2026](https://www.layer3labs.io/guides/ai-agent-benchmarks), [agent benchmarking infrastructure guide](https://www.spheron.network/blog/ai-agent-benchmarking-gpu-cloud-swebench-gaia/) ·
Frontier reasoning: [AI benchmarks 2026 and their limits](https://kili-technology.com/blog/ai-benchmarks-guide-the-top-evaluations-in-2026-and-why-theyre-not-enough),
[reasoning benchmarks 2026](https://benchmarkingagents.com/best-benchmarks-for-reasoning/), [HLE leaderboard](https://labs.scale.com/leaderboard/humanitys_last_exam) ·
Long context: [needle-in-a-haystack 2026](https://www.digitalapplied.com/blog/long-context-retrieval-needle-in-haystack-2026) ·
Own models: [fine-tuning pipeline evaluation 2026](https://futureagi.com/blog/fine-tuning-pipeline-evaluation-2026/), [LLM evaluation for fine-tuning](https://labelyourdata.com/articles/llm-fine-tuning/llm-evaluation) ·
Earlier harness sources (Terminal-Bench 2.0, openbench, Databricks, Pi / Claude Code / Codex docs) are in the git history of `plan.md` at commit 60208ae.
