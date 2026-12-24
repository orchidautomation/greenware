---
title: Reopening a gate with rulings
description: Every way a person rules on a play after it starts. Approve with rulings, reject and approve the replan in one step, accept a Verify or Audit finding, and void a gate that already passed.
---

**Verification:** verified on the twin (details at the bottom).

Gates are where your judgment enters the play, and the engine keeps that judgment on the record. Every approval is a signed file holding a hash of the artifacts you reviewed. If those artifacts change afterwards, the approval no longer counts. Your rulings are written to the play's `feedback/` folder in your own words, and later stages must follow them where they differ from the plan.

This page covers the five moves, from the lightest to the heaviest.

| Situation | Command | Where the play goes |
|---|---|---|
| Gate A, the planner asked you something | `gw approve <play> --gate A --comment "<rulings>"` | Build, with your rulings as feedback |
| Gate A, the reading, an answer or the spec is wrong | `gw reject <play> --gate A --to decompose\|research\|spec --comment "<what to change>"` (`Qn: <answer>` lines replace assumed answers) | The stage you name, then every stage after it, then back to Gate A for your review |
| Gate A, the plan is wrong in a way you can state | `gw reject <play> --gate A --comment "<what to change>"` (add a `Plan limit: cap 25 -> 10` line and `--approve` for one numeric limit change) | Plan, then back to Gate A for your review (Build directly only for an approved numeric limit change) |
| Gate B, the draft needs a fix | `gw reject <play> --gate B --comment "<what to fix>"` | Build |
| Gate B, only new test runs are needed (a holdout was added, a row must be re-run) | `gw reject <play> --gate B --to verify [--rows <ids>] --comment "<what to test>"` | Verify, on the draft you reviewed |
| Verify or Audit stopped on something only you can decide | `gw accept <play> --comment "<what you accept and why>"` | On, with your acceptance shown at Gate B |
| Verify or Audit stopped on something you rule must be fixed | `gw accept <play> --fix all\|<ids> --comment "<ruling>"` | Build, with those findings and your ruling; Gate B shows them as sent to Build until a later passing run confirms them fixed |
| A passed gate turned out wrong | `gw reopen <play> --gate A\|B --comment "<rulings>"` | Plan (A) or Build (B) |

## 1. Rulings at Gate A

When the planner hits a decision that's yours, it writes `needs-ruling.md` instead of guessing. Requirements Research couldn't resolve show as **blocked** in `gw show`. Either way, the gate tells you:

```text
$ gw show acme/rule-01
the planner needs your ruling (needs-ruling.md):
  # Needs your ruling
  1. The seed AE or the candidate territory owner approves? Recommended: seed AE.
next: Rule on …/needs-ruling.md (or the blocked requirements), then: gw approve acme/rule-01 --gate A --comment "<your rulings>"
      ·  or replan: gw reject acme/rule-01 --gate A --comment "<rulings>"
```

A plain approval is refused, because approving past an open question would drop it:

```text
$ gw approve acme/rule-01 --gate A
gw: Gate A has decisions only you can make: the planner's questions in needs-ruling.md.
    Approve with --comment "<your rulings>" (for example "1-4 as recommended"), or reject with --comment to replan.
```

Two ways forward:

```bash
# The plan is right once your rulings are applied: approve with them. Build follows the rulings where they differ from plan.md.
gw approve acme/rule-01 --gate A --comment "1: seed AE approves, as recommended"

# The rulings change the plan: replan, and review the new plan at Gate A.
gw reject acme/rule-01 --gate A --comment "Seed AE approves; fit threshold 65"
```

`--approve` takes one kind of ruling: an exact numeric limit change, written as its own comment line (`Plan limit: cap 25 -> 10`; `max` and `batch size` also work). The replan is approved in your name, citing the ruling, only if it makes exactly that change (an `Estimate:` line, when the plan has one, may change with it) and nothing else. A prose ruling asks for a change, so a replan that left the plan as it was has ignored it: `gw reject … --approve` with a prose ruling is refused up front, and nothing changes. `--approve` is refused the same way when gold data is missing, `prereqs.json` asks for a field budget waiver or existing tables, or a requirement is still blocked. Any other change, validation retry, new ruling, and new fields, audiences or assertions require a fresh Gate A decision, and the gate's status says why your `--approve` didn't apply. If Clay is unavailable while it is applied, it stays standing and `gw run <play>` tries it again. A numeric limit change approved this way looks like:

