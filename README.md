# Playwright Pulse Report

> **[Playwright Pulse Documentation](https://arghajit47.github.io/playwright-pulse/)** — Full guides for [Playwright report](https://arghajit47.github.io/playwright-pulse/javascript/) generation, [Pytest reporting](https://arghajit47.github.io/playwright-pulse/python/) generation.

[![NPM Version](https://img.shields.io/npm/v/@arghajit/playwright-pulse-report.svg)](https://www.npmjs.com/package/@arghajit/playwright-pulse-report)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![NPM Downloads](https://img.shields.io/npm/dm/@arghajit/playwright-pulse-report.svg)](https://www.npmjs.com/package/@arghajit/playwright-pulse-report)

![Playwright Pulse Report](https://ocpaxmghzmfbuhxzxzae.supabase.co/storage/v1/object/public/images/pulse-report/playwright-pulse-report.png)

_The ultimate Playwright reporter — Interactive dashboard with historical trend analytics, CI/CD-ready standalone HTML reports, and sharding support for scalable test execution._

## [Live Demo](https://arghajit47.github.io/playwright-pulse/demo.html)

## ![Features](https://ocpaxmghzmfbuhxzxzae.supabase.co/storage/v1/object/public/images/pulse-report/features.svg)

## **Documentation**: [Pulse Report](https://arghajit47.github.io/playwright-pulse/)

## 🆕 What's New

The latest release turns Pulse from a report you read into a pipeline you can enforce — all features below reuse the run history Pulse already archives, with zero new dependencies.

| Command / Field | What it does |
|-----------------|--------------|
| `pulse-gate` | **CI quality gate — blocks the workflow (exit 1)** when: a test is newly broken vs the baseline archive, flaky tests exceed `--max-flaky` (default 0), or a test is `> --drift-pct` (default 50%) slower than its median over the last `--drift-runs` (default 5) archives. Misconfiguration exits 2 so CI can distinguish "policy failed" from "setup broken". |
| `pulse-notify --step-summary` | Appends the run brief to `$GITHUB_STEP_SUMMARY` — the brief renders natively on the Actions run page. Zero credentials. |
| `pulse-notify --pr-comment` | Posts — or updates the existing — Pulse brief comment on the PR (no duplicate spam). Auth: `GITHUB_TOKEN` in Actions, stored git credential locally. |
| `stabilityScore` | Run-window stability 0–100 in `pulse_get_trends` (MCP). |
| `flakeRatePercent` | Per-test flake rate — the Pareto list of your least trustworthy tests. |
| `failureLedger` | Cumulative accounting: avg failures/run, net status change across the archived window. |
| `playbookHint` | Every failure group now maps its signature to a remediation strategy (timeout → poll windows/races, locator → stale selectors, network → reachability/CORS/mocks…). Rendered in the run brief. |

A typical CI tail — enforce, then explain (in two steps so the summary is
published even when the gate rejects the run, and the gate's exit codes
0/1/2 are preserved for the pipeline):

\`\`\`yaml
- name: Quality gate
  run: npx pulse-gate
- name: Publish brief
  if: always()
  run: npx pulse-notify --step-summary
\`\`\`

(\`npx pulse-gate && npx pulse-notify --step-summary\` works too, but chaining
with \`&&\` skips the brief on a policy breach and \`|| exit 1\` masks the gate's
exit 2 — prefer the two-step form.)

### ⚙️ Opt-in by design — nothing runs automatically

These features **never run on their own**. Your existing flow behaves exactly as before:

1. Tests run → Pulse reporter writes the report (unchanged)
2. `generate-report` builds the HTML + archives history (unchanged — it fails only if *it* errors, never because a test failed, flaked, or got slow)
3. Done. No gate, no notifications, no new behavior anywhere — not in the report, the HTML, the email, or CI.

The gate and notify tools only execute when someone explicitly runs their commands (`npx pulse-gate`, `npx pulse-notify …`). Locally, `pulse-gate` just prints *why* it blocked and returns an error code — it changes nothing else. In CI, it affects the pipeline **only if you add it as a workflow step yourself**.

Ordering matters and is safe: **the report is always generated first; the gate never blocks generation** — it runs as a final quality decision *after* the report exists, and fails the pipeline (marks the workflow red), not the report.

Why opt-in rather than default? A gate with default budgets would suddenly fail CI for teams who never asked for enforcement. Every threshold is configurable (`--max-flaky`, `--drift-pct`, `--drift-runs`, `--skip-drift`), and misconfiguration exits 2 — so the only way the gate "becomes an issue" is if the user chooses to run it, then tunes it to taste.

## Available Scripts

The project provides these utility commands:

| Command                | Description                                                                 |
|------------------------|-----------------------------------------------------------------------------|
| `generate-report`      | Generates playwright-pulse-report.html, Loads screenshots and images dynamically from the attachments/ directory, Produces a lighter HTML file with faster initial load, Requires attachments/ directory to be present when viewing the report                                    |
| `generate-pulse-report`| Generates `playwright-pulse-static-report.html`, Self-contained, no server required, Preserves all dashboard functionality, all the attachments are embedded in the report, no need to have attachments/ directory when viewing the report, with a dark theme and better initial load handling                                            |
| `merge-pulse-report`   | Combines multiple parallel test json reports, basically used in sharding                                     |
| `generate-trend`       | Analyzes historical trends in test results                                  |
| `generate-email-report`| Generates email-friendly report versions                                    |
| `send-email`           | Generates email-friendly report versions & Distributes report via email                                               |
| `pulse-gate`           | CI quality gate — exits 1 on newly-broken vs baseline, flake budget (`--max-flaky`), or duration drift (`--drift-pct`); `--history-dir` reads archives from anywhere (CI artifact / mounted volume; env `PULSE_HISTORY_DIR`), `--skip-drift`, `--baseline-ts`, `--require-baseline`; stale-report guard exits 2. Complete option list — all flags compose in one call |
| `pulse-notify`         | GitHub emitters: `--step-summary` appends the run brief to $GITHUB_STEP_SUMMARY; `--pr-comment` posts/updates the brief on the PR (marker-keyed, never duplicated) |

Run the binaries with npx (`npx pulse-gate`, `npx pulse-notify …`) after installing the package; this repo's manifest also exposes convenience npm scripts — `npm run gate`, `npm run notify:summary`.

**CI history between jobs** (both `pulse-gate` and MCP `pulse_get_trends`): runner disks are
ephemeral — fetch your archives first (`actions/download-artifact`, object-store copy, or a
mounted shared volume) and point the reader at them with `npx pulse-gate --history-dir ./ci-history`
(or `PULSE_HISTORY_DIR` env). Files must be named `trend-<ms>.json`, directly inside that
directory; with none, gate exits 2 under `--require-baseline`, or passes without
newly-broken/drift checks otherwise. The archive writer (`generate-trend`) still writes
inside the report dir — only the reader moved.

## 🛠️ How It Works

1. **Reporter Collection**:

   - Custom reporter collects detailed results during test execution
   - Handles sharding by merging `.pulse-shard-results-*.json` files

2. **JSON Output**:

   - Generates comprehensive `playwright-pulse-report.json`

3. **Visualization Options**:
   - **Static HTML**: Self-contained report file with all data
   - **Email**: Send formatted reports to stakeholders

## 🏁 Quick Start

### 1. Installation

```bash
npm install @arghajit/playwright-pulse-report@latest --save-dev
```

### 2. Configure Playwright

```typescript
// playwright.config.ts
import { defineConfig } from "@playwright/test";
import * as path from "path";

const PULSE_REPORT_DIR = path.resolve(__dirname, "pulse-report");

export default defineConfig({
  reporter: [
    ["list"],
    [
      "@arghajit/playwright-pulse-report",
      {
        outputDir: PULSE_REPORT_DIR,
      },
    ],
  ],
  // Other configurations...
});
```

### 3. Generate Reports

After running tests:

```bash
npx generate-pulse-report  # Generates static HTML
npx send-email            # Sends email report
```

### 4. Custom Output Directory (Optional)

All CLI scripts now support custom output directories, giving you full flexibility over where reports are generated:

```bash
# Using custom directory
npx generate-pulse-report --outputDir {YOUR_CUSTOM_REPORT_FOLDER}
npx generate-report -o test-results/e2e
npx send-email --outputDir custom-pulse-reports

# Using nested paths
npx generate-pulse-report --outputDir reports/integration
npx merge-pulse-report --outputDir {YOUR_CUSTOM_REPORT_FOLDER}
```

**Important:** Make sure your `playwright.config.ts` custom directory matches the CLI script:

![Custom Output Directory](https://ocpaxmghzmfbuhxzxzae.supabase.co/storage/v1/object/public/images/pulse-report/custom-output-directory-config.png)

## 📊 Report Options

### Option 1: Static HTML Report (Embedded Attachments)

```bash
npm run generate-pulse-report
or,
npx generate-pulse-report
```

- Generates `playwright-pulse-static-report.html`
- Self-contained, no server required
- Preserves all dashboard functionality

### Option 2: HTML Report (Attachment-based)

```bash
npm run generate-report
or,
npx generate-report
```

- Generates playwright-pulse-report.html
- Loads screenshots and images dynamically from the attachments/ directory
- Produces a lighter HTML file with faster initial load
- Requires attachments/ directory to be present when viewing the report

### Option 3: Email Report

1. Configure `.env`:

   ```bash
   RECIPIENT_EMAIL_1=recipient1@example.com
   RECIPIENT_EMAIL_2=recipient2@example.com
   # ... up to 5 recipients
   ```

2. Send report:

   ```bash
   npx send-email
   ```

NOTE: Email will be sent with a light-weight html file, which can be opened in mail preview application.

## 🤖 New in 0.3.7 — MCP intelligence, multi-provider CI, quarantine

**Pass-rate prediction (`pulse_predict`)** — the MCP server fits a least-squares line to your archived pass rates and projects when a `passRateFloor` policy will be breached:

```
pulse_predict({ passRateFloor: 90 })
→ "Pass rate degrading at 2.86 pts/run — projecting floor 90% in ~8 run(s)."
```

Honest verdicts (`improving` / `degrading` / `flat`) with no projection from flat data.

**Quarantine workflow (`pulse-notify --quarantine`)** — lists tests that misbehaved in `--quarantine-min-runs` (default 2)+ consecutive archived runs, emits the ready-to-paste `isQuarantined` Set + a `test.beforeEach` hook for a test-loaded fixture module (never `playwright.config.ts`), and `--fail-on-quarantine` exits 1 for CI-post flows.

**Multi-provider PR comments** — `pulse-notify --pr-comment` now auto-detects GitHub, GitLab and Bitbucket from the origin remote (URL and SCP forms, self-hosted via `GITLAB_API_URL`/`BITBUCKET_API_URL`) and posts/updates the marker-keyed brief comment. Both API overrides must be `https` — cleartext overrides exit 2, and the URL is never echoed (credentials can't leak through the error path).

**Annotations with routing** — `pulse-notify --annotations` resolves the report directory from your `playwright.config` (`outputDir`/`outputFile`) and routes failed tests to their CODEOWNERS (repo-relative spec paths, root-anchored globs, `**/` zero-component semantics); annotation messages read the reporter's `errorMessage` field.

**MCP hardening** — 13 read-only tools, five `pulse://` resources, and SSE updates for `pulse://runs/latest`: trace attachment sandbox rejects symlink escapes; session ids validated after an expiry sweep; loopback origins auto-trusted on the localhost bind; history watcher follows `PULSE_HISTORY_DIR` and notifies archive add/replace/delete.

## 🤖 AI Analysis

The dashboard includes AI-powered test analysis that provides:

- Test flakiness detection
- Performance bottlenecks
- Failure pattern recognition
- Suggested optimizations

## 🔌 MCP Server (AI Agents)

Playwright Pulse ships a built-in **Model Context Protocol** server so AI agents (Cursor, Claude, VS Code, Hermes, or any MCP client) can analyze your test reports conversationally — no more digging through the report folder like a needle in a haystack.

### 1. Add to your MCP client config

```json
{
  "mcpServers": {
    "playwright-pulse": {
      "command": "npx",
      "args": ["--yes", "--package", "@arghajit/playwright-pulse-report", "pulse-mcp", "--outputDir", "/absolute/path/to/pulse-report"]
    }
  }
}
```

Omit `--outputDir` to auto-detect from your `playwright.config.ts` (or set the `PULSE_REPORT_DIR` env var).

### 2. Available tools

| Tool                       | What it does                                                                                          |
|----------------------------|--------------------------------------------------------------------------------------------------------|
| `pulse_get_summary`        | Run totals, pass rate, duration, browsers, environments — start here                                    |
| `pulse_list_tests`         | Compact test list; filter by status / file / name / browser, paginated                                 |
| `pulse_get_test`           | Full detail for one test: error, stack, code snippet, step timeline, stdout/stderr, retry history      |
| `pulse_get_failure_groups` | Clusters failures by normalized error signature — "12 failures = 3 unique root causes"                  |
| `pulse_get_attachment`     | Lists screenshots/videos/traces with paths; can return the screenshot image itself                     |
| `pulse_get_trace`          | Playwright trace path + the `npx playwright show-trace` command to open it                              |
| `pulse_get_trends`         | Pass-rate history, consistently flaky tests, tests newly broken in the latest run                       |
| `pulse_inspect_trace`      | **Reads inside the trace.zip**: up to the first 30 timeline actions (selectors, durations, source lines) plus a capped failure list ending in the failing action's error — no other reporter does this for agents |
| `pulse_diagnose`           | One-call triage: error evidence + retry-drift (flake indicator) + cross-run recurrence + trace evidence  |
| `pulse_compare_runs`       | What changed vs the last run: newly broken / fixed / still broken                                       |
| `pulse_get_performance`    | Slowest tests & steps, CI time wasted on retries, per-test duration trend ("login got 38% slower")      |
| `pulse_get_brief`          | Ready-to-paste markdown standup brief of the run, for Slack/email                                       |
| `pulse_predict`            | **New in 0.3.7** — least-squares pass-rate trend; projects when a `passRateFloor` policy is breached     |

### 3. One-click prompts

MCP clients (Claude Desktop, Cursor) can invoke curated workflows directly:

- **pulse-analyze-failures** — summary → failure groups → diagnose biggest group → recommended fixes
- **pulse-standup-brief** — one call, paste the output into Slack
- **pulse-fix-plan** — prioritized fix plan ordered by impact (count × recurrence)

### 4. Typical agent flow

```
pulse_get_summary  →  pulse_get_failure_groups  →  pulse_get_test  →  pulse_get_attachment (includeImage)  →  pulse_get_trends
```

The server is **read-only**, reads the report fresh on every call (picks up CI re-runs), and sandboxes all file access to the report directory. Large screenshots are auto-compressed before being returned as image content blocks.

### 5. After every report generation

The generate commands now print a ready-to-paste `mcpServers` config snippet with your resolved output directory, so wiring an agent to your report is a copy-paste.

## 📧 Send Report to Mail

The `send-email` CLI wraps the full email flow:

- Generates a lightweight HTML summary (`pulse-email-summary.html`) from the latest `playwright-pulse-report.json`.
- Builds a stats table (start time, duration, total, passed, failed, skipped, percentages).
- Sends an email with that summary as both the body and an HTML attachment.

### 1. Configure Recipients

Set up to 5 recipients via environment variables:

```bash
RECIPIENT_EMAIL_1=recipient1@example.com
RECIPIENT_EMAIL_2=recipient2@example.com
RECIPIENT_EMAIL_3=recipient3@example.com
RECIPIENT_EMAIL_4=recipient4@example.com
RECIPIENT_EMAIL_5=recipient5@example.com
```

### 2. Choose Credential Flow

The script supports two ways to obtain SMTP credentials:

**Flow A – Environment-based credentials (recommended)**

Provide mail host and credentials via environment variables:

```bash
PULSE_MAIL_HOST=gmail        # or: outlook
PULSE_MAIL_USERNAME=you@example.com
PULSE_MAIL_PASSWORD=your_app_password
```

- `PULSE_MAIL_HOST` supports `gmail` or `outlook` only.
- For Gmail/Outlook, use an app password or SMTP-enabled credentials.

**Flow B – Default Flow (fallback)**

If the above variables are not set, the script fallbacks to default the mail host for compatibility.

### 3. Run the CLI

Use the default output directory:

```bash
npx send-email
```

Or point to a custom report directory (must contain `playwright-pulse-report.json`):

```bash
npx send-email --outputDir <YOUR_CUSTOM_REPORT_FOLDER>
```

Under the hood, this will:

- Resolve the report directory (from `--outputDir` or `playwright.config.ts`).
- Run `generate-email-report.mjs` to create `pulse-email-summary.html`.
- Use Nodemailer to send the email via the selected provider (Gmail or Outlook).

## ⚙️ CI/CD Integration

### Basic Workflow

```yaml
# .github/workflows/playwright.yml
name: Playwright Tests
on:
  push:
    branches: [ main, master ]
  pull_request:
    branches: [ main, master ]
jobs:
  test:
    timeout-minutes: 60
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with:
        node-version: lts/*
    - name: Install dependencies
      run: npm ci
    - name: Install Playwright Browsers
      run: npx playwright install --with-deps
    - name: Run Playwright tests
      run: npm run test
    - name: Generate Pulse Report
      run: npx generate-report
    - uses: actions/upload-artifact@v4
      if: always()
      with:
        name: pulse-report
        path: pulse-report/
        retention-days: 30
```

For more details, please refer to the [Pulse Report Basic CI/CD Integration](https://arghajit47.github.io/playwright-pulse/advanced-usage.html).

### Sharded Workflow

```yaml
# .github/workflows/playwright.yml
name: Playwright Tests with Pulse Report
on: [push]
jobs:
  test:
    timeout-minutes: 60
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npx playwright test --shard=${{ matrix.shard }}/${{ strategy.job-total }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: pulse-report-shard-${{ matrix.shard }}
          path: pulse-report/
          retention-days: 1

  merge-report:
    needs: test
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci

      # Download all shard artifacts to a single directory
      - uses: actions/download-artifact@v4
        with:
          path: all-reports
          pattern: pulse-report-shard-*

      # Merge all shard reports into a single report
      - run: npx merge-pulse-report -o all-reports

      # Generate the final HTML report
      - run: npx generate-pulse-report -o all-reports

      # Upload the final merged report
      - uses: actions/upload-artifact@v4
        with:
          name: final-playwright-pulse-report
          path: all-reports/
          retention-days: 7
```

For more details, please refer to the [Pulse Report Sharded CI/CD Integration](https://arghajit47.github.io/playwright-pulse/sharding.html).

## 🧠 Notes

- <strong>`npm run generate-report` generates a HTML report ( screenshots/images will be taken in realtime from 'attachments/' directory ).</strong>
- <strong>`npm run generate-pulse-report` generates a fully self-contained static HTML report( All screenshots and images are embedded directly into the HTML using base64 encoding, which simplifies distribution but may result in larger file sizes and longer load times ).</strong>
- Each shard generates its own playwright-pulse-report.json inside pulse-report/.
- Artifacts are named using the shard type (matrix.config.type).
- After the test matrix completes, reports are downloaded, renamed, and merged.
- merge-report is a custom Node.js script that combines all JSON files into one.

## ![Folder-Structure](https://ocpaxmghzmfbuhxzxzae.supabase.co/storage/v1/object/public/images/pulse-report/pulse-folder-structures.svg)

### 🚀 **Upgrade Now**

```bash
npm install @arghajit/playwright-pulse-report@latest
```

---

## ⚙️ Advanced Configuration

### Handling Sequential Test Runs

By default, the reporter will overwrite the `playwright-pulse-report.json` file on each new test run. This is usually what we want. However, if we run tests sequentially in the same job, like this:

```bash
npx playwright test test1.spec.ts && npx playwright test test2.spec.ts
```

By default, In this above scenario, the report from test1 will be lost. To solve this, you can use the resetOnEachRun option.

```javascript
// playwright.config.ts
import { defineConfig } from "@playwright/test";
import * as path from "path";

// Define where the final report JSON and HTML should go
const PULSE_REPORT_DIR = path.resolve(__dirname, "pulse-report"); // Example: a directory in your project root

export default defineConfig({
  reporter: [
    ["list"],
    [
      "@arghajit/playwright-pulse-report",
      {
        outputDir: PULSE_REPORT_DIR,
        // Add this option
        resetOnEachRun: false, // Default is true
      },
    ],
  ],
  // ...
});
```

**How it works when resetOnEachRun: false:**

- On the first run, it saves report-1.json to a pulse-report/pulse-results directory and creates the main playwright-pulse-report.json from it.
- On the second run, it saves report-2.json to the same directory.
- It then automatically reads both report-1.json and report-2.json, merges them, and updates the main playwright-pulse-report.json with the combined results.

***This ensures your final report is always a complete summary of all sequential test runs.***

---

![pulse dashboard](https://ocpaxmghzmfbuhxzxzae.supabase.co/storage/v1/object/public/images/pulse-report/pulse_dashboard_full_icon.png)

**Real-time Playwright Test Monitoring & Analysis**  

A Next.js component & CLI tool for visualizing Playwright test executions. Provides real-time insights, historical trends, and failure analysis.  

**Key Features**:

- Interactive test result visualization  
- Historical trend analysis  
- Failure pattern identification  

**Quick Start**:

```bash
npx pulse-dashboard
  or,
npm run pulse-dashboard
```

*(Run from project root containing `pulse-report/` directory)*  

**NPM Package**: [pulse-dashboard](https://www.npmjs.com/package/pulse-dashboard)

**Tech Stack**: Next.js, TypeScript, Tailwind CSS, Playwright  

*Part of the Playwright Pulse Report ecosystem*

---

## 📬 Support

For issues or feature requests, please [Contact Me](mailto:arghajitsingha47@gmail.com).

---

## 🙌🏼 Thank you

Special Thanks to [@Suman Vishwakarma](https://www.linkedin.com/in/suman-vishwakarma-426108185/), for continuous UAT feedback.

---

<div align="center">Made by Arghajit Singha | MIT Licensed</div>
