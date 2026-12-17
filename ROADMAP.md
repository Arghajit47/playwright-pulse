# Pytest Pulse Report — Feature Roadmap (Branch-14-12-2026-pytest)

Port of the JS `playwright-pulse-report` ROADMAP (Branch-14-12-2026) onto the
Python package `pytest-pulse-report` (PyPI 1.0.2 baseline). Status legend:
``[ ]`` idea — ``[~]`` sketched/in-progress — ``[x]`` shipped (verified on this
branch). Commit refs added per wave; ticks only after live verification.

## Top five (compound with each other)

- [x] **Streamable-HTTP MCP transport** — `pulse-mcp --http --port 7860`: POST JSON-RPC single/batch, GET SSE keep-alive, DELETE session close, Mcp-Session-Id + TTL sweep, stdio stays default. (11/11 HTTP probe + SSE heartbeat live; fda3061)
- [x] **Owner routing (CODEOWNERS → notify)** — parse `.github/CODEOWNERS`, emit per-owner failure sections in the brief → PR comments/step summaries ("@team-a: 3 broken, @team-b: 1"). Last-match-wins. (PY = JS on same fixture; 44fbff4)
- [x] **Quarantine automation** — `pulse-notify --quarantine`: flaky-streak candidates (N consecutive bad runs) → ready-to-apply pytest skip fixture; `--quarantine-min-runs`; `--fail-on-quarantine` exit 1 for CI. Streak parity 6 = JS 6. (f3cc801)
- [x] **Per-branch baselines** — reporter stamps `run.branch` (PULSE_BRANCH > GITHUB_HEAD_REF > GIT_BRANCH), generate-trend tags archives (`--branch`/env), gate `--baseline-branch` filters the baseline pool (legacy tagless archives excluded when filtering).
- [x] **CI cost quantification** — `--ci-cost <usd/min>` / `PULSE_CI_COST_PER_MIN`: advisory burn line from retryHistory waste; never blocks.

## MCP surface

- [x] **Resources** — `pulse://summary/latest`, `pulse://runs/latest`, `pulse://trends/recent`, `pulse://report/current`, `pulse://trace/<testId>`; unknown URI → -32002. Archive-mutation push: watcher sweeps history/ (mtime:size identity) → `notifications/resources/updated` on every SSE client (86add39).
- [x] **`pulse_get_trends` groupBy + anomaly** — trends sliced by browser/group with worst-first pass rate; z-score failure-share anomaly (|z|≥2 watch, ≥3 alert). (Chrome 80% slice verified)
- [x] **`pulse_predict`** — least-squares pass-rate fit, breach-in-N-runs when `passRateFloor` given; honest degrading>flat verdicts. (-8.33%/run, breach-in-1 @ floor 95)
- [x] **`pulse_get_brief` format md|slack|html** — one formatter, three skins (bogus format → clean tool error).
- [x] **Weighted stability score (item 18)** — flaky observations count ×0.5 in the window stability score, matching the JS 0.3.6 formula (PY 88 = JS 88 on the shared fixture, re-verified).
- [x] **`pulse_quarantine_readiness`** — PY-only tool: streak candidates feeding the notify emitter (JS keeps it as an exported function; PY surfaces both).

## Gate & CI

- [x] **Policy-as-file** — `pulse-gate --config pulse.config.json`: auto-discover fail-soft, explicit-but-broken exit 2, flags > file; camelCase policy keys honored + numeric-validated (kebab→camel mapping parity). (60f8d1c)
- [x] **Annotations** — `pulse-notify --annotations` → GitHub workflow commands `::error file,line,title::message` per failed/flaky row (workflow-command escaping %25/%0D/%0A/%2C tested with comma+newline payloads); full check-run creation remains app-token-gated (same decision as JS). (e6cd013)
- [x] **Runtime drift** — `--max-runtime-pct`: run duration vs 20-run history mean; advisory below budget, BLOCKED above; disabled by default.
- [x] **Generic webhook emitter** — notify `--webhook-url --webhook-template json|slack|discord|teams`, hardened curl, URL never echoed, provider payload caps (3000/2000/28000/60000 + truncation marker), env `PULSE_WEBHOOK_URL` (explicit modes override ambient env). 4 error paths exit 2; live-fire 204. (e6cd013)

## Trends & analytics

- [x] **Export** — `generate-trend --export csv|json|png` standup table + pass-rate PNG chart (zero-dep stdlib zlib PNG writer, 95/80% color bands; gap-fix 86add39).
- [x] **History compaction** — `generate-trend --prune <Nd>` age-based deletion (overrides the count-based keep-15); bad operand rejected.

## Infra/ops

- [x] **Report hosting** — `pulse-publish --branch gh-pages` (orphan worktree pusher, orphan-reuse idempotency, nothing-to-commit tolerance, `--dry-run`) / `--s3-bucket` (awscli sync, operand + missing-cli error paths). Real push verified vs local bare remote. (10a459a)
- [x] **Windows CI lane** — windows-smoke GH workflow: pwsh compileall + fixture-driven gate/notify/trends-export(png)/mcp-stdio (86add39; green run pending on GH).

## Port-parity notes

- PY retryHistory layout: dedupe keeps the deciding attempt as the primary row; `retryHistory` = all previous attempts. JS retryHistory excludes the deciding attempt. Each side's gate math uses its own layout.
- `--ack-owners` is NOT a gate flag on either side (JS ROADMAP states the same); the report is the source.
- Quarantine skip-hook is a pytest `conftest.py` autouse fixture on PY (JS emits a `test.beforeEach` config snippet) — same QUARANTINED-set contract, framework-native mechanics.
- JS items intentionally not ported here: multi-repo aggregate dashboard (JS dashboard repo), `npm pkg fix` (JS-only concern).
- MCP transport: PY runs stdio by default; `--http`/`--port` (or `PULSE_MCP_HTTP_PORT`) flips to the streamable-HTTP loop. `pulse://trends/recent` is the PY resource name (JS: `pulse://trends/<window>`).
