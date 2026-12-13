import { describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import { handleDiff, registerDiffCommand } from "../../commands/diff.js";
import { resolveInstallEntry } from "../../commands/install.js";
import type { DiffDeps } from "../../commands/diff.js";
import type { ClientId } from "../../config/paths.js";
import type { McpServerEntry } from "../../config/adapters/index.js";
import { writeFile, mkdtemp } from "fs/promises";
import path from "path";
import os from "os";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAdapter(servers: Record<string, McpServerEntry> = {}) {
  return { read: vi.fn().mockResolvedValue({ ...servers }) };
}

function makeDeps(overrides: Partial<DiffDeps> = {}): DiffDeps {
  return {
    detectClients: vi.fn<() => Promise<ClientId[]>>().mockResolvedValue(["claude-desktop"]),
    getAdapter: vi.fn().mockReturnValue(makeAdapter()),
    getPath: vi.fn().mockReturnValue("/mock/config.json"),
    output: vi.fn(),
    ...overrides,
  };
}

async function writeStackAndLock(
  stackYaml: string,
  lockYaml: string
): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-diff-test-"));
  await writeFile(path.join(dir, "mcpm.yaml"), stackYaml, "utf-8");
  await writeFile(path.join(dir, "mcpm-lock.yaml"), lockYaml, "utf-8");
  return path.join(dir, "mcpm.yaml");
}

const basicStack = `
version: "1"
servers:
  io.github.test/server-a:
    version: "^1.0.0"
`;

const basicLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "1.2.0"
    registryType: npm
    identifier: "@test/server-a"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleDiff", () => {
  it("shows missing servers (in yaml but not installed)", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps(); // empty installed

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("Missing (in the selected stack");
    expect(outputCalls).toContain("server-a");
  });

  it("shows extra servers (installed but not in yaml)", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": { command: "npx", args: ["-y", "server-a"] },
          "extra-server": { command: "npx", args: ["-y", "extra"] },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("Extra (configured but not in the selected stack");
    expect(outputCalls).toContain("extra-server");
  });

  it.each([
    ["1.2.0", "match"],
    ["2.0.0", "mismatch"],
  ])("qualifies the first client's package version %s in text and JSON", async (version, status) => {
    const stackPath = await writeStackAndLock(
      basicStack,
      basicLock.replace("    trust:", '    packageVersion: "2.0.0"\n    trust:'),
    );
    const output = vi.fn();
    const deps = makeDeps({
      detectClients: async () => ["cursor", "claude-desktop"],
      getAdapter: (client) => makeAdapter({
        "io.github.test/server-a": {
          command: "npx", args: ["@test/server-a@" + (client === "cursor" ? version : "3.0.0")],
        },
      }),
      output,
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);
    const [row] = JSON.parse(output.mock.calls[0][0]);
    expect(row).toMatchObject({ status, clients: ["cursor", "claude-desktop"] });
    expect(row.detail).toContain("locked publication 1.2.0");
    expect(row.detail).toContain("cursor only");
    expect(row.detail).toContain("package " + version);
    expect(row.detail).toContain("packageVersion not checked");

    output.mockClear();
    await handleDiff({ stackFile: stackPath }, deps);
    const text = output.mock.calls.map(([line]) => line).join("\n");
    expect(text).toContain(row.detail);
    expect(text).not.toMatch(/in sync/i);
  });

  it("warns in help that generated PyPI pins are not compared", () => {
    const program = new Command();
    registerDiffCommand(program);
    const help = program.commands[0].helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("first readable");
    expect(help).toContain("cannot read PyPI pins of the form identifier===version");
  });

  it.each(["2.0.0", "9.0.0"])("reports a generated PyPI pin at %s as unverifiable", async version => {
    const name = "io.github.test/server-a";
    const identifier = "example-app";
    const entry = resolveInstallEntry({ server: {
      name, version: "1.2.0",
      packages: [{ registryType: "pypi", identifier, version, environmentVariables: [] }],
    } }, "cursor");
    expect(entry.args).toEqual([`${identifier}===${version}`]);
    const lock = basicLock.replace("registryType: npm", "registryType: pypi")
      .replace('identifier: "@test/server-a"', 'identifier: example-app\n    packageVersion: "2.0.0"');
    const stackFile = await writeStackAndLock(basicStack, lock);
    const output = vi.fn();
    const deps = makeDeps({
      detectClients: async () => ["cursor"],
      getAdapter: () => makeAdapter({ [name]: entry }),
      output,
    });
    await handleDiff({ stackFile, json: true }, deps);
    const [row] = JSON.parse(output.mock.calls[0][0]);
    expect(row.status).toBe("match");
    expect(row.detail).toContain("package version not verifiable");
  });

  it("shows the locked trust score when the package version is unknown", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": { command: "npx", args: ["-y", "server-a"] },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("No mismatch detected");
    expect(outputCalls).toContain("locked publication 1.2.0");
    expect(outputCalls).toContain("locked trust 75/80");
  });

  it("outputs JSON with --json flag", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": { command: "npx", args: ["-y", "server-a"] },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);

    const outputCall = (deps.output as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const parsed = JSON.parse(outputCall);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].name).toBe("io.github.test/server-a");
    expect(parsed[0].status).toBe("match");
  });

  it.each([
    ["claude-desktop", "cursor"],
    ["cursor", "claude-desktop"],
  ] as const)("attributes remote endpoint drift when %s is detected first", async (first, second) => {
    const expected = "https://user:stack-secret@one.example/mcp?token=lock-secret";
    const different = "https://other:client-secret@two.example/mcp?key=installed-secret";
    const stackPath = await writeStackAndLock(
      `version: "1"\nservers:\n  remote: { url: "${expected}" }\n`,
      `lockfileVersion: 1\nlockedAt: "2026-04-05T10:00:00Z"\nservers:\n  remote: { url: "${expected}" }\n`,
    );
    const output = vi.fn();
    const deps = makeDeps({
      detectClients: async () => [first, second],
      getAdapter: (id) => makeAdapter({ remote: { url: id === "cursor" ? different : expected } }),
      output,
    });
    await handleDiff({ stackFile: stackPath, json: true }, deps);
    const json = output.mock.calls[0][0];
    expect(JSON.parse(json)).toEqual(expect.arrayContaining([
      { name: "remote", status: "match", detail: "installed", clients: ["claude-desktop"] },
      { name: "remote", status: "mismatch", detail: "remote endpoint differs", clients: ["cursor"] },
    ]));
    output.mockClear();
    await handleDiff({ stackFile: stackPath }, deps);
    const human = output.mock.calls.map(([line]) => line).join("\n");
    expect(human).toContain("remote endpoint differs [cursor]");
    expect(human).toContain("installed [claude-desktop]");
    expect(json + human).not.toMatch(/one\.example|two\.example|secret/);
  });

  it.each([
    [{ command: "node" }, "installed transport differs from remote URL"],
    [{ url: "https://locked.example/mcp" }, "declared and locked remote endpoints differ"],
  ] as const)("reports remote transport or lock drift without printing the endpoint", async (entry, detail) => {
    const locked = "https://locked.example/mcp";
    const declared = "command" in entry ? locked : "https://declared.example/mcp";
    const stackPath = await writeStackAndLock(
      `version: "1"\nservers:\n  remote: { url: "${declared}" }\n`,
      `lockfileVersion: 1\nlockedAt: "2026-04-05T10:00:00Z"\nservers:\n  remote: { url: "${locked}" }\n`,
    );
    const output = vi.fn();
    const deps = makeDeps({ getAdapter: () => makeAdapter({ remote: entry }), output });
    await handleDiff({ stackFile: stackPath, json: true }, deps);
    expect(JSON.parse(output.mock.calls[0][0])).toEqual([
      { name: "remote", status: "mismatch", detail, clients: ["claude-desktop"] },
    ]);
  });

  it("shows a missing remote server without disclosing its URL", async () => {
    const urlStack = `
version: "1"
servers:
  my-remote:
    url: "https://user:secret@internal.company.com/mcp?token=secret"
`;
    const urlLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  my-remote:
    url: "https://user:secret@internal.company.com/mcp?token=secret"
`;
    const stackPath = await writeStackAndLock(urlStack, urlLock);
    const deps = makeDeps(); // empty installed

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("Missing");
    expect(outputCalls).toContain("remote URL (locked)");
    expect(outputCalls).not.toMatch(/internal\.company\.com|secret/);
  });

  it("shows 'no servers to compare' when stack file and clients are empty", async () => {
    const emptyStack = `
version: "1"
servers: {}
`;
    const emptyLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers: {}
`;
    const stackPath = await writeStackAndLock(emptyStack, emptyLock);
    const deps = makeDeps();

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("No servers to compare");
  });

  // Fix #7: when the installed version is recoverable from config (OCI image:tag)
  // and differs from the locked version, report a mismatch (not "match").
  it.each(["1.0.0", "v1.2.0", "stable"])("shows the literal mismatched OCI tag %s", async (tag) => {
    const ociLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "v2.0.0"
    registryType: oci
    identifier: "ghcr.io/test/server-a"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;
    const stackPath = await writeStackAndLock(basicStack, ociLock);
    const output = vi.fn();
    const deps = makeDeps({
      output,
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": {
            command: "docker",
            args: ["run", "--rm", "-i", `ghcr.io/test/server-a:${tag}`],
          },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);

    const [row] = JSON.parse(output.mock.calls[0][0]);
    expect(row.status).toBe("mismatch");
    expect(row.detail).toContain(`locked publication v2.0.0, package ${tag} (`);

    output.mockClear();
    await handleDiff({ stackFile: stackPath }, deps);
    expect(output).toHaveBeenCalledWith(expect.stringContaining(row.detail));
  });

  it("shows mismatch section in human-readable output", async () => {
    const ociLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "2.0.0"
    registryType: oci
    identifier: "ghcr.io/test/server-a"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;
    const stackPath = await writeStackAndLock(basicStack, ociLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": {
            command: "docker",
            args: ["run", "--rm", "-i", "ghcr.io/test/server-a:1.0.0"],
          },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const outputCalls = (deps.output as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .join("\n");
    expect(outputCalls).toContain("Mismatch");
    expect(outputCalls).toContain("1 mismatched");
  });

  // Fix #7: when the installed version is NOT recoverable from config (npm
  // without a pinned version), do NOT emit a false mismatch — stay "match".
  it("does not flag a mismatch when the installed version is not verifiable", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          "io.github.test/server-a": { command: "npx", args: ["-y", "@test/server-a"] },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);

    const parsed = JSON.parse(
      (deps.output as ReturnType<typeof vi.fn>).mock.calls[0][0]
    ) as Array<{ name: string; status: string; detail: string }>;
    const row = parsed.find((e) => e.name === "io.github.test/server-a")!;
    expect(row.status).toBe("match");
    expect(row.detail).toContain("version not verifiable");
  });

  // Fix #3: a SCOPED npm identifier whose pinned version in config differs from
  // the lock must report a mismatch — guards extractInstalledVersion's
  // lastIndexOf('@') logic (the leading scope '@' must not be treated as the
  // version separator).
  it("flags version mismatch for a scoped npm package (installed @scope/pkg@1.2.0 vs lock 1.3.0)", async () => {
    const scopedLock = `
lockfileVersion: 1
lockedAt: "2026-04-05T10:00:00Z"
servers:
  io.github.test/server-a:
    version: "1.3.0"
    registryType: npm
    identifier: "@scope/pkg"
    trust:
      score: 75
      maxPossible: 80
      level: safe
      assessedAt: "2026-04-05T10:00:00Z"
`;
    const stackPath = await writeStackAndLock(basicStack, scopedLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeAdapter({
          // installed pins @scope/pkg@1.2.0 but lock says 1.3.0
          "io.github.test/server-a": {
            command: "npx",
            args: ["-y", "@scope/pkg@1.2.0"],
          },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);

    const parsed = JSON.parse(
      (deps.output as ReturnType<typeof vi.fn>).mock.calls[0][0]
    ) as Array<{ name: string; status: string; detail: string }>;
    const row = parsed.find((e) => e.name === "io.github.test/server-a")!;
    expect(row.status).toBe("mismatch");
    expect(row.detail).toContain("1.3.0");
    expect(row.detail).toContain("1.2.0");
  });

  it("throws when no lock file exists", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-diff-nolock-"));
    const stackPath = path.join(dir, "mcpm.yaml");
    await writeFile(stackPath, basicStack, "utf-8");

    const deps = makeDeps();
    await expect(handleDiff({ stackFile: stackPath }, deps)).rejects.toThrow(
      "No lock file found"
    );
  });
});

