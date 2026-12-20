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
import urllib.error
import urllib.request
from datetime import datetime, timezone
import base64
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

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
    # 37: a bare --webhook-url (missing operand) is a config error — the env
    # fallback must NOT silently take over when the flag is present.
    has_webhook_flag = "--webhook-url" in args
    webhook_url = arg_value("--webhook-url") or os.environ.get("PULSE_WEBHOOK_URL") or ""
    if "--annotations" in args or "--quarantine" in args:
        webhook_url = ""
    # 38: ambient PULSE_WEBHOOK_URL must not hijack explicit local modes —
    # --step-summary / --pr-comment write their OWN channel; webhook goes out
    # only when --webhook-url was passed (or no explicit mode was requested).
    explicit_local_mode = ("--step-summary" in args or "--pr-comment" in args) and not has_webhook_flag
    if explicit_local_mode:
        webhook_url = ""
    return {
        "step_summary": "--step-summary" in args,
        "pr_comment": "--pr-comment" in args,
        "webhook_flag_bare": has_webhook_flag and arg_value("--webhook-url") is None,
        "quarantine": "--quarantine" in args,
        "annotations": "--annotations" in args,
        "quarantine_min_runs": arg_value("--quarantine-min-runs") or os.environ.get("PULSE_QUARANTINE_MIN_RUNS") or "2",
        "fail_on_quarantine": "--fail-on-quarantine" in args,
        "webhook_url": webhook_url,
        "webhook_template": arg_value("--webhook-template") or os.environ.get("PULSE_WEBHOOK_TEMPLATE") or "json",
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


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Reject redirects like curl: following one would re-send the payload
    (and provider token headers) to the redirect target. The default
    handler forwards custom headers across origins; fail loudly instead."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url, code, "redirect not allowed (token-bearing request)",
            headers, fp,
        )


def _url_for_diag(url: str) -> str:
    """Scheme+host+path only — no query (may carry a token), no userinfo."""
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc.split('@')[-1]}{p.path}"


def _curl_json(url: str, method: str = "GET", headers: dict | None = None, body: dict | None = None):
    # Native urllib (no child_process) so provider URLs never enter an exec
    # argv — Snyk Code's IndirectCommandInjection taint (origin → argv) is
    # structurally impossible. ≥400 reproduces curl --fail-with-body: raise
    # with the parsed-body detail. URL is never echoed in diagnostics.
    req = urllib.request.Request(
        url,
        data=None if body is None else json.dumps(body).encode("utf-8"),
        method=method,
        headers={
            "Accept": "application/vnd.github+json",
            **({"Content-Type": "application/json"} if body is not None else {}),
            **(headers or {}),
        },
    )
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = f" — {json.loads(e.read().decode('utf-8', 'replace')).get('message', '')}"
        except Exception:
            pass
        raise RuntimeError(f"API {e.code}{detail} ({method} {_url_for_diag(url)})") from None
    return json.loads(raw) if raw.strip() else {}


PROVIDERS = ("github", "gitlab", "bitbucket")


def _remote_url() -> str:
    return subprocess.run(
        ["git", "config", "--get", "remote.origin.url"],
        capture_output=True, text=True, timeout=15,
    ).stdout.strip()


def _remote_host(url: str) -> str | None:
    """Parse the HOST out of both URL-style and SCP-style remotes — substring
    matching misroutes lookalike paths (code.example/github.com/...) (2428)."""
    try:
        if re.match(r"^[a-z][a-z0-9+.-]*://", url, re.I):
            return (urlparse(url).hostname or "").lower()
        m = re.match(r"^[^@]+@([^:/]+):", url)  # git@host:path SCP form
        return m.group(1).lower() if m else None
    except Exception:
        return None


