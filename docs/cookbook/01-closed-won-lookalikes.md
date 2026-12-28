---
title: Closed-won lookalikes routed to AEs
description: Weekly net-new accounts that look like recent wins, scored on ICP, with buyers found and the seed's AE approving before any email lookup. The pass/fail bar is a temporal backtest.
---

**Blueprint:** `lookalikes` ([blueprint catalog](/reference/blueprints)). No-Audiences variant: [A workspace without Audiences](05-no-audiences.md).

## The raw idea

```bash
gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs' --id lookalikes-01
```

Type it the way the client said it. `gw idea` stops when Clarify has questions for you. `gw questions acme/lookalikes-01` (or `gw show`) prints how Decompose read the idea, including the blueprint it matched, so you can correct it:

```text
makes:    workflow (blueprint lookalikes)
does:     Weekly net-new lookalike accounts from recent closed-won, approved by AEs before outreach
starts:   Weekly schedule over the closed-won-last-45-days segment
results:  Audiences: pending_ae_review; Rep task to seed AE
```

If the reading is wrong ("no, route to whoever owns the territory, not the seed's AE"), correct it while Clarify is waiting on you (or at Gate A, with the same command):

```bash
gw answer acme/lookalikes-01 reading 'candidates go to the territory owner of the candidate, not the seed'\''s AE'
```

The correction is recorded as an answered P0 question in your words, which Research, Spec and Plan all read, and Decompose runs again with it, so the deliverable (workflow, segment, function, routine or one-off search), the blueprint and the destination are recomputed. The reading shows them (`makes: workflow (blueprint lookalikes)`). Once Gate A is approved, use `gw reopen` instead; a rejection at Gate A with `gw reject … --gate A --to decompose --comment '<the correction>'` does the same as the command above.

## Client setup this play needs

| What | Why | How |
|---|---|---|
| `customer.definition` standard | Lookalikes surface your own customers more often than you'd think, especially acquired brands | `gw client standard acme customer.definition --rule '…' --golden 'companies:<id>=excluded as customer'` (see [Golden records](06-golden-records-and-holdouts.md)) |
| `icp.company.default` standard | The hard ICP filters run before anything paid | Copy `~/.greenware/app/examples/client/standards.sh`, change the rules to match your client, then `bash standards.sh acme` |
| A closed-won holdout | The temporal backtest needs labeled wins Verify can see and Build can't | `gw client gold acme closed_won --audience "<audience-id>"` |
| `routing.owner` decision | Who gets the review card | `gw client decide acme routing.owner 'seed account owner'` |

Save the closed-won cut as a segment in Clay first (companies with a closed-won deal in the last 12 months). It's free and changes no records. Then find its id and export it:

```bash
gw clay --client acme audiences list --entity-type companies   # the segment's id is next to its name
gw client gold acme closed_won --audience "<audience-id>"      # writes clients/acme/gold/closed_won.jsonl
```

The name matters. The contract names the holdout file it needs (here `gold/closed_won.csv`, which `closed_won.jsonl` satisfies), and Gate A lists it as missing, with the exact name, until a file of that name exists. Approving with the command Gate A prints accepts that: Verify then can't prove that check, and Gate B asks you why. No CRM audience? `gw client gold acme closed_won --csv <closed-won export>` does the same from a file.

## What Clarify asks, and good answers

Clarify answers what it can from the client's files and asks you only what blocks the plan. In a practice run it asked two, answered two itself and assumed one default:

```text
Q1 [P0, open] Which hard ICP filters must every lookalike pass (geography, headcount band)?
    default: US + Canada, 50-1000 employees, B2B software
Q2 [P1, open] Should the workflow also add the seed account's direct competitors as candidates?
    default: No (similar companies only)
Q3 [P0, answered by agent] What marks an opportunity as closed-won?
    answer:  Opportunity stage = Closed Won (client CLAUDE.md, Systems)
Q4 [P0, answered by agent] Who approves a lookalike?
    answer:  The seed account's owner AE (blueprint default; client has no territory model)
Q5 [P2, assumed by default] May customer names appear in the outreach copy?
    default: No customer names in copy
```

