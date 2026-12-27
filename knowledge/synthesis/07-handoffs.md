# 07 · Handoffs: giving work to a rep

Read this before replacing the handoff a person chose. A Salesforce task, a HubSpot task or a Slack message to the owner can nearly always be kept: the workflow looks up what it needs when it runs.

Labels: **[recorded]** comes from Clay's own action definitions or CLI help (`fixtures/twin/recorded-handoff-actions.json`, 2026-12-24). **[CRM]** is general knowledge of the tool, **[assumed]** has no source yet: confirm both in the client's workspace.

## What the graph must do in each case

`07-handoffs-graph.md`, beside this file, has a tested Salesforce graph with the queries and code for every row. Read it in Plan and Build, and copy from it.

| Case | The graph must |
|---|---|
| Blank or unsafe domain | hold it before any lookup |
| Near match only (`dropbox.com` for `box.com`) | treat it as no account |
| A record on a sub-domain of it, on a page of it (`etsy.com/shop/acme` for `etsy.com`), or with an unreadable website | hold it |
| One exact match | go on with that record, not the first row |
| Several exact matches, or the query's limit reached | hold it, listing the candidates |
| No account | look for an open lead, then for people at that email domain, then create a lead for the rep the client's rule names |
| No account or lead, but contacts or leads with that email domain | hold it, naming their accounts; never take an owner from them |
| Open lead | give the task to the lead's own owner, on `WhoId` |
| Open task already | stop: it is handed over |
| No owner | hold it, never guess |
| Inactive owner | give it to whoever the client's rep list says takes over; with nobody named, hold it, giving the owner ID |
| Failed lookup | fail the run; never read it as "not found" |
| Failed send | fail the run; write no "sent" marker |

"Hold" means a person is told, with the company, the reason and the records to check. Report held counts by reason, so a person can fix the CRM once instead of row by row.

## Rules for every handoff
1. **Look up, don't ask.** An owner's ID and whether they are active are lookups. Their name, work email and who takes over for someone who left are on the client's rep list, which Greenware keeps ("Who gets it" below). Ask only for what no lookup holds: the routing rule for new companies, where held ones go, and whether plays may create records.
2. **A search finds candidates; code decides.** `Website LIKE '%box.com%'` returns only `dropbox.com` when box.com isn't in the CRM.
   - Before: a code step takes off `https://` and `www`, and holds anything but a company's own domain: blank, a sub-domain, a space, an apostrophe, a path, personal email (gmail.com), a shared site (weebly.com).
   - Query: select `Website`, `LIMIT 50`. Fifty rows back means the right one may be cut off: hold.
   - After: a code step compares whole hosts over all rows (05 lesson 13). Never shorten one: `acme.asso.fr` and `other.asso.fr` are two companies.
3. **Escape every text value a query gets**, a cleaned domain too: a code step runs 07b's `soql()` on it and returns `<name>_soql`, the only form a query takes. Left as it is, an apostrophe or backslash breaks the query or changes what it finds. Still search by domain or Id: two companies share a name.
4. **A failed lookup is not "not found".** Pin the lookup's whole output (`$`) to the code step. Only `success` true with `result` null, or no records, means nothing was found; anything else raises an error. A null result is [recorded] for `actions test`; that a workflow step completes the same way is [assumed].
5. **Leave `onNodeFailure` unset** for lookups and writes. `continue_empty` fits only a step whose empty answer is harmless, such as optional enrichment. Even then missing inputs, credits, account problems, misconfigured steps and Clay errors fail the run [recorded].
6. **Bind fields as `<container>|<field>`**: `object_fields|OwnerId`. A bare `OwnerId` is dropped at run time without an error [recorded]. List the fields with `actions dynamic-fields <pkg> <key> object_fields --type input --account <id> --inputs '{"object_type":"Task"}'`.
7. **Prove the output path before go-live.** Most of these actions declare no output [recorded], so `$.result.records[0]…` is [assumed]. If it differs live, every known account looks like "no account" and becomes a lead. The contract needs an assertion that accounts known to be in the CRM reach the live-run check before the task step (rule 8), in the client's workspace: three or more, the number a pass needs unless the factory changed `minRealRowsPerAssertion`.
8. **Test runs write for real.** Every write here reaches outside Clay, so put a live-run check right before it (05 P2): a conditional that goes on to the write only when the run-mode constant is `live`, and whose default route ends in a step that returns what would have been written. A test run completes the check and stops there, so it proves everything before the write. `golive.md` flips the constant. `gw clay` refuses a test that could reach a write without the check, or with a run mode that comes from the row. `07-handoffs-graph.md` shows where the checks go.
9. **Reruns repeat writes.** Look for the earlier record before each create, and write a marker only after a step has read that the send worked.

## Who gets it
The client's own routing rule comes first (`routing.owner`), then the account's owner. An open lead's owner gets its task. Use the seed deal's owner only when the client says so. No owner: hold. Check that whoever is chosen is active, the rule's rep too.

**One step decides who receives it.** Send the chosen owner's ID through `[GREENWARE] who gets this`, whose code Greenware writes from the client's rep list. It takes the owner and the CRM's answer about whoever should get the row. It gives `send_to` (their CRM ID) and `send_to_email`, both empty unless that person is on the list, and the CRM says they are active. For someone who left, that is the person who takes over. `reason` says why a row is held: no owner, an owner nobody identified, nobody to take over, or an inactive or unclear answer. Copy the steps from `07-handoffs-graph.md`, "The steps every handoff goes through". So:

