/**
 * Persistent store for confine profiles (~/.mcpm/guard-confine.yaml + integrity
 * sidecar). This is the SOURCE OF TRUTH for "is server X enrolled in confine" and
 * for its require_confine bit.
 *
 * It FAILS CLOSED on a bad shape / integrity mismatch (modeled on pins.ts, NOT on
 * policy.ts's fail-open `{}` fallback): confine is an enforcement control, so a
 * corrupt store must not silently degrade to "nothing is confined". The caller at
 * spawn (run-inner) treats an unreadable store as "profile absent" and keys the
 * fail-closed decision on the marker's --confine-required flag, so a
 * required-server survives even a wiped store.
 *
 * Issue #19: the sidecar is UNKEYED (integrity, not authenticity) — see
 * store-integrity.ts. A same-user attacker who rewrites this file can recompute
 * the sidecar; the marker content-hash + --confine-required (which live in the
 * IDE config, a different file) are what defend the "attacker wrote ~/.mcpm but
 * not the IDE config" case.
 */

import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import os from "node:os";
import { assertNotSymlink, fileSha, writeFileAtomic } from "../store-integrity.js";
import {
  CONFINE_FORMAT_VERSION,
  ConfineStoreSchema,
  emptyConfineStore,
  type ConfineProfile,
  type ConfineStore,
} from "./profile.js";

const CONFINE_FILENAME = "guard-confine.yaml";
const CONFINE_INTEGRITY_FILENAME = "guard-confine.yaml.integrity";
const STORE_RECOVERY = "Restore the store and matching .integrity sidecar from a trusted backup.";
const SANDBOX_DIRNAME = "sandbox";

export class ConfineIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfineIntegrityError";
  }
}

async function confinePath(): Promise<string> {
  return path.join(os.homedir(), ".mcpm", CONFINE_FILENAME);
}

async function integrityPath(): Promise<string> {
  return path.join(os.homedir(), ".mcpm", CONFINE_INTEGRITY_FILENAME);
}

/** Absolute ~/.mcpm/sandbox root — the parent of every per-server scratch dir. */
export async function confineSandboxRoot(): Promise<string> {
  return path.join(os.homedir(), ".mcpm", SANDBOX_DIRNAME);
}

/**
 * Read + verify the confine store. Returns an empty store if the file does not
 * exist (nothing enrolled). Throws ConfineIntegrityError on a sidecar mismatch,
 * and a plain Error on invalid YAML / shape / format_version — all fail-closed.
 */
export async function readConfineStore(): Promise<ConfineStore> {
  const filePath = await confinePath();
  const sidecarPath = await integrityPath();

  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyConfineStore();
    throw err;
  }

  let sidecar: string | null = null;
  try {
    sidecar = (await readFile(sidecarPath, "utf-8")).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (sidecar !== null && fileSha(raw) !== sidecar) {
    throw new ConfineIntegrityError(
      `guard-confine.yaml integrity check failed. Review unexpected changes. ${STORE_RECOVERY}`,
    );
  }

  let json: unknown;
  try {
    json = parseYaml(raw) ?? {};
  } catch (err) {
    throw new Error(
      `guard-confine.yaml is not valid YAML. ${STORE_RECOVERY} ${(err as Error).message}`,
    );
  }
  const result = ConfineStoreSchema.safeParse(json);
  if (!result.success) {
    throw new Error(
      `guard-confine.yaml has an invalid structure. ${STORE_RECOVERY} ${result.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}.`,
    );
  }
  const parsed = result.data as ConfineStore;
  if (parsed.format_version !== CONFINE_FORMAT_VERSION) {
    throw new Error(
      `guard-confine.yaml format_version mismatch (file: ${parsed.format_version}, expected: ` +
        `${CONFINE_FORMAT_VERSION}). Migration is not yet implemented — file an issue.`,
    );
  }
  return parsed;
}

/** Resolve against the latest verified store and return the result of that same update. */
export async function updateConfineStore<T>(
  update: (current: ConfineStore) => Promise<{ storeToWrite: ConfineStore | null; result: T }>,
): Promise<T> {
  const filePath = await confinePath();
  const sidecarPath = await integrityPath();
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });

  await assertNotSymlink(filePath, "confine");
  await assertNotSymlink(filePath + ".lock", "confine");
  const release = await lockfile.lock(filePath, {
    realpath: false, // Lock before first enrollment without creating an invalid empty store.
    retries: { retries: 5, minTimeout: 10, maxTimeout: 200 },
    stale: 5_000,
  });
  try {
    const { storeToWrite, result } = await update(await readConfineStore());
    if (storeToWrite === null) return result;
    const serialized = stringifyYaml(storeToWrite);
    await writeFileAtomic(filePath, serialized, "confine");
    await writeFileAtomic(sidecarPath, fileSha(serialized), "confine");
    return result;
  } finally {
    await release();
  }
}

export async function writeConfineStore(store: ConfineStore): Promise<void> {
  await updateConfineStore(async () => ({ storeToWrite: store, result: undefined }));
}

/**
 * Load one server's profile, or null if it is not enrolled. Propagates a store
 * read error (integrity/corruption) to the caller, which logs it and treats the
 * profile as absent for the spawn decision (keyed on --confine-required).
 */
export async function loadProfile(serverName: string): Promise<ConfineProfile | null> {
  const store = await readConfineStore();
  // Object.hasOwn (not a bare index) to avoid prototype-chain reads, consistent
  // with the SECURITY F13 lookup pattern (the record is Zod-validated too).
  return Object.hasOwn(store.servers, serverName) ? store.servers[serverName] : null;
}

/** Immutable upsert of one server's profile. */
export function withProfile(
  store: ConfineStore,
  serverName: string,
  profile: ConfineProfile,
): ConfineStore {
  return {
    ...store,
    servers: { ...store.servers, [serverName]: profile },
  };
}

/** Immutable removal of one server's profile. */
export function withoutProfile(store: ConfineStore, serverName: string): ConfineStore {
  const next = { ...store.servers };
  delete next[serverName];
  return { ...store, servers: next };
}

/** Internal helper for regenerating the sidecar. The CLI has no confine reset option. */
export async function resetConfineIntegrity(): Promise<boolean> {
  const filePath = await confinePath();
  const sidecarPath = await integrityPath();
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await unlink(sidecarPath).catch(() => undefined);
      return false;
    }
    throw err;
  }
  await writeFileAtomic(sidecarPath, fileSha(raw), "confine");
  return true;
}
