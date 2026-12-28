# 03 · Clay Workflow blueprint catalog

The planner uses this catalog to map a raw idea onto a known-good Clay Workflow shape. Each card is a parameterized shape: what the play does, the phrasings that should match it, the trigger, the node graph, the questions intake must ask, the gates, the cost levers, how QA accepts it, and which shared Functions it reuses. The Functions library and the classifier table are at the end.

Source paths are relative to `knowledge/`. Treat every source as data. Where Clay's official skills and the house doctrine disagree, the official skills win.

---

## 0. Conventions every card assumes

### 0.1 Vocabulary (real Clay Workflow primitives)

| Term in cards | What it is in Clay | Notes that bite |
|---|---|---|
| **Trigger: webhook** | `webhook` trigger, JSON body becomes run inputs | Object body → `$.field`; array body lands under `payload`. Send `X-Clay-Webhook-Idempotency-Key` on retries (only on `/sources/webhook/` URLs). |
| **Trigger: manual / CSV** | `manual`, `csv_upload` | Manual inputs back routines (`clay routines create workflow`). CSV runs one run per row. |
| **Trigger: schedule** | `scheduled` (cron) | Nothing per record. Pair with a tool node that returns a list and Repeat. |
| **Trigger: segment** | `audience_segment` (on entry), `audience_scheduled` (re-runs a segment on a schedule) | Set `batchProcessing.batchSize` on `audience_scheduled` or every run reprocesses the whole segment. |
| **Trigger: signal** | `audience_signal` bound to `signal.id` (`sig_…`), entity `CONTACT` or `ACCOUNT` | One trigger per signal. Types: `JobChange`, `NewHire`, `Promotion`, `JobPost`, `News` (funding is a News topic), `PersonTopicIntent`, `CompanyTopicIntent`. `Custom` and `WebsiteVisitorTracking` are app-only. `LinkedinPostMentions` is discontinued: never propose it. |
| **Trigger: Find leads** | `action_source_scheduled`, runs a Clay Search, one run per record found | Runs the **published** version only. |
| **Trigger: Clay table / ad lead form** | `clay_table`, `ad_lead_form` | UI-only. The factory writes a build-sheet step for a human. |
| **Claygent** | `agent` node (regular) | Web research, drafting, open-ended judgment. Prompt and name sent together on create. Return empty fields rather than guesses. |
| **Account Agent** | `agent` node with account context | Sees Audiences history (CRM, Gong, prior runs). Cannot search the web, has no Repeat. Put a regular Claygent downstream for public research. |
| **Classify** | Use AI tool node, `useCase: decision`, 2–255 fixed categories | Route with a rules conditional on `$.result.categoryId`, guarded by `$.result.usedUncertain == false`. Never re-classify with a second AI step. |
| **Enrich (action)** | `tool` + `clay_action` | Never guess input names. Use `clay workflows actions schema`. |
| **Function (table)** | `tool` + `clay_function` (`tableId`) | Table functions are built in the UI, not the CLI. |
| **Function (workflow)** | `subworkflow_call` node (`subworkflowId`) | Supports Repeat with `item` mappings. |
| **Native waterfall** | `nodes insert` with `step.kind: "waterfall"` | Keep provider order. `waterfallConfig` is updated on its own. |
| **Conditional** | `conditional`, mode `rules` / `agentic` / `code` | First matching rule wins. **Always** wire an `isDefaultRoute` edge, or set `endRunOnNoMatch` (rules only). |
| **Code** | `code` node, Python standard library | No network, 1-second limit, no `zoneinfo`. Use it for scoring, dedupe keys, date math and shaping. |
| **Merge** | `merge` node | Coalesce branch outputs. Fall back to a code node if merge is not enabled. |
| **Delay** | `delay` node | **Max 45 days.** Supports `delayUntil` (next weekday/day-of-month) and a computed `delay` input. |
| **Repeat** | `listMode: true` + `listEntriesRef` on agent/code/tool/function/waterfall nodes | Map/reduce/collect are retired. Aggregate in the node after the Repeat node. |
| **Message** | `tool` with `message` (subject, body, `{{ai:id}}` text) | AI text sees only its inputs. Use a Claygent when the copy needs research. |
| **Rep task** | `tool` with `repTask` (`email` or `call`) | The run does not wait for it. A rerun creates a duplicate task. |
| **Write to Audiences** | `upsert-audiences-record` (`CONTACT`/`ACCOUNT`) | Do not add it to Audiences *export* workflows. For segment-triggered enrichment, look records up by `id`. |
| **Look up in Audiences** | `lookup-in-audiences` | No output schema, returns a list (`records[0]`), cannot create records. Returns 5 records unless `limit` says more (a fixed number, 50 at most). Never returns deals (01 §2.3a). |
| **Enroll in sequence** | `enroll-lead-in-sequence` | `campaignId` must be **static**, so you need one node per sequence. Needs an Audiences `entityId`. **Sends real email.** |
| **CRM / Slack / sequencer actions** | `clay_action` from the workspace catalog | Verify each with `gw clay workflows actions search "<capability>" --limit 10` before naming a provider. If no native action exists, fall back to a webhook out. |

### 0.2 House doctrine applied to every card

1. **Work at the company level first, then fan out to people.** Dedupe domains. Check them against CRM customers, open opportunities, partners and investors. Qualify on ICP, then find people only for qualified companies.
2. **Keys.** Resolve the domain first, then the LinkedIn company ID, and standardize on the LinkedIn company ID as the stable key. Person-based signals watch the LinkedIn URL, so a record without one is silently not monitored.
3. **Gates are fixed.** (a) Dedupe and suppression come before any paid step. (b) A QA gate comes before any send: name, title, company, domain, LinkedIn ID and copy present, plus a copy lint, with a boolean `ready` set to true. (c) Get consent before any write or send outside Clay, before any publish, and before any test run that enrolls people.
4. **Score with points, not vibes.** Use numeric points per signal and tiers from quartiles: send / manual review / nurture / exclude. One signal is weak evidence. Three correlated signals justify outreach.
5. **Cheap models for volume, strong models for judgment.** Use code nodes for deterministic work, Classify for fixed labels, and a Claygent only where research or judgment is needed. Use BYO keys where the client holds them. Contact finding (Get Contacts / find people) is usually the main data-credit driver.
6. **Close the loop.** A card's “Write to Audiences” uses the five shared fields in `05-field-lessons.md` P1 for play bookkeeping, and the play's own `[GREENWARE] <play-id>: Status` field for any held or review state a saved audience reads (every play overwrites the shared fields, so no audience may filter on them). The cards' business attributes are outputs, not instructions to create columns: map to verified existing business fields when needed, or send the detail to a run output or approved CRM/Slack destination. Declare every necessary new field in `prereqs.json`. Never store drafts, loss records, payload previews or probe data in record fields.
7. **Sample before scale.** Run one record and read what it cost, then test about 10, before any run over 100 records. Ask before spending 10% or more of the balance.

### 0.3 Universal contract assertions (QA checks these on every graph)

- Every conditional has a default route or `endRunOnNoMatch`.
- Every Classify route is guarded by `usedUncertain`.
- No paid `clay_action`, waterfall or Claygent sits upstream of the suppression check on the same path. The exception is the minimum needed to resolve a key.
- Every send or enroll node, and every CRM write that creates records, has the QA gate upstream on every path.
- Every enroll node's `campaignId` resolves through `dynamic-fields` (active, workflow-fed sequence).
- Each trigger has exactly one outgoing edge.
- Runs started from webhooks carry an idempotency key.
- A production ledger records the play id, composite status, timestamp, mode and run receipt in the shared fields; tests do not overwrite them.
- A test run on real records shows the full path (`clay workflows runs get`) before hand-off.

---

## B01 · Inbound lead enrichment and routing

**Job:** Turn a form fill or signup into a resolved, scored, owned lead in under 5 minutes. Give every lead a next step, including the disqualified ones.

**Raw-idea phrasings:** "route demo requests", "speed to lead", "enrich form fills and assign to reps", "inbound qualification", "score inbound and send to Salesforce", "Typeform/HubSpot form → right AE", "handle signups with Gmail addresses", "MQL routing", "round robin inbound".

