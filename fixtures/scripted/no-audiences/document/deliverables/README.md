# Closed-won lookalikes

## What it does
Every week it finds companies that look like the accounts each AE just closed, filters them to the ICP, and queues up to three buyers per company for that AE to review.

## How it works
Weekly CSV of closed-won accounts → similar companies → the factory's customers suppression list → ICP and fit rules → buyers by persona → one [GREENWARE] result per account, exported to `deliverables/results.csv`. This workspace's Clay plan has no Audiences, so nothing is written back to Clay. See `workflow.mmd`.

## Cost
Roughly 2 data credits per candidate company plus contact lookups for qualified ones. Lower the per-seed cap to spend less.

## Runbook
The workflow is `<workflow>`. Upload the week's CSV with `gw clay --client <client> workflows triggers csv run`. Get the results with `gw export <client>/<play>` (writes `deliverables/results.csv`, a row per live run). Change who is excluded with `gw client suppression`, then rebuild. To pause, unpublish or pause the schedule in Clay.<still-live>

Columns of `deliverables/results.csv`: `domain`, `status`, `buyers` (the buyers found, as JSON in one cell).

## How to change it
A new play never replaces this workflow: it builds a second one and cannot edit this one, and Greenware has no unpublish command. Until a person unpublishes this workflow in Clay, both run on the same trigger. Steps: (1) start the change with `gw idea <client> "change <workflow> to …"`; (2) at the new play's Gate B, unpublish this workflow in Clay, then approve (or approve with `--ack-live <this workflow's ID>` to keep both live on purpose); (3) check `gw clay --client <client> workflows get <workflow>` shows `publishedSnapshotId` null. The temporal backtest (A2) is still unverified until gold data is provided.
