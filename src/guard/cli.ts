/**
 * CLI handlers for `mcpm guard enable / disable / status` (v0.5.0).
 *
 * Glue between Commander and the orchestrator. Format-only — no
 * filesystem I/O outside the orchestrator's adapter calls.
 */

import chalk from "chalk";
import { describeClaudePolicyPlan } from "../config/claude-policy.js";
import { access } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { ClientId } from "../config/paths.js";
import { CLIENT_IDS, getConfigPath } from "../config/paths.js";
import { detectInstalledClients } from "../config/detector.js";
import { getAdapter } from "../config/adapters/factory.js";
import {
  enableGuardAcrossClients,
  previewEnableAcrossClients,
  disableGuardAcrossClients,
  statusAcrossClients,
  type ClientReport,
  type EnableDisableSummary,
  type StatusReport,
  type OrchestratorDeps,
} from "./orchestrator.js";
import os from "node:os";
import { GuardLaunchVariableError, defaultWrapContext, isWrapped, classifyWrap, unwrapEntry, type ConfineMarker } from "./wrap.js";
import { deriveDefaultProfile } from "./confine/derive.js";
import {
  readConfineStore,
  ConfineIntegrityError,
  updateConfineStore,
  withProfile,
  confineSandboxRoot,
} from "./confine/store.js";
import { hashConfineProfile, type ConfineStore } from "./confine/profile.js";
import { isConfineBackendAvailable } from "./confine/apply.js";
import { SANDBOX_EXEC_PATH } from "./confine/backend-macos.js";
import { placeholderEnvKeys } from "../store/keychain.js";
import {
  readUnguardedConsent,
  writeUnguardedConsent,
  mergeUnguarded,
  isNewUnguarded,
} from "./unguarded.js";

const CLIENT_LABELS: Record<ClientId, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  vscode: "VS Code",
  windsurf: "Windsurf",
  "gemini-cli": "Gemini CLI",
};

// Re-export the shared sanitizer under the local name (security review Step 7 F5:
// the cli.ts local version missed ESC + OSC; share the run-inner.ts one instead).
import { sanitizeForTerminal as sanitize } from "./sanitize.js";

interface CommandIO {
  readonly write: (s: string) => void;
}

