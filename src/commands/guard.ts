/**
 * `mcpm guard` Commander subcommand group (v0.5.0).
 *
 * Full v0.5.0 surface: demo, enable, disable, status, accept-drift,
 * mute, unmute, pause, cleanup, list-signatures, reset-integrity, run --inner.
 */

import { Command, Option } from "commander";
import type { ClientId } from "../config/paths.js";
import { CLIENT_IDS } from "../config/paths.js";

function isClientId(value: string): value is ClientId {
  return (CLIENT_IDS as readonly string[]).includes(value);
}

/** Drain stdin to a string — `guard inspect` with no file argument. */
async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function registerGuardCommand(program: Command, disconnect?: AbortSignal): void {
  const guard = program
    .command("guard")
    .description("Runtime defense for MCP traffic")
    .action(async () => {
      // Bare `mcpm guard` — print status if any wraps exist, otherwise help
      // (DX review CRITICAL #1.1). Defers to status when there's anything
      // to show, falls back to Commander's help otherwise.
      const { runStatusCommand } = await import("../guard/cli.js");
      await runStatusCommand({ write: (s) => process.stdout.write(s), helpFallback: () => guard.help() });
    });

  guard
    .command("demo")
    .description("Run a synthetic attack-block demo (scenario: prompt-injection)")
    .action(async () => {
      const { runDemo } = await import("../guard/demo/runner.js");
      runDemo("prompt-injection", { write: (s) => process.stdout.write(s) });
    });

  guard
    .command("enable")
    .description("Wrap detected client configs with the inspection relay")
    .option("--client <name>", `limit to one client (${CLIENT_IDS.join(", ")}, codex requires --server)`)
    .option("--server <name>", "limit to one server name")
    .option("--dry-run", "print the planned changes without writing")
    .option(
      "--allow-unguarded",
      "Acknowledge selected entries without a stdio command. Review their transport first. Saving consent by server name across clients is best-effort.",
    )
    .option(
      "--confine [mode]",
      "enroll unwrapped stdio candidates before writing wrappers (macOS Seatbelt, standard | off, bare flag selects standard)",
    )
    .action(
      async (rawOpts: {
        client?: string;
        server?: string;
        dryRun?: boolean;
        allowUnguarded?: boolean;
        confine?: boolean | string;
      }) => {
        if (rawOpts.client === "codex") {
          const { runCodexGuard } = await import("../guard/codex.js");
          return runCodexGuard("enable", rawOpts);
        }
        const { runEnableCommand } = await import("../guard/cli.js");
        const opts = parseClientServer(rawOpts);
        // `--confine` (bare) / `standard` / `true` / `1` → standard; `off` → off;
        // anything else is rejected.
        let confine: "standard" | "off" | undefined;
        if (
          rawOpts.confine === true ||
          rawOpts.confine === "standard" ||
          rawOpts.confine === "true" ||
          rawOpts.confine === "1"
        ) {
          confine = "standard";
        } else if (rawOpts.confine === "off") {
          confine = "off";
        } else if (rawOpts.confine !== undefined) {
          process.stderr.write(
            `mcpm guard enable: invalid --confine value "${String(rawOpts.confine)}" ` +
              `(use \`--confine\`, \`--confine standard\`, or \`--confine off\`).\n`,
          );
          process.exit(1);
        }
        await runEnableCommand({
          ...opts,
          dryRun: rawOpts.dryRun === true,
          allowUnguarded: rawOpts.allowUnguarded === true,
          confine,
          write: (s) => process.stdout.write(s),
        });
      },
    );

  guard
    .command("disable")
    .description("Unwrap detected client configs (restore original entries)")
    .option("--client <name>", `limit to one client (${CLIENT_IDS.join(", ")}, codex requires --server)`)
    .option("--server <name>", "limit to one server name")
    .option("--dry-run", "preview a Codex change without writing")
    .action(async (rawOpts: { client?: string; server?: string; dryRun?: boolean }) => {
      if (rawOpts.client === "codex") {
        const { runCodexGuard } = await import("../guard/codex.js");
        return runCodexGuard("disable", rawOpts);
      }
      if (rawOpts.dryRun) throw new Error("Disable preview requires --client codex --server <name>.");
      const { runDisableCommand } = await import("../guard/cli.js");
      const opts = parseClientServer(rawOpts);
      await runDisableCommand({ ...opts, write: (s) => process.stdout.write(s) });
    });

  guard
    .command("status")
    .description("Show which clients + servers are currently wrapped")
    .addOption(new Option("--client <name>", "inspect Codex user configuration").choices(["codex"]))
    .option("--server <name>", "inspect one entry with --client codex")
    .addOption(new Option("--coverage", "report declarations in one Codex user file (requires --client codex)").conflicts("server"))
    .action(async (opts: { client?: string; server?: string; coverage?: boolean }) => {
      if (opts.client === "codex") {
        const { runCodexGuard, runCodexCoverage } = await import("../guard/codex.js");
        if (opts.coverage) return runCodexCoverage();
        return runCodexGuard("status", opts);
      }
      if (opts.server !== undefined || opts.coverage) throw new Error("Status selection requires --client codex.");
      const { runStatusCommand } = await import("../guard/cli.js");
      await runStatusCommand({ write: (s) => process.stdout.write(s) });
    });

  guard
    .command("accept-drift <server>")
    .description("Re-pin a server's tool schemas after a legitimate upgrade")
    .option("--tool <name>", "scope to a single tool (default: all tools on the server)")
    .option("--new-hash <hash>", "exact sha256:... for the reviewed tool. A stored pin comparison can supply it. Retained session comparisons do not.")
    .option("--remove", "delete the pin entry entirely instead of re-pinning")
    .option("--yes", "confirm the pin change (required to apply, no interactive prompt)")
    .action(async (
      server: string,
      opts: { tool?: string; newHash?: string; remove?: boolean; yes?: boolean },
    ) => {
      // Without --yes, show the proposed change and exit without modifying pins.
      if (opts.yes !== true) {
        const { HASH_REGEX } = await import("../guard/pins.js");
        if (!opts.remove && !HASH_REGEX.test(opts.newHash ?? "")) {
          process.stdout.write(
            "Provide --new-hash sha256:<digest> with 64 lowercase hex digits, or --remove to drop the pin. " +
            "Keep the intended server and --tool scope. Preview again before confirming.\n",
          );
          process.exit(1);
        }
        const target = opts.tool !== undefined ? `tool "${opts.tool}"` : "all tools";
        const verb = opts.remove === true ? "drop the pin entries for" : "re-pin";
        const what = opts.remove === true ? "" : ` to ${opts.newHash}`;
        process.stdout.write(
          `About to ${verb} "${server}" ${target}${what}.\n` +
            `Re-run with --yes to confirm.\n`,
        );
        process.exit(1);
      }
      const { acceptDriftCommand } = await import("../guard/drift.js");
      let changed: boolean;
      try {
        changed = await acceptDriftCommand(server, {
          toolName: opts.tool,
          remove: opts.remove === true,
          newHash: opts.newHash,
        });
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
      const scope = opts.tool !== undefined ? ` tool "${opts.tool}"` : " (all tools)";
      if (!changed) {
        process.stdout.write(
          `mcpm guard accept-drift: no existing pin for ${server}${scope}; ` +
            `nothing to ${opts.remove === true ? "remove" : "re-pin"}.\n`,
        );
      } else {
        const action = opts.remove === true ? "removed" : `re-pinned to ${opts.newHash}`;
        process.stdout.write(`mcpm guard accept-drift: ${server}${scope} ${action}.\n`);
      }
    });

  guard
    .command("mute <signature-id>")
    .description("Ignore a signature for all servers using this policy. New sessions check --for expiry at startup.")
    .option("--for <duration>", "duration: 30s, 5m, 1h, 24h, 7d")
    .action(async (sigId: string, opts: { for?: string }) => {
      // SECURITY F7: refuse unknown signature ids so users don't typo and
      // silently get no mute. Shows valid ids on mismatch.
      const { OWASP_MCP_TOP_10 } = await import("../guard/signatures.js");
      const validIds = new Set(OWASP_MCP_TOP_10.map((s) => s.id));
      if (!validIds.has(sigId)) {
        process.stderr.write(
          `Unknown signature id "${sigId}". Valid ids:\n` +
            OWASP_MCP_TOP_10.map((s) => `  ${s.id}`).join("\n") +
            "\n",
        );
        process.exit(1);
      }
      const { updatePolicy, setOverride, parseDuration, isoOffsetFromNow } = await import(
        "../guard/policy.js"
      );
      let expiresAt: string | undefined;
      try {
        expiresAt = opts.for !== undefined ? isoOffsetFromNow(parseDuration(opts.for)) : undefined;
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
      await updatePolicy((policy) => setOverride(policy, sigId, "ignore", expiresAt));
      const window = expiresAt !== undefined ? ` starting before ${expiresAt}` : "";
      process.stdout.write(
        `mcpm guard mute: "${sigId}" muted for all servers using this policy in new sessions${window}. ` +
        "Restart wrapped servers to load changes or resume after expiry.\n",
      );
    });

  guard
    .command("unmute <signature-id>")
    .description("Remove the signature override for all servers using this policy. Restart wrapped servers to apply.")
    .action(async (sigId: string) => {
      const { updatePolicy, removeOverride } = await import("../guard/policy.js");
      let removed = false;
      await updatePolicy((policy) => {
        const next = removeOverride(policy, sigId);
        removed = next !== policy;
        return next;
      });
      if (!removed) {
        process.stdout.write(`mcpm guard unmute: no override found for "${sigId}". Check the signature ID.\n`);
        return;
      }
      process.stdout.write(`mcpm guard unmute: "${sigId}" override removed for all servers using this policy. Restart wrapped servers to apply.\n`);
    });

  guard
    .command("pause")
    .description("Pause inspection for new sessions only. Restart wrapped servers to pick up changes.")
    .addOption(
      new Option("--for <duration>", "duration: 30s, 5m, 1h, 24h, 7d (default: 10m)").conflicts(
        "off",
      ),
    )
    .option("--off", "clear the pause for new sessions")
    .action(async (opts: { for?: string; off?: boolean }) => {
      const { updatePolicy, setPausedUntil, parseDuration, isoOffsetFromNow } =
        await import("../guard/policy.js");
      if (opts.off === true) {
        await updatePolicy((policy) => setPausedUntil(policy, null));
        process.stdout.write("mcpm guard pause: cleared for new sessions. Restart paused servers to resume inspection.\n");
        return;
      }
      const ms = parseDuration(opts.for ?? "10m");
      const until = isoOffsetFromNow(ms);
      await updatePolicy((policy) => setPausedUntil(policy, until));
      process.stdout.write(
        `mcpm guard pause: new sessions started before ${until} skip inspection for their lifetime. ` +
        "Running sessions are unchanged. Restart paused servers after expiry or --off to resume inspection.\n",
      );
    });

  guard
    .command("cleanup")
    .description("Preview tool pins for servers absent from client configs. Handshake pins are preserved.")
    .option("--yes", "prune the orphaned tool pins instead of previewing them")
    .action(async (opts: { yes?: boolean }) => {
      const { runCleanupCommand } = await import("../guard/cli.js");
      // process.exitCode (not process.exit): stdout may be a pipe, and exiting
      // would truncate what is still buffered. A refusal exits 1 (#118).
      process.exitCode = await runCleanupCommand({
        apply: opts.yes === true,
        write: (s) => process.stdout.write(s),
      });
    });

  guard
    .command("inspect [file]")
    .description(
      "Inspect MCP JSON-RPC frame(s) against the signature catalog, offline " +
        "(reads stdin when no file; accepts one frame or NDJSON)",
    )
    .option("--json", "emit NDJSON verdicts — one line per input frame, in input order")
    .action(async (file: string | undefined, opts: { json?: boolean }) => {
      const { runInspectCommand } = await import("../guard/inspect-cli.js");
      let source: string;
      if (file !== undefined && file !== "-") {
        try {
          const { readFile } = await import("node:fs/promises");
          source = await readFile(file, "utf8");
        } catch (err) {
          process.stderr.write(
            `mcpm guard inspect: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
          process.exitCode = 1;
          return;
        }
      } else if (file === undefined && process.stdin.isTTY === true) {
        // No file and nothing piped: reading stdin here would just hang with no
        // output, which reads as a broken command. Say what to do instead.
        // `-` remains the explicit opt-in for interactive/piped stdin.
        process.stderr.write(
          "mcpm guard inspect: no input — pass a file, pipe NDJSON, or use `-` to read stdin interactively.\n" +
            "  mcpm guard inspect frames.ndjson\n" +
            "  cat frames.ndjson | mcpm guard inspect --json\n",
        );
        process.exitCode = 1;
        return;
      } else {
        source = await readAllStdin();
      }
      const result = runInspectCommand({
        source,
        json: opts.json === true,
        write: (s) => process.stdout.write(s),
      });
      // Exit status, so this is usable as a CI gate over captured traffic:
      //   2 = something would be blocked
      //   1 = something would warn, or a frame could not be parsed or inspected
      //   0 = every frame passed
      // Set exitCode rather than calling process.exit(): stdout is a pipe for
      // any harness consuming --json, and process.exit() would truncate
      // unflushed verdict lines (silently losing cases).
      if (result.action === "block") process.exitCode = 2;
      else if (result.action === "warn" || result.errors > 0) process.exitCode = 1;
    });

  guard
    .command("list-signatures")
    .description("Show installed signatures (OWASP MCP Top 10 coverage)")
    .option("--json", "emit machine-readable JSON")
    .action(async (opts: { json?: boolean }) => {
      const { OWASP_MCP_TOP_10 } = await import("../guard/signatures.js");
      const { owaspPinFor } = await import("../guard/owasp.js");
      if (opts.json === true) {
        process.stdout.write(JSON.stringify(OWASP_MCP_TOP_10.map((s) => ({
          id: s.id,
          category: s.category,
          severity: s.severity,
          target: s.target,
          description: s.description,
          owasp: owaspPinFor(s.id),
        })), null, 2) + "\n");
        return;
      }
      process.stdout.write(`mcpm guard signatures (vendored, ${OWASP_MCP_TOP_10.length} total):\n\n`);
      for (const s of OWASP_MCP_TOP_10) {
        const pin = owaspPinFor(s.id);
        const owaspLabel = pin.status === "pinned" ? `${pin.id} @ ${pin.ref.slice(0, 8)}` : `${pin.status} @ ${pin.ref.slice(0, 8)}`;
        process.stdout.write(`  ${s.id}\n`);
        process.stdout.write(`    category : ${s.category}\n`);
        process.stdout.write(`    severity : ${s.severity}\n`);
        process.stdout.write(`    target   : ${s.target}\n`);
        process.stdout.write(`    owasp    : ${owaspLabel}\n`);
        process.stdout.write(`    details  : ${s.description}\n\n`);
      }
    });

  guard
    .command("doctor-confine")
    .description("Report OS confinement backend availability + enrolled servers")
    .option("--json", "emit machine-readable JSON")
    .action(async (opts: { json?: boolean }) => {
      const { runDoctorConfineCommand } = await import("../guard/cli.js");
      await runDoctorConfineCommand({
        json: opts.json === true,
        write: (s) => process.stdout.write(s),
      });
    });

  guard
    .command("reset-integrity")
    .description("Regenerate the pins.json or guard-policy.yaml integrity sidecar")
    .option("--policy", "reset the guard-policy.yaml sidecar instead of pins.json")
    .option("--yes", "required to reset after reviewing the file")
    .action(async (opts: { policy?: boolean; yes?: boolean }) => {
      const target = opts.policy === true ? "~/.mcpm/guard-policy.yaml" : "~/.mcpm/pins.json";
      if (opts.yes !== true) {
        process.stdout.write(
          `WARNING: This command trusts whatever is currently in ${target}.\n` +
            `If the file was modified by an untrusted process, this will bypass\n` +
            `${opts.policy === true ? "policy" : "drift"} enforcement. Review the file first:\n\n` +
            `  cat ${target}\n\n` +
            `Then re-run with --yes to confirm.\n`,
        );
        process.exit(1);
      }
      if (opts.policy === true) {
        const { resetPolicyIntegrity } = await import("../guard/policy.js");
        const did = await resetPolicyIntegrity();
        process.stdout.write(
          did
            ? "mcpm guard reset-integrity: guard-policy.yaml.integrity refreshed.\n"
            : "mcpm guard reset-integrity: no guard-policy.yaml found — nothing to refresh.\n",
        );
      } else {
        const { resetIntegrity } = await import("../guard/pins.js");
        const did = await resetIntegrity();
        process.stdout.write(
          did
            ? "mcpm guard reset-integrity: pins.json.integrity refreshed.\n"
            : "mcpm guard reset-integrity: no pins.json found — nothing to refresh.\n",
        );
      }
    });

  guard
    .command("run")
    .description("Internal: relay entry point invoked by wrapped configs (semver-exempt)")
    .option("--inner", "required marker; this command is not for direct user use")
    .option("--server-name <name>", "server name (set by enable)")
    .option("--declared-env-json <json>", "JSON array of declared env key names (set by enable)")
    .option("--declared-env <csv>", "legacy comma-separated declared env key names")
    .option("--codex-home <path>", "recheck the Codex user file and local policy before launch")
    .option("--orig-hash <hex>", "integrity hash of the original entry (set by enable)")
    .option("--confine-profile-hash <hex>", "F1: content hash of the confine profile (set by enable)")
    .option("--confine-required", "F1: fail closed if this server cannot be confined (set by enable)")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(
      async (
        opts: {
          inner?: boolean;
          serverName?: string;
          declaredEnvJson?: string;
          declaredEnv?: string;
          origHash?: string;
          codexHome?: string;
          confineProfileHash?: string;
          confineRequired?: boolean;
        },
        cmd: Command,
      ) => {
        // SECURITY F6: refuse direct user invocation without the --inner marker.
        if (opts.inner !== true) {
          process.stderr.write(
            "mcpm guard run: --inner flag required (internal command, do not invoke directly).\n",
          );
          process.exit(1);
        }
        // SECURITY F1: Commander already consumed --server-name; pull from `opts`.
        // cmd.args contains everything after `--` (the wrapped server's command + args).
        if (typeof opts.serverName !== "string" || opts.serverName.length === 0) {
          process.stderr.write("mcpm guard run --inner: missing --server-name <name>.\n");
          process.exit(1);
        }
        const [command, ...args] = cmd.args;
        if (!command) {
          process.stderr.write("mcpm guard run --inner: missing -- <command>.\n");
          process.exit(1);
        }
        // Issue #20: declared env key names are embedded in the wrap marker by
        // `enable`; run-inner uses them to forward ONLY a safe baseline + the
        // server's declared vars to the wrapped child (not the relay's full env).
        // New wrappers use JSON so a key containing a comma remains one key.
        // Legacy CSV is accepted separately and remains bound by --orig-hash.
        if (opts.declaredEnvJson !== undefined && opts.declaredEnv !== undefined) {
          process.stderr.write(
            "mcpm guard run --inner: conflicting declared environment markers.\n",
          );
          process.exit(1);
        }
        let declaredEnvKeys: string[];
        if (opts.declaredEnvJson !== undefined) {
          const { parseDeclaredEnvJson } = await import("../guard/wrap.js");
          const parsed = parseDeclaredEnvJson(opts.declaredEnvJson);
          if (parsed === null) {
            process.stderr.write(
              "mcpm guard run --inner: malformed --declared-env-json marker.\n",
            );
            process.exit(1);
          }
          declaredEnvKeys = parsed;
        } else {
          declaredEnvKeys =
            typeof opts.declaredEnv === "string" && opts.declaredEnv.length > 0
              ? opts.declaredEnv.split(",")
              : [];
        }
        if (opts.codexHome !== undefined) {
          const { verifyCodexLaunch } = await import("../guard/codex.js");
          if (!await verifyCodexLaunch(opts.codexHome, opts.serverName)) {
            process.stderr.write("mcpm guard run: Codex launch or managed policy unverified. Refusing to start.\n");
            process.exitCode = 1;
            return;
          }
        }
        const { runInner } = await import("../guard/run-inner.js");
        const code = await runInner({
          disconnect,
          serverName: opts.serverName,
          command,
          args,
          declaredEnvKeys,
          codexHome: opts.codexHome,
          // Issue #29: forward the marker's --orig-hash so run-inner can verify
          // wrap-marker integrity at spawn (previously parsed here but dropped).
          origHash: opts.origHash,
          // F1: forward the confine marker tokens so run-inner can run the spawn
          // decision table (registered .option()s keep them OUT of cmd.args).
          confineProfileHash: opts.confineProfileHash,
          confineRequired: opts.confineRequired === true,
        });
        process.exit(code);
      },
    );
}

function parseClientServer(rawOpts: { client?: string; server?: string }): {
  client?: ClientId;
  server?: string;
} {
  const out: { client?: ClientId; server?: string } = {};
  if (rawOpts.client !== undefined) {
    if (!isClientId(rawOpts.client)) {
      throw new Error(
        `Unknown client "${rawOpts.client}". Must be one of: ${CLIENT_IDS.join(", ")}`,
      );
    }
    out.client = rawOpts.client;
  }
  if (rawOpts.server !== undefined) out.server = rawOpts.server;
  return out;
}
