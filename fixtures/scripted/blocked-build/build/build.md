# Build

## Blocked

The plan's trigger listens to the Audiences News signal (`signal.news` in prereqs.json, needed by Build), and the workspace has none: `gw clay signals list` returns no News signal. Nothing was created.

A person must create the Audiences News signal, paused, in Clay, record its id with `gw todo done <client>/<play> signal.news --value "<the sig_ id>"`, then run `gw retry <client>/<play>`.
