#!/usr/bin/env python3
"""pulse-publish — host a self-contained Pulse report.

pulse-publish [--outputDir <dir>] [--branch gh-pages] [--message "..."]
pulse-publish --s3-bucket <name> [--outputDir <dir>] [--prefix pulse/]

gh-pages: orphan-branch publish via a temp worktree (no history pollution).
s3: shells to `aws s3 sync` (awscli must be on PATH).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

REPORT = "playwright-pulse-report.json"
INDEX = "pulse-report.html"


def _err(msg: str) -> None:
    print(f"pulse-publish: {msg}", file=sys.stderr)
    sys.exit(2)


def _sh(cmd: list, inherit: bool = False, cwd: str | None = None) -> str:
    try:
        p = subprocess.run(cmd, cwd=cwd,
                           stdout=None if inherit else subprocess.PIPE,
                           stderr=subprocess.PIPE, text=True,
                           timeout=600)
    except FileNotFoundError:
        _err(f"{cmd[0]} {cmd[1] if cmd else ''} failed: not on PATH")
    if p.returncode != 0:
        detail = (p.stderr or p.stdout or "").splitlines()[0][:200] if (p.stderr or p.stdout) else f"exit {p.returncode}"
        _err(f"{cmd[0]} {cmd[1] if cmd else ''} failed: {detail}")
    return "" if inherit else (p.stdout or "").strip()


def _args(argv: list[str]) -> dict:
    def val(flag: str) -> str | None:
        if flag in argv:
            i = argv.index(flag)
            if i + 1 < len(argv):
                return argv[i + 1]
        return None
    return {
        "outputDir": val("--outputDir") or os.environ.get("PULSE_REPORT_DIR") or "pulse-report",
        "branch": val("--branch") or "gh-pages",
        "message": val("--message"),
        "s3_bucket": val("--s3-bucket"),
        "prefix": val("--prefix") or "",
        "dry_run": "--dry-run" in argv,
    }


def main() -> None:
    a = _args(sys.argv[1:])
    dir_ = Path(a["outputDir"]).expanduser().resolve()
    report = dir_ / REPORT
    index = dir_ / INDEX
    if not report.exists() and not index.exists():
        _err(f"{dir_} has no {REPORT} / {INDEX} — nothing to publish")

    if a["s3_bucket"]:
        if shutil.which("aws") is None:
            _err("aws s3 sync failed: awscli not on PATH")
        prefix = a["prefix"]
        target = f"s3://{a['s3_bucket']}/{prefix}".rstrip("/")
        _sh(["aws", "s3", "sync", str(dir_), target, "--delete", "--no-progress"], inherit=True)
        print(f"pulse-publish: synced {dir_} → {target}")
        return

    # gh-pages (default)
    branch = a["branch"]
    message = a["message"] or f"Pulse report {datetime.now(timezone.utc).isoformat()}"
    try:
        root = _sh(["git", "rev-parse", "--show-toplevel"])
    except SystemExit:
        _err("not inside a git repository — gh-pages publishing pushes via git")
    base = os.environ.get("PULSE_PUBLISH_BASE", "main")
    try:
        probe = subprocess.run(["git", "config", "--get", f"branch.{base}.remote"],
                               capture_output=True, text=True, cwd=root)
        remote = probe.stdout.strip() or "origin"
    except OSError:
        remote = "origin"
    worktree = Path(root) / ".pulse-publish-worktree"
    try:
        if worktree.exists():
            shutil.rmtree(worktree, ignore_errors=True)
        _sh(["git", "worktree", "add", "--detach", str(worktree)])
        # A prior publish/dry-run leaves the orphan branch ref behind; switch
        # to it if present (it points at the last publish tree) so re-runs are
        # idempotent — first run creates it (orphan), later runs reuse it.
        probe = subprocess.run(["git", "show-ref", "--verify", f"refs/heads/{branch}"],
                               capture_output=True, text=True, cwd=str(worktree))
        if probe.returncode == 0:
            _sh(["git", "checkout", branch], cwd=str(worktree))
        else:
            _sh(["git", "checkout", "--orphan", branch], cwd=str(worktree))
        for entry in worktree.iterdir():
            if entry.name == ".git":
                continue
            if entry.is_dir():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
        SKIP = {".pulse-publish-worktree", ".git", ".pulse-publish"}
        for entry in dir_.iterdir():
            if entry.name in SKIP:
                continue
            dest = worktree / entry.name
            if entry.is_dir():
                shutil.copytree(entry, dest)
            else:
                shutil.copy2(entry, dest)
        _sh(["git", "add", "-A"], cwd=str(worktree))
        # "Nothing to commit" when the tree is unchanged (idempotent re-runs):
        # treat exit 1 with that hint as success; only real failures exit.
        c = subprocess.run(["git", "commit", "-m", message, "--no-verify"],
                           capture_output=True, text=True, cwd=str(worktree))
        if c.returncode != 0 and "nothing to commit" not in (c.stdout + c.stderr).lower():
            _err(f"git commit failed: {(c.stderr or c.stdout).splitlines()[0][:200]}")
        if a["dry_run"]:
            print("pulse-publish: --dry-run — worktree contents verified, skipping push")
            print(json.dumps({"branch": branch,
                              "files": sorted(p.name for p in worktree.iterdir() if p.name != ".git")}))
            return
        _sh(["git", "push", remote, branch, "--force"], cwd=str(worktree))
        print(f"pulse-publish: pushed {dir_} → {remote}/{branch}")
        try:
            url = _sh(["git", "config", "--get", "remote.origin.url"])
            import re
            m = re.search(r"github\.com[:/](.+?)(?:\.git)?$", url)
            if m:
                slug = m.group(1)
                owner, repo = slug.split("/", 1)
                print(f"live at https://{owner}.github.io/{repo.split('/')[0] if '/' in repo else repo}/")
        except SystemExit:
            pass
    finally:
        shutil.rmtree(worktree, ignore_errors=True)
        subprocess.run(["git", "worktree", "prune"], cwd=root,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
