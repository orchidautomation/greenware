# Decisions needed at Gate A

1. **Who is watched (`champion.definition`, `identity.person_linkedin`).** Clay has no champion marker or LinkedIn URL, so the source filter covers only `Active Customer` and would also watch non-champions.
   **Recommendation:** don't approve this version. Load the champion list, then send the plan back to have the full filter written. The alternative is to watch everyone at customer accounts, which costs more signal checks and means rewording A1.

2. **Which accounts are customers (`crm.customer.flag`).** `Active Customer` is blank on all 3 companies, so the play would watch nobody.
   **Recommendation:** have the CRM owner fill it in. The alternative is to treat accounts with a won deal as customers (Northwind and Globex today), which could include churned ones and also means rewording A1.

3. **Same company name on a different domain (A3).** No Clay action in this workspace finds a company by name, so the plan compares against a stored list of account names and domains.
   **Recommendation:** accept the stored list and name someone to refresh it. New accounts are missed by this check until they do; the domain check still covers them.

4. **Two champions joining the same company at the same moment (A4).** Both could pass the 30-day cooldown, because signal runs can't be forced to go one at a time.
   **Recommendation:** accept it now, since the switch is off and no tasks are created. When you turn the switch on, release held moves one at a time.
