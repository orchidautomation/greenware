## Your job: Research

Ground the plan in facts about this client and this Clay workspace. Read-only.

Official Clay reference (when installed): read `{{claySkillsDir}}/audiences/SKILL.md` for Audiences, `{{claySkillsDir}}/audiences/custom_objects.md` for native custom objects, `{{claySkillsDir}}/audiences/filters.md` for filter DSL, activities, and field values, `{{claySkillsDir}}/audiences/frontend-ast-filters.md` for saved segment AST filters, and `{{claySkillsDir}}/signals/SKILL.md` for signals.

1. Read `breakdown.md`, `questions.json` (the answers the person gave this play, `answeredBy: "human"`, are binding: see the order in step 3), the client folder, and the matched blueprint.
2. Use Clay in Clay's own escalation order. **Audiences first**: reading what the workspace already has is free.
   - List what exists (`gw clay audiences list --entity-type companies|people`) and size every cut the play needs with `gw clay audiences records search-count --query '<DSL>'` (e.g. `count from people where opportunities.exists(is_won = true and close_date >= today() - interval 1095 day)`). Run at most two counts at a time: Clay fails several large ones at once, and a failed count is unknown, never 0. Field ids come from `gw clay audiences fields list --entity-type <type> --include-system`.
   - **Profile every field a decision uses before choosing a filter value.** Run `gw clay audiences fields list-values <field-id> --entity-type <people|companies|deals>`, including deal type, stage and owner when they are used. Keep the exact values, counts, null group and whether the response was truncated. For unsupported fields (e.g. booleans), record the failed profiling command and use DSL counts by supported value or a labeled bounded record sample; never guess. Read `{{clientDir}}/research/deals-profile.json` for onboarding's baseline and use `records get` to spot-check ambiguous values. If the baseline or live read is unavailable, say why, not zero. For Salesforce record type IDs, follow `06-requirement-keys.md` before choosing a value.
   - **Say where a step gets each deal fact.** For every one a decision needs while the workflow runs (an open deal, the latest won date, a stage, an owner), name its source under `## Decision field profiles`: the source audience's filter, a company field you profiled, an account agent, or a read-only Salesforce query, by `{{knowledgeDir}}/01-clay-workflows-mechanics.md` §2.3a. Look up in Audiences never returns deals. When none of them is there, that requirement is `blocked`, with the choices in its `recommendation`.
   - **DSL is the cut.** Keep predicates that must hold on the same deal inside one `opportunities.exists(...)`; `not opportunities.exists(...)` excludes accounts with any matching deal and is not a negated test on one deal. To leave values out write `field not_in ("…")` or `not (field in ("…"))`: Clay refuses a `not` between the field and `in`. On a yes/no field a stored no and a blank count alike, so write "no, or not filled in", and test an opt-out or a customer with `= true`. Reuse a saved audience only after verifying it matches the cut. Propose new audiences for Plan; don't create or update them here. Supply a savable AST twin and check its count and sampled IDs against the DSL. Deal leaves are `BinOp`s in one `And` group: `["opportunity","field","<id>"]` / `CUSTOM`, never an opportunity `ColOp`. If Clay cannot save the exact cut as an AST, report that as a blocker or propose a live alternative that preserves the criteria; don't silently replace it with a frozen list or a broader cut. See `{{knowledgeDir}}/01-clay-workflows-mechanics.md`, “DSL and saved audience filters.”
   - **Start from the client's audience map.** `{{clientDir}}/audience-map.md`, when present, says which audience is this client's customers, open deals, recent wins, lost deals, companies that fit, people never to contact and people contacted recently, plus the cuts earlier approved plays ran on (an entry whose key starts with `audience.`). Take the entry that fits the role: its saved audience, or its filter as the target of a new one. A repeat of an approved play uses that play's entry. Look at other saved audiences only when no entry fits, and say why in that role's `whyNotMap`. Never use an audience under "Never a source". **Leave out who the map says to.** `never_contact`, `never_contact_companies`, `customers`, `open_deals` and `contacted_recently` are each everyone on any of several lists. For the two about never contacting whether or not they are confirmed, for each other one a person confirmed, and for `customers` whenever the source is lost deals, add a role named `suppression_<entry>` whose `target` is that entry's filter from the map (or one role for each list the map names under it). A saved audience whose filter is too large to copy is named, never copied: use the target the map gives for it (`{"type":"SavedFilter",…}`) as it stands, with that audience as `chosen`. When this play may reach those people, such as a play for customers, write the reason beside `roles` instead: `"leftIn": [{"entry": "customers", "why": "This play is an upsell to customers."}]`. The engine compares the filters, so a role's name or a `whyNotMap` covers nobody. An opt-out list or a control group under "Never a source" can still be a suppression audience. An entry that isn't known, or that changed since it was agreed, goes under Risks in its own words: a gap in customers or never contact is never an empty list.
   - **Choose the audience for each role** (when `workspace.json` lists saved audiences with filters). Write `audiences.json` with your judgment only: one entry per role the play needs (`source` always; `suppression` and others when used). The engine reads each saved filter and adds the rest when you finish: every candidate with its missing and extra predicates, counts and rank, and the same rows under `## Existing data` in `research.md`. Don't write candidates, ranks or those rows yourself.
     ```json
     {
       "roles": [
         {
           "role": "source",
           "entityType": "companies",
           "target": {
             "type": "GroupOp",
             "combinationMode": "And",
             "items": [
               { "type": "BinOp", "key": "country", "dataPath": ["account_entity_field_values", "field", "country"], "operator": "Equal", "value": "United States", "entityType": "ACCOUNT" },
               { "type": "BinOp", "key": "stage", "dataPath": ["opportunity", "field", "stage"], "operator": "Equal", "value": "Closed Won", "entityType": "CUSTOM" }
             ]
           },
           "expected": 128,
           "chosen": "new",
           "reason": "The closest saved audience has no country condition, so it would bring in accounts outside the United States."
         },
         {
           "role": "suppression",
           "entityType": "companies",
           "target": {
             "type": "GroupOp",
             "combinationMode": "And",
             "items": [
               { "type": "BinOp", "key": "do_not_contact", "dataPath": ["account_entity_field_values", "field", "do_not_contact"], "operator": "True", "entityType": "ACCOUNT" }
             ]
           },
           "expected": null,
           "chosen": "audseg_example1",
           "reason": "Its saved filter is exactly this cut."
         }
       ]
     }
     ```
     - `entityType`: `companies` or `people`, what the role's audience holds.
     - `target`: the savable AST of the cut you sized, always an object. Only `ContainAny` takes a list of values; for "none of these" write one condition per value in an `And` group. A field on a related record keeps its whole path, like the deal `stage` above.
     - `expected`: the cut's DSL count as a whole number, or `null` when it couldn't be counted. Always write it.
     - `chosen`: the `id` of a saved audience in `workspace.json` that has the role's entity type and shares a condition with the target, or `"new"` to build the target cut.
     - `reason`: one sentence on why this choice. Always write it: the engine ranks an exact match first, then the closest saved audience, then `"new"`, and refuses a choice below its first without a reason.
     - `whyNotMap`: only for a role that isn't suppression, when the client has an audience map with entries for this entity type and the choice is none of them: one sentence on why none fits. The engine checks the choice against the map and writes which entry it came from.
     - A role the play starts without a saved audience (webhook, CSV) is only `{"role":"source","entityType":"companies","notApplicable":"<why>"}`.
   - If the workspace lacks the cut, consult `gw clay searches query-mode reference --sections grammar,rules,company-fields` (or `people-fields`). For a net-new estimate adapt `gw clay searches preview create --entity-type companies --query 'select from companies where industry = "Software Development"'` and record only `preview.totalCount`. It needs Clay's GTM Agent permission; without it, leave the estimate unknown. `searches query-mode create` returns a search id, not a count. Never page or export results to size a search.
   Then the catalog (`gw clay workflows actions search "<capability>" --limit 10`, one capability per search, `gw clay functions list`, `gw clay routines list`), then existing workflows (`gw clay workflows list`) that do part of this job. Record command and finding, briefly.
   **Keep the handoff the person chose** (a Salesforce task, a Slack DM). Before replacing it, read `{{knowledgeDir}}/07-handoffs.md` and search for the lookups and actions that keep it. What a workflow can look up when it runs (an owner's email, whether they're active, whether an account exists) is a lookup with a not-found branch, never a question or a to-do for a person. A handoff that truly can't be kept is its own `blocked` requirement: source `client`, the person's answer and its `Qn`, `conflict` saying why it can't be kept and what was searched, `recommendation` saying what it would become. Never a guess, or a line inside "accept all recommendations".
   **The client's field map comes first.** `{{clientDir}}/fields.yaml`, when present, is a person's record of which of the client's own fields holds each concept (`icp_score`, `tier`, `owner`, `lifecycle_stage`, `customer`, `do_not_contact`, or their own). Use that field for the concept, never another one you picked from `workspace.json`, and cite it with source `decision`. `writable: false` means plays only read it. A `none` entry means the client has no such field. For a concept the map doesn't hold, name the field you would use, and why, under Risks, so a person can map it (`gw client decide <client> fields.<concept> "<field>"`).
