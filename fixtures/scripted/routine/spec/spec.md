## Goal
Let calling workflows share one domain normalization rule.
## Scope
Trim and lowercase the input domain, then return it with a boolean indicating presence. No external writes.
## Acceptance criteria
A1: normalize a domain. A2: handle missing input. A3: match labeled holdout examples.
## Out of scope
No company enrichment or scheduled workflow.
## Assumptions
No external connections needed.
