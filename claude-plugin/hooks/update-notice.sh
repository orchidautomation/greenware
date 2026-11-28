#!/bin/sh
# Claude Code SessionStart hook: tell Claude (and the user) when a newer Greenware release is out.
# Prints nothing when up to date, offline, inside a Greenware stage agent, with GW_NO_UPDATE_CHECK set,
# or when gw isn't installed. gw caches the answer for a day, so most sessions make no request at all.
# Never fails the session.
[ -n "${GW_STAGE:-}${GW_PLAY:-}${GW_NO_UPDATE_CHECK:-}" ] && exit 0
PATH="$PATH:$HOME/.bun/bin"
# The plugin loads in place from the install (~/.greenware/app/claude-plugin), so prefer that copy's gw.
main="${CLAUDE_PLUGIN_ROOT:-.}/../src/cli/main.ts"
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "$main" ] && command -v bun >/dev/null 2>&1; then
  bun "$main" version --check --hook 2>/dev/null
elif command -v gw >/dev/null 2>&1; then
  gw version --check --hook 2>/dev/null
fi
exit 0
