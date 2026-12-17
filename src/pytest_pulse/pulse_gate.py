#!/usr/bin/env python3
"""Wave 1+2 of the pytest parity port — pulse_gate.py receives the full JS gate
feature set, adapted to Python. Strict python-side edits only (no JS files).

Features ported (from JS Branch-14-12-2026 pulse-gate.mjs):
  A. branch metadata + per-branch baselines (--baseline-branch, legacy untagged
     archives excluded when filtering)
  B. CI cost quantification (--ci-cost / PULSE_CI_COST_PER_MIN; retryHistory
     layout per dedupe: retryHistory EXCLUDES the deciding attempt)
  C. policy-as-file (--config pulse.config.json, auto-discover fail-soft,
     explicit-but-broken exit 2, flags > file)
  D. runtime drift (--max-runtime-pct vs 20-run history mean; blocking)
  E. numeric operand validation (present flag + bad operand = exit 2)
  F. weighted stability is MCP-side (wave 3) — not here.

Python-side differences honored:
  - argparse does operand validation for us (flags with args are typed);
    policy-file numbers still need the JS-style fail-fast check.
  - PY dedupe stores retryHistory = all previous attempts (the deciding
    attempt is the primary row). So: flaky → all entries are waste;
    failed → slice(0,-1) (the last entry burned the deciding... NO: for a
    still-failed multi-attempt test the LAST retryHistory entry is the last
    failed retry BEFORE the primary row's final failure attempt... in PY the
    PRIMARY is attempts[-1] (the deciding), retryHistory = attempts[:-1].
    So every retryHistory entry for a failed test is a pre-deciding failure
    attempt = pure waste. flaky → same. No slicing needed at all.
"""
import argparse
import json
import os
import re
import statistics
import sys
from datetime import datetime
from pathlib import Path

from rich.console import Console

console = Console(stderr=True)

REPORT_FILE = "playwright-pulse-report.json"
HISTORY_FILE_PREFIX = "trend-"


def effective_status(t: dict) -> str:
    return t.get("final_status") or t.get("status") or ""


def browser_name_of(browser) -> str:
    """Display tail stripper: 'Chrome v121 on Ubuntu...' → 'Chrome'."""
    if not browser:
        return ""
    s = str(browser)
    s = re.sub(r"\s+v\d+.*$", "", s)
    s = re.sub(r"\s+on\s+.*$", "", s)
    return s.strip()


def test_key(t: dict) -> str:
    b = t.get("browser")
    name = t.get("name", "")
    return f"{name} [{browser_name_of(b)}]" if b else name


