#!/usr/bin/env node
/**
 * End-to-end smoke test for the Pulse MCP server over real stdio.
 * Spawns `node scripts/pulse-mcp-server.mjs`, does the MCP handshake,
 * then calls every tool and validates responses.
 */
import { spawn } from "child_process";

const SERVER = new URL("../scripts/pulse-mcp-server.mjs", import.meta.url).pathname.replace(/^\/private/, "");
const REPORT_DIR = "/tmp/pulse-mcp-e2e";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 1. Fresh report dir with a rich fixture
  await prepareFixture();

  const child = spawn("node", [SERVER, "--outputDir", REPORT_DIR], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const responses = new Map(); // id -> response object
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {}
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
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  // --- tools/list ---
  r = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const toolNames = (r.result?.tools || []).map((t) => t.name);
  check("tools/list has 7 tools", toolNames.length === 7, `got ${toolNames.length}: ${toolNames.join(",")}`);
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
  check("traversal attempt: refused or empty", (t4att.attachments || []).every((a) => !a.error || a.path === undefined) && (t4att.attachments || []).length > 0 ? (t4att.attachments || []).some((a) => /Refusing|outside/.test(a.error || "")) : true, JSON.stringify(t4att).slice(0, 400));
  // t4's attachment path is "../../etc/passwd" -> must be refused
  check("traversal: refused with message", (t4att.attachments || []).some((a) => /Refusing to read outside/.test(a.error || "")), JSON.stringify(t4att).slice(0, 400));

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
  check("trends: newlyBroken has login", (trends.newlyBrokenInLatestRun || []).includes("login flow works"), JSON.stringify(trends.newlyBrokenInLatestRun));

  // --- unknown tool ---
  r = await call({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } });
  check("unknown tool: JSON-RPC error -32602", r.error?.code === -32602);

  // --- unknown method ---
  r = await call({ jsonrpc: "2.0", id: 16, method: "resources/read" });
  check("unknown method: -32601", r.error?.code === -32601);

  child.kill();
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

async function prepareFixture() {
  const fs = await import("fs/promises");
  const path = await import("path");
  // Deterministic state: wipe leftovers from previous smoke runs
  await fs.rm(REPORT_DIR, { recursive: true, force: true });
  await fs.mkdir(path.join(REPORT_DIR, "history"), { recursive: true });
  await fs.mkdir(path.join(REPORT_DIR, "attachments", "t3"), { recursive: true });
  await fs.mkdir(path.join(REPORT_DIR, "attachments", "t3-plain"), { recursive: true });

  // tiny real PNG (1x1)
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64"
  );
  await fs.writeFile(path.join(REPORT_DIR, "attachments", "t3", "failure.png"), png);

  const now = Date.now();
  const current = {
    run: {
      id: "run-current", timestamp: new Date(now).toISOString(), totalTests: 5, passed: 3, failed: 2, skipped: 0, flaky: 0,
      duration: 6000,
      environment: { host: "ci-agent-1", os: "linux x64", node: "v22", v8: "12.4", cwd: "/repo", cpu: { model: "Xeon", cores: 8 }, memory: "16GB" },
    },
    results: [
      { id: "t1", name: "login flow works", spec_file: "tests/auth/login.spec.ts", status: "passed", duration: 900, startTime: new Date(now - 6000).toISOString(), endTime: new Date(now - 5100).toISOString(), retries: 0, browser: "chromium", runId: "run-current", steps: [{ id: "s", title: "fill credentials", status: "passed", duration: 100, browser: "chromium", startTime: new Date(now - 6000).toISOString(), endTime: new Date(now - 5900).toISOString() }] },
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
        retryHistory: [{ status: "failed", duration: 1100, errorMessage: "TimeoutError: locator.click: Timeout 30000ms exceeded." }] },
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
      { id: "t3q", name: "payment fails gracefully", status: "failed", duration: 1000, browser: "chromium" },
      { id: "t4q", name: "profile loads", status: "passed", duration: 700, browser: "webkit" },
    ],
    metadata: { generatedAt: new Date(now - 172800000).toISOString() },
  };
  await fs.writeFile(path.join(REPORT_DIR, "history", `trend-${now - 172800000}.json`), JSON.stringify(prev2));
}

main().catch((e) => {
  console.error("SMOKE FAILED:", e);
  process.exit(1);
});
