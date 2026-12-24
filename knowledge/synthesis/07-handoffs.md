# 07 · Handoffs: giving work to a rep

Read this before replacing the handoff a person chose. A Salesforce task, a HubSpot task or a Slack message to the owner can nearly always be kept: the workflow looks up what it needs when it runs.

Labels: **[recorded]** comes from Clay's own action definitions or CLI help (`fixtures/twin/recorded-handoff-actions.json`, 2026-12-24). **[CRM]** is general knowledge of the tool: confirm it in the client's workspace.

## Rules for every handoff
1. **Look up, don't ask.** An owner's name, email and whether they are active are lookups, not questions or to-dos for a person. Ask only for what no lookup holds: the fallback rep or channel, and whether new accounts may be created.
2. **Lookup → conditional → write.** A lookup that finds nothing answers `$.result` = null and the step completes [recorded: `actions test --help`]. Branch on the found Id being `Empty`, with the not-found side as a real route. Set `onNodeFailure: continue_empty` if a failed lookup should take that route too.
3. **Check the search value first.** A blank domain in `LIKE '%{{domain}}%'` matches every account [CRM].
4. **Bind fields as `<container>|<field>`**: `object_fields|OwnerId`. A bare `OwnerId` is dropped at run time without an error [recorded: `actions dynamic-fields --help`]. List the client's fields with `actions dynamic-fields <pkg> <key> object_fields --type input --account <id> --inputs '{"object_type":"Task"}'`.
5. **Most of these actions declare no output** [recorded], so the paths below are [CRM] or the simulator's. Simulated steps mark them `simulatorAssumption`. Read the real ones from `runs steps` of a test in the client's workspace before anything depends on them.
6. **Test runs write for real.** Every write here reaches outside Clay, so it sits behind the live-run guard (05 P2). The lookups are reads.
7. **Reruns repeat writes.** Look for the earlier record before each create.

## Salesforce
There is no "create task" action. Tasks, leads and accounts are all objects.

| Job | Action [recorded] | Inputs |
|---|---|---|
| Look up by query | `salesforce-lookup-via-soql` | `soql_query` |
| Look up by field | `salesforce-lookup-record-v2` | `object_type` (a fixed value), `dynamicFields\|<field>`, `exact_match` |
| Look up by Id | `salesforce-lookup-by-id` | `object_type`, `dynamicFields\|<field>` |
| Create | `create-object` | `object_type`, `object_fields\|<field>`, `duplicate_rule_override` |
| Update | `update-object` | `recordId`, `object_type`, `object_fields\|<field>` |
| Create or update | `upsert-object` | `object_type`, `object_fields\|<field>`; needs an external ID field (01 §9.3) |

- **Account and owner in one step** [CRM]: `SELECT Id, Name, Owner.Id, Owner.Name, Owner.Email, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain}}%' LIMIT 2`. Two rows mean an ambiguous match (`LIKE` also finds `notacme.com`): hold it, don't pick one.
- **By field** is a contains search unless `exact_match` is on [recorded]. Exact on a bare domain misses `https://www.acme.com` [CRM].
- **From a won deal**: the Audiences deal field `owner_id` holds the owner's User Id where it is synced from Salesforce [CRM]. Look it up: `SELECT Name, Email, IsActive FROM User WHERE Id = '{{owner_id}}'`.
- **Task** [CRM]: `OwnerId` (the rep), `WhatId` (the account) or `WhoId` (a contact or lead; a lead's task takes no `WhatId`), `Subject`, `Description`, `ActivityDate`. With no `OwnerId` the task goes to whoever connected Salesforce. Salesforce refuses an inactive owner, so check `IsActive` first.
- **No duplicate on a rerun**: put a stable marker in the subject, then look for `WhatId = … AND Subject = … AND IsClosed = false`. `duplicate_rule_override` turns off the client's own duplicate rules [recorded]: leave it off.
- Escape an apostrophe in a SOQL value (`O\'Brien`), or search by Id or domain instead of a name [CRM].

## A company with no CRM account
A task needs a record to hang on. In this order:
1. **A Lead** [CRM]: `create-object` with `object_type` Lead, `Company`, `LastName` (required: the buyer found, else "Unknown"), `Website`, `OwnerId`. Look for an open lead first: `SELECT Id FROM Lead WHERE Website LIKE '%{{domain}}%' AND IsConverted = false`. Then the task, with `WhoId` = the lead's id.
2. **A new Account**, only when the client says plays may create them.
3. **A Slack message to the rep**, when the client wants neither.

A new company has no owner: use the seed deal's owner, the client's routing rule (`routing.owner`) or the fallback rep. Never guess one.

## HubSpot
- `hubspot-lookup-object`: `objectTypeId`, `fields|<property>` (`fields|domain` is reduced to the root domain), `limit` (10 by default). Blank properties are left out of the answer unless `removeBlankValues` is false [recorded], so an unowned company has no `hubspot_owner_id` at all.
- `hubspot-find-owner`: `ownerId`, `email`, or both, which checks one against the other [recorded]. An owner who left is `archived`, or isn't found [CRM].
- `hubspot-create-object` writes a task like any other object. Link it to the company with `associationFields|…`, or with `hubspot-create-association` afterwards [recorded]. Set `hubspot_owner_id`, or the task has no owner [CRM].
- On a rerun, look the task up by a marker in its subject.

## Slack
- `slack-send-message-to-dm`: `recipientType` ("email" by default), `recipient`, and `summary` or `formData`. An email is enough: no user ID is needed [recorded].
- `slack-lookup-user-by-email` first: go on only when `$.result.id` is set and `$.result.deleted` is not true [recorded fields].
- `send-message-to-channel-botname` posts to a channel, the natural fallback. It lists only channels the Clay app was added to [recorded].
- Slack has no duplicate check: keep a sent marker on the record (05 P1) and test it before the send.

## Outreach
`outreach-create-task` needs `action`, `subject_type`, `subject_id` and `owner_id`. Both ids are Outreach's own numbers. Its definition names the lookups that give them: Lookup Prospect, and Lookup Mailbox by Email Address for the owner [recorded]. Find both in the client's catalog; a company with no prospect has nothing to put a task on.

## Google Sheets
`google-sheets-add-row-v2` takes a fixed spreadsheet URL and `columnMapping|<column>` [recorded]. It always adds, so look the row up first. A sheet reaches a rep only if someone opens it: use it when the person asked for one.

## What a person must connect
One connection per tool, with access for the account that runs the workflow: `gw clay app-accounts list --filter type=<type>`, and check the tenant (05 §16). Salesforce and HubSpot users need write access to the objects used; the Clay Slack app must be in the fallback channel; the sheet must be editable. A missing connection is a go-live task, not a reason to change the handoff.

## When a handoff can't be kept
Search the catalog twice, by tool and by job (01 §9.3), and say what you searched. Then record it as its own ruling: the person's answer, what it would become, and why.
