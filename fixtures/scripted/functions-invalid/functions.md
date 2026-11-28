# Acme: function shortlist

One custom function. Call it before any paid step.

## Use these
### suppression_check
- Id: `t_madeup123`
- Status: shared house function
- Does: Checks a company domain against customers and open opportunities.
- Inputs → outputs: Domain* → Status, Reason
- Use when: any play that touches net-new accounts, before enrichment.
- Not when: the account is already resolved to a CRM id with a status.
- Covers: customer suppression, open-opp suppression
- Cost: unknown

## Candidates
None.

## Don't use
None.

## Gaps
- Work email finding: no function; build a waterfall node.

## Sources
- `clay functions list` and `clay functions get <id>` (1 function), 2026-11-27
