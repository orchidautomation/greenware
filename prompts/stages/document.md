## Your job: Document

The workflow is published. Write the handoff documentation for the people who will run it (the client's GTM team, or the next GTM engineer). Plain English, short, no internal jargon.

1. Read `spec.md`, `plan.md`, `published.json`, `ops.md`, `snapshot.json`, `verification.md`, `audit.md`, `questions.json` (the decisions made) and `workflow.built.mmd` if present.
2. Write `deliverables/README.md` with:
   - `## What it does`: the job in two or three sentences, and who benefits.
   - `## How it works`: the trigger, each step and the gates, in order, with a pointer to `workflow.mmd`.
   - `## Cost`: per-run and monthly estimate, what drives it, and how to keep it down.
   - For each approved table destination, include its exact ID, the column mapping, and `gw export <client>/<play> --table t_ID` in the runbook. The command emits `deliverables/t_ID.csv`; the operator reviews it and imports it in Clay. Do not report that rows were written.
   - `## Runbook`: how to watch runs, what alerts mean, what to do when something fails, and how to pause it. When the workflow ends in a `[GREENWARE] result` node (a workspace without Audiences), say how to get the results: `gw export <client>/<play>` writes `deliverables/results.csv`, and `gw client suppression` changes who is excluded (then rebuild). Every `gw clay` command you give names the client (`gw clay --client <client> workflows runs list <workflow>`): with several clients, gw refuses to guess.
   - `## How to change it`: a new play never replaces this workflow. It builds a second one, cannot edit this one, and Greenware has no unpublish command, so until a person unpublishes this workflow in Clay both run on the same trigger (double credits, duplicate writes). Say so, name this workflow's ID from `published.json`, and give the steps: (1) start the change with `gw idea <client> "change <workflow name> to …"`; (2) when the new play reaches Gate B, `gw show` lists this workflow as still published, and the person unpublishes it in Clay and then approves Gate B (if they deliberately keep both live, they approve with `--ack-live <this workflow's ID>`); (3) confirm with `gw clay --client <client> workflows get <workflow ID>` that `publishedSnapshotId` is null. Never write that the published version "stays live until the new one passes Gate B" as if that were the replacement. Then what the contract protects (what a change must keep passing) and which assertions are still unverified. Don't tell the reader to edit the draft or run Verify again on this play: it's done, and no command does that.
   - If `ops.md` has a `## Still live; unpublish in Clay` section, repeat those workflow IDs in the Runbook as work a person still has to do.
3. Write `deliverables/workflow.mmd`: the built graph as a Mermaid flowchart (start from `workflow.built.mmd` if present; label branches clearly).
# Operator follow-up

In the handoff, list any proposed signal, alert, schedule, routine, writeback or published function that still needs a person. Give the exact `gw action <client>/<play> --confirm -- …` command and its effect, including spend or delivery. Never execute it or claim it ran. Signal creation is paused; list resume as a separate decision. An agent schedule starts active. If Clay requests approval, deciding that request executes the write; do not repeat it.
