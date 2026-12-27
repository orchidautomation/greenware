---
name: greenware-setup
description: Set up Greenware for the user, or continue setting it up, by running gw for them. Covers the tools, an optional one-minute demo, the factory folder (and a private git repo for it), Herdr, the first client (Clay sign-in, research, standards) and the first play. Use when the user says "set up greenware", "get me started", "onboard my first client", or asks to build something for a client ("I want to build X for acme") while Greenware isn't set up or the client isn't onboarded yet, or when gw says there's no factory yet.
allowed-tools: Bash(gw doctor), Bash(gw doctor *), Bash(gw version *), Bash(gw demo), Bash(gw init *), Bash(gw herdr setup), Bash(gw save), Bash(gw client add *), Bash(gw client list), Bash(gw client status *), Bash(gw client sheet *), Bash(gw client research *), Bash(gw client refresh *), Bash(gw client standard *), Bash(gw client standards *), Bash(gw client decide *), Bash(gw client decisions *), Bash(gw client functions *), Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw wait *), Bash(gw idea *), Bash(git -C *), Bash(gh auth status), Bash(gh repo create *), Read
---

# Set up Greenware for the user

The user talks; you run `gw`. Never ask them to type a command, except the sign-in and confirmation commands below. If they opened with something to build ("lookalikes for acme"), keep it: set up only what that needs, then start exactly that play. Keep each message short: what you did, what you need from them. Every step can be skipped once it's done, so start by finding out where they are.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so Claude Code's allowed-tools patterns match.

The user's words (an idea, a rule, a decision) go in single quotes, with an apostrophe written as `'\''`: in double quotes the shell changes them (`"over $50M"` is saved as `over 0M`). When a command gw prints has a `"<…>"` blank for their words, replace its double quotes too.

## 1. Tools
Run `gw doctor`. Its `greenware version` line says whether a newer release is out; if so, offer `gw upgrade` before setting anything up (it takes a few seconds).
- **Clay CLI missing:** run `gw doctor --fix`. It installs the Clay CLI with Bun into `~/.greenware` (no sudo).
- **Claude Code missing:** a play's stages run on Claude Code, so it has to be installed and signed in on this machine whichever agent you are. Tell the user to install it from https://code.claude.com and sign in, then run `gw doctor` again. The demo works without it.
- **Herdr missing:** that's fine. It's optional; plays then run in the background and you report on them.
- If doctor shows a factory and clients, skip to the first step that isn't done (`gw client status <id>` tells you).
- A Greenware update doesn't reset setup. If the factory and client logins already work, don't offer the demo, factory setup, or Clay's starter onboarding after an update. If a login expired, reconnect only that client.

## 2. Demo (first time only)
Offer: "Want to see a whole play run on a simulated Clay first? It takes about a minute and costs nothing." If yes, run `gw demo` and explain the output in four lines: the questions, Gate A, the build and checks, Gate B. Say where a person decides.

## 3. The factory
If `gw doctor` says there's no factory, ask where it should live (default `~/factory`), then run `gw init <folder>`. gw uses it from any folder from then on. If gw already remembers another factory that still exists, `gw init` leaves that one remembered; add `--remember` only when the user wants the new folder to become their default.
- **Where plays are saved:** once the first client is ready (so its files are in the first commit), ask one question: "Should I save every play, and what it taught, to a private GitHub repository with pull requests (recommended), or to git on this computer only?" Then run what they chose, never a choice they didn't make:
  - GitHub: ask for the repository as `<owner/name>` and run `gw save --to github --repo <owner/name>`. That sends nothing yet: it prints what would go, where to and who can read it. Show the user those lines word for word, say that all their clients share that repository, and ask. Only after their yes, run the same command with `--confirm`. If gw says it isn't there, ask before adding `--create`, which makes it, private, only after their yes (keep it in the `--confirm` command). gw refuses a public repository. It needs `gh` signed in: if it isn't, the user runs `gh auth login` themselves.
  - This computer: `gw save --to computer`.
  - Not now: leave it. `gw save` offers it again any time.
  Don't run `git init`, `git add` or `gh repo create` for it yourself: gw checks every file for logins, keys and contact lists before it commits.
- **Herdr:** if `gw doctor` shows Herdr, or you're running inside it (the `HERDR_ENV` variable is set), run `gw herdr setup`. Each play then opens in its own tab: the maestro (a Claude you talk to about that play) on the left; the play's live status top right; the working stage agent bottom right, while a stage runs.

## 4. The first client
1. Ask for the client's company domain, for example acme.com. Pick a short lowercase id (`acme`). Run `gw client add <id> --domain <domain>`.
2. **Clay sign-in.** Run `gw client login <id>` **in the background** (it waits for the user). Read its output until it shows a URL and a code. Give both to the user: "Open this link and enter this code to sign in to <Company>'s Clay workspace." Wait for the command to finish. It pins the workspace when it does. `gw client login` isn't pre-approved: ask the user before you run it and wait for their yes, even if your agent would run it without asking.
   - **A workspace mismatch is the user's call, never yours.** `gw client login` and `gw client research` refuse a Clay workspace whose name doesn't look like the client's (a personal workspace, or another company's) and print the command that confirms it. Stop and tell the user: "That signs in to <workspace name>, which doesn't look like <Company>'s. If it is theirs, run this in your own terminal and answer yes: `gw client login <id>`" (add the `--workspace <id>` it prints when the login has several). Never run `gw client login --yes` or `gw client suppression --yes` (`--yes` is refused without a terminal anyway), and don't try to pin or confirm the workspace another way. Wait for the user to say they ran it, then check with `gw client status <id>`.
3. **Research.** Tell the user it takes about 5–10 minutes. Agents read the company's website and the Clay workspace (read-only). Then run `gw client research <id>` in the background (it runs longer than a Bash call can wait) and wait for it to finish. If it refuses with "Not pinned … may not be <Company>'s workspace", hand the printed `gw client login <id>` command to the user as in step 2 and don't go on until they've run it. Then summarize `clients/<id>/research/brief.md` in five lines: who they are, the opportunity, the risk and the recommended plays.
4. **The client sheet.** Run `gw client sheet <id>` and show the user the page: the questions first, then each guess with its evidence. Ask: "Is this right for every play for <Company>?" When they say yes, run the `gw client approve <id> --expect <code>` command the page ends with, adding `--correct '<line>=<their words>'` for each line they changed. When a question has no recommended answer, the command has a `<1 or 2>` blank: ask them which, never choose it yourself. Approving is the user's: `gw client approve` isn't pre-approved, so run it only on their explicit yes to the page they saw, never as part of research. If it says the sheet changed or was read again, show what it printed and ask again.
5. Run `gw client status <id>`. Required items should all be ✓. Mention the optional ones (golden records, decisions) as things you can add later, and only if they ask.

## 5. The first play
If `gw idea` refuses because the workspace may not be the client's, hand the printed command to the user as in step 2. If they already told you what to build, use that. Otherwise list the research brief's recommended plays (under `## Recommended plays`), numbered, and ask which one or what they want in their own words. Then start the play with the words on stdin, in a quoted heredoc with no indent. On the command line the shell would change them (`"over $50M ARR"` is saved as `over 0M ARR`):

