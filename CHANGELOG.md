# 📜 Changelog

All notable changes to **pytest-pulse-report** are documented here.

## **Version 1.0.3 (unreleased)**

**🚀 Update Highlights**

- **🔥 Removed: `pulse-publish`** — the self-contained report hoster (gh-pages orphan-worktree pusher + S3 sync) is out of scope; publishing is a consumer concern. Use gh-pages or S3 from your own pipeline. JS-side condemned the same feature at 0.3.7 — parity now holds.
- **✨ MCP intelligence (mcp_server)**: `pulse_predict` — least-squares pass-rate projection over the archived trend window with honest `improving / degrading / flat` verdicts; when a `passRateFloor` policy is given it projects the breach run (`breaches the 90.0% floor in ~1 run`); zero-total and thin-history guards return honest "needs more history" instead of crashing. `pulse_quarantine_readiness` — consecutive-bad-run scanner feeding the quarantine emitter.
- **🛡️ MCP hardening**: trace-attachment sandbox rejects symlink-chain escapes; session ids validated AFTER an expiry sweep (framed 404s, everything carries Content-Length); loopback bind auto-trusts localhost origins (port-stripped compare — `localhost:5173` stays trusted, unknown hosts 403); history watcher follows `PULSE_HISTORY_DIR` like reads; deleting the last archive pushes an empty-snapshot notification over SSE.
- **✨ Quarantine automation (notify)**: `--quarantine` emits the exact-identity skip set for tests misbehaving in `--quarantine-min-runs` (default 2)+ consecutive runs — an autouse fixture skips by exact nodeid (parametrize-suffix aware, never over-skips `test_login` when only `test_login_admin` is quarantined); `--fail-on-quarantine` exits 1 for CI. Presence-gap in the archive breaks the streak; per-run duplicates deduped.
- **✨ Multi-provider CI emitters (notify)**: `--pr-comment` auto-detects GitHub / GitLab / Bitbucket from the origin remote — URL and `git@host:` SCP forms, subgroups, self-hosted hosts, `CI_PROJECT_ID`; comment updates land PR-scoped, marker-keyed, never duplicated. `GITLAB_API_URL`/`BITBUCKET_API_URL` overrides must be `https` — cleartext overrides exit 2 and the URL is never echoed (credentials cannot leak through the error path); unknown origin hosts exit 2 with hostname-only diagnostics. `--annotations` emits `::error` workflow commands routed to CODEOWNERS with repo-relative spec paths.
- **✨ Gate hardening**: unknown args rejected (exit 2), policy/flag operands cast safely — config errors, not tracebacks; kebab→camelCase policy mapping honored (`maxFlaky`, `requireBaseline`, …); explicit `--drift-pct 0` keeps a zero budget.
- **📌 Reporter/merge**: spec file paths repo-relative (basename fallback) — annotations and CODEOWNERS route on real paths; `merge_raw_reports` preserves/derives `run.branch` through xdist, sequential and CI shard merges so the next auto-archive never loses its branch tag.
- **✨ Trends export**: `--export png` — zero-dependency stdlib PNG chart (pass-rate bars, 95/80 color bands) plus CSV with OWASP formula-injection guard (cells starting `=+-@`/tab/CR neutralized); rows beyond canvas still keep oldest and newest visible.

**🧪 Verification (1.0.3)**

- Full parity audit against the JS report (rounds 1–4 manifest, 15 items): items already carried were probed-clean; the rest ported and E2E-verified in a real pytest-playwright consumer (44 tests): reporter writes repo-relative spec paths, gate PASS with flake budget, `--quarantine`/`--annotations`/`--step-summary` live, MCP stdio 14 tools (pulse_predict live on real history: degrading, slope −5.24%/run, breach projected), 48 resources incl. trace URIs.
- Windows smoke: compileall + fixture-driven gate/notify/trends-png/mcp-stdio — green.

## **Version 1.0.2**

- Six JS 0.3.6 features ported: `pulse-gate` CI quality gate (newly-broken vs baseline, flake budget `--max-flaky`, duration drift `--drift-pct`/`--drift-runs`, `--require-baseline`, stale-report protection), `pulse-notify` GitHub emitters (`--step-summary`, marker-keyed `--pr-comment`), `--history-dir`/`PULSE_HISTORY_DIR` (CI history outside the report dir), trends analytics (`stabilityScore`, `flakeRatePercent`, `failureLedger`), `playbookHint` failure groups, and `--export png/csv/json` trends charts.
