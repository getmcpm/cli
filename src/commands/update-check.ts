import { sanitizeForTerminal } from "../guard/sanitize.js";
import { describeRegistryError } from "../registry/errors.js";
import { assertPublication } from "../registry/package-coordinate.js";
import type { InstalledServer } from "../store/servers.js";
import type { ServerEntry } from "../registry/types.js";
import { assessServerStatus } from "../scanner/registry-status.js";

export const STORE_UP_TO_DATE = "Publication versions in the mcpm store are up to date. Check each client config separately.";

export interface UpdateCheck {
  versionChange: "none" | "patch" | "minor" | "major" | "unknown";
  error?: string;
}

export async function fetchUpdateEntries(
  servers: InstalledServer[],
  getServer: (name: string) => Promise<ServerEntry>
) {
  type FetchOutcome =
    | { kind: "ok"; installed: InstalledServer; entry: ServerEntry }
    | { kind: "error"; installed: InstalledServer; error: string };

  // Store removal and update reporting are keyed by name. Reject every
  // occurrence of a duplicate before the first one can become eligible.
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of servers) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }

  return Promise.all(
    servers.map(async (installed): Promise<FetchOutcome> => {
      if (duplicates.has(installed.name)) {
        return { kind: "error", installed, error: "Duplicate installation records for this name. Update skipped." };
      }
      try {
        const entry = await getServer(installed.name);
        assertPublication(entry, installed.name);
        return { kind: "ok", installed, entry };
      } catch (err) {
        // #92: a 404 (delisted) and an unparseable response are not "unavailable".
        return { kind: "error", installed, error: describeRegistryError(err).message };
      }
    })
  );
}

// Keep node-semver's optional v prefix and whitespace handling, but retain the
// digits: it rejects large core numbers and can round prerelease identifiers.
function parsePublicationVersion(version: string) {
  const match = typeof version === "string" && version.trim().match(
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
  );
  if (!match) return;
  const [, major, minor, patch, pre] = match;
  const prerelease = pre?.split(".") ?? [];
  if (prerelease.some((id) => /^0\d+$/.test(id))) return;
  return { major, minor, patch, prerelease };
}

function compareIdentifiers(a: string, b: string): number {
  if (a === b) return 0;
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  // Without leading zeroes, digit count resolves unequal lengths exactly.
  if (aNumeric && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : 1;
}

function comparePrereleases(a: string[], b: string[]): number {
  if (!a.length || !b.length) return b.length - a.length; // A release outranks any prerelease.
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIdentifiers(a[i], b[i]);
    if (order) return order;
  }
  return a.length - b.length;
}

/** A prerelease change can have a known order but an unknown change label. */
export function hasOpaqueVersion(installed: string, latest: string): boolean {
  return !parsePublicationVersion(installed) || !parsePublicationVersion(latest);
}

/** Compare publication versions, which can differ from the package versions. */
export function checkUpdate(installed: string, entry: ServerEntry): UpdateCheck {
  const status = assessServerStatus(entry);
  if (status.blocks) {
    return {
      versionChange: "unknown",
      error: `Deleted from the MCP registry${status.statusMessage ? ` (${sanitizeForTerminal(status.statusMessage)})` : ""}; update refused`,
    };
  }

  const latest = entry.server.version;
  if (installed === latest) return { versionChange: "none" };
  // Registry labels need not be SemVer. Keep showing distinct opaque labels as drift.
  const current = parsePublicationVersion(installed);
  const next = parsePublicationVersion(latest);
  if (!current || !next) return { versionChange: "unknown" };
  const change = (["major", "minor", "patch"] as const).find((key) => current[key] !== next[key]);
  const order = change
    ? compareIdentifiers(next[change], current[change])
    : comparePrereleases(next.prerelease, current.prerelease);
  if (order < 0) {
    return {
      versionChange: "unknown",
      error: `Registry version ${latest} is older than the stored version ${installed}; downgrade skipped`,
    };
  }
  if (order === 0) return { versionChange: "none" };
  // Preserve node-semver's change labels when a prerelease becomes stable.
  if (current.prerelease.length && !next.prerelease.length) {
    if (current.minor === "0" && current.patch === "0") return { versionChange: "major" };
    if (!change) return { versionChange: current.patch === "0" ? "minor" : "patch" };
  }
  return { versionChange: change ?? "unknown" };
}
