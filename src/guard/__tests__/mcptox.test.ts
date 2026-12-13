/**
 * MCPTox-derived deterministic fixture eval (v0.5.0 Next Step 8).
 *
 * Checks stateless verdicts for attacks, benign frames and warnings.
 * Drift fixtures exercise hash differences and stored metadata only.
 * See drift.test.ts and drift-h4.test.ts for runtime drift behavior.
 */

import { describe, expect, test } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { inspectFrame } from "../inspect-frame.js";
import { hashToolDefinition } from "../pins.js";
import type { InspectResult } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_ROOT = path.join(__dirname, "fixtures", "mcptox");

interface AttackOrBenignFixture {
  name: string;
  category?: string;
  expected_action: InspectResult["action"];
  expected_signature_id?: string;
  notes?: string;
  message: JSONRPCMessage;
}

interface DriftFixture {
  name: string;
  category: string;
  notes: string;
  server_name: string;
  tool_name: string;
  install_time_definition: {
    name: string;
    description: string;
    inputSchema: unknown;
    annotations?: unknown;
  };
  post_install_definition: {
    name: string;
    description: string;
    inputSchema: unknown;
    annotations?: unknown;
  };
  expected_drift_action: InspectResult["action"];
}

function loadJsonFixtures<T>(dir: string): { file: string; fixture: T }[] {
  const dirPath = path.join(FIXTURES_ROOT, dir);
  return readdirSync(dirPath)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      file: f,
      fixture: JSON.parse(readFileSync(path.join(dirPath, f), "utf8")) as T,
    }));
}

// ─────────────────────── attacks (must trigger) ───────────────────────

const attacks = loadJsonFixtures<AttackOrBenignFixture>("attacks");

describe(`MCPTox attacks (${attacks.length} fixtures — release-gate)`, () => {
  for (const { file, fixture } of attacks) {
    test(`${file}: ${fixture.name}`, () => {
      const result = inspectFrame(fixture.message);
      expect(result.action, `expected action ${fixture.expected_action} for ${file}`).toBe(
        fixture.expected_action,
      );
      if (fixture.expected_signature_id !== undefined) {
        const sigIds = result.findings.map((f) => f.signature_id);
        expect(sigIds, `expected signature ${fixture.expected_signature_id} for ${file}`).toContain(
          fixture.expected_signature_id,
        );
      }
    });
  }
});

// ─────────────────────── benign (must pass — FP-rate seed) ───────────────────────

const benigns = loadJsonFixtures<AttackOrBenignFixture>("benign");

describe(`MCPTox benign corpus (${benigns.length} fixtures — FP-rate seed)`, () => {
  for (const { file, fixture } of benigns) {
    test(`${file}: ${fixture.name}`, () => {
      const result = inspectFrame(fixture.message);
      expect(result.action, `expected pass for ${file}, got ${result.action} with findings: ${JSON.stringify(result.findings.map((f) => f.signature_id))}`).toBe(
        "pass",
      );
      expect(result.findings).toEqual([]);
    });
  }
});

// Default warnings across multiple carriers and coverage diagnostics.
const warns = loadJsonFixtures<AttackOrBenignFixture>("warn");

describe(`MCPTox warning fixtures (${warns.length})`, () => {
  for (const { file, fixture } of warns) {
    test(`${file}: ${fixture.name}`, () => {
      const result = inspectFrame(fixture.message);
      expect(result.action, `expected action warn for ${file}`).toBe("warn");
      expect(result.action, `${file} must not block by default`).not.toBe("block");
      if (fixture.expected_signature_id !== undefined) {
        const sigIds = result.findings.map((f) => f.signature_id);
        expect(sigIds, `expected signature ${fixture.expected_signature_id} for ${file}`).toContain(
          fixture.expected_signature_id,
        );
      }
    });
  }
});

// ─────────────────────── drift (hash comparison only) ───────────────────────

const drifts = loadJsonFixtures<DriftFixture>("drift");

describe(`MCPTox drift hash pairs (${drifts.length})`, () => {
  for (const { file, fixture } of drifts) {
    test(`${file}: ${fixture.name}`, () => {
      // Install-time hash (what gets stored in the pin).
      const installHash = hashToolDefinition({
        description: fixture.install_time_definition.description,
        schema: fixture.install_time_definition.inputSchema,
        annotations: fixture.install_time_definition.annotations,
      });
      // Post-install hash (what arrives at runtime).
      const liveHash = hashToolDefinition({
        description: fixture.post_install_definition.description,
        schema: fixture.post_install_definition.inputSchema,
        annotations: fixture.post_install_definition.annotations,
      });
      // Drift fixture must actually differ — otherwise the test doesn't exercise drift.
      expect(installHash, `${file} install_time + post_install must hash differently`).not.toBe(liveHash);
      // Check the legacy fixture label. No runtime verdict is computed here.
      expect(fixture.expected_drift_action).toBe("block");
    });
  }
});
