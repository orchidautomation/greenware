---
name: greenware
description: Greenware factory status and routing. Use when the user asks what their Greenware plays are doing, which plays need them, or how a play is going ("what's waiting on me", "status of the lookalikes play", "show the board"). Read-only.
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw logs *), Bash(gw questions *), Bash(gw doctor), Bash(gw herdr doctor), Bash(gw version *)
---

# Greenware status

Greenware is a local factory: a raw GTM idea becomes a play. A play moves through Decompose, Clarify, Research, Spec + Contract and Plan, then **Gate A**, then Build, Verify and Audit on Clay, then **Gate B**, then Publish and Document. Every play is a folder of files, and the `gw` CLI reads them.

1. Run `gw status` (the plays × stages board). If it says there's no factory yet, offer to set Greenware up (the greenware-setup skill).
2. For any play the user asks about, run `gw show <client>/<play>`. For recent activity, run `gw logs <client>/<play> -n 30`.
3. Summarize in plain language, starting with what needs the user:
   - questions waiting (`waiting_human`): offer the `greenware-inbox` skill
   - plays at a gate (`gate`): offer the `greenware-gates` skill (the human decides; never approve on your own)
   - `manual` or `blocked` plays: quote the status message and suggest `gw retry <play>` (or `--from build` after Gate A) once the cause is fixed
4. Once per session (skip it if the session-start hook already said so), run `gw version --check --json`. If `updateAvailable` is true, add one line at the end: "Greenware <latest> is available (you have <version>): `gw upgrade`." Offer to run it; never block on it.
5. For the full-screen board, tell the user to run `gw board` in a terminal. It can't be shown inside this chat.

Never edit play files directly. The engine owns them.
