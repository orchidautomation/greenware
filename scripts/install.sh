#!/bin/sh
# Install or update Greenware: the `gw` CLI, its skills (Claude Code, Codex, OpenCode) and its Herdr plugin, in one go.
#
#   curl -fsSL greenware.sh | sh
#   curl -fsSL greenware.sh | sh -s -- v0.5.0   # a specific release
#   (greenware.sh redirects to this file in the latest release; see site/)
#   gw update                            # later: the newest release
#
# What it does:
#   1. Checks what it needs (tools, folders it can write in, no running play) before it changes anything.
#   2. Downloads the release, installs Bun if it's missing (https://bun.sh), prepares and tries the new version beside
#      the installed one, then swaps it into ~/.greenware/app and puts a `gw` launcher in ~/.local/bin. Until the swap
#      a failure leaves the installed gw as it was, and running this again starts over cleanly.
#   3. Claude Code (if installed): adds the release as the `greenware` plugin marketplace and installs
#      greenware@greenware. The skills load from ~/.greenware/app, so `gw update` updates them too.
#   4. Codex or OpenCode (if installed): links the same skills into ~/.agents/skills with `gw skills link`, which
#      never replaces anything Greenware didn't create. Links to another copy of Greenware move to this one, and the
#      output names them. After `gw skills unlink` the next update links them again, unless GREENWARE_SKIP_SKILLS=1
#      is set.
#   5. Herdr (if installed): links the plugin from ~/.greenware/app/herdr-plugin and adds its keys
#      (prefix+i idea, prefix+u questions, prefix+y gates, prefix+m board) if your config has none,
#      leaving out any key your config already binds (Herdr would disable the second binding).
#   6. The pinned Clay CLI, command reference and official skill files (no Node, no sudo).
#   7. Adds ~/.local/bin to your shell's PATH if it isn't there, then offers `gw start` if needed.
#
# Settings: GREENWARE_HOME (install dir), GREENWARE_BIN (launcher dir), GREENWARE_REPO (a fork; a private
# fork is downloaded with your `gh` login), GREENWARE_SKIP_CLAUDE=1,
# GREENWARE_SKIP_SKILLS=1 (don't link skills for Codex and OpenCode), GREENWARE_SKIP_HERDR=1, GREENWARE_SKIP_CLAY=1,
# GREENWARE_NO_START=1 (don't offer gw start), GREENWARE_NO_PROFILE=1 (leave PATH alone),
# GREENWARE_TARBALL (install a local greenware.tar.gz instead of downloading).
set -eu
REPO="${GREENWARE_REPO:-orchidautomation/greenware}"
DEST="${GREENWARE_HOME:-$HOME/.greenware/app}"
BIN_DIR="${GREENWARE_BIN:-$HOME/.local/bin}"
tmp=""
swapping=""
locked=""
me=""

