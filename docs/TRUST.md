# Trust assessment and supply-chain evidence

The trust score is a 0-100 assessment based on publicly available metadata. It is
**not** a source code audit.

What it checks:

| Component | Points | What it measures |
|---|---|---|
| Health check | 0-30 | Reserved startup/response check; current commands do not run it and score 15/30 |
| Static scan | 0-40 | Metadata checks for secret and prompt injection patterns, similar MCP server names, suspicious arguments and startup settings |
| External scanner | 0-20 | Results from a third-party scanner you have installed, opt-in via `MCPM_EXTERNAL_SCANNER` (off by default) |
| Registry metadata | 0-10 | Active registry status and publication age; capped to 0 when critical or high findings are present. The reserved download-count input is not populated by current commands |

The score's `isVerifiedPublisher` input currently comes from the registry's
`status === "active"` flag. That credit does not independently verify publisher
identity. The scorer supports download-count credit, but product registry reads
supply no download count, so that credit is unavailable.

In the `mcpm install` and `mcpm why` breakdowns, the static scan scores listing metadata,
not live tool definitions. External points reflect deductions for findings.
A scored result can be 0/20. “Not scored” means the external check did not
contribute to the denominator, for example because the scanner was disabled
or its output was unreadable.

Levels are a **ratio** of the points available, not absolute: **safe** at 80% of
`maxPossible` or better, **caution** at 50-79%, **risky** below 50%. With no external
scanner (`maxPossible` 80) that puts safe at 64 points, not 80.

`mcpm audit` displays **`clean · not run`** when its measured scan buckets have
no findings and satisfy the clean-label predicate, but the health check did not run.
That display label does not change the numeric score or stored `level`. The `safe`
level is a score-ratio classification, not proof that a health check ran; an opt-in
external scanner can raise the ratio into that band despite the unrun health bucket.

Audit does not apply the release-age cooldown used by `why`, `install`, `up` and
`lock`, so the same candidate's scores can differ. Read performed/unrun checks and
findings alongside the number rather than treating different commands as identical
assessments.

Without an external scanner, `maxPossible` is 80: the external bucket is dropped from
the denominator rather than counted as a failure. That denominator is not the achievable
ceiling of current commands. The MCP tools `mcpm_search` and `mcpm_info` report a global
`maxAchievableScore` of 62/80.
npm launchers top out at 60/80. See [agent evidence](AGENT-WORKFLOW.md) for
performed/unrun checks. The static scan catches common patterns but cannot detect all
vulnerabilities. Treat the score as a signal, not a guarantee.

**External scanning is opt-in and mcpm never downloads a scanner.** Set
`MCPM_EXTERNAL_SCANNER` to the path or name of a scanner you have already installed.
mcpm probes it with `<scanner> --version` and, if that exits 0, scans each server with
`<scanner> --json <server-name>`, expecting `{"findings": [...]}` on stdout. A scanner
whose output cannot be read is treated as **absent** rather than as a clean pass, so the
bucket leaves the total instead of silently earning 20/20 — otherwise any binary that
exits 0 would raise trust scores.

**A preview can run the scanner.** Built-in metadata checks do not launch the
candidate server. A configured scanner can. If external execution is outside
scope, unset `MCPM_EXTERNAL_SCANNER` in the environment that starts the CLI
or `mcpm serve`. Changing a client shell does not change an already running
MCP server's environment.

- CLI `why`, `install`, `lock`, `up` (including `--dry-run`) and `audit` can
  invoke the scanner.
- The MCP tool `mcpm_up` can invoke the scanner, including previews with
  `dryRun: true`. The `mcpm_search` and `mcpm_info` tools skip external scanning.
- `mcpm_audit_report` skips external scanning in the patched implementation.
  Servers from v0.54.0 through v0.54.11 can run a scanner despite the version-1
  schema and `readOnlyHint`. If external execution is outside scope, verify the
  patch on the running server or confirm that its scanner is disabled.
  Otherwise stop before calling the tool.

In the patched implementation, scanner subprocesses receive only variables for
command lookup, temporary files, locale and Windows process startup. Ambient
credential and home-directory variables are not forwarded.

Package runners (`npx`, `uvx`, `pipx`, `docker`, shells, …) are refused, including via
symlink or a runner's `-cli.js` entrypoint. Be clear about what that is worth: it is a
**footgun guard**, not a security boundary. Anyone who can set this variable can usually
set `PATH` or drop a file too. What it buys is that a pasted `npx …` recipe — or a
future mcpm default drifting back toward one — cannot quietly re-create the
fetch-and-execute vector this seam was rebuilt to remove.

The retained scanner assessment explains why no scanner is enabled by default: the
evaluated `snyk/agent-scan` accepted a bare registry coordinate as input, but converted
that coordinate into an `npx`/`uvx`/`docker run` invocation and started the server to
inspect it live. That could start a candidate before the user had decided to
install it. The evaluated scanner also required a Snyk account and `SNYK_TOKEN`,
with no offline mode. See the [dated assessment](../src/scanner/tier2.ts)
for details of the behavior observed at the time.

Those 20 points **inform the score but cannot clear a safety floor.** The MCP server
surface (`mcpm_install`, `mcpm_up`, `mcpm_setup`) enforces a hard trust floor
of 25 points. **`mcpm_setup` uses an effective minimum of 50 points** because
it delegates installation with the default threshold. Its initial filter
raises lower requests to 50, honors higher requests up to the achievable
ceiling and rejects thresholds above it.

