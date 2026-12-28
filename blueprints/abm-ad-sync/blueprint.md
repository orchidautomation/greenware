# Blueprint: ABM orchestration and ad audience sync (`abm-ad-sync`)

**Job:** keep tier-1 account and buying-committee audiences in the ad platforms, matched (Enhanced Match hashed emails) and with live exclusions, and coordinate ads with direct touches (mailer, SDR follow-up) so the channels reinforce each other.

**Matches ideas like:** "ABM campaign", "sync tier 1 to LinkedIn ads", "LinkedIn / Meta audience", "ads exclusion list from the CRM", "retargeting high-intent accounts", "improve match rate", "hashed emails", "direct mail + ads + SDR follow-up", "surround sound", "custom audiences".

**Not this blueprint:** deciding which accounts are tier 1 (`scoring`, which feeds this); building the account list (`tam-build`).

## Trigger and source
- (a) `audience_segment` on entry to the "ABM T1 committee" segment, for match enrichment.
- (b) The ad sync itself is a **separate Clay surface** (`clay ad-syncs`) on a segment, not a workflow node. One sync per segment. Company syncs go to LinkedIn only. Google needs consent flags. Table-based syncs are deprecated.
- (c) Optional: a `webhook` from the mailer or shipping partner for campaign status.
- No-Audiences path: none for the ad sync, which syncs an Audiences segment and has no CSV or webhook equivalent in Clay; say so at Decompose and offer a person-run upload from the export instead. The mailer half still runs without Audiences: source `webhook: payload` from the shipping partner, suppression `list: suppression/customers` and `list: suppression/open-opps`, output `export: deliverables/results.csv` with match results and follow-up status.

## Node graph (match and orchestration workflow)
1. Trigger: segment entry (a committee contact).
2. Conditional (rules): all three hashed-email outputs empty → continue; **default route** → end (no re-charge).
3. Tool: Enhanced Match (`ads-smart-match`) with LinkedIn URL + work email, tier "Good" or "Best" (the client chooses).
4. Record the three hashed emails on the contact (results are not cached, so always write them back).
5. Webhook path: mailer status (shipped / delivered) → record ABM status. On "shipped", the contact enters the ads segment. On "delivered" → QA gate → enroll in the SDR follow-up sequence + `call` rep task with the delivery-context talk track.
6. Exclusion segment (customers, open opps, partners, recent inbound) synced daily as an exclusion audience, configured with `ad-syncs`, not with nodes.

```mermaid
flowchart LR
  T[Segment entry: ABM T1 committee] --> G{Hashed emails empty?}
  G -- default --> E[End]
  G -- yes --> EM[Enhanced Match] --> W[Record hashed emails]
  W -. segment membership .-> AS[(Ad sync: LinkedIn / Meta, recurring)]
  EXS[(Exclusion segment: customers, opps, partners)] -. ad sync .-> AS
  T2[Webhook: mailer status] --> ST[Record ABM status]
  ST --> DL{Delivered?}
  DL -- yes --> QA[QA gate] --> EN[Enroll SDR follow-up] --> RT[Rep task: call]
  DL -- default --> E2[End]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. The tier definition feeding the segment (usually a `scoring` play).
2. Committee personas per account.
3. Ad platforms and connected ad accounts.
4. Match tier (Good or Best).
5. Exclusion definitions and refresh cadence.
6. Google consent values.
7. Direct-mail partner, its webhook, and the address-confidence policy.
8. Follow-up sequence and owner.

## Gates
- Skip people who already have hashes before Enhanced Match.
- Address validation before shipping (a Claygent office-location check).
- QA before enroll.
- Consent before creating or starting a sync: starting a sync spends credits and pushes data outside Clay. Syncs are created by a person after Gate B, never by Build.

## Cost levers
- Enhanced Match charges on every run, hence the skip; "Best" costs more than "Good".
- Keep the ABM list small (Clay narrowed hundreds of thousands of accounts to 300).
- Contact finding for committees only at tier-1 accounts.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before the follow-up enrollment, and for whoever is mailed something. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before the follow-up enrollment and before anything is mailed. Leave the company out of new-business outreach if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** Enhanced Match never runs for a contact that already has hashed emails.
- **A2 (holdout):** match rate on the synced segment at least 60%.
- **A3 (deterministic):** exclusion freshness: any customer or opp created more than 48 hours ago is absent from the targeting audiences (zero leaks in a 20-record spot check).
- **A4 (deterministic):** 100% of delivered records get the follow-up enrollment within 1 day, each behind the QA gate.
- **A5 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A6 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no new-business message or enrollment.

## Reusable functions
`suppression_check`, `engagement_score`, `find_contacts_by_persona`, `qa_send_gate`, `account_brief`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B10).