say() { printf '%s\n' "$*"; }
note() { printf '  · %s\n' "$*"; }
die() { printf 'greenware: %s\n' "$*" >&2; exit 1; }
# Before the swap: say what is wrong and what is true of the gw already here. It is run to find out.
stop() {
  if [ ! -e "$DEST" ] && [ ! -e "$DEST.old" ]; then die "$* Nothing was installed."; fi
  if ! (cd / && GW_NO_UPDATE_CHECK=1 "$BIN_DIR/gw" --help) >/dev/null 2>&1 </dev/null; then die "$* The gw you had doesn't start; running this again once that is fixed puts a new one in its place."; fi
  if [ -z "$locked" ] && [ -e "$DEST.lock" ]; then die "$* This run changed nothing."; fi
  die "$* The gw you had is unchanged and still works."
}
# Whether version $1 is older than $2, by their first three numbers.
older() { awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 } exit 1 }'; }
# Stops unless a file can really be made in the folder $1, or in the one it will be made in; $2 is the setting that
# picks another folder.
can_write() {
  at="$1"
  while [ ! -e "$at" ] && [ ! -L "$at" ]; do
    up="$(dirname "$at")"
    [ "$up" != "$at" ] || break
    at="$up"
  done
  # An install killed right here leaves its file; the next one takes it away.
  for f in "$at"/.greenware-check.*; do
    [ -e "$f" ] || continue
    probe="${f##*/.greenware-check.}"
    kill -0 "${probe%%.*}" 2>/dev/null || rm -f "$f"
  done
  if [ -d "$at" ] && probe="$(mktemp "$at/.greenware-check.$$.XXXXXX" 2>/dev/null)"; then rm -f "$probe"; return 0; fi
  stop "can't write in $at. Make it a folder your user can write in (don't run this with sudo)${2:+, or choose another one with $2=<folder>}, then run this again."
}
tidy() {
  [ -z "$tmp" ] || rm -rf "$tmp" || true
  # What follows belongs to whoever holds the lock.
  if ours; then
    # A swap cut short between its two moves: put the old version back.
    if [ -n "$swapping" ] && [ ! -e "$DEST" ] && [ -d "$DEST.old" ]; then mv "$DEST.old" "$DEST" || true; fi
    rm -rf "$DEST.new" || true
  fi
  unlock
}
# When process $1 started, so that another one with its id later is never taken for it. Nothing when that can't be read.
began() {
  if [ -r "/proc/$1/stat" ]; then sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | awk '{ print ($1 == "Z" ? "dead" : $20) }'
  else LC_ALL=C TZ=UTC ps -p "$1" -o lstart= 2>/dev/null || true; fi
}
# One install at a time: two would clear and swap the same folders. The lock names its holder and appears whole (a hard
# link), and one whose holder is gone, however it went, is taken over.
lock() {
  me="$$ $(began $$)"
  mkdir -p "$(dirname "$DEST")"
  # What an install killed while it took the lock left behind.
  for f in "$DEST".lock.*; do
    if [ -e "$f" ] && ! kill -0 "${f##*.}" 2>/dev/null; then rm -f "$f"; fi
  done
  printf '%s\n' "$me" > "$DEST.lock.$$" || stop "couldn't write in $(dirname "$DEST")."
  tries=0
  until ln "$DEST.lock.$$" "$DEST.lock" 2>/dev/null; do
    tries=$((tries + 1))
    held="$(cat "$DEST.lock" 2>/dev/null || true)"
    pid="${held%% *}"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      since="$(began "$pid")"
      if [ -z "$since" ] || [ "$pid $since" = "$held" ]; then
        rm -f "$DEST.lock.$$"
        die "another install or gw update is running (pid $pid). Let it finish, then run this again. This run changed nothing."
      fi
    fi
    if [ "$tries" -gt 9 ]; then rm -f "$DEST.lock.$$"; stop "couldn't make the lock $DEST.lock."; fi
    # Moved aside, not deleted: another run may have taken it over since it was read, and then it goes back.
    if mv "$DEST.lock" "$DEST.lock.old.$$" 2>/dev/null; then
      [ "$(cat "$DEST.lock.old.$$")" = "$held" ] || ln "$DEST.lock.old.$$" "$DEST.lock" 2>/dev/null || true
      rm -f "$DEST.lock.old.$$"
    fi
  done
  rm -f "$DEST.lock.$$"
  locked=1
}
ours() { [ -n "$locked" ] && [ "$(cat "$DEST.lock" 2>/dev/null || true)" = "$me" ]; }
unlock() { if ours; then rm -f "$DEST.lock"; fi; locked=""; }

