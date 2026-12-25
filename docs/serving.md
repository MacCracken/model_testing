# Serving your own checkpoints to the bench

The bench talks to every model through one OpenAI-compatible route (`/v1/chat/completions` with
function calling), so a checkpoint you trained is benchmarked by putting an OpenAI-compatible server
in front of it and naming that server as a **local endpoint**. Nothing else changes: the same tasks,
modes, treatments, statistics and scorecards apply, and the run records the checkpoint's lineage.

## 1. Serve the checkpoint

Pick whichever runtime fits the weights. Flags below are the common ones; check `--help` for the
version you have installed.

| Runtime | Serve | OpenAI route |
|---|---|---|
| **vLLM** (HF safetensors, GPU) | `vllm serve /path/to/checkpoint --served-model-name my-ckpt-2000 --port 8000 --enable-auto-tool-choice --tool-call-parser hermes` | `http://127.0.0.1:8000/v1` |
| **llama.cpp** (GGUF, CPU / Metal / CUDA) | `llama serve -m /path/to/model.gguf --alias my-ckpt-2000 --host 0.0.0.0 --port 8080 -c 16384` (the unified `llama` binary; older installs: `llama-server … --jinja`) | `http://<host>:8080/v1` |
| **MLX** (Apple Silicon, HF or MLX weights) | `python -m mlx_lm.server --model /path/to/checkpoint --port 8081` | `http://127.0.0.1:8081/v1` |
| **Ollama** (GGUF or safetensors via a Modelfile) | `printf 'FROM /path/to/model.gguf\n' > Modelfile && ollama create my-ckpt-2000 -f Modelfile` | `http://127.0.0.1:11434/v1` (already the `local` provider) |

Notes that matter for this bench:

- **Tool calling must be on.** Harness mode sends `tools`; a server that ignores them scores the
  model as if it never called a tool. vLLM needs `--enable-auto-tool-choice` and a
  `--tool-call-parser` matching the model's chat template; llama.cpp's unified `llama serve` has the
  jinja engine on by default (an older `llama-server` needs `--jinja`); MLX and Ollama follow the
  model's template. `node src/cli.js probe <endpoint>:<model>` is the check:
  it lists the model, gets an answer, has the model call a tool and repeat the token the result
  carried, asks for JSON, and sends the reasoning parameter — with a verdict and an exit code of
  1 when the endpoint is not ready for a harness-mode run.
- **The model id** the bench sends is what the server lists at `/v1/models` (vLLM:
  `--served-model-name`; llama.cpp: the file name unless `--alias`; MLX: the path; Ollama: the
  created name). `node src/cli.js list` shows what each endpoint reports.
- **Thinking models** may spend the whole token budget reasoning on a free-form answer; a local
  endpoint gets five minutes per request by default (a hosted route two), `BENCH_TIMEOUT_MS` sets
  either, or `--timeout <seconds>` for one run, and the runtime's own reasoning-effort knob
  (`--effort none`) is the better lever than `--model-param`. A real-harness arm (Claude Code,
  Codex, Pi, Thoth) is timed per trial, the whole agent run, by `--timeout` or `ARM_TIMEOUT_MS`
  (five minutes when neither is given); `BENCH_TIMEOUT_MS` has no bearing on it.
- **Another machine can serve.** The address in `LOCAL_ENDPOINTS` is any http(s) URL, so a
  desktop or a server on the network hosts the model while the bench runs here: start the runtime
  bound to every interface (`--host 0.0.0.0`; vLLM and MLX bind so by default), name its LAN
  address, and `node src/cli.js list` shows the endpoint's address with the models it lists.
  Only the bench talks to the model host; the tools run in the bench process against the
  webserver on this machine, so the host never needs to reach it. Latencies then include the
  network, and the thermal record on the rows is this machine's, not the host's. Measured on
  2026-09-11 with the same ornith weights served by `llama serve` on the laptop's LAN address and
  by Ollama: the probe passes all six checks, and llama.cpp honours the per-request
  `reasoning_effort` ("none" gives zero reasoning tokens where Ollama's route needs its own
  `reasoning: { effort }` shape) — see docs/results.md.
