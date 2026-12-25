# Plan: inbound demo requests

One workflow. A form submission comes in, code and two checks decide who owns it, and one Salesforce Task goes to that person. No AI steps.

**Read before approving**
- **No person answered any question.** Every rule below rests on a default (Q1–Q6, Q8–Q12) or an agent's inference (Q7). Approving accepts them.
- **It can't route correctly on today's data.** `Active Customer` is blank on all 3 companies, and there are no CSM, owner or Account ID fields. The to-dos in `prereqs.json` fix that before Build.
- Catalog facts were read in a simulated Clay workspace. Build must recheck them in real Clay.

## Blueprint
`inbound-routing`. Deviations, all from the spec:
- Adds a CSM route for customers.
- No lead tiers, sequences, nurture or Slack. Every request that isn't off-limits goes to a person (Q8 default).
- Personal emails go to the fallback owner. No verified action finds a company from a name or personal email.
- No Audiences ledger. The Task and the run export are the receipts.
- Adds a CSV entry point, so Verify can run real past submissions. A draft webhook can't receive any. CSV rows can never create a Task.

## Audiences
| Role | Audience | Key | Origin | Expected count | Justification |
|---|---|---|---|---|---|
| source | Demo form submission | audience.source.demo-form-submissions | webhook: payload | under 100 a week (assumed, Q11 default) | no candidate fits: each run starts from a form POST, not a saved audience |
| source | Past and test submissions | audience.source.past-demo-submissions | csv: test-submissions.csv | 25 or more rows, supplied by a person | no candidate fits: Verify needs real submissions before the webhook is live |
| output | [GREENWARE] result | | export: deliverables/results.csv | one row per completed request | |

- The play uses no saved audience. The only one in the workspace, "Closed-won last 45d", has an empty filter and holds all 3 companies.
- Customers and off-limits companies are checked live for each request, using the company's Audiences record and `suppression_check`.
- `count from companies` returned 3 today, the same as Research.

## Function reuse
The client has no function shortlist. These two came from `functions list`.

| Function | Node | Why |
|---|---|---|
| `suppression_check` (`t_suppress`) | Check suppression | Covers partners and competitors, and cross-checks customer status (Q9 default) |
| `route_to_owner` (`wf_twinfn_route`) | not used | Returns an owner's name and email, but the Task needs a Salesforce User ID. Whether it considers open opportunities is unknown |

No new function is proposed; nothing here has been built more than once.

## Primitives
Order considered: Audiences (company lookup), Search (not needed), existing function (`suppression_check`), then workflow nodes. An account agent doesn't apply, because there is no Audiences trigger.

"Optional" inputs come from branches that may not have run; the code treats them as absent.

