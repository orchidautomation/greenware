## Your job: Decompose

Turn the raw idea into a structured breakdown and match it to a blueprint. Do not ask questions here (Clarify does that); list unknowns instead.

1. Read `idea.md` and the client's `CLAUDE.md`.
2. Read the classifier table and blueprint list in `03-workflow-blueprints.md`, then the matching `blueprint.md` in `{{blueprintsDir}}` if one exists.
3. **Classify the request type first.** Is this a repeatable/triggered **workflow**, a **one_off_search** ("find me 20 Series B fintechs"), a reusable **function**, or a **segment** of existing records? Practitioners' most common failure is an agent asked for a workflow that runs a one-off search instead. Only `workflow` continues in this factory.
4. Write `breakdown.md` with these sections:
   - `## Job`: one sentence: who gets what outcome.
   - `## Trigger`: what starts a run (schedule, webhook, audience change, signal, CSV) and how often. Without Audiences (see `workspace.json`), a run starts from a CSV, a webhook, a schedule or Find leads.
   - `## Inputs`: records and fields the workflow starts from; join keys (domain, LinkedIn company ID).
   - `## Decisions`: every judgment or rule the workflow makes (qualify, score, route, dedupe), each marked rule or AI.
   - `## Outputs`: what each run produces.
   - `## Destinations`: where results land (Audiences, CRM object and fields, sequencer, Slack, rep task). Never a Clay table. When `{{clientDir}}/workspace.json` says `audiencesAvailable: false`, results go to `Run export: deliverables/results.csv` (plus any connected CRM or sequencer); write that exact destination, never "unresolved".
   - `## Unknowns`: what you'd need to know to plan it. Clarify turns these into questions.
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
`blueprint` is the blueprint folder id, or `null` if nothing fits (the planner then designs from first principles).
