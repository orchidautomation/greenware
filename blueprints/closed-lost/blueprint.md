# Blueprint: closed-lost re-engagement (`closed-lost`)

**Job:** keep a durable, transcript-derived loss record on every closed-lost deal (true loss reason, competitor, committee, product gap, timing), and re-engage when a timing condition fires: the gap shipped, a competitor's renewal window, a champion moved, a new funding round, or a web revisit.

**Matches ideas like:** "re-engage closed-lost", "revive dead opps", "why did we lose deals", "lost deals analysis", "win/loss from call transcripts", "lost to competitor — reach out at renewal", "feature shipped, tell the people who wanted it".

**Not this blueprint:** website visits from accounts of any status (`web-intent`, which hands closed-lost revisits here); new accounts like the ones we won (`lookalikes`).

## Trigger and source
Two entry points.
- Analysis: `audience_segment` on entry to "closed-lost", which writes the loss record.
- Activation: `audience_scheduled` weekly over "closed-lost 3–18 months" (re-evaluates timing). Alternatively an `audience_signal` (News, JobChange), or a webhook from a `web-intent` play.
- Needs call transcripts or notes (through the call-recording or CRM connection).
- No-Audiences path: analysis source `webhook: payload` from the CRM when a deal closes lost (deal id, notes or transcript excerpt) or `csv: closed-lost export`; activation source `schedule:` weekly with `csv: closed-lost 3–18 months` and the shipped-features list as inputs; suppression `list: suppression/customers`, `list: suppression/open-opps` and `list: suppression/recently-contacted` for the cooldown; output `export: deliverables/results.csv` with the loss record and any timing match. Loss records are keyed by opportunity id in the export or an authorized CRM destination, never in record fields.

## Node graph (reference)
1. Trigger (analysis): closed-lost entry → Account Agent extracts true loss reason, competitor, committee, product gaps, timing signals and re-engage likelihood from the transcripts, in the prospect's own words. The loss record goes to run outputs or an authorized CRM destination keyed by opportunity id; Audiences holds only the shared status and receipt.
2. Trigger (activation): weekly segment → read the loss record by opportunity id, then check new signals.
3. Code: timing match. Does any product gap appear in the shipped-features list (an input)? A competitor renewal within 60 days? Funding or a champion move since the loss?
4. Conditional: a timing match AND no cooldown → continue; **default route** → end.
5. `route_owner`: the original rep, where still employed.
6. Claygent: re-engagement draft that cites the original context and the specific change.
7. QA gate → rep task (email) for the original rep. No auto-send by default.
8. Stamp the shared ledger; keep the trigger evidence in the run output.

```mermaid
flowchart LR
  T1[Entry: closed-lost] --> AA[Account Agent: transcript loss record] --> W1[Run output or authorized CRM loss record]
  T2[Weekly: lost 3-18 months] --> L[Read loss record + signals]
  L --> TM[Code: timing match]
  TM --> G{Match and no cooldown?}
  G -- default --> E[End]
  G -- yes --> RO[Original owner] --> CG[Claygent: context-aware draft]
  CG --> QA[QA gate] --> RT[Rep task: email for original rep]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Transcript and notes sources.
2. Loss-reason taxonomy.
3. Shipped-features list, and who owns it.
4. Competitor renewal data.
5. Re-engagement window (default 3–18 months).
6. Owner policy when the original rep has left.
7. Auto-send, or rep review? (Default: rep review.)
8. CRM fields to write, and the overwrite policy for the rep-entered loss reason.

## Gates
- Consent before overwriting CRM loss fields (reps enter them today).
- Rep review before send.
- Cooldown before drafting.

## Cost levers
- The Account Agent runs once per lost deal, not every week.
- The weekly pass is code plus a lookup.
- The Claygent drafts only on a timing match.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting or creating a task. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** no draft or rep task without a timing match and a clear cooldown; nothing auto-sends.
- **A2 (holdout):** the agent's loss reason agrees with the AE's or manager's reading on at least 80% of 30 deals.
- **A3 (holdout):** competitor extraction precision at least 90%.
- **A4 (holdout, temporal backtest):** timing match flags at least 50% of historically recovered deals in the 60 days before they reopened.
- **A5 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A6 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft or task.

## Reusable functions
`crm_account_match`, `route_owner`, `qa_send_gate`, `draft_message`, `account_brief`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B15).
