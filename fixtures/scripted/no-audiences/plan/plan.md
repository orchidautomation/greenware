# Plan

## Blueprint
`lookalikes`, no deviations. Competitor variant off.

## Audiences
| Role | Audience | Origin | Expected count |
|---|---|---|---|
| source | Closed-won accounts, last 45 days (CRM export) | csv: uploaded weekly with `triggers csv run` | ~40 seeds |
| suppression | `suppression/customers` | list: from gw client suppression | as saved |
| output | [GREENWARE] result | export: deliverables/results.csv | ~25 per seed |

## Function reuse
| Function | Use | Why |
|---|---|---|
| suppression_check (`t_suppress`) | not used | it reads the customer segment, which this plan can't query; the factory's customers list replaces it |

## Primitives
1. Trigger: csv, a weekly CSV of closed-won accounts: `$.domain`, `$.owner`.
2. Tool (clay_action): find similar companies, cap 25 per seed; inputs: `$.domain`; outputs: `$.result.companies`. [verified in catalog]
3. Code: Closest company, the first one with a domain, or the row's own account when the search finds none; inputs: `$.result.companies`, `$.domain`; outputs: `$.domain`.
4. Code: [GREENWARE] suppress: customers, the handler from suppression/customers.py, verbatim; inputs: `$.domain`; outputs: `$.clear`, `$.suppressed`, `$.reason`.
5. Conditional (rules): `clear` is True goes on, and the default route stops at 11; then hard ICP filters. Default route → [GREENWARE] result with status rejected.
6. Code: fit score (formula over firmographics).
7. Conditional (rules): fit ≥ 70. Default route → [GREENWARE] result with status rejected.
8. Tool (clay_action): find contacts by persona, max 3; inputs: `$.domain`, the field the list looked up. [to verify]
9. Code: review card.
10. Code: [GREENWARE] result: domain, status, fit, buyers, reviewing AE (the run export's columns).
11. Code: [GREENWARE] stopped by the opt-out list: only why, for a company on the list or one without a domain to look up. It is not in the export.

## Graph

| Node | Type | Goes to | Who gets it |
|---|---|---|---|
| csv_upload | trigger | Find similar companies | — |
| Find similar companies | tool | Closest company | nobody |
| Closest company | code | [GREENWARE] suppress: customers | — |
| [GREENWARE] suppress: customers | code | Not suppressed, hard ICP filters, fit >= 70 | — |
| Not suppressed, hard ICP filters, fit >= 70 | conditional | Find buyers by persona (max 3), [GREENWARE] stopped by the opt-out list | — |
| Find buyers by persona (max 3) | tool | Code: review card | nobody |
| Code: review card | code | [GREENWARE] result | — |
| [GREENWARE] result | code | — | — |
| [GREENWARE] stopped by the opt-out list | code | — | — |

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
2. gw clay workflows triggers create <wf> (csv)
3. gw clay workflows nodes create/insert for nodes 2-11
4. gw clay workflows graph validate <wf>
5. gw clay workflows diagram <wf>
