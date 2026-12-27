---
title: Reopening a gate with rulings
description: Every way a person rules on a play after it starts. Approve with rulings, reject and approve the replan in one step, accept a Verify or Audit finding, and void a gate that already passed.
---

Gates are where your judgment enters the play, and the engine keeps that judgment on the record. Every approval is a signed file holding a hash of the artifacts you reviewed. If those artifacts change afterwards, the approval no longer counts. Your rulings are written to the play's `feedback/` folder in your own words, and later stages must follow them where they differ from the plan.

This page covers the five moves, from the lightest to the heaviest. To practice them on simulated Clay first, go to [Practice the moves](#practice-the-moves).

| Situation | Command | Where the play goes |
|---|---|---|
| Gate A, the planner asked you something | `gw approve <play> --gate A --comment '<rulings>'` | Build, with your rulings as feedback |
| Gate A, the reading, an answer or the spec is wrong | `gw reject <play> --gate A --to decompose\|research\|spec --comment '<what to change>'` (`Qn: <answer>` lines replace assumed answers) | The stage you name, then every stage after it, then back to Gate A for your review |
| Gate A, the plan is wrong in a way you can state | `gw reject <play> --gate A --comment '<what to change>'` (add a `Plan limit: cap 25 -> 10` line and `--approve` for one numeric limit change) | Plan, then back to Gate A for your review (Build directly only for an approved numeric limit change) |
| Gate B, the draft needs a fix | `gw reject <play> --gate B --comment '<what to fix>'` | Build |
| Gate B, only new test runs are needed (a holdout was added, a row must be re-run) | `gw reject <play> --gate B --to verify [--rows <ids>] --comment '<what to test>'` | Verify, on the draft you reviewed |
| Verify or Audit stopped on something only you can decide | `gw accept <play> --comment '<what you accept and why>'` | On, with your acceptance shown at Gate B |
| Verify or Audit stopped on something you rule must be fixed | `gw accept <play> --fix all\|<ids> --comment '<ruling>'` | Build, with those findings and your ruling; Gate B shows them as sent to Build until a later passing run confirms them fixed |
| A passed gate turned out wrong | `gw reopen <play> --gate A\|B --comment '<rulings>'` | Plan (A) or Build (B) |

## 1. Rulings at Gate A

When the planner hits a decision that's yours, it asks instead of guessing. Requirements Research couldn't resolve show as **blocked** in `gw show`. Either way, the gate tells you:

```text
$ gw show acme/rule-01
…
the planner needs your ruling (needs-ruling.md):
  # Decisions at Gate A

  Answer each by its number, with an option's name or your own words, like `1: seed-ae`. `1: as recommended` takes the recommendation. Greenware shows you some answers once more before they count: your own words, a plain yes the plan doesn't tie to its recommendation, and an option whose text could mean a no or a wait. The questions and options are the planner's words.

  1. Who approves a candidate? (`approver`)
     - Recommended (builds this version): `seed-ae` The AE of the seed account
     - Or (builds this version): `territory-owner` The owner of the candidate's territory
…
next: gw approve acme/rule-01 --gate A --comment "<your rulings>"
```

A plain approval is refused, because approving past an open question would drop it:

```text
$ gw approve acme/rule-01 --gate A
gw: Gate A has decisions only you can make: the planner's questions in needs-ruling.md. Nothing was approved. Still open: 1. Who approves a candidate? (recommended: The AE of the seed account). To approve, taking the recommendation where you gave no ruling: gw approve acme/rule-01 --gate A --comment "all as recommended" --expect 4bdb7d13…. Change any answer first: --comment "<number or key>: <your ruling>". To replan instead: gw reject acme/rule-01 --gate A --comment "<what to change>".
```

Every question needs an answer: an option's name, `as recommended`, or your own words, which `gw` shows back and takes only with `--as-is`. It does the same with a plain `yes` unless the plan says that means its recommendation, and with an option whose text could mean a no or a wait. With several, rule on the ones you'd change and end with `rest as recommended`. Two ways forward:

```bash
# The plan is right once your rulings are applied: approve with them. Build follows the rulings where they differ from plan.md.
gw approve acme/rule-01 --gate A --comment '1: territory-owner'

# The rulings change the plan: replan, and review the new plan at Gate A.
gw reject acme/rule-01 --gate A --comment 'Seed AE approves; fit threshold 65'
```

`--approve` takes one kind of ruling: an exact numeric limit change, written as its own comment line (`Plan limit: cap 25 -> 10`; `max` and `batch size` also work). The replan is approved in your name, citing the ruling, only if it makes exactly that change (an `Estimate:` line, when the plan has one, may change with it) and nothing else. A prose ruling asks for a change, so a replan that left the plan as it was has ignored it: `gw reject … --approve` with a prose ruling is refused up front, and nothing changes. `--approve` is refused the same way when the plan needs a decision of its own from you: a question at Gate A has no answer yet or one other than the recommendation, gold data is missing, a requirement is still blocked, or the plan asks for extra fields, a field-map exception, an existing table, a new signal or a to-do only you can do. Any other change, validation retry, new ruling, and new fields, audiences or assertions require a fresh Gate A decision, and the gate's status says why your `--approve` didn't apply. If Clay is unavailable while it is applied, it stays standing and `gw run <play>` tries it again. A numeric limit change approved this way looks like:

```bash
gw reject acme/rule-01 --gate A --comment 'Plan limit: cap 25 -> 10' --approve
```

When the replan doesn't qualify, the play stops at Gate A as usual and the reason is at the **end** of the status line `gw show` prints, after the requirements and warnings: `· your --approve did not apply: <why>`. Read the new plan and decide there.

```json
{ "gate": "A", "decision": "approved", "by": "<you>",
  "comment": "Approved by ruling (--approve, 2026-11-28T22:30:10.442Z): Plan limit: cap 25 -> 10",
  "artifactHash": "766c6eeb…", "mac": "1fce9036…" }
```

Good rulings are short, numbered to match the questions, and testable: "1: seed AE. 2: threshold 65. 3: no competitor variant." A bare "ok", "yes" or "fine" is refused, for a ruling and for a waiver reason alike. Where your answer to a Clarify question contradicts a client standard, the requirement shows as blocked (with the conflict named) and the ruling is yours. A requirement that was blocked and isn't any more needs a ruling that names its key.

## 2. Fixes at Gate B

Gate B approves publishing one exact snapshot. Reject to Build for a workflow edit, to Plan for a changed contract, or to Verify for fresh tests on a test-mode draft. To have exact rows tested again, name them with `--rows` (`gw reject acme/rule-03 --gate B --to verify --rows wfts_21,wfts_22 --comment '…'`); a row id in the comment is only words. Each rejection counts toward the loop budget:

```bash
gw reject acme/rule-03 --gate B --comment 'Rep task due next business day, not same day'
```

`--approve` never applies at Gate B. Publishing always needs your explicit approval:

```text
$ gw reopen acme/rule-02 --gate B --comment '…' --approve
gw: --approve applies to Gate A only; Gate B (publishing) always needs your explicit approval
```

## 3. Accepting a finding

Verify fails an assertion it can't fix itself, or Audit raises a `needs_human` finding: the play stops (`manual`, "Needs a human: …"). If you accept the finding, say what and why:

```bash
gw accept acme/champions-01 --comment 'A7 can'\''t be tested before the first production batch; we run it supervised with the switch OFF'
```

Your acceptance is recorded in your name and shown at Gate B. Accepting covers only what needs a human. Defects the stage could fix itself still go back to Build, with your ruling beside them. Accepting never waves them through.

If you rule that a finding must be fixed instead, add `--fix` with `all` or the ids `gw show` lists (`A7` at Verify, `F1`, `F2` … at Audit). Those findings go back to Build with your comment as the ruling, and Gate B shows which were which. A needs-a-human finding you don't name isn't accepted: it waits for your ruling, and the stage stops on it again after Build. Accept it then, or in a separate `gw accept` without `--fix`. The round counts against `maxBuildLoops`, and it is refused when none is left (a plain `gw accept` is refused then too while Build could still fix a failure: `gw retry <play> --from build` starts a fresh budget):

```bash
gw accept acme/champions-01 --fix F2 --comment 'F2 is a build defect: skip the CRM write when the lookup failed.'
```

## 4. Reopening a gate that already passed

Sometimes the problem shows up late. Verify finds the approved contract was wrong, or the budget runs out. `gw reopen` voids the passed gate with a signed `rejected` record that gives your reason, writes your rulings as feedback, and sends the play back to Plan (Gate A) or Build (Gate B).

On the twin, with `maxCreditsPerPlay: 10`, Verify's first test row runs, because nothing has been measured yet. It costs more than the limit, so nothing else starts:

```text
{"error":{"code":"budget_exhausted","message":"play acme/rule-03 has spent 15 of its 10 credit budget; ask a human to raise maxCreditsPerPlay"}}
```

Reopen Gate A with your ruling:

```bash
gw reopen acme/rule-03 --gate A --comment 'Fit threshold 65; keep the cap'
```

The play replans and stops at Gate A for your review. Approve the new plan there, and Build and Verify run again. Here Verify blocks again: the limit is already spent, and a new plan doesn't give credits back. Raise `maxCreditsPerPlay` in `factory.yaml`, then pick the play up where it stopped:

```bash
gw retry acme/rule-03
```

The limit is on what Clay metered, checked before each spend-class call, so the run that crosses it still finishes. The next one is refused.

### When reopen refuses

| Message | Why | Instead |
|---|---|---|
| `… is waiting at Gate A, so there is nothing to reopen` | The play is at the gate | `gw approve … --comment` or `gw reject …` there |
| `… is at Gate B; reopen is for blocked, manual or stopped plays` | Reopen works only on a play that stopped after the gate: blocked, manual, or by you with `gw stop` | `gw reject <play> --gate B --to plan --comment '<rulings>'` for a replan, or wait for the play to stop |
| `… hasn't passed Gate A yet: …` | Nothing to void, also when you stopped the play at Gate A | Answer the questions, or `gw retry <play>`, then rule at the gate |
| `Reopening a gate needs a comment` | Rulings are the point | `--comment '<rulings>'` |
| `Nothing was approved: … isn't a plain yes` | The comment is neither a yes nor a ruling that starts with a number or key | Start each ruling with what it answers (`1: …`), or pick one of the two commands it prints |
| `Nothing was approved yet: Build would be told exactly this …` | Your answer is your own words, a yes that isn't plainly the recommendation, or an option whose text could mean a no or a wait | Run the command it prints, with `--as-is`, if that says what you mean |
| `… names … which this version can't give` | That option sends the plan back, stops the play or waits | Run the command the message gives for it, or pick another option |
| `--approve can't apply: …` | The ruling has no `Plan limit:` line, Gate A's approval no longer covers the current artifacts, or the plan needs a decision of its own from you (an open question, gold data, a blocked requirement, a new signal and the rest listed in [section 1](#1-rulings-at-gate-a)) | Reopen without `--approve`, then approve the replan at the gate |

## 5. Stopping and resuming

`gw stop <play> --comment 'why'` takes a play off the active board. Nothing advances it until `gw retry`, which puts it back exactly where it was: waiting on questions, at a gate, or blocked. Stopping also withdraws a standing `--approve`, so a later retry never approves a plan you haven't seen.

```bash
gw stop acme/lal-cap --comment 'AE team on offsite until Monday'
gw retry acme/lal-cap
```

## Practice the moves

In [a practice factory](index.md#try-any-recipe-on-the-twin-first), this play goes through a replan, a pause and a Gate B rejection, then publishes on simulated Clay. The practice agents replay a recording, so they don't act on your rulings. You're practicing the commands and seeing where each one sends the play:

<!-- walkthrough: rulings -->

```bash
gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs' --id rule-01
gw answer acme/rule-01 --defaults                 # stops at Gate A
gw reject acme/rule-01 --gate A --comment 'Seed AE approves; fit threshold 65'      # Plan runs again, back to Gate A
gw stop acme/rule-01 --comment 'AE team on offsite until Monday'                    # off the board
gw retry acme/rule-01                             # back at Gate A
gw approve acme/rule-01 --gate A --comment 'looks good' --waive-gold 'Going ahead without past results'
gw reject acme/rule-01 --gate B --comment 'Rep task due next business day, not same day'   # Build runs again, back to Gate B
gw show acme/rule-01                              # read the new Gate B review
gw approve acme/rule-01 --gate B --accept-unverified 'Accepted without confirmation on real records: A2' --ack-no-standards
```

The two extra flags are there because the practice factory has no holdout and no client standards ([why](index.md#what-a-practice-run-shows)).

## Where rulings live

| File | What |
|---|---|
| `plays/<client>/<play>/approvals/` | Signed approval and void records, with the artifact hash |
| `plays/<client>/<play>/feedback/` | Your rulings, rejections, reopen reasons and acceptances, in your words |
| `plays/<client>/<play>/events.jsonl` | `gate.decided`, `gate.reopened` and the rest, in order |
| `clients/<client>/decisions.md` | Decisions that should hold for every future play: record them with `gw client decide` |

If a ruling is really a client-wide rule ("never auto-enroll", "Slack alerts go to #ae-desk"), record it as a decision as well, so the next play doesn't ask:

```bash
gw client decide acme outreach.handoff 'AE rep task with draft attached; never auto-enroll' --note 'ruled on champions-01, Gate A'
```
