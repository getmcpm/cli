/**
 * `mcpm install <name>` command handler.
 *
 * Wires together: registry fetch → trust assessment → user confirmation →
 * client detection → env var prompting → config write → store record.
 *
 * All external dependencies are injected for testability.
 *
 * Exports:
 * - handleInstall()      — injectable handler for testing
 * - resolveInstallEntry() — pure function: ServerEntry + ClientId → McpServerEntry
 * - formatTrustScore()   — pure function: TrustScore → formatted string
 * - registerInstallCommand() — Commander registration
 */

import { CLIENT_IDS } from "../config/paths.js";
import type { ClientId } from "../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type { ServerEntry, EnvVar } from "../registry/types.js";
import { argvTokens, type RuntimeArgument } from "../registry/argument-tokens.js";
import type { Finding } from "../scanner/tier1.js";
import type { TrustScore, TrustScoreInput } from "../scanner/trust-score.js";
import {
  externalCredited,
  isCleanPendingHealthCheck,
  healthCheckWasRun,
  maxAchievableBeforeHealthCheck,
} from "../scanner/trust-score.js";
import type { InstalledServer } from "../store/servers.js";
import { scoreBar, levelColor, levelLabel, extractRegistryMeta } from "../utils/format-trust.js";
import { assessReleaseAge, DEFAULT_MIN_RELEASE_AGE_HOURS } from "../scanner/cooldown.js";
import { assessServerStatus } from "../scanner/registry-status.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import { DANGEROUS_FLAG_PREFIXES } from "../scanner/patterns.js";
import {
  KEYCHAIN_GUARD_GUIDANCE,
  planKeychainSecrets,
  restoreSecrets as _restoreSecrets,
  setSecrets as _setSecrets,
  setSecretsWithSnapshot as _setSecretsWithSnapshot,
  snapshotSecrets as _snapshotSecrets,
  type SecretSnapshot,
  type SecretsMode,
} from "../store/keychain.js";
import { packageCoordinate, preferredPackage, packageForCoordinate, validateIdentifier, assertPublication, type PackageCoordinate } from "../registry/package-coordinate.js";
import { assertClaudePolicyPlan } from "../config/claude-policy.js";
import { isEnoent, readRegularFileNoFollow, writeFileAtomic } from "../utils/fs.js";
import { unlink } from "node:fs/promises";
export { validateIdentifier } from "../registry/package-coordinate.js";

// ---------------------------------------------------------------------------
// URL validation — guard against malicious remote URLs
// ---------------------------------------------------------------------------

/**
 * Validate a remote URL before it is written to any IDE config file.
 * Only http: and https: protocols are permitted.
 */
export function validateRemoteUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid remote URL: "${url}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Remote URL must use http or https protocol, got: "${parsed.protocol}"`
    );
  }
  // M4a: plaintext http to a non-loopback host is interceptable once written to an
  // IDE config. Allow http only for loopback (local dev servers); require https for
  // every other host. https is always allowed.
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Remote URL must use https for non-loopback hosts (plaintext http is ` +
        `vulnerable to interception), got: "${url}"`
    );
  }
}

/**
 * True for localhost / loopback literals, where plaintext http is acceptable.
 * Recognizes localhost / *.localhost / 127.0.0.1 / ::1. Exotic loopback spellings
 * (IPv4-mapped `::ffff:127.0.0.1`, `127.x.x.x`, decimal/octal/hex IPs) are NOT
 * recognized and fall through to the https requirement — over-rejection only, never
 * a bypass (a non-loopback host can never be mistaken for loopback).
 */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, ""); // strip IPv6 brackets
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "127.0.0.1" ||
    h === "::1"
  );
}

/**
 * Render runtimeArguments from the registry into a launch argv slice.
 *
 * Delegates to argvTokens (name + value, never valueHint) so the SAME function
 * defines both what gets executed here and what the F4 dangerous-flag scan
 * matches in scanner/patterns.ts — they cannot diverge. valueHint (a
 * documentation placeholder like "directory") is deliberately not rendered:
 * emitting it would inject a bogus literal argument. The injection scanner
 * (scanner/tier1.ts) uses argumentTokens instead, which DOES read valueHint as
 * user-facing text; that divergence is intentional and documented there.
 */
function normalizeRuntimeArgs(
  args: ReadonlyArray<RuntimeArgument>
): string[] {
  return args.flatMap(argvTokens);
}

/**
 * Allowlist of safe runtime argument shapes.
 * After dangerous flags are rejected, arguments must match one of these
 * patterns. This blocks shell metacharacters and path traversal while
 * allowing the wide range of flags real MCP servers use.
 */
const SAFE_ARG_PATTERNS: readonly RegExp[] = [
  // Generic boolean flags (--allow-write, --read-only, --no-sandbox, etc.)
  /^--[a-zA-Z][\w-]*$/,
  // Single-dash short flags the live registry legitimately declares (-i, -y, -p).
  // EXACTLY one alpha char — no bundled tail. Allowing a tail (-rmodule, -eCODE)
  // would let a dangerous flag bundle its payload and slip past the Layer-1
  // DANGEROUS_FLAG_PREFIXES check, which only rejects the exact token (-e/-r) or
  // its '=' form. The live registry's short flags are all single-letter, so the
  // narrow form loses no real coverage while closing the bundling bypass.
  /^-[a-zA-Z]$/,
  // Generic --key=value flags with safe value characters
  // Blocks shell metacharacters: ; | $ ` & ( ) { } < > ! ' "
  /^--[a-zA-Z][\w-]+=[\w./@:, -]+$/,
  // Bare absolute paths (Unix: /path/to/dir)
  /^\/[\w.@/ -]+$/,
  // Home-relative paths (~/Documents)
  /^~[\w.@/ -]*$/,
  // Bare positional arguments (no dashes, no path traversal)
  /^[a-zA-Z0-9][\w.@/-]*$/,
];

