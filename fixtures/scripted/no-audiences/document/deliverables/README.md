# Closed-won lookalikes

## What it does
Every week it finds companies that look like the accounts each AE just closed, filters them to the ICP, and queues up to three buyers per company for that AE to review.

## How it works
Weekly CSV of closed-won accounts → similar companies → the factory's customers suppression list → ICP and fit rules → buyers by persona → one [GREENWARE] result per account, exported to `deliverables/results.csv`. This workspace's Clay plan has no Audiences, so nothing is written back to Clay. See `workflow.mmd`.

## Cost
Roughly 2 data credits per candidate company plus contact lookups for qualified ones. Lower the per-seed cap to spend less.

## Runbook
Upload the week's CSV with `gw clay --client <client> workflows triggers csv run`. Get the results with `gw export <client>/<play>` (writes `deliverables/results.csv`). Change who is excluded with `gw client suppression`, then rebuild. To pause, unpublish or pause the schedule in Clay.

## How to change it
Start a new play (`gw idea <client> "change <workflow> to …"`); the published version stays live until a new one passes Gate B. The temporal backtest (A2) is still unverified until gold data is provided.
