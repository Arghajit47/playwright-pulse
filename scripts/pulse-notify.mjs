#!/usr/bin/env node
/**
 * playwright-pulse GitHub emitters.
 *
 *   pulse-notify --step-summary [--outputDir <dir>]
 *     Append the run brief markdown to $GITHUB_STEP_SUMMARY (no-op with a
 *     notice when the env var is absent — safe locally).
 *
 *   pulse-notify --pr-comment [--pr <n>] [--outputDir <dir>] [--marker <tag>]
 *     Post the run brief as a PR comment (or update the existing comment
 *     identified by the marker). Auth: GH_TOKEN/GITHUB_TOKEN env, or the
 *     host's git credential helper (same route Pulse's own automation uses).
 *     Repo derived from GITHUB_REPOSITORY or the origin remote.
 */
import * as fs from "fs/promises";
import path from "path";
import { execFileSync } from "child_process";
import { briefTextForCli, quarantineReadiness, resolveReportFilename } from "./pulse-mcp-server.mjs";

let chalk = null;
try {
  chalk = (await import("chalk")).default;
} catch {
  // Chain-safe no-op fallback: every property access returns a fresh self-proxy,
  // so chalk.yellow.bold(...) and deeper chains degrade to plain String() calls.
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

const MARKER_DEFAULT = "<!-- pulse-report-comment -->";
const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (f) => args.includes(f);

/** URL for diagnostics: scheme+host+path only — no query string (may carry
 * a token) and no userinfo (may carry user:pass). Never log the raw URL. */
function urlForDiag(url) {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    u.search = "";
    return String(u);
  } catch {
    return "(unparsable URL)";
  }
}

/** Outbound JSON request via native fetch (Node ≥18) so provider URLs never
 * touch a child-process argv — Snyk Code's IndirectCommandInjection taint
 * (CLI arg → execFileSync) is structurally impossible here. Timeout honored
 * with an AbortController; ≥400 reproduces curl --fail-with-body semantics
 * (throw with parsed-body detail); the URL is never echoed in diagnostics. */
async function curlJson(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || "GET",
      headers: {
        Accept: "application/vnd.github+json",
        // JSON.stringify above sends a body as text/plain by default; the
        // three providers require application/json for write calls (GitLab
        // 400s otherwise). Bodyless GETs stay undeclared.
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.headers || {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      // redirect:"error" — curl never followed redirects; follow one would
      // re-POST (or GET) the payload at a redirected origin AND forward the
      // provider token headers there. Fail loudly instead.
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    // TimeoutError = AbortSignal.timeout; TypeError("unexpected redirect") =
    // redirect:"error"; others = network/TLS.
    throw new Error(`${opts.method || "GET"} ${urlForDiag(url)} failed: ${e?.name || "network error"}`);
  }
  const text = await res.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { _raw: text.slice(0, 200) }; }
  if (!res.ok) {
    const detail = parsed?.message ? ` — ${parsed.message}` : "";
    throw new Error(`API ${res.status}${detail} (${opts.method || "GET"} ${urlForDiag(url)})`);
  }
  return parsed;
}

/** Resolve repo slug from env or origin remote (never logged, never printed). */
function repoSlug() {
  const fromEnv = process.env.GITHUB_REPOSITORY;
  if (fromEnv) return fromEnv;
  const url = execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf-8" }).trim();
  const m = url.match(/github\.com[:/](.+?)(?:\.git)?$/);
  if (!m) throw new Error("origin remote is not a github.com repository");
  return m[1];
}

