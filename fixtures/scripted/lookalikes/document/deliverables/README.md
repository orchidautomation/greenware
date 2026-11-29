# Closed-won lookalikes

## What it does
Every week it finds companies that look like the accounts each AE just closed, filters them to the ICP, and queues up to three buyers per company for that AE to review.

## How it works
Weekly segment schedule → similar companies → suppression → ICP and fit rules (rejected accounts are recorded with a reason) → buyers by persona → pending AE review in Audiences. See `workflow.mmd`.

## Cost
Roughly 2 data credits per candidate company plus contact lookups for qualified ones. Lower the per-seed cap to spend less.

## Runbook
Watch runs with `gw clay --client <client> workflows runs list <workflow>`. If runs fail, check the suppression function and the segment. To pause, unpublish or pause the schedule in Clay.

## How to change it
Start a new play (`gw idea <client> "change <workflow> to …"`); the published version stays live until a new one passes Gate B. The temporal backtest (A2) is still unverified until gold data is provided.
