---
name: greenware-client
description: Onboard a client into Greenware from a company domain, for example "set up acme.com as a client" or "onboard globex.com". Adds the client, checks its Clay login, then researches the company and its Clay workspace (read-only) to write the client context (CLAUDE.md) and an onboarding brief with recommended first plays. Also use to refresh a client's context ("re-research acme") or to sign a Greenware client in to Clay again ("acme's Clay login expired"): each client has its own Clay login, so use this, not Clay's own CLI sign-in. With no factory yet, use greenware-setup.
argument-hint: <client-id> <domain>
allowed-tools: Bash(gw client add *), Bash(gw client list), Bash(gw client status *), Bash(gw client research *), Bash(gw client refresh *), Bash(gw client standard *), Bash(gw client standards *), Bash(gw client decide *), Bash(gw client decisions *), Bash(gw client functions *), Bash(gw client gold *), Bash(gw clay *), Bash(gw doctor), Read, Edit
---

# Onboard a client

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so the allowed-tools patterns match. Every `gw clay` call names the client with `--client <id>`: with several clients and no play to go by, gw refuses to guess.

1. Pick a short id (lowercase, dashes), for example `acme` for acme.com. If `gw client list` already shows it, skip to step 3.
2. Run `gw client add <id> --name "<Company>" --domain <domain>`. Then run `gw client login <id>` **in the background**: it starts a browser sign-in for the client's Clay workspace and waits. Read its output for the sign-in URL and code, give both to the user ("Open this link and enter this code to sign in to <Company>'s Clay workspace"), and wait for the command to finish; it pins the workspace. `gw client login` isn't pre-approved, so Claude Code asks the user to allow it. If it fails for another reason, run it again. If it says the workspace may not be the client's, hand it to the user as below. Never run raw `clay login`.
   - **A workspace mismatch is the user's call, never yours.** `gw client login` and `gw client research` refuse a Clay workspace whose name doesn't look like the client's (a personal workspace, or another company's) and print the command that confirms it. Stop and tell the user: "That signs in to <workspace name>, which doesn't look like <Company>'s. If it is theirs, run this in your own terminal and answer yes: `gw client login <id>`" (add the `--workspace <id>` it prints when the login has several). Never run `gw client login --yes` or `gw client suppression --yes` (`--yes` is refused without a terminal anyway), and don't try to pin or confirm the workspace another way. Wait for the user to say they ran it, then check with `gw client status <id>`.
3. Run `gw client research <id>` **in the background**: it takes 5–10 minutes, longer than a Bash call can wait. Tell the user, and wait for it to finish before reading the outputs. First it reads the workspace through the guarded CLI (business context, connections, workflows, audiences and record counts, budgets; read-only, and it pins the workspace). Then one research agent studies the company's site and the web.
   - If it says Clay isn't signed in, run `gw client login <id>` in the background again as in step 2.
   - If it says the workspace may not be the client's, or the client is pinned to a different workspace, stop and tell the user (mismatch: hand them the printed command as in step 2). One client is one Clay login is one workspace.
4. Read the outputs and summarize them for the user:
   - `clients/<id>/CLAUDE.md`. If the user had already edited it, it's left alone and the new version is `CLAUDE.proposed.md` instead. In that case, offer to merge: Read both files, keep the human's facts, and Edit `CLAUDE.md` to add the new evidence and **(confirm)** marks. Compare them with Read; don't run `diff`.
   - `clients/<id>/functions.md`: the function shortlist (which existing Clay functions to reuse for which job, and which to avoid). Point out the house functions plays will lean on. Refresh it with `gw client functions <id>` after the team builds or retires functions.
   - `clients/<id>/research/brief.md`: the ICP critique, the signals, the ranked recommended plays (each ends with a paste-ready `gw idea` line) and the kickoff questions.
5. Run `gw client status <id>` and work down its list. Review the proposed standards with the user, then `gw client standards <id> --accept`.
6. Walk the user through the **(confirm)** items one at a time, each with the default you'd assume. Edit `CLAUDE.md` with their answers.
7. Build the holdouts from Clay Audiences, where the CRM sync already lives. Don't ask for a CRM export.
   - Size each cut the brief's plays need: `gw clay --client <id> audiences records search-count --query '<DSL>'`, for example `count from companies where opportunities.exists(is_won = true and close_date >= today() - interval 365 day)`.
   - Reuse an existing audience if one fits. Otherwise save it as `gw clay --client <id> audiences create --entity-type <companies|people> --name "[GREENWARE] <cut>" --filter <file>.json`. It's free and changes no records. The filter is an AST (`gw clay --client <id> audiences create --help`); check it with `search-count --filter` against the DSL count.
   - Export it: `gw client gold <id> <name> --audience <audience-id>`. Email and phone fields are removed.
   - Add the audience ids and counts under "Existing work" in `CLAUDE.md`, then offer the `greenware-idea` skill with the brief's top play.

Never paste client employees' emails or phone numbers into chat or files. Never edit anything in `clients/<id>/.clay/`.