Good answers are specific enough to become a rule node:

- **Q1:** "US and Canada billing country, 50–1,000 employees, B2B software or fintech. Exclude agencies, education and government." Name the field if you know it ("billing country, not person location").
- **Q2:** "No for now." The competitor variant adds a Claygent call per seed. Turn it on in a second play once the base play has earned its keep.

Agent answers are worth reading: Q3 and Q4 cite where the answer came from. If a citation is wrong, answer the question yourself (`gw answer acme/lookalikes-01 Q3 'Stage = Closed Won and Amount >= 10000'`).

## What Gate A should show

`gw show acme/lookalikes-01` names the files. Read `plan.md`, `contract.json` and `workflow.mmd` (the board's **Graph** tab draws it).

**The graph.** Suppression sits before the first paid node, and every conditional has a default route:

```mermaid
flowchart LR
  T[Schedule: closed-won 45d] --> S[Similar companies x25]
  S --> D[Code: dedupe]
  D --> SUP[suppression_check]
  SUP --> H{Hard ICP filters}
  H -- default --> X[Audiences: rejected]
  H -- pass --> FIT[Code: fit score]
  FIT --> F{Fit >= 70}
  F -- default --> X
  F -- yes --> C[Contacts by persona x3]
  C --> CARD[Code: review card]
  CARD --> WA[Audiences: pending_ae_review]
  WA --> AE[Rep task: seed AE]
```

**The cost.** The plan lists the paid steps and what drives each one. Check the volume against yours:

> - Similarity scoring: once per candidate, about 25 candidates a seed.
> - Contacts: up to 3 per candidate that qualifies, about 30% of them.
>
> `Volume: 32 runs/month` (8 seeds a week)

A run is one workflow run for one input record: here, one seed, and one Verify test row. There's no price to check yet: Verify measures it, starting with one row, and Gate B shows the credits per run and the month at this volume.

**The contract.** Five assertions, each with the tool Verify will use:

| id | Assertion | Kind |
|---|---|---|
| A1 | Suppression runs before any paid enrichment node | deterministic (graph) |
| A2 | Temporal backtest: at least 60% of last-45-day closed-won rank in the top 20% when seeded from wins 46–135 days ago | holdout |
| A3 | Zero existing customers or open opportunities surface | deterministic (leak test) |
| A4 | No CRM write, enrollment or send without an approval branch | deterministic (graph) |
| A5 | A company whose own record is clear, but whose other record with the same website is a customer or has an open deal, is left out | deterministic (a real pair, when the data has one) |

A2 is the one that matters. It asks a question you can't fake: if you had run this play three months ago, would it have found the accounts you went on to win? Reject a plan whose only holdout assertion is "the output looks reasonable".

**The counts and the cost.** `gw show` prints both before you approve. In a practice run:

- `Clay has 3 records in audseg_closedwon45d (source); the plan expected ~40 seeds`: the source audience is smaller than the plan assumed. With a real client, find out why before you approve.
- `A month, once it is on: about 1,300 credits a month and 40 a run, by the plan. An estimate: …`: the price is the planner's guess, and nothing is refused on it. `One scheduled pass` is that month shared over its weekly passes. `Testing, once: up to 500 metered credits`: the 500 is `maxCreditsPerPlay`, the most the play's test runs may spend as Clay meters them. Verify runs one row first, and Gate B shows what a run really cost.

Approve:

```bash
gw approve acme/lookalikes-01 --gate A
```

With no `closed_won` holdout on file, Gate A lists it: `no gold data: A2: provide gold/closed_won.csv …`. Import it (above), or accept it, with the command `gw show` ends with: Verify then can't prove A2, and Gate B asks you why.

## What Verify proves

Verify is a separate agent. It never sees the builder's reasoning, and it is the only stage that can read `gold/`. It tests the exact draft snapshot on real records, checks the graph assertions, and runs the backtest against your holdout. From a practice run's `verification.md`:

```text
Snapshot snap_twin27 verified on 3 real-origin rows.

| id | verdict |
|---|---|
| A1 | passed |
| A2 | unverified |
| A3 | passed |
| A4 | passed |

42 combined data and action credits.
```

A2 came back **unverified** because its gold data was missing at Gate A. Gate B's verdict opens with `Nothing was confirmed on real records: 0 of 4 checks, though 3 real records were tested`, because simulated Clay made up what the lookalike search found, and names the check (`NOT PROVEN: A2`). `YOUR ANSWER` asks for your yes to it (`--accept-unverified 'Accepted without confirmation on real records: A2'`), and a bare `gw approve --gate B` is refused. With a real holdout, A2 passes or fails. An unverified assertion is not a pass. Don't approve Gate B over one you care about: add the holdout and send the play back for fresh tests (`gw reject acme/lookalikes-01 --gate B --to verify --comment 'closed_won holdout added; run A2'`). In a practice run A2 stays unverified even after that, because the practice agents replay a recording. If you accept it anyway, run the approve command `gw show` prints, or say why in your own words: `gw approve acme/lookalikes-01 --gate B --accept-unverified '<reason>'`.

## The commands, in order

```bash
gw client standards acme                       # what every plan must map
gw client gold acme closed_won --audience "<audience-id>"   # or --csv <export>
gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs' --id lookalikes-01
gw questions acme/lookalikes-01                # the reading, the matched blueprint and the open questions
gw answer acme/lookalikes-01 Q1 'US + Canada billing country, 50-1000 employees, B2B software'
gw answer acme/lookalikes-01 --defaults        # the rest take their defaults
gw show acme/lookalikes-01                     # Gate A: read plan.md, contract.json, workflow.mmd
gw approve acme/lookalikes-01 --gate A         # Build → Verify → Audit, stops at Gate B
                                               # (no holdout: Gate B asks for a reason)
gw show acme/lookalikes-01                     # Gate B: read verification.md
gw approve acme/lookalikes-01 --gate B         # Publish (never launches sequences) → Document
                                               # (no holdout data: run the command gw show printed;
                                               #  no client standards yet: add --ack-no-standards)
gw board                                       # or gw status
```

In [a practice factory](index.md#try-any-recipe-on-the-twin-first), skip the `gw client gold` line and `gw board`, and approve the gates with these lines instead. The practice factory has no holdout and no client standards, and the flags say you know that:

<!-- walkthrough: practice-gates -->

```bash
gw show acme/lookalikes-01
gw approve acme/lookalikes-01 --gate A --waive-gold 'Going ahead without past results'
gw show acme/lookalikes-01
gw approve acme/lookalikes-01 --gate B --accept-unverified 'Accepted without confirmation on real records: A2' --ack-no-standards
```

## Cost levers

- **Cap the fan-out per seed** (25 by default). Cost scales with seeds × candidates.
- **Hard filters in rules, before the fit score.** A rules conditional costs nothing per record. Clay reports that one precise Search costs far fewer credits than enrich-then-filter.
- **Contacts only after fit passes, and at most 3 per account.** Contact finding is usually the largest data-credit line.
- **No email waterfall before AE approval.** The approval re-entry (a second trigger on "approved") is where email lookup and drafting go.
- **Keep the competitor variant off** until the base play is proven.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Customers in the output | `customer.definition` misses acquired brands, or the resolver matched a stale account | A golden record for the brand it missed; suppress on every account sharing the domain or LinkedIn |
| A2 fails at 30–40% | The similarity basis is wrong for this client (size and industry rarely suffice) | A failed assertion sends the play back to Build with a fix list, up to `maxBuildLoops` (3) fix rounds. A design problem won't be fixed in Build, so the play stops for you (`manual`). Then replan: `gw reopen acme/lookalikes-01 --gate A --comment 'similarity on tech stack + business model'` |
| The plan asks for the approval re-entry as a second workflow | The workspace doesn't allow two triggers on one workflow | Agree to it at Gate A, or ask for one trigger now and the re-entry as a follow-up play |
| `needs-ruling.md` at Gate A | The planner hit a decision that's yours | `gw approve … --gate A --comment '<rulings>'` (see [Reopening a gate](07-reopen-gates-with-rulings.md)) |
