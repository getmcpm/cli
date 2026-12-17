/**
 * Integration tests for `mcpm guard run --inner` Commander parsing
 * (security review F1 regression guard).
 *
 * The previous parser ran a hand-rolled indexOf over cmd.args, which Commander
 * had already stripped of --server-name. That meant the relay never started
 * for any wrapped server. These tests exercise the full Commander parse path
 * so the same class of bug can't recur silently.
 */

import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerGuardCommand } from "../../commands/guard.js";

let exitSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let runInnerCalls: Array<{
  serverName: string;
  command: string;
  args: readonly string[];
  declaredEnvKeys: readonly string[];
  origHash?: string;
  confineProfileHash?: string;
  confineRequired?: boolean;
}>;

beforeEach(() => {
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((_code?: number) => {
    throw new Error("__EXIT__");
  }) as never);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  runInnerCalls = [];
  vi.doMock("../run-inner.js", () => ({
    runInner: async (args: {
      serverName: string;
      command: string;
      args: readonly string[];
      declaredEnvKeys: readonly string[];
      origHash?: string;
      confineProfileHash?: string;
      confineRequired?: boolean;
    }) => {
      runInnerCalls.push(args);
      return 0;
    },
  }));
});

afterEach(() => {
  exitSpy.mockRestore();
  stderrSpy.mockRestore();
  vi.doUnmock("../run-inner.js");
});

async function runArgv(argv: readonly string[]): Promise<void> {
  const program = new Command();
  program.exitOverride(); // throw instead of process.exit on parse errors
  registerGuardCommand(program);
  try {
    await program.parseAsync(["node", "mcpm", ...argv]);
  } catch (err) {
    if (err instanceof Error && err.message === "__EXIT__") return;
    throw err;
  }
}

test("accept-drift help distinguishes stored pins from session comparisons", () => {
  const program = new Command();
  registerGuardCommand(program);
  const accept = program.commands[0].commands.find(c => c.name() === "accept-drift");
  const help = accept?.helpInformation().replace(/\s+/g, " ");
  expect(help).toContain("stored pin");
  expect(help).toContain("session comparisons");
});

test("reset-integrity help requires confirmation after review", () => {
  const program = new Command();
  registerGuardCommand(program);
  const reset = program.commands[0].commands.find(c => c.name() === "reset-integrity");
  expect(reset?.helpInformation().replace(/\s+/g, " ")).toContain("required to reset after reviewing the file");
});

describe("mcpm guard run --inner argv parsing through Commander", () => {
  test("parses --server-name + -- separator + command + args", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--",
      "npx", "-y", "@modelcontextprotocol/server-filesystem", "/data",
    ]);
    expect(runInnerCalls).toHaveLength(1);
    expect(runInnerCalls[0]).toEqual({
      serverName: "fs-mcp",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/data"],
      declaredEnvKeys: [],
      // F1: guard.ts always threads confineRequired (=== true), so it is false
      // (not undefined) when the marker carries no --confine-required flag.
      confineRequired: false,
    });
  });

  test("parses --declared-env into declaredEnvKeys (issue #20)", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--declared-env", "FOO,BAR",
      "--orig-hash", "deadbeef",
      "--",
      "npx", "-y", "server",
    ]);
    expect(runInnerCalls).toHaveLength(1);
    expect(runInnerCalls[0]).toEqual({
      serverName: "fs-mcp",
      command: "npx",
      args: ["-y", "server"],
      declaredEnvKeys: ["FOO", "BAR"],
      // Issue #29: --orig-hash is now threaded through to run-inner for
      // spawn-time wrap-marker integrity verification (previously dropped).
      origHash: "deadbeef",
      confineRequired: false,
    });
  });

  test("parses structured declared env without expanding commas", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--declared-env-json", '["FOO,GITHUB_TOKEN","BAR"]',
      "--orig-hash", "deadbeef",
      "--",
      "npx", "-y", "server",
    ]);
    expect(runInnerCalls).toHaveLength(1);
    expect(runInnerCalls[0]?.declaredEnvKeys).toEqual(["FOO,GITHUB_TOKEN", "BAR"]);
  });

  test("refuses malformed structured declared env", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--declared-env-json", '["FOO",7]',
      "--orig-hash", "deadbeef",
      "--",
      "npx", "-y", "server",
    ]);
    expect(runInnerCalls).toHaveLength(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrSpy.mock.calls.flat().join("")).toContain("malformed --declared-env-json");
  });

  test("refuses conflicting declared env encodings", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--declared-env", "FOO,BAR",
      "--declared-env-json", '["FOO","BAR"]',
      "--orig-hash", "deadbeef",
      "--",
      "npx", "-y", "server",
    ]);
    expect(runInnerCalls).toHaveLength(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrSpy.mock.calls.flat().join("")).toContain(
      "conflicting declared environment markers",
    );
  });

  test("refuses run --inner without the --inner marker (security F6)", async () => {
    await runArgv([
      "guard", "run",
      "--server-name", "fs-mcp",
      "--",
      "npx",
    ]);
    expect(runInnerCalls).toHaveLength(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const calls = stderrSpy.mock.calls.flat().join("");
    expect(calls).toContain("--inner flag required");
  });

  test("errors when --server-name is missing", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--",
      "npx",
    ]);
    expect(runInnerCalls).toHaveLength(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const calls = stderrSpy.mock.calls.flat().join("");
    expect(calls).toContain("missing --server-name");
  });

  test("errors when no command follows the -- separator", async () => {
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "fs-mcp",
      "--",
    ]);
    expect(runInnerCalls).toHaveLength(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const calls = stderrSpy.mock.calls.flat().join("");
    expect(calls).toContain("missing -- <command>");
  });

  test("passes flag-shaped child args through (no Commander reinterpretation)", async () => {
    // The wrapped server may take its own flags; Commander must not eat them.
    await runArgv([
      "guard", "run", "--inner",
      "--server-name", "x",
      "--",
      "node", "--inspect", "/some/server.js", "--port", "8080",
    ]);
    expect(runInnerCalls[0]?.command).toBe("node");
    expect(runInnerCalls[0]?.args).toEqual(["--inspect", "/some/server.js", "--port", "8080"]);
  });
});

// #28: `--off` silently won over `--for` when both were passed (no `.conflicts`
// declared), so a typo'd `pause --for 5m --off` looked like it started a 5-minute
// pause but actually cleared any existing one. Commander's own conflict check
// runs during argv parsing, before the action (and its guard-policy.yaml I/O)
// — so this stays a pure argv-parsing assertion, like the tests above.
describe("mcpm guard pause — --for/--off are mutually exclusive (#28)", () => {
  test("passing both --for and --off is rejected before the action runs", async () => {
    await expect(
      runArgv(["guard", "pause", "--for", "5m", "--off"]),
    ).rejects.toThrow(/cannot be used with/);
  });
});
