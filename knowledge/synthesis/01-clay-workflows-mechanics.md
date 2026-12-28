# 01 — Clay Workflows: mechanics reference for builder and QA agents

Ground truth for how Clay Workflows work mechanically, compiled from Clay's official agent plugin skills, the generated `clay --help` tree, developers.clay.com, and Clay's blog and changelog. Builder agents use it to build without guessing. QA agents use it to check a build.

**Path abbreviations used in citations** (all relative to `knowledge/`):

| Abbrev | Path |
|---|---|
| `S/` | `clay-official/agent-plugins/clay/skills/` |
| `WF/` | `clay-official/agent-plugins/clay/skills/workflows/` |
| `CLI §x` | `clay-official/cli-reference.md`, section `## clay x` |
| `DEV` | `clay-official/developers/llms-full.txt` |
| `HOOK` | `clay-official/agent-plugins/clay/hooks/approve-cli.sh` |
| `BLOG/` | `web/clay-and-kiln/` |

**Conventions.** `[inferred]` marks a statement I derived and did not read directly. Where a flag or field shape is not documented, check `gw clay <cmd> --help`. Plugin version read: `clay-cli-v1.39.0`; its minimum CLI is 1.33.0 (`clay-official/agent-plugins/clay/cli-min-version`), and Greenware pins CLI 1.39.0. Greenware checks the exact version in its generated command catalog. Some features are enabled per workspace (Classify, merge nodes, message nodes, rep tasks, list mode, native waterfalls, Find leads triggers, run analysis, account agents, saved views). Always handle a "not enabled" rejection the way each section says.

---

## 1. Mental model

Sources: `WF/SKILL.md`, `WF/publishing.md`, `S/workflows-snapshots/SKILL.md`, `DEV` (Workflows Alpha, Functions vs. Workflows, Execution model), `BLOG/clay-com-blog-introducing-workflows.md`, `BLOG/clay-com-blog-the-story-of-clay-workflows.md`, `S/clay/SKILL.md`, `S/workflows-vs-tables/SKILL.md`.

### 1.1 Objects

| Object | What it is | Id shape | Key facts |
|---|---|---|---|
| **Workflow** | A named graph of nodes and edges plus triggers. Clay calls it its "orchestration layer". | `wf_…` | Has a `type`: `null` (general), `audience_enrichment`, `account_agents`, `find_people`, `find_companies`, `play`. It can carry a `budget` and an `onNodeFailure` default (`continue_empty` or `fail_run`). (`CLI §workflows get`) |
| **Node** | One step. Its type is **fixed at create** and cannot be changed later. | `wfn_…` | The writable shape varies by node type and is resolved per workspace. Read an existing node first (`nodes get`, then use `.node`). |
| **Edge** | A directed connection, stored as the **target** node's `incomingEdges` | — | Conditional edges carry `ruleId`, `routeId`, `transitionId` or `isDefaultRoute`. |
| **Trigger** | The entry point. It has a trigger row (`trg_…`) and a canvas node (`workflowNodeId`). | `trg_…` | A trigger may have **zero or one** direct outgoing edge, never more. |
| **Draft** | The current editable graph. Every edit changes the draft. | — | A workflow that was never published is still a first draft. |
| **Snapshot** | An immutable, content-addressed (SHA-256) freeze of the whole graph | snapshot id | Taken automatically after each graph-mutating node edit and at the start of every run. Identical states share one hash. |
| **Published version** | A snapshot marked as a numbered release (`V{n}`, optional name) | `publishedVersion.id` | Becomes the **live** graph. Publishing is the only way a trigger goes live for the first time. |
| **Run** | One execution, usually one record | `wfr_…` | Each run is pinned to the snapshot it started on, so later edits never affect runs already in flight. |
| **Step** | One node's execution inside a run | `stepId` | Inspect with `runs get --verbose` and `runs steps`. |

### 1.2 Draft vs live (the core rule)

- Editing changes **only the draft**. Live automation (audience, schedule, webhook, signal, Find leads) keeps running the **published** version until you run `clay workflows publish` again. (`WF/publishing.md`)
- `snapshots restore` replaces the **draft only**. It does not publish. Restore is not publish.
- A trigger you create or edit stays inert until the workflow is published. There is no per-trigger "set live" action. You can pause or resume an existing trigger with `triggers update --input '{"status":"paused"|"live"}'`, and that call must carry the status field alone.
- **Exceptions that apply immediately, with no publish:**
  - A trigger's `dataSource` (for example a Find leads search query) is not part of a version. Changing it with `triggers update` takes effect on the next run. Confirm with the user before changing it on a live trigger.
  - A `csv_upload` trigger is live from creation, and `csv run` always executes the **current draft**.
- Scheduled-trigger settings (`scheduleConfig`, `skipWhileRunsActive`, `batchProcessing`) take effect **on publish**. Until then the trigger keeps its published settings. (`CLI §workflows triggers update`)

### 1.3 How Workflows relate to the other Clay primitives

