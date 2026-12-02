---
name: greenware-unblock
description: Get a stuck Greenware play moving again. Use when a play is blocked, manual, stopped, ready but nothing is running it, its run was interrupted, or it has been running too long ("the lookalikes play is stuck", "why did acme/inbound-01 stop", "pause that play", "resume it"). Explains why it stopped and, with the user's OK, retries, resumes, pauses or waits on it.
argument-hint: <client>/<play>
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw logs *), Bash(gw wait *), Read
---

# Get a stuck play moving

`gw retry`, `gw run` and `gw stop` are deliberately not pre-approved: Claude Code asks the user before each one. Never run them without the user's OK in this conversation.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so the allowed-tools patterns match.

1. Find the play: the one the user named, or the stuck ones in `gw status`. Run `gw show <client>/<play>`, and quote its status message and its `next` line to the user. (`gw show <client>/<play> --json` gives the same as `status`, `statusMessage` and `next`, with `next.needsHuman` saying whether only a person can take that step.)
2. Then by status:
   - **blocked at Build with "Build stopped on your to-do <key>":** Build found a to-do only the user can do (prereqs.json) isn't done. Tell them what it says to do (the `do this:` part, and `build.md`), and once they say it's done, run `gw retry <client>/<play> --detach`. Never edit `setup.json` (signed), and don't retry before they've done it: Build only stops again.
   - **blocked or manual before Gate A, or at Build:** explain why from the status message and `gw logs <client>/<play> -n 20`. Say what has to change first, if anything (a Clay login, a client decision, a missing file). Once the cause is fixed, and with the user's OK, run `gw retry <client>/<play> --detach` (the build loop count carries on), or `gw retry <client>/<play> --from <stage> --detach` to start again at an earlier stage (`--from build` after Gate A) with a fresh loop budget; `--fresh-budget` gives one without moving the stage.
   - **manual at Verify or Audit:** read the `next` line first. When it offers `gw accept`, that's a ruling only the user can make (accept the finding, send it back to Build with `gw accept --fix`, or reopen a gate): hand over to `/greenware-gates`, which the user invokes. When it says `gw retry` (the stage's report failed validation), both accept forms are refused: fix the cause, then retry with the user's OK. When it says `gw retry <client>/<play> --from build` (every build loop is spent and Build could still fix the failures), accepting is refused too: a fresh loop budget is the user's decision, so put it to them. A plain `gw retry` at a stop that waits for a ruling is refused, so never use it to get past one: the user rules with `gw accept` (`/greenware-gates`).
   - **at a gate, or waiting on questions:** nothing is stuck; it's waiting on the user. Offer `/greenware-gates` or the greenware-inbox skill.
   - **waiting on a suppression list** (`next.action` `supply_list`): nothing is stuck either. Ask the user for the CSV and give them the `gw client suppression …` command from `next` to run in their own terminal, where they confirm it (never `--yes`). Saving the last list moves the play on by itself.
   - **ready, with nothing running it:** with the user's OK, `gw run <client>/<play> --detach`.
   - **running, but `gw show` says the run was interrupted** (the process that ran it is gone, for example a timed-out Bash call): with the user's OK, `gw retry <client>/<play> --detach`. It closes the dead attempt as interrupted (that doesn't count against the retry budget) and runs the stage again.
   - **running, and the run is live:** don't start a second driver; gw refuses with exit 4 (busy) if you try. Run `gw wait <client>/<play>` instead and report where it lands. If it has been running far longer than the stage should, show the user `gw logs <client>/<play> -n 20` and let them decide whether to stop it.
   - **stopped:** someone paused it. Quote their comment from `gw show`. With the user's OK, `gw retry <client>/<play> --detach` resumes it where it was.
   - **done:** nothing to unblock. For a segment read `segment-saved.json`; for a function read `published.json` for the new function's ID. Segments, functions, routines and searches have no README: the engine writes `ops.md` for them (IDs, how to check, how to retire). For a workflow summarize `deliverables/README.md`, which says where its results go. Offer `gw export <client>/<play>` (results as `deliverables/results.csv`) only when they go to a `[GREENWARE] result` node, as on a Clay plan without Audiences; for a workflow that writes to Audiences or a CRM, gw refuses the export.
3. **Pausing.** When the user wants a play off the board for now, run `gw stop <client>/<play> --comment "<the user's reason, in their words>"`. `gw retry <client>/<play> --detach` resumes it later. A play whose run is live refuses a plain stop; `--force` stops the live run too, and only on the user's explicit say-so.
4. **Waiting.** After any command with `--detach`, run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124 the run is still going: run it again. Exit 0 means the play is healthy (waiting on a person, at a gate, or done); exit 3 means it's blocked, manual or interrupted again, so go back to step 2 with the new status message instead of retrying in a loop. Report where it landed from the `next` line it prints.

Never edit play files to unstick a play: the engine owns them. Never retry the same failure twice without something having changed.
