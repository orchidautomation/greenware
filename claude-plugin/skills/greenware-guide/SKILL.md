---
name: greenware-guide
description: How to use Greenware (gw) end to end, and what has to happen at each step, from onboarding a client to a raw ask after a client call to a live, verified Clay workflow. Use when the user asks "how do I use gw", "what's next for <client>", "what do I do after a call", "how do I get this live", "how do I run it headless", "how do we reuse our best plays across clients" (blueprints), or seems unsure which gw command fits. Also to explain a play to someone at the client ("explain acme's lookalikes play to their Salesforce admin", "what do the reps need to know", "draw the data flow for this play"). Also when someone asks about a client ("tell me about acme", "what are acme's defaults", "who do we never contact at acme", "which Clay functions do we use for acme and why"), about how the team works, or about git and GitHub for a factory (one repo or many, branches, PRs, what to commit).
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw client status *), Bash(gw client sheet *), Bash(gw client list), Bash(gw show *), Bash(gw questions *), Bash(gw doctor), Bash(gw recheck), Bash(gw recheck *), Bash(gw version *), Bash(gw blueprints), Bash(gw blueprints *), Bash(gw blueprint show *), Bash(gw client standards *), Bash(gw client decisions *), Bash(gw brief *), Read
---

# Using Greenware end to end

This skill explains. To take an idea or a play forward, follow the greenware-idea skill: it goes from the idea to a published play in one conversation.

Greenware turns a raw GTM ask into a verified, documented Clay Workflow. Agents do the work. The person makes two decisions (Gate A and Gate B) and the occasional one-line ruling. Always ground your guidance in the user's actual state: run `gw status` and, for a client, `gw client status <id>` before you advise. Every one of them prints a `next:` line (and `--json` has a `next` field): quote it as the next step instead of working it out yourself. A `next` that needs a person (an answer, a gate, a Clay sign-in) is theirs to give.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder; an idea's heredoc and the practice factory's variables below are the exceptions), so Claude Code's allowed-tools patterns match. Refer to a play as `<client>/<play>`.

