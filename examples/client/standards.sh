#!/usr/bin/env bash
# Sample client standards: always-on rules every plan for this client must map to a node (or mark n/a).
# Copy this file somewhere of your own, edit every rule to match your client, then run it:
#   bash standards.sh <client-id>
# The company names here are made up.
# Each run of a key bumps its version; history is kept in clients/<id>/standards-history.jsonl.
set -euo pipefail
c="${1:?usage: standards.sh <client-id>}"

# The five core keys `gw client status` checks for.
gw client standard "$c" customer.definition \
  --rule 'Active, paused and in-trial accounts are customers, including the acquired Ledgerly and Paywise brands; accounts churned more than 12 months ago are not' \
  --impl "Account.Type in (Customer, Paused, Trial) OR Brand_Customer__c = true"

gw client standard "$c" reach.company.exclude \
  --rule 'Never reach customers, accounts with an open opportunity, partners, competitors, or any account that shares a domain or company LinkedIn URL with one of those' \
  --impl "Competitor list in the competitors suppression list; Do_Not_Prospect__c = true"

gw client standard "$c" reach.person.exclude \
  --rule 'Never reach people who opted out, replied '\''not interested'\'' in the last 180 days, or are in an active sequence; fail closed when the check is unavailable' \
  --impl "HasOptedOutOfEmail; the dnc suppression list"

gw client standard "$c" persona.default \
  --rule 'VP or Head of Sales, RevOps or Sales Ops, CRO; Director level and up; exclude HR, legal and students'

gw client standard "$c" icp.company.default \
  --rule 'B2B software or fintech, 50-1,000 employees, billing country US or Canada; exclude agencies, education and government'

# A useful sixth for outbound plays.
gw client standard "$c" reach.company.cooldown \
  --rule 'Skip accounts with an AE, ADR or factory-play touch in the last 30 days; system-generated tasks don'\''t count'

# Golden records pin how specific companies must come out. Record ids are Audiences ids in *your*
# workspace, so these are placeholders: replace the ids, then uncomment.
# gw client standard "$c" customer.definition \
#   --rule "Active, paused and in-trial accounts are customers, including the acquired Ledgerly and Paywise brands; accounts churned more than 12 months ago are not" \
#   --golden "companies:1042=excluded as customer;companies:2077=excluded as customer (acquired brand)"

gw client standards "$c"
