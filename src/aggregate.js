// aggregate.js — run the full task x mode x client matrix and print comparative results.
//
// Usage:
//   node src/aggregate.js                                    # all tasks x both modes x every configured model (no harness arms)
//   node src/aggregate.js --tasks hello,health --clients local --modes harness
//   node src/aggregate.js --clients openai:gpt-4o-mini --count 3
//
// With an OpenAI key the first line stops before it starts: two of that provider's default models take
// function tools only at effort none, which is not set for anybody (preflight.js) — name the models.
//
// Prints per-mode and per-cell breakdowns plus the harness delta. The run itself is bench.js's:
// the same preflight, pricing, dead-endpoint stop, time box, gates, interrupt handling and flags
// (--json, --time-box, --gate / --gates, --replay, --holes …), recorded with source "aggregate".
// The differences are the default client list — every configured model, printed before the run —
// and the report.

import "./env.js";
import "./store.js";
import { run } from "./bench.js";
import { printSummary } from "./report.js";

// What makes a bench run the comparative report.
const OPTIONS = {
  source: "aggregate",
  everyClient: true,
  report: (summary) => {
    console.log("=== Harness benchmark results ===\n");
    printSummary(summary);
  },
};

export function main(argv = process.argv.slice(2)) {
  return run(argv, OPTIONS);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main();
