#!/bin/sh
# Claude Code PreToolUse hook: deny Write/Edit/shell writes to the files in a Greenware factory only the engine
# writes (setup.json, approvals, state.json, snapshot.json, ledgers), naming the gw command to use instead.
# Allows everything (exit 0, no output) when bun isn't installed or the guard fails: it never blocks a session.
PATH="$PATH:$HOME/.bun/bin"
command -v bun >/dev/null 2>&1 || exit 0
# Its own empty bunfig.toml and no .env files: Bun otherwise reads both from the session's folder, which may be a
# play folder a stage agent wrote (ORCHID-332).
root="${CLAUDE_PLUGIN_ROOT:-$(dirname "$0")/..}"
exec bun --config="$root/hooks/bunfig.toml" --no-env-file "$root/hooks/signed-files.ts"
