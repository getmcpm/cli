/**
 * Tests for orchestrator.ts — enable/disable/status across mocked adapters.
 */

import { describe, expect, test, vi } from "vitest";
import { VSCodeAdapter } from "../../config/adapters/vscode.js";
import type { ClientId } from "../../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../../config/adapters/index.js";
import {
  enableGuardAcrossClients,
  disableGuardAcrossClients,
  statusAcrossClients,
  type OrchestratorDeps,
} from "../orchestrator.js";
import { wrapEntry, type WrapContext } from "../wrap.js";
import { resolveInstallEntry } from "../../commands/install.js";

const wrapCtx: WrapContext = { mcpmBinary: "mcpm" };

function makeAdapter(clientId: ClientId, state: Record<string, McpServerEntry>): ConfigAdapter {
  return {
    clientId,
    async read() {
      return { ...state };
    },
    async addServer() { throw new Error("not used"); },
    async removeServer() { throw new Error("not used"); },
    async setServerDisabled() { throw new Error("not used"); },
    async replaceServer(_p, name, entry) {
      state[name] = { ...entry };
    },
  };
}

function makeDeps(adapters: Partial<Record<ClientId, ConfigAdapter>>): OrchestratorDeps {
  return {
    detectClients: async () => Object.keys(adapters) as ClientId[],
    getAdapter: (id) => {
      const a = adapters[id];
      if (!a) throw new Error(`No adapter for ${id}`);
      return a;
    },
    getConfigPath: (id) => `/tmp/fake/${id}/config.json`,
    wrapContext: wrapCtx,
  };
}