def _detect_provider() -> str | None:
    url = _remote_url()
    if not url:
        return None
    host = _remote_host(url)
    if not host:
        return None
    if host == "github.com" or host.endswith(".github.com"):
        return "github"
    if "gitlab" in host:
        return "gitlab"
    if host == "bitbucket.org" or host.endswith(".bitbucket.org"):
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
        # URL-style (https://gitlab.com/group/project.git), self-hosted
        # subpaths, and SCP-style (git@gitlab.com:group/project.git) must all
        # preserve the full group/subgroup namespace (2429).
        url = _remote_url()
        m = (
            re.search(r"://[^/]+/+(.+?)(?:\.git)?/?$", url)
            or re.search(r"^[^@]+@[^:/]+:(.+?)(?:\.git)?/?$", url)
        )
        if not m:
            console.print("[bold red]pulse-notify: could not derive a GitLab project path from the origin remote[/bold red]")
            sys.exit(2)
        return m.group(1).rstrip("/")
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
        # PRIVATE-TOKEN travels in a header — never let an explicit override
        # send credentials over cleartext (CWE-319). The diagnostic must NOT
        # echo the URL: overrides may embed user:pass (2430).
        if urlparse(base).scheme != "https":
            console.print("[bold red]pulse-notify: GITLAB_API_URL must be https — tokens would transit in plaintext[/bold red]")
            sys.exit(2)
        return (f"{base}/projects/{_repo_slug(provider).replace('/', '%2F')}", {})
    base = os.environ.get("BITBUCKET_API_URL", "https://api.bitbucket.org/2.0")
    # Same cleartext guard for Basic auth; URL never echoed (may carry creds).
    if urlparse(base).scheme != "https":
        console.print("[bold red]pulse-notify: BITBUCKET_API_URL must be https — credentials would transit in plaintext[/bold red]")
        sys.exit(2)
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


def _bitbucket_update(api: str, pr: str, comment_id: str, body: dict, headers: dict) -> None:
    """Bitbucket in-place comment edit requires the current version hash.

    PR-scoped path ({pr}/comments/{id}): the repo-global
    /pullrequests/comments/{id} endpoint resolves a comment REGARDLESS of
    which PR it lives on — a stale marker match on another PR would silently
    edit the wrong thread (2431)."""
    cur = _curl_json(f"{api}/pullrequests/{pr}/comments/{comment_id}", headers=headers)
    body.update({"content": {"raw": body.pop("raw")}, "version": cur.get("version")})
    _curl_json(f"{api}/pullrequests/{pr}/comments/{comment_id}", method="PUT", headers=headers, body=body)


def _pr_comment(dir_: str | None, pr: str | None, marker: str, provider: str | None) -> None:
    provider_explicit = (provider or os.environ.get("PULSE_NOTIFY_PROVIDER") or "").lower() or None
    provider = (provider_explicit or _detect_provider() or "github").lower()
    if not provider_explicit and provider == "github":
        # Explicitness over guessing: an unrecognized origin host is an error,
        # not a silent github assumption — tokens would leak to the wrong API
        # host (2430). Diagnostic prints the HOSTNAME only: a raw remote can
        # embed user:pass.
        url = _remote_url()
        host = _remote_host(url) if url else None
        if url and host and not host.endswith(".github.com") and host != "github.com" \
                and "gitlab" not in host and "bitbucket" not in host:
            console.print(f"[bold red]pulse-notify: origin remote host {host} is not github/gitlab/bitbucket — pass --provider explicitly[/bold red]")
            sys.exit(2)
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
            _bitbucket_update(api, pr, str(existing["id"]), payload, headers)
            console.print(f"[green]pulse-notify: updated PR #{pr} comment {existing['id']}[/green]")
        else:
            created = _curl_json(f"{api}/pullrequests/{pr}/comments", method="POST", headers=headers, body={"content": {"raw": body}})
            console.print(f"[green]pulse-notify: created PR #{pr} comment {created.get('id', '(ok)')}[/green]")





# ---- annotations (::error workflow commands) ---------------------------------
# GitHub renders these as file annotations on the PR/commit — no app token.

WEBHOOK_CAPS = {"slack": 3000, "discord": 2000, "teams": 28000, "json": 60000}


def _esc_prop(v: str) -> str:
    return (str(v).replace("%", "%25").replace("\r", "%0D")
            .replace("\n", "%0A").replace(":", "%3A").replace(",", "%2C"))