The user's words (an idea, an answer, a comment, a reason, a rule) go in single quotes, with an apostrophe written as `'\''`: in double quotes the shell changes them (`"over $50M"` is saved as `over 0M`). When a command gw prints has a `"<…>"` blank for their words, replace its double quotes too.

Try without a Clay account or credits: `gw demo`, or a twin factory (`gw init <dir> --runner scripted --clay twin`, with `GW_HOME=<dir>` and `GW_TWIN_WORKSPACE=seeded`, without which the sample play's Gate A is refused on the empty twin workspace). The scripted runner plays back one fixed sample play. The fastest path adds the client with `gw client add acme --domain acme.com --workspace-id ws_demo` and goes straight to `gw idea`. The full onboarding walk works there too: `gw client add acme --domain acme.com`, `gw client login acme`, `gw client research acme` (it proposes the five core standards), the `gw client approve` command its page ends with, then `gw idea`; the sample plan maps every standard the client has. The twin has no holdouts: Gate A lists that and an approval goes ahead without them, and Gate B needs `--accept-unverified '<reason>'`, and `--ack-no-standards` when the client has no standards. Parse state with `--json` (`gw status --json`, `gw show <ref> --json`). Queue without running with `--no-run`, then `gw run <ref> --detach`.

## 0. Is gw current, and is the factory set up?
When you start Greenware work in a session, run `gw version --check --json` once. If `updateAvailable` is true, tell the user in one line ("Greenware <latest> is out; you have <version>. Want me to update?") and, if they say yes, run `gw upgrade`. `gw upgrade` refuses while any play is running (it names them): wait for them or stop them first, and never update under a running play. After updating, it re-checks the plays in flight on the new code and lists any that need a replan (`gw recheck` shows the same any time): read each to the user with its command, and run it only when they say so. Don't repeat it in the same session, and don't block on it: an `error` (offline) means skip it. In Claude Code, the plugin's session-start hook may already have told you; then don't check again.

`gw doctor`. If there's no factory, or a client isn't ready, use the greenware-setup skill: you run every step for the user (they only click the Clay sign-in link and make decisions). In a terminal they can also run `gw start` for the same guided setup. Install gw (with these skills for Claude Code, the Clay CLI and the Herdr plugin): `curl -fsSL greenware.sh | sh`; update with `gw upgrade` (same as `gw update`; `gw update --check` only reports). `gw help <command>` shows one command's usage. To show someone the flow with no account: `gw demo`.

## 1. Onboard a client once (`gw client status <id>` is the checklist)
1. `gw client add <id> --domain <company.com>`, then, once the user says yes, run `gw client login <id>` **in the background**: it starts a browser sign-in to that client's Clay workspace and waits. Give the user the sign-in URL and code it prints, and wait for it to finish; then the workspace is pinned. If it says the workspace may not be the client's, don't confirm it: tell the user to run the `gw client login <id>` it prints in their own terminal and answer yes (never `--yes`). Never run raw `clay login`.
2. `gw client research <id>` writes CLAUDE.md, the research brief, workspace facts, the function shortlist and *proposed* standards. It takes 5–10 minutes, so run it in the background.
3. `gw client sheet <id>` prints one page of what Greenware knows about the client: its rules, who must never be contacted, what its fields mean (which stage is closed-won), with questions first and guesses marked. The user corrects and approves it once with the `gw client approve <id> --expect <code>` command it ends with (`--correct '<line>=<their words>'` for each fix); run that only on their explicit yes. Approving adopts the proposed standards. After `gw client refresh <id>`, only the lines that changed are shown. If research proposed none (`gw client status` then names a `gw client standard <id> <key> --rule '…'` next), set the missing core ones that way, with the user's wording. These are always-on rules: what a customer is (including sub-brands), who's off-limits, default personas, ICP, the sequencer, the budget.
4. Golden records: real companies every play must handle right. `gw client standard <id> customer.definition --rule '…' --golden 'companies:<record id>=excluded as customer'`.
5. Decisions, one line each: `gw client decide <id> outreach.sequencer instantly`, plus `slack.connection` and `workflow.read_back`. And the field map, so plays use the client's own fields: `gw client status <id>` lists the common concepts still unmapped; ask the user which field holds each, then `gw client decide <id> fields.<concept> '<field name>'` (or `none`). Fields are read-only unless the user says plays may write one (`--writable`); never add that flag, or accept research's `fields.proposed.yaml`, without their say. When plays will hand work to sales reps, `gw client reps <id>` keeps the one list of them (the greenware-client skill has the steps).
6. Optional holdouts for backtests: save the cut as a `[GREENWARE]` audience, then `gw client gold <id> <name> --audience <id>`. On a Clay plan without Audiences (`gw client status` says so), use a CRM CSV: `gw client gold <id> <name> --csv <file>`; suppression lists are saved by the user in their own terminal with `gw client suppression <id> <name> --csv <file>`.
Repeat `gw client status <id>` until it says **ready for plays**. Never edit CLAUDE.md for the user: engine state lives in workspace.json, resources.json, decisions and standards.

## 2. After a client call: the raw ask
A call usually leaves asks and decisions. Each ask is one play, with the client's own words on stdin in a quoted heredoc, because on the command line the shell turns `$50M` into `0M`:

```bash
gw idea <id> - <<'GREENWARE_IDEA'
<the ask in the words the client used>
GREENWARE_IDEA
```

Each decision is one line: `gw client decide <id> <key> '<value>' --note 'call, <date>'`. Several asks at once: queue them with `gw idea <id> - --no-run` and the same heredoc and run them later with `gw run <client>/<play> --detach` (or a schedule, below). Don't polish an ask: Decompose and Clarify do that. The factory:
- breaks the ask into decisions, then **requirements** (canonical keys), resolved from standards → decisions → precedent → workspace → research, so it asks the user only what's truly open (0–3 questions, each with a default);
- matches a **blueprint** (`gw show <client>/<play>` prints `blueprint: <id>`; see Blueprints below), the factory's proven shape for this kind of play;
- plans on **CRM data first**: an existing audience, then a new `[GREENWARE]` filter, then net-new via Clay Search only with a reason; reuses house **functions** from the shortlist; maps every standard to a node.

Answer questions with `gw questions <client>/<play> --json` and `gw answer <client>/<play> Q1 '…' --expect <print>`, the question's `print` from that output (or the greenware-inbox skill). After each answer gw prints what's still open. `--defaults` accepts every default, but only when the user asks for it; pass `--expect` with the top-level `print` of that output.

## 3. Gate A: the plan (the user decides)
In a conversation, the greenware-idea skill explains the decision and passes on the user's words. For the full review, the user starts it by typing `/greenware-gates` (in Codex, type `$` and pick it from the list; in OpenCode 2, type `@greenware-gates`). Never start it yourself.
The user reviews the spec, the pass/fail contract, the plan, the audience plan, the function reuse, the requirements graph (`requirements.mmd`) and the cost. Approving makes the engine create the prerequisite fields, audiences, and any declared paused signals. **Blocked requirements always need a ruling.**

## 4. Build → Verify → Audit (no human unless something needs one)
Verify tests on real records and the golden companies, one row first, within the play's one credit limit (`maxCreditsPerPlay`, on what Clay metered). It never approves Clay `approval_required` holds itself: if Clay holds a test run, a person decides it with `gw test-data <client>/<play> run --approve <aar_id>` (then `gw retry <client>/<play>`). For a play on a signal, Greenware makes the test events itself, from real records; say "events Greenware made", never "real events". The user can add ones that really happened instead (`gw test-data <client>/<play> add --signal-event <file>`); never write those for them. When something needs the user:
- Accept a finding and keep going: `gw accept <client>/<play> --comment '…'` (the user's words).
- Send findings back to Build with the user's ruling: `gw accept <client>/<play> --fix all|<ids> --comment '…'` (ids from `gw show`, needs-a-human or Build-fixable; a needs-a-human finding it doesn't name stays unruled and stops the stage again).
- Give a ruling that changes the plan: `gw reopen <client>/<play> --gate A --comment '…'`. The play replans and stops at Gate A for the user's review. `--approve` is for a one-line `Plan limit: cap 25 -> 10` ruling only; a prose ruling can't approve a plan unseen.
The tested draft keeps its test values. The plan's `golive.md` edits (such as the run mode going to `"live"`, or a schedule window) wait for Gate B, which shows them as "Will go live as"; Publish applies them after approval and reads each one back.

## 5. Gate B, publish, switch ON
The user approves the exact production version. Approving Gate B also records the verified client-level answers and any `--standing` answers (never a play's seeds or cuts) as client precedent. Greenware publishes it (never launching sequences) and writes the deliverables and runbook. Outbound plays go live with the kill switch **OFF**: the first runs hold drafts for review. Turning sending on is a follow-up change described in the runbook.

## 6. Once it's live
`gw check --all` reads everything live in Clay and `gw inbox` lists what needs the user (the greenware-inbox skill). To stop a live play at once: `gw pause <client>/<play>`, only on the user's yes; it exits 1 when something could still start it, and names each other live workflow it left running. Only the user starts it again, with `gw resume <client>/<play>` in their own terminal. Any other change is a new play: `gw idea <client> 'change <client>/<play>: …'`. Watching, changing and handing over a live play: https://docs.greenware.sh/guides/live-plays.

## Long runs, and plays that stop
With the headless runner, `gw idea`, the last `gw answer`, `gw approve`, `gw reject`, `gw accept`, `gw reopen`, `gw retry` and `gw run <client>/<play>` run stages for minutes (Build → Verify → Audit takes 10–40+), longer than a Bash call can wait. Add `--detach`: the command records its change, starts the run in the background and prints `next: gw wait <client>/<play>`. `gw wait <client>/<play>` blocks until the play stops moving and prints its `next` step; it exits 0 when the play is healthy (waiting on a person, at a gate, done), 124 if it timed out (9 minutes by default; run it again), and 3 if the play is blocked, manual or its run was interrupted. A command that would drive a play exits 4 (busy) when another process is already running it: wait on it instead of starting a second run. `gw client research` has no `--detach`: run it in the background.

When a play is stuck (blocked, manual, stopped, ready but idle, an interrupted run, or running too long), use the greenware-unblock skill. A play that says `Waiting until …` isn't stuck: it starts again by itself. An interrupted run (its process was killed) goes on with the next `gw run`, once per stage and within 24 hours; `gw retry <client>/<play>` does it now, and after a reboot `gw resume` goes on with every play whose run died.

## Running headless (cron, CI, a server)
The headless runner runs each stage as `claude -p` under the user's Claude Code login, with no terminal UI: `runner: headless` in factory.yaml (the default; `gw init <dir> --runner headless` sets it, and `GW_RUNNER=headless` overrides it for one command). Everything above works the same: add `--detach`, then `gw wait`. To script it, parse `gw status --json` and act on each play's `next` (`needsHuman: true` means a person). Nothing headless answers a question or passes a gate for the user. The pattern (queue ideas overnight with `--no-run`, a schedule runs `gw run`, a digest of what needs the user) is in https://docs.greenware.sh/cookbook/headless-cron-and-ci.

## Blueprints: the agency's best plays, shared across clients
A blueprint is a proven play shape (graph, questions, defaults) that Decompose matches an idea to. `gw blueprints` lists the shipped ones plus the factory's own, with how many plays used each. The factory's own live in `<factory>/blueprints/<id>/blueprint.md` (`gw update` never touches them; one with a shipped id replaces it), so a team keeps them in the factory's git repo and every client's plays use them.
- How has a blueprint done? `gw blueprint show <id>`: every play that used it, across clients, with its version, outcome and the deviations its plan declared.
- Turn a play that passed Gate B into a blueprint: `gw blueprint promote <client>/<play>` (add `--as <id>` for a new one instead of revising the one the play used) prints a draft with the client's ids, names, domain, emails, links, phone numbers, tokens and answers replaced by `{{placeholders}}`, and lists what it replaced. Revising the factory's own blueprint keeps the sections the team wrote that the play doesn't produce, listed under "Kept". Show the user the draft, the "check by hand" lines (every capitalised name left, with its line: ask which are customers or people; and what is still there of each answer, by question: ask which numbers, places, labels and words suit every client) and any kept sections. Saving it is theirs: they run `gw blueprint promote <client>/<play> --accept` in their own terminal (it's refused without one), then rename `blueprint.draft.md` to `blueprint.md` once it reads right.
What stays per client (standards, decisions, precedent) and what the team shares (blueprints), plus how teammates join one factory: https://docs.greenware.sh/guides/agency-playbook.

## Answering questions about a client
Client files are written for agents, so read them and summarize in plain words: a person asking "what are acme's defaults" wants the gist, not the files. Lead with what matters for their question, name anything still unconfirmed (rules marked "(confirm)"), and give an id or path only when they ask or need it.

| They ask about | Read |
|---|---|
| Who the client is, its ICP, personas, systems, sequencer | `clients/<id>/CLAUDE.md` |
| Always-on rules: who counts as a customer, who's never contacted, ICP bounds, budget, naming, outreach hand-off | `clients/<id>/standards.md`, or `gw client standards <id>` (each rule's "Rule:" line is the plain version) |
| Decisions in force (sequencer, read-backs, alert channel) | `gw client decisions <id>` |
| Which of the client's fields holds their ICP score, tier, owner or another concept, and whether plays may write it | `clients/<id>/fields.yaml`, or `gw client status <id>` |
| What earlier plays settled for this client | `gw client precedent <id>` |
| The audience cuts earlier plays ran on (recipes) | `gw client audience list <id>` |
| Which Clay functions to reuse, when, when not, and their cost | `clients/<id>/functions.md` ("Use when", "Not when") |
| What's in their Clay workspace, and what Greenware created there | `clients/<id>/workspace.json`, `clients/<id>/resources.json` |
| Research and recommended first plays | `clients/<id>/research/brief.md` |
| Is onboarding done, and what's missing | `gw client status <id>` |
| Their plays, and where each stands | `gw status <id>`, `gw show <client>/<play>` |
| The agency's own play shapes | `gw blueprints`, `gw blueprint show <id>`, `<factory>/blueprints/` |

A teammate new to a client should read the client's `CLAUDE.md` and `standards.md` and run `gw client status <id>` and `gw status <id>`. Offer that as the starting point.

## Explaining a play to someone, or drawing its data flow
Each published workflow play has three briefs, one per reader, each opening with an ASCII flow at that reader's level. Print the one that fits who's asking about:

| Who | `--for` | What it covers |
|---|---|---|
| The exec, buyer or decision maker | `decision-maker` | the outcome, who benefits, cost per month, risks and safeguards, how success is measured (4-5 box flow) |
| The Salesforce or HubSpot admin, RevOps systems | `crm-admin` | every object and field read or written, created vs updated, sync, permissions, pause and rollback (objects-and-fields flow) |
| BDRs, SDRs, AEs | `reps` | what lands in their queue, what to do with it, what never to do (just their part) |

- "Explain <play> to <role>": `gw brief <client>/<play> --for <role>`, then present it in your own words at that reader's level; keep the flow block as printed. Use `--json` to read `text`, `flow`, `published` and `stale`.
- "Draw the data flow": `gw brief <client>/<play> --for decision-maker --flow` (the abstracted picture); `--for crm-admin --flow` when they want objects and fields. Show it in a code block, unchanged. The full graph is `deliverables/workflow.mmd`.
- **Not published yet** (`published: false`): gw draws the brief from the plan. Say so plainly ("this is drawn from the plan; it isn't live yet, so details can change at Gate A or B").
- **Out of date** (`stale: true`): say what changed (`changed`) and offer `gw brief <client>/<play> --refresh`, which rewrites the three briefs from the current files. Run it only when the user says yes.
- Don't paste holdout or customer records into an explanation, and leave out internal ids unless the reader needs them (the admin does need exact field names).

## Watching
`gw watch <client>/<play>` shows one play live, and `gw board` shows all of them (both need a terminal). In Herdr, `gw herdr setup` gives live panes, popups and sidebar status. `gw inbox` lists everything that needs the user, across plays, worst first. `gw inbox --notify` sends the desktop and Slack notices that are due; it is for a schedule, so don't run it unless they ask.

## Git and GitHub
- **Tool repo (greenware):** a branch per change, draft PRs, the owner merges. Never commit client data.
- **One private repo for the factory: all of an agency's clients together.** Blueprints (the agency's best plays) live in the factory and are shared by every client, and `gw blueprint show` tracks them across clients only within one factory. Split a client into its own factory and repo only for a hard reason: a contract requiring data isolation, a client who should own the repo, or teammates who must not see that client. GitHub can't restrict access per folder. Size isn't a reason: plays are small text folders.
- **What git carries, and what it doesn't.** `gw init` writes a .gitignore that keeps out Clay logins (`clients/*/.clay/`), holdouts, suppression lists, ledgers, data files and test rows, the `.greenware/` secret and context snapshots, and onboarding work folders. Commit client context, standards, decisions, function shortlists, registries and play artifacts: they're the audit trail. Merge any `*.proposed.*` file into the real one before committing. `git check-ignore -v <path>` shows whether a path is kept out.
- **A teammate joining:** clone the repo, copy `.greenware/secret` across by a secure channel (never through git or this chat; gw refuses to run or start a play without it), then `gw client login <id>` for each client they work on. Clay logins stay per machine.
- **gw saves plays by itself.** The user chooses once where: `gw save --to github --repo <owner/name>` (private, with pull requests; recommended; it first shows what is sent and who can read it, and needs the user's yes) or `gw save --to computer`. From then on gw commits each play to its own branch, `greenware/<client>/<play>`, when its idea is accepted, at Gate A, at Gate B and when it is published, and opens a draft pull request at Gate A that it keeps up to date. `gw save` shows each play's pull request. Don't commit play files or push those branches yourself.
- **People merge.** Merge a play's pull request after it is published, so `main` shows what is approved and live, and nothing needs running afterwards. If GitHub then shows a conflict on another open play of the client, `gw save <client>/<play>` for that one clears it. gw never undoes a change made on GitHub: it leaves that file as it is there and names it.
- **For next time.** Approving Gate B keeps what the play taught: answers in `answers.md`, audiences in `audiences.md`, and choices, corrections and problems in `clients/<client>/lessons/<play>.md`. Later plays read them, and Gate A says which lesson a plan builds on.
- **The map for any agent** is the factory's `AGENTS.md`. `index/<client>/<play>.md` is one page per play: what it does, whether it is live, cost, who approved it.
- **Client-level changes get their own small PR** (`client/<id>/<change>`): standards, decisions, your edits to `CLAUDE.md` or `functions.md`. Every later play reads them.
- **Blueprint changes always go through a PR** with a second reader, because they change every client's next play.
- **One person per play at a time.** Different plays are different folders. Two people moving the same play race on its `state.json` and events.
- `gw doctor` says whether the factory is a git repo, has a remote, and whether `gh` is signed in.
