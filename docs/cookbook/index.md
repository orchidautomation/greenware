---
title: Cookbook
description: Advanced Greenware recipes, end to end. Real GTM plays an expert would build, and the ways power users run the factory.
---

These recipes show what experienced GTM engineers do with Greenware once the demo has run. Each one starts from the raw idea as you would type it after a client call. It then walks through the client setup the play needs, what Clarify will ask and good answers, what Gate A should show you, what Verify proves, the `gw` commands in order, the cost levers and the ways it goes wrong.

Every company, domain and person in these pages is made up. The files the recipes use (sample CSVs, scripts, settings) came with Greenware, in `~/.greenware/app/examples/`; you can also [read them on GitHub](https://github.com/orchidautomation/greenware/blob/main/examples/README.md). `gw update` replaces that folder, so copy a file out before you edit it. If you run Greenware from a clone, use the clone's `examples/` folder instead.

## Plays

Each play recipe builds on one of the shipped blueprints. Decompose picks the blueprint from your idea and shows it in the reading (`makes: workflow (blueprint lookalikes)`). The [blueprint catalog](/reference/blueprints) lists all 16, including the ones without a recipe yet, and each one's path for a workspace without Audiences.

| Recipe | Blueprint | The raw idea | What makes it advanced |
|---|---|---|---|
| [Closed-won lookalikes routed to AEs](01-closed-won-lookalikes.md) | `lookalikes` | "lookalikes off last 45 days of closed-won, routed to AEs" | A temporal backtest as the pass/fail bar, and AE approval before any email lookup |
| [Champion job change, held then released](02-champion-job-change.md) | `champion-tracking` | "follow our champions to their new companies" | The hold-now, release-later pattern, and suppression across every account that shares a domain |
| [Stacked signals with a heat threshold](03-stacked-signals.md) | `signal-outbound` | "only reach out when an account shows 3 buying signals in 30 days" | Points per signal with recency decay, a cooldown, and a backtest against the opp-created date |
| [Inbound demo routing via webhook](04-inbound-demo-routing.md) | `inbound-routing` | "route inbound demo requests to the right AE in under 5 minutes" | Idempotency keys, a route for every lead, and routing scored against historical outcomes |
| [A workspace without Audiences](05-no-audiences.md) | `lookalikes` (no Audiences) | "lookalikes off a CSV of closed-won; we don't have Audiences" | CSV trigger, suppression lists compiled into code nodes, results from the run export |

Most plays end by giving something to a rep. [Hand each account to its rep](13-route-to-reps.md) is that last part on its own, for any blueprint: the owner lookup, what happens when they have left, and companies the CRM doesn't know.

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

## Try any recipe on the twin first

The twin is simulated Clay: no Clay account, no model calls, no credits. Set up a throwaway practice factory in one terminal, and run the recipe in that same terminal:

<!-- walkthrough: practice-factory -->

```bash
export GREENWARE_STATE_DIR=$(mktemp -d)   # keeps your real ~/.greenware untouched
export GW_HOME=$(mktemp -d)               # a throwaway factory, used by every gw command in this terminal
export GW_TWIN_WORKSPACE=seeded           # start the simulated workspace with the audience the sample plays reuse
gw init "$GW_HOME" --clay twin --runner scripted
gw client add acme --workspace-id ws_demo
```

**Stay in that terminal.** The three `export` lines end with it. In a new terminal the same commands go to your own factory, which may be on live Clay. If you're not sure which one you're in, `gw doctor` says: its `factory` line reads `clay=twin` for the practice one.

Without `GW_TWIN_WORKSPACE=seeded` the simulated workspace starts empty, and the sample plan stops because its saved audience isn't there. For [A workspace without Audiences](05-no-audiences.md), also run `export GW_SCENARIO=no-audiences`.

When you're done, go back to your own factory by closing the terminal, or with `unset GREENWARE_STATE_DIR GW_HOME GW_TWIN_WORKSPACE GW_SCENARIO`.

### What a practice run shows

The practice agents replay one recorded play, closed-won lookalikes, whatever idea you type. So every recipe's reading says `blueprint lookalikes`, Clarify asks the lookalikes questions, and the plan and contract are the lookalikes ones. You're practicing the commands and the decisions. The graph, cost and contract each recipe shows are what to expect for that play with real agents.

Four things a practice run asks of you that a real play may not:

- **The play wants a `closed_won` holdout** (past wins, kept aside to test the play against). Import the sample one (`gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv`), or approve without it: Gate A only lists it.
- **Gate B needs `--accept-unverified 'Accepted without confirmation on real records: A2'`**, because the recorded test can't score that holdout, sample or not. The reason names the check you accept; one of your own is [shown back first](/guides/running-plays#approve-with-a-condition).
- **Gate B needs `--ack-no-standards` for a client with no standards.** The flag says you know this client has no standing rules yet (who counts as a customer, who never to contact), so nothing checked the workflow against any. A recipe that sets standards first doesn't need it.
- **One factory per recipe.** Each practice play publishes a workflow of the same name, so a second one in the same factory stops at Gate B until you name the first with `--ack-live wf_twin1`. A fresh factory for each recipe avoids that.
