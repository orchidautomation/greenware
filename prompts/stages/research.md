## Your job: Research

Ground the plan in facts about this client and this Clay workspace. Read-only.

1. Read `breakdown.md`, `questions.json` (the human answers are binding), the client folder, and the matched blueprint.
2. Use Clay in Clay's own escalation order. **Audiences first**: reading what the workspace already has is free.
   - List what exists (`gw clay audiences list --entity-type companies|people`) and size every cut the play needs with `gw clay audiences records search-count --query '<DSL>'` (e.g. `count from people where opportunities.exists(is_won = true and close_date >= today() - interval 1095 day)`). Field ids come from `gw clay audiences fields list --entity-type <type> --include-system`.
   - Reuse an existing audience when it already is the cut. When it isn't, save the cut: `gw clay audiences create --entity-type <companies|people> --name "[GREENWARE] <play>: <cut>" --description "<what and why>" --filter <file in this folder>.json`. It's free and changes no records. The name must start with `[GREENWARE]`, and you may update only audiences the factory created. The filter is an AST, not DSL: `gw clay audiences create --help` has the reference. Record fields use `dataPath ["account_entity_field_values","field","<id>"]` (ACCOUNT) or `["contact_entity_field_values","field","<id>"]` (CONTACT), and deal fields use `["opportunity","field","<id>"]` (CUSTOM). Before you save a filter, check it counts what the DSL counted (`search-count --entity-type <type> --filter <file>`).
   Then the catalog (`gw clay workflows actions search "<capability>" --limit 10`, one capability per search, `gw clay functions list`, `gw clay routines list`), then existing workflows (`gw clay workflows list`) that already do part of this job. Record command and finding, briefly.
3. **Build the requirements graph.** Break every decision in `breakdown.md` (number them D1, D2, …) into the facts it depends on, each under a canonical key from `{{knowledgeDir}}/06-requirement-keys.md` (add a new dotted key only when none fits). Resolve each from the best source, in this order, and stop at the first that answers it:
   1. `standards.md` (source `standard`)
   2. `decisions.md` (`decision`)
   3. `answers.md`, the precedent from earlier plays (`precedent`; cite the play, and re-check a field still exists)
   4. the workspace: `workspace.json`, `functions.md` and a `gw clay` read (`workspace`)
   5. web or knowledge research (`research`)
   6. the client's own words in `questions.json` (`client`)
   7. otherwise `none`

   Status: `verified` (you read or ran it), `inferred`, `guess`, or `blocked` (nothing can be built responsibly until a person answers). Every guess and every blocked item gets a recommendation the person can answer with "yes". Write `requirements.json`: `{"decisions":[{"id":"D1","title":"…"}],"requirements":[{"key":"crm.customer.flag","decisions":["D2"],"need":"…","status":"verified","answer":"…","source":"workspace","evidence":"gw clay audiences fields list …","recommendation":""}]}`. The validator checks every decision has a requirement, verified items cite evidence, and guesses and blocked items have a recommendation. Keep blocked items rare: most gaps are guesses with a good default.
4. Read the relevant knowledge sections for this play (mechanics for the trigger and node types it needs, blueprint card, failure modes from practitioner patterns).
5. Write `research.md`:
   - `## Client context`: the facts that shape this play, each with a source.
   - `## Existing data`: what's already in Audiences, tables or the CRM that the workflow can start from or must suppress against, with counts and fill rates. List each cut by audience id (existing or `[GREENWARE]`) with its count.
   - `## Workspace catalog`: start from the client's function shortlist (`{{clientDir}}/functions.md`, with ids in `functions.json`). Name which prescribed functions cover this play's jobs, then the verified actions for the jobs no function covers, with ids.
   - `## Prior builds`: existing workflows or plays that overlap, and what to reuse or avoid.
   - `## Corpus notes`: the 3–7 most relevant practices and failure modes from the knowledge files, each with a file and section.
   - `## Risks`: data gaps, entitlement or plan limits, cost risks, anything unverified.
