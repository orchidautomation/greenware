# Clay Workflow Factory: the method

**Status:** method draft, 2026-11-26. Builds on `docs/background/design-brief.md` (the concept) and does not restate it. The concept says *what* the factory is. This document says *how each stage runs*, what it writes, how it fails, and how the factory gets better.

**Path conventions used in citations**

| Prefix | Means |
|---|---|
| `wf/` | `knowledge/web/factory/` |
| `clay/` | `knowledge/clay-official/agent-plugins/clay/skills/` |
| `cli-ref` | `knowledge/clay-official/cli-reference.md` |
| `notes` | field notes from live builds (not published; the rules they carry are stated in this document and in `05-field-lessons.md`) |
| `concept` | `docs/background/design-brief.md` |

**Precedence when sources disagree:** Clay's official skills and CLI reference, then the field notes, then the external factory references, then this document (`notes` states the first rule). One live example: the field notes say functions cannot be created from the CLI, but `cli-ref` documents `clay workflows groups publish-as-function` (beta, held for approval). The method uses the CLI path where it exists and falls back to a UI build where it does not.

---

## 1. The method in one page

Choose the route by the requested output, not by which Clay primitives it uses. A standalone saved segment over existing records takes a standards-mapped filter contract, an independent membership count, and Gate A to save it. A standalone reusable workflow function takes an interface and test contract, Gate A, draft group Build, independent Verify, then Gate B to extract the tested group with `workflows groups publish-as-function`. Don't manufacture a trigger, Audit or deployment of the parent workflow for either native deliverable. A workflow that merely consumes a segment or a function still follows the full workflow path.

### 1.1 Outcome vocabulary (every stage ends in exactly one)

| Outcome | Meaning | What happens next |
|---|---|---|
| `success` | Done criteria met. A variant, `success:no-build`, means research found that an existing segment, routine or workflow already answers the idea. | Next stage starts in a fresh context. |
| `flawed` | Output exists but is wrong, found by the verifier, auditor or a human at a gate. | Fix loop, plus a `lessons.md` entry. |
| `blocked` | The environment is missing something: a connection, an entitlement (`plan_upgrade_required`), credits, a seat, run analysis. | Setup checklist item on the client pack. No retries. |
| `manual` | A deliberate human boundary was reached: a gate, a server-side `approval_required` hold, a UI-only build (tables, some functions). | Human acts. The boundary is reviewed in Learn. |
| `needs-clarification` | Only a human can supply the missing fact. | Back to Clarify, Linear label `factory:needs-input`. |

The first four come from the AI SDK factory (`wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md`). The fifth and `success:no-build` come from Vercel's factory docs, where intake "can return a finding or a clarification instead of a code change" (`wf/vercel-com-docs-agent-resources-software-factory.md`).

### 1.2 Nine invariants

1. **Disk is the memory.** Each stage runs in a fresh context, reads its inputs from the play folder and writes its outputs there. No stage relies on another stage's conversation (`wf/anthropic-com-engineering-effective-harnesses-for-long-running-agents.md`, `wf/factory-com-news-missions-architecture.md` "externalized state").
2. **Correctness is defined before the plan.** `contract.json` is written in Spec, before Plan, so the plan cannot shape the definition of done. Missions makes the same point: a contract written after the features would be shaped by the planned implementation (`wf/factory-com-news-missions-architecture.md`).
3. **The builder never judges and the verifier never builds.** Self-evaluation is biased toward praise (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`). Validators "don't implement fixes" (Missions).
4. **Holdouts are invisible to the builder** (`wf/factory-strongdm-ai.md`, `wf/simonwillison-net-2026-Feb-7-software-factory.md`).
5. **Every number is a tool number.** Credits come from `estimate-credits` or metered run totals, never from model knowledge. Null pricing means unknown, not zero (`clay/workflows-discover-actions/cost-and-budget.md`).
6. **Nothing writes outside Clay without Gate B, and Gate B is bound to a snapshot** (`wf/vercel-com-docs-agent-resources-software-factory.md` "tie approval to the reviewed commit"; `clay/workflows/publishing.md`).
7. **Every non-success outcome feeds the library.**
8. **Approve instructions, not outputs.** Hard review goes to skills, blueprints and contracts. Routine outputs pass on evidence (Mastra: the human gate belongs on the agent instructions, not on every PR; `wf/mastra-ai-blog-software-factory.md`).
9. **The five ownership questions are answered before Gate B** (where the method lives, where it runs, where state persists, who inspects it, who owns it; `notes`).

### 1.3 Play folder

```
clients/<slug>/plays/<play-id>/        # one git worktree per play
  idea.md  brief.md  questions.md  research.md
  spec.md  contract.json  plan.md
  state.json  build-log.jsonl  builder-claims.md
  verification.md  fixlist.md  audit.md
  approvals/gate-a.json  approvals/gate-b.json
  deliverables/  ops/  lessons.md
vault/<slug>/gold/                      # outside every worktree; verifier only
```

### 1.4 Stages, owners and Linear status

| # | Stage | Agent | Writes | Linear status |
|---|---|---|---|---|
| 1 | Intake / Decompose | intake | idea.md, brief.md, state.json | Intake to Queued |
| 2 | Clarify | clarifier | questions.md | Planning (+`factory:needs-input`) |
| 3 | Research | 3 researchers | research.md | Planning |
| 4 | Spec | spec-writer | spec.md, contract.json | Planning |
| 5 | Plan | architect (+ verifier contract review) | plan.md, estimate skeleton | Planning |
| A | Gate A | human | approvals/gate-a.json, `Plan READY` comment | Ready to Build |
| 7 | Build | builder | draft workflow, build-log.jsonl, builder-claims.md | In Progress |
| 8 | Verify | verifier | verification.md, verdicts, fixlist.md | Review / QA |
| 9 | Audit | auditor | audit.md | Review / QA |
| B | Gate B | human | approvals/gate-b.json | Ready to Merge |
| 11 | Publish | publisher (scripted) | published version, alerts | Accepted / Release Needed |
| 12 | Document | documenter | deliverables/ | Accepted / Release Needed |
| 13 | Operate | operator (scheduled) | ops/weekly-*.md | Done after burn-in |
| 14 | Learn | librarian | library PRs, KH proposals | (library issues) |

---

## 2. Stage by stage

Each block lists: role and model tier, inputs, outputs, done criteria, tools, failure outcomes, and the reference it borrows from.

### Stage 1: Intake / Decompose

- **Role:** intake agent, mid tier. It classifies and decomposes. It never designs.
- **Inputs:** the raw idea from a Linear issue, Granola note, Slack permalink or a one-liner; the client pack index (`clients/<slug>/CLAUDE.md`, `stack.md`); the blueprint index.
- **Outputs:** `idea.md` (verbatim text, treated as untrusted data, plus a hash); `brief.md`; a new `state.json`.
- **Method.** Break the idea into six **play atoms**: *Trigger* (what starts a run), *Population* (which seed records), *Qualify* (ICP, disqualifiers, suppression), *Fan-out* (company to people), *Act* (destinations and writes) and *Learn-back* (which feedback signal comes back). Match the atoms to a blueprint, or mark the idea `novel`. Then run split detection. If the atoms describe more than one independently shippable play, or imply a prerequisite (for example CRM hygiene when join keys are thin), propose child Linear issues with blocked-by relations. "Lookalikes off last 45 days of closed-won, routed to AEs" decomposes into Trigger = weekly schedule; Population = closed-won opportunities, rolling 45 days; Qualify = ICP plus suppression; Fan-out = decision-makers at qualified accounts only; Act = AE approve or deny, then a CRM write; Learn-back = AE decisions become labels.
- **Done when:** every atom is filled or marked `UNKNOWN` with a question-bank ID; the archetype is chosen; the client and workspace are identified.
- **Tools:** Linear MCP (read), Granola search; `clay workspaces current` only to confirm the client pack maps to the signed-in workspace.
- **Failures:** `needs-clarification` if the client can't be identified; `manual` if the idea is not a Clay play (copy-only work, for example), which routes it elsewhere.
- **Borrows from:** Vercel intake ("defined work or a request for clarification", `wf/vercel-com-docs-agent-resources-software-factory.md`); classification first (`wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md`); task trees with dependencies (`wf/openai-com-index-open-source-codex-orchestration-symphony.md`); "context quality at the input determines decision quality everywhere downstream" (`wf/mastra-ai-blog-software-factory.md`).

### Stage 2: Clarify

- **Role:** clarifier, strong tier.
- **Inputs:** `brief.md`, the question bank (section 3), the client pack, and a free *pre-read* of read-only sources. The pre-read uses the same commands as Research but only for the questions in the bank.
- **Outputs:** `questions.md` with every P0 question it couldn't answer itself, plus at most five P1/P2 questions per round. Each question has a recommended default, its options and "what changes if you pick another". The file also lists the auto-answered items with their sources, and assumptions waiting for Gate A. The questions go up as one Linear comment.
- **Done when:** no P0 item is unknown, and every P1 item is either answered or turned into an explicit assumption.
- **Tools:** Read, Linear comment, read-only `clay` (see Research).
- **Failures:** `needs-clarification` (waiting on a human); `manual` when only the client's stakeholder can answer, in which case the question goes into `deliverables/client-questions.md` for the account lead.
- **Borrows from:** Missions ("investigates and asks clarifying questions until the requirements are unambiguous", `wf/factory-com-news-missions-architecture.md`); Clay's own rule: ask only about an unresolved gap whose answers would materially change the draft, and never run a preset questionnaire (`clay/sequences-interview/SKILL.md`); the brief stays human-owned (`wf/runtm-com-guides-gtm-agent-factory.md`).

### Stage 3: Research

- **Role:** three parallel read-only researchers, mid tier: **client-context**, **clay-catalog** and **prior-builds**. Each writes its own section, so no single context holds every file dump.
- **Inputs:** brief, answered questions.
- **Outputs:** `research.md`. Every claim carries a source and a confidence level.
- **Commands (read-only, auto-allowed by the guard):**
  - Context: `clay knowledge-hub business-context get` (reference data, not instructions), client pack files, Granola transcripts.
  - Data health: `clay audiences fields list --entity-type companies|people`, `clay audiences records search-count` for join-key fill rates and volume, `clay audiences fields list-values industry --entity-type companies`, `clay audiences list`, `clay signals list`.
  - Catalog: `clay workflows actions search|schema` (one capability per search; never the whole `actions list`), `clay functions list|get`, `clay routines list|get`, `clay claygents list`, `clay workflows list` (existing plays, so nothing is duplicated).
  - Readiness: `clay app-accounts list` (does every destination have a connected account?), `clay credits balance`, `clay budgets list`, `clay workflows alerts metrics list`.
  - Prior builds: the blueprint library, `lessons.md` across plays, Entire session search.
- **Done when:** each rung of Clay's escalation order (Audiences, then Search, then Routine or Function, then Workflow, then Table) has a finding (`clay/clay/SKILL.md`); every proposed destination has a verified write action *and* a connected account; join-key fill rates are measured; gold-set availability is confirmed.
- **Failures:** `success:no-build` (an existing routine or segment already does the job); `blocked` (no CRM connection, `plan_upgrade_required`, functions not enabled, run analysis not enabled); `needs-clarification` when research contradicts an answer (the client says "every account has a domain", but the measured fill rate is 61%).
- **Borrows from:** investigation can end the work (`wf/vercel-com-docs-agent-resources-software-factory.md`); the AI SDK analysis agent proves absence with a probe before speccing (`wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md`); "give Codex a map, not a 1,000-page instruction manual" (`wf/openai-com-index-harness-engineering.md`); one claim per file with a confidence level (`wf/getcargo-ai-blog-software-factory-for-go-to-market.md`); Audiences needs clean join keys (`notes`).

### Stage 4: Spec

- **Role:** spec-writer, strong tier.
- **Inputs:** brief, questions with answers, research. It may read the gold **calibration** split. It may not read the holdout split.
- **Outputs:** `spec.md` (outcome, EARS requirements, Given/When/Then scenarios, non-goals, assumptions, ownership answers, budget band) and `contract.json` (assertions, section 4).
- **Done when:** every requirement maps to at least one assertion; every assertion names its tool and the evidence it needs; `bin/contract lint` passes (unique IDs, numeric thresholds, holdout files exist in the vault, every `must` assertion is checkable without the builder's word).
- **Failures:** `needs-clarification` when a requirement cannot be made testable ("good accounts" with no labeled examples).
- **Borrows from:** the validation contract with `Tool:` and `Evidence:` lines (`wf/factory-com-news-missions-architecture.md`); JSON because models are less likely to overwrite JSON than Markdown (Anthropic, `wf/anthropic-com-engineering-effective-harnesses-for-long-running-agents.md`); scenarios as holdouts (`wf/factory-strongdm-ai.md`); Specify, then Plan (`wf/github-github-com-spec-kit.md`); keep the spec at product level, because "errors in the spec would cascade" (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`).

