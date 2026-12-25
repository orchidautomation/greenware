# Spec: inbound demo requests

## Goal
Every demo request reaches the right person at Acme within minutes, as one Salesforce Task with the details and the reason it went to them. Existing customers go to their CSM; everyone else goes to a sales owner, or to a named fallback owner when no owner can be found. **Success metric:** routing matches the correct owner on at least 95% of labeled past submissions, and 95% of requests are routed within 5 minutes.

## Scope
**Trigger:** one webhook POST per form submission, one run each.

**Inputs:** email, first name, last name and company name from the form; the company's record in Clay Audiences, looked up by work-email domain; the existing `suppression_check` function.

**Decisions, in order (first match wins):**

| # | Check | Result |
|---|---|---|
| 1 | Email missing, malformed or personal | Fallback owner |
| 2 | Company lookup errors | Fallback owner |
| 3 | `Active Customer` = true | CSM; fallback owner if the CSM is blank. Stops here |
| 4 | `suppression_check` errors or returns nothing usable | Fallback owner |
| 5 | Partner or competitor | No Task; reason recorded in the run output |
| 6 | `suppression_check` says customer, but `Active Customer` isn't true | Fallback owner, reason "customer status conflict" |
| 7 | Company not in Audiences | Fallback owner |
| 8 | Company matched | Open-opportunity owner, then account owner, then fallback owner |

Paid company enrichment runs only after check 6 and only when the Audiences record lacks the fit data. If it finds nothing, the fit note says "unknown" and routing continues.

**Destination:** one Salesforce Task per request that isn't off-limits. Fallback Tasks are marked "needs routing". The run output holds the route, reason and owner for every request, including the off-limits ones.

**No Audiences ledger:** the play writes nothing to Audiences, because many requests have no company record. The Task and the run output are the receipts.

## Acceptance criteria
1. When a submission's work-email domain matches a company with `Active Customer` = true, the workflow shall assign it to that company's CSM, or to the fallback owner if the CSM is blank, and shall never assign it to a sales owner. (A1)
2. When the matched company is not a customer and passes the checks, the workflow shall assign the open-opportunity owner, else the account owner, else the fallback owner. (A2)
3. If the email is missing, malformed or personal, the company isn't found, a check fails, or customer sources disagree, then the workflow shall assign the fallback owner, marked "needs routing" with the specific reason. (A3)
4. If the company is a partner or competitor and not an active customer, then the workflow shall create no Task and shall record the reason in the run output. (A4)
5. The workflow shall run the customer and suppression checks before any paid company enrichment, and shall not enrich customers, off-limits companies or requests whose check failed. (A5)
6. When a request is assigned, the workflow shall prepare exactly one Task with a non-empty owner ID, account ID and subject, plus the person's name, email, typed company, route, reason and fit note. (A6)
7. The workflow shall write nothing outside Clay except that one Salesforce Task, and shall create no Task during testing before Gate B. (A7)
8. The workflow shall note fit as "fits", "does not fit" or "unknown", and fit shall never change the route or owner. (A8)
9. When a submission arrives, the workflow shall have its route and Task details ready within 5 minutes for at least 95% of test runs. (A9)
10. Given past submissions labeled with their correct route and owner, when they run through the workflow, then at least 95% shall get that route and owner. (A10)

## Out of scope
- Territories, segments, round-robin and lead scoring.
- Creating or changing Salesforce leads, contacts, accounts, opportunities or owners.
- Email sequences, automatic replies, nurture, and Slack or email alerts.
- Finding a company from a personal email or a typed company name; no verified Clay action does this.
- Enriching the person beyond what the form sends.
- Filtering students, job seekers or do-not-contact people; no such list was found.
- Syncing Salesforce data into Audiences. A person sets this up before Build.

## Assumptions
**No question was answered by a person.** Q7 was answered by an agent from the workspace, and all the others are defaults. Approving Gate A accepts them.

| Source | What the spec assumes |
|---|---|
| Q1 default | `Active Customer` is the source of truth. Paused customers count; churned companies, trials and unflagged subsidiaries go to sales |
| Q2 default | The CSM is synced from the Salesforce Account into Audiences |
| Q3 default | Open-opportunity owner, then account owner, then fallback owner |
| Q4 default | One Salesforce Task is the only outside write |
| Q5 default | The form tool can post email, first name, last name and company name to a webhook |
| Q6 default | One sales manager is the fallback owner |
| Q7 agent | Salesforce is the CRM (inferred: it is the only connected app) |
| Q8 default | Fit is a note only, using field service, 200–2,000 employees, North America |
| Q9 default | Partners and competitors get no Task; a failed check goes to the fallback owner |
| Q10 default | The target is 5 minutes for 95% of submissions |
| Q11 default | Fewer than 100 submissions a week |
| Q12 default | No labeled past submissions exist today |

**Choices made in this spec, to confirm at Gate A:**
- An active customer that is also a partner or competitor goes to its CSM, because the customer check runs first.
- When `suppression_check` and `Active Customer` disagree, a person decides. If the function counts churned companies as customers, those requests go to the fallback owner, not straight to sales as Q1 says.
- If an open opportunity has no readable owner, the request goes to the account owner.
- The form tool sends a stable idempotency key (`X-Clay-Webhook-Idempotency-Key`) with each submission. Without it, a resend creates a second Task. No assertion tests this.
- The lookup returns one record per domain, so two accounts sharing a domain can't be compared.

**Needed from a person before Build:**
1. All customers and owned accounts in Audiences, with `Active Customer` filled. Today there are 3 companies and it is blank on all of them, so **no request would reach a CSM**.
2. Four company fields synced from Salesforce: CSM user ID, account owner user ID, open-opportunity owner user ID (blank when none is open) and Account ID. None was found in Audiences.
3. The fallback owner's name and Salesforce User ID.
4. The ID of an "Unmatched inbound" Salesforce Account. A Task requires an account, and unmatched requests have none.
5. A sample form submission.

**Needed for Verify:**
- `gold/routing_truth.jsonl`: at least 20 past submissions with email, name, company, correct route and correct owner ID. It doesn't exist, so A10 can't pass until it is supplied.
- Known test companies: a customer with a CSM, a customer without one, an open opportunity, an owned account with no opportunity, and a partner or competitor. The workspace has no customer or open-opportunity example today.

Research ran in a simulated Clay workspace, so Build must recheck how the actions and `suppression_check` behave in real Clay.
