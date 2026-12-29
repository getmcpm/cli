/**
 * CLI output-contract smoke matrix — the dogfood, shifted left.
 *
 * Spawns the BUILT binary (dist/index.js) in a throwaway HOME and asserts the
 * user-facing OUTPUT on edge paths: the "no-op / not-found" paths where commands
 * historically printed false success ("refreshed" / "Removed secret") while their
 * helper actually did nothing. Structural unit tests pass right past that class;
 * only an end-to-end output assertion catches it. Local-only commands (no registry)
 * so the matrix is deterministic and offline.
 *
 * CI builds (`pnpm run build`) before tests, so dist is fresh there. Locally we
 * build once if dist is missing — run `npm run build` first if iterating on a
 * command, since a stale dist would test old code.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { spawn, spawnSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { parse as parseYaml } from "yaml";
import { parse as parseToml } from "smol-toml";
import { hashOriginalEntry } from "../../guard/wrap.js";
import { CLIENT_IDS } from "../../config/paths.js";

const BIN = path.resolve(process.cwd(), "dist/index.js");

beforeAll(() => {
  if (!existsSync(BIN)) {
    execSync("npm run build", { cwd: process.cwd(), timeout: 180_000, stdio: "ignore" });
  }
}, 200_000);

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
  /** stdout + stderr combined, for convenience. */
  out: string;
}

function withHome(fn: (home: string) => void): void {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcpm-smoke-")));
  try {
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function run(args: string[], home: string, extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf-8",
    timeout: 30_000,
    input: "", // empty stdin → a command that waits for a TTY prompt fails fast instead of hanging
    env: { ...process.env, HOME: home, MCPM_DISABLE_OS_KEYCHAIN: "1", ...extraEnv },
  });
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  return { stdout, stderr, code: r.status ?? -1, out: `${stdout}\n${stderr}` };
}

describe("CLI smoke — verify lock coverage", () => {
  it.skipIf(process.platform === "win32").each([
    { name: "unrecorded", covered: false },
    { name: "recorded", covered: true },
    { name: "constructor", covered: false },
    { name: "constructor", covered: true },
  ])("propagates coverage for $name (covered: $covered) to the Action summary", ({ name, covered }) => {
    withHome((home) => {
      const stack = path.join(home, "mcpm.yaml");
      const endpoint = '{ url: "https://fixture.invalid/mcp" }';
      writeFileSync(stack, `version: "1"\nservers:\n  ${name}: ${endpoint}\n`);
      writeFileSync(
        path.join(home, "mcpm-lock.yaml"),
        `lockfileVersion: 1\nlockedAt: "2026-11-20"\nservers:\n  ${covered ? name : "other"}: ${endpoint}\n`,
      );

      const cli = run(["verify", "--file", stack, "--json"], home);
      const exitCode = covered ? 0 : 1;
      expect(cli.code).toBe(exitCode);
      expect(JSON.parse(cli.stdout)).toMatchObject({
        schemaVersion: 1,
        ok: covered,
        uncovered: covered ? [] : [name],
      });

      const action = parseYaml(readFileSync(".github/actions/mcpm-verify/action.yml", "utf8"));
      const summaryPath = path.join(home, "summary.md");
      // Execute the real composite step against the built CLI without downloading a package.
      const step = spawnSync("bash", ["-c", [
        'npx() { shift 2; "$MCPM_NODE" "$MCPM_BIN" "$@"; }',
        action.runs.steps[0].run,
      ].join("\n")], {
        cwd: home,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          MCPM_DISABLE_OS_KEYCHAIN: "1",
          MCPM_CLI_VERSION: "local",
          MCPM_NODE: process.execPath,
          MCPM_BIN: BIN,
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      });
      expect(step.status).toBe(exitCode);
      expect(JSON.parse(step.stdout)).toEqual(JSON.parse(cli.stdout));
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain("### mcpm verify");
      if (covered) {
        expect(summary).not.toContain("missing from the lock");
        expect(summary).toContain("not enforced");
        expect(summary).not.toContain("this stack declares no servers");
      } else {
        expect(summary).toContain("1 declared server(s) missing from the lock");
        expect(summary).toContain(`- \`${name}\``);
      }
    });
  });
});

it("guard mute and unmute explain the shared policy and restart requirement", () => {
  withHome((home) => {
    for (const command of ["mute", "unmute"]) {
      const result = run(["guard", command, "hidden-chars-in-metadata"], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("all servers");
      expect(result.stdout).toMatch(/restart/i);
    }
  });
});

it("guard unmute reports a missing override without claiming removal", () => {
  withHome((home) => {
    const id = "hidden-chars-in-metadata";
    expect(run(["guard", "mute", id], home).code).toBe(0);
    const policy = path.join(home, ".mcpm", "guard-policy.yaml");
    const before = readFileSync(policy, "utf8");
    const miss = run(["guard", "unmute", "typo"], home);
    expect(miss.code).toBe(0);
    expect(miss.stdout).toContain('no override found for "typo"');
    expect(miss.stdout).not.toMatch(/override removed|restart/i);
    expect(readFileSync(policy, "utf8")).toBe(before);
    expect(run(["guard", "unmute", id], home).stdout).toContain("override removed");
    expect(run(["guard", "unmute", id], home).stdout).toContain("no override found");
  });
});

it("guard pause and --off explain the session boundary", () => {
  withHome((home) => {
    for (const args of [["--for", "5m"], ["--off"]]) {
      const result = run(["guard", "pause", ...args], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/new sessions/i);
      expect(result.stdout).toMatch(/restart/i);
    }
  });
});

describe("CLI smoke — read-only client coverage", () => {
  function setup(home: string): string {
    const stack = path.join(home, "mcpm.yaml");
    writeFileSync(stack, 'version: "1"\nservers:\n  missing: { url: "https://missing.invalid/mcp" }\n');
    writeFileSync(path.join(home, "mcpm-lock.yaml"), 'lockfileVersion: 1\nlockedAt: "2026-11-20"\nservers:\n  missing: { url: "https://missing.invalid/mcp" }\n');
    mkdirSync(path.join(home, ".cursor"));
    writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify({
      mcpServers: { present: { url: "https://present.invalid/mcp" } },
    }));
    return stack;
  }

  it("treats an absent client source as missing rather than unreadable", () => {
    withHome((home) => {
      const stack = setup(home);
      const sync = run(["sync", "--check", "--json"], home);
      expect(sync.code).toBe(0);
      expect(JSON.parse(sync.stdout).unreadableClients).toEqual([]);
      const diff = run(["diff", "--file", stack, "--json"], home);
      expect(diff.code).toBe(0);
      expect(JSON.parse(diff.stdout)).toContainEqual(expect.objectContaining({ name: "missing", status: "missing" }));
      const list = run(["list", "--json"], home);
      expect(list.code).toBe(0);
      expect(list.stderr).toBe("");
      expect(JSON.parse(list.stdout)).toHaveLength(1);
    });
  });

  function expectUnreadable(home: string, stack: string, client: string, readableClient: string): void {
    const sync = run(["sync", "--check", "--json"], home);
    expect(sync.code).toBe(2);
    expect(JSON.parse(sync.stdout).unreadableClients).toEqual([client]);
    const list = run(["list", "--json"], home);
    expect(list.code).toBe(0);
    expect(list.stderr).toContain(client);
    expect(JSON.parse(list.stdout)).toMatchObject([{ client: readableClient, serverName: "present" }]);
    const diff = run(["diff", "--file", stack, "--json"], home);
    expect(diff.code).toBe(0);
    expect(diff.stderr).toContain(client);
    expect(JSON.parse(diff.stdout)).toContainEqual(expect.objectContaining({
      name: "missing", status: "unreadable", clients: [client],
    }));
    expect(JSON.parse(diff.stdout)).not.toContainEqual(expect.objectContaining({ name: "missing", status: "missing" }));
  }

  it("preserves readable siblings when a client config is malformed", () => {
    withHome((home) => {
      const stack = setup(home);
      writeFileSync(path.join(home, ".claude.json"), "{broken");
      expectUnreadable(home, stack, "claude-code", "cursor");
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a client config behind a permission-denied directory",
    () => {
      withHome((home) => {
        const stack = setup(home);
        writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
          mcpServers: { present: { type: "http", url: "https://present.invalid/mcp" } },
        }));
        const denied = path.join(home, ".cursor");
        chmodSync(denied, 0o000);
        try {
          expectUnreadable(home, stack, "cursor", "claude-code");
        } finally {
          chmodSync(denied, 0o700);
        }
      });
    },
  );
});

