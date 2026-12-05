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

  const historyDir = path.join(dir, HISTORY_SUBDIR);
  let files = [];
  try {
    files = (await fs.readdir(historyDir))
      .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
      .map((f) => parseInt(f.slice(HISTORY_FILE_PREFIX.length, -5), 10))
      .filter((ts) => !isNaN(ts))
      .sort((a, b) => a - b);
  } catch {}

  if (files.length === 0) {
    return {
      historyRuns: 0,
      hint: "No history found. Run 'npx generate-report' (or generate-trend) after a test run to archive it for trend analysis.",
    };
  }

  const perRun = []; // newest last
  for (const ts of files.slice(-runs)) {
    try {
      const data = JSON.parse(
        await fs.readFile(path.join(historyDir, `${HISTORY_FILE_PREFIX}${ts}.json`), "utf-8")
      );
      const run = data.run || {};
      perRun.push({
        timestamp: run.timestamp ?? new Date(ts).toISOString(),
        totalTests: run.totalTests ?? (data.results || []).length,
        passed: run.passed,
        failed: run.failed,
        skipped: run.skipped,
        flaky: run.flaky ?? 0,
        statusByName: new Map((data.results || []).map((t) => [t.name, effectiveStatus(t)])),
      });
    } catch (e) {
      debug(`skipping history file ${ts}: ${e.message}`);
    }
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
    jsonResponse(id, { prompts: [] });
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
