import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parse } from "yaml";

const DIST = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));
const run = promisify(execFile);
const SIGNATURES = [
  "discovery-metadata-injection",
  "owasp-mcp-2-instruction-injection-in-response",
  "owasp-mcp-7-path-exfil-in-args",
];

// CI builds dist before running this cross-process regression.
describe.skipIf(!existsSync(DIST))("concurrent guard policy commands", () => {
  let fixtureHome: string;

  beforeEach(async () => {
    fixtureHome = await mkdtemp(path.join(tmpdir(), "mcpm-policy-concurrency-"));
  });

  afterEach(async () => {
    await rm(fixtureHome, { recursive: true, force: true });
  });

  function guard(...args: string[]) {
    return run(process.execPath, [DIST, "guard", ...args], {
      env: { ...process.env, HOME: fixtureHome, USERPROFILE: fixtureHome },
      timeout: 4_000,
    });
  }

  async function readSavedPolicy() {
    const policyPath = path.join(fixtureHome, ".mcpm", "guard-policy.yaml");
    const raw = await readFile(policyPath, "utf-8");
    const checksum = await readFile(`${policyPath}.integrity`, "utf-8");
    expect(checksum.trim()).toBe(`sha256:${createHash("sha256").update(raw).digest("hex")}`);
    return parse(raw);
  }

  test("retains distinct mutes applied concurrently on first use", async () => {
    await Promise.all(SIGNATURES.map((id) => guard("mute", id)));

    expect(await readSavedPolicy()).toEqual({
      signature_overrides: expect.arrayContaining(
        SIGNATURES.map((id) => ({ id, action: "ignore" })),
      ),
    });
  });

  test("preserves both an unmute and a pause removal made concurrently", async () => {
    const [removed, retained] = SIGNATURES;
    await guard("mute", removed);
    await guard("mute", retained);
    await guard("pause", "--for", "10m");

    await Promise.all([guard("unmute", removed), guard("pause", "--off")]);

    expect(await readSavedPolicy()).toEqual({
      signature_overrides: [{ id: retained, action: "ignore" }],
    });
  });
});
