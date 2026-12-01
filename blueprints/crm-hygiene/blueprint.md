# Blueprint: CRM hygiene and enrichment refresh (`crm-hygiene`)

**Job:** maintain a self-draining queue of stale or incomplete CRM records: normalize and dedupe them, verify volatile fields (employer, title), and write back only values that are newer *and* trusted, stamping the refresh date.

**Matches ideas like:** "clean CRM data", "clean our CRM", "dedupe accounts", "stale contacts", "refresh every 90 days", "keep CRM data fresh", "backfill domains and LinkedIn URLs", "missing domains / LinkedIn", "data decay", "normalize titles and phones", "enrich missing fields in HubSpot/Salesforce", "who left their company".

**Not this blueprint:** scoring or tiering accounts (`scoring`); following champions to their new company (`champion-tracking`).

## Trigger and source
- Default: `audience_scheduled` daily, with `batchProcessing`, over a segment like "last enrichment older than the window OR missing domain/LinkedIn". The segment is the work queue and drains as records are stamped (Clay's backfill shape). Per-tier cadences: active-deal contacts monthly, general contacts quarterly, closed-lost or suppressed never. Needs CRM record ids in Audiences.
- No-Audiences path: source `csv: CRM export of stale or incomplete records` (record id, domain, LinkedIn, title, employer, last-enriched date) on a `schedule:` cadence, or `webhook: payload` from a CRM report; suppression `list: suppression/protected-records` (records reps maintain by hand) and `list: suppression/restricted-countries`; output `export: deliverables/results.csv` as a before/after diff per field with source and trust level. The queue drains only when the CRM stamp is written back; until then, each run re-exports the same records.

## Node graph (reference)
1. Trigger: the scheduled stale/missing segment, by tier.
2. Code: normalize (lowercase domain, strip `www.`, title case, E.164 phones), build dedupe keys, snapshot the original values.
3. Conditional: domain missing → Claygent on company name + context with self-graded confidence, then a code brand-in-domain check; low confidence → `needs_review`. **Default route** → continue.
4. `resolve_company` (domain → LinkedIn company id).
5. Code: duplicate detection on LinkedIn company id or domain. Losers are tagged `duplicate_of=<record>`. **Segment, never delete.**
6. Contacts: Claygent "still at the stored company in the stored role?" Returns null rather than a guess.
7. Conditional (code): the overwrite gate. Overwrite only when the new value is newer and from a higher-trust source (rep-verified > high-confidence enrichment > monitor-flagged > stale source). Protected fields are never touched. **Default route** → skip the field and log it.
8. CRM update keyed on the CRM record id (never a create), stamping the last-enriched date in the same write.
9. Stamp the shared ledger.
10. Conditional: contact moved → hand off to `champion-tracking` (if a champion) or a replacement search on the old account; **default route** → end.

```mermaid
flowchart LR
  T[Scheduled segment: stale or missing keys] --> N[Code: normalize + snapshot + keys]
  N --> DM{Domain missing?}
  DM -- yes --> CG[Claygent: find domain + confidence] --> CK[Code: brand-in-domain check] --> RC
  DM -- default --> RC[resolve_company]
  RC --> DD[Code: dedupe tag, never delete]
  DD --> SV[Claygent: still at company?]
  SV --> OG{Newer AND trusted?}
  OG -- yes --> UP[CRM update by record id + stamp]
  OG -- default --> SK[Skip field, log]
  UP --> MV{Contact moved?}
  SK --> MV
  MV -- yes --> HO[Hand off: champion or replacement search]
  MV -- default --> E[End]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. CRM, objects in scope, and record id fields.
2. Required join keys.
3. Protected fields (rep-maintained).
4. Source trust hierarchy.
5. Refresh window per tier.
6. Dedupe winner rule (most complete, oldest, or has an opp) and the duplicate convention (tag or merge queue).
7. May Clay update owners? (Default: no.)
8. Restricted countries.

## Gates
- Snapshot before any change.
- The overwrite gate before every CRM write; no record creation, no deletion.
- A dry-run diff on 50 records before the first live write, and consent.

## Cost levers
- Run the Claygent verification only on fast-decaying fields and high tiers.
- Per-field cadence: firmographics rarely change.
- A missing stamp means records never leave the queue and get re-enriched every run; stamp in the same write.

## Contract (starting assertions)
- **A1 (deterministic):** zero CRM creates or deletes; every write is an update keyed on a record id and passes the overwrite gate.
- **A2 (deterministic):** zero writes to protected fields.
- **A3 (holdout):** overwrite precision at least 98% on 50 human-checked diffs (no correct value replaced by a worse one).
- **A4 (holdout):** duplicate detection recall at least 90% on a seeded set of 30 known duplicate pairs.
- **A5 (holdout):** after the backfill, domain coverage at least 90% and LinkedIn URL coverage at least 80%.

## Reusable functions
`resolve_company`, `crm_account_match`, `find_contacts_by_persona`, `crm_upsert_stamped`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B07).
