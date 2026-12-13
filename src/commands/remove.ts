/**
 * `mcpm remove <name>` command handler.
 *
 * Removes a named MCP server from all (or a specific) installed client config
 * files and from the mcpm store.
 *
 * All external dependencies are injected for testability.
 */

import type { ClientId } from "../config/paths.js";
import type { ConfigAdapter } from "../config/adapters/index.js";
import type { detectInstalledClients } from "../config/detector.js";
import type { getConfigPath } from "../config/paths.js";
import { InstalledServerNotFoundError, type removeInstalledServer } from "../store/servers.js";

// ---------------------------------------------------------------------------
// Deps interface
// ---------------------------------------------------------------------------

export interface RemoveDeps {
  detectClients: typeof detectInstalledClients;
  getAdapter: (clientId: ClientId) => ConfigAdapter;
  getConfigPath: typeof getConfigPath;
  removeFromStore: typeof removeInstalledServer;
  confirm: (message: string) => Promise<boolean>;
  output: (text: string) => void;
}

export interface RemoveOptions {
  yes?: boolean;
  client?: string;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Core logic for `mcpm remove <name>`.
 * Returns without throwing on successful removal or cancelled prompt.
 * Throws a descriptive Error for invalid inputs.
 */
export async function removeHandler(
  name: string,
  options: RemoveOptions,
  deps: RemoveDeps
): Promise<void> {
  const { detectClients, getAdapter, getConfigPath, removeFromStore, confirm, output } = deps;

  // 1. Detect which clients are installed.
  let installedClients = await detectClients();

  // 2. Apply --client filter if provided.
  if (options.client !== undefined) {
    const targetClient = options.client as ClientId;
    if (!installedClients.includes(targetClient)) {
      throw new Error(clientConfigNotDetected(targetClient));
    }
    installedClients = [targetClient];
  }

  // 3. For each client, check if the server is present.
  const clientsWithServer: ClientId[] = [];

  for (const clientId of installedClients) {
    const adapter = getAdapter(clientId);
    const configPath = getConfigPath(clientId);
    // #23 follow-up: read() drops an entry that fails shape validation, but
    // removeServer() operates on the raw config and would still find + remove
    // it — without this, a malformed entry (the exact thing a user reaches
    // for `remove` to clean up) reports "not found" and can't be removed.
    let sawTarget = false;
    const servers = await adapter.read(configPath, (skippedName) => {
      if (skippedName === name) sawTarget = true;
    });

    if (Object.prototype.hasOwnProperty.call(servers, name) || sawTarget) {
      clientsWithServer.push(clientId);
    }
  }

  // 4. Handle not-found case.
  if (clientsWithServer.length === 0) {
    if (installedClients.length === 0) throw new Error("No supported client configs detected.");
    const scope = options.client ? `client "${options.client}"` : "the checked client configs";
    throw new Error(`Server '${name}' not found in ${scope}.`);
  }

  // 5. Confirm removal (unless --yes).
  if (options.yes !== true) {
    const clientList = clientsWithServer.join(", ");
    const message = `Remove '${name}' from ${clientList} and clear all matching store records across clients?`;

    const confirmed = await confirm(message);
    if (!confirmed) {
      output("Removal cancelled.");
      return;
    }
  }

  // 6. Remove from each client config.
  for (const clientId of clientsWithServer) {
    const adapter = getAdapter(clientId);
    const configPath = getConfigPath(clientId);
    await adapter.removeServer(configPath, name);
  }

  // 7. Remove from store (non-fatal if already absent).
  try {
    await removeFromStore(name);
  } catch (error) {
    if (!(error instanceof InstalledServerNotFoundError)) throw error;
  }

  // 8. Report success.
  const removed = clientsWithServer.join(", ");
  output(`Removed '${name}' from ${removed}. Cleared any matching store records across clients.`);
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command } from "commander";
import chalk from "chalk";
import { clientConfigNotDetected, detectInstalledClients as _detectClients } from "../config/detector.js";
import { getConfigPath as _getConfigPath } from "../config/paths.js";
import { removeInstalledServer as _removeFromStore } from "../store/servers.js";
import { getAdapter as getAdapterDefault } from "../config/index.js";
import { confirm } from "../utils/confirm.js";
import { stdoutOutput } from "../utils/output.js";

export function registerRemoveCommand(program: Command): void {
  program
    .command("remove <name>")
    .description("Remove an MCP server from client configs and clear all matching store records")
    .option("-y, --yes", "skip confirmation prompt")
    .option("-c, --client <id>", "Limit config edits to this client. Store removal still applies across clients.")
    .action(async (name: string, options: RemoveOptions) => {
      const deps: RemoveDeps = {
        detectClients: _detectClients,
        getAdapter: getAdapterDefault,
        getConfigPath: _getConfigPath,
        removeFromStore: _removeFromStore,
        confirm,
        output: stdoutOutput,
      };

      try {
        await removeHandler(name, options, deps);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}
