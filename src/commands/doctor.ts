/**
 * `mcpm doctor` command handler.
 *
 * Checks MCP setup health and reports issues:
 * - Which AI clients have config files
 * - Whether config files are valid JSON
 * - Which runtimes (npx, uvx, docker) are available
 * - Whether installed servers reference available runtimes
 *
 * Returns 0 for no critical issues, 1 for critical issues.
 * All external dependencies are injected for testability.
 *
 * D7: the check logic is split into a pure `buildDoctorModel` (a structured
 * `DoctorModel`) and renderers. `--json` emits the model; `--report` emits a
 * redacted, name-free env snapshot for bug reports; the MCP-server `handleDoctor`
 * reuses the same model (fixing its formerly-hardcoded `issues: []`).
 */

import { access } from "fs/promises";
import type { ClientId } from "../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type { getConfigPath } from "../config/paths.js";
import { buildDriftModel, COMPARISON_SCOPE, type ClientState } from "../config/drift.js";
import { isWrapped, classifyWrap, WRAP_REPAIR_MESSAGE } from "../guard/wrap.js";
import { scanConfigSecrets, type ConfigSecretFinding } from "../scanner/config-secrets.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";

// ---------------------------------------------------------------------------
// Deps interface
// ---------------------------------------------------------------------------

export interface DoctorDeps {
  getAdapter: (clientId: ClientId) => ConfigAdapter;
  getConfigPath: typeof getConfigPath;
  /** Returns true if the config file exists for this client. */
  checkConfigExists: (clientId: ClientId) => Promise<boolean>;
  /** Returns true if the given executable is available on PATH. */
  execCheck: (cmd: string) => Promise<boolean>;
  output: (text: string) => void;
}

/** The subset of deps the pure model builder needs (no output, no detector). */
export type DoctorModelDeps = Pick<
  DoctorDeps,
  "getAdapter" | "getConfigPath" | "checkConfigExists" | "execCheck"
>;

// ---------------------------------------------------------------------------
// Structured model (D7 — one shape for text/json/report/MCP consumers)
// ---------------------------------------------------------------------------

export interface DoctorClientHealth {
  id: ClientId;
  label: string;
  exists: boolean;
  malformed: boolean;
  serverCount: number;
  /** Servers wrapped by the guard relay (subset of serverCount). */
  guardedCount: number;
}

export interface DoctorRuntimeHealth {
  name: Runtime;
  available: boolean;
}

export interface DoctorDriftEntry {
  name: string;
  kind: "conflict" | "absent" | "unreadable";
  present: string[];
  absent: string[];
  /** Present only for `kind: "conflict"`. */
  fields?: string[];
  /**
   * #59: clients holding this server in an entry read() could not validate.
   * Kept out of both `present` and `absent` — the client is not missing the
   * server, and the entry cannot be compared.
   */
  malformed?: string[];
}

export interface DoctorCrossClient {
  consistent: boolean;
  clientCount: number;
  serverCount: number;
  drift: DoctorDriftEntry[];
}

export interface DoctorIssue {
  kind: "malformed-config" | "missing-runtime";
  message: string;
}

export interface DoctorSecretFinding {
  client: ClientId;
  server: string;
  field: ConfigSecretFinding["field"];
  /** The env var / header NAME — never the value (F9 redaction contract). */
  key: string;
  label: string;
}

export interface DoctorModel {
  schemaVersion: 1;
  clients: DoctorClientHealth[];
  runtimes: DoctorRuntimeHealth[];
  /** Advisory cross-client consistency; null when <2 clients have a readable config. */
  crossClient: DoctorCrossClient | null;
  /** Plaintext secrets in client config — advisory (F9); does NOT affect `ok`/exit. */
  secrets: DoctorSecretFinding[];
  /** Critical issues — these drive the exit code. */
  issues: DoctorIssue[];
  /** true iff issues is empty. */
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const RUNTIMES = ["npx", "uvx", "docker"] as const;

type Runtime = (typeof RUNTIMES)[number];

const CLIENT_LABELS: Record<ClientId, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  vscode: "VS Code",
  windsurf: "Windsurf",
  "gemini-cli": "Gemini CLI",
};

const RUNTIME_INSTALL_HINTS: Record<Runtime, string> = {
  npx: "install Node.js from https://nodejs.org",
  uvx: "install uv from https://docs.astral.sh/uv/",
  docker: "install Docker from https://docs.docker.com/get-docker/",
};

