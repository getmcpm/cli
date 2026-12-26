# Contributing to mcpm

Thanks for your interest. mcpm is a security tool, so the bar is correctness and
determinism over feature breadth.

## Agent-assisted contributions

[AGENTS.md](AGENTS.md) is the shared contributor entry point; Claude Code imports
it through CLAUDE.md. Repo-owned development/release skills and current project
context are indexed in [maintainer workflow](docs/MAINTAINER-WORKFLOW.md).
The separately distributed [public mcpm usage skill](skills/mcpm/SKILL.md) is for
CLI consumers; installing the npm package does not install contributor skills.

## Development setup

Requires **Node.js `^24.15.0 || >=26.0.0`** and **pnpm 10.x (at least 10.5.1)**.
The project sets its supported Node range in `package.json`. The
[engine compatibility test](src/__tests__/engines-invariant.test.ts)
checks that this range is a subset of each installed runtime dependency's
declared Node range. The project can support fewer versions than its dependencies
allow. For example, [v0.54.9](CHANGELOG.md#0549---2026-12-09) dropped Node 22.

The [CI build matrix](.github/workflows/ci.yml) requests stable Node releases in
`^24.24.0` and `^26.15.1`. The macOS confinement job uses `^24.24.0`.
With the default [`check-latest: false`](https://github.com/actions/setup-node/blob/8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce/docs/advanced-usage.md),
`setup-node` can reuse a cached release within the requested range. It attempts
to download a matching release when the cache has none. Check each job's setup
log for the exact version exercised. The supported engine range is defined in
`package.json`.

```
pnpm install --frozen-lockfile
pnpm run typecheck      # tsc --noEmit + tooling configs (this is also `lint`)
pnpm run build          # tsup -> dist/
pnpm test               # vitest
pnpm run test:coverage  # with coverage
```

Keep the nine dependency overrides in [pnpm-workspace.yaml](pnpm-workspace.yaml).
[pnpm 10.5.1](https://github.com/pnpm/pnpm/releases/tag/v10.5.1) fixed workspace
override handling. Earlier versions can drop the overrides during updates.
[Since pnpm 11](https://github.com/pnpm/pnpm/releases/tag/v11.0.0), pnpm ignores
the `pnpm` field in `package.json`. The workspace includes only `.` so recursive
updates leave the npm fixtures under `scripts/` alone.

For dependency PRs, check that `pnpm-lock.yaml` retains the overrides and only
the `.` importer. Review changed resolutions even when the ranges match. If the
lockfile drifts, regenerate the update from the clean base with pnpm 10.34.10
and verify with `pnpm install --frozen-lockfile` and
`pnpm test src/__tests__/release-manifest.test.ts`.

`@types/node` is pinned to the engines floor (24), so a local `typecheck` only proves
the code compiles against Node 24's API. CI re-runs it per matrix leg against that
leg's own typings. To reproduce a `Typecheck against @types/node <major>` failure,
use an isolated clean checkout so restoring the two experiment files cannot erase existing work:

```
pnpm add -D @types/node@26   # or 24 — the major CI failed on
pnpm run typecheck
git checkout -- package.json pnpm-lock.yaml
```

### Dogfooding a release

`pnpm dogfood:release` packs the tarball, clean-installs it, and smoke-runs the real
binary. The supported tag-release workflow requires this gate before publishing.
A direct local `pnpm publish` only runs the package's build lifecycle hook; it does not
automatically run this smoke. The smoke uses your *local* build and needs a Node
inside `engines.node`.

To smoke an **already-published** version instead, set `MCPM_DOGFOOD_SPEC` — the same
script, same assertions, no build and no pnpm:

```
MCPM_DOGFOOD_SPEC=@getmcpm/cli@latest ./scripts/dogfood-release.sh
```

Three places to run that, in increasing order of "not your machine":

| where | how | good for |
|---|---|---|
| your machine | the command above | fastest, but needs a conforming Node, and it is your machine |
| a container | `docker run --rm -v "$PWD/scripts:/w/scripts:ro" -w /w -e MCPM_DOGFOOD_SPEC=@getmcpm/cli@latest node:26 ./scripts/dogfood-release.sh` | any Node major, disposable, no local Node needed |
| GitHub | Actions → **Dogfood** → *Run workflow* | Node 24/26 + macOS, zero local setup |

The release script sets a throwaway `$HOME` for its CLI smoke commands, so
`doctor` sees synthetic client state. Build, pack and npm installation happen
before that switch and use the normal home/caches; this is not an OS sandbox
for package installation. `dogfood-confine.sh` also uses a disposable home for
its fixture commands; `pnpm dogfood:confine` builds before running that script.

macOS-only end-to-end check for the `--confine` sandbox:

```
pnpm dogfood:confine    # hermetic; must print "✓ confine dogfood PASSED"
```

For offline direct/guarded stdio comparisons using the pinned published release
and official SDK v1/v2 peers, run `bash scripts/dogfood-protocol.sh /tmp/mcpm-protocol-evidence`.
Docker provisions the test dependencies, then runs with no network or host
mounts. See [the matrix, evidence and limits](docs/PROTOCOL-VALIDATION.md).

For installed VS Code/Claude Code checks inside disposable macOS VMs, see
[native client validation](docs/NATIVE-CLIENT-VALIDATION.md), including its
account/VM-free self-check command. Native VM runs require the separately pinned
public client/runtime payload.
Candidate changes must use the explicit candidate mode and a fresh packed CLI;
a passing published-baseline run does not validate changed production code.
Use the separate `--approvals` native suite for default tool consent; the
ordinary lifecycle suite preapproves fixture tools and cannot establish that
permission behavior.

## Ground rules

- **Tests first, and they must pass.** New behaviour needs a test; bug fixes need a
  failing repro test that your change turns green. Keep the suite and `typecheck`
  green — CI runs them on Node 24/26.
- **Local-first, deterministic, no telemetry.** The default path makes no model-API
  calls and sends no usage data. Don't add a hosted backend or a network call on a
  path the user didn't ask for. New runtime dependencies are avoided; if one is
  genuinely needed, call it out explicitly in the PR.
- **Validate at the boundary.** External data (registry responses, config files, tool
  traffic) is parsed through Zod before use. Fail closed on integrity/security
  boundaries; state boundaries honestly in user-facing copy.
- **Conventional commits.** `feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`,
  `perf:`, `ci:`. Update `CHANGELOG.md` under `## [Unreleased]` for user-visible
  changes.

## Pull requests

Keep PRs single-purpose and small enough to review. Describe the problem, the change,
and how you verified it.

### Workflow review

Changes under `.github/workflows/` require review by a [code owner](.github/CODEOWNERS).
If the author is the sole maintainer and the only workflow owner, GitHub prevents
self-approval. In that case, obtain an independent technical review of the final
diff from another person or a separate review agent. Record the reviewer, base
and head commits, and outcome in the PR or delivery tracker.

In both cases, resolve findings and review threads and pass required CI before
merging. Recheck affected evidence if the base or head changes. An agent review
does not count as a GitHub approval or override branch protection.

## Reporting security issues

See [SECURITY.md](./SECURITY.md) — please do **not** open a public issue for a
vulnerability.
