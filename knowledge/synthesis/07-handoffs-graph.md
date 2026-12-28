# 07b · Handoff graph: a Salesforce task for the right rep

The graph behind the table in `07-handoffs.md`. A test runs these queries and this code on simulated Clay for every row of that table. No live Salesforce was used, so prove the output paths on accounts known to be in the CRM before go-live (07, rule 7). It leaves out the live-run check that goes before each write (07, rule 8). Add it, and send the step before the write there instead: a code step's `transition_to` names its target, so change that name too.

It also leaves out who may get the work. Wherever the graph below hands something to a rep, put the steps of the next section in between: bring the owners of its three ways (`owner` of the account, `owner` of the lead, `new_owner`) together in one merge step, `owner_id`, and split again after **Anyone to get it?**. In `owned`, return an inactive owner's ID instead of a hold, because the list may name who takes over. **Find the rep** and **Rep active?** are then not needed. Say in `prereqs.json` where each of those owners comes from, which Greenware compares with the client's rep list: here `"ownerFrom": [{ "on": "crm", "field": "Account.OwnerId" }, { "on": "crm", "field": "Lead.OwnerId" }]`.

## The steps every handoff goes through

`<name>` stands for the id of the step with that name, and `<who.py>` for the text of that file, unchanged. A test builds exactly this and Build accepts it. In the plan's `## Graph` table, the last column says who gets what each step sends:

```md
| Node | Type | Goes to | Who gets it |
|---|---|---|---|
| Look them up | tool | [GREENWARE] who gets this | nobody |
| [GREENWARE] who gets this | code | Anyone to get it? | — |
| Create the task | tool | — | rep |
```