// ---------------------------------------------------------------------------
// Model builder (pure — no output)
// ---------------------------------------------------------------------------

interface ClientRead {
  exists: boolean;
  malformed: boolean;
  servers: Record<string, McpServerEntry> | null;
}

/**
 * Runs every health check and returns the structured model. No side effects
 * beyond the injected reads; safe to call from the CLI, `--json`, `--report`,
 * and the MCP `handleDoctor` tool.
 */
export async function buildDoctorModel(deps: DoctorModelDeps): Promise<DoctorModel> {
  const { getAdapter, getConfigPath, checkConfigExists, execCheck } = deps;

  // 1. Read each known client's config.
  const skippedEntries: { clientId: ClientId; name: string }[] = [];
  const reads = await Promise.all(
    CLIENT_IDS.map(async (clientId): Promise<{ clientId: ClientId; read: ClientRead }> => {
      const exists = await checkConfigExists(clientId);
      if (!exists) return { clientId, read: { exists: false, malformed: false, servers: null } };
      try {
        // #23 follow-up: a per-entry shape failure inside read() previously
        // vanished with no DoctorIssue — only a whole-file parse failure (the
        // catch below) was reported. Route it into `issues` too, the same
        // "surface it, don't overclaim health" discipline D7 built this model
        // around (mcpm_doctor has no stderr channel to fall back on).
        const servers = await getAdapter(clientId).read(getConfigPath(clientId), (name) => {
          skippedEntries.push({ clientId, name });
        });
        return { clientId, read: { exists: true, malformed: false, servers } };
      } catch {
        return { clientId, read: { exists: true, malformed: true, servers: null } };
      }
    })
  );

  const issues: DoctorIssue[] = skippedEntries.map(({ clientId, name }) => ({
    kind: "malformed-config",
    message: `Server "${name}" in ${CLIENT_LABELS[clientId]} config does not match the expected shape — skipped.`,
  }));

  const clients: DoctorClientHealth[] = reads.map(({ clientId, read }) => {
    const label = CLIENT_LABELS[clientId];
    if (read.malformed) {
      issues.push({
        kind: "malformed-config",
        message: `Config file for ${label} is unreadable or malformed. Check access and file format.`,
      });
    }
    const servers = read.servers ?? {};
    const entries = Object.values(servers);
    for (const [name, entry] of Object.entries(servers)) {
      if (classifyWrap(entry) === "ambiguous") issues.push({
        kind: "malformed-config", message: `${label} server "${name}": ${WRAP_REPAIR_MESSAGE}`,
      });
    }
    return {
      id: clientId,
      label,
      exists: read.exists,
      malformed: read.malformed,
      serverCount: entries.length,
      guardedCount: entries.filter(isWrapped).length,
    };
  });

  // 2. Runtime availability.
  const runtimes: DoctorRuntimeHealth[] = await Promise.all(
    RUNTIMES.map(async (name) => ({ name, available: await execCheck(name) }))
  );
  const runtimeAvailable = new Map(runtimes.map((r) => [r.name as string, r.available]));

  // 3. Cross-check: servers whose command is a tracked-but-unavailable runtime.
  for (const { clientId, read } of reads) {
    if (!read.servers) continue;
    for (const [serverName, entry] of Object.entries(read.servers)) {
      const cmd = entry.command;
      if (!cmd) continue; // HTTP/URL server — no runtime needed.
      if (RUNTIMES.includes(cmd as Runtime) && runtimeAvailable.get(cmd) === false) {
        issues.push({
          kind: "missing-runtime",
          message: `Server '${serverName}' in ${CLIENT_LABELS[clientId]} uses '${cmd}', which the current process could not locate on PATH.`,
        });
      }
    }
  }

  // 4. Cross-client consistency (advisory — never an issue, never fails doctor).
  // #59: carry the names read() dropped into the drift model too, so the
  // cross-client view reports "unreadable entry" instead of "missing from this
  // client" for a server the client demonstrably has. Each one already raises
  // its own DoctorIssue above; this only stops the drift model contradicting it.
  const driftStates: ClientState[] = reads.flatMap(({ clientId, read }) =>
    read.servers
      ? [
          {
            clientId,
            servers: read.servers,
            malformed: skippedEntries.filter((e) => e.clientId === clientId).map((e) => e.name),
          },
        ]
      : []
  );
  const crossClient = driftStates.length >= 2 ? toCrossClient(driftStates) : null;

  // 5. Plaintext-secret scan (advisory — never an issue, never fails doctor).
  const secrets: DoctorSecretFinding[] = reads.flatMap(({ clientId, read }) =>
    read.servers ? scanConfigSecrets(read.servers).map((f) => ({ client: clientId, ...f })) : []
  );

  return {
    schemaVersion: 1,
    clients,
    runtimes,
    crossClient,
    secrets,
    issues,
    ok: issues.length === 0,
  };
}

