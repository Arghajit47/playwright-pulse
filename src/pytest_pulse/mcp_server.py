#!/usr/bin/env python3
"""pulse-mcp-server — MCP server for pytest-pulse-report.

Zero-dependency stdio JSON-RPC 2.0 server exposing a pulse report directory
to MCP clients (Cursor, Claude, VS Code, Hermes, ...). Read-only; all file
access is sandboxed to the report directory; reads are mtime-cached.

12 tools:
  pulse_get_summary, pulse_list_tests, pulse_get_test,
  pulse_get_failure_groups, pulse_get_attachment, pulse_get_trace,
  pulse_get_trends, pulse_inspect_trace, pulse_diagnose,
  pulse_compare_runs, pulse_get_performance, pulse_get_brief

3 prompts: pulse-analyze-failures, pulse-standup-brief, pulse-fix-plan
"""
from __future__ import annotations

import base64
import fnmatch
import io
import json
import mimetypes
import os
import re
import sys
import time
import zlib
from pathlib import Path

PROTOCOL_VERSION = "2025-06-18"
SERVER_NAME = "pytest-pulse-mcp"
SERVER_VERSION = "1.0.3"

# ---------------------------------------------------------------- args

def _parse_args(argv):
    out_dir = None
    i = 1
    while i < len(argv):
        if argv[i] in ("--outputDir", "-o") and i + 1 < len(argv):
            out_dir = argv[i + 1]
            i += 2
        else:
            i += 1
    if out_dir is None:
        out_dir = os.environ.get("PULSE_REPORT_DIR")
    if out_dir:
        if any(ord(ch) < 32 for ch in str(out_dir)):
            raise ValueError("Invalid output directory: control characters are not allowed.")
        base_dir = os.path.realpath(os.getcwd())
        resolved_str = os.path.realpath(os.path.join(base_dir, str(out_dir)))
        if os.path.commonpath([base_dir, resolved_str]) != base_dir:
            raise ValueError("Invalid output directory: path traversal is not allowed.")
        return resolved_str
    # auto-discover: pulse-report/playwright-pulse-report.json near config files
    for cand in (Path.cwd(), *Path.cwd().parents):
        for conf in ("pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"):
            f = cand / conf
            if not f.exists():
                continue
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            m = re.search(r"--pulse-output-dir\s*=\s*([^\s\"']+)", text)
            if m:
                return str(cand / m.group(1).strip("\"'"))
    return "pulse-report"

OUTPUT_DIR = Path(_parse_args(sys.argv)).resolve()

# ---------------------------------------------------------------- report loading (mtime-cached)

_cache: dict = {"mtime": None, "data": None, "path": None}

def _find_report_json() -> Path | None:
    for name in ("playwright-pulse-report.json",):
        p = (OUTPUT_DIR / name).resolve()
        try:
            p.relative_to(OUTPUT_DIR)
        except ValueError:
            continue
        if p.exists():
            return p
    return None
def _load_report():
    p = _find_report_json()
    if p is None:
        return None
    mtime = p.stat().st_mtime
    if _cache["path"] == p and _cache["mtime"] == mtime and _cache["data"] is not None:
        return _cache["data"]
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    _cache["mtime"] = mtime
    _cache["data"] = data
    _cache["path"] = p
    return data

# ---------------------------------------------------------------- schema normalization

def _norm_result(t: dict) -> dict:
    """Normalize a pytest-pulse result entry for the tools."""
    status = t.get("final_status") or t.get("status") or "unknown"
    out = {
        "id": t.get("id"),
        "name": t.get("name"),
        "status": status,
        "durationMs": _duration_ms(t.get("duration")),
        "retries": t.get("retries", 0),
        "browser": t.get("browser", "N/A"),
        "file": t.get("spec_file") or t.get("configFile") or "",
    }
    err = t.get("errorMessage")
    if err:
        if isinstance(err, dict):
            out["errorMessage"] = err.get("message") or json.dumps(err)
            out["errorStack"] = err.get("stack") or err.get("stackTrace")
        else:
            out["errorMessage"] = str(err)
    steps = t.get("steps") or []
    out["stepsCount"] = len(steps)
    out["tags"] = t.get("tags") or []
    out["severity"] = t.get("severity") or ""
    return out

