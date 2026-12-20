#!/usr/bin/env node
/**
 * Playwright Pulse MCP Server
 *
 * A read-only Model Context Protocol (stdio) server that lets AI agents
 * analyze Playwright Pulse test reports without loading the full report
 * folder. Agents start with a summary, drill into failure groups, then
 * inspect individual tests, screenshots and traces on demand.
 *
 * Wire format: newline-delimited JSON-RPC 2.0 over stdio (per MCP spec).
 * No runtime dependencies beyond this package's own deps; sharp (optional,
 * already a dependency) is used only to compress large screenshots before
 * returning them as image content blocks.
 *
 * Report directory resolution order:
 *   1. --outputDir CLI argument
 *   2. PULSE_REPORT_DIR environment variable
 *   3. Auto-detect from playwright.config.* (via config-reader.mjs)
 *   4. ./pulse-report
 *
 * Security: all file reads are sandboxed to the resolved report directory.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as readline from "readline";
import http from "http";
import crypto from "crypto";
import * as zlib from "zlib";
import { AsyncLocalStorage } from "async_hooks";
import { pathToFileURL } from "url";
import { getReporterConfig } from "./config-reader.mjs";

const SERVER_NAME = "playwright-pulse-mcp";
const SERVER_VERSION = "0.3.7";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const HISTORY_SUBDIR = "history";
const HISTORY_FILE_PREFIX = "trend-";

// ---- Truncation limits (token discipline for agent consumers) ----
const MAX_ERROR_CHARS = 2000;
const MAX_STACK_CHARS = 1500;
const MAX_SNIPPET_CHARS = 1500;
const MAX_LOG_CHARS = 1000;
const MAX_STEPS = 40;
const RAW_IMAGE_CAP_BYTES = 2 * 1024 * 1024; // compress beyond 2MB
const MAX_LIST_DEFAULT = 50;
const MAX_LIST_CAP = 200;

const DEBUG = process.env.PULSE_MCP_DEBUG === "1";
const debug = (msg) => {
  if (DEBUG) process.stderr.write(`[pulse-mcp] ${msg}\n`);
};

// ============================================================
// Report directory resolution & loading
// ============================================================

let reportDir = null;
let reportFile = "playwright-pulse-report.json";

function parseOutputDirArg() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--outputDir" || args[i] === "-o") return args[i + 1];
  }
  return null;
}

/** Programmatic override for CLI consumers of this module (briefTextForCli). */
let resolvePromise = null; // hoisted: reportDirSetTo resets the resolution cache
function reportDirSetTo(dir) {
  reportDir = path.resolve(dir);
  resolvePromise = null;
  cache = { key: "", data: null };
}

/** Printed MCP config: pass BOTH dir and report filename so a client
 *  launched outside the project still finds the report. */
function printedMcpConfig(dir) {
  return {
    mcpServers: {
      "playwright-pulse": {
        command: "npx",
        args: [
          "--yes",
          "--package",
          "@arghajit/playwright-pulse-report",
          "pulse-mcp",
          "--outputDir",
          dir,
        ],
      },
    },
  };
}

/** Scoped override for programmatic callers (quarantineReadiness): when set,
 *  resolveReportDir honors IT over the ambient arg/env/config chain. */
let dirScopeOverride = null;

async function resolveReportDir() {
  // Dir and filename resolve as ONE awaited unit: callers never observe a
  // half-warmed state (dir set, filename still default) that could read the
  // wrong report file.
  if (dirScopeOverride) return path.resolve(dirScopeOverride);
  if (resolvePromise) return resolvePromise;
  resolvePromise = (async () => {
    const fromArg = dirScopeOverride ? null : parseOutputDirArg();
    const fromEnv = dirScopeOverride ? null : process.env.PULSE_REPORT_DIR;
    const scopeDir = dirScopeOverride;
    if (fromArg || fromEnv || scopeDir) {
      // Explicit dir from CLI flag or env: keep the configured report filename
      // (when the config reader knows it) so an explicit --outputDir does not
      // lose a custom outputFile from playwright.config.* .
      reportDir = path.resolve(scopeDir || fromArg || fromEnv);
      await resolveReportFile();
    } else {
      const config = await getReporterConfig(null);
      reportDir = config.outputDir;
      if (config.outputFile) reportFile = config.outputFile;
    }
    return reportDir;
  })();
  return resolvePromise;
}

/** Configured report FILENAME (playwright.config outputFile aware) without
 *  touching the server's dir state — the CLI emitters read standalone. */
export async function resolveReportFilename() {
  try {
    const config = await getReporterConfig(null);
    return config?.outputFile || "playwright-pulse-report.json";
  } catch {
    return "playwright-pulse-report.json";
  }
}

export async function resolveReportFile() {
  try {
    const config = await getReporterConfig(null);
    if (config?.outputFile) reportFile = config.outputFile;
  } catch (e) {
    debug(`config read for outputFile deferred: ${e.message}`);
  }
}

// Cache identity: mtime alone can miss a replaced artifact (same size+mtime /
// mtime-preserving copy). Path + mtime + size together are the identity.
let cache = { key: "", data: null };

async function readReport() {
  const dir = await resolveReportDir();
  const reportPath = path.join(dir, reportFile);
  let stat;
  try {
    stat = await fs.stat(reportPath);
  } catch {
    throw new Error(
      `No Pulse report found at ${reportPath}. Run your Playwright tests with the Pulse reporter first ` +
        `(or point the server at the right directory via --outputDir or PULSE_REPORT_DIR).`
    );
  }
  const cacheKey = `${reportPath}:${stat.mtimeMs}:${stat.size}`;
  if (cache.data && cacheKey === cache.key) {
    return { dir, report: cache.data, reportPath };
  }
  const raw = await fs.readFile(reportPath, "utf-8");
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.results)) {
    throw new Error(
      `Report at ${reportPath} does not look like a Pulse report (missing "results" array).`
    );
  }
  cache = { key: cacheKey, data };
  debug(`loaded report: ${data.results.length} tests from ${reportPath}`);
  return { dir, report: data, reportPath };
}

// ============================================================
// Helpers
// ============================================================

const fmtDuration = (ms) => {
  if (ms == null || isNaN(ms)) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
};

const trunc = (s, n) => {
  if (s == null) return undefined;
  const str = String(s);
  return str.length > n ? `${str.slice(0, n)}…[truncated]` : str;
};

/** Resolve a report-relative path, refusing anything that escapes the report dir.
 *  Also re-checks containment against the REAL paths so a symlink inside the
 *  report dir cannot point outside it (or swap to such a target mid-read). */
async function safeResolve(dir, relativePath) {
  const base = path.resolve(dir);
  const resolved = path.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Refusing to read outside the report directory: ${relativePath}`);
  }
  // Follow symlinks: the real path of the target must stay inside the real
  // base directory, otherwise the containment check above was bypassed.
  let resolvedReal = resolved;
  let baseReal = base;
  try {
    resolvedReal = await fs.realpath(resolved);
    baseReal = await fs.realpath(base);
  } catch {
    return resolved; // target does not exist yet — the lexical check above stands
  }
  if (resolvedReal !== baseReal && !resolvedReal.startsWith(baseReal + path.sep)) {
    throw new Error(
      `Refusing to read outside the report directory (symlink target escapes): ${relativePath}`
    );
  }
  return resolved;
}

async function fileIfExists(p) {
  try {
    const stat = await fs.stat(p);
    return { path: p, size: stat.size };
  } catch {
    return null;
  }
}

const effectiveStatus = (t) => t.final_status || t.status;

/** Stable identity for a test across runs: name + browser (when present).
 *  Two projects/browsers running the same test name stay separate entries;
 *  the human-readable name remains just a display label. */
/**
 * Stable identity: name + browser NAME (strip " v<version> on <OS>" tails) —
 * version bumps must not fork a test's history. If Playwright's real test id
 * (project-scoped, repeatEach-stable) is present, prefer it.
 */
function browserNameOf(browser) {
  if (!browser) return "";
  return browser
    .replace(/\s+v\d+.*$/, "")
    .replace(/\s+on\s+.*$/, "")
    .trim();
}
const testKey = (t) => {
  // Prefer the reporter's uniqueTestId (project + Playwright test id) when the row
  // carries it: it distinguishes repeatEach repetitions and project workers natively,
  // and can never collide with a display name. Legacy rows (id only) keep the
  // name + browser-name identity.
  if (t.testId) return t.testId;
  return t.browser ? `${t.name} [${browserNameOf(t.browser)}]` : t.name;
};
/** Merged multi-execution reports keep every repetition row; statusByName must map each
 *  identity to its LATEST execution (by startTime) — file order is not execution order. */
function latestExecutions(results) {
  const m = new Map();
  for (const t of results || []) {
    const k = testKey(t);
    const prev = m.get(k);
    if (!prev || String(t.startTime || "") > String(prev.startTime || "")) m.set(k, t);
  }
  return m;
}

const flattenEnv = (env) => {
  if (!env) return [];
  if (Array.isArray(env)) return env; // sharded reports
  return [env];
};

function findTest(report, { testId, testName }) {
  if (!testId && !testName) return null;
  if (testId) {
    const byId = report.results.find((t) => t.id === testId);
    if (byId) return byId;
  }
  if (testName) {
    const exact = report.results.find((t) => t.name === testName);
    if (exact) return exact;
    const partial = report.results.find((t) =>
      String(t.name).toLowerCase().includes(String(testName).toLowerCase())
    );
    if (partial) return partial;
  }
  return null;
}

/** Normalize an error message into a stable signature (numbers, selectors, paths stripped). */
function normalizeSignature(msg) {
  if (!msg) return "No error message";
  return String(msg)
    .split("\n")[0]
    .replace(/\d+(\.\d+)?(ms|s)?\b/g, "N")
    .replace(/(['"`])(?:(?!\1).){1,80}\1/g, "'…'")
    .replace(/(?:[A-Za-z]:)?(?:[\w.-]+[/\\])+[\w.-]+/g, "…")
    .slice(0, 160);
}

function severityOf(t) {
  const ann = (t.annotations || []).find((a) => a.type === "pulse_severity");
  return ann ? ann.description : undefined;
}

function stepsTimeline(t, maxSteps = MAX_STEPS) {
  const rows = [];
  const walk = (steps, depth) => {
    for (const s of steps || []) {
      if (rows.length >= maxSteps) return;
      rows.push({
        title: `${"  ".repeat(depth)}${s.title}`,
        status: s.status,
        durationMs: s.duration,
        ...(s.errorMessage ? { error: trunc(s.errorMessage, 300) } : {}),
      });
      if (s.steps) walk(s.steps, depth + 1);
    }
  };
  walk(t.steps, 0);
  return rows;
}

// ============================================================
// History runs (shared by trends / compare / diagnose / performance)
// ============================================================