// ---------------------------------------------------------------------------
// #59: a declared server whose client entry read() dropped for failing shape
// validation was reported "missing" — a false statement that sends the user to
// `mcpm up` to re-install over an entry they only need to fix.
// ---------------------------------------------------------------------------

function makeSkippingAdapter(skip: string[], servers: Record<string, McpServerEntry> = {}) {
  return {
    read: vi.fn().mockImplementation(async (_p: string, onSkip?: (n: string) => void) => {
      for (const n of skip) onSkip?.(n);
      return { ...servers };
    }),
  };
}

describe("handleDiff — malformed entries", () => {
  it("reports a declared-but-unreadable entry as unreadable, not missing", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeSkippingAdapter(["io.github.test/server-a"])),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("Unreadable");
    expect(text).toMatch(/1 unreadable/);
    // The false claim: it must not be listed under Missing.
    expect(text).not.toMatch(/Missing \(in the selected stack/);
  });

  it("surfaces an UNDECLARED unreadable entry (in neither loop otherwise)", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(
        makeSkippingAdapter(["some-other-server"], {
          "io.github.test/server-a": { command: "npx", args: ["-y", "@test/server-a@1.2.0"] },
        })
      ),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("some-other-server");
    expect(text).toMatch(/1 unreadable/);
  });

  it("emits status \"unreadable\" under --json", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeSkippingAdapter(["io.github.test/server-a"])),
    });

    await handleDiff({ stackFile: stackPath, json: true }, deps);

    const parsed = JSON.parse((deps.output as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    const row = parsed.find((e: { name: string }) => e.name === "io.github.test/server-a");
    expect(row.status).toBe("unreadable");
    expect(row.clients).toEqual(["claude-desktop"]);
  });

  it("still reports a genuinely absent server as missing (negative control)", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(makeSkippingAdapter([])) });

    await handleDiff({ stackFile: stackPath }, deps);

    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("Missing");
    expect(text).not.toContain("Unreadable");
  });
});

