---
title: Model and effort tuning
description: Spend model tokens where judgment decides the play (the contract, the plan, the independent check) and save them everywhere else. The tier knobs, the per-stage models and gw models added in v0.8.0, and how to measure what a play cost.
---

**Verification:** re-checked on v0.12.0 on the twin, with the cost query run on real headless stages (details at the bottom).

A play has two bills. **Clay credits** pay for data and actions (`maxCreditsPerPlay`, the plan's cost estimate, Gate A's budget). **Model tokens** pay for the stage agents: every stage runs Claude Code under your own login. This page is about the second bill. The first is in each play recipe's "Cost levers".

## Where the tokens go

Each stage runs on a tier. A stage key for effort wins over its tier:

| Stage | Tier | What it decides | Recommendation |
|---|---|---|---|
| Decompose | strong | How your idea is read, and which blueprint | Default. A misread wastes everything after it, but you correct it with `gw answer … reading` |
| Clarify | strong | What to ask you, and what to answer from your files | Default |
| Research | mid | Requirements from standards, decisions, workspace facts and the web | The cheapest place to save: low effort |
| Spec + Contract | strong | The pass/fail contract | **Spend here.** A weak contract makes Verify meaningless |
| Plan | strong | The graph, the cost, the standards mapping | **Spend here** |
| Build | mid | Clay CLI calls, read back after every edit | Default. Mostly mechanical, and the engine validates the graph |
| Verify | mid | The independent check on real records and holdouts | Keep at medium or above. It's the one agent that grades the others |
| Audit | mid | A last review of the snapshot | Default |
| Document | mid | `deliverables/README.md` | Cheap: low effort |

Outside the pipeline: `gw client research` (client onboarding) runs on the strong model, and `gw client functions` (the function shortlist) and the Herdr maestro run on the mid model.

The recommendations are judgment calls, not measurements. Measure your own (below).

## The tier knobs (every release)

```yaml
models:
  strong: opus     # decompose, clarify, spec, plan; also gw client research
  mid: sonnet      # research, build, verify, audit, document; also the shortlist and the maestro
agents:
  effort:          # Claude Code --effort: low | medium | high | xhigh | max
    strong: medium
    mid: medium
    plan: high     # a stage key wins over its tier
    verify: high
```

- **`models.strong` and `models.mid`** are passed to `claude --model`. Aliases like `opus` and `sonnet` work, as do full model ids.
- **`agents.effort`** takes a tier or a stage id. Lower effort means less thinking per turn: faster and cheaper.
- **One-off model overrides:** `gw client research <id> --model <m>` and `gw client functions <id> --model <m>` take a model for that run only.
- **Fewer retries:** `maxStageAttempts` (default 2: one retry with the validation errors, then the play stops for you) and `maxBuildLoops` (default 3). Each retry or loop is a full stage run.
- **Fewer questions:** `maxQuestionsPerRound` caps Clarify's open P1/P2 questions; past the cap, `questions.json` fails validation, so Clarify assumes the rest with their defaults and Gate A lists them. It never caps P0s: every question that changes the graph, an assertion, a destination or the budget is asked. `maxClarifyRounds: 1` saves the follow-up run Clarify otherwise makes after you type answers (the default is 2 rounds).

If you're still on v0.7.0, three gotchas apply; all are fixed from v0.8.0, so on a current release skip this list:

1. **A typo in `agents.effort` is silently ignored.** `verfy: high` loads fine and changes nothing. Check spelling against the stage ids above.
2. **`effort.research` also sets client research.** `gw client research` reads `effort.research`, then `effort.strong`, so tuning the Research stage tunes onboarding too.
3. **The maestro gets no `--effort`.** It runs on `models.mid` with Claude Code's own default.

