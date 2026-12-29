import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Command } from "commander";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { registerGuardCommand } from "../../commands/guard.js";
import { CLIENT_IDS } from "../../config/paths.js";
import { hashOriginalEntry } from "../wrap.js";

// Redirect every machine policy probe, including absence checks, into the fixture.
vi.mock("../../config/read-bounded-json.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../config/read-bounded-json.js")>();
  const local = (path: string) => path.startsWith(root + "/") ? path : join(root, "system", path.split("/").pop()!);
  return { ...original, inspect: (p: string) => original.inspect(local(p)),
    readBoundedBytes: (p: string) => original.readBoundedBytes(local(p)) };
});

let root: string, home: string, file: string, requirements: string;
const before = `# unrelated
text = """
command = 'decoy'
args = ['decoy']
"""
[mcp_servers.other]
url = "https://example.invalid/SECRET"
[mcp_servers."demo"] # retain
`;
const after = `enabled = false
enabled_tools = ["one"]
disabled_tools = ["two"]
cwd = "/SECRET"
env_vars = ["A", { name = "B", source = "local" }]
[mcp_servers.demo.env]
API_KEY = 'SECRET'
[mcp_servers.demo.tools.one]
approval_mode = "prompt"
`;
const original = before + `command  = 'SECRET-bin' # retain
args = [
  'SECRET-arg', # keep
  "--", "x\\ny",
]
` + after;
const read = () => readFile(file, "utf8");

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mcpm-codex-")));
  home = join(root, "user");
  file = join(home, "config.toml");
  requirements = join(root, "system", "requirements.toml");
  await mkdir(home);
  await mkdir(join(root, "system"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("CODEX_HOME", home);
  await writeFile(file, original);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function run(action: string, extra: string[] = [], server = "demo", code = 0) {
  const cli = new Command();
  registerGuardCommand(cli);
  let output = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation(s => { output += s; return true; });
  const previous = process.exitCode;
  try {
    process.exitCode = 0;
    await cli.parseAsync(["guard", action, "--client", "codex", ...(server ? ["--server", server] : []), ...extra], { from: "user" });
    expect(process.exitCode).toBe(code);
    expect(output).not.toMatch(/SECRET|API_KEY|decoy|example\.invalid|orig-hash|approval_mode|config\.toml/);
    return output;
  } finally {
    write.mockRestore();
    process.exitCode = previous;
  }
}

test("coverage reads one user snapshot and leaves policy to single-server status", async () => {
  await run("enable");
  const saved = await read();
  await writeFile(requirements, "mcp_servers = {}");
  const reader = await import("../../config/read-bounded-json.js");
  const inspect = vi.spyOn(reader, "inspect");
  const readBytes = vi.spyOn(reader, "readBoundedBytes");
  const report = () => run("status", ["--coverage"], "");
  expect(await report()).toContain("disabled=1 unsupported=1 unknown=0 verified-protected=0");
  expect(readBytes.mock.calls).toEqual([[file]]);
  expect(inspect).not.toHaveBeenCalled();
  expect(await run("status", [], "demo", 1)).toMatch(/policy/);
  for (const changed of [saved.replace("SECRET-arg", "changed"), saved.replace("API_KEY", "NEW_KEY"),
    saved.replace(home, root)]) {
    expect(changed === saved).toBe(false);
    await writeFile(file, changed);
    expect(await run("status", ["--coverage"], "", 1)).toContain("disabled=0 unsupported=1 unknown=1");
  }
});

test("explicit one-server preview, private snapshots, atomic replacement, idempotence and byte-exact rollback", async () => {
  expect(CLIENT_IDS).not.toContain("codex");
  expect(await run("enable", ["--dry-run"])).toMatch(/- .*stdio.*\n\+ .*guard/i);
  expect(await read()).toBe(original);
  expect(await readdir(home)).toEqual(["config.toml"]);
  const old = await stat(file);
  await run("enable");
  const wrapped = await read();
  const entry = (parse(wrapped).mcp_servers as any).demo;
  expect(entry.command).toBe("mcpm");
  expect(entry.args).toContain('["A","API_KEY","B"]');
  const hash = (dir?: string) => hashOriginalEntry("SECRET-bin", ["SECRET-arg", "--", "x\ny"], ["A", "API_KEY", "B"], dir);
  expect(entry.args).toContain(hash(home));
  expect(entry.args).not.toContain(hash());
  expect(entry.args).not.toContain(hash(root));
  expect(entry.args.slice(-5)).toEqual(["--", "SECRET-bin", "SECRET-arg", "--", "x\ny"]);
  expect(wrapped.startsWith(before)).toBe(true);
  expect(wrapped.endsWith(after)).toBe(true);
  expect(wrapped).toContain("'SECRET-arg', # keep");
  expect((await stat(file)).ino).not.toBe(old.ino);
  for (const path of [file, file + ".guard-enable.bak"]) expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readFile(file + ".guard-enable.bak", "utf8")).toBe(original);
  expect(await run("status")).toMatch(/wrapped.*unknown/i);
  await run("enable");
  expect(await read()).toBe(wrapped);
  expect(await readFile(file + ".guard-enable.bak", "utf8")).toBe(original);
  await run("disable", ["--dry-run"]);
  expect(await read()).toBe(wrapped);
  await run("disable");
  await run("disable");
  expect(await read()).toBe(original);
  expect(await readFile(file + ".guard-disable.bak", "utf8")).toBe(wrapped);
  expect(await readdir(root)).toEqual(["system", "user"]);
});

test.each(["command='fixture'", "args = [] # note\r\ncommand = \"x\\\"#y\"", "command='mcpm'\nargs=['serve']"])("restores %s exactly", async launch => {
  const text = "[mcp_servers.demo]\r\n" + launch;
  await writeFile(file, text);
  await run("enable");
  await run("disable");
  expect(await read()).toBe(text);
});

test.each(["", "'", '"'])("edits only the exact server header with delimiter %j", async quote => {
  const name = "Demo_1-a";
  const left = `[mcp_servers.Demo_1]\r\ncommand='left'\r\n[ mcp_servers . ${quote}${name}${quote} ] # keep\r\n`;
  const right = `[mcp_servers."Demo_1-ab"]\r\ncommand='right'\r\n[mcp_servers.demo_1-a]\r\ncommand='lower'\r\n`;
  const text = left + "command='target'\r\n" + right;
  await writeFile(file, text);
  await run("enable", [], name);
  const wrapped = await read();
  expect(wrapped.startsWith(left)).toBe(true);
  expect(wrapped.endsWith(right)).toBe(true);
  expect((parse(wrapped).mcp_servers as any)[name].args).toContain("--inner");
  await run("disable", [], name);
  expect(await read()).toBe(text);
});

test("a long literal server name is independent of the regex size limit", async () => {
  const name = "a".repeat(40_000);
  const text = `[mcp_servers.${name}]\ncommand='fixture'\n`;
  await writeFile(file, text);
  await run("enable", [], name);
  await run("disable", [], name);
  expect(await read()).toBe(text);
});

test.each(["demo.*", "demo|other", "-demo"])("rejects invalid server name %s even when present", async name => {
  const text = original + `[mcp_servers."${name}"]\ncommand='SECRET'\n`;
  await writeFile(file, text);
  await run("status", [], name, 1);
  await run("enable", ["--dry-run"], name, 1);
  await run("enable", [], name, 1);
  expect(await read()).toBe(text);
  expect(await readdir(home)).toEqual(["config.toml"]);
});

test("no bulk, foreign flags, URL or backup side effects", async () => {
  for (const flag of ["--confine", "--allow-unguarded"]) await run("enable", [flag], "demo", 1);
  for (const name of ["", "other", "missing", "constructor"]) await run("enable", [], name, 1);
  expect(await read()).toBe(original);
  expect(await readdir(home)).toEqual(["config.toml"]);
});

const integerFields = ["tool_input_schema_max_bytes", "startup_timeout_ms", "startup_timeout_sec",
  "tool_timeout_sec", "tools.echo.output_token_limit"];
const invalidLimits = [
  ...integerFields.map(key => `${key} = 9223372036854775808`),
  "tool_input_schema_max_bytes = 0", "tool_input_schema_max_bytes = -1", "tool_input_schema_max_bytes = 1.0",
  "tool_input_schema_max_bytes = 18446744073709551616", "startup_timeout_ms = 0x8000_0000_0000_0000",
  "tools.echo.output_token_limit = 0", "startup_timeout_ms = -1",
  "startup_timeout_sec = 1.8446744073709552e19", "tool_timeout_sec = 18446744073709551616.0",
  "startup_timeout_sec = nan", "tool_timeout_sec = inf", "tool_timeout_sec = -0.1",
  "[extra]\nnested = [{ n = 9223372036854775808 }]", "[extra]\nnested = [{ n = -9223372036854775809 }]",
];

test.each(invalidLimits)("refuses %s before any write", async field => {
  const text = `[mcp_servers.demo]\ncommand='SECRET-bin'\nenabled=false\n${field}\n`;
  await writeFile(file, text);
  const { ino } = await stat(file);
  await run("status", [], "demo", 1);
  await run("enable", ["--dry-run"], "demo", 1);
  await run("enable", [], "demo", 1);
  expect(await read()).toBe(text);
  expect((await stat(file)).ino).toBe(ino);
  expect(await readdir(home)).toEqual(["config.toml"]);
});

test.each([
  "tool_input_schema_max_bytes = 1",
  ...integerFields.map(key => `${key} = 9223372036854775807`),
  "startup_timeout_ms = 0", "startup_timeout_sec = 0.0", "tool_timeout_sec = 1.0e6",
  "startup_timeout_sec = 18446744073709549568.0", "tool_timeout_sec = 1.844674407370955e19",
  "[extra]\nnested = [{ n = -9223372036854775808 }, { n = 1.0e30 }]\nlabel = '9223372036854775808'",
])("preserves %s through enable and rollback", async field => {
  const text = `[mcp_servers.demo]\ncommand='SECRET-bin'\n${field}\n`;
  await writeFile(file, text);
  await run("status");
  await run("enable", ["--dry-run"]);
  expect(await read()).toBe(text);
  expect(await readdir(home)).toEqual(["config.toml"]);
  await run("enable");
  expect(await read()).toContain(field + "\n");
  expect(await readFile(file + ".guard-enable.bak", "utf8")).toBe(text);
  await run("disable");
  expect(await read()).toBe(text);
});

test.each([
  "command='SECRET'\nurl='SECRET'", "command = 'SECRET'\ncommand = 'SECRET'", "command = 'SECRET'\nargs = [1]",
  "command = 'SECRET'\nenv_vars = ['NODE_OPTIONS']", "command = 'SECRET'\nenv = { HOME = 'SECRET' }",
  "command = 'SECRET'\nenv_vars = [{name='SECRET',source='remote'}]", "command='SECRET'\nenvironment_id='remote'",
  "command='SECRET'\ndisabled_tools='SECRET'", "command='mcpm'\nargs=['guard','run','--inner']",
  "command='SECRET'\nenabled='false'", "command='SECRET'\nargs=[", "command='SECRET'\nenv_vars=['A,B']",
  "command = 1979-05-27", "command = 'SECRET'\nenv = {TOKEN='mcpm:keychain:SECRET/token'}",
])("refuses unsafe or invalid input without leaks or writes (%#)", async body => {
  const text = "[mcp_servers.demo]\n" + body;
  await writeFile(file, text);
  await run("enable", [], "demo", 1);
  expect(await read()).toBe(text);
  expect(await readdir(home)).toEqual(["config.toml"]);
});

test.each(["mcp_servers = {}", "[mcp_servers.demo]\nidentity.command = 'SECRET-bin'",
  "[mcp_servers.demo]\nidentity.command = 'mcpm'", "[mcp_servers.demo]\nidentity.url = 'SECRET'",
  "[mcp_servers.demo]\nidentity.command = {executable='mcpm',args=[]}", "[config_server]\nbase_url='SECRET'",
  "[mcp_servers.demo]\nidentity.command = 'mcpm'\nforbidden = true", "mcp_servers = [", "denied_mcp_servers=[]",
])("requires both commands to pass the named policy, including preview (%#)", async policy => {
  await writeFile(requirements, policy);
  for (const flags of [[], ["--dry-run"]]) expect(await run("enable", flags, "demo", 1)).toMatch(/policy/i);
  expect(await read()).toBe(original);
  expect(await readdir(home)).toEqual(["config.toml"]);
});

test("matches argv before and after even when executable matches, and checks policy again on disable", async () => {
  const text = "[mcp_servers.demo]\ncommand='mcpm'\nargs=['serve']";
  await writeFile(file, text);
  const rule = "[mcp_servers.demo.identity]\ncommand = ";
  await writeFile(requirements, rule + "{executable='mcpm',args=[{match='exact',value='serve'}]}");
  await run("enable", [], "demo", 1);
  await writeFile(requirements, rule + "'mcpm'");
  await run("enable");
  const wrapped = await read();
  const args = (parse(wrapped).mcp_servers as any).demo.args as string[];
  const exact = args.map(value => `{match='exact',value=${JSON.stringify(value)}}`).join(",");
  await writeFile(requirements, rule + `{executable='mcpm',args=[${exact}]}`);
  await run("disable", [], "demo", 1);
  expect(await read()).toBe(wrapped);
  expect(await readdir(home)).not.toContain("config.toml.guard-disable.bak");
});

test.each(["requirements", "managed_config", "auth", "config", "backup"])("refuses unsafe %s", async kind => {
  const paths: Record<string, string> = { requirements, managed_config: join(root, "system/managed_config.toml"),
    auth: join(home, "auth.json"), config: file, backup: file + ".guard-enable.bak" };
  if (kind === "config") await rm(file);
  await symlink(join(root, "SECRET"), paths[kind]);
  await run("enable", [], "demo", 1);
  if (kind !== "config") expect(await read()).toBe(original);
  expect(await readdir(home)).not.toContain("config.toml.lock");
});

test("marker drift cannot silently rewrap or restore a different child", async () => {
  await run("enable");
  const changed = (await read()).replace("SECRET-arg", "SECRET-tampered");
  await writeFile(file, changed);
  for (const action of ["enable", "disable", "status"]) await run(action, [], "demo", 1);
  expect(await read()).toBe(changed);
});

test("structured policy checks argument count, position, exact and prefix on both launches", async () => {
  const { codexPolicyAllows } = await import("../codex-policy.js");
  const rule = "[mcp_servers.demo.identity]\ncommand={executable='node',args=[{match='exact',value='serve'},{match='prefix',value='--path='}]}";
  await writeFile(requirements, rule);
  const ok = { command: "node", args: ["serve", "--path=/a"] };
  const allowed = (a: typeof ok, b: typeof ok) => codexPolicyAllows(home, {}, "demo", a, b);
  expect(await allowed(ok, { ...ok, args: ["serve", "--path=/b"] })).toBe(true);
  for (const args of [["serve"], ["serve", "--path=/a", "extra"], ["--path=/a", "serve"], ["server", "--path=/a"], ["serve", "x--path=/a"]]) {
    expect(await allowed(ok, { ...ok, args })).toBe(false);
    expect(await allowed({ ...ok, args }, ok)).toBe(false);
  }
});

test("binds the installed package behind the mcpm symlink, argv and changed policy at dispatch", async () => {
  const { verifyCodexLaunch } = await import("../codex.js");
  const pkg = join(root, "@getmcpm/cli");
  const script = join(pkg, "dist/index.js");
  const alias = join(root, "mcpm");
  await mkdir(join(pkg, "dist"), { recursive: true });
  await writeFile(script, "throw Error('must not execute')");
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@getmcpm/cli", bin: { mcpm: "./dist/index.js" } }));
  await symlink(script, alias);
  const previous = process.argv;
  try {
    process.argv = [process.execPath, alias];
    await writeFile(file, "[mcp_servers.demo]\ncommand='SECRET-bin'\nargs=['--secret']");
    await run("enable");
    const entry = (parse(await read()).mcp_servers as any).demo;
    expect(entry.command).toBe(process.execPath);
    expect(entry.args[0]).toBe(script);
    process.argv = [process.execPath, ...entry.args];
    const verify = () => verifyCodexLaunch(home, "demo");
    expect(await verify()).toBe(true);
    const wrapped = await read();
    for (const field of invalidLimits) {
      await writeFile(file, wrapped + "\n" + field);
      expect(await verify(), field).toBe(false);
    }
    for (const limit of ["1", "9223372036854775807"]) {
      await writeFile(file, wrapped + "\ntool_input_schema_max_bytes = " + limit);
      expect(await verify()).toBe(true);
    }
    process.argv.push("extra");
    expect(await verify()).toBe(false);
    process.argv.pop();
    await writeFile(requirements, "[mcp_servers.demo.identity]\ncommand=" + JSON.stringify(process.execPath));
    expect(await verify()).toBe(false);
    await rm(requirements);
    await writeFile(file, (await read()) + "\nenabled=false");
    expect(await verify()).toBe(false);
  } finally { process.argv = previous; }
});

test("a concurrent edit after backup survives and staged bytes are cleaned up", async () => {
  const fs = await import("../../utils/fs.js");
  const stage = fs.stageFile;
  vi.spyOn(fs, "stageFile").mockImplementationOnce(async (path, content) => {
    expect(await readFile(file + ".guard-enable.bak", "utf8")).toBe(original);
    const staged = await stage(path, content);
    await writeFile(file, "# new edit\n" + original);
    return staged;
  });
  await run("enable", [], "demo", 1);
  expect(await read()).toBe("# new edit\n" + original);
  expect((await readdir(home)).sort()).toEqual(["config.toml", "config.toml.guard-enable.bak"]);
});

test.each([
  "mcp_servers.demo.command = 'SECRET'",
  "mcp_servers = { demo = { command = 'SECRET' } }",
  "note = \"\"\"\n[mcp_servers.demo]\ncommand = 'SECRET'\n\"\"\"\n[mcp_servers.demo]\ncommand = 'SECRET'",
  "note = \"\"\"\n[mcp_servers.'demo']\n\"\"\"\n[mcp_servers.demo]\ncommand = 'SECRET'",
  "[mcp_servers.demo]\ncommand = 'SECRET'\nargs = [\"SECRET\"]\nargs = []",
  "[mcp_servers.demo]\ncommand='SECRET'\nhttp_headers_helper='SECRET'",
  "[mcp_servers.demo]\ncommand='SECRET'\n[ mcp_servers.demo.tools.example ]\napproval_mode = 'unrecognized'",
  "cli_auth_credentials_store='keyring'\n[mcp_servers.demo]\ncommand='SECRET'",
  Buffer.from([0xc0, 0xff]), Buffer.alloc(1024 * 1024 + 1),
])("unsupported text cannot trick a targeted write (%#)", async text => {
  await writeFile(file, text);
  await run("enable", [], "demo", 1);
  expect((await readFile(file)).equals(Buffer.from(text))).toBe(true);
  expect(await readdir(home)).toEqual(["config.toml"]);
});