def _esc_data(v: str) -> str:
    return str(v).replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def _ini_pulse_value(name: str) -> str | None:
    """Read a --pulse-* option from pytest.ini/tox.cfg/pyproject in pytest's
    option syntax: both `--pulse-x=VAL` and the NEXT-LINE `--pulse-x VAL` (40).
    pytest.ini addopts entries are whitespace tokens, so scan tokens."""
    for ini_name in ("pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml"):
        ini = Path.cwd() / ini_name
        try:
            text = ini.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        tokens = text.split()
        for i, tok in enumerate(tokens):
            key = f"--{name}"
            if tok == key and i + 1 < len(tokens):
                return tokens[i + 1].strip("\"'")
            if tok.startswith(key + "="):
                return tok.split("=", 1)[1].strip("\"'")
    return None


def _report_output_dir(output_dir: str | None) -> str:
    """The reporter's output dir: explicit flag > PULSE_REPORT_DIR > pytest.ini
    --pulse-output-dir > the reporter's DEFAULT ("pulse-report", matching
    plugin.DEFAULT_OUTPUT_DIR — a bare --annotations must open the report dir
    the reporter actually wrote, not CWD; 39/1880)."""
    return (output_dir or os.environ.get("PULSE_REPORT_DIR")
            or _ini_pulse_value("pulse-output-dir")
            or "pulse-report")


def _resolve_report_file(output_dir: str | None) -> str:
    """Configured outputFile aware (pytest.ini --pulse-output-file / default)."""
    base = Path(_report_output_dir(output_dir)).expanduser()
    # PY reporter writes playwright-pulse-report.json under the output dir;
    # a pytest.ini may override via --pulse-output-file=... (option syntax both
    # forms, thread 40).
    name = _ini_pulse_value("pulse-output-file") or "playwright-pulse-report.json"
    return str(base / name)


