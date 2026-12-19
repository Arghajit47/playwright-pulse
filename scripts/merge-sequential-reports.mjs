import * as fs from "fs/promises";
import * as path from "path";

import { getReporterConfig } from "./config-reader.mjs";

/**
 * Reads all `<outputFile>-*.json` files in the `pulse-results` directory
 * and merges them into a single `<outputFile>.json`.
 * It resolves duplicate tests using exactly the same logic as the reporter.
 * 
 * @param {string} customOutputDir The base report directory override (from CLI).
 * @param {boolean} forceMerge Try to merge regardless of config.resetOnEachRun (used by sharded merge).
 */
export async function mergeSequentialReportsIfNeeded(customOutputDir, forceMerge = false) {
  const config = await getReporterConfig(customOutputDir);

  // This logic should ONLY run if resetOnEachRun is disabled, UNLESS we are forcing it 
  // (e.g. recovering orphaned shards in merge-pulse-report.mjs).
  if (config.resetOnEachRun && !forceMerge) {
    return;
  }

  const individualReportsSubDir = config.individualReportsSubDir;
  const baseOutputFile = config.outputFile;
  
  // If customOutputDir is provided, it might be an absolute path to a shard. Use it directly if it is absolute.
  // Otherwise, fall back to the config's outputDir (which is resolved relative to CWD).
  const outputDir = customOutputDir && path.isAbsolute(customOutputDir) 
    ? customOutputDir 
    : config.outputDir;

  const pulseResultsDir = path.join(outputDir, individualReportsSubDir);
  const finalOutputPath = path.join(outputDir, baseOutputFile);

  // Use the actual outputFile name as seed for shard files (e.g. "results.json" -> "results-")
  const shardPrefix = baseOutputFile.replace(".json", "-");

  let reportFiles;
  try {
    const allFiles = await fs.readdir(pulseResultsDir);
    reportFiles = allFiles.filter(
      (file) =>
        file.startsWith(shardPrefix) && file.endsWith(".json"),
    );
  } catch (error) {
    if (error.code === "ENOENT") {
      // No individual reports directory found, which is completely fine/normal
      return;
    }
    console.error(
      `Pulse Reporter: Error reading directory ${pulseResultsDir}:`,
      error,
    );
    return;
  }

  if (reportFiles.length === 0) {
    // No matching JSON report files found to merge
    return;
  }

  console.log(
    `\n🔄 Merging ${reportFiles.length} sequential test run(s) from '${individualReportsSubDir}'...`,
  );

  const allResultsFromAllFiles = [];
  let latestTimestamp = new Date(0);
  let lastRunEnvironment = undefined;
  let totalDuration = 0;

  for (const file of reportFiles) {
    const filePath = path.join(pulseResultsDir, file);
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const json = JSON.parse(content);

      let currentRunId = `run-${Date.now()}`;
      if (json.run) {
        if (json.run.id) currentRunId = json.run.id;
        
        const runTimestamp = new Date(json.run.timestamp);
        if (runTimestamp > latestTimestamp) {
          latestTimestamp = runTimestamp;
          lastRunEnvironment = json.run.environment || undefined;
        }
      }

      if (json.results) {
        // Tag each result with its runId to ensure we can sum them up if they have same IDs but different runs
        const resultsWithRunId = json.results.map((r) => ({
          ...r,
          runId: currentRunId,
        }));
        allResultsFromAllFiles.push(...resultsWithRunId);
      }
    } catch (err) {
      console.warn(
        `Pulse Reporter: Could not parse report file ${filePath}. Skipping. Error: ${err.message}`,
      );
    }
  }

  // Legacy single-run files recorded basename-only spec paths (e.g. "x.spec.ts")
  // while newer runs store the full repo-relative path ("tests/x.spec.ts").
  // Two coexistence shapes must be told apart (CodeRabbit 1453 vs 2439):
  //   • WITHIN one run, both "x.spec.ts" AND "tests/x.spec.ts" appear — two
  //     DISTINCT files; identity is not established, preserve both.
  //   • ACROSS runs, a bare basename in older runs maps to exactly one
  //     qualified path never duplicated inside any single run — the reporter
  //     moved the file; upgrade so one spec doesn't split into two chart
  //     totals.
  const qualified = [...new Set(allResultsFromAllFiles.map((r) => r.spec_file).filter((f) => f && f.includes("/")))];
  const basenameCounts = new Map();
  for (const p of qualified) {
    const b = path.basename(p);
    basenameCounts.set(b, (basenameCounts.get(b) || 0) + 1);
  }
  // basename → runIds where it appears BARE, and → runIds carrying the qualified form
  const bareRuns = new Map();
  const qualifiedRuns = new Map();
  for (const r of allResultsFromAllFiles) {
    const f = r.spec_file;
    if (!f) continue;
    const bucket = f.includes("/") ? qualifiedRuns : bareRuns;
    if (!bucket.has(f)) bucket.set(f, new Set());
    bucket.get(f).add(r.runId);
  }
  for (const r of allResultsFromAllFiles) {
    const f = r.spec_file;
    if (!f || f.includes("/")) continue;
    const hits = qualified.filter((p) => path.basename(p) === f);
    if (hits.length !== 1 || basenameCounts.get(f) !== 1) continue;
    // Coexistence ANYWHERE in the inputs — the bare runs for this basename
    // intersecting the candidate's qualified runs — means the two keys are
    // distinct files: preserve the basename across ALL runs, including
    // bare-only runs, which would otherwise inherit the other spec's
    // durations (CodeRabbit re-review).
    const qualifiedRunSet = qualifiedRuns.get(hits[0]) || new Set();
    const bareRunSet = bareRuns.get(f) || new Set();
    if ([...bareRunSet].some((id) => qualifiedRunSet.has(id))) continue;
    r.spec_file = hits[0];
  }

  // The results from individual run JSONs are already finalized and deduplicated by their own run's reporter.
  // We simply concatenate them. The runId tag ensures tests across runs remain distinguishable.
  const finalMergedResults = allResultsFromAllFiles;

  totalDuration = finalMergedResults.reduce(
    (acc, r) => acc + (r.duration || 0),
    0,
  );

  const combinedRun = {
    id: `run-${Date.now()}`,
    timestamp: latestTimestamp.toISOString(),
    environment: lastRunEnvironment,
    totalTests: finalMergedResults.length,
    passed: finalMergedResults.filter(
      (r) => (r.final_status || r.status) === "passed",
    ).length,
    failed: finalMergedResults.filter(
      (r) => (r.final_status || r.status) === "failed",
    ).length,
    skipped: finalMergedResults.filter(
      (r) => (r.final_status || r.status) === "skipped",
    ).length,
    flaky: finalMergedResults.filter(
      (r) => (r.final_status || r.status) === "flaky",
    ).length,
    duration: totalDuration,
  };

  const finalReport = {
    run: combinedRun,
    results: finalMergedResults,
    metadata: {
      generatedAt: new Date().toISOString(),
    },
  };

  try {
    await fs.writeFile(
      finalOutputPath,
      JSON.stringify(
        finalReport,
        (key, value) => {
          if (value instanceof Date) return value.toISOString();
          return value;
        },
        2,
      ),
    );
    console.log(
      `✅ Merged report with ${finalMergedResults.length} total results saved to ${finalOutputPath}`,
    );

    // Clean up the pulse-results directory after a successful merge
    try {
      await fs.rm(pulseResultsDir, { recursive: true, force: true });
      console.log(
        `🧹 Cleaned up temporary reports directory at ${pulseResultsDir}`,
      );
    } catch (cleanupErr) {
      console.warn(
        `Pulse Reporter: Could not clean up individual reports directory. Error: ${cleanupErr.message}`,
      );
    }
  } catch (err) {
    console.error(
      `Pulse Reporter: Failed to write final merged report to ${finalOutputPath}. Error: ${err.message}`,
    );
  }
}
