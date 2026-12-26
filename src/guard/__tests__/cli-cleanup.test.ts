/**
 * Fix 4: `mcpm guard cleanup` must not silently print "nothing to prune" when
 * pins.json is tampered. readPins returns an empty file (no throw) for the
 * genuine "no pins yet" case, so any thrown error is a PinsIntegrityError or an
 * I/O error — those must surface a visible warning and abort, not be swallowed
 * to null.
 */

import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { _resetCachedStorePath } from "../../store/index.js";
import { emptyPinsFile, handshakeFieldHashesOf, hashHandshake, readPins, updatePins, upsertHandshakePin, upsertToolPin } from "../pins.js";
import { fileSha } from "../store-integrity.js";

let tmpHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  tmpHome = realpathSync(mkdtempSync(path.join(tmpdir(), "mcpm-guard-cleanup-test-")));
  originalHome = process.env.HOME;
  process.env.HOME = tmpHome;
  vi.stubEnv("CODEX_HOME", undefined);
  _resetCachedStorePath();
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  _resetCachedStorePath();
  rmSync(tmpHome, { recursive: true, force: true });
  vi.resetModules();
  vi.doUnmock("../pins.js");
});

describe("runCleanupCommand on a tampered pins file", () => {
  test("surfaces the PinsIntegrityError and refuses to prune (not 'nothing to prune')", async () => {
    vi.resetModules();
    vi.doMock("../pins.js", async () => {
      const actual = await vi.importActual<typeof import("../pins.js")>("../pins.js");
      return {
        ...actual,
        readPins: async () => {
          throw new actual.PinsIntegrityError("pins.json integrity check failed");
        },
      };
    });

    const { runCleanupCommand } = await import("../cli.js");
    const out: string[] = [];
    const code = await runCleanupCommand({ apply: false, write: (s) => out.push(s) });

    const text = out.join("");
    expect(text).toContain("integrity check failed");
    expect(text).toContain("Refusing to prune");
    expect(code).toBe(1);
    // The old buggy behavior printed this on a tampered file — it must NOT now.
    expect(text).not.toContain("nothing to prune");
  });
});

