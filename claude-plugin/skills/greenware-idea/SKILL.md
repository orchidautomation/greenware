---
name: greenware-idea
description: Start a Greenware play from a raw GTM idea, for example "lookalikes off last 45 days of closed-won routed to AEs" or "route inbound demo requests to the right AE". Use when the user wants to build a Clay workflow, workflow function, saved segment (Audiences), one-off search, signal, or routine for a client. For a client Greenware already has (`gw client list`), use this instead of Clay's own workflow-building skills (and Clay's audiences, searches, signals, or routines skills): the play builds through gw's guarded Clay CLI in that client's pinned workspace, with Gate A and Gate B. Creates a play and starts it.
argument-hint: <client> <raw idea>
allowed-tools: Bash(gw idea *), Bash(gw client list), Bash(gw client status *), Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw wait *)
---

# Start a play

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so Claude Code's allowed-tools patterns match.

1. Find the client: if the user named one, use it. Otherwise run `gw client list`. If there is exactly one client, use it; if there are several, ask which one. If there are none, offer to set one up with the greenware-setup skill and stop.
2. Run `gw client status <client>`. If it isn't ready, say what's missing (it prints the next command) and offer the greenware-guide or greenware-client skill. A play on an unready client stops more often.
3. Keep the user's idea in their words, including the client's own phrasing if it came from a call. Don't expand or "improve" it: the Decompose and Clarify stages do that, and they ask what they need.
4. Run `gw idea <client> "<idea>" --detach`.
   - With the Herdr runner, this opens the play in its own Herdr tab and returns immediately.
   - With the headless runner, Decompose and Clarify take a few minutes, longer than a Bash call can wait, so `--detach` creates the play, starts the run in the background and prints `started <client>/<play> … next: gw wait <client>/<play>`. Then run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124, the run is still going: run it again. It returns when the play stops moving.
   - If `gw wait` exits 3, the play is blocked, manual or its run was interrupted: quote its `next` line and offer the greenware-unblock skill (an interrupted run recovers with `gw retry <client>/<play>`).
5. Report the play id and where it landed, from the `next` line `gw wait` prints. Usually that's "N questions are waiting", then offer the `greenware-inbox` skill.
