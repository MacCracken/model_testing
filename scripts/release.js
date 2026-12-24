#!/usr/bin/env node
// release.js — what a release needs to be true, checked in one place by hand and by the workflow.
//
//   node scripts/release.js check          before tagging: version, changelog, clean and pushed main, free tag
//   node scripts/release.js check 0.6.0    the tag against the version and the changelog (release.yml)
//   node scripts/release.js notes 0.6.0    that version's changelog section, as the text of a GitHub release
//
// A version is plain: 0.6.0, in package.json, in the changelog's heading and as the tag. No leading v.
import { readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// A line that opens or closes a code fence. A backtick fence has no backtick after it on its line:
// ```json {}``` inside a wrapped paragraph is a code span.
const FENCE = /^\s*(```[^`]*$|~~~)/;
const PLAIN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// GitHub refuses a release body longer than this.
export const NOTES_LIMIT = 125_000;

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

/** The changelog's `## ` sections in order: `{ heading, version, date, title, body }`, the last four null / "" where the heading is not a version's. */
export function sectionsOf(changelog) {
  const sections = [];
  let fenced = false;
  for (const line of changelog.split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^## +(.*\S)\s*$/.exec(line);
    if (heading) {
      const [version, date, ...title] = heading[1].split(" — ");
      const plain = PLAIN.test(version);
      sections.push({ heading: heading[1], version: plain ? version : null, date: plain ? date ?? null : null, title: plain ? title.join(" — ") : "", lines: [] });
    } else if (sections.length) sections.at(-1).lines.push(line);
  }
  return sections.map(({ lines, ...s }) => ({ ...s, body: lines.join("\n").trim() }));
}

/** What stands between this version and its release, as sentences; empty when nothing does. */
export function problemsOf({ version, changelog, tag = null }) {
  const problems = [];
  if (!PLAIN.test(version ?? "")) problems.push(`package.json's version is "${version}": write it plain, as 0.6.0`);
  if (tag !== null && !PLAIN.test(tag)) problems.push(`the tag "${tag}" is not a plain version: tag it as 0.6.0 is written, with no leading v and all three numbers`);
  else if (tag !== null && tag !== version) problems.push(`the tag is ${tag} and package.json says ${version}`);
  const sections = sectionsOf(changelog);
  const top = sections[0];
  const own = sections.filter((s) => s.version === version);
  const want = `"## ${version} — YYYY-MM-DD — what it is"`;
  if (!top) problems.push("CHANGELOG.md has no section");
  else if (!own.length) problems.push(`CHANGELOG.md has no section for ${version}: its top one is "${top.heading}", and should be ${want}`);
  else if (own.length > 1) problems.push(`CHANGELOG.md has ${own.length} sections for ${version}`);
  else {
    if (top !== own[0]) problems.push(`"${top.heading}" sits above ${version} in CHANGELOG.md: fold it in, or give it its own version`);
    if (!isDate(own[0].date ?? "")) problems.push(`the heading of ${version} has no date: write it as ${want}`);
    if (!own[0].body) problems.push(`the section of ${version} in CHANGELOG.md is empty`);
  }
  return problems;
}

/**
 * Hard-wrapped Markdown with each paragraph and list item on one line. A release's text keeps every
 * line break it is given, as a comment does, so a changelog wrapped at 100 columns would show ragged.
 * Fences, tables, headings and a line that ends in two spaces stay as they are.
 */
export function unwrap(markdown) {
  const out = [];
  let fenced = false;
  let joins = false; // whether the line before can take a continuation
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) { fenced = !fenced; joins = false; out.push(line); continue; }
    if (fenced) { out.push(line); continue; }
    const alone = !line.trim() || /^\s{0,3}#{1,6}\s/.test(line) || /^\s*\|/.test(line) || /^\s*(?:-{3,}|\*{3,})\s*$/.test(line);
    const starts = alone || /^\s*(?:[-*+]|\d+[.)])\s/.test(line) || /^\s*>/.test(line);
    if (joins && !starts) out[out.length - 1] += ` ${line.trim()}`;
    else out.push(line);
    joins = !alone && !/ {2}$/.test(line);
  }
  return out.join("\n");
}

