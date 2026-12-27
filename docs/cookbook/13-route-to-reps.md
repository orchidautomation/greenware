---
title: Hand each account to its rep
description: A Salesforce task for the account's active owner, a lead when the CRM has no account, and a message to the team when anything is unclear. You confirm who the client's reps are once, and every play uses that list.
---

Works with any play that ends at a person: lookalikes, signals, inbound, renewals. The steps below are the ones to look for in the plan at Gate A.

**Verification:** a test builds the graph from the queries and code on this page, runs it on simulated Clay, and holds the results block to that run. No live Salesforce or Slack was used.

## The raw idea

```bash
gw idea acme 'lookalikes off last 45 days of closed-won; give each one to the account'\''s owner as a Salesforce task' --id reps-01
```

You don't put your reps' emails or user ids in the idea. The workflow finds the owner of each record when it runs. Who that owner is, and who takes over for someone who left, comes from the client's one rep list.

## The client's rep list

Each client has one list: CRM owner ID, name, work email, whether they left, and who takes over. A person confirms it once and every play that hands work to a rep uses it.

```bash
gw client reps acme
```

The first time, Greenware reads who owns the client's won and open deals. The read is free and changes nothing. Two of the owners it lists:

```text
OWNER ID            NAME  WORK EMAIL  NOW   DEALS                     CONFIRMED
005SIM000000106AAA  ?     ?           held  26 won and 15 open deals  no
005SIM000000103AAA  ?     ?           held  17 won and 8 open deals   no

Deals read 2026-12-25. 41 have no owner: a play holds those, with that reason.
! Clay's users couldn't be read, so no name or email is proposed.
Clay gave no name for 2 deal owners: the deals it holds have only the owner's ID, and it couldn't say whether one of its users is linked to those IDs. The CRM has the names, but Clay reads them only in a workflow step, and running one isn't free, so Greenware asks you.

For someone who left, write "left, " and who takes over.
next: gw client reps acme --rep '005SIM000000106AAA = <name, work email, active>'
```

Say who they are, and who left:

```bash
gw client reps acme --rep '005SIM000000106AAA = Riley Novak, riley@acme.example, active' --rep '005SIM000000103AAA = left, Riley Novak takes over'
```

Write it in full like this and it is saved. Anything shorter or less clear is shown back as what it would mean (`Riley Novak still works there and gets the work, at riley@acme.example (owner 005SIM000000106AAA)`), with the command that saves exactly that. So a note such as "Sam Idris (left)" never becomes an active rep.

Where the deals hold their owner's name and email, or Clay's own users are linked to the CRM's, it also fills in names and emails for you to check, and prints the command that saves them. If they name different people for one owner, it shows each with the deals that say so and picks nobody. A name without an email, or the other way round, is shown as `no: from Clay`: it helps you to say who it is, and is never taken as confirmed. Nobody receives anything until a person has confirmed them.

#### When the deals don't say who owns them

Some workspaces have no owner on their deals: they hold only Clay's own deal fields. Greenware then reads the owner from the companies, when one company field is named as the owner's ID, such as `Salesforce Owner ID`:

```text
OWNER ID            NAME  WORK EMAIL  NOW   OWNS                                                   CONFIRMED
005SIM000000002AAA  ?     ?           held  1 company, 1 with a won deal and 1 with an open one    no
005SIM000000001AAA  ?     ?           held  3 companies, 1 with a won deal and 0 with an open one  no

acme's deals in Clay have no owner field, so the owners come from the company field sfdc_owner_id ("Salesforce Owner ID"), read 2026-12-27. The counts are companies, not deals. 3 companies have no owner: a play holds those, with that reason.
```

- The numbers are companies. Clay counts them, so Greenware reads no company itself, and the reads are free.
- Companies with a won or an open deal are counted for the 100 owners with the most companies. The others show only how many companies they own.
- Clay gives at most 1,000 owners here. With more, the page says that the list isn't complete, and what the others own is held.
- Greenware says that deals have no owner field only when all their fields are Clay's own. With other fields it says `None of the 17 fields of acme's deals in Clay is named like an owner`, and Gate A has the command that names one, in case a field holds the owner under another name.

#### An owner with nearly every company

A CRM often gives every new account to one default user. Greenware can't know whether that is a person, so it says how much they own and asks, on the client page and at the Gate A of a play that meets them:

```text
Is owner 005SIM000000099AAA a person? It owns 96% of the companies that have an owner: often a default owner, not a person (1,640 companies, 0 with a won deal and 0 with an open one).
```

It asks from half of the companies that have an owner on, when at least 100 have one. Until you answer, what that owner has is held, also when somebody was named for them before the companies were counted. You answer once:

- **Not a person:** `gw client reps acme --rep '005SIM000000099AAA = not a person'`. Their companies stay held, and nobody asks again.
- **Somebody works them all:** end the answer with `a person`: `005SIM000000099AAA = Riley Novak, riley@acme.example, active, a person`. A name without that saves nothing.

Gate A then says how many companies are held, or go to that person.

#### When only you can say which field holds the owner

A deal field such as `Assigned Rep` may hold the owner, or somebody else. Greenware doesn't guess then. It names every field that could hold the owner, on deals and on companies, and recommends none:

```text
! Clay has 2 fields that could hold who owns acme's records, and only a person can say which one does: on deals audf_9 ("Assigned Rep"); on companies sfdc_owner_id ("Salesforce Owner ID"). Choose it once for this client, and every play goes by it.

