## Your job: Spec + Contract

Write what "done" means *before* anything is planned or built. The contract is frozen at Gate A; only the Verify stage may mark assertions passed or failed.

When the play needs an Audiences ledger, specify the shared last-write fields and the play's own status field in `05-field-lessons.md` P1. For held rows, test an exact outcome/reason filter on the play's own status field and that test runs leave live holds and cooldown untouched. Evidence for drafts, payload previews, probe data and loss records comes from the run output or real destination, not per-play Audiences columns.

1. Read `breakdown.md`, `questions.json`, `research.md`, the blueprint's acceptance criteria, and `04-factory-method.md` (spec and contract templates, verification design).
2. Write `spec.md`:
   - `## Goal`: one paragraph: outcome, for whom, success metric.
   - `## Scope`: trigger, inputs, decisions, destinations: what the workflow does.
   - `## Acceptance criteria`: numbered, testable, EARS style ("When <trigger>, the workflow shall <response>") or Given/When/Then. End each criterion with the contract assertion id it maps to in parentheses, like `(A1)`; the validator rejects a criterion with no id and an id the contract doesn't have.
   - `## Out of scope`: what this play deliberately doesn't do.
   - `## Assumptions`: every default accepted in Clarify, plus anything inferred. **Cite every answer the person gave** (each question in `questions.json` with `answeredBy: "human"`) by its id, like `Q1`, quoting their answer word for word and saying how the spec applies it (Gate A shows the person each answer next to the line that cites it, and flags a line that doesn't repeat it). Their answers are binding: a requirement in `requirements.json` that was blocked because an answer contradicts a standard stays for the person's Gate A ruling, so don't pick a side in the spec.
3. Write `contract.json`. Every assertion has `status: "pending"`. If the client has standards (`{{clientDir}}/standards.md`), add one assertion per standard that applies to this play and has golden records: its statement starts with `std:<key>` and says those records must come out as the standard expects (for example "std:customer.definition: Audiences company 123 (a customer of only one brand) is excluded as a customer"). Tag the assertion `std:<key>` at the very start of its statement, make it `deterministic` or `holdout` (a `judgment` never runs the records), and name each golden record's ID in it. A tag buried in other text, or an assertion that skips a golden record, is rejected. Include at least one **holdout** assertion scored against the client's gold data (the builder never sees it). For lookalikes, use the temporal backtest from the blueprint: seed from older closed-won, and check how recent real wins rank.
```json
{
  "schema": "greenware.contract/v1",
  "play": "{{play}}",
  "assertions": [
    {"id": "A1", "pathNode": "Paid enrichment", "statement": "Suppression runs before any paid enrichment node", "kind": "deterministic", "evidence": "workflow graph: every paid node is downstream of the suppression conditional", "tool": "gw clay workflows graph get", "status": "pending"},
    {"id": "A2", "pathNode": "Rank candidate", "statement": "≥ 60% of the last-45-day closed-won accounts rank in the top 20% when seeded from closed-won 46–135 days ago", "kind": "holdout", "evidence": "verification run over gold/closed_won.jsonl", "tool": "gw clay workflows test-data run", "threshold": "recall@20% >= 0.60", "status": "pending"},
    {"id": "A3", "pathNode": "AE approval", "statement": "No record is written to the CRM without an AE approval", "kind": "deterministic", "evidence": "graph: the CRM write node sits only on the approved branch", "tool": "gw clay workflows graph get", "status": "pending"}
  ]
}
```

An assertion that needs something only some node types can do names it with a `cap:<id>` tag at the very start of its statement: `cap:run_id` (the Clay workflow run id), `cap:network` (an HTTP request), `cap:filesystem` or `cap:table_write`. Plan checks the tag against the type of the assertion's `pathNode`: no workflow node can provide `cap:run_id`, `cap:filesystem` or `cap:table_write` (a code node, for example, exposes only `get_input` and `transition_to` and has no network or filesystem), so an assertion that needs one must change rather than move to another node type; `cap:network` needs a tool, agent or workflow-function-call node. An unknown id fails Spec. Tag only a capability the assertion genuinely needs; a plain assertion needs no tag. Example: `cap:run_id: the ledger receipt records the Clay run id`.

Use 4–10 assertions: kinds `deterministic` (graph or config facts), `holdout` (scored on gold data), `judgment` (human or LLM review, used sparingly). For each assertion set `pathNode` to the exact planned node name a real row must reach to exercise that assertion. Choose the node on the relevant branch, not an easier upstream step. Every `holdout` needs a `threshold` (the score Verify must reach, like `recall@20% >= 0.60`), and `contract.json`'s `play` is `{{play}}` exactly. For each holdout name the exact client-relative gold file in `evidence`. `gw client gold` writes `gold/<name>.jsonl`; the client's existing sets are listed (names, entity types and record counts, never rows) in `{{clientDir}}/gold-index.json`, so use one of those names when it fits. A `.csv` reference is met by the `.jsonl` of the same name. When no set fits, name the file you need and Gate A asks the person for it.
