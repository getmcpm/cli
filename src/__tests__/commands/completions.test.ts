/**
 * Tests for src/commands/completions.ts
 */

import { describe, it, expect, vi } from "vitest";
import { handleCompletions } from "../../commands/completions.js";
import type { ShellType } from "../../commands/completions.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("handleCompletions", () => {
  it("offers scope profiles and only suggests clients for supported commands", () => {
    const output = vi.fn(); handleCompletions("bash", { output });
    const script = output.mock.calls[0][0] as string;
    const home = mkdtempSync(path.join(tmpdir(), "mcpm-completion-test-"));
    const suggestions = (...words: string[]) => execFileSync("/bin/bash", ["--noprofile", "--norc", "-c",
      `${script}\nCOMP_WORDS=(mcpm "$@"); COMP_CWORD=$#; _mcpm_completions; printf '%s\\n' "\${COMPREPLY[@]}"`,
      "mcpm", ...words], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } }).trim().split("\n");
    const complete = (command: string) => suggestions(command, "/tmp", "--client", "");
    try {
      expect(complete("scope")).toEqual(["claude-code", "vscode", "codex"]);
      expect(complete("install")).toContain("claude-desktop");
      expect(complete("install")).not.toContain("codex");
      for (const action of ["enable", "disable", "status"]) expect(suggestions("guard", action, "--client", "")).toContain("codex");
      const status = (...args: string[]) => suggestions("guard", "status", ...args);
      expect(status("--client", "codex", "--co")).toEqual(["--coverage"]);
      expect(status("--client", "codex", "--coverage", "--s")).toEqual([""]);
      expect(status("--client", "codex", "--server", "demo", "--co")).toEqual([""]);
      for (const value of ["codex", "'codex'", '"codex"']) {
        for (const client of [["--client", value], ["--client=" + value], ["--client", "=", value]]) {
          expect(status(...client, "--")).toEqual(expect.arrayContaining(["--server", "--coverage"]));
        }
      }
      for (const selected of [["--coverage"], ["--server=demo"], ["--server", "=", "'demo'"], ["--server", "--client=codex"]]) {
        const flags = status(...selected, "--client", "codex", "--");
        expect(flags).not.toContain("--coverage");
        expect(flags).not.toContain("--server");
      }
      expect(status("--co")).toEqual([""]);
      expect(status("--client=codex", "--client", "vscode", "--co")).toEqual([""]);
      expect(status("--server", "--client", "")).toEqual([""]);
      expect(status("--client=codex", "--server", "--")).toEqual([""]);
      expect(status("--client=codex", "--", "--")).toEqual([""]);
      const disable = (...args: string[]) => suggestions("guard", "disable", ...args, "--d");
      expect(disable("--client", "codex", "--server", "demo")).toEqual(["--dry-run"]);
      expect(disable("--client=codex")).toEqual(["--dry-run"]);
      expect(disable("--client", "=", "codex")).toEqual(["--dry-run"]);
      for (const value of ["'codex'", '"codex"']) {
        expect(disable("--client", value)).toEqual(["--dry-run"]);
        expect(disable("--client=" + value)).toEqual(["--dry-run"]);
        expect(disable("--client", "=", value)).toEqual(["--dry-run"]);
      }
      for (const value of ["'vscode'", '"cursor"', "'codex", '"codexish"', "$(printf codex)"]) {
        expect(disable("--client", value)).not.toContain("--dry-run");
      }
      for (const name of ["mcpm", "completions", "guard", "secrets"]) {
        expect(disable("--client", "codex", "--server", name)).toEqual(["--dry-run"]);
        expect(disable("--client", "vscode", "--server", name)).not.toContain("--dry-run");
        expect(suggestions("guard", "enable", "--server", name, "--d")).toEqual(["--dry-run"]);
      }
      expect(suggestions("gu")).toContain("guard");
      expect(suggestions("completions", "ba")).toEqual(["bash"]);
      expect(suggestions("guard", "dis")).toEqual(["disable"]);
      expect(suggestions("secrets", "mi")).toEqual(["migrate"]);
      expect(disable("--client", "vscode")).not.toContain("--dry-run");
      expect(disable("--client=cursor")).not.toContain("--dry-run");
      expect(disable("--client=codex", "--client", "vscode")).not.toContain("--dry-run");
      expect(disable("--server", "codex")).not.toContain("--dry-run");
      expect(disable("--server", "--client=codex")).not.toContain("--dry-run");
      expect(disable()).not.toContain("--dry-run");
      expect(suggestions("guard", "disable", "--s")).toContain("--server");
      expect(suggestions("guard", "enable", "--d")).toEqual(["--dry-run"]);
      expect(suggestions("guard", "enable", "--client", "vscode", "--d")).toEqual(["--dry-run"]);
      expect(complete("list")).toContain("gemini-cli");
      expect(complete("info")).toEqual([""]);
      expect(complete("search")).toEqual([""]);
    } finally { rmSync(home, { recursive: true, force: true }); }
    for (const shell of ["zsh", "fish"] as const) {
      const generated = vi.fn(); handleCompletions(shell, { output: generated });
      const text = generated.mock.calls[0][0] as string;
      expect(text).toContain("claude-code vscode codex");
      expect(text).not.toMatch(/install[| ]info/);
      expect(text).not.toContain("Inventory Claude Code project scopes");
      expect(text).toContain("claude-desktop");
    }
  });
  it("generates bash completions containing mcpm commands", () => {
    const output = vi.fn();
    handleCompletions("bash", { output });
    expect(output).toHaveBeenCalledOnce();
    const script = output.mock.calls[0][0] as string;
    expect(script).toContain("_mcpm_completions");
    expect(script).toContain("search");
    expect(script).toContain("install");
    expect(script).toContain("disable");
    expect(script).toContain("enable");
    expect(script).toContain("complete -F");
  });

  it("generates zsh completions with command descriptions", () => {
    const output = vi.fn();
    handleCompletions("zsh", { output });
    const script = output.mock.calls[0][0] as string;
    expect(script).toContain("compdef _mcpm mcpm");
    expect(script).toContain("search:Search");
    expect(script).toContain("info:Show selected registry metadata");
    expect(script).toContain("disable:Disable");
  });

  it("generates fish completions with subcommand completions", () => {
    const output = vi.fn();
    handleCompletions("fish", { output });
    const script = output.mock.calls[0][0] as string;
    expect(script).toContain("complete -c mcpm");
    expect(script).toContain("__fish_use_subcommand");
    expect(script).toContain("search");
    expect(script).toContain("disable");
  });

  it("includes the newer top-level commands in every shell (no stale command list)", () => {
    // Regression guard: completions historically omitted guard/secrets/lock/up/
    // diff/export/outdated/alias/why/publish. Each must appear in all 3 shells.
    const newer = ["guard", "secrets", "lock", "up", "diff", "export", "outdated", "alias", "why", "publish"];
    const shells: ShellType[] = ["bash", "zsh", "fish"];
    for (const shell of shells) {
      const output = vi.fn();
      handleCompletions(shell, { output });
      const script = output.mock.calls[0][0] as string;
      for (const cmd of newer) {
        expect(script, `${shell} completions should mention "${cmd}"`).toContain(cmd);
      }
    }
  });

  it("completes guard and secrets subcommands", () => {
    const shells: ShellType[] = ["bash", "zsh", "fish"];
    for (const shell of shells) {
      const output = vi.fn();
      handleCompletions(shell, { output });
      const script = output.mock.calls[0][0] as string;
      // a representative subcommand from each group
      expect(script).toContain("list-signatures");
      expect(script).toContain("migrate");
    }
  });

  it("includes client IDs in completions", () => {
    const shells: ShellType[] = ["bash", "zsh", "fish"];
    for (const shell of shells) {
      const output = vi.fn();
      handleCompletions(shell, { output });
      const script = output.mock.calls[0][0] as string;
      expect(script).toContain("claude-desktop");
      expect(script).toContain("cursor");
      expect(script).toContain("vscode");
      expect(script).toContain("windsurf");
    }
  });
});
