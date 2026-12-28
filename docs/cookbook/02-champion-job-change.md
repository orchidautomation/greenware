---
title: Champion job change, held then released
description: Follow past champions to their new companies. Ships with a kill switch that defaults OFF, a held list, and a supervised first batch, because about 1 in 20 people pass suppression.
---

**Blueprint:** `champion-tracking`, field-proven variant ([blueprint catalog](/reference/blueprints)). No-Audiences variant: a champion CSV on a weekly schedule with a current-employer provider action, or a job-change provider webhook; the held rows are the run export, and a person releases them.

The naive version of this play works in a demo and fails in production. People keep old roles marked current. Resolvers return an acquired company's account. Shared counters can't hold a budget. And almost nobody survives suppression. The version below designs for all of that from the first plan.

## The raw idea

```bash
gw idea acme 'when a champion from a paying customer lands at an ICP company, get them to their old AE within a week' --id champions-01
```

`gw questions acme/champions-01` shows how Decompose read it. With real agents it matches the `champion-tracking` blueprint:

```text
makes:    workflow (blueprint champion-tracking)
does:     When a champion from a paying acme customer starts a new job at an ICP company, hand that person to the AE who owned their old account, with context and a draft, within 7 days of the move being detected.
starts:   Job change detected on a watched champion record: Clay JobChange signal on a Champions contact segment (daily), or, without Audiences, a weekly-or-faster scheduled run over a champion CSV with a current-employer provider action, or a job-change provider webhook.
```

