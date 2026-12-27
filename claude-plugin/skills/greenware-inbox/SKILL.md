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
   - `opt-out` (a live play still holds an earlier copy of an opt-out list, or nobody recorded which): say plainly whether it is contacting people on the new list; the title says so. `paused when Clay was last read` is what the last read found, not what is true now. Offer to stop it now with `gw pause <client>/<play>`, run only on their yes to that play, then its `next` command, which starts the updated play. This one comes before everything else.
   - `broken` (a published workflow's runs fail): its `next` reads the failed run (`gw clay … workflows runs get …`); run it and explain the error. Fixing the workflow is a change play (the greenware-idea skill).
   - `off` (unpublished or paused in Clay) and `drift` (what runs in Clay isn't what Gate B approved: a step, a trigger, a schedule, an audience filter; or something can still start it after `gw pause`): name what changed and ask whether it was intended. Greenware can't republish or undo an edit in Clay; a change play brings an edit under the contract.
   - `overlap` (two live plays write to one campaign, list or field): ask which should run. Pausing the other is theirs to say yes to.
   - `spend` (runs cost well over what the tests measured) and `quiet` (a schedule that stopped running): show the numbers and the `next` command.
   - `stopped`: offer the greenware-unblock skill. `waiting` at a gate: tell the user to type `/greenware-gates` (in Codex, type `$` and pick it from the list; in OpenCode 2, type `@greenware-gates`); never start it yourself. `waiting` on questions: answer them with the steps below. `waiting` with "which client is it for?": ask the user, then run the one of the two commands in its `detail` they mean; never choose for them.
   - `stale` (role briefs out of date): give its `next` command.
   Any live play can be stopped at once with `gw pause <client>/<play>`: ask first. It stops the play's own triggers and schedules only. Read back everything it says could still start it or still runs. When it names another live workflow or schedule it left running, tell the user what else stops with that one and ask about each; run the `next:` command (`--also <id>`) only with the ids they said yes to. Never add `--also` or `--workflow` by yourself. Never call a play stopped when the command exited 1. Never run `gw resume` for the user: give it to them to run in their own terminal, where they see what changed and answer. It refuses while an opt-out list is out of date; its `fix it:` command starts the update.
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
