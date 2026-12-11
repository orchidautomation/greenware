# Real-plan corpus

Gate A plans, with client specifics scrubbed, that every change to plan validation and Gate A's checks must keep giving the verdict in their `expected.json`. `test/real-plans.test.ts` runs them; `bun scripts/real-plans.ts check` prints each entry's verdict. How to add a real plan and record a verdict change: `MAINTAINING.md`, "The real-plan corpus".

| Entry | Origin | What it holds |
| --- | --- | --- |
| `baseline-lookalikes` | synthetic | The sample lookalikes play at Gate A (twin, scripted runner): every check accepts it. |
| `function-output-read-by-code` | synthetic | ORCHID 563: a Code node reads `$.result.Work Email` from a function named "Work Email". Plan must accept it; until PR #259 merges it fails (its `knownFailure`). |
| `contract-waived-status` | synthetic | ORCHID 564: a replan marked the holdout assertion `waived`. Plan must refuse it with the waiver guidance; until PR #262 merges only Gate A's re-check catches it (its `knownFailure`). |

Real plans (the TAM and PLG plans of 2026-12-11) are added by a person from their own factory with `bun scripts/real-plans.ts add`.
