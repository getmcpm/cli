/**
 * MCP tool handlers for mcpm serve.
 *
 * Each handler wraps existing mcpm logic and returns structured JSON.
 * All dependencies are injectable for testability.
 */

import path from "node:path";
import { buildAuditReport, type AuditReportDeps, type AuditReportModel } from "../commands/audit-report.js";
import { checkScannerAvailable, scanTier2 } from "../scanner/tier2.js";
import { InstalledServerNotFoundError } from "../store/servers.js";
import type { ClientId } from "../config/paths.js";
import { CLIENT_IDS } from "../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type { ServerEntry } from "../registry/types.js";
import type { Finding } from "../scanner/tier1.js";
import type { TrustScore, TrustScoreInput } from "../scanner/trust-score.js";
import { maxAchievableBeforeHealthCheck, nativeTrustScore } from "../scanner/trust-score.js";
import { extractRegistryMeta } from "../utils/format-trust.js";
import { formatMcpEntryCommand } from "../utils/format-entry.js";
import { resolveInstallEntry } from "../commands/install.js";
import { assertPublication } from "../registry/package-coordinate.js";
import { buildDoctorModel, makeCheckConfigExists, execCheckDefault, type DoctorModel } from "../commands/doctor.js";
import { fetchNpmIntegrity as _fetchNpmIntegrity } from "../registry/npm-integrity.js";
import { fetchNpmProvenance as _fetchNpmProvenance } from "../registry/npm-provenance.js";
import { readPins as _readPins } from "../guard/pins.js";
import { describeRegistryError } from "../registry/errors.js";
import { assessServerStatus } from "../scanner/registry-status.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";

// ---------------------------------------------------------------------------
// Input validation for MCP server tool arguments
// ---------------------------------------------------------------------------

/**
 * Server name pattern for MCP registry names.
 * Format: "namespace/server-name" — alphanumeric with dots, hyphens, underscores.
 * Max length 256 to prevent abuse. Must not contain shell metacharacters,
 * path traversal sequences, or control characters.
 */
const SERVER_NAME_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/;

/**
 * Validate a server name received from an MCP tool call.
 * This is the trust boundary — AI agents provide these strings, and they
 * could be influenced by prompt injection or adversarial inputs.
 */
