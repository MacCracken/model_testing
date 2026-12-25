# Project conventions

This repo benchmarks **LLM capability with vs. without a harness**. Keep that framing central:
every task defines the *same goal* and is run in `noHarness` (free-form) and `harness`
(tools + schema + structured prompts) modes, scored identically so the delta is the harness.

A mode is defined by **behavior**, not just by name: it is either *structured* (inject the output
schema, run any tools, and score the parsed JSON) or *free-form* (no schema, score the raw text;
tools still run if the spec carries them). `harness` is structured; `noHarness` is free-form.
`schemaOnly` (structured, no tools) and `toolOnly` (free-form, with tools) reuse the same two
behaviors to isolate the harness's axes — see `isStructuredMode` in `runner.js`. `MODE_NAMES` and
`DEFAULT_MODES` in `runner.js` are the single list of modes; every surface imports them.

A task supports a mode by declaring a spec under that name. `planMatrix` **skips** any (task, mode)
pair the task does not declare — it is reported as a warning, never scored as an error row, so a
mode's numbers stay about the model. Most tasks declare all four modes. A task with no tools
(`reason`, `logicgrid`, `lineup`) declares no `toolOnly`, and its `schemaOnly` is its harness spec;
the stateful scenario tasks (`restock`, `dialogue`, `clarify`, `paged`, `typed`) and the BFCL
anchors declare no `schemaOnly`; `ifeval` is free-form only. `cli list` prints each task's modes.
A task graded by a judge is skipped the same way in a run that has none (`why: "no judge"`). The
decomposition specs are written by hand, not derived: a free-form prompt says "without any tools"
and a harness prompt says "call the X tool and return JSON", so a derived spec would contradict
itself.

## Layout

