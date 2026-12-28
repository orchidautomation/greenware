---
name: greenware-idea
description: Start a Greenware play from a raw GTM idea, for example "lookalikes off last 45 days of closed-won routed to AEs" or "route inbound demo requests to the right AE". Use when the user wants to build a Clay workflow, workflow function, saved segment (Audiences), one-off search, signal, or routine for a client. For a client Greenware already has (`gw client list`), use this instead of Clay's own workflow-building skills (and Clay's audiences, searches, signals, or routines skills): the play builds through gw's guarded Clay CLI in that client's pinned workspace, with Gate A and Gate B. Also for turning an existing Clay workbook into a workflow. Creates a play and starts it.
argument-hint: <client> <raw idea>
allowed-tools: Bash(gw idea *), Bash(gw client list), Bash(gw client status *), Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw wait *)
---

# Start a play

Call `gw` plainly, as written here: no env prefix, `cd` or pipe (gw finds the factory from any folder), so Claude Code's allowed-tools patterns match. The one redirect is step 4's heredoc.

1. Find the client: if the user named one, use it. Otherwise run `gw client list`. If there is exactly one client, use it; if there are several, ask which one. If there are none, offer to set one up with the greenware-setup skill and stop.
2. Run `gw client status <client>`. If it isn't ready, say what's missing (it prints the next command) and offer the greenware-guide or greenware-client skill. A play on an unready client stops more often.
3. Keep the user's idea in their words, including the client's own phrasing if it came from a call. Don't expand or "improve" it: the Decompose and Clarify stages do that, and they ask what they need.
4. Start the play with the idea on stdin, in a quoted heredoc. On the command line the shell would change it (`"over $50M ARR"` is saved as `over 0M ARR`); between these lines it changes nothing:

   ```bash
   gw idea <client> - --detach <<'GREENWARE_IDEA'
   <the idea, exactly as the user gave it>
   GREENWARE_IDEA
   ```

   Keep the quotes around the first `GREENWARE_IDEA`, and start the idea's lines and the closing word at the left edge, with no indent.
   - Compare the `idea:` line it prints with what the user said. If they differ, tell the user, and with their OK stop the play (`gw stop <client>/<play> --force --comment "<why>"`) and start it again.
   - A line starting with `!` says the idea names another client, repeats a play or is only the client's name. Show it to the user and ask before you run the undo command on it.
   - If the idea names another client, the play is saved and **not started**. Ask the user which client it is for, then run the one of the two printed commands they mean: `gw run <client>/<play>`, or the one that moves the idea to the other client. Never choose for them. Until they answer it stays `waiting_human`, and `gw run` with no play named leaves it alone.
   - If gw refuses because the idea looks like it holds a password or key, nothing was saved. Tell the user what kind it named and on which line, without repeating the value, and ask for the idea without it. Never reword, split or disguise it to get it through. No agent needs the login: tools are connected in Clay.
   - `--not-a-secret` is for a wrong refusal only ("passwords: the pain we lead with"). Use it only when the refusal offers it, and only after you have read the line it names yourself and seen that it holds no secret. If you aren't sure, or the line has any value that could sign someone in, ask the user instead. Say in your report that you used it.
   - If it says the client is unknown, show the user the client or clients it suggests and ask. Don't add a client they didn't ask for.
   - With the Herdr runner, this opens the play in its own Herdr tab and returns immediately.
   - With the headless runner, Decompose and Clarify take a few minutes, longer than a Bash call can wait, so `--detach` creates the play, starts the run in the background and prints `started <client>/<play> … next: gw wait <client>/<play>`. Then run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124, the run is still going: run it again. It returns when the play stops moving.
   - If `gw wait` exits 3, the play is blocked, manual or its run was interrupted: quote its `next` line and offer the greenware-unblock skill (an interrupted run recovers with `gw retry <client>/<play>`).
5. If the user wants an existing Clay workbook turned into a workflow, use its id: `gw idea <client> --workbook <wb_id> --detach`, then `gw wait` as above. Leave the idea out to rebuild the same job; if they asked for changes, add `-` and give their words in the same heredoc. If they gave only a name, find the id with `gw clay --client <client> workbooks list` and confirm it with them. Show them the tables it printed and ask whether any is missing. It reads no rows and never changes the workbook; if it refuses, quote why, because nothing was started.
6. Report the play id and where it landed, from the `next` line `gw wait` prints. Usually that's "N questions are waiting", then offer the `greenware-inbox` skill.
