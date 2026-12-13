/**
 * `mcpm diff` command handler.
 *
 * Compares installed MCP server state across all detected clients
 * against the declared state in mcpm.yaml + mcpm-lock.yaml.
 *
 * Shows: missing servers (in yaml, not installed), extra servers
 * (installed, not in yaml), URL differences and locked trust scores.
 * Registry rows compare only the first readable entry's package version
 * with the locked MCP publication version. No fresh trust check runs.
 *
 * Exports:
 * - handleDiff()           — injectable handler for testing
 * - registerDiffCommand()  — Commander registration
 */

import type { ClientId } from "../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type {
  StackFile,
  LockFile,
  LockedServer,
} from "../stack/schema.js";
import { lockPathFor } from "../stack/paths.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import {
  parseStackFile,
  parseLockFile,
  isLockedRegistryServer,
  isUrlServer,
} from "../stack/schema.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DiffOptions {
  stackFile?: string;
  json?: boolean;
}

export interface DiffDeps {
  detectClients: () => Promise<ClientId[]>;
  getAdapter: (clientId: ClientId) => Pick<ConfigAdapter, "read">;
  getPath: (clientId: ClientId) => string;
  output: (text: string) => void;
}

// #59: "unreadable" is distinct from "missing" on purpose. A declared server
// whose client entry failed read()'s shape validation IS installed — reporting
// it missing sends the user to `mcpm up` to re-install over an entry that is
// merely mis-shaped, and hides the thing they actually need to fix.
export type DiffStatus = "missing" | "extra" | "match" | "mismatch" | "unreadable";

