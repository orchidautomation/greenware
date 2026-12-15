# Plan

## Blueprint
`lookalikes`, no deviations. Competitor variant off.

## Audiences
| Role | Audience | Key | Origin | Expected count | Justification |
|---|---|---|---|---|---|
| source | `audseg_synth0001` (Closed-won last 45d) | audience.source.closed-won-45d | existing | ~40 seeds | recipe closed-won.last-45d: the client's saved closed-won cut, reused as is |
| output | [GREENWARE] function-output-read-by-code: qualified | audience.output.qualified | new | 0 → grows | structural: this play's own results |

## Function reuse
| Function | Use | Why |
|---|---|---|
| suppression_check (`t_synth0001`) | node 3 | the house customer and open-opp check; no need to rebuild it |

## Primitives
1. Trigger: audience_scheduled, weekly, segment "Closed-won last 45d".
2. Tool (clay_action): find similar companies, cap 25 per seed. [verified in catalog]
3. Code: union + dedupe on domain, drop seeds and already-surfaced.
4. Tool (clay_function): Work Email `t_synth0002`; inputs: `$.domain`; outputs: `$.result.Work Email`. [verified]
5. Conditional (rules): hard ICP filters. Default route → Write to Audiences rejected.
6. Code: QA gate on the Work Email; inputs: `$.result.Work Email`; outputs: `$.qa_status`.
7. Conditional (rules): fit ≥ 70. Default route → Write to Audiences rejected.
8. Tool (clay_action): push the Work Email to the CRM; inputs: `$.result.Work Email`, `$.qa_status`; outputs: `$.crm_id`.
9. Code: review card.
10. Use the company ledger: this play's own `[GREENWARE] function-output-read-by-code: Status=held:pending_ae_review` (the review audience filters on it), the shared `[GREENWARE] Play Status` receipt and the run receipt. Keep the review card and AE assignment on the task, not in record fields. Tests write run outputs only. The twin fixture models mode, run id and processed-at as supplied run inputs; a live build must verify their bindings.
11. Rep task to seed AE.

## Graph

| Node | Type | Goes to |
|---|---|---|
| audience_scheduled | trigger | Find similar companies |
| Find similar companies | tool | Suppression check |
| Suppression check | tool | Hard ICP filters |
| Hard ICP filters | conditional | Code: fit score, Audiences: rejected |
| Code: fit score | code | Fit >= 70 |
| Fit >= 70 | conditional | Find buyers by persona (max 3), Audiences: rejected |
| Find buyers by persona (max 3) | tool | Code: review card |
| Code: review card | code | Audiences: pending_ae_review |
| Audiences: pending_ae_review | tool | Rep task: seed AE |
| Rep task: seed AE | rep task | — |

Linear with two rejection branches; see workflow.mmd. Approval re-entry is a second workflow (agreed at Gate A if multi-trigger isn't enabled).

## Gates
- Suppression (4) before any paid node (8): A1, A3.
- No outside write in this workflow; outreach only after approval: A4.

## Cost estimate
Estimate: 40 credits/run; 1300 credits/month

A run is one seed: ~25 candidates, similarity ~1 credit/candidate, contacts ~2 credits/qualified account (≈30% qualify), so ~25 + ~15 = ~40 credits/run. At ~8 seeds/week (~32/month): ~1,300/month. Assumptions; `estimate-credits` prices the real draft at Build.

## Risks
- Fit threshold miscalibrated → backtest A2 at Verify.
- Contacts action not in catalog → use F07 function or a different provider (verify at Build).

## Build steps
1. gw clay workflows create --name "Closed-won lookalikes"
2. gw clay workflows triggers create <wf> (audience_scheduled)
3. gw clay workflows nodes create/insert for nodes 2-11
4. gw clay workflows graph validate <wf>
5. gw clay workflows diagram <wf>
6. gw clay workflows estimate-credits <wf>