Choose the field once, and every play of this client goes by it. One of:
  gw client reps acme --owner-from "deals:audf_9"   # "Assigned Rep", on deals
  gw client reps acme --owner-from "companies:sfdc_owner_id"   # "Salesforce Owner ID", on companies
```

You choose once per client, here or on the client page. The same command changes the choice later. The field has to hold the owner's CRM ID: a record with a name in it is held, and `gw client reps` says how many there are.

#### What a yes to the plan covers

A play that hands work to reps says in its plan which field it reads a record's owner from (`ownerFrom` in `prereqs.json`). Gate A shows where the client's owners come from. When the plan reads another field, it says so, with the command that has the plan changed.

Your yes covers that field. When the client's owners come from another one afterwards:

- **Before you approve:** the approval you copied is refused, and names both fields.
- **At Build:** the play stops before anything is built, with one command that plans again with the new field.
- **At Gate B:** it is the first line, with the same kind of command.

A query or a filter that asks deals for an owner field they don't have is sent back, at Plan and at Build. Greenware reads only queries and filters for that, never a sentence, a comment or a prompt. When no step of the draft names the field, Gate B says that it can't tell, and the play goes on.

Try it on simulated Clay with `GW_TWIN_WORKSPACE=company-owners`: one owner has 96% of the companies, fifty others share the rest, and three companies have no owner. Four people there have two companies each, and one has none.

| The record's owner | What happens |
|---|---|
| On the list, active | They get it |
| Left, and someone takes over | That person gets it. The workflow records who it came from |
| Left, and nobody takes over | Held, with the reason |
| Not a person, or an owner with nearly every company whom nobody answered for | Held, with the reason |
| Left, and the person who takes over left too | Held, with the reason. It is never passed on a second time: name someone who still works there |
| Not on the list | Held, with the owner ID |
| Blank | Held: "this record has no owner" |
| A person with several companies, all of one owner | That owner gets them. A company without an owner doesn't count |
| A person with a company whose owner couldn't be read | Held: "the owner of one of this person's companies couldn't be read" |
| A person with several companies of different owners | Held: "this person's companies have different owners" |
| A person whose companies have no owner | Held: "this person's companies have no owner" |
| A person with no company in Clay, or when nothing could be read | Held: "no owner was read for this person: no company in Clay, or one that couldn't be read" |
| Something that isn't an owner ID, such as a company as the trigger gives it, or Clay's own number for a company | Held: "this step got a value, which isn't an owner ID" |
| On the list as active, but the CRM says they are inactive | Held, when the workflow uses Salesforce or HubSpot. The list is only what someone said once, so the workflow asks the CRM too |

A workflow that uses no CRM, such as one that only posts to Slack, can't ask. It trusts the list, and Gate B says so. When a rep leaves, record it with `gw client reps`.

### If you skip it, Gate A asks

The client page asks nothing about owners who have no name: it has one line for all of them. A play that hands work to reps asks at Gate A about the owners who aren't on the list, each with their won and open deals:

```text
1. Who are these deal owners? Write a name, a work email and "active", or "left" and who takes over, in this order with " | " between them. 005SIM000000106AAA (26 won, 15 open), 005SIM000000103AAA (17 won, 8 open)
```

When the owners come from companies, a client can have a hundred of them. The plan names the audiences whose records go to their owners (`repRecords` in `prereqs.json`), Greenware counts whose records they hold today (free), and the question is about those owners alone, the ones with the most records first:

```text
1. Who are these account owners? … 005SIM000000002AAA (1 record in this play; 1 company, 1 with a won deal and 1 with an open one), 005SIM000000001AAA (1 record in this play; 3 companies, 1 with a won deal and 0 with an open one). The other 49 account owners aren't needed for this play
```

Gate A also names the audiences it counted, the day, and what nobody gets:

```text
8 records in "[GREENWARE] everybody" have 2 account owners (counted 2026-12-27). 1 has no owner: it is held. 1 person has no company in Clay, so nobody owns them: held. 2 are people whose companies have different owners: they are held when Clay gives the workflow all their companies, because nobody says which owner counts. By the rep list as it is, Riley Novak gets 2, and 6 are held.
This play hands over people. One whose companies have different owners is held when Clay lists all those companies. Not proven: Clay may give the workflow only one of a person's companies. Then that company's owner gets them
Held: owner 005SIM000000002AAA isn't a person (2 records in this play; 1 company, 1 with a won deal and 1 with an open one)
```

Gate A says how many each rep gets also when every owner is on the list already and there is nothing to answer.

#### When the records are people

In Clay a person can belong to several companies. The workflow collects the owners of all of them and decides once: the person goes to one rep, or is held. Build refuses a draft that takes one company, in a setting or in code (`accounts[0]`), or by a single lookup of the person's domain. It also refuses one that gives the step one owner, or decides once for each company. Your own audience of people counts too, when only the plan's `source` row names it. When Clay doesn't say what an audience holds, Build checks as if it held people.

A trigger on an audience of people gives the person's own fields, and in `accounts` only Clay's own record ID of each company (sometimes its name): no owner and no domain. So the workflow looks each company up in Audiences by that ID and reads the owner there. Build refuses a draft that takes `accounts` itself for the owner. A company whose owner couldn't be read holds the person: it may be anybody's.

Nobody has seen yet whether Clay puts **all** companies of a person into `accounts`. If it gives only one, that company's owner gets the person, and nothing shows it. Both gates say so. Gate B also says how many companies Clay gave with each tested person.

Verify compares each tested person with Clay's own records, which is free: the companies Clay lists for them, and the owner on those companies. When Clay lists a company that the run didn't get, or the run used another owner, Verify's report is refused until its failed check says so: it names the runs and the step. Leaving that run out of the report, or failing another check, doesn't get past it. When Clay's answer isn't clear, or the companies have different owners, Gate B says that it can't tell. The warning goes once a tested person with several companies got all of them, with the owner Clay has on them:

```text
Clay gave 2 tested people 1 company each. Not proven: Clay may give the workflow only one of a person's companies. Then that company's owner gets them. To find out, test a person who you know has two companies in Clay: gw reject acme/p-01 --gate B --to verify --comment "test a person who has two companies in Clay"
```

```text
Clay gave 1 tested person 1 company and 1 tested person 2 companies. 1 tested person with several companies got all of them, with the owner Clay has on them
```

After Publish the same check stands in `ops.md`, under "Check a person with two companies".

An audience of people can also ask something of the company, such as its country. Clay judges that and the owner on the same company, and the workflow goes by all of them. So Greenware gives no numbers then:

```text
Greenware can't tell how many records each rep gets ("[GREENWARE] at a US company" picks people by something of their company, and Clay would count only the owner of that company). The owners of all of a person's companies count, not only of the one this audience matched
```

Two limits. A play over companies that finds people later, and reaches the same person through two companies, isn't checked: each company's owner could get them. And Build refuses two "who gets this" steps on separate branches of a play over people, also when each person takes only one branch.

With more than two owners in the question, answer for the ones you know, each with its owner ID (`1: 005SIM000000002AAA = Sam Idris, sam@acme.example, active`), and the others stay held. `1: not a person` means every owner asked about, and is read back to you first.

What a later record's owner has is held until they are on the list. When Greenware can't tell whose records the play has, because the plan doesn't say, an audience is empty, Clay can't count, there are too many owners to count, an audience of people asks something of their company, or a record matches nobody on Clay's complete list, it says why and asks about all of them. An owner Clay lists only since the count is named as not counted. One question names at most 20 owners: the others stay held until you add them with `gw client reps`.

When the list hands work to nobody yet, the gate starts with that, and with the two ways forward:

```text
Without this, nothing will be handed off: no deal owner of acme has a confirmed rep. Answer question 1, or fill in the list: gw client reps acme. To approve a play that hands nothing to anyone, answer "1: hold-their-accounts"
```

There is no recommendation then, so `all as recommended` doesn't approve it. The command `gw show` prints has `<your ruling>` where your answer goes, and is refused as it stands. Greenware never picks a person, and holds everything only when you say so.

To say who they are, answer in the approval. It is saved for this play and the next ones:

```bash
gw approve acme/reps-01 --gate A --comment '1: Riley Novak, riley@acme.example, active | left, Riley Novak takes over'
```

The answer is shown back to you first, as Greenware reads it, with the command to run if it is right. The names and addresses go on the client's list only: the approval records that the list is used.

Change a rep after a play is built, and the play tells you. If someone in the draft has left, or their name or address was corrected, it has to go back to Build before it can be published.

With several owners, answer in the order asked with ` | ` between them, or start each with its ID: `005SIM000000103AAA = left, Riley Novak takes over`.

The question follows the list while the play waits. Fill in the list with `gw client reps acme`, and look at the gate again:

| The list now | What Gate A asks |
|---|---|
| Every owner is on it, and somebody gets work | Nothing. The play uses the list |
| Some owners are on it | Only about the others. `as recommended` uses the list, and holds what the others own |
| Clay names somebody who isn't confirmed | About them. `as recommended` puts the names it shows on the list: check them first |
| It hands work to nobody | About everyone, without a recommendation |

A command you copied before the list changed is refused once. The refusal shows what the gate asks now, with a new command:

```text
gw: Gate A changed since you reviewed it. acme's rep list changed, and with it what Gate A asks about their reps or who gets the work. Review it again with gw show acme/reps-01, then approve with the hash it prints (…). Nothing was approved.
```

Under it stands everyone the new command saves or hands work to, in full: name, work email, and who takes over from someone who left. What changed since the review you read has the earlier version beside it:

```text
Who gets the work, and whom a yes saves:
  Clay says owner 005SIM000000101AAA is Ana Novak, ana@acme.example, active (was Riley Novak, riley@acme.example, active) (17 won and 8 open deals); nobody has confirmed it. A yes saves them as active
  Pat Osei left, so every account they own goes to Ana Novak, ana@acme.example (was Pat Osei, left. Riley Novak, riley@acme.example, takes over) (3 won and 1 open deal there), before any split or other rule of the plan. To change it: gw client reps acme
