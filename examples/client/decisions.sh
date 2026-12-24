#!/usr/bin/env bash
# Sample client decisions: one-line choices every stage reads from clients/<id>/decisions.md.
# The latest entry per key wins; history stays in decisions.jsonl.
# Copy this file somewhere of your own, edit the values, then run it:
#   bash decisions.sh <client-id>
set -euo pipefail
c="${1:?usage: decisions.sh <client-id>}"
when="$(date +%F)"

gw client decide "$c" outreach.handoff "AE rep task with the draft attached; never auto-enroll" --note "kickoff, $when"
gw client decide "$c" outreach.sequencer "none: AE rep tasks only" --note "kickoff, $when"
gw client decide "$c" routing.owner "existing account owner, then territory (billing country + headcount), then weighted round-robin" --note "RevOps, $when"
gw client decide "$c" budget.credits "2,000 data+action credits per month across factory plays" --note "kickoff, $when"
gw client decide "$c" schedule.cadence "weekly, Monday 06:00 client time" --note "kickoff, $when"
gw client decide "$c" workflow.read_back "no read-back nodes after Clay actions; a successful action is the receipt" --note "factory rule"
# Check the tenant before recording a Slack connection: gw clay --client "$c" app-accounts list --filter type=slack
# gw client decide "$c" alerts.slack.connection "<connection id>, the client's own Slack tenant" --note "checked $when"

gw client decisions "$c"
