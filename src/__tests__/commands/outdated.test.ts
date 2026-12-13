/**
 * Tests for src/commands/outdated.ts — written FIRST per TDD (Red → Green).
 *
 * Strategy:
 * - Inject all external deps via OutdatedDeps
 * - Cover: empty list, all up-to-date, updates available, registry error per-server,
 *   --json output, and that NO cross-version trust claim is made (see the
 *   dedicated describe block at the end).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InstalledServer } from "../../store/servers.js";
import type { ServerEntry } from "../../registry/types.js";
import {
  NetworkError,
  NotFoundError,
  ValidationError,
} from "../../registry/errors.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeInstalled(name: string, version: string): InstalledServer {
  return {
    name,
    version,
    clients: ["claude-desktop"],
    installedAt: "2026-01-01T00:00:00Z",
  };
}

function makeEntry(name: string, version: string): ServerEntry {
  return {
    server: {
      name,
      description: "Test server",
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleOutdated", () => {
  let output: string[];
  let getInstalledServers: ReturnType<typeof vi.fn>;
  let getServer: ReturnType<typeof vi.fn>;
  let scanTier1: ReturnType<typeof vi.fn>;
  let computeTrustScore: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    output = [];
    getInstalledServers = vi.fn();
    getServer = vi.fn();
    scanTier1 = vi.fn().mockReturnValue([]);
    computeTrustScore = vi.fn().mockReturnValue({
      score: 80,
      level: "green",
      breakdown: {},
    });
  });

  async function run(opts: { json?: boolean } = {}) {
    const { handleOutdated } = await import("../../commands/outdated.js");
    await handleOutdated(opts, {
      getInstalledServers,
      getServer,
      scanTier1,
      computeTrustScore,
      output: (t) => output.push(t),
    });
  }

  it("shows 'nothing installed' when server list is empty", async () => {
    getInstalledServers.mockResolvedValue([]);
    await run();
    expect(output.join("")).toContain("No servers recorded in the mcpm store");
  });

  it("shows 'all up to date' when no new versions exist", async () => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", "1.0.0")]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", "1.0.0"));
    await run();
    expect(output.join("")).toContain("up to date");
  });

  it("lists available updates with old and new versions", async () => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", "1.0.0")]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", "2.0.0"));
    await run();
    const text = output.join("");
    expect(text).toContain("1.0.0");
    expect(text).toContain("2.0.0");
    expect(text).toContain("io.github.a/srv");
  });

  it.each([
    ["release-z", "release-a", true],
    ["1.0.0-alpha", "1.0.0-beta", false],
  ] as const)("labels ordering for %s to %s", async (installed, latest, opaque) => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", installed)]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", latest));
    await run();
    const text = output.join("\n");
    expect(text.includes("ordering unknown")).toBe(opaque);
    if (opaque) expect(text).not.toMatch(/Outdated servers|to apply updates/);
  });

  it("does not offer an update for either record of a duplicate name", async () => {
    const name = "io.github.a/srv";
    getInstalledServers.mockResolvedValue([makeInstalled(name, "2.0.0"), makeInstalled(name, "1.0.0")]);
    getServer.mockResolvedValue(makeEntry(name, "1.9.9"));
    await run();
    expect(output.join("")).toMatch(/duplicate/i);
    expect(output.join("")).not.toMatch(/mcpm update|up to date/);
    output = [];
    await run({ json: true });
    expect(getServer).not.toHaveBeenCalled();
    expect(JSON.parse(output.join(""))).toMatchObject([
      { installedVersion: "2.0.0", error: expect.stringMatching(/duplicate/i) },
      { installedVersion: "1.0.0", error: expect.stringMatching(/duplicate/i) },
    ]);
  });

  it.each([
    ["2.0.0", "1.9.9"],
    ["2.0.0", "1.0.20261211150000000"],
    ["1.20261212150000001.0", "1.20261212150000000.0"],
    ["1.0.0-rc.20261212150000001.a", "1.0.0-rc.20261212150000000.z"],
    ["1.0.0-rc.alpha", "1.0.0-rc.20261212150000001"],
    ["1.0.0-rc.1", "1.0.0-rc"],
  ])("reports %s to %s without suggesting a downgrade", async (installed, latest) => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", installed)]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", latest));
    await run();
    expect(output.join("")).toMatch(/older/i);
    expect(output.join("")).not.toMatch(/mcpm update|up to date/);
    output = [];
    await run({ json: true });
    expect(JSON.parse(output.join(""))[0]).toMatchObject({
      latestVersion: latest, error: expect.stringMatching(/older/i),
    });
  });

  it.each([
    ["stable", "stable", "none"],
    ["stable", "beta", "unknown"],
    ["1.0.0+abc", "1.0.0", "none"],
    ["1.0.0", "1.0.0-rc.01", "unknown"],
    ["1.0.0", "01.0.0", "unknown"],
    ["v1.0.0-rc.1", "1.0.0", "major"],
    ["1.2.0-rc.1", "1.2.0", "minor"],
    ["1.2.3-rc.1", "1.2.3", "patch"],
    ["1.0.0-alpha", "1.0.0-beta", "unknown"],
    ["1.0.0-rc.20261212150000000", "1.0.0-rc.20261212150000001", "unknown"],
    ["9999999999999999.0.0", "10000000000000000.0.0", "major"],
    ["1.0.20261211150000000+abc", "1.0.20261211150000000+def", "none"],
  ])(
    "classifies %s to %s as %s", async (installed, latest, change) => {
      getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", installed)]);
      getServer.mockResolvedValue(makeEntry("io.github.a/srv", latest));
      await run({ json: true });
      const row = JSON.parse(output.join(""))[0];
      expect(row.versionChange).toBe(change);
      expect(row.error).toBeUndefined();
    }
  );

  it("does not advertise a deleted or mismatched registry publication", async () => {
    getInstalledServers.mockResolvedValue([
      makeInstalled("io.github.a/srv", "1.0.0"),
      makeInstalled("io.github.b/srv", "1.0.0"),
    ]);
    getServer.mockResolvedValueOnce({
      ...makeEntry("io.github.a/srv", "2.0.0"),
      _meta: { "io.modelcontextprotocol.registry/official": { status: "deleted" } },
    }).mockResolvedValueOnce(makeEntry("io.github.c/srv", "2.0.0"));
    await run();
    expect(output.join("")).toMatch(/deleted/i);
    expect(output.join("")).toMatch(/identity/i);
    expect(output.join("")).not.toMatch(/mcpm update|up to date/);
  });

  it("does not claim all servers are current after a partial lookup failure", async () => {
    getInstalledServers.mockResolvedValue([
      makeInstalled("io.github.a/srv", "1.0.0"),
      makeInstalled("io.github.b/srv", "1.0.0"),
    ]);
    getServer.mockResolvedValueOnce(makeEntry("io.github.a/srv", "1.0.0"))
      .mockRejectedValueOnce(new NotFoundError("io.github.b/srv"));
    await run();
    expect(output.join("")).not.toContain("up to date");
  });

  it("shows error row when registry is unavailable for one server but continues others", async () => {
    getInstalledServers.mockResolvedValue([
      makeInstalled("io.github.a/srv", "1.0.0"),
      makeInstalled("io.github.b/srv", "1.0.0"),
    ]);
    getServer
      // #92: a REAL NetworkError, not a bare Error. This test used to feed
      // `new Error("Network error")` — an input the client never produces — so
      // it asserted the label "unavailable" against a class the code could not
      // actually have classified. The dependency the code names, not a stand-in.
      .mockRejectedValueOnce(new NetworkError("boom", new Error("ECONNREFUSED")))
      .mockResolvedValueOnce(makeEntry("io.github.b/srv", "2.0.0"));
    await run();
    const text = output.join("");
    expect(text).toContain("io.github.a/srv");
    expect(text).toContain("unavailable");
    expect(text).toContain("io.github.b/srv");
    expect(text).toContain("2.0.0");
  });

  // #92: each registry failure class must report ITSELF. All four used to
  // collapse into the single label "Registry unavailable", which is true only
  // of NetworkError — so a delisted server (the E9a signal) and a registry that
  // answered with an unrecognised shape both sent the reader hunting a network
  // problem that did not exist.
  it("reports a 404 as a delisting, not as the registry being unavailable", async () => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", "1.0.0")]);
    getServer.mockRejectedValue(new NotFoundError("io.github.a/srv"));
    await run();
    const text = output.join("");
    expect(text).toMatch(/delisted/i);
    expect(text).not.toMatch(/unavailable/i);
  });

  it("reports an unparseable response as a response problem, not as unavailable", async () => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", "1.0.0")]);
    getServer.mockRejectedValue(new ValidationError("bad shape"));
    await run();
    const text = output.join("");
    expect(text).toMatch(/could not parse/i);
    expect(text).not.toMatch(/unavailable/i);
  });

  it("outputs valid JSON array with --json flag", async () => {
    getInstalledServers.mockResolvedValue([makeInstalled("io.github.a/srv", "1.0.0")]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", "2.0.0"));
    await run({ json: true });
    const parsed = JSON.parse(output.join("")) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    const first = parsed[0] as Record<string, unknown>;
    expect(first).toHaveProperty("name");
    expect(first).toHaveProperty("installedVersion");
    expect(first).toHaveProperty("latestVersion");
  });

  it("handles server with undefined installed trustScore gracefully", async () => {
    const server = makeInstalled("io.github.a/srv", "1.0.0");
    (server as Record<string, unknown>).trustScore = undefined;
    getInstalledServers.mockResolvedValue([server]);
    getServer.mockResolvedValue(makeEntry("io.github.a/srv", "1.0.0"));
    await run();
    expect(output.join("")).toContain("up to date");
  });
});

// ---------------------------------------------------------------------------
// No cross-version trust claim (regression removed 2026-08-12)
// ---------------------------------------------------------------------------

describe("handleOutdated — makes no claim about change since install", () => {
  // These use the REAL scanTier1 and the REAL computeTrustScore, deliberately.
  // The rest of this file mocks computeTrustScore to a single constant, which makes
  // both sides of any comparison equal and would have rendered the removed bug
  // invisible — the same self-concealing shape as the `--min-trust 70` / mocked-65
  // test corrected on 2026-08-12.
  //
  // The old code compared `s.trustScore` (frozen in servers.json) against a fresh
  // score. Measured on an UNCHANGED server, a store record written by `install`
  // with an external scanner held 80 against a fresh comparand of 60 — a permanent
  // false "regression: 80 → 60" on every run, forever.
  async function runReal(installed: InstalledServer, entry: ServerEntry, json = false) {
    const { handleOutdated } = await import("../../commands/outdated.js");
    const { scanTier1 } = await import("../../scanner/tier1.js");
    const { computeTrustScore } = await import("../../scanner/trust-score.js");
    const out: string[] = [];
    await handleOutdated({ json }, {
      getInstalledServers: async () => [installed],
      getServer: async () => entry,
      scanTier1,
      computeTrustScore,
      output: (t) => out.push(t),
    });
    return out.join("\n");
  }

  // An on-disk record as pre-fix mcpm actually wrote it — the extra key still
  // exists in real servers.json files, so feed the shape rather than the type.
  function legacyRecord(score: number): InstalledServer {
    return JSON.parse(JSON.stringify({
      name: "io.github.a/srv",
      version: "1.0.0",
      clients: ["claude-desktop"],
      installedAt: "2026-01-01T00:00:00Z",
      trustScore: score,
    })) as InstalledServer;
  }

  it("says nothing about trust for an up-to-date server, whatever an old servers.json stored", async () => {
    const text = await runReal(legacyRecord(80), makeEntry("io.github.a/srv", "1.0.0"));
    expect(text).toContain("mcpm store");
    expect(text).toContain("Check each client config separately");
    expect(text).not.toMatch(/regress/i);
    expect(text).not.toContain("→");
  });

  it("does not surface a row for an unchanged server just because the stored number is higher", async () => {
    // 80 stored vs a fresh score well below it: under the old comparison this row
    // entered the outdated list on `|| r.trustRegression` despite versionChange
    // being "none".
    const text = await runReal(legacyRecord(100), makeEntry("io.github.a/srv", "1.0.0"));
    expect(text).not.toContain("Publication version differences:");
  });

  it("--json keeps `latestLevel` raw and adds the display verdict beside it", async () => {
    // Uses the REAL scorer, so this is the shape a consumer actually receives. `outdated`
    // scores with `healthCheckPassed: null`, so its verdict was decided by a constant
    // (TODOS #43); the printed label now says so, while `latestLevel` stays exactly what
    // the scorer returned so an existing `--json` consumer keying off it keeps working.
    const text = await runReal(legacyRecord(80), makeEntry("io.github.a/srv", "2.0.0"), true);
    const rows = JSON.parse(text) as Array<Record<string, unknown>>;
    expect(["safe", "caution", "risky"]).toContain(rows[0].latestLevel);
    expect(typeof rows[0].latestLevelLabel).toBe("string");

    // And the human render must agree with the JSON it was built from — a table that
    // disagrees with `--json` is how two callers reach different conclusions.
    const human = await runReal(legacyRecord(80), makeEntry("io.github.a/srv", "2.0.0"));
    expect(human).toContain(rows[0].latestLevelLabel as string);
  });

  it("--json publishes no cross-version comparison fields, and keeps the honest ones", async () => {
    const text = await runReal(legacyRecord(80), makeEntry("io.github.a/srv", "2.0.0"), true);
    const rows = JSON.parse(text) as Array<Record<string, unknown>>;
    expect(Object.keys(rows[0])).not.toContain("trustRegression");
    expect(Object.keys(rows[0])).not.toContain("installedTrustScore");
    // The latest version's freshly-scanned figures are honestly computed — an
    // over-eager cleanup must not take these with it.
    expect(rows[0]).toHaveProperty("latestTrustScore");
    expect(rows[0]).toHaveProperty("latestLevel");
    expect(rows[0].versionChange).toBe("major");
  });

  it("strips ANSI/OSC control chars from server names, versions, and errors in human output, while keeping --json raw", async () => {
    const ESC = "\u001b";
    const BEL = "\u0007";
    const evilName = `ev${ESC}]0;PWNED${BEL}il`;
    const evilVer = `1.0.0${ESC}]0;VER${BEL}`;
    const evilLatest = `2.0.0${ESC}]0;LAT${BEL}`;
    const installed: InstalledServer = {
      name: evilName,
      version: evilVer,
      clients: ["claude-desktop"],
      installedAt: "2026-01-01T00:00:00Z",
    };

    const human = await runReal(installed, makeEntry(evilName, evilLatest));
    expect(human).not.toContain(BEL);
    expect(human).not.toContain(`${ESC}]`);
    expect(human).toContain("PWNED");

    const jsonOut = await runReal(installed, makeEntry(evilName, evilLatest), true);
    const rows = JSON.parse(jsonOut) as Array<{ name: string; installedVersion: string; latestVersion: string }>;
    expect(rows[0]!.name).toBe(evilName);
    expect(rows[0]!.installedVersion).toBe(evilVer);
    expect(rows[0]!.latestVersion).toBe(evilLatest);
  });
});
