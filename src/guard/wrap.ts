/**
 * Wrap-transformation helpers for `mcpm guard enable` (v0.5.0).
 *
 * Converts a plain MCP server config entry into a guard-wrapped entry
 * that invokes the relay as the actual subprocess, and detects / reverses
 * the transformation for `disable` + `status`.
 *
 * For an absolute dist/index.js invocation, defaultWrapContext records
 * the Node launcher and prepends the script path to the relay arguments.
 * Otherwise it uses bare mcpm, which the client must resolve on PATH.
 * Moving or removing the launcher or script can break later starts.
 *
 * The relay arguments start with guard run --inner and include the server
 * name and original-entry hash. Optional environment and confinement flags
 * also precede the -- separator. The original command and arguments follow
 * it, allowing disable to reconstruct a recognized wrapper without a backup.
 *
 * Two fields describe the original entry:
 *   - `--declared-env-json` (issue #20): a JSON array containing the KEY names
 *     of the original entry's declared `env`. run-inner uses these to forward
 *     ONLY a safe baseline (buildSafeEnv) + the server's own declared vars to
 *     the wrapped child, instead of the relay's entire process.env (which also
 *     holds the user's ambient shell secrets). The structured encoding keeps
 *     delimiter-like characters inside one exact key. `--declared-env` remains
 *     readable for wrappers created before the structured encoding.
 *   - `--orig-hash` (issue #29): a SHA-256 over the canonical original entry
 *     (command + args + sorted declared env keys). `unwrapEntry` recomputes
 *     it from the reconstructed entry and REFUSES to unwrap on mismatch, so a
 *     tampered wrapped entry cannot steer `guard disable` into writing an
 *     attacker command into the IDE config.
 */

import { CHILD_ENV_FIELD, wrapChildEnv, readChildEnv } from "./child-env.js";
import { createHash } from "node:crypto";
import { isAbsolute, dirname, join, win32 } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import type { ClientId } from "../config/paths.js";
import type { McpServerEntry } from "../config/adapters/index.js";

export const WRAP_MARKER_ARGS = ["guard", "run", "--inner"] as const;
export const WRAP_ARG_SEPARATOR = "--";
export const WRAP_SERVER_NAME_FLAG = "--server-name";
/** Legacy comma-delimited marker, retained for existing wrappers. */
export const WRAP_DECLARED_ENV_FLAG = "--declared-env";
export const WRAP_DECLARED_ENV_JSON_FLAG = "--declared-env-json";
export const WRAP_ORIG_HASH_FLAG = "--orig-hash";
// F1 confine marker tokens. `--confine-profile-hash <hex>` binds the entry to a
// stored ConfineProfile (spawn-time content-hash verify). `--confine-required` is
// a BARE flag replicating require_confine into the IDE config so a required server
// still fails closed even if ~/.mcpm/guard-confine.yaml is wiped. Both sit BEFORE
// `--` and are excluded from hashOriginalEntry, so `--orig-hash` is unaffected.
export const WRAP_CONFINE_HASH_FLAG = "--confine-profile-hash";
export const WRAP_CONFINE_REQUIRED_FLAG = "--confine-required";

/**
 * Select the Node launcher only for an absolute script argument ending
 * in dist/index.js. Other invocation paths, including a symlink named
 * mcpm, use the bare command even when the supplied path is absolute.
 */
export function resolveMcpmBinaryPath(argv: readonly string[] = process.argv): string {
  const script = argv[1];
  if (script && script.length > 0 && isAbsolute(script)) {
    if (script.endsWith("/dist/index.js") || script.endsWith("\\dist\\index.js")) {
      return argv[0] ?? "node";
    }
  }
  return "mcpm";
}

/**
 * Sorted, de-duplicated declared env KEY names from an original entry.
 * Sorting makes the marker (and the integrity hash) deterministic regardless
 * of object key order, so a round-trip is stable.
 */
function declaredEnvKeys(env: McpServerEntry["env"]): string[] {
  if (env === undefined) return [];
  return [...new Set(Object.keys(env))].sort();
}

/** Decode the structured declared-env marker without coercing any key. */
export function parseDeclaredEnvJson(value: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.every((key) => typeof key === "string")) {
    return null;
  }
  return parsed;
}

