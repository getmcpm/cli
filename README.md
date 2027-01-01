<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/getmcpm/cli/d01c9dbbc664928bb09fd18ab1fb448036e01a9e/assets/banner-dark.svg">
    <img alt="" src="https://raw.githubusercontent.com/getmcpm/cli/d01c9dbbc664928bb09fd18ab1fb448036e01a9e/assets/banner-light.svg" width="480">
  </picture>
</p>

# mcpm — MCP security guard and package manager

**Assess MCP servers before installing, verify supply-chain records, and inspect
wrapped stdio traffic for known attack patterns on your machine.** mcpm combines
client configuration, trust evidence, tool-definition drift detection and an
opt-in macOS confinement profile in one CLI.

**[Try the Guard replay in your browser](https://getmcpm.github.io/guard-playground/replay/)**
with no install. Step through captured runs to see Guard warn on a tool
description edit and block an added optional input, including after a restart.

[![npm version](https://img.shields.io/npm/v/@getmcpm/cli)](https://www.npmjs.com/package/@getmcpm/cli)
[![license](https://img.shields.io/github/license/getmcpm/cli)](./LICENSE)
[![tests](https://img.shields.io/github/actions/workflow/status/getmcpm/cli/ci.yml?label=tests)](https://github.com/getmcpm/cli/actions)

![Terminal recording of the mcpm v0.55.0 prompt-injection demo](https://raw.githubusercontent.com/getmcpm/cli/d01c9dbbc664928bb09fd18ab1fb448036e01a9e/assets/demo.gif)

The recording shows selected output from `mcpm guard demo` in
`@getmcpm/cli@0.55.0`. The synthetic `echo-bot` returns a poisoned tool
response and the demo prints `✗ BLOCKED by mcpm-guard`.

The default assessment and guard path is deterministic and local: no account,
model subscription, mcpm backend or telemetry. Registry resolution and package
record checks contact the public MCP registry and npm; server launchers may
fetch packages independently. An external scanner runs only if you explicitly
name an already-installed executable.

Use the [hosted Guard inspector](https://getmcpm.github.io/guard-playground/)
to check individual MCP messages with stateless signatures.

Visit the [project homepage](https://mcpm.m1ngshum.com/), or
[preview and deploy it locally](website/README.md).

## Quick start

Install **`@getmcpm/cli`** for the `mcpm` command. The Homebrew `mcpm` formula
belongs to a different project. See [other install methods](docs/DISTRIBUTION.md).

Requires **Node.js `^24.15.0 || >=26.0.0`** (Node 24.15.0 through 24.x, or
Node 26.0.0 and later).

```bash
npm install -g @getmcpm/cli
mcpm guard demo
```

The installed demo runs a built-in prompt-injection fixture in process.
To evaluate a server from the public registry, start with:

```bash
mcpm search filesystem
mcpm info io.github.domdomegg/filesystem-mcp
mcpm why io.github.domdomegg/filesystem-mcp
mcpm install io.github.domdomegg/filesystem-mcp
```

Search shows registry lifecycle status. `mcpm info` displays registry
metadata. Use `mcpm why` for the trust score and its breakdown.
Review the findings and checks that did not run before accepting an installation.
The install command writes client configuration; it does not automatically enroll
the server in runtime protection. Registry names and available versions can change.

```bash
mcpm guard enable --dry-run
mcpm guard enable
# Restart the affected MCP server in your client to load the wrapper.
mcpm guard status
```

Use `--client <name>` or `--server <name>` to narrow enrollment. Status reports
recognized wrappers in client configuration. It does not show pin state or
prove your client loaded that configuration.

Codex requires an explicit user-level [stdio selection](docs/GUARD.md#codex-user-stdio).
On macOS or Linux with a signed-out, file-based setup, preview one existing entry with
`mcpm guard enable --client codex --server <name> --dry-run`.
Keep both selectors for single-server status and disable. To review all declarations
in the selected user file, run [`mcpm guard status --client codex --coverage`](docs/GUARD.md#codex-guard-coverage).
For Codex, Guard rejects mixed
transports, `--allow-unguarded` and `--confine`.
Bulk enable, disable and status skip Codex. Cleanup reads names to preserve
pins. Stop if policy cannot be verified.

The relay supports **stdio only**. For the six auto-detected clients,
Guard leaves URL-only entries unwrapped.
If an entry has both a `command` and a `url`, Guard can wrap the command
while keeping the URL. Direct HTTP traffic stays outside the relay even
when status shows a wrapper. `--allow-unguarded` acknowledges this limitation.
[Saved consent](docs/GUARD.md#mcpm-guard-enable----allow-unguarded)
applies by server name across clients.

**Warnings forward the original traffic. Blocks drop the frame.**
The relay returns a JSON-RPC error when the frame has a reply ID. Blocked
notifications receive no response.
Optional `guard enable --confine` adds bounded macOS process restrictions;
network-enabled launchers can still send accessible data, including configured
credentials. See [guard coverage and confinement](docs/GUARD.md).

## What it does

| Task | Evidence or behavior |
| --- | --- |
| Assess before installation | Metadata patterns for secrets, injection and suspicious package/schema shapes, with score components and unrun checks |
| Lock and verify | Package-version records, integrity and applicable Sigstore build-identity baselines; client-free CI verification |
| Guard MCP traffic | Explicit stdio wrapping, field-scoped patterns, first-observation tool pins, drift checks and policy-controlled actions |
| Manage client configuration | Detect, install, import, enable/disable and compare definitions across six client adapters |
| Inventory project exposure | Read-only `scope` metadata: Claude Code (default) and VS Code/Copilot source/instruction candidates, plus fixed Codex TOML sources |
| Review local artifact changes | Experimental archive-only skill/plugin snapshot comparison with byte/declaration coverage and unknown host state |

Built-in metadata checks do not execute the server or audit its source.
An external scanner can launch the server even during `mcpm why` or a stack
preview. Unset `MCPM_EXTERNAL_SCANNER` before running the CLI or starting
`mcpm serve` if external execution is outside scope. A complete inventory does not
establish active selection. A matching lock does not establish safe behavior.

## Security boundaries and evidence

A trust score is a signal about available evidence, **not a safety probability**.
Search listing is not publisher verification. Current assessment commands do not
run health checks; an unavailable external scanner does not earn a clean pass.
See [score math, scanner protocol and safety floors](docs/TRUST.md).

Tool pins use **trust on first observation (TOFU)** at runtime, not approval at
install. Initial malicious definitions can become the baseline. Field-level
comparison warns on description-only changes and blocks schema/annotation changes;
unannounced same-session changes and older coarse pins can also block.
Pattern findings can independently block. Review the actual upgrade before
accepting drift; do not automatically re-pin merely to clear a refusal.

From a development checkout, [replay a tool change locally](docs/GUARD.md#replay-tool-changes-locally).
The offline viewer shows Guard forwarding a wording change with a warning
and blocking a new optional input, including after a restart.
`mcpm guard demo` runs a separate prompt-injection example.

The guard inspects supported JSON-RPC carriers, not every action a server takes.
Unknown embedded request shapes produce coverage warnings; binary media, external
schema references and fetched archives are outside complete inspection. Retrieved
resource/prompt text has warn-and-forward limits. A response block cannot undo
server-side effects that already happened. See the
[carrier matrix](docs/GUARD.md#protocol-and-carrier-coverage) and
[signature catalog](docs/SIGNATURES.md).

Confinement is opt-in and macOS-only. Its standard profile denies selected secret
paths and restricts writes, with launcher-dependent network access. It is not
general exfiltration prevention or an agent-wide sandbox. Backend absence can
produce an explicit unconfined launch for non-required enrollment; required and
integrity failures have separate refusal rules. See the
[precise confinement conditions](docs/GUARD.md#os-confinement---confine).

Sigstore verification authenticates **build identity**, not safe code. Integrity
checks compare published package records; mcpm does not intercept the bytes a
package manager downloads at server launch. Unkeyed local integrity sidecars
detect corruption but cannot authenticate against a same-user writer who can
rewrite both files.

The public [mcp-guardbench](https://github.com/getmcpm/mcp-guardbench) contains
versioned results and known misses measured through published `guard inspect`
binaries. Those stateless runtime results do not measure install-time detection
prevalence or promise coverage of unseen attacks. The
[v0.54.0 release record](docs/RELEASE-2026-11-14-v0.54.0.md) retains the
published artifact, compatibility and synchronized companion evidence.

## Common workflows

| Goal | Start here |
| --- | --- |
| Explain one candidate | `mcpm why <name>` |
| Review installed configuration and findings | `mcpm list`, `mcpm doctor`, `mcpm audit` ([coverage report](docs/AUDIT-REPORT.md): `--report-json`) |
| Find available updates | `mcpm outdated` |
| Compare clients | `mcpm sync --check` |
| Start a project stack | `mcpm init`, edit `mcpm.yaml`, then `mcpm lock` |
| Check an existing lock and install a reviewed stack | `mcpm verify && mcpm up --frozen` |
| Check a committed lock in CI | `mcpm verify --json` |
| Inspect captured MCP frames without a server | `mcpm guard inspect frames.ndjson --json` |
| Inventory a project | `mcpm scope /path/to/project --json` |
| [Preview a stack against VS Code project settings](docs/PROJECT-SCOPE.md#vs-code-reconciliation-preview) | `mcpm preview-vscode /path/to/project --json` |
| Inventory fixed VS Code/Copilot sources | `mcpm scope /path/to/project --client vscode --json` |
| Inventory fixed Codex TOML sources | `mcpm scope /path/to/project --client codex --json` |
| Compare local skill snapshots | `mcpm review-artifacts before.tar after.tar --profile agent-skills-2026-11-06 --json` |

`init` scaffolds an empty stack; it does not install curated starter packs. To
check client coverage and duplicates before sharing an existing setup, run
`mcpm export --preflight` and inspect the report. Treat `mcpm export` as a
draft. A nonempty `url` takes precedence even when the entry also has a
`command`. Otherwise export writes `version: latest`. It omits launch
commands and arguments in both cases. Review names, versions, URLs and
environment declarations before locking the stack.
Locks distinguish MCP publication versions from actual package versions;
OCI tags remain mutable. See [stack examples and the command index](docs/USAGE.md)
and use `mcpm <command> --help` for flags.

For CI, use the [verification Action](.github/actions/mcpm-verify/README.md).
Pin its source and executed CLI version separately. Verification checks lock
coverage as well as applicable integrity/provenance baselines; unknown or
unenforceable coverage must remain visible. `audit --sarif` checks the mcpm
store and prints plain text with exit 0 if it is empty. Validate the SARIF
report before uploading it to GitHub. A failed lookup can yield zero SARIF
findings and exit 1. Check coverage and exit codes as documented in
[contracts](docs/CONTRACTS.md).

When a guard block fires, read its signature and remediation. A legitimate upgrade
may need explicit `accept-drift` with the reported hash; a false positive may need
a signature override. The relay attempts to record warnings and blocks in
`~/.mcpm/guard-events.jsonl`. Mutes and pauses affect all servers using the
policy. Restart affected servers to load changes or resume after expiry.
See [guard commands](docs/GUARD.md#all-commands) and [policy](docs/POLICY.md).

## Supported clients

| Adapter | Managed configuration scope |
| --- | --- |
| Claude Desktop | Native user configuration |
| Claude Code | User-global `mcpServers` in `~/.claude.json` |
| Cursor | User-global `~/.cursor/mcp.json` |
| VS Code | User MCP configuration, including JSONC comments/trailing commas |
| Windsurf | User-global MCP configuration |
| Gemini CLI | User-global `~/.gemini/settings.json` |

macOS, Linux and Windows paths are supported by the adapters. Run `mcpm doctor`
for detected configurations. Portable/workspace and Copilot Agent Host paths are
not managed by those adapters; the read-only `scope` inventory has its own fixed
coverage. Unreadable configuration is not evidence of an empty or healthy setup.

Adapter support and native proof are separate. Pinned disposable-client runs
cover named VS Code/Claude Code paths, with separate Cursor and Gemini evidence;
they do not establish all clients/platforms or live-model behavior. Cursor/Gemini
disable parks managed definitions for future discovery; it does not stop running
peers or override project-local/native exclusion state. See
[native scope and platform limits](docs/NATIVE-CLIENT-VALIDATION.md),
[Cursor](docs/CURSOR-CLIENT-VALIDATION.md) and [Gemini](docs/GEMINI-CLIENT-VALIDATION.md).

## Agent use

`mcpm serve` exposes search, info, install, list, remove, audit, audit-report, doctor, setup
and up through stdio MCP. The new `mcpm_audit_report` tool (since v0.54.0) exposes the
[versioned store coverage report](docs/AUDIT-REPORT.md); discover it in `tools/list`
before use. The pinned v0.54.0 example below exposes all ten tools. For
clients using an `mcpServers` configuration map:

```json
{
  "mcpServers": {
    "mcpm": {
      "command": "npx",
      "args": ["-y", "@getmcpm/cli@0.54.0", "serve"]
    }
  }
}
```

Other clients use their native schema. This pins the executed CLI; review updates
explicitly. Restart your client after adding the configuration, then ask:

> Find filesystem MCP servers. Explain findings, lifecycle status and checks that
> did not run. Show proposed configuration changes before installing.

Prefer versioned structured evidence, retaining unsupported schema versions,
unrun checks and incomplete coverage as unknown. A successful MCP transport is
not proof that every check passed. The MCP tools `mcpm_install`, `mcpm_setup`
and `mcpm_up` enforce a trust floor for registry installations. `mcpm_remove`
can delete entries without a trust assessment. CLI-only `scope` and
`review-artifacts` are separate inspection surfaces.
See [agent workflows](docs/AGENT-WORKFLOW.md) and [contracts](docs/CONTRACTS.md).

The portable [mcpm usage skill](skills/mcpm/SKILL.md) is self-contained. Copy its
folder from a reviewed, pinned repository checkout into your host's skill
directory. npm ships the CLI, not that skill. It adds no hooks, scripts or tool
grants; discovery, permissions and model compliance depend on the host.

Agent lifecycle hooks cover a different boundary from MCP wire inspection.
Command hooks can also be local and deterministic; some host hooks can deny or
modify tool calls, while post-action hooks cannot undo completed effects. See
[relay, confinement and hook comparison](docs/GUARD.md#runtime-relay-confinement-and-agent-hooks)
for host coverage, failure limits and the bounded native experiments.

## Documentation and contribution

Use the [task-oriented docs index](docs/README.md) for security references,
consumer guides, contribution/release workflows and dated evidence. Current
selected work lives in [BACKLOG](docs/BACKLOG.md); older roadmaps retain historical
planning context.

For source setup and appropriate checks, read [CONTRIBUTING](CONTRIBUTING.md).
Contributor instructions/skills are repo-owned and separate from the distributed
usage skill. Security findings should go through
[private vulnerability reporting](https://github.com/getmcpm/cli/security/advisories/new);
scanner false-positive/negative reports can use ordinary GitHub issues.
See [SECURITY](SECURITY.md) for the reporting policy.

[MIT license](LICENSE).