Three starting profiles are in [`examples/factory/`](https://github.com/orchidautomation/greenware/tree/main/examples/factory/):

| File | For | What it changes |
|---|---|---|
| `cheap.yaml` | SMB clients, exploratory plays | Sonnet on both tiers, low effort on mid stages except Verify, 3 P1/P2 questions a round, 1 Clarify round, 2 build loops, 150-credit ceiling |
| `careful.yaml` | Enterprise clients, plays that send or write | Opus on strong, high effort on Spec, Plan, Verify and Audit, 300-credit ceiling |
| `agency.yaml` | Many clients in Herdr | High effort on Plan, a named Herdr session, 250-credit ceiling |

Copy one over your `factory.yaml` and keep your own `runner` and `clay` lines. These settings are per factory, so clients that need different ones belong in different factories ([One factory, many clients](08-agency-many-clients.md#one-factory-or-several)).

## Per-stage models and `gw models` (v0.8.0)

> **New in v0.8.0** ([PR #17](https://github.com/orchidautomation/greenware/pull/17)). On v0.7.0, any `models` key other than `strong` and `mid` is silently dropped; run `gw upgrade`.

`models` and `agents.effort` accept the same keys: a tier (`strong`, `mid`), any stage that runs an agent (`decompose`, `clarify`, `research`, `spec`, `plan`, `build`, `verify`, `audit`, `document`), or one of the three agents outside the pipeline: `onboarding` (`gw client research`), `shortlist` (`gw client functions`) and `maestro` (the Herdr play pane). An agent's own key wins over its tier's.

```yaml
models:
  strong: opus
  mid: sonnet
  verify: haiku        # just Verify on a cheaper model
  document: haiku
agents:
  effort:
    strong: medium
    mid: medium
    plan: high
    onboarding: high   # client research, separate from the Research stage at last
```

`gw models` shows what every agent runs with and which key set it, before anything runs. Here it is for `examples/factory/cheap.yaml` with its `document: haiku` line uncommented:

```text
agent       tier    model   from                  effort  from
verify      mid     sonnet  models.mid (tier)     medium  agents.effort.verify
document    mid     haiku   models.document       low     agents.effort.mid (tier)
…
```

Typos now fail loudly. Every `gw` command that loads the factory exits 1:

```text
gw: factory.yaml in ~/factory is invalid: agents.effort.verfy: unknown key "verfy"; use strong or mid,
    a stage (decompose, clarify, research, spec, plan, build, verify, audit, document) or onboarding, shortlist, maestro
```

v0.8.0 also prints the failing path for any invalid `factory.yaml`, where v0.7.0 printed only `invalid: [`. Gate and Publish keys (`gate_a`, `gate_b`, `publish`) are rejected because they run no agent. `effort.research` keeps setting client research until you set `onboarding`, and `gw models` marks that row `(legacy; set onboarding)`.

## Measure what a play cost

With the headless runner, each stage's `agent.result` event carries Claude Code's reported cost. Sum it per stage from the play's event log:

```bash
jq -s 'map(select(.type == "agent.result"))
       | group_by(.stage)
       | map({stage: .[0].stage, runs: length, usd: (map(.data.costUsd // 0) | add)})' \
   ~/factory/plays/acme/lookalikes-01/events.jsonl
```

On a twin factory with the headless runner, a stacked-signals idea stopped at Clarify had spent this much:

```json
[ { "stage": "clarify", "runs": 1, "usd": 0.58 },
  { "stage": "decompose", "runs": 1, "usd": 0.47 } ]
```

`runs` counts attempts, so retries and build loops show up. If Build has 4 runs and Verify 4, the problem is usually the contract (Spec), not Build's effort. Spend more at Spec or Plan, not at Build.

A tuning loop that works (or measure the change on replayed plays instead of spending real ones: [Compare configurations with `gw bench`](#compare-configurations-with-gw-bench)):

1. Run a play on the defaults and record the per-stage cost and runs.
2. Lower one stage (Research or Document first).
3. Run a comparable play. If that stage's runs went up (validation failures, more loops), the saving was false: put it back.
4. Never lower Verify below medium to save money. Its whole value is being right when the builder is wrong.

## Compare configurations with `gw bench`

The tuning loop above spends real plays: you change a stage, run a comparable play, and hope the two are comparable. `gw bench` replays the same recorded plays on the twin under each configuration you name and prints the results side by side, so a change to `models` or `agents.effort` (or to a prompt in `prompts/stages/`) is measured on the same inputs.

It's a command and a folder. A suite is `<factory>/benchmarks/<suite>/suite.yaml`:

```yaml
schema: greenware.bench/v1
description: "Does Plan on sonnet at high effort change the result?"
start: spec              # the first measured stage; every stage before it replays from the recording
end: verify              # the last measured stage, inclusive
runner: headless         # headless (real claude -p runs) or scripted; GW_RUNNER wins
trials: 1                # per play and configuration; --trials wins
plays:
  - name: lookalikes     # lowercase letters, digits, dashes; unique in the suite
    recording: builtin:lookalikes   # or a folder inside the suite, e.g. recordings/acme-lookalikes
configurations:
  default: {}            # {} is what your factory.yaml runs today
  plan-mid:
    models: { plan: sonnet }
    agents: { effort: { plan: high } }
```

Each configuration lays its `models` and `agents.effort` keys over your factory's own, with the same keys and the same unknown-key errors as `factory.yaml` (a `plann` typo fails the suite before anything runs). Nothing else changes between configurations, so a difference in the table is the setting you changed.

A **recording** is a folder with a `recording.yaml`: the idea, the client, which twin workspace to start in, and optionally a bundled scripted scenario (`scenario: lookalikes`) that supplies the stages the folder doesn't record. A stage folder you add (`plan/plan.md`, `plan/workflow.mmd`, …) has the shape of `fixtures/scripted/<scenario>/<stage>/` and replaces that stage of the scenario whole. Optional `CLAUDE.md` is the client's context and `gold/` its holdouts.

```yaml
schema: greenware.bench-recording/v1
idea: lookalikes off last 45 days of closed-won, routed to AEs
client: { id: acme, name: Acme, domain: acme.com }
deliverable: workflow    # the pipeline `start` and `end` are checked against
twin: seeded             # seeded | empty
scenario: lookalikes
```

`builtin:lookalikes` ships with Greenware: the idea `gw demo` runs. Recording a play of your own (`gw bench record`) isn't there yet, so your own recordings are written by hand in this format for now.

Run it:

```bash
gw bench run lookalikes-bench
```

This is the output of `fixtures/bench/suites/lookalikes-bench` in the Greenware repository (the suite above, with `runner: scripted`, copied into a twin factory's `benchmarks/` folder). The scripted runner spends no tokens and reports no cost, so `COST` is `–` and the two configurations differ only in the settings the file records. It proves the harness, and it's the table's shape:

```text
gw bench lookalikes-bench · 1 play × 2 configurations × 1 trial · runner scripted · spec → verify

CONFIG    STAGE   MODEL          1ST PASS  ATTEMPTS  LOOPS  P/F/U  CREDITS  COST  TIME  STOPPED
default   spec    opus·medium    1/1       1         –      –      –        –     0.0s
default   plan    opus·medium    1/1       1         –      –      40       –     0.1s
default   build   sonnet·medium  1/1       1         0      –      15       –     0.2s
default   verify  sonnet·medium  1/1       1         –      3/0/1  –        –     0.2s
plan-mid  spec    opus·medium    1/1       1         –      –      –        –     0.0s
plan-mid  plan    sonnet·high    1/1       1         –      –      40       –     0.1s
plan-mid  build   sonnet·medium  1/1       1         0      –      15       –     0.2s
plan-mid  verify  sonnet·medium  1/1       1         –      3/0/1  –        –     0.2s

default: 1 completed, 0 failed (1 trial)
plan-mid: 1 completed, 0 failed (1 trial)
✓ every trial completed
Results: benchmarks/lookalikes-bench/results/2026-12-11T19-05-21Z.json
```

How to read it, one row per configuration and measured stage:

| Column | What it counts | Where it comes from |
|---|---|---|
| `MODEL` | the model and effort that configuration resolved for the stage | `agentSettings`, the same as `gw models` |
| `1ST PASS` | trials whose first attempt at the stage passed the engine's validators, out of the trials that reached it | `attempts` in each play's `state.json` |
| `ATTEMPTS` | mean attempts per trial that reached the stage (a retry after a failed validation is a second attempt) | the same |
| `LOOPS` | Build only: loops back to Build from Verify or Audit | `buildLoops` |
| `P/F/U` | Verify only: contract assertions passed, failed, unverified | `verification.json` |
| `CREDITS` | Plan: the plan's own credits per run. Build: Clay's price of the built draft per run | `plan.md`'s estimate, the draft snapshot |
| `COST` | summed `costUsd` of the stage's agent runs (headless only) | `agent.result` events in `events.jsonl` |
| `TIME` | wall time of the stage's attempts | attempt start and end times |
| `STOPPED` | trials that ended at this stage: `manual`, `blocked`, or `error` (a gate refusal, or the bench's 100-step limit) | the play's final status |

Nothing is scored by a model: every column is read from what the engine already recorded, and `gw bench` never judges prose. A change is worth keeping when `1ST PASS` and `ATTEMPTS` hold, `P/F/U` and `LOOPS` don't get worse, and `COST` or `TIME` goes down. One trial per play is a sample of one, so raise `trials`, or add plays, before believing a small difference.

A trial that ends `manual` or `blocked` is a result, not a crash: it counts as a failed trial, shows in `STOPPED`, and the other trials still run. `failures-bench`, in `fixtures/bench/suites/` of the Greenware repository, holds one play that completes, one whose Spec never validates and one whose Build stops on a to-do only a person can do:

```text
gw bench failures-bench · 3 plays × 1 configuration × 1 trial · runner scripted · spec → verify

CONFIG   STAGE   MODEL          1ST PASS  ATTEMPTS  LOOPS  P/F/U  CREDITS  COST  TIME  STOPPED
default  spec    opus·medium    2/3       1.33      –      –      –        –     0.1s  manual 1
default  plan    opus·medium    2/2       1         –      –      40       –     0.2s
default  build   sonnet·medium  1/2       1         0      –      15       –     0.2s  blocked 1
default  verify  sonnet·medium  1/1       1         –      3/0/1  –        –     0.2s

default: 1 completed, 2 failed (3 trials)
✗ default · broken-spec #1: manual at spec: Spec + Contract failed validation 2 times: attempt 2 …
✗ default · blocked-build #1: blocked at build: Build stopped on your to-do signal.news. · do thi…
Results: benchmarks/failures-bench/results/2026-12-11T19-05-22Z.json
```

A recording that doesn't replay up to `start` (its plan is invalid, say) is a **setup failure**, not a configuration failure: it's reported as `setup failed` with the reason, and `gw bench run` exits `1` after writing the results.

**Cost.** Scripted runs are free. A headless bench starts one `claude -p` agent per measured stage, per play, per configuration, per trial, under your own Claude login, plus the retries and loops that follow. `gw bench run` prints that estimate first and refuses a headless bench above 10 stage agents unless you add `--yes`. Start narrow: `start: plan`, `end: plan`, two configurations, three plays.

**Safety.** Every trial runs in a throwaway twin factory in the OS temp folder, with its own signing secret and twin workspace, and is deleted afterwards (`--keep` leaves it, and records the path as `keptAt`). The bench refuses a factory that runs Clay live, whatever the suite says; to bench from a live factory run `GW_CLAY=twin gw bench run <suite>`, which doesn't edit `factory.yaml`. Your plays, clients and ledger are never read or written. Results land in `benchmarks/<suite>/results/<UTC time>.json`, which you can commit; `gw bench list` shows each suite's newest. `gw bench` never changes `factory.yaml`: it reports, and you decide.

Two caveats. Replayed stages before `start` are recorded, not run, so a bench measures `start` onwards and says nothing about earlier stages. And the twin isn't Clay: it checks that a stage produces artifacts the engine accepts and a build the twin runs, not that real data behaves.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| A stage tuned to `low` keeps going `flawed` | Not enough thinking to produce a valid artifact | Put it back to its tier; check `runs` in the cost query |
| Build loops 3 times on the same assertion | The contract or plan is the problem, not Build | Raise effort on Spec and Plan, or reopen Gate A with a ruling |
| A setting has no effect (v0.7.0) | A typo, or a per-stage `models` key that v0.7.0 drops | Spelling; per-stage models need v0.8.0 |
| Onboarding got slower after you tuned Research (v0.7.0) | `effort.research` also sets client research | Expected in v0.7.0; v0.8.0 adds `onboarding` |
| `costUsd` missing in the events | The scripted runner (twin) reports none; the figure comes from `claude -p`'s result | Measure with the headless runner |
| `gw bench` says it never touches a live Clay workspace | The factory runs Clay live; every trial runs on the twin regardless | `GW_CLAY=twin gw bench run <suite>` |

## Verification

**Verified on the twin (v0.7.0):** all three `examples/factory/*.yaml` load with v0.7.0's `loadFactory` and give the models, effort, ceilings and Herdr settings described; an `agents.effort.verfy` typo loaded silently into the effort map; a `models.document` key was dropped. The cost query ran on a twin play's `events.jsonl`: it grouped `agent.result` per stage, with `usd` 0, because the scripted runner reports no cost. The tier per stage is from `src/core/pipeline.ts`, the effort resolution from `src/core/engine.ts`, and the client research, shortlist and maestro behavior from `src/core/onboard.ts`, `src/core/functions.ts` and `src/herdr/maestro.ts`.

**Verified against PR #17 head `918a69e`** (a `git archive` of the branch, run on a twin factory): `gw models` for each example file, the `document: haiku` output above, and the `verfy` error with exit 1.

**Verified on `main` after PR #17 merged** (twin factory): `examples/factory/cheap.yaml` with `document: haiku` uncommented gives the `gw models` rows above (verify `agents.effort.verify`, document `haiku models.document`), and a `models.verfy` key exits 1 with the unknown-key message.

**Re-checked on v0.12.0** (twin factory): the stage tiers above match `src/core/pipeline.ts`; `gw models` on the default factory shows every agent on its tier; `examples/factory/cheap.yaml` with `document: haiku` uncommented gives the `verify` and `document` rows above; an `agents.effort.verfy` typo exits 1 with the unknown-key message; and `agents.effort.research: low` sets both `research` and `onboarding`, the latter marked `(legacy; set onboarding)`. The cost query ran on the `events.jsonl` of a play whose Decompose and Clarify ran headless (`claude -p`), giving the figures above.

**`gw bench` (this release):** the two tables above are the output of `gw bench run lookalikes-bench` and `gw bench run failures-bench` on a twin factory with the scripted runner, from this checkout's source; two consecutive runs of the first gave the same results file apart from `startedAt`, `finishedAt` and `wallMs`.

**Not run:** a whole play on the headless runner, so no measured savings from a profile, and `gw bench` with the headless runner on real `claude -p` agents (the `COST` column is filled from `agent.result` events there; a test drives it with a stand-in `claude` that reports a cost).
