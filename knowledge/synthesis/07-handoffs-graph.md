# 07b · Handoff graph: a Salesforce task for the right rep

The graph behind the table in `07-handoffs.md`. A test runs these queries and this code on simulated Clay for every row of that table. No live Salesforce was used, so prove the output paths on one account known to be in the CRM before go-live (07, rule 7).

Copy the shared code as it is. Change the subject, the queries' extra filters and the client's country endings. For HubSpot, keep the shape: clean the domain, look up, compare, check the owner, look for the open task, write, check the send. The section below is also in the cookbook page `route-to-reps`, and the two must stay the same.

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
  K -- no lead --> O[Find the rep] --> P{Rep active?}
  P -- active --> Q[Create lead] --> R[Lead created?] --> S[Create task for the new lead]
  B -- default --> T[Why it is held]
  E -- default --> T
  K -- default --> T
  P -- default --> T
  T --> U{Told already?}
  U -- yes --> Z
  U -- default --> V[Tell the team] --> W[Message sent?] --> X[Mark as told]
```

Each row brings `domain`, `company`, `new_owner` (the User Id your routing rule gives a company the CRM doesn't know), `record` (its Audiences id) and `told` (the marker the last step writes).

### Three queries that select what the next step checks

A `LIKE` search only finds candidates: `box.com` also finds `dropbox.com`. So **Find accounts** selects `Website`, and the code after it compares:

```sql
SELECT Id, Name, Website, Owner.Id, Owner.Name, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain}}%' LIMIT 50
```

**Find open leads** does the same and selects the lead's own owner:

```sql
SELECT Id, Company, Website, Owner.Id, Owner.Name, Owner.IsActive FROM Lead WHERE Website LIKE '%{{domain}}%' AND IsConverted = false LIMIT 50
```

**Find the rep** reads whether your rule's rep still works there:

```sql
SELECT Id, IsActive FROM User WHERE Id = '{{new_owner}}'
```

### Two queries that stop a second task

**Find open account task** and **Find open lead task** look for the task an earlier run made. A lead's task hangs on `WhoId`, an account's on `WhatId`:

```sql
SELECT Id FROM Task WHERE WhatId = '{{account}}' AND Subject = 'Lookalike review: {{domain}}' AND IsClosed = false LIMIT 1
```

```sql
SELECT Id FROM Task WHERE WhoId = '{{lead}}' AND Subject = 'Lookalike review: {{domain}}' AND IsClosed = false LIMIT 1
```

`{{domain}}` here is what **Clean the domain** returned, never the raw input. No name goes into a query, so an apostrophe can't break one.

### The code

Every input that holds a step's answer (`found`, `tasks`, `rep`, `made`, `sent`) is pinned to that step's whole output, `$`. That way a failed lookup, or an answer in a shape nobody expected, stops the run. Read through a longer path, both would look like "no account".

```python
# Shared: put this at the top of every code step below
import re

LIMIT = 50  # the same number as in the queries
# Second parts of country domains, as in co.uk. Add the ones your client's countries use.
SECOND = {"ac", "co", "com", "edu", "go", "gob", "gov", "gouv", "ltd", "me", "ne", "net", "nom", "or", "org", "plc", "sch"}
# Personal email, and sites that many companies share.
MAIL = {"aol", "gmail", "gmx", "googlemail", "hotmail", "icloud", "live", "msn", "outlook", "proton", "protonmail", "yahoo", "yandex"}
SHARED = {"163.com", "blogspot.com", "br.com", "co.com", "de.com", "eu.com", "facebook.com", "github.io", "herokuapp.com", "instagram.com",
          "linkedin.com", "mail.com", "me.com", "myshopify.com", "netlify.app", "notion.site", "qq.com", "uk.com", "us.com", "vercel.app",
          "web.de", "webflow.io", "wixsite.com", "wordpress.com"}

def site(text, path=False):
    """acme.com for https://www.shop.acme.com, or None when it isn't plainly one company's own domain."""
    m = re.fullmatch(r"(?:https?://)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?([/?#].*)?", str(text or "").strip().lower())
    if not m or (m[2] not in (None, "/") and not path):
        return None
    parts = m[1].split(".")
    if parts[0] == "www":
        parts = parts[1:]
    if len(parts) < 2 or not re.fullmatch(r"[a-z]{2,}|xn--[a-z0-9-]+", parts[-1]) or any(p.startswith("-") or p.endswith("-") or not p for p in parts):
        return None
    keep = 2
    if len(parts[-1]) == 2 and parts[-2] in SECOND:
        keep = 3
    elif len(parts[-1]) == 2 and len(parts) > 2 and len(parts[-2]) <= 3:
        return None  # it may be a country ending missing from SECOND
    if len(parts) < keep:
        return None
    parts = parts[-keep:]
    return None if parts[0] in MAIL or ".".join(parts) in SHARED else ".".join(parts)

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

def match(out, domain, name):
    """The one record whose website is this domain, or why a person has to look."""
    found = rows(out)
    if len(found) >= LIMIT:
        return None, f"{LIMIT} or more records contain {domain}, so the right one may be missing"
    sites = [(r, site(r["Website"], path=True)) for r in found]
    maybe = [r for r, s in sites if s in (domain, None)]
    if len(maybe) > 1 or any(s is None for r, s in sites):
        return None, "it could be any of " + ", ".join(f"{r[name]} ({r['Id']})" for r in maybe)
    return (maybe[0] if maybe else None), ""

def owned(record, name):
    """The active owner's Id, or why there is none."""
    owner = record["Owner"] or {}
    if not owner.get("Id"):
        return "", f"{record[name]} has no owner"
    if owner["IsActive"] is not True:
        return "", f"{record[name]} belongs to {owner['Name']}, who has left"
    return owner["Id"], ""
```

```python
# Clean the domain
def handler(context):
    domain = site(context.get_input("domain"))
    return {"ok": bool(domain), "domain": domain or "", "note": "" if domain else "the domain is blank, or not one company's own"}
```

```python
# Pick the account
def handler(context):
    account, note = match(context.get_input("found"), context.get_input("domain"), "Name")
    if not account:
        return {"route": "hold" if note else "none", "account": "", "owner": "", "note": note}
    owner, note = owned(account, "Name")
    return {"route": "hold" if note else "owner", "account": account["Id"], "owner": owner, "note": note}
```

```python
# Pick the lead
def handler(context):
    lead, note = match(context.get_input("found"), context.get_input("domain"), "Company")
    owner = ""
    if lead:
        owner, note = owned(lead, "Company")
    elif not note and not re.fullmatch(r"005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?", str(context.get_input("new_owner") or "")):
        note = "the CRM doesn't know it, and the routing rule gives it no rep"
    return {"route": "hold" if note else "lead" if lead else "none", "lead": lead["Id"] if lead else "", "owner": owner, "note": note}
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
- **Why it is held** is a merge step: the first `note` that isn't empty, from the three code steps, else "the rep your routing rule gives it is not active".
- **Mark as told** writes that note to the company's own field in Audiences. Clear the field to be told again.

Leave the workflow's `onNodeFailure` unset. A failed step then fails the run where you can see it, nothing after it is written, and a rerun picks up what is missing.
