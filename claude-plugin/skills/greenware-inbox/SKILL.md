---
name: greenware-inbox
description: Triage what Greenware needs a person for, and answer the questions plays are waiting on. Use when the user asks what needs them, whether anything broke, is off or overspending in Clay, or wants to see or answer a play's clarifying questions ("what needs me", "anything broken overnight", "what does it need from me", "answer the questions", "accept the defaults").
allowed-tools: Bash(gw inbox), Bash(gw inbox --json), Bash(gw inbox --client *), Bash(gw inbox --all *), Bash(gw check *), Bash(gw status), Bash(gw status *), Bash(gw questions *), Bash(gw answer *), Bash(gw show *), Bash(gw wait *), Bash(gw clay *)
---

# The triage inbox

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so Claude Code's allowed-tools patterns match.

1. Run `gw inbox --json`. It lists everything that needs a person, across every client, worst first, each with `key`, `kind`, `play`, `title` and `next`. It never calls Clay; published workflows come from the last `gw check`.
2. If `gw inbox` (without `--json`) says published workflows were "not checked yet", or the check is hours old and the user asks about what's live, run `gw check --all` (read-only: it spends no credits and every call goes to the client's ledger), then `gw inbox --json` again. A workflow that "couldn't be checked" is unknown, never fine: say so.
3. Tell the user what needs them, worst first, one line each in plain words with the `next` command. What each kind means and what to offer:
   - `broken` (a published workflow's runs fail): its `next` reads the failed run (`gw clay … workflows runs get …`); run it and explain the error. Fixing the workflow is a change play (the greenware-idea skill).
   - `off` (unpublished or paused in Clay) and `drift` (edited in Clay since Gate B): ask whether it was intended. Greenware can't republish or undo an edit in Clay; a change play brings an edit under the contract.
   - `spend` (runs cost well over what the tests measured) and `quiet` (a schedule that stopped running): show the numbers and the `next` command.
   - `stopped`: offer the greenware-unblock skill. `waiting` at a gate: tell the user to type `/greenware-gates` (in Codex, type `$` and pick it from the list; in OpenCode 2, type `@greenware-gates`); never start it yourself. `waiting` on questions: answer them with the steps below. `waiting` with "which client is it for?": ask the user, then run the one of the two commands in its `detail` they mean; never choose for them.
   - `stale` (role briefs out of date): give its `next` command.
   - `unsaved` (a play's files aren't in git or on GitHub yet): the play goes on, and gw tries again at its next milestone (a finished play has none: run its `next` command). Say why in plain words (no network, `gh` not signed in, a file with private data) and give its `next` command. When a file is refused, name it and ask the user what to do with it; never edit a play's files to get it through. gw saves a play whole or not at all: when it names a line of a `.gitignore`, show the user the line and ask whether to delete it. Until a save gets through, GitHub has the play as it was, so nobody goes on with it on another computer. When it says someone changed a file on GitHub, everything else was saved: run its `next` command (`gw save <client>/<play> --use-mine`), which replaces nothing yet, and show the user the difference it prints (when it says some lines aren't shown, run it with `--full` first). Only when they say this computer's version is right, run it again with `--confirm`. If GitHub's is right, leave it. When it says `audience-recipes.json` was left out, that file was edited by hand: tell the user, who restores it from git or deletes it; never repair it yourself.
4. Hiding an item is the user's call, with their reason: give them `gw inbox ack <key> --reason "<their reason>"` (or `gw inbox snooze <key> --for 3d --reason "…"`) to run. It stays hidden until the item's facts change. Never acknowledge or snooze anything yourself.

# Answer questions

1. From `gw status --json`, plays in `waiting_human` whose `next.action` is `answer` have open questions. One whose `next.action` is `supply_list` isn't waiting on an answer: it needs a suppression list (a client without Audiences). Don't answer anything for it; ask the user for the CSV and give them the `gw client suppression …` command from `next` to run in their own terminal (never `--yes`).
2. For each one, run `gw questions <client>/<play>` and show the user each open question **with its recommended default and why it matters**.
   First show how the agent read the idea (the top of `gw questions`). If the user says the reading is wrong, record their correction with `gw answer <client>/<play> reading "<their words>"`.
3. Answer only with what the user tells you, one answer per command:
   - `gw answer <client>/<play> Q<n> "<their answer, in their words>"`
   - if gw refuses an answer because it looks like it holds a password or key, nothing was saved: ask the user for the answer without it. Add `--not-a-secret` only when the refusal offers it and you have read the line it names and seen no secret there; say that you used it
   - `gw answer <client>/<play> Q<n> -` accepts that question's default (only when the user says to); `default` and `skip` do the same
   - an answer can be changed while the play waits for answers: answer the question again. Add `--standing` only when the user says that answer holds for every later play of this client (it becomes client precedent at Gate B; so do verified client-level facts, never a play's own seeds or cuts); never decide that for them
   - `gw answer <client>/<play> --defaults` accepts every default. Never suggest it, and run it only when the user asks for it in so many words ("accept all the defaults").

   After each answer, gw prints what's still open. Ask the next open question; don't re-run `gw questions` to find it.
4. Never make up an answer or choose a default for the user. The defaults exist so they can accept them quickly, not so you can.
5. The answer that closes the last open question starts Research → Spec → Plan, which takes many minutes with the headless runner, far longer than a Bash call can wait. Add `--detach` to that `gw answer` (and to `--defaults`): it records the answer, starts the run in the background and prints `next: gw wait <client>/<play>`. If you forgot and the Bash call timed out, the run was interrupted: `gw retry <client>/<play> --detach` recovers it. Then run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124 the run is still going: run it again.
6. Tell the user where the play landed, from the `next` line `gw wait` prints. Usually that's Gate A: tell them to type `/greenware-gates`, as above. If `gw wait` exits 3 (blocked, manual, or an interrupted run), quote the status and `next`, and offer the greenware-unblock skill; an interrupted run recovers with `gw retry <client>/<play>`.
