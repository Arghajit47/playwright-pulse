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
# 43: both generator outputs count as publishable content — the static
# generator writes playwright-pulse-static-report.html, the dynamic one
# playwright-pulse-report.html; the old single-name check failed when only
# one was present.
HTML_OUTPUTS = ("playwright-pulse-static-report.html", "playwright-pulse-report.html", INDEX)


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
    def val(flag: str, required: bool = False) -> str | None:
        # 44: a bare flag (or --flag=... with an empty value) with no operand is
        # a config error — validate here so backend selection never sees None.
        if any(t.startswith(flag + "=") for t in argv):
            v = next(t.split("=", 1)[1] for t in argv if t.startswith(flag + "="))
            if required and not v:
                _err(f"{flag} requires a value operand")
            return v or None
        if flag in argv:
            i = argv.index(flag)
            if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                return argv[i + 1]
            if required:
                _err(f"{flag} requires a value operand")
        return None
    s3_flag_present = any(t == "--s3-bucket" or t.startswith("--s3-bucket=") for t in argv)
    delete_flag = "--delete" in argv
    prefix_flag_present = any(t == "--prefix" or t.startswith("--prefix=") for t in argv)
    if s3_flag_present and delete_flag and not prefix_flag_present:
        # 45: --delete at the BUCKET ROOT would wipe objects outside the report
        # — scope deletion behind an explicit prefix.
        _err("--delete requires --prefix (refusing to delete at the bucket root)")
    return {
        "outputDir": val("--outputDir") or os.environ.get("PULSE_REPORT_DIR") or "pulse-report",
        "branch": val("--branch") or "gh-pages",
        "message": val("--message"),
        "s3_bucket": val("--s3-bucket", required=s3_flag_present),
        "prefix": val("--prefix") or "",
        "dry_run": "--dry-run" in argv,
        "delete": delete_flag,
    }


def _worktree_entries(worktree: Path) -> list:
    return [e.name for e in worktree.iterdir() if e.name != ".git"]