function validateMcpServerName(name: string): void {
  if (typeof name !== "string" || name.length === 0 || name.length > 256) {
    throw new Error(`Invalid server name: must be a non-empty string under 256 characters.`);
  }
  if (!SERVER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid server name format: "${name}". Expected format: "namespace/server-name" ` +
      `(alphanumeric, dots, hyphens, underscores only).`
    );
  }
}

// ---------------------------------------------------------------------------
// Dependency injection types
// ---------------------------------------------------------------------------

export interface ServerDeps {
  getAuditInventory?: AuditReportDeps["getAuditInventory"];
  scannerConfigured?: AuditReportDeps["scannerConfigured"];
  checkScannerAvailable?: AuditReportDeps["checkScannerAvailable"];
  scanTier2?: AuditReportDeps["scanTier2"];
  registrySearch: (query: string, limit: number) => Promise<ServerEntry[]>;
  registryGetServer: (name: string) => Promise<ServerEntry>;
  detectClients: () => Promise<ClientId[]>;
  getAdapter: (clientId: ClientId) => ConfigAdapter;
  getConfigPath: (clientId: ClientId) => string;
  scanTier1: (server: ServerEntry) => Finding[];
  computeTrustScore: (input: TrustScoreInput) => TrustScore;
  addToStore: (server: { name: string; version: string; clients: ClientId[]; installedAt: string }) => Promise<void>;
  removeFromStore: (name: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * F4 scope note: this helper deliberately does NOT include the
 * release-cooldown finding (ServerDeps has no injectable clock; the F4 spec
 * file list excludes server/). Consequence: mcpm_install / mcpm_search score
 * a fresh (<24h) package up to 5 points higher than CLI install/why AND than
 * the sibling mcpm_up tool (which inherits the finding via up.ts
 * processServer), and HARD_TRUST_FLOOR evaluates that inflated score — do NOT
 * compensate by raising the floor. Fast-follow is mechanical:
 * ServerDeps += now?: () => number, then append
 * assessReleaseAge({...}).finding here; no schema changes.
 */
function computeTrust(entry: ServerEntry, deps: ServerDeps): { trust: TrustScore; findings: Finding[] } {
  const findings = deps.scanTier1(entry);
  const trust = deps.computeTrustScore({
    findings,
    healthCheckPassed: null,
    hasExternalScanner: false,
    registryMeta: extractRegistryMeta(entry),
  });
  return { trust, findings };
}

function describeAssessment(entry: ServerEntry, findings: Finding[]) {
  const status = assessServerStatus(entry);
  return {
    registryStatus: {
      status: status.status || null,
      statusMessage: status.statusMessage ? sanitizeForTerminal(status.statusMessage).slice(0, 256) : null,
      blocksInstall: status.blocks,
    },
    assessment: {
      maxAchievableScore: maxAchievableBeforeHealthCheck(false).score,
      checks: {
        staticScan: "completed" as const,
        healthCheck: "not_run" as const,
        externalScan: "not_run" as const,
        releaseCooldown: "not_run" as const,
        packageIntegrity: "not_run" as const,
        provenance: "not_run" as const,
      },
      findings,
    },
  };
}

async function resolveClients(
  requestedClient: string | undefined,
  deps: ServerDeps
): Promise<ClientId[]> {
  const detected = await deps.detectClients();
  if (detected.length === 0) {
    throw new Error("No supported AI clients found.");
  }
  if (requestedClient !== undefined) {
    if (!CLIENT_IDS.includes(requestedClient as ClientId)) {
      throw new Error(
        `Unknown client "${requestedClient}". Valid values: ${CLIENT_IDS.join(", ")}.`
      );
    }
    const id = requestedClient as ClientId;
    if (!detected.includes(id)) {
      throw new Error(`Client "${requestedClient}" is not installed.`);
    }
    return [id];
  }
  return detected;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export async function handleSearch(
  args: { query: string; limit: number },
  deps: ServerDeps
) {
  const entries = await deps.registrySearch(args.query, args.limit);
  const servers = entries.map((entry) => {
    const { trust, findings } = computeTrust(entry, deps);
    return {
      name: entry.server.name,
      description: entry.server.description ?? "",
      version: entry.server.version,
      trustScore: trust.score,
      maxPossible: trust.maxPossible,
      level: trust.level,
      ...describeAssessment(entry, findings),
    };
  });
  return { schemaVersion: 1 as const, servers };
}

/** Default minimum trust score for MCP server tool installs (no human in the loop). */
const DEFAULT_MIN_TRUST_SCORE = 50;

/**
 * Hard, non-overridable trust floor for the MCP server surface (issue #24).
 *
 * The MCP `minTrustScore` input accepts `0`, which a prompt-injected agent could
 * pass to disable the install gate entirely. We clamp the effective threshold to
 * `Math.max(userValue, HARD_TRUST_FLOOR)` so no caller-supplied value can lower
 * the gate below this floor. This protects the no-human-in-loop path; the CLI
 * (with a human confirmation prompt) is the only place to install below it.
 *
 * Lowering the gate is only half of it. A score can also be pushed UP to meet
 * the gate, and `MCPM_EXTERNAL_SCANNER` is caller-supplied too — so the floor is
 * evaluated against `nativeTrustScore`, which excludes the external bucket's
 * unverifiable credit (TODOS #33).
 */
const HARD_TRUST_FLOOR = 25;

/** Clamp a requested minimum trust score so it can never sink below the floor. */
function effectiveMinTrustScore(requested: number | undefined): number {
  return Math.max(requested ?? DEFAULT_MIN_TRUST_SCORE, HARD_TRUST_FLOOR);
}

/**
 * The refusal for a server the registry marks "deleted", or null (E9a, backlog #116). ONLY
 * an explicit "deleted" blocks; deprecated / absent / unknown stay advisory, as in the CLI.
 * One copy, so handleInstall and handleSetup's pre-filter report the same reason.
 * statusMessage is registry free text read by an agent.
 */
function delistedRefusal(name: string, entry: ServerEntry): string | null {
  const gate = assessServerStatus(entry);
  if (!gate.blocks) return null;
  return (
    `Server "${name}" is marked "${gate.status}" (removed) in the MCP registry` +
    (gate.statusMessage ? ` (${sanitizeForTerminal(gate.statusMessage)})` : "") +
    `. Install refused.`
  );
}

export async function handleInstall(
  args: { name: string; client?: string; minTrustScore?: number },
  deps: ServerDeps,
  preResolved?: { entry: ServerEntry; trust: TrustScore }
): Promise<object> {
  validateMcpServerName(args.name);
  const entry = preResolved?.entry ?? await deps.registryGetServer(args.name);
  assertPublication(entry, args.name);

  // Registry-delisting gate (E9a, backlog #116): the CLI's `install` and `up` refuse a server
  // the registry itself marks "deleted" (e.g. "malware reported"); this path did not, and a
  // delisted listing still scores ~51/80 -- over the default gate of 50 -- so an agent with
  // no human in the loop could install it. Placed before scoring, client resolution and every
  // write. handleSetup filters delisted matches out before ranking, so on its `preResolved`
  // path this check does not fire today; it stays as the enforcing gate for every caller.
  const delisted = delistedRefusal(args.name, entry);
  if (delisted !== null) throw new Error(delisted);

  const trust = preResolved?.trust ?? computeTrust(entry, deps).trust;

  // Security gate: reject servers below the minimum trust score.
  // Unlike the CLI path which has a human confirmation prompt, the MCP server
  // path is driven by AI agents with no human in the loop. A malicious prompt
  // could trick an agent into installing a dangerous server, so we enforce a
  // hard trust floor here. Issue #24: minTrustScore:0 must NOT disable the gate —
  // the effective threshold is clamped to HARD_TRUST_FLOOR.
  //
  // TODOS #33: compared against mcpm's OWN evidence. `computeTrust` above already
  // passes `hasExternalScanner: false`, so today this subtracts nothing — it is
  // here so that wiring a scanner into this path later cannot silently reopen the
  // floor, which is the failure mode #33 found on the sibling `mcpm_up` path.
  const minScore = effectiveMinTrustScore(args.minTrustScore);
  //
  // TODOS #45: an agent asking for a natural-sounding `minTrustScore: 70` gets EVERY
  // server rejected, because `computeTrust` above scores with `healthCheckPassed: null`
  // and `hasExternalScanner: false` — a ceiling of 62. With no human in the loop the
  // agent has no way to tell "this server is untrustworthy" from "no server can ever
  // pass", and the honest reading of a blanket rejection is that the ecosystem is
  // unsafe. Say which one it is. `false` is not a guess: `computeTrust` hardcodes it,
  // so this path's ceiling is the native one unconditionally.
  const nativeTrust = nativeTrustScore(trust);
  const gateCeiling = maxAchievableBeforeHealthCheck(false);
  if (minScore > gateCeiling.score) {
    // Recommend the OBSERVED score, not the ceiling — `audit`'s sibling guard does the
    // same, and recommending 62 would itself be unsatisfiable for any npm server (they
    // cap at 60 on the `npx -y` launcher class), producing a second rejection.
    throw new Error(
      `minTrustScore ${minScore} is above ${gateCeiling.score}, the highest score this gate can ` +
      `award. Trust is scored before the health check runs and without a download count, so ` +
      `${gateCeiling.maxPossible - gateCeiling.score} of ${gateCeiling.maxPossible} points are unreachable here — ` +
      `this is a property of the gate, not of "${args.name}", which scored ` +
      `${nativeTrust.score}/${nativeTrust.maxPossible}. Use ${nativeTrust.score} or lower.`
    );
  }
  if (nativeTrust.score < minScore) {
    throw new Error(
      `Server "${args.name}" has trust score ${nativeTrust.score}/${nativeTrust.maxPossible} ` +
      `(level: ${trust.level}), which is below the minimum threshold of ${minScore}. ` +
      (nativeTrust.excludedExternalCredit > 0
        ? `An external scanner's ${nativeTrust.excludedExternalCredit} points are excluded from this floor because mcpm cannot verify them. `
        : "") +
      `Install rejected for safety. Use mcpm CLI with --yes to override after manual review.`
    );
  }

  const clients = await resolveClients(args.client, deps);

  // PRE-FLIGHT: resolve and validate EVERY client's entry before touching a single
  // config. resolveInstallEntry's URL rule is cursor-ONLY, so a server carrying both
  // an npm package and an http remote used to install cleanly on claude-desktop and
  // only THEN hit the H9 deny on cursor — the agent was told the install failed while
  // a live execution surface sat in Claude Desktop, with no store record of it.
  const planned = clients.map((clientId) => {
    const mcpEntry = resolveInstallEntry(entry, clientId);
    // H9 (fail-closed): a URL/HTTP-transport entry (url, no command) runs
    // UNGUARDED — the guard relay only wraps a stdio process. The MCP surface is
    // driven by an untrusted agent with no human in the loop and no
    // `--allow-unguarded` opt-in, so url-transport installs are HARD-DENIED here
    // (mirrors the batch `up` MCP wiring's allowUrlServers:false kill-switch).
    if (mcpEntry.url !== undefined && mcpEntry.command === undefined) {
      throw new Error(
        `Server "${args.name}" uses a URL/HTTP transport and runs UNGUARDED ` +
        `(the guard relay only wraps stdio servers). Installing it is not permitted ` +
        `via the MCP surface. Use the mcpm CLI with --allow-unguarded after manual review.`
      );
    }
    return {
      clientId,
      adapter: deps.getAdapter(clientId),
      configPath: deps.getConfigPath(clientId),
      mcpEntry,
    };
  });

  // APPLY as a unit. Any failure — a client write or the store write — unwinds every
  // write already made, so this tool never reports failure over a live install.
  // The store write is inside the transaction on purpose: configs written without a
  // store record are invisible to `mcpm list` / `audit` and survive `mcpm remove`.
  const done: PlannedInstall[] = [];
  try {
    for (const p of planned) {
      await p.adapter.addServer(p.configPath, args.name, p.mcpEntry);
      done.push(p);
    }
    await deps.addToStore({
      name: args.name,
      version: entry.server.version,
      clients: done.map((p) => p.clientId),
      installedAt: new Date().toISOString(),
    });
  } catch (err) {
    const stranded = await rollbackInstall(done, args.name);
    if (stranded.length > 0) {
      // Rollback is best-effort and can fail too. Swallowing that would report a
      // clean failure over a server that is still installed — name it instead.
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\n\n` +
        `Rollback incomplete: "${args.name}" is STILL INSTALLED in ${stranded.join(", ")}. ` +
        `Remove it with \`mcpm remove ${args.name}\` before retrying.`
      );
    }
    throw err;
  }

  return {
    installed: true,
    name: args.name,
    version: entry.server.version,
    clients: done.map((p) => p.clientId),
    trustScore: trust,
  };
}

