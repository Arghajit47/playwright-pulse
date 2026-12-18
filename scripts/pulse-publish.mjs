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
import { execFileSync, spawnSync } from "child_process";
import * as fsSync from "fs";
import os from "os";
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

// Non-throwing git probe (ls-remote / show-ref): returns {ok, stdout}.
function spawnSyncOutput(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  return { ok: r.status === 0, stdout: (r.stdout || "").toString() };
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
  const worktree = path.join(os.tmpdir(), `.pulse-publish-wt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fsSync.rmSync(worktree, { recursive: true, force: true });
    sh("git", ["worktree", "add", "--detach", worktree]);
    // Branch selection (mirrors the PY port): the detached worktree MUST end
    // ON the publication branch — `--orphan` fails when a prior publish left
    // the local ref behind ("branch already exists"), and show-ref from a
    // detached worktree sees parent-repo refs, so the ref must be CHECKED OUT.
    let remoteHead = null;
    const lsRemote = spawnSyncOutput("git", ["ls-remote", remote, branch], { cwd: worktree });
    if (lsRemote.ok) remoteHead = (lsRemote.stdout.trim().split(/\s+/) || [null])[0];
    if (remoteHead) {
      // remote branch exists → fetch & rebuild on top (history preserved,
      // never rewound by a fresh orphan force-push)
      sh("git", ["fetch", remote, branch], { cwd: worktree });
      sh("git", ["checkout", "-B", branch, "FETCH_HEAD"], { cwd: worktree });
    } else if (spawnSyncOutput("git", ["show-ref", "--verify", `refs/heads/${branch}`], { cwd: worktree }).ok) {
      // prior publish left the local ref → reuse it (idempotent re-runs)
      sh("git", ["-C", worktree, "checkout", branch]);
    } else {
      sh("git", ["-C", worktree, "checkout", "--orphan", branch]);
    }
    // replace worktree contents with the report dir
    for (const entry of fsSync.readdirSync(worktree)) {
      if (entry === ".git") continue;
      fsSync.rmSync(path.join(worktree, entry), { recursive: true, force: true });
    }
    // copy CONTENTS (not the dir itself) — cpSync(dir, worktree) fails when
    // worktree is inside dir (worktree lives under repoRoot; report dirs can
    // be the repo root in scratch pipelines). Move entries one by one.
    for (const entry of fsSync.readdirSync(dir)) {
      if (entry === ".pulse-publish-worktree" || entry === ".git" || entry === ".pulse-publish" || entry === path.basename(worktree)) continue;
      fsSync.cpSync(path.join(dir, entry), path.join(worktree, entry), { recursive: true });
    }
    sh("git", ["-C", worktree, "add", "-A"]);
    // --allow-empty: republishing identical content must still update the
    // remote timestamp, not die with "nothing to commit" (rc 1)
    sh("git", ["-C", worktree, "commit", "-m", message, "--no-verify", "--allow-empty"]);
    if (has("--dry-run")) {
      console.log(chalk.yellow("pulse-publish: --dry-run — worktree contents verified, skipping push"));
      console.log(chalk.blue(JSON.stringify({ branch, files: fsSync.readdirSync(worktree).filter((f) => f !== ".git") })));
      // plain return (NOT process.exit): finally must still run so the
      // per-invocation worktree is removed even on dry-run
      return;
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
