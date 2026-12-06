#!/usr/bin/env node
/**
 * playwright-pulse GitHub emitters.
 *
 *   pulse-notify --step-summary [--outputDir <dir>]
 *     Append the run brief markdown to $GITHUB_STEP_SUMMARY (no-op with a
 *     notice when the env var is absent — safe locally).
 *
 *   pulse-notify --pr-comment [--pr <n>] [--outputDir <dir>] [--marker <tag>]
 *     Post the run brief as a PR comment (or update the existing comment
 *     identified by the marker). Auth: GH_TOKEN/GITHUB_TOKEN env, or the
 *     host's git credential helper (same route Pulse's own automation uses).
 *     Repo derived from GITHUB_REPOSITORY or the origin remote.
 */
import * as fs from "fs/promises";
import path from "path";
import { execFileSync } from "child_process";
import { briefTextForCli } from "./pulse-mcp-server.mjs";

let chalk = null;
try {
  chalk = (await import("chalk")).default;
} catch {
  chalk = { red: (s) => s, green: (s) => s, yellow: (s) => s, dim: (s) => s };
}

const MARKER_DEFAULT = "<!-- pulse-report-comment -->";
const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (f) => args.includes(f);

/** Shell out to curl so TLS handling matches the host keychain behavior. */
function curlJson(url, opts = {}) {
  const cmd = ["curl", "-s", "-X", opts.method || "GET", ...["-H", "Accept: application/vnd.github+json"]];
  for (const [k, v] of Object.entries(opts.headers || {})) cmd.push("-H", `${k}: ${v}`);
  if (opts.body) cmd.push("--data", JSON.stringify(opts.body));
  cmd.push(url);
  const out = execFileSync(cmd[0], cmd.slice(1), { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
  return out ? JSON.parse(out) : {};
}

/** Resolve repo slug from env or origin remote (never logged, never printed). */
function repoSlug() {
  const fromEnv = process.env.GITHUB_REPOSITORY;
  if (fromEnv) return fromEnv;
  const url = execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf-8" }).trim();
  const m = url.match(/github\.com[:/](.+?)(?:\.git)?$/);
  if (!m) throw new Error("origin remote is not a github.com repository");
  return m[1];
}

/** Bearer token: env first, then the host's git credential helper. */
function authToken() {
  const envTok = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (envTok) return envTok;
  const cred = execFileSync("git", ["credential", "fill"], {
    input: `protocol=https\nhost=github.com\n`,
    encoding: "utf-8",
    timeout: 30000,
  });
  const pass = cred.split("\n").find((l) => l.startsWith("password="));
  return pass ? pass.slice("password=".length) : null;
}

async function doStepSummary(dir) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) {
    console.log(chalk.yellow("pulse-notify: GITHUB_STEP_SUMMARY not set — printing brief instead."));
    console.log(await briefTextForCli(dir));
    return;
  }
  const md = await briefTextForCli(dir);
  await fs.appendFile(file, `\n${md}\n`);
  console.log(chalk.green(`pulse-notify: brief appended to $GITHUB_STEP_SUMMARY`));
}

async function doPrComment(dir) {
  const token = authToken();
  if (!token) {
    console.error(chalk.red("pulse-notify: no GH_TOKEN/GITHUB_TOKEN and no stored git credential."));
    process.exit(2);
  }
  const slug = repoSlug();
  let pr = argValue("--pr");
  if (!pr) {
    pr = process.env.GITHUB_REF_NAME?.match(/#(\d+)/)?.[1] || null;
  }
  if (!pr) {
    console.error(chalk.red("pulse-notify: --pr <number> required outside Actions."));
    process.exit(2);
  } 
  const api = `https://api.github.com/repos/${slug}`;
  const headers = { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
  const marker = argValue("--marker") || MARKER_DEFAULT;
  const body = `${marker}\n${await briefTextForCli(dir)}`;

  // Find an existing Pulse comment to update instead of spamming duplicates.
  // Match on the marker prefix alone — author "type" is "Bot" only for CI
  // tokens; user-credential comments have user.type "User". The marker is
  // Pulse-specific, so it is the safer key.
  const existing = curlJson(`${api}/issues/${pr}/comments?per_page=100`, { headers }).find(
    (c) => c.body?.trim().startsWith(marker)
  );
  if (existing) {
    curlJson(`${api}/issues/comments/${existing.id}`, { method: "PATCH", headers, body: { body } });
    console.log(chalk.green(`pulse-notify: updated PR #${pr} comment ${existing.id}`));
  } else {
    const created = curlJson(`${api}/issues/${pr}/comments`, { method: "POST", headers, body: { body } });
    console.log(chalk.green(`pulse-notify: created PR #${pr} comment ${created.id || "(ok)"}`));
  }
}

async function main() {
  const dir = argValue("--outputDir") || process.env.PULSE_REPORT_DIR || null;
  if (has("--step-summary")) return doStepSummary(dir);
  if (has("--pr-comment")) return doPrComment(dir);
  console.error("pulse-notify: pass --step-summary or --pr-comment (see script header).");
  process.exit(2);
}

main().catch((e) => {
  console.error(chalk.red(`pulse-notify: ${e.message}`));
  process.exit(2);
});
