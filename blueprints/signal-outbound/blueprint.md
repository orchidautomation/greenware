# Blueprint: signal-based outbound (`signal-outbound`)

**Job:** detect account-level buying events (hiring, funding, a new exec, a tech change), stack them with fit and recency, and act only when an account crosses a heat threshold. The output is a drafted, owner-assigned touch, not a raw alert.

**Matches ideas like:** "reach out when accounts are hiring SDRs", "job posting for RevOps", "funding-triggered outreach", "accounts that just raised", "new exec / new VP at target account", "intent-based outbound", "signal stacking", "why now outbound", "tech install / uses <tool>", "companies that installed or dropped a tool".

**Not this blueprint:** following known people as they change jobs (`champion-tracking`); visits to our own website (`web-intent`); a standing fit × engagement tier for every account (`scoring`).

## Trigger and source
Two valid shapes. Ask which one (Clay's `trigger-selection.md`: present both and wait).
- Event-driven: one `audience_signal` per signal on `ACCOUNT` (`JobPost`, `NewHire`, `News` with a funding topic, `CompanyTopicIntent`). Use it when speed on one strong signal matters. Hiring: open roles are `JobPost`, people who joined are `NewHire`; ask which.
- Stacked (house default): an `audience_scheduled` daily run, with `batchProcessing`, over a segment of accounts with signal events in a rolling 30 days intersected with ICP tier. Use it when the rule is "three correlated signals".
- Tech-install changes have no built-in signal type: use an app-only `Custom` signal, or a scheduled re-check with a code diff against the stored stack.
- No-Audiences path: source `webhook: payload` from a signal or intent provider (one event per POST), or `schedule:` daily plus a provider action that returns the day's events (Repeat over them); suppression `list: suppression/customers`, `list: suppression/open-opps` and `list: suppression/recently-contacted` for the cooldown; output `export: deliverables/results.csv` with heat, the signals used and the draft. Stacking across days needs the earlier events: carry them in the payload or re-fetch the window each run.

## Node graph (reference)
1. Trigger: a signal event, or the daily heat segment.
2. Look up the account: recent signal events, tier, owner, last play date.
3. Code: stack score (distinct signal types in the window, per-signal points, recency decay) and a cooldown check (touched by a play in the last 30 days → stop).
4. Conditional (rules): stack at or above threshold AND fit tier T1 or T2 → continue; **default route** → record heat and reasons, end.
5. Code: map the signal to a target persona (JobPost "SDR" → VP Sales or RevOps; funding → CEO or CRO; new exec → that exec).
6. `find_contacts_by_persona` → `suppression_check` → `email_waterfall`.
7. Claygent: why-now facts (job post text, funding amount and date, the exec's prior company). Empty fields when evidence is missing; never guess.
8. `draft_message`: one signal, one message, one reason.
9. QA gate.
10. Conditional: owned account → Slack review channel or rep task with the draft; **default route** (unowned) → enroll in the signal sequence.
11. Stamp the shared ledger; record the signals used in the run output.

```mermaid
flowchart LR
  T[Signal event or daily heat segment] --> L[Look up account + signals]
  L --> SS[Code: stack score + cooldown]
  SS --> H{"Heat at threshold and fit T1/T2?"}
  H -- default --> WQ[Record heat + reasons]
  H -- yes --> PM[Code: signal to persona]
  PM --> FC[Contacts by persona] --> SUP[Suppression] --> EW[Email waterfall]
  EW --> WN[Claygent: why-now facts] --> DR[Draft] --> QA[QA gate]
  QA --> O{Owned account?}
  O -- yes --> RV[Slack review / rep task]
  O -- default --> EN[Enroll signal sequence]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Which signals preceded the client's last 20 closed-won deals? Map each to a play in one sentence before turning it on.
2. Event-driven or stacked?
3. Signal weights, threshold and window (default 30 days).
4. Persona per signal.
5. Review step: Slack approval channel, or auto-enroll for unowned accounts?
6. Cooldown length.
7. The watched audience and its size (it drives signal cost).

## Gates
- Cooldown and suppression before contact finding.
- QA before send.
- Signals are never created by Build. Plan puts the exact create in `prereqs.json` `signals` (with its `external` to-do); Gate A shows it, and once the person approves, the engine creates it paused and records its `sig_…` id. A signal outside the plan is a person's `gw action <client>/<play> --confirm -- signals create …` (created paused). Either way, a person inspects it and separately confirms `signals resume` when ready to spend. Publishing never activates a signal.

## Cost levers
- Signal billing: `JobPost`, `NewHire` and intent types charge per record checked × cadence. Narrow the watched segment before slowing the cadence. `News` charges per result.
- Avoid duplicate signals on the same records.
- Contact finding and the Claygent only for accounts past the threshold.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting, after the email waterfall. When the record has an email of its own, check that one too, before the search. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any paid step. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** suppression and the cooldown run before contact finding, email lookup or the why-now Claygent.
- **A2 (holdout, temporal backtest):** over the last 6 months, at least 50% of closed-won accounts would have crossed the threshold in the 90 days before the opp opened.
- **A3 (holdout):** at most 10% of a random ICP control sample crosses per month.
- **A4 (holdout):** persona precision at least 80% on 30 sampled contacts.
- **A5 (judgment):** the why-now fact is verifiable in 100% of 20 sampled drafts.
- **A6 (deterministic):** owned accounts never enroll without the owner's review.
- **A7 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A8 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft, message or enrollment.

## Reusable functions
`crm_account_match`, `suppression_check`, `engagement_score`, `find_contacts_by_persona`, `email_waterfall`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B03).
