---
title: Cookbook
description: Advanced Greenware recipes, end to end. Real GTM plays an expert would build, and the ways power users run the factory.
---

These recipes show what experienced GTM engineers do with Greenware once the demo has run. Each one starts from the raw idea as you would type it after a client call. It then walks through the client setup the play needs, what Clarify will ask and good answers, what Gate A should show you, what Verify proves, the `gw` commands in order, the cost levers and the ways it goes wrong.

Every company, domain and person in these pages is made up. The copy-paste assets the recipes use are in [`examples/`](https://github.com/orchidautomation/greenware/blob/main/examples/README.md).

## Plays

| Recipe | The raw idea | What makes it advanced |
|---|---|---|
| [Closed-won lookalikes routed to AEs](01-closed-won-lookalikes.md) | "lookalikes off last 45 days of closed-won, routed to AEs" | A temporal backtest as the pass/fail bar, and AE approval before any email lookup |
| [Champion job change, held then released](02-champion-job-change.md) | "follow our champions to their new companies" | The hold-now, release-later pattern, and suppression across every account that shares a domain |
| [Stacked signals with a heat threshold](03-stacked-signals.md) | "only reach out when an account shows 3 buying signals in 30 days" | Points per signal with recency decay, a cooldown, and a backtest against the opp-created date |
| [Inbound demo routing via webhook](04-inbound-demo-routing.md) | "route inbound demo requests to the right AE in under 5 minutes" | Idempotency keys, a route for every lead, and routing scored against historical outcomes |
| [A workspace without Audiences](05-no-audiences.md) | "lookalikes off a CSV of closed-won; we don't have Audiences" | CSV trigger, suppression lists compiled into code nodes, results from the run export |

## Keeping plays honest

| Recipe | What it gives you |
|---|---|
| [Golden records and holdouts](06-golden-records-and-holdouts.md) | Standards with golden records that every plan must map, and holdouts only Verify can read |
| [Reopening a gate with rulings](07-reopen-gates-with-rulings.md) | Ruling on what the planner asked, replanning on your ruling, accepting a Verify finding, and voiding a passed gate |

## Running the factory

| Recipe | What it gives you |
|---|---|
| [One factory, many clients](08-agency-many-clients.md) | An agency setup: one factory, one isolated Clay login per client, shared playbooks |
| [Headless in cron and CI](09-headless-cron-and-ci.md) | Ideas queued overnight with questions waiting by morning, an inbox digest, and a CI check for your factory repo |
| [Herdr power use](10-herdr-power-use.md) | Plays as tabs, stage panes you can steer, the maestro, and keys for everything |
| [Driving Greenware from Claude Code](11-claude-code-skills.md) | The skills, what each may run, and a day run by talking |
| [Model and effort tuning](12-model-and-effort-tuning.md) | Spending model tokens where judgment matters and saving them everywhere else |

## How to read the labels

Each recipe ends with a **Verification** note:

- **Verified on the twin** means the recipe's `gw` commands were run in order on an isolated twin factory (`gw init <tmp> --clay twin --runner scripted`) and behaved as described. The note says what the twin could not exercise.
- **Illustrative** means some or all of the recipe depends on something the twin doesn't simulate: live Clay, real Claude Code stage agents, Herdr, cron or a CI runner. The note names exactly what was not run.

The scripted runner replays one recorded play (closed-won lookalikes, or its no-Audiences variant) whatever idea you type. So for the other plays, the commands are checked on the twin, but the questions, plans and contracts shown come from the blueprint catalog (`knowledge/synthesis/03-workflow-blueprints.md`) and field lessons (`05-field-lessons.md`), not from twin output.

## Try any recipe on the twin first

No Clay account, no model calls, no credits:

```bash
export GREENWARE_STATE_DIR=$(mktemp -d)   # keeps your real ~/.greenware untouched
export GW_HOME=$(mktemp -d)               # a throwaway factory
export GW_TWIN_WORKSPACE=seeded           # start the twin workspace with the audience the sample plays reuse
gw init "$GW_HOME" --clay twin --runner scripted
gw client add acme --workspace-id ws_demo
```

`GW_HOME` pins every later `gw` call to that factory, and `GREENWARE_STATE_DIR` keeps `gw init` from replacing the factory your real `gw` remembers. `GW_TWIN_WORKSPACE=seeded` starts the twin workspace with the saved closed-won audience the sample plays reuse; without it the workspace is empty and their Gate A is refused. Unset all three to go back to your own factory.
