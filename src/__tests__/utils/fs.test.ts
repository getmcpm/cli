import { describe, it, expect, afterEach, vi } from "vitest";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "path";
import os from "os";
import {
  assertNotSymlink,
  readRegularFileNoFollow,
  writeFileAtomic,
  writeFileAtomicIfAbsent,
} from "../../utils/fs.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, constants: { ...actual.constants } };
});
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
}));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-fs-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("utils/fs symlink-safe helpers", () => {
  it("writeFileAtomic writes content with 0o600 permissions and replaces existing regular files", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "config.json");

    await writeFileAtomic(target, '{"a":1}\n', "test file");
    expect(await readFile(target, "utf-8")).toBe('{"a":1}\n');
    expect((await stat(target)).mode & 0o777).toBe(0o600);

    await writeFileAtomic(target, '{"a":2}\n', "test file");
    expect(await readFile(target, "utf-8")).toBe('{"a":2}\n');
  });

  it("writeFileAtomic refuses destination symlinks and leaves unrelated .tmp files alone", async () => {
    const dir = await makeTempDir();
    const outsideTarget = path.join(dir, "outside.txt");
    await writeFile(outsideTarget, "SECRET", "utf-8");

    const linkedTarget = path.join(dir, "linked.txt");
    await symlink(outsideTarget, linkedTarget);
    await expect(writeFileAtomic(linkedTarget, "CLOBBER", "lock file")).rejects.toThrow(/symlink/i);
    expect(await readFile(outsideTarget, "utf-8")).toBe("SECRET");

    const danglingTarget = path.join(dir, "dangling.txt");
    const nonExistentOutside = path.join(dir, "never-created.txt");
    await symlink(nonExistentOutside, danglingTarget);
    await expect(writeFileAtomic(danglingTarget, "CLOBBER", "lock file")).rejects.toThrow(/symlink/i);
    await expect(readFile(nonExistentOutside, "utf-8")).rejects.toThrow();

    const realTarget = path.join(dir, "real.txt");
    await symlink(outsideTarget, `${realTarget}.tmp`);
    await expect(writeFileAtomic(realTarget, "NEW", "lock file")).resolves.toBeUndefined();
    expect(await readlink(`${realTarget}.tmp`)).toBe(outsideTarget);
    expect(await readFile(outsideTarget, "utf-8")).toBe("SECRET");
    expect(await readFile(realTarget, "utf-8")).toBe("NEW");
  });

  it("lets concurrent writers stage their own complete files", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "config.json");
    const contents = Array.from({ length: 8 }, (_, i) => `${i}`.repeat(65536));

    const results = await Promise.allSettled(contents.map((content) => writeFileAtomic(target, content)));

    expect(results).toEqual(contents.map(() => ({ status: "fulfilled", value: undefined })));
    expect(contents).toContain(await readFile(target, "utf-8"));
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  it("publishes one complete snapshot when concurrent creators race", async () => {
    const dir = await makeTempDir();
    const backup = path.join(dir, "config.json.bak");
    const contents = ["first".repeat(16000), "second".repeat(16000)];

    await Promise.all(contents.map((content) => writeFileAtomicIfAbsent(backup, content)));

    const snapshot = await readFile(backup, "utf-8");
    expect(contents).toContain(snapshot);
    await writeFileAtomicIfAbsent(backup, "later");
    expect(await readFile(backup, "utf-8")).toBe(snapshot);
    expect(await readdir(dir)).toEqual(["config.json.bak"]);
  });

  it("assertNotSymlink allows ENOENT and regular files, and rejects symlinks", async () => {
    const dir = await makeTempDir();
    const missing = path.join(dir, "missing.txt");
    await expect(assertNotSymlink(missing, "lock file")).resolves.toBeUndefined();

    const regular = path.join(dir, "regular.txt");
    await writeFile(regular, "ok", "utf-8");
    await expect(assertNotSymlink(regular, "lock file")).resolves.toBeUndefined();

    const link = path.join(dir, "link.txt");
    await symlink(regular, link);
    await expect(assertNotSymlink(link, "lock file")).rejects.toThrow(/symlink/i);
  });

  it("readRegularFileNoFollow returns null on ENOENT, reads regular files, and refuses symlinks", async () => {
    const dir = await makeTempDir();
    expect(await readRegularFileNoFollow(path.join(dir, "missing.txt"))).toBeNull();

    const regular = path.join(dir, "regular.txt");
    await writeFile(regular, "hello", "utf-8");
    expect(await readRegularFileNoFollow(regular)).toEqual(Buffer.from("hello"));

    const link = path.join(dir, "link.txt");
    await symlink(regular, link);
    await expect(readRegularFileNoFollow(link)).resolves.toBeNull();
  });

  it.skipIf(!constants.O_NOFOLLOW)("rejects a file when the no-follow open refuses it", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "lock.yaml");
    await writeFile(target, "lock contents");
    const open = vi.spyOn(fs, "open").mockRejectedValueOnce(
      Object.assign(new Error("simulated no-follow refusal"), { code: "ELOOP" }),
    );
    try {
      await expect(readRegularFileNoFollow(target, { throwOnUnsafe: true })).rejects.toThrow(/symlink/i);
      expect(Number(open.mock.calls[0]?.[1]) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    } finally {
      open.mockRestore();
    }
  });

  it("verifies the opened file identity when O_NOFOLLOW is unavailable", async () => {
    const dir = await makeTempDir();
    const regular = path.join(dir, "config.json");
    const other = path.join(dir, "other.json");
    await writeFile(regular, "config", "utf-8");
    await writeFile(other, "other", "utf-8");
    const descriptor = Object.getOwnPropertyDescriptor(constants, "O_NOFOLLOW");
    Object.defineProperty(constants, "O_NOFOLLOW", { value: undefined, configurable: true });
    const realOpen = fs.open;
    const open = vi.spyOn(fs, "open");
    try {
      await expect(readRegularFileNoFollow(regular)).resolves.toEqual(Buffer.from("config"));
      const handle = await realOpen(other, "r");
      const read = vi.spyOn(handle, "readFile");
      const close = vi.spyOn(handle, "close");
      open.mockResolvedValueOnce(handle);
      await expect(readRegularFileNoFollow(regular)).resolves.toBeNull();
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    } finally {
      open.mockRestore();
      if (descriptor) Object.defineProperty(constants, "O_NOFOLLOW", descriptor);
      else Reflect.deleteProperty(constants, "O_NOFOLLOW");
    }
  });
});