async function loadHistoryRuns(dir, maxRuns = 15) {
  // CI escape hatch: archives fetched from an artifact store/volume can sit
  // anywhere; PULSE_HISTORY_DIR points trends data at them instead of
  // <outputDir>/history (same contract as pulse-gate --history-dir).
  const override = process.env.PULSE_HISTORY_DIR;
  const historyDir = override ? path.resolve(override) : path.join(dir, HISTORY_SUBDIR);
  let timestamps = [];
  try {
    timestamps = (await fs.readdir(historyDir))
      .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
      .map((f) => parseInt(f.slice(HISTORY_FILE_PREFIX.length, -5), 10))
      .filter((ts) => !isNaN(ts))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
  const runs = [];
  for (const ts of timestamps.slice(-maxRuns)) {
    try {
      const data = JSON.parse(
        await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${ts}.json`), "utf-8")
      );
      const run = data.run || {};
      runs.push({
        timestamp: run.timestamp ?? new Date(ts).toISOString(),
        durationMs: run.duration,
        totalTests: run.totalTests ?? (data.results || []).length,
        passed: run.passed,
        failed: run.failed,
        skipped: run.skipped,
        flaky: run.flaky ?? 0,
        statusByName: latestExecutions(data.results),
      });
    } catch (e) {
      debug(`skipping history file ${ts}: ${e.message}`);
    }
  }
  return runs; // oldest first
}

// ============================================================
// Trace inspection (hand-rolled ZIP reader — zero deps)
// ============================================================

const ANSI_RE = /\u001b\[[0-9;]*m/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, "");

// Bound on total DECOMPRESSED trace event bytes per trace.zip (a malicious or
// corrupt trace must not be able to balloon memory). 256MB is far above any
// real Playwright trace while still capping abuse.
const MAX_DECOMPRESSED_TRACE_BYTES = 256 * 1024 * 1024;

/** Parse a zip buffer into Map<entryName, entryMeta>. Supports stored + deflate.
 *  Decompression is LAZY: use getEntry() per entry so oversized/unwanted shards
 *  (network/*.json, resources/…) are never inflated. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a valid zip archive (missing end-of-central-directory)");
  const entryCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map(); // name -> { method, compSize, dataStart }
  for (let n = 0; n < entryCount && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    entries.set(name, { method, compSize, dataStart });
    off += 46 + nameLen + extraLen + commentLen;
  }
  if (entries.size === 0) throw new Error("zip archive contains no entries");
  let decompressedBytes = 0; // cumulative budget enforced across lazy inflates
  return {
    names: [...entries.keys()],
    getEntry(name) {
      const e = entries.get(name);
      if (!e) return null;
      const data = buf.subarray(e.dataStart, e.dataStart + e.compSize);
      const out = e.method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
      decompressedBytes += out.length;
      if (decompressedBytes > MAX_DECOMPRESSED_TRACE_BYTES) {
        throw new Error(`trace decompression exceeded the ${MAX_DECOMPRESSED_TRACE_BYTES >> 20}MB safety budget`);
      }
      return out;
    },
  };
}

/** Read all *.trace shards from a Playwright trace.zip, merged as one event list.
 *  Only .trace entries are decompressed (network/ and resources/ are skipped
 *  untouched) and total event text is bounded. */
async function loadTraceEvents(dir, tracePath) {
  const abs = await safeResolve(dir, tracePath);
  if (!(await fileIfExists(abs))) return null;
  const buf = await fs.readFile(abs);
  let zip;
  try {
    zip = readZip(buf);
  } catch (e) {
    throw new Error(`trace at ${tracePath} could not be parsed: ${e.message}`);
  }
  const traceNames = zip.names.filter((n) => n.endsWith(".trace")).sort();
  if (traceNames.length === 0) throw new Error("trace.zip contains no .trace event files");
  let totalEventBytes = 0;
  const events = [];
  for (const n of traceNames) {
    const entry = zip.getEntry(n); // lazy: only .trace shards hit inflate
    if (totalEventBytes > MAX_DECOMPRESSED_TRACE_BYTES) {
      throw new Error(`trace events exceeded the ${MAX_DECOMPRESSED_TRACE_BYTES >> 20}MB safety budget`);
    }
    totalEventBytes += entry.length;
    for (const line of entry.toString("utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        events.push(JSON.parse(t));
      } catch {
        // skip malformed lines defensively
      }
    }
  }
  return events;
}

/** Turn raw trace events into an agent-friendly action timeline.
 *  Paired before/after events are retained when:
 *  - it is a Playwright API call (pw:api method), or
 *  - it carries a selector/url (a real action), or
 *  - it is a Test-step event (`class: "Test"`) with a title AND it errored —
 *    a title-only failing step must still surface in the failure list even
 *    when Playwright separately emits an `error` event.
 *  Merged shard order is chronological by startTime before any cap. */
function summarizeTrace(events, maxActions = 30) {
  const before = new Map();
  const actions = [];
  const testErrors = [];
  const consoleAndStdio = [];
  let context = {};
  for (const e of events) {
    if (e.type === "before") {
      before.set(e.callId, e);
    } else if (e.type === "after" && before.has(e.callId)) {
      const b = before.get(e.callId);
      const errored = !!e.error;
      const isStep = b.class === "Test";
      const hasPayload = !!(b.params && (b.params.selector || b.params.url));
      const isAction =
        b.method === "pw:api" || hasPayload || (isStep && errored);
      if (isAction) {
        actions.push({
          action: b.title || (b.params?.url ? `Goto ${b.params.url}` : b.method),
          selector: b.params?.selector,
          url: b.params?.url,
          ...(b.startTime != null ? { startTime: b.startTime } : {}),
          durationMs:
            e.endTime != null && b.startTime != null ? Math.round(e.endTime - b.startTime) : undefined,
          source: b.stack?.[0] ? `${b.stack[0].file}:${b.stack[0].line}` : undefined,
          ...(e.error ? { error: trunc(stripAnsi(e.error.message), 400) } : {}),
        });
      }
    } else if (e.type === "error") {
      testErrors.push(stripAnsi(e.message));
    } else if (e.type === "console" || e.type === "stdio") {
      const txt = stripAnsi(e.text || e.message || "");
      if (txt) consoleAndStdio.push({ kind: e.type, text: trunc(txt, 200) });
    } else if (e.type === "context-options") {
      context = {
        browser: e.browserName || undefined,
        platform: e.platform,
        sdk: e.sdkLanguage,
      };
    }
  }
  // Chronological output regardless of shard load order, then apply the cap so
  // the FIRST actions (which a failing run most often needs) are the ones kept.
  actions.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
  for (const a of actions) delete a.startTime; // internal ordering field only
  return {
    context,
    actionCount: actions.length,
    actions: actions.slice(0, maxActions),
    failingActions: actions.filter((a) => a.error).slice(0, 5),
    testErrors: [...new Set(testErrors)].slice(0, 5).map((m) => trunc(m, 500)),
    consoleAndStdio: consoleAndStdio.slice(-10),
  };
}

// ============================================================
// Tool handlers
// ============================================================

async function toolGetSummary() {
  const { dir, report } = await readReport();
  const run = report.run || {};
  const results = report.results;
  const counts = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
  const browsers = new Set();
  for (const t of results) {
    const s = effectiveStatus(t);
    if (counts[s] !== undefined) counts[s]++;
    if (t.browser) browsers.add(t.browser);
  }
  const total = results.length;
  const passRate = total ? Math.round(((counts.passed + counts.flaky) / total) * 1000) / 10 : null;

  // How many history runs exist for trend analysis
  let historyRuns = 0;
  try {
    const files = await fs.readdir(path.join(dir, HISTORY_SUBDIR));
    historyRuns = files.filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json")).length;
  } catch {}

  const envs = flattenEnv(run.environment).map((e) => ({
    host: e.host,
    os: e.os,
    node: e.node,
    cpu: e.cpu ? `${e.cpu.model} (${e.cpu.cores} cores)` : undefined,
  }));

  return {
    runId: run.id,
    timestamp: run.timestamp,
    totalTests: total,
    ...counts,
    passRatePercent: passRate,
    duration: fmtDuration(run.duration),
    browsers: [...browsers],
    environments: envs,
    workers: run.workers ?? undefined,
    historyRunsAvailable: historyRuns,
    generatedAt: (report.metadata || {}).generatedAt,
    hint:
      counts.failed > 0
        ? "Failures detected. Use pulse_get_failure_groups to see unique root causes, then pulse_get_test for details."
        : "All green. Use pulse_list_tests to browse individual tests.",
  };
}

async function toolListTests(args) {
  const { report } = await readReport();
  const {
    status,
    file,
    name,
    browser,
    limit = MAX_LIST_DEFAULT,
    offset = 0,
  } = args || {};
  const lim = Math.min(Math.max(parseInt(limit, 10) || MAX_LIST_DEFAULT, 1), MAX_LIST_CAP);
  const off = Math.max(parseInt(offset, 10) || 0, 0);

  let filtered = report.results;
  if (status) {
    // Filter on the SAME effective status the row reports, so a test whose
    // final_status is failed still matches a failed query even if its raw
    // status says otherwise.
    filtered = filtered.filter((t) => effectiveStatus(t) === status);
  }
  if (file) {
    const f = String(file).toLowerCase();
    filtered = filtered.filter(
      (t) =>
        (t.spec_file && String(t.spec_file).toLowerCase().includes(f)) ||
        (t.codeLocation && String(t.codeLocation.file).toLowerCase().includes(f))
    );
  }
  if (name) {
    const n = String(name).toLowerCase();
    filtered = filtered.filter(
      (t) =>
        String(t.name).toLowerCase().includes(n) ||
        (t.describe && String(t.describe).toLowerCase().includes(n))
    );
  }
  if (browser) {
    const b = String(browser).toLowerCase();
    filtered = filtered.filter((t) => t.browser && t.browser.toLowerCase().includes(b));
  }

  const page = filtered.slice(off, off + lim);
  return {
    total: filtered.length,
    offset: off,
    returned: page.length,
    tests: page.map((t) => ({
      id: t.id,
      name: t.name,
      suite: t.describe ?? undefined,
      file: t.spec_file ?? t.codeLocation?.file,
      status: effectiveStatus(t),
      durationMs: t.duration,
      retries: t.retries,
      browser: t.browser,
      severity: severityOf(t),
    })),
  };
}

async function toolGetTest(args) {
  const { report } = await readReport();
  const test = findTest(report, args || {});
  if (!test) {
    return {
      error: `No test matched id=${args?.testId ?? "?"} name=${args?.testName ?? "?"}. Use pulse_list_tests to find IDs.`,
    };
  }

  const attachmentCounts = {
    screenshots: (test.screenshots || []).length,
    videos: (test.videoPath || []).length,
    trace: test.tracePath ? 1 : 0,
    otherFiles: (test.attachments || []).length,
  };

  return {
    id: test.id,
    name: test.name,
    suite: test.describe ?? undefined,
    file: test.spec_file ?? undefined,
    codeLocation: test.codeLocation ?? undefined,
    status: test.status,
    finalStatus: test.final_status ?? undefined,
    retries: test.retries,
    severity: severityOf(test),
    tags: test.tags,
    duration: fmtDuration(test.duration),
    startTime: test.startTime,
    endTime: test.endTime,
    browser: test.browser,
    workerId: test.workerId,
    errorMessage: trunc(test.errorMessage, MAX_ERROR_CHARS),
    stackTrace: trunc(test.stackTrace, MAX_STACK_CHARS),
    codeSnippet: trunc(test.codeSnippet ?? test.snippet, MAX_SNIPPET_CHARS),
    steps: stepsTimeline(test),
    stdout: (test.stdout || []).map((l) => trunc(l, MAX_LOG_CHARS)),
    stderr: (test.stderr || []).map((l) => trunc(l, MAX_LOG_CHARS)),
    retryHistory: (test.retryHistory || []).map((r) => ({
      status: r.status,
      durationMs: r.duration,
      error: trunc(r.errorMessage, 300),
    })),
    attachments: attachmentCounts,
    hint:
      attachmentCounts.screenshots > 0
        ? "Use pulse_get_attachment with includeImage=true to view a failure screenshot."
        : attachmentCounts.trace
          ? "Use pulse_get_trace to locate the Playwright trace for this test."
          : undefined,
  };
}

/** Signature → remediation playbook. The agent (or human) executing a fix
 *  saves the strategy-derivation step: match the failure signature class,
 *  apply the hint. Ordered — first match wins; check most specific first. */
const PLAYBOOK = [
  [/timeout.*(exceeded|of .*ms)|waiting for/i, "Timeout: verify the waitFor/expect poll window matches realistic app latency; check for slow resources, race conditions, or a selector that never resolves. Consider test.step tracing to see which await is stuck."],
  [/(no element|locator|waiting for locator|failed to find|not found|not visible)/i, "Locator: element missing — is the selector stale (renamed/moved UI), behind a loading state, or does an earlier action (auth, navigation) need to complete first? Re-run with trace to see DOM state at failure."],
  [/(network|request|fetch|api).*(failed|error|abort)|ERR_|ECONN|net::/i, "Network: the app under test lost a request — check the endpoint's availability from CI, auth token expiry, CORS, and whether the test depends on external third parties. Prefer route() mocks for determinism."],
  [/(assert|expect|to be|to have|received)/i, "Assertion: the app rendered but wrong state — decide if the expectation or the app is wrong. If data-driven, check fixture/test data drift; if visual, compare a screenshot from a passing run."],
  [/pointer|intercept|click.*intercepted|obscures|overlay/i, "Interaction: the element was covered or moved — an overlay/toast/spinner intercepted the pointer. Wait for dismissal, or scope the selector to the stable parent."],
  [/navigation|page\.goto|ERR_NAME|dns/i, "Navigation: page failed to load — verify baseURL reachability in CI, DNS, and that no server-side warmup is required."],
  [/detached|stale|element is not attached/i, "Detached: the DOM node was replaced mid-action (re-render, frame reload). Wait for the network/render to settle, then re-query the locator instead of reusing a handle."],
];

function playbookHint(signature) {
  for (const [re, hint] of PLAYBOOK) {
    if (re.test(signature)) return hint;
  }
  return null;
}

async function toolGetFailureGroups(args = {}) {
  // Accept an injected report snapshot (used by toolGetBrief so the brief's
  // headline and failure section describe the same run); standalone calls load.
  const { report } = args.report ? { report: args.report } : await readReport();
  const failures = report.results.filter((t) => effectiveStatus(t) === "failed");
  if (failures.length === 0) {
    return { totalFailures: 0, groups: [], hint: "No failures in this run." };
  }
  const groups = new Map();
  for (const t of failures) {
    const sig = normalizeSignature(t.errorMessage);
    if (!groups.has(sig)) {
      groups.set(sig, { signature: sig, count: 0, testIds: [], sampleTest: t.name, playbookHint: playbookHint(sig) });
    }
    const g = groups.get(sig);
    g.count++;
    g.testIds.push(t.id);
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count);
  return {
    totalFailures: failures.length,
    uniqueCauses: sorted.length,
    groups: sorted,
    hint:
      sorted.length === 1
        ? "All failures share one root cause — fixing it likely fixes the run."
        : "Multiple distinct causes. Inspect each group with pulse_get_test.",
  };
}

async function toolGetAttachment(args) {
  const { dir, report } = await readReport();
  const {
    testId,
    testName,
    kind = "screenshot",
    index = 0,
    includeImage = false,
  } = args || {};
  const test = findTest(report, { testId, testName });
  if (!test) {
    return { error: `No test matched id=${args?.testId ?? "?"} name=${args?.testName ?? "?"}.` };
  }

  const listing = [];

  const addListing = async (relPath, label, contentType) => {
    let abs = null;
    let size = null;
    if (relPath && !relPath.startsWith("data:")) {
      try {
        const resolved = await safeResolve(dir, relPath);
        const info = await fileIfExists(resolved);
        if (info) {
          abs = info.path;
          size = info.size;
        }
      } catch (e) {
        listing.push({ label, path: relPath, error: e.message });
        return;
      }
    }
    listing.push({
      label,
      contentType: contentType ?? undefined,
      ...(relPath && relPath.startsWith("data:")
        ? { embedded: "base64 data URI in report JSON", path: undefined }
        : { path: abs ?? relPath, size }),
    });
  };

  if (kind === "screenshot") {
    const shots = test.screenshots || [];
    for (let i = 0; i < shots.length; i++) {
      await addListing(shots[i], `screenshot[${i}]`, "image");
    }
    if (includeImage && shots.length > 0) {
      const chosen = shots[Math.min(parseInt(index, 10) || 0, shots.length - 1)];
      const block = await buildImageBlock(dir, chosen);
      if (!block) {
        return {
          error: `Screenshot ${index} exists but could not be read${chosen && !chosen.startsWith("data:") ? ` at ${chosen}` : ""}.`,
        };
      }
      return {
        test: { id: test.id, name: test.name },
        kind,
        index,
        attachments: listing,
        imageAttached: true,
        _imageBlock: block, // extracted by the dispatcher into an image content block
      };
    }
  } else if (kind === "video") {
    for (let i = 0; i < (test.videoPath || []).length; i++) {
      await addListing(test.videoPath[i], `video[${i}]`, "video");
    }
  } else if (kind === "trace") {
    if (test.tracePath) await addListing(test.tracePath, "trace", "application/zip");
  } else if (kind === "file") {
    for (const a of test.attachments || []) {
      await addListing(a.path, a.name, a.contentType);
    }
  } else {
    return { error: `Unknown kind "${kind}". Use screenshot | video | trace | file.` };
  }

  return {
    test: { id: test.id, name: test.name },
    kind,
    index,
    attachments: listing,
  };
}

/** Build an MCP image content block, compressing large files via sharp when available. */
async function buildImageBlock(dir, shot) {
  try {
    if (shot.startsWith("data:")) {
      const m = shot.match(/^data:([^;]+);base64,(.*)$/s);
      if (!m) return null;
      return { type: "image", data: m[2], mimeType: m[1] };
    }
    const abs = await safeResolve(dir, shot);
    const info = await fileIfExists(abs);
    if (!info) return null;

    if (info.size > RAW_IMAGE_CAP_BYTES) {
      try {
        const sharpModule = await import("sharp");
        const sharp = sharpModule.default;
        const buf = await sharp(abs)
          .resize({ width: 1600, withoutEnlargement: true })
          .jpeg({ quality: 80 })
          .toBuffer();
        return { type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" };
      } catch (e) {
        debug(`sharp unavailable (${e.message}); serving raw image`);
      }
    }
    const raw = await fs.readFile(abs);
    // Declare the REAL media type: the reporter preserves JPEG attachments as
    // JPEG byte-for-byte; mislabeling a small JPEG as image/png makes decoding
    // clients reject a perfectly good screenshot.
    const isJpeg = raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
    const mime = isJpeg ? "image/jpeg" : "image/png";
    return { type: "image", data: raw.toString("base64"), mimeType: mime };
  } catch (e) {
    debug(`image build failed: ${e.message}`);
    return null;
  }
}

async function toolGetTrace(args) {
  const { dir, report } = await readReport();
  const hasAnyTrace = (t) => t.tracePath || (t.retryHistory || []).some((r) => r.tracePath);
  const withTraces = report.results.filter(hasAnyTrace);
  if (withTraces.length === 0) {
    return { traces: [], hint: "No traces in this report. Enable Playwright tracing (use: trace: 'on-first-retry') to get them." };
  }

  let selected = withTraces;
  if (args?.testId || args?.testName) {
    const t = findTest(report, args);
    selected = t && hasAnyTrace(t) ? [t] : [];
  }

  const traces = [];
  for (const t of selected) {
    // A test's traces = its top-level trace + any trace recorded per retry attempt.
    const candidates = [{ path: t.tracePath, attempt: "final" }]
      .filter((c) => c.path)
      .concat(
        (t.retryHistory || [])
          .map((r, i) => ({ path: r.tracePath, attempt: `retry-${i + 1}` }))
          .filter((r) => r.path)
      );
    for (const cand of candidates) {
    try {
      const abs = await safeResolve(dir, cand.path);
      const info = await fileIfExists(abs);
      traces.push({
        test: { id: t.id, name: t.name },
        path: info ? info.path : cand.path,
        attempt: cand.attempt,
        size: info ? info.size : undefined,
        ...(info ? {} : { missing: true }),
      });
    } catch (e) {
      traces.push({ test: { id: t.id, name: t.name }, attempt: cand.attempt, error: e.message });
    }
    }
  }

  return {
    traces,
    howToOpen: "npx playwright show-trace <path>",
    totalTracesInReport: withTraces.length,
  };
}

async function toolGetTrends(args) {
  const { dir, report } = await readReport();
  const runs = Math.min(Math.max(parseInt(args?.runs, 10) || 10, 1), 15);

  const perRun = (await loadHistoryRuns(dir, runs)).map((r) => ({
    ...r,
    statusByName: new Map(
      [...r.statusByName].map(([name, t]) => [name, effectiveStatus(t)])
    ),
  }));

  if (perRun.length === 0) {
    return {
      historyRuns: 0,
      hint: "No history found. Run 'npx generate-report' (or generate-trend) after a test run to archive it for trend analysis.",
    };
  }

  const runSummaries = perRun.map((r) => ({
    timestamp: r.timestamp,
    total: r.totalTests,
    passed: r.passed,
    failed: r.failed,
    skipped: r.skipped,
    flaky: r.flaky,
    passRatePercent:
      r.totalTests ? Math.round(((r.passed + r.flaky) / r.totalTests) * 1000) / 10 : null,
  }));

  // Flaky: tests present in >=2 runs with mixed outcomes (keyed by stable
  // identity = name + browser, so "login [chromium]" never mixes with firefox)
  const appearance = new Map(); // testKey -> { failed: n, ok: n, flaky: n, total: n, sampleName: str }
  for (const r of perRun) {
    for (const [key, status] of r.statusByName) {
      if (!appearance.has(key)) appearance.set(key, { failed: 0, ok: 0, flaky: 0, total: 0, sampleName: key.split(/\s+\[/)[0] });
      const a = appearance.get(key);
      a.total++;
      if (status === "failed") a.failed++;
      else if (status === "flaky") a.flaky++;
      else a.ok++;
    }
  }
  const flakyTests = [];
  let totalOutcomeObs = 0, totalFailedObs = 0, weightedPenalty = 0;
  for (const [key, a] of appearance) {
    totalOutcomeObs += a.total;
    totalFailedObs += a.failed + a.flaky; // instability = failed AND flaky outcomes
    weightedPenalty += a.failed * 1.0 + a.flaky * 0.5;
    if (a.total >= 2 && (a.failed > 0 || a.flaky > 0) && a.ok > 0) {
      flakyTests.push({
        name: a.sampleName,
        identity: key,
        failedIn: a.failed,
        flakyIn: a.flaky,
        ofLastRuns: a.total,
        // Flake rate: share of recent runs where this identity misbehaved
        // (failed or flaky) — the Pareto number teams act on.
        flakeRatePercent: Math.round(((a.failed + a.flaky) / a.total) * 1000) / 10,
      });
    }
  }
  flakyTests.sort((x, y) => (y.flakeRatePercent ?? 0) - (x.flakeRatePercent ?? 0) || y.failedIn - x.failedIn);

  // Run-level stability score (0–100): penalty = 1 per failed + 0.5 per flaky
  // per observation, capped so a tiny sample can't produce a perfect 100.
  const stabilityScore = totalOutcomeObs
    ? Math.max(0, Math.round((1 - Math.min(1, weightedPenalty / totalOutcomeObs)) * 100))
    : null;

  // Newly broken: failed in the newest run, passed in the run before it
  const newlyBroken = [];
  if (perRun.length >= 2) {
    const newest = perRun[perRun.length - 1];
    const prev = perRun[perRun.length - 2];
    for (const [key, status] of newest.statusByName) {
      // statusByName stores the raw row status string (archive side) / effective
      // string (current side). Compare the RESOLVED strings on both sides.
      const prevRaw = prev.statusByName.get(key);
      const prevEff = prevRaw ? effectiveStatus(prevRaw) : null;
      if (status === "failed" && prevEff !== null && prevEff !== "failed" && prevEff !== "skipped") {
        newlyBroken.push(key);
      }
    }
  }

  // Failure-budget ledger: cumulative introduced-by-instability vs sustained
  // breakage across the archived window — retros get numbers, not vibes.
  const first = runSummaries[0], last = runSummaries[runSummaries.length - 1];
  const ledger = perRun.length >= 2 ? {
    windowRuns: perRun.length,
    firstRun: first?.timestamp,
    lastRun: last?.timestamp,
    cumulativeFailedObservations: totalFailedObs,
    uniqueFlakyIdentities: flakyTests.length,
    avgFailuresPerRun: Math.round((totalFailedObs / perRun.length) * 100) / 100,
    netStatusChange: (last?.failed ?? 0) - (first?.failed ?? 0), // negative = improved
  } : null;

  // Anomaly: z-score of the latest run's failure share (failed+flaky)/total
  // vs the window (n-1 prior runs). |z| >= 2 flags, >= 3 warns loudly. No deps.
  let anomaly = null;
  if (perRun.length >= 5 && totalOutcomeObs > 0) {
    const shares = perRun.slice(0, -1)
      .map((r) => (r.totalTests ? (r.failed + r.flaky) / r.totalTests : null))
      .filter((v) => v != null);
    const cur = perRun[perRun.length - 1];
    const curShare = cur.totalTests ? (cur.failed + cur.flaky) / cur.totalTests : null;
    if (shares.length >= 4 && curShare != null) {
      const mean = shares.reduce((a, v) => a + v, 0) / shares.length;
      const sd = Math.sqrt(shares.reduce((a, v) => a + (v - mean) ** 2, 0) / shares.length);
      if (sd > 1e-9) {
        const z = (curShare - mean) / sd;
        if (Math.abs(z) >= 2) {
          anomaly = {
            zScore: Math.round(z * 100) / 100,
            currentFailureShare: Math.round(curShare * 1000) / 10 + "%",
            windowMean: Math.round(mean * 1000) / 10 + "%",
            severity: Math.abs(z) >= 3 ? "alert" : "watch",
            message:
              z > 0
                ? `Latest run's failure share is ${Math.round(Math.abs(z) * 100) / 100}σ ABOVE the ${shares.length}-run window — investigate before it normalizes.`
                : `Latest run's failure share is ${Math.round(Math.abs(z) * 100) / 100}σ BELOW the window — verify the fix, don't celebrate noise.`,
          };
        }
      }
    }
  }

  // Group-by: slice current-run identities by playwright project (suiteName)
  // or browser tag. Reads the live report rows, not archives.
  let groups = null;
  if (args?.groupBy === "project" || args?.groupBy === "browser") {
    const m = new Map();
    for (const t of report?.results || []) {
      const key = args.groupBy === "browser"
        ? (String(t.browser || "unknown").split(/\s+/)[0] || "unknown")
        : (t.suiteName || "default");
      if (!m.has(key)) m.set(key, { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 });
      const g = m.get(key);
      g.total++;
      const st = effectiveStatus(t);
      if (st === "failed") g.failed++;
      else if (st === "flaky") g.flaky++;
      else if (st === "skipped") g.skipped++;
      else g.passed++;
    }
    groups = [...m.entries()]
      .map(([name, g]) => ({
        group: name,
        ...g,
        passRatePercent: g.total ? Math.round(((g.passed + g.flaky) / g.total) * 1000) / 10 : null,
      }))
      .sort((a, b) => b.failed - a.failed || b.flaky - a.flaky);
  }

  return {
    historyRuns: perRun.length,
    runs: runSummaries,
    stabilityScore,
    anomaly,
    groups,
    flakyTests: flakyTests.slice(0, 20),
    failureLedger: ledger,
    newlyBrokenInLatestRun: newlyBroken.slice(0, 20),
    hint: newlyBroken.length
      ? "Some tests newly broke in the latest run — prime candidates for triage."
      : undefined,
  };
}