```

The same goes for a first approval without `--expect`: if a yes saves names from Clay, or the list changed since the plan was made, you see the names first and approve with the command under them.

What you typed with it is repeated there, so you don't lose an answer to another question. The other questions keep their numbers.

When the list sends the accounts of someone who left to one person, Gate A says that too, because it goes ahead of a split or any other rule in the plan:

```text
owner 005SIM000000103AAA left, so every account they own goes to Riley Novak, riley@acme.example (17 won and 8 open deals there), before any split or other rule of the plan. To change it: gw client reps acme
```

To have those accounts split like the ones nobody owns, change the list or the plan before you approve.

The names and emails go to the client's list and nowhere else. The approval on record says only `1: use-the-list`.

A rejection saves nobody on the list, and its comment is kept in the play, which is committed. While Gate A's question about the reps is open, `gw` doesn't save a comment with an email address on its own judgment. It shows you the line and asks once whether the address belongs there:

```text
Nothing was rejected, and nothing was saved: "Send alerts to ops@acme.example" has an email address, and the question about who acme's reps are (2) is open. A rep's details belong on the client's own rep list, not in the play's history, which goes to git.
Does the address belong there, and in git with the play? [y/N] › y
✓ Rejected Gate A for acme/lookalikes-01: back to Plan with your comment
```

Only you can answer that, in your own terminal, in the popup or on the board. No flag does, but for a reason given with `--waive-gold`, `--accept-unverified` or `--accept-failed`: gw shows that one back with the address named, and the `--confirm <code>` it prints is your yes to both. The same question comes up in `gw accept`, `gw todo done --value`, `gw client decide` and `gw client standard`. For a rep, answer no and put them on the list with `gw client reps`. A comment without an address is kept as you typed it. [All of the rule](/reference/cli#an-email-address-in-your-words).

### When the list changes later

Saving a change lists the plays it touches and what happens to each:

- **Published**: it keeps sending on the earlier list until you unpublish it in Clay. No command changes a published workflow. The one shown starts a new play that builds a second workflow with the new list, uses credits and needs both approvals. Both gates of that play say that the old one is still live. Unpublish it, or both run.
- **Built, not published**: it holds the earlier list until it is built again, from Gate B. When Publish didn't finish, the line says that nobody knows yet whether it's published: `gw retry` looks in Clay.
- **Not built yet**: it will be built with the new list. If you had approved its plan already, Gate B says who replaced whom: "The rep list changed since you approved the plan: what owner 005SIM000000001AAA has goes to Pat Osei instead of Riley Novak."

`gw show` says it too. Some drafts can't be published until they are rebuilt: one that still hands work to someone who has left since, or uses a name, an address or a takeover that you corrected since.

The list is in `clients/<id>/reps/`, which git ignores: it holds staff contact details. When a stage's agent writes a play file that names a rep, such as the code of the step that decides who gets a row, gw keeps that one file out of git (`.gitignore` in the play's folder) and goes on. A report that a gate or a later stage needs isn't kept out of git, and the gate says when it names a rep. The gates and `gw show` say which files and which words. What you wrote yourself, such as your idea or an answer to a to-do, is left as it is and can be committed. Your test rows stay out of git. A clone of the factory on another computer has neither the list nor the files kept out: a play that hands work to a rep stops there before Build until you copy the list or confirm the reps again, and one already built can't be published from there. Greenware signs it, so change it with the command, never by hand.

## What only you can answer

| Question | Good answer |
|---|---|
| Who gets a company the CRM doesn't know? | "Our routing rule: new companies go to Riley." Or, if you want it: "the seed deal's owner." |
| May a play create a record for it? | "A lead, never an account." |
| Where do unclear ones go, such as an owner who has left? | "Post them in #routing. Don't reassign the account." |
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

## Where the list goes in

The graph below is the part that finds each record's owner. In a play that hands work to your reps, that owner goes through steps of Greenware's own before anything is sent:

1. **`[GREENWARE] who to look up`** says whom to ask the CRM about: the owner, or who takes over.
2. **A lookup** asks the CRM whether that person is active.
3. **`[GREENWARE] who gets this`** holds the client's list and reads the CRM's answer. It gives `send_to` (their CRM owner ID) and `send_to_email`, or leaves both empty and gives the reason.
4. **A check** lets a row through only when `send_to` isn't empty. The others end held, with the reason.

The plan says for every step who gets what it sends or writes outside Clay, and Gate A shows it under `WHO`:

```txt
Once live, this acts outside Clay:
  Handoff → rep, as the client's rep list says, or nobody
  Tell the team → fixed: C0SALES
  Set coverage → a system: Salesforce
