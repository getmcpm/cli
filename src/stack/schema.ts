/**
 * Stack file schemas — Zod definitions for mcpm.yaml and mcpm-lock.yaml.
 *
 * Single source of truth: all TypeScript types are inferred via z.infer<>.
 * Includes YAML parse/serialize helpers.
 */

import { z } from "zod";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { readBoundedBytes, type FileState } from "../config/read-bounded-json.js";
import {
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_ENV_VARS,
  MAX_MANIFEST_NAME_CHARS,
  MAX_MANIFEST_PROFILES,
  MAX_MANIFEST_SERVERS,
  MAX_MANIFEST_TEXT_CHARS,
  MAX_MANIFEST_URL_CHARS,
} from "./limits.js";

// ---------------------------------------------------------------------------
// mcpm.yaml — Stack file schema
// ---------------------------------------------------------------------------

/** Environment variable declaration in a stack file. */
const StackEnvVarSchema = z.object({
  required: z.boolean().optional().default(false),
  secret: z.boolean().optional().default(false),
  default: z.string().max(MAX_MANIFEST_TEXT_CHARS).optional(),
});

const ManifestNameSchema = z.string().max(MAX_MANIFEST_NAME_CHARS);
const ProfilesSchema = z
  .array(ManifestNameSchema)
  .max(MAX_MANIFEST_PROFILES);
const StackEnvSchema = z
  .record(ManifestNameSchema, StackEnvVarSchema)
  .refine((env) => Object.keys(env).length <= MAX_MANIFEST_ENV_VARS, {
    message: `Too many environment declarations (maximum ${MAX_MANIFEST_ENV_VARS}).`,
  });

/** A server entry that resolves from the MCP registry by version. */
const RegistryServerSchema = z
  .object({
    version: ManifestNameSchema,
    profiles: ProfilesSchema.optional(),
    env: StackEnvSchema.optional(),
  })
  .strict();

/** A server entry that connects via direct URL (HTTP remote). */
const UrlServerSchema = z
  .object({
    url: z.string().url().max(MAX_MANIFEST_URL_CHARS),
    profiles: ProfilesSchema.optional(),
    env: StackEnvSchema.optional(),
  })
  .strict();

/**
 * Server entry union: first-match semantics via z.union.
 * `.strict()` on each variant ensures mutual exclusion — an object with
 * both `version` and `url` fields will fail both schemas.
 */
const StackServerSchema = z.union([RegistryServerSchema, UrlServerSchema]);

/** Trust policy block — gates `mcpm up` based on security posture. */
const PolicySchema = z.object({
  minTrustScore: z.number().int().min(0).max(100).optional(),
  blockOnScoreDrop: z.boolean().optional().default(false),
  minReleaseAgeHours: z.number().int().min(0).optional(),
  // Bare .optional() (NOT .default(false)): a default would make the inferred
  // Policy output type require the field in every hand-built literal.
  // Consumers check `=== true` (undefined ≡ false).
  blockInstallScripts: z.boolean().optional(),
  // H9 (fail-closed): durable consent to install URL/HTTP-transport servers
  // that run UNGUARDED (no relay can wrap a non-stdio transport). When true, a
  // url: server is permitted without the per-invocation `--allow-unguarded`
  // flag. This is the ONE place a policy bit grants an explicit DOWNGRADE the
  // user wrote into their own stack file (principle 1 only forbids
  // server-declared metadata lowering scrutiny; this is user intent). The
  // MCP-surface kill-switch `UpOptions.allowUrlServers === false` still wins —
  // an untrusted caller can never opt in. Bare .optional(): consumers check
  // `=== true`.
  allowUrlServers: z.boolean().optional(),
  // F2 (warn-tier, opt-in): cross-server tool-name-collision check at `mcpm up`.
  // When true, `up` compares the guarded tool inventories (read from pins) across
  // the resolved server set and reports any tool name exposed by >= 2 servers — a
  // shadowing signal. Best-effort over ALREADY-GUARDED servers only (a server with
  // no pin baseline contributes no names); not a fresh-install control. Findings
  // are advisory (informational) on an interactive run; under `--ci` a collision
  // exits non-zero. Bare .optional(): consumers check `=== true`.
  checkShadowing: z.boolean().optional(),
  // F3 (fail-closed): arm the `up --frozen` integrity freeze from the stack file —
  // `up` verifies every locked npm server's published dist.integrity BEFORE
  // installing and BLOCKS the whole run (installs nothing, exits nonzero) on drift /
  // unverifiable / a suspicious missing baseline. Bare .optional(): consumers check
  // `=== true`. Honest scope: npm-only; non-npm (pypi/oci) get a coverage notice.
  frozen: z.boolean().optional(),
});