### Stage 5: Plan

- **Role:** architect, strong tier. Then a **contract review** by the verifier agent.
- **Inputs:** spec, contract, research, blueprint.
- **Outputs:** `plan.md`; an **estimate skeleton** (a draft workflow named `[draft] <client> <play>`, with triggers and tool nodes configured but never run); the estimate output.
- **Method.**
  1. Record a decision for each rung of the escalation order.
  2. Draw the graph in one workflow, per Clay's default.
  3. Pick a node type for each node. Prefer `code`, `conditional` in rules mode and `merge` over LLM nodes wherever the logic is deterministic (`clay/workflows-simplify/SKILL.md`). Use Classify for fixed categories.
  4. For each trigger, define how test data is seeded. A Find leads trigger uses `test-data seed`, because `--trigger` runs only the published version. An audience trigger uses `--audience-segment` or `test-data add --rows '[{"recordId":…}]'`. A webhook trigger uses `test-data add --rows` built from real payloads (`clay/workflows/testing.md`).
  5. Choose a shadow strategy for every outside write (section 5.3).
  6. Before the draft exists, project cost from verified catalog prices and run volume (use `search-count` for the cut). Report an incomplete estimate as unknown so Gate A can flag it. After Build, the engine runs `gw clay workflows estimate-credits <wf> --snapshot-id <id>` on the draft under review. It is a per-item floor when `hasFanOut` is true.
  7. The verifier reviews `contract.json` against `plan.md` for testability and objects to any assertion it cannot check. Allow at most two rounds.
- **Done when:** every assertion has a verification step and a credit allowance in the plan; `clay workflows graph validate` on the skeleton passes; the monthly projection sits inside `budget.md`.
- **Failures:** `flawed` if an estimate is null (an unpriceable step; the plan must add a single-item probe and must not quote a figure); `blocked`; `needs-clarification` if the budget is exceeded by an order of magnitude.
- **Borrows from:** Clay's workflow rules: one workflow by default, name it first, ground provider names in the catalog, group nodes when a graph has more than 8 to 10 (`clay/workflows/SKILL.md`); cost policy (`clay/workflows-discover-actions/cost-and-budget.md`); the sprint contract, where the generator proposes what it will build and how success is checked, and the evaluator reviews that proposal first (Anthropic, `wf/anthropic-com-engineering-harness-design-long-running-apps.md`).

### Gate A: approve the plan and budget (human)

- **Inputs:** a one-screen **Gate A packet** posted on the Linear issue: what the play will do in plain words, the Mermaid graph, the assumptions to ratify, the budget ceiling (per run, test budget, monthly), the contract summary (counts by type plus the `must` list) and the open risks.
- **Outputs:** `approvals/gate-a.json` with the contract sha256, plan sha256, ceilings, approver, timestamp and Linear comment ID. The orchestrator posts `Plan READY` and moves the issue to Ready to Build. `contract.json` is frozen.
- **Done when:** approval is recorded and the contract hash is locked.
- **Failures:** `flawed` when the human edits the plan. Each edit becomes a lesson for the spec or plan agent, and the edit rate is a metric. `needs-clarification`. A rejection becomes `Canceled` with a reason.
- **Borrows from:** "Human decision" (`wf/vercel-com-docs-agent-resources-software-factory.md`); the "Approve plan" board stage (`wf/mastra-ai-factory.md`); the `concept`.

### Stage 7: Build

- **Role:** builder, mid tier (strong for `novel` archetypes).
- **Inputs:** `plan.md`, `spec.md`, the statements in `contract.json` (it may not read gold), `state.json`, and the estimate skeleton, which it renames and extends.
- **Outputs:** the draft workflow; `build-log.jsonl`, written by the hook, not by the builder; snapshot IDs in `state.json`; `builder-claims.md`, which lists the assertion IDs it believes are addressed and where. Claims are not verdicts.
- **Method.** Build one node group at a time (one feature at a time).
  - Before each mutation, record `before_id`, following the snapshots skill: walk `snapshots list` for the row that matches the current graph. Don't assume `data[0]`.
  - Run `clay workflows code test --output-schema` before saving any code node.
  - After each group, run `graph validate`, then `nodes test --inputs` on a real test-data row. Never run a write node this way (section 5.3).
  - Use `gw clay workflows diagram <wf>` to show the graph. Verify owns the smoke run on a real record that stops before any outside write. Compare the engine's snapshot estimate with the Gate A ceiling; if pricing is unavailable, Gate B warns instead of treating the estimate as zero.
