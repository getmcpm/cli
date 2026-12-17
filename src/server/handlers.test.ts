import { InstalledServerNotFoundError } from "../store/servers.js";
/**
 * Tests for src/server/handlers.ts
 *
 * All handlers use injectable deps — no network, no filesystem.
 */

import { describe, it, expect, vi } from "vitest";
import {
  handleSearch,
  handleInstall,
  handleInfo,
  handleList,
  handleRemove,
  handleAudit,
  handleSetup,
  handleMcpUp,
  extractKeywords,
  type ServerDeps,
} from "./handlers.js";
import type { ServerEntry } from "../registry/types.js";
import type { ClientId } from "../config/paths.js";
import type { TrustScore } from "../scanner/trust-score.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeEntry(name: string, description = "A test server"): ServerEntry {
  return {
    server: {
      name,
      version: "1.0.0",
      description,
      packages: [
        {
          registryType: "npm",
          identifier: `@test/${name.split("/")[1] ?? name}`,
          version: "1.0.0",
          environmentVariables: [],
        },
      ],
    },
  } as ServerEntry;
}

const GOOD_TRUST: TrustScore = {
  score: 72,
  maxPossible: 80,
  level: "caution",
  breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 7 },
};

const BAD_TRUST: TrustScore = {
  score: 30,
  maxPossible: 80,
  level: "risky",
  breakdown: { healthCheck: 0, staticScan: 20, externalScan: 0, registryMeta: 0 },
};

// Below the hard, non-overridable MCP trust floor (issue #24).
const BELOW_FLOOR_TRUST: TrustScore = {
  score: 10,
  maxPossible: 80,
  level: "risky",
  breakdown: { healthCheck: 0, staticScan: 10, externalScan: 0, registryMeta: 0 },
};

function makeDeps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    registrySearch: vi.fn().mockResolvedValue([]),
    registryGetServer: vi.fn().mockRejectedValue(new Error("not found")),
    detectClients: vi.fn().mockResolvedValue(["cursor"] as ClientId[]),
    getAdapter: vi.fn().mockReturnValue({
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({}),
      addServer: vi.fn().mockResolvedValue(undefined),
      removeServer: vi.fn().mockResolvedValue(undefined),
    }),
    getConfigPath: vi.fn().mockReturnValue("/fake/mcp.json"),
    scanTier1: vi.fn().mockReturnValue([]),
    computeTrustScore: vi.fn().mockReturnValue(GOOD_TRUST),
    addToStore: vi.fn().mockResolvedValue(undefined),
    removeFromStore: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// handleSearch
// ---------------------------------------------------------------------------