/**
 * Issue #29: canonical SHA-256 over the original entry's command, args,
 * declared env KEY names and any bound Codex home. Only fields reconstructable
 * from the wrap marker are hashed. Environment values stay in the config.
 * Newline-delimited length-prefixed encoding avoids any
 * ambiguity between, e.g., command "a b" + arg "c" vs command "a" + arg "b c".
 */
export function hashOriginalEntry(
  command: string,
  args: readonly string[],
  envKeys: readonly string[],
  codexHome?: string,
): string {
  const parts = [
    // A stripped Codex option must never leave a valid ordinary relay hash.
    ...(codexHome === undefined ? [] : [`codex-home:${codexHome.length}:${codexHome}`]),
    `cmd:${command}`,
    `args:${args.length}`,
    ...args.map((a, i) => `arg${i}:${a}`),
    `env:${envKeys.length}`,
    ...[...envKeys].sort().map((k) => `envkey:${k}`),
  ];
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/**
 * Build the args array for the wrapped command. The form sandwiches the
 * relay invocation between the resolved mcpm binary and the original
 * command, with `--` separating relay args from the wrapped server's
 * original argv. The `--declared-env-json` (issue #20) and `--orig-hash`
 * (issue #29) flags are placed BEFORE `--` so Commander parses them as
 * options rather than treating them as part of the wrapped argv.
 */
function buildWrappedArgs(
  serverName: string,
  origCommand: string,
  origArgs: readonly string[],
  envKeys: readonly string[],
  options: { scriptPath?: string; confine?: ConfineMarker; codexHome?: string } = {},
): string[] {
  const out: string[] = [];
  if (options.scriptPath) out.push(options.scriptPath);
  out.push(...WRAP_MARKER_ARGS, WRAP_SERVER_NAME_FLAG, serverName);
  if (options.codexHome) out.push("--codex-home", options.codexHome);
  if (envKeys.length > 0) {
    out.push(WRAP_DECLARED_ENV_JSON_FLAG, JSON.stringify(envKeys));
  }
  out.push(WRAP_ORIG_HASH_FLAG, hashOriginalEntry(origCommand, origArgs, envKeys, options.codexHome));
  // F1: confine tokens go AFTER --orig-hash and BEFORE `--`. They are NOT part of
  // hashOriginalEntry's inputs, and origStartIdx still points past `--`, so the
  // orig-hash check + unwrap reconstruction are unaffected.
  if (options.confine) {
    // Refuse to embed a malformed hash: parseMarker rejects a non-64-hex value at
    // read time (→ malformed marker), so writing one would silently degrade the
    // server on the next spawn. Fail loudly at enable time instead.
    if (!/^[0-9a-f]{64}$/.test(options.confine.profileHash)) {
      throw new Error(
        `wrapEntry: confine profileHash must be 64 lowercase hex chars, got ` +
          `${JSON.stringify(options.confine.profileHash)}`,
      );
    }
    out.push(WRAP_CONFINE_HASH_FLAG, options.confine.profileHash);
    if (options.confine.required) out.push(WRAP_CONFINE_REQUIRED_FLAG);
  }
  out.push(WRAP_ARG_SEPARATOR, origCommand, ...origArgs);
  return out;
}

export interface WrapContext {
  readonly mcpmBinary: string;
  readonly scriptPath?: string;
  readonly codexHome?: string;
}

/**
 * F1: per-server confine info embedded into the wrap marker. Passed to wrapEntry
 * (not folded into the shared WrapContext, which carries no per-server data).
 */
export interface ConfineMarker {
  /** SHA-256 content hash of the stored ConfineProfile (hashConfineProfile). */
  readonly profileHash: string;
  /** Whether to emit the bare --confine-required flag (require_confine). */
  readonly required: boolean;
}

export function defaultWrapContext(argv: readonly string[] = process.argv): WrapContext {
  const binary = resolveMcpmBinaryPath(argv);
  const script = argv[1];
  // When binary === argv[0] (node), we must also prepend the script path.
  // Only embed scriptPath when it's absolute (SECURITY F4 — same rationale).
  if (binary === argv[0] && script && isAbsolute(script)) {
    return { mcpmBinary: binary, scriptPath: script };
  }
  return { mcpmBinary: binary };
}

// VS Code resolves these names in the launch before Guard sees argv. Unknown
// names can be literal server input. Never infer a resolved value at launch.
// https://code.visualstudio.com/docs/reference/variables-reference
const vscodeVariables = new Set([
  "workspaceFolder", "workspaceFolderBasename", "workspaceRoot", "workspaceRootFolderName",
  "userHome", "cwd", "file", "fileWorkspaceFolder", "fileWorkspaceFolderBasename",
  "relativeFile", "relativeFileDirname", "fileBasename", "fileBasenameNoExtension",
  "fileExtname", "fileDirname", "fileDirnameBasename", "lineNumber", "columnNumber",
  "selectedText", "execPath", "execInstallFolder", "defaultBuildTask", "extensionInstallFolder",
  "pathSeparator", "/", "pathListSeparator", ":", "env", "config", "command", "input",
]);

export class GuardLaunchVariableError extends Error {}

export function assertGuardLaunchCompatible(client: ClientId, entry: McpServerEntry): void {
  if (client !== "vscode" || !entry.command) return;
  for (const value of [entry.command, ...(entry.args ?? [])]) {
    const lastClose = value.lastIndexOf("}");
    for (const match of value.matchAll(/\$\{([a-zA-Z]+|\/|:)(?=[:}])/g)) {
      if (match.index < lastClose && vscodeVariables.has(match[1])) {
        throw new GuardLaunchVariableError(
          "VS Code may expand variables before Guard verifies the launch. " +
          "Use a reviewed literal command and arguments. Keep secrets out of both.",
        );
      }
    }
  }
}

/**
 * Wrap an entry. Pure function — never mutates the input.
 */
export function wrapEntry(
  serverName: string,
  entry: McpServerEntry,
  ctx: WrapContext,
  confine?: ConfineMarker,
): McpServerEntry {
  if (!entry.command) {
    throw new Error(
      `Server "${serverName}" has no command field; cannot wrap. Only stdio-transport servers are wrappable in v0.5.0 (HTTP-transport via 'url' is deferred to V2).`,
    );
  }
  // VS Code loads envFile into the launcher before spawning it. Such settings
  // cannot pass through wrapChildEnv, so retaining it would configure the guard.
  if ((entry as McpServerEntry & { envFile?: unknown }).envFile) {
    throw new Error("Cannot guard a server with envFile; move its settings into env and remove envFile so startup controls can be isolated from the guard");
  }
  const args = buildWrappedArgs(
    serverName,
    entry.command,
    entry.args ?? [],
    declaredEnvKeys(entry.env),
    { scriptPath: ctx.scriptPath, codexHome: ctx.codexHome, confine },
  );
  return {
    ...entry,
    command: ctx.mcpmBinary,
    args,
    ...(entry.env !== undefined ? { env: wrapChildEnv(entry.env) } : {}),
  };
}

/** Static launcher recognition, not authentication of the installed binary. */
function launcherMarkerIndex(entry: McpServerEntry): number {
  const command = entry.command;
  if (!command) return -1;
  const base = win32.basename(command);
  if (/^mcpm(?:\.cmd|\.exe)?$/i.test(base)) return 0;
  if (!/^node(?:\.exe)?$/i.test(base)) return -1;
  const script = entry.args?.[0];
  if (typeof script !== "string" || !(isAbsolute(script) || win32.isAbsolute(script))) return -1;
  try {
    const resolved = realpathSync(script);
    const root = dirname(dirname(resolved));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.name === "@getmcpm/cli" && pkg.bin?.mcpm === "./dist/index.js" &&
        resolved === realpathSync(join(root, pkg.bin.mcpm))) return 1;
  } catch { /* Missing/moved launchers require explicit repair. */ }
  return -1;
}

