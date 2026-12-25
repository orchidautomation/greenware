# Spec: champion job changes → old AE

**Gate A needs four things from a person. The play can't watch anyone without 1 and 2.**
1. `Active Customer` filled in. It is blank on all 3 companies in Clay today.
2. A champion list in Clay, including LinkedIn URLs. Coverage is 0 of 3 people today.
3. Labelled past moves for the holdout test, as `gold/champion_moves.jsonl`. No gold set exists.
4. A yes or no on the assumptions below. **No person has answered any question yet**, so every rule here is a default or an agent finding.

## Goal
When a champion at a current Acme customer moves to a new company, record the move for the requester with a fit result or a skip reason. If the new company fits Acme's ICP and isn't off-limits, line the champion up as a Salesforce task for the AE who owned the old account's most recent won deal. The play succeeds when every confirmed move is reported, each handoff goes to the right AE, and no customer, open opportunity, partner or competitor is handed off. The client has set no volume or revenue target.

## Scope
**Trigger.** A new `JobChange` signal (confidence 90 or higher) on a new `[GREENWARE]` people segment of champions. One run per move. The existing "Role changes" signal is left alone.

**Inputs**
- Champion: name, LinkedIn URL, old title, old company domain, the old account's Salesforce Account Id, and the Salesforce User Id of the owner of its most recent won deal.
- Move event: new company name and domain, new title, detected date.
- A list of departed AE User Ids, kept by a person.

**Decisions, in order.** Plan must use these node names exactly, because the contract refers to them.

| Node | What it decides or does |
|---|---|
| `Job change event` | Starts one run per detected move |
| `Validate move` | Real move to a different company, in a role at manager level or above |
| `Check history` | This person and company not already handed off; no handoff to this company in the last 30 days |
| `Check suppression` | New company isn't a customer, open opportunity, partner or competitor |
| `Find old AE` | Owner and Salesforce Account Id are present, and the owner hasn't left |
| `Enrich new company` | First paid step: headcount, country, industry |
| `Decide fit` | Headcount and country by rule. Only if both pass, an AI step labels the company `field_service`, `not_field_service` or `not_found` |
| `Build handoff` | Task payload, naming the new company's current owner if there is one |
| `Kill switch` | Off by default |
| `Create AE task` / `Hold handoff` | Switch on: create the task. Switch off: hold it with a payload preview |
| `Emit result` | One result row for every run |
| `Mode gate` | Only live runs continue to `Write status` |
| `Write status` | Live status, dedupe and cooldown fields |

**Outcomes.** Each run ends with exactly one:

| Outcome | Reason codes |
|---|---|
| `skipped` | `same_company`, `excluded_role`, `below_manager`, `already_handed_off`, `customer`, `open_opportunity`, `partner`, `competitor`, `not_icp` |
| `held` | `no_company_domain`, `title_unclear`, `account_cooldown`, `suppression_error`, `company_match_conflict`, `no_old_ae`, `ae_departed`, `no_account_id`, `fit_unknown`, `kill_switch_off`, `task_failed` |
| `handed_off` | `task_created` |

**Destinations**
- **Report:** `deliverables/results.csv`, the run export. It is a file someone opens, not a notification.
- **Salesforce:** one task per handoff, assigned to the old AE and related to the old account.
- **Audiences, shared last-write fields** (people): `[GREENWARE] Play` = `champion`; `[GREENWARE] Play Status` = `champion:<outcome>:<reason>`; `[GREENWARE] Play At`; `[GREENWARE] Play Mode` = `live`; `[GREENWARE] Play Receipt` = `champion:<person-record-id>:<date>`. Other plays overwrite these, so no hold, dedupe or cooldown reads them.
- **Audiences, this play's own fields:**
  - People, `[GREENWARE] champion: Status`: `<outcome>:<reason>`.
  - People, `[GREENWARE] champion: Handed Off`: every new-company domain already handed off for this person. Domains are added, never replaced.
  - People, `[GREENWARE] champion: Held Move`: new domain, new title and date, so a held move can be released later.
  - Companies, `[GREENWARE] champion: Last Handoff`: date of the last task, for the 30-day cooldown. This can add the new company to Audiences. It never adds it to Salesforce.

**Hold and release.** The play goes live with the switch off. `[GREENWARE] champion: HELD LIST` is the people audience where `[GREENWARE] champion: Status` equals `held:kill_switch_off`. Turning the switch on is a later change that adds a second trigger on that list. Released moves go through history and suppression again. Other holds wait for a person.

