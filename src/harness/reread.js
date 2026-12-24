// harness/reread.js — an arm's token usage, read again from the transcript its row kept.
//
// A row keeps an arm's raw output so that a parser fix can reach rows already saved. The verdicts
// are re-derived by `rescore`; the usage is derived by the arm's parser and by nothing else, so
// when a parser's accounting changes (Codex's cached input was once added on top of the input
// that already held it) the saved number can only be corrected from the transcript. A row with no
// transcript, or one cut in the record, cannot be re-read: the usage sits at the end of the
// stream, or is summed across it.

import { parseCodexEvents } from "./codex.js";
import { parseTranscript } from "./claude-code.js";
import { parsePiEvents } from "./pi.js";

// The runner cuts a long transcript at the head and says so on its last line.
const CUT = /\n…\[transcript truncated in the record: \d+ characters in total\]$/;

/** The usage today's parser reads from a row's `transcript`, or null when it cannot be re-read. */
export function usageFromTranscript(transcript) {
  const text = transcript?.text;
  if (typeof text !== "string" || !text || CUT.test(text)) return null;
  try {
    if (transcript.format === "codex/json") return parseCodexEvents(text).usage;
    if (transcript.format === "claude-code/stream-json") return parseTranscript(text).usage;
    if (transcript.format === "pi/json") return parsePiEvents(text).usage;
  } catch { /* a transcript with no result message has no usage to read */ }
  return null;
}
