# 📜 Changelog

## **Version 0.3.7**

**🚀 Update Highlights**

- **✨ New: `pulse-publish` — self-contained report hosting (roadmap item 20)**: one command publishes a report directory anywhere. **gh-pages mode** (default) stages the report into a temp git worktree and force-pushes the publish branch — branch selection is ls-remote-first: remote branch exists → fetched and rebuilt on top (history preserved, never rewound), prior-run local ref → reused (idempotent re-runs), otherwise a fresh orphan. Failures never poison the checkout, and a prior publish no longer makes the next one die on "branch already exists"; the worktree is unique per invocation and always cleaned up. **S3 mode**: `--s3-bucket` (+ optional `--prefix`) shells to `aws s3 sync --delete`. `--dry-run` verifies the staged worktree and exits without pushing. Prints the live GitHub Pages URL on push.
- **🔒 MCP hardening (mcp-server)**: trace attachment sandbox rejects symlink-chain escapes; session ids validated AFTER an expiry sweep in POST/GET/DELETE (framed 404s, every error carries Content-Length); loopback bind auto-trusts localhost browser origins (port stripped before compare — `localhost:5173` works, non-allowlisted hosts 403); history watcher follows `PULSE_HISTORY_DIR` like reads; deleting the last archive pushes an empty-snapshot notification.
- **✨ Gate/notify/trends fixes**: gate rejects unknown args (exit 2), casts policy/flag operands safely (bad values are config errors, not tracebacks), honors explicit `--drift-pct 0` and policy-file `requireBaseline`; notify split HTTP-status vs transport errors with clean diagnostics, accepts `--pulse-output-dir` from ini files (`=` and space syntax), fails fast when curl is missing; trends CSV guards OWASP formula injection (cells starting `=+-@` are neutralized) and the PNG trend chart always samples the newest run (oldest rows even out, newest bar never silently dropped).
- **📌 Reporter**: spec file paths are repo-relative (fallback basename) in annotations and CODEOWNERS routing.

**🧪 Verification (0.3.7)**

- End-to-end against a real consumer project (juliaHub-assignment, 67 tests: 32 passed / 7 failed / 1 flaky): reporter JSON (retryHistory, ANSI errorMessage, custom logo), `generate-report` HTML (2.3 MB, charts + failures rendered), `generate-trend` archives + csv/json, `pulse-gate` PASS exit 0, stdio MCP 13 tools (`stabilityScore` 88 across 9 archives), `pulse-notify --annotations` (8 annotations), shard `merge-pulse-report` (2×67 → 134 rows), two consecutive real `pulse-publish` pushes to gh-pages (content byte-verified) and the Pages URL serving 200.
- Local build parity: tarball vs registry 0.3.6 diffed per artifact (reporter 8 lines, gate 241, mcp 774, notify 341, trends 122, + pulse-publish new).

## **Version 0.3.6**

**🚀 Update Highlights**