1. Trigger (webhook): `webhook`, one POST per submission; outputs: `$.email`, `$.first_name`, `$.last_name`, `$.company_name`. Field names are assumed until the sample arrives (Q5 default).
2. Trigger (csv_upload): `csv_upload`, one run per row; outputs: `$.case_id`, `$.email`, `$.first_name`, `$.last_name`, `$.company_name`.
3. Code: Normalize submission; inputs: `$.email`, `$.first_name`, `$.last_name`, `$.company_name` from each trigger, and `$.case_id` from the CSV, all optional; outputs: `$.entry` (`webhook` or `csv`; `csv` if any CSV value is present), `$.case_id`, `$.email`, `$.full_name`, `$.typed_company`, `$.email_status` (`ok`, `missing`, `malformed`, `personal`), `$.domain`. Uses a fixed free-mail list, and reduces the domain to its registrable form, including suffixes such as co.uk.
4. Code: Routing settings; no inputs; outputs: `$.fallback_owner_id`, `$.unmatched_account_id`, `$.task_release` (always `live`). It only returns these three fixed values, and they are kept nowhere else.
5. Conditional (rules): Work email?; inputs: `$.email_status`. `ok` → Look up company; default → Assign fallback owner.
6. Tool (clay_action): Look up company, `pkg_clay/lookup-audiences-record`, entity type `companies`; inputs: `$.domain`; outputs: `$.success`, `$.result.found`, `$.result.record.fields`.
7. Code: Read company record; inputs: `$.success`, `$.result.found`, `$.result.record.fields`; outputs: `$.lookup_status` (`matched`, `not_found`, `error`), `$.is_customer` (true only when `Active Customer`, `audf_customer`, is true), `$.csm_id`, `$.opp_owner_id`, `$.account_owner_id`, `$.account_id`, `$.industry`, `$.employees`, `$.country`, `$.needs_enrichment`. An empty or failed response is `error`, never `not_found`.
8. Conditional (rules): Customer check; inputs: `$.lookup_status`, `$.is_customer`. `error` → Assign fallback owner; customer → Assign CSM; default → Check suppression.
9. Tool (clay_function): Check suppression, `suppression_check` (`t_suppress`); inputs: `$.domain`; outputs: `$.success`, `$.result.suppressed`, `$.result.reason`.
10. Code: Read suppression result; inputs: `$.success`, `$.result.suppressed`, `$.result.reason`; outputs: `$.verdict`, `$.verdict_reason`. Verdicts:
    - `off_limits`: suppressed as partner or competitor.
    - `customer_conflict`: the reason is customer, but `Active Customer` isn't true.
    - `clear`: the reason is open_opportunity, or not suppressed with reason none.
    - `check_failed`: anything else, including empty or contradictory output.
11. Conditional (rules): Suppression outcome; inputs: `$.verdict`. `off_limits` → Stop off-limits request; `clear` → Fit data missing?; default → Assign fallback owner, so an unexpected value reaches a person.
12. Conditional (rules): Fit data missing?; inputs: `$.needs_enrichment`. True → Enrich company; default → Company matched?.
13. Tool (clay_action): Enrich company, `pkg_clay/enrich-company`; inputs: `$.domain`; outputs: `$.result.industry`, `$.result.employee_count`, `$.result.country`. The only paid enrichment. An empty result doesn't stop the run.
14. Conditional (rules): Company matched?; inputs: `$.lookup_status`. `matched` → Assign sales owner; default → Assign fallback owner.
15. Code: Assign CSM; inputs: `$.csm_id`, `$.account_id`, `$.fallback_owner_id`, `$.unmatched_account_id`; outputs: `$.route`, `$.reason`, `$.owner_id`, `$.what_id`, `$.needs_routing`. A blank CSM gives the fallback owner (Q2 default), never a sales owner.
16. Code: Assign sales owner; inputs: `$.opp_owner_id`, `$.account_owner_id`, `$.account_id`, `$.fallback_owner_id`, `$.unmatched_account_id`; outputs: `$.route`, `$.reason`, `$.owner_id`, `$.what_id`, `$.needs_routing`. First non-blank of open-opportunity owner, account owner, fallback owner (Q3 default).
17. Code: Assign fallback owner; inputs: `$.email_status`, `$.fallback_owner_id`, `$.unmatched_account_id`; optional: `$.lookup_status`, `$.account_id`, `$.verdict`, `$.verdict_reason`; outputs: `$.route`, `$.reason`, `$.owner_id`, `$.what_id`, `$.needs_routing` (always true). The reason names the check that sent it here.
18. Code: Stop off-limits request; inputs: `$.verdict_reason`; outputs: `$.route` (`off_limits`), `$.reason` (`partner` or `competitor`).
19. Code: Build Task payload; inputs: the output of whichever assign node ran (three optional objects), `$.email`, `$.full_name`, `$.typed_company`, `$.domain`; optional: `$.industry`, `$.employees`, `$.country`, `$.result.industry`, `$.result.employee_count`, `$.result.country`; outputs: `$.OwnerId`, `$.WhatId`, `$.Subject`, `$.Description`, `$.route`, `$.reason`, `$.fit_note`. Errors if the owner, account or subject is empty.
    - The assign nodes have already replaced a blank owner or Account ID with the Routing settings value.
    - Fit note: Audiences values first, then enrichment. All three criteria met = "fits"; any known value outside them = "does not fit"; otherwise "unknown". Nothing downstream reads it to route.