```bash
gw reject acme/rule-01 --gate A --comment "Plan limit: cap 25 -> 10" --approve
```

When the replan doesn't qualify, the play stops at Gate A as usual and the reason is at the **end** of the status line `gw show` prints, after the requirements and warnings: `· your --approve did not apply: <why>`. Read the new plan and decide there.

```json
{ "gate": "A", "decision": "approved", "by": "<you>",
  "comment": "Approved by ruling (--approve, 2026-11-28T22:30:10.442Z): Plan limit: cap 25 -> 10",
  "artifactHash": "766c6eeb…", "mac": "1fce9036…" }
```

Good rulings are short, numbered to match the questions, and testable: "1: seed AE. 2: threshold 65. 3: no competitor variant." A bare "ok", "yes" or "fine" is refused, for a ruling and for a waiver reason alike. Where your answer to a Clarify question contradicts a client standard, the requirement shows as blocked (with the conflict named) and the ruling is yours. A requirement that was blocked and isn't any more needs a ruling that names its key.

## 2. Fixes at Gate B

Gate B approves publishing one exact snapshot. Reject to Build for a workflow edit, to Plan for a changed contract, or to Verify for fresh tests on a test-mode draft. Include row IDs in the comment. Each rejection counts toward the loop budget:

```bash
gw reject acme/rule-03 --gate B --comment "Rep task due next business day, not same day"
```

`--approve` never applies at Gate B. Publishing always needs your explicit approval:

```text
$ gw reopen acme/rule-02 --gate B --comment "…" --approve
gw: --approve applies to Gate A only; Gate B (publishing) always needs your explicit approval
```

## 3. Accepting a finding

Verify fails an assertion it can't fix itself, or Audit raises a `needs_human` finding: the play stops (`manual`, "Needs a human: …"). If you accept the finding, say what and why:

```bash
gw accept acme/champions-01 --comment "A7 can't be tested before the first production batch; we run it supervised with the switch OFF"
```

Your acceptance is recorded in your name and shown at Gate B. Accepting covers only what needs a human. Defects the stage could fix itself still go back to Build, with your ruling beside them. Accepting never waves them through.

If you rule that a finding must be fixed instead, add `--fix` with `all` or the ids `gw show` lists (`A7` at Verify, `F1`, `F2` … at Audit). Those findings go back to Build with your comment as the ruling, and Gate B shows which were which. A needs-a-human finding you don't name isn't accepted: it waits for your ruling, and the stage stops on it again after Build. Accept it then, or in a separate `gw accept` without `--fix`. The round counts against `maxBuildLoops`, and it is refused when none is left (a plain `gw accept` is refused then too while Build could still fix a failure: `gw retry <play> --from build` starts a fresh budget):

```bash
gw accept acme/champions-01 --fix F2 --comment "F2 is a build defect: skip the CRM write when the lookup failed."
```

## 4. Reopening a gate that already passed

Sometimes the problem shows up late. Verify finds the approved contract was wrong, or the budget runs out. `gw reopen` voids the passed gate with a signed `rejected` record that gives your reason, writes your rulings as feedback, and sends the play back to Plan (Gate A) or Build (Gate B).

On the twin, with `maxCreditsPerPlay: 10`, Verify's first test row runs, because nothing has been measured yet. It costs more than the limit, so nothing else starts:

```text
{"error":{"code":"budget_exhausted","message":"play acme/rule-03 has spent 15 of its 10 credit budget; ask a human to raise maxCreditsPerPlay"}}
```

Reopen Gate A with your ruling:

```bash
gw reopen acme/rule-03 --gate A --comment "Fit threshold 65; keep the cap"
```

The play replans and stops at Gate A for your review; approve the new plan there, and Build and Verify run again. Here Verify blocked again, because the limit was already spent. Raising `maxCreditsPerPlay` in `factory.yaml` is the human fix for that, and `gw retry` resumes:

```bash
gw retry acme/rule-03
# acme/rule-03  Gate B · gate · Gate B: approve publishing wf_twin110 at snapshot snap_twin126 · 1 assertion unverified
```

