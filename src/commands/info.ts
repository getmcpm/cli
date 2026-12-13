/**
 * info command — displays selected registry metadata for a single MCP server.
 *
 * Exports:
 * - handleInfo() — pure handler function with injectable dependencies for testing
 * - registerInfo() — registers the command on a Commander program
 *
 * Architecture:
 * - NotFoundError is caught and displayed as a user-friendly message (no throw).
 * - All other errors propagate to the top-level error handler.
 * - No console.log — all output routed through deps.output() for testability.
 */

import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import type { RegistryClient } from "../registry/client.js";
import type { ServerEntry } from "../registry/types.js";
import type { EnvVar, Package, Remote } from "../registry/types.js";
import { NotFoundError } from "../registry/errors.js";
import { assessServerStatus } from "../scanner/registry-status.js";
import { OFFICIAL_META_KEY } from "../utils/format-trust.js";
import { stdoutOutput } from "../utils/output.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InfoOptions {
  json?: boolean;
}

export interface InfoDeps {
  registryClient: Pick<RegistryClient, "getServer">;
  output: (text: string) => void;
}

// ---------------------------------------------------------------------------
// Formatting helpers — pure functions
// ---------------------------------------------------------------------------

function formatDate(isoString: string | undefined): string {
  if (!isoString) return "—";
  return sanitizeForTerminal(isoString).slice(0, 10); // YYYY-MM-DD
}

function envVarRequired(ev: EnvVar): string {
  if (ev.isRequired === true) return chalk.red("required");
  return chalk.dim("optional");
}

function renderPackageSection(packages: Package[], lines: string[]): void {
  if (packages.length === 0) {
    lines.push(chalk.dim("  (no packages)"));
    return;
  }

  for (const pkg of packages) {
    lines.push(
      `  ${chalk.yellow(sanitizeForTerminal(pkg.registryType))}  ${sanitizeForTerminal(pkg.identifier)}  ${chalk.dim(sanitizeForTerminal(pkg.version ?? ""))}`
    );

    if (pkg.environmentVariables.length > 0) {
      lines.push("");
      lines.push(chalk.cyan("  Environment Variables:"));

      for (const ev of pkg.environmentVariables) {
        const req = envVarRequired(ev);
        const desc = ev.description ? chalk.dim(` — ${sanitizeForTerminal(ev.description)}`) : "";
        lines.push(`    ${chalk.white(sanitizeForTerminal(ev.name))}  [${req}]${desc}`);
      }
    }
  }
}

function renderRemotesSection(remotes: Remote[], lines: string[]): void {
  if (remotes.length === 0) return;

  lines.push("");
  lines.push(chalk.cyan("Remotes:"));

  for (const remote of remotes) {
    lines.push(`  ${chalk.yellow(sanitizeForTerminal(remote.type))}  ${sanitizeForTerminal(remote.url)}`);
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Core handler for `mcpm info <name>`.
 * NotFoundError is handled gracefully (prints message, no throw) and reported as
 * exit code 1. All other errors propagate to the caller.
 *
 * @returns the process exit code — 0 on success, 1 when the server is not found.
 */
export async function handleInfo(
  name: string,
  options: InfoOptions,
  deps: InfoDeps
): Promise<number> {
  const { registryClient, output } = deps;

  const spinner = ora({ text: "Fetching...", isSilent: !process.stdout.isTTY }).start();

  let entry: ServerEntry;
  try {
    entry = await registryClient.getServer(name);
  } catch (err) {
    spinner.stop();
    if (err instanceof NotFoundError) {
      // Exit 1, not 0: "the server you named does not exist" is a failed
      // invocation, the same condition `install`/`remove` already exit 1 for, and
      // docs/CONTRACTS.md says a command exits 1 when it cannot do what was asked.
      // Exiting 0 made `mcpm info X && <next step>` run the next step on a server
      // that is not there. The message and its stream (stdout) are unchanged.
      output(`Server '${sanitizeForTerminal(name, 1024)}' not found`);
      return 1;
    }
    throw err;
  }

  spinner.stop();

  const { server, _meta } = entry;
  const official = _meta?.[OFFICIAL_META_KEY] ?? {};

  // Flatten selected server and lifecycle fields into one JSON object.
  if (options.json === true) {
    const jsonData = {
      name: server.name,
      title: server.title ?? null,
      description: server.description ?? null,
      version: server.version,
      repository: server.repository ?? null,
      websiteUrl: server.websiteUrl ?? null,
      packages: server.packages,
      remotes: server.remotes ?? [],
      status: official?.status ?? null,
      publishedAt: official?.publishedAt ?? null,
      updatedAt: official?.updatedAt ?? null,
      isLatest: official?.isLatest ?? null,
    };
    output(JSON.stringify(jsonData, null, 2));
    return 0;
  }

  // Render the text summary.
  const divider = chalk.dim("─".repeat(60));
  const lines: string[] = [];

  lines.push(divider);
  lines.push(`${chalk.bold.white(sanitizeForTerminal(server.name, 1024))}  ${chalk.dim(`v${sanitizeForTerminal(server.version)}`)}`);

  // Registry-controlled free text — strip ANSI/OSC/control chars before it
  // reaches the terminal (chalk does not sanitize). See guard/sanitize.
  if (server.title) {
    lines.push(chalk.dim(sanitizeForTerminal(server.title)));
  }

  if (server.description) {
    lines.push("");
    lines.push(sanitizeForTerminal(server.description));
  }

  lines.push("");

  // Metadata row
  lines.push(chalk.cyan("Status:       ") + (official?.status ? sanitizeForTerminal(official.status) : "—"));
  lines.push(chalk.cyan("Published:    ") + formatDate(official?.publishedAt));

  if (server.repository) {
    lines.push(chalk.cyan("Repository:   ") + (server.repository.url ? sanitizeForTerminal(server.repository.url) : "—"));
  }

  if (server.websiteUrl) {
    lines.push(chalk.cyan("Website:      ") + sanitizeForTerminal(server.websiteUrl));
  }

  lines.push("");
  lines.push(chalk.cyan("Packages:"));
  renderPackageSection(server.packages, lines);

  renderRemotesSection(server.remotes ?? [], lines);

  lines.push("");
  lines.push(divider);
  if (!assessServerStatus(entry).blocks) {
    lines.push(chalk.dim(`Install with: `) + chalk.white(`mcpm install ${sanitizeForTerminal(name, 1024)}`));
    lines.push(divider);
  }

  output(lines.join("\n"));
  return 0;
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

/**
 * Registers the `info <name>` command on the given Commander program.
 */
export function registerInfo(program: Command): void {
  program
    .command("info <name>")
    .description("Show selected registry metadata for an MCP server")
    .option("--json", "Output selected fields as formatted JSON")
    .action(async (name: string, opts: { json?: boolean }) => {
      const { RegistryClient } = await import("../registry/client.js");
      const client = new RegistryClient();
      // process.exitCode (not process.exit): stdout may be a pipe, and exiting
      // outright can truncate unflushed output. Same discipline as guard inspect.
      process.exitCode = await handleInfo(
        name,
        { json: opts.json },
        { registryClient: client, output: stdoutOutput }
      );
    });
}