20. Conditional (rules): Create Task now?; inputs: `$.task_release` from Routing settings, `$.entry` from Normalize submission. One rule with two conditions, in this order: `task_release` equals the switch value, and `entry` equals `webhook`. Both true → Create Salesforce Task; default → Hold Task. The rule asks for `"off"` in the draft, and the setting always says `live`, so nothing matches.
21. Tool (clay_action): Create Salesforce Task, `pkg_salesforce/create-task`, account `aa_salesforce_demo`; inputs: `$.OwnerId`, `$.WhatId`, `$.Subject`, `$.Description`; outputs: `$.success`, `$.result.id`. The only write outside Clay (Q4 default).
22. Code: Hold Task; inputs: `$.entry`; outputs: `$.task_status` (`held`).
23. Code: [GREENWARE] result; inputs: `$.case_id`, `$.email`, `$.domain`; optional: the outputs of Stop off-limits request and Build Task payload, `$.task_status`, `$.result.id`; outputs: `$.case_id`, `$.email`, `$.domain`, `$.route`, `$.reason`, `$.owner_id`, `$.fit_note`, `$.task_status` (`created`, `held`, `none`), `$.task_id`. If a Task should have been created but has no ID, it raises an error so the run shows as failed.

Workflow failure setting: `continue_empty`, so a failed lookup, check or enrichment reaches the code that handles it.

**Fit lists, assumed; please confirm.** North America: United States, Canada, Mexico. "Field service" isn't an industry label on any current record, so the note counts these: Facilities Services, Construction, Specialty Trade Contractors, Building Equipment Contractors, Repair and Maintenance, Environmental Services, Utilities, Landscaping Services, Janitorial Services, and any label containing "field service". Other industries read "does not fit".

## Graph
| Node | Type | Goes to |
|---|---|---|
| webhook | trigger | Normalize submission |
| csv_upload | trigger | Normalize submission |
| Normalize submission | code | Routing settings |
| Routing settings | code | Work email? |
| Work email? | conditional | Look up company, Assign fallback owner |
| Look up company | tool | Read company record |
| Read company record | code | Customer check |
| Customer check | conditional | Assign fallback owner, Assign CSM, Check suppression |
| Check suppression | tool | Read suppression result |
| Read suppression result | code | Suppression outcome |
| Suppression outcome | conditional | Stop off-limits request, Fit data missing?, Assign fallback owner |
| Fit data missing? | conditional | Enrich company, Company matched? |
| Enrich company | tool | Company matched? |
| Company matched? | conditional | Assign sales owner, Assign fallback owner |
| Assign CSM | code | Build Task payload |
| Assign sales owner | code | Build Task payload |
| Assign fallback owner | code | Build Task payload |
| Stop off-limits request | code | [GREENWARE] result |
| Build Task payload | code | Create Task now? |
| Create Task now? | conditional | Create Salesforce Task, Hold Task |
| Create Salesforce Task | tool | [GREENWARE] result |
| Hold Task | code | [GREENWARE] result |
| [GREENWARE] result | code | — |

Each request ends on one route: CSM, sales, fallback or off-limits. The first three share one payload node and one Task node. Off-limits requests have no path to the Task. Picture: `workflow.mmd`.

## Gates
| Gate | Where | Contract |
|---|---|---|
| Customer check | Customer check, before the function, enrichment and any sales owner | A1, A5 |
| Off-limits check | Suppression outcome, before enrichment | A4, A5 |
| Uncertain cases go to a person | Default routes of Work email?, Suppression outcome and Company matched?, plus the lookup-error rule | A3 |
| Sales owner order | Assign sales owner | A2 |
| Payload completeness | Build Task payload | A6, A8 |
| No outside write before Gate B | Create Task now?, `"off"` in the draft | A7 |
| Speed and labeled history | Measured at Build Task payload | A9, A10 |

After Gate B, Publish makes one change, listed in `golive.md`: the switch goes from `"off"` to `"live"`. CSV rows still can't create Tasks.

