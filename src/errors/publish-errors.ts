/**
 * Typed error codes + message templates for mcpm publish.
 * Pattern: mcpm <command>: <problem>.\n  Cause: <why>\n  Fix: <what to do>
 */

// Strip ANSI escape sequences and control characters from scanner messages
// before interpolating into user-facing error output.
const stripAnsi = (s: string) => s.replace(/[\x00-\x1F\x7F]|\x1B\[[0-9;]*m/g, "");

export const PublishErrors = {
  manifestNotFound(): Error {
    return new Error(
      [
        "mcpm publish: No .mcpm-publish.yaml found in this directory.",
        "  Cause: The manifest is missing or you are in the wrong project directory.",
        "  Fix:   Check the directory. If needed, run 'mcpm publish scaffold' and review the manifest.",
        "         Run 'mcpm publish check' with the original preview options, including --json if used.",
      ].join("\n")
    );
  },

  /** Pass blocking findings — callers pre-filter. Includes exfil-arg mediums (issue #24). */
  trustGateBlocked(
    findings: Array<{ severity: "critical" | "high" | "medium" | "low"; message: string }>,
    mediumThreshold: number
  ): Error {
    const list = findings
      .map((f) => `    [${f.severity.toUpperCase()}] ${stripAnsi(f.message)}`)
      .join("\n");
    return new Error(
      [
        "mcpm publish: Security findings block submission.",
        `  Cause: A critical or high finding, data-exfiltration-shaped arguments, or ${mediumThreshold} or more medium findings block submission.`,
        "  Fix:   Resolve the findings below, then re-run 'mcpm publish check':",
        list,
      ].join("\n")
    );
  },

  tokenRequired(): Error {
    return new Error(
      [
        "mcpm publish: GitHub authentication required.",
        "  Cause: No GitHub token found in environment.",
        "  Fix:   Set GITHUB_TOKEN (or MCPM_TOKEN) in your environment:",
        "           export GITHUB_TOKEN=ghp_...",
        "         To create a token: https://github.com/settings/personal-access-tokens/new",
      ].join("\n")
    );
  },
} as const;