- **✨ New: CI enforcement + agent-grade analytics (all opt-in)**:
  - **`pulse-gate` — CI quality gate**: fails the workflow (exit 1) when a test is **newly broken** vs the baseline archive, flaky tests exceed `--max-flaky` (default 0), or a test is slower than its recent median by more than `--drift-pct` (default 50%, over `--drift-runs` 5). Guards: `--require-baseline` (exit 2 when no history exists instead of silently passing), **stale-report protection** (exit 2 if `playwright-pulse-report.json` predates the newest archive — the gate refuses to judge the wrong run). Misconfiguration exits 2 so CI can distinguish "policy failed" from "setup broken". Fully opt-in — nothing runs automatically; the report is always generated first.
  - **`pulse-gate --history-dir` + `PULSE_HISTORY_DIR` — CI history no longer needs to live inside the report dir**: runner disks are ephemeral; fetch your baseline archives (`actions/download-artifact`, object-store copy, mounted shared volume) and point the gate at them directly (`npx pulse-gate --history-dir ./ci-history`). Files stay `trend-<ms>.json`, read from that directory without copying. With no archives: exit 2 under `--require-baseline`, else pass without newly-broken/drift checks. The MCP `pulse_get_trends` honors the same `PULSE_HISTORY_DIR` env (trends across the fetched archives). The archive *writer* (`generate-trend`) is unchanged and still writes inside the report dir — only the reader moved.
  - **`pulse-notify` — GitHub emitters**: `--step-summary` appends the run brief to `$GITHUB_STEP_SUMMARY` (renders natively on the Actions run page, zero credentials); `--pr-comment` posts — and UPDATES, never spams — the marker-tagged brief comment on a PR (dedup matches by Pulse marker prefix; works with both `github-actions[bot]` CI tokens and user-credential comments). Auth: `GITHUB_TOKEN` in Actions, stored git credential locally.
  - **Trends analytics in `pulse_get_trends` (MCP)**: `stabilityScore` (0–100 per window, outcome-weighted), per-test `flakeRatePercent` (Pareto-sorted list of the least trustworthy tests; counts retries `failedIn` vs flaky `flakyIn`), cumulative `failureLedger` (windowRuns, avgFailuresPerRun, net status change).
  - **`playbookHint` on failure groups**: each failure signature is classified (timeout, locator, network, assertion, overlay/intercept, navigation, detached) and mapped to a remediation strategy, rendered in failure groups and the run brief (`↳` lines). Unknown signatures honestly yield `null` rather than invented advice.

**🚀 Previously in 0.3.6**

- **⚠️ Breaking**: **Node >=20 now required** (was >=18). nodemailer 7.x — shipped in 0.3.5 — carries 18 unpatched HIGH-severity advisories (SMTP command injection, CRLF injection, SSRF, DoS), and the patched line (nodemailer 10) requires Node >=20; sharp 0.35 likewise requires >=20.9. Node 18 reached end-of-life in April 2025, and current @playwright/test releases require Node >=20 too. Users on Node 18 should stay on 0.3.5 or upgrade Node.

- **🔒 Security**:
  - **XSS fix in AI Fix error path**: Error messages from the AI analysis feature are no longer injected via `innerHTML`; the error summary is now built with safe DOM APIs (`createElement`/`textContent`) in all generated HTML reports and both bundled docs report samples.
  - **Docs search hardening**: The documentation search (javascript + python pages) now uses a strict allowlist of internal pages, sanitized anchor IDs, and origin/pathname validation before navigation, replacing the previous blocklist-based URL check.

- **🔧 Improvements**:
  - **Built-in MCP server for AI agents**: New `pulse-mcp` bin exposes the report as 12 Model Context Protocol tools + 3 one-click prompts (`pulse-analyze-failures`, `pulse-standup-brief`, `pulse-fix-plan`). Agents can analyze runs, cluster failures by root cause, inspect the action timeline INSIDE Playwright trace.zips (hand-rolled ZIP/trace parser — no Playwright dependency needed at analysis time), view screenshots as image blocks, compare runs (newly broken / fixed), detect flaky tests and duration regressions, and generate ready-to-paste standup briefs — conversationally instead of digging through the report folder. Zero new dependencies; read-only; all file access sandboxed to the report directory. Report generation now prints a ready-to-paste `mcpServers` snippet with the resolved outputDir.
  - **Dependency prune**: Removed unused direct dependencies (archiver, class-variance-authority, d3, date-fns, readable-stream, zod) that were shipped to consumers but never imported, slimming the install tree.
  - **chalk is now a real dependency**: `terminal-logo.mjs` (used by every bin command) statically imports chalk, which previously arrived only transitively — a clean install could crash all CLI commands with `ERR_MODULE_NOT_FOUND`. Pinned to the ESM-compatible v5 line.
  - **Dependency upgrades**: archiver removed entirely (sendReport.mjs no longer zips); highcharts 12.5→12.6.2, nodemailer 7→10.6.3, sharp 0.34.5→0.35.6, zod 3→4 (subsequently removed as unused); minimatch override 10→11.

