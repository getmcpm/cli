import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { visit as visitJson } from "jsonc-parser";
import type { Command } from "commander";
import { isScalar, parseDocument, visit } from "yaml";
import { z } from "zod";
import { McpServerEntrySchema } from "../config/adapters/base.js";
import { inspect, parseJsonObject, readBoundedBytes, type FileState } from "../config/read-bounded-json.js";
import { canonicalStringify } from "../guard/canonical-json.js";
import { StackFileSchema, type StackServer } from "../stack/schema.js";
import { stdoutOutput } from "../utils/output.js";

type ObjectMap = Record<string, unknown>;
const object = (v: unknown): v is ObjectMap => !!v && typeof v === "object" && !Array.isArray(v);
const targetFor = (root: string) => path.join(root, ".vscode", "mcp.json");
const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
};

function digest(value: unknown): string {
  const text = canonicalStringify(value, (_, v) => {
    if (typeof v === "number" && !Number.isSafeInteger(v)) throw Error();
    return object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
  });
  return createHash("sha256").update(text).digest("hex");
}

// Keep arbitrary path-like names, URLs and terminal controls out of both renderers.
function label(name: string) {
  return /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(name) ? name : "sha256:" + digest(name);
}

type Source<T> = { state: FileState | "unsafe" | "stale"; rows: Map<string, T> };
async function read<T>(file: string | undefined, parse: (bytes: Buffer) => Map<string, T>): Promise<Source<T>> {
  if (!file) return { state: "unsafe", rows: new Map() };
  const { bytes, state } = await readBoundedBytes(file);
  if (!bytes) return { state, rows: new Map() };
  try {
    const rows = parse(bytes);
    if (rows.has("") || rows.has("__proto__")) throw Error();
    return { state, rows };
  } catch {
    return { state: "malformed", rows: new Map() };
  }
}

function declarations(bytes: Buffer) {
  if (!isUtf8(bytes)) throw Error();
  const doc = parseDocument(bytes.toString(), { logLevel: "error" });
  if (doc.errors.length || doc.warnings.length) throw Error();
  visit(doc, { Pair(_, pair) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string" || pair.key.value === "__proto__") throw Error();
  } });
  const raw = doc.toJS({ maxAliasCount: 0 });
  StackFileSchema.strict().parse(raw);
  // Compare the original declarations, including explicit defaults and profile lists.
  const rows = new Map(Object.entries<StackServer>(raw.servers));
  for (const declaration of rows.values()) digest(declaration);
  return rows;
}

const entrySchema = McpServerEntrySchema.extend({
  type: z.string().optional(), transport: z.string().optional(),
  cwd: z.string().optional(), envFile: z.string().optional(),
  env: z.record(z.string(), z.union([z.string(), z.number(), z.null()])).optional(),
});

// Do not let a rounded literal compare equal to an earlier baseline.
function jsonSource(bytes: Buffer, jsonc = false) {
  const value = parseJsonObject(bytes, { jsonc });
  if (!value) throw Error();
  const text = bytes.toString().replace(/^\uFEFF/, "");
  visitJson(text, {
    onLiteralValue(v, start, length) {
      if (typeof v === "number" && (!Number.isSafeInteger(v) || String(v) !== text.slice(start, start + length))) {
        throw Error();
      }
    },
  }, { allowTrailingComma: jsonc });
  return value;
}

function project(bytes: Buffer) {
  const json = jsonSource(bytes, true);
  if ("mcpServers" in json || !object(json.servers)) throw Error();
  const rows = new Map<string, ObjectMap>();
  for (const [name, entry] of Object.entries(json.servers)) {
    if (!object(entry) || !entrySchema.safeParse(entry).success) throw Error();
    const stdio = "command" in entry;
    if (stdio === ("url" in entry) || !String(stdio ? entry.command : entry.url).trim()) throw Error();
    const kinds = stdio ? ["stdio"] : ["http", "sse"];
    if ([entry.type, entry.transport].some(k => k !== undefined && !kinds.includes(String(k)))) throw Error();
    if (entry.type && entry.transport && entry.type !== entry.transport) throw Error();
    rows.set(name, entry);
  }
  return rows;
}

const absolute = z.string().refine(s => path.isAbsolute(s) && path.resolve(s) === s && !s.includes("\0"));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const record = z.strictObject({
  root: absolute, stack: absolute, target: absolute, name: z.string().min(1), desiredHash: hash, entryHash: hash,
});
type Owner = z.infer<typeof record>;

function owners(bytes: Buffer, root: string) {
  const { records } = z.strictObject({ schemaVersion: z.literal(1), records: z.array(record) }).parse(jsonSource(bytes));
  const rows = new Map<string, Owner>();
  // Validate the entire ledger before probing any recorded path.
  for (const item of records) {
    if (item.root !== root || item.target !== targetFor(root) || !inside(root, item.stack) ||
        item.stack === item.target || rows.has(item.name)) throw Error();
    rows.set(item.name, item);
  }
  return rows;
}

// Inspect metadata only for other stacks in this project. A distinct path
// can still be a second name for the same target file.
async function stackState(file: string, target?: string): Promise<FileState | "unsafe"> {
  const state = await inspect(file);
  if (state !== "present" || !target) return state;
  try {
    const a = await lstat(file, { bigint: true });
    const b = await lstat(target, { bigint: true });
    if (!a.isFile() || !b.isFile() || (a.dev === b.dev && a.ino === b.ino)) return "unsafe";
    return "present";
  } catch {
    return "unreadable";
  }
}

