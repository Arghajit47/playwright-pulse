"""pulse-notify — CI emitters for pytest-pulse-report.

  pulse-notify --step-summary [--outputDir <dir>]
    Append the run brief markdown to $GITHUB_STEP_SUMMARY (prints the brief
    with a notice when the env var is absent — safe locally).

  pulse-notify --pr-comment [--pr <n>] [--outputDir <dir>] [--marker <tag>]
              [--provider github|gitlab|bitbucket]
    Post the run brief as a PR/MR comment (or update the existing comment
    identified by the Pulse marker — one persistent comment, never duplicated).

    Provider is auto-detected from the origin remote; override with --provider.
      github     GH_TOKEN / GITHUB_TOKEN, or the host's git credential helper.
                 Repo from GITHUB_REPOSITORY or remote (github.com[:/]owner/repo).
      gitlab     GITLAB_TOKEN (api scope). GITLAB_API_URL overrides
                 https://gitlab.com/api/v4. Repo from CI_PROJECT_ID or remote path.
      bitbucket  BITBUCKET_TOKEN as "user:app-password" (Basic auth).
                 BITBUCKET_API_URL overrides https://api.bitbucket.org/2.0.
                 Repo from remote path (owner/repo[.git] is stripped).
"""

from __future__ import annotations

import json
import base64
import os
import re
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

    # --annotations/--quarantine are explicit modes: flag presence clears any
    # ambient PULSE_WEBHOOK_URL (an empty env value must not hijack them).
    webhook_url = arg_value("--webhook-url") or os.environ.get("PULSE_WEBHOOK_URL") or ""
    if "--annotations" in args or "--quarantine" in args:
        webhook_url = ""
    return {
        "step_summary": "--step-summary" in args,
        "pr_comment": "--pr-comment" in args,
        "quarantine": "--quarantine" in args,
        "annotations": "--annotations" in args,
        "quarantine_min_runs": arg_value("--quarantine-min-runs") or os.environ.get("PULSE_QUARANTINE_MIN_RUNS") or "2",
        "fail_on_quarantine": "--fail-on-quarantine" in args,
        "webhook_url": webhook_url,
        "pr": arg_value("--pr"),
        "outputdir": arg_value("--outputDir") or arg_value("-o"),
        "marker": arg_value("--marker") or MARKER_DEFAULT,
        "provider": arg_value("--provider"),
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


PROVIDERS = ("github", "gitlab", "bitbucket")


def _remote_url() -> str:
    return subprocess.run(
        ["git", "config", "--get", "remote.origin.url"],
        capture_output=True, text=True, timeout=15,
    ).stdout.strip()


def _detect_provider() -> str | None:
    url = _remote_url()
    if "github.com" in url:
        return "github"
    if "gitlab" in url:
        return "gitlab"
    if "bitbucket.org" in url:
        return "bitbucket"
    return None


def _auth_token(provider: str) -> str | None:
    env_names = {
        "github": ("GH_TOKEN", "GITHUB_TOKEN"),
        "gitlab": ("GITLAB_TOKEN",),
        "bitbucket": ("BITBUCKET_TOKEN",),
    }
    for name in env_names[provider]:
        val = os.environ.get(name)
        if val:
            return val
    if provider == "github":  # git credential helper is github-only
        cred = subprocess.run(
            ["git", "credential", "fill"],
            input="protocol=https\nhost=github.com\n",
            capture_output=True, text=True, timeout=30,
        ).stdout
        for line in cred.splitlines():
            if line.startswith("password="):
                return line[len("password="):]
    return None


def _repo_slug(provider: str) -> str:
    if provider == "github":
        env = os.environ.get("GITHUB_REPOSITORY")
        if env:
            return env
        m = re.search(r"github\.com[:/](.+?)(?:\.git)?$", _remote_url())
        if not m:
            console.print("[bold red]pulse-notify: origin remote is not a github.com repository[/bold red]")
            sys.exit(2)
        return m.group(1)
    if provider == "gitlab":
        if os.environ.get("CI_PROJECT_ID") and os.environ.get("GITLAB_API_URL"):
            return os.environ["CI_PROJECT_ID"]
        m = re.search(r"gitlab[^/]*/(.+?)(?:\.git)?$", _remote_url())
        if not m:
            console.print("[bold red]pulse-notify: could not derive a GitLab project path from the origin remote[/bold red]")
            sys.exit(2)
        return m.group(1)
    m = re.search(r"bitbucket\.org[:/](.+?)(?:\.git)?$", _remote_url())
    if not m:
        console.print("[bold red]pulse-notify: could not derive a Bitbucket workspace/repo from the origin remote[/bold red]")
        sys.exit(2)
    return m.group(1)


def _provider_api(provider: str) -> tuple[str, dict]:
    """(api_base, default headers) per provider."""
    if provider == "github":
        return (f"https://api.github.com/repos/{_repo_slug(provider)}",
                {"X-GitHub-Api-Version": "2022-11-28"})
    if provider == "gitlab":
        base = os.environ.get("GITLAB_API_URL", "https://gitlab.com/api/v4")
        return (f"{base}/projects/{_repo_slug(provider).replace('/', '%2F')}", {})
    base = os.environ.get("BITBUCKET_API_URL", "https://api.bitbucket.org/2.0")
    return (f"{base}/repositories/{_repo_slug(provider)}", {})


def _headers(provider: str, token: str) -> dict:
    if provider == "gitlab":
        return {"PRIVATE-TOKEN": token}
    if provider == "bitbucket":
        return {"Authorization": "Basic " + __import__("base64").b64encode(token.encode()).decode()}
    return {"Authorization": f"Bearer {token}"}


def _provider_endpoints(provider: str, api: str, pr: str) -> tuple[str, str | None]:
    """(list_url, update_tpl or None if provider can't update)."""
    if provider == "github":
        return (f"{api}/issues/{pr}/comments?per_page=100",
                f"{api}/issues/comments/{{id}}")
    if provider == "gitlab":
        return (f"{api}/merge_requests/{pr}/notes?per_page=100",
                f"{api}/merge_requests/{pr}/notes/{{id}}")
    return (f"{api}/pullrequests/{pr}/comments?pagelen=100", None)  # bitbucket update needs version; handled separately


def _bitbucket_update(api: str, comment_id: str, body: dict, headers: dict) -> None:
    """Bitbucket in-place comment edit requires the current version hash."""
    cur = _curl_json(f"{api}/pullrequests/comments/{comment_id}", headers=headers)
    body.update({"content": {"raw": body.pop("raw")}, "version": cur.get("version")})
    _curl_json(f"{api}/pullrequests/comments/{comment_id}", method="PUT", headers=headers, body=body)


def _pr_comment(dir_: str | None, pr: str | None, marker: str, provider: str | None) -> None:
    provider = (provider or _detect_provider() or "github").lower()
    if provider not in PROVIDERS:
        console.print(f"[bold red]pulse-notify: unknown provider '{provider}' — choose from {', '.join(PROVIDERS)}[/bold red]")
        sys.exit(2)
    token = _auth_token(provider)
    if not token:
        console.print(f"[bold red]pulse-notify: no token for {provider} (see module docstring for env names).[/bold red]")
        sys.exit(2)
    brief = _brief_text(dir_)
    body = f"{marker}\n{brief}"

    if provider == "github":
        api, extra = _provider_api(provider)
        headers = {**_headers(provider, token), **extra}
        if not pr:
            ref = os.environ.get("GITHUB_REF_NAME") or ""
            m = re.search(r"#(\d+)$", ref)
            pr = m.group(1) if m else None
        if not pr:
            console.print("[bold red]pulse-notify: --pr <number> required outside Actions.[/bold red]")
            sys.exit(2)
        list_url, update_tpl = _provider_endpoints(provider, api, pr)
        existing = next(
            (c for c in _curl_json(list_url, headers=headers)
             if (c.get("body") or "").strip().startswith(marker)),
            None,
        )
        if existing:
            _curl_json(update_tpl.format(id=existing["id"]), method="PATCH", headers=headers, body={"body": body})
            console.print(f"[green]pulse-notify: updated PR #{pr} comment {existing['id']}[/green]")
        else:
            created = _curl_json(f"{api}/issues/{pr}/comments", method="POST", headers=headers, body={"body": body})
            console.print(f"[green]pulse-notify: created PR #{pr} comment {created.get('id', '(ok)')}[/green]")

    elif provider == "gitlab":
        api, extra = _provider_api(provider)
        headers = _headers(provider, token)
        if not pr:
            ref = os.environ.get("CI_MERGE_REQUEST_IID") or os.environ.get("GITLAB_MR") or ""
            pr = ref or None
        if not pr:
            console.print("[bold red]pulse-notify: --pr <merge-request-iid> required (or CI_MERGE_REQUEST_IID in GitLab CI).[/bold red]")
            sys.exit(2)
        list_url, update_tpl = _provider_endpoints(provider, api, pr)
        notes = _curl_json(list_url, headers=headers)
        notes = notes.get("body") if isinstance(notes, dict) else notes
        existing = next(
            (n for n in (notes or [])
             if (n.get("body") or "").strip().startswith(marker)),
            None,
        )
        if existing:
            _curl_json(update_tpl.format(id=existing["id"]), method="PUT", headers=headers, body={"body": body})
            console.print(f"[green]pulse-notify: updated MR !{pr} note {existing['id']}[/green]")
        else:
            created = _curl_json(f"{api}/merge_requests/{pr}/notes", method="POST", headers=headers, body={"body": body})
            console.print(f"[green]pulse-notify: created MR !{pr} note {created.get('id', '(ok)')}[/green]")

    else:  # bitbucket
        api, extra = _provider_api(provider)
        headers = _headers(provider, token)
        if not pr:
            ref = os.environ.get("BITBUCKET_PR_ID") or ""
            pr = ref or None
        if not pr:
            console.print("[bold red]pulse-notify: --pr <pullrequest-id> required (or BITBUCKET_PR_ID in Pipelines).[/bold red]")
            sys.exit(2)
        list_url, _tpl = _provider_endpoints(provider, api, pr)
        page = _curl_json(list_url, headers=headers)
        comments = page.get("values", [])
        # Bitbucket updates create new comment *versions*; editing replaces content.
        existing = next(
            (c for c in comments
             if (c.get("content", {}).get("raw") or "").strip().startswith(marker)),
            None,
        )
        if existing:
            payload = {"raw": body}
            _bitbucket_update(api, str(existing["id"]), payload, headers)
            console.print(f"[green]pulse-notify: updated PR #{pr} comment {existing['id']}[/green]")
        else:
            created = _curl_json(f"{api}/pullrequests/{pr}/comments", method="POST", headers=headers, body={"content": {"raw": body}})
            console.print(f"[green]pulse-notify: created PR #{pr} comment {created.get('id', '(ok)')}[/green]")



# ---- quarantine emitter ------------------------------------------------------
# Tests misbehaving N consecutive runs get a ready-to-apply skip fixture.
# Advisory by default; --fail-on-quarantine exits 1 for CI-post flows.

def _quarantine(output_dir: str | None, min_runs_raw: str | bool, fail_on: str | bool) -> None:
    try:
        min_runs = int(str(min_runs_raw))
    except (TypeError, ValueError):
        min_runs = -1
    if min_runs < 1:
        console.print("[bold red]pulse-notify: --quarantine-min-runs needs a positive integer[/bold red]")
        sys.exit(2)
    q = _readiness_for_dir(output_dir or str(_mcp_output_dir()), min_runs)
    if q["count"] == 0:
        console.print("[green]pulse-notify: no quarantine candidates — no test crossed the consecutive-bad threshold[/green]")
        return
    cands = q["candidates"]
    entries = ",\n    ".join(
        f"{json.dumps(c['identity'])},  # {c['consecutiveBadRuns']} consecutive bad runs; last passed: {c['lastPassed'] or 'never in window'}"
        for c in cands
    )
    print("# 🔒 Quarantine candidates")
    print()
    print(f"{q['count']} test(s) misbehaved in {q['minRuns']}+ consecutive runs (window: {q['windowRuns']}). Flake is not a one-off — quarantine while triaging:")
    print()
    print("# conftest.py — Pulse quarantine (generated; remove entries as they pass 3+ runs)")
    print("import pytest")
    print()
    print("QUARANTINED = {")
    print("    " + entries + ",")
    print("}")
    print()
    print("@pytest.fixture(autouse=True)")
    print("def _pulse_quarantine(request):")
    print("    \"\"\"Skip quarantined tests by name match (titlePath + [project]).\"\"\"")
    print("    ident = request.node.name")
    print("    if ident in QUARANTINED or any(ident in q for q in QUARANTINED):")
    print("        pytest.skip(\"Quarantined: recurring flake — see Pulse brief\")")
    print()
    worst = cands[0]["name"].strip()
    print(f"Reproduce the worst offender first: pytest -k {json.dumps(worst)}")
    print()
    print("_Remove entries as they pass 3+ consecutive runs — pulse_quarantine_readiness shows the streak decay._")
    if fail_on:
        console.print(f"[yellow]pulse-notify: {q['count']} quarantine candidate(s) — exiting 1 (--fail-on-quarantine)[/yellow]")
        sys.exit(1)


def _mcp_output_dir() -> str:
    import pytest_pulse.mcp_server as m
    return str(m.OUTPUT_DIR)


def _readiness_for_dir(dir_: str, min_runs: int) -> dict:
    """Run t_quarantine_readiness against an explicit dir (scoped override)."""
    import pytest_pulse.mcp_server as m
    orig = m.OUTPUT_DIR
    m.OUTPUT_DIR = Path(dir_).expanduser().resolve()
    try:
        return m.t_quarantine_readiness({}, {"minRuns": min_runs})
    finally:
        m.OUTPUT_DIR = orig

def main(argv: list[str] | None = None) -> None:
    a = _parse_args(argv)
    if a["quarantine"]:
        _quarantine(a["outputdir"], a["quarantine_min_runs"], a["fail_on_quarantine"])
        return
    if a["step_summary"]:
        _step_summary(a["outputdir"])
        return
    if a["pr_comment"]:
        _pr_comment(a["outputdir"], a["pr"], str(a["marker"]), a["provider"])
        return
    console.print("pulse-notify: pass --step-summary or --pr-comment (see module docstring).")
    sys.exit(2)


if __name__ == "__main__":
    main()
