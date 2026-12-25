#!/usr/bin/env bash
# What's waiting on a human, oldest first: questions, gates, and plays that stopped for you.
# Prints a digest; with GW_SLACK_WEBHOOK_URL set (your own Slack incoming webhook, the one gw's notices use), posts it
# there too. SLACK_WEBHOOK_URL, when this script gets one, wins: use it for a digest in another channel, and give it to
# this script only, because gw keeps just GW_SLACK_WEBHOOK_URL from its agents.
# Usage: GW_HOME=~/factory bash inbox-digest.sh   (needs jq)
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
slack="${SLACK_WEBHOOK_URL:-${GW_SLACK_WEBHOOK_URL:-}}"
if [ -n "$slack" ]; then
  # The address is a password for the channel, so curl reads it from a file: on its command line, ps would show it.
  jq -n --arg text "$digest" '{text: $text}' | curl -fsS -X POST -H 'Content-Type: application/json' --data-binary @- -K <(printf 'url = "%s"\n' "$slack") >/dev/null
fi