// ============================================================
// Phase 2 tools: deep-dive, comparison, performance, brief
// ============================================================

// Naive gate-breach extrapolation over the archived window: fit pass-rate
// trend with a simple least-squares line, project forward, and report how
// many runs until a policy floor is hit. Pure math on existing archives —
// no ML, no new data, and only a degrading/improving/flat verdict (never
// invents a crash from flat data).
async function toolPredict(args) {
  const { dir } = await readReport();
  const runs = Math.min(Math.max(parseInt(args?.runs, 10) || 10, 3), 15);
  const floorRaw = Number(args?.passRateFloor);
  const floor = Number.isFinite(floorRaw) && floorRaw > 0 && floorRaw < 100 ? floorRaw : null;

  const history = (await loadHistoryRuns(dir, runs)).map((r) => ({
    total: r.totalTests,
    passed: (r.passed || 0) + (r.flaky || 0), // flaky eventually passes — count toward rate
    ts: r.timestamp,
  }));
  if (history.length < 3) {
    return {
      error: "Need at least 3 archived runs to extrapolate.",
      historyRuns: history.length,
      hint: "Run generate-trend after a few more runs, then retry.",
    };
  }
  const pts = history
    .map((r, i) => ({ x: i, y: r.total ? (r.passed / r.total) * 100 : null }))
    .filter((p) => p.y != null);
  if (pts.length < 3) {
    return { error: "Archives contain incomplete data — cannot extrapolate." };
  }
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.x, 0) / n;
  const my = pts.reduce((a, p) => a + p.y, 0) / n;
  let num = 0, den = 0;
  for (const p of pts) { num += (p.x - mx) * (p.y - my); den += (p.x - mx) ** 2; }
  const slope = den ? num / den : 0; // percent points per run
  const current = pts[n - 1].y;
  let breach = null;
  if (slope < -1e-6 && floor != null && floor < current) {
    const runsTo = Math.ceil((current - floor) / -slope);
    if (Number.isFinite(runsTo) && runsTo > 0 && runsTo <= 30) {
      breach = { floor, runsToFloor: runsTo };
    }
  }
  return {
    historyRuns: n,
    windowTimestamps: history.map((h) => h.ts),
    currentPassRatePercent: Math.round(current * 10) / 10,
    passRateTrend: {
      slopePerRun: Math.round(slope * 1000) / 1000,
      direction: slope > 1e-6 ? "improving" : slope < -1e-6 ? "degrading" : "flat",
    },
    breach,
    verdict: breach
      ? breach.runsToFloor <= 3
        ? `Pass rate degrading at ${Math.round(Math.abs(slope) * 100) / 100} pts/run — floor ${breach.floor}% breached in ~${breach.runsToFloor} run(s) at current pace.`
        : `Pass rate degrading at ${Math.round(Math.abs(slope) * 100) / 100} pts/run — projecting floor ${breach.floor}% in ~${breach.runsToFloor} run(s); far outside this ${n}-run window.`
      : slope > 1e-6
        ? "Pass rate improving — no projected breach."
        : slope < -1e-6
          ? floor != null
            ? `Pass rate degrading at ${Math.round(Math.abs(slope) * 100) / 100} pts/run — floor ${floor}% already reached or floor \u2265 current rate; no future projection.`
            : `Pass rate degrading at ${Math.round(Math.abs(slope) * 100) / 100} pts/run — no passRateFloor given, so no breach projection.`
          : "Pass rate flat across this window — no extrapolation signal.",
    method: "least-squares linear fit on pass rate; naive extrapolation, not a guarantee",
    hint: "Pair with pulse_get_trends for the underlying data.",
  };
}

