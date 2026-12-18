import { describe, it, expect, vi } from "vitest";
import { handleLock } from "../../commands/lock.js";
import type { LockDeps, LockOptions } from "../../commands/lock.js";
import type { ServerEntry } from "../../registry/types.js";
import type { TrustScore } from "../../scanner/trust-score.js";
import { parse as parseYaml } from "yaml";
import { LockFileSchema } from "../../stack/schema.js";
import {
  MAX_MANIFEST_CONCURRENCY,
  MAX_MANIFEST_SERVERS,
  MAX_MANIFEST_TEXT_CHARS,
} from "../../stack/limits.js";
import { writeFile, mkdir, readFile } from "fs/promises";
import path from "path";
import os from "os";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeServerEntry(name: string, version: string): ServerEntry {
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
  };
}

const defaultTrustScore: TrustScore = {
  score: 75,
  maxPossible: 80,
  level: "safe",
  breakdown: {
    healthCheck: 15,
    staticScan: 40,
    externalScan: 0,
    registryMeta: 10,
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDeps(overrides: Partial<LockDeps> = {}): LockDeps {
  return {
    getServerVersions: vi.fn().mockResolvedValue([
      { version: "1.0.0" },
      { version: "1.1.0" },
      { version: "1.2.0" },
      { version: "2.0.0" },
    ]),
    getServer: vi.fn().mockImplementation((name: string, version?: string) =>
      Promise.resolve(makeServerEntry(name, version ?? "1.2.0"))
    ),
    scanTier1: vi.fn().mockReturnValue([]),
    fetchNpmIntegrity: vi.fn().mockResolvedValue(undefined),
    fetchNpmProvenance: vi.fn().mockResolvedValue(undefined),
    checkScannerAvailable: vi.fn().mockResolvedValue(false),
    scanTier2: vi.fn().mockResolvedValue([]),
    computeTrustScore: vi.fn().mockReturnValue(defaultTrustScore),
    writeLockFile: vi.fn().mockResolvedValue(undefined),
    output: vi.fn(),
    ...overrides,
  };
}

async function writeTempStackFile(
  content: string,
  fileName = "mcpm.yaml"
): Promise<string> {
  const dir = await import("fs/promises").then((fs) =>
    fs.mkdtemp(path.join(os.tmpdir(), "mcpm-lock-test-"))
  );
  const filePath = path.join(dir, fileName);
  await writeFile(filePath, content, "utf-8");
  return filePath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleLock", () => {
  it("resolves versions and writes a valid lock file", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/my-server:
    version: "^1.0.0"
`);

    const deps = makeDeps();
    await handleLock({ stackFile: stackPath }, deps);

    expect(deps.writeLockFile).toHaveBeenCalledTimes(1);
    const [lockPath, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(lockPath).toContain("mcpm-lock.yaml");

    const parsed = parseYaml(content);
    const result = LockFileSchema.safeParse(parsed);
    expect(result.success).toBe(true);
    if (result.success) {
      const locked = result.data.servers["io.github.test/my-server"];
      expect("version" in locked).toBe(true);
      if ("version" in locked) {
        expect(locked.version).toBe("1.2.0"); // ^1.0.0 → highest 1.x
      }
    }
  });

  it("rejects an over-limit stack before scanner or registry work", async () => {
    const declarations = Array.from(
      { length: MAX_MANIFEST_SERVERS + 1 },
      (_, i) => `  server-${i}:\n    version: latest\n`
    ).join("");
    const stackPath = await writeTempStackFile(
      `version: "1"\nservers:\n${declarations}`
    );
    const deps = makeDeps();

    await expect(handleLock({ stackFile: stackPath }, deps)).rejects.toThrow(/Too many servers/);

    expect(deps.checkScannerAvailable).not.toHaveBeenCalled();
    expect(deps.getServerVersions).not.toHaveBeenCalled();
    expect(deps.getServer).not.toHaveBeenCalled();
    expect(deps.scanTier2).not.toHaveBeenCalled();
    expect(deps.writeLockFile).not.toHaveBeenCalled();
  });

  it.each([
    { limit: "field", count: 1, length: MAX_MANIFEST_TEXT_CHARS + 1 },
    { limit: "byte", count: 16, length: MAX_MANIFEST_TEXT_CHARS },
  ])("preserves the previous lock when generated YAML exceeds the $limit limit", async ({ count, length }) => {
    const servers = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`server-${i}`, { version: "latest" }])
    );
    const deps = makeDeps({
      readStackFile: async () => ({ version: "1", servers }),
      readExistingLock: async () => ({
        lockfileVersion: 1, lockedAt: "2026-04-05",
        servers: Object.fromEntries(Object.keys(servers).map(name => [name, { url: "https://fixture.invalid" }])),
      }),
      fetchNpmIntegrity: async () => ({ npmVersion: "1.2.0", integrity: "a".repeat(length) }),
    });

    await expect(handleLock({}, deps)).rejects.toThrow(/lock file/i);
    expect(deps.writeLockFile).not.toHaveBeenCalled();
  });

  it("bounds concurrent resolution while retaining every legitimate server", async () => {
    const count = MAX_MANIFEST_CONCURRENCY * 2 + 1;
    const servers = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`server-${i}`, { version: "latest" }])
    );
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getServer = vi.fn(async (name: string, version?: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await gate;
      active--;
      return makeServerEntry(name, version ?? "1.0.0");
    });
    const deps = makeDeps({
      readStackFile: vi.fn().mockResolvedValue({ version: "1", servers }),
      getServer,
    });

    const pending = handleLock({ stackFile: "mcpm.yaml" }, deps);
    await vi.waitFor(() => {
      expect(getServer).toHaveBeenCalledTimes(MAX_MANIFEST_CONCURRENCY);
    });
    expect(maxActive).toBe(MAX_MANIFEST_CONCURRENCY);
    release();
    await pending;

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const lock = LockFileSchema.parse(parseYaml(content));
    expect(Object.keys(lock.servers)).toEqual(Object.keys(servers));
    expect(maxActive).toBeLessThanOrEqual(MAX_MANIFEST_CONCURRENCY);
  });

  it("resolves semver ranges using getServerVersions", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/server-a:
    version: "~1.0.0"
`);

    const deps = makeDeps({
      getServerVersions: vi.fn().mockResolvedValue([
        { version: "1.0.0" },
        { version: "1.0.5" },
        { version: "1.1.0" },
      ]),
    });

    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const parsed = parseYaml(content);
    const locked = parsed.servers["io.github.test/server-a"];
    expect(locked.version).toBe("1.0.5"); // ~1.0.0 → highest 1.0.x
  });

  it('never calls getServerVersions when version is "latest"', async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/latest-server:
    version: "latest"
`);

    const deps = makeDeps();
    await handleLock({ stackFile: stackPath }, deps);

    // "latest" only ever needs the registry's own isLatest pointer
    // (getServer) — the listing endpoint has nothing to add and must never
    // be called on this majority path (maintainer backlog #91).
    expect(deps.getServerVersions).not.toHaveBeenCalled();
    expect(deps.getServer).toHaveBeenCalledWith("io.github.test/latest-server");

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const parsed = parseYaml(content);
    const locked = parsed.servers["io.github.test/latest-server"];
    expect(locked.version).toBe("1.2.0");
  });

  it("falls back to the single latest version AND announces it when getServerVersions fails for a range", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/range-server:
    version: "~1.2.0"
`);

    const deps = makeDeps({
      getServerVersions: vi
        .fn()
        .mockRejectedValue(new Error("Invalid versions response: bad shape")),
      getServer: vi
        .fn()
        .mockImplementation((name: string) => Promise.resolve(makeServerEntry(name, "1.2.0"))),
    });

    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const parsed = parseYaml(content);
    const locked = parsed.servers["io.github.test/range-server"];
    // Fell back to the single latest version, which happens to satisfy ~1.2.0.
    expect(locked.version).toBe("1.2.0");

    // Never silent again: the fallback must announce itself, naming the
    // server and the underlying error (maintainer backlog #91).
    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("could not list versions for io.github.test/range-server");
    expect(outputCalls).toContain("Invalid versions response: bad shape");
    expect(outputCalls).toContain("falling back to the latest version only");
  });

  it("strips terminal escapes from the registry-echoed error in the fallback notice", async () => {
    // err.message on this path can carry registry-controlled text (a Zod
    // issue dump of the body, or a 404 body echo), so it goes through
    // sanitizeForTerminal before reaching stdout.
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/range-server:
    version: "~1.2.0"
`);

    const deps = makeDeps({
      getServerVersions: vi
        .fn()
        .mockRejectedValue(new Error("bad shape \x1b[31mRED\x1b[0m\x07 end")),
    });

    await handleLock({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("could not list versions for io.github.test/range-server: bad shape RED end");
    expect(outputCalls).not.toContain("\x1b");
    expect(outputCalls).not.toContain("\x07");
  });

  it("does not announce a fallback when the fallback fetch itself fails (unknown server 404s both)", async () => {
    // The live registry 404s /versions for a server that does not exist, and
    // /versions/latest 404s right behind it. The user must see exactly what
    // 0.40.1 showed — "Failed: <name> — Server not found" — and NOT a
    // "falling back to the latest version only" notice describing a fallback
    // that never happened.
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/missing:
    version: "^1.0.0"
`);

    const notFound = () => Promise.reject(new Error("Server not found: io.github.test/missing"));
    const deps = makeDeps({
      getServerVersions: vi.fn().mockImplementation(notFound),
      getServer: vi.fn().mockImplementation(notFound),
    });

    await expect(handleLock({ stackFile: stackPath }, deps)).rejects.toThrow(
      "1 server(s) failed to resolve"
    );

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain(
      "  Failed: io.github.test/missing — Server not found: io.github.test/missing"
    );
    expect(outputCalls).not.toContain("could not list versions");
    expect(outputCalls).not.toContain("falling back");
  });

  it("reports the real version list when a successfully-fetched list matches nothing — no fallback, no notice", async () => {
    // Pins 3f77a41: the builder's first cut wrapped resolveVersion inside the
    // fetch's try/catch, so a range that legitimately matched nothing fell into
    // the fallback and printed the very "only version available" message this
    // fix removes. Found by live dogfood, not by the suite — so pin it here.
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/range-server:
    version: "^9.0.0"
`);

    const deps = makeDeps({
      getServerVersions: vi
        .fn()
        .mockResolvedValue([{ version: "1.0.0" }, { version: "1.2.0" }]),
    });

    await expect(handleLock({ stackFile: stackPath }, deps)).rejects.toThrow(
      "1 server(s) failed to resolve"
    );

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    // Anchored on the "Failed:" line: under the regression the NOTICE echoes
    // resolveVersion's message too, so a bare toContain would pass either way.
    expect(outputCalls).toContain(
      '  Failed: io.github.test/range-server — No version satisfies "^9.0.0" for "io.github.test/range-server". Available: 1.2.0, 1.0.0'
    );
    expect(outputCalls).not.toContain("could not list versions");
    expect(outputCalls).not.toContain("only version available");
    expect(deps.writeLockFile).not.toHaveBeenCalled();
  });

  it("pins URL entries directly without version resolution", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  my-internal:
    url: "https://internal.company.com/mcp"
`);

    const deps = makeDeps();
    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const parsed = parseYaml(content);
    const locked = parsed.servers["my-internal"];
    expect(locked.url).toBe("https://internal.company.com/mcp");
    expect(locked.version).toBeUndefined();
    // No registry calls for URL entries
    expect(deps.getServerVersions).not.toHaveBeenCalled();
  });

  it("includes trust score snapshot in lock file", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/scored:
    version: "1.0.0"
`);

    const deps = makeDeps();
    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const parsed = parseYaml(content);
    const locked = parsed.servers["io.github.test/scored"];
    expect(locked.trust).toBeDefined();
    expect(locked.trust.score).toBe(75);
    expect(locked.trust.maxPossible).toBe(80);
    expect(locked.trust.level).toBe("safe");
  });

  // Round-2 review, reproduced by execution: the lock path was derived with an
  // anchored, case-sensitive /\.yaml$/ replace, so any stack path not ending in
  // exactly ".yaml" came back UNCHANGED ⇒ lockPath === stackPath ⇒ `mcpm lock`
  // wrote the lock OVER the user's stack file, destroying their server
  // declarations, and reported "Locked 1 servers" with exit 0.
  //
  // The expected lock NAME is asserted exactly, not just "contains -lock": the first
  // fix normalised every extension onto `-lock.yaml`, which passed a `toContain`
  // check while quietly making sibling stacks share one lock file.
  it.each([
    ["mcpm.yml", "mcpm-lock.yml"],
    ["mcpm.YAML", "mcpm-lock.YAML"],
    ["stack.Yml", "stack-lock.Yml"],
  ])(
    "derives a distinct lock path for %s and leaves the stack file intact",
    async (fileName, expectedLockName) => {
      const stackPath = await writeTempStackFile(
        `
version: "1"
servers:
  io.github.test/a:
    version: "1.0.0"
`,
        fileName,
      );
      const before = await readFile(stackPath, "utf8");
      const deps = makeDeps();

      await handleLock({ stackFile: stackPath }, deps);

      const [lockPath] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(lockPath).not.toBe(stackPath);
      expect(path.basename(lockPath as string)).toBe(expectedLockName);
      expect(await readFile(stackPath, "utf8")).toBe(before);
    },
  );

  it("appends rather than collides for an extensionless stack file", async () => {
    // Nothing to strip, so the old code returned the path unchanged and destroyed
    // it. Appending unconditionally makes collision unrepresentable. No extension is
    // invented: `stack` -> `stack-lock`, because defaulting to `.yaml` would put
    // `stack` and `stack.yaml` back onto one lock path.
    const stackPath = await writeTempStackFile(
      `
version: "1"
servers:
  io.github.test/a:
    version: "1.0.0"
`,
      "stack",
    );
    const before = await readFile(stackPath, "utf8");
    const deps = makeDeps();

    await handleLock({ stackFile: stackPath }, deps);

    const [lockPath] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(lockPath).toBe(`${stackPath}-lock`);
    expect(await readFile(stackPath, "utf8")).toBe(before);
  });

  // Post-merge review #8: the strip-and-append derivation was not injective, so two
  // stack files that differ only by extension shared ONE lock path. Locking the
  // scratch copy overwrote the production lock — discarding its trust snapshots and
  // sticky provenance baselines — and reported success. Locking each of three
  // siblings in ONE directory must touch three different files.
  it("gives sibling stack files in one directory distinct lock paths", async () => {
    const body = `
version: "1"
servers:
  io.github.test/a:
    version: "1.0.0"
`;
    const dir = await import("fs/promises").then((fs) =>
      fs.mkdtemp(path.join(os.tmpdir(), "mcpm-lock-siblings-"))
    );
    const lockPaths: string[] = [];

    for (const fileName of ["mcpm.yaml", "mcpm.yml", "mcpm.YAML"]) {
      const stackPath = path.join(dir, fileName);
      await writeFile(stackPath, body, "utf8");
      const deps = makeDeps();
      await handleLock({ stackFile: stackPath }, deps);
      const [lockPath] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
      lockPaths.push(lockPath as string);
    }

    expect(new Set(lockPaths).size).toBe(3);
  });

  it("records externalScanCredit = the external bucket in the snapshot (#35)", async () => {
    // Load-bearing for #35: without this field on a scanner-credited lock, the
    // drop tripwire cannot recover the native baseline. A non-zero external bucket
    // means this fails if lock.ts stops writing the field or hardcodes 0 — the
    // mutation the reviewer showed the rest of the suite does not catch.
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/scanned:
    version: "1.0.0"
`);
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue({
        score: 93,
        maxPossible: 100,
        level: "safe",
        breakdown: { healthCheck: 15, staticScan: 40, externalScan: 18, registryMeta: 10 },
      } satisfies TrustScore),
    });

    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const locked = parseYaml(content).servers["io.github.test/scanned"];
    expect(locked.trust.maxPossible).toBe(100);
    expect(locked.trust.externalScanCredit).toBe(18);
  });

  it("records dropCheckNativeScore from breakdown.nativeRegistryMeta, not registryMeta (#41)", async () => {
    // A scenario the mutation could hide: registryMeta and nativeRegistryMeta
    // DIVERGE (an external-only critical zeroed the displayed bucket but not the
    // native one). If lock.ts read the wrong field, or hardcoded a passthrough
    // of `score - externalScanCredit`, this would record 40 (10+30+0) instead
    // of 50 (10+30+10).
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/scanned:
    version: "1.0.0"
`);
    const deps = makeDeps({
      computeTrustScore: vi.fn().mockReturnValue({
        score: 40, // 10 + 30 + 0 (externalScan, critical) + 0 (registryMeta, collateral)
        maxPossible: 100,
        level: "caution",
        breakdown: {
          healthCheck: 10,
          staticScan: 30,
          externalScan: 0,
          registryMeta: 0,
          nativeRegistryMeta: 10, // no NATIVE finding capped it
        },
      } satisfies TrustScore),
    });

    await handleLock({ stackFile: stackPath }, deps);

    const [, content] = (deps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const locked = parseYaml(content).servers["io.github.test/scanned"];
    expect(locked.trust.dropCheckNativeScore).toBe(50);
  });

  it("throws when mcpm.yaml does not exist", async () => {
    const deps = makeDeps();
    await expect(
      handleLock({ stackFile: "/nonexistent/mcpm.yaml" }, deps)
    ).rejects.toThrow("Stack file not found");
  });

  it("keeps resolving past a failure, but refuses to write the truncated lock", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/good-server:
    version: "^1.0.0"
  io.github.test/bad-server:
    version: "^1.0.0"
`);

    let callCount = 0;
    const deps = makeDeps({
      getServerVersions: vi.fn().mockImplementation((name: string) => {
        callCount++;
        if (name === "io.github.test/bad-server") {
          return Promise.reject(new Error("Network timeout"));
        }
        return Promise.resolve([
          { version: "1.0.0" },
          { version: "1.2.0" },
        ]);
      }),
      getServer: vi.fn().mockImplementation((name: string) => {
        if (name === "io.github.test/bad-server") {
          return Promise.reject(new Error("Network timeout"));
        }
        return Promise.resolve(makeServerEntry(name, "1.2.0"));
      }),
    });

    await expect(handleLock({ stackFile: stackPath }, deps)).rejects.toThrow(
      /1 server\(s\) failed to resolve.*left unchanged[\s\S]*readable lock.*mcpm verify.*missing.*stack/i
    );

    // Preserve the prior lock even when the stack is available for coverage checks.
    expect(deps.writeLockFile).not.toHaveBeenCalled();

    // ...but resolution still CONTINUED past the failure — both servers were
    // attempted and both outcomes reported. That half of the old contract stands.
    expect(callCount).toBe(2);
    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("Failed: io.github.test/bad-server");
    expect(outputCalls).toContain("Network timeout");
    // The good server resolved fine — but nothing about it was written or claimed.
    expect(outputCalls).not.toContain("Locked");
  });

  it("writes nothing when EVERY server fails to resolve", async () => {
    // Regression (the empty-lock fail-open): 0.27.0 printed "Locked 0 servers to
    // mcpm-lock.yaml" and exited 0 here, leaving `servers: {}` on disk — after
    // which `mcpm verify` printed "✓ 0 npm servers verified" and also exited 0.
    // A CI gate reported success having verified nothing at all.
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/a:
    version: "^1.0.0"
  io.github.test/b:
    version: "^1.0.0"
`);

    const deps = makeDeps({
      getServerVersions: vi.fn().mockRejectedValue(new Error("Server not found")),
      getServer: vi.fn().mockRejectedValue(new Error("Server not found")),
    });

    await expect(handleLock({ stackFile: stackPath }, deps)).rejects.toThrow(
      /2 server\(s\) failed to resolve/
    );
    expect(deps.writeLockFile).not.toHaveBeenCalled();
  });

  it("still writes the lock when every server resolves", async () => {
    const stackPath = await writeTempStackFile(`
version: "1"
servers:
  io.github.test/good-server:
    version: "^1.0.0"
`);
    const deps = makeDeps();
    await handleLock({ stackFile: stackPath }, deps);
    expect(deps.writeLockFile).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// F4 — release-age cooldown threading (lock/up snapshot symmetry)
// ---------------------------------------------------------------------------

describe("handleLock — release-age cooldown (F4)", () => {
  // Fixed clock — these tests never read the wall clock.
  const NOW = new Date("2026-06-10T00:00:00Z").getTime();
  const HOUR_MS = 60 * 60 * 1000;

  /** Entry whose official meta carries the given publishedAt; undefined drops _meta entirely. */
  function entryPublishedAt(
    name: string,
    version: string,
    publishedAt: string | undefined
  ): ServerEntry {
    const base = makeServerEntry(name, version);
    if (publishedAt === undefined) return base;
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

  function makeAgeDeps(publishedAt: string | undefined): LockDeps {
    return makeDeps({
      getServer: vi.fn().mockImplementation((name: string, version?: string) =>
        Promise.resolve(entryPublishedAt(name, version ?? "1.2.0", publishedAt))
      ),
      now: () => NOW,
    });
  }

  function findingsPassedToScore(deps: LockDeps) {
    const spy = deps.computeTrustScore as ReturnType<typeof vi.fn>;
    return spy.mock.calls[0][0].findings as { type: string; severity: string }[];
  }

  const basicStack = `
version: "1"
servers:
  io.github.test/my-server:
    version: "^1.0.0"
`;

  it("includes the release-cooldown finding in the snapshot score for a fresh release", async () => {
    // Symmetry: the lock-time snapshot must carry the same penalty `up`
    // re-scores with, or blockOnScoreDrop trips spuriously on every up.
    const stackPath = await writeTempStackFile(basicStack);
    const deps = makeAgeDeps(new Date(NOW - 2 * HOUR_MS).toISOString());

    await handleLock({ stackFile: stackPath }, deps);

    expect(
      findingsPassedToScore(deps).some(
        (f) => f.type === "release-cooldown" && f.severity === "medium"
      )
    ).toBe(true);
  });

  it("threads stack policy minReleaseAgeHours into the assessment threshold", async () => {
    const policyStack = `
version: "1"
policy:
  minReleaseAgeHours: 72
servers:
  io.github.test/my-server:
    version: "^1.0.0"
`;
    const publishedAt = new Date(NOW - 48 * HOUR_MS).toISOString();

    // 48h-old release is within a 72h policy threshold → finding present.
    const policyPath = await writeTempStackFile(policyStack);
    const policyDeps = makeAgeDeps(publishedAt);
    await handleLock({ stackFile: policyPath }, policyDeps);
    expect(
      findingsPassedToScore(policyDeps).some((f) => f.type === "release-cooldown")
    ).toBe(true);

    // Same release under the 24h default (no policy) → aged, no finding.
    const defaultPath = await writeTempStackFile(basicStack);
    const defaultDeps = makeAgeDeps(publishedAt);
    await handleLock({ stackFile: defaultPath }, defaultDeps);
    expect(
      findingsPassedToScore(defaultDeps).some((f) => f.type === "release-cooldown")
    ).toBe(false);
  });

  it("emits no finding for old or absent publishedAt and keeps the lockfile shape", async () => {
    // Old release → aged, no finding.
    const oldPath = await writeTempStackFile(basicStack);
    const oldDeps = makeAgeDeps(new Date(NOW - 60 * 24 * HOUR_MS).toISOString());
    await handleLock({ stackFile: oldPath }, oldDeps);
    expect(
      findingsPassedToScore(oldDeps).some((f) => f.type === "release-cooldown")
    ).toBe(false);

    // Absent timestamp → score fail-open, no finding (lock never gates).
    const absentPath = await writeTempStackFile(basicStack);
    const absentDeps = makeAgeDeps(undefined);
    await handleLock({ stackFile: absentPath }, absentDeps);
    expect(
      findingsPassedToScore(absentDeps).some((f) => f.type === "release-cooldown")
    ).toBe(false);

    // Lockfile shape unchanged: still a valid LockFileSchema document.
    const [, content] = (absentDeps.writeLockFile as ReturnType<typeof vi.fn>).mock.calls[0];
    const result = LockFileSchema.safeParse(parseYaml(content));
    expect(result.success).toBe(true);
  });
});