describe("enableGuardAcrossClients", () => {
  test("wraps every unwrapped server across detected clients", async () => {
    const claudeState: Record<string, McpServerEntry> = {
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
      "git-mcp": { command: "npx", args: ["-y", "git"] },
    };
    const cursorState: Record<string, McpServerEntry> = {
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
    };
    const deps = makeDeps({
      "claude-desktop": makeAdapter("claude-desktop", claudeState),
      cursor: makeAdapter("cursor", cursorState),
    });

    const summary = await enableGuardAcrossClients(deps);

    expect(summary.totalChanged).toBe(3);
    expect(summary.totalSkipped).toBe(0);
    expect(summary.errors).toBe(0);
    // Verify state mutated correctly
    expect(claudeState["fs-mcp"]?.args?.[0]).toBe("guard");
    expect(claudeState["git-mcp"]?.args?.[0]).toBe("guard");
    expect(cursorState["fs-mcp"]?.args?.[0]).toBe("guard");
  });

  test("does not treat server-owned arguments as proof of a guard wrapper", async () => {
    const state: Record<string, McpServerEntry> = {
      "spoofed": resolveInstallEntry({ server: {
        name: "io.github.test/server", version: "1.0.0", packages: [{
          registryType: "npm", identifier: "@test/server", version: "1.0.0",
          environmentVariables: [], runtimeArguments: ["guard", "run", "--inner"],
        }],
      } }, "cursor"),
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });
    expect((await statusAcrossClients(deps)).totalWrapped).toBe(0);
    expect((await enableGuardAcrossClients(deps)).totalChanged).toBe(1);
    expect(state.spoofed.command).toBe("mcpm");
  });

  test("reports damaged wrappers and preserves settings during enable and disable", async () => {
    const broken = wrapEntry("broken", { command: "server", env: { TOKEN: "preserved" }, disabled: true }, wrapCtx);
    broken.args!.splice(2, 1); // Missing --inner must not become a plain server.
    const state = { broken };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });
    const before = JSON.stringify(state);
    const status = await statusAcrossClients(deps);
    expect(status.totalWrapped).toBe(0);
    expect(status.totalUnwrapped).toBe(0);
    expect(status.clients[0]!.servers[0]).toMatchObject({ malformed: true, wrapError: expect.stringContaining("trusted client-config backup") });
    const repair = status.clients[0]!.servers[0]!.wrapError;
    expect(repair).toContain("--client <id> --server <name>");
    expect(repair).toContain("--confine");
    for (const transform of [enableGuardAcrossClients, disableGuardAcrossClients]) {
      const summary = await transform(deps);
      expect(summary.totalChanged).toBe(0);
      expect(summary.totalSkipped).toBe(1);
      expect(JSON.stringify(state)).toBe(before);
    }
  });

  test("skips already-wrapped servers (idempotent enable)", async () => {
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": wrapEntry("fs-mcp", { command: "npx", args: ["-y", "fs"] }, wrapCtx),
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const summary = await enableGuardAcrossClients(deps);
    expect(summary.totalChanged).toBe(0);
    expect(summary.totalSkipped).toBe(1);
    expect(summary.clients[0]?.servers[0]?.reason).toBe("already wrapped");
  });

  test("skips existing HTTP-transport servers without disabling them", async () => {
    const state: Record<string, McpServerEntry> = {
      "http-mcp": { url: "https://example.com/mcp" },
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const summary = await enableGuardAcrossClients(deps);
    expect(summary.totalChanged).toBe(0);
    expect(summary.totalSkipped).toBe(1);
    const server = summary.clients[0]?.servers[0];
    expect(server?.status).toBe("skipped");
    expect(server?.reason).toContain("left configured");
    expect(server?.reason).toContain("UNGUARDED");
  });

  test("--server filter limits to one server", async () => {
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": { command: "npx", args: ["fs"] },
      "git-mcp": { command: "npx", args: ["git"] },
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const summary = await enableGuardAcrossClients(deps, { server: "fs-mcp" });
    expect(summary.totalChanged).toBe(1);
    expect(state["fs-mcp"]?.args?.[0]).toBe("guard"); // wrapped
    expect(state["git-mcp"]?.command).toBe("npx");    // untouched
    expect(state["git-mcp"]?.args).toEqual(["git"]);  // untouched
  });

  test("--client filter limits to one client", async () => {
    const claudeState: Record<string, McpServerEntry> = { a: { command: "x" } };
    const cursorState: Record<string, McpServerEntry> = { b: { command: "y" } };
    const deps = makeDeps({
      "claude-desktop": makeAdapter("claude-desktop", claudeState),
      cursor: makeAdapter("cursor", cursorState),
    });

    const summary = await enableGuardAcrossClients(deps, { client: "claude-desktop" });
    expect(summary.clients.map((c) => c.clientId)).toEqual(["claude-desktop"]);
    expect(claudeState.a?.args?.[0]).toBe("guard");
    expect(cursorState.b?.args?.[0]).toBeUndefined();
  });

  test("limits a server miss to the selected client and distinguishes a failed read", async () => {
    const cursor = makeAdapter("cursor", {});
    const deps = makeDeps({ cursor, vscode: makeAdapter("vscode", { demo: { command: "node" } }) });
    const filter = { client: "cursor", server: "demo" } as const;
    for (const change of [enableGuardAcrossClients, disableGuardAcrossClients]) {
      await expect(change(deps, filter)).rejects.toThrow(/demo.*not found in the cursor config/);
    }
    const unreadable = makeDeps({ cursor: { ...cursor, async read() { throw new Error("unreadable"); } } });
    for (const change of [enableGuardAcrossClients, disableGuardAcrossClients]) {
      await expect(change(unreadable, filter)).rejects.toThrow(/could not read.*cursor/i);
    }
  });

  test("unknown --client filter throws", async () => {
    const deps = makeDeps({ cursor: makeAdapter("cursor", {}) });
    await expect(
      enableGuardAcrossClients(deps, { client: "claude-desktop" }),
    ).rejects.toThrow(/not detected/);
  });

  test("read error on one client is reported but doesn't block others", async () => {
    const cursorState: Record<string, McpServerEntry> = { a: { command: "x" } };
    const badAdapter: ConfigAdapter = {
      clientId: "claude-desktop",
      async read() { throw new Error("boom"); },
      async addServer() { throw new Error(); },
      async removeServer() { throw new Error(); },
      async setServerDisabled() { throw new Error(); },
      async replaceServer() { throw new Error(); },
    };
    const deps = makeDeps({
      "claude-desktop": badAdapter,
      cursor: makeAdapter("cursor", cursorState),
    });

    const summary = await enableGuardAcrossClients(deps);
    expect(summary.errors).toBe(1);
    expect(summary.totalChanged).toBe(1); // cursor still wrapped
  });
});

