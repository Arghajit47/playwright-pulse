# pytest-pulse-report

> **Python port of [playwright-pulse](https://github.com/Arghajit47/playwright-pulse)** — the same rich interactive dashboard, now for **pytest-playwright** (and plain pytest).

[![PyPI version](https://badge.fury.io/py/pytest-pulse-report.svg)](https://pypi.org/project/pytest-pulse-report/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## Features

| Feature | Description |
| :--- | :--- |
| **Same JSON format** | 100 % compatible with the JS reporter's output format |
| **Interactive HTML report** | Dark-themed dashboard with Highcharts charts |
| **Self-contained static report** | All assets embedded — share a single `.html` file |
| **Email summary** | Lightweight HTML email + optional full-report attachment |
| **Step recording** | `@step` decorator and `pulse_step` context manager |
| **Severity & tags** | `@pytest.mark.pulse_severity` / `@pytest.mark.pulse_tag` |
| **Artifact collection** | Auto-discovers screenshots / videos / traces from pytest-playwright |
| **pytest-xdist** | Each worker writes a shard; master merges them |
| **Sequential runs** | Accumulate reports across runs with `--pulse-no-reset` |
| **AI Failure Analyzer** | Client-side Claude / OpenAI analysis in the report |
| **MCP server** | Built-in Model Context Protocol server — AI agents analyze your report via 14 tools and five pulse:// resources, zero dependencies |
| **Trend history** | Archive runs for historical charts |
| **CI quality gate** | `pulse-gate` — newly-broken / flaky-budget / duration-drift policy, exit 1 blocks the pipeline |
| **GitHub emitters** | `pulse-notify` — run brief to `$GITHUB_STEP_SUMMARY` or a persistent PR comment |
| **Stability analytics** | `stabilityScore`, per-test `flakeRatePercent`, `failureLedger` via `pulse_get_trends` (MCP) |
| **Playbook hints** | Failure groups carry concrete remediation strategies (timeout/locator/network/assertion/…) |
| **Pass-rate prediction** | `pulse_predict` — least-squares trend over the archived window; projects when a `passRateFloor` policy is breached |
| **Quarantine** | `pulse-notify --quarantine` — emits the exact-identity skip set for tests misbehaving in N+ consecutive runs; `pulse_quarantine_readiness` (MCP) tracks streak decay |

---

## Installation

```bash
pip install pytest-pulse-report
# Optional: image compression
pip install pytest-pulse-report[compression]
```

The plugin is auto-registered via the `pytest11` entry point — no `conftest.py` changes needed.

---

## Quick start

```bash
# Run your tests
pytest tests/ --pulse-output-dir=pulse-report

# Generate the interactive HTML report
generate-pulse-report

# Open pulse-report/playwright-pulse-static-report.html
```

---

## Configuration

### Command-line options

| Option | Default | Description |
| :--- | :--- | :--- |
| `--pulse-output-dir` | `pulse-report` | Output directory |
| `--pulse-output-file` | `playwright-pulse-report.json` | JSON filename |
| `--pulse-no-reset` | — | Accumulate reports across runs |
| `--pulse-individual-subdir` | `pulse-results` | Sub-dir for individual run JSONs |
| `--pulse-description` | — | Custom text in report header |
| `--pulse-logo` | — | Path to a custom logo image |

### pytest.ini / pyproject.toml

```ini
[pytest]
addopts = --pulse-output-dir=pulse-report --pulse-description="My CI Suite"
```

---

## Step Recording

### ⚡ Super Easy Mode: The `@step` Decorator

The most efficient way to record steps, especially within Page Object Models (POM). No fixtures needed.

```python
from pytest_pulse import step

class LoginPage:
    def __init__(self, page):
        self.page = page

    @step("Login to Application")
    def login(self, username, password):
        self.enter_credentials(username, password)
        self.submit_form()

    @step("Enter Credentials")
    def enter_credentials(self, username, password):
        self.page.fill("#user", username)
        self.page.fill("#pass", password)

    @step("Submit Login Form")
    def submit_form(self):
        self.page.click("#login-button")
```

### The `pulse_step` Context Manager

Ideal for wrapping specific blocks of code directly inside your test functions.

```python
from pytest_pulse import pulse_step

def test_example(page):
    with pulse_step("Navigate to Home Page"):
        page.goto("https://example.com")
        
    with pulse_step("Perform Search"):
        page.fill("#search", "Playwright Pulse")
        page.press("#search", "Enter")
        
    with pulse_step("Verify Results"):
        assert page.is_visible(".results-count")
```

### Attaching Files with `pulse_attach`

You can manually attach any file (logs, CSVs, custom screenshots) to the test result using the `pulse_attach` fixture.

```python
def test_export(page, pulse_attach):
    page.click("#export-csv")
    pulse_attach("/tmp/export.csv")
```

---

## Markers

```python
import pytest

@pytest.mark.pulse_severity("Critical")   # Minor / Low / Medium / High / Critical
@pytest.mark.pulse_tag("smoke")
@pytest.mark.pulse_tag("regression")
@pytest.mark.pulse_annotation("jira", "PROJ-123")
def test_checkout(page, pulse_step):
    with pulse_step("Go to checkout"):
        page.goto("/checkout")
    with pulse_step("Fill in payment"):
        page.fill("#card", "4242424242424242")
    with pulse_step("Submit order"):
        page.click("#pay")
        page.wait_for_url("**/confirmation")
```

---

## CLI commands

| Command | Description |
| :--- | :--- |
| `generate-pulse-report` | Self-contained static HTML (all assets embedded) |
| `generate-report` | Dynamic HTML (references `attachments/` dir) |
| `merge-pulse-report` | Merge sharded or sequential reports |
| `send-email` | Send report via SMTP |
| `generate-email-report` | Lightweight email summary HTML |
| `generate-trend` | Archive current run for trend history |
| `pulse-mcp` | MCP server for AI agents (14 tools, 5 resources + SSE, 3 prompts) |
| `pulse-gate` | CI quality gate — exits 1 on newly-broken vs baseline, flake budget (`--max-flaky`), or duration drift (`--drift-pct`); `--history-dir` (archives may sit anywhere — artifact dir, mounted/shared volume), `--skip-drift`, `--require-baseline`, `--baseline-ts`; refuses stale reports (exit 2) |
| `pulse-notify` | CI emitters — `--step-summary` appends the brief to `$GITHUB_STEP_SUMMARY`; `--pr-comment [--pr N] [--provider github|gitlab|bitbucket]` posts/updates one persistent PR/MR comment (marker-keyed, never duplicated; provider auto-detected from the origin remote) |

All commands accept `--outputDir / -o` flag.

These are the complete option lists — every flag composes with every other in a single invocation (e.g. `pulse-gate --history-dir ./ci-history --max-flaky 2 --skip-drift`). Full per-flag text: `pulse-gate --help`.

CI runs don't keep `history/` between jobs: fetch your archives first (downloaded CI artifact / mounted shared volume) and point the gate at them with `pulse-gate --history-dir <dir>` (or `PULSE_HISTORY_DIR` env — MCP `pulse_get_trends` honors it too). Archives must be named `trend-<epoch>.json`, directly inside that directory; with none, gate exits 2 under `--require-baseline`, else passes without newly-broken/drift checks.

---

## 🆕 New in 1.0.3 — prediction, quarantine, multi-provider CI, MCP streaming

**Pass-rate prediction (`pulse_predict`)** — the MCP server fits a least-squares line to your archived pass rates and projects when a `passRateFloor` policy will be breached:

```
pulse_predict({ passRateFloor: 90 })
→ "Pass rate degrading at -5.24%/run — breaches the 90.0% floor in ~1 run."
```

Honest verdicts (`improving` / `degrading` / `flat`) — a flat series never projects a breach from noise.

**Quarantine workflow (`pulse-notify --quarantine`)** — lists tests that misbehaved in `--quarantine-min-runs` (default 2)+ consecutive archived runs, emits a ready-to-paste `QUARANTINED` set + an autouse fixture that skips by exact nodeid identity (parametrize-suffix aware, never over-skips `test_login` when only `test_login_admin` is quarantined), and `--fail-on-quarantine` exits 1 for CI. Track streak decay via the `pulse_quarantine_readiness` MCP tool.

**Multi-provider CI emitters** — `pulse-notify --pr-comment` auto-detects GitHub, GitLab and Bitbucket from the origin remote (URL and `git@host:` SCP forms, self-hosted via `GITLAB_API_URL`/`BITBUCKET_API_URL`); comment updates are PR-scoped and marker-keyed. Both API overrides must be `https` — cleartext overrides exit 2 and the URL is never echoed (credentials can't leak through the error path). `--annotations` routes failed tests to their CODEOWNERS with repo-relative spec paths.

**MCP streaming + hardening** — 14 read-only tools, five `pulse://` resources (incl. `pulse://trace/<id>` for every traced test) and SSE updates for `pulse://runs/latest` on every archive change; trace attachment sandbox rejects symlink escapes, sessions expire and are re-validated, history watcher follows `PULSE_HISTORY_DIR`.

---

## 🔌 MCP Server (AI Agents)

pytest-pulse-report ships a built-in **Model Context Protocol** server so AI agents (Cursor, Claude, VS Code, Hermes, or any MCP client) can analyze your test reports conversationally — no more digging through the report folder like a needle in a haystack.

Zero dependencies — pure-stdlib JSON-RPC 2.0 over stdio, same tool set as the JS reporter's server.

### 1. Add to your MCP client config

```json
{
  "mcpServers": {
    "pytest-pulse": {
      "command": "pulse-mcp",
      "args": ["--outputDir", "./pulse-report"]
    }
  }
}
```

Omit `--outputDir` to auto-detect from your `pytest.ini` / `pyproject.toml` (or set the `PULSE_REPORT_DIR` env var). `python -m pytest_pulse.mcp_server --outputDir ./pulse-report` works too.

### 2. Available tools

| Tool                       | What it does |
|----------------------------|--------------|
| `pulse_get_summary`        | Run totals, pass rate, duration, browsers, environment — start here |
| `pulse_list_tests`         | Compact test list; filter by status / file / name / browser, paginated |
| `pulse_get_test`           | Full detail for one test: error, stack, steps, stdout, retry history, attachments |
| `pulse_get_failure_groups` | Clusters failures by normalized error signature — "12 failures = 3 unique root causes"; each group carries a `playbookHint` remediation strategy |
| `pulse_get_attachment`     | Lists attachments for a test; can return the screenshot image itself |
| `pulse_get_trace`          | Locates the trace.zip for a test and the command to open it |
| `pulse_get_trends`         | Windows pass-rate history (`runs:` 1–15); `stabilityScore` 0–100, per-test `flakeRatePercent`, cumulative `failureLedger`, newly-broken in the latest run |
| `pulse_inspect_trace`      | **Reads inside the trace.zip**: action timeline with selectors, durations, source lines, and the failing action's error |
| `pulse_diagnose`           | One-call triage: error evidence + retry drift (flake indicator) + cross-run recurrence + trace evidence |
| `pulse_compare_runs`       | What changed vs the last run: newly broken / fixed / still broken |
| `pulse_get_performance`    | Slowest tests & steps, total test time, retry-wasted time |
| `pulse_get_brief`          | Ready-to-paste markdown standup brief — headline, Stability & Flakiest lines, failure summary with playbook hints, what-changed vs last run |
| `pulse_predict`            | **New in 1.0.3** — least-squares pass-rate trend; projects when a `passRateFloor` policy is breached |
| `pulse_quarantine_readiness` | Consecutive-run bad-streak scanner: identities misbehaving in `minRuns`+ archived runs (quarantine candidates) |

### 3. One-click prompts

MCP clients (Claude Desktop, Cursor) can invoke curated workflows directly:

- **pulse-analyze-failures** — summary → failure groups → diagnose the biggest group → recommended fixes
- **pulse-standup-brief** — one call, a standup-ready brief of the latest run
- **pulse-fix-plan** — prioritized fix plan ordered by impact (count × recurrence)

### 4. Typical agent flow

```
pulse_get_summary  →  pulse_get_failure_groups  →  pulse_get_test  →  pulse_diagnose  →  pulse_get_trends
```

The server is **read-only**, mtime-cached (re-reads the report the moment it changes on disk — picks up CI re-runs), and sandboxes all file access to the report directory.

---

## Email sending

Set environment variables (supports `.env` files via `python-dotenv`):

```bash
PULSE_MAIL_HOST=gmail          # gmail | outlook | smtp
PULSE_MAIL_USERNAME=you@gmail.com
PULSE_MAIL_PASSWORD=app_password
RECIPIENT_EMAIL_1=team@example.com
RECIPIENT_EMAIL_2=boss@example.com
```

```bash
send-email --attach-html
```

---

## pytest-playwright integration

When **pytest-playwright** is installed, the plugin automatically:

1. Detects the browser name from the `browser_name` fixture / callspec params
2. Scans pytest-playwright's `--output` directory (default: `test-results`) for screenshots, videos and traces after each test
3. Copies and optionally compresses those artefacts into `pulse-report/attachments/`

```bash
pytest tests/ --browser chromium --video on --screenshot on \
  --pulse-output-dir=pulse-report
generate-pulse-report
```

---

## pytest-xdist (parallel runs)

```bash
pytest tests/ -n 4 --pulse-output-dir=pulse-report
generate-pulse-report
```

Each worker writes a temporary shard file. The master process merges all shards at session end.

---

## Sequential runs (`--pulse-no-reset`)

```bash
pytest tests/smoke/ --pulse-no-reset
pytest tests/regression/ --pulse-no-reset
merge-pulse-report   # combines both into one report
generate-pulse-report
```

---

## JSON report format

The output JSON is **identical** to the JS playwright-pulse format, so existing tooling (CI dashboards, the JS `generate-pulse-report` script, etc.) works without changes.

---

## Github repository

Learning from the documentation or, the readme file sometimes is a big ask. So I have created this repository to serve as a quick reference for the users. Here is the link to the Github repository:

[pytest-playwright](https://github.com/Arghajit47/pytest-playwright)

## Author

**Arghajit Singha** — [playwright-pulse](https://github.com/Arghajit47/playwright-pulse)
