# 09 · One company, several records: what is true of one counts for all

A company is often on two records: a second list import, a form, an old CRM account. One can look like a prospect while the other is a customer or has an open deal. A play that reads only the record that started the run then contacts a customer.

**The rule, for every play that contacts people or hands companies or people over to somebody:** records with the same website are one company. Before the first step that writes, drafts or hands over, look up every company record with that website. When any of them is a customer, has an open deal or is on the do-not-contact list, leave them all out. Leave the company out as well when a lookup fails or its answer can't be judged. People are matched the same way, by email address (`08-opt-outs.md`).

- It holds for every fact the play leaves companies out for: partners, competitors and a control group count on each record too.
- It doesn't leave out who the play is about. A renewal play is for customers, so there "is a customer" is no reason to stop. A play that sends customers to another route sends the company there when any of its records is a customer.
- A filter on the source audience speaks only for the record that enters, and so does a suppression audience: the other record isn't in it. Neither replaces the lookup.
- A play about people takes the website of the company they would be contacted at. For a champion who moved, that is the new employer.
- A personal email domain (`gmail.com`) or a site many companies share (`weebly.com`) is nobody's website: two records with it are two companies. It never decides who is the same company, and never whose lead it is. The step says `shared_website`, as `07-handoffs.md` holds such a domain.

## The recipe

Simulated Clay runs this graph in a test. Put it before the first paid step when the website is known by then.

1. **Look up the records** (tool): Look up in Audiences, `b1ab3d5d-b0db-4b30-9251-3f32d8b103c1` / `lookup-in-audiences`. Map exactly these four inputs, by these flat names: `entityType`: static `ACCOUNT`; `fields|fieldsToFilterBy`: static `["domain"]`; `fields|domain`: a reference to the website as the record holds it; `limit`: static `50`. Without the limit Clay returns 5 records.
2. **Judge them** (code): the first step below. Pin `domain` to the same step and path as the lookup's, and `lookup` to the lookup's whole output, `$`. Its outputs are `clear` (boolean), `reason`, `records`, `domain`, `domain_soql` and `account_ids_soql`.
3. **Go on only when clear** (conditional, rules): `clear` `True`. The default route records `reason` and contacts nobody.
4. **Look for open deals.** The lookup never returns deals (01 §2.3a). When a company field counts them and Research has profiled it, add it to `LEAVE_OUT` with `ABOVE_0`, and steps 4 to 6 aren't needed. Otherwise ask Salesforce for all the accounts at once (tool, `salesforce-lookup-via-soql`, read only). The quotes belong around `account_ids_soql`, which holds one ID or several:

   ```sql
   SELECT Id, StageName, AccountId, Account.Website FROM Opportunity WHERE IsClosed = false AND (AccountId IN ('{{account_ids_soql}}') OR Account.Website LIKE '%{{domain_soql}}%') LIMIT 50
   ```
5. **Judge the deals** (code): the second step below, with `domain` and `account_ids_soql` from step 2 and `deals` pinned to the query's whole output, `$`.
6. **Go on only when clear**, as in step 3.

A lifecycle stage such as "Open Opportunity" doesn't prove that there is, or isn't, an open deal.

