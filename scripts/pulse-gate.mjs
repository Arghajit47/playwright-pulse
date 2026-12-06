#!/usr/bin/env node
/**
 * playwright-pulse CI gate — exit 1 when the run breaches quality policy.
 *
 * Checks (all data already computed/live in the report + trend archives):
 *  1. newlyBroken vs baseline  — a test that passed in the baseline must not fail now
 *  2. flake budget             — count of flaky tests in this run vs --max-flaky (default 0)
 *  3. duration drift           — test slower than --drift-pct (default 50) vs its median
 *                                across the last N (--drift-runs, default 5) archives
 *
 * Usage:
 *   npx pulse-gate                        # all defaults, reads standard report layout
 *   npx pulse-gate --max-flaky 2 --drift-pct 40 --baseline-ts <iso>
 *   npx pulse-gate --history-dir ./ci-history   # archives fetched from a CI artifact / mounted volume
 *
 * Exit codes: 0 = pass, 1 = policy breach (reasons printed), 2 = environment error.
 */
import * as fs from "fs/promises";
import path from "path";
import { getReporterConfig } from "./config-reader.mjs";

let chalk = null;
try {
  chalk = (await import("chalk")).default;
} catch {
  // Chain-safe no-op fallback (no node_modules / chalk missing): every property
  // access returns a fresh self-proxy, so chalk.green.bold(...) and deeper chains
  // all degrade to plain String() calls.
  // Chain-safe no-op fallback: a single self-referencing proxy — every property
  // access returns the proxy itself, so chalk.green.bold(...) (and deeper) degrade
  // to plain String() calls instead of TypeError at depth.
  chalk = new Proxy(function chalkNoop() {}, {
    get: (t, prop) => (prop === Symbol.toPrimitive ? () => "" : chalkRef()),
    apply: (_t, _this, args) => String(args[0] ?? ""),
  });
  function chalkRef() {
    return chalk;
  }
}

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function argIndex(flag) {
  return args.indexOf(flag);
}
// Numeric-operand validation: an ABSENT flag keeps its default; a PRESENT flag
// with a missing/invalid operand is a misconfiguration (exit 2), never a
// silent fallback — NaN would otherwise disable the check it feeds.
function numInt(flag, fallback) {
  const i = argIndex(flag);
  if (i < 0) return fallback;
  const raw = args[i + 1];
  if (raw == null) return NaN; // flag present, operand missing
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && String(n) === raw.trim() ? n : NaN;
}
function numFloat(flag, fallback) {
  const i = argIndex(flag);
  if (i < 0) return fallback;
  const raw = args[i + 1];
  if (raw == null) return NaN;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : NaN;
}
const MAX_FLAKY = numInt("--max-flaky", 0);
const DRIFT_PCT = numFloat("--drift-pct", 50);
// Keep the raw request for reporting; clamp only what the checks actually use.
const DRIFT_RUNS_RAW = numInt("--drift-runs", 5);
const DRIFT_RUNS = Number.isFinite(DRIFT_RUNS_RAW) ? Math.min(Math.max(DRIFT_RUNS_RAW, 2), 15) : NaN;
const BASELINE_TS = argValue("--baseline-ts");
const SKIP_DRIFT = args.includes("--skip-drift");

// Fail fast on malformed configuration — before any report is read.
{
  const bad = [];
  if (Number.isNaN(MAX_FLAKY)) bad.push("--max-flaky expects an integer");
  if (Number.isNaN(DRIFT_PCT)) bad.push("--drift-pct expects a number");
  if (Number.isNaN(DRIFT_RUNS_RAW)) bad.push("--drift-runs expects an integer (2–15)");
  if (bad.length > 0) {
    console.error(chalk.red(`pulse-gate: ${bad.join("; ")}`));
    process.exit(2);
  }
}
// CI escape hatch: archives fetched from an artifact store or mounted volume can
// sit anywhere — PULSE_HISTORY_DIR / --history-dir points baseline + drift reads
// at them instead of <outputDir>/history. Files stay named trend-<ms>.json.
const HISTORY_DIR_ENV = process.env.PULSE_HISTORY_DIR;
const HISTORY_DIR_ARG = argValue("--history-dir");

const HISTORY_FILE_PREFIX = "trend-";
const effectiveStatus = (t) => t.final_status || t.status;
/** Stable identity across runs: name + browser (matches the MCP server). */
/**
 * Stable identity: name + browser NAME (strip " v<version> on <OS>" tails).
 * A Chrome 120 -> Chrome 121 bump (or an OS label change) is the same test to
 * the policy checks — versions are display metadata, not identity.
 */
