---
title: A workspace without Audiences
description: Run a real play on a Clay plan that can't query Audiences. A CSV trigger replaces the segment, suppression lists compile into code nodes, holdouts come from a CRM export, and results come back through the run export.
---

**Blueprint:** `lookalikes`, No-Audiences variant ([blueprint catalog](/reference/blueprints)). The Audiences version is [Closed-won lookalikes routed to AEs](01-closed-won-lookalikes.md). Every shipped blueprint names its own no-Audiences path; the catalog lists them.

Some Clay plans don't include querying Audiences from the CLI, MCP or API. Most of the house doctrine assumes Audiences: segments as triggers, suppression segments, writebacks, holdout exports. Greenware has a buildable path without them, and every piece of it is a workflow primitive. Nobody builds a table by hand.

| With Audiences | Without Audiences |
|---|---|
| Source: `audience_scheduled` over a segment | Source: a `csv_upload` trigger fed a CRM export |
| Suppression: `gw client suppression` lists, and a segment or a suppression function | Suppression: `gw client suppression` lists, compiled into `[GREENWARE] suppress: <name>` code nodes |
| Holdouts: `gw client gold --audience` | Holdouts: `gw client gold --csv` |
| Output: written back to Audiences | Output: a `[GREENWARE] result` code node, pulled with `gw export` |

## The raw idea

```bash
gw idea acme 'lookalikes off a CSV of last quarter'\''s closed-won, routed to AEs; we don'\''t have Audiences on our plan' --id csv-01
```

With real agents the reading matches the `lookalikes` blueprint and takes a CSV as the source:

```text
makes:    workflow (blueprint lookalikes)
starts:   CSV upload of the previous quarter's closed-won export to a manual/CSV trigger, roughly once per quarter plus ad hoc re-runs (no Audiences on the plan); a second CSV of AE-approved domains is the approval re-entry if post-approval steps are in scope.
results:  Run export: deliverables/results.csv; AE routing via the export (per-AE filter or split) unless a CRM task or Slack destination is confirmed
```

