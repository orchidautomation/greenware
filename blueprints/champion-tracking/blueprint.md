# Blueprint: champion and job-change tracking (`champion-tracking`)

**Job:** when a champion or senior user leaves a paying customer and lands at an ICP prospect, confirm the move, qualify the new account, draft honest persona-aware outreach, and put it in the owner's queue within days. Optionally, flag the churn risk at the old account.

**Matches ideas like:** "track champions who change jobs", "champion job change alerts", "alumni play", "paid alumni", "follow our users to their new company", "past users / buyers at new company", "we followed them when they moved", "contact left the customer, who replaced them".

**Not this blueprint:** "contact left, who replaced them" learned from a reply (`reply-handling`); employer changes found during a CRM refresh (`crm-hygiene`); account-level events such as hiring or funding (`signal-outbound`).

## Trigger and source
- Default: an `audience_signal` with `JobChange` on `CONTACT`, watching a "Champions" segment (closed-won contact roles, power users, NPS promoters; at least 2 signals each). Every watched record needs a valid LinkedIn URL, or it is silently not monitored. Default event filter: confidence ≥ 90. Outreach keys on the event's created date, not the LinkedIn start month.
- Field-proven variant (`05-field-lessons.md`): a scheduled segment of departed champions, with discovery (person enrichment, then a role-start-date read) first. Only about 1 in 20 people pass account suppression. Ship it with the hold/release pattern: kill switch off, a held-list audience, held rows released by a second trigger added at switch-on. Suppress across every account sharing the new company's domain or LinkedIn. Budget about 22 credits per person, worst case.
- No-Audiences path: source `csv: champion list` (one row per champion with LinkedIn URL and usage tier) run on `schedule:` weekly with a provider action that reports current employer, or `webhook: payload` from a job-change provider; suppression `list: suppression/customers`, `list: suppression/open-opps` and `list: suppression/in-sequence`; output `export: deliverables/results.csv` with the move, the new account's fit, owner and draft. There is no paused hold audience without Audiences: the held rows are the export, and a person releases them.

## Node graph (reference)
1. Trigger: JobChange event (or the scheduled departed-champions segment).
2. Code: sanity checks (new company differs from the old; drop board, advisor and same-company promotions) and a dedupe key of person + new company, keeping the latest.
3. `resolve_company` on the new employer → `crm_account_match`.
4. Conditional (rules): the new account is a customer, an enterprise account with its own motion, an agency, VC or school, or excluded → record the skip and reason, end; **default route** → continue.
5. `icp_fit_score`. Conditional on fit.
6. Classify persona (sales / ops / marketing / exec / unknown); unknown → end.
7. Code: usage tier at the old account (regular / product user / power user), which limits what the copy may claim.
8. `route_owner`. Conditional: no owner or no booking link → end (skip, never guess).
9. Code: cooldowns (already in an active sequence, or the account was touched by this play in the last 30 days → end).
10. Claygent: what similar companies do with the product (use cases for the new account).
11. `draft_message` with per-tier copy rules: never imply personal use for "regular"; never criticize either company; close with a calendar link.
12. QA gate → enroll in the owner's sequence, or a rep task. CRM note on the account ("why this outreach").
13. Optional side branch: churn-risk flag to the old account's CSM, with a replacement search (`find_contacts_by_persona` on the old domain, excluding the departed title).

```mermaid
flowchart LR
  T[Signal: JobChange on Champions] --> S[Code: sanity + dedupe]
  S --> RC[resolve_company + CRM match]
  RC --> X{Excluded account type?}
  X -- yes --> W0[Record skip + reason]
  X -- default --> FIT[Fit] --> P[Classify persona]
  P --> U[Code: usage tier] --> RO[route_owner]
  RO --> CD{Owner and no cooldown?}
  CD -- default --> W0
  CD -- yes --> LA[Claygent: use cases] --> DR[Tiered draft] --> QA[QA gate]
  QA --> EN[Enroll owner sequence / rep task]
  S -. optional .-> OLD[Old account: CSM alert + replacement search]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Champion definition and its source fields.
2. "Paid prior" definition: invoiced, or trial too?
3. Seniority floor and excluded functions.
4. Excluded new-account types.
5. Should the workflow ever create CRM contacts? (Clay's own play never does.)
6. Usage-tier source, and what copy may claim about prior use.
7. Sequence and owner logic; cooldown length.
8. Is the old-account churn branch wanted?

## Gates
- Dedupe and exclusions before fit enrichment.
- Owner and cooldown checks before drafting; QA before enroll.
- Consent before CRM notes and any contact creation. Signals are never created by Build: Plan lists the exact create in `prereqs.json` `signals`, and after Gate A the engine creates it paused (or a person runs `gw action … signals create`); resuming it stays a person's.

## Cost levers
- `JobChange` charges per record checked × cadence: keep the champion segment tight (2-signal minimum) and drop rows without a LinkedIn URL.
- The Claygent runs only after every check passes.
- Expect low volume (Clay sees about one enrollment a day for one persona).
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting. The champion's new email comes from a lookup, so check it after that step, and the one on their record too. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, for the new employer, once it is known and before drafting. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** exclusions, suppression and the cooldown run before fit enrichment and the Claygent.
- **A2 (holdout):** sanity and exclusion precision at least 95% on 30 skipped and 30 passed moves from a 60-day replay (dry run, no enroll).
- **A3 (deterministic):** zero duplicate person × account enrollments.
- **A4 (judgment):** 100% of drafts obey the usage-tier claim rule.
- **A5 (holdout):** LinkedIn URL coverage on the champion list at least 90% before go-live.
- **A6 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A7 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft, message or enrollment when it is the champion's new employer.

## Reusable functions
`resolve_company`, `crm_account_match`, `icp_fit_score`, `persona_classify`, `find_contacts_by_persona`, `route_owner`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B05) and `05-field-lessons.md` (field-proven variant).