/** Top-level mcpm.yaml schema. */
export const StackFileSchema = z.object({
  version: ManifestNameSchema.refine((v) => v === "1", {
    message: 'Unsupported stack file version. Expected "1".',
  }),
  policy: PolicySchema.optional(),
  servers: z
    .record(ManifestNameSchema, StackServerSchema)
    .refine((servers) => Object.keys(servers).length <= MAX_MANIFEST_SERVERS, {
      message: `Too many servers (maximum ${MAX_MANIFEST_SERVERS}).`,
    }),
});

// ---------------------------------------------------------------------------
// mcpm-lock.yaml — Lock file schema
// ---------------------------------------------------------------------------

/**
 * Npm artifact integrity snapshot captured at lock time (H11 slice 1).
 *
 * Records the npm registry's published `dist.integrity` (SRI) for the exact
 * npm package coordinate so `mcpm up` can re-check whether the published record
 * changed (supply-chain drift detection). This checks the *registry's published
 * record*, NOT the bytes the agent runs (npx/uvx handle artifact execution).
 */
const NpmIntegritySnapshotSchema = z.object({
  /** The npm package version coordinate used to fetch the integrity (e.g. "1.3.0"). */
  npmVersion: ManifestNameSchema,
  /** SRI string from npm's dist.integrity (e.g. "sha512-...=="). */
  integrity: z.string().max(MAX_MANIFEST_TEXT_CHARS),
});

export type NpmIntegritySnapshot = z.infer<typeof NpmIntegritySnapshotSchema>;

/**
 * Parsed build-identity tuple from an npm Sigstore attestation (F8 slice 1).
 * Extracted by parsing only — NOT cryptographically verified. Every field is
 * optional because attestation shapes vary (SLSA v1 vs v0.2) and legacy bundles
 * lack the numeric ids. The numeric repository/owner ids are the drift anchors
 * (immutable across repo renames).
 */
const ProvenanceIdentitySchema = z.object({
  sourceRepo: z.string().max(2048).optional(),
  repositoryId: z.string().max(64).optional(),
  repositoryOwnerId: z.string().max(64).optional(),
  workflowPath: z.string().max(2048).optional(),
  workflowRef: z.string().max(2048).optional(),
  builderId: z.string().max(2048).optional(),
  commitSha: z.string().max(128).optional(),
  predicateType: z.string().max(256).optional(),
  /** subject digest — a free cross-bind to dist.integrity's tarball record. */
  subjectDigestSha512: z.string().max(256).optional(),
});

export type ProvenanceIdentity = z.infer<typeof ProvenanceIdentitySchema>;

/**
 * npm provenance snapshot (F8 slice 1 — parse-only, WARN-only). `mode` is a
 * literal reserving the shape for a future crypto slice (which alone may report
 * a "verified" mode). `identity` is present only when `status: "attested"`.
 */
/**
 * Cryptographic-verification outcome (F8 crypto slice). ADDITIVE and bare-optional
 * on the snapshot: `status`/`mode` stay byte-identical so v0.22.0 lockfiles (whose
 * parseLockFile safeParse-throws on an unknown enum/literal) keep parsing. Crypto
 * NEVER downgrades `status` — a crypto miss leaves "attested" as "attested".
 */