/** One client's fully-resolved install, validated and ready to write. */
type PlannedInstall = {
  clientId: ClientId;
  adapter: ConfigAdapter;
  configPath: string;
  mcpEntry: McpServerEntry;
};

/**
 * Undo the client-config writes already made by a failed install.
 * @returns the clients that could NOT be rolled back (still installed).
 */
async function rollbackInstall(done: PlannedInstall[], name: string): Promise<ClientId[]> {
  const stranded: ClientId[] = [];
  for (const p of done) {
    try {
      await p.adapter.removeServer(p.configPath, name);
    } catch {
      stranded.push(p.clientId);
    }
  }
  return stranded;
}

export async function handleInfo(
  args: { name: string },
  deps: ServerDeps
) {
  validateMcpServerName(args.name);
  const entry = await deps.registryGetServer(args.name);
  const { trust, findings } = computeTrust(entry, deps);
  return {
    schemaVersion: 1 as const,
    name: entry.server.name,
    description: entry.server.description ?? "",
    version: entry.server.version,
    packages: entry.server.packages.map((p) => ({
      registryType: p.registryType,
      identifier: p.identifier,
    })),
    trustScore: trust,
    ...describeAssessment(entry, findings),
  };
}

export async function handleList(
  args: { client?: string },
  deps: ServerDeps
): Promise<object> {
  const clients = await resolveClients(args.client, deps);
  const servers: Array<{ name: string; client: string; command: string }> = [];
  // #23 follow-up (adversarial review): the default onSkip writes to stderr,
  // which is invisible to the calling agent on this stdio MCP surface — there
  // is no other channel. Surface it in the result instead.
  const skipped: Array<{ name: string; client: string }> = [];

  for (const clientId of clients) {
    const adapter = deps.getAdapter(clientId);
    const configPath = deps.getConfigPath(clientId);
    const installed = await adapter.read(configPath, (name) => {
      skipped.push({ name, client: clientId });
    });

    for (const [name, entry] of Object.entries(installed)) {
      const command = formatMcpEntryCommand(entry, "unknown");
      servers.push({ name, client: clientId, command });
    }
  }

  return skipped.length > 0 ? { servers, skipped } : { servers };
}

