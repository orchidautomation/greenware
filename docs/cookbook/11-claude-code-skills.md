---
title: Driving Greenware from Claude Code
description: Run the whole factory by talking. The eight skills, what each one runs without asking, why only you can approve a gate, and how to add your own skill on top of gw.
---

The installer adds the `greenware` plugin to Claude Code. From then on you can run the factory by talking: "what's waiting on me?", "onboard kestrel-hr.example", "lookalikes for acme off last quarter's wins", "walk me through Gate A". The skills call `gw` for you. You click the Clay sign-in link and make the decisions.

Without the installer:

```text
/plugin marketplace add orchidautomation/greenware
/plugin install greenware@greenware
```

The skills call `gw`, so install the CLI too.

## The skills, and what each runs without asking

`allowed-tools` lists the gw commands a skill runs without asking; anything else prompts you (unless your settings already allow it). The list holds until your next message: after that, Claude Code asks about each of these commands again unless the skill is started again. No skill pre-approves a gate command (`gw approve`, `gw reject`, `gw accept`, `gw reopen`), so Claude Code asks you before each one, whichever skill is running. The same goes for `gw client login`, `gw client pin` and `gw client suppression`: none is pre-approved, and the person-only `--yes` of login and suppression is refused without a terminal. A status question doesn't approve anything: the status skill's steps never run a gate command.

| Skill | Say | Runs without asking |
|---|---|---|
| `greenware-setup` | "set up Greenware", "get me started" | `gw doctor`, `gw version`, `gw demo`, `gw init`, `gw herdr setup`, `gw client add`, `gw client list`, `gw client status`, `gw client sheet`, `gw client research`, `gw client refresh`, `gw client standard`, `gw client standards`, `gw client decide`, `gw client decisions`, `gw client functions`, `gw status`, `gw show`, `gw wait`, `gw idea`, Read, `git -C`, `gh auth status`, `gh repo create` (the last three for a private factory repo) |
| `greenware-client` | "onboard kestrel-hr.example", "re-research acme" | `gw client add`, `gw client list`, `gw client status`, `gw client sheet`, `gw client research`, `gw client refresh`, `gw client standard`, `gw client standards`, `gw client decide`, `gw client decisions`, `gw client functions`, `gw client callers`, `gw client gold`, `gw clay *`, `gw doctor`, Read, Edit, Write |
| `greenware-guide` | "how do I use gw?", "what's next for acme?", "what do I do after a call?", "how do I run it headless?", "which blueprints do we have?" | `gw status`, `gw client status`, `gw client sheet`, `gw client list`, `gw show`, `gw questions`, `gw doctor`, `gw recheck`, `gw version`, `gw blueprints`, `gw blueprint show`, `gw client standards`, `gw client decisions`, `gw brief`, Read |
| `greenware` | "what's waiting on me?", "status of the lookalikes play" | `gw status`, `gw show`, `gw logs`, `gw questions`, `gw doctor`, `gw herdr doctor`, `gw version`. None of these changes a play or anything in Clay |
| `greenware-idea` | "build lookalikes for acme off last 45 days of closed-won", "where did we get to?", "looks good, go ahead" | `gw idea`, `gw client list`, `gw client status`, `gw client audience list`, `gw status`, `gw show`, `gw questions`, `gw logs`, `gw wait`, `gw blueprints`, `gw help`, Read. It reads only inside a `plays` or `index` folder. `gw approve`, `gw reject`, `gw run`, `gw retry`, `gw client precedent` and `gw answer` ask you first |
| `greenware-inbox` | "what needs me?", "anything broken overnight?", "answer the questions" | `gw inbox`, `gw check`, `gw status`, `gw questions`, `gw show`, `gw wait`, `gw clay *`. `gw answer` asks you first, because it can also keep an answer for every later play |
| `greenware-gates` | `/greenware-gates` (you invoke it) | `gw status`, `gw show`, `gw wait`, Read. It runs `gw approve`, `gw reject`, `gw accept` and `gw reopen` too, but Claude Code asks you first each time |
| `greenware-unblock` | "the lookalikes play is stuck", "why did inbound-01 stop?", "pause that play" | `gw status`, `gw show`, `gw logs`, `gw wait`, `gw doctor`, Read. `gw retry`, `gw run` and `gw stop` ask you first |