```bash
gw idea <id> - <<'GREENWARE_IDEA'
<their words, exactly as they gave them>
GREENWARE_IDEA
```

Compare the `idea:` line it prints with what they said.

- With Herdr running, the play opens in its own tab: tell them to switch to it (the `gw:<client>` workspace) and talk to its maestro there.
- If gw says Herdr isn't running, tell them to open Herdr; the play appears there on its own.
- Without Herdr, stages take minutes, longer than a Bash call can wait: add `--detach` (`gw idea <id> - --detach <<'GREENWARE_IDEA'`). It creates the play, starts the run in the background and prints `next: gw wait <id>/<play>`. Run `gw wait <id>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own), and again while it exits 124. Report where it landed and what it needs from the `next` line it prints: usually questions. From here follow the greenware-idea skill: it carries the play on to published in this conversation. If it exits 3, quote the status and offer the greenware-unblock skill; an interrupted run recovers with `gw retry <id>/<play>`.

## Afterwards, tell them how it works
- "Tell me an idea in your own words, any time. I'll take it from there, and I'll come back when it needs you." That's the greenware-idea skill.
- "Two decisions are always yours: building it and publishing it. Before each, I'll tell you what it does, what it costs and what isn't certain, and you answer in your own words."
- "Come back whenever you like and ask where we got to." A new session is fine too.
- "For everything behind a decision, file by file, type /greenware-gates." (Tell them the form their agent uses: in Codex, type `$` and pick it from the list; in OpenCode 2, type `@greenware-gates`.)
- In Herdr, each play has its own tab with a maestro pane you can talk to.

Never paste client employees' emails or phone numbers into chat. Never touch `clients/<id>/.clay/`.
