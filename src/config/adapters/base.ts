/**
 * BaseAdapter — shared read/write logic for all config adapters.
 *
 * Concrete adapters specify the root key used for MCP servers
 * ("mcpServers" for Claude Desktop/Cursor/Windsurf, "servers" for VS Code).
 *
 * All mutations hold a per-config cross-process lock. Writes are atomic: data
 * is written to a unique .tmp sibling file first, then fs.rename() moves it
 * into place.
 */

import { readRegularFileNoFollow, stageFile } from "../../utils/fs.js";
import { readFile, writeFile, rename, mkdir, lstat, unlink } from "fs/promises";
import path from "path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree, type ParseError } from "jsonc-parser";
import type { ClientId } from "../paths.js";
import type { AddServerOptions, ConfigAdapter, McpServerEntry } from "./index.js";
import { sanitizeForTerminal } from "../../guard/sanitize.js";

// #23: read() used to cast `raw[rootKey]` straight to Record<string, McpServerEntry>
// with only an object/array check on the CONTAINER. A per-entry shape mismatch
// from hand-edited or IDE-mangled config — e.g. `args: "bad"` instead of
// `["bad"]` — passed through untouched: downstream code that spreads `args`
// (the guard wrap transform) would iterate the STRING's characters instead of
// array elements. z.looseObject preserves any extra fields a client writes on
// an entry (matches the pre-existing spread-copy behavior for well-formed
// entries); only entries that fail the known-field shapes are dropped.
export const McpServerEntrySchema = z.looseObject({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  disabled: z.boolean().optional(),
});

export type ConfigVersion =
  | { readonly exists: false }
  | {
      readonly exists: true;
      readonly dev: bigint;
      readonly ino: bigint;
      readonly size: bigint;
      readonly mtimeNs: bigint;
      readonly ctimeNs: bigint;
    };

const CONFIG_LOCK_OPTIONS = {
  // Config files may not exist before the first add. With realpath disabled,
  // proper-lockfile locks the path identity via its sibling .lock directory.
  realpath: false,
  retries: { retries: 20, minTimeout: 10, maxTimeout: 200 },
  stale: 5_000,
} as const;

export abstract class BaseAdapter implements ConfigAdapter {
  abstract readonly clientId: ClientId;
  protected abstract readonly rootKey: string;
  protected readonly supportsJsonc: boolean = false;

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Hold the per-config lock across the complete read-modify-write transaction. */
  protected async withConfigLock<T>(configPath: string, operation: () => Promise<T>): Promise<T> {
    const resolvedPath = path.resolve(configPath);
    await mkdir(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });

    // A symlink at either path could redirect the data write or cause two
    // callers to lock different identities while believing they serialized.
    await assertNotSymlink(resolvedPath);
    await assertNotSymlink(`${resolvedPath}.lock`);

