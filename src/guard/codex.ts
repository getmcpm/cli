/** Explicit single-server edits only. Codex is deliberately absent from client detection. */
import { isUtf8 } from "node:buffer";
import { realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import type { TomlTable } from "smol-toml";
import { z } from "zod";
import type { McpServerEntry } from "../config/adapters/index.js";
import { readBoundedBytes } from "../config/read-bounded-json.js";
import { assertNotSymlink, stageFile, writeFileAtomic } from "../utils/fs.js";
import { isChildOnlyEnvKey } from "./child-env.js";
import { codexPolicyAllows, parseToml } from "./codex-policy.js";
import { defaultWrapContext, unwrapEntry, wrapEntry, type WrapContext } from "./wrap.js";

const literal = z.string().refine(s => !s.includes("\0"));
const key = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(k =>
  !isChildOnlyEnvKey(k) && !/^(_?NODE_(?!ENV$)|BASH_ENV$|ENV$|CODEX_HOME$)/i.test(k));
const approval = z.enum(["auto", "prompt", "writes", "approve"]).optional();
const seconds = z.union([z.bigint().nonnegative(), z.number().nonnegative().lt(2 ** 64)]).optional();
const stdio = z.strictObject({
  command: literal.refine(s => s.trim().length > 0),
  args: z.array(literal).optional(),
  env: z.record(key, literal.refine(s => !s.startsWith("mcpm:keychain:"))).optional(),
  env_vars: z.array(z.union([key, z.strictObject({ name: key, source: z.literal("local") })])).optional(),
  cwd: literal.optional(), name: literal.optional(), enabled: z.boolean().optional(), required: z.boolean().optional(),
  startup_timeout_ms: z.bigint().nonnegative().optional(), startup_timeout_sec: seconds, tool_timeout_sec: seconds,
  startup_readiness: z.enum(["connection", "catalog"]).optional(),
  supports_parallel_tool_calls: z.boolean().optional(), tool_input_schema_max_bytes: z.bigint().positive().optional(),
  omit_tools_from: z.array(z.enum(["code_mode", "deferred", "direct"])).optional(),
  enabled_tools: z.array(literal).optional(), disabled_tools: z.array(literal).optional(),
  tools: z.record(z.string(), z.strictObject({
    approval_mode: approval,
    output_token_limit: z.bigint().positive().optional(),
  })).optional(),
  default_tools_approval_mode: approval,
});

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported Codex configuration");
}

const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");

// Pin retention only. Never resolve a launcher, inspect policy or run Codex.
export async function codexCleanupNames(): Promise<string[] | null> {
  try {
    const home = codexHome();
    requireSafe(isAbsolute(home) && normalize(home) === home);
    const { state, bytes } = await readBoundedBytes(join(home, "config.toml"));
    if (state === "missing") return [];
    requireSafe(bytes && isUtf8(bytes));
    const servers = parseToml(bytes.toString("utf8")).mcp_servers;
    if (servers === undefined) return [];
    requireSafe(Object.getPrototypeOf(servers) === null);
    return Object.keys(servers);
  } catch { return null; }
}

function hasMarker(args: string[] = []): boolean {
  return args.some((v, i) => v === "guard" && args[i + 1] === "run") ||
    args.includes("--inner") || args.includes("--orig-hash") || args.includes("--codex-home");
}

const serverName = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

async function readUserConfig(home: string) {
  requireSafe(isAbsolute(home) && normalize(home) === home);
  const file = join(home, "config.toml");
  const { state, bytes, identity } = await readBoundedBytes(file);
  if (state === "missing") return;
  requireSafe(bytes && isUtf8(bytes));
  const source = bytes.toString("utf8");
  const config = parseToml(source);
  const servers = (config.mcp_servers ?? Object.create(null)) as TomlTable;
  requireSafe(Object.getPrototypeOf(servers) === null);
  return { file, source, identity, config, servers };
}

function parseStdio(raw: unknown) {
  const entry = stdio.parse(raw);
  const keys = [...Object.keys(entry.env ?? {}), ...(entry.env_vars ?? []).map(v => typeof v === "string" ? v : v.name)];
  requireSafe(new Set(keys).size === keys.length);
  // Only key names go in the marker. Never resolve or rewrite an env value.
  const env = Object.fromEntries(keys.map(k => [k, ""]));
  const current = { command: entry.command, args: entry.args, env };
  return { current, keys };
}

async function wrapContext() {
  return defaultWrapContext([process.execPath, await realpath(process.argv[1])]);
}

function inspectLaunch(home: string, name: string, current: McpServerEntry, ctx: WrapContext) {
  const args = current.args ?? [];
  const wrapped = hasMarker(args);
  // Do not probe a package path supplied by an arbitrary server.
  if (wrapped) requireSafe(current.command === ctx.mcpmBinary && (!ctx.scriptPath || args[0] === ctx.scriptPath));
  const original = wrapped ? unwrapEntry(current) : current;
  requireSafe(original?.command && !hasMarker(original.args));
  const wrapper = wrapEntry(name, original, { ...ctx, codexHome: home });
  requireSafe(unwrapEntry(wrapper));
  if (wrapped) requireSafe(isDeepStrictEqual(wrapper.args, args));
  return { original, wrapper, wrapped };
}

