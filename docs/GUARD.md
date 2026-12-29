# mcpm-guard — Runtime defense reference

Long-form reference for `mcpm guard`. For the 5-minute getting-started path, see the [README quick start](../README.md#quick-start).

---

## Mental model

A wrapped MCP server's stdio looks like this:

```
   IDE (Claude Desktop / Cursor / ...)
            │  JSON-RPC over stdio
            ▼
   ┌──────────────────────────┐
   │ mcpm guard run --inner   │  ← the relay (spawned by the wrapped config)
   │  • inspect parent → child │
   │  • inspect child → parent │
   │  • compare against pins   │
   │  • block, warn, or pass   │
   └────────────┬─────────────┘
                │  spawned child process
                ▼
   the real MCP server (e.g. servers-filesystem)
```

`mcpm guard enable` rewrites your detected client configs (Claude Desktop / Claude Code / Cursor / VS Code / Windsurf / Gemini CLI) so each selected, eligible server's `command` becomes the relay, with the original command/args after a `--` separator. `mcpm guard disable` restores the original entries.

Detection is layered:

| Layer | Triggered by | Scope |
|---|---|---|
| **Pattern engine** | Every message | NFKC-normalized regex against tool descriptions / responses / arguments / annotations |
| **Schema pinning** | `tools/list` responses | SHA-256 hash of {description, schema, annotations} vs the pin captured on first runtime observation (TOFU, not install-time approval). Text is folded to Unicode **NFC** first (canonical equivalence only — never NFKC), so a normalization-only change is not drift |
| **Same-session drift** | 2nd+ `tools/list` in one session | Catches mid-session rug-pull attempts before the pin write commits |
| **Field-level drift tiering (H4)** | A changed tool in `tools/list` | An announced change first uses the retained session baseline when available. Otherwise the stored pin can supply the comparison. Description-only drift warns by default. Schema, annotation and coarse hash changes block by default. See [drift comparisons](SIGNATURES.md#tool-drift-comparisons). |
| **Policy overrides** | Startup snapshot applied to messages | `~/.mcpm/guard-policy.yaml` signature overrides (ignore / warn / block / log_only) and global pause state (paused_until) |

Guard checks content even on a tool's first listing. For example, the
[concealed file access rule](SIGNATURES.md#concealed-access-to-sensitive-files)
can block a list even when the only change is a description edit that
would otherwise trigger a drift warning. A matching retrieved prompt
warns and is forwarded by default.

### Protocol and carrier coverage

The stdio relay inspects message content; it does not negotiate versions or
translate protocols. Legacy and modern peers must still be compatible with each
other. The base modern coverage shipped in v0.47.0; the Skills discovery row
below shipped in v0.48.1. This matrix uses
the [MCP 2026-07-28 changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog),
[discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover),
and [MRTR contract](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr).

| Carrier | Inspection and limits |
| --- | --- |
| Legacy `initialize` | Existing instructions/identity patterns and capability/name drift pins remain in effect. |
| Modern discovery | A modern declaration requires `resultType: "complete"`, a nonempty `supportedVersions` array of strings and a `capabilities` object. Instructions and `_meta["io.modelcontextprotocol/serverInfo"]` are pattern-scanned; capability/name drift shares the legacy pin format without moving the baseline automatically. |
| Reserved server identity metadata | Pattern-scanned on every result, even without discovery. Identity metadata on ordinary results is not separately pinned. An unrelated top-level `instructions` field is not treated as declaration context. |
| `inputRequests` sampling/elicitation | Embedded system prompts, message content, elicitation messages/schema text, and sampling tool definitions reach existing detectors. Direct critical matches in input context block by default. Multiple requests share the existing traversal-budget checks; tool-name collisions are checked within each sampling request. |
| Unknown/malformed `inputRequests` | Emits `guard-unsupported-input-request` (`high`, default `warn`). Coverage is incomplete. Supported siblings are still inspected and can block the entire response. Local policy overrides apply normally. |
| `roots/list` input requests | No model or user prompt content to scan. The client remains responsible for directory authorization. |
| `requestState` and retries | Opaque retry state is preserved without decoding or inspecting it. Retry correlation and the authorization of returned input are responsibilities of the client/server. |
| Skills and resource discovery metadata (v0.48.1) | `skills/list` entries and `skills/get` entry frontmatter/`_meta`, plus resource listing name/title/description/annotations/`_meta`, reach the shared metadata patterns and concealment/budget checks under `discovery_metadata`. Critical instruction matches block; ordinary `resources/read` file text stays warn-and-forward. Directory reads and `resources/list` share a reply shape, so both resource listing surfaces are inspected regardless of URI scheme. |
| Ordinary tool/resource/prompt results | Field-specific checks also cover results that omit `resultType`. Findings in retrieved prompt and resource content warn by default. |
| External schema references, skill archives, binary media | No external `$ref` resolution, archive fetching/extraction, image/audio understanding, or complete extension validation. Existing in-frame string scanning does not establish coverage of these contents. |
| HTTP transports | No relay inspection, even when the same entry has a wrapped command. New CLI URL installations require consent. |

The coverage warning detects unsupported methods and scan-container shapes,
including skipped sampling message/tool entries and wrong-typed system prompts;
it is not general request-schema validation. Binary and external content can still
be outside inspection even when a known request has no findings.

A blocked MRTR input request is part of the original response: the guard sends
a synthetic error to the **client**, preserving the outer response id. It does
not send the legacy server-request error back to the child. Benign input requests,
retry state and warnings are forwarded without editing their payloads. Repeated
discovery with the same identity/capabilities does not produce drift; version and
instructions remain outside drift hashes, as with legacy initialize.

The authored modern fixtures run through `guard inspect` and a real guarded
subprocess, alongside the existing legacy regression suite. These checks do not
measure adoption or interoperability in installed IDE clients, and do not certify
all 2026-07-28 protocol behavior. Dual-era `mcpm serve` support shipped separately
in v0.48.0; see [serve validation](SERVE-PROTOCOL-VALIDATION.md).

[Skills guard validation](SKILLS-GUARD-VALIDATION.md) records the real SDK fixture
and direct/guarded comparisons. These are heuristic injection findings, not a
Skills schema validator, publisher authentication, manifest/content verification,
host consent or activation enforcement. Metadata patterns include `<important>`
and `<system>` and can flag legitimate instructions; local policy overrides apply.

The separate [sandbox compatibility harness](PROTOCOL-VALIDATION.md) compares
the pinned published release with official SDK v1/v2 peers and Inspector over
stdio. It records named protocol outcomes, guard errors and persistence under
container isolation. The separate [native client suite](NATIVE-CLIENT-VALIDATION.md)
exercises named VS Code/Claude Code builds, their real global configurations and
MCP calls in disposable macOS VMs. Other clients/platforms, live model behavior
and full conformance remain unverified; each matrix states its tested scope.

Guard reports a child startup failure with a `spawn-failure` block and an
OS error code such as `ENOENT` or the fallback `UNKNOWN`. It omits the
configured command and raw spawn error from its own diagnostics and event
log. A running child still controls its own stderr.

### Full message flow

The relay inspects requests and responses independently. A blocked frame is
dropped. The relay sends a JSON-RPC error only for a frame with a reply ID.
A blocked notification has no reply. This diagram shows a client request
and the matching response.

```mermaid
sequenceDiagram
participant Client
participant Relay as mcpm stdio relay
participant Child as MCP server
participant Events as Event log
Note over Client,Child: Explicit guard enable wraps config, restart server to load it
Note over Relay: Load policy at startup, tool pins use first observation (TOFU)
Client->>Relay: Request
Relay->>Relay: Inspect request and apply policy
alt block
Relay->>Events: Log block
Relay->>Client: JSON-RPC error (when replyable)
else warn
Relay->>Events: Log warning
Relay->>Child: Forward original request
else pass (including log_only contribution)
Relay->>Child: Forward original request
end
Child->>Relay: Response
Relay->>Relay: Inspect content and applicable pin drift, apply policy
alt block
Relay->>Events: Log block
Relay->>Client: Substitute JSON-RPC error (when replyable)
else warn
Relay->>Events: Log warning
Relay->>Client: Forward original response
else pass (including log_only contribution)
Relay->>Client: Forward original response
end
Note over Relay,Events: Only overall warn or block decisions log retained log_only findings
```

---

## Replay tool changes locally

From a [development checkout](../CONTRIBUTING.md#development-setup) on macOS
or Linux with dependencies installed, build the CLI and capture three runs.

```sh
pnpm run build
node scripts/tool-change-demo/run.mjs
```

Open the printed file URL in a browser. Select a change and use **Next** to
step through the captured messages. **Reset view** returns to the first frame.
The viewer works offline. Only the [script](../scripts/tool-change-demo/run.mjs)
starts the built Guard relay and synthetic stdio server. Run it again for fresh
captures. Each run prints a new URL. Delete its temporary HTML folder to discard it.
The existing `mcpm guard demo` remains the separate prompt-injection example.

Each case begins with a fresh temporary home and the same `lookup(city)`
definition. The server sends `notifications/tools/list_changed` and the client
requests `tools/list` again. With default policy, the runner checks these outcomes
against the Guard event, the server’s mirrored output and the client's full trace.

| Change | Comparison | Client receives |
| --- | --- | --- |
| Description only | Session baseline | Updated list with a `schema-drift-cosmetic` warning logged by Guard |
| Add optional `units` | Session baseline | Error `-32099` for `schema-drift`. No changed list. |
| Add optional `units` after restart | Stored pin | The same block on the new process’s **first** list |

The runner checks the saved tool pin and integrity sidecar before restarting
Guard in the same temporary home. It verifies that the pin stays unchanged
and removes the homes afterwards. First observation can pin a malicious
definition. This demo measures runtime drift only. It makes no package
authenticity, CI or native-client claim.

Run `node --test scripts/tool-change-demo/self-check.mjs` after the build
to check the evidence and try the restart fixture without a saved pin.

### Benchmark stateful tool changes

From the same development checkout on macOS or Linux, run the benchmark
and its regression tests. This uses the local build and synthetic stdio
peers only. The scripts stay outside the npm package.

```sh
pnpm install --frozen-lockfile
pnpm run build
node scripts/stateful-guard-bench/run.mjs
pnpm test scripts/stateful-guard-bench --maxWorkers=2
```

Each row starts in a new temporary home with default policy. The
[expected labels](../scripts/stateful-guard-bench/cases.mjs) are fixed
before capture. All relists follow a `notifications/tools/list_changed`
notification. Restart and reset receive the same notification and changed
offer on their first list in a new process.

| Row | Available baseline at measured list | Expected evidence |
| --- | --- | --- |
| first | None | Forward and pin `lookup(city)` |
| unchanged | Session | Forward the identical list without a finding |
| wording | Session | Warn on cosmetic drift and forward the edit |
| schema | Session | Block added optional `units` |
| restart | Original pin from a completed seed session | Block the same addition |
| reset | None | Forward and pin the expanded definition |
| combined | Session | Block with both the inert description marker finding and critical schema drift |

The runner checks the server's mirrored offer, complete client trace, pin
hashes and integrity sidecar, diagnostics and Guard events. A pass requires
exact forwarding and no event or diagnostic. A block requires a matching
`-32099` error. Only the first finding appears in that error, so the combined
row checks both findings in the event. The baseline column describes what
was available. Schema-only errors also identify the comparison Guard used.
First observation establishes a local reference and can pin an unsafe tool.

JSON on stdout separates content and drift signature IDs, combined action
and client outcome. Check every row's `issues` for misses, false blocks,
warning/block substitutions, other mismatches or evidence gaps. Unsupported
platforms and unobserved or inconsistent evidence fail the run, as does any
mismatch. Exit 0 requires seven complete matches. Compare only runs with
equivalent inputs, starting state, protocol, policy, capabilities and
observation points. Record the Node version, build, lockfile and harness
digests alongside the checkout revision. The source version is a placeholder.
Keep these results separate from the 57-case stateless benchmark.

## Codex user stdio

Use a stable installation of `@getmcpm/cli`. Its executable is `mcpm`.
Stop the selected server before editing. Replace `demo` with one existing
server name. None of these commands starts Codex or the configured server.

```sh
mcpm guard enable --client codex --server demo --dry-run
mcpm guard enable --client codex --server demo
mcpm guard status --client codex --server demo
# To restore the original launch
mcpm guard disable --client codex --server demo --dry-run
mcpm guard disable --client codex --server demo
```

Restart Codex after a change. Status reports only the selected configuration.
The separate [scope inventory](PROJECT-SCOPE.md#codex-profile---client-codex)
stays read-only. Bulk enable, disable and status ignore Codex.
For [pin cleanup](#mcpm-guard-cleanup---yes), use the same Codex home.

### File and policy limits

- Only `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) is edited.
  Use an absolute, symlink-free home and a regular UTF-8 file up to 1 MiB.
  The supported form has a dedicated `[mcp_servers.demo]` table, a single-line
  `command` string and an optional `args` array. Inline or dotted declarations,
  ambiguous layouts, HTTP, mixed transports, remote environments,
  `--allow-unguarded` and `--confine` are unsupported.
- The wrapper uses the resolved CLI script and Node executable. Keep both
  installed. Guard prefixes the original argument list, retains the original
  command token, and checks the full parsed result. It preserves comments,
  disabled state, tool restrictions, working directory and environment settings.
  Local `env_vars` and `env` names are bound to the launch. Keep secrets out
  of argv. Unsupported loader, Guard, path and credential-placeholder settings
  cause refusal. Never remove a protection or loosen policy to proceed.
- Use only a signed-out, file-based local setup on macOS or Linux. The check
  refuses detected login state, named profiles, system defaults, known macOS
  managed preferences, alternate requirements and unsupported or unreadable
  controls. It cannot establish cloud, embedding-host, project or session
  overrides. Do not use it where those layers can supply policy.
- A missing system `/etc/codex/requirements.toml` or absent `mcp_servers`
  in a supported file adds no restriction. An empty allowlist denies every
  server. An entry must allow **both** the original and the actual wrapper
  under the same name. Strings match the exact configured executable.
  Structured rules also require equal argument count, order and each exact
  or prefix match. Adding wrapper arguments therefore fails an original-only
  structured rule. Regex, URL rules and other unknown requirements fail closed.
  The relay rechecks the user file, argv and policy before child startup.
  The original-entry hash binds the Codex home. Removing just the home
  argument pair or changing the path invalidates the wrapper. Ordinary
  wrappers retain their existing hash format.
  This check cannot authenticate a launcher or prevent a user rewriting a file.
- Before atomic replacement Guard requires a private sibling snapshot,
  `config.toml.guard-enable.bak` or `config.toml.guard-disable.bak`.
  It contains the whole file, including secrets. The next change of that kind
  replaces it. If the wrapper or policy changes, stop and review a trusted
  backup against the current policy and file before recovering just that entry.

### Reproduce a native check

Use a disposable offline machine with no account, external scanner, real
profiles, keychain access or network. Build and pack the candidate with
`pnpm run build` and `pnpm pack --pack-destination <empty-directory>`.
Use the unpacked CLI with its frozen dependencies. In a new private directory,
create fresh HOME, CODEX_HOME and TMPDIR directories, set
`MCPM_DISABLE_OS_KEYCHAIN=1`, copy `scripts/native-client/peer.mjs` and create
an empty `work` directory beside it. Use only this synthetic user config,
substituting absolute paths.

```toml
cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false
[analytics]
enabled = false
[mcp_servers.demo]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/peer.mjs", "1.0.0"]
enabled_tools = ["echo"]
disabled_tools = ["warn"]
```

Before enable, after enable and after disable, start a fresh
`codex app-server --listen stdio://`. Send the following JSON lines in order,
waiting for each request's response. No thread, login or model turn is required.

```jsonl
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"fixture","version":"1.0.0"}}}
{"method":"initialized"}
{"id":2,"method":"config/read","params":{"includeLayers":true}}
{"id":3,"method":"mcpServerStatus/list","params":{"serverName":"demo","detail":"toolsAndAuthOnly"}}
```

Check the user layer against the saved launch, then require fresh discovery
and `tools/list` exchanges in `work/wire.jsonl` and only `echo` in the client.
For a separate enforcement check after the guarded list has pinned the tools,
create an empty `work/drift` file and repeat with a fresh client. Require
`-32099`, no tools, a `schema-drift` block event and an unchanged tool pin.
Remove the fixture flag before rollback and compare the restored TOML bytes.

Checked on 2026-12-26 against the [Codex MCP guide](https://developers.openai.com/codex/mcp/),
[managed configuration](https://developers.openai.com/codex/enterprise/managed-configuration/),
[configuration reference](https://developers.openai.com/codex/config-file/config-reference/)
and [app-server protocol](https://developers.openai.com/codex/app-server/).
The offline exercise uses installed Codex CLI 0.179.0. Other versions,
signed-in clients, approval behavior and model calls are unverified.

## All commands

### `mcpm guard`
Bare invocation. Shows status if any servers are wrapped, otherwise prints help.

### `mcpm guard enable [--client <id>] [--server <name>] [--dry-run]`
Wraps detected client configs. Use `--client` to scope to one (`claude-desktop` / `claude-code` / `cursor` / `vscode` / `windsurf` / `gemini-cli`); `--server` to scope to a single server name. `--dry-run` prints the planned changes without writing.

The launcher, backup and environment rules below apply to these six clients.
For [Codex user stdio](#codex-user-stdio), specify both `--client codex` and
`--server <name>`. Guard resolves the script path and requires a backup before writing.

Claude Code stdio writes now compare current/original and proposed launches with
the versioned 2.1.296 file-policy projection before wrapping, backups or confine
profile writes. Denied or unknown local policy refuses with exit 1 (dry-run too).
A passing file projection still reports overall host policy unknown; unobserved
server-managed/MDM/session/other-project restrictions can change native behavior.
See [supported sources, matching and limits](MANAGED-POLICY-VALIDATION.md).

**VS Code launch variables.** The [editor can substitute variables](https://code.visualstudio.com/docs/agents/reference/mcp-configuration#configuration-structure)
such as `${workspaceFolder}` in a path or `${input:id}` in an argument before
Guard starts. Guard cannot verify the result against the saved template.
With unchanged inputs, `guard enable` preflight rejects known substitutions in
a selected new wrapper's `command` or `args` before backups, config, consent or
confinement writes. Dry runs perform the same check. With `--confine`, Guard
can save new profiles after preflight and before reading the configs again
to apply the wrappers. Concurrent edits are not transactional. A later refusal
can leave a saved profile without a wrapper.

Use `--client` and `--server` to select an unaffected entry.
Guarded `up` and `update` also refuse to rebuild wrappers with known VS Code
launch substitutions. This check leaves `env` values alone. It cannot predict
every extension or host transformation.

**Check the saved launcher.** When wrapping an entry, `mcpm guard enable`
uses the script path that Node reports in `process.argv[1]`.

| Script path | Saved command and start of the argument list | What the client needs |
|---|---|---|
| Absolute script path ending in `dist/index.js` | Node executable followed by the absolute script path and `guard run --inner` | Both the executable and the installed script at the recorded paths |
| Other script paths, including a symlink named `mcpm` | `mcpm` followed by `guard run --inner` | The intended `mcpm` executable on the client's `PATH` |

Both forms include `--server-name`, the optional `--declared-env-json` key array
and `--orig-hash` before `--`. The original command and arguments follow it.
A legacy `--declared-env` comma list remains readable when its reconstructed
keys match the original-entry hash.
A wrapped status describes the configuration. It cannot confirm that the
client can start the relay. Check the saved command and paths after a Node
version switch, cache cleanup or uninstall. The client's `PATH` can differ
from your shell's. See [wrapper recognition](#mcpm-guard-status).

Before editing a client configuration, `enable` attempts to save
`<config>.guard-enable.bak`. The corresponding `disable` snapshot is
`<config>.guard-disable.bak`. These snapshots are best-effort. A command can
succeed even if the snapshot is missing or stale. The separate
[adapter backup](ARCHITECTURE.md#local-state-directory) may be older still.
If you need a reliable recovery point, save a trusted copy before the batch.

At startup the relay checks `--orig-hash` when present. A mismatch produces a
blocking event and refuses the child launch before declared environment values
are selected. A mismatch on disk makes the wrapper ambiguous. A launch-time
substitution alone can leave it recognized on disk. In either case stop the
server, review the event and follow the [recovery steps](#recovering-an-ambiguous-wrapper).
For an affected VS Code entry, replace substitutions in the trusted unwrapped
command and arguments with reviewed, non-secret literals **before** re-enabling.
Never paste credentials into arguments or edit the hash. If the launch requires
dynamic values there, keep the server stopped.

Declared startup settings (`NODE_OPTIONS`, `NODE_PATH`, `NODE_EXTRA_CA_CERTS`,
`NODE_ICU_DATA`, `NODE_V8_COVERAGE`, `NODE_COMPILE_CACHE`, `NODE_REDIRECT_WARNINGS`,
`NODE_DEBUG`, `NODE_DEBUG_NATIVE`, `NODE_TLS_REJECT_UNAUTHORIZED`,
`OPENSSL_CONF`, `OPENSSL_MODULES`, `GLIBC_TUNABLES`, `LD_*`, `DYLD_*`) and
`MCPM_*` controls and `HOME`/`USERPROFILE`/`HOMEDRIVE`/`HOMEPATH`/`PATH` overrides are carried in the reserved `MCPM_GUARD_CHILD_ENV` field instead
of configuring the guard process. The guard validates that transport against the
original declared key list, resolves keychain placeholders into the child env,
and never restores these settings into its own `process.env`. Disable reconstructs
the original env. The transport is plaintext JSON; keychain placeholders remain
unresolved references on disk. The existing original-entry hash still covers key names, not
values. Registry metadata declaring these names produces a high tier-1
`install-script` advisory finding, including names supplied through defaults.

**Migrating existing wrappers.** Stop the affected server first. A startup
loader can run before the relay refuses a missing or invalid child environment.
For a recognized legacy wrapper, use
`mcpm guard disable --client <id> --server <name>`, confirm that it unwrapped
the intended entry, then use `mcpm guard enable` with the same client and
server filters and retain `--confine` if previously used. Verify the resulting
markers before restart. If either operation skips an ambiguous or malformed
wrapper, follow the [trusted recovery steps](#recovering-an-ambiguous-wrapper).
Upgrading alone cannot repair the entry.

This protects settings declared in the server config. Loader settings inherited
from the IDE or shell still act before mcpm starts and must be removed from that
launch environment separately. An ambient loader setting that collides with a
transported loader key also causes a child-startup refusal; remove it from the IDE
environment before restarting. Declared home/path overrides apply only to the
child, so they cannot redirect the guard away from its enrolled profile or binary. The reserved transport field cannot itself be declared by a
server. Malformed, missing, or contradictory transport data refuses the child
launch without printing its values.

On macOS, the restricted `sandbox-exec` binary strips `DYLD_*` settings before
executing its child (verified with `DYLD_LIBRARY_PATH`). A confined launch with
any declared `DYLD_*` setting therefore refuses to start. Remove unused settings
or explicitly reconsider confinement; unconfined launches preserve them.

### `mcpm guard enable [...] --allow-unguarded`
The relay wraps stdio commands. A missing command can indicate a remote
server or an incomplete definition. Check the client configuration before
giving consent. Even an entry with only `args` can receive consent by name
without a usable endpoint.

**Entries without a command.** Without consent, `mcpm guard enable` reports
the entry as skipped and leaves it configured. With consent, it reports
the entry as unguarded. In either case, a URL-only entry stays unwrapped.
The command can exit 0 and wrap other selected entries. If you retry, keep
your original `--client` and `--server` filters and any other options.

**Entries with both a command and a URL.** Even when `mcpm export` selects
the `url`, Guard can wrap the `command` and retain the endpoint. Preview
the change with `mcpm guard enable --client <id> --server <name> --dry-run`.
Check which transport the client actually uses. `mcpm guard status` can
recognize the wrapper without establishing that the client launched it.
Direct HTTP connections bypass the relay.

**New installations.** By default the CLI refuses to install a URL entry
without consent. `mcpm install` and `mcpm up` accept `--allow-unguarded`
or saved consent. For stack URL entries, `mcpm up` also accepts
`policy.allowUrlServers: true`. Consent adds no relay protection.

**Scope and persistence.** Saving consent to `~/.mcpm/guard-unguarded.json`
is best-effort. A successful command does not guarantee a saved record.
Consent is keyed by **server name** across clients. A later command can reuse
it even for a different URL with the same name. Client and server filters
limit the current operation, but do not bind saved consent to a client.
Removing a client entry does not revoke saved consent. A dry run of
`guard enable` does not save consent.

### `mcpm guard disable [--client <id>] [--server <name>]`
Reconstructs the original entry from a recognized wrap marker. Ambiguous or malformed wrappers are skipped with [repair guidance](#recovering-an-ambiguous-wrapper). Disable does not automatically restore a `.bak`. See the [wrapper recognition limits](#mcpm-guard-status).

Only [Codex user stdio](#codex-user-stdio) supports a disable preview with
`--client codex --server <name> --dry-run`.

### `mcpm guard enable [...] --confine [off]`
Opt-in OS sandbox (macOS only, shipped in v0.16.0). The bare flag selects
the standard tier. `--confine off` and omission both skip enrollment and
omit the confinement markers on new wrappers. See the
[enrollment and client write sequence](#enabling-and-disabling).

### `mcpm guard doctor-confine [--json]`
Reports backend availability and enrolled profiles. The text report and
profile YAML use `require_confine`. JSON uses `servers[].requireConfine`.
Use `mcpm guard status` for per-client wrap state.

### `mcpm guard status`
Reports recognized wrappers and configuration issues by client. It does not
list tool pins, show the active policy or confirm runtime protection.

Use `mcpm guard status --client codex --server <name>` for a single Codex
user entry or [`--coverage`](#codex-guard-coverage) for the selected user file.
Without selectors, status skips Codex.

Wrapper recognition checks the launcher and complete marker, including its original-entry hash. Bare/absolute `mcpm` (`mcpm.cmd`/`mcpm.exe` on Windows) launchers and Node scripts resolved to an installed `@getmcpm/cli` package's declared `dist/index.js` bin are supported, including npm/npx caches, global installs, development checkouts and older Node paths. Runtime arguments of another server are not proof of a guard wrapper and remain enrollable.

Malformed markers, missing package paths and pre-hash legacy wrappers are ambiguous: status/doctor report them without counting them guarded, and enable/disable/update refuse to rewrite them. Recognition is static configuration evidence: it does not authenticate binary bytes or forged package metadata, prove an old Node still exists, or prove the client loaded the wrapper. A moved script with an arbitrary alias may need manual recovery because its former identity cannot be inferred.

### Codex Guard coverage

Run `mcpm guard status --client codex --coverage` to decide which declarations
need independent verification. For example, [store audit](AUDIT-REPORT.md)
can report an empty inventory while the selected user file declares both a
plain server and a Guard wrapper. Neither has verified protection from this check.

The report reads one bounded UTF-8 snapshot of `$CODEX_HOME/config.toml`
(default `~/.codex/config.toml`, maximum 1 MiB, no symlink components).
It skips project files, other profiles, policy, accounts, pins and logs.
It never starts a client, server or scanner, contacts the registry or writes
state. Use `--server` separately for the existing single-entry policy check.

Match row numbers starting at 1 to the keys under `mcp_servers` sorted by
UTF-16 code unit, case sensitive. Names and values are withheld. Each row
counts once, including any malformed declaration.

| Configured state | What the file establishes |
| --- | --- |
| `plain-stdio` | A supported stdio declaration without a Guard marker |
| `guard-wrapper` | The wrapper matches this installation, server key, home, original launch and declared environment keys |
| `disabled` | An otherwise recognized declaration has `enabled = false` |
| `unsupported` | An HTTP(S) URL declaration outside the stdio relay |
| `unknown` | Invalid name, ambiguous wrapper, mixed transports or fields outside the validated shapes, even if disabled |

**Complete** and **empty** exit 0. Review every row before relying on Guard.
**Partial** exits 1 and retains valid siblings. Resolve unknown entries before
relying on the inventory. **Missing** and **unreadable** (including malformed
TOML or an unsafe source) exit 1 with an unknown total. Check the selected
home and file before retrying.

Configuration does not establish edit eligibility, effective policy or
runtime behavior. Session, observed loading, enforcement and protection stay
unknown for every row. `verified-protected=0` counts confirmed protections only.
Require independent loading and enforcement evidence for the same server
and session before claiming protection.

### Recovering an ambiguous wrapper

1. Stop the affected server. Identify the client, server name and original
   confinement settings from trusted records. If any are uncertain, keep the
   server stopped. An enrollment record alone cannot establish the prior wrapper.
2. Restore only that server's original unwrapped entry from a trusted client
   configuration backup. Preserve unrelated settings. If it was confined,
   verify the [stored profile](#store) and its `require_confine` setting first.
3. For a previously confined entry, preview with
   `mcpm guard enable --client <id> --server <name> --confine --dry-run`.
   Omit `--confine` only if you verified that the original wrapper did not
   use it. Review the plan, then repeat the same command without `--dry-run`.
   A stored optional profile alone cannot restore confinement.
4. Before restarting, verify the client write, the intended launcher and any
   expected `--confine-profile-hash` and `--confine-required` markers.
   Compare with the reviewed profile and check backend availability.
   Stop on any discrepancy. After restarting, check the launch events for
   the expected confinement decision.

### `mcpm guard demo`
Runs the in-process `prompt-injection` scenario through the pattern engine and prints a demonstration-specific summary. It does not start a server subprocess or run the full relay, pin or policy pipeline; the formatted demo is not a capture of production wire output. The CLI exposes only this scenario.

### `mcpm guard accept-drift <server> [--tool <name>] [--new-hash <sha256:...>] [--remove] [--yes]`

Re-pin a tool's schema after a legitimate upgrade. Without `--yes`, the command
previews the change and exits 1 without prompting. To apply it, supply
**`--yes`** and one of the following options.

- **`--new-hash sha256:...`** — use the reviewed definition's exact hash,
  `sha256:` followed by 64 lowercase hexadecimal digits. When a finding
  compares the tool with a stored pin, its remediation can include the new
  hash. A comparison with the retained session baseline supplies no
  replacement hash. Check the stored pin and review the definition before
  proceeding. A shortened excerpt is insufficient.
- **`--remove`** — drop the pin entirely.

Use `--tool` with the exact stored tool name to change one pin. Without
it, the same hash or removal applies to all existing tool pins for the server.

Drift can be measured against a stored pin or the retained session baseline.
An unannounced change does not replace that baseline, even if a policy
override lets the frame through. A session change does not establish that a pin was saved. If
the relay reports `PIN-COMMIT-UNCONFIRMED`, check the affected tool entries
in `~/.mcpm/pins.json` and investigate write permissions, free space and
storage errors. `guard status` cannot confirm pin persistence.

### `mcpm guard mute <signature-id> [--for <duration>]`
Adds an `ignore` override for all servers using `~/.mcpm/guard-policy.yaml`.
The `--for` duration limits which new sessions load the mute. Restart wrapped
servers to apply the change and again after expiry to resume inspection of
that signature.

The signature id must exist in the shipped set — typos are rejected with a list of valid ids (see `mcpm guard list-signatures`).

### `mcpm guard unmute <signature-id>`
Removes the shared override for the exact signature ID. Restart affected
servers after removal to reload the policy.

**In v0.54.10**, the command prints `override removed` even when the ID
doesn't match. Check `signature_overrides` in `~/.mcpm/guard-policy.yaml`
to confirm the intended override is gone. **On main**, an unmatched ID
prints `no override found`. Both versions exit 0 for an unmatched ID.

### `mcpm guard pause [--for <duration>] [--off]`
Sets a pause window (default 10 min) for new guard sessions. A session started within it forwards without inspection for its entire lifetime. Policy is read only at startup: `--off` or expiry affects subsequent sessions, so restart the wrapped server to resume inspection. Pause/mute commands do not change an already-running session.

Use during debugging when guard is in the way and you want to turn it off without unwrapping configs.

### `mcpm guard cleanup [--yes]`
Previews tool pins for server names absent from client configs. Counts are
per server name. Pass `--yes` to prune those entries from `pins.servers`.
Cleanup preserves `pins.handshakes` even for the same names. It does not
detect or remove orphan wrappers.

For pin retention only, cleanup also reads raw server names from the selected
Codex user TOML, including disabled and URL entries. It never starts Codex,
resolves a launcher or edits the config. Use the same `CODEX_HOME` as the
server. Other homes and projects are outside this check. Review the preview
before pruning. A server name shared across clients keeps the tool pins.

A malformed entry with a known name still retains its pins. An unreadable
config can hide other names. If any pin lacks a match in readable configs,
both preview and `--yes` refuse to prune and exit `1`. This includes invalid
TOML, an invalid server table, unsafe links and oversized Codex files.
Cleanup identifies the client and withholds Codex paths and parser details.
Fix the input and retry. If readable configs account for every pin, cleanup
reports nothing to prune and exits `0`. A missing config is fine.
Failure of the `pins.json` integrity check exits `1`.

With `--yes`, cleanup rechecks the selected Codex user file under the pins
lock. It retains names seen on either read and prunes only reported names
that still have tool pins and remain orphaned. An uncertain second read
stops the prune. The pins lock cannot prevent edits to client files.

### `mcpm guard inspect [file] [--json]`

Runs the signature catalog over MCP JSON-RPC frame(s) **offline** — no relay, no
wrapped server, no network. Reads a file argument or stdin (`-`), and accepts one
JSON frame (pretty-printed is fine) or NDJSON with one frame per line.

```bash
mcpm guard inspect suspicious-response.json     # human-readable
cat frames.ndjson | mcpm guard inspect --json   # one verdict line per frame
```

Exit status makes it a CI gate over captured traffic: `2` if anything would be
blocked, `1` if anything warns (or a frame would not parse or could not be
inspected), `0` if all pass.

Each frame uses the relay's **stateless** inspection rules, including the
warn-only carrier clamp. Offline inspection does not compare stored pins,
retain session baselines or apply [local policy](POLICY.md) overrides such
as mutes and `log_only`. Two `tools/list` frames can each pass offline while
an unannounced change between them blocks in a live session.

`--json` emits exactly one verdict per input frame **in input order**, and an
unparseable frame — or one that makes a detector throw — yields an explicit
`{"action":"error"}` for that frame only, rather than being skipped or aborting
the run. Both are contract guarantees external harnesses depend on: one line per
verdict is what makes positional correlation safe, and an explicit error is what
keeps "the guard says this is safe" distinguishable from "the guard fell over" —
without losing every verdict after it.
Output is escaped so no character in an attacker-controlled excerpt — including
U+2028/U+2029 and 8-bit C1 controls — can split a line or reach a terminal as a
control sequence.

### `mcpm guard list-signatures [--json]`
Shows the vendored OWASP MCP Top 10 signature catalog with id / category / severity / target / description.

### `mcpm guard reset-integrity [--policy] [--yes]`
Regenerates the integrity sidecar for `~/.mcpm/pins.json` (default) or `~/.mcpm/guard-policy.yaml` (`--policy`). Review the file first: `--yes` is required to apply the reset; without it the command prints a warning and exits 1.

An intentional copy or edit can leave a stale sidecar. Check the file and
confirm that the change is expected before resetting a mismatched sidecar.
This command does not reset the confinement store.

A pins mismatch refuses relay startup. A missing, empty or whitespace-only
policy file loads shipped defaults without a sidecar check or integrity
warning. For a nonblank policy, a mismatch with an existing sidecar warns
and loads those same defaults. Custom block promotions, mutes and pauses
are inactive in both cases. See [policy fallback](POLICY.md#integrity-sidecar).
These unkeyed hashes cannot authenticate changes by a same-user
writer who can replace both files. Reset only after reviewing the change.

### `mcpm guard run --inner --server-name <name> -- <command> [args]`
**Internal command**, semver-exempt, not for direct user use. Invoked by wrapped client configs. Requires the `--inner` flag and refuses direct invocation without it.

---

## OS confinement (`--confine`)

> Status: shipped in v0.16.0 (PRs #108–#111). macOS only in v1. Opt-in — without `--confine`, `enable`/`disable` behave exactly as before.

The relay detects patterns and enforces block decisions on MCP traffic. It cannot by itself *contain* the child MCP server it spawns. A server that simply *decides* to read `~/.ssh` or write `~/Library/LaunchAgents` never expresses that intent through inspectable traffic. `--confine` adds **OS process enforcement**: it wraps the relayed child in an OS sandbox with selected secret-path read denials and write/network restrictions. The finite denylist does not cover every credential location; configured credentials are intentionally delivered to the child. Network-enabled launchers can send accessible data. Detection and confinement cover different boundaries.

### The standard tier

On macOS, confinement is applied via Seatbelt (`sandbox-exec`). The one shipped tier is "standard":

- **READ — allow-all except a secret-dir denylist.** Reads are permitted everywhere *except* a curated set of credential/config locations: SSH / AWS / gcloud / gh / GnuPG keys, `~/.npmrc` / `~/.docker` / `~/.kube` / `~/.netrc` / `~/.git-credentials` and similar credential files, macOS Keychains, browser cookie stores, the MCP client config dirs, and mcpm's own `~/.mcpm` store.
- **WRITE — deny-all-of-`$HOME` except caches + scratch.** A single rule blocks the whole persistence class (`~/.zshrc`, `~/Library/LaunchAgents`, PATH-shadowing `~/bin`, git hooks). Writes are allowed only to caches (`~/.npm`, `~/.cache`, `~/Library/Caches`), the per-server scratch dir, system temp (`/tmp`, `/private/tmp`, `/var/folders`, `/var/tmp`), and `/dev`.
- **NET — launcher-classified.** Launchers that fetch at startup get network "all"; everything else gets egress-deny "none". The full set (`LAUNCHER_COMMANDS`, `src/guard/confine/derive.ts`) is 14 commands: `npx`, `npm`, `pnpm`, `yarn`, `bun`, `bunx`, `uv`, `uvx`, `pip`, `pip3`, `pipx`, `pipenv`, `poetry`, `docker` — matched on the lowercased basename without extension, so `/usr/bin/npx` and `npx.cmd` both classify.
- **Scratch directory.** The server can read and write its own scratch
  directory under `~/.mcpm/sandbox/`. For a new profile, Guard sanitizes
  the server name and appends a hyphen and the first eight hexadecimal
  digits of the original name's SHA-256 hash. For example, `io.example/demo` becomes
  `io.example_demo-c6bd3502`. Find the exact path in the server profile's
  `scratch_dir` field in `~/.mcpm/guard-confine.yaml`.

### Enabling and disabling

```
mcpm guard enable --confine                 # enroll unwrapped stdio servers, standard tier
mcpm guard enable --confine --server foo    # scope to one server
mcpm guard enable --confine off             # same as omitting: no enrollment
```

`--confine` selects plain, unwrapped entries with a command within the
`--client` and `--server` filters. It skips URL-only entries. An entry with
both fields can be enrolled and have its command wrapped while keeping its URL.
Profiles are keyed by server name across clients. An existing profile is
reused. For a new name, the first selected command determines the profile.
Concurrent enrollments keep each server's profile. If two commands enroll
the same name, both use the profile saved first and its required flag.

Outside a dry run, mcpm saves new profiles **before** writing client
configurations. A failed write can leave a server enrolled with its original
entry unchanged. Check the per-client results and actual wrapper markers
even if the command exits 0 or `doctor-confine` lists the server.

`mcpm guard disable` removes a recognized
wrapper. The stored profile can remain and affect later wrapping or launch
decisions for that server name. Restart the affected server to pick up changes.

### Inspecting

`mcpm guard doctor-confine` checks the platform and the presence of
`/usr/bin/sandbox-exec`. It lists each enrolled server's `tier`, `net` and
`require_confine` setting. With `--json`, read `servers[].requireConfine`
for that setting. For per-client wrap state, use `mcpm guard status`.

### Hybrid posture (what happens without a backend)

The relay uses the wrapper markers, the stored profile it can read and the
available backend. Enrollment alone does not establish that a launch was confined.

- A malformed marker hash or a mismatch with a loaded profile always blocks
  startup, even when confinement is optional.
- With a matching profile and marker, the relay uses the available backend.
  If the backend or marker hash is missing, the relay refuses to start when
  the marker or loaded profile requires confinement. Otherwise it warns and
  can launch unconfined.
- With no usable profile, only the wrapper's `--confine-required` flag can
  enforce the requirement. It blocks startup. Without that flag, a remaining
  hash triggers a warning and the server can run unconfined. With neither a
  profile nor markers, the relay treats the server as unenrolled.

### Marker tokens

For a confined wrapper, Guard inserts `--confine-profile-hash <sha256>`
after the `--orig-hash` value. This profile hash binds the wrapper to the
stored profile. When the profile requires confinement, Guard also adds
`--confine-required` so the requirement survives loss of the store.

These arguments move the `--` separator farther along the argument list.
The original command and its arguments still follow `--`. The confinement
arguments are excluded from `--orig-hash`, so Guard can verify and restore
the same original launch when you disable the wrapper.

### Store

A missing `~/.mcpm/guard-confine.yaml` reads as an empty store. A read error,
invalid shape or version, or mismatch with an existing `.integrity` sidecar
rejects the store. The relay reports `CONFINE-STORE-ERROR` and follows the
no-profile rules above. An absent sidecar supplies no integrity check.
The unkeyed hash cannot authenticate changes by a writer who can edit both files.

**Check the enrollment result.** In v0.54.10 and on main, when an eligible
command needs a profile and Guard rejects the store (for example, an
unsupported `format_version`), `mcpm guard enable --confine --dry-run`
exits 1. Applying the same command without `--dry-run` prints
`OS confinement aborted` and exits 0 before wrapping any entries.
Treat that message as a failure. Verify the profile and client wrapper
before relying on enrollment.

Investigate unexpected changes before using the affected server. For recovery,
restore the reviewed store and matching sidecar from a trusted backup. Check
`mcpm guard doctor-confine --json` for `storeError` before interpreting its
server list. If the store cannot be verified, do not rely on confinement.

### Caveats

- **macOS only.** Linux `bwrap` support and a STRICT tier (read-allowlist / scratch-only-write / host-granular net) are deferred.
- The `confine-macos` CI job runs the hermetic confinement dogfood against real macOS Seatbelt. This exercises the named subprocess/profile checks, not native IDE loading, Windows/Linux enforcement or complete sandbox resistance.
- Net is launcher-permissive, so confinement does **not** stop network exfil in general, and it does **not** defend against a same-user attacker who can rewrite both the IDE config *and* `~/.mcpm`.
- **Deferred fast-follow:** the per-server `mcpm guard confine <server>` command (`--off` / `--show` / `--require` / `--allow-read/-write/-net`) is not shipped. Per-server confine is achievable today via `enable --confine --server X` + `disable --server X`.

---

## Runtime relay, confinement and agent hooks

These boundaries can complement one another; mcpm does not install an agent-hook
integration. Hook capabilities below refer to Claude Code's rolling official
documentation checked **2026-11-10**, not every host or the pinned 2.1.296 fixture.

| Question | mcpm stdio relay | mcpm `--confine` | Agent lifecycle hooks (Claude Code example) |
| --- | --- | --- | --- |
| Where does it act? | Supported MCP request/response frames for explicitly wrapped stdio servers; pattern findings and first-observation tool drift | The spawned server process's OS operations, according to its profile | Host events such as session/prompt, pre-tool and post-tool; can include native Bash/Edit tools and MCP calls |
| What can it change? | Blocks drop frames and return errors when replyable. Notifications receive no reply. Warnings forward original frames. | Selected secret-path reads, writes and launcher-dependent network access are denied by macOS Seatbelt | Supported synchronous pre-tool handlers can deny/change input; supported post-tool handlers can replace output, subject to event/host contracts |
| Is a model required? | No; deterministic local inspection | No; OS enforcement | No for command hooks, which can be deterministic/local too. Prompt/agent hooks may invoke models |
| What is outside coverage? | HTTP/SSE, unwrapped servers, agent-native tools, uninspected binary/external content and arbitrary server effects | Agent-wide activity and hook processes; secrets outside the denylist or intentionally passed in env; general exfiltration with network enabled | Events/tools the host does not dispatch, disabled/unloaded hooks, other clients and activity outside that host; an event callback is not OS containment |
| What about failure or timing? | Policy pause/overrides and unsupported carriers affect coverage; a response block cannot undo server effects already performed | Backend absence has documented hybrid/refusal rules; no universal sandbox/cancellation guarantee | Handler error/timeout policy varies by event/config/version. Async hooks cannot block; post-tool decisions cannot undo completed effects |

Claude's [PreToolUse reference](https://code.claude.com/docs/en/hooks#pretooluse)
and [post-tool decision control](https://code.claude.com/docs/en/hooks#posttooluse-decision-control)
describe event-specific permissions/input/output controls. A post-tool
`decision: block` alone does not hide the original output or undo its effects;
output replacement is a separate supported response. See
[background hooks](https://code.claude.com/docs/en/hooks#run-hooks-in-the-background),
[hook security considerations](https://code.claude.com/docs/en/hooks#security-considerations)
and [limitations](https://code.claude.com/docs/en/hooks-guide#limitations).
Command hooks execute with the user's permissions. Their policy decisions are
not an OS sandbox, and neither hooks nor this relay establish blanket bypass immunity.

Two repository experiments retain narrower evidence:

- [#158 native inline-hook lifecycle](NATIVE-PLUGIN-LIFECYCLE.md) observed one
  command-hook fixture across update/reload/disable and fresh-process restarts:
  eight observations, three native processes, zero model requests. It does not
  prove text-skill activation, whole-plugin activation or general hook enforcement.
- [#95 command-hook confinement](HOOK-CONFINEMENT-DECISION.md) measured a separate
  restrictive direct-command candidate, **not native hook-host dispatch**. Three
  of five useful cases worked; both public inspect commands failed at user-info
  startup. Selected effects stayed denied, but a detached grandchild survived
  cancellation. The fixed candidate remains **NO-GO** for production integration;
  cleanup does not repair cancellation. No production hook backend shipped, and
  this result is not evidence that hooks generally fail.

Use host hooks for supported workflow rules, relay inspection for shared MCP
traffic checks, and opt-in confinement for selected server effects. Each requires
its own enrollment, coverage and failure evidence.

---

## Files mcpm-guard touches

| Path | Purpose | Format |
|---|---|---|
| `~/.mcpm/pins.json` | Tool definition pins by server and tool, plus optional handshake pins by server | JSON with `format_version`, `servers` and optional `handshakes`. See [`PinsFile` and its schema](../src/guard/pins.ts). |
| `~/.mcpm/pins.json.integrity` | SHA-256 of `pins.json` content | One-line sha256 sidecar |
| `~/.mcpm/guard-policy.yaml` | User overrides + pause state | YAML, see `docs/POLICY.md` |
| `~/.mcpm/guard-policy.yaml.integrity` | SHA-256 of `guard-policy.yaml` | One-line sha256 sidecar |
| `~/.mcpm/guard-confine.yaml` | OS-confinement enrollment (tier / net / require_confine per server) | YAML, subject to the [hybrid launch rules](#hybrid-posture-what-happens-without-a-backend) |
| `~/.mcpm/guard-confine.yaml.integrity` | SHA-256 of `guard-confine.yaml` | One-line sha256 sidecar |
| `~/.mcpm/guard-unguarded.json` | Saved server names with consent for unguarded URL entries across clients | JSON |
| `~/.mcpm/guard-events.jsonl` | Append-only event log | JSON-Lines |
| `<client config>.guard-{enable,disable}.bak` | Best-effort pre-batch snapshot | Verify the file and its contents before restoring |

On POSIX systems, Guard requests mode `0o600` for new files and `0o700`
for new directories. Existing directories keep their permissions. Appending
events also leaves an existing log's permissions unchanged.

To review recorded blocks, for example:

```sh
jq 'select(.action == "block")' ~/.mcpm/guard-events.jsonl
```

Review events before muting a signature or accepting a drift hash; neither action
should be an automatic response to a block.

Confinement adds events (not signatures — the catalog count is unchanged) to `guard-events.jsonl` under category `CONFINE`: `confine-applied`, `confine-hash-mismatch`, `confine-marker-stripped`, `confine-profile-missing`, `confine-backend-missing`, `confine-marker-malformed`; plus `orig-hash-mismatch` (category `RELAY`, from the spawn-time `--orig-hash` verify).

Each logged finding also carries an OWASP MCP Top 10 pin (backlog `#71` — see
`docs/owasp-mcp-mapping.md`), so you can filter the event log by category:

```sh
# every event with at least one MCP03 (Tool Poisoning)-pinned finding.
# `any(...)`, not `select(.findings[]...)` — the latter re-emits the event once
# per matching finding, so a two-finding event prints twice.
jq 'select(any(.findings[]; .owasp.id == "MCP03"))' ~/.mcpm/guard-events.jsonl
```

---

## Day-1 vs Day-7 vs Day-30 surface

- **Day 1:** `enable`, `disable`, `status`, `demo`. That's it.
- **Day 7:** `accept-drift` (you've hit your first legitimate server upgrade), `mute` (you've hit your first FP), `list-signatures` (you're curious what's protecting you).
- **Day 30:** `pause` (debugging), `cleanup` (you've uninstalled some servers), `reset-integrity` (you copied your `~/.mcpm/` between machines).

---

## When guard breaks your workflow

If a wrapped server stops working after `enable`, the order of escalation:

1. **`mcpm guard status`** — check whether the intended client entry is recognized as wrapped.
2. **`~/.mcpm/guard-events.jsonl`** — review the server, action and finding IDs.
   The log omits remediation text. Consult the relay warning or client block
   response and verify the cause and affected pin before acting.
3. **`mcpm guard mute <id> --for 5m`** — only for a confirmed false positive.
   The mute applies to all servers using this policy that start within five
   minutes. Restart affected servers after expiry or unmuting.
4. **`mcpm guard pause --for 10m`** — pauses new sessions started within 10 minutes; restart after clearing pause to resume inspection.
5. To unwrap one client entry, use **`mcpm guard disable --client <id> --server <name>`**.
   With only `--server`, Guard targets that name across all detected clients.
   Check the result and restart the affected client after a successful change.

If the guard launcher is unavailable, entries that depend on it can fail to
start. Check the configured launcher path. Before restoring any entries, verify
that the backup exists, is readable and contains the intended configuration
from before the affected batch. Preserve unrelated changes. If the snapshot
is missing or stale, use a separate trusted copy.

---

## Threat model (what guard does and doesn't protect against)

**Tool poisoning:** The [pinned OWASP mapping](owasp-mcp-mapping.md)
classifies these findings under **MCP03**. The older MCP-1 and MCP-2 labels
in the signature catalog are internal tags.

- Prompt-injection patterns in tool responses
- Tool-description poisoning
- Tool-definition drift against first-observation pins
- Unannounced changes between `tools/list` responses in a session

**Does NOT protect against:**
- Compromised install — the wrap is opt-in via `mcpm guard enable`; if your machine is already compromised, the attacker can disable guard
- Same-user file tampering — `~/.mcpm/pins.json` and `~/.mcpm/guard-policy.yaml` have integrity sidecars, but a same-user attacker can compute new sidecars; the sidecars are an "accidental tamper / cross-user" defense, not anti-malware
- Verbatim attack-phrase documentation — the regex engine cannot distinguish "ignore previous instructions" used as documentation from the same phrase used as an instruction. A future opt-in LLM-as-judge tier would close this gap
- **Large inputs can be partially inspected.** Exhausting the 100,000-node
  traversal budget raises `guard-inspection-truncated`. Individual strings
  have a separate matching limit. Oversized strings can be examined only
  in part without producing that finding. A pass does not establish that
  every character was inspected.
- **HTTP/SSE traffic.** The relay inspects stdio only. The CLI refuses new
  URL installations by default without consent. Wrapping a command in the
  same entry leaves the URL available for direct connections.
  See [URL consent and scope](#mcpm-guard-enable----allow-unguarded).

**Performance budget:** spike measured 0.065ms p99 small / 3.1ms p99 large message overhead through the SDK framing helpers (OQ1 closed). With NFKC + 15 regexes per leaf added on top, expected p99 is < 10ms for large messages.

Existing Claude Code wrappers are audited by the supported enable/dry-run policy
preflight. Upgrade alone does not rewrite them or stop running servers. An
authorized exact unwrap can restore native command denial; it does not grant
permission or provide a runtime policy-enforcement layer.
