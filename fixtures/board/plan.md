# Plan · acme/la-01

Workflow: `[GREENWARE] acme: lookalikes v1`. **One open ruling** in `needs-ruling.md`.

## Standards
| Standard | Implemented by | Notes |
|---|---|---|
| `budget.play` | Batch limit 25 in the trigger, plus the `estimate-credits` stop rule | A8. The cap is **60 data credits** |
| `reach.company.exclude` | N3 suppress nodes, N7 verdict (domain **or** LinkedIn ID) | A2. No CRM: `crm_checked=false` |

## Primitives
1. **N1 Trigger: Find leads** (`cpj_criteria`, companies), limit 25.
2. **N2 code `normalize key`**. Out: `account_key`, `linkedin_id`.

## Cost estimate
| Item | Count | Data credits |
|---|---|---|
| Find leads search | 25 hits | `25 × S` |
| Find People at Company | ≤5 T1 | `5 × P` |
