#!/usr/bin/env node
import * as fs from "fs/promises";
import path from "path";
import { getReporterConfig } from "./config-reader.mjs";
import { mergeSequentialReportsIfNeeded } from "./merge-sequential-reports.mjs";

// Use dynamic import for chalk as it's ESM only for prettier console logs
let chalk;
try {
  chalk = (await import("chalk")).default;
} catch (e) {
  chalk = {
    green: (t) => t,
    red: (t) => t,
    yellow: (t) => t,
    blue: (t) => t,
    bold: (t) => t,
  };
}

const DEFAULT_OUTPUT_DIR = "pulse-report";
const HISTORY_SUBDIR = "history"; // Subdirectory for historical JSON files
const HISTORY_FILE_PREFIX = "trend-";
const argv = process.argv.slice(2);
const argIndex = (flag) => argv.indexOf(flag);
const argValue = (flag) => (argIndex(flag) >= 0 ? argv[argIndex(flag) + 1] : undefined);
const MAX_HISTORY_FILES = 15; // Store last 15 runs
// Age-based pruning: --prune 90d deletes archives older than 90 days (takes
// precedence over the count-based keeps-15 default; both can coexist).
const PRUNE_ARG = argValue("--prune");
const PRUNE_DAYS = (() => {
  if (argIndex("--prune") < 0) return null; // flag absent → count-based default
  const m = typeof PRUNE_ARG === "string" ? PRUNE_ARG.match(/^([0-9]+)d?$/) : null;
  // Missing operand (trailing --prune) or a non-Nd value are both misconfigs.
  if (!m) {
    console.error(chalk.red("generate-trend: --prune expects a number of days, e.g. --prune 90d"));
    process.exit(2);
  }
  return parseInt(m[1], 10);
})();

const args = process.argv.slice(2);
let customOutputDir = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--outputDir" || args[i] === "-o") {
    customOutputDir = args[i + 1];
    break;
  }
}

async function archiveCurrentRunData() {
  const config = await getReporterConfig(customOutputDir);
  const outputDir = config.outputDir;
  const outputFile = config.outputFile;
  
  await mergeSequentialReportsIfNeeded(outputDir);
  const currentRunJsonPath = path.join(outputDir, outputFile);
  const historyDir = path.join(outputDir, HISTORY_SUBDIR);

  try {
    // 1. Ensure history directory exists
    await fs.mkdir(historyDir, { recursive: true });
    // console.log(chalk.blue(`History directory ensured at: ${historyDir}`));

    // 2. Read the current run's JSON data
    // console.log(chalk.blue(`Reading current run data from: ${currentRunJsonPath}`));
    let currentReportData;
    try {
      const jsonData = await fs.readFile(currentRunJsonPath, "utf-8");
      currentReportData = JSON.parse(jsonData);
      if (
        !currentReportData ||
        !currentReportData.run ||
        !currentReportData.run.timestamp
      ) {
        throw new Error(
          "Invalid current run JSON report structure. Missing 'run' or 'run.timestamp' data."
        );
      }
    } catch (error) {
      console.error(
        chalk.red(
          `Error reading or parsing current run JSON report at ${currentRunJsonPath}: ${error.message}`
        )
      );
      process.exit(1); // Exit if we can't read the source file
    }

    // 3. Determine the filename for the new history file
    // Ensure timestamp is a valid number before using getTime()
    let runTimestampMs;
    try {
      runTimestampMs = new Date(currentReportData.run.timestamp).getTime();
      if (isNaN(runTimestampMs)) {
        throw new Error(
          `Invalid timestamp value: ${currentReportData.run.timestamp}`
        );
      }
    } catch (dateError) {
      console.error(
        chalk.red(
          `Failed to parse timestamp '${currentReportData.run.timestamp}': ${dateError.message}`
        )
      );
      process.exit(1);
    }

    const newHistoryFileName = `${HISTORY_FILE_PREFIX}${runTimestampMs}.json`;
    const newHistoryFilePath = path.join(historyDir, newHistoryFileName);

    // Branch tag for per-branch baselines: explicit --branch wins, then the
    // report's own run.branch, then CI environment detection. Stored on the
    // ARCHIVE's run object (the reader side filters on it).
    // (indexOf == -1 must NOT resolve to argv[0] — guard with argValue-style lookup.)
    const branchFlagIdx = process.argv.indexOf("--branch");
    if (branchFlagIdx >= 0) {
      const operand = process.argv[branchFlagIdx + 1];
      if (!operand || operand === "--branch" || operand.startsWith("--")) {
        console.error(chalk.red('generate-trend: --branch requires a name operand (e.g. --branch "feature/login")'));
        process.exit(2);
      }
    }
    const archiveBranch =
      (branchFlagIdx >= 0 ? process.argv[branchFlagIdx + 1] : undefined) ||
      currentReportData?.run?.branch ||
      process.env.PULSE_BRANCH ||
      process.env.GITHUB_HEAD_REF ||
      process.env.GIT_BRANCH ||
      "";
    if (archiveBranch && currentReportData?.run) {
      currentReportData.run.branch = archiveBranch;
    }

    // 4. Write the current run's data to the new history file
    // console.log(chalk.blue(`Saving current run data to: ${newHistoryFilePath}`));
    await fs.writeFile(
      newHistoryFilePath,
      JSON.stringify(currentReportData, null, 2),
      "utf-8"
    );
    console.log(chalk.green(`Archived current run to: ${newHistoryFilePath}`));

    // 5. Prune old history files
    await pruneOldHistoryFiles(historyDir);
    await exportTrends(historyDir, path.dirname(historyDir));
  } catch (error) {
    console.error(
      chalk.red(`Error in archiveCurrentRunData: ${error.message}`)
    );
    // console.error(error.stack); // Uncomment for more detailed stack trace
    process.exit(1);
  }
}

