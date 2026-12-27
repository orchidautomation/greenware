# The last checks before a release

**Run this on the merged release commit,** the one you are about to tag, not on a pull request's branch. Results count for one commit only. To try it on the branch first, see [the end of this page](#before-the-release-from-a-branch).

About 40 minutes, on your Mac. You need three things: this repository, a Clay client with Salesforce connected (step 3), and a Clay client whose workspace is only for tests, where you are an admin (step 4).

**What it costs.** Steps 2 and 3 should cost nothing. Step 4 should cost nothing either, and it starts no run that could take it past 6 credits by Clay's own prices. If Clay charges a run more than its price, that shows only afterwards: then step 4 can end above 6, and it starts no more runs once it sees that. If the workspace has no budgets, it says so: then Clay's own spending limit isn't in place, and only the script's count holds.

Every command that changes something is shown before it is sent. Type `yes` to run it. Enter alone means no, and only skips that one check. One thing step 4 does without asking: when Clay holds something of the script's own that it no longer needs, it says no to that request with `clay approvals deny`, so nobody can approve it later.

## 1. Install the commit you are about to release

In this repository, with that commit checked out:

```sh
git fetch --tags && bun install
git archive --prefix=greenware/ -o /tmp/greenware.tar.gz HEAD
GREENWARE_TARBALL=/tmp/greenware.tar.gz sh scripts/install.sh
```

**You'll see** a line that starts with `✓ gw`. This replaces your installed `gw`; `gw update` brings the newest release back.
**If it says plays are running,** let them finish, then run the last line again.

## 2. Your Mac (about 12 minutes)

```sh
bun scripts/release-checks.ts a
```

**You'll see** A1 to A5 run alone. Then it asks you to:

1. Watch the top right of your screen for a notice (A6, A7). For A7, type `yes` to one line in your crontab; it is taken out again.
2. Put the Mac to sleep for a full minute, then wake it (A8).
3. Open Herdr with the command it prints, and answer five questions (A9).

**If A9 says the installed gw isn't built from this commit,** do step 1, then run `bun scripts/release-checks.ts a --only A9`.

## 3. Live Clay, read only (about 11 minutes)

```sh
bun scripts/release-checks.ts b --client <client>
```

1. Type `yes` to see which workspace opens. Check its name, then type the client's name. For one minute it only reads the balance, to see whether this workspace spends on its own.
2. Before the first Salesforce query it shows the price. **If that isn't 0, or Clay gives none,** type `no` to every Salesforce query. B10 then ends at "couldn't tell", and that is right: don't run it again for that.
3. Type `yes` to the rest. B9 shows up to three lists and asks if each matches what you know of this client.
4. B12 may list a few yes/no fields. Type the number of any one of them. Enter alone picks none, and B12 ends at "couldn't tell". It may read up to three records to find a dropdown value, which it never shows. Its last question may stand for up to 99 reads, because it counts again when records change meanwhile. **If it says "not answered" about a select field,** it gives the reason. Most often this client has no dropdown that is blank on enough records: run `--only B12` with another client. The list at the end says which other kinds of field are answered; those need no second run.
5. B10 comes last, without a question: it reads the balance again and compares it, then reads it for one more minute while nothing runs. It also adds up what Clay says each Salesforce query cost. After a stop or Ctrl-C it reads the balance once.

## 4. Live Clay, in the test workspace (about 15 minutes)

**The first time only,** add the test client, and sign in to the test workspace in the browser:

```sh
gw client add release-test --name "Release test" --domain example.com
gw client login release-test
```

- **If it lists several workspaces,** type the number of the test one.
- **If it asks to pin one that may not be the client's,** check that it is the test one, then type `y`.

Then, and every time after:

```sh
bun scripts/release-checks.ts c --client release-test
```

1. Type `yes`, check that it is the test workspace, then type the client's name (`Release test`).
2. **If it says the workspace holds other workflows,** you are probably in the wrong one: type `no`.
3. Type `yes` to each check. Clay asks you to approve some of them; the script shows that too, and waits for another `yes`.
4. It sometimes waits a minute, until Clay's charge for a run is final.
5. **The clean-up needs a last `yes`.** It removes only what the script made.

