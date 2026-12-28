# Blueprint: closed-won lookalikes (`lookalikes`)

**Job:** on a schedule, take recent closed-won accounts, find similar companies (optionally the won accounts' competitors), filter them on ICP, surface decision-makers, and let the owning AE approve or deny each one before any outreach.

**Matches ideas like:** "lookalikes off closed-won", "find more companies like our best customers", "similar to our best customers", "clone wins", "clone our last 45 days of wins", "last N days of wins", "similar accounts to recent deals, routed to AEs", "competitors of our customers", "expand from wins".

**Not this blueprint:** whole-market sourcing with no winning seeds (`tam-build`); a one-time "find 50 companies like X" (that's a one-off search); scoring existing accounts (`scoring`).

## Trigger and source
- Default: a weekly `audience_scheduled` trigger over a segment "closed-won in the last N days" (N = 45 by default), with batch processing on. This needs CRM opportunities in Audiences with close date and owner.
- Other sources: a `manual` trigger fed by a CSV of closed-won accounts, or `action_source_scheduled` (a scheduled Find leads search). A plain `scheduled` trigger holds no test dataset, so keep a segment, `manual`, `csv_upload` or `webhook` entry point beside it. Verify what the workspace supports (`gw clay workflows triggers --help`, Audiences segments).
- No-Audiences path: source `csv: closed-won export (last N days)` or `webhook: payload.seeds` from the CRM; suppression `list: suppression/customers` and `list: suppression/open-opps` (or `webhook: payload.suppress` when the CRM sends them with the seeds); output `export: deliverables/results.csv` holding each candidate's review card and decision. The AE approval then happens outside Clay (task, Slack, or the reviewed export), so the approval re-entry trigger is a second CSV or webhook of approved domains.

## Node graph (reference)
1. Trigger: segment schedule, "Closed-won last N days".
2. Similarity: the catalog's `find-company-lookalikes-v2` action, or Clay Search lookalikes. Optional Claygent "top 5 direct competitors of {company}" (competitor variant). Cap candidates per seed (default 25).
3. Code: union, dedupe on domain, drop the seed and accounts already surfaced (look up earlier receipts in run history or the approved CRM task).
4. Per candidate: resolve the company (domain → LinkedIn company id), match against CRM accounts, then the **suppression check**: customers, open opportunities, accounts owned by other reps, partners, competitors.
5. Per candidate: hard ICP filters in rules first (geography, headcount band, business model), then a fit score. Use a formula or code; use Claygent only for the judgment calls, with fixed labels.
6. Conditional: fit ≥ threshold → continue; **default route** → stamp the shared ledger with `<play>:skipped:below_fit` and the run receipt, and the play's own status with `skipped:below_fit`.
7. Per qualified account: find contacts by persona (buying committee, at most 3 per account).
8. Code: assemble a review card (seed account, similarity reason, fit reasons, contacts).
9. Stamp the ledger (field lessons P1): the play's own `[GREENWARE] <play-id>: Status = held:pending_ae_review` (the review audience filters on it), plus the shared `[GREENWARE] Play Status = <play>:held:pending_ae_review` receipt. Put the review card and AE assignment in the task or Slack destination, not in new record fields. Test runs emit the same decision in run outputs only.
10. Rep task or Slack message to the seed's AE: approve or deny.
11. Approval re-entry: a second trigger on segment "Lookalike approved" (the same workflow if the workspace allows multiple triggers; otherwise a second workflow, agreed at Gate A). Then email waterfall → draft message → QA gate → enroll or AE task. **Rep tasks don't pause a run; this is why the re-entry trigger exists.**

```mermaid
flowchart LR
  T[Schedule: closed-won last 45d] --> S[Similar companies / competitor Claygent]
  S --> D[Code: union + dedupe]
  D --> SUP[Resolve + CRM match + suppression]
  SUP --> FIT[Hard filters + fit score]
  FIT --> F{"Fit at or above threshold?"}
  F -- default --> X[Write to Audiences: rejected + reason]
  F -- yes --> C[Contacts by persona]
  C --> CARD[Code: review card]
  CARD --> WA[Write to Audiences: pending_ae_review]
  WA --> AE[Rep task / Slack to seed AE]
  T2[Trigger: approved segment] --> EW[Email waterfall] --> MSG[Draft message] --> QA[QA gate] --> EN[Enroll or AE task]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Lookback window (default 45 days) and cadence (default weekly).
2. Which opportunity fields mark closed-won, and is there a minimum deal size?
3. Similarity basis (industry, size, tech stack, business model), and is the competitor variant on or off?
4. Hard ICP filters (geography, headcount band, business model).
5. Exclusions: customer list, open opps, owned-account policy, partners, competitors.
6. Personas and the per-account cap.
7. Who approves: the seed's AE, or the owner of the candidate's territory?
8. Can a customer's name appear in copy ("companies like {seed}")?

## Gates
- Dedupe against Audiences and the CRM **before** fit scoring; suppression **before** any paid enrichment.
- Contacts only after fit passes.
- No email lookup, draft or send before AE approval. No write outside Clay before Gate B.

## Cost levers
- Cap the similarity fan-out (N per seed).
- Use search filters before enriching: one precise search costs far less than enrich-then-filter.
- Defer the email waterfall until after approval.
- Run the competitor Claygent only when the variant is on.
- Use the client's own provider keys where it has them.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any draft or send, after the step that finds the contact's email. When the record has an email of its own, check that one too, before the search. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any paid step or handoff. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** suppression runs before any paid enrichment node.
- **A2 (holdout, temporal backtest):** seed with closed-won from 46–135 days ago; at least 60% of the closed-won accounts from the last 45 days that pass hard ICP filters rank in the top 20% of candidates. Report recall with sample size and a lower bound.
- **A3 (deterministic):** zero existing customers or open opportunities surface (leak test against a CRM export).
- **A4 (holdout):** persona precision ≥ 80% on 30 sampled contacts against `gold/good_contacts.csv`, or a blind human review.
- **A5 (deterministic):** no CRM write, enrollment or send happens without an approval branch.
- **A6 (judgment):** AE blind review: ≥ 60% of 20 surfaced accounts rated "would work".
- **A7 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A8 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, is left out.

## Reusable functions
`resolve_company`, `crm_account_match`, `suppression_check`, `icp_fit_score`, `find_contacts_by_persona`, `email_waterfall`, `draft_message`, `qa_gate`. These are candidates for `gw clay workflows groups publish-as-function` once proven.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B02) and `04-factory-method.md` (temporal backtest).
