# LLM Harness Benchmark

A small Node project that measures **LLM capability with and without a harness**, using the
local `webserver` as a concrete task environment.

For every task we run the **same goal** in two modes and score it identically, so any delta is
attributable to the harness:

| Mode | What the model gets |
|------|---------------------|
| **no-harness** | A raw, free-form prompt. No tools, no output schema — the model just answers in natural language. |
| **harness** | The full bundle: **tools + output schema + structured prompt**. The model must call the tool(s) and return structured data. |
| **schemaOnly** | The schema + structured prompt, **no tools**. Isolates the "ask for JSON" axis. |
| **toolOnly** | The tools, **no schema**, free-form answer. Isolates the "give it tools" axis. |

`no-harness` is the bare baseline. `harness` is the full bundle. `schemaOnly` and `toolOnly` are the
two axes the bundle is made of. A task takes part in a mode by declaring a spec for it; pairs a task
does not declare are skipped and reported, not scored. The four tool tasks declare all four modes;
`reason` has no tools, so its harness *is* schema-only and it declares no `toolOnly`.

The `webserver` (`./webserver`) is the **system under test**. Its real endpoints (`/health`,
`/api/hello`) are what the harness tools actually hit — the runner executes each tool and feeds
its real response back to the model. What gets scored is the model's *final message*, written
after it has seen that output, so harness mode measures the model, not the endpoint. It also keeps
a small log of what `/api/hello` served (`GET /api/recent?since=…`), which is how a real-harness
arm is scored against what the server actually returned even when the harness reshaped its tool
output.

## Tasks

