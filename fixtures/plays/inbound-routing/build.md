# Build: inbound demo requests

## Blocked
Nothing was built. This is the fourth Build attempt to stop here, and `gw retry` alone will stop here again.

- **Why:** plan Build step 1 says to stop if the four synced fields, the fallback owner ID or the unmatched Account ID are missing. All are missing.
- **Gate A:** the ruling ("take every recommendation") settles design choices but supplies no IDs or data.

**Checked in this attempt (simulated Clay, `ws_demo`)**

| Check | Result |
|---|---|
| Company fields in Audiences | `audf_customer`, `domain` and the `[GREENWARE]` fields only. None of the four synced fields |
| Company records | 3 |
| Companies with `Active Customer` = true | 0 |
| Workflows | none |
| `setup.json` to-dos needed by Build | all six `pending` |
| `test-submissions.csv` | not in the play folder |

**What you need to do, before the next retry**

| To-do key | Do this | `--value` |
|---|---|---|
| `audiences.owner_fields` | Sync CSM User ID, account owner User ID, open-opportunity owner User ID and Account ID from Salesforce onto companies | the four field names |
| `audiences.customer_sync` | Sync every customer and owned account, with `Active Customer` = true on customers | a short note |
| `routing.fallback_owner` | Name the fallback owner | their Salesforce User ID |
| `salesforce.unmatched_account` | Create or choose "Unmatched inbound" in Salesforce | its Account ID |
| `form.sample` | Get one real submission as the form tool posts it | the JSON payload |
| `test.submissions` | Save `test-submissions.csv` in the play folder, covering the cases in `prereqs.json` | the file name |

For each, run `gw todo done acme/inbound <key> --value "<value>"`, then `gw retry acme/inbound`.

Recording a to-do isn't enough for the two syncs: Build reads Audiences to confirm them. If this simulated workspace can't be given those fields and records, the play can't get past Build as planned. Building with placeholder data would mean changing the plan, which is your call.

`gold/routing_truth.jsonl` isn't needed to build, but without it A10 stays unproven.

## Built
Nothing. No workflow, trigger or node was created, and no test runs were started.

## Deviations from plan
None. The plan's own stop condition applied.

## Open issues
- When Build resumes, it still has to recheck the action schemas and `suppression_check` (plan step 2). Catalog facts so far come from the simulation.
- The build will rest on these unconfirmed requirements: `crm.customer.definition`, `crm.customer.flag`, `crm.open_opp`, `crm.account.id`, `crm.user.id`, `identity.company.match`, `identity.email.domain_type`, `identity.person`, `intake.dedupe` and `intake.form.payload` (the rest are in `requirements.json`).