const NpmProvenanceVerificationSchema = z.object({
  outcome: z.enum(["verified", "could-not-verify"]),
  /** Short machine reason on could-not-verify (a @sigstore error code or our gate). */
  reason: z.string().max(300).optional(),
  /** Verified signer workflow identity (SAN) — recorded, not gated on equality. */
  signerSan: z.string().max(2048).optional(),
  /** Verified signer OIDC issuer. */
  signerIssuer: z.string().max(2048).optional(),
});

export type NpmProvenanceVerification = z.infer<typeof NpmProvenanceVerificationSchema>;

export const NpmProvenanceSnapshotSchema = z.object({
  npmVersion: ManifestNameSchema,
  status: z.enum(["attested", "unsigned", "unsupported"]),
  mode: z.literal("registry-record"),
  identity: ProvenanceIdentitySchema.optional(),
  verification: NpmProvenanceVerificationSchema.optional(),
  /**
   * On a crypto-`verified` snapshot, `identity` is the UNFORGEABLE SAN-derived tuple —
   * but that lives in a different namespace than a parse-only snapshot's payload tuple
   * (the SAN names the CALLED reusable workflow's repo; the payload names the CALLER's).
   * To drift-compare a verified snapshot against a parse-only one WITHOUT false-positiving
   * on reusable workflows, we also retain the original parse-only payload tuple here.
   * Present only on `verified` snapshots (bare-optional: absent on all others + old locks).
   */
  payloadIdentity: ProvenanceIdentitySchema.optional(),
});

export type NpmProvenanceSnapshot = z.infer<typeof NpmProvenanceSnapshotSchema>;

/** Trust snapshot as recorded at lock time. */
const TrustSnapshotSchema = z.object({
  score: z.number(),
  maxPossible: z.number(),
  level: z.enum(["safe", "caution", "risky"]),
  assessedAt: ManifestNameSchema,
  /**
   * The external-scanner bucket credit at lock time (TODOS #35). Recorded so the
   * `blockOnScoreDrop` tripwire can recover the locked mcpm-NATIVE figure
   * (`score - externalScanCredit`) and compare native-to-native — a caller-supplied
   * `MCPM_EXTERNAL_SCANNER` cannot be verified, so its credit must not be able to
   * mask a native score drop. Bare `.optional()`: absent on pre-#35 lockfiles, whose
   * native figure `checkTrustPolicy` then recovers as a conservative UPPER BOUND
   * (`recoverLockedNative`) — it does NOT fall back to comparing raw scores, because
   * that branch failed open on a genuine native drop and was removed. Non-strict
   * schema, so old lockfiles parse unchanged.
   *
   * Deliberately UNBOUNDED here — do NOT add `.min()`/`.max()`. `parseLockFile` runs a
   * whole-file `safeParse` and throws on failure, so a bound would brick
   * `up`/`verify`/`diff` over an otherwise-fine lock the moment a value fell outside it
   * (the same forward-compat trap documented for the caps above). The range check lives
   * in `stack/policy.ts` (`isUsableCredit`), which treats an uninterpretable value as
   * if the field were absent and falls back to a conservative upper bound.
   */
  externalScanCredit: z.number().optional(),
  /**
   * `dropCheckNativeScore(trustScore).score` at lock time (TODOS #41). Recorded so
   * `blockOnScoreDrop` can compare a native figure that is immune to WHEN an
   * external scanner ran: `score - externalScanCredit` alone still carries
   * whatever `registryMeta` cap an external-only critical/high triggered AT LOCK
   * TIME, which a differently-configured (or absent, or faked) scanner at check
   * time need not reproduce — masking up to 10 points of a genuine native drop.
   * Bare `.optional()`: absent on pre-#41 lockfiles, whose exact recovery this
   * field would otherwise enable is unavailable until the next `mcpm lock`; they
   * fall back to the pre-#41 `externalScanCredit` reconstruction, unchanged.
   *
   * Deliberately UNBOUNDED, same reasoning as `externalScanCredit` above — the
   * range check lives in `stack/policy.ts` (`recoverLockedNative`'s `bounded`
   * clamp), not here, so a value outside it degrades to a conservative bound
   * rather than bricking `safeParse` over the whole lock file.
   */
  dropCheckNativeScore: z.number().optional(),
});

