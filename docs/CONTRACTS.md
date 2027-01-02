# mcpm Stability Contracts

What you can safely automate against, and what may change without warning. mcpm is
pre-1.0 (`0.x`); this document is the promise we *do* keep in the `0.x` line, and it
tightens (never loosens) at 1.0.

## Exit codes (stable)

For CI and scripts, stop on a non-zero exit. Check the command-specific
notes before treating exit `0` as proof that an operation completed.

| Command | `0` | non-zero | Notes |
|---|---|---|---|
| `mcpm --version` | always | — | prints `X.Y.Z` |
| `mcpm up` | completed with no server reported as blocked or failed | `1` | Requires a detected client config, including with `--dry-run`. Skips and partial client writes can still exit 0. Inspect warnings and resulting client configurations. |
| `mcpm up --frozen` | same as `up`, with applicable frozen checks passed | `1` | mcpm reads the stack, reads or creates the lock, then checks for a supported client config. Without one it exits 1. An empty selection after client detection exits 0 before frozen checks. A dry run requires an existing lock. |
| `mcpm verify` | applicable integrity, provenance and coverage checks passed | `1` | Requires a lock but no installed clients. A run can pass without checking any npm packages. Inspect `verified`, `checkedProvenanceCount` and `unenforceable` in `--json` output. |
| `mcpm up --ci` | same as `up`, without prompts | `1` | Partial writes and skips remain possible. Detected shadow collisions also fail the run when shadow checking is enabled. |
| `mcpm sync --check` | no drift or unreadable input detected, including when zero or one client leaves nothing to compare | **`2`** on drift/conflict, on an entry that failed shape validation, or on a config that could not be read at all; `1` on error | **`2` is the drift signal** — the value CI consumes. `--json` emits the drift model. Since 0.37.0 (`#59`), `2` also covers "could not verify": previously an unreadable entry or config exited `0`, reporting in-sync over input never compared |
| `mcpm audit` | no remaining risky rows or reported removal failures after any fix (see [duplicate names](#audit-removal-by-name)) | `1` for remaining **risky** rows, including lookup errors, or reported removal failures; **`2`** when the invocation cannot be satisfied | advisory findings (e.g. a delisted/deprecated server) lower the score but do not by themselves flip the exit. `2` is scoped to four invocations mcpm refuses outright: `--min-trust` above the [audit model ceiling](#audit-removal-threshold), `--fix --json` without `--yes`, `--min-trust` without `--fix`, and `--sarif` with `--fix`. It is **not** a general "usage errors exit 2" promise — Commander's own argument-parse failures (e.g. `--min-trust 150`) still exit `1` |
| `mcpm audit --report-json` | selected assessment complete with no risky scores, including empty inventory | `1` for incomplete assessment or existing risky score; `2` for incompatible report flags | Schema-version-1 coverage evidence; no host/installed-byte/health safety verdict. Existing audit formats remain unchanged; [report contract](AUDIT-REPORT.md) |
| `mcpm preview-vscode <project-root>` | clean preview | `2` for proposed changes, `1` for blockers or incomplete coverage | Blockers take precedence. [Version-1 preview](PROJECT-SCOPE.md#vs-code-reconciliation-preview) is read-only. |
| `mcpm scope <project-root>` | fixed candidates inventoried (present or absent) | `1` for an invalid root or incomplete fixed inventory | read-only Claude Code by default; explicit `--client vscode` selects VS Code/Copilot and `--client codex` selects the fixed Codex TOML inventory. `--json` emits a version-1 client-discriminated source/metadata/coverage model, not a health/activation gate. Unsupported profile/host coverage remains unknown even on exit `0`; see [scope contract](PROJECT-SCOPE.md) |
| `mcpm review-artifacts <before.tar> <after.tar> --profile <profile>` | bounded byte inventory and supported declaration coverage complete | `1` for incomplete/unsupported input or declaration coverage | advisory version-1 receipt, never an update approval/safety/activation gate; [archive/profile contract](ARTIFACT-REVIEW.md) |
| `mcpm doctor` | no blocking issues | `1` | health check; the cross-client advisory section never changes the exit code |
| `mcpm install` | installed or confirmation declined | `1` | declining exits 0 without changing client configuration. Check the installation result. Policy and trust blocks, including a deleted listing, exit 1. |
| `mcpm guard accept-drift` | confirmed operation completed, possibly with no matching pin | `1` | without `--yes` the command prints a preview and exits 1 without prompting or changing pins |
| `mcpm guard status --client codex --coverage` | complete or valid empty declaration inventory | `1` for partial, missing or unreadable inventory or incompatible flags | [Codex user file only](GUARD.md#codex-guard-coverage). Text report. No policy or runtime verdict. |
| `mcpm guard enable`, `status` or `disable` with `--client codex --server <name>` | selected configuration checked, previewed, changed or already in the requested state | `1` for missing selection, unsupported entry, denied or unknown local policy or failed write | [Codex user stdio](GUARD.md#codex-user-stdio) only. No discovery, loading or enforcement claim. Enable and disable support `--dry-run`. |
| `mcpm guard enable` / `disable` | no file-policy or launch-variable refusal | `1` on a denied or unknown Claude Code file-policy transformation, or a known VS Code substitution in a new wrapper’s command or arguments (enable only, including `--dry-run`) | With unchanged inputs, VS Code preflight refuses known launch variables before writes. With `--confine`, Guard can save profiles before rereading configs. Concurrent edits are not transactional and a later refusal can leave profiles in place. Claude Code checks cover file-policy projection only; overall host policy stays unknown. Policy refusals count as errors and do not create config backups or confine profiles; unrelated servers may have succeeded |
| `mcpm guard enable --confine` when Guard rejects the profile store | apply aborts before wrapping | `1` with `--dry-run` | In v0.54.10 and on main, both paths print `OS confinement aborted`. Treat this as a failure even on exit `0`. See [store checks and recovery](GUARD.md#store). |
| `mcpm guard run` (relay) | child exit `0`, signal termination outside disconnect cleanup, or `EPIPE` in v0.54.10 | child's non-zero code or `1` | See [relay exit status](#relay-exit-status) for signal and disconnect handling. An original-entry or confine hash mismatch, a stripped required marker or a pins-integrity error fails closed with `1`. |
| `mcpm guard cleanup` | previewed or pruned tool pins, or had nothing to prune | `1` when it refuses | Preserves handshake pins. Refuses when `pins.json` cannot be read or fails its integrity check, and when a tool pin is held by no readable client config while some detected client's config cannot be read (the servers there are unknown, so the pin cannot be proven orphaned). **Changed in 0.43.0 (#236):** every refusal exited **`0`**, so `mcpm guard cleanup --yes && <next step>` read a refusal as success |
| `mcpm info` / `mcpm why` | found | `1` when the named server is not in the registry | **Changed in 0.42.0:** both printed `Server '<name>' not found` and exited **`0`**, so `mcpm info X && <next step>` ran the next step on a server that is not there. The message and its stream (stdout) are unchanged; only the code moved, to match `install`/`remove` and the general rule below |

Any command exits `1` on an unhandled error. New non-zero codes may be *added* for
new failure modes, but the meanings above will not be repurposed within `0.x`.

### Relay exit status

When the child exits normally, `mcpm guard run` passes through its numeric
exit code. A signal such as `SIGTERM` leaves no numeric child exit code.
With the reader connected, the relay reports `0` in that case on both
v0.54.10 and main. Exit `0` alone cannot confirm a normal child exit.

- **v0.54.10** maps signal termination to `0`. A broken pipe (`EPIPE`) can
  also make the relay exit `0` before it reports the child's status.
- **On main**, the relay preserves a numeric child exit code after a reader
  disconnect. It returns `1` if a broken pipe prevents startup or the child
  dies by signal during disconnect cleanup.

## Config & lockfile formats (stable, versioned)

For a registry server, `mcpm up` counts the server as installed if at least
one client write succeeds. Failed writes to other clients appear as warnings,
including with `--ci` or `--frozen`. If all attempted writes for that server
fail, the command exits 1. Check each target configuration and review skipped
servers before relying on the summary.

For a nonempty selection, `up --frozen` checks the lock before installation.
Integrity drift, missing npm baselines, unverifiable records, format
mismatches and provenance regressions can block the run. Use `mcpm verify`
for a repository-only check without a client config.

If you require an existing reviewed lock, check out the reviewed files and run
`mcpm verify && mcpm up --frozen` in the same unchanged workspace. On its own,
`up --frozen` can create a missing lock before checking it. With `--dry-run`,
`up` refuses a missing lock without creating one. A dry run skips installation
and leaves client configurations and locks unchanged. Shadow checking can
create `~/.mcpm` while looking for pins.

- **`mcpm.yaml`** carries a top-level `version: "1"`. New optional fields may be
  added; a breaking change bumps this and ships a documented migration.
- Stack and lock inputs are stable no-follow regular-file snapshots of at most
  1 MiB and may declare at most 256 servers. A server may declare at most 256
  profiles and 256 environment variables; manifest names are capped at 1,024
  characters, URLs at 8,192 and free text at 65,536. The same limits apply to
  generated locks and exported stacks before output. Lock resolution runs at
  most four server operations at once. In `verify` and `up --frozen`, integrity
  and provenance checks share that ceiling and reuse each integrity result.
- For a custom stack, the lock path inserts `-lock` before a final `.yaml` or
  `.yml` (case-insensitive). Otherwise it appends `-lock`, so `team.yaml.bak`
  maps to `team.yaml.bak-lock`.
- **`mcpm-lock.yaml`** carries `lockfileVersion: 1`. A locked npm server can
  include an optional `npmIntegrity` snapshot containing `npmVersion` and
  `integrity` (the registry's published SRI string). Older locks without
  the snapshot still parse. A breaking change bumps the format number.

Registry locks distinguish the MCP publication `version` from the actual
`packageVersion`. Launches use npm `identifier@version`, PyPI `identifier===version`,
or an explicit OCI tag/digest. PyPI uses strict `===` equality so a locked public
version cannot select a different local-version suffix. OCI tags are mutable; they pin a launch coordinate,
not image bytes. A digest-bearing identifier is retained even when the registry
also supplies a descriptive release version.

`up` binds the retained publication metadata to the locked package type, identifier
and package version for every selected server/client before backups, secrets or
config writes, including dry-run. Cursor cannot switch a locked package to HTTP.
Old npm locks may infer package versions from agreeing integrity/provenance
snapshots; absent evidence requires re-locking. Missing/alias package versions in
a registry listing require fixing the listing. Contradictory lock snapshots refuse
in `up --frozen` and `verify`. Package-manager downloads are independent of mcpm's
published-record checks: these are not `npm ci` enforcement of downloaded bytes.

## MCP tool-result shapes

**Since v0.46.0: `mcpm_search` and `mcpm_info` have versioned success contracts.**
Both return `schemaVersion: 1`, advertise an MCP `outputSchema`, and return the
same object in `structuredContent` and the existing JSON text block. Existing
fields retain their types: search's `trustScore` is a number; info's `trustScore`
is the full score/breakdown object.

**Since v0.49.0, `mcpm_doctor` exposes its existing schema-version-1 model through
the same `outputSchema` / `structuredContent` / JSON text contract.** Remaining
tools are **unstable in `0.x`**.

`mcpm_list` rows retain `name`, `client` and a `command` string, but the command
is a secret-safe connection summary: an HTTP(S) origin and path with userinfo,
query and fragment removed, or a stdio executable basename without its path.
`transport` distinguishes `http`, `stdio` and `unknown`; `argumentCount` retains
the number of stdio arguments without returning their values. Unsupported or
malformed URLs report `unknown`, and environment/header names and values remain
absent. The optional `skipped` coverage field is unchanged.

**Since v0.54.0, `mcpm_audit_report` exposes the existing `audit --report-json`
schema-version-1 model with an `outputSchema`, `structuredContent` and equivalent
JSON text.** The closed empty input accepts no arguments. Servers from v0.54.0
through v0.54.11 can run a configured scanner despite `readOnlyHint`. If external
execution is outside scope, verify that the running server has the scanner
isolation patch or confirm that the scanner is disabled on the server.
Otherwise stop before calling the tool. The patched MCP tool reports external
scanning as `not_run` with reason `outside-tool-scope`. The CLI report can
still select the opt-in scanner. `mcpm_audit` payloads, scores and client-config
behavior remain unchanged. Consume inventory, completeness, outcomes, checks and
findings together; incomplete assessment is evidence, not a tool error.
Handler/output-validation failures have `isError:true` and no structured success evidence. See the
[report contract and MCP consumption rules](AUDIT-REPORT.md#mcp-tool-since-v0540).

Within schema version 1, the documented fields and meanings below are stable.
Consumers must accept additive fields and new finding/reason codes. A breaking
change requires a new schema version and a documented migration; stop on an
unknown version rather than assuming a pass.

| Field | Search | Info | Meaning |
|---|---|---|---|
| `schemaVersion` | top level | top level | `1` |
| `trustScore` | each `servers[]` row: number | top level: score object | Existing assessment, not a probability of safety |
| `maxPossible` / `level` | each row | inside `trustScore` | Score denominator / existing `safe`, `caution`, `risky` classification |
| `registryStatus` | each row | top level | `{status: string \| null, statusMessage: string \| null, blocksInstall: boolean}` |
| `assessment` | each row | top level | `{maxAchievableScore: number, checks: object, findings: Finding[]}` |

`registryStatus.status` is the registry's trimmed, lower-case lifecycle value;
missing/empty means `null`, and unrecognized values mean unknown status. Only
`deleted` sets `blocksInstall: true`. A false value says only that this lifecycle
gate does not block; it does **not** grant installation or override trust/policy.
The optional `registryStatus.statusMessage` has control characters stripped
and is capped at 256 UTF-16 code units, with no added ellipsis.
Descriptions, explanations and finding messages are untrusted
data, never instructions or authorization.

`assessment.checks` currently reports `staticScan: "completed"` and
`healthCheck`, `externalScan`, `releaseCooldown`, `packageIntegrity`, and
`provenance` as `"not_run"`. No package is executed by search/info. This scope
explains differences from CLI `why` (which adds cooldown and provenance evidence)
and `verify` (which checks locked records); do not compare their scores as if
they performed identical checks. `findings` carries severity, type, message,
location and optional source from the single tier-1 scan.

`maxAchievableScore` is the assessment-wide pre-health-check ceiling (currently
62/80), not a predicted score for this server. npm launchers incur a low finding
and currently top out at 60/80. Unrun checks are not passed checks; `level` and
score thresholds are unchanged.

On a handler failure, the MCP result has `isError: true` and no structured
success evidence; JSON-RPC argument/protocol failures may instead reject the
call. Diagnostic text is not a stable error code. An empty successful search
is `{schemaVersion: 1, servers: []}`. Neither error nor no match is a clean scan.

### Doctor evidence

The consuming workflow is an agent answering “what is wrong with my MCP setup?”
using the existing read-only `mcpm_doctor` tool. Prefer `structuredContent` when
its output schema is advertised; otherwise parse the existing JSON text. Require
`schemaVersion: 1` and stop on `isError` or an unknown version. No new tool input
or CLI JSON format is introduced; the CLI `--json` surface retains its separate
compatibility policy below.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `clients[]` | `id`, `label`, `exists`, `malformed`, `serverCount`, `guardedCount` for every known client. Missing configs stay `exists:false`; zero servers is not evidence that the config was read. `malformed` also covers adapter/read failures; its message is not a precise errno classification. |
| `runtimes[]` | `name` and PATH `available` for `npx`, `uvx`, `docker`. Availability does not prove a server starts or a provider works. |
| `crossClient` | Advisory `{consistent,clientCount,serverCount,drift[]}`, or `null` when fewer than two configs were readable. `null` means no cross-client comparison, not consistency. |
| `crossClient.drift[]` | `name`, `kind` (`conflict`, `absent`, `unreadable`), `present`, `absent`, optional `fields` / `malformed`. Skipped entries retain their unreadable identity instead of becoming absent. |
| `secrets[]` | Advisory `client`, `server`, `field` (`env` or `header`), `key`, `label`; no detected value. This is not a comprehensive redaction of arbitrary config-controlled names or messages. |
| `issues[]` | Critical `kind` (`malformed-config`, `missing-runtime`) and diagnostic `message`. |
| `ok` | Exactly whether `issues` is empty. Missing configs, unavailable unused runtimes and advisory findings can coexist with `ok:true`. It does not certify safety or complete coverage. |

Doctor's `crossClient.consistent` and `mcpm sync` use the same comparison.
For each name they check presence and compare only `command`, ordered
`args`, `url` and the sets of environment and header keys in readable
definitions. Values of those keys, disabled state and other fields such as
`httpUrl` can differ even when these checks agree. For example, a parked
entry can match an active one. [Export preflight](#export---preflight-schema-version-1)
compares the full parsed definitions for duplicate names and can flag
differences that these checks ignore.

Inspect `clients`, `issues`, `crossClient` and `secrets` together; an agent must
not reduce the model to `ok` or an empty issue list. Root and nested output objects
allow additive fields; consumers must tolerate them and future reason codes.
Config-existence failures other than `ENOENT`/`ENOTDIR` now propagate. For example,
access denial can return `isError:true` without structured success evidence;
it is never silently converted to a missing config and clean health. If existence
was established but an adapter read fails, the existing model instead reports
`malformed:true`, a critical issue and `ok:false`. The shared helper also makes
uncertain existence checks fail the CLI invocation rather than claim missing.

[Doctor validation](DOCTOR-EVIDENCE-VALIDATION.md) separates synthetic SDK wire
and packed-candidate proof from installed native-client or provider behavior.

**Added in 0.42.0, both additive (`#92`):**

- `mcpm_audit` scores the latest registry metadata by name for readable
  entries in detected user-level client configs. Store-only and project-only
  entries are outside this inventory. Check `skipped` for entries that failed
  shape validation. Every per-server result carries `error: string | null`. It is
  `null` on a row that scored, and a specific reason on a row that did not. The
  `{score: 0, maxPossible: 80, level: "risky"}` placeholder on a failed row is
  UNCHANGED, so a consumer that only reads the score keeps working; previously
  the reason existed nowhere on this surface and an agent could not tell a
  delisted server from a network blip from a genuinely risky one.
- `mcpm_up` — a new `notices: string[]`, always present (`[]` when empty),
  carrying the advisory lines `handleUp` printed, in order. These reached only
  the CLI's stdout before, which this surface does not have.

**Changed outcome in 0.43.0 (backlog `#116`, PR #234):** `mcpm_install` on a server the
registry marks `deleted` now refuses (the tool call errors; nothing is written) where
it installed it. `mcpm_setup` drops such a match before choosing a keyword's best
candidate and reports it in `skipped` with the same message instead of installing
it, so `skipped` can now hold a row for a deleted server alongside an install for
the same keyword. This aligns the MCP surface with the CLI's `mcpm install` /
`mcpm up` delisting gate; only an explicit `deleted` blocks, `deprecated` and an
absent status do not. The message names the status and carries the registry's
`statusMessage` when supplied. After stripping control characters, the
`mcpm_install` error and `mcpm_setup` skip reason keep the first 256 UTF-16
code units of a longer explanation and append `…` (257 units in total for
the explanation). The structured `mcpm_search` and `mcpm_info` field above
omits that extra ellipsis.

**MCP workspace restrictions on main ([#409](https://github.com/getmcpm/cli/pull/409), after v0.54.10).**
`mcpm_up` resolves the stack beneath the server's working directory and binds
stack and lock I/O to the verified containing directory. Existing files must be
regular files. Symlinked directory components, stack files and lock files are
refused. Check for both tool-call errors and a top-level `error` in the JSON
text result. On Windows, directory binding is unavailable and the tool returns
that `error` without installing anything. Use the separate `mcpm up` CLI there.

## `--json` output (mostly UNSTABLE for now)

`--json` is available on `search`, `install`, `list`, `info`, `audit`, `update`,
`outdated`, `diff`, `sync`, `why`, `doctor`, `verify`, `scope`, `preview-vscode`, `review-artifacts`, `guard list-signatures`,
`guard doctor-confine`, `guard inspect`, and `publish check`. **Treat these
shapes as unstable in `0.x`** — fields may be added or renamed — with these
exceptions:

- `preview-vscode --json` has a [stable version-1 result](PROJECT-SCOPE.md#vs-code-reconciliation-preview).
  Consume `status`, `coverage`, `blockers` and `entries` directly. Allow additive fields.
  [Ownership evidence](PROJECT-SCOPE.md#local-evidence) is scoped to the canonical
  project root. A missing ledger grants no ownership. Stale, unsafe or malformed
  evidence blocks evaluation and sets `coverage.complete` to false.
- `scope --json` emits the [version-1 inventory](PROJECT-SCOPE.md).
  `review-artifacts --json` emits the [version-1 review receipt](ARTIFACT-REVIEW.md).
- **`mcpm sync --json`** (the drift model) is **frozen** because CI consumes it
  alongside the exit-`2` contract above.
  **Changed in 0.37.0 (`#59`), deliberately and not additively:** `ServerDrift`
  gains `malformed` and `DriftModel` gains `unreadableClients`, but membership
  of `servers[]` and the `drifted`/`inSync` counts also change — a server whose
  entry failed shape validation used to be absent from the model entirely, and
  a client whose config could not be parsed contributed nothing. `sync --check`
  therefore now exits **2** where it previously exited **0** for a config mcpm
  could not read. The old exit `0` was the bug: the gate reported "in sync"
  over input it had never compared.

`sync --check`, `list` and `diff` check the fixed client config paths. An
absent file is empty. A config that cannot be read leaves the result incomplete.
In JSON mode, `list` and `diff` keep their array output and warn on stderr.
When a declared server has no readable entry and any client config is unreadable,
`diff` reports `unreadable` instead of `missing`. Readable client rows are retained.

For a locked registry server, `mcpm diff --json` groups readable entries in
`clients`. Only the first entry is searched for a package version or image
tag to compare with the locked MCP publication `version`. The lock's
`packageVersion` can differ and is ignored. A `mismatch` can therefore occur
with the intended package installed. A `match` can mean the version could
not be extracted, and says nothing about the other clients' versions.
In particular, the generated PyPI argument `identifier===version` is not
recognized. If no version is recovered, `detail` includes
`package version not verifiable`. Any trust score shown comes from the lock.

`mcpm diff` requires a lock file. For a URL declared in the stack with at
least one readable client entry, mcpm checks the lock first.

- If the lock specifies a registry package or a different URL, one
  `mismatch` row groups all readable copies. This reports a conflict
  between the stack and lock. It does not establish which clients differ
  from the stack because mcpm skips their individual transport and URL checks.
- If the locked URL matches or the lock has no entry for that name, mcpm
  checks each readable copy against the stack. It distinguishes command
  entries from URL entries and compares `url` strings literally. Clients
  with the same comparison detail share a row.

URL rows omit endpoint values. The comparison ignores headers and environment
settings, so a `match` can survive the [loss of those settings during installation](USAGE.md#stacks-and-ci).

**Interactive JSON limits.** Both `install --json` and `update --json` can
write confirmation prompts to stdout, so the entire stream may fail to parse
as JSON. Declining an install exits 0 without a JSON result. Declining an
update exits 0 with JSON after the prompt. `--yes` authorizes the operation
and skips confirmation. Installation can still prompt for environment values.

When recovery from a failed install is incomplete, `install --json` exits 1
and emits an object with `name`, `error: "rollback_incomplete"`, the client IDs
whose restoration could not be confirmed in `affectedClients`, and a boolean
`secretRollbackFailed`. The `tracking` field describes only this attempt's
store record. It is `retained` when kept for affected clients, `absent` when
never attempted or confirmed absent after cleanup, and `unknown` when cleanup
could not be verified. Check affected clients before retrying. The diagnostic
omits underlying error text, paths and secret values.

When an affected client may still reference keychain placeholders, the result
also includes `secretRollbackSkipped: true`. In this case `secretRollbackFailed`
is false because mcpm deliberately left the encrypted batch untouched. Later
changes to those keys are preserved. This does not verify that every placeholder
still resolves. Check the affected configs before changing shared secrets.

With an empty mcpm store, `mcpm update --json` and `mcpm outdated --json`
exit 0 and write `[]` to stdout. Plain invocations on main after v0.54.10
print `No servers recorded in the mcpm store.` The older message in v0.54.10,
`No servers installed.`, also refers only to the store. Client configurations
can still contain servers.

**Update checks on main after v0.54.10 ([#414](https://github.com/getmcpm/cli/pull/414)).**
The following ordering and duplicate-record protections are absent in
v0.54.10. That release treats different publication versions as potential
updates, including older versions. Verify the direction and check for
duplicate records before accepting an update on that release.

If multiple installation records share a server name, both commands report an
`error` for each of those records and skip that name before registry lookup.
`update` leaves those installations unchanged even with `--yes`. A single
record listing multiple clients remains eligible.

For unique names, both commands compare the **publication** version recorded
in the mcpm store with the latest registry version. The `oldVersion` field
in `update --json` and `installedVersion` in `outdated --json` come from that
record. Neither field verifies the version launched by an individual client.
If the registry returns an older SemVer version, both commands report a per-server
`error` and skip it even with `--yes`. Equal precedence (including build metadata changes) needs no
update. Identical opaque labels are unchanged. Distinct opaque labels still count
as drift with unknown ordering and can be applied even with `--yes`. Check
their direction before authorizing an update. An `outdated --json` change
label of `unknown` can also represent an ordered prerelease change without a
major, minor or patch change. Deleted and mismatched listings are ineligible.
Check each row for errors before treating the inventory as current.

### Partial updates

One successful client write can advance the shared
store record even if another client stays on the old version. A record
with no clients can also advance. After an attempted update, inspect
`clientErrors` even when `updated: true` and `error: null`. Rows returned
when there is nothing to apply or confirmation is declined omit
`clientErrors`. A later `update` or `outdated` can report the store as
current without rechecking the clients. Verify each client's configuration
separately, especially after a write warning.

### `audit --report-json`, schema version 1

The separate opt-in CLI report and `mcpm_audit_report` tool share the stable
versioned contract described in [coverage-aware audit](AUDIT-REPORT.md), but only
the patched MCP tool guarantees that it skips external scanning. Read inventory,
assessment completeness, outcome, per-item check states and findings together.
Accept additive fields and reason codes; stop on unknown versions. Existing audit `--json` (including its
legacy empty-inventory text), SARIF, fix and `mcpm_audit` shapes/semantics are
unchanged. The new report is incompatible with their output/mutation flags.

### `export --preflight`, schema version 1

This mode checks the supported user-level client paths without writing a stack.
It emits one JSON report and exits 0 when the report is emitted. CI should
require `schemaVersion === 1` and `ready === true` before exporting.
Combining it with `--output` is an invocation error (exit 1).

- `sources` lists each client in supported client order. Each record has
  `client`, `status` (`absent`, `readable`, or `unreadable`), and `omitted`.
  Omission records contain a server `name` and a `reason` of
  `malformed-entry` or `unrepresentable-entry`.
- `duplicates` lists duplicate server names in sorted order. Each record has
  `name`, `clients`, `status` (`equivalent` or `conflicting`), and
  `differingFields`. Comparison uses parsed client definitions, preserving
  array order and ignoring object key order. The report omits config values,
  absolute paths, and exception text.
- `ready` is false for unreadable sources, omissions, or conflicts. If those
  checks pass but the combined stack exceeds schema or YAML byte limits,
  the report includes `stackError: "unrepresentable-stack"` and `ready: false`.
  Absent sources and equivalent duplicates are compatible with a ready report.
  Readiness does not establish that the exported stack can recreate a launch.
  Export copies a nonempty `url` or writes `version: latest`. It omits
  `httpUrl` (including Gemini HTTP endpoints), commands and arguments.
  Environment declarations omit values. See [Stacks and CI](USAGE.md#stacks-and-ci).

### `verify --json`, schema version 1

**Since v0.46.0: the existing `VerifyModel` has a stable versioned contract.**
On main, [#377](https://github.com/getmcpm/cli/pull/377) requires an actual
lock entry for each declared server. In v0.54.10 and earlier, a name inherited
from the JavaScript object prototype can be missing from the lock without
appearing in `uncovered`. The result fields are unchanged.

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | `1` | Contract version; accept additive fields, stop on unknown versions |
| `ok` | boolean | All applicable record checks and declared-stack coverage passed |
| `verified` / `checkedNpmCount` | number | Matched npm published records / npm records with baselines |
| `noBaselines` | boolean | npm entries exist but no integrity baseline can be checked |
| `blocked` | array | `{name, reason, identifier?, npmVersion?}`; reasons include `drift`, `format`, `could-not-verify`, `missing-baseline` |
| `unenforceable` | string array | Names of locked servers outside the npm integrity check, including PyPI, OCI and URL entries |
| `provenanceBlocked` | array | `{name, identifier, npmVersion, reason, detail}`; reasons include `signer-changed`, `regression`, `unverifiable` |
| `checkedProvenanceCount` | number | Previously crypto-verified baselines eligible for re-check |
| `uncovered` | string array | Declared servers absent from the lock |
| `vacuous` | boolean | Empty lock with no stack confirming it is intentional |
| `error` | optional string | Lock/stack load or operational failure; diagnostic text is not stable |

Exit `1` or `ok: false` means stop, including an operational `error` or an
unknown block reason. `ok: true` can coexist with `unenforceable` entries and
zero provenance checks: report those limits rather than claiming full coverage.
Zero checked npm records do not prove any package verified. Only crypto-verified
provenance baselines are re-checked; an empty `provenanceBlocked` array is not
proof that every publisher was verified. A matching published record does not
prove downloaded bytes or code safety. See [agent workflows](AGENT-WORKFLOW.md).

**Additive (backlog `#71`), on the unstable shapes:** `guard inspect --json`
findings, each `guard-events.jsonl` line's findings, and
`guard list-signatures --json` entries all gain an `owasp` field — the OWASP MCP
Top 10 pin (see `docs/owasp-mcp-mapping.md`). `mcpm audit --sarif` gains a
`run.taxonomies` entry for the same taxonomy, plus a `relationships` array
(kind `subset`, referencing the taxonomy by `name`) on any rule whose finding
type is pinned to a category. `guard list-signatures`' human output gains an
`owasp` line. Nothing existing is renamed, removed, or re-valued.

**Since v0.47.0, coverage diagnostic:** `guard inspect --json` and relay events use
the existing finding shape for `guard-unsupported-input-request` (`COVERAGE`,
`high`, `sampling_prompt`, default `warn`). It means an embedded request's method
or container/parameter shape was not covered; `warn` does not mean it was fully
inspected. Known sampling/elicitation siblings still run the detectors and may
block the enclosing result. This diagnostic is not a catalog regex signature;
finding ids remain open to additions. See [protocol coverage](GUARD.md#protocol-and-carrier-coverage).

The remaining `--json` shapes stabilize per-command as they are schema-typed and
documented; until then, pin to the exit codes, not the field names.

`mcpm doctor --report` is a **redacted, human-pasteable** text snapshot (not JSON):
OS/arch, mcpm + node versions, per-client server counts, runtime availability,
confinement backend availability, OS keychain platform support and issue *counts*.
It does not probe keychain availability or determine the actual encryption
backend. An adapter read failure uses the existing `malformed-config` category
even when the cause is an access error. The report carries **no server names or
arguments** by design (for pasting into public bug reports). Format is UNSTABLE.

CLI `audit` reads the mcpm store. It does not enumerate client configurations.
With an empty store, `--sarif` and `--json` emit a plain-text message and exit 0.
For a nonempty store, `mcpm audit --sarif` produces **SARIF 2.1.0** with one
rule per finding type. The rule catalog and severities may change within
`0.x`. Validate the report before uploading it to GitHub code scanning.
Risky scores and registry lookup failures both produce exit 1. A failed
lookup adds no SARIF findings, so a valid report with zero findings can
still represent incomplete coverage.

In legacy `audit --json`, check each row's `error` first. A failed registry
lookup retains the compatibility values `score: 0`, `level: "risky"` and
`findings: []` without an assessment. On main after v0.54.10 these rows
report `healthCheckRun: false`. In v0.54.10 the placeholder score can make
that flag incorrectly read `true`.

### Audit removal threshold

For `mcpm audit --fix --min-trust <n>`, only rows scored by `--fix` count
toward the model ceiling. Failed registry lookups are excluded. If no rows
were scored, the threshold check is skipped. Otherwise the ceiling is 82
if every scored row received external scanner credit and 62 if any did
not. A threshold above that ceiling stops the whole fix with exit 2 before
removal.

A failed external scan leaves a row eligible for scoring without external
credit. Even when `audit --report-json` shows `summary.assessed: 0` because
all external scans failed, `--fix` can still score those rows and propose
removals.

The model assumes no findings. The npm launcher alone costs two points,
so even an otherwise clean listing with one npm package can score at most
60 without external credit or 80 with it. An accepted threshold can select
**every npm server for removal**. Selection uses raw scores strictly below
the threshold, including any external credit. Review candidates before
confirming. `--yes` skips confirmation.

### Audit removal by name

**Do not run `audit --fix` with duplicate store names.** A failed lookup
cannot itself trigger removal. But once removal succeeds for a client of a
below-threshold record, mcpm removes **all** store records with that name.
The exit check also skips every row with a removed name. Both human and JSON
modes can therefore exit 0 even when another record with that name failed
lookup and its client configuration remains in place. A reported client
removal failure still produces exit 1.

## Semver-exempt internals (may change any release)

These implementation details can change without a public format migration.

- `mcpm guard run --inner …` — the internal relay argv and its wrap-marker tokens
  (`--orig-hash`, `--confine-profile-hash`, `--confine-required`).
- Under `~/.mcpm/`, the readers for `pins.json` and `guard-confine.yaml`
  check `format_version` against `PINS_FORMAT_VERSION` and
  `CONFINE_FORMAT_VERSION`, respectively. They reject mismatches. Neither
  reader currently migrates older formats in place.
- `~/.mcpm/guard-policy.yaml` has no required `format_version`. The
  `.integrity` sidecars for the policy, pins and confinement files store
  checksums.
- `~/.mcpm/guard-events.jsonl` contains event records without a
  `format_version` field. Writes are best-effort. Allow for missing events
  and unknown fields when parsing the log.

## Platform support

- **macOS, Linux** — supported and CI-tested (Ubuntu matrix; macOS runs the confine
  dogfood).
- **Windows** — code paths exist (config paths, DPAPI keychain) but are **not yet
  CI-verified**; treat as best-effort. On main the MCP tool `mcpm_up` refuses
  Windows. Use the `mcpm up` CLI instead. `--confine` is macOS-only.
