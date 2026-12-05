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
import * as zlib from "zlib";
import { getReporterConfig } from "./config-reader.mjs";

const SERVER_NAME = "playwright-pulse-mcp";
const SERVER_VERSION = "0.3.6";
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

async function resolveReportDir() {
  if (reportDir) return reportDir;
  const fromArg = parseOutputDirArg();
  const fromEnv = process.env.PULSE_REPORT_DIR;
  if (fromArg) {
    reportDir = path.resolve(fromArg);
  } else if (fromEnv) {
    reportDir = path.resolve(fromEnv);
  } else {
    const config = await getReporterConfig(null);
    reportDir = config.outputDir;
    if (config.outputFile) reportFile = config.outputFile;
  }
  return reportDir;
}

let cache = { mtimeMs: -1, data: null };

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
  if (cache.data && stat.mtimeMs === cache.mtimeMs) {
    return { dir, report: cache.data, reportPath };
  }
  const raw = await fs.readFile(reportPath, "utf-8");
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.results)) {
    throw new Error(
      `Report at ${reportPath} does not look like a Pulse report (missing "results" array).`
    );
  }
  cache = { mtimeMs: stat.mtimeMs, data };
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

/** Resolve a report-relative path, refusing anything that escapes the report dir. */
async function safeResolve(dir, relativePath) {
  const resolved = path.resolve(dir, relativePath);
  const base = path.resolve(dir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Refusing to read outside the report directory: ${relativePath}`);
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
  const historyDir = path.join(dir, HISTORY_SUBDIR);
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
        statusByName: new Map((data.results || []).map((t) => [t.name, t])),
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

/** Parse a zip buffer into Map<entryName, Buffer>. Supports stored + deflate. */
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
  const files = new Map();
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
    const data = buf.subarray(dataStart, dataStart + compSize);
    files.set(name, method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data));
    off += 46 + nameLen + extraLen + commentLen;
  }
  if (files.size === 0) throw new Error("zip archive contains no entries");
  return files;
}

/** Read all *.trace shards from a Playwright trace.zip, merged as one event list. */
async function loadTraceEvents(dir, tracePath) {
  const abs = await safeResolve(dir, tracePath);
  if (!(await fileIfExists(abs))) return null;
  const buf = await fs.readFile(abs);
  let files;
  try {
    files = readZip(buf);
  } catch (e) {
    throw new Error(`trace at ${tracePath} could not be parsed: ${e.message}`);
  }
  const traceNames = [...files.keys()].filter((n) => n.endsWith(".trace")).sort();
  if (traceNames.length === 0) throw new Error("trace.zip contains no .trace event files");
  const events = [];
  for (const n of traceNames) {
    for (const line of files.get(n).toString("utf8").split("\n")) {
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

/** Turn raw trace events into an agent-friendly action timeline. */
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
      const isAction =
        b.method === "pw:api" || !!(b.params && (b.params.selector || b.params.url));
      if (isAction) {
        actions.push({
          action: b.title || (b.params?.url ? `Goto ${b.params.url}` : b.method),
          selector: b.params?.selector,
          url: b.params?.url,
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
    filtered = filtered.filter(
      (t) => t.status === status || t.final_status === status || effectiveStatus(t) === status
    );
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

async function toolGetFailureGroups() {
  const { report } = await readReport();
  const failures = report.results.filter((t) => effectiveStatus(t) === "failed");
  if (failures.length === 0) {
    return { totalFailures: 0, groups: [], hint: "No failures in this run." };
  }
  const groups = new Map();
  for (const t of failures) {
    const sig = normalizeSignature(t.errorMessage);
    if (!groups.has(sig)) {
      groups.set(sig, { signature: sig, count: 0, testIds: [], sampleTest: t.name });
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
    return { type: "image", data: raw.toString("base64"), mimeType: "image/png" };
  } catch (e) {
    debug(`image build failed: ${e.message}`);
    return null;
  }
}

async function toolGetTrace(args) {
  const { dir, report } = await readReport();
  const withTraces = report.results.filter((t) => t.tracePath);
  if (withTraces.length === 0) {
    return { traces: [], hint: "No traces in this report. Enable Playwright tracing (use: trace: 'on-first-retry') to get them." };
  }

  let selected = withTraces;
  if (args?.testId || args?.testName) {
    const t = findTest(report, args);
    selected = t && t.tracePath ? [t] : [];
  }

  const traces = [];
  for (const t of selected) {
    try {
      const abs = await safeResolve(dir, t.tracePath);
      const info = await fileIfExists(abs);
      traces.push({
        test: { id: t.id, name: t.name },
        path: info ? info.path : t.tracePath,
        size: info ? info.size : undefined,
        ...(info ? {} : { missing: true }),
      });
    } catch (e) {
      traces.push({ test: { id: t.id, name: t.name }, error: e.message });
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

  // Flaky: names present in >=2 runs with mixed outcomes
  const appearance = new Map(); // name -> { failed: n, ok: n, total: n }
  for (const r of perRun) {
    for (const [name, status] of r.statusByName) {
      if (!appearance.has(name)) appearance.set(name, { failed: 0, ok: 0, total: 0 });
      const a = appearance.get(name);
      a.total++;
      if (status === "failed") a.failed++;
      else a.ok++;
    }
  }
  const flakyTests = [];
  for (const [name, a] of appearance) {
    if (a.total >= 2 && a.failed > 0 && a.ok > 0) {
      flakyTests.push({ name, failedIn: a.failed, ofLastRuns: a.total });
    }
  }
  flakyTests.sort((x, y) => y.failedIn - x.failedIn);

  // Newly broken: failed in the newest run, passed in the run before it
  const newlyBroken = [];
  if (perRun.length >= 2) {
    const newest = perRun[perRun.length - 1];
    const prev = perRun[perRun.length - 2];
    for (const [name, status] of newest.statusByName) {
      if (status === "failed" && prev.statusByName.get(name) && prev.statusByName.get(name) !== "failed") {
        newlyBroken.push(name);
      }
    }
  }

  return {
    historyRuns: perRun.length,
    runs: runSummaries,
    flakyTests: flakyTests.slice(0, 20),
    newlyBrokenInLatestRun: newlyBroken.slice(0, 20),
    hint: newlyBroken.length
      ? "Some tests newly broke in the latest run — prime candidates for triage."
      : undefined,
  };
}

// ============================================================
// Phase 2 tools: deep-dive, comparison, performance, brief
// ============================================================

async function toolInspectTrace(args) {
  const { dir, report } = await readReport();
  const test = findTest(report, args || {});
  if (!test) {
    return {
      error: `No test matched id=${args?.testId ?? "?"} name=${args?.testName ?? "?"}. Use pulse_list_tests to find IDs.`,
    };
  }
  if (!test.tracePath) {
    return { error: `Test "${test.name}" has no trace. Enable Playwright tracing (use: { trace: 'on-first-retry' }) to record one.` };
  }
  let events;
  try {
    events = await loadTraceEvents(dir, test.tracePath);
  } catch (e) {
    return { error: e.message };
  }
  if (!events) {
    return { error: `Trace file not found on disk at ${test.tracePath}.` };
  }
  const summary = summarizeTrace(events);
  return {
    test: { id: test.id, name: test.name, status: effectiveStatus(test) },
    tracePath: test.tracePath,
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
  if (retries.length > 1) {
    const sigs = retries.map((r) => normalizeSignature(r.errorMessage));
    const drift = sigs.some((s) => s !== sigs[0]);
    out.retryDrift = {
      attempts: retries.length,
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
    const t = h.statusByName.get(test.name);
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
  const { dir, report } = await readReport();

  // Baseline: specified history timestamp, else the most recent history run
  let baseline = null;
  const history = await loadHistoryRuns(dir);
  if (args?.baselineTimestamp) {
    baseline = history.find((h) => h.timestamp === args.baselineTimestamp) ?? null;
  } else {
    baseline = history[history.length - 1] ?? null;
  }
  if (!baseline) {
    return {
      error: "No baseline run available. Ensure history exists (run generate-trend after a test run), or pass baselineTimestamp.",
    };
  }

  const currentNames = new Map(report.results.map((t) => [t.name, effectiveStatus(t)]));
  const newlyBroken = [];
  const fixed = [];
  const stillBroken = [];
  const statusChanged = [];

  for (const [name, cur] of currentNames) {
    const prev = baseline.statusByName.get(name)
      ? effectiveStatus(baseline.statusByName.get(name))
      : null;
    if (!prev) continue;
    if (cur === "failed" && prev !== "failed") newlyBroken.push(name);
    else if (cur !== "failed" && prev === "failed") fixed.push(name);
    else if (cur === "failed" && prev === "failed") stillBroken.push(name);
    else if (cur !== prev) statusChanged.push({ name, from: prev, to: cur });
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
  const retryWasteMs = results.reduce((s, t) => {
    const wasted = (t.retryHistory || []).reduce((r, rh) => r + (rh.duration ?? 0), 0);
    return s + wasted;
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

  // Per-test duration trend vs history
  const history = await loadHistoryRuns(dir, 10);
  const trendWatch = [];
  if (history.length >= 2) {
    const prev = history[history.length - 1];
    for (const t of results) {
      const before = prev.statusByName.get(t.name);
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
    const groups = await toolGetFailureGroups({});
    lines.push(`## Failure summary`);
    lines.push(`${groups.totalFailures} failure(s) across ${groups.uniqueCauses} unique root cause(s):`);
    for (const g of groups.groups.slice(0, 5)) {
      lines.push(`- \`${g.signature}\` — ${g.count} test(s): ${g.testIds.slice(0, 4).join(", ")}${g.count > 4 ? ", …" : ""}`);
    }
    lines.push("");
    // Newly broken for the "what changed" section
    const cmp = await toolCompareRuns({});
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
  }
  lines.push(`## Suggested next steps`);
  lines.push(counts.failed
    ? `1. Triage the top failure group above (pulse_get_test on any listed id for full detail)\n2. Use pulse_diagnose on the largest group's first test for retry/history/trace evidence\n3. Re-run with \`npx playwright test <file> --grep "<name>"\` to reproduce locally`
    : `1. All green — consider archiving this run (generate-trend) and keeping an eye on durationTrendWatch via pulse_get_performance`);

  return {
    format: "markdown",
    text: lines.join("\n"),
    hint: "Ready to paste into Slack/email. Data is compacted for human reading; use the raw tools for deeper detail.",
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
      "Analyze historical runs (from the report's history/ directory): pass-rate trend over the last N runs, consistently flaky tests, and tests newly broken in the latest run vs the previous one.",
    inputSchema: {
      type: "object",
      properties: {
        runs: { type: "number", description: "How many recent runs to analyze (default 10, cap 15)" },
      },
      additionalProperties: false,
    },
    handler: toolGetTrends,
  },
  {
    name: "pulse_inspect_trace",
    description:
      "Open the Playwright trace.zip for a test and extract the action timeline from INSIDE the trace — every action (goto, click, fill…) with selector, duration, source line, and the failing action's full error. No other reporter reads inside traces for agents.",
    inputSchema: {
      type: "object",
      properties: {
        testId: { type: "string", description: "Test id from pulse_list_tests" },
        testName: { type: "string", description: "Exact or unique-substring test name" },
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
      "A ready-to-paste markdown standup brief of the whole run: headline numbers, failure groups with root-cause signatures, what changed vs the last run, and suggested next steps. For humans (Slack/email), not for further analysis.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: toolGetBrief,
  },
];

// ============================================================
// MCP JSON-RPC protocol (stdio, newline-delimited)
// ============================================================

function jsonResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function errorResponse(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function textResult(id, obj, isError = false) {
  const payload = { content: [{ type: "text", text: JSON.stringify(obj) }] };
  if (isError) payload.isError = true;
  jsonResponse(id, payload);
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
    jsonResponse(id, {
      protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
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
    jsonResponse(id, { resources: [] });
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
// Main loop
// ============================================================

async function main() {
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
      if (inFlight === 0) {
        clearInterval(poll);
        process.exit(0);
      }
    }, 10);
  });

  // Warm the report directory resolution so the first tools/call is fast.
  await resolveReportDir().catch((e) => debug(`report dir resolution deferred: ${e.message}`));
  debug(`report dir: ${reportDir}`);
}

main().catch((e) => {
  process.stderr.write(`[pulse-mcp] fatal: ${e.stack}\n`);
  process.exit(1);
});
