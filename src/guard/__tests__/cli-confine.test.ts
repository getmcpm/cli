/**
 * F1 PR4: confine CLI wiring — computeConfineMarkers, `enable --confine`
 * end-to-end, and `doctor-confine`. Isolated HOME (real adapters + real store)
 * with MCPM_DISABLE_CONFINE=1 so the OS-backend result is deterministic across
 * platforms (marker embedding + the store don't depend on the backend).
 */

import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { _resetCachedStorePath } from "../../store/index.js";
import { getConfigPath } from "../../config/paths.js";
import {
  computeConfineMarkers,
  runEnableCommand,
  runDoctorConfineCommand,
} from "../cli.js";
import { readConfineStore, withProfile, writeConfineStore } from "../confine/store.js";
import { hashConfineProfile } from "../confine/profile.js";

let tmpHome: string;

const cursorConfig = () => getConfigPath("cursor"); // ~/.cursor/mcp.json

function writeCursor(servers: Record<string, unknown>): void {
  const p = cursorConfig();
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
}

function readCursor(): Record<string, { command?: string; args?: string[] }> {
  return JSON.parse(readFileSync(cursorConfig(), "utf-8")).mcpServers;
}

const collect = () => {
  const out: string[] = [];
  return { write: (s: string) => void out.push(s), text: () => out.join("") };
};