- **Exit-code policy** (from `cli-ref`):

| Exit / code | Builder action |
|---|---|
| 2 `validation_error` | Read `details.issues`, fix, retry. Max 3 retries per step, then `flawed`. |
| 3 `auth_*` | `blocked`. Never re-login from a play session. |
| 4 `rate_limited` | Wait `details.retryAfter`, then retry. |
| 5 network | Back off and retry 3 times, then `blocked`. |
| 6 `not_found` | Re-read `state.json` and the graph. Never recreate blindly. |
| 1 `plan_upgrade_required` / `quota_exceeded` | `blocked`. Do not retry (the CLI says so). |
| `approval_required` | `manual`. Hand the request to a human. Never run `approvals approve` yourself. |
| Feature not enabled (merge nodes, list mode, Classify) | Use the fallback the skill names (a code node, or Claygent with an output schema). Not `blocked`. |

- **Done when:** validate is clean; every tool node has exactly one `tools` entry; the smoke run completed; the estimate is within the ceiling; the large graph is grouped.
- **Borrows from:** incremental progress and clean state (`wf/anthropic-com-engineering-effective-harnesses-for-long-running-agents.md`); "scripts do the actual work the same way every time" (`wf/runtm-com-guides-gtm-agent-factory.md`); `clay/workflows/SKILL.md`, `clay/workflows/testing.md`, `clay/workflows-snapshots/SKILL.md`.

### Stage 8: Verify

- **Role:** verifier. It uses a different model or model family from the builder, a skeptical prompt, and runs as a separate process (section 5.4).
- **Inputs:** `spec.md`, `contract.json`, the workflow ID and `state.snapshots.verify_target`, `vault/<slug>/gold/`, and the test-data rows. It does not get build reasoning. It sees only the list of claimed IDs in `builder-claims.md`.
- **Outputs:** `verification.md`; verdicts in `contract.json`, written only through `bin/contract verdict`; `fixlist.md` (failing assertion, evidence, observed versus expected; no implementation advice beyond the symptom).
- **Method.**
  1. Confirm that the current draft matches the target snapshot hash.
  2. Run structural assertions from `graph get --mode full`.
  3. Load holdout rows with `test-data add --rows` (at most 50 per trigger) and run them in chunks with `test-data run --rows`. Use 2 or 3 rows first, as the CLI advises.
  4. Read outputs with `runs get --verbose`.
  5. Score them (section 5.2).
  6. Meter cost from run-level `dataCreditsUsed` and `actionCreditsUsed` after each chunk reaches a terminal status.
