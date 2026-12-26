import { isUtf8 } from "node:buffer";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { parse, type TomlTable } from "smol-toml";
import { z } from "zod";
import { inspect, readBoundedBytes } from "../config/read-bounded-json.js";
import type { McpServerEntry } from "../config/adapters/index.js";

export function parseToml(text: string): TomlTable {
  const config = parse(text, { integersAsBigInt: true, maxDepth: 64, unsafeKeyBehaviour: "throw" });
  // Codex rejects integers outside signed 64-bit range even in unrelated tables.
  const pending: object[] = [config];
  while (pending.length) {
    for (const value of Object.values(pending.pop()!)) {
      if (typeof value === "bigint" && (value < -9223372036854775808n || value > 9223372036854775807n)) {
        throw new Error("Integer outside the Codex TOML range");
      }
      if (value !== null && typeof value === "object") pending.push(value);
    }
  }
  return config;
}

const argument = z.strictObject({ match: z.enum(["exact", "prefix"]), value: z.string() });
const command = z.union([z.string().min(1), z.strictObject({
  executable: z.string().min(1), args: z.array(argument),
})]);
const requirements = z.strictObject({
  mcp_servers: z.record(z.string(), z.strictObject({
    identity: z.strictObject({ command }),
  })).optional(),
});

function matches(rule: z.infer<typeof command>, entry: McpServerEntry): boolean {
  if (typeof rule === "string") return entry.command === rule;
  const args = entry.args ?? [];
  return entry.command === rule.executable && args.length === rule.args.length &&
    rule.args.every(({ match, value }, i) => match === "exact" ? args[i] === value : args[i].startsWith(value));
}

// Only the signed-out, local file profile. Never read credentials, contact a
// configuration server, or infer an empty allowlist from app-server metadata.
export async function codexPolicyAllows(home: string, config: TomlTable, name: string,
  original: McpServerEntry, wrapper: McpServerEntry): Promise<boolean> {
  const mac = process.platform === "darwin";
  if ((!mac && process.platform !== "linux") || process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME ||
      config.profile !== undefined || config.profiles !== undefined || config.config_server !== undefined ||
      (config.cli_auth_credentials_store ?? "file") !== "file") return false;

  const system = mac ? "/private/etc/codex" : "/etc/codex";
  for (const file of [
    join(system, "config.toml"), join(system, "managed_config.toml"),
    join(home, "auth.json"), join(home, "requirements.toml"), join(home, "managed_config.toml"),
    join(home, "cloud-requirements.json"), join(home, "cloud-config.json"),
    ...(mac ? ["/Library/Managed Preferences/com.openai.codex.plist",
      join("/Library/Managed Preferences", userInfo().username, "com.openai.codex.plist"),
      "/Library/Preferences/com.openai.codex.plist",
      join(homedir(), "Library/Managed Preferences/com.openai.codex.plist"),
      join(homedir(), "Library/Preferences/com.openai.codex.plist")] : []),
  ]) {
    if (await inspect(file) !== "missing") return false;
  }
  const result = await readBoundedBytes(join(system, "requirements.toml"));
  if (result.state === "missing") return true;
  if (!result.bytes || !isUtf8(result.bytes)) return false;
  const { mcp_servers } = requirements.parse(parseToml(result.bytes.toString("utf8")));
  if (mcp_servers === undefined) return true;
  if (!Object.hasOwn(mcp_servers, name)) return false;
  const rule = mcp_servers[name].identity.command;
  return matches(rule, original) && matches(rule, wrapper);
}