- Requests under `--parallel` queue at the server; latency columns then include queueing. Compare
  latencies serial-to-serial. On a laptop, one request at a time (`--parallel 1`) is the setting
  that keeps the numbers steady: a second request in flight doubles the heat, macOS answers by
  lowering the clocks, and the same model then takes twelve seconds on one trial and five minutes
  on the next while the daemon may stop answering for a minute. A desktop or a server holds its
  clocks and takes whatever parallelism the runtime serves well. Nothing in the bench limits a
  local run either way; the rows just record what the machine was doing. Every trial's row
  records the thermal state at its start (`row.env.thermal`: the CPU limits `pmset -g therm`
  publishes and the system's thermal state level, which is the only signal on Apple Silicon),
  the run records it at start and end (`run.env.thermal`), and the report prints a line when any
  trial ran under pressure, so a slow local row is the laptop's doing and can be seen to be. When
  macOS published no reading at all the report says the pressure is unknown, not that there was
  none.

## 2. Name the endpoint

In `.env`:

```
LOCAL_ENDPOINTS=vllm=http://127.0.0.1:8000/v1;llamacpp=http://192.168.1.80:8080/v1;mlx=http://127.0.0.1:8081/v1
```

Each name becomes a provider like `local`: no key, models probed live from its `/v1/models`, marked
offline in the UI when the server is down. Clients are `<name>:<model>` — `vllm:my-ckpt-2000`; a
bare `vllm` on the command line is every model that server lists at that moment, and an error when
the list cannot be read. A name never shadows a built-in provider. An address may be the server's
root (`http://127.0.0.1:8000`), its `/v1` or the full `/v1/chat/completions` route, and a bare
`host:port` is read as http; a part of the value that names no endpoint is left out, and
`node src/cli.js list` says which.

The price table (`models/prices.json`) prices the names above at 0 by a wildcard on the route —
`vllm:*`, `llamacpp:*`, `mlx:*`, and `local:*` for Ollama — and a route's wildcard is matched
before a bare model id, so `vllm:openai/gpt-oss-20b` costs nothing even though a hosted entry is
keyed on that id. An endpoint under another name (`desk`) has no such entry: add `desk:*`, or its
rows run unpriced — or at the hosted entry's rate, when the id it serves is one a hosted entry is
keyed on — and a run of it under `--max-cost` is refused where there is no price.

**A key, another machine.** A server that runs with a key (`llama serve --api-key …`, `vllm serve
--api-key …`) gets it from `.env` as `<NAME>_API_KEY` — the endpoint's name upper-cased, dashes to
underscores: `LLAMACPP_API_KEY`, `MY_HOST_API_KEY` — sent as the bearer token on every request and on
the model-list probe; without one the fixed local token goes out, so a keyless server needs nothing.
The address may be any host on the network: bind the runtime to every interface (`--host 0.0.0.0`),
name its LAN address (`desk=http://192.168.1.80:8080/v1`), and `node src/cli.js probe desk` lists
what that host serves with the key (a keyed server with no key set answers 401, and the line says
so), `probe desk:<model>` runs the six checks, `list` shows the address and whether the key is set.
Every run records where its models were served from (`config.endpoints`: the address, the host,
and whether it is another machine), `show <run>` prints it above the summary, and the thermal
record on the rows stays this machine's — a model on a desktop has its own heat.

## 3. Record the lineage

Add the checkpoint to `models/lineage.json` (or the file `LINEAGE_FILE` points at):

```json
"vllm:my-ckpt-2000": {
  "family": "mine",
  "checkpoint": "2000",
  "step": 2000,
  "parent": "vllm:my-ckpt-1000",
  "trainedOn": "mix-v2",
  "date": "2026-09-08",
  "notes": "second run, same data, lr halved"
}
```

Every run records the entries of the clients it ran; the index carries `family`, `checkpoint`,
`step` and `parent` per trial; `node src/cli.js models` lists the registry with what the index holds
for each entry. A variant of a checkpoint (`…@skill:preload`, `…@stress:budget`) inherits its lineage.

## 4. Run the suite, then compare with the parent

```bash
node src/cli.js suite smoke --clients vllm:my-ckpt-2000 --instance-seed 7      # one task of each capability but open-ended, two trials per cell
node src/cli.js anchors fetch all                                               # once per machine: standard, full and nightly include the public anchors
node src/cli.js suite standard --clients vllm:my-ckpt-1000,vllm:my-ckpt-2000 --instance-seed 7
node src/cli.js compare <run-id> --a vllm:my-ckpt-2000 --parent --mode harness  # paired against the parent named in the lineage
node src/cli.js scorecard vllm:my-ckpt-2000                                      # the capability profile pooled over every run
```

A suite names its tasks, never its models: `--clients` is required. `smoke` is the cheapest task
of every capability the bench's own tasks carry, in the two headline modes — `health`, `hello`,
`lookup`, `chain`, `wordmath4`, `datecalc1`, `logicgrid3`, `tally20`, `fanout4`, `follow3`,
`norelevant`, `restock3`, `toolpick6`, `convert1`, `lineup4`, `code1`, `needle8k`, `needlehop8k`,
`extract3`, `dialogue2`, `clarify2`, `paged3` and `typed` (`SUITES.smoke` in `src/suites.js`:
23 tasks, two trials a cell, 92 trials a client) — so a first run leaves no axis of the scorecard
empty. `explain` is the one left out, because open-ended answers are graded by a judge and a
smoke run should not need one; the public anchors are not in it either. It takes minutes on a
hosted model; on a local one the dialogue and long-context tasks take the longest. `standard`
and `full` run every task, the public anchors included. Their sets are fetched into `anchors/`,
not committed, so `anchors fetch all` comes first on a new machine (a set already in the cache
is not fetched again); without it the preflight refuses the run — exit 2, no run file — and
names the sets to fetch.

`--instance-seed` matters: with the same seed, the generated families mint the same problems for
both checkpoints (and for the same checkpoint next week), so `compare` pairs them and McNemar's
test applies. In the web UI a run's "Paired comparison" block does the same, and can take B from any
other saved run on the same seed.

**Where the two differ most.** The standard suite spends the same four trials on every task, and at
many levels both checkpoints pass them all. Once each has been gauged (section 7), `suite focus
--clients vllm:my-ckpt-2000 --against vllm:my-ckpt-1000` runs sixteen trials a family on the levels
between where the two break, both on the same instances, and ends with the pairs per level and per
family. It prints its plan first, with the minutes it is likely to take and the smallest gap those
pairs can show; `--dry-run` stops there.

**Beside models you know, offline.** `reference compare vllm:my-ckpt-2000` sets the checkpoint's
saved runs against known models whose rows were frozen into `models/reference/<seed>.json`, with no
hosted call. Trials pair by instance, so the checkpoint has to have run on the seed of that file:
2026 unless you froze another, and not the 7 of the examples here. The README says how to freeze a
model's rows, under "Known models, without the network".

## 5. Gate it

```bash
node src/cli.js gate <run-id> --gates gates/nightly.json --client vllm:my-ckpt-2000     # exit 0 pass · 1 fail · 2 a gate could not be judged
node src/cli.js suite smoke --clients vllm:my-ckpt-2000 --gate "tool-use>=80" --gate "errors<=0"
```

A gate names what to measure and the bar: a capability (`tool-use>=80`), a task (`health>=100`;
any task that resolves, so a level the run minted is gated by its name: `wordmath9>=50`), a
family level (`restock:6>=50`; the level must be a registered one, so that a mistyped level is
refused and not read as "no trials"), a family's breaking point (`break:restock>=12`, it must not
break below 12), a whole mode (`overall@noHarness>=60`), the error rows (`errors<=0`) or the
index's regression flags for the checkpoint (`regressions<=0`: its own earlier runs and its
lineage parent). Verdicts follow the Wilson band: a gate passes when the rate reaches the bar
(counted in whole trials, so 57 of 100 meets 57), fails only when the whole band lies under it,
and is inconclusive in between (four trials cannot tell 75 % from 80 %); `--strict` turns
inconclusive into a failure. A gate with fewer scored trials than `minTrials` (the file's,
`--min-trials`, else the run's trials per cell: the fewest any task was given, in a `suite focus`
run) is incomplete. `gates/nightly.json` is the file form, with `minTrials` and a default mode; tune
its bars to the family you train, and keep them where a checkpoint you would ship passes.

