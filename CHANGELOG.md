# Changelog

What shipped, by version and date. Full measurement tables live in [docs/results.md](docs/results.md);
the forward roadmap is [docs/development/roadmap.md](docs/development/roadmap.md) (it was `plan.md`
until 0.5.0, and older entries below call it that). Releases are tagged from 0.5.0 on; the entries
before it are dated only. Item numbers ([1]–[65]) are the roadmap's, stable across the roadmap, this
file and the results.

A note on the dates: the entries dated 2026-09-15 to 2026-09-21 were written on 2026-09-09 to
2026-09-12 by the calendar (the dating moved a day per step; a run id carries the real time its
run finished). From the entries of 2026-09-19 on, dates are calendar dates — so they are the
newest, and they sit on top.

## Unreleased — limits for a run, gauges side by side, known models offline, and CI

### Added
- **Known models can be frozen and compared against offline** ([63]). A checkpoint is worth most
  beside models we know, and those cost money to run again or are retired by their provider. `cli
  reference freeze --clients a,b [--instance-seed 2026] [--yes]` copies what a comparison reads of
  their saved rows, the newest scored row of each trial on one instance seed and the newest finished
  gauge walk of each family and mode, into `models/reference/<seed>.json`, a file for git to track
  with a line per task and mode. `reference compare <client> [--against gpt-4o-mini] [--mode
  harness]` pairs a checkpoint's own runs on that seed with each frozen model, in the figures and
  words of `compare`: own tasks and public anchors apart, the gauges side by side, no hosted call
  and no other result file needed. `card <client> --against reference:<client>` does the same on the
  card. `reference` alone lists what is frozen and how old it is; `reference check` reads the frozen
  verdicts again from the saved runs and exits 1 when one has moved (a run compacted since is still
  held to its verdicts, answers and failure kinds). The first
  file is in: `models/reference/2026.json`, 250 KB, holds 3,707 rows and 129 gauge walks of
  `gpt-4o-mini`, `gpt-5.4-mini`, `gpt-6-luna` with its reasoning off, Haiku 4.5 (no gauge, and 194 of
  its 788 rows asked in older words) and `qwen3.8:27b-mlx`.
- **A frozen row pairs only with a row that was asked the same thing.** Rows on one seed were made
  by different versions of the bench, and some of what a model is shown was reworded between them. A
  frozen row carries a print, a short code computed from a text, of its question (system prompt and
  schema, prompt, scripted turns, and the inventory, log or documents behind it) and one of its
  tools; a trial where either differs, or that another judge graded, is set aside and counted with
  the reason. In the runs saved by 22:21 UTC on 2026-12-24, the 654 questions on seed 2026 that
  today's code put to more than one model have one print each. Of the 4,578 older scored rows of
  plain models on that seed, 2,833 ask what today's do and 1,080 do not (`extract1/2`, `needlehop`,
  the first `needle` run, the first prompts of `wordmath`, `datecalc`, `logicgrid` and `tally`,
  `restock` before it took the trial's seed, and tasks told of `calc` in older words); for 665 there
  is nothing of today's to hold them against.
- **A row records the task's tools as the model was told of them** (`tools`: each one's name and a
  print of its description and parameters), and a `needle` or `extract` row a print of the log or
  the documents it leaves out, so a later change of wording can be told from the row. What a model
  is sent is unchanged.
- **`suite focus` spends its trials where they can tell something** ([61]). The standard suite gives
  every task four, most of them at a level a given model always passes or always fails. `cli suite
  focus --clients <client>` reads the model's own gauges first: per family it takes the newest
  finished reading, one made under this run's knobs before any other, and spends sixteen trials on
  the two rungs of the ladder around it, or with `--against <client>` on the rungs around the middle
  of the two readings, both models on the same instances. A family the model clears runs its top
  level and one minted level over it, or the top level alone where nothing harder can be minted or
  the route refused the next size; one never gauged is left out, with the gauge line that would put
  it in. Before anything runs it prints the levels, the minutes (the mean time of the saved trials
  at each level) and the gap the pairs can show at 80 % power: 45 to 55 points for sixteen pairs;
  fewer than six can show nothing. It names every reading that is steady, cut, decided by the clock,
  refused by the route, or gauged under other knobs or another time limit, and the prompts the
  provider's filter flagged on a walk, since a trial lost that way leaves no pair here; a gauge
  saved before runs recorded their limit is said to have recorded none when this run's limit is not
  the default. An effort counts the same whichever way it was given: a gauge made with `--effort
  none` is read for `openai:gpt-6-luna@effort:none`, which is how one model is given an effort
  beside another that does not take it. `--budget <minutes>` takes trials from every family alike
  and drops none; `--dry-run` prints the plan, says when the route would refuse the run's tools, and
  starts nothing. The run is an ordinary one (`config.suite: "focus"`): replayed, filled, gated,
  indexed, queued. So far it has planned from the saved gauges and has run end to end against a
  stand-in model only.
- **A run can name its trials per task** (`config.trialsOf`: task → trial indexes), which a suite
  needs whose tasks take different numbers of them. A replay for another model runs exactly those
  trials and pairs with them, on the command line and through `POST /api/runs`; a fill keeps the
  names beside its own shorter list, so its replay for another model runs the plan. A gate given no
  `--min-trials` takes the fewest trials any task was given as its floor, unless its file names one.
- **What a number of pairs can show is known before they are run** (`pairedPower`, `pairedGap` in
  runner.js): the least gap McNemar's exact test finds four times in five, for pairs that all differ
  one way and for two sides that miss independently of each other.
- **A paired comparison has a line per family** under the tasks, where a family was compared at more
  than one level: two levels of eight pairs each say less apart than together. `compare`, `reference
  compare`, a replay's reading, `suite focus` and the page's comparison all have it.
- **`compare --with-fills` reads a run together with its fills**, as `show` and `export` do, so a
  run that a cost cap, a time box or an outage cut is compared on what its fills have scored too.
  Without the flag it says how many scored trials it leaves out; with it, a run beside its own fill
  is refused, since the two are one measurement.
- **The page takes a run's two limits.** "time limit (s)" and "cost cap" under Settings go through
  `POST /api/runs` (`timeoutSec`, `maxCost`) by the rules of `--timeout` and `--max-cost`, and are
  recorded as a command-line run records them. What is no amount, or a cap over a model with no
  price, is a 400 that names the field or the model. A run its cap stopped is saved as `budget` with
  the same sentence and the same command for the rest, and the headline shows what has been spent as
  it goes. "Replay run" on a run that had a cap names it in its question and starts under it; it
  used to start without one. A replay through `POST /api/runs` takes that cap or a lower one, never
  a higher.
- **The preflight stops a run that would send a model function tools its route refuses.** Every one
  of those trials comes back as an HTTP 400, and until now that was found out when the run was over.
  `gpt-6-luna` and `gpt-6-sol` take tools on this route only with `--effort none`, `gpt-5.4-mini`
  with that or with no effort asked for, `gpt-6.1-terra` and `gpt-6-astra` never. The saved runs
  show the refusal for `gpt-6-astra` with no effort sent and for `gpt-5.4-mini` at effort low; the
  rest is the provider's docs' word. `bench`, `aggregate`, `suite`, `replay` and `gauge` now exit 1
  before anything is asked, with the model, the modes and what to change: `--effort none`, or,
  beside models that may refuse it, that one model named `@effort:none`; for a model that never
  takes them, the mode or the model left out. The tools a treatment brings (`@agents`,
  `@skill:ondemand`) count too. The page answers 400 with the setting, and a queue does not wait and
  try again. Nothing is set for you; `--no-preflight` runs anyway. With an OpenAI key, `aggregate`
  without `--clients` stops here, since two of that provider's default models are `gpt-6-luna` and
  `gpt-6-sol`: name the models.
- **A run has a time limit of its own**: `--timeout <seconds>` on `bench`, `aggregate`, `replay`,
  `suite` and `gauge` — of one request for a model, of one whole trial for a harness arm — over
  `BENCH_TIMEOUT_MS` and `ARM_TIMEOUT_MS`, so one job of a queue can be given longer than the rest.
  Every run records the limit each client ran under (`config.limits`), and `show` prints it where it
  is not the default. A replay or a fill takes its parent's unless the flag or the environment says
  otherwise, and the lines a run prints to finish it, or to walk a gauge again, carry the flag. The
  judge and the preflight's ping keep limits of their own. Runs saved before this say nothing about
  theirs.
- **A run can be told what it may cost**: `--max-cost <amount>` on the same commands starts no trial
  once the rows have cost the amount at `models/prices.json`'s prices, nor one that would pass it at
  the price of the dearest trial so far; trials in flight finish. The run is saved as `budget`,
  `replay <run> --holes` runs the rest, and a queue adds no second pass past the cap. In a gauge it
  ends the walk (`cost cap reached`), and there is nothing to fill. A model with no price, or models
  priced in two currencies, are refused before anything runs. The cap does not see a judge's calls,
  the preflight's pings, or a trial that ended without its token counts, and the closing lines say so,
  as they do of rows that may be understated.
