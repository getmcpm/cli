import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "path";
import os from "os";
import { Command } from "commander";
import { handleUp, type UpDeps } from "../../commands/up.js";
import { registerLockCommand } from "../../commands/lock.js";
import type { ClientId } from "../../config/paths.js";
import type { McpServerEntry } from "../../config/adapters/index.js";

vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
}));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-up-backup-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const STACK = `
version: "1"
servers:
  io.github.test/server-a:
    version: "^1.0.0"
`;

const LOCK = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "1.0.0"
    registryType: npm
    packageVersion: "1.0.0"
    identifier: "@test/server-a"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;

function makeUpDeps(configPath: string): UpDeps {
  const adapter = {
    clientId: "cursor" as ClientId,
    read: vi.fn().mockResolvedValue({} as Record<string, McpServerEntry>),
    addServer: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
    setServerDisabled: vi.fn().mockResolvedValue(undefined),
  };
  return {
    detectClients: vi.fn<() => Promise<ClientId[]>>().mockResolvedValue(["cursor"]),
    getAdapter: vi.fn().mockReturnValue(adapter),
    getPath: vi.fn().mockReturnValue(configPath),
    getServer: vi.fn().mockResolvedValue({
      server: {
        name: "io.github.test/server-a",
        version: "1.0.0",
        packages: [{ registryType: "npm", identifier: "@test/server-a", version: "1.0.0", environmentVariables: [] }],
      },
    }),
    scanTier1: vi.fn().mockReturnValue([]),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([]),
    computeTrustScore: vi.fn().mockReturnValue({
      score: 75,
      maxPossible: 80,
      level: "safe",
      breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 10 },
    }),
    runLock: vi.fn().mockResolvedValue(undefined),
    confirm: vi.fn().mockResolvedValue(true),
    promptEnvVar: vi.fn().mockResolvedValue("v"),
    output: vi.fn(),
  };
}

