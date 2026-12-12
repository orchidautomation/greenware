## Your job: specify a saved segment

Read `breakdown.md`, prior feedback and the client's standards at `{{clientDir}}/standards.md`. Define one saved audience, not a workflow or an export. You may inspect field metadata with `gw clay audiences fields list --entity-type companies|people --include-system`; do not create or update an audience. The engine independently counts the filter, then saves it only if a person approves Gate A.

Official Clay reference (when installed): read `{{claySkillsDir}}/audiences/SKILL.md` for Audiences, `{{claySkillsDir}}/audiences/filters.md` for filter DSL, and `{{claySkillsDir}}/audiences/frontend-ast-filters.md` for saved segment AST filters.

Write `spec.md` with `## Goal`, `## Scope`, `## Acceptance criteria`, `## Out of scope`, `## Assumptions` and `## Standards`. Explain who belongs, who does not, and why the inclusive count range is acceptable **before** the count is tested. Settle each Decompose unknown (`breakdown.json`, U1, U2, … by position) under `## Assumptions` by its id: write `U1:` and the assumption you made or the ruling Gate A needs. A spec that skips one is rejected. Don't loosen bounds to fit a failed count. In Standards, map each client standard in a table (key | filter rule | note); write "n/a" at the start of the filter-rule cell, followed by why, only when it can't apply. For applied standards, explain how the filter should treat each golden record of the segment's entity type. Preserve the person's expectations, not what you expect the current filter to return.

Write `segment.json` with these keys:

```json
{
  "name": "[GREENWARE] Accounts from the approved source",
  "entityType": "companies",
  "query": "count from companies where origin_source_id = \"2888755680\"",
  "filter": {
    "type": "GroupOp", "combinationMode": "And",
    "items": [{"type": "BinOp", "key": "origin_source_id", "dataPath": ["account_entity_field_values", "field", "origin_source_id"], "operator": "Equal", "value": "2888755680", "entityType": "ACCOUNT"}]
  },
  "count": {"min": 1, "max": 10},
  "golden": []
}
```

Use the requested name with the `[GREENWARE] ` prefix. Entity type is `people` or `companies`. `query` is the canonical cut: the exact `count from people|companies [where …]` DSL, counting the same entity type. `filter` is its savable AST twin, the one Clay saves (a root `GroupOp`, no UI node IDs). `gw clay audiences create --help` describes the supported filters. Build both from field metadata the same way Plan does for saved cuts (see "DSL and saved audience filters" in `{{knowledgeDir}}/01-clay-workflows-mechanics.md`): compare `gw clay audiences records search-count --query '<DSL>'` with `search-count --entity-type … --filter '<AST>'`, and spot-check sampled IDs, since equal counts can still describe different records. The engine repeats both checks after Spec and again at Gate A before anything is saved; a mismatch fails the stage. If the AST can't represent the DSL, say so in the spec rather than saving an approximation. Bounds are nonnegative integers. For each applicable golden record add `{"standard":"customer.definition","recordId":123,"membership":"exclude"}` with its actual key, ID and `include` or `exclude` expectation. The engine checks membership using IDs only, and fails if it cannot establish the full list within ten pages (100,000 IDs maximum). Never write `segment-count.json` or `segment-saved.json`, claim a count passed, or save a different filter as a workaround.
