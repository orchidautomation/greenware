# Plan: job-change job changes → old AE

**Don't approve this version yet.** The job-change marker and LinkedIn URL don't exist in Clay, so the source segment's filter can't be finished. Load them (To-dos 1 and 2 below), then send the plan back so it can be re-planned with the full filter. The graph, gates and writes can be reviewed now. The four decisions needed are in `needs-ruling.md`.

**To-dos before approval**
1. Load the job-change list onto people in Clay: job-change marker, LinkedIn URL, old account's Salesforce Account Id, won-deal owner's Salesforce User Id.
2. Fill in `Active Customer` on companies. It is blank on all 3, so the play would watch nobody (`crm.customer.flag`, blocked).

No question has been answered by a person, so every rule from Q1–Q12 is a default or an agent finding. The full list is under Assumptions in `spec.md`.

## Blueprint
`job-change-tracking`, signal variant. Deviations:
- **No persona, usage-tier, draft or sequence steps.** The handoff is a Salesforce task (default, `outreach.handoff`).
- **No scheduled fallback.** No job-change or person-enrichment action was found in this workspace's catalog.
- **No old-account churn branch.** Out of scope in the spec.
- **Hold and release** follows `05-field-lessons.md` P1: the kill switch starts off, and the release trigger is a later change.

## Audiences
| Role | Audience | Key | Origin | Expected count | Justification |
|---|---|---|---|---|---|
| source | [GREENWARE] job-change: WATCHLIST | audience.source.job-change | new | unknown; likely 0 today, because Active Customer is true on 0 companies | no candidate fits: no saved people audience, recipe or standard exists. The filter is incomplete until the job-change and LinkedIn fields exist |
| held | [GREENWARE] job-change: HELD LIST | audience.held.job-change-switch-off | new | 0 at launch | Exact match on the play's own status field, as A9 requires |

**Source cut**
- **Target (A1):** job-change marker set, `Active Customer` true on the old account, and LinkedIn URL present.
- **What `prereqs.json` holds:** only the `Active Customer` condition, the one part with a real field id. It would also watch non-champions, so it isn't the approved cut.
- **Query:** `count from people where account.audf_synth0001 = true`. The syntax is unverified.
- **Evidence:** the simulated Clay returned `twin_unsupported` for both the query and the filter, so neither the count nor sample ids could be compared. `count from companies where audf_synth0001 = true` returns 0.

**Suppression** has no saved audience. `suppression_check` runs on each move, because Audiences has no partner or competitor field.

**Report:** `deliverables/results.csv`, exported from the `Emit result` node. It is a file to open, not a notification.

## Function reuse
The client has no function shortlist. These two come from the live catalog (`gw clay functions list`).

| Function | Id | Node | Why |
|---|---|---|---|
| suppression_check | t_synth0001 | `suppression_check` | Covers customer, open opportunity, partner and competitor by domain. Schema read, not run |
| route_to_owner | wf_synth0001 | `route_to_owner` | Names the new company's current owner in the task. It never picks the old AE |

No new reusable function is proposed; nothing here is built twice.

## Primitives
Event and record paths are unverified. Build reads them from the trigger's `outputSchema` before wiring anything.

