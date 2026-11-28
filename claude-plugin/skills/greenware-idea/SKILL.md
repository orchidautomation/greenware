---
name: greenware-idea
description: Start a Greenware play from a raw GTM idea, for example "lookalikes off last 45 days of closed-won routed to AEs" or "route inbound demo requests to the right AE". Use when the user wants the factory to build a Clay workflow from an idea. Creates a play and starts it.
argument-hint: <client> <raw idea>
allowed-tools: Bash(gw idea *), Bash(gw client list), Bash(gw client status *), Bash(gw status), Bash(gw status *), Bash(gw show *)
---

# Start a play

1. Find the client: if the user named one, use it. Otherwise run `gw client list`. If there is exactly one client, use it; if there are several, ask which one. If there are none, explain `gw client add <id> --workspace-id <clay-workspace-id>` and stop.
2. Run `gw client status <client>`. If it isn't ready, say what's missing (it prints the next command) and offer the greenware-guide or greenware-client skill. A play on an unready client stops more often.
3. Keep the user's idea in their words, including the client's own phrasing if it came from a call. Don't expand or "improve" it: the Decompose and Clarify stages do that, and they ask what they need.
4. Run `gw idea <client> "<idea>"`.
   - With the Herdr runner, this opens the play in its own Herdr tab and returns immediately.
   - With the headless runner, it runs Decompose and Clarify now (a few minutes) and stops when it needs answers.
5. Report the play id and what happens next. Usually that's "N questions are waiting", then offer the `greenware-inbox` skill.