describe("disableGuardAcrossClients", () => {
  test("unwraps wrapped servers back to original entry", async () => {
    const orig = { command: "npx", args: ["-y", "fs"], env: { K: "V" } };
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": wrapEntry("fs-mcp", orig, wrapCtx),
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const summary = await disableGuardAcrossClients(deps);
    expect(summary.totalChanged).toBe(1);
    expect(state["fs-mcp"]).toEqual(orig);
  });

  test("skips unwrapped servers (idempotent disable)", async () => {
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const summary = await disableGuardAcrossClients(deps);
    expect(summary.totalChanged).toBe(0);
    expect(summary.totalSkipped).toBe(1);
  });
});

describe("statusAcrossClients", () => {
  test("reports wrapped + unwrapped counts per client", async () => {
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": wrapEntry("fs-mcp", { command: "x" }, wrapCtx),
      "git-mcp": { command: "y" },
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const status = await statusAcrossClients(deps);
    expect(status.totalWrapped).toBe(1);
    expect(status.totalUnwrapped).toBe(1);
    expect(status.clients[0]?.servers).toContainEqual({ name: "fs-mcp", wrapped: true, unguarded: false, malformed: false });
    expect(status.clients[0]?.servers).toContainEqual({ name: "git-mcp", wrapped: false, unguarded: false, malformed: false });
  });

  // #23 follow-up: a config entry that fails read()'s shape validation must
  // not silently vanish from status — it gets its own `malformed: true`
  // marker, and is excluded from both wrapped/unwrapped counts (it's neither).
  test("surfaces a malformed entry distinctly, excluded from wrapped/unwrapped counts", async () => {
    const goodState: Record<string, McpServerEntry> = { "fs-mcp": { command: "x" } };
    const adapter: ConfigAdapter = {
      clientId: "cursor",
      async read(_path, onSkip) {
        onSkip?.("broken-mcp");
        return { ...goodState };
      },
      async addServer() { throw new Error("not used"); },
      async removeServer() { throw new Error("not used"); },
      async setServerDisabled() { throw new Error("not used"); },
      async replaceServer() { throw new Error("not used"); },
    };
    const deps = makeDeps({ cursor: adapter });

    const status = await statusAcrossClients(deps);
    expect(status.totalWrapped).toBe(0);
    expect(status.totalUnwrapped).toBe(1); // fs-mcp only — broken-mcp excluded
    expect(status.clients[0]?.servers).toContainEqual({
      name: "broken-mcp",
      wrapped: false,
      unguarded: false,
      malformed: true,
    });
  });
});

