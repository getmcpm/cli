/**
 * `mcpm export` command handler.
 *
 * Reads installed MCP servers across all detected clients and produces
 * an mcpm.yaml stack file. Deduplicates by server name (first-seen-wins).
 * Env var keys are exported without values; secret status is inferred
 * from common naming patterns (TOKEN, KEY, SECRET, PASSWORD).
 *
 * Exports:
 * - handleExport()           — injectable handler for testing
 * - registerExportCommand()  — Commander registration
 */

import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { CLIENT_IDS, type ClientId } from "../config/paths.js";
import { isEnoent } from "../utils/fs.js";
import type { ConfigAdapter, McpServerEntry } from "../config/adapters/index.js";
import type { StackFile, StackEnvVar } from "../stack/schema.js";
import { MAX_MANIFEST_BYTES, MAX_MANIFEST_SERVERS } from "../stack/limits.js";
import { serializeYaml, StackFileSchema } from "../stack/schema.js";
import { sanitizeForTerminal } from "../guard/sanitize.js";
import { DEFAULT_MIN_RELEASE_AGE_HOURS } from "../scanner/cooldown.js";

// ---------------------------------------------------------------------------
// Secret inference
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  /TOKEN/i,
  /KEY/i,
  /SECRET/i,
  /PASSWORD/i,
  /CREDENTIAL/i,
  /AUTH/i,
];

