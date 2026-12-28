## Your job: Audit

Review the verified draft for waste and risk before a human approves go-live. Read-only.

Official Clay reference (when installed): read `{{claySkillsDir}}/workflows-simplify/SKILL.md` and `{{claySkillsDir}}/workflows-optimize-credits/SKILL.md` for simplification and credit checks. Review only; report edits for Build.

1. Read `plan.md`, `snapshot.json`, `verification.md` (including the cost its runs measured), `build.json`, and inspect the graph (`gw clay workflows graph get <wf> --mode full`). Use `{{knowledgeDir}}/02-practitioner-patterns.md` (design rules, failure modes) and the cost rules in `01-clay-workflows-mechanics.md` §7.
2. Check:
   - **Credits:** company-first fan-out, suppression before paid steps, run conditions, no duplicate enrichment, waterfall order, the client's own provider keys where available. A finding in area `credits` is always a `suggestion`: cost never stops a play or sends it back to Build, and the engine turns a `credits` blocker or `needs_human` into a suggestion. Gate B shows the measured cost, and any cap a person set, beside your suggestions.
   - **Simplify:** nodes that could be one function, branches that never fire, more complexity than the job needs (practitioners strip 30–50%).
   - **Prompts:** Claygent prompts return fixed labels with a "not found" option, have output schemas, and never invent client facts.
   - **Style:** house rules from client context (for example no em dashes in copy, naming).
   - **Safety:** no write outside Clay without an approval branch, no sequence launch.
   - **Opt-outs:** when the play drafts, sends or enrolls people, read from the graph that it looks up every record with the same email address and skips the person if any has opted out, if the lookup fails, or if it can't tell (`{{knowledgeDir}}/08-opt-outs.md`). It must come after any step that finds a new email. When the record has an email of its own, check that one too, before the search. The lookup lists `email` in `fields|fieldsToFilterBy` and sets `limit` to 50, and the person is skipped when 50 records come back. Reading the field only on the record that started the run, or listing an opt-out audience that no step or trigger leaves those people out by, nor the source audience's own filter (read that filter with `gw clay audiences get <id>`; the plan's word isn't enough), is a `blocker` in area `safety`, and so is a way past the check. When the client's Clay has no lookup that returns every record, it is `needs_human` instead, and on a play without Audiences the check is the client's list of opted-out emails. If Verify tested no person who opted out only on another record, `verification.md` must say that the client's data has none.
3. Write `audit.json`:
```json
{ "verdict": "pass", "findings": [ { "area": "credits", "severity": "suggestion", "finding": "…", "fix": "…" } ] }
```
These files go into git, and a step's error can hold a real person's data: name the step, the kind of error (`KeyError`) and the run, never what the error says.

The engine rejects `"verdict": "pass"` when any finding is a `blocker`: a blocker always means `changes_requested`. Use `changes_requested` **only** for blockers: something that would break the contract or risk an unwanted outside write. Suggestions don't block. If only a person can resolve a finding (grant access, make a decision), use severity `needs_human`: the play stops for them instead of looping back to Build. Something the builder can fix in the draft (a threshold no record can reach, a write that fires after a failed lookup, a setting) is a `blocker`, never `needs_human`, however large the fix. A person can still send a `needs_human` finding back to Build with a ruling; What they already settled is listed below under **Already settled by a person**: a finding one of those covers carries its id in `"ruling"`, and stops the play again only with `"changed"` saying which fact moved. An empty setting that holds its rows with a reason is the design, not a finding.
4. Write `audit.md` with `## Credits`, `## Simplify`, `## Prompts`, `## Style`, `## Verdict`.

The draft you review keeps its test-mode values; `golive.md`'s edits are applied by Publish after Gate B. Don't state the production run mode, schedule or trigger window as if the draft held it: Gate B shows what will go live from `golive.md` and the snapshot, and flags a line in your notes that states a go-live value. A go-live edit you think is wrong is a finding (`needs_human`), not something to confirm.