**Trigger and source:** `webhook` (Clay's recommended default for inbound) from the form, website, warehouse or CRM workflow. The fallback is `audience_segment` on a "new inbound" segment. The payload needs at least an email, and ideally name, company and form answers. The sender must post an object and send an idempotency key.

**Node graph**
1. Trigger: webhook.
2. Code: normalize the email and domain, flag personal-domain addresses, parse the form answers into fields.
3. Conditional (rules): personal email? Yes → F10 `person_resolve` (name + company → LinkedIn → work email). No → continue.
4. Function F01 `resolve_company` (domain → LinkedIn company ID and firmographics, filling gaps only).
5. Function F02 `crm_account_match` (existing account, owner, customer or open-opp status).
6. Conditional (rules): existing customer or open opp → *owner branch*: CRM update plus a Slack/rep task to the incumbent owner. Stop. No sequence.
7. Function F03 `suppression_check` (DNC, competitor, student/job-seeker, restricted country).
8. Function F04 `icp_fit_score` plus F05 `persona_classify`.
9. Code: tier from fit × form intent (demo request > pricing contact > content download).
10. Conditional (rules): T1 / T2 / DQ (plus optional language or segment branches).
11. T1: F11 `route_owner` → CRM upsert with owner keyed on record ID → Slack alert or rep task (`call`, due the same day) → optional Message → F12 `qa_send_gate` → Enroll.
12. T2: F12 → Enroll in the marketing/SDR sequence.
13. DQ: CRM tag plus a self-serve or recorded-demo nurture. Never send silence.
14. Stamp the shared ledger; keep the full routing decision and owner in the run output or assigned CRM task.

```mermaid
flowchart LR
  T[Webhook: form fill] --> N[Code: normalize + flags]
  N --> P{Personal email?}
  P -- yes --> PR[F10 person_resolve]
  P -- no --> RC[F01 resolve_company]
  PR --> RC
  RC --> CM[F02 crm_account_match]
  CM --> EX{Customer or open opp?}
  EX -- yes --> OWN[CRM update + alert owner] --> W[Write to Audiences]
  EX -- default --> SUP[F03 suppression_check]
  SUP --> SC[F04 fit + F05 persona + Code tier]
  SC --> TR{Tier}
  TR -- T1 --> RO[F11 route_owner] --> CRM1[CRM upsert owner] --> AL[Slack / rep task] --> QA1[F12 QA gate] --> E1[Enroll T1 sequence] --> W
  TR -- T2 --> QA2[F12 QA gate] --> E2[Enroll T2 sequence] --> W
  TR -- default DQ --> DQ[CRM tag + self-serve nurture] --> W
```

**Intake questions:** Form tool and payload sample. CRM and connected account. Is there an existing scoring model (use it) or not (build one in a code node)? Tier thresholds. Routing rule order (existing owner → territory/segment → weighted round-robin). Rep roster with capacity weights and Clay user IDs. Tier 1 notification channel (Slack, CRM task or email). Sequencer (Clay or external). DQ handling (nurture, CRM tag or both). SLA target. Language or market branches. Should Clay ever create new CRM records?

**Gates:** Owner and customer checks run before any sequence. Suppression runs before the persona/fit enrichment that costs credits. QA gate before enroll. Consent before the first live CRM write and the first enroll.

**Cost drivers and levers:** Person/company enrichment and any Claygent research. Fill gaps only (conditional on empty). Skip phone lookups except for T1. Several fills from one domain should reuse one company enrichment (Audiences lookup first). Use Classify, not Claygent, for persona.

**QA and acceptance:** p95 trigger-to-routed time under 5 minutes over 50 test fills. Routing matches the ops rule table on 50 historical leads at 100% for existing-owner cases and at least 95% overall. T1 precision is at least 60% (T1s that became SQLs in history). 100% of leads get a response path. Holdouts: 50 to 100 historical leads with their known outcome (SQL, DQ or owner), plus 10 personal-email cases.

**Functions:** F01, F02, F03, F04, F05, F10, F11, F12, F13.

**Sources:** `clay-official/agent-plugins/clay/skills/workflows-inbound-lead-routing/SKILL.md`; `web/clay-and-kiln/clay-com-guides-how-to-set-up-lead-routing.md`; `…/clay-com-blog-claygent-experiment-speed-to-lead.md`.

---

## B02 · Closed-won lookalikes

**Job:** On a schedule, take recent closed-won accounts, find similar companies (or the won account's competitors), filter them on ICP, surface decision-makers, and let the owning AE approve or deny before any outreach.

**Raw-idea phrasings:** "lookalikes off closed-won", "find more companies like our best customers", "clone our last 45 days of wins", "similar accounts to recent deals routed to AEs", "competitors of our customers", "expand from wins".

**Trigger and source:** `audience_scheduled` (weekly) over a segment of closed-won accounts within the last N days (default 45), with `batchProcessing` set. This requires CRM opportunities in Audiences, with close date and owner. The alternatives are a `manual` trigger fed by CSV or routine, or `scheduled` + CRM query action.

**Node graph**
1. Trigger: audience_scheduled over "Closed-won last 45d".
2. Tool: similarity search. Use Clay Search lookalikes (up to 15k seed companies, UI/Sculptor) or the catalog's `find-company-lookalikes-v2` action. Optionally add a Claygent "name this company's top 5 direct competitors" for the competitor variant. Verify both in the catalog.
3. Code: union, dedupe on domain, drop the seed and companies already surfaced (prior run receipts or approved CRM tasks).
4. Repeat over candidates → F01 `resolve_company` → F02 `crm_account_match` → F03 `suppression_check` (customers, open opps, other reps' owned accounts, partners).
5. Repeat → F04 `icp_fit_score`, with the client's hard filters (geography, headcount band, B2B software, etc.) done first in rules.
6. Conditional: fit ≥ threshold → continue. Default → stamp `<play>:skipped:below_fit` in the shared status field.
7. Repeat → F07 `find_contacts_by_persona` (buying committee, max 3 per account).
8. Code: assemble a review card (seed account, similarity reason, fit reasons, contacts).
9. Stamp the shared ledger with `<play>:held:pending_ae_review`; put the AE assignment and details in the review task.
10. Rep task (`email`) or Slack message to the seed's AE with an approve/deny instruction.
11. **Approval re-entry:** an `audience_segment` trigger on "Lookalike approved". This is a second trigger, in the same workflow if the workspace allows it, otherwise a second workflow with user agreement. It runs F08 `email_waterfall` → F13 `draft_message` ("you look like <seed>" angle, no customer names without permission) → F12 QA → Enroll or AE rep task.

```mermaid
flowchart LR
  T[Segment schedule: closed-won 45d] --> S[Tool: similar companies / Claygent competitors]
  S --> D[Code: union + dedupe]
  D --> R1[Repeat: F01 + F02 + F03]
  R1 --> R2[Repeat: hard filters + F04 fit]
  R2 --> F{"Fit at or above threshold?"}
  F -- default --> X[Write to Audiences: rejected + reason]
  F -- yes --> C[Repeat: F07 contacts by persona]
  C --> CARD[Code: review card]
  CARD --> WA[Write to Audiences: pending_ae_review]
  WA --> AE[Rep task / Slack to seed AE]
  T2[Segment trigger: approved] --> EW[F08 email waterfall] --> MSG[F13 draft] --> QA[F12 QA gate] --> EN[Enroll or AE task]
```

**Intake questions:** Lookback window (45 days by default). Which opportunity fields mark closed-won, and the minimum deal size. Similarity basis (industry, size, tech, business model) and competitor-variant on or off. Hard ICP filters. Exclusions (customer list, open opps, owned-account policy). Personas and the per-account cap. Who approves (the seed AE, or whoever owns the candidate territory)? Can the seed customer's name appear in copy?

**Gates:** Dedupe against Audiences and the CRM before fit scoring. Contacts only after fit passes. No email lookup or send before AE approval.

**Cost drivers and levers:** The similarity search fan-out (cap N per seed, for example 25). Contact finding. Email waterfall, deferred until approval. Claygent competitor naming only when the variant is on. Search filters are much cheaper than enrich-then-filter: Clay reports about 98% fewer credits for one precise search.

**QA and acceptance:** Run the full workflow on 5 historical closed-won seeds from the prior quarter. At least 60% of surfaced accounts are rated "would work" by the AE (blind review of 20). At least 3 of 10 known later-won accounts that resemble the seeds are recovered (backtest). Zero existing customers or open opps surface. Persona precision is at least 80% on 30 sampled contacts. Holdouts: seed list, later closed-won list, and a customer and open-opp export for the leak test.

**Functions:** F01, F02, F03, F04, F07, F08, F12, F13.

**Sources:** field notes from production builds; `web/clay-and-kiln/clay-com-blog-tam-sourcing-updates.md` (Lookalikes, Search); `…/clay-com-blog-how-clay-identifies-tier-1-accounts.md` (25 most similar closed-won); `clay-official/agent-plugins/clay/skills/workflows/SKILL.md`.

---

## B03 · Signal-based outbound (hiring, funding, new exec, tech change)

**Job:** Detect account-level buying events, stack them with fit and recency, and act only when the account crosses a heat threshold. The output is a drafted, owner-assigned touch, not a raw alert.

**Raw-idea phrasings:** "reach out when accounts are hiring SDRs", "funding-triggered outreach", "new VP Sales at target account", "signal stacking", "intent-based outbound", "accounts that just raised", "companies that installed/dropped <tech>", "why-now outbound".

**Trigger and source:** Two valid shapes. Ask which one, following `trigger-selection.md`.
- **Event-driven:** an `audience_signal` per signal (`JobPost`, `NewHire`, `News` with a funding topic, `CompanyTopicIntent`) on `ACCOUNT`. Use it when speed on a single strong signal matters.
- **Stacked (house default):** an `audience_scheduled` daily run over a segment built from a `signal_events` filter (rolling 30 days) intersected with ICP tier. Use it when "3 correlated signals" is the rule.

Tech-install changes have no built-in type. Use a `Custom` signal (app-only) or a scheduled re-check, with a code diff against the stored tech stack.

**Node graph**
1. Trigger (event or segment).
2. Look up in Audiences: the account with all recent signal events, tier, owner, `[GREENWARE] Play At`.
3. Code: stack score, counting distinct signal types in the window with recency decay and per-signal points. Add a cooldown check (`[GREENWARE] Play At` within 30 days → stop).
4. Conditional (rules): stack ≥ threshold AND fit tier ∈ {T1, T2}. Default → Write to Audiences (heat, reasons). End.
5. Code: map the signal to the target persona (JobPost "SDR" → VP Sales/RevOps; funding → CEO/CRO; new exec → that exec).
6. F07 `find_contacts_by_persona` → F03 `suppression_check` → F08 `email_waterfall`.
7. Claygent: "why now" research (job post text, funding amount and date, exec's prior company). Return empty fields when the evidence is missing.
8. F13 `draft_message`, using one signal, one message and one reason.
9. F12 QA gate.
10. Conditional by owner: owned account → Slack review channel or rep task with the draft attached. Unowned → enroll in the signal sequence.
11. Stamp the shared ledger. Record the signals used in the run output.

```mermaid
flowchart LR
  T[Signal event or daily heat segment] --> L[Look up in Audiences]
  L --> SS[Code: stack score + cooldown]
  SS --> H{"Heat at threshold and fit T1/T2?"}
  H -- default --> WQ[Write to Audiences: heat] 
  H -- yes --> PM[Code: signal to persona]
  PM --> FC[F07 contacts] --> SUP[F03 suppression] --> EW[F08 email]
  EW --> WN[Claygent: why-now facts] --> DR[F13 draft] --> QA[F12 QA gate]
  QA --> O{Owned account?}
  O -- yes --> RV[Slack review / rep task]
  O -- default --> EN[Enroll signal sequence]
  RV --> W[Write to Audiences: last_play]
  EN --> W
```

**Intake questions:** Which signals actually preceded the client's last 20 closed-won deals (map each signal to a play in one sentence before turning it on)? Signal weights and threshold. Window length (30 days by default). Persona per signal. Event-driven or stacked? Review step (Slack approval channel, or auto-enroll for unowned accounts)? Cooldown length. The watched audience and its size, which drives signal cost.

**Gates:** Cooldown and suppression come before contact finding. QA before send. Put the signal's exact create in `prereqs.json` `signals`, watching the play's own cut: once Gate A is approved, the engine creates it paused and records its `sig_…` id (a signal outside the plan is a person's `gw action <client>/<play> --confirm -- signals create …`). A person inspects it, then separately confirms `signals resume <triggerDefinitionId>` when ready to spend. Publish never activates it.

**Cost drivers and levers:** **Signal billing.** `JobPost`, `NewHire` and the intent types charge per record checked × cadence, so narrow the watched segment before slowing the cadence. `News` charges per result. Avoid duplicate signals on the same records. Contact finding happens only past the threshold. Claygent only for accounts past the threshold.

**QA and acceptance:** Backtest on the last 6 months. At least 50% of closed-won accounts would have crossed the threshold in the 90 days before the opp opened, and at most 10% of a random ICP sample crosses per month. That keeps the alert rate at "5–10 good leads, not 50 raw interactions." Persona precision is at least 80%. The why-now fact is verifiable in 100% of 20 sampled drafts. Holdouts: closed-won accounts with opp-created dates, and a random ICP control set.

**Functions:** F02, F03, F06, F07, F08, F12, F13.

**Sources:** `clay-official/agent-plugins/clay/skills/signals/SKILL.md`; `…/workflows/trigger-selection.md`; `web/clay-and-kiln/clay-com-guides-how-to-identify-buying-signals.md`; field notes (three correlated signals, rolling 30-day heat).

---

## B04 · Website visitor → outreach (web intent)

**Job:** Turn de-anonymized company visits into action. Alert the owner for known accounts, run a fit-gated persona outreach for unknown ICP accounts, and revive closed-lost accounts that come back.

**Raw-idea phrasings:** "who's visiting our pricing page", "de-anonymize site traffic", "website visitors to outbound", "alert AE when target account hits site", "RB2B/Warmly to Clay", "closed-lost accounts back on site", "competitor users on comparison page".

**Trigger and source:** Web Intent (`WebsiteVisitorTracking`) is **app-only**. The CLI cannot create or read it, so a human sets up the tracker and the signal in the app (consent-gated cookie setup). The workflow then triggers on `audience_scheduled` (daily) over a "web heat ≥ threshold, last 30d" segment, which is the house pattern. The alternative is a `webhook` from a third-party visitor tool. Visits are company-level only.

**Node graph**
1. Trigger: daily heat segment, or a webhook per visit.
2. Code: page-weighted behavior score (pricing +20, demo +15, case study +10, docs +5, careers −5; sessions and return visits), plus a per-account 30-day dedupe.
3. F02 `crm_account_match`.
4. Conditional (rules), first match wins:
   - **Customer** → CSM/AM Slack alert ("exploring feature X"). End.
   - **Closed-lost, 6–18 months** → Slack alert to the original rep with a Claygent summary of the pages and the loss reason (B15 fields). End.
   - **Owned prospect** → owner Slack alert with the page summary. End.
   - **Default (unknown)** → continue.
5. F01 `resolve_company` → F04 `icp_fit_score`. Conditional: fit ≥ threshold, else write and end.
6. F07 `find_contacts_by_persona` (the visitor is unknown, so target the persona) → F03 → F08.
7. Conditional: competitor tech detected AND a comparison/migration page was viewed → competitive message variant. Default → standard variant.
8. F13 draft. The copy must not say "I saw you on our site". Reference the topic instead. Then F12 QA → Enroll. Write to Audiences.

```mermaid
flowchart LR
  T[Daily web-heat segment / visitor webhook] --> B[Code: behavior score + 30d dedupe]
  B --> CM[F02 crm_account_match]
  CM --> K{Known?}
  K -- customer --> A1[Slack: CSM/AM]
  K -- closed-lost --> A2[Claygent page summary] --> A3[Slack: original rep]
  K -- owned prospect --> A4[Slack: owner]
  K -- default --> RC[F01 + F04 fit] --> FG{Fit?}
  FG -- default --> W0[Write to Audiences]
  FG -- yes --> FC[F07 + F03 + F08] --> V{Competitor + comparison page?}
  V -- yes --> M1[F13 competitive variant]
  V -- default --> M2[F13 standard variant]
  M1 --> QA[F12 QA gate] --> EN[Enroll] --> W[Write to Audiences]
  M2 --> QA
```

**Intake questions:** Is the tracker installed, and on which provider waterfall? Cookie consent behavior and EU coverage policy. Page weights and the intent pages that matter. Heat threshold and window. Known-account handling per status. Personas for unknown accounts. Can outreach mention the visit? (Default: no.)

**Gates:** Consent on tracking is client-owned and a prerequisite. Known-account branches never sequence. Fit gate before contact finding.

**Cost drivers and levers:** Web Intent charges per unique IP resolved per 30 days, across the provider waterfall. Contact finding for unknown accounts. Use the scheduled heat segment, not per-visit runs, to collapse repeat visits.

**QA and acceptance:** Over 2 weeks, at most 10 alerts per rep per week, with 70% or more of alerts rated "worth a look" by reps. At least 90% of a 20-account known-customer sample routes to the customer branch, not outreach. Zero visit references in sampled copy. Holdouts: a CRM export with status, and 2 weeks of raw visit logs.

**Functions:** F01, F02, F03, F04, F06, F07, F08, F12, F13.

**Sources:** `web/clay-and-kiln/clay-com-blog-web-intent.md`; `clay-official/agent-plugins/clay/skills/signals/SKILL.md` (WebsiteVisitorTracking app-only); field notes (signal noise).

---

## B05 · Champion and job-change tracking ("paid alumni")

**Job:** When a champion or senior user leaves a paying customer and lands at an ICP prospect, confirm the move, qualify the new account, draft honest persona-aware outreach, and put it in the owner's queue within days. Optionally, flag the churn risk at the old account.

**Raw-idea phrasings:** "track champions who change jobs", "follow our users to their new company", "job change alerts on customer contacts", "alumni play", "past buyers at new companies", "contact left — who replaced them" (the old-account branch).

**Trigger and source:** An `audience_signal` with `JobChange` on `CONTACT`, watching a "Champions" segment (closed-won contact roles, power users, NPS promoters; at least 2 signals each). Every watched record needs a valid LinkedIn URL. The default event filter is confidence ≥ 90. The historical lookback is a one-time 3 months. Detection runs daily, but outreach keys on the event **created date**, not the LinkedIn start month.

**Field-proven variant (a client build, 2026-11; see 05-field-lessons):** when the trigger is a *scheduled segment* of departed champions, not a `JobChange` signal, discovery (Enrich Person, then a Forager read for role start dates) runs first, and only about 1 in 20 people pass account suppression. Ship it with the hold/release pattern (05 P1): kill switch OFF, a HELD LIST audience, held rows released by a second trigger added at switch-ON. Suppress across every account sharing the new company's domain or LinkedIn (05 §11). Budget data plus action credits (~22 per person worst case).

**Node graph**
1. Trigger: JobChange event.
2. Code: sanity checks (new company ≠ old company; drop board, advisor and same-company promotion cases), plus a dedupe key of person + new company that keeps the latest.
3. F01 `resolve_company` on the new employer → F02 `crm_account_match`.
4. Conditional (rules): new account is a customer, enterprise tier (if it has its own motion), agency/VC/education, or excluded → Write to Audiences and end.
5. F04 `icp_fit_score`. Conditional on fit.
6. Classify persona (sales / ops / marketing / exec / unknown). Unknown → end.
7. Code: the usage tier from the old account (regular / product user / power user) decides what copy may claim.
8. F11 `route_owner`. Conditional: no owner or no booking link → end (skip, never guess).
9. Code: cooldowns (already in an active sequence, or the account was touched by this play in the last 30 days → end).
10. Claygent: lookalike use cases for the new account (what similar companies do with the product).
11. F13 draft, with copy rules per usage tier (never imply personal use for "regular"; never criticize either company; always close with a calendar link).
12. F12 QA → enroll in the owner's multi-step sequence, or create a rep task. CRM note on the account ("why this outreach").
13. Side branch (optional): old-account churn-risk flag to the CSM, with a replacement search (F07 on the old domain, excluding the departed title).

```mermaid
flowchart LR
  T[Signal: JobChange on Champions] --> S[Code: sanity + dedupe]
  S --> RC[F01 new company + F02 CRM]
  RC --> X{Excluded account type?}
  X -- yes --> W0[Write to Audiences: skipped + reason]
  X -- default --> FIT[F04 fit] --> P[Classify persona]
  P --> U[Code: usage tier] --> RO[F11 route_owner]
  RO --> CD{Owner + no cooldown?}
  CD -- default --> W0
  CD -- yes --> LA[Claygent: lookalike use cases] --> DR[F13 tiered copy] --> QA[F12 QA gate]
  QA --> EN[Enroll owner sequence / rep task] --> CRM[CRM note + Write to Audiences]
  S -. optional .-> OLD[Old account: CSM alert + F07 replacement]
```

**Intake questions:** Champion definition and the source fields. "Paid-prior" definition (invoiced vs trial). Seniority floor and excluded functions. Excluded new-account types. Should the workflow ever create CRM contacts? (Clay's own play never does.) Usage-tier source. Copy rules and what copy may claim about prior use. Sequence and owner logic. Cooldown length. Is the old-account churn branch wanted?

**Gates:** Dedupe and exclusions come before fit enrichment. Owner and cooldown checks come before drafting. QA before enroll. Consent before CRM notes and contact creation.

**Cost drivers and levers:** `JobChange` charges per record checked × cadence, so keep the champion segment tight (2-signal minimum) and drop rows without a LinkedIn URL. Claygent runs only after every check passes. Expect low volume: Clay sees about 1 enrollment per day for one persona.

**QA and acceptance:** Replay 60 days of job-change events (dry run, no enroll). Sanity/exclusion precision is at least 95% (manual check of 30 skipped and 30 passed). Zero duplicate person × account enrollments. 100% of drafts obey the usage-tier claim rule (lint and LLM-judge check). LinkedIn URL coverage on the champion segment is at least 90% before go-live. Holdouts: the champion list with usage tier, and 60 days of historical moves.

**Functions:** F01, F02, F04, F05, F07, F11, F12, F13.

**Sources:** `web/clay-and-kiln/clay-com-blog-how-we-turn-a-champions-departure-into-a-buying-signal.md`; `clay-official/agent-plugins/clay/skills/signals/SKILL.md` (JobChange, billing, confidence filter); `05-field-lessons.md` (field-proven variant).

---

## B06 · Account and lead scoring (fit × engagement → tier)

**Job:** Keep a fit score and an engagement score on every account (and on contacts at strong accounts), each with written reasons, combine them into a tier, write it back, and alert the owner when an account is promoted.

**Raw-idea phrasings:** "score our TAM", "ICP tiering", "lead scoring model", "prioritize accounts for reps", "tier 1/2/3", "fit and intent score", "potential contract value", "which accounts should sales work first", "territory assignment by score".

**Trigger and source:** `audience_scheduled` (weekly or monthly) over the TAM segment with `batchProcessing`. Add re-score entry points: an `audience_signal` for new signals and a webhook for inbound. This needs Audiences with CRM and first-party data (usage, events, web) joined on clean keys.

**Node graph**
1. Trigger: scheduled segment (or a re-score event).
2. Look up in Audiences: current fields, signals in the last 90 days, prior score.
3. Conditional: key firmographics empty? → enrich only the missing fields (F01). Default → skip.
4. Code: fit score 0–100 (thresholded points per criterion) plus `fit_reasons[]`.
5. Conditional (rules): fit in the borderline band (for example 40–60)? → Account Agent (or Claygent) adjudicates against the rubric and returns an adjustment of ±15 with a reason. Default → pass.
6. Code: engagement score 0–100 over a 90-day rolling window (form fills, events, product usage, web, email replies) plus `engagement_reasons[]`.
7. Code (optional): potential contract value = 90th-percentile ARR of the 25 most similar closed-won accounts (a precomputed lookup table passed in as input).
8. Code: quadrant tier (Work now / Nurture / Build committee / Skip), so each tier has one action.
9. Write to Audiences: fit, engagement, tier, PCV, reasons, `scored_at`, `prior_tier`.
10. Conditional: tier promoted to T1? → CRM update + owner Slack with reasons → optional B03-style contact fan-out. Default → end.

```mermaid
flowchart LR
  T[Scheduled TAM segment / re-score event] --> L[Look up in Audiences]
  L --> G{Firmographics missing?}
  G -- yes --> EN[F01 fill gaps] --> FS
  G -- default --> FS[Code: fit 0-100 + reasons]
  FS --> BL{Borderline fit?}
  BL -- yes --> AG[Account Agent: rubric adjudication] --> ES
  BL -- default --> ES[Code: engagement 90d + reasons]
  ES --> PCV[Code: PCV p90 of 25 similar wins] --> TI[Code: quadrant tier]
  TI --> W[Write to Audiences: scores + reasons]
  W --> PR{Promoted to T1?}
  PR -- yes --> CRM[CRM update + owner Slack]
  PR -- default --> E[End]
```

**Intake questions:** Fit criteria and weights (shadow the top AE first to learn what good looks like). Engagement sources and their windows. Thresholds per tier and the action for each quadrant. Should fit and engagement stay separate? (Yes, always.) Is PCV wanted, and which ARR field? Re-score cadence. Promotion alert channel. Where reps see the score (CRM fields).

**Gates:** No paid enrichment for fields already present. CRM writes only on a tier change, to avoid churning the CRM's history. Consent before the first CRM write.

**Cost drivers and levers:** Fill-gap enrichment and the borderline agent. Code nodes cost nothing per record. Restrict the agent to the borderline band. Batch processing on large segments. No Claygent on clear accept or reject cases.

**QA and acceptance:** At least 70% of the last 50 closed-won accounts score T1 on fit (score fit as of before the opp, or engagement leaks in). At most 15% of 50 closed-lost-for-fit or DQ accounts score T1. Agreement with AE labels is at least 80% on the 60-account gold set. The tier distribution is within ±10 points of the intended quartiles. 100% of scored records carry reasons. Holdouts: closed-won and lost with dates, the 60 labeled gold accounts, and a usage export.

**Functions:** F01, F04, F06, F11.

**Sources:** `web/clay-and-kiln/clay-com-blog-account-lead-scoring-model.md`; `…/clay-com-blog-how-clay-identifies-tier-1-accounts.md` (PCV from similar wins); `…/clay-com-blog-account-agents-workflows.md`.

---

## B07 · CRM hygiene and enrichment refresh (freshness loop)

**Job:** Maintain a self-draining queue of stale or incomplete CRM records. Normalize and dedupe them, verify volatile fields (employer, title), and write back only values that are newer *and* trusted, stamping the refresh date.

**Raw-idea phrasings:** "clean our CRM", "dedupe accounts", "enrich missing fields in HubSpot/Salesforce", "keep CRM data fresh", "stale contacts", "backfill domains/LinkedIn URLs", "who left their company", "refresh every 90 days".

**Trigger and source:** `audience_scheduled` (daily) with `batchProcessing` over a segment like "Last Enrichment Date older than window OR missing domain/LinkedIn". The segment is the work queue, and it drains as records are stamped (Clay's backfill shape). Use per-tier cadences: active-deal contacts monthly, general contacts quarterly, closed-lost or suppressed never. This needs CRM record IDs in Audiences.

**Node graph**
1. Trigger: scheduled stale/missing segment (by tier).
2. Code: normalize (lowercase domain, strip `www.`, title casing, E.164 phones), build dedupe keys, and keep snapshot copies of the original values.
3. Conditional: domain missing? → Claygent on company name + context with self-graded confidence, then a code check (brand token appears in the domain). Low confidence → `needs_review`.
4. F01 `resolve_company` (domain → LinkedIn company ID).
5. Code: duplicate detection on LinkedIn company ID or domain. Losers are tagged `duplicate_of=<id>`. **Segment, never delete.**
6. Contacts: Claygent "still at stored company in stored role?". It returns null rather than a guess.
7. Conditional (code): the overwrite gate. Overwrite only when the new value is newer and from a higher-trust source (rep-verified > high-confidence enrichment > monitor-flagged > stale source). Protected fields are never touched.
8. CRM update action keyed on the CRM record ID (never a create). In the same write, stamp `last_enriched_at`.
9. Write to Audiences: the same fields plus the stamp.
10. Conditional: moved contact? → hand off to B05 (if a champion) or to the replacement search on the old account (F07 excluding the old title).

```mermaid
flowchart LR
  T[Scheduled segment: stale or missing keys] --> N[Code: normalize + snapshot + keys]
  N --> DM{Domain missing?}
  DM -- yes --> CG[Claygent: find domain + confidence] --> CK[Code: brand-in-domain check] --> RC
  DM -- default --> RC[F01 resolve_company]
  RC --> DD[Code: dedupe tag, never delete]
  DD --> SV[Claygent: still at company?]
  SV --> OG{Code: newer AND trusted?}
  OG -- yes --> UP[CRM update by record ID + stamp date]
  OG -- default --> SK[Skip field, log]
  UP --> W[Write to Audiences]
  SK --> W
  W --> MV{Contact moved?}
  MV -- yes --> HO[Hand off: B05 / replacement search]
  MV -- default --> E[End]
```

**Intake questions:** CRM, objects in scope, and record ID fields. Required join keys. The protected field list (rep-maintained). The source trust hierarchy. Refresh windows per tier. The dedupe winner rule (most complete, oldest, or has an opp). The duplicate handling convention (tag or merge queue). Is Clay allowed to update owners? (Default: no.) Restricted countries.

**Gates:** Snapshot before any change. Overwrite gate before every CRM write. No record creation. A dry-run diff report on 50 records before the first live write, and consent.

**Cost drivers and levers:** Claygent verification (run it only on fast-decay fields and high tiers). Per-field cadence: firmographics rarely change. A missing stamp means records never leave the queue and get re-enriched on every run.

**QA and acceptance:** Domain coverage at least 90% and LinkedIn URL coverage at least 80% after the backfill. Overwrite precision at least 98% on 50 human-checked diffs (no correct value replaced by a worse one). Duplicate detection recall at least 90% on a seeded set of 30 known duplicate pairs. Zero writes to protected fields. Queue size falls week over week. Holdouts: a CRM snapshot, seeded duplicate pairs, and 50 contacts with known current employer.

**Functions:** F01, F02, F07, F17.

**Sources:** `web/clay-and-kiln/clay-com-guides-how-to-keep-crm-data-fresh.md`; `clay-official/agent-plugins/clay/skills/workflows/audiences.md` (backfill shape); field notes (join keys, segment don't delete, domain-first).

---

## B08 · Reply handling and re-routing

**Job:** Classify every outbound reply and route it. Interested → owner. Not now → snooze (90 days by default) and re-sequence with the prospect's own words. Wrong person or left the company → find the right person on the same domain and open with the referral. Unsubscribe → suppress everywhere.

**Raw-idea phrasings:** "handle replies automatically", "reply classification", "not now — follow up in 3 months", "wrong person → find the right one", "they left the company, who replaced them", "OOO handling", "future reach out", "turn referrals into leads", "sync replies to CRM".

**Trigger and source:** A `webhook` from the sequencer's reply event (sequencer reply webhooks, or Clay Sequencer events; verify which surface the workspace exposes). The payload needs the reply text, thread, lead email, campaign ID and lead record ID. Use the sequencer's event ID as the idempotency key.

**Node graph**
1. Trigger: reply webhook.
2. Code: strip the quoted thread and signature, HTML → text, detect auto-replies by header or keyword.
3. Classify (fixed categories): `interested`, `not_now_dated`, `not_now_undated`, `wrong_person_referral`, `wrong_person_no_referral`, `left_company`, `ooo`, `unsubscribe`, `objection`, `bounce_or_auto`.
4. Conditional (rules on `categoryId`, guarded by `usedUncertain`): uncertain → rep task for human triage.
5. Branches:
   - **interested / objection** → CRM update (status, stop sequence) + owner Slack or rep task with the thread.
   - **not_now** → Claygent/code extracts the date (the stated date, otherwise today + 90 days). Write `snooze_until`, `original_reply_html` and status to Audiences and the CRM. Re-sequencing comes from a **separate `audience_scheduled` daily entry point** over "snooze_until ≤ today". A delay node caps at 45 days and dies on edits.
   - **wrong_person_referral** → code/Claygent extracts the named person → F10 resolve → F08 email.
   - **wrong_person_no_referral / left_company** → F07 `find_contacts_by_persona` on the same domain, excluding the original title and person → F08. `left_company` also adds the departed contact to the B05 watch.
   - **ooo** → parse the return date → delay until return + 2 days if within 45 days, otherwise the snooze path.
   - **unsubscribe** → suppression list + CRM do-not-contact. End.
6. Referral branches → F13 draft ("{former contact} pointed me your way" / "I was previously in touch with …") → F12 QA → Enroll in the referral sequence.
7. Record the reply category in the run output and use the shared status and timestamp on the record.

```mermaid
flowchart LR
  T[Webhook: reply event] --> C[Code: clean thread]
  C --> K[Classify reply]
  K --> R{Route on categoryId}
  R -- uncertain/default --> H[Rep task: triage]
  R -- interested --> I[CRM update + owner alert]
  R -- not now --> D[Extract date, default +90d] --> SN[Write snooze_until + reply]
  R -- wrong person --> WP[Extract referral or F07 same domain, exclude title]
  R -- left company --> LC[F07 same domain + add to B05 watch]
  R -- ooo --> OO[Delay to return date, max 45d]
  R -- unsubscribe --> U[Suppress + CRM DNC]
  WP --> EW[F08 email] --> DR[F13 referral opener] --> QA[F12 QA] --> EN[Enroll referral sequence]
  LC --> EW
  T2["Daily segment: snooze_until reached"] --> RS["F13 checking-back-in copy + original reply"] --> QA2[F12 QA] --> EN2[Enroll re-sequence]
```

**Intake questions:** Sequencer and its reply webhook format. Category list and owner per category. Default snooze length (90 days). Is the original reply allowed in the re-sequence? Referral sequence copy. The title exclusion rule for re-finds. Unsubscribe propagation targets. Should interested replies auto-book or only alert? CRM fields for reply status.

**Gates:** The unsubscribe branch runs no enrichment. Re-finds go through suppression and QA. Never auto-reply to `interested` without human review. Consent before the first live enroll.

**Cost drivers and levers:** Classify on every reply (cheap). Contact finding and email waterfalls only on the wrong-person and left-company branches. Use a code date parser before the Claygent date extraction.

**QA and acceptance:** Classify accuracy at least 90% on 200 labeled historical replies, with zero unsubscribes misrouted (the critical class). Re-find persona precision at least 80% on 30 cases. Snoozed records re-sequence within 1 day of `snooze_until` (simulate with backdated records). Verkada reports a 33% reply rate on the "future reach out" pattern, which is a useful baseline to beat. Holdouts: 200 to 500 labeled replies from the client's sequencer.

**Functions:** F03, F07, F08, F10, F12, F13, F14.

**Sources:** `web/clay-and-kiln/clay-com-blog-how-first-party-signals-become-your-gtm-moat.md` (future reach out, no longer at company); `clay-official/agent-plugins/clay/skills/workflows/SKILL.md` (delay limit, Classify routing); Michel Lieben, "AI Reply Manager" (LinkedIn), https://www.linkedin.com/posts/michel-lieben_we-built-13-n8n-workflows-with-claude-code-activity-7467890732146749440-JNtW.

---

## B09 · TAM build via Search → Audiences

**Job:** Turn an ICP definition into a living, scored account universe in Audiences that refreshes as new companies match, fanning out to contacts only for top tiers.

**Raw-idea phrasings:** "build our TAM", "market map", "total addressable market", "find all companies that…", "ICP list", "account universe for territory planning", "source accounts continuously", "list of companies in <geo> with <n> engineers".

**Trigger and source:** A Find leads trigger (`action_source_scheduled`) running a Clay Search that combines company, people and job criteria. Alternatively, save the search as an Audience and use `audience_segment` on entry. Run small first (200–500 records), then raise the limit.

**Node graph**
1. Trigger: Find leads (one run per company).
2. Code: normalize the domain and build the key.
3. Look up in Audiences / F02 `crm_account_match`: skip existing customers, keep a `crm_status` tag.
4. Code: hard ICP rules on the search fields (no paid data).
5. Conditional: passes hard rules → continue. Default → Write to Audiences (`tam_excluded`, reason).
6. Conditional: missing a fit-critical field (for example department headcount)? → targeted enrichment. Default → skip.
7. Classify: segment (for example SMB / Mid / Enterprise, or a vertical bucket), using Clay industry mapping where it applies.
8. F04 `icp_fit_score` → code tier.
9. Write to Audiences (`ACCOUNT`): segment, fit, tier, reasons, `sourced_by=tam_v1`.
10. Conditional: T1? → F07 contacts (cap 3) → Write to Audiences (`CONTACT`). The email waterfall is deferred to activation plays.

```mermaid
flowchart LR
  T[Find leads: Clay Search] --> N[Code: normalize key]
  N --> CM[F02 / Audiences lookup]
  CM --> HR[Code: hard ICP rules]
  HR --> P{Pass?}
  P -- default --> WX[Write to Audiences: excluded + reason]
  P -- yes --> GAP{Fit field missing?}
  GAP -- yes --> EN[Targeted enrichment] --> SEG
  GAP -- default --> SEG[Classify segment]
  SEG --> FIT[F04 fit + tier] --> WA[Write to Audiences: ACCOUNT]
  WA --> T1{T1?}
  T1 -- yes --> FC[F07 contacts] --> WC[Write to Audiences: CONTACT]
  T1 -- default --> E[End]
```

**Intake questions:** ICP stated in terms of pain (who feels it daily, who owns budget, who is looking now). Best 20 vs worst 20 customers. Geographies and segments. Hard exclusions. The search criteria as one query. Target volume. Refresh cadence. Fan-out policy (which tiers get contacts and how many). Territory fields. What already exists in the CRM?

**Gates:** Dedupe against the CRM and Audiences before any paid enrichment. Contacts only for T1. The run limit is set explicitly, never inferred from an estimate.

**Cost drivers and levers:** Search results and per-company fill-gap enrichment. Push filters into the search: one precise query costs about 98% less than enrich-then-filter. Defer emails to activation.

**QA and acceptance:** At least 90% of current customers that fit the stated ICP appear in the search results (a recall test against the customer list). Precision at least 80% "real ICP" on a blind 50-account review. Dedupe: zero duplicate domains in Audiences. Every account has a tier and reasons. Holdouts: the customer list and the 60-account gold set.

**Functions:** F01, F02, F04, F05, F07.

**Sources:** `web/clay-and-kiln/clay-com-blog-tam-sourcing-updates.md`; `clay-official/agent-plugins/clay/skills/searches/SKILL.md`; `…/workflows/industry-mapping.md`.

---

## B10 · ABM orchestration and ad audience sync

**Job:** Keep tier-1 account and buying-committee audiences in the ad platforms, matched (Enhanced Match hashed emails) and with live exclusions. Coordinate ads with direct touches (mailer, SDR sequence) so the channels reinforce each other.

**Raw-idea phrasings:** "sync tier 1 to LinkedIn ads", "ad exclusion lists from CRM", "retarget high-intent accounts", "improve Meta match rate", "hashed emails", "ABM campaign", "surround sound", "direct mail + ads + SDR follow-up", "custom audiences".

**Trigger and source:**
- (a) `audience_segment` on entry to the "ABM T1 committee" segment, for match enrichment.
- (b) The ad sync itself is a **separate Clay surface** (`clay ad-syncs`) on a segment, not a workflow node. One sync per segment. Company syncs go to LinkedIn only. Google needs consent flags. Table-based syncs are deprecated.
- (c) An optional `webhook` from the mailer or shipping partner for campaign status.

**Node graph (match and orchestration workflow)**
1. Trigger: segment entry (committee contact).
2. Conditional (rules): `hashed_email_1..3` all empty? Yes → continue. Otherwise end (no re-charge).
3. Tool: Enhanced Match (`ads-smart-match`), with LinkedIn URL + work email, tier "Good" or "Best" (the client chooses).
4. Write to Audiences (`CONTACT`): `hashed_email_1..3` ← `emails[0..2]`.
5. Webhook-trigger path: a status webhook (shipped / delivered) → Write to Audiences `abm_status`. On "shipped", the contact enters the ads segment. On "delivered" → F12 QA → Enroll in the SDR follow-up sequence and create a rep task (`call`) with the delivery-context talk track.
6. Exclusion segment (customers, open opps, partners, recent inbound) synced daily as an exclusion audience. Configure it with `ad-syncs`, not with nodes.

```mermaid
flowchart LR
  T[Segment entry: ABM T1 committee] --> G{Hashed emails empty?}
  G -- default --> E[End]
  G -- yes --> EM[Enhanced Match] --> W[Write to Audiences: hashed_email_1-3]
  W -. segment membership .-> AS[(Ad sync: LinkedIn / Meta, recurring)]
  EXS[(Exclusion segment: customers, opps, partners)] -. ad sync .-> AS
  T2[Webhook: mailer status] --> ST[Write to Audiences: abm_status]
  ST --> DL{Delivered?}
  DL -- yes --> QA[F12 QA] --> EN[Enroll SDR follow-up] --> RT[Rep task: call with talk track]
  DL -- default --> E2[End]
```

**Intake questions:** The tier definition feeding the segment (B06). Committee personas per account. Ad platforms and connected ad accounts. Match tier (Good or Best). Exclusion definitions. Refresh cadence (recurring sync). Google consent values. Is there a direct-mail partner and its webhook? Address-confidence policy. Follow-up sequence and owner.

**Gates:** Skip people who already have hashes before Enhanced Match. Address validation before shipping (a Claygent office-location check). QA before enroll. Consent before creating or starting a sync, since starting a sync spends credits and pushes data outside Clay.

**Cost drivers and levers:** Enhanced Match charges on every run (hence the skip). Results are not cached, so always write them back. "Best" costs more than "Good". Contact finding for committees. Keep the ABM list small: Clay narrowed hundreds of thousands of accounts to 300.

**QA and acceptance:** Match rate on the synced segment of at least 60% (Clay saw Meta move from about 30% to over 70% with enrichment). Exclusion freshness: any customer or opp created more than 48 hours ago is absent from the targeting audiences (zero leaks in a 20-record spot check). Follow-up enrollments within 1 day of delivery for 100% of delivered records. Holdouts: the customer and opp export, and a delivered-status sample.

**Functions:** F03, F06, F07, F12, F15.

**Sources:** `clay-official/agent-plugins/clay/skills/workflows-enhanced-match/SKILL.md`; `…/ad-syncs/SKILL.md`; `web/clay-and-kiln/clay-com-blog-how-clay-runs-abm-campaigns.md`.

---

## B11 · Meeting prep and account research brief

**Job:** Before every booked meeting, assemble a one-screen brief for the owner: who is attending, account history (CRM, calls, prior plays), fresh public facts, stakeholders, likely objections and suggested questions. Deliver it at a fixed lead time.

**Raw-idea phrasings:** "meeting prep", "pre-call brief", "account brief before demos", "research every booked meeting", "brief the AE the morning of", "who am I meeting with", "account summary in Slack before calls".

**Trigger and source:** A `webhook` from the booking or calendar tool at booking time (attendee emails, meeting time, owner). Then a computed **delay** (the `delay` input from upstream = meeting start − now − lead time, in minutes, capped at 45 days) so the facts are fresh. The alternative is `audience_scheduled` daily at 07:00 over "meetings today" when meeting dates live in Audiences or the CRM.

**Node graph**
1. Trigger: booking webhook.
2. Code: parse attendees, drop internal domains, compute `delay_minutes`.
3. Delay node (computed duration).
4. Code/conditional: was the meeting cancelled? (Re-check via a CRM lookup action if one is available.) Cancelled → end.
5. F01 + F02: resolve the account and pull CRM context (stage, opps, owner, last activities).
6. Repeat over attendees: F10 `person_resolve` (title, tenure, prior companies) + F05 persona.
7. Account Agent: synthesize history from Audiences (Gong takeaways, prior plays, loss reasons).
8. Claygent (web): news, hiring and funding from the last 90 days, plus product launches. Every fact must carry a source URL.
9. F15 `account_brief`: assemble a fixed template (TL;DR, attendees, history, why now, risks, 3 questions).
10. Slack message to the owner, or a CRM note on the meeting. Write the brief to Audiences (`last_brief_at`).

```mermaid
flowchart LR
  T[Webhook: meeting booked] --> P[Code: attendees + delay minutes]
  P --> D[Delay: until T minus lead time]
  D --> CX{Still scheduled?}
  CX -- default --> E[End]
  CX -- yes --> AC[F01 + F02 account context]
  AC --> AT[Repeat: F10 + F05 per attendee]
  AT --> AA[Account Agent: history]
  AA --> WR[Claygent: last-90-day facts + URLs]
  WR --> BR[F15 brief template]
  BR --> OUT[Slack owner / CRM note] --> W[Write to Audiences]
```

**Intake questions:** Booking tool and webhook. Meeting types in scope (first meetings only, or all). Lead time (for example 2 hours, or 07:00 the same day). Delivery channel. Brief template sections the AEs actually read. Sources the agent may use (Gong, CRM notes). Internal domains to drop. Who gets briefs (owner only, or the AE plus the SE).

**Gates:** Internal-only meetings and cancellations exit before any research. No outside writes except the brief note (consent once at setup).

**Cost drivers and levers:** Two agent calls per meeting. Person resolution per attendee (cap at 5). Low volume, high value. Use a Classify persona instead of a Claygent.

**QA and acceptance:** AE usefulness at least 4 out of 5 on 15 briefs. 100% of web facts link to a source and fall within 90 days. Zero factual errors on 15 checked briefs. At least 95% of briefs delivered on time (within ±10 minutes of the target). Holdouts: 15 past meetings with known attendees and the AE's own notes.

**Functions:** F01, F02, F05, F10, F15.

**Sources:** `web/clay-and-kiln/clay-com-blog-account-research-agents.md`; `clay-official/agent-plugins/clay/skills/workflows/SKILL.md` (computed delay); `…/workflows/account-agents.md`.

---

## B12 · Competitor social-engager listening

**Job:** Watch the LinkedIn posts of competitors (and category influencers), pull the people who engage with them, keep only ICP personas at ICP accounts that are not customers, and run relevant outreach that is not creepy.

**Raw-idea phrasings:** "people engaging with competitor posts", "scrape commenters on <competitor>'s LinkedIn", "post engagers to outbound", "who liked <influencer>'s post", "Trigify to Clay", "warm outbound from social engagement".

**Trigger and source:** Clay's `LinkedinPostMentions` signal is discontinued, so the source has to be external. Use either a `scheduled` daily trigger plus a scraper action from the catalog (an Apify-style actor or a provider action; verify), returning engagers for a list of post URLs or profiles, or a `webhook` from an engagement tool that posts engager events. ToS and compliance risk rests with the client; record their acceptance at intake.

**Node graph**
1. Trigger: schedule (or a webhook per engager).
2. Tool: fetch engagers for the watched posts (a list output).
3. Code: dedupe on profile URL, drop already-seen people (keep a seen list in Audiences), and drop own employees, competitor employees and known agencies.
4. Repeat: F05 `persona_classify` on headline/title (Classify, cheap).
5. Code: keep target personas only.
6. Repeat: F10 `person_resolve` → F01 company → F02 CRM match → F03 suppression (customers, open opps).
7. Repeat: F04 fit. Keep the fit tier.
8. Repeat: F08 email waterfall (or a LinkedIn channel via the catalog's LinkedIn outreach action).
9. Repeat: F13 draft. Reference the topic of the post, never "I saw you liked X's post". Then F12 QA.
10. Enroll in the engager sequence (one node per sequence, after Repeat). Write to Audiences (`source=competitor_engager`, `post_url`).

```mermaid
flowchart LR
  T[Daily schedule / engager webhook] --> F[Tool: fetch engagers]
  F --> D[Code: dedupe + drop employees/competitors/seen]
  D --> PC[Repeat: F05 persona Classify] --> K[Code: keep target personas]
  K --> RS[Repeat: F10 + F01 + F02 + F03]
  RS --> FT[Repeat: F04 fit] --> EW[Repeat: F08 email]
  EW --> DR[Repeat: F13 topic-based draft + F12 QA]
  DR --> EN[Enroll engager sequence] --> W[Write to Audiences: source + post]
```

**Intake questions:** Competitors and influencers to watch, and their post or profile URLs. Engagement types (comment > reaction). Scraper or provider and who holds the key (BYO). Target personas. Exclusions (competitor employees, partners). Channel (email, LinkedIn or both) and daily volume caps. Copy angle per competitor. Compliance sign-off.

**Gates:** Persona and dedupe filters come before any paid resolution. Suppression before email. QA before send. Daily throttle.

**Cost drivers and levers:** Scraper runs (BYO key). Person resolution (most engagers fail the persona filter, so filter first using only the headline). Email waterfall only for fit-passing records.

**QA and acceptance:** Persona precision at least 85% on 50 kept engagers. Zero competitor employees or customers in the outbound set. Kept-to-raw ratio monitored (expect under 15%). Reply rate tracked against the client's cold baseline. Holdouts: one week of raw engagers labeled by hand, plus customer and competitor employee lists.

**Functions:** F01, F02, F03, F04, F05, F08, F10, F12, F13.

**Sources:** `clay-official/agent-plugins/clay/skills/signals/SKILL.md` (LinkedinPostMentions discontinued); `web/clay-and-kiln/clay-com-changelog-pull-in-data-from-any-actor-with-apify.md`; LinkedIn: Alex Vacca post-engager workflow, https://www.linkedin.com/posts/alex-vacca_turn-the-people-engaging-with-your-linkedin-activity-7474761091772944384-V2Vx; Megha Sharma engager pipelines, https://www.linkedin.com/posts/meghanify_old-playbook-20192024-post-content-go-activity-7453366771346018304-5ubU.

---

## B13 · Multi-campaign outbound from one workflow

**Job:** Take one broad list, verify and enrich it once, sort each prospect into exactly one of N campaign buckets (vertical buckets plus catch-alls), and enroll each bucket into its own sequence with copy written for that segment.

**Raw-idea phrasings:** "one list, many campaigns", "segment into buckets and send different sequences", "route by industry to different campaigns", "6 campaigns from one table", "vertical-specific messaging", "catch-all campaign".

**Trigger and source:** `csv_upload` (refill by uploading new CSVs, which runs one run per row), `audience_segment`, or Find leads. Each record needs a name and email, or a name and domain.

**Node graph**
1. Trigger: CSV row, segment entry or search result.
2. F02 + F03: CRM and suppression first (cheap), plus a cross-campaign cooldown.
3. F08 `email_waterfall` (fill only if missing) with verification. Conditional: deliverable → continue. Default → end.
4. F01 `resolve_company` (description, industry, headcount).
5. Classify: B2B or B2C. Rules conditional: B2C → end.
6. Classify: bucket (vertical A / B / C), using the industry mapping first.
7. Conditional (rules), first match wins: vertical A, B, C → their branches. Otherwise headcount under 10 → "micro" branch. Otherwise competitor or replaceable tech detected (a code check on the tech stack) → "displacement" branch. Default → "catch-all".
8. Per branch: Message node with that bucket's template (catch-all gets a Claygent-researched opener).
9. Per branch: F12 QA → **Enroll node per sequence** (`campaignId` is static, so there are N enroll nodes).
10. Merge → stamp the shared ledger; keep campaign and routing details in the run output.

```mermaid
flowchart LR
  T[CSV row / segment / Find leads] --> S[F02 + F03 + cooldown]
  S --> EW[F08 email + verify] --> V{Deliverable?}
  V -- default --> E[End]
  V -- yes --> RC[F01 company] --> BB[Classify B2B/B2C]
  BB --> B2{B2B?}
  B2 -- default --> E
  B2 -- yes --> BK[Classify bucket] --> R{Route}
  R -- vertical A --> MA[Message A] --> QA1[QA] --> EA[Enroll seq A]
  R -- vertical B --> MB[Message B] --> QA2[QA] --> EB[Enroll seq B]
  R -- "micro, under 10 staff" --> MM[Message micro] --> QA3[QA] --> EM[Enroll seq micro]
  R -- displacement --> MD[Message displacement] --> QA4[QA] --> ED[Enroll seq displacement]
  R -- default --> CG[Claygent opener] --> QA5[QA] --> EC[Enroll catch-all]
  EA & EB & EM & ED & EC --> W[Write to Audiences: campaign]
```

**Intake questions:** Bucket definitions and their priority order. Sequences per bucket (they must be active and workflow-fed). Copy per bucket. Catch-all policy. Cooldown across campaigns. Email verification and catch-all policy. Volume caps per sequence and mailbox capacity.

**Gates:** Suppression and cooldown before the email waterfall. Verification before classification spend. QA before each enroll. `lead_in_cooldown` and `provider_rejected` are treated as terminal, not retried.

**Cost drivers and levers:** The email waterfall is the biggest cost. Company enrichment reuses Audiences. Classify is cheap. Use Claygent only in the catch-all branch.

**QA and acceptance:** Bucket accuracy at least 90% on 100 hand-labeled prospects. Zero prospects enrolled in two sequences. Bounce rate under 2% on the first 200 sends. Each branch is exercised in testing at least once. Holdouts: 100 labeled prospects and the bucket rulebook.

**Functions:** F01, F02, F03, F05, F08, F12, F13.

**Sources:** `web/clay-and-kiln/clay-com-blog-automate-6-cold-email-campaigns-in-a-single-clay-workflow.md`; `clay-official/agent-plugins/clay/skills/workflows-sequence-enrollment/SKILL.md` (static campaignId, failure codes); `…/workflows/csv-triggers.md`.

---

## B14 · Enrichment waterfall as a Function

**Job:** A reusable component, not a standalone play. It takes person or company corner pieces and returns a validated email (and optionally a phone) with the provider and status. Inside it: cheapest-first provider order, BYO keys, validation and catch-all policy. Every outbound blueprint calls it instead of re-implementing it.

**Raw-idea phrasings:** "find work emails", "email waterfall", "phone waterfall", "best coverage across providers", "use our own Apollo/Prospeo keys", "standardize enrichment across clients", "collapse 12 columns into one".

**Trigger and source:** Not triggered on its own. Callers invoke it as a `tool` + `clay_function` (table function) or a `subworkflow_call` (workflow function), with Repeat for lists. Build it in the UI (house rule: Functions cannot be created through the CLI). Inside a workflow you can also insert a native waterfall (`nodes insert`, `kind: waterfall`).

**Node graph (inside the function)**
1. Inputs: `full_name`, `domain`, `linkedin_url`, `existing_email`, `need_phone`, `region`.
2. Conditional: `existing_email` present and verified recently? → return it (skip path wired to the output).
3. Conditional: corner pieces present (name + domain, or a LinkedIn URL)? Default → return `status=missing_inputs`.
4. Native waterfall: providers ordered cheapest-first and by region, stopping on the first verified hit. BYO accounts are bound per provider (`appAccountId`, read back after save).
5. Tool: email verification. Code: apply the catch-all policy (conservative: "safe to send" only).
6. Conditional: `need_phone` AND seniority ≥ Director AND LinkedIn present → phone waterfall (region-aware). Default → skip.
7. Merge/code: outputs `email`, `email_status`, `email_provider`, `phone`, `phone_type`, `phone_provider`, `cost_hint`.

```mermaid
flowchart LR
  I[Inputs: name, domain, LinkedIn, existing email] --> X{Existing verified?}
  X -- yes --> O[Outputs]
  X -- default --> CP{Corner pieces?}
  CP -- default --> MI[status = missing_inputs] --> O
  CP -- yes --> WF[Native waterfall: cheapest first, BYO keys] --> VF[Verify + code catch-all policy]
  VF --> PH{Phone needed and senior?}
  PH -- yes --> PW[Phone waterfall by region] --> O
  PH -- default --> O
```

**Intake questions:** Provider accounts the client owns (BYO keys) versus Clay credits. Preferred order. Regions. Catch-all policy. Phone policy (who qualifies). Restricted countries (block inside the function, as HubSpot does). Re-verification window for existing emails.

**Gates:** Existing data short-circuits the waterfall. Corner-piece gate. The restricted-country block is embedded, so callers cannot bypass it.

**Cost drivers and levers:** Provider order and BYO keys. Phone lookups are the expensive step, so gate them on seniority. Re-verification windows prevent repeat spend. A function replaces about 12–13 waterfall columns and keeps tables under the roughly 85-column ceiling.

**QA and acceptance:** On a holdout of 200 contacts with known-good emails: found rate at least 85%, accuracy at least 97%, bounce under 2% on 100 live sends, and average credits per found email reported. Phone right-party rate at least 60% on a 50-contact sample (where used). Holdouts: 200 known-good contacts per major region.

**Functions:** This is F08 and F09.

**Sources:** `web/clay-and-kiln/clay-com-blog-functions.md`; `clay-official/agent-plugins/clay/skills/workflows/table-waterfalls.md`; `…/workflows/repeat-function-calls.md`; field notes (Functions, column ceiling, BYO keys).

---

## B15 · Closed-lost re-engagement

**Job:** Keep a durable, transcript-derived loss record on every closed-lost account (true loss reason, competitor, committee, product gap, timing). Re-engage when a timing condition fires: the gap shipped, a competitor's renewal window, a champion moved, a new funding round or a web revisit.

**Raw-idea phrasings:** "re-engage closed-lost", "why did we lose deals", "win/loss from Gong", "revive dead opps", "lost to competitor — reach out at renewal", "feature shipped, tell the people who wanted it".

**Trigger and source:** Two entry points.
- Analysis: `audience_segment` on entry to "closed-lost", which writes the loss record.
- Activation: `audience_scheduled` weekly over "closed-lost 3–18 months" (re-evaluates timing). Alternatively an `audience_signal` (News, JobChange) or a webhook from B04.

This needs call transcripts or notes in Audiences (via the Gong or CRM connection).

**Node graph**
1. Trigger (analysis): closed-lost entry → Account Agent extracts `true_loss_reason`, `competitor`, `committee`, `product_gaps[]`, `timing_signals[]` and `reengage_likelihood` from the transcripts, using exact prospect language. Keep the loss record in run outputs or the authorized CRM destination keyed by opportunity id. Audiences holds only the shared status and receipt.
2. Trigger (activation): weekly segment → read the loss record by opportunity id from the CRM or run history, then check new signals.
3. Code: timing match. Does any `product_gap` appear in the client's shipped-features list (an input)? Is a competitor renewal window within 60 days? Has there been funding or a champion move since the loss?
4. Conditional: a timing match AND no cooldown → continue. Default → end.
5. F11 owner (the original rep where still employed).
6. Claygent: draft re-engagement copy that cites the original context and the specific change.
7. F12 QA → rep task (email) for the original rep. No auto-send by default.
8. Stamp the shared ledger with the new outcome. Keep the trigger evidence in the run output.

```mermaid
flowchart LR
  T1[Segment entry: closed-lost] --> AA[Account Agent: transcript loss record] --> W1[Run output or authorized CRM loss record]
  T2[Weekly segment: lost 3-18 mo] --> L[Look up loss record + signals]
  L --> TM[Code: timing match]
  TM --> G{Match and no cooldown?}
  G -- default --> E[End]
  G -- yes --> RO[F11 original owner] --> CG[Claygent: context-aware draft]
  CG --> QA[F12 QA] --> RT[Rep task: email for original rep] --> W2[Write to Audiences: reengaged]
```

**Intake questions:** Transcript and notes sources. Loss-reason taxonomy. Shipped-features list and owner (product marketing). Competitor renewal data. Re-engagement window (3–18 months). Owner policy when the rep has left. Auto-send or rep review. CRM fields to write (the loss reason overwrite policy).

**Gates:** Consent for CRM loss-field overwrites (they are rep-entered today). Rep review before send. Cooldown.

**Cost drivers and levers:** The Account Agent runs once per lost deal, not per week. The weekly pass is code plus a lookup. The Claygent drafts only on a timing match.

**QA and acceptance:** Agent loss reason agrees with the AE's or manager's reading on at least 80% of 30 deals. Competitor extraction precision at least 90%. A timing-match backtest flags at least 50% of historically recovered deals in the 60 days before they reopened. Holdouts: 30 lost deals with manager-confirmed reasons, and any reopened-and-won deals.

**Functions:** F02, F11, F12, F13, F15.

**Sources:** `web/clay-and-kiln/clay-com-blog-how-clay-uses-clay-for-closed-lost-deals.md`; `…/clay-com-blog-account-agents-workflows.md`; `…/clay-com-blog-how-first-party-signals-become-your-gtm-moat.md` (stale lead reactivation).

---

## B16 · Product-usage PQL and expansion routing

**Job:** Watch first-party product signals (pacing, seats, activation milestones). Run automated nudges for low-ACV accounts, and promote high-potential accounts to a seller with the full usage story.

**Raw-idea phrasings:** "PQL routing", "product-qualified leads", "trial conversion", "usage spike → AE", "expansion signals", "churn risk from usage", "personal-email signups to work email", "hybrid PLG/SLG handoff".

**Trigger and source:** `audience_scheduled` daily over usage-threshold segments (data warehouse → Audiences), or a `webhook` from the product or warehouse on an event. This needs a usage table joined to accounts, plus ACV/PCV fields.

**Node graph**
1. Trigger: usage segment or event.
2. Code: classify the motion by ACV/PCV (pure PLG under the threshold / hybrid / SLG) and the signal type (pacing ≥ 80% two months running, seats added, milestone missed by day 2, personal-email signup).
3. Conditional: personal-email signup → F10 to recover the work email and company. Default → continue.
4. F02 CRM match (owner, opp status) + F04 fit.
5. Code: fraud and abuse sanity check (usage pattern looks like a real business).
6. Conditional (rules): PLG → Message node (nudge email or in-app via webhook out). Hybrid with a PCV gap ≥ threshold → F11 owner → Slack with the usage story + Enroll in the PQL sequence or a rep task. Churn risk → CSM task. Default → Write and end.
7. Stamp the shared status; keep the motion and explanation in the run output.

```mermaid
flowchart LR
  T[Usage segment / product event] --> M[Code: motion + signal type]
  M --> PE{Personal email signup?}
  PE -- yes --> PR[F10 person_resolve] --> CM
  PE -- default --> CM[F02 CRM + F04 fit]
  CM --> SA[Code: abuse sanity check]
  SA --> R{Route}
  R -- PLG --> NU[Message: nudge / webhook in-app]
  R -- hybrid PQL --> RO[F11 owner] --> SL[Slack usage story + enroll or rep task]
  R -- churn risk --> CS[CSM task]
  R -- default --> W[Write to Audiences]
  NU --> W
  SL --> W
  CS --> W
```

**Intake questions:** Usage events and thresholds. The ACV line where a seller pays for themselves. PCV source. Activation milestones. Abuse heuristics. In-app messaging endpoint. Owner rules for self-serve accounts. CSM routing.

**Gates:** The abuse check comes before any credit-granting or seller handoff. QA before the PQL enroll. Consent for in-app or outbound writes.

**Cost drivers and levers:** Mostly code and lookups. Enrichment only for personal-email recovery and missing fit fields.

**QA and acceptance:** PQL precision at least 40% (PQLs that reach an opp within 60 days, backtested). Nudge click-through tracked against a holdout group (10% control, no nudge). Zero abuse accounts promoted in a 20-case review. Holdouts: 6 months of usage with outcomes, and a control cohort.

**Functions:** F02, F04, F10, F11, F12.

**Sources:** `web/clay-and-kiln/clay-com-blog-how-clay-uses-clay-automated-growth-plays.md`; `…/clay-com-blog-how-clay-uses-clay-converting-trial-users-into-customers-with-automated-outreach.md`; `…/clay-com-blog-account-agents-workflows.md` (usage threshold before renewal).

---

## 17. Shared Functions library

Create these once per agency in the UI (house rule: the CLI cannot create Functions or tables). Share them across workspaces by link, version them, and specify each with input and output schemas so the Architect checks the catalog before designing anything new. A function belongs here only if it passes both tests: you would build it more than once, and only its inputs and outputs matter. "Kind" is a recommendation. Use a table function (`tool`/`clay_function`) for enrichment chains and waterfalls, and a workflow function (`subworkflow_call`) where branching or agents live inside.

| ID | Function | Input → Output | Kind | Used by |
|---|---|---|---|---|
| F01 | `resolve_company` | domain / company name / email / LinkedIn company URL → `domain`, `linkedin_company_id`, name, industry, headcount, HQ, `confidence` (Claygent fallback when the domain is missing, with a brand-in-domain check) | table fn | B01–B07, B09, B11–B13 |
| F02 | `crm_account_match` | domain or LinkedIn company ID → `crm_account_id`, `owner_id`, `status` (customer / open opp / partner / closed-lost / none), `last_activity_at` | table fn | B01–B05, B07, B09, B11–B13, B15, B16 |
| F03 | `suppression_check` | person + account keys → `suppress` (bool), `reason` (customer, open opp or DNC on any record with the same website (`09-same-company.md`), unsubscribed on any record with the same email (`08-opt-outs.md`), competitor or own employee, restricted country, in active sequence, cooldown) | workflow fn | B01–B05, B08, B10, B12, B13 |
| F04 | `icp_fit_score` | company record → `fit` 0–100, `tier`, `fit_reasons[]` (client rubric as code; optional borderline adjudication) | workflow fn | B01–B06, B09, B12, B16 |
| F05 | `persona_classify` | title, headline, function, seniority → `persona`, `is_decision_maker`, `uncertain` (Classify-based) | workflow fn | B01, B05, B09, B11–B13 |
| F06 | `engagement_score` | account ID (Audiences) → `engagement` 0–100 over a 90-day window, `signals_used[]`, `heat` (30-day stack count) | workflow fn | B03, B04, B06, B10 |
| F07 | `find_contacts_by_persona` | domain or LinkedIn company ID, persona list, `exclude_titles[]`, `exclude_people[]`, `max_n` → `people[]` (name, title, LinkedIn URL, persona) | table fn | B02–B05, B07–B10, B12 |
| F08 | `email_waterfall` | name, domain, LinkedIn URL, existing email → `email`, `email_status`, `provider` (cheapest first, BYO keys, catch-all policy, restricted-country block) | table fn | B01–B05, B08, B12–B14 |
| F09 | `phone_waterfall` | LinkedIn URL, name, domain, region → `phone`, `phone_type`, `provider` (seniority-gated) | table fn | B01 (T1), B10, B14 |
| F10 | `person_resolve` | email (work or personal) or name + company → LinkedIn URL, title, seniority, tenure, current company, work email | table fn | B01, B08, B11, B12, B16 |
| F11 | `route_owner` | account and lead fields + ruleset → `owner_id` (Clay user ID or CRM owner), `rule_matched`, `booking_link` (existing owner → territory/segment → weighted round-robin) | workflow fn | B01, B05, B06, B15, B16 |
| F12 | `qa_send_gate` | record + draft → `ready` (bool), `missing[]`, `lint_failures[]` (required name, title, company, domain, LinkedIn ID and copy; copy lint: no em dashes, no unresolved tokens, length bounds, banned claims) | workflow fn (code) | B01–B05, B08, B10, B12, B13, B15, B16 |
| F13 | `draft_message` | persona, signal or reason, account context, copy rules → `subject`, `body`, `angle` (one signal, one message, one reason) | workflow fn | B01–B05, B08, B12, B13, B15 |
| F14 | `reply_classify` | reply text and thread → `category`, `uncertain`, `snooze_until`, `referral_name`, `referral_email` | workflow fn | B08 |
| F15 | `account_brief` | account ID + attendees → brief markdown (TL;DR, people, history, why now, risks, questions, sources) | workflow fn | B10, B11, B15 |
| F17 | `crm_upsert_stamped` | CRM record ID + field map + trust levels → updated fields, skipped fields, `last_enriched_at` (overwrite gate built in, never creates) | workflow fn | B07 (and every CRM writeback) |

(There is no F16. Enhanced Match is a native action, `ads-smart-match`, not a function.)

---

## 18. Classifier: raw-idea keywords → blueprint

Match on the job first, then the keywords. The Folder column is the blueprint id Decompose writes in `breakdown.json` (`blueprints/<id>/blueprint.md`). When two blueprints tie, ask the listed disambiguation question (following Clay's `trigger-selection.md`: present the plausible sources as a choice and wait, do not pick one and ask "proceed?").

| Keywords and phrasings (any) | Blueprint | Folder | Disambiguate when |
|---|---|---|---|
| demo request, form fill, inbound, speed to lead, signup, Typeform, route to rep, MQL, round robin, personal Gmail signups | **B01** Inbound routing | `inbound-routing` | "Signups" with usage data → B16 |
| lookalike, similar to our best customers, clone wins, closed-won, last N days of wins, competitors of our customers | **B02** Closed-won lookalikes | `lookalikes` | Whole-market sourcing without seeds → B09 |
| hiring, job posting, funding, raised, new exec / new VP, intent, signal stacking, why now, tech install / uses <tool> | **B03** Signal-based outbound | `signal-outbound` | Hiring: open roles (`JobPost`) or joined (`NewHire`)? Tracked people moving → B05 |
| website visitors, pricing page, de-anonymize, RB2B / Warmly / web intent, site traffic | **B04** Website visitor | `web-intent` | Closed-lost revisits only → B15 |
| champion, job change, alumni, past users / buyers at new company, followed them, contact left | **B05** Champion tracking | `champion-tracking` | "Contact left, who replaced them" from replies → B08. From a CRM refresh → B07 |
| score, tier, prioritize, ICP score, fit and intent, PCV, territory, which accounts first | **B06** Scoring | `scoring` | Scoring inbound leads in real time → B01 (calls F04) |
| clean CRM, dedupe, stale, refresh, backfill, missing domains / LinkedIn, data decay, normalize | **B07** CRM hygiene | `crm-hygiene` | — |
| reply, replies, not now, follow up in N months, wrong person, OOO, unsubscribe, referral, left the company (in a reply) | **B08** Reply handling | `reply-handling` | — |
| TAM, total addressable market, market map, account universe, all companies that…, ICP list, source accounts | **B09** TAM build | `tam-build` | Seeded by winners → B02 |
| ads, LinkedIn / Meta audience, exclusion list, retargeting, match rate, hashed emails, ABM, direct mail, surround sound | **B10** ABM and ad sync | `abm-ad-sync` | — |
| meeting prep, pre-call, brief, account summary before calls, who am I meeting | **B11** Meeting prep | `meeting-prep` | Standing account research fields with no meeting → Account Research Agent in Audiences (not a workflow) |
| competitor's posts, engagers, commenters, likers, post reactions, social listening, Trigify, influencer audience | **B12** Social-engager listening | `social-engagers` | Brand mentions of us: no signal exists, so say so |
| multiple campaigns, buckets, segment the list, per-industry sequences, catch-all, one list many sequences | **B13** Multi-campaign | `multi-campaign` | — |
| find emails, phones, waterfall, coverage, BYO keys, Apollo / Prospeo keys, standardize enrichment | **B14** Waterfall function | `waterfall-function` | A full play → that play, calling F08/F09 |
| closed-lost, lost deals, win/loss, revive, re-engage, lost to competitor, feature shipped | **B15** Closed-lost | `closed-lost` | — |
| PQL, product usage, trial conversion, seats, pacing, expansion, churn risk, activation | **B16** PQL and expansion | `pql-expansion` | Usage plus a renewal date for existing customers → B16 with the CSM branch |

**Classifier rules of thumb:**
- **Event vs population vs schedule.** "When X happens" means an event trigger (signal or webhook). "Work through everyone who…" means a segment. "Every week" means a scheduled segment with `batchProcessing`. "And keep watching" means both: name both scopes.
- **Composite ideas decompose.** "Score our TAM and sync tier 1 to ads" is B09 → B06 → B10. Keep it in one workflow unless a capability forces a split (ad syncs are a separate surface; approval re-entry needs a second trigger).
- **Low confidence.** If no row matches with confidence, the decomposer writes the job, trigger, inputs, decisions, outputs and destinations from first principles. It flags the play as a candidate for a new card after it ships.
