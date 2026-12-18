/**
 * Phase 2 tests: `--secrets keychain` placeholder writes for install + up,
 * and the deriveKeychainId helper. Verifies the security invariant that, in
 * keychain mode, no plaintext secret is written into a client config.
 */

import { describe, it, expect, vi } from "vitest";
import { writeFile, mkdtemp, rm } from "fs/promises";
import path from "path";
import os from "os";
import { handleInstall, type InstallDeps } from "../../commands/install.js";
import { handleUp, type UpDeps } from "../../commands/up.js";
import { deriveKeychainId, getSecret, resolveEnvPlaceholders, restoreSecrets, setSecret, setSecretsWithSnapshot } from "../../store/keychain.js";
import { _resetCachedStorePath } from "../../store/index.js";
import { addInstalledServer, getInstalledServers, removeInstalledServerRecord } from "../../store/servers.js";
import { ClaudeDesktopAdapter } from "../../config/adapters/claude-desktop.js";
import type { ClientId } from "../../config/paths.js";
import type { ServerEntry } from "../../registry/types.js";
import type { TrustScore } from "../../scanner/trust-score.js";
import type { ConfigAdapter, McpServerEntry } from "../../config/adapters/index.js";

// ---------------------------------------------------------------------------
// deriveKeychainId
// ---------------------------------------------------------------------------

describe("deriveKeychainId", () => {
  it("produces a slash-free, SAFE_ID-compatible id with a human-readable prefix", () => {
    const id = deriveKeychainId("io.github.owner/repo-mcp");
    expect(id).not.toContain("/");
    expect(id).toMatch(/^[a-zA-Z0-9._-]+$/);
    expect(id).toContain("io.github.owner_repo-mcp");
  });

  it("is deterministic", () => {
    expect(deriveKeychainId("io.github.owner/repo")).toBe(
      deriveKeychainId("io.github.owner/repo")
    );
  });

  it("maps separator-colliding names to DISTINCT ids (CRIT-1 injectivity)", () => {
    expect(deriveKeychainId("a/b")).not.toBe(deriveKeychainId("a_b"));
    expect(deriveKeychainId("io.github.owner/repo")).not.toBe(
      deriveKeychainId("io.github.owner_repo")
    );
  });
});

// ---------------------------------------------------------------------------
// install --secrets keychain
// ---------------------------------------------------------------------------

function installServerEntry(): ServerEntry {
  return {
    server: {
      name: "io.github.test/my-server",
      version: "1.0.0",
      description: "test",
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.0.0",
          environmentVariables: [
            { name: "API_KEY", isSecret: true },
            { name: "REGION", isSecret: false },
          ],
          runtimeArguments: [],
        },
      ],
      remotes: [],
    },
    _meta: {
      "io.modelcontextprotocol.registry/official": {
        status: "active",
        publishedAt: "2024-01-01T00:00:00Z",
        isLatest: true,
      },
    },
  } as ServerEntry;
}

function installAdapter(): ConfigAdapter {
  return {
    clientId: "claude-desktop",
    read: vi.fn().mockResolvedValue({}),
    addServer: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
    setServerDisabled: vi.fn().mockResolvedValue(undefined),
    replaceServer: vi.fn().mockResolvedValue(undefined),
  };
}