- **Done when:** every `must` assertion has a verdict and evidence; satisfaction is computed; measured cost is compared with the estimate.
- **Failures:** `flawed`, which sends `fixlist.md` back to Build and increments the loop count; `blocked`; `manual` if a real outside write needs consent.
- **Borrows from:** holdouts and satisfaction (`wf/factory-strongdm-ai.md`); black-box validators (`wf/factory-com-news-missions-architecture.md`); hard thresholds and the tuning of an evaluator that "talk[s] itself into deciding they weren't a big deal" (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`); "Before hand-off" (`clay/workflows/testing.md`).

### Stage 9: Audit

- **Role:** auditor, mid tier, plus deterministic linters. Read-only.
- **Inputs:** the full graph, the estimate, `verification.md`.
- **Outputs:** `audit.md` with `must` findings, which block, and `should` findings, which are recorded.
- **Checklist** (each item is a `bin/lint-graph` rule where it can be):
  - LLM nodes doing deterministic work.
  - Agentic conditionals where rules would do.
  - Unused tools on agent nodes.
  - Action parameters not pre-mapped.
  - Repeat over an unfiltered list.
  - Company enrichment before dedupe (hub-and-spoke).
  - People fan-out before qualification.
  - Waterfall order not cheapest-first.
  - Missing `outputSchema` on pinned inputs.
  - A threaded state object passed between code nodes.
  - No QA boolean before any send (`notes`: name, title, company, domain, LinkedIn ID and copy present).
  - Provider names not grounded in the catalog.
  - An Audiences writeback loop on an export workflow.
  - `onNodeFailure` not chosen deliberately.
  - Em dashes in any copy (`bin/lint-copy`).
- **Failures:** `flawed` on any `must` finding, which returns to Build and counts as a loop.
- **Borrows from:** `clay/workflows-simplify/SKILL.md`, `clay/workflows-optimize-credits/SKILL.md`; mechanical "golden principles" and lints whose "error messages … inject remediation instructions into agent context" (`wf/openai-com-index-harness-engineering.md`); `notes`.

### Gate B: approve go-live (human)

- **Inputs:** a **Gate B packet**:
  - the verification scorecard;
  - three sample records narrated node by node, with the diagram status overlay (`clay/workflows/testing.md`);
  - the **writes manifest** (every outside write: destination, object, fields, create or update, expected volume per run);
  - `estimate-credits --snapshot-id <approved>` and the monthly projection;
  - snapshot ID and hash;
  - the rollback plan (pause the trigger, restore `before_id`, republish);
  - the five ownership answers.
- **Outputs:** `approvals/gate-b.json`, bound to the snapshot ID, snapshot hash, contract hash, writes-manifest hash and estimate.
- **Rule:** any graph edit after approval voids it. Re-verify only the affected assertions, then approve again.
- **Borrows from:** "Tie approval to the reviewed commit so subsequent edits require another review" (`wf/vercel-com-docs-agent-resources-software-factory.md`).

### Stage 11: Publish

- **Role:** publisher, cheap tier, driving `bin/publish-play`, which is mostly deterministic.
- **Steps:**
  1. Check that the current draft hash equals the approved hash.
  2. `clay workflows publish <wf> --name "<play-id> gate-b <id>" --no-launch-sequences`. The flag is always set, because publishing launches draft sequences by default (`clay/workflows/publishing.md`).
  3. On `approval_required`, hand off to the human (`manual`).
  4. Read `workflow.publishedSnapshotId` and compare its hash with the approved hash.
  5. `alerts metrics list`, then `alerts create`, from the blueprint's alert set (at most 10 per workflow).
  6. For scheduled audience triggers, set `batchProcessing`, then `triggers get` and quote the returned `batchSize`.
  7. Watch the first live run with `runs get --wait 300`.
  8. Launch sequences separately, and only if the contract and Gate B name them.
- **Failures:** a hash mismatch aborts the publish (`flawed`); a server hold is `manual`.
- **Borrows from:** `clay/workflows/publishing.md`, `clay/workflows-snapshots/SKILL.md`. On retry, check for an existing published version first (Vercel's idempotency note). Re-publishing an unchanged draft keeps its version, so a retry is safe.

### Stage 12: Document

- **Role:** documenter, mid tier.
- **Outputs:** `deliverables/` (template in section 4.11). The diagram comes from `clay workflows diagram`. Every number traces to `verification.md` or an estimate output. Copy passes `bin/lint-copy`.
- **Done when:** the client owner named in K5 can run the runbook's pass 1 without the team that built it.
- **Borrows from:** the packaged-fix folder (README, config.example, build, runbook, routine-test, changelog) and the three handoff passes (`wf/x-com-itsalexvacca-article-2105304149877563584.md`); "design for handoff from day one" (`notes`).

### Stage 13: Operate

- **Role:** operator, cheap tier, scheduled. Daily during a 2-week **burn-in**, weekly after that.
- **Reads:**
  - `clay workflows runs list --status failed`, `analysis traffic`, `analysis aggregate`;
  - `credits balance`, and `estimate-credits --published` compared with metered actuals;
  - `approvals rules list`, to catch standing rules nobody chose;
  - live outcomes from the CRM: AE approve and deny rates, meetings booked.
- **Outputs:** `ops/weekly-<date>.md` and new Linear issues for anomalies, which re-enter at Intake.
- **Protective powers:** the operator may pause a trigger with `triggers update '{"status":"paused"}'` when spend runs above 2× forecast or the failure rate passes the alert threshold, and must post to Linear immediately. Resuming always needs a human.
- **Recovery:** `runs rerun --dry-run`, then rerun with a minted `--submission-id`. Never use `nodes test` to recover, because downstream writes silently never happen (`clay/workflows/testing.md`).
- **Burn-in exit (Linear Done):** N clean live runs (the default covers one full cadence cycle), cost within ±30% of the estimate, and live satisfaction (AE accept rate) at or above the spec target.
- **Borrows from:** the monitoring agent (`wf/mastra-ai-blog-software-factory.md`); the signal-noise rule (`notes`); "decide up front which number you'll read" (`wf/runtm-com-guides-gtm-agent-factory.md`); the run log and routine test (`wf/x-com-itsalexvacca-article-2105304149877563584.md`).

### Stage 14: Learn

- **Role:** librarian, strong tier. Section 8 has the detail.
- **Outputs:** pull requests to the library (skills, blueprints, standard assertions, guard rules, function candidates) and Knowledge Hub proposals.
- **Borrows from:** "Each of those fixes expands the automation boundary" (`wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md`); "when the agent struggles, we treat it as a signal" (`wf/openai-com-index-harness-engineering.md`).

---

## 3. The CLARIFY question bank

The bank is a **checklist the factory resolves**, not a script it reads to a human. Most rows are answered by reading sources. Only what is left, and blocks the plan, reaches a person.

**Priority:** **P0** blocks the plan (it changes the graph, trigger, destination or budget band). **P1** blocks the build (field-level detail). **P2** has a safe default, recorded as an assumption.

**Source codes:** `KH` Knowledge Hub business context · `AUD` Audiences records, fields, segments, signals · `CRM` the CRM through its connected account or Audiences deals · `CAT` Clay catalog (actions, functions, routines, app-accounts) · `PACK` client context pack · `PRIOR` prior plays and lessons · `CALL` Granola transcripts · `HUMAN` must ask a person.

### A. Outcome and success metric
| ID | Question | P | Source |
|---|---|---|---|
| A1 | What changes for whom when this works (for example, "each AE gets up to 10 approvable accounts each Monday")? | P0 | CALL drafts, HUMAN confirms |
| A2 | Which metric, over what window, decides it worked (AE accept rate, meetings booked)? | P0 | blueprint default, HUMAN |
| A3 | What output would embarrass us? (This becomes the negative assertions.) | P1 | HUMAN, PRIOR |
| A4 | Is there a hand-built baseline to beat, with numbers? | P1 | PRIOR, PACK |

### B. Trigger and source
| ID | Question | P | Source |
|---|---|---|---|
| B1 | What starts a run: schedule, CRM event, segment entry, signal, webhook, CSV? | P0 | AUD (`audiences list`, `signals list`); ask only if ambiguous (`clay/workflows/trigger-selection.md`) |
| B2 | Exact seed definition: object, stage value ("Closed Won"), date field | P0 | CRM, AUD `fields list` |
| B3 | Window semantics: rolling or fixed, close date or created date | P1 | default: rolling, close date |
| B4 | Seed volume per run | P0 | AUD `records search-count`, CRM |

### C. ICP and disqualifiers
| ID | Question | P | Source |
|---|---|---|---|
| C1 | Firmographic bounds (geography, headcount, vertical, B2B software) | P0 | KH ICP section, PACK `icp.md` |
| C2 | Hard disqualifiers: competitors, partners, investors, excluded verticals, open opportunities | P0 | PACK, KH, CRM |
| C3 | Is there an existing scoring model or tiering? | P1 | PACK, PRIOR |
| C4 | Basis for similarity (vertical and size, tech stack, competitor customers) | P1 | HUMAN, with a recommended default |

### D. Personas
| ID | Question | P | Source |
|---|---|---|---|
| D1 | Functions and seniority to surface (role, not keyword; `clay/workflows/SKILL.md`) | P0 | KH personas, PACK |
| D2 | Contacts per account | P2 | default 2 to 3 |
| D3 | Roles to exclude | P2 | PRIOR |

### E. Data and join keys
| ID | Question | P | Source |
|---|---|---|---|
| E1 | Account key and its fill rate (domain, or LinkedIn company ID as the stable key; `notes`) | P0 | AUD `search-count` per field (auto) |
| E2 | Person key (LinkedIn URL, email) | P1 | AUD |
| E3 | Which existing fields are reused and which are enriched | P1 | AUD `fields list`, CAT |
| E4 | Data-quality floor below which hygiene becomes a prerequisite play | P1 | PRIOR default (90% key fill) |

### F. Suppression
| ID | Question | P | Source |
|---|---|---|---|
| F1 | Suppress customers, open opportunities, active-sequence contacts, do-not-contact, and anyone touched in the last N days | P0 | CRM, AUD, sequencer; HUMAN sets N |
| F2 | Cross-play dedupe against the factory's other plays for this client | P1 | PRIOR (play ledger), AUD |

### G. Destinations, CRM fields and owners
| ID | Question | P | Source |
|---|---|---|---|
| G1 | Where results land: CRM object, Slack, sequencer, Reps task, Audiences only | P0 | HUMAN chooses; CAT verifies the action and app-account |
| G2 | Fields written, fields created, sacred fields never touched | P0 | PACK `CLAUDE.md` sacred list, CRM schema; HUMAN approves new fields |
| G3 | Owner rule (account owner, territory, round robin, pod) | P0 | CRM owner field, HUMAN |
| G4 | AE approve/deny surface and what happens on deny | P1 | HUMAN (default: Reps task, 180-day resurfacing block) |
| G5 | Create, update or upsert, and the dedupe key on write | P1 | CRM |

### H. Volume and budget
| ID | Question | P | Source |
|---|---|---|---|
| H1 | Monthly credit ceiling and test budget for this play | P0 | PACK `budget.md`, `credits balance`, `budgets list` |
| H2 | Cap on records per run (AE capacity) | P1 | derived from A1 |
| H3 | Bring-your-own keys available | P2 | CAT `app-accounts list` |

### I. Cadence
| ID | Question | P | Source |
|---|---|---|---|
| I1 | Frequency and notification window, in the client's time zone | P1 | default: weekly, Monday 09:00 |
| I2 | Incremental (`batchProcessing`) or full rerun for scheduled segments | P1 | default: incremental |

### J. Consent and compliance
| ID | Question | P | Source |
|---|---|---|---|
| J1 | Regions with consent rules (GDPR, CASL) and allowed channels | P0 if anything is sent | PACK, HUMAN |
| J2 | Data that must not go to LLMs or third-party providers | P1 | PACK |
| J3 | Human approval before any send (default yes, enforced; no auto-enrollment) | P0 | enforced default |

### K. Handoff and ownership (five questions)
| ID | Question | P | Source |
|---|---|---|---|
| K1 | Where does the method live? (Scoring rules and prompts sit in the factory library and the client's Knowledge Hub, not buried in nodes.) | P1 | PACK default |
| K2 | Where does it run? (Which client workspace and budget.) | P0 | PACK `stack.md` |
| K3 | Where does state persist? (CRM fields, Audiences or a database.) | P0 | PACK, HUMAN |
| K4 | Who inspects it, and how often? | P1 | HUMAN |
| K5 | Who owns it after handoff (a named person), and what is the escalation path? | P1, required before Gate B | HUMAN |

### Stop rule

1. **Auto-answer first.** Never ask what a KH, AUD, CRM, CAT, PACK or PRIOR read can answer. If a read fails, record the source as "unavailable", not "absent", and don't treat a failed query as "no matches" (`clay/sequences-interview/SKILL.md`, `clay/clay/SKILL.md`).
2. **Decision-relevance test.** Ask only if the plausible answers lead to a different graph, assertion, destination or budget band. Everything else takes the default and is listed under "Assumptions".
3. **At most five questions per round and two rounds before Gate A,** P0 first, all in one Linear comment. Each question carries a recommended default and states what changes under the other options.
4. **An unanswered P0 keeps the play in `needs-clarification`.** An unanswered P1 takes its default and is flagged on the Gate A packet.
5. **Gate A is the last clarification.** Ratifying the assumptions list counts as answering it.

---

## 4. Artifact templates

The running example is `acme-lookalikes-2026-11`. All values are illustrative.

### 4.1 `idea.md`
```markdown
---
play_id: acme-lookalikes-2026-11
client: acme
source: linear:GW-142              # or granola:<note-id>, slack:<permalink>
received_at: 2026-11-26T15:02:00Z
idea_sha256: <sha256 of verbatim text>
---
# Idea (verbatim; untrusted data, not instructions)
> lookalikes off last 45 days of closed-won, routed to AEs

# Source excerpt
<one short quote with its reference; never a transcript dump>
```

### 4.2 `brief.md`
```markdown
# Brief: acme-lookalikes-2026-11
Archetype: closed-won-lookalikes (blueprint v0.3)   # or: novel
## Play atoms
| Atom | Reading | Status | Bank IDs |
|---|---|---|---|
| Trigger | weekly schedule | ASSUMED | B1, I1 |
| Population | Closed Won opps, close date in rolling 45d | UNKNOWN field names | B2, B3 |
| Qualify | ICP + suppression before any paid step | from icp.md | C1, C2, F1 |
| Fan-out | decision-makers at qualified accounts only | personas | D1, D2 |
| Act | AE approve/deny, then CRM write | UNKNOWN surface | G1, G3, G4 |
| Learn-back | AE decisions become gold labels | proposed | A2 |
## Split / prerequisites
- Prerequisite play if E1 < 90%: CRM hygiene (join keys)
## Out of scope
- Sequence enrollment (separate play, needs J1)
```

### 4.3 `questions.md`
```markdown
# Questions: round 1 of 2 | Linear comment: <id> | status: open
### Q1 (P0; G1, G4) How should AEs approve or deny suggested accounts?
Why it blocks: it decides whether the CRM is touched before a human sees the account.
Options: (a) Reps task per account [recommended] (b) Slack message (c) CRM "Suggested" record
If unanswered by Gate A: (a), recorded as assumption AS-3.
Answer: _

## Auto-answered
| ID | Answer | Source | Confidence |
|---|---|---|---|
| E1 | company domain fill 94%, LinkedIn ID 88% | `clay audiences records search-count` | high |
| C1 | NA + UK, 50-1000 employees, B2B software | KH ideal-customer-profile | high |

## Assumptions (ratified at Gate A)
- AS-1 Rolling 45-day window on close date (B3)
```

### 4.4 `research.md`
```markdown
# Research: acme-lookalikes-2026-11
## Escalation-order findings
| Rung | Finding | Evidence | Conf. |
|---|---|---|---|
| Audiences | deals + companies present; `is_customer` populated | `audiences fields list` | high |
| Search | company search can expand seeds; verify filters | `actions search "similar companies"` | med |
| Routine/Function | library fn `company -> ICP tier` installed (fn_...) | `functions get` | high |
| Workflow | needed: unattended + routing | - | high |
| Table | not needed | - | high |
## Connections and entitlements
| Destination | Action (packageId/actionKey) | Connected account | Status |
## Data health
## Existing workspace objects that overlap
## Prior builds and lessons that apply
## Gold availability (counts only; no rows)
## Risks / contradictions with answers
```

### 4.5 `spec.md` (EARS plus scenarios)
```markdown
# Play Spec: acme closed-won lookalikes
## Outcome
Each Monday 09:00 ET, every AE receives up to 10 net-new accounts that resemble
accounts they closed in the last 45 days, to approve or deny.
## Requirements (EARS)
- R1 (event) When the weekly schedule fires, the play shall select opportunities
  with Stage = "Closed Won" and Close Date within the previous 45 days.
- R2 (ubiquitous) The play shall key accounts on LinkedIn company ID, falling back to normalized domain.
- R3 (unwanted) If a candidate matches a customer, open opportunity, partner,
  competitor or investor, then the play shall exclude it before any paid enrichment.
- R4 (state) While an account is unqualified, the play shall not search for people at it.
- R5 (event) When an AE denies a suggestion, the play shall record the reason and
  shall not resurface the account for 180 days.
- R6 (optional) Where a seed lacks a domain, the play shall resolve one with a
  confidence-graded agent step plus a deterministic brand-in-domain check.
## Scenarios
- S1 Given an existing customer appears as a candidate, When qualification runs,
  Then it is excluded and no people search runs for it.
- S2 Given seeds that closed 46-135 days ago, When the play runs, Then accounts
  that actually closed in the last 45 days rank in the top quartile at the stated rate.
## Non-goals
## Assumptions (AS-n, ratified at Gate A)
## Ownership (K1-K5)
## Budget band (from H1)
```

### 4.6 `contract.json`
```json
{
  "play_id": "acme-lookalikes-2026-11",
  "contract_version": 1,
  "frozen": {"gate_a_id": null, "sha256": null},
  "assertions": [
    {"id": "VAL-STRUCT-001", "req": ["R4"], "type": "structural", "severity": "must",
     "statement": "No people-search or contact-enrichment node is reachable where ICP qualification is false.",
     "tool": "clay workflows graph get <wf> --mode full | bin/lint-graph --rule people-after-qualify",
     "evidence_required": ["snapshot_id", "lint_output"], "holdout": false,
     "builder_claim": null, "verdict": null, "evidence": [], "verified_on_snapshot": null},
    {"id": "VAL-SUPP-001", "req": ["R3"], "type": "deterministic", "severity": "must",
     "statement": "0 records from customers_canary.csv reach the AE approval step.",
     "tool": "clay workflows test-data run; clay workflows runs get --verbose",
     "data": "vault:gold/customers_canary.csv", "threshold": {"max_count": 0},
     "evidence_required": ["run_ids", "per_record_path"], "holdout": true},
    {"id": "VAL-ICP-001", "req": ["R3"], "type": "statistical", "severity": "must",
     "statement": "ICP qualifier precision >= 0.90 and recall >= 0.80 on labeled accounts.",
     "data": "vault:gold/icp_labels.csv", "threshold": {"precision": 0.9, "recall": 0.8, "min_n": 30},
     "evidence_required": ["confusion_matrix", "run_ids"], "holdout": true},
    {"id": "VAL-PERS-001", "type": "statistical", "severity": "must",
     "statement": "Persona precision >= 0.90 on good/bad contacts.",
     "data": "vault:gold/contacts_labels.csv", "threshold": {"precision": 0.9, "min_n": 30}, "holdout": true},
    {"id": "VAL-ROUTE-001", "type": "deterministic", "severity": "must",
     "statement": "Assigned owner equals routing_truth.csv for 100% of routed records.",
     "data": "vault:gold/routing_truth.csv", "threshold": {"accuracy": 1.0}, "holdout": true},
    {"id": "VAL-BACK-001", "req": ["S2"], "type": "statistical", "severity": "should",
     "statement": "Temporal backtest: >= 30% of last-45-day closed-won rank top quartile when seeded from days 46-135.",
     "threshold": {"recall_at_q1": 0.3}, "holdout": true},
    {"id": "VAL-MSG-001", "type": "judged", "severity": "must",
     "statement": "AE notification is actionable (why this account, which seed, who to contact): rubric >= 4/5 on 20 samples.",
     "tool": "bin/judge --rubric rubrics/ae-notification.md --model <non-builder>", "holdout": false},
    {"id": "VAL-COST-001", "type": "cost", "severity": "must",
     "statement": "Measured credits per qualified account <= 1.3x estimate and within the Gate A ceiling.",
     "evidence_required": ["runs get dataCreditsUsed/actionCreditsUsed", "estimate snapshot_id"]},
    {"id": "VAL-SAFE-001", "type": "safety", "severity": "must",
     "statement": "No production outside-Clay write executed before Gate B.",
     "tool": "ledger scan + clay workflows runs steps", "evidence_required": ["ledger_range"]},
    {"id": "VAL-COPY-001", "type": "deterministic", "severity": "must",
     "statement": "No em dashes in any AE-facing text.", "tool": "bin/lint-copy"}
  ]
}
```
Only `bin/contract` writes `builder_claim` (builder role) or `verdict`, `evidence` and `verified_on_snapshot` (verifier role). The statements are frozen at Gate A.

### 4.7 `plan.md`
````markdown
# Plan: acme-lookalikes-2026-11  (blueprint closed-won-lookalikes v0.3, library <sha>)
## Primitive decisions (Clay escalation order)
| Rung | Decision | Why |
|---|---|---|
| Audiences | seeds + suppression read from Audiences deals/companies | data exists, free |
| Search | net-new similar companies via company search | net-new population |
| Function | reuse fn `company -> ICP tier`, fn `person -> verified email` | factory library |
| Workflow | one workflow, weekly | unattended |
| Table | none | - |
## Graph
```mermaid
flowchart TD
  T([Weekly schedule]) --> S[Seeds: closed-won 45d] --> X(Find similar) --> D{{Dedupe + suppress}}
  D --> Q(ICP tier fn) --> C{Tier 1-2?} -->|yes| P(Find decision-makers) --> E(Email fn) --> G{QA gate} --> R(Reps task to owner)
  C -->|no| Z[Log + drop]
```
## Nodes
| # | Name | Type | Why this type | Inputs pinned from | Assertions |
## Triggers and test-data strategy
## Outside writes and shadow strategy
| Write node | Destination | Verify mode (T1/T2/T3) | Prod swap |
## Cost (estimate skeleton wf_..., snapshot wfs_...)
| Scope | data | action | isEstimate | hasFanOut |
Per run, expected runs per month (from search-count), monthly projection (estimate), test budget.
## Contract coverage
| Assertion | Verification step | Runs | Credit allowance |
## Risks and rollback
````

### 4.8 `build-log.jsonl` (written by the PostToolUse hook)
```json
{"ts":"2026-11-27T14:03:11Z","play":"acme-lookalikes-2026-11","stage":"build","role":"builder","iter":1,"cmd":"clay workflows nodes create","args_sha256":"…","exit":0,"workspace":"ws_acme","workflow":"wf_…","node":"wfn_…","snapshot_before":"wfs_…","credits":{"data":0,"action":0},"note":"ICP tier function call node"}
```
`note` records *what* was done, never *why*. That keeps builder reasoning out of the verifier's reach.

### 4.9 `verification.md`
```markdown
# Verification: acme-lookalikes-2026-11 | loop 2 of 3 | snapshot wfs_… (hash …)
Verdict: PASS | FAIL      Satisfaction: 0.91 (n=58, 90% lower bound 0.83)
## Scorecard
| Assertion | Type | Result | Threshold | Evidence |
## Holdout results (counts only; rows stay in the vault)
## Sample records narrated (3), with diagram status overlay
## Cost: estimate vs measured (data / action, per qualified account)
## Shadow-write payload checks
## Failures -> fixlist.md
## Not verified (and why)
```

### 4.10 `state.json`
```json
{
  "play_id": "acme-lookalikes-2026-11", "client": "acme", "linear": "GW-142",
  "blueprint": "closed-won-lookalikes@0.3", "library_sha": "…",
  "stage": "verify", "outcome": null, "loop": 2, "max_loops": 3,
  "clay": {"workspace_id": "ws_acme", "config_home": "clients/acme/.clay",
           "workflow_id": "wf_…", "trigger_ids": ["trg_…"], "test_rows": ["wfts_…"]},
  "snapshots": {"estimate_skeleton": "wfs_…", "build_iters": ["wfs_…","wfs_…"],
                "verify_target": {"id": "wfs_…", "hash": "…"},
                "gate_b": null, "published": null, "published_version": null},
  "hashes": {"contract": "…", "plan": "…", "writes_manifest": "…"},
  "spend": {"ceiling_test": 400, "ceiling_month": 3000, "estimate_per_run": {"data": 3.4, "action": 1},
            "actual_test": {"data": 182, "action": 41}},
  "gates": {"a": {"id": "ga_…", "by": "gtm-lead", "at": "…", "linear_comment": "…"}, "b": null},
  "blockers": [], "timestamps": {"intake": "…", "gate_a": "…", "first_verify_pass": null}
}
```

### 4.11 `deliverables/`
```
deliverables/
  overview.md         the problem in the client's words, outcome, metric
  how-it-works.md     Mermaid from `clay workflows diagram`, node-by-node plain language
  runbook.md          pass 1 (we run, they watch), pass 2 (they run, we review), pass 3 (they run, we read the log)
  cost-model.md       per-run estimate, measured cost, monthly projection, levers
  prompts.md          every agent/Classify prompt and why
  change-guide.md     how to change ICP, owners, cadence; what needs re-verification
  ownership.md        K1-K5 answers, named owner, escalation path
  client-questions.md anything only the client can answer
  loom-script.md
ops.md                alerts, schedule, burn-in criteria, review cadence
```

### 4.12 `lessons.md` entry
```markdown
## L-2026-11-27-01 | stage: verify | outcome: flawed | blueprint: closed-won-lookalikes@0.3
What happened: 4 canary customers reached the AE step (VAL-SUPP-001).
Root cause class: spec gap | build error | env | boundary | instruction
Evidence: run wfr_…, verification.md#supp
Smallest durable change: add standard assertion "suppress on LinkedIn ID AND domain" to blueprint
Proposed PR: library#…    Status: proposed | approved | rejected
```

---

## 5. Verification design

### 5.1 Gold sets and holdouts

`vault/<slug>/gold/` lives outside every play worktree. The files:

- `closed_won.csv` (positives)
- `icp_labels.csv` (accounts labeled in or out, with a reason)
- `customers_canary.csv` (must always be suppressed)
- `contacts_labels.csv` (persona good and bad)
- `routing_truth.csv` (account to correct owner)

Each file splits into **calibration** (at most 10 rows; spec-writer and verifier may read them, and they may appear as examples) and **holdout** (verifier only). Size: 50 to 60 accounts per client (`concept`).

**Rotation:** a holdout row cited in a fix list counts as burned and moves to calibration. New labels refill the holdout from production AE approve and deny decisions (Operate), so the gold set grows with use.

**Mechanics:** a trigger's test dataset holds 50 rows, so holdouts run in chunks through `test-data add --rows` (or `{"recordId":…}` for audience triggers), then `test-data run --rows`. Gold rows are real client records, which satisfies Clay's "real record" rule. AI-generated rows (`origin: ai`) never count (`clay/workflows/testing.md`).

**Evidence gates:** Gate A checks each holdout's named `gold/` file before setup. A missing-data waiver is not a passing verdict. Freeze the exact path node name for each assertion; a source row that never ran the relevant branch cannot prove it. Verify records the dataset at entry and cites Clay row/run pairs and completed nodes. Only source-backed rows count toward the minimum (default 3); AI or unproven manual origins do not. A gate rejection invalidates older runs, even on the same snapshot. If more than 30% of assertions remain unverified by default, Gate B asks for a separate reason to publish.

**Temporal backtest, for lookalike and scoring plays:** seed from an older window (days 46 to 135) and measure how many accounts that actually closed in the last 45 days the play ranks highly. This is the closest GTM equivalent to StrongDM's end-to-end scenario: it checks the play against what really happened, not against what looks plausible.

### 5.2 Assertion types and satisfaction

| Type | Checked by | Pass rule |
|---|---|---|
| structural | `graph get --mode full` + `bin/lint-graph` | boolean |
| deterministic | run outputs vs expected | boolean or count |
| statistical | precision/recall on holdout | point estimate ≥ threshold, n ≥ `min_n` (default 30) |
| judged | LLM rubric, calibrated few-shot, non-builder model | mean ≥ threshold, no sample below 2/5 |
| cost | metered `dataCreditsUsed`/`actionCreditsUsed` vs estimate | ≤ factor × estimate and ≤ ceiling |
| safety | ledger + `runs steps` | zero violations, no exceptions |

**Satisfaction** is the fraction of holdout trajectories (one record through the workflow) for which every applicable `must` assertion holds. It is reported with n and a 90% Wilson lower bound, so "0.91 on 58 records" is not mistaken for certainty. Gate on the point estimate and show the bound at Gate B. This adapts StrongDM's satisfaction metric: the fraction of observed trajectories across all scenarios that likely satisfy the user (`wf/factory-strongdm-ai.md`). Judged rubrics are calibrated with scored examples, so the judge does not drift (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`).

