---
name: after-call
description: Turn notes from a client call into queued Greenware plays and recorded client decisions. Use when the user pastes call notes or a transcript and says something like "queue what came out of the acme call" or "log the decisions from today's kickoff".
argument-hint: <client> (then paste the notes)
allowed-tools: Read, Bash(gw client list), Bash(gw client status *), Bash(gw client decisions *), Bash(gw client decide *), Bash(gw idea *), Bash(gw status), Bash(gw status *)
---

# After a client call

An example skill you add to your own Claude Code (for instance `~/.claude/skills/after-call/SKILL.md`). It is not part of Greenware; it only calls `gw`.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so the allowed-tools patterns match.

1. Find the client: the one the user named, or `gw client list` and ask. Run `gw client status <client>` and `gw client decisions <client>` so you know what's already decided.
2. Read the notes. Pull out two lists, and keep the client's own words:
   - **Asks**: things the client wants built ("lookalikes off our last 45 days of wins, routed to AEs"). One play per ask. Don't merge, expand or improve them; Decompose and Clarify do that.
   - **Decisions**: facts that should hold for every play ("we hand off to the AE, never auto-enroll", "Slack alerts go to #ae-desk", "budget is 2,000 credits a month"). Give each a dotted key from the factory's requirement keys where one fits (`outreach.handoff`, `alerts.slack.connection`, `budget.credits`, `routing.owner`, `geo.region.emea` …).
3. Show both lists to the user, numbered, and ask which to keep. Change nothing until they answer.
4. For each decision they keep: `gw client decide <client> <key> '<value>' --note 'call, <date>'`.
5. For each ask they keep: `gw idea <client> '<the ask, in the words the client used>' --no-run`. `--no-run` queues the play; the user's next `gw run`, their Herdr, or a scheduled run takes it through Decompose and Clarify. If the ask names another client, it is saved and waits: ask the user which client it is for and run the one of the two printed commands they mean.
6. Finish with `gw status <client>` and one line per queued play.

Never record a decision or queue a play the user didn't confirm. Never copy client employees' emails or phone numbers into a decision or an idea.
