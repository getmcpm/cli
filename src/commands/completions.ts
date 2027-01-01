/**
 * `mcpm completions <shell>` command handler.
 *
 * Generates shell completion scripts for bash, zsh, and fish.
 * Users pipe the output into their shell config to enable tab-completion.
 *
 * Usage:
 *   mcpm completions bash >> ~/.bashrc
 *   mcpm completions zsh >> ~/.zshrc
 *   mcpm completions fish > ~/.config/fish/completions/mcpm.fish
 */

import { Command } from "commander";
import chalk from "chalk";
import { CLIENT_IDS } from "../config/paths.js";
import { SCOPE_CLIENTS } from "./scope.js";
import { stdoutOutput } from "../utils/output.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ShellType = "bash" | "zsh" | "fish";

export interface CompletionsDeps {
  output: (text: string) => void;
}

// ---------------------------------------------------------------------------
// Shell scripts
// ---------------------------------------------------------------------------

// Exported for the completions↔program invariant test (completions.test.ts),
// which asserts these stay in sync with the real Commander command surface so a
// command/subcommand added or removed can't silently leave the completions stale.
export const SUBCOMMANDS = [
  "search", "install", "info", "list", "remove", "audit", "update", "outdated",
  "scope", "preview-vscode", "review-artifacts", "doctor", "init", "import", "serve", "disable", "enable", "alias", "export",
  "lock", "up", "verify", "diff", "sync", "publish", "guard", "secrets", "why", "completions",
];

export const GUARD_SUBCOMMANDS =
  "enable disable status demo accept-drift mute unmute pause cleanup inspect list-signatures doctor-confine reset-integrity run";
export const SECRETS_SUBCOMMANDS = "set get list rm migrate";

function bashScript(): string {
  return `# mcpm bash completions
# Add to ~/.bashrc: eval "$(mcpm completions bash)"
_mcpm_completions() {
  local cur prev commands clients="" client_flag="" flags="--help"
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  commands="${SUBCOMMANDS.join(" ")}"
  case "\${COMP_WORDS[1]}" in
    scope) clients="${SCOPE_CLIENTS.join(" ")}" ;;
    list) clients="${CLIENT_IDS.join(" ")}" ;;
    remove|disable|enable|install|import)
      clients="${CLIENT_IDS.join(" ")}"
      client_flag=-c
      ;;
    guard)
      case "\${COMP_WORDS[2]}" in
        enable|disable) clients="${CLIENT_IDS.join(" ")} codex" ;;
        status) clients="codex" ;;
      esac
      if [[ "\${COMP_WORDS[2]}" == disable || "\${COMP_WORDS[2]}" == status ]]; then
        local i option client="" selected=""
        for ((i=3; i<COMP_CWORD; i++)); do
          option="\${COMP_WORDS[i]}"
          case "$option" in
            --client=*) client="\${option#*=}" ;;
            --coverage|--server=*) selected=1 ;;
            --client|--server)
              # Bash can split --client=codex at the equals sign.
              [[ "\${COMP_WORDS[i+1]}" == = ]] && ((i++))
              ((i++))
              if [[ "$option" == --client ]]; then
                client="\${COMP_WORDS[i]}"
              else
                selected=1
                # A server value can look like a flag, including --client.
                ((i >= COMP_CWORD)) && return 0
                ((i == COMP_CWORD-1)) && prev=""
              fi
              ;;
            --) return 0 ;;
          esac
        done
        case "$client" in
          "'codex'"|'"codex"') client=codex ;;
        esac
      fi
      ;;
  esac

  case "$COMP_CWORD:$prev" in
    1:mcpm)
      COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )
      return 0
      ;;
    *:--client|*:-c)
      if [[ -n "$clients" && ("$prev" == --client || "$prev" == "$client_flag") ]]; then
        COMPREPLY=( $(compgen -W "$clients" -- "\${cur}") )
      fi
      return 0
      ;;
    2:completions)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") )
      return 0
      ;;
    2:guard)
      COMPREPLY=( $(compgen -W "${GUARD_SUBCOMMANDS}" -- "\${cur}") )
      return 0
      ;;
    2:secrets)
      COMPREPLY=( $(compgen -W "${SECRETS_SUBCOMMANDS}" -- "\${cur}") )
      return 0
      ;;
  esac

  if [[ "\${cur}" == -* ]]; then
    case "\${COMP_WORDS[1]}:\${COMP_WORDS[2]}" in
      install:*) flags+=" --json --yes --force" ;;
      search:*) flags+=" --json --limit" ;;
      audit:*|update:*) flags+=" --json --yes" ;;
      info:*|list:*|outdated:*|scope:*|doctor:*|verify:*|diff:*|sync:*|why:*|publish:check|guard:inspect|guard:list-signatures|guard:doctor-confine) flags+=" --json" ;;
      remove:*|import:*|secrets:rm|secrets:remove|guard:accept-drift|guard:cleanup|guard:reset-integrity) flags+=" --yes" ;;
      init:*) flags+=" --force" ;;
      guard:enable) flags+=" --dry-run --server" ;;
      guard:disable)
        flags+=" --server"
        [[ "$client" == codex ]] && flags+=" --dry-run"
        ;;
      guard:status)
        if [[ -z "$selected" ]]; then
          flags+=" --server"
          [[ "$client" == codex ]] && flags+=" --coverage"
        fi
        ;;
      up:*) flags+=" --profile --dry-run --yes" ;;
      preview-vscode:*) flags+=" --file --profile --json" ;;
      review-artifacts:*) flags+=" --profile --json" ;;
      secrets:get) flags+=" --reveal" ;;
    esac
    COMPREPLY=( $(compgen -W "$flags \${clients:+--client}" -- "\${cur}") )
    return 0
  fi
}
complete -F _mcpm_completions mcpm`;
}

