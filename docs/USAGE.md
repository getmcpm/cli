# CLI workflows and command index

Use `mcpm <command> --help` for the current options and flags. Search results show
registry lifecycle status. The CLI's `info` displays selected registry
metadata. Its text summary omits runtime arguments and remote header
requirements. `mcpm info <name> --json` includes those fields when present
but omits the registry's lifecycle explanation (`statusMessage`).
Use `mcpm why <name>` for a trust score and its breakdown. The separate MCP tool
[`mcpm_info`](CONTRACTS.md#mcp-tool-result-shapes) includes scored evidence. Installation
changes client configuration; runtime inspection requires explicit `guard enable` and a
server restart. See [trust](TRUST.md) and [guard](GUARD.md).

`mcpm install` does not run a server health check. The compatibility flag
`--skip-health-check` has no effect. Declining confirmation exits 0 without
writing client configuration. Check the installation result before assuming
the server was added.

## Stacks and CI

Use `mcpm export` to draft a stack from client configurations. Run
`mcpm export --preflight` first and inspect the [coverage and duplicate
report](CONTRACTS.md#export---preflight-schema-version-1). Resolve any
omissions, unreadable sources or conflicts before exporting. If `stackError`
is `unrepresentable-stack`, reduce the combined declarations to fit the stack
limits of 256 servers and 1 MiB of YAML before retrying.

Even with `ready: true`, export keeps only the first readable definition
for each name. It copies a nonempty `url` field. Otherwise it writes
`version: latest` and drops the launch command and arguments. In particular,
a Gemini CLI entry with only `httpUrl` loses its endpoint and becomes a
registry declaration. Check the draft against the original client config
before locking. Environment keys become required declarations with inferred
secret flags. Their values are omitted. Review URLs before sharing the file.

**Check Cursor URL entries before applying the stack.** Export drops HTTP
headers. When `mcpm up` installs a URL server, it ignores that entry's
environment declarations and replaces the same-named Cursor definition
with just the URL. Even with `--frozen`, this can remove headers and
environment settings the server needs. Save the original definition and
check those settings separately. `mcpm diff` can report a match after
they disappear.

In a directory without an existing `mcpm.yaml`, run `mcpm export > mcpm.yaml`.
Check that the names resolve to the intended registry listings, choose
versions, and review the environment declarations and policy. Account for
any custom launch arguments separately. Run `mcpm lock` to resolve the
versions and record trust snapshots.

**Check the lock file even if `mcpm lock` fails.** When adding a new server
to an existing lock, mcpm can write the replacement and then exit 1 while
reporting provenance changes. Compare the file with the previous reviewed
lock before retrying.

After locking succeeds and you review the result, use `mcpm up` to apply
the stack. Inspect the warnings and run `mcpm diff` to compare configured
and declared state.

Stack policy is optional. For registry entries, `mcpm up` applies
`policy.minTrustScore` only when set. It compares the rounded percentage
(`score / maxPossible × 100`) with the minimum. A score of 48/80 meets a
minimum of 60. Separately, `blockOnScoreDrop: true` compares native evidence
against the locked trust snapshot when present. `mcpm export` omits the
minimum, disables score-drop blocking and sets a 24-hour release cooldown.
Setting `policy.minReleaseAgeHours` enables an age requirement for registry
entries. The CLI uses the configured number of hours. During installation
and preview, `mcpm_up` uses 24 hours even if the stack specifies a shorter
or longer period. See [release age and startup findings](TRUST.md#release-age-and-startup-findings).

The MCP tool `mcpm_up` also enforces its own [trust floor](TRUST.md).
It does not resolve stack variables from the process environment or the
working directory's `.env` file and cannot prompt. A required variable
without a declared default can therefore fail installation even when a
preview succeeds. Review the stack and obtain separate authorization
before using the CLI with the same stack and profile.

The CLI's `mcpm up` installs URL entries only into a detected Cursor config
and requires consent for unguarded transport. The `mcpm_up` tool blocks URL
entries even with stack consent.

Locks record the MCP publication version separately from the actual package version.
`up` verifies the locked package tuple before writing client configuration that
selects the npm/PyPI version or explicit OCI tag/digest for the client to launch. Old locks without package-version
evidence need `mcpm lock` again. OCI tags remain mutable, and integrity checks compare
registry records; mcpm does not intercept the bytes that package managers download at
launch.

The identifiers/versions below are illustrative; replace them with candidates and
versions you have assessed with `search`/`info`/`why`.

```yaml
version: "1"
policy:
  minTrustScore: 60
  blockOnScoreDrop: true
servers:
  io.github.acme/filesystem-mcp:
    version: "^1.0.0"
  io.github.acme/github-mcp:
    version: "1.2.3"
    env:
      GITHUB_TOKEN: { required: true, secret: true }
```

### Scaffold a stack file

Start a new project's MCP setup in one command. `mcpm init` writes a starter `mcpm.yaml`
you fill in with servers from `mcpm search`.

```
$ mcpm init

Created mcpm.yaml.

  Next steps:
    mcpm search <query>   find MCP servers in the registry
    edit mcpm.yaml        add them under `servers:`
    mcpm lock             resolve and lock versions
    mcpm up               install from the stack file
```

It refuses to clobber an existing `mcpm.yaml` (pass `--force` to overwrite). mcpm
deliberately doesn't ship curated packs — blessing specific community servers is a trust
decision a security tool shouldn't bake in.

Commit `mcpm.yaml` and `mcpm-lock.yaml`. Use `mcpm verify` in CI without
client configs. Even with `--dry-run` or an empty stack, `mcpm up` needs
at least one detected client config. It checks for clients before selecting
servers by profile. With a nonempty selection, `up --frozen` checks integrity
and provenance before installation but can create a missing lock first.
If an existing reviewed lock is required,
run `mcpm verify && mcpm up --frozen` with the reviewed files in place.
Review drift instead of automatically re-locking it. Check `mcpm verify --json`
for coverage, including `unenforceable` entries. A successful run can verify
zero npm packages. After `up`, inspect warnings, skips and each target
configuration. Even with `--ci`, a registry server can count as installed
when only one client write succeeds. See the [verification
Action](../.github/actions/mcpm-verify/README.md) and [versioned
contracts](CONTRACTS.md) for failure and coverage semantics.

For a custom stack, use the same `--file` path for `lock`, `verify`, `diff` and
`up`. Replace `<same-stack-path>` in recovery messages with the original stack
path, for example `mcpm lock --file "team stack.yml"`. Locking writes a lock for
the whole stack. Review that change before retrying the original command
with all its options, including any `--profile`, `--dry-run` and `--check-shadowing`.
A profile selects matching servers plus every server without a `profiles`
field, even if the profile name matches no declaration.

With `mcpm up --strict`, any declaration in the selected stack protects the
name from removal, even under another profile. An empty selection or
`--dry-run` skips removal planning entirely. Otherwise, mcpm considers
readable entries absent from the whole stack for removal. Interactive runs
ask before each removal unless you pass `--yes`. With `--ci`, mcpm refuses
a removal unless you pass `--yes` and never prompts. **A blocked or failed
installation can still be followed by removals.** Review undeclared entries
in every detected client before authorizing removals.

Treat `mcpm diff` as a starting point for checking registry versions. It
compares a version or image tag extracted from the first readable entry
with the locked MCP publication version. These can differ even for the
intended package. Trust scores are snapshots from the lock.

**Check PyPI versions manually.** `diff` cannot extract the version from
the `identifier===version` argument mcpm generates for `uvx`. A different
version can still produce `match` with `package version not verifiable`.
Compare each client's launch arguments with the locked `packageVersion`
when available.
See [comparison coverage](CONTRACTS.md) for JSON and URL rows.

`--check-shadowing` compares stored tool names in `~/.mcpm/pins.json` for the
selected servers. A renamed or removed tool can leave an obsolete pin.
Compare the stored names with current tool lists before retrying. The check
cannot assess servers without pinned names.

`mcpm audit --report-json` emits separate versioned coverage evidence for the
mcpm store and latest registry metadata. Consume inventory/check states and
findings together; empty inventory and unavailable checks never prove safety.
An explicitly configured external scanner can execute. See [the report contract](AUDIT-REPORT.md).

The CLI audits records in the mcpm store. Servers configured only in a client
can be absent from that inventory. With an empty store, both `mcpm audit --json`
and `mcpm audit --sarif` print plain text and exit 0. Use `--report-json` for
an explicit empty-inventory result.

Before using `mcpm audit --fix`, run `mcpm audit --report-json` separately.
If `inventory.state` is `incomplete`, resolve the inventory issues first.
**Do not use `--fix` with duplicate names** (`duplicate-name` in
`inventory.issues`). Removing one record can delete every store record with
that name and exit 0 while an unassessed client remains configured. One
record listing multiple clients is distinct from multiple records sharing
a name. The report is a snapshot and does not lock the store for a later fix.

**An accepted threshold can select every npm server for removal.** Audit
compares raw scores with `--min-trust`. Without external scanner credit,
it accepts thresholds of 61 and 62 even though an npm listing tops out at
60. With credit for every row scored by `--fix`, it accepts 81 and 82 even
though an npm listing tops out at 80. Review the candidate list before
confirming and avoid `--yes` during review.

If audit rejects the threshold, check each server's `checks.external` in
the report. A scanner can succeed for one server and fail for another,
which leaves the [model ceiling](CONTRACTS.md#audit-removal-threshold) at
62 for the run. Investigate missing coverage before retrying. In v0.54.10
the suggested threshold can itself be rejected.

For GitHub code scanning, capture `mcpm audit --sarif > mcpm.sarif` and retain
the exit code. Upload only a valid SARIF 2.1.0 report, including when risky
findings cause exit 1. An invalid or missing report leaves coverage unknown.
Registry failures can also produce exit 1 with valid SARIF and zero findings.
Check `mcpm audit --report-json` for explicit coverage on a separate run.
Combining `--sarif` with `--fix` exits 2. See the [audit contract](CONTRACTS.md).

### Importing and comparing client entries

`mcpm import` groups readable entries by server name. For each name the
preview uses the first listed client's nonempty `url` field or falls back
to its command and arguments. Only new names receive an offline scan,
using the server name, arguments and environment key names from that
definition. Seeing a URL in the preview does not mean it was checked.
The offline scan inspects neither endpoint URLs nor header values.
Gemini's `httpUrl` is omitted even from the preview, so an entry with only
that field displays `(no command)`.

Other clients can use different definitions. Review each copy or narrow
the import with `--client <id>`. Review flagged configurations locally.
`mcpm audit` checks registry metadata separately and cannot repeat the
offline import scan.

Import records the name, contributing clients and an `unknown` version.
It skips names already tracked. A local name such as `demo` can be imported
but fails the [audit report's inventory rules](AUDIT-REPORT.md). Registry
lookups and updates also depend on the name resolving to a suitable listing.

`mcpm sync` and Doctor compare presence, command, ordered arguments, `url`
and environment and header key sets. Check `httpUrl`, environment and
header values, and enabled state separately. See [Doctor evidence](CONTRACTS.md#doctor-evidence)
for the limits of cross-client comparison.

### Removing a server from one client

`mcpm remove <name> --client <id>` limits configuration edits to that client.
After removing the entry, mcpm deletes **all store records with that name**
across clients. This includes a single record listing several clients. The
MCP tool `mcpm_remove` applies the same rule with its `client` argument.
Other clients can keep their entries even though CLI `audit`, `update` and
`outdated` no longer see them. Use `mcpm list` to check client configurations
and review any warnings about unreadable entries.

## Commands

| Command | Description |
|---|---|
| `mcpm search <query>` | Search the MCP registry for servers |
| `mcpm install <name>` | Install an MCP server from the registry |
| `mcpm info <name> [--json]` | Show selected registry metadata for an MCP server |
| `mcpm list` | List all installed MCP servers across detected AI clients |
| `mcpm remove <name>` | Remove client entries and clear all store records with the same name |
| `mcpm audit` | Assess servers in the mcpm store. See the inventory and output limits above. |
| `mcpm update` | Check for and apply publication version changes to servers in the mcpm store. Check each client after updates, including [partial writes](CONTRACTS.md#partial-updates). Verify the direction of changes between non-SemVer labels. |
| `mcpm outdated` | Show version drift for servers in the mcpm store (use `mcpm audit` for current security findings) |
| `mcpm secrets` | Manage AES-GCM encrypted credentials. Each value can use an OS keychain key or a machine-derived fallback that guards only against casual inspection. A store can contain both. `mcpm secrets migrate` upgrades readable legacy entries when the keychain is available. |
| `mcpm publish scaffold` | Create a .mcpm-publish.yaml manifest interactively |
| `mcpm publish check` | Preview the trust score and submission locally. `--json` emits the request body. `--registry` has no effect on this preview. |
| `mcpm publish` | Submit to the official MCP registry (requires `GITHUB_TOKEN`/`MCPM_TOKEN`, or `--github-oidc` in GitHub Actions with `id-token: write`) |
| `mcpm scope <project-root>` | Read-only source metadata (`--json`). Claude Code (default) and `--client vscode` include instruction candidates; `--client codex` inventories two fixed TOML sources and declared tool restrictions; [coverage and unknown states](PROJECT-SCOPE.md) |
| `mcpm review-artifacts <before.tar> <after.tar> --profile <profile>` | Compare explicit local USTAR Agent Skills or Claude plugin snapshots, with byte/mode changes, declarations, literal references and coverage gaps (`--json`); [format and limits](ARTIFACT-REVIEW.md) |
| `mcpm doctor` | Check MCP setup health and report issues (`--json` structured model, `--report` redacted paste-for-bug-reports snapshot) |
| `mcpm init` | Scaffold a starter `mcpm.yaml` stack file in the current directory |
| `mcpm disable <name>` | Disable an MCP server without removing it from config |
| `mcpm enable <name>` | Re-enable a previously disabled MCP server |
| `mcpm import` | Track new names. The preview and offline scan use the [first listed client](#importing-and-comparing-client-entries) for each name. |
| `mcpm alias` | Create short aliases for long MCP server names |
| `mcpm export` | Draft a stack without launcher arguments or environment values. Use `--preflight` for a read-only JSON coverage report. |
| `mcpm lock` | Resolve versions and create mcpm-lock.yaml with trust snapshots (+ npm provenance identity, WARNs on drift) |
| `mcpm up` | Apply the selected stack entries with trust checks. Review skips and client warnings. |
| `mcpm verify` | Check applicable lock integrity, provenance and stack coverage without clients. Inspect coverage with `--json`. |
| `mcpm diff` | Compare configured servers with the selected stack and lock. Registry version checks use only the first readable entry. |
| `mcpm sync` | Compare presence and selected fields across readable configs. `--check` exits 2 for drift or unreadable input. |
| `mcpm completions <shell>` | Generate shell completion scripts (bash, zsh, fish) |
| `mcpm why <name>` | Explain a server's trust score (breakdown of all components) |
| `mcpm serve` | Start mcpm as an MCP server (stdio transport) |
| `mcpm guard enable` | Wrap detected client configs with the inspection relay; Claude Code stdio gets a [file-policy preflight](MANAGED-POLICY-VALIDATION.md), with host coverage unknown |
| `mcpm guard disable` | Unwrap recognized server entries in place. This does not restore a backup file. |
| `mcpm guard status` | Show recognized wrappers and configuration issues by client. Tool pins are outside this report. |
| `mcpm guard demo` | Run the synthetic prompt-injection scenario (visible block) |
| `mcpm guard accept-drift <server>` | Preview a pin change with `--new-hash` or `--remove`. Applying it requires `--yes`. |
| `mcpm guard mute <signature-id>` | Ignore a signature for all servers using the policy. New sessions check `--for <duration>` at startup. |
| `mcpm guard unmute <signature-id>` | Remove the shared override. Restart affected servers to reload policy. |
| `mcpm guard pause` | Pause inspection for new sessions; restart to load or clear pause |
| `mcpm guard cleanup` | Preview orphaned tool pins. Use `--yes` to prune them. Handshake pins and wrappers are unchanged. |
| `mcpm guard inspect [file]` | Run the signature catalog over MCP JSON-RPC frame(s), offline — no relay, no server |
| `mcpm guard list-signatures` | Show the shipped OWASP MCP Top 10 signature catalog |
| `mcpm guard doctor-confine` | Report sandbox-backend availability and which servers are enrolled in confinement (`--json`) |
| `mcpm guard reset-integrity` | Review the selected file first. Regeneration of the pins or policy integrity sidecar requires `--yes`. |

Run `mcpm <command> --help` for options and flags.