export async function handleRemove(
  args: { name: string; client?: string },
  deps: ServerDeps
): Promise<object> {
  validateMcpServerName(args.name);
  const clients = await resolveClients(args.client, deps);
  const removedClients: ClientId[] = [];
  const planned: Array<{ clientId: ClientId; adapter: ConfigAdapter; configPath: string }> = [];

  // Read every config before removing anything; unreadable is not absent.
  for (const clientId of clients) {
    const adapter = deps.getAdapter(clientId);
    const configPath = deps.getConfigPath(clientId);
    let sawTarget = false;
    const servers = await adapter.read(configPath, name => {
      if (name === args.name) sawTarget = true;
    });
    if (Object.hasOwn(servers, args.name) || sawTarget) planned.push({ clientId, adapter, configPath });
  }

  if (planned.length === 0) {
    throw new Error(`Server "${args.name}" not found in any client config.`);
  }
  for (const { clientId, adapter, configPath } of planned) {
    await adapter.removeServer(configPath, args.name);
    removedClients.push(clientId);
  }

  try {
    await deps.removeFromStore(args.name);
  } catch (error) {
    if (!(error instanceof InstalledServerNotFoundError)) throw error;
  }

  return { removed: true, name: args.name, clients: removedClients };
}

export async function handleAudit(deps: ServerDeps): Promise<object> {
  const clients = await deps.detectClients();
  // #92: `error` is stated on EVERY row (null on success) rather than only on the
  // failing ones, so an agent reading a `risky` placeholder score can tell a
  // genuinely risky server from one whose metadata mcpm could not fetch. The
  // placeholder score is unchanged — existing consumers keep working.
  const results: Array<{
    name: string;
    client: string;
    trustScore: TrustScore;
    error: string | null;
  }> = [];
  // #23 follow-up (adversarial review): surfaced in the result for the same
  // reason as handleList — stderr is invisible to the calling agent, and a
  // server invalid to mcpm but valid to the client would otherwise be silently
  // excluded from the audit.
  const skipped: Array<{ name: string; client: string }> = [];

  for (const clientId of clients) {
    const adapter = deps.getAdapter(clientId);
    const configPath = deps.getConfigPath(clientId);
    const installed = await adapter.read(configPath, (name) => {
      skipped.push({ name, client: clientId });
    });

    for (const name of Object.keys(installed)) {
      try {
        const entry = await deps.registryGetServer(name);
        const { trust } = computeTrust(entry, deps);
        results.push({ name, client: clientId, trustScore: trust, error: null });
      } catch (err) {
        results.push({
          name,
          client: clientId,
          trustScore: { score: 0, maxPossible: 80, level: "risky", breakdown: { healthCheck: 0, staticScan: 0, externalScan: 0, registryMeta: 0 } },
          error: describeRegistryError(err).message,
        });
      }
    }
  }

  return skipped.length > 0 ? { results, skipped } : { results };
}