function zshScript(): string {
  return `# mcpm zsh completions
# Add to ~/.zshrc: eval "$(mcpm completions zsh)"
_mcpm() {
  local -a commands
  commands=(
    'search:Search the MCP registry for servers'
    'install:Install an MCP server with trust assessment'
    'info:Show selected registry metadata for an MCP server'
    'list:List all installed MCP servers'
    'remove:Remove an MCP server from client configs'
    'audit:Assess servers recorded in the mcpm store'
    'update:Check for and apply publication version changes'
    'outdated:Show publication version differences'
    'scope:Inventory fixed project/client sources'
    'preview-vscode:Preview project VS Code reconciliation'
    'review-artifacts:Compare local USTAR skill/plugin snapshots'
    'doctor:Check MCP setup health'
    'init:Scaffold a starter mcpm.yaml stack file in the current directory'
    'import:Import existing MCP configs'
    'serve:Start mcpm as an MCP server'
    'disable:Disable an MCP server without removing it'
    'enable:Re-enable a previously disabled server'
    'alias:Manage short aliases for server names'
    'export:Export installed servers to a stack file'
    'lock:Resolve and lock a stack file (mcpm.yaml -> mcpm-lock.yaml)'
    'up:Install servers from a stack file with trust policy'
    'verify:Verify lockfile integrity against npm (CI gate)'
    'diff:Compare installed state vs declared stack'
    'sync:Show cross-client config drift'
    'publish:Publish a server to the registry'
    'guard:Runtime inspection relay (enable/disable/status/...)'
    'secrets:Manage encrypted secrets for servers'
    'why:Show the trust breakdown for a server'
    'completions:Generate shell completion scripts'
  )

  _arguments -C \\
    '1:command:->command' \\
    '*::arg:->args'

  case "$state" in
    command)
      _describe 'mcpm command' commands
      ;;
    args)
      case "\${words[1]}" in
        completions)
          _values 'shell' bash zsh fish
          ;;
        guard)
          case "\${words[2]}" in
            enable|disable) _arguments '*:arg:' '--client[Target client]:client:(${CLIENT_IDS.join(" ")} codex)' ;;
            status) _arguments '*:arg:' '--client[Target client]:client:(codex)' ;;
            *) _values 'guard command' ${GUARD_SUBCOMMANDS} ;;
          esac
          ;;
        secrets)
          _values 'secrets command' ${SECRETS_SUBCOMMANDS}
          ;;
        scope)
          _arguments '*:arg:' '--client[Inventory profile]:client:(${SCOPE_CLIENTS.join(" ")})'
          ;;
        remove|disable|enable|install|import)
          _arguments '*:arg:' {-c,--client}'[Target client]:client:(${CLIENT_IDS.join(" ")})'
          ;;
        list)
          _arguments '*:arg:' '--client[Target client]:client:(${CLIENT_IDS.join(" ")})'
          ;;
      esac
      ;;
  esac
}
compdef _mcpm mcpm`;
}

