# Blueprint: website visitor → outreach (`web-intent`)

**Job:** turn de-anonymized company visits into action: alert the owner for known accounts, run a fit-gated persona outreach for unknown ICP accounts, and send returning closed-lost accounts back to their original rep.

**Matches ideas like:** "website visitors to outbound", "who's visiting our pricing page", "de-anonymize site traffic", "alert the AE when a target account hits the site", "RB2B / Warmly / web intent to Clay", "site traffic to pipeline", "competitor users on our comparison page".

**Not this blueprint:** re-engaging closed-lost accounts when the only trigger is their revisit (`closed-lost`); events outside our own site (`signal-outbound`).

## Trigger and source
- Web Intent (`WebsiteVisitorTracking`) is **app-only**: the CLI cannot create or read it. A person sets up the tracker and the signal in the app, with consent-gated cookies. Visits are company-level only.
- Default: `audience_scheduled` daily over a "web heat at threshold, last 30 days" segment, which collapses repeat visits.
- Other sources: a `webhook` per visit from a third-party visitor tool.
- No-Audiences path: source `webhook: payload` from the visitor tool (one company visit per POST) or `csv: daily visitor export`; suppression `list: suppression/customers` and `list: suppression/open-opps`, and the 30-day dedupe kept in the run (or `list: suppression/recently-alerted`); output `export: deliverables/results.csv` with route, behavior score and the draft. Known-account alerts still go to Slack or the CRM after Gate B.

## Node graph (reference)
1. Trigger: daily heat segment, or a visit webhook.
2. Code: page-weighted behavior score (pricing +20, demo +15, case study +10, docs +5, careers −5; sessions and return visits) and a per-account 30-day dedupe.
3. `crm_account_match`.
4. Conditional (rules), first match wins: customer → CSM or AM Slack alert, end; closed-lost 6–18 months → Claygent page summary + Slack to the original rep, end; owned prospect → owner Slack alert, end; **default route** (unknown) → continue.
5. `resolve_company` → `icp_fit_score`. Conditional: fit at threshold → continue; **default route** → record and end.
6. `find_contacts_by_persona` (the visitor is unknown, so target the persona) → `suppression_check` → `email_waterfall`.
7. Conditional: competitor tech detected AND a comparison or migration page viewed → competitive variant; **default route** → standard variant.
8. `draft_message`: reference the topic, never "I saw you on our site". QA gate → enroll. Stamp the shared ledger.

```mermaid
flowchart LR
  T[Daily web-heat segment / visit webhook] --> B[Code: behavior score + 30d dedupe]
  B --> CM[crm_account_match]
  CM --> K{Known?}
  K -- customer --> A1[Slack: CSM/AM]
  K -- closed-lost --> A2[Claygent page summary] --> A3[Slack: original rep]
  K -- owned prospect --> A4[Slack: owner]
  K -- default --> RC[resolve_company + fit] --> FG{Fit?}
  FG -- default --> W0[Record + end]
  FG -- yes --> FC[Contacts + suppression + email] --> V{Competitor and comparison page?}
  V -- yes --> M1[Competitive draft]
  V -- default --> M2[Standard draft]
  M1 --> QA[QA gate] --> EN[Enroll]
  M2 --> QA
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Is the tracker installed, and on which provider waterfall (or which third-party tool)?
2. Cookie consent behavior and EU coverage policy.
3. Page weights, and the intent pages that matter.
4. Heat threshold and window.
5. Handling per known-account status (customer, closed-lost, owned prospect).
6. Personas for unknown accounts.
7. May outreach mention the visit? (Default: no.)

## Gates
- Tracking consent is client-owned and a prerequisite.
- Known-account branches never sequence.
- Fit gate before contact finding; suppression before the email waterfall; QA before enroll.

## Cost levers
- Web Intent charges per unique IP resolved per 30 days across the provider waterfall.
- Use the scheduled heat segment, not per-visit runs, to collapse repeat visits.
- Contact finding only for unknown accounts that pass fit.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting, after the email waterfall. When the record has an email of its own, check that one too, before the search. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any paid step. A customer on any of them goes to the customer branch, and an open deal on any of them to its owner; neither is enrolled, and nobody is when any is on the do-not-contact list. No record means an unknown company, which goes on to the fit step. A personal email domain or a shared site never decides an owner. If a lookup fails or can't tell, record it with the reason and enroll nobody (`09-same-company.md`, "Where the company comes to you").

## Contract (starting assertions)
- **A1 (deterministic):** known accounts (customer, closed-lost, owned) never reach an enroll node.
- **A2 (holdout):** at least 90% of a 20-account known-customer sample routes to the customer branch.
- **A3 (deterministic):** no paid contact finding upstream of the fit gate.
- **A4 (judgment):** zero visit references in 20 sampled drafts.
- **A5 (judgment):** over 2 weeks, at most 10 alerts per rep per week, and at least 70% rated "worth a look".
- **A6 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A7 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, never reaches an enroll node, and goes where a customer or an open deal goes.

## Reusable functions
`resolve_company`, `crm_account_match`, `suppression_check`, `icp_fit_score`, `engagement_score`, `find_contacts_by_persona`, `email_waterfall`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B04).