async function readOwnership(file: string | undefined, root: string, target?: string): Promise<Source<Owner>> {
  const source = await read(file, bytes => owners(bytes, root));
  const stacks = new Set([...source.rows.values()].map(item => item.stack));
  for (const stack of stacks) {
    const state = await stackState(stack, target);
    if (state !== "present") return { ...source, state: state === "missing" ? "stale" : "unsafe" };
  }
  return source;
}

type Classification = "new" | "managed" | "unmanaged" | "modified" | "conflicting" | "removable" | "unresolved";
function result(classification: Classification, reason: string, effect: "none" | "change" | "block") {
  return { classification, reason, effect };
}

function compare(stack: string, profile: string | undefined, desired?: StackServer, entry?: ObjectMap, owner?: Owner) {
  const excluded = profile && desired?.profiles && !desired.profiles.includes(profile);
  if (owner) {
    if (!entry) return result("conflicting", "missing-entry", "block");
    if (owner.stack !== stack) return desired
      ? result("conflicting", "another-owner", "block") : result("unmanaged", "another-owner", "none");
    if (digest(entry) !== owner.entryHash) return result("modified", "entry-changed", "block");
    if (!desired) return result("removable", "strict-only", "change");
    if (excluded) return result("managed", "profile-excluded", "none");
    return digest(desired) === owner.desiredHash
      ? result("managed", "unchanged", "none") : result("managed", "propose-update", "change");
  }
  if (!desired) return result("unmanaged", "preserve", "none");
  if (!entry) return excluded ? result("new", "profile-excluded", "none") : result("new", "propose-add", "change");
  // Registry declarations do not identify the installed command. Never resolve them here.
  if ("version" in desired) return result("unresolved", "launch-unknown", "block");
  if (entry.url !== desired.url) return result("conflicting", "different-definition", "block");
  if (desired.env || Object.keys(entry).some(k => k !== "url" && !(k === "type" && entry.type === "http"))) {
    return result("unresolved", "launch-unknown", "block");
  }
  return result("unmanaged", "adoption-required", "block");
}

async function preview(requested: string, file: string, profile?: string) {
  // Resolving first would erase a symlink or missing component before "..".
  const root = requested.split(/[\\/]/).includes("..") ? "" : path.resolve(requested);
  let valid = false;
  try {
    valid = !!requested && !!root && await realpath(root) === root && (await lstat(root)).isDirectory();
  } catch { /* report unsafe input without leaking paths */ }
  const parts = file.split(/[\\/]/);
  const leaf = parts.at(-1);
  const stack = valid && leaf && leaf !== "." && !parts.includes("..") ? path.resolve(root, file) : "";
  const targetPath = targetFor(root);
  const target = await read(valid ? targetPath : undefined, project);
  const existingTarget = target.state === "present" ? targetPath : undefined;
  const state = stack && inside(root, stack) && stack !== targetPath
    ? await stackState(stack, existingTarget) : "unsafe";
  const desired: Source<StackServer> = state === "present"
    ? await read(stack, declarations) : { state, rows: new Map() };
  const key = createHash("sha256").update(root, "utf8").digest("hex");
  const local = path.join(homedir(), ".mcpm", "vscode-ownership", key + ".json");
  const ownership = await readOwnership(valid && !inside(root, local) ? local : undefined, root, existingTarget);
  const blockers = new Set<string>();
  if (!valid) blockers.add("invalid-root");
  if (desired.state !== "present") blockers.add("stack-unresolved");
  if (!["present", "missing"].includes(target.state)) blockers.add("target-unresolved");
  if (!["present", "missing"].includes(ownership.state)) blockers.add("ownership-unresolved");
  const incomplete = blockers.size > 0;
  const names = new Set([...desired.rows.keys(), ...target.rows.keys(), ...ownership.rows.keys()]);
  const entries = [...names].sort().map(name => {
    const row = incomplete ? result("unresolved", "incomplete-input", "block")
      : compare(stack, profile, desired.rows.get(name), target.rows.get(name), ownership.rows.get(name));
    if (row.effect === "block") blockers.add(row.reason);
    return { name: label(name), ...row };
  });
  const complete = !incomplete && !entries.some(e => e.classification === "unresolved");
  const status = blockers.size ? "blocked" : entries.some(e => e.effect === "change") ? "changes" : "clean";
  return { schemaVersion: 1, status, coverage: { complete, stack: desired.state, target: target.state,
    ownership: ownership.state }, blockers: [...blockers], entries };
}

export function registerPreviewVSCodeCommand(program: Command): void {
  program.command("preview-vscode <project-root>")
    .description("Preview stack reconciliation with project .vscode/mcp.json offline (read only)")
    .option("-f, --file <path>", "Stack within the project root", "mcpm.yaml")
    .option("-p, --profile <name>", "Filter additions and updates only")
    .option("--json", "Output a versioned preview")
    .action(async (root: string, options: { file: string; profile?: string; json?: boolean }) => {
      const report = await preview(root, options.file, options.profile);
      stdoutOutput(options.json ? JSON.stringify(report) : [
        `VS Code preview: ${report.status} (coverage ${report.coverage.complete ? "complete" : "incomplete"})`,
        ...report.entries.map(e => `${e.name}: ${e.classification} (${e.reason})`),
        ...report.blockers.map(b => `Blocked: ${b}`),
      ].join("\n"));
      process.exitCode = { clean: 0, blocked: 1, changes: 2 }[report.status];
    });
}
