# Spec

## Goal
Each week, every AE whose deal closed in the last 45 days gets up to 10 approved-quality lookalike accounts with contacts to review. Success: ≥ 60% of surfaced accounts rated "would work" by AEs.

## Scope
Weekly segment schedule → similar companies → dedupe + suppression → hard ICP filters + fit → contacts → review card → Audiences pending_ae_review → rep task to the seed AE.

## Acceptance criteria
1. When a run starts, the workflow shall run suppression before any paid enrichment node. (A1)
2. When seeded from closed-won 46-135 days ago, the workflow shall rank ≥ 60% of the last-45-day closed-won (ICP-passing) in the top 20% of candidates. (A2)
3. The workflow shall surface zero existing customers or open opportunities. (A3)
4. The workflow shall not write to the CRM, enroll or send without an approval branch. (A4)

## Out of scope
Email finding and outreach (runs only after approval, planned as the re-entry trigger).

## Assumptions
- Q1, hard filters: US + Canada, 50-1000 employees, B2B software (default accepted).
- Q2, competitor variant off (default accepted).
