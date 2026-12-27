# The last checks before a release

What tests on a server can't settle: it needs your Mac, a real Herdr or live Clay. One script runs all of it, in three parts, in any order. It shows every Clay command before it sends it and waits for a typed `yes`; Enter is a no. It goes on after a failure, and running a part again replaces its results.

```sh
bun scripts/release-checks.ts a                     # your Mac: no Clay login, no credits, about 12 minutes
bun scripts/release-checks.ts b --client <id>       # live Clay, read only: about 9 minutes, no credits expected
bun scripts/release-checks.ts c --client <test-id>  # live Clay, throwaway workflows: about 11 minutes, at most 6 credits
bun scripts/release-checks.ts show                  # what is settled so far
```

**Before you start.** Check out the commit you are about to release, then `git fetch --tags && bun install`. For B, pick a client with Salesforce connected in Clay. For C, pick a client of its own whose login opens a **test workspace**, where you are an admin (only an admin can delete a workflow). Add `--factory <path>` when `gw` doesn't find the right factory by itself. B and C show the workspace and go on only when you type the client's name.

**Afterwards.** Hand `.agent-artifacts/release-checks/results.json` to an agent. Each check is there as pass, fail or "couldn't tell", with what to do about it and Clay's answer trimmed; emails, names, ids, keys and row data are left out. A "couldn't tell" isn't a pass.

## Part A: on your Mac

You are needed for A6 to A9; the rest runs alone. `--only A1,A8` runs just those.

| Check | What | You do | Settles |
| --- | --- | --- | --- |
| A1 | A killed run shows within 2 seconds | Nothing | The board and the play window notice a dead run (#349, #358) |
| A2 | Closing a terminal on a half-typed answer | Nothing | Nothing half-typed is saved (#349, #362) |
| A3 | The installer on a clean folder | Nothing | A new user can install this commit |
| A4 | The installer over v0.20.1 | Nothing | An update leaves the factory as it was |
| A5 | Upgrading from v0.20.1 with a play open at each gate | Nothing | Open plays finish on the new version (#354, #340) |
| A6 | A desktop notice from a run you start | Say if it appeared | macOS shows the notice (#356) |
| A7 | A desktop notice from a scheduled run | Say yes to one crontab line, taken out again | The documented cron line reaches the desktop (#356) |
| A8 | Sleep and wake during a run | Put the Mac to sleep for a minute | A run that slept goes on, once (#360) |
| A9 | The board and popups in a real Herdr | Open the session it prints, answer 5 questions | Popups, windows and `gw resume` (#354, #362, #364) |

A9 uses the installed `gw`, so install the build you are releasing first.

## Part B: live Clay, read only

| Check | What | Settles |
| --- | --- | --- |
| B1 | Won deals in Salesforce, by date | The query every plan is told to write works (#357) |
| B2 | NOT IN (SELECT …) when some IDs are blank | Whether blank IDs empty the answer (#365) |
| B3 | Record types and owners in Salesforce | A plan can look them up instead of guessing (#357, #369) |
| B4 | Who owns the deals Clay holds | `gw client reps` reads the right field (#369) |
| B5 | Clay users linked to CRM owners | Whether Clay can name a rep (#369) |
| B6 | Yes/no, number and date filters on an audience count | Clay takes them and counts right (#350, #355) |
| B7 | The settings of an agent step | `gw` can tell a tool that reads from one that writes (#347) |
| B8 | The steps of a published function | `gw` can see whether a test would send something (#343) |
| B9 | This build's own reading commands | Reps, audience map and sheet match what you know (#369, #355, #359) |
| B11 | Whether not in counts records with a blank field | A cut by `not in` keeps the blank ones, as `gw` tells people (#359) |
| B10 | The credit balance, before and after Part B | Part B was free; data and action credits come apart |

Clay's help says a Salesforce query "consumes credits", though its catalog should price one at 0. The script shows the catalog's price before the first query: if it isn't 0, say no.

## Part C: live Clay, on throwaway workflows

It makes three workflows and one saved audience, all named `[GREENWARE CHECK] … (safe to delete)`, and removes them at the end by exact id. Their steps are code only: nothing in them can send. **The most it can cost is 6 credits:** at most 7 runs, and none starts that could take it past 6 by Clay's estimate or by what Clay charged for a run before. Expect 0, because code steps are free.

| Check | What | Settles |
| --- | --- | --- |
| C1 | What Clay shows of a held test | `gw` can recognise its own test and find its run (#340, #347) |
| C2 | Whether sourceRunId is ever null | `gw` knows everything in a held step test, and takes null for "none" (#340, #343, #368, #369) |
| C11 | What Clay returns for a step test that fails | A failed test can be found: its run, its status, its place in the run list (#387) |
| C3 | A publish Clay refuses | The play goes back to Build by itself (#354) |
| C4 | Whether an unpublished workflow can still run | "Not published" means "off" (#361) |
| C5 | An edit made after the approval was asked for | What you approved is what goes live (#354, #343) |
| C6 | Pausing and resuming | `gw pause` really stops a play (#361) |
| C10 | Whether a snapshot shows a code step's code | `gw resume` and `gw action` can read an older function's opt-out list (#361, #392) |
| C7 | A schedule reads back as it was written | `gw check` won't report a change nobody made (#361) |
| C8 | An audience's date keeps its milliseconds | A later update passes its own check (#350) |
| C12 | A Repeat that ignores errors, with one failing item | The item is left out of what the next step gets (#387) |
| C9 | Everything this script made is gone | Nothing is left in the workspace |

If the workspace holds any other workflow, it asks once more before writing. If C is cut off, run it again: it removes what is left first. The checks run in the order above. C1, C2 and C5 need Clay to ask for approval, which it does unless your approval tier was loosened.

## By hand: a Slack step with nobody to send to (#369)

**The question:** when a Slack message step's required recipient is empty, does it stop and send nothing? The script doesn't try it: if the answer is no, somebody has already got the message.

**What to look at**, only in a Slack workspace where you are the only member, connected to the test workspace in Clay:

1. In a draft, add one Slack direct message step (`slack-send-message-to-dm`). Set the recipient type to email, take the recipient from an input, and write "test, ignore" as the text. Don't publish it.
2. Look at the price Clay shows for the step. It isn't part of the 6 credits above.
3. Test the step once with that input empty. **Yes** is a failed step that names the missing recipient, and no new message anywhere in Slack, your own messages included.
4. Delete the draft.

**If the answer is no**, or you skip this: take `slack-send-message-to-dm recipient` out of `STOPS_EMPTY` in `src/core/send-to.ts` (#369). Build then wants a condition in front of the step, as it does for email, and the question no longer matters.

## Left out, and why

- **An agent can do it without you:** planning with a real model and Gate A in everyday words (#346, #368); the network off for two minutes (#360).
- **Something else catches it:** the shape of a CRM lookup inside a workflow (#369); Verify fails before anything goes live.
- **It wouldn't change what we ship:** `gw resume` after a reboot by cron (#354); pausing the other trigger kinds (#361).