async function pruneOldHistoryFiles(historyDir) {
  // console.log(chalk.blue(`Pruning old history files in ${historyDir} (keeping last ${MAX_HISTORY_FILES})...`));
  try {
    const files = await fs.readdir(historyDir);
    const historyJsonFiles = files
      .filter(
        (file) => file.startsWith(HISTORY_FILE_PREFIX) && file.endsWith(".json")
      )
      .map((file) => {
        const timestampPart = file
          .replace(HISTORY_FILE_PREFIX, "")
          .replace(".json", "");
        return { name: file, timestamp: parseInt(timestampPart, 10) };
      })
      .filter((file) => !isNaN(file.timestamp))
      .sort((a, b) => a.timestamp - b.timestamp); // Sort ascending (oldest first)

    const cutoff = PRUNE_DAYS != null ? Date.now() - PRUNE_DAYS * 24 * 60 * 60 * 1000 : null;
    let filesToDelete = [];
    if (cutoff != null) {
      filesToDelete = historyJsonFiles.filter((f) => f.timestamp < cutoff);
    } else if (historyJsonFiles.length > MAX_HISTORY_FILES) {
      filesToDelete = historyJsonFiles.slice(
        0,
        historyJsonFiles.length - MAX_HISTORY_FILES
      );
    }
    if (filesToDelete.length > 0) {
      console.log(
        chalk.yellow(
          `Found ${historyJsonFiles.length} history files. Pruning ${filesToDelete.length} oldest file(s)...`
        )
      );
      for (const fileMeta of filesToDelete) {
        const filePathToDelete = path.join(historyDir, fileMeta.name);
        try {
          await fs.unlink(filePathToDelete);
          // console.log(chalk.gray(`Deleted old history file: ${fileMeta.name}`));
        } catch (deleteError) {
          console.warn(
            chalk.yellow(
              `Could not delete old history file ${fileMeta.name}: ${deleteError.message}`
            )
          );
        }
      }
    } else {
      // console.log(chalk.green(`Found ${historyJsonFiles.length} history files. No pruning needed.`));
    }
  } catch (error) {
    console.warn(
      chalk.yellow(
        `Warning during history pruning in ${historyDir}: ${error.message}`
      )
    );
    // Don't exit for pruning errors, as saving the current run is more critical
  }
}

