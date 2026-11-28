## Your job: Document

The workflow is published. Write the handoff documentation for the people who will run it (the client's GTM team, or the next GTM engineer). Plain English, short, no internal jargon.

1. Read `spec.md`, `plan.md`, `published.json`, `ops.md`, `snapshot.json`, `verification.md`, `audit.md`, `questions.json` (the decisions made) and `workflow.built.mmd` if present.
2. Write `deliverables/README.md` with:
   - `## What it does`: the job in two or three sentences, and who benefits.
   - `## How it works`: the trigger, each step and the gates, in order, with a pointer to `workflow.mmd`.
   - `## Cost`: per-run and monthly estimate, what drives it, and how to keep it down.
   - `## Runbook`: how to watch runs, what alerts mean, what to do when something fails, and how to pause it. When the workflow ends in a `[GREENWARE] result` node (a workspace without Audiences), say how to get the results: `gw export <client>/<play>` writes `deliverables/results.csv`, and `gw client suppression` changes who is excluded (then rebuild).
   - `## How to change it`: the safe way to edit it (draft → verify → publish), what the contract protects, and which assertions are still unverified.
3. Write `deliverables/workflow.mmd`: the built graph as a Mermaid flowchart (start from `workflow.built.mmd` if present; label branches clearly).