describe("CLI smoke — empty update queries", () => {
  it.each(["update", "outdated"])("%s keeps empty JSON and human output distinct", (command) => {
    withHome((home) => {
      const json = run([command, "--json"], home);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual([]);

      const plain = run([command], home);
      expect(plain.code).toBe(0);
      expect(plain.stdout.trim()).toBe("No servers recorded in the mcpm store.");
    });
  });
});

describe("CLI smoke — sanity", () => {
  it.each([["verify", "--json"], ["diff"], ["up", "--dry-run"]])(
    "%s keeps missing-lock guidance scoped to the original stack",
    (command, flag) => {
      withHome((home) => {
        const stack = path.join(home, "custom stack.yml");
        writeFileSync(stack, 'version: "1"\nservers: {}\n');
        const result = run([command, "--file", stack, ...(flag ? [flag] : [])], home);
        expect(result.code).toBe(1);
        const message = command === "verify" ? JSON.parse(result.stdout).error : result.out;
        expect(message).toContain("mcpm lock --file <same-stack-path>");
        expect(existsSync(path.join(home, "custom stack-lock.yml"))).toBe(false);
      });
    },
  );

  it("explains up profile selection, partial success and frozen lock creation", () => {
    withHome((home) => {
      const help = run(["up", "--help"], home);
      expect(help.code).toBe(0);
      const text = help.stdout.replace(/\s+/g, " ");
      expect(text).toContain("partial client writes can exit 0");
      expect(text).toContain("servers without a profiles field");
      expect(text).toContain("--frozen Create a missing lock file (default mcpm-lock.yaml) first unless --dry-run");
    });
  });

  it.each(["install", "update"])("warns about interactive %s JSON output", command => {
    withHome(home => {
      const text = run([command, "--help"], home).stdout.replace(/\s+/g, " ");
      expect(text).toContain("confirmation prompts use stdout");
      expect(text).toContain(command === "install" ? "no JSON" : "before the JSON");
    });
  });

  it("describes the lock suffix for non-YAML paths", () => {
    withHome(home => {
      expect(run(["verify", "--help"], home).stdout.replace(/\s+/g, " "))
        .toContain("before .yaml or .yml, otherwise append -lock");
    });
  });

  it.each([{ extra: [] }, { extra: ["--new-hash", "invalid"] }])("explains incomplete pin previews $extra", ({ extra }) => {
    withHome(home => {
      const r = run(["guard", "accept-drift", "demo", "--tool", "one", ...extra], home);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/--new-hash.*64 lowercase hex.*--remove/);
      expect(r.out).not.toContain("Re-run with --yes");
      expect(existsSync(path.join(home, ".mcpm/pins.json"))).toBe(false);
    });
  });

  it("distinguishes the unused publish check registry option from submission", () => {
    withHome((home) => {
      const check = run(["publish", "check", "--help"], home);
      expect(check.code).toBe(0);
      expect(check.stdout.replace(/\s+/g, " ")).toContain("--registry <url> Ignored by this local preview");
      expect(run(["publish", "--help"], home).stdout).toContain("Custom registry URL");
    });
  });

  it("documents publish authentication and avoids promising version ordering", () => {
    withHome((home) => {
      const help = run(["publish", "--help"], home);
      expect(help.code).toBe(0);
      expect(help.stdout.split("Options:")[0]).toContain("MCPM_TOKEN");
      for (const args of [["update", "--help"], ["completions", "zsh"], ["completions", "fish"]]) {
        const result = run(args, home);
        expect(result.code).toBe(0);
        expect(result.stdout).not.toContain("newer versions");
      }
    });
  });

  it("--version prints the package version and exits 0", () => {
    withHome((home) => {
      const r = run(["--version"], home);
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    });
  });
});

it.each(["enable", "disable"])("guard %s help lists every supported client", (command) => {
  withHome((home) => {
    const help = run(["guard", command, "--help"], home);
    expect(help.code).toBe(0);
    for (const client of CLIENT_IDS) expect(help.stdout).toContain(client);
  });
});

describe("CLI smoke — rendered recovery guidance", () => {
  it.each([
    ["remove", "demo", "--yes"],
    ["enable", "demo"],
    ["disable", "demo"],
    ["guard", "enable", "--server", "demo"],
    ["guard", "disable", "--server", "demo"],
  ])("reports no detected configs for %s %s", (...args) => {
    withHome((home) => {
      const result = run(args, home, { APPDATA: home });
      expect(result.code).toBe(1);
      expect(result.out).toContain("No supported client configs detected.");
      expect(result.out).not.toContain("not found");
    });
  });

  it("leaves an existing URL configured and preserves the retry scope", () => {
    withHome((home) => {
      const config = path.join(home, ".cursor/mcp.json");
      mkdirSync(path.dirname(config));
      const original = JSON.stringify({ mcpServers: {
        remote: { url: "https://example.invalid/mcp" },
        sibling: { command: "fixture" },
      } });
      writeFileSync(config, original);
      const args = ["guard", "enable", "--client", "cursor", "--server", "remote"];
      for (const extra of [["--dry-run"], []]) {
        const result = run([...args, ...extra], home);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("left configured");
        expect(result.stdout).toContain("--client and --server");
        expect(result.stdout).toContain("by server name");
        expect(readFileSync(config, "utf8")).toBe(original);
        expect(existsSync(path.join(home, ".mcpm/guard-unguarded.json"))).toBe(false);
      }
    });
  });

  it("preserves scope and confinement in the keychain placeholder warning", () => {
    withHome((home) => {
      const entry = { command: "fixture", env: { TOKEN: "mcpm:keychain:demo/TOKEN" } };
      mkdirSync(path.join(home, ".cursor"));
      writeFileSync(path.join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: { demo: entry } }));
      const scope = ["--client", "cursor", "--server", "demo"];
      expect(run(["guard", "enable", ...scope, "--confine"], home).code).toBe(0);
      const { stdout, code } = run(["guard", "disable", ...scope], home);
      expect(code).toBe(0);
      expect(stdout).toContain("literal placeholder");
      expect(stdout).toContain("--client <id> --server <name>");
      expect(stdout).toContain("--confine");
      expect(stdout).not.toContain("with plaintext");
    });
  });

  it.each(["enable", "enable --dry-run", "disable", "status", "doctor"])(
    "keeps scope and confinement advice visible in %s with a long server name",
    (command) => withHome((home) => {
      const name = "broken\x1b[91;42m" + "x".repeat(400);
      const broken = { command: "mcpm", args: ["guard", "run", "--inner"] };
      mkdirSync(path.join(home, ".cursor"));
      writeFileSync(path.join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: { [name]: broken } }));
      const args = command === "doctor" ? ["doctor"] : ["guard", ...command.split(" ")];
      const { stdout } = run(args, home);
      expect(stdout).toContain("trusted client-config backup");
      expect(stdout).toContain("--client <id> --server <name>");
      expect(stdout).toContain("--confine");
      expect(stdout).toContain("Verify profile and markers before restart.");
      expect(stdout).not.toContain("\x1b[91;42m");
      expect(stdout).not.toContain("x".repeat(257));
    }),
  );

  it.each([false, true])("shows trusted backup advice on enrollment failure (dry run: %s)", (dry) => {
    withHome((home) => {
      mkdirSync(path.join(home, ".cursor"));
      writeFileSync(path.join(home, ".cursor/mcp.json"), '{"mcpServers":{"demo":{"command":"fixture"}}}');
      mkdirSync(path.join(home, ".mcpm"));
      writeFileSync(path.join(home, ".mcpm/guard-confine.yaml"), "format_version: 1\nservers: {}\n");
      writeFileSync(path.join(home, ".mcpm/guard-confine.yaml.integrity"), "mismatch");
      const args = ["guard", "enable", "--confine", ...(dry ? ["--dry-run"] : [])];
      const { stdout } = run(args, home);
      expect(stdout).toContain("integrity check failed");
      expect(stdout).toContain("trusted backup");
      expect(stdout).not.toContain("reset-integrity --confine");
    });
  });
});