1. Trigger (audience_signal, `CONTACT`): the contract's `Job change event`. Bound to the new JobChange signal; one run per move. Outputs: the event (new company name and domain, new title, detected date) and the job-change's record.
2. Merge: `Play settings`; four static values a person can edit without touching code; outputs: `$.run_mode` (`test`), `$.kill_switch` (`off`), `$.departed_ae_ids`, `$.known_accounts` (one `name|domain` entry per company in Audiences).
3. Code: `Validate move`; inputs: event and record fields; outputs: `$.route`, `$.outcome`, `$.reason`, `$.new_domain`, `$.new_company`, `$.new_title`, `$.old_company`, `$.person`. Compares registrable domains. Checks same company, excluded role, below manager, unclear title and missing domain.
4. Conditional (rules): `Move valid?`; inputs: `$.route`.
5. Tool (clay_action `pkg_clay` / `lookup-audiences-record`): `Look up new company`; companies by domain; inputs: `$.new_domain`; outputs: `$.success`, `$.result.found`, `$.result.record.fields`.
6. Code: `Check history`; inputs: `$.new_domain`, `$.success`, `$.result.record.fields`, and the person's `[GREENWARE] job-change: Handed Off`; outputs: `$.route`, `$.outcome`, `$.reason`. A failed lookup ends `held:suppression_error`.
7. Conditional (rules): `History clear?`; inputs: `$.route`.
8. Tool (clay_function t_synth0001): `suppression_check`; inputs: `$.new_domain`; outputs: `$.success`, `$.result.suppressed`, `$.result.reason`.
9. Code: `Check suppression`; inputs: `$.success`, `$.result.suppressed`, `$.result.reason`, `$.new_company`, `$.new_domain`, `$.known_accounts`; outputs: `$.route`, `$.outcome`, `$.reason`. Only an explicit `suppressed` = false with reason `none` is clear. A known account with the same normalized name on another domain ends `held:company_match_conflict`.
10. Conditional (rules): `Suppression clear?`; inputs: `$.route`.
11. Code: `Find old AE`; inputs: the record's won-deal owner User Id and Salesforce Account Id, `$.departed_ae_ids`; outputs: `$.route`, `$.outcome`, `$.reason`, `$.owner_id`, `$.account_id`. No fallback AE.
12. Conditional (rules): `Old AE found?`; inputs: `$.route`.
13. Tool (clay_action `pkg_clay` / `enrich-company`): `Enrich new company`; inputs: `$.new_domain`; outputs: `$.result.name`, `$.result.employee_count`, `$.result.country`, `$.result.industry`.
14. Code: `Check firmographics`; inputs: `$.result.employee_count`, `$.result.country`; outputs: `$.firmographic` (`pass`, `fail` or `unknown`). 200–2,000 inclusive; United States, Canada or Mexico, including common country codes.
15. Conditional (rules): `Firmographics pass?`; inputs: `$.firmographic`.
16. Agent (Claygent, web search on): `Label field service`; inputs: `$.new_domain`, `$.result.name`, `$.result.industry`; outputs: `$.label` (`field_service`, `not_field_service` or `not_found`), `$.evidence`.
17. Code: `Decide fit`; inputs: `$.firmographic`, `$.label`, `$.evidence`; outputs: `$.route`, `$.outcome`, `$.reason`, `$.fit_result`. The only place fit is decided; a blank label ends `held:fit_unknown`.
18. Conditional (rules): `Fit?`; inputs: `$.route`.
19. Workflow function (wf_synth0001): `route_to_owner`; inputs: `$.new_domain`; outputs: `$.result.owner_name`.
20. Code: `Build handoff`; inputs: `$.owner_id`, `$.account_id`, `$.person`, `$.old_company`, `$.new_company`, `$.new_title`, `$.evidence`, `$.result.owner_name`; outputs: `$.OwnerId`, `$.WhatId`, `$.Subject`, `$.Description`. A blank current owner is left out of the text.
21. Conditional (rules): `Kill switch`; inputs: `$.kill_switch`. `on` → `Create AE task`; default → `Hold handoff`.
22. Tool (clay_action `pkg_salesforce` / `create-task`, account `aa_synth0001`): `Create AE task`; inputs: `$.OwnerId`, `$.WhatId`, `$.Subject`, `$.Description`; outputs: `$.success`, `$.result.id`. The only write outside Clay.
23. Code: `Hold handoff`; inputs: `$.OwnerId`, `$.WhatId`, `$.Subject`, `$.Description`; outputs: `$.outcome`, `$.reason`, `$.payload_preview`.
24. Code: `Emit result`; inputs: `$.outcome` and `$.reason` from whichever branch ran, `$.success` and `$.result.id` from the task, `$.fit_result`, and the move fields; outputs: `$.person`, `$.old_company`, `$.new_company`, `$.new_title`, `$.outcome`, `$.reason`, `$.fit_result`, `$.payload_preview`, `$.status`, `$.receipt`, `$.play_at`, `$.held_move`, `$.handed_off`. Branch inputs are optional. A task that didn't succeed ends `held:task_failed`.
25. Conditional (rules): `Mode gate`; inputs: `$.run_mode`. `live` → `Write status`; default → `End run`.
26. Write to Audiences (`pkg_clay` / `upsert-audiences-record`, `CONTACT`, by record id): `Write status`; inputs: `$.status`, `$.receipt`, `$.play_at`, `$.held_move`. Writes the five shared fields, `[GREENWARE] job-change: Status`, and `Held Move` when there is one.
27. Conditional (rules): `Task created?`; inputs: `$.outcome`. `handed_off` → `Write person history`; default → `End run`.
28. Write to Audiences (`CONTACT`, by record id): `Write person history`; inputs: `$.handed_off`. Stores the existing domains plus the new one.
29. Write to Audiences (`ACCOUNT`, by domain): `Write company cooldown`; inputs: `$.new_domain`, `$.play_at`. Sets `[GREENWARE] job-change: Last Handoff`.
30. Code: `End run`; does nothing. It gives the two conditionals a default route.

