# Breakdown

## Job
Every week, AEs get a short list of net-new accounts that look like the deals they just closed, with decision-makers attached, to approve or deny before any outreach.

## Trigger
Weekly schedule over the Audiences segment "closed-won in the last 45 days".

## Inputs
Closed-won accounts (domain, LinkedIn company id, industry, headcount, owner AE, close date). Join key: domain, then LinkedIn company id.

## Decisions
- Similar to a seed? (catalog similarity action; rule on cap per seed)
- Already a customer, open opp, partner or owned by another rep? (rule: suppression)
- Passes hard ICP filters? (rule)
- Fit score above threshold? (formula; AI only for business-model judgment)
- Which contacts match the buyer personas? (rule on structured title/seniority; AI only when titles need judgment)

## Outputs
Per seed: up to 25 candidates scored, qualified ones with up to 3 contacts and a review card.

## Destinations
- Audiences: candidate accounts with a shared status for pending AE review; the task carries the reviewing AE
- Rep task to the seed's AE (approve/deny)

## Unknowns
- U1: Which CRM field marks the owning AE for routing
- U2: Hard ICP filters (geo, headcount band)
- U3: Whether the competitor variant is wanted
- U4: Whether customer names may appear in copy

## Blueprint match
`lookalikes` (high): recurring, seeded from closed-won, routed to AEs for approval. Closest alternative: account scoring (B06), which ranks existing accounts rather than finding net-new ones.
