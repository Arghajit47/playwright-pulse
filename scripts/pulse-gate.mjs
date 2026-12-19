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
import * as fsSync from "fs";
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

// ---- policy-as-file: defaults < pulse.config.json < flags ----
// File keeps the team’s policy in-repo; flags remain the per-run override. The
// gate tells you which layer each value came from (note line), so debugging a
// blocked run never involves guessing precedence.
function readPolicyFile() {
  const flagIdx = args.indexOf("--config");
  const explicit = flagIdx >= 0 ? args[flagIdx + 1] : null;
  if (flagIdx >= 0 && (explicit == null || explicit.startsWith("--"))) {
    console.error(chalk.red('pulse-gate: --config requires a file operand (e.g. --config pulse.config.json)'));
    process.exit(2);
  }
  const candidates = [
    explicit,
    path.resolve(process.cwd(), "pulse.config.json"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const raw = JSON.parse(fsSync.readFileSync(c, "utf-8"));
      if (typeof raw !== "object" || raw == null || Array.isArray(raw)) throw new Error("not an object");
      return { file: c, policy: raw };
    } catch (e) {
      // An EXPLICIT --config that fails to load is a hard error: the operator
      // asked for this file by name. Auto-discovered files fail soft.
      if (explicit && c === explicit) {
        console.error(`pulse-gate: --config ${explicit} cannot be loaded — ${e.message}`);
        process.exit(2);
      }
    }
  }
  return { file: null, policy: {} };
}
const { file: POLICY_FILE, policy: POLICY } = readPolicyFile();
function argValue(flag) {
  const i = args.indexOf(flag);
  if (i >= 0) return args[i + 1];
  const key = flag.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  return POLICY[key] !== undefined ? String(POLICY[key]) : undefined;
}
function hasFlag(flag) {
  if (args.includes(flag)) return true;
  const key = flag.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  return POLICY[key] === true;
}
function argIndex(flag) {
  return args.indexOf(flag);
}
// Numeric-operand validation: an ABSENT flag keeps its default; a PRESENT flag
// with a missing/invalid operand is a misconfiguration (exit 2), never a
// silent fallback — NaN would otherwise disable the check it feeds.
// Policy-layer defaults: the num* resolvers take (flag, fallback) where
// `fallback` comes pre-resolved by callers as `policyValue(flag) ?? hardcoded`.
function policyValue(flag) {
  const key = flag.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  return POLICY[key];
}
function numInt(flag, fallback) {
  const i = argIndex(flag);
  // An absent flag falls back to the policy file value — which JSON may carry
  // as a numeric STRING. Normalize it here so line 143's Math.max/clamp can't
  // silently degrade to NaN and select ALL archives (CodeRabbit 1453).
  if (i < 0) {
    if (fallback == null) return NaN;
    const n = parseInt(String(fallback), 10);
    return Number.isFinite(n) && String(n) === String(fallback).trim() ? n : NaN;
  }
  const raw = args[i + 1];
  if (raw == null) return NaN; // flag present, operand missing
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && String(n) === raw.trim() ? n : NaN;
}
function numFloat(flag, fallback) {
  const i = argIndex(flag);
  // Same policy-string normalization; parseFloat is kept for CLI operands but
  // the WHOLE operand must be numeric — "0oops" must exit 2, not parse as 0
  // and silently disable the runtime budget (CodeRabbit 1453).
  if (i < 0) {
    if (fallback == null) return NaN;
    const s = String(fallback).trim();
    if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return NaN;
    return parseFloat(s);
  }
  const raw = args[i + 1];
  if (raw == null) return NaN;
  // Full-operand validity: partial numerics ("50oops") are misconfigurations.
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(String(raw).trim())) return NaN;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : NaN;
}
// Policy file numbers get the same validation as CLI flags: a non-numeric
// policy value (string "oops") must fail fast at startup, not flow through.
{
  const checks = [
    ["maxFlaky", "--max-flaky", true],
    ["driftPct", "--drift-pct", false],
    ["driftRuns", "--drift-runs", true],
    ["maxRuntimePct", "--max-runtime-pct", false],
    ["ciCost", "--ci-cost", false],
  ];
  const badPolicy = [];
  for (const [key, flag, wantsInt] of checks) {
    const v = policyValue(flag);
    if (v == null) continue;
    // Numeric syntax + finiteness, not canonical spelling: policy "50.0" is
    // the same number as --drift-pct 50.0 and must be accepted; "50oops"
    // stays invalid (CodeRabbit re-review).
    const s = String(v).trim();
    const n = wantsInt ? Number.parseInt(s, 10) : Number(s);
    const syntaxOk = wantsInt
      ? /^[+-]?\d+$/.test(s)
      : /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s);
    if (!Number.isFinite(n) || !syntaxOk) badPolicy.push(`${key}=${JSON.stringify(v)} (expects a number)`);
  }
  if (badPolicy.length > 0) {
    console.error(chalk.red(`pulse-gate: invalid policy value(s) — ${badPolicy.join("; ")}`));
    process.exit(2);
  }
}

