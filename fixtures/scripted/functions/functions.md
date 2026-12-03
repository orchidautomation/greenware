# Acme: function shortlist

One custom table function (call it before any paid step) and one workflow function for routing.

## Use these
### suppression_check
- Id: `t_suppress`
- Status: shared house function
- Does: Checks a company domain against customers and open opportunities.
- Inputs → outputs: Domain* → Status, Reason
- Use when: any play that touches net-new accounts, before enrichment.
- Not when: the account is already resolved to a CRM id with a status.
- Covers: customer suppression, open-opp suppression
- Cost: unknown

## Candidates
### route_to_owner
- Id: `wf_twinfn_route`
- Status: workflow function; no live play calls it yet
- Does: Finds the account owner for a company domain and says who should get the lead.
- Inputs → outputs: Domain* → Owner email, Owner name, Territory
- Use when: a play routes accounts or leads to their owner.
- Not when: the CRM record already carries an owner.
- Covers: owner routing
- Cost: unknown

## Don't use
None.

## Gaps
- Work email finding: no function; build a waterfall node.

## Sources
- `clay functions list` and `clay functions get <id>` (2 functions), 2026-11-27