```

A step marked `rep` takes its recipient straight from step 3, and runs only behind the check in step 4. Build refuses anything else there: the owner on the record, a value a step in between passes on, or a function that picks the person itself.

For an email or any other tool Greenware has no record of, the plan also names the field: `rep, in to`. Build then checks that field. Gate B shows it, and lists the step's other fields that change by row, in case the plan named the wrong one.

The other steps are shown, not judged. After Build, Gate B adds what each one really uses, and a warning when that is the record's owner:

```txt
  Set coverage → a system: Salesforce, `Coverage__c` = the record's owner (`$.owner_id` of "Account owner"). Not checked against your rep list.
```

That is fine for a field that only records something. If the step hands somebody work, reject it to Plan and ask for `rep`.

So "its owner has left" below ends held only when nobody takes over. The graph and results on this page leave these steps out.

## The graph

```mermaid
flowchart TD
  A[Clean the domain] --> B{Safe to search?}
  B -- yes --> C[Find accounts] --> D[Pick the account] --> E{Who gets it?}
  E -- active owner --> F[Find open account task] --> G{New account task?}
  G -- none open --> H[Create account task]
  G -- default --> Z[Already handed over]
  E -- no account --> I[Find open leads] --> J[Pick the lead] --> K{Lead already?}
  K -- open lead --> L[Find open lead task] --> M{New lead task?}
  M -- none open --> N[Create lead task]
  M -- default --> Z
  K -- no lead --> K1[Find contacts there] --> K2[Find leads by email] --> K3[Who is known there] --> K4{New to the CRM?}
  K4 -- nobody known --> O[Find the rep] --> P{Rep active?}
  P -- active --> Q[Create lead] --> R[Lead created?] --> S[Create task for the new lead]
  B -- default --> T[Why it is held]
  E -- default --> T
  K -- default --> T
  K4 -- default --> T
  P -- default --> T
  T --> U{Told already?}
  U -- yes --> Z
  U -- default --> V[Tell the team] --> W[Message sent?] --> X[Mark as told]