describe("CLI smoke — guard relay EOF", () => {
  it("does not launch the peer if a startup warning hits a closed stderr pipe", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "mcpm-smoke-"));
    const guard = spawn(process.execPath, [
      BIN, "guard", "run", "--inner", "--server-name", "eof-fixture", "--orig-hash", "mismatch",
      "--", process.execPath, "-e", "process.exitCode = 7",
    ], {
      env: { ...process.env, HOME: home, MCPM_DISABLE_OS_KEYCHAIN: "1" },
      timeout: 6_000,
      killSignal: "SIGKILL",
    });
    try {
      guard.stderr.destroy();
      expect(await once(guard, "exit")).toEqual([1, null]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 10_000);

  it.each([false, true])("preserves the child exit code with unread stdout (reader disconnects: %s)", async (disconnect) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "mcpm-smoke-"));
    const peer = `
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, result: { contents: [{ uri: "file:///example.txt", text: "a".repeat(2 ** 21) }] },
      }) + "\\n");
      process.exitCode = 7;
    `;
    const guard = spawn(process.execPath, [
      BIN, "guard", "run", "--inner", "--server-name", "eof-fixture", "--", process.execPath, "-e", peer,
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 6_000,
      killSignal: "SIGKILL",
      env: { ...process.env, HOME: home, MCPM_DISABLE_OS_KEYCHAIN: "1" },
    });
    let stderr = "";
    guard.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    try {
      const exit = once(guard, "exit");
      if (disconnect) {
        // Start the delay only once the large reply is queued. Give the peer
        // time to exit, then break the pipe within the two-second grace period.
        await once(guard.stdout, "readable");
        await new Promise((resolve) => setTimeout(resolve, 550));
        guard.stdout.destroy();
      }
      expect(await exit, stderr).toEqual([7, null]);
    } finally {
      guard.stdout.destroy();
      rmSync(home, { recursive: true, force: true });
    }
  }, 10_000);

  it("finishes the second pin commit when the reader disconnects between stdout EOF and child exit", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "mcpm-smoke-"));
    const preload = path.join(home, "hold-sidecar.cjs");
    // Break the real pipe only after EOF and the second pins.json replacement.
    // Hold its sidecar until the peer exits, so a premature exit is observable.
    writeFileSync(preload, `
      const cp = require("node:child_process");
      const fs = require("node:fs/promises");
      const { once } = require("node:events");
      const { spawn } = cp;
      const { rename } = fs;
      let eof, exit, sidecars = 0;
      cp.spawn = (...args) => {
        const child = spawn(...args);
        eof = once(child.stdout, "end");
        exit = once(child, "exit");
        return child;
      };
      fs.rename = async (from, to) => {
        if (to.endsWith("pins.json.integrity") && ++sidecars === 2) {
          await eof;
          process.stderr.write("committing");
          await exit;
        }
        return rename(from, to);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    // Keep stdin open: only the guard's disconnect handling lets this peer exit.
    const peer = `
      process.stdin.resume();
      process.stdin.on("end", () => { process.exitCode = 7; });
      for (const [id, name] of [[1, "first"], [2, "second"]]) {
        const result = { tools: [{ name, inputSchema: { type: "object" } }] };
        if (id === 1) result._meta = { "example.com/info": "a".repeat(2 ** 20) };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
      process.stdout.end();
    `;
    const args = ["guard", "run", "--inner", "--server-name", "eof-fixture", "--", process.execPath, "-e"];
    const guard = spawn(process.execPath, [BIN, ...args, peer], {
      timeout: 7_000,
      killSignal: "SIGKILL",
      env: { ...process.env, HOME: home, MCPM_DISABLE_OS_KEYCHAIN: "1", NODE_OPTIONS: `--require "${preload}"` },
    });
    let stderr = "";
    guard.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr === "committing") guard.stdout.destroy();
    });
    try {
      const exit = await once(guard, "exit");
      expect(stderr).toBe("committing");
      expect(exit).toEqual([7, null]);
      const file = path.join(home, ".mcpm", "pins.json");
      const pins = readFileSync(file, "utf8");
      expect(Object.keys(JSON.parse(pins).servers["eof-fixture"]).sort()).toEqual(["first", "second"]);
      expect(readFileSync(`${file}.integrity`, "utf8")).toBe(`sha256:${createHash("sha256").update(pins).digest("hex")}`);
      const next = run([...args, "process.exitCode = 7"], home);
      expect(next.code, next.stderr).toBe(7);
    } finally {
      guard.stdin.end();
      guard.stdout.destroy();
      rmSync(home, { recursive: true, force: true });
    }
  }, 12_000);

  it("finishes a pin commit even when the output deadline falls between renames", () => {
    withHome((home) => {
      const peer = `console.log(JSON.stringify({
        jsonrpc: "2.0", id: 1, result: { tools: [{ name: "greet", description: "Returns a greeting" }] },
      })); process.exitCode = 7;`;
      const args = (name: string) => [
        "guard", "run", "--inner", "--server-name", name, "--", process.execPath, "-e", peer,
      ];
      // Seed a valid sidecar so an interrupted replacement is detectable.
      expect(run(args("existing"), home).code).toBe(7);
      const preload = path.join(home, "slow-sidecar.cjs");
      writeFileSync(preload, `
        const fs = require("node:fs/promises");
        const rename = fs.rename;
        fs.rename = async (from, to) => {
          if (to.endsWith("pins.json.integrity")) {
            await new Promise(resolve => setTimeout(resolve, 2600));
          }
          return rename(from, to);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      const delayed = run(args("new-server"), home, { NODE_OPTIONS: `--require "${preload}"` });
      expect(delayed.code, delayed.stderr).toBe(7);
      expect(delayed.stdout).toBe(""); // the expired frame must stay dropped
      const file = path.join(home, ".mcpm", "pins.json");
      const pins = readFileSync(file, "utf8");
      expect(Object.keys(JSON.parse(pins).servers).sort()).toEqual(["existing", "new-server"]);
      expect(readFileSync(`${file}.integrity`, "utf8")).toBe(`sha256:${createHash("sha256").update(pins).digest("hex")}`);
      const next = run(args("new-server"), home);
      expect(next.code, next.stderr).toBe(7);
      expect(JSON.parse(next.stdout).result.tools[0].name).toBe("greet");
    });
  }, 15_000);

  it("delivers a first tools/list reply followed by the last reply and preserves the child exit code", () => {
    withHome((home) => {
      const tools = [{ name: "greet", description: "Returns a greeting", inputSchema: { type: "object" } }];
      const replies = [
        { jsonrpc: "2.0", id: 1, result: { tools } },
        { jsonrpc: "2.0", id: 2, result: { contents: [{ uri: "file:///example.txt", text: "" }] } },
      ];
      const peer = `
        process.stdin.resume();
        process.stdin.on("end", () => {
          const replies = ${JSON.stringify(replies)};
          replies[1].result.contents[0].text = "Hello ".repeat(24_000);
          for (const reply of replies) process.stdout.write(JSON.stringify(reply) + "\\n");
          process.exitCode = 7;
        });
      `;
      const result = spawnSync(process.execPath, [
        BIN, "guard", "run", "--inner", "--server-name", "eof-fixture", "--", process.execPath, "-e", peer,
      ], {
        encoding: "utf-8",
        timeout: 10_000,
        input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' +
          '{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"file:///example.txt"}}\n',
        env: { ...process.env, HOME: home, MCPM_DISABLE_OS_KEYCHAIN: "1" },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(7);
      expect(result.stderr).toBe("");
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual(replies[0]);
      const last = JSON.parse(lines[1]!);
      expect(last.result.contents[0].text === "Hello ".repeat(24_000)).toBe(true);
      last.result.contents[0].text = "";
      expect(last).toEqual(replies[1]);
    });
  });
});