- Let an inactive owner through to the step. Only the list knows who takes over.
- The plan's `## Graph` table says for each step who gets what it sends or writes outside Clay, under `Who gets it`: `rep`, `the prospect`, `a system: <name>`, `fixed: <channel or person>`, `a Clay user` for a rep task whose person depends on the row, or `nobody` for a step that only reads or saves in Clay. For a tool other than Slack, Salesforce, HubSpot, Outreach or Smartlead it names the field too: `rep, in to`. A loop, map, repeat or fork answers for everything in it: its type never shows that nothing is sent.
- A `rep` step's recipient, owner or assignee is pinned straight to `$.send_to` or `$.send_to_email`. Build refuses anything else, whatever stands in front of it.
- A message to the prospect stays the prospect's: `the prospect`, with their own address. The rep gets a step of their own.
- Put a conditional on `send_to` not empty on the only way into each `rep` step, Slack included, and end the other route held with `reason`. The live-run check comes right in front of the send, after every other check, because Gate B counts a row for a rep only when it got that far.

## Salesforce
There is no "create task" action. Tasks, leads and accounts are all objects.

| Job | Action [recorded] | Inputs |
|---|---|---|
| Look up by query | `salesforce-lookup-via-soql` | `soql_query` |
| Look up by field | `salesforce-lookup-record-v2` | `object_type` (a fixed value), `dynamicFields\|<field>`, `exact_match`; a contains search unless that is on |
| Look up by Id | `salesforce-lookup-by-id` | `object_type`, `dynamicFields\|<field>` |
| Create | `create-object` | `object_type`, `object_fields\|<field>`; leave `duplicate_rule_override` off |
| Update | `update-object` | `recordId`, `object_type`, `object_fields\|<field>` |
| Create or update | `upsert-object` | needs an external ID field (01 §9.3) |

- **Account** [CRM]: `SELECT Id, Name, Website, Owner.Id, Owner.Name, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain_soql}}%' LIMIT 50`. An account with no website isn't found this way, hence the next two.
- **Open lead** [CRM]: the same on `Lead`, with `Company` for `Name` and `AND IsConverted = false`.
- **People there** [CRM], before a new lead: `SELECT Id, Email, AccountId, Account.Name FROM Contact WHERE Email LIKE '%@{{domain_soql}}' LIMIT 50`, and `SELECT Id, Company, Email FROM Lead WHERE Email LIKE '%@{{domain_soql}}' AND IsConverted = false LIMIT 50`. Any row means hold. Only the client's own rule can send a single open lead to its owner. Say in the spec what this still misses: an account with neither a website nor contacts, and contacts on a sub-domain address.
- **New lead** [CRM]: `Company`, `LastName` (required: the buyer found, else "Unknown"), `Website` (the next run finds it by this), `OwnerId`. Create an Account only when the client allows it.
- **Task** [CRM]: `OwnerId`, `Subject`, and `WhatId` for an account or `WhoId` for a lead, never both for a lead. With no `OwnerId` it goes to whoever connected Salesforce, and so does any other new record. Build refuses that, unless the plan says `owner: whoever connected Salesforce` for the step. An inactive owner is refused.
- **Won deals** [CRM]: 07b has the query for each account's latest won deal and its owner. `RecordTypeId` takes only an ID: filter by `RecordType.DeveloperName`.
- **Open task**: a stable subject, then `WhatId = … AND Subject = … AND IsClosed = false`; for a lead, `WhoId = …`.

## HubSpot
- `hubspot-lookup-object`: `objectTypeId`, `fields|<property>`, `limit` (10 by default). `fields|domain` is reduced to the root domain. Blank properties are left out, so an unowned company has no `hubspot_owner_id` [recorded]. Compare and hold as above. Before creating a company or lead, look for contacts there: type `0-1`, `fields|hs_email_domain` [CRM]. Anyone found means hold.
- `hubspot-find-owner`: `ownerId`, `email`, or both [recorded]. Its whole output goes to `[GREENWARE] who gets this`. An owner who left is `archived`, or isn't found [CRM].
- **Task** [assumed: a task is like any other object]: `hubspot-create-object`, type `0-27`, with `fields|hs_task_subject` and `fields|hubspot_owner_id` (a number, not an email). It may need `fields|hs_timestamp`, its due time: confirm live. Look for the earlier one first by `fields|hs_task_subject`. Link it with `associationFields|…` or `hubspot-create-association`.

## Slack
- `slack-send-message-to-dm`: always set `recipientType`. With "email", `recipient` is the address [recorded]. Bind it to `{{send_to_email}}`, not to the ID a Slack lookup returns. `slack-lookup-user-by-email` can stand before it as a check: go on only when `$.result.id` is set and `$.result.deleted` is not true.
- `send-message-to-channel-botname` posts to a channel the Clay app was added to [recorded].
- Sent means `$.result.wasSent` is true [recorded field]. No duplicate check is known [assumed]: keep a marker on the record (05 P1).

## Outreach and Google Sheets
- `outreach-create-task` needs Outreach's own numbers for `subject_id` and `owner_id`. Its definition names the lookups: Lookup Prospect, and Lookup Mailbox by Email Address [recorded]. Find both in the client's catalog. That user number is on no rep list, so with a play that hands work to reps only a fixed one passes Build: prefer a CRM task or Slack.
- `google-sheets-add-row-v2` always adds: look the row up first. Use a sheet only when the person asked for one.

## What a person must connect
One connection per tool, with write access for the objects used: `gw clay app-accounts list --filter type=<type>`, and check the tenant (05 §16). A missing connection is a go-live task, not a reason to change the handoff.

## When a handoff can't be kept
Search the catalog twice, by tool and by job (01 §9.3). Then record it as its own ruling: the person's answer, what it would become, and why.