```json
[
  { "name": "[GREENWARE] who to look up", "nodeType": "code", "code": "<who.py>",
    "outputSchema": {
      "send_to": { "type": "string", "description": "CRM owner ID of the person who gets it, or empty" },
      "send_to_email": { "type": "string", "description": "Work email of the person who gets it, or empty" },
      "rep_name": { "type": "string", "description": "Name of the person who gets it, or empty" },
      "took_over_from": { "type": "string", "description": "The owner who left, when somebody took over" },
      "look_up": { "type": "string", "description": "CRM owner ID to look up" },
      "reason": { "type": "string", "description": "Why nobody gets it, or empty" } },
    "inputSchema": { "type": "object", "properties": { "owner_id": { "type": "string", "sourceNodeId": "<Owner>", "sourcePath": "$.owner_id" } } },
    "incomingEdges": [{ "sourceNode": "<Owner>" }] },
  { "name": "Look them up", "nodeType": "tool",
    "tools": [{ "toolType": "clay_action", "actionPackageId": "d0c0a70d-7c1e-40de-b214-9d8d82672770", "actionKey": "salesforce-lookup-via-soql",
      "inputMappingConfig": { "soql_query": { "type": "reference", "expression": "SELECT Id, IsActive FROM User WHERE Id = '{{look_up}}' LIMIT 1" } } }],
    "inputSchema": { "type": "object", "properties": { "look_up": { "type": "string", "sourceNodeId": "<[GREENWARE] who to look up>", "sourcePath": "$.look_up" } } },
    "incomingEdges": [{ "sourceNode": "<[GREENWARE] who to look up>" }] },
  { "name": "[GREENWARE] who gets this", "nodeType": "code", "code": "<who.py>",
    "outputSchema": {
      "send_to": { "type": "string", "description": "CRM owner ID of the person who gets it, or empty" },
      "send_to_email": { "type": "string", "description": "Work email of the person who gets it, or empty" },
      "rep_name": { "type": "string", "description": "Name of the person who gets it, or empty" },
      "took_over_from": { "type": "string", "description": "The owner who left, when somebody took over" },
      "look_up": { "type": "string", "description": "CRM owner ID to look up" },
      "reason": { "type": "string", "description": "Why nobody gets it, or empty" } },
    "inputSchema": { "type": "object", "properties": {
      "owner_id": { "type": "string", "sourceNodeId": "<Owner>", "sourcePath": "$.owner_id" },
      "crm": { "type": "object", "sourceNodeId": "<Look them up>", "sourcePath": "$" } } },
    "incomingEdges": [{ "sourceNode": "<Look them up>" }] },
  { "name": "Anyone to get it?", "nodeType": "conditional", "conditionalMode": "rules",
    "inputSchema": { "type": "object", "properties": { "send_to": { "type": "string", "sourceNodeId": "<[GREENWARE] who gets this>", "sourcePath": "$.send_to" } } },
    "rulesConditionalConfig": { "rules": [{ "id": "someone", "name": "Someone", "condition": { "type": "GroupOp", "combinationMode": "And", "items": [{ "type": "BinOp", "dataPath": ["send_to"], "operator": "NotEqual", "value": "" }] } }] },
    "incomingEdges": [{ "sourceNode": "<[GREENWARE] who gets this>" }] },
  { "name": "Held: nobody to get it", "nodeType": "code", "code": "def handler(context):\n    return {\"status\": context.get_input(\"reason\")}\n",
    "outputSchema": { "status": { "type": "string", "description": "What became of the row" } },
    "inputSchema": { "type": "object", "properties": { "reason": { "type": "string", "sourceNodeId": "<[GREENWARE] who gets this>", "sourcePath": "$.reason" } } },
    "incomingEdges": [{ "sourceNode": "<Anyone to get it?>", "isDefaultRoute": true }] },
  { "name": "Live run?", "nodeType": "conditional", "conditionalMode": "rules",
    "inputSchema": { "type": "object", "properties": { "run_mode": { "type": "string", "sourceNodeId": "<Run mode>", "sourcePath": "$.run_mode" } } },
    "rulesConditionalConfig": { "rules": [{ "id": "live", "name": "Live", "condition": { "type": "GroupOp", "combinationMode": "And", "items": [{ "type": "BinOp", "dataPath": ["run_mode"], "operator": "Equal", "value": "live" }] } }] },
    "incomingEdges": [{ "sourceNode": "<Anyone to get it?>", "ruleId": "someone" }] },
  { "name": "Would hand it over", "nodeType": "code", "code": "def handler(context):\n    return {\"status\": \"test: \" + context.get_input(\"send_to\")}\n",
    "outputSchema": { "status": { "type": "string", "description": "What became of the row" } },
    "inputSchema": { "type": "object", "properties": { "send_to": { "type": "string", "sourceNodeId": "<[GREENWARE] who gets this>", "sourcePath": "$.send_to" } } },
    "incomingEdges": [{ "sourceNode": "<Live run?>", "isDefaultRoute": true }] },
  { "name": "Create the task", "nodeType": "tool",
    "tools": [{ "toolType": "clay_action", "actionPackageId": "d0c0a70d-7c1e-40de-b214-9d8d82672770", "actionKey": "create-object",
      "inputMappingConfig": {
        "object_type": { "type": "static", "value": "Task" },
        "object_fields|OwnerId": { "type": "reference", "expression": "{{send_to}}" },
        "object_fields|WhatId": { "type": "reference", "expression": "{{account}}" },
        "object_fields|Subject": { "type": "reference", "expression": "Lookalike review: {{domain}}" } } }],
    "inputSchema": { "type": "object", "properties": {
      "send_to": { "type": "string", "sourceNodeId": "<[GREENWARE] who gets this>", "sourcePath": "$.send_to" },
      "account": { "type": "string", "sourceNodeId": "<Owner>", "sourcePath": "$.account" },
      "domain": { "type": "string", "sourceNodeId": "<Owner>", "sourcePath": "$.domain" } } },
    "incomingEdges": [{ "sourceNode": "<Live run?>", "ruleId": "live" }] }
]
```

**Another tool.** Only the field that says who gets it changes, and it is always pinned straight to **who gets this**:

| Handoff | Field | Pinned to | When it is empty |
|---|---|---|---|
| Salesforce record | `object_fields\|OwnerId` | `$.send_to` | the record goes to whoever connected Salesforce [CRM] |
| HubSpot task | `fields\|hubspot_owner_id` | `$.send_to` | a task that belongs to nobody [CRM] |
| Slack message | `recipient`, with `recipientType` fixed at `email` | `$.send_to_email` | not known: nobody has seen what live Clay does |
| Email, with whatever action the client has | the address field, which the plan names (`rep, in to`) | `$.send_to_email` | not known: no email action is recorded |

So **Anyone to get it?** always stands on the only way in, for Slack as for a CRM. Build refuses a `rep` step without it.