def main(argv=None) -> None:
    p = argparse.ArgumentParser(
        prog="pulse-gate",
        allow_abbrev=False,
        description=(
            "CI quality gate over playwright-pulse-report.json.\n"
            "Exits 1 when the run breaches policy, 2 on environment errors, 0 on pass.\n"
            "All options compose freely; flags override pulse.config.json values."
        ),
        epilog=(
            "Policy checks are independent: (1) newly-broken vs baseline,\n"
            "(2) flaky budget, (3) duration drift, (4) runtime drift\n"
            "(only when --max-runtime-pct is set). Any breach -> exit 1."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("--outputDir", "-o", dest="outputdir")
    p.add_argument("--history-dir", dest="history_dir", default=None,
                   help="read baseline archives <dir>/trend-*.json from anywhere. Env: PULSE_HISTORY_DIR")
    p.add_argument("--config", dest="config", default=None,
                   help="policy file: pulse.config.json (flags override file values)")
    p.add_argument("--max-flaky", dest="max_flaky", type=int, default=0)
    p.add_argument("--drift-pct", dest="drift_pct", type=float, default=50.0)
    p.add_argument("--drift-runs", dest="drift_runs", type=int, default=5)
    p.add_argument("--baseline-ts", dest="baseline_ts", type=int, default=None)
    p.add_argument("--baseline-branch", dest="baseline_branch", default=None,
                   help="restrict the baseline pool to archives stamped with this branch")
    p.add_argument("--ci-cost", dest="ci_cost", default=None,
                   help="advisory CI burn: USD per CI minute (env PULSE_CI_COST_PER_MIN)")
    p.add_argument("--max-runtime-pct", dest="max_runtime_pct", type=float, default=0.0,
                   help="run-duration drift budget vs history mean, %% (0 = disabled, blocks when set)")
    p.add_argument("--skip-drift", dest="skip_drift", action="store_true")
    p.add_argument("--require-baseline", dest="require_baseline", action="store_true")
    args, unknown = p.parse_known_args(argv)
    if unknown:
        console.print(f"[bold red]pulse-gate: unknown option(s): {' '.join(unknown)} — run pulse-gate --help[/bold red]")
        sys.exit(2)

    # ---- C. policy-as-file: defaults < pulse.config.json < flags ----
    explicit_cfg = args.config
    if explicit_cfg is None and "--config" in (argv or []):
        console.print("[bold red]pulse-gate: --config requires a file operand (e.g. --config pulse.config.json)[/bold red]")
        sys.exit(2)
    policy = {}
    policy_file = None
    candidates = [explicit_cfg] if explicit_cfg else ["pulse.config.json"]
    for c in candidates:
        try:
            raw = json.loads(Path(c).read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("not a JSON object")
            policy = raw
            policy_file = c
            break
        except (OSError, json.JSONDecodeError, ValueError) as e:
            if explicit_cfg and c == explicit_cfg:
                console.print(f"[bold red]pulse-gate: --config {explicit_cfg} cannot be loaded — {e}[/bold red]")
                sys.exit(2)
            # auto-discovered: fail soft
    if policy_file:
        console.print(f"[dim]  policy: {policy_file}[/dim]")

    def policy_value(flag: str):
        # kebab-case flag -> camelCase policy key (JS parity: --max-flaky -> maxFlaky)
        kebab = flag.lstrip("-")
        camel = re.sub(r"-([a-z])", lambda m: m.group(1).upper(), kebab)
        return policy.get(camel)

    # flags > file: an explicit flag wins; else policy; else argparse default.
    # Explicitness is judged by argparse itself (defaults were registered as
    # sentinels), not by poking at argv — console scripts pass argv=None.
    _SENTINEL = ("__pulse_default__",)

    def _flag(dest_name, flag_str, default, cast):
        # 10: validate operands BEFORE the cast — a malformed value must exit 2
        # with a config-error message, not a traceback from int("bad").
        if dest_name in explicit_flags:
            raw = _explicit_value(flag_str)
            if raw is None:
                raw = getattr(args, dest_name)
        else:
            raw = policy_value(flag_str)
            if raw is None:
                return cast(default)
        cast_name = getattr(cast, "__name__", "")
        try:
            val = cast(raw)
        except (TypeError, ValueError):
            kind = "an integer" if cast_name == "int" else "a number"
            console.print(f"[bold red]pulse-gate: {flag_str} expects {kind} — got {json.dumps(raw)}[/bold red]")
            sys.exit(2)
        if cast_name == "int":
            try:
                if str(val) != str(raw).strip():
                    raise ValueError
            except ValueError:
                console.print(f"[bold red]pulse-gate: {flag_str} expects an integer — got {json.dumps(raw)}[/bold red]")
                sys.exit(2)
        return val

    explicit_flags = set()

    def _was_passed(dest_name):
        if dest_name in explicit_flags:
            return True
        return False

    def _mark(dest_name):
        explicit_flags.add(dest_name)

    # 11: argparse accepts BOTH `--flag value` and `--flag=value`; explicitness
    # must cover the equals form or `--max-flaky=2` silently falls back to the
    # policy/default while `--max-flaky 2` is honored.
    _argv_tokens = list(argv) if argv is not None else sys.argv[1:]
    for dest_name, flag_str in (
        ("max_flaky", "--max-flaky"),
        ("drift_pct", "--drift-pct"),
        ("drift_runs", "--drift-runs"),
        ("max_runtime_pct", "--max-runtime-pct"),
        ("ci_cost", "--ci-cost"),
        ("baseline_branch", "--baseline-branch"),
        ("baseline_ts", "--baseline-ts"),
        ("skip_drift", "--skip-drift"),
        ("require_baseline", "--require-baseline"),
    ):
        if flag_str in _argv_tokens or any(t.startswith(flag_str + "=") for t in _argv_tokens):
            _mark(dest_name)

    def _explicit_value(flag_str: str):
        # raw operand after `--flag` (space form beats = form), else None
        if flag_str in _argv_tokens:
            i = _argv_tokens.index(flag_str)
            if i + 1 < len(_argv_tokens) and not _argv_tokens[i + 1].startswith("--"):
                return _argv_tokens[i + 1]
        eq = next((t.split("=", 1)[1] for t in _argv_tokens if t.startswith(flag_str + "=")), None)
        return eq

    argv_tokens = list(argv) if argv is not None else sys.argv[1:]
    max_flaky = _flag("max_flaky", "--max-flaky", 0, int)
    drift_pct = _flag("drift_pct", "--drift-pct", 50.0, float)
    drift_runs_raw = _flag("drift_runs", "--drift-runs", 5, int)
    max_runtime_pct = _flag("max_runtime_pct", "--max-runtime-pct", 0.0, float)
    baseline_branch = args.baseline_branch if "baseline_branch" in explicit_flags else policy_value("--baseline-branch")
    baseline_ts = args.baseline_ts if "baseline_ts" in explicit_flags else policy_value("--baseline-ts")
    skip_drift = (args.skip_drift or "skip_drift" in explicit_flags or policy.get("skipDrift") is True)
    # 12: the policy file may set requireBaseline — the no-baseline guard must
    # honor it even though the CLI flag was never passed.
    require_baseline_flag = bool(args.require_baseline or policy.get("requireBaseline") is True)

    # ci-cost chain: flag > policy > env; a bare --ci-cost is a misconfig.
    _ci_flag = "ci_cost" in explicit_flags
    _ci_policy = policy.get("ciCost")
    _ci_env = os.environ.get("PULSE_CI_COST_PER_MIN")
    ci_cost = None
    if _ci_flag:
        try:
            ci_cost = float(args.ci_cost)
        except (TypeError, ValueError):
            console.print("[bold red]pulse-gate: --ci-cost expects a positive number (USD per CI minute)[/bold red]")
            sys.exit(2)
    elif _ci_policy is not None:
        ci_cost = float(_ci_policy)
    elif _ci_env:
        try:
            ci_cost = float(_ci_env)
        except ValueError:
            console.print("[bold red]pulse-gate: PULSE_CI_COST_PER_MIN expects a positive number (USD per CI minute)[/bold red]")
            sys.exit(2)
    ci_cost_known = ci_cost is not None and ci_cost > 0

    # ---- E. numeric validation (policy values can't be argparse-validated) ----
    checks = [
        ("maxFlaky", "--max-flaky", True),
        ("driftPct", "--drift-pct", False),
        ("driftRuns", "--drift-runs", True),
        ("maxRuntimePct", "--max-runtime-pct", False),
        ("ciCost", "--ci-cost", False),
    ]
    bad_policy = []
    for key, flag, wants_int in checks:
        v = policy_value(flag)
        if v is None:
            continue
        try:
            n = int(v) if wants_int else float(v)
            if wants_int and str(n) != str(v).strip():
                raise ValueError
        except (TypeError, ValueError):
            bad_policy.append(f"{key}={json.dumps(v)} (expects a number)")
    if bad_policy:
        console.print(f"[bold red]pulse-gate: invalid policy value(s) — {'; '.join(bad_policy)}[/bold red]")
        sys.exit(2)

    try:
        drift_runs = min(max(int(drift_runs_raw or 5), 2), 15)
    except (TypeError, ValueError):
        console.print("[bold red]pulse-gate: --drift-runs expects an integer (2-15)[/bold red]")
        sys.exit(2)
    if drift_runs_raw != drift_runs:
        note_drift_clamp = f"--drift-runs {drift_runs_raw} clamped to {drift_runs} (allowed 2-15)"
    else:
        note_drift_clamp = None

    # ---- report read ----
    output_dir_arg = args.outputdir or os.environ.get("PULSE_REPORT_DIR")
    candidates_dir = (
        [Path(output_dir_arg)]
        if output_dir_arg
        else [Path.cwd(), Path("test-results"), Path("pytest-report"), Path("pulse-report")]
    )
    dir_ = next((c for c in candidates_dir if (c / REPORT_FILE).is_file()), Path.cwd())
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

    # ---- history ----
    history_dir = Path(os.environ.get("PULSE_HISTORY_DIR") or args.history_dir or dir_ / "history")
    archive_ts = []
    if history_dir.is_dir():
        for f in history_dir.iterdir():
            if f.name.startswith(HISTORY_FILE_PREFIX) and f.name.endswith(".json"):
                try:
                    archive_ts.append(int(f.stem[len(HISTORY_FILE_PREFIX):]))
                except ValueError:
                    pass
    archive_ts.sort()

    # stale-report guard (pre-existing PY behavior, keep)
    if archive_ts:
        latest = max(archive_ts)
        if report_path.stat().st_mtime * 1000 < latest:
            console.print("[bold red]pulse-gate: STALE REPORT — playwright-pulse-report.json predates the newest trend archive.[/bold red]")
            sys.exit(2)

    current_ts = None
    if report.get("run", {}).get("timestamp"):
        try:
            current_ts = int(datetime.fromisoformat(
                report["run"]["timestamp"].replace("Z", "+00:00")
            ).timestamp() * 1000)
        except Exception:
            current_ts = None

    breaches: list = []
    notes: list = []
    if note_drift_clamp:
        notes.append(note_drift_clamp)

    # ---- A. baseline pick with per-branch filter ----
    baseline = None
    if baseline_ts is not None:
        if baseline_ts in archive_ts:
            baseline = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{baseline_ts}.json").read_text(encoding="utf-8"))
        else:
            console.print(f"[bold red]pulse-gate: --baseline-ts {baseline_ts} has no matching archive.[/bold red]")
            sys.exit(2)
    elif archive_ts:
        pool = [t for t in archive_ts if t != current_ts] if current_ts else list(archive_ts)
        if baseline_branch:
            branch_pool = []
            for ts in pool:
                try:
                    a = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{ts}.json").read_text(encoding="utf-8"))
                    if (a.get("run") or {}).get("branch") == baseline_branch:
                        branch_pool.append(ts)
                except (OSError, json.JSONDecodeError):
                    pass
            if len(branch_pool) != len(pool):
                notes.append(f"branch filter --baseline-branch {baseline_branch}: {len(branch_pool)}/{len(pool)} archive(s) match")
            pool = branch_pool
        if pool:
            baseline = json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{pool[-1]}.json").read_text(encoding="utf-8"))

    # ---- check 1: newly broken vs baseline ----
    if baseline is not None:
        baseline_status = {test_key(t): effective_status(t) for t in baseline.get("results") or []}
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
        if require_baseline_flag:
            src = "policy requireBaseline" if "--require-baseline" not in _argv_tokens else "--require-baseline"
            console.print(f"[bold red]pulse-gate: {src} set but no baseline archive exists in history/.[/bold red]")
            sys.exit(2)
        notes.append("no baseline archive found — newlyBroken check skipped (run pulse-generate-trend to enable)")

    # ---- check 2: flake budget ----
    flaky_tests = [t for t in results if effective_status(t) == "flaky"]
    flaky_count = len(flaky_tests)
    budget = max_flaky if max_flaky is not None else 0
    if flaky_count > budget:
        shown = ", ".join(test_key(t) for t in flaky_tests[:8])
        breaches.append(f"{flaky_count} flaky test(s) exceed the budget ({budget}): {shown}")
    elif flaky_count > 0 and flaky_count + 5 > budget and not breaches:
        notes.append(f"{flaky_count}/{budget} flaky budget used — consider fixing the flaky tests, then lowering (--max-flaky) stepwise")

    # ---- B. CI cost from retries (advisory, never blocks) ----
    if ci_cost_known:
        wasted_ms = 0
        wasted_tests = 0
        for t in results:
            # PY layout: dedupe sets retryHistory = previous attempts (the
            # deciding attempt IS the primary row). Every retryHistory entry
            # is a failed pre-deciding attempt — pure waste for flaky AND
            # still-failed tests alike.
            rh = t.get("retryHistory") or []
            w = sum((x.get("duration") or 0) for x in rh if isinstance(x, dict))
            if w > 0:
                wasted_ms += w
                wasted_tests += 1
        if wasted_ms > 0:
            usd = (wasted_ms / 60000.0) * ci_cost
            notes.append(
                f"CI burn from retries: {wasted_tests} test(s), {wasted_ms / 1000:.1f}s wasted "
                f"→ ~${usd:.2f} at ${ci_cost}/min — every flake you fix pays this back"
            )

    # ---- check 3: per-test duration drift vs median ----
    def effective_skip_drift():
        return skip_drift

    if skip_drift:
        notes.append("drift check disabled (--skip-drift)")
    elif not archive_ts:
        notes.append("no archives — drift check skipped")
    else:
        recent = ([t for t in archive_ts if t != current_ts][-drift_runs:] if current_ts else archive_ts[-drift_runs:])
        durations: dict = {}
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
                    low_sample += 1
                    continue
                med = statistics.median(arr)
                dur_now = t.get("duration", 0) or 0
                # 13: drift_pct must keep an explicit 0 budget — `or 50.0` turned
                # --drift-pct 0 into 50 and silently allowed the increase.
                if dur_now > med * (1 + float(drift_pct) / 100):
                    drifted.append(f"{test_key(t)} {t.get('duration')}ms vs median {int(med)}ms")
        if low_sample:
            notes.append(f"drift skipped for {low_sample} test(s) with <3 archived samples (median too volatile)")
        if drifted:
            breaches.append(f"{len(drifted)} test(s) slower than baseline median by >{drift_pct:g}%: {'; '.join(drifted[:5])}")

    # ---- D. runtime drift vs 20-run history mean (blocking when flag set) ----
    runtime_pct = float(max_runtime_pct or 0)
    if runtime_pct > 0 and archive_ts and report.get("run", {}).get("duration") is not None:
        pool = [t for t in archive_ts if t != current_ts] if current_ts else archive_ts
        hist = []
        for ts in pool[-20:]:
            try:
                d = (json.loads((history_dir / f"{HISTORY_FILE_PREFIX}{ts}.json").read_text(encoding="utf-8")).get("run") or {}).get("duration")
                if isinstance(d, (int, float)) and d > 0:
                    hist.append(d)
            except (OSError, json.JSONDecodeError):
                continue
        if len(hist) >= 3:
            mean = sum(hist) / len(hist)
            dur = report["run"]["duration"]
            pct = ((dur - mean) / mean) * 100
            if pct > runtime_pct:
                breaches.append(
                    f"run duration {dur / 1000:.1f}s is {round(pct)}% above the {len(hist)}-run mean "
                    f"{mean / 1000:.1f}s (budget +{runtime_pct:g}%)"
                )
            else:
                notes.append(
                    f"runtime {dur / 1000:.1f}s vs {len(hist)}-run mean {mean / 1000:.1f}s "
                    f"({pct >= 0 and '+' or ''}{round(pct)}%, budget +{runtime_pct:g}%)"
                )

    # ---- verdict ----
    for n in notes:
        console.print(f"[dim]  note: {n}[/dim]")
    if breaches:
        console.print(f"[bold red]\npulse-gate: BLOCKED — {len(breaches)} policy breach(es)[/bold red]")
        for b in breaches:
            console.print(f"[red]  ✗ {b}[/red]")
        sys.exit(1)
    console.print(f"[bold green]pulse-gate: PASS[/bold green] [dim]— {len(results)} tests, {flaky_count} flaky, gate policy satisfied[/dim]")
    sys.exit(0)


if __name__ == "__main__":
    main()
