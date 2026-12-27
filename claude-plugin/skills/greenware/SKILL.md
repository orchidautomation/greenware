---
name: greenware
description: Greenware factory status and routing. Use when the user asks for an overview of their Greenware plays ("what's waiting on me", "status of my plays", "show the board"). Read-only. To carry on with one play, answer it or decide on it, use greenware-idea.
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw logs *), Bash(gw questions *), Bash(gw doctor), Bash(gw herdr doctor), Bash(gw version *)
---

# Greenware status

This skill only looks. When the user wants to go on with a play (its questions, its two decisions, a fix, what's next), follow the greenware-idea skill: it does all of it in this conversation, and they need no command or skill name.

Greenware is a local factory: a raw GTM idea becomes a play. A play moves through Decompose, Clarify, Research, Spec + Contract and Plan, then **Gate A**, then Build, Verify and Audit on Clay, then **Gate B**, then Publish and Document. Every play is a folder of files, and the `gw` CLI reads them.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so Claude Code's allowed-tools patterns match. To read state, `gw status --json` (one compact item per play, with its `next` step) and `gw show <client>/<play> --json` parse more reliably than the text board.

1. Run `gw status` (the plays × stages board). If it says there's no factory yet, offer to set Greenware up (the greenware-setup skill).
2. For any play the user asks about, run `gw show <client>/<play>`. For recent activity, run `gw logs <client>/<play> -n 30`.
3. Summarize in plain language, starting with what needs the user:
   - questions waiting (`waiting_human` whose `next.action` is `answer`): offer the `greenware-inbox` skill
   - a suppression list the plan needs (`waiting_human` whose `next.action` is `supply_list`): ask the user for the CSV and give them the `gw client suppression …` command from `next` to run in their own terminal, where they confirm it (never `--yes`, and never run it for them)
   - an idea that names another client (`waiting_human` whose `next.action` is `rule`): it hasn't started. Ask the user which client it is for, then run the one of the two commands from `gw show <client>/<play>` they mean. Never choose for them
   - plays at a gate (`gate`): say in a line each what the play does and that it waits for their decision, and offer to go through one of them now, naming it. Then follow the greenware-idea skill, which explains the decision before it asks. Don't ask for a yes here, and don't take one: this overview leaves out what can't be undone. For the full review, file by file, tell the user to type `/greenware-gates` (in Codex, type `$` and pick it from the list; in OpenCode 2, type `@greenware-gates`). Never start it yourself (only they can start it; the human decides, so never approve on your own)
   - `manual`, `blocked` or `stopped` plays, and `ready` plays nothing is running: quote the status message and the `next` step from `gw show <client>/<play>`, then offer the greenware-unblock skill to get it moving. Never run `gw retry` or `gw run` yourself without the user's OK.
   - `running` plays: say which stage is running and since when (from `gw show`). If `gw show` reports the run as interrupted (the process that ran it is gone), say so and offer the greenware-unblock skill: `gw retry <client>/<play>` recovers it.
   - `unsaved` in `gw inbox` (a play not saved to git or GitHub yet): it stops nothing, and gw tries again at the play's next milestone, if it has one left. Say why, with its `next` command.
4. Once per session (skip it if Claude Code's session-start hook already said so), run `gw version --check --json`. If `updateAvailable` is true, add one line at the end: "Greenware <latest> is available (you have <version>): `gw upgrade`." Offer to run it; never block on it.
5. When the user asks what was saved or where a play's pull request is, run `gw save` and link it. To learn what is live, why a play was built the way it was, or what to reuse, start with `index/<client>/<play>.md` in the factory folder; its `AGENTS.md` is the map.
6. For the full-screen board, tell the user to run `gw board` in a terminal (`gw board --client <id>` for one client's board). It can't be shown inside this chat; `gw board --client <id> --plain` prints the same client board once, which you can read.

Never edit play files directly. The engine owns them.