**🚀 Previous Releases**

## **Version 0.3.5**

**🚀 Update Highlights**

- **✨ New Features**:
  - **Custom Report Description**: Added a new optional `reportDescription` string option in the reporter config. This description appears elegantly below the header in all generated HTML reports, supporting automatic 130-character truncation with full-text hover.
  - **Custom Logo**: Added a new optional `logo` string option in the reporter config. Users can provide a local image path to override the default Playwright Pulse logo, favicon, in all generated HTML reports and email templates.

- **🔧 Improvements**:
  - **Inline Highcharts script**: Inlined the Highcharts library from node_modules into HTML reports to eliminate external CDN dependencies and resolve 429 errors.
  - **Security Fixes**: Resolved high-severity vulnerabilities in ajv and minimatch by forcing modern, secure versions through global package.json overrides.
  - **Dependency Optimization**: Consolidated duplicate versions of utility modules like readable-stream and isarray across the dependency tree to reduce project bloat.
  - **Package Pruning**: Removed the unused lucide-react dependency and cleaned up associated type definitions to keep the codebase lean.
  - **Log Formatting**: Fixed a display bug where stdout and stderr logs in the report were showing literal `\n` characters instead of real line breaks.
  - **Refined Email Flow**: The default Send Report flow is now more refined, uses **Brevo SMTP Service** to send emails to the recipients. The custom configuration functionality remains the same.

- **🐛 Bug Fixes**:
  - **WebKit layout bug**: Fixed layout bug in WebKit browsers where the indivudual worker test list was not displayed correctly, when clicked on "Test Distribution by Worker" chart.
  - **Enhanced Merging for Sequential Runs**: Re-architected the merging logic for `resetOnEachRun: false` to be deferred until report generation. This prevents reports from being overwritten during multiple sequential test suite executions and ensures data integrity across all reporting channels (generate-report, generate-static, send-report, merge-pulse-report, generate-email-report).
  - **Test Case Consistency**: Resolved a critical issue where test cases were sometimes deduplicated or "dropped" during report merging due to ID collisions or stale history. Improved ID uniqueness and summary tallying logic to ensure 100% accurate test counts.
  - **Missing test in pulse report with multiple `test.only`**: Fixed a race condition where `onEnd()` could read `this.results` before an in-flight `onTestEnd()` finished its async attachment I/O, causing one or more tests to be silently dropped from the report. All pending `onTestEnd` calls are now awaited via `Promise.allSettled` before `onEnd()` processes results.
  - **`totalTests` lower than expected when `resetOnEachRun: false`**: Fixed cross-run de-duplication caused by stale `pulse-results/` files from previous sessions. The reporter now clears old individual run files at the start of each new run (`onBegin`), ensuring each session starts with a clean slate.
  - **Skip Logo Animation**: Skip logo animation during email report generation by send report functionality.
  - **Retry tabs not showing**: Fixed the retry tabs not showing in the report, when clicked on "Test Run Summary" tab.

## **Version 0.3.4**

**🚀 Update Highlights**

- **✨ New Features**:
  - **Sharded Environment Preservation**: Complete tracking of all shard environments in merged reports (array storage instead of overwriting)

- **🔧 Improvements**:
  - **Modern Environment Dashboard Redesign**: A visually appealing and user-friendly redesign of the environment section of dashboard, with detailed bullet points.
  - **Test skipped steps display**: Complete step visibility for all test outcomes (passed, failed, skipped), Clear identification of failure/skip points in test execution & Better debugging experience with full execution context.
  - **Retry History**: Added retry history to the JSON report, which will show the retry history of individual tests.
  - **Retry Count**: Added retry count to the HTML report(s), which will show the retry count of individual tests, in Test Run Summary Tab.
  - **Failed Test pointer**: Added failed test pointer to the HTML report(s), which will show the exact code snippet at which the test failed.
  - **Test Step Code Snippet**: Added test step code snippet to the HTML report(s), which will show the exact code snippet of individual test step.
  - **Enhanced CLI experience**: Added new "logo" in CLI command execution and "pulse-logo" binary to package.json for direct logo display. Remove emoji from success messages for cleaner output.
  - **Flaky Test Card**: Added flaky test card to the HTML report(s), which will show the flaky test count in the Dashboard Tab.
  - **Added Flaky test in charts**: Added flaky test in charts present everywhere in the HTML report(s), which now considers the flaky test count in the all tabs.
  - **Added image compression**: Added compression to the HTML report(s), which will compress the images in the report, so that 1000+ failed test cases with attached screenshots in attachments folder, will not make the report size too large.

