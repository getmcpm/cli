/**
 * Barrel export for src/commands/.
 *
 * Re-exports all register functions so src/index.ts can import from one place.
 * Also exports a convenience registerCommands() that registers all commands at once.
 */

import type { Command } from "commander";
import { registerSearch } from "./search.js";
import { registerInstallCommand } from "./install.js";
import { registerInfo } from "./info.js";
import { registerList } from "./list.js";
import { registerRemoveCommand } from "./remove.js";
import { registerDoctorCommand } from "./doctor.js";
import { registerAuditCommand } from "./audit.js";
import { registerUpdateCommand } from "./update.js";
import { registerInitCommand } from "./init.js";
import { registerImportCommand } from "./import.js";
import { registerServeCommand } from "./serve.js";
import { registerDisableCommand } from "./disable.js";
import { registerEnableCommand } from "./enable.js";
import { registerCompletionsCommand } from "./completions.js";
import { registerAliasCommand } from "./alias.js";
import { registerExportCommand } from "./export.js";
import { registerLockCommand } from "./lock.js";
import { registerUpCommand } from "./up.js";
import { registerVerifyCommand } from "./verify.js";
import { registerDiffCommand } from "./diff.js";
import { registerSyncCommand } from "./sync.js";
import { registerPublishCommand } from "./publish/index.js";
import { registerOutdatedCommand } from "./outdated.js";
import { registerGuardCommand } from "./guard.js";
import { registerSecretsCommand } from "./secrets.js";
import { registerPreviewVSCodeCommand } from "./preview-vscode.js";
import { registerScopeCommand } from "./scope.js";
import { registerReviewArtifactsCommand } from "./review-artifacts.js";
import { registerWhyCommand } from "./why.js";

export { registerSearch } from "./search.js";
export { registerInstallCommand, handleInstall, resolveInstallEntry, formatTrustScore } from "./install.js";
export type { InstallDeps, InstallOptions } from "./install.js";
export { registerInfo } from "./info.js";
export { registerList } from "./list.js";
export { registerRemoveCommand } from "./remove.js";
export { registerDoctorCommand } from "./doctor.js";
export { registerAuditCommand } from "./audit.js";
export { registerUpdateCommand } from "./update.js";
export { registerInitCommand, handleInit, STARTER_STACK } from "./init.js";
export type { InitDeps, InitOptions } from "./init.js";
export { registerImportCommand, handleImport } from "./import.js";
export type { ImportDeps, ImportOptions } from "./import.js";
export { registerServeCommand } from "./serve.js";
export { handleToggleServer } from "./toggle.js";
export type { ToggleDeps, ToggleOptions } from "./toggle.js";
export { registerDisableCommand, handleDisable } from "./disable.js";
export type { DisableDeps, DisableOptions } from "./disable.js";
export { registerEnableCommand, handleEnable } from "./enable.js";
export type { EnableDeps, EnableOptions } from "./enable.js";
export { registerCompletionsCommand, handleCompletions } from "./completions.js";
export type { ShellType, CompletionsDeps } from "./completions.js";
export { registerAliasCommand, handleAlias } from "./alias.js";
export type { AliasDeps, AliasOptions } from "./alias.js";
export { registerExportCommand, handleExport } from "./export.js";
export type { ExportDeps, ExportOptions } from "./export.js";
export { registerLockCommand, handleLock } from "./lock.js";
export type { LockDeps, LockOptions } from "./lock.js";
export { registerUpCommand, handleUp } from "./up.js";
export type { UpDeps, UpOptions } from "./up.js";
export { registerVerifyCommand, verifyHandler } from "./verify.js";
export type { VerifyDeps, VerifyOpts, VerifyModel } from "./verify.js";
export { registerDiffCommand, handleDiff } from "./diff.js";
export type { DiffDeps, DiffOptions } from "./diff.js";
export { registerSyncCommand, handleSync } from "./sync.js";
export type { SyncDeps, SyncOptions, SyncResult } from "./sync.js";
export {
  registerSecretsCommand,
  handleSecretsSet,
  handleSecretsList,
  handleSecretsGet,
  handleSecretsRemove,
} from "./secrets.js";
export type { SecretsDeps } from "./secrets.js";
export { registerPreviewVSCodeCommand } from "./preview-vscode.js";
export { registerScopeCommand } from "./scope.js";
export { registerReviewArtifactsCommand } from "./review-artifacts.js";
export { registerWhyCommand, handleWhy } from "./why.js";
export type { WhyDeps, WhyOptions } from "./why.js";

export function registerCommands(program: Command, guardDisconnect?: AbortSignal): void {
  registerSearch(program);
  registerInstallCommand(program);
  registerInfo(program);
  registerList(program);
  registerRemoveCommand(program);
  registerDoctorCommand(program);
  registerAuditCommand(program);
  registerUpdateCommand(program);
  registerInitCommand(program);
  registerImportCommand(program);
  registerServeCommand(program);
  registerDisableCommand(program);
  registerEnableCommand(program);
  registerCompletionsCommand(program);
  registerAliasCommand(program);
  registerExportCommand(program);
  registerLockCommand(program);
  registerUpCommand(program);
  registerVerifyCommand(program);
  registerDiffCommand(program);
  registerSyncCommand(program);
  registerOutdatedCommand(program);
  registerPublishCommand(program);
  registerGuardCommand(program, guardDisconnect);
  registerSecretsCommand(program);
  registerWhyCommand(program);
  registerPreviewVSCodeCommand(program);
  registerScopeCommand(program);
  registerReviewArtifactsCommand(program);
}