export interface DiffEntry {
  readonly name: string;
  readonly status: DiffStatus;
  readonly detail: string;
  readonly clients: readonly ClientId[];
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleDiff(
  options: DiffOptions,
  deps: DiffDeps
): Promise<void> {
  const stackPath = options.stackFile ?? "mcpm.yaml";
  const lockPath = lockPathFor(stackPath);

  const stackFile = await parseStackFile(stackPath);
  const lockFile = await parseLockFile(lockPath);

  if (lockFile === null) {
    throw new Error("No lock file found. Run mcpm lock --file <same-stack-path> first.");
  }

  // Collect installed servers across all clients
  const clients = await deps.detectClients();
  const installed = new Map<string, { client: ClientId; entry: McpServerEntry }[]>();
  const unreadable = new Map<string, ClientId[]>();
  const unreadableClients: ClientId[] = [];

  for (const clientId of clients) {
    try {
      const adapter = deps.getAdapter(clientId);
      const configPath = deps.getPath(clientId);
      const servers = await adapter.read(configPath, (name) => {
        unreadable.set(name, [...(unreadable.get(name) ?? []), clientId]);
      });

      for (const [name, entry] of Object.entries(servers)) {
        const existing = installed.get(name);
        if (existing) {
          existing.push({ client: clientId, entry });
        } else {
          installed.set(name, [{ client: clientId, entry }]);
        }
      }
    } catch {
      unreadableClients.push(clientId);
    }
  }

  // Build diff entries
  const entries: DiffEntry[] = [];
  const declaredNames = new Set(Object.keys(stackFile.servers));

  // Check each declared server
  for (const name of declaredNames) {
    const declared = stackFile.servers[name];
    const locked = Object.hasOwn(lockFile.servers, name) ? lockFile.servers[name] : undefined;
    const inst = installed.get(name);

    if (!inst) {
      const badClients = unreadable.get(name) ?? [];
      if (unreadableClients.length > 0 || badClients.length > 0) {
        entries.push({
          name,
          status: "unreadable",
          detail: unreadableClients.length > 0
            ? "could not determine presence because client configs are unreadable"
            : "entry does not match expected shape - cannot compare",
          clients: [...new Set([...badClients, ...unreadableClients])],
        });
      } else {
        entries.push({
          name,
          status: "missing",
          detail: locked ? formatLocked(locked) : "not locked",
          clients: [],
        });
      }
    } else if (isUrlServer(declared)) {
      const byDetail = new Map<string, ClientId[]>();
      for (const { client, entry } of inst) {
        let detail = "installed";
        if (locked && isLockedRegistryServer(locked)) {
          detail = "declared and locked transports differ";
        } else if (locked && locked.url !== declared.url) {
          detail = "declared and locked remote endpoints differ";
        } else if (!entry.url || entry.command) {
          detail = "installed transport differs from remote URL";
        } else if (entry.url !== declared.url) {
          detail = "remote endpoint differs";
        }
        const group = byDetail.get(detail);
        if (group) group.push(client);
        else byDetail.set(detail, [client]);
      }
      for (const [detail, clients] of byDetail) {
        entries.push({ name, status: detail === "installed" ? "match" : "mismatch", detail, clients });
      }
    } else if (locked && isLockedRegistryServer(locked)) {
      const installedVersion = extractInstalledVersion(inst[0].entry, locked.identifier);
      const packageDetail = installedVersion === null
        ? "package version not verifiable"
        : `package v${installedVersion}`;
      const comparison = `locked publication v${locked.version}, ${packageDetail} (${inst[0].client} only, packageVersion not checked)`;
      if (installedVersion !== null && installedVersion !== locked.version) {
        entries.push({
          name,
          status: "mismatch",
          detail: comparison,
          clients: inst.map(({ client }) => client),
        });
      } else {
        entries.push({
          name,
          status: "match",
          detail: `${comparison}, locked trust ${locked.trust.score}/${locked.trust.maxPossible}`,
          clients: inst.map(({ client }) => client),
        });
      }
    } else {
      entries.push({
        name,
        status: "match",
        detail: "installed",
        clients: inst.map(({ client }) => client),
      });
    }
  }

  // #59: every unreadable entry gets a row, EXCEPT one already emitted as the
  // declared branch's "unreadable" verdict above (that name has no readable
  // copy anywhere). Gating this on `installed.has(name)` was a regression:
  // when a name is malformed in client A and VALID in client B, neither loop
  // fired AND the default stderr warning was gone, so `diff` printed
  // "1 in sync" with nothing on either stream about the config it could not
  // read — worse than the behaviour it replaced.
  const alreadyReported = new Set(
    entries.filter((e) => e.status === "unreadable").map((e) => e.name)
  );
  for (const [name, badClients] of unreadable) {
    if (alreadyReported.has(name)) continue;
    entries.push({
      name,
      status: "unreadable",
      detail: "entry does not match the expected shape - cannot compare",
      clients: badClients,
    });
  }

  // Check for extra servers (installed but not in yaml)
  for (const [name, inst] of installed) {
    if (!declaredNames.has(name)) {
      entries.push({
        name,
        status: "extra",
        detail: "not in the selected stack",
        clients: inst.map(({ client }) => client),
      });
    }
  }

  // Keep coverage warnings off JSON stdout.
  for (const client of unreadableClients) {
    const notice = `${client}: config could not be read; comparison is incomplete.`;
    if (options.json) process.stderr.write(`mcpm: ${notice}\n`);
    else deps.output(notice);
  }
  if (options.json) {
    deps.output(JSON.stringify(entries, null, 2));
    return;
  }

  if (entries.length === 0) {
    deps.output("No servers to compare.");
    return;
  }

  const missing = entries.filter((e) => e.status === "missing");
  const badShape = entries.filter((e) => e.status === "unreadable");
  const extra = entries.filter((e) => e.status === "extra");
  const mismatched = entries.filter((e) => e.status === "mismatch");
  const matched = entries.filter((e) => e.status === "match");

  if (missing.length > 0) {
    deps.output("Missing (in the selected stack but not found in readable configs):");
    for (const e of missing) {
      deps.output(`  - ${sanitizeForTerminal(e.name)} (${sanitizeForTerminal(e.detail)})`);
    }
    deps.output("");
  }

  if (badShape.length > 0) {
    deps.output("Unreadable (could not compare):");
    for (const e of badShape) {
      deps.output(
        `  ? ${sanitizeForTerminal(e.name)} [${e.clients.join(", ")}] - ${e.detail}`
      );
    }
    deps.output("");
  }

  if (extra.length > 0) {
    deps.output("Extra (configured but not in the selected stack):");
    for (const e of extra) {
      deps.output(`  + ${sanitizeForTerminal(e.name)} [${e.clients.join(", ")}]`);
    }
    deps.output("");
  }

  if (mismatched.length > 0) {
    deps.output("Mismatch (see comparison details):");
    for (const e of mismatched) {
      deps.output(`  ~ ${sanitizeForTerminal(e.name)} ${sanitizeForTerminal(e.detail)} [${e.clients.join(", ")}]`);
    }
    deps.output("");
  }

  if (matched.length > 0) {
    deps.output("No mismatch detected:");
    for (const e of matched) {
      deps.output(`  = ${sanitizeForTerminal(e.name)} ${sanitizeForTerminal(e.detail)} [${e.clients.join(", ")}]`);
    }
    deps.output("");
  }

  deps.output(
    `${matched.length} without a detected mismatch, ${mismatched.length} mismatched, ${missing.length} missing, ${extra.length} extra` +
      (badShape.length > 0 ? `, ${badShape.length} unreadable` : "")
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Best-effort recovery of the installed version from a client config entry.
 *
 * The installed `args` mirror what `resolveInstallEntry` wrote, so a version is
 * only recoverable when it was embedded in the package identifier / image:
 * - npm/pypi: an arg of the form `<identifier>@<version>` (npx/uvx style)
 * - oci:      an arg of the form `<image>:<tag>` (docker `run … image:tag`)
 *
 * Returns null when the version cannot be determined from config (the common
 * case for npm servers installed without a pinned version) — callers MUST NOT
 * treat null as a mismatch.
 *
 * Note: an OCI digest pin (`<image>@sha256:<hash>`) satisfies the OCI_IDENTIFIER_RE
 * constraint but is a content digest, not a version — it must never be read as one
 * (see the `sha256:` guard below).
 */
function extractInstalledVersion(
  entry: McpServerEntry,
  identifier: string
): string | null {
  const args = entry.args;
  if (!args || args.length === 0) return null;

  // npm/pypi: find the arg whose base equals the locked identifier and that
  // carries an `@<version>` suffix. Skip a leading `@` (scoped npm packages).
  for (const arg of args) {
    const atIdx = arg.lastIndexOf("@");
    if (atIdx > 0) {
      const base = arg.slice(0, atIdx);
      const version = arg.slice(atIdx + 1);
      // An OCI digest (`@sha256:…`) is not a version — never misread it as one.
      if (version.startsWith("sha256:")) return null;
      if (base === identifier && version.length > 0) return version;
    }
  }

  // oci: find the `<image>:<tag>` arg whose image equals the locked identifier
  // (or the locked identifier already includes its own tag → strip it to match).
  const lockedImage = identifier.includes(":")
    ? identifier.slice(0, identifier.indexOf(":"))
    : identifier;
  for (const arg of args) {
    const colonIdx = arg.lastIndexOf(":");
    if (colonIdx > 0) {
      const image = arg.slice(0, colonIdx);
      const tag = arg.slice(colonIdx + 1);
      // Reject path-like false positives (e.g. "/usr/bin"): tags have no slash.
      if (image === lockedImage && tag.length > 0 && !tag.includes("/")) {
        return tag;
      }
    }
  }

  return null;
}

function formatLocked(locked: LockedServer): string {
  if (isLockedRegistryServer(locked)) {
    return `locked publication v${locked.version}, locked trust ${locked.trust.score}/${locked.trust.maxPossible}`;
  }
  return "remote URL (locked)";
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command } from "commander";
import { detectClientConfigCandidates } from "../config/detector.js";
import { getConfigPath } from "../config/paths.js";
import { getAdapter as getAdapterDefault } from "../config/index.js";
import { stdoutOutput } from "../utils/output.js";

export function registerDiffCommand(program: Command): void {
  program
    .command("diff")
    .description(
      "Compare configured servers against the selected stack and its lock file. For locked registry servers, compare only the first readable entry’s package version with the MCP publication version."
    )
    .option("-f, --file <path>", "path to mcpm.yaml", "mcpm.yaml")
    .option("--json", "output as JSON")
    .action(async (opts: { file?: string; json?: boolean }) => {
      const chalk = (await import("chalk")).default;
      try {
        await handleDiff(
          { stackFile: opts.file, json: opts.json },
          {
            detectClients: detectClientConfigCandidates,
            getAdapter: getAdapterDefault,
            getPath: getConfigPath,
            output: stdoutOutput,
          }
        );
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}
