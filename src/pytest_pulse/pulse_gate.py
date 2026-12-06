"""pulse-gate — CI quality gate for pytest-pulse-report.

Exit 1 when the run breaches quality policy; exit 2 on environment errors.

Checks (all data already live in the report + trend archives):
  1. newlyBroken vs baseline  — a test that passed in the baseline must not fail now
  2. flake budget             — flaky tests in this run vs --max-flaky (default 0)
  3. duration drift           — test slower than --drift-pct (default 50) vs its
                                median across the last N (--drift-runs, default 5) archives

Usage:
  pulse-gate                          # all defaults, standard report layout
  pulse-gate --outputDir <dir>        # explicit report directory
  pulse-gate --max-flaky 2 --drift-pct 40 --baseline-ts <ms-epoch>

Exit codes: 0 = pass, 1 = policy breach (reasons printed), 2 = environment error.
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path

from rich.console import Console

console = Console(stderr=True)

REPORT_FILE = "playwright-pulse-report.json"
HISTORY_FILE_PREFIX = "trend-"


def effective_status(t: dict) -> str:
    return t.get("final_status") or t.get("status") or "unknown"


def test_key(t: dict) -> str:
    """Stable identity across runs: name + browser (matches the MCP server)."""
    browser = t.get("browser")
    name = t.get("name") or "unknown"
    return f"{name} [{browser}]" if browser else name


def resolve_report_dir() -> Path:
    candidates: list[Path] = []
    if OUTPUT_DIR_ARG:
        candidates.append(Path(OUTPUT_DIR_ARG))
    if os.environ.get("PULSE_REPORT_DIR"):
        candidates.append(Path(os.environ["PULSE_REPORT_DIR"]))
    cwd = Path.cwd()
    candidates += [cwd, cwd / "test-results", cwd / "pytest-report", cwd / "pulse-report"]
    for c in candidates:
        if (c / REPORT_FILE).is_file():
            return c
    return cwd


OUTPUT_DIR_ARG = None


def load_archives(history_dir: Path) -> list[int]:
    try:
        return sorted(
            int(p.stem[len(HISTORY_FILE_PREFIX):])
            for p in history_dir.glob(f"{HISTORY_FILE_PREFIX}*.json")
            if p.stem[len(HISTORY_FILE_PREFIX):].isdigit()
        )
    except OSError:
        return []


def main(argv: list[str] | None = None) -> None:
    global OUTPUT_DIR_ARG
    p = argparse.ArgumentParser(
        prog="pulse-gate",
        allow_abbrev=False,
        description=(
            "CI quality gate over playwright-pulse-report.json.\n"
            "Exits 1 when the run breaches policy, 2 on environment errors, 0 on pass.\n"
            "This is the complete option list. All options compose freely (e.g.\n"
            "--history-dir + --max-flaky + --skip-drift in one call); --skip-drift and\n"
            "--require-baseline are mutually exclusive neither with each other's sense\n"
            "nor with anything else — skip wins inside the gate either way.\n"
            "The report must already exist (run AFTER report generation)."
        ),
        epilog=(
            "Policy checks are independent: (1) newly-broken vs baseline,\n"
            "(2) flaky budget, (3) duration drift. Any breach -> exit 1."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("--outputDir", "-o", dest="outputdir",
                   help="report directory holding playwright-pulse-report.json; default: cwd, then test-results/, pytest-report/, pulse-report/")
    p.add_argument("--history-dir", dest="history_dir", default=None,
                   help="read baseline archives <dir>/trend-*.json directly from any directory (downloaded CI artifact, mounted volume). Default: <outputDir>/history. Env: PULSE_HISTORY_DIR")
    p.add_argument("--max-flaky", dest="max_flaky", type=int, default=0,
                   help="flake budget: fail when flakier tests exceed N (default 0 = any flake is a breach)")
    p.add_argument("--drift-pct", dest="drift_pct", type=float, default=50.0,
                   help="duration drift threshold in %%: fail when a test's duration exceeds the median*P of its archived runs (default 50)")
    p.add_argument("--drift-runs", dest="drift_runs", type=int, default=5,
                   help="history window for the drift median, clamped 2..15 (default 5)")
    p.add_argument("--baseline-ts", dest="baseline_ts", type=int, default=None,
                   help="pin the baseline archive by its ms-epoch filename; default: newest archive (current run's own newest is excluded)")
    p.add_argument("--skip-drift", dest="skip_drift", action="store_true",
                   help="disable check 3 (duration drift) for this run")
    p.add_argument("--require-baseline", dest="require_baseline", action="store_true",
                   help="hard-fail (exit 2) when no baseline archive exists instead of silently skipping newly-broken/drift checks")
    args = p.parse_args(argv)
    OUTPUT_DIR_ARG = args.outputdir

    # Keep the raw request for reporting; clamp only what the checks actually use.
    drift_runs_raw = args.drift_runs
    drift_runs = min(max(drift_runs_raw, 2), 15)

    dir_ = resolve_report_dir()
    report_path = dir_ / REPORT_FILE
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        console.print(f"[bold red]pulse-gate: cannot read {report_path} — {e}[/bold red]")
        console.print("[dim]Run pulse-gate AFTER the report generation step.[/dim]")
        sys.exit(2)

    results = report.get("results") or []
    if not results:
        console.print("[bold red]pulse-gate: report contains no test results.[/bold red]")
        sys.exit(2)

    # History location: --history-dir / PULSE_HISTORY_DIR lets CI point the gate
    # at archives fetched from an artifact store or mounted volume — they need not live
    # inside the report dir. Files are read directly (no copy), named trend-*.json.
    history_dir = Path(os.environ.get("PULSE_HISTORY_DIR") or args.history_dir or dir_ / "history")
    archive_ts = load_archives(history_dir)

    # Stale-report guard: the gate must judge THIS run, not a leftover report
    # from an earlier invocation. If the report predates the newest archive the
    # answer it would give is about the wrong run — refuse rather than misjudge.
    report_mtime = report_path.stat().st_mtime * 1000
    if archive_ts:
        latest = max(archive_ts)
        if report_mtime < latest:
            console.print("[bold red]pulse-gate: STALE REPORT — playwright-pulse-report.json predates the newest trend archive.[/bold red]")
            console.print("[dim]Regenerate the report (pulse-generate-report) before gating, or the gate judges the wrong run.[/dim]")
            sys.exit(2)

    breaches: list[str] = []
    notes: list[str] = []

    # ---- 1. newly broken vs baseline ----
    baseline = None
    current_ts = None
    if report.get("run", {}).get("timestamp"):
        from datetime import datetime
        try:
            current_ts = int(datetime.fromisoformat(
                report["run"]["timestamp"].replace("Z", "+00:00")
            ).timestamp() * 1000)
        except Exception:
            current_ts = None

    if args.baseline_ts is not None:
        if args.baseline_ts in archive_ts:
            baseline = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{args.baseline_ts}.json").read_text(encoding="utf-8"))
        else:
            console.print(f"[bold red]pulse-gate: --baseline-ts {args.baseline_ts} has no matching archive.[/bold red]")
            sys.exit(2)
    elif archive_ts:
        pool = [t for t in archive_ts if t != current_ts] if current_ts else archive_ts
        pick = (pool or archive_ts)[-1]
        baseline = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{pick}.json").read_text(encoding="utf-8"))

    if baseline is not None:
        baseline_status = {test_key(t): effective_status(t) for t in (baseline.get("results") or [])}
        newly_broken = []
        for t in results:
            before = baseline_status.get(test_key(t))
            now = effective_status(t)
            if before and before != "skipped" and now == "failed" and before != "failed":
                newly_broken.append(test_key(t))
        if newly_broken:
            shown = ", ".join(newly_broken[:8]) + (" …" if len(newly_broken) > 8 else "")
            breaches.append(f"{len(newly_broken)} newly broken vs baseline: {shown}")
    else:
        if args.require_baseline:
            console.print("[bold red]pulse-gate: --require-baseline set but no baseline archive exists in history/.[/bold red]")
            sys.exit(2)
        notes.append("no baseline archive found — newlyBroken check skipped (run pulse-generate-trend to enable)")

    # ---- 2. flake budget ----
    flaky_tests = [t for t in results if effective_status(t) == "flaky"]
    flaky_count = len(flaky_tests)
    if flaky_count > args.max_flaky:
        shown = ", ".join(test_key(t) for t in flaky_tests[:8])
        breaches.append(
            f"{flaky_count} flaky test(s) exceed the budget ({args.max_flaky}): {shown}"
        )
    elif flaky_count > 0 and flaky_count + 5 > args.max_flaky and not breaches:
        notes.append(
            f"{flaky_count}/{args.max_flaky} flaky budget used — consider fixing the flaky tests, then lowering (--max-flaky) stepwise"
        )

    # ---- 3. duration drift vs median of last N archives ----
    if drift_runs_raw != drift_runs:
        notes.append(f"--drift-runs {drift_runs_raw} clamped to {drift_runs} (allowed 2–15)")
    if args.skip_drift:
        notes.append("drift check disabled (--skip-drift)")
    elif not archive_ts:
        notes.append("no archives — drift check skipped")
    else:
        recent = [t for t in archive_ts if t != current_ts][-drift_runs:] if current_ts else archive_ts[-drift_runs:]
        durations: dict[str, list[float]] = {}
        for ts in recent:
            try:
                h = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{ts}.json").read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            for t in h.get("results") or []:
                d = t.get("duration")
                if isinstance(d, (int, float)) and d > 0:
                    durations.setdefault(test_key(t), []).append(d)
        drifted = []
        low_sample = 0
        for t in results:
            arr = durations.get(test_key(t))
            if arr:
                if len(arr) < 3:
                    # Median of <3 samples is noise (a single archive IS the
                    # median) — comparing against it flags normal jitter as
                    # drift. Require 3+ observations to judge.
                    low_sample += 1
                    continue
                med = statistics.median(arr)
                if t.get("duration", 0) > med * (1 + args.drift_pct / 100):
                    drifted.append(f"{test_key(t)} {t.get('duration')}ms vs median {int(med)}ms")
        if low_sample:
            notes.append(f"drift skipped for {low_sample} test(s) with <3 archived samples (median too volatile)")
        if drifted:
            breaches.append(
                f"{len(drifted)} test(s) slower than baseline median by >{args.drift_pct:g}%: {'; '.join(drifted[:5])}"
            )

    # ---- verdict ----
    for n in notes:
        console.print(f"[dim]  note: {n}[/dim]")
    if breaches:
        console.print(f"[bold red]\\npulse-gate: BLOCKED — {len(breaches)} policy breach(es)[/bold red]")
        for b in breaches:
            console.print(f"[red]  ✗ {b}[/red]")
        sys.exit(1)
    console.print(f"[bold green]pulse-gate: PASS[/bold green] [dim]— {len(results)} tests, {flaky_count} flaky, gate policy satisfied[/dim]")
    sys.exit(0)


if __name__ == "__main__":
    main()