## Acceptance criteria
1. The signal shall watch only champions at accounts where `Active Customer` is true and whose LinkedIn URL is present. Before go-live, at least 90% of champions at those accounts shall have a LinkedIn URL, and the number left out shall be reported. (A1)
2. When a move arrives, the workflow shall skip it if the new company is the old one, if the role is board, advisor, investor or intern, or if the role is below manager. It shall hold the move if the title is unclear or the new company has no domain. (A2)
3. When a move passes validation, the workflow shall check history and suppression before any paid or AI step. If the company is off-limits it shall skip the move with that reason. If the check errors, or another account has the same company name under a different domain, it shall hold the move. (A3)
4. If this person was already handed off for this company, the workflow shall skip the move. If this play created a task for the company in the last 30 days, it shall hold the move. Only a created task counts as a handoff. (A4)
5. When a move passes suppression, the workflow shall assign it to the owner of the old account's most recent won deal. If the owner is missing or has left, or the Salesforce Account Id is missing, it shall hold the move and never pick another AE. (A5)
6. When the new company is enriched, the workflow shall pass it only if it has 200–2,000 employees, is in the United States, Canada or Mexico, and is labelled `field_service`. It shall skip a company that fails any of these and hold one whose data or label is missing. (A6)
7. While the kill switch is off, the workflow shall hold each qualified handoff as `held:kill_switch_off` with the full task payload in the run output. The only write outside Clay shall be `Create AE task`, reachable only with the switch on. (A7)
8. When any run ends, the workflow shall emit one result row with the person, old company, new company, new title, one outcome and reason from the table above, and the fit result where fit was checked. (A8)
9. While in test mode, the workflow shall leave all live status, hold, dedupe and cooldown fields unchanged. The held list shall match exactly `held:kill_switch_off` on the play's own status field. (A9)
10. Given labelled past moves the builder has not seen, when they are replayed with the switch off, then at least 95% of the moves the play would hand off shall be labelled handoff, and it shall find at least 80% of those labelled handoff. (A10)

## Out of scope
- Sequence enrollment, drafted messages, Slack or email alerts.
- Creating or editing Salesforce contacts, accounts or opportunities.
- Old-account churn alerts and replacement search.
- Finding missing LinkedIn URLs, or a scheduled fallback to the signal. No suitable action was found in Clay.
- Turning the kill switch on and adding the release trigger. That is a later, approved change.

## Assumptions
**Defaults nobody has confirmed**
- **Champion (Q1):** any contact with a role on a won Salesforce opportunity at the customer. Clay doesn't hold contact roles, so a person exports or syncs the list.
- **Line them up (Q2):** a Salesforce task, with no sequence and no draft.
- **Tell me (Q3):** every confirmed move in the results file, with no push notification.
- **Old AE (Q4):** owner of the most recent won deal; hold if they have left. If the new company already has an owner, the old AE still gets the task and it names that owner.
- **Customers (Q5):** only `Active Customer` = true. Two accounts have won deals (Northwind, Globex). The spec does not use them as a stand-in; approve that explicitly if you want it.
- **Roles (Q8):** manager or above, any function.
- **LinkedIn gaps (Q9):** left out and counted; 90% floor.
- **Cooldown (Q10):** 30 days per new company. A second champion arriving in that time is held, not dropped.
- **Salesforce records (Q11):** none created or edited apart from the task.
- **Signal (Q12):** a new one for this play.

**From the workspace**
- **ICP (Q6):** field service, 200–2,000 employees, North America, from the Clay Knowledge Hub (verified). The 3 companies on file are in financial services and software, so confirm the ICP.
- **Off-limits (Q7):** `suppression_check` returns customer, open opportunity, partner, competitor or none. Its schema was read; it has not been run.

**Inferred**
- North America means the United States, Canada and Mexico. The headcount limits are inclusive.
- Opted-out contacts are left off the champion list, because Clay has no opt-out field.

**Limits to accept or fix**
- `suppression_check` works by domain, and Audiences has no company LinkedIn field. Accounts sharing a LinkedIn page can't be matched, so the company-name check only partly covers this.
- Departed AEs are caught only if someone keeps the list current. A failed task is held as `task_failed`.
- Two moves to the same company processed at once could both pass the cooldown. Plan must process moves one at a time or raise this at Gate A.
- The signal's event format is unverified. If events carry no company domain, every move is held.
- Signal events can only be added as test data by a person, so A2–A10 need real events supplied before Verify.
- No credit cap is on file, so the contract has no cost assertion.