- **🐛 Bug Fixes**:
  - **Fixed Browser Distribution chart**: Fixed the browser distribution chart to show the correct/full name in distribution of browsers. Also, max 3 browsers will be shown in the chart, if more than 3 browsers are used, then the chart will show the top 3 browsers and the rest will be shown as "+X more browsers".
  - **Minor fixes in Documentation**: "View Reporter Images" tab addition in the documentation.
  - **Removed 'unknown' test status**: Removed '❓ unknown' test status option from the email HTML report, replaced with '⚠ flaky' based on the test outcome.

---

## **Version 0.3.3**

**🚀 Update Highlights**

- **✨ New Features**:
  - **New cards**: Added 2 new cards to the report dashboard, "Retry Count" and "Browser Distribution" for better visualization of the test results.

- **🔧 Improvements**:
  - **Email Template**: Modernized the email template for emailable reports with improved styling and layout.
  - **Enhanced UI update**: Refined the user interface of both the report templates for better user experience and ease of navigation.
  - **Eliminated `Expand All` and `Collapse All` buttons**: Removed the expand all and collapse all buttons from the report's Test Run Summary tab to simplify the user interface and reduce confusion.
  - **Easy Sharding**: Resolving the complex sharding technique to make it easier for users to understand and implement. Now, just keep all the shard generated reports in a single directory and run the merge command to get the final merged json report.
  - **Significantly improved Documentation**: Enhanced the documentation to provide clear instructions and examples for using the sharding feature, making it easier for users to implement and manage their test suites, in CI/CD or, local.

- **🐛 Bug Fixes**:
  - **Fixed send email issue for merged report**: Resolved the problem where the send report script failed to send emails for merged reports after multiple shards.
  - **Fixed all kind of vulnerabilities**: Addresses security concerns by updating dependencies to their latest versions, removing deprecated packages, and following best practices for secure coding. _No Open Source Security Issue_, _No Code Security Issue_, _No Configuration Issue_.

---

## **Version 0.3.2**

**🚀 Update Highlights**