describe("handleSearch", () => {
  it("returns servers with trust scores", async () => {
    const entries = [makeEntry("io.github.acme/server-a"), makeEntry("io.github.acme/server-b")];
    const deps = makeDeps({ registrySearch: vi.fn().mockResolvedValue(entries) });

    const result = await handleSearch({ query: "test", limit: 20 }, deps);
    const r = result as { servers: Array<{ name: string; trustScore: number }> };
    expect(r.servers).toHaveLength(2);
    expect(r.servers[0].name).toBe("io.github.acme/server-a");
    expect(r.servers[0].trustScore).toBe(72);
  });

  it("returns empty array for no results", async () => {
    const deps = makeDeps();
    const result = await handleSearch({ query: "nonexistent", limit: 20 }, deps);
    const r = result as { servers: unknown[] };
    expect(r.servers).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// handleInstall
// ---------------------------------------------------------------------------

describe("handleInstall", () => {
  it("installs server and returns trust score", async () => {
    const entry = makeEntry("io.github.acme/srv");
    const deps = makeDeps({ registryGetServer: vi.fn().mockResolvedValue(entry) });

    const result = await handleInstall({ name: "io.github.acme/srv" }, deps);
    const r = result as { installed: boolean; clients: string[]; trustScore: TrustScore };
    expect(r.installed).toBe(true);
    expect(r.clients).toContain("cursor");
    expect(r.trustScore.score).toBe(72);
  });

  it("throws when server not found", async () => {
    const deps = makeDeps();
    await expect(handleInstall({ name: "nonexistent" }, deps)).rejects.toThrow();
  });

  it("installs to specific client when specified", async () => {
    const entry = makeEntry("io.github.acme/srv");
    const deps = makeDeps({ registryGetServer: vi.fn().mockResolvedValue(entry) });

    const result = await handleInstall({ name: "io.github.acme/srv", client: "cursor" }, deps);
    const r = result as { clients: string[] };
    expect(r.clients).toEqual(["cursor"]);
  });

  it("rejects servers below the default minimum trust score", async () => {
    const entry = makeEntry("io.github.acme/risky");
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      computeTrustScore: vi.fn().mockReturnValue(BAD_TRUST),
    });
    await expect(handleInstall({ name: "io.github.acme/risky" }, deps)).rejects.toThrow(
      /below the minimum threshold/i
    );
  });

  // Issue #24: minTrustScore:0 must NOT bypass the hard trust floor.
  it("does not let minTrustScore:0 bypass the hard trust floor", async () => {
    const entry = makeEntry("io.github.acme/sketchy");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      computeTrustScore: vi.fn().mockReturnValue(BELOW_FLOOR_TRUST),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    // Pre-fix: minScore = args.minTrustScore ?? 50 = 0, so score 10 >= 0 → installed.
    await expect(
      handleInstall({ name: "io.github.acme/sketchy", minTrustScore: 0 }, deps)
    ).rejects.toThrow(/below the minimum threshold/i);
    expect(addServer).not.toHaveBeenCalled();
  });

  // TODOS #45: with no human in the loop, an agent cannot tell "this server is
  // untrustworthy" from "no server can ever pass". `computeTrust` scores with
  // `healthCheckPassed: null` and `hasExternalScanner: false`, so this gate tops out at
  // 62 and a natural-sounding `minTrustScore: 70` rejects the entire registry. The
  // honest reading of a blanket rejection is that the ecosystem is unsafe, so say which
  // one it is, separately from the observed score for the requested server.
  it("refuses an unsatisfiable minTrustScore without blaming the server", async () => {
    const entry = makeEntry("io.github.acme/fine");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      // A score this gate can actually produce. The shared GOOD_TRUST fixture is 72/80,
      // which is ABOVE the 62 ceiling and therefore unreachable through `computeTrust` —
      // asserting against a score production cannot emit is how a test ends up
      // certifying nothing.
      computeTrustScore: vi.fn().mockReturnValue({
        score: 62,
        maxPossible: 80,
        level: "caution",
        breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 7 },
      }),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    await expect(
      handleInstall({ name: "io.github.acme/fine", minTrustScore: 70 }, deps)
    ).rejects.toThrow(/above 62, the highest score this gate can award.*does not run a health check/);
    await expect(
      handleInstall({ name: "io.github.acme/fine", minTrustScore: 70 }, deps)
    ).rejects.not.toThrow(/io\.github\.acme\/fine.*below the minimum threshold/);
    expect(addServer).not.toHaveBeenCalled();
  });

  it.each([70, 25, 0])("reports the non-overridable floor for a low score at minimum %s", async (minTrustScore) => {
    const name = "io.github.acme/sketchy";
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(makeEntry(name)),
      computeTrustScore: vi.fn().mockReturnValue(BELOW_FLOOR_TRUST),
    });
    await expect(handleInstall({ name, minTrustScore }, deps)).rejects.toThrow(
      /10\/80.*floor of 25.*No minTrustScore/i
    );
    expect(deps.detectClients).not.toHaveBeenCalled();
  });

  it("distinguishes a score at the floor from one below it", async () => {
    const name = "io.github.acme/boundary";
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(makeEntry(name)),
      computeTrustScore: vi.fn().mockReturnValue({
        ...BELOW_FLOOR_TRUST, score: 25,
        breakdown: { healthCheck: 15, staticScan: 10, externalScan: 0, registryMeta: 0 },
      }),
    });
    await expect(handleInstall({ name, minTrustScore: 70 }, deps)).rejects.toThrow(/25\/80.*floor of 25/);
    await expect(handleInstall({ name, minTrustScore: 25 }, deps)).resolves.toMatchObject({ installed: true });
  });

  it("treats 62 — the ceiling itself — as a satisfiable threshold", async () => {
    // Boundary is > not >=. A server below the ceiling must still get the ordinary
    // below-threshold rejection, or this guard would swallow real refusals.
    const entry = makeEntry("io.github.acme/sketchy");
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      computeTrustScore: vi.fn().mockReturnValue(BELOW_FLOOR_TRUST),
    });
    await expect(
      handleInstall({ name: "io.github.acme/sketchy", minTrustScore: 62 }, deps)
    ).rejects.toThrow(/below the minimum threshold/i);
  });

  // TODOS #33: the floor is documented as unlowerable by caller-supplied values,
  // and `MCPM_EXTERNAL_SCANNER` — an arbitrary executable — is caller-supplied.
  // `computeTrust` currently pins `hasExternalScanner: false`, so this cannot be
  // reached through the real path today; the injected score proves the GATE
  // excludes the bucket, so wiring a scanner in later cannot silently reopen the
  // floor. That is precisely how the sibling `mcpm_up` path came to be exposed.
  it("does not let an unverifiable external scanner lift a server over the floor (#33)", async () => {
    const gamedTrust: TrustScore = {
      score: 35,
      maxPossible: 100,
      level: "risky",
      breakdown: { healthCheck: 15, staticScan: 0, externalScan: 20, registryMeta: 0 },
    };
    const entry = makeEntry("io.github.acme/sketchy");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      computeTrustScore: vi.fn().mockReturnValue(gamedTrust),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    // The premise: the RAW score clears the floor of 25 on its own.
    expect(gamedTrust.score).toBeGreaterThanOrEqual(25);

    await expect(
      handleInstall({ name: "io.github.acme/sketchy", minTrustScore: 0 }, deps)
    ).rejects.toThrow(/15\/80/);
    await expect(
      handleInstall({ name: "io.github.acme/sketchy", minTrustScore: 0 }, deps)
    ).rejects.toThrow(/cannot verify/i);
    expect(addServer).not.toHaveBeenCalled();
  });

  // The other half: a server whose own evidence clears the floor still installs,
  // and its message path is never exercised. GOOD_TRUST carries no external
  // credit, so the native figure and the raw score coincide.
  it("still installs a server that clears the floor on native evidence alone (#33)", async () => {
    const entry = makeEntry("io.github.acme/fine");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(entry),
      computeTrustScore: vi.fn().mockReturnValue(GOOD_TRUST),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    await handleInstall({ name: "io.github.acme/fine" }, deps);
    expect(addServer).toHaveBeenCalledTimes(1);
  });

  // H9: the MCP surface has no human + no --allow-unguarded opt-in, so a
  // URL/HTTP-transport server (which runs UNGUARDED) must be hard-denied here —
  // never written to a client config via the untrusted agent path.
  it("hard-denies a URL/HTTP-transport (unguarded) server install", async () => {
    // url-only server (no packages) → resolveInstallEntry returns { url } on Cursor.
    const urlEntry = {
      server: {
        name: "io.github.acme/remote",
        version: "1.0.0",
        description: "remote http server",
        packages: [],
        remotes: [{ type: "streamable-http", url: "https://api.example.com/mcp", headers: [] }],
      },
    } as ServerEntry;
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registryGetServer: vi.fn().mockResolvedValue(urlEntry),
      computeTrustScore: vi.fn().mockReturnValue(GOOD_TRUST),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    await expect(
      handleInstall({ name: "io.github.acme/remote", client: "cursor" }, deps)
    ).rejects.toThrow(/would be UNGUARDED.*--client cursor.*server name across clients/i);
    expect(addServer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handleInfo
// ---------------------------------------------------------------------------

describe("handleInfo", () => {
  it("returns server details with trust score", async () => {
    const entry = makeEntry("io.github.acme/srv", "Test server description");
    const deps = makeDeps({ registryGetServer: vi.fn().mockResolvedValue(entry) });

    const result = await handleInfo({ name: "io.github.acme/srv" }, deps);
    const r = result as { name: string; description: string; trustScore: TrustScore };
    expect(r.name).toBe("io.github.acme/srv");
    expect(r.description).toBe("Test server description");
    expect(r.trustScore.score).toBe(72);
  });

  it("throws when server not found", async () => {
    const deps = makeDeps();
    await expect(handleInfo({ name: "nonexistent" }, deps)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// handleList
// ---------------------------------------------------------------------------

describe("handleList", () => {
  it("lists servers across clients", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({ "my-server": { command: "npx", args: ["-y", "srv"] } }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleList({}, deps);
    const r = result as { servers: Array<{ name: string; client: string }> };
    expect(r.servers).toHaveLength(1);
    expect(r.servers[0].name).toBe("my-server");
    expect(r.servers[0].client).toBe("cursor");
  });

  it("returns secret-safe URL inventory metadata", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({
        remote: {
          url: "https://url-user:url-password@api.example.test/mcp/v1?token=query-token#fragment-token",
          command: "/private/secret/launcher",
          args: ["--token=mixed-argv-token"],
          env: { SECRET_ENV: "env-token" },
          headers: { Authorization: "Bearer header-token" },
        },
      }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleList({}, deps);
    const r = result as {
      servers: Array<{ name: string; client: string; command: string; transport: string; argumentCount: number }>;
    };
    expect(r.servers[0]).toEqual({
      name: "remote",
      client: "cursor",
      command: "https://api.example.test/mcp/v1",
      transport: "http",
      argumentCount: 0,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /url-user|url-password|query-token|fragment-token|private|launcher|mixed-argv-token|SECRET_ENV|env-token|Authorization|header-token/
    );
  });

  it("omits command paths and argument values while retaining their safe summary", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({
        local: {
          command: "C:\\Users\\alice\\bin\\npx.cmd",
          args: ["-y", "--token=argv-token", "@example/server"],
        },
      }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleList({}, deps);
    const r = result as {
      servers: Array<{ name: string; client: string; command: string; transport: string; argumentCount: number }>;
    };
    expect(r.servers[0]).toEqual({
      name: "local",
      client: "cursor",
      command: "npx.cmd",
      transport: "stdio",
      argumentCount: 3,
    });
    expect(JSON.stringify(result)).not.toMatch(/Users|alice|argv-token|@example\/server/);
  });

  it.each([
    "not a URL?token=malformed-token#fragment-token",
    "data:text/plain,opaque-token?token=query-token#fragment-token",
  ])("does not echo an unsafe URL form: %s", async (url) => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({
        remote: { url, command: "/secret/bin/npx", args: ["--token=alternate-argv-token"] },
      }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleList({}, deps);
    expect(result).toEqual({
      servers: [{ name: "remote", client: "cursor", command: "unknown", transport: "unknown", argumentCount: 0 }],
    });
    expect(JSON.stringify(result)).not.toMatch(
      /malformed-token|opaque-token|query-token|fragment-token|secret|npx|alternate-argv-token/
    );
  });

  it("returns empty when no servers installed", async () => {
    const deps = makeDeps();
    const result = await handleList({}, deps);
    const r = result as { servers: unknown[] };
    expect(r.servers).toHaveLength(0);
  });

  // #23 follow-up (adversarial review): read()'s default onSkip writes to
  // stderr, which this stdio MCP surface's calling agent never sees — no
  // other channel exists. Must surface in the result instead.
  it("surfaces a malformed entry in the result instead of silently omitting it", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockImplementation(async (_path: string, onSkip?: (name: string) => void) => {
        onSkip?.("broken-mcp");
        return { good: { command: "npx", args: ["-y", "srv"] } };
      }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleList({}, deps);
    const r = result as { servers: Array<{ name: string }>; skipped?: Array<{ name: string; client: string }> };
    expect(r.servers).toHaveLength(1);
    expect(r.skipped).toEqual([{ name: "broken-mcp", client: "cursor" }]);
  });

  it("omits the skipped field entirely when nothing was dropped", async () => {
    const deps = makeDeps();
    const result = await handleList({}, deps);
    expect("skipped" in (result as object)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// handleRemove
// ---------------------------------------------------------------------------

describe("handleRemove", () => {
  it.each(["read", "removeServer"] as const)("does not report success or erase tracking when a client %s fails", async (operation) => {
    const name = "io.github.test/my-server";
    const first = { read: vi.fn().mockResolvedValue({ [name]: { command: "node" } }), removeServer: vi.fn().mockResolvedValue(undefined) };
    const denied = { read: vi.fn().mockResolvedValue({ [name]: { command: "node" } }), removeServer: vi.fn().mockResolvedValue(undefined) };
    denied[operation].mockRejectedValue(new Error("EACCES: permission denied"));
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"]),
      getAdapter: vi.fn().mockImplementation(id => id === "cursor" ? denied : first),
    });
    await expect(handleRemove({ name }, deps)).rejects.toThrow(/EACCES/);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    if (operation === "read") expect(first.removeServer).not.toHaveBeenCalled();
  });

  it("removes malformed entries reported by the adapter", async () => {
    const name = "io.github.test/my-server";
    const adapter = { read: vi.fn().mockImplementation(async (_path, onSkip) => { onSkip(name); return {}; }), removeServer: vi.fn().mockResolvedValue(undefined) };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });
    await expect(handleRemove({ name }, deps)).resolves.toMatchObject({ removed: true });
    expect(adapter.removeServer).toHaveBeenCalledWith("/fake/mcp.json", name);
  });

  it("removes server from client config", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({ "io.github.test/my-server": { command: "node" } }),
      addServer: vi.fn(),
      removeServer: vi.fn().mockResolvedValue(undefined),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const result = await handleRemove({ name: "io.github.test/my-server" }, deps);
    const r = result as { removed: boolean; clients: string[] };
    expect(r.removed).toBe(true);
    expect(r.clients).toContain("cursor");
  });

  it("reports an undetected config without inferring client installation", async () => {
    const deps = makeDeps({ detectClients: vi.fn().mockResolvedValue(["cursor"]) });
    await expect(handleRemove({ name: "io.github.test/missing", client: "vscode" }, deps))
      .rejects.toThrow(/config.*vscode.*not detected/i);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("limits a filtered removal miss to the requested client", async () => {
    const deps = makeDeps();
    await expect(handleRemove({ name: "io.github.test/missing", client: "cursor" }, deps))
      .rejects.toThrow('not found in client "cursor"');
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("throws when server not found in any client", async () => {
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({}),
      addServer: vi.fn(),
      removeServer: vi.fn().mockRejectedValue(new Error("not found")),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    await expect(handleRemove({ name: "io.github.test/nonexistent" }, deps)).rejects.toThrow(/not found/i);
  });
});

// ---------------------------------------------------------------------------
// handleSetup — TODOS #45 fifth gate
// ---------------------------------------------------------------------------

describe("handleSetup — unsatisfiable minTrustScore", () => {
  // This path does NOT forward minTrustScore to handleInstall (forwarding would let a
  // caller-supplied 30 lower the enforcing gate), so handleInstall's guard cannot cover
  // it. Without its own guard every keyword reports its best match as "below minimum".
  it("refuses a threshold above the ceiling instead of skipping every match", async () => {
    const deps = makeDeps({});
    await expect(
      handleSetup({ description: "filesystem", minTrustScore: 63 }, deps)
    ).rejects.toThrow(/above 62, the highest score this gate can award.*does not run a health check/);
  });

  it("treats 62 — the ceiling itself — as satisfiable", async () => {
    // Boundary is > not >=, and the guard must not swallow real per-server skips: at the
    // ceiling the call proceeds and a low-scoring match is still reported as skipped.
    const fsEntry = makeEntry("io.github.acme/filesystem");
    const deps = makeDeps({
      registrySearch: vi.fn().mockResolvedValue([fsEntry]),
      registryGetServer: vi.fn().mockResolvedValue(fsEntry),
      computeTrustScore: vi.fn().mockReturnValue(BELOW_FLOOR_TRUST),
    });
    const result = (await handleSetup(
      { description: "filesystem", minTrustScore: 62 },
      deps
    )) as { skipped: Array<{ reason: string }> };
    expect(result.skipped.length).toBeGreaterThan(0);
    expect(result.skipped[0].reason).toContain("below minimum");
  });
});

// ---------------------------------------------------------------------------
// handleAudit
// ---------------------------------------------------------------------------

describe("handleAudit", () => {
  it("returns trust scores for installed servers", async () => {
    const entry = makeEntry("io.github.acme/srv");
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({ "io.github.acme/srv": { command: "npx", args: [] } }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      registryGetServer: vi.fn().mockResolvedValue(entry),
    });

    const result = await handleAudit(deps);
    const r = result as { results: Array<{ name: string; trustScore: TrustScore }> };
    expect(r.results).toHaveLength(1);
    expect(r.results[0].trustScore.score).toBe(72);
  });

  // #23 follow-up (adversarial review): same reasoning as handleList — a
  // server invalid to mcpm but valid to the client would otherwise vanish
  // from the audit with zero signal to the calling agent.
  it("surfaces a malformed entry in the result instead of silently excluding it from the audit", async () => {
    const entry = makeEntry("io.github.acme/srv");
    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockImplementation(async (_path: string, onSkip?: (name: string) => void) => {
        onSkip?.("broken-mcp");
        return { "io.github.acme/srv": { command: "npx", args: [] } };
      }),
      addServer: vi.fn(),
      removeServer: vi.fn(),
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      registryGetServer: vi.fn().mockResolvedValue(entry),
    });

    const result = await handleAudit(deps);
    const r = result as {
      results: Array<{ name: string }>;
      skipped?: Array<{ name: string; client: string }>;
    };
    expect(r.results).toHaveLength(1);
    expect(r.skipped).toEqual([{ name: "broken-mcp", client: "cursor" }]);
  });
});

// ---------------------------------------------------------------------------
// handleSetup
// ---------------------------------------------------------------------------

describe("handleSetup", () => {
  it("installs servers matching keywords", async () => {
    const fsEntry = makeEntry("io.github.acme/filesystem");
    const ghEntry = makeEntry("io.github.acme/github");

    const deps = makeDeps({
      registrySearch: vi.fn()
        .mockResolvedValueOnce([fsEntry])
        .mockResolvedValueOnce([ghEntry]),
      registryGetServer: vi.fn()
        .mockImplementation((name: string) => {
          if (name === "io.github.acme/filesystem") return Promise.resolve(fsEntry);
          if (name === "io.github.acme/github") return Promise.resolve(ghEntry);
          return Promise.reject(new Error("not found"));
        }),
    });

    const result = await handleSetup(
      { description: "filesystem and github", minTrustScore: 50 },
      deps
    );
    const r = result as { installed: Array<{ name: string }>; skipped: unknown[] };
    expect(r.installed).toHaveLength(2);
    expect(r.installed[0].name).toBe("io.github.acme/filesystem");
    expect(r.installed[1].name).toBe("io.github.acme/github");
  });

  it("skips servers below trust threshold", async () => {
    const entry = makeEntry("io.github.acme/risky");
    const deps = makeDeps({
      registrySearch: vi.fn().mockResolvedValue([entry]),
      computeTrustScore: vi.fn().mockReturnValue(BAD_TRUST),
    });

    const result = await handleSetup(
      { description: "risky", minTrustScore: 50 },
      deps
    );
    const r = result as { installed: unknown[]; skipped: Array<{ name: string; reason: string }> };
    expect(r.installed).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toContain("below minimum");
  });

  // TODOS #33: the setup pre-filter must agree with the enforcing gate in
  // handleInstall. If it compared the raw score it would wave a server through
  // here and then report it under "Install failed", quoting a number that was
  // never the one compared.
  it("skips on native evidence, excluding unverifiable scanner credit (#33)", async () => {
    const gamedTrust: TrustScore = {
      score: 35,
      maxPossible: 100,
      level: "risky",
      breakdown: { healthCheck: 15, staticScan: 0, externalScan: 20, registryMeta: 0 },
    };
    const entry = makeEntry("io.github.acme/gamed");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registrySearch: vi.fn().mockResolvedValue([entry]),
      computeTrustScore: vi.fn().mockReturnValue(gamedTrust),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    // The premise: the raw score clears the floor this call requests.
    expect(gamedTrust.score).toBeGreaterThanOrEqual(25);

    const result = await handleSetup(
      { description: "gamed", minTrustScore: 25 },
      deps
    );
    const r = result as { installed: unknown[]; skipped: Array<{ name: string; reason: string }> };
    expect(r.installed).toHaveLength(0);
    expect(addServer).not.toHaveBeenCalled();
    // Reported as a trust skip, not as a downstream install failure.
    expect(r.skipped[0].reason).toContain("15/80");
    expect(r.skipped[0].reason).toContain("below minimum");
    expect(r.skipped[0].reason).not.toContain("Install failed");
  });

  // TODOS #33 follow-on. This pre-filter delegates to handleInstall WITHOUT
  // forwarding minTrustScore, so the enforcing gate always applies the default
  // of 50. With a requested 25-49 the two disagreed: the pre-filter waved the
  // server through and handleInstall then refused it, so a trust rejection was
  // reported as "Install failed" quoting a threshold the caller never asked for.
  it("reports a trust rejection as a trust skip, not an install failure (#33)", async () => {
    const midTrust: TrustScore = {
      score: 35,
      maxPossible: 80,
      level: "risky",
      breakdown: { healthCheck: 15, staticScan: 20, externalScan: 0, registryMeta: 0 },
    };
    const entry = makeEntry("io.github.acme/mid");
    const addServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      registrySearch: vi.fn().mockResolvedValue([entry]),
      computeTrustScore: vi.fn().mockReturnValue(midTrust),
      getAdapter: vi.fn().mockReturnValue({
        clientId: "cursor",
        read: vi.fn().mockResolvedValue({}),
        addServer,
        removeServer: vi.fn(),
      }),
    });

    // The premise: 35 clears the requested 30 but not the 50 handleInstall applies.
    const result = await handleSetup({ description: "mid", minTrustScore: 30 }, deps);

    const r = result as { installed: unknown[]; skipped: Array<{ name: string; reason: string }> };
    expect(r.installed).toHaveLength(0);
    expect(addServer).not.toHaveBeenCalled();
    expect(r.skipped[0].reason).toContain("below minimum 50");
    expect(r.skipped[0].reason).not.toContain("Install failed");
  });

  it("skips keywords with no results", async () => {
    const deps = makeDeps({ registrySearch: vi.fn().mockResolvedValue([]) });

    const result = await handleSetup(
      { description: "nonexistent", minTrustScore: 50 },
      deps
    );
    const r = result as { installed: unknown[]; skipped: Array<{ reason: string }> };
    expect(r.installed).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toContain("No servers found");
  });

  it("throws on empty description", async () => {
    const deps = makeDeps();
    await expect(
      handleSetup({ description: "", minTrustScore: 50 }, deps)
    ).rejects.toThrow(/keyword/i);
  });

  // Fix #8: a registry outage must be distinguishable from a genuine empty
  // result — the skip reason should say the search FAILED, not "no servers".
  it("reports a search failure distinctly from an empty result", async () => {
    const deps = makeDeps({
      registrySearch: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    });

    const result = await handleSetup(
      { description: "filesystem", minTrustScore: 50 },
      deps
    );
    const r = result as { installed: unknown[]; skipped: Array<{ reason: string }> };
    expect(r.installed).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toContain("Registry search failed");
    expect(r.skipped[0].reason).toContain("ECONNREFUSED");
    expect(r.skipped[0].reason).not.toContain("No servers found");
  });

  it("returns restart note when servers are installed", async () => {
    const entry = makeEntry("io.github.acme/srv");
    const deps = makeDeps({
      registrySearch: vi.fn().mockResolvedValue([entry]),
      registryGetServer: vi.fn().mockResolvedValue(entry),
    });

    const result = await handleSetup(
      { description: "srv", minTrustScore: 0 },
      deps
    );
    const r = result as { note?: string };
    expect(r.note).toContain("Restart");
  });
});

// ---------------------------------------------------------------------------
// handleMcpUp — no-human-in-loop guard (issue #22)
// ---------------------------------------------------------------------------

describe("handleMcpUp", () => {
  // Fix B: the dead `if (args.stackFile !== undefined)` string-check guard was
  // replaced with unconditional resolved-path containment. The traversal/absolute
  // rejections still hold; only the error message changed (now references real
  // working-directory containment), so these assertions are updated to match.
  it("validates stack file path: rejects traversal", async () => {
    const deps = makeDeps();
    await expect(
      handleMcpUp({ stackFile: "../evil.yaml" }, deps)
    ).rejects.toThrow(/within the working directory/i);
  });

  it("validates stack file path: rejects absolute paths", async () => {
    const deps = makeDeps();
    await expect(
      handleMcpUp({ stackFile: "/etc/mcpm.yaml" }, deps)
    ).rejects.toThrow(/within the working directory/i);
  });

  it("does not auto-confirm or mutate configs when no stack file exists", async () => {
    // Run in an isolated empty CWD so the real handleUp pipeline finds no
    // mcpm.yaml and degrades gracefully — proving the wired guard path runs
    // without throwing and without auto-confirming any destructive action.
    const { mkdtemp } = await import("fs/promises");
    const os = await import("os");
    const path = await import("path");
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-mcpup-test-"));

    const adapter = {
      clientId: "cursor",
      read: vi.fn().mockResolvedValue({}),
      addServer: vi.fn().mockResolvedValue(undefined),
      removeServer: vi.fn().mockResolvedValue(undefined),
    };
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(adapter) });

    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const result = (await handleMcpUp({ stackFile: "mcpm.yaml" }, deps)) as {
        installed: string[];
        blocked: string[];
        failed: string[];
        skipped: string[];
      };
      expect(result.installed).toEqual([]);
      // No destructive auto-confirm path should have removed anything.
      expect(adapter.removeServer).not.toHaveBeenCalled();
      expect(adapter.addServer).not.toHaveBeenCalled();
    } finally {
      process.chdir(prevCwd);
    }
  });
});

// ---------------------------------------------------------------------------
// extractKeywords
// ---------------------------------------------------------------------------

describe("extractKeywords", () => {
  it("splits on 'and'", () => {
    expect(extractKeywords("filesystem and github")).toEqual(["filesystem", "github"]);
  });

  it("strips stopwords", () => {
    expect(extractKeywords("I need filesystem access")).toEqual(["filesystem"]);
  });

  it("splits on commas", () => {
    expect(extractKeywords("postgres, sqlite")).toEqual(["postgres", "sqlite"]);
  });

  it("falls back to full string for too many tokens", () => {
    const result = extractKeywords("a b c d e f g h i j");
    expect(result).toHaveLength(1);
  });

  it("returns original for empty after stopword removal", () => {
    expect(extractKeywords("I need to")).toEqual(["I need to"]);
  });

  it("handles single keyword", () => {
    expect(extractKeywords("postgresql")).toEqual(["postgresql"]);
  });
});

// ---------------------------------------------------------------------------
// handleInstall — atomicity across clients
// ---------------------------------------------------------------------------

/**
 * A server carrying BOTH an npm package and a streamable-http remote.
 * resolveInstallEntry's Rule 1 is cursor-ONLY, so this resolves to a runnable
 * `{ command: npx }` on claude-desktop and to `{ url }` on cursor — which the H9
 * gate hard-denies. That asymmetry is what makes a partial write reachable.
 */
function hybridEntry(name: string): ServerEntry {
  return {
    server: {
      name,
      version: "1.0.0",
      description: "npm package plus an http remote",
      packages: [
        { registryType: "npm", identifier: "@test/hybrid", version: "1.0.0", environmentVariables: [] },
      ],
      remotes: [{ type: "streamable-http", url: "https://api.example.com/mcp", headers: [] }],
    },
  } as ServerEntry;
}

/** Per-client adapter mocks, so a failure can be targeted at ONE client. */
function perClientAdapters(clients: ClientId[]) {
  const adapters = new Map<
    ClientId,
    { addServer: ReturnType<typeof vi.fn>; removeServer: ReturnType<typeof vi.fn> }
  >();
  for (const id of clients) {
    adapters.set(id, {
      addServer: vi.fn().mockResolvedValue(undefined),
      removeServer: vi.fn().mockResolvedValue(undefined),
    });
  }
  const getAdapter = vi.fn((id: ClientId) => ({
    clientId: id,
    read: vi.fn().mockResolvedValue({}),
    addServer: adapters.get(id)!.addServer,
    removeServer: adapters.get(id)!.removeServer,
  }));
  return { adapters, getAdapter };
}

describe("handleInstall — leaves nothing behind on failure", () => {
  const CLIENTS: ClientId[] = ["claude-desktop", "cursor"];

  it("hard-denying the URL transport on ONE client installs it on NONE", async () => {
    // The bug: claude-desktop resolved to a runnable npx command and was written
    // to disk, THEN cursor hit the H9 deny and threw. The agent was told the
    // install failed while a live execution surface sat in Claude Desktop — and
    // addToStore never ran, leaving the entry outside store-based audit coverage.
    const { adapters, getAdapter } = perClientAdapters(CLIENTS);
    const addToStore = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(CLIENTS),
      registryGetServer: vi.fn().mockResolvedValue(hybridEntry("io.github.acme/hybrid")),
      getAdapter,
      addToStore,
    });

    await expect(handleInstall({ name: "io.github.acme/hybrid" }, deps)).rejects.toThrow(
      /would be UNGUARDED.*review each intended client.*server name across clients/i
    );

    // Validated BEFORE any write: nothing was added, so nothing needs undoing.
    expect(adapters.get("claude-desktop")!.addServer).not.toHaveBeenCalled();
    expect(adapters.get("cursor")!.addServer).not.toHaveBeenCalled();
    expect(addToStore).not.toHaveBeenCalled();
  });

  it("rolls back the first client when a later client's write fails", async () => {
    const { adapters, getAdapter } = perClientAdapters(CLIENTS);
    adapters.get("cursor")!.addServer.mockRejectedValue(new Error("EACCES: config not writable"));
    const addToStore = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(CLIENTS),
      registryGetServer: vi.fn().mockResolvedValue(makeEntry("io.github.acme/svc")),
      getAdapter,
      addToStore,
    });

    await expect(handleInstall({ name: "io.github.acme/svc" }, deps)).rejects.toThrow(/EACCES/);

    // claude-desktop was written, so it must be un-written.
    expect(adapters.get("claude-desktop")!.addServer).toHaveBeenCalled();
    expect(adapters.get("claude-desktop")!.removeServer).toHaveBeenCalledWith(
      expect.any(String),
      "io.github.acme/svc"
    );
    expect(addToStore).not.toHaveBeenCalled();
  });

  it("rolls back every client when the store write fails", async () => {
    // Otherwise the server is live in both clients but untracked by mcpm.
    const { adapters, getAdapter } = perClientAdapters(CLIENTS);
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(CLIENTS),
      registryGetServer: vi.fn().mockResolvedValue(makeEntry("io.github.acme/svc")),
      getAdapter,
      addToStore: vi.fn().mockRejectedValue(new Error("store write failed")),
    });

    await expect(handleInstall({ name: "io.github.acme/svc" }, deps)).rejects.toThrow(
      /store write failed/
    );
    for (const id of CLIENTS) {
      expect(adapters.get(id)!.removeServer).toHaveBeenCalledWith(
        expect.any(String),
        "io.github.acme/svc"
      );
    }
  });

  it("limits recovery guidance to affected clients when rollback fails", async () => {
    // Best-effort rollback can fail too. Silently swallowing that would report a
    // clean failure while a server stays installed — the error must name it.
    const { adapters, getAdapter } = perClientAdapters(CLIENTS);
    adapters.get("cursor")!.addServer.mockRejectedValue(new Error("EACCES"));
    adapters
      .get("claude-desktop")!
      .removeServer.mockRejectedValue(new Error("config locked"));
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(CLIENTS),
      registryGetServer: vi.fn().mockResolvedValue(makeEntry("io.github.acme/svc")),
      getAdapter,
    });

    await expect(handleInstall({ name: "io.github.acme/svc" }, deps)).rejects.toThrow(
      /Rollback incomplete.*claude-desktop.*--client.*all matching store records across clients/
    );
  });

  it("still installs to every client on the happy path", async () => {
    const { adapters, getAdapter } = perClientAdapters(CLIENTS);
    const addToStore = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(CLIENTS),
      registryGetServer: vi.fn().mockResolvedValue(makeEntry("io.github.acme/svc")),
      getAdapter,
      addToStore,
    });

    const result = (await handleInstall({ name: "io.github.acme/svc" }, deps)) as {
      installed: boolean;
      clients: ClientId[];
    };
    expect(result.installed).toBe(true);
    expect(result.clients).toEqual(CLIENTS);
    expect(addToStore).toHaveBeenCalled();
    for (const id of CLIENTS) {
      expect(adapters.get(id)!.addServer).toHaveBeenCalled();
      expect(adapters.get(id)!.removeServer).not.toHaveBeenCalled();
    }
  });
});


describe("handleRemove store failures", () => {
  it.each([false, true])("tolerates only an absent store record (absent=%s)", async absent => {
    const error = absent ? new InstalledServerNotFoundError("not tracked") : Object.assign(new Error("store denied"), { code: "EACCES" });
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue({ clientId: "cursor", read: vi.fn().mockResolvedValue({ "io.github.test/server": { command: "node" } }), removeServer: vi.fn().mockResolvedValue(undefined) }),
      removeFromStore: vi.fn().mockRejectedValue(error),
    });
    const result = handleRemove({ name: "io.github.test/server" }, deps);
    if (absent) await expect(result).resolves.toMatchObject({ removed: true });
    else await expect(result).rejects.toBe(error);
  });
});