- **HubSpot**: the lookup is `hubspot-find-owner` with `ownerId` bound to `{{look_up}}`.
- **No CRM in the workflow**: leave out the first two steps, put `<who-no-crm.py>` in **who gets this**, and give it no `crm`.
- **People** can have several companies in Clay, each with its own owner. Under a people trigger the person's own fields are in `$.fields`, and `$.accounts` lists companies as `[{ "id": 123456789 }]`, in some runs with a `name`: Clay's own record ID, never the CRM's, and no owner and no domain. Look every one up in Audiences by that record ID (Repeat the lookup over `accounts`), read the owner field there, bring them together in one code step, `Owner`, that gives `owner_ids` (an array, so its `outputSchema` is JSON Schema), and pin `owner_id` of both steps to it: `{ "type": "array", "sourceNodeId": "<Owner>", "sourcePath": "$.owner_ids" }`. One owner among them gets the person, and different owners hold them. A company without an owner is an empty text and doesn't count; one that couldn't be read is `None` and holds the person, because it may be anybody's. The two steps are below. It isn't proven that Clay lists all of a person's companies in `accounts`, so test someone who is known to have two. The step holds whatever isn't an owner ID, and says what it got. Build refuses `accounts` itself or its IDs as the owner, `accounts[0]` in a pin or in code, one lookup that runs once (by the person's domain, say), a single owner, a **who gets this** for each company, and one that repeats.
- **Two answers from one step**: `send_to` and `send_to_email` are the same person, filled or empty together.
- **A conditional in code mode** works too, with exactly this code and `"transitionId": "someone"` on the way out: `if context.get_input("send_to"):` then `context.transition_to("Live run?", "someone")`.
- **Refused in a `rep` step**: the owner on the record, a whole record, `took_over_from`, and an ID that a code step, merge or lookup passes on. Naming the rep in a message's text is fine.
- **Every other step** keeps its own recipient: a digest is `fixed: <channel>`, an email to the prospect is `the prospect`, a webhook or a CRM field is `a system: <name>`. The gates show what it really uses, and say so when that is the record's owner and nobody checked it.
- **A tool whose recipient field isn't in the table above** needs the plan to name the field, as the action calls it: `rep, in to`, `the prospect, in to`, `a system: hooks.example, in url`. Build then checks that field, and the gates show it alone. Without it the step is shown with every field and a warning, and no tested row counts for the rep. A fixed value is never shown in full, because it may be a key: only an email address, a channel or user id, or a web address cut to its host.
- **A Clay rep task** goes to a Clay user, whom the list doesn't hold: `a Clay user`, or `fixed: <person>` for one of them.
- **Outreach**: `owner_id` of `outreach-create-task` takes Outreach's own number for a user, which the list doesn't hold. Hand it to the rep in Slack or the CRM, or name one user: `fixed: <number>`.
- **A called function** that sends takes `send_to` or `send_to_email` as an input and sends to that alone. It never looks the owner up again.

### The owners of a person's companies

The field here is `sfdc_owner_id`; use the one the plan names, its id and then its display name, because Clay gives a looked-up record's fields by display name. A Repeat leaves out the lookups that failed, so `Owner` compares how many companies there are with how many came back. `__entity_id__` is a record's own ID, and one lookup takes one. Clay declares no output for it: `result.records` is where Clay's guide reads the answer [assumed]. No record, more than one, or an answer in another shape counts as a company that couldn't be read, so the person is held and never sent to a guess. If every tested person is held, look at where a run has the records.

```json
[
  { "name": "Read each company", "nodeType": "tool", "listMode": true, "listFailureMode": "ignore_errors",
    "listEntriesRef": { "sourceNodeId": "<trigger>", "path": "$.accounts" },
    "tools": [{ "toolType": "clay_action", "actionPackageId": "<package>", "actionKey": "lookup-in-audiences",
      "inputMappingConfig": { "entityType": { "type": "static", "value": "ACCOUNT" },
        "fields|fieldsToFilterBy": { "type": "static", "value": ["__entity_id__"] },
        "fields|__entity_id__": { "type": "item", "path": "$.id" } } }],
    "incomingEdges": [{ "sourceNode": "<trigger>" }] },
  { "name": "Owner", "nodeType": "code", "code": "<owner.py>",
    "outputSchema": { "type": "object", "properties": { "owner_ids": { "type": "array" } }, "required": ["owner_ids"] },
    "inputSchema": { "type": "object", "properties": {
      "accounts": { "type": "array", "sourceNodeId": "<trigger>", "sourcePath": "$.accounts" },
      "read": { "type": "array", "sourceNodeId": "<Read each company>", "sourcePath": "$.results" } } },
    "incomingEdges": [{ "sourceNode": "<Read each company>" }] }
]
```

