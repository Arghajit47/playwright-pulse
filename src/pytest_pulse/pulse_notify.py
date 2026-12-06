"""pulse-notify — GitHub emitters for pytest-pulse-report.

  pulse-notify --step-summary [--outputDir <dir>]
    Append the run brief markdown to $GITHUB_STEP_SUMMARY (prints the brief
    with a notice when the env var is absent — safe locally).

  pulse-notify --pr-comment [--pr <n>] [--outputDir <dir>] [--marker <tag>]
    Post the run brief as a PR comment (or update the existing comment
    identified by the Pulse marker). Auth: GH_TOKEN/GITHUB_TOKEN env, or the
    host's git credential helper. Repo derived from GITHUB_REPOSITORY or the
    origin remote.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from rich.console import Console

console = Console(stderr=True)

MARKER_DEFAULT = "<!-- pulse-report-comment -->"
REPORT_FILE = "playwright-pulse-report.json"


def _brief_text(output_dir: str | None) -> str:
    """Import the shared brief formatter from the MCP server (ONE formatter)."""
    from .mcp_server import brief_text_for_cli

    return brief_text_for_cli(output_dir)


def _parse_args(argv: list[str] | None) -> dict[str, str | bool]:
    args = list(sys.argv[1:] if argv is None else argv)

    def arg_value(flag: str) -> str | None:
        if flag in args:
            i = args.index(flag)
            if i + 1 < len(args):
                return args[i + 1]
        return None

    return {
        "step_summary": "--step-summary" in args,
        "pr_comment": "--pr-comment" in args,
        "pr": arg_value("--pr"),
        "outputdir": arg_value("--outputDir") or arg_value("-o"),
        "marker": arg_value("--marker") or MARKER_DEFAULT,
    }


def _step_summary(dir_: str | None) -> None:
    text = _brief_text(dir_)
    file = os.environ.get("GITHUB_STEP_SUMMARY")
    if not file:
        console.print("[yellow]pulse-notify: GITHUB_STEP_SUMMARY not set — printing brief instead.[/yellow]")
        print(text)
        return
    with open(file, "a", encoding="utf-8") as fh:
        fh.write(f"\n{text}\n")
    console.print("[green]pulse-notify: brief appended to $GITHUB_STEP_SUMMARY[/green]")


def _curl_json(url: str, method: str = "GET", headers: dict | None = None, body: dict | None = None):
    cmd = ["curl", "-s", "-X", method, "-H", "Accept: application/vnd.github+json"]
    for k, v in (headers or {}).items():
        cmd += ["-H", f"{k}: {v}"]
    if body is not None:
        cmd += ["--data", json.dumps(body)]
    cmd.append(url)
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout
    return json.loads(out) if out.strip() else {}


def _repo_slug() -> str:
    env = os.environ.get("GITHUB_REPOSITORY")
    if env:
        return env
    url = subprocess.run(
        ["git", "config", "--get", "remote.origin.url"],
        capture_output=True, text=True, timeout=15,
    ).stdout.strip()
    import re
    m = re.search(r"github\.com[:/](.+?)(?:\.git)?$", url)
    if not m:
        console.print("[bold red]pulse-notify: origin remote is not a github.com repository[/bold red]")
        sys.exit(2)
    return m.group(1)


def _auth_token() -> str | None:
    env = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if env:
        return env
    cred = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n",
        capture_output=True, text=True, timeout=30,
    ).stdout
    for line in cred.splitlines():
        if line.startswith("password="):
            return line[len("password="):]
    return None


def _pr_comment(dir_: str | None, pr: str | None, marker: str) -> None:
    token = _auth_token()
    if not token:
        console.print("[bold red]pulse-notify: no GH_TOKEN/GITHUB_TOKEN and no stored git credential.[/bold red]")
        sys.exit(2)
    slug = _repo_slug()
    if not pr:
        ref = os.environ.get("GITHUB_REF_NAME") or ""
        m = None
        import re
        m = re.search(r"#(\d+)$", ref)
        pr = m.group(1) if m else None
    if not pr:
        console.print("[bold red]pulse-notify: --pr <number> required outside Actions.[/bold red]")
        sys.exit(2)
    api = f"https://api.github.com/repos/{slug}"
    headers = {"Authorization": f"Bearer {token}", "X-GitHub-Api-Version": "2022-11-28"}
    body = f"{marker}\n{_brief_text(dir_)}"

    # Find an existing Pulse comment to update instead of spamming duplicates.
    # Match on the marker prefix alone — author "type" is "Bot" only for CI
    # tokens; user-credential comments have user.type "User". The marker is
    # Pulse-specific, so it is the safer key.
    existing_comments = _curl_json(f"{api}/issues/{pr}/comments?per_page=100", headers=headers)
    existing = next(
        (c for c in existing_comments if (c.get("body") or "").strip().startswith(marker)),
        None,
    )
    if existing:
        _curl_json(f"{api}/issues/comments/{existing['id']}", method="PATCH", headers=headers, body={"body": body})
        console.print(f"[green]pulse-notify: updated PR #{pr} comment {existing['id']}[/green]")
    else:
        created = _curl_json(f"{api}/issues/{pr}/comments", method="POST", headers=headers, body={"body": body})
        console.print(f"[green]pulse-notify: created PR #{pr} comment {created.get('id', '(ok)')}[/green]")


def main(argv: list[str] | None = None) -> None:
    a = _parse_args(argv)
    if a["step_summary"]:
        _step_summary(a["outputdir"])
        return
    if a["pr_comment"]:
        _pr_comment(a["outputdir"], a["pr"], str(a["marker"]))
        return
    console.print("pulse-notify: pass --step-summary or --pr-comment (see module docstring).")
    sys.exit(2)


if __name__ == "__main__":
    main()