```

Each row brings `domain`, `company`, `new_owner` (the User Id your routing rule gives a company the CRM doesn't know), `record` (its Audiences id) and `told` (the marker the last step writes).

### Five queries that select what the next step checks

A `LIKE` search only finds candidates: `box.com` also finds `dropbox.com`. So **Find accounts** selects `Website`, and the code after it compares whole hosts:

```sql
SELECT Id, Name, Website, Owner.Id, Owner.Name, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain_soql}}%' LIMIT 50
```

**Find open leads** does the same and selects the lead's own owner:

```sql
SELECT Id, Company, Website, Owner.Id, Owner.Name, Owner.IsActive FROM Lead WHERE Website LIKE '%{{domain_soql}}%' AND IsConverted = false LIMIT 50
```

An account with no website looks new. So before a lead is made, **Find contacts there** and **Find leads by email** look for people at that domain. Anyone found means hold, never a choice of owner: the contact may be a partner's.

```sql
SELECT Id, Email, AccountId, Account.Name FROM Contact WHERE Email LIKE '%@{{domain_soql}}' LIMIT 50
```

```sql
SELECT Id, Company, Email FROM Lead WHERE Email LIKE '%@{{domain_soql}}' AND IsConverted = false LIMIT 50
```

**Find the rep** reads whether your rule's rep still works there:

```sql
SELECT Id, IsActive FROM User WHERE Id = '{{new_owner}}'
```

### Two queries that stop a second task

**Find open account task** and **Find open lead task** look for the task an earlier run made. A lead's task hangs on `WhoId`, an account's on `WhatId`:

```sql
SELECT Id FROM Task WHERE WhatId = '{{account}}' AND Subject = 'Lookalike review: {{domain_soql}}' AND IsClosed = false LIMIT 1
```

```sql
SELECT Id FROM Task WHERE WhoId = '{{lead}}' AND Subject = 'Lookalike review: {{domain_soql}}' AND IsClosed = false LIMIT 1
```

`{{domain_soql}}` is what **Clean the domain** returned, never the raw input, after `soql()`. Every text value goes through that function before it enters a query: an apostrophe or a backslash left as it is can break the query, or change what it finds. The other values here are IDs a step has checked.

### The code

Every input that holds a step's answer (`found`, `contacts`, `leads`, `tasks`, `rep`, `made`, `sent`) is pinned to that step's whole output, `$`. That way a failed lookup, or an answer in a shape nobody expected, stops the run. Read through a longer path, both would look like "no account".

```python
# Shared: put this at the top of every code step below
import re