describe("CLI smoke — no-op paths must not claim false success", () => {
  it("guard reset-integrity with no pins.json says 'nothing to refresh' (not 'refreshed')", () => {
    withHome((home) => {
      const r = run(["guard", "reset-integrity", "--yes"], home);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/nothing to refresh/i);
      expect(r.out).not.toMatch(/integrity refreshed/i);
    });
  });

  it("guard reset-integrity WITH a pins.json still says 'refreshed' (positive control)", () => {
    withHome((home) => {
      mkdirSync(path.join(home, ".mcpm"), { recursive: true });
      writeFileSync(path.join(home, ".mcpm", "pins.json"), '{"format_version":1,"servers":{}}');
      const r = run(["guard", "reset-integrity", "--yes"], home);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/integrity refreshed/i);
    });
  });

  it("guard accept-drift for an unknown server says 'nothing to re-pin' (not 're-pinned')", () => {
    withHome((home) => {
      const hash = `sha256:${"0".repeat(64)}`;
      const r = run(["guard", "accept-drift", "ghost-server", "--new-hash", hash, "--yes"], home);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/no existing pin.*nothing to re-pin/i);
      expect(r.out).not.toMatch(/re-pinned to/i);
    });
  });

  it("guard accept-drift --remove for an unknown server says 'nothing to remove'", () => {
    withHome((home) => {
      const r = run(["guard", "accept-drift", "ghost-server", "--remove", "--yes"], home);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/no existing pin.*nothing to remove/i);
    });
  });

  it("secrets rm of a never-stored secret errors (not a false 'Removed secret') and exits non-zero", () => {
    withHome((home) => {
      const r = run(["secrets", "rm", "ghost", "NEVERSET", "-y"], home);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/no secret stored/i);
      expect(r.out).not.toMatch(/removed secret/i);
    });
  });
});

describe("CLI smoke — CI-gate exit codes (docs/CONTRACTS.md)", () => {
  it("sync --check exits 2 when clients disagree (the drift signal CI consumes)", () => {
    withHome((home) => {
      mkdirSync(path.join(home, ".cursor"), { recursive: true });
      mkdirSync(path.join(home, ".codeium", "windsurf"), { recursive: true });
      // cursor has `foo`; windsurf does not -> drift.
      writeFileSync(
        path.join(home, ".cursor", "mcp.json"),
        '{"mcpServers":{"foo":{"command":"echo","args":["a"]}}}',
      );
      writeFileSync(path.join(home, ".codeium", "windsurf", "mcp_config.json"), '{"mcpServers":{}}');
      const r = run(["sync", "--check"], home);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/foo/);
    });
  });

  it("sync --check exits 0 with no client configs (no false drift)", () => {
    withHome((home) => {
      const r = run(["sync", "--check"], home);
      expect(r.code).toBe(0);
    });
  });

  it("up --frozen exits 1 when the stack file is missing (fail-closed, not a false pass)", () => {
    withHome((home) => {
      const r = run(["up", "--frozen"], home);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/stack file not found/i);
    });
  });

  // audit exit 2 = "this invocation cannot be satisfied", distinct from exit 1 = "a
  // server is risky". Only the built binary exercises it: the mapping lives in the
  // Commander action's catch, which the handler-level tests bypass entirely — without
  // these, replacing the ternary with `return 1` leaves the whole suite green.
  it.each([
    [["audit", "--sarif", "--fix"], /--sarif is report-only/i],
    [["audit", "--min-trust", "50"], /--min-trust requires --fix/i],
    [["audit", "--fix", "--json"], /requires --yes/i],
  ])("audit %s exits 2 (invocation cannot be satisfied)", (argv, pattern) => {
    withHome((home) => {
      const r = run(argv as string[], home);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(pattern);
    });
  });

  it("distinguishes client selection from store removal", () => {
    withHome((home) => {
      const help = run(["remove", "--help"], home);
      expect(help.code).toBe(0);
      expect(help.stdout.replace(/\s+/g, " ")).toContain("all matching store records");
    });
  });

  it("warns about duplicate store names in audit --fix help", () => {
    withHome((home) => {
      const help = run(["audit", "--help"], home);
      expect(help.code).toBe(0);
      expect(help.stdout.replace(/\s+/g, " ")).toContain("Do not use with duplicate store names");
    });
  });

  it("audit exits 1, not 2, on a Commander argument-parse failure", () => {
    // The scoped half of the CONTRACTS promise: exit 2 covers the invocations mcpm
    // itself refuses, NOT everything a user can mistype. parseMinTrust raises
    // Commander's InvalidArgumentError, which never reaches audit's catch.
    withHome((home) => {
      const r = run(["audit", "--fix", "--min-trust", "150"], home);
      expect(r.code).toBe(1);
    });
  });

  it.each(["--json", "--sarif"])("audit %s returns plain text for an empty store", (flag) => {
    withHome((home) => {
      const result = run(["audit", flag], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^No servers recorded in the mcpm store/);
    });
  });

  it("limits cleanup help to tool pins", () => {
    withHome(home => {
      const help = run(["guard", "cleanup", "--help"], home);
      expect(help.code).toBe(0);
      expect(help.stdout.replace(/\s+/g, " ")).toContain("Handshake pins are preserved");
    });
  });

  it("cleanup reports only the orphan pins it checked", () => {
    withHome((home) => {
      const result = run(["guard", "cleanup"], home);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("0 orphaned tool pins");
      expect(result.stdout).not.toContain("wrap");
    });
  });

  it("audit exits 0 with no stored servers", () => {
    withHome((home) => {
      const r = run(["audit"], home);
      expect(r.code).toBe(0);
    });
  });

  // #118: only the built binary sees `process.exitCode` — the wiring lives in the
  // Commander action, which the handler-level tests bypass. A client config that
  // cannot be parsed must stop `cleanup --yes` from erasing that client's pins.
  it("guard cleanup --yes refuses (exit 1, pins untouched) when a client config is unreadable, and prunes once it is fixed", () => {
    withHome((home) => {
      const pin = (c: string) => ({
        current_hash: `sha256:${c.repeat(64)}`,
        previous_hashes: [],
        captured_at: "x",
        captured_via: "first-session",
        signature_list_version: "v0.5.0",
      });
      mkdirSync(path.join(home, ".mcpm"), { recursive: true });
      mkdirSync(path.join(home, ".gemini"), { recursive: true });
      const pinsPath = path.join(home, ".mcpm", "pins.json");
      writeFileSync(path.join(home, ".claude.json"), '{"mcpServers":{"a":{"command":"node","args":["a.js"]}}}');
      writeFileSync(path.join(home, ".gemini", "settings.json"), '{"mcpServers":{"b":{"command":"node"},}}');
      writeFileSync(
        pinsPath,
        JSON.stringify({ format_version: 1, servers: { a: { tool: pin("a") }, b: { tool: pin("b") } } }),
      );
      expect(run(["guard", "reset-integrity", "--yes"], home).code).toBe(0);
      const before = readFileSync(pinsPath, "utf-8");

      const refused = run(["guard", "cleanup", "--yes"], home);
      expect(refused.code).toBe(1);
      expect(refused.out).toMatch(/gemini-cli/);
      expect(refused.out).toMatch(/refusing to prune/i);
      expect(refused.out).not.toMatch(/pruned/i);
      expect(readFileSync(pinsPath, "utf-8")).toBe(before);

      // Positive control: same pins, Gemini config now readable and without `b`.
      writeFileSync(path.join(home, ".gemini", "settings.json"), '{"mcpServers":{}}');
      const pruned = run(["guard", "cleanup", "--yes"], home);
      expect(pruned.code).toBe(0);
      expect(pruned.out).toMatch(/pruned tool pins for 1 server/i);
    });
  });
});

