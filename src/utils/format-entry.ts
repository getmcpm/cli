/**
 * Shared formatting helpers for McpServerEntry display.
 */

import type { McpServerEntry } from "../config/adapters/index.js";

/**
 * Returns the display string for an MCP server entry's command/URL column.
 *
 * @param entry    - The server entry to format.
 * @param fallback - String to return when neither url nor command is present.
 */
export function formatMcpEntryCommand(
  entry: McpServerEntry,
  fallback = "\u2014"
): string {
  if (entry.url) return entry.url;
  if (entry.command) {
    const args = entry.args?.join(" ") ?? "";
    return args ? `${entry.command} ${args}` : entry.command;
  }
  return fallback;
}

export interface McpEntryInventoryProjection {
  command: string;
  transport: "http" | "stdio" | "unknown";
  argumentCount: number;
}

/**
 * Returns the secret-safe connection metadata exposed by MCP inventory.
 *
 * URL credentials, queries and fragments and command paths/arguments belong to
 * local launch configuration, so this projection never copies them across the
 * MCP trust boundary.
 */
export function projectMcpEntryForInventory(
  entry: McpServerEntry,
  fallback = "unknown"
): McpEntryInventoryProjection {
  if (entry.url) {
    try {
      const url = new URL(entry.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { command: fallback, transport: "unknown", argumentCount: 0 };
      }
      return {
        command: `${url.origin}${url.pathname}`,
        transport: "http",
        argumentCount: 0,
      };
    } catch {
      return { command: fallback, transport: "unknown", argumentCount: 0 };
    }
  }

  if (entry.command) {
    const basename = entry.command.split(/[\\/]/).at(-1) || fallback;
    return {
      command: basename,
      transport: "stdio",
      argumentCount: entry.args?.length ?? 0,
    };
  }

  return { command: fallback, transport: "unknown", argumentCount: 0 };
}
