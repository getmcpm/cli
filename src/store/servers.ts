/**
 * Tracks installed MCP servers in ~/.mcpm/servers.json.
 */

import { readJson, writeJson } from "./index.js";
import { withStoreLock } from "./atomic.js";
import type { ClientId } from "../config/paths.js";

const FILENAME = "servers.json";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const SERVERS_SCHEMA_VERSION = 2;

export class InstalledServerNotFoundError extends Error {}

export interface InstalledServer {
  name: string;
  version: string;
  clients: ClientId[];
  installedAt: string; // ISO 8601 timestamp
}

interface ServersFile {
  mcpmSchemaVersion: number;
  servers: InstalledServer[];
}

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/**
 * Returns all installed servers. Returns an empty array if none are stored.
 * Handles both legacy array format (schema v1) and current object format (v2).
 * Each call returns a fresh array.
 */
export async function getInstalledServers(): Promise<InstalledServer[]> {
  const raw = await readJson<InstalledServer[] | ServersFile>(FILENAME);
  if (raw === null) return [];
  // Legacy format: bare array (schema v1)
  if (Array.isArray(raw)) return [...raw];
  return [...raw.servers];
}

function buildFile(servers: InstalledServer[]): ServersFile {
  return { mcpmSchemaVersion: SERVERS_SCHEMA_VERSION, servers };
}

/**
 * Appends a server to the installed list. Does not mutate the input object.
 */
export async function addInstalledServer(
  server: InstalledServer
): Promise<void> {
  // Locked read-modify-write: `serve` mode wires this as a live MCP tool handler
  // that can race a CLI invocation, so an unlocked RMW would lost-update.
  await withStoreLock(async () => {
    const current = await getInstalledServers();
    await writeJson(FILENAME, buildFile([...current, { ...server }]));
  });
}

/**
 * Removes a server by name. Throws if the server is not found.
 */
export async function removeInstalledServer(name: string): Promise<void> {
  await withStoreLock(async () => {
    const current = await getInstalledServers();
    const index = current.findIndex((s) => s.name === name);

    if (index === -1) {
      throw new InstalledServerNotFoundError(`Server "${name}" not found in installed servers list.`);
    }

    await writeJson(FILENAME, buildFile(current.filter((s) => s.name !== name)));
  });
}

/** Remove exactly one record previously returned to addInstalledServer. */
export async function removeInstalledServerRecord(server: InstalledServer): Promise<boolean> {
  return withStoreLock(async () => {
    const current = await getInstalledServers();
    const index = current.findIndex((candidate) =>
      candidate.name === server.name &&
      candidate.version === server.version &&
      candidate.installedAt === server.installedAt &&
      candidate.clients.length === server.clients.length &&
      candidate.clients.every((client, clientIndex) => client === server.clients[clientIndex])
    );
    if (index === -1) {
      return false;
    }
    await writeJson(
      FILENAME,
      buildFile(current.filter((_candidate, candidateIndex) => candidateIndex !== index)),
    );
    return true;
  });
}
