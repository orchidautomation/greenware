#!/bin/sh
# Claude Code SessionStart hook: tell Claude (and the user) when a newer Greenware release is out.
# Prints nothing when up to date, offline, inside a Greenware stage agent, with GW_NO_UPDATE_CHECK set,
# or when gw isn't installed. gw caches the answer for a day, so most sessions make no request at all.
# Never fails the session.
[ -n "${GW_STAGE:-}${GW_PLAY:-}${GW_NO_UPDATE_CHECK:-}" ] && exit 0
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
  out="$(bun --config="$root/hooks/bunfig.toml" --no-env-file "$main" version --check --hook 2>/dev/null)"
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
