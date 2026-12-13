/**
 * `mcpm outdated` — show publication version differences for stored servers.
 *
 * Every registry read here is a live fetch; mcpm keeps no registry cache.
 *
 * This command deliberately makes NO claim about a server getting worse since you
 * installed it. It used to, by comparing a number frozen in `servers.json` against
 * a freshly computed one — but the two were never comparable, because every writer
 * of that number used different inputs. Measured against a fresh comparand of 60 on
 * an UNCHANGED server: `install` with an external scanner stored 80 (a permanent
 * false "regression" on every run), `import` stored 53 (so a real 7-point drop was
 * silently masked), and `update` stored nothing at all — it rebuilt the record
 * without the field, which killed the check outright for any server ever updated.
 *
 * `mcpm audit` is where degradation is reported. It re-scans servers in the mcpm store
 * against the current registry entry and reports the FINDING rather than a delta:
 * score, level and a finding count in the table, with severity, message and location
 * under `--json`/`--sarif`, plus an exit code.
 */

import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { checkUpdate, fetchUpdateEntries, hasOpaqueVersion, STORE_UP_TO_DATE, type UpdateCheck } from "./update-check.js";
import type { InstalledServer } from "../store/servers.js";
import type { ServerEntry } from "../registry/types.js";
import type { Finding } from "../scanner/tier1.js";
import type { TrustScore, TrustScoreInput } from "../scanner/trust-score.js";
import { levelColor, levelLabel, extractRegistryMeta } from "../utils/format-trust.js";
import { stdoutOutput } from "../utils/output.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OutdatedOptions {
  json?: boolean;
}

export interface OutdatedDeps {
  getInstalledServers: () => Promise<InstalledServer[]>;
  /** Must always fetch fresh (bypass cache). */
  getServer: (name: string) => Promise<ServerEntry>;
  scanTier1: (entry: ServerEntry) => Finding[];
  computeTrustScore: (input: TrustScoreInput) => TrustScore;
  output: (text: string) => void;
}

export interface DriftRow extends UpdateCheck {
  name: string;
  installedVersion: string;
  latestVersion: string | null;
  /** The LATEST version's score, from a fresh scan of the entry just fetched. */
  latestTrustScore: number | null;
  latestLevel: "safe" | "caution" | "risky" | null;
  /**
   * What to PRINT. Separate from `latestLevel`, which stays the raw scorer output so the
   * `--json` shape does not move: a consumer keying off `"caution"` keeps working, and
   * gets the honest verdict alongside instead of in place of it.
   */
  latestLevelLabel: string | null;
}

// ---------------------------------------------------------------------------
// Drift-check logic
// ---------------------------------------------------------------------------

/**
 * Compare installed servers against the registry and return drift rows.
 * Pure function — no I/O side effects beyond the injected deps.
 */