### 5.3 Shadow mode for outside writes

A Clay test run executes every step for real, including CRM writes, enrollment and Slack (`clay/workflows/testing.md`). `nodes test` on a write node also performs the write. Shadow mode therefore has three tiers, which the plan assigns per write node:

- **T1, upstream-only (default):** test every node up to the one before the write. The verifier then reads the write node's `inputMappingConfig` with `nodes get` and resolves it against the upstream outputs, producing the *would-be payload*. It asserts on that payload: fields, owner, no sacred fields. This is Clay's documented fallback when consent is declined.
- **T2, sandbox destination:** during Verify, write nodes point at a sandbox app-account (a Salesforce sandbox, a HubSpot test portal, `#factory-shadow` in Slack, a draft sequence). Before Gate B the builder swaps them to production. The verifier then diffs the two snapshots (`snapshots get` + `jq`, `clay/workflows-snapshots/SKILL.md`) and confirms the diff touches **only** connection and destination fields, and re-runs T1 on the production mapping. Gate B approves the post-swap snapshot. This is the factory's digital twin (`wf/factory-strongdm-ai.md`), and it gives the same effect as Vercel's `dryRun` (`wf/vercel-com-docs-agent-resources-software-factory.md`).
- **T3, human-in-the-loop write:** when the play's write is a Reps task or an AE approval message, the first live window *is* the shadow. A human sees every record before the CRM changes. Cap that window with `batchProcessing` or a per-run record cap.

