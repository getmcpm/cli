/**
 * `mcpm lock` command handler.
 *
 * Reads mcpm.yaml, resolves version ranges against the registry,
 * runs trust assessment per server, and writes mcpm-lock.yaml.
 *
 * URL-based servers are pinned directly (no version resolution).
 * Per-server errors are collected and reported; one failure does not
 * block resolution of other servers.
 *
 * Exports:
 * - handleLock()           — injectable handler for testing
 * - registerLockCommand()  — Commander registration
 */

import type { ClientId } from "../config/paths.js";
import type { ServerEntry } from "../registry/types.js";
import type { Finding } from "../scanner/tier1.js";
import type { TrustScore, TrustScoreInput } from "../scanner/trust-score.js";
import { dropCheckNativeScore } from "../scanner/trust-score.js";
import type {
  StackFile,
  StackServer,
  LockFile,
  LockedServer,
  TrustSnapshot,
  NpmIntegritySnapshot,
  NpmProvenanceSnapshot,
} from "../stack/schema.js";
import {
  parseStackFile,
  parseLockContents,
  serializeYaml,
  isRegistryServer,
  isUrlServer,
  isLockedRegistryServer,
} from "../stack/schema.js";
import { compareProvenance } from "../registry/npm-provenance.js";
import { packageCoordinate, preferredPackage, assertLockedPackageConsistency, assertPublication } from "../registry/package-coordinate.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import { resolveVersion, resolveWithSingleVersion } from "../stack/resolve.js";
import { lockPathFor } from "../stack/paths.js";
import { valid as semverValid } from "semver";
import { assessReleaseAge, DEFAULT_MIN_RELEASE_AGE_HOURS } from "../scanner/cooldown.js";
import { extractRegistryMeta } from "../utils/format-trust.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { MAX_MANIFEST_CONCURRENCY } from "../stack/limits.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LockOptions {
  stackFile?: string;
}

