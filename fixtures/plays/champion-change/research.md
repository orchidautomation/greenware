# Research: champion job changes → old AE

**Two things need a person before this play can watch anyone:**
1. `Active Customer` is set on none of the 3 companies.
2. People records have no LinkedIn URL.

This workspace is a simulated Clay ("twin"), so some reads are unmodelled and are marked unknown.

## Client context
- Acme sells workflow software to field service teams. Source: Knowledge Hub, `gw clay knowledge-hub business-context get` (verified).
- ICP: field service, 200–2,000 employees, North America. Source: same. `CLAUDE.md` is blank in every section.
- Connected apps: Salesforce only (`aa_salesforce_demo`, `gw clay app-accounts list`). Its tenant was not confirmed.
- No standards, decisions, precedent, field map, function shortlist, audience recipes or gate feedback are on file. No gold sets (`gold-index.json`).
- No question in `questions.json` was answered by a person. All are defaults or agent answers, so none is binding.
- Credits: 5,000 data and 20,000 action (`gw clay credits balance`). Workflow budgets are unknown (`budgets list` is unmodelled).

## Existing data
3 companies, 3 people, 3 deals (`workspace.json`).

| Cut (`count from …`) | Count | Match / note |
|---|---|---|
| `count from companies` | 3 | ids 101 Northwind, 102 Globex, 103 Initech |
| `count from companies where audf_customer = true` | **0** | the answered customer cut is empty |
| `count from companies where audf_customer = false` | 0 | so the flag is blank, not false |
| `count from companies where opportunities.exists(is_won = true)` | 2 | ids 101, 102 (`search-ids`). The AST twin (`is_won` True) counts 2; its ids were not sampled |
| `count from companies where opportunities.exists(is_won = true and close_date >= today() - interval 45 day)` | 2 | does not match saved `audseg_closedwon45d` |
| `count from companies where audf_customer = true and opportunities.exists(is_won = true)` | 0 | |
| `count from companies where opportunities.exists(is_closed = false)` | 0 | no open deals |
| `count from people` | 3 | ids 101–103 |
| `count from people where email != ""` | 3 | **unreliable:** `records get` shows person 103 (Mia Chen) with a null email |
| People at Active Customer accounts (the source cut) | unknown | people filters on account or deal conditions are unmodelled. No saved people audience; AST proposed in `audiences.json` |

- `audseg_closedwon45d` ("Closed-won last 45d") has an **empty filter** and holds all 3 companies. Do not reuse it.
- People fields seen: `first_name`, `last_name`, `email`, `job_title`, `company_domain`, `country`. There is **no LinkedIn URL**, contact role or opt-out field. `fields list --entity-type people` returns none.
- Company records also carry `org_name`, `industry`, `country` and `employees`, though `fields list` shows only Domain, Active Customer and the `[GREENWARE]` fields.
- Current people: VP Finance (Northwind), Controller (Globex), Director of Operations (Initech). Nothing marks any of them as a champion.

### Audience resolution: source (people)
- target: account_entity_field_values.field.audf_customer True entityType="ACCOUNT" · expected unknown
- **chosen** 1. new: new audience from the target cut · expected unknown

### Audience resolution: suppression (companies)
- not applicable: Off-limits companies are checked per move by the function:t_suppress suppression_check, not by a saved audience; Audiences holds no partner or competitor field.

## Decision field profiles
| Field | Command | Distribution | Used for |
|---|---|---|---|
| `audf_customer` (boolean) | `fields list-values` (unmodelled); DSL counts | true 0, false 0, blank 3 (inferred) | D1 customer |
| `is_won` | `list-values is_won` → `validation_error` (boolean); DSL counts | 2 companies have a won deal; 1 (id 101) has a closed, not-won deal | D1 proxy, D7 |
| `is_closed` | DSL counts | 0 companies with `is_closed = false` | D4 open opportunity |
| `stage` | `list-values stage --entity-type deals` | Closed Won 2, Rejected 1; no nulls, not truncated | context only; 2 companies have a won deal at Closed Won |
| `close_date` | `list-values close_date --entity-type deals` | 2026-11-28 ×2, 2026-11-29 ×1; not truncated | D7 most recent won deal |
| `owner_id` | `list-values owner_id --entity-type deals` | `owner_demo` 2, null 1; not truncated | D7 old AE |
| `opportunity_type` | `list-values opportunity_type --entity-type deals` | `rt_new_business` 2, `rt_expansion` 1 | **not used**; these look like record type ids with no mapping on file |

- **Within the won cut (2 companies):** both have a Closed Won deal, both have a won deal owned by `owner_demo`, and both have a new-business win.
- **Rejected:** the one Rejected deal is a separate stage, and its company (101) is also a won account. This play uses no closed-lost population, so losses must not exclude anyone.
- Onboarding's `deals-profile.json` baseline is not in this snapshot, so there is no comparison.
- Deal records could not be read by id (`records get --entity-type deals` with 101–103 returned nothing). Which deal carries the null owner is unknown.