function installDeps(adapter: ConfigAdapter, over: Partial<InstallDeps> = {}): InstallDeps {
  return {
    registryClient: { getServer: vi.fn().mockResolvedValue(installServerEntry()) },
    detectClients: vi.fn().mockResolvedValue(["claude-desktop"] as ClientId[]),
    getAdapter: vi.fn().mockReturnValue(adapter),
    getConfigPath: vi.fn().mockReturnValue("/fake/config.json"),
    scanTier1: vi.fn().mockReturnValue([]),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([]),
    computeTrustScore: vi.fn().mockReturnValue({
      score: 82,
      maxPossible: 100,
      level: "safe",
      breakdown: { healthCheck: 15, staticScan: 40, externalScan: 20, registryMeta: 7 },
    } as TrustScore),
    addToStore: vi.fn().mockResolvedValue(undefined),
    removeFromStore: vi.fn().mockResolvedValue(true),
    confirm: vi.fn().mockResolvedValue(true),
    promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "sk-xyz", REGION: "us-east" }),
    output: vi.fn(),
    snapshotSecrets: vi.fn().mockImplementation(async (server: string, keys: readonly string[]) => ({
      server,
      entries: keys.map((key) => ({ key, encryptedValue: null })),
    })),
    restoreSecrets: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function writtenEntry(adapter: ConfigAdapter): McpServerEntry {
  return (adapter.addServer as ReturnType<typeof vi.fn>).mock.calls[0][2] as McpServerEntry;
}

