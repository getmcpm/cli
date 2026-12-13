/**
 * Probe known client config paths. A path check cannot establish whether
 * the client application is installed or its configuration can be parsed.
 */

import { access } from "fs/promises";
import { CLIENT_IDS, getConfigPath } from "./paths.js";
import type { ClientId } from "./paths.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import { isEnoent } from "../utils/fs.js";

export function clientConfigNotDetected(client: string): string {
  return `Config for client "${sanitizeForTerminal(client)}" not detected. Check the client ID, config path and permissions.`;
}

/**
 * Returns the list of client IDs whose config files exist and are accessible.
 * Clients with inaccessible or non-existent config files are excluded.
 *
 * Always returns a fresh array — callers may mutate their copy safely.
 */
export function detectInstalledClients(): Promise<ClientId[]> {
  return detectConfigClients(false);
}

/** Retain failed probes so read-only commands can report incomplete coverage. */
export function detectClientConfigCandidates(): Promise<ClientId[]> {
  return detectConfigClients(true);
}

async function detectConfigClients(includeUnreadable: boolean): Promise<ClientId[]> {
  const results = await Promise.all(
    CLIENT_IDS.map(async (clientId) => {
      try {
        await access(getConfigPath(clientId));
        return clientId;
      } catch (err) {
        return includeUnreadable && !isEnoent(err) ? clientId : null;
      }
    })
  );

  return results.filter((id): id is ClientId => id !== null);
}
