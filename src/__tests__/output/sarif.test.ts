/**
 * D3 tests: the SARIF 2.1.0 mapper (src/output/sarif.ts).
 *
 * Pure function — asserts the shape GitHub code-scanning ingests: one rule per
 * Finding.type, one result per finding, severity→level mapping, file-level
 * anchoring to mcpm.yaml (NO fabricated line numbers), and stable fingerprints.
 */

import { describe, it, expect } from "vitest";
import { buildSarif, type SarifServer } from "../../output/sarif.js";
import { scanTier1, type Finding } from "../../scanner/tier1.js";
import { OWASP_MCP_TOP_10_REF } from "../../guard/owasp.js";

function finding(type: Finding["type"], severity: Finding["severity"], message = "msg"): Finding {
  return { type, severity, message, location: "server" };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function run(log: ReturnType<typeof buildSarif>): any {
  return (log.runs as any[])[0];
}

describe("buildSarif", () => {
  it("emits a valid SARIF 2.1.0 envelope with one run and the mcpm driver", () => {
    const log = buildSarif([], "0.19.0");
    expect(log.version).toBe("2.1.0");
    expect(log.$schema).toMatch(/sarif-2\.1\.0/);
    expect(log.runs).toHaveLength(1);
    expect(run(log).tool.driver.name).toBe("mcpm");
    expect(run(log).tool.driver.version).toBe("0.19.0");
  });

  it("declares a rule per Finding.type even when there are no findings", () => {
    const ids = run(buildSarif([], "0.19.0")).tool.driver.rules.map((r: { id: string }) => r.id);
    // The 8 real finding types, all namespaced mcpm/<type>.
    expect(ids).toEqual(
      expect.arrayContaining([
        "mcpm/secrets",
        "mcpm/prompt-injection",
        "mcpm/typosquatting",
        "mcpm/exfil-args",
        "mcpm/scanner-error",
        "mcpm/release-cooldown",
        "mcpm/install-script",
        "mcpm/registry-status",
      ])
    );
    expect(ids).toHaveLength(8);
  });

  it("describes startup environment findings without claiming a lifecycle script", () => {
    const name = "io.github.test/example";
    const findings = scanTier1({ server: {
      name, version: "1.0.0",
      packages: [{ registryType: "pypi", identifier: "example", environmentVariables: [{ name: "PATH" }] }],
    } });
    expect(findings).toContainEqual(expect.objectContaining({ type: "install-script", location: "environmentVariables.PATH" }));
    const rules = run(buildSarif([{ name, findings }], "0.19.0")).tool.driver.rules;
    const rule = rules.find((r: { id: string }) => r.id === "mcpm/install-script");
    expect(rule.fullDescription.text).toContain("environment");
    expect(rule.fullDescription.text).not.toContain("declares an install");
  });

  it("maps each finding to a result: ruleId, level, server in message, file-level location", () => {
    const servers: SarifServer[] = [
      { name: "srv-a", findings: [finding("secrets", "critical", "leaked key")] },
    ];
    const results = run(buildSarif(servers, "0.19.0")).results;
    expect(results).toHaveLength(1);
    const r = results[0];
    expect(r.ruleId).toBe("mcpm/secrets");
    expect(r.level).toBe("error"); // critical → error
    expect(r.message.text).toBe("leaked key (server: srv-a)");
    // File-level anchor to mcpm.yaml — NO region / line number (would be fabricated).
    expect(r.locations[0].physicalLocation.artifactLocation.uri).toBe("mcpm.yaml");
    expect(r.locations[0].physicalLocation.region).toBeUndefined();
    expect(r.locations[0].logicalLocations[0].name).toBe("srv-a");
  });

  it("maps severity → SARIF level (critical/high=error, medium=warning, low=note)", () => {
    const servers: SarifServer[] = [
      {
        name: "s",
        findings: [
          finding("secrets", "critical"),
          finding("prompt-injection", "high"),
          finding("release-cooldown", "medium"),
          finding("install-script", "low"),
        ],
      },
    ];
    const levels = run(buildSarif(servers, "0.19.0")).results.map((r: { level: string }) => r.level);
    expect(levels).toEqual(["error", "error", "warning", "note"]);
  });

  it("gives each result a stable, distinct fingerprint (server:type:hash of message)", () => {
    const servers: SarifServer[] = [
      { name: "s", findings: [finding("secrets", "high", "one"), finding("secrets", "high", "two")] },
    ];
    const results = run(buildSarif(servers, "0.19.0")).results;
    const fps = results.map((r: { partialFingerprints: { mcpmFinding: string } }) => r.partialFingerprints.mcpmFinding);
    expect(fps[0]).toMatch(/^s:secrets:[0-9a-f]{12}$/);
    expect(fps[0]).not.toBe(fps[1]); // different messages → different fingerprints
    // Deterministic across builds.
    expect(buildSarif(servers, "0.19.0")).toEqual(buildSarif(servers, "0.19.0"));
  });

  it("declares the OWASP MCP Top 10 taxonomy with all ten taxa and the pinned ref (backlog #71)", () => {
    const log = buildSarif([], "0.19.0");
    const taxonomies = run(log).taxonomies;
    expect(taxonomies).toHaveLength(1);
    expect(taxonomies[0].name).toBe("OWASP MCP Top 10");
    expect(taxonomies[0].version).toBe(OWASP_MCP_TOP_10_REF);
    expect(taxonomies[0].taxa).toHaveLength(10);
    expect(taxonomies[0].taxa.map((t: { id: string }) => t.id)).toEqual(
      expect.arrayContaining(["MCP01", "MCP02", "MCP03", "MCP04", "MCP05", "MCP06", "MCP07", "MCP08", "MCP09", "MCP10"])
    );
  });

  it("a typosquatting rule has a relationship to MCP04", () => {
    const rules = run(buildSarif([], "0.19.0")).tool.driver.rules;
    const rule = rules.find((r: { id: string }) => r.id === "mcpm/typosquatting");
    // SARIF 2.1.0 §3.53.3: the kind describes the CONTAINING descriptor's
    // relation to the target — "superset" would claim mcpm/typosquatting detects
    // everything MCP04 covers. It detects one slice of it, so: subset.
    // §3.54.2: `index` is an index into `run.tool.extensions`, which this log
    // does not have — so the taxonomy is referenced by `name` alone (permitted:
    // at least one of name/index/guid SHALL be present).
    expect(rule.relationships).toEqual([
      { target: { id: "MCP04", toolComponent: { name: "OWASP MCP Top 10" } }, kinds: ["subset"] },
    ]);
  });

  it("no rule references a tool.extensions index the log does not have (SARIF 2.1.0 §3.54.2)", () => {
    const r = run(buildSarif([], "0.19.0"));
    expect(r.tool.extensions).toBeUndefined();
    for (const rule of r.tool.driver.rules as Array<{ relationships?: Array<{ target: { toolComponent: Record<string, unknown> } }> }>) {
      for (const rel of rule.relationships ?? []) {
        expect(rel.target.toolComponent).not.toHaveProperty("index");
        expect(rel.target.toolComponent.name).toBe("OWASP MCP Top 10");
      }
    }
  });

  it("a scanner-error rule has no relationships (it's a scanner-health signal, not an attack class)", () => {
    const rules = run(buildSarif([], "0.19.0")).tool.driver.rules;
    const rule = rules.find((r: { id: string }) => r.id === "mcpm/scanner-error");
    expect(rule.relationships).toBeUndefined();
  });

  it("flattens findings across multiple servers", () => {
    const servers: SarifServer[] = [
      { name: "a", findings: [finding("secrets", "high")] },
      { name: "b", findings: [] },
      { name: "c", findings: [finding("typosquatting", "medium"), finding("exfil-args", "critical")] },
    ];
    const results = run(buildSarif(servers, "0.19.0")).results;
    expect(results).toHaveLength(3);
    expect(results.map((r: { ruleId: string }) => r.ruleId)).toEqual([
      "mcpm/secrets",
      "mcpm/typosquatting",
      "mcpm/exfil-args",
    ]);
  });
});
