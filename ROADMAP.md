# Playwright Pulse Report — Feature Roadmap (Branch-14-12-2026)

Backlog captured 2026-12-07, post-0.3.6. Grouped by surface; the top five compound each other.
Status legend: `[ ] idea` — `[~] sketched` — `[x] shipped`.

## Top five (compound with each other)

- [ ] **Streamable-HTTP MCP transport** — `pulse-mcp --http --port 7860`, SSE notifications, session resumption. Stdio stays default. Unblocks remote/cloud agents (hosted clients, CI-hosted assistants) hitting the same 12 tools.
- [ ] **Owner routing (CODEOWNERS → notify)** — parse `.github/CODEOWNERS`, emit per-owner failure sections in PR comments/step summaries ("@team-a: 3 broken, @team-b: 1"). Failure groups get names. Optional gate flag `--ack-owners` requires an owning-team check before pass.
- [ ] **Quarantine automation** — when a test breaches its flake budget N consecutive runs, notify posts a one-click quarantine comment; accepting applies `@playwright/test` `test.fixme(...)`-style annotation via a generated patch snippet. Closes the loop `playbookHint` only suggests.
- [ ] **Per-branch baselines** — `pulse-gate --baseline-branch main` so feature runs compare against main's history instead of their own fork. Requires trend archives to tag `branch` metadata (writer change) + gate/MCP reader filter.
- [ ] **CI cost quantification** — `PULSE_CI_COST_PER_MIN` env → every brief/gate verdict gains `$ burn from retries` (`retryWastedMs` × rate). Finance-level argument for flake fixes, zero new metrics infra.

## MCP surface

- [ ] **Resources + subscriptions** — `resources/list` returns `[]` today; expose `pulse://report/current`, `pulse://trends/<window>`, `pulse://trace/<testId>`; subscribe agents to `pulse://runs/latest` push on archive.
- [ ] **`pulse_get_trends --group-by tag/metadata`** — trends sliced by Playwright project, browser, or custom `pulse_description`.
- [ ] **`pulse_predict`** — naive extrapolation ("at current drift, gate breach in ~N runs"). Pure math on existing archives.
- [ ] **`pulse_brief --format md|html|slack`** — same brief, ready-to-paste renderings.

## Gate & CI

- [ ] **Policy-as-file** — `pulse-gate --config pulse.config.json`: committed policy, no flag drift between repos. Flags override file.
- [ ] **GitHub check runs + annotations** — red squiggles on PR files tab instead of log-only verdicts (needs an app-token path; current PAT flow stays).
- [ ] **Duration drift** — `--max-runtime-pct`: pass-rate drift exists, runtime drift doesn't. Data already in archives.
- [ ] **Generic webhook emitter** — notify `--webhook-url --webhook-template json|slack|teams|discord` (one endpoint shape; outbound HTTP already `--fail-with-body`-hardened).

## Trends & analytics

- [ ] **Anomaly detection** — z-score on pass-rate and flake-rate sequences; "3σ below 30-run baseline" verdicts. No ML deps.
- [ ] **Export** — trends chart → PNG/CSV for standups.
- [ ] **History compaction** — `generate-trend --prune 90d [--gzip]`: archives currently grow forever.
- [ ] **Multi-repo aggregate view** — dashboard renders one report dir today; federation for org-wide view.

## Parity track (cheap, immediate)

- [ ] Python stability score → weighted (flaky ×0.5) to match JS 0.3.6 formula (JS 75 vs PY 56 on identical fixture this week).
- [ ] JS `pulse-notify` → GitLab + Bitbucket providers (PY 1.0.2 already ships them; port up).
- [ ] `pulse_inspect_trace` depth — `--trace-depth` flag (cap is first 30 timeline actions today) + auto-expand inside `pulse_diagnose`.

## Infra/ops

- [ ] **Report hosting** — `pulse publish --gh-pages|--s3-bucket`: static report is already self-contained; needs a pusher only.
- [ ] **`npm pkg fix`** — normalize repository.url (cosmetic, fold into next npm release).
- [ ] **Windows CI lane** — gate/notify verified on macOS + Linux only so far.