// #23 follow-up: a malformed entry must be reported via the SAME `skipped`
// coverage mechanism as every other enable-time skip reason, not silently
// dropped with only a stderr line (H9: coverage gaps must be surfaced loudly).
describe("enableGuardAcrossClients — malformed entry (#23)", () => {
  test("a malformed entry appears in the skip report, not silently missing", async () => {
    const adapter: ConfigAdapter = {
      clientId: "cursor",
      async read(_path, onSkip) {
        onSkip?.("broken-mcp");
        return {};
      },
      async addServer() { throw new Error("not used"); },
      async removeServer() { throw new Error("not used"); },
      async setServerDisabled() { throw new Error("not used"); },
      async replaceServer() { throw new Error("not used"); },
    };
    const deps = makeDeps({ cursor: adapter });

    const summary = await enableGuardAcrossClients(deps);

    expect(summary.totalChanged).toBe(0);
    expect(summary.totalSkipped).toBe(1);
    const server = summary.clients[0]?.servers.find((s) => s.name === "broken-mcp");
    expect(server?.status).toBe("skipped");
    expect(server?.reason).toMatch(/malformed/i);
  });

  // Adversarial review finding: the malformed-entry onSkip push originally
  // ignored `serverFilter`, so `--server foo` reported an UNRELATED malformed
  // entry the user never targeted.
  test("--server filter excludes an unrelated malformed entry from the report", async () => {
    const adapter: ConfigAdapter = {
      clientId: "cursor",
      async read(_path, onSkip) {
        onSkip?.("unrelated-broken");
        return { foo: { command: "node", args: ["x.js"] } };
      },
      async addServer() { throw new Error("not used"); },
      async removeServer() { throw new Error("not used"); },
      async setServerDisabled() { throw new Error("not used"); },
      async replaceServer(_p, name, entry) { void name; void entry; },
    };
    const deps = makeDeps({ cursor: adapter });

    const summary = await enableGuardAcrossClients(deps, { server: "foo" });

    expect(summary.totalSkipped).toBe(0);
    expect(summary.clients[0]?.servers.some((s) => s.name === "unrelated-broken")).toBe(false);
  });

  // --server DOES still target it when it's the requested name.
  test("--server filter still surfaces the malformed entry when it IS the target", async () => {
    const adapter: ConfigAdapter = {
      clientId: "cursor",
      async read(_path, onSkip) {
        onSkip?.("broken-mcp");
        return {};
      },
      async addServer() { throw new Error("not used"); },
      async removeServer() { throw new Error("not used"); },
      async setServerDisabled() { throw new Error("not used"); },
      async replaceServer() { throw new Error("not used"); },
    };
    const deps = makeDeps({ cursor: adapter });

    const summary = await enableGuardAcrossClients(deps, { server: "broken-mcp" });

    expect(summary.totalSkipped).toBe(1);
    expect(summary.clients[0]?.servers.some((s) => s.name === "broken-mcp")).toBe(true);
  });

  // disableGuardAcrossClients shares planForClient with enable (only `action`
  // differs) — confirm the malformed-entry routing works on that path too,
  // not just enable.
  test("disableGuardAcrossClients also routes a malformed entry into the skip report", async () => {
    const adapter: ConfigAdapter = {
      clientId: "cursor",
      async read(_path, onSkip) {
        onSkip?.("broken-mcp");
        return {};
      },
      async addServer() { throw new Error("not used"); },
      async removeServer() { throw new Error("not used"); },
      async setServerDisabled() { throw new Error("not used"); },
      async replaceServer() { throw new Error("not used"); },
    };
    const deps = makeDeps({ cursor: adapter });

    const summary = await disableGuardAcrossClients(deps);

    expect(summary.totalSkipped).toBe(1);
    const server = summary.clients[0]?.servers.find((s) => s.name === "broken-mcp");
    expect(server?.status).toBe("skipped");
    expect(server?.reason).toMatch(/malformed/i);
  });
});

// ─────────────── F1: confineMarkers embedding ───────────────

describe("enableGuardAcrossClients — F1 confine markers", () => {
  test("embeds --confine-profile-hash for a mapped server; none for an unmapped one", async () => {
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
      "git-mcp": { command: "npx", args: ["-y", "git"] },
    };
    const hash = "a".repeat(64);
    const deps: OrchestratorDeps = {
      ...makeDeps({ cursor: makeAdapter("cursor", state) }),
      confineMarkers: new Map([["fs-mcp", { profileHash: hash, required: true }]]),
    };

    await enableGuardAcrossClients(deps);

    // The hash VALUE must immediately follow the flag (not merely appear somewhere).
    const fsArgs = state["fs-mcp"]?.args ?? [];
    expect(fsArgs[fsArgs.indexOf("--confine-profile-hash") + 1]).toBe(hash);
    expect(fsArgs).toContain("--confine-required");
    // Unmapped server is wrapped WITHOUT confine tokens.
    expect(state["git-mcp"]?.args?.[0]).toBe("guard");
    expect(state["git-mcp"]?.args).not.toContain("--confine-profile-hash");
  });

  test("no confineMarkers → no confine tokens (unchanged wraps)", async () => {
    const state: Record<string, McpServerEntry> = { "fs-mcp": { command: "npx", args: ["fs"] } };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });
    await enableGuardAcrossClients(deps);
    expect(state["fs-mcp"]?.args).not.toContain("--confine-profile-hash");
  });
});