function toCrossClient(states: ClientState[]): DoctorCrossClient {
  const drift = buildDriftModel(states);
  const entries: DoctorDriftEntry[] = [];
  for (const server of drift.servers) {
    // buildDriftModel returns readonly arrays — copy into the mutable public model.
    if (server.conflict) {
      entries.push({
        name: server.name,
        kind: "conflict",
        present: [...server.present],
        absent: [...server.absent],
        fields: server.conflictFields ? [...server.conflictFields] : undefined,
        // #59: symmetric with the absent branch below — a third client holding
        // an unreadable copy is part of the same picture.
        ...(server.malformed.length > 0 ? { malformed: [...server.malformed] } : {}),
      });
    } else if (server.absent.length > 0 || server.malformed.length > 0) {
      // #59: a server whose ONLY holder has an unreadable entry has an empty
      // `present`, which rendered as "in ; missing in cursor" — a broken line
      // that also never mentioned the client actually holding it.
      entries.push({
        name: server.name,
        kind: server.present.length === 0 && server.malformed.length > 0 ? "unreadable" : "absent",
        present: [...server.present],
        absent: [...server.absent],
        ...(server.malformed.length > 0 ? { malformed: [...server.malformed] } : {}),
      });
    }
  }
  return {
    consistent: drift.drifted === 0,
    clientCount: drift.clients.length,
    serverCount: drift.servers.length,
    drift: entries,
  };
}

// ---------------------------------------------------------------------------
// Human-readable renderer
// ---------------------------------------------------------------------------

export function renderDoctorText(model: DoctorModel, output: (text: string) => void): void {
  output("");
  output("mcpm doctor");
  output("");

  for (const c of model.clients) {
    if (!c.exists) {
      output(`  ✗ ${c.label} — config not found`);
    } else if (c.malformed) {
      output(`  ✗ ${c.label} — config unreadable or malformed`);
    } else {
      const word = c.serverCount === 1 ? "server" : "servers";
      output(`  ✓ ${c.label} — config found, ${c.serverCount} ${word}`);
    }
  }

  output("");
  output("Runtimes:");
  for (const r of model.runtimes) {
    if (r.available) {
      output(`  ✓ ${r.name} available`);
    } else {
      output(`  ✗ ${r.name} not found on PATH — check PATH or ${RUNTIME_INSTALL_HINTS[r.name]}`);
    }
  }

  if (model.crossClient) {
    const cc = model.crossClient;
    output("");
    output("Cross-client (advisory):");
    output(`  ${COMPARISON_SCOPE}`);
    if (cc.consistent) {
      const word = cc.serverCount === 1 ? "server" : "servers";
      output(`  ✓ ${cc.serverCount} ${word} consistent across ${cc.clientCount} clients on compared fields`);
    } else {
      for (const d of cc.drift) {
        if (d.kind === "conflict") {
          output(
            `  ⚠ ${sanitizeForTerminal(d.name)} — config differs (${d.fields!.join(", ")}) ` +
              `across ${d.present.join(", ")}` +
              (d.malformed && d.malformed.length > 0
                ? `; unreadable in ${d.malformed.join(", ")}`
                : "")
          );
        } else if (d.kind === "unreadable") {
          output(
            `  ⚠ ${sanitizeForTerminal(d.name)} — entry in ${d.malformed!.join(", ")} ` +
              `does not match the expected shape` +
              (d.absent.length > 0 ? `; missing in ${d.absent.join(", ")}` : "")
          );
        } else {
          output(
            `  ⚠ ${sanitizeForTerminal(d.name)} — in ${d.present.join(", ")}` +
              (d.malformed && d.malformed.length > 0
                ? `; unreadable in ${d.malformed.join(", ")}`
                : "") +
              (d.absent.length > 0 ? `; missing in ${d.absent.join(", ")}` : "")
          );
        }
      }
      output("  Drift is advisory in doctor. See `mcpm sync` for details. `mcpm sync --check` exits 2 on drift or incomplete coverage.");
    }
  }

  if (model.secrets.length > 0) {
    output("");
    output("Plaintext secrets (advisory):");
    for (const s of model.secrets) {
      // s.server / s.key are attacker-influenceable (registry env-var names, imported
      // configs) — strip ANSI/OSC so a crafted key can't erase or spoof the advisory.
      output(
        `  ⚠ ${s.client} · ${sanitizeForTerminal(s.server)} · ${s.field} '${sanitizeForTerminal(s.key)}' — ${s.label}`
      );
    }
    // Remediation is field-specific: the keychain/placeholder path is env-only
    // (guard resolves placeholders in env, not headers; HTTP servers aren't wrapped).
    if (model.secrets.some((s) => s.field === "env")) {
      output(
        "  For guarded stdio, use `mcpm secrets set <id> <KEY>`. Both names must be 1–256 characters " +
        "from [A-Za-z0-9._-] (no slashes). This does not edit the config. " +
        "Replace the plaintext env value with mcpm:keychain:<id>/<KEY> and restart through the guard."
      );
    }
    if (model.secrets.some((s) => s.field === "header")) {
      output(
        "  Header secrets have no keychain path yet — rotate the credential and keep it out of committed config."
      );
    }
  }

  if (model.issues.length > 0) {
    output("");
    output("Issues:");
    for (const issue of model.issues) {
      // #23 follow-up (adversarial review): a malformed-config issue embeds a
      // config-supplied (attacker-influenceable) server name in its message.
      // Sanitize at render time, matching the secrets list above — the raw
      // message is kept in the model for --json/--report/MCP consumers.
      // Keep a long server name from consuming the trusted recovery instructions.
      if (issue.message.endsWith(WRAP_REPAIR_MESSAGE)) {
        const context = issue.message.slice(0, -WRAP_REPAIR_MESSAGE.length).trimEnd();
        output(`  ⚠ ${sanitizeForTerminal(context)} ${WRAP_REPAIR_MESSAGE}`);
      } else {
        output(`  ⚠ ${sanitizeForTerminal(issue.message)}`);
      }
    }
    output("");
    output("Critical issues found. Review the affected entries before making changes.");
    return;
  }

  output("");
  output("No critical issues found.");
}