## Cost estimate
- `suppression_check`: once per request with a work email, unless the company is a customer or the lookup failed. Its cost is unknown.
- Enrich company: at most once per request, only after both checks pass and only when industry, size or country is missing.
- Look up company: once per request with a work email. Whether Clay charges for it is unverified.
- Create Salesforce Task: once per live request that isn't off-limits. It may use an action credit.

Volume: 433 runs/month

That is the Q11 default's upper limit, 100 a week, not a measured number.

## Risks
**Would stop the play working**
1. **Customers sent to sales.** If a customer is missing from Audiences or its flag is blank, only `suppression_check` could catch it. Mitigation: the sync to-do must cover every customer and owned account before Build.
2. **No owner or account data.** Without the four synced fields, every Task goes to the fallback owner. Build stops if they don't exist.
3. **A10 can't pass yet.** `gold/routing_truth.jsonl` doesn't exist, and Gate A checks for it. Supply at least 20 labeled submissions, or waive it knowingly. A waiver isn't a pass.

**Could fail at Verify**

4. **Some cases may lack an example.** The workspace has no customer, open-opportunity, partner or competitor to test with. `test-submissions.csv` must include them.
5. **Optional inputs.** Several code nodes read from branches that may not have run. Build checks this first with `graph validate`. If Clay refuses, it adds a merge node and records the change.
6. **Unproven Clay behavior:** `suppression_check` when it fails, `continue_empty` on a function call, two triggers feeding one node, and the switch's exact path in `golive.md`. Build reads each back.

**After go-live**

7. **Duplicate Tasks.** A resent form without a stable `X-Clay-Webhook-Idempotency-Key` creates a second Task.
8. **Retests are real.** Once the switch is live, a test run on a webhook row creates a real Task. Use CSV rows to retest.
9. **Shared domains.** The lookup returns one company per domain, so two accounts on one domain can't be compared.
10. **Webhook security.** Clay's docs don't describe signing for inbound webhooks. Keep the URL private.

**Choices to confirm at Gate A**
- A customer that is also a partner or competitor goes to its CSM.
- When `suppression_check` says customer and `Active Customer` doesn't, the fallback owner decides. A churned customer could land there instead of with sales.
- An open opportunity with no readable owner goes to the account owner.
- Matched companies with no Account ID, and all unmatched requests, attach to one "Unmatched inbound" Salesforce Account.
- The fit lists above.

## Build steps
1. Check inputs: `gw clay whoami`, `gw clay app-accounts list`, `gw clay audiences fields list --entity-type companies`. Stop if the four synced fields, the fallback owner ID or the unmatched Account ID are missing.
2. Recheck in real Clay: `gw clay workflows actions schema` for the lookup, enrichment and Task actions; `gw clay functions get function:t_suppress`.
3. `gw clay budgets list`, then `gw clay workflows create --name "[GREENWARE] inbound: route demo requests"`, then `gw clay workflows update <wf> --on-node-failure continue_empty`.
4. `gw clay workflows triggers create <wf>` for `demo-form` (webhook) and `past-submissions` (csv_upload), then `gw clay workflows triggers get` on each.
5. `gw clay workflows triggers csv upload <trg> --file test-submissions.csv`. Upload only; don't run it.
6. `gw clay workflows code test` for each code node, including empty, failed and contradictory inputs.
7. `gw clay workflows nodes create <wf>` in the order of the Graph table. Read each back with `nodes get`.
8. On Create Task now?, put the switch condition first with the value `"off"`. Confirm its path matches `golive.md`.
9. `gw clay workflows graph validate <wf>`, then `gw clay workflows graph get <wf> --mode full`, and compare it with the Graph table.
10. `gw clay workflows groups create <wf>` for three groups: Identify and check, Enrich and assign, Hand over.
11. `gw clay workflows graph format <wf>`, `gw clay workflows diagram <wf>`, `gw clay workflows estimate-credits <wf>`.

Never run Create Salesforce Task during Build, not even with `nodes test`. Verify runs the CSV rows, plus the sample submission on the webhook trigger, with the switch off.
