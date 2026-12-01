# Closed-won lookalikes: for the CRM admin

```text
 Clay list: Closed-won last 45d (companies)        read, weekly
            │
            ▼
 companies ── writes ──▶ [GREENWARE] <play>: Status (text)
           ── writes ──▶ [GREENWARE] Play, Play Status, Play At,
                         Play Mode, Play Receipt (shared receipts)
            │
            ▼
 Clay list: [GREENWARE] <play>: qualified
            (Status = held:pending_ae_review)
```

## Objects and fields
Object: companies (Clay records; nothing in Salesforce or HubSpot).

| Field | Type | Why |
|---|---|---|
| `[GREENWARE] <play>: Status` | text | This play's review list and latest outcome |
| `[GREENWARE] Play` | text | Latest live play id |
| `[GREENWARE] Play Status` | text | Last-write receipt across plays |
| `[GREENWARE] Play At` | date | Cross-play cooldown |
| `[GREENWARE] Play Mode` | text | Mode of the latest production write |
| `[GREENWARE] Play Receipt` | text | Run id for the review card |

## Created vs updated
Greenware created `[GREENWARE] <play>: Status` and the list `[GREENWARE] <play>: qualified` at Gate A. The five `[GREENWARE] Play…` fields are shared by every Greenware play for this client: each run updates them, and the latest write wins. No records are created.

## Sync direction and frequency
One way, inside Clay: the workflow reads the closed-won list once a week and writes the fields above. Nothing is written to the CRM.

## Permissions needed
Read access to the closed-won list, and write access to the `[GREENWARE]` fields above, through Greenware's Clay login for this workspace.

## Pause or roll back
Pause or unpublish workflow `<workflow>` in Clay. Earlier versions: `gw clay --client <client> workflows snapshots list <workflow>`, then restore in Clay.

## Data retention
Field values stay on the records until the next run overwrites them. Run history stays in Clay.