**Why lookups instead of an account agent:** the new company often isn't in Audiences, so an account agent has no account to read. The checks before enrichment also have to be deterministic.

## Graph
| Node | Type | Goes to |
|---|---|---|
| audience_signal | trigger | Play settings |
| Play settings | merge | Validate move |
| Validate move | code | Move valid? |
| Move valid? | conditional | Look up new company, Emit result |
| Look up new company | tool | Check history |
| Check history | code | History clear? |
| History clear? | conditional | suppression_check, Emit result |
| suppression_check | tool | Check suppression |
| Check suppression | code | Suppression clear? |
| Suppression clear? | conditional | Find old AE, Emit result |
| Find old AE | code | Old AE found? |
| Old AE found? | conditional | Enrich new company, Emit result |
| Enrich new company | tool | Check firmographics |
| Check firmographics | code | Firmographics pass? |
| Firmographics pass? | conditional | Label field service, Decide fit |
| Label field service | agent | Decide fit |
| Decide fit | code | Fit? |
| Fit? | conditional | route_to_owner, Emit result |
| route_to_owner | subworkflow | Build handoff |
| Build handoff | code | Kill switch |
| Kill switch | conditional | Create AE task, Hold handoff |
| Create AE task | tool | Emit result |
| Hold handoff | code | Emit result |
| Emit result | code | Mode gate |
| Mode gate | conditional | Write status, End run |
| Write status | tool | Task created? |
| Task created? | conditional | Write person history, End run |
| Write person history | tool | Write company cooldown |
| Write company cooldown | tool | — |
| End run | code | — |

- `audience_signal` is the trigger the spec and A1 call `Job change event`.
- In each check, the second target is the default route, so anything unexpected stops with a reason.
- The workflow uses `continue_empty` on failed steps, so a failed action still reaches `Emit result` with a hold reason.

## Gates
| Gate | Where | Contract |
|---|---|---|
| Who is watched | Signal on the WATCHLIST segment | A1 |
| Move validation | `Validate move` | A2 |
| Dedupe and 30-day cooldown | `Check history` | A4 |
| Off-limits companies, before any paid enrichment or AI | `suppression_check`, `Check suppression` | A3 |
| Right AE or hold | `Find old AE` | A5 |
| Fit: rules first, AI only if they pass | `Check firmographics`, `Label field service`, `Decide fit` | A6 |
| Consent before the Salesforce write | `Kill switch`, off | A7 |
| One result row on every branch | `Emit result` | A8, A10 |
| Test runs write no fields | `Mode gate` | A9 |