def _duration_ms(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return v
    s = str(v).strip().lower()
    m = re.match(r"^([\d.]+)\s*(ms|s|m|h)$", s)
    if not m:
        try:
            return float(s)
        except ValueError:
            return None
    num = float(m.group(1))
    return {"ms": num, "s": num * 1000, "m": num * 60000, "h": num * 3600000}[m.group(2)]

def _env_summary(run: dict) -> list[dict]:
    env = run.get("environment") or {}
    if not isinstance(env, dict):
        return []
    out = []
    node = env.get("node") or ""
    out.append({
        "host": env.get("host", ""),
        "os": env.get("os", ""),
        "node": node if "python" in str(node).lower() or node.startswith("v") else f"python {node}".strip(),
        "cpu": (env.get("cpu") or {}).get("model", "") if isinstance(env.get("cpu"), dict) else str(env.get("cpu", "")),
    })
    return out

# ---------------------------------------------------------------- attachment / trace paths (sandboxed)

def _sandbox(rel_path: str) -> Path | None:
    """Resolve an attachment path INSIDE the output dir, then double-check the
    FINAL target (symlink chains resolve on the second pass too) stays inside
    — `../` traversal and symlink escapes both fail relative_to (27)."""
    if not rel_path:
        return None
    try:
        p = (OUTPUT_DIR / rel_path).resolve()
        p.relative_to(OUTPUT_DIR)
    except (ValueError, OSError):
        return None
    # symlink chain: the resolved real path must also live inside OUTPUT_DIR
    try:
        real = p.resolve()
        real.relative_to(OUTPUT_DIR)
    except (ValueError, OSError):
        return None
    return p if p.exists() else None

def _find_attachments(t: dict) -> dict:
    atts = {"screenshots": [], "videos": [], "traces": [], "other": []}
    for s in t.get("screenshots") or []:
        atts["screenshots"].append(s if isinstance(s, str) else s.get("path", ""))
    if t.get("videoPath"):
        atts["videos"].append(t["videoPath"])
    if t.get("tracePath"):
        atts["traces"].append(t["tracePath"])
    for a in t.get("attachments") or []:
        if isinstance(a, dict):
            atts["other"].append(a.get("path") or a.get("name") or "")
    return atts

def _trace_rel(t: dict) -> str | None:
    tp = t.get("tracePath")
    if tp:
        return tp
    tr = _find_attachments(t).get("traces") or []
    return tr[0] if tr else None

# ---------------------------------------------------------------- hand-rolled trace.zip reader

def _read_trace_zip(path: Path):
    """Minimal ZIP reader for Playwright trace.zips: reads trace + stdio entries
    from the central directory, inflates them, returns parsed action list."""
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    # find End of Central Directory
    eocd = raw.rfind(b"PK\x05\x06")
    if eocd < 0:
        return None
    (cd_count, cd_size, cd_off) = (0, 0, 0)
    try:
        cd_count = int.from_bytes(raw[eocd + 10:eocd + 12], "little")
        cd_size = int.from_bytes(raw[eocd + 12:eocd + 14], "little")
        cd_off = int.from_bytes(raw[eocd + 16:eocd + 20], "little")
    except Exception:
        return None
    entries = []
    pos = cd_off
    end = min(cd_off + cd_size, len(raw))
    while pos + 46 <= end and raw[pos:pos + 4] == b"PK\x01\x02":
        nlen = int.from_bytes(raw[pos + 28:pos + 30], "little")
        elen = int.from_bytes(raw[pos + 30:pos + 32], "little")
        clen = int.from_bytes(raw[pos + 32:pos + 34], "little")
        lho = int.from_bytes(raw[pos + 42:pos + 46], "little")
        name = raw[pos + 46:pos + 46 + nlen].decode("utf-8", "replace")
        entries.append((name, lho, clen))
        pos += 46 + nlen + elen + clen
    files = {}
    for name, lho, clen in entries:
        if lho + 30 > len(raw):
            continue
        method = int.from_bytes(raw[lho + 8:lho + 10], "little")
        dsize = int.from_bytes(raw[lho + 22:lho + 26], "little")
        dstart = lho + 30 + int.from_bytes(raw[lho + 26:lho + 28], "little") \
            + int.from_bytes(raw[lho + 28:lho + 30], "little")
        comp = raw[dstart:dstart + clen]
        try:
            data = zlib.decompress(comp, -15) if method == 8 else (comp if dsize == len(comp) else comp)
        except zlib.error:
            continue
        files[name] = data
    # trace file: ndjson of actions
    actions = []
    for name, data in files.items():
        if name == "trace" or name.endswith("trace") or name.endswith(".trace"):
            for line in data.decode("utf-8", "replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                actions.append(ev)
    return actions

def _summarize_trace(actions):
    out = []
    for ev in actions:
        typ = ev.get("type", "")
        if typ in ("action", "event"):
            out.append({
                "action": ev.get("message") or ev.get("title") or typ,
                "selector": ev.get("selector") or "",
                "url": ev.get("url") or "",
                "durationMs": ev.get("duration", 0),
                "source": f"{ev.get('file', '')}:{ev.get('line', '')}".strip(":"),
            })
        elif typ == "error" or (ev.get("error")):
            out.append({"error": ev.get("error") or ev.get("message") or ""})
    return out

# ---------------------------------------------------------------- history / trends

def _load_history_runs():
    # CI escape hatch: archives fetched from an artifact store/volume can sit anywhere;
    # PULSE_HISTORY_DIR points trends data at them instead of <outputDir>/history.
    override = os.environ.get("PULSE_HISTORY_DIR")
    hist_dir = Path(override).expanduser().resolve() if override else (OUTPUT_DIR / "history").resolve()
    runs = []
    if not override:
        try:
            hist_dir.relative_to(OUTPUT_DIR)
        except ValueError:
            return runs
    if not hist_dir.exists():
        return runs
    files = sorted(hist_dir.glob("trend-*.json"), key=lambda p: p.name)
    for f in files:
        try:
            resolved_f = f.resolve()
            resolved_f.relative_to(hist_dir)
            with open(resolved_f, "r", encoding="utf-8") as fh:
                runs.append(json.load(fh))
        except (OSError, ValueError, json.JSONDecodeError):
            continue
    return runs

# ---------------------------------------------------------------- tools

TOOLS = [
    {"name": "pulse_get_summary", "description": "Run totals, pass rate, duration, browsers, environment for the latest pulse report. Start here."},
    {"name": "pulse_list_tests", "description": "Compact test list with filters (status, file, name, browser) and pagination (limit/offset)."},
    {"name": "pulse_get_test", "description": "Full detail for one test by id or name: error, stack, steps, stdout, retry history, attachments."},
    {"name": "pulse_get_failure_groups", "description": "Cluster failures by normalized error signature: N failures = M unique root causes, each with a playbookHint remediation strategy."},
    {"name": "pulse_get_attachment", "description": "List attachments for a test; optionally return a screenshot image (base64) via includeImage."},
    {"name": "pulse_get_trace", "description": "Locate the Playwright trace.zip for a test and the command to open it."},
    {"name": "pulse_get_trends", "description": "Pass-rate history across a window (runs: 1-15), stabilityScore 0-100, per-test flakeRatePercent, cumulative failureLedger, tests newly broken in the latest run."},
    {"name": "pulse_inspect_trace", "description": "Read inside a test's trace.zip: action timeline with selectors, durations, source lines, failing action error."},
    {"name": "pulse_diagnose", "description": "One-call triage for a failed test: error evidence, retry drift, cross-run recurrence, trace evidence."},
    {"name": "pulse_compare_runs", "description": "Diff latest run vs previous history run: newly broken, fixed, still-broken tests."},
    {"name": "pulse_get_performance", "description": "Slowest tests and steps, total test time, retry-wasted time, duration trend watch."},
    {"name": "pulse_get_brief", "description": "Ready-to-paste standup brief; format arg: markdown (default) | slack | html."},
    {"name": "pulse_predict", "description": "Least-squares pass-rate projection over the trend window: improving/degrading/flat verdict, projected next 5 runs, breach-in-N when passRateFloor given (needs 3+ archived runs).",
     "inputSchema": {"type": "object", "properties": {"runs": {"type": "integer", "minimum": 3, "maximum": 15, "description": "Trend window size (default 10)"}, "passRateFloor": {"type": "number", "description": "Breach threshold in percent"}}}},
    {"name": "pulse_quarantine_readiness", "description": "Tests misbehaving in minRuns+ consecutive archived runs (flaky attempts count bad; skipped breaks the streak). Feeds the pulse-notify --quarantine skip-hook emitter.",
     "inputSchema": {"type": "object", "properties": {"minRuns": {"type": "integer", "minimum": 1, "default": 2, "description": "Consecutive-bad-run threshold"}}}},
]

PROMPTS = [
    {"name": "pulse-analyze-failures", "description": "Analyze all failures: summary → failure groups → diagnose the biggest group → recommended fixes.", "template": "Analyze my pulse test report failures. Start with pulse_get_summary, then pulse_get_failure_groups, diagnose the biggest group with pulse_diagnose, and recommend fixes."},
    {"name": "pulse-standup-brief", "description": "One call: a standup-ready brief of the latest run.", "template": "Give me a standup brief for my latest test run using pulse_get_brief and pulse_get_trends."},
    {"name": "pulse-fix-plan", "description": "Prioritized fix plan ordered by impact (count x recurrence).", "template": "Build a prioritized fix plan from my test failures: use pulse_get_failure_groups and pulse_diagnose on each group, then order fixes by impact."},
]

def _no_report():
    return {"error": f"No playwright-pulse-report.json found under {OUTPUT_DIR}. Generate a report first (pytest with --pulse-report, then generate-report)."}

def _find_test(report, test_id=None, name=None):
    if not test_id and not name:
        return None
    results = report.get("results", [])
    if test_id:
        for t in results:
            if t.get("id") == test_id:
                return t
    if name:
        for t in results:
            if name in str(t.get("name", "")):
                return t
    return None

def _norm_error(t):
    err = t.get("errorMessage")
    if isinstance(err, dict):
        return err.get("message") or json.dumps(err)
    return str(err) if err else None

_ERR_SIG_RE = re.compile(r"^(.*?)(?::\d+:)?\s*(AssertionError|Error|Exception|Failed|TimedOut)?", re.S)

def _err_signature(t):
    err = _norm_error(t) or ""
    first = err.strip().splitlines()[0] if err.strip() else ""
    first = re.sub(r"^\s*/.*?:\d+:?\s*", "", first)  # strip file:line prefix
    first = re.sub(r"'[^']*'", "'…'", first)
    first = re.sub(r'"[^"]*"', '"…"', first)
    first = first[:120]
    return first or "no error message"

def t_summary(report, args=None):
    run = report.get("run", {})
    results = report.get("results", [])
    browsers = sorted({str(t.get("browser", "N/A")) for t in results})
    dur = run.get("duration")
    return {
        "runId": run.get("id"),
        "timestamp": run.get("timestamp"),
        "totalTests": run.get("totalTests", len(results)),
        "passed": run.get("passed"),
        "failed": run.get("failed"),
        "skipped": run.get("skipped"),
        "flaky": run.get("flaky"),
        "passRatePercent": round(run.get("passed", 0) / run.get("totalTests", 1) * 100),
        "duration": dur if isinstance(dur, str) else _fmt_ms(dur),
        "browsers": browsers,
        "environments": _env_summary(run),
        "historyRunsAvailable": len(_load_history_runs()),
        "hint": "All green. Use pulse_list_tests to browse individual tests." if not run.get("failed") else "Failures found. Use pulse_get_failure_groups to cluster them.",
    }

def _fmt_ms(v):
    if v is None:
        return None
    try:
        s = float(v) / 1000
    except (TypeError, ValueError):
        return str(v)
    if s < 60:
        return f"{s:.1f}s"
    m, sec = divmod(int(s), 60)
    if m < 60:
        return f"{m}m {sec}s"
    h, m = divmod(m, 60)
    return f"{h}h {m}m {sec}s"

def t_list_tests(report, args):
    results = report.get("results", [])
    status = (args or {}).get("status")
    file_f = (args or {}).get("file")
    name = (args or {}).get("name")
    browser = (args or {}).get("browser")
    limit = int((args or {}).get("limit") or 50)
    offset = int((args or {}).get("offset") or 0)
    sel = []
    for t in results:
        n = _norm_result(t)
        if status and n["status"].lower() != status.lower():
            continue
        if file_f and file_f.lower() not in (n["file"] or "").lower():
            continue
        if name and name.lower() not in (n["name"] or "").lower():
            continue
        if browser and browser.lower() not in (n["browser"] or "").lower():
            continue
        sel.append(n)
    return {"total": len(sel), "offset": offset, "returned": min(limit, max(0, len(sel) - offset)),
            "tests": sel[offset:offset + limit]}

def t_get_test(report, args):
    args = args or {}
    t = _find_test(report, args.get("testId"), args.get("testName"))
    if not t:
        return {"error": "No test matched. Use pulse_list_tests to find IDs."}
    out = _norm_result(t)
    steps = t.get("steps") or []
    out["steps"] = [{"title": s.get("title"), "status": s.get("status"),
                     "durationMs": _duration_ms(s.get("duration"))} for s in steps]
    err = t.get("errorMessage")
    if err:
        out["error"] = err if isinstance(err, str) else err.get("message")
        out["stack"] = err.get("stack") if isinstance(err, dict) else None
    out["stdout"] = t.get("stdout") or ""
    out["retryHistory"] = t.get("retryHistory") or []
    out["annotations"] = t.get("annotations") or []
    atts = _find_attachments(t)
    out["attachments"] = {k: len(v) for k, v in atts.items()}
    out["hint"] = "Use pulse_get_trace to locate the Playwright trace for this test."
    return out

def t_failure_groups(report, args):
    groups = {}
    for t in report.get("results", []):
        n = _norm_result(t)
        if n["status"] not in ("failed", "timedout"):
            continue
        sig = _err_signature(t)
        g = groups.setdefault(sig, {"signature": sig, "count": 0, "testIds": [], "sampleTest": n["name"]})
        g["count"] += 1
        g["testIds"].append(n["id"])
    gs = sorted(groups.values(), key=lambda g: -g["count"])
    from .playbook import playbook_hint
    for g in gs:
        g["playbookHint"] = playbook_hint(g["signature"])
    return {"totalFailures": sum(g["count"] for g in gs), "uniqueCauses": len(gs), "groups": gs,
            "hint": f"All failures share {len(gs)} root cause(s). Fixing the top one likely fixes most of the run." if gs else "No failures."}

def t_attachment(report, args):
    args = args or {}
    t = _find_test(report, args.get("testId"), args.get("testName"))
    if not t:
        return {"error": "No test matched."}
    atts = _find_attachments(t)
    out = {"screenshots": [p for p in atts["screenshots"] if p], "videos": atts["videos"], "traces": atts["traces"], "other": atts["other"]}
    if args.get("includeImage") and out["screenshots"]:
        p = _sandbox(out["screenshots"][0])
        if p:
            out["imageBase64"] = base64.b64encode(p.read_bytes()).decode()
            out["imageMime"] = mimetypes.guess_type(str(p))[0] or "image/png"
    return out

def t_trace(report, args):
    args = args or {}
    t = _find_test(report, args.get("testId"), args.get("testName"))
    if not t:
        return {"error": "No test matched."}
    rel = _trace_rel(t)
    if not rel:
        return {"error": "No trace found for this test (enable --tracing on)."}
    p = _sandbox(rel)
    if not p:
        return {"error": f"Trace path {rel} not found under the report dir."}
    return {"tracePath": rel, "howToOpen": f"playwright show-trace {rel}", "exists": True, "sizeBytes": p.stat().st_size}

def t_trends(report, args):
    runs_arg = (args or {}).get("runs")
    try:
        window = min(max(int(runs_arg), 1), 15) if runs_arg else 10
    except (TypeError, ValueError):
        window = 10
    all_runs = _load_history_runs()
    runs = all_runs[-window:]
    out_runs = []
    for h in runs:
        r = h.get("run", h)
        out_runs.append({
            "timestamp": r.get("timestamp"),
            "total": r.get("totalTests"), "passed": r.get("passed"), "failed": r.get("failed"),
            "skipped": r.get("skipped", 0), "flaky": r.get("flaky", 0),
            "passRatePercent": round((r.get("passed", 0) / r.get("totalTests", 1)) * 100),
        })
    cur = t_summary(report)
    out_runs.append({k: cur[k] for k in ("timestamp", "totalTests", "passed", "failed", "skipped", "flaky", "passRatePercent")})
    # rename totalTests → total for uniformity
    out_runs = [{**r, "total": r.get("totalTests", r.get("total")),
                 "passRatePercent": round((r.get("passed", 0) + r.get("flaky", 0)) / r.get("total", 1) * 1000) / 10}
                for r in out_runs]

    # Outcome-weighted window analysis (keyed by stable identity name [browser]):
    # instability = failed AND flaky outcomes; flake rate = both misbehaviors' share.
    appearance = {}  # key -> {"failed": n, "ok": n, "flaky": n, "total": n, "sample": name}
    for h in runs:
        for t in h.get("results", []):
            key = t.get("name")
            if t.get("browser"):
                key = f"{key} [{t.get('browser')}]"
            a = appearance.setdefault(key, {"failed": 0, "ok": 0, "flaky": 0, "total": 0,
                                            "sample": t.get("name")})
            a["total"] += 1
            st = t.get("final_status") or t.get("status")
            if st == "failed":
                a["failed"] += 1
            elif st == "flaky":
                a["flaky"] += 1
            else:
                a["ok"] += 1
    # Note: the history entries hold per-archived-run results; the newest
    # (current) run is compared separately below.
    for t in report.get("results", []):
        key = t.get("name")
        if t.get("browser"):
            key = f"{key} [{t.get('browser')}]"
        a = appearance.setdefault(key, {"failed": 0, "ok": 0, "flaky": 0, "total": 0,
                                        "sample": t.get("name")})
        a["total"] += 1
        st = t.get("final_status") or t.get("status")
        if st == "failed":
            a["failed"] += 1
        elif st == "flaky":
            a["flaky"] += 1
        else:
            a["ok"] += 1

    flaky_tests = []
    total_outcome_obs = 0
    total_failed_obs = 0
    weighted_penalty = 0.0
    for key, a in appearance.items():
        total_outcome_obs += a["total"]
        total_failed_obs += a["failed"] + a["flaky"]
        # Stability penalty: failed = 1.0, flaky = 0.5 (item 18: weighted
        # parity with the JS 0.3.6 formula — a recovered flake costs half a
        # hard failure).
        weighted_penalty += a["failed"] * 1.0 + a["flaky"] * 0.5
        if a["total"] >= 2 and (a["failed"] > 0 or a["flaky"] > 0) and a["ok"] > 0:
            flaky_tests.append({
                "name": a["sample"],
                "identity": key,
                "failedIn": a["failed"],
                "flakyIn": a["flaky"],
                "ofLastRuns": a["total"],
                "flakeRatePercent": round((a["failed"] + a["flaky"]) / a["total"] * 1000) / 10,
            })
    flaky_tests.sort(key=lambda x: -x["flakeRatePercent"])

    # Run-level stability score (0–100): penalty = 1 per failed + 0.5 per flaky
    # observation (weighted, matching the JS 0.3.6 formula — item 18 fix).
    stability_score = (
        max(0, round((1 - min(1, weighted_penalty / total_outcome_obs)) * 100))
        if total_outcome_obs else None
    )

    if runs:
        prev = {(t.get("final_status") or t.get("status")): set() for t in runs[-1].get("results", [])}
        prev_ok = {t.get("name") for t in runs[-1].get("results", [])
                   if (t.get("final_status") or t.get("status")) in ("passed", "flaky")}
    else:
        prev_ok = set()
    newly_broken = [t.get("name") for t in report.get("results", [])
                    if (t.get("final_status") or t.get("status")) in ("failed", "timedout")
                    and t.get("name") in prev_ok]

    ledger = None
    if out_runs:
        first, last = out_runs[0], out_runs[-1]
        ledger = {
            "windowRuns": len(out_runs),
            "firstRun": first.get("timestamp"),
            "lastRun": last.get("timestamp"),
            "cumulativeFailedObservations": total_failed_obs,
            "uniqueFlakyIdentities": len(flaky_tests),
            "avgFailuresPerRun": round(total_failed_obs / max(len(out_runs), 1) * 100) / 100,
            "netStatusChange": (last.get("failed") or 0) - (first.get("failed") or 0),
        }

    # ---- groupBy (browser|group): worst-first slices w/ pass rate ----
    group_by = (args or {}).get("groupBy")
    groups = None
    if group_by in ("browser", "group"):
        gmap: dict = {}
        # Seed groups from CURRENT results too: with no archives, a report
        # holding a failed test previously produced groups: [] and the group
        # only appeared once an archive seeded it (thread 21).
        for t in report.get("results", []):
            g = t.get("browser") if group_by == "browser" else (t.get("group") or t.get("suiteName") or "ungrouped")
            gmap.setdefault(g, {"pass": 0, "total": 0})
        for h in runs:
            for t in h.get("results", []):
                g = t.get("browser") if group_by == "browser" else (t.get("group") or t.get("suiteName") or "ungrouped")
                gmap.setdefault(g, {"pass": 0, "total": 0})
        for t in report.get("results", []):
            g = t.get("browser") if group_by == "browser" else (t.get("group") or t.get("suiteName") or "ungrouped")
            st = t.get("final_status") or t.get("status")
            gmap[g]["total"] += 1
            if st in ("passed", "flaky"):
                gmap[g]["pass"] += 1
        groups = [
            {"group": g, "passRatePercent": round(v["pass"] / v["total"] * 1000) / 10, "tests": v["total"]}
            for g, v in sorted(gmap.items(), key=lambda kv: (kv[1]["pass"] / max(kv[1]["total"], 1)))
            if v["total"] > 0
        ]

    # ---- anomaly: z-score on the latest run's failure share vs window ----
    anomaly = None
    if len(out_runs) >= 4:
        shares = [(r["failed"] / r["total"]) if r.get("total") else 0.0 for r in out_runs]
        latest = shares[-1]
        hist = shares[:-1]
        mean = sum(hist) / len(hist)
        var = sum((x - mean) ** 2 for x in hist) / len(hist)
        sd = var ** 0.5
        z = (latest - mean) / sd if sd > 0 else 0.0
        severity = "alert" if abs(z) >= 3 else ("watch" if abs(z) >= 2 else None)
        if severity:
            anomaly = {"z": round(z, 2), "severity": severity}

    return {"historyRuns": len(all_runs), "windowRuns": len(out_runs), "runs": out_runs,
            "stabilityScore": stability_score,
            "flakyTests": flaky_tests[:20],
            "failureLedger": ledger,
            "newlyBrokenInLatestRun": newly_broken,
            "groups": groups,
            "anomaly": anomaly,
            "hint": "Some tests newly broke in the latest run — prime candidates for triage." if newly_broken else None}

def _newly_broken(report, runs):
    if not runs:
        return []
    prev = {(t.get("final_status") or t.get("status")): set() for t in runs[-1].get("results", [])}
    prev_ok = {t.get("name") for t in runs[-1].get("results", []) if (t.get("final_status") or t.get("status")) in ("passed", "flaky")}
    return [t.get("name") for t in report.get("results", [])
            if (t.get("final_status") or t.get("status")) in ("failed", "timedout") and t.get("name") in prev_ok]

def t_inspect_trace(report, args):
    args = args or {}
    t = _find_test(report, args.get("testId"), args.get("testName"))
    if not t:
        return {"error": "No test matched."}
    rel = _trace_rel(t)
    if not rel:
        return {"error": "No trace found for this test (enable --tracing on)."}
    p = _sandbox(rel)
    if not p:
        return {"error": f"Trace {rel} not found."}
    events = _read_trace_zip(p)
    if events is None:
        return {"error": "Could not parse trace.zip."}
    acts = _summarize_trace(events)
    failing = [a for a in acts if "error" in a]
    return {"test": {"id": t.get("id"), "name": t.get("name"), "status": (t.get("final_status") or t.get("status"))},
            "tracePath": rel, "howToOpen": f"playwright show-trace {rel}",
            "actionCount": len(acts), "actions": acts[-40:],
            "failingActions": failing,
            "hint": "No failing action found in trace. Inspect the action timeline for slow steps." if not failing else "First failing action listed — start here."}

def t_diagnose(report, args):
    args = args or {}
    t = _find_test(report, args.get("testId"), args.get("testName"))
    if not t:
        return {"error": "No test matched."}
    n = _norm_result(t)
    out = {"test": {"id": n["id"], "name": n["name"], "file": n["file"], "status": n["status"]}}
    err = t.get("errorMessage")
    out["errorEvidence"] = {"errorMessage": err if isinstance(err, str) else (err or {}).get("message"),
                             "stackTrace": (err or {}).get("stack") if isinstance(err, dict) else None} if err else None
    rh = t.get("retryHistory") or []
    out["retryDrift"] = {"attempts": len(rh), "statuses": [a.get("status") for a in rh],
                         "flakeIndicator": bool(rh) and len({a.get("status") for a in rh}) > 1} if rh else None
    runs = _load_history_runs()
    rec = []
    for h in runs:
        for ht in h.get("results", []):
            if ht.get("name") == n["name"] and (ht.get("final_status") or ht.get("status")) in ("failed", "timedout"):
                rec.append(h.get("run", {}).get("timestamp"))
    out["crossRunRecurrence"] = {"failedInRuns": len(rec), "timestamps": rec[-5:]} if rec else None
    rel = _trace_rel(t)
    if rel:
        p = _sandbox(rel)
        if p:
            events = _read_trace_zip(p)
            if events:
                acts = _summarize_trace(events)
                fa = [a for a in acts if "error" in a]
                out["traceEvidence"] = {"actionCount": len(acts), "failingActions": fa[:3]}
    out["hint"] = "Combine error evidence + trace failing action + recurrence for the root cause."
    return out

def t_compare_runs(report, args):
    runs = _load_history_runs()
    if not runs:
        return {"error": "No history runs to compare. Run the suite twice (history/trend-*.json)."}
    prev = runs[-1]
    def key(ts): return {(t.get("name")): (t.get("final_status") or t.get("status")) for t in ts.get("results", [])}
    prev_map, cur_map = key(prev), key(report)
    newly_broken = [n for n, s in cur_map.items() if s in ("failed", "timedout") and prev_map.get(n) in ("passed", "flaky")]
    fixed = [n for n, s in cur_map.items() if s in ("passed", "flaky") and prev_map.get(n) in ("failed", "timedout")]
    still_broken = [n for n, s in cur_map.items() if s in ("failed", "timedout") and prev_map.get(n) in ("failed", "timedout")]
    return {"comparedAgainst": prev.get("run", {}).get("timestamp"),
            "newlyBroken": newly_broken, "fixed": fixed, "stillBroken": still_broken}

def t_performance(report, args):
    results = report.get("results", [])
    tests = []
    for t in results:
        n = _norm_result(t)
        tests.append({"name": n["name"], "durationMs": n["durationMs"], "status": n["status"], "retries": n["retries"]})
    tests = [x for x in tests if x["durationMs"] is not None]
    tests.sort(key=lambda x: -(x["durationMs"] or 0))
    total_ms = sum(x["durationMs"] or 0 for x in tests)
    retry_wasted = sum((x["retries"] or 0) * (x["durationMs"] or 0) for x in tests)
    step_agg = {}
    for t in results:
        for s in t.get("steps") or []:
            title = s.get("title") or "untitled"
            d = _duration_ms(s.get("duration")) or 0
            a = step_agg.setdefault(title, {"totalMs": 0, "count": 0, "maxMs": 0})
            a["totalMs"] += d
            a["count"] += 1
            a["maxMs"] = max(a["maxMs"], d)
    steps = sorted(({"step": k, **v} for k, v in step_agg.items()), key=lambda x: -x["totalMs"])[:10]
    for s in steps:
        s["avgMs"] = round(s["totalMs"] / max(1, s["count"]))
    return {"totalTestTimeMs": total_ms, "avgTestMs": round(total_ms / max(1, len(tests))),
            "retryWastedMs": retry_wasted,
            "slowestTests": tests[:10], "slowestSteps": steps, "durationTrendWatch": []}





def t_quarantine_readiness(report, args):
    """Quarantine candidates: identities with a trailing N-run bad streak.

    Streak semantics (JS parity): a recovered flake (outcome/status flaky,
    even when the final status is passed) counts BAD — it burned an attempt.
    A skipped run breaks the streak. Identity = titlePath + [`project`] tag.
    """
    try:
        min_runs = int((args or {}).get("minRuns") or (args or {}).get("min_runs") or 2)
    except (TypeError, ValueError):
        min_runs = 2
    min_runs = max(1, min_runs)

    per_run = _load_history_runs()
    streak: dict = {}
    for r in per_run:
        run_ts = (r.get("run") or {}).get("timestamp")
        results = r.get("results") or []
        # 23: count each distinct identity at most once per archived run —
        # the reporter strips parametrize suffixes from titles while keeping
        # distinct ids, so two failing cases of one parametrized test share a
        # display name and previously double-charged the streak.
        seen_in_run: set = set()
        for t in results:
            st_raw = t.get("final_status") or t.get("status") or "unknown"
            outcome = t.get("outcome")
            is_flaky_attempt = outcome == "flaky" or st_raw == "flaky"
            status = "flaky" if is_flaky_attempt else st_raw
            # 22: a test ABSENT from a run breaks the streak — streaks must
            # reach the LATEST archive with no gaps. Track per-run presence;
            # identities missing from this run cannot keep a trailing streak.
            proj = (t.get("browser") or t.get("projectName") or "").strip()
            identity = t.get("name") or ""
            if proj:
                identity = f"{identity} [{proj}]"
            seen_in_run.add(identity)
            rec = streak.setdefault(identity, {"badStreak": 0, "lastGood": None, "sampleName": t.get("name") or ""})
            if status in ("failed", "flaky", "timedout"):
                rec["badStreak"] += 1
            elif status == "passed":
                rec["badStreak"] = 0
                rec["lastGood"] = run_ts
            elif status == "skipped":
                rec["badStreak"] = 0
        # presence-gap pass: every identity that EXISTS but skipped this run
        # has its trailing streak broken (absence = cannot confirm it kept failing)
        for ident, rec in streak.items():
            if ident not in seen_in_run:
                rec["badStreak"] = 0

    candidates = [
        {
            "identity": ident,
            "name": rec["sampleName"],
            "consecutiveBadRuns": rec["badStreak"],
            "lastPassed": rec["lastGood"],
        }
        for ident, rec in streak.items()
        if rec["badStreak"] >= min_runs
    ]
    candidates.sort(key=lambda c: -c["consecutiveBadRuns"])
    return {
        "windowRuns": len(per_run),
        "minRuns": min_runs,
        "candidates": candidates,
        "count": len(candidates),
        "hint": (
            f"These test(s) misbehaved in {min_runs}+ consecutive archived runs — candidates for quarantine while triaging."
            if candidates else "No identity crossed the quarantine threshold in this window."
        ),
    }

def t_predict(report, args):
    """Least-squares pass-rate projection across the window (JS parity).

    Verdict order: degrading > improving > flat. Flat data never projects a
    breach — a flat 85% series with a 90% floor is 'flat, below floor', not a
    breach prediction (JS wave-4 lesson: slope from noise mislabels verdicts).
    """
    runs_arg = (args or {}).get("runs")
    try:
        window = min(max(int(runs_arg), 3), 15) if runs_arg else 10
    except (TypeError, ValueError):
        window = 10
    floor_raw = (args or {}).get("passRateFloor")
    try:
        floor = float(floor_raw) if floor_raw is not None else None
    except (TypeError, ValueError):
        floor = None

    all_runs = _load_history_runs()
    window_runs = all_runs[-window:]
    series = []
    for h in window_runs:
        r = h.get("run", h)
        total = r.get("totalTests") or 0
        passed = r.get("passed") or 0
        series.append(round((passed / total * 1000) / 10, 1) if total else None)
    cur = t_summary(report)
    total = cur.get("totalTests") or 0
    series.append(round((cur.get("passed", 0) / total * 1000) / 10, 1) if total else None)
    pts = [(i, v) for i, v in enumerate(series) if v is not None]
    if len(pts) < 3:
        return {"verdict": "insufficient-history", "windowRuns": len(pts),
                "hint": "Need 3+ runs with totals before projecting."}

    n = len(pts)
    xs = list(range(n))
    ys = [v for _, v in pts]
    x_mean = (n - 1) / 2
    y_mean = sum(ys) / n
    denom = sum((x - x_mean) ** 2 for x in xs) or 1
    slope = sum((xs[i] - x_mean) * (ys[i] - y_mean) for i in range(n)) / denom
    intercept = y_mean - slope * x_mean

    if slope < -0.5:
        verdict = "degrading"
    elif slope > 0.5:
        verdict = "improving"
    else:
        verdict = "flat"

    breach_in = None
    projected = [round(intercept + slope * x, 1) for x in range(n, n + 5)]
    if verdict == "degrading" and floor is not None and slope < 0:
        for i, v in enumerate(projected):
            if v < floor:
                breach_in = i + 1
                break

    return {
        "verdict": verdict,
        "slopePerRun": round(slope, 2),
        "currentPassRate": ys[-1],
        "projectedNext5": projected,
        "passRateFloor": floor,
        "breachInRuns": breach_in,
        "hint": (
            f"Pass rate degrading at {slope:.2f}%/run — breaches the {floor}% floor in ~{breach_in} run(s)."
            if breach_in else
            (f"Flat series — no projection from noise even though current {ys[-1]}% sits {'below' if floor and ys[-1] < floor else 'above'} your floor."
             if verdict == "flat" and floor is not None else None)
        ),
    }



# ── Owner routing (CODEOWNERS, JS parity) ─────────────────────────────────────
# Repo-relative spec paths (reporter contract) make substring anchors safe.

_CODEOWNERS_CACHE = {"path": None, "mtime": None, "rules": []}


def parse_codeowners(text: str) -> list:
    rules = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        rules.append({"pattern": parts[0], "owners": parts[1:]})
    return rules  # file order; LAST match wins at lookup time


def owner_pattern_matches(pattern: str, file_path: str) -> bool:
    # GitHub semantics (threads 25): a leading "/" anchors to the repo ROOT;
    # no slash prefix = matches at any depth. dir/ endings scope to that
    # directory. Exact-path matches (root-anchored or any-depth) require a
    # PATH-BOUNDARY, so `/tests/login.py` no longer swallows
    # `tests/login.py.bak` (prefix without boundary).
    anchored = pattern.startswith("/")
    pat = pattern.lstrip("/")
    starred = "*" in pat
    ends_dir = pat.endswith("/")
    p = pat.rstrip("/")
    if starred:
        rx = ("^" if anchored else "(^|.*/)") + ".".join(re.escape(seg) for seg in p.split("*"))
        rx += "(/.*)?$" if ends_dir else "$"
        return re.match(rx, file_path) is not None
    if ends_dir:
        return file_path.startswith(p + "/") if anchored else (file_path.startswith(p + "/") or ("/" + p + "/") in file_path + "/")
    # exact path: equal, or an exact path SEGMENT boundary match
    if anchored:
        return file_path == p or file_path.startswith(p + "/")
    return file_path == p or file_path.startswith(p + "/") or file_path.endswith("/" + p) or ("/" + p + "/") in file_path


def owners_for_file(rules: list, file_path: str):
    owners = None
    for r in rules:
        if owner_pattern_matches(r["pattern"], file_path):
            owners = r["owners"]
    return owners  # last match wins; None = unowned


def resolve_owners(report_dir, test):
    """CODEOWNERS for a test row (mtime-cached per process).

    Threads 02/26: GitHub consults the FIRST existing file among
    `.github/CODEOWNERS`, root `CODEOWNERS`, `docs/CODEOWNERS` — later files
    never contribute rules. And spec_file is a basename: keep the repo-relative
    directory (suiteName/cwd hints) so `/tests/auth/` rules can match.
    """
    import os as _os
    base_candidates = [
        _os.path.join(report_dir, ".github", "CODEOWNERS"),
        _os.path.join(_os.path.dirname(report_dir.rstrip("/") or "."), ".github", "CODEOWNERS"),
        _os.path.join(report_dir, "CODEOWNERS"),
        _os.path.join(_os.path.dirname(report_dir.rstrip("/") or "."), "CODEOWNERS"),
        _os.path.join(report_dir, "docs", "CODEOWNERS"),
        ".github/CODEOWNERS",  # repo-root fallback when report dir != repo root
        "CODEOWNERS",
        "docs/CODEOWNERS",
    ]
    authoritative = None
    for c in base_candidates:
        try:
            st = _os.stat(c)
            if not (st.st_mode & 0o170000) == 0o100000:  # regular file
                continue
        except OSError:
            continue
        authoritative = c  # FIRST hit wins; do NOT fall through to later files
        break
    if not authoritative:
        return None
    key = test.get("spec_file") or test.get("name") or ""
    if not key:
        return None
    # 26: rebuild a repo-relative lookup path when only a basename survived.
    # The plugin embeds the suite path in `name` (" > Chrome Project > scenarios.spec.js")
    # and suiteName carries the project dir; prefer an explicit repo-path field
    # when the reporter provides one.
    rel = (test.get("file") or test.get("testFilePath") or "")
    lookup = rel or key
    try:
        st2 = _os.stat(authoritative)
        if _CODEOWNERS_CACHE["path"] != authoritative or _CODEOWNERS_CACHE["mtime"] != st2.st_mtime:
            with open(authoritative, "r", encoding="utf-8") as fh:
                _CODEOWNERS_CACHE.update(path=authoritative, mtime=st2.st_mtime, rules=parse_codeowners(fh.read()))
        return owners_for_file(_CODEOWNERS_CACHE["rules"], lookup)
    except OSError:
        return None

def t_brief(report, args):
    s = t_summary(report)
    # One-snapshot window data for the headline (stability) + comparison below.
    window = t_trends(report, None)
    stability = window.get("stabilityScore")
    window_runs = window.get("windowRuns") or window.get("historyRuns") or 0
    lines = [
        "# Pytest Pulse — Run Brief",
        f"**{s['timestamp']}**" if s.get("timestamp") else "# Pytest Pulse — Run Brief",
        "",
        f"**Result:** {s['passed']}/{s['totalTests']} passing ({s['passRatePercent']}%)",
        f"{s['passed']} passed · {s['failed']} failed · {s['skipped']} skipped · {s['flaky']} flaky",
        f"Duration: {s['duration']}",
    ]
    if stability is not None and window_runs:
        lines.append(f"Stability: {stability}/100 over the last {window_runs} runs")
    flaky_tests = window.get("flakyTests") or []
    if flaky_tests:
        worst = flaky_tests[0]
        lines.append(f"Flakiest: {worst['name']} — {worst['flakeRatePercent']}% flake rate ({worst['failedIn']} failed, {worst['flakyIn']} flaky of {worst['ofLastRuns']})")
    lines.append("")

    if s.get("failed"):
        groups = t_failure_groups(report, None)
        lines += ["## Failure summary", ""]
        lines.append(f"{groups['totalFailures']} failure(s) across {groups['uniqueCauses']} unique root cause(s):")
        for g in groups["groups"][:5]:
            lines.append(f"- `{g['signature']}` — {g['count']} test(s): {', '.join(g['testIds'][:4])}{' …' if g['count'] > 4 else ''}")
            hint = g.get("playbookHint")
            if hint:
                lines.append(f"  ↳ {hint}")
        lines.append("")
        # Owner routing: CODEOWNERS last-match-wins on the spec file. Failed
        # tests grouped per owner so PR comments @-mention directly.
        dir_ = (args or {}).get("_dir") or "."
        by_owner: dict = {}
        for t in report.get("results") or []:
            if (t.get("final_status") or t.get("status")) != "failed":
                continue
            owners = resolve_owners(dir_, t)
            key = " ".join(owners) if owners else "(unowned)"
            by_owner.setdefault(key, []).append(t.get("name") or t.get("id") or "?")
        if by_owner:
            lines += ["## Failure owners", ""]
            for owner, tests in by_owner.items():
                shown = ", ".join(tests[:3]) + (", …" if len(tests) > 3 else "")
                lines.append(f"- {owner}: {len(tests)} broken — {shown}")
            lines.append("")
        if window.get("newlyBrokenInLatestRun"):
            lines.append("## What changed vs last run")
            nb = window["newlyBrokenInLatestRun"]
            lines.append(f"**Newly broken ({len(nb)}):** {', '.join(nb[:6])}")
            lines.append("")

    lines += ["## Suggested next steps"]
    if s.get("failed"):
        lines.append("1. Triage the top failure group above (pulse_get_test on any listed id for full detail)")
        lines.append("2. Use pulse_diagnose on the largest group's first test for retry/history/trace evidence")
        lines.append("3. Re-run the failing test locally to reproduce")
    else:
        lines.append("1. All green — consider archiving this run and keeping an eye on pulse_get_performance's duration watch.")
        if flaky_tests:
            lines.append(f"2. Flaky watch: {flaky_tests[0]['name']} misbehaved {flaky_tests[0]['flakeRatePercent']}% of its recent runs — fix before it blocks someone.")
    text = "\n".join(lines)
    fmt = ((args or {}).get("format") or "markdown").lower()
    if fmt in ("md", "markdown"):
        return {"format": "markdown", "text": text, "hint": "Ready to paste into Slack/email."}
    if fmt == "slack":
        # mrkdwn: headings -> *bold*, code ticks stay
        slack = []
        for ln in text.splitlines():
            if ln.startswith("# "):
                ln = "*" + ln[2:].strip() + "*"
            elif ln.startswith("## "):
                ln = "*" + ln[3:].strip() + "*"
            slack.append(ln)
        return {"format": "slack", "text": "\n".join(slack), "hint": "mrkdwn for Slack blocks."}
    if fmt == "html":
        import html as _html

        def esc(v):
            return _html.escape(v, quote=False)

        parts = []
        for ln in text.splitlines():
            if not ln.strip():
                continue
            if ln.startswith("## "):
                parts.append(f"<h2>{esc(ln[3:])}</h2>")
            elif ln.startswith("# "):
                parts.append(f"<h1>{esc(ln[2:])}</h1>")
            elif ln.startswith("- "):
                parts.append(f"<li>{esc(ln[2:])}</li>")
            else:
                parts.append(f"<p>{esc(ln)}</p>")
        return {"format": "html", "text": "<!doctype html><html><body>" + "\n".join(parts) + "</body></html>"}
    raise ValueError(f"Unknown brief format {fmt!r} (markdown|slack|html)")


def brief_text_for_cli(output_dir=None) -> str:
    """Plain-markdown brief for CLI emitters (--step-summary, PR comment).

    Shares ONE formatter with the MCP tool. Accepts an outputDir override so
    gate/notify CLIs can point at any report directory. The report cache is
    keyed on absolute path + mtime, so switching OUTPUT_DIR needs a reset.
    """
    global OUTPUT_DIR
    old_dir = OUTPUT_DIR
    try:
        if output_dir:
            OUTPUT_DIR = Path(output_dir).resolve()
            _cache.update({"path": None, "mtime": None, "data": None})
        report = _load_report()
        if report is None:
            raise SystemExit(
                "pulse-notify: no pytest-pulse-report.json found in "
                f"{OUTPUT_DIR} — run generate-report first"
            )
        return t_brief(report, None)["text"]
    finally:
        OUTPUT_DIR = old_dir
        _cache.update({"path": None, "mtime": None, "data": None})

TOOL_FUNCS = {
    "pulse_get_summary": t_summary,
    "pulse_list_tests": t_list_tests,
    "pulse_get_test": t_get_test,
    "pulse_get_failure_groups": t_failure_groups,
    "pulse_get_attachment": t_attachment,
    "pulse_get_trace": t_trace,
    "pulse_get_trends": t_trends,
    "pulse_inspect_trace": t_inspect_trace,
    "pulse_diagnose": t_diagnose,
    "pulse_compare_runs": t_compare_runs,
    "pulse_get_performance": t_performance,
    "pulse_get_brief": t_brief,
    "pulse_predict": t_predict,
    "pulse_quarantine_readiness": t_quarantine_readiness,
}



def _resource_runs():
    """history runs + current report as newest, DEDUPED (thread 03/28):
    generate-trend copies the current report into history unchanged (same run
    id), so a resource window must not count that run twice. Returns
    (runs, state); state flags live-report status for payload routing."""
    all_runs = list(_load_history_runs())
    report = _load_report()
    newest_id = (all_runs[-1].get("run") or {}).get("id") if all_runs else None
    if report is not None:
        cur_id = (report.get("run") or {}).get("id")
        if cur_id and cur_id == newest_id:
            return all_runs, {"current_is_archived": True}
        all_runs.append(report)
        return all_runs, {}
    return all_runs, {"no_current": True}


def _resource_payload(uri: str):
    # Zero-total guards apply here too: t_summary is only reached when the
    # chosen run actually has counts (thread 01).
    runs, state = _resource_runs()
    if not runs:
        return None
    # current-report-only URIs answer from the LATEST ARCHIVE when the live
    # report file is absent (no_current), so clients still get a summary;
    # `report/current` alone refuses to masquerade an archive as current.
    newest = runs[-1]
    live_current = not (state.get("no_current") or state.get("current_is_archived"))
    r = newest.get("run") or {}
    if uri == "pulse://summary/latest":
        if not r.get("totalTests"):
            return None  # empty run — no fabricated summary
        return {
            "totalTests": r.get("totalTests", 0), "passed": r.get("passed", 0),
            "failed": r.get("failed", 0), "skipped": r.get("skipped", 0),
            "flaky": r.get("flaky", 0), "duration": r.get("duration", 0),
            "timestamp": r.get("timestamp"),
        }
    if uri == "pulse://runs/latest":
        return newest
    if uri == "pulse://trends/recent":
        # Window over archives only when current is archived (already in runs);
        # t_trends re-appends the current report — feed it the DEDUPED view.
        window = runs[-10:] if state.get("current_is_archived") else runs
        return t_trends(window[-1] if window else newest, {"runs": 10}) if window else None
    if uri == "pulse://report/current":
        if not live_current:
            return None
        return newest
    if uri.startswith("pulse://trace/"):
        test_id = uri[len("pulse://trace/"):]
        for t in newest.get("results") or []:
            if t.get("id") == test_id:
                return {"testId": test_id, "tracePath": t.get("tracePath")}
        return None
    return None

# ---------------------------------------------------------------- JSON-RPC stdio

def _send(obj):
    # HTTP mode: route into the per-request capture; stdio: write the line.
    tls = getattr(_CAPTURE_TLS, "fn", None)
    if tls is not None:
        tls(obj)
        return
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


import threading as _threading
_CAPTURE_TLS = _threading.local()


def _build_capturing_send(buf):
    def _capture(obj):
        buf.append(obj)
    return _capture

def _result(id_, payload):
    text = json.dumps(payload, ensure_ascii=False)
    _send({"jsonrpc": "2.0", "id": id_, "result": {"content": [{"type": "text", "text": text}]}})

def handle(msg):
    method = msg.get("method", "")
    mid = msg.get("id")
    if method == "initialize":
        _send({"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {}, "prompts": {}, "resources": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        }})
    elif method == "notifications/initialized":
        pass
    elif method == "resources/list":
        runs, _state = _resource_runs()
        resources = [
            {"uri": "pulse://summary/latest", "name": "Latest run summary", "mimeType": "application/json"},
            {"uri": "pulse://runs/latest", "name": "Latest run archive", "mimeType": "application/json"},
            {"uri": "pulse://trends/recent", "name": "Recent trends (last 10 runs)", "mimeType": "application/json"},
            {"uri": "pulse://report/current", "name": "Full current report", "mimeType": "application/json"},
        ]
        if runs:
            for t in (runs[-1].get("results") or [])[:50]:
                if t.get("tracePath"):
                    # Read returns JSON metadata (testId + tracePath), not the
                    # binary itself — advertise honestly (thread 29).
                    resources.append({"uri": f"pulse://trace/{t['id']}", "name": f"Trace: {t.get('name') or t['id']}", "mimeType": "application/json"})
        _send({"jsonrpc": "2.0", "id": mid, "result": {"resources": resources}})
    elif method == "resources/read":
        uri = (msg.get("params") or {}).get("uri", "")
        if _load_report() is None and not _load_history_runs():
            _send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32002, "message": "No Pulse report found at the configured location."}})
            return
        payload = _resource_payload(uri)
        if payload is None:
            _send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32002, "message": f"Unknown or empty resource: {uri}"}})
            return
        _send({"jsonrpc": "2.0", "id": mid, "result": {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(payload, ensure_ascii=False)}]}})
    elif method == "tools/list":
        _send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
    elif method == "prompts/list":
        _send({"jsonrpc": "2.0", "id": mid, "result": {"prompts": PROMPTS}})
    elif method == "prompts/get":
        name = (msg.get("params") or {}).get("name")
        p = next((p for p in PROMPTS if p["name"] == name), None)
        if p:
            _send({"jsonrpc": "2.0", "id": mid, "result": {"description": p["description"], "messages": [{"role": "user", "content": {"type": "text", "text": p["template"]}}]}})
        else:
            _send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"Unknown prompt: {name}"}})
    elif method == "tools/call":
        params = msg.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        fn = TOOL_FUNCS.get(name)
        if not fn:
            _send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Unknown tool: {name}"}})
            return
        report = _load_report()
        if report is None:
            _result(mid, _no_report())
            return
        try:
            _result(mid, fn(report, args))
        except Exception as e:  # tool errors are data, not crashes
            _result(mid, {"error": f"tool {name} failed: {e}"})
    elif mid is not None:
        _send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Unknown method: {method}"}})