# Writes the gw command, beside the launcher and then moved over it, so a gw started meanwhile never reads half of one.
launcher() {
mkdir -p "$BIN_DIR" || return 1
# The functions are PLAY_GUARD_SH in src/core/factory.ts (test/bun-start.test.ts keeps the copies the same): gw refuses to
# start in a play or onboarding folder that holds a tsconfig.json or jsconfig.json, which Bun would read (ORCHID-720).
{
  cat <<EOS
#!/bin/sh
export GREENWARE_BIN="$BIN_DIR"
export PATH="$BIN_DIR:\$PATH:\$HOME/.bun/bin"
EOS
  cat <<'EOS'
gw_planted() {
  gw_at=$(pwd -P 2>/dev/null; echo x)
  gw_at=${gw_at%?x}
  case "$gw_at" in /*) ;; *) return 1 ;; esac
  gw_at=${gw_at%/}
  gw_file=
  while :; do
    if [ -z "$gw_file" ]; then
      for gw_f in "$gw_at/tsconfig.json" "$gw_at/jsconfig.json" "$gw_at"/[tT][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN] "$gw_at"/[jJ][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN]; do
        if [ -e "$gw_f" ] || [ -L "$gw_f" ]; then gw_file=$gw_f; break; fi
      done
    fi
    if [ -n "$gw_file" ] && [ "${gw_at##*/}" = onboarding ] && [ -e "${gw_at%/*}/factory.yaml" ]; then break; fi
    if [ -n "$gw_file" ] && [ -e "$gw_at/state.json" ]; then
      [ -f "$gw_at/state.json" ] || break
      gw_rc=0
      grep -q 'greenware\.play/' "$gw_at/state.json" 2>/dev/null || gw_rc=$?
      [ "$gw_rc" = 1 ] || break
    fi
    [ -n "$gw_at" ] || return 1
    gw_at=${gw_at%/*}
  done
  gw_file=$(printf '%s\n' "$gw_file" | LC_ALL=C sed -e ':a' -e '$!{' -e 'N' -e 'ba' -e '}' -e 's/[[:cntrl:]]/?/g')
  gw_text="Not run: a play or onboarding folder may not hold a tsconfig.json or jsconfig.json, because Bun reads it whenever gw or clay runs there. Delete $gw_file, then run the command again."
}
gw_refuse() {
  case "${1:-}" in
    clay | clay-read)
      gw_text=$(printf '%s\n' "$gw_text" | LC_ALL=C sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
      printf '{"error":{"code":"play_folder_config","message":"%s","details":{"retryable":false,"hint":"nothing in a play or onboarding folder needs this file. A stage that cannot delete it stops and records its path as a blocker; a person deletes it"}}}\n' "$gw_text" >&2 ;;
    *) printf 'gw: %s\n' "$gw_text" >&2 ;;
  esac
  exit 77
}
if gw_planted; then gw_refuse "$@"; fi
EOS
  cat <<EOS
gw_app="$DEST"
# An install cut off between its two moves: the version it had moved aside still runs. The installer puts it back.
if [ ! -e "\$gw_app/src/cli/main.ts" ] && [ -e "\$gw_app.old/src/cli/main.ts" ]; then gw_app="\$gw_app.old"; fi
exec bun --config="\$gw_app/src/runtime.bunfig.toml" --no-env-file "\$gw_app/src/cli/main.ts" "\$@"
EOS
} > "$BIN_DIR/.gw.new" && chmod +x "$BIN_DIR/.gw.new" && mv -f "$BIN_DIR/.gw.new" "$BIN_DIR/gw"
}

# Everything runs from this function, called on the last line: a script cut off on its way through `curl | sh` runs
# nothing, not half an install.
main() {
TAG="${1:-${GREENWARE_VERSION:-}}"
case "$TAG" in "" | v[0-9]*) ;; *) die "\"$TAG\" isn't a release tag (like v0.5.0)";; esac

# 1. What this needs, all of it checked before anything changes
if ! command -v bun >/dev/null 2>&1 && [ -x "$HOME/.bun/bin/bun" ]; then export PATH="$HOME/.bun/bin:$PATH"; fi
missing=""
for c in curl tar gzip mktemp awk sed ln; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
if ! command -v bun >/dev/null 2>&1; then
  # Bun's own installer needs these two.
  for c in bash unzip; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
fi
if [ -n "$missing" ]; then
  stop "this needs tools that aren't here:$missing. Install them (Debian or Ubuntu: sudo apt-get install$missing; Fedora: sudo dnf install$missing; macOS: brew install$missing), then run this again."
fi
can_write "$(dirname "$DEST")" GREENWARE_HOME
can_write "$BIN_DIR" GREENWARE_BIN
command -v bun >/dev/null 2>&1 || can_write "$HOME/.bun" ""

# An install killed between its two moves left the old version beside its place: put it back first, so gw works even
# if this run stops too. A gw update started by that old version names the place it runs from now, not its own.
if [ -d "$DEST" ] && [ "${DEST%.old}" != "$DEST" ] && [ ! -e "${DEST%.old}" ] && grep -qsF "gw_app=\"${DEST%.old}\"" "$BIN_DIR/gw"; then DEST="${DEST%.old}"; fi
trap tidy EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
lock
if [ ! -e "$DEST" ] && [ -d "$DEST.old" ]; then
  mv "$DEST.old" "$DEST"
  say "Put back the version an interrupted install had moved aside."
fi

# Plays with a live run hold a lease in <factory>/.greenware/locks (pid and host in the file). Their engines and
# stage agents read prompts and call gw from $DEST, so swapping it in place would change the code under them.
STATE="${GREENWARE_STATE_DIR:-$HOME/.greenware}"
FACTORY="$(cat "$STATE/factory" 2>/dev/null || true)"
if [ -d "$DEST" ] && [ -n "$FACTORY" ] && [ -d "$FACTORY/.greenware/locks" ]; then
  RUNNING=""
  THIS_HOST="$(hostname 2>/dev/null || uname -n 2>/dev/null || true)"
  # A Mac's name changes with its network; its boot session doesn't (bootId in src/core/lease.ts).
  THIS_BOOT="$(/usr/sbin/sysctl -n kern.bootsessionuuid 2>/dev/null || true)"
  for lock in "$FACTORY"/.greenware/locks/*.lock; do
    [ -f "$lock" ] || continue
    pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$lock" | head -n 1)"
    host="$(sed -n 's/.*"host":"\([^"]*\)".*/\1/p' "$lock" | head -n 1)"
    boot="$(sed -n 's/.*"macBoot":"session-\([^"]*\)".*/\1/p' "$lock" | head -n 1)"
    [ "$host" = "$THIS_HOST" ] || { [ -n "$boot" ] && [ "$boot" = "$THIS_BOOT" ]; } || continue
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
    play="$(basename "$lock" .lock)"
    play="${play%.build-test}"
    play="${play%.pause}"
    RUNNING="$RUNNING
  ${play%%--*}/${play#*--} (pid $pid)"
  done
  [ -z "$RUNNING" ] || die "not while plays are running; the new code would replace what they run on:$RUNNING
Let them finish (gw wait <client>/<play>) or stop them (gw stop <client>/<play> --force --comment \"<why>\"), then run this again."
fi

# 2. The release, made ready in $DEST.new
tmp="$(mktemp -d)"
if [ -n "$TAG" ]; then url="https://github.com/$REPO/releases/download/$TAG/greenware.tar.gz"
else url="https://github.com/$REPO/releases/latest/download/greenware.tar.gz"; fi
if [ -n "${GREENWARE_TARBALL:-}" ]; then
  # Maintainers: test a build before releasing it.
  cp "$GREENWARE_TARBALL" "$tmp/greenware.tar.gz" || stop "couldn't read GREENWARE_TARBALL."
else
  say "Downloading Greenware ${TAG:-(latest)} from ${REPO}..."
  got=0
  curl -fsSL "$url" -o "$tmp/greenware.tar.gz" 2>/dev/null || got=$?
  case "$got" in
    0) ;;
    # curl's exits for a name, connection, timeout, TLS or cut-off transfer: github.com was never properly reached.
    5 | 6 | 7 | 18 | 28 | 35 | 52 | 56) stop "couldn't reach github.com to download the release (curl exit $got). Check your network, VPN or proxy, then run this again." ;;
    *)
      # A private fork: the asset is only downloadable with an account that has access.
      command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 || stop "couldn't download $url (for a private fork, install gh and run gh auth login)."
      gh release download ${TAG:+"$TAG"} --repo "$REPO" --pattern greenware.tar.gz --dir "$tmp" || stop "no greenware.tar.gz in $REPO ${TAG:-latest release}."
      ;;
  esac
fi
rm -rf "$DEST.new" || stop "couldn't clear $DEST.new, left by an earlier install. Delete it, then run this again."
mkdir -p "$DEST.new"
tar -xzf "$tmp/greenware.tar.gz" -C "$DEST.new" --strip-components=1 || stop "couldn't unpack the release: the download is damaged, or the disk is full. Run this again."

# Bun, once the release says which version it needs
if ! command -v bun >/dev/null 2>&1; then
  say "Installing Bun (https://bun.sh)…"
  curl -fsSL https://bun.sh/install -o "$tmp/bun-install.sh" 2>/dev/null || stop "couldn't download Bun's installer from https://bun.sh. Check your network, VPN or proxy, then run this again."
  if ! BUN_INSTALL="$HOME/.bun" bash "$tmp/bun-install.sh" >"$tmp/bun.log" 2>&1 </dev/null || [ ! -x "$HOME/.bun/bin/bun" ]; then
    tail -n 5 "$tmp/bun.log" >&2 || true
    stop "Bun didn't install (its last lines are above). Install it yourself (https://bun.sh), then run this again."
  fi
  export PATH="$HOME/.bun/bin:$PATH"
fi
need_bun="$(sed -n 's/.*"bun" *: *">= *\([0-9][0-9.]*\)".*/\1/p' "$DEST.new/package.json" | head -n 1)"
have_bun="$(bun --version 2>/dev/null </dev/null || true)"
[ -n "$have_bun" ] || stop "Bun is at $(command -v bun) but doesn't run. Reinstall it (https://bun.sh), then run this again."
if [ -n "$need_bun" ] && older "$have_bun" "$need_bun"; then
  stop "Bun is too old: this Greenware needs $need_bun or newer, and $(command -v bun) is $have_bun. Update it (bun upgrade, or brew upgrade bun if Homebrew installed it), then run this again."
fi
(cd "$DEST.new" && bun install --frozen-lockfile >/dev/null </dev/null) || stop "couldn't install the release's dependencies (Bun's message is above). Check your network and disk space, then run this again."
# Tried before it replaces a gw that works.
(cd "$DEST.new" && GW_NO_UPDATE_CHECK=1 bun --config="$DEST.new/src/runtime.bunfig.toml" --no-env-file "$DEST.new/src/cli/main.ts" --help >/dev/null </dev/null) || stop "the new version doesn't start here (its message is above)."

# The swap: two renames that a signal can't separate. A power cut can, and then the launcher runs $DEST.old until this
# is run again. An older release's launcher doesn't know that, so an update puts this one in place first.
if [ -d "$DEST" ]; then launcher || stop "couldn't write $BIN_DIR/gw."; fi
ours || die "another install took over from this one. This run changed nothing."
rm -rf "$DEST.old" || stop "couldn't clear $DEST.old, left by an earlier install. Delete it, then run this again."
swapping=1
trap '' HUP INT TERM
if [ -d "$DEST" ]; then mv "$DEST" "$DEST.old" || stop "couldn't move $DEST aside."; fi
if ! mv "$DEST.new" "$DEST"; then
  if [ -d "$DEST.old" ]; then mv "$DEST.old" "$DEST"; fi
  stop "couldn't move the new version into $DEST."
fi
swapping=""
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
rm -rf "$DEST.old" || note "Couldn't delete the old version in $DEST.old; delete it yourself."
VERSION="$(sed -n 's/.*VERSION = "\(.*\)".*/\1/p' "$DEST/src/version.ts")"
launcher || die "couldn't write $BIN_DIR/gw. The new version is in $DEST; run this again once that is fixed."
say "✓ gw $VERSION → $DEST (launcher: $BIN_DIR/gw)"
NEW_PATH=""
case ":$PATH:" in
  *":$BIN_DIR:"*)
    found="$(command -v gw || true)"
    [ "$found" = "$BIN_DIR/gw" ] || note "'gw' on your PATH is $found, not this install. Remove it or put $BIN_DIR first."
    ;;
  *)
    line="export PATH=\"$BIN_DIR:\$PATH\""
    case "${SHELL:-}" in
      */zsh) rc="$HOME/.zshrc" ;;
      */bash)
        rc="$HOME/.bashrc"
        # A Mac's terminal opens bash as a login shell, which reads the first of these that exists and never .bashrc.
        if [ "$(uname -s 2>/dev/null || true)" = Darwin ]; then
          rc="$HOME/.bash_profile"
          for f in .bash_profile .bash_login .profile; do if [ -e "$HOME/$f" ]; then rc="$HOME/$f"; break; fi; done
        fi
        ;;
      */fish) rc=""; line="fish_add_path \"$BIN_DIR\"" ;;
      *) rc="$HOME/.profile" ;;
    esac
    if [ -n "${GREENWARE_NO_PROFILE:-}" ] || [ -z "$rc" ]; then
      note "$BIN_DIR isn't on your PATH, so your shell won't find gw. Add this line to your shell's startup file: $line"
    elif grep -qsF "$line # greenware PATH" "$rc"; then
      say "✓ $BIN_DIR is on your PATH in $rc (new terminals pick it up)"
    elif { printf '\n%s # greenware PATH\n' "$line" >> "$rc"; } 2>/dev/null; then
      say "✓ Added $BIN_DIR to your PATH in $rc (new terminals pick it up)"
    else
      note "$BIN_DIR isn't on your PATH, and $rc can't be written. Add this line to your shell's startup file: $line"
    fi
    NEW_PATH=1
    ;;
