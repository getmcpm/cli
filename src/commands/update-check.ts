import semver from "semver";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import { describeRegistryError } from "../registry/errors.js";
import { assertPublication } from "../registry/package-coordinate.js";
import type { InstalledServer } from "../store/servers.js";
import type { ServerEntry } from "../registry/types.js";
import { assessServerStatus } from "../scanner/registry-status.js";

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
  if (!semver.valid(installed) || !semver.valid(latest)) return { versionChange: "unknown" };
  if (semver.lt(latest, installed)) {
    return {
      versionChange: "unknown",
      error: `Registry version ${latest} is older than installed version ${installed}; downgrade skipped`,
    };
  }
  const diff = semver.diff(installed, latest);
  if (!diff) return { versionChange: "none" };
  const change = diff.replace(/^pre/, "");
  return { versionChange: change === "major" || change === "minor" || change === "patch" ? change : "unknown" };
}