function browserNameOf(browser) {
  if (!browser) return "";
  return browser
    .replace(/\s+v\d+.*$/, "")         // "Chrome v121 on Ubuntu..." -> "Chrome"
    .replace(/\s+on\s+.*$/, "")        // "Chrome on Ubuntu 22.04"    -> "Chrome"
    .trim();
}
const testKey = (t) => (t.browser ? `${t.name} [${browserNameOf(t.browser)}]` : t.name);

async function resolveReportDir() {
  const argIdx = args.indexOf("--outputDir");
  const explicit = argIdx >= 0 ? args[argIdx + 1] : process.env.PULSE_REPORT_DIR;
  if (explicit) return path.resolve(explicit);
  // Resolve the reporter's configured output dir/file (playwright.config outputDir /
  // outputFile), then fall back to a candidate walk that includes the reporter's
  // default pulse-report/. Explicit --outputDir / PULSE_REPORT_DIR remain overrides.
  try {
    const cfg = await getReporterConfig(null);
    if (cfg.outputDir && cfg.outputFile) {
      try {
        const stat = await fs.stat(path.join(cfg.outputDir, cfg.outputFile));
        if (stat.isFile()) return cfg.outputDir;
      } catch { /* fall through to candidate walk */ }
    }
  } catch { /* config resolve is best-effort */ }
  const candidates = [process.cwd(), path.join(process.cwd(), "test-results"), path.join(process.cwd(), "playwright-report"), path.join(process.cwd(), "pulse-report")];
  for (const c of candidates) {
    try {
      const stat = await fs.stat(path.join(c, "playwright-pulse-report.json"));
      if (stat.isFile()) return c;
    } catch { /* try next */ }
  }
  return process.cwd();
}

