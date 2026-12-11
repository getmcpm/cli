import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "fs/promises";
import path from "path";
import os from "os";
import {
  assertNotSymlink,
  readRegularFileNoFollow,
  writeFileAtomic,
} from "../../utils/fs.js";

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

  it("writeFileAtomic refuses existing and dangling symlinks at target and .tmp", async () => {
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
    expect(await readFile(outsideTarget, "utf-8")).toBe("SECRET");
    expect(await readFile(realTarget, "utf-8")).toBe("NEW");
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
    expect(await readRegularFileNoFollow(regular)).toBe("hello");

    const link = path.join(dir, "link.txt");
    await symlink(regular, link);
    await expect(readRegularFileNoFollow(link)).resolves.toBeNull();
  });
});
