"""Standup export for the pytest pulse trends — CSV/JSON table next to history.

Mirrors the JS generate-trend --export (columns: timestamp, branch, totals,
pass rate, duration). Written from the same archives the MCP trends tool reads,
so standup sheets and agent views see identical data.
"""

from __future__ import annotations

import csv
import json
import os
import struct
import zlib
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
                # 17: raw cells — csv.writer escapes once; pre-quoting here made
                # `feature/a,b` serialize as """feature/a,b""" (double quotes).
                w.writerow([_csv_cell(str(r[c])) for c in cols])
    else:
        out = base / "pulse-trends.json"
        out.write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    console.print(f"[bold blue]PulseReport:[/bold blue] exported {len(rows)} run(s) → {out}")


def _csv_cell(v: str) -> str:
    """CSV-injection guard (OWASP): neutralize spreadsheet formula prefixes
    (=+-@ and tab/CR). Do NOT pre-quote — csv.writer owns escaping (thread 17:
    pre-quoting produced a double-escaped cell for `feature/a,b`)."""
    if v and v[0] in ("=", "+", "-", "@"):
        return "'" + v
    if v and v[0] in ("\t", "\r", "\n"):
        return "'" + v
    return v


# ---------------------------------------------------------------- PNG (gap 2)

def _png_chunk(tag: bytes, data: bytes) -> bytes:
    return (struct.pack(">I", len(data)) + tag + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))


def _write_png(path: Path, w: int, h: int, pixels: bytearray) -> None:
    """Minimal truecolor PNG writer: zlib IDAT, no external deps."""
    raw = b"".join(b"\x00" + bytes(pixels[y * w * 3:(y + 1) * w * 3]) for y in range(h))
    with open(path, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n")
        fh.write(_png_chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        fh.write(_png_chunk(b"IDAT", zlib.compress(raw, 6)))
        fh.write(_png_chunk(b"IEND", b""))


def _chart_png(rows: list, path: Path) -> None:
    """Pass-rate bars over the trend window (one bar per run), 640x240.
    Gridlines at 25%, 50%, 75%, 100%; each bar labeled by its pass rate band.
    """
    W, H = 640, 240
    MARGIN, BASE = 8, H - 20
    px = bytearray(W * H * 3)
    # background #14181f, grid #262c36
    for i in range(W * H):
        px[i * 3:i * 3 + 3] = b"\x14\x18\x1f"
    for y in (BASE - int((BASE - 16) * q) for q in (0.25, 0.5, 0.75, 1.0)):
        for x in range(MARGIN, W - MARGIN):
            i = (y * W + x) * 3
            px[i:i + 3] = b"\x26\x2c\x36"

    # 19: when rows exceed the drawable width, fixed 2px bars overrun 640px
    # and the NEWEST runs fall off the chart. Render OLDEST→NEWEST from the
    # RIGHT so the newest run is always the right-most visible bar, sampling
    # an evenly-spaced subset when the history is longer than the canvas.
    rows_shown = rows
    max_bars = (W - 2 * MARGIN) // 4  # 2px bar + 2px gap minimum
    if len(rows) > max_bars:
        # sample newest + evenly spread older ones (dict-by-index dedupe);
        # index formula must SCALE the canvas span up to the row count, so the
        # NEWEST run (index len(rows)-1) is always the last sampled bar.
        idxs = sorted({round(i / (max_bars - 1) * (len(rows) - 1)) for i in range(max_bars)})
        rows_shown = [rows[i] for i in idxs[-max_bars:]]
    n = max(len(rows_shown), 1)
    bar_w = max(2, min(28, (W - 2 * MARGIN) // n - 2))
    gap = max(0, ((W - 2 * MARGIN) // n) - bar_w)
    x = W - MARGIN - min(bar_w, W - 2 * MARGIN)
    for r in reversed(rows_shown):
        rate = (r.get("passRatePercent") or 0) / 100.0
        hgt = int((BASE - 16) * rate)
        color = b"\x3f\xd9\x1c" if rate >= 0.95 else (b"\xe2\xb3\x38" if rate >= 0.8 else b"\xe1\x53\x1b")
        for yy in range(BASE - hgt, BASE):
            for xx in range(x, min(x + bar_w, W - MARGIN)):
                i = (yy * W + xx) * 3
                px[i:i + 3] = color
        x -= bar_w + gap
        if x < MARGIN:
            break
    # baseline
    for xx in range(MARGIN, W - MARGIN):
        i = (BASE * W + xx) * 3
        px[i:i + 3] = b"\x4a\x55\x68"
    _write_png(path, W, H, px)


def export_trends_png(output_dir: str) -> None:
    """Write pulse-trends.png chart next to the CSV/JSON exports."""
    base = Path(os.path.realpath(output_dir))
    history_dir = base / "history"
    if not history_dir.is_dir():
        console.print(f"[bold blue]PulseReport:[/bold blue] no history dir at {history_dir} — archive runs first.")
        return
    rows = _collect(history_dir)
    if not rows:
        console.print("[bold blue]PulseReport:[/bold blue] no archives to export.")
        return
    out = base / "pulse-trends.png"
    _chart_png(rows, out)
    console.print(f"[bold blue]PulseReport:[/bold blue] exported {len(rows)} run(s) → {out}")