const MAX_FLAKY = numInt("--max-flaky", policyValue("--max-flaky") ?? 0);
const DRIFT_PCT = numFloat("--drift-pct", policyValue("--drift-pct") ?? 50);
// Keep the raw request for reporting; clamp only what the checks actually use.
const DRIFT_RUNS_RAW = numInt("--drift-runs", policyValue("--drift-runs") ?? 5);
const MAX_RUNTIME_PCT = numFloat("--max-runtime-pct", policyValue("--max-runtime-pct") ?? 0); // 0 = disabled
const DRIFT_RUNS = Number.isFinite(DRIFT_RUNS_RAW) ? Math.min(Math.max(DRIFT_RUNS_RAW, 2), 15) : NaN;
const BASELINE_TS = argValue("--baseline-ts");
const BASELINE_BRANCH = argValue("--baseline-branch");
{
  const i = args.indexOf("--baseline-branch");
  if (i >= 0) {
    const operand = args[i + 1];
    if (operand == null || operand.startsWith("--")) {
      console.error(chalk.red('pulse-gate: --baseline-branch requires a branch name operand'));
      process.exit(2);
    }
  }
}
// CI cost quantification: retries burn money. rate = $ per CI minute (env or flag);
// burn = total retry-wasted time across the run x rate. Absent rate = feature off.
{
  const i = args.indexOf("--ci-cost");
  if (i >= 0 && (args[i + 1] == null || args[i + 1].startsWith("--"))) {
    console.error(chalk.red("pulse-gate: --ci-cost requires a rate operand (USD per CI minute)"));
    process.exit(2);
  }
}
const CI_COST_RAW = argValue("--ci-cost") ?? process.env.PULSE_CI_COST_PER_MIN;
const CI_COST = CI_COST_RAW != null && CI_COST_RAW !== "" ? Number(CI_COST_RAW) : null;
const CI_COST_KNOWN = CI_COST != null && Number.isFinite(CI_COST) && CI_COST > 0;
const SKIP_DRIFT = hasFlag("--skip-drift");

