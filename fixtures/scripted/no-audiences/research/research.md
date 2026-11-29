# Research

## Client context
- Sells B2B software to mid-market (client CLAUDE.md). [verified]
- CRM: Salesforce; AEs own accounts via Account.OwnerId. [verified, client CLAUDE.md]

## Existing data
- Audiences has companies and deals synced from the CRM; closed-won deals have close dates and owners (`gw clay audiences list`). [verified in twin]

## Decision field profiles
- Audiences is unavailable. Deal dates and stages come from the supplied CSV; Clay distributions are unavailable, not zero.

## Activities and signals
- Not used; Audiences activities cannot be read on this plan.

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