Since `MCPM_EXTERNAL_SCANNER` names an
arbitrary executable, a two-line script printing `{"findings": []}` is caller-supplied
input too. So the floor is compared against mcpm's own evidence only: health check +
static scan + registry metadata, out of 80. The exclusion is one-directional — a scanner
reporting a critical finding still drags a server *down* through the floor (via the
registry-metadata cap), it just can't push one up through it. Your own `--min-trust`
threshold, a stack file's `policy.minTrustScore`, and `mcpm audit --fix` are unaffected:
there the same person picks both the threshold and the scanner. `audit --fix` is also
the one score gate that *deletes* rather than refuses, so subtracting the bucket there
would remove more servers, not fewer.

## Release age and startup findings

The CLI uses `policy.minReleaseAgeHours` for the release-age assessment in
`mcpm lock` and `mcpm up`, defaulting to 24 hours. The `mcpm_up` tool uses
24 hours when scoring an installation or preview under its trust floor.
Setting the policy field enables a separate age check during `up`. For
`mcpm_up`, that check uses the same 24 hours even when the stack requests
more or less. For example, a six-hour-old release fails this check with
a one-hour stack setting. A 48-hour-old release clears it even with a
72-hour setting. Other policy checks still apply. If the two thresholds
differ, the age penalty can also differ between the lock snapshot and
the MCP assessment, which can affect `blockOnScoreDrop`.

Without the field, release age can affect the score but does not block
installation on its own. A missing timestamp incurs no age penalty.
An enabled age check rejects missing, unparseable or future timestamps.

The `install-script` category covers npm launchers, flagged runtime arguments
and environment declarations affecting startup or mcpm controls. For example,
a `PATH` declaration can produce this finding on a PyPI entry. The finding
alone cannot establish whether a lifecycle script exists or ran.
`policy.blockInstallScripts: true` blocks any finding in this category
during `up`.

The typosquatting check compares the MCP server name (`server.name`) with
known server names. It does not compare package identifiers.

## Locks and provenance

`mcpm verify` is a repo-only, **client-free** gate: it checks your committed
`mcpm-lock.yaml` against npm's **published** `dist.integrity` record and exits non-zero
on integrity drift, an unverifiable record, a format mismatch, or a suspicious missing
baseline. It runs on a hosted CI runner without a client configuration.
`mcpm up` requires at least one detected client config.

`mcpm verify` reads the lock first. If initial resolution failed and no
lock exists, verification reports the missing file before reading the
stack. An empty `uncovered` array alongside that error tells you nothing
about coverage. With a readable lock and stack, verification checks for
each declared server in the lock. Without the stack it cannot compare
declarations and rejects an empty lock. On main, an empty lock passes
coverage only when the stack explicitly declares no servers.

**Published versions through v0.54.10** can miss a declaration whose name
matches an inherited object property, such as `constructor`, even with an
empty lock. Check those names explicitly. [The coverage fix on main](CONTRACTS.md#verify---json-schema-version-1)
requires an entry stored in the lock itself.

If any server fails to resolve, `mcpm lock` reports all resolution failures
and leaves the previous lock intact. Check it against the current stack
before relying on it.

A successful lock can still lack npm integrity baselines. Even a successful
npm response can omit `dist.integrity`. Check the metadata for each affected
package version and investigate unexpected gaps. If you regenerate the lock,
use the same stack path and confirm each expected `npmIntegrity` snapshot
before retrying verification or frozen installation. A retained provenance
baseline can still fail independently.

`mcpm verify` **also re-verifies Sigstore provenance** for every npm server whose lock recorded a
cryptographically `verified` baseline: it re-runs the offline crypto verification
against npm's current record and fails closed if the attestation regressed — the signer
identity changed, it no longer verifies, or it can't be re-checked. This is
evidence-gated, so a lock with no `verified` baselines (the common case) is unaffected.
`mcpm up --frozen` runs the same integrity + provenance freeze before installing.

`mcpm lock` warns about comparable repository or owner changes across versions
and a transition from attested to unsigned. Read the [npm provenance snapshot](../src/registry/npm-provenance.ts)
and its optional verification result separately.

- `status: attested` means mcpm parsed a recognizable attestation. Repository and
  owner IDs in its payload are claims. A definitive 404 yields `unsigned`.
  Unrecognized records can be `unsupported`, and a failed lookup can leave no snapshot.
- With npm integrity data and SLSA v1 provenance, `mcpm lock` and `mcpm why` can
  [verify the bundle](../src/registry/sigstore-verify.ts) offline after fetching it.
  `verification.outcome: verified` requires a trusted signature, the GitHub Actions
  issuer, a certificate subject alternative name (SAN) and a signed subject digest
  matching every SHA-512 entry in `dist.integrity`. The snapshot still has
  `status: attested`. Only a successful verification establishes the signer.
- The first verified snapshot records the certificate identity. A reusable workflow
  can sign from a different repository. Check the expected publisher and workflow
  before accepting that baseline. Later [frozen checks](../src/stack/frozen-provenance.ts)
  compare the recorded signer for the pinned version. Provenance alone cannot
  establish code safety.

The record checks compare published registry metadata; mcpm does not intercept the
package bytes that npx/uvx download at launch. See [contracts](CONTRACTS.md) for
coverage, [usage](USAGE.md#stacks-and-ci) for setup and the
[Action](../.github/actions/mcpm-verify/README.md) for separate Action-source and
executed-CLI pins.
