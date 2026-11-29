#!/usr/bin/env bash
# What's waiting on a human, oldest first: questions, gates, and plays that stopped for you.
# Prints a digest; with SLACK_WEBHOOK_URL set (your own Slack incoming webhook), posts it there too.
# Usage: GW_HOME=~/factory bash examples/automation/inbox-digest.sh
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
now="$(date +%s)"
digest="$(gw status --json | jq -r --argjson now "$now" '
  map(select(.status == "waiting_human" or .status == "gate" or .status == "manual" or .status == "blocked"))
  | sort_by(.updatedAt)
  | if length == 0 then "Greenware: nothing is waiting on you."
    else "Greenware: \(length) play(s) waiting on you\n" + (map(
      "• \(.client)/\(.id) · \(.stage) · \(.status) · \((($now - (.updatedAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) / 3600 | floor))h · \(.statusMessage // "")"
    ) | join("\n")) end')"
printf '%s\n' "$digest"
if [ -n "${SLACK_WEBHOOK_URL:-}" ]; then
  jq -n --arg text "$digest" '{text: $text}' | curl -fsS -X POST -H 'Content-Type: application/json' --data-binary @- "$SLACK_WEBHOOK_URL" >/dev/null
fi