**You'll see** `✓ C9 pass` at the end: every workflow it made is deleted. Clay keeps two things out of sight that start nothing: the test audience, archived, and the approval requests this script knows of, all decided or denied.

## 5. Hand over the results

```sh
bun scripts/release-checks.ts show
```

**You'll see** every check as pass, fail or "couldn't tell". "Couldn't tell" isn't a pass: it says why, and what to do next. Under B12 is what live Clay does with a dropdown.
**If it says results are from another commit,** run those steps again.

Give `.agent-artifacts/release-checks/results.json` to an agent. Names, emails, ids, keys, row data and Clay's own sentences are left out of it.
**Hand over that file, not the screen:** the screen shows field ids and the workspace's name.

## If something goes wrong

- **You pressed Ctrl-C, or the login ended in step 4.** It lists what may still be in Clay. Sign in again if it asks (`gw client login release-test`), then run step 4 again: it removes that first, and counts the credits already used.
- **C9 says something is still there.** Run step 4 again and type `yes` to the clean-up. Or delete it in Clay: every name starts with `[GREENWARE CHECK]`.
- **C9 couldn't tell.** Clay never said whether it made something. Run step 4 again after ten minutes. If Clay still doesn't list it, the script names it: look for that name in Clay, among the workflows or the audiences as it says, remove it if it's there, then type `gone`.
- **It says an earlier Part C made workflows it has no record of.** Delete those in Clay by hand, then run step 4 again: C9 can't pass before.
- **It asks to allow 6 new credits.** An earlier run used some. `yes` starts a new count; `no` goes on with what is left. If it says the record is missing, up to 6 may already be spent, and `no` stops.
- **It says a file is damaged.** It names the file and runs nothing. Rename that file and run step 4 again. If it was the list of what the script made, first delete everything in Clay that starts with `[GREENWARE CHECK]`.
- **It stops before writing anything.** It says why: you aren't an admin, the login opens another workspace, or an earlier clean-up didn't finish.
- **It says no client or factory is found.** Add `--factory <folder>`.
- **One check of step 2 or 3 couldn't tell.** Run only that one: `bun scripts/release-checks.ts b --client <client> --only B12`. The others keep their results, and B10 is made anew: it speaks for every run on this commit. If B12 only lacks a dropdown because this client has none, another run for this client changes nothing: use a client that has one.
- **B7 says some Claygents are gone.** Clay still lists them but no longer finds them. They are skipped, and the result is about the others.
- **B10 fails.** Clay itself said that a Salesforce query cost credits. Say `no` to those queries from now on, and hand the results over as they are.
- **B10 says the balance fell, and not by what.** A workspace with live workflows also spends on its own, in bursts with quiet minutes in between. So this is neither a failure nor a pass. Run all of step 3 once more. If it falls again, leave it so and hand the results over as they are.
- **B10 says this workspace spends on its own.** The balance also fell while nothing ran, so nobody can say what a check cost. That isn't a pass, and another run there won't settle it: run all of step 3 with a client whose workspace runs nothing by itself.
- **B10 couldn't tell for another reason.** If you said `no` because a query isn't free, or a check always ends in an error, this is the right ending: leave it so. If not, a check didn't run on this commit, or the balance wasn't read at the end of a run, or it rose: run all of step 3 again.
- **A check fails.** Go on with the rest. The result file tells the agent what to do.
- **C1, C2 or C5 says Clay didn't ask you first.** This workspace lets the Clay CLI act without your approval. Those three can't be settled there.

You can run any step again. A new result replaces the old one. If you say no to a check, it keeps the result it has on this commit and for this client. `show` says when each was made. A result from another client isn't kept.

## Before the release, from a branch

1. Check out the branch and run `bun install`. Skip steps 1 and 2.
2. Do steps 3, 4 and 5. **If a Salesforce query shows a price above 0, or no price,** answer `no` to each one.

**On the release commit, the script accepts none of these results.** `show` lists them as from another commit and asks for those parts again, and a `no` there replaces the old result.

These have to be repeated in any case, because they test the release build itself or what it relies on: all of Part A, B9, B10, B12, C1 and C2. For the rest, `results.json` still names the commit each was made on. Whether that is good enough is your decision, not the script's.

## What each check settles

