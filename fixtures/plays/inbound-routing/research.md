# Research: inbound demo requests

Workspace `ws_demo` reports itself as "acme (twin)", a **simulated Clay**. "Verified" below means read in that simulation. Real Clay should be re-checked at Build.

## Client context
- Acme sells workflow software to field service teams. ICP: field service, 200–2,000 employees, North America (Knowledge Hub, `knowledge-hub business-context get`; entries are labelled "twin fixture").
- `CLAUDE.md` is blank: no CRM, suppression, personas or budget. There is no `standards.md`, `decisions.md`, `answers.md`, `functions.md` or `fields.yaml`.
- **No question was answered by a person.** Q1–Q6 and Q8–Q12 are defaults (`answeredBy: default`), and Q7 (Salesforce) was answered by an agent. Gate A must treat them as proposals.
- Salesforce is the only connected app (`app-accounts list`: `aa_salesforce_demo`, access yes). Which Salesforce org or tenant it is, is unverified.

## Existing data
3 companies, 3 people, 3 deals (`workspace.json`, matching `count from companies` = 3 and `count from people` = 3). This is far too few to be the whole customer base.

| Cut (DSL) | Count | Evidence / match |
|---|---|---|
| `count from companies` | 3 | ids 101 Northwind, 102 Globex, 103 Initech |
| `count from companies where audf_customer = true` | **0** | no saved audience for customers |
| `count from companies where audf_customer = false` | 0 | so the field is blank on all 3 (inferred; `is null` is rejected) |
| `count from companies where opportunities.exists(is_closed = false)` | 0 | no open opportunity to test with |
| `count from companies where not opportunities.exists(is_closed = false)` | 3 | |
| `count from companies where opportunities.exists(is_won = true)` | 2 | ids 101, 102; neither is flagged customer |

- Saved audience `audseg_closedwon45d` ("Closed-won last 45d") has an **empty filter** and counts all 3. Its name doesn't match its filter. Don't use it.
- The source is the webhook, so no audience is needed (`audiences.json`).
- People audiences have no custom fields.
- Company records hold `org_name`, `domain`, `industry`, `country`, `employees`, `origin_source_id` (`records get 101,102,103`). `origin_source_id` is identical on all three, so it is not a Salesforce Account ID (inferred).
- Client folder has no `research/` directory, so there is no deals-profile, activities-summary or signals baseline.

### Audience resolution: source (companies)
- not applicable: The play starts from a form webhook, one submission per run, not from a saved audience.

## Decision field profiles
| Field / predicate | Command | Distribution |
|---|---|---|
| `audf_customer` (boolean) | `fields list-values audf_customer --entity-type companies`: **not modelled** (`twin_unsupported`) | DSL: true 0, false 0 |
| deal `is_closed` (boolean) | `fields list-values is_closed --entity-type deals`: `validation_error` (booleans unsupported) | companies with a closed deal 2, with an open deal 0 |
| deal `is_won` (boolean, not used for routing) | DSL only | companies with a won deal 2, with a not-won deal 1 |
| deal `owner_id` | `fields list-values owner_id --entity-type deals` (not truncated) | `owner_demo` 2, null 1. Companies with an `owner_demo` deal: 101, 102. Within the open-opp cut: none |
| deal `stage` | `fields list-values stage` (not truncated) | Closed Won 2, Rejected 1 |
| deal `opportunity_type` | `fields list-values opportunity_type` (not truncated) | `rt_new_business` 2, `rt_expansion` 1. Record-type IDs with no label mapping. Not used for routing |

- **Rejected** is one deal at company 101, closed and not won (`opportunities.exists(stage = "Rejected" and is_closed = true)` = 1). Routing uses open vs. closed only, so it doesn't affect the design.
- Open opportunity must be one predicate on one deal: `opportunities.exists(is_closed = false)`.

## Activities and signals
- **Not used by any routing decision.** Nothing in the idea depends on activity or signals.
- Observed (`audiences activities summary`, ids 101–103, since 2025-12-24): 4 GONG calls across 2 companies, 2026-11-25 to 26. No meeting or email types were returned. `activities.exists` counts are not modelled here, so distinct-company counts per type are unknown. Call content was not read.
- Signals (`signals list`): one, "Role changes" (`sig_twin`, JobChange), active. Not relevant.