async function checkVersionDrift(
  installed: InstalledServer[],
  getServer: OutdatedDeps["getServer"],
  scanTier1: OutdatedDeps["scanTier1"],
  computeTrustScore: OutdatedDeps["computeTrustScore"]
): Promise<DriftRow[]> {
  const results = await fetchUpdateEntries(installed, getServer);
  return results.map(
    (outcome): DriftRow => {
      const { installed: s } = outcome;
      if (outcome.kind === "error") {
        return {
          name: s.name,
          installedVersion: s.version,
          latestVersion: null,
          latestTrustScore: null,
          latestLevel: null,
          latestLevelLabel: null,
          versionChange: "unknown",
          error: outcome.error,
        };
      }

      const { entry } = outcome;
      const latest = entry.server.version;
      const check = checkUpdate(s.version, entry);

      let findings: Finding[] = [];
      let latestScore: TrustScore;
      try {
        findings = scanTier1(entry);
        latestScore = computeTrustScore({
          findings,
          healthCheckPassed: null,
          hasExternalScanner: false,
          registryMeta: { ...extractRegistryMeta(entry), downloadCount: undefined },
        });
      } catch {
        return {
          name: s.name,
          installedVersion: s.version,
          latestVersion: latest,
          latestTrustScore: null,
          latestLevel: null,
          latestLevelLabel: null,
          versionChange: check.versionChange,
          error: check.error ?? "Trust assessment failed",
        };
      }

      return {
        name: s.name,
        installedVersion: s.version,
        latestVersion: latest,
        latestTrustScore: latestScore.score,
        latestLevel: latestScore.level,
        latestLevelLabel: levelLabel(latestScore),
        ...check,
      };
    }
  );
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleOutdated(
  options: OutdatedOptions,
  deps: OutdatedDeps
): Promise<void> {
  const { getInstalledServers, getServer, scanTier1, computeTrustScore, output } = deps;

  const installed = await getInstalledServers();

  if (installed.length === 0) {
    output(options.json ? "[]" : "No servers recorded in the mcpm store.");
    return;
  }

  const spinner = ora({ text: "Checking registry…", isSilent: !process.stdout.isTTY }).start();
  const rows = await checkVersionDrift(installed, getServer, scanTier1, computeTrustScore);
  spinner.stop();

  if (options.json) {
    output(JSON.stringify(rows, null, 2));
    return;
  }

  const errors = rows.filter((r) => r.error);
  const outdated = rows.filter((r) => !r.error && r.versionChange !== "none");

  for (const r of errors) {
    output(chalk.yellow(`  ${sanitizeForTerminal(r.name)}: ${sanitizeForTerminal(r.error ?? "")}`));
  }

  if (outdated.length === 0) {
    if (errors.length === 0) output(chalk.green(STORE_UP_TO_DATE));
    return;
  }

  output(chalk.bold("\nPublication version differences:"));
  const colWidth = Math.max(...outdated.map((r) => sanitizeForTerminal(r.name).length), 10);

  // Every surviving row has a version change, so this is one line per row. The
  // bracketed level is the LATEST version's, freshly scanned — not a comparison.
  for (const r of outdated) {
    const nameCol = chalk.white(sanitizeForTerminal(r.name).padEnd(colWidth));
    const diffColor =
      r.versionChange === "major" ? chalk.red
      : r.versionChange === "minor" ? chalk.yellow
      : chalk.cyan;
    const installedVer = sanitizeForTerminal(r.installedVersion);
    const latest = sanitizeForTerminal(r.latestVersion ?? "unknown");
    const trustStr = r.latestTrustScore !== null && r.latestLevelLabel
      ? `  [${levelColor(r.latestLevelLabel)}]`
      : "";
    const order = r.latestVersion !== null && hasOpaqueVersion(r.installedVersion, r.latestVersion) ? " (ordering unknown)" : "";
    output(`  ${nameCol}  ${chalk.yellow(installedVer)} → ${diffColor(latest)}${order}${trustStr}`);
  }

  output("\nVerify the intended versions before using mcpm update. It can apply changes with unknown ordering.");
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

export function registerOutdatedCommand(program: Command): void {
  program
    .command("outdated")
    .description("Show publication version differences for servers in the mcpm store")
    .option("--json", "Output raw JSON")
    .action(async (opts: { json?: boolean }) => {
      const { getInstalledServers } = await import("../store/servers.js");
      const { RegistryClient } = await import("../registry/client.js");
      const { scanTier1 } = await import("../scanner/tier1.js");
      const { computeTrustScore } = await import("../scanner/trust-score.js");

      const client = new RegistryClient();

      await handleOutdated({ json: opts.json }, {
        getInstalledServers,
        // RegistryClient has no internal cache, so calling getServer always fetches fresh.
        getServer: (name) => client.getServer(name),
        scanTier1,
        computeTrustScore,
        output: stdoutOutput,
      }).catch((err: Error) => {
        console.error(chalk.red(err.message));
        process.exit(1);
      });
    });
}