## Activities and signals
- No `activities-summary.json` or `signals.json` in the snapshot.
- `activities summary --entity-type companies --entity-ids 101,102,103`: 4 Gong `call` activities (`at_twin_call`) across 2 matched records, 2026-11-25 to 2026-11-26. Which companies matched was not shown. Call content was not read.
- The people query for ids 101–103 returned the same figures.
- Activities drive no decision here. They could add champion history to the task later.
- Signals: one definition, "Role changes" (`td_twin` → `sig_twin`, `JobChange`, Active) with **no audience or table input** (`signals get td_twin`). Leave it untouched.
- Past job-change events: unknown (`signals.job_change.exists` is unmodelled). No volume estimate and no real event sample exist.

## Workspace catalog
**Functions** (`gw clay functions list`; there is no shortlist):
- `function:t_suppress` `suppression_check`: `domain` → `suppressed`, `reason` (customer, open_opportunity, partner, competitor, none). Covers D4.
- `wf_twinfn_route` `route_to_owner`: `domain` → `owner_email`, `owner_name`, `territory`. Covers naming the new company's current owner. It does **not** find the old AE.

**Actions** (`actions search`; schemas read where noted):
| Job | Action | Note |
|---|---|---|
| New company firmographics | `pkg_clay` / `enrich-company` | in: `domain`; out: name, employee_count, country, industry, linkedin_company_id |
| Alert and task | `pkg_salesforce` / `create-task` | requires `OwnerId`, `WhatId`; `Description` optional; no contact field |
| Status writes | `pkg_clay` / `upsert-audiences-record` | schema read |
| Read Audiences | `pkg_clay` / `lookup-audiences-record` | |
| Fixed-label judgment | `pkg_clay` / `use-ai` | |

**Not found in this catalog** (searched by capability): job-change detection, person enrichment, LinkedIn URL finder, Salesforce read or query, user lookup, Slack, domain from company name. `find-people` searches by company domain and titles, so it cannot say where a departed champion went.

## Prior builds
- `gw clay workflows list`: none. `routines list`: none. No overlapping plays or resources.
- Reuse the two functions above and the five shared `[GREENWARE]` company fields (`audf_play`, `audf_status`, `audf_at`, `audf_mode`, `audf_receipt`). The people equivalents and the play's own status field do not exist yet.

## Corpus notes
- Every watched record needs a LinkedIn URL or it is silently unmonitored; keep the segment tight (blueprint `champion-tracking`, Trigger and Cost levers).
- Suppress before paid enrichment, across every account sharing the domain or LinkedIn page (`05-field-lessons.md` §11).
- Few moves pass suppression, about 1 in 20 on one live build, so expect empty weeks (§3).
- Ship the Salesforce task behind a kill switch that starts off, with held rows and a later release path (§ P1, §4–6).
- Test runs must not write live status fields (§9).
- An `audience_signal` trigger takes no record test rows. Real events are added by a person with `gw test-data acme/champion add --signal-event <file>` (`01-clay-workflows-mechanics.md` §3.5).
- Compare the most recent current role, because profiles keep old roles marked current (§14).

## Risks
- **Empty audience:** with `Active Customer` blank, the default cut watches nobody.
- **No LinkedIn URLs:** coverage is 0 of 3 against a 90% floor. Whether a `[GREENWARE]` field would satisfy the signal is unverified.
- **Champion source:** contact roles are not in Audiences and no Salesforce read action was found. A person has to export or sync them.
- **Task creation:** there is no verified Salesforce Account Id or AE User Id. `origin_source_id` is the same on all 3 companies and `owner_demo` looks like a placeholder.
- **Departed AE:** this cannot be checked automatically.
- **New company identity:** the signal's payload is unverified. If it carries no domain, suppression and enrichment cannot run, so hold the move.
- **Suppression:** the function has not been run, and its customer source may differ from `Active Customer`.
- **ICP:** the Knowledge Hub ICP is field service, but the 3 companies on file are Financial Services and Software Development. Confirm the ICP at Gate A.
- **Cost:** the signal's price per record checked and the per-run credits are unknown.
- **Fields the field map would hold** (there is none): `customer` → `Active Customer` (`audf_customer`), the only customer field seen. `owner` → deal `owner_id`, for the won-deal owner only. No `do_not_contact` or LinkedIn URL field exists to name.
- **Twin limits:** `fields list-values` on `audf_customer`, people filters on account or deal conditions, signal predicates, `users external-ids` and `budgets list` could not be checked. Official Clay skill files are not installed.