export type WrapState = "plain" | "recognized" | "ambiguous";
// Keep the whole repair message within the terminal sanitizer's 256-character limit.
export const WRAP_RECOVERY_GUIDANCE =
  "Stop the server. Restore only its unwrapped entry from a trusted client-config backup. " +
  "Use mcpm guard enable --client <id> --server <name> with --confine if originally used. " +
  "Verify profile and markers before restart.";
export const WRAP_REPAIR_MESSAGE = "Ambiguous guard wrapper. " + WRAP_RECOVERY_GUIDANCE;

export function classifyWrap(entry: McpServerEntry): WrapState {
  if (!entry.args) return "plain";
  const stringArgs = entry.args.every((arg) => typeof arg === "string");
  if ((!stringArgs || !entry.command) && findMarkerIndex(entry.args) !== -1) return "ambiguous";
  const index = launcherMarkerIndex(entry);
  const base = win32.basename(entry.command ?? "");
  const script = typeof entry.args[0] === "string" ? entry.args[0].replaceAll("\\", "/") : undefined;
  const plausibleLauncher = /^mcpm(?:\.cmd|\.exe)?$/i.test(base) ||
    (/^node(?:\.exe)?$/i.test(base) && script?.endsWith("/dist/index.js"));
  const prefix = index >= 0 ? index : /^node(?:\.exe)?$/i.test(base) ? 1 : 0;
  if (findMarkerIndex(entry.args) === -1 &&
      !((index >= 0 || plausibleLauncher) && entry.args[prefix] === "guard" && entry.args[prefix + 1] === "run")) return "plain";
  if (index < 0 && !plausibleLauncher) return "plain";
  if (!stringArgs || index < 0 || !WRAP_MARKER_ARGS.every((arg, i) => entry.args![index + i] === arg)) return "ambiguous";
  return unwrapEntry(entry) === null ? "ambiguous" : "recognized";
}