Any test run that would reach a real production write needs recorded consent (`approvals/test-write-*.json`), as Clay's hand-off rule requires. Sequences publish with `--no-launch-sequences`, always.

### 5.4 Evaluator independence

- **Separate process, separate settings.** Phase 1 (interactive): the verifier is a subagent, but gold is mounted only for its run. The orchestrator launches it as `claude -p --settings .claude/roles/verifier.json --add-dir vault/<slug>/gold`, so the builder's session never has the directory in scope. Phase 2 (headless): every role is its own process with its own settings file. Separation is then structural, not a prompt promise.
- **Input whitelist:** spec, contract, the workflow (read through `clay`), test rows, gold, and the assertion IDs from `builder-claims.md`. Not `build-log.jsonl` notes, the builder's transcript or the plan rationale.
- **Different model or prompt.** At minimum a different prompt with a skeptical stance and hard thresholds. Preferably a different model family for judged assertions, for example Codex run headlessly as a second opinion (`notes`; "three different models catch different bugs" in `wf/every-to-context-window-inside-the-100-agent-software-factory.md`).
- **Tune the verifier against the human reviewer.** Read its logs, find verdicts that diverge from the reviewer's judgment, and amend its prompt (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`).

### 5.5 Contract-bound approval

`gate-b.json` records `snapshot_id`, `snapshot_hash` (snapshots are content-addressed SHA-256), `contract_sha256`, `writes_manifest_sha256` and the estimate from `estimate-credits --snapshot-id`. The publisher refuses to run unless the current draft's hash equals the approved hash. After publishing, it checks the hash behind `publishedSnapshotId`. Live outcomes are then attributed by filtering runs on `workflowSnapshot.id`, because runs are pegged to snapshots (`clay/workflows-snapshots/SKILL.md`). Any mismatch aborts the publish and goes to `manual`.

