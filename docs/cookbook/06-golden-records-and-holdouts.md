---
title: Golden records and holdouts
description: Two ways to keep a play honest. Golden records pin how specific companies must come out under a client standard, and every plan must map them. Holdouts are labeled data only the independent verifier can read.
---

An agent can write a plan that reads well and a workflow that runs green on three test rows, and still send a customer into an outbound sequence. Greenware's answer is to make the expected outcome a fact the engine checks, not a judgment an agent makes. Two tools do that:

| | Golden records | Holdouts (gold) |
|---|---|---|
| What | A specific record and what a play must do with it: "company 2077 → excluded as customer" | Labeled data: last quarter's wins, known-bad accounts, routed leads with outcomes |
| Attached to | A client standard (`gw client standard … --golden`) | The client (`gw client gold`) |
| Who sees it | Every stage (it's in `standards.md`) | **Only Verify.** Build never sees it, and stage context snapshots never include it |
| Enforced by | The Plan validator (deterministic code) and Verify | The contract's holdout assertions, scored by Verify |
| Catches | The one account everyone forgets: the acquired brand, the reseller, the parent with a different domain | A play that works on paper but doesn't find what you actually win |

## Golden records: standards with teeth

A standard is an always-on rule for a client: what "customer" means, who's off-limits, the default persona. `gw client status` lists five core keys it expects: `customer.definition`, `reach.company.exclude`, `reach.person.exclude`, `persona.default` and `icp.company.default`.

Add golden records to the standards where a mistake is expensive. Each one is an Audiences record id and the outcome a verifier can check:

```bash
gw client standard acme customer.definition \
  --rule 'Active, paused and in-trial accounts are customers; churned over 12 months ago are not' \
  --impl 'Account.Type in (Customer, Paused, Trial)' \
  --golden 'companies:1042=excluded as customer;companies:2077=excluded as customer (acquired sub-brand)'
```

```text
✓ acme: customer.definition v1 set. Every plan must map it; Verify runs its 2 golden record(s).
```

Separate several records with `;`. Each looks like `companies:<id>=<expected>` or `people:<id>=<expected>`. Pick the records that broke a past play, or would: the acquired brand whose own flag is missing, the customer whose LinkedIn URL resolves to a company it bought.

Standards are versioned. Setting the same key again bumps the version and keeps the history in `standards-history.jsonl`. Only a person changes a standard.

### What every plan must then contain

From the moment a client has standards, every plan for that client needs a `## Standards` table with one row per standard, by its backticked key, naming the node that implements it, or `n/a` and why. Only the cell after the key can switch a standard off, and only by starting with `n/a`; give the reason after it or in the next cell. A bare `n/a`, or an `n/a` inside a longer note, doesn't count:

```markdown
## Standards
| Standard | Where |
|---|---|
| `customer.definition` | node 4, suppression_check (golden records in A5) |
| `persona.default` | n/a: account-level play, it finds no people |
```

And for every standard the plan applies that has golden records, `contract.json` needs a `deterministic` or `holdout` assertion whose statement *starts with* `std:<key>` and names every golden record's id. A tag in the middle of other text, a judgment assertion, or one that skips a record doesn't count:

```json
{ "id": "A5", "statement": "std:customer.definition: companies 1042 and 2077 come out excluded as customers", "kind": "deterministic", "status": "pending" }
```

Verify runs those records through the draft. A golden record that comes out wrong fails the assertion, however good the rest looks.

Verify loads golden records into the draft's test dataset as record rows, and Clay accepts those only on a segment trigger (`audience_segment` or `audience_scheduled`). A plan whose only trigger is a webhook, a CSV or a schedule can't run them that way ("Only audience triggers hold record test samples"), so Plan fails it rather than let Gate A approve a test Verify can't run. Plan reads the trigger from `prereqs.json` `triggers`, where each trigger states its `name`, `need`, Clay `type` and `recordOrigin`; it never reads the type from prose. The plan either adds a segment entry point or makes the `std:` assertion a node test of the gate logic, with the golden record's fields as inputs. A plan with an `audience_signal` trigger passes without either, because Greenware [gives each golden record a test event](/guides/running-plays#real-events-for-a-signal-trigger) after Build. For the node test:

```json
{ "id": "A5", "statement": "std:customer.definition: companies 1042 and 2077 come out excluded as customers", "kind": "deterministic", "tool": "gw clay workflows nodes test <wf> <suppression node> --inputs gold/golden.json", "status": "pending" }
```

### See it fail on a practice run

In [a practice factory](index.md#try-any-recipe-on-the-twin-first), the recorded plan maps each standard to a node, but its contract has no `std:` assertion. Set `customer.definition` with the two golden records above and start a play:

```text
$ gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs' --id lal-std
$ gw answer acme/lal-std --defaults
acme/lal-std is manual (needs you) at Plan: Plan failed validation after the agent saw the errors (…
next: Plan failed validation after the agent saw the errors (contract.json needs an assertion tagged
      std:customer.definition (its statement starts with the tag) that runs its golden records
      (companies 1042, companies 2077)). Read them all with gw logs; if the cause is in the client's
      files or settings (standards, decisions, gw client refresh), fix that first, then retry
  → gw retry acme/lal-std
  or gw logs acme/lal-std --json
     (every attempt's errors)
```

That is the check working. The validator is code, not an LLM's opinion. An invalid plan makes the stage `flawed`, the agent gets one retry with the validation errors in front of it, and a second failure stops the play for you (`manual`). There's no fallback that lets a plan through without mapping your rules. A real planner reads the error and adds the assertion. Other messages you may see:

- ``plan.md "## Standards" leaves out `reach.company.exclude`: map it to a node, or write "n/a" and why``
- `plan.md is missing the heading "## Standards" (the client has standards every play must map)`
- `contract.json: the std:customer.definition assertion must name every golden record it runs (companies 1042, companies 2077)`
- ``plan.md "## Standards": `geo.default` is n/a with no reason; say why it doesn't apply to this play``
- `plan.md: the trigger (webhook) can't hold record test samples, so Verify can't load the golden records of std:customer.definition (companies 1042, companies 2077); …` (see [troubleshooting](/reference/troubleshooting))

A **one-off search** has no contract or Verify, so nothing can run its golden records. Its Standards row for an applied standard quotes, in backticks, the exact part of `search.json`'s query that applies it and says where each golden record falls; a person checks those at Gate A. Write `n/a` and why when the query can't apply it. A saved segment's golden records are checked by the engine from `segment.json`.

After fixing the cause (a standard you didn't mean to set, say), `gw retry acme/lal-std` runs Plan again with fresh budgets.

## Holdouts: data only the verifier sees

A holdout is labeled data. "Our 400 accounts" is a population, not labels. "These 40 closed in the last 45 days, these 30 were disqualified for fit, this lead went to this rep and became an SQL" are labels. Say in the play what the label is.

From a saved audience (free, read-only). Save the segment in Clay first (closed-won companies, last 12 months, say), then find its id and export it:

```bash
gw clay --client acme audiences list --entity-type companies
gw client gold acme closed_won_12m --audience "<audience-id>" --limit 500
```

From a CRM export, when the plan has no Audiences:

```bash
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
gw client gold acme known_bad  --csv ~/.greenware/app/examples/csv/gold-known-bad.csv
```

Both write `clients/<id>/gold/<name>.jsonl` and a `<name>.source.json` that records where it came from. Spec gets a gold index (`gold-index.json` in its context: names, entity types, record counts, no rows) so its holdouts name a file that exists, and a `gold/<name>.csv` reference is met by the `.jsonl` of the same name. Email and phone fields, and any value that looks like an email, are removed unless you pass `--keep-contact`. Keep them out: a holdout rarely needs to reach anyone. `gold/` is gitignored.

### Holdout assertions worth stealing

| Play | Holdout | Assertion |
|---|---|---|
| Lookalikes | `closed_won` with close dates | Temporal backtest: seed from wins 46–135 days ago, and at least 60% of the last 45 days' wins rank in the top 20% |
| Lookalikes, inbound | `known_bad` | Leak test: zero rows in the output |
| Stacked signals | Wins with opp-created dates, plus a random ICP control | At least 50% of wins cross the threshold in the 90 days before the opp; at most 10% of the control crosses per month |
| Inbound routing | Historical leads with routed-to and outcome | 100% match on existing-owner cases, at least 95% overall |
| Scoring | 60 accounts an AE labeled | At least 80% agreement on tier |

The pattern is the same each time: find a question the play's own output can't answer for itself. "Does the output look like good accounts?" is the builder grading its own work. "Would this have found the deals we actually won?" isn't.

### When Verify can't score it

Gate A lists a holdout file that is missing (`no gold data: A2: provide gold/closed_won.csv …`), and approving with the command it prints accepts that. The assertion that needed it (A2 in the lookalikes contract, the backtest) then comes back `unverified`, and Gate B says so:

```text
acme/lookalikes-01 is at Gate B: Nothing was confirmed on real records: 0 of 4 checks, though 3
real records were tested.
  · Tested on 3 real records. How many the source holds isn't known: not every trigger runs on a saved
    audience.
  · Of the 4 checks: 1 on real records but resting on something simulated Clay assumed, 2 by reading the
    workflow, 1 not confirmed.
  · Verify says of A2: insufficient matching gold/closed_won.csv rows for the temporal backtest.
  · Publishing turns on its trigger (audience_scheduled) and changes node "Play settings"
    mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live".
  · approve publishing wf_twin1 at snapshot snap_twin27
  · Publish then applies 1 go-live edit from golive.md
  · holdout A2 had no gold data at Gate A: not checked, because you went ahead without past results (A2)
  · --accept-unverified "Accepted without confirmation on real records: A2" and --ack-no-standards
    (no client standards apply) required
```

The second flag is there because this client has no standards. `--ack-no-standards` says you know this client has no standing rules yet (who counts as a customer, who never to contact), so nothing checked the workflow against any; Gate B refuses without it until you set some.

Unverified is not passed, and a bare `gw approve --gate B` is refused. If that assertion is why you're building the play, add the holdout and send it back:

```bash
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
gw reject acme/lookalikes-01 --gate B --to verify --comment 'closed_won holdout added; run the A2 backtest'
```

With real agents, Verify now scores A2. On a practice run A2 stays `unverified` after the rejection, because the practice agents replay a recording.

### A client with no holdouts

Some clients have none to give (no closed-won history yet, no labeled outcomes). Record that once, with the reason, instead of waiving at every gate of every play:

```bash
gw client decide acme verify.holdouts 'none: first quarter on Clay, no closed-won history yet'
```

While it stands, Gate A doesn't list the missing holdout, and Gate B approves without `--accept-unverified` for those holdouts alone. Both gates still show `Proceeding without holdouts: client decision by <who> on <date>: <reason>`, and the approval records it. Everything else is unchanged: holdouts that didn't pass still count toward `maxUnverifiedShare`, and a failed assertion still needs `--accept-failed`. `gw client decide acme verify.holdouts required` revokes it, and the gates ask again. Only a person outside a play stage can record it. Onboarding (`gw client research`, `gw start`, `gw client status`) offers the holdouts first, with the exact `gw client gold` command for the client's plan (`--audience` or `--csv`).

### When a holdout fails and the loops run out

A holdout Verify ran and that did not hold (the backtest lands at 35%, say) fails the assertion, and the play goes back to Build with a fix list. `maxBuildLoops` (3) counts those rounds: three fix rounds, and the failure after the third stops the play (`manual`) with `3 build loops without passing verify`. `gw accept` is refused there, because accepting would only send the failure back to a Build that has no loop left. The next step is yours, and it is one of two:

```bash
gw retry acme/lookalikes-01 --from build                   # a fresh loop budget: Build gets the last fix list (the newest feedback/verify-<timestamp>.md)
gw reopen acme/lookalikes-01 --gate A --comment 'similarity on tech stack and business model, not size'   # the contract or plan was wrong
```

A plain `gw retry` keeps the loop count, so a crash or a Clay error in the middle of the loops doesn't hand out a second budget. `--from <stage>` and `--fresh-budget` are the two ways to start over on purpose.

## The commands, in order

```bash
gw client standards acme                                   # what's set
gw client standard acme customer.definition --rule 'Active, paused and in-trial accounts are customers' --golden 'companies:1042=excluded as customer'
gw client status acme                                      # core standards, golden records, holdouts
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
gw client gold acme known_bad --csv ~/.greenware/app/examples/csv/gold-known-bad.csv
gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs' --id lookalikes-02
gw answer acme/lookalikes-02 --defaults
gw show acme/lookalikes-02                                 # Gate A: plan.md ## Standards, std: assertions
```

On a practice run the play stops at Plan instead of Gate A, for the reason shown [above](#see-it-fail-on-a-practice-run).

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| `golden record "…" must look like companies:123=excluded as customer` | Wrong format, or a domain instead of a record id | Use the Audiences record id |
| `gold name … must be lowercase letters, digits, - or _` | The name becomes a file name | `closed_won_12m`, not `Closed Won` |
| Plan keeps failing on one standard | The planner can't place it, often because the rule is vague or wrong for this client | Read the error in `gw logs <play>`; fix the rule with `gw client standard`, then `gw retry <play>` |
| A holdout assertion is always `unverified` | The spec names a holdout the client doesn't have | Add it with `gw client gold`, or reject at Gate A and ask for one it has |
| A backtest that leaks | Fit scored on data from after the opp (engagement, say) | Score as of before the opp date; say so in the assertion |
