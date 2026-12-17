"""Merge multiple pulse JSON reports — mirrors merge-pulse-report.mjs logic.

Handles two scenarios:
  1. Sharded runs  → merge parallel output directories (each with its own JSON).
  2. Sequential runs (resetOnEachRun=False) → merge individual timestamped JSONs
     from the ``pulse-results/`` sub-directory into a single report.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import time
import uuid
from .report_writer import merge_raw_reports
from pathlib import Path
from typing import Optional
from .shared_ui import console, error_console


DEFAULT_OUTPUT_FILE = "playwright-pulse-report.json"
ATTACHMENTS_SUBDIR = "attachments"
INDIVIDUAL_SUBDIR = "pulse-results"
TEMP_SHARD_PREFIX = "pulse-shard-results-"


# ── Sequential-run merge (resetOnEachRun=False) ────────────────────────────────

def _safe_join(base_dir: str, *parts: str) -> str:
    base_real = os.path.realpath(base_dir)
    target_real = os.path.realpath(os.path.join(base_real, *parts))
    if os.path.commonpath([base_real, target_real]) != base_real:
        raise ValueError(f"Unsafe path outside {base_real}: {target_real}")
    return target_real


def merge_sequential_reports(output_dir: str, individual_sub: str = INDIVIDUAL_SUBDIR) -> Optional[str]:
    """
    Scan *output_dir*/*individual_sub* for timestamped JSON files and combine
    them into *output_dir*/*DEFAULT_OUTPUT_FILE*.

    Returns the path of the merged file, or None if nothing was found.
    """
    base_real = os.path.realpath(output_dir)
    sub_dir = _safe_join(base_real, individual_sub)
    if not os.path.isdir(sub_dir):
        console.print(f"[bold blue]PulseReport:[/bold blue] No individual reports directory found at {sub_dir}")
        return None

    json_files = sorted(
        [f for f in os.listdir(sub_dir) if f.endswith(".json")],
        key=lambda f: os.path.getmtime(_safe_join(sub_dir, f)),
    )

    if not json_files:
        console.print(f"[bold blue]PulseReport:[/bold blue] No individual report files found in {sub_dir}")
        return None

    reports = []
    for fname in json_files:
        fpath = _safe_join(sub_dir, fname)
        try:
            with open(fpath, "r", encoding="utf-8") as fh:
                reports.append(json.load(fh))
        except Exception as exc:
            console.print(f"[bold blue]PulseReport:[/bold blue] Failed to read {fpath}: {exc}")

    if not reports:
        return None

    merged = _merge_report_list(reports)
    out_path = _safe_join(base_real, DEFAULT_OUTPUT_FILE)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(merged, fh, indent=2, ensure_ascii=False)
    console.print(f"[bold blue]PulseReport:[/bold blue] Sequential reports merged → {out_path}")
    return out_path


# ── Sharded-run merge ──────────────────────────────────────────────────────────

def merge_shard_directories(
    output_dir: str,
    output_file: str = DEFAULT_OUTPUT_FILE,
    individual_sub: str = INDIVIDUAL_SUBDIR,
    cleanup: bool = True,
) -> Optional[str]:
    """
    Scan *output_dir* for shard sub-directories (folders that contain their own
    JSON report or individual-sub directory), merge them, and write the merged
    JSON plus consolidate attachments.

    Returns the path of the merged file, or None if nothing was found.
    """
    shard_dirs = _get_shard_dirs(output_dir, output_file, individual_sub)

    if not shard_dirs:
        console.print(f"[bold blue]PulseReport:[/bold blue] No shard directories found in {output_dir}")
        return None

    console.print(f"[bold blue]PulseReport:[/bold blue] Found {len(shard_dirs)} shard(s):")
    for d in shard_dirs:
        console.print(f"  - {os.path.basename(d)}")

    # Pre-merge sequential reports within each shard if needed
    base_dir = os.path.realpath(output_dir)
    for shard_dir in shard_dirs:
        resolved_shard = os.path.realpath(shard_dir)
        if os.path.commonpath([base_dir, resolved_shard]) != base_dir:
            continue
        shard_individual = _safe_join(resolved_shard, individual_sub)
        if os.path.isdir(shard_individual):
            console.print(f"  Merging sequential reports in shard {os.path.basename(resolved_shard)} …")
            merge_sequential_reports(resolved_shard, individual_sub)

    reports = []
    for shard_dir in shard_dirs:
        resolved_shard = os.path.realpath(shard_dir)
        if os.path.commonpath([base_dir, resolved_shard]) != base_dir:
            continue
        json_path = os.path.realpath(os.path.join(resolved_shard, os.path.basename(output_file)))
        if os.path.commonpath([resolved_shard, json_path]) != resolved_shard:
            continue
        if not os.path.exists(json_path):
            # If the main report is missing, try to merge shard files if they exist
            merged_shard = merge_shard_files(resolved_shard, output_file, cleanup=cleanup)
            if not merged_shard:
                console.print(f"  Warning: {json_path} not found and no shard files found in {shard_dir}, skipping")
                continue
            json_path = os.path.realpath(merged_shard)
            if os.path.commonpath([resolved_shard, json_path]) != resolved_shard:
                continue

        try:
            with open(json_path, "r", encoding="utf-8") as fh:
                reports.append(json.load(fh))
        except Exception as exc:
            console.print(f"  Warning: failed to read {json_path}: {exc}")

    if not reports:
        return None

    merged = _merge_report_list(reports)

    # Consolidate attachments
    global_attachments = os.path.realpath(os.path.join(base_dir, ATTACHMENTS_SUBDIR))
    if os.path.commonpath([base_dir, global_attachments]) != base_dir:
        raise ValueError("Invalid attachments directory path.")
    for shard_dir in shard_dirs:
        resolved_shard = os.path.realpath(shard_dir)
        if os.path.commonpath([base_dir, resolved_shard]) != base_dir:
            continue
        shard_att = os.path.realpath(os.path.join(resolved_shard, ATTACHMENTS_SUBDIR))
        if os.path.commonpath([resolved_shard, shard_att]) != resolved_shard:
            continue
        if os.path.isdir(shard_att):
            os.makedirs(global_attachments, exist_ok=True)
            shutil.copytree(shard_att, global_attachments, dirs_exist_ok=True)

    out_path = os.path.realpath(os.path.join(base_dir, os.path.basename(output_file)))
    if os.path.commonpath([base_dir, out_path]) != base_dir:
        raise ValueError("Invalid output report path.")
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(merged, fh, indent=2, ensure_ascii=False)
    console.print(f"\n[bold blue]PulseReport:[/bold blue] Merged report → {out_path}")
    _print_stats(merged)

    if cleanup:
        console.print("\n[bold blue]PulseReport:[/bold blue] Cleaning up shard directories…")
        for shard_dir in shard_dirs:
            shutil.rmtree(shard_dir, ignore_errors=True)
        console.print("[bold blue]PulseReport:[/bold blue] Cleanup complete.")

    return out_path


def merge_shard_files(
    output_dir: str,
    output_file: str = DEFAULT_OUTPUT_FILE,
    cleanup: bool = True,
) -> Optional[str]:
    """
    Scan *output_dir* for individual shard files (pulse-shard-results-*.json),
    merge them into *output_file*, and optionally clean them up.
    """
    base_dir = os.path.realpath(output_dir)
    if not os.path.isdir(base_dir):
        return None

    shard_files = sorted([
        f for f in os.listdir(base_dir)
        if (f.startswith(TEMP_SHARD_PREFIX) or f.startswith("." + TEMP_SHARD_PREFIX))
        and f.endswith(".json")
    ])

    if not shard_files:
        return None

    console.print(f"[bold blue]PulseReport:[/bold blue] Found {len(shard_files)} shard file(s) in {base_dir}")
    
    reports = []
    for fname in shard_files:
        fpath = os.path.realpath(os.path.join(base_dir, fname))
        if os.path.commonpath([base_dir, fpath]) != base_dir:
            continue
        try:
            with open(fpath, "r", encoding="utf-8") as fh:
                reports.append(json.load(fh))
        except Exception as exc:
            console.print(f"  Warning: failed to read {fpath}: {exc}")

    if not reports:
        return None

    merged = _merge_report_list(reports)
    
    out_path = os.path.realpath(os.path.join(base_dir, os.path.basename(output_file)))
    if os.path.commonpath([base_dir, out_path]) != base_dir:
        raise ValueError("Invalid output report path.")
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(merged, fh, indent=2, ensure_ascii=False)
    console.print(f"[bold blue]PulseReport:[/bold blue] Shard files merged → {out_path}")
    _print_stats(merged)

    if cleanup:
        for fname in shard_files:
            try:
                fpath = os.path.realpath(os.path.join(base_dir, fname))
                if os.path.commonpath([base_dir, fpath]) == base_dir:
                    os.unlink(fpath)
            except OSError:
                pass
        console.print("[bold blue]PulseReport:[/bold blue] Shard files cleanup complete.")

    return out_path


# ── Trend archiving ────────────────────────────────────────────────────────────

def archive_trend(
    output_dir: str,
    output_file: str = DEFAULT_OUTPUT_FILE,
    max_history: int = 15,
    branch: str | None = None,
    prune_days: str | None = None,
) -> bool:
    """Copy the current run JSON into a *history/* sub-directory for trend analysis.

    Returns False when the invocation must fail (missing report, unreadable
    report, or an invalid --prune operand — thread 51: such failures must
    abort BEFORE the archive is written); True on success.
    """
    base_real = os.path.realpath(output_dir)
    src = _safe_join(base_real, os.path.basename(output_file))
    if not os.path.isfile(src):
        console.print(f"[bold blue]PulseReport:[/bold blue] {src} not found, cannot archive trend.")
        return False

    history_dir = _safe_join(base_real, "history")
    os.makedirs(history_dir, exist_ok=True)

    try:
        with open(src, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        ts = (data.get("run") or {}).get("timestamp", "")
        ts_ms = int(time.time() * 1000)
        if ts:
            from datetime import datetime
            try:
                dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                ts_ms = int(dt.timestamp() * 1000)
            except Exception:
                pass
    except Exception as exc:
        console.print(f"[bold blue]PulseReport:[/bold blue] Cannot read {src}: {exc}")
        return False

    # Branch tagging (--branch flag > run.branch > env chain, mirroring the JS
    # generate-trend): archives carry run.branch so --baseline-branch can
    # filter the baseline pool. Legacy tagless archives stay valid. The user's
    # report file is left untouched — the archive carries the tag.
    archive_branch = (
        branch
        or (data.get("run") or {}).get("branch")
        or os.environ.get("PULSE_BRANCH")
        or os.environ.get("GITHUB_HEAD_REF")
        or os.environ.get("GIT_BRANCH")
    )
    if archive_branch and isinstance(data.get("run"), dict):
        data["run"]["branch"] = archive_branch
        # 07: auto re-archiving (generate-report / generate-pulse-report) reads
        # the report fresh; if it was never stamped (no --branch, no run.branch,
        # no env), subsequent archives lose the branch context. Tag the report
        # in place too so the branch survives every later archive.
        if not branch:
            try:
                rep = json.loads(open(src, "r", encoding="utf-8").read())
                run = rep.get("run") or {}
                if not run.get("branch") and not os.environ.get("PULSE_BRANCH") \
                        and not os.environ.get("GITHUB_HEAD_REF") and not os.environ.get("GIT_BRANCH"):
                    run["branch"] = archive_branch
                    with open(src, "w", encoding="utf-8") as fh2:
                        json.dump(rep, fh2, indent=2, ensure_ascii=False)
            except (OSError, json.JSONDecodeError):
                pass
        # explicit --branch without any source tag: stamp the report as well —
        # `generate-trend --branch main` must leave run.branch = main for the
        # NEXT automatic archive to inherit.
        elif isinstance(data.get("run"), dict) and not (data["run"].get("branch") or os.environ.get("PULSE_BRANCH")):
            try:
                rep = json.loads(open(src, "r", encoding="utf-8").read())
                (rep.get("run") or {})["branch"] = branch
                with open(src, "w", encoding="utf-8") as fh2:
                    json.dump(rep, fh2, indent=2, ensure_ascii=False)
            except (OSError, json.JSONDecodeError):
                pass

    dest = _safe_join(history_dir, f"trend-{ts_ms}.json")
    with open(dest, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
    console.print(f"[bold blue]PulseReport:[/bold blue] Archived trend → {dest}"
                  + (f" (branch: {archive_branch})" if archive_branch else ""))

    # Prune old history files. --prune <Nd> overrides the count-based keep-N:
    # age-based deletion for retention windows ("keep 90 days", not "keep 15").
    history_files = sorted(
        [f for f in os.listdir(history_dir) if f.startswith("trend-") and f.endswith(".json")],
        key=lambda f: _trend_ts(f),
    )
    invalid_prune = False
    if prune_days:
        m = re.match(r"^(\d+)d$", str(prune_days).strip())
        if not m:
            # 51: a malformed retention operand must fail the invocation BEFORE
            # the archive is written — exiting 0 here silently skipped the
            # default count-based pruning too.
            console.print(f"[bold red]PulseReport: --prune expects <Nd> (e.g. 90d), got {prune_days!r} — archive aborted.[/bold red]")
            invalid_prune = True
        else:
            cutoff_ms = int(time.time() * 1000) - int(m.group(1)) * 86400_000
            for fname in history_files:
                if _trend_ts(fname) < cutoff_ms:
                    try:
                        os.unlink(_safe_join(history_dir, fname))
                        pruned += 1
                    except OSError:
                        pass
            if pruned:
                console.print(f"[bold blue]PulseReport:[/bold blue] Pruned {pruned} archive(s) older than {prune_days}.")
            else:
                console.print(f"[bold blue]PulseReport:[/bold blue] No archives older than {prune_days} — nothing pruned.")
    elif len(history_files) > max_history:
        to_delete = history_files[: len(history_files) - max_history]
        for fname in to_delete:
            try:
                os.unlink(_safe_join(history_dir, fname))
            except OSError:
                pass
        console.print(f"[bold blue]PulseReport:[/bold blue] Pruned {len(to_delete)} old history files.")

    if invalid_prune:
        return False
    return True


def _trend_ts(fname: str) -> int:
    try:
        return int(fname.replace("trend-", "").replace(".json", ""))
    except Exception:
        return 0


# ── Internal helpers ───────────────────────────────────────────────────────────

def _merge_report_list(reports: list) -> dict:
    return merge_raw_reports(reports)


def _get_shard_dirs(output_dir: str, output_file: str, individual_sub: str) -> list:
    base_real = os.path.realpath(output_dir)
    if not os.path.isdir(base_real):
        return []

    dirs = []
    for entry in os.scandir(base_real):
        if not entry.is_dir():
            continue
        if entry.name in (ATTACHMENTS_SUBDIR, individual_sub):
            continue
        entry_real = _safe_join(base_real, entry.name)
        has_report = os.path.isfile(_safe_join(entry_real, os.path.basename(output_file)))
        has_individual = os.path.isdir(_safe_join(entry_real, individual_sub))

        # Also check if this directory contains any shard files (xdist-style)
        # which might not have been merged yet by the worker's master process.
        has_shards = any(
            (f.startswith(TEMP_SHARD_PREFIX) or f.startswith("." + TEMP_SHARD_PREFIX))
            and f.endswith(".json")
            for f in os.listdir(entry_real)
        )

        if has_report or has_individual or has_shards:
            dirs.append(entry_real)
    return dirs



def _print_stats(merged: dict) -> None:
    run = merged.get("run") or {}
    console.print(f"  Total: {run.get('totalTests', 0)}  "
          f"Passed: {run.get('passed', 0)}  "
          f"Failed: {run.get('failed', 0)}  "
          f"Skipped: {run.get('skipped', 0)}  "
          f"Flaky: {run.get('flaky', 0)}")
