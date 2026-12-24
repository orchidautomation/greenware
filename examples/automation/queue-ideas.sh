#!/usr/bin/env bash
# Queue a list of ideas as plays without running them (gw idea --no-run).
# Usage: bash queue-ideas.sh <file>   (a sample file: ~/.greenware/app/examples/ideas/ideas.txt)
# File format: one "<client>|<raw idea>" per line; blank lines and lines starting with # are skipped.
# A later `gw run` (by hand, or advance-plays.sh from cron) takes each queued play through
# Decompose and Clarify until it needs you.
set -euo pipefail
file="${1:?usage: queue-ideas.sh <file>}"
while IFS='|' read -r client idea || [ -n "${client:-}" ]; do
  client="$(printf '%s' "${client:-}" | xargs)"
  case "$client" in ''|'#'*) continue ;; esac
  idea="$(printf '%s' "${idea:-}" | sed 's/^ *//; s/ *$//')"
  [ -n "$idea" ] || { echo "skipped (no idea): $client" >&2; continue; }
  gw idea "$client" "$idea" --no-run || echo "not queued: $client | $idea" >&2
done < "$file"
gw status
