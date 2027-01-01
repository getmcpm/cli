import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = resolve("dist/index.js");
const url = { url: "https://example.org/SECRET" };
const version = { version: "1" };
const launch = { args: ["-e", "require('fs').writeFileSync('launched','SECRET')"], command: process.execPath };
let home: string, root: string, stack: string, target: string, evidence: string;

beforeAll(() => {
  if (!existsSync(bin)) execFileSync("npm", ["run", "build"], { timeout: 180000 });
}, 200000);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-")));
  root = join(home, "project");
  stack = join(root, "mcpm.yaml");
  target = join(root, ".vscode", "mcp.json");
  evidence = ledger(root);
  mkdirSync(root);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function put(file: string, value: unknown, mode?: number) {
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
}

// Fixtures use already sorted keys. No product writer or hashing helper.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function ledger(project: string) {
  return join(home, ".mcpm", "vscode-ownership", createHash("sha256").update(project).digest("hex") + ".json");
}
function owner(name: string, desired = version, observed = launch) {
  return { root, stack, target, name, desiredHash: hash(desired), entryHash: hash(observed) };
}
function snapshot() {
  return readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map(file => {
    const path = join(home, file);
    const stat = lstatSync(path);
    return [file, stat.ctimeMs, stat.ino, stat.isFile() && (stat.mode & 0o400) ? hash(readFileSync(path)) : null];
  });
}
function run(code: number, ...args: string[]) {
  const before = snapshot();
  // Deny writes and subprocesses too, including short-lived locks or launches.
  const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", bin,
    "preview-vscode", root, "--json", ...args], {
    cwd: home, env: { HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 15000,
  });
  expect(snapshot()).toEqual(before);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(code);
  expect(result.stdout).not.toContain(home);
  expect(result.stdout).not.toContain(process.execPath);
  expect(result.stdout).not.toMatch(/SECRET|EACCES|ENOENT/);
  const report = JSON.parse(result.stdout);
  expect(report.schemaVersion).toBe(1);
  expect(report.status).toBe(["clean", "blocked", "changes"][code]);
  return report;
}

it("compares both baselines, preserves unrelated servers and blocks adoption or drift", () => {
  put(stack, { version: "1", servers: { add: version, same: version, update: { version: "2" },
    equal: url, collision: url, unknown: version, edited: version } });
  put(target, `// JSONC
    {"servers":${JSON.stringify({ same: { command: launch.command, args: launch.args }, update: launch,
      equal: url, collision: launch, unrelated: launch, unknown: launch, edited: url,
      dropped: { ...launch, disabled: true }, old: launch })},}`);
  put(evidence, { schemaVersion: 1, records: ["same", "update", "edited", "dropped", "old"].map(n => owner(n)) });
  const report = run(1);
  expect(report).toEqual(run(1));
  expect(report.entries.map(({ name, classification, reason }) => [name, classification, reason])).toEqual([
    ["add", "new", "propose-add"], ["collision", "conflicting", "different-definition"],
    ["dropped", "modified", "entry-changed"], ["edited", "modified", "entry-changed"],
    ["equal", "unmanaged", "adoption-required"], ["old", "removable", "strict-only"],
    ["same", "managed", "unchanged"], ["unknown", "unresolved", "launch-unknown"],
    ["unrelated", "unmanaged", "preserve"], ["update", "managed", "propose-update"],
  ]);
  expect(report.blockers).toContain("adoption-required");
  expect(report.coverage.complete).toBe(false);
}, 30000);

it("keeps profiles in whole-stack membership and distinguishes changes from clean", () => {
  const dev = { profiles: ["dev"], version: "1" };
  put(stack, { version: "1", servers: { a: dev } });
  put(target, { servers: { a: launch } });
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  expect(run(0, "--profile", "prod").entries[0].reason).toBe("profile-excluded");
  expect(run(2).entries[0].reason).toBe("propose-update");
  put(stack, { version: "1", servers: {} });
  expect(run(2).entries[0].classification).toBe("removable");
}, 30000);