At go-live only `run_mode` changes (`golive.md`). The kill switch stays off. Turning it on, with the release trigger on the HELD LIST, is a later approved change.

## Cost estimate
- Signal: JobChange — price per result unknown until the signal is created
- `suppression_check`: once per move that passes validation and history. Its cost is unknown.
- `Enrich new company`: once per move that passes suppression and has an active old AE.
- `Label field service`: once per company that passes headcount and country.
- `route_to_owner`: once per company that fits. Its cost is unknown.
- Audiences writes and the Salesforce task may use action credits, in live runs only.

Move volume is unknown: no past job-change events could be read.

## Risks
| Risk | What happens | Mitigation |
|---|---|---|
| Source filter is incomplete | Approving now creates a segment without the job-change and LinkedIn conditions, so A1 fails | Load the fields, then re-plan (ruling 1) |
| `Active Customer` is blank | The play watches nobody | A person fills it in (ruling 2) |
| LinkedIn coverage is 0 of 3; the floor is 90% | Champions without a URL aren't monitored | Load URLs. Confirm Clay's signal reads the field you load them into |
| Name-conflict check uses a stored list | No action here finds a company by name. New accounts are missed until the list is refreshed | Build fills it from Audiences; a person refreshes it (ruling 3) |
| Accounts sharing a LinkedIn page | Can't be matched; Audiences has no such field | Accepted limit in the spec |
| Two moves to one company at once | Both could pass the cooldown. No one-at-a-time setting is documented for signal triggers | Can't cause a duplicate task while the switch is off. Settle it at switch-on (ruling 4) |
| Event format is unverified | With no company domain, every move ends `held:no_company_domain` | A person supplies one real event before Verify |
| Old AE and Account Id come from the loaded list | A stale list routes to the wrong AE, and A5 can't be fully proven inside Clay | Reload when deals close. Verify compares with Audiences deals where it can |
| Salesforce tenant is unconfirmed | Tasks could land in the wrong org | A person confirms it before Gate B |
| Merge nodes may be disabled in this workspace | `Play settings` can't be built, and the go-live edit has no target | Build stops and reports it; it must not move `run_mode` into code |
| No gold file or real events | A10 can't pass, and A2–A9 lack real runs | A person supplies both before Verify |

**Field budget:** 4 new play fields of the 5 allowed. The five shared `[GREENWARE] Play` fields on people are exempt.

## Build steps
Gate A first creates the fields and audiences. The engine then creates the JobChange signal **paused**. Resuming it spends credits and stays a person's separate decision, after reading its price in Clay.

1. `gw clay signals get <td_synth0002>`: confirm it is paused, watches only the WATCHLIST, and filters at confidence 90 or higher.
2. `gw clay budgets list`, then `gw clay workflows create --name "[GREENWARE] job-change"`.
3. `gw clay workflows update <wf> --on-node-failure continue_empty`.
4. `gw clay workflows triggers create <wf> --input trigger.json`, then `triggers get <trg>` to read the event paths.
5. `gw clay audiences records get --entity-type companies --ids 101,102,103` to fill `known_accounts`. Re-read the company count first and include any new companies.
6. `gw clay workflows code test --file <handler>.py --inputs <case>.json` for each code node, covering the cases in A2–A6.
7. `gw clay workflows nodes create <wf> --input <node>.json`, in Graph order; `nodes get` after each.
8. `gw clay workflows groups create <wf> --node-ids … --name …` for: Validate and suppress, Fit, Handoff, Result and writes.
9. `gw clay workflows graph validate <wf>`, `graph format <wf>`, `diagram <wf>`.
10. `gw clay workflows graph get <wf> --mode full`: check every default route, and that `Create AE task` is only on the switch-on branch.

Build creates no other trigger, publishes nothing and never resumes the signal. After runs exist, the report is `gw clay workflows runs export start <wf> --node <Emit result id> --status completed`.
