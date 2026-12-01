# Blueprint: account and lead scoring (`scoring`)

**Job:** keep a fit score and an engagement score on every account (and on contacts at strong accounts), each with written reasons; combine them into a tier, write it back, and alert the owner when an account is promoted.

**Matches ideas like:** "score our TAM", "ICP score and tier", "tier 1/2/3 accounts", "lead scoring model", "prioritize accounts for reps", "fit and intent score", "potential contract value (PCV)", "territory assignment by score", "which accounts first should sales work".

**Not this blueprint:** scoring inbound leads in real time as they arrive (`inbound-routing`, which calls the same fit function); building the account list in the first place (`tam-build`).

## Trigger and source
- Default: `audience_scheduled` (weekly or monthly) over the TAM segment, with `batchProcessing`. Needs Audiences with CRM and first-party data (usage, events, web) joined on clean keys.
- Re-score entry points: an `audience_signal` for new signals, and a webhook for inbound.
- No-Audiences path: source `csv: account export` (CRM accounts with the firmographic and engagement fields) on a `schedule:` cadence, or `webhook: payload` per account from the warehouse; suppression is usually none (scoring writes nothing outbound), but `list: suppression/do-not-score` can drop partners or test accounts; output `export: deliverables/results.csv` with fit, engagement, tier, PCV and reasons per account. A CRM update action may write tiers after Gate B.

## Node graph (reference)
1. Trigger: scheduled segment (or a re-score event).
2. Look up current fields, signals in the last 90 days and the prior score.
3. Conditional: key firmographics empty → enrich only the missing fields (`resolve_company`); **default route** → skip.
4. Code: fit score 0–100 (thresholded points per criterion) plus `fit_reasons[]`.
5. Conditional (rules): fit in the borderline band (for example 40–60) → Account Agent or Claygent adjudicates against the rubric and returns an adjustment of ±15 with a reason; **default route** → pass.
6. Code: engagement score 0–100 over a rolling 90 days (form fills, events, product usage, web, replies) plus `engagement_reasons[]`.
7. Code (optional): PCV = 90th-percentile ARR of the 25 most similar closed-won accounts (a precomputed lookup passed in).
8. Code: quadrant tier (Work now / Nurture / Build committee / Skip), one action per tier.
9. Record fit, engagement, tier, PCV, reasons, scored date and prior tier (verified existing fields, or the run output).
10. Conditional: promoted to T1 → CRM update + owner Slack with reasons (optionally a `signal-outbound`-style contact fan-out); **default route** → end.

```mermaid
flowchart LR
  T[Scheduled TAM segment / re-score event] --> L[Look up account]
  L --> G{Firmographics missing?}
  G -- yes --> EN[Fill gaps] --> FS
  G -- default --> FS[Code: fit 0-100 + reasons]
  FS --> BL{Borderline fit?}
  BL -- yes --> AG[Agent: rubric adjudication] --> ES
  BL -- default --> ES[Code: engagement 90d + reasons]
  ES --> PCV[Code: PCV] --> TI[Code: quadrant tier]
  TI --> W[Record scores + reasons]
  W --> PR{Promoted to T1?}
  PR -- yes --> CRM[CRM update + owner Slack]
  PR -- default --> E[End]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Fit criteria and weights (shadow the top AE to learn what good looks like).
2. Engagement sources and their windows.
3. Thresholds per tier, and the action for each quadrant.
4. Is PCV wanted, and which ARR field?
5. Re-score cadence.
6. Promotion alert channel.
7. Where reps see the score (which CRM fields), and may Clay write them?

## Gates
- Fit and engagement stay separate scores; never blend them into one number.
- No paid enrichment for fields already present.
- CRM writes only on a tier change, to avoid churning CRM history. Consent before the first CRM write.

## Cost levers
- Code nodes cost nothing per record; keep scoring in code.
- Restrict the agent to the borderline band; no Claygent on clear accept or reject cases.
- Batch processing on large segments.

## Contract (starting assertions)
- **A1 (deterministic):** enrichment runs only on records missing a fit-critical field.
- **A2 (holdout, temporal backtest):** at least 70% of the last 50 closed-won accounts score T1 on fit, scored as of before the opp opened.
- **A3 (holdout):** at most 15% of 50 closed-lost-for-fit or DQ accounts score T1.
- **A4 (holdout):** agreement with AE labels at least 80% on a labeled gold set.
- **A5 (deterministic):** 100% of scored records carry reasons; the tier distribution is within ±10 points of the intended quartiles.

## Reusable functions
`resolve_company`, `icp_fit_score`, `engagement_score`, `route_owner`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B06).
