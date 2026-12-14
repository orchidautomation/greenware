# Research

## Client context
- Sells B2B software to mid-market (client CLAUDE.md). [verified]
- CRM: Salesforce; AEs own accounts via Account.OwnerId. [verified, client CLAUDE.md]

## Existing data
- Audiences has companies and deals synced from the CRM; closed-won deals have close dates and owners (`gw clay audiences list`). [verified in twin]

### Audience resolution: source (companies)
- target: all records · expected 3
- **chosen** 1. reuse Closed-won last 45d (audseg_closedwon45d) 3 (+0 vs expected)
- 2. new: new audience from the target cut · expected 3

## Decision field profiles
- Deal stage used to spot-check wins: `gw clay audiences fields list-values stage --entity-type deals` returned Closed Won (2) and Rejected (1) in the twin.
- Deal close date: `gw clay audiences fields list-values close_date --entity-type deals` returned 2026-11-25 (2) and 2026-11-26 (1) in the twin. Use the last-45-days window from the intake.

## Activities and signals
- Not used for closed-won lookalike sourcing.

## Workspace catalog
- Find similar companies action available (`gw clay workflows actions list`). [verified in twin]
- Custom function "suppression_check" exists (`gw clay functions list`). Reuse it. [verified in twin]

## Prior builds
- No existing workflow overlaps (`gw clay workflows list` returned none). [verified in twin]

## Corpus notes
- Suppression before any paid step (02-practitioner-patterns §6, rule 4).
- Rep tasks don't pause a run; approval needs a second trigger (03-workflow-blueprints B02, constraint).
- Conditionals need an isDefaultRoute edge (01-clay-workflows-mechanics, gotchas).

## Risks
- Second trigger in one workflow may not be enabled in this workspace; fall back to a second workflow (agree at Gate A).
- Fit threshold untested; backtest at Verify.