What each subject reads:

- `overall` is the whole mode over the bench's own tasks. A public anchor's rows are set aside,
  and the gate's reason says how many.
- `break:<family>` fails when the family breaks below the bar, and passes only once every level
  under the bar — the registered ones, and any the run minted there — has at least four scored
  trials (or `minTrials`, when that is more): four is the fewest whose band can top out under
  50 %. Until then it is incomplete and names the levels it is short of, so a run of
  `restock12,restock30` alone cannot pass `break:restock>=12`.
- `errors` counts the error rows; they are in no rate.
- `regressions` is about the run being gated: it reads the runs the index held up to that run's
  date, compares the tasks that run ran with the checkpoint's earlier runs of them, and counts a
  flag only when its later side is that run. A gap against the lineage parent is counted the
  same way: between the parent's rows and that run's own, not everything the checkpoint ever
  ran. Gating an older run does not give it the newest run's verdict, and a run made with
  `--no-save` is not in the index at all: its regressions gate is incomplete, not passed on zero
  comparisons.
- A client the run was asked for and never ran (`--skip-missing`) is incomplete on every gate.

`gate <run>` judges the run together with its fills (`replay <run> --holes`) as one measurement,
and writes the verdict on the run file without merging the fills' rows into it. A command with no
gate in it — a `--gate` with nothing after it, an empty gate file — is an error (exit 1), since
zero gates would pass any run; a rate bar over 100 is refused the same way.