describe("install --secrets keychain", () => {
  const id = deriveKeychainId("io.github.test/my-server");

  it("encrypts secret vars + writes placeholders; non-secrets stay inline", async () => {
    const adapter = installAdapter();
    const setSecrets = vi.fn().mockResolvedValue(undefined);
    const deps = installDeps(adapter, { setSecrets });
    await handleInstall(
      "io.github.test/my-server",
      { client: "claude-desktop", yes: true, secrets: "keychain" },
      deps
    );
    expect(deps.output).toHaveBeenCalledWith(expect.stringContaining("mcpm guard enable --client <id> --server <name>"));

    // Exactly the secret-flagged var is stored (REGION, non-secret, is excluded).
    expect(setSecrets).toHaveBeenCalledWith(id, { API_KEY: "sk-xyz" });

    const entry = writtenEntry(adapter);
    expect(entry.env?.API_KEY).toBe(`mcpm:keychain:${id}/API_KEY`);
    expect(entry.env?.REGION).toBe("us-east");
  });

  it("never writes the plaintext secret into the config in keychain mode", async () => {
    const adapter = installAdapter();
    await handleInstall(
      "io.github.test/my-server",
      { yes: true, secrets: "keychain" },
      installDeps(adapter, { setSecrets: vi.fn().mockResolvedValue(undefined) })
    );
    expect(JSON.stringify(writtenEntry(adapter))).not.toContain("sk-xyz");
  });

  it("plaintext mode (default) writes inline and does not call setSecrets", async () => {
    const adapter = installAdapter();
    const setSecrets = vi.fn();
    await handleInstall(
      "io.github.test/my-server",
      { yes: true },
      installDeps(adapter, { setSecrets })
    );
    expect(writtenEntry(adapter).env?.API_KEY).toBe("sk-xyz");
    expect(setSecrets).not.toHaveBeenCalled();
  });

  it("throws if keychain mode is requested without a setSecrets dep", async () => {
    const adapter = installAdapter();
    await expect(
      handleInstall(
        "io.github.test/my-server",
        { yes: true, secrets: "keychain" },
        installDeps(adapter)
      )
    ).rejects.toThrow(/keychain/i);
  });

  it.each(["new", "overwritten", "later update", "restored"])("coordinates client and encrypted secret rollback (%s)", async (mode) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "mcpm-install-secrets-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("MCPM_DISABLE_OS_KEYCHAIN", "1");
    _resetCachedStorePath();
    try {
      const name = "io.github.test/my-server";
      const file = path.join(home, "desktop.json");
      const first = new ClaudeDesktopAdapter();
      const later = installAdapter();
      const json = mode !== "overwritten";
      if (mode !== "new") await setSecret(id, "API_KEY", "fixture-before");
      vi.mocked(later.addServer).mockImplementation(async () => {
        if (mode !== "restored") await first.addServer(file, "sibling", { command: "keep" });
        if (mode === "later update") await setSecret(id, "API_KEY", "fixture-later");
        throw new Error("later write failed: private fixture detail");
      });
      const deps = installDeps(first, {
        detectClients: async () => ["claude-desktop", "cursor"],
        getAdapter: client => client === "claude-desktop" ? first : later,
        getConfigPath: client => client === "claude-desktop" ? file : path.join(home, "cursor.json"),
        setSecretsWithSnapshot, restoreSecrets: vi.fn(restoreSecrets),
        addToStore: addInstalledServer, removeFromStore: removeInstalledServerRecord,
      });
      const install = handleInstall(name, { yes: true, json, secrets: "keychain" }, deps);
      if (mode === "restored") {
        await expect(install).rejects.toThrow("later write failed");
        expect(await first.read(file)).toEqual({});
        expect(await getSecret(id, "API_KEY")).toBe("fixture-before");
        expect(await getInstalledServers()).toEqual([]);
        return;
      }
      await expect(install).rejects.toThrow(/Rollback incomplete/);
      const entries = await first.read(file);
      expect(entries.sibling.command).toBe("keep");
      expect(entries[name].env?.API_KEY).toBe(`mcpm:keychain:${id}/API_KEY`);
      const resolved = await resolveEnvPlaceholders(entries[name].env!);
      expect(resolved.API_KEY).toBe(mode === "later update" ? "fixture-later" : "sk-xyz");
      expect(deps.restoreSecrets).not.toHaveBeenCalled();
      expect(await getInstalledServers()).toMatchObject([{ name, clients: ["claude-desktop", "cursor"] }]);
      if (json) {
        expect(deps.output).toHaveBeenCalledOnce();
        expect(JSON.parse(vi.mocked(deps.output).mock.calls[0][0])).toEqual({
          name, error: "rollback_incomplete", affectedClients: ["claude-desktop"],
          tracking: "retained", secretRollbackFailed: false, secretRollbackSkipped: true,
        });
      } else {
        await expect(install).rejects.toThrow(/retained.*claude-desktop.*skipped encrypted secret rollback/i);
        await expect(install).rejects.not.toThrow(/API_KEY|fixture-before|sk-xyz|private fixture detail/);
      }
    } finally {
      vi.unstubAllEnvs();
      _resetCachedStorePath();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([false, true])("reports incomplete secret recovery without values (store cleanup failed: %s)", async (failed) => {
    const name = "io.github.test/my-server";
    const deps = installDeps(installAdapter(), {
      setSecrets: vi.fn().mockResolvedValue(undefined),
      addToStore: vi.fn().mockRejectedValue(new Error("private write detail")),
      removeFromStore: failed ? vi.fn().mockRejectedValue(new Error("private store detail")) : async () => false,
      restoreSecrets: vi.fn().mockRejectedValue(new Error("private secret detail sk-xyz")),
    });
    await expect(handleInstall(name, { yes: true, json: true, secrets: "keychain" }, deps))
      .rejects.toThrow(/Rollback incomplete/);
    expect(deps.output).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(deps.output).mock.calls[0][0])).toEqual({
      name, error: "rollback_incomplete", affectedClients: [],
      tracking: failed ? "unknown" : "absent", secretRollbackFailed: true,
    });
  });

  it("restores the prior encrypted secret when the store write fails", async () => {
    const adapter = installAdapter();
    const before = {
      server: id,
      entries: [{ key: "API_KEY", encryptedValue: "old-ciphertext" }],
    };
    const written = {
      server: id,
      entries: [{ key: "API_KEY", encryptedValue: "new-ciphertext" }],
    };
    const snapshotSecrets = vi.fn()
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(written);
    const restoreSecrets = vi.fn().mockResolvedValue(undefined);
    const deps = installDeps(adapter, {
      setSecrets: vi.fn().mockResolvedValue(undefined),
      snapshotSecrets,
      restoreSecrets,
      addToStore: vi.fn().mockRejectedValue(new Error("store unavailable")),
    });

    await expect(handleInstall(
      "io.github.test/my-server",
      { yes: true, secrets: "keychain" },
      deps,
    )).rejects.toThrow("store unavailable");

    expect(restoreSecrets).toHaveBeenCalledWith(before, written);
    expect(adapter.addServer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// up --secrets keychain
// ---------------------------------------------------------------------------

function upServerEntry(name: string, version: string): ServerEntry {
  return {
    server: {
      name,
      version,
      packages: [
        {
          registryType: "npm",
          identifier: `@test/${name.split("/").pop()}`,
          version,
          environmentVariables: [],
        },
      ],
    },
  } as ServerEntry;
}

function upAdapter(): ConfigAdapter {
  return {
    clientId: "claude-desktop",
    read: vi.fn().mockResolvedValue({}),
    addServer: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
    setServerDisabled: vi.fn().mockResolvedValue(undefined),
    replaceServer: vi.fn().mockResolvedValue(undefined),
  };
}

function upDeps(adapter: ConfigAdapter, over: Partial<UpDeps> = {}): UpDeps {
  return {
    detectClients: vi.fn<() => Promise<ClientId[]>>().mockResolvedValue(["claude-desktop"]),
    getAdapter: vi.fn().mockReturnValue(adapter),
    getPath: vi.fn().mockReturnValue("/mock/config.json"),
    getServer: vi
      .fn()
      .mockImplementation((name: string, v?: string) =>
        Promise.resolve(upServerEntry(name, v ?? "1.0.0"))
      ),
    scanTier1: vi.fn().mockReturnValue([]),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([]),
    computeTrustScore: vi.fn().mockReturnValue({
      score: 75,
      maxPossible: 80,
      level: "safe",
      breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 10 },
    } as TrustScore),
    runLock: vi.fn().mockResolvedValue(undefined),
    confirm: vi.fn().mockResolvedValue(true),
    promptEnvVar: vi.fn().mockResolvedValue("prompted-secret"),
    output: vi.fn(),
    ...over,
  };
}

async function writeStackAndLock(stackYaml: string, lockYaml: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-p2-"));
  await writeFile(path.join(dir, "mcpm.yaml"), stackYaml, "utf-8");
  await writeFile(path.join(dir, "mcpm-lock.yaml"), lockYaml, "utf-8");
  return path.join(dir, "mcpm.yaml");
}

// Use an unusual env var name so the host environment can't accidentally supply it.
const stackWithSecret = `
version: "1"
servers:
  io.github.test/server-a:
    version: "^1.0.0"
    env:
      SERVER_A_SECRET:
        secret: true
        required: true
`;

const lockA = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "1.2.0"
    registryType: npm
    packageVersion: "1.2.0"
    identifier: "@test/server-a"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;

describe("up --secrets keychain", () => {
  it("rejects keychain mode under --ci (won't persist secrets on a CI runner)", async () => {
    await expect(
      handleUp({ secrets: "keychain", ci: true }, upDeps(upAdapter()))
    ).rejects.toThrow(/ci/i);
  });

  it("encrypts the secret env var and writes a placeholder into the config", async () => {
    delete process.env.SERVER_A_SECRET;
    const stackPath = await writeStackAndLock(stackWithSecret, lockA);
    const adapter = upAdapter();
    const setSecrets = vi.fn().mockResolvedValue(undefined);
    const deps = upDeps(adapter, { setSecrets });
    await handleUp({ stackFile: stackPath, secrets: "keychain" }, deps);
    expect(deps.output).toHaveBeenCalledWith(expect.stringContaining("mcpm guard enable --client <id> --server <name>"));

    const id = deriveKeychainId("io.github.test/server-a");
    expect(setSecrets).toHaveBeenCalledWith(id, { SERVER_A_SECRET: "prompted-secret" });
    const entry = (adapter.addServer as ReturnType<typeof vi.fn>).mock.calls[0][2] as McpServerEntry;
    expect(entry.env?.SERVER_A_SECRET).toBe(`mcpm:keychain:${id}/SERVER_A_SECRET`);
  });
});
