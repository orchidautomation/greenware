# Blueprint: TAM build via Search (`tam-build`)

**Job:** turn an ICP definition into a living, scored account universe that refreshes as new companies match, fanning out to contacts only for the top tier.

**Matches ideas like:** "build our TAM", "total addressable market", "market map", "account universe for territory planning", "find all companies that…", "ICP list", "source accounts continuously", "list of companies in <geo> with <n> engineers", "tiered TAM, enterprise first".

**Not this blueprint:** sourcing seeded by recent winners (`lookalikes`); re-scoring accounts already in the CRM (`scoring`); a list wanted once ("find me 20 Series B fintechs" is a one-off search, not a workflow).

## Trigger and source
- Default: a Find leads trigger (`action_source_scheduled`) running a Clay Search that combines company, people and job criteria; one run per company. It runs the **published** version only.
- Other sources: save the search as an Audience and use `audience_segment` on entry.
- Run small first (200–500 records), then raise the limit. The run limit is set explicitly, never inferred from an estimate.
- No-Audiences path: source `search: <the ICP query>` (Find leads, where enabled) or `csv: search export`; suppression `list: suppression/customers` and `list: suppression/open-opps` (and `list: suppression/existing-accounts` when the CRM already holds part of the market); output `export: deliverables/results.csv` with segment, fit, tier and reasons per account (contacts for T1 in the same export or a second one). Keep the search-sourced row on its `search:` origin; never relabel it.

## Node graph (reference)
1. Trigger: Find leads (one run per company).
2. Code: normalize the domain and build the key.
3. Look up / `crm_account_match`: skip existing customers; keep a CRM-status tag.
4. Code: hard ICP rules on the search fields (no paid data).
5. Conditional: passes hard rules → continue; **default route** → record `tam_excluded` with the reason.
6. Conditional: a fit-critical field missing (for example department headcount) → targeted enrichment; **default route** → skip.
7. Classify: segment (SMB / Mid / Enterprise, or a vertical bucket), using Clay's industry mapping where it applies.
8. `icp_fit_score` → code tier.
9. Record the account: segment, fit, tier, reasons, `sourced_by=tam_v1`.
10. Conditional: T1 → `find_contacts_by_persona` (cap 3) → record contacts. The email waterfall is deferred to activation plays.

```mermaid
flowchart LR
  T[Find leads: Clay Search] --> N[Code: normalize key]
  N --> CM[CRM match / lookup]
  CM --> HR[Code: hard ICP rules]
  HR --> P{Pass?}
  P -- default --> WX[Record excluded + reason]
  P -- yes --> GAP{Fit field missing?}
  GAP -- yes --> EN[Targeted enrichment] --> SEG
  GAP -- default --> SEG[Classify segment]
  SEG --> FIT[Fit + tier] --> WA[Record account]
  WA --> T1{T1?}
  T1 -- yes --> FC[Contacts, max 3] --> WC[Record contacts]
  T1 -- default --> E[End]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. ICP in terms of pain: who feels it daily, who owns budget, who is looking now.
2. Best 20 versus worst 20 customers.
3. Geographies and segments, and their priority order (for a tiered build).
4. Hard exclusions.
5. The search criteria as one query.
6. Target volume and refresh cadence.
7. Fan-out policy: which tiers get contacts, and how many.
8. What already exists in the CRM, and territory fields.

## Gates
- Dedupe against the CRM (and Audiences, when present) before any paid enrichment.
- Contacts only for T1; no email lookup in this play.
- An explicit run limit; the first run is small.

## Cost levers
- Push filters into the search: one precise query costs far less than enrich-then-filter (Clay reports about 98% less).
- Fill-gap enrichment only for fit-critical fields.
- Defer emails to activation plays.

## Contract (starting assertions)
- **A1 (deterministic):** the CRM match and hard ICP rules run before any paid enrichment.
- **A2 (holdout):** at least 90% of current customers that fit the stated ICP appear in the search results (recall against the customer list).
- **A3 (judgment):** at least 80% rated "real ICP" in a blind 50-account review.
- **A4 (deterministic):** zero duplicate domains in the output; every account has a tier and reasons.
- **A5 (deterministic):** contacts appear only for T1 accounts, at most 3 each.

## Reusable functions
`resolve_company`, `crm_account_match`, `icp_fit_score`, `persona_classify`, `find_contacts_by_persona`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B09).
