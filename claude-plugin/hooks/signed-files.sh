#!/bin/sh
# Claude Code PreToolUse hook: deny Write/Edit/shell writes to the files in a Greenware factory only the engine
# writes (setup.json, approvals, state.json, snapshot.json, ledgers), naming the gw command to use instead.
# Allows everything (exit 0, no output) when bun isn't installed or the guard fails: it never blocks a session.
PATH="$PATH:$HOME/.bun/bin"
command -v bun >/dev/null 2>&1 || exit 0
exec bun "${CLAUDE_PLUGIN_ROOT:-$(dirname "$0")/..}/hooks/signed-files.ts"