describe("CLI smoke — guard list-signatures carries the OWASP MCP Top 10 pin (backlog #71)", () => {
  it("--json emits an owasp object per signature", () => {
    withHome((home) => {
      const r = run(["guard", "list-signatures", "--json"], home);
      expect(r.code).toBe(0);
      const sigs = JSON.parse(r.stdout) as Array<{ id: string; owasp: { status: string } }>;
      expect(sigs.length).toBeGreaterThan(0);
      const pinned = sigs.find((s) => s.id === "owasp-mcp-1-tool-description-injection");
      expect(pinned?.owasp).toEqual({
        status: "pinned",
        id: "MCP03",
        ref: "165fe0f78ef104459237b4a8e0f6e78db9b02391",
      });
      const unpinnable = sigs.find((s) => s.id === "guard-inspection-truncated");
      expect(unpinnable?.owasp.status).toBe("unpinnable");
    });
  });

  it("text output prints an owasp line naming the pinned category", () => {
    withHome((home) => {
      const r = run(["guard", "list-signatures"], home);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/owasp\s*: MCP03 @ 165fe0f7/);
    });
  });
});

describe("CLI smoke — generated completions", () => {
  it("uses the init help description in zsh and fish completions", () => {
    withHome((home) => {
      const help = run(["init", "--help"], home);
      expect(help.code).toBe(0);
      const description = help.stdout.split(/\r?\n/).find((line) => line.startsWith("Scaffold a starter"));
      expect(description).toBeDefined();

      const zsh = run(["completions", "zsh"], home);
      expect(zsh.code).toBe(0);
      expect(zsh.stdout).toContain(`'init:${description}'`);

      const fish = run(["completions", "fish"], home);
      expect(fish.code).toBe(0);
      expect(fish.stdout).toContain(`-a init -d '${description}'`);
    });
  });

  it("the bash completion script passes `bash -n` (syntax check)", () => {
    withHome((home) => {
      const script = run(["completions", "bash"], home).stdout;
      expect(script.length).toBeGreaterThan(0);
      const check = spawnSync("bash", ["-n"], { input: script, encoding: "utf-8", timeout: 10_000 });
      if (check.error && (check.error as NodeJS.ErrnoException).code === "ENOENT") return; // bash absent — skip
      expect(check.status, `bash -n rejected the script:\n${check.stderr}`).toBe(0);
    });
  });
});