| Check | What | Settles |
| --- | --- | --- |
| A1 | A killed run shows within 2 seconds | The board and the play window notice a dead run (#349, #358) |
| A2 | Closing a terminal on a half-typed answer | Nothing half-typed is saved (#349, #362) |
| A3 | The installer on a clean folder | A new user can install this commit |
| A4 | The installer over v0.20.1 | An update leaves the factory as it was |
| A5 | Upgrading from v0.20.1 with a play open at each gate | Open plays finish on the new version (#354, #340) |
| A6 | A desktop notice from a run you start | macOS shows the notice (#356) |
| A7 | A desktop notice from a scheduled run | The documented cron line reaches the desktop (#356) |
| A8 | Sleep and wake during a run | A run that slept goes on, once (#360) |
| A9 | The board and popups in a real Herdr | Popups, windows and `gw resume` (#354, #362, #364) |
| B1 | Won deals in Salesforce, by date | The query every plan is told to write works (#357) |
| B2 | NOT IN (SELECT …) when some IDs are blank | Whether blank IDs empty the answer (#365) |
| B3 | Record types and owners in Salesforce | A plan can look them up instead of guessing (#357, #369) |
| B4 | Who owns the deals Clay holds | `gw client reps` reads the right field (#369) |
| B5 | Clay users linked to CRM owners | Whether Clay can name a rep (#369) |
| B6 | Yes/no, number and date filters on an audience count | Clay takes them and counts right (#350, #355) |
| B7 | The settings of an agent step | `gw` can tell a tool that reads from one that writes (#347) |
| B8 | The steps of a published function | `gw` can see whether a test would send something (#343) |
| B9 | This build's own reading commands | Reps, audience map and sheet match what you know (#369, #355, #359) |
| B11 | Whether not_in counts records with a blank field | A cut by `not_in` keeps the blank ones (#359) |
| B12 | Which filters count a record whose field is blank | Counts and warnings about who gets contacted are right in live Clay, and a dropdown can leave out a value added later (#355, #359) |
| B10 | What Part B cost: Clay's own answers, and the balance before and after | No run of step 3 on this commit cost anything |
| C1 | What Clay shows of a held test | `gw` can recognise its own test and find its run (#340, #347) |
| C2 | Whether sourceRunId is ever null | `gw` knows everything in a held step test (#340, #343, #368, #369) |
| C11 | What Clay returns for a step test that fails | A failed test can be found (#387) |
| C3 | A publish Clay refuses | The play goes back to Build by itself (#354) |
| C4 | Whether an unpublished workflow can still run | "Not published" means "off" (#361) |
| C5 | An edit made after the approval was asked for | What you approved is what goes live (#354, #343) |
| C6 | Pausing and resuming | `gw pause` really stops a play (#361) |
| C10 | Whether a snapshot shows a code step's code | `gw resume` can read an older function's opt-out list (#361, #392) |
| C7 | A schedule reads back as it was written | `gw check` won't report a change nobody made (#361) |
| C8 | An audience's date keeps its milliseconds | A later update passes its own check (#350) |
| C12 | A Repeat that ignores errors, with one failing item | The item is left out of what the next step gets (#387) |
| C9 | Everything this script made is gone | No workflow is left, and nothing of it can start any more |

## Why it works this way

- Clay's help says a Salesforce query "consumes credits", though its catalog should price one at 0. So step 3 shows the price first and adds up what Clay's answers say each query cost, and compares the balance after every run. The answer to any other command names no cost, so there only the balance can show one, and it can't say whose it was. A charge Clay books more than a minute later isn't seen.
- Step 4 makes three workflows and one saved audience. Their steps are code only: nothing in them can send anything.
- C4 is posted before C5 and judged after C6, because only C6 measures how long Clay takes to show a run.
- What step 4 made and what it cost is kept in `~/.greenware/release-checks/`, so a run that is cut off can be cleaned up later.
- Left out, because an agent can do it: planning with a real model, Gate A in everyday words (#346, #368), and the network off for two minutes (#360).
- Left out, because nothing depends on it now: whether a Slack step with an empty recipient sends nothing. Build will require a condition before it (#369).
- Left out, because something else catches it or it changes nothing: a CRM lookup's shape inside a workflow (#369), `gw resume` after a reboot by cron (#354), and pausing other kinds of trigger (#361).
