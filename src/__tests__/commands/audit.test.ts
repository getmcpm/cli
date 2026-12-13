/**
 * Tests for src/commands/audit.ts — written FIRST per TDD (Red → Green → Refactor).
 *
 * Strategy:
 * - All external deps (store, registry, scanner) are injected as mocks.
 * - Check registered help and test the handler directly.
 * - Cover: 0 servers, safe/caution/risky mix, registry unavailable, --json, exit codes,
 *   Tier 2 available vs not, --fix behavior.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Command } from "commander";
import type { InstalledServer } from "../../store/servers.js";
import type { ServerEntry } from "../../registry/types.js";
import type { Finding } from "../../scanner/tier1.js";
import type { TrustScore } from "../../scanner/trust-score.js";
import type { ClientId } from "../../config/paths.js";
import { CLEAN_PENDING_LABEL } from "../../utils/format-trust.js";
import {
  NetworkError,
  NotFoundError,
  RegistryError,
  ValidationError,
} from "../../registry/errors.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeInstalledServer(overrides: Partial<InstalledServer> = {}): InstalledServer {
  return {
    name: "io.github.test/server-a",
    version: "1.0.0",
    clients: ["claude-desktop"],
    installedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeServerEntry(name: string, version = "1.0.0"): ServerEntry {
  return {
    server: {
      name,
      description: "A test server",
      version,
      repository: { url: "https://github.com/test/server" },
      packages: [
        {
          registryType: "npm",
          identifier: "@test/server",
          version,
          transport: { type: "stdio" },
          environmentVariables: [],
        },
      ],
      remotes: [],
    },
    _meta: {
      "io.modelcontextprotocol.registry/official": {
        status: "active",
        publishedAt: "2026-01-01T00:00:00Z",
        isLatest: true,
      },
    },
  } as ServerEntry;
}

function makeTrustScore(
  level: "safe" | "caution" | "risky",
  score = 75,
  // 15 is the score for an UNRUN health check, which is what every audit produces —
  // `handleAudit` always scores with `healthCheckPassed: null`. Defaulted so every
  // existing call site keeps its meaning; pass 30 for the ran-and-passed case.
  healthCheck = 15,
  // 10 means the credited external scanner FOUND things worth 10 points of deductions —
  // so the server is not clean, whatever band it lands in. Pass 20 for a clean scan.
  externalScan = 10
): TrustScore {
  return {
    score,
    maxPossible: 100,
    level,
    breakdown: {
      healthCheck,
      staticScan: 40,
      externalScan,
      registryMeta: 10,
    },
  };
}

// ---------------------------------------------------------------------------
// Deps interface (mirrors the handler's injectable deps)
// ---------------------------------------------------------------------------

interface AuditDeps {
  getInstalledServers: () => Promise<InstalledServer[]>;
  getServer: (name: string) => Promise<ServerEntry>;
  scanTier1: (entry: ServerEntry) => Finding[];
  checkScannerAvailable: () => Promise<boolean>;
  scanTier2: (name: string) => Promise<Finding[]>;
  computeTrustScore: (input: {
    findings: Finding[];
    healthCheckPassed: boolean | null;
    hasExternalScanner: boolean;
    registryMeta: Record<string, unknown>;
  }) => TrustScore;
  output: (text: string) => void;
  getAdapter: (clientId: ClientId) => { removeServer: (configPath: string, name: string) => Promise<void> };
  getConfigPath: (clientId: ClientId) => string;
  removeFromStore: (name: string) => Promise<void>;
  confirm: (message: string) => Promise<boolean>;
}

function makeDeps(overrides: Partial<AuditDeps> = {}): AuditDeps {
  return {
    getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
    getServer: vi.fn().mockResolvedValue(makeServerEntry("io.github.test/server-a")),
    scanTier1: vi.fn().mockReturnValue([]),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([]),
    computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("safe")),
    output: vi.fn(),
    getAdapter: vi.fn().mockReturnValue({ removeServer: vi.fn().mockResolvedValue(undefined) }),
    getConfigPath: vi.fn().mockReturnValue("/tmp/config.json"),
    removeFromStore: vi.fn().mockResolvedValue(undefined),
    confirm: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Import the handler
// ---------------------------------------------------------------------------

import { handleAudit, registerAuditCommand } from "../../commands/audit.js";
import type { AuditOptions } from "../../commands/audit.js";

it("warns that report mode can still run a configured external scanner", () => {
  const program = new Command();
  registerAuditCommand(program);
  const help = program.commands[0].helpInformation().replace(/\s+/g, " ");
  expect(help).toMatch(/--report-json .*MCPM_EXTERNAL_SCANNER.*can run/);
  expect(help).not.toContain("(read-only)");
});

// ---------------------------------------------------------------------------
// No servers installed
// ---------------------------------------------------------------------------

describe("handleAudit — no servers installed", () => {
  it("outputs a helpful message when no servers are installed", async () => {
    const deps = makeDeps({ getInstalledServers: vi.fn().mockResolvedValue([]) });
    const lines: string[] = [];
    await handleAudit({}, { ...deps, output: (t) => lines.push(t) });
    expect(lines.join("\n")).toMatch(/no servers recorded in the mcpm store/i);
  });

  it("does not call getServer when no servers are installed", async () => {
    const deps = makeDeps({ getInstalledServers: vi.fn().mockResolvedValue([]) });
    await handleAudit({}, deps);
    expect(deps.getServer).not.toHaveBeenCalled();
  });

  it("does not call scanTier1 when no servers are installed", async () => {
    const deps = makeDeps({ getInstalledServers: vi.fn().mockResolvedValue([]) });
    await handleAudit({}, deps);
    expect(deps.scanTier1).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Basic scanning with one server
// ---------------------------------------------------------------------------

describe("handleAudit — single server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls getInstalledServers to get the list", async () => {
    const deps = makeDeps();
    await handleAudit({}, deps);
    expect(deps.getInstalledServers).toHaveBeenCalledOnce();
  });

  it("calls getServer for each installed server", async () => {
    const deps = makeDeps();
    await handleAudit({}, deps);
    expect(deps.getServer).toHaveBeenCalledWith("io.github.test/server-a");
  });

  it("calls scanTier1 with the fetched server entry", async () => {
    const entry = makeServerEntry("io.github.test/server-a");
    const deps = makeDeps({ getServer: vi.fn().mockResolvedValue(entry) });
    await handleAudit({}, deps);
    expect(deps.scanTier1).toHaveBeenCalledWith(entry);
  });

  it("checks scanner availability exactly once (not per server)", async () => {
    const servers = [makeInstalledServer(), makeInstalledServer({ name: "io.github.test/server-b" })];
    const deps = makeDeps({ getInstalledServers: vi.fn().mockResolvedValue(servers) });
    await handleAudit({}, deps);
    expect(deps.checkScannerAvailable).toHaveBeenCalledOnce();
  });

  it("calls computeTrustScore with healthCheckPassed = null", async () => {
    const deps = makeDeps();
    await handleAudit({}, deps);
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({ healthCheckPassed: null })
    );
  });

  it("outputs a table containing server name, score, level, and findings columns", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({}, deps);
    const out = lines.join("\n");
    expect(out).toMatch(/server/i);
    expect(out).toMatch(/score/i);
    expect(out).toMatch(/level/i);
    expect(out).toMatch(/findings/i);
  });

  it("includes the server name in the output table", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({}, deps);
    expect(lines.join("\n")).toContain("io.github.test/server-a");
  });
});

// ---------------------------------------------------------------------------
// Tier 2 scanner available
// ---------------------------------------------------------------------------

describe("handleAudit — Tier 2 scanner available", () => {
  it("calls scanTier2 for each server when scanner is available", async () => {
    const deps = makeDeps({ checkScannerAvailable: vi.fn().mockResolvedValue(true) });
    await handleAudit({}, deps);
    expect(deps.scanTier2).toHaveBeenCalledWith("io.github.test/server-a");
  });

  it("does NOT call scanTier2 when scanner is unavailable", async () => {
    const deps = makeDeps({ checkScannerAvailable: vi.fn().mockResolvedValue(false) });
    await handleAudit({}, deps);
    expect(deps.scanTier2).not.toHaveBeenCalled();
  });

  it("passes hasExternalScanner = true to computeTrustScore when scanner available", async () => {
    const deps = makeDeps({ checkScannerAvailable: vi.fn().mockResolvedValue(true) });
    await handleAudit({}, deps);
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({ hasExternalScanner: true })
    );
  });

  it("passes hasExternalScanner = false to computeTrustScore when scanner unavailable", async () => {
    const deps = makeDeps({ checkScannerAvailable: vi.fn().mockResolvedValue(false) });
    await handleAudit({}, deps);
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({ hasExternalScanner: false })
    );
  });

  it("merges tier1 and tier2 findings when both run", async () => {
    const tier1Finding: Finding = { severity: "high", type: "secrets", message: "API key", location: "description" };
    const tier2Finding: Finding = { severity: "medium", type: "prompt-injection", message: "Injected", location: "tool" };
    const deps = makeDeps({
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      scanTier1: vi.fn().mockReturnValue([tier1Finding]),
      scanTier2: vi.fn().mockResolvedValue([tier2Finding]),
    });
    await handleAudit({}, deps);
    expect(deps.computeTrustScore).toHaveBeenCalledWith(
      expect.objectContaining({
        findings: [tier1Finding, tier2Finding],
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Registry unavailable (graceful degradation)
// ---------------------------------------------------------------------------

describe("handleAudit — registry unavailable for one server", () => {
  it.each([false, true])("keeps lookup failures unassessed in legacy JSON (fix: %s)", async (fix) => {
    const lines: string[] = [];
    const deps = makeDeps({
      getServer: vi.fn().mockRejectedValue(new Error("Registry down")),
      output: (text) => lines.push(text),
    });
    expect(await handleAudit({ json: true, fix, yes: fix }, deps)).toBe(1);
    const report = JSON.parse(lines.join(""));
    expect((fix ? report.servers : report)[0]).toMatchObject({
      healthCheckRun: false, error: expect.any(String), findings: [], level: "risky",
    });
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("reports an incomplete fix when a passing score has an unassessed sibling", async () => {
    const lines: string[] = [];
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/server-a" }),
        makeInstalledServer({ name: "io.github.test/server-b" }),
      ]),
      getServer: vi.fn().mockResolvedValueOnce(makeServerEntry("io.github.test/server-a"))
        .mockRejectedValueOnce(new Error("Registry down")),
      output: (text) => lines.push(text),
    });
    expect(await handleAudit({ fix: true }, deps)).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("1 server scanned");
    expect(text).toContain("0 risky");
    expect(text).toContain("1 registry error");
    expect(text).toContain("unassessed");
    expect(text).not.toContain("all servers meet");
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("exits 1 even when a failed lookup leaves SARIF with zero results", async () => {
    const lines: string[] = [];
    const deps = makeDeps({
      getServer: vi.fn().mockRejectedValue(new Error("Registry down")),
      output: (text) => lines.push(text),
    });
    expect(await handleAudit({ sarif: true }, deps)).toBe(1);
    expect(JSON.parse(lines.join("")).runs[0].results).toEqual([]);
  });

  it("skips server gracefully when getServer throws", async () => {
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/server-a" }),
        makeInstalledServer({ name: "io.github.test/server-b" }),
      ]),
      getServer: vi.fn()
        .mockResolvedValueOnce(makeServerEntry("io.github.test/server-a"))
        .mockRejectedValueOnce(new Error("Network failure")),
    });
    const lines: string[] = [];
    await handleAudit({}, { ...deps, output: (t) => lines.push(t) });
    // Should still output something (not throw)
    expect(lines.length).toBeGreaterThan(0);
  });

  it("shows a registry error note for the failed server", async () => {
    const deps = makeDeps({
      getServer: vi.fn().mockRejectedValue(new Error("Network failure")),
    });
    const lines: string[] = [];
    await handleAudit({}, { ...deps, output: (t) => lines.push(t) });
    const out = lines.join("\n");
    expect(out).toMatch(/registry|unavailable|error|failed/i);
  });

  // #92: audit used to print "Registry unavailable — could not fetch metadata"
  // for ALL FOUR failure classes. It is true of exactly one of them. Each class
  // is driven here with the error type the registry client really throws — the
  // pre-existing tests above feed a bare `Error`, which the client never
  // produces, so they could not tell the labels apart.
  it.each([
    ["a 404", () => new NotFoundError("io.github.test/server"), /delisted/i],
    ["an unparseable body", () => new ValidationError("bad shape"), /could not parse/i],
    [
      "a network failure",
      () => new NetworkError("boom", new Error("ECONNREFUSED")),
      /unavailable/i,
    ],
    ["a 500", () => new RegistryError("server error", 500), /HTTP 500/],
  ])("reports %s as itself, not as a generic outage", async (_label, makeErr, expected) => {
    const deps = makeDeps({ getServer: vi.fn().mockRejectedValue(makeErr()) });
    const lines: string[] = [];
    await handleAudit({}, { ...deps, output: (t) => lines.push(t) });
    expect(lines.join("\n")).toMatch(expected);
  });

  it("still scans the successful server when one fails", async () => {
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/server-a" }),
        makeInstalledServer({ name: "io.github.test/server-b" }),
      ]),
      getServer: vi.fn()
        .mockResolvedValueOnce(makeServerEntry("io.github.test/server-a"))
        .mockRejectedValueOnce(new Error("Network failure")),
    });
    await handleAudit({}, deps);
    expect(deps.scanTier1).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Mixed results — safe, caution, risky
// ---------------------------------------------------------------------------

describe("handleAudit — safe/caution/risky mix", () => {
  function makeMultiServerDeps() {
    const servers = [
      makeInstalledServer({ name: "io.github.test/server-safe" }),
      makeInstalledServer({ name: "io.github.test/server-caution" }),
      makeInstalledServer({ name: "io.github.test/server-risky" }),
    ];

    return makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue(servers),
      getServer: vi.fn().mockImplementation((name: string) =>
        Promise.resolve(makeServerEntry(name))
      ),
      computeTrustScore: vi.fn()
        .mockReturnValueOnce(makeTrustScore("safe", 80, 15, 20))
        .mockReturnValueOnce(makeTrustScore("caution", 55))
        .mockReturnValueOnce(makeTrustScore("risky", 30)),
    });
  }

  it("outputs summary with correct server counts", async () => {
    const lines: string[] = [];
    const deps = { ...makeMultiServerDeps(), output: (t: string) => lines.push(t) };
    await handleAudit({}, deps);
    const out = lines.join("\n");
    expect(out).toMatch(/3.*server/i);
    // NOT "1 safe". The fixture's 80/100 server has `healthCheck: 15`, an UNRUN check —
    // which is what every real audit produces — so it reads `clean · not run`. This
    // assertion said `safe` before TODOS #43 and was asserting the defect: audit called a
    // server safe on evidence it never gathered.
    expect(out).toMatch(/0 safe/);
    expect(out).toContain(CLEAN_PENDING_LABEL);
    expect(out).toMatch(/1.*caution/i);
    expect(out).toMatch(/1.*risky/i);
  });

  it("still says safe when the health check actually ran", async () => {
    // The discriminating case the fixture above cannot express: same score, but the
    // health-check bucket holds evidence (30) rather than the unrun constant. Without
    // this, `levelLabel` could relabel EVERYTHING and the suite would not notice.
    const deps = makeMultiServerDeps();
    const lines: string[] = [];
    await handleAudit(
      {},
      {
        ...deps,
        computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("safe", 80, 30, 20)),
        getInstalledServers: vi
          .fn()
          .mockResolvedValue([makeInstalledServer({ name: "io.github.test/ran" })]),
        output: (t: string) => lines.push(t),
      }
    );
    const out = lines.join("\n");
    expect(out).toMatch(/1 safe/);
    // The summary always prints all four counts, so assert the COUNT is zero rather than
    // that the label is absent — the label is in the summary either way.
    expect(out).toMatch(new RegExp(`0 ${CLEAN_PENDING_LABEL}`));
  });

  it("does not move the exit code — risky is still 1, relabelled is still 0", async () => {
    // `hasRisky` is now counted off the DISPLAYED label. That is only safe because a
    // `risky` server can never be relabelled; this pins it rather than trusting the
    // argument in the comment beside it.
    const risky = await handleAudit({}, makeMultiServerDeps());
    expect(risky).toBe(1);

    const clean = await handleAudit(
      {},
      {
        ...makeMultiServerDeps(),
        computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("caution", 62)),
      }
    );
    expect(clean).toBe(0);
  });

  it("shows all server names in the output", async () => {
    const lines: string[] = [];
    const deps = { ...makeMultiServerDeps(), output: (t: string) => lines.push(t) };
    await handleAudit({}, deps);
    const out = lines.join("\n");
    expect(out).toContain("server-safe");
    expect(out).toContain("server-caution");
    expect(out).toContain("server-risky");
  });
});

// ---------------------------------------------------------------------------
// --sarif (D3)
// ---------------------------------------------------------------------------

describe("handleAudit — --sarif", () => {
  it("emits a SARIF 2.1.0 log mapping findings, exit 1 when risky", async () => {
    const lines: string[] = [];
    const deps = {
      ...makeDeps({
        scanTier1: vi.fn().mockReturnValue([
          { type: "secrets", severity: "critical", message: "leaked key", location: "srv" },
        ] as Finding[]),
        computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      }),
      output: (t: string) => lines.push(t),
    };
    const code = await handleAudit({ sarif: true }, deps);
    expect(code).toBe(1); // risky → 1, same as --json contract

    const sarif = JSON.parse(lines.join("\n"));
    expect(sarif.version).toBe("2.1.0");
    const result = sarif.runs[0].results[0];
    expect(result.ruleId).toBe("mcpm/secrets");
    expect(result.level).toBe("error");
    expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe("mcpm.yaml");
    // The report-only branch never touches the store even if --fix is also passed.
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("emits valid SARIF with no results + exit 0 when everything is clean", async () => {
    const lines: string[] = [];
    const deps = { ...makeDeps(), output: (t: string) => lines.push(t) }; // safe, no findings
    const code = await handleAudit({ sarif: true }, deps);
    expect(code).toBe(0);
    const sarif = JSON.parse(lines.join("\n"));
    expect(sarif.runs[0].results).toHaveLength(0);
    expect(sarif.runs[0].tool.driver.rules.length).toBe(8); // rule catalog always present
  });
});

// ---------------------------------------------------------------------------
// Summary line
// ---------------------------------------------------------------------------

describe("handleAudit — summary line", () => {
  it("outputs a summary line with total count", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({}, deps);
    expect(lines.join("\n")).toMatch(/1.*server.*scanned/i);
  });
});

// ---------------------------------------------------------------------------
// --json flag
// ---------------------------------------------------------------------------

describe("handleAudit — --json flag", () => {
  it("outputs valid JSON array when --json is set", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({ json: true }, deps);
    const parsed = JSON.parse(lines.join("\n"));
    expect(Array.isArray(parsed)).toBe(true);
  });

  it("JSON output includes name, score, level, findings", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({ json: true }, deps);
    const parsed = JSON.parse(lines.join("\n")) as Array<{
      name: string;
      score: number;
      level: string;
      findings: unknown[];
    }>;
    expect(parsed[0]).toMatchObject({
      name: "io.github.test/server-a",
      score: expect.any(Number),
      level: expect.stringMatching(/safe|caution|risky/),
      findings: expect.any(Array),
    });
  });

  it("JSON mode does not output table characters", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({ json: true }, deps);
    const out = lines.join("\n");
    expect(out).not.toContain("─");
    expect(out).not.toContain("│");
  });
});

// ---------------------------------------------------------------------------
// Exit code behavior
// ---------------------------------------------------------------------------

describe("handleAudit — exit code", () => {
  it("returns exit code 0 when all servers are safe", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("safe")),
    });
    const exitCode = await handleAudit({}, deps);
    expect(exitCode).toBe(0);
  });

  it("returns exit code 0 when all servers are caution level", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("caution")),
    });
    const exitCode = await handleAudit({}, deps);
    expect(exitCode).toBe(0);
  });

  it("returns exit code 1 when any server is risky", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
    });
    const exitCode = await handleAudit({}, deps);
    expect(exitCode).toBe(1);
  });

  it("returns exit code 0 when no servers are installed", async () => {
    const deps = makeDeps({ getInstalledServers: vi.fn().mockResolvedValue([]) });
    const exitCode = await handleAudit({}, deps);
    expect(exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Findings count display
// ---------------------------------------------------------------------------

describe("handleAudit — findings display", () => {
  it("shows finding count in the table for servers with findings", async () => {
    const findings: Finding[] = [
      { severity: "high", type: "secrets", message: "API key exposed", location: "description" },
      { severity: "low", type: "exfil-args", message: "Suspicious arg", location: "env" },
    ];
    const lines: string[] = [];
    const deps = makeDeps({
      scanTier1: vi.fn().mockReturnValue(findings),
      output: (t) => lines.push(t),
    });
    await handleAudit({}, deps);
    const out = lines.join("\n");
    // Should show "2" findings in table
    expect(out).toContain("2");
  });

  it("shows 0 findings for clean servers", async () => {
    const lines: string[] = [];
    const deps = makeDeps({
      scanTier1: vi.fn().mockReturnValue([]),
      output: (t) => lines.push(t),
    });
    await handleAudit({}, deps);
    const out = lines.join("\n");
    expect(out).toContain("0");
  });
});

// ---------------------------------------------------------------------------
// --fix flag
// ---------------------------------------------------------------------------

describe("handleAudit — --fix", () => {
  // 1. No-op when --fix not set
  it("does not call getAdapter or removeFromStore when --fix is not set", async () => {
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
    });
    await handleAudit({}, deps);
    expect(deps.getAdapter).not.toHaveBeenCalled();
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  // 2. Default threshold 50 — score 49 removed, score 50 not removed
  it("removes server with score 49 and keeps server with score 50 (default threshold)", async () => {
    const servers = [
      makeInstalledServer({ name: "io.github.test/below", clients: ["claude-desktop"] }),
      makeInstalledServer({ name: "io.github.test/at-threshold", clients: ["claude-desktop"] }),
    ];
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue(servers),
      getServer: vi.fn().mockImplementation((name: string) =>
        Promise.resolve(makeServerEntry(name))
      ),
      computeTrustScore: vi.fn()
        .mockReturnValueOnce(makeTrustScore("risky", 49))
        .mockReturnValueOnce(makeTrustScore("caution", 50)),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.removeFromStore).toHaveBeenCalledWith("io.github.test/below");
    expect(deps.removeFromStore).not.toHaveBeenCalledWith("io.github.test/at-threshold");
  });

  // 3. --min-trust overrides default — removes a server the default 50 would keep.
  //
  // Both numbers sit inside the scale `mcpm audit` can actually produce (ceiling 62
  // with no external scanner — the command never runs a health check). This test
  // previously used score 65 / threshold 70, neither of which is reachable here, and
  // a threshold above the ceiling now refuses outright: it would have proposed every
  // installed server for removal.
  it("removes server below custom --min-trust threshold", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("caution", 55)),
    });
    await handleAudit({ fix: true, minTrust: 60, yes: true }, deps);
    expect(deps.removeFromStore).toHaveBeenCalledWith("io.github.test/server-a");
  });

  // 4. Confirmation respected — confirm returns false → no removals
  it("does not remove servers when confirmation is declined", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      confirm: vi.fn().mockResolvedValue(false),
    });
    const lines: string[] = [];
    await handleAudit({ fix: true }, { ...deps, output: (t) => lines.push(t) });
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(lines.join("\n")).toMatch(/cancel/i);
  });

  // 5. --yes bypasses confirm — confirm mock not called
  it("skips confirmation prompt when --yes is set", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.removeFromStore).toHaveBeenCalledWith("io.github.test/server-a");
  });

  // 6. Per-client error isolation — first client throws, second succeeds
  it("reports server as removed when at least one client removal succeeds", async () => {
    const removeServerFirst = vi.fn().mockRejectedValue(new Error("write failed"));
    const removeServerSecond = vi.fn().mockResolvedValue(undefined);
    const server = makeInstalledServer({
      name: "io.github.test/server-a",
      clients: ["claude-desktop", "cursor"],
    });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      getAdapter: vi.fn()
        .mockReturnValueOnce({ removeServer: removeServerFirst })
        .mockReturnValueOnce({ removeServer: removeServerSecond }),
    });
    const lines: string[] = [];
    await handleAudit({ fix: true, yes: true }, { ...deps, output: (t) => lines.push(t) });
    expect(deps.removeFromStore).toHaveBeenCalledWith("io.github.test/server-a");
    const out = lines.join("\n");
    // One client failed, one succeeded — should report the partial failure
    expect(out).toMatch(/failed|error/i);
  });

  // 7. Per-server error isolation — first candidate fails all, second succeeds
  it("continues processing remaining candidates when one candidate fails all clients", async () => {
    const servers = [
      makeInstalledServer({ name: "io.github.test/server-fail", clients: ["claude-desktop"] }),
      makeInstalledServer({ name: "io.github.test/server-ok", clients: ["claude-desktop"] }),
    ];
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue(servers),
      getServer: vi.fn().mockImplementation((name: string) =>
        Promise.resolve(makeServerEntry(name))
      ),
      computeTrustScore: vi.fn()
        .mockReturnValueOnce(makeTrustScore("risky", 20))
        .mockReturnValueOnce(makeTrustScore("risky", 20)),
      getAdapter: vi.fn()
        .mockReturnValueOnce({ removeServer: vi.fn().mockRejectedValue(new Error("disk error")) })
        .mockReturnValueOnce({ removeServer: vi.fn().mockResolvedValue(undefined) }),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.removeFromStore).toHaveBeenCalledWith("io.github.test/server-ok");
    expect(deps.removeFromStore).not.toHaveBeenCalledWith("io.github.test/server-fail");
  });

  // 8. Registry-error servers excluded from candidates
  it("does not attempt to remove servers that have a registry error", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      getServer: vi.fn().mockRejectedValue(new Error("Registry down")),
    });
    expect(await handleAudit({ fix: true, yes: true }, deps)).toBe(1);
    expect(vi.mocked(deps.output).mock.calls.flat().join("\n")).toContain("unassessed");
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  // 9. removeFromStore not called when all client removals fail
  it("does not call removeFromStore when all client removals fail", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      getAdapter: vi.fn().mockReturnValue({
        removeServer: vi.fn().mockRejectedValue(new Error("permission denied")),
      }),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  // 10. getAdapter called for each clientId in server's clients list
  it("calls getAdapter for each client in the server's clients list", async () => {
    const server = makeInstalledServer({
      name: "io.github.test/server-a",
      clients: ["claude-desktop", "cursor", "vscode"],
    });
    const mockRemoveServer = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      getAdapter: vi.fn().mockReturnValue({ removeServer: mockRemoveServer }),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.getAdapter).toHaveBeenCalledTimes(3);
    expect(deps.getAdapter).toHaveBeenCalledWith("claude-desktop");
    expect(deps.getAdapter).toHaveBeenCalledWith("cursor");
    expect(deps.getAdapter).toHaveBeenCalledWith("vscode");
  });

  // 11. JSON output shape with --fix
  it("emits { servers, fix: { threshold, removed, failed } } when --fix and --json", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
    });
    const lines: string[] = [];
    await handleAudit({ fix: true, json: true, yes: true }, { ...deps, output: (t) => lines.push(t) });
    const parsed = JSON.parse(lines.join("\n")) as {
      servers: unknown[];
      fix: { threshold: number; removed: string[]; failed: string[] };
    };
    expect(Array.isArray(parsed.servers)).toBe(true);
    expect(parsed.fix).toBeDefined();
    expect(typeof parsed.fix.threshold).toBe("number");
    expect(Array.isArray(parsed.fix.removed)).toBe(true);
    expect(Array.isArray(parsed.fix.failed)).toBe(true);
    expect(parsed.fix.removed).toContain("io.github.test/server-a");
  });

  // 12. Non-fix JSON output unchanged (bare array regression guard)
  it("keeps bare JSON array output when --json is set without --fix", async () => {
    const lines: string[] = [];
    const deps = makeDeps({ output: (t) => lines.push(t) });
    await handleAudit({ json: true }, deps);
    const parsed = JSON.parse(lines.join("\n"));
    expect(Array.isArray(parsed)).toBe(true);
  });

  // 13. Exit code 1 when fix has failures
  it("returns exit code 1 when some client removals failed", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
      getAdapter: vi.fn().mockReturnValue({
        removeServer: vi.fn().mockRejectedValue(new Error("permission denied")),
      }),
    });
    const exitCode = await handleAudit({ fix: true, yes: true }, deps);
    expect(exitCode).toBe(1);
  });

  // 14. Exit code 0 when fix removes all risky servers successfully (self-healing gate)
  it("returns exit code 0 when fix successfully removes all risky servers", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("risky", 20)),
    });
    const exitCode = await handleAudit({ fix: true, yes: true }, deps);
    expect(exitCode).toBe(0);
  });

  // 15. --fix --json without --yes throws
  it("throws when --fix --json is used without --yes", async () => {
    const deps = makeDeps();
    await expect(handleAudit({ fix: true, json: true }, deps)).rejects.toThrow(
      /--fix --json requires --yes/i
    );
  });

  // 16. --min-trust without --fix throws
  it("throws when --min-trust is used without --fix", async () => {
    const deps = makeDeps();
    await expect(handleAudit({ minTrust: 70 }, deps)).rejects.toThrow(
      /--min-trust requires --fix/i
    );
  });

  // 17. No candidates → outputs "nothing to fix", no removals
  it("outputs nothing-to-fix message and skips removals when no servers are below threshold", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      computeTrustScore: vi.fn().mockReturnValue(makeTrustScore("safe", 80)),
    });
    const lines: string[] = [];
    await handleAudit({ fix: true, yes: true }, { ...deps, output: (t) => lines.push(t) });
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(lines.join("\n")).toMatch(/nothing to fix/i);
  });
});

// ---------------------------------------------------------------------------
// --min-trust above the achievable ceiling (data-loss guard)
// ---------------------------------------------------------------------------

describe("handleAudit — --fix --min-trust above audit's achievable ceiling", () => {
  // `mcpm audit` never runs a health check (15 of 30 points) and never reads a
  // download count (registry metadata caps at 7 of 10), so a FLAWLESS server tops
  // out at 62 rather than 80 — 82 once the external bucket is credited.
  // `parseMinTrust` accepts 0-100, so a threshold above that ceiling puts every
  // installed server below it by construction: measured before the guard,
  // `--min-trust 63` proposed 3 of 3 zero-finding servers for removal. `--fix --json`
  // forces `--yes` and suppresses the candidate list, so it lands as a silent mass
  // delete whose config `.bak` is not a pre-removal snapshot.
  //
  // `maxPossible` is the load-bearing field in these fixtures, not `score`: it is how
  // the scorer reports whether THIS server banked the external bucket, and the guard
  // keys the ceiling on that rather than on scanner availability.
  function scored(score: number, maxPossible: 80 | 100): TrustScore {
    return {
      score,
      maxPossible,
      level: "caution",
      breakdown: {
        healthCheck: 15,
        staticScan: 40,
        externalScan: maxPossible === 100 ? 20 : 0,
        registryMeta: 7,
      },
    };
  }

  it("refuses a threshold above the native ceiling instead of proposing the whole stack", async () => {
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      computeTrustScore: vi.fn().mockReturnValue(scored(62, 80)),
    });
    await expect(handleAudit({ fix: true, minTrust: 63, yes: true }, deps)).rejects.toThrow(
      /--min-trust 63 is above 62/i
    );
  });

  it("removes nothing when it refuses — the point of the guard is the deletion that does not happen", async () => {
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      computeTrustScore: vi.fn().mockReturnValue(scored(62, 80)),
    });
    await expect(handleAudit({ fix: true, minTrust: 100, yes: true }, deps)).rejects.toThrow();
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(deps.getAdapter).not.toHaveBeenCalled();
  });

  it("allows a threshold exactly AT the ceiling", async () => {
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      computeTrustScore: vi.fn().mockReturnValue(scored(62, 80)),
    });
    await expect(handleAudit({ fix: true, minTrust: 62, yes: true }, deps)).resolves.toBeTypeOf("number");
  });

  it("raises the ceiling to 82 only when the external bucket was actually CREDITED", async () => {
    // maxPossible 100 == the scorer widened the denominator == the bucket was banked.
    const credited = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      computeTrustScore: vi.fn().mockReturnValue(scored(82, 100)),
    });
    await expect(handleAudit({ fix: true, minTrust: 70, yes: true }, credited)).resolves.toBeTypeOf("number");
  });

  it("keeps the ceiling at 62 when the scanner is AVAILABLE but its output was not credited", async () => {
    // The bug this test exists for. `checkScannerAvailable()` is a bare
    // `<cmd> --version` exit-0 probe; `computeTrustScore` credits the bucket only when
    // the scanner also returned readable output. A scanner that answers --version but
    // cannot scan a registry server name emits a `scanner-error` finding per server,
    // leaving maxPossible at 80 — so every server caps at 62 while an
    // availability-keyed ceiling would read 82 and wave through --min-trust 63..82,
    // which is the silent whole-stack delete the guard exists to prevent.
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      scanTier2: vi.fn().mockResolvedValue([
        { type: "scanner-error", severity: "low", message: "output could not be parsed", source: "external" },
      ]),
      computeTrustScore: vi.fn().mockReturnValue(scored(60, 80)),
    });
    await expect(handleAudit({ fix: true, minTrust: 70, yes: true }, deps)).rejects.toThrow(
      /--min-trust 70 is above 62/i
    );
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  // Post-merge review #1. This replaces a test that asserted the bug as a
  // requirement ("takes the ceiling from the BEST-credited server in the run").
  //
  // Crediting is decided PER SERVER — a `scanner-error` is emitted per invocation —
  // so a half-working scanner produces a MIXED run. Reducing with `Math.max` let one
  // credited server license a threshold in 63..82 that no uncredited server can
  // reach, and the raw candidate filter then deleted those uncredited servers
  // although their evidence was flawless. The reducer has to be `Math.min`: the
  // lowest model ceiling determines whether the run is refused.
  it("refuses above the lower model ceiling in a mixed-credit run", async () => {
    const scores = [scored(75, 100), scored(60, 80)];
    let i = 0;
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/a" }),
        makeInstalledServer({ name: "io.github.test/b" }),
      ]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      computeTrustScore: vi.fn().mockImplementation(() => scores[i++ % scores.length]),
    });
    await expect(handleAudit({ fix: true, minTrust: 70, yes: true }, deps)).rejects.toThrow(
      /--min-trust 70 is above 62/i
    );
    // The whole point: the uncredited server is not deleted.
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it.each([90, 82])("explains mixed scanner coverage without recommending another threshold at %i", async (minTrust) => {
    const scores = [scored(82, 100), scored(62, 80)];
    let i = 0;
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/a" }),
        makeInstalledServer({ name: "io.github.test/b" }),
      ]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      computeTrustScore: vi.fn().mockImplementation(() => scores[i++ % scores.length]),
    });
    const result = handleAudit({ fix: true, minTrust, yes: true }, deps);
    await expect(result).rejects.toThrow(/above 62.*model ceiling.*io\.github\.test\/b/);
    await expect(result).rejects.toThrow(/external scanner can run.*scanner coverage/i);
    await expect(result).rejects.not.toThrow(/use --min-trust|or lower|audit does not execute servers/i);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(deps.getAdapter).not.toHaveBeenCalled();
  });

  it("ignores servers whose registry lookup failed when deriving the ceiling", async () => {
    // An errored server is never a removal candidate, so it must not drag the ceiling
    // down and refuse a threshold the scannable servers could clear.
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([
        makeInstalledServer({ name: "io.github.test/ok" }),
        makeInstalledServer({ name: "io.github.test/gone" }),
      ]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      getServer: vi.fn().mockImplementation((n: string) =>
        n.endsWith("gone") ? Promise.reject(new Error("404")) : Promise.resolve(makeServerEntry(n))
      ),
      computeTrustScore: vi.fn().mockReturnValue(scored(82, 100)),
    });
    await expect(handleAudit({ fix: true, minTrust: 70, yes: true }, deps)).resolves.toBeTypeOf("number");
  });

  it("does not apply the guard when --fix is absent", async () => {
    const deps = makeDeps();
    await expect(handleAudit({ minTrust: 100 }, deps)).rejects.toThrow(/--min-trust requires --fix/i);
  });

  it("skips the guard entirely when NO server could be scanned", async () => {
    // `Math.min(...[])` is +Infinity, so without the empty-run short-circuit the
    // comparison `minTrust > ceiling` would be false for every threshold and the
    // guard would silently disable itself rather than refuse. (Under the previous
    // `Math.max` reducer the same gap failed the other way: -Infinity refused
    // everything, including 0, advising "Use --min-trust -Infinity or lower".)
    // Either way the short-circuit is what makes the empty case deliberate. There is
    // nothing to guard here regardless: a server whose registry lookup failed is
    // never a removal candidate.
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([makeInstalledServer()]),
      getServer: vi.fn().mockRejectedValue(new Error("registry unavailable")),
    });
    await expect(handleAudit({ fix: true, minTrust: 100, yes: true }, deps)).resolves.toBeTypeOf("number");
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The ceiling must track the REAL scorer, not a replayed literal
// ---------------------------------------------------------------------------

describe("handleAudit — model ceilings and actual npm scores", () => {
  // Post-merge review #9 and #10. `flawlessAuditScore` replays audit's scan-site
  // TrustScoreInput as a SECOND literal ~250 lines away, and every other test in this
  // file mocks `deps.computeTrustScore` while the guard calls the REAL scorer — so a
  // drift between the two literals (audit starts supplying a download count, or
  // extractRegistryMeta stops yielding `isVerifiedPublisher`) is invisible to the
  // whole suite while it silently either refuses reachable thresholds or re-opens the
  // whole-stack delete.
  //
  // These tests run the real scanTier1 and computeTrustScore through the
  // public handler. The achievable score is
  // OBSERVED through `--json` rather than recomputed locally, so the test cannot
  // mirror the drift it is meant to catch.
  async function realDeps(overrides: Partial<AuditDeps> = {}): Promise<AuditDeps> {
    const { scanTier1 } = await import("../../scanner/tier1.js");
    const { computeTrustScore } = await import("../../scanner/trust-score.js");
    return makeDeps({
      scanTier1: scanTier1 as AuditDeps["scanTier1"],
      computeTrustScore: computeTrustScore as AuditDeps["computeTrustScore"],
      checkScannerAvailable: vi.fn().mockResolvedValue(false),
      ...overrides,
    });
  }

  /** The score a flawless server actually reaches, read off the public --json surface. */
  async function observedFlawless(): Promise<{ score: number; findings: unknown[] }> {
    const lines: string[] = [];
    const deps = await realDeps({ output: (t: string) => lines.push(t) });
    await handleAudit({ json: true }, deps);
    const parsed = JSON.parse(lines.join("\n")) as Array<{ score: number; findings: unknown[] }>;
    return { score: parsed[0].score, findings: parsed[0].findings };
  }

  it("pins what a clean npm server ACTUALLY scores through the real scan site", async () => {
    // 15 (audit never runs the health check) + 40 (clean tier-1) + 7 (verified + >30d,
    // no download count) = 62 — MINUS 2, because `detectInstallScriptShape` gives every
    // npm package one `low` for the `npx -y` launcher class. Its own comment calls that
    // "a property of the launcher class ... awareness, not anomaly", so 60 is the real
    // ceiling for the npm ecosystem and 62 is reachable only by a pypi/oci server.
    //
    // This number is the drift tripwire: it comes from the REAL scanTier1 and the REAL
    // computeTrustScore driven through the public --json surface, so any change to
    // audit's scan-site inputs (a download count, a health check, an extractRegistryMeta
    // mapping change) fails HERE with a number rather than silently moving the guard.
    const { score, findings } = await observedFlawless();
    expect(score).toBe(60);
    expect(findings).toHaveLength(1);
  });

  it.each([
    { credited: false, ceiling: 62 },
    { credited: true, ceiling: 82 },
  ])("can propose every npm entry at the model ceiling of $ceiling", async ({ credited, ceiling }) => {
    const deps = await realDeps({
      getInstalledServers: async () => ["a", "b"].map(id => makeInstalledServer({ name: `io.github.test/${id}` })),
      getServer: async name => makeServerEntry(name),
      checkScannerAvailable: async () => credited,
      confirm: vi.fn().mockResolvedValue(false),
    });
    await handleAudit({ fix: true, minTrust: ceiling }, deps);
    expect(deps.confirm).toHaveBeenCalledWith("Remove 2 servers?");
    await expect(handleAudit({ fix: true, minTrust: ceiling + 1 }, deps)).rejects.toThrow(
      /model ceiling.*every npm server/i
    );
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(deps.getAdapter).not.toHaveBeenCalled();
  });

  it("accepts the observed npm score as the threshold in a single-server audit", async () => {
    // Mutation caught: lowering flawlessAuditScore below what a real scan produces —
    // the direction that silently re-opens whole-stack removal.
    const { score } = await observedFlawless();
    const deps = await realDeps();
    await expect(handleAudit({ fix: true, minTrust: score, yes: true }, deps)).resolves.toBeTypeOf(
      "number"
    );
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("refuses one point above the model ceiling", async () => {
    // Pins the ceiling from the other side: raising flawlessAuditScore stops this
    // refusing. 63 is the first threshold no server of any registry type can reach.
    const deps = await realDeps();
    await expect(handleAudit({ fix: true, minTrust: 63, yes: true }, deps)).rejects.toThrow(
      /is above 62/
    );
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("leaves a flawless server alone at the DEFAULT --fix threshold", async () => {
    // #10: the ceiling guard only runs when --min-trust is given explicitly, so a
    // re-weighting that pushed DEFAULT_FIX_THRESHOLD above the achievable score would
    // delete every clean server on a plain `audit --fix --yes`, with every
    // ceiling-guard test still green. Mutation caught: raising the default past 62.
    const deps = await realDeps();
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Usage errors are distinguishable from findings (exit 2, not exit 1)
// ---------------------------------------------------------------------------

describe("handleAudit — incoherent invocations", () => {
  it("rejects --sarif with --fix instead of silently ignoring --fix", async () => {
    // Post-merge review #5. The SARIF branch returns before the fix step, so
    // `--sarif --fix` never removed anything — the flag was silently dropped. It also
    // meant the ceiling guard could refuse a run that could not delete. Rejecting the
    // combination fixes both, and makes the guard unreachable on a report-only run.
    const deps = makeDeps();
    await expect(handleAudit({ sarif: true, fix: true, yes: true }, deps)).rejects.toThrow(
      /--sarif/i
    );
    expect(deps.removeFromStore).not.toHaveBeenCalled();
  });

  it("still emits a SARIF report for a plain --sarif run", async () => {
    // Guards the fix above from over-reaching into report-only runs.
    const lines: string[] = [];
    const deps = makeDeps({ output: (t: string) => lines.push(t) });
    await handleAudit({ sarif: true }, deps);
    const report = JSON.parse(lines.join("\n")) as { version: string };
    expect(report.version).toBe("2.1.0");
  });
});

describe("handleAudit — --fix candidate filter is RAW, deliberately", () => {
  // Decision lock, not coverage. `audit --fix` is the sibling of TODOS #35 and is
  // resolved as covered by the #33 carve-out: it is the only score-gated DESTRUCTIVE
  // site in the CLI and it is human-only, so subtracting the unverifiable external
  // bucket here deletes more rather than refusing more. If a future change switches
  // this filter to `nativeTrustScore`, this test fails and points at the decision.
  it("does NOT remove a server that the external-scanner bucket lifts over the threshold", async () => {
    const server = makeInstalledServer({ name: "io.github.test/server-a", clients: ["claude-desktop"] });
    const deps = makeDeps({
      getInstalledServers: vi.fn().mockResolvedValue([server]),
      checkScannerAvailable: vi.fn().mockResolvedValue(true),
      // Raw 55 (kept: 55 >= 50) but native 55 - 10 = 45 (would be removed).
      // The fixture straddles the default threshold by exactly the external bucket.
      computeTrustScore: vi.fn().mockReturnValue({
        score: 55,
        maxPossible: 100,
        level: "caution" as const,
        breakdown: { healthCheck: 15, staticScan: 20, externalScan: 10, registryMeta: 10 },
      }),
    });
    await handleAudit({ fix: true, yes: true }, deps);
    expect(deps.removeFromStore).not.toHaveBeenCalled();
    expect(deps.getAdapter).not.toHaveBeenCalled();
  });
});

describe("handleAudit — terminal-escape sanitization", () => {
  it("strips ANSI/OSC control chars from server names in the human table and --fix output, while keeping --json raw", async () => {
    const ESC = "\u001b";
    const BEL = "\u0007";
    const evilName = `ev${ESC}]0;PWNED${BEL}il`;
    const riskyScore = {
      score: 20,
      maxPossible: 80,
      level: "risky" as const,
      breakdown: { healthCheck: 0, staticScan: 10, externalScan: 0, registryMeta: 10 },
    };
    const makeBaseDeps = (lines: string[]) =>
      makeDeps({
        getInstalledServers: vi.fn().mockResolvedValue([
          { name: evilName, version: "1.0.0", clients: ["claude-desktop"], installedAt: "2026-01-01T00:00:00Z" },
        ]),
        computeTrustScore: vi.fn().mockReturnValue(riskyScore),
        output: (t) => lines.push(t),
      });

    const humanLines: string[] = [];
    await handleAudit({ fix: true, yes: true }, makeBaseDeps(humanLines));
    const humanOut = humanLines.join("\n");
    expect(humanOut).not.toContain(BEL);
    expect(humanOut).not.toContain(`${ESC}]`);
    expect(humanOut).toContain("PWNED");

    const jsonLines: string[] = [];
    await handleAudit({ json: true }, makeBaseDeps(jsonLines));
    const parsed = JSON.parse(jsonLines.join("\n")) as Array<{ name: string }>;
    expect(parsed[0]!.name).toBe(evilName);
  });

  it("strips ANSI/OSC control chars from registry error messages in human summary, while keeping --json raw", async () => {
    const ESC = "\u001b";
    const BEL = "\u0007";
    const evilErr = `boom${ESC}]0;ERR${BEL}tail`;
    const makeErrDeps = (lines: string[]) =>
      makeDeps({
        getInstalledServers: vi.fn().mockResolvedValue([
          { name: "io.github.test/srv", version: "1.0.0", clients: ["claude-desktop"], installedAt: "2026-01-01T00:00:00Z" },
        ]),
        getServer: vi.fn().mockRejectedValue(new Error(evilErr)),
        output: (t) => lines.push(t),
      });

    const humanLines: string[] = [];
    await handleAudit({}, makeErrDeps(humanLines));
    const humanOut = humanLines.join("\n");
    expect(humanOut).not.toContain(BEL);
    expect(humanOut).not.toContain(`${ESC}]`);
    expect(humanOut).toContain("ERR");

    const jsonLines: string[] = [];
    await handleAudit({ json: true }, makeErrDeps(jsonLines));
    const parsed = JSON.parse(jsonLines.join("\n")) as Array<{ error: string }>;
    expect(parsed[0]!.error).toContain(evilErr);
  });
});
