# Blueprint: reply handling and re-routing (`reply-handling`)

**Job:** classify every outbound reply and route it. Interested → owner. Not now → snooze (90 days by default) and re-sequence with the prospect's own words. Wrong person or left the company → find the right person on the same domain and open with the referral. Unsubscribe → suppress everywhere.

**Matches ideas like:** "handle replies automatically", "reply classification", "route replies to the owner", "not now — follow up in N months", "wrong person → find the right one", "they left the company (in a reply), who replaced them", "OOO handling", "unsubscribe everywhere", "turn a referral into a lead", "sync replies to CRM".

**Not this blueprint:** champions found leaving through a job-change signal (`champion-tracking`); writing the first-touch sequence itself (`multi-campaign`).

## Trigger and source
- Default: a `webhook` from the sequencer's reply event (sequencer reply webhooks or Clay Sequencer events; verify which surface the workspace exposes). The payload needs the reply text, thread, lead email, campaign id and lead record id. Use the sequencer's event id as the idempotency key.
- Snoozed re-sequencing comes from a **separate daily entry point** over "snooze date reached" (an `audience_scheduled` segment). A delay node caps at 45 days and dies on edits.
- No-Audiences path: source `webhook: payload` (one reply per POST, the default anyway); suppression `list: suppression/unsubscribed` and `list: suppression/customers` for re-finds; output `export: deliverables/results.csv` with category, route, snooze date and any referral. Without Audiences there is no snooze segment: the snooze date goes to the CRM or sequencer, and the re-sequence entry point is `schedule:` daily plus a CRM query, or `csv: snoozed leads due today`.

## Node graph (reference)
1. Trigger: reply webhook.
2. Code: strip the quoted thread and signature, HTML → text, detect auto-replies by header or keyword.
3. Classify (fixed categories): `interested`, `not_now_dated`, `not_now_undated`, `wrong_person_referral`, `wrong_person_no_referral`, `left_company`, `ooo`, `unsubscribe`, `objection`, `bounce_or_auto`.
4. Conditional (rules on `categoryId`, guarded by `usedUncertain`): uncertain → rep task for human triage (**default route**).
5. Branches:
   - interested / objection → CRM update (status, stop sequence) + owner Slack or rep task with the thread.
   - not now → extract the date (stated date, else today + 90 days); record the snooze date, original reply and status.
   - wrong person with a referral → extract the named person → `person_resolve` → `email_waterfall`.
   - wrong person without a referral / left company → `find_contacts_by_persona` on the same domain, excluding the original title and person → `email_waterfall`. `left_company` also adds the departed contact to the champion watch.
   - ooo → parse the return date → delay until return + 2 days if within 45 days, else the snooze path.
   - unsubscribe → suppression list + CRM do-not-contact. End.
6. Referral branches → `draft_message` ("{former contact} pointed me your way") → QA gate → enroll in the referral sequence.
7. Record the category in the run output; stamp the shared status.

```mermaid
flowchart LR
  T[Webhook: reply event] --> C[Code: clean thread]
  C --> K[Classify reply]
  K --> R{Route on category}
  R -- uncertain/default --> H[Rep task: triage]
  R -- interested --> I[CRM update + owner alert]
  R -- not now --> D[Extract date, default +90d] --> SN[Record snooze + reply]
  R -- wrong person --> WP[Referral or same-domain re-find]
  R -- left company --> LC[Same-domain re-find + champion watch]
  R -- ooo --> OO[Delay to return, max 45d]
  R -- unsubscribe --> U[Suppress + CRM DNC]
  WP --> EW[Email waterfall] --> DR[Referral draft] --> QA[QA gate] --> EN[Enroll referral sequence]
  LC --> EW
  T2[Daily: snooze date reached] --> RS[Checking-back-in draft] --> QA2[QA gate] --> EN2[Enroll re-sequence]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Sequencer, and its reply webhook format.
2. Category list, and the owner per category.
3. Default snooze length (90 days).
4. May the original reply be quoted in the re-sequence?
5. Referral sequence and copy.
6. Title exclusion rule for re-finds.
7. Unsubscribe propagation targets.
8. Should interested replies auto-book, or only alert? CRM fields for reply status.

## Gates
- The unsubscribe branch runs no enrichment.
- Re-finds go through suppression and QA.
- Never auto-reply to `interested` without human review. Consent before the first live enroll.

## Cost levers
- Classify on every reply (cheap).
- Contact finding and email waterfalls only on the wrong-person and left-company branches.
- A code date parser before any Claygent date extraction.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any re-sequence or re-find is drafted or enrolled. An unsubscribe counts for every record with that email. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any re-sequence or re-find is drafted or enrolled. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** every Classify route is guarded by `usedUncertain`, and the unsubscribe branch reaches no enrichment, draft or enroll node.
- **A2 (holdout):** classification accuracy at least 90% on 200 labeled historical replies, with zero unsubscribes misrouted.
- **A3 (holdout):** re-find persona precision at least 80% on 30 cases.
- **A4 (deterministic):** snoozed records re-sequence within 1 day of their snooze date (simulated with backdated records).
- **A5 (deterministic):** no reply to an `interested` lead goes out without a human step.
- **A6 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A7 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft, message or enrollment.

## Reusable functions
`suppression_check`, `find_contacts_by_persona`, `email_waterfall`, `person_resolve`, `qa_send_gate`, `draft_message`, `reply_classify`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B08).
