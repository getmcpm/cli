import semver from "semver";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import type { ServerEntry } from "../registry/types.js";
import { assessServerStatus } from "../scanner/registry-status.js";

export interface UpdateCheck {
  versionChange: "none" | "patch" | "minor" | "major" | "unknown";
  error?: string;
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
