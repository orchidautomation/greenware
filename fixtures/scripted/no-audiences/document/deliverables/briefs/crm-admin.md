# Closed-won lookalikes: for the CRM admin

```text
 CRM export: closed-won accounts (CSV)        uploaded weekly
            │
            ▼
 Clay workflow: similar companies, suppression, fit
            │
            ▼
 One result row per account ──▶ deliverables/results.csv
```

## Objects and fields
None in the CRM or in Clay records: this workspace's Clay plan has no Audiences, so the workflow writes no fields. It reads a weekly CSV (domain, owner AE) and returns one result row per account: domain, status, fit, buyers, reviewing AE.

## Created vs updated
Nothing is created or updated in the CRM or in Clay records.

## Sync direction and frequency
One way, out of the CRM: someone exports closed-won accounts each week and uploads the CSV. Results come back as a CSV to import by hand.

## Permissions needed
Report export of closed-won opportunities (domain, owner) from the CRM.

## Pause or roll back
Pause or unpublish workflow `<workflow>` in Clay, or stop uploading the CSV.

## Data retention
Results stay in the exported CSV and in Clay's run history.
