# Pytest Pulse Report — Feature Roadmap (Branch-14-12-2026-pytest)

Port of the JS `playwright-pulse-report` ROADMAP (Branch-14-12-2026) onto the
Python package `pytest-pulse-report` (PyPI 1.0.2 baseline). Status legend:
``[ ]`` idea — ``[~]`` sketched/in-progress — ``[x]`` shipped (verified on this
branch). Commit refs added per wave; ticks only after live verification.

## Top five (compound with each other)

- [~] **Streamable-HTTP MCP transport** — `pulse-mcp --http --port 7860`: POST JSON-RPC single/batch, GET SSE keep-alive, DELETE session close, Mcp-Session-Id + TTL sweep, stdio stays default. (PY mcp_server is stdio-only today.)
- [ ] **Owner routing (CODEOWNERS → notify)** — parse `.github/CODEOWNERS`, emit per-owner failure sections in the brief → PR comments/step summaries ("@team-a: 3 broken, @team-b: 1"). Last-match-wins.
- [ ] **Quarantine automation** — `pulse-notify --quarantine`: flaky-streak candidates (N consecutive bad runs) → ready-to-apply skip-hook comment; `--quarantine-min-runs`; `--fail-on-quarantine` exit 1 for CI.
- [~] **Per-branch baselines** — reporter stamps `run.branch` (PULSE_BRANCH > GITHUB_HEAD_REF > GIT_BRANCH), generate-trend tags archives (`--branch`/env), gate `--baseline-branch` filters the baseline pool (legacy tagless archives excluded when filtering).
- [~] **CI cost quantification** — `--ci-cost <usd/min>` / `PULSE_CI_COST_PER_MIN`: advisory burn line from retryHistory waste; never blocks.

## MCP surface

- [ ] **Resources + subscriptions** — expose `pulse://report/current`, `pulse://trends/<window>`, `pulse://summary/latest`, `pulse://trace/<testId>`; push `pulse://runs/latest` on new archive (dir watcher → SSE in HTTP mode).
- [ ] **`pulse_get_trends` groupBy + anomaly** — trends sliced by browser/group with worst-first pass rate; z-score failure-share anomaly (|z|≥2 watch, ≥3 alert).
- [ ] **`pulse_predict`** — least-squares pass-rate fit, breach-in-N-runs when `passRateFloor` given; honest degrading>flat verdicts.
- [ ] **`pulse_get_brief` format md|slack|html** — one formatter, three skins.
- [x] **Weighted stability score (item 18)** — flaky observations count ×0.5 in the window stability score, matching the JS 0.3.6 formula (PY 56 → JS-parity on the shared fixture).

## Gate & CI

- [~] **Policy-as-file** — `pulse-gate --config pulse.config.json`: auto-discover fail-soft, explicit-but-broken exit 2, flags > file; policy number validation.
- [~] **Annotations** — `pulse-notify --annotations` → GitHub workflow commands `::error file,line,title::message` per failed/flaky row (workflow-command escaping, configured outputFile); full check-run creation remains app-token-gated (same decision as JS).
- [~] **Runtime drift** — `--max-runtime-pct`: run duration vs 20-run history mean; advisory below budget, BLOCKED above; disabled by default.
- [ ] **Generic webhook emitter** — notify `--webhook-url --webhook-template json|slack|discord|teams`, hardened curl, URL never echoed, provider payload caps, env `PULSE_WEBHOOK_URL`.

## Trends & analytics

- [ ] **Export** — `generate-trend --export csv|json` standup table (PNG deliberately skipped — zero-dep, needs a renderer dep).
- [~] **History compaction** — `generate-trend --prune <Nd>` age-based deletion (overrides the count-based keep-15).

## Infra/ops

- [ ] **Report hosting** — `pulse publish --gh-pages|--s3-bucket` (orphan worktree pusher / awscli sync, `--dry-run`).
- [ ] **Windows CI lane** — extend gate/notify verification beyond macOS/Linux (GH Actions windows job).

## Port-parity notes

- PY retryHistory layout: dedupe keeps the deciding attempt as the primary row; `retryHistory` = all previous attempts. JS retryHistory excludes the deciding attempt. Each side's gate math uses its own layout.
- `--ack-owners` is NOT a gate flag on either side (JS ROADMAP states the same); the report is the source.
- JS items intentionally not ported here: multi-repo aggregate dashboard (JS dashboard repo), `npm pkg fix` (JS-only concern).