/** The text of a version's release: its title and date, then its changelog section with the links made absolute. */
export function notesOf({ changelog, version, repo = null }) {
  const own = sectionsOf(changelog).find((s) => s.version === version);
  if (!own) throw new Error(`CHANGELOG.md has no section for ${version}`);
  // A relative link in a release resolves against the release's page, not the repository.
  const base = repo ? `https://github.com/${repo}/blob/${version}/` : null;
  const body = base ? own.body.replace(/\]\((?!#|[a-z][a-z\d+.-]*:|\/)(?:\.\/)?([^)\s]+)\)/gi, (_, path) => `](${base}${path})`) : own.body;
  const head = [own.title ? `**${own.title}**` : "", own.date ?? ""].filter(Boolean).join(" — ");
  const notes = `${head ? `${head}\n\n` : ""}${unwrap(body)}\n`;
  if (notes.length <= NOTES_LIMIT) return notes;
  const more = `\n\n…the rest is in ${base ? `[CHANGELOG.md](${base}CHANGELOG.md)` : "CHANGELOG.md"}.\n`;
  return notes.slice(0, notes.lastIndexOf("\n", NOTES_LIMIT - more.length)).trimEnd() + more;
}

/**
 * What only the checkout about to be tagged can say: on main, clean, the same commit as origin's main,
 * and the tag free here and on origin. `git` runs one command and returns its output, or null when it
 * fails; `note` gets what could not be asked.
 */
export function gitProblems(version, git, note = () => {}) {
  const problems = [];
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === null) return ["this is not a git checkout"];
  if (branch !== "main") problems.push(`the checkout is on "${branch}", not main`);
  if (git(["status", "--porcelain"])) problems.push("there are uncommitted changes");
  if (git(["rev-parse", "-q", "--verify", `refs/tags/${version}`])) problems.push(`the tag ${version} already exists: delete it if nothing was released under it, otherwise raise the version`);
  const remote = git(["ls-remote", "origin", "refs/heads/main", `refs/tags/${version}`]);
  if (remote === null) {
    note(`origin could not be asked whether ${version} is already a tag there, or whether its main is this commit`);
    return problems;
  }
  const at = Object.fromEntries(remote.split("\n").filter(Boolean).map((line) => line.split("\t").reverse()));
  if (at[`refs/tags/${version}`]) problems.push(`the tag ${version} is already on origin: delete it there if nothing was released under it, otherwise raise the version`);
  if (at["refs/heads/main"] !== git(["rev-parse", "HEAD"])) problems.push("origin's main is not this commit: push or pull, and let CI pass, before tagging");
  return problems;
}

function main([command, given, ...rest]) {
  const usage = "usage: node scripts/release.js check [tag] | notes <version>";
  const read = (file) => readFileSync(join(ROOT, file), "utf8");
  const git = (args) => {
    try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
  };
  if (rest.length || (command === "notes" && !given) || !["check", "notes"].includes(command)) { console.error(usage); return 2; }
  const changelog = read("CHANGELOG.md");

  if (command === "notes") {
    const repo = process.env.GITHUB_REPOSITORY || /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(git(["remote", "get-url", "origin"]) ?? "")?.[1] || null;
    try { process.stdout.write(notesOf({ changelog, version: given, repo })); } catch (err) { console.error(err.message); return 1; }
    return 0;
  }

  const { version } = JSON.parse(read("package.json"));
  const problems = problemsOf({ version, changelog, tag: given ?? null });
  if (given === undefined) problems.push(...gitProblems(version, git, (line) => console.error(`note: ${line}`)));
  if (problems.length) {
    console.error(`${given ?? version} cannot be released yet:`);
    for (const p of problems) process.env.GITHUB_ACTIONS ? console.log(`::error::${p}`) : console.error(`  - ${p}`);
    return 1;
  }
  console.log(given ? `${given} matches package.json and the changelog` : `${version} is ready. Once CI is green on main:\n\n  git tag ${version}\n  git push origin ${version}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
