"""Standup export for the pytest pulse trends — CSV/JSON table next to history.

Mirrors the JS generate-trend --export (columns: timestamp, branch, totals,
pass rate, duration). Written from the same archives the MCP trends tool reads,
so standup sheets and agent views see identical data.
"""

from __future__ import annotations

import csv
import json
import os
from datetime import datetime, timezone
from pathlib import Path

from .shared_ui import console


def _collect(history_dir: Path) -> list[dict]:
    rows = []
    for f in sorted(history_dir.iterdir(), key=lambda p: p.name):
        if not (f.name.startswith("trend-") and f.name.endswith(".json")):
            continue
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        r = d.get("run") or {}
        total = r.get("totalTests") or 0
        passed = r.get("passed") or 0
        flaky = r.get("flaky") or 0
        rows.append({
            "timestamp": r.get("timestamp") or datetime.fromtimestamp(
                int(f.stem.replace("trend-", "")) / 1000, tz=timezone.utc
            ).strftime("%Y-%m-%dT%H:%M:%S.%fZ")[:-4] + "Z",
            "branch": r.get("branch") or "",
            "total": total,
            "passed": passed,
            "failed": r.get("failed") or 0,
            "skipped": r.get("skipped") or 0,
            "flaky": flaky,
            "passRatePercent": round((passed + flaky) / total * 1000) / 10 if total else 0,
            "durationMs": r.get("duration") or 0,
        })
    return rows


def export_trends(output_dir: str, fmt: str = "csv") -> None:
    base = Path(os.path.realpath(output_dir))
    history_dir = base / "history"
    if not history_dir.is_dir():
        console.print(f"[bold blue]PulseReport:[/bold blue] no history dir at {history_dir} — archive runs first.")
        return
    rows = _collect(history_dir)
    if not rows:
        console.print("[bold blue]PulseReport:[/bold blue] no archives to export.")
        return

    if fmt == "csv":
        out = base / "pulse-trends.csv"
        with open(out, "w", encoding="utf-8", newline="") as fh:
            w = csv.writer(fh, quoting=csv.QUOTE_MINIMAL)
            cols = ["timestamp", "branch", "total", "passed", "failed",
                    "skipped", "flaky", "passRatePercent", "durationMs"]
            w.writerow(cols)
            for r in rows:
                w.writerow([_csv_cell(str(r[c])) for c in cols])
    else:
        out = base / "pulse-trends.json"
        out.write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    console.print(f"[bold blue]PulseReport:[/bold blue] exported {len(rows)} run(s) → {out}")


def _csv_cell(v: str) -> str:
    """Quote cells containing comma/quote/newline (CSV-injection safe)."""
    if any(c in v for c in (",", '"', "\n", "\r")):
        return '"' + v.replace('"', '""') + '"'
    return v
