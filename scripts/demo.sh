#!/usr/bin/env bash
# Put Node and the published @getmcpm/cli bin on PATH before recording.
# asciinema rec --window-size 44x10 --capture-env TERM --return \
#   -c './scripts/demo.sh' --overwrite assets/demo.cast
# agg --theme github-dark --font-size 24 --line-height 1.32 --no-loop \
#   --select 'event:0..' --last-frame-duration 5 assets/demo.cast assets/demo.gif

set -euo pipefail

demo_dir=$(mktemp -d)
trap 'rm -rf -- "$demo_dir"' EXIT
mkdir "$demo_dir"/{home,tmp,codex}
cd "$demo_dir"

run_mcpm() {
  env -i PATH="$PATH" HOME="$demo_dir/home" TMPDIR="$demo_dir/tmp" \
    CODEX_HOME="$demo_dir/codex" MCPM_DISABLE_OS_KEYCHAIN=1 mcpm "$@"
}

version=$(run_mcpm --version)
printf '\033[1;96m$\033[0m mcpm --version\n%s\n\n\033[1;96m$\033[0m mcpm guard demo\n' "$version"
output=$(run_mcpm guard demo)

# Show the fixture response and decision without the injected payload.
response=$(sed -n '/^Step 3: send tools\/call  → /p' <<< "$output")
block=$(sed -n '/^✗ BLOCKED by mcpm-guard$/p' <<< "$output")
if [[ -z "$response" || -z "$block" ]]; then
  printf 'Expected the fixture response and block in mcpm guard demo output.\n' >&2
  exit 1
fi
sleep 1.3
printf '\n%s\n  → %s\n' "${response%%  → *}" "${response#*  → }"
sleep 1.6
printf '\n\033[1;31m%s\033[0m\n' "$block"
