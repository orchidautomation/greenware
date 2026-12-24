# Build

## Blocked

The plan writes to HubSpot (`crm.hubspot` in prereqs.json, needed by Build), and Clay has no HubSpot connection: `gw clay app-accounts list --filter type=hubspot` returns none. Nothing was created.

A person must connect HubSpot in Clay, record it with `gw todo done <client>/<play> crm.hubspot`, then run `gw retry <client>/<play>`.