## Workspace catalog
There is no `functions.md`, so there is no prescribed shortlist. `functions list` shows two:

| Function | Covers | Notes |
|---|---|---|
| `suppression_check` (`function:t_suppress`, table function) | D6, and a customer / open-opp check | in: `domain`; out: `suppressed`, `reason` (customer, open_opportunity, partner, competitor, none). One reason only, so precedence is unknown. How it defines "customer", its data source and its cost are unknown |
| `route_to_owner` (`wf_twinfn_route`, workflow function; `functions get workflow:wf_twinfn_route`) | part of D8 | in: `domain`; out: `owner_email`, `owner_name`, `territory`. **No user ID**, and whether it considers open opportunities is unknown |

Actions (`actions search`, then `actions schema`):
- `pkg_clay/lookup-audiences-record`: input is `domain` (plus entity type). Outputs `found`, `record.fields`. **No deals.**
- `pkg_clay/enrich-company`: input `domain`. Outputs name, employee_count, country, industry, linkedin_company_id.
- `pkg_salesforce/create-task`: **requires `OwnerId`, `WhatId` (Account Id) and `Subject`**. Outputs `id`, `success`. Writes outside Clay.
- `pkg_clay/upsert-audiences-record`: available, not required by the current defaults.
- Not found: Salesforce lookup or query (searched "salesforce lookup record", "salesforce find account owner", "salesforce SOQL query opportunity"), Slack, email send, HTTP, email verification, company name → domain, person enrichment from email.

`routines list`: none. `workflows list`: none. `credits balance`: 5,000 data, 20,000 action. `budgets list` not modelled.

## Prior builds
No workflows, routines or earlier play precedent. Reuse the two functions above; there is nothing else to avoid or copy.

## Corpus notes
- Webhook is the default inbound trigger; post one object per lead with an idempotency key (01 §3.4).
- Customer and suppression checks run before paid enrichment; every lead gets a route, never a silent drop (inbound-routing blueprint, Gates and A1–A2).
- Stale or acquired accounts can read "clear": check every account sharing the domain, and hold on disagreement (05 §11). The lookup action takes a domain only and returns one `record`.
- Customer logic in a house function can miss brands, so check the client definition separately with known records (05 §12).
- Test runs execute real writes: no live Task before consent; emit `test` mode in the run output (05 §9, 01 §6.1).
- Decide which system owns each field before automating (02 §2.4).

## Risks
1. **The CSM route has no data.** `Active Customer` is blank on all companies and there is no CSM field. As built today, a real customer would be sent to sales. `suppression_check` may see customers another way, but that is unverified.
2. **The Salesforce Task can't be filled from current data.** It needs an owner user ID and an Account ID. Neither account owner, CSM nor Account ID is in Audiences, and unmatched leads have no account at all.
3. **The open-opp owner is unreadable at run time.** The lookup returns company fields only. Needs a synced company field (`requirements.json` `crm.open_opp`).
4. **Fields a person should map** (no `fields.yaml`): `customer` → `Active Customer` (`audf_customer`). To be created or synced: account owner user ID, CSM user ID, open-opp owner user ID, Salesforce Account ID. `gw client decide acme fields.<concept> "<field>"`.
5. **Personal emails can't be resolved** to a company with the verified actions; expect them all in the fallback queue.
6. **Audiences coverage:** 3 companies. A customer or owned account that is missing looks like a new prospect. The sync must cover all accounts, and Q1's "I'll make sure" is a default nobody has promised.
7. **Function behavior is untested:** output on failure ("fails closed" is only its description), reason precedence, cost, and whether `route_to_owner` overlaps the Q3 rule order.
8. **Simulated workspace:** `users`, `budgets`, `activities.exists` and boolean `list-values` are unmodelled. Action output shapes and function behavior need confirming on real Clay.
9. **No labeled history**, so routing can only be tested against the agreed rules, with 3 records and no customer or open-opp case. Verify needs a known customer, an open-opp account and a partner or competitor domain from the client.