**To try it on simulated Clay**, set up [a practice factory](index.md#try-any-recipe-on-the-twin-first), then also run `export GW_SCENARIO=no-audiences` in that terminal before anything below. It makes the simulated workspace answer every Audiences call with `plan_upgrade_required`, like a plan without Audiences.

## Client setup this play needs

First let Greenware find out what the plan allows:

```bash
gw client refresh acme
```

```text
acme: Audiences unavailable on this Clay plan, so audience lists, record counts and field ids were skipped (This workspace's plan does not include querying Audiences from the CLI, MCP or API.) → /home/you/factory/clients/acme/workspace.json
```

Every stage reads that, so the planner knows to use CSV, suppression lists and the result node.

**Suppression lists** are the client's do-not-reach data: customer domains, competitor domains, do-not-contact emails. One CSV each. The sample files came with Greenware, in `~/.greenware/app/examples/csv/` ([on GitHub](https://github.com/orchidautomation/greenware/tree/main/examples/csv/)).

```bash
gw client suppression acme customers   --csv ~/.greenware/app/examples/csv/suppression-customers.csv   --yes
gw client suppression acme competitors --csv ~/.greenware/app/examples/csv/suppression-competitors.csv --yes
gw client suppression acme             # lists what's saved
```

A list of do-not-contact emails is saved the same way, and a real client's belongs here too:

```bash
gw client suppression acme dnc --csv ~/.greenware/app/examples/csv/suppression-dnc-emails.csv --yes
```

The practice plan has one row per company and no email to look up, so it says that `dnc` has nothing to look up, and Gate A asks you about it by name. `--without-list dnc` on the approval below is your answer: this play doesn't check anybody against that list. If the plan should find an email and check it, reject it and say so. A plan by real agents that returns each buyer's email checks it before the results are handed over, and then asks nothing.

What happens on import:

- The column is found by its header (`domain`, `company domain`, `website`, `company website`, `url`, or `email`, `email address`, `work email`). Name another with `--column`.
- Values are normalized (`https://www.Brightpath-Freight.example/` → `brightpath-freight.example`, `MAILTO:Jules@…` → `jules@…`) and deduplicated. Rows with no usable value are counted and skipped: the sample customers file has one, and the output says so.
- A person confirms the list, because every workflow that reaches people has to apply it. At a terminal you're asked (`--yes` skips the question there). Without a terminal, including from an agent or a script, nothing is saved: `--yes` is refused (exit 2) and without it the command prints the command to run and exits 1.
- The list is saved to `clients/acme/suppression/<name>.csv`, with the code node it becomes (`<name>.py`) beside it. The folder is gitignored: it's client data.
- Up to 10,000 entries per list. A code node has a 1-second limit; past that, split the list.

The generated node is plain set membership, no network (shortened here):

```python
# [GREENWARE] suppress: customers · 7 domains from suppression-customers.csv
# Generated by `gw client suppression`. Change the list there, then rebuild; never edit this node by hand.
SUPPRESSED = frozenset(["brightpath-freight.example","copperline-health.example", …])

def handler(context):
    own, why = _domain(context.get_input("domain"))
    mail, bad = _email(context.get_input("email"))
    work = mail.split("@")[-1]
    on = [x for x in (own, work) if x in SUPPRESSED]
    if on:
        return {"clear": False, "suppressed": True, "reason": "on the list", "key": on[0]}
    …
```

It looks up the company's own domain, the domain of a work email, or both. Only a row it is `clear` for goes on. One with neither, or with something that isn't one domain or email, is stopped as well, and `reason` says so (`no domain or work email`, `not one readable domain or work email`). So is one with only a personal address such as `gmail.com`.

It matches the normalized domain exactly, so `eu.brightpath-freight.example` does not match `brightpath-freight.example`. If subdomains matter, add them to the list too. Don't ask for a step that shortens each address to a main domain: it can merge two companies that share an ending, such as `acme.asso.fr` and `other.asso.fr`.

**Holdouts** come from a CRM export:

```bash
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
gw client gold acme known_bad  --csv ~/.greenware/app/examples/csv/gold-known-bad.csv
```

Contact fields are dropped: `owner_email` in the sample doesn't reach `gold/closed_won.jsonl` unless you pass `--keep-contact`.

## What Clarify asks

On a practice run, the same questions as the Audiences version (hard ICP filters, competitor variant), with the closed-won definition and approver answered from the client's files. See [Closed-won lookalikes](01-closed-won-lookalikes.md#what-clarify-asks-and-good-answers).

A real Clarify asks more, because the CSV replaces things Audiences would have told it: which columns the closed-won export has, what to suppress against, how AEs receive candidates (one export filterable by AE, or a CRM task each), who owns a lookalike, which personas, and whether the play stops at AE review. Save the suppression lists before the idea and Clarify can name them instead of asking.

## The plan waits for missing lists

If the plan needs a suppression list the client hasn't saved, Plan stops and `gw status` names the exact command. It doesn't retry or guess:

```text
PLAY         STAGES        STATUS
acme/csv-01  ✓✓✓✓?·······  waiting on you · The plan needs 1 suppression list acme hasn't saved

next: gw client suppression acme customers --csv <file>   # save the suppression list it needs
```

Save the list and the play moves on to Gate A by itself, with no replan:

```text
✓ Saved acme "customers" (7 domains) → clients/acme/suppression/customers.csv
  acme/csv-01  ready for Gate A · next: gw show acme/csv-01
```

So the fast path is to save the lists before the idea, as in the setup above.

## What Gate A should show

The plan's `## Audiences` table names a role and origin for every list:

| Role | Audience | Origin | Expected count |
|---|---|---|---|
| source | Closed-won accounts, last 45 days (CRM export) | csv: uploaded weekly with `triggers csv run` | ~40 seeds |
| suppression | `suppression/customers` | list: from gw client suppression | as saved |
| output | [GREENWARE] result | export: deliverables/results.csv | ~25 per seed |

And the function it would normally reuse is marked as not used, with the reason:

> suppression_check (`t_suppress`): not used. It reads the customer segment, which this plan can't query; the factory's customers list replaces it.

Check that node 4 is the suppression node, "the handler from suppression/customers.py, verbatim", and that it sits before the first paid node. The `competitors` list has its own node right after it (12 in the list of primitives), and the rule in node 5 lets a company on only when both clear it.

## The commands, in order

<!-- walkthrough: no-audiences-recipe -->

```bash
gw client refresh acme
gw client suppression acme customers --csv ~/.greenware/app/examples/csv/suppression-customers.csv --yes
gw client suppression acme competitors --csv ~/.greenware/app/examples/csv/suppression-competitors.csv --yes
gw client suppression acme dnc --csv ~/.greenware/app/examples/csv/suppression-dnc-emails.csv --yes
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
gw idea acme 'lookalikes off a CSV of last quarter'\''s closed-won, routed to AEs; we don'\''t have Audiences on our plan' --id csv-01
gw answer acme/csv-01 --defaults
gw show acme/csv-01
gw approve acme/csv-01 --gate A --without-list dnc
gw show acme/csv-01                       # the Gate B review; the approval covers what you read here
gw approve acme/csv-01 --gate B --accept-unverified 'Accepted without confirmation on real records: A2, A3' --ack-no-standards
```

The CSVs above are the sample files; use your own exports for a real client. Then look at the two flags at the end of the Gate B line:

- `--accept-unverified` names two checks: A2, because six sample wins are too few to test against, and A3, which passed only on the sample file, and Greenware can't show that a file like that is the client's own. With your own holdout, use the command `gw show` prints: it leaves out what your data confirms, so read each check it still names first.
- `--ack-no-standards` says you know this client has no standing rules yet (who counts as a customer, who never to contact), so nothing checked the workflow against any; Gate B refuses without it until you set some.

Each week, after you run the CSV trigger in Clay, pull the results:

```bash
gw export acme/csv-01                         # → plays/acme/csv-01/deliverables/results.csv
```

**Running the CSV each week is your step, in Clay.** `gw clay workflows triggers csv run` is a spend-class command, and `gw clay` lets people run reads and save `[GREENWARE]` audiences only. `gw` refuses it with `stage_permission_denied` (exit 77). Upload the week's export to the published workflow's CSV trigger in the Clay app. [`closed-won-seeds.csv`](https://github.com/orchidautomation/greenware/blob/main/examples/csv/closed-won-seeds.csv) shows the shape: one row per seed, with its domain and owner AE. Two things to know about CSV runs: a run executes the **current draft**, and it is not idempotent, so check the runs list before you rerun after a timeout.

`gw export` reads the runs back through Clay's run export: one row per completed live run, and one column per field of the `[GREENWARE] result` node's output. An account on an opt-out list never gets to that node, so it has no row. `--status` picks which runs (default `completed`). Test runs are left out. A practice run on simulated Clay has nothing but tests, so look at those with `gw export acme/csv-01 --test-runs`, which marks them in a column `greenware_test_run` of `results-with-tests.csv`.

## Cost levers

The same as the Audiences version, plus one: the suppression code nodes cost nothing per record, so every list you add is free exclusion before the first paid step.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| `Not saved: a person confirms each suppression list …` | A script or agent imported a list without a terminal | Run the printed command in your own terminal, check the count and examples it shows, and answer yes |
| `… has no domain or email column` | The header isn't one Greenware recognizes | `--column "<header>"` |
| `… more than a code node should hold (10000)` | The list is too big for one node | Split it into two lists |
| The plan waits on a list you thought you saved | The name differs (`customer` vs `customers`) | Save it under the exact name the message prints |
| `gw export`: no `[GREENWARE] result` node | The play writes its results elsewhere (an Audiences play) | Read `deliverables/README.md` |
| Duplicate columns in the CSV collapse | Clay keeps the last column of a duplicated header | Dedupe headers in the export |
