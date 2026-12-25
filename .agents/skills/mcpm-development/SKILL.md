---
name: mcpm-development
description: Implement and validate scoped getmcpm/cli contributor changes, including regressions, requested model review and documentation. Use for work on this repository; use mcpm-release for release closeout and the public mcpm skill for CLI usage.
---

# mcpm development

Read [AGENTS.md](../../../AGENTS.md),
[CONTRIBUTING.md](../../../CONTRIBUTING.md) and the relevant
[maintainer references](../../../docs/MAINTAINER-WORKFLOW.md). Work from the repo
root. Honor existing authorization and complete the requested scope; this skill
does not grant merge, tag, publication, deployment or unrelated changes.

## Build the smallest complete change

1. Check branch/base and dirty state. Read the touched implementation and callers,
   contracts, fixtures and scripts; identify what the user-visible change reaches.
   Preserve unrelated work; isolate conflicting work in a fresh checkout.
2. For a bug, add a failing regression through the shared/public path before
   fixing the root cause. For new behavior, test its outcome and failure/coverage
   boundary. Keep changes surgical; reuse existing helpers. Pure docs changes
   need link/content/frontmatter checks rather than invented runtime tests.
3. Use a supported Node and pnpm 10.x (at least 10.5.1). Install dependencies
   with `pnpm install --frozen-lockfile`. Preserve the tracked placeholder
   version, overrides and pinned baselines. Run focused tests, then the applicable checks below.

## Select checks for the surface

For changes to public inventory, project file reads, Guard launch or declared
environment handling, or credential destinations, use the affected
[security invariants and test anchors](references/security-invariants.md).

| Changed surface | Appropriate verification |
| --- | --- |
| Docs/instructions/skills only | Check current commands/claims, links/import targets, skill frontmatter and distribution boundaries. For loading claims, use an isolated read-only host smoke and name its limits. |
| Runtime/CLI/config/stack | Regression and affected caller tests; `pnpm run typecheck`, `pnpm run build`, `pnpm test`. Check built public commands with synthetic homes and preserve unrelated config/secret/disabled/wrapper state. |
| Dependencies/package/build | Above plus `pnpm dogfood:release` (packs, clean-installs and smokes the binary). Preserve engines and all nine overrides; source tests alone cannot prove packaged dependency loading. |
| Coverage gates | `pnpm run test:coverage` and `bash scripts/probe-coverage-thresholds.sh`; a startup crash is not proof the negative threshold gate worked. |
| MCP/serve/relay/Skills/wire outputs | Relevant regressions plus `pnpm run build`, then a fresh `pnpm pack --pack-destination <temporary-directory>` and `bash scripts/dogfood-protocol.sh <fresh-evidence-directory> <candidate.tgz>`; read the protocol/serve/Skills/doctor docs for the affected modern/legacy direct/guarded paths. Run applicable harness self-checks. |
| Native client configuration/launch/consent | Follow the named native/Cursor/Gemini doc and explicit candidate mode. For native tooling, run its self-checks (`node --test scripts/native-client/self-check.mjs` and doctor checks when relevant). Real native proof needs pinned clients and disposable profiles/VMs. |
| macOS confinement | `pnpm dogfood:confine` on macOS plus relevant regression tests; state other platform/backend limitations. |

Choose based on what changed, not a ritual full matrix for every edit. Source
runtime changes keep the suite/typecheck green; broaden testing when new findings
warrant it. The default protocol harness is a fixed published reference, so pass
the changed archive explicitly for candidate proof. Verify artifact/runtime/lock/
harness hashes and the actual isolation boundary. Do not infer native loading,
consent, provider/model behavior or universal conformance from SDK/source checks.
Native inspection commands may execute servers: do not invoke `mcp get` or another
client merely to fill unknowns in a read-only audit.

For [retained Skills fixtures](../../../docs/RETAINED-SKILLS-DECISION.md), consume
the expected/observed verification status and declared-set coverage together.
A harness pass on an expected mismatch/incomplete case is not clean skill
verification; catalog/directory scope and native loading remain separate.

For the [native inline-hook experiment](../../../docs/NATIVE-PLUGIN-LIFECYCLE.md),
run the existing native self-check entry point and the explicit offline native
command. Consume executed command markers plus complete raw lifecycle evidence;
settings, hook listings and declared bundle versions alone do not prove loading.
Keep text-skill activation unknown and real host profiles outside the fixture.

For the [command-hook confinement experiment](../../../docs/HOOK-CONFINEMENT-DECISION.md),
run its dependency-free receipt checks through the native self-check entry point.
Native measurement requires the reviewed explicit public-input/disposable layout;
never use real hooks or broaden the production standard profile to finish a run.
Consume useful-work breakage, independently observed effects and descendant
cancellation separately. A safely cleaned-up detached survivor remains NO-GO.

## Requested review and fix loop

Follow the user's builder and reviewer assignments. For example, if the user
assigns Sol to build and Astra to review, Astra independently reviews the final
diff. Supply the exact base/head (or uncommitted diff), scope and evidence.
Reviewers re-derive findings from current files and report out-of-scope
observations. Review-only work stops at reporting findings. Use separate
writable checkouts for authorized mutation testing. Never restore or reset
a shared dirty tree.

The assigned builder reproduces findings before fixing them and reruns affected
checks. Have the requested reviewer inspect the final result after fixes.
If the requested model/tool is unavailable, say so. Do not label self-review
or another model as Astra review.
Do not infer approval, merge or publication from a clean local review.

## Documentation and handoff

For maintainer-owned work with authorized Project access, reconcile the existing
scoped private planning issue/card using the [tracking agreement](../../../docs/MAINTAINER-WORKFLOW.md#delivery-tracking).
Record reviewed heads, checks, blockers and remaining scope; do not close a broader
parent for a shipped slice. Missing private access must not block a public contribution.


Update only relevant docs/contracts, Unreleased changelog entries and the public
[mcpm usage skill](../../../skills/mcpm/SKILL.md) when its consumer workflow
changes. Increment its descriptive version when its instructions change; keep it
self-contained. Update current backlog/release/status and the maintainer's mcpm
Obsidian notes when relevant, available and within the user's authorized scope;
absence of a private vault must not block an otherwise reviewable OSS change.

For local-only edits, hand off the diff and check results. When a PR is in scope,
keep it focused and describe the problem, change, validation and material limits.
Verify remote state before saying a PR is open/merged or CI passed.
Report what was built, what was reviewed/fixed, evidence and unchecked
limits; leave merge/tag/deploy to their actual authorization. For an authorized
release, continue with the repo [release skill](../mcpm-release/SKILL.md).
