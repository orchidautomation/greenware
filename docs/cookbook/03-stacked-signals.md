---
title: Stacked signals with a heat threshold
description: Act only when an account crosses a heat threshold of correlated buying signals in a rolling window. Points per signal, recency decay, a cooldown, and a backtest against the dates opportunities opened.
---

**Blueprint:** `signal-outbound`, stacked shape ([blueprint catalog](/reference/blueprints)). No-Audiences variant: a signal-provider webhook, or a daily schedule with a provider action that returns the day's events; the stack needs the earlier events, so carry them in the payload or re-fetch the 30-day window each run.
**Verification:** illustrative. The commands were run on the twin; the plan and contract below come from the blueprint card (details at the bottom).

One signal is weak evidence. Three correlated signals justify outreach. This play turns hiring, funding, new-exec and intent events into a heat score per account and acts only past a threshold. What it produces is a drafted touch assigned to an owner, not a raw alert. The target practitioners quote is "5–10 good leads, not 50 raw interactions."

## The raw idea

```bash
gw idea acme "only reach out when an account shows 3 buying signals in 30 days: hiring SDRs, new sales leader, funding. Draft the why-now and give it to the owner" --id heat-01
```

A real Decompose (the headless runner) matched `signal-outbound`:

```text
makes:    workflow (blueprint signal-outbound)
does:     When a target account shows all 3 buying signals (hiring SDRs, a new sales leader, new funding) within a rolling 30 days, the account owner gets a drafted why-now message to review and send. No contact is made automatically.
starts:   Daily audience_scheduled run with batchProcessing over a companies segment of accounts with signal events in the last 30 days. …
```

On the twin with the scripted runner, the reading says `blueprint lookalikes`: that runner replays the lookalikes recording whatever you type.

## Client setup this play needs

| What | How |
|---|---|
| `icp.company.default` and `persona.default` standards | `examples/client/standards.sh` |
| `reach.company.cooldown` standard | "Skip accounts this play or any rep touched in the last 30 days" |
| `alerts.slack.connection` decision | `gw client decide acme alerts.slack.connection "<connection id>, client tenant confirmed"`. Check the tenant first: `gw clay app-accounts list --filter type=slack` (field lesson 16) |
| Two holdouts | Closed-won accounts with their opp-created dates, and a random ICP control set |

```bash
gw client gold acme won_with_opp_dates --audience <closed-won-with-opp-created-audience-id>
gw client gold acme icp_control --audience <random-icp-sample-audience-id> --limit 200
```

## What Clarify asks, and good answers

Question numbers come from Clarify, so match by meaning, not by number. A real Clarify with no standards set asked four questions (which accounts to watch, the monthly credit ceiling, who the draft is written to, what to suppress) and answered eight itself. Read the ones it answered: it took "3 buying signals" literally as "all 3 distinct types, each within 30 days" and cited the idea. If you want weighted points instead, overwrite that answer with yours (`gw answer acme/heat-01 Qn "…"`, where `Qn` is the question `gw questions` shows about the threshold).

| Question | Good answer |
|---|---|
| Which signals preceded your last 20 closed-won deals? | "SDR job posts and a new VP Sales in 14 of 20. Funding in 6. Intent was noise." If you don't know, say so: the backtest will tell you, and Research can size it. |
| Weights and threshold? | "SDR job post 2, new sales leader 3, funding (News) 3, topic intent 1. Threshold 6 in a rolling 30 days." |
| Recency? | "Half the points after 14 days." |
| Event-driven or stacked? | "Stacked, daily." Event-driven is for when speed on one strong signal matters more than precision. |
| Persona per signal? | "SDR post → VP Sales or RevOps. Funding → CEO or CRO. New exec → that exec." |
| Review step? | "Owned accounts: rep task with the draft attached. Unowned: hold for the team lead's Slack review. No auto-enroll." |
| Cooldown? | "30 days from `last_play_at`." |
| Watched audience and size? | "Tier 1 and 2 ICP accounts, about 4,000." This drives signal cost, so Research sizes it with a count. |

## What Gate A should show

**The graph:**

```mermaid
flowchart LR
  T[Daily: segment of accounts with signal events, last 30d, tier 1-2] --> L[Look up account: events, tier, owner, last_play_at]
  L --> S[Code: stack score with decay + cooldown check]
  S --> C{score >= 6 AND tier in T1,T2 AND not cooled down}
  C -- default --> W[Write heat + reasons to Audiences. End]
  C -- yes --> P[Code: signal → persona]
  P --> FC[Contacts by persona] --> SUP[Suppression] --> EW[Email waterfall]
  EW --> WHY[Claygent: why-now facts, empty if not found]
  WHY --> D[Draft: one signal, one message, one reason]
  D --> QA{QA gate}
  QA -- default --> W
  QA -- ready --> O{Owned?}
  O -- yes --> RT[Rep task + draft]
  O -- default --> SL[Slack review]
  RT --> WB[Writeback: last_play, last_play_at, signals_used]
  SL --> WB
```

