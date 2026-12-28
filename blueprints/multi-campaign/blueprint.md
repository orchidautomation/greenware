# Blueprint: multi-campaign outbound from one workflow (`multi-campaign`)

**Job:** take one broad list, verify and enrich it once, sort each prospect into exactly one of N campaign buckets (vertical buckets plus catch-alls), and enroll each bucket in its own sequence with copy written for that segment.

**Matches ideas like:** "one list many sequences", "multiple campaigns from one table", "segment the list into buckets", "per-industry sequences", "route by industry to different campaigns", "6 campaigns from one workflow", "vertical-specific messaging", "catch-all campaign".

**Not this blueprint:** routing inbound leads (`inbound-routing`); a single campaign triggered by a buying signal (`signal-outbound`).

## Trigger and source
- Default: `csv_upload` (one run per row; refill by uploading a new CSV).
- Other sources: `audience_segment`, or Find leads.
- Each record needs a name and email, or a name and domain.
- No-Audiences path: source `csv: prospect list` (the default anyway) or `search: <list query>`; suppression `list: suppression/customers`, `list: suppression/open-opps` and `list: suppression/in-sequence` for the cross-campaign cooldown; output `export: deliverables/results.csv` with bucket, route and enroll result per prospect.

## Node graph (reference)
1. Trigger: CSV row, segment entry or search result.
2. `crm_account_match` + `suppression_check` first (cheap), plus a cross-campaign cooldown.
3. `email_waterfall` (fill only if missing) with verification. Conditional: deliverable → continue; **default route** → end.
4. `resolve_company` (description, industry, headcount).
5. Classify B2B or B2C; rules conditional: B2C → end (**default route**).
6. Classify bucket (vertical A / B / C), using industry mapping first.
7. Conditional (rules), first match wins: vertical A, B, C → their branches; headcount under 10 → "micro"; competitor or replaceable tech detected (code check) → "displacement"; **default route** → catch-all.
8. Per branch: Message node with that bucket's template (the catch-all gets a Claygent-researched opener).
9. Per branch: QA gate → **one enroll node per sequence** (`campaignId` is static, so N enroll nodes).
10. Merge → stamp the shared ledger; campaign and routing details go in the run output.

```mermaid
flowchart LR
  T[CSV row / segment / Find leads] --> S[CRM + suppression + cooldown]
  S --> EW[Email + verify] --> V{Deliverable?}
  V -- default --> E[End]
  V -- yes --> RC[Company] --> BB[Classify B2B/B2C]
  BB --> B2{B2B?}
  B2 -- default --> E
  B2 -- yes --> BK[Classify bucket] --> R{Route}
  R -- vertical A --> MA[Message A] --> QA1[QA] --> EA[Enroll seq A]
  R -- vertical B --> MB[Message B] --> QA2[QA] --> EB[Enroll seq B]
  R -- "micro, under 10 staff" --> MM[Message micro] --> QA3[QA] --> EM[Enroll seq micro]
  R -- displacement --> MD[Message displacement] --> QA4[QA] --> ED[Enroll seq displacement]
  R -- default --> CG[Claygent opener] --> QA5[QA] --> EC[Enroll catch-all]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Bucket definitions, and their priority order.
2. The sequence per bucket (each must be active and workflow-fed).
3. Copy per bucket.
4. Catch-all policy.
5. Cooldown across campaigns.
6. Email verification and catch-all address policy.
7. Volume caps per sequence, and mailbox capacity.

## Gates
- Suppression and cooldown before the email waterfall.
- Verification before classification spend.
- QA before each enroll. `lead_in_cooldown` and `provider_rejected` are terminal, not retried.
- Consent before any test run that enrolls people.

## Cost levers
- The email waterfall is the biggest cost: suppression first, fill only if missing.
- Company enrichment reuses existing data.
- Classify is cheap; a Claygent only in the catch-all branch.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before each enroll, after the email waterfall. When the record has an email of its own, check that one too, before the search. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before each enroll. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** suppression and the cooldown run before the email waterfall.
- **A2 (deterministic):** every route ends in exactly one enroll node; zero prospects enrolled in two sequences.
- **A3 (holdout):** bucket accuracy at least 90% on 100 hand-labeled prospects.
- **A4 (deterministic):** each branch is exercised at least once in testing.
- **A5 (judgment):** bounce rate under 2% on the first 200 sends.
- **A6 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A7 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft, message or enrollment.

## Reusable functions
`resolve_company`, `crm_account_match`, `suppression_check`, `persona_classify`, `email_waterfall`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B13).