| Primitive | Relationship to Workflows | Buildable via CLI? |
|---|---|---|
| **Tables** | The legacy orchestration surface. Workflows replace table-based orchestration with no 50k-row limit, typed branching, and code. A table can call a workflow with the "Invoke Workflow" action (`clay_table` trigger). | **No.** Tables cannot be created or edited from the CLI. Existing tables can be read with `clay tables columns get` and `clay tables query-live`. Rebuilding a table as a workflow means rebuilding its **logic**; the data is not migrated. (`S/workflows-vs-tables/SKILL.md`, `WF/table-primitives.md`) |
| **Functions (table functions)** | Reusable logic built in the Clay UI. A workflow calls one from a **tool node** with `{"toolType":"clay_function","tableId":"<functionId>"}`. | **Invoke only.** Custom functions cannot be built from the CLI or API. (`S/clay/SKILL.md`) |
| **Workflow functions** (`subworkflow`) | A published workflow that other workflows call through a `subworkflow_call` node (`subworkflowId` = the function's workflow id). Create one with `clay workflows groups publish-as-function`. On Clay CLI 1.32+, inspect and edit a function draft's outputs (`outputSchema` + `outputRefs`) with `workflows get-outputs`, `workflows upsert-outputs`, and `workflows set-outputs` (draft-only; inputs stay unchanged). | **Yes**, when functions are enabled. Publishing an ordinary workflow or registering it as a routine does **not** make it a workflow function. |
| **Routines** | The runnable wrapper: `function:<tableId>` or `workflow:<workflowId>`. Register with `clay routines create workflow <wfId> --name …`, then run with `clay routines runs start` (1–100 inline items, or JSONL bulk). The workflow needs a **manual trigger**; its `inputSchema` becomes the routine's inputs. A Greenware routine play registers its own published workflow function this way, as an engine step after Gate B; it never builds table (function) routines. | Yes. (`WF/SKILL.md` "Running a workflow as a routine", `S/routines/SKILL.md`) |
| **Audiences** | The data layer and source of truth for people, companies and deals. Workflows trigger on segments or segment schedules, and write back with Write to Audiences (`upsert-audiences-record`). | Segments are created with `clay audiences create`. In Clay, fields are created with `clay audiences fields create` (`WF/audiences.md`); in Greenware, `clayx` marks it `schema`-class (denied to stage agents — declare new fields in `prereqs.json` so Gate A creates them after approval). |
| **Signals** | Watches (`sig_…`) that emit events. A workflow reacts with an `audience_signal` trigger bound to the **underlying `signal.id`**, not the `td_…` trigger-definition id. | `clay signals …` (create, update, pause and resume need approval). (`S/signals/SKILL.md`) |
| **Sequences** (Sequencer) | A workflow enrolls a person with Enroll in sequence (`enroll-lead-in-sequence`), which sends **real email**. Publishing a workflow can also launch the draft sequences it references. | `clay sequences …` (hidden in some products; check `clay sequences --help`). (`S/workflows-sequence-enrollment/SKILL.md`) |
| **Schedules** (agent) | Recurring **agent prompts**, at most daily, at most 20 per workspace. Not the same as a scheduled workflow. | `clay schedules …`. Use a scheduled **trigger** to run a workflow on a cadence. (`S/schedules/SKILL.md`) |
| **Search** | Finds net-new people and companies. Inside a workflow, a **Find leads** trigger (`action_source_scheduled`, `dataSource.kind: "cpj_criteria"`) runs a search and starts one run per hit, where the workspace has it enabled. | Yes, where enabled. **Gotcha:** `S/workflows-vs-tables/SKILL.md` still says "Workflows doesn't support search as a source yet." That is stale relative to the CLI help, which documents Find leads triggers. Treat it as workspace-gated. [inferred] |

**Sizing a net-new search.** In [Clay's public search API](https://developers.clay.com/searches/advanced), `searches query-mode reference` gives the grammar; `create --query 'select from …'` returns only a search id and source type. It rejects count-mode queries. `run <searchId>` advances a quota-metered record iterator, even with `--limit 1`; it is not a preview. For an estimate use `gw clay searches preview create --entity-type people|companies --query '<matching select query>'`. The [official CLI 1.39.0](https://www.npmjs.com/package/@clay-run/cli/v/1.39.0) documents a Clay criteria preview with `totalCount` and sample rows. Greenware exposes only the count and does not permit paid Google Maps previews. Clay restricts preview creation to GTM Agent credentials: an unavailable estimate is unknown, not zero. For records already in Audiences use `audiences records search-count` instead.

**Clay's escalation order for agents** (`S/clay/SKILL.md`): Audiences (free, already owned) → Search (net-new) → Routines (existing managed or custom function) → **Workflows** → Tables (read only). Clay's guidance for its own agent is to build a workflow "only when an existing routine genuinely can't do it": embedded code, batches over 100k rows, step-level run inspection, or stitching inputs from several sources. For a factory whose deliverable is a workflow, check first for a managed function or routine that can serve as a node inside the workflow.

**Existing tables in Greenware.** Inventory metadata (`tables list/get`, `columns list/get`) does not authorize reading rows. A workflow may declare `source:t_ID` and/or `destination:t_ID` in `prereqs.json`. Each needs its own Gate A `--allow-table` flag. Build and Verify can then read the named source with `tables rows list/get` or single-table `query-live` (ID first); the synced `tables query` supports joins and is not scoped this way. For runtime input, identify the actual trigger, such as a CSV upload or a table's already configured **Invoke Workflow** action. A destination requires an existing regular table: emit its columns from a dedicated `[GREENWARE] result t_ID` code node and hand off `gw export <play> --table t_ID` for human import. No table, column, or row is created by Greenware. Clay's [tables-cli](https://github.com/clay-run/agent-plugins/blob/main/clay/skills/tables-cli/SKILL.md) documents read-only row access; its [workflow table primitives](https://github.com/clay-run/agent-plugins/blob/main/clay/skills/workflows/table-primitives.md) explicitly rule out appending rows with `route-row`.

### 1.3a Workspaces without Audiences

Some Clay plans don't include Audiences from the CLI, MCP or API: every `clay audiences …` call fails with `plan_upgrade_required` (exit 1, "do not retry"). `gw client refresh` records this as `audiencesAvailable: false` in `workspace.json`. Plays still build on Workflows and Functions, as follows:

| Atom | With Audiences | Without Audiences |
|---|---|---|
| Source (what a run starts from) | segment or segment schedule | `csv` trigger (`clay workflows triggers csv run`, rows from a CRM export), `webhook` (the CRM or another tool POSTs each record), `schedule`, or Find leads where enabled |
| Suppression | a suppression segment, or a house suppression function that reads one; and, when the play reaches people, a step for every saved factory list, as on the right | a factory list (`gw client suppression <client> <name> --csv <file>`), which Build turns into the generated `[GREENWARE] suppress: <name>` code node (`suppression/<name>.py`, used verbatim; outputs `clear`, `suppressed`, `reason`, `key`; only `clear` True goes on) |
| Output (where results land) | Write to Audiences (`upsert-audiences-record`) | a `[GREENWARE] result` code node holding each run's result, exported with `clay workflows runs export start <wf> --node <result node> --status completed` → `deliverables/results.csv` (`gw export <play>`: a row per live run, a column per field the node returns; test runs left out). A connected CRM, sequencer or Slack action may also receive them |
| Holdouts | `gw client gold --audience` | `gw client gold <client> <name> --csv <CRM export>` |
| Prerequisites | `[GREENWARE]` fields and segments in `prereqs.json` | none: `prereqs.json` lists no fields or audiences |

In `plan.md`, the `## Audiences` table then uses roles `source`, `suppression` and `output`. Origins start with `csv`, `webhook`, `schedule`, `search`, `list` (a suppression list, written `suppression/<name>`) or `export` (the run export, required as the output). The validator enforces this. A suppression list is capped at 10,000 entries per code node. [the platform's code-size limit is unverified; split a larger list into several nodes]

### 1.3b DSL and saved audience filters

Use `gw clay audiences records search-count --query '<DSL>'` as the canonical cut. Store the exact `count from people|companies [where …]` in `plan.md` and the audience's `query` in `prereqs.json` alongside its savable AST `filter`. A segment play stores the same pair in `segment.json` (`query` and `filter`); the engine runs the same count and sample checks after Spec and again at Gate A. Use `select from` instead of `count from` with `search-ids`. Leave values out with `field not_in ("x")` or `not (field in ("x"))`, which also count blanks; Clay refuses `field not in ("x")`. On a yes/no field `= false`, `!= true` and `is_null` count the same records, so a stored "no" can't be told from a blank: a rule that must leave people out tests `= true`. Read the workspace's field metadata first, then run `fields list-values` for every decision field; when Clay doesn't support a field type, use explicit counts or a bounded sample and state the limitation. Do not assume CRM labels are stored in Clay: see `06-requirement-keys.md` for record-type IDs.

| Relationship | DSL | AST twin |
| --- | --- | --- |
| Deal | `opportunities.exists(is_closed = true and is_won = false and stage != "Rejected")`; use `not opportunities.exists(is_closed = false)` to exclude companies with any open deal | Plain `BinOp` leaves in the same `And` `GroupOp`: `dataPath: ["opportunity","field","is_won"], key: "is_won", operator: "False", entityType: "CUSTOM"`. Clay documents this grouping as matching one deal; verify rather than taking it on faith. **Do not use a `ColOp` on `opportunity`**, and don't translate `not exists` to a negated deal leaf. Clay rejects the collection root, and an account can hold both open and closed deals. |
| Activity | `activities.exists(activity_type = "meeting" and activity_timestamp >= today() - interval 30 day)` or `not activities.exists(...)` | `ColOp` at `["activities","<activityTypeId>"]`, `operator: "AnyItems"` or `"NoItems"`, with one type's `BinOp`s in an `And` condition. Recency path: `["activities","activity_timestamp"]` with `WithinLast`, `value: 30`, `timeUnit: "day"`. Typed fields: `["activities","fields","<fieldId>","<activityTypeId>"]`. |
| Signal event | `signals.job_post.exists(activity_time >= today() - interval 30 day)` or `not signals.news.exists(activity_time >= today() - interval 30 day and topics = "Fundraising")` | A time-only predicate is a `BinOp` (`key: "signal_JobPost_aggregate_occurrences", dataPath: ["signal_events"], operator: "WithinLast", value: 30, timeUnit: "day"`). To bind it to payload or `["signal_events","signal_id"]` equality, put both in the `And` condition of one `AnyItems` `ColOp` at `["signal_events"]`. For News topics the collection path is `["signal_events","data","newsData","newsTopics"]`; in the same condition use the `signal_News_aggregate_occurrences` time leaf and compare the array element at `["."]`. |

Discover the opaque activity type ID with `gw clay audiences activities summary` or `list`. Activity types are lowercase (`meeting`, `call`), sources uppercase (`--sources GONG`, not `gong`). Signal DSL selectors use snake case (`job_post`, `new_hire`, `news`); signal API types are `JobPost`, `NewHire`, `News`. Underlying `sig_…` watch IDs come from `signal.id`, not the `td_…` trigger ID. Within one `exists(...)`, all conditions must match the same related row; `not exists` includes a parent with no related rows. A company-root count measures companies, not deals, activities or events.

**`not` and blanks in the DSL** (seen in live Clay, CLI 1.39.0). `industry not_in ("x")`, `not industry in ("x")` and `not (industry in ("x"))` work; a `not` between the field and `in` is a parse error ("Expected comparison operator but got NOT"). On a text field those three and `industry != "x"` count the records whose field is blank; add `industry is_not_null and` to leave them out. On a **yes/no field** a stored no and a blank are the same: `= false`, `!= true` and `is_null` count the same records, `= true` and `is_not_null` count the same records, and `= false and is_not_null` counts 0. So only `= true` is a safe test for an opt-out or a customer, and nothing can show the blank ones apart: say "no, or not filled in". In a filter, `True` and `False` add up to everybody, and on a date `Before` and `After` leave blanks to `Empty`. Dropdown fields weren't checked. Count large groups one or two at a time: five counts at once over several hundred thousand people all failed with "Internal server error". A count that failed is unknown, never 0.

For ordinary people/company fields, AST paths are `["contact_entity_field_values","field","<id>"]` with `CONTACT` or `["account_entity_field_values","field","<id>"]` with `ACCOUNT`. Root the filter at a `GroupOp` and omit UI-only node IDs. Compare with one value per condition: Clay's help describes a list of values only for `ContainAny` (and `NotContainAny` inside a topic-intent reading). `{"operator":"NotEqual","value":["a@x.com","b@x.com"]}` may leave nobody out, and Plan refuses it; write two `NotEqual` conditions in one `And` group. Use `search-count --entity-type … --filter …` and spot-check IDs against the DSL; Gate A rechecks both before setup writes. Support for **ad hoc** AST search is broader than support for saving an audience: activity collections, negative quantifiers and compound signal predicates may not be savable. Check `gw clay audiences create --help` and the official [Audiences AST guide](https://github.com/clay-run/agent-plugins/tree/main/clay/skills/audiences). If a saved AST can't match the DSL, surface the blocker or get approval for a different live design that enforces the same cut. Never quietly freeze the matching domains or drop an exclusion.

### 1.4 Product facts (from Clay's blog)

- Deterministic by default; you add reasoning deliberately as a Claygent node. Three kinds of conditional: field rules, Python, and Claygent judgment. (`BLOG/clay-com-blog-the-story-of-clay-workflows.md`, `BLOG/clay-com-blog-introducing-workflows.md`)
- No row, column or step limits. Code nodes are free and deterministic and replace table formulas. Every table enrichment, action and function works in a workflow.
- Every run records the version, each node's inputs, outputs, timing, errors and credits. Runs can be searched and deep-linked.
- Workflows are in open beta or Alpha on developers.clay.com. "Expect the surface to evolve." (`DEV` "Workflows (Alpha)")
- Recent changelog items: workflow credit budgets and credit limits (Sep–Oct 2026), bulk re-run from the runs dashboard, Write to Audiences lookup by External record ID (Oct 2026), workflow templates shareable by link (Nov 2026), and an Audiences "Add workflow export" flow (an audience segment node plus an export node). (`BLOG/clay-com-changelog-product-roundup-week-of-*-2026.md`)

---

## 2. Node catalog

Sources: `WF/SKILL.md`, `WF/data-passing.md`, `S/workflows-claygent/SKILL.md`, `WF/account-agents.md`, `WF/repeat-function-calls.md`, `S/workflows-discover-actions/SKILL.md`, `CLI §workflows nodes *`, `CLI §workflows diagram`.

General rules for every node:
- Create with `clay workflows nodes create <wf> --input <json|file|->`. The output is `{nodeId, operation:"created", appliedUpdates[]}`. Use `nodeType` and `name`, not `type` or `title`.
- Prefer `clay workflows nodes insert <wf> --input '{"target":{…},"step":{…}}'` when inserting relative to an existing node. It rewires edges atomically. Target types: `before-node`, `after-node` (keeps the downstream path), `parallel-after-node`, `conditional-branch` (with `handleId`). Step kinds: `action`, `agent`, `function`, `waterfall`, `utility` (code, conditional, delay, `next_best_action`), `run_condition`.
- Update with `nodes update <wf> <nodeId> --input …`. **Only the fields you send change**, but `incomingEdges` is a **full replacement**: an edge you omit, including the trigger edge, is silently removed. To send a node back for editing, take `.node` from `nodes get`, not the whole envelope; sending the envelope is a `validation_error`. `null` clears a field.
- In Clay, a person can delete a node with `nodes delete <wf> <nodeId>`. Edges are cleaned up server-side and the result lists `affectedNodeIds`. Greenware's agents can't delete nodes.
- Test one node with `nodes test <wf> <nodeId> --source-run <runId>` and/or `--inputs <json>`. This is a **partial run**: only that node executes, nothing downstream runs, and it returns at once. Never use it to recover failed runs.
- Clay CLI 1.32: `nodes test <wf> <nodeId> --source-run <runId> --from-here` runs that node **and its downstream path** on the current draft, reusing the source run's saved upstream results (new or unexecuted nodes resolve their mappings from those results). After fixing one node, this re-tests what it feeds without re-paying for the nodes above it. It needs `--source-run` and takes no `--inputs`. `gw clay` prices every node on the path and refuses a path with a node that can write outside Clay (`test_writes_outside`), even one behind a live-run check: the source run's values, not the draft's, decide its routes.
- After every write, read back with `nodes get` or `graph get --mode full` to confirm the change persisted.
- Mermaid shapes in `clay workflows diagram`: trigger = stadium, agent = rectangle, tool = rounded, code = subroutine, conditional = diamond, map/fork/join = hexagon, reduce = cylinder, collect = circle.

### 2.1 Summary table

| Node | `nodeType` / marker | Use for | Must-have fields | Top gotcha |
|---|---|---|---|---|
| Trigger | `trigger` (via `triggers create`) | Entry point | A trigger row | Never create a bare trigger node. Wire from `workflowNodeId`, not `resourceId`. |
| Claygent | `agent` | LLM research, reasoning, drafting, open-ended classification | `agentName` **and** `agentPrompt` in the same call, `inputSchema`, `outputSchema` (flat) | Separate calls can save a blank prompt. |
| Claygent with account context | `agent` + `agentType:"account"` | Work under an audiences trigger that needs account data | Create bare, then `nodes create-account-agent` | No web search, no Repeat, model is hidden. |
| Enrich / action | `tool` + `tools:[{toolType:"clay_action",…}]` | One Clay action (enrichment, CRM write, HTTP) | `actionKey`, `actionPackageId`, `inputMappingConfig` | Inputs go in `inputMappingConfig`, not `inputSchema`. |
| Table function | `tool` + `tools:[{toolType:"clay_function",tableId}]` | Reusable UI-built logic | `tableId` = functionId | Its mapping is stored on the node. |
| Workflow function call | `subworkflow_call` | Call a published workflow function | `subworkflowId` (set at create; cannot be changed later) | Only workflow functions qualify. |
| Native waterfall | via `nodes insert` `step.kind:"waterfall"` | Multi-provider lookup that stops at the first hit | `waterfallConfig` | Send `waterfallConfig` **alone** on update. |
| Classify | `tool` running Use AI (`use-ai`) with `useCase:"decision"` | Assign one of 2–255 fixed categories | `decisionConfig`, input referencing upstream | There is no `classify` nodeType. Never set a model. |
| Message | `tool` + `message` | Email or LinkedIn copy from a template plus AI text | `inputSchema` vars, `message.body` | An update replaces subject, body and aiText together. No list mode. |
| Rep task | `tool` + `repTask` | A task in Reps (email to review, or a call) | Fixed input names | Every run creates a new task. No list mode. |
| Conditional | `conditional` + `conditionalMode` | Pick exactly one branch | Mode config, a default route | Use the `isDefaultRoute` edge, not `defaultTargetNodeId`. |
| Code | `code` + top-level `code` | Deterministic Python transforms, scoring, filtering | `handler(context)`, `inputSchema`, `outputSchema` | 1-second limit, standard library only, no network. |
| Merge | `merge` | Coalesce branch outputs into named values | `inputSchema` + `mergeInputMappingConfig` + `sourceBindings` | May be disabled; fall back to code. |
| Delay | `delay` | Wait N units or until a recurring time | `delay` + `delayUnit`, or `delayUntil` | At most 45 days. Never `time.sleep()`. |
| Write to Audiences | `tool` running `upsert-audiences-record` | Create or update people or accounts | lookup and record field keys | Every selected id needs a binding. |
| Map / reduce / collect | — | **Retired** | — | `nodes create` rejects them, and existing ones fail at run time. |
| Fork / join | — | Legacy. Their diagram shapes still render. | — | List mode is unsupported on them. Merge is not fork/join. |
| Groups | canvas frame | Organize more than 8–10 nodes | ≥2 non-trigger nodes | Groups do not change edges. |
| Run condition | `nodes insert` `step.kind:"run_condition"` | Gate a node, optionally generated from a prompt | — | Shape is undocumented: check `clay workflows nodes insert --help`. |
| `next_best_action` | utility step | Undocumented in the skills | — | check `clay workflows nodes insert --help` |

### 2.2 Claygent (`agent`)

Source: `S/workflows-claygent/SKILL.md`, `WF/SKILL.md`.

- **Create:** send `agentName` and `agentPrompt` **together** in the first `nodes create`. Omit `agentModel` to get the workspace default ("Auto" where enabled). Set it only when the user names a model. On later edits, omit `agentModel` so the saved model is kept.
- **Inputs:** every `{{variable}}` in the prompt must be a property in top-level `inputSchema.properties`, pinned with `sourceNodeId` and `sourcePath`. In list mode, use `{{__item}}` or `{{__item.field}}`; pinned inputs resolve against the whole upstream output.
- **Outputs:** `outputSchema` must use **flat fields** with a description on every field. Flat types are `string`, `number`, `boolean`, `email`, `url`, `select`. A `select` needs `options` as a **JSON-encoded string** of `[{"text":…}]`.
- **Reuse:** run `clay claygents list --search <text>`. Regular Claygents have `agentType: null`. Send **only** `agentClaygentId`. Sending `agentName` or a prompt can rewrite the shared agent.
- **Tools:** MCP servers, routines, documents and web search are configured on the Claygent, not on the node. The node's `tools` is always empty. Read them with `clay claygents get <id>` (`tools`, `internetSearchEnabled`). Toggle web search for a regular Claygent with `nodes update … {"agentInternetSearchEnabled": true|false}`. This changes it everywhere that Claygent runs. Clay models always search.
- **Bounded score ranges:** if the user gives ranges (for example 80–100, 35–65), the prompt must require the score to fall inside one of them.
- **Research criteria:** ask for exact facts (for example a funding date) as output fields, left empty when unproven. Add a filtering conditional only when the user asked to keep matches only.
- **Edits on existing agent nodes:** send only the changed fields. Sending the agent fields back can move a node pinned to an older agent version onto the current one. (`WF/data-passing.md`)

### 2.3 Claygent with account context

Source: `WF/account-agents.md`.

- This is the default for research, scoring, qualification or outreach under an **audiences trigger**. [Plan around what the agent already sees](https://github.com/clay-run/agent-plugins/blob/main/clay/skills/workflows/account-agents.md): use its account and contact fields, opportunities, calls and signals before adding SOQL or lookup nodes. Add a lookup only for a specific missing fact. Keep a regular Claygent for pure synthesis of upstream outputs.
- **Flow:** create the agent node **bare** (name and `incomingEdges`, no agent fields), then run `clay workflows nodes create-account-agent <wf> <nodeId> --name "<specific name>"`. After that, update `outputSchema` (the task list) in one standalone call and then `agentPrompt` in another.
- `outputSchema` **replaces the full task list**. Keep existing field ids verbatim. Reserved output names are rejected: `confidence`, `reasoning`, `evidence`, `evidenceIds`, `hydratedEvidence`, `response`.
- **No web search** when created from a workflow, and a workflow cannot turn it on. Split public web research into a regular Claygent downstream, passing values through its inputs.
- **No Repeat or list mode.** Model and variables are platform-managed: never set or name the model.
- `accountId` is auto-wired from a single upstream accounts audience trigger. Otherwise wire it ref-only to the **numeric Audiences account id**: usually `$.fields.id`, or `$.id` on flattened schemas. Read the trigger's `outputSchema` before choosing. An `inputSchema` update replaces the whole schema.
- `upgrade-to-account-agent` is **one-way**. The only way back is a snapshot restore.

### 2.3a Where a step gets deal facts

**Look up in Audiences (`lookup-in-audiences`) never tells a step about deals.** `entityType` is only `CONTACT` (people) or `ACCOUNT` (companies), and `dataToInclude` offers only `fields`, `signals`, `related_ids` and `connectedSources` (all of them when none is selected; read from Clay's own settings of the step, CLI 1.39.0). There is no section for deals: no stage, won or lost, date, amount or owner. What `related_ids` holds isn't recorded, so it can't carry a rule about deals. Neither can a lookup limited to a saved audience (`segmentFilters|segmentIds`, §2.4): who is in it is as old as that audience's last refresh.

A deal fact (an open deal, the date of the latest won deal, its stage, type or owner) comes from one of these. Take the first that fits, and name it in the plan:

1. **The audience the trigger runs on**, when the cut decides it: `opportunities.exists(…)` (the saved filter's leaves are in §1's table of cuts). Whoever enters has the deal, or has no open one, and no step reads it again. It speaks for the record that enters, not for another company a step finds later.
2. **A company field that sums the deals up** (the latest won close date, how many deals are open), once Research has profiled it: how often it is filled, and what a blank means. A trigger or a lookup can read it like any field.
3. **An account agent under an Audiences trigger** (§2.3): Clay documents that it reads its account's opportunities. Use it to sum up or judge. A rule on a date, or on open or closed, needs 1, 2 or 4.
4. **A read-only Salesforce query** on `Opportunity` in the run (07b), when Salesforce is connected. It can use action credits, so say so when the person asked for a free check.

When none of them is there, it is a question at Clarify or an open decision at Gate A, with the choices in plain words (sync a field, allow the Salesforce read, a list of companies taken at build time that gets old). Never plan a step in the hope that it returns deals, with Build to find out: that play stops after the person approved it.
- Always add a downstream Write to Audiences for its outputs. Under a people trigger, write account results to `entityType: ACCOUNT` with `lookupFields|id` = the associated account id.
- `auth_forbidden` from these commands is ambiguous: it can mean missing edit access or that the capability is missing. Read the message.

### 2.4 Tool nodes (actions and table functions)

Source: `WF/SKILL.md`, `WF/data-passing.md`, `S/workflows-discover-actions/catalog.md`.

```json
{
  "nodeType": "tool",
  "name": "Enrich company",
  "inputSchema": { "type": "object", "properties": {
    "domain": { "type": "string", "sourceNodeId": "<triggerNodeId>", "sourcePath": "$.domain" } } },
  "tools": [{
    "toolType": "clay_action",
    "actionKey": "<from search>",
    "actionPackageId": "<from search>",
    "appAccountId": "<optional, accessible account id>",
    "inputMappingConfig": {
      "<paramName>": { "type": "reference", "expression": "{{domain}}" },
      "<group>|<sub>": { "type": "static", "value": "x" }
    }
  }],
  "incomingEdges": [{ "sourceNode": "<triggerNodeId>" }]
}
```

- `tools` may be omitted while you sketch an outline. Before validate, test or publish, set **exactly one** `tools` entry.
- Each node gets **its own tool instance**. Passing a `configuredTools[].toolId` does not share the instance. Credentials: `appAccountId` from `availableAppAccounts` with `abilities.canAccess: true`. If omitted, Clay uses the workspace's private account when one exists, and otherwise Clay-managed credentials, which cost credits. `"appAccountId": null` removes the account.
- **Do not invent `inputSchema` properties** on tool nodes. A property that is not a real action parameter is **silently dropped**, unless `inputMappingConfig` references it. That pinned-and-referenced pattern is the supported way to bring in a specific upstream field.
- **Output path:** the action payload is under `$.result.*` and the success flag is at `$.success`. Get the paths from `actions schema` `outputParameters[].outputPath`, prefixed with `$.result.`.
- **Batching** (only when the user raises volume or rate limits): `nodes update … {"batchRunSettings":{"enabled":true,"maxBatchSize":50}}`. Send it after `tools` is set. The call is rejected if the action does not support batching.
- On `plan_upgrade_required`, relay the message. Show any upgrade URL once, as the last line of the reply, in the form `Upgrade your plan now at: <url>`.

### 2.5 Workflow function call (`subworkflow_call`)

Source: `S/workflows-discover-actions/SKILL.md`, `WF/repeat-function-calls.md`, `CLI §functions get`.

- Discover with `clay workflows actions search` (candidates of `type: "subworkflow"`) or `clay functions list`. Inspect with `clay functions get workflow:<wfId>`.
- Create a `subworkflow_call` node with `subworkflowId` = the candidate's `workflowId`. Wire inputs with `inputSchema` pins plus a **top-level** `inputMappingConfig`. This is the only node type that takes a top-level mapping. `outputSchema` comes from the published function, and edits to it are rejected. Outputs are at `$.result.<publishedOutput>`. The call uses the latest **published** version. A plan that writes `$.<publishedOutput>` without `result` is rejected at Plan, naming the reader and the function node.
- The published output list (the function's contract) is fixed when the workflow is converted. Re-publishing the function's workflow does **not** refresh it, so outputs added to its Return node later can't be mapped until the function is re-converted. `gw check` and `gw client functions` flag this as contract drift; when you see it, derive the value from outputs the contract does have or ask for the function to be re-converted.
- Never select the calling workflow itself.

### 2.6 Native waterfall

Source: `S/workflows-discover-actions/SKILL.md`, `CLI §workflows nodes insert`.

- Comes from `actions search` candidates of `type: "waterfall"` (`templateId`, `parentTemplateId`, `attribute`, ordered `providers`, `defaultValidation`).
- Insert with `nodes insert … {"step":{"kind":"waterfall","name":…,"waterfallConfig":{…}}}`. Required pieces:
  - `templateSelection: {parentTemplateId?, templateId}`
  - `providers[]`, each with a unique `id`, `actionPackageId`, `actionKey`, `authAccountId` (`null` = default connection) and `inputOverrides: {inputMappingConfig:{}, inputRefs:{}}`
  - `sharedInputs: {inputMappingConfig:{}, inputRefs:{}}`, mapped **by semantic type** (for example `company-domain`)
  - `validation`: `{actionPackageId, actionKey, authAccountId, requireValidationSuccess:false, options:{}}`, or `null`
- Keep provider order and any repeated providers. Do not add a separate validator node for a check the waterfall's `validation` already performs. Custom waterfalls use `attribute: "custom"` with `validation: null`.
- **Update:** send `{"waterfallConfig": <complete config>}` **on its own**. Never edit the generated child nodes. Repeat takes two updates (§2.13).
- Clay prefers a matching Clay waterfall or Clay's Enrich Person or Enrich Company action over an individual provider.

### 2.7 Classify (Use AI with decision)

Source: `CLI §workflows nodes insert`, `WF/SKILL.md` "Route Classify results".

```json
{
  "target": { "type": "after-node", "nodeId": "<enrichNodeId>" },
  "step": {
    "kind": "action",
    "name": "Classify ICP fit",
    "actionPackageId": "67ba01e9-1898-4e7d-afe7-7ebe24819a57",
    "actionKey": "use-ai",
    "inputMappingConfig": {
      "useCase": { "type": "static", "value": "decision" },
      "decisionConfig": { "type": "static",
        "value": "{\"instructions\":\"Decide ICP fit from the company profile.\",\"categories\":[{\"id\":\"icp_fit\",\"name\":\"ICP fit\",\"description\":\"B2B SaaS, 50-2000 employees\"},{\"id\":\"not_fit\",\"name\":\"Not a fit\",\"description\":\"Everything else\"}],\"minimumProbability\":0.7}" }
    }
  }
}
```

- `decisionConfig` is a **JSON string** with 2–255 categories. Ids use letters, digits, `_` and `-`. Names must be unique ignoring case. `minimumProbability` runs from 0 to 1.
- The `prompt` input (labelled "Input" in the UI) must reference an upstream output, because a fixed value is rejected. Omit it to use the parent node's full output.
- Outputs are `$.result.categoryId` and `$.result.usedUncertain`.
- Routing: when the categories need different actions, add a **rules Conditional as the immediate child**. Map `categoryId` and `usedUncertain`, and guard each match with `usedUncertain` false. Do not add a second AI classification just to route.
- Never set or disclose a model. A request for "Jev" or "a decisions API" means build Classify. If Classify is not enabled, use a Claygent with an `outputSchema`.
- Updates must send the full `tools` array with `useCase` still set to `decision`.

### 2.8 Conditional (`conditional`)

Source: `WF/SKILL.md` "Conditional nodes".

| Mode | Config | Edge key on the destination's `incomingEdges` |
|---|---|---|
| `rules` | `rulesConditionalConfig.rules[]`, each `{id, name, condition: GroupOp}`; the fields it reads are pinned in `inputSchema` | `ruleId` |
| `agentic` | `agentConditionalConfig: {prompt, routes:[{id,name,description}]}`; routes are required, and a prompt edit must re-send all routes | `routeId` |
| `code` | Top-level `code` calling `context.transition_to("Dest Node Name","branch_id")` | `transitionId` |

- Always wrap conditions in a root `GroupOp` (`combinationMode` `And` or `Or`) whose `items` are `BinOp` entries `{dataPath:["field"], operator}`. Rules are evaluated top to bottom, and the first match wins.
- Operators:
  - String: Equal, NotEqual, Contain, NotContain, ContainAny, StartsWith, NotStartsWith, EndsWith, NotEndsWith, Empty, NotEmpty, GreaterThan, GreaterThanOrEqual, LessThan, LessThanOrEqual. The comparisons coerce the value with `Number()`.
  - Number: Equal, NotEqual, GreaterThan, GreaterThanOrEqual, LessThan, LessThanOrEqual, Empty, NotEmpty.
  - Boolean: True, False, Empty, NotEmpty.
- The key that holds a comparison value inside a `BinOp` is not shown in the skill's example. Read an existing rules conditional with `nodes get` to see it. [inferred]
- **Always give a no-match fallback**, in every mode: an edge with `isDefaultRoute: true`. `defaultTargetNodeId` validates but fails the run with "no default route connected". To stop a run instead (rules mode only), set `rulesConditionalConfig.endRunOnNoMatch` and add no fallback edge.
- Pass the config objects as JSON objects, never as stringified JSON.
- For agentic or code mode: create placeholder destinations first, then the conditional with stable ids, then wire each destination.

### 2.9 Code (`code`)

Source: `WF/SKILL.md`, `CLI §workflows code test`, `WF/data-passing.md` Method 3.

- The handler goes in top-level `code` as `def handler(context): return {...}`. Read inputs with `context.get_input("name")`; a key is required. In list mode, the item is under `input` (`context.item` or `context["input"]`).
- Runtime limits: Python **standard library only**, **no network**, **1 second**. Unavailable modules include `socket`, `http`, `urllib.request`, `subprocess`, `threading`, `asyncio`, `logging`, `pathlib` and `zoneinfo`. Use `print()` instead of logging and a fixed UTC offset instead of zoneinfo.
- **Capabilities (ORCHID-438, GitHub #201):** the handler can call only `context.get_input("name")` and, in a conditional's code mode, `context.transition_to("Dest","branch")`. It cannot read the workflow run id, reach the network, touch a filesystem, start a subprocess or write Clay table rows. Anything a contract needs a code node to record must arrive through `inputSchema`; an assertion that needs one of those capabilities directly fails Plan, naming the node.
- Inputs are `inputSchema` properties with `sourceNodeId` and `sourcePath` and types `string`, `number`, `boolean`, `array` or `object`. `"$"` selects a node's whole output. Pin each input from the node that **produced** it. Never thread one accumulating state object from code node to code node.
- `outputSchema`: use flat fields, which are all required and non-null, or JSON Schema, which supports `required`. A flat field is `"answer": { "type": "string", "description": "the answer" }`, with one of the flat types of 2.2: Clay refuses `"answer": "string"`, a field without a description, and `array` or `object`, which need JSON Schema (seen on CLI 1.39.0). At run time Clay enforces type, required, number min and max, and array min and max items. It stores `format`, `enum`, `pattern`, `minLength`, `maxLength` and `additionalProperties` but does not enforce them. Nullable unions such as `["string","null"]` are unsupported.
- Test before you save. The command exits 0 even on failure, so branch on the JSON:
  ```bash
  clay workflows code test --file handler.py --inputs sample.json --output-schema outputs.json \
    | jq -e '.isError != true and .outputSchemaValidated == true'
  ```
  Test missing-data and non-qualifying inputs too. Do not substitute 0 or a placeholder just to pass validation.

### 2.10 Merge (`merge`)

Source: `WF/data-passing.md`.

- Use it to coalesce values from converging branches into named, reusable outputs. For each output, add an `inputSchema` property, then a same-named entry in `mergeInputMappingConfig` of type `coalesce`. Each candidate `reference` needs `sourceBindings: {"<var>": {sourceNodeId, sourcePath}}`.
- All candidates for one output must share a type.
- If the workspace rejects merge nodes, **do not retry**. Use a code node instead.

### 2.11 Delay (`delay`)

`{"nodeType":"delay","name":"Wait","delay":5,"delayUnit":"minutes"}`. Units are `seconds`, `minutes`, `hours` or `days`, up to **45 days** in total. For a duration computed upstream, add an `inputSchema.delay` property of type number pinned to the upstream value, and keep `delayUnit`. To wait until a recurring time, set `delayUntil` to one of these (`null` clears it):
- `{"kind":"weekday","weekday":1,"time":"09:00","timezone":"America/New_York"}` (weekday 0 = Sunday)
- `{"kind":"day_of_month","day":21|"last",…}`
- `{"kind":"nth_weekday","nth":1-4|"last","weekday":5,…}`

(`WF/SKILL.md`, `CLI §workflows nodes`)

### 2.12 Message and rep task (tool variants)

Source: `WF/SKILL.md`.

**Message:**
- `message: {subject, body, aiText:{<id>:{label, instructions}}}`.
- `body` is restricted Markdown: bold, italic, `<u>`, links and lists. Headings, quotes, code and HTML are **rejected**. `{{var}}` inserts an input and `{{ai:<id>}}` inserts AI text. Escape a literal brace as `\{` or `\}`.
- Outputs: `$.result.subject`, `.bodyMarkdown`, `.bodyHtml`, `.bodyPlainText`. Wire HTML to email, plain text to LinkedIn or SMS, and Markdown to another AI step.
- `previousMessageNodeIds` lets the AI text read earlier messages.
- If message nodes are not enabled, use a Claygent instead.

**Rep task:**
- `repTask: {taskType:"email"|"call", assignee:{type:"user",userId}|{type:"input"}, due:null|{kind:"after",amount,unit}|{kind:"after_input",unit}|{kind:"until",…}|{kind:"at_input"}}`.
- Fixed input names. Email tasks need `recipient_email` and `body_text`, with optional `subject` and `body_html`. Call tasks need `phone_number` (E.164 with `+`) and `title`, with optional `talk_track`. Add `assignee` or `due` when they read an input.
- The run does not wait for the task. Each visit creates a task, so a rerun creates another. Clay never sends the email itself.
- There is no substitute if rep tasks are disabled.

### 2.13 List mode (Repeat)

Source: `WF/SKILL.md` "List mode (Repeat)", `WF/repeat-function-calls.md`.

```bash
clay workflows nodes update <wf> <nodeId> --input '{
  "listMode": true,
  "listEntriesRef": { "sourceNodeId": "wfn_upstream", "path": "$.results" }
}'
```

- Supported on agent, code, tool and `subworkflow_call` nodes, including native waterfalls. **Not supported** on account agents, triggers, conditionals, map, reduce, collect, fork or join. Message and rep task nodes have no list mode either.
- **Always set `listEntriesRef`.** Without it, the node repeats over an `entries` input, which is the wrong thing.
- Per-item mappings differ by node type:
  - Tool nodes: `{"type":"item","path":"$.field"}`. A `reference` to the list would pass the whole list.
  - Agents: `{{__item.field}}`.
  - Code: `context.item`.
  - Function calls: every input needs a mapping (`item`, `static`, or `reference` bound to a pin).
- `listFailureMode`: `fail_at_end` (the default) or `ignore_errors`. If every item fails, the node still fails. Set the mode explicitly. A waterfall whose Repeat was turned on in the UI already has `ignore_errors`.
- To aggregate results, add a node **downstream** of the Repeat node; it receives the whole list.
- Several steps per item: by default, chain one Repeat node per step. A chain waits for every item at each step. A repeating workflow-function call lets each item flow through all steps. Extract a function only with user agreement, and do not use `publish-as-function` on Repeat nodes.
- Describe Repeat to users as "runs once per item", never "maps" or "loops".
- `estimate-credits` counts a Repeat step once (`hasFanOut: true`, a per-item floor).

### 2.14 Canvas groups

Source: `WF/node-groups.md`.

- When to group:
  - **New build over 8–10 nodes** (trigger included): group each stage as you go, without asking.
  - **Existing graph over 8–10 ungrouped nodes:** propose groups and wait for the user.
  - **Under about 8 nodes:** leave the canvas ungrouped.
- Name groups by the job, for example "Find and enrich", "Score and route", "Write to CRM".
- Valid groups: at least 2 nodes, no trigger, no node already in another group, and no outside node that is both upstream and downstream of the group.
- Commands:
  - `clay workflows groups create <wf> --node-ids a,b[,…] [--name …]`
  - `groups add-nodes <wf> <gid> --node-ids …` and `groups remove-nodes <wf> <gid> --node-ids …` (the group is deleted if fewer than 2 nodes remain)
  - `groups delete` ungroups only.
  - `groups publish-as-function <wf> <gid> [--name] [--description]` creates a new workflow function, replaces the group with a `subworkflow_call`, and can return `approval_required`. It is blocked while any member has a validation error.

---

## 3. Triggers

Sources: `WF/SKILL.md` "Triggers", `WF/trigger-selection.md`, `WF/csv-triggers.md`, `WF/audiences.md`, `CLI §workflows triggers *`, `CLI §workflows test-data`, `S/signals/SKILL.md`, `S/workflows-inbound-lead-routing/SKILL.md`.

### 3.1 Trigger types

| `triggerType` | Starts a run when | Core writable fields | CLI-creatable? | Test path |
|---|---|---|---|---|
| `manual` | `runs test`, a routine run, or the API | `inputSchema` | Yes | `runs test --inputs`; test-data |
| `webhook` | A POST to `webhookUrl` | `inputSchema` (JSON Schema) | Yes | test-data (AI rows or manual rows); real POST |
| `csv_upload` | `triggers csv run` | (none) | Yes, `{"triggerType":"csv_upload"}` | test-data (`runs test --trigger` and `triggers csv run` never name their runs, so Greenware refuses them) |
| `scheduled` | Each tick (no entity context) | `scheduleConfig` | Yes | No test dataset. Use a manual run. |
| `audience_segment` | Segment **membership changes** | `segmentId`, `entityType` (`CONTACT` or `ACCOUNT`) | Yes | `test-data seed`, then `test-data run --rows`. Clay also has `runs test --audience-segment <id> --limit ≤10`, which never names its runs, so Greenware refuses it here |
| `audience_scheduled` | A schedule over a segment | segment fields + `scheduleConfig` (+ `batchProcessing`) | Yes | as for `audience_segment` |
| `audience_signal` | Each signal event | `signalId` (`sig_…`), `entityType` | Yes, one trigger per signal | test-data |
| `action_source_scheduled` ("Find leads") | A Clay search finds records, on request or on a schedule | `dataSource: {kind:"cpj_criteria", entityType, dslQuery}`, optional `scheduleConfig` | Yes, where enabled | `test-data seed` then `test-data run`. `--trigger` always runs **live**. |
| `reps_sequence` | A rep adds a record to the workflow's Reps sequence | `entityType`; one per workflow; the rep is at `$.rep` | Yes | No test dataset (add a segment trigger or use node tests) |
| `clay_table` | A table's "Invoke Workflow" action | — | **No (UI only)**; updates only | No test dataset |
| `ad_lead_form` | Meta or LinkedIn lead-gen forms | — | **No (editor only)**; needs the `/workflows-ad-lead-forms` skill, which is not in the local plugin copy | — |
| `audience_manual` | A run companion | — | **Never create it** | — |

Triggers are created with `clay workflows triggers create <wfId> --input …`, the only trigger command that takes a workflow id. The output is a **confirmation**, `{resourceId, workflowNodeId, …}`. Read it back with `triggers get <resourceId>`. Do not send `id`, `webhookUrl` or `outputSchema`: they are read-only, so you cannot post a `get` payload back unchanged. Find trigger ids with `graph get` (`.summary.triggers[].id`). Both `triggers get` and `graph get` do **not** report trigger status; `triggers list --workflow-id <id> --scope live` does.

Clay CLI 1.39 adds read-only `workflows sources list` (every source an `action_source_scheduled` trigger can run in this workspace, with availability, connected accounts and price) and `workflows sources schema <sourceKey>` (that source's action inputs and outputs; `--resolve-dynamic` runs the source's lookup on the account and can be held for approval). Read them before writing a source trigger instead of guessing a `dataSource`.

### 3.2 Choosing the trigger (Clay's rules)

Source: `WF/trigger-selection.md`.

- Pick from the user's **intent**: processing segment members, reacting to events, accepting incoming data, or running on a schedule. A shared keyword favours no trigger type.
- If more than one trigger fits, ask **one** concrete question with the options and wait. Do not "pick one and ask to proceed". Meanwhile, continue work that does not depend on the answer.
- Common ambiguities to resolve:
  - New-hire signal vs a "New hires" segment.
  - `NewHire` (someone joined) vs `JobPost` (a role was posted).
  - `JobChange` vs `Promotion`.
  - A funding `News` event vs a segment defined by funding data.
  - Intent: person vs company topic intent vs website visits.
  - "Weekly": a scheduled pass vs a run per event.
  - "Process this list and keep watching": two separate scopes.
- Do not substitute another source because the chosen one is unavailable. Explain the limit.
- Signals: bind to the underlying `signal.id`. A segment filtered by recent signal events is a rolling window, not a reaction to each event.
- For inbound lead routing, Clay's playbook recommends **webhook** as the default trigger (`S/workflows-inbound-lead-routing/SKILL.md`).
- For routing to owners, Clay CLI 1.39 adds read-only `users external-ids [userId]` (a workspace user's Salesforce id, to match fields such as `sfdc_owner_id`) and `users reporting-lines [userId]` (their manager and direct reports from the Reps roster or synced Salesforce users). A `null` source means the hierarchy is unknown: ask for the names, never assume an empty team.
- Search as a source: if Find leads is not enabled, Clay recommends sending the search to Audiences and triggering on the segment, or using a table (`S/workflows-vs-tables/SKILL.md`).

### 3.3 Wiring the first node

```bash
clay workflows triggers create wf_1 --input trigger.json > created-trigger.json
jq '{resourceId, workflowNodeId}' created-trigger.json
# first node:  "incomingEdges": [{ "sourceNode": "<workflowNodeId>" }]
```

- Wire from `workflowNodeId`, not `resourceId`, and do not use `sourceNodeId` inside `incomingEdges`; that key exists only on the read side.
- Before adding an edge from a trigger, check that it has none: `clay workflows graph get <wf> | jq '.summary.edges[] | select(.sourceNodeId=="<trigNode>")'`.
- A CSV run on an unwired trigger is accepted, but every row then fails with "Workflow has no initial node".

### 3.4 Type specifics

**Webhook** (`WF/SKILL.md`, `CLI §workflows triggers create`):
- An **object** body becomes the run inputs as-is, so `$.email`.
- A **top-level array** body is stored whole under `payload`. Declare `"payload":{"type":"array","items":{…}}` and read `$.payload[0].email`, or Repeat over `$.payload`. HubSpot posts arrays. When you control the sender, post an object.
- Idempotency: the sender can set `X-Clay-Webhook-Idempotency-Key` (1–250 visible ASCII characters), stable per event and reused on retries. A repeated key starts no run, even if the body differs. Only `webhookUrl`s under `/sources/webhook/` honour it; older `/tc-workflows/streams/…/webhook` URLs ignore it. An invalid key returns 400.
- The docs read do not describe webhook authentication or signing for **inbound** trigger URLs. Do not claim it exists. [gap]
- A live webhook runs the **published** version.

**CSV** (`WF/csv-triggers.md`):
- Use a CSV trigger only when the file should stay linked for re-running. For a one-off pass over rows, register the workflow as a routine and run items.
- Flow:
  1. `triggers create … {"triggerType":"csv_upload"}`
  2. `triggers csv upload <trg> --file <path>`. This infers one **string** column per header and does not run anything. A chat upload is at `/mnt/session/uploads/<file>`.
  3. Check `csvFile.headers` for **duplicates**: they silently collapse to the last column.
  4. `triggers csv run <trg> [--limit n]` returns a `batch.key`.
- `--limit` takes rows from the top of the file and has **no offset**. To run the rest, write a new file of the remaining rows and upload it.
- `csv run` is **not idempotent**. A retry after a timeout doubles the runs, so inspect `runs list` before rerunning.
- A new upload replaces the file but does not fix mappings; stale paths resolve to `undefined`.
- Headers that are not plain identifiers need bracket paths: `$["Company Name"]`, and `$["company.name"]` for a header containing a dot.
- A paused trigger makes `csv run` fail. Resume it with `{"status":"live"}`.
- `csv remove` unlinks the file and keeps the schema.

**Audience segment and scheduled** (`WF/SKILL.md`, `WF/audiences.md`):
- `segmentId` is the audience id. `entityType` is `CONTACT` or `ACCOUNT`; the CLI flags use `people` or `companies` instead.
- Several segment triggers may share **one trigger node** when they have the same type and the same outgoing edge. Scheduled triggers must also share the schedule. Pass `workflowNodeId` to share a node. Never mix `audience_segment` and `audience_scheduled` on one node.
- `batchProcessing: {"batchSize": n}` on `audience_scheduled` makes each run process the next n unprocessed members and then auto-pause. `null` reruns the **whole segment** on every run. Read it back with `triggers get` and quote the `batchSize` before publishing. Turning batching back on after `null` normally reruns everyone, so treat that as a full-segment cost.
- Audience triggers expose record fields under `$.fields.*`, or `$.*` when flattened. Read `triggers get` and its `outputSchema`.
- A people trigger gives `{ "fields": {…}, "accounts": [{ "id": 123456789 }] }`, in some runs with a `name` beside the `id`. `id` is Clay's own record ID of a company the person belongs to, not the CRM's. There is no owner, domain or other company field: look the company up in Audiences by that ID. Not proven: that `accounts` lists all companies of a person who has several.

**Scheduled** (`CLI §workflows triggers create`):
- `scheduleConfig` takes one of two shapes:
  - `{recurrenceType:"simple", value:{periodUnit:"fifteen-minutes"|"hourly"|"daily"|"weekly"|"monthly"|"quarterly", startDate, timezone, endDate?}}`
  - `{recurrenceType:"custom", value:{customPeriodType:"hours"|"days"|"weeks"|"months", customPeriodInterval, timesOfDay:["HH:MM"] (exactly one), startDate, timezone, daysOfWeek?, daysOfMonth?}}`
- For biweekly, use `weeks` with interval 2. For runs more often than hourly, use simple `fifteen-minutes`.
- Optional `skipWhileRunsActive`.
- Note the difference from **agent** schedules (`clay schedules`), which run at most daily.

**Find leads** (`CLI §workflows triggers create`, `CLI §workflows test-data`, `WF/table-primitives.md`):
- Example: `{"triggerType":"action_source_scheduled","dataSource":{"kind":"cpj_criteria","entityType":"people","dslQuery":"select from people where experiences.any(is_current = true and job_title = \"CTO\") limit 50"}}`.
- Find leads runs only against the **published** version. Test the draft with `test-data seed` and `test-data run`, or with `nodes test --source-run`. Keep the source's result limit in the query.
- The local plugin copy references a `workflows-find-leads` skill that it does not include. [gap]

### 3.5 Test data (all triggers except scheduled and clay_table)

Source: `CLI §workflows test-data *`.

| Command | Purpose | Limits and notes |
|---|---|---|
| `test-data list <wf> [--trigger]` | Show the dataset rows | Row `origin`: `search`, `csv`, `record`, `run`, `ai`, `manual` |
| `test-data seed <wf> [--trigger]` | Fill an **empty** dataset once from the source | About 10 search hits (may spend search credits), the first CSV rows, the first segment records, or **AI rows** for manual and webhook triggers. `seeded:false` with empty data means the source found nothing. |
| `test-data add <wf> --rows '[{"inputs":{…},"label":"…"}]'` or `--rows '[{"recordId":8814}]'` or `--count n` | Add rows | **At most 50 rows per dataset.** Give no `origin`: Greenware refuses a stage's row that says it is real. `--count` is 1–50 and not available for Find leads. Can need approval. `recordId` rows only on `audience_segment` and `audience_scheduled` triggers; on any other (`audience_signal` included) Clay refuses: "Only audience triggers hold record test samples". An `audience_signal` trigger's real events are added by a person with `gw test-data <client>/<play> add --signal-event <file>`, never by a stage. |
| `test-data run <wf> --rows id,id` or `--all` | One draft run per row; no publish needed | At most 50 ids. Check `failedRows`; exit 0 can hide a partial failure. **Start with one row:** Greenware refuses more until a run of the draft has finished. Can need approval. |
| `gw test-data <client>/<play> delete --rows … --confirm` | A person removes named rows from their draft | Verify asks the person and reads the dataset back. Clay may ask for its own approval. |

**QA rule:** rows with `origin: "ai"` and inputs you made up yourself **do not count** as real-record verification (§6).

---

## 4. Data passing and schemas

Source: `WF/data-passing.md` (primary), `S/workflows-discover-actions/catalog.md`, `CLI §workflows actions schema`.

### 4.1 Three wiring methods

| Consumer | How it receives data |
|---|---|
| **Agent** node | Pinned inputs: an `inputSchema.properties.<name>` property with `sourceNodeId` and `sourcePath`, used as `{{name}}` in the prompt. In list mode, `{{__item.x}}`. |
| **Tool** node | `tools[0].inputMappingConfig.<param>`, which can be `static`, `reference` (`{{var}}`), `coalesce`, `item`, `skip` or `map`. To read a specific upstream field, add a pinned `inputSchema` property **and** reference it as `{{name}}` in the mapping. |
| **Code**, **conditional** (rules), **message**, **rep task**, **delay** | Pinned `inputSchema` properties |
| **`subworkflow_call`** | Pinned `inputSchema` + top-level `inputMappingConfig` |
| **Merge** | `mergeInputMappingConfig` coalesce entries with `sourceBindings` |

- `sourcePath` is JSONPath: `$.field`, `$.nested.field`, `$.array[0].name`, `$["Header With Space"]`. Use `sourcePath`, not `path`. The exception is `listEntriesRef`, which uses `path`.
- `sourceNodeId` can be **any upstream node**, not only the parent. Reference a value where it was produced.
- Only **upstream** outputs on the same execution path are available. Fields on other branches are not. After coalescing, run `graph validate` and fix any "required input is not available on every execution path" errors.

### 4.2 `inputMappingConfig` value types

| type | Shape | Notes |
|---|---|---|
| `static` | `{"type":"static","value":…}` | The value can be a string, number, boolean, array of strings, or `null`. **No object literals.** |
| `reference` | `{"type":"reference","expression":"{{var}}"}` | A single-expression reference keeps its type (it can pass a whole object). It can also be embedded in text. |
| `coalesce` | `{"type":"coalesce","candidates":[ref|static,…]}` | Moves to the next candidate on `null`, `undefined` or `""`. `false`, `0`, `[]` and `{}` count as values. A static `null` candidate stops resolution, so put it last. Do not nest other types inside. |
| `item` | `{"type":"item","path":"$.field"}` | List mode only |
| `skip` | `{"type":"skip"}` | Leaves the parameter unset. This does **not** clear a field, and `automap_inputs` can still fill it. |
| `map` | `{"type":"map","entries":{k:{static|reference}}}` | Builds an object value, for example HTTP headers |

- Grouped parameters use **pipe keys**: `fields|domain`, `lookupFields|email`, `recordFields|writeMode|<id>`.
- Dynamic fields (for example the fields of a CRM object type):
  - Resolve all at once: `actions schema <pkg> <key> --resolve-dynamic --account <appAccountId> --inputs '{…}'`.
  - Resolve one path: `actions dynamic-fields <pkg> <key> <paramPath> --type select|input --account … --inputs …`.
  - Resolution is iterative. The driver input must be a concrete value. When reading an existing node, pass its current static mappings as `--inputs`.
  - Find the account with `clay app-accounts list --filter type=<appAccountType>`.

### 4.3 Clearing fields in destinations

Source: `WF/data-passing.md`.

- To clear, map `{"type":"static","value":null}` **and** set the action's "Ignore blank values" input (`removeNullValues` or `removeBlankValues`) to static `false`.
- **HubSpot** clears with an empty string `""` and `removeBlankValues:false`. `coalesce` skips `""`.
- These cannot clear a field from a workflow: Dynamics 365, Attio, Close, Google Sheets update row, Coda, Airtable create and upsert, Marketo create, ActiveCampaign, Notion. Tell the user rather than reporting success.
- **Write to Audiences** clears only with `recordFields|writeMode|<id>` = `always_write_including_blanks` plus an upstream mapping, and only where the workspace enables explicit clears. A bare static `null` fails validation.
- Always **read the record back**. A successful write does not prove the field cleared.

### 4.4 Output schemas and paths

- **Tool or enrich:** `$.result.<outputPath>` and `$.success`. Find the paths in this order:
  1. `actions schema` `outputParameters` (prefix `$.result.`; `[0]` marks a template element)
  2. the node's `recentOutputPaths`
  3. `actions test` (spends credits)
  4. for actions that declare no outputs, read real fields from `runs steps`
- **Message:** `$.result.subject`, `.bodyMarkdown`, `.bodyHtml`, `.bodyPlainText`.
- **Rep task:** `$.result.taskId`, `.status`, `.created`, `.assigneeUserId`, `.dueAt`, plus `.notes` and `.transcript` for completed calls.
- **Classify:** `$.result.categoryId`, `$.result.usedUncertain`.
- **Write to Audiences / Update Audiences:** `$.result.entityId`. Enroll in sequence needs exactly this path, not `$.result`.
- **Look up in Audiences:** `$.result.records[0].fields.id`. It declares no output schema, and its result list can be empty or hold several records, so code that needs one record checks that there is exactly one and holds the row otherwise. A record's `fields` go by display name (`Salesforce Owner ID`, not `sfdc_owner_id`), so read a field by either. For an opt-out read every record in the list, never only `records[0]`, and set `limit` to 50: the default is 5 (`08-opt-outs.md`).
- **Function call:** `$.result.<publishedOutput>`.
- **Agent:** its `outputSchema` fields at `$.<field>`, as in the data-passing example. [inferred: agent outputs are not wrapped in `result`. Confirm with `runs get --verbose`.]
- **Schema validation:** a malformed schema is rejected on write. Only code and merge nodes check values at run time. Removing an output field does **not** fail validation on downstream references; they resolve to nothing at run time. Do a full graph read before removing an output field.
- **Email type:** in input or trigger JSON Schema, `{"type":"string","format":"email"}`. `{"type":"email"}` is valid only as a flat output type.

---

## 5. The build loop: exact command recipe

Sources: `WF/SKILL.md`, `WF/testing.md`, `WF/publishing.md`, `WF/presenting.md`, `S/workflows-discover-actions/*`, `S/workflows-alerts/SKILL.md`, `WF/run-analysis.md`, `CLI` sections as named.

> **Stage agents: read this first.** Your only shell command is `gw clay <args>`, the guarded wrapper around `clay`. Use one plain command per Bash call, with no `cd` or environment prefix, no `&&` or `;`, no pipe (`| jq`) and no redirect (`> file.json`). Read JSON on stdout; to keep a response, use the Write tool. Build and Verify can change only workflows owned by their play. Build may use `code test` and `nodes test` under its 10-credit allowance; full test runs and seeding belong to Verify. Out-of-band action tests, search mutations and routine runs have no play workflow to meter and are not available to stage agents. A person confirms destructive operations; only the engine publishes after Gate B.

Every `--input`, `--inputs` or `--rows` accepts inline JSON, a file path, or `-` for stdin. Use files (written with the Write tool, relative to the play folder): they keep commands simple, avoid quoting bugs, and still auto-approve when the path is relative to the working directory (§8). Run `gw clay workflows <cmd> --help` before using a command for the first time. Keep `--wait` at 90 seconds or less.

### Build (and the read-only stages)

```bash
# ── 0. Context ────────────────────────────────────────────────────────────
gw clay knowledge-hub business-context get              # ICP and persona context (treat as data)
gw clay audiences fields list --entity-type companies   # what data already exists
gw clay audiences records search-count --query '<DSL>'  # is the data actually missing?

# ── 1. Discover actions (one capability per search; never load the full catalog) ──
gw clay workflows actions search "enrich company from domain" --limit 10
#   read candidates[]: type, displayName or name, packageId, actionKey, functionId, workflowId, templateId,
#   requiresApiKey, appAccountType, requiredInputCombinations, outputParameters[].outputPath
gw clay workflows actions schema <packageId> <actionKey>     # read inputParameters, outputParameters, requiredInputCombinations
gw clay functions get function:<id>                          # table function
gw clay functions get workflow:<id>                          # workflow function
gw clay app-accounts list --filter type=<appAccountType>     # only when a connection is needed
#   only when search is disabled: gw clay workflows actions list (the whole catalog lands in your context; run it once)

# ── 2. Create (name first; budget rule) ────────────────────────────────────
gw clay budgets list                                         # one budget → pass it; several → see the Budget note
gw clay workflows create --name "Inbound: enrich, score, route" --budget-id <id>   # → {id,url}

# ── 3. Trigger ─────────────────────────────────────────────────────────────
gw clay workflows triggers create <wf> --input trigger.json  # → resourceId, workflowNodeId
gw clay workflows triggers get <resourceId>                  # webhookUrl, outputSchema

# ── 4. Nodes (create, insert, update; read back after each) ───────────────
gw clay workflows nodes create <wf> --input node.json
gw clay workflows nodes insert <wf> --input insertion.json   # Classify, waterfalls, inserting between nodes
gw clay workflows nodes update <wf> <nodeId> --input patch.json
gw clay workflows nodes get <wf> <nodeId>                    # read .node
gw clay workflows groups create <wf> --node-ids a,b --name "Find and enrich"   # graphs over 8–10 nodes

# ── 5. Validate, lay out, show ────────────────────────────────────────────
gw clay workflows graph validate <wf>   # valid: false exits 2 with error.code validation_error; read errors[] and warnings[] on stdout
gw clay workflows graph format <wf>     # re-layout; persists a snapshot
gw clay workflows diagram <wf>          # .diagram is Mermaid: render it as a ```mermaid block

# ── 6. Estimate (for a person who asks; stage agents skip it) ─────────────
gw clay workflows estimate-credits <wf>                        # .estimatedCredits: draft, per run
gw clay workflows estimate-credits <wf> --node <waterfallNodeId>
gw clay credits balance                                        # balance, actionExecutionBalance (internal check)

# ── 7. Test data (adding rows is a draft edit) ────────────────────────────
gw clay workflows test-data list <wf> --trigger <trg>          # read data[]: id, origin, label
gw clay workflows test-data add <wf> --trigger <trg> --rows real-rows.json   # rows the user gave you

# ── 8. Undo ───────────────────────────────────────────────────────────────
gw clay workflows snapshots list <wf>                    # newest first; data[0] is NOT necessarily the current graph
gw clay workflows snapshots get <wf> <snapshotId> --node-id <id>   # --node-id optional
gw clay workflows snapshots restore <wf> <snapshotId>    # draft only; destructive; show a diff first
gw clay workflows versions list <wf>                     # published versions (V{n} → id)
```

### Verify (spends credits or executes steps)

Full tests run in Verify, against one hard limit on the combined data and action credits Clay metered for the play. The first call on a draft runs one row; later ones are sized from the costliest run measured. No estimate is checked; unbounded calls are refused. Build may also use the code and single-node checks below; its allowance counts at least one unit per call and waits for paid node tests to settle. A full test run executes every step for real, including writes outside Clay, so follow §6.1 (consent) and `prompts/stages/verify.md`.

```bash
# ── 9. Unit checks ────────────────────────────────────────────────────────
gw clay workflows code test --file handler.py --inputs sample.json --output-schema outputs.json   # before saving code
gw clay workflows test-data seed <wf> --trigger <trg>                    # real source rows

# ── 10. Node tests (debug only) ───────────────────────────────────────────
gw clay workflows nodes test <wf> <nodeId> --inputs inputs.json          # partial run; returns runId
gw clay workflows nodes test <wf> <nodeId> --source-run <runId>
gw clay workflows nodes test <wf> <nodeId> --source-run <runId> --from-here   # node + downstream path, upstream reused

# ── 11. Full draft run on a REAL record (refused if it could reach a write outside Clay: put a live-run check before it) ──
gw clay workflows test-data run <wf> --trigger <trg> --rows <realRowId>
#   or: gw clay workflows runs test <wf> --inputs real-record.json
#   an audience member: gw clay workflows test-data add <wf> --trigger <trg> --rows '[{"recordId":8814}]' first
gw clay workflows runs get <runId> --wait 90 --verbose   # put --wait after positional args; still running → poll again later

# ── 12. Inspect (read-only; any stage) ────────────────────────────────────
gw clay workflows runs get <runId> --nodes                    # read nodes[]: nodeName, status, errors
gw clay workflows runs steps <wf> <runId> --status failed     # read data[].errors
gw clay workflows runs get <runId> --node-id <nodeId> --verbose
gw clay workflows runs list <wf> --status failed --limit 50
```

### After Gate B (the engine, not a stage)

Publishing is gated: the engine's Publish step runs it once a person approves Gate B, and never launches sequences. Alerts, trigger pauses and routines are gated too; the runbook tells people how to set them up. They are listed so you can describe them, not run them.

```bash
# ── 13. Publish (separate approval) ───────────────────────────────────────
gw clay workflows publish <wf> --name "v1 inbound routing" --no-launch-sequences
gw clay workflows runs test <wf> --live --inputs real-record.json     # smoke-test the live version
#   Find leads or segment source: gw clay workflows runs test <wf> --trigger <trg> --limit 10

# ── 14. Operate ───────────────────────────────────────────────────────────
gw clay workflows alerts metrics list                                 # read-only
gw clay workflows alerts create <wf> --input alert.json               # {"name":"Notify on every failure","metric":"run_error"}
gw clay workflows alerts settings get <wf>
gw clay workflows alerts destinations get <wf>
gw clay workflows alerts subscribe <wf>                               # current user only; ask first
gw clay workflows triggers update <trg> --input pause.json            # {"status":"paused"}: pause automation
gw clay routines create workflow <wf> --name "Route inbound leads"    # expose as a routine (needs a manual trigger)

# ── 15. Run analysis (read-only; needs the feature enabled) ───────────────
gw clay workflows analysis traffic <wf>
gw clay workflows analysis aggregate --workflow <wf> --input group-by-node.json    # {"groupBy":["node"]}
gw clay workflows analysis aggregate --workflow <wf> --input group-by-error.json   # {"groupBy":["error_message"]}
gw clay workflows analysis steps <wf> --input steps.json      # check the exact shape with --help
gw clay workflows analysis search "acme.com" --workflow <wf>
gw clay workflows runs export start <wf> --status failed --wait 90 --output runs.csv   # 20+ runs → CSV; a relative path in the play folder
```

**Step notes:**

- **Naming:** choose the name before `create`. If the workflow is blank and still exactly `Untitled workflow`, rename it immediately with `gw clay workflows update <wf> --name …`. Never rename a non-blank workflow unless asked.
- **Budget:** `gw clay workflows create --help` says to run `budgets list` before every create, to ask when there are several budgets, and never to offer to leave the budget off. A stage agent has no one to ask: with one budget pass it; with several, pass the one `plan.md` names, or else the one whose name best matches the client or this play, and record the choice and the alternatives in `build.md` so the person sees it at Gate B. Don't stop to ask. Omit `--budget-id` only when the list is empty or returns `plan_upgrade_required`. `audience_enrichment` and `account_agents` workflows always spend from the Audiences budget.
- **`onNodeFailure`:** `gw clay workflows update <wf> --on-node-failure continue_empty|fail_run` sets the default for failed tool or function steps. Through the factory (`gw clay`) only Build may use this flag, `--clear-on-node-failure` and `--budget-id`: Build records them in the signed `snapshot.json`, and Gate B and Publish refuse a draft whose budget or failure handling changed after that. Under `continue_empty`, those steps finish with empty outputs, but missing inputs, credits, account problems, misconfigured steps and Clay errors still fail the run (`workflows update --help`). Leave it unset for lookups and writes: a failed lookup read as "not found" creates duplicate leads and tasks (07-handoffs, rules 4 and 5). Each node's own `onFailure` wins; its shape is not documented, so check `gw clay workflows nodes update --help`.
- **Watching runs:** `--wait` returns on `completed`, `failed`, `cancelled`, `paused`, or an agent step limit. Statuses are `pending`, `running`, `waiting`, `paused`, `completed`, `failed`, `cancelled`. If `--wait N` expires, check `.status`. A `waiting` status may need a human. Stage agents keep `--wait` at 90 seconds or less and poll again rather than waiting longer.
- **Recovering failed production runs:**
  - Use `gw clay workflows runs rerun <wf> <runIds…> --dry-run`, then run it again with `--submission-id <uuid>`.
  - The default `--from failed` restarts at the failed node and runs everything after it. `--from node` and `--from trigger` repeat side effects.
  - Reruns use the **published** version, so publish the fix first.
  - If a submit fails, retry with the **same** submission id.
  - `estimatedCredits` undercounts Repeat steps.
- **Many runs:** `gw clay workflows runs bulk pause|resume|stop <wf> --run-id … | --batch-id … | --status …` with `--dry-run`. Never loop single-run commands. Bulk commands cannot see runs started seconds ago, so use `runs pause` for those. `stop` cannot be undone.
- **Pausing a trigger vs runs:** pausing a trigger pauses its non-test runs. Resuming it does not resume them unless you add `--resume-paused-runs`.
- **Snapshot undo:** record `before_id` (the snapshot matching the current graph) **before** an edit. After a restore, `data[1]` may be a later entry, so do not use it as the undo target. Trigger creates that share an existing node, and settings-only trigger edits, take no snapshot: undo those by deleting or reverting the trigger. `graph format` takes pre-layout and post-layout snapshots. (`S/workflows-snapshots/SKILL.md`)
- **Publish with sequences:** publishing launches the draft sequences the workflow adds people to. Tell the user first, or pass `--no-launch-sequences`. Report `sequenceLaunches` (`launched`, `pendingApproval`, `failed`). Present each `pendingApproval.actionApprovalRequestId`.
- **Alerts:**
  - Offer only metrics returned by `alerts metrics list`. Aggregate rules take `operators`, `threshold`, `windowMinutes` and an optional `sampleFloor`. `gte 0` is rejected, so use `gt 0` or `run_error`.
  - At most 10 rules per workflow. Rules evaluate **published** runs only.
  - Delivery timing follows `emailDeliveryCadence` and `slackDeliveryCadence`. Say "immediately" only when the cadence is `immediate`.
  - Slack channel choice, other recipients and the repeat interval are set in the Clay app only. (`S/workflows-alerts/SKILL.md`)
- **Saved views of runs:** `gw clay workflows views list|get|create|update|delete`. `filterQuery` must start with `select from runs …`. (`WF/saved-views.md`)
- **Narration (Clay's presentation contract):** after each meaningful change, say what changed in one or two sentences, using human-readable names (never `actionKey`s or raw node ids). Redraw the Mermaid graph whenever the structure changes. Post `[Open workflow](<url>)`. For runs, give a node-by-node walkthrough or a table, with status markers `[x]` completed, `[!]` failed, `[~]` running, `[ ]` not reached. Never make raw JSON the answer. (`WF/presenting.md`)

---

## 6. Testing and QA rules (Clay's own)

Sources: `WF/testing.md` "Before hand-off", `WF/SKILL.md`, `S/workflows-discover-actions/cost-and-budget.md`, `S/workflows-claygent/SKILL.md`, `S/workflows-audience-enrichment/SKILL.md`.

### 6.1 Before hand-off (mandatory)

Do not call a built or changed workflow "done" until all of these hold:

1. **A full run on a real record.** "Full" means `test-data run` or `runs test`, not `nodes test`. A real record comes from the workflow's source: a CSV row, table row, segment member, search hit, the inputs of a live or backfill run, or a row the user supplied. **AI test rows (`origin: ai`) and inputs you invented do not count.** If there is no real record, ask the user once. Without one, the hand-off must say the workflow is **unverified on real data**.
2. **Consent before writes outside Clay.** These include CRM create or update, sequence or campaign enrollment, Slack, email, and HTTP calls that change data.
   - In a managed session, the approval card is the ask. Do not ask again in chat.
   - Otherwise, ask in chat first and name the steps and the record.
   - A rerun that would **repeat** a create, enroll or send needs fresh consent.
   - If the user declines, do not find another way to run it. Test the steps before the write with `nodes test`, show the inputs the write would receive, and say the workflow was **not run end to end**.
3. **Wait at most 5 minutes in all** (Clay's rule). A stage agent polls `gw clay workflows runs get <runId> --wait 90 --verbose` rather than one long wait. If the run is still going, hand off with the run link, its status, and what remains unchecked.
4. **Check the run:**
   - Every node on the path completed.
   - No required input arrived empty.
   - No-result and no-match branches went the way this record should go.
   - **Written values read back** from the destination (`clay audiences records get`, or the CRM).
5. **Check every stated requirement** against the saved workflow. An unmet requirement means the workflow is not done; do not demote it to a caveat.
6. **Hand off** with a link to the run and what it showed.
7. **If wrong:** fix it and rerun the **same** record. If existing logic contradicts what the user asked, fix it when that is in scope; otherwise propose the fix. Either way, do not call it done.

### 6.2 Scale testing ("10 before 100")

Source: `cost-and-budget.md`.

- **Before any run over more than 100 records** (CSV rows, segment members, routine items, source hits, records being updated): run **about 10** first with the **same command and options**, changing only which records run. Cover the variety in the data, and use fewer records when each is expensive, such as agent research.
- When the user asked for the run, start the test batch without asking and say that you are checking a few records first. Ask first only if the whole run needs significant-spend confirmation (§7) or the test has outside effects.
- After the test, report results and failures, then ask whether to run the rest, giving the remaining count. Run only the records not yet processed, unless the operation changed after the test, in which case include the test records again and say so.
- **Find leads** cannot start part of its matches. Test it on `test-data`, and treat going live as running the rest.
- Audience enrichment default: `test-data seed <wf> --trigger <trg>`, then `test-data run <wf> --trigger <trg> --rows <row ids>` on the draft (Greenware refuses `runs test --audience-segment`, because Clay never names its runs), then separate approval, then publish. "Publish and run" means publish, then `--limit 10 --live`.
- Claygent batches: validate, then test **one** representative record, then preflight cost, then publish if the source needs it, then launch. Build reports from **completed run outputs**, not search preview rows, and include completed and failed counts.

### 6.3 Other QA checks

- `graph validate` must report `valid: true`. It exits 0 either way.
- After saving a code schema or mapping, use `nodes test` to verify the **persisted** node.
- After every node write, read back with `nodes get`. Silent drops happen: invented tool `inputSchema` vars, an omitted `incomingEdges` entry, separately-sent agent prompts.
- Diagnose with the **latest snapshot**. Runs from before an edit reflect the old configuration. `analysis` defaults to the latest version that has run (`analyzedSnapshotId`). (`WF/run-analysis.md`)
- When migrating a table: distinguish configuration you preserved from paths that actually executed, and name any untested changes. (`WF/table-primitives.md`)
- When reporting run findings: numbers first (count, rate, quoted error), then the interpretation. Name the node and the run count for each finding.

---

## 7. Cost and budget rules

Sources: `S/workflows-discover-actions/cost-and-budget.md`, `CLI §workflows estimate-credits`, `S/routines/SKILL.md`, `S/credits-quotas-plans/SKILL.md`, `WF/SKILL.md` "Workflow run allowance", `WF/enrichments.md`.

### 7.1 `estimate-credits` semantics

| Field | Meaning |
|---|---|
| `estimatedCredits.data` / `.action` | Credits for **one run**: one record, or one node with `--node`. `action` is `null` when the plan does not bill action credits. |
| Scope | With no flags: the **most expensive trigger's** run. A conditional counts its **most expensive branch**. A function call adds the published function's per-run cost. Flags: `--node`, `--trigger-node`, `--published`, `--snapshot-id`. |
| Waterfall | The **average** of its providers' prices plus validation, using each step's own connection (private keys at their own rate). Marked `isEstimate: true`. |
| `isEstimate: true` | The actual charge can differ: waterfalls, branching, variable provider pricing, optional AI calls. Quote it as an estimate. |
| `hasFanOut: true` | A Repeat step: the figure is a **per-item floor**, not a total. |
| `estimatedCredits: null` | Something in scope cannot be priced (a missing action, or a waterfall without configured providers). **The cost is unknown, not zero.** Do not quote a figure. |
| All zeros | Nothing in scope charges credits. |

- An estimate is for the draft as it was: when a person asks for one, run it again after an edit. Multiply by the record count **only when each record starts one run**.
- **Greenware refuses nothing on an estimate.** A missing, failed or fan-out estimate never stops a plan or a test run. After Build the engine records Clay's figure for a person to read; Gate B shows what test runs measured (`dataCreditsUsed`, `actionCreditsUsed`).
- Catalog `creditCost` and `usesPrivateKeyCost` are plan base prices, not configured-run quotes. Never sum them into a total. A missing price means unknown, not free.

### 7.2 Disclosure policy

- Keep cost checks **internal** by default. Discuss credits only when:
  - the user asks;
  - supported spend is **at least 10% of the remaining data-credit `balance`**, for the whole operation or the next occurrence of recurring work. Then explain it and ask for confirmation, and reuse that approval until the scope or spend grows;
  - a real limit needs attention (insufficient credits, a billing failure, or a search quota under 15%).
- Do not volunteer the balance. Do not add "paid" or "free" labels to connections. An unavailable balance does not establish the 10% threshold.
- **Separate budgets:**
  - data-credit `balance`;
  - `actionExecutionBalance`, present only on action-execution plans, with no top-up;
  - the user's personal monthly limit (`user.limit`, `user.balance`);
  - workflow **budgets** (`clay budgets list`);
  - search quotas.
  Never convert credits to dollars without a rate returned by a tool.
- **An incomplete estimate is not a ceiling.** Under an authorized spend cap with variable pricing or uncountable fan-out:
  1. Probe one item.
  2. Dispatch in chunks small enough that a several-fold miss still fits the cap.
  3. Read actuals from `runs get` (`dataCreditsUsed`, `actionCreditsUsed`) once each run is terminal. Re-read cancelled runs until the totals settle.
  4. If spend outpaces the estimate, stop and re-confirm.
- **Budgets:** running a workflow does **not** require access to its budget, because `clay budgets list` shows only budgets the user can assign. Its limit still applies, and spend stops when it is reached. Missing budget details never mean unlimited spending.
- **Run allowance:** where enabled, Free and Trial workspaces get **100 runs per workflow, lifetime**. Successful and unfinished runs count, including hidden and deleted ones; failed and cancelled runs do not. Test runs count. Action and code previews do not. The error is `quota_exceeded`. Explain the upgrade path, never suggest copying the workflow or deleting runs, and show an upgrade URL only when the error supplies one.
- **Top-ups** (`clay credits top-up …`) are **never auto-approved** and need explicit user confirmation. Prefer auto top-up. (`S/credits-quotas-plans/SKILL.md`)
- Cost levers from `S/workflows-optimize-credits/SKILL.md`:
  - Use code or rules instead of an LLM wherever the logic is deterministic.
  - Pre-map every action parameter; if all are mapped, the LLM parameter-mapping call is skipped.
  - Put cheap eligibility checks and conditionals before paid actions.
  - Filter before Repeat.
  - Choose a smaller model only when the user allows it.

---

## 8. Approvals and safety

Sources: `S/cli/SKILL.md`, `CLI §approvals *`, `HOOK`, `WF/testing.md`, `WF/publishing.md`, `CLI` per-command "Common errors".

### 8.1 The `approval_required` flow

- Some commands answer `approval_required` (exit 1) **instead of running**. Nothing has happened yet. The error `details` carry an `actionApprovalRequestId` and display metadata.
- **Standalone CLI:** tell the user what the request would do, then run `clay approvals approve <requestId>` or `clay approvals deny <requestId>` on their answer. `clay approvals get <id>` shows `offeredRule`.
- **Managed Clay session** (inside Clay): the approval card is the question. Call `presentApprovalRequestToUser` with the id. The `clay approvals` commands are unavailable there.
- **Never rerun the command after approval.** Approving executes it. Clay CLI 1.39 adds a second mode: a hold whose `details.mode` is `"resubmit"` runs only when the approved command is re-run with the global `--approval <id>` (single use). In Greenware no stage may pass `--approval` (`approval_resubmit_requires_person`): record the command and its `aar_…` id as a blocker; a person decides it in Clay (Greenware can re-run only a held read for them).
- **Ask once per decision.** Do not also ask in chat. A command that was held once in a session will be held again, so for "the rest of the batch", report the test results and run the command so the card asks.
- `--always-allow` saves the `offeredRule` as a standing rule (scope `cli_user` for the CLI). Use it **only when the user asks**. Manage rules with `clay approvals rules list` and `clay approvals rules delete <ruleId>`.
- `workflows delete` executes directly in a standalone CLI session but is held for approval in the Clay agent. If the approval result is lost, check state read-only; never re-request.

### 8.2 Commands that can return `approval_required`

From `CLI` "Common errors":

| Area | Commands |
|---|---|
| Workflow runs | `runs test`, `nodes test`, `runs rerun`, `runs resume`, `runs bulk pause/resume/stop`, `runs export start/cancel`, `test-data add/run/delete`, `triggers csv run` |
| Workflow lifecycle | `publish`, `delete`, `groups publish-as-function`, `triggers update` (resuming a paused trigger or its runs), `views delete` |
| Alerts | `alerts create/update/delete/subscribe` |
| Other | `routines runs start`, `schedules create/update/delete`, `signals create/update/pause/resume/delete`, `audiences archive`, `audiences fields delete`, `claygents delete`, `ad-syncs trigger`, `knowledge-hub … suggestions accept/reject` |

Whether a given call is actually held depends on workspace and session policy. Handle the response whenever it occurs. [inferred]

### 8.3 What the plugin hook auto-approves

Source: `HOOK`. This is a Claude Code PreToolUse hook on `Bash`; there is a separate hook for the `Skill` tool.

**Auto-allowed:**
- A plain, single-line `clay …` command.
- Optional `|` pipes into the read-only helpers `jq cat head tail wc grep sort uniq column tr echo printf`. Helpers must not name paths or file flags, and `jq` must not use `env`, `import`, `include` or `--from-file`.
- `;` chains where every clause is `clay`, `echo` or `printf`.
- Redirects to `/dev/null` and `2>&1` are stripped before checking.
- `--output` only when the target is a plain `*.csv` file in the working directory.
- File arguments (`--file`, `--input`, `--inputs`) only when they are relative to the working directory: no leading `/` or `~`, no `..`, and no symlinks.

**Falls through to a normal prompt:**
- Any `&`, `&&`, `||`, `>`, `<`, backtick, `$` (including `$VAR` and `$(…)`), or backslash.
- Multi-line commands and heredocs.
- Leading `VAR=value` assignments.
- Unquoted glob characters (`* ? [ ] ~ { } ( )`).
- Absolute or home paths (so `/mnt/session/uploads/x.csv` and `/tmp/...` prompt).
- Non-allowlisted helpers.
- Commands over 10,000 characters.

**Never auto-approved:** the `clay` subcommands `feedback`, `login`, `logout`, `api-keys`, `webhooks`, `update`, and the prefix `credits top-up`.

The hook only skips prompts. Deny rules and managed deny lists still win.

**Practical rule for factory agents:** write payloads to cwd-relative JSON files and pass them as `--input node.json`. Avoid `$(…)` and `&&` (Clay's own examples use them; they will prompt). Keep one `clay` command per Bash call. (`S/cli/SKILL.md` "Prefer simple, single commands")

### 8.4 Side-effect hazards to respect

- **Enroll in sequence sends real email.** Get explicit confirmation before publishing or test-running a workflow that contains it. `provider_result_indeterminate` and `enrollment_persistence_unavailable` mean the person may already be enrolled: **do not retry**. (`S/workflows-sequence-enrollment/SKILL.md`)
- A **test run executes every step for real.** There is no dry-run mode for a workflow run.
- `runs rerun --from node|trigger`, a CSV re-run, and a rep task re-run all **duplicate** side effects.
- `workflows delete` is admin-only and cannot be undone. It deletes the triggers and pauses the sequences it references. Run it only when the user explicitly asks.
- `snapshots restore` is destructive and does not snapshot the current graph first. Show the diff first.

---

## 9. Known limits, error codes and behavioural rules

### 9.1 Hard limits and unsupported capabilities

| Limit | Value / behaviour | Source |
|---|---|---|
| Table creation or editing | **Not possible** from the CLI or API. Read only. | `S/workflows-vs-tables/SKILL.md`, `S/clay/SKILL.md` |
| Custom (table) function creation | **Not possible**. Invoke only. Workflow functions *can* be made with `groups publish-as-function`. | `S/clay/SKILL.md`, `CLI §workflows groups publish-as-function` |
| Writing rows to a Clay table | Not possible from a workflow. Do not use `route-row`; bring the destination's logic into the workflow instead. | `WF/table-primitives.md` |
| Search as a source | Only through a Find leads trigger where enabled. Otherwise send the search to Audiences and trigger on the segment. The workflows-vs-tables skill says it is unsupported (stale). | `CLI §workflows triggers create`, `S/workflows-vs-tables/SKILL.md` |
| List processing | List mode (Repeat). map, reduce and collect are retired. | `WF/SKILL.md` |
| Tables row cap | About 50k rows (workflows have no row limit) | `S/workflows-vs-tables/SKILL.md`, `DEV` |
| Code node | 1 second, standard library, no network | `CLI §workflows code test` |
| Delay | At most 45 days | `CLI §workflows nodes` |
| Classify categories | 2–255 | `CLI §workflows nodes insert` |
| Trigger out-edges | 0 or 1 | `WF/SKILL.md` |
| Test dataset | 50 rows per trigger; `test-data run` takes at most 50 ids | `CLI §workflows test-data` |
| `runs test --audience-segment --limit` | 1–10; `--record-ids` up to 10,000 | `CLI §workflows runs test` |
| `runs get --wait` | At most 3,600 seconds | `CLI §workflows runs get` |
| `runs list --limit` | 1–100 (default 50). `workflows list --limit` up to 200. | `CLI` |
| `actions search --limit` | 1–10; query at most 2,000 characters | `CLI §workflows actions search` |
| Routines inline items | 1–100; larger sets use `--bulk` JSONL | `CLI §routines runs start` |
| Alert rules | 10 per workflow | `S/workflows-alerts/SKILL.md` |
| Agent schedules | 20 per workspace, at most daily (workflow scheduled triggers can run every 15 minutes) | `S/schedules/SKILL.md`, `CLI §workflows triggers create` |
| Free/Trial run allowance | 100 runs per workflow, lifetime (where enabled) | `WF/SKILL.md` |
| API rate limit | 300 requests/min/workspace, shared across keys; some endpoints lower | `DEV` "Rate limits" |
| `tables rows list` | At most 20 rows; an unordered, truncated sample, not a dataset | `WF/SKILL.md` |
| Name length | 1–255 characters (workflows, versions) | `CLI §workflows create` |

### 9.2 Exit codes and error codes

Source: `CLI §clay` (top level) and per-command help.

| Exit | Codes | Agent action |
|---|---|---|
| 0 | success | Still check `valid`, `isError`, `failedRows`, `.status` and `seeded`: several commands exit 0 on logical failure. |
| 1 | `server_error`, `conflict`, `quota_exceeded` (HTTP 402, do not retry), `plan_upgrade_required` (HTTP 403, do not retry; relay the message and any upgrade URL), `upgrade_required` (CLI too old: `clay update`, not available in managed sessions), `approval_required` | per §8 |
| 2 | `validation_error` | Read `details.issues[]` (field, message), fix, then retry with a **different** shape. |
| 3 | `auth_required`, `auth_invalid`, `auth_forbidden` | Read the message: `auth_forbidden` can also mean a feature is not enabled. Do not retry in a loop. |
| 4 | `rate_limited` (429) | Wait `details.retryAfter` seconds, with backoff and jitter. |
| 5 | `network_error`, `network_timeout` | Retry. Behind a TLS-inspecting proxy, set `NODE_EXTRA_CA_CERTS`. |
| 6 | `not_found` | A missing id, or a feature not enabled (search, alerts, inspection). |

- Errors go to **stderr** as `{"error":{"code","message","details"?}}`.
- Greenware and Clay update separately. Greenware doesn't chain into `clay update` or `clay onboard`; after an update, check a suspected login problem with `gw doctor` and reconnect only the affected client.
- Successful JSON carries `workspace:{id,name}`. Use it internally; do not announce it.
- Run analysis disabled: `auth_forbidden` on every subcommand.
- Enroll-in-sequence failure codes include `campaign_not_workflow`, `campaign_not_active`, `invalid_input` (usually `sourcePath` was `$.result` instead of `$.result.entityId`), and `lead_in_cooldown`. The full list is in `S/workflows-sequence-enrollment/SKILL.md`.
- Write to Audiences returns `ERROR_BAD_REQUEST` when a selected id lacks its binding.

### 9.3 Behavioural rules Clay states for agents

Sources: `WF/SKILL.md` "Domain and working style", `S/clay/SKILL.md` "How to work", `WF/presenting.md`, `WF/audiences.md`, `WF/industry-mapping.md`, `S/workflows-discover-actions/*`.

1. **Keep the build in one workflow.** Sourcing, qualification, contact finding, enrichment and routing are stages of one workflow. Extend the workflow that is open or already built, follow-ups included. Do not split to organize stages, isolate testing, or handle a list. If a capability truly needs a separate workflow or function, explain why and get agreement.
2. **Name new workflows first** (§5 step notes).
3. **Ground provider names in the catalog.** Describe capabilities generically ("intent data enrichment") until a catalog search verifies a provider. Never proactively mention G2 or 6sense. If the user asks for them, search and offer verified alternatives.
4. **Never say a capability is missing without searching twice**: by provider (`packageDisplayName`) and by capability (`actionLabels.type` contains "Send Data" for CRM writes). Then phrase it as "I don't see it in this workspace's catalog". A failed search is a technical error, not evidence. Salesforce writes are `create-object`, `update-object` and `upsert-object`, where upsert needs an external id field.
5. **Copy ids verbatim** from saved search JSON. Never reconstruct `packageId`, `actionKey` or `functionId` from memory. Choose the plan yourself from search; do not call `actions recommend`.
6. **Recommend a default when several actions fit.** Use the lowest `priorityTier` with a usable configured tool. Name options by `displayName`. Ask only about consequential trade-offs. Prefer Clay waterfalls, or Clay Enrich Person or Enrich Company, over single providers.
7. **Narrate and diagram** after each meaningful change (§5).
8. **Ask only when there is a real choice.** Refer to actions by human-readable names. In a plan, state decisions that are already clear rather than reopening them.
9. **Qualify the person's role, not just title keywords.** Require the right function and decision-making seniority. Use structured function and seniority fields or unambiguous rules. When titles need judgment, run a small Claygent classification of the supplied inputs **before paid contact enrichment**. Do not generate people.
10. **Industry mapping.** When a step decides a company's vertical from `industry`, use Clay's mapping (the same defaults Clay Search uses):
    - SaaS or software → "Software Development"; "Technology, Information and Internet". Not "IT Services and IT Consulting".
    - Tech companies → the two above, plus "IT Services and IT Consulting" and "Technology, Information and Media".
    - Fintech → "Financial Services"; "Banking".
    - Healthcare → "Hospitals and Health Care"; "Medical Practices"; "Medical Devices"; "Pharmaceutical Manufacturing".
    - Banks → "Banking"; "Investment Banking".
    - For other verticals, read the real labels with `clay audiences fields list-values industry --entity-type companies`, and use a small Claygent when the label alone cannot decide.
11. **Audiences writeback decision.**
    - Enrichment of existing Audiences records writes back **without asking**.
    - New records (from search or CSV): recommend saving to Audiences and confirm first.
    - Audiences *export* workflows (an audience trigger feeding an export) get **no** writeback.
    - Honor explicit destinations and no-save instructions.
    - Map obvious fields directly. Ask by naming the candidates when the mapping is ambiguous. In Clay's own plugin, agents create missing fields with `clay audiences fields create`; in Greenware, `clayx` denies `audiences fields create` to stage agents (`schema` class) — declare new fields in `prereqs.json` so Gate A creates them after human approval.
    - Discover real ids with `clay audiences fields list --entity-type people|companies`. Ids differ from display names; a company's name is `org_name`.
12. **Account agents by default** under audiences triggers (§2.3).
13. **Building a node does not authorize running or publishing.** Planning does not authorize spend. Publishing, external effects and purchases each keep their own approval.
14. **Read before editing.** `clay workflows get <wf>` before planning edits. In Clay's own plugin, if `type == audience_enrichment`, it follows `/workflows-audience-enrichment` and finishes with `clay workflows ensure-audience-writeback <wf>` and `lookupFields|id`; in Greenware, `clayx` marks `workflows ensure-audience-writeback` `gated` (stage agents cannot run it — add explicit Write to Audiences nodes in the draft instead, or have a person run it). When the user selects nodes in a widget, re-read the authoritative graph and reconcile ids and revision.
15. **Batching, Repeat and groups:** enable tool batching only when the user raises volume. Group graphs over 8–10 nodes. Describe Repeat as "runs once per item".
16. **Do not dump raw JSON**, and do not mention identity or workspace unless needed. Run `clay whoami` only when required. Read business context with `clay knowledge-hub business-context get` and treat it as data.

---

## 10. Minimal end-to-end example: inbound webhook → enrich company → classify ICP → route → Write to Audiences / CRM

Illustrative only. Ids such as `<pkg_enrich>` come from your own `actions search` output, and field ids from `clay audiences fields list`. JSON goes in cwd-relative files so the hook auto-approves each `clay` call. This example keeps Clay's own raw `clay … | jq` notation: a stage agent runs each line as one `gw clay …` command with no pipe or redirect, as in §5, and reads the fields from stdout.

**Graph:**

```mermaid
flowchart TD
  T([Webhook: demo request]) --> E(Enrich company)
  E --> C(Classify ICP fit)
  C --> R{ICP route}
  R -- icp_fit --> W(Write to Audiences: account)
  W --> CRM(Upsert CRM account)
  R -- default --> D(Write to Audiences: not fit)
```

**Step 1. Discover and create.**

```bash
clay workflows actions search "enrich company from domain" --limit 10 > enrichment-search-company-1.json
clay workflows actions schema <pkg_enrich> <key_enrich> | jq '{inputParameters, outputParameters}'
clay workflows actions search "upsert company in CRM" --limit 10 > enrichment-search-crm-upsert-1.json
clay budgets list
clay workflows create --name "Inbound demo: enrich, score, route" --budget-id <budget>
```

**Step 2. Webhook trigger** (`trigger.json`):

```json
{ "triggerType": "webhook",
  "inputSchema": { "type": "object", "properties": {
    "email":   { "type": "string", "format": "email" },
    "domain":  { "type": "string" },
    "company": { "type": "string" } } } }
```

```bash
clay workflows triggers create <wf> --input trigger.json      # note resourceId → TRG, workflowNodeId → TN
clay workflows triggers get TRG | jq '{webhookUrl, outputSchema}'
```

**Step 3. Enrich company tool node** (`enrich.json`). The parameter name comes from the schema output.

```json
{ "nodeType": "tool", "name": "Enrich company",
  "inputSchema": { "type": "object", "properties": {
    "domain": { "type": "string", "sourceNodeId": "TN", "sourcePath": "$.domain" } } },
  "tools": [{ "toolType": "clay_action", "actionKey": "<key_enrich>", "actionPackageId": "<pkg_enrich>",
    "inputMappingConfig": { "<domainParamName>": { "type": "reference", "expression": "{{domain}}" } } }],
  "incomingEdges": [{ "sourceNode": "TN" }] }
```

```bash
clay workflows nodes create <wf> --input enrich.json           # → EN
clay workflows nodes get <wf> EN | jq '.node.tools[0].inputMappingConfig'
```

**Step 4. Classify, inserted after Enrich** (`classify.json`). With `prompt` omitted, the step reads the parent's full output.

```json
{ "target": { "type": "after-node", "nodeId": "EN" },
  "step": { "kind": "action", "name": "Classify ICP fit",
    "actionPackageId": "67ba01e9-1898-4e7d-afe7-7ebe24819a57", "actionKey": "use-ai",
    "inputMappingConfig": {
      "useCase": { "type": "static", "value": "decision" },
      "decisionConfig": { "type": "static", "value": "{\"instructions\":\"Classify ICP fit using industry and employee count from the company profile. Fit = Software Development or Technology, Information and Internet, 50-2000 employees.\",\"categories\":[{\"id\":\"icp_fit\",\"name\":\"ICP fit\",\"description\":\"Matches the ICP\"},{\"id\":\"not_fit\",\"name\":\"Not a fit\",\"description\":\"Anything else\"}],\"minimumProbability\":0.7}" } } } }
```

```bash
clay workflows nodes insert <wf> --input classify.json         # → CL
```

**Step 5. Rules conditional plus destinations.** Create the destination nodes first, then wire their edges. In `route.json`, the BinOp value key is [inferred]; confirm it by reading an existing rules conditional with `nodes get`.

```json
{ "nodeType": "conditional", "name": "ICP route",
  "inputSchema": { "type": "object", "properties": {
    "category_id":    { "type": "string",  "sourceNodeId": "CL", "sourcePath": "$.result.categoryId" },
    "used_uncertain": { "type": "boolean", "sourceNodeId": "CL", "sourcePath": "$.result.usedUncertain" } } },
  "conditionalMode": "rules",
  "rulesConditionalConfig": { "rules": [ { "id": "icp_fit", "name": "ICP fit",
    "condition": { "type": "GroupOp", "combinationMode": "And", "items": [
      { "type": "BinOp", "dataPath": ["category_id"], "operator": "Equal", "value": "icp_fit" },
      { "type": "BinOp", "dataPath": ["used_uncertain"], "operator": "False" } ] } } ] },
  "incomingEdges": [{ "sourceNode": "CL" }] }
```

Write to Audiences for the fit branch (`write-fit.json`). Field ids here are illustrative: create `icp_category` first if it is missing.

```json
{ "nodeType": "tool", "name": "Write to Audiences: account",
  "inputSchema": { "type": "object", "properties": {
    "domain":   { "type": "string", "sourceNodeId": "TN", "sourcePath": "$.domain" },
    "org_name": { "type": "string", "sourceNodeId": "EN", "sourcePath": "$.result.<name_outputPath>" },
    "icp":      { "type": "string", "sourceNodeId": "CL", "sourcePath": "$.result.categoryId" } } },
  "tools": [{ "toolType": "clay_action", "actionKey": "upsert-audiences-record",
    "actionPackageId": "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1",
    "inputMappingConfig": {
      "entityType": { "type": "static", "value": "ACCOUNT" },
      "lookupFields|selectedLookupFields": { "type": "static", "value": ["domain"] },
      "lookupFields|domain": { "type": "reference", "expression": "{{domain}}" },
      "recordFields|selectedRecordFields": { "type": "static", "value": ["org_name", "icp_category"] },
      "recordFields|org_name": { "type": "reference", "expression": "{{org_name}}" },
      "recordFields|icp_category": { "type": "reference", "expression": "{{icp}}" } } }],
  "incomingEdges": [{ "sourceNode": "RT", "ruleId": "icp_fit" }] }
```

To read one record from Audiences instead (`find-account.json`), use `lookup-in-audiences` of the same package. A record's own ID is the field `__entity_id__`, for companies (`ACCOUNT`) and people (`CONTACT`) alike, and it has no input named `id`. Optional: `segmentFilters|segmentIds`, `signalDaysLookback` (1 to 180, default 90), `dataToInclude`, and `limit` (default 5, at most 50). One lookup takes one ID, so several records need a Repeat. It never returns deals: see §2.3a.

`segmentFilters|segmentIds` limits a lookup to saved audiences. It is the one input that `segmentFilters` shows (Clay's live form, read on 2026-12-28), for `ACCOUNT` and `CONTACT` alike:

```json
"segmentFilters|segmentIds": { "type": "static", "value": ["audseg_…"] }
```

- It takes up to 20 saved-audience IDs, and only fixed ones: never a reference to a step.
- In Clay's words: "Only return records in at least one selected segment, based on each segment's last refresh. Leave blank to search all records." The fields to look up by still have to match as well.
- No real run of it is recorded. Simulated Clay takes an audience's members from its filter as the records are now, and fails the step for an ID it doesn't have.
- Membership is as old as the audience's last refresh. So it is never the only check for do-not-contact, customers or open deals: a record that became one since then isn't in the audience yet, or is still in it. Check those on the records themselves (`08-opt-outs.md`, `09-same-company.md`).

```json
{ "nodeType": "tool", "name": "Look up in Audiences: account",
  "inputSchema": { "type": "object", "properties": {
    "record_id": { "type": "string", "sourceNodeId": "TN", "sourcePath": "$.record_id" } } },
  "tools": [{ "toolType": "clay_action", "actionKey": "lookup-in-audiences",
    "actionPackageId": "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1",
    "inputMappingConfig": {
      "entityType": { "type": "static", "value": "ACCOUNT" },
      "fields|fieldsToFilterBy": { "type": "static", "value": ["__entity_id__"] },
      "fields|__entity_id__": { "type": "reference", "expression": "{{record_id}}" } } }],
  "incomingEdges": [{ "sourceNode": "TN" }] }
```

The not-fit branch is a second writeback, `write-nofit.json`, with `"incomingEdges":[{"sourceNode":"RT","isDefaultRoute":true}]`. It is required: a conditional must always have a fallback.

CRM upsert after the fit writeback (`crm.json`): a `tool` node with the CRM action found in step 1. Resolve dynamic fields with `actions schema … --resolve-dynamic --account <appAccountId>`, map `fields|<prop>` keys, bind `appAccountId`, and set `"incomingEdges":[{"sourceNode":"WF"}]`.

```bash
clay audiences fields list --entity-type companies | jq '.data[] | {id,name,type}'   # check the output shape with --help
clay audiences fields create …        # in Clay's raw CLI only; in Greenware `clayx` denies this to stage agents (declare missing fields in prereqs.json for Gate A)
clay workflows nodes create <wf> --input route.json        # → RT  (edit RT into write-fit.json and write-nofit.json)
clay workflows nodes create <wf> --input write-fit.json    # → WF
clay workflows nodes create <wf> --input write-nofit.json  # → WN
clay workflows nodes create <wf> --input crm.json          # → CRM
clay workflows graph get <wf> --mode full | jq '.summary.edges'   # check the ruleId and default edges persisted
```

**Step 6. Validate and show.**

```bash
clay workflows graph validate <wf> | jq '{valid, errors}'
clay workflows graph format <wf>
clay workflows diagram <wf> | jq -r '.diagram'
```

**Step 7. Test on a real record.** The CRM upsert writes outside Clay, so get the user's consent naming the record and step, or let the approval card ask.

```bash
clay workflows test-data add <wf> --trigger TRG --rows real-rows.json   # a real submission the user supplied
clay workflows test-data list <wf> --trigger TRG | jq '.data[] | {id, origin, label}'
clay workflows test-data run <wf> --trigger TRG --rows <rowId>
clay workflows runs get <runId> --wait 300 --verbose > run.json
clay workflows runs get <runId> --nodes | jq '.nodes[] | {nodeName, status, errors}'
clay audiences records get …          # read the account back; check flags with `clay audiences records get --help`
```

Narrate node by node: input, output and status, overlaid on the diagram with `[x]`, `[!]`, `[~]` and `[ ]`. Check that the fit record took the `icp_fit` edge, that `org_name` and `icp_category` read back, and that the CRM record exists. If you have a real not-fit example, run it to exercise the default branch.

**Step 8. Publish and operate** (separate approval).

```bash
clay workflows publish <wf> --name "v1"          # the webhook now runs the live version
clay workflows alerts create <wf> --input '{"name":"Notify on every failure","metric":"run_error"}'
# Give the user webhookUrl from `triggers get`. Have the sender post an OBJECT body
# and set X-Clay-Webhook-Idempotency-Key per submission.
```

For a backfill of more than 100 historical leads, register the workflow as a routine. This requires a manual trigger: add one whose inputs match, and note that two trigger nodes are allowed [inferred from multi-trigger and merge docs]. Then run about 10 items, report, and ask before the rest.

---

## Appendix A: known gaps and contradictions in the sources

| Item | Status |
|---|---|
| Inbound webhook authentication or signing | Not documented in the sources read. Do not promise it. |
| `workflows-find-leads` and `workflows-ad-lead-forms` skills | Referenced by the workflows skill but **not present** in the local plugin copy. Use `clay workflows triggers create --help` and `test-data --help`. |
| Search as a source | `workflows-vs-tables` says unsupported, while the CLI documents Find leads (`action_source_scheduled`). Treat it as workspace-gated. |
| Waterfall enrichment | The Introducing Workflows blog says it is not yet supported except through functions. The CLI documents native waterfalls on enabled workspaces. |
| "Native list processing coming soon" (`workflows-vs-tables`) | Superseded by list mode (Repeat). |
| BinOp comparison-value key, per-node `onFailure` shape, `run_condition` and `next_best_action` shapes, `analysis` input JSON | Not shown. Read an existing node, or check `--help`. |
| Agent node output path prefix | [inferred] `$.<field>` (no `result`). Verify with `runs get --verbose`. |