async function readLaunch(home: string, name: string) {
  requireSafe(serverName.test(name));
  const snapshot = await readUserConfig(home);
  requireSafe(snapshot && Object.hasOwn(snapshot.servers, name));
  const raw = snapshot.servers[name] as TomlTable;
  const { current, keys } = parseStdio(raw);
  return { ...snapshot, raw, keys, ...inspectLaunch(home, name, current, await wrapContext()) };
}

const remote = stdio.omit({ command: true, args: true, env: true, env_vars: true, cwd: true }).extend({
  url: literal.refine(s => /^https?:\/\/[^\s/\\]\S*$/i.test(s) && URL.canParse(s)),
  http_headers: z.record(literal, literal).optional(),
  env_http_headers: z.record(literal, literal).optional(),
  bearer_token_env_var: literal.optional(),
});

// One snapshot. Never probe policy, accounts or runtime state to fill evidence gaps.
export async function runCodexCoverage(): Promise<void> {
  const home = codexHome();
  const snapshot = await readUserConfig(home).catch(() => null);
  if (!snapshot) {
    process.stdout.write(`Codex user config: ${snapshot === null ? "unreadable" : "missing"}\ndeclared=unknown verified-protected=0\n`);
    process.exitCode = 1;
    return;
  }
  const ctx = await wrapContext().catch(() => null);
  const counts = { "plain-stdio": 0, "guard-wrapper": 0, disabled: 0, unsupported: 0, unknown: 0 };
  const rows = Object.keys(snapshot.servers).sort().map((name, i) => {
    let state: keyof typeof counts;
    try {
      requireSafe(serverName.test(name));
      const raw = snapshot.servers[name] as TomlTable;
      if (raw.url !== undefined) {
        state = remote.parse(raw).enabled === false ? "disabled" : "unsupported";
      } else {
        const { current } = parseStdio(raw);
        const wrapped = hasMarker(current.args);
        if (wrapped) {
          requireSafe(ctx);
          inspectLaunch(home, name, current, ctx);
        }
        state = raw.enabled === false ? "disabled" : wrapped ? "guard-wrapper" : "plain-stdio";
      }
    } catch { state = "unknown"; }
    counts[state]++;
    return `#${i + 1} configured=${state} session=unknown loading=unknown enforcement=unknown protection=unknown`;
  });
  const completeness = counts.unknown ? "partial" : rows.length ? "complete" : "empty";
  const summary = Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(" ");
  process.stdout.write([
    `Codex user config: ${completeness} (row numbers follow sorted server keys, names withheld, policy unknown)`,
    `declared=${rows.length} ${summary} verified-protected=0`,
    ...rows, "",
  ].join("\n"));
  if (counts.unknown) process.exitCode = 1;
}

type Launch = Awaited<ReturnType<typeof readLaunch>>;

async function checkPolicy(home: string, name: string, launch: Launch): Promise<void> {
  requireSafe(await codexPolicyAllows(home, launch.config, name, launch.original, launch.wrapper));
}

// Codex need not pass CODEX_HOME to a child. Recheck the bound file, actual
// argv and both identities before Guard can select values or spawn the server.
export async function verifyCodexLaunch(home: string, name: string): Promise<boolean> {
  try {
    const launch = await readLaunch(home, name);
    const args = launch.wrapper.command === "mcpm" ? process.argv.slice(2) : process.argv.slice(1);
    requireSafe(launch.wrapped && launch.raw.enabled !== false && isDeepStrictEqual(launch.wrapper.args, args));
    await checkPolicy(home, name, launch);
    return launch.keys.every(k => !process.env[k]?.startsWith("mcpm:keychain:"));
  } catch { return false; }
}

