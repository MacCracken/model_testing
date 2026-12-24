// Small shared helpers. Kept dependency-free.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The checkout this file sits in: where the price table, the playbooks and the gates are read
// from whatever directory the process was started in.
export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Parse KEY=VALUE lines the way a shell sourcing the file would read them: comments and blanks
// are ignored, a leading `export` is dropped, a quoted value ends at its closing quote, and an
// unquoted one at a ` #` comment. `export OPENAI_API_KEY=…` used to define a variable named
// "export OPENAI_API_KEY", and `KEY=value # note` sent the note out as part of the key. Inside the
// value nothing is interpreted — an API key containing "%" must not be URL-decoded.
export function parseEnvText(raw) {
  const parsed = {};
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const key = t.slice(0, eq).trim().replace(/^export\s+/, "");
    let val = t.slice(eq + 1).trim();
    const quote = val[0] === '"' || val[0] === "'" ? val[0] : null;
    // The closing quote is the next one not behind a backslash (a quoted command may quote inside itself).
    let close = -1;
    for (let i = 1; quote && i < val.length && close === -1; i++) {
      if (val[i] === "\\") i++;
      else if (val[i] === quote) close = i;
    }
    if (close !== -1) val = val.slice(1, close);
    // A "#" is a comment only after whitespace: http://host/x#frag and a key with a # in it stay whole.
    else if (!quote) val = val.replace(/\s+#.*$/, "");
    parsed[key] = val;
  }
  return parsed;
}

// The `.env` a process reads: the working directory's, else the checkout's own. Every documented
// command runs from the checkout, where the two are the same file; a scheduler that starts
// `node /path/to/src/cli.js …` from elsewhere found the price table and the gates but not the keys
// or LOCAL_ENDPOINTS, and ran without the clients they define.
//
// `BENCH_ENV_FILE` names another file, and an empty value means none. Under Node's test runner none
// is read unless one is named: a test must never pick up the developer's keys — with them, a test
// that lists providers asks the real routes for their models on every `npm test`.
export function envFilePath({ cwd = process.cwd(), root = PROJECT_ROOT, exists = existsSync, env = process.env } = {}) {
  if (env.BENCH_ENV_FILE !== undefined) return env.BENCH_ENV_FILE ? resolve(cwd, env.BENCH_ENV_FILE) : null;
  if (env.NODE_TEST_CONTEXT) return null;
  const here = resolve(cwd, ".env");
  return exists(here) ? here : resolve(root, ".env");
}

let cachedEnvFile = null;

// Read that `.env` once. A missing file is simply {} — unless it was named: a BENCH_ENV_FILE that
// cannot be read (a typo, a name relative to another directory) is said once on stderr, where a
// `--json` report is not, and the process goes on without it. In silence the run lost its keys
// and its LOCAL_ENDPOINTS, and the only word on it was "<KEY> is not set" or "unknown provider".
export function loadEnvFile() {
  if (cachedEnvFile) return cachedEnvFile;
  let path = null;
  try {
    path = envFilePath();
    cachedEnvFile = path ? parseEnvText(readFileSync(path, "utf8")) : {};
  } catch (err) {
    if (path && process.env.BENCH_ENV_FILE) process.stderr.write(`BENCH_ENV_FILE: cannot read ${path} (${err?.code ?? err?.message ?? err}) — no env file loaded\n`);
    cachedEnvFile = {};
  }
  return cachedEnvFile;
}

// Look up one setting: a real environment variable wins, then `.env`, then the fallback.
export function envValue(key, fallback = "") {
  const fromProcess = process.env[key];
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess;
  return loadEnvFile()[key] || fallback;
}
