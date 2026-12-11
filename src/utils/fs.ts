/**
 * Shared filesystem utilities.
 */

import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";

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
 * Write `content` to `filePath` atomically and symlink-safely:
 *   1. Refuse a symlinked destination via `lstat`.
 *   2. Unlink any stale `.tmp` (removes a pre-placed `.tmp` symlink without touching its target).
 *   3. Write `.tmp` exclusively (`flag: "wx"`, mode `0o600`) so a raced `.tmp` symlink fails `EEXIST`.
 *   4. Re-check `lstat` on the destination, then atomically `rename` into place.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  label = "file"
): Promise<void> {
  await assertNotSymlink(filePath, label);

  const tmpPath = `${filePath}.tmp`;
  try {
    await unlink(tmpPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  await writeFile(tmpPath, content, {
    encoding: "utf-8",
    mode: 0o600,
    flag: "wx",
  });

  try {
    await assertNotSymlink(filePath, label);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Read a regular file as UTF-8 without following a final-component symlink or
 * blocking on a FIFO. Returns `null` when missing, symlinked, or non-regular.
 */
export async function readRegularFileNoFollow(filePath: string): Promise<string | null> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isEnoent(err) || code === "ELOOP") return null;
    throw err;
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) return null;
    return await handle.readFile({ encoding: "utf-8" });
  } finally {
    await handle.close();
  }
}