describe("handleDiff — malformed in one client, VALID in another", () => {
  it("reports the unreadable copy alongside the readable one", async () => {
    // Regression this closes: gating on `installed.has(name)` meant NEITHER
    // loop fired, and because diff passes its own onSkip the default stderr
    // warning was gone too — "1 in sync" over a config it could not read,
    // with nothing on either stream. Worse than the behaviour it replaced.
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      detectClients: vi
        .fn<() => Promise<ClientId[]>>()
        .mockResolvedValue(["claude-desktop", "cursor"]),
      getAdapter: vi.fn().mockImplementation((id: ClientId) =>
        id === "claude-desktop"
          ? makeSkippingAdapter(["io.github.test/server-a"])
          : makeSkippingAdapter([], {
              "io.github.test/server-a": { command: "npx", args: ["-y", "@test/server-a@1.2.0"] },
            })
      ),
    });

    await handleDiff({ stackFile: stackPath }, deps);

    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("Unreadable");
    expect(text).toMatch(/1 unreadable/);
    expect(text).toContain("No mismatch detected:");
  });

  it("does not append \", 0 unreadable\" when there are none", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({ getAdapter: vi.fn().mockReturnValue(makeSkippingAdapter([])) });
    await handleDiff({ stackFile: stackPath }, deps);
    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).not.toContain("unreadable");
  });

  it("sanitizes a config-supplied name before it reaches the terminal", async () => {
    const stackPath = await writeStackAndLock(basicStack, basicLock);
    const deps = makeDeps({
      getAdapter: vi.fn().mockReturnValue(makeSkippingAdapter(["ev\u001b]0;PWNED\u0007il"])),
    });
    await handleDiff({ stackFile: stackPath }, deps);
    const text = (deps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("PWNED"); // the name is still shown...
    expect(text).not.toContain("\u001b"); // ...but the escape is gone
  });

  it("sanitizes names and details across missing, extra, mismatched, and matched human output while keeping --json raw", async () => {
    const ESC = "\u001b";
    const BEL = "\u0007";
    const evilMissing = `miss${ESC}]0;MISS${BEL}`;
    const evilMatch = `ok${ESC}]0;MATCH${BEL}`;
    const evilMismatch = `mis${ESC}]0;CHG${BEL}`;
    const evilExtra = `ext${ESC}]0;EXT${BEL}`;
    const evilVer = `1.0.0${ESC}]0;VER${BEL}`;

    const trustBlock = 'trust: { score: 75, maxPossible: 80, level: safe, assessedAt: "2026-04-05T10:00:00Z" }';
    const stackYaml = [
      'version: "1"',
      "servers:",
      `  ${JSON.stringify(evilMissing)}: { version: "^1.0.0" }`,
      `  ${JSON.stringify(evilMatch)}: { version: "^1.0.0" }`,
      `  ${JSON.stringify(evilMismatch)}: { version: "^1.0.0" }`,
    ].join("\n");
    const lockYaml = [
      "lockfileVersion: 1",
      'lockedAt: "2026-04-05T10:00:00Z"',
      "servers:",
      `  ${JSON.stringify(evilMissing)}: { version: "1.0.0", registryType: npm, identifier: "@test/miss", ${trustBlock} }`,
      `  ${JSON.stringify(evilMatch)}: { version: "1.0.0", registryType: npm, identifier: "@test/match", ${trustBlock} }`,
      `  ${JSON.stringify(evilMismatch)}: { version: "2.0.0", registryType: npm, identifier: "@test/mis", ${trustBlock} }`,
    ].join("\n");
    const stackPath = await writeStackAndLock(stackYaml, lockYaml);

    const installed = {
      [evilMatch]: { command: "npx", args: ["-y", "@test/match@1.0.0"] },
      [evilMismatch]: { command: "npx", args: ["-y", `@test/mis@${evilVer}`] },
      [evilExtra]: { command: "npx", args: ["-y", "@test/extra"] },
    };

    const humanDeps = makeDeps({ getAdapter: vi.fn().mockReturnValue(makeAdapter(installed)) });
    await handleDiff({ stackFile: stackPath }, humanDeps);
    const text = (humanDeps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
    expect(text).toContain("MISS");
    expect(text).toContain("MATCH");
    expect(text).toContain("CHG");
    expect(text).toContain("EXT");
    expect(text).toContain("VER");
    expect(text).not.toContain(ESC);
    expect(text).not.toContain(BEL);

    const jsonDeps = makeDeps({ getAdapter: vi.fn().mockReturnValue(makeAdapter(installed)) });
    await handleDiff({ stackFile: stackPath, json: true }, jsonDeps);
    const jsonRows = JSON.parse(
      (jsonDeps.output as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n")
    ) as Array<{ name: string; status: string }>;
    expect(jsonRows.some((r) => r.name === evilMissing && r.status === "missing")).toBe(true);
    expect(jsonRows.some((r) => r.name === evilExtra && r.status === "extra")).toBe(true);
  });
});
