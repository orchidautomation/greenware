---
title: Hand each account to its rep
description: A Salesforce task for the account's active owner, a team message when the owner has left, and a lead when the CRM has no account. The workflow looks the rep up when it runs, so nobody keeps a list.
---

Works with any play that ends at a person: lookalikes, signals, inbound, renewals. The steps below are the ones to look for in the plan at Gate A.

**Verification:** the graph on this page runs on simulated Clay, and a test holds the results block to it. No live Salesforce or Slack was used.

## The raw idea

```bash
gw idea acme "lookalikes off last 45 days of closed-won; give each one to the account's owner as a Salesforce task" --id reps-01
```

You don't need to give Greenware your reps' emails or user ids. The workflow finds the owner, their name and email, and whether they still work there, each time it runs.

## What only you can answer

| Question | Good answer |
|---|---|
| Who gets a company whose owner has left? | "Post it in #routing. Don't reassign the account." |
| The CRM has no account for this company. May a play create one? | "A lead, never an account. The lead goes to the seed deal's owner." |
| Is one open task per company enough? | "Yes. Skip it if the last one is still open." |

If the plan swaps your task for something else, such as a CSV someone forwards, it has to say so as its own ruling at Gate A, with the reason. Reject it if the reason is "we don't have the owner's email": that is a lookup.

## The actions Clay has

Clay has no "create Salesforce task" action. It creates any Salesforce object, and a task is one. Search the catalog to see for yourself (`jq` is a small tool that reads JSON):

```bash
gw clay --client acme workflows actions search "salesforce lookup" --limit 6 | jq -r '.data[] | "\(.actionKey)  \(.name)"'
```

In [a practice factory](index.md#try-any-recipe-on-the-twin-first) it prints:

```text
salesforce-lookup-via-soql  Look up records with SOQL
salesforce-lookup-record-v2  Look up record
salesforce-lookup-by-id  Look up record by ID (batch-enabled)
create-object  Create record
update-object  Update record
upsert-object  Create or update record
```

Simulated Clay serves these with the definitions real Clay gave, word for word.

## The graph

```mermaid
flowchart LR
  C[Company domain] --> A[Find account and owner]
  A --> W{Who gets it?}
  W -- owner is active --> O[Open task already?]
  O --> N{New task?}
  N -- none open --> T[Create task]
  N -- default --> S[Already handed over]
  W -- owner has left --> M[Tell the team]
  W -- default: no account --> L[Create lead]
```

**Find account and owner** is one `salesforce-lookup-via-soql` step. It returns the account, the owner and whether they are active:

```sql
SELECT Id, Name, Owner.Id, Owner.Name, Owner.Email, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain}}%' LIMIT 2
```

**Open task already?** looks for the task an earlier run made, by its subject:

```sql
SELECT Id FROM Task WHERE WhatId = '{{account}}' AND Subject = 'Lookalike review: {{domain}}' AND IsClosed = false LIMIT 1
```

**Create task** is a `create-object` step. Each field is bound under `object_fields|`; a plain `OwnerId` is dropped without an error:

```json
{
  "object_type": { "type": "static", "value": "Task" },
  "object_fields|OwnerId": { "type": "reference", "expression": "{{owner}}" },
  "object_fields|WhatId": { "type": "reference", "expression": "{{account}}" },
  "object_fields|Subject": { "type": "reference", "expression": "Lookalike review: {{domain}}" }
}
```

## What a test run shows

Four simulated companies, one for each way out:

```text
northwind.example  Riley Novak, active    → Create task
larkspur.example   Riley Novak, active    → Already handed over
globex.example     Sam Idris, has left    → Tell the team
initech.example    no account             → Create lead
```

The writes change nothing on simulated Clay, and each says so (`simulated: nothing was sent or changed`). On real Clay a test run writes for real, so the plan must keep the three writes behind its live-run check.

Clay doesn't publish what the Salesforce steps return. Where simulated Clay had to choose a shape, the step's output carries a `simulatorAssumption` line. Before go-live, have the paths (`$.result.records[0].Owner.IsActive` here) read from one test run in the client's workspace.

## Check at Gate A

- **Every lookup has a not-found route**, and it leads to a person or a record, not to "end".
- **The owner's active flag is checked before the task.** Salesforce refuses a task for someone who has left.
- **Two matching accounts are held**, not guessed: a search for `acme.com` also finds `notacme.com`. The small graph above leaves that check out.
- **Salesforce is connected with a user who may create tasks and leads**, and the Clay app is in the Slack channel. `gw clay --client acme app-accounts list --filter type=salesforce` lists the connection.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Every task belongs to one person | The task had no `OwnerId`, so Salesforce gave it to whoever connected Clay | Bind `object_fields\|OwnerId` |
| A known account comes back as "no account" | The match was exact and the CRM stores `https://www.…` | Search with `LIKE '%domain%'`, or keep `exact_match` off |
| Every company matches the same account | The domain was empty, and `LIKE '%%'` matches everything | Check for the domain before the lookup |
| The same rep gets the same company each week | Nothing looked for the earlier task | Add the "Open task already?" step |
| The step fails for some companies | Their owner is inactive, or a name with an apostrophe broke the query | Check `IsActive` first; search by domain or Id, not by name |
