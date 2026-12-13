/**
 * Existing URL entries stay configured even when skipped. Consent changes
 * reporting and may be saved by name, but never enables stdio wrapping.
 */

import { describe, expect, test, vi } from "vitest";
import type { ClientId } from "../../config/paths.js";
import type { ConfigAdapter, McpServerEntry } from "../../config/adapters/index.js";
import {
  enableGuardAcrossClients,
  statusAcrossClients,
  type OrchestratorDeps,
} from "../orchestrator.js";
import { wrapEntry, type WrapContext } from "../wrap.js";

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

function makeDeps(
  adapters: Partial<Record<ClientId, ConfigAdapter>>,
  overrides: Partial<OrchestratorDeps> = {},
): OrchestratorDeps {
  return {
    detectClients: async () => Object.keys(adapters) as ClientId[],
    getAdapter: (id) => {
      const a = adapters[id];
      if (!a) throw new Error(`No adapter for ${id}`);
      return a;
    },
    getConfigPath: (id) => `/tmp/fake/${id}/config.json`,
    wrapContext: wrapCtx,
    ...overrides,
  };
}

describe("enableGuardAcrossClients — unguarded consent gate", () => {
  test.each([false, true])("asks for config review when only args are present (consent=%s)", async (allowUnguarded) => {
    const state = { incomplete: { args: ["example"] } };
    const summary = await enableGuardAcrossClients(makeDeps(
      { cursor: makeAdapter("cursor", state) }, { allowUnguarded },
    ));
    const server = summary.clients[0]?.servers[0];
    expect(server?.status).toBe(allowUnguarded ? "unguarded" : "skipped");
    expect(server?.reason).toContain("no stdio command");
    expect(server?.reason).toContain("Review the client config");
    expect(server?.reason).not.toMatch(/URL\/HTTP|--allow-unguarded/);
    expect(state.incomplete).toEqual({ args: ["example"] });
  });

  test("retains remote guidance for Gemini httpUrl entries", async () => {
    const state = { remote: { httpUrl: "https://example.invalid/mcp", args: [] } };
    const summary = await enableGuardAcrossClients(makeDeps({
      "gemini-cli": makeAdapter("gemini-cli", state),
    }));
    const server = summary.clients[0]?.servers[0];
    expect(server?.status).toBe("skipped");
    expect(server?.reason).toContain("--client and --server");
    expect(server?.reason).not.toContain("example.invalid");
  });

  test("skips a url entry by default and wraps its stdio sibling", async () => {
    const state: Record<string, McpServerEntry> = {
      "http-mcp": { url: "https://example.com/mcp" },
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
    };
    const recordSpy = vi.fn(async () => {});
    const deps = makeDeps(
      { cursor: makeAdapter("cursor", state) },
      { readUnguardedConsent: async () => [], recordUnguardedConsent: recordSpy },
    );

    const summary = await enableGuardAcrossClients(deps);

    const http = summary.clients[0]?.servers.find((s) => s.name === "http-mcp");
    const fs = summary.clients[0]?.servers.find((s) => s.name === "fs-mcp");
    expect(http?.status).toBe("skipped");
    expect(state["http-mcp"]).toEqual({ url: "https://example.com/mcp" });
    expect(http?.reason).toContain("left configured");
    expect(http?.reason).toContain("--client and --server");
    expect(http?.reason).toContain("by server name");
    expect(http?.reason).toContain("UNGUARDED");
    expect(fs?.status).toBe("wrapped");
    // No consent given → nothing recorded.
    expect(recordSpy).not.toHaveBeenCalled();
  });

  test("--allow-unguarded → consented + recorded + visibly-unguarded; stdio sibling still wrapped", async () => {
    const state: Record<string, McpServerEntry> = {
      "http-mcp": { url: "https://example.com/mcp" },
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
    };
    const recordSpy = vi.fn(async () => {});
    const deps = makeDeps(
      { cursor: makeAdapter("cursor", state) },
      {
        allowUnguarded: true,
        readUnguardedConsent: async () => [],
        recordUnguardedConsent: recordSpy,
      },
    );

    const summary = await enableGuardAcrossClients(deps);

    const http = summary.clients[0]?.servers.find((s) => s.name === "http-mcp");
    const fs = summary.clients[0]?.servers.find((s) => s.name === "fs-mcp");
    // Consented: a distinct "unguarded" status, NOT a silent skip and NOT "wrapped".
    expect(http?.status).toBe("unguarded");
    expect(http?.reason).toContain("consented");
    expect(http?.reason).toContain("no relay inspection");
    expect(fs?.status).toBe("wrapped");
    // The consent was recorded to the store.
    expect(recordSpy).toHaveBeenCalledWith(["http-mcp"]);
  });

  test("summary counts unguarded servers distinctly from skipped (H9 totalUnguarded)", async () => {
    const state: Record<string, McpServerEntry> = {
      "http-mcp": { url: "https://example.com/mcp" }, // consented → unguarded
      "fs-mcp": { command: "npx", args: ["-y", "fs"] }, // → wrapped (changed)
      "wrapped-already": wrapEntry("wrapped-already", { command: "x" }, wrapCtx),
    };
    const deps = makeDeps(
      { cursor: makeAdapter("cursor", state) },
      {
        allowUnguarded: true,
        readUnguardedConsent: async () => [],
        recordUnguardedConsent: async () => {},
      },
    );

    const summary = await enableGuardAcrossClients(deps);
    expect(summary.totalChanged).toBe(1); // fs-mcp wrapped
    expect(summary.totalUnguarded).toBe(1); // http-mcp consented, counted apart
    expect(summary.totalSkipped).toBe(1); // wrapped-already, NOT counted as unguarded
  });

  test("a previously-consented url server is allowed without the flag (store hit)", async () => {
    const state: Record<string, McpServerEntry> = {
      "http-mcp": { url: "https://example.com/mcp" },
    };
    const deps = makeDeps(
      { cursor: makeAdapter("cursor", state) },
      {
        // allowUnguarded NOT set, but the store already lists this server.
        readUnguardedConsent: async () => ["http-mcp"],
        recordUnguardedConsent: async () => {},
      },
    );

    const summary = await enableGuardAcrossClients(deps);
    const http = summary.clients[0]?.servers.find((s) => s.name === "http-mcp");
    expect(http?.status).toBe("unguarded");
  });
});

describe("statusAcrossClients — marks unguarded servers visibly (H9 A.5)", () => {
  test("a url server is flagged unguarded:true; a wrapped stdio server is not", async () => {
    const { wrapEntry } = await import("../wrap.js");
    const state: Record<string, McpServerEntry> = {
      "fs-mcp": wrapEntry("fs-mcp", { command: "x" }, wrapCtx),
      "http-mcp": { url: "https://example.com/mcp" },
    };
    const deps = makeDeps({ cursor: makeAdapter("cursor", state) });

    const status = await statusAcrossClients(deps);
    const servers = status.clients[0]?.servers ?? [];
    expect(servers).toContainEqual({ name: "fs-mcp", wrapped: true, unguarded: false, malformed: false });
    expect(servers).toContainEqual({ name: "http-mcp", wrapped: false, unguarded: true, malformed: false });
  });
});
