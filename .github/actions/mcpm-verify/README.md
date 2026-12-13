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
intentional). It writes a job **step summary** from the `--json` model naming every
blocking server and its reason, grouped by dimension.

A stack containing only PyPI, OCI or URL entries can pass with zero npm
checks. Read `unenforceable` in the JSON output. Older Action revisions,
including the example pin below, can also label such a stack empty in the
summary. The correction on main affects the summary only.

> Honesty boundary: a failure means npm's *published record* diverged from (or
> can't be matched against) your lock — **not** that mcpm caught malicious bytes.
> npx/uvx fetch the artifact independently at server launch.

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

`0` verified · `1` block or no lock file found. A block is any of: integrity drift /
unverifiable / format mismatch / missing baseline; a provenance signer-changed /
regression / unverifiable verdict; declared servers the lock does not cover; or a
vacuous run over an empty lock. See [contracts](../../../docs/CONTRACTS.md).
