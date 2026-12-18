# mcpm — Architecture

## Project Structure

[The CLI entry point](../src/index.ts) registers the commands. Use the [source tree](../src/) for implementation paths and the [package manifest](../package.json) for distributed entry points.

## Modules

| Module | Purpose |
|---|---|
| `commands/` | Commander command registration and actions, including the `guard` and `publish` subcommand groups |
| `artifacts/` | Bounded local USTAR snapshot inventory and skill/plugin declaration comparison; [profiles and limits](ARTIFACT-REVIEW.md) |
| `server/` | MCP server (stdio): ten tools via injectable handlers, including the separate [coverage-aware audit report](AUDIT-REPORT.md#mcp-tool-since-v0540) |
| `stack/` | Stack file schemas (mcpm.yaml/mcpm-lock.yaml), semver resolution, trust policy, .env parsing |
| `guard/` | **v0.5.0 runtime defense.** Stdio MITM relay, OWASP MCP Top 10 pattern engine, schema pinning + drift detection, policy file editor, integrity sidecars, event log. Plus `guard/confine/` (F1, released v0.16.0, macOS-only, opt-in via --confine): **OS process enforcement** — the relay optionally wraps the child spawn in an OS sandbox (macOS `sandbox-exec`) to deny selected secret-path reads and restrict writes/network according to its profile, complementing byte-level detection. Configured secrets are still delivered to the child; network-enabled launchers can exfiltrate accessible data. See [confinement limits](GUARD.md#os-confinement---confine). |
| `registry/` | Typed HTTP client for the official MCP Registry API (v0.1 at registry.modelcontextprotocol.io) |
| `config/` | OS-aware config paths, client detection, and per-client config adapters with atomic writes |
| `scanner/` | Trust scoring engine: tier 1 (built-in static pattern analysis over registry metadata — secrets, prompt injection, typosquatting, exfil-shaped args), tier 2 (the opt-in external scanner named by `MCPM_EXTERNAL_SCANNER`, off by default), composite score |
| `store/` | Local state in `~/.mcpm/` — installed server registry, server name aliases, the AES-GCM encrypted secret store (`secrets.enc.json`, per-entry OS keychain or machine-derived encryption), guard pins + policy + confine + events. There is no HTTP cache: every registry read is a live fetch |
| `utils/` | Output formatting, confirmation prompts, trust display helpers |

## Commands

Use the maintained [CLI command index](USAGE.md#commands) for public commands and
`mcpm <command> --help` for options. `mcpm guard run --inner` is the internal
relay entry point invoked by wrapped configurations and is semver-exempt.

## Data Flow

```mermaid
flowchart TD
Start["user: mcpm install &lt;name&gt;"]
Start --> GetServer["Fetch from Registry<br/>(registry/client.ts)"]
GetServer --> Tier1["Tier-1 Scanner<br/>(scanner/tier1.ts)<br/>Pattern detection:<br/>secrets, injection,<br/>typosquatting,<br/>exfil-args"]
Tier1 --> CheckExt{"External scanner<br/>available?"}
CheckExt -->|No| Trust["Compute Trust Score<br/>(scanner/trust-score.ts)<br/>static + registry meta<br/>health check not run"]
CheckExt -->|Yes| Tier2["Tier-2 Scanner<br/>(scanner/tier2.ts)<br/>Run the installed<br/>MCPM_EXTERNAL_SCANNER"]
Tier2 --> Trust
Trust --> CheckMinTrust{"Score ≥<br/>minTrust?"}
CheckMinTrust -->|No| Fail["Throw Error<br/>min_trust gate"]
Fail --> End1["Exit 1"]
CheckMinTrust -->|Yes| Prompt["Display Trust<br/>Breakdown + Prompt<br/>User Confirm"]
Prompt --> UserReject{"User<br/>accepts?"}
UserReject -->|No| End2["Exit 0<br/>(cancelled)"]
UserReject -->|Yes| Detect["Detect Clients<br/>Claude Desktop,<br/>Claude Code,<br/>Cursor, VS Code,<br/>Windsurf, Gemini CLI"]
Detect --> CheckExisting{"Server already<br/>installed<br/>(unless --force)?"}
CheckExisting -->|Yes| FailExisting["Throw Error<br/>already installed"]
FailExisting --> End3["Exit 1"]
CheckExisting -->|No| ResolveEntries["Resolve and validate entries<br/>npm/pypi/oci or HTTP remote"]
ResolveEntries --> Transport{"Transport allowed<br/>and any required consent given?"}
Transport -->|No| End1
Transport -->|Yes| PromptEnv["Prompt Env Vars<br/>(required/secret)"]
PromptEnv --> Plan["Plan client entries and placeholders"]
Plan --> Preflight["Check all client policies<br/>and snapshot configs"]
Preflight --> Secrets["Persist encrypted secrets<br/>if requested and needed"]
Secrets --> Store["Record intended clients in ~/.mcpm/servers.json<br/>name, version, clients, installedAt"]
Store --> WriteConfig["Write each config under lock<br/>and capture its rollback receipt"]
WriteConfig --> Output["Output Result<br/>JSON or human"]
WriteConfig -->|Failure| Rollback["Attempt rollback<br/>Keep tracking if config recovery is uncertain"]
Rollback --> End1
Output --> End4["Success"]

style Fail fill:#ffcccc
style End1 fill:#ffcccc
style FailExisting fill:#ffcccc
style End3 fill:#ffcccc
style Trust fill:#ccffcc
style WriteConfig fill:#ccffee
style Store fill:#ccffee
```

### Secrets resolution data flow (`--secrets keychain`)

With `--secrets keychain`, mcpm encrypts environment values marked secret and writes
placeholders for those values into client configuration. Other environment values
pass through; plaintext mode remains the default. Guard resolves placeholders in
memory before spawning the child. This does not prevent the child from writing or
transmitting the decrypted values, or remove earlier plaintext copies/backups.
Without guard, placeholders remain literal strings.

```mermaid
flowchart TD
    A["User runs<br/>mcpm install<br/>with --secrets keychain"] -->|prompts for API key| B["Secret value entered"]
    B -->|planKeychainSecrets| Plan["Derive the keychain ID and<br/>prepare placeholders in memory"]
    Plan --> Preflight["Check all client policies<br/>and snapshot configs"]
    Preflight -->|setSecretsWithSnapshot| C["Encrypt via AES-GCM<br/>HKDF-derived key from<br/>OS keychain master key<br/>or PBKDF2-derived<br/>machine key fallback"]
    C --> D["Store ciphertext in ~/.mcpm/secrets.enc.json<br/>and capture the encrypted rollback receipt"]
    D --> F["Record intended clients in ~/.mcpm/servers.json"]
    F --> E["Write client config with placeholder<br/>API_KEY = mcpm:keychain:derived-id/KEY"]

    E -->|mcpm guard enable| G["Restart the server in the client<br/>The client starts the guard relay"]
    G -->|at startup| H["resolveEnvPlaceholders<br/>reads declaredEnvKeys"]
    H -->|parse &amp; match| I["Find mcpm:keychain:derived-id/KEY<br/>in child env"]
    I -->|lookup in store| J["Read + decrypt<br/>from secrets.enc.json<br/>Route on k1: prefix<br/>keychain or machine scheme"]
    J -->|inject into memory| K["Child process env<br/>API_KEY = decrypted_value<br/>in-memory only"]
    K -->|pass to child| L["startRelay<br/>spawns guarded server<br/>with plaintext in memory"]
    L --> M["Child can use decrypted values;<br/>later persistence or egress<br/>is outside secret storage"]

    O["Without guard<br/>placeholder remains<br/>literal string"]
    E -.->|if guard disabled| O

    style D fill:#e1f5ff
    style K fill:#c8e6c9
    style F fill:#fff9c4
    style M fill:#fff9c4
    style O fill:#ffccbc
```

### Guard data flow

See the canonical [guard message flow](GUARD.md#full-message-flow). Each direction
is inspected independently. A block drops the frame and returns an error
when replyable. Blocked notifications have no reply. A warning forwards
the original frame. `log_only` contributes pass while retaining its finding.
Tool pins are first-observation TOFU, not install-time approval.

### OS confinement (F1 — released v0.16.0)

The relay optionally applies a macOS Seatbelt profile to the spawned server via
`guard/confine/`. Profile derivation, backend rendering and spawn decisions are
separate modules; the enrollment store and wrapper marker bind the selected
profile. Enrollment alone does not prove a confined launch.

Use the canonical [confinement reference](GUARD.md#os-confinement---confine) for
profile permissions, enrollment, marker tokens and hybrid/fail-closed conditions.
Configured credentials still reach the child, and network-enabled launchers can
send accessible data. The [CI section](#cicd) describes the macOS enforcement job.

## Configuration

### Local state directory

```
~/.mcpm/
├── servers.json                  — installed server registry (name, version, clients, install date)
├── aliases.json                  — short aliases for server names
├── secrets.enc.json              — AES-GCM credentials (keychain and machine-derived entries can coexist)
├── pins.json                     — Guard tool pins and optional handshake pins
├── pins.json.integrity           — sha256 sidecar over pins.json
├── guard-policy.yaml             — user overrides (mute/pause)
├── guard-policy.yaml.integrity   — sha256 sidecar over guard-policy.yaml
├── guard-confine.yaml            — confinement enrollment profiles, separate from runtime enforcement
├── guard-confine.yaml.integrity  — SHA-256 sidecar (mismatch rejects the store, see launch rules above)
├── sandbox/<name>-<hash>/        — per-server scratch directory (see scratch_dir in guard-confine.yaml)
├── guard-unguarded.json          — H9 consent record for un-wrappable (HTTP/SSE) servers the user allowed
└── guard-events.jsonl            — append-only event log (parse with jq)
```

For new profiles, Guard derives the [scratch directory](GUARD.md#the-standard-tier) from
the sanitized server name and the first eight hexadecimal digits of the
original name's SHA-256 hash.

Adapter mutations lock the complete read-modify-write transaction for each
configuration path. `update`, `up`, `guard enable` and `guard disable` compare
the planned server entry under that lock before overwriting it. Changes to
other servers are preserved.
A lock release failure warns without changing the write result.
`BaseAdapter.writeAtomic` rejects a changed file identity
before commit, stages each write at a writer-owned sibling path and saves
existing configuration text to `<config>.bak` only if that backup is absent.
Valid UTF-8 text retains its formatting and comments. Decoding can replace
invalid byte sequences. Later adapter writes leave the backup untouched, so it
may predate the change you want to undo.

For CLI installs, each adapter captures the original bytes and the committed
content and file version under the config lock. Before issuing a rollback
receipt, it checks that the destination still has the staged file's device,
inode, size and modification time. If installation fails, rollback
reacquires that lock. It restores the original bytes or removes a newly created
file only when the content and version still match. An already restored file
needs no write. Once all clients are confirmed restored, mcpm restores prior
encrypted values only if the batch still matches the install write. If client
recovery is uncertain, mcpm keeps the store record and leaves the encrypted
batch untouched because a client may still reference its placeholders.
It [reports the affected clients](CONTRACTS.md#--json-output-mostly-unstable-for-now)
and whether it skipped secret rollback.

Before applying a batch, `guard enable` and `guard disable` separately attempt
to snapshot each affected config as `<config>.guard-enable.bak` or
`<config>.guard-disable.bak`. A failed batch snapshot does not stop the operation.

### Client config paths

[Client path resolution](../src/config/paths.ts) selects the native configuration file for each platform. The [adapters](../src/config/adapters/) own each client's configuration format.

Cursor and Gemini park disabled definitions in `_mcpmDisabledServers` outside
the active map and retain logical inventory for mcpm. Enable restores the managed
user-global definition. This does not stop running peers or override native
approval/exclusion state or independently supplied project definitions. Gemini's
older `disabled:true` entries need `mcpm disable` again to move them into parked
storage. See [Cursor validation](CURSOR-CLIENT-VALIDATION.md) and
[Gemini validation](GEMINI-CLIENT-VALIDATION.md) for measured scope and limits.

The base client adapter writes a temporary file and renames it into place.
On POSIX systems it requests mode `0o600` for the new file and `0o700` when
creating parent directories. Existing directories keep their permissions.

## Testing

- **Framework**: vitest with `@vitest/coverage-v8`
- **Coverage thresholds**: lines 80%, branches 75%
- **Test locations**: `src/__tests__/` (commands, config, output, registry, server, smoke, stack, store) + colocated `*.test.ts` (registry, scanner, stack, guard — `src/guard/__tests__/`)
- **Approach**: injectable `fetchImpl` for registry tests (no network calls), temp directories for config adapter tests

Run tests:

```bash
pnpm test              # run all tests
pnpm test:coverage     # run with coverage report
pnpm test:watch        # watch mode
```

## CI/CD

### CI (`ci.yml`)

Runs on push to `main` and pull requests. Matrix: Node 24, 26. All GitHub Actions are SHA-pinned.

Steps: `pnpm install --frozen-lockfile` → `typecheck` → `build` → native harness
self-checks (no VM/accounts) → `test:coverage`
→ `scripts/probe-coverage-thresholds.sh` (the coverage threshold must still fail a build)
→ `typecheck` again against `@types/node` for that leg's own Node major (the pinned
`@types/node` tracks the engines floor, so the first typecheck only describes Node 24).

A second job, **`confine-macos`**, runs on `macos-latest` and executes
`pnpm dogfood:confine` (`scripts/dogfood-confine.sh`) — a hermetic end-to-end run of the
F1 `--confine` sandbox against real macOS Seatbelt enforcement under a throwaway `$HOME`.
The ubuntu matrix structurally cannot exercise `sandbox-exec`, so this leg is what keeps
the flagship enforcement path CI-verified.

The **`protocol-sandbox`** job separately runs the pinned published stdio
compatibility matrix and a fresh packed candidate matrix. Its launcher checks
and synthetic evidence uploads are defined in `ci.yml`; a baseline pass alone
does not validate candidate code. See [protocol validation](PROTOCOL-VALIDATION.md)
and [candidate serve validation](SERVE-PROTOCOL-VALIDATION.md) for coverage.

### Publish (`publish.yml`)

Runs on `v*` tag push. Builds, tests, and publishes to npm as `@getmcpm/cli` with
provenance. A separate `registry` job then runs `mcpm publish --github-oidc` to
(re-)list the version on the official MCP registry, authenticating via a minted
GitHub Actions OIDC token. For npm authentication, the `publish` job uses
Trusted Publishing via OIDC (`id-token: write`) without an `NPM_TOKEN`.
For GitHub Release creation, the same job has `contents: write` and passes
`github.token` to the GitHub CLI as `GH_TOKEN`.

On the tag-push path that `registry` job first POLLS npm for up to 5 minutes (30 attempts, 10 s
apart) until npm's read path actually serves the new version, and FAILS CLOSED naming the
`workflow_dispatch` recovery if it never does — the MCP registry validates the npm
coordinate before listing it, and v0.40.0's first-ever run lost that race.

The workflow also accepts a `workflow_dispatch` trigger (a version string input) that
runs ONLY the `registry` job, verifying the given version is already live on npm before
re-listing it — for recovering a registry listing independently of a new npm release
(e.g. when the `registry` job was skipped by a `publish`-job failure that happened
after `pnpm publish` itself had already succeeded).

