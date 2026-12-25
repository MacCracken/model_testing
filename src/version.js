// version.js — what produced a run: bench version, git commit, node. Recorded in every run so
// results stay comparable as prompts, scorers and models move.

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// What a run's behaviour comes from: the code, the system under test, the playbooks, the price and
// lineage tables, the gates. A change to any of them that is not committed makes the stamp `dirty`;
// an edit to the docs, a file under results/ or the frozen reference rows does not.
const STAMPED = ["src", "webserver", "skills", "models", "gates", "package.json", ":(exclude)models/reference"];
// The part of it that decides a verdict: the scorers and what they read an answer with.
const SCORERS = ["src/tasks", "src/runner.js", "src/json.js", "src/schema.js", "src/failures.js", "src/abstain.js", "src/confidence.js", "src/stress.js", "src/sandbox.js", "src/bfcl.js", "src/ifeval.js", "src/judge.js"];

let cached = null;

// `git` is asked about this checkout, not the directory the process stands in — started from
// inside another repository, a run used to be stamped with that project's commit. `dirty` says the
// commit is not the whole story (true / false; null when git could not say), so runs made on
// uncommitted code are not filed under the commit before them.
export function benchVersions({ root = ROOT } = {}) {
  if (cached && root === ROOT) return cached;
  let bench = null;
  try {
    bench = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? null;
  } catch { /* not in a checkout */ }
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString();
  let commit = null;
  let dirty = null;
  try {
    commit = git(["rev-parse", "--short", "HEAD"]).trim() || null;
    dirty = git(["status", "--porcelain", "--", ...STAMPED]).trim().length > 0;
  } catch { /* no git */ }
  const versions = { bench, git: commit, dirty, node: process.version, harness: "synthetic" };
  if (root === ROOT) cached = versions;
  return versions;
}

// The commit as a run shows it: "4505c40+dirty" when the code had uncommitted changes.
export const describeCommit = (versions) => (versions?.git ? `${versions.git}${versions.dirty ? "+dirty" : ""}` : null);

/** The scorers' files that differ now from a commit, uncommitted edits included; null when git cannot say (no checkout, or a commit it does not have). */
export function scorersChangedSince(commit, { root = ROOT } = {}) {
  if (!/^[0-9a-f]{4,40}$/.test(String(commit ?? ""))) return null;
  try {
    return execFileSync("git", ["diff", "--name-only", commit, "--", ...SCORERS], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().split("\n").filter(Boolean);
  } catch { return null; }
}