LIMIT = 50  # the same number as in the queries
# Second parts of country endings, as in co.uk. A company on an ending missing here is held, so add your client's.
SECOND = {"ac", "co", "com", "edu", "go", "gob", "gov", "gouv", "ltd", "me", "ne", "net", "nom", "or", "org", "plc", "sch"}
# Personal email, and sites many companies share: no one company's own domain.
MAIL = {"aol", "gmail", "gmx", "googlemail", "hotmail", "icloud", "live", "msn", "outlook", "proton", "protonmail", "yahoo", "yandex"}
SITES = {"163.com", "blogspot.com", "br.com", "co.com", "de.com", "eu.com", "facebook.com", "github.io", "herokuapp.com", "instagram.com",
         "linkedin.com", "mail.com", "me.com", "myshopify.com", "netlify.app", "notion.site", "pages.dev", "qq.com", "squarespace.com", "uk.com",
         "us.com", "vercel.app", "web.app", "web.de", "webflow.io", "weebly.com", "wixsite.com", "wordpress.com", "x.com", "youtube.com"}

def host(text):
    """shop.acme.com for https://www.shop.acme.com/en: the whole host without www, or None when there is none to read."""
    m = re.fullmatch(r"(?:https?://)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(?:[/?#].*)?", str(text or "").strip().lower())
    return m[1] if m else None

def soql(text):
    """Text for a quoted value in a query: a backslash goes before each backslash, then before each apostrophe."""
    return str(text or "").replace("\\", "\\\\").replace("'", "\\'")

def home(text):
    """Is this a site's front page, such as acme.com or acme.com/en, not a page on it, such as etsy.com/shop/acme?"""
    path = re.sub(r"^https?://|[?#].*$", "", str(text or "").strip().lower()).partition("/")[2].strip("/")
    return bool(re.fullmatch(r"(?:home|index\.[a-z]+|[a-z]{2}(?:[-_][a-z]{2})?)?", path))

def own(text):
    """The company's own domain, or None. Nothing is shortened: a sub-domain, a path or a shared site is held."""
    bare = re.sub(r"^https?://|/$", "", str(text or "").strip().lower())
    name = host(bare)
    if not name or re.search(r"[/?#:]", bare):
        return None
    parts = name.split(".")
    ending = 2 if len(parts[-1]) == 2 and parts[-2] in SECOND else 1
    plain = all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", p) for p in parts) and re.fullmatch(r"[a-z]{2,}|xn--[a-z0-9-]+", parts[-1])
    return name if plain and len(parts) == ending + 1 and parts[0] not in MAIL and name not in SITES else None

def rows(out):
    """The records a lookup found. Anything but records, or a plain "nothing found", stops the run."""
    if not isinstance(out, dict) or out.get("success") is not True or "result" not in out:
        raise ValueError("the lookup gave no answer, which is not the same as nothing found")
    if out["result"] is None:
        return []
    found = out["result"].get("records") if isinstance(out["result"], dict) else None
    if not isinstance(found, list) or any(not isinstance(r, dict) or not r.get("Id") for r in found):
        raise ValueError("the lookup answered in another shape: read the real path from runs steps and change it here")
    return found

def few(names):
    names = list(dict.fromkeys(names))
    return ", ".join(names[:5]) + (f" and {len(names) - 5} more" if len(names) > 5 else "")

def match(out, domain, name):
    """The one record whose website is the front page of this very host. Or why a person has to look, and at which records."""
    found = rows(out)
    if len(found) >= LIMIT:
        return None, "too many records contain this domain to be sure", few(f"{r[name]} ({r['Id']})" for r in found)
    hosts = [(r, host(r["Website"])) for r in found]
    same = [r for r, h in hosts if h == domain and home(r["Website"])]
    close = [r for r, h in hosts if h is None or h.endswith("." + domain) or h == domain and not home(r["Website"])]
    if close or len(same) > 1:
        reason = "a record's website is close to this domain, but not the same" if close else "more than one record has this website"
        return None, reason, few(f"{r[name]} ({r['Id']})" for r in same + close)
    return (same[0] if same else None), "", ""

def owned(record, name):
    """The active owner's Id. Or why there is none, and on which record."""
    owner = record["Owner"] or {}
    if not owner.get("Id"):
        return "", "its record has no owner", f"{record[name]} ({record['Id']})"
    if owner["IsActive"] is not True:
        return "", "its owner has left", f"{record[name]} ({record['Id']}), {owner['Name']}"
    return owner["Id"], "", ""