def main() -> None:
    a = _args(sys.argv[1:])
    dir_ = Path(a["outputDir"]).expanduser().resolve()
    report = dir_ / REPORT
    if not report.exists() and not any((dir_ / h).exists() for h in HTML_OUTPUTS):
        _err(f"{dir_} has no {REPORT} or any of {'/'.join(HTML_OUTPUTS)} — nothing to publish")

    if a["s3_bucket"]:
        if shutil.which("aws") is None:
            _err("aws s3 sync failed: awscli not on PATH")
        prefix = a["prefix"]
        target = f"s3://{a['s3_bucket']}/{prefix}".rstrip("/")
        if a["dry_run"]:
            # 52: a preview must not upload/delete — mirror aws's own --dryrun
            _sh(["aws", "s3", "sync", str(dir_), target] + (["--delete"] if a["delete"] else []) + ["--dryrun", "--no-progress"], inherit=True)
            print(f"pulse-publish: --dry-run — previewed s3 sync → {target} (no objects changed)")
            return
        _sh(["aws", "s3", "sync", str(dir_), target] + (["--delete"] if a["delete"] else []) + ["--no-progress"], inherit=True)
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
    # 46: unique per-invocation worktree — never rmtree a path we did not
    # create (a user dir / another publish could live there).
    worktree = Path(tempfile.mkdtemp(prefix=".pulse-publish-wt-"))
    _sh(["git", "worktree", "add", "--detach", str(worktree)])
    try:
        # A prior publish/dry-run leaves the orphan branch ref behind; switch
        # to it if present (it points at the last publish tree) so re-runs are
        # idempotent — first run creates it (orphan), later runs reuse it.
        # Branch selection (threads 46/48): the detached worktree MUST end on
        # the publication branch — `git show-ref` sees refs shared with the
        # parent repo even though the worktree is on DETACHED HEAD, so checking
        # the ref without checking it out would stage/commit on the wrong HEAD.
        probe = subprocess.run(["git", "ls-remote", remote, branch],
                               capture_output=True, text=True, cwd=str(worktree))
        remote_head = (probe.stdout.split() or [None])[0]
        if remote_head:
            # remote branch exists → fetch & rebuild on top (never rewind:
            # a fresh orphan force-push would discard its history)
            _sh(["git", "fetch", remote, branch], cwd=str(worktree))
            _sh(["git", "checkout", "-B", branch, "FETCH_HEAD"], cwd=str(worktree))
            # clear the fetched tree; files below re-populate it
            for entry in _worktree_entries(worktree):
                pth = worktree / entry
                if pth.is_dir():
                    shutil.rmtree(pth, ignore_errors=True)
                else:
                    pth.unlink(missing_ok=True)
        else:
            # no remote branch: reuse the local ref when a prior publish left
            # one (points at the last publish tree → idempotent re-runs),
            # else start a fresh orphan
            local = subprocess.run(["git", "show-ref", "--verify", f"refs/heads/{branch}"],
                                   capture_output=True, text=True, cwd=str(worktree))
            if local.returncode == 0:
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
        # 47: trust the INDEX, not the copy loop — a git exclude rule can keep
        # an untracked file out of `add -A` while it still sits on disk.
        staged = [l[3:] for l in _sh(["git", "diff", "--cached", "--name-only", "--no-renames"],
                                     cwd=str(worktree)).splitlines() if l.strip()]
        # use ls-files for the FULL staged set (add -A may also match nothing new)
        staged_full = _sh(["git", "ls-files", "--cached"], cwd=str(worktree)).splitlines()
        if not staged_full:
            _err("git add staged 0 files — check .gitignore/.gitignore excludes; nothing publishable")
        for rep_file in (REPORT, ):
            if rep_file in (p.name for p in dir_.iterdir()) and rep_file not in staged_full:
                _err(f"{rep_file} is not staged — an exclude rule is hiding it from the index")
        # "Nothing to commit" when the tree is unchanged (idempotent re-runs):
        # treat exit 1 with that hint as success; only real failures exit.
        if not a["dry_run"]:
            c = subprocess.run(["git", "commit", "-m", message, "--no-verify"],
                               capture_output=True, text=True, cwd=str(worktree))
            if c.returncode != 0 and "nothing to commit" not in (c.stdout + c.stderr).lower():
                _err(f"git commit failed: {(c.stderr or c.stdout).splitlines()[0][:200]}")
        if a["dry_run"]:
            # 53: no commit above → the publication branch is untouched.
            print("pulse-publish: --dry-run — worktree contents verified, skipping push")
            print(json.dumps({"branch": branch,
                              "files": sorted(p.name for p in worktree.iterdir() if p.name != ".git")}))
            return
        _sh(["git", "push", remote, branch, "--force"], cwd=str(worktree))
        print(f"pulse-publish: pushed {dir_} → {remote}/{branch}")
        import re as _re
        # 49: derive the Pages hint from the REPO THAT RECEIVED THE PUSH —
        # branch.<base>.remote may differ from origin (fork flows).
        push_url = ""
        for cfg in (f"remote.{remote}.url", "remote.origin.url"):
            try:
                u = _sh(["git", "config", "--get", cfg])
                if u:
                    push_url = u
                    break
            except SystemExit:
                continue
        m = _re.search(r"github\.com[:/](.+?)(?:\.git)?$", push_url)
        if m:
            slug = m.group(1)
            parts = slug.split("/")
            owner = parts[0]
            repo = parts[1] if len(parts) > 1 else ""
            site = f"https://{owner}.github.io/{repo}/"
            # point at an html file that ACTUALLY exists in the published tree
            html = next((h for h in HTML_OUTPUTS if (dir_ / h).exists()), None)
            print(f"live at {site}{html if html else ''}")
    finally:
        shutil.rmtree(worktree, ignore_errors=True)
        subprocess.run(["git", "worktree", "prune"], cwd=root,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
