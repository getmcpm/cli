/**
 * ConfigAdapter interface and McpServerEntry type.
 *
 * Each supported AI client has a concrete adapter that implements this
 * interface. Adapters handle all config file I/O, including atomic writes
 * and key-name differences between clients.
 */

import type { ClientId } from "../paths.js";

/**
 * A single MCP server entry as stored in a client config file.
 * Supports both stdio (command/args) and HTTP (url/headers) transport formats.
 */
export interface McpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface AddServerOptions {
  force?: boolean;
  expected?: unknown;
  onCommit?: (rollback: () => Promise<void>) => void;
}

/**
 * Common interface for all client config adapters.
 *
 * Adapters MUST:
 * - Preserve unmanaged keys in the config file (read-modify-write).
 * - Lock the complete read-modify-write transaction per config path.
 * - Use atomic writes: write to a unique .tmp file then rename.
 * - Return new objects — never mutate inputs.
 * - Throw descriptive errors for "already exists" and "not found" cases.
 */
export interface ConfigAdapter {
  readonly clientId: ClientId;

  /** Read-only native file-policy projection, when supported by this adapter. */
  planServerChange?(configPath: string, name: string, entry: McpServerEntry): Promise<import("../claude-policy.js").ClaudePolicyPlan>;

  /**
   * Read all MCP server entries from the config file. An entry that fails
   * shape validation is dropped rather than propagated; `onSkip` (name, raw) is
   * called for each drop — defaults to a stderr warning (see BaseAdapter).
   * Set requireExisting after a positive probe to treat disappearance as an error.
   */
  read(
    configPath: string,
    onSkip?: (name: string, raw: unknown) => void,
    options?: { requireExisting?: boolean },
  ): Promise<Record<string, McpServerEntry>>;

  /**
   * Add a new server entry. Throws if the server name already exists
   * (unless options.force is true, in which case it overwrites).
   * When supplied, expected must match the planned entry (including a raw
   * malformed entry during repair). Explicit undefined means absent.
   * onCommit receives a conditional rollback bound to this write, before unlock.
   * Creates the file (with correct structure) if it does not exist.
   */
  addServer(
    configPath: string,
    name: string,
    entry: McpServerEntry,
    options?: AddServerOptions
  ): Promise<void>;

  /** Remove a server entry. Throws if the server name is not found. */
  removeServer(configPath: string, name: string): Promise<void>;

  /** Set logical disabled state (Cursor and Gemini park the entry). Throws if not found. */
  setServerDisabled(configPath: string, name: string, disabled: boolean): Promise<void>;

  /**
   * Replace a server's entry with a transformed version (e.g., wrapped by
   * `mcpm guard enable`). Throws if the server name is not found. The
   * caller supplies the new entry; the adapter handles atomic write +
   * `.bak` backup with the same discipline as addServer. Guard supplies the
   * original entry as expected so a concurrent change cancels the replacement.
   */
  replaceServer(configPath: string, name: string, entry: McpServerEntry, expected?: McpServerEntry): Promise<void>;
}
