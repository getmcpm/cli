/**
 * Consent for URL entries is shared by server name across clients.
 * CLI install and up check consent before installing URL entries. Guard
 * enable leaves existing URL entries configured even without consent.
 * Callers merge new names on a best-effort basis. Removing a configuration
 * does not automatically revoke its saved consent.
 *
 * Storage: ~/.mcpm/guard-unguarded.json — { servers: string[] } (sorted,
 * deduped). Routed through the store's hardened atomic writer (symlink-safe,
 * 0o600), the same discipline as pins.json. This is consent state, NOT an
 * integrity-protected control surface — an attacker who can write it could
 * equally write the IDE config it gates, so an integrity sidecar would add no
 * real asymmetry here (mirrors the issue #19 reasoning for pins).
 */

import { z } from "zod";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJson } from "../store/index.js";

export const UNGUARDED_FILENAME = "guard-unguarded.json";

const UnguardedStoreSchema = z.object({
  servers: z.array(z.string()),
});

// ---------------------------------------------------------------------------
// Pure set helpers
// ---------------------------------------------------------------------------

/** Sort + dedupe a list of server names (deterministic store/marker order). */
function normalize(names: readonly string[]): string[] {
  return [...new Set(names)].sort();
}

/**
 * True iff `current` contains at least one name NOT in `previous` (an
 * ADDITION). A pure subset (or equal set) returns false, so removals do NOT
 * trigger a re-warn — only newly-consented unguarded servers do.
 */
export function isNewUnguarded(
  current: readonly string[],
  previous: readonly string[],
): boolean {
  const prev = new Set(previous);
  return current.some((name) => !prev.has(name));
}

/** Union of two name lists, sorted + deduped. */
export function mergeUnguarded(
  a: readonly string[],
  b: readonly string[],
): string[] {
  return normalize([...a, ...b]);
}

// ---------------------------------------------------------------------------
// Store I/O
// ---------------------------------------------------------------------------

/**
 * Read the consented-unguarded server-name set. Returns an empty array when
 * the store does not exist (first run) or is structurally invalid (treated as
 * "no consent recorded" — fail closed: an unreadable store must not be read as
 * blanket consent).
 */
export async function readUnguardedConsent(): Promise<string[]> {
  // A preview must not create the store just to discover that no consent exists.
  const raw: unknown = await readFile(path.join(os.homedir(), ".mcpm", UNGUARDED_FILENAME), "utf8")
    .then(text => JSON.parse(text) as unknown).catch(() => null);
  if (raw === null) return [];
  const parsed = UnguardedStoreSchema.safeParse(raw);
  if (!parsed.success) return [];
  return normalize(parsed.data.servers);
}

/** Write the consented-unguarded set (sorted + deduped) atomically. */
export async function writeUnguardedConsent(servers: readonly string[]): Promise<void> {
  await writeJson(UNGUARDED_FILENAME, { servers: normalize(servers) });
}