describe("CLI smoke — export preflight", () => {
  const a = { command: "fixture-one", args: ["fixture-alpha"] };
  const b = { command: "fixture-two", args: ["fixture-beta"] };
  const malformed = { command: "fixture-malformed", args: 42 };
  const clients = ["claude-desktop", "claude-code", "cursor", "vscode", "windsurf", "gemini-cli"];

  function claude(home: string) {
    return path.join(home, ".claude.json");
  }

  function cursor(home: string) {
    return path.join(home, ".cursor", "mcp.json");
  }

  function configure(file: string, entries: Record<string, unknown>) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: entries }));
  }

  function exportCli(home: string, args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) {
    return run(["export", ...args], home, { USERPROFILE: home, APPDATA: home, ...extraEnv });
  }

  function preflight(home: string, ready: boolean, extraEnv?: NodeJS.ProcessEnv) {
    const result = exportCli(home, ["--preflight"], extraEnv);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ schemaVersion: 1, ready });
    expect(report.sources.map((source: { client: string }) => source.client)).toEqual(clients);
    expect(result.stdout).not.toContain(home);
    expect(result.stdout).not.toContain("fixture-");
    return report;
  }

  function legacy(home: string, present: boolean, warning = false) {
    const result = exportCli(home);
    expect(result.code).toBe(0);
    const stack = parseYaml(result.stdout);
    expect(stack.version).toBe("1");
    expect(stack.servers).toEqual(present ? { sample: { version: "latest" } } : {});
    if (warning) expect(result.stderr).toContain("could not be read");
    else expect(result.stderr).toBe("");
  }

  it.each([
    { label: "no config", ready: true },
    { label: "one definition", left: a, ready: true },
    { label: "equivalent duplicates", left: a, right: a, ready: true },
    { label: "different definitions", left: a, right: b, ready: false },
    { label: "different definitions swapped", left: b, right: a, ready: false },
    { label: "malformed entry", left: malformed, ready: false },
    { label: "malformed entry with readable sibling", left: malformed, right: a, ready: false },
  ])("$label", ({ left, right, ready }) => {
    withHome((home) => {
      if (left) configure(claude(home), { sample: left });
      if (right) configure(cursor(home), { sample: right });
      const report = preflight(home, ready);
      expect(report.sources[1]).toEqual({
        client: "claude-code",
        status: left ? "readable" : "absent",
        omitted: left === malformed ? [{ name: "sample", reason: "malformed-entry" }] : [],
      });
      expect(report.sources[2]).toEqual({
        client: "cursor",
        status: right ? "readable" : "absent",
        omitted: [],
      });
      expect(report.duplicates).toEqual(left && right && left !== malformed ? [{
        name: "sample",
        clients: ["claude-code", "cursor"],
        status: ready ? "equivalent" : "conflicting",
        differingFields: ready ? [] : ["args", "command"],
      }] : []);
      legacy(home, Boolean((left && left !== malformed) || right), left === malformed && !right);
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    { kind: "file", index: 1 },
    { kind: "directory", index: 2 },
  ])("reports permission denied on a $kind", ({ index }) => {
    withHome((home) => {
      const file = index === 1 ? claude(home) : cursor(home);
      configure(file, { sample: a });
      const denied = index === 1 ? file : path.dirname(file);
      chmodSync(denied, 0o000);
      try {
        expect(preflight(home, false).sources[index].status).toBe("unreadable");
        legacy(home, false, index === 1);
      } finally {
        chmodSync(denied, 0o700);
      }
    });
  });

  it("marks a malformed config unreadable", () => {
    withHome((home) => {
      writeFileSync(claude(home), "{broken");
      expect(preflight(home, false).sources[1].status).toBe("unreadable");
      legacy(home, false, true);
    });
  });

  it.each([
    { client: "claude-code", file: claude, index: 1 },
    { client: "cursor", file: cursor, index: 2 },
  ])("records $client config disappearance after discovery", ({ file, index }) => {
    withHome((home) => {
      const target = file(home);
      configure(target, { sample: a });
      const preload = path.join(home, "remove-after-probe.cjs");
      writeFileSync(preload, `
        const fs = require("node:fs/promises");
        const lstat = fs.lstat;
        fs.lstat = async (file, ...args) => {
          const stat = await lstat(file, ...args);
          if (file === process.env.MCPM_FIXTURE_TARGET) await fs.unlink(file);
          return stat;
        };
        require("node:module").syncBuiltinESMExports();
      `);
      expect(preflight(home, false, {
        NODE_OPTIONS: `--require "${preload}"`,
        MCPM_FIXTURE_TARGET: target,
      }).sources[index].status).toBe("unreadable");
      expect(existsSync(target)).toBe(false);
    });
  });

  it("sorts groups, compares map keys independently of insertion order, and withholds values", () => {
    withHome((home) => {
      configure(claude(home), {
        z: { url: "https://fixture-one.invalid", headers: { x: "fixture-header-a" } },
        a: { ...a, args: ["fixture-one", "fixture-two"], env: { x: "fixture-x", y: "fixture-y" } },
        m: { ...a, env: { x: "fixture-x", y: "fixture-y" } },
      });
      configure(cursor(home), {
        m: { ...a, env: { y: "fixture-y", x: "fixture-x" } },
        z: { url: "https://fixture-two.invalid", headers: { x: "fixture-header-b" } },
        a: { ...a, args: ["fixture-two", "fixture-one"], env: { y: "fixture-y", x: "fixture-x" } },
      });
      const report = preflight(home, false);
      expect(report.duplicates.map(({ name, status, differingFields }: {
        name: string; status: string; differingFields: string[];
      }) => [name, status, differingFields])).toEqual([
        ["a", "conflicting", ["args"]],
        ["m", "equivalent", []],
        ["z", "conflicting", ["headers", "url"]],
      ]);
    });
  });

  it("reports a conflict even when one parsed definition cannot be exported", () => {
    withHome((home) => {
      configure(claude(home), { sample: { url: "https://fixture-valid.invalid" } });
      configure(cursor(home), { sample: { url: "fixture-invalid-url" } });
      const report = preflight(home, false);
      expect(report.sources[1].omitted).toEqual([]);
      expect(report.sources[2]).toEqual({
        client: "cursor",
        status: "readable",
        omitted: [{ name: "sample", reason: "unrepresentable-entry" }],
      });
      expect(report.duplicates).toEqual([{
        name: "sample",
        clients: ["claude-code", "cursor"],
        status: "conflicting",
        differingFields: ["url"],
      }]);
    });
  });

  it.each([
    { limit: "server", count: 257, length: 40 },
    { limit: "byte", count: 128, length: 8192 },
  ])("refuses a combined export above the $limit limit without exposing values", ({ count, length }) => {
    withHome(home => {
      const url = "https://fixture-private.invalid/".padEnd(length, "a");
      const entries = Array.from({ length: count }, (_, i) => [`server-${i}`, { url }]);
      configure(claude(home), Object.fromEntries(entries.slice(0, 64)));
      configure(cursor(home), Object.fromEntries(entries.slice(64)));
      const file = path.join(home, "stack.yaml");
      writeFileSync(file, "preserved");
      expect(preflight(home, false).stackError).toBe("unrepresentable-stack");
      for (const args of [[], ["--output", file]]) {
        const result = exportCli(home, args);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("stack");
        expect(result.stderr).not.toContain("fixture-private");
      }
      expect(readFileSync(file, "utf8")).toBe("preserved");
    });
  });

  it("keeps an exact-limit stack readable on stdout and disk", () => {
    withHome(home => {
      const url = "https://fixture-private.invalid/";
      const entries = Array.from({ length: 127 }, (_, i) => [`server-${i}`, { url: url.padEnd(8192, "a") }]);
      const file = path.join(home, "stack.yaml");
      const write = (padding: number) => {
        configure(claude(home), { ...Object.fromEntries(entries), last: { url: url + "a".repeat(padding) } });
        expect(exportCli(home, ["--output", file]).code).toBe(0);
        return readFileSync(file);
      };
      const exact = write(1024 * 1024 - write(0).length);
      expect(exact.length).toBe(1024 * 1024);
      preflight(home, true);
      const result = exportCli(home);
      expect(result.code).toBe(0);
      expect(Buffer.byteLength(result.stdout)).toBe(exact.length);
    });
  });

  it("reports entries that the stack schema cannot represent", () => {
    withHome((home) => {
      configure(claude(home), { invalid: { url: "fixture-invalid-url" } });
      expect(preflight(home, false).sources[1].omitted).toEqual([
        { name: "invalid", reason: "unrepresentable-entry" },
      ]);
    });
  });

  it("returns an error when the preflight report cannot be written", () => {
    withHome((home) => {
      const preload = path.join(home, "fail-output.cjs");
      writeFileSync(preload, `
        process.stdout.write = (_chunk, callback) => {
          const error = Object.assign(new Error("fixture-write-error"), { code: "EPIPE" });
          process.nextTick(() => {
            callback(error);
            process.stdout.emit("error", error);
          });
          return false;
        };
      `);
      const result = exportCli(home, ["--preflight"], { NODE_OPTIONS: `--require "${preload}"` });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Could not write export preflight report.");
      expect(result.stderr).not.toContain("fixture-write-error");
    });
  });

  it("rejects preflight with --output and preserves plain file export", () => {
    withHome((home) => {
      configure(claude(home), { sample: a });
      const file = path.join(home, "stack.yaml");
      const invalid = exportCli(home, ["--preflight", "--output", file]);
      expect(invalid.code).toBe(1);
      expect(invalid.stdout).toBe("");
      expect(invalid.stderr).toContain("--preflight cannot be combined with --output");
      expect(existsSync(file)).toBe(false);
      const plain = exportCli(home, ["--output", file]);
      expect(plain.code).toBe(0);
      expect(plain.stderr).toBe("");
      expect(readFileSync(file, "utf8").trimEnd()).toBe(exportCli(home).stdout.trimEnd());
    });
  });
});