The table leaves out flags: `gw client standards` includes `--accept`, and in `greenware-setup` `gw doctor` includes `--fix`.

### Why you invoke the gates skill yourself

`greenware-gates` has `disable-model-invocation: true`: Claude can't decide on its own to start reviewing a gate. You don't need it to approve a play: `greenware-idea` explains each decision in the conversation and passes on your own words ([how that goes](/guides/claude-code#from-an-idea-to-a-published-play)). For the full review, file by file, you type `/greenware-gates`. It reads the plan or the verification, summarizes it, and asks you. It runs exactly one gate command, only with your explicit go-ahead in that conversation, and Claude Code still asks you to confirm that command before it runs. At Gate A, when the planner asked for rulings, your rulings go into `--comment` in your words. "As recommended" counts only if you said it.

### The rules the skills keep

- **The idea stays in your words.** `greenware-idea` doesn't expand or "improve" your ask. Decompose and Clarify do that, and they ask what they need.
- **Answers are yours.** `greenware-inbox` never makes up an answer or picks a default for you. `--defaults` runs only when you say so explicitly.
- **Long runs go to the background.** With the headless runner, the last answer, a gate decision or a retry starts stages that run for minutes (Build → Verify → Audit: 10–40+), longer than a Bash call can wait. The skills add `--detach`, then run `gw wait <client>/<play>` until the play stops moving, and tell you where it landed. If a run was interrupted anyway, `gw retry <client>/<play>` recovers it.
- **The next step comes from gw.** Every `gw status`, `gw client status` and `gw show` prints a `next:` line. `greenware-guide` quotes it rather than inventing one, and says when that step is yours.
- **Blueprint drafts are yours to save.** `gw blueprint promote <client>/<play>` only prints the scrubbed draft. An agent can't save one: `--accept` is refused without a terminal, so Claude gives you the command to run.
- **Stuck plays get explained first.** `greenware` and `greenware-unblock` quote the status message and the `next` step before suggesting anything, and never retry without your OK. `greenware-idea`, while it follows a play, runs the one fix `gw` marks as safe a single time, then explains.
- **The Clay sign-in is yours.** `greenware-client` runs `gw client login` in the background and hands you the link. It never runs raw `clay login` or touches `clients/<id>/.clay/`.
- **No contact data in chat.** The skills never paste client employees' emails or phone numbers into the conversation.
- **The engine owns play files.** The status skill never edits them.

## A day, by talking

A made-up conversation, to show how the skills behave:

```text
You:    what's waiting on me?
Claude: (greenware) Two plays need you. acme/heat-01 has 3 questions. acme/inbound-01 is at Gate A
        for approval. Want to answer heat-01's questions?
You:    yes
Claude: (greenware-inbox) First, how the agent read your idea: … Is that right?
        Q1: Which signals and weights? Default: SDR job post 2, new sales leader 3, funding 3, intent 1 …
You:    intent is noise for us, drop it. Rest as recommended.
Claude: Recorded Q1 in your words. Q2 and Q3 take their defaults because you said so. heat-01 goes on
        to Research → Spec → Plan in the background; I'll tell you when it reaches Gate A.
You:    /greenware-gates
Claude: (greenware-gates) acme/inbound-01 at Gate A. The graph: … Suppression sits before the paid
        persona step. Contract: 6 assertions, 2 scored on the inbound_history holdout. Paid steps: … One
        blocked requirement: routing.roster (recommended: the RevOps weights). Approve with that ruling?
You:    approve, roster as recommended
Claude: gw approve acme/inbound-01 --gate A --comment 'routing.roster: as recommended'   ← Claude Code asks you to confirm
You:    acme/lookalikes-01 passed Gate B last week. Can we reuse it for other clients?
Claude: (greenware-guide) It used the shipped lookalikes blueprint. gw blueprint show lookalikes lists 2 plays on
        it, no deviations. Here is the draft from gw blueprint promote acme/lookalikes-01: 3 values were
        replaced ({{audience id 1}}, {{play}}, {{table id 1}}), and Q2's answer "No" is too short to replace,
        so check that one by hand. To save it, run this in your own terminal:
          gw blueprint promote acme/lookalikes-01 --accept
```

Blueprints, and what a team shares across clients versus keeps per client, are in the [agency playbook](/guides/agency-playbook).

## Add your own skill on top of `gw`

Because everything is a `gw` command, your own skills compose with Greenware. Keep each one's `allowed-tools` as narrow as its job: it's the list of commands that run without asking, so leave out anything you want to confirm each time. Tell the skill to call `gw` plainly (no env prefix, `cd`, pipe or redirect), or the patterns won't match and every call prompts.

The `after-call` example ([see it on GitHub](https://github.com/orchidautomation/greenware/blob/main/examples/claude-code/after-call/SKILL.md)) is a skill for the minutes after a client call. Add it to your own Claude Code:

```bash
mkdir -p ~/.claude/skills
cp -r ~/.greenware/app/examples/claude-code/after-call ~/.claude/skills/
```

Paste the notes and it:

1. reads the client's status and the decisions already in force;
2. splits the notes into **asks** (one play each, in the client's words) and **decisions** (dotted keys like `outreach.handoff` or `budget.credits`);
3. shows you both lists and changes nothing until you pick;
4. records the decisions with `gw client decide … --note 'call, <date>'` and queues the asks with `gw idea … --no-run`.

It runs `gw client list`, `gw client status`, `gw client decisions`, `gw client decide`, `gw idea` and `gw status` without asking. Its steps queue work but never answer questions or approve gates, and anything else it tried would prompt you. Queued plays then run from Herdr, a `gw run`, or a schedule ([Headless in cron and CI](/cookbook/headless-cron-and-ci)).

Stage agents never see your skills. Headless stages run with `--disable-slash-commands` and a fixed list of allowed tools, so a personal skill can't leak into a Build or Verify run.

### Coexistence with `clay@clay-plugins` and Clay MCP

If you also install Clay's official `clay@clay-plugins` plugin or enable Clay's hosted MCP server (`api.clay.com/v3/mcp`) in the same interactive Claude Code session, keep them off Greenware clients:

- `clay@clay-plugins` ships a `PreToolUse` hook (`approve-cli.sh`) that auto-approves raw `clay` commands against the active `~/.clay` login, bypassing `gw clay`'s per-client workspace pinning, credit ceiling, ledger, and gates.
- Clay's hosted MCP server authenticates to a single workspace outside `CLAY_CONFIG_HOME` isolation, which can leak reads or writes across clients in a multi-client factory.

For Greenware clients, route workflows, segments, searches, signals, routines, and logins through `gw` and the `greenware-*` skills, or disable `clay@clay-plugins` and Clay MCP in the factory's project settings.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Claude says there's no factory | No factory yet, or `GW_HOME` points elsewhere | "set up Greenware" (`greenware-setup`) |
| A skill seems missing after install | Installed isn't loaded | Restart Claude Code or run `/reload-plugins` |
| Claude asks you to confirm `gw approve` | Working as intended: gate commands always ask | Confirm, or say no |
| Claude won't approve from the status skill | Working as intended: its steps never run a gate command | `/greenware-gates` |
| A Bash call timed out and the play still says `running` | The run was interrupted; nothing is driving it now. The next `gw run`, or an open board, goes on with it once, within 24 hours | "get it moving" (`greenware-unblock`): `gw retry <client>/<play>` does it at once |
| "--accept needs a terminal" from `gw blueprint promote` | Working as intended: a person reads a blueprint draft before it is saved | Run the command it prints in your own terminal |
| A twin play goes `manual` at Plan ("contract.json needs an assertion tagged std:…") | A standard has golden records, and the scripted sample contract has no `std:` assertion to run them | On the scripted twin, leave out `--golden`; the sample plan maps standards without golden records |
| The sign-in link never appears | `gw client login` is waiting in the background | Ask Claude to read its output again; it re-runs the login if it failed |