# ---------------------------------------------------------------- streamable-http transport

import queue
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SESSION_TTL_S = 1800


SSE_CLIENTS: list = []   # raw HTTP handlers in SSE mode (push targets)
_SSE_LOCK = threading.Lock()


class _Session:
    def __init__(self):
        self.messages = []          # responses for GET-SSE replay
        self.new_event = threading.Event()   # signals queue.append
        self.last_seen = time.time()


_SESSIONS: dict = {}
_SESSIONS_LOCK = threading.Lock()
_ALLOWED_ORIGINS: set = {
    o.strip() for o in (os.environ.get("PULSE_MCP_ALLOWED_ORIGINS") or "").split(",") if o.strip()
}


def _sessions_sweep() -> None:
    now = time.time()
    with _SESSIONS_LOCK:
        stale = [sid for sid, sess in _SESSIONS.items() if now - sess.last_seen > SESSION_TTL_S]
        for sid in stale:
            del _SESSIONS[sid]


_LOOPBACK_BIND: bool = True  # run_http flips False when bound to 0.0.0.0/a LAN IP


def _origin_allowed(origin: str | None) -> bool:
    # Native clients (no Origin header) are always trusted. Browser origins:
    # loopback origins are trusted ONLY while the server binds loopback
    # (30/CWE-346 — DNS-rebinding to a non-loopback bind must not inherit the
    # localhost trust). A non-loopback bind requires an explicit allowlist hit.
    if not origin:
        return True
    mt = re.match(r"^https?://([^/:]+)(:\d+)?$", origin)
    if not mt:
        return False
    host = mt.group(1).lower()  # hostname WITHOUT the port for allowlist checks
    if _LOOPBACK_BIND and host in ("localhost", "[::1]") or host.startswith("127.0.0.1"):
        return True
    # allowlist matches either full origin or bare host
    return origin in _ALLOWED_ORIGINS or host in _ALLOWED_ORIGINS