function inferSecret(envName: string): boolean {
  return SECRET_PATTERNS.some((p) => p.test(envName));
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExportOptions {
  output?: string;
}

export interface ExportDeps {
  detectClients: () => Promise<ClientId[]>;
  getAdapter: (clientId: ClientId) => Pick<ConfigAdapter, "read">;
  getPath: (clientId: ClientId) => string;
  writeFile: (path: string, content: string) => Promise<void>;
  output: (text: string) => void;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Core handler for `mcpm export`.
 *
 * Reads installed servers across all detected clients, deduplicates by name
 * (first-seen-wins by client detection order), and produces mcpm.yaml.
 */
export async function handleExport(
  options: ExportOptions,
  deps: ExportDeps
): Promise<void> {
  const { detectClients, getAdapter, getPath, writeFile, output } = deps;

  const clients = await detectClients();
  const seen = new Set<string>();
  // #65: Object.create(null), not a literal — see base.ts's read(). `name` is
  // config-supplied, and plain assignment of `__proto__` sets this object's
  // prototype instead of adding a key, so the server disappeared from the
  // stack file the user then keeps as their declaration of record. Silently:
  // it is well-formed, so nothing reports it.
  const servers: Record<string, { entry: McpServerEntry }> = {};
  // #59: an entry read() dropped for failing shape validation is silently
  // ABSENT from the export — and the user keeps the result as their declared
  // stack. Name them on stderr so the file is never mistaken for complete
  // (stderr, not `output`: with no --output the YAML itself goes to stdout).
  const unreadable: string[] = [];
  // #65: `__proto__` is the ONE name this format cannot round-trip, so this is
  // a flag, not a list. Kept separate from `unreadable` — those entries are
  // malformed, this one is perfectly valid and the client launches it; only
  // mcpm.yaml can't name it. No sanitizeForTerminal: the only value that can
  // reach the message is that compile-time constant, not the config's string.
  let sawProtoName = false;

  for (const clientId of clients) {
    try {
      const adapter = getAdapter(clientId);
      const configPath = getPath(clientId);
      const installed = await adapter.read(configPath, (name) => {
        if (!unreadable.includes(name)) unreadable.push(name);
      });

      for (const [name, entry] of Object.entries(installed)) {
        if (name === "__proto__") {
          // #65: read() now surfaces this entry (it used to vanish into the
          // accumulator's prototype), but mcpm.yaml cannot carry it: the stack
          // schema's `z.record` DROPS the key `__proto__` on parse — measured,
          // and only that name; `constructor`/`prototype`/`toString` survive.
          // Emitting it would write a file that reads back one server short,
          // so `up` would install part of a stack it called complete. Name it
          // instead. The client still runs the server; renaming it in the
          // client config is the fix, and only the user can make that call.
          sawProtoName = true;
          // Record it as CONTRIBUTED even though it is not exported. The
          // `omitted` filter below reads `seen` to decide whether a name that
          // one client reported as malformed was supplied intact by another —
          // without this, a client holding a malformed copy makes export ALSO
          // print "could not be read", which is false, and is the exact false
          // statement the #59 paragraph below was written to prevent for every
          // other name. The reason this entry is missing is stated once, by
          // the message below, and it is not "malformed".
          seen.add(name);
          continue;
        }
        if (seen.has(name)) continue;
        seen.add(name);
        servers[name] = { entry: { ...entry } };
      }
    } catch {
      process.stderr.write(
        `mcpm: ${clientId} config could not be read; this export may be incomplete. ` +
          `Run \`mcpm doctor\` for details.\n`
      );
    }
  }

  // A name is only ABSENT from the export if no client contributed a readable
  // entry for it — another client holding a well-formed copy makes the export
  // complete, and saying otherwise is its own false statement (caught by
  // dogfooding: cursor's good copy of a claude-desktop-malformed server).
  // `name in servers` walks the PROTOTYPE CHAIN, so an entry named `toString`
  // / `constructor` / `valueOf` read as already-exported and vanished from both
  // the warning and the file. Server names are arbitrary JSON keys. `seen` is
  // the Set of names actually contributed, and has no such members.
  const omitted = unreadable.filter((name) => !seen.has(name));
  if (omitted.length > 0) {
    process.stderr.write(
      `mcpm: ${omitted.length} server ${omitted.length === 1 ? "entry" : "entries"} ` +
        `could not be read and ${omitted.length === 1 ? "is" : "are"} NOT in this export: ` +
        `${omitted.map((n) => sanitizeForTerminal(n)).join(", ")}. ` +
        `Run \`mcpm doctor\` for details.\n`
    );
  }

  if (sawProtoName) {
    process.stderr.write(
      `mcpm: the server named "__proto__" is NOT in this export — mcpm.yaml ` +
        `cannot represent that name. Rename it in the client config to include it.\n`
    );
  }

  const yaml = serializeExport(servers);
  if (yaml === null) throw new Error("Cannot export stack: invalid declarations or manifest limits exceeded.");

  if (options.output) {
    await writeFile(options.output, yaml);
    output(`Exported ${Object.keys(servers).length} servers to ${options.output}`);
  } else {
    // stdoutOutput adds its own newline. Keep redirected YAML within the same byte limit.
    output(yaml.replace(/\n$/, ""));
  }
}

type ExportSource = {
  client: ClientId;
  status: "absent" | "readable" | "unreadable";
  omitted: Array<{ name: string; reason: "malformed-entry" | "unrepresentable-entry" }>;
};

async function exportPreflight({ getPath, getAdapter }: Pick<ExportDeps, "getPath" | "getAdapter">) {
  const definitions = new Map<string, Array<{ client: ClientId; entry: McpServerEntry }>>();
  const sources: ExportSource[] = [];

  for (const client of CLIENT_IDS) {
    const path = getPath(client);
    const source: ExportSource = { client, status: "unreadable", omitted: [] };
    sources.push(source);
    try {
      if (!(await lstat(path)).isFile()) continue;
    } catch (err) {
      if (isEnoent(err)) source.status = "absent";
      continue;
    }

    let entries: Record<string, McpServerEntry>;
    try {
      entries = await getAdapter(client).read(path, (name) => {
        source.omitted.push({ name, reason: "malformed-entry" });
      }, { requireExisting: true });
    } catch {
      continue;
    }
    source.status = "readable";

    for (const name of Object.keys(entries)) {
      const entry = entries[name];
      const group = definitions.get(name) ?? [];
      group.push({ client, entry });
      definitions.set(name, group);

      const stack = StackFileSchema.safeParse({
        version: "1",
        servers: { [name]: projectServer(entry) },
      });
      if (!stack.success || !Object.hasOwn(stack.data.servers, name)) {
        source.omitted.push({ name, reason: "unrepresentable-entry" });
      }
    }
    source.omitted.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  }

  const duplicates = [...definitions]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .flatMap(([name, group]) => {
      if (group.length < 2) return [];
      const fields = new Set(group.flatMap(({ entry }) => Object.keys(entry)));
      const fieldValue = (entry: McpServerEntry, field: string) =>
        Object.hasOwn(entry, field) ? (entry as Record<string, unknown>)[field] : undefined;
      const first = group[0].entry;
      const differingFields = [...fields].sort().filter((field) =>
        group.some(({ entry }) =>
          !isDeepStrictEqual(fieldValue(first, field), fieldValue(entry, field))
        )
      );
      return [{
        name,
        clients: group.map(({ client }) => client),
        status: differingFields.length ? "conflicting" : "equivalent",
        differingFields,
      }];
    });

  const sourcesReady = sources.every(({ status, omitted }) => status !== "unreadable" && omitted.length === 0)
    && duplicates.every(({ status }) => status === "equivalent");
  const invalidStack = sourcesReady && serializeExport(
    Object.fromEntries([...definitions].map(([name, group]) => [name, group[0]]))
  ) === null;
  return {
    schemaVersion: 1,
    ready: sourcesReady && !invalidStack,
    ...(invalidStack ? { stackError: "unrepresentable-stack" } : {}),
    sources,
    duplicates,
  };
}

// ---------------------------------------------------------------------------
// Stack file builder
// ---------------------------------------------------------------------------

function serializeExport(servers: Record<string, { entry: McpServerEntry }>): string | null {
  if (Object.keys(servers).length > MAX_MANIFEST_SERVERS) return null;
  const stack = buildStackFile(servers);
  if (!StackFileSchema.safeParse(stack).success) return null;
  const yaml = serializeYaml(stack);
  return Buffer.byteLength(yaml) <= MAX_MANIFEST_BYTES ? yaml : null;
}

function buildStackFile(
  servers: Record<string, { entry: McpServerEntry }>
): StackFile {
  // #65: Object.create(null) like every other name-keyed accumulator here.
  // handleExport filters `__proto__` before this runs, so no test can currently
  // distinguish this from a literal — kept anyway because the correct form
  // costs one word, and a literal here would silently ABSORB the name if the
  // filter above were ever removed, turning a loud bug into an invisible one.
  // That is not hypothetical: it is the third instance of this exact swallow in
  // this codebase (read(), the dedupe map above, and here).
  const stackServers: StackFile["servers"] = Object.create(null);

  for (const [name, { entry }] of Object.entries(servers)) {
    stackServers[name] = projectServer(entry);
  }

  return {
    version: "1",
    // F4 curated default: 24h release cooldown for newly generated stacks. NOTE: arming
    // minReleaseAgeHours also fail-closes `up` on servers with NO publish timestamp
    // (deliberate — see cooldown.ts split semantics); the policy reason names the fix.
    policy: {
      blockOnScoreDrop: false,
      minReleaseAgeHours: DEFAULT_MIN_RELEASE_AGE_HOURS,
    },
    servers: stackServers,
  };
}

function projectServer(entry: McpServerEntry): StackFile["servers"][string] {
  const env = entry.env ? { env: buildEnvDeclarations(entry.env) } : {};
  return entry.url ? { url: entry.url, ...env } : { version: "latest", ...env };
}

function buildEnvDeclarations(
  env: Record<string, string>
): Record<string, StackEnvVar> {
  const declarations: Record<string, StackEnvVar> = {};

  for (const key of Object.keys(env)) {
    declarations[key] = {
      required: true,
      secret: inferSecret(key),
    };
  }

  return declarations;
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

import { Command } from "commander";
import { writeFile as fsWriteFile } from "fs/promises";
import { detectInstalledClients } from "../config/detector.js";
import { getConfigPath } from "../config/paths.js";
import { getAdapter as getAdapterDefault } from "../config/index.js";
import { stdoutOutput } from "../utils/output.js";

export function registerExportCommand(program: Command): void {
  program
    .command("export")
    .description("Export installed MCP servers as an mcpm.yaml stack file")
    .option("-o, --output <file>", "write to file instead of stdout")
    .option("--preflight", "report client coverage and duplicate definitions as JSON without writing a stack")
    .action(async (opts: { output?: string; preflight?: boolean }) => {
      const chalk = (await import("chalk")).default;
      const fail = (message: string) => {
        console.error(chalk.red(message));
        process.exit(1);
      };
      try {
        if (opts.preflight) {
          if (opts.output !== undefined) throw new Error("--preflight cannot be combined with --output");
          const report = await exportPreflight({ getAdapter: getAdapterDefault, getPath: getConfigPath });
          // CI requires the whole report. Even a closed pipe means the report
          // could not be delivered, unlike ordinary human-facing CLI output.
          process.stdout.write(JSON.stringify(report, null, 2) + "\n", (err) => {
            if (err) fail("Could not write export preflight report.");
          });
          return;
        }
        await handleExport(
          { output: opts.output },
          {
            detectClients: detectInstalledClients,
            getAdapter: getAdapterDefault,
            getPath: getConfigPath,
            writeFile: (path, content) =>
              fsWriteFile(path, content, { encoding: "utf-8", mode: 0o600 }),
            output: stdoutOutput,
          }
        );
      } catch (err) {
        fail((err as Error).message);
      }
    });
}