## 6. Nightly

```bash
node src/cli.js anchors fetch all                                               # the public sets the suite reads; a cached set is not fetched again
node src/cli.js suite nightly --clients vllm:my-ckpt-2000 --instance-seed 7 --judge openai:gpt-4o-mini
```

The standard suite (every task, the public anchors included, four trials per cell, both headline
modes) under a 90-minute time box, gated by `gates/nightly.json`; the judge grades `explain`, and
without one that task is skipped with a warning. The exit code is the verdict, the run carries it
(`run.gates`; `gate_verdict` in the index; the headline in the UI), and `regressions<=0` compares
the run with the checkpoint's earlier runs and its parent. The anchors' rows are reported beside
the bench's own and stay out of `overall`. A time box that runs out saves what completed as
`timeout`, and the gates it could not judge are incomplete (exit 2), not failures. A run the
preflight refuses — an endpoint down, a set not fetched — also exits 2, and writes nothing. From
cron, with the fetch in front so a machine that has never fetched the sets is not refused every
night:

```
15 2 * * *  cd /path/to/bench && { node src/cli.js anchors fetch all && node src/cli.js suite nightly --clients vllm:my-ckpt-latest --instance-seed 7 --judge openai:gpt-4o-mini; } >> results/nightly.log 2>&1 || echo "bench gate exited $?" | mail -s "nightly bench" you@example.com
```

## 7. Leaving it alone

A night of local runs is more than one command, and nobody is there when an endpoint is still
loading its model or the webserver is stopped. The queue is that list of commands, kept in the
bench; the gauge is the job that finds where each family breaks without spending trials on the
levels that are plainly passed or failed.

```bash
node src/cli.js anchors fetch all
node src/cli.js queue add suite standard --clients vllm:my-ckpt-1000,vllm:my-ckpt-2000 --instance-seed 7 --judge openai:gpt-4o-mini
node src/cli.js queue add gauge vllm:my-ckpt-1000 --instance-seed 7 --budget 60
node src/cli.js queue add gauge vllm:my-ckpt-2000 --instance-seed 7 --budget 60
node src/cli.js queue run --sut                                                 # a webserver of the queue's own on :3001 (--sut <port> for another)
node src/cli.js queue status                                                    # from another terminal: each job's state, attempts, runs and note
node src/cli.js card vllm:my-ckpt-2000 --against parent --out card.html         # in the morning: the checkpoint on one page, paired against its parent
```

