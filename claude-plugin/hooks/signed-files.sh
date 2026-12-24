#!/bin/sh
# Claude Code PreToolUse hook: deny Write/Edit/shell writes to the files in a Greenware factory only the engine
# writes (setup.json, approvals, state.json, snapshot.json, ledgers), naming the gw command to use instead.
# Allows everything (exit 0, no output) when bun isn't installed or the guard fails: it never blocks a session.
PATH="$PATH:$HOME/.bun/bin"
command -v bun >/dev/null 2>&1 || exit 0
# Its own empty bunfig.toml and no .env files: Bun otherwise reads both from the session's folder, which may be a
# play folder a stage agent wrote (ORCHID-332). Bun reads a tsconfig.json or jsconfig.json from its working folder
# whatever its flags, so it starts in the plugin's folder (ORCHID-720). The guard resolves paths against the session
# folder in the hook's JSON, and $PWD and $GW_HOME in a command against the environment, so both keep the session's.
root="$(CDPATH= cd "${CLAUDE_PLUGIN_ROOT:-$(dirname "$0")/..}" 2>/dev/null && pwd)" || exit 0
session="$PWD"
case "${GW_HOME:-/}" in /*) ;; *) export GW_HOME="$session/$GW_HOME" ;; esac
cd "$root" || exit 0
exec env PWD="$session" bun --config="$root/hooks/bunfig.toml" --no-env-file "$root/hooks/signed-files.ts"
