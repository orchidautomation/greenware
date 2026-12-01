#!/usr/bin/env bash
# Advance every ready play with headless stage agents (claude -p under this user's Claude Code login),
# one at a time, each until it needs a human. Meant for cron; safe to run by hand.
#
#   GW_HOME     the factory (required in cron: cron has no working directory to find it from)
#   GW_RUNNER   defaults to headless here; a herdr factory's `gw run` would open Herdr tabs instead
#   LOG_DIR     where run logs go (default: $GW_HOME/.greenware/logs, which the factory .gitignore covers)
set -euo pipefail
: "${GW_HOME:?set GW_HOME to your factory folder}"
export GW_HOME
export GW_RUNNER="${GW_RUNNER:-headless}"
# cron's PATH is minimal: gw, bun, claude and clay usually live in these.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
LOG_DIR="${LOG_DIR:-$GW_HOME/.greenware/logs}"
mkdir -p "$LOG_DIR"
log="$LOG_DIR/advance-$(date +%Y%m%d-%H%M%S).log"
lock="$LOG_DIR/advance.lock"
# One run at a time: a stage can take many minutes, and two drivers must not run the same play.
# gw itself holds a per-play run lease (a second driver of one play exits 4), so this flock is
# belt-and-braces: it also keeps two cron runs from overlapping and piling up logs. macOS has no flock
# by default (brew install flock); without it the script runs on and relies on the lease alone.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$lock"
  flock -n 9 || { echo "another advance-plays run holds $lock; skipping" >>"$log"; exit 0; }
fi
{
  echo "== $(date -u +%Y-%m-%dT%H:%M:%SZ) gw run (runner=$GW_RUNNER, factory=$GW_HOME)"  # date -Is is GNU-only
  # gw run exits 3 when a play lands blocked or manual (and 4 when another process is running a play).
  # That's news for the digest, not a reason to stop this script under set -e.
  gw run || echo "== gw run exited $?"
  echo "== waiting on a human:"
  gw status --json | jq -r '.[] | select(.status == "waiting_human" or .status == "gate" or .status == "manual" or .status == "blocked") | "\(.client)/\(.id)\t\(.status)\t\(.statusMessage // "")"'
} >>"$log" 2>&1
