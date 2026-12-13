# `mcpm verify` GitHub Action

A fail-closed CI gate over your committed `mcpm-lock.yaml`. It runs `mcpm verify` —
repo-only, no AI clients required — so it works on a hosted runner where `mcpm up`
cannot, and it checks three independent dimensions:

1. **Integrity** — each locked npm server against npm's **published** `dist.integrity`.
2. **Provenance (Sigstore)** — for every server the lock recorded as cryptographically
   `verified`, the npm SLSA attestation is **re-verified offline** and the signer
   identity compared against the locked baseline. Evidence-gated: a lock with no
   verified baseline is unaffected.
3. **Coverage** — the CLI checks declared server names against the lock.

> **Version limit.** Published CLI versions through `0.54.10`, including
> `0.54.0` in the examples below, can count inherited object properties as
> lock entries. For example, a missing server named `constructor` can escape
> the coverage check. Verify that each declared name has its own lock entry
> independently if you rely on this gate. [#377](https://github.com/getmcpm/cli/pull/377)
> fixes the check on main. Pin the CLI to a reviewed release containing that
> fix once available. Changing just the Action ref leaves the CLI check unchanged.

The step fails (non-zero) on integrity **drift**, an **unverifiable** record, an
integrity **format mismatch**, a **suspicious missing baseline**, a provenance
**signer-changed** / **regression** / **unverifiable** verdict, **uncovered** declared
servers, or a **vacuous** run (an empty lock with no `mcpm.yaml` to confirm that is
intentional).

The **step summary** groups failures by check. Integrity and provenance
rows show the package identifier when available, so different servers can
appear under the same package. For exact server names, inspect
`blocked[].name` and `provenanceBlocked[].name` in the logged JSON.
`uncovered` lists declared names missing from the lock.

When `noBaselines` is true, the failure applies to the lock as a whole.
There is no per-server integrity list for this case. Inspect the npm
entries in the lock to identify the affected servers. Even an online
`mcpm lock` can succeed without recording a baseline if npm metadata
lacks a usable `dist.integrity`. Check the exact versions and review the
resulting `npmIntegrity` snapshots before retrying verification.

A stack containing only PyPI, OCI or URL entries can pass with zero npm
checks. Read `unenforceable` in the JSON output. Older Action revisions,
including the example pin below, can also label such a stack empty in the
summary. The correction on main affects the summary only.

An integrity failure can mean the published npm record differs from the
lock or could not be checked. Coverage and provenance can fail independently.
The Action does not inspect the bytes fetched by npx or uvx at server launch.

## Usage

Pin the Action source to a reviewed release SHA (or tag) **and** select the CLI
version separately. The Action defaults to `version: latest`; an Action-source
pin alone does not pin the `@getmcpm/cli` package it executes:

```yaml
name: mcpm
on: [push, pull_request]
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: getmcpm/cli/.github/actions/mcpm-verify@v0.54.0
        with:
          version: 0.54.0             # executed @getmcpm/cli version
          working-directory: .        # dir containing mcpm.yaml / mcpm-lock.yaml
```

Equivalent one-liner (no action):

```yaml
      - run: npx --yes @getmcpm/cli@0.54.0 verify
```

Pre-commit hook (same verb):

```yaml
# .pre-commit-config.yaml
- repo: local
  hooks:
    - id: mcpm-verify
      name: mcpm verify
      entry: npx --yes @getmcpm/cli@0.54.0 verify
      language: system
      pass_filenames: false
```

## Badge

Once the gate is in your CI, advertise it with a static badge:

```markdown
![mcpm verified](https://img.shields.io/badge/mcpm-verified-brightgreen)
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `version` | `latest` | Version or dist-tag of `@getmcpm/cli` to run. |
| `working-directory` | `.` | Directory containing `mcpm.yaml` / `mcpm-lock.yaml`. |

## Exit codes

- `0` means the applicable checks passed. Inspect `verified`,
  `checkedProvenanceCount` and `unenforceable` in the logged JSON to see
  what was checked. A PyPI-only lock can pass with zero npm checks.
- `1` means `mcpm verify` could not load the required inputs or a check
  failed. An absent lock fails. On main, an empty lock passes only when the
  stack confirms that it declares no servers. The published versions through
  `0.54.10` have the name-coverage limitation described above.

See the [verification contract](../../../docs/CONTRACTS.md).
