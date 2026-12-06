#!/usr/bin/env node
/**
 * End-to-end smoke test for the Pulse MCP server over real stdio.
 * Spawns `node scripts/pulse-mcp-server.mjs`, does the MCP handshake,
 * then calls every tool and validates responses.
 */
import { spawn } from "child_process";
import * as zlib from "zlib";
import { fileURLToPath } from "url";
import { StringDecoder } from "string_decoder";
import * as os from "os";
import * as path from "path";

const SERVER = fileURLToPath(new URL("../scripts/pulse-mcp-server.mjs", import.meta.url));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 1. Fresh isolated report dir with a rich fixture (unique per run)
  const { REPORT_DIR, cleanup } = await prepareFixture();

  // cwd = the fixture dir: a checkout cwd could carry a playwright.config that
  // redirects report discovery (outputFile/outputDir) and confound the fixture.
  const child = spawn("node", [SERVER, "--outputDir", REPORT_DIR], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: REPORT_DIR,
  });

  let buf = "";
  const decoder = new StringDecoder("utf8"); // UTF-8 chars split across chunks stay intact
  const responses = new Map(); // id -> response object
  const protocolViolations = []; // non-JSON bytes on stdout
  child.stdout.on("data", (chunk) => {
    buf += decoder.write(chunk);
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {
        // stdout is reserved for JSON-RPC frames — anything else is a protocol violation
        protocolViolations.push(line.slice(0, 120));
      }
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[srv] ${d}`));

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const call = async (obj, timeoutMs = 10000) => {
    send(obj);
    const start = Date.now();
    while (!responses.has(obj.id)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for id=${obj.id}`);
      await sleep(50);
    }
    return responses.get(obj.id);
  };

  let passed = 0, failed = 0;
  const check = (name, cond, extra = "") => {
    if (cond) { passed++; console.log(`  PASS ${name}`); }
    else { failed++; console.log(`  FAIL ${name} ${extra}`); }
  };
  const originalPngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

  // --- Handshake ---
  let r = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
  check("initialize returns serverInfo", r.result?.serverInfo?.name === "playwright-pulse-mcp", JSON.stringify(r).slice(0, 200));
  check("initialize has tools capability", r.result?.capabilities?.tools !== undefined);
  check("initialize advertises prompts capability", r.result?.capabilities?.prompts !== undefined, JSON.stringify(r.result?.capabilities || {}));
  check("initialize negotiates requested version", r.result?.protocolVersion === "2025-06-18", `got ${r.result?.protocolVersion}`);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  // --- tools/list ---
  r = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const toolNames = (r.result?.tools || []).map((t) => t.name);
  check("tools/list has 12 tools", toolNames.length === 12, `got ${toolNames.length}: ${toolNames.join(",")}`);
  for (const expected of ["pulse_get_summary", "pulse_list_tests", "pulse_get_test", "pulse_get_failure_groups", "pulse_get_attachment", "pulse_get_trace", "pulse_get_trends"]) {
    check(`tool present: ${expected}`, toolNames.includes(expected));
  }

  // --- summary ---
  r = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pulse_get_summary", arguments: {} } });
  const sum = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("summary: totalTests=5", sum.totalTests === 5, JSON.stringify(sum).slice(0, 300));
  check("summary: failed=2", sum.failed === 2);
  check("summary: passRate=60%", sum.passRatePercent === 60);
  check("summary: historyRunsAvailable=2", sum.historyRunsAvailable === 2);
  check("summary: hint mentions failure_groups", /failure_groups/.test(sum.hint || ""));

  // --- list_tests (filter failed) ---
  r = await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "pulse_list_tests", arguments: { status: "failed" } } });
  const lst = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("list failed: total=2", lst.total === 2, JSON.stringify(lst).slice(0, 300));
  check("list failed: ids correct", lst.tests?.map((t) => t.id).sort().join(",") === "t3,t5");

  // --- list_tests (filter by file) ---
  r = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "pulse_list_tests", arguments: { file: "auth" } } });
  const byFile = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("list by file 'auth': total=1", byFile.total === 1, JSON.stringify(byFile).slice(0, 300));

  // --- get_test ---
  r = await call({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "pulse_get_test", arguments: { testId: "t3" } } });
  const t3 = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("get_test t3: errorMessage", /TimeoutError/.test(t3.errorMessage || ""));
  check("get_test t3: codeSnippet", /page\.click/.test(t3.codeSnippet || ""));
  check("get_test t3: steps 3", t3.steps?.length === 3);
  check("get_test t3: severity Critical", t3.severity === "Critical");
  check("get_test t3: attachments.screenshots=1", t3.attachments?.screenshots === 1);

  // --- get_test by name (partial match) ---
  r = await call({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "pulse_get_test", arguments: { testName: "checkout" } } });
  const byName = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("get_test by name: found t2", byName.id === "t2", JSON.stringify(byName).slice(0, 200));

  // --- failure_groups ---
  r = await call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "pulse_get_failure_groups", arguments: {} } });
  const fg = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("failure_groups: totalFailures=2", fg.totalFailures === 2);
  check("failure_groups: uniqueCauses=2", fg.uniqueCauses === 2, JSON.stringify(fg).slice(0, 400));
  check("failure_groups: biggest group first", fg.groups?.[0]?.count >= fg.groups?.[1]?.count);

  // --- attachment listing (no image) ---
  r = await call({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "pulse_get_attachment", arguments: { testId: "t3", kind: "screenshot" } } });
  const att = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("attachment t3: 1 screenshot listed", att.attachments?.length === 1);
  check("attachment t3: path resolved", /pulse-mcp-e2e/.test(att.attachments?.[0]?.path || ""), JSON.stringify(att).slice(0, 300));

  // --- attachment with image ---
  r = await call({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "pulse_get_attachment", arguments: { testId: "t3", kind: "screenshot", includeImage: true } } });
  const hasImage = (r.result?.content || []).some((c) => c.type === "image");
  check("attachment includeImage: image block present", hasImage, JSON.stringify(r).slice(0, 200));
  const imgBlock = (r.result?.content || []).find((c) => c.type === "image");
  check("attachment includeImage: base64 data non-trivial", imgBlock && imgBlock.data === originalPngB64, `data len=${imgBlock?.data?.length}`);

  // --- path traversal rejected ---
  r = await call({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "pulse_get_test", arguments: { testId: "t4" } } });
  const t4 = JSON.parse(r.result?.content?.[0]?.text || "{}");
  r = await call({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "pulse_get_attachment", arguments: { testId: "t4", kind: "file" } } });
  const t4att = JSON.parse(r.result?.content?.[0]?.text || "{}");
  // t4's attachment path is "../../etc/passwd" -> exactly one refusal entry:
  // the raw un-resolved input is echoed back, a refusal message present, and
  // NO resolved absolute path or size leaks to the agent.
  const refusal = (t4att.attachments || [])[0];
  check(
    "traversal: exactly one refusal, raw path only",
    (t4att.attachments || []).length === 1 &&
      !!refusal &&
      /Refusing to read outside/.test(refusal.error || "") &&
      refusal.path === "../../etc/passwd" &&
      refusal.size === undefined,
    JSON.stringify(t4att).slice(0, 400)
  );

  // --- trace ---
  r = await call({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "pulse_get_trace", arguments: { testId: "t3" } } });
  const tr = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("trace t3: path resolved", /trace\.zip/.test(tr.traces?.[0]?.path || ""), JSON.stringify(tr).slice(0, 300));
  check("trace t3: howToOpen", /show-trace/.test(tr.howToOpen || ""));

  // --- trends ---
  r = await call({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "pulse_get_trends", arguments: { runs: 5 } } });
  const trends = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("trends: historyRuns=2", trends.historyRuns === 2, JSON.stringify(trends).slice(0, 400));
  check("trends: runSummaries length 2", trends.runs?.length === 2);
  const flakyNames = (trends.flakyTests || []).map((f) => f.name);
  check("trends: flaky test detected (payment)", flakyNames.includes("payment fails gracefully"), JSON.stringify(flakyNames));
  check("trends: newlyBroken has login", (trends.newlyBrokenInLatestRun || []).some((k) => k.startsWith("login flow works")), JSON.stringify(trends.newlyBrokenInLatestRun));
  check("trends: stabilityScore 0-100", typeof trends.stabilityScore === "number" && trends.stabilityScore >= 0 && trends.stabilityScore <= 100, `got ${trends.stabilityScore}`);
  check("trends: flaky entries carry flakeRatePercent", (trends.flakyTests || []).every((f) => typeof f.flakeRatePercent === "number"), JSON.stringify(trends.flakyTests || []).slice(0, 200));
  check("trends: failureLedger present for 2 runs", typeof trends.failureLedger === "object" && trends.failureLedger?.windowRuns === 2, JSON.stringify(trends.failureLedger || {}));

  // --- failure groups carry playbook hints ---
  r = await call({ jsonrpc: "2.0", id: 145, method: "tools/call", params: { name: "pulse_get_failure_groups", arguments: {} } });
  const groups = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("groups: every group has playbookHint or null", (groups.groups || []).every((g) => typeof g.playbookHint === "string" || g.playbookHint === null), JSON.stringify(groups.groups || []).slice(0, 300));
  check("groups: timeout signature maps to a hint", (groups.groups || []).some((g) => g.playbookHint && /Timeout/i.test(g.playbookHint)), JSON.stringify((groups.groups || []).map((g) => g.playbookHint)).slice(0, 200));

  // --- prompts ---
  r = await call({ jsonrpc: "2.0", id: 15, method: "prompts/list" });
  const promptNames = (r.result?.prompts || []).map((p) => p.name);
  check("prompts/list has 3", promptNames.length === 3, JSON.stringify(promptNames));
  check("prompts: analyze-failures present", promptNames.includes("pulse-analyze-failures"));
  r = await call({ jsonrpc: "2.0", id: 16, method: "prompts/get", params: { name: "pulse-fix-plan", arguments: { hours: "2h15m" } } });
  const fixPlanText = r.result?.messages?.[0]?.content?.text || "";
  check("prompts/get: template substituted", fixPlanText.includes("2h15m"), fixPlanText.slice(0, 100));
  check("prompts/get: placeholder absent", !fixPlanText.includes("{{hours}}"));
  check("prompts/get: references pulse_get_failure_groups", /pulse_get_failure_groups/.test(fixPlanText));
  r = await call({ jsonrpc: "2.0", id: 17, method: "prompts/get", params: { name: "nonexistent" } });
  check("prompts/get unknown: -32602", r.error?.code === -32602);

  // --- inspect_trace (synthetic trace with deflate zip) ---
  r = await call({ jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "pulse_inspect_trace", arguments: { testId: "t3" } } });
  let it = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("inspect_trace t3: has context", it.context?.platform === "darwin", JSON.stringify(it).slice(0, 200));
  check("inspect_trace t3: goto action present", it.actions?.some((a) => /goto/i.test(a.action || "")), JSON.stringify(it.actions || []).slice(0, 200));
  check("inspect_trace t3: failing action found", it.failingActions?.length >= 1, JSON.stringify(it.failingActions || []).slice(0, 300));
  check("inspect_trace t3: error mentions click", /click/i.test(it.failingActions?.[0]?.error || ""));

  // --- diagnose ---
  r = await call({ jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "pulse_diagnose", arguments: { testId: "t3" } } });
  const diag = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("diagnose t3: errorEvidence present", /TimeoutError/.test(diag.errorEvidence?.errorMessage || ""));
  check("diagnose t3: retryDrift deterministic", diag.retryDrift?.errorChangedBetweenAttempts === false, JSON.stringify(diag.retryDrift || {}).slice(0, 200));
  check("diagnose t3: crossRunRecurrence=1 of 2", diag.crossRunRecurrence?.failedWithSameSignatureIn === 1, JSON.stringify(diag.crossRunRecurrence || {}).slice(0, 300));
  check("diagnose t3: traceEvidence present", (diag.traceEvidence?.failingActions || []).length >= 1, JSON.stringify(diag.traceEvidence || {}).slice(0, 300));

  // --- compare_runs (baseline = most recent history run: login failed there, payment passed) ---
  r = await call({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "pulse_compare_runs", arguments: {} } });
  const cmp = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("compare_runs: newlyBroken=[payment]", (cmp.newlyBroken || []).some((k) => k.startsWith("payment fails gracefully")), JSON.stringify(cmp).slice(0, 400));
  check("compare_runs: fixed=[login]", (cmp.fixed || []).some((k) => k.startsWith("login flow works")));
  check("compare_runs: stillBroken empty", (cmp.stillBroken || []).length === 0);
  r = await call({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "pulse_compare_runs", arguments: { baselineTimestamp: "1999-01-01T00:00:00.000Z" } } });
  check("compare_runs: bad baseline errors", JSON.parse(r.result?.content?.[0]?.text || "{}").error !== undefined);

  // --- performance ---
  r = await call({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "pulse_get_performance", arguments: { top: 5 } } });
  const perf = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("performance: slowestTests sorted", (perf.slowestTests || [])[0]?.durationMs >= (perf.slowestTests || [])[1]?.durationMs, JSON.stringify(perf.slowestTests || []).slice(0, 200));
  check("performance: retryWastedMs = 2300 (row 1200 + first retry 1100; the outcome-determining last retry is not waste)", perf.retryWastedMs === 2300, JSON.stringify({ rw: perf.retryWastedMs }));
  check("performance: durationTrendWatch has login (+38%)", (perf.durationTrendWatch || []).some((w) => w.name === "login flow works" && w.changePct === 38), JSON.stringify(perf.durationTrendWatch || []));
  check("performance: slowSteps aggregated", (perf.slowestSteps || []).length >= 1, JSON.stringify(perf.slowestSteps || []).slice(0, 200));

  // --- brief ---
  r = await call({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "pulse_get_brief", arguments: {} } });
  const brief = JSON.parse(r.result?.content?.[0]?.text || "{}");
  check("brief: markdown headline", /Playwright Pulse — Run Brief/.test(brief.text || ""), (brief.text || "").slice(0, 150));
  check("brief: passing fraction", /3\/5 passing \(60%\)/.test(brief.text || ""), (brief.text || "").slice(0, 300));
  check("brief: failure groups section", /Failure summary/.test(brief.text || ""));
  check("brief: what changed section", /What changed vs last run/.test(brief.text || ""));
  check("brief: newly broken listed", /Newly broken \(1\):\*\* payment fails gracefully/.test(brief.text || "") && /Fixed since last run \(1\):\*\* login flow works/.test(brief.text || ""), JSON.stringify((brief.text || "").match(/What changed[\s\S]{0,300}/) || brief.text?.slice(400, 700)));

  // --- tools count ---
  r = await call({ jsonrpc: "2.0", id: 24, method: "tools/list" });
  check("tools/list now has 12", (r.result?.tools || []).length === 12, `got ${(r.result?.tools || []).length}`);
  for (const expected of ["pulse_inspect_trace", "pulse_diagnose", "pulse_compare_runs", "pulse_get_performance", "pulse_get_brief"]) {
    check(`tool present: ${expected}`, (r.result?.tools || []).some((t) => t.name === expected));
  }

  child.kill();
  await cleanup();
  // stdout carries ONLY JSON-RPC frames — any non-JSON line (config execution
  // leakage, debug prints) is a protocol violation and must fail the smoke run.
  check("stdout protocol: no violations", protocolViolations.length === 0, JSON.stringify(protocolViolations.slice(0, 3)));
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