// ---------------------------------------------------------------------------
// Redacted report (D7 — pasteable env snapshot, NO server names/args)
// ---------------------------------------------------------------------------

export interface DoctorReportEnv {
  mcpm: string;
  node: string;
  platform: string;
  arch: string;
  osRelease: string;
  confineBackend: boolean;
  secretStore: "os-keychain" | "machine-key";
}

export interface DoctorReport {
  schemaVersion: 1;
  mcpm: string;
  node: string;
  os: string;
  confineBackend: boolean;
  secretStore: "os-keychain" | "machine-key";
  clients: Array<Omit<DoctorClientHealth, "label">>;
  runtimes: DoctorRuntimeHealth[];
  /** Counts only — issue messages + secret keys embed server names, so NOT included. */
  issues: { malformedConfigs: number; missingRuntime: number; plaintextSecrets: number };
}

export function buildDoctorReport(model: DoctorModel, env: DoctorReportEnv): DoctorReport {
  return {
    schemaVersion: 1,
    mcpm: env.mcpm,
    node: env.node,
    os: `${env.platform} ${env.arch} ${env.osRelease}`,
    confineBackend: env.confineBackend,
    secretStore: env.secretStore,
    // Redaction: drop the label + every server name; keep only counts.
    clients: model.clients.map(({ id, exists, malformed, serverCount, guardedCount }) => ({
      id,
      exists,
      malformed,
      serverCount,
      guardedCount,
    })),
    runtimes: model.runtimes,
    issues: {
      malformedConfigs: model.issues.filter((i) => i.kind === "malformed-config").length,
      missingRuntime: model.issues.filter((i) => i.kind === "missing-runtime").length,
      plaintextSecrets: model.secrets.length,
    },
  };
}