export function assertUnambiguousWrap(entry: McpServerEntry): void {
  if (classifyWrap(entry) === "ambiguous") throw new Error(WRAP_REPAIR_MESSAGE);
}

export function isWrapped(entry: McpServerEntry): boolean {
  return classifyWrap(entry) === "recognized";
}

function findMarkerIndex(args: readonly string[]): number {
  for (let i = 0; i <= args.length - WRAP_MARKER_ARGS.length; i++) {
    let match = true;
    for (let j = 0; j < WRAP_MARKER_ARGS.length; j++) {
      if (args[i + j] !== WRAP_MARKER_ARGS[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

/**
 * Parsed view of the marker section between the WRAP_MARKER_ARGS sequence and
 * the `--` separator: `--server-name <name> [--declared-env-json <json>]
 * [--orig-hash <hex>]`. Returns null when the section is structurally invalid.
 */
interface ParsedMarker {
  readonly serverName: string;
  readonly codexHome?: string;
  readonly declaredEnvKeys: string[];
  readonly origHash: string | null;
  /** F1: the --confine-profile-hash value (validated 64-hex), or null. */
  readonly confineProfileHash: string | null;
  /** F1: whether the bare --confine-required flag was present. */
  readonly confineRequired: boolean;
  /** Index (into entry.args) of the element immediately after `--`. */
  readonly origStartIdx: number;
}

function parseMarker(args: readonly string[]): ParsedMarker | null {
  const markerIdx = findMarkerIndex(args);
  if (markerIdx === -1) return null;
  let i = markerIdx + WRAP_MARKER_ARGS.length;

  // Required: --server-name <name>
  if (args[i] !== WRAP_SERVER_NAME_FLAG) return null;
  const serverName = args[i + 1];
  if (!serverName || serverName.startsWith("--")) return null;
  i += 2;

  let declaredEnvKeys: string[] = [];
  let codexHome: string | undefined;
  let origHash: string | null = null;
  let confineProfileHash: string | null = null;
  let confineRequired = false;
  let declaredEnvSeen = false;

  const seen = new Set<string>();
  // Optional named flags, in any order, until the `--` separator.
  while (i < args.length && args[i] !== WRAP_ARG_SEPARATOR) {
    const flag = args[i];
    const value = args[i + 1];
    if (seen.has(flag!) || (flag !== WRAP_CONFINE_REQUIRED_FLAG && (value === undefined || value.startsWith("--")))) return null;
    seen.add(flag!);
    if (flag === "--codex-home" && value && isAbsolute(value)) {
      codexHome = value;
      i += 2;
    } else if (flag === WRAP_DECLARED_ENV_FLAG && value !== undefined && !declaredEnvSeen) {
      declaredEnvSeen = true;
      declaredEnvKeys = value.length > 0 ? value.split(",") : [];
      i += 2;
    } else if (flag === WRAP_DECLARED_ENV_JSON_FLAG && value !== undefined && !declaredEnvSeen) {
      const parsed = parseDeclaredEnvJson(value);
      if (parsed === null) return null;
      declaredEnvSeen = true;
      declaredEnvKeys = parsed;
      i += 2;
    } else if (flag === WRAP_ORIG_HASH_FLAG && value !== undefined) {
      origHash = value;
      i += 2;
    } else if (flag === WRAP_CONFINE_HASH_FLAG && value !== undefined) {
      // Validate the shape here so a crafted `--confine-profile-hash --` can't
      // pass `--` as the value and shift the real separator (a marker that would
      // corrupt origStartIdx is treated as malformed).
      if (!/^[0-9a-f]{64}$/.test(value)) return null;
      confineProfileHash = value;
      i += 2;
    } else if (flag === WRAP_CONFINE_REQUIRED_FLAG) {
      // Bare boolean flag — NO value; advance by ONE (not two).
      confineRequired = true;
      i += 1;
    } else {
      // Unknown token before the separator — marker is malformed.
      return null;
    }
  }

  if (confineRequired && !confineProfileHash) return null;
  if (args[i] !== WRAP_ARG_SEPARATOR) return null; // no separator found
  return {
    serverName,
    codexHome,
    declaredEnvKeys,
    origHash,
    confineProfileHash,
    confineRequired,
    origStartIdx: i + 1,
  };
}

/**
 * Reverse a wrap by parsing the marker and pulling out the original command +
 * args. Returns null if the entry doesn't look wrapped, the marker is
 * malformed, or (issue #29) the embedded `--orig-hash` does not match a hash
 * recomputed from the reconstructed entry — callers should fall back to a
 * `.bak` restore or refuse to unwrap (Eng review F6.5).
 */
export function unwrapEntry(entry: McpServerEntry): McpServerEntry | null {
  if (!entry.args) return null;
  const index = launcherMarkerIndex(entry);
  if (index < 0 || !WRAP_MARKER_ARGS.every((arg, i) => entry.args![index + i] === arg)) return null;
  const marker = parseMarker(entry.args);
  if (marker === null) return null;

  const origCommand = entry.args[marker.origStartIdx];
  if (!origCommand) return null;
  const origArgs = entry.args.slice(marker.origStartIdx + 1);

  // Issue #29: verify the integrity hash before trusting reconstructed args.
  // A tampered marker (or a manual edit) that rewrites the wrapped command or
  // the declared-env list will not match the embedded hash, so we refuse to
  // write an attacker-influenced command back into the IDE config.
  //
  // Fail closed when the hash is absent. An attacker can strip the
  // `--orig-hash <hex>` pair from a wrapped entry to skip verification entirely
  // (a downgrade/strip bypass); treating a missing hash as "legacy, trust it"
  // would re-open exactly the hole the hash closes. Every entry this mcpm wraps
  // carries the flag, so refusing here only rejects tampered (or genuinely
  // pre-hash legacy) markers. Recovery requires a reviewed original entry.
  if (marker.origHash === null) return null;
  const recomputed = hashOriginalEntry(origCommand, origArgs, marker.declaredEnvKeys, marker.codexHome);
  if (recomputed !== marker.origHash) return null;

  const unwrapped: McpServerEntry = { ...entry, command: origCommand };
  delete unwrapped.args;
  if (origArgs.length > 0) unwrapped.args = [...origArgs];
  try {
    const child = readChildEnv(entry.env ?? {}, marker.declaredEnvKeys, true);
    if (entry.env !== undefined) {
      unwrapped.env = { ...entry.env, ...child };
      delete unwrapped.env[CHILD_ENV_FIELD];
    }
  } catch {
    return null;
  }
  return unwrapped;
}

/** Update a verified wrap, retaining its launcher and confinement binding. */
export function rewrapEntry(wrapped: McpServerEntry, original: McpServerEntry): McpServerEntry {
  if (!wrapped.command || unwrapEntry(wrapped) === null) throw new Error("Guard wrap is malformed or has an integrity mismatch; refusing to update it");
  const marker = parseMarker(wrapped.args!)!;
  if (marker.confineRequired && !marker.confineProfileHash) {
    throw new Error("Required confinement has no profile hash; refusing to update it");
  }
  const next = wrapEntry(marker.serverName, original, { mcpmBinary: wrapped.command!, codexHome: marker.codexHome },
    marker.confineProfileHash ? { profileHash: marker.confineProfileHash, required: marker.confineRequired } : undefined);
  return { ...next, args: [...wrapped.args!.slice(0, findMarkerIndex(wrapped.args!)), ...next.args!] };
}