async function main() {
  const dir = await resolveReportDir();
  const reportPath = path.join(dir, "playwright-pulse-report.json");
  let report;
  try {
    report = JSON.parse(await fs.readFile(reportPath, "utf-8"));
  } catch (e) {
    console.error(chalk.red(`pulse-gate: cannot read ${reportPath} — ${e.message}`));
    console.error(chalk.dim("Run pulse-gate AFTER the report generation step."));
    process.exit(2);
  }
  const results = report.results || [];
  if (results.length === 0) {
    console.error(chalk.red("pulse-gate: report contains no test results."));
    process.exit(2);
  }

  // Stale-report guard: the gate must judge THIS run, not a leftover report
  // from an earlier invocation. If the report predates the newest archive the
  // answer it would give is about the wrong run — refuse rather than misjudge.
  const reportMtime = (await fs.stat(reportPath)).mtimeMs;
  const REQUIRE_BASELINE = args.includes("--require-baseline");
  let maxAgeNote = null;
  // History location: --history-dir / PULSE_HISTORY_DIR lets CI point the gate at
  // archives fetched from an artifact store or mounted volume — they need not live
  // inside the report dir. Files are read directly (no copy), named trend-<ms>.json.
  const historyDir = HISTORY_DIR_ENV ? path.resolve(HISTORY_DIR_ENV)
    : HISTORY_DIR_ARG ? path.resolve(HISTORY_DIR_ARG)
    : path.join(dir, "history");
  try {
    const archiveTs = (await fs.readdir(historyDir))
      .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
      .map((f) => parseInt(f.slice(HISTORY_FILE_PREFIX.length, -5), 10))
      .filter((n) => !isNaN(n));
    if (archiveTs.length > 0) {
      const latest = Math.max(...archiveTs);
      if (reportMtime < latest) {
        console.error(chalk.red("pulse-gate: STALE REPORT — playwright-pulse-report.json predates the newest trend archive."));
        console.error(chalk.dim("Regenerate the report (npx generate-report) before gating, or the gate judges the wrong run."));
        process.exit(2);
      }
    }
  } catch { /* no history dir yet — nothing to compare against */ }

  const breaches = [];
  const notes = [];

  // ---- history ----
  let history = [];
  try {
    history = (await fs.readdir(historyDir))
      .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
      .map((f) => parseInt(f.slice(HISTORY_FILE_PREFIX.length, -5), 10))
      .filter((n) => !isNaN(n))
      .sort((a, b) => a - b);
  } catch { /* no history yet */ }

  let baseline = null;
  const currentTs = report.run?.timestamp ? new Date(report.run.timestamp).getTime() : null;
  if (BASELINE_TS) {
    const want = new Date(BASELINE_TS).getTime();
    const file = history.find((ts) => ts === want);
    if (file) {
      baseline = JSON.parse(await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${file}.json`), "utf-8"));
    } else {
      console.error(chalk.red(`pulse-gate: --baseline-ts ${BASELINE_TS} has no matching archive.`));
      process.exit(2);
    }
  } else if (history.length > 0) {
    const pool = currentTs ? history.filter((ts) => ts !== currentTs) : history;
    // An empty pool means history contains only this run's own archive —
    // comparing the run with itself is meaningless. Leave baseline null so the
    // no-baseline path (note / --require-baseline exit 2) handles it.
    if (pool.length > 0) {
      baseline = JSON.parse(await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${pool[pool.length - 1]}.json`), "utf-8"));
    }
  }

  // ---- 1. newly broken vs baseline ----
  if (baseline) {
    const baselineStatus = new Map((baseline.results || []).map((t) => [testKey(t), effectiveStatus(t)]));
    const newlyBroken = [];
    for (const t of results) {
      const before = baselineStatus.get(testKey(t));
      const now = effectiveStatus(t);
      if (before && before !== "skipped" && (now === "failed") && before !== "failed") {
        newlyBroken.push(testKey(t));
      }
    }
    if (newlyBroken.length > 0) {
      breaches.push(`${newlyBroken.length} newly broken vs baseline: ${newlyBroken.slice(0, 8).join(", ")}${newlyBroken.length > 8 ? " …" : ""}`);
    }
  } else {
    // No baseline available. By default this degrades gracefully (note only);
    // --require-baseline turns the missing foundation into a hard stop, for
    // pipelines where an ungated newlyBroken check is worse than no gate.
    const msg = "no baseline archive found — newlyBroken check skipped (run generate-trend to enable)";
    if (REQUIRE_BASELINE) {
      console.error(chalk.red("pulse-gate: --require-baseline set but no baseline archive exists in history/."));
      process.exit(2);
    }
    notes.push(msg);
  }

  // ---- 2. flake budget ----
  const flakyCount = results.filter((t) => effectiveStatus(t) === "flaky").length;
  if (flakyCount > MAX_FLAKY) {
    breaches.push(`${flakyCount} flaky test(s) exceed the budget (${MAX_FLAKY}): ${results.filter((t) => effectiveStatus(t) === "flaky").map(testKey).slice(0, 8).join(", ")}`);
  }
  // Cold-start warning: a brand-new gate on a suite with existing flake will
  // block immediately and push teams to disable it. Warn while passing so the
  // tightening path (raise budget → fix flake → lower budget) stays visible.
  if (breaches.length === 0 && flakyCount > 0 && flakyCount <= MAX_FLAKY && MAX_FLAKY < flakyCount + 5) {
    notes.push(`${flakyCount}/${MAX_FLAKY} flaky budget used — consider fixing the flaky tests, then lowering (--max-flaky) stepwise`);
  }

  // ---- 3. duration drift vs median of last N archives ----
  if (DRIFT_RUNS_RAW !== DRIFT_RUNS) {
    notes.push(`--drift-runs ${DRIFT_RUNS_RAW} clamped to ${DRIFT_RUNS} (allowed 2–15)`);
  }
  if (!SKIP_DRIFT && history.length > 0) {
    const recent = history.filter((ts) => ts !== currentTs).slice(-DRIFT_RUNS);
    const medians = new Map(); // key -> median ms
    const durations = new Map(); // key -> ms[]
    for (const ts of recent) {
      try {
        const h = JSON.parse(await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${ts}.json`), "utf-8"));
        for (const t of h.results || []) {
          if (typeof t.duration === "number" && t.duration > 0) {
            const k = testKey(t);
            if (!durations.has(k)) durations.set(k, []);
            durations.get(k).push(t.duration);
          }
        }
      } catch { /* skip unreadable archive */ }
    }
    for (const [k, arr] of durations) {
      arr.sort((a, b) => a - b);
      const mid = arr.length >> 1;
      medians.set(k, arr.length % 2 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) / 2));
    }
    const drifted = [];
    for (const t of results) {
      const med = medians.get(testKey(t));
      if (med && t.duration > med * (1 + DRIFT_PCT / 100)) {
        drifted.push(`${testKey(t)} ${t.duration}ms vs median ${med}ms`);
      }
    }
    if (drifted.length > 0) {
      breaches.push(`${drifted.length} test(s) slower than baseline median by >${DRIFT_PCT}%: ${drifted.slice(0, 5).join("; ")}`);
    }
  } else if (SKIP_DRIFT) {
    notes.push("drift check disabled (--skip-drift)");
  } else {
    notes.push("no archives — drift check skipped");
  }

  // ---- verdict ----
  for (const n of notes) console.log(chalk.dim(`  note: ${n}`));
  if (breaches.length > 0) {
    console.error(chalk.red.bold(`\npulse-gate: BLOCKED — ${breaches.length} policy breach(es)`));
    for (const b of breaches) console.error(chalk.red(`  ✗ ${b}`));
    process.exit(1);
  }
  console.log(chalk.green.bold("pulse-gate: PASS") + chalk.dim(` — ${results.length} tests, ${flakyCount} flaky, gate policy satisfied`));
  process.exit(0);
}

main().catch((e) => {
  console.error(chalk.red(`pulse-gate: unexpected error — ${e.message}`));
  process.exit(2);
});
