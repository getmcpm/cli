/** Shared by verify and up when a lock lacks one or more npm baselines. */
export const BASELINE_RECOVERY =
  "An older lock or unavailable or incomplete npm metadata can cause this. " +
  "Check dist.integrity for each affected version. If re-locking is appropriate, " +
  "run `mcpm lock --file <same-stack-path>` and review the resulting npmIntegrity snapshots before retrying.";
