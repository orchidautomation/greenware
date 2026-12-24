# Real-plan corpus

Gate A plans, with client specifics scrubbed, that every change to plan validation and Gate A's checks must keep giving the verdict in their `expected.json`. `test/real-plans.test.ts` runs them; `bun scripts/real-plans.ts check` prints each entry's verdict. How to add a real plan and record a verdict change: `MAINTAINING.md`, "The real-plan corpus".

| Entry | Origin | What it holds |
| --- | --- | --- |
| `baseline-lookalikes` | synthetic | The sample lookalikes play at Gate A (twin, scripted runner). ORCHID 733: its assertion A4 names a node the ## Graph table doesn't have, so Plan refuses it. |
| `lookalikes-planned-paths` | synthetic | The same play with that node in its table: every check accepts it. |
| `lookalikes-trigger-by-name` | synthetic | ORCHID 733: that play with an assertion naming the trigger "Weekly closed-won seeds", as the plan's trigger step and picture do; its Graph row says `audience_scheduled`. Plan must accept it. |
| `job-change` | real | ORCHID 733: a plan a real model wrote on simulated Clay, whose assertion A1 names the trigger "Job change event" the same way. Plan must accept it. |
| `function-output-read-by-code` | synthetic | ORCHID 563: a Code node reads `$.result.Work Email` from a function named "Work Email". Plan must accept it (fixed by PR #259). |
| `contract-waived-status` | synthetic | ORCHID 564: a replan marked the holdout assertion `waived`. Plan must refuse it with the waiver guidance (fixed by PR #262). |

Real plans (the TAM and PLG plans of 2026-12-11) are added by a person from their own factory with `bun scripts/real-plans.ts add`.
