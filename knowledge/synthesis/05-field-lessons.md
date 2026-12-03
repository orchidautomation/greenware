# 05 · Field lessons: Clay behavior learned on live builds

Read this before Spec and Plan. Each lesson cost a real build a full round-trip (replan → Gate A → Build → Verify) the first time. Design for these up front; don't rediscover them. Format: what happens → what to do. Source: first live play (B05 champion job change), 2026-11-27.

## Cost and budgets
1. **Every paid step costs data credits *and* action credits** (about 1 action per billed call). A run's worst case is data + action, not data alone (~13.9 data → ~22 total per person on an 8-step paid path). → State per-run and per-month bounds in both, and size batches from the total.
2. **Shared counters can't enforce a budget.** Concurrent runs in one batch read the same counter and overwrite each other. A "credit cap" node built on a read-then-write field fails Verify every time. → Bound spend by construction: batch size × schedule × worst-case cost per person. If that isn't enough, it's a Gate A decision, not a build fix.
3. **Pass rates through suppression are low on CRM-derived lists.** On champion job change, about 1 in 20 discovered people passed customer, open-opp and recent-ADR-activity checks. → Plan from a measured or conservative yield; expect weeks with zero output at small batches; don't promise end-to-end test evidence from a small sample.

## Triggers
4. **A batch-processing audience trigger takes each member once per pass**, then pauses. Rows a run holds are not picked up again by the same trigger. → Any "hold now, release later" design needs an explicit release path (a separate trigger on a held-rows audience, or a manual pass), decided at Gate A.
5. **Triggers that share one trigger node share one batch size** in the snapshot. Adding a second trigger silently changes the first one's batch. → Don't give two triggers different batch sizes on one node; publish one trigger first, and add the second in a later change.
6. **Only a live trigger can be paused.** A draft trigger can't be created "paused". → If a trigger must not run yet, leave it out of the publish.
7. **Builders may add a manual audience trigger** to load test rows; it can show as `live`. → Build deletes it before Gate B unless the plan wants it.

## Testing and approvals
8. **Test runs (`test-data run`, `nodes test`, `runs test`) can return `approval_required`** with an `aar_…` id. In Greenware, Verify never approves one: a person does (`gw test-data <client>/<play> run --approve <id>`, never `--always-allow`), and the run is priced against the play's hard credit ceiling. → Plan for the hold; Verify marks those assertions unverified until it is approved and Verify is retried.
9. **Test runs can write to real records.** Overwriting the latest status would release a production hold or reset a cooldown. → Emit the test ledger in the run output with mode `test`, without writing the live shared fields. Verify both the output and the unchanged record.
10. **Getting records deep into a funnel needs candidates that pass the early gates.** Free hints (name matches) pick poor candidates. → For end-to-end proof, plan a supervised first production batch with outbound OFF (held rows with payload previews) instead of burning test budget.

## Standard patterns (use these; don't reinvent them)
P1. **Hold now, release later.** Outbound plays ship with a kill switch that defaults OFF, and a supervised first batch proves the paid path. Design it like this from the first plan:
   - Every exit emits its receipt in the run output. For the latest production state on a record across plays, reuse five exact shared Audiences names per entity type (they never count against a play's field budget): `[GREENWARE] Play` (text: play id), `[GREENWARE] Play Status` (text: `<play>:<outcome>:<reason-code>`), `[GREENWARE] Play At` (date: when processed), `[GREENWARE] Play Mode` (text: `live`), and `[GREENWARE] Play Receipt` (text: run id). Put the play id in the value, not the field name. Use Play At for a cross-play cooldown. These are a last-write receipt: any other play of the client overwrites them, so never build a held, review or output audience on them. Hold the play's own state in its own status field, `[GREENWARE] <play-id>: Status` (text: `<outcome>:<reason-code>`), which counts as one field against the play's budget per entity type. Clay fields hold one value and `upsert-audiences-record` overwrites it, so a shared field cannot be merged per play.
   - Put draft subject/body, payload previews, probe data and loss records in the run output (`gw clay workflows runs query`, `analysis`, or `runs export`) or the authorized destination (CRM task or Slack). Follow Play Receipt to find the details.
   - A `[GREENWARE] champions-01: HELD LIST` audience for the switch-OFF release uses `field:[GREENWARE] champions-01: Status=held:kill_switch_off` in prereqs.json, on the play's own status field. This is exact equality for one reason; it does not match other holds. Declare the status field on that same entity type. If multiple reasons are released together, use an explicit filter AST with an OR over their full status values.
   - The play's own status field keeps another play's write from clearing this play's holds. It is still the latest value for that play, not a durable queue: for per-play dedupe history or a release queue, use an authorized destination keyed by play and record, or recorded run outputs. Never depend on a shared field retaining an older hold.
   - The idempotency gate treats `held/kill_switch_off` (and other retryable holds) as not final once the switch is ON.
   - Release runs through a **second trigger on the HELD LIST**, added at switch-ON time as a follow-up change, not in the first publish (lessons 4–6). Switching ON also resets the batch to fit the per-run cap.
P2. **Test mode vs production.** Prefer designs with nothing to flip at publish. If test runs must route differently (for example, to run output only), keep the mode in one constant node and list the flip in `golive.md`. Gate B shows each `golive.md` edit (from → to) beside the tested draft, and Publish applies them after Gate B, reading each value back. Verify and Audit test the draft as built; never ask Verify to test after the flip.

## Identity and suppression
11. **A resolver can return a stale or acquired account.** Example: a company's LinkedIn URL matched the account of a company it had acquired, which came back "Clear", while the company's own domain was an active customer with an open opp. → Suppress on the union of every account that shares the company's domain **or** company LinkedIn URL; hold when the matches disagree.
12. **House "is customer" logic may miss brands.** Example: a resolver computed customer flags for two acquired sub-brands but left them out of its status. → Check the client's customer definition (client standard `customer.definition`) separately, with golden records.
13. **Match email and company domains on the registrable domain**, using a multi-part public suffix list (co.uk, co.il, com.au, co.jp, com.br, …). `about.gitlab.com` must match `gitlab.com`, and `othercompany.co.il` must not match `acme.co.il`.
14. **Profiles keep old roles marked current.** "Same company" must compare the most recent current role by start date, not any current role.

## Workspace conventions
15. **Don't add read-back nodes after Clay actions.** A successful action is the receipt (factory rule, 2026-11-27). Verify checks written values while testing.
16. **Check which tenant a connection is on** before using it. Example: a Slack connection in the client's workspace was on the agency's Slack, not the client's. → Use `gw clay app-accounts list --filter type=<type>` and confirm the tenant in research.
