# Closed-won lookalikes

## What it does
Every week it finds companies that look like the accounts each AE just closed, filters them to the ICP, and queues up to three buyers per company for that AE to review.

## How it works
Weekly segment schedule → similar companies → suppression → ICP and fit rules (rejected accounts are recorded with a reason) → buyers by persona → pending AE review in Audiences. See `workflow.mmd`.

## Cost
Roughly 2 data credits per candidate company plus contact lookups for qualified ones. Lower the per-seed cap to spend less.

## Runbook
Watch runs with `gw clay --client <client> workflows runs list <workflow>`. If runs fail, check the suppression function and the segment. To pause, unpublish or pause the schedule in Clay.<still-live>

## How to change it
A new play never replaces this workflow: it builds a second one and cannot edit this one, and Greenware has no unpublish command. Until a person unpublishes this workflow in Clay, both run on the same trigger. Steps: (1) start the change with `gw idea <client> "change <workflow> to …"`; (2) at the new play's Gate B, unpublish this workflow in Clay, then approve (or approve with `--ack-live <this workflow's ID>` to keep both live on purpose); (3) check `gw clay --client <client> workflows get <workflow>` shows `publishedSnapshotId` null. The temporal backtest (A2) is still unverified until gold data is provided.