```python
OWNER_FIELD = ["sfdc_owner_id", "Salesforce Owner ID"]  # its id, then its display name


def handler(context):
    accounts = context.get_input("accounts") or []
    read = context.get_input("read") or []
    owners = []
    for found in read:
        # None: this company couldn't be read, so the person is held. "": it was, and it has no owner.
        owner = None
        result = found.get("result") if isinstance(found, dict) else None
        records = result.get("records") if isinstance(result, dict) else None
        for record in records if isinstance(records, list) and len(records) == 1 else []:
            fields = record.get("fields") if isinstance(record, dict) else None
            held = [fields[name] for name in OWNER_FIELD if name in fields] if isinstance(fields, dict) else []
            if held:
                owner = held[0] or ""
        owners.append(owner)
    return {"owner_ids": owners + [None] * (len(accounts) - len(read))}
```

Copy the shared code as it is. Change the subject, the queries' extra filters and the client's country endings. For HubSpot, keep the shape: clean the domain, look up, compare, check the owner, look for people before a new record, look for the open task, write, check the send. The section "The graph" is also in the cookbook page `route-to-reps`, and the two must stay the same. It leaves out the steps above: in a play that hands work to the client's reps, the owners it finds go into **who to look up** and **who gets this**, and its tasks and leads bind `{{send_to}}` where it says `{{owner}}` or `{{new_owner}}`.

## Each account's latest won new-business deal, with its owner

For a play that starts from won deals: which account, when it closed, and who owns the deal. SOQL can't return one deal per account together with its owner, so the query sorts and a code step keeps the first. Run it once, not once per record.

```sql
SELECT Id, Name, AccountId, Account.Name, Account.Website, CloseDate, Owner.Id, Owner.Name, Owner.Email, Owner.IsActive FROM Opportunity WHERE IsWon = true AND RecordType.DeveloperName = 'New_Business' AND CloseDate = LAST_N_DAYS:45 ORDER BY CloseDate DESC, Id LIMIT 500
```

- **`New_Business` is a guess until someone confirms it.** Each Salesforce names its own record types, and some mark new business in `Type` or in a field of their own. The deal type in Clay's synced deals (`opportunity_type`) is whatever the client mapped: a record type's ID, its label, or `Type`. An ID (`012…`) goes in `RecordTypeId = '…'`, which takes nothing else; a label such as `New Business` is no `DeveloperName`. To see the names: `SELECT DeveloperName, Name FROM RecordType WHERE SobjectType = 'Opportunity' AND IsActive = true`.
- `LAST_N_DAYS:45` counts today, and `CloseDate` takes no quotes.
- An empty answer means no such deal or a wrong name, so check it against the won deals Clay has synced before reading it as "no wins".

The code step takes the query's whole output, `$`, as `deals`, and starts with the shared code below:

```python
# Latest win per account
def handler(context):
    won = rows(context.get_input("deals"))
    if len(won) >= 500:
        raise ValueError("500 deals came back, so older ones may be cut off: shorten the window")
    latest, held = {}, []
    for deal in won:
        first = latest.setdefault(deal["AccountId"], deal)
        same_day = first["CloseDate"] == deal["CloseDate"] and (first["Owner"] or {}).get("Id") != (deal["Owner"] or {}).get("Id")
        if same_day and first["AccountId"]:
            held.append({"account": deal["AccountId"], "reason": "two owners won a deal there on the same day"})
    unsure = {h["account"] for h in held}
    picked = []
    for account, deal in latest.items():
        owner, reason, check = owned(deal, "Name")
        if not account:
            held.append({"account": "", "reason": f"the deal {deal['Name']} ({deal['Id']}) has no account"})
        elif reason:
            held.append({"account": account, "reason": f"{reason}: {check}"})
        elif account not in unsure:
            picked.append({"account": account, "website": deal["Account"]["Website"], "closed": deal["CloseDate"], "owner": owner, "email": deal["Owner"]["Email"]})
    return {"picked": picked, "held": held}
```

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