export async function handleDoctor(deps: ServerDeps): Promise<DoctorModel> {
  // Reuse the CLI's structured model so this tool reports real issues instead of
  // the formerly-hardcoded `issues: []` (D7). Honors the injected getConfigPath.
  return buildDoctorModel({
    getAdapter: deps.getAdapter,
    getConfigPath: deps.getConfigPath,
    checkConfigExists: makeCheckConfigExists(deps.getConfigPath),
    execCheck: execCheckDefault,
  });
}

export async function handleSetup(
  args: { description: string; client?: string; minTrustScore: number },
  deps: ServerDeps
): Promise<object> {
  if (!args.description.trim()) {
    throw new Error("Could not extract any keywords from empty description.");
  }
  const keywords = extractKeywords(args.description);

  // Issue #24: clamp to the hard floor so minTrustScore:0 can't disable the gate
  // on the no-human-in-loop setup path either.
  //
  // Also clamp UP to handleInstall's own default. This pre-filter delegates to
  // handleInstall without forwarding minTrustScore, so the enforcing gate always
  // applies DEFAULT_MIN_TRUST_SCORE. With a requested 25-49 the two disagreed:
  // the pre-filter waved the server through and handleInstall then refused it,
  // reporting a trust rejection as "Install failed" and quoting a threshold the
  // caller never asked for. Taking the stricter of the two makes the pre-filter
  // report exactly what the enforcing gate will do. Deliberately NOT fixed by
  // forwarding minTrustScore instead -- that would let a caller-supplied 30
  // LOWER the gate this path enforces today.
  const minScore = Math.max(
    effectiveMinTrustScore(args.minTrustScore),
    DEFAULT_MIN_TRUST_SCORE,
  );

  // TODOS #45, fifth gate. This pre-filter deliberately does NOT forward minTrustScore to
  // handleInstall (forwarding would let a caller-supplied 30 LOWER the enforcing gate), so
  // handleInstall's ceiling guard can never fire from here — this path needs its own. It
  // is the worst place to omit it: every keyword reports its best match as "below
  // minimum", and an agent reading a blanket rejection concludes the ecosystem is unsafe.
  //
  // Placed AFTER the Math.max clamp, or a requested 0 would be compared against the
  // ceiling before the clamp raised it. `false` is exact: `computeTrust` hardcodes
  // `hasExternalScanner: false`. Throws rather than pushing a `skipped` row — it is a
  // caller error about the threshold, and a `skipped` row would reintroduce the
  // blame-the-server framing this removes.
  const setupCeiling = maxAchievableBeforeHealthCheck(false);
  if (minScore > setupCeiling.score) {
    throw new Error(
      `minTrustScore ${minScore} is above ${setupCeiling.score}, the highest score this gate can ` +
      `award. Trust is scored before the health check runs and without a download count, so ` +
      `${setupCeiling.maxPossible - setupCeiling.score} of ${setupCeiling.maxPossible} points are unreachable ` +
      `here — no server can satisfy it, so every match would be reported as untrusted ` +
      `regardless of its evidence. Use ${setupCeiling.score} or lower.`
    );
  }

  const installed: Array<{ name: string; trustScore: TrustScore }> = [];
  const skipped: Array<{ name: string; reason: string }> = [];

  // Parallel search pass — all keywords searched concurrently. Capture the
  // thrown error per keyword so a registry outage is distinguishable from a
  // genuine empty result (both otherwise look like "no servers").
  type SearchOutcome =
    | { ok: true; entries: ServerEntry[] }
    | { ok: false; error: string };
  const searchResults: SearchOutcome[] = await Promise.all(
    keywords.map((kw) =>
      deps
        .registrySearch(kw, 5)
        .then((entries): SearchOutcome => ({ ok: true, entries }))
        .catch((err): SearchOutcome => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
    )
  );

  const seenNames = new Set<string>();

  // Sequential evaluate/install pass (installs depend on previous state)
  for (let i = 0; i < keywords.length; i++) {
    const keyword = keywords[i];
    const outcome = searchResults[i];

    if (!outcome.ok) {
      skipped.push({ name: keyword, reason: `Registry search failed: ${outcome.error}` });
      continue;
    }

    const entries = outcome.entries;

    if (entries.length === 0) {
      skipped.push({ name: keyword, reason: `No servers found for "${keyword}"` });
      continue;
    }

    let bestEntry: ServerEntry | null = null;
    let bestTrust: TrustScore | null = null;
    let sawDelisted = false;

    for (const entry of entries) {
      if (seenNames.has(entry.server.name)) continue;
      // Backlog #116: a delisted listing is ineligible, not merely low-ranked. Ranked, it
      // took the keyword's slot from a healthy sibling that clears every gate (an old deleted
      // pypi listing scores 53; an active npm one under 30 days old with one medium finding,
      // 52), and when it was the only match below the floor it was reported as a trust
      // rejection -- disagreeing with handleInstall, which refuses the delisting first.
      const delisted = delistedRefusal(entry.server.name, entry);
      if (delisted !== null) {
        skipped.push({ name: entry.server.name, reason: delisted });
        seenNames.add(entry.server.name); // report it once, not once per keyword that matches it
        sawDelisted = true;
        continue;
      }
      const { trust } = computeTrust(entry, deps);
      if (bestTrust === null || trust.score > bestTrust.score) {
        bestEntry = entry;
        bestTrust = trust;
      }
    }

    if (bestEntry === null || bestTrust === null) {
      if (!sawDelisted) {
        skipped.push({ name: keyword, reason: "All results already installed or duplicated" });
      }
      continue;
    }

    // TODOS #33: the same native-evidence rule as the sibling gates. handleInstall
    // below re-checks and is the enforcing gate, so this pre-filter exists to
    // produce an accurate "skipped" reason rather than an "Install failed" one —
    // but it must agree with it, or a server rejected downstream gets reported
    // under the wrong heading with a score that was never compared.
    const bestNative = nativeTrustScore(bestTrust);
    if (bestNative.score < minScore) {
      skipped.push({
        name: bestEntry.server.name,
        reason:
          `Trust score ${bestNative.score}/${bestNative.maxPossible} is below minimum ${minScore}` +
          (bestNative.excludedExternalCredit > 0
            ? ` (an external scanner's ${bestNative.excludedExternalCredit} points are excluded — mcpm cannot verify them)`
            : ""),
      });
      continue;
    }

    try {
      await handleInstall(
        { name: bestEntry.server.name, client: args.client },
        deps,
        { entry: bestEntry, trust: bestTrust }
      );
      seenNames.add(bestEntry.server.name);
      installed.push({ name: bestEntry.server.name, trustScore: bestTrust });
    } catch (err) {
      skipped.push({
        name: bestEntry.server.name,
        reason: `Install failed: ${(err as Error).message}`,
      });
    }
  }

  const note = installed.length > 0
    ? "Restart your AI client to use the newly installed servers."
    : undefined;

  return { installed, skipped, ...(note ? { note } : {}) };
}

// ---------------------------------------------------------------------------
// mcpm_up — batch install from stack file
// ---------------------------------------------------------------------------

export async function handleMcpUp(
  args: { stackFile?: string; profile?: string; dryRun?: boolean },
  deps: ServerDeps
): Promise<{
  installed: string[];
  blocked: string[];
  failed: string[];
  skipped: string[];
  /** #92: every advisory line handleUp printed, in order. Always present. */
  notices: string[];
  error?: string;
  note?: string;
}> {
  // Validate stackFile path (AI agent trust boundary). Zod defaults stackFile to
  // "mcpm.yaml", so the old `if (args.stackFile !== undefined)` guard was dead.
  // Enforce real containment unconditionally via resolved paths: path.resolve
  // normalizes Windows backslashes and "..", so this catches traversal and
  // absolute escapes that string-only checks miss.
  const stackFile = args.stackFile ?? "mcpm.yaml";
  const resolved = path.resolve(process.cwd(), stackFile);
  if (
    resolved !== process.cwd() &&
    !resolved.startsWith(process.cwd() + path.sep)
  ) {
    throw new Error("stackFile must be within the working directory");
  }
  const { lockPathFor } = await import("../stack/paths.js");
  const lockResolved = lockPathFor(resolved);
  if (
    lockResolved !== process.cwd() &&
    !lockResolved.startsWith(process.cwd() + path.sep)
  ) {
    throw new Error("lockFile must be within the working directory");
  }
  // M3: the lexical check above catches "../" and absolute escapes, but NOT a
  // symlink that lives inside cwd yet points outside it — the file reader or
  // auto-lock writer would follow it (arbitrary out-of-tree read/write). Resolve
  // the REAL paths and refuse symlinked lockfiles before touching disk.
  {
    const { lstat, realpath } = await import("node:fs/promises");
    const realCwd = await realpath(process.cwd());
    const assertContained = async (target: string, label: string): Promise<void> => {
      try {
        const realTarget = await realpath(target);
        if (realTarget !== realCwd && !realTarget.startsWith(realCwd + path.sep)) {
          throw new Error(`${label} must be within the working directory`);
        }
      } catch (err) {
        // ENOENT (no such file), ELOOP (circular symlink), and ENOTDIR (a path
        // component is a file) all mean "no real path to contain" — fall through and
        // let handleUp report the missing/invalid file. Re-throwing them would leak a
        // raw internal ErrnoException (with stack) to the untrusted caller. The
        // containment Error thrown just above has no `.code`, so it still propagates.
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (!["ENOENT", "ELOOP", "ENOTDIR"].includes(code)) throw err;
      }
    };
    await assertContained(resolved, "stackFile");
    if (resolved !== process.cwd()) {
      await assertContained(path.dirname(resolved), "stackFile");
    }
    await assertContained(lockResolved, "lockFile");
    try {
      const lockStat = await lstat(lockResolved);
      if (lockStat.isSymbolicLink()) {
        throw new Error("lockFile must not be a symlink");
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!["ENOENT", "ENOTDIR"].includes(code)) throw err;
    }
  }

  const { handleUp } = await import("../commands/up.js");
  const { writeFileAtomic } = await import("../utils/fs.js");
  const { handleLock } = await import("../commands/lock.js");
  const { RegistryClient } = await import("../registry/client.js");
  const { scanTier1: st1 } = await import("../scanner/tier1.js");
  const { checkScannerAvailable: csa, scanTier2: st2 } = await import("../scanner/tier2.js");
  const { computeTrustScore: cts } = await import("../scanner/trust-score.js");

  const client = new RegistryClient();
  const outputLines: string[] = [];
  // Fix A/D: structured per-server results from handleUp. Authoritative source
  // for categorization — emoji-scraping cannot distinguish blocked from failed.
  const records: Array<{ name: string; status: string }> = [];
  let thrownError: string | undefined;

  try {
    await handleUp(
      {
        stackFile: resolved,
        noFollowLockFile: true,
        profile: args.profile,
        dryRun: args.dryRun,
        ci: true,
        yes: false,
        // MCP surface lockdown (fixes C, D & H1): never auto-read ambient
        // secrets from process.env OR the working-directory .env file, and never
        // install URL servers (they bypass the registry trust gate). All three
        // default to true on the CLI; the MCP (untrusted-caller) surface opts in
        // to the locked-down behavior.
        allowProcessEnv: false,
        allowUrlServers: false,
        allowEnvFile: false,
        // M2: the batch `up` path must honor the same non-overridable trust floor
        // the single-install MCP tool enforces (issue #24), so a low-trust server
        // an agent could not install via mcpm_install can't slip in via mcpm_up.
        minTrustFloor: HARD_TRUST_FLOOR,
      },
      {
        detectClients: deps.detectClients,
        getAdapter: deps.getAdapter,
        getPath: deps.getConfigPath,
        getServer: (name, version?) => client.getServer(name, version),
        scanTier1: st1,
        checkScannerAvailable: csa,
        scanTier2: (name) => st2(name),
        computeTrustScore: cts,
        runLock: async (stackFile) => {
          await handleLock(
            { stackFile },
            {
              getServerVersions: (name) => client.getServerVersions(name),
              getServer: (name, v?) => client.getServer(name, v),
              scanTier1: st1,
              checkScannerAvailable: csa,
              scanTier2: (name) => st2(name),
              computeTrustScore: cts,
              writeLockFile: (path, content) =>
                writeFileAtomic(path, content, "lock file"),
              fetchNpmIntegrity: _fetchNpmIntegrity,
              fetchNpmProvenance: (id, ver, sri) => _fetchNpmProvenance(id, ver, { integritySri: sri }),
              output: (text) => outputLines.push(text),
            }
          );
        },
        // Issue #22: never auto-confirm on the MCP (no-human-in-loop) surface.
        // The previous `async () => true` blanket-approved every confirmation,
        // including strict-mode *removals* of servers not in mcpm.yaml — a
        // prompt-injected agent could silently mutate client configs. Refusing
        // confirmation here means destructive prompts are declined; the trust
        // policy still gates installs via checkTrustPolicy in handleUp.
        confirm: async () => false,
        promptEnvVar: async () => "",
        output: (text) => outputLines.push(text),
        fetchNpmIntegrity: _fetchNpmIntegrity,
        // F8/B3: wire the provenance re-check on the MCP surface too, or a
        // policy.frozen: true stack run through mcpm_up would silently skip it.
        fetchNpmProvenance: (id, v, o) => _fetchNpmProvenance(id, v, o),
        readPins: _readPins,
        recordResult: (r) => records.push(r),
      }
    );
  } catch (err) {
    // Fix A: handleUp throws on early/whole-batch failures (no clients, lock-file
    // creation failure, missing required env in CI, the summary "N could not be
    // installed" throw, etc.). The previous bare catch swallowed these into a
    // clean-looking empty result. Capture the message so the caller can never
    // mistake a thrown failure for success.
    thrownError = err instanceof Error ? err.message : String(err);
  }

  const installed: string[] = [];
  const blocked: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];

  if (records.length > 0) {
    // Authoritative path (fix D, F.3/F.5): categorize from handleUp's typed
    // per-server statuses. Unlike emoji-scraping, this reliably separates
    // "blocked" (policy/URL-lockdown) from "failed".
    for (const r of records) {
      switch (r.status) {
        case "installed": installed.push(r.name); break;
        case "blocked": blocked.push(r.name); break;
        case "failed": failed.push(r.name); break;
        case "skipped":
        case "removed": skipped.push(r.name); break;
      }
    }
  } else {
    // Fallback for the no-record path (e.g. a throw before any server is
    // processed): preserve the original output-line parsing.
    for (const line of outputLines) {
      if (line.includes("\u2713")) installed.push(line.trim());
      else if (line.includes("\u2717") && line.includes("blocked")) blocked.push(line.trim());
      else if (line.includes("\u2717")) failed.push(line.trim());
      else if (line.includes("\u2022")) skipped.push(line.trim());
    }
  }

  // Fix A, refined for M1: a thrown handleUp failure MUST be signaled \u2014 but only
  // via the top-level `error` field (set in the return below). The previous
  // version pushed the error *message* into `failed`, which is contracted to hold
  // server NAMES; a consumer iterating it as names got a stray sentence. `error`
  // is the authoritative batch-failure signal; `failed` stays names-only (genuine
  // per-server failures are already recorded into it above via `records`).

  return {
    installed,
    blocked,
    failed,
    skipped,
    // #92: `outputLines` was consulted ONLY in the no-record fallback below, so on
    // the normal path every advisory handleUp prints — provenance identity drift,
    // the frozen-integrity coverage notice, #219's version-list fallback line —
    // reached nobody: the CLI writes them to stdout, and this surface has no
    // stdout the calling agent can see. Same class as the v0.37.0 `update --json`
    // finding. Byte-faithful (the JSON-surface convention, v0.20.1), unfiltered
    // (classifying by emoji is the fragile scrape `records` exists to replace).
    notices: outputLines,
    ...(thrownError !== undefined ? { error: thrownError } : {}),
    ...(installed.length > 0
      ? { note: "Restart your AI client to use the newly installed servers." }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Keyword extraction
// ---------------------------------------------------------------------------

const STOPWORDS = /\b(i need|set up|access|work with|connect to|a server that|a server for|to|the|a|an|my|for|and|with)\b/gi;

export function extractKeywords(description: string): string[] {
  const cleaned = description
    .toLowerCase()
    .replace(STOPWORDS, " ")
    .replace(/[,&]/g, " ");

  const tokens = cleaned
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 2);

  // If splitting produced too many tokens, use the full cleaned string
  if (tokens.length > 5) {
    return [cleaned.replace(/\s+/g, " ").trim()];
  }

  return tokens.length > 0 ? tokens : [description.trim()];
}

/** Same bounded store report as CLI; no client inspection or server execution. */
export function handleAuditReport(deps: ServerDeps): Promise<AuditReportModel> {
  return buildAuditReport({
    getAuditInventory: deps.getAuditInventory,
    scannerConfigured: deps.scannerConfigured,
    getServer: deps.registryGetServer,
    scanTier1: deps.scanTier1,
    computeTrustScore: deps.computeTrustScore,
    checkScannerAvailable: deps.checkScannerAvailable ?? (() => checkScannerAvailable({ onWarn: () => undefined })),
    scanTier2: deps.scanTier2 ?? scanTier2,
  });
}
