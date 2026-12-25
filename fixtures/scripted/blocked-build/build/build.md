# Build

## Blocked

The plan writes to Attio (`crm.attio` in prereqs.json, needed by Build), and Clay has no Attio connection: `gw clay app-accounts list --filter type=attio` returns none. Nothing was created.

A person must connect Attio in Clay, record it with `gw todo done <client>/<play> crm.attio`, then run `gw retry <client>/<play>`.