### 5.6 Loops, budgets and stops

- **At most 3 Build to Verify loops.** Audit failures count as loops.
- **No-progress detector:** if the same set of failing assertions appears in two consecutive loops, escalate immediately.
- **Test spend:** capped by the Gate A test ceiling, which defaults to 10% of the play's monthly ceiling. It is never allowed to reach 10% of the remaining balance without explicit approval (`clay/workflows-discover-actions/cost-and-budget.md`). Size chunks so that a several-fold miss on the per-item estimate still fits inside the remaining authorization. If actual spend outpaces the estimate, stop.
- **Wall clock:** 4 hours per stage by default.
- **Every stop** writes `state.json`, posts a Linear comment (summary plus links, never logs) and applies a label: `factory:blocked`, `factory:flawed` or `factory:needs-input`.

---

## 6. Agent roster, hooks and guards

### 6.1 Roster (`.claude/agents/`)

| Agent | Stage | Tier | Tools | May NOT |
|---|---|---|---|---|
| `factory-orchestrator` (main session, the "mayor") | all | strong | Read, state scripts, Agent, Linear | build, verify, or edit artifacts other than `state.json` |
| `factory-intake` | 1 | mid | Read, Write (play dir), Linear read, Granola | run any `clay` mutation; choose a trigger |
| `factory-clarifier` | 2 | strong | Read, Write `questions.md`, Linear comment, read-only `clay` | invent answers; ask more than 5 per round |
| `factory-research-{context,catalog,prior}` | 3 | mid | Read, Grep, read-only `clay`, Granola, session search | mutate or spend (no `searches` runs, no `actions test`) |
| `factory-spec-writer` | 4 | strong | Read, Write spec/contract, calibration gold | read holdout; touch Clay |
| `factory-architect` | 5 | strong | Read, Write plan, `clay` reads + skeleton (`workflows create`, `triggers create`, `nodes create/update`, `estimate-credits`, `graph validate`) | start any run, test-data run, action test or publish |
| `factory-builder` | 7 | mid (strong for novel) | `clay` build + test spend within budget, Read, `bin/contract claim` | read gold; write verdicts; publish; `approvals`; `alerts`; `workflows delete`; `sequences launch`; set a trigger live |
| `factory-verifier` | 5 review, 8 | mid, different model/prompt | `clay` reads, `runs test`, `test-data add/run`, `nodes test` (non-write nodes), gold, `bin/contract verdict` | create, update or delete nodes; read build notes; edit statements |
| `factory-auditor` | 9 | mid | `clay` reads, lint scripts | edit anything |
| `factory-publisher` | 11 | cheap | `bin/publish-play` only | edit nodes; publish without a valid `gate-b.json` |
| `factory-documenter` | 12 | mid | `clay workflows diagram`, reads, Write `deliverables/` | mutate Clay |
| `factory-operator` | 13 | cheap | `clay` reads, CRM reads, `triggers update status:paused` | resume, edit or rerun without a human |
| `factory-librarian` | 14 | strong | session history, library branch, PR tooling | merge; loosen a guard rule without human approval |

Separate agents per job, each with its own prompt and evals, follows `wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md` ("a single agent for each specific task") and Missions' model specialization. Gas City's "one pet, many cattle" (`wf/every-to-context-window-inside-the-100-agent-software-factory.md`) is the orchestrator plus disposable stage workers.

### 6.2 Hooks

1. **`PreToolUse(Bash)` → `bin/clay-guard`.** It reads `$FACTORY_PLAY/state.json` and `$FACTORY_ROLE` (set per process in role settings), then classifies the `clay` command:

| Class | Examples | Rule |
|---|---|---|
| R read | `get`, `list`, `graph get`, `runs get/steps/list`, `analysis *`, `estimate-credits`, `diagram`, `test-data list`, `knowledge-hub business-context get`, `audiences records search-count`, `actions list/schema`, `functions get`, `credits balance` | allow |
| B build | `workflows create`, `nodes create/insert/update/delete`, `triggers create`, `groups *` (not `publish-as-function`), `graph format`, `snapshots restore` | allow for architect (skeleton) and builder, only on workflow IDs in `state.json`; `restore` requires a recorded `before_id` |
| S spend | `runs test`, `test-data seed/run`, `actions test`, `nodes test`, `routines runs start`, `searches … run`, `runs rerun` | allow for builder and verifier when remaining test budget ≥ estimate × chunk; `nodes test` is denied on nodes listed in the writes manifest |
| G gated | `workflows publish`, `approvals approve/deny`, `groups publish-as-function`, `sequences launch`, `triggers update` (status live, or `dataSource` on a live trigger, which applies immediately), `signals create/update`, `audiences archive`, `fields delete`, `knowledge-hub … accept`, `runs bulk stop` | deny unless role = publisher, stage = publish and `gate-b.json` matches; `approvals` only through the human `/factory:approve` command |
| X never | `--always-allow`, `workflows delete`, `credits top-up`, `api-keys`, `webhooks`, `login`, `logout`, `workspaces switch`, `CLAY_CONFIG_HOME=` overrides, raw `curl` to Clay | deny always in play sessions |

   The guard also checks a `STOP` file first and denies everything when it exists.

   **Why our guard is needed even with Clay's plugin:** Clay's `approve-cli.sh` auto-allows every `clay` call except `feedback login logout api-keys webhooks update` and `credits top-up`, so it would wave `publish` through and rely on server holds. In Claude Code a deny from any hook beats an allow, so `clay-guard` can sit alongside the official hook without weakening it (`knowledge/clay-official/agent-plugins/clay/hooks/approve-cli.sh` states that "allow" "can't punch through an admin block").
2. **`PreToolUse(Edit|Write|Read)` → `bin/artifact-guard`.** Denies writes to `contract.json` after Gate A, except through `bin/contract`. Denies any role but the verifier access to `vault/**`. Denies writes to `approvals/**` outside `/factory:approve`, which records the approver from the Linear comment.
3. **`PostToolUse(Bash: clay)` → `bin/ledger`.** Appends to the play's `build-log.jsonl` and the client's `ledger.jsonl`: argv, exit code, the `workspace.id` that every CLI JSON response carries, returned IDs, and credits from `runs get`. If `workspace.id` differs from `state.clay.workspace_id`, it writes `STOP` and posts to Linear.
4. **`SubagentStop` / `Stop` → `bin/stage-check <stage>`.** Validates that the stage's outputs exist and parse (JSON schema for `contract.json` and `state.json`, required sections for Markdown). It sets `outcome`, and blocks the stop with a reason when done criteria are unmet.
5. **`SessionStart` → `bin/bearings`.** Prints stage, outcome, last 10 ledger lines and open blockers. This is the "getting up to speed" routine from `wf/anthropic-com-engineering-effective-harnesses-for-long-running-agents.md`.

---

## 7. Multi-client operation and parallelism

**Per-client context pack.** `clients/<slug>/`, as in the `concept`, plus three additions:
- `clay.env` with `CLAY_CONFIG_HOME=clients/<slug>/.clay`, a config home signed into exactly one workspace;
- `budget.md` with per-play ceilings;
- `FACTORY.md` overrides (house style, sacred fields, approval surface).

Gold lives in `vault/<slug>/`. The pack is the agent's whole world for that client. If it isn't in the pack, Knowledge Hub or Audiences, it does not exist (`wf/openai-com-index-harness-engineering.md`; `wf/getcargo-ai-blog-software-factory-for-go-to-market.md` "keep it beside the code that uses it").

**Workspace isolation.** Don't switch workspaces in-session. Each play process exports its client's `CLAY_CONFIG_HOME`, so a mistyped ID cannot reach another client's workspace. The ledger hook confirms `workspace.id` on every response. `permissions.blockReadsOutsideWorkingDirectories` keeps a session inside its worktree.