/** Origin remote url (empty string when absent). */
function gitRemoteUrl() {
  try {
    return execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Bearer token: env first, then the host's git credential helper. */
// ---- multi-provider model (ported from PY 1.0.2 pulse_notify.py) ----
const PROVIDERS = ["github", "gitlab", "bitbucket"];

function gitRemoteHost(url) {
  // Parse the HOST out of both URL-style and SCP-style remotes — substring
  // matching misroutes lookalike paths (code.example/github.com/...) (2428).
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return new URL(url).hostname.toLowerCase();
    const m = url.match(/^[^@]+@([^:/]+):/); // git@host:path SCP form
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

function detectProvider() {
  const url = gitRemoteUrl();
  if (!url) return null;
  const host = gitRemoteHost(url);
  if (!host) return null;
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  if (host.includes("gitlab")) return "gitlab";
  if (host === "bitbucket.org" || host.endsWith(".bitbucket.org")) return "bitbucket";
  return null;
}

function providerAuthToken(provider) {
  const envNames = {
    github: ["GH_TOKEN", "GITHUB_TOKEN"],
    gitlab: ["GITLAB_TOKEN"],
    bitbucket: ["BITBUCKET_TOKEN"],
  };
  for (const n of envNames[provider]) {
    if (process.env[n]) return process.env[n];
  }
  return null;
}

function providerRepoSlug(provider) {
  if (provider === "github") return repoSlug();
  const url = gitRemoteUrl();
  if (provider === "gitlab") {
    if (process.env.CI_PROJECT_ID) return process.env.CI_PROJECT_ID;
    // URL-style (https://gitlab.com/group/project.git), self-hosted subpaths,
    // and SCP-style (git@gitlab.com:group/project.git) must all preserve the
    // full group/subgroup namespace (2429).
    const m =
      url.match(/:\/\/[^/]+\/+(.+?)(?:\.git)?\/?$/) ||
      url.match(/^[^@]+@[^:/]+:(.+?)(?:\.git)?\/?$/);
    if (!m) {
      console.error(chalk.red("pulse-notify: could not derive a GitLab project path from the origin remote"));
      process.exit(2);
    }
    return m[1].replace(/\/+$/, "");
  }
  const m2 = url.match(/bitbucket\.org[:/](.+?)(?:\.git)?$/);
  if (!m2) {
    console.error(chalk.red("pulse-notify: could not derive a Bitbucket workspace/repo from the origin remote"));
    process.exit(2);
  }
  return m2[1];
}

function providerApi(provider) {
  if (provider === "github") {
    return `https://api.github.com/repos/${providerRepoSlug(provider)}`;
  }
  if (provider === "gitlab") {
    const base = process.env.GITLAB_API_URL || "https://gitlab.com/api/v4";
    // PRIVATE-TOKEN travels in a header — never let an explicit override send
    // credentials over cleartext; don't rely on a later redirect (CWE-319).
    // The diagnostic must NOT echo the URL: overrides may embed credentials.
    if (new URL(base).protocol !== "https:") {
      console.error(chalk.red("pulse-notify: GITLAB_API_URL must be https — tokens would transit in plaintext"));
      process.exit(2);
    }
    return `${base}/projects/${encodeURIComponent(providerRepoSlug(provider))}`;
  }
  const base = process.env.BITBUCKET_API_URL || "https://api.bitbucket.org/2.0";
  // Same cleartext guard for Basic auth; URL never echoed (may carry creds).
  if (new URL(base).protocol !== "https:") {
    console.error(chalk.red("pulse-notify: BITBUCKET_API_URL must be https — credentials would transit in plaintext"));
    process.exit(2);
  }
  return `${base}/repositories/${providerRepoSlug(provider)}`;
}

function providerHeaders(provider, token) {
  if (provider === "gitlab") return { "PRIVATE-TOKEN": token };
  if (provider === "bitbucket") return { Authorization: "Basic " + Buffer.from(token).toString("base64") };
  return { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
}

function authToken() {
  const envTok = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (envTok) return envTok;
  const cred = execFileSync("git", ["credential", "fill"], {
    input: `protocol=https\nhost=github.com\n`,
    encoding: "utf-8",
    timeout: 30000,
  });
  const pass = cred.split("\n").find((l) => l.startsWith("password="));
  return pass ? pass.slice("password=".length) : null;
}

// ---- GitHub annotations emitter -------------------------------------
// Emits ::error workflow commands (file,line::message) — GitHub renders them
// as file annotations on the PR/commit without any app-token plumbing.
async function doAnnotations(dir) {
  // Same dir AND filename the reporter wrote: config-reader resolves
  // playwright.config outputFile/outputDir so users don't repeat their
  // config through flags (2432).
  let resolveDir = dir || process.env.PULSE_REPORT_DIR || null;
  if (!resolveDir) {
    try {
      const { getOutputDir } = await import("./config-reader.mjs");
      resolveDir = await getOutputDir(null);
    } catch { /* no config — default below */ }
  }
  const filename = await resolveReportFilename();
  const reportPath = path.join(
    resolveDir || "pulse-report",
    filename
  );
  let data;
  try {
    data = JSON.parse(await fs.readFile(reportPath, "utf-8"));
  } catch (e) {
    console.error(chalk.red(`pulse-notify: cannot read report at ${reportPath}: ${e.message}`));
    process.exit(2);
  }
  const bad = (data.results || []).filter((t) => {
    // A recovered flake records outcome "flaky" even when the FINAL attempt
    // passed — classify the flaky outcome BEFORE the last-run-wins final
    // status, or green-with-history rows vanish from the annotation set (2434).
    if (t.outcome === "flaky" || t.status === "flaky") return true;
    const st = t.final_status || t.status;
    return st === "failed" || st === "flaky";
  });
  for (const t of bad) {
    const st = (t.final_status || t.status);
    // Workflow-command escaping (1885) — see the GitHub toolkit docs:
    // properties (%, CR, LF, :, ,) and data (%, CR, LF).
    const escProp = (v) => String(v).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
    const escData = (v) => String(v).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    const file = escProp(t.spec_file || "unknown.spec.js");
    const title = escProp(`Pulse ${st}`);
    // The reporter stores failure text in errorMessage (message is legacy);
    // without it annotations omits the available failure reason.
    const errText = t.errorMessage ?? t.message;
    const msg = `${st.toUpperCase()}: ${t.name.replace(/[\n\r]/g, " ").slice(0, 180)}${errText ? " — " + String(errText).split("\n")[0].slice(0, 160) : ""}`;
    // ::error emits on stdout; GitHub Actions picks them up
    console.log(`::error file=${file},line=1,title=${title}::${escData(msg)}`);
  }
  if (bad.length === 0) console.log(chalk.green("pulse-notify: no failed/flaky tests — no annotations to emit"));
}

// ---- quarantine emitter --------------------------------------------
// Tests misbehaving N consecutive runs get a ready-to-apply test.fixme block.
// Advisory comment by default; --fail-on-quarantine for CI-post flows.
async function doQuarantine(dir) {
  const minRuns = (() => {
    const raw = argValue("--quarantine-min-runs") ?? process.env.PULSE_QUARANTINE_MIN_RUNS ?? 2;
    // FULL-operand validation: "2.5" and "2runs" are misconfigurations, not
    // silent truncations to 2 (CodeRabbit re-review).
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) {
      console.error(chalk.red("pulse-notify: --quarantine-min-runs needs a positive integer"));
      process.exit(2);
    }
    const n = parseInt(s, 10);
    if (n < 1) {
      console.error(chalk.red("pulse-notify: --quarantine-min-runs needs a positive integer"));
      process.exit(2);
    }
    return n;
  })();
  // The readiness window must cover the accepted threshold — an 11-run
  // streak can't be detected in a default 10-run window (CodeRabbit 251).
  // The export reads loadHistoryRuns(dir, window), so widen it.
  const q = await quarantineReadiness(dir, { minRuns, window: Math.max(minRuns, 10) });
  if (q.count === 0) {
    console.log(chalk.green("pulse-notify: no quarantine candidates — no test crossed the consecutive-bad threshold"));
    return 0;
  }
  const lines = [
    "# 🔒 Quarantine candidates",
    "",
    `${q.count} test(s) misbehaved in ${q.minRuns}+ consecutive runs (window: ${q.windowRuns}). Flake is not a one-off — quarantine while triaging:`,
    "",
    "```js",
    "// 1) In a data module — pulseQuarantine.js (data only, no Playwright):",
    "",
    "export const isQuarantined = new Set([",
    // identity strings are the testKey contract (name + [`browser`] tag);
    // the hook below matches on the SAME projection.
    ...q.candidates.map((c) => `  ${JSON.stringify(c.identity)}, // ${c.consecutiveBadRuns} consecutive bad runs; last passed: ${c.lastPassed ?? "never in window"}`),
    "]);",
    "",
    "// 2) In a test-loaded fixture module or your test files — NOT in",
    "// playwright.config.ts (Playwright forbids test.beforeEach at config load):",
    'import { test } from "@playwright/test";',
    'import { isQuarantined } from "./pulseQuarantine.js";',
    "",
    "test.beforeEach(({ }, testInfo) => {",
    '  const id = testInfo.titlePath.join(" > ");',
    '  const tagged = `${id} [${testInfo.project?.name ?? ""}]`;',
    '  // identity = titlePath (+ `[project]` tag when browser-tagged)',
    "  test.skip(isQuarantined.has(id) || isQuarantined.has(tagged), \"Quarantined: recurring flake — see Pulse brief\");",
    "});",
    "```",
    "",
    "Reproduce the worst offender first:",
    "```bash",
    `npx playwright test --grep ${JSON.stringify(q.candidates[0].name)}`,
    "```",
    "",
    "_Remove entries as they pass 3+ consecutive runs — pulse_get_trends shows the streak decay._",
  ];
  console.log(lines.join("\n"));
  if (has("--fail-on-quarantine")) {
    console.error(chalk.yellow(`pulse-notify: ${q.count} quarantine candidate(s) — exiting 1 (--fail-on-quarantine)`));
    process.exit(1);
  }
  return 0;
}

// ---- generic webhook emitter --------------------------------------------
// One hardened outbound path, four body shapes. The brief is the same text
// the step summary uses; templates are presentation only.
// Per-provider payload caps (1888): the brief's item counts don't bound TEXT
// length; long failure titles can blow past hard API limits and the delivery
// dies with a generic HTTP error. Truncate with a visible marker instead.
const WEBHOOK_CAPS = {
  slack: 3000, // section.text mrkdwn hard cap (text field too)
  discord: 2000, // content hard cap
  teams: 28000, // card text (28k sensible bound, well under the true limits)
  json: 60000, // custom consumers: generous but finite
};
function clampFor(template, text) {
  const cap = WEBHOOK_CAPS[template] ?? WEBHOOK_CAPS.json;
  // JSON.stringify overhead + envelope keys reserve ~300 chars on small caps.
  const limit = Math.max(cap - 300, 500);
  if (text.length <= limit) return text;
  return text.slice(0, limit - 20) + "\n… [truncated to fit the provider payload cap]";
}

function webhookBody(template, rawText) {
  const text = clampFor(template, rawText);
  switch (template) {
    case "slack":
      return { text: clampFor(template, "Pulse test run brief"), blocks: [{ type: "section", text: { type: "mrkdwn", text } }] };
    case "discord":
      return { content: text };
    case "teams":
      return {
        type: "message",
        attachments: [{ contentType: "application/vnd.microsoft.card.thumbnail", content: { title: "Pulse test run brief", text } }],
      };
    case "json":
    default:
      return { text, source: "pulse-notify", template: "json", ts: new Date().toISOString() };
  }
}

async function doWebhook(dir) {
  const url = argValue("--webhook-url") || process.env.PULSE_WEBHOOK_URL;
  const template = (argValue("--webhook-template") || process.env.PULSE_WEBHOOK_TEMPLATE || "json").toLowerCase();
  if (!url) {
    console.error(chalk.red("pulse-notify: --webhook-url requires a URL operand (or set PULSE_WEBHOOK_URL)"));
    process.exit(2);
  }
  if (!/^https?:\/\//i.test(url)) {
    console.error(chalk.red("pulse-notify: webhook URL must start with http:// or https://"));
    process.exit(2);
  }
  const allowed = ["json", "slack", "discord", "teams"];
  if (!allowed.includes(template)) {
    console.error(chalk.red(`pulse-notify: --webhook-template must be one of ${allowed.join(", ")}`));
    process.exit(2);
  }
  const text = await briefTextForCli(dir);
  const body = webhookBody(template, text);
  // Native fetch outbound (no child_process → no argv taint): status captured,
  // body inspected, failure messages NEVER echo the URL (may hold a token).
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // redirect:"error" — curl never followed redirects; a 302→login-page
      // follow would report false success without delivering. Fail loudly.
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    console.error(chalk.red(`pulse-notify: webhook delivery failed (${e?.name || "network error"})`));
    process.exit(2);
  }
  if (!res.ok) {
    console.error(chalk.red(`pulse-notify: webhook rejected with HTTP ${res.status} — check the endpoint (${template} body shape)`));
    process.exit(2);
  }
  console.log(chalk.green(`pulse-notify: brief delivered via webhook (${template}) — HTTP ${res.status}`));
}

async function doStepSummary(dir) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) {
    console.log(chalk.yellow("pulse-notify: GITHUB_STEP_SUMMARY not set — printing brief instead."));
    console.log(await briefTextForCli(dir));
    return;
  }
  const md = await briefTextForCli(dir);
  await fs.appendFile(file, `\n${md}\n`);
  console.log(chalk.green(`pulse-notify: brief appended to $GITHUB_STEP_SUMMARY`));
}

