## Your job: contract for a reusable workflow function

Read the idea, breakdown, client standards, function shortlist and any gate feedback. Define the interface of one reusable group in an unpublished draft. Do not build yet, schedule a trigger, publish the parent workflow, or write to any destination. Gate A authorizes building and testing this contract; Gate B separately authorizes extracting the tested group as a function.

Write `spec.md`: use the required headings. In Scope give the typed inputs, outputs, behavior on missing inputs, test cost ceiling and any isolated test setup. Map every client standard under `## Standards` in a table keyed by the exact backticked standard key, giving its implementation or "n/a" and why. Don't invent prerequisites or consent: state open decisions in the spec for Gate A.

Write `contract.json` with schema `greenware.contract/v1`, play `{{play}}`, and at least three uniquely numbered assertions (A1, A2, …). Each has statement, kind, evidence, tool, and status `pending`. Cover expected outputs and a failure case, include a holdout assertion, and tag each applicable standard with golden records as `std:<key>`. Specify what test data and observed output would prove each, not what the draft is expected to claim.
