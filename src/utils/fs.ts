/**
 * Shared filesystem utilities.
 */

import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Returns true if the error is an ENOENT (file not found) error.
 */
export function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * Throw if `targetPath` is a symlink. `lstat` does not follow the final component,
 * so this detects a symlinked target before a read or write follows it onto an
 * attacker-chosen path. A missing path (`ENOENT`) is fine — nothing to traverse.
 */
export async function assertNotSymlink(targetPath: string, label = "file"): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write ${label} through a symlink: ${targetPath}`);
  }
}

/**
 * Stage a private, complete file in the destination directory. Own the
 * temporary path only after the exclusive open succeeds.
 */
export async function stageFile(filePath: string, content: string | Buffer): Promise<string> {
  const parent = dirname(filePath);
  // A lone filename can be relative to a directory pinned by the caller's cwd.
  const directory = parent === "." ? parent : await realpath(parent);
  const tmpPath = join(directory, `.mcpm-${randomUUID()}.tmp`);
  const handle = await open(tmpPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf-8");
    } finally {
      await handle.close();
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  return tmpPath;
}

/** Atomically replace a destination, refusing a symlink before staging and renaming. */
export async function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  label = "file"
): Promise<void> {
  await assertNotSymlink(filePath, label);
  const tmpPath = await stageFile(filePath, content);
  try {
    await assertNotSymlink(filePath, label);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** Publish a complete snapshot once. Only an existing destination is a no-op. */
export async function writeFileAtomicIfAbsent(filePath: string, content: string | Buffer): Promise<void> {
  try {
    await lstat(filePath);
    return;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const tmpPath = await stageFile(filePath, content);
  try {
    await link(tmpPath, filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}

/**
 * Read only verified regular-file contents. A missing file returns `null`.
 * A symlink, non-regular file or unverifiable identity is skipped for snapshots
 * and rejected for callers that require a trusted input.
 */
export async function readRegularFileNoFollow(
  filePath: string,
  { throwOnUnsafe = false } = {}
): Promise<Buffer | null> {
  const refuse = (): null => {
    if (throwOnUnsafe) {
      throw new Error(`Refusing to read a symlink, non-regular file or unverified file: ${filePath}`);
    }
    return null;
  };
  let st: BigIntStats;
  try {
    st = await lstat(filePath, { bigint: true });
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (!st.isFile()) return refuse();

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0)
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isEnoent(err)) return null;
    if (code === "ELOOP") return refuse();
    throw err;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile()) return refuse();
    if (!noFollow) {
      // Check the descriptor before reading any bytes. Some filesystems do not
      // expose a usable inode, so there is no safe snapshot on those mounts.
      if (fdStat.ino === 0n || fdStat.ino !== st.ino || fdStat.dev !== st.dev) return refuse();
      const current = await lstat(filePath, { bigint: true }).catch((err: unknown) => {
        if (isEnoent(err)) return null;
        throw err;
      });
      if (!current?.isFile() || current.ino !== fdStat.ino || current.dev !== fdStat.dev) {
        return refuse();
      }
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
