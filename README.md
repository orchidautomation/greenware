<img src="assets/icon.svg" width="64" height="64" alt="">

# Greenware

**From raw idea to verified Clay workflow.**

```bash
curl -fsSL greenware.sh | sh
```

Then open Claude Code and say **"set up Greenware"**. From there you talk and it runs `gw` for you. The installer puts `gw`, the Clay CLI, the Claude Code skills and the Herdr plugin in place. Setup walks you through:
1. a one-minute demo of a full play on a simulated Clay (no account, no cost);
2. your factory folder;
3. your first client: Clay sign-in, research of the company and its workspace, and its standards;
4. your first play, picked from the research's recommendations or in your own words.

You click one link (the Clay sign-in) and make the decisions: answers to a play's questions, and the two approvals. Everything else is the agent's job. Prefer a terminal? `gw start` runs the same setup there, and every step is a plain `gw` command underneath.

You need macOS or Linux and [Claude Code](https://code.claude.com) signed in (the agents run on it). Real workspaces need a Clay account. [Herdr](https://herdr.dev) is optional and gives each play its own tab.

Greenware is an open-source, local-first factory for GTM engineers. You drop in a raw idea:

```bash
gw idea acme "lookalikes off last 45 days of closed-won, routed to AEs in Salesforce"
```

Agents then take it the rest of the way, the way a software factory works, except the output is a **Clay Workflow** instead of code:

```
Decompose → Clarify → Research → Spec + Contract → Plan
   ◆ Gate A: you approve the spec, the pass/fail contract, the plan and the budget
Build (official clay CLI) → Verify (an independent agent, on real records and holdouts) → Audit
   ◆ Gate B: you approve going live for one exact snapshot
Publish (never launches sequences) → Document
```

- **Asks only what blocks the plan.** Clarify answers what it can from your client context and the Clay workspace. It asks you at most 5 questions, each with a recommended default you can accept with one key.
- **Agents propose, the engine verifies.** Deterministic code checks every stage's output. After Build, the engine itself validates the graph, enforces read-back after every node edit, and records the exact snapshot under review.
- **The verifier is independent.** It never sees the builder's reasoning, and only it can read your holdout ("gold") data. A failed check sends the play back to Build with a fix list, up to 3 loops. Anything it couldn't verify is shown to you at Gate B.
- **Safe by construction.** Every Clay call goes through `clayx`:
  - permissions per stage (the planner can't build, the builder can't publish)
  - list building through saved Audiences: free, changes no records, always named `[GREENWARE] …`, and only the factory's own audiences can be edited
  - one client, one login, one workspace, asserted on every call
  - a hard credit budget per play
  - a ledger of every call
  - publish only with a Gate B approval of the current snapshot, always `--no-launch-sequences`
- **Herdr-native.** Each play is a tab and each stage is a live Claude Code pane you can watch or take over. Plays that need you show up in Herdr's sidebar and, through Herdr's phone and Telegram plugins, on your phone.
- **Twin mode.** A stateful digital twin of the Clay Workflows CLI, with a catalog of real-shaped action schemas. It reproduces the traps real builds hit (edge lists replaced wholesale on update, `graph validate` exiting 0 when invalid, unmapped required inputs, missing default routes), so you can run the whole pipeline with no Clay account and no credits.

> Status: early. Everything above runs end to end on the twin, and with real Claude Code agents in Herdr. Live Clay builds need your Clay CLI sign-in (`gw doctor` tells you what's missing).

## What the installer does

- **CLI:** the newest release goes in `~/.greenware/app`, with a `gw` launcher in `~/.local/bin` (added to your shell's PATH if needed). Bun is installed first if it's missing.
- **Clay CLI:** installed with Bun into `~/.greenware/clay-cli` if `clay` isn't already there (no Node, no sudo).
- **Claude Code** (if installed): adds the `greenware` plugin marketplace from the install folder and installs `greenware@greenware`. Restart Claude Code or run `/reload-plugins`.
- **Herdr** (if installed): links the Greenware plugin and adds its keys when your Herdr config has none: `prefix+i` idea, `prefix+a` questions, `prefix+y` gates, `prefix+m` board.

`gw update` moves everything to the newest release; `gw update v0.5.0` (or `curl -fsSL greenware.sh | sh -s -- v0.5.0`) pins one. Skip a part with `GREENWARE_SKIP_CLAUDE=1`, `GREENWARE_SKIP_HERDR=1` or `GREENWARE_SKIP_CLAY=1`; `GREENWARE_NO_START=1` skips the `gw start` offer. `gw doctor` checks everything later. Read the script first if you like: [scripts/install.sh](scripts/install.sh).

## From a raw ask to a live workflow

1. **Onboard the client once:** `gw start` does it, or by hand: `gw client add <id> --domain <company.com>`, `gw client login <id>`, `gw client research <id>`, `gw client standards <id> --accept`. `gw client status <id>` shows what's left; golden records and decisions are optional extras.
2. **After a call:** `gw idea <id> "<the raw ask, as they said it>"`. Clarify answers what it can from the client's context, standards, decisions and functions, and asks you only what blocks the plan.
3. **Gate A:** approve the plan, contract, prerequisites and budget. If the planner asks for rulings, approve with them: `gw approve <play> --gate A --comment "…"`. If a later stage needs a ruling, `gw reopen <play> --gate A --comment "…" --approve` replans with your ruling as the approval, and `gw accept <play> --comment "…"` accepts a Verify or Audit finding.
4. **Gate B:** approve publishing the exact production version (the go-live edits are applied and read back before this gate).

## Git

Keep your factory folder in its own private repo, separate from this one. `gw init` writes a factory `.gitignore` that keeps Clay logins, holdouts, ledgers and the engine's secret out. Commit the rest as your audit trail. See [docs/git.md](docs/git.md).

## Try it in 60 seconds (twin mode: no Clay account, no model calls)

`gw demo` runs a whole play on the Clay twin with scripted agents. Step by step, from a clone:

```bash
git clone https://github.com/orchidautomation/greenware greenware && cd greenware && bun install
bun link                                     # puts `gw` on your PATH (~/.bun/bin)
mkdir /tmp/factory && cd /tmp/factory
gw init --runner scripted --clay twin
gw client add acme --workspace-id ws_demo
gw idea acme "lookalikes off last 45 days of closed-won, routed to AEs" --id lookalikes-01
gw answer acme/lookalikes-01 --defaults      # Research → Spec → Plan, stops at Gate A
gw approve acme/lookalikes-01 --gate A       # Build → Verify → Audit on the twin, stops at Gate B
gw approve acme/lookalikes-01 --gate B       # Publish → Document → done
gw board                                     # the board
```

To use real agents, run `gw init --runner headless` (each stage is a `claude -p` session under your own Claude Code login) or `--runner herdr` (below). Use `--clay live` for your real workspace.

## The board

`gw board` opens a full-screen terminal board:
- **Plays:** a matrix of plays × stages, with wait times.
- **Inbox:** answer questions inline; `d` accepts the default.
- **Gates:** `a` approves, `x` rejects with a comment.
- **Detail tabs for each play:** Spec, Plan, **Graph** (the workflow drawn in box characters), **Contract** (each assertion with its verdict), Log and Cost.
- **Other keys:** `r` retries a stuck play and `n` drops in a new idea.

## Run it in Herdr (the full experience)

| Greenware | In [Herdr](https://herdr.dev) |
|---|---|
| Client | A workspace, `gw:<client>`, whose first tab shows a live board |
| Play | A tab: the maestro on the left; on the right, what's moving: the viewer on top (it renders the play, reports to Herdr and runs the engine) and the working stage agent under it. |
| Maestro | The tab's left pane: a Claude Code session you talk to about the play. It tells you where the play stands, asks you its questions and records your answers, summarises each gate and explains failures. Approving or rejecting through it always asks you to confirm. Turn it off with `herdr.maestro: false`. |
| Stage | A live Claude Code pane under the viewer, open only while its stage runs. Watch it, or type in it to steer that stage. |
| Questions, gates, failures | The play shows as **blocked** in Herdr's Agents sidebar with the reason, plus a notification |
| Decisions | The maestro, popups from the Greenware plugin (idea, inbox, gates), the board, or `gw answer` / `gw approve` |

```bash
herdr
cd ~/factory && gw herdr setup        # links the plugin, installs the Factory view, sets runner: herdr
gw idea acme "route inbound demo requests to the right AE"
```

The first time a stage starts, Claude Code asks you to trust the factory folder. Trust it once; every play under it is covered. Each stage reads a snapshot of its context from `.greenware/context/` inside its play folder, so stages never ask for extra folder access. The snapshot never includes holdouts or Clay logins. `gw herdr setup` points the plugin at your factory folder; the installer already added its keys (`gw herdr setup` prints them if you need them again).

## Drive it from Claude Code

The installer sets this up. Without it (skills only; they call `gw`, so install the CLI too):

```text
/plugin marketplace add orchidautomation/greenware
/plugin install greenware@greenware
```

Skills:
- `greenware-setup` (sets everything up for you: factory, first client, first play)
- `greenware-client` (onboard another client)
- `greenware-guide` (how to use gw end to end, and what's next)
- `greenware` (status)
- `greenware-idea`
- `greenware-inbox` (answer questions)
- `greenware-gates` (review; only you approve)

## Set up a real client

Ask Claude Code to "onboard acme.com", or run `gw start`. By hand:

```bash
gw doctor --fix                                      # checks everything; installs the Clay CLI if missing
gw init ~/factory                                    # once; gw uses it from any folder afterwards
gw client add acme --domain acme.com
gw client login acme                                 # one isolated Clay login per client; pins its workspace
gw client research acme                              # onboard from the domain (a few minutes)
gw client standards acme --accept                    # after you've read the proposed standards
```

`gw client research` does the onboarding a GTM engineer would do on day one. First the engine reads the client's Clay workspace (read-only, and it pins the workspace): the Knowledge Hub business context, which integrations are connected, the existing workflows and their graphs, and the budgets. Then one research agent with web access but no shell and no Clay access reads those facts, studies the company's site, customers, pricing, competitors and news, and checks all of it against the factory's playbooks. It writes:

- `clients/acme/CLAUDE.md`: company, ICP, personas, systems, suppression rules, existing workflows agents must not touch, budget and sources, with every inference marked **(confirm)**. A CLAUDE.md you've edited by hand is never overwritten; the result goes to `CLAUDE.proposed.md` instead.
- `clients/acme/functions.md`: the function shortlist. It names which of the workspace's Clay functions to reuse for which job (account resolution, employment checks, eligibility, enrollment), which to test first and which to avoid, plus the gaps no function covers. The engine reads every function (`functions list`, then `functions get` on each); one files-only agent writes the prescriptions; the engine checks that every function is placed and no id is invented. Plans must include a `## Function reuse` table, and an id the catalog doesn't have fails the Plan stage. Refresh it with `gw client functions acme`.
- `clients/acme/research/brief.md`: positioning, a critique of the ICP against the evidence, ranked buying signals, competitors, 3–5 recommended plays (each with a paste-ready `gw idea` line) and kickoff questions with defaults.

Resolve the **(confirm)** items, then add labeled holdouts. Your CRM sync already lives in Clay Audiences, so save the cut as an audience and export it:

```bash
gw clay audiences create --entity-type companies --name "[GREENWARE] Closed-won: last 12 months" --filter won.json
gw client gold acme closed_won_12m --audience <audience-id>    # → clients/acme/gold/closed_won_12m.jsonl
```

Only the Verify stage can see `gold/`. The export removes email and phone fields unless you pass `--keep-contact`.

### What lives where

`CLAUDE.md` is yours. Greenware writes it once at onboarding, then only proposes changes (`CLAUDE.proposed.md`) and never patches it. Engine state has its own homes, all copied into every stage's context:

| File | What | Written by |
|---|---|---|
| `clients/<id>/workspace.json` | saved audiences, record counts, field ids and types | `gw client refresh` (also run by onboarding) |
| `clients/<id>/resources.json` | everything Greenware created in the workspace (audiences, fields, workflows), with the play and stage | clayx, at the moment Clay confirms it |
| `clients/<id>/decisions.md` | decisions in force (`outreach.sequencer = instantly`) | `gw client decide`; history in `decisions.jsonl` |
| `plays/<client>/<play>/prereqs.json` → `setup.json` | the fields, audiences and records a play needs; created by the engine when you approve Gate A, ids recorded in the signed `setup.json` | Plan, then the engine |

### MCP servers

Agents load your Claude Code MCP servers. In `dontAsk` mode a tool only runs if it's on the allow list in `factory.yaml`, which defaults to Firecrawl:

```yaml
agents:
  mcpAllow: [mcp__firecrawl]     # add read-only research servers here; leave out ones that send or write
```

Only the stages listed in `agents.mcpStages` (default: Research) get these tools, never a stage that can build, spend or publish in Clay. A stage with web tools also can't read record contents from Clay (people, companies, rows, run inputs); it sizes lists with counts. That way a prompt-injected page can't send client data out.

## Commands

| Command | What it does |
|---|---|
| `gw start` | Guided setup: tools, a demo, your factory, your first client and play (run again to continue) |
| `gw demo` | A whole play on a simulated Clay: no account, no cost |
| `gw init [folder]` | Create a factory (gw then uses it from any folder) |
| `gw client login <client>` | Sign the client in to its Clay workspace and pin it |
| `gw client research <client>` | Onboard a client from its domain: CLAUDE.md and a research brief |
| `gw client refresh <client>` | Re-read workspace facts into `workspace.json` |
| `gw client decide <client> <key> "<value>"` | Record a client decision (latest per key wins) |
| `gw reopen <play> --gate A\|B --comment …` | Void a passed gate from a stopped play and replan with your rulings |
| `gw client functions <client>` | Shortlist the workspace's Clay functions: which to reuse, for what, which to avoid |
| `gw client gold <client> <name> --audience <id>` | Export a saved audience as a holdout for Verify |
| `gw idea <client> "<idea>"` | Start a play |
| `gw status` / `gw board` | Board (plain or full-screen) |
| `gw show` / `gw logs <client>/<play>` | A play's state, artifacts and activity |
| `gw questions` / `gw answer <play> Q1 "…"` / `--defaults` | Clarify |
| `gw answer <play> reading "…"` | Correct how the agent read your idea, while Clarify waits on you |
| `gw approve` / `gw reject <play> --gate A\|B [--comment …]` | Gates. At Gate A, rulings the planner asked for (`needs-ruling.md`, blocked requirements) need `--comment`; `gw reject … --approve` replans and approves on your ruling |
| `gw retry <play> [--from build]` | Re-run a blocked or manual play with fresh budgets, or resume a stopped one |
| `gw stop <play> --comment …` | Take a play off the active board |
| `gw clay <args>` | The guarded Clay CLI (for people: reads, plus saving `[GREENWARE]` audiences) |
| `gw herdr setup\|open\|doctor` | Herdr integration |
| `gw doctor` | What's installed and signed in |
| `gw update [vX.Y.Z]` | Update this `gw`: the newest release, or a clean checkout of main to origin/main |

## How it's built

- **Engine** (`src/core/`): file-based. A play is a folder holding `state.json`, `events.jsonl` and its artifacts. Stage outputs are validated by code, never by an LLM.
- **Runners** (`src/runner/`):
  - `headless`: `claude -p`
  - `herdr`: interactive panes
  - `scripted`: recorded fixtures for tests and demos
- **`clayx`** (`src/clay/`): classifies every command against Clay's real command tree (286 paths), enforces stage permissions, budgets and the workspace check, and keeps the ledger. Contains the twin.
- **Knowledge** (`knowledge/synthesis/`): what the agents read. It covers how Clay Workflows work, practitioner patterns, 16 workflow blueprints and the factory method. It was distilled from Clay's official skills and CLI, about 7,400 practitioner posts, about 110 videos, about 310 Clay pages and 692 newsletter posts. Rebuild the corpus with `scripts/ingest/`.

## Develop

```bash
bun install
bun run check        # typecheck + tests
```

## License

MIT