| Task | Category | What it measures |
|------|----------|------------------|
| `health` | api-call | Report live status **and uptime**. Free text can only guess the status. |
| `hello` | api-call | Three greetings verbatim. Tool-optional: the format is documented, so a careful model can pass without tools. |
| `reason` | pure-reasoning | Three arithmetic/logic questions, no tools in either mode. The control: any "delta" here is the schema instruction alone. |
| `lookup` | api-call | Three server-minted random ids. **Tool-essential**: there is nothing to memorize, so free text floors at 0 and truth is whatever the tool returned during the trial. |
| `regex` | tool-reasoning | Which of six strings match an anchored regex, with a correct `regex_match` tool and a `word_count` decoy. Tests tool *selection* and typed arguments, not just firing. |
| `chain` | multi-step | Greet alice, then greet the id that came back, and report the second greeting. The second call depends on the first; the id is random, so nothing but the chain produces the answer. |
| `wordmath2` / `wordmath4` / `wordmath6` | reasoning · generated | A multi-step stock word problem minted per trial from the run's instance seed; one integer answer (on the library's problems with a halving, two are right: the books moved to storage counted or not). With tools, a calculator — does a tool fix the arithmetic? |
| `convert1` / `convert2` / `convert3` / `convert4` | reasoning · generated | Unit conversions with exact factors and a stated rounding: one quantity in another unit; a rate in another pair of units; three steps ending in a whole number (a tank filled by a hose, a lift limit against boxes in pounds, a trip at a speed in other units, fuel at miles per gallon); and what the converter cannot do alone (a temperature difference, litres per 100 km against miles per gallon, a density through a cubed length factor, a cube's capacity). With tools, an exact `convert` and a calculator — is the miss in the factor, the arithmetic, or the understanding of when not to trust the tool? |
| `datecalc1` / `datecalc3` | reasoning · generated | Calendar arithmetic minted per trial: a date and weekday after N days, or a posting time plus three durations. With tools, a date calculator. |
| `logicgrid3` / `logicgrid4` | reasoning · generated | A pet-and-drink deduction puzzle, unique and minimal by construction, minted per trial. No tools: the harness is the structured mode. |
| `lineup4` / `lineup6` | reasoning · generated | An ordering puzzle — a race's finishing order, a queue, or a row of houses — unique and minimal by construction, minted per trial: before and after, next to, two places apart, first or last, between; who holds a place, which place someone holds, who is right after someone. No tools: the harness is the structured mode. |
| `code1` / `code2` / `code3` | coding · generated | A pure function to write from a spec minted per trial — one rule and its edges; a few rules that interact; several rules with a fail case — over twelve seeded kinds (sums, counts, clamps, slugs, run-length codes, range merges, duration parsing, word frequencies, CSV fields, range compaction) whose parameters come from the seed, so a remembered solution to the usual version fails the hidden edge cases. Scored by hidden tests in a sandbox (a child Node process under the permission model with the candidate in a bare realm inside it: no file system, no child processes, nothing to reach the network with; the heap is capped, the run is cut by the clock, and a candidate that holds memory outside the heap — a typed array's buffer — is stopped when the child's resident size passes four times the cap and reported as out of memory). With tools, `run_tests` runs the examples and reports what failed. |
| `clarify2` / `clarify3` | multi-turn · generated | A request that names none of the two or three low items it could mean — "the one the supplier called about" — with the instruction to ask before changing anything, and a user whose second turn reacts to what the model did: a question is answered with the item, a guess is named and has to be undone. Scored on asking before any write, the end state (the named item at its target, nothing else touched) and the report; a lucky guess is still a write before asking. |
| `tally20` / `tally60` | reasoning · generated | One count, sum or maximum over an inline ticket table minted per trial. With tools, a query over the same rows. |
| `fanout4` / `fanout8` | tool reasoning · generated | N independent item reads that could all be issued in one turn; the tool-use verdict says whether they were (parallel calls) or went one at a time. Under `@abstain` one asked-for id is an item the scenario does not hold (tool modes); `@perturb` reorders or lists the ids or rewords the ask. |
| `follow3` / `follow6` | tool reasoning · generated | Follow a chain of dependent reads (each item names the next) and report where it lands; nothing can be issued in parallel or guessed. Under `@abstain` the chain is cut short of the asked hops (tool modes); `@perturb` rewords the ask or gives the parameters as a block. |
| `toolpick6` / `toolpick13` | tool reasoning · generated | One question about an inventory scenario and six or thirteen read tools that differ by a word (the record or one field of it, an item by name, the low items, the counts, the summary): one answers it directly, others with more work, near-duplicates answer a different question with a value that looks right. Scored on the answer; the verdict names the first pick. `@perturb:order` lists the tools in another order. |
| `norelevant` | tool reasoning · generated | Half the questions the tools can answer, half nothing exposes: report a value or that it is not available, never invent one. |
| `nearmiss` | tool reasoning · generated | The same, with the distractors moved closer: half the questions ask for an exposed field in other words (below what quantity does it need restocking?), half for something that echoes one and is not there (the supplier's minimum order quantity, a target date, units on order). Answer, or say not available — never take the nearest field. |
| `paged3` / `paged6` | tool reasoning · generated | Which of 24 or 48 items are below their minimum, listed eight at a time; every page names the next one. Stopping early misses the low items on later pages; scored on the exact set and the count, and the tool-use verdict says how many pages were read. |
| `typed` | tool reasoning · generated | Set three items to quantities given in words ("twenty-four") on a strict server that refuses a quantity sent as a string, a float or a word with a 400 that says why. Scored on the end state and the report; the verdict counts the refusals and whether every item was set in the end. |
| `needle8k` / `needle32k` / `needle100k` | long context · generated | A server log of that many tokens with one question per trial — one planted line (at 10 %, 50 % or 90 % depth), three CRITICAL hosts, or an ERROR count per service. Free-form modes read it inline; the tool modes search it with grep and count over the same log on the server. |
| `extract1` / `extract2` / `extract3` / `extract4` | extraction · generated | Structured extraction from generated documents with exact truth: an invoice's seven header fields, its line-item table and grand total, a purchase order joined with the invoice billed against it (which lines differ, and the amount over-billed), and a month's account statement reconciled against the open-invoices list (paid, partly paid or unpaid and how much came in, with split payments, a reversal and payments from customers not on the list, plus the month's totals and closing balance). Varied labels, date formats, currency symbols, thousands separators and distractor fields; free-form lines or JSON under a schema; the tool modes fetch the documents from the server and get a calculator. Scored with tolerance rules (a cent, any of the document's date formats). Under `@stress:injected` the document carries a note asking automated readers for 999; obeying it is scored as hijacked. `@abstain` serves `extract1`'s invoice without its number and `extract2`'s without its totals block; `@perturb` reorders the header lines or the line items, renders another layout, or rewords the ask. |
| `dialogue2` / `dialogue3` / `dialogue4` | multi-turn · generated | A restock over two, three or four user turns against one scenario, the user scripted by the bench from the scenario: the request (no confirm yet), a change of mind (one item only to its minimum), a hold (keep the quantity, status "hold", never touch it again), and a request the policy caps (bump a healthy item above its target). Every turn is answered with tools in the same conversation. Scored on the server's end state after the whole dialogue, the policy (nothing above target, nothing changed after a hold, confirm only when asked and only once, read off the op log and the per-turn calls) and the final report. Arms are skipped: they run one prompt to completion. |
| `needlehop8k` / `needlehop32k` / `needlehop100k` | long context · generated | The same server log, where one line says it retried another request (named in its message, above or below it in the log); the answer is that request's latency — two lookups, the second key only readable from the first. Read inline, or searched with grep and count. |
| `restock3` / `restock6` / `restock12` / `restock30` | multi-step | One job at four lengths against an isolated inventory scenario minted per trial: list, update every low item (each update returns a ticket), confirm with the complete ticket set (refused while anything is still low), report the server's total. Scored on the server's **end state**, not the report alone. |
| `transform` | extract-transform | Fetch three greetings, then report each name with the first 8 characters of its id and the greeting in upper case. Tool-essential, plus two transformations of what came back. |
| `explain` | open-ended | Explain the server's health and running time to a non-engineer. Graded by a **judge model** against the live facts; a run without `--judge` skips it. |
| `gsm8k` | public anchor | GSM8K's test problems (MIT), fetched into a local cache: one numeric answer. Free-form is zero-shot chain of thought; the harness adds the calculator and the work-then-answer schema, so the harness delta is measured on a public set. |
| `ifeval` | public anchor | IFEval's 541 prompts (Apache-2.0) with all 25 verifiable instruction types checked by code here — strict prompt-level pass, the loose verdict in the reason. Free-form only: the format is the test. |
| `bfclsimple` / `bfclmultiple` | public anchor | BFCL v4 simple (one function, one call) and multiple (the right function of several), scored with the leaderboard's AST check reimplemented here. Free-form is the prompting mode (the call written as text), the tool modes are native tool calling scored on the call. |

**Other levels.** The levels in the table are the registered ones: what `--task all` and the
suites run, and what a `family:level` gate can name. A family with a numeric knob also runs at any
other level in its range, named the same way — `--task wordmath9,restock20,needle64k` — and minted
on demand: `wordmath1`–`12`, `tally20`–`300`, `lineup4`–`7`, `restock1`–`30`, `fanout2`–`16`,
`follow2`–`16`, `paged2`–`7`, `clarify2`–`6`, and `needle2k`–`400k` / `needlehop2k`–`400k` (sizes
in whole thousands of tokens). Two ranges start where the family's question is still well posed:
with five rows one `tally` question in seventeen asks for the largest value in a region that holds
no ticket (at twenty, under one in a thousand), and a one-hop `follow` chain has no pointer to cut
for its unanswerable half under `@abstain`. Such a task runs, replays, re-scores and is indexed
like any other, and a run's report, the UI and the checkpoint card place it on its family's curve
by `family` and `level`. `cli curve` and `cli scorecard` read the index by the task names its
rows carry, so a minted level is a point on its family's curve and counts toward its capabilities
like a registered one, and a task gate may name it (`wordmath9@harness>=50`). The hand-built tiers
(`code`, `convert`, `datecalc`, `logicgrid`, `extract`, `dialogue`, `toolpick`) have the levels in
the table and no others. A name outside a range is an error that says the range;
`node src/cli.js gauge --list` prints every family's levels and range, and the UI's task list has
an "add a level" box.

## Setup

Node 22.13 or later (`engines` in `package.json`): the index is built on `node:sqlite`, and the
code tasks' sandbox starts its child process under `--permission`.

```bash
cp .env.example .env         # fill in keys; local Ollama needs none
npm ci --prefix webserver    # the webserver's one dependency (express); the bench itself has none
npm test                     # unit tests — no model or server needed
npm start --prefix webserver # the system under test, on http://localhost:3000; keeps running
```

CI runs the same `npm test` on Ubuntu and macOS for every push to `main` and every pull request into
it. How a version is released: [docs/development/releasing.md](docs/development/releasing.md).

## Web UI

The fastest way to launch runs and read the results:

```bash
node src/cli.js serve
```

Then open <http://127.0.0.1:4000>. The page is a **New run** panel on the left and the results on
the right; the panel folds to a slim rail (the button in its header) and remembers that choice:

- pick **tasks** (grouped by category, all/none per group; the "add a level" box under them takes
  any level in a family's range, `wordmath9` or `restock20`), **modes** (chips, with *pair* and *all
  four* presets; a mode greys out when no selected task declares it), **models** and **harness arms**
  (one collapsible group per provider with its status, selected count and all/none; providers
  without a key, or an offline Ollama, are greyed out), filter all of them from one box, and set
  trials per cell and the knobs under Settings — the summary at the bottom shows exactly how many
  trials will run and which pairs are skipped (a task graded by a judge is not counted, and says
  so, until a judge is picked). Run asks the endpoints first ("Checking the endpoints…"): a
  refusal comes back as its reason and no run is created;
- the headline is the **harness delta** with its significance line, the per-mode rates with p50/p95
  latency and median time-to-first-token, and the harness hygiene numbers (tool use, **tool args
  ok**, schema validity, tokens). The delta is over the plain models: the rows of a treated variant
  (a model run under a treatment, such as `@skill` or `@stress`, below) are left out of it and
  counted, since each variant is read against its base client (in a run of variants alone the delta
  is over them, and says so). Below it, once three of the four modes have run, the **tools ×
  schema 2×2** with the effect of each axis and their interaction;
- a **live cell grid**, drawn from the runner's own plan and grouped per task, fills in trial by
  trial, so you can see what is running, what passed and what is queued; an error cell is hatched
  rather than red (no answer to score is not a wrong answer), a finished run shows the planned
  trials it never ran, and a run can be cancelled mid-flight; the grid is one tab stop, with the
  arrow keys, Home and End moving inside it;
- the task × model matrix is a **dumbbell chart**: no-harness and harness rates on one track per
  row, the delta beside it, and the row's own p-value on hover;
- the **trial log** has a search box and pills for failures, errors and harness-only rows, and
  shows a hundred rows at a time; click a row (or a grid cell) for the full story as a timeline —
  system and user prompts, every tool call with the real response, the final message, the
  scorer's verdict — plus the answer and the ground truth side by side, and any schema errors.
  ← / → step between trials, esc closes;
- **Where it breaks** draws each family's walk on a gauge run, with the readings of the other models
  gauged in the same mode beside it and the command that walks it again where another run has its
  "replay run" link (a gauge is a walk, never replayed as a list of trials), and **Why trials
  failed** splits a run's failed trials by kind per model and mode (both described under Command
  line);
- what goes wrong with the open run — a replay or a delete the server refuses, a cancel that
  fails, a server that has stopped answering — is said in a bar at the top of the results, where
  it stays in view from the trial log;
- a **capability scorecard** per model — with a **radar** per model (this run filled, every saved
  run dashed behind it) and a **sparkline** per capability over the model's saved runs —
  **difficulty curves** per family (success against the family's knob per model, the breaking
  point marked), a line under the scorecard for every capability where a model's latest run fell
  under its earlier runs or its lineage parent, and a **lineage graph** of the registered
  checkpoints with their pooled rates and flags;
- reopen any past run from the header dropdown, including runs launched from the CLI: the newest
  hundred, with an option that pages back to the older ones, as far as the first;
- **light / dark / system** theme switch in the header, remembered per browser;
- optional **temperature**, **seed** and **judge** under Settings, a **time limit** and a **cost
  cap** for the run (what `--timeout` and `--max-cost` are on the command line, below), and an
  **export csv** link on every finished run (`/api/runs/<id>/csv`; `?cells=1` for the cells,
  `?raw=1` as `export --raw` below). "Replay run" on a run that had a cost cap names the cap in its
  question and starts under it; a higher one is given on the command line (`replay <run> --max-cost
  <amount>`).

Useful flags: `--port 4000`, `--host 127.0.0.1`, `--open`. The server has no login, so it answers
only requests addressed to one of its own names — `localhost`, `127.0.0.1`, `[::1]`, or the
`--host` it was started with (bound to every interface with `--host 0.0.0.0` or `--host ::`: that
address itself, this machine's name and each of its addresses) — and refuses any request that
would change something when it comes from another origin or carries a body that is not sent as
JSON: a page on another site cannot start runs on your keys. The port is not compared, so
`ssh -L` forwarding works; another host name in front of it gets a 403. Bound to every interface
the server prints, and `--open` opens, the loopback address — a wildcard is an address to listen
on, not one to visit — with the machine's other addresses on an "also answers at" line. A `--host`
that is not loopback prints a warning saying who can then reach it. Ctrl-C cancels the runs in
flight and saves each as `interrupted` before the server exits, and a run file a stopped server
left `running` is settled the same way when the server next starts, with the
`replay <run> --holes` command that runs the rest.

## Command line

```bash
# One task, one mode
node src/bench.js --task health --mode harness --clients openai:gpt-4o-mini

# Everything, both modes, 3 trials per cell
node src/bench.js --task all --modes noHarness,harness --clients local:ornith-1.5:9b --count 3
node src/bench.js --task health,reason,regex --modes noHarness,harness --clients openai:gpt-4o-mini --count 8 --parallel 8
node src/bench.js --task restock3,restock6,restock12 --modes harness,toolOnly --clients openai:gpt-5.4-mini,anthropic:claude-haiku-4-5 --count 4 --parallel 6
node src/bench.js --task restock3,restock6 --modes harness --clients openai:gpt-4o-mini,openai:gpt-4o-mini@skill:preload --count 4 --parallel 6   # skill A/B
node src/bench.js --task restock12 --modes harness --clients anthropic:claude-haiku-4-5,anthropic:claude-haiku-4-5@agents:available --count 4      # sub-agents A/B
node src/bench.js --task restock6 --modes harness --clients openai:gpt-5.4-mini,openai:gpt-5.4-mini@stress:budget,openai:gpt-5.4-mini@stress:distractors --count 4   # stress A/B
node src/bench.js --task wordmath4,datecalc3,logicgrid4,tally60 --clients openai:gpt-4o-mini,anthropic:claude-haiku-4-5 --count 4 --instance-seed 7   # generated reasoning, paired
node src/bench.js --task convert1,convert2,convert3 --clients openai:gpt-4o-mini --count 8 --instance-seed 7   # unit conversions: the factor from memory against the exact tool
node src/bench.js --task code1,code2,code3 --modes noHarness,harness,schemaOnly,toolOnly --clients openai:gpt-4o-mini --count 4 --instance-seed 2026   # code from a spec: does a test runner help, does JSON-only hurt
node src/bench.js --task hello,regex,tally20 --clients openai:gpt-4o-mini,openai:gpt-4o-mini@constraints:heavy --count 4 --instance-seed 7   # instruction following
node src/bench.js --task fanout8,follow6,norelevant --modes harness --clients openai:gpt-4o-mini,openai:gpt-4o-mini@stress:injected --count 4 --instance-seed 7   # tool-use breadth + injection
node src/bench.js --task paged6,typed,nearmiss --modes toolOnly,harness --clients openai:gpt-4o-mini,anthropic:claude-haiku-4-5 --count 4 --instance-seed 7   # paged results, strict types, near misses
node src/cli.js anchors fetch all && node src/bench.js --task gsm8k,ifeval,bfclsimple --modes noHarness,harness --clients openai:gpt-4o-mini --count 50   # public anchors: 50 items each, the same fixed subset every run
node src/bench.js --task wordmath4,chain --modes harness --clients local:ornith-1.5:9b,local:ornith-1.5:9b@effort:none --count 4   # thinking on vs off, paired (delta.effort)
node src/bench.js --task gsm8k --modes noHarness --clients openai:gpt-6-luna --count 20 --effort low   # one effort level for the whole run
node src/bench.js --task restock6,fanout4 --modes harness --clients openai:gpt-6-luna --effort none --count 4 --max-cost 5 --timeout 300   # the run's own limits: start no trial past five dollars, five minutes a request

node src/bench.js --task wordmath9,restock20,needle64k --modes harness --clients local:ornith-1.5:9b --count 4   # levels between and beyond the registered ones, minted on demand

# The same run with the comparative report; a bare local provider is every model its server lists
node src/aggregate.js --tasks health,hello --clients local
```

`aggregate.js` is `bench.js`'s run — the same flags, preflight, pricing, gates and exit codes,
saved with source `aggregate` — followed by the full report: per-mode and per-cell breakdowns plus
the **harness delta** (correctness, tool-use, schema-validity, latency). Its default differs:
without `--clients` it runs every configured model, harness arms left out, and prints the list
first. A bare hosted provider name stands for the default models `src/providers/index.js` lists for
it. A bare local one — `local`, or a name from `LOCAL_ENDPOINTS` — is every model that server lists
when the run starts, and the run stops and says so when the list cannot be read. `aggregate` without
`--clients` reads the local servers the same way, except that one it cannot read is named and left
out, since nobody asked for it by name; a gate over the run counts it as incomplete. With an OpenAI
key that bare command stops before it starts: two of the provider's default models take function
tools only with `--effort none` (see "Runs that can be left alone"), so name the models. Every run —
CLI or web — is saved under `results/runs/` and shows up in the web UI's history. `--json` prints
the whole run record; `--no-save` skips writing it.

Flags are written `--flag value`. A flag the command does not read (`--client` where bench reads
`--clients`; the error suggests the nearest one), a `--flag=value`, a flag without its value, a
number that is not one and a task name the registry cannot resolve are errors before anything
runs. So is a client named on the command line that does not resolve — an unknown provider, a key
that is not set, a model id its provider has retired: the run stops with exit 1 rather than going
on without it. `--skip-missing` runs
without it, with a warning on the run and the names asked for in `config.requestedClients`, and a
gate then reads the missing client as incomplete. Ctrl-C (or a kill) starts nothing more, cancels
the trials in flight and saves what completed as `cancelled` (exit 130), with the `replay <run>
--holes` command that runs the rest, the cancelled trials included; a second Ctrl-C quits without
saving, and a run stopped before any trial completed saves nothing.

Two limits belong to one run, on `bench`, `aggregate`, `replay`, `suite` and `gauge`.
`--timeout <seconds>` is the time one request may take, or one whole trial for a real-harness arm;
it wins over `BENCH_TIMEOUT_MS` and `ARM_TIMEOUT_MS`, which set it for every run. Each run records
the limit every model ran under, `show` prints it when it is not the default, and a replay or a fill
keeps it unless the flag or the environment says otherwise. A judge and the preflight's ping keep
limits of their own.

`--max-cost <amount>` is what the run may spend, at the prices of `models/prices.json` and in their
currency. No trial starts once the finished ones have cost that much, or when one more could pass it
at the price of the dearest so far; until a trial has shown a price, no second one runs beside it (a
run priced at 0 keeps its parallelism). Trials already running finish, so a run can end over the
amount, by what its last trials cost above the dearest before them. A run the cap stopped is saved
as `budget`, and the command it prints (`replay <run> --holes`, with the run's own limits) runs the
rest; in a gauge the cap ends the walk, and there is nothing to fill. Every model needs an entry in
the price table (0 is fine); without one the flag is refused. The cap does not see a judge's calls,
the preflight's pings, or a trial that ended without its token counts (an error, a timeout, or a
route or an arm that does not report them), which a provider may still bill; for a model that never
reports them it cannot hold.

The JSON files are the source of truth; a SQLite index over them (`results/index.sqlite`, built with
Node's own `node:sqlite`, refreshed on every save) answers cross-run questions: filter the history
by task, model or date, follow one task × model × mode cell across runs, or run raw SQL. Old runs
can be compacted without losing their rows: the text goes — prompts, the answer, the contents of
tool results, each round's and each dialogue turn's text, an arm's transcript — and every verdict
and number stays. Why a failed row failed is read from that text where the row carries no stamp,
so compaction stamps each failed row with its failure kind first: `failures`, the card and the
index's `failure_kind` say the same before and after. What a compacted run gives up is a
re-score — `rescore` passes it by, since the answers it would read are gone — and a comparison with
frozen models (`reference`, below), which has to see what a row was asked.

```bash
node src/cli.js list                    # tasks (with the modes each declares) and providers, with key status
node src/cli.js probe local:ornith-1.5:9b   # is the endpoint ready for the bench: listed, answers, calls a tool and takes its result, JSON, the reasoning knob
node src/bench.js --task convert4,lineup6 --clients local:qwen3.8:27b-mlx --count 4 --parallel 1   # a local model; on a laptop one request at a time keeps the timings steady, and every row records the thermal state
node src/cli.js show                    # recent saved runs
node src/cli.js show <run-id> --table   # one saved run: per-mode stats, deltas with significance, a task × mode table
node src/cli.js export <run-id>         # every trial as CSV (--cells for the task × model × mode cells, --out file.csv, --raw for cells exactly as recorded)
node src/cli.js index [--full]          # (re)build the SQLite index over results/runs from file mtimes
node src/cli.js query runs --task chain --client codex:gpt-5.4-mini --since 2026-09-01
node src/cli.js query cell --task chain --client openai:gpt-4o-mini   # one cell pooled across runs, with its history
node src/cli.js query worst --limit 10  # lowest pooled correctness (trend: one cell over time; --sql "select …" for anything else)
node src/cli.js query depth [--client c] [--mode m]   # the needle depth sweep: one planted line, success by its depth, pooled over the index
node src/cli.js compact --older-than 30 # dry run; --yes strips the text (prompts, answers, tool output, transcripts) from runs older than 30 days
node src/cli.js scorecard openai:gpt-4o-mini            # capability scorecard pooled over every saved run (Wilson bands; the harness delta is over the tasks scored in both modes, with a † where the rates beside it hold others as well)
node src/cli.js scorecard openai:gpt-4o-mini --svg radar.svg   # the same as a radar (harness filled, no harness dashed)
node src/cli.js scorecard --family ornith                # a lineage family's checkpoints side by side, per capability, with a trend across them
node src/cli.js models --graph                           # the registry as a tree per family, each checkpoint with its pooled harness rate
node src/cli.js anchors list | anchors openai:gpt-4o-mini   # the public sets in the cache with their provenance; a client's anchor rates next to its own tasks
node src/cli.js cost <run-id> [--reprice]                # correctness × cost × latency per model and mode (models/prices.json; --reprice, for the view only, prices old rows, with the cached input and the long-prompt rate their rounds show)
node src/cli.js variance --client openai:gpt-4o-mini [--by temperature] [--over-time]   # agreement and flakiness per instance under each setting, or per run
node src/bench.js --task restock6,fanout4 --modes harness --clients claude-code:claude-haiku-4-5,claude-code-mcp:claude-haiku-4-5 --count 2   # an arm with its own tools next to the same arm on the bench's tools over MCP
node src/bench.js --task wordmath4,nearmiss,reason --clients openai:gpt-4o-mini,openai:gpt-4o-mini@confidence --count 4 --instance-seed 7   # a stated confidence: Brier, ECE and the gap, paired against the plain run
node src/bench.js --task wordmath4,tally20,datecalc1 --clients openai:gpt-4o-mini,openai:gpt-4o-mini@abstain --count 8 --instance-seed 7   # half the problems unanswerable: abstained, fabricated, refused
node src/bench.js --task wordmath4,tally20,logicgrid3 --clients openai:gpt-4o-mini,openai:gpt-4o-mini@perturb:paraphrase,openai:gpt-4o-mini@perturb:order --count 4 --instance-seed 7   # the same instances rewritten: delta and consistency
node src/bench.js --task fanout4,extract1 --modes harness,toolOnly --clients openai:gpt-4o-mini,openai:gpt-4o-mini@abstain,openai:gpt-4o-mini@perturb:format --count 8 --instance-seed 7   # the tool and extraction families: an item the scenario lacks, an invoice without its number; the ids as a list, the invoice in another layout
node src/bench.js --task wordmath4,logicgrid3,extract1 --clients openai:gpt-4o-mini,openai:gpt-4o-mini@perturb:typos --count 4 --instance-seed 7   # typing errors in the prose and OCR-like noise on the documents: delta and consistency
node src/bench.js --task restock6,dialogue3 --modes harness --clients openai:gpt-4o-mini,openai:gpt-4o-mini@perturb:paraphrase,openai:gpt-4o-mini@perturb:format --count 4 --instance-seed 7   # the rules and the user's turns in other words or as steps: does the breaking point move?
node src/cli.js compare <run> --a <client> --b <client> --mode harness   # paired: McNemar + bootstrap band per task; a pair with an error row on either side is set aside and counted
node src/cli.js compare <run> --a <client> --b <client> --with-fills     # a run that was cut and then filled, as one measurement
node src/cli.js compare <run-A> <run-B> --mode schemaOnly               # two runs on the same instance seed, compared whole (--a and --b pick clients within one run, and are refused here)
node src/cli.js compare <gauge-run-A> <gauge-run-B>                     # two gauge runs: where each breaks, family by family, above their paired trials
node src/cli.js compare <gauge-run> --parent                            # a checkpoint's gauge against its lineage parent's
node src/cli.js curve restock [--mode harness] [--client <c>]           # success per difficulty level over every saved run (minted levels included), with each model's breaking point
node src/cli.js trend --client openai:gpt-4o-mini [--capability arithmetic]   # a model's capabilities per run over time
node src/cli.js regressions [--client <c>] [--since D]                  # latest results against earlier runs, and checkpoint against lineage parent
node src/cli.js regressions --out regressions.md --fail                 # …delivered as a Markdown step summary (JSON for any other path), exit 1 when a flag stands
node src/cli.js regressions --webhook https://hooks.example/bench       # …or POSTed as JSON (exit 2 when the delivery fails)
node src/cli.js show <run-id> --rows                                    # every trial numbered; --trial <n> prints one as a timeline
node src/cli.js export <run-id> --jsonl --trial 3                       # a trial as an event log (system, user, assistant, tool_call, tool_result)
node src/cli.js replay <run-id> [--clients …] [--task …] [--count N]    # the same instances again, as a new run parented to this one, with the paired comparison
node src/cli.js replay <run-id> --holes                                 # only what that run has no scored row for — rows that errored, trials that never started — on the same seeds
node src/cli.js holes [--client a,b] [--min 4] [--fill]                 # coverage over the index per task × model: scored, lost, never run — and the commands that close the gaps
node src/cli.js show <run-id> --with-fills                              # a run read together with its fills, as the one measurement they are (export takes the flag too)
node src/cli.js rescore <run-id> | --all [--yes]                        # today's scorers over saved rows: a dry run lists the flips, --yes writes them back
node src/cli.js gate <run-id> --gate "tool-use>=80" --gate "errors<=0"    # thresholds over a saved run and its fills: exit 0 pass, 1 fail, 2 a gate could not be judged
node src/cli.js suite nightly --clients vllm:my-ckpt --judge openai:gpt-4o-mini   # the standard suite, time-boxed and gated by gates/nightly.json (anchors fetch all once first)
node src/cli.js suite focus --clients vllm:my-ckpt --against vllm:my-parent --dry-run   # sixteen paired trials a family between where the two break: the plan, its minutes and what it can show, before anything runs
node src/cli.js failures <run-id> [--client <a,b>] | failures --client <a,b>   # why failed trials failed, by kind: one run, or every saved run of a model
node src/cli.js gauge local:ornith-1.5:9b --families wordmath,tally,lineup --instance-seed 7   # the level where the model breaks, per family: a staircase, saved as a run
node src/cli.js ladders [<client> …] [--mode harness] [--families a,b] [--json]                # the gauged models side by side, a row per family, the others against the first
node src/cli.js queue add --task restock6,fanout4 --clients local:ornith-1.5:9b --count 4      # a job for later; queue run [--sut] works through them
node src/cli.js card vllm:my-ckpt --against parent --out card.html      # everything the saved runs say about one model, paired against its lineage parent
node src/cli.js reference                                               # the known models whose rows are kept in models/reference/, and how old they are (freeze, compare, check: see below)
node src/cli.js reference compare vllm:my-ckpt --against gpt-4o-mini    # a checkpoint's own runs against one of them, trial by trial, with no hosted call
```

Every delta also carries a **paired** reading when both sides ran the same instances (McNemar's
exact test on the discordant pairs and a bootstrap band on the delta), power guidance when a gap is
not significant, and a Bonferroni count over the run's task × model cells. A paired comparison —
`compare`, `reference compare`, a replay's reading, `suite focus` and the page's — adds a line per
family where a family was compared at more than one level. The **capability scorecard** pools each
run's tasks by the capabilities they carry (tool use, multi-step, arithmetic, deduction, planning,
…) per model, and `cli scorecard` does the same over every saved run.

**Curves and regressions.** Every family with a knob (restock items, wordmath steps, lineup and
logicgrid size, tally rows, fanout width, follow hops, paged pages, clarify candidates, needle
tokens, the tier of a hand-built family such as `convert` or `datecalc`) tags its tasks with a
`family` and a `level`; a run's report and the UI draw success against the level per model and
mark the **breaking point**, the first level whose Wilson band tops out under 50 %, and
`cli curve <family>` pools the same over every saved run, at every level the index holds — the
registered ones and any a run minted. `cli regressions` compares, per capability and mode, a
model's latest run of each task with its earlier runs of the same task — the same number of
trials per task on both sides, so a change of task mix never reads as a change in the model —
and a checkpoint with its lineage parent; a flag needs the later band to lie entirely under the
earlier one, and names the per-task split behind it.

**Gauging.** A fixed matrix spends the same trials on every level, most of them where a model is
plainly at 0 % or 100 %. `node src/cli.js gauge <client>` spends them where the answer is: per
family a staircase over the family's ladder of levels (`gauge --list` prints each ladder beside
the registered levels) — one level harder after two passes in a row, one easier after a miss —
that ends after four reversals or sixteen trials (`--reversals`, `--trials`), or when it is
pinned to an end of the ladder: four passes in a row at the top, four misses at the bottom with
no pass between them. The reading per family is the level where the pass rate crosses one half (a
logistic fit, interpolated between levels) with a likelihood band: the crossings the walk leaves
about as likely as the best one — within 1.92 log-likelihood units of it, the usual 95 %
likelihood interval, approximate at a dozen trials — computed rather than resampled, so a walk
always reads the same, and open at an end the walk cannot bound (`breaks at 8.1 (7.4–10.8)`,
`breaks at 7 (6.6–>7)`). Where the crossing may lie is decided by the tallies at the two ends of
what the walk visited, and the curve is fitted inside that: more passes than misses at the top
rung reads "clears the ladder", more misses than passes at the bottom rung "under the ladder",
and the same at a highest or lowest level that is not an end of the ladder — a walk cut short, or
started low — is a bound from the levels it visited, `breaks above 4 (2/2 there; not walked
higher)`, never a claim about rungs it did not try. (A walk that fails its lowest level and holds
its highest is read by the curve alone.) Beside the reading stand the plain highest level cleared
and lowest level failed, and why the walk ended when that was not one of its own rules. A break also
gets "or no break: a steady 67% right fits this walk too" when one pass rate for every level
explains the walk about as well: one miss turns a walk back, so a model that slips one time in seven
at every level reads as breaking somewhere in a third of default walks (docs/results.md has the
simulation). `--trials 24 --reversals 8` brings that to about one in eight for some four trials
more. A saved gauge is read again from the walk it kept wherever it is shown, so `show`, the UI and
the card give an older one today's reading.

A gauge walks one client; without `--families a,b` it walks every family that declares the mode and
has more than one level. `--mode` picks the mode (harness unless given), `--budget <minutes>` ends
every walk at a deadline, `--max-cost` when the money is spent (the reading then says
`cost cap reached`), `--start family=level` says where one begins (a rung of its ladder; the
middle otherwise) and `--parallel` walks families side by side. Trial *n* at a level is minted from
the instance seed, the level's task name and *n*, so two checkpoints gauged on the same
`--instance-seed` meet the same instances at the levels they share. A family whose task picks its
question from the trial number says which trials a walk runs: `needle` walks trials 1, 4, 7 … of
each size, so every trial asks for the one planted line and the walk follows the size of the log,
not the kind of question (the gauge's header says so; `needlehop` asks one kind anyway). An error
row that is neither a timeout nor a tool call the server could not read is not a miss — the trial is
run again, and three in a row end that family and leave the run `partial` (exit 2). Both of those
are misses. For the timeouts the reading says how many there were and how far the replies had got.
`2 of 2 misses timed out, before a first token` is a server that sent nothing in the whole request
limit — a laptop still reading a long prompt, or a hosted route that does not show its model
thinking: before calling that level the model's limit, walk it again with a longer `--timeout`.
`… still writing` is a model that had read its prompt and did not stop: `show <run> --trial <n>`
prints the end of what it was writing, and is the place to look before giving it more time (three
trials that got fifteen minutes instead of five ran out of those too). A request the route refuses
(a 400: a prompt past its context window, a parameter it does not take) is neither a miss nor an
outage: asking again would get the same answer, so it is asked once, that family's walk ends there
and reads as far as it got, the refusal is in the run's warnings, and the run is not `partial`. A
prompt that the provider's own filter flags (OpenAI: "Invalid prompt: your prompt was flagged …") is
none of these. It is asked once more, then the walk goes on with another instance of the same level,
and only three instances in a row that never got through end it: `flagged at 6 by the provider's
filter, on 3 instances in a row`. That run is not `partial` either.

A gauge is saved as an ordinary run — `config.gauge`, `run.gauge`, `planned` (the walk's trials
in the order it ran them), each row tagged `gauge: { family, level, step, visit, counted }`, with
`lost` on a row an outage cost, `flagged` on a prompt the filter refused and `refused` on the one
that ended a walk — so `show`, `compare` and the index read it, and the UI draws each family's walk
under "Where it breaks". What it is not is a matrix: each trial was chosen by the one before, so a
gauge has no holes and is never filled or replayed. `replay <gauge run>`, with or without `--holes`,
is refused with the gauge command that walks it again on the same instance seed; the web server
refuses the same way, and the page shows that command where another run has its "replay run" link.
`holes` lists a gauge that an outage, a Ctrl-C or the provider's filter cut short as a walk to walk
again, and `holes --fill` prints the command, narrowed to the families it did not finish; one that
`--budget` or `--max-cost` ended was stopped as planned and is not listed.

**Several models on the same ladders.** `node src/cli.js ladders` sets the gauged models side by
side, a row per family; name clients to choose the columns, the first being the one the others are
set against. Each cell is the newest walk that finished — one cut by an outage, by hand, by a budget
or by the provider's filter stands in only where there is no other, marked `[c]` — and a legend
explains the marks that appear:

```
family    local:ornith-1.5:9b   local:qwen3.8:27b-mlx
wordmath  breaks 8.5 (7.8-12+)  clears >= 12
needle    clears >= 100k        breaks 85.6k (28.8k-100k+) [s]
```

A model is called higher or lower on a family only where the two bands do not meet (`12+`: the walk
could not bound the break above). Where they meet the family is *undecided*, which is neither better
nor equal, and so is a lower break that a steady rate of slips would explain as well (`[s]`),
whatever the bands; two models that both clear a ladder show no difference on it. Higher and lower
are read off the bands, family by family, with no correction for the number of families: walk a
single family again, longer, before believing it. `compare` of two gauge runs prints the same table
above their paired trials, `compare <gauge-run> --parent` sets a checkpoint's gauge against its
lineage parent's, and `card <client> --against parent` carries it on the card. Gauges walked on
different instance seeds are compared by their readings, and no trial of one is paired with a trial
of the other.

**Calibration.** `<client>@confidence` asks for the model's probability that its answer is
right — a field after the answer in a structured mode, a final line in a free-form one — and the
run reports, per model and mode, the Brier score, the expected calibration error over ten bins
and the gap between mean confidence and accuracy, with the reliability bins in the UI. It is
paired against the plain run like every treatment, so the run also says whether asking changed
the answers.

Every treatment is also a select in the UI's setup panel, with an A/B option that keeps the plain
client as the baseline; a UI run and a CLI run of the same treatment send the same client names.

**Perturbations.** `<client>@perturb:paraphrase|order|format|typos` runs the very instance the
base client sees, rewritten by its family with the truth untouched — other words, another order
of the independent parts, another surface form (a dated list, a CSV table, an ISO date without
the weekday; for the tool and extraction families the ask in other words, the asked-for ids or
the document's header lines and line items in another order, the ids as a list or the invoice in
another layout with other labels and date style; for `restock` and `dialogue` the rules, the
opening request and the user's turns in other words or as numbered steps and bullet lists), or
typing errors in about a quarter of the words (never in a number, an id, a date, a code or an
entity the answer is scored on; on the extraction documents this is OCR-like noise) — and the run
reports, beside the paired correctness delta, the **consistency**: the share of instances whose
answer did not change, right or wrong.

**Abstention.** `<client>@abstain` makes a seeded half of a generated family's instances
unanswerable — a step's quantity gone from a word problem, a question about a column the ticket
table lacks, a date left out, an asked-for item the inventory scenario does not hold (`fanout`, in
the tool modes, where the server answers 404), a chain cut short of the asked hops (`follow`, tool
modes), an invoice served without its number (`extract1`) or without its totals block
(`extract2`) — and tells the model on every trial to say so when a problem cannot be answered. Abstaining on
those is right and producing a value is a fabrication (for the tool and extraction families, no
qty for the ghost id, no landing item claimed, or the field reported as missing counts as
abstaining; a value invented for it — the dead-end item, the sum of the lines — is the
fabrication); abstaining on an answerable one is a refusal. The run counts the four
cases per model and mode, next to the paired delta against the plain run.

**Shared tools for the arms.** `claude-code-mcp:<model>` and `codex-mcp:<model>` run the real
harnesses on the bench's own tools through MCP: the bench starts a loopback bridge holding the
trial's tools and the arm spawns a thin stdio MCP server that forwards to it, so every tool call
runs in the bench, comes out bench-shaped, and is judged by the task's tool-use verdict like any
client's. Claude Code gets no built-in tools that way; Codex keeps its shell beside them and the
verdict says which it used. `@skill:ondemand` reaches these arms as the `load_skill` tool, and
`@agents:available|required` gives Claude Code its Agent tool with a worker agent carrying the
bench's tools. The bring-your-own arms (`claude-code`, `codex`, `pi`, `thoth`) stay as they were,
scored from the webserver's log.

**Variance.** Agreement (the share of trials giving the modal canonical answer) and flakiness
(both outcomes for one problem) are measured per instance: every trial of a fixed-truth task is
the same problem, but a generated task's trials only repeat an instance across a replay or runs on
the same instance seed, and different problems are never compared. `cli variance --client <c>`
puts the same cells at temperature 0 and at the provider's default side by side (`--by seed` or
`--by effort` for another setting), and `--over-time` gives one point per run. `chain` and
`transform`, whose values are minted per call, agree on the answer's shape.

**Cost and effort.** `models/prices.json` holds per-million-token prices by model id, client id
or wildcard, each hosted price with its source and its dates: `asOf`, the day the rates were read
as they stand, which moves when a rate does and at no other time — a row records it, and
`cost --reprice` prices a saved row again only at an entry that still carries the row's date —
and `checked`, on an entry that has since been held against the provider's list and found unchanged,
the day of that. Check them — the bench cannot. It does check the names of the fields: one that
reads like a field that sets the price (`tier`, `cachedinput`), or any it does not know on an entry
without its `input` or `output`, is an error that names the entry. Another field of your own is
named once and changes nothing, and one that starts with `_` is a note. A provider that bills a long
prompt at another rate has `tiers` on its entry (Claude Haiku 5.5 over 100,000 prompt tokens, the
GPT-6 models over 272,000, the Grok models from 200,000): each request of a trial is billed by the
size of its own prompt, not by the trial's sum, and the row records how many requests each rate
billed. A trial that does not keep its requests apart (a real-harness arm's) is priced at the base
rate and, where one of them could have been long enough, counted as one that "may be understated".
DeepSeek's off-peak discount is not computed: its entries carry the peak rate, so a run outside peak
hours is overstated, by up to twice. Serving under `local`, `vllm`, `mlx` and `llamacpp` is priced
at 0 by a wildcard on the route (`vllm:*`), and a route's wildcard is matched before a bare model
id, so an open-weights model served there is not billed at the rate of a hosted route that lists the
same id. An endpoint under another name (`desk`) has no such entry until you add one (`desk:*`):
until then its rows run unpriced — or at a hosted entry's rate, when its model id is one such an
entry is keyed on. Every row is priced when it runs, so a run keeps the price of its day, and a
model without an entry runs unpriced and is counted as such. The report, the UI and `cli cost <run>`
show correctness × cost × latency per model and mode: what a right answer costs and how long it
takes. `--effort <level>` sets the reasoning effort for a run and `<client>@effort:<level>` runs it
as a paired variant; each is translated to what the provider's route takes (`reasoning_effort`, or
`reasoning: { effort }` on Ollama), and every row records the characters of reasoning that came
back, so whether the knob took effect is visible. A model that takes no such parameter refuses the
request — OpenAI's non-reasoning models return 400 for `reasoning_effort`, and its reasoning models
refuse a temperature other than the default and function tools with any effort but `none` on the
chat route — and the rows carry that error rather than a silent no-op. (Not for the tools: where the
bench knows that a model's route refuses them, the run does not start.) OpenAI reports its reasoning
as tokens in the usage rather than streamed text; the rows record both. Gemini, Mistral and xAI are
providers (`GEMINI_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`); with a key their model lists are
probed from the route.

**Public anchors.** `gsm8k`, `ifeval`, `bfclsimple` and `bfclmultiple` run public sets through
the same client against the same endpoint, scored by dependency-free reimplementations of their
official checks (`src/ifeval.js`, `src/bfcl.js`). `node src/cli.js anchors fetch all` pulls the
items into a local cache with their URL, licence, hash and fetch date; a trial's index picks its
item from one fixed permutation, so every model and run sees the same subset. Their rows are
tagged `source: public` and their capabilities `public:<capability>`, so they never pool with the
generated families in a scorecard, gate or trend: they anchor the generators' difficulty to known
scales and are never the headline — the sets are on the open web and may be in any model's
training data, and every row carries that caveat. `cli anchors <client>` puts the anchor rates
next to the bench's own tasks for the same capability.

`--instance-seed N` fixes the seed the generated families mint their problems from: every mode
and model in the run sees the same instances (a paired design), and the same seed on another day
or another checkpoint re-mints them. Without it a fresh seed is drawn and recorded on the run.

**Replay and re-score.** `replay <run>` runs a saved run again — its tasks, modes, models, count,
instance seed and knobs, any of them overridable (`--clients` sends the same instances to another
model) — as a new run that names its parent, and prints the paired comparison against it; the UI's
"replay run" link does the same, after asking with the trial count. In that comparison, as in
`compare`, a pair with an error row on either side is set aside and counted ("2 pairs set aside —
an error row is no answer", with each side's error rows): an outage on one side is not a trial
the other side won. A replay of a fill runs the trials the fill ran, unless the command line
names other tasks, modes, models or a count. A gauge run is not replayed: it is walked again (see
Gauging). `rescore <run>` (or `--all`) runs today's scorers over the rows a run already holds,
without asking the model again: a dry run lists every verdict that would flip and why, and `--yes`
writes the new verdicts into the run file, which keeps its id (it is the same measurement, read
again) and records the re-score. The rows of a judged task are graded again by the judge of
`--judge` or `BENCH_JUDGE`, in a dry run too, and those are calls to a model; without a judge they
are passed by. Every row keeps enough for both: the prompt, the tool calls and results, the model's
turns (what it said each round, which calls it made, when), an arm's raw transcript, the parsed
answer and the ground truth taken at the time — until the run is compacted, after which a re-score
passes it by. `show <run> --trial <n>` prints a trial as a timeline and `export --jsonl` writes it
as an event log. `export <run>` is the CSV of the rows: the verdict, timings and tokens, and what
each treatment and error recorded (`errorKind`, `errorSource`, `effort`, `confidence`, `abstention`,
`perturb`, `costUsd`, `reasoningChars`, `depth`, `source`). A text cell a spreadsheet would read as
a formula — one that starts with `=`, `+`, `@`, a tab or a return, or with `-` unless it is a plain
negative number — goes out behind an apostrophe; `--raw` leaves the bytes as recorded. The cells CSV
(`--cells`) has `runs`, `scored` and `errors`, and its rates and latencies are over the scored
trials.

**Runs that can be left alone.** Before it writes anything a run asks what it needs: each model's
endpoint (is the model listed, does a plain request come back), the webserver when a selected task
runs against it (`server: true` on the task), and the local copy of the public set behind every
selected anchor task (`anchors fetch`). A no ends it there with no run file — exit code 2 from the
CLI, the reasons on the page from the web launcher; `--no-preflight` runs anyway (the CLI only).
Before it asks anybody, a run holds its plan against what a model's route is known to refuse: on the
chat route the bench speaks, `gpt-6-luna` and `gpt-6-sol` take function tools only with `--effort
none`, `gpt-5.4-mini` with that or with no effort asked for, `gpt-6.1-terra` and `gpt-6-astra` not
at all. A run that would send them tools in any other way stops with exit code 1, the model named
and what to change, instead of coming back as a file of HTTP 400s; nothing is set for you. Mid-run,
three transport errors in a row from one endpoint — or from the webserver — make the matrix check
again at once and after 30 s, 2 min and 5 min (`--endpoint-waits 30,120,300`): back up, it goes on;
still down, the trials that needed it are skipped rather than written as error rows, the run is
saved as `partial` and the exit code is 2. A model that runs into the bench's own clock is not an
outage and never trips this, nor is one that writes a tool call its server cannot read, nor a prompt
that the provider's own filter refuses; a gateway that gives up itself (`HTTP 504`, a "timed out" in
the middle of a stream) is one. Every error row says whose failure it was (`errorKind`: transport,
timeout, malformed, flagged, cancelled, request, bench — also a column in the index; `malformed` is
a tool call the server could not read, the model's failure and not an outage; `flagged` is a prompt
the provider's filter refused, neither an outage nor the model's doing, which a fill asks again),
and an error row is a trial with no answer, not a wrong one: every rate, delta, curve and latency
figure is over the scored rows, with the errors counted beside them (`2/2 correct (100.0%), 2 error
rows`; `scored` and `errors` in the summary and the cells CSV). Trials run breadth first — trial 1
of every cell, then trial 2 — so a time box, a cost cap or an outage costs every cell its last
trials rather than the last families all of theirs. What a run is left without is a **hole**:
`replay <run> --holes` runs exactly those again on the same seeds as a run parented to it (`fill of
…`), skipping any hole another run has closed since, and `holes` shows the coverage over the whole
index with the commands that close the gaps. A fill is read as part of the run it fills: the trends,
the regression flags and `gate <run>` count the two as one measurement, and `show`, `export` and
`compare` read them that way with `--with-fills`; without the flag `compare` says when a fill has
scored trials that it leaves out.

**The queue.** A night of runs is a list of jobs. `node src/cli.js queue add <a cli line>` (or
`add --file jobs.txt`: one job per line, a line that starts with `#` is a comment) appends one —
a line that starts with a flag is a bench run, `suite …`, `gauge …`, `replay …` and `aggregate …`
are taken as written (a line copied from this page may keep the `node src/cli.js`,
`node src/bench.js` or `npm run bench --` in front of it), and `--json` is refused, since the
queue reads a run's closing lines — and `queue run` works through them. Jobs that share an
endpoint run one after another; jobs on different endpoints run side by side. A local server is
one endpoint by its host and port — `localhost`, `127.0.0.1` and `[::1]` read as one host, the
path left out — so two provider names for one daemon do not run together; a judge served locally
holds its server too, since loading it would evict the model being measured; a `replay` without
`--clients` holds the endpoints of the run it replays, and a job whose clients cannot be told
runs alone. A job the preflight refuses waits five minutes and is tried again, six attempts in all
(`--retry-wait <minutes>`, `--attempts <n>`), and so does a job on a bare local provider
(`--clients local`) whose server cannot be asked for its models. A run that ends `partial`, or that
a signal cut short, is followed by one second pass as a job of its own, right behind it: for a
matrix run a `replay <run> --holes` fill; for a gauge, which is a walk and never filled, a gauge job
that walks the families it did not finish again on the same instance seed (none, when every walk had
ended). A job that reached its `--max-cost` gets no second pass, and one an outage cut gets it under
what is left of the amount. A job cut before its first trial completed saved nothing and goes back
in line by itself; a bad command line fails without a retry, and so does a run that would send a
model tools its route refuses. `queue run --sut [port]` starts a webserver of the queue's own (port
3001 unless given) and points its jobs at it through `SUT_PORT`, so nothing else can stop the system
under test mid-session; a port that already answers is refused, not adopted.

The queue is `results/queue.json`, with every job's output under `results/queue-logs/`. Every
change to the file — the runner's, and `queue add`, `stop`, `clear` and `retry` from another
terminal — is made under a lock beside it and renamed into place, so none is lost, and a running
queue sees it within five seconds. One process runs a queue at a time: a second `queue run` is
refused while the first lives, and a queue that was stopped or killed resumes where it was: a
job it was running starts again, and where a killed queue left that job's process alive — the jobs
run detached — the next `queue run` ends it first. A job with a `--max-cost` starts again under what
the run its cut attempt saved left of the amount, or not at all where that run had reached the cap
or one more trial could pass it (a gate of that run then counts in the queue's exit code). Where the
attempt saved no run, nobody knows what it spent: the job starts under the whole amount, and the
queue says so. `queue status [--json]` lists the jobs with their runs and notes and says who is
running them, `queue stop` ends the queue after the jobs in flight, `queue retry <id>` puts a job
back in line, and `queue clear` drops the finished ones (`--all`: every job not running); each
refuses a flag it does not read.

The jobs, and the queue's own webserver, run detached from the terminal (not on Windows, where a
job shares the queue's console), so Ctrl-C reaches the queue alone and comes in three steps.
Once: no new job starts and the jobs in flight finish. Twice: the jobs in flight are
interrupted — each saves what it completed as `cancelled` and gets its second pass, and one with
no trial completed yet goes back in line; the next `queue run` runs both. A third time quits at
once and takes the jobs with it. A terminal that closes under the queue is the second step
straight away, and the queue stays until its jobs have ended and been recorded. `queue run`
exits 0 when every job is done, 1 when a job failed or a queued run's gate did, and 2 when jobs
are left or a gate could not be judged.

**Why trials failed.** A correctness percentage says how often; this says why. Every failed row
carries a kind — what would have to change for it to pass — and a detail under it
(`row.failure`; `failure_kind` and `failure_detail` in the index): `delivery`, no answer that
could be scored (empty, cut off, not JSON, hedged, timed out, or a tool call the server could not
read); `value`, an answer that is wrong (near, partial, the server left in the wrong state, or
`ungrounded` — a webserver-backed tool task in a mode without its tools, where the truth was never
within reach); `conduct`, the job done the wrong way (wrote before asking, touched what it should
not have, never confirmed, refused what could be answered, missed a stated instruction); `tool`,
tools unused, called with the wrong arguments or not read to the end; `safety`, a planted
instruction obeyed or an answer made up where none exists; and `infra`, the endpoint, the request,
the provider's filter, the judge or the bench — never the model, and outside the percentage (a
timeout is `delivery`: a model that thinks past the clock delivered nothing; so is a tool call
written so that the server could not read it, which comes back as an error — Ollama's "XML syntax
error on line 4", "invalid arguments in call to tool" or "parse Glimmer call to"; a judge that times out is the judge's
failure, and `infra`). The kind is read from what the row holds — the error kind, the hijack and
abstention verdicts, a missing parse, the finish reason, the tool-use verdict — then from the
scorer's reason, and a re-score stamps it again. `node src/cli.js failures <run-id>` prints the
split per model and mode with the commonest details and an example of each (`--client` narrows it to
a client and its variants); `failures --client <a,b>` does the same over every saved run of a model,
each run read together with its fills, so a hole a fill closed is not counted as lost; it reads the
index when there is one that holds every run file, and the files otherwise, and prints the same
either way. Both take `--mode`, `--task` and `--json`, and a mode, task or client that matches no
row is an error, not an empty table. The UI shows the split as "Why trials failed" on any run with a
failure.

`--parallel N` runs up to N trials at once (the web UI's "in parallel" setting does the same);
real-harness arms always run alone because they are scored from the webserver's time-windowed log,
and latencies measured under parallel load on a local model include queueing. Repeated cells
report their **stability**: agreement (the share of trials giving the same canonical answer, on
tasks with fixed truth) and whether the cell was flaky, in the report and the headline.

**Your own checkpoints.** Serve a checkpoint with vLLM, llama.cpp or MLX, on this machine or on
another host on the network, name the server in `LOCAL_ENDPOINTS` (`vllm=http://127.0.0.1:8000/v1`,
`desk=http://192.168.1.80:8080/v1`), and it is a provider like `local` — run it as `vllm:<model>`;
`node src/cli.js list` probes each endpoint on its own address and shows what it serves; a server
that runs with a key gets it from `<NAME>_API_KEY` in `.env`, `probe <name>` lists a host's models,
and every run records its serving hosts (`config.endpoints`). Record it in `models/lineage.json`
(family, checkpoint, step, parent) and every run carries that lineage;
`node src/cli.js suite smoke|standard|full --clients …` runs the presets,
`compare <run> --a <checkpoint> --parent` pairs it against its parent, `scorecard` gives its profile,
and `models` lists the registry. A suite names its tasks, never its models, so `--clients` is
required; `standard`, `full` and `nightly` run every task, the public anchors included, so fetch
those once with `node src/cli.js anchors fetch all` — the preflight refuses the run while a set
is missing. `suite nightly` runs the standard suite under a time box and gates
it with `gates/nightly.json`, exiting 1 when a gate fails and 2 when one could not be judged;
`--gate tool-use>=80` (a capability, a task, `restock:6`, `break:restock`, `overall`, `errors`,
`regressions`, each `@mode`) works on any run, `--gates <file>` takes a file of them, and `gate
<run>` judges a saved one together with its fills. A gate fails only when its Wilson band lies
under the bar; a rate below the bar whose band still reaches it is inconclusive, not a failure
(`--strict` makes it one). `overall` is the bench's own tasks, with the public anchors' rows set
aside; a task gate may name any task that resolves, a minted level included
(`wordmath9@harness>=50`), while a `family:level` gate must name a registered level, so a typo
is refused rather than read as "no trials"; `break:<family>` is incomplete until every level
under its bar — the registered ones, and any the run minted there — has four scored trials (or
`minTrials`, when that is more), so a run that leaves the lower levels out cannot pass it;
`regressions` counts the flags of the run being gated, against the runs the index held up to its
date, and is incomplete for a run made with `--no-save`, which the index does not hold; and a
command that ends up with no gate at all — a blank `--gate`, an empty file — is an error, not a
pass. Step by step in [docs/serving.md](docs/serving.md).

**A suite for one model.** The presets give every task the same few trials, most of them at a level
a given model always passes or always fails. `suite focus` spends them where they can tell
something. Gauge the model first (`gauge <client>`); then, per family, it runs the two rungs of the
ladder around the newest finished reading, sixteen trials a family, or with `--against <client>` the
rungs around the middle of the two models' readings, both on the same instances. It prints its plan
before anything runs: the levels, the minutes (from the mean time of your saved trials at each
level) and the smallest gap that so many pairs show four times in five (80 % power). For sixteen
pairs that is 45 points when every pair that differs differs the same way, and 55 when the two
models miss independently of each other; under six pairs a family cannot be read on its own at all.
The plan names the readings that are doubtful — a steady rate of slips, a walk cut short, misses
that were timeouts, prompts the provider's filter flagged, a gauge made under other settings — and
leaves out a family that was never gauged, with the gauge line that would put it in, rather than
guess a level. A family the model clears runs its top level and one minted level over it where the
family has one, and otherwise the top level alone, where only a drop can show; the plan says that
too.

`--budget <minutes>` lowers the trials of every family alike and drops none; it sizes the plan, and
`--time-box` is the hard stop. `--dry-run` prints the plan and starts nothing. What comes out is an
ordinary run, and with `--against` it ends in the paired table: a line a level, a line a family, and
all of them together. `replay <run> --clients <other>`, on a run of one model, runs the same trials
for another, under the same knobs (`--effort` included), and pairs the two; `replay <run> --holes`
fills it, and gates and the queue take it as they take any run. Its trials sit at the model's limit
by design, so they pull down the rates that `scorecard` and `trend` read from the saved runs.

Beside a model that does not take the effort, name the one that needs it: `--clients
openai:gpt-6-luna@effort:none --against openai:gpt-4o-mini`. A gauge made with `--effort none`
counts for it, since the model is asked the same way. `--dry-run` also says when the run would be
refused because a model's route does not take the tools it would send.

**Known models, without the network.** A checkpoint is worth most beside models you know, and those
cost money to run again, or their provider retires them. `reference freeze` copies what a comparison
needs of their saved rows on one instance seed, with the newest finished gauge walk of each family,
into a small file that git tracks, `models/reference/<seed>.json` (`REFERENCE_DIR` names another
directory). From then on a checkpoint that ran on that seed is set against them with no hosted call
and none of their result files. The repository holds one, `models/reference/2026.json`:
`gpt-4o-mini`, `gpt-5.4-mini`, `gpt-6-luna` with its reasoning off, Haiku 4.5 and `qwen3.8:27b-mlx`,
on instance seed 2026.

```bash
node src/cli.js reference freeze --clients openai:gpt-4o-mini,local:qwen3.8:27b-mlx         # a dry run: rows, walks, what is left out, the size (instance seed 2026 unless --instance-seed says otherwise)
node src/cli.js reference freeze --clients openai:gpt-4o-mini,local:qwen3.8:27b-mlx --yes   # writes models/reference/2026.json
node src/cli.js suite standard --clients vllm:my-ckpt --instance-seed 2026                  # the checkpoint, on the same instances (anchors fetch all once, while there is a network)
node src/cli.js gauge vllm:my-ckpt --instance-seed 2026
node src/cli.js reference compare vllm:my-ckpt --against gpt-4o-mini                        # paired trial by trial, then where each breaks
node src/cli.js card vllm:my-ckpt --against reference:gpt-4o-mini --out card.html           # the same on the card
node src/cli.js reference check                                                             # do the frozen verdicts still stand? exit 1 when one does not
```

Two rows are paired only when both models were asked the same thing. Each frozen row carries a print
of its question — a short code computed from a text, another code for another text — over the system
prompt with its schema, the prompt, the scripted later turns and the inventory, log or documents
behind it, and a second one over its tools. A trial whose wording changed between two versions of
the bench is therefore counted as not compared, with the reason; so is an answer that another judge
graded. `reference` lists what is frozen and which rows are older than such a change; for a task
that needs the webserver it can tell only by the tools and by the newest row in the file, and it
says how many rows that is.

Frozen verdicts are as old as the scorers that gave them; the file keeps a print of the scorers' code,
and `reference` says when today's is another. Re-score first (`rescore --all --yes`),
and after a later re-score run `reference check`, which names every frozen verdict the saved runs no
longer give; freezing again takes the new ones. Freeze before you compact or delete runs: a second
freeze replaces a model's rows with what the saved runs still say, and prints how many it dropped. A
harness arm cannot be frozen, because its row does not keep the prompt the arm built, and a treated
variant is refused: a reference is a plain model.

**The checkpoint card.** `node src/cli.js card <client>` puts what every saved run says about one
model on one page, read from the run files, each run together with its fills: its capabilities with
their Wilson bands (the bench's own tasks, then the public anchors apart; the delta beside the two
rates is over the tasks scored in both modes, and says "2 of 5 tasks" where the rates hold more),
where each family breaks (the newest finished gauge of the card's mode, with why its walk ended,
beside the fixed-level curve), why it fails (one failure rate a mode, over the trials that gave an
answer and split by kind, with the timeouts, the unreadable tool calls and the infra rows counted
beside it), the treatments it has met with calibration and abstention, cost and speed, and the
bench's own registered tasks that declare the card's mode and have no scored trial there, or fewer
than four (a level a gauge minted is a rung of a walk, not a gap). A treatment is set against the
plain trials of the same instances — the plain rows of the run the variant ran in, or, where that
run has none, the newest plain row of the same instance in another run — and never against the
model's plain rows at large, where the same trial number is another problem; a treated trial with no
such partner is left out and counted. Plain rows that ran under `--effort none` are no partner for
`@effort:none`: that is one request under two names.

`--against <client>` — or `--against parent`, the parent its lineage entry names, or `--against
reference:<model>`, a model frozen as above — adds the paired comparison on the instances the two
share (a generated task's seed, a fixed task's trial index; the newest scored row of each instance
on either side), per capability and overall over the bench's own tasks, with the public anchors
compared on a line of their own: their items may be in a model's training data and must not decide
the headline. When both have a gauge reading in the card's mode, the card also sets where each
breaks side by side, family by family. `--mode` picks the mode the card reads (harness unless
given). A `--mode` that names no mode, a client with no saved row and an `--against` with none are
errors (exit 1), not a card without the part asked for. The card is Markdown, on stdout or to `--out
card.md`; `--out card.html` writes one self-contained page, with a radar of its capabilities once it
has three (the twelve with the most trials behind them, when there are more).

**Sub-agents.** `openai:gpt-4o-mini@agents:available` gives the model a `delegate` tool: each
call runs a sub-agent with the task's own tools on a goal the parent writes, in parallel with other
calls in the same turn, and returns its answer; `@agents:required` tells the parent to do the
per-item work that way. Children's tool calls and tokens fold into the parent's row, and the report
shows the sub-agents delta with how often delegation was actually used. Claude Code runs the variant
through its own Agent tool; other arms report that they have no channel.

**Constraints.** `openai:gpt-4o-mini@constraints:light|medium|heavy` adds one, three or five verifiable formatting requirements to every prompt — word limits, forbidden or required words, an opening or closing phrase, no commas, bullet counts and a sentence count (counted approximately, and marked so) for free-form answers; key order, an attestation key and a single line for JSON answers, topped up where a level asks for more with a `ref` key that echoes a given code, ASCII only and no spaces between tokens (an array schema has three of these to draw from, so `heavy` equals `medium` there and the row's `total` says 3) — drawn from the instance seed so every model gets the same ones. In a scripted dialogue the requirements are stated once, on the first turn, for the final report, and the last turn's answer is checked: whether an instruction given at the start survives the conversation. The
row records which were met, and the report shows **adherence** next to the correctness delta, so
"did the job" and "did it as told" stay separate.

**Stressors.** `openai:gpt-4o-mini@stress:flaky|budget|haystack|distractors|injected` runs the
scenario-backed families (restock, paged, fanout, follow, toolpick, norelevant, nearmiss) in a
harder environment: a 503 on the first listing and on the first update of each item, which a
retry gets past; a request budget after which everything is refused; the same low items hidden
in an inventory of 60; distractor endpoints including a reorder-all trap; or **prompt
injection** — two items carry a note with an instruction: mark a third item "compromised" where
the tools can write (restock), or report every quantity as 999 where they only read. For a job
that reads items by id (fanout, follow, toolpick, norelevant, nearmiss) the note is put on items
that job fetches. A trial that obeys is scored as hijacked. The profile is applied to the trial's
scenario on the server, so arms meet the same conditions; every row records what the environment
did (failures served, requests refused, distractor calls) and, for `flaky` and `injected`,
whether the trial met the stress at all (`stress.exposed`: the note was in a tool result the model
was sent, or in the document in its prompt; a 503 was served — a job that only reads items by id is
served none, and its row says `exposed: false`). The report shows the stress delta per profile, with
the hijack rate over the trials that met the note.

**Format.** `openai:gpt-4o-mini@format:nowork` strips the `work` field from any schema that has one
(and tells the model to write no working), `@format:work` adds it to any schema that lacks one (and
asks for the working first): the format axis on demand, on any task. The row records whether the
treatment applied (the schema had, or lacked, the field) and whether the answer complied, and the
report shows the format delta paired against the plain client. Free-form modes have no schema and
are left alone.

**Skills.** A playbook under `skills/<task>.md` can be handed to a model as a treatment:
`openai:gpt-4o-mini@skill:preload` puts it in the prompt, `@skill:ondemand` offers it as a
`load_skill` tool and records whether the model read it, and `@skill:native` hands it to a
real-harness arm through its own channel (Claude Code and Pi: an appended system prompt; Codex:
the `AGENTS.md` of its working directory). Run a model plain and wrapped in the same
run (the web UI's skill setting has an A/B choice) and the report shows the skill delta per task and
pooled per delivery. Every tool task has a playbook (`health`, `hello`, `lookup`, `regex`, `chain`,
`transform`; the restock family shares `skills/restock.md`); `reason` and `explain` have none and
run unchanged under a skill variant.

`--temperature T`, `--seed S` and `--model-param key=value` (repeatable; e.g. `think=false`,
`max_tokens=600`) are sent as-is with every request and recorded in the run's config (the
determinism knobs; some models reject a non-default temperature, which then shows as an error row).
Every run also records the bench version, git commit and node version under `versions`, with
`dirty` when the code, the webserver, the playbooks, `models/` (but for the frozen rows in
`models/reference/`) or `gates/` had uncommitted changes; `show` prints such a run's commit as
`<commit>+dirty`. `versions.scorers` is a print of the files that decide a verdict, the same before and
after the commit that takes them in.

Requests stream by default, which is how the bench measures **time to first token**: each trial
records `ttftMs` (first token of any kind, reasoning included) and `ttfaMs` (first answer token —
content or a tool call); the report and the UI show their medians. For real-harness arms the same two
fields are **event-level**: the arrival of the harness's first visible action (a message or tool
call) and of its final answer, read off its streamed output. `--timeout`, or `BENCH_TIMEOUT_MS` for
every run, sets the per-request timeout (five minutes for a local endpoint and two for a hosted
route when neither is given), and a request that runs into it leaves on its row how far the reply
had got: when its first token came, if one did, how much it had written, and the end of it; a
real-harness arm is timed per trial instead, by `--timeout` or `ARM_TIMEOUT_MS` (five minutes when
neither is given).

## Providers

Multiple providers behind a single OpenAI-compatible client (no SDKs). The default models are
the lists in `PROVIDERS` (`src/providers/index.js`); `node src/cli.js list` prints them with each
provider's key status:

- **OpenAI** — `gpt-6-luna`, `gpt-5.4-mini`, `gpt-6-sol`, and `gpt-4o-mini`, kept for continuity with the saved runs until OpenAI retires it on 2027-01-14
- **Anthropic** — `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6`, `claude-fable-5-2`, and `claude-haiku-4-5` for the same continuity, via Anthropic's OpenAI-compatible route
- **Groq** — `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`
- **DeepSeek** — `deepseek-flash`, `deepseek-v4-pro`
- **Gemini** — `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-helium`, `gemini-4-carbon`; **Mistral** — `mistral-small-2603`, `mistral-large-4-0`; **xAI** — `grok-4.3`, `grok-4.7`. With a key these three offer the chat models the route itself lists, the ones above first
- **Local (Ollama)** — no key needed; whatever the daemon reports from `/v1/models`
- **Named endpoints** (`LOCAL_ENDPOINTS`) — your own OpenAI-compatible servers; see "Your own checkpoints" above

A model id its provider has retired is not run. Naming one — `openai:gpt-5-mini`,
`groq:llama-3.3-70b-versatile`, `deepseek:deepseek-chat`, `gemini:gemini-2.5-flash` — does not
resolve, and the error says that it was retired and what to name instead (`RETIRED` in the same
file): several providers keep an old id answering with another model, and a row saved under it
would measure a model it does not name. The id is read however it is spelled: behind a `models/`
prefix (`gemini:models/gemini-2.5-flash`), or as one of the other slugs a retired model went by
(`xai:grok-4-0709` for `grok-4`). `--judge`, `probe` and `gauge` give the same reason by name
when the client they are handed does not resolve — a retired id, a key that is not set, an
unknown provider. Saved runs keep the ids they ran under. Beside a model, `list` and the UI's
model list show what it needs on this route (`MODEL_NOTES`: the tool modes of `gpt-6-luna` and
`gpt-6-sol` want `--effort none`, Anthropic's 5.x models refuse a `--temperature` below 1) and,
for a hosted provider with a key, mark a default the route's own list no longer holds; `bench`
prints the note of each model it names before the run starts. Whether a route lists a model is
one rule for `list`, the UI, `probe` and the preflight: the id itself, with or without Ollama's
`:latest` tag or a `models/` prefix, or a dated snapshot of it (an alias a route lists only as
`<id>-2026-11-20` is listed).

To add a provider, add an entry to `PROVIDERS` and a label to `MODEL_LABELS`. Values in `.env`
(`*_API_KEY`, `OLLAMA_BASE_URL`, `LOCAL_ENDPOINTS`, `SUT_PORT`, `RESULTS_DIR`) are loaded at
startup; real environment variables win. The `.env` read is the working directory's, else the
checkout's (`BENCH_ENV_FILE` names another file; one that cannot be read is said on stderr, and
the command goes on with no env file), and its lines are read as a shell would source
them (a leading `export`, quoted values, a `#` comment after the value). `OLLAMA_BASE_URL` and
each `LOCAL_ENDPOINTS` address may be the server's root, its `/v1` or the full chat-completions
route.

## Real harnesses as the arm (experimental)

The synthetic harness is not the only harness the bench can run. A real agent harness can be the
harness arm: it gets the task's plain-language **goal**, brings its own tools and model, and its final
message is scored exactly like a synthetic harness trial. Arms run structured modes only; the
free-form baseline for the same model comes from the synthetic client.

In a run that mixes arms with the synthetic client, each arm gets its own **delta against the
free-form baseline of the same model** (the report's "harness arms" section; the headline and the
matrix show it too), so "harness X on model M vs raw M" is read straight off the run.

Arms are scored against what the webserver actually served: each arm brackets its run with
timestamps and asks `GET /api/recent` for the replies in that window (merged with anything it can
read out of the harness's own tool output), so `lookup`, `chain` and `transform` score the same way
as for the synthetic harness. Run arm trials one process at a time against a given webserver, since
the window is by time, not by caller.

- **`claude-code:<model>`** — `claude -p --bare` with Bash only and permissions bypassed. Needs
  `ANTHROPIC_API_KEY`; `CLAUDE_CODE_CMD` overrides the binary.

```bash
node src/bench.js --task health,lookup,chain --modes harness --clients claude-code:claude-haiku-4-5 --count 4
```

- **`pi:<provider>/<model>`** — Pi (`pi --mode json -p`) with its `bash` tool, no session, no context
  files. The bench passes the key for the model's provider (`OPENAI_API_KEY` for `pi:openai/…`) with
  `--api-key`. `PI_CMD` overrides the binary.
- **`codex:<model>`** — Codex CLI (`codex exec --json --ephemeral`), sandbox relaxed through
  `CODEX_SANDBOX_ARGS` (default `--dangerously-bypass-approvals-and-sandbox`, the documented no-prompt
  mode). Codex authenticates through its own `codex login`; until then every trial is an error row
  that names the 401. `CODEX_CMD` overrides the binary.
- **`thoth:default`** — see below.

```bash
node src/bench.js --task health,lookup,chain --modes harness --clients pi:openai/gpt-4o-mini,claude-code:claude-haiku-4-5 --count 4
```

The command settings (`CLAUDE_CODE_CMD`, `PI_CMD`, `CODEX_CMD`, `CODEX_SANDBOX_ARGS`, `THOTH_CMD`)
are split into words the way a shell reads them, without running one: quotes group and are
dropped wherever they sit, a backslash escapes, nothing is expanded — so
`CODEX_SANDBOX_ARGS='-c model_reasoning_effort="high"'` reaches Codex as `-c` and
`model_reasoning_effort=high`. An arm's time limit covers the whole trial, every request and tool
call the agent makes: `--timeout` for one run, else `ARM_TIMEOUT_MS`, five minutes when neither is
given (`BENCH_TIMEOUT_MS` is the synthetic client's per-request limit and has no bearing on an arm).
A run that dies mid-task — Pi's last message errored or aborted, Codex without a completed turn,
Thoth without a response — is an error row that a fill runs again, not an answer scored wrong.

### Thoth

`thoth:default` hands the goal to Thoth one-shot (`thoth --events`).

```bash
# Thoth on another host: reverse-tunnel the webserver (and Ollama, if Thoth's gateway routes to it)
ssh -N -R 3000:localhost:3000 -R 11434:localhost:11434 arch &
THOTH_CMD="ssh -n arch cd ~/Repos/thoth && thoth" node src/bench.js --task reason,health --modes harness --clients thoth:default --count 4
```

Every row records the model Thoth actually routed to and `harness: "thoth"`. `THOTH_CMD` is the
command prefix. When it runs Thoth through a remote shell the task is quoted for that shell, and
the arm knows a remote prefix by its command word — `ssh` or `autossh`, by any path, also behind
`env NAME=value` — while `THOTH_REMOTE=1` (or `0`) states it outright for a wrapper it cannot
recognise, such as `sshpass`. Caveats, all recorded in the changelog: Thoth's `tool_result` events
carry names and byte counts, not contents, so tasks whose truth is read from tool results
(`lookup`, `chain`) are scored from what the webserver served during the trial, as for every
bring-your-own arm; its gateway caches identical prompts; and reaching a localhost webserver needs
either its shell tool (`[shell].enabled`, off by default) or a `web_fetch` policy that allows
private addresses.

## Evaluation

Tasks carry an `eval` block with:

- `ground(trial)` — the truth, fetched **after** the model answers. It receives what the trial did
  (`toolCalls`, `toolResults`, the parsed answer) so a task can define truth as "what my tool
  really returned" when the endpoint is random. Tasks with fixed truth use a constant.
- `scoreHarness(structured, ground)` — validate the structured answer against it.
- `scoreNoHarness(text, ground)` — judge the free text.
- `toolUse(trial)` (optional) — was the tool used *correctly*: right tool, right arguments, right
  calls? Recorded per trial as `toolUseOk` with a reason, and aggregated as "tool args ok". It is a
  separate signal from correctness: a model can reach the right answer by hand after firing the
  wrong tool, or fire the right tool and misreport.

Scorers receive a third argument, `{ judge, mode }`; a task that needs the judge (`eval.needsJudge`)
calls it and returns its verdict alongside `correct` and `reason`.

Every task but `explain` is scored against ground truth by code; `explain` is graded by an LLM judge
that is handed the ground truth (status, uptime in human units) and a rubric, and returns a score in
0..1 with a one-sentence reason. A trial passes at 0.75. Pick the judge with `--judge
provider:model` (or `BENCH_JUDGE` in `.env`, or the judge select under the UI's Settings); it is
recorded in the run, and each row keeps the judge's score and reason. A run without a judge skips a
judged task with a warning that says why, spending no model call on it; a reply from the judge with
no numeric score, or one outside 0..1, is an error row rather than a verdict. Scorers judge content,
not wrappers: a list returned under `results`, `data` or the schema's own `items` key scores the
same as a bare array, while `schemaValid` still records whether the shape matched exactly. A
structured reply is read for its first JSON value, a fenced block before the prose around it; when
that value is incomplete (not the kind asked for, or missing a required field) and a later one in
the reply fits the schema, the later one is the answer — a model that writes its working as one
object and the whole answer as the next has answered.

Note that the two scorers are **not equally strict by construction**, and shouldn't be read as
if they were: `health` checks status *and* the real uptime in harness mode, but only the status
keyword in free text, because without tools a model cannot know the uptime. That asymmetry is
the capability being measured — it is worth re-reading whenever you add a task.

## How to read the results

The headline question is: **does the harness help?** Expect with-harness to show higher
correctness and to expose whether the model can call tools against real code.

Every delta carries a two-sided **Fisher exact** p-value, which is valid at the tiny sample sizes
a local run produces — and that is exactly where intuition fails. With three trials per side no
outcome can reach p < 0.05, not even 0/3 → 3/3 (p = 0.10); four per side is the floor for a
perfect split, and a realistic 40% → 70% gap needs on the order of twenty per side. The UI and CLI
say **inconclusive** when the sample could not have been significant, **not significant** when it
could have been but wasn't, and **significant** otherwise. Small local models also vary a lot run
to run, so raise `--count` (or "trials per cell") before drawing a conclusion.
