/**
 * MCP server for mcpm — exposes search, install, audit, and setup as tools.
 *
 * Uses the v2 SDK dual-era stdio entry point.
 * All logic delegates to handlers.ts which wraps existing mcpm functions.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  NoArgsInput,
  SearchInput,
  InstallInput,
  InfoInput,
  ListInput,
  RemoveInput,
  SetupInput,
  UpInput,
  AUDIT_DESCRIPTION,
  REMOVE_DESCRIPTION,
  UP_DESCRIPTION,
  SearchOutput,
  InfoOutput,
  DoctorOutput,
  AuditReportOutput,
} from "./tools.js";
import {
  handleSearch,
  handleInstall,
  handleInfo,
  handleList,
  handleRemove,
  handleAudit,
  handleAuditReport,
  handleDoctor,
  handleSetup,
  handleMcpUp,
} from "./handlers.js";
import type { ServerDeps } from "./handlers.js";

// ---------------------------------------------------------------------------
// Wire up real dependencies
// ---------------------------------------------------------------------------

async function createDeps(): Promise<ServerDeps> {
  const { RegistryClient } = await import("../registry/client.js");
  const { detectInstalledClients } = await import("../config/detector.js");
  const { getConfigPath } = await import("../config/paths.js");
  const { getAdapter } = await import("../config/index.js");
  const { scanTier1 } = await import("../scanner/tier1.js");
  const { computeTrustScore } = await import("../scanner/trust-score.js");
  const { addInstalledServer, removeInstalledServer } = await import("../store/servers.js");

  const client = new RegistryClient();

  return {
    registrySearch: async (query, limit) => {
      const result = await client.searchServers(query, { limit });
      return result.servers;
    },
    registryGetServer: (name) => client.getServer(name),
    detectClients: detectInstalledClients,
    getAdapter,
    getConfigPath,
    scanTier1,
    computeTrustScore,
    addToStore: addInstalledServer,
    removeFromStore: removeInstalledServer,
  };
}

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

/**
 * Register every mcpm tool on the server. Extracted from startServer so the
 * registration can be unit-tested (fix F.1): a test spies registerTool and
 * asserts every TOOL_DEFINITIONS name is registered exactly once, guarding
 * against future tool/registration divergence.
 *
 * `server` is typed loosely as `Pick<McpServer, "registerTool">` so tests can
 * pass a lightweight spy without constructing a full McpServer.
 */
export function registerTools(
  server: Pick<McpServer, "registerTool">,
  deps: ServerDeps
): void {
  // Register tools using registerTool API
  server.registerTool("mcpm_search", {
    description: "Search the MCP registry with trust scores, lifecycle status, findings and checks not run. A result is not approval to install.",
    inputSchema: SearchInput,
    outputSchema: SearchOutput,
    annotations: { readOnlyHint: true },
  }, async (args) => {
    const result = await handleSearch(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool("mcpm_install", {
    description: "Install an MCP server with trust assessment",
    inputSchema: InstallInput,
    annotations: { destructiveHint: true },
  }, async (args) => {
    const result = await handleInstall(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("mcpm_info", {
    description: "Show package details, trust breakdown, lifecycle status and assessment coverage. Does not execute or verify the package.",
    inputSchema: InfoInput,
    outputSchema: InfoOutput,
    annotations: { readOnlyHint: true },
  }, async (args) => {
    const result = await handleInfo(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool("mcpm_list", {
    description: "List installed MCP servers across AI clients with secret-safe connection metadata",
    inputSchema: ListInput,
    annotations: { readOnlyHint: true },
  }, async (args) => {
    const result = await handleList(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("mcpm_remove", {
    description: REMOVE_DESCRIPTION,
    inputSchema: RemoveInput,
    annotations: { destructiveHint: true },
  }, async (args) => {
    const result = await handleRemove(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("mcpm_audit", {
    inputSchema: NoArgsInput,
    description: AUDIT_DESCRIPTION,
    annotations: { readOnlyHint: true },
  }, async () => {
    const result = await handleAudit(deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("mcpm_audit_report", {
    inputSchema: NoArgsInput,
    outputSchema: AuditReportOutput,
    description: "Report versioned mcpm-store audit evidence with inventory and check coverage. Empty, incomplete and not_run are not safety verdicts. Does not inspect clients or launch MCP servers itself; an explicitly configured external scanner can execute and have side effects.",
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const result = await handleAuditReport(deps);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
    } catch {
      return { isError: true, content: [{ type: "text", text: "Audit report could not be produced." }] };
    }
  });

  server.registerTool("mcpm_doctor", {
    inputSchema: NoArgsInput,
    outputSchema: DoctorOutput,
    description: "Check MCP setup health",
    annotations: { readOnlyHint: true },
  }, async () => {
    const result = await handleDoctor(deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: { ...result } };
  });

  server.registerTool("mcpm_setup", {
    description: "Install MCP servers from a natural language description",
    inputSchema: SetupInput,
    annotations: { destructiveHint: true },
  }, async (args) => {
    const result = await handleSetup(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("mcpm_up", {
    description: UP_DESCRIPTION,
    inputSchema: UpInput,
    annotations: { destructiveHint: true },
  }, async (args) => {
    const result = await handleMcpUp(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });
}

export async function startServer(): Promise<void> {
  const deps = await createDeps();

  serveStdio(() => {
    const server = new McpServer({
      name: "mcpm",
      // Advertise the actual package version injected by tsup.
      version: __PKG_VERSION__,
    });
    registerTools(server, deps);
    return server;
  }, { legacy: "serve" });
}
