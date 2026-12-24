// scripts/release.js — the checks a release passes and the text it publishes. The workflow
// (.github/workflows/release.yml) runs the same two commands, so what is pinned here is what a tag meets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NOTES_LIMIT, gitProblems, notesOf, problemsOf, sectionsOf, unwrap } from "../scripts/release.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const log = (...sections) => `# Changelog\n\nWhat shipped.\n\n${sections.join("\n\n")}\n`;
const six = "## 0.6.0 — 2027-01-10 — the local picture\n\nTwo things.\n\n### Added\n- one";
const five = "## 0.5.0 — 2026-12-24 — a reviewed bench that gauges\n\nFirst.";

test("a version, a tag and a changelog that agree have nothing in the way", () => {
  assert.deepEqual(problemsOf({ version: "0.6.0", tag: "0.6.0", changelog: log(six, five) }), []);
  assert.deepEqual(problemsOf({ version: "0.6.0", changelog: log(six, five) }), [], "before the tag exists");
});

test("a tag is the plain version: a leading v, a short one, a pre-release and another number are each refused by name", () => {
  for (const tag of ["v0.6.0", "0.6", "0.6.0-rc1", "0.06.0"]) {
    const [first, ...rest] = problemsOf({ version: "0.6.0", tag, changelog: log(six, five) });
    assert.match(first, new RegExp(`the tag "${tag.replaceAll(".", "\\.")}" is not a plain version`));
    assert.deepEqual(rest, []);
  }
  assert.deepEqual(problemsOf({ version: "0.6.0", tag: "0.7.0", changelog: log(six, five) }), ["the tag is 0.7.0 and package.json says 0.6.0"]);
  assert.match(problemsOf({ version: "v0.6.0", changelog: log(six) })[0], /package\.json's version is "v0\.6\.0"/);
});

test("the changelog has to be ready: its top section is this version's, dated and not empty", () => {
  const only = (changelog) => { const p = problemsOf({ version: "0.6.0", tag: "0.6.0", changelog }); assert.equal(p.length, 1, p.join(" | ")); return p[0]; };
  assert.match(only(log("## Unreleased — CI\n\n- one", five)), /has no section for 0\.6\.0: its top one is "Unreleased — CI"/);
  assert.match(only(log("## Unreleased\n\n- late", six, five)), /"Unreleased" sits above 0\.6\.0/);
  assert.match(only(log("## 0.6.0 — the local picture\n\n- one", five)), /no date/);
  assert.match(only(log("## 0.6.0 — 2027-02-30 — a day there is not\n\n- one", five)), /no date/);
  assert.match(only(log("## 0.6.0 — 2027-01-10 — the local picture", five)), /is empty/);
  assert.match(only(log(six, six, five)), /2 sections for 0\.6\.0/);
  assert.match(only("# Changelog\n"), /has no section$/);
});

test("the checkout has to be ready too: main, clean, pushed, and the tag still free", () => {
  const git = (answers) => (args) => answers[args.join(" ")] ?? null;
  const asked = "ls-remote origin refs/heads/main refs/tags/0.6.0";
  const ready = { "rev-parse --abbrev-ref HEAD": "main", "status --porcelain": "", "rev-parse HEAD": "abc", [asked]: "abc\trefs/heads/main" };
  const notes = [];
  assert.deepEqual(gitProblems("0.6.0", git(ready), (n) => notes.push(n)), []);
  assert.deepEqual(notes, []);
  assert.deepEqual(gitProblems("0.6.0", git({ ...ready, [asked]: undefined }), (n) => notes.push(n)), [], "no network is not a reason to refuse");
  assert.match(notes.join(), /^origin could not be asked/);
  const all = gitProblems("0.6.0", git({ "rev-parse --abbrev-ref HEAD": "wip", "status --porcelain": " M a", "rev-parse HEAD": "def", "rev-parse -q --verify refs/tags/0.6.0": "abc", [asked]: "abc\trefs/heads/main\nabc\trefs/tags/0.6.0" }));
  assert.equal(all.length, 5);
  assert.match(all.join("\n"), /on "wip", not main\nthere are uncommitted changes\nthe tag 0\.6\.0 already exists: delete it if.*\nthe tag 0\.6\.0 is already on origin.*\norigin's main is not this commit/);
  assert.deepEqual(gitProblems("0.6.0", () => null), ["this is not a git checkout"]);
});

test("a heading inside a code fence opens no section, and a code span that starts a line is no fence", () => {
  const s = sectionsOf(log("## 0.6.0 — 2027-01-10 — x\n\n```\n## 0.5.0 — not one\n```\nafter", five));
  assert.deepEqual(s.map((x) => x.version), ["0.6.0", "0.5.0"]);
  assert.match(s[0].body, /not one[\s\S]*after$/);
  const span = log('## 0.6.0 — 2027-01-10 — x\n\n- reads\n  ```json {"a": 1}``` whole\n- two', five);
  assert.deepEqual(sectionsOf(span).map((x) => x.version), ["0.6.0", "0.5.0"]);
  assert.match(notesOf({ changelog: span, version: "0.6.0" }), /- reads ```json \{"a": 1\}``` whole\n- two\n$/);
});

test("notes: the title and date, the section alone, each paragraph on one line, links that work from a release's page", () => {
  const section = "## 0.6.0 — 2027-01-10 — the local picture\n\nTwo things\nhappened.\n\n### Added\n- **One** ([results](docs/results.md#m1),\n  [site](https://example.com/a), [here](#added), [up](./README.md))\n  - nested\n    more\n- Two";
  assert.equal(notesOf({ changelog: log(section, five), version: "0.6.0", repo: "me/bench" }),
    "**the local picture** — 2027-01-10\n\nTwo things happened.\n\n### Added\n- **One** ([results](https://github.com/me/bench/blob/0.6.0/docs/results.md#m1), [site](https://example.com/a), [here](#added), [up](https://github.com/me/bench/blob/0.6.0/README.md))\n  - nested more\n- Two\n");
  assert.throws(() => notesOf({ changelog: log(five), version: "0.6.0" }), /no section for 0\.6\.0/);
});

test("unwrap leaves alone what a line break belongs to", () => {
  const kept = "### Head\ntext\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```bash\none\n  two\n```\n\nhard  \nbreak\n\n> quote\n\n1. a\n2. b";
  assert.equal(unwrap(kept), kept);
  assert.equal(unwrap("| a |\nafter"), "| a |\nafter");
});

test("notes past GitHub's limit are cut at a line, and say where the rest is", () => {
  const long = `## 0.6.0 — 2027-01-10 — long\n\n${Array.from({ length: 3000 }, (_, i) => `- ${i} ${"x".repeat(60)}`).join("\n")}`;
  const notes = notesOf({ changelog: log(long), version: "0.6.0", repo: "me/bench" });
  assert.ok(notes.length <= NOTES_LIMIT, String(notes.length));
  assert.match(notes, /x{60}\n\n…the rest is in \[CHANGELOG\.md\]\(https:\/\/github\.com\/me\/bench\/blob\/0\.6\.0\/CHANGELOG\.md\)\.\n$/);
});

test("the commands as the workflow runs them: 0.5.0's notes from this changelog, a tag with a v refused with exit 1", () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [join(root, "scripts/release.js"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  const notes = run(["notes", "0.5.0"], { GITHUB_REPOSITORY: "me/bench" });
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, /^\*\*a reviewed bench that gauges\*\* — 2026-12-24\n\nThe first tagged release\./);
  assert.doesNotMatch(notes.stdout, /^## /m, "no other version's section");
  assert.doesNotMatch(notes.stdout, /\]\((?!https?:|#)/, "no relative link");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const v = run(["check", `v${version}`], { GITHUB_ACTIONS: "true" });
  assert.equal(v.status, 1);
  assert.match(v.stdout, /^::error::the tag "v[\d.]+" is not a plain version/m);
  assert.equal(run(["notes"]).status, 2);
  assert.equal(run([]).status, 2);
});