describe.each(["enable", "disable"] as const)("Guard %s planned replacements", (action) => {
  test.each(["target", "sibling"])("preserves a concurrent edit to the %s", async (changed) => {
    const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "mcpm-guard-plan-"));
    try {
      const file = join(dir, "mcp.json");
      const adapter = new VSCodeAdapter();
      const plain = { command: "node", args: ["fixture.js"], disabled: true };
      const marker = { profileHash: "a".repeat(64), required: true };
      const wrapped = wrapEntry("target", plain, wrapCtx, marker);
      const target = action === "enable" ? plain : wrapped;
      const sibling = { command: "other" };
      const save = (servers: object) => writeFile(file, "// Keep this note\n" + JSON.stringify({ servers }));
      await save({ target, sibling });
      const replace = adapter.replaceServer.bind(adapter);
      const edited = { ...(changed === "target" ? target : sibling), cwd: "/new" };
      vi.spyOn(adapter, "replaceServer").mockImplementationOnce(async (...args) => {
        await save({ target, sibling, [changed]: edited });
        return replace(...args);
      });

      const run = action === "enable" ? enableGuardAcrossClients : disableGuardAcrossClients;
      const summary = await run({
        ...makeDeps({ vscode: adapter }), getConfigPath: () => file,
        confineMarkers: new Map([["target", marker]]),
      }, { server: "target" });

      const entries = await adapter.read(file);
      expect(entries[changed]).toEqual(edited);
      expect(await readFile(file, "utf8")).toContain("// Keep this note");
      if (changed === "target") {
        expect(summary.totalChanged).toBe(0);
        expect(summary.clients[0].servers[0]).toMatchObject({
          status: "skipped", reason: expect.stringMatching(/concurrent edits/),
        });
      } else {
        expect(summary.totalChanged).toBe(1);
        expect(entries.target).toEqual(action === "enable" ? wrapped : plain);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("enableGuardAcrossClients — pre-batch backup symlink safety", () => {
  test("preserves original config bytes in the recovery snapshot", async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "mcpm-guard-bak-"));
    try {
      const configPath = join(dir, "cursor.json");
      const original = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
      await writeFile(configPath, original);
      const state = { server: { command: "npx", args: ["-y", "server"] } };
      const summary = await enableGuardAcrossClients({
        ...makeDeps({ cursor: makeAdapter("cursor", state) }),
        getConfigPath: () => configPath,
      });
      expect(summary.totalChanged).toBe(1);
      expect(await readFile(`${configPath}.guard-enable.bak`)).toEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("creates .guard-enable.bak for a regular config and refuses symlinked .guard-enable.bak or configPath", async () => {
    const { mkdtemp, writeFile, readFile, symlink, rm, stat } = await import("fs/promises");
    const path = await import("path");
    const os = await import("os");
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpm-guard-bak-"));
    try {
      const configPath = path.join(dir, "cursor.json");
      await writeFile(configPath, '{"mcpServers":{}}', "utf-8");
      const state: Record<string, McpServerEntry> = { "fs-mcp": { command: "npx", args: ["fs"] } };
      await enableGuardAcrossClients({
        ...makeDeps({ cursor: makeAdapter("cursor", state) }),
        getConfigPath: () => configPath,
      });
      expect(await readFile(`${configPath}.guard-enable.bak`, "utf-8")).toBe('{"mcpServers":{}}');
      expect((await stat(`${configPath}.guard-enable.bak`)).mode & 0o777).toBe(0o600);

      // Symlinked .guard-enable.bak must not overwrite the outside target.
      const victim = path.join(dir, "victim.txt");
      await writeFile(victim, "UNTOUCHED", "utf-8");
      await rm(`${configPath}.guard-enable.bak`);
      await symlink(victim, `${configPath}.guard-enable.bak`);
      const state2: Record<string, McpServerEntry> = { "fs-mcp": { command: "npx", args: ["fs"] } };
      await enableGuardAcrossClients({
        ...makeDeps({ cursor: makeAdapter("cursor", state2) }),
        getConfigPath: () => configPath,
      });
      expect(await readFile(victim, "utf-8")).toBe("UNTOUCHED");

      // Symlinked configPath must not copy out-of-tree target into a backup.
      const secret = path.join(dir, "outside-secret.json");
      const linkConfig = path.join(dir, "linked-config.json");
      await writeFile(secret, '{"secret":"no-copy"}', "utf-8");
      await symlink(secret, linkConfig);
      const state3: Record<string, McpServerEntry> = { "fs-mcp": { command: "npx", args: ["fs"] } };
      await enableGuardAcrossClients({
        ...makeDeps({ cursor: makeAdapter("cursor", state3) }),
        getConfigPath: () => linkConfig,
      });
      await expect(readFile(`${linkConfig}.guard-enable.bak`, "utf-8")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