esac

# This script can install a release older than itself (sh -s -- v0.20.1), and those have no `gw skills`.
SKILLS_CMD=""
if [ -f "$DEST/src/cli/skills.ts" ]; then SKILLS_CMD=1; fi

# 3. Claude Code skills
if [ -n "${GREENWARE_SKIP_CLAUDE:-}" ]; then :
elif ! command -v claude >/dev/null 2>&1; then
  note "Claude Code not found: Greenware's stage agents run on it. Install it (https://code.claude.com), then run this again to add the greenware plugin."
else
  existing="$(claude plugin marketplace list --json 2>/dev/null | (cd "$DEST" && bun --config="$DEST/src/runtime.bunfig.toml" --no-env-file -e 'const m=(JSON.parse(await Bun.stdin.text()||"[]")).find(x=>x.name==="greenware"); console.log(m ? (m.path ?? m.repo ?? m.url ?? m.source ?? "?") : "")') 2>/dev/null || true)"
  if [ -n "$existing" ] && [ "$existing" != "$DEST" ]; then
    note "Claude Code already has a 'greenware' marketplace from $existing; left as is.${SKILLS_CMD:+ Its skills may not match this gw: gw skills status checks.} To use this install: claude plugin marketplace remove greenware, then run this again."
  elif [ "$existing" = "$DEST" ]; then
    if claude plugin marketplace update greenware >/dev/null 2>&1 && { claude plugin update greenware@greenware >/dev/null 2>&1 || claude plugin install greenware@greenware >/dev/null 2>&1; }; then
      say "✓ Claude Code skills: greenware@greenware updated (loads from $DEST; restart Claude Code or /reload-plugins)"
    else
      note "Couldn't update the Claude Code plugin. Try: claude plugin marketplace update greenware && claude plugin update greenware@greenware"
    fi
  elif claude plugin marketplace add "$DEST" >/dev/null 2>&1 && claude plugin install greenware@greenware >/dev/null 2>&1; then
    say "✓ Claude Code skills: greenware@greenware (loads from $DEST; restart Claude Code or /reload-plugins)"
  else
    note "Couldn't install the Claude Code plugin. Try: claude plugin marketplace add $DEST && claude plugin install greenware@greenware"
  fi