/** A locked registry server entry. */
const LockedRegistryServerSchema = z.object({
  version: ManifestNameSchema,
  registryType: ManifestNameSchema,
  identifier: ManifestNameSchema,
  /** Actual package coordinate, distinct from the MCP publication's version. */
  packageVersion: ManifestNameSchema.optional(),
  trust: TrustSnapshotSchema,
  /**
   * Npm artifact integrity snapshot (H11 slice 1). Optional: absent on old
   * lockfiles (backward-compatible) and when the npm coordinate was not a
   * concrete exact version at lock time. Old lockfiles parse fine because the
   * schema is non-strict and this field is bare .optional().
   */
  npmIntegrity: NpmIntegritySnapshotSchema.optional(),
  /**
   * npm provenance snapshot (F8 slice 1). Optional/bare like npmIntegrity: absent
   * on old lockfiles and non-npm coordinates. Parse-only, never blocks.
   */
  provenance: NpmProvenanceSnapshotSchema.optional(),
});

/** A locked URL server entry (no version resolution). */
const LockedUrlServerSchema = z.object({
  url: z.string().max(MAX_MANIFEST_URL_CHARS),
  trust: TrustSnapshotSchema.optional(),
});

const LockedServerSchema = z.union([
  LockedRegistryServerSchema,
  LockedUrlServerSchema,
]);

/** Top-level mcpm-lock.yaml schema. */
export const LockFileSchema = z.object({
  lockfileVersion: z.literal(1),
  lockedAt: ManifestNameSchema,
  servers: z
    .record(ManifestNameSchema, LockedServerSchema)
    .refine((servers) => Object.keys(servers).length <= MAX_MANIFEST_SERVERS, {
      message: `Too many servers (maximum ${MAX_MANIFEST_SERVERS}).`,
    }),
});

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------

export type StackFile = z.infer<typeof StackFileSchema>;
export type StackServer = z.infer<typeof StackServerSchema>;
export type StackEnvVar = z.infer<typeof StackEnvVarSchema>;
export type Policy = z.infer<typeof PolicySchema>;
export type LockFile = z.infer<typeof LockFileSchema>;
export type LockedServer = z.infer<typeof LockedServerSchema>;
export type TrustSnapshot = z.infer<typeof TrustSnapshotSchema>;

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/** Returns true if the server entry has a `version` field (registry-resolved). */
export function isRegistryServer(
  server: StackServer
): server is z.infer<typeof RegistryServerSchema> {
  return "version" in server;
}

/** Returns true if the server entry has a `url` field (direct HTTP remote). */
export function isUrlServer(
  server: StackServer
): server is z.infer<typeof UrlServerSchema> {
  return "url" in server;
}

/** Returns true if the locked entry has a `version` field. */
export function isLockedRegistryServer(
  server: LockedServer
): server is z.infer<typeof LockedRegistryServerSchema> {
  return "version" in server;
}

// ---------------------------------------------------------------------------
// Parse / serialize helpers
// ---------------------------------------------------------------------------

const manifestReadReasons: Partial<Record<FileState, string>> = {
  "symlink-skipped": "the path contains a symlink",
  "not-file": "the path is not a regular file",
  "too-large": `the file exceeds the ${MAX_MANIFEST_BYTES}-byte limit`,
  unreadable: "a stable regular-file snapshot could not be established",
};

async function readManifestFile(
  filePath: string,
  kind: "stack" | "lock"
): Promise<string | null> {
  const snapshot = await readBoundedBytes(filePath, MAX_MANIFEST_BYTES);
  if (snapshot.state === "missing") return null;
  if (snapshot.state !== "present" || snapshot.bytes === undefined) {
    throw new Error(
      `Refusing to read ${kind} file (${filePath}): ` +
        (manifestReadReasons[snapshot.state] ?? snapshot.state)
    );
  }
  return snapshot.bytes.toString("utf-8");
}

