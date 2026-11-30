---
name: greenware-inbox
description: Answer the questions Greenware plays are waiting on. Use when the user wants to see or answer a play's clarifying questions ("what does it need from me", "answer the questions", "accept the defaults").
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw questions *), Bash(gw answer *), Bash(gw show *), Bash(gw wait *)
---

# Answer questions

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so the allowed-tools patterns match.

1. Run `gw status --json`. Plays in `waiting_human` whose `next.action` is `answer` have open questions. One whose `next.action` is `supply_list` isn't waiting on an answer: it needs a suppression list (a client without Audiences). Don't answer anything for it; ask the user for the CSV and give them the `gw client suppression …` command from `next` to run in their own terminal (never `--yes`).
2. For each one, run `gw questions <client>/<play>` and show the user each open question **with its recommended default and why it matters**.
   First show how the agent read the idea (the top of `gw questions`). If the user says the reading is wrong, record their correction with `gw answer <client>/<play> reading "<their words>"`.
3. Answer only with what the user tells you, one answer per command:
   - `gw answer <client>/<play> Q<n> "<their answer, in their words>"`
   - `gw answer <client>/<play> Q<n> -` accepts that question's default (only when the user says to); `default` and `skip` do the same
   - an answer can be changed while the play waits for answers: answer the question again. Add `--standing` only when the user says that answer holds for every later play of this client (it becomes client precedent at Gate B; so do verified client-level facts, never a play's own seeds or cuts); never decide that for them
   - `gw answer <client>/<play> --defaults` accepts every default. Never suggest it, and run it only when the user asks for it in so many words ("accept all the defaults").

   After each answer, gw prints what's still open. Ask the next open question; don't re-run `gw questions` to find it.
4. Never make up an answer or choose a default for the user. The defaults exist so they can accept them quickly, not so you can.
5. The answer that closes the last open question starts Research → Spec → Plan, which takes many minutes with the headless runner, far longer than a Bash call can wait. Add `--detach` to that `gw answer` (and to `--defaults`): it records the answer, starts the run in the background and prints `next: gw wait <client>/<play>`. If you forgot and the Bash call timed out, the run was interrupted: `gw retry <client>/<play> --detach` recovers it. Then run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124 the run is still going: run it again.
6. Tell the user where the play landed, from the `next` line `gw wait` prints. Usually that's Gate A: offer `/greenware-gates`. If `gw wait` exits 3 (blocked, manual, or an interrupted run), quote the status and `next`, and offer the greenware-unblock skill; an interrupted run recovers with `gw retry <client>/<play>`.