beforeEach(() => {
  tmpHome = mkdtempSync(path.join(tmpdir(), "mcpm-confine-cli-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("USERPROFILE", tmpHome);
  vi.stubEnv("APPDATA", path.join(tmpHome, "AppData", "Roaming"));
  vi.stubEnv("MCPM_DISABLE_CONFINE", "1");
  _resetCachedStorePath();

  // Exercise the Windows APPDATA branch even on non-Windows test runners.
  for (const config of [cursorConfig(), getConfigPath("vscode"), getConfigPath("vscode", "win32")]) {
    expect(path.resolve(config).startsWith(path.resolve(tmpHome) + path.sep)).toBe(true);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetCachedStorePath();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("VS Code launch variables", () => {
  test.each([
    { command: "node", args: ["server.js", "${workspaceFolder}"], dryRun: true, confine: false },
    { command: "${env:FIXTURE_BIN}/node", args: ["server.js"], dryRun: false, confine: false },
    { command: "node", args: ["--root=${workspaceFolder:Fixture}/data"], dryRun: false, confine: true },
    { command: "node", args: ["${input:fixture-id}"], dryRun: true, confine: true },
  ])("refuses before writes with stable inputs, dryRun=$dryRun, confine=$confine", async ({ command, args, dryRun, confine }) => {
    const config = getConfigPath("vscode");
    mkdirSync(path.dirname(config), { recursive: true });
    const original = JSON.stringify({ servers: { other: { command: "node" }, dynamic: { command, args } } });
    writeFileSync(config, original);
    const io = collect();
    const enable = runEnableCommand({
      client: "vscode", dryRun, confine: confine ? "standard" : undefined, write: io.write,
    });
    await expect(enable).rejects.toThrow(/VS Code.*literal/);
    await expect(enable).rejects.not.toThrow(/FIXTURE_BIN|fixture-id|--root/);
    expect(io.text()).not.toMatch(/FIXTURE_BIN|fixture-id|--root/);
    expect(readFileSync(config, "utf8")).toBe(original);
    expect(readdirSync(path.dirname(config))).toEqual(["mcp.json"]);
    expect(existsSync(path.join(tmpHome, ".mcpm"))).toBe(false);
  });

  test("does not apply VS Code rules to other clients", async () => {
    writeCursor({ example: { command: "node", args: ["${workspaceFolder}"] } });
    await runEnableCommand({ client: "cursor", write: collect().write });
    expect(readCursor().example.args).toContain("--orig-hash");
  });

  test("wraps a selected literal launch without changing other entries or env values", async () => {
    const config = getConfigPath("vscode");
    mkdirSync(path.dirname(config), { recursive: true });
    const other = { command: "${userHome}/bin/server" };
    const literal = { command: "node", args: ["$HOME", "${appLiteral}"], env: { FIXTURE_KEY: "${input:fixture-key}" } };
    writeFileSync(config, JSON.stringify({ servers: { other, literal } }));
    await runEnableCommand({ client: "vscode", server: "literal", write: collect().write });
    const { servers } = JSON.parse(readFileSync(config, "utf8"));
    expect(servers.other).toEqual(other);
    expect(servers.literal.args).toContain("--orig-hash");
    expect(servers.literal.args.slice(-3)).toEqual(["node", ...literal.args]);
    expect(servers.literal.env).toEqual(literal.env);
  });
});

describe("computeConfineMarkers", () => {
  test("derives+stores a marker for an unwrapped stdio server; skips url + already-wrapped", async () => {
    writeCursor({
      "fs-mcp": { command: "npx", args: ["-y", "fs"] },
      "http-mcp": { url: "https://example.com/mcp" }, // no command → skip
      // an already-wrapped entry → skip (its args carry the guard marker)
      "wrapped-mcp": { command: "mcpm", args: ["guard", "run", "--inner", "--server-name", "wrapped-mcp", "--orig-hash", "x", "--", "node", "s.js"] },
    });
    const io = collect();

    const markers = await computeConfineMarkers({ write: io.write });

    expect([...markers.keys()]).toEqual(["fs-mcp"]);
    const m = markers.get("fs-mcp")!;
    expect(m.profileHash).toMatch(/^[0-9a-f]{64}$/);
    // Persisted to the store.
    const store = await readConfineStore();
    expect(Object.keys(store.servers)).toEqual(["fs-mcp"]);
    expect(store.servers["fs-mcp"]?.tier).toBe("standard");
  });

  test.each(["sequential", "concurrent"])("%s enrollment keeps both filtered servers and their markers", async (mode) => {
    writeCursor({
      existing: { command: "node" },
      alpha: { command: "node", args: ["a.js"] },
      beta: { command: "node", args: ["b.js"] },
    });
    const enroll = (server: string) => computeConfineMarkers({ client: "cursor", server, write: collect().write });
    await enroll("existing");
    const existing = (await readConfineStore()).servers.existing;
    if (mode === "concurrent") {
      // Both writers must reach the lock before either acquires it.
      const lock = lockfile.lock;
      const ready = Promise.withResolvers<void>();
      vi.spyOn(lockfile, "lock")
        .mockImplementationOnce(async (...args) => { await ready.promise; return lock(...args); })
        .mockImplementationOnce((...args) => { ready.resolve(); return lock(...args); });
    }
    const [alpha, beta] = mode === "concurrent"
      ? await Promise.all([enroll("alpha"), enroll("beta")])
      : [await enroll("alpha"), await enroll("beta")];
    expect([...alpha.keys()]).toEqual(["alpha"]);
    expect([...beta.keys()]).toEqual(["beta"]);
    expect(alpha.get("alpha")!.profileHash).not.toBe(beta.get("beta")!.profileHash);
    const { servers } = await readConfineStore();
    expect(servers.existing).toEqual(existing);
    expect(Object.keys(servers).sort()).toEqual(["alpha", "beta", "existing"]);
    for (const [name, marker] of [...alpha, ...beta]) {
      const profile = servers[name];
      expect(marker).toEqual({
        profileHash: hashConfineProfile(profile),
        required: profile.require_confine,
      });
    }
  });

  test("uses a required profile enrolled for the same name while waiting for the lock", async () => {
    writeCursor({ existing: { command: "node" }, probe: { command: "node" } });
    const enroll = (server: string) => computeConfineMarkers({ client: "cursor", server, write: collect().write });
    await enroll("existing");
    const store = await readConfineStore();
    const required = { ...store.servers.existing, require_confine: true };
    const lock = lockfile.lock;
    vi.spyOn(lockfile, "lock").mockImplementationOnce(async (...args) => {
      await writeConfineStore(withProfile(store, "probe", required));
      return lock(...args);
    });
    const markers = await enroll("probe");
    expect(markers.get("probe")).toEqual({ profileHash: hashConfineProfile(required), required: true });
    expect((await readConfineStore()).servers.probe).toEqual(required);
  });

  test("refuses a sidecar mismatch introduced before lock acquisition", async () => {
    writeCursor({ existing: { command: "node" }, probe: { command: "node" } });
    await computeConfineMarkers({ client: "cursor", server: "existing", write: collect().write });
    const file = path.join(tmpHome, ".mcpm", "guard-confine.yaml");
    const before = readFileSync(file);
    const lock = lockfile.lock;
    vi.spyOn(lockfile, "lock").mockImplementationOnce((...args) => {
      writeFileSync(file + ".integrity", "mismatch");
      return lock(...args);
    });
    await expect(computeConfineMarkers({ client: "cursor", server: "probe", write: collect().write }))
      .rejects.toThrow(/integrity check failed/);
    expect(readFileSync(file)).toEqual(before);
    expect(readFileSync(file + ".integrity", "utf8")).toBe("mismatch");
  });

  test("dry-run returns a marker without creating a store", async () => {
    writeCursor({ probe: { command: "node" } });
    const markers = await computeConfineMarkers({ client: "cursor", dryRun: true, write: collect().write });
    expect(markers.has("probe")).toBe(true);
    expect(existsSync(path.join(tmpHome, ".mcpm"))).toBe(false);
  });

  test("no wrappable stdio servers → empty map, no store write", async () => {
    writeCursor({ "http-mcp": { url: "https://example.com/mcp" } });
    const markers = await computeConfineMarkers({ write: collect().write });
    expect(markers.size).toBe(0);
  });

  test("re-run REUSES an already-stored profile (no re-derive, no store churn) — multi-client retry", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    const first = await computeConfineMarkers({ write: collect().write });
    const stored = (await readConfineStore()).servers.probe!;
    // Second run for the same server: must reuse the stored profile's hash and
    // NOT overwrite the entry (a re-derive would mint a new captured_at → churn).
    const second = await computeConfineMarkers({ write: collect().write });
    expect(second.get("probe")!.profileHash).toBe(first.get("probe")!.profileHash);
    expect(second.get("probe")!.profileHash).toBe(hashConfineProfile(stored));
    expect((await readConfineStore()).servers.probe!.captured_at).toBe(stored.captured_at);
  });

  test("--client narrows enrollment to that client only", async () => {
    // A server present in the (default cursor) config; a --client vscode run must
    // enroll nothing from cursor (and cursor's server stays out of the store).
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    const markers = await computeConfineMarkers({ client: "vscode", write: collect().write });
    expect(markers.size).toBe(0);
    expect(Object.keys((await readConfineStore()).servers)).toEqual([]);
  });
});

describe("runEnableCommand --confine (end-to-end)", () => {
  test("distinguishes enrollment from a failed client write", async () => {
    const original = { probe: { command: "node", args: ["x.js"] } };
    writeCursor(original);
    symlinkSync(tmpHome, `${cursorConfig()}.lock`, "junction"); // adapter refuses a linked lock
    const io = collect();
    await runEnableCommand({ client: "cursor", server: "probe", confine: "standard", write: io.write });
    expect(readCursor()).toEqual(original);
    expect((await readConfineStore()).servers.probe).toBeDefined();
    expect(io.text()).toContain("0 wrapped, 1 skipped");
    expect(io.text()).toContain("Enrollment does not confirm wrapping");
  });

  test("wraps the server WITH the confine marker + writes the profile to the store", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    const io = collect();

    await runEnableCommand({ confine: "standard", write: io.write });

    const entry = readCursor().probe;
    expect(entry.args).toContain("--confine-profile-hash");
    expect(entry.args).toContain("--"); // marker precedes the original argv
    expect(entry.args?.slice(-2)).toEqual(["node", "x.js"]);
    const store = await readConfineStore();
    expect(store.servers.probe?.tier).toBe("standard");
    // LOAD-BEARING: the embedded hash VALUE must equal the stored profile's hash
    // (that binding is what lets spawn-time verify detect a tampered store). A
    // wrong/stale hash would pass the flag-present check but break enforcement.
    const args = entry.args ?? [];
    const embedded = args[args.indexOf("--confine-profile-hash") + 1];
    expect(embedded).toBe(hashConfineProfile(store.servers.probe!));
    // Backend forced unavailable → the enroll notice warns it runs unconfined.
    expect(io.text()).toContain("enrolled in OS confinement");
    expect(io.text()).toContain("UNCONFINED");
  });

  test("without --confine, no marker + no store (unchanged behavior)", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    await runEnableCommand({ write: collect().write });
    expect(readCursor().probe.args).not.toContain("--confine-profile-hash");
    // No confine store created.
    const store = await readConfineStore();
    expect(Object.keys(store.servers)).toEqual([]);
  });

  test("aborts (no wrap, store left untouched) when the confine store is corrupt/tampered", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    // Structurally-invalid store, no sidecar → integrity skipped → Zod shape error
    // (which readConfineStore throws). It must be aborted-on, never clobbered.
    const mcpmDir = path.join(tmpHome, ".mcpm");
    mkdirSync(mcpmDir, { recursive: true });
    const storePath = path.join(mcpmDir, "guard-confine.yaml");
    const corrupt = 'format_version: 1\nservers: "not-an-object"\n';
    writeFileSync(storePath, corrupt, { mode: 0o600 });
    const io = collect();

    await runEnableCommand({ confine: "standard", write: io.write });

    expect(io.text()).toContain("OS confinement aborted");
    // Not wrapped (aborted before the orchestrator ran)…
    expect(readCursor().probe.args ?? []).not.toContain("--confine-profile-hash");
    // …and the corrupt store was left byte-for-byte intact (not clobbered).
    expect(readFileSync(storePath, "utf-8")).toBe(corrupt);
  });
});

describe("runDoctorConfineCommand", () => {
  test("--json reports platform, backendAvailable, and enrolled servers", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    await computeConfineMarkers({ write: collect().write });
    const io = collect();

    await runDoctorConfineCommand({ json: true, write: io.write });

    const report = JSON.parse(io.text());
    expect(report.platform).toBe(process.platform);
    expect(report.backendAvailable).toBe(false); // MCPM_DISABLE_CONFINE=1
    expect(report.servers.map((s: { name: string }) => s.name)).toContain("probe");
    expect(report.servers[0].requireConfine).toBeTypeOf("boolean");
  });

  test("text mode lists enrolled servers + the unconfined-here notice", async () => {
    writeCursor({ probe: { command: "node", args: ["x.js"] } });
    await computeConfineMarkers({ write: collect().write });
    const io = collect();
    await runDoctorConfineCommand({ write: io.write });
    expect(io.text()).toContain("probe");
    expect(io.text()).toContain("require_confine=");
    expect(io.text()).toContain("UNAVAILABLE");
  });

  test("no enrollment → clear empty-state message", async () => {
    const io = collect();
    await runDoctorConfineCommand({ write: io.write });
    expect(io.text()).toContain("No servers enrolled");
    expect(io.text()).toContain("unwrapped stdio");
    expect(io.text()).toContain("mcpm guard enable --client <id> --server <name> --confine");
    expect(io.text()).toContain("Already-wrapped entries are skipped");
    expect(io.text()).toContain("mcpm guard disable --client <id> --server <name>");
  });
});