// #232: the actual prune now goes through updatePins (a locked
// read-modify-write) instead of a bare readPins()-then-writePins() pair, so it
// re-derives the orphan set fresh at commit time rather than reusing the
// (possibly stale) set the dry-run report above was built from.
describe("runCleanupCommand --yes (apply)", () => {
  test("prunes orphan tool pins but retains the handshake for the same server", async () => {
    let pins = emptyPinsFile();
    pins = upsertToolPin(pins, "orphan-a", "tool", {
      current_hash: "sha256:" + "a".repeat(64),
      previous_hashes: [],
      captured_at: "x",
      captured_via: "install",
      signature_list_version: "v0.5.0",
    });
    pins = upsertToolPin(pins, "orphan-b", "tool", {
      current_hash: "sha256:" + "b".repeat(64),
      previous_hashes: [],
      captured_at: "x",
      captured_via: "install",
      signature_list_version: "v0.5.0",
    });
    const fields = handshakeFieldHashesOf({ capabilities: {}, serverInfo: { name: "orphan-a" } });
    pins = upsertHandshakePin(pins, "orphan-a", {
      current_hash: hashHandshake(fields),
      previous_hashes: [],
      captured_at: "2026-06-14T00:00:00Z",
      captured_via: "first-session",
      signature_list_version: "v0.5.0",
      field_hashes: fields,
      capability_keys: [],
    });
    await updatePins(() => pins);

    const { runCleanupCommand } = await import("../cli.js");
    const out: string[] = [];
    await runCleanupCommand({ apply: true, write: (s) => out.push(s) });

    const text = out.join("");
    expect(text).toContain("Pruned tool pins for 2 servers");
    const after = await readPins();
    expect(after.servers).toEqual({});
    expect(after.handshakes).toEqual(pins.handshakes);
  });

  test("the prune applies to pins.json as it is at commit time, not to the earlier report read", async () => {
    // `live` is installed (Claude Code's user config), so its pins must survive.
    writeFileSync(path.join(tmpHome, ".claude.json"), JSON.stringify({ mcpServers: { live: { command: "node", args: ["s.js"] } } }));
    const entry = (c: string) => ({
      current_hash: "sha256:" + c.repeat(64),
      previous_hashes: [],
      captured_at: "x",
      captured_via: "first-session" as const,
      signature_list_version: "v0.5.0",
    });
    await updatePins(() => upsertToolPin(emptyPinsFile(), "orphan-a", "tool", entry("a")));

    const { runCleanupCommand } = await import("../cli.js");
    let raced = false;
    await runCleanupCommand({
      apply: true,
      write: (s) => {
        // A guard session for `live` commits its first pin between the report
        // and the prune (synchronously, so it has fully landed first).
        if (raced || !s.includes("Found orphaned tool pins")) return;
        raced = true;
        const file = path.join(tmpHome, ".mcpm", "pins.json");
        const content = `${JSON.stringify(upsertToolPin(JSON.parse(readFileSync(file, "utf-8")), "live", "tool", entry("b")), null, 2)}\n`;
        writeFileSync(file, content);
        writeFileSync(`${file}.integrity`, fileSha(content));
      },
    });

    expect(raced).toBe(true);
    const after = await readPins();
    expect(Object.keys(after.servers)).toEqual(["live"]);
  });

  test("a tamper detected only at commit time (not at the earlier report read) aborts without pruning", async () => {
    let pins = emptyPinsFile();
    pins = upsertToolPin(pins, "orphan-a", "tool", {
      current_hash: "sha256:" + "a".repeat(64),
      previous_hashes: [],
      captured_at: "x",
      captured_via: "install",
      signature_list_version: "v0.5.0",
    });
    await updatePins(() => pins);

    vi.resetModules();
    vi.doMock("../pins.js", async () => {
      const actual = await vi.importActual<typeof import("../pins.js")>("../pins.js");
      return {
        ...actual,
        // The dry-run-style report read still succeeds (mirrors a real
        // integrity mismatch that only appears once the file changes again
        // between the report and the commit).
        updatePins: async (): Promise<never> => {
          throw new actual.PinsIntegrityError("pins.json integrity check failed");
        },
      };
    });

    const { runCleanupCommand } = await import("../cli.js");
    const out: string[] = [];
    const code = await runCleanupCommand({ apply: true, write: (s) => out.push(s) });

    const text = out.join("");
    expect(text).toContain("cannot prune");
    expect(text).toContain("integrity check failed");
    expect(text).not.toContain("Pruned");
    expect(code).toBe(1);
  });
});

