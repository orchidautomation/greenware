## Your job: Build a workflow function

Read the approved `spec.md` and frozen `contract.json`. Build only the reusable input → output logic they describe. **Never publish the parent workflow, publish the group, test, or launch a trigger.** Use `gw clay` for every Clay call.

Official Clay reference (when installed): read `{{claySkillsDir}}/workflows/SKILL.md` for the workflow CLI, `{{claySkillsDir}}/workflows/data-passing.md` for input/output wiring, and `{{claySkillsDir}}/workflows-discover-actions/SKILL.md` for action schemas.

1. Create a new, unpublished parent draft for this play (`gw clay workflows create --name …`); on a fix loop, reuse its own draft and fix the reported issues. Check action schemas and available primitives before configuring nodes. Create a trigger suitable for safe, real-source test rows. Don't add outside writes or start a source just to obtain test data.
2. Wire the nodes, including the trigger's `workflowNodeId`. After every `workflows nodes update`, get the node back and check its edges: `incomingEdges` is a full replacement. Read `{{knowledgeDir}}/01-clay-workflows-mechanics.md` for node inputs and graph constraints.
3. Use `gw clay workflows groups create <wf> --node-ids <n1>,<n2> --name "<job>"` for the function body. It must be one connected group of at least two executable non-trigger nodes. Don't include Repeat nodes. Keep the test harness outside it. Read back `workflows graph get <wf>` and match `summary.nodeGroups[].id` and its members to the group you just created (`nodeGroup.id`). Reuse that group on a fix loop. `workflows graph validate <wf>` must return `valid:true`.
   On Clay CLI 1.32+, when editing an existing workflow function draft's output contract, inspect it with `gw clay workflows get-outputs <wf>` and update output fields and bindings (`outputSchema` + `outputRefs`) on the draft with `gw clay workflows upsert-outputs <wf> --input <file>` (merges named outputs) or `gw clay workflows set-outputs <wf> --input <file>` (replaces all outputs). These edit the draft only (no publish; inputs are unchanged).
4. Write `build.json` with `workflowId`, `workflowName`, `functionGroupId`, `triggerIds`, `nodes` (each member's `id`, `name`, `nodeType`), and `claims` (assertion IDs, not verdicts). In `build.md` use **## Built**, **## Deviations from plan**, and **## Open issues**. Name the parent, group, and input/output boundary explicitly.

The engine checks ownership and signs the source snapshot with the exact group and members. A regular published workflow or a table function is not a substitute.
