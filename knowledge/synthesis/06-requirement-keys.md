# 06 · Requirement keys: the questions every play turns into

Research breaks each decision into requirements under these keys, so an answer found once (a standard, a decision, an earlier play) is found again by the next play. Use the closest key; add a new dotted key only when none fits. Each entry: what it means → what usually answers it → the gotcha.

## Who counts as a customer, and who's off-limits
- `crm.customer.flag`: which accounts are customers → a custom account checkbox or `Account.Type`, mirrored in Audiences (`audf_…`) → **sub-brands and acquired products** often have their own flags; the client standard `customer.definition` says which count. Read it on **every record with the same website**, not only the one in hand (`09-same-company.md`).
- `crm.customer.definition`: churned, paused, trial: customer or not? → a client standard → never assume; ask once, then it's a standard.
- `crm.open_opp`: an open opportunity on the account → `# Open Oppty` in Audiences, or live SOQL on `Opportunity.IsClosed` → the Audiences mirror can be stale; blank ≠ 0 (fail closed). A deal on another account with the same website counts too (`09-same-company.md`). A Look up in Audiences step never returns deals (01 §2.3a).
- `crm.opp.type`: new business vs renewal vs expansion. Discover the mapped deal field ID (commonly `opportunity_type`) and run `gw clay audiences fields list-values <field-id> --entity-type deals`. Use the values and counts actually stored, not guessed labels. If the values are Salesforce record type IDs, have an authorized operator map them once with a read-only SOQL query on Salesforce `RecordType`, e.g. `SELECT Id, Name, DeveloperName FROM RecordType WHERE SObjectType = 'Opportunity'`. Match the returned IDs to the Clay distribution and record the field ID and ID-to-label mapping as a client standard (`gw client standard`). Filter Clay on the exact stored ID, not the label, and recheck coverage when the CRM mapping changes. If the mapping is missing, request it instead of adding per-record SOQL nodes or broadening the cut.
- `reach.company.exclude`: competitors, partners, do-not-prospect, reservations → standard + a competitor list + `Do_Not_Prospect__c` + reservation audiences → check **every account sharing the domain or company LinkedIn** (`09-same-company.md` has the steps); resolvers can return a stale or acquired account (05 §11).
- `reach.company.cooldown`: recently worked accounts → Salesforce Tasks/Events by BDR/ADR owners within N days → system tasks must be excluded; the field marking them is client-specific.
- `reach.person.exclude`: opt-outs, recent contact, prior replies, ESG → an eligibility function plus `HasOptedOutOfEmail` → an opt-out belongs to the person: read it on **every record with the same email address**, not only the one in hand (`08-opt-outs.md`); fail closed when the check is unavailable or can't tell.

## Who we target
- `icp.company.default`: size, geography, company type → standard → the lower bound is often disputed; geography often means "approved countries", which is a list somebody must give.
- `geo.region.<name>`: a named region (`geo.region.emea`) → a country list from the client → always ambiguous; which field (billing country vs person location) is a separate key, `geo.field_precedence`.
- `persona.default` / `persona.<play>`: buyer titles and seniority → standard, or a Knowledge Hub persona → exec assistants and RevOps are often buyers too.
- `persona.decision_maker`: who decides → opportunity contact roles, else title rules → contact-role coverage is usually thin.
- `identity.person_linkedin`: can we trace the person → `linkedin_url` fill rate → measure it; rows without it are skipped before any paid step.

## Lists and data
- `audience.source.<play>`: the cut the workflow runs on → an existing audience, or a `[GREENWARE]` filter over CRM data → size it first with `search-count`; prefer CRM over Search (Audiences → Search escalation).
- `seeds.closed_won` / `seeds.closed_lost`: seed lists → deal audiences (`is_won`, `close_date`) → deal type may be a record type id; a step that needs a deal's date, stage or owner while it runs gets it as 01 §2.3a says.
- `holdout.<name>`: labeled data for backtests → `gw client gold` from an audience → an export of a population isn't labels; say what the label is.
- `crm.renewal.date`, `account.tier`: time windows and importance → account fields (`Next Renewal Date`, plan type, ARR) → measure fill rate before trusting.

## Routing and handoff
- `routing.owner`: who gets the lead → the account owner, ADR field, or a roster function → no owner = hold, never guess.
- `outreach.handoff` / `enrollment.sequencer`: where outbound goes → a decision (for example, a named sequencer) → behind a kill switch; no read-back nodes (factory rule).
- `alerts.slack.connection`: which Slack → a decision → connections can sit on the agency's tenant; check the tenant (05 §16).
- `consent.<region>`: legal basis to contact or gift → the client's legal → a real blocker in the EU; recommend the safest channel.

## Money and time
- `budget.play` / `budget.credits`: a cap per run or per month, only when a person set one (a client standard or decision, or the idea says so) → never ask for one and never `blocked` for want of one; absent, leave the key out → counts **data + action** credits (05 §1), measured by Verify and compared at Gate B.
- `schedule.cadence`: how often, how many per run → Gate A → batch × schedule sets the volume; Gate B multiplies it by what a run measured.
- `send.channel` / `budget.per_send`: what gets sent, and the cost per send → the client → physical sends need addresses and customs.

## Which keys become client precedent
Gate B records a verified requirement as the client's precedent only when its key is a fact about the client: `crm.customer.*`, `crm.opp.type`, `crm.renewal.date`, `account.tier`, `reach.company.exclude`, `reach.person.exclude`, `icp.company.default`, `persona.default`, `geo.region.*`, `geo.field_precedence`, `identity.person_linkedin`, `consent.*`, `alerts.slack.connection`. Everything else (`seeds.*`, `audience.source.*`, `holdout.*`, `persona.<play>`, `routing.*`, `schedule.cadence`, `budget.*`, `send.*`, `outreach.handoff`, `enrollment.sequencer`, a key you add) stays with the play, so reuse the closest client-level key when the fact really holds for the client. A play's source and suppression cuts are kept another way: approving Gate B records each as an audience recipe in `audiences.md`, which a later plan cites as `recipe <slug>`.