// #118: `cleanup` derived its "installed" set from `status.clients[*].servers`
// and never looked at a client's read error. A client whose config could not be
// parsed contributed ZERO names, so every server it held read as an orphan and
// `--yes` erased those servers' rug-pull baselines (the next launch is then
// trusted afresh as a first session). Real adapters on real files throughout:
// a mocked read() would return a state the real one cannot produce.
describe("runCleanupCommand when a client config cannot be read (#118)", () => {
  const entry = (c: string) => ({
    current_hash: "sha256:" + c.repeat(64),
    previous_hashes: [],
    captured_at: "x",
    captured_via: "first-session" as const,
    signature_list_version: "v0.5.0",
  });
  const pinsFile = () => path.join(tmpHome, ".mcpm", "pins.json");
  const snapshot = () => ({
    pins: readFileSync(pinsFile(), "utf-8"),
    sidecar: readFileSync(`${pinsFile()}.integrity`, "utf-8"),
  });
  async function seedPins(...names: string[]): Promise<void> {
    let pins = emptyPinsFile();
    names.forEach((n, i) => {
      pins = upsertToolPin(pins, n, "tool", entry("abcdef"[i % 6]!));
    });
    await updatePins(() => pins);
  }
  const writeClaudeCode = (mcpServers: Record<string, unknown>): void =>
    writeFileSync(path.join(tmpHome, ".claude.json"), JSON.stringify({ mcpServers }));
  function writeGeminiSettings(raw: string): void {
    mkdirSync(path.join(tmpHome, ".gemini"), { recursive: true });
    writeFileSync(path.join(tmpHome, ".gemini", "settings.json"), raw);
  }
  // A trailing comma: what a hand-edit of Gemini's settings.json commonly leaves.
  const BROKEN_GEMINI = '{"mcpServers":{"server-b":{"command":"node"},}}';
  async function cleanup(apply: boolean): Promise<{ text: string; code: number }> {
    const { runCleanupCommand } = await import("../cli.js");
    const out: string[] = [];
    const code = await runCleanupCommand({ apply, write: (s) => out.push(s) });
    return { text: out.join(""), code };
  }

  test.each([false, true])("retains raw Codex names and prunes only a true orphan (custom home %s)", async custom => {
    const dir = path.join(tmpHome, custom ? "selected" : ".codex");
    if (custom) vi.stubEnv("CODEX_HOME", dir);
    mkdirSync(dir);
    const file = path.join(dir, "config.toml");
    const text = "[mcp_servers.live]\ncommand='SECRET'\nargs=['guard','run','--inner']\n" +
      "[mcp_servers.'disabled.name']\nenabled=false\nurl='https://SECRET.invalid'\n";
    writeFileSync(file, text);
    await seedPins("live", "disabled.name", "gone");
    const before = snapshot();
    const preview = await cleanup(false);
    expect(preview.code).toBe(0);
    expect(preview.text).toContain("  - gone");
    expect(preview.text).not.toMatch(/live|disabled.name|SECRET/);
    expect(snapshot()).toEqual(before);
    expect((await cleanup(true)).code).toBe(0);
    expect(Object.keys((await readPins()).servers).sort()).toEqual(["disabled.name", "live"]);
    expect((await cleanup(false)).text).toContain("nothing to prune");
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  test.each(["invalid", "shape", "oversized", "link", "utf8", "overflow"])("refuses both cleanup paths for %s Codex input", async kind => {
    const dir = path.join(tmpHome, "SECRET");
    vi.stubEnv("CODEX_HOME", dir);
    mkdirSync(dir);
    const file = path.join(dir, "config.toml");
    if (kind === "link") symlinkSync(path.join(tmpHome, "missing"), file);
    else if (kind === "overflow") writeFileSync(file, "extra.values = [9223372036854775808]");
    else writeFileSync(file, kind === "oversized" ? Buffer.alloc(1024 * 1024 + 1) :
      kind === "utf8" ? Buffer.from([255]) : kind === "shape" ? "mcp_servers = []" : "[SECRET");
    await seedPins("live", "gone");
    const before = snapshot();
    for (const apply of [false, true]) {
      const result = await cleanup(apply);
      expect(result.code).toBe(1);
      expect(result.text).toContain("Codex");
      expect(result.text).not.toMatch(/SECRET|live|gone|Pruned/);
      expect(snapshot()).toEqual(before);
    }
  });

  test.each(["[mcp_servers.live]\ncommand='fixture'", "[broken"])("rechecks Codex before pruning (%#)", async text => {
    const { runCleanupCommand } = await import("../cli.js");
    await seedPins("live");
    const before = snapshot();
    const code = await runCleanupCommand({ apply: true, write: line => {
      if (!line.includes("Found orphaned")) return;
      mkdirSync(path.join(tmpHome, ".codex"));
      writeFileSync(path.join(tmpHome, ".codex/config.toml"), text);
    } });
    expect(code).toBe(text === "[broken" ? 1 : 0);
    expect(snapshot()).toEqual(before);
  });

  test.each(["restored", "new pin", "unreported", "unreadable"])("protects Codex changes while waiting for the pins lock (%s)", async change => {
    const { runCleanupCommand } = await import("../cli.js");
    const lockfile = (await import("proper-lockfile")).default;
    const dir = path.join(tmpHome, ".codex");
    mkdirSync(dir);
    const existing = change === "restored" || change === "unreadable";
    await seedPins("gone", ...(existing ? ["demo"] : []));
    const before = snapshot();
    const release = await lockfile.lock(pinsFile());
    const attempt = vi.spyOn(lockfile, "lock");
    const out: string[] = [];
    const pending = runCleanupCommand({ apply: true, write: s => out.push(s) });
    try {
      await vi.waitFor(() => expect(attempt).toHaveBeenCalledWith(pinsFile(), expect.anything()));
      expect(out.join("").includes("  - demo")).toBe(existing);
      if (change !== "unreported") {
        writeFileSync(path.join(dir, "config.toml"), change === "unreadable" ? "[SECRET" : "[mcp_servers.demo]\ncommand='node'");
      }
      if (!existing) {
        const content = JSON.stringify(upsertToolPin(JSON.parse(before.pins), "demo", "tool", entry("b")));
        writeFileSync(pinsFile(), content);
        writeFileSync(pinsFile() + ".integrity", fileSha(content));
      }
    } finally {
      attempt.mockRestore();
      await release();
    }
    const code = await pending;
    if (change === "unreadable") {
      expect(code).toBe(1);
      expect(out.join("")).toContain("Refusing to prune");
      expect(snapshot()).toEqual(before);
    } else {
      expect(code).toBe(0);
      expect(out.join("")).toContain("Pruned tool pins for 1 server");
      expect((await readPins()).servers).toEqual({ demo: { tool: entry("b") } });
    }
  });

  test("dry run refuses, names the client, and lists no orphans (exit 1)", async () => {
    writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
    writeGeminiSettings(BROKEN_GEMINI);
    await seedPins("server-a", "server-b");
    const before = snapshot();

    const { text, code } = await cleanup(false);

    expect(text).toContain("tool pins for 1 server have no matching name in any readable client config");
    expect(text).toContain("gemini-cli");
    expect(text).toContain("VS Code accepts JSONC comments and trailing commas");
    expect(text).toContain("strict JSON");
    expect(text).toContain("Refusing to prune");
    // The bug: server-b was listed as an orphan, then pruned by --yes.
    expect(text).not.toContain("server-b");
    expect(text).not.toContain("Found orphaned tool pins");
    expect(text).not.toContain("nothing to prune");
    expect(code).toBe(1);
    expect(snapshot()).toEqual(before);
  });

  test("--yes prunes nothing: pins.json and its sidecar are byte-identical, exit 1", async () => {
    writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
    writeGeminiSettings(BROKEN_GEMINI);
    await seedPins("server-a", "server-b");
    const before = snapshot();

    const { text, code } = await cleanup(true);

    expect(text).toContain("gemini-cli");
    expect(text).not.toContain("Pruned");
    expect(code).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(Object.keys((await readPins()).servers).sort()).toEqual(["server-a", "server-b"]);
  });

  test("an unreadable config does not block cleanup when every pin is held by a readable one (exit 0)", async () => {
    // An unreadable client can only ADD installed names, which can only remove
    // candidates — with none left, "nothing to prune" is certain. Refusing here
    // would lock out a machine with one permanently unreadable config.
    writeClaudeCode({
      "server-a": { command: "node", args: ["a.js"] },
      "server-b": { command: "node", args: ["b.js"] },
    });
    writeGeminiSettings(BROKEN_GEMINI);
    await seedPins("server-a", "server-b");
    const before = snapshot();

    for (const apply of [false, true]) {
      const { text, code } = await cleanup(apply);
      expect(text).toContain("nothing to prune");
      expect(text).toContain("could not be read, but it cannot change this result");
      expect(text).toContain("gemini-cli");
      expect(text).not.toContain("Refusing");
      expect(code).toBe(0);
    }
    expect(snapshot()).toEqual(before);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a config under a directory that cannot be searched (EACCES) is unreadable, not absent",
    async () => {
      // access() fails EACCES here, so the shared detector reports Gemini as
      // not installed — and server-b's pin then read as an orphan and was pruned.
      writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
      writeGeminiSettings('{"mcpServers":{"server-b":{"command":"node"}}}');
      await seedPins("server-a", "server-b");
      const before = snapshot();
      const geminiDir = path.join(tmpHome, ".gemini");
      chmodSync(geminiDir, 0o000);
      try {
        const { text, code } = await cleanup(true);
        expect(text).toContain("gemini-cli");
        expect(text).toContain("EACCES");
        expect(text).not.toContain("strict JSON");
        expect(text).not.toContain("Pruned");
        expect(code).toBe(1);
      } finally {
        chmodSync(geminiDir, 0o700);
      }
      expect(snapshot()).toEqual(before);
    },
  );

  test("a config path under a regular file (ENOTDIR) is absent, not unreadable", async () => {
    // ~/.gemini is a file, so ~/.gemini/settings.json cannot exist: no config.
    writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
    writeFileSync(path.join(tmpHome, ".gemini"), "not a directory");
    await seedPins("server-a", "server-b");

    const { text, code } = await cleanup(true);

    expect(text).toContain("Pruned tool pins for 1 server");
    expect(code).toBe(0);
  });

  test("a client that is simply not installed does not block cleanup", async () => {
    // Only Claude Code has a config; the other five clients do not exist.
    writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
    await seedPins("server-a", "server-b");

    const { text, code } = await cleanup(true);

    expect(text).toContain("Pruned tool pins for 1 server");
    expect(code).toBe(0);
    expect(Object.keys((await readPins()).servers)).toEqual(["server-a"]);
  });

  test("a readable config on every client still reports and prunes a genuine orphan", async () => {
    writeClaudeCode({ "server-a": { command: "node", args: ["a.js"] } });
    writeGeminiSettings('{"mcpServers":{"server-b":{"command":"node"}}}');
    await seedPins("server-a", "server-b", "server-gone");

    const dry = await cleanup(false);
    expect(dry.text).toContain("Found orphaned tool pins for 1 server");
    expect(dry.text).toContain("server-gone");
    expect(dry.code).toBe(0);

    const applied = await cleanup(true);
    expect(applied.text).toContain("Pruned tool pins for 1 server");
    expect(applied.code).toBe(0);
    expect(Object.keys((await readPins()).servers).sort()).toEqual(["server-a", "server-b"]);
  });

  test("a malformed entry is still an installed server: its pin is not an orphan", async () => {
    // `args` as a string instead of an array: read() drops it into onSkip, so it
    // is absent from the validated map, but the server still launches.
    writeClaudeCode({
      "server-a": { command: "node", args: ["a.js"] },
      "server-b": { command: "npx", args: "-y pkg" },
    });
    await seedPins("server-a", "server-b");
    const before = snapshot();

    const dry = await cleanup(false);
    expect(dry.text).toContain("nothing to prune");
    expect(dry.text).not.toContain("server-b");

    const applied = await cleanup(true);
    expect(applied.text).not.toContain("Pruned");
    expect(applied.code).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  test("--yes prunes a genuine orphan but not the malformed server's pin (locked prune path)", async () => {
    // With no true orphan the run stops at "nothing to prune" and never reaches
    // the locked prune, so the test above cannot see a divergence there.
    writeClaudeCode({
      "server-a": { command: "node", args: ["a.js"] },
      "server-b": { command: "npx", args: "-y pkg" },
    });
    await seedPins("server-a", "server-b", "server-gone");

    const { text, code } = await cleanup(true);

    expect(text).toContain("Pruned tool pins for 1 server");
    expect(code).toBe(0);
    expect(Object.keys((await readPins()).servers).sort()).toEqual(["server-a", "server-b"]);
  });

  test("terminal escapes in the parse error are stripped from the refusal", async () => {
    // Node's JSON.parse SyntaxError embeds a snippet of the file, and the file
    // is user-controlled text that reaches the terminal here.
    writeGeminiSettings('{"mcpServers": \u001b]0;evil\u0007}');
    await seedPins("server-b");

    const { text, code } = await cleanup(false);

    expect(code).toBe(1);
    expect(text).toContain("gemini-cli");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u0007");
  });
});