fi

# 4. The same skills for Codex and OpenCode. Only the gw just installed links them (another gw on PATH would link its
# own), and it never reads stdin, which is this script under `curl | sh`. A failure is a note: the skills are optional.
if [ -n "${GREENWARE_SKIP_SKILLS:-}" ]; then :
elif ! command -v codex >/dev/null 2>&1 && ! command -v opencode >/dev/null 2>&1; then :
elif [ -z "$SKILLS_CMD" ]; then
  note "gw $VERSION can't link its skills for Codex and OpenCode; newer releases can (gw update)."
elif linked_skills="$("$BIN_DIR/gw" skills link </dev/null 2>&1)"; then
  say "$linked_skills"
else
  note "Couldn't link every Greenware skill for Codex and OpenCode. Fix what it says here, then run gw skills link:"
  printf '%s\n' "$linked_skills" | sed 's/^/    /'
fi

# 5. Herdr plugin and keys
if [ -n "${GREENWARE_SKIP_HERDR:-}" ]; then :
elif ! command -v herdr >/dev/null 2>&1; then
  note "Herdr not found (optional; https://herdr.dev). Run this again after installing it for the plugin."
else
  linked="$(herdr plugin list 2>/dev/null | sed -n 's/.*greenware.*\[local:\(.*\)\].*/\1/p' | head -1 || true)"
  # One minimum Herdr version: the plugin manifest's min_herdr_version (MIN_HERDR_VERSION in src/herdr/version.ts).
  min_herdr="$(sed -n 's/^min_herdr_version *= *"\(.*\)".*/\1/p' "$DEST/herdr-plugin/herdr-plugin.toml" 2>/dev/null | head -1 || true)"
  have_herdr="$(herdr --version 2>/dev/null | sed -n 's/[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -1 || true)"
  herdr_old=""
  if [ -n "$min_herdr" ] && [ -n "$have_herdr" ] && older "$have_herdr" "$min_herdr"; then herdr_old=1; fi
  if [ -n "$herdr_old" ]; then
    note "Herdr $have_herdr is older than $min_herdr, the oldest Greenware supports: older Herdr can cut a stage's launch command silently, and the stage then hangs. The Greenware plugin isn't linked; update Herdr (https://herdr.dev), then run gw herdr setup."
  elif [ "$linked" = "$DEST/herdr-plugin" ]; then
    say "✓ Herdr plugin linked ($DEST/herdr-plugin)"
  elif [ -n "$linked" ]; then
    note "Herdr already links greenware from $linked; left as is. To use this install: herdr plugin unlink greenware && herdr plugin link $DEST/herdr-plugin"
  elif link_err="$(herdr plugin link "$DEST/herdr-plugin" 2>&1 >/dev/null)"; then
    say "✓ Herdr plugin linked ($DEST/herdr-plugin)"
  elif ! herdr status server 2>/dev/null | grep -q 'status: *running'; then
    note "Couldn't link the Herdr plugin: Herdr isn't running. Later: herdr plugin link $DEST/herdr-plugin"
  else
    # Herdr answered: say what it said (its error envelope's message when it sent one).
    why="$(printf '%s\n' "$link_err" | sed -n 's/.*"message" *: *"\([^"]*\)".*/\1/p' | head -1)"
    [ -n "$why" ] || why="$(printf '%s\n' "$link_err" | head -1)"
    note "Couldn't link the Herdr plugin${why:+: Herdr says \"$why\"}. Later: herdr plugin link $DEST/herdr-plugin"
  fi
  cfg="${XDG_CONFIG_HOME:-$HOME/.config}/herdr/config.toml"
  # A config we can't read and write (dotfiles kept read-only, another owner) is left alone: the keys are
  # optional, so the install goes on to Clay setup instead of stopping at a cp or >> under set -e.
  if [ -e "$cfg" ] && { [ ! -r "$cfg" ] || [ ! -w "$cfg" ]; }; then
    note "Can't edit $cfg (it isn't readable and writable), so Greenware's Herdr keys weren't added. Fix its permissions and run this again, or add the keys by hand (gw herdr setup prints them)."
  elif [ -f "$cfg" ] && grep -q 'greenware\.' "$cfg"; then :
  elif ! mkdir -p "$(dirname "$cfg")" 2>/dev/null || [ ! -w "$(dirname "$cfg")" ]; then
    note "Can't write in $(dirname "$cfg"), so Greenware's Herdr keys weren't added. Fix its permissions and run this again, or add the keys by hand (gw herdr setup prints them)."
  else
    [ -f "$cfg" ] && cp "$cfg" "$cfg.bak-greenware"
    # Same keys as GREENWARE_KEYS in src/herdr/keys.ts. A key the config already binds is left out:
    # Herdr keeps the first binding of a key and disables the rest.
    added=""; skipped=""
    {
      printf '\n# Greenware (added by its installer)\n'
      for k in "i idea new idea" "u inbox answer questions" "y gates review gates" "m board board"; do
        set -- $k
        key="$1"; action="$2"; shift 2
        if [ -f "$cfg" ] && grep -v '^[[:space:]]*#' "$cfg" | grep -q "\"prefix+$key\""; then
          skipped="$skipped prefix+$key($action)"; continue
        fi
        added="$added · prefix+$key $action"
        printf '[[keys.command]]\nkey = "prefix+%s"\ntype = "plugin_action"\ncommand = "greenware.%s"\ndescription = "Greenware: %s"\n\n' "$key" "$action" "$*"
      done
    } >> "$cfg"
    herdr server reload-config >/dev/null 2>&1 || true
    if [ -n "$added" ]; then say "✓ Herdr keys:${added# ·} ($cfg)"; fi
    if [ -n "$skipped" ]; then note "Left out keys your Herdr config already binds:$skipped. Bind those greenware actions to free keys in $cfg."; fi
  fi
fi

# 6. Run Clay maintenance with the new release's catalog, not the previous release's. From the app folder, like the
# marketplace check above: the person may have started this in a play folder, whose tsconfig.json Bun would read.
(cd "$DEST" && GREENWARE_BIN="$BIN_DIR" PATH="$BIN_DIR:$PATH" bun --config="$DEST/src/runtime.bunfig.toml" --no-env-file "$DEST/src/cli/clay-maintenance.ts") ||
  die "Clay setup didn't finish. Resolve the error and rerun the installer (or use GREENWARE_SKIP_CLAY=1 for offline twin mode)."

# Setup can wait on a person for a long time, and changes nothing here.
unlock
say ""
if [ -z "${GREENWARE_NO_START:-}" ] && ! "$BIN_DIR/gw" start --check; then
  command -v claude >/dev/null 2>&1 && say "Easiest: open Claude Code anywhere and say \"set up Greenware\". It runs everything for you."
  if [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    printf 'Or set up here in the terminal now (gw start)? [Y/n] '
    read -r ans </dev/tty || ans=n
    case "$ans" in [nN]*) ;; *) "$BIN_DIR/gw" start </dev/tty; exit 0;; esac
  fi
  say "Or in a terminal: gw start   (the same guided setup)"
fi
if [ -n "$NEW_PATH" ]; then say "      In this terminal first: $line"; fi
say "Update later with: gw update"
}

main "$@"