async function toolInspectTrace(args) {
  const { dir, report } = await readReport();
  const test = findTest(report, args || {});
  if (!test) {
    return {
      error: `No test matched id=${args?.testId ?? "??"} name=${args?.testName ?? "?"}. Use pulse_list_tests to find IDs.`,
    };
  }
  // The initial attempt's trace plus any retryHistory traces are all usable;
  // the client picks which attempt to inspect instead of being told none exists.
  const attempts = [
    { path: test.tracePath, attempt: "final" },
    ...(test.retryHistory || [])
      .map((r, i) => ({ path: r.tracePath, attempt: `retry-${i + 1}` }))
      .filter((r) => r.path),
  ].filter((a) => a.path);
  if (attempts.length === 0) {
    return { error: `Test "${test.name}" has no trace. Enable Playwright tracing (use: { trace: 'on-first-retry' }) to record one.` };
  }
  let request;
  if (args?.attempt) {
    const match = attempts.find((a) => a.attempt === args.attempt);
    if (!match) {
      return {
        error: `Attempt "${args.attempt}" not available for "${test.name}".`,
        availableAttempts: attempts.map((a) => a.attempt),
        hint: `The initial attempt is \"initial\"; re-traces are \"retry-1\", \"retry-2\", … (only failed attempts carry traces).`,
      };
    }
    request = match;
  } else {
    request = attempts[0];
  }
  let events;
  try {
    events = await loadTraceEvents(dir, request.path);
  } catch (e) {
    return { error: e.message };
  }
  if (!events) {
    return { error: `Trace file not found on disk at ${request.path}.` };
  }
  const traceDepth = Math.min(Math.max(parseInt(args?.traceDepth, 10) || 30, 1), 200);
  const summary = summarizeTrace(events, traceDepth);
  return {
    test: { id: test.id, name: test.name, status: effectiveStatus(test) },
    tracePath: request.path,
    attempt: request.attempt,
    attemptsAvailable: attempts.map((a) => a.attempt),
    howToOpen: "npx playwright show-trace <path>",
    ...summary,
    hint: summary.failingActions.length
      ? "The failing actions above are extracted from inside the trace — selector, duration, source line, and error. Combine with pulse_get_test for the report-side view."
      : "No failing action found in trace. Inspect the action timeline for slow steps.",
  };
}

async function toolDiagnose(args) {
  const { dir, report } = await readReport();
  const test = findTest(report, args || {});
  if (!test) {
    return {
      error: `No test matched id=${args?.testId ?? "?"} name=${args?.testName ?? "?"}. Use pulse_list_tests to find IDs.`,
    };
  }
  const status = effectiveStatus(test);
  const out = {
    test: { id: test.id, name: test.name, file: test.spec_file, status },
    severity: severityOf(test),
  };

  // 1. Report-side error evidence
  out.errorEvidence = {
    errorMessage: trunc(test.errorMessage, MAX_ERROR_CHARS),
    stackTrace: trunc(test.stackTrace, 500),
    codeSnippet: trunc(test.codeSnippet ?? test.snippet, 500),
    failingStep:
      (test.steps || [])
        .filter((s) => s.status === "failed" || s.errorMessage)
        .map((s) => ({
          title: s.title,
          durationMs: s.duration,
          error: trunc(s.errorMessage, 300),
        }))[0] ?? null,
  };

  // 2. Retry drift: did the error change across attempts?
  const retries = test.retryHistory || [];
  if (retries.length > 0) {
    // Attempt layout: the row carries the INITIAL error; retryHistory the re-attempts.
    // Include the initial attempt so drift = initial vs retries is expressible.
    const sigs = [normalizeSignature(test.errorMessage), ...retries.map((r) => normalizeSignature(r.errorMessage))]
      .filter(Boolean);
    const drift = sigs.some((s) => s !== sigs[0]);
    out.retryDrift = {
      attempts: sigs.length,
      errorChangedBetweenAttempts: drift,
      errors: [...new Set(sigs)].slice(0, 3),
      hint: drift
        ? "Error signature changed across retries — classic flake / race condition indicator."
        : "Same error on every attempt — deterministic failure.",
    };
  }

  // 3. Cross-run recurrence: how often has this signature appeared in history?
  const sig = normalizeSignature(test.errorMessage);
  const history = await loadHistoryRuns(dir);
  const recurrence = [];
  for (const h of history) {
    const t = h.statusByName.get(testKey(test));
    if (t && effectiveStatus(t) === "failed" && normalizeSignature(t.errorMessage) === sig) {
      recurrence.push(h.timestamp);
    }
  }
  if (history.length > 0) {
    out.crossRunRecurrence = {
      signature: sig,
      failedWithSameSignatureIn: recurrence.length,
      ofHistoryRuns: history.length,
      timestamps: recurrence.slice(-3),
      hint:
        recurrence.length >= 2
          ? `Recurring failure — appeared in ${recurrence.length} of the last ${history.length} runs.`
          : "First appearance of this failure signature.",
    };
  }

  // 4. Trace evidence (if a trace exists)
  if (test.tracePath) {
    try {
      const events = await loadTraceEvents(dir, test.tracePath);
      if (events) {
        const trace = summarizeTrace(events, 15);
        out.traceEvidence = {
          failingActions: trace.failingActions,
          testErrors: trace.testErrors,
          consoleAndStdio: trace.consoleAndStdio,
        };
      }
    } catch (e) {
      out.traceEvidence = { unavailable: trunc(e.message, 200) };
    }
  }

  out.hint =
    status === "failed"
      ? "Evidence assembled from report, retries, history, and trace. Recommend a fix and reference the source line."
      : "Test is not failed; evidence below is informational.";

  return out;
}