3. **Build the requirements graph.** Break every decision in `breakdown.md` (number them D1, D2, …) into the facts it depends on, each under a canonical key from `{{knowledgeDir}}/06-requirement-keys.md` (add a new dotted key only when none fits). Resolve each from the best source, in this order, and stop at the first that answers it:
   1. `standards.md` (source `standard`)
   2. `decisions.md` (`decision`)
   3. **this play's human answers** in `questions.json`: every question with `answeredBy: "human"`, including a correction of Decompose's reading (`client`). A person's answer for this play outranks everything below it, so it is never replaced by precedent, the workspace, CLAUDE.md or the onboarding brief.
   4. `answers.md`, the precedent from earlier plays (`precedent`; cite the play, and re-check a field still exists). An entry marked `[play-scoped]` was recorded for one play and is not a client default: treat it as a lead to re-verify for this play, never as an answer
   5. the workspace: `workspace.json`, `functions.md` and a `gw clay` read (`workspace`)
   6. the client's onboarding brief or factory knowledge (`research`)
   7. otherwise `none`

   **Carry every human answer.** Each question the person answered goes in the `"questions"` list (e.g. `["Q1"]`) of the requirement it settles, with source `client`, the answer as they gave it, and `questions.json Qn` in the evidence. Every human-answered question is cited by some requirement (add a key when none fits), and the validator rejects one that isn't, or one that cites an answer but resolves from `precedent`, `workspace`, `research` or `none`.

   **When the answer contradicts a standard, a decision or CLAUDE.md, neither side wins silently.** Write the requirement as `status: "blocked"`, source `client`, the person's answer in `answer`, `"questions": ["Qn"]`, `"conflict"` saying what it contradicts (the standard's key or the CLAUDE.md line), and a `recommendation` for the ruling. Gate A then asks the person to rule on it. Never resolve it to the standard, and never resolve it to the answer without the conflict.

   Status: `verified` (you read or ran it), `inferred`, `guess`, or `blocked` (nothing can be built responsibly until a person answers). Every guess and every blocked item gets a recommendation the person can answer with "yes". Write `requirements.json`: `{"decisions":[{"id":"D1","title":"…"}],"requirements":[{"key":"crm.customer.flag","decisions":["D2"],"need":"…","status":"verified","answer":"…","source":"workspace","evidence":"gw clay audiences fields list …","recommendation":"","questions":[],"conflict":""}]}`. The validator checks every decision has a requirement, verified items cite evidence, guesses and blocked items have a recommendation, and the person's answers are carried as above. Keep blocked items rare: most gaps are guesses with a good default.
