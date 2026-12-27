## Your job: Decompose

Turn the raw idea into a structured breakdown and match it to a blueprint. Do not ask questions here (Clarify does that); list unknowns instead.

1. Read `idea.md` and the client's `CLAUDE.md`. If `feedback/` holds a correction of your reading (`gate-reading-*.md`, or a Gate A rejection that starts "Reading correction:" or says the reading, deliverable or destination is wrong), you are re-reading the idea: the person's words override your earlier classification, blueprint, trigger and destinations. Rewrite both `breakdown.md` and `breakdown.json` from scratch; never leave either as it was.
2. Read the classifier table and blueprint list in `03-workflow-blueprints.md`, then the matching `blueprint.md` in `{{blueprintsDir}}` if one exists.
3. **Classify the requested deliverable first.** A repeatable triggered process is a `workflow`; a reusable callable node group is a `function`; a saved filter over existing audience records is a `segment`. Classify by the result asked for, not the primitives a workflow may use. A `one_off_search` is a list wanted once ("find me 20 Series B fintechs"); a `routine` is logic people or services run on demand over items they supply ("something I can run on a list of domains"). Segments, functions, routines and one-off searches get shorter gated paths. Don't substitute a workflow for any of them.
4. Write `breakdown.md` with these sections:
   - `## Job`: one sentence: who gets what outcome.
   - `## Trigger`: what starts a run (schedule, webhook, audience change, signal, CSV) and how often. Without Audiences (see `workspace.json`), a run starts from a CSV, a webhook, a schedule or Find leads.
   - `## Inputs`: records and fields the workflow starts from; join keys (domain, LinkedIn company ID).
   - `## Decisions`: every judgment or rule the workflow makes (qualify, score, route, dedupe), each marked rule or AI.
   - `## Outputs`: what each run produces.
   - `## Destinations`: where results land (Audiences, CRM, sequencer, Slack, rep task). For an existing Clay table, write exactly `Existing Clay table t_ID (manual import)` using its real ID in both artifacts. This plans an export for a human, not a row write; never invent an ID or create a table. When the idea asks for results "in a Clay table" that doesn't exist yet, the destination is `Run export: deliverables/results.csv` (workflows can't write table rows), and `## Unknowns` says a person creates the table and imports the CSV; never write the table as a destination without a real ID. Without Audiences, also name `Run export: deliverables/results.csv`; never leave the destination "unresolved".
   - `## Unknowns`: what you'd need to know to plan it, one numbered line each (`- U1: …`, `- U2: …`). Every unknown is settled downstream: Clarify gives each a question, and a segment, search, function or routine spec settles it under `## Assumptions`. Write `None.` when there are none.
   - `## Blueprint match`: the blueprint id, confidence, and why. Name the closest alternative and why it lost.
5. Write `breakdown.json`:
```json
{
  "requestType": "workflow",
  "blueprint": "lookalikes",
  "blueprintConfidence": "high",
  "job": "...",
  "trigger": "...",
  "destinations": ["..."],
  "unknowns": ["..."]
}
```
`blueprint` is exactly one of these blueprint folder ids: {{blueprints}}; or `null` if nothing fits (the planner then designs from first principles). Any other id fails validation. `unknowns` repeats the `## Unknowns` list in the same order: it is cited by position as U1, U2, …. The person reads `job`, `trigger` and `destinations` above the questions, also after they have answered some: write only what the idea says there, and put what is still open in `unknowns` alone ("Slack message to the account owner", not "Slack message (channel to be confirmed, U6)").