// Validate --export BEFORE any archive write/prune runs (fail-fast):
// a trailing --export or a bogus format must not complete side effects first.
argIndex("--export") >= 0 &&
  (() => {
    const fmt = argValue("--export");
    if (fmt !== undefined && fmt !== "csv" && fmt !== "json") {
      console.error(chalk.red(`generate-trend: --export expects csv or json (got "${fmt}")`));
      process.exit(2);
    }
    if (fmt === undefined && argIndex("--export") !== argv.length - 1 && !/^--?[a-z]/.test(argv[argIndex("--export") + 1] || "--")) {
      // operand exists but is another flag → user forgot the format
      console.error(chalk.red('generate-trend: --export requires a format operand (csv|json)'));
      process.exit(2);
    }
    if (fmt === undefined && argIndex("--export") === argv.length - 1 && argv.length > 1) {
      // trailing --export: default csv, but only when unambiguous — keep csv
      return;
    }
  })();

function csvCell(v) {
  let str = String(v ?? "");
  // OWASP CSV injection: a leading formula character (=+-@ plus tab/CR)
  // would execute in spreadsheet software. Neutralize before quoting —
  // quoting alone does not defang the prefix (2424-era CodeRabbit).
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  return /["\n,]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

async function exportTrends(historyDir, outDir) {
  const fmt = argIndex("--export") >= 0 ? (argValue("--export") || "csv") : null;
  if (!fmt) return;
  if (!["csv", "json"].includes(fmt)) {
    console.error(chalk.red(`generate-trend: --export expects csv or json (got "${fmt}")`));
    process.exit(2);
  }
  const files = (await fs.readdir(historyDir))
    .filter((f) => f.startsWith(HISTORY_FILE_PREFIX) && f.endsWith(".json"))
    .sort((a, b) => parseInt(a.slice(6), 10) - parseInt(b.slice(6), 10));
  const rows = [];
  for (const f of files) {
    try {
      const d = JSON.parse(await fs.readFile(path.join(historyDir, f), "utf-8"));
      const r = d.run || {};
      const total = r.totalTests ?? (d.results || []).length;
      rows.push({
        timestamp: new Date(r.timestamp ?? parseInt(f.slice(6), 10)).toISOString(),
        branch: r.branch ?? "",
        total,
        passed: r.passed ?? 0,
        failed: r.failed ?? 0,
        skipped: r.skipped ?? 0,
        flaky: r.flaky ?? 0,
        passRatePct: total ? Math.round(((r.passed ?? 0) + (r.flaky ?? 0)) / total * 1000) / 10 : "",
        durationMs: r.duration ?? "",
      });
    } catch { /* skip unreadable archive */ }
  }
  const out = fmt === "csv"
    ? ["timestamp,branch,total,passed,failed,skipped,flaky,passRatePct,durationMs"]
        .concat(rows.map((r) => Object.values(r).map(csvCell).join(",")))
        .join("\n")
    : JSON.stringify(rows, null, 2);
  const outFile = path.join(outDir, fmt === "csv" ? "pulse-trends.csv" : "pulse-trends.json");
  await fs.writeFile(outFile, out);
  console.log(chalk.blue(`Trend table exported: ${outFile} (${rows.length} run(s))`));
}

// Main execution
archiveCurrentRunData().catch((error) => {
  // Fallback catch, though critical errors in archiveCurrentRunData should exit
  if (process.exitCode === undefined || process.exitCode === 0) {
    // check if not already exited
    console.error(
      chalk.red.bold("An unexpected error occurred in history archiving:"),
      error
    );
    process.exit(1);
  }
});
