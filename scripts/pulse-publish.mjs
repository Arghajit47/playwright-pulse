#!/usr/bin/env node
/** pulse-publish — host a self-contained Pulse report (roadmap item 20).
 *
 *  npx pulse-publish [--outputDir <dir>] [--branch gh-pages] [--message "..."]
 *  npx pulse-publish --s3-bucket <name> [--outputDir <dir>] [--prefix pulse/]
 *
 *  gh-pages: orphan-branch publish via a temp worktree (no history pollution).
 *  s3: shells to `aws s3 sync` (awscli must be on PATH).
 *  The report dir must be self-contained (default: pulse-report/ with
 *  playwright-pulse-report.json + html + attachments).
 */
import { execFileSync } from "child_process";
import * as fsSync from "fs";
import path from "path";

const argv = process.argv.slice(2);
const argIndex = (f) => argv.indexOf(f);
const argValue = (f) => (argIndex(f) >= 0 ? argv[argIndex(f) + 1] : undefined);
const has = (f) => argIndex(f) >= 0;

let chalk;
try {
  chalk = (await import("chalk")).default;
} catch {
  // depth-safe noop chalk (same pattern as terminal-logo.mjs)
  const handler = {
    get: (_t, prop) => {
      if (prop === "bold" || prop === "dim" || prop === "red" || prop === "green" || prop === "yellow") {
        return new Proxy(() => "", handler);
      }
      return "";
    },
  };
  chalk = new Proxy(() => "", handler);
}

function sh(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
  } catch (e) {
    const detail = (e.stderr || e.message || "").split("\n")[0].slice(0, 200);
    throw new Error(`${cmd} ${args[0] || ""} failed: ${detail}`);
  }
}

async function main() {
  const dir = path.resolve(argValue("--outputDir") || process.env.PULSE_REPORT_DIR || "pulse-report");
  const index = path.join(dir, "pulse-report.html");
  const report = path.join(dir, "playwright-pulse-report.json");
  if (!fsSync.existsSync(report) && !fsSync.existsSync(index)) {
    console.error(chalk.red(`pulse-publish: ${dir} has no playwright-pulse-report.json / pulse-report.html — nothing to publish`));
    process.exit(2);
  }

  if (has("--s3-bucket")) {
    const bucket = argValue("--s3-bucket");
    if (!bucket) {
      console.error(chalk.red("pulse-publish: --s3-bucket requires a bucket name operand"));
      process.exit(2);
    }
    const prefix = argValue("--prefix") || "";
    sh("aws", ["s3", "sync", dir, `s3://${bucket}/${prefix}`, "--delete", "--no-progress"], { stdio: "inherit" });
    console.log(chalk.green(`pulse-publish: synced ${dir} → s3://${bucket}/${prefix}`));
    return;
  }

  // gh-pages (default)
  const branch = argValue("--branch") || "gh-pages";
  const message = argValue("--message") || `Pulse report ${new Date().toISOString()}`;
  let repoRoot;
  try {
    repoRoot = sh("git", ["rev-parse", "--show-toplevel"]);
  } catch {
    console.error(chalk.red("pulse-publish: not inside a git repository — gh-pages publishing pushes via git"));
    process.exit(2);
  }
  let remote = "origin";
  try { remote = sh("git", ["config", "--get", `branch.${process.env.PULSE_PUBLISH_BASE || "main"}.remote`]) || "origin"; } catch { /* default */ }
  const worktree = path.join(repoRoot, ".pulse-publish-worktree");
  try {
    fsSync.rmSync(worktree, { recursive: true, force: true });
    // orphan worktree on the publish branch without touching the checkout
    sh("git", ["worktree", "add", "--detach", worktree]);
    sh("git", ["-C", worktree, "checkout", "--orphan", branch]);
    // replace worktree contents with the report dir
    for (const entry of fsSync.readdirSync(worktree)) {
      if (entry === ".git") continue;
      fsSync.rmSync(path.join(worktree, entry), { recursive: true, force: true });
    }
    // copy CONTENTS (not the dir itself) — cpSync(dir, worktree) fails when
    // worktree is inside dir (worktree lives under repoRoot; report dirs can
    // be the repo root in scratch pipelines). Move entries one by one.
    for (const entry of fsSync.readdirSync(dir)) {
      if (entry === ".pulse-publish-worktree" || entry === ".git" || entry === ".pulse-publish") continue;
      fsSync.cpSync(path.join(dir, entry), path.join(worktree, entry), { recursive: true });
    }
    sh("git", ["-C", worktree, "add", "-A"]);
    sh("git", ["-C", worktree, "commit", "-m", message, "--no-verify"]);
    if (has("--dry-run")) {
      console.log(chalk.yellow("pulse-publish: --dry-run — worktree contents verified, skipping push"));
      console.log(chalk.blue(JSON.stringify({ branch, files: fsSync.readdirSync(worktree).filter((f) => f !== ".git") })));
      process.exit(0);
    }
    sh("git", ["-C", worktree, "push", remote, branch, "--force"]);
    console.log(chalk.green(`pulse-publish: pushed ${dir} → ${remote}/${branch}`));
    const slug = (() => {
      try {
        const url = sh("git", ["config", "--get", "remote.origin.url"]);
        const m = url.match(/github\.com[:/](.+?)(?:\.git)?$/);
        return m ? m[1] : null;
      } catch { return null; }
    })();
    if (slug) {
      console.log(chalk.dim(`live at https://${slug.split("/")[0]}.github.io/${slug.split("/")[1]}/`));
    }
  } finally {
    try {
      sh("git", ["worktree", "remove", "--force", worktree]);
    } catch { /* best-effort cleanup */ }
  }
}

main().catch((e) => {
  console.error(chalk.red(`pulse-publish: ${e.message}`));
  process.exit(2);
});