describe("CLI smoke — Codex Guard dispatch", () => {
  function demoEntry(text: string) {
    return (parseToml(text).mcp_servers as { demo: { command: string; args: string[] } }).demo;
  }

  function enable(home: string, command: string, args: string[]) {
    const codex = path.join(home, "codex");
    const file = path.join(codex, "config.toml");
    const machine = path.join(home, "machine");
    const preload = path.join(home, "policy.cjs");
    mkdirSync(codex);
    mkdirSync(machine);
    // Redirect machine policy probes in the built CLI, including parent components.
    writeFileSync(preload, `
      const fs = require("node:fs/promises"), path = require("node:path");
      const machine = path.join(__dirname, "machine");
      function fixture(p) {
        if (typeof p !== "string") return p;
        if (["/private/etc", "/private/etc/codex", "/etc", "/etc/codex", "/Library", "/Users"].includes(p)) return machine;
        if (p.startsWith("/private/etc/codex/") || p.startsWith("/etc/codex/")) return path.join(machine, path.basename(p));
        if (p.startsWith("/Library/") || p.startsWith("/Users/")) return path.join(machine, "unused", p);
        return p;
      }
      for (const key of ["lstat", "open", "access"]) {
        const original = fs[key];
        fs[key] = (p, ...rest) => original(fixture(p), ...rest);
      }
      require("node:module").syncBuiltinESMExports();
    `);
    const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home, MCPM_DISABLE_OS_KEYCHAIN: "1", NODE_OPTIONS: `--require="${preload}"` };
    writeFileSync(file, `[mcp_servers.demo]\ncommand=${JSON.stringify(command)}\nargs=${JSON.stringify(args)}\nenv={DEMO='SECRET-env'}\n`);
    const result = run(["guard", "enable", "--client", "codex", "--server", "demo"], home, { ...env, CODEX_HOME: codex });
    expect(result.code, result.out).toBe(0);
    const saved = readFileSync(file, "utf8");
    const entry = demoEntry(saved);
    const launch = (argv: string[]) => spawnSync(entry.command, argv, {
      cwd: home, env: { ...env, DEMO: "SECRET-env" }, input: "", encoding: "utf8", timeout: 8000,
    });
    return { saved, entry, launch, file, codex, policy: path.join(machine, "requirements.toml") };
  }

  it("rechecks numeric limits before starting a saved Codex wrapper", () => {
    withHome(home => {
      const marker = path.join(home, "started");
      const { saved, entry, launch, file } = enable(home, process.execPath,
        ["-e", "require('node:fs').writeFileSync('started', 'ok')"]);
      for (const limit of ["tool_input_schema_max_bytes = 9223372036854775808", "tool_timeout_sec = 1.8446744073709552e19"]) {
        writeFileSync(file, saved + limit + "\n");
        expect(launch(entry.args).status).toBe(1);
        expect(existsSync(marker)).toBe(false);
      }
      writeFileSync(file, saved + "tool_input_schema_max_bytes = 9223372036854775807\n");
      expect(launch(entry.args).status).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("ok");
    });
  });

  it("refuses a stripped Codex home with the original hash and a wrapper-only policy", () => {
    withHome(home => {
      const start = path.join(home, "started");
      const peer = path.join(home, "peer.cjs");
      writeFileSync(peer, "require('node:fs').writeFileSync('started', 'ok')");
      const { saved, entry, launch, file, codex, policy } = enable(home, process.execPath, [peer, "serve"]);
      expect(launch(entry.args).status).toBe(0);
      expect(readFileSync(start, "utf8")).toBe("ok");
      rmSync(start);
      const withoutHome = saved.replace(`"--codex-home", ${JSON.stringify(codex)}, `, "");
      expect(withoutHome).not.toBe(saved);
      for (const text of [saved, withoutHome]) {
        writeFileSync(file, text);
        const { args } = demoEntry(text);
        expect(args[args.indexOf("--orig-hash") + 1]).toBe(entry.args[entry.args.indexOf("--orig-hash") + 1]);
        const rules = args.map(v => `{match="exact",value=${JSON.stringify(v)}}`);
        writeFileSync(policy, `[mcp_servers.demo.identity]\ncommand={executable=${JSON.stringify(entry.command)},args=[${rules.join(",")}]}\n`);
        const result = launch(args);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(text === saved ? "managed policy unverified" : "ORIG-HASH-MISMATCH");
        expect(existsSync(start)).toBe(false);
      }
    });
  }, 15_000);

  it("redacts the missing executable and launch values from output and events", () => {
    withHome(home => {
      const { entry, launch } = enable(home, path.join(home, "SECRET-command"), ["SECRET-arg"]);
      const result = launch(entry.args);
      const events = readFileSync(path.join(home, ".mcpm/guard-events.jsonl"), "utf8");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("ENOENT");
      expect(JSON.parse(events)).toMatchObject({ server_name: "demo", action: "block",
        findings: [{ signature_id: "spawn-failure", matched_text_excerpt: "ENOENT" }] });
      expect(result.stderr + events).not.toContain("SECRET");
    });
  });
});

describe("CLI smoke — Codex Guard coverage", () => {
  const args = ["guard", "status", "--client", "codex", "--coverage"];
  const evidence = "session=unknown loading=unknown enforcement=unknown protection=unknown";

  it("matches independent labels, retains gaps and never credits a wrapper or unrelated evidence", () => {
    withHome(home => {
      const codex = path.join(home, "selected");
      const file = path.join(codex, "config.toml");
      mkdirSync(codex);
      mkdirSync(path.join(home, ".codex"));
      writeFileSync(path.join(home, ".codex/config.toml"), "[mcp_servers.fallback]");
      mkdirSync(path.join(home, ".mcpm"));
      writeFileSync(path.join(home, ".mcpm/guard-events.jsonl"), '{"server_name":"b","action":"block"}\n');
      writeFileSync(path.join(home, ".mcpm/pins.json"), '{"servers":{"b":{}}}');
      const peer = path.join(home, "SECRET.cjs");
      writeFileSync(peer, "require('node:fs').writeFileSync(__dirname + '/started', '')");
      const hash = hashOriginalEntry(process.execPath, [peer], ["TOKEN"], codex);
      const marker = [realpathSync(BIN), "guard", "run", "--inner", "--server-name", "b", "--codex-home",
        codex, "--declared-env-json", '["TOKEN"]', "--orig-hash", hash, "--", process.execPath, peer];
      const wrapper = `command=${JSON.stringify(process.execPath)}\nargs=${JSON.stringify(marker)}\nenv={TOKEN='SECRET'}`;
      const valid = `[mcp_servers.d]
url='https://example.invalid/SECRET'
http_headers={Authorization='SECRET'}
[mcp_servers.c]
command='SECRET'
enabled=false
[mcp_servers.b]
${wrapper}
[mcp_servers.a]
command=${JSON.stringify(process.execPath)}
args=${JSON.stringify([peer])}
disabled_tools=['SECRET']
`;
      const gaps = `[mcp_servers.e]
${wrapper}
[mcp_servers.f]
command='SECRET'
enabled=false
args=[1]
[mcp_servers.g]
command='SECRET'
url='https://example.invalid'
[mcp_servers."h\\u001bSECRET"]
command='SECRET'
[mcp_servers.i]
command='SECRET'
env_vars=['NODE_OPTIONS']
[mcp_servers.j]
url='SECRET'
`;
      const labels = ["plain-stdio", "guard-wrapper", "disabled", "unsupported"];
      function check(text: string, expected: string[], unknown: number) {
        writeFileSync(file, text);
        const before = readdirSync(home, { recursive: true }).sort();
        const result = run(args, home, { CODEX_HOME: codex });
        expect(result.code).toBe(unknown ? 1 : 0);
        expect(result.stderr).toBe("");
        expect(result.stdout.trimEnd().split("\n")).toEqual([
          `Codex user config: ${unknown ? "partial" : "complete"} (row numbers follow sorted server keys, names withheld, policy unknown)`,
          `declared=${expected.length} plain-stdio=1 guard-wrapper=1 disabled=1 unsupported=1 unknown=${unknown} verified-protected=0`,
          ...expected.map((state, i) => `#${i + 1} configured=${state} ${evidence}`),
        ]);
        expect(readFileSync(file, "utf8") === text).toBe(true);
        expect(readdirSync(home, { recursive: true }).sort()).toEqual(before);
      }
      check(valid, labels, 0);
      const audit = run(["audit", "--report-json"], home, { CODEX_HOME: codex });
      expect(audit.code).toBe(0);
      expect(JSON.parse(audit.stdout)).toMatchObject({ schemaVersion: 1, source: "mcpm-store", outcome: "empty_inventory" });
      check(valid + gaps, [...labels, ...Array(6).fill("unknown")], 6);
    });
  });

  it("distinguishes empty, missing and unreadable without disclosing input or creating state", () => {
    withHome(home => {
      const codex = path.join(home, ".codex");
      const file = path.join(codex, "config.toml");
      function unavailable(state: string, selected = codex) {
        const result = run(args, home, { CODEX_HOME: selected });
        expect(result.code).toBe(1);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(`Codex user config: ${state}\ndeclared=unknown verified-protected=0\n`);
      }
      unavailable("missing");
      unavailable("unreadable", "relative");
      expect(readdirSync(home)).toEqual([]);
      mkdirSync(codex);
      writeFileSync(file, "[mcp_servers]\n");
      const empty = run(args, home);
      expect(empty.code).toBe(0);
      expect(empty.stdout).toContain("empty");
      expect(empty.stdout).toContain("declared=0 plain-stdio=0 guard-wrapper=0 disabled=0 unsupported=0 unknown=0 verified-protected=0");
      for (const value of ["[SECRET", "mcp_servers = []", Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1)]) {
        writeFileSync(file, value);
        unavailable("unreadable");
      }
      writeFileSync(file, "[mcp_servers]\n");
      symlinkSync(codex, path.join(home, "link"), "dir");
      unavailable("unreadable", path.join(home, "link"));
      expect(readdirSync(codex)).toEqual(["config.toml"]);
    });
  }, 15_000);

  it("requires Codex and refuses conflicting selection before reporting", () => {
    withHome(home => {
      for (const flags of [["--coverage"], ["--client", "codex", "--coverage", "--server", "SECRET"],
        ["--client", "codex", "--server=SECRET", "--coverage"], ["--client", "codex", "--coverage", "--json"]]) {
        const result = run(["guard", "status", ...flags], home);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain("SECRET");
      }
      expect(readdirSync(home)).toEqual([]);
    });
  });
});

