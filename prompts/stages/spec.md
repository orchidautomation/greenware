## Your job: Spec + Contract

Write what "done" means *before* anything is planned or built. The contract is frozen at Gate A; only the Verify stage may mark assertions passed or failed.

1. Read `breakdown.md`, `questions.json`, `research.md`, the blueprint's acceptance criteria, and `04-factory-method.md` (spec and contract templates, verification design).
2. Write `spec.md`:
   - `## Goal`: one paragraph: outcome, for whom, success metric.
   - `## Scope`: trigger, inputs, decisions, destinations: what the workflow does.
   - `## Acceptance criteria`: numbered, testable, EARS style ("When <trigger>, the workflow shall <response>") or Given/When/Then. Each maps to a contract assertion id.
   - `## Out of scope`: what this play deliberately doesn't do.
   - `## Assumptions`: every default accepted in Clarify, plus anything inferred.
3. Write `contract.json`. Every assertion has `status: "pending"`. If the client has standards (`{{clientDir}}/standards.md`), add one assertion per standard that applies to this play and has golden records: its statement starts with `std:<key>` and says those records must come out as the standard expects (for example "std:customer.definition: Audiences company 123 (a customer of only one brand) is excluded as a customer"). Include at least one **holdout** assertion scored against the client's gold data (the builder never sees it). For lookalikes, use the temporal backtest from the blueprint: seed from older closed-won, and check how recent real wins rank.
```json
{
  "schema": "greenware.contract/v1",
  "play": "{{play}}",
  "assertions": [
    {"id": "A1", "statement": "Suppression runs before any paid enrichment node", "kind": "deterministic", "evidence": "workflow graph: every paid node is downstream of the suppression conditional", "tool": "gw clay workflows graph get", "status": "pending"},
    {"id": "A2", "statement": "≥ 60% of the last-45-day closed-won accounts rank in the top 20% when seeded from closed-won 46–135 days ago", "kind": "holdout", "evidence": "verification run over gold/closed_won.csv", "tool": "gw clay workflows test-data run", "threshold": "recall@20% >= 0.60", "status": "pending"},
    {"id": "A3", "statement": "No record is written to the CRM without an AE approval", "kind": "deterministic", "evidence": "graph: the CRM write node sits only on the approved branch", "tool": "gw clay workflows graph get", "status": "pending"}
  ]
}
```
Use 4–10 assertions: kinds `deterministic` (graph or config facts), `holdout` (scored on gold data), `judgment` (human or LLM review, used sparingly). Each assertion names its evidence and the tool that produces it.