export interface LockDeps {
  getServerVersions: (name: string) => Promise<{ version: string }[]>;
  getServer: (name: string, version?: string) => Promise<ServerEntry>;
  scanTier1: (server: ServerEntry) => Finding[];
  checkScannerAvailable: () => Promise<boolean>;
  scanTier2: (name: string) => Promise<Finding[]>;
  computeTrustScore: (input: TrustScoreInput) => TrustScore;
  /** Epoch-ms clock for release-age assessment; defaults to Date.now at the CLI boundary. */
  now?: () => number;
  readStackFile?: (path: string) => Promise<StackFile>;
  writeLockFile: (path: string, content: string) => Promise<void>;
  output: (text: string) => void;
  /**
   * H11 slice 1: fetch npm's published dist.integrity for an exact package
   * coordinate. FAIL-OPEN: returns undefined on any error. When undefined the
   * snapshot is omitted and lock never blocks.
   */
  fetchNpmIntegrity: (
    identifier: string,
    npmVersion: string
  ) => Promise<NpmIntegritySnapshot | undefined>;
  /**
   * F8 slice 1: fetch npm's parse-only provenance record for an exact npm
   * coordinate. Optional — capture is skipped when absent. FAIL-OPEN (undefined).
   */
  fetchNpmProvenance?: (
    identifier: string,
    npmVersion: string,
    /** F8 crypto slice: dist.integrity SRI for subject-binding the attestation. */
    integritySri?: string
  ) => Promise<NpmProvenanceSnapshot | undefined>;
  /**
   * F8 slice 1: read the PREVIOUS lock (before overwrite) so provenance-identity
   * drift can be reported. Optional — drift check is skipped when absent.
   */
  readExistingLock?: (lockPath: string) => Promise<LockFile | null>;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

interface LockResult {
  readonly name: string;
  readonly locked: LockedServer;
}

interface LockError {
  readonly name: string;
  readonly error: string;
}

/**
 * Core handler for `mcpm lock`.
 *
 * Resolves all servers in mcpm.yaml, runs trust assessment, writes lock file.
 *
 * Per-server errors are collected rather than short-circuiting, so ONE bad entry
 * still reports every other failure in the same run. But the lock is all-or-
 * nothing: if any server failed, nothing is written and this THROWS. A partial
 * lock is worse than no lock — `verify` / `up --frozen` enforce only what the
 * lock contains, so a silently truncated one is a green gate over less coverage.
 */
export async function handleLock(
  options: LockOptions,
  deps: LockDeps
): Promise<void> {
  const stackPath = options.stackFile ?? "mcpm.yaml";
  const lockPath = lockPathFor(stackPath);
  const stackFile = await (deps.readStackFile ?? parseStackFile)(stackPath);

  const entries = Object.entries(stackFile.servers);

  // Lock scoring uses the CLI up threshold. mcpm_up reassesses with the
  // default under its trust floor, so a custom threshold can affect score drops.
  const minAgeHours =
    stackFile.policy?.minReleaseAgeHours ?? DEFAULT_MIN_RELEASE_AGE_HOURS;

  // F8: read the PREVIOUS lock up front — it feeds BOTH the drift baseline and
  // the carry-forward that keeps a known-good provenance snapshot sticky across a
  // transient re-read failure of the same immutable coordinate.
  const prevLock = deps.readExistingLock
    ? await deps.readExistingLock(lockPath)
    : null;
  const prevProvenance = buildPrevProvenanceMap(prevLock);
  const scannerAvailable = await deps.checkScannerAvailable();

  // Preserve per-server collection while preventing manifest cardinality from
  // becoming simultaneous registry, scanner, integrity and provenance work.
  const settlements = await mapWithConcurrency(
    entries,
    MAX_MANIFEST_CONCURRENCY,
    ([name, server]) =>
      resolveServer(name, server, scannerAvailable, minAgeHours, deps, prevProvenance.get(name))
        .then((locked): LockResult => ({ name, locked }))
        .catch((err): LockError => ({
          name,
          error: err instanceof Error ? err.message : String(err),
        }))
  );

  const results: LockResult[] = [];
  const errors: LockError[] = [];

  for (const s of settlements) {
    if ("locked" in s) {
      results.push(s);
    } else {
      errors.push(s);
    }
  }

  // Build lock file from successful resolutions
  const lockedServers: Record<string, LockedServer> = {};
  for (const { name, locked } of results) {
    lockedServers[name] = locked;
  }

  // Report all failures without replacing the previous lock. Coverage checks
  // need the stack alongside the lock to detect missing declarations.
  if (errors.length > 0) {
    deps.output("");
    for (const { name, error } of errors) {
      deps.output(`  Failed: ${name} — ${error}`);
    }
    throw new Error(
      `${errors.length} server(s) failed to resolve — lock not written (${lockPath} left unchanged).\n` +
        "Fix the entries above and re-run `mcpm lock --file <same-stack-path>`. " +
        "With a readable lock and stack, `mcpm verify --file <same-stack-path>` can report missing entries declared by the stack. " +
        "Without a lock it reports the missing file first."
    );
  }

  const lockFile: LockFile = {
    lockfileVersion: 1,
    lockedAt: new Date().toISOString(),
    servers: lockedServers,
  };

  assertLockedPackageConsistency(lockFile);
  const yaml = serializeYaml(lockFile);
  // Registry evidence can push a valid stack beyond the lock reader's limits.
  parseLockContents(yaml, lockPath);
  await deps.writeLockFile(lockPath, yaml);
  deps.output(`Locked ${results.length} servers to ${lockPath}`);

  reportProvenanceDrift(prevLock, results, deps.output);
}

// ---------------------------------------------------------------------------
// F8 slice 1 — provenance-identity drift reporting (report-only)
// ---------------------------------------------------------------------------

function provenanceOf(server: LockedServer | undefined): NpmProvenanceSnapshot | undefined {
  return server && isLockedRegistryServer(server) ? server.provenance : undefined;
}

/** Human label for a provenance source — SANITIZED: the value is unverified
 * registry / committed-lockfile free text, so strip ANSI/OSC (and bound length)
 * before it reaches a terminal inside a security warning. */
function repoLabel(snap: NpmProvenanceSnapshot | undefined): string {
  const raw = snap?.identity?.sourceRepo ?? snap?.identity?.repositoryId ?? "unknown source";
  return sanitizeForTerminal(raw);
}

/** The previous lock's provenance baseline + the identifier it was recorded for. */
type PrevProvenance = { identifier: string; snapshot: NpmProvenanceSnapshot };

/** Index the previous lock's provenance snapshots (with identifier) by server name. */
function buildPrevProvenanceMap(prevLock: LockFile | null): Map<string, PrevProvenance> {
  const map = new Map<string, PrevProvenance>();
  if (!prevLock) return map;
  for (const [name, server] of Object.entries(prevLock.servers)) {
    // Carry the identifier alongside the snapshot: the sticky carry-forward must NOT
    // apply a previous baseline to a DIFFERENT package the user swapped in under the
    // same server name (that would false-positive the F8 verify-time signer gate).
    if (isLockedRegistryServer(server) && server.provenance) {
      map.set(name, { identifier: server.identifier, snapshot: server.provenance });
    }
  }
  return map;
}

/**
 * Compare each freshly-locked server's provenance to the previous lock's and
 * WARN on identity drift / a signed→unsigned drop. Report-only: never blocks,
 * never re-pins (consistent with the H4/H5/H11 tripwire posture). Copy is
 * careful — legitimate repo renames / org transfers happen, so it advises, and
 * never claims "verified".
 */
function reportProvenanceDrift(
  prevLock: LockFile | null,
  results: LockResult[],
  output: (text: string) => void
): void {
  if (!prevLock) return;
  for (const { name, locked } of results) {
    const prevServer = prevLock.servers[name];
    const prev = provenanceOf(prevServer);
    const next = provenanceOf(locked);
    // The "same immutable coordinate" hard-copy applies only when the package IDENTIFIER
    // is unchanged too — a user re-pointing the entry at a DIFFERENT npm package that
    // happens to share a version string is a legit swap, not an attestation swap.
    const prevId = isLockedRegistryServer(prevServer) ? prevServer.identifier : undefined;
    const nextId = isLockedRegistryServer(locked) ? locked.identifier : undefined;
    const sameCoordinate = prevId !== undefined && prevId === nextId && prev?.npmVersion === next?.npmVersion;
    switch (compareProvenance(prev, next)) {
      case "identity-drift":
        // On the SAME immutable coordinate the org-transfer hedge does NOT apply — a
        // pinned coordinate's attestation can't legitimately change publisher, so this
        // is a swap to investigate, not a rename to wave through.
        output(
          sameCoordinate
            ? `  ⚠ provenance identity changed for ${name} on the SAME version ${next?.npmVersion} ` +
                `(${repoLabel(prev)} → ${repoLabel(next)}) — an immutable coordinate's attestation should ` +
                `never change publisher; treat as a possible attestation swap and verify before shipping.`
            : `  ⚠ provenance identity changed for ${name}: ${repoLabel(prev)} → ${repoLabel(next)} — ` +
                `expected if the project moved repos/CI; investigate if not.`
        );
        break;
      case "signed-to-unsigned":
        output(
          `  ⚠ provenance dropped for ${name}: was attested (${repoLabel(prev)}), now unsigned — ` +
            `a poisoned republish can look like this; verify before shipping.`
        );
        break;
    }

    // Verification DOWNGRADE (F8): a coordinate that was crypto-`verified` is now anything
    // that no longer verifies — attested-but-unverified OR an unrecognized/anchorless
    // ("unsupported") attestation shape. On the SAME coordinate the sticky carry keeps
    // `next` verified, so this fires only across a VERSION BUMP (or a genuine re-baseline),
    // where compareProvenance's cross-derivation guard returns "none" and would otherwise
    // stay silent while the F8 gate quietly stops covering this server. Mirrors the carry's
    // exhaustive "unless the fresh read verifies" doctrine rather than enumerating states.
    // `unsigned` is excluded (already surfaced by signed-to-unsigned above); `undefined`
    // is excluded (a transient fetch-fail, fail-open by design).
    if (
      prev?.status === "attested" &&
      prev.verification?.outcome === "verified" &&
      next !== undefined &&
      next.status !== "unsigned" &&
      !(next.status === "attested" && next.verification?.outcome === "verified")
    ) {
      output(
        `  ⚠ provenance verification downgraded for ${name}: was cryptographically verified, now ` +
          `unverified — \`mcpm verify\`/\`up --frozen\` no longer crypto-check it. Investigate a swap; if ` +
          `the new version legitimately dropped or changed provenance, re-baseline knowingly.`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Per-server resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a stack server's declared `version` (an exact pin, a semver range,
 * or "latest") to a concrete registry version string.
 *
 * "latest" only ever needs the registry's own isLatest pointer (getServer) —
 * the version-listing endpoint has nothing to add for it, so it is never
 * called on this majority path (one request cheaper, and never depends on
 * getServerVersions succeeding).
 *
 * For anything else, getServerVersions is fetched and, ONLY if that fetch
 * itself fails (network failure, 404, or a response that failed schema
 * validation), falls back to resolving against the single latest version —
 * announcing that fallback through deps.output rather than staying silent
 * about it, which is what let a legal range or exact pin read as "not
 * found" against a false "only version available" message for every caller
 * (maintainer backlog #91). A SUCCESSFULLY-fetched list that simply
 * contains no matching version (e.g. "^9.0.0" against a 0.x server) is not
 * a reason to fall back — resolveVersion's own "No version satisfies ...
 * Available: ..." propagates directly, since misreporting an empty match as
 * an unreadable list would reintroduce the exact false message this fixes.
 */
async function resolveServerVersion(
  name: string,
  versionSpec: string,
  deps: LockDeps
): Promise<string> {
  if (versionSpec === "latest") {
    const entry = await deps.getServer(name);
    return entry.server.version;
  }

  let versionStrings: string[];
  try {
    const versions = await deps.getServerVersions(name);
    versionStrings = versions.map((v) => v.version);
  } catch (err) {
    // Fetch the fallback FIRST, announce second: the registry 404s /versions
    // for an unknown server, and getServer(name) 404s right behind it — so a
    // notice printed before the fetch would claim a fallback that never
    // happens, right above the "not found" it then fails with (measured on
    // the built binary). If this throws, the caller sees exactly the error
    // 0.40.1 showed.
    const entry = await deps.getServer(name);
    // sanitizeForTerminal because err.message can echo registry-controlled
    // text back to a terminal.
    deps.output(
      `  ⚠ could not list versions for ${name}: ${sanitizeForTerminal(
        err instanceof Error ? err.message : String(err)
      )} — falling back to the latest version only.`
    );
    return resolveWithSingleVersion(name, versionSpec, entry.server.version)
      .resolved;
  }

  return resolveVersion(name, versionSpec, versionStrings).resolved;
}

async function resolveServer(
  name: string,
  server: StackServer,
  scannerAvailable: boolean,
  minAgeHours: number,
  deps: LockDeps,
  prevProvenance?: PrevProvenance
): Promise<LockedServer> {
  // URL-based servers: pin directly, no version resolution or trust
  if (isUrlServer(server)) {
    return { url: server.url };
  }

  if (!isRegistryServer(server)) {
    throw new Error(`Invalid server entry for "${name}"`);
  }

  // Step 1: Resolve version
  const resolvedVersion = await resolveServerVersion(name, server.version, deps);

  // Step 2: Fetch the resolved version's full entry
  const serverEntry = await deps.getServer(name, resolvedVersion);
  assertPublication(serverEntry, name, resolvedVersion);
  const pkg = preferredPackage(serverEntry);
  const coordinate = packageCoordinate(pkg);

  // Step 3: Trust assessment
  const tier1Findings = deps.scanTier1(serverEntry);
  let allFindings: Finding[] = [...tier1Findings];
  if (scannerAvailable) {
    const tier2Findings = await deps.scanTier2(name);
    allFindings = [...allFindings, ...tier2Findings];
  }

  // Apply the lock threshold to the snapshot at the time of assessment.
  const registryMeta = extractRegistryMeta(serverEntry);
  const releaseAge = assessReleaseAge({
    publishedAt: registryMeta.publishedAt,
    now: (deps.now ?? Date.now)(),
    minAgeHours,
  });
  if (releaseAge.finding) {
    allFindings = [...allFindings, releaseAge.finding];
  }

  const trustInput: TrustScoreInput = {
    findings: allFindings,
    healthCheckPassed: null,
    hasExternalScanner: scannerAvailable,
    registryMeta,
  };
  const trustScore = deps.computeTrustScore(trustInput);

  // Step 4: Determine registry type and identifier
  const snapshot: TrustSnapshot = {
    score: trustScore.score,
    maxPossible: trustScore.maxPossible,
    level: trustScore.level,
    assessedAt: new Date().toISOString(),
    // TODOS #35: record the external-scanner credit so the drop tripwire can
    // recover this baseline's native figure later. Always written (0 when no
    // scanner was credited) so every lock this mcpm writes is native-recoverable.
    externalScanCredit: trustScore.breakdown.externalScan,
    // TODOS #41: also record the collateral-free figure directly, so the drop
    // tripwire's recovery doesn't have to reconstruct it from a `registryMeta`
    // value this snapshot doesn't otherwise store. Always written, like the
    // credit above.
    dropCheckNativeScore: dropCheckNativeScore(trustScore).score,
  };

  // Step 5: H11 slice 1 — capture npm artifact integrity snapshot.
  // Only for npm packages whose pkg.version is a concrete exact semver
  // (not "latest", a dist-tag, or a range). Using pkg.version (the npm
  // coordinate) — NOT the resolved MCP server version — because the npm
  // per-version endpoint uses the npm package version, not the registry's
  // MCP server version field. Fail-open: if fetchNpmIntegrity returns
  // undefined, omit the snapshot and proceed; lock never blocks on this.
  const isConcreteNpm =
    pkg?.registryType === "npm" && semverValid(pkg.version ?? null) !== null;

  let npmIntegritySnap: NpmIntegritySnapshot | undefined;
  if (isConcreteNpm) {
    npmIntegritySnap = await deps.fetchNpmIntegrity(
      pkg.identifier,
      pkg.version as string
    );
  }

  // F8 slice 1: capture the parse-only provenance snapshot behind the SAME gate.
  // Fail-open: undefined omits the block; lock never blocks on this.
  let provenanceSnap: NpmProvenanceSnapshot | undefined;
  if (isConcreteNpm && deps.fetchNpmProvenance) {
    // Pass the H11 dist.integrity SRI (may be undefined if that fetch failed) so
    // the provenance layer can subject-bind a crypto "verified" verdict to THIS
    // tarball. Without it, only the parse-only "attested" record is produced.
    provenanceSnap = await deps.fetchNpmProvenance(
      pkg.identifier,
      pkg.version as string,
      npmIntegritySnap?.integrity
    );
  }

  // F8 sticky baseline — the COMPLETE invariant (inverts a fragile enumeration). For the
  // SAME immutable coordinate + identifier, a crypto-`verified` baseline may be REPLACED
  // only by a fresh read that is ALSO crypto-`verified` (a legitimate re-sign). EVERY
  // other fresh outcome — fetch-fail (undefined), 404 (unsigned), unparseable body
  // (unsupported), attested-but-could-not-verify, attested-without-verification — is
  // transient-or-attack, so we CARRY the verified baseline forward to keep the F8
  // verify-time gate ARMED (it re-fetches and hard-blocks a real regression). Enumerating
  // the "bad" states missed one every review round (could-not-verify, then unsigned);
  // "carry unless the fresh read verifies" is exhaustive by construction. Attested-ONLY
  // baselines keep only the original transient carry (undefined/unsupported), preserving
  // drift-report stability without touching the F8 gate. Guarded on identifier equality
  // (no cross-package carry).
  const prevSnap = prevProvenance?.snapshot;
  const sameCoordinate =
    isConcreteNpm &&
    prevProvenance?.identifier === pkg?.identifier &&
    prevSnap?.status === "attested" &&
    prevSnap.npmVersion === pkg?.version;
  const prevWasVerified = prevSnap?.verification?.outcome === "verified";
  const freshVerified =
    provenanceSnap?.status === "attested" && provenanceSnap.verification?.outcome === "verified";
  const freshUnreadable = provenanceSnap === undefined || provenanceSnap.status === "unsupported";

  if (sameCoordinate && ((prevWasVerified && !freshVerified) || freshUnreadable)) {
    // Warn when the fresh read ACTIVELY contradicts a verified baseline (a 404 dropping
    // the attestation, an unparseable body, or a present-but-failed crypto) — hedged for
    // the benign mcpm/@sigstore-upgrade case, and naming the re-baseline escape. A bare
    // fetch-fail / crypto-didn't-run (undefined verification) is benign → stays silent.
    const activelyContradicts =
      provenanceSnap?.status === "unsigned" ||
      provenanceSnap?.status === "unsupported" ||
      provenanceSnap?.verification?.outcome === "could-not-verify";
    if (prevWasVerified && activelyContradicts) {
      deps.output(
        `  ⚠ provenance verification regressed for ${name}: was cryptographically verified, now fails to ` +
          `verify — a poisoned attestation swap can look like this. If npm's record is unchanged, your ` +
          `mcpm/@sigstore version may have changed since you locked; run \`mcpm verify --file <same-stack-path>\`. If the change is ` +
          `expected, remove this server's \`provenance:\` block from the lock and re-lock to re-baseline.`
      );
    }
    provenanceSnap = prevSnap;
  }

  return {
    version: resolvedVersion,
    registryType: pkg?.registryType ?? "unknown",
    identifier: pkg?.identifier ?? name,
    packageVersion: coordinate.version,
    trust: snapshot,
    ...(npmIntegritySnap ? { npmIntegrity: npmIntegritySnap } : {}),
    ...(provenanceSnap ? { provenance: provenanceSnap } : {}),
  };
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command } from "commander";
import { writeFileAtomic } from "../utils/fs.js";
import { RegistryClient } from "../registry/client.js";
import { scanTier1 as _scanTier1 } from "../scanner/tier1.js";
import {
  checkScannerAvailable as _checkScannerAvailable,
  scanTier2 as _scanTier2,
} from "../scanner/tier2.js";
import { computeTrustScore as _computeTrustScore } from "../scanner/trust-score.js";
import { fetchNpmIntegrity as _fetchNpmIntegrity } from "../registry/npm-integrity.js";
import { fetchNpmProvenance as _fetchNpmProvenance } from "../registry/npm-provenance.js";
import { parseLockFile } from "../stack/schema.js";
import { stdoutOutput } from "../utils/output.js";

export function registerLockCommand(program: Command): void {
  program
    .command("lock")
    .description(
      "Resolve versions and create mcpm-lock.yaml with trust snapshots"
    )
    .option("-f, --file <path>", "path to mcpm.yaml", "mcpm.yaml")
    .action(async (opts: { file?: string }) => {
      const chalk = (await import("chalk")).default;
      const client = new RegistryClient();

      try {
        await handleLock(
          { stackFile: opts.file },
          {
            getServerVersions: (name) =>
              client.getServerVersions(name),
            getServer: (name, version?) => client.getServer(name, version),
            scanTier1: _scanTier1,
            checkScannerAvailable: _checkScannerAvailable,
            scanTier2: (name) => _scanTier2(name),
            computeTrustScore: _computeTrustScore,
            now: () => Date.now(),
            writeLockFile: (path, content) =>
              writeFileAtomic(path, content, "lock file"),
            fetchNpmIntegrity: _fetchNpmIntegrity,
            fetchNpmProvenance: (id, ver, sri) => _fetchNpmProvenance(id, ver, { integritySri: sri }),
            readExistingLock: (p) => parseLockFile(p),
            output: stdoutOutput,
          }
        );
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}