function fishScript(): string {
  return `# mcpm fish completions
# Save to: ~/.config/fish/completions/mcpm.fish
complete -c mcpm -e
complete -c mcpm -n '__fish_use_subcommand' -a search -d 'Search the MCP registry'
complete -c mcpm -n '__fish_use_subcommand' -a install -d 'Install an MCP server'
complete -c mcpm -n '__fish_use_subcommand' -a info -d 'Show selected registry metadata'
complete -c mcpm -n '__fish_use_subcommand' -a list -d 'List installed servers'
complete -c mcpm -n '__fish_use_subcommand' -a remove -d 'Remove an MCP server'
complete -c mcpm -n '__fish_use_subcommand' -a audit -d 'Assess servers in the mcpm store'
complete -c mcpm -n '__fish_use_subcommand' -a update -d 'Check for updates'
complete -c mcpm -n '__fish_use_subcommand' -a outdated -d 'Show publication version differences'
complete -c mcpm -n '__fish_use_subcommand' -a scope -d 'Inventory fixed project/client sources'
complete -c mcpm -n '__fish_use_subcommand' -a preview-vscode -d 'Preview project VS Code reconciliation'
complete -c mcpm -n '__fish_use_subcommand' -a review-artifacts -d 'Compare local USTAR skill/plugin snapshots'
complete -c mcpm -n '__fish_use_subcommand' -a doctor -d 'Check MCP setup health'
complete -c mcpm -n '__fish_use_subcommand' -a init -d 'Scaffold a starter mcpm.yaml stack file in the current directory'
complete -c mcpm -n '__fish_use_subcommand' -a import -d 'Import existing configs'
complete -c mcpm -n '__fish_use_subcommand' -a serve -d 'Start as MCP server'
complete -c mcpm -n '__fish_use_subcommand' -a disable -d 'Disable an MCP server'
complete -c mcpm -n '__fish_use_subcommand' -a enable -d 'Re-enable an MCP server'
complete -c mcpm -n '__fish_use_subcommand' -a alias -d 'Manage server aliases'
complete -c mcpm -n '__fish_use_subcommand' -a export -d 'Export to a stack file'
complete -c mcpm -n '__fish_use_subcommand' -a lock -d 'Lock a stack file'
complete -c mcpm -n '__fish_use_subcommand' -a up -d 'Install from a stack file'
complete -c mcpm -n '__fish_use_subcommand' -a verify -d 'Verify lockfile integrity (CI gate)'
complete -c mcpm -n '__fish_use_subcommand' -a diff -d 'Compare installed vs declared'
complete -c mcpm -n '__fish_use_subcommand' -a sync -d 'Show cross-client config drift'
complete -c mcpm -n '__fish_use_subcommand' -a publish -d 'Publish a server to the registry'
complete -c mcpm -n '__fish_use_subcommand' -a guard -d 'Runtime inspection relay'
complete -c mcpm -n '__fish_use_subcommand' -a secrets -d 'Manage encrypted secrets'
complete -c mcpm -n '__fish_use_subcommand' -a why -d 'Show the trust breakdown'
complete -c mcpm -n '__fish_use_subcommand' -a completions -d 'Generate completions'
complete -c mcpm -n '__fish_seen_subcommand_from completions' -a 'bash zsh fish'
complete -c mcpm -n 'test (count (commandline -opc)) -eq 2; and test (commandline -opc)[2] = guard' -a '${GUARD_SUBCOMMANDS}'
complete -c mcpm -n '__fish_seen_subcommand_from secrets' -a '${SECRETS_SUBCOMMANDS}'
complete -c mcpm -n 'contains -- (commandline -opc)[2] scope' -l client -x -a '${SCOPE_CLIENTS.join(" ")}' -d 'Inventory profile'
complete -c mcpm -n 'contains -- (commandline -opc)[2] remove disable enable install import' -l client -s c -x -a '${CLIENT_IDS.join(" ")}' -d 'Target client'
complete -c mcpm -n 'contains -- (commandline -opc)[2] list' -l client -x -a '${CLIENT_IDS.join(" ")}' -d 'Target client'
complete -c mcpm -n 'contains -- (commandline -opc)[2] guard; and contains -- (commandline -opc)[3] enable disable' -l client -x -a '${CLIENT_IDS.join(" ")} codex' -d 'Target client'
complete -c mcpm -n 'test (commandline -opc)[2] = guard; and test (commandline -opc)[3] = status' -l client -x -a codex -d 'Inspect a Codex user entry'
complete -c mcpm -n 'contains -- (commandline -opc)[2] search install list info audit update outdated scope preview-vscode review-artifacts doctor verify diff sync why' -l json -d 'Output as JSON'
complete -c mcpm -n 'contains -- (commandline -opc)[2] guard; and contains -- (commandline -opc)[3] inspect list-signatures doctor-confine' -l json -d 'Output as JSON'
complete -c mcpm -n 'contains -- (commandline -opc)[2] publish; and contains -- (commandline -opc)[3] check' -l json -d 'Output as JSON'
complete -c mcpm -n 'contains -- (commandline -opc)[2] install remove audit update import up' -l yes -s y -d 'Skip confirmation'
complete -c mcpm -n 'contains -- (commandline -opc)[2] secrets; and contains -- (commandline -opc)[3] rm remove' -l yes -s y -d 'Skip confirmation'
complete -c mcpm -n 'contains -- (commandline -opc)[2] guard; and contains -- (commandline -opc)[3] accept-drift cleanup reset-integrity' -l yes -d 'Apply the change'
complete -c mcpm -l help -s h -d 'Show help'`;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export function handleCompletions(shell: ShellType, deps: CompletionsDeps): void {
  const { output } = deps;

  switch (shell) {
    case "bash":
      output(bashScript());
      break;
    case "zsh":
      output(zshScript());
      break;
    case "fish":
      output(fishScript());
      break;
  }
}

// ---------------------------------------------------------------------------
// Commander registration
// ---------------------------------------------------------------------------

const VALID_SHELLS: ShellType[] = ["bash", "zsh", "fish"];

export function registerCompletionsCommand(program: Command): void {
  program
    .command("completions <shell>")
    .description("Generate shell completion scripts (bash, zsh, fish)")
    .action((shell: string) => {
      if (!VALID_SHELLS.includes(shell as ShellType)) {
        console.error(chalk.red(`Invalid shell: "${shell}". Choose from: ${VALID_SHELLS.join(", ")}`));
        process.exit(1);
      }
      handleCompletions(shell as ShellType, { output: stdoutOutput });
    });
}