describe("handleUp backupConfigs symlink & write-once safety", () => {
  it("writes a 0o600 .bak snapshot once and preserves an existing .bak across subsequent runs", async () => {
    const dir = await makeTempDir();
    const stackPath = path.join(dir, "mcpm.yaml");
    const lockPath = path.join(dir, "mcpm-lock.yaml");
    const configPath = path.join(dir, "cursor.json");
    await writeFile(stackPath, STACK, "utf-8");
    await writeFile(lockPath, LOCK, "utf-8");
    await writeFile(configPath, '{"initial":true}', "utf-8");

    await handleUp({ stackFile: stackPath }, makeUpDeps(configPath));
    expect(await readFile(`${configPath}.bak`, "utf-8")).toBe('{"initial":true}');
    expect((await stat(`${configPath}.bak`)).mode & 0o777).toBe(0o600);

    await writeFile(configPath, '{"mutated":true}', "utf-8");
    await handleUp({ stackFile: stackPath }, makeUpDeps(configPath));
    expect(await readFile(`${configPath}.bak`, "utf-8")).toBe('{"initial":true}');
  });

  it("reports a failed first snapshot and leaves no partial backup to block a retry", async () => {
    const dir = await makeTempDir();
    const stackPath = path.join(dir, "mcpm.yaml");
    const lockPath = path.join(dir, "mcpm-lock.yaml");
    const configPath = path.join(dir, "cursor.json");
    const backupPath = `${configPath}.bak`;
    const config = '{"original":true}';
    await writeFile(stackPath, STACK, "utf-8");
    await writeFile(lockPath, LOCK, "utf-8");
    await writeFile(configPath, config, "utf-8");

    const diskError = Object.assign(new Error("simulated write failure"), { code: "EIO" });
    const realOpen = fs.open;
    const realWrite = fs.writeFile;
    // Inject a partial write through either a direct write or a staged handle.
    const write = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
      if (file !== backupPath) return realWrite(file, data, options);
      await realWrite(file, config.slice(0, 5), options);
      throw diskError;
    });
    const open = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await realOpen(file, flags, mode);
      if (flags === "wx") {
        const writeContent = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
          await writeContent(config.slice(0, 5));
          throw diskError;
        });
      }
      return handle;
    });
    const deps = makeUpDeps(configPath);
    const adapter = deps.getAdapter("cursor");
    try {
      await expect(handleUp({ stackFile: stackPath }, deps)).rejects.toThrow(
        "Could not back up cursor config: simulated write failure",
      );
      expect((await readdir(dir)).sort()).toEqual(["cursor.json", "mcpm-lock.yaml", "mcpm.yaml"]);
      expect(adapter.addServer).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      open.mockRestore();
    }

    await handleUp({ stackFile: stackPath }, makeUpDeps(configPath));
    expect(await readFile(backupPath, "utf-8")).toBe(config);
  });

  it("refuses to overwrite or create outside targets via a .bak symlink", async () => {
    const dir = await makeTempDir();
    const stackPath = path.join(dir, "mcpm.yaml");
    const lockPath = path.join(dir, "mcpm-lock.yaml");
    const configPath = path.join(dir, "cursor.json");
    const outsideTarget = path.join(dir, "victim.txt");
    await writeFile(stackPath, STACK, "utf-8");
    await writeFile(lockPath, LOCK, "utf-8");
    await writeFile(configPath, '{"secret":true}', "utf-8");
    await writeFile(outsideTarget, "UNTOUCHED", "utf-8");
    await symlink(outsideTarget, `${configPath}.bak`);

    await handleUp({ stackFile: stackPath }, makeUpDeps(configPath));
    expect(await readFile(outsideTarget, "utf-8")).toBe("UNTOUCHED");

    const danglingConfigPath = path.join(dir, "dangling.json");
    const nonExistentOutside = path.join(dir, "created-via-dangling-bak.txt");
    await writeFile(danglingConfigPath, '{"secret":true}', "utf-8");
    await symlink(nonExistentOutside, `${danglingConfigPath}.bak`);

    await handleUp({ stackFile: stackPath }, makeUpDeps(danglingConfigPath));
    await expect(readFile(nonExistentOutside, "utf-8")).rejects.toThrow();
  });

  it("never copies content when configPath itself is a symlink", async () => {
    const dir = await makeTempDir();
    const stackPath = path.join(dir, "mcpm.yaml");
    const lockPath = path.join(dir, "mcpm-lock.yaml");
    const outsideSecret = path.join(dir, "outside-secret.json");
    const configLink = path.join(dir, "cursor.json");
    await writeFile(stackPath, STACK, "utf-8");
    await writeFile(lockPath, LOCK, "utf-8");
    await writeFile(outsideSecret, '{"apiKey":"do-not-copy"}', "utf-8");
    await symlink(outsideSecret, configLink);

    await handleUp({ stackFile: stackPath }, makeUpDeps(configLink));
    await expect(readFile(`${configLink}.bak`, "utf-8")).rejects.toThrow();
  });
});

describe("mcpm lock command symlink safety", () => {
  it("refuses to follow a symlinked mcpm-lock.yaml via writeFileAtomic", async () => {
    const dir = await makeTempDir();
    const stackPath = path.join(dir, "mcpm.yaml");
    const lockPath = path.join(dir, "mcpm-lock.yaml");
    const outsideTarget = path.join(dir, "outside-lock-victim.txt");
    // Empty stack (valid schema) exercises writeLockFile without touching the network.
    await writeFile(stackPath, 'version: "1"\nservers: {}\n', "utf-8");
    await writeFile(outsideTarget, LOCK, "utf-8");
    await symlink(outsideTarget, lockPath);

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("PROCESS_EXIT");
    }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const program = new Command();
      registerLockCommand(program);
      await expect(
        program.parseAsync(["node", "mcpm", "lock", "-f", stackPath]),
      ).rejects.toThrow("PROCESS_EXIT");
      expect(await readFile(outsideTarget, "utf-8")).toBe(LOCK);
      expect(await readlink(lockPath)).toBe(outsideTarget);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Refusing to write lock file through a symlink"));
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