- **One job per endpoint at a time.** A job is a cli line — a bench run when it starts with a
  flag, or `suite …`, `gauge …`, `replay …`, `aggregate …` (without `--json`: the queue reads a
  run's closing lines), as it is or with its `node src/cli.js` or `npm run bench --` in front —
  and `queue add --file jobs.txt` takes one per line, a line that starts with `#` being a
  comment. Jobs that share an endpoint run one after another, since a second model on the same
  server evicts the first; a local server is one endpoint by its host and port (`localhost` and
  `127.0.0.1` read as one host, the path left out), whatever provider name reaches it, and jobs
  on different servers run side by side. A judge served locally holds its server too (a hosted
  judge holds nothing); a `replay` without `--clients` holds the endpoints of the run it
  replays; a job whose clients cannot be told runs alone.
- **A refused run waits.** A job the preflight refuses (the model is not listed yet, the server
  is down) is tried again after five minutes, six attempts in all (`--retry-wait <minutes>`,
  `--attempts <n>`), instead of failing the queue. So is a job on a bare local provider
  (`--clients vllm`) whose server cannot be asked for its models. A job cut before its first trial
  completed saved nothing and goes back in line by itself. A bad command line fails at once and is
  not retried, and neither is a run that would send a hosted model tools its route is known to
  refuse; `queue retry <id>` puts a failed job back in line, and `queue clear` drops the finished
  ones.
- **A run that was cut gets one second pass**, as a job of its own right behind it. A matrix run
  that ends `partial`, or that a signal cut short, is filled: `replay <run> --holes` runs its
  missing trials on the same seeds. A gauge is a walk — each trial was chosen by the one before
  — so it has no holes and is never filled or replayed (`replay <gauge run>` refuses, with the
  gauge command to run in its place): the queue gauges again the families its walk did not
  finish, on the same instance seed, as a gauge run of their own, and adds no job when every walk
  had ended. A job that reached its `--max-cost` gets no second pass; one an outage cut gets it
  under what is left of the amount.
- **`--sut` gives the queue its own webserver** and hands its jobs `SUT_PORT`, so the scenarios,
  logs and documents the tool tasks hold there outlive whatever stops the shared one on port
  3000. A port that already answers is refused, not adopted.
- **It can be stopped and resumed.** The queue is `results/queue.json`; every change to it is
  made under a lock, so `queue add`, `retry` or `stop` from another terminal while it runs is
  safe and is seen within five seconds. `queue stop` ends it after the jobs in flight, and the
  next `queue run` goes on from there (a job a killed queue was running starts again, its process
  ended first where it is still alive, and a `--max-cost` of its own cut down to what the
  interrupted attempt's saved run left of it). One process runs a queue at a time: a second `queue
  run` is refused while the first lives. The jobs and the queue's webserver run detached from the
  terminal, so Ctrl-C reaches the queue alone, in three steps: once, no new job starts and the jobs
  in flight finish; twice, they are interrupted — each saves what it completed as `cancelled` and
  gets its second pass, which the next `queue run` runs; a third time quits at once and takes the
  jobs with it. A terminal that closes under the queue (an ssh session that drops) is the second
  step straight away, and the queue stays until its jobs have ended. Every job's output is kept
  under `results/queue-logs/`. `queue run` exits 0 when everything ran, 1 when a job failed or a
  queued run's gate did, and 2 when jobs are left or a gate could not be judged — so a queued `suite
  nightly` fails the night as it would run by hand.
- **The gauge** walks one client at a time: per family a staircase over the family's ladder
  (`node src/cli.js gauge --list`), harder after two passes in a row and easier after a miss,
  ending after four reversals, sixteen trials, the `--budget` in minutes, the `--max-cost` amount,
  or when it is pinned to an end of the ladder. Each family's reading is the level where the pass
  rate crosses one half, with a likelihood band — or, where the walk did not get that far, a bound
  from the levels it visited: a walk the budget cut after two passes at `paged4` reads "breaks above
  4 (2/2 there; not walked higher)", never "clears the ladder". Both checkpoints above are gauged
  on the same `--instance-seed`, so they meet the same instances at the levels they share, and the
  card's comparison pairs them there. `--families a,b` and `--mode` narrow a walk, and
  `--timeout <seconds>` gives this one its own time limit. `compare <gauge-run> --parent` sets a
  gauge of the newer checkpoint against the parent's, family by family, and `ladders` does so for
  every gauged model: higher or lower only where the two bands do not meet, undecided where they do.
  An endpoint that stops answering mid-walk ends the families it cut and saves the run as `partial`.
  A request the server refuses with a 400 (a prompt it will not take, a parameter it does not know)
  is no outage and no better on a second asking: that family's walk ends at the level it was refused
  at, reads as far as it got, and leaves the server's reply in the run's warnings; the run is
  not `partial`. A `needle` walk asks one kind of question at every size, the one planted line
  (trials 1, 4, 7 … of each level), so it follows the size of the log and not the kind of
  question.

`card <client> --against parent` then reads every saved run of the checkpoint and of the parent
its lineage entry names, each run together with its fills: capabilities with their bands, where each
family breaks (the newest finished gauge beside the fixed-level curve), why its failed trials
failed, what has not been measured, and the paired comparison on the instances the two share — the
bench's own tasks in the headline, the public anchors on a line of their own — with, where both have
been gauged in the card's mode, the level each breaks at, side by side. A parent with no saved row
is an error (exit 1), not a card without the comparison. `--against reference:<model>` puts a frozen
model in the parent's place. Without `--out` it prints Markdown; `--out card.html` writes one
self-contained page.