    const release = await lockfile.lock(resolvedPath, CONFIG_LOCK_OPTIONS);
    try {
      return await operation();
    } finally {
      try {
        await release();
      } catch {
        // Cleanup must not turn a committed write into a failed install or hide the original error.
        process.stderr.write(`mcpm: could not release the ${this.clientId} config lock. Subsequent writes may be delayed.\n`);
      }
    }
  }

  private async readForUpdate(configPath: string): Promise<{
    raw: Record<string, unknown>;
    version: ConfigVersion;
  }> {
    const before = await configVersion(configPath);
    const raw = await this.readRaw(configPath);
    const after = await configVersion(configPath);
    if (!isDeepStrictEqual(before, after)) {
      throw concurrentConfigChange(this.clientId);
    }
    return { raw, version: after };
  }

  private async assertConfigVersion(configPath: string, expected: ConfigVersion): Promise<void> {
    if (!isDeepStrictEqual(await configVersion(configPath), expected)) {
      throw concurrentConfigChange(this.clientId);
    }
  }

  private assertExpectedEntry(servers: Record<string, unknown>, name: string, expected: unknown): void {
    // Match read()'s logical view, including JSONC, or the raw entry from onSkip.
    const current = Object.hasOwn(servers, name) ? servers[name] : undefined;
    const parsed = McpServerEntrySchema.safeParse(current);
    if (!isDeepStrictEqual(parsed.success ? parsed.data : current, expected)) {
      throw concurrentConfigChange(this.clientId);
    }
  }

  protected prepareAddEntry(
    _raw: Record<string, unknown>,
    _name: string,
    entry: McpServerEntry,
    _options?: { force?: boolean },
  ): McpServerEntry {
    return entry;
  }

  protected prepareReplacementEntry(
    _raw: Record<string, unknown>,
    _name: string,
    entry: McpServerEntry,
  ): McpServerEntry {
    return entry;
  }

  /**
   * Read the raw config file as a parsed object.
   * Returns an empty object `{}` when the file does not exist (ENOENT).
   * Re-throws for all other errors (EACCES, malformed JSON, etc.).
   */
  protected async readRaw(configPath: string, requireExisting = false): Promise<Record<string, unknown>> {
    // #26: refuse to traverse a symlinked config path. We check before the
    // read so an attacker who points <config> at a sensitive file can neither
    // have its bytes echoed into the .bak nor have our write land on the
    // target. lstat does not follow the final symlink.
    await assertNotSymlink(configPath);

    let raw: string;
    try {
      raw = await readFile(configPath, "utf-8");
    } catch (err) {
      if (!requireExisting && isEnoent(err)) {
        return {};
      }
      throw err;
    }

    // Empty files are treated as empty configs (common when an IDE creates
    // the file but hasn't written content yet).
    if (raw.trim() === "") {
      return {};
    }

    const config = this.parseConfig(raw);
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      throw new SyntaxError(`Invalid ${this.clientId} configuration; expected an object.`);
    }
    const servers = config[this.rootKey];
    if (servers !== undefined && (servers === null || typeof servers !== "object" || Array.isArray(servers))) {
      throw new SyntaxError(`Invalid ${this.clientId} server map; expected an object.`);
    }
    return config;
  }

  private parseConfig(raw: string): Record<string, unknown> {
    if (!this.supportsJsonc) return JSON.parse(raw) as Record<string, unknown>;
    const errors: ParseError[] = [];
    const tree = parseTree(raw, errors, { allowTrailingComma: true, allowEmptyContent: true });
    if (errors.length || (tree && tree.type !== "object")) {
      throw new SyntaxError("Invalid VS Code JSONC configuration");
    }
    const roots = tree?.children?.filter(p => p.children?.[0]?.value === this.rootKey) ?? [];
    const servers = roots[0]?.children?.[1];
    const names = servers?.type === "object" ? servers.children?.map(p => p.children?.[0]?.value) ?? [] : [];
    // The editor selects the first path, while value parsing selects the last.
    if (roots.length > 1 || new Set(names).size !== names.length) {
      throw new SyntaxError("Ambiguous duplicate VS Code server configuration");
    }
    // getNodeValue keeps __proto__ as an own key; parse() uses ordinary assignment.
    return tree ? getNodeValue(tree) as Record<string, unknown> : {};
  }

  /**
   * Write `data` via a unique .tmp sibling and return the staged text and file identity.
   *
   * Backup (#25): the .bak preserves valid UTF-8 text, including formatting,
   * key order and JSONC comments. Invalid byte sequences can be replaced
   * during decoding. An existing .bak is never overwritten here.
   *
   * Symlink safety (#26): all sibling writes are exclusive (flag "wx" =
   * O_CREAT|O_EXCL), mirroring the idiom in src/guard/pins.ts &
   * src/guard/policy.ts. O_EXCL refuses to open through a pre-placed
   * symlink (fails EEXIST even for a dangling link), so an attacker who
   * pre-creates `<config>.bak`/`.tmp` as a symlink to a sensitive file
   * cannot redirect mcpm's write onto the link target. We also lstat the
   * config path itself and refuse to write through a symlinked config.
   *
   * Creates parent directories if they do not exist.
   */
  protected async writeAtomic(
    configPath: string,
    data: Record<string, unknown>,
    serverName: string,
    expectedVersion: ConfigVersion,
  ): Promise<{ content: string; staged: ConfigVersion }> {
    const dir = path.dirname(configPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    // #26: refuse to write through a symlinked config path. lstat does not
    // follow the final symlink, so we can detect it before the rename lands.
    // (readRaw already enforces this on the read path; repeated here as
    // defense-in-depth for any caller reaching writeAtomic directly.)
    await assertNotSymlink(configPath);
    await this.assertConfigVersion(configPath, expectedVersion);

    // #25: back up the original UTF-8 text once. Skip if the config
    // does not exist yet, and never clobber an existing .bak. The exclusive
    // "wx" flag (#26) means a concurrent/ pre-placed .bak symlink fails with
    // EEXIST rather than redirecting the write.
    let original: string | null = null;
    try {
      original = await readFile(configPath, "utf-8");
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    let content = JSON.stringify(data, null, 2);
    if (this.supportsJsonc && original?.trim()) {
      this.parseConfig(original);
      const servers = data[this.rootKey] as Record<string, McpServerEntry>;
      if (Object.prototype.hasOwnProperty.call(servers, serverName)) {
        content = applyEdits(original, modify(original, [this.rootKey, serverName], servers[serverName], {}));
      } else {
        const tree = parseTree(original, [], { allowTrailingComma: true });
        const property = tree && findNodeAtLocation(tree, [this.rootKey, serverName])?.parent;
        if (!property) throw new Error("VS Code server configuration changed before removal");
        const edits = [{ offset: property.offset, length: property.length, content: "" }];
        // Remove only the property/comma, keeping neighboring user comments.
        const scanner = createScanner(original, true);
        scanner.setPosition(property.offset + property.length);
        scanner.scan();
        if (original[scanner.getTokenOffset()] === ",") {
          edits.push({ offset: scanner.getTokenOffset(), length: scanner.getTokenLength(), content: "" });
        }
        content = applyEdits(original, edits);
      }
    }
    // Bind the parsed snapshot to the exact file identity whose bytes were
    // just used for backup/JSONC preservation before producing side effects.
    await this.assertConfigVersion(configPath, expectedVersion);
    if (original !== null) {
      try {
        await writeFile(`${configPath}.bak`, original, {
          encoding: "utf-8",
          mode: 0o600,
          flag: "wx",
        });
      } catch (err) {
        // EEXIST = a .bak is already present: write-once, leave it intact.
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }

    const staged = await this.commitBytes(configPath, content, expectedVersion);
    return { content, staged };
  }

  private async commitBytes(configPath: string, content: string | Buffer, expectedVersion: ConfigVersion): Promise<ConfigVersion> {
    // #26: each writer owns an unguessable, exclusively-created staging path.
    // No writer unlinks or renames another operation's staged bytes.
    const tmpPath = await stageFile(configPath, content);
    try {
      const staged = await configVersion(tmpPath);
      // An editor that does not participate in mcpm's lock must still not be
      // overwritten from a stale snapshot. Revalidate immediately before the
      // atomic commit and refuse the write if identity, size, or times changed.
      await this.assertConfigVersion(configPath, expectedVersion);
      await rename(tmpPath, configPath);
      return staged;
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // ConfigAdapter implementation
  // ---------------------------------------------------------------------------

  async read(
    configPath: string,
    // #23 follow-up (adversarial review): a bare stderr write is invisible to
    // callers that build a STRUCTURED report over the skip (guard/orchestrator.ts's
    // `skipped` list, commands/doctor.ts's DoctorIssue) and un-mockable from the
    // ~15 call sites, incl. two inside the MCP server surface (server/handlers.ts).
    // Injectable — same seam as scanner/tier2.ts's onWarn — so a caller can route
    // the skip into its own reporting instead of (or in addition to) stderr.
    // Default preserves the original stderr-warning behavior for every caller
    // that doesn't opt in.
    // #59 closed the remaining unwired callers: diff (a dropped entry was
    // reported "missing"), export (silently absent from a stack file the user
    // keeps), import (silently absent from the pick-list), list (silently
    // absent from the inventory, incl. `--json`), sync/doctor's drift model (a
    // client that HAS the server was reported as lacking it), update (the
    // force re-write discarded the entry's env block), and up --strict (left
    // behind while reporting a clean reconciliation). guard/cli.ts's two sites
    // pass a NO-OP on purpose — the orchestrator names the same entry in the
    // same invocation, so the default would print it twice; see there.
    // #23 follow-up (adversarial review): name is config-supplied (attacker-
    // controllable) and reaches the real terminal via this default — sanitize
    // it the same way doctor.ts/guard's cli.ts already do for this class of
    // value, so a name like `srv\x1b]0;evil\x07` can't inject terminal escapes.
    // #59: the RAW entry is passed alongside the name. A caller that is about
    // to OVERWRITE this entry needs to know what it would discard, and the
    // validated map cannot tell it — the entry is not in there. Deliberately
    // `unknown`: it failed validation, so a consumer must narrow whatever
    // single field it needs and must not spread it.
    onSkip: (name: string, raw: unknown) => void = (name) =>
      process.stderr.write(
        `mcpm: skipping malformed server entry "${sanitizeForTerminal(name)}" in ${configPath} ` +
          `(${this.clientId}): does not match the expected shape.\n`,
      ),
    options: { requireExisting?: boolean } = {},
  ): Promise<Record<string, McpServerEntry>> {
    const raw = await this.readRaw(configPath, options.requireExisting);
    const servers = raw[this.rootKey];
    if (servers == null || typeof servers !== "object" || Array.isArray(servers)) {
      return {};
    }
    // #65: NOT an object literal. `name` is config-supplied, and plain
    // assignment of the key `__proto__` invokes Object.prototype's inherited
    // setter instead of creating an own property — so a WELL-FORMED entry with
    // that name vanished from every consumer of this map (`list`, `export`,
    // `sync`, `diff`, the drift model) while `onSkip` stayed silent, because
    // nothing about it is malformed. It also made the entry the map's
    // PROTOTYPE, so `"command" in servers` read true and `servers.command`
    // returned the entry's command string typed as an McpServerEntry. Every
    // client mcpm writes for iterates its own config with Object.entries, so
    // such a server really does launch: mcpm has to see what the client sees.
    // A null prototype makes the assignment an ordinary own-property write.
    const out: Record<string, McpServerEntry> = Object.create(null);
    for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
      const parsed = McpServerEntrySchema.safeParse(entry);
      if (parsed.success) {
        out[name] = parsed.data;
      } else {
        // #23: skip rather than propagate a malformed entry — better an
        // absent server than one silently corrupting a downstream transform
        // (e.g. spreading a string `args` char-by-char in guard/wrap.ts).
        onSkip(name, entry);
      }
    }
    return out;
  }

  async addServer(
    configPath: string,
    name: string,
    entry: McpServerEntry,
    options?: AddServerOptions
  ): Promise<void> {
    await this.withConfigLock(configPath, async () => {
      // readRaw returns {} for ENOENT and re-throws all other errors,
      // so we can call it directly here.
      const { raw, version } = await this.readForUpdate(configPath);

      const existing = (raw[this.rootKey] ?? {}) as Record<string, McpServerEntry>;

      if (options && Object.hasOwn(options, "expected")) {
        this.assertExpectedEntry(existing, name, options.expected);
      }

      if (Object.prototype.hasOwnProperty.call(existing, name) && !options?.force) {
        throw new Error(
          `Server "${name}" already exists in ${this.clientId} config. mcpm_install and mcpm_setup cannot overwrite it. ` +
          `Review the existing entry first. Replacement requires a separately authorized CLI operation: ` +
          `mcpm install <name> --client ${this.clientId} --force.`
        );
      }

      const prepared = this.prepareAddEntry(raw, name, entry, options);
      // Immutable update — never mutate existing or entry.
      const updatedServers: Record<string, McpServerEntry> = {
        ...existing,
        [name]: { ...prepared },
      };

      const updated: Record<string, unknown> = {
        ...raw,
        [this.rootKey]: updatedServers,
      };

      // The version check in writeAtomic binds these bytes to the locked read.
      const before = options?.onCommit ? await readRegularFileNoFollow(configPath, { throwOnUnsafe: true }) : null;
      const { content, staged } = await this.writeAtomic(configPath, updated, name, version);
      if (options?.onCommit) {
        const committed = await configVersion(configPath);
        // Rename can change ctime. Keep the post-rename ctime for subsequent rollback checks.
        if (!staged.exists || !committed.exists || staged.ino === 0n ||
            staged.dev !== committed.dev || staged.ino !== committed.ino ||
            staged.size !== committed.size || staged.mtimeNs !== committed.mtimeNs) {
          throw concurrentConfigChange(this.clientId);
        }
        options.onCommit(() => this.withConfigLock(configPath, async () => {
          const current = await readRegularFileNoFollow(configPath, { throwOnUnsafe: true });
          if (isDeepStrictEqual(current, before)) return;
          if (!current?.equals(Buffer.from(content))) throw concurrentConfigChange(this.clientId);
          if (before === null) {
            await this.assertConfigVersion(configPath, committed);
            await unlink(configPath);
          } else {
            await this.commitBytes(configPath, before, committed);
          }
        }));
      }
    });
  }

  async removeServer(configPath: string, name: string): Promise<void> {
    await this.withConfigLock(configPath, async () => {
      const { raw, version } = await this.readForUpdate(configPath);
      const existing = (raw[this.rootKey] ?? {}) as Record<string, McpServerEntry>;

      if (!Object.prototype.hasOwnProperty.call(existing, name)) {
        throw new Error(
          `Server "${name}" not found in ${this.clientId} config.`
        );
      }

      // Build a new servers object without the removed key.
      const { [name]: _removed, ...remaining } = existing;

      const updated: Record<string, unknown> = {
        ...raw,
        [this.rootKey]: remaining,
      };

      await this.writeAtomic(configPath, updated, name, version);
    });
  }

  async setServerDisabled(configPath: string, name: string, disabled: boolean): Promise<void> {
    await this.withConfigLock(configPath, async () => {
      const { raw, version } = await this.readForUpdate(configPath);
      const existing = (raw[this.rootKey] ?? {}) as Record<string, unknown>;

      if (!Object.prototype.hasOwnProperty.call(existing, name)) {
        throw new Error(
          `Server "${name}" not found in ${this.clientId} config.`
        );
      }

      // #23 follow-up (adversarial review): this used to spread `existing[name]`
      // unconditionally. For a raw entry that is not a plain object (e.g. a bare
      // string — the exact shape read() now drops elsewhere in this class), the
      // object spread iterates its characters ({"0":"a","1":"b",...}), silently
      // corrupting the entry — the same class of bug #23 exists to prevent, one
      // level up. Fail loudly instead: this can't be safely merged/toggled.
      const rawEntry = existing[name];
      if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        throw new Error(
          `Server "${name}" in ${this.clientId} config is not a valid object — cannot toggle. ` +
            `Repair this client's entry by hand. If removal is necessary, scope mcpm remove to --client ${this.clientId}. ` +
            "Even scoped removal clears all matching store records across clients.",
        );
      }

      const entry: McpServerEntry = { ...(rawEntry as McpServerEntry) };
      if (disabled) {
        entry.disabled = true;
      } else {
        delete entry.disabled;
      }

      // Sibling entries are passed through unchanged (same as before this
      // guard was added) — only the entry actually being toggled (`entry`,
      // just validated above) is shape-checked.
      const updatedServers: Record<string, McpServerEntry> = {
        ...(existing as Record<string, McpServerEntry>),
        [name]: entry,
      };

      const updated: Record<string, unknown> = {
        ...raw,
        [this.rootKey]: updatedServers,
      };

      await this.writeAtomic(configPath, updated, name, version);
    });
  }

  async replaceServer(configPath: string, name: string, entry: McpServerEntry, expected?: McpServerEntry): Promise<void> {
    await this.withConfigLock(configPath, async () => {
      const { raw, version } = await this.readForUpdate(configPath);
      const existing = (raw[this.rootKey] ?? {}) as Record<string, McpServerEntry>;

      if (!Object.prototype.hasOwnProperty.call(existing, name)) {
        throw new Error(`Server "${name}" not found in ${this.clientId} config.`);
      }

      if (expected !== undefined) this.assertExpectedEntry(existing, name, expected);
      const prepared = this.prepareReplacementEntry(raw, name, entry);
      const updatedServers: Record<string, McpServerEntry> = {
        ...existing,
        [name]: { ...prepared },
      };

      const updated: Record<string, unknown> = {
        ...raw,
        [this.rootKey]: updatedServers,
      };

      await this.writeAtomic(configPath, updated, name, version);

      // Guard uses replaceServer for wrapper enable/disable. Do not report a
      // successful transformation unless the committed target is still exact.
      const committed = await this.readRaw(configPath, true);
      const committedServers = (committed[this.rootKey] ?? {}) as Record<string, unknown>;
      // Match the JSONC reader's null prototypes, including nested objects.
      const persistedEntry = this.parseConfig(JSON.stringify(prepared));
      if (!Object.prototype.hasOwnProperty.call(committedServers, name) ||
          !isDeepStrictEqual(committedServers[name], persistedEntry)) {
        throw new Error(
          `Server "${name}" in ${this.clientId} config changed before the replacement could be verified.`,
        );
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * #26: throw if `targetPath` is a symlink. A missing path (ENOENT) is fine —
 * there is nothing to traverse. lstat does not follow the final component, so
 * this detects a symlinked config/.tmp/.bak before any read or write follows
 * it onto an attacker-chosen target.
 */
async function assertNotSymlink(targetPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write config through a symlink: ${targetPath}`);
  }
}

async function configVersion(targetPath: string): Promise<ConfigVersion> {
  try {
    const st = await lstat(targetPath, { bigint: true });
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write config through a symlink: ${targetPath}`);
    }
    return {
      exists: true,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (err) {
    if (isEnoent(err)) return { exists: false };
    throw err;
  }
}

function concurrentConfigChange(clientId: ClientId): Error {
  return new Error(
    `${clientId} configuration changed during the update; refusing to overwrite concurrent edits. Retry the operation.`,
  );
}