function assertManifestSize(raw: string, filePath: string, kind: "stack" | "lock"): void {
  if (Buffer.byteLength(raw, "utf-8") > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Invalid ${kind} file (${filePath}): input exceeds the ${MAX_MANIFEST_BYTES}-byte limit.`
    );
  }
}

/**
 * #65: refuse a file whose `servers` map declares the one name Zod discards.
 *
 * `z.record` DROPS a key named `__proto__` — measured against the real schemas,
 * and only that key: `constructor`, `prototype` and `toString` all survive. The
 * parse then SUCCEEDS one server short, so every gate downstream enforces
 * against less than the file declares and still reports success. `lock.ts`
 * already refuses to WRITE a lock in that state ("a truncated lock passes every
 * gate — silently narrowing what is enforced"); both files it reads had the
 * same hole. Shared by BOTH readers on purpose — `mcpm verify` in its lock-only
 * CI mode never reads the stack file, so guarding only that one would leave the
 * supply-chain gate itself passing a lock whose dropped entry it never checked.
 *
 * Two conditions, deliberately: `Object.hasOwn` coerces a primitive without
 * throwing and reports false, so nullish is the only case needing a guard, and
 * a longer conjunction would only add clauses no test can tell apart.
 */
function assertServersRepresentable(
  parsed: unknown,
  filePath: string,
  kind: "stack" | "lock"
): void {
  const servers: unknown = (parsed as { servers?: unknown } | null | undefined)?.servers;
  if (servers == null || !Object.hasOwn(servers as object, "__proto__")) return;

  const file = kind === "stack" ? "mcpm.yaml" : "mcpm-lock.yaml";
  throw new Error(
    `Invalid ${kind} file (${filePath}): a server named "__proto__" cannot be ` +
      `represented in ${file}. Rename it — parsing would drop it silently and ` +
      `every gate would then enforce less than this file declares.`
  );
}

/**
 * Read and validate an mcpm.yaml stack file.
 * Throws with a descriptive Zod error if validation fails.
 */
export async function parseStackFile(filePath: string): Promise<StackFile> {
  const raw = await readManifestFile(filePath, "stack");
  if (raw === null) throw new Error(`Stack file not found: ${filePath}`);

  return parseStackContents(raw, filePath);
}

export function parseStackContents(raw: string, filePath: string): StackFile {
  assertManifestSize(raw, filePath, "stack");
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    throw new Error(`Invalid YAML in stack file: ${filePath}`);
  }

  assertServersRepresentable(parsed, filePath, "stack");

  const result = StackFileSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid stack file (${filePath}):\n${issues}`);
  }

  return result.data;
}

/**
 * Read and validate an mcpm-lock.yaml lock file.
 * Returns null if the file does not exist (not an error — lock is optional).
 */
export async function parseLockFile(
  filePath: string,
  _options: { noFollow?: boolean } = {}
): Promise<LockFile | null> {
  // Retain the option for source compatibility; every read is now bounded and
  // no-follow because there is no safe reason to select the old weaker path.
  const raw = await readManifestFile(filePath, "lock");
  return raw === null ? null : parseLockContents(raw, filePath);
}

export function parseLockContents(raw: string, filePath: string): LockFile {
  assertManifestSize(raw, filePath, "lock");
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    throw new Error(`Invalid YAML in lock file: ${filePath}`);
  }

  assertServersRepresentable(parsed, filePath, "lock");

  const result = LockFileSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid lock file (${filePath}):\n${issues}`);
  }

  return result.data;
}

/**
 * Serialize a stack or lock file to YAML string.
 */
export function serializeYaml(data: StackFile | LockFile): string {
  return stringifyYaml(data, { lineWidth: 0 });
}
