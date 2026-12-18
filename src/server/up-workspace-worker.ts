// Run in a child process so the kernel's cwd pins the verified directory for
// every relative filesystem operation, without changing the MCP server's cwd.
import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { basename, dirname, sep } from "node:path";

export type WorkspaceReply =
  | { stack: string | null; lock: string | null }
  | { lock: string | null }
  | { error: string; unsafePath?: true };

class UnsafePathError extends Error {}

function reportError(error: unknown): void {
  process.send?.({
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof UnsafePathError ? { unsafePath: true } : {}),
  } satisfies WorkspaceReply);
}

async function run(stackPath: string, lockPath: string): Promise<void> {
  // The built worker loads the bundled utilities. Node's type stripping lets
  // source tests run the same worker before building dist.
  const source = import.meta.url.endsWith(".ts");
  const [{ isEnoent, writeFileAtomicIfAbsent }, { readBoundedBytes }, { MAX_MANIFEST_BYTES }] =
    source
      ? await Promise.all([
          import(new URL("../utils/fs.ts", import.meta.url).href) as Promise<typeof import("../utils/fs.js")>,
          import(new URL("../config/read-bounded-json.ts", import.meta.url).href) as Promise<typeof import("../config/read-bounded-json.js")>,
          import(new URL("../stack/limits.ts", import.meta.url).href) as Promise<typeof import("../stack/limits.js")>,
        ] as const)
      : await Promise.all([
          import("../utils/fs.js"),
          import("../config/read-bounded-json.js"),
          import("../stack/limits.js"),
        ] as const);
  const directory = dirname(stackPath);
  if (directory !== ".") {
    for (const part of directory.split(sep)) {
      // Open each directory from the verified cwd without following symlinks.
      // Keep its descriptor live until chdir is checked, so its inode cannot
      // be recycled in the interval between opening and checking it.
      const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = constants;
      if (!O_DIRECTORY || !O_NOFOLLOW) {
        throw new UnsafePathError("mcpm_up cannot safely open workspace directories on this platform");
      }
      const handle = await open(part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ELOOP" || error.code === "ENOTDIR") {
          throw new UnsafePathError("stackFile must be within the working directory and use verified directories");
        }
        throw error;
      });
      try {
        const expected = await handle.stat({ bigint: true });
        process.chdir(part);
        const current = await stat(".", { bigint: true });
        if (expected.ino === 0n || current.ino !== expected.ino || current.dev !== expected.dev) {
          throw new UnsafePathError("stackFile directory changed during verification");
        }
      } finally {
        await handle.close();
      }
    }
  }

  const stackName = basename(stackPath);
  const lockName = basename(lockPath);
  for (const [name, label] of [[stackName, "stackFile"], [lockName, "lockFile"]]) {
    const entry = await lstat(name).catch((error: unknown) => {
      if (isEnoent(error)) return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) {
      throw new UnsafePathError(`${label} must not be a symlink and must be within the working directory`);
    }
  }
  const read = async (name: string): Promise<string | null> => {
    const snapshot = await readBoundedBytes(name, MAX_MANIFEST_BYTES);
    if (snapshot.state === "missing") return null;
    if (snapshot.state === "present" && snapshot.bytes !== undefined) {
      return snapshot.bytes.toString("utf-8");
    }
    if (snapshot.state === "too-large") {
      throw new Error(`Refusing to read manifest: ${name} exceeds the ${MAX_MANIFEST_BYTES}-byte limit`);
    }
    throw new UnsafePathError(`Refusing to read manifest ${name}: ${snapshot.state}`);
  };
  const stack = await read(stackName);
  const lock = stack === null ? null : await read(lockName);
  if (stack !== null && lock === null) {
    process.once("message", async (content: string) => {
      try {
        // Another up can publish first. In that case read the winning lock
        // from the same directory and let the caller apply its normal checks.
        await writeFileAtomicIfAbsent(lockName, content);
        process.send?.({ lock: await read(lockName) } satisfies WorkspaceReply);
      } catch (error) {
        reportError(error);
      }
    });
  }
  process.send?.({ stack, lock } satisfies WorkspaceReply);
}

await run(process.argv[2], process.argv[3]).catch(reportError);