Check:

- **Signals are proposed, never silently created.** Any new signal starts paused and spends only after `resume`. Expect the plan to list each signal it needs and leave turning it on to you.
- **No duplicate signals on the same records.** Two plays watching the same segment for the same signal pay twice.
- **Contact finding and the Claygent are past the threshold.** Everything before the threshold is a lookup or a code node.
- **The writeback stamps `last_play_at` on every path except hard disqualifications**, so the cooldown works next time.

**The cost.** Signal billing is the line to watch. `JobPost`, `NewHire` and the intent types charge per record checked × cadence. `News` charges per result. So narrow the watched segment before you slow the cadence: 4,000 accounts checked daily costs ten times 400. Everything per account past the threshold (contacts, waterfall, Claygent) multiplies only the 5–10 a week that cross it.

**The contract** (from the B03 card):

| Assertion | Kind |
|---|---|
| At least 50% of closed-won accounts would have crossed the threshold in the 90 days before their opp opened | holdout (`won_with_opp_dates`) |
| At most 10% of a random ICP sample crosses per month | holdout (`icp_control`) |
| The why-now fact is verifiable in 100% of 20 sampled drafts | holdout / sampled review |
| Persona precision is at least 80% | sampled |
| Cooldown and suppression come before contact finding | deterministic (graph) |
| Every conditional has a default route | deterministic (graph) |

The two holdout assertions pull against each other, which is the point. A low threshold passes the first and fails the second. A high threshold does the reverse. The backtest finds the threshold for you.

## What Verify proves

Verify replays the holdouts through the scoring logic: for each closed-won account, did the stack cross 6 in the 90 days before the opp-created date? And how many control accounts cross per month? It samples drafts and checks each why-now fact against the evidence the Claygent returned. A draft that states a fact with no evidence fails, however good it reads.

## The commands, in order

```bash
gw client gold acme won_with_opp_dates --audience <audience-id>
gw client gold acme icp_control --audience <audience-id> --limit 200
gw idea acme "only reach out when an account shows 3 buying signals in 30 days: hiring SDRs, new sales leader, funding. Draft the why-now and give it to the owner" --id heat-01
gw questions acme/heat-01
gw answer acme/heat-01 Q1 "Tier 1 and 2 ICP accounts, about 4,000"        # the watched-accounts question
gw answer acme/heat-01 Q6 "SDR job post 2, new sales leader 3, funding 3, intent 1; threshold 6 in a rolling 30 days; half the points after 14 days"   # the threshold question
gw answer acme/heat-01 --defaults
gw show acme/heat-01
gw approve acme/heat-01 --gate A --comment "Watch tier 1-2 only (about 4,000). Signals start paused; I resume them after Gate B."
gw approve acme/heat-01 --gate B
```

## Cost levers

- **Narrow the watched segment first, slow the cadence second.**
- **One signal per type per segment.** Check `gw clay` reads for existing signals before the plan adds one.
- **Intent at weight 1, or off.** If the backtest says intent doesn't move the score, drop it and its bill.
- **Everything expensive is past the threshold.**

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| 50 alerts a week | Threshold too low, or one noisy signal dominates | The control-set assertion fails. Raise the threshold or cut the noisy signal's points |
| Backtest recall under 30% | The signals you weighted aren't the ones that preceded your wins | Re-answer the first question from data, not memory, and replan |
| The same account every week | No cooldown, or the writeback misses a path | Assert `last_play_at` on every terminal path |
| Funding drafts cite last year's round | The Claygent returned a stale fact | Require a date in the evidence, and empty fields when it's missing |
| Slack alerts land in the wrong Slack | The connection is on the agency's tenant (lesson 16) | Confirm the tenant before recording `alerts.slack.connection` |

## Verification

**Illustrative.** On an isolated twin factory with the scripted runner (v0.12.0), `gw idea`, `gw questions`, `gw answer` and `gw answer … --defaults` ran and stopped at Gate A. The scripted runner replays the lookalikes recording for any idea, so its plan and contract are the lookalikes ones: the bare `gw approve --gate A` above was refused for that recording's `closed_won` holdout, and the play finished only with `--waive-gold "<reason>"` at Gate A and `--accept-unverified "<reason>"` at Gate B. Those flags are a twin artifact, not part of this recipe: a real plan names the `won_with_opp_dates` and `icp_control` holdouts you imported. The graph and contract above come from the `signal-outbound` blueprint, not from twin output.

**Checked with real stage agents:** Decompose and Clarify, run headless (`claude -p`) on a twin factory with no standards, matched `signal-outbound`, gave the reading above and asked the four questions described. The question numbers in the commands follow that run (`Q1` watched accounts, `Q6` the threshold); yours may differ. The scripted twin asks the lookalikes questions, so there `gw answer acme/heat-01 Q6 …` prints `gw: No question Q6`: skip it.

**Not run:** live signals and their billing, `gw client gold --audience`, `gw clay app-accounts list`, Research through Document with real agents.