it("distinguishes absence, stale evidence, other roots and competing stacks", () => {
  put(stack, 'version: "1"\nservers:\n  a: {version: "1"}');
  expect(run(2).coverage).toMatchObject({ target: "missing", ownership: "missing", complete: true });
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  expect(run(1).entries[0].reason).toBe("missing-entry");
  put(target, { servers: { a: launch } });
  expect(run(0).entries[0].reason).toBe("unchanged");
  put(join(root, "other.yaml"), readFileSync(stack, "utf8"));
  expect(run(1, "-f", "other.yaml").entries[0].reason).toBe("another-owner");
  root = join(home, "second");
  put(join(root, "mcpm.yaml"), { version: "1", servers: { a: url } });
  put(join(root, ".vscode", "mcp.json"), { servers: { a: url } });
  expect(run(1).entries[0].reason).toBe("adoption-required");
}, 60000);

it.each(["{SECRET", '{"servers":{},"servers":{}}', '{"servers":{},"mcpServers":{}}',
  '{"servers":{"a":{"command":"x","env":{"N":1.00000000000000001}}}}',
  '{"servers":{"a":{"command":42}}}', '{"servers":null}'])("fails closed on invalid target %s", raw => {
  put(stack, { version: "1", servers: { a: version } });
  put(target, raw);
  expect(run(1)).toMatchObject({ coverage: { complete: false, target: "malformed" },
    entries: [{ classification: "unresolved" }] });
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("reports denied reads", () => {
  put(stack, { version: "1", servers: { a: version } });
  put(target, "{}", 0);
  expect(run(1).coverage.target).toBe("unreadable");
});

it("rejects unsafe paths, broken evidence and ambiguous stacks", () => {
  put(stack, { version: "1", servers: { a: version } });
  put(evidence, { schemaVersion: 1, records: [owner("a"), owner("a")] });
  expect(run(1).coverage.ownership).toBe("malformed");
  put(evidence, { schemaVersion: 1, records: [{ ...owner("a"), target: stack }] });
  expect(run(1).coverage.ownership).toBe("malformed");
  put(evidence, "{SECRET");
  expect(run(1).entries[0].classification).toBe("unresolved");
  symlinkSync(home, join(root, ".vscode"), "dir");
  expect(run(1).coverage.target).toBe("symlink-skipped");
  expect(run(1, "-f", "../SECRET").coverage.stack).toBe("unsafe");
  put(stack, 'version: "1"\nservers: {}\nservers: {}');
  expect(run(1).coverage.stack).toBe("malformed");
}, 60000);

it("keeps unowned entries without relying on global state and redacts arbitrary names", () => {
  put(stack, { version: "1", servers: { a: url } });
  put(target, { servers: { a: url, [join(home, "SECRET")]: { ...launch, env: { TOKEN: "SECRET" } } } });
  put(join(home, ".mcpm", "servers.json"), [
    { name: "a", version: "1", clients: ["vscode"], installedAt: "2026-01-01T00:00:00Z" },
  ]);
  const report = run(1);
  expect(report.entries.map(e => e.reason)).toContain("adoption-required");
  expect(report.entries.find(e => e.reason === "preserve").name).toMatch(/^sha256:/);
  put(stack, { version: "1", servers: {} });
  expect(run(0).entries.every(e => e.classification === "unmanaged")).toBe(true);
}, 30000);

it("never proposes removal from an unavailable stack", () => {
  put(target, { servers: { a: launch } });
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  expect(run(1)).toMatchObject({ coverage: { stack: "missing" }, entries: [{ classification: "unresolved" }] });
  put(stack, 'version: "1"\nservers: {a: !SECRET {version: "1"}}');
  expect(run(1).coverage.stack).toBe("malformed");
}, 30000);

it.each(["link", "missing"])("rejects a root with %s/.. before normalization", component => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch } });
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  const child = join(home, "other", "child");
  mkdirSync(child, { recursive: true });
  symlinkSync(child, join(root, "link"), "dir");
  root += `/${component}/..`;
  const report = run(1);
  expect(report.blockers).toContain("invalid-root");
  expect(report).toMatchObject({ coverage: { complete: false }, entries: [] });
});

it.each(["first", "last", "alone", "directory", "dangling"])("keeps an aliased claim from disappearing (%s)", order => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch } });
  const alias = join(home, "alias");
  if (order === "directory") {
    mkdirSync(alias);
    symlinkSync(join(root, ".vscode"), join(alias, ".vscode"), "dir");
  } else {
    symlinkSync(order === "dangling" ? join(home, "missing") : root, alias, "dir");
  }
  const other = { ...owner("a"), root: alias, stack: join(alias, "stale.yaml"), target: join(alias, ".vscode", "mcp.json") };
  const records = order === "alone" ? [other] : [owner("a"), other];
  put(evidence, { schemaVersion: 1, records: order === "first" ? records.reverse() : records });
  expect(run(1)).toMatchObject({ coverage: { complete: false, ownership: "malformed" },
    entries: [{ classification: "unresolved" }] });
});