async function toolCompareRuns(args) {
  // Snapshot injection (from toolGetBrief) or a fresh read; both paths share
  // one code path. args.args carries the caller's real arguments.
  const injected = args?._report ? { dir: args._dir, report: args._report } : null;
  const callArgs = args?.args || args || {};
  const { dir, report } = injected || (await readReport());
  const currentTs = report.run?.timestamp || null;

  // Baseline: explicit history timestamp, else the newest archive that is NOT
  // a copy of the current run itself (generate-trend archives the current run
  // BEFORE the report updates — that self-archive must never be the baseline).
  let baseline = null;
  const history = await loadHistoryRuns(dir);
  if (callArgs?.baselineTimestamp) {
    baseline = history.find((h) => h.timestamp === callArgs.baselineTimestamp) ?? null;
  } else {
    const snapshotMs = currentTs ? Date.parse(currentTs) : null;
    for (let i = history.length - 1; i >= 0; i--) {
      // Only archives that are NOT this very run and NOT newer than the report
      // snapshot qualify as baselines — a later-archived run B must never
      // masquerade as run A's baseline ("fixed" mirage).
      if (currentTs && history[i].timestamp === currentTs) continue;
      if (snapshotMs && Date.parse(history[i].timestamp) > snapshotMs) continue;
      baseline = history[i];
      break;
    }
    // No valid baseline (only current archive / nothing older): leave null —
    // same contract as the gate, the callers below handle the empty case.
  }
  if (!baseline) {
    return {
      error: "No baseline run available. Ensure history exists (run generate-trend after a test run), or pass baselineTimestamp.",
    };
  }

  const currentNames = new Map(report.results.map((t) => [testKey(t), effectiveStatus(t)]));
  const newlyBroken = [];
  const fixed = [];
  const stillBroken = [];
  const statusChanged = [];

  for (const [key, cur] of currentNames) {
    const prevEntry = baseline.statusByName.get(key);
    const prev = prevEntry ? effectiveStatus(prevEntry) : null;
    if (!prev) continue;
    // "successful execution" = passed or flaky only; skipped is neither
    // broken nor fixed (a skipped test tells you nothing about breakage).
    const curBroken = cur === "failed";
    const prevBroken = prev === "failed";
    if (curBroken && !prevBroken) {
      if (prev === "skipped") statusChanged.push({ name: key, from: prev, to: cur });
      else newlyBroken.push(key);
    } else if (!curBroken && prevBroken) {
      if (cur === "skipped") statusChanged.push({ name: key, from: prev, to: cur });
      else fixed.push(key);
    } else if (curBroken && prevBroken) stillBroken.push(key);
    else if (cur !== prev) statusChanged.push({ name: key, from: prev, to: cur });
  }

  return {
    currentRun: report.run?.timestamp,
    baselineRun: baseline.timestamp,
    newlyBroken,
    fixed,
    stillBroken,
    otherStatusChanges: statusChanged,
    hint: newlyBroken.length
      ? `${newlyBroken.length} test(s) newly broke since the baseline — prime regression suspects.`
      : "No newly broken tests vs the baseline run.",
  };
}

async function toolGetPerformance(args) {
  const { dir, report } = await readReport();
  const top = Math.min(Math.max(parseInt(args?.top, 10) || 10, 1), 25);
  const results = report.results;

  const slowest = [...results]
    .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, top)
    .map((t) => ({
      name: t.name,
      durationMs: t.duration,
      status: effectiveStatus(t),
      retries: t.retries,
    }));

  const totalRunMs = results.reduce((s, t) => s + (t.duration ?? 0), 0);
  // Wasted retry time: every attempt that did NOT produce the final result.
  // Layout truth: the report row is the initial attempt; retryHistory holds the
  // re-attempts; the LAST re-attempt produces the final status (it is the row's
  // final_status). So the wasted attempts = the row itself + every retry except
  // the last. A passing retry therefore leaves row + earlier retries as waste;
  // with no retries nothing is wasted (the single attempt IS the outcome).
  const retryWasteMs = results.reduce((s, t) => {
    const retries = (t.retryHistory || []);
    if (retries.length === 0) return s;
    const priorAttempts = (t.duration ?? 0) + retries.slice(0, -1).reduce((r, rh) => r + (rh.duration ?? 0), 0);
    return s + priorAttempts;
  }, 0);

  // Step-level slow spots across the run
  const stepAgg = new Map();
  const walkSteps = (steps) => {
    for (const s of steps || []) {
      const key = s.title;
      const cur = stepAgg.get(key) || { totalMs: 0, count: 0, maxMs: 0 };
      cur.totalMs += s.duration ?? 0;
      cur.count += 1;
      cur.maxMs = Math.max(cur.maxMs, s.duration ?? 0);
      stepAgg.set(key, cur);
      if (s.steps) walkSteps(s.steps);
    }
  };
  for (const t of results) walkSteps(t.steps);
  const slowSteps = [...stepAgg.entries()]
    .map(([title, a]) => ({ step: title, ...a, avgMs: Math.round(a.totalMs / a.count) }))
    .sort((x, y) => y.totalMs - x.totalMs)
    .slice(0, top);

  // Per-test duration trend vs history — works with a SINGLE eligible prior
  // run; archives of the current run itself are excluded from the candidates.
  const history = await loadHistoryRuns(dir, 10);
  const currentTs = report.run?.timestamp || null;
  const eligible = currentTs ? history.filter((h) => h.timestamp !== currentTs) : history;
  const trendWatch = [];
  if (eligible.length >= 1) {
    const prev = eligible[eligible.length - 1];
    for (const t of results) {
      const before = prev.statusByName.get(testKey(t));
      const beforeMs = before?.duration ?? null;
      if (beforeMs && t.duration && beforeMs > 0) {
        const changePct = Math.round(((t.duration - beforeMs) / beforeMs) * 100);
        if (Math.abs(changePct) >= 25) {
          trendWatch.push({ name: t.name, previousMs: beforeMs, currentMs: t.duration, changePct });
        }
      }
    }
    trendWatch.sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct));
  }

  return {
    totalTestTimeMs: totalRunMs,
    avgTestMs: results.length ? Math.round(totalRunMs / results.length) : 0,
    retryWastedMs: retryWasteMs,
    slowestTests: slowest,
    slowestSteps: slowSteps,
    durationTrendWatch: trendWatch.slice(0, top),
    hint:
      retryWasteMs > 60000
        ? `Retries burned over a minute of CI time — see slowestTests and retryWastedMs.`
        : undefined,
  };
}

async function toolGetBrief(args) {
  const fmt = args?.format === "md" || args?.format === "markdown" || args?.format == null
    ? "markdown" : args?.format;
  // One snapshot for the whole brief: pass the report loaded here into the
  // group/comparison helpers so the headline and the sections always describe
  // the same generation of the report file (standalone tool calls still reload).
  const { dir, report } = await readReport();
  const results = report.results;
  const counts = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
  for (const t of results) counts[effectiveStatus(t)] = (counts[effectiveStatus(t)] || 0) + 1;
  const total = results.length;
  const passRate = total ? Math.round(((counts.passed + counts.flaky) / total) * 1000) / 10 : 0;

  const lines = [];
  lines.push(`# Playwright Pulse — Run Brief`);
  lines.push(`**${new Date(report.run?.timestamp || Date.now()).toLocaleString()}**`);
  lines.push("");
  lines.push(`**Result:** ${counts.passed + counts.flaky}/${total} passing (${passRate}%)`);
  lines.push(`${counts.passed} passed · ${counts.failed} failed · ${counts.skipped} skipped · ${counts.flaky} flaky`);
  lines.push(`Duration: ${fmtDuration(report.run?.duration)}`);
  lines.push("");
  if (counts.failed > 0) {
    const groups = await toolGetFailureGroups({ report });
    lines.push(`## Failure summary`);
    lines.push(`${groups.totalFailures} failure(s) across ${groups.uniqueCauses} unique root cause(s):`);
    for (const g of groups.groups.slice(0, 5)) {
      lines.push(`- \`${g.signature}\` — ${g.count} test(s): ${g.testIds.slice(0, 4).join(", ")}${g.count > 4 ? ", …" : ""}`);
      if (g.playbookHint) lines.push(`  ↳ ${g.playbookHint}`);
    }
    lines.push("");
  }
  // Owner routing: CODEOWNERS last-match-wins on the spec file. Failed tests
  // grouped per owner so PR comments/step summaries can @-mention directly.
  const failedRows = report.results.filter((t) => effectiveStatus(t) === "failed");
  if (failedRows.length) {
    const byOwner = new Map();
    for (const t of failedRows) {
      const owners = await resolveOwners(dir, t);
      const key = owners ? owners.join(" ") : "(unowned)";
      if (!byOwner.has(key)) byOwner.set(key, []);
      byOwner.get(key).push(t.name || t.id);
    }
    if (byOwner.size) {
      lines.push(`## Failure owners`);
      for (const [owner, tests] of byOwner) {
        lines.push(`- ${owner}: ${tests.length} broken — ${tests.slice(0, 3).join(", ")}${tests.length > 3 ? ", …" : ""}`);
      }
      lines.push("");
    }
  }
  // What-changed runs even on a green run — a recovery (baseline failed,
  // current passes) is exactly what a green-run brief should celebrate.
  const cmp = await toolCompareRuns({ _report: report, _dir: dir, args: {} });
  if (cmp && !cmp.error) {
    lines.push(`## What changed vs last run`);
    if (cmp.newlyBroken.length) {
      lines.push(`**Newly broken (${cmp.newlyBroken.length}):** ${cmp.newlyBroken.slice(0, 6).join(", ")}`);
    }
    if (cmp.fixed.length) {
      lines.push(`**Fixed since last run (${cmp.fixed.length}):** ${cmp.fixed.slice(0, 6).join(", ")}`);
    }
    if (cmp.stillBroken.length) {
      lines.push(`**Still broken (${cmp.stillBroken.length}):** ${cmp.stillBroken.slice(0, 6).join(", ")}`);
    }
    lines.push("");
  }
  lines.push(`## Suggested next steps`);
  lines.push(counts.failed
    ? `1. Triage the top failure group above (pulse_get_test on any listed id for full detail)\n2. Use pulse_diagnose on the largest group's first test for retry/history/trace evidence\n3. Re-run with \`npx playwright test <file> --grep "<name>"\` to reproduce locally`
    : `1. All green — consider archiving this run (generate-trend) and keeping an eye on durationTrendWatch via pulse_get_performance`);

  const markdown = lines.join("\n");
  if (fmt !== "markdown") {
    return {
      format: fmt,
      text: renderBrief(markdown, fmt),
      hint: "Rendered from the same markdown brief — one formatter, three skins.",
    };
  }
  return {
    format: "markdown",
    text: markdown,
    hint: "Ready to paste into Slack/email. Data is compacted for human reading; use the raw tools for deeper detail.",
  };
}