async function prepareFixture() {
  const fs = await import("fs/promises");
  const path = await import("path");

  // Unique temp dir per run — parallel invocations never collide, and cleanup
  // in finally only ever removes the directory this run created.
  const REPORT_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-mcp-e2e-"));
  const cleanup = async () => fs.rm(REPORT_DIR, { recursive: true, force: true });

  /** Minimal deflate ZIP writer with valid CRC-32 and consistent headers. */
  const buildZip = (files) => {
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
      const raw = Buffer.from(content);
      const data = zlib.deflateRawSync(raw);
      const nameBuf = Buffer.from(name);
      const crc = zlib.crc32(raw) >>> 0; // valid CRC — fixture independent of our reader
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 6); // version needed: 2.0 (deflate)
      local.writeUInt16LE(0, 8);
      local.writeUInt16LE(8, 10); // method: deflate
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      chunks.push(local, nameBuf, data);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);  // version made by: 2.0 (deflate)
      cd.writeUInt16LE(20, 6);  // version needed: 2.0 (deflate)
      cd.writeUInt16LE(8, 10); // method: deflate
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(data.length, 20);
      cd.writeUInt32LE(raw.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt16LE(0, 30);
      cd.writeUInt16LE(0, 32);
      cd.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([cd, nameBuf]));
      offset += local.length + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(Object.keys(files).length, 8);
    eocd.writeUInt16LE(Object.keys(files).length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...chunks, centralBuf, eocd]);
  };

  // Isolated state: the mkdtemp dir is fresh, no wipe needed
  await fs.mkdir(path.join(REPORT_DIR, "history"), { recursive: true });
  await fs.mkdir(path.join(REPORT_DIR, "attachments", "t3"), { recursive: true });
  await fs.mkdir(path.join(REPORT_DIR, "attachments", "t3-plain"), { recursive: true });

  // tiny real PNG (1x1)
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64"
  );
  await fs.writeFile(path.join(REPORT_DIR, "attachments", "t3", "failure.png"), png);

  // Synthetic trace.zip with REAL Playwright trace event structure (deflate entries)
  const traceEvents = [
    { type: "context-options", version: 8, browserName: "chromium", platform: "darwin", sdkLanguage: "javascript", options: {} },
    { type: "before", callId: "pw:api@41", stepId: "pw:api@41", startTime: 100, class: "Test", method: "pw:api", title: "Goto https://example.com", params: { url: "https://example.com" }, stack: [{ file: "tests/payment.spec.ts", line: 40, column: 5 }] },
    { type: "after", callId: "pw:api@41", endTime: 500, annotations: [] },
    { type: "before", callId: "pw:api@42", stepId: "pw:api@42", startTime: 500, class: "Test", method: "pw:api", title: "Click locator('#pay')", params: { selector: "#pay" }, stack: [{ file: "tests/payment.spec.ts", line: 42, column: 14 }] },
    { type: "after", callId: "pw:api@42", endTime: 30500, annotations: [], error: { name: "TimeoutError", message: "Error: page.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for locator('#pay')\n", stack: "Error: page.click: Test timeout..." } },
    { type: "error", message: "\u001b[31mTest timeout of 30000ms exceeded.\u001b[39m", stack: [{ file: "tests/payment.spec.ts", line: 42, column: 14 }] },
    { type: "console", messageType: "error", text: "404 GET /api/payment-methods" },
  ];
  const traceContent = traceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n";
  await fs.writeFile(path.join(REPORT_DIR, "attachments", "t3", "trace.zip"), buildZip({ "0- trace.trace": traceContent }));

  const now = Date.now();
  const current = {
    run: {
      id: "run-current", timestamp: new Date(now).toISOString(), totalTests: 5, passed: 3, failed: 2, skipped: 0, flaky: 0,
      duration: 6000,
      environment: { host: "ci-agent-1", os: "linux x64", node: "v22", v8: "12.4", cwd: "/repo", cpu: { model: "Xeon", cores: 8 }, memory: "16GB" },
    },
    results: [
      { id: "t1", name: "login flow works", spec_file: "tests/auth/login.spec.ts", status: "passed", duration: 1100, startTime: new Date(now - 6000).toISOString(), endTime: new Date(now - 4900).toISOString(), retries: 0, browser: "chromium", runId: "run-current", steps: [{ id: "s", title: "fill credentials", status: "passed", duration: 100, browser: "chromium", startTime: new Date(now - 6000).toISOString(), endTime: new Date(now - 5900).toISOString() }] },
      { id: "t2", name: "checkout completes", spec_file: "tests/checkout.spec.ts", status: "passed", duration: 1500, retries: 0, browser: "firefox", runId: "run-current", steps: [] },
      { id: "t3", name: "payment fails gracefully", spec_file: "tests/payment.spec.ts", status: "failed", duration: 1200, retries: 1, browser: "chromium", runId: "run-current",
        annotations: [{ type: "pulse_severity", description: "Critical" }],
        errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded.\n    at Payment.submit (tests/payment.spec.ts:42:15)",
        stackTrace: "    at Payment.submit (tests/payment.spec.ts:42:15)",
        codeSnippet: "  40 |   await page.click('#pay');\n  41 |   \n  42 |   await page.click('#confirm');",
        codeLocation: { file: "tests/payment.spec.ts", line: 42, column: 15 },
        stdout: ["navigating to payment page"],
        steps: [
          { id: "s1", title: "open payment page", status: "passed", duration: 300, browser: "chromium", startTime: new Date(now - 5000).toISOString(), endTime: new Date(now - 4700).toISOString() },
          { id: "s2", title: "submit payment", status: "failed", duration: 400, browser: "chromium", errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded.", startTime: new Date(now - 4700).toISOString(), endTime: new Date(now - 4300).toISOString() },
          { id: "s3", title: "assert receipt", status: "skipped", duration: 0, browser: "chromium", startTime: new Date(now - 4300).toISOString(), endTime: new Date(now - 4300).toISOString() },
        ],
        screenshots: ["attachments/t3/failure.png"],
        tracePath: "attachments/t3/trace.zip",
        retryHistory: [
          { status: "failed", duration: 1100, errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded." },
          { status: "failed", duration: 1100, errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded." },
        ] },
      { id: "t4", name: "profile loads", spec_file: "tests/profile.spec.ts", status: "passed", duration: 700, retries: 0, browser: "webkit", runId: "run-current",
        attachments: [{ name: "user-data.json", path: "../../etc/passwd", contentType: "application/json" }] },
      { id: "t5", name: "dashboard renders", spec_file: "tests/dashboard.spec.ts", status: "failed", duration: 1000, retries: 0, browser: "chromium", runId: "run-current",
        errorMessage: "Error: expect(received).toBe(expected) // Object is not equal\nReceived: 5, Expected: 6" },
    ],
    metadata: { generatedAt: new Date(now).toISOString() },
  };
  await fs.writeFile(path.join(REPORT_DIR, "playwright-pulse-report.json"), JSON.stringify(current));

  // history: previous run where payment passed and login failed
  const prev = {
    run: { id: "run-prev", timestamp: new Date(now - 86400000).toISOString(), totalTests: 4, passed: 3, failed: 1, skipped: 0, flaky: 0, duration: 5000, environment: { host: "ci-agent-1", os: "linux x64", node: "v22", v8: "12.4", cwd: "/repo" } },
    results: [
      { id: "t1p", name: "login flow works", status: "failed", duration: 800, browser: "chromium" },
      { id: "t2p", name: "checkout completes", status: "passed", duration: 1400, browser: "firefox" },
      { id: "t3p", name: "payment fails gracefully", status: "passed", duration: 1000, browser: "chromium" },
      { id: "t4p", name: "profile loads", status: "passed", duration: 700, browser: "webkit" },
    ],
    metadata: { generatedAt: new Date(now - 86400000).toISOString() },
  };
  await fs.writeFile(path.join(REPORT_DIR, "history", `trend-${now - 86400000}.json`), JSON.stringify(prev));

  const prev2 = {
    run: { id: "run-prev2", timestamp: new Date(now - 172800000).toISOString(), totalTests: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, duration: 4500, environment: {} },
    results: [
      { id: "t1q", name: "login flow works", status: "passed", duration: 800, browser: "chromium" },
      { id: "t2q", name: "checkout completes", status: "passed", duration: 1400, browser: "firefox" },
      { id: "t3q", name: "payment fails gracefully", status: "failed", duration: 1000, browser: "chromium", errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded.\n    at Payment.submit (tests/payment.spec.ts:42:15)" },
      { id: "t4q", name: "profile loads", status: "passed", duration: 700, browser: "webkit" },
    ],
    metadata: { generatedAt: new Date(now - 172800000).toISOString() },
  };
  await fs.writeFile(path.join(REPORT_DIR, "history", `trend-${now - 172800000}.json`), JSON.stringify(prev2));
  return { REPORT_DIR, cleanup };
}

main().catch((e) => {
  console.error("SMOKE FAILED:", e);
  process.exit(1);
});