describe("CLI smoke — Codex scope inventory", () => {
  function fixture(fn: (root: string, home: string, project: string, user: string) => void) {
    withHome((temporary) => {
      const root = path.join(realpathSync(temporary), "repo");
      const home = path.join(realpathSync(temporary), "home");
      const project = path.join(root, ".codex", "config.toml");
      const user = path.join(home, "config.toml");
      mkdirSync(path.dirname(project), { recursive: true });
      mkdirSync(home);
      fn(root, home, project, user);
    });
  }

  function inventory(root: string, codexHome: string, json = true) {
    const args = ["scope", root, "--client", "codex"];
    if (json) args.push("--json");
    return run(args, path.dirname(root), { CODEX_HOME: codexHome, USERPROFILE: path.dirname(root) });
  }

  it("keeps Codex out of bulk Guard and requires a single user stdio entry", () => {
    fixture((root, home, project, user) => {
      const local = "[mcp_servers.demo]\ncommand='fixture-secret-command'";
      const remote = "[mcp_servers.demo]\nurl='https://fixture-secret.invalid'";
      writeFileSync(project, local);
      writeFileSync(user, remote);
      for (const args of [["enable"], ["disable"], ["status"], ["enable", "--client", "codex"],
        ["enable", "--client", "codex", "--server", "demo"]]) {
        const result = run(["guard", ...args], path.dirname(root), { CODEX_HOME: home });
        if (args.includes("codex")) expect(result.code).toBe(1);
        else expect(result.out).not.toMatch(/codex/i);
        expect(result.out).not.toContain("fixture-secret");
      }
      expect(readFileSync(project, "utf8")).toBe(local);
      expect(readFileSync(user, "utf8")).toBe(remote);
      expect(existsSync(user + ".guard-enable.bak")).toBe(false);
    });
  });

  it("reports both origins and declared restrictions without exposing launch values", () => {
    fixture((root, home, project, user) => {
      writeFileSync(project, `
[mcp_servers.overlap]
command = "fixture-secret-command"
args = ["fixture-secret-arg"]
env = { API_KEY = "fixture-secret-env" }
enabled_tools = ["project_tool"]
[mcp_servers.disabled_fixture]
url = "https://fixture-secret.invalid/mcp"
http_headers = { Authorization = "fixture-secret-header" }
bearer_token_env_var = "fixture-secret-token-ref"
enabled = false
disabled_tools = ["blocked_tool"]
`);
      writeFileSync(user, `
[mcp_servers.overlap]
command = "fixture-secret-user-command"
enabled = true
enabled_tools = ["user_tool"]
disabled_tools = []
`);
      // A populated fallback must not be consulted when CODEX_HOME is explicit.
      const fallback = path.join(path.dirname(root), ".codex");
      mkdirSync(fallback);
      writeFileSync(path.join(fallback, "config.toml"), "[mcp_servers.fallback_only]");
      writeFileSync(path.join(root, ".mcp.json"), '{"mcpServers":{"other_host":{}}}');
      const result = inventory(root, home);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        client: "codex", schemaVersion: 1, inventoryComplete: true, trust: "unknown",
        effective: "unknown", loaded: "unknown", enforced: "unknown", instructions: [],
        sources: [
          { origin: "codex-project", path: project, state: "present" },
          { origin: "codex-user", path: user, state: "present" },
        ],
        servers: [
          { name: "disabled_fixture", origin: "codex-project", enabled: false, enabledTools: null,
            disabledTools: ["blocked_tool"], sameNameIn: [] },
          { name: "overlap", origin: "codex-project", enabled: null, enabledTools: ["project_tool"],
            sameNameIn: ["codex-user"] },
          { name: "overlap", origin: "codex-user", enabled: true, enabledTools: ["user_tool"],
            disabledTools: [], sameNameIn: ["codex-project"] },
        ],
      });
      const human = inventory(root, home, false);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("blocked_tool");
      expect(human.stdout).toContain("same name in: codex-user");
      expect(result.out + human.out).not.toMatch(/fixture-secret|fallback_only|other_host/);
    });
  });

  it("uses the default Codex home when no explicit path is supplied", () => {
    fixture((root) => {
      const home = path.join(path.dirname(root), ".codex");
      mkdirSync(home);
      const user = path.join(home, "config.toml");
      writeFileSync(user, '[mcp_servers.user_only]\ncommand = "fixture-secret"');
      const result = inventory(root, "");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        inventoryComplete: true,
        sources: [{ state: "missing" }, { path: user, state: "present" }],
        servers: [{ name: "user_only", origin: "codex-user" }],
      });
      expect(result.out).not.toContain("fixture-secret");
    });
  });

  it.each([
    { label: "invalid syntax", data: '[mcp_servers.bad\ncommand = "fixture-secret"' },
    { label: "duplicate keys", data: '[mcp_servers.bad]\nenabled = true\nenabled = false' },
    { label: "invalid UTF-8", data: Buffer.from([0xc0, 0x80]) },
    { label: "oversized input", data: Buffer.alloc(1024 * 1024 + 1, 0x20), state: "too-large" },
  ])("keeps the readable sibling with $label", ({ data, state }) => {
    fixture((root, home, project, user) => {
      writeFileSync(project, data);
      writeFileSync(user, '[mcp_servers.readable]\nenabled_tools = ["kept"]');
      const result = inventory(root, home);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        inventoryComplete: false,
        sources: [{ state: state ?? "malformed" }, { state: "present" }],
        servers: [{ name: "readable", enabledTools: ["kept"] }],
      });
      expect(result.out).not.toContain("fixture-secret");
    });
  });

  it("retains valid declarations in a source with malformed reported metadata", () => {
    fixture((root, home, project) => {
      writeFileSync(project, '[mcp_servers.bad]\nenabled = "fixture-secret"\nenabled_tools = [42]\n[mcp_servers.good]\nenabled = true');
      const result = inventory(root, home);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        sources: [{ state: "malformed" }, { state: "missing" }],
        servers: [
          { name: "bad", declaration: "malformed", enabled: null, enabledTools: null },
          { name: "good", declaration: "object", enabled: true },
        ],
      });
      expect(result.out).not.toContain("fixture-secret");
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "retains a readable sibling when the project config cannot be read",
    () => fixture((root, home, project, user) => {
      writeFileSync(project, "[mcp_servers.protected]");
      writeFileSync(user, "[mcp_servers.readable]");
      chmodSync(project, 0o000);
      try {
        const result = inventory(root, home);
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          sources: [{ state: "unreadable" }, { state: "present" }],
          servers: [{ name: "readable" }],
        });
        expect(result.out).not.toContain("protected");
      } finally {
        chmodSync(project, 0o600);
      }
    })
  );

  it.skipIf(process.platform === "win32")("skips symlinked files and home components", () => {
    fixture((root, home, project, user) => {
      writeFileSync(user, "[mcp_servers.readable]");
      symlinkSync(user, project);
      const linkedHome = path.join(path.dirname(root), "linked-home");
      symlinkSync(home, linkedHome);
      for (const [selected, state] of [[home, "present"], [linkedHome, "symlink-skipped"]]) {
        const result = inventory(root, selected);
        expect(result.code).toBe(1);
        const report = JSON.parse(result.stdout);
        expect(report.sources.map((source: { state: string }) => source.state)).toEqual(["symlink-skipped", state]);
        expect(report.servers.map((server: { origin: string }) => server.origin)).toEqual(
          selected === home ? ["codex-user"] : []
        );
      }
    });
  });
});