function renderBrief(md, format) {
  if (format === "md" || !format || format === "markdown") return md;
  if (format === "slack") {
    // mrkdwn: headings → bold lines, backtick code is native, keep lists.
    return md
      .replace(/^# (.+)$/gm, "*$1*")
      .replace(/^## (.+)$/gm, "*$1*");
  }
  if (format === "html") {
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const body = md.split("\n").map((line) => {
      const inline = (t) => esc(t)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      if (line.startsWith("# ")) return `<h1>${inline(line.slice(2))}</h1>`;
      if (line.startsWith("## ")) return `<h2>${inline(line.slice(3))}</h2>`;
      if (/^- /m.test(line)) return `<li>${inline(line.slice(2))}</li>`;
      if (!line.trim()) return "";
      return `<p>${inline(line)}</p>`;
    }).join("\n");
    return `<!doctype html>\n<html><body>\n${body}\n</body></html>`;
  }
  throw new Error(`Unknown brief format "${format}" (md|html|slack)`);
}

// ============================================================
// Reusable brief emission (CLI --step-summary + MCP share this)
// ============================================================
export async function buildBriefMarkdown(dirOverride) {
  // Same one-snapshot contract as the MCP toolGetBrief: everything describes
  // the same generation of the report file.
  const reportDir = dirOverride ? path.resolve(dirOverride) : null;
  if (reportDir) {
    // Same contract as the MCP tool paths: an explicit directory never loses
    // the configured outputFile (playwright.config), so the notifier reads the
    // same results.json the gate/report tools read.
    reportDirSetTo(reportDir);
    await resolveReportFile();
  }
  return await toolGetBrief({});
}

/** Standup brief as plain markdown lines, exported for the CLI emitters
 *  (--step-summary, PR comment) so all surfaces share ONE formatter. */
export async function briefTextForCli(dirOverride) {
  const brief = await buildBriefMarkdown(dirOverride);
  return brief.text;
}

/**
 * Quarantine readiness: for every test identity, compute the CURRENT trailing
 * streak of bad outcomes (failed|flaky) across the archived window. A streak
 * >= minRuns is a quarantine candidate — the flake is not a one-off.
 * Uses loadHistoryRuns (same merged-execution logic the trends tool trusts).
 */
export async function quarantineReadiness(dirOverride, { minRuns = 2, window = 10 } = {}) {
  // readReport() resolves and CAPTURES the process-configured dir as a side
  // effect. Apply the explicit override FIRST so loadHistoryRuns reads the
  // override directory, not the ambient one.
  // An explicit dirOverride wins over the ambient env/config resolution —
  // resolveReportDir would otherwise re-assign from PULSE_REPORT_DIR. Save the
  // ambient dir, run against the override, restore afterwards.
  // Scoped override beats the ambient env/config chain for the duration of
  // this call (report path + history dir both resolve under it).
  let dir, report;
  if (dirOverride) {
    dirScopeOverride = dirOverride;
    try {
      ({ dir, report } = await readReport());
    } finally {
      dirScopeOverride = null;
      resolvePromise = null;
      cache = { key: "", data: null };
    }
  } else {
    ({ dir, report } = await readReport());
  }
  const perRun = await loadHistoryRuns(dir, window);
  // oldest → newest; trailing streak per identity:
  const streak = new Map(); // identity -> { badStreak, lastGood: ts|null, sampleName }
  for (const r of perRun) {
    for (const [key, raw] of r.statusByName) {
      // Quarantine-specific classification: a recovered flake (outcome flaky,
      // final_status passed) is NOT a green run — it burned an attempt. Check
      // the flaky outcome before the last-run-wins final status. A skipped
      const isFlakyAttempt = raw?.outcome === "flaky" || raw?.status === "flaky";
      const status = isFlakyAttempt ? "flaky" : effectiveStatus(raw);
      const rec = streak.get(key) || { badStreak: 0, lastGood: null, sampleName: key.split(/\s+\[/)[0] };
      if (status === "failed" || status === "flaky") rec.badStreak++;
      else if (status === "passed") { rec.badStreak = 0; rec.lastGood = r.timestamp; }
      else if (status === "skipped") rec.badStreak = 0; // skipped = streak break
      streak.set(key, rec);
    }
  }
  const candidates = [...streak.entries()]
    .filter(([, rec]) => rec.badStreak >= minRuns)
    .map(([key, rec]) => ({
      identity: key,
      name: rec.sampleName,
      consecutiveBadRuns: rec.badStreak,
      lastPassed: rec.lastGood,
    }))
    .sort((a, b) => b.consecutiveBadRuns - a.consecutiveBadRuns);
  return {
    windowRuns: perRun.length,
    minRuns,
    candidates,
    count: candidates.length,
    hint: candidates.length
      ? `These test(s) misbehaved in ${minRuns}+ consecutive archived runs — candidates for test.fixme quarantine while triaging.`
      : "No identity crossed the quarantine threshold in this window.",
  };
}

// ============================================================
// Tool registry (name, description, inputSchema, handler)
// ============================================================

const TOOLS = [
  {
    name: "pulse_get_summary",
    description:
      "Get the top-level summary of the latest Playwright Pulse test run: totals, pass rate, duration, browsers, environments, and how many historical runs are available. Start here before anything else.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: toolGetSummary,
  },
  {
    name: "pulse_list_tests",
    description:
      "List tests from the Pulse report as compact rows (id, name, file, status, duration, retries). Filter by status (passed|failed|skipped|flaky), file substring, name substring, or browser. Paginated with limit/offset.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["passed", "failed", "skipped", "flaky"] },
        file: { type: "string", description: "Substring match against the spec file path" },
        name: { type: "string", description: "Case-insensitive substring match against test name/suite" },
        browser: { type: "string", description: "Substring match, e.g. chromium" },
        limit: { type: "number", description: "Max rows to return (default 50, cap 200)" },
        offset: { type: "number", description: "Pagination offset (default 0)" },
      },
      additionalProperties: false,
    },
    handler: toolListTests,
  },
  {
    name: "pulse_get_test",
    description:
      "Get full detail for one test: error, stack trace, code snippet, step timeline, stdout/stderr, retry history, severity, and attachment counts. Identify the test by id (preferred) or name substring.",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string", description: "Test id from pulse_list_tests" },
        testName: { type: "string", description: "Exact or unique-substring test name" },
      },
      additionalProperties: false,
    },
    handler: toolGetTest,
  },
  {
    name: "pulse_get_failure_groups",
    description:
      "Cluster all failed tests by normalized error signature so you can see how many unique root causes a run has (e.g. 12 failures = 3 causes). Returns groups with counts, signatures, and member test ids.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: toolGetFailureGroups,
  },
  {
    name: "pulse_get_attachment",
    description:
      "List a test's attachments (screenshots, videos, trace, other files) with resolved absolute paths. With kind='screenshot' and includeImage=true, returns the chosen screenshot as an image content block (large images are auto-compressed).",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string" },
        testName: { type: "string" },
        kind: { type: "string", enum: ["screenshot", "video", "trace", "file"], description: "Attachment category (default screenshot)" },
        index: { type: "number", description: "Which screenshot to attach as an image (default 0)" },
        includeImage: { type: "boolean", description: "Attach the screenshot image itself (screenshots only)" },
      },
      additionalProperties: false,
    },
    handler: toolGetAttachment,
  },
  {
    name: "pulse_get_trace",
    description:
      "Locate the Playwright trace zip for a test (or all tests with traces) and return the absolute path plus the 'npx playwright show-trace' command to open it. Traces contain the full DOM snapshot timeline.",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string" },
        testName: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: toolGetTrace,
  },
  {
    name: "pulse_get_trends",
    description:
      "Analyze historical runs (from the report's history/ directory): pass-rate trend over the last N runs, consistently flaky tests, tests newly broken in the latest run vs the previous one, plus failure-share anomaly detection (z-score) and optional group-by (project/browser) slicing of the current run.",
    inputSchema: {
      type: "object",
      properties: {
        runs: { type: "number", description: "How many recent runs to analyze (default 10, cap 15)" },
        groupBy: { type: "string", enum: ["project", "browser"], description: "Slice the current run by playwright project (suiteName) or browser" },
      },
      additionalProperties: false,
    },
    handler: toolGetTrends,
  },
  {
    name: "pulse_predict",
    description:
      "Extrapolate the pass-rate trend across the archived history window (least-squares fit) and report whether/when a pass-rate floor would be breached at the current pace. Verdicts: improving / degrading / flat; flat data yields no projection. Naive math on existing archives — no ML.",
    inputSchema: {
      type: "object",
      properties: {
        runs: { type: "number", description: "History window length (default 10, 3–15)" },
        passRateFloor: { type: "number", description: "Policy floor in % (e.g. 90). Omit for direction-only verdict." },
      },
      additionalProperties: false,
    },
    handler: toolPredict,
  },
  {
    name: "pulse_inspect_trace",
    description:
      "Open the Playwright trace.zip for a test and extract a bounded action timeline from INSIDE the trace — up to the first N accepted actions (selector, duration, source line; traceDepth, default 30, cap 200) plus up to 5 failing actions with truncated errors. attempt='final' (default, the outcome-determining attempt) or 'retry-N'; unavailable attempts return an error listing what exists. No other reporter reads inside traces for agents.",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string", description: "Test id from pulse_list_tests" },
        testName: { type: "string", description: "Exact or unique-substring test name" },
        attempt: { type: "string", description: "Which recorded attempt to inspect: 'final' (default) or 'retry-1', 'retry-2', … as listed in attemptsAvailable" },
        traceDepth: { type: "number", description: "Max timeline actions returned (default 30, cap 200)" },
      },
      additionalProperties: false,
    },
    handler: toolInspectTrace,
  },
  {
    name: "pulse_diagnose",
    description:
      "One-call triage package for a failed test: report error evidence, whether the error drifted across retries (flake indicator), how often this failure signature recurred across history runs, and trace evidence — everything an agent needs to recommend a fix.",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string", description: "Test id from pulse_list_tests" },
        testName: { type: "string", description: "Exact or unique-substring test name" },
      },
      additionalProperties: false,
    },
    handler: toolDiagnose,
  },
  {
    name: "pulse_compare_runs",
    description:
      "What changed since the last run: newly broken tests, tests fixed since the baseline, still-broken list, and other status changes. Baseline defaults to the most recent history run; pass baselineTimestamp to compare against any earlier run.",
    inputSchema: {
      type: "object",
      properties: {
        baselineTimestamp: { type: "string", description: "History run timestamp to compare against (default: most recent)" },
      },
      additionalProperties: false,
    },
    handler: toolCompareRuns,
  },
  {
    name: "pulse_get_performance",
    description:
      "Performance lens on the run: slowest tests, slowest aggregated steps, CI time wasted on retries, and per-test duration trend vs the previous run (e.g. 'login got 67% slower').",
    inputSchema: {
      type: "object",
      properties: {
        top: { type: "number", description: "How many entries per list (default 10, cap 25)" },
      },
      additionalProperties: false,
    },
    handler: toolGetPerformance,
  },
  {
    name: "pulse_get_brief",
    description:
      "A ready-to-paste standup brief of the whole run: headline numbers, failure groups with root-cause signatures, what changed vs the last run, failure owners (CODEOWNERS), and suggested next steps. For humans (Slack/email), not for further analysis. format: markdown (default) | slack (mrkdwn) | html.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["md", "markdown", "slack", "html"], description: "Rendering skin (default markdown)" },
      },
      additionalProperties: false,
    },
    handler: toolGetBrief,
  },
];

// ============================================================
// MCP JSON-RPC protocol (stdio, newline-delimited)
// ============================================================

// Request-scoped response writers (HTTP): AsyncLocalStorage keeps each
// concurrent request's sink separate — the module-level stdio writers stay
// the default; per-request sinks are bound via requestScope (CR 1845, no
// global captureWriters race).
const requestScope = new AsyncLocalStorage();

function jsonResponse(id, result) {
  (requestScope.getStore()?.json ?? jsonResponseStdio)(id, result);
}

function jsonResponseStdio(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function errorResponse(id, code, message) {
  (requestScope.getStore()?.err ?? errorResponseStdio)(id, code, message);
}

function errorResponseStdio(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

// Streamable-HTTP: replies captured per-request instead of written to stdout.
/** Run `fn` inside an ALS context whose jsonResponse/errorResponse target the
 *  per-request sink. Reentrancy-safe: nested scopes shadow their parents. */
function withRequestSink(sink, fn) {
  const outer = requestScope.getStore();
  const ctx = {
    json: (id, result) => sink.push({ jsonrpc: "2.0", id, result }),
    err: (id, code, message) => sink.push({ jsonrpc: "2.0", id, error: { code, message } }),
  };
  return requestScope.run(
    outer ? { ...outer, ...ctx } : ctx,
    fn
  );
}

function captureWriters(sink) {
  const outer = requestScope.getStore();
  const restore = () => null;
  void outer; void sink; void restore;
  throw new Error("captureWriters removed: use withRequestSink");
}

function textResult(id, obj, isError = false) {
  const payload = { content: [{ type: "text", text: JSON.stringify(obj) }] };
  if (isError) payload.isError = true;
  jsonResponse(id, payload);
}

function jsonResource(id, uri, obj) {
  jsonResponse(id, {
    contents: [
      { uri, mimeType: "application/json", text: JSON.stringify(obj, null, 2) },
    ],
  });
}

function textResource(id, uri, text) {
  jsonResponse(id, {
    contents: [{ uri, mimeType: "text/plain", text }],
  });
}

function imageResult(id, textObj, imageBlock, isError = false) {
  const payload = {
    content: [
      { type: "text", text: JSON.stringify(textObj) },
      imageBlock,
    ],
  };
  if (isError) payload.isError = true;
  jsonResponse(id, payload);
}

async function handleToolsCall(id, params) {
  const name = params?.name;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    errorResponse(id, -32602, `Unknown tool "${name}". Available: ${TOOLS.map((t) => t.name).join(", ")}`);
    return;
  }
  let args = params?.arguments ?? {};
  // Advertised schema is the contract: reject keys the tool does not declare
  // (blocks external callers from injecting internal snapshot branches like
  // _report/_dir or a fake args envelope).
  const schemaProps = tool.inputSchema?.properties || {};
  const unknown = Object.keys(args).filter((k) => !(k in schemaProps));
  if (unknown.length > 0) {
    errorResponse(id, -32602, `Invalid arguments for "${name}": unknown property(ies) ${unknown.join(", ")}.`);
    return;
  }
  try {
    const result = await tool.handler(args);
    if (result && result.error !== undefined && result.error !== null) {
      // Handler-reported logical error: still a valid tool result per MCP
      textResult(id, result, true);
      return;
    }
    // Extract the image block stashed by the attachment tool (if any)
    const { _imageBlock, ...resultText } = result || {};
    if (_imageBlock) {
      imageResult(id, resultText, _imageBlock);
      return;
    }
    textResult(id, result);
  } catch (e) {
    textResult(id, { error: `Tool "${name}" failed: ${e.message}` }, true);
  }
}

const PROMPTS = [
  {
    name: "pulse-analyze-failures",
    description: "Full failure triage workflow: summary → failure groups → diagnose the biggest group → recommended fixes.",
    arguments: [
      { name: "focus", description: "Optional: a test name or file substring to focus on", required: false },
    ],
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Analyze my Playwright Pulse test run.

1. Call pulse_get_summary for the overall picture.
2. Call pulse_get_failure_groups to cluster the failures by root cause.
3. For the largest failure group, call pulse_diagnose on its first test id${"{{focus}}"} — assemble the evidence (error, retry drift, cross-run recurrence, trace).
4. Recommend a concrete fix for each unique root cause, referencing source lines where available. If {{focus}} is given, prioritize tests matching it.`,
        },
      },
    ],
  },
  {
    name: "pulse-standup-brief",
    description: "One-call standup brief of the latest run, ready to paste into Slack/email.",
    arguments: [],
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Give me the standup brief for my latest Playwright Pulse run. Call pulse_get_brief and return its markdown text verbatim (it's already formatted for humans).",
        },
      },
    ],
  },
  {
    name: "pulse-fix-plan",
    description: "A prioritized fix plan for the current run: group by root cause, cross-reference history recurrence, produce an ordered action list.",
    arguments: [
      { name: "hours", description: "Optional: time budget in hours for the fix session", required: false },
    ],
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Build a prioritized fix plan for my failing Playwright tests.

1. Call pulse_get_failure_groups to get the unique root causes.
2. Call pulse_diagnose on a representative test from each group for recurrence and severity.
3. Produce an ordered fix plan: highest-impact groups first (count × recurrence), with the concrete first debugging step for each${"{{hours}}"}. If {{hours}} is given, fit the plan to that time budget.`,
        },
      },
    ],
  },
];