async function doPrComment(dir) {
  const providerExplicit = argValue("--provider") || process.env.PULSE_NOTIFY_PROVIDER || null;
  let provider = (providerExplicit || detectProvider() || "github").toLowerCase();
  if (!providerExplicit && provider === "github") {
    // Explicitness over guessing: an unrecognized origin host is an error, not
    // a silent github assumption (tokens would leak to the wrong API host).
    const url = gitRemoteUrl();
    const host = url ? gitRemoteHost(url) : null;
    // hostname ONLY in the diagnostic — a raw remote can embed user:pass (2430)
    if (url && host && !host.includes("gitlab") && !host.includes("bitbucket") && host !== "github.com" && !host.endsWith(".github.com")) {
      console.error(chalk.red(`pulse-notify: origin remote host ${host} is not github/gitlab/bitbucket — pass --provider explicitly`));
      process.exit(2);
    }
  }
  if (!PROVIDERS.includes(provider)) {
    console.error(chalk.red(`pulse-notify: --provider must be one of ${PROVIDERS.join(", ")}`));
    process.exit(2);
  }
  let token = providerAuthToken(provider);
  if (!token && provider === "github") token = authToken(); // github keeps the credential-helper fallback
  if (!token) {
    const envHint = provider === "github" ? "GH_TOKEN/GITHUB_TOKEN or the stored git credential" : provider === "gitlab" ? "GITLAB_TOKEN" : "BITBUCKET_TOKEN (as \"user:app-password\")";
    console.error(chalk.red(`pulse-notify: no token for provider \"${provider}\" — set ${envHint}.`));
    process.exit(2);
  }
  if (provider === "bitbucket" && !token.includes(":")) {
    console.error(chalk.red('pulse-notify: BITBUCKET_TOKEN must be "user:app-password" (Basic auth needs both)'));
    process.exit(2);
  }
  const headers = providerHeaders(provider, token);
  const api = providerApi(provider);
  let pr = argValue("--pr");
  if (!pr) {
    const ref = process.env.GITHUB_REF_NAME || "";
    // Actions variants: "#123"-style refs (issue_comment), "<n>/merge" (pull_request
    // workflow), and "<n>/head" (pull_request_target/checkout of PR head).
    pr =
      ref.match(/#(\d+)/)?.[1] ||
      ref.match(/^(\d+)\/merge$/)?.[1] ||
      ref.match(/^(\d+)\/head$/)?.[1] ||
      null;
  }
  if (!pr) {
    console.error(chalk.red("pulse-notify: --pr <number> required outside Actions."));
    process.exit(2);
  } 
  const marker = argValue("--marker") || MARKER_DEFAULT;
  const body = `${marker}\n${await briefTextForCli(dir)}`;

  if (provider === "bitbucket") {
    // Bitbucket: pagelen/values pagination; bodies are {content:{raw}};
    // in-place edit requires the PR's current version hash.
    const comments = [];
    let page = 1;
    for (;;) {
      const res = await curlJson(`${api}/pullrequests/${pr}/comments?pagelen=50&page=${page}`, { headers });
      comments.push(...(res.values || []));
      if (!res.next) break;
      page++;
    }
    const hit = comments.find((c) => (c.content?.raw || "").trim().startsWith(marker));
    if (hit) {
      const cur = await curlJson(`${api}/pullrequests/${pr}`, { headers });
      await curlJson(`${api}/pullrequests/${pr}/comments/${hit.id}`, {
        method: "PUT", headers,
        body: { content: { raw: body }, version: cur.version },
      });
      console.log(chalk.green(`pulse-notify: updated Bitbucket PR #${pr} comment ${hit.id}`));
    } else {
      const created = await curlJson(`${api}/pullrequests/${pr}/comments`, { method: "POST", headers, body: { content: { raw: body } } });
      console.log(chalk.green(`pulse-notify: created Bitbucket PR #${pr} comment ${created.id || "(ok)"}`));
    }
    return;
  }
  if (provider === "gitlab") {
    // GitLab: MR notes — follow pagination so a marker older than the first
    // page still resolves to an UPDATE, not a duplicate POST (2433).
    let notes = [];
    let page = 1;
    for (;;) {
      const res = await curlJson(`${api}/merge_requests/${pr}/notes?per_page=100&page=${page}`, { headers });
      const arr = Array.isArray(res) ? res : res.body || [];
      notes.push(...arr);
      if (!Array.isArray(arr) || arr.length < 100) break;
      page++;
    }
    const hit = notes.find((n) => (n.body || "").trim().startsWith(marker));
    if (hit) {
      await curlJson(`${api}/merge_requests/${pr}/notes/${hit.id}`, { method: "PUT", headers, body: { body } });
      console.log(chalk.green(`pulse-notify: updated GitLab MR !${pr} note ${hit.id}`));
    } else {
      const created = await curlJson(`${api}/merge_requests/${pr}/notes`, { method: "POST", headers, body: { body } });
      console.log(chalk.green(`pulse-notify: created GitLab MR !${pr} note ${created.id || "(ok)"}`));
    }
    return;
  }
  // github: issues comments (marker model unchanged)
  // Find an existing Pulse comment to update instead of spamming duplicates.
  // Match on the marker prefix alone — author "type" is "Bot" only for CI
  // tokens; user-credential comments have user.type "User". The marker is
  // Pulse-specific, so it is the safer key.
  const existing = await (async () => {
    // Marker comments can sit beyond the first 100-comment page — page through
    // (100/page, ordered oldest-newest; a very old Pulse comment needs page 2+).
    for (let page = 1; page <= 10; page++) {
      const batch = await curlJson(`${api}/issues/${pr}/comments?per_page=100&page=${page}`, { headers });
      if (!Array.isArray(batch) || batch.length === 0) return undefined;
      const hit = batch.find((c) => c.body?.trim().startsWith(marker));
      if (hit) return hit;
      if (batch.length < 100) return undefined;
    }
    return undefined;
  })();
  if (existing) {
    await curlJson(`${api}/issues/comments/${existing.id}`, { method: "PATCH", headers, body: { body } });
    console.log(chalk.green(`pulse-notify: updated PR #${pr} comment ${existing.id}`));
  } else {
    const created = await curlJson(`${api}/issues/${pr}/comments`, { method: "POST", headers, body: { body } });
    console.log(chalk.green(`pulse-notify: created PR #${pr} comment ${created.id || "(ok)"}`));
  }
}

async function main() {
  // A supplied value-option without its operand is a misconfiguration, not a
  // silent fallback to the default report location.
  if (has("--outputDir") && argValue("--outputDir") === undefined) {
    console.error("pulse-notify: --outputDir requires a directory operand");
    process.exit(2);
  }
  const dir = argValue("--outputDir") || process.env.PULSE_REPORT_DIR || null;
  // Explicit modes have precedence over the ambient webhook-env fallback (1890):
  // --annotations with PULSE_WEBHOOK_URL set must emit annotations, not post.
  // An EMPTY PULSE_WEBHOOK_URL does not constitute a webhook mode either.
  if (has("--step-summary")) return doStepSummary(dir);
  if (has("--pr-comment")) return doPrComment(dir);
  if (has("--quarantine")) return doQuarantine(dir);
  if (has("--annotations")) return doAnnotations(dir);
  const envHook = process.env.PULSE_WEBHOOK_URL;
  const webhookMode =
    has("--webhook-url") || has("--webhook-template") || (envHook != null && envHook.trim() !== "");
  if (webhookMode) return doWebhook(dir);
  // Only --webhook-template was passed (no URL anywhere): doWebhook reports it.
  if (has("--webhook-url") || has("--webhook-template")) return doWebhook(dir);
  console.error("pulse-notify: pass --step-summary, --pr-comment, --quarantine, --annotations, or --webhook-url (see script header).");
  process.exit(2);
}

main().catch((e) => {
  console.error(chalk.red(`pulse-notify: ${e.message}`));
  process.exit(2);
});
