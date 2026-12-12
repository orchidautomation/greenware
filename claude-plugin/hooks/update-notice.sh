#!/bin/sh
# Claude Code SessionStart hook: tell Claude (and the user) when a newer Greenware release is out.
# Prints nothing when up to date, offline, inside a Greenware stage agent, with GW_NO_UPDATE_CHECK set,
# or when gw isn't installed. gw caches the answer for a day, so most sessions make no request at all.
# Never fails the session.
[ -n "${GW_STAGE:-}${GW_PLAY:-}${GW_NO_UPDATE_CHECK:-}" ] && exit 0
PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin"
# The plugin loads in place from the install (~/.greenware/app/claude-plugin), so prefer that copy's gw.
main="${CLAUDE_PLUGIN_ROOT:-.}/../src/cli/main.ts"
out=""
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "$main" ] && command -v bun >/dev/null 2>&1; then
  # The hook's own empty Bun config and no .env files: the session's folder may be a play folder (ORCHID-332).
  out="$(bun --config="$CLAUDE_PLUGIN_ROOT/hooks/bunfig.toml" --no-env-file "$main" version --check --hook 2>/dev/null)"
else
  # Only Greenware's own gw: the installer's launcher sets GREENWARE_BIN, and a linked checkout is src/cli/main.ts.
  # Another tool named gw (the Gradle wrapper helper, say) would otherwise run in every session's folder.
  gw="$(command -v gw 2>/dev/null)"
  if [ -n "$gw" ] && [ -f "$gw" ] && grep -qs -e GREENWARE_BIN -e Greenware "$gw"; then
    out="$("$gw" version --check --hook 2>/dev/null)"
  fi
fi
# Claude reads a hook's stdout as session context: pass on hook JSON and nothing else.
case "$out" in
  "{"*) printf '%s\n' "$out" ;;
esac
exit 0