// Keep the original command token inside the prefixed array, including its
// quoting. A trailing comma distinguishes an existing empty array from no args.
const stringToken = /^(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')/;
function edit(launch: Launch, name: string): string {
  const { source, config, raw, original, wrapper, wrapped } = launch;
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(["']?)([A-Za-z0-9_][A-Za-z0-9_-]*)\1[ \t]*\][ \t]*(?:#[^\r\n]*)?\r?\n/gm;
  const matches = [...source.matchAll(header)].filter(match => match[2] === name);
  requireSafe(matches.length === 1);
  const start = matches[0].index! + matches[0][0].length;
  const rest = source.slice(start);
  const end = rest.search(/^[ \t]*\[/m);
  const table = end < 0 ? rest : rest.slice(0, end);
  const fields = (key: string) => [...table.matchAll(new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*`, "gm"))];
  const commands = fields("command");
  const arrays = fields("args");
  requireSafe(commands.length === 1 && arrays.length === Number(raw.args !== undefined));
  const cmd = commands[0].index! + commands[0][0].length;
  const value = table.slice(cmd).match(stringToken)?.[0];
  requireSafe(value);
  const prefix = wrapper.args!.slice(0, -(original.args?.length ?? 0) - 1)
    .map(s => JSON.stringify(s)).join(", ") + ", ";
  const edits: [number, number, string][] = [];
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  let next: McpServerEntry;
  if (!wrapped) {
    edits.push([cmd, value.length, JSON.stringify(wrapper.command)]);
    if (arrays.length) {
      const pos = arrays[0].index! + arrays[0][0].length;
      requireSafe(table[pos] === "[");
      edits.push([pos + 1, 0, prefix + value + ", "]);
    } else {
      edits.push([commands[0].index!, 0, "args = [" + prefix + value + "]" + nl]);
    }
    next = wrapper;
  } else {
    const pos = arrays[0].index! + arrays[0][0].length + 1;
    requireSafe(table.startsWith(prefix, pos));
    const token = table.slice(pos + prefix.length).match(stringToken)?.[0];
    requireSafe(token);
    edits.push([cmd, value.length, token]);
    const tail = pos + prefix.length + token.length;
    if (table.startsWith(", ", tail)) {
      edits.push([pos, tail + 2 - pos, ""]);
      next = { ...original, args: original.args ?? [] };
    } else {
      requireSafe(table.startsWith("]" + nl, tail) && arrays[0][0] === "args = ");
      edits.push([arrays[0].index!, tail + 1 + nl.length - arrays[0].index!, ""]);
      next = original;
    }
  }

  let text = source;
  for (const [at, count, replacement] of edits.sort(([a], [b]) => b - a)) {
    text = text.slice(0, start + at) + replacement + text.slice(start + at + count);
  }
  // Text matches are only candidates. Prove the entire parsed document changed
  // exactly as intended, including multiline strings that resemble TOML fields.
  const expected = Object.assign(Object.create(null), raw, { command: next.command, args: next.args });
  if (!next.args) delete expected.args;
  const parsed = parseToml(text);
  const updated = parsed.mcp_servers as TomlTable;
  requireSafe(Buffer.byteLength(text) <= 1024 * 1024 && isDeepStrictEqual(updated[name], expected));
  updated[name] = raw;
  requireSafe(isDeepStrictEqual(parsed, config));
  return text;
}

type Action = "enable" | "disable" | "status";
export async function runCodexGuard(action: Action, opts: {
  server?: string; dryRun?: boolean; allowUnguarded?: boolean; confine?: boolean | string;
}): Promise<void> {
  const name = opts.server;
  const home = codexHome();
  const write = (s: string) => process.stdout.write("Codex user config: " + s + "\n");
  if (!name || opts.allowUnguarded || opts.confine !== undefined) {
    write("select one --server without --confine or --allow-unguarded.");
    process.exitCode = 1;
    return;
  }
  let reason = "unsafe, missing or unsupported stdio entry or wrapper.";
  try {
    const launch = await readLaunch(home, name);
    const { wrapped, file, source, identity } = launch;
    reason = "managed policy denied or unknown for original or wrapper.";
    await checkPolicy(home, name, launch);
    const state = wrapped ? "wrapped" : "plain stdio";
    const disabled = launch.raw.enabled === false ? " (disabled)" : "";
    if (action === "status" || wrapped === (action === "enable")) {
      write(state + disabled + " (loading and enforcement unknown).");
      return;
    }
    reason = "unsupported TOML layout. No change applied.";
    const text = edit(launch, name);
    const target = wrapped ? "plain stdio" : "guard wrapper";
    if (opts.dryRun) {
      const plain = "plain stdio command and arguments [redacted]";
      const guarded = "guard run --inner [redacted] -- [original command and arguments]";
      write("dry run" + disabled + "\n- " + (wrapped ? guarded : plain) + "\n+ " + (wrapped ? plain : guarded));
      return;
    }
    reason = "config changed or backup/write failed. Check the file before retrying.";
    await assertNotSymlink(file + ".lock");
    const release = await lockfile.lock(file, { realpath: false });
    try {
      const stable = async () => {
        await checkPolicy(home, name, launch);
        const current = await readBoundedBytes(file);
        requireSafe(current.identity === identity && current.bytes?.equals(Buffer.from(source)));
      };
      await stable();
      await writeFileAtomic(file + ".guard-" + action + ".bak", source, "guard backup");
      const tmp = await stageFile(file, text);
      try {
        await stable();
        await rename(tmp, file);
      } catch (error) {
        await unlink(tmp).catch(() => undefined);
        throw error;
      }
    } finally {
      await release().catch(() => write("could not release config lock."));
    }
    write(target + disabled + " configured. Restart Codex to reload.");
  } catch {
    write(reason);
    process.exitCode = 1;
  }
}