class _McpHttpHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "pulse-mcp"

    def _cors(self, origin: str | None) -> None:
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization, Last-Event-ID")

    # ---- POST: JSON-RPC single/batch ----
    def _framed(self, status: int, body: bytes, origin: str | None, ctype: str = "application/json") -> None:
        # 31: HTTP/1.1 keep-alive needs an exact frame — a response with
        # neither Content-Length nor Connection: close hangs readers.
        self.send_response(status)
        self._cors(origin)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        origin = self.headers.get("Origin")
        if not _origin_allowed(origin):
            self._framed(403, b'{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Origin not allowed"}}', origin)
            return
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            self._framed(400, b'{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}', origin)
            return
        batch = payload if isinstance(payload, list) else [payload]

        _sessions_sweep()  # 32: expire stale entries before validating ids
        session_id = self.headers.get("Mcp-Session-Id")
        with _SESSIONS_LOCK:
            if session_id and session_id not in _SESSIONS:
                self._framed(404, b'{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Unknown session"}}', origin)
                return
            if not session_id and any(isinstance(m, dict) and m.get("method") == "initialize" for m in batch):
                session_id = uuid.uuid4().hex
                _SESSIONS[session_id] = _Session()

        # notifications (no id) → 202 empty per message; requests → route
        only_notifications = all(not isinstance(m, dict) or "id" not in m for m in batch)
        responses = []
        for msg in batch:
            if not isinstance(msg, dict) or "id" not in msg:
                try:
                    handle(msg)  # side-effectful notifications still processed
                except Exception:
                    pass
                continue
            # thread-local reply capture: each request carries its own buffer
            # (no global _send swap — two POSTs running concurrently on
            # ThreadingHTTPServer must not append to each other's buffer).
            buf = []
            _capture = _build_capturing_send(buf)
            try:
                _CAPTURE_TLS.buf = buf
                _CAPTURE_TLS.fn = _capture
                handle(msg)
            finally:
                _CAPTURE_TLS.buf = None
                _CAPTURE_TLS.fn = None
            responses.extend(buf)

        sess = _SESSIONS.get(session_id)
        # streamable-HTTP: responses go back on the POST body; also enqueue for SSE replays
        out = json.dumps(responses if payload_is_batch(payload) else (responses[0] if responses else None),
                         ensure_ascii=False)
        if sess is not None:
            for resp in responses:
                sess.messages.append(resp)
            sess.new_event.set()
            sess.last_seen = time.time()
        if only_notifications:
            # streamable-HTTP: ack notifications with 202 and an empty body
            self.send_response(202)
            self._cors(origin)
            if session_id:
                self.send_header("Mcp-Session-Id", session_id)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self._cors(origin)
        self.send_header("Content-Type", "application/json")
        if session_id:
            self.send_header("Mcp-Session-Id", session_id)
        self.send_header("Content-Length", str(len(out.encode("utf-8"))))
        self.end_headers()
        self.wfile.write(out.encode("utf-8"))

    # ---- GET: SSE keep-alive stream ----
    def do_GET(self):
        origin = self.headers.get("Origin")
        if not _origin_allowed(origin):
            self.send_response(403)
            self._cors(origin)
            self.end_headers()
            return
        _sessions_sweep()  # 32: expire BEFORE validating the session id
        session_id = self.headers.get("Mcp-Session-Id")
        if not session_id or session_id not in _SESSIONS:
            self._framed(404, b'{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Unknown session"}}', origin)
            return
        sess = _SESSIONS[session_id]
        self.send_response(200)
        self._cors(origin)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        # Fresh streams start at the END of the message buffer: POST already
        # delivered its responses synchronously, so replaying them here would
        # duplicate. Only notifications pushed after connect are streamed.
        idx = len(sess.messages)
        with _SSE_LOCK:
            SSE_CLIENTS.append(("push", self.wfile))
        try:
            self.wfile.write(b": keep-alive\n\n")
            self.wfile.flush()
            # bounded server-side loop: 50 x 3s = ~150s max idle per GET
            for _ in range(50):
                sess.last_seen = time.time()
                _sessions_sweep()
                with _SESSIONS_LOCK:
                    fresh = sess.messages[idx:]
                    idx += len(fresh)
                if fresh:
                    for m in fresh:
                        self.wfile.write(f"event: message\ndata: {json.dumps(m, ensure_ascii=False)}\n\n".encode("utf-8"))
                    self.wfile.flush()
                    continue
                if sess.new_event.wait(timeout=3.0):
                    sess.new_event.clear()
                # stay registered while heartbeating — the watcher pushes to
                # SSE_CLIENTS only (33); never unregister a live stream here.
                self.wfile.write(b": keep-alive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with _SSE_LOCK:
                try:
                    SSE_CLIENTS.remove(("push", self.wfile))
                except ValueError:
                    pass

    # ---- DELETE: close session (and any open SSE stream riding it) ----
    def do_DELETE(self):
        _sessions_sweep()  # 32: expire stale entries before validation
        session_id = self.headers.get("Mcp-Session-Id")
        with _SESSIONS_LOCK:
            existed = _SESSIONS.pop(session_id, None) is not None if session_id else False
        if existed:
            with _SSE_LOCK:
                for entry in list(SSE_CLIENTS):
                    w = entry[1]
                    try:
                        w.write(b"event: close\ndata: {}\n\n")
                        w.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                    try:
                        SSE_CLIENTS.remove(entry)
                    except ValueError:
                        pass
        self.send_response(200 if existed else 404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


def payload_is_batch(payload):
    return isinstance(payload, list)


def _history_watch_dir() -> Path:
    # 35: watch the SAME dir resource reads use — PULSE_HISTORY_DIR redirect
    # must redirect the watcher too, or external archive changes go unnotified.
    override = os.environ.get("PULSE_HISTORY_DIR")
    return Path(override).expanduser().resolve() if override else (OUTPUT_DIR / "history").resolve()


def _sweep_history_for_push() -> None:
    """Archive dir watcher (JS parity): mtime:size identity detects additions
    AND replacements (pruning keeps 15 — count-based watching goes blind).
    On change — including the last archive being DELETED (36: an empty
    snapshot still differs from a populated one) — push
    notifications/resources/updated to every SSE client."""
    hist = _history_watch_dir()
    try:
        files = sorted(p for p in hist.iterdir()
                       if p.name.startswith("trend-") and p.name.endswith(".json"))
        snapshot = {}
        for f in files:
            try:
                st = f.stat()
                snapshot[f.name] = f"{st.st_mtime_ns}:{st.st_size}"
            except OSError:
                pass  # raced a delete
        global _HISTORY_SNAPSHOT
        if _HISTORY_SNAPSHOT is not None and snapshot != _HISTORY_SNAPSHOT:
            # 36: any transition counts — grow, replace, shrink-to-empty.
            note = {"jsonrpc": "2.0", "method": "notifications/resources/updated",
                    "params": {"uri": "pulse://runs/latest"}}
            payload = f"event: message\ndata: {json.dumps(note, ensure_ascii=False)}\n\n".encode("utf-8")
            with _SSE_LOCK:
                dead = []
                for entry in SSE_CLIENTS:
                    w = entry[1]
                    try:
                        w.write(payload)
                        w.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        dead.append(entry)
                for d in dead:
                    try:
                        SSE_CLIENTS.remove(d)
                    except ValueError:
                        pass
        _HISTORY_SNAPSHOT = snapshot
    except OSError:
        pass  # history dir absent yet


_HISTORY_SNAPSHOT = None


def run_http(port: int) -> None:
    global _HISTORY_SNAPSHOT
    import threading as _t
    # snyk:ignore=py_http_insecure: loopback-only bind (127.0.0.1) — local MCP
    # transport by design; remote exposure prevented by the bind, not TLS.
    srv = ThreadingHTTPServer(("127.0.0.1", port), _McpHttpHandler)
    # 30: loopback bind → localhost browser origins stay trusted; a future
    # non-loopback bind must set the allowlist env for any browser origin.
    globals()["_LOOPBACK_BIND"] = True
    print(f"pulse-mcp: HTTP transport on http://127.0.0.1:{port} (SSE: GET, close: DELETE)", file=sys.stderr, flush=True)
    watcher_stop = _t.Event()

    def _watch():
        while not watcher_stop.wait(timeout=2.0):
            _sweep_history_for_push()

    _t.Thread(target=_watch, daemon=True).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        watcher_stop.set()


def main():
    argv = sys.argv[1:]
    wants_http = "--http" in argv or os.environ.get("PULSE_MCP_HTTP_PORT")
    if wants_http:
        port = None
        if "--port" in argv:
            i = argv.index("--port")
            if i + 1 < len(argv):
                port = int(argv[i + 1])
        port = port or int(os.environ.get("PULSE_MCP_HTTP_PORT") or 7860)
        run_http(port)
        return
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            handle(json.loads(line))
        except json.JSONDecodeError:
            continue
    return 0

if __name__ == "__main__":
    sys.exit(main())
