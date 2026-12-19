# Playwright Pulse Report — Feature Roadmap (Branch-14-12-2026)

Backlog captured 2026-12-07, post-0.3.6. Grouped by surface; the top five compound each other.
Status legend: `[ ] idea` — `[~] sketched` — `[x] shipped`.

## Top five (compound with each other)

- [x] **Streamable-HTTP MCP transport** — `pulse-mcp --http --port 7860` (51ae601): POST JSON-RPC single/batch, GET SSE keep-alive, DELETE session close, Mcp-Session-Id + TTL sweep, zero deps. Stdio stays default — existing clients unaffected.
- [x] **Owner routing (CODEOWNERS → notify)** — shipped 92f49ef: brief 'Failure owners' section w/ per-owner counts; last-match-wins parser; verified — parse `.github/CODEOWNERS`, emit per-owner failure sections in PR comments/step summaries ("@team-a: 3 broken, @team-b: 1"). Failure groups get names. (planned) gate flag `--ack-owners` would require an owning-team check before pass — not implemented; the gate does not recognize this flag today.
- [x] **Quarantine automation** — shipped 09e50b0: `pulse-notify --quarantine` emits isQuarantined Set + skip hook + reproduce grep; streak>=minRuns; live-verified (streak 5 → candidate) — when a test breaches its flake budget N consecutive runs, notify posts a one-click quarantine comment; accepting applies `@playwright/test` `test.fixme(...)`-style annotation via a generated patch snippet. Closes the loop `playbookHint` only suggests.
- [x] **Per-branch baselines** — `pulse-gate --baseline-branch main` (4148613): reporter stamps run.branch, generate-trend tags archives (--branch/env), gate filters the baseline pool (filter note: N/M archives match). Verified on branch-tagged fixture.
- [x] **CI cost quantification** — `--ci-cost` / `PULSE_CI_COST_PER_MIN` (4148613): advisory burn line from retryWastedMs / retryHistory failures / legacy retries. Never blocks; bad operand exit 2.

## MCP surface

- [x] **Resources** — five resources live (`pulse://summary/latest`, `pulse://runs/latest`, `pulse://trends/recent`, `pulse://report/current`, `pulse://trace/&lt;id&gt;`); `resources/list` returns them, `resources/templates/list` is implemented and currently returns an empty list; trace resources are enumerated only from the report's FIRST 20 results (rows beyond that are not discoverable via list). HTTP SSE push on archive add/replace/delete (watcher follows `PULSE_HISTORY_DIR`), notification for `pulse://runs/latest`.
- [ ] **Subscriptions** — `resources/subscribe` is NOT implemented (no subscription capability advertised; SSE broadcast ≠ MCP subscription). Planned: advertise the capability, accept `resources/subscribe`, and per-resource push updates.
- [x] **`pulse_get_trends --group-by project|browser`** — 1f462e7, worst-first slices w/ pass rate — trends sliced by Playwright project, browser, or custom `pulse_description`.
- [x] **`pulse_predict`** — least-squares pass-rate fit, breach-in-N-runs when floor given (0421e14). Honest verdicts: improving/degrading/flat; no projection from flat data (caught live: degrading slope −2.86 was mislabeled 'flat' in v1).
- [x] **`pulse_brief --format md|slack|html`** — 700f4ab, one formatter, three skins — same brief, ready-to-paste renderings.

## Gate & CI

- [x] **Policy-as-file** — `pulse-gate --config pulse.config.json` (4148613): auto-discovered or explicit; flags override file; precedence note printed; explicit-but-broken file exit 2.
- [~] **GitHub check runs + annotations** — annotations half shipped (92f49ef→wave-11): `--annotations` emits ::error workflow commands; full check-runs still wants an app-token path — red squiggles on PR files tab instead of log-only verdicts (needs an app-token path; current PAT flow stays).
- [x] **Duration drift** — `--max-runtime-pct` (92f49ef): vs 20-run mean, advisory below budget / blocking above; verified +2% pass@5% block@1%: pass-rate drift exists, runtime drift doesn't. Data already in archives.
- [x] **Generic webhook emitter** — notify `--webhook-url --webhook-template json|slack|discord|teams` (998a49d): hardened curl path, URL never echoed in failures, env path PULSE_WEBHOOK_URL, four error paths verified live.

## Trends & analytics

- [x] **Anomaly detection** — z-score failure-share (1f462e7): |z|≥2 watch, ≥3 alert, direction-aware messages; verified z=2 on fixture — z-score on pass-rate and flake-rate sequences; "3σ below 30-run baseline" verdicts. No ML deps.
- [x] **Export** — CSV/JSON (`--export`) shipped 75921ed; PNG deliberately skipped (zero-dep constraint) — needs a renderer dep if wanted
- [x] **History compaction** — `--prune 90d` shipped 75921ed (gzip variant dropped for KISS; --prune takes precedence over keeps-15): archives currently grow forever.
- [ ] **Multi-repo aggregate view** — dashboard renders one report dir today; federation for org-wide view.

## Parity track (cheap, immediate)

- [ ] Python stability score → weighted (flaky ×0.5) to match JS 0.3.6 formula (JS 75 vs PY 56 on identical fixture this week).
- [x] JS `pulse-notify` → GitLab + Bitbucket providers (ported from PY 1.0.2): multi-host detection (URL + SCP remotes), marker-keyed comment upsert per provider, GitLab note pagination. Bitbucket edits carry the PR's current version but are NOT concurrency-safe against simultaneous comment edits (upsert idempotency comes from the marker, not a version check).
- [x] `pulse_inspect_trace` depth — `traceDepth` arg (1–200, default 30) (cap is first 30 timeline actions today) + auto-expand inside `pulse_diagnose`.

## Infra/ops

- [ ] **Report hosting** — `pulse publish --gh-pages|--s3-bucket`: static report is already self-contained; needs a pusher only.
- [ ] **`npm pkg fix`** — normalize repository.url (cosmetic, fold into next npm release).
- [~] **Windows CI lane** — `.github/workflows/windows-smoke.yml` added (syntax ×5 scripts, gate PASS on pwsh-built fixture, annotations render, MCP stdio handshake; validated on the local fixture — green run lands on push). Previously macOS+Linux only.** — gate/notify verified on macOS + Linux only so far.
