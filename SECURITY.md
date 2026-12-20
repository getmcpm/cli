# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities through
[GitHub's private vulnerability reporting](https://github.com/getmcpm/cli/security/advisories/new)
rather than opening a public issue. We aim to acknowledge a report within **48 hours**
and will coordinate a fix and disclosure timeline with you.

For trust-assessment issues that are not themselves vulnerabilities — a false
positive or false negative in the scanner or guard signatures — a regular
[GitHub issue](https://github.com/getmcpm/cli/issues) is the right channel.

## Scope

**In scope:** the mcpm CLI itself — the installer/adapter layer that writes MCP
client configs, the trust scanner, the `guard` stdio relay and its signatures, the
lockfile/integrity machinery, and the `--confine` OS sandbox.

**Out of scope:** the behaviour of third-party MCP servers you install. mcpm's job is
to *assess and contain* them; a malicious or vulnerable upstream server is the threat
mcpm defends against, not a vulnerability in mcpm. Report those to the server's own
maintainers. (If mcpm *fails to detect or contain* something it claims to, that is in
scope.)

## Supported versions

mcpm is pre-1.0 (`0.x`). Only the **latest published minor** on npm
(`@getmcpm/cli`) receives security fixes; there is no long-term-support branch yet.
Upgrade to the latest release before reporting, in case the issue is already fixed.

| Version | Supported |
|---------|-----------|
| latest `0.x` minor | ✅ |
| older | ❌ (upgrade) |

## Supply chain (of mcpm itself)

mcpm is a security tool, so we hold our own release pipeline to the controls we ask
you to expect from upstreams:

- **OIDC Trusted Publishing and signed provenance.** npm publishing uses the
  GitHub Actions OIDC identity, without a stored npm token. Releases use
  `pnpm publish --provenance`, producing an npm/Sigstore build attestation that ties
  the published tarball to this repository and the GitHub Actions workflow that built
  it. Run the signature audit in the project where you installed the CLI.
  The second command only locates the attestation for a specific release.

  ```
  npm audit signatures            # after installing @getmcpm/cli
  npm view @getmcpm/cli@0.54.10 dist.attestations
  ```

- **Machine-readable SBOM.** The release workflow scans the source checkout
  to generate a CycloneDX SBOM (`mcpm.cdx.json`). SBOM generation and keyless signing are best-effort
  release steps; when successful, the SBOM and `mcpm.cdx.json.sigstore.json` bundle
  are attached to the [GitHub release](https://github.com/getmcpm/cli/releases).
  The inventory can include fixture and development dependencies. A fresh npm
  install can resolve different versions within the package's declared ranges.
  Download both assets from the same release. Set the expected tag independently
  (v0.54.10 in this example) and check the [exact workflow identity and issuer](https://docs.sigstore.dev/cosign/verifying/verify/).

  ```sh
  tag=v0.54.10
  cosign verify-blob mcpm.cdx.json --bundle mcpm.cdx.json.sigstore.json \
    --certificate-identity "https://github.com/getmcpm/cli/.github/workflows/publish.yml@refs/tags/${tag}" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  ```

  This signature covers the SBOM. npm provenance separately covers the tarball.
- **Pinned, reviewed CI.** All GitHub Actions are pinned to full commit SHAs.
  [Workflow review](CONTRIBUTING.md#workflow-review) requires code-owner review
  or independent technical review for the sole maintainer’s own PRs. Dependencies are
  installed from a frozen lockfile and tracked by Dependabot.
- **No telemetry.** mcpm sends no usage data, install pings or crash reports.
  Assessment and resolution can contact MCP and package registries. Explicit
  publication can also contact GitHub Actions to request an OIDC token.
  Configured external scanners and launched servers can make their own network requests.
- **Continuous scoring.** Project health is published via
  [OpenSSF Scorecard](https://github.com/getmcpm/cli/actions/workflows/scorecard.yml).
