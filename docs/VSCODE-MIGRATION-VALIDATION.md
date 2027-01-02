# Reviewing a VS Code MCP migration

**Decision for this fixture.** Keep the editor definition pending an attributed
native call from the intended replacement. A clean `preview-vscode` with an
empty stack gave exactly the same bytes before and after adding a same-name
portable server. Removing the editor definition left a clean preview with no
entry. Use [scope](PROJECT-SCOPE.md) to review both declarations and collisions.
Neither report establishes equivalent routing or permission behavior.

## Measured candidate

Source `e54bfb75176e24e775c6345d64e7c4613ce646e2`, packed placeholder
0.15.0, Debian bookworm Linux x64, Node 26.15.1. The [case table](../scripts/scope-vscode/migration.mjs)
sets expectations separately from fixture construction. All definitions use
the name `same`. E is editor project `.vscode/mcp.json`, P is portable project
`.mcp.json`, U is default Code user `~/.config/Code/User/mcp.json` and C is
portable user `~/.copilot/mcp-config.json`. E/U use `servers`, P/C use
`mcpServers`. The launch argument identifies the origin in each echo.

Each expected pair below gives scope origins and preview reasons. Observed
pairs matched all nine. Both commands exited 0 except on the last row where
both exited 1. The last three columns are SHA-256 prefixes of the path/mode/byte
snapshot, scope stdout and preview stdout respectively.

| Case | Expected | Observed | Inputs | Scope | Preview |
|---|---|---|---|---|---|
| editor | E / preserve | E / preserve | 0a156acbfc9f | 28ae78d7c41a | 0f542bef0532 |
| portable | P / empty | P / empty | 59677f14f708 | c32c8a2230d8 | 1cf23cb1551c |
| editor-user | U / empty | U / empty | 3553142b0ab1 | 804d88973102 | 1cf23cb1551c |
| portable-user | C / empty | C / empty | 4bf22b3419ce | 74cbd728031d | 1cf23cb1551c |
| migration | EP / preserve | EP / preserve | 06fabe8b24f4 | dea84b0de5cc | 0f542bef0532 |
| collision | EPUC / preserve | EPUC / preserve | e0f643116e58 | 6a2d3958f0f7 | 0f542bef0532 |
| interactive | E / preserve | E / preserve | 28149e20f4ed | 28ae78d7c41a | 0f542bef0532 |
| disabled | E / preserve | E / preserve | 5faa4401baca | 28ae78d7c41a | 0f542bef0532 |
| malformed E + valid P | P / blocked | P / blocked | e5e4c0ef99a7 | 3a2f515da107 | 0a79ea16d2d9 |

All 18 CLI observations preserved the five inputs including missing paths,
with zero launch markers or wire messages. Malformed JSON kept inventory
incomplete and preview blocked on `target-unresolved`. The editor, interactive
and disabled reports were byte-identical despite different snapshots.
`disabled: true` tests a declaration only. Actual client disablement is unknown.

After each pair, a direct driver exercised every configured synthetic command
without applying client settings or resolving inputs. All 13 controls recorded
startup, initialize, tools/list and tools/call with matching PID, origin and
fresh nonce in the echoed response. These piped fixture controls establish
that the markers work. They supply no evidence of native launch or approval.

### Native stop and limits

Targeted stable VS Code 1.141.0, commit
`2a59476c9bfcb90b3ddc372c36762471b7dfad1c`, Linux amd64 default disposable
profile and a local Copilot CLI session in VS Code. The isolated empty-folder
startup probe under Xvfb exited 133 before opening the workspace. Chromium
rejected the SUID sandbox helper (packaged mode 0755, requires root ownership
and 4755). The guest requires no new privileges. Stop here on this host.
No sandbox changes, trust overrides or sign-in. The capture extension below
has no native run evidence.