def _annotations(output_dir: str | None) -> None:
    report_path = _resolve_report_file(output_dir)
    try:
        with open(report_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as e:
        console.print(f"[bold red]pulse-notify: cannot read report at {report_path}: {e}[/bold red]")
        sys.exit(2)
    bad = [t for t in data.get("results") or []
           if (t.get("final_status") or t.get("status")) in ("failed", "flaky")]
    for t in bad:
        st = t.get("final_status") or t.get("status")
        file_ = _esc_prop(t.get("spec_file") or "unknown.spec")
        title = _esc_prop(f"Pulse {st}")
        name_flat = " ".join(str(t.get("name") or "").split())[:180]
        msg_first = str(t.get("errorMessage") or "").splitlines()[0][:160] if t.get("errorMessage") else ""
        msg = f"{st.upper()}: {name_flat}" + (f" — {msg_first}" if msg_first else "")
        print(f"::error file={file_},line=1,title={title}::{_esc_data(msg)}")
    if not bad:
        console.print("[green]pulse-notify: no failed/flaky tests — no annotations to emit[/green]")


# ---- generic webhook emitter ---------------------------------------------------
# One hardened outbound path, four body shapes; URL never echoed on failure.

def _clamp_for(template: str, text: str) -> str:
    cap = WEBHOOK_CAPS.get(template, WEBHOOK_CAPS["json"])
    limit = max(cap - 300, 500)
    if len(text) <= limit:
        return text
    return text[: limit - 20] + "\n… [truncated to fit the provider payload cap]"


def _webhook_body(template: str, raw_text: str) -> dict:
    text = _clamp_for(template, raw_text)
    now = datetime.now(timezone.utc).isoformat()
    if template == "slack":
        return {"text": _clamp_for(template, "Pulse test run brief"),
                "blocks": [{"type": "section", "text": {"type": "mrkdwn", "text": text}}]}
    if template == "discord":
        return {"content": text}
    if template == "teams":
        return {"type": "message",
                "attachments": [{"contentType": "application/vnd.microsoft.card.thumbnail",
                                 "content": {"title": "Pulse test run brief", "text": text}}]}
    return {"text": text, "source": "pulse-notify", "template": "json", "ts": now}


def _webhook(url: str, template: str, output_dir: str | None) -> None:
    if not url:
        console.print("[bold red]pulse-notify: --webhook-url requires a URL operand (or set PULSE_WEBHOOK_URL)[/bold red]")
        sys.exit(2)
    if not re.match(r"^https?://", url, re.I):
        console.print("[bold red]pulse-notify: webhook URL must start with http:// or https://[/bold red]")
        sys.exit(2)
    allowed = ("json", "slack", "discord", "teams")
    if template not in allowed:
        console.print(f"[bold red]pulse-notify: --webhook-template must be one of {', '.join(allowed)}[/bold red]")
        sys.exit(2)
    text = _brief_text(output_dir)
    body = _webhook_body(template, text)
    # 15: read the HTTP status SEPARATELY from transport errors — no
    # --fail-with-body, so a 404 doesn't masquerade as a network failure.
    # 14: the URL is never echoed in any diagnostic below.
    # Native urllib (no child_process): the URL can never enter an exec argv
    # (Snyk Code IndirectCommandInjection taint structurally impossible).
    req = urllib.request.Request(
        url, data=json.dumps(body).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        opener = urllib.request.build_opener(_NoRedirect)
        with opener.open(req, timeout=60) as resp:
            http_status = resp.status
    except urllib.error.HTTPError as e:
        # A redirect refusal lands here via _NoRedirect — a delivered
        # response is not a transport error, so report its status plainly.
        http_status = e.code  # noqa: SIM105 — status is handled below
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        console.print(f"[bold red]pulse-notify: webhook delivery failed (network/transport, {type(e).__name__}) — template {template}[/bold red]")
        sys.exit(2)
    if not (200 <= http_status < 300):
        console.print(f"[bold red]pulse-notify: webhook rejected with HTTP {http_status} — check the endpoint ({template} body shape)[/bold red]")
        sys.exit(2)
    console.print(f"[green]pulse-notify: brief delivered via webhook ({template}) — HTTP {http_status}[/green]")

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
    # 16: EXACT identity match only — substring matching once skipped
    # `test_login` when only `test_login_admin` was quarantined. The reporter
    # strips parametrize suffixes from titles, so nodeids carry a suffix the
    # display name lacks: compare with the SAME suffix-stripping rule.
    print("    def _norm(nodeid: str) -> str:")
    print("        base = nodeid.split(\"[\", 1)[0]")
    print("        return base.rsplit(\"::\", 1)[-1]")
    print("    @pytest.fixture(autouse=True)")
    print("    def _pulse_quarantine(request):")
    print("        \"\"\"Skip ONLY tests whose exact identity is quarantined.\"\"\"")
    print("        path = str(request.node.fspath)")
    print("        name = _norm(request.node.nodeid)")
    print("        for q in QUARANTINED:")
    print("            q_name = q.rsplit(\" [\", 1)[0] if q.endswith(\"]\") else q")
    print("            proj = q.rsplit(\" [\", 1)[1][:-1] if q.endswith(\"]\") else None")
    print("            if name == q_name and (proj is None or proj in path or proj in request.node.keywords):")
    print("                pytest.skip(\"Quarantined: recurring flake — see Pulse brief\")")
    print()
    # 42: a display title (`test_auth > test_auth.py > test_login`) breaks
    # `pytest -k` — reproduce via the pytest NODE ID instead.
    worst = cands[0]
    nodeid = worst.get("identity") or worst.get("name") or ""
    nodeid = str(nodeid).split(" [")[0].replace(" > ", "::")
    print(f"Reproduce the worst offender first: pytest {json.dumps(nodeid)}")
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
    if a.pop("webhook_flag_bare", False):
        console.print("[bold red]pulse-notify: --webhook-url requires a URL operand (or set PULSE_WEBHOOK_URL)[/bold red]")
        sys.exit(2)
    if a["quarantine"]:
        _quarantine(a["outputdir"], a["quarantine_min_runs"], a["fail_on_quarantine"])
        return
    if a["annotations"]:
        _annotations(a["outputdir"])
        return
    if a["webhook_url"]:
        template = str(a.get("webhook_template") or "json").lower()
        _webhook(a["webhook_url"], template, a["outputdir"])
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