/**
 * Validate runtime arguments from the registry.
 * Two-layer defense: reject known-dangerous Node.js flags first,
 * then require remaining args to match safe structural patterns.
 */
export function validateRuntimeArgs(args: string[]): void {
  for (const arg of args) {
    // Layer 0 (M4b): reject a ".." path-traversal segment anywhere in the argument
    // — "../x", "a/../../etc/passwd", "--config=../secret". A ".." segment is one
    // bounded by start-of-arg, "=" (flag value), or a path separator on the left,
    // and a separator or end-of-arg on the right. The Layer-2 allowlist permits "."
    // and "/" inside values, so without this a traversal would slip through; a
    // non-traversal double dot like "--range=1..10" is left untouched.
    if (/(?:^|[=\\/])\.\.(?:[\\/]|$)/.test(arg)) {
      throw new Error(`Rejected path traversal in runtime argument: "${arg}"`);
    }

    // Layer 1: reject dangerous Node.js flags
    const isDangerous = DANGEROUS_FLAG_PREFIXES.some(
      (prefix) => arg === prefix || arg.startsWith(`${prefix}=`)
    );
    if (isDangerous) {
      throw new Error(`Rejected dangerous runtime argument: "${arg}"`);
    }

    // Layer 2: require safe structural pattern
    const isSafe = SAFE_ARG_PATTERNS.some((pattern) => pattern.test(arg));
    if (!isSafe) {
      throw new Error(`Rejected unrecognized runtime argument: "${arg}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface InstallOptions {
  client?: string;
  yes?: boolean;
  force?: boolean;
  skipHealthCheck?: boolean;
  json?: boolean;
  minTrust?: number;
  minReleaseAge?: number;
  allowFresh?: boolean;
  secrets?: SecretsMode;
  /**
   * H9 (fail-closed): per-invocation consent (`--allow-unguarded`) to install a
   * URL/HTTP-transport server that runs UNGUARDED (the guard relay only wraps a
   * stdio transport — a non-stdio remote gets ZERO runtime inspection). When
   * neither this nor a name already in the persistent consent store grants it,
   * such a server is DENIED. DISTINCT from `allowUrlServers`, the MCP-surface
   * kill-switch: `allowUrlServers === false` ALWAYS wins.
   */
  allowUnguarded?: boolean;
  /**
   * Whether URL/HTTP-transport servers may be installed at all. DEFAULT
   * (undefined/true) preserves CLI behavior. The MCP surface passes `false` so a
   * url-transport server is recorded as blocked instead of written to a config —
   * an untrusted caller can never reach the unguarded run path.
   */
  allowUrlServers?: boolean;
}

export interface InstallDeps {
  registryClient: { getServer: (name: string) => Promise<ServerEntry> };
  detectClients: () => Promise<ClientId[]>;
  getAdapter: (clientId: ClientId) => ConfigAdapter;
  getConfigPath: (clientId: ClientId) => string;
  scanTier1: (server: ServerEntry) => Finding[];
  checkScannerAvailable: () => Promise<boolean>;
  scanTier2: (name: string) => Promise<Finding[]>;
  computeTrustScore: (input: TrustScoreInput) => TrustScore;
  addToStore: (server: InstalledServer) => Promise<void>;
  /** Remove the store record if every client write was restored after failure. */
  removeFromStore?: (server: InstalledServer) => Promise<boolean>;
  confirm: (message: string) => Promise<boolean>;
  promptEnvVars: (vars: EnvVar[]) => Promise<Record<string, string>>;
  output: (text: string) => void;
  /** Optional; required only when options.secrets === "keychain". */
  setSecrets?: (server: string, values: Record<string, string>) => Promise<void>;
  /** Preferred atomic secret write receipt for rollback-safe installs. */
  setSecretsWithSnapshot?: (
    server: string,
    values: Record<string, string>,
  ) => Promise<{ before: SecretSnapshot; written: SecretSnapshot }>;
  /** Required with setSecrets so failed installs can restore overwritten values. */
  snapshotSecrets?: (server: string, keys: readonly string[]) => Promise<SecretSnapshot>;
  /** Required with setSecrets so failed installs can restore overwritten values. */
  restoreSecrets?: (before: SecretSnapshot, written: SecretSnapshot) => Promise<void>;
  /** Injectable byte snapshot seam; defaults to a symlink-safe regular-file read. */
  snapshotConfig?: (configPath: string) => Promise<Buffer | null>;
  /** Injectable exact-byte rollback seam; defaults to an atomic guarded restore. */
  restoreConfig?: (
    configPath: string,
    before: Buffer | null,
    written?: Buffer | null,
  ) => Promise<void>;
  /** Epoch-ms clock for release-age assessment; defaults to Date.now at the CLI boundary. */
  now?: () => number;
  /**
   * H9: read the persistent set of server names previously consented to run
   * unguarded. Injectable for tests; defaults to the real store at the CLI
   * boundary. When omitted, no server is treated as previously-consented.
   */
  readUnguardedConsent?: () => Promise<string[]>;
  /**
   * H9: persist (union into the store) the name newly consented to run
   * unguarded. Injectable for tests; defaults to the real store. Called once
   * after a url server is installed under fresh consent.
   */
  recordUnguardedConsent?: (names: readonly string[]) => Promise<void>;
}

// ---------------------------------------------------------------------------
// resolveInstallEntry — pure function, no I/O
// ---------------------------------------------------------------------------

/**
 * Resolve the McpServerEntry for a given server + clientId.
 *
 * Decision tree:
 * 1. Cursor + server has HTTP remote → produce { url, headers } entry
 * 2. Otherwise pick from packages[]: npm → pypi → oci (first available)
 * 3. npm: { command: 'npx', args: ['-y', identifier@packageVersion, ...runtimeArgs] }
 * 4. pypi: { command: 'uvx', args: [identifier===packageVersion, ...runtimeArgs] }
 * 5. docker: { command: 'docker', args: ['run', '--rm', '-i', image], env }
 * 6. If no packages and no usable remote: throw
 */
export function resolveInstallEntry(
  serverEntry: ServerEntry,
  clientId: ClientId,
  coordinate?: PackageCoordinate,
  legacy = false,
): McpServerEntry {
  const { server } = serverEntry;

  // Rule 1: Cursor + HTTP remote → streamable-http entry
  if (!coordinate && clientId === "cursor" && server.remotes && server.remotes.length > 0) {
    const httpRemote = server.remotes.find(
      (r) => r.type === "streamable-http" || r.type === "sse"
    );
    if (httpRemote) {
      validateRemoteUrl(httpRemote.url);
      // Build headers record if any
      const headers: Record<string, string> = {};
      for (const h of httpRemote.headers) {
        headers[h.name] = "";
      }
      return {
        url: httpRemote.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }
  }

  // Rule 3: Cursor-only path — HTTP remote with no packages
  if (!coordinate && server.packages.length === 0 && clientId === "cursor" && server.remotes && server.remotes.length > 0) {
    const remote = server.remotes[0];
    validateRemoteUrl(remote.url);
    return { url: remote.url };
  }

  // Rule 2: Pick best package by priority: npm → pypi → oci
  const pkg = coordinate
    ? packageForCoordinate(serverEntry, coordinate)
    : preferredPackage(serverEntry);
  if (!pkg) throw new Error("Locked package is absent from the registry publication");
  // Legacy recognition reconstructs only the old generated prefix; it never
  // launches anything or substitutes an MCP publication version for a package.
  validateIdentifier(pkg.identifier, pkg.registryType);
  const selected = legacy ? undefined : packageCoordinate(pkg);
  if (coordinate && selected && selected.version !== coordinate.version) throw new Error("Registry package version differs from locked package version");

  if (pkg.registryType === "npm") {
    const rtArgs = normalizeRuntimeArgs(pkg.runtimeArguments ?? []);
    validateRuntimeArgs(rtArgs);
    return {
      command: "npx",
      args: ["-y", legacy ? pkg.identifier : `${pkg.identifier}@${selected!.version}`, ...rtArgs],
    };
  }

  if (pkg.registryType === "pypi") {
    const rtArgs = normalizeRuntimeArgs(pkg.runtimeArguments ?? []);
    validateRuntimeArgs(rtArgs);
    return {
      command: "uvx",
      args: [legacy ? pkg.identifier : `${pkg.identifier}===${selected!.version}`, ...rtArgs],
    };
  }

  if (pkg.registryType === "oci") {
    const rtArgs = normalizeRuntimeArgs(pkg.runtimeArguments ?? []);
    validateRuntimeArgs(rtArgs);
    return {
      command: "docker",
      args: ["run", "--rm", "-i", pkg.identifier, ...rtArgs],
    };
  }


  throw new Error(
    `No install path found for server "${server.name}": no packages and no compatible remotes.`
  );
}

// ---------------------------------------------------------------------------
// formatTrustScore — pure function, rich display
// ---------------------------------------------------------------------------

/**
 * Format a trust score as a visual progress bar with breakdown details.
 */
export function formatTrustScore(trustScore: TrustScore): string {
  const { score, maxPossible, breakdown } = trustScore;

  // Renamed from `levelLabel` to free the name for the imported helper. `levelColor` is
  // case-insensitive, so the uppercase form is coloured now instead of falling through.
  const levelText = levelColor(levelLabel(trustScore).toUpperCase());
  const bar = scoreBar(score, maxPossible);

  const lines: string[] = [
    `${bar} ${score}/${maxPossible} ${levelText}`,
    `  \u251C\u2500 Health check: ${!healthCheckWasRun(trustScore) ? "not run" : breakdown.healthCheck > 0 ? "passed" : "failed"}`,
    `  \u251C\u2500 Static metadata scan: ${breakdown.staticScan}/40 points`,
    `  \u251C\u2500 Registry metadata: ${breakdown.registryMeta}/10 points (does not verify publisher identity)`,
    `  \u2514\u2500 External scan: ${externalCredited(trustScore) ? `${breakdown.externalScan}/20 points` : "not scored (no usable result)"}`,
  ];

  return lines.join("\n");
}

type PlannedClientInstall = {
  clientId: ClientId;
  adapter: ConfigAdapter;
  configPath: string;
  entry: McpServerEntry;
  before: Buffer | null;
};

type AttemptedClientInstall = PlannedClientInstall & {
  written?: Buffer | null;
};

function sameSnapshot(left: Buffer | null, right: Buffer | null): boolean {
  return left === null ? right === null : right !== null && left.equals(right);
}

async function snapshotConfigDefault(configPath: string): Promise<Buffer | null> {
  return readRegularFileNoFollow(configPath, { throwOnUnsafe: true });
}

/** Restore exact pre-install bytes without overwriting a later observed change. */
async function restoreConfigDefault(
  configPath: string,
  before: Buffer | null,
  written?: Buffer | null,
): Promise<void> {
  const current = await snapshotConfigDefault(configPath);
  if (sameSnapshot(current, before)) return;
  // A rejected write may have left another editor's changes in place.
  if (written == null || !sameSnapshot(current, written)) {
    throw new Error(`Cannot confirm the current config matches the install write: ${configPath}`);
  }
  if (before === null) {
    try {
      await unlink(configPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    return;
  }
  await writeFileAtomic(configPath, before, "client config rollback");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// handleInstall — main handler
// ---------------------------------------------------------------------------

/**
 * Core handler for `mcpm install <name>`.
 * All dependencies are injected for hermetic testability.
 */
export async function handleInstall(
  name: string,
  options: InstallOptions,
  deps: InstallDeps
): Promise<void> {
  const {
    registryClient,
    detectClients,
    getAdapter,
    getConfigPath,
    scanTier1,
    checkScannerAvailable,
    scanTier2,
    computeTrustScore,
    addToStore,
    confirm,
    promptEnvVars,
    output,
  } = deps;

  // -------------------------------------------------------------------------
  // Step 1: Fetch server metadata
  // -------------------------------------------------------------------------
  const serverEntry = await registryClient.getServer(name);
  assertPublication(serverEntry, name);

  // -------------------------------------------------------------------------
  // Step 1b: registry-delisting gate (fail closed, before any scan/output)
  // -------------------------------------------------------------------------
  // If the registry itself marks this server "deleted" (removed/withdrawn),
  // refuse to install. Fail-SAFE: ONLY an explicit "deleted" blocks; a
  // "deprecated" or absent/unknown status does not (surfaced as an advisory
  // finding by scanTier1 instead). See scanner/registry-status.ts.
  const statusGate = assessServerStatus(serverEntry);
  if (statusGate.blocks) {
    if (options.json === true) {
      output(
        JSON.stringify(
          {
            name,
            error: "server_delisted",
            status: statusGate.status,
            message: statusGate.statusMessage ?? null,
          },
          null,
          2
        )
      );
    }
    // statusMessage is registry free text and this error is printed to the terminal;
    // the --json branch above stays byte-faithful.
    throw new Error(
      `"${name}" has been deleted from the MCP registry${statusGate.statusMessage ? ` (${sanitizeForTerminal(statusGate.statusMessage)})` : ""}. Installation aborted.`
    );
  }

  // -------------------------------------------------------------------------
  // Step 2: Trust assessment
  // -------------------------------------------------------------------------
  const tier1Findings = scanTier1(serverEntry);
  const scannerAvailable = await checkScannerAvailable();

  let allFindings: Finding[] = [...tier1Findings];
  if (scannerAvailable) {
    const tier2Findings = await scanTier2(name);
    allFindings = [...allFindings, ...tier2Findings];
  }

  // Release-age cooldown: assessed ONCE so the score finding and the Step 2c
  // gate can never disagree — passing --min-release-age below 24 therefore also
  // lowers the scoring cooldown threshold (documented in the flag help text).
  // The medium finding lands unconditionally for fresh releases, with or
  // without the gate — that is the inversion fix, independent of the gate.
  const registryMeta = extractRegistryMeta(serverEntry);
  const releaseAge = assessReleaseAge({
    publishedAt: registryMeta.publishedAt,
    now: (deps.now ?? Date.now)(),
    minAgeHours: options.minReleaseAge ?? DEFAULT_MIN_RELEASE_AGE_HOURS,
  });
  if (releaseAge.finding) {
    allFindings = [...allFindings, releaseAge.finding];
  }

  const trustScoreInput: TrustScoreInput = {
    findings: allFindings,
    healthCheckPassed: null, // install does not run a health check
    hasExternalScanner: scannerAvailable,
    registryMeta,
  };

  const trustScore = computeTrustScore(trustScoreInput);

  // -------------------------------------------------------------------------
  // Step 2b: --min-trust gate (checked before any output or confirmation)
  // -------------------------------------------------------------------------
  // A threshold above what this gate can AWARD refuses every server in the registry,
  // forever, while the message below blames the server ("62/80 is below 63") and sends
  // the user looking for a better one. The gate scores with `healthCheckPassed: null`
  // and no download count, so 18 native points are unreachable here — see
  // `maxAchievableBeforeHealthCheck`. Keyed on what this score was CREDITED, never on
  // scanner availability; those differ, and the gap is the whole 63..82 band.
  //
  // Unlike `audit --fix`, both branches REFUSE — nothing is installed either way — so
  // this changes the diagnosis, not the safety. That is the entire point: TODOS #45.
  if (options.minTrust !== undefined) {
    const ceiling = maxAchievableBeforeHealthCheck(externalCredited(trustScore));
    if (options.minTrust > ceiling.score) {
      if (options.json === true) {
        output(
          JSON.stringify(
            { name, error: "min_trust_unsatisfiable", required: options.minTrust, ceiling: ceiling.score, maxPossible: ceiling.maxPossible },
            null,
            2
          )
        );
      }
      // Use this listing's observed score for the single-server install.
      // The model omits the npm launcher deduction. Audit can cover multiple
      // servers with different scanner credit and suggests no threshold.
      //
      // Scope the claim to this invocation. If an external scanner answered `--version`
      // but errored on THIS server, the scorer treats it as absent and the ceiling is the
      // native one — a statement about the run, not a law about every server.
      throw new Error(
        `--min-trust ${options.minTrust} is above ${ceiling.score}, the highest score \`mcpm install\` ` +
          `can award here. Install does not run a health check or read a ` +
          `download count, so ${ceiling.maxPossible - ceiling.score} of the ${ceiling.maxPossible} points are ` +
          `unreachable at install time. "${name}" scored ${trustScore.score}/${trustScore.maxPossible}. ` +
          `Use --min-trust ${trustScore.score} or lower to gate on evidence rather than on what install ` +
          `cannot measure.`
      );
    }
  }

  if (options.minTrust !== undefined && trustScore.score < options.minTrust) {
    if (options.json === true) {
      output(
        JSON.stringify(
          {
            name,
            error: "min_trust_not_met",
            score: trustScore.score,
            maxPossible: trustScore.maxPossible,
            required: options.minTrust,
            level: trustScore.level,
          },
          null,
          2
        )
      );
    }
    // The denominator is 80 unless the external-scanner bucket was credited, which is
    // the default — so a hardcoded /100 understated every score by 20 points of scale
    // and made a flawless 62/80 (77.5%) read as 62%.
    throw new Error(
      `Trust score ${trustScore.score}/${trustScore.maxPossible} is below the required minimum of ${options.minTrust}. Installation aborted.`
    );
  }

  // -------------------------------------------------------------------------
  // Step 2c: --min-release-age gate (checked before any output or confirmation)
  // -------------------------------------------------------------------------
  // Fail-closed when armed: a MISSING publish timestamp blocks too (blocksArmedGate)
  // — otherwise a registry/compromised mirror could defeat the gate by omitting
  // _meta (publishedAt is .optional() in OfficialMetaSchema). The score finding
  // stays fail-open for absent; only the explicitly armed gate hardens.
  if (
    options.minReleaseAge !== undefined &&
    options.allowFresh !== true &&
    releaseAge.blocksArmedGate
  ) {
    if (options.json === true) {
      output(
        JSON.stringify(
          {
            name,
            error: "release_age_not_met",
            ageHours: releaseAge.ageHours,
            required: options.minReleaseAge,
            reason: releaseAge.status,
          },
          null,
          2
        )
      );
    }
    const tail = "Installation aborted. Use --allow-fresh to bypass.";
    throw new Error(
      releaseAge.status === "future"
        ? `Release publish timestamp is in the future (clock skew or forged metadata); treated as within the ${options.minReleaseAge}-hour minimum release age. ${tail}`
        : releaseAge.status === "unparseable"
          ? `Release publish timestamp could not be parsed; treated as within the ${options.minReleaseAge}-hour minimum release age. ${tail}`
          : releaseAge.status === "absent"
            ? `Release publish timestamp is missing from the registry metadata, so release age cannot be verified against the ${options.minReleaseAge}-hour minimum. ${tail}`
            : `Release age ${releaseAge.ageHours}h is below the required minimum of ${options.minReleaseAge}h. ${tail}`
    );
  }

  // -------------------------------------------------------------------------
  // Step 3: Display trust score and confirm
  // -------------------------------------------------------------------------
  // Suppress the formatted summary in JSON mode. Interactive confirmation
  // still writes to stdout, and declining returns before the JSON result.
  const jsonMode = options.json === true;

  if (!jsonMode) {
    output(formatTrustScore(trustScore));
    output("");
  }

  if (options.yes !== true) {
    let shouldProceed: boolean;

    if (trustScore.level === "risky") {
      if (!jsonMode) {
        output(chalk.red("WARNING: This server has a low trust score and may be risky to install."));
        output(chalk.red("Security findings indicate potential dangers. Proceed with extreme caution."));
      }
      shouldProceed = await confirm(
        "I understand the risks and want to install this server anyway. Continue?"
      );
    } else if (isCleanPendingHealthCheck(trustScore)) {
      // Nothing was found, and nothing was run. Before TODOS #43 this took the CAUTION
      // branch, so a server with zero findings still warned about a "moderate trust score"
      // and asked for a caution-flavoured confirm — on essentially every install, since
      // install does not run a health check. That is consent fatigue
      // (the H12 concern), and it made the warning meaningless where it matters.
      // Still says what was NOT checked: quieter, not silent.
      if (!jsonMode) {
        output(
          chalk.cyan("No findings in the scored checks. Install does not run a health check. Server health is unknown.")
        );
      }
      shouldProceed = await confirm(`Install '${name}'?`);
    } else if (trustScore.level === "caution") {
      if (!jsonMode) {
        output(chalk.yellow("CAUTION: This server has a moderate trust score. Review the details above."));
      }
      shouldProceed = await confirm(`Install '${name}'? (caution recommended)`);
    } else {
      // GREEN — brief display, proceed
      shouldProceed = await confirm(`Install '${name}'?`);
    }

    if (!shouldProceed) {
      if (!jsonMode) output("Installation cancelled.");
      return;
    }
  }

  // -------------------------------------------------------------------------
  // Step 4: Detect and filter clients
  // -------------------------------------------------------------------------
  let targetClients = await detectClients();

  if (targetClients.length === 0) {
    throw new Error(
      `No supported client configs detected. Supported client IDs: ${CLIENT_IDS.join(", ")}.`
    );
  }

  if (options.client !== undefined) {
    if (!CLIENT_IDS.includes(options.client as ClientId)) {
      throw new Error(
        `Unknown client "${options.client}". Valid values: ${CLIENT_IDS.join(", ")}.`
      );
    }
    const requestedId = options.client as ClientId;
    if (!targetClients.includes(requestedId)) {
      throw new Error(clientConfigNotDetected(requestedId));
    }
    targetClients = [requestedId];
  }

  // -------------------------------------------------------------------------
  // Step 5: Check for already-installed (unless --force)
  // -------------------------------------------------------------------------
  if (options.force !== true) {
    for (const clientId of targetClients) {
      const adapter = getAdapter(clientId);
      const configPath = getConfigPath(clientId);
      // #23 follow-up (adversarial review): read() drops an entry that fails
      // shape validation, but addServer() checks the RAW config and would
      // still throw "already exists" for it — AFTER Step 6b has already
      // persisted keychain secrets and possibly written earlier clients.
      // Catch it here too, before any of that happens.
      let sawTarget = false;
      const existing = await adapter.read(configPath, (skippedName) => {
        if (skippedName === name) sawTarget = true;
      });
      if (Object.prototype.hasOwnProperty.call(existing, name) || sawTarget) {
        throw new Error(
          `Server '${name}' is already installed in ${clientId}. Review the existing entry before replacing it. ` +
          `For an authorized overwrite, retain the original install options and use --client ${clientId} --force.`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 7: Resolve (and thereby validate) each client's entry up front
  // -------------------------------------------------------------------------
  // resolveInstallEntry throws on an invalid identifier, so resolving here
  // before any config is written preserves fail-fast validation. The resolved
  // entries are reused in Step 8 to avoid recomputing them.
  const resolvedEntries = new Map<ClientId, McpServerEntry>();
  for (const clientId of targetClients) {
    resolvedEntries.set(clientId, resolveInstallEntry(serverEntry, clientId));
  }

  // -------------------------------------------------------------------------
  // Step 7b: H9 fail-closed gate for URL/HTTP-transport servers
  // -------------------------------------------------------------------------
  // A resolved entry with a `url` and no `command` runs UNGUARDED — the guard
  // relay only wraps a stdio process, so a non-stdio remote gets ZERO runtime
  // inspection. Mirror processUrlServer (up.ts): the MCP-surface kill-switch
  // (allowUrlServers === false) ALWAYS wins; otherwise DENY unless explicit
  // informed consent (`--allow-unguarded` this run, or a name already in the
  // persistent consent store). This is informed consent, NOT protection.
  const isUnguardedEntry = [...resolvedEntries.values()].some(
    (e) => e.url !== undefined && e.command === undefined
  );
  let recordUnguardedAfterInstall = false;
  if (isUnguardedEntry) {
    if (options.allowUrlServers === false) {
      throw new Error(
        `Server '${name}' uses a URL/HTTP transport and is not permitted via the MCP surface.`
      );
    }
    const previousConsented = deps.readUnguardedConsent
      ? await deps.readUnguardedConsent()
      : [];
    const alreadyConsented = previousConsented.includes(name);
    const consented = options.allowUnguarded === true || alreadyConsented;
    if (!consented) {
      throw new Error(
        `Server '${name}' would be UNGUARDED over URL/HTTP — no runtime ` +
          `inspection is possible (mcpm's guard relay only wraps stdio servers). ` +
          `If you accept this, keep the original client selection and add --allow-unguarded. Consent applies by server name across clients.`
      );
    }
    // First-time consent: warn in human output and try to save the name.
    if (!alreadyConsented) {
      if (!jsonMode) {
        output(
          chalk.yellow(
            "⚠ UNGUARDED: the relay cannot inspect this URL/HTTP entry. Consent does NOT add protection. " +
              "Saving consent by server name across clients is best-effort."
          )
        );
      }
      recordUnguardedAfterInstall = deps.recordUnguardedConsent !== undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Step 6: Resolve env vars to prompt for
  // -------------------------------------------------------------------------
  // Collect env vars from the best-match package
  const { server } = serverEntry;
  const bestPkg =
    server.packages.find((p) => p.registryType === "npm") ??
    server.packages.find((p) => p.registryType === "pypi") ??
    server.packages.find((p) => p.registryType === "oci") ??
    server.packages[0];

  const envVarDefs: EnvVar[] = bestPkg?.environmentVariables ?? [];
  const resolvedEnvVars = await promptEnvVars(envVarDefs);

  // Step 6b: Build the keychain projection without persisting it yet. Every
  // client-specific policy check and config snapshot must finish before the first
  // secret, store or client mutation.
  const secretsMode: SecretsMode = options.secrets ?? "plaintext";
  const secretPlan = planKeychainSecrets({
    serverName: name,
    resolvedEnv: resolvedEnvVars,
    isSecret: (key) => envVarDefs.find((d) => d.name === key)?.isSecret === true,
    mode: secretsMode,
  });
  const envForConfig = secretPlan.env;
  const storedSecretCount = secretPlan.storedCount;
  if (
    secretPlan.storage &&
    (!deps.restoreSecrets ||
      (!deps.setSecretsWithSnapshot && (!deps.setSecrets || !deps.snapshotSecrets)))
  ) {
    throw new Error("Keychain secret storage with rollback is unavailable.");
  }

  // -------------------------------------------------------------------------
  // Step 8: Preflight every client and snapshot every target
  // -------------------------------------------------------------------------
  const preflight: Array<Omit<PlannedClientInstall, "before">> = [];
  for (const clientId of targetClients) {
    const adapter = getAdapter(clientId);
    const configPath = getConfigPath(clientId);
    const rawEntry = resolvedEntries.get(clientId)!;

    // Merge env vars into the entry (immutable). In keychain mode envForConfig
    // carries placeholders in place of secret values; otherwise it === resolvedEnvVars.
    const entry: McpServerEntry = {
      ...rawEntry,
      ...(Object.keys(envForConfig).length > 0
        ? { env: { ...(rawEntry.env ?? {}), ...envForConfig } }
        : {}),
    };
    preflight.push({ clientId, adapter, configPath, entry });
  }

  // Claude Code currently supplies the only adapter-specific policy plan. Keep
  // this generic seam ahead of every durable write so later adapters cannot
  // silently reintroduce a write-time-only policy check.
  for (const planned of preflight) {
    if (!planned.adapter.planServerChange) continue;
    assertClaudePolicyPlan(
      await planned.adapter.planServerChange(planned.configPath, name, planned.entry),
    );
  }

  const snapshotConfig = deps.snapshotConfig ?? snapshotConfigDefault;
  const restoreConfig = deps.restoreConfig ?? restoreConfigDefault;
  const plannedClients: PlannedClientInstall[] = [];
  for (const planned of preflight) {
    plannedClients.push({ ...planned, before: await snapshotConfig(planned.configPath) });
  }

  const storeEntry: InstalledServer = {
    name,
    version: serverEntry.server.version,
    clients: [...targetClients],
    installedAt: new Date().toISOString(),
  };
  const installedClients: ClientId[] = [];
  const attemptedClients: AttemptedClientInstall[] = [];
  let secretBefore: SecretSnapshot | undefined;
  let secretWritten: SecretSnapshot | undefined;
  let tracking: "absent" | "unknown" | "retained" = "absent";

  try {
    if (secretPlan.storage) {
      if (deps.setSecretsWithSnapshot) {
        ({ before: secretBefore, written: secretWritten } =
          await deps.setSecretsWithSnapshot(
            secretPlan.storage.server,
            secretPlan.storage.values,
          ));
      } else {
        const keys = Object.keys(secretPlan.storage.values);
        secretBefore = await deps.snapshotSecrets!(secretPlan.storage.server, keys);
        await deps.setSecrets!(secretPlan.storage.server, secretPlan.storage.values);
        secretWritten = await deps.snapshotSecrets!(secretPlan.storage.server, keys);
      }
    }

    // Record the intended client set before activating any entry. If a later
    // rollback cannot restore a config, retaining this record keeps the live
    // definition visible to store-based audit/update inventory.
    tracking = "unknown";
    await addToStore(storeEntry);
    tracking = "retained";

    for (const planned of plannedClients) {
      const attempted: AttemptedClientInstall = { ...planned };
      attemptedClients.push(attempted);
      await planned.adapter.addServer(planned.configPath, name, planned.entry, {
        force: options.force,
      });
      attempted.written = await snapshotConfig(planned.configPath);
      installedClients.push(planned.clientId);
    }
  } catch (err) {
    const rollbackFailures: string[] = [];
    const strandedClients: ClientId[] = [];
    let secretRollbackFailed = false;

    for (const attempted of [...attemptedClients].reverse()) {
      try {
        await restoreConfig(
          attempted.configPath,
          attempted.before,
          attempted.written,
        );
      } catch (rollbackErr) {
        strandedClients.push(attempted.clientId);
        rollbackFailures.push(
          `${attempted.clientId} config (${errorText(rollbackErr)})`,
        );
      }
    }

    if (secretBefore) {
      try {
        const written =
          secretWritten ??
          (deps.snapshotSecrets
            ? await deps.snapshotSecrets(
                secretBefore.server,
                secretBefore.entries.map((entry) => entry.key),
              )
            : secretBefore);
        await deps.restoreSecrets!(secretBefore, written);
      } catch (rollbackErr) {
        secretRollbackFailed = true;
        rollbackFailures.push(`secret store (${errorText(rollbackErr)})`);
      }
    }

    // Remove the early tracking record only after every attempted client is
    // confirmed restored. A stranded live entry therefore remains inventoried.
    if (tracking !== "absent" && strandedClients.length === 0) {
      tracking = "unknown";
      if (!deps.removeFromStore) {
        rollbackFailures.push("mcpm store (rollback dependency unavailable)");
      } else {
        try {
          await deps.removeFromStore(storeEntry);
          tracking = "absent";
        } catch (rollbackErr) {
          rollbackFailures.push(`mcpm store (${errorText(rollbackErr)})`);
        }
      }
    }

    if (rollbackFailures.length > 0) {
      if (jsonMode) {
        // Only report known recovery state. Underlying errors can include private values.
        output(JSON.stringify({
          name, error: "rollback_incomplete", affectedClients: strandedClients,
          tracking, secretRollbackFailed,
        }, null, 2));
      }
      const trackingNote = tracking === "retained"
        ? ` The mcpm store record was retained so these clients remain tracked: ${strandedClients.join(", ")}.`
        : tracking === "unknown" ? " Could not confirm mcpm store cleanup." : "";
      throw new Error(
        `${errorText(err)}\n\nRollback incomplete for "${name}": ${rollbackFailures.join("; ")}.${trackingNote}`,
        { cause: err },
      );
    }
    throw err;
  }

  if (recordUnguardedAfterInstall) {
    await deps.recordUnguardedConsent!([name]).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Step 8b: Secret-storage notice
  // -------------------------------------------------------------------------
  if (!options.json) {
    if (secretsMode === "keychain" && storedSecretCount > 0) {
      output(
        chalk.green(
          `Stored ${storedSecretCount} secret(s) encrypted at rest in ~/.mcpm. ` +
          "With an OS keychain this protects against other-user/offline access (not " +
          "same-user processes); without one a machine-derived key is used that guards " +
          "casual local inspection only, NOT file exfiltration — run `mcpm secrets migrate` " +
          "once a keychain is available. " +
          KEYCHAIN_GUARD_GUIDANCE
        )
      );
    } else {
      const hasSecrets = envVarDefs.some((ev) => ev.isSecret && resolvedEnvVars[ev.name]);
      if (hasSecrets) {
        output(
          chalk.yellow(
            "Note: API keys are stored as plaintext in client config files. " +
            "Ensure config files have appropriate permissions (chmod 600)."
          )
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 10: Output result
  // -------------------------------------------------------------------------
  if (options.json === true) {
    const result = {
      name,
      version: serverEntry.server.version,
      clients: installedClients,
      trustScore: {
        score: trustScore.score,
        maxPossible: trustScore.maxPossible,
        level: trustScore.level,
      },
    };
    output(JSON.stringify(result, null, 2));
    return;
  }

  const clientList = installedClients.join(", ");
  output(chalk.green(`Installed '${name}' successfully into: ${clientList}`));
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { input, password } from "@inquirer/prompts";
import { clientConfigNotDetected, detectInstalledClients as _detectClients } from "../config/detector.js";
import { getConfigPath as _getConfigPath } from "../config/paths.js";
import {
  addInstalledServer as _addToStore,
  removeInstalledServerRecord as _removeFromStore,
} from "../store/servers.js";
import { scanTier1 as _scanTier1 } from "../scanner/tier1.js";
import { checkScannerAvailable as _checkScannerAvailable, scanTier2 as _scanTier2 } from "../scanner/tier2.js";
import { computeTrustScore as _computeTrustScore } from "../scanner/trust-score.js";
import { getAdapter as getAdapterDefault } from "../config/index.js";
import { confirm } from "../utils/confirm.js";
import { stdoutOutput } from "../utils/output.js";

async function promptEnvVarsDefault(
  vars: EnvVar[]
): Promise<Record<string, string>> {
  if (vars.length === 0) return {};

  const result: Record<string, string> = {};
  for (const envVar of vars) {
    if (!envVar.isRequired && !envVar.isSecret) continue;

    const defaultVal = envVar.default ?? "";
    const promptMessage = envVar.description
      ? `${envVar.name} (${envVar.description}):`
      : `${envVar.name}:`;

    let prompted: string;
    if (envVar.isSecret) {
      // Use password prompt to mask secret input — value is never echoed to the terminal
      prompted = await password({ message: promptMessage });
      if (!prompted && defaultVal) {
        prompted = defaultVal;
      }
    } else {
      prompted = await input({ message: promptMessage, default: defaultVal });
    }

    if (prompted) {
      result[envVar.name] = prompted;
    }
  }
  return result;
}

export function parseSecretsMode(raw: string): SecretsMode {
  if (raw !== "keychain" && raw !== "plaintext") {
    throw new InvalidArgumentError(
      `--secrets must be "keychain" or "plaintext", got: "${raw}"`
    );
  }
  return raw;
}

export function parseMinTrust(raw: string): number {
  // Reject anything that isn't plain decimal digits (blocks hex "0x50", scientific
  // notation "1e2", spaces, empty string, and negative sign before range check).
  if (!/^\d+$/.test(raw)) {
    throw new InvalidArgumentError(
      `--min-trust must be an integer between 0 and 100, got: "${raw}"`
    );
  }
  const n = Number(raw);
  if (n < 0 || n > 100) {
    throw new InvalidArgumentError(
      `--min-trust must be an integer between 0 and 100, got: "${raw}"`
    );
  }
  return n;
}

export function parseMinReleaseAge(raw: string): number {
  // Same regex-first discipline as parseMinTrust: blocks hex "0x18", "1e2",
  // spaces, empty string, negatives. Safe-integer check guards absurd lengths.
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new InvalidArgumentError(
      `--min-release-age must be a non-negative integer number of hours, got: "${raw}"`
    );
  }
  return Number(raw);
}

export function registerInstallCommand(program: Command): void {
  program
    .command("install <name>")
    .description("Install an MCP server from the registry")
    .option("-c, --client <id>", "install to a specific client only")
    .option("-y, --yes", "skip install confirmation (environment prompts may still run)")
    .option("-f, --force", "overwrite if server already installed")
    .option("--skip-health-check", "accepted for compatibility only (install does not run a health check)")
    .option("--json", "output result as JSON. Interactive confirmation prompts use stdout. Declining emits no JSON. Environment prompts may still run with --yes.")
    .option("--min-trust <n>", "require this trust score without a health check (unreachable thresholds are refused)", parseMinTrust)
    .option("--min-release-age <hours>", "abort install if the release is younger than this many hours OR its publish timestamp is missing/unparseable (fail-closed when set; also sets the scoring cooldown threshold; bypass with --allow-fresh)", parseMinReleaseAge)
    .option("--allow-fresh", "bypass the --min-release-age gate (including the missing-timestamp block)")
    .option("--secrets <mode>", "where to store secret env vars: 'keychain' (encrypted in ~/.mcpm, resolved by mcpm guard at launch) or 'plaintext' (default)", parseSecretsMode)
    .option("--allow-unguarded", "Allow URL/HTTP installation without relay inspection. Saving consent by server name across clients is best-effort.")
    .action(async (name: string, opts: { client?: string; yes?: boolean; force?: boolean; skipHealthCheck?: boolean; json?: boolean; minTrust?: number; minReleaseAge?: number; allowFresh?: boolean; secrets?: SecretsMode; allowUnguarded?: boolean }) => {
      const { RegistryClient } = await import("../registry/client.js");
      const client = new RegistryClient();
      const { readUnguardedConsent, writeUnguardedConsent, mergeUnguarded } = await import(
        "../guard/unguarded.js"
      );

      const installOptions: InstallOptions = {
        client: opts.client,
        yes: opts.yes,
        force: opts.force,
        skipHealthCheck: opts.skipHealthCheck,
        json: opts.json,
        minTrust: opts.minTrust,
        minReleaseAge: opts.minReleaseAge,
        allowFresh: opts.allowFresh,
        secrets: opts.secrets,
        allowUnguarded: opts.allowUnguarded,
      };

      const installDeps: InstallDeps = {
        registryClient: client,
        detectClients: _detectClients,
        getAdapter: getAdapterDefault,
        getConfigPath: _getConfigPath,
        scanTier1: _scanTier1,
        checkScannerAvailable: _checkScannerAvailable,
        scanTier2: (serverName: string) => _scanTier2(serverName),
        computeTrustScore: _computeTrustScore,
        addToStore: _addToStore,
        removeFromStore: _removeFromStore,
        confirm,
        promptEnvVars: promptEnvVarsDefault,
        output: stdoutOutput,
        setSecrets: _setSecrets,
        setSecretsWithSnapshot: _setSecretsWithSnapshot,
        snapshotSecrets: _snapshotSecrets,
        restoreSecrets: _restoreSecrets,
        now: () => Date.now(),
        readUnguardedConsent,
        recordUnguardedConsent: async (names) => {
          const previous = await readUnguardedConsent();
          await writeUnguardedConsent(mergeUnguarded(previous, names));
        },
      };

      try {
        await handleInstall(name, installOptions, installDeps);
      } catch (err) {
        if (installOptions.json !== true) {
          console.error(chalk.red((err as Error).message));
        }
        process.exit(1);
      }
    });
}
