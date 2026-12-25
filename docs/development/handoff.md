# Handoff — in the middle of 0.6.0

Written on the evening of 2026-12-24, for whoever picks this up next with none of the conversation.
[roadmap.md](roadmap.md) is the plan, [CHANGELOG.md](../../CHANGELOG.md) what shipped,
[docs/results.md](../results.md) the numbers, CLAUDE.md the contract of every module. This file holds
only what those do not say yet: what is in flight, the next steps in order, and what waits on the
owner. Delete it once the steps are done or have moved into the roadmap.

## Where it stands

The version is still 0.5.0 (tagged); everything since sits under "Unreleased" in the changelog and
becomes 0.6.0. The work under way is **G1**, the gauges of three more local models. Nothing is running.
**`gemma4:31b-mlx` is on hold at the owner's word**: its four jobs, q31 to q34, stand pending in
`results/queue.json`, and nothing starts until someone runs the queue.

| Model | With tools (instance seed 2026) | Free-form |
|---|---|---|
| `gemma4:12b-mlx` | `20261224T210337-285c`, `20261224T212720-9e3f`, `20261224T221635-7d45` | `20261225T002829-d08d` |
| `muse-glimmer:30b-mlx` | `20261225T011712-316c`, `20261225T023057-1dab`, `20261225T031220-a3cf` | `20261225T040304-638e` |
| `gemma4:31b-mlx` | q31, q32, q33: pending | q34: pending |

- **`gemma4:12b-mlx`** with tools clears 11 of 17 ladders. It breaks on `clarify` and `dialogue`
  (under 2), `tally` (130), `extract` (3.3), `restock` (5.7) and `paged` (4.5); a steady rate of slips
  fits the last two as well. Free-form it clears all eight it was walked on.
- **`muse-glimmer:30b-mlx`** with tools clears 16 and breaks on `restock` at 20 (14.6–30+; a steady rate
  fits). Free-form it clears all eight, 64 trials of 64. `code` and `dialogue` carry the `m` mark:
  Ollama could not read three of its tool calls, the walks took that for an outage and ran the trials
  again, and today's rule counts them as misses.

docs/results.md has only two pieces of this so far, in the hosted reference's section: the 12 B's
`clarify` misses, and that it clears `lineup`. Nobody but their author has counted the rest.

## Next steps, in order

### 1. Run the queue

When the owner says the hold is over. These jobs go in line behind q31 to q34: second walks of the
three ladders where an unreadable call was run again, the logs read inline, and what is left of M2.
Without `--instance-seed 2026` they would pair with nothing.

```bash
node src/cli.js queue add gauge local:muse-glimmer:30b-mlx --families code,dialogue --mode harness --instance-seed 2026 --trials 12
node src/cli.js queue add gauge local:gemma4:12b-mlx --families wordmath --mode harness --instance-seed 2026 --trials 12
node src/cli.js queue add gauge local:gemma4:12b-mlx --families needle,needlehop --mode noHarness --instance-seed 2026 --trials 12 --timeout 900
node src/cli.js queue add gauge local:muse-glimmer:30b-mlx --families needle,needlehop --mode noHarness --instance-seed 2026 --trials 12 --timeout 900
node src/cli.js queue add gauge local:gemma4:31b-mlx --families needle,needlehop --mode noHarness --instance-seed 2026 --trials 12 --timeout 900
node src/cli.js queue add bench --task needlehop100k --modes noHarness --clients local:ornith-1.5:9b --count 4 --instance-seed 2026 --timeout 900
node src/cli.js queue add bench --task convert1,convert2,convert3,convert4,lineup4,lineup6,toolpick6,toolpick13 --modes noHarness,harness --clients local:muse-glimmer:30b-mlx --count 4 --instance-seed 2026
node src/cli.js queue add replay 20260912T020801-e94b --holes
node src/cli.js queue add replay 20260912T070845-4831 --holes
```

Then, from the checkout, on the charger with the lid open:

```bash
caffeinate -i env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u GEMINI_API_KEY BENCH_ENV_FILE= node src/cli.js queue run --sut
```

It clears the stop and goes on with q31, with a webserver of its own on :3001. `queue stop` ends it after
the job in flight. Allow about ten hours for q31 to q34 (the 12 B took 4 h 9 min over the same four, and
the 31 B about 2.4 times as long on the trials both have run), and another night for the rest: the two
replays alone are 175 trials of the 31 B.

- **Do not let the machine sleep.** By the code, a request in flight then runs out of time on waking,
  and a gauge counts that as the model's miss (read from the code, not tried). If Ollama restarts, the
  job is saved as partial and its unfinished families are walked again, once; hold its updates back.
- **Do not edit `src/` in the checkout while it runs**: each job loads the code when it starts. To keep
  working, run the queue from a copy of the checkout with `RESULTS_DIR` set to this one's `results/`
  (leave `results/` and `.env*` out of the copy, take `webserver/node_modules` along).