const METHOD_TABLE = {
  async initialize(id, params) {
    // Negotiate: match the client's requested version against what we support;
    // an unsupported request gets the default rather than being echoed.
    const requested = params?.protocolVersion;
    const supported = new Set([DEFAULT_PROTOCOL_VERSION, "2025-03-26", "2024-11-05"]);
    const negotiated =
      requested && supported.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
    jsonResponse(id, {
      protocolVersion: negotiated,
      capabilities: {
        tools: { listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions:
        "Read-only analysis of Playwright Pulse test reports. Typical flow: pulse_get_summary → pulse_get_failure_groups → pulse_get_test → pulse_get_attachment (includeImage) / pulse_get_trace → pulse_get_trends.",
    });
  },
  async ping(id) {
    jsonResponse(id, {});
  },
  async "tools/list"(id) {
    jsonResponse(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    });
  },
  async "resources/list"(id) {
    // Read-only resource surface over the same data the tools serve — agents
    // that prefer pull-style context can subscribe/refresh via resources.
    const resources = [
      {
        uri: "pulse://summary/latest",
        name: "Latest run summary",
        description: "Totals, pass rate, duration, flake for the newest Pulse run.",
        mimeType: "application/json",
      },
      {
        uri: "pulse://runs/latest",
        name: "Newest archived run",
        description: "The newest trend archive's run record — what a runs/latest subscription points at.",
        mimeType: "application/json",
      },
      {
        uri: "pulse://trends/recent",
        name: "Recent runs trend (last 10)",
        description: "Per-run pass rates, stability score, flaky identities — the pulse_get_trends view.",
        mimeType: "application/json",
      },
      {
        uri: "pulse://report/current",
        name: "Current Pulse report (raw)",
        description: "The full playwright-pulse-report.json as-is.",
        mimeType: "application/json",
      },
    ];
    // trace resources are per-test templates; list the ones this report has.
    try {
      const { report } = await readReport();
      for (const t of (report?.results || []).slice(0, 20)) {
        if (t.tracePath) {
          // IDs embed the project name verbatim; encode so the reader's
          // decodeURIComponent recovers it (a literal % in an id would 500).
          resources.push({
            uri: `pulse://trace/${encodeURIComponent(t.id)}`,
            name: `Trace: ${t.name}`.slice(0, 80),
            description: "Bounded trace timeline for this test.",
            mimeType: "application/json",
          });
        }
      }
    } catch { /* no report — list just the three statics */ }
    jsonResponse(id, { resources });
  },
  async "resources/read"(id, params) {
    const uri = params?.uri;
    try {
      if (uri === "pulse://summary/latest") {
        const tool = TOOLS.find((t) => t.name === "pulse_get_summary");
        const data = await tool.handler({});
        return jsonResource(id, uri, data);
      }
      if (uri === "pulse://runs/latest") {
        // The newest archive from the report dir's history (real read, no cache).
        const { dir: latestDir } = await readReport();
        const historyDir = process.env.PULSE_HISTORY_DIR
          ? path.resolve(process.env.PULSE_HISTORY_DIR)
          : path.join(latestDir, "history");
        const files = (await fs.readdir(historyDir))
          .filter((f) => f.startsWith("trend-") && f.endsWith(".json"))
          .sort((a, b) => parseInt(b.slice(6), 10) - parseInt(a.slice(6), 10));
        if (files.length === 0) {
          return errorResponse(id, -32002, "No trend archives yet — run npx generate-trend first.");
        }
        const data = JSON.parse(await fs.readFile(path.join(historyDir, files[0]), "utf-8"));
        return jsonResource(id, uri, data);
      }
      if (uri === "pulse://trends/recent") {
        const tool = TOOLS.find((t) => t.name === "pulse_get_trends");
        const data = await tool.handler({ runs: 10 });
        return jsonResource(id, uri, data);
      }
      if (uri.startsWith("pulse://trace/")) {
        const testId = decodeURIComponent(uri.slice("pulse://trace/".length));
        const tool = TOOLS.find((t) => t.name === "pulse_inspect_trace");
        const data = await tool.handler({ testId });
        if (data.error) return textResource(id, uri, `Trace unavailable: ${data.error}`);
        return jsonResource(id, uri, data);
      }
      if (uri === "pulse://report/current") {
        const { dir, report } = await readReport();
        if (!report) {
          return textResource(id, uri, "No Pulse report found. Run generate-report first.");
        }
        return jsonResource(id, uri, report);
      }
      errorResponse(id, -32602, `Unknown resource: ${uri}. Available: pulse://summary/latest, pulse://runs/latest, pulse://trends/recent, pulse://report/current`);
    } catch (e) {
      errorResponse(id, -32603, `Resource read failed: ${e.message}`);
    }
  },
  async "resources/templates/list"(id) {
    jsonResponse(id, { resourceTemplates: [] });
  },
  async "prompts/list"(id) {
    jsonResponse(id, {
      prompts: PROMPTS.map(({ name, description, arguments: args }) => ({
        name,
        description,
        ...(args?.length ? { arguments: args } : {}),
      })),
    });
  },
  async "prompts/get"(id, params) {
    const prompt = PROMPTS.find((p) => p.name === params?.name);
    if (!prompt) {
      errorResponse(id, -32602, `Unknown prompt "${params?.name}". Available: ${PROMPTS.map((p) => p.name).join(", ")}`);
      return;
    }
    const argValues = params?.arguments ?? {};
    for (const a of prompt.arguments || []) {
      if (a.required && !argValues[a.name]) {
        errorResponse(id, -32602, `Prompt "${prompt.name}" requires argument "${a.name}"`);
        return;
      }
    }
    const messages = prompt.messages.map((m) => ({
      role: m.role,
      content: {
        ...m.content,
        text: m.content.text.replace(/\{\{(\w+)\}\}/g, (_, k) => argValues[k] ?? ""),
      },
    }));
    jsonResponse(id, {
      description: prompt.description,
      messages,
    });
  },
};

async function handleMessage(msg) {
  const { jsonrpc, id, method, params } = msg;

  if (method === "notifications/initialized" || (method && method.startsWith("notifications/"))) {
    debug(`notification: ${method}`);
    return;
  }

  if (id === undefined || id === null) {
    debug(`ignoring id-less non-notification: ${method}`);
    return;
  }

  if (method === "tools/call") {
    await handleToolsCall(id, params);
    return;
  }

  const handler = METHOD_TABLE[method];
  if (handler) {
    try {
      await handler(id, params);
    } catch (e) {
      errorResponse(id, -32603, `Internal error in ${method}: ${e.message}`);
    }
    return;
  }

  errorResponse(id, -32601, `Method not found: ${method}`);
}

// ============================================================
// Streamable-HTTP transport (zero-dep; stdio stays the default)
// ============================================================

const HTTP_SESSIONS = new Map(); // sessionId -> { createdAt, lastSeen }
const SESSION_TTL_MS = 30 * 60 * 1000;

// Periodic sweep so abandoned-but-never-DELETEd sessions can't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of HTTP_SESSIONS) {
    if (now - v.lastSeen > SESSION_TTL_MS) HTTP_SESSIONS.delete(k);
  }
}, 60 * 1000).unref();

async function startHttpServer(port) {
  // Deliberate plaintext LOOPBACK-only transport: server.listen() below binds
  // 127.0.0.1 exclusively, so traffic never leaves the machine; TLS here would
  // break every local MCP client that speaks plain http to 127.0.0.1.
  // snyk:ignore=javascript/HttpToHttps: loopback-only bind (127.0.0.1) below; local MCP transport by design, remote exposure prevented by the bind rather than TLS
  const server = http.createServer((req, res) => {
    // MCP clients may run in browsers; keep CORS permissive, verbs explicit.
    // 1848: browser-origin validation — a browser page reaching this endpoint
    // is the CSRF surface; native clients send no Origin and stay allowed.
    const origin = req.headers.origin;
    const allowedRaw = process.env.PULSE_MCP_ALLOWED_ORIGINS || "";
    const allowed = new Set(allowedRaw.split(",").map((x) => x.trim()).filter(Boolean));
    const isLocalhostOrigin = !!origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
    const originAllowed = !origin || isLocalhostOrigin || allowed.has(origin);
    if (!originAllowed) {
      res.writeHead(403).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Origin not allowed. Set PULSE_MCP_ALLOWED_ORIGINS to trust this origin." } }));
      return;
    }
    const corsOrigin = origin && originAllowed && origin !== "null" ? origin : (allowedRaw || "*");
    res.setHeader("Access-Control-Allow-Origin", corsOrigin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    // 1852: MCP-Protocol-Version is required on subsequent requests; preflight
    // must allow it or browser clients with valid sessions fail CORS.
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization");

    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const sid = req.headers["mcp-session-id"];
    if (sid && HTTP_SESSIONS.has(sid)) HTTP_SESSIONS.get(sid).lastSeen = Date.now();

    if (req.method === "POST") {
      let body = "";
      let tooBig = false;
      req.on("data", (c) => {
        body += c;
        if (body.length > 4 * 1024 * 1024) {
          tooBig = true;
          res.writeHead(413).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Request too large" } }));
          req.destroy();
        }
      });
      req.on("end", async () => {
        if (tooBig) return;
        res.setHeader("Content-Type", "application/json");
        let msgs;
        let wasBatch = false;
        try {
          msgs = JSON.parse(body);
          wasBatch = Array.isArray(msgs);
          msgs = wasBatch ? msgs : [msgs];
        } catch {
          res.writeHead(400).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
          return;
        }
        const isInit = msgs.some((m) => m?.method === "initialize");
        if (isInit) {
          const id = crypto.randomUUID();
          HTTP_SESSIONS.set(id, { createdAt: Date.now(), lastSeen: Date.now() });
          res.setHeader("Mcp-Session-Id", id);
        } else if (!HTTP_SESSIONS.has(sid)) {
          // Unknown/expired session on a non-initialize call: spec-shaped reject.
          res.writeHead(404).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session expired or unknown. Re-initialize." } }));
          return;
        }
        // Per-message sinks inside one ALS scope: concurrent requests never
        // share writer state (1845). Notifications (no response object) yield
        // no sink entry; a single notification gets 202 with no body (1856).
        const sinks = msgs.map(() => []);
        await Promise.all(msgs.map((m, i) =>
          withRequestSink(sinks[i], () => handleMessage(m)).catch((e) => {
            process.stderr.write(`[pulse-mcp] http handler error: ${e.stack}\n`);
          })
        ));
        if (wasBatch) {
          res.writeHead(200);
          // Batch-in/batch-out stays FLAT: responses are order-preserved and
          // notifications contribute nothing (per-message sinks, concatenated).
          res.end(JSON.stringify(sinks.flat()));
        } else {
          const sink = sinks[0];
          const isNotification = msgs[0]?.id === undefined || msgs[0]?.id === null;
          const gotResponse = sink.length > 0;
          if (!gotResponse && isNotification) {
            res.writeHead(202).end(); // accepted, nothing to return (1856)
          } else {
            res.writeHead(gotResponse ? 200 : 202);
            res.end(gotResponse ? JSON.stringify(sink[0]) : "");
          }
        }
      });
      return;
    }

    if (req.method === "GET") {
      // SSE keep-alive stream (server → client channel; pings keep proxies open).
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": pulse-mcp stream open\n\n");
      const ping = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), 15000);
      req.on("close", () => clearInterval(ping));
      return;
    }

    if (req.method === "DELETE") {
      if (sid && HTTP_SESSIONS.has(sid)) HTTP_SESSIONS.delete(sid);
      res.writeHead(202).end();
      return;
    }

    res.writeHead(405).end(JSON.stringify({ error: "Method not allowed" }));
  });

  // Subscriptions: SSE clients (GET /mcp) get a notification whenever a new
  // trend archive lands. Poll mtimes cheaply; state is dir-size keyed.
  const sseClients = new Set();
  server.on("request", (req, res) => {
    if (req.method === "GET" && (req.url === "/mcp" || req.url?.startsWith("/mcp?"))) sseClients.add(res);
    res.on("close", () => sseClients.delete(res));
  });
  // Identity = file→mtime map: detects ADDITIONS *and* REPLACEMENTS (retention
  // keeps 15 — count-based watching goes blind once pruning starts) (1869).
  // Same directory contract as reads: PULSE_HISTORY_DIR steers the watcher
  // wherever the archives actually live, so subscribers never miss updates
  // when the baseline sits outside the report dir (2411).
  let lastSnapshot = null;
  const watchDir = process.env.PULSE_HISTORY_DIR
    ? path.resolve(process.env.PULSE_HISTORY_DIR)
    : path.join(reportDir || process.cwd(), "history");
  const watcher = setInterval(async () => {
    try {
      const files = (await fs.readdir(watchDir)).filter((f) => f.startsWith("trend-") && f.endsWith(".json"));
      const snapshot = new Map();
      for (const f of files) {
        try {
          const st = await fs.stat(path.join(watchDir, f));
          snapshot.set(f, `${st.mtimeMs}:${st.size}`);
        } catch { /* raced a delete */ }
      }
      if (lastSnapshot) {
        const changed =
          snapshot.size !== lastSnapshot.size ||
          [...snapshot].some(([f, id]) => lastSnapshot.get(f) !== id);
        if (changed) {
          // Spec method name is notifications/resources/updated (1871).
          for (const res of sseClients) {
            try {
              res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: "pulse://runs/latest" } })}\n\n`);
            } catch { /* client vanished; close handler cleans up */ }
          }
        }
      }
      lastSnapshot = snapshot;
    } catch (e) {
      // Absent dir at startup: record an EMPTY snapshot so the first archive
      // created later is seen as a change and notified (2364) — while a dir
      // that already has archives still suppresses the first tick.
      if (e?.code === "ENOENT") {
        if (lastSnapshot && lastSnapshot.size > 0) {
          for (const res of sseClients) {
            try {
              res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: "pulse://runs/latest" } })}\n\n`);
            } catch { /* client vanished */ }
          }
        }
        lastSnapshot = new Map();
      }
    }
  }, 2000);
  watcher.unref();

  await new Promise((r) => server.listen(port, "127.0.0.1", () => r()));
  process.stderr.write(`[pulse-mcp] streamable-http listening on http://localhost:${port}/mcp\n`);
  process.stderr.write(`[pulse-mcp] POST JSON-RPC to /mcp — GET /mcp opens SSE — DELETE closes the session.\n`);
  return server;
}