```

```python
# Clean the domain
def handler(context):
    domain = own(context.get_input("domain"))
    return {"ok": bool(domain), "domain": domain or "", "domain_soql": soql(domain), "reason": "" if domain else "the domain is blank, a sub-domain, or not one company's own"}
```

```python
# Pick the account
def handler(context):
    account, reason, check = match(context.get_input("found"), context.get_input("domain"), "Name")
    owner = ""
    if account:
        owner, reason, check = owned(account, "Name")
    return {"route": "hold" if reason else "owner" if account else "none", "account": account["Id"] if account else "", "owner": owner, "reason": reason, "check": check}
```

```python
# Pick the lead
def handler(context):
    lead, reason, check = match(context.get_input("found"), context.get_input("domain"), "Company")
    owner = ""
    if lead:
        owner, reason, check = owned(lead, "Company")
    return {"route": "hold" if reason else "lead" if lead else "none", "lead": lead["Id"] if lead else "", "owner": owner, "reason": reason, "check": check}
```

```python
# Who is known there
def handler(context):
    known = []
    for c in rows(context.get_input("contacts")):
        account = c.get("Account") or {}
        known.append(f"account {account.get('Name')} ({c['AccountId']})" if c.get("AccountId") else f"contact {c.get('Email')} ({c['Id']}), on no account")
    known += [f"open lead {l.get('Company')} ({l['Id']})" for l in rows(context.get_input("leads"))]
    reason = ""
    if known:
        reason = "the CRM knows people there, but no record has this website"
    elif not re.fullmatch(r"005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?", str(context.get_input("new_owner") or "")):
        reason = "it is new, and the routing rule gives it no rep"
    return {"route": "hold" if reason else "new", "reason": reason, "check": few(known)}
```

```python
# New account task?
def handler(context):
    if not rows(context.get_input("tasks")):
        context.transition_to("Create account task", "new")
```

```python
# New lead task?
def handler(context):
    if not rows(context.get_input("tasks")):
        context.transition_to("Create lead task", "new")
```

```python
# Rep active?
def handler(context):
    rep = rows(context.get_input("rep"))
    if rep and rep[0]["IsActive"] is True:
        context.transition_to("Create lead", "active")
```

```python
# Lead created?
def handler(context):
    made = context.get_input("made") or {}
    lead = str((made.get("result") or {}).get("id") or "")
    if made.get("success") is not True or not lead.startswith("00Q"):
        raise ValueError("no lead Id came back: read the real path from runs steps and change it here")
    return {"lead": lead}
```

```python
# Message sent?
def handler(context):
    sent = context.get_input("sent") or {}
    if sent.get("success") is not True or (sent.get("result") or {}).get("wasSent") is not True:
        raise ValueError("the message was not sent, so nothing is marked")
    return {"sent": True}