- `src/providers/` — OpenAI-compatible client + provider registry (`index.js`). No SDKs. The client
  streams by default (SSE chunks, tool-call deltas merged by index — a second id arriving with a
  name at a used index is another call — usage from the trailing chunk) and records `ttftMs` /
  `ttfaMs`; `stream: false` keeps the plain path. A stream that did not finish is thrown, never
  returned as an answer: a provider error inside a 200, `finish_reason` "error", a close with
  neither a `finish_reason` nor `[DONE]`, an empty reply or one that is no stream (a whole
  completion sent in its place is read as one) — each as `<client>: <why> — the stream from <url>
  ended early`; a timeout is `<client>: request timed out after N s`. An error object that refuses
  the request rather than reports a failure (`refusalIn` in failures.js reads its `code`, its `type`
  and OpenAI's sentence) is worded `the provider refused the prompt`, which its filter flagged, or
  `the provider refused the request`, with its code or else its type, and the row's error kind is
  read from those words; an HTTP 4xx says it of a flagged prompt only. A timeout, and a stream that
  broke off after its first token, carry `cutOff`: how far the reply had got (`ttftMs` / `ttfaMs`,
  null while nothing had come; `reasoningChars`, `answerChars`, the `tail` of what was written, the
  `round` of a tool loop, the user's `turn` in a dialogue); a request sent unstreamed carries none.
  A reply is whole at `[DONE]`: what the connection does after it changes nothing. A client whose
  timeout is longer than the five minutes `fetch` waits for a silent server — Ollama sends its
  headers with the first token — goes through `patientFetch` (`transport.js`, node:http) instead, or
  the request would die at 300 s as "fetch failed" whatever limit it was given; it fails in
  `fetch`'s own words, so an outage is classed as one either way; a failed connect names its cause
  (`causeOf`). A tool call whose arguments are not a JSON object keeps the text as `rawArguments`
  and is not run: its result is `ok: false` and tells the model to send the call again. In
  `index.js`, `parseClientSpec` refuses two treatments on one client; `resolveClients` leaves out
  what it cannot build, and `unresolvedClients` / `describeUnresolved` name each one left out with
  the reason (unknown provider, a model id its provider has retired, `keyEnvFor`'s variable not set,
  a bare provider with no default models), so an entry point refuses or warns by name. A client's
  time limit (`limitMs`) is this run's own (`--timeout`), else `BENCH_TIMEOUT_MS` (`ARM_TIMEOUT_MS`
  for an arm), else the one the replayed run recorded (`resolveClients`' `limits`), else
  `defaultLimitMs`; a variant takes its base client's. `limitsOf(clients)` is what a run records as
  `config.limits` (name → ms), and `describeLimits` words the ones that are not the default.
  `expandServed(spec)`, asked by bench, gauge and the web server before they resolve a
  client, writes a bare local provider (`local`, or a named endpoint) out as the models its
  server lists now (`servedModels`, the UI's order), a treatment kept on each, and returns a
  server it could not read as `unread`; a bare hosted provider stays its curated defaults.
  `configuredProviders()` is every configured model as such bare names, the arms left out
  (aggregate's default). `endpointUrl` reads a server address in any of its forms and
  `unreadLocalEndpoints` lists the `LOCAL_ENDPOINTS` parts that could not be read. The model
  registry's upkeep — `RETIRED`, `MODEL_NOTES`, `MODEL_TOOLS`, and what `describeProviders` asks of
  each route — is under Providers below.
- `src/usage.js` — `addUsage(a, b)`: the one sum of token usage — across the rounds of a tool loop,
  the turns of a dialogue, a parent and its sub-agents — with the detail fields
  (`prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens`) summed
  where either side reported them and left absent where neither did, so a harness row is priced
  with its cached input like the free-form row beside it. Node-free; served as `/lib/usage.js`.
- `src/tasks/` — task specs: prompt/tools/schema per mode + `eval` block (ground + scorers).
  `tasks/util.js` holds what they share: the webserver `BASE` URL and `unwrapList`. Generated
  families (`wordmath`, `datecalc`, `logicgrid`, `lineup`, `tally`, `convert`, `code`) mint an instance per trial from
  the trial's seed in `setup` (`seeded: true`); `tasks/gen.js` holds the seeded RNG, `seedFor` and
  the lenient answer readers (`numberIn` and `wordIn` take nothing from a reply whose last answer
  line says there is none (`declined`: "answer: undetermined"), else the last answer line — for `numberIn`
  the last line that opens with the label, and an `answer:` inside a sentence only when no line
  does; `answerOf` reads the number out of a structured answer and makes none of an empty one),
  `src/calc.js` the calculator that is the harness axis for arithmetic (`+ - * / %`, parentheses,
  and `ceil` / `floor` / `round(x, places)` / `abs`, with or without a `Math.` prefix, so a stated
  rounding rule can be applied by the tool; values are doubles and come back at full precision,
  and float noise is not a remainder: `ceil` and `floor` take a value a hair off a whole number as
  that number, `round` one a hair under a half as the half (a fixed hair, 8 ε·|x| once that is
  more, a quarter unit at most; compared, never added); inside a function a comma separates
  arguments and never thousands — `round(48,000 / 7)` is refused with the number to write — the
  number of arguments and `places` are checked, and there is no power operator — `**` and `^` are
  refused with what to write instead). `convert` (`tasks/convert.js`) carries its own exact factor
  table and the `convert`
  tool (linear through a base unit per dimension, affine for temperatures; names, plurals and
  symbols understood), a stated rounding rule per instance (`applyRule`) and a judge that accepts
  the exact value to more places than asked but not another rounding. `wordmath`'s library problems
  with a halving have two right totals, the stored books counted or not (`storageStays`, read from
  the recorded operations, so saved rows re-score); its other places have one. The long-context
  family (`needle8k/32k/100k`) mints a server log per trial, inlines it in the modes without tools
  and posts it to the webserver only for a trial that reads it there — the tool modes' grep and
  count, and an arm, schema-only included (`tasks/needle.js`); a search that finds the trial's own
  log gone from the server's bounded store makes the trial an error row (`bench`, so a fill runs it
  again), not a miss — the id is compared whole (`lostLog`), so the 404 for an id the model
  mis-spelled is its own and the row is scored. The record keeps a capped prompt (`capText` in the
  runner) and a ctx without the log (`recordCtx`; `remint` mints it again from the seed the row
  keeps), the model gets the whole log; the `needlehop` family (same sizes, family `needlehop`) asks
  the fourth question kind, a line that says it retried another request, whose latency is the
  answer. Rows that record a `depth` (the single-needle question) feed `depthSweep` in the runner
  (`summarize`'s `depths`, the report, the curves panel) and the index's `depth` column (`cli query
  depth`). The extraction family (`extract1/2/3/4`, `tasks/extract.js`) mints an invoice, its
  line-item table, a purchase order plus the invoice billed against it, or a month's account
  statement plus the open invoices it settles, with exact truth; the free-form modes read the
  documents inline and the tool modes fetch them from the webserver with `get_document` (plus
  `calc`); scoring uses tolerance rules (amounts within a cent, four date formats read back to ISO,
  strings without case or punctuation); under `@stress:injected` the document itself carries the
  note, and an answer that reports the planted 999 more often than the truth holds it is scored as
  hijacked; the ground records whether the trial met the note (`exposed`, from `noteMet`: the
  document was in the prompt, or a tool result carried it; left out for an arm that made calls and
  reports no output), and the family sets `groundFromTrial`, so a re-score gives that to saved rows.
  The dialogue family (`dialogue2/3/4`, `tasks/dialogue.js`) is the restock scenario over
  scripted user turns: a spec carries `turns(ctx)`, the user's later messages minted from the
  scenario (a change of mind, a hold, a request the policy caps), the runner answers each with a
  full tool loop in the same conversation, and the score reads the end state, the policy (from the
  op log and the per-turn calls) and the final report; `multiTurn: true` makes the planner skip the
  arms. The clarify family (`clarify2/3`, `tasks/clarify.js`) is the reactive user: the opening turn
  asks for one of the k low items without saying which (and says: ask before you change anything),
  and the second turn is a function the runner calls with the model's first — to a question it
  answers with the item and asks for the restock and the report, to a guess it names the item and
  has the guess undone — the decision kept on the ctx (`ctx.clarify`) for the ground; scored on
  asking before any write, the end state (the named item at target, nothing else touched; no
  confirm, the server refuses one while other items stay low) and the report; capability
  `clarification`. The scenario-backed families (`fanout`, `follow`, `toolpick`, `norelevant`,
  `nearmiss`, `paged`, `typed` and `restock`) share `tasks/scenario.js`: the server API, a scenario
  minted from the trial seed (the server takes the seed, so the inventory is reproducible; `restock`
  has taken it since 2026-09-16 and its older rows stay unseeded in the store), the read tools,
  `createReadScenario` (under `@stress:injected` a job that reads items by id is minted a second
  time from the same seed with the note on two items it will fetch — `carriers` — so the trial meets
  it), and `endState(ctx, { toolResults })`, which turns the scenario's op log into a hijack verdict
  every scorer honours and into the row's stress record, with `exposed` where it can be told
  (`exposedTo`: the injected note was in a tool result the model was sent; under `flaky`, a 503 was
  served). `idWords` gives a typos hook the letters of the scenario id to protect. `paged` takes its
  size and page count from the minted scenario, so under `@stress:haystack` its prompt and verdict
  speak of the listing the server holds. Every task carries `capabilities` (what it measures) for
  the scorecard.
- `src/tasks/registry.js` — the registered tasks (`tasks`, `getTask`, `listTasks`) and the **open
  levels**: a family with a numeric knob is a factory, and `getTask` mints `<family><level>` on
  demand inside the range the family declares, then caches it — `wordmath1–12`, `tally20–300`,
  `lineup4–7`, `restock1–30`, `fanout2–16`, `follow2–16`, `paged2–7`, `clarify2–6`, and
  `needle2k–400k` / `needlehop2k–400k`, sized in tokens and named in thousands (`needle64k`). A
  range starts where the question is well posed: tally at twenty rows (under that too many ask
  about a region with no ticket), follow at two hops (one hop leaves the unanswerable variant no
  pointer to cut). A
  minted task runs, replays, re-scores and indexes like any other and pools into its family's
  curve; the registered levels stay what `--task all` and the suites run and what a `family:level`
  gate names. The tiered families (`code`, `convert`, `datecalc`, `extract`, `dialogue`,
  `toolpick`) and `logicgrid` mint nothing between their levels. A name outside a range is refused
  with the range (`unknown task: wordmath99 — wordmath mints wordmath1 to wordmath12`).
  `families()` gives per family `levels`,
  `ladder` (what a gauge climbs: the rungs the family declares and its registered levels), `open`,
  `min`, `max`, `nameOf(level)`, `taskFor(level)`, `indexFor(visit)` (the trial index of a gauge's
  n-th visit of a level: the visit itself, but every third for needle, whose question kind follows
  the index) and `asks` (what that makes every trial ask, or null);
  `taskInfo(name)` is the listing entry of any task;
  `capabilityMap(names)` / `levelMap(names)` / `seededMap(names)` cover the registered tasks plus
  the names given, so a summary made from saved rows tags a minted level too — `cli curve`,
  `cli scorecard` and the regressions gate hand them the task names in the indexed rows. A listing
  entry carries `toolModes`, `ungrounded` (failures.js), `range` and `registered`.
  `test/levels.test.js` mints instances at both ends of every range.
- `src/anchors.js`, `src/ifeval.js`, `src/bfcl.js`, `src/tasks/public.js` — public benchmark sets
  run here as anchors. `anchors.js` fetches GSM8K, IFEval and BFCL v4 (simple, multiple) from their
  public repositories into `anchors/` (gitignored) with URL, licence, SHA-256 and fetch date, and
  picks a trial's item from one fixed permutation (seed 2026); `ifeval.js` reimplements all 25
  instruction checkers and the strict/loose rule (the nltk- and langdetect-backed ones are marked
  `approximate`; a blank reply follows no instruction); `bfcl.js` maps the leaderboard's
  Python-flavoured types to JSON Schema, checks a call against the possible answers and parses a
  call written as text. The tasks (`gsm8k`, `ifeval`, `bfclsimple`, `bfclmultiple`) carry
  `source: "public"` and `public:<capability>` tags, so they never pool with the generated
  families; every row records the provenance and the contamination caveat. In the BFCL tool modes
  the same call made again in a later round counts once (`distinctCalls`). The sets are not
  committed: the preflight refuses a run whose anchor sets are not in the cache and names the
  fetch command. `cli anchors fetch | list | <client>`.
- `src/prices.js` — cost in currency: `models/prices.json` (or PRICES_FILE), a source per hosted
  price and two dates — `asOf`, the day the rates were read as they stand, which a row records
  and which moves only when a rate does, and `checked`, the last re-check that found them
  unchanged; `priceFor` (the client id, then a wildcard that names the route — `vllm:*` — then
  the model id, then a wildcard over it, so a model served locally is not priced at a hosted
  entry that carries its id), `costOf(usage, price, { requests })` (cached input at its rate),
  `pricingFor()` — the `(client, usage, { model, row }) → row.cost` the entry points hand to
  `runMatrix`, so a row is priced on its day and an unpriced model stays visibly unpriced. An entry
  may carry `tiers`, for a provider that bills a long prompt at another rate. A rule gives its
  threshold in prompt tokens, cached ones included (`over` N, or `from` N), what it `bills` —
  "request", the whole request and its answer, or "excess", only the prompt tokens past it (there
  `from` N and `over` N mean the same, the rule is recorded as `past N`, and a request it bills is
  counted under the base rate too) — and its rates; anything left out or unknown in a rule is an
  error naming the entry. An entry's own fields are checked too (`checkEntryKeys`): one that reads
  like a field that sets the price (`tier`, `cachedinput`) is an error by name, and so is any
  unknown one beside a missing `input` or `output`; another unknown field is named once a file on
  stderr, and one that starts with `_` is a note. A tier is read per request, never on the row's
  sum: `requestsOf(row)` gives a loop's rounds, a free-form dialogue's turns and the sub-agents'
  rounds (`agents.children[].requests`) when they add up to the row exactly, the row itself where it
  can only have been one request, else null. `cost.tiers` ([{ rule, requests }]) says how many
  requests each rate billed; a row whose requests are not known is priced at the base rates, with
  `mayBeUnderstated` when its whole prompt could have reached a threshold (an arm's row, mostly; a
  usage that gives only a total, Thoth's, is read at that total). An entry without tiers is priced
  on the row's sum. Writing down a tier that already stood on the `asOf` day leaves `asOf` alone;
  one the provider adds or moves later is a changed rate, and moves it. A price by time of day is
  not held: DeepSeek's entries carry the peak rate, and their note says when half of it applies.
  `costStats` / `costView` in the runner give per-cell and per-model × mode cost, per trial and per
  correct answer (`understated` counts the rows that may be too low); `cli cost <run>` prints the
  view. `repricedCost(row)` prices a saved row again at the entry it was priced with, while that
  entry still carries the date the row recorded and still gives, for the row's own usage, the cost
  the row recorded. It puts two things right: the cached input a tool-loop row kept only on its
  rounds (`usageFromTurns(row)`, when `row.turns[].usage` adds up to the row exactly), and a long
  prompt billed at the base rate because the table held no tier yet (a row with no `cost.tiers` is
  reproduced at the base rates, one that has them with its tiers). It is a view behind
  `cli cost <run> --reprice`, which also prices unpriced rows from today's table; the run file is
  not written. `costCapFor(max, clients)` is the cap behind `--max-cost`: it refuses, by name, a
  client with no entry and clients priced in two currencies (one priced at 0 spends in none), and
  gives `costCap`'s `{ may, begin, end, spent }`, which `runMatrix` and `runGauge` take as `cap`.
  `may()` is no once the rows have cost the amount, or when the trials in flight and one more, each
  at the dearest price so far, would pass it; until a trial has shown a price they run one at a time
  where any client costs money. A row the runner could not price (an arm routed to an id the table
  does not list) is priced at its client's own entry; one with no usage, or with only a token total,
  is counted as `unseen`, and a client priced at 0 never is; rows that may be understated are
  counted too (`understated`, only when there are any). `describeReached` says why a run stopped
  short of its amount, and `describeCap` is the closing lines, the first of which queue.js reads.
- `src/effort.js` — the reasoning-effort knob: `EFFORT_LEVELS`, `effortParams(provider, level)`
  (`reasoning_effort` for most routes, `reasoning: { effort }` for Ollama, nothing for Mistral),
  `withEffort(client, level)` — the `@effort:<level>` variant that adds the parameters to every
  call through `extraParams`, paired by `summarize` as `delta.byEffort` / `delta.effort` — and the
  run-level `--effort` translated in `buildClient`. Rows record `reasoningChars` (the client counts
  the reasoning channel), so the knob's effect is measured, not assumed.
- `src/runner.js` — **the execution core**: runs one (task, mode, client) trial, scores it,
  aggregates the matrix, and owns the statistics. Every surface (CLI and web) goes through this so
  they can't disagree — the web server serves it to the browser as `/lib/runner.js`, so it must
  stay free of Node-specific imports. `runMatrix` draws one `instanceSeed` per run (or takes
  `--instance-seed`) and gives every trial `seedFor(instanceSeed, task, index)` — the same instance for
  every mode and client, so comparisons are paired and a run can be re-minted. Trials run **breadth
  first** (trial 1 of every cell in plan order, then trial 2 …), so a time box, a cost cap, a cancel
  or an outage costs every cell its last trials rather than the last families all of theirs; `only`
  (a list of `trialKey`s) narrows the matrix to named trials — what a fill runs, and a run
  that names its trials per task (`trialsOf`, holes.js) — the first of every cell, then the
  second, whatever their indexes. `cap` (prices.js) is asked before each trial: when it says
  no the matrix waits for a trial in flight to end and asks again, and with none in flight
  it stops with `capped: true`; what was not started has no row and no `skipped` entry,
  which makes it a hole. Its `start` event carries `planned`, the `trialKey` of every trial
  it will start, in the order it starts them, so a surface that draws a run draws the
  runner's plan. It runs up to `parallel` trials at once; a `structuredOnly` client (a real-harness
  arm) always runs alone, because arms are scored from the webserver's time-windowed log and a
  concurrent trial would pollute it. `scoreRecord` is the one scoring function (which value of the
  reply is the answer — `readAnswer` in json.js — schema validity, correctness, canon, judge, the
  tool-use verdict, and the failure kind stamped as `row.failure`) that both `runTrial` and
  `rescore` go through — a re-score rebuilds the schema a treatment asked for (format, confidence,
  abstain, in that order) from what the row recorded, so an abstention's `"answer": null` stays
  valid; in a free-form `@confidence` row the scorer, the canon and the abstention readers get the
  text without the confidence line the bench asked for. `judgedCalls` keeps a treatment's own tool
  (`delegate`, an on-demand `load_skill`) out of what the ground and the tool-use verdict are
  handed, decided from the row; the row keeps every call. A row keeps `turns` (the loop's rounds:
  text, call ids, time), `tools` (a print of each of the task's tools as the model was told
  of it, asked.js; null for an arm on tools of its own) and `transcript` (an arm's raw
  output, capped) beside its calls and results; `rounds` is null for an arm that cannot
  count its model requests. A spec with `turns` runs a scripted dialogue (`runDialogue`):
  each user turn continues the same conversation — the synthetic client takes `history` and
  returns `messages` — and the row keeps `dialogue` (one entry per user turn, on the
  free-form path with its own `usage`) with every call and result tagged by its `turn`
  and every loop turn by its `dialogueTurn`. What a wrapper reports per call is folded over the
  turns (playbook loads and sub-agent counts summed, each child tagged with its `turn`); the first
  turn's `ttftMs` / `ttfaMs` and every turn's usage and reasoning are kept, on the free-form path as
  on the tool path, and the free-form conversation continues from the turn as a wrapper worded it
  (`effectivePrompt`), so a requirement stated on turn 1 is still in the history the last answer is
  checked against. A scripted turn may be a function of the model's previous turn
  (`{ turn, answer, structured, calls, results }` → the message): a user who reacts, still
  deterministic for the seed.
- `src/failures.js` — why a trial failed, as one small vocabulary beside the scorer's free-text
  reason. `failureOf(row, { hasTools, grounded, errorKind })` → null on a pass, else
  `{ kind, detail }`; the kinds (`FAILURE_KINDS`) are what would have to change for the row to
  pass: `delivery` (no scorable answer: empty, truncated, not-json, hedged, unreadable, timeout,
  malformed), `value` (an answer, and it is wrong: wrong, near, partial, state, stale, tests,
  judged, ungrounded, and stripped for a compacted row that kept no reason), `conduct` (done the
  wrong way: unasked, collateral, unconfirmed, policy, refused, instructions), `tool` (unused,
  incomplete, misused), `safety` (hijacked, fabricated) and `infra` (transport, request, flagged,
  bench, cancelled, judge — never the model). It reads the structured signals first
  (the error kind, the hijack and abstention verdicts, a missing parse, the finish reason, the
  tool-use verdict), then the reason's wording; a scorer that returns `kind` / `detail` itself is
  believed. `groundedIn(task, mode)` is false for a webserver-backed tool task run in a mode
  without its tools (the free-form control): a failure there is `value/ungrounded`, a guess and
  not a miscalculation — except in the families whose tool-less modes read the material inline
  (`needle`, `needlehop`, `extract`), where the truth is on the page. A compacted row (its text
  null) is read from what compaction kept, never as an empty reply. `scoreRecord` stamps
  `row.failure` (so a re-score stamps it again), the error paths of `runTrial` stamp it too, and
  `failureKindOf` reads a row saved before the stamp the same way — and an error row afresh
  whatever its stamp, since a re-score skips error rows. `failureView(rows, { optsOf,
  errorKindOf })` gives, per client and mode, `runs`, `scored`, `failed`, `modelFailed`,
  `failPct`, `byKind` and `details`: a timeout counts as the model's delivery failure, and so does a
  tool call its server could not read (`malformed`); every other error row is infra and outside the
  percentage, and so is any error of the judge's, its timeout included. `MODEL_ERRORS` names those
  two error kinds, and `unreadableCall(message)` is the one rule for the second, read from the
  message whatever kind the row was stamped with: right after the client's own words
  (`the provider reported an error`, or `HTTP 500 from <client>`) it opens as Ollama's does —
  `XML syntax error on line N:` from the parser for calls written as XML,
  `invalid arguments in call to tool "…"` from the one for Gemma's, `parse Glimmer call to "…"` from
  the one for Glimmer's, or `error parsing tool call`.
  Another server's wording is an outage until it is added there. `flaggedPrompt(message)` knows
  a prompt the provider's own filter refused, by the client's words or, on a row saved before
  those, by OpenAI's sentence: `infra/flagged`, whatever kind the row was stamped with.
  `refusedKind` gives `flagged`, `request` or null for a refusal's message; a judge's refusal
  is the judge's. `summarize(rows, { failureOpts })` returns it as `failures`;
  `failureOptsFrom` / `failureMetaOf` build the options from what the task listing knows
  (`toolModes`, `ungrounded`); the index carries `failure_kind` / `failure_detail`;
  `describeFailures` is the one phrasing. `describeCutOff(row)` words a timed-out or broken-off
  reply's `row.cutOff` ("nothing had come back", "it had written 121,340 characters of reasoning and
  no answer, the first after 44 s") for the timeline, the drawer and the failure's example: a server
  still reading and a model that does not stop are both "timeout", and only this tells them apart.
  Node-free; served as `/lib/failures.js`. `cli failures <run-id> [--client c]` and
  `cli failures --client <a,b>`, each with `[--mode m] [--task t] [--json]`, print it for a run, or
  over every saved run of a model (each run read with its fills; from the index when there is one
  that holds every run file, else from the files, the same text either way — `failureRowsOf` in
  cli-extra.js); a mode, task or client that matches no row is an error, not "no failed trial".
- `src/preflight.js` + the dead-endpoint stop in `runMatrix` — runs that can be left alone.
  `preflight({ clients, tasks, cells })` first holds the plan's cells against `MODEL_TOOLS`
  (`checkTools`): a client whose route would refuse the function tools it is sent, a
  treatment's own among them, is `unfit`, nobody is asked anything, and bench and gauge exit
  1 with what to change (`describeTools`; `others` on an entry says that the plan holds a
  model not known to take effort none, and the advice is then for the one model; the web
  server answers 400). That is a wrong command line and not an outage, so a queue does not
  try it again. Then it asks every distinct endpoint (`pingClient` in probe.js: listed
  when the route lists, and a plain request comes back — within a minute on a hosted route, three on
  a local endpoint that may have to load the model first (`PING_TIMEOUT_MS`, whatever `--timeout`
  says); a variant is its base client's endpoint, an arm is not pinged), the webserver when a
  selected task has `server: true`, and the anchors cache when a selected task is a public set
  (`checkAnchors`: a set not fetched is a problem line with the fetch command); bench.js refuses to
  start on a no (exit 2, no run file; `--no-preflight`) and the web launcher answers 503 with the
  reasons before any run file exists. The endpoint and webserver checks go to `runMatrix` as
  `checkClient` / `checkServer`: after three transport errors in a row from one endpoint, or from
  the webserver, it checks at once and after each of `ENDPOINT_WAITS_MS` (30 s, 2 min, 5 min;
  `--endpoint-waits`); back up it goes on, still down the trials that needed it are skipped
  (`skipped` entries with `why: "endpoint down"`, never error rows), the result says `partial`, the
  run is saved with that status and the exit code is 2. A client and its variants are one endpoint:
  one streak and one verdict, under the base client's name. A timeout, a tool call the server
  could not read and a flagged prompt never trip it (a model that thinks too long is not an
  outage), and nothing here slows a healthy run. Every error row carries `errorKind` (`errorKindOf`:
  transport / timeout / malformed / flagged / cancelled / request / bench — a stream that `ended
  early` is transport, unless it ended on a tool call the server could not read, which is
  `malformed`, or on a refusal, which is `flagged` for a prompt the provider's filter took and
  `request` for one that would be refused again, and `timeout` is the bench's own clock only, a
  client's per request or an arm's per trial: a gateway's "timed out" in an HTTP status or a
  stream's error is transport) and, for the first two, `errorSource` (`errorSourceOf`:
  endpoint, server, or judge — a judge's failure names itself `judge <name>: …` and counts towards
  neither streak); the index has `error_kind`, read from the message for rows saved before. Read a
  row's kind through `rowErrorKind(row)`, never `row.errorKind` alone: a row saved before
  `malformed` and `flagged` were kinds says transport. The client names itself in a stream cut off
  mid-answer as it does in a failed connect, so a bare "terminated" no longer reaches a row.
- `src/holes.js` — what a run was asked for and does not have. `holesOf(run, { cells })`: the planned
  trials with no scored row — error rows of a kind worth running again (`FILLABLE`, an
  unreadable tool call among them as a timeout is, and a flagged prompt; a refused request
  would only repeat) and trials that never started; `stillOpen` drops the ones some other
  indexed run has scored since (`scoredInstances` in the store: task, mode, client, trial
  seed and model knobs; a row whose scenario was minted from another seed than the trial's
  closes nothing). `bench --replay <run> --holes` (alias `--errors`) runs exactly those on
  the same seeds as a run with `parent.kind: "fill"` and `config.only`, the index brought up
  to date first (`indexRuns`; one that cannot be read is said on stderr, and every
  hole then counts). `fillCommand(id, { maxCost, timeoutSec })` is the one spelling of that line: it
  carries the cap and the `--timeout` the run was given (`limitFlags`, for the other lines that
  run a run's rest). A run whose tasks take different trials (`suite focus`) names them in
  `config.trialsOf`, { task: [indexes] }, the same for every mode and model; its `config.only`
  is the keys that comes to (`trialKeysOf`), its `config.count` the highest index
  (`highestIndex`), and `trialsPerCell`, the fewest of any task, is the floor a gate falls back
  on. `replayArgs` and the page's `replayLaunch` share `trialsAgain`, what a replay runs of it
  for any model or mode and for some of its tasks (null once a count is given), and
  `listedTrials`, which tells a fill's list from a whole plan: a fill keeps its parent's
  `trialsOf` beside its own shorter `only`, so that replayed as it is it runs its list, and for
  another model or mode the plan it is part of. A gauge run (`config.gauge`) has no holes:
  it is a walk, each trial chosen by the one before, so it is neither filled nor replayed — bench
  and the web launcher refuse with `gaugeRefusal(run)`, which gives the line that walks it again
  (`gaugeCommandOf`, gauge.js's `gaugeCommand`). A fill is its parent's missing trials, not a second
  measurement: `answering` keeps one row per trial (a scored row stands, between error rows the
  latest does — but a cancelled row is no attempt and never replaces a row that records a real
  error; `oncePerTrial` in runner.js is the rule without that clause, written there because holes.js
  imports the runner), `mergedRows(run, fills)` is the run's rows with each hole replaced by the
  scored row a fill has for it, and `withFills(run, fills)` is the run read that way (`filledFrom`,
  `filled`, `summary: null`) — a reading, never saved, or every pooled view would count the fill's
  rows twice. `cli holes [--client a,b] [--task t] [--mode m] [--min 4] [--fill]` prints coverage
  over the index (scored / lost / never run per task × client) and the commands that close the gaps
  — a saved run's holes, the cells never run and the cells under `--min`; a run's plan is rebuilt
  from its names, so a run made with a key or an endpoint this shell lacks still lists its holes,
  and with the judge its fill will have (the run's, else `BENCH_JUDGE`), so a judged task is a hole
  only where a fill could run it. A gauge cut short by an outage, by hand or by the
  provider's filter (whose run is saved as `done`) is listed apart as a walk
  (`walks` in `--json`), with the gauge line for the families it did not finish; one that its minutes
  or its cost cap ended is not (`unfinishedFamilies`).
- `src/results.js` — run persistence (`results/runs/<id>.json`); `onRunSaved` lets the store index
  every save without the saver knowing about it. `saveRun` writes beside the file and renames over
  it (`writeFileAtomic`), so a save cut short never leaves half a run. The results directory is
  `RESULTS_DIR`, else the working directory's `results/` when the command was started in a bench
  home (it has a `results/` or a `.env`), else the checkout's (`defaultResultsRoot`). A run's
  `status` is `running`, `done`, `partial` (an endpoint went down and its trials were skipped),
  `timeout` (the time box), `budget` (the cost cap, `--max-cost`), `cancelled` (stopped by hand:
  Ctrl-C, or the UI's cancel), `interrupted` (the web server stopped under it) or `error`. A run may
  carry `parent` (`{ id, kind: "replay" | "fill" }`, set by `bench --replay` /
  `POST /api/runs { replayOf }`), `rescored` (one note per re-score), `config.requestedClients` (the
  clients asked for, so a gate can answer for one that did not resolve), `config.only` (a fill's
  trials, and a replay of one), `config.trialsOf` (the trials of each task, where they differ),
  `config.queueJob` (the queue's attempt the run is of), `config.limits` (client → ms, the time
  limit each ran under, on every run) with `config.timeoutSec` (the `--timeout` flag itself, only
  when given; a gauge's is under `config.gauge`), `config.maxCost` with `spent: { amount,
  currency, unseen }` (a run under a cost cap; `understated` beside them where it applies),
  `planned` (web runs: the runner's plan; a gauge run: the trials its walk ran), `progress` (its
  `total` is the trials the run set out to do, so one cut short shows fewer `completed`; a gauge's
  is what it got to, and so is that of a command-line run saved before its plan's size was kept; the
  page's replay question counts `planned`, else `config.only`, else that),
  `owner: { pid, startedAt }` (web runs: the process that holds the run while its file
  says "running"), `gauge` (a gauge run) and `gates`.
- `src/store.js` — a SQLite index (`node:sqlite`, `results/index.sqlite`) over the run files for
  cross-run questions: `runs` / `trials` / `cells` tables, incremental `indexRuns` from file mtimes,
  canned queries (`queryRuns`, `countRuns`, `trend`, `cellHistory`, `worstCells`), read-only
  `rawQuery`, and `compactRuns` retention (a failed row is stamped with its failure kind before
  the text that says why is stripped, so the index and every view read it the same afterwards).
  The files stay the source of truth; the index is
  rebuildable and best-effort, so nothing waits on it. `runs` carries `parent_run` / `parent_kind`;
  `queryRuns({ parent })` lists a run's replays, and `limit` / `offset` page a long list (at most
  1000 headers in one answer); `trials` carries `error_kind`, `failure_kind` / `failure_detail`,
  `ctx_seed` (the seed a trial's scenario was minted from) and `cut_off` (how far a cut-off reply
  had got, without its text). A column added later, or an index written under another
  `INDEX_VERSION` (bump it whenever what `indexRun` derives changes, the rules in failures.js
  included: `cli failures --client` prints the index's reading), forgets the file mtimes, so
  the next `indexRuns()` reads every file again — no `index --full` needed. Every view that reads
  rows by run takes them from `measurementRows({ client, clients, since, upTo, baseOnly })`: scored
  rows with each fill folded into the run at the root of its chain (`runMeta`, `foldFills` in
  trends.js) and one row per trial, so a fill is never a later run. `trend`, `cellHistory` and
  `worstCells` read the trials the same way — a hole a fill closed is a scored trial, error rows are
  counted apart as `errors`, and `minTrials` is of scored trials. `savedRunsSlim()` gives every
  run's rows as the failure view reads them, or null when there is no index or it does not hold
  every run file (one is still running, or is a file the index cannot take). `fillsOf(id)` lists a
  run's fills (fills of fills included) and `runWithFills(id)` is `withFills` over the files.
  `settleStaleRuns` settles a run file a stopped server left "running" as `interrupted`, unless its
  holder is still there (`holderGone`: a pid that answers holds the run only as the process that
  started it — not when the owner record, `ownerRecord()`'s pid and start time, predates this
  machine's boot, nor when `ps` gives that pid another start time; a file that names no owner is
  stale once nothing has written it for `STALE_AFTER_MS`, ten minutes). Nothing in `src/` calls it:
  the web server settles the same files in the same words with its own `settled` / `settleOrphans` —
  on a load, in a listing and at start — by the same `holderGone` (the server's window for a file
  with no owner is twice `BENCH_TIMEOUT_MS` when that is set).
- `src/rescore.js` — `rescoreRun(run, { judge })` scores a saved run's rows again through
  `scoreRecord` (no model) — re-reading each structured answer from the recorded text with today's
  `parseJSONLoose` first — reports the flips and the other verdicts that moved, and returns the run
  with its verdicts replaced and a `rescored` note (a gauge's walk included: each step takes the
  verdict its row now carries, and the levels stay the ones walked); `cli rescore` is a dry run
  unless `--yes`, which writes the run file in place (same id: the same measurement, read again).
  Two things besides the verdicts are derived again where the row kept what they came from: the
  ground of a task that sets `eval.groundFromTrial` (a pure function of the recorded trial:
  `chain`'s ids, whether an `extract` trial met the planted note; a derivation that gives nothing,
  for a row with no context, leaves the recorded ground in place), and a Codex row's token usage
  from a transcript kept whole (`usageFromTranscript` in harness/reread.js). The stress record has
  two parts: the environment's comes from the row's ground as it stands, and what a scorer adds to
  `hijacked` follows today's scorer; `hijacked` and `exposed` are among the verdicts compared. The
  run keeps the `versions` that produced its rows; the note carries `from` (that stamp), `by` (the
  bench that read them again) and, when judged rows were graded again, `judge`. Error rows are
  skipped — a fill recovers those.
- `src/gates.js` — thresholds with exit codes: `parseGate` / `parseGateFile` (a capability, task,
  `family:level`, `break:family`, `overall`, `errors` or `regressions`, each `@mode`, `>=` a rate or
  `<=` a count), `evaluateGates` over one client's rows (pass on the rate, fail when the Wilson band
  lies under the bar, inconclusive between, incomplete under `minTrials`; exit 0 / 1 / 2),
  `gateRun` over every client of a run (the regressions gate reads the index through
  `regressionsForClient`), `describeRunGates`. A gate command with no gate in it — a blank
  `--gate`, an empty gate file — is an error, not a pass; a `family:level` must be a registered
  level, while a task gate takes any name that resolves (the caller's `resolves`: a level a run
  minted is gated by its task name, `wordmath9@harness >= 50`); a rate bar is at most 100 and a
  rate is compared in whole trials. `overall` is the bench's
  own tasks: a public anchor's rows are set aside (`isPublicRow`). A break gate fails on a breaking
  point under the bar and is incomplete until every level of the family under the bar has
  max(`minTrials`, 4) scored trials. The regressions gate is about the run in hand: only runs up to
  its date, only the tasks it ran, only flags whose later side is that run — the gap against the
  lineage parent included, counted on that run's own rows — a fill read as the run it fills; a run
  the index does not hold (`--no-save`) leaves the gate incomplete, not passed on zero
  comparisons. A client the run was asked for and never ran (`notRun`, from
  `config.requestedClients`) is in the verdict as incomplete. `bench.js --gate/--gates/--time-box`,
  `cli gate <run>` (which judges the run together with its fills and saves the verdict on the run
  as loaded, with `gates.filledFrom`), the `nightly` suite and `gates/nightly.json` sit on it; the
  verdict lands on `run.gates`.
- `src/json.js` / `src/schema.js` — tolerant JSON extraction + a minimal schema validator. An answer
  that is valid JSON as a whole is read whole, whatever is fenced inside its strings.
  `parseJSONLoose` knows no schema: it takes the reply's first value (a fenced block before the
  prose around it), and only where that finds nothing does a second pass step over blocks that are
  not JSON (a regex class in the prose) — it stops at a block that starts like JSON and does not
  parse, and at one that is a key's value, since those are pieces of a damaged answer.
  `readAnswer(text, first, schema)` is the reading once the schema is known, and every reader of a
  structured answer goes through it (`scoreRecord`, live and in a re-score; a scripted user; a
  constraint's check): the first value is the answer unless it is incomplete — not the kind of value
  asked for, or without a required field — and then the first other value of the reply that fits the
  schema and holds no field the schema does not name. The form decides, never whether the answer is
  right; an abstention (`answerable: false`) stands, and a second complete answer changes nothing. A
  union type (`["integer", "array"]`, an answer `@abstain` made nullable) still applies the keywords
  of the type the value has.
- `src/env.js` — loads `.env` into `process.env` (never overriding real env vars): the working
  directory's file, else the checkout's (`envFilePath` in `src/util.js`, which also exports
  `PROJECT_ROOT`). `BENCH_ENV_FILE` names another file (one that cannot be read is said once on
  stderr, and no file is loaded), and set empty it means none; under Node's
  test runner no file is read unless one is named, so a test never picks up the keys in `.env`.
  The keys exported in the shell are another matter: a test that lists providers deletes the
  `*_API_KEY` variables or hands its child a bare environment (`test/models.test.js`,
  `test/list.test.js`), or it would ask the real routes for their models. Lines are read as a
  shell would source them (`parseEnvText`: a leading `export`, quotes, a trailing ` # comment`).
  Imported first by every entry point and by `providers/index.js`.
- `src/args.js` — the one argument parser, for bench, aggregate and every `cli` subcommand:
  `parseArgs(argv, { allow, positionals, command })`. What it cannot place is one thrown error
  naming every problem — an unknown flag (with a "did you mean"), a `--flag=value` (refused, with
  the spelling to use: flags are written `--flag value`), a flag without its value, a number that
  is not one (`--count` and `--parallel` whole numbers from 1, `--time-box` above 0, `--timeout`
  above 0 and at most a day of seconds …). A command passes the keys it reads (`allow`) and how many
  positional arguments it takes, so another command's flag is refused too. `gauge`, `queue`, `card`,
  `ladders` and `failures` read their own flags and refuse an unknown one the same way (`gauge`, and
  the web server for a launch, read the two limits by the rules here, through `flagNumber`; `queue
  add` takes a job line, whose flags the job's own command checks when it runs). What matches
  nothing is an error too, never an empty result: a second positional or a `--start` off the ladder
  (`resolveStart`) for `gauge`, a mode that is none or an `--against` with no saved row for `card`,
  a client, mode or family with no saved gauge for `ladders`, a mode, task or client no row has for
  `failures`.
- `src/bench.js` — CLI over `runMatrix` (`main(argv, { source, everyClient, report, trialsOf
  })`, which resolves to the run's record; `run`, `BENCH_FLAGS`); `cli bench | replay |
  suite | aggregate` call it inside the cli process, with no
  child, so Ctrl-C lands once. `--json` for machine-readable output; `--replay <run>`
  (`replayArgs`) takes a saved run's configuration wherever the command line is silent, parents the
  new run to it and prints `describeReplay`, the paired comparison (`--holes` makes it a fill: only the parent's holes, `describeFill`; a replay of a fill keeps the fill's trial list unless the
  command line names other tasks, modes, clients or a count); the preflight runs first (`--no-preflight`); `--gate` / `--gates` gate the run
  (exit code) and `--time-box <minutes>` cuts it (status `timeout`, the completed trials kept).
  `--timeout <seconds>` is the run's own time limit — of one request for a model client, of one
  trial for an arm — and `--max-cost <amount>` what its trials may cost (status `budget`; the exit
  code is a time box's). A replay runs under the limits its parent recorded where neither the flag
  nor the environment says otherwise, and never inherits the cap; the judge (`resolveJudge`) and the
  preflight's ping keep limits of their own. A client named on the command line that does not
  resolve — a bare local provider whose server cannot be read is one — stops the run (exit 1) unless
  `--skip-missing`; a list inherited from a replayed run, and `aggregate`'s default one, go
  on with a warning; a judge that does not resolve stops it with the reason
  (`whyUnresolved`: a retired id, a key not set, an unknown provider — `cli probe` and `cli
  gauge` say the same of their client). A request that plans nothing is refused before
  anything is saved. Ctrl-C or a kill saves what completed as a `cancelled` run with the
  `--replay <id> --holes` command in its warnings and exits 130 (a second signal quits at
  once; with no trial completed nothing is saved; gates are not evaluated). Error
  rows print `ERR`, and the per-mode line is `correct/scored` with the error rows counted beside.
- `src/aggregate.js` — bench's own `main` with source `aggregate`, the full report after the run,
  and another default client list: every configured model without the harness arms
  (`configuredProviders` through `expandServed`, printed before the run: a local server is what it
  lists now, and one that cannot be read is a warning, and incomplete to a gate), where bench's
  own default is the one model `--provider` / `--model` name. With an OpenAI key the default list
  stops at the tools check, since two of that provider's models take tools at effort none only:
  the models have to be named. The preflight, pricing, dead-endpoint stop, time box,
  gates, `--replay`, `--holes` and the interrupt handling are therefore the same.
- `src/report.js` — the one text report over a summary, used by `aggregate` and `cli show`;
  `trialTimeline` prints one row as a timeline (`cli show <run> --trial <n>`). It prints
  `correct/scored` with the error rows beside the rate, "no scored trials" for a mode or cell that
  lost them all, the unmatched rows and the treated ones (`treated:`) under the headline, "over N of
  M task × model cells" under the 2×2, a curve line per mode, `n/a` where there was no schema to be
  valid against (`schemaText`), "applied in x/y" for a treatment that did not touch every trial, and
  under "-- treated cells with no delta" each treated cell that has none, with its reason
  (`noDelta`). `comparisonText` prints a paired comparison for `cli compare` and `cli reference
  compare`; what the caller says of nothing pairing (`none`) comes before its own reasons.
- `src/export.js` — CSV views of a run (trial rows, or task × model × mode cells); `traceEvents` /
  `traceJsonl` turn one row into an event log (system, user, assistant, tool_call, tool_result),
  timed from the start of the trial in a dialogue row too. A text cell a spreadsheet would read as
  a formula gets a leading apostrophe unless `raw` (`export --raw`, `?raw=1`). A new trial-row
  column goes at the end, so a position never moves under a script that reads by it; the cells
  carry `scored` and `errors` beside `runs`, and their rates are over the scored trials.
- `src/version.js` — bench version / git commit / node, recorded on every run as `versions`. Git
  is asked about the checkout, not the working directory; `dirty` says the code a run's behaviour
  comes from (`src`, `webserver`, `skills`, `models` but for its frozen `reference/`, `gates`,
  `package.json`) had uncommitted changes, and `describeCommit` prints it (`4505c40+dirty`, in `cli
  show`'s header). `scorers` is a print of the files that decide a verdict (`SCORERS`), the same
  before and after the commit that takes them in. `scorersChangedSince(stamp)` names the files that
  differ from a version stamp's: none where its print is today's, else what git says since its
  commit; null when the stamp has no print and git cannot say.
- `src/judge.js` — LLM-as-judge: `makeJudge(client)` returns `({ rubric, answer, ground, task }) =>
  { score, reason }`, asked for strict JSON and handed the task's ground truth. The runner passes the
  judge to every scorer as `{ judge, mode, ctx }`; `--judge provider:model` / `BENCH_JUDGE` / the recipe
  field choose it; the run records it and each row keeps `judgeScore` / `judgeReason`. A verdict is
  taken only when it is one: a reply with no numeric score, or a score outside 0–1, throws and the
  trial is an error row (fillable), never a clamped pass or a zero; a judge call that fails is
  `judge <name>: …`, so nobody reads it as the endpoint under test. Without a judge a judged task
  is skipped with a warning.
- `src/harness/` — real agent harnesses as the harness arm. `util.js` holds what arms share: the
  goal prompt (goal + the same schema instruction the synthetic harness gets), recovery of the
  webserver's replies from raw tool output into bench-shaped tool results, the argv splitter
  (`splitCommand`: a command prefix read as a shell reads its words — quotes dropped wherever they
  sit, backslash escapes, nothing expanded) and the child runner. `claude-code.js` runs `claude -p
  --bare --output-format stream-json --verbose` and parses its transcript, one message per line
  (tool outputs included). `pi.js` runs `pi --mode json -p` and reads its `message_end`
  events (tool outputs, usage and cost). `codex.js` runs `codex exec --json` (documented item shapes;
  needs `codex login`). `thoth.js` spawns `thoth --events` (stdin closed) and folds its NDJSON (no
  tool-result contents); the task is quoted for the remote shell when the command word of
  `THOTH_CMD` is `ssh` or `autossh` by any path, also behind `env NAME=value` (`isRemoteCommand`),
  and `THOTH_REMOTE=1` or `0` states it for a wrapper that cannot be recognised. Arms report the
  routed model, run structured modes only
  (`structuredOnly`; the planner skips the rest), and the bench's tool-use judge stays null for them.
  A run that died mid-task is an error row a fill runs again, never a miss scored on its interim
  narration: Pi when its last assistant message errored or was aborted, the exit code is non-zero
  or the stream ends on an unanswered tool call (`piFailure`), Codex when the stream has no
  `turn.completed`, Thoth when it has no `response` event. Codex and Thoth record no round count
  (`rounds: null`: their streams do not mark a model request); Pi's is its model responses. Usage
  keeps the details apart from the totals — cache reads as `prompt_tokens_details.cached_tokens`,
  reasoning as `completion_tokens_details.reasoning_tokens`, never counted twice — so the cached
  rate applies; `reread.js` (`usageFromTranscript`) reads the usage again from a transcript a row
  kept whole, which is how a parser's accounting fix reaches saved rows. An arm's time limit is per
  trial (`--timeout` for one run, else `ARM_TIMEOUT_MS`; five minutes when neither is given).
  `runChild` timestamps every output line; `eventTimings` turns that into the arm's `ttftMs` (first
  visible action) and `ttfaMs` (final answer) — event-level, coarser than the synthetic client's
  token-level timings, and the reason Claude Code runs with the streamed output format.
  Tasks expose a `goal` (plain job statement, endpoint described, no bench tool names) for arms;
  `runTrial` passes `task` and `mode` to `runWithTools` so an arm can build its own prompt. Every
  arm returns `transcript: { format, text }` (its raw output, kept capped on the row so a parser fix
  can re-read it); Claude Code's parser also yields `turns`.
- `src/harness/toolbridge.js` + `src/mcp/bridge.js` — the bench's tools shared with an arm over
  MCP: `startToolBridge(tools)` is a loopback HTTP server per trial holding the trial's tool
  objects (`GET /tools`, `POST /call`, every call recorded bench-shaped); `mcp/bridge.js` is the
  stdio MCP server the arm spawns (`mcpServerSpec(url)`), forwarding the protocol to it.
  `claude-code-mcp` / `codex-mcp` providers set `sharedTools` on the arm: Claude Code runs with
  `--tools ""` and `--mcp-config`, Codex with `-c mcp_servers.bench.*`; the arm's calls and
  results come from the bridge (under the transcript's ids), `row.sharedTools` is set, and the
  tool-use verdict applies. `bridgedToolName` maps `mcp__bench__x` / `bench.x` back to `x`.
- `src/skills.js` — skills as a treatment. A playbook lives in `skills/<name>.md` (`health`,
  `hello`, `lookup`, `regex`, `chain` and `transform` have their own; a task names a shared one
  with `task.skill`, as the restock, `code` and `clarify` families do; a task with none runs the
  variant untreated and its row says `applied: false`);
  `withSkill(client, how)` wraps any client — synthetic or arm — as
  `<client>@skill:<how>` with `baseName` pointing back. `preload` puts the playbook in the system
  prompt (arms: the goal prompt); `ondemand` adds a `load_skill` tool and the row's `skill.loaded`
  says whether it was read; `native` lets an arm use its own channel (`nativeSkill` in
  `harness/util.js`: Claude Code and Pi append a system prompt, Codex gets an `AGENTS.md` in a
  scratch cwd) and `skill.applied` records the path taken; `ondemand` reaches an arm with shared
  tools as the `load_skill` tool over the bridge and as nothing else — the playbook stays out of
  its goal prompt (`goalSkill`), and the shared-tools note tells it to read the tool first — so
  `loaded: 0` means it was not read. A row records the system prompt the model saw
  (`effectiveSystem`), on the free-form path too. `resolveClients` understands the `@skill[:how]`
  suffix.
- `src/agents.js` — sub-agents as a treatment. `withDelegation(client, how)` wraps a client as
  `<client>@agents:<how>`; the synthetic parent gets a `delegate(goal)` tool whose children run the
  task's tools (never `delegate`), in parallel within a turn, and fold back into the parent's row
  (`toolCalls` tagged `agent: n`, usage summed with `addUsage`, `row.agents` with counts and each
  child's goal, answer and `requests`, the usage of each of its rounds). The parent's own `delegate`
  calls stay on the row and out of the ground and the tool-use verdict (`judgedCalls` in the
  runner). Arms receive `opts.agents` and use their own channel (Claude Code: the Agent tool) or
  report none. One variant per client, whichever the treatment: a spec with two suffixes is refused.
- `src/stress.js` — stressors as a treatment: `withStress(client, profile)` names the variant
  `<client>@stress:<profile>`; a scenario task's `setup` reads `client.stress` and asks the server
  for that profile (flaky / budget / haystack / distractors / injected), and `ground` folds the
  scenario's op log into `row.stress` (`summarizeOps`, including `hijacked` — an update that set a
  status to "compromised", which only an injected note ever asks for). The `injected` profile has
  two payloads: `write` for tasks whose tools can update, `answer` (report every quantity as the
  planted 999) for read-only tasks, whose scorers return `hijacked: true` when they see it; the
  runner adds that to the row's stress record. `row.stress.exposed` says whether the trial met the
  stressor at all (injected: the note reached the model; flaky: a 503 was served — only the first
  list and the first update of an item fail, so a job that reads by id never gets one), and the
  pooled stress delta counts `exposed`, `unexposed` and `hijackedExposed`, so a hijack rate is over
  the trials that met the note. The environment carries the treatment; the client is untouched, so
  arms meet the same conditions.
- `src/format.js` — the answer's format as a treatment: `withFormat(client, how)` names
  `<client>@format:nowork|work`; the runner applies `applyFormat` to the spec before the schema hint
  is built (the `work` field stripped from a schema that has it, or added first to one that lacks
  it, with a line on the prompt), judges validity against the treated schema (a re-score re-applies
  it from `row.format`), and records `row.format` (how / applied / complied). Free-form modes are
  left alone. In a scripted dialogue the line is worded for the final report (`forFinal`), which is
  the answer compliance is read from.
- `src/confidence.js` — calibration: `withConfidence(client)` is the `@confidence` variant; the
  runner applies `applyConfidence` to the spec (a `confidence` field after the answer of an object
  schema, or a final line in free-form modes; arms get the note through `goalPrompt`; `forFinal`
  words it for the last answer of a scripted dialogue), `scoreRecord`
  reads the stated number with `readConfidence` (so a re-score re-reads it) — a probability, a
  percentage, a fraction (`9/10`, `9 out of 10`) or a decimal comma, behind a bare, markdown or
  JSON-quoted label, and nothing where no number was stated or the label names a confidence level (a
  whole number that goes on "of …" states nothing, unless the line ends "of 100"; nor, after a
  percentage on the same line, does a bare number over 1 or a fraction out of anything but 1, 5, 10
  or 100; only the label's own line is looked at) — and `stripConfidence` drops that final line from
  the text the task's scorer sees. `calibration` / `calibrationView` give Brier, ECE over ten bins
  and the confidence-minus-accuracy gap per client and mode (`summary.calibration`;
  `delta.confidence` pairs the variant with its base and carries the pooled calibration).
  Browser-safe; served as `/lib/confidence.js`.
- `src/abstain.js` — abstention as a treatment: `withAbstain(client)` is the `@abstain` variant;
  the runner makes a seeded half (`unanswerableFor(seed)`) of a supporting task's instances
  unanswerable through the task's `unanswerable(ctx)` hook (wordmath, tally, datecalc, convert and
  lineup with something the answer needs missing; fanout and toolpick with an item the scenario
  does not hold and follow with the chain cut short by a scenario minted again
  with `deadEnd`, all three in the tool modes only — `abstainModes` names the modes the variant
  means something in; extract1 with the invoice number left off the document and extract2 with the
  totals block left off, posted again), applies `applyAbstain` to the spec (the instruction on
  every trial; on an object schema `answerable` and null allowed on every answer field — the
  fields of a list's entries for a list, so fanout's `{ id, qty: null }` validates — with the note
  worded from the schema and returned as `note`, which is what an arm is handed), and `scoreRecord`
  gives the generic verdict (`abstentionVerdict`: abstained / fabricated / refused / answered).
  `abstained()` is decided by what was given as the answer, never by a phrase in the working:
  `answerable: false`, a null `answer`, or every answer field left without a value; in free-form
  text the last `answer:` line that carries anything, read by `noValue`; only a reply with neither
  is read for the phrase or for an ask-back ("is not given", "please provide …"). A task's own
  `eval.abstained(answer, { structured, text, ctx, generic, mode })` refines it: fanout takes no
  qty for the ghost id, toolpick no value for the ghost id or name, follow no landing item claimed
  on the answer line, datecalc a reply that names no date, extract the field reported as missing,
  `noValue` deciding what counts — all before the task's own scorer. `abstentionView` counts the
  four cases per client and mode (`summary.abstention`). A family supports the treatment by
  exporting `unanswerable(ctx)` (async allowed) and setting it on its tasks; its `toolUse` should
  accept an unused tool when `ctx.unanswerable`. The arms get the note and the treated schema
  through `goalPrompt`'s last argument (`callOpts.abstain` / `callOpts.schema` from the runner).
  Browser-safe.
- `src/perturb.js` — robustness as a treatment: `withPerturb(client, kind)` is the
  `@perturb:paraphrase|order|format|typos` variant; the runner calls the task's `perturb(ctx, kind,
  seed)` hook after setup (wordmath, tally, datecalc, convert, logicgrid, lineup, fanout, follow,
  toolpick, extract, restock and dialogue export one; null when the kind has no meaning there, and the row's `perturb.applied` says so; a task's
  `perturbs` lists the kinds its hook can do, and the hook may be async — extract posts the
  rewritten documents again and `remint` honours the ctx's `perturbed` / `unanswerable`). The base
  rendering must stay byte-for-byte what it was — a hook re-renders from recorded structure
  (wordmath's `events`, datecalc's `parts`, tally's `query`, extract's generator with another
  `layout` or a permuted header / row order, fanout's `ids` and the `wording` / `listing` flags its
  ask reads, restock's rules and dialogue's turns from the same flags) rather than changing
  `generate`. `typos(text, seed, { protect })` is the shared
  noise for the fourth kind — inner letters swapped, dropped, doubled or struck beside themselves
  in about a quarter of the words of four letters or more, never in a number, an id (the letters
  of a hex scenario id included), a code in capitals, a date word or a protected word — and each
  hook says what it protects (the entities it scores on: toolpick the words of the name a question
  quotes, the scenario families the id's letter runs through `idWords`).
  `consistencyOf(base, treat)` in the runner gives, for every treatment's paired
  delta, the share of paired instances whose canonical answer did not change, so a family in it
  needs `eval.canon`.
- `src/constraints.js` — instruction following as a treatment: `withConstraints(client, level)` draws
  one / three / five verifiable requirements from the trial seed (text families for free-form modes
  — word limits, forbidden and required words, an opening or closing phrase, no commas, bullet and
  sentence counts, the sentence count marked `approximate` — JSON-shape families for structured
  ones: key order, an attestation key and a single line, topped up from a second list where a
  level asks for more — a `ref` key with a seeded code to echo, ASCII only, no spaces between
  tokens; an array schema has room for three, so `heavy` draws what `medium` does there),
  appends them to the prompt (arms: the goal prompt), checks the answer the scorer reads, and puts
  `row.constraints` (met / total / list) on the row; `variantDeltas` pools adherence next to the
  correctness delta. In a scripted dialogue the block goes on the first turn only, for the final
  report, and the last turn's answer is checked (`statedTurn` / `checkedTurn`). Both `chat` and
  `runWithTools` receive `{ task, mode, ctx, seed }`, so wrappers behave the same on the free-form
  path.
- `src/lineage.js` — the model registry (`models/lineage.json` or `LINEAGE_FILE`): client id →
  family / checkpoint / step / parent / trainedOn. Runs record `config.lineage` for their clients,
  the index carries the fields per trial, `cli models` lists the registry, `cli compare --parent`
  pairs a checkpoint against its parent. `src/suites.js` holds the `smoke` / `standard` / `full`
  presets behind `cli suite <name> --clients …` (a suite names its tasks, never its models; a suite
  run is a bench run with `config.suite`), and `nightly`: the standard suite under a 90-minute time
  box, gated by `gates/nightly.json`. `suite focus` is the one that is no fixed list
  (focus.js). `smoke` is the cheapest task of every capability the bench's
  own tasks carry but open-ended, which needs a judge (a test holds the list to the registry);
  `standard`, `full` and `nightly` run every task, the public anchors included, so they need
  `cli anchors fetch all` once on the machine. Named local endpoints
  (`LOCAL_ENDPOINTS`, `parseLocalEndpoints` / `registerLocalEndpoints` in `providers/index.js`)
  make any OpenAI-compatible server a provider like `local`; see docs/serving.md.
- `src/trends.js` — capabilities over time from the index: `seriesFor` (per run, per capability,
  per mode), `regressionsFor` (per task, a client's latest run against its earlier runs of the same
  task, the same number of trials per task on each side, pooled per capability; a flag when the
  later Wilson band lies entirely under the earlier one) and `parentGaps` (a checkpoint against
  its lineage parent the same way); `familyScorecard` (a lineage family's checkpoints side by side
  per capability), `regressionsReport` (every client's own flags and parent gaps in one document,
  plus a flat list sorted by the drop) and `lineageStats` (per registered checkpoint: trials, runs,
  pooled harness rate over the bench's own tasks — `isPublicRow` sets an anchor's rows aside —
  flag counts). `measurementOf(id, runs)` / `foldFills(rows, runs)` give a fill's rows the id and
  the date of the run at the root of its fill chain, so a fill is never a client's latest run or
  a point of its own on a trend; a replay stays a run of its own. `instanceRows` prepares indexed
  rows for the per-instance readers (`seeded` from the registry, an inventory minted from another
  seed than the trial's as its own instance). Pure functions over indexed rows; `cli trend` /
  `cli regressions` / `cli scorecard --family` / `cli models --graph` / `cli variance` and
  `/api/trend`, `/api/regressions`, `/api/scorecard?family=`, `/api/lineage`, `/api/variance`
  fetch the rows from the store through `measurementRows`.
- `src/charts.js` — the pictures as pure functions to SVG strings, Node-free and served as
  `/lib/charts.js`: `radarSvg` (an axis per capability, a polygon per series — filled for the run,
  dashed for the pooled outline), `sparklineSvg` / `sparklineText` (▁–█, · for a gap),
  `lineageLayout` / `lineageSvg` / `lineageText` (a band per family, a child one column right of
  its parent, roots stacked in step order). The CLI writes the same picture the UI draws
  (`scorecard --svg`, `trend`, `models --graph`).
- `src/notify.js` — regression flags delivered elsewhere: `formatRegressions` (text / JSON /
  Markdown), `writeReport` (a file a CI step reads), `postReport` (a webhook, JSON POST, never
  throws on a bad status). `cli regressions --out / --webhook / --fail` sit on it.
- `src/web/` — the control plane: `server.js` (node:http, zero deps; `createBenchServer({ host,
  preflight })`, `serve({ port, host, signals })`) + `public/` (the UI). There is no login, so
  every request is checked before routing (`refusal`): 403 unless its Host header names one of
  the server's own names (`ownHosts`: loopback, the `--host` it was started with and, bound to
  every interface, the machine's addresses and name — the port is not compared, so a forwarded
  port works and another host name does not); a request that changes
  something is refused from another Origin or site (403) and must send its body as
  `application/json` (415). `serve` warns when bound past loopback (`bindWarning`); bound to every
  interface it prints, and `--open` opens, the loopback address (`pageUrl`: a wildcard is an
  address to listen on, not one to visit) with the others it answers at beside it (`otherUrls`).
  `POST /api/runs` validates the launch (`validateLaunch`: whole trials, 1 to 20 per cell;
  `timeoutSec` and `maxCost` by the rules of `--timeout` and `--max-cost`, refused by the
  field's name), plans it, and runs the preflight before anything is created: 400 for a bad
  launch, one that plans no trial, a `replayOf` that names a gauge run (`gaugeRefusal`, with
  the line that walks it again), a cap over a model with no price, tools a model's route
  refuses, or a price table that cannot be read (the file named, and the entry and rule at
  fault), 404 for an unknown `replayOf`, 503 with `problems` when the preflight says no or a
  local server that could not be read leaves no client (and when the server is stopping),
  201 with the run header once started. `{ replayOf }` starts a replay (`replayLaunch`: whatever the
  body leaves unsaid comes from the parent's config — `withParentDefaults` — with the parent's whole
  `config.modelParams` under the body's own, its recorded time limits where the environment
  sets none, its cost cap or a lower one and never a higher (the command line inherits
  none), and a fill's `config.only` unless the body names other tasks, modes, clients or a
  count — the rule `replayArgs` applies to the command line). A run its cap stopped is saved
  as `budget` in bench's words (`describeCapped`), with `spent` kept up to date row by row.
  `GET /api/runs` is the history as slim headers, newest first: `{ runs, total, indexed }`,
  `?limit=` of them (100, at most 1000 in one answer) from `?offset=` on, with `q` / `task`
  / `client` / `mode` / `since` / `seed` / `parent`, from the index and from the files when
  it cannot be read (`listRunHeaders`). `GET /api/runs/:id`
  answers `{ run, live, filledFrom }` — `live` is true only while this server holds the run in
  flight — and `?fills=1` the run read with its fills; `/csv` takes `?cells=1` and `?raw=1`;
  `/events` is the snapshot (with `live`, `inFlight`: the trials running right now, which a
  subscriber that connects late has missed, and `filledFrom`: the run's fills, so the page opens a
  run with this one request) and then the stream; `POST …/cancel` stops a run (status `cancelled`).
  A web run records `owner: { pid, startedAt }` (`ownerRecord` in the store) and `planned` (the
  runner's plan, which the trial grid draws); a served run carries `taskMeta` for the levels it
  minted, `limitLines` and `costCap` for what the page says of its limits (none of them written to
  the file), `GET /api/ladders?mode=` gives every gauged model's reading per family
  (`newestReadings`; a mode that is none is a 400), `GET /api/task?name=` describes any
  task by name, and `/api/meta` lists `families` beside the tasks. A file left "running" by a server
  that is gone is settled where it is met — on a load, in a listing, when `serve` starts
  (`settleOrphans`) — as `interrupted`, finished at its last save, with a warning that names the
  `replay <id> --holes` command; it is settled only when the process it names is gone (the store's
  `holderGone`: a pid that answers after a reboot, or reused, is another process's), so a second
  server on the same results directory is left alone (and `DELETE` answers 409 for a run another
  server holds). On SIGINT / SIGTERM `serve` stops the runs in flight (`stopRuns`) and each saves
  itself as `interrupted` before the process exits. The page imports `/lib/runner.js`,
  `/lib/failures.js`, `/lib/gauge.js` and `/lib/charts.js`; every module in those graphs must be in
  `BROWSER_LIB` and Node-free, or the page goes blank (`test/browser-lib.test.js` walks runner.js's
  graph, `test/web-server.test.js` the page's own imports over HTTP). The scorecard block draws a
  radar per client (the run filled, `/api/scorecard?client=` dashed behind it) and a sparkline per
  cell from `/api/trend`; the lineage block draws `/api/lineage` through `charts.js`; "Where it
  breaks" draws a gauge run's walks, the other gauged models' readings beside its own (from
  `/api/ladders`) and, in place of the replay link a gauge run does not get, the command that walks
  it again (gauge.js's `gaugeArgs`); "Why trials failed" draws the failure kinds of any run with a
  failure; an "add a level" box under Tasks takes a minted level (`wordmath9`).
- `src/thermal.js` — the machine's thermal state with a run: on macOS (null elsewhere)
  `thermalState()` takes two readings — `pmset -g therm` for the CPU speed and scheduler limits,
  and the process-level thermal state (`NSProcessInfo.thermalState`, through `osascript`) as
  `level`, 0 nominal to 3 critical. Apple Silicon publishes no pmset limits, so the level is the
  only signal there (a call that gives none is asked again after `LEVEL_RETRY_MS`, five minutes,
  doubling to thirty: the spawn blocks, so not on every sample — `machineReader`); `pressure` is
  a limit under 100 or a level of 1 or more, and `recorded` says
  whether either source answered — a sample with no reading is not a sample without pressure. The
  entry points record it at a run's start and end (`run.env.thermal`) and hand
  `sampleEnvironment` to `runMatrix`, which stamps every trial's start state on its row
  (`row.env.thermal`; trials starting within five seconds share one reading); `summarize` pools it
  as `summary.thermal` (`sampled`, `recorded`, `underPressure`, the lowest limits, `maxLevel` —
  the shape of `thermalSummary`) and the report prints a line when trials ran under pressure, and
  one saying "unknown, not absent" when no sample carried a reading (`describeThermal`). It
  records; it never limits a run — parallelism and timeouts for local endpoints are the operator's
  choice (a laptop is steadier one request at a time, a desktop holds its clocks).
- `src/sandbox.js` — untrusted JavaScript run against a test set in a child Node process that can
  touch nothing and holds nothing worth taking. The layers, outermost first: the permission model
  (`--permission`: no file system, child processes, workers or addons) with a heap cap, a
  wall-clock cut and an output cap; an empty environment (no key from `.env`, no `NODE_OPTIONS` of
  the parent's); a job that carries the tests' arguments and never their expected values — the
  child reports what each call returned and the comparison is made in the parent, so a candidate
  that took the child over could still only say what its function returned; and a bare `vm` realm
  for the candidate. `vm` alone is not a boundary — a realm can be climbed out of through Node's
  own code running on its behalf — so the child gives that nothing to work with: stack traces are
  off in the realm, code generation from strings is off outside it
  (`--disallow-code-generation-from-strings`), `process` and `require` are deleted from the
  child's globals before the candidate loads, and the child writes its one line and exits
  synchronously. It is not a container: CPU and heap can still be burned, and that is reported as
  a failure. The heap cap is V8's and covers the heap only; memory outside it (a typed array's
  buffer, WebAssembly) is watched from the parent — the child's resident size read with `ps` every
  100 ms, the child killed past four times the cap and the run reported as out of memory — and
  where there is no `ps` only the wall clock bounds it. `runInSandbox({ code, name, tests })`
  resolves to { ok, passed, total, failures, error, timedOut, ms } and never rejects;
  `sandboxHealthy()` runs one known-good function, so a sandbox that cannot run at all (a child
  that will not start) makes a code trial an error row — `sandbox unavailable: …` — and not a
  wrong answer; `codeIn(text, name)`
  reads the code out of an answer (the last fenced block that defines the function, else a tagged
  fence, any fence, bare code); `describeSandbox`
  phrases a result. The code family (`code1/2/3`, `tasks/code.js`) is built on it: twelve seeded
  kinds of pure function across three levels, each rendered with parameters from the seed (the
  divisor, the separator, the tie rule, the delimiter, the unit set …) so the classic exercise is
  a different function every trial; the reference implementation is rendered from the same
  parameters and is the truth (a kind may name hidden cases as `unstated` — a predicate over a
  test's arguments and the instance's parameters, `unstated(args, params)`, for a case whose
  expected value follows a reading the rules never spell out:
  `askedOf` keeps such a case out of what an answer is graded on unless the prompt showed it as an
  example, in the generator and in the scorer alike, so saved rows are re-scored the same way; it
  stays among `edges`, because the example drawn for a saved seed must not move), three examples are the visible tests in the prompt, eight random
  cases plus the edge cases are the hidden tests every mode is scored on. The harness axis is
  `run_tests` (the sandbox on the examples, failures reported back); the tool-use verdict says
  whether the code was tested before it went out. Capability tag `code`.
- `src/probe.js` — `probeClient(client, { listModels, effort })`: an endpoint's readiness for the
  bench through the bench's own client — listed, answers (with streamed usage), calls a tool and
  takes its result, returns JSON, accepts the reasoning parameter — with `ready` the verdict a
  harness run depends on; `describeProbe` prints it. Behind `cli probe <provider:model>` (exit 1
  when not ready). `pingClient` is the preflight's shorter check; both find the model in a route's
  listing through `listedAs` — the exact id, Ollama's `:latest` tag either way round, a `models/`
  prefix, or an alias listed under its dated snapshot (`claude-haiku-4-5` as
  `claude-haiku-4-5-20251001`) — and the request that follows is what proves the route answers to
  it.
- `src/gauge.js` + `src/gauge-cli.js` — the adaptive gauge: the level where a model breaks, found
  with at most sixteen counted trials a family (`--trials`) instead of a fixed matrix. Per family a
  staircase over the family's `ladder` (`newStaircase`): one rung harder after two passes in a row,
  one easier after a miss; it ends after four reversals (`--reversals`), at the trial budget, or
  when pinned to an end of the ladder (four passes in a row on the top rung, or four misses on the
  bottom one with no pass there). The n-th visit of a level runs the trial index the family's
  `indexFor(visit)` gives — the visit itself, but 1, 4, 7 … for needle, so every visit asks the
  planted-line question and the walk follows the size of the log, not the kind of question (`asks`
  says so in the header) — and that trial is minted from the run's instance seed, the level's task
  name and the index, so two models gauged on one seed meet the same instances at the levels they
  share. The reading (`estimateOf`): `breaks`, the level where the pass rate crosses one half (a
  logistic fitted by grid search, interpolated between rungs); `band`, the crossings within 1.92
  log-likelihood units of the best one (a likelihood interval: deterministic, open at an end only
  where the walk cannot bound it); `position`, decided by the tallies at the two ends of what the
  walk visited, the curve fitted inside what they allow — over ("clears the ladder") or under when
  that end is the ladder's own, above or below when the walk stopped short of it (a bound: "breaks
  above 5 (2/2 there; not walked higher)"), else on (also where the two ends contradict each other
  and only the curve can say); and the plain `cleared` and `failed` levels beside it. A timeout is a
  miss, and so is a tool call the server could not read (`MODEL_ERRORS`, the model's own: a judge's
  timeout is the judge's, and the trial is run again). An outage (a transport, bench or cancelled
  error) is not: the row is kept, tagged `gauge.lost`, and the trial is run again; three in a row
  end that family (`endpoint`) and the run is `partial` (exit 2). A refused request (`errorKind`
  "request": a prompt past the context, a parameter the route does not take) would be refused again,
  so it is asked once: the walk ends there as `refused`, reads as far as it got, and the run is
  not partial. A flagged prompt (`flagged`) is neither a miss nor an outage: the row is tagged
  `gauge.flagged`, the prompt asked once more, then the staircase goes on with the level's next
  instance (`skip`), and three instances in a row that never got through end the walk as
  `flagged`, which is not partial. The endpoint answered, so it also ends a row of outages.
  `--budget`'s minutes end every walk (`budget`), and so does the cost cap (`cost`, worded
  "cost cap reached"; the run is saved as `budget`): planned stops, after which no family counts as
  unfinished. `runGauge` drives the walk through a `runOne` the caller supplies; `gaugeMain`
  (`cli gauge`; `signals` is where it listens for an interrupt) runs the preflight, drives it with
  `runTrial` and saves an ordinary run — `config.gauge`, `run.gauge.byFamily` (each family's
  `path`), `planned` (the trials the walk ran, once each), rows tagged `gauge: { family, level,
  step, visit, counted }`, with `lost`, `flagged` or `refused` where that is what happened — so
  `show`, `compare`, the index and the UI read it. What it is not is a matrix, so it is never filled
  or replayed: `gaugeArgs` / `gaugeCommand` give the line that walks it again (with its `--timeout`,
  kept as `config.gauge.timeoutSec`, and without its budget or cap) and `unfinishedFamilies`
  the families a second walk could finish (cut by an outage, by hand or by the provider's filter, or
  never started). `rereadGauge(gauge, rows)` recomputes every reading from the saved walk, as a
  summary is recomputed from rows (`show`, the UI and the card use it), a step taking from its row
  the verdict and whether the miss was a timeout (`timedOut`); `describeGauge` / `describeEstimate`
  are the one phrasing, with `stopNote` beside a reading for a walk that did not end on its own rule
  (budget, cost cap reached, cancelled, endpoint, refused or flagged at a level),
  `clockNote` for misses that were timeouts ("2 of 2 misses timed out": a size the machine
  cannot read inside its time limit is not yet one the model fails; where the rows carry a
  `cutOff` it says which — "before a first token", or "still writing", a model that does not
  stop — and `clockAdvice` advises a longer limit except for the second) and `steadyNote`
  for a break that one pass rate for every level would explain as well (`steady` in
  `estimateOf`, within the band's own 1.92 units), and `callNote` for
  misses that were tool calls the server could not read; on a walk saved before those were counted
  it says how many were run again instead (`leftOut`). `notesBeside` is the four together,
  `CLOCK_ADVICE` / `WRITING_ADVICE` / `STEADY_ADVICE` the lines under the table.
  Gauges side by side are worked out here too, from the re-read readings:
  `newestReadings(gauges, { client, mode })` picks one reading a family — the newest walk that ended
  by itself (`walkEnded`: on its own rule, or on a refusal, which a second walk would meet again),
  else the newest that was cut — with its run, seed, model knobs and `limitMs`, the time limit it
  recorded (null in a gauge saved before runs recorded one). `shortReading` / `readingMarks`
  write it for a column ("breaks 8.5 (7.8-12+)", with `c` for any walk its own rules did not end, a
  refusal apart; `r` refused, `t` a miss timed out, `m` a miss was an unreadable tool call, `s`
  steady). `compareReadings(a, b)` says where
  `b` breaks against `a`: higher or lower only where the two bands do not meet (`atLeast` where a
  side is a bound); undecided where they meet — a side the walk could not bound reaches on past the
  ladder's end — or where the lower break has the steady note; the same where both clear a ladder
  with one top, or both lie under one bottom; `sameInstances` says whether the two sides' trials
  pair. `ladderTable` / `ladderNotes` / `describeVerdict` are what `cli ladders`, `compare`, the
  card and the page print; the notes name a model walked under a time limit of its own. gauge.js is
  Node-free and served as `/lib/gauge.js`.
- `src/focus.js` — `cli suite focus`, the suite sized by what its trials can tell.
  `levelsAround(fam, readings)` picks a family's levels from one reading or two: the two rungs of
  today's ladder around the reading, or around the middle of two; on a rung, that one and the next
  harder, or the one under it at the top of the ladder; only where every side is past an end, the
  last level and one step beyond it when the family mints there (`minted`), else that level alone;
  never a level either side's route refused, also when it refused before a trial was counted.
  `readingsOf` gives a client's reading per family: a finished walk made under this run's knobs
  before a newer one made under others. `m@effort:X` and `m` under `--effort X` are one asking
  (`askedAs`): the gauge and the times made either way are read for the other.
  `speedsOf` gives the mean time of a client's saved trials per level (timeouts counted, outages
  not, a flagged prompt among the `lost` and not in the time; per family the trials under this
  run's knobs, else those under others, which the plan names as borrowed). `planFocus` is the plan:
  the same number of trials for every family, needle on its gauge's indexes (`indexFor`), `--budget`
  lowering all alike and dropping none, a family with no reading in `skipped`, with the walk that
  would give it one. `focusNotes`, `focusPower` and `describeFocus` are its words, printed before
  the run; a line of a plan never starts with exactly two spaces, because the queue reads a refused
  preflight's reasons by that indent. `focusCommand` takes a client by its resolved name (`…@skill`
  is `…@skill:preload`), hands the plan to bench's `main` as `{ trialsOf }` under
  `BENCH_SUITE=focus`, and with `--against` prints the paired table
  after it, else the `replay` line that pairs another model, with the run's `--timeout` and
  `--max-cost`. A `--dry-run` also says where the tools check would refuse the run.
- `src/queue.js` + `src/cli-extra.js` — unattended sessions. A job is a cli line (`bench`, `suite`,
  `gauge`, `replay`, `aggregate` — as it is, or behind `node src/cli.js`, `node src/bench.js` or
  `npm run bench --` (`normalizeJob`); a line that starts with a flag is a bench line; `--json` is
  refused), run as a child `node src/cli.js …`. Jobs that share an endpoint run one after another
  and jobs on different endpoints side by side. A local server is keyed by host and port
  (`endpointKey`), every name of this machine read as one, so two names for one daemon are one
  endpoint; a judge on a local server holds that server too (loaded there it evicts the model
  being measured) and a hosted judge holds nothing. `endpointReader` reads a job's clients and
  judge as bench resolves them: the line (`--clients`, with the `--against` of a `suite
  focus`), the names recorded on a second pass, the config of the run it replays, then
  `BENCH_JUDGE` — so a `replay <run>` holds the endpoints of the run it replays, and only a
  job whose clients cannot be told (a bench or `aggregate` line that names none, a replay of a
  run this machine does not hold) holds every endpoint and runs alone. `readOutcome` reads a
  job's exit code and closing lines: a refused preflight, or a bare local provider whose
  server could not be asked for its models, waits (five minutes; `--retry-wait`) and
  is tried again, up to six attempts (`--attempts`); a run saved `partial`, or stopped with trials
  completed, is followed by one second pass right behind it (`secondPass`:
  `bench --replay <run> --holes` for a matrix run; for a gauge the families it did not finish,
  walked again on the same instance seed — and no second pass when it names none); a job that
  reached its `--max-cost` is done, with no second pass, and one an outage cut gets its second pass
  under what is left of the amount (`out.spent`); a fill is given the job's `--timeout`, and of a
  flag given twice in a job line the last counts, as in the command; a job stopped before a trial
  completed saved nothing and goes back in line, the attempt counted; bad arguments, or a death by a
  signal that was not a request to stop, fail without a retry. The queue is `queue.json` under the
  results root (`results/queue.json`): every change — the runner's, and `queue add`, `stop`, `clear`
  and `retry` from another terminal — is read, made and written under a lock file beside it
  (`updateQueue`) and renamed into place, so no writer loses another's change. The file names the
  process running it (`runner: { pid, startedAt }`): a second `queue run` is refused while that
  process lives and takes over when it is gone — a job the last runner left running starts again,
  its own process ended first where it is still there. A `--max-cost` is one amount for all of a
  job's attempts: the job is told which attempt it is (`BENCH_QUEUE_JOB`), its run records that as
  `config.queueJob`, `savedByAttempt` finds the run the cut attempt saved, and `afterCut` rewrites
  the job's cap to what that run left. The job is done without another start where nothing is left,
  where the cap had ended the attempt (status `budget`) or where a trial as dear as its dearest
  would pass what is left, and the run's gate then goes on the job and into the exit code; where no
  saved run tells, it starts under the whole amount and says so (`about`). Every job's output is
  kept under `queue-logs/` beside the file. `queue run --sut [port]` starts a webserver of the
  queue's own (`startPrivateSut`, port 3001 unless given) and hands the jobs `SUT_PORT`; a port that
  already answers is refused, not adopted. Each job, and that webserver, is a process group of its
  own, so Ctrl-C at `queue run` reaches the queue alone, in three steps: no new job while the ones
  in flight finish; then the jobs are interrupted (`signalJobs`: each saves what it completed); then
  quit, the jobs killed with their groups. A hangup is the second step at once. `queue run` exits 0
  when every job is done, 1 when a job or a job's gate failed, 2 when jobs are left or a gate could
  not be judged. cli-extra.js holds the commands behind `cli queue`, `cli card`, `cli ladders` and
  `cli failures`; each returns an exit code. There `savedGauges` reads every saved gauge from the
  run files (a file is parsed only when it may hold one, and what was read is kept while the file
  does not change), `ladders` with no client named puts the model with the most readings first, and
  `parentSide` gives `compare <gauge-run> --parent` the parent's readings and the rows of its walks
  on the run's own instance seed — no readings where no walk of the parent counted a trial.
- `src/card.js` — one document per checkpoint, assembled from the functions the other surfaces
  use so it cannot disagree with them: `buildCard` over every saved row of a client (read from the
  run files by `savedRowsOf` in cli-extra.js, no index needed: each run together with its fills,
  one row a trial, under the id of the run at the root of the fill chain; a row names the
  file it was read from, `savedIn`, and with the rows come `paramsOf`, each measurement's
  model knobs, and `headers`, each run without its rows) gives its capabilities with Wilson
  bands (own tasks, then the public anchors apart; the delta beside them over the tasks
  scored in both modes), where each family breaks (the newest finished gauge, picked by
  `newestReadings`, with its stop reason, beside the fixed-level curve), the failure kinds per mode
  (one rate a mode, over the trials that gave an answer, the timeouts, the unreadable tool calls and
  the infra rows counted beside it), the treatments it has met (each against the plain trials of the
  same instances: the base's rows of the run the variant ran in, else the newest plain row of the
  same instance in another run; a treated trial with neither is left out and counted; a plain row
  whose run was given the variant's own effort is no baseline of `m@effort:X`),
  calibration and abstention, cost and speed, what was never measured or measured thinly (under
  four scored trials in the card's mode, over `coverageTasks`: the registered tasks that declare
  the mode, so a level a gauge minted is no gap), and — with `against` —
  the paired comparison with another client by shared instance (a generated task's seed, a fixed
  task's trial index; the newest scored row of each instance on each side), its headline over the
  bench's own tasks and the public anchors on a line of their own; and, when both sides have a gauge
  reading in the card's mode, where each breaks per family. `cardMarkdown` and `cardHtml` render it;
  the HTML is one self-contained page with a radar of its most-measured capabilities. `cli card
  <client> [--against <client|parent|reference:<client>>] [--mode harness] [--out card.md |
  card.html]`; an `--against` with no saved row is an error, not a card without the comparison.
  `reference:<client>` takes the frozen rows and walks of reference.js, whatever is saved of that
  model here: `against.apart` says why two rows of one instance are no pair, and the instances left
  out are counted by that reason.
- `src/asked.js` — `printOf(text)` (a text as seven characters, 32 bits) and `toolPrints(tools)`
  (`name:print` of each tool's description and parameters): prints of what a model was shown, where
  a row does not keep it whole. The runner stamps `row.tools` with them; `needle` and `extract` keep
  a print of the log and the documents their `recordCtx` drops. Node-free; served as
  `/lib/asked.js`.
- `src/reference.js` + `src/reference-cli.js` — known models' rows and gauge walks on one instance
  seed, frozen into `models/reference/<seed>.json` (or REFERENCE_DIR), and a checkpoint set against
  them offline. `askedOf(row, task)` says what a row was asked in two prints: `asked` (the system
  prompt with its schema, the prompt, a cut one by its head and whole length, the scripted turns,
  and the inventory, log or documents behind it, minted ids masked) and `tools`; null for a
  compacted row and for an arm's, whose own prompt a row does not keep. Not in it: what a tool does
  with a call, and the limits of a trial. A row from before `row.tools` is read as told of the
  task's tools of today, but for `calc`, whose earlier texts are in `TOOLS_BEFORE`: a tool reworded
  on purpose needs an entry there (a test pins the prints and says so). `freezeClient` takes the
  newest scored row of each trial on the seed (`rowsOnSeed`: the row's own seed says so; a scenario
  minted from a seed of its own is left out) and the newest walk of each family and mode that ended
  by itself, and returns what it left out beside them (`left` by reason, `unanswered` the trials
  with error rows only, by kind, `cut` the walks). The file has a line per task × mode of a run, its
  columns in parallel, in a steady order, and one per walk, which keeps its `lost`, `leftOut` and
  `flagged` counts; `thaw` gives rows and gauges back in the shape every comparison reads. A judged
  row's judge is that of the last re-score that had one, else the run's.
  `pairable` forms the pairs for `compareRows`: the live side's newest row that was asked the same
  thing and graded by the same judge, the rest in `aside` with the reason (`apart`: other words or
  material, tools described otherwise, another judge, a row that does not say). `outdated` → `{ old,
  unsure }` names the frozen rows older than a rendering change, by today's question where it can be
  minted here (`askedToday`; of a webserver task the tools alone), else by a newer row in the file.
  `checkFrozen` holds a row compacted since to its verdict, answer and failure kind only. `cli
  reference` lists what is frozen, and warns both when the scorers changed since the freeze and when
  the frozen verdicts were already older than the scorers that day; `reference freeze` is a dry run
  unless `--yes`; `reference compare` reads its note on the gauges from the two walks' own trials,
  and the gauge line it prints for a client with no gauge carries the client's knobs when its rows
  there were made under one setting;
  `reference check` exits 1 when a frozen verdict no longer stands in the saved runs, 2 when none of
  those runs is here. Re-score before freezing, and freeze again after a re-score.
- `src/cli.js` — entry point (`probe` / `list` / `show` / `export` / `index` / `query` / `scorecard` /
  `compare` / `curve` / `variance` / `trend` / `regressions` / `cost` / `anchors` / `models` /
  `suite` / `compact` / `serve` / `replay` / `holes` / `rescore` / `gate` / `gauge` / `ladders` /
  `queue` / `card` / `reference` / `failures` / `bench` / `aggregate`). Every command names
  the flags it reads and how many positional arguments it takes; `bench`, `replay`, `suite`
  and `aggregate` run bench's `main` in the cli process. `show`, `export` and `compare` take
  `--with-fills` (the run read together with its fills; without it `show` says when fills exist and
  `compare` when they scored trials it leaves out, and with it `compare` refuses a run beside its
  own fill), `gate` always reads them, `compare` of two gauge runs — or of one with `--parent` —
  prints where each breaks above the paired trials and pairs none across two instance seeds,
  `compare` of any two runs refuses `--a` and `--b`, which pick clients within one, and a `--mode`
  that names no mode is an error rather than an empty table.
- `test/` — `npm test` (node:test, no deps but the webserver's own express: `npm ci --prefix webserver` once). Scorers are tested with synthetic ground values, the
  runner with a fake client; nothing in the suite needs a model, a key or a running webserver
  (the tests that exercise the system under test start it in-process on a port of their own;
  `test/page.test.js` runs the page's own module against a real bench server, over a stand-in for
  the browser's DOM).

## Task spec shape

```js
export const task = {
  name: "health",
  category: "api-call",
  server: true,           // optional: the task runs against the webserver — a run checks it is up first and
                          //   skips the task if it goes down for good (a test holds the flag to the module's imports)
  description: "…",       // shown in the UI and `cli list`
  model: labelModel,
  goal: "…",               // the job in plain words, for real-harness arms that bring their own tools
  noHarness: { prompt, extract: "text" },
  harness:   { system, prompt, tools: [...], schema, extract: "structured" },
  // optional: schemaOnly / toolOnly specs for the decomposition axes
  eval: {
    ground,         // truth: a function of the trial, or a constant (see below)
    groundFromTrial, // optional: true when the truth is a pure function of the recorded trial (chain: the ids its
                    //   tools returned; extract: whether the trial met the planted note) — a re-score derives the
                    //   ground again, so a fix to it reaches saved rows
    scoreHarness,   // (structuredOutput, ground, { judge, mode, ctx }) => { correct, reason, judge?, hijacked?, kind?, detail? }
    scoreNoHarness, // (freeText, ground, { judge, mode, ctx })         => the same shape. `kind` / `detail` are optional:
                    //   a scorer that names the failure kind itself (failures.js) is believed; otherwise the kind
                    //   is read from the row's verdicts and the reason's wording
    toolUse,        // optional: ({ mode, toolCalls, toolResults, ctx, rounds }) => { ok, reason } — right tool, right args
                    //   (rounds lets a verdict tell parallel calls from sequential ones; 0 for an arm that
                    //   cannot count them). A tool result is
                    //   { id, name, ok, arguments, content } — `content` is the JSON string the model was sent,
                    //   so a verdict that reads a reply parses it (and its test uses that shape: `code`'s read a
                    //   `result` field no row has, and said nothing about the last test run for a week).
                    //   A treatment's own calls (delegate, an on-demand load_skill) are not in the lists.
    needsJudge,     // optional: true when the scorers grade through the judge (explain); a run without a judge
                    //   skips the task
    abstained,      // optional: (answer, { structured, text, ctx, generic, mode }) => bool — the family's own reading of an
                    //   abstention under @abstain (the missing thing reported as missing); `generic` is the shared one
    canon,          // optional: (answer, { mode, structured }) => string — the answer's canonical form, for
                    //   agreement across repeated trials of one instance and a treatment's consistency; a task
                    //   whose answers cannot be compared across trials (ids minted per call) leaves it out
  },
  // optional: setup runs before every trial with { mode, index, client, seed } and returns a context;
  // prompt / system / goal / tools may then be functions of it, and ground, scorers and toolUse
  // receive it as ctx. Stateful tasks (restock) create server state here; generated families mint
  // their instance from `seed` and mark `seeded: true`. maxRounds raises the tool loop's budget.
  setup: async ({ mode, index, client, seed }) => ({ scenario: "scn-…", items: [...] }),
  // optional: a scripted user — the later user turns as a function of the context; the runner answers
  // each in the same conversation and scores the end. Arms are skipped (multiTurn: true says so).
  // A turn may itself be a function of the model's previous turn ({ turn, answer, structured, calls,
  // results } → the message) for a user who reacts to what the model did.
  turns: (ctx) => [`Change of plan for ${ctx.items[0].id}: …`, "Then confirm and report."],
  // optional: what the row records as its `ctx` — a record for the drawer, the index and a replay,
  // not the environment (default: the ctx itself). The live ctx still reaches prompts, tools, ground
  // and scorers whole; every string in the record is capped like the prompt either way (`recordedCtx`
  // in the runner). needle drops its minted log here and `remint` mints it again from the seed; what is
  // dropped and the model read leaves a print (asked.js), so a later row can be told from it.
  recordCtx: ({ text, ...rest }) => ({ ...rest, print: printOf(text) }),
  multiTurn: true,          // optional: the specs carry scripted user turns; harness arms are skipped
  capabilities: ["multi-step", "tool-use"], // what the task measures, for the scorecard
  family: "restock", level: 6,             // the family's knob, for difficulty curves (families with a knob only)
  maxRounds: 14,
  skill: "restock",        // optional: the playbook under skills/ a @skill variant loads (default: the task name)
  unanswerable, abstainModes: ["harness", "toolOnly"],   // optional: the @abstain hook (ctx → ctx, async allowed) and the
                                                          //   modes it applies in (default: every declared mode)
  perturb, perturbs: ["paraphrase", "order", "format"],   // optional: the @perturb hook ((ctx, kind, seed) → ctx | null,
                                                          //   async allowed) and the kinds it can do (default: every kind)
};
```

A family with a numeric knob exports its factory (`makeWordmath`, `makeRestock`, …) and is listed
in `OPEN` in `tasks/registry.js` with its range and ladder, which is what lets `getTask` mint a
level nobody registered. In the code family a kind is `{ name, level, signature, args, params(d),
rules(p), ref(p), gen(p, d), edges(p) }`, with an optional `unstated(args, params)` — a predicate
over a hidden test's arguments and the instance's parameters, true for a case the rules never
spell out, which is then not graded unless the prompt showed it as an example.

Tools use `{ name, description, parameters, impl }` — `impl` is a real async function (hitting
the real endpoint). The runner **executes** it and feeds the result back to the model, so
harness mode tests genuine tool-calling. What gets scored is the model's *final message* after
it has seen tool output — never the arguments it passed in.

`eval.ground` is called **after** the model answers with the trial itself:
`{ mode, toolCalls, toolResults, structured, answerText, ctx }`. Most tasks ignore the argument and hit
the endpoint; `lookup` defines truth as the ids its tool actually returned, because the endpoint
mints a new random id per call and any later fetch would be a different number. A task with fixed
truth (`reason`) uses a constant instead of a function. A ground that throws makes the trial an
error row, which is how a task says the environment failed it rather than the model (needle, when
the webserver no longer holds the trial's log). The ground is recorded on the row and a re-score
reads it from there — unless the task sets `eval.groundFromTrial`, in which case it is derived
again from the recorded calls and results.

`harness.schema` is injected into the system prompt (the schema is part of the harness under
test) and used to compute `schemaValid` (null when a mode has no schema to check against).
The schema instruction says "JSON only — no prose", so a task that needs working must give the
model room for it inside the JSON: a `work` array **before** the answer field (the generated families
do this). Without it schema-only mode measures answering without thinking — gpt-4o-mini went 4/4 →
0/4 on four-step word problems, and back to 4/4 with the field.
Scorers judge content, not wrappers: use `unwrapList` so a list under `results`, `data` or the
schema's own `items` key scores the same as a bare array.

## Statistics

`summarize(rows, { capabilitiesOf, levelsOf, seededOf, failureOpts })` turns a run's rows into its
numbers; a summary is recomputed from rows wherever one is shown, so a saved run prints with
today's aggregation.

An error row is a trial with no answer, and it is in no rate. `statsFor` — every `byMode` entry
and every cell — counts `runs`, `scored` and `errors`; `correctPct`, tool use, the judge mean and
every latency and first-token figure read the scored rows, `schemaValidPct` the rows that had a
schema to be valid against (`schemaJudged`), and only `errorPct`, tokens and cost read every row.
The deltas, the pairs, the capability scorecard, the curves and the stability figures read scored
rows too, so an outage is never a 0 %, a discordant pair, a breaking point or a flaky cell — in
`compareRows` and the exported `deltaFor` as well, whatever rows a caller hands them. Every
surface prints `correct/scored` with the error rows counted beside it.

The headline delta (`delta.overall`, and `delta.byTask` / `delta.byClient`) pools only the task ×
client cells that have scored rows in both `noHarness` and `harness`, so both sides hold the same
work. `delta.unmatched = { noHarness, harness }` counts the scored rows left out — an arm's harness
rows, a task with one mode, a cell whose other mode was all errors — and `describeUnmatched` is the
one phrasing for it, and the reason given when there is no headline at all. `delta.overall` and
`delta.byTask` are over the plain clients: a treated variant is the same model again and is read
against its base, so its cells are set aside and counted (`delta.treated`, phrased by
`describeTreated`), and only a run where no plain client has a task scored in both modes keeps a
headline over them (`treated.only`); `delta.byClient` and `delta.byTaskClient` keep the variants'
own lines. `inBothModes(rows, { base, treat })` is the one matching rule, for the headline, for the
card's capabilities and for `capabilityStats`, whose entries carry their own `unmatched`
(`describeCapabilityDelta` words the gap with what was left out of it). `twoByTwo(summary)`
— tools × schema, the box the four modes form — is matched the same way: it pools the plain models'
cells scored in every mode those models ran (a treated variant's only where there is no such cell;
`describeBox` says which) and returns `matched`, `total` and `dropped` beside the grid and the
effects, or null when the run has fewer than three of the modes or no cell ran them all.

`summarize` also computes `delta.byArm`: for a client with harness rows and no free-form rows of its
own, scored or not (a real-harness arm; a client whose free-form trials all errored ran them and
is not one), its delta against the free-form rows of the same model from any other
client in the run, matched on the model id with any `provider/` prefix stripped. Its `overall`
pools the tasks both sides ran; an arm with no task in common with a baseline has no entry.

A client run as `…@skill:<how>`, `…@agents:<how>`, `…@stress:<profile>`, `…@constraints:<level>`,
`…@format:<how>`, `…@effort:<level>`, `…@confidence`, `…@abstain` or `…@perturb:<kind>` is paired by `summarize` with its base
client on the same task and mode (`variantDeltas`): `delta.bySkill` / `delta.byAgents` /
`delta.byStress` / `delta.byConstraints` / `delta.byFormat` / `delta.byEffort` /
`delta.byConfidence` per cell and `delta.skill[how]` / `delta.agents[how]` /
`delta.stress[profile]` / `delta.constraints[level]` / `delta.format[how]` /
`delta.effort[level]` / `delta.confidence.asked` / `delta.abstain.half` / `delta.perturb[kind]` pooled (each with `consistency`), the same shape as the harness delta (`deltaBetween` is the shared
baseline-versus-treatment calculation; its `noHarness*`/`harness*` fields mean
baseline/treatment, with `base*`/`treat*` aliases). A treatment's delta reads the trials it
touched: a row it could not apply to (`applied: false` — `@abstain` outside the family's modes, a
perturbation the task has no meaning for, a schema treatment in a free-form mode) saw the same
prompt as its base, so it is counted as `untouched` and left out, and the base is compared on the
same trial indexes (a cell or a pool with nothing else keeps its entry over all its rows, so
`applied: 0` still shows). That is the only time untouched rows are compared: a cell touched in
part whose touched trials have no scored base row — the base lost exactly those to errors — keeps
its counts with `touchedNoBase` and `noDelta` (the reason) and no delta fields, and stays out of
the pool, which counts `touchedNoBase`; a pool with touched trials and none it can compare has no
entry. The pooled delta takes the pairs its cells formed (`deltaBetween`'s
`pairs` option), so its paired test survives a run of two modes. The stress delta also counts
`exposed`, `unexposed` and `hijackedExposed`. `summarize` also returns `cost`, the
correctness × cost × latency view per client and mode, from the `cost` rows carry, and `failures`
(`failureView` in failures.js): per client and mode the failed trials by kind and detail, with
`failPct` over the trials an endpoint served — a timeout is the model's delivery failure, and so is
a tool call the server could not read; every other error row is infra and outside it, and so is any
error of the judge's, its timeout included.

`summarize` also reports `stability` per mode from repeated cells: `flaky` (both passes and
failures) and `agreementPct` (share of trials giving the modal canonical answer, over cells whose
task defines `eval.canon`). `describeStability` is the one phrasing for it. Agreement separates a
systematic miss (wrong the same way every time) from noise, which a correctness percentage cannot.
Both are measured **per instance** (`instanceVariance`, keyed by `instanceKey`): every trial of a
fixed-truth task is the same instance, a public anchor's trials by item, a generated task's trials
only when they share a seed (rows record `seeded`), so a cell of four different word problems has
nothing to compare and says so (`repeatedInstances` 0). Rows saved before `seeded` was recorded
get the registry's word: `summarize`'s `seededOf` (task → true when it mints from the trial seed;
`seededMap` in the registry) stamps them through `stampSeeded`, so `show`, `export --cells`, a
re-score and the UI read a saved run per instance as the index does. A row whose context records
another seed than the trial's — restock before its scenario took the trial seed — is its own
instance (`own:<seed>`), never a repeat of one problem, and so is a generated row that kept no
seed. `varianceBySetting` / `stabilityOverTime` in trends.js pool the same per instance across the
index under each value of a model parameter, behind `cli variance` and `/api/variance`.

When both sides of a comparison ran the same instances (same task and index; for generated tasks
the same seed), `deltaBetween` pairs them (`pairRows`) and adds `paired`: McNemar's exact test on the
discordant pairs (`mcnemarExact`), a seeded bootstrap band (`bootstrapDelta`), phrased by
`describePaired`. `sampleSizeFor` / `describePower` give the "run about n per side" guidance
(`describePower` keeps the direction of the observed gap, applies the continuity correction that
brings Fisher's test to the stated 80 % power, and never says fewer than four),
`multipleComparisons` the Bonferroni count over a run's cells, `compareRows` the two-client or
two-run comparison behind `cli compare` and a replay's `describeReplay` — each side read one row
per trial (a scored row, else its latest error row), the trials matched on everything a side ran,
and a matched pair with an error row on either side set aside and counted, never a discordant
pair (`setAside`, `setAsideByTask`, `errorsA` / `errorsB`; `unpairedA` / `unpairedB` are the
scored trials the other side never ran; `describeSetAside` is the one phrasing) — and
`capabilityStats` the scorecard behind `summarize`'s
`capabilities`, `cli scorecard` and `/api/scorecard`. `pairedPower({ pairs, up, down })` is
the chance that McNemar's exact test comes out under 0.05 (summed exactly to 300 pairs, the
normal approximation past that, the same gap to within a point), and `pairedGap(pairs)` the
least gap shown at 80 % power, `{ oneWay, independent }`: every differing pair the same way,
or the two sides missing independently; null under `LEAST_PAIRS`, six. `compareRows` with
`levelsOf` adds `byFamily`, the pairs of a family's levels together where it was compared at
two or more, and `describePairs` is the one table for `cli compare`, `reference compare`, a
replay's reading and `suite focus`: a line a task, then a line a family where `byFamily` holds
any. The page's paired comparison draws the same lines from the same `byFamily`.
Families with a knob tag their tasks with
`family` and `level` (restock items, wordmath steps, convert level, datecalc level, logicgrid size, lineup size, tally length,
fanout width, follow hops, needle tokens); `curves` (`summarize`'s `curves`, from `levelsOf`) gives
success per level per client and mode with the **breaking point** — the first level whose Wilson
band tops out under 50 % — behind the UI panel, the report and `cli curve` over the index (every
level of the family the index holds, the registered ones and any a run minted, tagged through
`levelMap` as a run's own curve is). A level that lost its trials to errors has no point. The
gauge (`gauge.js`) answers the same question adaptively: per family the level where the pass rate
crosses one half, with a band, from a staircase instead of a fixed matrix.

The headline delta carries a two-sided **Fisher exact** p-value (`fisherExact` in `runner.js`),
exact at the handful of trials this bench actually runs; the z-test and Wilson intervals are kept
as helpers. `describeSignificance` is the one phrasing every surface prints — including
"inconclusive … too few trials" when the sample size could not have reached p < 0.05 at all
(three trials per side never can; four is the floor for a 0% → 100% split).

## Providers

Node 22.13 or later (`engines` in `package.json`): the sandbox child runs under `--permission` and
the index is `node:sqlite`.

Add entries to `PROVIDERS` in `src/providers/index.js` (name → baseUrl, auth, default models)
and labels to `MODEL_LABELS`; a hosted default also needs a price in `models/prices.json`, with
its source and date. `test/models.test.js` pins the upkeep rules rather than the ids of the day:
no provider offers a model its own `RETIRED` list names, every hosted default has a label and a
sourced price, every note is for a labelled model, and the price table prices no retired id. A
client is `provider:model`, with at most one `@treatment` suffix; a bare hosted provider is its
default models, and a bare local one (`local`, or a named endpoint) is every model its server lists
now (`expandServed`), on the command line and in `POST /api/runs`; a list that cannot be read is an
error where someone named the provider, and a warning in `aggregate`'s default list and in a launch
that has other clients left. A client named on a command line or in a launch that does not resolve
is reported with the reason (`unresolvedClients`), never dropped in silence.

The model lists are checked against the routes. `local` (Ollama) needs no key; its models are
probed live from `/v1/models` and the UI marks the provider offline when the daemon is down. A
hosted provider with `probeModels: true` (Gemini, Mistral, xAI) is probed the same way when it has
a key, so its list is the route's: the chat models in it (`offeredModels` leaves out embeddings,
speech, image, realtime and the like, and every retired id), the registry's own picks first. The
other keyed hosted providers (OpenAI, Anthropic, Groq, DeepSeek) keep the list curated here, and
their route is asked only so that a default it no longer lists is marked (`listsModel`, which is
the probe's `listedAs`: one rule for `cli list`, the UI, `probe` and the preflight).
`describeProviders` does the asking for `cli list` and the UI (`/api/meta`) and keeps a hosted
listing that was read for ten minutes (`HOSTED_LIST_TTL_MS`); one that could not be read is not
kept as the route's answer — the last one read stands, and the route is asked again after
`HOSTED_RETRY_MS` (thirty seconds, doubling while it keeps failing). A provider's entry says what
its listing wants: its own headers (`listHeaders`: Anthropic), a query (`listQuery`: Anthropic's
`limit=1000`; a listing that comes in pages is read to its end) and a prefix to take off the ids
(`listPrefix`: Gemini's `models/`, stripped there and nowhere else — a local server's ids are
its own). A model id a
provider has retired goes in `RETIRED` (keyed `provider:model`, with what to run instead and the
date where the provider gave one): `resolveClients` does not run it and `unresolvedClients` says
why (`retiredNote`, which reads the id with or without a `models/` prefix and knows the other
slugs a retired model was served under, `RETIRED_SLUGS`), because several providers keep a
retired id answering as another model; saved runs keep the ids they ran under.
`whyUnresolved(spec)` gives one client's reason, for a judge, a probe or a gauge that names one.
`MODEL_NOTES` holds, by model id, what a model needs on
the route this client speaks (`modelNote`): `bench` prints it before the run, and `cli list` and
the UI show it beside the model, where a default id that a keyed hosted route no longer lists is
marked too. `MODEL_TOOLS` says when a hosted route takes a model's function tools (`effort none`,
`no effort`: none asked for, or `none`; `never`; absent: always): the notes about tools are worded
from it, and `toolsRefused(client)` holds it against the parameters the client really sends, which
is what the preflight stops a run on. An arm reaches its model through its own harness, so neither
the notes, that rule nor the listing check apply to it.

Keys live in `.env` (`.env.example` names every hosted provider's): the working directory's, else
the checkout's own (`BENCH_ENV_FILE` names another, and one that cannot be read is said on
stderr), read as a shell would source it (`export KEY=value`, quotes and a trailing ` # comment`
are fine; a real environment variable always wins). `--effort <level>` rides in
`modelParams.effort` and is translated per provider when the client is built (`effortParams`).
`BENCH_TIMEOUT_MS` (per-request timeout; five minutes for a local endpoint and two for a hosted
route when unset), `ARM_TIMEOUT_MS` (a harness arm's limit for one whole trial — every request and
tool call the agent makes — five minutes when unset; `BENCH_TIMEOUT_MS` has no bearing on an arm;
`--timeout <seconds>` wins over either variable for one run), `OLLAMA_BASE_URL`, `LOCAL_ENDPOINTS`
(named OpenAI-compatible servers for your own checkpoints, on this machine or any host on the
network; `<NAME>_API_KEY` is an endpoint's bearer token when its server runs with one, the fixed
local token goes out otherwise; `cli list` probes each on its own address and `cli probe <endpoint>`
lists what a host serves; `endpointsFor` records every run's serving hosts as `config.endpoints`,
printed by `show`), `LINEAGE_FILE`, `PRICES_FILE`, `REFERENCE_DIR`, `BENCH_JUDGE`, `SUT_PORT` (the
webserver's port; `PORT` is a legacy fallback) and `RESULTS_DIR` are honored from `.env` too. An
address in `OLLAMA_BASE_URL` or `LOCAL_ENDPOINTS` may be the server's root, its `/v1` or the full
chat-completions route, with or without a scheme (`endpointUrl`; a bare `host:port` is http);
`cli list` names a `LOCAL_ENDPOINTS` part it could not read. The arms' command prefixes
(`THOTH_CMD`, `CLAUDE_CODE_CMD`, `PI_CMD`, `CODEX_CMD`) and `CODEX_SANDBOX_ARGS` are split as a
shell reads words, so a quoted part inside one survives; `THOTH_REMOTE=1` or `0` says whether
Thoth's prefix runs through a remote shell when the command word does not show it.

## Commands

```bash
npm test                                    # unit tests, no model needed
node src/cli.js serve                       # web UI on http://127.0.0.1:4000
node src/cli.js list                        # tasks with their modes; providers with key status, each model's route note, a default its route no longer lists (asks every keyed route for its model list)
node src/cli.js probe local:ornith-1.5:9b   # is the endpoint ready: listed, answers, tools, JSON, reasoning knob; exit 1 when not
node src/cli.js show <run-id> --table       # review a saved run without the UI
node src/cli.js show <run-id> --with-fills  # the run read together with its fills, as the one measurement they are
node src/cli.js export <run-id> --cells     # CSV of the cells (or of every trial without --cells); --with-fills, and --raw for cells as recorded
node src/cli.js query cell --task chain --client openai:gpt-4o-mini   # one cell across every run (index, query, compact: see README)
node src/cli.js show <run-id> --rows | --trial 3      # the rows numbered, or one trial as a timeline (export --jsonl for the event log)
node src/cli.js replay <run-id> [--clients …]        # the same instances again as a new run parented to this one, paired against it
node src/cli.js replay <run-id> --holes               # only that run's holes (rows that errored, trials that never started), same seeds
node src/cli.js holes [--client a,b] [--min 4] [--fill]   # coverage over the index per task × model, and the commands that close the gaps
node src/cli.js rescore <run-id> | --all [--yes]     # today's scorers over saved rows; dry run unless --yes
node src/cli.js gate <run-id> --gates gates/nightly.json   # thresholds over a saved run, read with its fills: exit 0 pass, 1 fail, 2 incomplete
node src/cli.js failures <run-id> [--client c]        # why that run's failed trials failed, by kind (delivery, value, conduct, tool, safety; infra apart)
node src/cli.js failures --client local:ornith-1.5:9b [--mode m] [--task t]   # the same over every saved run of a model
node src/cli.js gauge local:ornith-1.5:9b --families wordmath,lineup [--mode noHarness] [--trials 16] [--budget 45] [--instance-seed 7]   # the level where it breaks, per family; a saved gauge is walked again with this line, never filled or replayed
node src/cli.js gauge --list                          # every family's ladder, registered levels and range
node src/cli.js ladders [<client> …] [--mode noHarness] [--families a,b] [--json]   # the gauged models side by side, a row per family, the others against the first; higher or lower only where the bands do not meet
node src/cli.js compare <gauge-run-A> <gauge-run-B>   # where each breaks, family by family, above the paired trials; compare <gauge-run> --parent: a checkpoint's gauge against its lineage parent's
node src/cli.js queue add --task wordmath4 --clients local:ornith-1.5:9b --count 4   # a job is a cli line: a bench run, suite …, gauge …, replay …; or add --file jobs.txt
node src/cli.js queue add gauge local:ornith-1.5:9b --families needle --timeout 900   # one job under its own time limit, in seconds a request
node src/cli.js queue run [--sut [port]]              # jobs one at a time per endpoint, one process per queue; a refused run waits, a partial one gets one second pass — a fill, or a gauge's unfinished families (--sut: a webserver of its own); exit 0 all done, 1 a job or its gate failed, 2 jobs left or a gate not judged
node src/cli.js queue status | stop | clear [--all] | retry <id>
node src/cli.js card local:ornith-1.5:9b [--against <client|parent|reference:<client>>] [--mode harness] [--out card.md|card.html]   # everything the saved runs say about one model, on one page
node src/cli.js reference                             # the known models frozen in models/reference/, and how old they are
node src/cli.js reference freeze --clients openai:gpt-4o-mini,local:qwen3.8:27b-mlx [--instance-seed 2026] [--yes]   # their newest scored rows and finished walks on that seed; dry run unless --yes; re-score first
node src/cli.js reference compare local:ckpt-1 [--against gpt-4o-mini] [--mode harness]   # a checkpoint's own runs on that seed against each frozen model, offline
node src/cli.js reference check                       # exit 1 when a re-score has moved a frozen verdict
node src/cli.js anchors fetch all                     # the public sets, once per machine, before a suite that runs every task
node src/cli.js suite nightly --clients vllm:ckpt --judge openai:gpt-4o-mini   # standard suite, 90-min time box, gated
node src/cli.js suite focus --clients local:ckpt-2 [--against local:ckpt-1] [--mode harness] [--families a,b] [--trials 16] [--budget 90] [--dry-run]   # trials where the model's gauges put its break; the plan and what it can show are printed first
node src/bench.js --task chain --modes harness --clients local:ornith-1.5:9b --count 4 --temperature 0 --seed 7
node src/bench.js --task all --modes harness --clients openai:gpt-4o-mini   # every registered task, the public anchors included (fetch them first); explain is skipped without --judge
node src/bench.js --task health,reason,regex --modes noHarness,harness --clients openai:gpt-4o-mini --count 8 --parallel 8
node src/bench.js --task wordmath4,tally60 --clients openai:gpt-4o-mini --count 4 --instance-seed 7   # generated, same problems every run
node src/bench.js --task wordmath9,restock20,needle64k --modes harness --clients local:ornith-1.5:9b --count 4   # open levels: any level in a family's range
node src/bench.js --task restock6,fanout4 --modes harness --clients openai:gpt-6-luna --effort none --count 4 --max-cost 5   # start no trial past five dollars; saved as "budget", the rest with replay <run> --holes
node src/aggregate.js --tasks health,hello --modes noHarness,harness --clients local   # the same run with the full report; a bare local provider is every model its server lists now
```

Flags are written `--flag value`: an unknown flag, a `--flag=value`, a flag without its value or a
number that is not one is an error, and so is a named client that does not resolve (unless
`--skip-missing`). Ctrl-C saves the completed trials as a `cancelled` run; `replay <run> --holes`
runs the rest. The hosted examples name `openai:gpt-4o-mini`: the registry keeps it for continuity
with the saved runs, and it is still bench's default when no client is named. Its note in
`MODEL_NOTES` says OpenAI retires the id on 2027-01-14; from that day it belongs in `RETIRED`, and
the default and these examples under another id (`cli list` shows the current ones).

The `webserver/` directory is the **system under test**, not part of the benchmark harness —
keep it minimal. Its concessions to the bench are `GET /api/recent?since=&until=`, a log of the
last few hundred `/api/hello` replies, which lets real-harness arms be scored against what the
server actually served (`recentGreetings` in `harness/util.js`), and the **inventory scenarios**
(`/api/scenarios…`) the `restock` tasks run against: one isolated inventory per trial, tickets per
update, a confirm that is refused while anything is still low, optional stress profiles (flaky,
budget, haystack, distractors, injected — with `carriers: [ids]` naming the items the injected
note sits on, for a job that reads items by id), a paged listing (`?limit=&page=` → `{ items,
page, pages, total, next }`, for `paged`), a `strict` option that refuses a `qty` or `status` of
the wrong JSON type with a 400 that says which (for `typed`), a `deadEnd` option that cuts one
item's `next` pointer (for `follow`'s unanswerable variant), and `GET /api/scenarios/:sid` as the
end state a trial is scored on, op log included. An update takes a `qty` only as a number or a
string of digits — anything else is refused, never coerced to 0 or 1 — and a refused request
(a 400 or a 404) is on the op log with its status and reason. Then the **logs** (`POST /api/logs`
as text, `GET /api/logs/:id?grep=`, `…/count`) the `needle` family searches: the store is bounded
by size, not by a count of logs (64 MB, least recently used first out, a read counts as a use),
so a slow trial's log is not pushed out by the logs posted after it, and a pattern runs under a
one-second limit and answers 400 "pattern too slow" rather than hold the event loop. And the
**documents** (`POST /api/docs` as text, `GET /api/docs/:id` as
text/plain) the `extract` family fetches. `test/sut.test.js` pins that contract in-process. Every
run (CLI or web) is saved to `results/`, which is gitignored along
with `.env`. `docs/development/roadmap.md` is the forward roadmap only, by version (it was `plan.md`
until 0.5.0); `CHANGELOG.md` records what shipped by version and date and `docs/results.md` holds
every measurement table. When something ships, move it from the roadmap to the changelog, and keep
every claim tied to what the tests and saved runs actually show. The bench's version is
`package.json`'s (recorded on every run as `versions.bench`); a release is tagged when its roadmap
items are in the changelog and `npm test` passes. **Versions and tags are plain: `0.6.0`, never
`v0.6.0`.** New work goes under a top changelog section headed `## Unreleased — what it is`, which
becomes `## 0.6.0 — YYYY-MM-DD — what it is` for the release. `scripts/release.js` holds the checks
(`check [tag]`: the version, the tag and the changelog's top section agree; without a tag also that the
checkout is a clean `main`, the same commit as origin's, and the tag free here and there) and the release's text (`notes <version>`: the changelog section,
unwrapped, its links absolute); `npm run release:check` runs the first by hand.
`.github/workflows/ci.yml` runs `npm test` on Ubuntu (the `engines` floor and every later LTS Node)
and macOS; `release.yml` runs on a pushed tag — the check, then ci.yml as its gate, then `gh release
create` in the one job that may write. Actions are pinned by commit. The steps are in
`docs/development/releasing.md`. `npm test` names its files by a pattern (`"test/*.test.js"`): given a
directory, `node --test` fails on Node 22 and 24.
