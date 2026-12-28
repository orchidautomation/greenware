# Blueprint: inbound lead enrichment and routing (`inbound-routing`)

**Job:** turn each form fill or signup into a resolved, scored and owned lead within minutes, and give every lead a next step, the disqualified ones included.

**Matches ideas like:** "route demo requests", "demo request to the right AE", "form fill enrichment", "inbound qualification", "speed to lead", "enrich signups and assign to reps", "Typeform/HubSpot form → right AE", "route to rep", "MQL routing", "round robin inbound", "handle personal Gmail signups", "score inbound and send to Salesforce".

**Not this blueprint:** signups judged on product usage (`pql-expansion`); a periodic re-score of the whole account base (`scoring`); replies to outbound (`reply-handling`).

## Trigger and source
- Default: a `webhook` from the form, website, warehouse or CRM workflow (Clay's recommended default for inbound). The sender posts one object per lead with at least an email (ideally name, company and form answers) and sends `X-Clay-Webhook-Idempotency-Key` on retries.
- Other sources: `audience_segment` on entry to a "new inbound" segment when leads already land in Audiences.
- No-Audiences path: source `webhook: payload` (one lead per POST) or `csv: form export` for a backfill; suppression `list: suppression/customers`, `list: suppression/open-opps` and `list: suppression/dnc`; output `export: deliverables/results.csv` with tier, owner and route per lead. A connected CRM, Slack or sequencer action can still receive the routed lead after Gate B.

## Node graph (reference)
1. Trigger: webhook (one run per lead).
2. Code: normalize email and domain, flag personal-domain addresses, parse the form answers into fields.
3. Conditional (rules): personal email → `person_resolve` (name + company → LinkedIn → work email); **default route** → continue.
4. `resolve_company` (domain → LinkedIn company id and firmographics, filling gaps only).
5. `crm_account_match` (existing account, owner, customer or open-opp status).
6. Conditional (rules): existing customer or open opp → owner branch (CRM update + Slack or rep task to the incumbent owner), then stop. No sequence.
7. `suppression_check` (DNC, competitor, student or job-seeker, restricted country).
8. `icp_fit_score` plus `persona_classify` (Classify, not Claygent).
9. Code: tier from fit × form intent (demo request > pricing contact > content download).
10. Conditional (rules): T1 / T2 / **default route** DQ.
11. T1: `route_owner` → CRM upsert keyed on record id → Slack alert or same-day `call` rep task → QA gate → enroll.
12. T2: QA gate → enroll in the marketing or SDR sequence.
13. DQ: CRM tag plus a self-serve or recorded-demo nurture. Never silence.
14. Stamp the shared ledger (`05-field-lessons.md` P1); the routing decision and owner go in the run output or the assigned CRM task.

```mermaid
flowchart LR
  T[Webhook: form fill] --> N[Code: normalize + flags]
  N --> P{Personal email?}
  P -- yes --> PR[person_resolve]
  P -- default --> RC[resolve_company]
  PR --> RC
  RC --> CM[crm_account_match]
  CM --> EX{Customer or open opp?}
  EX -- yes --> OWN[CRM update + alert owner]
  EX -- default --> SUP[suppression_check]
  SUP --> SC[Fit + persona + code tier]
  SC --> TR{Tier}
  TR -- T1 --> RO[route_owner] --> AL[CRM owner + Slack / rep task] --> QA1[QA gate] --> E1[Enroll T1]
  TR -- T2 --> QA2[QA gate] --> E2[Enroll T2]
  TR -- default DQ --> DQ[CRM tag + nurture]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Form tool, and a sample payload.
2. CRM and connected account; should Clay ever create new CRM records?
3. Existing scoring model (reuse it) or none (build one in a code node)? Tier thresholds.
4. Routing rule order: existing owner → territory or segment → weighted round-robin. Rep roster with capacity weights and Clay user ids.
5. T1 notification channel (Slack, CRM task or email) and the SLA target.
6. Sequencer (Clay or external) and the sequence per tier.
7. DQ handling: nurture, CRM tag, or both.
8. Language or market branches.

## Gates
- Owner and customer checks run before any sequence.
- Suppression runs before the fit and persona enrichment that costs credits.
- QA gate before every enroll. Consent before the first live CRM write and the first enroll. No write outside Clay before Gate B.

## Cost levers
- Fill gaps only (conditional on an empty field).
- Reuse one company enrichment for several fills from the same domain (look it up first).
- Phone lookups only for T1.
- Classify, not Claygent, for persona.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any sequence or draft. Someone who asked for a demo still goes to the owner. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before routing. If any of them is a customer or has an open deal, the lead goes to that record's owner; if any is on the do-not-contact list, nobody is enrolled. No record means a new company, which goes on to the fit and tier steps. A personal email domain or a shared site never decides an owner. If a lookup fails or can't tell, a person gets the lead with the reason, and nobody is enrolled (`09-same-company.md`, "Where the company comes to you").

## Contract (starting assertions)
- **A1 (deterministic):** suppression and the customer/open-opp check run before any paid enrichment beyond key resolution.
- **A2 (deterministic):** every lead ends on exactly one route (owner, T1, T2, DQ, or a person when a lookup fails or can't tell); no lead is dropped, also when no record has its website.
- **A3 (holdout):** routing matches the ops rule table on 50 historical leads: 100% for existing-owner cases and at least 95% overall.
- **A4 (holdout):** T1 precision at least 60% (T1s that became SQLs in history), including 10 personal-email cases.
- **A5 (deterministic):** no enroll or CRM create without the QA gate upstream on every path.
- **A6 (judgment):** p95 trigger-to-routed time under 5 minutes over 50 test fills.
- **A7 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A8 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, goes to that record's owner, or nobody when it is on the do-not-contact list, and is never enrolled. A lead from a personal email domain goes to no owner because of a record with that domain.

## Reusable functions
`resolve_company`, `crm_account_match`, `suppression_check`, `icp_fit_score`, `persona_classify`, `person_resolve`, `route_owner`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B01).
