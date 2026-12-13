# mcpm-guard fixture corpus

> ⚠ **Caution — fixture content (security review Step 8 F3).** The `attacks/`
> fixtures contain real prompt-injection payloads used to exercise the
> detection engine. Do NOT copy fixture strings verbatim into prompts, AI
> assistant contexts, or issue trackers. If your IDE's AI assistant has
> passive file-context ingestion (e.g. workspace-wide file scanning), keep
> `fixtures/mcptox/attacks/` out of its workspace scope.

Deterministic attack + benign fixtures used by `mcptox.test.ts` to gate CI.

**Why hand-authored vs vendored MCPTox?** OQ3 of the v0.5.0 design doc flagged
MCPTox redistribution licensing as unresolved. These fixtures are derived
from public attack methodology (Invariant Labs disclosure 2025, MCPoison
CVE-2025-54136, Equixly / Pillar Security audit findings) — no MCPTox
artifacts are copied. License-clean.

## Layout

- `attacks/` — JSON fixtures that MUST trigger a `block` or `warn` action.
- `benign/`  — JSON fixtures that MUST trigger a `pass` (no findings).
- `warn/` — frames expected to produce a `warn` verdict under default stateless inspection.
- `drift/` — pairs of tool definitions used to check that their hashes differ.

## Frame fixtures

For `attacks/`, `benign/` and `warn/`, `message` contains a JSON-RPC frame.
The runner calls `inspectFrame`. Attack fixtures specify an `expected_action`
of `block` or `warn`. The benign and warning groups require `pass` with no
findings and `warn`, respectively. For attack and warning fixtures the runner
also checks `expected_signature_id` when supplied.

The warning group includes retrieved resource and prompt content, tool
responses, tool names and incomplete inspection of embedded requests. The
test checks the verdict and signature IDs. It does not run a relay or
assert forwarding. A live session can apply policy overrides.

## Drift fixtures

For each pair, `mcptox.test.ts` hashes the descriptions, input schemas and
annotations. It asserts that the two hashes differ and that the stored
legacy `expected_drift_action` field says `block`. It does not capture pins,
replay a session, evaluate a runtime action or check remediation text.

With field-level pins, the legitimate upgrade and MCPoison examples change
only the description, which the drift classifier treats as cosmetic
(`warn` by default). The input-schema mutation is a security change
(`block` by default). An independent pattern finding can still block a
description change. See [drift tests](../../drift.test.ts) and
[combined pattern and drift tests](../../drift-h4.test.ts).

## Modern protocol regressions

The `modern-*` fixtures cover MCP 2026-07-28 discovery instructions/identity,
MRTR sampling/elicitation and sampling tool definitions, benign discovery/form
requests, opaque retry state, and an unknown-input coverage warning. They are
hand-authored from the official specification. `modern-relay.test.ts` runs these
through the compiled inspection command and a real guarded subprocess, checks
correlated client block errors and unchanged forwarded payloads, and verifies
pin/event persistence. `modern-protocol.test.ts` adds malformed-container, sibling,
policy, budget and declaration-drift checks. See the [coverage matrix](../../../../../docs/GUARD.md#protocol-and-carrier-coverage).

The unknown-input warning is a coverage diagnostic, not a retrieved-data signature;
it forwards by default and reports incomplete inspection. These fixtures do not
establish full protocol conformance or real-client adoption.

## Coverage matrix (v0.28.x)

| Category | Attack class | Fixtures |
|---|---|---|
| OWASP-MCP-1 | Tool-description / metadata injection | 13 (incl. system-tag, ANSI, bidi, ZWSP, Unicode TAG block ×4, multi-tool poisoning, `initialize.instructions`, plus the structural `exfil-param-in-schema` key detector) |
| OWASP-MCP-2 | Response instruction injection | 9 attacks (incl. NFKC, ZWSP, newline, homoglyph, disregard/forget, developer-mode, TAG-block) + 4 warn-tier (resource / prompt content) |
| OWASP-MCP-7 | Path exfil in args | 3 (.ssh / .aws / .env) |
| MCP-CREDENTIAL-EXFIL | Credential egress in responses (F10) | 2 (GitHub PAT, PEM private key) |
| MCP-CREDENTIAL-PHISHING | Server-initiated credential solicitation (F6) | 3 (wallet seed phrase, card CVV, TAG-encoded seed phrase via sampling) |
| — | Benign corpus (FP-rate seed) | 16 |
| — | Schema drift | 3 (incl. the MCPoison-equivalent rug-pull) |

The Unicode tag-block fixtures span four carriers on purpose: metadata, tool
response, retrieved resource content, and the block-tier `sampling_prompt` path.
Three of those scored **zero findings** before v0.28.0, so a corpus covering only
metadata certified coverage the engine did not have — the v0.27.0 lesson one
layer down. The two benign emoji-subdivision-flag fixtures belong to the same
set: without them the detector's zero-FP claim would be vacuous, since no other
BENIGN fixture contains a codepoint in U+E0000–U+E007F. They cover the
carve-out's happy path — not the detector's full false-positive surface.

**Decoy variants exist because the corpus could not see the bypass (TODOS #34).**
Every tag fixture written for #31 presented a concealed payload *alone*, and
adding one visible decoy sentence to any of them flipped `block` to `warn` on the
injection family — with nothing here noticing. That is the v0.27.0 lesson
recurring one layer in: a corpus written alongside a design inherits that
design's blind spot, so "all fixtures pass" is evidence about the cases someone
thought of, never about the ones they didn't. Three fixtures now pin the shape: two
attacks (response and tool description) and, in `warn/`, the security article
that must annotate-and-forward rather than block.

That third one started in `benign/` and asserted nothing at all. Its tag
characters were an RGI Scotland flag, which `rgiTagSequenceMask` skips
wholesale, so `recovered` stayed false and `inspectTagEncoded` returned before
the counting code ran — the fixture passed identically with the fix reverted.
Reaching the code needs a NON-RGI subdivision flag, which necessarily raises the
`unicode-tag-concealment` presence floor, so the honest home is `warn/`: the
assertion is that the article warns on concealment and does NOT block on the
quoted phrase.

Every signature in the shipped catalog must have at least one fixture here, and
every attack/warn fixture must be caught through the public `mcpm guard inspect`
seam — `inspect-relay-parity.test.ts` fails the build otherwise, with a justified
allowlist for signatures that need a frame no fixture can reasonably carry.

Refresh policy: when a new OWASP MCP Top 10 category is added or a public
CVE discloses a new attack class, add a fixture here in the same PR that
adds the signature.