```python
# [GREENWARE] every record with this website
# Copy it unchanged. Set only the lines from DOMAIN_FIELD to COMPANY_FOUND. A field is written as its id, then its display name.
import re

ABOVE_0 = "above 0"
DOMAIN_FIELD = ["domain", "Domain"]
CRM_ID_FIELD = ["audf_crm_id", "CRM Account ID"]  # [] when no step asks Salesforce for open deals
# Why a company is left out, the field that says so, the values that mean it, and every other value it can have.
# A yes-or-no field: [True], []. A count: ABOVE_0, []. A blank is fine, except in a count. Any value named nowhere is "cannot_tell".
LEAVE_OUT = [["customer", ["audf_lifecycle", "Lifecycle Stage"], ["Customer"], ["Prospect", "Open Opportunity"]]]
COMPANY_FOUND = False  # True only when the company comes from a form, a visit or an earlier step, so that no record may hold it yet

NO_ACCOUNT = "000000000000000AAA"  # an ID that no account has
# Personal email, and sites many companies share, as in 07-handoffs-graph.md: no one company's own website.
MAIL = {"aol", "gmail", "gmx", "googlemail", "hotmail", "icloud", "live", "msn", "outlook", "proton", "protonmail", "yahoo", "yandex"}
SITES = {"163.com", "blogspot.com", "br.com", "co.com", "de.com", "eu.com", "facebook.com", "github.io", "herokuapp.com", "instagram.com",
         "linkedin.com", "mail.com", "me.com", "myshopify.com", "netlify.app", "notion.site", "pages.dev", "qq.com", "squarespace.com", "uk.com",
         "us.com", "vercel.app", "web.app", "web.de", "webflow.io", "weebly.com", "wixsite.com", "wordpress.com", "x.com", "youtube.com"}


def handler(context):
    given = str(context.get_input("domain") or "").strip().lower()
    lookup = context.get_input("lookup")
    site = re.sub(r"^(?:https?://)?(?:www\.)?|[/?#:].*$", "", given)
    ids = []

    def say(reason, records=0):
        return {"clear": reason == "", "reason": reason, "records": records, "domain": given,
                "domain_soql": site.replace("\\", "\\\\").replace("'", "\\'"), "account_ids_soql": "','".join(ids or [NO_ACCOUNT])}

    def held(fields, field):
        return [fields[name] for name in field if name in fields] if isinstance(fields, dict) else []

    def text(value):
        return str("" if value is None else value).strip().lower()

    if "." not in site or " " in site:
        return say("no_website")
    parts = site.split(".")
    if site in SITES or parts[0] in MAIL and (len(parts) == 2 or len(parts) == 3 and len(parts[1]) < 4):  # yahoo.co.uk too
        return say("shared_website")
    if not isinstance(lookup, dict) or lookup.get("success") is not True:
        return say("lookup_failed")
    result = lookup.get("result")
    records = result.get("records") if isinstance(result, dict) else None
    if not isinstance(records, list):
        return say("lookup_failed")
    if not records and not COMPANY_FOUND:
        return say("no_records")
    unclear = not LEAVE_OUT or len(records) >= 50  # the lookup returns no more than this, so there may be others
    not_shown = False
    for record in records:
        fields = record.get("fields") if isinstance(record, dict) else None
        domains = held(fields, DOMAIN_FIELD)
        if not domains or any(text(x) != given for x in domains):
            unclear = True
            continue
        accounts = held(fields, CRM_ID_FIELD)
        if CRM_ID_FIELD and not accounts:
            not_shown = True
        for value in accounts:
            account = str(value or "").strip()
            if account and not (account.isalnum() and len(account) in (15, 18)):
                unclear = True
            elif account and account not in ids:
                ids.append(account)
        for reason, field, means, others in LEAVE_OUT:
            values = held(fields, field)
            if not values:
                not_shown = True
            for value in values:
                if means != ABOVE_0:
                    if text(value) in [text(x) for x in means]:
                        return say(reason, len(records))
                    if value is not False and text(value) not in ["", *[text(x) for x in others]]:
                        unclear = True  # "Yes", 1 or a list: nobody said what that means
                    continue
                try:
                    if float(text(value)) > 0:
                        return say(reason, len(records))
                except ValueError:
                    unclear = True  # a blank count is not 0
    return say("field_not_shown" if not_shown else "cannot_tell" if unclear else "", len(records))
```