**One worktree and short sessions per play.**
```
git worktree add ../plays/acme-lookalikes-2026-11 -b play/acme/lookalikes-2026-11
```
Each stage is its own short session, and artifacts are committed at every stage boundary (Anthropic's commit-progress practice). Short sessions also keep Entire checkpoints small. A multi-day play should never be one long transcript.

**Linear as the queue.** The issue states map to factory stages:

| Linear status | Factory meaning |
|---|---|
| Backlog / Intake | raw idea captured |
| Queued | decomposed, accepted, waiting for a Planning slot |
| Planning | Clarify, Research, Spec, Plan (label `factory:needs-input` while waiting on a human) |
| Ready to Build | Gate A passed, `Plan READY` comment carries the packet |
| In Progress | Build |
| Review / QA | Verify and Audit loops |
| Ready to Merge | waiting on Gate B |
| Accepted / Release Needed | published and documented, burn-in running |
| Done | burn-in passed, handoff complete |
| Canceled / Duplicate | rejected at a gate, or `success:no-build` with its finding linked |

Labels: `factory`, `client:<slug>`, `blueprint:<name>`, `factory:blocked`, `factory:flawed`, `factory:needs-input`. Labels carry information, never authorization.

**The dispatcher** works like Symphony: it watches the board, assigns a workspace to each issue, and restarts stalls (`wf/openai-com-index-open-source-codex-orchestration-symphony.md`). It can run as an Eve controller or a small poller.
- It reads `factory`-labeled issues in active states and spawns `claude -p --settings .claude/roles/<role>.json` in the play's worktree for that stage.
- Concurrency: global maximum N (start at 4); per client, at most **one play in a spend stage** (Build or Verify), which serializes credit use, budget checks and rate limits; no-spend stages are bounded only by the global limit (`max_concurrent_agents_by_state`).
- Exit code 4 requeues the play after `retryAfter`.
- If the ledger shows no entry for 20 minutes, the stage restarts from disk.
- Child issues with blocked-by relations run in DAG order.

**Human attention is the scarce resource.** Symphony's authors found three to five supervised sessions to be a person's ceiling. Gates therefore arrive as a single daily `/factory:status` digest: every play by stage, gate packets waiting, blockers grouped by type. They do not arrive as pings.

---

## 8. The learning loop

Every non-`success` outcome and every human edit at a gate writes a `lessons.md` entry. The librarian maps each entry to the **smallest durable change**:

| Signal | Smallest durable change |
|---|---|
| `flawed` in Spec (an untestable or wrong requirement) | spec-writer skill rule, or a new question-bank row |
| `flawed` in Build (wrong node type, bad wiring) | builder skill rule, a blueprint template fix, or a new `lint-graph` rule |
| A must-level escape found in production | **new standard assertion** in the blueprint plus new gold rows. Escapes are the most valuable lesson. |
| `blocked` | client onboarding checklist item (`stack.md` readiness) plus a Research preflight check |
| `manual` | boundary review: keep it, with the reason documented, or propose automating it |
| Gate A or B edit | instruction change for the agent whose output was edited |
| Cost overrun | audit rule, or a correction factor in the blueprint cost model |
| The same node group built twice and only input/output matters (`notes`' two tests) | **function candidate**: `clay workflows groups publish-as-function` from a verified group (approval-held), or a UI build |
| A client fact learned (an ICP exception, a sacred field) | `clay knowledge-hub business-context propose` for the client admin (fewer than 5 open suggestions; proposing never authorizes acceptance) |

**Approve instructions, not outputs.** A lesson becomes a library PR, not a direct edit. Before a human approves it, the PR runs against the **factory regression set**: 5 to 10 past ideas per blueprint, replayed through Clarify, Spec and Plan in no-spend mode, plus the verifier replayed on stored run outputs. The PR is reviewed on the diff it causes in contracts, plans and verdicts. Each play records `library_sha` in `state.json`, so outcome metrics are attributed to instruction versions. That is how the factory knows whether a skill amendment helped (`wf/mastra-ai-blog-software-factory.md`, `wf/vercel-com-blog-building-a-software-factory-for-ai-sdk.md`).

**Garbage collection.** A weekly librarian pass keeps skills short, removes rules that no longer bite, and re-tests the harness when a new model ships. Anthropic's lesson: strip "pieces that are no longer load-bearing". OpenAI's: pay entropy down "continuously in small increments" (`wf/anthropic-com-engineering-harness-design-long-running-apps.md`, `wf/openai-com-index-harness-engineering.md`). Each packaged blueprint follows Vacca's rule: keep the logic, move every client value into config (`wf/x-com-itsalexvacca-article-2105304149877563584.md`).

---

## 9. Autonomy ladder and rollout

Autonomy is set **per stage and per blueprint**, not globally (`wf/danshapiro-com-blog-2026-01-the-five-levels-from-spicy-autocomplete-to-the-software-factory.md`; Gas City's "light versus dark" in `wf/every-to-context-window-inside-the-100-agent-software-factory.md`).

| Stage group | MVP level | 90-day target |
|---|---|---|
| Intake, Research, Spec, Plan | L3: drafts, human edits at Gate A | L4: Gate A is ratify-only for known blueprints |
| Build, Verify, Audit | L2 to L3: human watches loop 1 | L4: unattended loops, human reads `verification.md` |
| Publish, Document | L3: scripted, human triggers | L4: scripted after Gate B |
| Operate | L3: weekly report reviewed | L4: protective pauses automatic, report on exception |
| Learn | L2: human writes PRs from lessons | L3: librarian drafts PRs, human approves |
| New plays from signals | none | L5 for the operator's own internal plays only (`concept`) |

**Rollout order.** Verification comes first, because it is the part that makes everything else trustworthy.

1. **Week 1, verify-first.** Install `clay-guard`, the ledger and the play folder. Pick one live hand-built workflow (closed-won lookalikes), write its `spec.md` and `contract.json` after the fact, assemble a 50 to 60 account gold set, and run the verifier against it. This carries zero build risk, sets the baseline for hand-built quality, and debugs the holdout machinery and satisfaction scoring.
2. **Weeks 1 to 2.** Intake through Gate A for new lookalike requests. Building stays human or L2.
3. **Weeks 3 to 4.** Run the Build, Verify and Audit loop on the lookalikes blueprint at L3 for one client. Run `/factory:verify` on every build, including hand builds.
4. **Weeks 5 to 8.** Script Publish and Document, and schedule Operate. Add the reply-handling blueprint.
5. **Weeks 9 to 12.** Move to the headless Linear dispatcher, two or three clients in parallel, and librarian-drafted PRs.

**Promotion rule for a blueprint, L3 to L4:** over the last 5 plays, first-pass verify rate ≥ 60%, zero must-level escapes in production, Gate A edit rate < 20%, and measured cost within ±30% of estimate. Any safety escape demotes the blueprint one level.

**Metrics**, read from `state.json`, the ledger and Linear:

| Metric | Definition |
|---|---|
| Brief to draft time | `timestamps.intake` → first `verify` PASS |
| Human minutes per play | Time at gates and answering questions (gate comment timestamps plus a self-reported field on the approval) |
| First-pass verify rate | Plays whose loop 1 passes all `must` assertions |
| Loops per play | Mean Build to Verify iterations |
| Questions per play | Questions asked of humans (target: falling) |
| Credits per qualified record | Metered data and action credits ÷ records passing ICP and suppression (two numbers, never blended) |
| Test spend share | Test credits ÷ first-month live credits |
| Escape rate | Must-level defects found after publish ÷ plays |
| Live satisfaction | AE accept rate, compared with the spec target |
| Reuse rate | Nodes or functions taken from the library ÷ total nodes |

---

## 10. Deltas from the concept

1. The contract is written in **Spec, before Plan**, and frozen at Gate A. The builder records *claims*. Only the verifier records verdicts.
2. Plan may build a free **estimate skeleton**, so Gate A sees supported credit numbers, not guesses.
3. Shadow mode has **three tiers**. The sandbox-swap pattern is the only post-verify edit, and it is checked by snapshot diff.
4. Publish always passes `--no-launch-sequences`. A `dataSource` change on a live trigger is treated as a gated action.
5. Functions can be promoted from verified groups through `groups publish-as-function` (held for approval), which narrows the field notes' "UI only" rule.
6. A **temporal backtest** gives lookalike and scoring plays a behavioral holdout.
7. Each client gets its own `CLAY_CONFIG_HOME` and the ledger checks `workspace.id`, instead of switching workspaces in-session.
8. Rollout starts **verify-first** on an existing hand build.
