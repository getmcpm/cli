/**
 * .env file parser — reads KEY=VALUE pairs from a file.
 *
 * Supports:
 * - KEY=VALUE pairs (one per line)
 * - # comments (full-line and inline)
 * - Empty lines (skipped)
 * - Quoted values ("value" or 'value')
 * - Malformed lines (skipped with warning)
 *
 * Does NOT support:
 * - Variable interpolation ($VAR or ${VAR})
 * - Multi-line values
 * - Export prefix (export KEY=VALUE)
 */

import { readBoundedBytes, type FileState } from "../config/read-bounded-json.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Valid env var key: starts with letter or underscore, alphanumeric + underscore only. */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Keep dotenv parsing and memory use bounded like other local configuration reads. */
const MAX_ENV_FILE_BYTES = 1024 * 1024;

/** Keys that would pollute Object.prototype if assigned as own properties. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "__defineGetter__", "__defineSetter__"]);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EnvParseResult {
  readonly vars: Readonly<Record<string, string>>;
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Parse a .env file into a key-value record.
 *
 * Returns an empty result if the file does not exist (not an error).
 * Malformed lines are skipped with warnings, never crash.
 */
export async function parseEnvFile(filePath: string): Promise<EnvParseResult> {
  const snapshot = await readBoundedBytes(filePath, MAX_ENV_FILE_BYTES);
  if (snapshot.state === "missing") {
    return { vars: {}, warnings: [] };
  }
  if (snapshot.state !== "present" || snapshot.bytes === undefined) {
    const reason: Partial<Record<FileState, string>> = {
      "symlink-skipped": "the path contains a symlink",
      "not-file": "the path is not a regular file",
      "too-large": `the file exceeds the ${MAX_ENV_FILE_BYTES}-byte limit`,
      unreadable: "a stable regular-file snapshot could not be established",
    };
    throw new Error(`Refusing to read .env input: ${reason[snapshot.state] ?? snapshot.state}`);
  }

  return parseEnvString(snapshot.bytes.toString("utf-8"));
}

/**
 * Parse a .env-formatted string into key-value pairs.
 * Exported for testing without filesystem access.
 */
export function parseEnvString(content: string): EnvParseResult {
  const vars: Record<string, string> = {};
  const warnings: string[] = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) {
      warnings.push(`Line ${lineNum}: skipped malformed line (no = sign)`);
      continue;
    }

    const key = trimmed.slice(0, eqIndex).trim();
    if (key === "") {
      warnings.push(`Line ${lineNum}: skipped line with empty key`);
      continue;
    }

    // Validate key against safe pattern and blocklist (prevents prototype poisoning)
    if (!ENV_KEY_RE.test(key) || UNSAFE_KEYS.has(key)) {
      warnings.push(
        `Line ${lineNum}: skipped invalid key "${key}"`
      );
      continue;
    }

    let value = trimmed.slice(eqIndex + 1).trim();

    // Require space before # for inline comments (dotenv standard)
    if (!value.startsWith('"') && !value.startsWith("'")) {
      const commentIndex = value.indexOf(" #");
      if (commentIndex !== -1) {
        value = value.slice(0, commentIndex).trim();
      }
    }

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    vars[key] = value;
  }

  return { vars, warnings };
}