Native source, startup of any fixture by Code, all native protocol steps,
trust and approval outcomes are **unknown**. No Copilot session or version
was observed. The [documented forwarding distinction](PROJECT-SCOPE.md#primary-references)
excludes interactive inputs such as the synthetic prompt in E. P is a separate
portable source. Do not extrapolate an editor result to Copilot, assume a
collision winner, or equate missing calls with enforcement.

### SHA-256 bindings

- Candidate archive `117233d89eced934ac34b615b5357aa8c18f15e345baed061337850c0ef3c2b5`
- Manifest of 76 installed JS files matched the build, `b8bdd46cd5be9a770ba718fcc994ae7feeef104550afe170ba1df16ebaa6452b`
- Resolved npm lock `f1d2c5e4cd24afd90d82e75216ddcc3a81cf6eac5bb8822276721174f3023294`
- CLI image `2e499b67a5b6b3be124292f4425ed113bd6f6710a7c51bf1601e1ef62423eb5c`
- Startup probe image `b0243b8a1e736fd4e6c010b596dea672aa0d4b34d9b66d23650965835b3f96a4`
- CLI receipts concatenated in table order, including newlines,
  `363df61e67333f82039926c1a46583d8a918c635371c4fc30f916d9deadf3945`.
  This table retains the redacted results. Fresh PIDs and nonces change receipts.
  Keep each run's full JSONL, lock, archive and image identity together.

## Reproduce the CLI comparison

Provision public inputs separately on Linux x64. Use Node 24.22.3, pnpm
10.34.10 and npm 11.19.1 for this build. A newly resolved overlay can differ.
Use a fresh private directory outside the checkout as `out`. Only the explicit
context goes into Docker. Never copy a home, checkout, npm configuration or
credentials. Use the local daemon. Run from the repo root in Bash.

```bash
set -euo pipefail
: "${out:?set an absolute fresh output path}"
mkdir -m700 "$out"
mkdir "$out/context" "$out/pack"
ctx="$out/context"
node --test scripts/native-client/self-check.mjs scripts/native-client/peer-check.mjs scripts/native-client/doctor-self-check.mjs
pnpm install --frozen-lockfile
pnpm run build
pnpm pack --pack-destination "$out/pack"
cp "$out"/pack/*.tgz "$ctx/candidate.tgz"
(cd dist && export LC_ALL=C && sha256sum *.js) > "$ctx/runtime.sha256"
cp scripts/scope-vscode/{migration,migration-guest,check,start}.mjs scripts/native-client/peer.mjs "$ctx/"
head -1 scripts/scope-vscode/Dockerfile > "$ctx/Dockerfile"
cat >> "$ctx/Dockerfile" <<'EOF'
COPY --chown=1000:1000 . /app/
USER 1000:1000
ENTRYPOINT ["/usr/bin/env","-i","HOME=/home/node","PATH=/usr/local/bin:/usr/bin:/bin","LANG=C.UTF-8","node","/app/migration-guest.mjs"]
EOF
(
  cd "$ctx"
  echo '{"private":true,"dependencies":{"@getmcpm/cli":"file:./candidate.tgz"}}' > package.json
  npm install --package-lock-only --ignore-scripts --no-audit --no-fund
  npm ci --ignore-scripts --no-audit --no-fund
  sha256sum candidate.tgz package-lock.json runtime.sha256 *.mjs Dockerfile
)
docker build --network none --iidfile "$out/cli.id" "$ctx"
limits=(--network none --read-only --user 1000:1000 --cap-drop ALL
  --security-opt no-new-privileges --init --pids-limit 256 --memory 2g --cpus 2
  --tmpfs /home/node:rw,noexec,nosuid,size=256m,uid=1000,gid=1000
  --tmpfs /work:rw,noexec,nosuid,size=256m,uid=1000,gid=1000
  --tmpfs /tmp:rw,noexec,nosuid,size=128m,uid=1000,gid=1000)
for id in editor portable editor-user portable-user migration collision interactive disabled malformed; do
  docker run --rm "${limits[@]}" "$(cat "$out/cli.id")" "$id" cli > "$out/$id.jsonl"
  test "$(wc -l < "$out/$id.jsonl")" = 2
done
```

The native self-check entry point imports
[`migration-self-check.mjs`](../scripts/scope-vscode/migration-self-check.mjs).
Run that file with `node --test` for just the migration checks.

The first line records expectations and the initial snapshot. Require exit
zero and the complete second line, including per-origin direct traces. Recheck
`checkCli(spec, observed)` and `checkEcho([origin], trace)` for every ordered
control. A failed control invalidates absence claims. The guest checks runtime
bytes and the lock's archive integrity. Independently compare hashes to the
outside inputs. Same-user hashes alone cannot authenticate a build.

### Fixture identity and ordering

Each guest generates a fresh 32-hex binding independent of the call nonce.
Only the migration launcher opts the shared peer into a single tool named
`echo_<origin index>_<binding>` (E, P, U, C are 0 through 3). The checker
requires one launch and one PID, an initialize request and response, exactly
one client `notifications/initialized`, then a tools/list request and response.
It compares the sole advertised tool name and description with the expected
fixture values. Extra, late or missing messages invalidate the observation.

Before calling, the editor observer requires a unique tool with the exact
`mcp_same_` prefix plus that name and the same description. If Code changes
the namespace or hides this metadata, abstain and record unknown. This is a
correlation check in a closed synthetic guest. It cannot authenticate a
hostile peer. A successful call additionally requires the paired tools/call
for that tool, the fresh challenge, source, PID and matching returned text.

## Manual native follow-up on a compatible isolated guest

Use the same limits, fresh container per decision, no host mounts, sockets,
external display, published ports, credentials, user data or other extensions.
Use an in-guest operator console for Xvfb (local screen capture and input only). Stop if isolation, attribution or sandboxed
startup fails. Keep default trust, discovery, autostart and tool consent.
Do not reuse the older syntax harness launch flags or auto-approval driver.

1. Verify the signed stable `InRelease` from `https://packages.microsoft.com/repos/code/dists/stable/`
   against Microsoft release key `BC528686B50D79E339D3721CEB3E94ADBE1229CF`.
   Verify its SHA-256 for `main/binary-amd64/Packages.gz`, then the indexed
   `code_1.141.0-1791276758_amd64.deb` (249220234 bytes,
   `d0ff4f7702957d897d2e06956f8d42a08250c5df8339de3bec8190e56f726277`).
   Extract with `dpkg-deb -x` and verify stable quality and commit in
   `usr/share/code/resources/app/product.json`. Preserve the package modes. Make fixture files readable by UID 1000.
2. In a separate explicit build context use the first five lines of the
   [Dockerfile](../scripts/scope-vscode/Dockerfile) for the pinned base, Xvfb
   and libraries. Copy extracted `usr/share/code` to `/opt/code`, the five
   world-readable fixture modules above to `/app` and `capture.cjs` to `/app/extensions/migration`.
   Add this `/app/extensions/migration/package.json` and finish with `USER 1000:1000`.

   ```json
   {"name":"migration","publisher":"fixture","version":"1.0.0","engines":{"vscode":"1.141.0"},"main":"./capture.cjs","capabilities":{"untrustedWorkspaces":{"supported":true}},"contributes":{"commands":[{"command":"migration.capture","title":"Fixture: Capture Echo"}]}}
   ```

3. Inside the isolated guest with a clean environment and HOME `/home/node`,
   run `node /app/migration-guest.mjs editor seed` before Xvfb. Substitute
   each case ID above. Seed mode writes no control traffic. Start
   `Xvfb :97 -screen 0 1280x800x24 -nolisten tcp`, wait for its socket and run
   `DISPLAY=:97 /opt/code/code --disable-telemetry --disable-updates --skip-welcome --skip-release-notes --extensions-dir /app/extensions /work/native-project`.
   Check the exact profile, folder and visible trust prompt. Stop on account
   requirements, unexpected prompts or ambiguous identity. Bound each run to
   180 seconds. Capture only synthetic decisions and logs before teardown.
4. Establish a trusted E positive first. Use the normal workspace UI, then
   **MCP: List Servers** and start only the named fixture if needed. Record
   any server prompt separately. Run **Fixture: Capture Echo** once and allow
   only the synthetic echo once if prompted. Compare `/work/editor.json`,
   `fixture.json`, `starts.jsonl` and `wire.jsonl` after shutdown. Require the
   same guest binding, exact nonce and client text, one PID and source, and ordered wire
   messages through `checkEcho`. Recheck the input snapshot. Preserve partial
   observations, including extra traffic, as unknown on any mismatch.
5. Repeat E in Restricted Mode expecting no project launch. The observer
   records trust and abstains there, so silence alone cannot prove blocking.
   Separately repeat trusted E with a visible tool denial expecting discovery
   but no call. Test actual disablement via the fixture's **Disable** UI in
   a separate disposable profile and record the observation window after
   disablement. Compare each to the working trusted control. Missing prompts,
   timeouts or missing logs are inconclusive. A client refusal cannot establish
   a Guard block. Guard was outside this measurement. Any future Guard claim
   requires a paired allowed control, matching block event and independent
   evidence the denied request never reached the peer.
6. For collisions, record all launches and stop before calling if discovery
   is ambiguous. For portable consumption or forwarding require separate
   session identity, version and session-side response in a local Copilot CLI
   session. Expect the interactive entry to be excluded from forwarding.
   Skip if unavailable offline or if authentication is requested.