- **Change nothing a model is shown** (prompts, tool descriptions, schemas, generators) until G1 is
  complete, or the models have not met the same questions. The `calc`, `tally` and `wordmath` items
  under "Small code" in the roadmap wait for that.
- q31 to q34 run under the default five minutes a request, as the other gauges did. Where the 31 B's
  misses are timeouts (`t`), walk the family again with a longer `--timeout` before calling it a break.

### 2. Write G1 up

In docs/results.md, then the roadmap (G1, M2, "Where the models stand") and the changelog. Read the
misses first (`failures <run>`, `show <run> --trial <n>`), and have the section recounted against the
run files by a reader who did not write it: that has found errors every time. Worth saying there:

- Ollama went from 0.40.25 to 0.40.26 at 16:33 PST on 2026-12-24, and runs do not record its version.
  The `gemma4:12b-mlx` gauges ran on the old one; everything from q35 (`20261225T011712-316c`) on ran on
  the new. The restart cut q27 (`20261225T003342-78db`, partial), and q35 walked its families again.
- Two of the 12 B's timeouts are not slow thinking: `extract3` #2 wrote "Done." until the clock ran out,
  and `restock6` #3 had nothing back in its second round.

### 3. Re-score and freeze, once

When the queue is empty, because a freeze takes only what is saved by then. Until it is done, `node
src/cli.js reference` says that the scorers are newer than the freeze. That is right, and harmless:
every frozen verdict still stood when `reference check` read them again on 2026-12-24.

Copy `results/runs` aside first (the last backup is `results/runs-before-rescore-2026-12-24-evening/`).
Re-score with no judge set, in `.env` either: with `BENCH_JUDGE` set, even the dry run sends every saved
`explain` answer to that judge again, and a hosted one is paid.

```bash
env -u BENCH_JUDGE BENCH_ENV_FILE= node src/cli.js rescore --all
```

That is a dry run. Read what it would change, then add `--yes`. Then freeze; this too is a dry run
without `--yes`:

```bash
node src/cli.js reference freeze --clients openai:gpt-4o-mini,openai:gpt-5.4-mini,openai:gpt-6-luna,anthropic:claude-haiku-4-5,local:qwen3.8:27b-mlx,local:muse-glimmer:30b-mlx,local:gemma4:31b-mlx
```

**`gemma4:12b-mlx` is left out of that line on purpose.** It has rows on this seed under two settings,
and a freeze takes the newest of each trial whichever it is: 196 of its 430 would be rows with thinking
off, beside gauges with thinking on. Copy its other runs into `<folder>/runs/`, without the six made
with `--effort none` (`20260910T175823-e5d3`, `20260911T201451-a581`, `20260911T210750-edb6`,
`20260919T202801-51b1`, `20260919T203012-2406`, `20260919T203531-16fc`), and freeze from there. It writes
the same file and keeps the other models:

```bash
RESULTS_DIR=<folder> node src/cli.js reference freeze --clients local:gemma4:12b-mlx
```

`node src/cli.js reference check` closes the step.

### 4. Then the roadmap's order

M7 (Thoth; it needs the owner's host, and check first which model its gateway routes to, since a hosted
one is paid), M3 with R1, M2b, M4, M5, [62], one real `suite focus` on two local models (it has only met
a stand-in so far), the small code, and the release ([releasing.md](releasing.md)).

## How the owner works

- They commit, tag and push. An agent leaves its work in the checkout and says it is ready.
- Versions and tags are plain: `0.6.0`, never with a `v`.
- **No paid model call without a yes for that run.** The yes for the OpenAI comparison was for that
  comparison and does not carry over. Even `cli list` asks every route whose key is set for its models,
  hence the `env -u …` above.
- New work is measured on the local models too, one request at a time, and the machine is not
  otherwise held back.
- A reply cut off while it was still being written is not wrong: it stays out of every correctness rate
  and is counted beside it. (`cli failures` counts it, as `delivery/timeout`, and a gauge takes it as a
  miss, with a note.)
- Reports say what was built, measured and found, with no closing paragraph that repeats the roadmap.

## Waiting on the owner

- The word to start the queue.
- From "Decisions needed" in the roadmap: the default client after `gpt-4o-mini`, which OpenAI retires on
  2027-01-14 (9); a hosted budget (4); `--max-cost` where a model reports no token counts (7); bare
  `aggregate` with an OpenAI key (8).
- Two things not seen from here: whether the first CI run on GitHub passed, and whether 0.5.0 has a
  release page. Its tag is older than the release workflow, so nothing published one by itself (`node
  scripts/release.js notes 0.5.0` prints the text for one).

## Taking over in another session

The repository, `results/`, the queue file and Ollama belong to the machine, not to a session or an
account. A queue started from an assistant's session may end with that session, so start the long ones
from a terminal of your own. The bench reads `ANTHROPIC_API_KEY` from the shell, or else from `.env`, for
its Anthropic models and its Claude Code arm; where the key changes, change it there. Saved runs are
unaffected.