// Fail fast on malformed configuration — before any report is read.
{
  const bad = [];
  if (Number.isNaN(MAX_FLAKY)) bad.push("--max-flaky expects an integer");
  if (Number.isNaN(DRIFT_PCT)) bad.push("--drift-pct expects a number");
  if (Number.isNaN(DRIFT_RUNS_RAW)) bad.push("--drift-runs expects an integer (2–15)");
  if (Number.isNaN(MAX_RUNTIME_PCT)) bad.push("--max-runtime-pct expects a percentage number (0 disables)");
  if (CI_COST_RAW != null && !CI_COST_KNOWN) bad.push("--ci-cost / PULSE_CI_COST_PER_MIN expects a positive number (USD per CI minute)");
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
  const REQUIRE_BASELINE = hasFlag("--require-baseline");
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
  if (POLICY_FILE) {
    const n = Object.keys(POLICY).length;
    notes.push(`policy from ${POLICY_FILE} (${n} key${n === 1 ? "" : "s"}) — CLI flags override file values`);
  }

  // ---- history ----
  let history = [];
  try {
    history = (await fs.readdir(historyDir))
      .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
      .map((f) => parseInt(f.slice(HISTORY_FILE_PREFIX.length, -5), 10))
      .filter((n) => !isNaN(n))
      .sort((a, b) => a - b);
    // The current run's own archive counts as history everywhere EXCEPT as its
    // own baseline/drift evidence — generate-trend writes it before the gate
    // reads, so the newest archive IS this run. Drop it by IDENTITY: an
    // archive whose embedded run.timestamp equals the report's run.timestamp
    // is the same run (timestamp-proximity alone could drop a genuine baseline
    // written one second earlier — CodeRabbit 2427). Fall back to proximity
    // only for archives that predate embedded timestamps.
    const currentTs0 = report.run?.timestamp ? new Date(report.run.timestamp).getTime() : null;
    if (currentTs0 != null && history.length > 0) {
      let dropIdx = -1;
      for (let i = history.length - 1; i >= 0 && dropIdx < 0; i--) {
        try {
          const arch = JSON.parse(
            await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${history[i]}.json`), "utf-8")
          );
          const archTs = arch?.run?.timestamp ? new Date(arch.run.timestamp).getTime() : null;
          if (archTs === currentTs0) dropIdx = i;
        } catch { /* unreadable archive — leave it to history */ }
      }
      if (dropIdx < 0 && Math.abs(history[history.length - 1] - currentTs0) <= 2000) {
        dropIdx = history.length - 1; // legacy archive without embedded ts
      }
      if (dropIdx >= 0) history = history.filter((_, i) => i !== dropIdx);
    }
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
    let pool = currentTs ? history.filter((ts) => ts !== currentTs) : history;
    // Per-branch baselines: restrict the pool to archives tagged with the
    // requested branch (--baseline-branch). Archives without a branch tag
    // (legacy) are excluded when filtering — a pool that ends up empty is a
    // real "no baseline for branch", not a silent fallback to cross-branch.
    if (BASELINE_BRANCH) {
      const branchPool = [];
      for (const ts of pool) {
        try {
          const a = JSON.parse(await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${ts}.json`), "utf-8"));
          if (a?.run?.branch === BASELINE_BRANCH) branchPool.push(ts);
        } catch { /* skip unreadable archive */ }
      }
      if (branchPool.length !== pool.length) {
        notes.push(`branch filter --baseline-branch ${BASELINE_BRANCH}: ${branchPool.length}/${pool.length} archive(s) match`);
      }
      pool = branchPool;
    }
    // An empty pool means history contains only this run's own archive (or no
    // branch match) — comparing the run with itself is meaningless. Leave
    // baseline null so the no-baseline path (note / exit 2) handles it.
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

  // ---- runtime drift vs history mean (blocking when flag set) ----
  if (MAX_RUNTIME_PCT > 0 && history.length > 0 && report.run?.duration != null) {
    const hist = [];
    for (const ts of history.slice(-20)) {
      try {
        const d = JSON.parse(await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${ts}.json`), "utf-8"))?.run?.duration;
        if (Number.isFinite(d) && d > 0) hist.push(d);
      } catch { /* skip unreadable archive */ }
    }
    if (hist.length >= 3) {
      const mean = hist.reduce((a, d) => a + d, 0) / hist.length;
      const pct = ((report.run.duration - mean) / mean) * 100;
      if (pct > MAX_RUNTIME_PCT) {
        breaches.push(`run duration ${(report.run.duration / 1000).toFixed(1)}s is ${Math.round(pct)}% above the ${hist.length}-run mean ${(mean / 1000).toFixed(1)}s (budget +${MAX_RUNTIME_PCT}%)`);
      } else {
        notes.push(`runtime ${(report.run.duration / 1000).toFixed(1)}s vs ${hist.length}-run mean ${(mean / 1000).toFixed(1)}s (${pct >= 0 ? "+" : ""}${Math.round(pct)}%, budget +${MAX_RUNTIME_PCT}%)`);
      }
    }
  }

// ---- CI cost from retries (advisory, never blocks) ----
  if (CI_COST_KNOWN) {
    let wastedMs = 0;
    let wastedTests = 0;
    for (const t of results) {
      // Prefer the reporter-calculated retry waste when present (0.3.5+ reports);
      // fall back to retryHistory entries (failed attempts before the deciding
      // one), then legacy retries[] arrays.
      if (typeof t.retryWastedMs === "number" && t.retryWastedMs > 0) {
        wastedMs += t.retryWastedMs;
        wastedTests++;
        continue;
      }
      if (Array.isArray(t.retryHistory) && t.retryHistory.length > 0) {
        // Waste model (matches pulse_get_performance): the report row IS the
        // initial attempt; retryHistory holds the re-attempts and the LAST
        // retryHistory entry produces the final status. So waste = row +
        // every retry except the last — for recovered AND permanently
        // failed tests alike (CodeRabbit 478). Empty history with the row
        // included would bill a plain passing test as waste — guarded by the
        // length check above, exactly as pulse_get_performance:1405 does.
        const wasteAttempts = [t, ...t.retryHistory.slice(0, -1)];
        const w = wasteAttempts.reduce((acc, r) => acc + (r.duration || 0), 0);
        if (w > 0) {
          wastedMs += w;
          wastedTests++;
        }
        continue;
      }
      let attempts = [];
      if (Array.isArray(t.retries)) {
        attempts = t.retries;
      }
      if (attempts.length > 0) {
        const w = attempts.reduce((acc, r) => acc + (r.duration || 0), 0);
        if (w > 0) {
          wastedMs += w;
          wastedTests++;
        }
      }
    }
    if (wastedMs > 0) {
      const usd = (wastedMs / 60000) * CI_COST;
      notes.push(`CI burn from retries: ${wastedTests} test(s), ${(wastedMs / 1000).toFixed(1)}s wasted \u2192 ~$${usd.toFixed(2)} at $${CI_COST}/min \u2014 every flake you fix pays this back`);
    }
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
