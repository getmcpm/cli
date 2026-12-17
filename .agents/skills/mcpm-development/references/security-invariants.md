# Security invariants

For affected behavior, use synthetic inputs and the existing Vitest cases below.
Check what succeeds, what is refused and which side effects must never occur.
Reuse coverage where it already proves the guarantee.

- **Public inventory (#467).** Return only approved `mcpm_list` fields. Keep server
  and client identity, transport, argument count and only the executable basename
  or HTTP(S) origin and path. Exclude argv, command paths, URL userinfo, query,
  fragment, headers and environment. In [handleList](../../../../src/server/handlers.test.ts)
  check the URL and stdio summaries and the `unknown` fallback for unsafe URLs.
- **Project inputs (#468).** A missing working-directory `.env` is optional.
  Read only a stable regular file of at most 1 MiB. Reject symlink components,
  non-files, oversized or unstable reads before secret or client writes.
  See [parseEnvFile](../../../../src/__tests__/stack/env.test.ts) for ordinary and
  rejected inputs and [handleUp](../../../../src/__tests__/commands/up.test.ts)
  for resolution and parent-targeting symlink refusal. Canonicalize disposable
  roots only, leaving test links intact.
- **Declared environment and launch (#469).** Accept only portable environment
  names from the registry ([EnvVarSchema](../../../../src/registry/registry.test.ts)). Preserve exact
  keys in structured arrays and support valid legacy markers without expanding
  the allowlist ([wrap](../../../../src/guard/__tests__/wrap.test.ts)). When an
  original hash is present, verify command, arguments and key names before
  selecting values or starting a child. Check matching and mismatched hashes in
  [runInner](../../../../src/guard/__tests__/run-inner.test.ts). Legitimate host
  transformations need separate compatibility evidence. Keep mismatch refusal intact.
- **Credential destinations (#470).** In [handleUpdate](../../../../src/__tests__/commands/update.test.ts),
  preserve settings across same-package version and same-origin path changes.
  Refuse to carry credentials to a different package or URL origin, or across
  an unverifiable launch. Check that the refused client stays
  unchanged. If all targeted clients refuse, the store must stay unchanged.
  On [partial success](../../../../docs/CONTRACTS.md), another client’s write
  can advance the shared record. Check each client and its reported errors.

## Before merge

For changes affecting these guarantees, maintainers must check compatibility,
side effects, required CI and approvals. Obtain independent Astra review of the
final base and head unless the maintainer specifies another independent reviewer.
Confirm that the authenticated Codex App completed review on the current head.
A reaction or passing CI alone is insufficient. Hold the merge for unresolved
findings. Resolve each thread only after recording a verified fix or an
evidence-backed disposition. Renew affected checks and reviews when either
revision changes. These are review instructions, not branch protection settings.