// ============================================================
// CODEOWNERS (subset sufficient for routing): one rule per line, last match
// wins (GitHub semantics). Patterns are path prefixes with optional globs —
// we match on the spec_file path. @org/team and @user both kept verbatim;
// email owners supported too.
// ============================================================
const CODEOWNERS_CACHE = { path: null, rules: [], mtimeMs: 0 };

function parseCodeowners(text) {
  const rules = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // format: <pattern> @owner1 @owner2 ... (owners required)
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    rules.push({ pattern: normalizeOwnerPattern(parts[0]), owners: parts.slice(1) });
  }
  return rules; // order = file order; LAST match wins at lookup time
}

function normalizeOwnerPattern(pat) {
  // GitHub CODEOWNERS: leading "/" anchors to repo root; no leading slash =
  // matches at any depth (gitignore-style). "/dir/" form = directory.
  // The anchored flag rides along so matching can honor root anchoring (2424).
  if (pat.startsWith("/")) return { rooted: true, pat: pat.slice(1) };
  return { rooted: false, pat };
}

function ownerPatternMatches(pattern, filePath) {
  // pattern is { rooted, pat } from normalizeOwnerPattern.
  // Supported forms: exact path, dir/ (matches anything under it), and
  // single-* globs ("*.spec.js", "src/*"). Rooted patterns must match from
  // the repo root (no nested-directory false positives); unrooted patterns
  // keep gitignore-style any-depth semantics.
  const { rooted, pat } = pattern;
  const p = pat.endsWith("/") ? pat.slice(0, -1) : pat;
  if (p.includes("*")) {
    const escape = (x) => x.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    // Dir-or-file glob (`*.spec.js` file, `**/e2e` directory). "**/" matches
    // ZERO or more directory components (gitignore-style): "**/e2e" owns
    // root-level "e2e/login.spec.ts" and nested
    // "packages/cart/e2e/login.spec.ts"; "/tests/**/login.spec.ts" matches
    // "tests/login.spec.ts". Single "*" spans within one path segment, so
    // "*.spec.js" keeps rejecting "login.spec.ts" and "x.spec.js.old"
    // (CodeRabbit re-review).
    let rxSrc = "";
    for (let i = 0; i < p.length; ) {
      if (p.startsWith("**/", i)) {
        rxSrc += "(?:[^/]+/)*"; // zero or more directory components
        i += 3;
      } else if (p[i] === "*") {
        rxSrc += "[^/]*"; // spans one segment
        i += 1;
      } else {
        // accumulate a literal run up to the next wildcard
        let j = i;
        while (j < p.length && !p.startsWith("**/", j) && p[j] !== "*") j += 1;
        rxSrc += escape(p.slice(i, j));
        i = j;
      }
    }
    const rx = new RegExp("^" + rxSrc + "($|/)");
    if (rooted) return rx.test(filePath);
    // Unrooted: match the whole path, or any "/"-delimited tail of it. The
    // old fallback only checked the prefix before "*", so "*.spec.js"
    // false-matched "tests/login.spec.ts" via an empty prefix (2429).
    if (rx.test(filePath)) return true;
    let idx = filePath.indexOf("/");
    while (idx >= 0) {
      if (rx.test(filePath.slice(idx + 1))) return true;
      idx = filePath.indexOf("/", idx + 1);
    }
    return false;
  }
  if (pat.endsWith("/")) {
    return rooted
      ? filePath.startsWith(p + "/")
      : filePath.startsWith(p + "/") || filePath.includes("/" + p + "/");
  }
  // dir-or-file prefix: "src/lib" matches src/lib/x.ts and src/lib.ts
  return rooted
    ? filePath.startsWith(p)
    : filePath.startsWith(p) || filePath.includes("/" + p);
}

function ownersForFile(rules, filePath) {
  let owners = null;
  for (const r of rules) {
    if (ownerPatternMatches(r.pattern, filePath)) owners = r.owners;
  }
  return owners; // last match wins; null = no ownership
}

/** Resolve owners for a test row (cache the CODEOWNERS file per process). */
async function resolveOwners(dir, test) {
  const candidates = [
    path.join(dir, ".github", "CODEOWNERS"),
    path.resolve(dir, "..", ".github", "CODEOWNERS"),
    path.join(dir, "docs", "CODEOWNERS"),
    path.join(dir, "CODEOWNERS"),
    ".github/CODEOWNERS", // repo-root fallback when report dir != repo root
  ];
  for (const c of candidates) {
    try {
      const st = await fs.stat(c);
      if (!st.isFile()) continue;
      if (CODEOWNERS_CACHE.path !== c || CODEOWNERS_CACHE.mtimeMs !== st.mtimeMs) {
        // Parse BEFORE assigning cache identity: concurrent readers must never
        // observe a valid-looking cache with empty/stale rules (2425).
        const rules = parseCodeowners(await fs.readFile(c, "utf-8"));
        CODEOWNERS_CACHE.path = c;
        CODEOWNERS_CACHE.mtimeMs = st.mtimeMs;
        CODEOWNERS_CACHE.rules = rules;
      }
      const key = test.spec_file || test.name || "";
      const owners = ownersForFile(CODEOWNERS_CACHE.rules, key);
      if (owners) return owners;
    } catch {
      /* absent candidate — try next */
    }
  }
  return null;
}

// ============================================================
// Main loop
// ============================================================

async function main() {
  // Transport selection: stdio (default) or streamable-http (--http/--port/PULSE_MCP_HTTP_PORT).
  const wantsHttp =
    process.argv.includes("--http") ||
    process.env.PULSE_MCP_HTTP_PORT != null;
  if (wantsHttp) {
    const portIdx = process.argv.indexOf("--port");
    const portArg = portIdx >= 0 ? process.argv[portIdx + 1] : undefined;
    const port = parseInt(portArg, 10) || parseInt(process.env.PULSE_MCP_HTTP_PORT, 10) || 7860;
    // Resolve the report dir FIRST so the archive watcher binds to the real
    // history path, not cwd/history (1865).
    await resolveReportDir().catch((e) => debug(`report dir resolution deferred: ${e.message}`));
    debug(`report dir: ${reportDir}`);
    await startHttpServer(port);
    // HTTP server keeps the process alive; no stdin loop needed.
    process.on("SIGTERM", () => process.exit(0));
    process.on("SIGINT", () => process.exit(0));
    return;
  }

  // Never let stdout protocol writes crash on client disconnect
  process.stdout.on("error", (e) => {
    if (e.code === "EPIPE") process.exit(0);
  });
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));

  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  });

  // Register handlers BEFORE any await: with piped/redirected input the whole
  // stream can arrive (and 'close' fire) while an await suspends main().
  let inFlight = 0;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      debug(`unparseable line: ${trimmed.slice(0, 200)}`);
      return;
    }
    inFlight++;
    handleMessage(msg)
      .catch((e) => {
        process.stderr.write(`[pulse-mcp] unhandled error: ${e.stack}\n`);
      })
      .finally(() => {
        inFlight--;
        debug(`request complete (inFlight=${inFlight})`);
      });
  });

  rl.on("close", () => {
    debug(`stdin closed (inFlight=${inFlight}); exiting when drained`);
    const poll = setInterval(() => {
      if (inFlight === 0 && process.stdout.writableLength === 0) {
        // All requests finished AND the stdout write queue is fully flushed —
        // the last JSON-RPC frame will not be truncated by process.exit().
        clearInterval(poll);
        process.exit(0);
      }
    }, 10);
  });

  // Warm the report directory resolution so the first tools/call is fast.
  await resolveReportDir().catch((e) => debug(`report dir resolution deferred: ${e.message}`));
  debug(`report dir: ${reportDir}`);
}

// Run the MCP loop only when this file IS the entry point — importing the
// module from CLI emitters (pulse-notify/step-summary) must not start the
// stdio server or steal the consumer's stdin.
// process.argv[1] can be the node_modules/.bin SYMLINK while import.meta.url is
// the resolved target — compare both fully resolved (realpath fs) URLs.
import { realpath as realpathAsync } from "fs/promises";
async function isEntrypoint() {
  if (!process.argv[1]) return false;
  let entryPath = process.argv[1];
  try {
    entryPath = await realpathAsync(entryPath);
  } catch { /* not on disk (rare) — fall through with the raw path */ }
  if (pathToFileURL(entryPath).href === import.meta.url) return true;
  // import.meta.url is ALREADY the resolved target for ESM symlinks; still
  // realpath both sides defensively for non-symlinked direct runs.
  try {
    const selfReal = await realpathAsync(new URL(import.meta.url).pathname);
    return pathToFileURL(entryPath).href === pathToFileURL(selfReal).href;
  } catch {
    return false;
  }
}
const isMain = await isEntrypoint();
if (isMain) {
  main().catch((e) => {
    process.stderr.write(`[pulse-mcp] fatal: ${e.stack}\n`);
    process.exit(1);
  });
}
