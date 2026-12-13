/**
 * `mcpm import` command — detect existing MCP server configs and offer to import them.
 *
 * Exports:
 * - handleImport()   — pure handler with injectable deps for testing
 * - registerImportCommand() — registers the command on a Commander program
 *
 * Architecture:
 * - All external I/O is injected via ImportDeps for full testability.
 * - Servers with the same name across multiple clients are de-duplicated into one
 *   InstalledServer entry whose `clients` array lists all clients.
 * - Immutable patterns used throughout — no mutation of input objects.
 */

import { Command } from "commander";
import chalk from "chalk";
import Table from "cli-table3";
import type { ClientId } from "../config/paths.js";
import { clientConfigNotDetected } from "../config/detector.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type { InstalledServer } from "../store/servers.js";
import type { ServerEntry } from "../registry/types.js";
import type { Finding } from "../scanner/tier1.js";
import type { TrustScore, TrustScoreInput } from "../scanner/trust-score.js";
import { formatMcpEntryCommand } from "../utils/format-entry.js";
import { stdoutOutput } from "../utils/output.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ImportOptions {
  yes?: boolean;
  client?: string;
}

export interface ImportDeps {
  detectClients: () => Promise<ClientId[]>;
  getAdapter: (clientId: ClientId) => ConfigAdapter;
  getConfigPath: (clientId: ClientId) => string;
  getInstalledServers: () => Promise<InstalledServer[]>;
  addToStore: (server: InstalledServer) => Promise<void>;
  confirm: (message: string) => Promise<boolean>;
  output: (text: string) => void;
  // #23: import must run the same tier-1 trust assessment that install does,
  // so importing a pre-existing malicious config does not silently legitimize
  // it. Both are injected (matching install's deps) for full testability.
  scanTier1: (server: ServerEntry) => Finding[];
  computeTrustScore: (input: TrustScoreInput) => TrustScore;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * A collected server entry with its source client.
 */
interface DiscoveredServer {
  readonly name: string;
  readonly clientId: ClientId;
  readonly entry: McpServerEntry;
}

/**
 * Reads servers from a single client adapter, swallowing errors so that one
 * broken config file doesn't prevent processing the rest.
 */
async function readClientServers(
  clientId: ClientId,
  deps: ImportDeps,
  // #59: names read() dropped for failing shape validation. Import is the
  // first-run "bring my existing setup in" path, so an entry that silently
  // never appears in the pick-list is the worst place to stay quiet.
  unreadable?: string[]
): Promise<DiscoveredServer[] | null> {
  try {
    const adapter = deps.getAdapter(clientId);
    const configPath = deps.getConfigPath(clientId);
    const servers = await adapter.read(configPath, (name) => {
      if (unreadable && !unreadable.includes(name)) unreadable.push(name);
    });
    return Object.entries(servers).map(([name, entry]) => ({
      name,
      clientId,
      entry: { ...entry },
    }));
  } catch {
    return null;
  }
}

/**
 * Collects all servers from the given clients and de-duplicates by server name.
 * If the same server name appears in multiple clients, a single entry is returned
 * with all contributing client IDs and only the first readable definition.
 */
function deduplicateServers(discovered: DiscoveredServer[]): Array<{
  name: string;
  clients: ClientId[];
  entry: McpServerEntry;
}> {
  const map = new Map<string, { clients: ClientId[]; entry: McpServerEntry }>();

  for (const { name, clientId, entry } of discovered) {
    const existing = map.get(name);
    if (existing) {
      // Immutable update — create a new clients array
      map.set(name, {
        clients: [...existing.clients, clientId],
        entry: existing.entry,
      });
    } else {
      map.set(name, { clients: [clientId], entry: { ...entry } });
    }
  }

  return Array.from(map.entries()).map(([name, val]) => ({
    name,
    clients: val.clients,
    entry: val.entry,
  }));
}

// ---------------------------------------------------------------------------
// Trust assessment (#23)
// ---------------------------------------------------------------------------

/**
 * Map a discovered IDE-config entry (command/args/env or url/headers) into the
 * minimal registry-shaped `ServerEntry` that the tier-1 scanner understands.
 *
 * The scanner checks the server name, runtime arguments and environment
 * names. It does not inspect endpoint URLs. Its remote header check needs
 * descriptions, which this projection does not supply.
 *
 * Pure — never mutates the input entry.
 */
function toServerEntry(name: string, entry: McpServerEntry): ServerEntry {
  const environmentVariables = Object.keys(entry.env ?? {}).map((key) => ({
    name: key,
  }));
  const runtimeArguments = [...(entry.args ?? [])];

  const remotes = entry.url
    ? [
        {
          type: "streamable-http",
          url: entry.url,
          headers: Object.keys(entry.headers ?? {}).map((key) => ({ name: key })),
        },
      ]
    : undefined;

  return {
    server: {
      name,
      version: "unknown",
      packages: [
        {
          registryType: "unknown",
          identifier: name,
          environmentVariables,
          runtimeArguments,
        },
      ],
      ...(remotes ? { remotes } : {}),
    },
  } as ServerEntry;
}

/**
 * Run a tier-1 trust assessment on a single discovered server. No network or
 * external scanner is used here (import is offline-only), so the score is
 * computed from static findings + neutral metadata.
 *
 * Returns both the findings and the score. The warning decision keys off the
 * findings (the genuine offline security signal) rather than the absolute
 * level: imports structurally lack a health check and registry metadata, so a
 * finding-free server still lands at "caution" — warning on level alone would
 * be noise on every import.
 */
function assessImport(
  name: string,
  entry: McpServerEntry,
  deps: ImportDeps
): { findings: Finding[]; trustScore: TrustScore } {
  const findings = deps.scanTier1(toServerEntry(name, entry));
  const input: TrustScoreInput = {
    findings,
    healthCheckPassed: null, // health check not run during import
    hasExternalScanner: false, // import is offline; tier-2 is not run
    registryMeta: {}, // imported servers have no trusted registry metadata
  };
  return { findings, trustScore: deps.computeTrustScore(input) };
}

/** Highest severity present in a findings list, or undefined when empty. */
function topSeverity(findings: Finding[]): Finding["severity"] | undefined {
  const order: Finding["severity"][] = ["critical", "high", "medium", "low"];
  return order.find((sev) => findings.some((f) => f.severity === sev));
}

// ---------------------------------------------------------------------------
// Core handler
// ---------------------------------------------------------------------------

/**
 * Core logic for `mcpm import`.
 */
export async function handleImport(
  options: ImportOptions,
  deps: ImportDeps
): Promise<void> {
  const { output } = deps;

  // Determine which clients to scan
  const allClients = await deps.detectClients();
  const clientsToScan: ClientId[] = options.client
    ? ([options.client] as ClientId[]).filter((c) => allClients.includes(c))
    : allClients;

  if (options.client && clientsToScan.length === 0) {
    throw new Error(clientConfigNotDetected(options.client));
  }

  // Read servers from each client — in parallel
  const unreadable: string[] = [];
  const perClientResults = await Promise.all(
    clientsToScan.map((clientId) => readClientServers(clientId, deps, unreadable))
  );
  const discovered: DiscoveredServer[] = perClientResults.flatMap(result => result ?? []);
  const unreadableClients = clientsToScan.filter((_, i) => perClientResults[i] === null);
  for (const client of unreadableClients) {
    output(chalk.yellow(`${client} config could not be read and was not imported. Run \`mcpm doctor\` for details.`));
  }

  // De-duplicate by server name
  const uniqueServers = deduplicateServers(discovered);

  // #59: report BEFORE the empty-result return below — "No existing MCP servers
  // found" is a false statement when the only entries present were unreadable.
  // Only names NO client could supply are actually un-importable: a well-formed
  // copy in another client makes the server importable regardless.
  const importable = new Set(uniqueServers.map((s) => s.name));
  const omitted = unreadable.filter((n) => !importable.has(n));
  if (omitted.length > 0) {
    output(
      chalk.yellow(
        `${omitted.length} server ${omitted.length === 1 ? "entry does" : "entries do"} ` +
          `not match the expected shape and cannot be imported: ` +
          `${omitted.map((n) => sanitizeForTerminal(n)).join(", ")}. ` +
          `Run \`mcpm doctor\` for details.`
      )
    );
  }

  if (uniqueServers.length === 0) {
    // #59: "No existing MCP servers found" contradicts the warning above when
    // unreadable entries were the only ones present — servers WERE found, mcpm
    // just could not read them.
    if (clientsToScan.length === 0) {
      output(chalk.yellow("No supported client configs detected."));
      return;
    }
    const scope = options.client ? `the ${options.client} config` : "the checked configs";
    output(
      chalk.yellow(
        unreadableClients.length > 0
          ? "No importable MCP servers found — some client configs could not be read."
          : omitted.length > 0
            ? "No importable MCP servers found — every entry present failed shape validation."
            : `No importable MCP servers found in ${scope}.`
      )
    );
    return;
  }

  // Display table
  const table = new Table({
    head: [chalk.bold("Clients"), chalk.bold("Server Name"), chalk.bold("Command / url (first client)")],
    style: { head: ["cyan"] },
  });

  for (const { name, clients, entry } of uniqueServers) {
    table.push([
      clients.join(", "),
      sanitizeForTerminal(name),
      sanitizeForTerminal(formatMcpEntryCommand(entry, "(no command)")),
    ]);
  }

  output(table.toString());
  output("The preview uses the first listed client for each name. Only new names receive an offline scan of that definition.");
  output("The preview uses the url field. Gemini httpUrl is omitted. The offline scan does not inspect endpoint URLs.");
  output("");

  // Determine which are already tracked
  const installedServers = await deps.getInstalledServers();
  const trackedNames = new Set(installedServers.map((s) => s.name));
  const newServers = uniqueServers.filter((s) => !trackedNames.has(s.name));
  const alreadyTrackedCount = uniqueServers.length - newServers.length;

  const promptMessage = newServers.length === 0
    ? "All names are already tracked (0 new servers). Finish without adding records?"
    : `Import ${newServers.length} new server${newServers.length === 1 ? "" : "s"} into the mcpm store? ` +
      "Local names may be ineligible for registry audits and updates.";

  // Confirm (skip if --yes)
  let shouldImport = options.yes ?? false;
  if (!shouldImport) {
    shouldImport = await deps.confirm(promptMessage);
  }

  if (!shouldImport) {
    output(chalk.yellow("Import cancelled. No changes made."));
    return;
  }

  // Import new servers — each gets a tier-1 trust assessment (#23) so that
  // importing a malicious pre-existing config does not silently legitimize it.
  const now = new Date().toISOString();
  let lowTrustCount = 0;
  for (const { name, clients, entry } of newServers) {
    const { findings, trustScore } = assessImport(name, entry, deps);

    // Warn on actual tier-1 findings (the offline security signal). The
    // absolute "level" is structurally depressed for imports (no health check,
    // no registry metadata), so warning on level alone would fire on every
    // import — see assessImport().
    const severity = topSeverity(findings);
    if (severity !== undefined) {
      lowTrustCount += 1;
      const critical = severity === "critical" || severity === "high";
      const color = critical ? chalk.red : chalk.yellow;
      const label = critical ? "WARNING" : "CAUTION";
      const safeName = sanitizeForTerminal(name);
      output(
        color(
          `${label}: "${safeName}" has ${findings.length} security finding` +
          `${findings.length === 1 ? "" : "s"} ` +
          `(trust ${trustScore.score}/${trustScore.maxPossible}, top severity: ${severity}). ` +
          `Review the imported configuration in ${clients[0]}. ${chalk.bold("mcpm audit")} separately checks registry metadata for stored names it can resolve.`
        )
      );
    }

    const server: InstalledServer = {
      name,
      version: "unknown",
      clients: [...clients],
      installedAt: now,
    };
    await deps.addToStore(server);
  }

  const importedCount = newServers.length;
  output(
    chalk.green(
      `Imported ${importedCount} server${importedCount === 1 ? "" : "s"}. ` +
      `Skipped ${alreadyTrackedCount} already tracked.`
    )
  );
  if (lowTrustCount > 0) {
    output(
      chalk.yellow(
        `${lowTrustCount} imported server${lowTrustCount === 1 ? "" : "s"} ` +
        `flagged with low trust findings — review the warnings above.`
      )
    );
  }
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

export function registerImportCommand(program: Command): void {
  program
    .command("import")
    .description("Detect existing MCP server configs and import them into mcpm management")
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-c, --client <id>", "Only import from this specific client")
    .action(async (opts: { yes?: boolean; client?: string }) => {
      const { detectInstalledClients } = await import("../config/detector.js");
      const { getConfigPath } = await import("../config/paths.js");
      const { getAdapter } = await import("../config/index.js");
      const { getInstalledServers, addInstalledServer } = await import("../store/servers.js");
      const { scanTier1 } = await import("../scanner/tier1.js");
      const { computeTrustScore } = await import("../scanner/trust-score.js");
      const { confirm } = await import("@inquirer/prompts");

      const deps: ImportDeps = {
        detectClients: detectInstalledClients,
        getAdapter,
        getConfigPath,
        getInstalledServers,
        addToStore: addInstalledServer,
        confirm: (message: string) => confirm({ message }),
        output: stdoutOutput,
        scanTier1,
        computeTrustScore,
      };

      await handleImport({ yes: opts.yes, client: opts.client }, deps).catch(
        (err: Error) => {
          process.stderr.write(chalk.red(err.message) + "\n");
          process.exit(1);
        }
      );
    });
}