```python
# [GREENWARE] open deals on every account of this company
# Copy it unchanged.
import re


def handler(context):
    domain = str(context.get_input("domain") or "").strip().lower()
    ids = [x[:15] for x in str(context.get_input("account_ids_soql") or "").split("','")]
    deals = context.get_input("deals")

    def say(reason):
        return {"clear": reason == "", "reason": reason}

    def host(value):
        found = re.match(r"(?:https?://)?(?:www\.)?([^/?#:]+)", str(value or "").strip().lower())
        return found[1] if found else ""

    if not domain or not isinstance(deals, dict) or deals.get("success") is not True or "result" not in deals:
        return say("lookup_failed")
    result = deals["result"]
    records = [] if result is None else result.get("records") if isinstance(result, dict) else None
    if not isinstance(records, list) or any(not isinstance(r, dict) or not r.get("AccountId") for r in records):
        return say("lookup_failed")
    near = False
    for deal in records:
        site = host((deal.get("Account") or {}).get("Website"))
        if deal["AccountId"][:15] in ids or site == host(domain):
            return say("open_deal")
        near = near or site.endswith("." + host(domain))  # eu.acme.com may be acme.com
    return say("cannot_tell" if near or len(records) >= 50 else "")
```

**Its settings.** `LEAVE_OUT` has one entry for each fact the play leaves companies out for: `["do_not_contact", ["audf_…", "Do Not Contact"], [True], []]` for a yes-or-no field, `["partner", ["audf_lifecycle", "Lifecycle Stage"], ["Partner"], ["Prospect", "Customer", …]]` for a text, `["open_deal", ["audf_…", "Open Deals"], ABOVE_0, []]` for a count. The last list of a text has every other value Research's profile of the field shows: a value in neither list leaves the company out as `cannot_tell`, because nobody has said what it means. Take ids and display names from `gw clay audiences fields list --entity-type companies`, and the values from Research's profile. A list of domains in a file is checked by its own generated step (`gw client suppression`).

**Its reasons.** `field_not_shown`: a record came back without the field, under its id or its name. If a run leaves out everybody for that, compare the settings with the lookup's output. `lookup_failed`, `no_records`, `no_website`, `shared_website` or `cannot_tell`: nobody can say, so the company is left out. If a run leaves out many for `cannot_tell`, look for a value that neither list of an entry has. Show the reason in the result, so the person sees who was left out and why.

**What it doesn't see.** A record with no website, or with the website written another way (`www.acme.com` beside `acme.com`): the lookup matches the whole value. The Salesforce query finds accounts by a part of the website, so it covers those for open deals.

## Where the company comes to you

A form fill or a web visit can name a company that no record holds, and there nobody is dropped: every one of them ends on a route (`inbound-routing`, `web-intent`). Set `COMPANY_FOUND = True` and route by `clear` and `reason`:

| What the steps say | What it means | Where it goes |
|---|---|---|
| `clear`, `records` 0 | No record has this website: a new company | On, by the play's rule for new companies |
| `clear`, `records` 1 or more | Known, and nothing speaks against it | On, by the play's rules |
| `customer`, `open_deal` | One of its records says so | To the owner of that record or deal, never into a sequence |
| `do_not_contact` | One of its records says so | Recorded; nobody contacts it |
| `shared_website`, `no_website` | The domain says nothing about the company | On as a lead without a known company: by the route for personal email, or by the play's rule for new companies. Never to the owner of a record with that domain |
| `lookup_failed`, `field_not_shown`, `cannot_tell` | Nobody can say. It isn't "no record" | To a person, or on the record with the reason; no sequence |

An empty answer is "no record" only when the lookup itself worked: one that failed says `lookup_failed`, also with `COMPANY_FOUND = True`.

## Proving it

The contract has a `deterministic` assertion for it, with `tool` `gw clay workflows test-data run` and the first judging step as `pathNode`, since every tested company goes through it. Verify tests **the record that looks clear**: its own fields say nothing, and another record with the same website is a customer, has an open deal or is on the do-not-contact list. It has to end left out, with that reason. A record that is itself a customer proves nothing about this. If the client's data has no such pair, say so in the report: that isn't a failure.

## Without Audiences

There are no records to look up. Ask the CRM by website, as `07-handoffs.md` does for accounts, and judge every account it returns.