- **Repository Update**: Repository is public now, [Arghajit47/playwright-pulse](https://github.com/Arghajit47/playwright-pulse). Go ahead, take a look and contribute!
- **🐛 Fixed** AGPL license related issues in dependency package.

---

## **Version 0.3.1**

**🚀 Update Highlights**

- **✨ New Features**:
- **Granular Duration Insights**: Added two new interactive charts in the "Execution Trends" tab: "Duration by Spec files" and "Duration by Test Describe" to help identify slow-performing files or specific test groups.
- **Enhanced Chart Tooltips**: Implemented rich, HTML-styled tooltips for the new duration charts that clearly distinguish between Describe blocks and File names using custom data points for better context.
- **Severity-Driven Reporting**: Introduced test severity metadata (`Minor` → `Critical`) captured via a new `pulse.severity` helper and persisted by the core reporter for each test run.
- **Severity Badges Everywhere**: Surfaced severity as color-coded badges in interactive HTML, static, and email reports so critical failures stand out instantly in all report channels.
- **Tag Badges in Email Summaries**: Email report now renders test tags as compact, styled badges beside each test title for better context at a glance.
- **Severity Distribution Chart**: Added a new "Severity Distribution" chart with _lazy-loading_ support to the "Dashboard" tab, visualizing the breakdown of test results by severity level (Minor, Major, Critical) to highlight priority areas.
- **Custom SMTP Support**: The send email report now supports custom credentials via environment variables (PULSE_MAIL_HOST, PULSE_MAIL_USERNAME, PULSE_MAIL_PASSWORD), allowing direct integration with Gmail and Outlook without manual credential fetching. If nothing mentioned in the environment variables, the reporter will fallback to the older mechanism.

- **🔧 Improvements**:
- **Performance Optimization**: Applied lazy loading (`IntersectionObserver`) to the new duration charts, ensuring they only render when scrolled into view to keep the report lightweight.
- **Visual Consistency**: Aligned the new charts with the existing report aesthetics, utilizing the orange accent theme (`var(--accent-color-alt)`) and consistent marker styling.
- **DX-Friendly Exports**: Re-exported the `pulse` helper and `PulseSeverityLevel` type from the main reporter entrypoint so tests can import them directly from `@arghajit/playwright-pulse-report`.
- **Typed Severity Field**: Extended the `TestResult` type with a strongly-typed `severity` property so dashboards and custom tooling can safely consume severity data.
- **Enhanced Dashboard Charts**: Refined all the Dashboard charts and Reorganized the Dashboard grid to align the "Test Suites" widget with the new "Severity Distribution" chart, creating a balanced and visually consistent layout.
- **Smart CI Detection**: The "Run Context" field in the Environment dashboard now automatically detects `process.env.CI` to accurately label runs as "CI" or "Local Test".
- **Refined Email Visuals**: Updated the email report with a specific, high-contrast color palette for severity badges, added explicit legends, and included Tags alongside severity badges for better context.
- **Static report on N2O**: The static report now has better performance and stability.

---

## **Version 0.3.0**

**🚀 Update Highlights**

- **✨ New Features**:
  - **Custom Annotations Support**: Added full support for Playwright test annotations in reports with dedicated styling, showing Type, Description, and Location details.
  - **JIRA/Ticket System Integration**: Clickable links for "issue" or "bug" type annotations that automatically detect JIRA tickets and open tickets in new browser tabs.
  - **Dynamic Output Directory Support**: All CLI scripts now accept `--outputDir` (or `-o`) argument for custom output directories, supporting any folder name or nested path structure.
  - **Copy AI Prompt Button**: Added "Copy AI Prompt" button in AI Failure Analyzer that copies a complete, ready-to-use prompt with instructions and test details for use with any AI tool (ChatGPT, Claude, Gemini, etc.).
- **🔧 Improvements**:
  - **Migrated from Google Gemini API to Groq API** with `llama-3.3-70b-versatile` model for faster and more accurate AI failure analysis.
  - **Enhanced** `TestResult` interface with `annotations` field for comprehensive test metadata capture.
  - **Improved CLI scripts architecture** to support dynamic directory paths across all commands.
  - **Automatic Config Detection**: CLI scripts now automatically read `outputDir` from `playwright.config` file, eliminating the need to manually pass `-o` argument, unless overriding is needed.
  - **Optimized API configuration**: Refined Groq API setup and refined parameters for faster and more accurate AI analysis.
  - **Beautiful purple/violet themed annotations section**: Added a dedicated section for annotations with a purple/violet theme to better distinguish them from the main report content.

---

## **Version 0.2.10**

**🚀 Update Highlights**

- **🐛 Bug Fixes**:
  - **Fixed the static report related issues, like;**
    - Other attachments are visible in the static report, but was not getting opened in new tab.
    - Fixed the low vulnerability issues in the npm package.

---

## **Version 0.2.9**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Significantly improved the send report feature.**

---

## **Version 0.2.8**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Significantly expanded README with detailed setup instructions and comprehensive usage examples for better onboarding.**
  - **Updated development dependencies to latest stable versions.**
  - **Increased minimum Node.js engine requirement for enhanced compatibility.**
  - **Increased retry attempts for credential fetching in `send-report`, to handle transient network issues.**
- **🐛 Bug Fixes**:
  - **Fixed issues with "Skipping email sending due to missing or failed credential fetch" in send report.**
  - **Resolved security vulnerabilities in the npm package.**

---

## **Version 0.2.6**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Added "Error Snippet" logs for failed test cases.**
  - **Added "AI Failure Analyzer" for failed test cases, which provides a detailed analysis of the failure, like; possible causes, recommended solutions including the code snippets, for specific failure scenarios automatically.**
  - **Static report embeds all the attachments, so no need to have attachments/ directory when viewing the report with better user experience.**
  - **Made the static report responsive, less initial load time consuming and dark themed, for better user experience.**

---

## **Version 0.2.5**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Added "View" options** to All kind of attachments for both static and attachment based report.
  - **Added "Test Distribution by Worker" chart**, which shows Total no. of skipped, passed and failed test cases in Test History tab, for both static and attachment based report.
  - **Added** "Copy Console" for Console Log (stdout) for each test.
  - **Revamped** the entire UI design of [Documentation website](https://arghajit47.github.io/playwright-pulse/)
  - **Changed** The logo for the Playwright Pulse Report, throughout all the reporters.

- **🐛 Bug Fixes**:
  - **Resolved** issues with "failed to load attachments" in static report.
  - **Fixed** issues with "Copy Prompt" button, in Test Details tab.

---

## **Version 0.2.4**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Added `resetOnEachRun` config variable** to handle Test sequential run, default value is `true`.
  - **Added Github Actions, Gitlab and jenkins CI/CD workflow** in the documentation website.

---

## **Version 0.2.3**

**🚀 Update Highlights**

**🚀 Update Highlights**

- **🔧 Improvements**:
  - **Added Worker Index** in the test details tab.
  - **Added** `generate-trend` command for only test-history generation.
- **🐛 Bug Fixes**:
  - **Resolved** issues with inconsistent test suite durations.
  - **Fixed** layout glitches in the HTML report on smaller screens.

---

## **Version 0.2.2**

**🚀 Update Highlights**

- **🏷️ Improvements**:
  - **Introduced 'System Information' widget** to visualize Details about the test execution environment, like; Host, Os, Cpu Model & Cores, Memory, Node, V8, Cwd.
- **📊 Enhanced Analytics**:
  - **Improved accuracy in history trend calculations**.
  - **Added support for filtering trends by date range**.
  - **Added workerIndex support for individual tests in json report**.
- **🐛 Bug Fixes**:
  - **Resolved** issues with inconsistent test suite durations.
  - **Fixed** layout glitches in the HTML report on smaller screens.
- **🔧 Improvements**:
  - **Optimized report generation for large test datasets**.
  - **Enhanced error handling for missing test data**.
  - **Browser Name components in test suite** (Accurate browser name, version and os)
  - **Send Report functionality with minified html report** (with Minimum important details)

---

## **Version 0.2.1**

**🚀 Fix Update**

- **📈 History Trends**:
  - **Test suites**
  - **Test suite duration**
  - **Individual test executions**
- **🐛 Fixed** Project Name components in test suite

---

## **Version 0.2.0**

**🚀 Major Update**

- **✨ Refined UI** for static HTML reports
- **📈 History Trends**:
  - **Test suites**
  - **Test suite duration**
  - **Individual test executions**
- **🐛 Fixed** Project Name components in test suite

---

## **Version 0.1.6**

### 🛠️ Fixes

- **📧 Fixed** email report issues

---

## **Version 0.1.5**

### 🎨 Enhancements

- **🖌️ Updated** styling issues

---

## **Version 0.1.4**

### 🤖 AI Integration

- **🧠 Added AI Analyzer** into the report

---

## **Version 0.1.3**

### 📤 New Feature

- **📧 Email-able reports**

---

## **Version 0.1.2**

### 🔧 Improvements

- **✔️ Fixed** browser filter
- **🏷️ Added** Browser Tag in Test Suite Card

---

## **Version 0.1.1**

### ⚡️ Performance

- **🧩 Added Sharding Support**