it("rejects a stack claiming its own target even when the file is missing", () => {
  put(stack, { version: "1", servers: {} });
  put(evidence, { schemaVersion: 1, records: [{ ...owner("a"), stack: target }] });
  expect(run(1).coverage).toMatchObject({ complete: false, target: "missing", ownership: "malformed" });
});

it("blocks a missing entry claimed by another stack", () => {
  put(stack, { version: "1", servers: {} });
  const other = join(root, "other.yaml");
  put(other, { version: "1", servers: {} });
  put(evidence, { schemaVersion: 1, records: [{ ...owner("a"), stack: other }] });
  expect(run(1).entries[0].reason).toBe("missing-entry");
});

it.each(["mcpm.yaml/", "mcpm.yaml/.", "missing/../mcpm.yaml"])("rejects raw stack path %s", file => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch } });
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  expect(run(1, "-f", file)).toMatchObject({ coverage: { stack: "unsafe", complete: false },
    entries: [{ classification: "unresolved" }] });
});

it.each(["symlink", "hardlink", "ancestor", "dangling", "missing", "directory"])("blocks unsafe or stale stack evidence (%s)", kind => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch, b: launch } });
  let other = join(root, "other.yaml");
  if (kind === "symlink") symlinkSync(target, other);
  if (kind === "hardlink") linkSync(target, other);
  if (kind === "directory") mkdirSync(other);
  if (kind === "dangling") symlinkSync(join(root, "missing"), other);
  if (kind === "ancestor") {
    symlinkSync(root, join(root, "alias"), "dir");
    other = join(root, "alias", "mcpm.yaml");
  }
  put(evidence, { schemaVersion: 1, records: [owner("a"), { ...owner("b"), stack: other }] });
  const report = run(1);
  expect(report.coverage).toMatchObject({ complete: false, ownership: kind === "missing" ? "stale" : "unsafe" });
  expect(report.entries.map(e => e.classification)).toEqual(["unresolved", "unresolved"]);
});

it("isolates a deleted unrelated project", () => {
  put(stack, { version: "1", servers: { a: version } });
  put(target, { servers: { a: launch } });
  const other = join(home, "other");
  const foreign = { ...owner("a"), root: other, stack: join(other, "mcpm.yaml"), target: join(other, ".vscode", "mcp.json") };
  put(evidence, { schemaVersion: 1, records: [owner("a")] });
  put(ledger(other), { schemaVersion: 1, records: [foreign] });
  put(join(home, ".mcpm", "vscode-ownership.json"), { schemaVersion: 1, records: [owner("a"), foreign] });
  mkdirSync(other);
  put(foreign.target, "SECRET", 0);
  const before = run(0);
  expect(before.entries[0].classification).toBe("managed");
  rmSync(other, { recursive: true });
  expect(run(0)).toEqual(before);
}, 30000);

it("ignores the global file and rejects a foreign row in the selected ledger", () => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch } });
  put(join(home, ".mcpm", "vscode-ownership.json"), { schemaVersion: 1, records: [owner("a")] });
  expect(run(0)).toMatchObject({ coverage: { ownership: "missing" }, entries: [{ classification: "unmanaged" }] });
  const other = join(home, "other");
  mkdirSync(other);
  put(evidence, { schemaVersion: 1, records: [owner("a"), {
    ...owner("a"), root: other, stack: join(other, "other.yaml"), target: join(other, ".vscode", "mcp.json"),
  }] });
  expect(run(1).coverage.ownership).toBe("malformed");
}, 30000);

it("accepts a nested stack and refuses a selected hardlink to the target", () => {
  put(stack, { version: "1", servers: {} });
  put(target, { servers: { a: launch } });
  const nested = join(root, "team", "dev.yaml");
  put(nested, { version: "1", servers: { a: version } });
  put(evidence, { schemaVersion: 1, records: [{ ...owner("a"), stack: nested }] });
  expect(run(0, "-f", "./team/dev.yaml").entries[0].reason).toBe("unchanged");
  expect(run(0).entries[0].reason).toBe("another-owner");
  linkSync(target, join(root, "alias.yaml"));
  expect(run(1, "--file", "alias.yaml").coverage.stack).toBe("unsafe");
}, 30000);