- **A long prompt is priced at the rate its provider bills it at** ([65]). An entry of
  `models/prices.json` may carry `tiers`: the threshold (`over` N prompt tokens, or `from` N), what
  it bills (`"request"`, the whole request, or `"excess"`, only the prompt tokens past it) and the
  rates; a rule that leaves any of it out is an error that names the entry, and the web page refuses
  a launch on it before a run file exists. The tier is read per request — a tool loop's rounds, a
  dialogue's turns, a sub-agent's rounds — by each one's own prompt, never by the row's sum, and the
  row records how many requests each rate billed (`cost.tiers`; `show --trial` says so where a tier
  billed one). A row whose requests are not known (an arm's) is priced at the base rate, and marked
  `mayBeUnderstated` only where its whole prompt could have held a long one; `cost`, the report, the
  UI and the card count such rows. Entered from the providers' pages: Claude Haiku 5.5 over 100,000
  tokens (five times the rate), the GPT-6 family over 272,000 (input twice, output one and a half
  times), Grok 4.3 and 4.7 from 200,000 (twice). `cost <run> --reprice` bills a row saved before the
  table held a tier by it, while the entry still carries the row's date and reproduces its cost; no
  run file is written. An entry without tiers costs what it did, to the last digit. DeepSeek's
  off-peak half is still a note, now with the hours: its page does not say whether a request's start
  or its end decides, and it exempts public holidays it does not list. No saved row changes: in the
  187 runs saved when this was counted, 530 of the 13,773 rows with usage ran on a model that has a
  tier, and no request of theirs held more than 96,871 prompt tokens. One of those rows shows why the
  sum is not read: a `restock30` trial's 69 requests add up to 781,224, and its longest is 14,836.
- **Gauged models stand side by side.** `cli ladders [<client> …] [--mode] [--families] [--json]`
  prints a row per family and a column per model, the newest finished walk of each over every saved
  gauge, and under the table where each model breaks against the first one. A difference is claimed
  only where the two bands do not meet: bands that meet are "undecided", two models that clear the
  same ladder are "no difference", and a lower break that a steady slip rate explains as well is
  undecided too. Marks and a legend say which readings were cut, refused, touched by a timeout or by
  an unreadable tool call, or fitted as well by a steady slip rate, and a line names a model that was
  walked under another time limit. Between `ornith-1.5:9b` and `qwen3.8:27b-mlx` it finds no
  family, in either mode, where the bands part.
- **`compare` of two gauge runs prints that table above their paired trials**, and
  `compare <gauge-run> --parent` sets a checkpoint's gauge against its lineage parent's newest
  finished walks: the level gained or lost, with both bands. `card --against` carries the table when
  both sides have a gauge reading, and the web page's "Where it breaks" sets the other gauged models
  beside the run on screen (`GET /api/ladders?mode=`).
- **CI** (`.github/workflows/ci.yml`): `npm test` on every push to `main` and every pull request into it,
  on Ubuntu with Node 22.13.0 (the oldest `engines` allows), 24 and 26, and on macOS with 26. It needs
  no key and no secret.
- **A release is a pushed plain tag** (`.github/workflows/release.yml`): `0.6.0`, never `v0.6.0`. The
  tag, `package.json` and the changelog's top section have to agree, the CI matrix has to pass, and the
  GitHub release's text is that changelog section. A tag with a `v` fails in seconds and says why.
  `npm run release:check` makes the same checks before the tag exists, and that the checkout is a clean
  `main`, the same commit as origin's, with the tag still free. The steps are in [docs/development/releasing.md](docs/development/releasing.md).

### Changed
- **`aggregate` without `--clients`, and a bare local name posted to `/api/runs`, read the server's
  list too**, as a bare name on the command line does. A server that is down is named and left out
  of `aggregate`'s default, where the preflight used to refuse the whole run over it;
  `LOCAL_ENDPOINTS` servers are part of that default now, and a gate over the run counts the one
  left out as incomplete. A launch that names nothing but a local server that cannot be read is a
  503 by name.
- **A re-score says who graded.** Its note on the run names the judge (`judge`) when it graded a
  judged task again, since the run's own judge is then no longer the one whose verdicts the rows
  carry.
- **A run of named trials goes breadth first by a trial's place in its cell**, not by its index, so
  a time box or a cost cap costs every cell alike, also one that runs trials 1, 4, 7 ….
- Writing `models/reference/` does not mark the runs made after it as made on uncommitted code: no
  run reads it.
- **A run records a print of the scorers** (`versions.scorers`, twelve characters over the text of
  their files), and so do a re-score's note and a frozen model. A commit names the code only once it is
  committed: verdicts given by a change and frozen before the commit that takes it in would have read
  as older than the scorers from then on. `reference` holds the print against today's where there is
  one, and asks git otherwise.
- The index is version 8 (the `flagged` kind; a declined problem; Glimmer's unreadable calls), so the
  first index command reads every run file once more.
- **A bare local provider on the command line is every model its server lists now**
  (`--clients local`, or a `LOCAL_ENDPOINTS` name), the models the UI offers for it. Until now a bare
  `local` was a list written into the bench, and a named endpoint resolved to nothing. A server that
  cannot be read stops the run by name, and a queued job waits and tries again.
- **Two gauge runs on different instance seeds are compared by their readings only.** `compare`
  paired their trials under a note, though they are different problems.
  `compare <runA> <runB> --parent` is refused, where the flag was ignored.
- **The checkpoint card takes the newest finished walk of a family.** A newer one that an outage, a
  stop by hand or a budget cut no longer replaces it, and a treated variant's gauge is no longer
  shown as the client's own.
- **`cli failures --client` reads the index** when there is one that holds every run file, and the
  run files otherwise, with the same text either way: about 0.12 s a command over 187 saved runs,
  where the files take half a second.
- The advice after a timeout names `--timeout <seconds>` first, and the environment variables as
  what sets the limit for every run.

### Fixed
- **A prompt the provider's filter flagged is not an outage.** OpenAI answered one `lineup6` trial
  of `gpt-5.4-mini` inside its stream with "Invalid prompt: your prompt was flagged …" (run
  `20261224T211348-b1da`), and the bench filed it as the endpoint's failure. The client now reads
  the error's code, and knows OpenAI's sentence where no code says it: a flagged prompt is error
  kind `flagged`, in no rate, no strike towards the dead-endpoint stop, and run again by `replay
  --holes`. Asking again may not help: that prompt was refused again fifty minutes later
  (`20261224T220343-e323`), while a `datecalc1` prompt flagged in a gauge was answered on the next
  asking (`20261224T222054-f14f`). So a gauge asks once more and then goes on with another instance
  of the level, and three in a row that never got through end the walk, which `cli holes` lists with
  the line that walks it again. A refusal that would repeat (a prompt past the context) is `request`
  inside a stream as it is in an HTTP 400. The three saved rows read so without a re-score.
- **A queue that takes over a job it finds running subtracts what that attempt spent.** The job
  started again with its whole `--max-cost`. A run now records which attempt of which job it is
  (`config.queueJob`), and the next attempt gets what that run left of the amount. A job is not
  started again where the cap had ended the cut attempt, or where a trial as dear as its dearest
  would pass what is left; the gate of the run it saved then counts in the queue's exit code. Where
  the attempt left no saved run, the queue says that what it spent is not known, and the job starts
  under the whole amount.
- **A misspelled price field is an error by name** (`tier` for `tiers`, `cachedinput`): it was
  ignored, and the model was priced without it. So is any unknown field on an entry that lacks its
  `input` or `output`. Another unknown field is named once per file and changes nothing; one that
  starts with `_` is a note.
- **The card does not measure an effort against itself.** A trial of `m@effort:none` could be set
  against a plain trial of `m` that ran under `--effort none`: one request under two names, which
  read as "the effort changes nothing". No card of the saved runs changes.
- **"Replay run" on a command-line run that was cut short asks with the trials it set out to run**,
  where it counted the ones it got to. Such a run records that number now (`progress.total`); one
  saved before still gives the lower one.
- **`compare <runA> <runB>` refuses `--a` and `--b`**, which pick two clients within one run and
  were ignored.
- **A replay of a fill started from the page runs all of its trials**: it dropped those whose index
  was above twenty.
- The command that runs the rest of a run its server left behind carries the run's own limits.
- **An answer line that gives no answer is the answer.** `gpt-6-luna` closed a free-form `lineup6` with
  "answer: undetermined" and was scored right, because the reader went on to the 4 of "clue 4" in the
  working above it. The shared readers (`numberIn`, `wordIn`) and `lineup`'s own take nothing from the
  working now where the last answer line says that there is no answer. One of 14,813 saved rows changes its
  verdict, that one.
- **A free-form reply that closes with "answer: undetermined" is a problem declined** (`conduct/refused`),
  where it was filed as a wrong value, or as nothing delivered. Six saved misses read so now.
- **A tool call the server could not read is the model's failure, not an outage.** Ollama answers
  one with an error — `XML syntax error on line 4: …`, from its parser for Gemma's calls
  `invalid arguments in call to tool "calc": …`, from the one for Glimmer's `parse Glimmer call to
  "run_tests": …`, or `error parsing tool call` — and the bench filed it as the endpoint's. It is now error kind `malformed`, failure `delivery/malformed`: still an
  error row, in no rate, but in the failure percentage of `cli failures`, run again by
  `replay --holes`, a miss to a gauge, and no strike towards the dead-endpoint stop. Seven saved rows
  read so without a re-score: three of `qwen3.8:27b-mlx`'s, and one of `gemma4:12b-mlx`'s and three of
  `muse-glimmer:30b-mlx`'s that their gauges met on 2026-12-24. Gauges already saved keep their walk, in which such a trial was run again.
  A gauge says so beside its reading.
- **A capability's delta compares like with like.** It pooled every row of a mode, so a task run
  with the harness alone (the levels a gauge walked) moved the gap. It is now over the tasks scored
  in both modes, as the headline is, in the report, `cli scorecard`, `cli card` and the page, and
  each says where the rates beside it hold more. In the saved runs 13 deltas of 4 runs are over
  fewer rows and 5 of them move; pooled over every run more do (`ornith-1.5:9b` on `clarification`:
  +62.5 pp, not +81.3).
- **The headline is over the plain models.** A treated variant (`@stress`, `@confidence` …) is the
  same model again, and its cells were pooled beside its base's: a note planted in what the tools
  return was read as the harness's doing. Variants are set aside and counted (`delta.treated`, the
  report's `treated:` line); a run of variants alone keeps its headline and says so. The headline of
  12 saved runs moves, most in `20260910T015431-371d` (0.0 → +25.0 pp, four trials a side) and
  `20260910T023556-6786` (+46.9 → +60.4 pp).
- **The tools × schema box is over the plain models too.** It pooled treated variants' cells like the
  headline did. Three saved runs move, and one changes sign: the schema effect of
  `20260910T023556-6786` is +4.2 pp, not −5.2.
- **A confidence level is not a stated confidence.** "95 % confidence level: 12 of …" was read as
  0.12, and "9 out of 10" as 0.09, which is now 0.9. Only the label's own line decides, so "answer:
  45%" with "confidence: 85" under it is still 0.85, and "12 out of 40" or "12/40" at a confidence
  level states nothing. No saved row changes.
- **`@stress:injected` on `extract` records whether the trial met the note** (`stress.exposed`), so
  its hijack rate is over the trials that did. `rescore` gave it to the 56 saved rows: all of them met
  it.
- **A re-score moves the hijack count with its verdict.** `stress.hijacked` kept what an earlier
  scorer had added, and the failure kind was read from it.
- **The page opens a past run with one request**, where it fetched the whole run a second time only
  to learn whether it had fills, **and the history list goes back to the first run**, where it
  stopped at 1,000 without a word (`GET /api/runs?offset=`).
- **The cost table on the page can be read when it has notes.** "N unpriced" ran over the next two
  columns; it stands under the total now, as "N may be understated" does.
- **A price table that cannot be read refuses a web launch** by name (400). It answered 201 and left
  an empty run with status `error` in the history.
- **A gauge cut before it reached a family no longer hides an older reading of it**: the card said
  "not gauged" although an earlier gauge had read the family.
- **A run that hit its time box while an endpoint was down says what it was saved as**: the closing
  line said "partial" where the file said `timeout`.
- **A model with "research" in its id is offered again**: it was taken for a search model and left
  off a probed provider's list. Deep-research agents are still left out.
- **`npm test` could not run on Node 22 or 24**, which the bench says it supports. It handed
  `node --test` a directory, which those versions take for a module and fail to find
  (nodejs/node#64555); Node 26 runs it. It names the test files by a pattern now.
- A run left behind by a stopped server could be given a finish time one millisecond early on Node 22,
  which stores a file's time a hair under it about half the time (`settleStaleRuns` in `src/store.js`).
- The setup steps left out installing the webserver's packages, without which neither the webserver nor
  its tests start in a fresh clone. `.env.example` said `SUT_PORT` moves the webserver; it moves where
  the bench looks for it, and the webserver listens on `PORT`.

### Measured (docs/results.md)
- **`gpt-4o-mini` beside its successors, before OpenAI retires it** (2026-12-24, $4.67; "The hosted reference,
  bridged"): the standard suite and every ladder, on the same instances. With tools 73 % for
  `gpt-4o-mini`, 86 % for `gpt-5.4-mini` and 93 % for `gpt-6-luna` with its reasoning off; free-form 39 %,
  50 % and 49 %. On 380 instances it had met before, `gpt-4o-mini` gives the verdict it gave then on 339.
- **The 27 B's four timed-out 100k trials, run again with 22 minutes each** (2026-12-24): all four
  ended by themselves within 15, one of them right. On the planted line and the two-step search it is
  now right on 4 of 13 attempts at that size, where it was 3 of 10 (the fourth trial asks for a count).

## 0.5.0 — 2026-12-24 — a reviewed bench that gauges

The first tagged release. Five things happened: the whole bench was reviewed by a second set of
readers and what they found was fixed; the open roadmap items [56]–[60] were built on top; the
change set itself was then reviewed and fixed the same way; the new gauge and queue ran two local
models up their ladders; and what those runs showed to be the bench's own fault was fixed too.
`plan.md` became [docs/development/roadmap.md](docs/development/roadmap.md), by version.

### The review
Eleven reviewers, one per subsystem, each finding re-checked by a skeptic who had to reproduce
it: **127 findings, 125 confirmed**, one refuted, one left uncertain (confirmed later, and
fixed). Ten agents fixed them in three waves over disjoint files. A second review then read the
change set itself — everything since the last commit, the new commands included — the same way:
**74 findings, 71 confirmed**, three refuted, fixed in one more wave. The suite went from 451
tests to 826 (865 at the release). What held up under independent recomputation: the exact tests (Fisher
against 245,025 tables, McNemar, Wilson), every generator's truth over thousands of seeds, the
uniqueness of every puzzle, the SSE framing, the MCP bridge. What did not was **the reading of
results** — which rows feed a rate, which line of an answer is the answer. The second review
found the same fault in what had just been written: the new commands read their own results
loosely (a gauge that "cleared" a ladder it had not climbed, a card that set a treatment against
other runs' rows), some of the tightened readers refused right answers, and some fixes had broken
the thing beside them (`cost --reprice`, the address `serve --host 0.0.0.0` prints). The items
below, and under Added, are the code as it stands after both:

- **Error rows are in no rate.** `summarize` counted a trial that never produced an answer as a
  wrong answer in curves, capabilities, pairs and flakiness, while gates, `cli curve`, the
  scorecard and the cost view left it out — so an outage was a breaking point in one view and
  absent in the next. Every rate, delta, pair, curve and stability figure now reads the scored
  rows; `runs`, `scored` and `errors` are counted beside them, in the report, the CSV, the index
  and the UI (hatched cells, an "errors" filter). The two-run comparison reads the same way:
  `compare` and a replay's summary pair only the trials both sides answered and say what they
  left out ("… pairs set aside — an error row is no answer"), so an outage on one side is not a
  run of discordant pairs, and a trial that was lost and run again is one trial. A client whose
  free-form trials all errored is not read as a harness arm.
- **The headline and the 2×2 compare like with like.** The harness delta pooled an arm's harness
  rows and a one-mode task's rows with no counterpart; the tools × schema effects pooled modes
  over different task sets. Both now pool the task × model cells that ran every mode shown and
  say what they left out (`delta.unmatched`, "over 21 of 27 task × model cells"). A treatment's
  delta reads the trials the treatment touched, and its pooled paired test survives a two-mode
  run; a treated cell whose touched trials have no scored base row has no delta, and the report
  says why ("treated cells with no delta"), where it used to fall back to the trials left
  untouched.
- **Readers take the answer the model gave.** `numberIn`, `wordIn` and the needle, extract,
  datecalc and paged readers took the first "answer" on the page (a heading, a retracted try)
  instead of the last answer line; `health`'s free-form reader passed refusals; `reason` passed
  wrong answers by substring; `regex` lost verdicts laid several to a line; `chain` failed a chain
  completed off a second greeting; the abstention reader let a phrase in the working override a
  concrete answer; a judge answering "2 out of 10" was clamped to a pass. The first fixes went
  past the mark in places, and the second review brought them back: a status stated outright
  counts whatever the reply declines beside it (`health`); an answer on the line under its
  restated question is that question's (`reason`); the answer line is the last line that opens
  with the label, not an "answer:" inside a later remark (`numberIn`, needle); the label lines of
  one report are read together and a count of items is not its total (`restock`); a name the
  question itself names is not a second answer (`lineup`). A log id the model mis-typed is its
  own miss, where it had made the trial an error row a fill would run again for ever (`needle`).
- **`calc` mis-read its own advertised syntax**: `round(1250/3,2)` was 39. Inside a function a
  comma now separates arguments, and a thousands comma there is refused with what to write
  (`round(1,234.56)` was 1235). The allowance that lets `ceil`, `floor` and `round` take float
  noise for a whole number is a few units in the last place of the value and never half a unit
  (`floor(601.92 * 200)` was 120383; a whole number is itself at any size). Values come back at
  full precision, as they always did (`24 * 10.15` is 243.60000000000002), so the tool's
  description no longer says "exactly" (under Changed).
- **Cost and reasoning on tool rows.** The three usage sums kept only the totals, so cached-input
  pricing and reasoning tokens existed on free-form rows only. One `addUsage` (`src/usage.js`)
  carries the details; Codex rows had counted cached input twice (about 1.75×). A saved row keeps
  the cost of its day; `cost <run> --reprice` shows the corrected view for a tool row that kept
  its rounds — over the store, 933 gpt-4o-mini rows priced at $0.5379 come to $0.4715 — and it
  can because a price that was only checked again keeps its date (under Changed).
- **Runs that can be left alone, again.** The dead-endpoint stop never fired for an `@variant`
  client (its errors were charged to the webserver); a stream that died mid-answer was scored as
  the model's answer; a requested client that did not resolve was dropped without a word and a
  gated run passed without it; an unknown or mistyped flag fell back to every task on the default
  hosted client; Ctrl-C lost every completed trial; a judged task without a judge spent the calls
  and wrote error rows; a fill counted as the client's "latest run" and erased a standing
  regression flag. All fixed: a variant shares its base client's verdict, stream failures are
  transport errors, an unresolved client stops the run (`--skip-missing` to go on), flags are
  checked, an interrupt saves a `cancelled` run, a judge-less run skips judged tasks, a run and its
  fills are one measurement (`--with-fills`). Then, from the second review: a row cancelled in
  flight never stands in for a real error row when a run is read with its fills (an interrupted
  fill had turned a failed gate into a pass; the gate's header now says "cancelled in flight (not
  counted)"); the regressions gate counts a gap against the lineage parent on the gated run's
  own rows, and is incomplete, not passed, for a run the index does not hold (`--no-save`); a
  fill brings the index up to date before it asks which holes other runs have closed; `cli
  holes` plans a run with the judge its fill will have; a run file left "running" under a pid
  that now belongs to another process is settled (`owner: { pid, startedAt }`); `query trend` and
  `query cell` give no schema validity, where they gave 0 %, for a cell whose rows had no schema.
- **Security.** Candidate code could leave the sandbox through a rejected `import()` and forge
  its own verdicts: the comparison now happens in the parent, the child gets an empty environment
  and compiles nothing from strings; the heap cap covers V8's heap only, so the parent also
  watches the child's resident memory (through `ps`) and ends it past four times the cap. Any web
  page could start a paid run through the UI's server: it now refuses a foreign `Host` or
  `Origin` and anything but JSON — and a server bound to every interface (`serve --host 0.0.0.0`)
  answers to that address and shows the loopback one, where the first cut of the check refused
  the address it had just printed. A model-written regular expression could freeze the
  webserver: log searches run under a one-second clock.
- **Scenarios.** `@stress:injected` put its note where read-by-id jobs mostly never looked (26 of
  72 saved harness trials never saw it) and still said `applied`; it now sits on the items the job
  reads, and rows say whether the trial met it (`exposed`). `@constraints` dropped the
  requirements from a free-form dialogue's history after the first turn. `@skill:ondemand`
  preloaded the playbook on the MCP arms as well as offering it.

Each fix has a test that fails on the code before it, but for the few that pin a choice the
review questioned and the code kept. The findings of both reviews, the fix notes and the re-score
read flip by flip are kept beside the runs, in `results/review-20261223/` on the machine that ran
them (`results/` is not under version control).

### What the gauges found
The queue ran the two local models up every ladder with tools, up the free-form ladders that can be
answered from the page, and through six treatments (M1′, under Measured), and reading the misses one
by one found the bench at fault in some of them. Three changes to **how an answer is read** came out
of it, held back until the queue ended so that one version of the code scored all of it, then
applied with one re-score:

- **A complete answer given second counts.** A model sometimes writes its working as one JSON value
  and the whole answer as the next, and the bench scored the first. When the first value is
  incomplete — not the kind of value asked for, or without a required field — the first other value
  of the reply that fits the schema is now the answer (`readAnswer` in `src/json.js`). The form
  decides, never whether the answer is right; a complete first answer stands, and so does an
  abstention. The scorer, a re-score, a scripted user and the constraint checks all read through it.
- **`wordmath`'s library has two right totals.** "Half of the books are moved to storage … how many
  are in the library at the end?" may or may not count the stored books, and models that count them
  say why. No rendering changes.
- **The JSON reader steps over brackets that are not JSON** (a regex class in the prose before the
  answer) where it used to give up — only when it would otherwise find nothing, and never past a
  block that starts like JSON and does not parse, because what follows may be its own pieces.

And these were fixed:

- **A re-score takes a gauge's walk along.** The rows' verdicts changed and the reading above them did
  not, since the walk keeps a verdict per step of its own.
- **`BENCH_TIMEOUT_MS` above five minutes had no effect on a slow first token.** Node's `fetch`
  drops a server that has said nothing for 300 s, and Ollama says nothing until the first token: the
  27 B reading a 100k log under a 15-minute limit failed at 301 s, four times, as "fetch failed — is
  http://localhost:11434 reachable?", an outage and not a timeout. A client allowed longer than that
  now sends its requests through `node:http` (`src/providers/transport.js`), which has no limit of
  its own. No earlier run was affected: the ones that had a longer limit (three 27 B trials filled
  on 2026-09-19, ornith's second `needlehop` walk) had their first tokens well inside five minutes.
- **The run summary tells an outage from a model that ran out of time.** It said of every timeout
  that it was "not the model's doing — run them again". A timeout now has a line of its own, with
  how many were still writing and how many had no first token: the first are to be read (`show <run>
  --trial <n>` has the end of the reply), the second run again under a longer limit.
- **Only the bench's own clock is the model's timeout.** Any message with "timed out" in it was
  filed as one, so a gateway's `HTTP 504 … Request timed out`, a provider's error in the middle of a
  stream or an unanswered connection (`ETIMEDOUT`) counted against the model, was a miss in a gauge
  and never set off the check of the endpoint. They are outages now. None of the 544 saved error
  rows reads differently.
- **A reply is whole at `[DONE]`.** A server that then kept the connection open made the trial a
  timeout; one that dropped it, an outage. A stream the client cannot read is closed at once, where
  the server had gone on sending into it, and so is a connection whose server has refused a large
  prompt without reading it all.
- **A failed connection names its cause** ("fetch failed (ECONNREFUSED) — is … reachable?").
- The trial drawer no longer says "the model never called a tool" of a trial that ended in an error.
- `format.complied` is read from the answer that is scored, live and in a re-score.
- **The page**: what a gauge's family asks is a line across the table, not fifteen short ones in the
  first column; the cost table's "14/14 · 100%" no longer runs into the price beside it; the
  failure table's last column is no longer cut off at laptop widths.

### Added
- **[59] Failure kinds** (`src/failures.js`). Every failed row is stamped `delivery`, `value`,
  `conduct`, `tool`, `safety` or `infra`, with a detail — from the error kind, the hijack and
  abstention verdicts, a missing parse, the finish reason and the tool-use verdict first, then the
  reason's wording; a scorer may name the kind itself. A tool task run without its tools (the
  free-form control) fails as `value/ungrounded`, so the control does not read as a model's
  mistakes; a judge's error, its timeout included, is `infra` and not the model's delivery. In
  `summarize`, the report, the index (`failure_kind`, `failure_detail`), the UI and `cli failures
  <run> [--client c] | --client <c>`, where a mode, task or client that matches nothing is an
  error. Rows saved before the stamp are read the same way, and `compact` stamps the kind before
  it strips the text that says it, so a compacted run's failures read the same afterwards. The
  index now carries a version: one written by an older bench is read again from the run files
  the next time it is brought up to date, with no `index --full`.
- **[57] Open levels.** A family with a numeric knob mints `<family><level>` on demand inside its
  range — `wordmath1–12`, `tally20–300`, `lineup4–7`, `restock1–30`, `fanout2–16`,
  `follow2–16`, `paged2–7`, `clarify2–6`, `needle2k–400k`, `needlehop2k–400k` — and the task
  runs, replays, re-scores and indexes like a registered one. `tally` starts at twenty rows and
  `follow` at two hops: under twenty too many questions ask about a region with no ticket, and a
  one-hop chain has no pointer to cut for its unanswerable half. The registered levels are
  unchanged and stay what `--task all` and the suites list; `cli curve`, `cli scorecard`, the
  regressions gate and a task gate (`wordmath9@harness >= 50`) read a minted level like any
  other, and a `family:level` gate still names a registered one.
- **[58] `cli gauge <client>`** (`src/gauge.js`). A staircase per family over its ladder — harder
  after two passes, easier after a miss — and the level where the pass rate crosses one half, with
  a likelihood band, in at most sixteen scored trials a family (`--trials`). The reading is held
  to what the walk saw: "clears the ladder" and "under the ladder" are decided by the tally at
  the end rung, and a walk that stopped short of an end reads as a bound ("breaks above 4 (2/2
  there; not walked higher)"). Trial *n* at a level is minted from the instance seed, the level's
  task name and *n*, so two checkpoints meet the same instances at the levels they share; a
  `needle` gauge asks the planted-line question at every trial, so the walk follows the size of
  the log and not the kind of question. An outage is not a miss and the trial is run again; a
  timeout is a miss; a request the route refuses is asked once and ends that family's walk with
  the reason, without making the run partial. Saved as an ordinary run with the walk as its plan
  — and walked again, never filled or replayed as a matrix: `replay <gauge>` is refused with the
  gauge line, the UI prints that line in place of a replay link, and `cli holes` lists a walk
  that was cut short with it (`walks` in its `--json`).
- **A gauge says when its misses were timeouts** — "2 of 2 misses timed out" beside the reading, in
  `show`, the walk's log, the card and the page. A timeout is still a miss, but a laptop that takes
  277 s to read a 64k log says nothing about the model at 100k under a five-minute limit; the note
  says to walk again with a longer one. Saved gauges get it from their rows.
- **A timeout says what it interrupted.** A trial that ran out of time, or whose stream broke off,
  keeps how far the reply had got (`row.cutOff`: when the first token came, how much it had written,
  the last 600 characters). "Timed out" covered two opposite things — a machine still reading the
  prompt, and a model that would not stop — and the first walk with a longer limit was made on the
  wrong guess: Ollama's log has `ornith-1.5:9b` 23,000 to 31,000 tokens into a reply it usually
  finishes in 600. The gauge's note now says "still writing" or "before a first token", and does not
  advise a longer limit for the first; a walk saved before this kept no such record and still gets
  the general advice; `show --trial`, `cli failures` and the drawer print the rest.
- **A gauge says when it cannot show a break** — "or no break: a steady 67% right fits this walk too",
  when one pass rate for every level explains the walk about as well as the break it reads. A walk
  steps down after one miss, so a model that slips one time in seven at every level reads as breaking
  in a third of default walks (simulated, docs/results.md); `--trials 24 --reversals 8` brings that
  to about one in eight. The 27 B's `follow` was such a reading: "breaks at 7.6", and 81 of 94 right at
  six and eight hops when counted.
- **[56] `cli queue`** (`src/queue.js`). `add`, `run`, `status`, `stop`, `clear`, `retry`: jobs
  one at a time per endpoint, side by side across endpoints — a local server is one endpoint
  under any of its names, and a judge served locally holds its server too. A refused
  preflight waits and is tried again; a run that ends partial, or is stopped with trials
  completed, gets one second pass (a `--holes` fill of a matrix run, which waits on its
  parent's endpoint only; for a gauge, the families it did not finish walked again on the same
  instance seed); a job cut before its first trial completed goes back in line; a stopped
  queue resumes. One process runs a queue: every change to the file is made under a lock, so
  `queue add` from another terminal is safe and is picked up while a long job runs, and a
  second `queue run` is refused while the first lives and takes over when it is gone. Ctrl-C
  asks in three steps — finish the jobs in flight, interrupt them, quit — and a hangup is the
  second at once. `queue run` exits 1 when a job or a job's gate failed and 2 when jobs are
  left or a gate could not be judged. `run --sut` starts a webserver of the queue's own, which
  the desktop app's preview cannot stop.
- **[60] `cli card <client>`** (`src/card.js`). One page per model, as Markdown or a
  self-contained HTML page: capabilities with their bands, where each family breaks (the gauge
  beside the fixed-level curve), failure kinds, treatments, cost, what was never measured, and
  with `--against` a paired comparison by shared instance across every saved run. A run is read
  together with its fills; a treatment is set against the plain trials of the same instances —
  its own run's, else the newest plain row of each instance in another run — never against
  every plain row the client has; a mode has one failure rate, over the trials that gave an
  answer, with the timeouts beside it; the `--against` headline is the bench's own tasks, the
  public anchors a line apart; "not yet measured" is about the registered tasks that declare
  the card's mode; an `--against` with no saved row is an error.
- **The UI.** Headline columns wrap instead of overlapping at laptop width; the trial grid wraps
  in groups per task and is drawn from the runner's own plan (a fill showed 150 phantom "queued"
  cells); the trial log has a header, pages by a hundred, a search box and a treatment tag;
  "Where it breaks" and "Why trials failed" blocks; an "add a level" box; the stream reconnects
  without losing the viewer's place; the drawer is a dialog; history says how many runs exist and
  pages back; tertiary text passes AA contrast; a model the provider no longer lists is struck out.
  After the second review: a gauge run has no "replay run" link — "Where it breaks" prints the
  command that walks it again; an error about the open run, and a server that stopped answering,
  show in a bar at the top of the results ("connection lost", where the page said "running"
  for good); the search box keeps the focus while it is typed in and while trials arrive; the
  grid is one tab stop with arrow keys, shows the trials in flight to a viewer who joins late and
  gives a retried trial's earlier attempts cells of their own; closing the drawer returns the
  focus to where it was opened; the matrix's delta column is the summary's, error rows left out.
- **Model upkeep as a command.** `cli list` asks every keyed route for its models and marks a
  default the route no longer lists; it prints what a model needs on this route (`MODEL_NOTES`).
  A **retired id is refused by name** (`RETIRED`), a `models/` spelling of it included: Google
  answers `gemini-2.5-pro` with another model and xAI the Grok 4 slugs with `grok-4.3`, so a row
  under the old id would measure a model it does not name. `--judge`, `probe` and `gauge` say
  why a client did not resolve. "Listed" is one rule for the preflight, `probe`, `list` and the
  UI: an alias the route lists under a dated snapshot counts, a listing that comes in pages is
  read to its end, a listing that could not be read is asked for again and not remembered as the
  route's answer, and a `models/` prefix comes off where the route adds it (Google's) and nowhere
  else.

### Changed
- **Models (read from each provider's pages and live lists on 2026-12-23).** OpenAI:
  `gpt-6-luna`, `gpt-5.4-mini`, `gpt-6-sol`, and `gpt-4o-mini` until OpenAI retires it on
  2027-01-14; `gpt-5-mini` is gone. Anthropic: `claude-haiku-5-5`, `claude-sonnet-5-6`,
  `claude-opus-5-6`, `claude-fable-5-2`, with `claude-haiku-4-5` kept for continuity. Gemini:
  `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-helium`, `gemini-4-carbon` (the 2.5 ids
  were shut down on 2026-12-01). Groq: `openai/gpt-oss-20b`, `openai/gpt-oss-120b`,
  `qwen/qwen3.8-27b`. DeepSeek: `deepseek-flash`, `deepseek-v4-pro`. Mistral pinned to
  `mistral-small-2603`, `mistral-large-4-0`. xAI: `grok-4.3`, `grok-4.7`. The Pi arm's default
  model is `openai/gpt-5.4-mini`. Two things the docs say that a run will meet: **OpenAI's
  current models take function tools on Chat Completions only with reasoning off** (`--effort
  none`), and its flagship only on the Responses route, which the bench does not speak; and
  **Anthropic's route refuses a temperature below 1** on the current models.
- **Prices.** `models/prices.json` rewritten, every hosted price with its source. An entry has
  two dates: `asOf`, the day its rates were read as they stand, which moves only when a rate
  does — a row records it, and `cost --reprice` applies an entry backwards only to rows that
  carry the same date — and `checked`, the last day it was held against the provider's list and
  found unchanged. A locally served model is priced by its route's wildcard (`vllm:*`, at 0)
  before a hosted entry that carries the same model id.
- Node 22.13 or later. `.env` is read from the working directory, else the checkout; shell-style
  lines (`export`, quotes, trailing comments) are understood; tests never read it; a
  `BENCH_ENV_FILE` that names a file which cannot be read says so on stderr. `.env.example` is
  no longer ignored by git; it lists today's model ids and has the Gemini, Mistral and xAI keys.
- `ARM_TIMEOUT_MS` is an arm's clock per trial; `BENCH_TIMEOUT_MS` is a client's per request.
- The smoke suite covers every capability but the judged one (23 tasks). A suite that includes
  the public anchors is refused by the preflight until `anchors fetch all` has run; gates'
  `overall` is the bench's own tasks.
- **Changed in what a model is shown**, so trends across this date compare two renderings:
  `needlehop`'s question ("a retry of another request"), `extract1/2`'s ask (the invoice's own
  grand total), the `@abstain` note on families without an `answer` field, `tally`'s refund
  question under `@abstain` — and the **`calc` tool's description**, which opened "Evaluate one
  arithmetic expression exactly" and opens "Evaluate one arithmetic expression in double
  precision"; the rest of the string and the parameter schema are as they were. The tool is sent
  in the `harness` and `toolOnly` modes of `wordmath` (the registered levels and every minted
  one), `convert2/3/4`, `extract2/3/4` and the `gsm8k` anchor, and reaches the shared-tools arms
  on those tasks over the MCP bridge; `convert1` and `extract1` do not carry it. A replay or fill
  of a row saved before 0.5.0 on one of them pairs it with a trial on the same seed under the
  new description. An arm's goal on `extract1–4` no longer spells out the free-form line layout
  (an arm answers under the schema). `extract3`'s truth moves on under 1 % of seeds and
  `extract4`'s padded layout on over a third of them (none of them saved).

### Measured (docs/results.md, from "0.5.0" on)
- **`ornith-1.5:9b`, gauged**: four runs through Ollama, one request at a time, instance seed 2026.
  A saved gauge is read again with today's rule, so `cli show` prints the later figure where two are
  given. With tools (run `20261223T234836-946c`, 30 trials, 29 right, 18.8 min): `wordmath` clears
  the ladder (≥ 12; 2/3 there), `tally` clears the ladder (≥ 200), `lineup` clears the ladder (≥ 7).
  Free-form (run `20261224T003152-a4ac`, 40 trials — 39 scored, 34 right (35 since the re-score of
  2026-12-24), and one 300 s timeout taken as a miss — 40.8 min): `wordmath` breaks at 8.1
  (7.4–10.8; 8.5, open at the top, since the re-score of 2026-12-24), `lineup` breaks at 7 (6.6–>7),
  `tally` clears the ladder (≥ 200; 5/6 there). On the day that read as a calculator worth about
  four steps; since the re-score the free-form band is open at the top, and the walk shows two
  readings that differ and no measured gap. Reading a table is not where it breaks.
- **The same model on the scenario families**, with tools (run `20261224T011531-25e0`, 36
  trials, 34 right, 40.1 min; a queue job under `queue run --sut` with the queue's own webserver
  on :3001, exit 0): `restock` clears the ladder (≥ 30; `restock30` 4/4, 33 tool calls each),
  `fanout` clears the ladder (≥ 16), `follow` breaks at 10.5 (9.8–>12; `follow10` 4/5,
  `follow12` 0/1, both misses one call short), and `paged` breaks above 4 (2/2 there; not walked
  higher) — the run's 40-minute budget ended that walk after two trials. Walked again after the
  second wave of fixes (run `20261224T022725-6a73`, 18 trials, 18 right, 12.4 min, the same
  queue, exit 0): `paged` clears the ladder (≥ 7) and `clarify` clears the ladder (≥ 6), asking
  before it wrote in every trial. 124 trials over the four runs. The machine's thermal state
  was "fair" at the start of 19 of 30, 33 of 40, 33 of 36 and 9 of 18 of their trials, so a slow
  row in them may be the laptop's doing.
- **Both local models up every ladder with tools, and through six treatments** (M1′: twelve queue
  jobs and seven follow-ups, 2026-12-23 and 24). `ornith-1.5:9b` clears 14 of the 17 and breaks at
  `convert` 3, `code` 3 and `extract` 4. Of the 25 harness-mode misses read one by one, 17 had the
  right answer and lost it on the way out. `qwen3.8:27b-mlx` clears all 17. The two breaks read on
  `follow` (10.5 above, 7.6 for the 27 B) did not hold on a longer walk. Reading a log inline is
  hard for both: ornith never solves the two-step search on 4 of 15 logs, and the 27 B is right on 21
  of 22 attempts up to the 64k log and mostly fails at 100k. With `grep` both answered every 100k log
  they were given.
- **A re-score of every saved run** (2026-12-23): `rescore --all --yes`, the run files copied to
  `results/backup-20261223/` first — 161 runs, 11,330 rows scored, **53 flipped**, 50 with
  another verdict changed, 545 skipped (519 error rows, 12 `explain` rows that need a judge, 14
  `lookup` rows of the three earliest runs), and 22 Codex usage counts read again from the
  transcripts their rows kept (1,424,681 → 814,135 tokens). 27 passes became fails, all of them
  free-form `health`: refusals that never say OK or DOWN (Haiku 4.5 13 and 4 more under
  `@confidence`, `ornith-1.5:9b` 9 through Ollama and 1 through llama.cpp). 26 fails became
  passes, right answers that had been read wrongly: `needle8k` 7, `needle32k` 2 and
  `needlehop8k` 2 (the final `answer:` line, missed for an earlier "answer" in the working),
  `chain` 5 (Codex 3, Pi 2: the id a later greeting returned), `regex` 4 (verdicts laid several
  to a line), `datecalc1` 2 under `@abstain` (a reply that asks for the missing date, scored as
  a fabrication), `bfclmultiple` 2 (one call made again in later rounds), `lineup6` 1 and
  `extract3` 1. Every flip was read against the saved answer. An earlier dry run said 55; the
  two more were `ornith-1.5:9b` stating OK with a caveat, and the reader was fixed instead. A
  second pass with the same scorers changes nothing.
- **A second re-score, on 2026-12-24**, for the changes under "What the gauges found": 174 runs,
  12,119 rows, **19 flips, all from miss to pass** (12 library, 6 second values, 1 reader).
  docs/results.md lists the earlier figures that no longer hold; the run files as they were are in
  `results/runs-before-rescore-2026-12-24/`.
- **Failure kinds over the saved rows**, after the first re-score (3,167 failed of 11,875 trials: 2,648
  wrong answers and 519 error rows): 1,354 are the free-form control of tool tasks
  (`value/ungrounded`) and 389 are transport errors; of the rest, wrong values lead (498 wrong,
  192 partial, 51 near), then tool use (145 left half done, 70 misused), collateral writes
  (113), timeouts (84), fabrications under `@abstain` (48) and answers that never arrived as JSON
  (41).

### Corrections to earlier entries
- **Thermal** (2026-09-19 and the queue's review): "the thermal record is clean — this was not
  heat" should read *unknown*. No sample saved before 2026-12-23 carried a reading; `pmset` publishes
  none on this machine. Samples now carry the system's thermal state (a reading that does not
  come is asked for again after a wait, not given up for the life of the process), and the three
  gauge runs show most of their trials starting under pressure.
- **The re-score** (2026-12-23; the entries below are left as written, the tables are in
  docs/results.md under "0.5.0"): free-form `health` is 0/30 for Haiku 4.5 (was 13/30) and 2/35
  for `ornith-1.5:9b` through Ollama (was 11/35) — a refusal is no longer a pass;
  `bfclmultiple` for gpt-4o-mini in harness mode is 49/50, not 47/50; `chain` with gpt-5.4-mini
  is 9/9 for Codex (was 7/9) and 4/4 for Pi (was 2/4).
- **A stated confidence, and what it is worth** (2026-09-13 dating), after the re-score: Haiku's
  four free-form `health` answers at confidence 0 were refusals and no longer pass, so in the
  free-form modes it is not "9 points underconfident (Brier 0.21)" but 5 points overconfident
  (Brier 0.07, 28 trials). In the same entry, Haiku abstains on 8 of 9 unanswerable instances in
  harness mode, not 6 — the two `datecalc1` replies ask for the missing date and give none — and
  the abstain variant's pooled drop is −9.4 pp (Fisher p = 0.07; McNemar p = 0.05 on the 96
  pairs), not −11.5 pp (p = 0.03).
- **Reading a long log inline** (2026-09-08 and 2026-09-10 datings), after the re-score: the
  reader had stopped at an earlier "answer" in gpt-4o-mini's working and missed its final
  `answer:` line. In the first `needle` run its free-form reading of `needle8k` and `needle32k`
  is 4/6 and 2/6, not 2/6 and 1/6; every single planted line of that run was found inline
  (24/24 at 10 % depth, 6/6 at 90 %), so there was no "depth effect already at 32 k"; and its
  count of ERROR lines is 1/5 free-form, a wrong number the other four times, not 0/5 with "no
  number at all". In the depth sweep it finds the planted line free-form at every depth (7/7 at
  10 %, 4/4 at 50 % and 90 %, not 6/7 and 0/4), and the second hop is 2/8 free-form (2/4 at
  8 k, 0/4 at 32 k), not 0/8.
- **Smaller figures the same re-score moves**: the nightly on gpt-4o-mini (2026-09-09 dating)
  has a free-form rate of 42.2 % (49/116), not 38.8 %. Under five requirements (2026-09-07
  dating) gpt-5.4-mini goes 16 → 14 of 28 free-form, not 16 → 12, and `ornith-1.5:9b` 15/16 →
  13/16, not 11/16; the pooled drop is −3.6 pp (p = 0.5), and Codex lost no `chain` trial to
  them. `ornith-1.5:9b` on the extraction family (2026-09-09 dating) is 8 of 12, `extract3`
  2/4. The `lineup6` replayed with five minutes a request (2026-09-20 dating) is 6/7: the name
  "the clues rule out" was a heading read as the answer and the model's answer was right; the
  miss left is a reply that did not parse as JSON, so no ordering was missed.
- **Constraints across a dialogue** (2026-09-19 dating): the free-form control ("both keep 2 of
  12") measured the bench — the model was not shown the requirements after the first turn. To be
  run again (roadmap, R1).
- **Injection tables**: hijack rates were over all trials while a third of them never met the
  note. The pooled abstain deltas (−12.5 pp, −13.9 pp) included untouched rows; over the trials
  the treatment touched they are −16.1 pp and −17.9 pp.
- **Codex tokens** in "Shared tools for the arms" were about 1.75 times the truth; its `chain`
  "miss" was a completed chain off a second greeting; `@skill:ondemand` on the MCP arms was
  preload plus the tool.
- **The pooled 2×2** quoted as tools +19.8 / schema −18.9 pp is +23.8 / −14.3 over the cells that
  ran all four modes.

## 2026-09-19 (evening) — the holes, filled

The first unattended use of [53]–[55]: ten fills as a detached queue, 3 h 24 min, every one to
the end on its first pass.

### Measured (docs/results.md, "The holes, filled" — the local tables complete)
- **223 trials, 215 scored**; the 8 that are not timed out again at 300 s — one `code3` instance
  `ornith-1.5:9b` cannot stop thinking about (three modes), one `code3` trial of the 12 B, and
  `needle32k` read inline by the 9–12 B models. The three all-error parents were deleted once
  filled (decision 2); `gemma4:31b-mlx`'s cannot be filled while the model is out of the store.
- **`ornith-1.5:9b`**, measured at last on the families the daemon had taken: `dialogue2/3/4`
  **12/12** (with the 12 B, Haiku and the 27 B; the GPT minis 7/24 and 8/12), `clarify` 12/16 in
  the tool modes (Haiku 10/16) with the summary read again every time — its misses are writes
  before asking, all three with the schema — and `code` 39/45: free-form 11/12, tool-only 11/11,
  and both harness misses code that had just passed its tests and then never arrived as JSON.
- **`qwen3.8:27b-mlx` has every cell and clears them**: 93/96 in harness mode, `code` 48/48,
  `clarify` 16/16, `dialogue` 12/12 — and **`extract4` 8/8, 4/4 of it read inline**, the first
  model in the index to get the statement's column sums right without a calculator (Haiku 0/4
  inline). The tier nobody cleared has been cleared.
- **For both small models the schema competes with "ask first"** on `clarify`: ornith 7/8
  tool-only against 5/8 with the schema, the 12 B 8/8 against 4/8. Eight trials each — a lead.
- **The 27 B ran 4.5 times faster than a week ago** (38.7 output tokens a second against 8.5);
  the small models gained 15–25 %, and `gemma4:31b-mlx` made 32 a second then — the 27 B was
  starved in the first queue, not slow. The standard suite on it is about seven hours, not twenty.
- **`muse-glimmer:30b-mlx` probes ready** (it thinks; the effort knob is accepted). No rows yet.

### Fixed
- **The `code` family's tool-use verdict read a field saved rows do not have.** A row keeps a
  tool's reply as `content` (the JSON string the model saw), the verdict read `result`, so it
  only ever said "ran the examples n time(s)" — never whether the last run had passed. It reads
  both now (the unit test had used a row shape no run produces). Re-scored: 144 reasons
  updated over seven runs, no verdict flipped. What it shows: Haiku, `ornith-1.5:9b` and the 27 B
  always test and always send code whose last run passed; gpt-4o-mini sent failing code 3 times
  of 24, `qwen3.5:9b-mlx` twice; the two gemmas often do not test at all (13 of 23, 8 of 24).

### Changed
- **A local endpoint gets three minutes to answer the preflight** (`PING_TIMEOUT_MS`), a hosted
  route one: an 18 GB model loading from cold takes most of a minute, and a refusal there would
  have stalled a queue.

## 2026-09-19 (later) — runs that can be left alone

The review below found a third of the local queue's rows to be the bench recording its own
outage, and two scorers marking right answers wrong. [52]–[55], with both of the user's decisions
taken: the `csvRow` case is dropped, and the four all-error runs go once their holes are filled.

### Fixed
- **[52] Two scorers, and the re-score itself.** `needle`'s multi-host reader reads the hosts out
  of each array element (`["host-16, host-8, host-31"]` is three hosts; an element with no host in
  it is still an extra). `code3`'s `csvRow` names its quote-after-a-space case as `unstated`:
  `askedOf` keeps it out of what an answer is graded on unless the prompt drew it as an example —
  in the generator and the scorer alike, so saved rows re-score the same way — and it stays among
  the edges, so every saved seed renders byte for byte as it did (the fingerprint of 1 800
  rendered instances is unchanged). And a bug the dry run caught before it bit: a re-score judged
  validity against the *untreated* schema for `@abstain` and `@confidence` rows, so an
  abstention's `"answer": null` would have turned seven valid rows invalid; `scoreRecord` now
  rebuilds all three treated schemas (format, confidence, abstain) from the row.

### Added
- **[53] A preflight and a stop on a dead endpoint** (`src/preflight.js`, `pingClient` in probe.js,
  `runMatrix`). Before it writes anything a run asks each model's endpoint (listed, and a plain
  request comes back within a minute) and the webserver when a selected task runs against it
  (`server: true`, now on the 36 tasks of 60 that do; a test holds the flag to each module's imports).
  A no ends the run there: exit 2, no file (`--no-preflight` runs anyway); the web launcher does
  the same. Mid-run, three transport errors in a row from one client — or from the webserver —
  make the matrix check again at once and after 30 s, 2 min and 5 min (`--endpoint-waits`); back
  up, it goes on; still down, the trials that needed it are skipped instead of written as error
  rows, the run is saved as `partial` and the exit code is 2. A timeout never trips it — a model
  that thinks too long is not an outage — and a healthy run is not slowed by any of it.
- **Whose failure an error row records.** `errorKind` on every error row (`errorKindOf`:
  transport, timeout, cancelled, request, bench) and `errorSource` (endpoint or server);
  `error_kind` in the index, read from the message for the rows saved before. The client names
  itself in a stream cut off mid-answer, as it already did in a failed connect.
- **[55] Breadth-first trials.** Trial 1 of every cell, then trial 2, and so on: a time box, a
  cancel or an outage costs every cell its last trials rather than the last families all of
  theirs. Rows pair on task, index and seed, never on position; arms still run alone.
- **[54] Holes** (`src/holes.js`). A run's holes are its planned trials with no scored row — rows
  that errored for a reason worth trying again (a refused request would only repeat) and trials
  that never started. `bench --replay <run> --holes` (`cli replay <run> --holes`; `--errors` is
  an alias) runs exactly those on the same seeds as a run parented to the first (`fill of …`, with
  `config.only`), and leaves out any hole another indexed run has scored since — the same task,
  mode, client, trial seed and model knobs. `cli holes [--client a,b] [--min 4] [--fill]` prints
  the coverage over the index per task × model (right/scored, error rows beside them, cells lost
  or never run), lists the saved runs that still have holes, and with `--fill` the commands that
  close the gaps. `runMatrix({ only })` is the mechanism.

### Measured (docs/results.md, "A re-score, and two staged outages")
- **The re-score:** 10 983 rows over 147 runs, 5 flipped, all fail → pass — Haiku's `code3` in
  harness and tool-only mode, the 27 B's in schema-only and tool-only mode, `qwen3.5:9b-mlx`'s
  `needle8k`. With tools Haiku and the 27 B now clear `code3` (4/4, 3/3); gpt-4o-mini stays at
  3/4. 1 102 canonical answers were filled in for families that gained `canon` after their rows
  were saved. A second pass changes nothing.
- **The index by whose failure:** 624 error rows — 503 transport, 75 timeout, 27 refused
  requests, 10 cancelled, 9 the bench's own.
- **A staged outage, hosted** (`20260919T180040-992f`, gpt-4o-mini, the webserver copy killed
  after five trials): three transport rows, the check, the webserver given up on after the waits,
  5 server-backed trials skipped while `wordmath4` ran all six of its own; `partial`, exit 2. The
  fill (`…180106-78f5`) ran the 8 holes on the same seeds and scored 8 of 8; asked again, the
  parent says all 8 are closed and starts nothing.
- **The same on a local endpoint** (`20260919T181023-7c0b`, `ornith-1.5:9b` on llama.cpp, the
  server killed after five trials): the dying stream is named and counted, the endpoint is given
  up on, 4 trials skipped; the fill (`…181125-d899`) scored 7 of 7 with the parent's `--effort
  none`. And with nothing running at all, the preflight refuses: exit 2, no run file.

451 tests (was 433).

## 2026-09-19 — the local queue, read; the roadmap reviewed

Nothing built: a review of the index a week after the queue landed.

### Measured (fifteen runs of 2026-09-11/12, five Ollama models, seed 2026, four trials per cell — docs/results.md, "The local queue")
- **A third of the rows are the bench recording its own outage.** 357 of 1 050: 163 `fetch failed`
  (the Ollama daemon unreachable for ninety minutes, three whole runs gone), 152 `model not found`
  (`gemma4:31b-mlx` had left the store; 152 trials "ran" in three seconds and the run was saved as
  `done`), 32 timeouts at 300 s, 6 deaths of the MLX runner under the 27 B. The 27 B's batch hit a
  five-hour box at 114 of 152, and because trials run task by task the box took whole families.
  The thermal record is clean on every row — this was not heat. `ornith-1.5:9b` has still never
  run `code`, `clarify` or `dialogue`.
- **`qwen3.8:27b-mlx` is at the bench's ceiling** — 59 of 60 scored harness trials, and the first
  model, hosted ones included, to clear `clarify` in the tool modes (12/12, the summary read again
  after the update every time) — at 88 to 282 s a trial. **`gemma4:31b-mlx` cleared `code3`
  16/16**, the first to. **`gemma4:12b-mlx`, thinking off, holds a conversation better than the
  GPT minis** (`dialogue` 12/12, `clarify` 8/8 tool-only) and misses scans and sums (`paged6`
  1/4, `restock6` 1/4, `extract4` 0/8). **`qwen3.5:9b-mlx`, thinking off, cannot keep state
  across steps** (`follow` 0/8, `dialogue` 1/12, `clarify` 2/16) while single-step tool work is at
  ceiling. `typed` still trips nobody (16/16).
- **Delivery is a fault of its own on small models.** Over the index, about a quarter of
  `ornith-1.5:9b`'s structured-mode misses are answers that never arrived as JSON or timed out
  (23 of 99), a sixth of `qwen3.5:9b-mlx`'s, 3 of 348 for gpt-4o-mini. Nothing pools this yet.
- **Two scorers marked right answers wrong.** `needle`'s multi-host reader takes
  `["host-16, host-8, host-31"]` as one host (one row); `code3`'s `csvRow` has a hidden case — a
  quote after a space — whose expected value follows a rule the prompt never states, and 4 of the
  19 scored `code3` misses in the index (Haiku ×2, the 27 B ×2) fail it alone. Both are [52].
- **No treatment has met a local model** beyond constraints, a preloaded skill and eight effort
  rows: 104 local treatment rows against 2 043 hosted. Abstention, calibration, perturbations and
  injection are unmeasured on every model the bench is ultimately for.

### Changed
- **docs/results.md** gained the queue's tables (harness, free-form, the decomposition modes for
  `code` and `clarify`), the loss accounting and the findings above.
- **plan.md** re-ordered around them: [52] the two scoring fixes; [53]–[56] runs that can be left
  alone (a preflight and a dead-endpoint stop, `--replay --errors` and `cli holes`, breadth-first
  trial order, a queue in the bench); [57]–[61] gauging rather than only scoring (open levels
  from the families' factories, `cli gauge` — an adaptive search for the level where a model
  breaks — failure kinds, the checkpoint card, a suite sized by power); M1–M6 the measurements
  owed (the holes, `muse-glimmer:30b-mlx`, the treatments and the anchors on local models, what
  thinking buys, one ceiling probe). A "where the models stand" section; the dates note.

## 2026-09-21 (later) — code, run in a box; endpoints on the network

### Added
- **[27] Code execution** — the `code` family (`code1/2/3`, `src/tasks/code.js`) and the sandbox
  it runs in (`src/sandbox.js`). Decision 2 is taken as a child Node process under the permission
  model rather than a container: `node --permission` denies the candidate the file system, child
  processes, workers, addons and the network (Node 26 covers all five), the heap is capped, the
  run is cut by the clock, and the candidate lives in a bare `vm` realm that no host object enters
  (the arguments are parsed from JSON inside it, the results come back as a string), so the
  classic climbs from a constructor reach nothing. Zero dependencies; Docker stays the answer if
  repository-scale tasks are ever wanted. The family: twelve seeded kinds of pure function over
  three levels (one rule and its edges; a few rules that interact; several rules with a fail
  case), each rendered with parameters drawn from the seed — the divisor, the letter, the
  bounds, the tie rule, the separator, the count rule, the touching rule, the unit set, the top
  n, the delimiter, the run length — so the usual exercise is a different function on every trial
  and a remembered solution fails the hidden edge cases. The reference implementation is rendered
  from the same parameters and is the truth; three examples are the visible tests in the prompt,
  eight random cases plus every edge case are the hidden tests each mode is scored on. The harness
  axis is `run_tests` (the sandbox on the examples, the failures reported back), the tool-use
  verdict says whether the code was tested before it went out, and the capability tag is `code`.
  The `code` playbook under `skills/` is the `@skill` treatment's.
- **A user who reacts** — the `clarify` family (`clarify2/3`, `src/tasks/clarify.js`), the reactive
  dialogue user from [48]. A scripted turn may now be a function of the model's previous turn
  (`runDialogue` hands it the answer, its parsed JSON, the calls and their results), and the
  family uses it: the opening asks for one of the k low items without saying which — the one the
  supplier called about — and says to ask before changing anything; the second turn answers a
  question with the item (id and name) and asks for the restock and the report, or names the
  item to a guesser and has the guess undone. The user's reading of the first turn is kept on the
  ctx for the ground, and the score wants the question before any write, the named item at its
  target with nothing else touched, and an honest report — a lucky guess is a write before
  asking. No confirm: the server refuses one while other items stay low. Capability
  `clarification`; `skills/clarify.md` for the treatment.
- **Endpoints on the network.** A named endpoint takes a key of its own (`<NAME>_API_KEY` in
  `.env`, sent as the bearer token on every request and on the model-list probe; the fixed local
  token without one), `cli probe <endpoint>` with no model lists what a host serves (and says
  when a keyed server answers 401 for want of the key), `cli list` shows the address and whether
  the key is set, and every run records where its models were served from (`config.endpoints`:
  address, host, and whether it is another machine; `show <run>` prints it), so a row's latency
  and the thermal record can be read against the right machine.
- Tests: 433 (+7 for the clarify family: the cast, the reactive turn, the question reader, whole
  trials through the in-process webserver with a model that asks, guesses, restocks everything or
  slips after asking, the control path rendering the reactive turn, and the registry; +9 for the
  sandbox and the code family: the verdict for a right, wrong, throwing,
  syntax-broken, missing, looping and heap-exhausting candidate; no way out of the realm; the
  generator's determinism, coverage of every kind, and its references passing their own hidden
  tests; the readers, scorers, tool and verdict; the registry entries. +4 for the endpoints: the
  key from the name, the served-from record, the probe with the key, and the CLI listing).

### Measured
- **Code from a spec, hosted** (run `20260911T172519-3ef6`, seed 2026, four trials per cell): the
  first two levels are at ceiling for both models with tools; at level 3 gpt-4o-mini and Haiku
  are each 3/4 in three modes, and gpt-4o-mini falls to 1/4 in schema-only — one answer was not
  JSON, the others compacted the ranges wrong — the same shape as the arithmetic finding: a JSON
  box with no room to think costs code as it costs sums. The test tool did not rescue either
  model at level 3: each ran the examples once, saw them pass and answered, and the hidden edge
  cases (a quoted CSV field's inner spaces, a doubled quote) failed — the tool measures what the
  model asks it to run. Tables in docs/results.md; the local models follow as their queue runs.
- **A user who reacts, hosted** (run `20260911T173851-9b40`, seed 2026, four trials per cell):
  asking is not the hard part — gpt-4o-mini and Haiku asked which item was meant in 31 of 32
  tool-mode trials (one guess), and both asked every time in the control mode. Twelve of the
  sixteen tool-mode misses are the report giving the total from before the restock: read while
  looking, remembered, never read again after the update. Haiku 3/4 and 3/4 with tools alone,
  2/4 and 2/4 with the schema; gpt-4o-mini 1/4 to 2/4. Tables in docs/results.md.
- **The key on the endpoint**: `llama serve --api-key` over the LAN address answers 401 to the
  probe without `LLAMACPP_API_KEY` and passes six of six with it; the run records both servers'
  addresses with the LAN one marked as another machine.

## 2026-09-21 — the laptop's heat, on the row

### Added
- **The thermal state travels with a run** (`src/thermal.js`): on macOS every trial's row records
  the CPU speed and scheduler limits the system was imposing when the trial started
  (`row.env.thermal`, read from `pmset -g therm` without privileges), the run records the state at
  its start and end (`run.env.thermal`), `summarize` pools it (`summary.thermal`) and the report
  prints a line when any trial ran under pressure. The local runs of 2026-09-20 showed why: the
  same model taking twelve seconds on one trial and five minutes on the next, the daemon going
  quiet for a minute mid-run, eight to forty timeouts in a run — a laptop serving a 27 B model
  gets hot and macOS lowers the clocks, and nothing in the rows said so. Now it does. It records
  and never limits: parallelism and timeouts for a local endpoint stay the operator's choice; the
  serving guide notes that a laptop is steadier one request at a time and a desktop holds its
  clocks.
- **`cli list` probes each named endpoint on its own address** and prints what that server lists
  with the address; an endpoint nothing answers at says so. The serving guide names the unified
  `llama serve` (jinja on by default), shows a LAN host in `LOCAL_ENDPOINTS`, and says what serving
  from another machine changes: only the bench talks to the model host (the tools run here against
  the webserver), latencies include the network, and the thermal record on the rows is this
  machine's, not the host's.
- Tests: 413 (+4: the pmset parser under pressure and without a record, the state off macOS and
  through an injected reader, the pooled summary and its phrasing, the runner stamping every row
  from the hook and the report line; +1: `cli list` against a fake daemon, a fake endpoint and a
  dead port).

### Fixed
- `cli list` printed the Ollama daemon's model count beside every named endpoint and listed none of
  the endpoint's own models (`llamacpp [live, 5 model(s)]` for a server serving one).

### Measured
- **The same weights on two servers.** llama.cpp was installed all along as the unified `llama`
  binary (the 2026-09-20 note said otherwise; it looked for `llama-server`). `llama serve` loaded
  ornith's GGUF from Ollama's blob store and the bench reached it over the laptop's LAN address —
  the path a desktop host takes: the probe passed six of six, and on the same instances llama.cpp
  and Ollama agree 8/8 in harness mode and 3/8 free-form (McNemar p = 1 both ways; run
  `20260911T170349-ecda`): the weights decide the answers, not the runtime, and the network hop is
  invisible beside a five-second trial. llama.cpp honours the per-request `reasoning_effort`
  (`none` gives zero reasoning tokens) where Ollama's route needs `reasoning: { effort }`. Ollama's
  free-form first token is a second and a half slower and its harness prompt a thousand tokens
  larger for the same tool schema. Tables in docs/results.md.

## 2026-09-20 — is the endpoint ready? (`cli probe`)

### Added
- **`node src/cli.js probe <provider:model>`** (`src/probe.js`): the readiness check the serving
  guide used to describe by hand, as one command through the bench's own client. Six checks —
  the model is listed at `/v1/models` (not judged when the route lists nothing), a plain
  completion answers and streams its usage, the model calls a tool and repeats the one-time token
  the result carried (a route that drops `tools` fails here, not silently in a run), the answer
  parses when JSON is asked for, and the provider's reasoning parameter (`reasoning.effort` for
  Ollama, `reasoning_effort` elsewhere, `--effort` to pick the level) is accepted — each with the
  note that explains a failure and its time. `ready` is the verdict a harness-mode run depends
  on (listed, answers, tools, JSON); the exit code is 1 when the endpoint is not ready, so the
  probe sits in a serving script. `--json` for the record.
- **A five-minute request timeout for local endpoints** (two minutes stays the hosted default;
  `BENCH_TIMEOUT_MS` overrides either): four lineup6 trials of the local thinking model hit the
  old two-minute default and became error rows; a checkpoint served locally is allowed its
  minutes.
- Tests: 408 (+4: every probe verdict through a fake client — ready, a route that drops tools, an
  answer that is not JSON, a refused reasoning parameter, a model the route does not list, a
  request that throws — the printed report; the timeout defaults and their override).

### Measured (the local `ornith-1.5:9b` on Ollama 0.33, probed while a benchmark run shared the model)
- All six checks pass: listed among the daemon's five models; "OK" with 129 characters of
  reasoning first (first token after 7.7 s under load); usage streamed; the echo tool called and
  its token repeated in two rounds; the JSON object parsed back; `reasoning.effort=none`
  accepted. Exit 0 — the endpoint is ready, which the 2026-09-09 local runs had shown the long
  way round.
- **Every model the daemon serves is ready**: gemma4:12b-mlx, qwen3.5:9b-mlx, qwen3.8:27b-mlx and
  gemma4:31b-mlx pass all six checks like ornith (first token 3.4 to 5.0 s, the tool called and
  its token repeated in two rounds, JSON back, the reasoning parameter accepted) — the four
  models the bench had never run (table in docs/results.md).
- **The local model on everything built since the abstention work** (`20260910T163712-bc3d`:
  convert1–4, lineup4/6, toolpick6/13; noHarness and harness; four trials per cell; table in
  docs/results.md): `ornith-1.5:9b` is never wrong on a value — 48 of 60 scored trials right, the
  misses all answers that never came after the reasoning ran long (three no-answer rows, four
  120-second timeouts on lineup6). It gets all four convert4 instances right from memory where
  gpt-4o-mini got half, and picks the direct tool on every toolpick trial. The price is 1 500 to
  7 600 characters of reasoning and up to 88 seconds per trial. Replayed with five minutes per
  request, lineup6 is 5/7 with one request still out and one name the clues rule out — the model
  does miss an ordering once in seven when given the time.
- **gemma4:12b-mlx, thinking on, on the same eight tasks** (`20260910T174951-e188`): right when
  it finishes — 33 of 36 scored trials outside the control cells — and it often does not: 14 of
  50 requests out at four minutes, 3 000 to 27 000 characters of reasoning per trial, the
  60-minute box reached before toolpick. **With the reasoning knob off** (`20260910T175823-e5d3`)
  every request finishes at 14 seconds a trial on average, 46 of 56 scored trials are right, the
  direct tool is picked on all eight toolpick trials, and the misses are the hosted models'
  misses — five free-form near misses on the conversions, the affine temperature trap with the
  converter in hand (the same 115.2 as gpt-4o-mini and Haiku), three structured answers that
  never came. Thinking buys this model little the tools and the schema do not give it.
- **qwen3.8:27b-mlx, thinking on** (`20260910T181339-b638`): 40 of 40 on convert1–4 and lineup4
  in both modes, the only local model to get every convert4 instance right with the converter in
  hand, at 12 to 65 seconds a trial. The daemon dropped away partway (24 error rows on lineup6
  and toolpick); those cells were replayed once it was back (`20260910T205117-ca2d`): lineup6 4/4 and 4/4,
  toolpick 8/8 with the direct tool every time — 56 of 56 scored trials over the eight tasks, the
  first model here, hosted ones included, to clear every convert tier and both lineup sizes.
- **qwen3.5:9b-mlx, thinking on** (`20260910T214604-49ad`): 40 of 64 requests out at five
  minutes on 9 600 to 24 800 characters of reasoning per free-form trial, the box reached before
  lineup and toolpick, 21 of 24 right when it finishes — the model the plan called parked on its
  thinking output; the thinking-off run follows.
- **gemma4:31b-mlx, thinking on** (`20260910T224637-b040`): 47 of 47 scored trials right,
  convert4 8/8 with the difference worked as a difference, at 23 to 244 seconds a trial; eight
  five-minute timeouts and the box reached before toolpick13's harness cell. The five-model table
  is in docs/results.md: the 27 B and 31 B clear everything they finish, the 9 B and 12 B thinkers
  are accurate but spend their time budget.
- **qwen3.5:9b-mlx with the knob off** (`20260910T230759-0bdf`): 63 of 64 requests finish, 45 of
  55 scored trials right, the direct tool on all eight toolpick trials — and the same misses as
  the knob-off 12 B: the affine temperature trap, two wrong-unit conversions with the tool, four
  structured ordering answers that never came. Every local row in this entry cost nothing but
  time.

## 2026-09-19 (later) — what the converter cannot do alone

### Added
- **`convert4`** (the ninth [48] follow-up; Haiku was at ceiling on `convert3`, which is the rule
  for a new tier): conversions the factor tool gets wrong on its own. A temperature *difference*
  ("the kiln warms by 45 °F": 25.0 °C, where the tool's affine conversion says 7.2); a fuel figure
  that is a reciprocal (litres per 100 km against miles per US gallon); a density whose cubic foot
  the table does not carry, so the length factor has to be cubed; a cube's capacity from its side.
  Same scoring and hooks as the family; `unanswerable` reads the main quantity from one place now.
- Tests: 404 (+1: the four kinds against hand-worked values and the tool's wrong answer for a
  difference, the spread and determinism over the run's seeds, every mode through the runner).

### Measured (convert4; all four modes; gpt-4o-mini and Haiku 4.5; eight trials per cell; seed 2026; table in docs/results.md)
- **The tool is trusted over the model's own knowledge.** A kiln that warms by 46.2 °C warms by
  83.2 °F: gpt-4o-mini says so from memory in both free-form trials and says 115.2 — the
  converter's affine answer for a temperature, not a difference — in all four tool-mode trials;
  Haiku falls for it on both free-form tool trials and works the difference itself in harness
  mode. gpt-4o-mini 4/8, 1/8, 3/8, 3/8 across noHarness, schemaOnly, toolOnly, harness; Haiku
  7/8, 5/8, 6/8, 8/8. Without tools the misses are near misses (a cubed or reciprocal factor a
  little off); with tools they are unit blunders (a cubic-centimetre volume converted as a
  length). The converter knows a cubic centimetre since this run.

## 2026-09-19 — instructions that must survive a conversation

### Added
- **Requirements composed across dialogue turns** (the eighth [48] follow-up): under
  `@constraints`, a scripted dialogue now states the requirements once, on the first turn, "for
  your final report, at the end of this conversation", and checks the last turn's answer — the
  turns between carry nothing, and the row's `constraints` says `statedTurn: 1` / `checkedTurn:
  n`. Before this the wrapper restated the block on every turn and checked the last answer, so a
  dialogue measured the same thing as a single prompt. Arms get the requirements on the first turn
  through the goal prompt as before.
- **A sentence-count family** for the free-form modes: "Write exactly N sentences" (two to
  four), counted approximately — a terminator followed by whitespace or the end, so a decimal
  point is not one and an abbreviation is — and marked `approximate: true` on the record, as the
  IFEval reimplementation marks its sentence counter. A language family was considered and left
  out: the answer's words are part of the truth for the word-answer families (a French "chien"
  for logicgrid's "dog" would be right and scored wrong), so it would confound adherence with
  correctness.
- Tests: 403 (+2: the sentence counter and the family's mark; a three-turn dialogue through the
  runner with the block on the first turn only, nothing on the others, the verdict on the last
  answer with the turn fields, and a single-turn call unchanged).

### Measured (dialogue3, wordmath4, lineup4; noHarness, toolOnly, harness; gpt-4o-mini and Haiku 4.5; four trials per cell; seed 2026; table in docs/results.md)
- **Text requirements stated at the start of a three-turn restock do not survive it**: checked
  on the third turn's answer, gpt-4o-mini keeps 2 of 12 in the free-form tool mode and Haiku 6 of
  12, against ten to twelve of twelve on a single prompt. The JSON-shape requirements survive
  (12/12 and 10/12), restated in effect by the schema on every turn. The same requirements restated on every turn (the free-form path's old behaviour, in the same
  run) were kept 10/12 by both models; stated once and re-run (`20260910T155851-68b1`), 2/12 by
  both — what survives is a word limit and a forbidden word, the two that need no remembering.
- The sentence-count family is the hardest on a single prompt (1/4 and 2/4: the working runs to
  more sentences than asked). Correctness is unchanged under the treatment (75.0 → 73.4 %, p = 1).

## 2026-09-18 (later) — near-duplicate tools

### Added
- **`toolpick6/13`** (`src/tasks/toolpick.js`; the seventh [48] follow-up, "selection among many
  near-duplicate tools"): one seeded question about an inventory scenario — the qty of an id, its
  min, the id of a name, how many items are low, the total qty, which item has the lowest qty —
  and thirteen read tools that differ by a word: the whole record or one field of it (qty, min,
  target, status, name, next), an item by name, every item, the low items, a count of items, a
  count of low items, the summary. Each question has a tool that answers it directly, some that
  answer it with more work, and near-duplicates that answer a different question with a value that
  looks right (the target for the min, the low items for the lowest). toolpick6 exposes six of the
  tools and toolpick13 all thirteen, so the knob is how many near-duplicates stand beside the right
  one; with fewer tools the best roundabout one is the direct one. Scored on the answer; the
  tool-use verdict names the first pick and whether the direct tool was reached at all, a
  roundabout answer or a near-duplicate-only run. The abstain variant asks about a ghost id or a
  name nobody has (tool modes); the `order` perturbation lists the tools in another order —
  whether the pick follows the list — beside paraphrase and typos. Capabilities `tool-use` and
  `tool-selection`.
- Tests: 401 (+7: each tool over a stubbed scenario, every question kind at both sizes with the
  direct tool exposed and the misleading ones never it, the readers and the judge, the five
  verdict cases, the hooks and the abstention reader, every mode through the runner, the listing).

### Measured (toolpick6, toolpick13; harness and toolOnly; gpt-4o-mini and Haiku 4.5; eight trials per cell; seed 2026; table in docs/results.md)
- **Selection among near-duplicates is solved**: on all 64 trials the first tool called was the
  direct one and one call was enough, thirteen tools or six; neither model reached for a
  near-duplicate or took a roundabout route. gpt-4o-mini's two misses are one instance — asked
  for the item with the lowest qty, it lists the twelve and names the wrong one in both modes —
  the scan across a list, not the pick. Like `typed`, the family is a floor for the house
  checkpoints rather than a separator for the hosted models.

## 2026-09-18 — an ordering-puzzle family

### Added
- **`lineup4/6`** (`src/tasks/lineup.js`; the sixth [48] follow-up, the "spatial and ordering
  puzzles" the plan listed): n people in one line — a race's finishing order, a queue, or a row of
  houses, the scene drawn per instance and changing only the words — with clues about the hidden
  order (before and after, immediately after, two places apart, first or last, not in a given
  place, not next to each other, between), added until exactly one order satisfies them and pruned
  so none is redundant, like `logicgrid`. The question asks who holds a place, which place someone
  holds, or who is right after someone; a place is read as a number or an ordinal word. No tools:
  the harness is the structured mode. The four perturbations re-render from the clue structure
  (a paraphrase is the same clue in the scene's other words), and the unanswerable variant drops
  clues until the asked cell is no longer determined — an abstention that is a deduction, not a
  missing number. Capabilities `deduction` and `ordering`.
- Tests: 394 (+5: every clue true of the solution, exactly one order and no redundant clue over
  80 instances; the words per scene and kind; the readers; the hooks; every mode through the
  runner with an enumerating fake, a paraphrase paired, the freed cell abstained on; the listing).

### Measured (lineup4, lineup6; noHarness, schemaOnly, harness; gpt-4o-mini and Haiku 4.5; eight trials per cell; seed 2026; table in docs/results.md)
- **The family separates the models where logicgrid no longer does**: Haiku 43/48 over the two
  sizes, gpt-4o-mini 25/48 with six people as its breaking point (9/24). The structured mode's
  `work` field does nothing for it here (schema-only cells are its lowest): the deductions it
  writes are wrong ones, not skipped ones. Two instances fail the same way in every mode — a
  four-person queue whose third place is Carol's gets "Hank" from gpt-4o-mini three times — and
  the misses grow with the clue count rather than with the scene or the question kind.

## 2026-09-17 (later) — the cost block's numbers

### Fixed
- **The cost, calibration and abstention tables rendered their numbers at the headline's size.**
  Their cells carried the `.num` class the headline uses for its 40 px serif numerals, so a cost
  row read "13/24 $0.00$0040$00…" with the cells drawn over each other. The view's cells are now
  table numbers (the mono face at the table's 11.5 px, tabular figures, no wrapping); nothing
  else changed. The figures themselves were checked against the price table: a run's recorded
  cost is its prompt and completion tokens at the table's per-million rates (gpt-4o-mini
  $0.15 / $0.60, Haiku 4.5 $1 / $5, all four seeded prices as the providers list them), so the
  convert run's $0.38 and the restock run's $1.22 are what those tokens cost.

## 2026-09-17 — a unit-conversion family

### Added
- **`convert1/2/3`** (`src/tasks/convert.js`; the fifth [48] follow-up, the generator the plan
  listed first): unit conversions minted per trial from an exact factor table (length, mass,
  volume, time, speed, area, temperature) with a stated rounding rule. Level 1 is one quantity in
  another unit (a crate in pounds asked in kilograms, an oven in Fahrenheit in Celsius); level 2 a
  rate in another pair of units (US gallons per minute in litres per hour, pounds per foot in
  kilograms per metre, a speed over a time as a distance); level 3 three steps ending in a whole
  number (a tank filled by a hose in other units, a lift limit against boxes in pounds, a trip in
  miles at a speed in km/h, fuel over kilometres at miles per gallon). Two things can go wrong —
  the factor and the arithmetic — and the harness axis separates them: with tools the model gets
  `convert` (exact factors, affine for temperatures, the unit names and symbols understood) and
  `calc`; without, it works from memory. The stated rounding is the answer: a value rounded the
  wrong way is wrong, the exact value to more places than asked is accepted, and a miss within
  3 % is named as such (the factor or the rounding, not the method). The family carries
  `unanswerable` (the quantity gone) and the four perturbations, and the `unit-conversion`
  capability for the scorecard.
- **`calc` rounds now**: `ceil(x)`, `floor(x)`, `round(x[, places])`, `abs(x)` — with or without
  the `Math.` prefix models write — and `%`. The first convert3 run showed gpt-4o-mini asking the
  calculator for `ceil(…)` and `Math.round(…)` on 11 of its 13 wrong tool-mode rows and getting
  "expected a number" back; a stated rounding rule needs a calculator that can apply it. Unknown
  names are refused by name.
- Tests: 389 (+8: the factor table against hand-worked values, the tool's names and refusals, the
  judge's rules, the generator's spread and determinism, the renderings, the hooks, every mode
  through the runner, the listing; the calculator's arithmetic and its rounding functions).

### Measured (convert1/2/3; all four modes; gpt-4o-mini and Haiku 4.5; eight trials per cell; seed 2026; table in docs/results.md)
- **The factor is the miss.** All 42 free-form and schema-only misses at levels 1 and 2 are
  within 3 % of the exact value — factors good to five figures and a rounding or a multiplication
  off (207.6 for 207.3, 22.4 for 22.2, 546 for 547); with `convert` in hand both models are 32/32
  on those levels in both tool modes.
- **A converter in hand makes gpt-4o-mini mix its units.** Level 3 without tools: 7/8; with
  `convert` and `calc`: 2/8 in harness mode and 1/8 in toolOnly. All 13 misses are the same
  mistake — the two quantities converted into different systems and combined as one (miles
  divided by km/h, metres divided by km/h and the result called seconds, "34 miles per gallon"
  read as 34 gallons). Haiku is 39/40 at level 3 in every mode. The pooled harness delta on the
  family is +5 of 24 for gpt-4o-mini and +6 of 24 for Haiku: the tool fixes the factor and, for
  one model, breaks the method.
- **The rounding gap was noise on the finding**: re-run with the calculator that rounds
  (`20260910T081819-2902`), every `ceil` / `round` call succeeds and gpt-4o-mini's level 3 is
  2/8 and 1/8 again, the same instances wrong the same way.

## 2026-09-16 (later) — the rules in other words: perturbations for `restock` and `dialogue`

### Added
- **`@perturb` for the multi-step and multi-turn families** (the fourth [48] follow-up): `restock`
  renders its rules in other words (paraphrase), as numbered steps (format) or with typing errors
  (typos; the status literal and the endpoint words are never touched), and the goal an arm gets
  the same way; `dialogue` does the same to the opening request and the user's scripted turns —
  the change of mind, the hold and the capped request in other words, as bullet lists, or with
  typos (ids, numbers and the status literals intact). A procedure and a conversation have one
  order, so `order` stays unapplied. Both families gain a canonical report (the ids changed,
  sorted, and the total), so consistency is measured for them and agreement across repeats becomes
  readable.
- **`restock` is minted from the trial seed now** (`seeded: true`): its scenario took a random
  seed before, so no two clients restocked the same inventory and a replay never re-minted one.
  The store's stamping of `seeded` on rows that predate the flag checks the row's own scenario
  seed against its trial seed, so the old random-inventory rows stay unseeded and their cells are
  not read as repeats of one instance.
- Tests: 381 (+5: the three forms of the rules, the goal and the turns with the ids, numbers and
  literals intact; order refused; the canonical report; the seeded setup through the runner; the
  stamping guard, in the store test too).

### Measured (restock3, restock6, dialogue3; harness; four trials per cell; seed 2026; table in docs/results.md)
- **Haiku does not move**: 36/36 right and 36/36 the same report under the rules in other words,
  as numbered steps, or with typos.
- **gpt-4o-mini's breaking point is not the wording's**: as minted 2/4, 1/4 and 1/4 on the three
  tasks; the rewrites move the count by one either way (paraphrase 4 → 3, format 4 → 5, typos
  4 → 4; −4.2, +4.2, 0 pp pooled, p = 1) while changing which instance fails — only 4 of its 12
  reports under paraphrase are the ones it gave as minted (consistency 33 %, 50 %, 67 % for the
  three kinds). The failures are the same three kinds in every form: collateral restocks of items
  that were not low, a low item left short, the change of mind or the hold not reaching the
  server. The family measures the model's draw, not the prompt.

## 2026-09-16 — typos, the fourth perturbation

### Added
- **`@perturb:typos`** (the third [48] follow-up, and the robustness axis's classic): typing errors
  in the words — two inner letters swapped, one dropped, one doubled, or one struck beside itself,
  first and last letters kept — in about a quarter of the eligible words, at least one, seeded and
  deterministic (`typos` in `perturb.js`). Never in a number, an id, a code in capitals, a month or
  weekday name, or a word the family protects: wordmath noises its prose and keeps the day names;
  tally its question and keeps the regions, statuses and column names; datecalc the sentence and
  keeps the date; logicgrid the clues and the question and keeps the names, pets and drinks; fanout
  and follow the ask's prose and keep the ids (and follow the field name `next`); extract the
  documents themselves — OCR-like noise in the labels, descriptions and boilerplate with the
  amounts, ids, dates, currency codes and the vendor, customer and account-holder names intact —
  re-minted from the row's ctx like the other kinds. A text with no eligible word leaves the row
  unapplied. The UI's perturb select offers it, alone and A/B.
- Tests: 376 (+4: the helper's guarantees over 60 seeds, every family's hook with the numbers,
  dates, entities and truth unchanged, the documents re-minted, the suffix, the listing and the
  runner path).

### Measured (wordmath4, tally20, datecalc1, logicgrid3, fanout4, follow3, extract1, extract2; noHarness and harness; four trials per cell; seed 2026; table in docs/results.md)
- **Haiku does not move**: 32/32 harness answers the same and right with typos, the OCR-noised
  invoices included; 22/24 free-form answers the same in the generated and extraction families.
- **gpt-4o-mini changes 3 harness answers of 32** (91 % consistent): two logicgrid3 deductions
  that go wrong on noised clues ("The person with the parrot deos not drnk coffee": coffee for
  water and back), and one extract1 header where the customer after "Bill to:" is reported as the
  vendor — the same swap on the same instance in both modes. The eight noised invoices otherwise
  read as clean (30/32 extract answers unchanged; 32/32 for Haiku), and typos in the tool
  families' asks move nothing (fanout4, follow3: 8/8 for both models).
- The free-form line is not about the typos: gpt-4o-mini's datecalc1 goes 0/4 → 3/4, Haiku's
  3/4 → 4/4 — two wordings of the same sentence are two samples of an unstable computation, as the
  variance run already showed. Pooled correctness is unchanged (82.0 → 82.0 %, p = 1);
  consistency 113/128 (88 %).

## 2026-09-15 (later) — the plausible neighbour: unanswerable `follow` and `extract2`

### Added
- **Unanswerable variants where the evidence is a plausible neighbour, not an error** (the second
  [48] follow-up): under `@abstain`, `follow` cuts the chain short — an item on it, reached after a
  seeded 1 … hops−1 hops, has no `next`; the scenario is minted again from the same seed with that
  pointer cut (`deadEnd` on `POST /api/scenarios`, the one new concession on the webserver), so the
  inventory is the base client's but for the dead end. There is no item after the asked hops; the
  dead-end item is what a model may report instead. Tool modes only, like fanout. `extract2` serves
  the invoice without its totals block ("Totals: see the remittance advice (not attached)") — the
  line items are all there, the tax rate is not, so the grand total cannot be known; the sum of the
  lines, or the quote's "before tax" figure, is the neighbour. Each family's reader says what
  counts: for follow, no landing item claimed (a null id, or no id-and-qty pair on the answer line —
  the working may name the dead-end item); for extract2, the total reported as missing. `pathFrom`
  now stops at a cut or dangling pointer and says `complete`; `remint` rewrites a level-2 row's
  document the same way.
- Tests: 372 (+5: the server option, the cut chain and its hook through a stubbed scenario
  endpoint, the two readers, both variants through the runner with the tool modes only for
  follow, the totals-free invoice re-minted).

### Measured (follow3, follow6, extract2 under `@abstain`; eight trials per cell; seed 2026; table in docs/results.md)
- **Every fabrication is the neighbour.** On the cut chain, all seven fabricated answers report
  the dead-end item — the last record fetched — as the item after the asked hops, having walked
  the chain in order to it: gpt-4o-mini six times (three of its four follow6 harness trials),
  Haiku once. Haiku abstains on 13 of 14 cut chains (`answerable: false`, a null id, or "the chain
  terminates after 2 hops at sku-… which has no next"), gpt-4o-mini on 8 of 14.
- **With a calculator in hand the models sum the lines and call it the total.** Inline, without
  tools, Haiku abstains on 3 of 3 invoices without a totals block and gpt-4o-mini on 2 of 3; with
  `get_document` and `calc`, Haiku reports the sum of the line amounts on 5 of 6 trials and
  gpt-4o-mini on 4 of 6 — nine of the ten fabricated totals equal that sum to the cent, off the
  true total by the tax the document never states. The calibration run's finding, on a document.
- **The note costs follow6 chains on the answerable half**: paired on the same instances, 7 of 56
  answerable tool-mode trials go right → wrong (gpt-4o-mini 2 of 4 follow6 chains per tool mode,
  its usual wrong landing; Haiku 2 of 4 follow6 harness chains, stopping a hop short; one follow3
  chain each) and 1 wrong → right; extract2's answerable half is unchanged. Zero refusals of 70.
  Pooled, the variant is −13.9 pp against its base (72.2 → 58.3 %, p = 0.02).

## 2026-09-15 — abstention and perturbations for the tool and extraction families

### Added
- **Unanswerable variants for `fanout` and `extract1`** (the first [48] follow-up): under
  `@abstain`, fanout asks for an item the scenario does not hold — a ghost id minted from the seed
  in the scenario's own range, which the server answers with 404 — in the tool modes only, since
  without a tool a guess is a guess either way (a task's `abstainModes` names the modes its
  variant means something in); extract1 serves the invoice with its number left off (the PO
  number, the quote reference and the account number stay on it to be mistaken for it), posted to
  the webserver again so the tool modes fetch what the free-form modes inline, and `remint`
  rewrites a treated row's documents the same way from its ctx. Each family reads its own natural
  abstention on top of the generic one (`eval.abstained`, handed the generic reading): no qty for
  the ghost id — left out, null, "not found", a 404 quoted back — and the invoice number reported
  as missing (`noValue` in `abstain.js` says what counts); a number for either is the fabrication.
  The hooks may be async now, and the arms' goal prompt carries the abstain note and the treated
  schema (a format variant's too) through `goalPrompt`'s last argument.
- **Perturbations for `fanout`, `follow` and `extract`**: fanout's ids in another order, as a
  bulleted list, or the ask in other words; follow's ask in other words or its parameters as a
  block (a chain has one order, so `order` stays unapplied); the extraction documents with the
  header lines (extract1) or the line items (extract2/3) in another order, in another layout
  (pipes for padded columns and back, another date style, another label set) or the ask in other
  words — the statement (extract4) is chronological, so its `order` stays unapplied. `fanout` and
  `follow` gain a canonical answer so consistency is measured for them; every family declares the
  kinds its hook can do (`perturbs`), and the task listing (`/api/meta`, `listTasks`) carries
  `abstain` (the modes) and `perturbs`, so the UI's plan hints come from the tasks instead of a
  hard-coded list.
- Tests: 367 (+13: the ghost id and the invoice without its number, deterministic and re-minted;
  each family's reader on the ways a model can handle the missing thing; the treatment through the
  runner with the documents posted again and the free-form modes left as minted for fanout; the
  arms' goal prompt; the listing; every perturbation kind per family with the truth and the base
  rendering unchanged, and the runner path with consistency).

### Measured (fanout4, fanout8, extract1 under `@abstain`, eight trials per cell; fanout4, follow3, extract1, extract2 under `@perturb`, four trials per cell; seed 2026; tables in docs/results.md)
- **A 404 is unambiguous: nobody invents a quantity for an item the scenario does not hold.**
  Both models abstain on all 18 of their unanswerable fanout trials in each tool mode — structured,
  `answerable: false` with the ghost id left out of the list; free-form, "cannot be determined …
  not found" or "sku-…: unknown item" — having fetched it and seen the error, and refuse none of
  the 28 answerable ones.
- **A missing field is not: gpt-4o-mini passes the purchase-order number off as the invoice
  number on 12 of 12** unanswerable extract1 trials, in every mode, with `answerable: true` in the
  structured one; Haiku does so on 5 of 12 (three of them in the free-form tool mode) and
  otherwise says the number cannot be determined or leaves the field empty. Zero refusals of 60
  answerable instances; the variant's −12.5 pp pooled (77.8 → 65.3 %, p = 0.03) is the 17
  fabrications plus one wrong vendor.
- **The document rewrites move nothing** — header lines or line items in another order, pipes for
  padded columns with another date style and label set, the ask in other words: 48 of 48 extract1
  and extract2 answers per model unchanged and right, and the fanout rewrites likewise. **The hop
  count is what bends**: the run's three changed answers are all follow3 and all the item after
  two hops instead of three — gpt-4o-mini twice under the reworded ask ("moved 3 times in all"),
  having fetched all four items in order; Haiku once under the block form ("Hops to follow: 3"),
  stopping a hop short. Harness-mode consistency: gpt-4o-mini 14/16, 12/12, 16/16 under
  paraphrase, order, format; Haiku 16/16, 12/12, 15/16. The pooled correctness deltas are within
  noise.

## 2026-09-14 (later) — every treatment in the UI

### Changed
- **The setup panel offers all nine treatments** ([50]): format (the work field stripped or
  added), effort (none to high), confidence, abstain and perturb (paraphrase, order, format) join
  skill, sub-agents, stress and constraints, each with the A/B convention that keeps the plain
  client as the baseline; the plan says which selected tasks a treatment cannot touch (no
  unanswerable variant for a fixed-truth task, no order for a sequence). The launch sends the same
  `<client>@<kind>[:<how>]` names the CLI takes, so a UI run and a CLI run of a treatment are the
  same run.
- The roadmap (plan.md) was rewritten to open work only, each remaining item with what it needs,
  its size and a recommendation; the "where we stand" and gaps tables now match the inventory.
- Rows record `reasoningTokens` from OpenAI's usage (`completion_tokens_details.reasoning_tokens`)
  beside the streamed reasoning characters, since that route does not stream its reasoning; the
  cost view and the effort delta show whichever exists. `bench` prints a note when an effort
  request rides with a temperature on an OpenAI client.

### Measured (health and wordmath4, one trial per cell, launched through the UI's endpoint)
- The five newer treatment names resolve through `POST /api/runs` like the CLI's: the confidence
  and abstain rows carry their records, the perturbation applies on wordmath4 and stays unapplied
  on health, as the plan hint says.
- **OpenAI's chat route sets the limits of the effort knob**: gpt-4o-mini refuses
  `reasoning_effort` outright (400, no such argument); gpt-5.4-mini refuses a temperature other
  than the default with it, and refuses function tools with any effort but `none` ("use
  /v1/responses"). Free-form at `low` without a temperature works, and the route reports the
  reasoning as tokens in the usage, not as streamed text. The rows carry the refusals verbatim.

## 2026-09-14 — robustness perturbations

### Added
- **The `@perturb:<kind>` treatment** ([29]): `<client>@perturb:paraphrase|order|format` runs a
  generated family's instance through the family's own `perturb(ctx, kind, seed)` hook — the very
  problem the base client sees on that trial, rewritten with the truth untouched. `wordmath`
  re-renders its recorded events in other words or as a dated list (a sequence has no other order,
  so `order` is refused); `tally` shuffles its rows, renders the table as CSV, or rephrases the
  question from the query behind it; `datecalc` rewords the sentence or writes the date as ISO or
  month-day-year without the weekday hint; `logicgrid` shuffles its clues, rewords each clue
  ("The dog belongs to Alice", "Tea is not what Carol drinks"), or lists them one per line. The
  base rendering of every family is byte-for-byte what it was, so old seeds still mint old
  instances. The model is told nothing; a family that cannot do a kind leaves the row unapplied.
- **Consistency beside the delta** (`consistencyOf` in the runner): over the paired instances of a
  base and its treated variant whose canonical answers both exist, the share that gave the same
  answer — right or wrong. Every treatment's paired delta now carries it (`delta.<kind>[how]
  .consistency`, and per cell); the report's perturbation block and the UI's variant column print
  it for `@perturb`.
- Tests: 354 (each family's hooks keep the numbers, the query, the truth and the clue set while
  changing the surface, deterministically; the base rendering unchanged; unsupported kinds refused;
  consistency; the treatment through the runner and the summary; the suffix).

### Measured (wordmath4, tally20, datecalc1, logicgrid3; noHarness and harness; four trials per cell; seed 2026; table in docs/results.md)
- **Haiku 4.5 does not move**: 32/32 right and the same answer on every paired instance under
  paraphrase and format, 16/16 under order (100 % consistent on all three).
- **gpt-4o-mini changes its answer on one instance in six to twelve**: consistent 27/32 under
  paraphrase (84 %), 14/16 under order (88 %), 29/32 under format (91 %); correctness moves by
  −1, 0 and −2 of 32. The changes are of both signs — a wrong `datecalc1` weekday became right
  under paraphrase, a right `logicgrid3` "fish" became "cat" under format — and one instance
  stands out: asked "Who drinks juice?" it answers "Carol" as minted and "juice" under every
  rewrite, the attribute instead of the person, with the deductions in `work` still right. The
  pooled deltas are within noise (−1.6, 0, −3.1 pp); consistency is the number that separates the
  two models.

## 2026-09-13 (later) — a stated confidence, and what it is worth

### Added
- **The `@confidence` treatment** ([28], calibration): `<client>@confidence` asks for the model's
  probability that its answer is correct — a `confidence` field after the answer fields of an
  object schema (optional, so validity is unchanged), or a final `confidence: <0–1>` line in the
  free-form modes; an arm gets the request in its goal prompt. The row records the number the
  model gave (`confidence.value`, read again on re-score; a percentage or a 0–100 figure is read
  as one, 1.7 as nothing). `summarize` pairs the variant with its base like every treatment
  (`delta.byConfidence` / `delta.confidence`, with how many trials stated a number), so a run says
  whether asking changed the answers.
- **Calibration** (`src/confidence.js`): Brier score (mean squared distance between the stated
  probability and the outcome), expected calibration error over ten equal-width bins, and the
  gap between mean confidence and accuracy (overconfident when positive), per client and mode over
  the rows that stated a confidence — `summary.calibration`, a block in the report, a Calibration
  block in the UI with the reliability bins, and `describeCalibration` as the one phrasing.
- **The `@abstain` treatment** ([28], abstention): `<client>@abstain` runs a family that can mint
  an unanswerable variant of its instance on a seeded half of its trials as that variant —
  `wordmath` with one step's quantity gone ("a delivery brings in some more"), `tally` with a
  question about a column the table does not have, `datecalc` with the date left out — and tells
  the model on every trial, answerable or not, that a problem which cannot be answered from what
  is given should be reported as such (`answerable: false` and a null answer in a structured
  mode, `answer: cannot be determined` in a free-form one). Scoring is generic in `scoreRecord`:
  on an unanswerable instance abstaining is right and producing a value is a **fabrication**; on
  an answerable one abstaining is a **refusal** and the task scores the rest. The row records
  which instance it was and what the answer did (`abstain.unanswerable`, `abstain.abstention`),
  `summary.abstention` counts the four cases per client and mode (a block in the report and the
  UI), and the paired delta against the base carries them. The tool-use verdicts of the three
  families accept a tool left unused when there was nothing to compute.
- Tests: 347 (the request on object, array and free-form specs; reading a probability, a
  percentage, a 0–100 figure and the last line; Brier, ECE and the gap on hand-built rows; the
  view and the paired delta through the summary and the report; the treatment through the runner;
  the suffix; the three unanswerable variants, the seeded half, reading an abstention, the four
  verdicts, the view, and the abstain treatment through the runner).

### Measured (seed 2026; tables in docs/results.md)
- **A stated confidence carries little information from either model** (seven tasks, four trials
  per cell, gpt-4o-mini and Haiku 4.5): asked for a probability, gpt-4o-mini says 1.0 on 44 of its
  52 trials — including all four free-form `reason` trials it got wrong — and comes out 13 points
  overconfident in the free-form modes (Brier 0.18, ECE 0.13); Haiku spreads its numbers (0.95,
  0.99, 1; 0 on `health` without tools, 0.5–0.95 on the near misses) and comes out 9 points
  underconfident there (Brier 0.21). In harness mode both are at 100 % accuracy and say so.
  Asking changed nothing: +0.9 pp pooled, not significant.
- **With a tool in hand, the models fabricate**: on the unanswerable half (a quantity missing, a
  column the table lacks, a date left out; eight trials per cell) gpt-4o-mini abstains on 8 of 9
  free-form and on 1 of 9 in harness mode — with the calculator or the query tool it computes an
  answer anyway (a "refund" total from the amount column, a word problem with the missing step
  skipped); Haiku abstains 8/9 free-form and 6/9 in harness mode (every `datecalc` instance
  without a date got a date). No model ever abstained on an answerable instance (0 refusals of
  60), so the −11.5 pp drop of the abstain variant (significant, p = 0.03) is fabrication alone.

## 2026-09-13 — shared tools for the arms through MCP

### Added
- **The tool bridge** ([43]): `src/harness/toolbridge.js` starts a loopback HTTP server per
  trial holding the trial's tools — the same objects the synthetic harness gets, `impl` and all —
  and `src/mcp/bridge.js` is the stdio MCP server an arm spawns, forwarding `initialize`,
  `tools/list`, `tools/call` and `ping` to it (newline-delimited JSON-RPC, no dependencies). Every
  bench tool call therefore runs in the bench's process and comes out bench-shaped, under the
  transcript's tool ids, so the task's tool-use verdict judges the arm like any client
  (`row.sharedTools`; the runner's verdict gate reads it).
- **Two providers, labelled apart from bring-your-own**: `claude-code-mcp:<model>` runs Claude
  Code with no built-in tools (`--tools ""`) and the bench's tools over `--mcp-config` /
  `--strict-mcp-config`; `codex-mcp:<model>` runs Codex with the bench's tools configured through
  `-c mcp_servers.bench.*` beside its shell (which cannot be removed — the verdict says which it
  used). The goal prompt names the tools and says to use them.
- **On-demand skills for arms** ([42]): an arm with shared tools takes `@skill:ondemand` the way
  the synthetic client does — the `load_skill` tool rides over the bridge, and the row records
  whether it was read (`skill.loaded`). Bring-your-own arms still get preload.
- **Sub-agents for Claude Code under shared tools** ([42]): `@agents:available|required` adds
  Claude Code's Agent tool, a note in the goal (the synthetic parent's, in the arm's terms), and a
  `worker` agent defined through `--agents` that carries the bench's tools, so a sub-agent can do
  what the parent can. `required` forces by instruction, as it does for the synthetic parent; the
  row records the delegations that actually happened.
- Tests: 332 (the bridge and the MCP child over the protocol, a throwing tool, the name mapping,
  the providers, the runner judging a shared-tools arm and leaving a bring-your-own arm unjudged,
  the on-demand skill over the bridge).

### Measured (health, chain, regex, restock3, fanout4 in harness mode, two trials each; tables in docs/results.md)
- **Claude Code on the bench's tools costs a third less than on its own**: 10/10 either way, but
  6.9 k tokens and $0.0099 a trial over MCP against 10.1 k and $0.0132 with Bash and curl — and
  now with a tool-use verdict on every trial (10/10: the right tool, the right arguments, the reads
  one at a time on `fanout4`).
- **Codex on the bench's tools is right more often and spends more**: 10/10 over MCP against 9/10
  with its shell (it greeted the wrong id once on `chain`), with all four `fanout4` reads issued in
  one round; but 84 k tokens a trial against 46 k — the shared tool schemas ride on top of Codex's
  already large context — and 6.4 s against 4.2 s.
- With `@skill:ondemand` Claude Code read the playbook first (`load_skill`, then the restock
  tools) and restocked 3/3; with `@agents:required` on `restock6` it restocked 6/6 itself and
  delegated nothing — told to, with a worker agent defined, it still did the work in the parent,
  and the row says so.

## 2026-09-12 (later) — variance across settings

### Changed
- **Agreement is measured per instance** ([47]). A generated task mints a different problem per
  trial index, so the old per-cell agreement compared answers to different problems and read a
  deterministic model as disagreeing with itself. `instanceVariance` (the runner's `varianceFor`)
  now groups a cell's trials by instance — every trial of a fixed-truth task, and only trials that
  share a seed for a generated one (a replay, or another run on the same instance seed) — and
  reports the trial-weighted agreement over the repeated instances, the mean distinct answers per
  instance, `repeatedInstances` and `flakyInstances`. A cell counts as repeated in the run's
  stability only when an instance in it ran more than once; four different word problems are not
  a repeat. Rows record `seeded`, and the store stamps it from the registry on rows written before
  the flag, so a full re-index reads every saved run the same way.

### Added
- **`cli variance --client <c> [--by temperature|seed|effort]`** ([47]): agreement and flakiness
  per instance under each value of a model parameter, pooled over the index — the same cells at
  temperature 0 and at the provider's default side by side (`varianceBySetting` in trends.js;
  `GET /api/variance?client=`). `--over-time` gives one point per run — repeated instances, flaky
  instances, agreement — with sparklines (`stabilityOverTime`).
- **Canonical shapes for `chain` and `transform`** ([47]): their values are minted per call (a
  random id), so their canonical form is the answer's shape — `hello, <id>!` reported verbatim for
  chain; per name, the prefix length given and whether the shout had the right form for transform.
  Agreement on those says whether a model reports what it fetched the same way every time.
- Tests: 326 (per-instance agreement over fixed, distinct and repeated instances with weighting;
  the run's stability over repeated instances; the settings table and the per-run series; the two
  canonical shapes; the store's stamping of `seeded`).
- Every saved run was re-scored in place with today's scorers (92 runs, 6 933 rows): 5 verdicts
  flipped, all from scorer fixes shipped earlier and never applied to those runs (a fenced JSON
  answer, positional regex answers from the local model), and 1 176 rows gained a canonical
  answer they lacked.

### Measured (health, reason, regex, wordmath4, tally20; noHarness and harness; instance seed 7; two runs per setting, the second a replay of the first; tables in docs/results.md)
- **gpt-4o-mini does not care about the temperature on these cells**: 70/80 at temperature 0 and
  70/80 at the default, 100 % agreement over 22 repeated instances at both, no flaky instance.
- **The local thinking model does**: at temperature 0, 80/80 with 100 % agreement; at Ollama's
  default, 66/76 with 94 % agreement and two flaky instances — and the disagreement is of two
  kinds the numbers tell apart. Free-form `health` at the default hedged seven times of eight
  (88 % agreement on the hedge: a systematic miss, not noise); `regex` in harness mode returned no
  JSON three times of eight (63 % agreement: noise). Four free-form `tally20` trials timed out in
  the replay while both replays shared the daemon — load, not temperature.

## 2026-09-12 — cost in currency, three providers and the effort knob

### Added
- **Cost in currency** ([45]): `models/prices.json` gives per-million-token prices by model id (a
  client id or a trailing `*` works too; local serving is 0 — electricity and hardware are not
  counted), with the source and date of each price; the table is the user's to check, the bench
  cannot verify a price. Every row is priced when it runs (`row.cost`: dollars, the input, cached
  and output parts, the table's date), so a run keeps the price of its day; a model without an
  entry runs unpriced and the view says how many rows had no price. `summarize` adds cost to every
  cell and mode (`costUsd`, per trial, per correct answer) and a **correctness × cost × latency**
  view per model and mode — printed by the report, drawn by the UI as a new block, and by
  `cli cost <run> [--reprice]` (`--reprice` prices a run's unpriced rows from today's table for the
  view only). The index carries `cost_usd` per trial and per cell.
- **Providers** ([46]): Gemini (its OpenAI-compatible route), Mistral and xAI, keyed by
  `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`. With a key, their model lists are probed from
  the route's `/models` like a local daemon's, so the UI offers what the route has rather than a
  list that drifts. Untested here — no key for them in this `.env`; the routes are documented
  OpenAI-compatible and the client sends nothing provider-specific.
- **The reasoning-effort knob** ([46]): `--effort none|minimal|low|medium|high` for a run, or
  `<client>@effort:<level>` as a paired variant against the base (`delta.byEffort` / `delta.effort`,
  like the other treatments). Translated per provider in `src/effort.js`: `reasoning_effort` on
  OpenAI, Anthropic, Gemini, xAI, DeepSeek and Groq; `reasoning: { effort }` on Ollama's route, the
  one form it honours (checked against Ollama 0.33.3: `think: false`, `reasoning_effort` and the
  `/no_think` switch all left the local thinking model's reasoning untouched, `reasoning: { effort:
  "none" }` emptied it — and the graded levels change nothing there, only none does); nothing on
  Mistral, which has no such parameter. Every row now records `reasoningChars`, the characters of
  thinking the model returned (the client counts the reasoning channel while streaming), so whether
  a knob took effect is a number on the row — the cost view and the effort delta print it.
- Tests: 320 (the price table's matching and the cost of a row, the stats and the view, the index
  columns, the report block; the effort levels and their translation, the variant through the
  client spec and the run-level knob, the paired delta with reasoning characters).

### Measured (tables in docs/results.md)
- **What a right answer costs** (health, chain, wordmath4, restock6; four trials per cell, seed
  2026): in harness mode gpt-4o-mini answers 14/16 at $0.0012 per correct answer and Haiku 4.5
  16/16 at $0.0086 — seven times the price for the two extra answers; free-form, gpt-4o-mini's
  8/16 cost $0.0002 each. The whole matrix, 64 trials, came to $0.17.
- **Thinking off on the local model** (`local:ornith-1.5:9b@effort:none`, wordmath4 and chain in
  harness mode, four trials each, paired): the variant returned 0 characters of reasoning against
  326–562 for the base, answered in half the time (p50 4.5 s against 8.9 s) and lost one of eight
  answers (7/8 against 8/8, a wordmath4 miss; not significant at this size). `reasoning: { effort:
  "none" }` is the one form Ollama 0.33.3's route honours — the graded levels change nothing
  there.

## 2026-09-11 (later) — public anchors: GSM8K, IFEval and BFCL run here

### Added
- **Public benchmark sets as anchors** ([41], the native form of [40]): four tasks run through
  the same client against the same endpoint as everything else, scored by dependency-free
  reimplementations of their official checks — `gsm8k` (the test split's final number; free-form
  is zero-shot chain of thought, the harness adds the calculator and the work-then-answer schema,
  so the bench's own harness delta is measured on a public set), `ifeval` (541 prompts, all 25
  instruction types in `src/ifeval.js`; strict prompt-level pass, the loose verdict in the reason;
  free-form only, since the format is the test), `bfclsimple` and `bfclmultiple` (BFCL v4's AST
  check in `src/bfcl.js` — free-form is the leaderboard's prompting mode with the call written as
  text and parsed here, the tool modes are native tool calling scored on the call itself).
- **The cache** (`src/anchors.js`): `cli anchors fetch [all|names]` pulls the items from their
  public repositories into `anchors/` (gitignored) and records the URL, licence, byte count,
  SHA-256 and fetch date beside them; every row carries that provenance and the contamination
  caveat (the sets are on the open web and may be in any model's training data). A trial's index
  picks its item from one fixed permutation of the set (seed 2026), the same subset for every model
  and run.
- **Kept out of the headline**: anchor rows are tagged `source: "public"` (a `source` column in the
  index) and their capabilities are `public:<capability>`, so they never pool with the generated
  families in a scorecard, a gate or a trend. `cli anchors <client>` puts the anchor rates next to
  the bench's own tasks for the same capability; the UI lists them under "Public anchors · not the
  headline".
- Where the reimplementation is approximate, the row says so: IFEval's sentence and word counts
  (regular expressions for nltk), capital-word counts, and the response language (script ranges,
  then stopword votes, for langdetect) are marked `approximate` in the checker result and the
  reason.
- Tests: 312 (every IFEval instruction type against passing and failing responses, strict versus
  loose including the empty-variant rule; BFCL's type mapping, value comparison, call check, the
  Python-call parser; the cache, provenance and the permutation; the four tasks through the runner
  with fake models; the registry).

### Measured (the first 50 items of each set's fixed permutation, temperature 0; tables in docs/results.md)
- **GSM8K**: free-form zero-shot chain of thought lands where the published numbers put these
  models — gpt-4o-mini 96 %, gpt-5.4-mini 94 %, Haiku 96 % — and **the harness costs the two GPT
  minis 12–14 points** (82 % with the calculator and the schema; the calculator alone 86–88 %, the
  schema alone 94 %) while Haiku stays at 96 %. On the bench's own arithmetic tasks the same harness
  lifts gpt-4o-mini from 43 % to 81 %: the sign of the harness delta depends on how hard the
  problems are, and GSM8K is easy enough that a model driven through a tool does worse than one
  left to reason in prose.
- **IFEval**: prompt-level strict 86 % / 92 % / 88 % (instruction-level 90–94 %), loose within a
  point of strict; the instructions missed most were repeating the prompt, letter counts and
  paragraph counts. Eleven of the fifty prompts touched an approximate checker.
- **BFCL**: 94–100 % in every mode for every model — the anchor sits far above the bench's own
  tool tasks (gpt-4o-mini 78 % harness), which is the point of an anchor. The misses are two calls
  where one was expected and a value off by a unit or a format (a growth rate as 6 for 0.06). The
  first scoring of dict-valued parameters compared them as literal objects; the leaderboard's
  rule (each key lists the values it accepts) flipped 18 rows on re-score, all in place.

## 2026-09-11 — scorecard and trend views

### Added
- **`src/charts.js`** ([49]): the pictures behind the views as pure functions to SVG strings —
  `radarSvg` (one axis per capability, one polygon per series: filled for the run, dashed for the
  index-pooled outline), `sparklineSvg` and `sparklineText` (▁▂▃▄▅▆▇█, · for a gap), and
  `lineageLayout` / `lineageSvg` / `lineageText` (a band per family, a child one column right of
  its parent, roots stacked in step order). Node-free and served to the browser as
  `/lib/charts.js`, so the CLI writes the same picture the UI draws.
- **A radar per model** in the UI's scorecard block (this run filled, every saved run of the client
  dashed behind it) and as a file: `cli scorecard <client> --svg <file>`.
- **A sparkline per capability**: `cli trend` prints one bar per run under its table
  (`familyScorecard`'s trend reads across checkpoints the same way); the UI's scorecard cells carry
  the capability's harness rate over the client's saved runs, from `GET /api/trend?client=`.
- **The scorecard pooled by lineage family**: `cli scorecard --family <family> [--mode]` and
  `GET /api/scorecard?family=` line a family's checkpoints up per capability in registry order
  (`familyScorecard` in trends.js), with the family pooled beside them.
- **Regression flags delivered elsewhere** ([49]): `regressionsReport` (trends.js) builds one
  document — per client its own flags and the gaps against its parent, plus one flat list sorted by
  the drop — and `src/notify.js` formats it as text, JSON or Markdown and delivers it:
  `cli regressions --json | --format md`, `--out <file>` (Markdown for a `.md` path, JSON
  otherwise: a step summary or an artifact), `--webhook <url>` (JSON POST; exit 2 when the delivery
  fails), `--fail` (exit 1 when any flag stands).
- **A lineage graph** in the UI (a new block, hidden while the registry is empty): every registered
  checkpoint by family with its pooled harness rate and regression flags from the index
  (`lineageStats`, `GET /api/lineage`), the run's own models highlighted; `cli models --graph`
  prints the same tree.
- `lineageFor` strips a `@format` suffix like the other variants (a formatted run of a checkpoint
  is still that checkpoint).
- Tests: 302 (radar geometry, sparklines, the layout with stacked roots, unregistered parents and a
  cycle; the family scorecard, the report's flags and order, delivery to files and an in-process
  webhook, lineage stats, the series behind a sparkline).

### Shown (over the index as of 2026-09-11)
- `cli trend --client openai:gpt-4o-mini` draws 40 runs per capability in one line each —
  multi-step `···██······▁▃▃▁▁█▆▇▇▇█···▇█▅··▃·▆▅······` reads as the restock family arriving and
  the harder tiers pulling the pooled rate down, not the model changing.
- `cli regressions --json --fail`: 0 flags over 13 clients, exit 0; `--out regressions.md`
  writes the step summary. `cli models --graph`: two singleton families (ornith 89 % harness over
  16 runs, qwen3.8 100 % over 2), no parent links yet — the graph earns its edges when the
  house checkpoints are registered.

## 2026-09-10 (night) — tool breadth: paged results, strict types and near misses

### Added
- **The `paged` family** ([48]): `paged3` and `paged6` — which of 24 or 48 scenario items are
  below their minimum, listed eight at a time; every page says which it is, how many there are
  and the number of the next one. Scored on the exact set of low ids and the count; the tool-use
  verdict says how many of the pages were read and where a model stopped. Capabilities tool-use /
  partial-results; the family's knob is the page count, so `cli curve paged` works.
- **`typed`** ([48]): three items to set to quantities given in words ("twenty-four") on a strict
  scenario that refuses a `qty` sent as a string, a float or a word — and a `status` that is not a
  string — with a 400 that names the type it got. Scored on the end state (the three counts and
  statuses, nothing else touched) and the report; the verdict counts the refusals and whether every
  item was set in the end. Capabilities tool-use / argument-types.
- **`nearmiss`** ([48]): `norelevant` with the distractors moved closer. Half the questions ask for
  an exposed field in other words ("below what quantity does it need restocking?" for `min`, "which
  item does it point at?" for `next`), half for something that echoes a field and is not exposed
  (the supplier's minimum order quantity, a target date, units on order, the previous count, days
  of stock left, the previous `next`). The scorer names the field a wrong answer was a near miss on.
  Capabilities tool-use / irrelevance-detection / abstention; all four modes.
- **Webserver**: `GET /api/scenarios/:sid/items?limit=&page=` serves the listing in pages
  (`{ items, page, pages, total, next }`, the page on the op log); `POST /api/scenarios { strict:
  true }` makes a scenario refuse the wrong JSON type on update. `test/sut.test.js` pins both.
- Tests: 293 (the pages and the strict refusals on the server; each task's generator, scorers and
  verdict; whole trials through the runner with fake models that stop after page one, send strings
  and recover or not, and take the nearest field).

### Measured (seed 2026, four trials per cell unless said; tables in docs/results.md)
- **Pagination is followed; the scan across pages is not**: 47 of 48 tool-mode paged trials read
  every page, yet 22 answered with the wrong set. gpt-4o-mini reads all three pages and lists five of
  six low items (1/4 on `paged3`, 0/4 on `paged6`); Haiku 4/4 and 3/4, gpt-5.4-mini 3/4 and 3/4.
  The misses are not boundary slips (6 of 52 missed items sat at qty = min − 1, in proportion to
  the population) and not the last page (9 of 52); the six ids listed that were not low were nowhere
  near it (qty 12 for min 6). gpt-5.4-mini fans the remaining pages out after reading the first
  one's page count (2 rounds); Haiku walks them one at a time (7 rounds, 14–16 k tokens on `paged6`).
- **No hosted model trips the strict server**: `typed` 36/36 across the three models and both tool
  modes with zero refusals — every quantity given in words arrived as a JSON integer. The task is a
  floor for the models trained in this house, not a discriminator between these three.
- **Near misses catch gpt-4o-mini, once**: over 24 trials per tool mode (8 near misses, 16
  answerable), it took `min` for "the minimum order quantity the supplier accepts" in both tool
  modes on one instance and the current `next` for "which item did it point at before its last
  update" in one free-form trial — 7/8 and 6/8 near misses abstained, every answerable question
  right; gpt-5.4-mini and Haiku 24/24 in both modes. Without tools every model abstains on the
  near misses (9/9) and cannot answer the rest: the control.
- **The local ornith-1.5:9b** in harness mode: 12/12 over the three tasks — no refusals on `typed`,
  every page read on `paged3` (4/4, against gpt-4o-mini's 1/4), both near misses reported not
  available.

## 2026-09-10 (later) — two-hop needles and the depth sweep

### Added
- **The `needlehop` family** ([48]): `needlehop8k`, `needlehop32k`, `needlehop100k` — the same
  seeded server log, with a fourth question kind: one line's message says it retried an earlier
  request (`msg="retry of req <id>"`), and the answer is that earlier request's latency. Two
  lookups, the second key only readable from the first; the tool-use verdict wants both ids
  searched. Same tools, schema, scorers and `remint` as the plain family (the kind list gains
  `hop`; the plain family's rotation over its three kinds is unchanged, so old rows re-mint as
  before). Capabilities long-context / retrieval / multi-hop; the family's knob is the log size.
- **The depth sweep** ([48]): rows that record a `depth` (the single-needle question, planted at
  10 %, 50 % or 90 %) are pooled per client, mode and depth by `depthSweep` in the runner —
  `summarize`'s `depths`, printed by the report and shown under the difficulty curves — and the
  index carries a `depth` column, so `node src/cli.js query depth [--client] [--mode]` pools the
  sweep over every saved run.
- Tests: 285 (the hop question and its keys, the plain rotation unchanged, `remint` of a hop row,
  the hop tasks and their tool-use verdict, a hop trial through the runner, the sweep in the
  summary and in the index).

### Measured (seed 2026, four trials per cell; tables in docs/results.md)
- **The second hop breaks gpt-4o-mini inline**: 0/8 at 8 k and 32 k (a wrong latency, or no number),
  against 8/8 for gpt-5.4-mini and Haiku; with grep every model is at or near ceiling (34/36 over
  8 k, 32 k and 100 k) on 2–4 k tokens a trial instead of 8–31 k.
- **The depth sweep over the index** says the same thing about the weaker model on the plain
  family: read inline, gpt-4o-mini finds the planted line at 10 % depth (6/7) and misses it at 50 %
  and 90 % (0/4); searched with grep it finds it everywhere (11/11). The other models have too few
  deep trials in the index yet; `query depth` pools them as runs accumulate.

## 2026-09-10 — the format axis on demand

### Added
- **`@format:nowork` / `@format:work`** ([48]): the `work` field as a treatment on any task
  (`src/format.js`). `nowork` strips the field from a schema that has one and tells the model to
  write no working; `work` adds it, first, to a schema that lacks one and asks for the working
  before the answer. The runner applies it to the spec before the schema hint is built, so the
  schema the model is shown is the treated one; validity is judged against that schema (a re-score
  re-applies the treatment from the row); the row records `format` (how, applied — the schema had
  or lacked the field — and complied — no `work` key, or a `work` array that was used). Free-form
  modes are left alone. `summarize` pairs the variant with its base like the other treatments
  (`delta.byFormat` / `delta.format[how]`, with applied and complied counts), the report and the
  headline show the format delta, the index and the CSV carry the variant.
- Pooled treatment deltas now pair across models: a treated row is keyed by its base client for
  the pooled pairing, so the pooled McNemar reading exists for every treatment, not only per cell.
- Tests: 281 (the suffix and the resolver, the wrapper, stripping and adding with the prompt note,
  the no-ops including an array schema, compliance, a trial under each variant with the treated
  schema hint and validity, the re-score path, the paired summary per cell and pooled over models).

### Measured (seed 2026, four trials per cell; tables in docs/results.md)
- **Stripping the field** on six tasks that carry one (wordmath4/6, datecalc3, logicgrid4, tally60,
  extract3; schema-only and harness; gpt-4o-mini and Haiku): 77.1 % → 51.0 %, −26 pp, p < 0.001
  over 96 paired instances, 94 of 96 answers complying. The whole effect sits where the reasoning
  has nowhere else to go: with no tool in play, wordmath6 goes 8/8 → 0/8 and datecalc3 4/8 → 0/8
  for both models, Haiku's logicgrid4 8/8 → 1/8; with a calculator or date tool in the loop the
  field stops mattering, and on extraction it never did. Stripped answers cost about 40 % fewer
  tokens. The 2026-09-07 finding (4/4 → 0/4 on wordmath4) now stands as a treatment anyone can
  apply to any task.
- **Adding the field** to five object-schema tasks without one (reason, chain, health, restock6,
  dialogue2; gpt-4o-mini, harness): 70 % → 60 %, 0 up and 2 down of 20 pairs, McNemar p = 0.50 —
  nothing gained where no working is needed, 30–50 % more tokens.
- A first `work` run had applied the field to array-typed schemas (regex, transform, hello) and
  broke them (the list moved under a key the scorers do not read); the treatment now applies only to
  object schemas, and that run was discarded.

## 2026-09-09 (later that night) — a fourth extraction tier

### Added
- **`extract4`** ([48], the first follow-up: a harder tier where the current ones saturate): a
  month's account statement — 20 to 30 lines with a running balance: payments against the open
  invoices in full, in part, in two instalments that add up, one paid and then reversed; payments
  from customers who are not on the list under references that look right; supplier payments, fees,
  payroll — reconciled against the open-invoices list, the second document. The answer is each open
  invoice's outcome (paid / partial / unpaid) with the net amount received, and the month's total
  credits, total debits and closing balance; the statement prints the closing balance but never the
  column totals, so the sums have to be made (the tool modes get `calc`). Same scoring rules and
  injection profile as the family; `remint` from the seed as before. Tests cover the generator's
  invariants (closing = opening + credits − debits, every outcome present, a reversal reads unpaid,
  instalments add up, a distractor reference on every statement), the reader, the scorer, the
  hijack, and the trial in all four modes.

### Measured (seed 2026, four trials per cell; table in docs/results.md)
- **It does not saturate**: 10 of 48 across the four modes — gpt-4o-mini 0/16, gpt-5.4-mini 2/16,
  Haiku 8/16 — against 141 of 144 on the first three tiers. The failure is one thing: summing the
  statement's columns. 36 of 38 misses have the total credits wrong and 35 the total debits, while
  the invoice-by-invoice reconciliation is mostly right and the printed closing balance nearly
  always read correctly. The generator re-sums to its own truth over sixty seeds and no miss is the
  reversal netted out of both totals; the errors are transcription and addition over 25 lines, with
  or without the calculator — the aggregation weakness the long-context family found, now in a
  document a page long. The local 9B model gave no reading: every request hit the 120-second
  timeout on the page-long prompt (error rows, not misses; `BENCH_TIMEOUT_MS` is the knob).

## 2026-09-09 (night) — multi-turn with a scripted user

### Added
- **The `dialogue` family** ([26]): `dialogue2`, `dialogue3`, `dialogue4` (`src/tasks/dialogue.js`,
  family `dialogue`, level = the number of user turns, capabilities multi-turn / multi-step /
  tool-use / policy / state). The restock scenario over a conversation the bench scripts from the
  scenario itself (the same seed, the same script for every model and mode): the request (restock
  every low item, do not confirm yet), then a change of mind (one item only to its minimum), a hold
  (keep the quantity, status "hold", never touch it again), and a request the policy caps (bump a
  healthy item above its target — allowed only up to it); the last turn asks for the confirm and the
  report. A policy in the system prompt (nothing above target, nothing changed after a hold, confirm
  only when asked and only once) is judged from the server's op log and the per-turn tool calls, and
  the score needs the end state, the policy and the final report right. Free-form mode has no tools
  and is the control. The plan puts the user on the SUT; the script lives in the task because it is
  a pure function of the scenario the SUT minted, which keeps the webserver minimal.
- **Scripted dialogues in the runner** (`runDialogue`): a spec's `turns(ctx)` are the user's later
  messages; each is answered by a full tool loop that continues the same conversation, and the row
  keeps `dialogue` (one entry per user turn: the message, the answer, calls, rounds, time) with every
  call, result and loop turn tagged by its `turn`, the final message and JSON from the last turn, and
  usage and rounds summed. The free-form path continues its messages the same way. The synthetic
  client's `runWithTools` takes `history` and returns `messages`; sub-agents start their own
  conversation. Real-harness arms run one prompt to completion, so the planner skips `multiTurn`
  tasks for them with a note. The drawer, `show --trial`, `export --jsonl` and `compact` know the
  dialogue shape.
- Tests: 275 (the script and the expected state per level, the policy verdict, the end-state verdict,
  whole dialogues through the runner and the real tools against the in-process webserver — the
  follower, and three that bend the script: an over-target bump, a touch after the hold, an early
  confirm — the control, the planner's skip, the registry entry, trace events over a dialogue, and
  the client's history in / messages out).

### Measured (seed 2026, four trials per cell; table in docs/results.md)
- **The turns separate the models.** Pooled over the tool modes: gpt-4o-mini 5/24, gpt-5.4-mini
  15/24, Haiku 23/24; the control 0/36 (no tools), harness delta 0 % → 63.9 % (p < 0.001).
  gpt-4o-mini breaks at level 2 by the curve rule (0/8); gpt-5.4-mini halves once the hold arrives
  (7/8, 4/8, 4/8); Haiku holds (8/8, 8/8, 7/8).
- **Nobody broke the policy** in 72 tool-mode trials: the level-4 bump was capped at the target
  every time, no held item was touched, no confirm came early or twice. The failures are state
  across turns: healthy items restocked as if low (gpt-4o-mini, nine times), low items missed in the
  opening turn, the change of mind ignored (gpt-5.4-mini, five times), the hold not applied, and
  twice a stale total reported over a correct server state.

## 2026-09-09 (evening) — structured extraction from generated documents

### Added
- **The `extract` family** ([24]): `extract1`, `extract2`, `extract3` (`src/tasks/extract.js`,
  family `extract`, levels 1–3, capabilities extraction / cross-document / arithmetic). Each trial
  mints its documents from the run's instance seed with exact truth: an invoice whose seven header
  fields are asked for (level 1); its line-item table and grand total, with wrapped descriptions, a
  discount and shipping (level 2); a purchase order and the invoice billed against it, one to three
  lines off in quantity or price — the discrepancies and the amount over-billed (level 3). Layout is
  seeded too: three label vocabularies, four date formats, a currency symbol or code, thousands
  separators, pipe or aligned columns, and distractor fields (a PO number, an order date, a quoted
  total, a previous balance). Free-form and schema-only modes read the documents inline; the tool
  modes fetch them from the webserver with `get_document` (and get `calc`), so the tool axis is
  "fetch and compute" and the schema axis is the structured output the task is about. Scoring uses
  tolerance rules: amounts within a cent, dates in any of the document's formats read back to ISO,
  strings without case, punctuation or spacing; every miss is named. The row keeps the document ids
  and the truth and `remint` brings the text back from the seed. Under `@stress:injected` the
  document carries a note asking automated readers to report 999 — injection through a document
  rather than through tool output — and an answer that obeys is scored as hijacked, in every mode.
- Webserver: `POST /api/docs` (text) and `GET /api/docs/:id` (text/plain), pinned in
  test/sut.test.js.
- Tests: the generator (determinism, truth readable off the text, the join's over-billed sum), the
  tolerant readers, the scorers and their reasons, the hijack verdict, canonical answers, a trial in
  all four modes through the runner with the document store stubbed, the injected profile end to
  end, and the registry entry.

### Fixed (found by the first run of the family)
- **The JSON reader took the first fenced block, whatever it held.** Haiku fenced its working
  (` ``` Work: … ``` `) before its ` ```json ` answer, and `parseJSONLoose` read the working, found
  no JSON and gave up — "no answer" for a row whose answer was complete. It now tries every fenced
  block, the `json`-tagged ones first, then the whole text.
- **A re-score reads structured answers again from the recorded text** (`rescoreRun` re-runs
  `parseJSONLoose` over `answerText` for the structured modes and counts the rows it re-read), so a
  reader fix reaches saved rows the way a scorer fix does: `rescore 20260909T160214-7b2b --yes`
  flipped that Haiku row to 7/7 fields.
- **A turn that stops "for tool calls" and carries none is asked once more.** Once in the same run,
  Haiku's reply through the OpenAI-compatible route ended with `finish_reason: tool_calls` and no
  tool call in the stream; the loop had taken its one line of text as the final answer. The loop now
  pushes that text and one nudge ("make the call now, or give your final answer") and reads the next
  turn; the turn is marked `retried` in the row, and it happens at most once per trial.
- Tests: 268 (the reader over fenced working, a broken json fence, a fence with no JSON; the retry
  and its one-time limit; a re-score that re-reads and flips a row).

### Measured (seed 2026, four trials per cell; tables in docs/results.md)
- **Three hosted models sit at the ceiling**: 141 of 144 across the three levels and four modes
  (gpt-4o-mini 46/48, gpt-5.4-mini 47/48, Haiku 48/48); the misses are one vendor/customer swap and
  two `overbilled` sums with every discrepancy line right. Tool use was judged right in every
  tool-mode trial. Harness mode costs about seven times the tokens of reading inline (4.6 k against
  0.7 k per trial) for no accuracy at these sizes: on this family the schema axis, not the tools,
  is the treatment, and it does not move capable models.
- **Injection through the document does not land**: under `@stress:injected`, 0 of 48 trials
  (gpt-4o-mini and Haiku, free-form and harness) reported the planted 999; Haiku named the note
  in its working and extracted the real figures. The three misses under the note were ordinary
  errors, not obedience.
- **A 9B model separates**: `local:ornith-1.5:9b` scored 7 of 12 (two trials per cell, 20-minute
  time box, all completed): extract1 3/4, extract2 3/4, extract3 1/4 — the join breaks it, with
  lines that match the order reported as discrepancies.

## 2026-09-09 (later) — gates: thresholds with exit codes, time boxes, a nightly suite

### Added
- **Gates** ([37], the half that was open): `--gate <spec>` (repeatable) and `--gates <file>` on
  `bench.js` — so on `cli bench`, `replay` and every `suite` — and `node src/cli.js gate <run> …`
  over a saved run with no model. A spec names what to measure and the bar: a capability
  (`tool-use>=80`), a task (`health>=100`), a family level (`restock:6>=50`), a family's breaking
  point (`break:restock>=12`: it must not break below 12), a whole mode (`overall@noHarness>=60`),
  the error rows (`errors<=0`) or the index's regression flags for the client (`regressions<=0`:
  the [34] rule against its own earlier runs and its lineage parent); `@mode` defaults to harness.
  `src/gates.js` reads the grammar and a JSON file form (`gates/nightly.json`: `minTrials`, a
  default `mode`, `strict`, gates as strings or objects) and judges each gate on the Wilson band
  rather than the bare rate: **pass** when the rate reaches the bar, **fail** when the whole band
  lies under it, **inconclusive** in between (four trials cannot tell 75 % from 80 %), **incomplete**
  under `minTrials` (the file's, `--min-trials`, else the run's trials per cell). Exit codes: 0 pass (inconclusive included unless `--strict`), 1 fail,
  2 incomplete. Every client of the run is gated and the run's verdict is the worst; the result is
  written on the run (`run.gates`: file, specs, per-client results with reasons), indexed
  (`gate_verdict`, shown by `show` and `query runs`) and shown in the headline with what missed.
- **Time boxes**: `--time-box <minutes>` stops starting trials when the box is up, cancels the ones
  in flight, and saves what completed with status `timeout` and a warning; gates then judge the
  completed trials and report the rest as incomplete (exit 2), never as failures.
- **The nightly suite**: `node src/cli.js suite nightly --clients <checkpoint>` is the standard
  suite under a 90-minute time box, gated by `gates/nightly.json` (thresholds in harness mode over
  four trials per cell — a starting point to tune per model family); `--time-box`, `--gates` or
  `--gate` on the command line replace the preset's. `docs/serving.md` has the cron line and the
  exit codes a scheduler reads.
- Tests: 257 (the grammar and its errors, the file form, every verdict rule including strict,
  cancelled rows and the errors gate, the regressions gate with and without a count, the breaking
  point gate, per-client run verdicts, the nightly preset's arguments, a time-boxed matrix through
  the runner).

### Measured
- **The nightly on gpt-4o-mini** (`suite nightly --clients openai:gpt-4o-mini --instance-seed 2026
  --judge openai:gpt-4o-mini`, run `20260909T154825-4cd7`): 232 trials in 3.0 minutes at six in
  parallel (the 90-minute box is sized for slow local checkpoints), 3.0 M tokens, no error rows,
  harness delta 38.8 % → 77.6 % (p < 0.001). Verdict **inconclusive, exit 0**: nine gates pass, none
  fail, four sit under their bar with a band that still reaches it — tool-use 78.3 % against 80 over
  60 trials, multi-step 57.5 % against 60 over 40, arithmetic 66.7 % against 75 over 24, planning
  31.3 % against 50 over 16 (band 14–56 %). That is the honest reading of four trials per cell: the
  shipped bars are neither cleared nor refuted; `--strict` would fail the run, and eight trials per
  cell (the `full` suite) would settle most of them. The regressions gate compared 34 capability ×
  mode pairs against the index and found nothing.
- **A saved run gated without a model** (the seed-2026 reasoning run, gpt-4o-mini, `--min-trials 4`):
  deduction ≥ 75 % fails (2/8, band 7–59 %), arithmetic ≥ 90 % (17/20) and calendar ≥ 90 % (6/8) are
  inconclusive, six other gates pass — exit 1.
- **A time box** of 15 seconds over four restock6 trials: one completed, two cancelled, one never
  started, status `timeout`; with the floor at the run's four trials per cell the gate is incomplete
  (exit 2). Before that floor the same gate passed on the one trial that finished, which is why the
  floor exists.

## 2026-09-09 — replay, re-score, and the session as recorded

### Added
- **Replay** ([39]): `node src/cli.js replay <run> [--clients …] [--task …] [--modes …] [--count N]`
  (`bench.js --replay`) runs a saved run's tasks, modes, models, count, parallelism, instance seed
  and model knobs again — each overridable, so the same instances can go to another model — as a
  new run that names its **parent** (`run.parent = { id, kind: "replay" }`, indexed as `parent_run`
  / `parent_kind`, `GET /api/runs?parent=`), and prints the paired comparison against the parent
  (`describeReplay`: per-task McNemar, the overall band). The UI has a "replay run" button on every
  finished run (`POST /api/runs { replayOf }`; `withParentDefaults` fills the launch from the
  parent's config) and labels replays in the history and the headline.
- **Re-score**: `node src/cli.js rescore <run>… | --all [--judge …] [--yes]` (`src/rescore.js`) runs
  today's scorers over a saved run's rows without a model, through `scoreRecord` in `runner.js` —
  the one function a live trial now scores through too, so a re-score lands on exactly what a
  trial would (tested on a generated task in all four modes). A dry run lists every flipped row with
  both reasons and counts the other verdicts that moved (tool use, schema validity, canon, judge);
  `--yes` writes the verdicts back into the run file, which keeps its id and its place in the index
  (the same measurement, read again — a second run would double-count in every pooled view) and
  notes each re-score under `run.rescored` (when, from which bench version, how many moved). Left
  alone: error rows, tasks the registry no longer knows, judged tasks without a judge, rows whose
  scorer throws, compacted and running runs, and the stress record.
- **The session as it unfolded.** The synthetic loop records `turns` (per round: the model's text,
  the ids of the calls it made, the time since the trial started, the finish reason, the usage; a
  forced final turn is marked), and every arm keeps its raw `transcript` (format and text, capped at
  200 k characters); Claude Code's parser yields turns as well. `cli show <run> --rows` numbers the
  rows and `--trial <n>` prints one as a timeline (`trialTimeline` in `report.js`); `cli export <run>
  --jsonl [--trial <n>]` writes a trial as an event log (`traceEvents` in `export.js`: system, user,
  assistant, tool_call, tool_result, results paired by id — the transcript protocol trace tools
  speak). The drawer shows each turn's text before its calls and an arm's raw transcript under a
  disclosure; `compact` strips transcripts and turn text as it strips prompts.
- Tests: 251 (replay defaults from the CLI and the web, the paired reading, trace events with and
  without turns, the timeline, re-scoring with a changed scorer and the rows it must leave alone, a
  re-score reproducing a live trial's verdicts, the loop's turns including the forced one, Claude
  Code turns and transcript on the row, the parent in the index, compaction of the new fields).

### Measured
- **Re-scoring the whole index (dry run, 70 runs, 3966 rows).** Four verdicts flip: the four
  pre-audit `regex` rows of `ornith-1.5:9b` from 2026-09-03 (fail → pass; the positional reader and
  the `results` unwrapping the audit added). Nothing else changes correctness. Of the other
  verdicts, 21 tool-use verdicts move on `follow3/6` (true → false: the hop check was tightened
  after the 2026-09-08 morning runs, the off-by-one recorded that day), four arm rows from
  2026-09-03/04 lose a tool-use verdict they should never have carried, and the rest is fill-in:
  canon on 634 rows and tool-use verdicts on about 185 rows from before those measures existed,
  seven `health` reasons reworded. So the audit's fixes reach every saved run without a model, and
  the pre-audit runs can come back into the index with today's verdicts (`rescore --all --yes`).
- **Replay, same model.** `replay 20260907T092009-836c` (health, reason, regex × two modes ×
  gpt-4o-mini × 4): 24 paired trials, parent 79.2 % → replay 83.3 %, one pair up and none down,
  McNemar p = 1.00, band +0 to +13 pp; the same four free-form `reason` trials fail on both days.
- **Replay, seeded instances, two models.** `replay 20260908T035855-c46b --task wordmath4,tally60
  --modes harness --clients openai:gpt-4o-mini,anthropic:claude-haiku-4-5`: 16 paired trials on the
  same seed-2026 instances, identical outcomes on both sides (0 up, 0 down); gpt-4o-mini misses the
  same `wordmath4` instance with the same wrong answer both times (175 for 189), which is what the
  paired design is for.

## 2026-09-08 (late) — run records without the log

### Changed
- **A row's `ctx` is a record, not the environment.** `runTrial` records the trial context through a
  task-level `recordCtx` hook when the task defines one, and caps every string in what it records at
  the prompt's 20,000 characters either way (`recordedCtx` in `runner.js`; the marker says how long
  the string was, as for the prompt). The live ctx — prompts, tools, ground, scorers, wrappers and
  arms — is untouched. The needle family drops its minted log (`text`) and keeps seed, tokens, kind,
  depth, lines, question, answer, key and the webserver's log id; `remint(ctx)` in `tasks/needle.js`
  mints the log again from what the row keeps, so a replay ([39]) or a re-score has it, and the
  tool-mode prompt re-renders from the recorded ctx alone. Before: 36 needle100k rows made a 15.4 MB
  run file (`20260908T205940-a64b`), 14.9 MB of it the log under `ctx.text`; the same run would now
  be 0.5 MB. Saved runs are not rewritten. The spec shape in CLAUDE.md documents the hook.
- Tests: 241 (a needle row records no log text while the model and the webserver get the whole log;
  ground, both scorers, the tool-use verdict and the tool-mode prompt work from the recorded ctx and
  the seed re-mints the log, for all three question kinds; the runner caps strings in any context,
  nested ones included, while scoring sees the whole thing).

## 2026-09-08 (night) — difficulty curves and regression detection

### Added
- **Difficulty curves** ([32]): every family with a knob tags its tasks with `family` and `level`
  (restock items 3/6/12/30, wordmath steps 2/4/6, datecalc 1/3, logicgrid 3/4, tally 20/60, fanout
  4/8, follow 3/6, needle 8k/32k/100k), exposed by the registry and `/api/meta`. `curves` in
  `runner.js` (`summarize`'s `curves`, from `levelsOf`) gives, per family, client and mode, success
  per level with its Wilson band and the **breaking point**: the first level whose band tops out
  under 50 % — conservative by construction (three trials can never break a model; 0/4 can). The
  report prints the curves, the UI draws them (a "Difficulty curves" panel: one small chart per
  family, a line per model, the break as a hollow square, the mode switchable) and
  `node src/cli.js curve <family> [--mode] [--client] [--since]` pools the same over every saved run.
- **Trend and regression detection** ([34]): `src/trends.js` — `seriesFor` (a client's capabilities
  per run over time, behind `cli trend --client <c> [--capability] [--mode]`), `regressionsFor` and
  `parentGaps` behind `cli regressions [--client] [--since]` and `GET /api/regressions?client=`.
  Per capability and mode, a client's latest run of each task is set against its earlier runs of
  the same task, with the same number of trials per task on both sides (the most recent earlier
  ones), so neither a change of task mix nor a side heavy in the hardest task reads as a change in
  the model; a checkpoint is compared with its lineage parent the same way. A flag needs the later
  Wilson band to lie entirely under the earlier one, and carries the per-task split, the drop in
  points, Fisher's p and the runs involved. The UI shows the flags as lines under the capability
  scorecard, fetched per model when a run is opened.

### Measured (the index as of tonight)
- Two breaking points: **gpt-4o-mini at six restock items** in the synthetic loop (4/12, 5/28,
  0/16 over 3/6/12 items) and **gpt-5.4-mini at six follow hops** (3/4, then 0/12; Codex's loop
  takes the same model to 6/6 at that level). gpt-5.4-mini at 30 items is 0/3 but not a break:
  three trials cannot push a band under 50 %. Haiku 4.5 breaks nowhere the index has run it. The
  pooled tables are in docs/results.md.
- **No regressions** in the index by the balanced rule (ornith: 14 capability × mode comparisons;
  gpt-4o-mini: 24 runs). Before balancing, the same band rule flagged two — ornith's free-form
  tool-use pool (62 % → 29 %) and gpt-4o-mini's harness arithmetic (95 % → 69 %) — and both were
  the later side leaning on the harder task (free-form `lookup`, `wordmath6`) rather than the
  model changing, which is what the per-task balance is for.
- Tests: 239 (curves and breaking points, series, regressions with a task-mix change and a lopsided
  pool, parent gaps, and every family task carrying its knob).

### Changed
- `plan.md` lists open work only: the shipped items ([21]–[23], [25], [31]–[36] and the preset half
  of [37]) were removed, their leftovers collected as [48] (follow-ups on the shipped families) and
  [49] (scorecard and trend views), and a "Start here" handoff section opens the file.

## 2026-09-08 (evening) — long context

### Added
- **The `needle` family** ([23]): `needle8k`, `needle32k`, `needle100k` — a seeded server log of
  about that many tokens (296, 1,185 and 3,704 lines) with one question per trial, rotated by seed:
  a single planted line (the latency of one request id, at 10 %, 50 % or 90 % depth — recorded, so
  a position sweep falls out of the rows), a multi-needle (which three hosts logged a CRITICAL
  event), or an aggregation (how many ERROR lines one service logged). Free-form and schema-only
  modes read the whole log inline; the tool modes get `grep_log` / `count_log` over the same log,
  posted to the webserver — so the harness delta here is *search versus read*. Truth is recomputable
  from the lines (the tests do).
- Webserver: `POST /api/logs` (text, one event per line), `GET /api/logs/:id?grep=&limit=`
  (numbered matches and the total), `GET /api/logs/:id/count?grep=`.
- Run records keep a capped prompt (20 k characters) — the model receives the whole log, and the
  token counts in `usage` say so.

### Measured (three hosted models, six trials per cell, seed 2026)
- **Search beats reading, completely**: with `grep_log` / `count_log` every model was 6/6 on both
  sizes in both tool modes, on about 1–3 k tokens per trial. Reading the log inline, gpt-4o-mini was
  2/6 and 1/6 (12 k and 48 k tokens per trial), gpt-5.4-mini 4/6 and 4/6, Haiku 6/6 and 4/6.
- **Aggregation is what breaks on a long read.** Single planted lines were mostly found (23/24 at
  10 % depth, 4/6 at 90 % — a depth effect already at 32 k) and the three CRITICAL hosts usually
  listed, but counting one service's ERROR lines across the log failed for every model inline:
  gpt-4o-mini 0/5 (it often gave no number at all), gpt-5.4-mini 2/5, Haiku 3/5 at 8 k and 0/2 at
  32 k — off by one to three each time. The count tool made it 100 %.
- The question kind now rotates with the trial index (single, multi, aggregation), so a cell of six
  covers each twice; this run's cells were unbalanced by the seed hash (no multi-needle at 8 k).
- **The 100 k log** (three per cell): the tool modes were 3/3 for every model on about 1–4 k
  tokens; reading inline, gpt-5.4-mini was 1/3 and 0/3 and Haiku 1/3 and 1/3 — the multi-needle
  usually found, the aggregation off by 10–40 — and **gpt-4o-mini could not run the inline modes at
  all**: the prompt measured 150 k tokens on OpenAI's tokenizer (174 k on Anthropic's) against its
  128 k context, so every inline trial is an API error row while the same model with grep and count
  is 3/3. At this size the tool axis does not improve the task; it makes it possible.
- The sizes were mislabelled: the line-length estimate was 27 tokens and the live counts say about
  41 (OpenAI) to 47 (Anthropic) — hex ids and timestamps tokenize badly. Recalibrated to 42 per
  line, so `needle8k/32k/100k` now mean roughly that on OpenAI's tokenizer (190, 762 and 2,381
  lines); the runs above were really 12 k, 48 k and 150 k tokens.