```

### The writes

**Create account task** is a `create-object` step. Each field is bound under `object_fields|`; a plain `OwnerId` is dropped without an error:

```json
{
  "object_type": { "type": "static", "value": "Task" },
  "object_fields|OwnerId": { "type": "reference", "expression": "{{owner}}" },
  "object_fields|WhatId": { "type": "reference", "expression": "{{account}}" },
  "object_fields|Subject": { "type": "reference", "expression": "Lookalike review: {{domain}}" }
}
```

- **Create lead task** and **Create task for the new lead** bind `WhoId` to the lead instead of `WhatId`. The first goes to the lead's own owner, the second to your rule's rep.
- **Create lead** binds `Company`, `LastName` ("Unknown" until someone finds the buyer), `Website` and `OwnerId`. The website is what lets the next run find the lead.
- **Why it is held** is a merge step. `reason` is the first that isn't empty from the four code steps, else "the rep your routing rule gives it is not active". `check` is the records to look at, else "nothing to open in the CRM".
- **Tell the team** posts `{{company}} ({{domain}}): {{reason}}. Check: {{check}}`, with the domain as the row gave it.
- **Mark as told** writes the reason to the company's own field in Audiences, so held companies can be counted by reason. Clear the field to be told again.

**Before each write outside Clay, add a live-run check**, or no test may run the draft. Those are the three create steps and **Tell the team**; **Create task for the new lead** follows **Create lead**, so one check covers both.

1. Start with a merge step, **Set run mode**, that fixes `run_mode` at `test`. `golive.md` changes that one value to `live`.
2. Before each write put a rules step, **Live run?** and the write's name, with one rule: `run_mode` `Equal` `live`. Wire the write to that rule's route, and the default route to a step that only notes the test.
3. The three code steps that choose a branch name the step they lead to, so name the check there: `context.transition_to("Live run? Create account task", "new")`.

A test then decides every branch and stops at the check.

Leave the workflow's `onNodeFailure` unset. A failed step then fails the run where you can see it, nothing after it is written, and a rerun picks up what is missing.

## What a test run shows

Simulated companies, one or more for each case:

```text
northwind.example      → Create account task                         account with an active owner
larkspur.example       → Already handed over                         open task on the account
kite.example           → Create account task                         account with an active owner
bolt.example           → Create lead, Create task for the new lead   nobody there in the CRM
fernwood.example       → Create lead task                            open lead with an active owner
tidewater.example      → Already handed over                         open task on the lead
globex.example         → Tell the team                               its owner has left. Check: Globex (001SIM000000002AAA), Sam Idris
harbor.example         → Tell the team                               its record has no owner. Check: Harbor Goods (001SIM000000009AAA)
marsh.example          → Tell the team                               more than one record has this website. Check: Marsh (00QSIM000000004AAA), Marsh Group (00QSIM000000005AAA)
pinecrest.example      → Tell the team                               a record's website is close to this domain, but not the same. Check: Pinecrest (001SIM000000007AAA), Pinecrest Europe (001SIM000000008AAA)
cobalt.example         → Tell the team                               the CRM knows people there, but no record has this website. Check: account Cobalt (001SIM000000013AAA)
delta.example          → Tell the team                               the CRM knows people there, but no record has this website. Check: account Cobalt (001SIM000000013AAA), account Harbor Goods (001SIM000000009AAA)
shop.northwind.example → Tell the team                               the domain is blank, a sub-domain, or not one company's own. Check: nothing to open in the CRM
```

Hosts are compared whole, so the input `shop.northwind.example` is held for someone to give the company's own domain. A record whose website is a page, such as `etsy.com/shop/acme`, is held too: it may be a shop on Etsy, not Etsy. If the page is on the company's own site, change the website to its front page. If it's on a platform, enter the company's real website, never the platform's. What the graph still can't see: an account with neither a website nor contacts, and contacts whose address is on a sub-domain. Those become leads.

A held company costs a person time, so report how many were held for each reason. Often one fix in the CRM, such as filling in missing websites, clears a whole group.

The writes change nothing on simulated Clay, and each says so (`simulated: nothing was sent or changed`). On real Clay a test run writes for real, so Greenware refuses any test that could reach one of the five writes outside Clay. With the live-run checks above in place, the whole graph tests up to them.

Clay doesn't publish what the Salesforce steps return. Where simulated Clay had to choose a shape, the step's output carries a `simulatorAssumption` line. **Before go-live, run accounts you know are in Salesforce through the client's workspace and check that they reach the live-run check before Create account task.** If the real shape differs, the code above stops the run and says so.

## Check at Gate A

- **Nothing leads the gate with "Without this, nothing will be handed off".** If something does, do that first: the play would hold or drop every row.
- **Every step that hands work to a rep says `rep`**, not `a Clay user` or `a system`, under "Once live, this acts outside Clay". A new lead or task says whose it is, not "whoever connected Salesforce".
- **The graph has `[GREENWARE] who gets this`** between the owner lookup and the handoff, with a held route behind it.
- **The search result is compared, not trusted.** The query selects `Website`, a code step compares whole hosts, and two matches go to a person.
- **Nobody becomes a new lead while the CRM knows people there.** Contacts and leads are searched by email domain first.
- **Every lookup has a not-found route**, and a failed lookup never takes it.
- **The owner's active flag is checked before the task.** Salesforce refuses a task for someone who has left.
- **The contract names accounts known to be in the CRM** (three, unless you changed `minRealRowsPerAssertion`) and says they must reach the live-run check, the last step before the task. The task itself is written only once the play is live.
- **Salesforce is connected with a user who may create tasks and leads**, and the Clay app is in the Slack channel. `gw clay --client acme app-accounts list --filter type=salesforce` lists the connection.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Every row is held | No owner has a confirmed rep, or the records have no owner. Gate B leads with "Nobody gets any of the 3 real rows tested" | `gw client reps <client>`, then rebuild |
| Every task belongs to one person | The task had no `OwnerId`, so Salesforce gave it to whoever connected Clay | Bind `object_fields\|OwnerId` |
| Tasks land on the wrong company | The first search result was taken as the match: `box.com` found `dropbox.com` | Select `Website` and compare whole hosts |
| Two companies share one match | Their hosts were shortened to an ending they share, such as `asso.fr` or `weebly.com` | Compare the whole host; hold sub-domains |
| A customer became a new lead | Its account has no website, so the search missed it | Look for contacts at that email domain before creating a lead |
| A known account comes back as "no account" | The match was exact and the CRM stores `https://www.…`, or a failed lookup was read as "not found" | Search with `LIKE '%domain%'`, and leave `onNodeFailure` unset |
| Every company matches the same account | The domain was empty, and `LIKE '%%'` matches everything | Clean the domain before the lookup |
| The same rep gets the same company each week | Nothing looked for the earlier task | Add the open task check, on `WhoId` for a lead |
| The step fails for some companies | Their owner is inactive, or a name with an apostrophe broke the query | Check `IsActive` first; search by domain or Id, and put every text value through `soql()` |
| Someone was marked as told but got no message | The marker was written without reading the send's answer | Check `wasSent` before the marker |