function buildDeps(extra: Partial<OrchestratorDeps> = {}): OrchestratorDeps {
  return {
    detectClients: detectInstalledClients,
    getAdapter,
    getConfigPath,
    wrapContext: defaultWrapContext(),
    readUnguardedConsent,
    recordUnguardedConsent: async (names) => {
      // Union the newly-consented names into the persistent store.
      const previous = await readUnguardedConsent();
      await writeUnguardedConsent(mergeUnguarded(previous, names));
    },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// enable
// ---------------------------------------------------------------------------

export interface EnableOpts extends CommandIO {
  readonly client?: ClientId;
  readonly server?: string;
  readonly dryRun?: boolean;
  /** H9: `--allow-unguarded` — acknowledge entries without a command by name. */
  readonly allowUnguarded?: boolean;
  /** F1: `--confine` — enroll wrapped stdio servers in OS confinement (v1: standard). */
  readonly confine?: "standard" | "off";
}

export async function runEnableCommand(opts: EnableOpts): Promise<void> {
  // H9: capture the previous consent set BEFORE the run so we can warn-once
  // (full UNGUARDED warning only when the set GAINS a server — additions
  // re-warn; removals/unchanged stay quiet — anti-rubber-stamp, §5 H9).
  const previousConsented = await readUnguardedConsent();

  if (opts.dryRun === true) {
    await printEnableDryRun(opts);
    return;
  }

  if (opts.confine === "off") {
    // Acknowledge the flag so `--confine off` isn't a silent no-op.
    opts.write("OS confinement: skipped (--confine off).\n");
  }

  // F1: build the name→marker map BEFORE the orchestrator runs, so the same
  // content hash is embedded across every client that wraps a given server. A
  // corrupt/tampered confine store ABORTS the enable (store left untouched)
  // rather than silently clobbering previously-enrolled servers or masking tamper.
  let confineMarkers: ReadonlyMap<string, ConfineMarker> | undefined;
  if (opts.confine === "standard") {
    try {
      confineMarkers = await computeConfineMarkers({
        client: opts.client,
        server: opts.server,
        write: opts.write,
      });
    } catch (err) {
      if (err instanceof GuardLaunchVariableError) throw err;
      opts.write(
        chalk.yellow(`\n⚠ OS confinement aborted: ${sanitize((err as Error).message)}`) + "\n",
      );
      if ((err as Error).message.startsWith("Claude Code file policy")) throw new Error("OS confinement enrollment refused");
      return;
    }
  }

  const deps = buildDeps({ allowUnguarded: opts.allowUnguarded, confineMarkers });
  const summary = await enableGuardAcrossClients(deps, opts);
  printEnableDisable(summary, opts);
  printUnguardedWarning(summary, previousConsented, opts);
  if (confineMarkers !== undefined) printConfineNotice(confineMarkers, opts);
  if (summary.totalChanged > 0) printRestartReminder(opts);
  if (summary.clients.some(client => client.error?.startsWith("Claude Code file policy") || client.servers.some(server => server.reason?.startsWith("Claude Code file policy")))) throw new Error("Claude Code file policy refused one or more transformations");
}

async function printEnableDryRun(opts: EnableOpts): Promise<void> {
  let confineMarkers: ReadonlyMap<string, ConfineMarker> | undefined;
  if (opts.confine === "standard") {
    try { confineMarkers = await computeConfineMarkers({ ...opts, dryRun: true }); }
    catch (error) {
      if (error instanceof GuardLaunchVariableError) throw error;
      opts.write(`OS confinement aborted: ${sanitize((error as Error).message)}\n`);
      throw new Error("OS confinement enrollment refused");
    }
  }
  const plans = await previewEnableAcrossClients(buildDeps({ allowUnguarded: opts.allowUnguarded, confineMarkers }), opts);
  const confineNote = opts.confine === "standard" ? " (with OS confinement)" : "";
  opts.write(`Dry-run: planned wraps${confineNote}\n`);
  for (const plan of plans) {
    opts.write(`  ${CLIENT_LABELS[plan.clientId]}: would wrap ${plan.transforms.length} server(s)\n`);
    if (plan.readError) opts.write(`    ⚠ ${sanitize(plan.readError)}\n`);
    for (const { name, policy } of plan.transforms) opts.write(`    + ${sanitize(name)}${policy ? `: ${describeClaudePolicyPlan(policy)}` : ""}\n`);
    for (const { name, reason } of plan.skipped) opts.write(`    ⚠ ${reason.includes("malformed") ? "MALFORMED " : ""}${sanitize(name)}: ${sanitize(reason)}\n`);
    for (const { name, reason } of plan.unguarded) opts.write(`    ⚠ ${sanitize(name)}: ${sanitize(reason)}\n`);
    if (plan.clientId === "claude-code") opts.write("    File-policy projection only; overall host policy UNKNOWN (server-managed/MDM/registry/session/other projects unobserved).\n");
  }
  if (plans.some(plan => plan.readError?.startsWith("Claude Code file policy") || plan.skipped.some(skip => skip.reason.startsWith("Claude Code file policy")))) throw new Error("Claude Code file policy refused the dry-run transformation");
}

// ---------------------------------------------------------------------------
// F1 confine: marker computation + doctor
// ---------------------------------------------------------------------------

export interface ConfineComputeOpts {
  readonly client?: ClientId;
  readonly server?: string;
  readonly write: (s: string) => void;
  readonly dryRun?: boolean;
}

interface ConfineTarget {
  readonly command: string;
  readonly args?: readonly string[];
}

/**
 * De-duped (by name) set of candidates for wrapping that need a
 * confine profile: unwrapped STDIO servers only (url/HTTP have no command;
 * already-wrapped servers aren't re-wrapped), respecting `--client`/`--server`.
 */
async function collectConfineTargets(opts: ConfineComputeOpts): Promise<Map<string, ConfineTarget>> {
  const targets = new Map<string, ConfineTarget>();
  let clients: ClientId[];
  try {
    clients = await detectInstalledClients();
  } catch {
    return targets;
  }
  if (opts.client !== undefined) clients = clients.filter((c) => c === opts.client);
  for (const clientId of clients) {
    let entries;
    try {
      // #59: a malformed entry is not enrolled for confinement — fail-safe
      // (mcpm will not sandbox a command it could not parse) and not silent,
      // because `enable` runs the orchestrator over the same configs in the
      // same invocation and reports the entry by name in its `skipped` list.
      // A NO-OP, not the default: the default's stderr line is what printed
      // the same name a SECOND time in one command. (The comment here
      // previously claimed the opposite — wiring would duplicate — which had
      // it exactly backwards.)
      entries = await getAdapter(clientId).read(getConfigPath(clientId), () => {});
    } catch {
      continue; // missing/unreadable config — skip (mirrors enable's read handling)
    }
    for (const [name, entry] of Object.entries(entries)) {
      if (opts.server !== undefined && name !== opts.server) continue;
      if (!entry.command || classifyWrap(entry) !== "plain") continue;
      // Tie-breaker: first client wins. If the same server NAME runs a different
      // command across clients (e.g. `npx` in one, `node` in another), the net
      // classification is taken from the first-seen command for new profiles.
      // --client scopes the write, but existing profiles are shared by name.
      if (!targets.has(name)) targets.set(name, { command: entry.command, args: entry.args });
    }
  }
  return targets;
}

/**
 * Build the name→marker map before attempting client writes, persisting a
 * ConfineProfile for genuinely-new servers. Returns markers for the orchestrator
 * to embed. Two load-bearing properties:
 *
 *   1. FAIL CLOSED on a corrupt/tampered store — `readConfineStore` throws only on
 *      a genuine integrity/shape/version error (ENOENT returns an empty store), so
 *      we let it PROPAGATE (the caller aborts the enable). We must never fall back
 *      to an empty store + overwrite: that would erase previously-enrolled servers
 *      and mask the tamper signal.
 *   2. REUSE an already-stored profile rather than re-deriving it. A re-derive would
 *      mint a fresh `capturedAt`; even though captured_at is excluded from the hash,
 *      reusing avoids churning the store on a retry and keeps the binding stable.
 *      (v1 does not re-enroll a server whose command changed — that's the deferred
 *      per-server `guard confine` command; the existing profile is the safe choice.)
 */
export async function computeConfineMarkers(
  opts: ConfineComputeOpts,
): Promise<ReadonlyMap<string, ConfineMarker>> {
  const targets = await collectConfineTargets(opts);
  if (targets.size === 0) return new Map();

  let store: ConfineStore | undefined;
  try {
    store = await readConfineStore();
  } catch (err) {
    // An overlapping writer may be between its two renames. Confirm under its lock.
    if (opts.dryRun || !(err instanceof ConfineIntegrityError)) {
      throw new Error(`Refusing to enroll. Cannot read ~/.mcpm/guard-confine.yaml: ${(err as Error).message}`);
    }
  }

  const preview = async (confineMarkers: Map<string, ConfineMarker>) => {
    const plans = await previewEnableAcrossClients(buildDeps({ confineMarkers }), opts);
    const policyRefusal = plans.flatMap(plan => plan.skipped).find(skip => skip.reason.startsWith("Claude Code file policy"));
    if (policyRefusal) throw new Error(policyRefusal.reason);
  };
  const initial = store && await resolveConfineMarkers(targets, store);
  if (initial) {
    await preview(initial.markers);
    if (opts.dryRun || initial.storeToWrite === null) return initial.markers;
  }

  return updateConfineStore(async (current) => {
    const { markers, storeToWrite } = await resolveConfineMarkers(targets, current);
    // A competing enrollment can change the exact wrapper checked by file policy.
    if (!isDeepStrictEqual(markers, initial?.markers)) await preview(markers);
    return { storeToWrite, result: markers };
  });
}

/**
 * Build the markers for `targets`: reuse an already-stored profile (stable hash,
 * no store churn) or derive+stage a new one. Returns the markers and the store to
 * persist (null when nothing new was added, so the caller skips the write).
 */
async function resolveConfineMarkers(
  targets: Map<string, ConfineTarget>,
  store: ConfineStore,
): Promise<{ markers: Map<string, ConfineMarker>; storeToWrite: ConfineStore | null }> {
  const markers = new Map<string, ConfineMarker>();
  const home = os.homedir();
  const sandboxRoot = await confineSandboxRoot();
  const tmpDir = os.tmpdir();
  const capturedAt = new Date().toISOString();
  let next = store;
  let added = 0;
  for (const [name, target] of targets) {
    const existing = Object.hasOwn(store.servers, name) ? store.servers[name] : undefined;
    if (existing !== undefined) {
      markers.set(name, {
        profileHash: hashConfineProfile(existing),
        required: existing.require_confine,
      });
      continue;
    }
    const profile = deriveDefaultProfile({
      serverName: name,
      command: target.command,
      args: target.args,
      home,
      sandboxRoot,
      tmpDir,
      capturedAt,
    });
    next = withProfile(next, name, profile);
    added += 1;
    markers.set(name, {
      profileHash: hashConfineProfile(profile),
      required: profile.require_confine,
    });
  }
  return { markers, storeToWrite: added > 0 ? next : null };
}

function printConfineNotice(
  confineMarkers: ReadonlyMap<string, ConfineMarker>,
  opts: CommandIO,
): void {
  if (confineMarkers.size === 0) {
    opts.write("\nOS confinement: no unwrapped stdio servers to enroll.\n");
    return;
  }
  opts.write(
    `\n🔒 ${confineMarkers.size} server(s) enrolled in OS confinement (standard tier). ` +
      "Enrollment does not confirm wrapping or runtime enforcement. Check the per-client results " +
      "and confinement markers before restarting. Run `mcpm guard doctor-confine` to review profiles.\n",
  );
  if (!isConfineBackendAvailable()) {
    opts.write(
      chalk.yellow(
        "⚠ No OS sandbox backend available. Optional profiles can run UNCONFINED. " +
          "Required profiles refuse to start.",
      ) + "\n",
    );
  }
}

export interface DoctorConfineOpts extends CommandIO {
  readonly json?: boolean;
}

interface DoctorConfineServer {
  readonly name: string;
  readonly tier: string;
  readonly net: string;
  readonly requireConfine: boolean;
}

export async function runDoctorConfineCommand(opts: DoctorConfineOpts): Promise<void> {
  const backendAvailable = isConfineBackendAvailable();
  let servers: DoctorConfineServer[] = [];
  let storeError: string | undefined;
  try {
    const store = await readConfineStore();
    servers = Object.entries(store.servers).map(([name, p]) => ({
      name,
      tier: p.tier,
      net: p.net,
      requireConfine: p.require_confine,
    }));
  } catch (err) {
    storeError = (err as Error).message;
  }
  opts.write(
    opts.json === true
      ? renderDoctorConfineJson(backendAvailable, servers, storeError)
      : renderDoctorConfineText(backendAvailable, servers, storeError),
  );
}

function renderDoctorConfineJson(
  backendAvailable: boolean,
  servers: readonly DoctorConfineServer[],
  storeError: string | undefined,
): string {
  return (
    JSON.stringify(
      {
        platform: process.platform,
        backendAvailable,
        sandboxExecPath: process.platform === "darwin" ? SANDBOX_EXEC_PATH : null,
        // sanitize: an OS error message can carry control chars / ANSI (parity
        // with the text branch, which already sanitizes).
        storeError: storeError !== undefined ? sanitize(storeError) : null,
        servers,
      },
      null,
      2,
    ) + "\n"
  );
}

function renderDoctorConfineText(
  backendAvailable: boolean,
  servers: readonly DoctorConfineServer[],
  storeError: string | undefined,
): string {
  const out: string[] = ["mcpm guard doctor-confine", ""];
  out.push(`  platform        : ${process.platform}`);
  let backendLine = `  sandbox backend : ${backendAvailable ? "available" : "UNAVAILABLE"}`;
  if (process.platform === "darwin") backendLine += ` (${SANDBOX_EXEC_PATH})`;
  out.push(backendLine);
  if (!backendAvailable) {
    out.push(
      "  → optional profiles can run UNCONFINED here. Required profiles refuse to start.",
    );
  }
  out.push("");
  if (storeError !== undefined) {
    out.push(`  ⚠ could not read the confine store: ${sanitize(storeError)}`, "");
    return out.join("\n");
  }
  if (servers.length === 0) {
    out.push(
      "  No servers enrolled in confinement. Check per-client wrappers with `mcpm guard status`.",
      "  For an unwrapped stdio entry, use `mcpm guard enable --client <id> --server <name> --confine`.",
      "  Already-wrapped entries are skipped. To change a recognized wrapper, stop the server first.",
      "  Use `mcpm guard disable --client <id> --server <name>` and confirm the intended entry was unwrapped",
      "  before enabling with --confine and the same filters. Verify the profile and wrapper markers before restart.",
      "",
    );
    return out.join("\n");
  }
  out.push(`  Enrolled servers (${servers.length}):`);
  for (const s of servers) {
    out.push(`    ${sanitize(s.name)} — tier=${s.tier} net=${s.net} require_confine=${s.requireConfine}`);
  }
  out.push("", "  Run `mcpm guard status` for per-client wrap state.", "");
  return out.join("\n");
}

/**
 * H9 (A.4): "warn once unless the set changes". Emit the full multi-line
 * UNGUARDED warning only when this run ADDS a server to the consented-unguarded
 * set (additions = new risk). When the set is unchanged (or only shrank), emit
 * at most a single quiet line. Removals never re-warn.
 */
export function printUnguardedWarning(
  summary: EnableDisableSummary,
  previousConsented: readonly string[],
  opts: CommandIO,
): void {
  const current = [
    ...new Set(
      summary.clients.flatMap((c) =>
        c.servers.filter((s) => s.status === "unguarded").map((s) => s.name),
      ),
    ),
  ].sort();
  if (current.length === 0) return;

  if (isNewUnguarded(current, previousConsented)) {
    // List only the NEWLY-consented delta as the servers being rubber-stamped;
    // re-listing already-consented names dilutes the "this one is the new risk"
    // signal the warn-once design exists to sharpen.
    const prev = new Set(previousConsented);
    const newlyConsented = current.filter((n) => !prev.has(n));
    const alreadyCount = current.length - newlyConsented.length;
    opts.write(
      chalk.yellow(
        "\n⚠ UNGUARDED: these entries remain configured without relay inspection:",
      ) + "\n",
    );
    for (const name of newlyConsented) opts.write(`  ⚠ ${sanitize(name)}\n`);
    if (alreadyCount > 0) {
      opts.write(`  (+${alreadyCount} previously consented)\n`);
    }
    opts.write(
      "Consent does NOT add protection. Saving it by server name across clients is best-effort.\n",
    );
  } else {
    opts.write(
      `\n${current.length} server name(s) configured without relay inspection (previously consented): ` +
        `${current.map((n) => sanitize(n)).join(", ")}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// disable
// ---------------------------------------------------------------------------

export interface DisableOpts extends CommandIO {
  readonly client?: ClientId;
  readonly server?: string;
}

export async function runDisableCommand(opts: DisableOpts): Promise<void> {
  const deps = buildDeps();
  const summary = await disableGuardAcrossClients(deps, opts);
  printEnableDisable(summary, opts);
  if (summary.totalChanged > 0) printRestartReminder(opts);
  if (summary.clients.some(client => client.error?.startsWith("Claude Code file policy") || client.servers.some(server => server.reason?.startsWith("Claude Code file policy")))) throw new Error("Claude Code file policy refused one or more transformations");
  await warnUnresolvablePlaceholders(opts);
}

/**
 * After disabling guard, any server config that referenced a secret via a
 * `mcpm:keychain:…` placeholder is now launched directly by the IDE — which
 * cannot resolve the placeholder. Warn (read-only) so the user isn't surprised
 * by a server that receives the literal placeholder and fails to start. We
 * never silently rewrite plaintext into the config (security-first).
 *
 * Respects the disable command's `--client`/`--server` filters, so it only
 * checks the subset that was just disabled. Purely advisory: it never throws,
 * so it cannot turn an otherwise-successful disable into a failure.
 */
async function warnUnresolvablePlaceholders(opts: DisableOpts): Promise<void> {
  let clients: ClientId[];
  try {
    clients = await detectInstalledClients();
  } catch {
    return;
  }

  const affected: Array<{ client: ClientId; server: string; keys: string[] }> = [];

  for (const clientId of clients) {
    if (opts.client !== undefined && clientId !== opts.client) continue;
    let entries;
    try {
      // #59: a malformed entry is invisible to this advisory placeholder scan.
      // That is accepted — the residual loss is one second-order warning (an
      // unresolvable keychain placeholder) about a server whose first-order
      // problem `disable` already reports by name, via planForClient's
      // `skipped` list. A NO-OP rather than the default, because the default's
      // stderr line is what printed that name a second time in one command.
      entries = await getAdapter(clientId).read(getConfigPath(clientId), () => {});
    } catch (err) {
      // A missing config is expected; surface anything else (permissions,
      // malformed JSON) rather than silently skipping it.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        opts.write(
          `  (could not read ${CLIENT_LABELS[clientId]} config: ${sanitize((err as Error).message)})\n`,
        );
      }
      continue;
    }
    for (const [name, entry] of Object.entries(entries)) {
      if (opts.server !== undefined && name !== opts.server) continue;
      const keys = placeholderEnvKeys((isWrapped(entry) ? unwrapEntry(entry) : entry)?.env);
      if (keys.length > 0) affected.push({ client: clientId, server: name, keys });
    }
  }

  if (affected.length === 0) return;

  opts.write(
    "\n" +
      chalk.yellow(
        "warning: these servers reference encrypted secrets " +
          "(mcpm:keychain:…) that only resolve while mcpm guard is enabled. Without " +
          "guard they receive the literal placeholder and may fail to start:"
      ) +
      "\n",
  );
  for (const a of affected) {
    opts.write(
      `  - ${sanitize(a.server)} (${CLIENT_LABELS[a.client]}): ${formatAffectedKeys(a.keys)}\n`,
    );
  }
  opts.write(
    "Before restarting, verify the affected entries. To re-enable a previously wrapped server, " +
      "use mcpm guard enable --client <id> --server <name> and retain --confine if originally used. " +
      "Check the wrapper and expected markers before launch.\n",
  );
}

/**
 * Sanitize + join the affected env-key names for the disable warning.
 *
 * The explicit arrow is load-bearing: `keys.map(sanitize)` would pass the array
 * index as `sanitizeForTerminal`'s `maxLen`, truncating the first key to "…",
 * the second to one char, etc. Wrapping ensures each key is passed alone.
 */
export function formatAffectedKeys(keys: readonly string[]): string {
  return keys.map((k) => sanitize(k)).join(", ");
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export interface StatusOpts extends CommandIO {
  /** When provided, called instead of writing "no clients detected". */
  readonly helpFallback?: () => void;
}

export async function runStatusCommand(opts: StatusOpts): Promise<void> {
  const deps = buildDeps();
  const status = await statusAcrossClients(deps);
  if (status.clients.length === 0) {
    if (opts.helpFallback) {
      opts.helpFallback();
      return;
    }
    opts.write("No supported client configs detected.\n");
    return;
  }
  if (status.totalWrapped === 0 && opts.helpFallback) {
    opts.helpFallback();
    return;
  }
  printStatus(status, opts);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function printEnableDisable(summary: EnableDisableSummary, opts: CommandIO): void {
  const verb = summary.action === "enable" ? "wrapped" : "unwrapped";
  opts.write(`mcpm guard ${summary.action}: ${summary.totalChanged} ${verb}, `);
  opts.write(`${summary.totalSkipped} skipped`);
  if (summary.totalUnguarded > 0) {
    opts.write(`, ${summary.totalUnguarded} unguarded`);
  }
  opts.write(`, ${summary.errors} error(s)\n\n`);
  for (const client of summary.clients) {
    printClientReport(client, opts);
  }
}

function printClientReport(report: ClientReport, opts: CommandIO): void {
  opts.write(`  ${CLIENT_LABELS[report.clientId]}:\n`);
  if (report.error !== undefined) {
    opts.write(`    error: ${sanitize(report.error)}\n`);
    return;
  }
  if (report.servers.length === 0) {
    opts.write(`    (no servers)\n`);
    return;
  }
  for (const s of report.servers) {
    const symbol =
      s.status === "wrapped"
        ? "+"
        : s.status === "unwrapped"
          ? "-"
          : s.status === "unguarded"
            ? "⚠"
            : "·";
    const reason = s.reason !== undefined ? ` (${sanitize(s.reason)})` : "";
    opts.write(`    ${symbol} ${sanitize(s.name)}${reason}\n`);
  }
}

function printStatus(status: StatusReport, opts: CommandIO): void {
  opts.write(`mcpm guard status: ${status.totalWrapped} wrapped, ${status.totalUnwrapped} unwrapped\n\n`);
  for (const c of status.clients) {
    opts.write(`  ${CLIENT_LABELS[c.clientId]}: ${c.wrapped} wrapped / ${c.unwrapped} unwrapped\n`);
    if (c.error !== undefined) {
      opts.write(`    error: ${sanitize(c.error)}\n`);
      continue;
    }
    for (const s of c.servers) {
      // UNGUARDED marks entries without a stdio command, including URL entries.
      // #23 follow-up: a config entry that failed shape validation gets its
      // own marker too, rather than silently missing from this list.
      const marker = s.malformed
        ? "⚠ MALFORMED"
        : s.wrapped
          ? "+"
          : s.unguarded
            ? "⚠ UNGUARDED"
            : "·";
      opts.write(`    ${marker} ${sanitize(s.name)}${s.wrapError ? `: ${s.wrapError}` : ""}\n`);
    }
  }
}

function printRestartReminder(opts: CommandIO): void {
  opts.write("\n→ Restart the affected MCP servers in your client for changes to take effect.\n");
}

// ---------------------------------------------------------------------------
// cleanup
// ---------------------------------------------------------------------------

export interface CleanupOpts extends CommandIO {
  readonly apply: boolean;
}

/**
 * #118: detectInstalledClients treats ANY access() failure as "not installed",
 * but only a missing path means a client holds no servers. A config under a
 * directory this user cannot search (EACCES — e.g. a root-owned, mode-700
 * ~/.gemini) would otherwise drop out of detection and every pin for a
 * server it holds would read as an orphan. Here such a client stays detected,
 * so its read fails below and it is reported as unreadable. Cleanup-local on
 * purpose: other commands rely on the shared detector's EACCES-as-absent rule.
 */
async function detectClientsForCleanup(): Promise<ClientId[]> {
  const present = await Promise.all(
    CLIENT_IDS.map(async (clientId) => {
      try {
        await access(getConfigPath(clientId));
        return clientId;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? null : clientId;
      }
    }),
  );
  return present.filter((id): id is ClientId => id !== null);
}

/**
 * Exit status: 0 when cleanup ran (including "nothing to prune"), 1 when it
 * REFUSED — pins it could not prove orphaned because a client config could not
 * be read, or a pins.json it could not trust. A refusal is a failure to do what
 * was asked, so `mcpm guard cleanup --yes && …` must not read it as success (#118).
 */
export async function runCleanupCommand(opts: CleanupOpts): Promise<number> {
  const deps = buildDeps({ detectClients: detectClientsForCleanup });
  const status = await statusAcrossClients(deps);

  // Collect the union of server names seen across detected client configs.
  // Only the tool pins for names missing here are cleanup candidates.
  // #28: compare RAW names — pins.json is keyed by the raw server name, so
  // sanitizing here would mismatch every pin key and wrongly flag live pins as
  // orphans (or miss real orphans). sanitize() is for terminal display only.
  // #118: a malformed entry is still an installed server — statusAcrossClients
  // lists it in `servers` with `malformed: true`, so DO NOT filter on that flag
  // here (printEnableDryRun does, because it asks a different question).
  const installedServerNames = new Set<string>();
  const unreadable: { clientId: ClientId | "codex"; error: string }[] = [];
  for (const c of status.clients) {
    for (const s of c.servers) installedServerNames.add(s.name);
    if (c.error !== undefined) unreadable.push({ clientId: c.clientId, error: c.error });
  }

  const { readPins, updatePins, clearServerPins, PinsIntegrityError } = await import("./pins.js");
  // readPins returns an empty pins file (not a throw) when pins.json is absent,
  // so a thrown error here is never "no pins yet" — it is a PinsIntegrityError
  // (tampered/corrupted sidecar) or an I/O error. Swallowing it to `null` would
  // make `cleanup` print "nothing to prune" on a TAMPERED pins file, hiding the
  // exact tamper signal the user needs. Surface it loudly and abort instead.
  //
  // This read is UNLOCKED and only feeds the report below (dry-run preview or
  // the pre-prune listing) — it never feeds a write. #232: the actual prune
  // re-derives the orphan set fresh under updatePins's lock, so a pin added or
  // removed by a concurrent guard session between this report and the prune
  // below can't be clobbered by a decision made from this stale snapshot.
  let pins: Awaited<ReturnType<typeof readPins>>;
  try {
    pins = await readPins();
  } catch (err) {
    if (err instanceof PinsIntegrityError) {
      opts.write(
        `mcpm guard cleanup: cannot read ~/.mcpm/pins.json — integrity check failed.\n` +
          `${err.message}\n` +
          `Refusing to prune until this is resolved.\n`,
      );
    } else {
      opts.write(
        `mcpm guard cleanup: cannot read ~/.mcpm/pins.json — ${(err as Error).message}\n` +
          `Refusing to prune until this is resolved.\n`,
      );
    }
    return 1;
  }
  const { codexCleanupNames } = await import("./codex.js");
  const retainCodex = async () => {
    const names = await codexCleanupNames();
    if (names === null) return false;
    for (const name of names) installedServerNames.add(name);
    return true;
  };
  if (Object.keys(pins.servers).length && !await retainCodex()) {
    unreadable.push({ clientId: "codex", error: "user TOML unreadable or malformed" });
  }
  const orphanPinned: string[] = [];
  for (const serverName of Object.keys(pins.servers)) {
    if (!installedServerNames.has(serverName)) orphanPinned.push(serverName);
  }

  // Cleanup preserves handshake pins and does not test wrapper reachability.

  // #118: a client whose config exists but could not be read contributes no
  // names. Its servers can only REMOVE candidates, never add one, so "nothing
  // to prune" stays certain — but any candidate might be one of its servers,
  // and pruning it would erase that server's rug-pull baseline (its next
  // launch trusted afresh as a first session). So refuse only then, dry run
  // and --yes alike. This precedes the locked prune below, which is therefore
  // only reached when every detected client was read.
  const one = unreadable.length === 1;
  // Inline, not a pointer to `guard status`: status uses the shared detector,
  // which does not list an EACCES-hidden client at all.
  const writeUnreadable = (): void => {
    for (const u of unreadable) {
      if (u.clientId === "codex") {
        opts.write(`  - Codex (codex): ${u.error}\n`);
        continue;
      }
      opts.write(
        `  - ${CLIENT_LABELS[u.clientId]} (${u.clientId}), ${sanitize(getConfigPath(u.clientId))}: ` +
          `${sanitize(u.error)}\n`,
      );
    }
  };

  if (orphanPinned.length === 0) {
    opts.write("mcpm guard cleanup: nothing to prune (0 orphaned tool pins). Handshake pins are preserved.\n");
    if (unreadable.length > 0) {
      opts.write(
        `Note: ${one ? "this config" : "these configs"} could not be read, ` +
          `but ${one ? "it cannot" : "they cannot"} change this result:\n`,
      );
      writeUnreadable();
    }
    return 0;
  }

  if (unreadable.length > 0) {
    const n = orphanPinned.length;
    opts.write(
      `mcpm guard cleanup: tool pins for ${n} server${n === 1 ? "" : "s"} have no matching name in any readable client config, ` +
        `but ${one ? "this config" : "these configs"} could not be read:\n`,
    );
    writeUnreadable();
    if (unreadable.some((u) => /\bJSON\b/.test(u.error))) {
      opts.write("VS Code accepts JSONC comments and trailing commas. Other JSON clients require strict JSON for mcpm cleanup.\n");
    }
    opts.write(
      `A server configured there cannot be told apart from an orphan.\n` +
        `Refusing to prune until ${one ? "it can" : "they can"} be read; fix ${one ? "it" : "them"} and re-run.\n`,
    );
    return 1;
  }

  opts.write(`mcpm guard cleanup: Handshake pins are preserved. Found orphaned tool pins for ${orphanPinned.length} server${orphanPinned.length === 1 ? "" : "s"}:\n`);
  for (const s of orphanPinned) opts.write(`  - ${sanitize(s)}\n`);

  if (!opts.apply) {
    opts.write("\nDry run. Re-run with --yes to prune.\n");
    return 0;
  }

  const unreadableCodex = new Error("Codex user TOML unreadable or malformed");
  let prunedCount = 0;
  try {
    await updatePins(async (fresh) => {
      // A client may have been restored while we waited for the pins lock.
      if (!await retainCodex()) throw unreadableCodex;
      let next = fresh;
      for (const serverName of orphanPinned) {
        if (Object.hasOwn(fresh.servers, serverName) && !installedServerNames.has(serverName)) {
          next = clearServerPins(next, serverName);
          prunedCount++;
        }
      }
      return next;
    });
  } catch (err) {
    if (err === unreadableCodex) {
      opts.write("mcpm guard cleanup: Codex user TOML unreadable or malformed. Refusing to prune.\n");
      return 1;
    }
    if (err instanceof PinsIntegrityError) {
      opts.write(
        `mcpm guard cleanup: cannot prune — ~/.mcpm/pins.json integrity check failed.\n` +
          `${err.message}\n`,
      );
      return 1;
    }
    throw err;
  }
  opts.write(`\nPruned tool pins for ${prunedCount} server${prunedCount === 1 ? "" : "s"} from ~/.mcpm/pins.json.\n`);
  return 0;
}