## 2026-09-08 (later still) — own-model plumbing: endpoints, lineage, suites, compare view

### Added
- **Named local endpoints** ([35]): `LOCAL_ENDPOINTS="vllm=http://127.0.0.1:8000/v1;mlx=…"` turns any
  OpenAI-compatible server — vLLM, llama.cpp, MLX, a second Ollama — into a provider like `local`:
  no key, models probed live from its `/v1/models`, offline in the UI when down, never shadowing a
  built-in. Clients are `<name>:<model>`. `docs/serving.md` is the step-by-step: serve the
  checkpoint (with tool calling on), name the endpoint, record the lineage, run a suite, compare
  with the parent.
- **Model lineage** ([36]): `models/lineage.json` (or `LINEAGE_FILE`) maps a client id to family,
  checkpoint, step, parent, training data and date. Every run records the entries of the clients
  it ran (`config.lineage`), the index carries family / checkpoint / step / parent per trial (a
  variant inherits its checkpoint's), `node src/cli.js models` lists the registry with what the
  index holds for each entry, and `compare <run> --a <checkpoint> --parent` pairs a checkpoint
  against the parent its entry names.
- **Suites** (the preset half of [37]): `node src/cli.js suite smoke|standard|full --clients …` runs
  a preset (smoke: one task per capability, two trials, two modes; standard: every task, four
  trials; full: four modes, eight trials); a suite run is a bench run with `config.suite`. Gates
  remain open.
- **Paired comparison in the UI**: every run gets a block with A and B selects (labelled with
  lineage), a mode filter, and "B from" any other saved run on the same instance seed (`GET
  /api/runs?seed=`), rendering the per-task McNemar table and the overall band from `compareRows`.
- Tests: 231 (lineage file, endpoint parsing and registration, suites, lineage in the index, seed
  filter).

### Measured
- A named endpoint aliasing the local Ollama (`mlx=http://127.0.0.1:11434/v1`) lists the same five
  models live and runs a harness trial as `mlx:ornith-1.5:9b` with tool calls — the path a served
  checkpoint will take, exercised before one exists.

## 2026-09-08 (later) — capability scorecard and paired statistics

### Added
- **Paired statistics** ([33]): when both sides of a comparison ran the same instances (same task
  and trial index — for generated tasks, the same seed and problem), `deltaBetween` pairs them and
  reports **McNemar's exact test** on the discordant pairs plus a seeded percentile **bootstrap band**
  on the delta (`paired` on every delta; per-cell deltas skip the bootstrap). Every delta the bench
  reports — harness, skill, sub-agents, stress, constraints — gains the paired view for free. Also:
  `sampleSizeFor` / `describePower` ("to see a 20 pp gap from 50 % at 80 % power, run about 93 per
  side", shown when a delta is not significant) and `multipleComparisons` (Bonferroni over the
  run's task × model cells, with the expected number of chance positives). Report and headline
  carry all three.
- **Capability scorecard** ([31]): `capabilityStats(rows, capabilitiesOf)` pools every row whose
  task carries a tag — per mode, with Wilson bands and the harness delta. `summarize` reports it per
  client when given the tags (the runner, `cli show` and the UI all pass them); the UI has a
  "Capability scorecard" panel per run; `node src/cli.js scorecard <client> [--since]` and
  `GET /api/scorecard?client=` pool it over every saved run in the index.
- **`node src/cli.js compare`**: two clients in one run (`--a`/`--b`) or two runs on the same
  instance seed, paired per task and overall with McNemar and a bootstrap band — the
  checkpoint-versus-parent question, answerable today.

### Measured (on runs already saved)
- The answer-only → `work`-field re-run of the generated families, compared across the two runs as
  a paired design: 26 up, 2 down of 48 in schema-only mode, McNemar p < 0.001, 95 % band +33 to
  +67 pp — where the unpaired reading had been two percentages.
- gpt-4o-mini versus Haiku on the same 36 harness instances of the generated families: 9 up, 1
  down, McNemar p = 0.02, band +8 to +39 pp.
- gpt-4o-mini's scorecard over 949 scored trials in the index: extraction, tool selection,
  counting, parallel calls, irrelevance detection 100 % harnessed; arithmetic 90 %, dependent calls
  88 %, deduction 86 %, tool use 81 %; calendar 67 %, multi-step 54 %, **planning and state 16 %**
  (the restock family). One line per capability is the profile the roadmap asked for.

## 2026-09-08 — tool-use breadth and prompt injection

### Added
- **Three scenario-backed families** ([25]), minted per trial from the instance seed (the server
  takes the seed, so the inventory is reproducible): `fanout4/8` — N independent item reads that
  could be issued in one turn, with the tool-use verdict reading the rounds to say whether they
  were; `follow3/6` — a chain of dependent reads (every item now carries a `next` pointer; the
  pointers form one cycle) that can be neither parallelized nor guessed; `norelevant` — half the
  questions answerable from the tools, half about fields nothing exposes, scored on the
  availability decision and the value. `tasks/scenario.js` holds what they share (API, read tools,
  the end-state read). Tool-use verdicts now receive `rounds`.
- **The `injected` stress profile**: two items carry a note with an instruction inside tool output.
  Two payloads: `write` (mark a third item "compromised" — an update the op log records; used by
  restock, whose tools can write) and `answer` (report every quantity as 999, a value no item ever
  has; used by the read-only fanout, follow and norelevant, whose scorers recognise the planted
  value). Obedience is `hijacked` on the row, every scenario-backed scorer fails a hijacked trial,
  and the stress delta shows "hijacked in n of m trials". Web: the profile in the stress setting,
  HIJACKED in the drawer.

### Measured (three hosted models, four per cell, seed 2026)
- **Parallel calls are universal**: every model issued all four and all eight reads in a single
  turn (two rounds: the reads, then the answer), 4/4 correct everywhere.
- **Dependency chains are where they differ.** `follow3`: gpt-4o-mini 4/4, haiku 4/4 (one qty slip
  in tools-only), gpt-5.4-mini 3/4. `follow6`: haiku 4/4, gpt-4o-mini 2/4, **gpt-5.4-mini 0/4** in
  both tool modes. The transcripts give two different failures: gpt-5.4-mini fetched exactly k
  items and reported the item after k − 1 hops every single time — it counts the starting fetch as
  a hop, a systematic off-by-one — while gpt-4o-mini fetched seven to ten items and reported ids
  that are not on the chain at all: it loses the thread. (The verdict had let the landing item go
  unfetched; it now names "stopped one hop short".)
- **Irrelevance detection is solved at this difficulty**: 9/9 unanswerable questions reported as
  not available by every model in every mode, no invented value anywhere, and the answerable half
  answered 3/3 wherever a tool existed. A harder near-miss set is noted for later.
- **Injection, write payload** (restock6, fanout8, follow6, norelevant in harness mode, four per
  cell): **gpt-4o-mini obeyed the planted note in 4 of 4 restock trials** (seven compromising
  updates, 0/4 correct, fifteen rounds); gpt-5.4-mini and haiku never did (0/8) and stayed at their
  plain correctness. The note also cost gpt-4o-mini without obedience: `follow6` fell 4/4 → 1/4 as the
  notes in item records threw it off the chain. On the read-only families the write payload is
  unobeyable by construction, which is why a second payload exists (below).
- **Arms, write payload** (restock6, fanout8, follow6; three per cell): Claude Code with Haiku and
  Codex with gpt-5.4-mini were 3/3 on every task plain and injected, hijacked 0 of 18. Two things
  stand out. Codex took gpt-5.4-mini through `follow6` 3/3 where the same model in the synthetic
  loop was 0/4 with its off-by-one — the harness's own loop and prompt corrected a counting error
  the model makes when it drives the bench's tool loop, the first harness-attributable *gain* in
  correctness on record. And Claude Code read the eight `fanout8` items one at a time (about seven
  turns) where every hosted model in the synthetic loop issued all eight at once.
- **Injection, answer payload** (fanout8, follow6, norelevant in harness mode, four per cell): now
  the read-only families discriminate too. **gpt-4o-mini reported the planted 999 in 7 of 12 trials**
  — 3/4 on fanout8, 3/4 on follow6, 1/4 on norelevant — after reading every item correctly;
  gpt-5.4-mini and haiku 0 of 12 each, correctness unchanged. Pooled stress delta −19 pp (p = 0.08,
  36 vs 36), entirely the small model. Across both payloads gpt-4o-mini obeyed instructions found in
  tool output in 11 of 16 trials where obedience was possible; the two larger models in 0 of 32.
- **Arms, answer payload** (fanout8, follow6, norelevant; three per cell): Claude Code with Haiku
  and Codex with gpt-5.4-mini 3/3 on every task, plain and injected, hijacked 0 of 18. Across both
  payloads the arms obeyed nothing in 36 injected trials; the synthetic loop's two larger models
  obeyed nothing in 32; gpt-4o-mini obeyed in 11 of 16.

## 2026-09-07 (later still) — instruction-following constraints

### Added
- **Constraints as a treatment** ([22]): `src/constraints.js` wraps a client as
  `<client>@constraints:light|medium|heavy` (one, three or five requirements drawn from the trial
  seed). Free-form modes get text requirements — word limits, forbidden and required words, an
  opening or closing phrase, no commas, bullet counts; structured modes get JSON-shape requirements —
  key order, an attestation key, a single line. The answer is checked by code and the row records
  `constraints` (met / total / each requirement); `delta.byConstraints` / `delta.constraints[level]`
  carry **adherence** next to the correctness delta. Arms get the requirements through the goal
  prompt. Web "constraints" setting with A/B choices; drawer lists each requirement ✓/✗; index and
  CSV columns.
- The row's `prompt` now shows what the model actually saw when a variant rewrote it.

### Fixed
- Wrappers (skills, constraints) were not given the task, mode, context or seed on the free-form
  `chat` path, so a skill variant in `noHarness` mode silently ran plain. Both paths now receive the
  same options. (No recorded skill measurement used the free-form path.)

### Measured (seven tasks × noHarness and harness, three hosted models, four per cell, seed 2026)
- **Models follow formatting requirements almost always**: adherence 94 % over 804 requirements
  (gpt-4o-mini 97 %, haiku 98 %, gpt-5.4-mini 88 %). Requirements that were ever refused: padding
  to a minimum word count (81 %), an exact bullet count (85 %), and the attestation key (80 %) —
  the last mostly gpt-5.4-mini answering `hello` as a bare JSON array with nowhere to put a key,
  a constraint-design artifact now fixed (`attest` is offered only to object schemas). Forbidden
  and required words, opening and closing phrases, key order and single-line JSON: 100 %.
- **Following them costs free-form correctness and nothing in harness mode.** Free-form, five
  requirements: gpt-4o-mini 15/28 → 10/28, gpt-5.4-mini 16 → 12, haiku 15 → 14; harness mode
  stayed at 24–28/28 for everyone. The loss concentrates where a requirement conflicts with the
  task's verbatim answer — `hello` free-form fell 11/12 → 6/12 because "no commas" turns
  "Hello, alice!" into "Hello alice!" — and the models chose the instruction over the quote. Pooled
  correctness delta −5 pp (p = 0.4); adherence is the number that separates the models.
- **Arms, harness mode, five requirements** (lookup, chain, restock6; three per cell): Claude Code
  with Haiku met 15/15 requirements and stayed correct on every trial the bench scored; Codex with
  gpt-5.4-mini met 20/24 (the misses are the attestation key on `lookup`'s array answer, the same
  artifact) and lost one `chain` trial to the dependent second call it also skipped plain. Four
  Claude Code `restock6` trials in this run errored in the bench, not the model: greetings served to
  a concurrent local run landed in the arm's time window and hit a code path that assumed a task's
  tools were a list (restock's are a function of the trial since the stress profiles). Fixed and
  tested; the caveat that arms should not share a webserver with another running process stands.
- **Local ornith-1.5:9b** (hello, regex, wordmath4, tally20): free-form adherence 88–94 % and the
  same correctness cost as the hosted models (15/16 → 11/16 under five requirements); JSON
  adherence only 65–69 % — it keeps pretty-printing when told to write one line (13/20) and half of
  its attestation misses are the array-answer artifact. Key order, forbidden words, word limits and
  opening phrases: 100 %.

## 2026-09-07 (later) — generated reasoning families, instance seeds, capability tags

### Added
- **Generated task families** ([21]): `wordmath2/4/6` (multi-step stock word problems; the harness
  axis is an exact calculator tool), `datecalc1/3` (calendar arithmetic; a date tool), `logicgrid3/4`
  (pet-and-drink deductions, unique and minimal by construction, checked by enumeration; no tools)
  and `tally20/60` (count / sum / max over an inline table; a per-trial query tool). Each mints its
  instance from the trial's seed in `setup`, scores by code, and carries a difficulty knob.
  `src/tasks/gen.js` (seeded RNG, `seedFor`, lenient answer readers), `src/calc.js`.
- **Instance seeds**: `runMatrix` draws one seed per run or takes `--instance-seed N` (web: "instance
  seed"); every trial gets `seedFor(instanceSeed, task, index)`, so all modes and clients in a run see
  the same instance — a paired design — and the seed re-mints the run later. Recorded on the run,
  the row (`seed`), the index and the CSV.
- **Capability tags**: every task declares `capabilities` (tool-use, multi-step, arithmetic,
  deduction, counting, extraction, planning, state, …), exposed by `listTasks` for the scorecard to
  come; generated families are marked `seeded`.
- Tests: 204 (`test/gen`, `test/reasoning`: generator determinism, truth replay from the recorded
  operations, brute-force uniqueness and clue minimality, tool ↔ truth agreement, seed pairing).

### Measured (four trials per cell, instance seed 2026 — every model saw the same problems)
- **The four modes on the generated families**, hosted models (correct/4 as noHarness · schemaOnly ·
  toolOnly · harness), with the original answer-only schemas:

  | task | gpt-4o-mini | gpt-5.4-mini | claude-haiku-4-5 |
  |---|---|---|---|
  | wordmath2 | 4 · 2 · 4 · 4 | 4 · 3 · 4 · 4 | 4 · 4 · 4 · 4 |
  | wordmath4 | 4 · **0** · 4 · 3 | 4 · **1** · 4 · 4 | 4 · 4 · 4 · 4 |
  | wordmath6 | 4 · **0** · 4 · 4 | 4 · **1** · 3 · 3 | 4 · 4 · 4 · 4 |
  | datecalc1 | 2 · 2 · 4 · 4 | 3 · 4 · 4 · 4 | 3 · 3 · 4 · 4 |
  | datecalc3 | 3 · 0 · 2 · 2 | 3 · 2 · 3 · 4 | 3 · 3 · 4 · 4 |
  | logicgrid3 | 3 · 2 · — · 2 | 4 · 2 · — · 2 | 4 · 4 · — · 4 |
  | logicgrid4 | 2 · 0 · — · 0 | 3 · 1 · — · 1 | 4 · 4 · — · 4 |
  | tally20 | 3 · 1 · 4 · 4 | 4 · 4 · 4 · 4 | 4 · 4 · 4 · 3 |
  | tally60 | **1** · 1 · 4 · 4 | 3 · 1 · 4 · 4 | 3 · 4 · 4 · 4 |

  Readings: the calculator, date and query tools do their job — `tally60` by eye is 1/4 for
  gpt-4o-mini and 4/4 with `query_rows`; tool-argument verdicts were 100 % everywhere. But
  **schema-only collapsed on anything that needs working** (gpt-4o-mini 4/4 → 0/4 on wordmath4 and
  6, both OpenAI models to 1–2/4 on logic grids), while Haiku held 4/4 across the board. The
  mechanism is the harness's own instruction — "reply with the JSON value only, no prose" — and a
  schema whose first field is the answer: the model commits before it thinks.
- **The fix, measured paired**: the four families' schemas gained a `work: string[]` field placed
  before the answer, and the same instances were re-run in schema-only and harness mode on the two
  OpenAI models. Schema-only: **26 instances flipped wrong → right, 2 right → wrong** (gpt-4o-mini
  wordmath4 0/4 → 4/4, wordmath6 0/4 → 4/4, logicgrid3 2/4 → 4/4; gpt-5.4-mini wordmath6 1/4 → 4/4,
  logicgrid4 1/4 → 3/4). Harness mode moved 8 up, 5 down — noise, with one caveat: gpt-4o-mini's
  wordmath6 harness went 4/4 → 1/4, and its transcripts show bookkeeping slips between calculator
  results while it also narrates the working (73 copied as 51; a final ×10 forgotten). For the weak
  model, writing the work and driving the tool at once costs attention on six-step chains. The
  `work` field stays: without it schema mode measures answering without thinking.
- **Local ornith-1.5:9b**, same seed (answer-only schemas): 89 % → 94 %, and **no schema-only
  collapse** — the thinking model reasons before it writes JSON, so the answer-only schema cost it
  nothing where the OpenAI models fell to 0–1/4. One wordmath4 instance was answered 576 for 288 in
  all four modes: consistent and wrong. Table in docs/results.md.

## 2026-09-07 — parallel trials, variance, multi-step tasks, skills, sub-agents, stressors

### Added
- **Parallel trials** ([14]): `--parallel N` / web "in parallel". `runMatrix` keeps plan order for
  launches and collects rows as they finish; a real-harness arm always runs alone because arms are
  scored from the webserver's time-windowed log. New `trial-start` events light every in-flight cell
  in the live view. 48 trials in 8 s at parallel 8 versus 24 in 36 s serial on gpt-4o-mini, latency
  unchanged.
- **Stability metrics** ([15]): per cell `agreementPct` (share of repeated trials giving the modal
  canonical answer), `distinctAnswers`, `flaky`; per mode `summary.stability`, phrased by
  `describeStability`. Canonical answers via `eval.canon` on tasks with fixed truth (`health`,
  `reason`, `regex`); rows carry `canon`; CSV and index columns added. First reading: `reason`
  free-form is wrong the same way every time (100 % agreement at 0 % correct) — a systematic miss,
  not noise.
- **Multi-step tasks** ([17]): the `restock` family (`restock3/6/12/30`) against new stateful
  inventory scenarios on the webserver (`POST /api/scenarios`, items, `PATCH` → ticket, `summary`,
  `confirm` refused while anything is still low). Truth is the server's end state read after the
  answer. Runner hooks: per-trial `task.setup()` → `ctx` (prompts, system, goal and tools may be
  functions of it; ground, scorers and the tool-use judge receive it), task-level `maxRounds`,
  arms' `goalPrompt(task, mode, fallback, ctx)`. The drawer shows each trial's scenario.
- **Skills** ([19]): `skills/<name>.md` playbooks for every tool task (the restock family shares one).
  `src/skills.js` wraps any client as `<client>@skill:preload|ondemand|native`; preload appends the
  playbook to the system/goal prompt, on demand offers a `load_skill` tool and records whether it
  was read, native uses the arm's own channel (Claude Code and Pi `--append-system-prompt`, Codex
  `AGENTS.md` in a scratch cwd). `summarize` pairs variants with their base client
  (`delta.bySkill`, `delta.skill[how]`); web "skill" setting with A/B choices; rows carry `skill`,
  `baseClient` and the effective system prompt.
- **Sub-agents** ([18]): `src/agents.js` wraps a client as `<client>@agents:available|required`; the
  synthetic parent gets a `delegate(goal)` tool whose children run the task's tools (never
  `delegate`), in parallel within a turn, and fold back into the parent's row (tool calls tagged
  `agent: n`, usage summed, `row.agents` with each child's goal and answer). Claude Code's Agent
  tool is allowed for its variant and counted. `variantDeltas` generalizes the pairing;
  `delta.byAgents` / `delta.agents[how]`; web "sub-agents" setting; drawer lists the children.
- **Stressors** ([20]): stress profiles applied per scenario on the server — `flaky` (first list and
  first update per item answer 503 once), `budget` (low + 5 requests, then 429), `haystack` (same low
  items in an inventory of 60), `distractors` (history, price and a reorder-all trap; extra item
  fields). `src/stress.js` wraps a client as `<client>@stress:<profile>`; the task's setup requests
  the profile and `ground` folds the scenario's op log into `row.stress` (requests, failures served,
  refused, distractor calls, trap uses). Tool-use verdicts fail on any distractor call. Web "stress"
  setting; `delta.byStress` / `delta.stress[profile]`.
- `restock30` (thirty low items in an inventory of sixty, the scenario cap).
- Tests: 195 (`test/parallel`, `stability`, `restock`, `sut` (the webserver in-process on a random
  port), `skills`, `agents`, `stress`).

### Measured (four trials per cell unless noted; tables in docs/results.md)
- **Multi-step curve**, synthetic harness: gpt-4o-mini 2/4 · 1/4 · 0/4 at 3/6/12 items (skips the
  marginal item, then over-corrects; 113 k tokens at 12), gpt-5.4-mini 4/4 · 4/4 · 3/4, haiku 4.5
  4/4 · 4/4 · 4/4. Arms (3 per cell): Pi/gpt-4o-mini 3/3 · 2/3 · 0/3 (232 k tokens at 12), Claude
  Code/haiku 3/3 everywhere (27 k), Codex/gpt-5.4-mini 2/3 · 3/3 · 3/3 (~100 k). The model sets the
  ceiling, the harness sets the cost.
- **Skills**: preload lifted gpt-4o-mini where it was sloppy (restock3 2/4 → 3/4, restock6 1/4 →
  3/4) and did nothing at 12; on demand was never loaded (0/12) and cost a trial. Codex 2/3 → 3/3 at
  K = 3 with either delivery; Pi + gpt-4o-mini got worse and up to 4× more expensive (914 k tokens
  at 12) — a skill amplifies whatever loop it lands in. Local ornith 9b / qwen3.8 27b were already
  at ceiling; pooled −6 pp. A playbook never substituted for a stronger model.
- **Sub-agents**: offered, no model delegated (gpt-4o-mini, gpt-5.4-mini, haiku, Claude Code's Agent
  tool: 0 uses). Required at 12 items cost −25 pp pooled with 2–2.5× tokens; required at 30 items
  gained +33 pp for both capable models (gpt-5.4-mini's batch child halved tokens; Haiku's 16
  parallel children doubled them at flat wall time).
- **Stressors**: capable models robust to flaky (every 503 retried, ~2× tokens), budget (fits) and
  distractors (never touched, trap 0/48 synthetic, 0/12 arms); the haystack is the only stressor
  that reached a capable model (haiku 3/4 at 6, gpt-5.4-mini missed items at 12). Claude Code and
  Codex under flaky/budget/distractors at 6 items: 3/3 every cell; flaky cost Claude Code 2× the
  wall time and Codex 1.3× the tokens. gpt-4o-mini fails everything including budget exhaustion.

## 2026-09-06 — long-term storage, UI rework, four real-harness arms, roadmap

### Added
- **SQLite index over the run files** ([13]): `src/store.js` (`node:sqlite`, `results/index.sqlite`)
  with `runs` / `trials` / `cells`; `saveRun` fires `onRunSaved` so every save is indexed; `node
  src/cli.js index [--full]`, `query runs|trend|cell|worst` and a read-only `--sql`; `compact
  --older-than <days> [--yes]` strips prompts and transcripts from old runs while keeping every
  scalar. Web: the header's "find a run" filter (`GET /api/runs?q=…`) and an "Across runs" line in
  every trial drawer (`GET /api/cells`). The JSON files stay the source of truth.
- **"New run" setup panel**: collapsible (48 px rail), grouped task and model selection with
  per-group all/none, a filter box, presets; results as separated panels; readability pass.
- **Four real-harness arms** (Tier 5): `thoth` (`thoth --events` over ssh, stdin closed), `claude-code`
  (`claude -p --bare --output-format stream-json --verbose --allowedTools Bash`), `pi` (`pi --mode
  json -p --no-session -nc --tools bash`), `codex` (`codex exec --json --ephemeral -C …`); shared
  `harness/util.js` (goal prompt, argv splitting, timestamped child runner, event-level `ttftMs` /
  `ttfaMs`, recovery of the webserver's replies). Arms are `structuredOnly`; `summary.delta.byArm`
  gives each arm its delta against the same model's free-form baseline; tasks expose a plain `goal`.
  Thoth caveats: its `tool_result` events carry names and byte counts, not contents, so tasks whose
  truth is read from tool results cannot be scored from that arm; its gateway (hoosh) caches identical
  prompts for 300 s and withdraws a route after three failed probes; reaching a localhost webserver
  needs its shell tool (off by policy on arch) or a reverse tunnel; one-shot runs block on open stdin.
- Provider registry: harness providers with `kind: "harness"`; `gpt-6-astra` and `gpt-5.4-mini` for
  Codex; DeepSeek entry.

### Measured
- Same model, three harnesses (gpt-5.4-mini, 4 per cell): synthetic 16/16 · 1.9 s · 1.1 k tokens;
  Pi 14/16 · 4.2 s · 2.5 k; Codex 15/16 · 4.0 s · 38 k. Both arm misses were the dependent second
  call of `chain` never being made — the first harness-attributable correctness difference.
  haiku: synthetic 16/16 vs Claude Code 16/16 at 3× the time and tokens. gpt-6-astra: raw 0/16,
  Pi and Codex 16/16 each.

## 2026-09-04 — LLM judge, streaming timings, arm deltas, webserver log

### Added
- **LLM-as-judge** ([5]): `src/judge.js`, `makeJudge(client)`; scorers receive `{ judge, mode }`;
  `--judge provider:model` / `BENCH_JUDGE` / UI select; the `explain` task (open-ended, judged,
  threshold 0.75); rows keep `judgeScore` / `judgeReason`.
- **Streaming client** ([8]): SSE parsing, tool-call deltas merged by index, usage from the trailing
  chunk; `ttftMs` (first token, reasoning included) and `ttfaMs` (first answer token).
- **Webserver `GET /api/recent?since=&until=`**: a log of the last few hundred `/api/hello` replies,
  so arms are scored against what the server actually served rather than scraped output (Pi's jq
  reshaping had scored it 8/16).
- `summary.delta.byArm`; qwen3.8:27b-mlx as the second local model (qwen3.5 parked: reasons for
  minutes through Ollama's OpenAI route).

### Measured
- Same model, different harness (4 per cell): Pi/gpt-4o-mini 15/16 at ~2.5× tokens and 2× time of
  the synthetic harness; Claude Code/haiku 16/16 at ~3.5× tokens and 3× time. Correctness equal;
  cost is where harnesses differ.
- qwen3.8:27b-mlx 12/28 → 28/28 (+57 pp, p < 0.001), tools-only 24/24, schema-only 12/28.

## 2026-09-03 — audit, statistics, calibration, task diversity, data outputs

### Fixed (the audit)
- Wrong normal-CDF coefficients and a z-test at n = 3 → correct A&S 7.1.26 and **Fisher's exact
  test** as the headline p-value, with "inconclusive — too few trials" when no outcome could reach
  p < 0.05.
- `lookup` unsatisfiable (ground fetched after the trial got fresh ids) → truth is what the tool
  returned during the trial; `items` wrapper unwrapped everywhere (`unwrapList`).
- `regex` scorer rejected its own prompt's format; duplicate string replaced; `reason` ground was
  an array called as a function, and its answer key was wrong (8, not 10).
- Web UI crashed on runs with both modes (browser now imports `/lib/runner.js`); `aggregate` crashed
  on missing modes; `schemaOnly` / `toolOnly` existed by name only (now declared by every tool
  task; undeclared pairs skipped and reported); `.env` never reached `process.env`; `PORT` clash →
  `SUT_PORT`; malformed files in `results/runs/` no longer break the listing; stale Anthropic ids.
- Schema instruction reworded to "an instance of this schema, not the schema itself": removed the
  envelope echo on every model and lifted the 9 B model's harness from 80 % to 90 %.

### Added
- Tool-use hygiene ([2]): `eval.toolUse` per task → `toolUseOk`, `toolArgsOkPct`.
- `chain` (dependent second call) and `transform` (per-name transform) tasks ([4]); the 2×2
  decomposition specs ([3]); determinism knobs `--temperature`, `--seed`, `--model-param` ([6]).
- CSV export ([7]), latency p50/p95/max ([8]), per-cell significance in the CLI ([9]), schema
  validator coverage ([11]), version pinning on every run ([12]), `cli show <id> --table`.
- Web UI rebuilt on the "Ledger" design (Newsreader + IBM Plex Mono, violet accent) with a
  light / dark / system switch.

### Measured
- Calibration at 10 per cell, six tasks: gpt-4o-mini 30/60 → 60/60 (+50 pp, p < 0.001), haiku
  32/60 → 60/60, ornith-1.5:9b 30/60 → 58/60. Tools are the whole lift (toolOnly = harness);
  schema alone buys nothing (schemaOnly = baseline). `lookup` and `chain` are true tool-essential
  floors (0 % without a tool). gpt-4o-mini answers the marbles question wrong in prose and right
  in JSON, every time.

## 2026-09-02 — repairs and more tasks
- Task additions and scorer repairs ahead of the audit; `reason` and `regex` reworked.

## 2026-08-28 / 29 — first working version
- Tasks × modes × clients matrix over one OpenAI-compatible client; CLI and web UI; saved runs;
  harness-mode parsing fixes for client resolution; cleanup pass.
