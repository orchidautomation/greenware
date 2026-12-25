#!/bin/sh
# Claude Code SessionStart hooks, run twice from hooks.json. Without an argument: tell Claude (and the user) when a
# newer Greenware release is out. gw caches the answer for a day, so most sessions make no request at all. With
# `waiting`: one line when plays wait for the user, read from the factory's files, no request ever.
# Prints nothing when there is nothing to say, inside a Greenware stage agent, or when gw isn't installed; the first also
# when offline or with GW_NO_UPDATE_CHECK set. Never fails the session.
[ -n "${GW_STAGE:-}${GW_PLAY:-}" ] && exit 0
case "${1:-}" in
  waiting) set -- inbox --hook ;;
  *)
    [ -n "${GW_NO_UPDATE_CHECK:-}" ] && exit 0
    set -- version --check --hook ;;
esac
PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin"
# Bun reads a tsconfig.json or jsconfig.json from its working folder whatever its flags, and the session's folder may be
# a play folder, so everything below runs in the plugin's (ORCHID-720). The check itself uses no folder.
root="$(CDPATH= cd "${CLAUDE_PLUGIN_ROOT:-$(dirname "$0")/..}" 2>/dev/null && pwd)" || exit 0
cd "$root" || exit 0
# The plugin loads in place from the install (~/.greenware/app/claude-plugin), so prefer that copy's gw.
main="$root/../src/cli/main.ts"
out=""
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "$main" ] && command -v bun >/dev/null 2>&1; then
  # The hook's own empty Bun config and no .env files: the session's folder may be a play folder (ORCHID-332).
  out="$(bun --config="$root/hooks/bunfig.toml" --no-env-file "$main" "$@" 2>/dev/null)"
else
  # Only Greenware's own gw: the installer's launcher sets GREENWARE_BIN, and a linked checkout is src/cli/main.ts.
  # Another tool named gw (the Gradle wrapper helper, say) would otherwise run in every session's folder.
  gw="$(command -v gw 2>/dev/null)"
  if [ -n "$gw" ] && [ -f "$gw" ] && grep -qs -e GREENWARE_BIN -e Greenware "$gw"; then
    out="$("$gw" "$@" 2>/dev/null)"
  fi
fi
# Claude reads a hook's stdout as session context: pass on hook JSON and nothing else.
case "$out" in
  "{"*) printf '%s\n' "$out" ;;
esac
exit 0