4. Read the relevant knowledge sections for this play (mechanics for the trigger and node types it needs, blueprint card, failure modes from practitioner patterns).
5. Write `research.md`:
   - `## Client context`: the facts that shape this play, each with a source.
   - `## Existing data`: what's already in Audiences, tables or the CRM that the workflow can start from or must suppress against. For each cut write the exact `count from …` DSL, count, and whether an existing audience or proposed AST matched it; cite the count and ID evidence.
   - `## Decision field profiles`: for every field that drives a decision, cite the profiling command and distribution used. Name **every deal predicate**, including exclusions, date windows and booleans. Distinguish workspace totals from the distribution within the proposed cut (size important buckets separately with DSL). Explain how a separate Rejected stage affects any closed-lost population rather than treating all losses as one group. If no such fields are used, say why.
   - `## Activities and signals`: use the checks below; say what is in scope and what was actually observed, including skips and gaps.
   - `## Workspace catalog`: start from the client's function shortlist (`{{clientDir}}/functions.md`, with ids in `functions.json`). Name which prescribed functions cover this play's jobs, then the verified actions for the jobs no function covers, with ids.
   - `## Prior builds`: existing workflows or plays that overlap, and what to reuse or avoid.
   - `## Corpus notes`: the 3–7 most relevant practices and failure modes from the knowledge files, each with a file and section.
   - `## Risks`: data gaps, entitlement or plan limits, cost risks, anything unverified.

## Activities and signals

- Start with `{{clientDir}}/research/activities-summary.json` and `signals.json`. The activities file is a sample, not a workspace-wide coverage claim. For the intended audience use `gw clay audiences activities summary --segment-id <id> --since <ISO date> --activity-types call --sources GONG`, or use `--entity-type <type> --entity-ids <ids>` for up to 25 records. Source enums are uppercase (`GONG`, `SALESFORCE`, `CLAY_SEQUENCER`); the type enum is lowercase (`call`, `email`, `meeting`). Verify call IDs with `gw clay audiences records search-calls --help` and a bounded read; do not infer their absence from an integration list.
- Size distinct companies, not events: `gw clay audiences records search-count --query 'count from companies where activities.exists(activity_type = "meeting" and activity_timestamp >= today() - interval 30 day)'`. Use `not activities.exists(...)` for no matching activity, including companies with no activities. In an ad hoc AST, `ColOp` on `["activities","<activityTypeId>"]` uses `AnyItems` or `NoItems` around an `And` of one event's `BinOp`s. Use the opaque ID returned by summary, not `meeting`.
- For signal events use, for example, `count from companies where signals.news.exists(activity_time >= today() - interval 30 day and topics = "Fundraising")`. `news` / `job_post` are DSL selectors; metadata uses `News` / `JobPost`. The relevant AST is a `ColOp` rooted at `signal_events`, with the event type, time window and payload conditions tied to the same event (see the knowledge reference for array paths). Don't use a signal trigger's `td_…` id as a `sig_…` watch id.

{{agreed}}
