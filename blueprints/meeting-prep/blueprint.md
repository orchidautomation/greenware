# Blueprint: meeting prep and account research brief (`meeting-prep`)

**Job:** before every booked meeting, assemble a one-screen brief for the owner (attendees, account history, fresh public facts, stakeholders, likely objections, suggested questions) and deliver it at a fixed lead time.

**Matches ideas like:** "meeting prep", "pre-call brief", "account brief before demos", "account summary before calls in Slack", "research every booked meeting", "brief the AE the morning of", "who am I meeting with".

**Not this blueprint:** standing account research fields with no meeting attached (that is an Account Research Agent in Audiences, not a workflow); a periodic account score (`scoring`).

## Trigger and source
- Default: a `webhook` from the booking or calendar tool at booking time (attendee emails, meeting time, owner), then a computed **delay** (meeting start − now − lead time, in minutes, capped at 45 days) so the facts are fresh.
- Other sources: `audience_scheduled` daily at 07:00 over "meetings today", when meeting dates live in Audiences or the CRM.
- No-Audiences path: source `webhook: payload` from the booking tool (the default anyway), or `schedule:` daily plus a calendar or CRM action that lists today's meetings; suppression `list: suppression/internal-domains` (drop internal attendees); output `export: deliverables/results.csv` with one brief per meeting, plus the Slack message or CRM note after Gate B. The account-history step reads the CRM and call notes instead of Audiences history.

## Node graph (reference)
1. Trigger: booking webhook.
2. Code: parse attendees, drop internal domains, compute the delay in minutes.
3. Delay node (computed duration).
4. Code or conditional: was the meeting cancelled? (Re-check with a CRM lookup action if one exists.) Cancelled → end; **default route** → continue.
5. `resolve_company` + `crm_account_match`: account and CRM context (stage, opps, owner, recent activity).
6. Repeat over attendees (cap 5): `person_resolve` (title, tenure, prior companies) + `persona_classify`.
7. Account Agent: synthesize history (call takeaways, prior plays, loss reasons).
8. Claygent (web): news, hiring, funding and launches from the last 90 days. Every fact carries a source URL.
9. `account_brief`: a fixed template (TL;DR, attendees, history, why now, risks, 3 questions).
10. Slack message to the owner, or a CRM note on the meeting. Stamp the shared ledger.

```mermaid
flowchart LR
  T[Webhook: meeting booked] --> P[Code: attendees + delay minutes]
  P --> D[Delay: until start minus lead time]
  D --> CX{Still scheduled?}
  CX -- default --> E[End]
  CX -- yes --> AC[Account + CRM context]
  AC --> AT[Repeat: resolve + persona per attendee]
  AT --> AA[Account Agent: history]
  AA --> WR[Claygent: last-90-day facts + URLs]
  WR --> BR[Brief template]
  BR --> OUT[Slack owner / CRM note]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Booking tool, and its webhook.
2. Meeting types in scope: first meetings only, or all?
3. Lead time (for example 2 hours, or 07:00 the same day).
4. Delivery channel.
5. Brief sections the AEs actually read.
6. Sources the agent may use (call recordings, CRM notes).
7. Internal domains to drop.
8. Who gets briefs: the owner only, or the AE plus the SE?

## Gates
- Internal-only meetings and cancellations exit before any research.
- No outside writes except the brief note or message (consent once at setup).

## Cost levers
- Two agent calls per meeting; person resolution per attendee capped at 5.
- Classify for persona, not a Claygent.
- Low volume, high value: don't over-optimize.

## Contract (starting assertions)
- **A1 (deterministic):** internal-only and cancelled meetings reach no enrichment or agent node.
- **A2 (deterministic):** 100% of web facts in the brief carry a source URL dated within 90 days.
- **A3 (judgment):** AE usefulness at least 4 out of 5 on 15 briefs, with zero factual errors.
- **A4 (holdout):** at least 95% of briefs delivered within ±10 minutes of the target time on 15 past meetings.

## Reusable functions
`resolve_company`, `crm_account_match`, `persona_classify`, `person_resolve`, `account_brief`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B11).