The limit is on what Clay metered, checked before each spend-class call, so the run that crosses it still finishes. The next one is refused.

### When reopen refuses

| Message | Why | Instead |
|---|---|---|
| `… is waiting at Gate A, so there is nothing to reopen` | The play is at the gate | `gw approve … --comment` or `gw reject …` there |
| `… is stopped; reopen a gate only on a blocked or manual play` | You took it off the board with `gw stop` | `gw retry <play>` puts it back where it was, then reopen |
| `… is gate` / `… is ready` | Reopen works only on a play that stopped for a human (blocked or manual) after the gate | Wait for it to stop, or rule at the next gate |
| `… hasn't passed Gate A` | Nothing to void | Answer the questions, or `gw retry` |
| `Reopening a gate needs a comment` | Rulings are the point | `--comment "<rulings>"` |
| `Nothing was approved: … isn't a plain yes` | The comment is neither a yes nor a ruling that starts with a number or key | Start each ruling with what it answers (`1: …`), or pick one of the two commands it prints |
| `--approve can't apply: …` | The ruling has no `Plan limit:` line, Gate A's approval no longer covers the current artifacts, or gold data, a field budget request, existing tables or a blocked requirement need your own decision | Reopen without `--approve`, then approve the replan at the gate |

## 5. Stopping and resuming

`gw stop <play> --comment "why"` takes a play off the active board. Nothing advances it until `gw retry`, which puts it back exactly where it was: waiting on questions, at a gate, or blocked. Stopping also withdraws a standing `--approve`, so a later retry never approves a plan you haven't seen.

```bash
gw stop acme/lal-cap --comment "AE team on offsite until Monday"
gw retry acme/lal-cap
```

## Where rulings live

| File | What |
|---|---|
| `plays/<client>/<play>/approvals/` | Signed approval and void records, with the artifact hash |
| `plays/<client>/<play>/feedback/` | Your rulings, rejections, reopen reasons and acceptances, in your words |
| `plays/<client>/<play>/events.jsonl` | `gate.decided`, `gate.reopened` and the rest, in order |
| `clients/<client>/decisions.md` | Decisions that should hold for every future play: record them with `gw client decide` |

If a ruling is really a client-wide rule ("never auto-enroll", "Slack alerts go to #ae-desk"), record it as a decision as well, so the next play doesn't ask:

```bash
gw client decide acme outreach.handoff "AE rep task with draft attached; never auto-enroll" --note "ruled on champions-01, Gate A"
```

## Verification

**Verified on the twin** (isolated factory). With a `needs-ruling.md` placed in the play folder by hand, `gw show` printed it and `gw approve --gate A` without `--comment` was refused with the message above (re-checked on v0.12.0). `gw reject --gate A --comment … --approve` replanned and approved in one step on an earlier release (the signed approval's comment is quoted above). On v0.12.0 the scripted runner's replan rewrites `plan.md` from its recording instead of making the one limit change, so the same command replanned and stopped at Gate A with `your --approve did not apply: Outside the ruling's scope: plan.md.` A real planner that makes only the limit change gets the one-step approval.

`gw accept` and `gw accept --fix` (an earlier release, not re-run on v0.12.0): the twin's scripted Audit never stops for a human, so an `audit.json` with two `needs_human` findings was placed by hand and the play set to `manual` at Audit through the engine (the test in `test/cli.test.ts`). `gw show` listed F1 and F2, `gw accept --fix f1 --comment …` sent F1 to Build with the ruling, Build, Verify and Audit ran again on the twin, and the play reached Gate B with "1 finding accepted by a person · 1 fixed on a person's ruling".

Re-checked on v0.12.0: with `maxCreditsPerPlay: 10`, Verify blocked with the message above; `gw reopen --gate A --comment …` replanned to Gate A; approving blocked Verify again; raising the cap and `gw retry` reached Gate B. `gw reopen --gate B --approve` and `gw reopen` on a stopped play were refused as shown, and `gw stop` then `gw retry` put the play back at Gate A.

**Not run:** a real Verify or Audit agent stopping for a human, and a real planner writing `needs-ruling.md` itself or applying a `Plan limit:` ruling.
