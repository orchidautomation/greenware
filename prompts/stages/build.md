## Your job: Build

For each Gate A-approved `destination:t_ID` in `prereqs.json`, build one code node named exactly `[GREENWARE] result t_ID` whose output is a flat object keyed by the destination columns. A person uses its CSV; never add a direct table write. For an approved source, read only that table, e.g. `gw clay tables rows list t_ID --limit 10`. A table function's `tableId` refers to the function; it is not permission to read its rows.

Use the exact `pathNode` names from the contract. After gate feedback, a changed markdown file is not a Clay change: apply the requested draft edit through `gw clay` and read it back. If the feedback only calls for new test runs, say that it belongs at Verify; do not make an unrelated edit just to pass validation.

Build the **draft** Clay Workflow that `plan.md` describes, through `gw clay`. Build is the only stage that edits the draft, and the engine records what you leave: every trigger's settings (`triggers get`: schedule, `skipWhileRunsActive`, `batchProcessing`, data source) and a fingerprint of every node go into the signed `snapshot.json`, and Gate B and Publish compare them with the live draft. Set trigger settings now, read them back with `gw clay workflows triggers get <trg>`, and never change them later in this play except on a fix loop. `workflows update` takes only `--name` and `--description`; the budget (`--budget-id`) and `--on-node-failure` are set by a person in Clay, so name the budget you chose in `build.md`. `audiences update --filter` on a Gate A audience is refused: the cuts are the ones the person approved. Never publish, enroll, or run the full workflow: Verify does full testing, and publishing happens only after Gate B. For focused checks, you may use `workflows code test --file <play-file>` or `workflows nodes test <wf> <node> --inputs <file>` on your own unpublished draft. Only test nodes that cannot write outside Clay. Fit the test in Build's 10-credit allowance, don't start another until the node run settles, and leave additional tests to Verify. If Clay asks for approval, `gw clay approvals approve <aar_id>` can approve only your own pending single-node test.

Official Clay reference (when installed): read `{{claySkillsDir}}/workflows/SKILL.md` for the workflow CLI and `{{claySkillsDir}}/workflows-discover-actions/SKILL.md` for action discovery and schemas.

For an Audiences ledger, map the shared fields in `05-field-lessons.md` P1 to their approved IDs in `setup.json`. If both entity types use the same name, look up `people:<name>` or `companies:<name>`. Write short status codes and the run receipt, never previews, drafts, loss records or probes. Keep that detail in run outputs or send it to the approved CRM task or Slack destination. Test runs must not overwrite live holds or advance the live cooldown.

1. Read `plan.md`, `spec.md`, `contract.json` (frozen; don't edit it), `research.md`, `setup.json` if present (the ids of the fields, audiences and records the engine created from `prereqs.json` at Gate A: use exactly these, never create or rename them), and in `{{knowledgeDir}}/01-clay-workflows-mechanics.md` §5 (the build loop) plus the node and trigger sections for the types you need. If `feedback/` has `gate-B-*.md`, `verify-*.md`, or `audit-*.md` files, you're on a fix loop: open `build.json` for the existing workflow id, fix every item in the **same** workflow, and don't create a new one.
2. Before writing any node, get its real shape: `gw clay workflows actions search "<capability>" --limit 10` / `gw clay workflows actions schema <packageId> <actionKey>` for tool nodes, `gw clay functions get <id>` for function nodes, `gw clay workflows nodes insert --help` for Classify. Never invent `inputSchema` properties or provider names.
3. Build in this order, one command at a time. Put each JSON payload in a file in the play folder (`build/<step>.json`) and pass `--input build/<step>.json`.
   1. `gw clay workflows create --name "<concise name>"`
   2. `gw clay workflows triggers create <wf> --input build/trigger.json`, then wire the first node from the trigger's `workflowNodeId`
   3. `gw clay workflows nodes create <wf> --input build/<node>.json` for each node, with `"incomingEdges": [{ "sourceNode": "<id>" }]`. The write side uses `sourceNode`, never `sourceNodeId`.
   4. Every conditional gets an `isDefaultRoute: true` fallback edge (never `defaultTargetNodeId`). Every tool node gets exactly one `tools` entry. A Claygent node gets `agentName` and `agentPrompt` in the **same** call.
   5. After **every** `nodes update`, read the node back (`gw clay workflows nodes get <wf> <node>`) and check its edges. `incomingEdges` is a full replacement, so an edge you leave out is deleted. The engine checks you did this.
   6. `gw clay workflows graph validate <wf>` must say `valid: true`. Through `gw clay` an invalid graph exits 2 with `error.code` `validation_error`; read `errors[]` on stdout, fix each, and validate again. Then use `gw clay workflows diagram <wf>`. The engine collects the draft credit estimate once after Build; don't retry an unavailable estimate or substitute a guess.
4. Write `build.json`:
```json
{ "workflowId": "wf_…", "workflowName": "…", "triggerIds": ["trg_…"],
  "nodes": [{ "id": "nd_…", "name": "…", "nodeType": "tool" }],
  "claims": ["A1", "A4"], "notes": "…" }
```
`claims` lists the contract assertions you believe the graph satisfies. They are claims: only Verify decides.
   7. When `.greenware/context/client/workspace.json` says `audiencesAvailable: false`: use no `gw clay audiences` command and no Write to Audiences node. Each suppression list in `plan.md` becomes a code node named `[GREENWARE] suppress: <name>` whose `code` is `.greenware/context/client/suppression/<name>.py` **verbatim** (input `domain` or `email`; outputs `suppressed`, `key`). The workflow ends in a code node named `[GREENWARE] result` whose output holds the columns of `deliverables/results.csv`, on every route, including rejections. The validator checks `build.json` for it.
5. Write `build.md` with `## Built` (what exists and where, in plain English), `## Deviations from plan` (and why), and `## Open issues` (anything Verify should look at hard).

After you stop, the engine validates the graph itself and records the exact snapshot for review.