In [a practice factory](index.md#try-any-recipe-on-the-twin-first) the reading says `blueprint lookalikes` instead, because the practice agents replay the lookalikes recording whatever you type.

## Client setup this play needs

This play leans on standards more than any other. Set them before the idea, so Clarify finds the answers instead of asking you. A longer script to start from is [`standards.sh`](https://github.com/orchidautomation/greenware/blob/main/examples/client/standards.sh), used in [the commands](#the-commands-in-order) below.

```bash
gw client standard acme customer.definition \
  --rule 'Active, paused and in-trial accounts are customers, including the Ledgerly and Paywise brands acquired in 2025' \
  --impl 'Account.Type in (Customer, Paused, Trial) OR Brand_Customer__c = true' \
  --golden 'companies:2077=excluded as customer (acquired brand)'

gw client standard acme reach.company.exclude \
  --rule 'Never reach an account that is a customer, has an open opp, or shares a domain or company LinkedIn URL with one' \
  --golden 'companies:5531=excluded: shares its domain with a customer account'

gw client standard acme reach.company.cooldown \
  --rule 'Skip accounts with an ADR or AE task or event in the last 30 days (system tasks don'\''t count)'

gw client decide acme outreach.handoff 'AE rep task with draft attached; no auto-enroll' --note 'kickoff, 2026-11-20'
gw client decide acme budget.credits '600 data+action credits per month for this play'
```

A holdout of known champions with their usage tier lets Verify check the copy rule:

```bash
gw client gold acme champions --audience "<champions-audience-id>"
```

`gw clay --client acme audiences list --entity-type people` lists the saved audiences of people with their ids.

## What Clarify asks, and good answers

With no standards or decisions set, a real Clarify asked these questions and answered nine itself from the workspace (the ICP from the Knowledge Hub, the CRM from its app accounts, the `suppression_check` function, the paying-customer field). It also asked for a credit cap, which Clarify no longer does:

```text
Q1 [P0, open] Who counts as a champion, and where does that list live today? … Does it include a LinkedIn URL per person?
Q2 [P0, open] How should the old AE get the champion: a Salesforce Task assigned to them, a Slack DM, or enrollment in a sequence sent as that AE?
Q3 [P1, open] If the old AE has left acme or the old account has no owner, who gets the champion?
```

With the standards and decisions above, Clarify should answer the customer, exclusion, cooldown and handoff questions itself and cite them. What's left is yours (from the blueprint's intake list):

| Question | Good answer |
|---|---|
| Who counts as a champion, and from which fields? | "Contact roles on closed-won opps in the last 24 months, plus NPS 9–10 promoters. At least 2 of those signals each. Must have a LinkedIn URL." |
| What counts as a paying prior customer? | "Invoiced at least once. Trials and free plans don't count." |
| Seniority floor and excluded functions? | "Manager and up. Exclude HR, legal and students." |
| Which new-account types are excluded? | "Agencies, VCs, education, and anything enterprise tier (it has its own motion)." |
| What may the copy claim about prior use? | "Power users: 'you ran X at Y'. Regular users: only 'your team used X'. Never criticize either company. Always close with the AE's calendar link." |
| Is the old-account churn branch wanted? | "Not in this play. Separate play for CSMs." |
| Should the workflow ever create CRM contacts? | "No." |

## What Gate A should show

**The graph** follows the hold-now, release-later pattern. Every exit emits one run receipt, and outbound sits behind a kill switch that is OFF:

```mermaid
flowchart LR
  T[Scheduled segment: departed champions] --> SAN[Code: sanity + dedupe person×new company]
  SAN --> ENR[Enrich person, latest current role by start date]
  ENR --> RES[Resolve new company]
  RES --> SUP{Suppress: every account sharing domain OR company LinkedIn}
  SUP -- default --> L1[Ledger: skipped + reason]
  SUP -- clear --> FIT{ICP fit + persona}
  FIT -- default --> L1
  FIT -- pass --> OWN{Owner + cooldown}
  OWN -- default --> L1
  OWN -- ok --> DRAFT[Claygent use cases → draft by usage tier]
  DRAFT --> QA{QA gate}
  QA -- default --> L1
  QA -- ready --> KS{Kill switch ON?}
  KS -- default: OFF --> HELD[Shared status: held + run receipt]
  KS -- ON --> TASK[Rep task to owner AE] --> L2[Ledger: queued + receipt]
```

Check, in this order:

1. **Suppression before the first paid step**, on the union of every account that shares the new company's domain **or** company LinkedIn URL. Hold when the matches disagree. Matching compares whole hosts without `www`, so `eu.lumenforge.example` is held as a possible match for `lumenforge.example`, and `othercompany.co.uk` doesn't match `acme.co.uk`.
2. **"Same company" compares the most recent current role by start date**, not any current role.
3. **`prereqs.json` names a `[GREENWARE] champions-01: HELD LIST` audience** with `field:[GREENWARE] champions-01: Status=held:kill_switch_off`, on the play's own status field (exact equality; not all holds; another play can't overwrite it). The engine creates it when you approve Gate A and records its id in the signed `setup.json`.
4. **No release trigger in this publish.** Releasing held rows is a second trigger on the HELD LIST, added as a follow-up change when you turn the switch ON.
5. **A `golive.md`**, if test runs write differently (test output stays in run outputs; the live ledger is unchanged). Each edit is one line, for example `- node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"`. The tested draft keeps the test values; Gate B shows each edit in words, with whether it can be undone, and Publish applies them after approval and reads them back.
6. **Opt-outs are looked up by email, on up to 50 records with that email; not proven on real Clay.** A champion can be on a second record they opted out on. The plan looks the address up after the step that finds the new work email, and drafts only when none of them has opted out. Both gates name the opt-out field that is read, so check that it is yours ([Opt-outs on a person's other records](/guides/running-plays#opt-outs-on-a-persons-other-records)).

**The cost** isn't a figure yet. The plan lists the paid steps, what drives each, and the volume. Spend is bounded by construction, not a counter node: a batch size and a schedule. Verify measures what a person costs, one row first. In one live build an 8-step paid path came to about 22 credits a person (13.9 data, the rest actions), so a batch of 6 a week stays near 600 a month and a batch of 25 doesn't. Because `budget.credits` above sets a cap, the contract carries `cost:600/month`: Gate B compares the measured figure with it and warns you when it's over. It never stops the play.

**The contract** for this play should include:

| Assertion | Kind |
|---|---|
| Suppression and dedupe come before any paid node, on every path | deterministic (graph) |
| `std:customer.definition`: company 2077 comes out excluded as a customer | golden record |
| `std:reach.company.exclude`: company 5531 comes out excluded | golden record |
| Someone who opted out on another record with the same email gets no draft | deterministic (a real pair, when the data has one) |
| A new employer whose other record with the same website is a customer or has an open deal gets no draft | deterministic (a real pair, when the data has one) |
| Zero duplicate person × new-account rows | deterministic (ledger) |
| Every exit emits a receipt; production updates the composite status and run id | deterministic |
| Test runs record mode `test` in run outputs and leave live status and cooldown unchanged | deterministic |
| The published version has the kill switch OFF | deterministic |
| 100% of drafts obey the usage-tier claim rule | holdout (champions) |

## What Verify proves

Verify runs test rows through the draft; when Clay returns `approval_required` it stops and hands you `gw test-data <client>/<play> run --approve <aar_id>` (Verify never approves credit spend itself). It runs the golden records, checks the run outputs, and confirms live ledger values are unchanged.

What it can't prove is the end of the funnel. With about 1 in 20 people passing suppression, a 10-row test sample rarely gets anyone to the draft. That's why the first production batch is supervised: the switch is OFF, so every survivor lands on the HELD LIST, and you follow its `[GREENWARE] Play Receipt` to read the payload preview in the run output before anything reaches an AE. If other plays can concurrently process these records, release from a durable queue or run history instead: each play's status field keeps only that play's latest state per record, and the shared ledger fields keep only the latest write of any play. Expect weeks with zero output at small batches. That's the play working, not failing.

## The commands, in order

```bash
cp ~/.greenware/app/examples/client/standards.sh ~/.greenware/app/examples/client/decisions.sh .
# Open both files and change the rules to match your client, then:
bash standards.sh acme
bash decisions.sh acme
gw client gold acme champions --audience "<champions-audience-id>"
gw idea acme 'when a champion from a paying customer lands at an ICP company, get them to their old AE within a week' --id champions-01
gw questions acme/champions-01
gw answer acme/champions-01 Q1 'Contact roles on closed-won opps in the last 24 months plus NPS 9-10; 2 signals minimum; LinkedIn URL required'
gw answer acme/champions-01 --defaults
gw show acme/champions-01                        # Gate A: graph, prereqs.json, golive.md, cost
gw approve acme/champions-01 --gate A --waive-gold 'Going ahead without past results'
gw show acme/champions-01                        # Gate B: verification.md, accepted findings
gw approve acme/champions-01 --gate B
```

In [a practice factory](index.md#try-any-recipe-on-the-twin-first), skip the `gw client gold` line. The recorded play wants a holdout you don't have there, so approve its gates with these lines instead:

<!-- walkthrough: practice-gates -->

```bash
gw show acme/champions-01
gw approve acme/champions-01 --gate A --waive-gold 'Going ahead without past results'
gw show acme/champions-01
gw approve acme/champions-01 --gate B --accept-unverified 'Accepted without confirmation on real records: A2'
```

A few weeks later, after you've read the held rows, release them as a follow-up play:

```bash
gw idea acme 'champions-01: switch ON, add a second trigger on the HELD LIST to release held rows, reset the batch to the per-run cap' --id champions-02
```

## Cost levers

- **Tight watched segment.** Two-signal minimum, LinkedIn URL required. Rows without one are skipped before any paid step.
- **Free checks first.** Sanity, dedupe and the name-based hints are code nodes. Paid enrichment starts after them.
- **Claygent last.** The use-case research runs only for rows that passed every check.
- **Batch × schedule.** With the credits per run Verify measured, that's what bounds a month, and it holds under concurrent runs.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Verify fails a "credit cap" node every loop | A read-then-write counter can't enforce a budget | Rule at Gate A: bound spend by batch size, and delete the counter |
| An acquired brand comes back "Clear" while its parent is a customer | The resolver matched a stale account | A golden record for it under `reach.company.exclude`, and union-on-domain-or-LinkedIn suppression |
| A promoted person shows as a job change | Old roles still marked current | Compare the latest current role by start date |
| Held rows never get picked up again | A batch audience trigger takes each member once per pass | The release path is a separate trigger on the HELD LIST, added at switch-ON |
| Adding the release trigger changed the first trigger's batch | Triggers on one node share one batch size | Publish one trigger first; add the second in a later change |
| Test rows are skipped in production | A test marked them processed | Emit the test decision only in run outputs and assert live ledger values stay unchanged |
