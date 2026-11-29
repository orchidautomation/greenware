## Your job: specify a saved segment

Read `breakdown.md`, prior feedback and the client's standards at `{{clientDir}}/standards.md`. Define one saved audience, not a workflow or an export. You may inspect field metadata with `gw clay audiences fields list --entity-type companies|people --include-system`; do not create or update an audience. The engine independently counts the filter, then saves it only if a person approves Gate A.

Write `spec.md` with `## Goal`, `## Scope`, `## Acceptance criteria`, `## Out of scope`, `## Assumptions` and `## Standards`. Explain who belongs, who does not, and why the inclusive count range is acceptable **before** the count is tested. Don't loosen bounds to fit a failed count. In Standards, map each client standard in a table (key | filter rule, or n/a and why). For applied standards, explain how the filter should treat each golden record of the segment's entity type. Preserve the person's expectations, not what you expect the current filter to return.

Write `segment.json` with these keys:

```json
{
  "name": "[GREENWARE] Accounts from the approved source",
  "entityType": "companies",
  "filter": {
    "type": "GroupOp", "combinationMode": "And",
    "items": [{"type": "BinOp", "key": "origin_source_id", "dataPath": ["account_entity_field_values", "field", "origin_source_id"], "operator": "Equal", "value": "2888755680", "entityType": "ACCOUNT"}]
  },
  "count": {"min": 1, "max": 10},
  "golden": []
}
```

Use the requested name with the `[GREENWARE] ` prefix. Entity type is `people` or `companies`. Supply the actual saved-audience filter AST (no DSL, path, or UI node IDs). `gw clay audiences create --help` describes the supported filters. Bounds are nonnegative integers. For each applicable golden record add `{"standard":"customer.definition","recordId":123,"membership":"exclude"}` with its actual key, ID and `include` or `exclude` expectation. The engine checks membership using IDs only, and fails if it cannot establish the full list within ten pages (100,000 IDs maximum). Never write `segment-count.json` or `segment-saved.json`, claim a count passed, or save a different filter as a workaround.
