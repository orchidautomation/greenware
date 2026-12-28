# Blueprint: product-usage PQL and expansion routing (`pql-expansion`)

**Job:** watch first-party product signals (pacing, seats, activation milestones), run automated nudges for low-ACV accounts, and promote high-potential accounts to a seller with the full usage story.

**Matches ideas like:** "PQL routing", "product-qualified leads", "product usage → AE", "trial conversion", "seats added", "plan pacing over 80%", "expansion signals", "churn risk from usage", "activation milestones missed", "personal-email signups to work email", "hybrid PLG/SLG handoff".

**Not this blueprint:** form fills and demo requests with no usage data (`inbound-routing`); a periodic fit × engagement tier across the TAM (`scoring`).

## Trigger and source
- Default: `audience_scheduled` daily over usage-threshold segments (warehouse → Audiences).
- Other sources: a `webhook` from the product or warehouse on an event.
- Needs a usage table joined to accounts, plus ACV or PCV fields. Usage plus a renewal date for existing customers → the CSM branch.
- No-Audiences path: source `webhook: payload` from the product or warehouse (one account event per POST), or `csv: daily usage export` on a `schedule:`; suppression `list: suppression/abuse-flagged` and `list: suppression/open-opps`; output `export: deliverables/results.csv` with motion, signal type, route and the usage story per account. Nudges and seller alerts still go through connected Slack, CRM or messaging actions after Gate B.

## Node graph (reference)
1. Trigger: usage segment or product event.
2. Code: classify the motion by ACV or PCV (pure PLG below the threshold / hybrid / SLG) and the signal type (pacing at 80% two months running, seats added, milestone missed by day 2, personal-email signup).
3. Conditional: personal-email signup → `person_resolve` to recover the work email and company; **default route** → continue.
4. `crm_account_match` (owner, opp status) + `icp_fit_score`.
5. Code: abuse and fraud sanity check (the usage pattern looks like a real business).
6. Conditional (rules): PLG → Message node (nudge email, or in-app via a webhook out); hybrid with a PCV gap at threshold → `route_owner` → Slack with the usage story + enroll in the PQL sequence or a rep task; churn risk → CSM task; **default route** → record and end.
7. Stamp the shared status; keep the motion and explanation in the run output.

```mermaid
flowchart LR
  T[Usage segment / product event] --> M[Code: motion + signal type]
  M --> PE{Personal email signup?}
  PE -- yes --> PR[person_resolve] --> CM
  PE -- default --> CM[CRM match + fit]
  CM --> SA[Code: abuse sanity check]
  SA --> R{Route}
  R -- PLG --> NU[Message: nudge / in-app webhook]
  R -- hybrid PQL --> RO[route_owner] --> SL[Slack usage story + enroll or rep task]
  R -- churn risk --> CS[CSM task]
  R -- default --> W[Record + end]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Usage events and thresholds.
2. The ACV line where a seller pays for themselves.
3. PCV source.
4. Activation milestones.
5. Abuse heuristics.
6. In-app messaging endpoint.
7. Owner rules for self-serve accounts.
8. CSM routing, and whether renewal dates are available.

## Gates
- The abuse check before any credit grant or seller handoff.
- QA before the PQL enroll.
- Consent for in-app or outbound writes.

## Cost levers
- Mostly code and lookups.
- Enrichment only for personal-email recovery and missing fit fields.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before the PQL enroll and any nudge by email. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before the PQL enroll and any nudge by email. A customer on any of them is an expansion, never new business; leave the company out if any has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** the abuse check sits upstream of every seller handoff, enroll and nudge.
- **A2 (holdout, temporal backtest):** PQL precision at least 40% (PQLs that reach an opp within 60 days).
- **A3 (holdout):** zero abuse accounts promoted in a 20-case review.
- **A4 (judgment):** nudge click-through tracked against a 10% no-nudge control group.
- **A5 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A6 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, is never enrolled as new business.

## Reusable functions
`crm_account_match`, `icp_fit_score`, `person_resolve`, `route_owner`, `qa_send_gate`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B16).