export function renderReportText(r: DoctorReport): string {
  const lines: string[] = [];
  lines.push("mcpm doctor --report (redacted — no server names or args)");
  lines.push(`mcpm:            ${r.mcpm}`);
  lines.push(`node:            ${r.node}`);
  lines.push(`os:              ${r.os}`);
  lines.push(`confine backend: ${r.confineBackend ? "available" : "unavailable"}`);
  const capability = r.secretStore === "os-keychain" ? "enabled for this platform" : "disabled or unsupported";
  lines.push(`OS keychain support: ${capability} (actual backend unknown)`);
  lines.push("");
  lines.push("clients:");
  for (const c of r.clients) {
    if (!c.exists) {
      lines.push(`  ${c.id}: not found`);
    } else if (c.malformed) {
      lines.push(`  ${c.id}: config unreadable or malformed`);
    } else {
      const guarded = c.guardedCount > 0 ? `, ${c.guardedCount} guarded` : "";
      lines.push(`  ${c.id}: ${c.serverCount} servers${guarded}`);
    }
  }
  lines.push("runtimes:");
  for (const rt of r.runtimes) {
    lines.push(`  ${rt.name}: ${rt.available ? "available" : "not found on PATH"}`);
  }
  lines.push(
    `issues: ${r.issues.malformedConfigs} unreadable or malformed config issue(s), ${r.issues.missingRuntime} missing-runtime, ${r.issues.plaintextSecrets} plaintext secret(s)`
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export interface DoctorOpts {
  json?: boolean;
  report?: boolean;
  /** Injected in --report mode; the Commander action supplies the real env. */
  reportEnv?: DoctorReportEnv;
}

/**
 * Core logic for `mcpm doctor`.
 * @returns Exit code: 0 = healthy, 1 = critical issues found.
 */
export async function doctorHandler(deps: DoctorDeps, opts: DoctorOpts = {}): Promise<number> {
  const model = await buildDoctorModel(deps);

  if (opts.report) {
    const env = opts.reportEnv ?? gatherReportEnv();
    deps.output(renderReportText(buildDoctorReport(model, env)));
  } else if (opts.json) {
    deps.output(JSON.stringify(model, null, 2));
  } else {
    renderDoctorText(model, deps.output);
  }

  return model.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command } from "commander";
import os from "os";
import { execFile } from "child_process";
import { getConfigPath as _getConfigPath, CLIENT_IDS } from "../config/paths.js";
import { getAdapter as getAdapterDefault } from "../config/index.js";
import { coloredOutput } from "../utils/output.js";
import { isConfineBackendAvailable } from "../guard/confine/apply.js";
import { isSupportedPlatform as isKeychainSupported } from "../store/os-keychain.js";

/** Factory so callers that inject a custom getConfigPath (e.g. the MCP server) get honored. */
export function makeCheckConfigExists(
  getConfigPathFn: (clientId: ClientId) => string
): (clientId: ClientId) => Promise<boolean> {
  return async (clientId: ClientId): Promise<boolean> => {
    try {
      await access(getConfigPathFn(clientId));
      return true;
    } catch (error) {
      // An inaccessible config is unknown, not evidence that it is missing.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  };
}

const checkConfigExistsDefault = makeCheckConfigExists(_getConfigPath);

const ALLOWED_RUNTIME_CMDS = new Set<string>(["npx", "uvx", "docker"]);

export function execCheckDefault(cmd: string): Promise<boolean> {
  if (!ALLOWED_RUNTIME_CMDS.has(cmd)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const which = process.platform === "win32" ? "where" : "which";
    execFile(which, [cmd], (err) => {
      resolve(err === null);
    });
  });
}

/** Gathers the impure environment fields for `--report`. */
function gatherReportEnv(): DoctorReportEnv {
  return {
    mcpm: __PKG_VERSION__,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    confineBackend: isConfineBackendAvailable(),
    secretStore: isKeychainSupported() ? "os-keychain" : "machine-key",
  };
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("Check MCP setup health and report issues")
    .option("--json", "emit the structured DoctorModel as JSON (shape UNSTABLE; NOT redacted — includes server names, use --report to share publicly)")
    .option("--report", "emit a redacted, pasteable env snapshot for bug reports (no server names/args)")
    .action(async (options: { json?: boolean; report?: boolean }) => {
      // --json / --report are machine/paste output — never colorize.
      const plain = options.json || options.report;
      const deps: DoctorDeps = {
        getAdapter: getAdapterDefault,
        getConfigPath: _getConfigPath,
        checkConfigExists: checkConfigExistsDefault,
        execCheck: execCheckDefault,
        output: plain ? (t) => console.log(t) : coloredOutput,
      };

      const exitCode = await doctorHandler(deps, { json: options.json, report: options.report });
      process.exit(exitCode);
    });
}
