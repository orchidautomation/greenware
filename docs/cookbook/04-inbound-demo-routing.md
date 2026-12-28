---
title: Inbound demo routing via webhook
description: Turn every demo request into a resolved, scored, owned lead in under 5 minutes, with a next step for every lead, including the disqualified ones. Routing is scored against historical leads with known outcomes.
---

**Blueprint:** `inbound-routing` ([blueprint catalog](/reference/blueprints)). No-Audiences variant: the same webhook trigger (one lead per POST), with `customers`, `open-opps` and `dnc` suppression lists and tier, owner and route per lead in the run export; a connected CRM, Slack or sequencer action still receives the routed lead after Gate B.

## The raw idea

```bash
gw idea acme 'route inbound demo requests to the right AE in under 5 minutes; existing accounts go to their owner, Gmail signups still get a path' --id inbound-01
```

With real agents the reading matches the `inbound-routing` blueprint:

```text
makes:    workflow (blueprint inbound-routing)
does:     Every inbound demo request reaches the right AE within 5 minutes; existing accounts go to their account owner, and personal-email (Gmail) requests are resolved and routed instead of dropped.
starts:   Webhook: one POST per demo-request form submission, real time (optional CSV backfill for testing).
```

In [a practice factory](index.md#try-any-recipe-on-the-twin-first) the reading says `blueprint lookalikes` instead, because the practice agents replay the lookalikes recording whatever you type.

## Client setup this play needs

| What | How |
|---|---|
| `routing.owner` decision with the rule order | `gw client decide acme routing.owner 'existing owner, then territory (country + headcount), then weighted round-robin'` |
| The rep roster | `gw client decide acme routing.roster 'dana.ortiz:2, sam.lee:1, priya.nair:1 (weights)' --note 'RevOps sheet, 2026-11'` |
| Who each rep is: CRM owner ID and work email | `gw client reps acme` ([Route to reps](/cookbook/route-to-reps)); the roster above only sets the weights |
| `reach.person.exclude` standard | `gw client standard acme reach.person.exclude --rule 'Students, job seekers, competitors and people in restricted countries never get a sequence'` (they still get a path) |
| A routing holdout | 50–100 historical leads with who they went to and what happened, plus about 10 personal-email cases |

The CRM export becomes the holdout. Contact fields are removed on import unless you pass `--keep-contact`, so key the rows by lead id and company domain, not by email:

```bash
gw client gold acme inbound_history --csv ~/.greenware/app/examples/csv/gold-inbound-history.csv
```

Any column whose name contains `email` or `phone`, and any value that looks like an email, is dropped. That's why the sample uses `personal_domain`, not `personal_email_domain`.

## What Clarify asks, and good answers

Routing plays ask more than most, because only you know the roster and the CRM rules. With no decisions recorded, a real Clarify asked seven: whether Clay may create Leads or only Tasks in the CRM, where the account owner lives and which accounts count as existing, the new-business roster, the Gmail path, the alert and what the 5-minute SLA measures, daily volume, and the form payload (it also asked for a credit cap, which Clarify no longer does). The `routing.owner` and `routing.roster` decisions below answer two of those before Clarify runs. Question numbers come from Clarify, so match by meaning.

| Question | Good answer |
|---|---|
| Which form tool, and what does the payload look like? | Paste a real sample. "Webflow form → our backend → Clay. Object body: `email`, `first_name`, `last_name`, `company`, `employees`, `country`, `form_id`. Our backend sets an idempotency key." |
| Existing scoring model? | "None. Build fit in a code node." |
| Tier thresholds? | "T1: fit 70+ and a demo request. T2: fit 40–69, or a pricing contact. DQ below that." |
| Routing rule order? | Answered by your `routing.owner` decision. |
| Tier 1 notification? | "Slack DM to the owner and a call task due the same day." |
| Sequencer? | "None for T1, the AE calls. T2 goes to the SDR sequence behind the QA gate." |
| DQ handling? | "Tag in the CRM and send the recorded demo. Never silence." |
| SLA? | "Under 5 minutes from submit to routed, p95." |
| Should Clay ever create CRM records? | "Leads only, never accounts." |

## What Gate A should show

**The graph:**

```mermaid
flowchart LR
  W[Webhook: object body + idempotency key] --> N[Code: normalize email/domain, personal flag, parse form]
  N --> P{Personal email?}
  P -- yes --> PR[Person resolve: name + company → work email]
  P -- default --> RC[Resolve company]
  PR --> RC
  RC --> M[CRM account match]
  M --> E{Customer or open opp?}
  E -- yes --> OWN[Owner branch: CRM update + Slack to owner. Stop]
  E -- default --> SUP[Suppression: DNC, competitor, student, restricted country]
  SUP --> FIT[ICP fit + persona classify]
  FIT --> TIER[Code: tier = fit × form intent]
  TIER --> R{T1 / T2 / DQ}
  R -- T1 --> T1[Route owner → CRM upsert → Slack + call task]
  R -- T2 --> T2[QA gate → SDR sequence]
  R -- default: DQ --> DQ[CRM tag + recorded demo]
  OWN --> WB[Write tier, reasons, routed_to, routed_at]
  T1 --> WB
  T2 --> WB
  DQ --> WB
```

Check:

- **Owner and customer checks come before any sequence**, and suppression before the paid persona and fit enrichment.
- **Every lead reaches a terminal path**, the DQ ones included. "Default route → end" is not a path for an inbound lead.
- **The sender posts an object and sends `X-Clay-Webhook-Idempotency-Key`**, stable per submission and reused on retries. A repeated key starts no run. Only webhook URLs under `/sources/webhook/` honor it. If the plan's trigger URL is an older `/tc-workflows/streams/…` URL, the key is ignored and a retry routes the lead twice.
- **Personal domains go to person resolution**, not straight to DQ. A founder on a Gmail address is a real lead.
- **Consent before the first live CRM write and the first enroll.** Publishing never launches sequences.

**The cost** is per submission, and it's small next to the cost of a lost demo. The levers are fill-gaps-only enrichment (conditional on the field being empty), one company enrichment shared by several fills from the same domain (look it up in Audiences first), Classify instead of a Claygent for persona, and phone lookups for T1 only.

**The contract:**

| Assertion | Kind |
|---|---|
| Trigger-to-routed p95 under 5 minutes over 50 test fills | measured |
| Routing matches the ops rule table on the historical leads: 100% for existing-owner cases, at least 95% overall | holdout (`inbound_history`) |
| T1 precision at least 60% (T1s that became SQLs in history) | holdout |
| 100% of leads get a response path | deterministic (graph + test fills) |
| Runs started from the webhook carry an idempotency key | deterministic |
| QA gate upstream of every enroll and every record-creating CRM write | deterministic (graph) |

## What Verify proves

Verify replays the historical leads through the draft and compares `routed_to` and tier with what actually happened. Existing-owner cases must match 100%: routing a customer's demo request to a new AE is the mistake that ends the play's credibility. It also sends the same test submission twice with one idempotency key and checks for exactly one run.

## The commands, in order

```bash
gw client decide acme routing.owner 'existing owner, then territory (country + headcount), then weighted round-robin'
gw client decide acme routing.roster 'dana.ortiz:2, sam.lee:1, priya.nair:1 (weights)' --note 'RevOps sheet, 2026-11'
gw client standard acme reach.person.exclude --rule 'Students, job seekers, competitors and people in restricted countries never get a sequence'
gw client gold acme inbound_history --csv ~/.greenware/app/examples/csv/gold-inbound-history.csv
gw idea acme 'route inbound demo requests to the right AE in under 5 minutes; existing accounts go to their owner, Gmail signups still get a path' --id inbound-01
gw questions acme/inbound-01
gw answer acme/inbound-01 Q7 'Object body: email, first_name, last_name, company, employees, country, form_id; our backend sets X-Clay-Webhook-Idempotency-Key'   # the payload question
gw answer acme/inbound-01 --defaults
gw show acme/inbound-01
gw approve acme/inbound-01 --gate A
gw show acme/inbound-01                   # the Gate B review; the approval covers what you read here
gw approve acme/inbound-01 --gate B
```

The holdout here is the sample file. For a real client, use your own export with the same columns.

In [a practice factory](index.md#try-any-recipe-on-the-twin-first), skip the `Q7` line (the recorded play asks only `Q1` and `Q2`). The recorded play also wants a `closed_won` holdout, so approve its gates with these lines instead:

<!-- walkthrough: practice-gates -->

```bash
gw show acme/inbound-01
gw approve acme/inbound-01 --gate A --waive-gold 'Going ahead without past results'
gw show acme/inbound-01
gw approve acme/inbound-01 --gate B --accept-unverified 'Accepted without confirmation on real records: A2'
```

After publish, point your form backend at the published webhook URL. A live webhook runs the **published** version only, so a draft you're still editing never takes production traffic.

## Cost levers

- **Fill gaps only.** Enrich a field when it's empty, never to overwrite.
- **Reuse company enrichment across fills from one domain.**
- **Classify for persona, not a Claygent.** Fixed labels, guarded by `usedUncertain`.
- **Phone lookups for T1 only.**

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| A lead routed twice | The sender retried without an idempotency key, or the URL is an old streams URL | Key per submission, `/sources/webhook/` URL |
| A HubSpot payload breaks every field reference | HubSpot posts a top-level array, which lands under `payload` | Post an object from your backend, or read `$.payload[0]` |
| Customers' demo requests go to a new AE | The account match missed a sub-brand | A `customer.definition` golden record for it |
| A customer gets the SDR sequence | The owner branch isn't upstream of the sequence on every path | Graph assertion; reject at Gate A |
| DQ leads hear nothing | A default route that ends the run | Every route gets a next step |
