---
name: greenware-guide
description: How to use Greenware (gw) end to end, and what has to happen at each step, from onboarding a client to a raw ask after a client call to a live, verified Clay workflow. Use when the user asks "how do I use gw", "what's next for <client>", "what do I do after a call", "how do I get this live", or seems unsure which gw command fits; also for git practices around a factory.
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw client status *), Bash(gw client list), Bash(gw show *), Bash(gw questions *), Bash(gw doctor), Bash(gw version *), Read
---

# Using Greenware end to end

Greenware turns a raw GTM ask into a verified, documented Clay Workflow. Agents do the work. The person makes two decisions (Gate A and Gate B) and the occasional one-line ruling. Always ground your guidance in the user's actual state: run `gw status` and, for a client, `gw client status <id>` before you advise.

## 0. Is gw current, and is the factory set up?
When you start Greenware work in a session, run `gw version --check --json` once. If `updateAvailable` is true, tell the user in one line ("Greenware <latest> is out; you have <version>. Want me to update?") and, if they say yes, run `gw upgrade`. Plays already running keep the code they started with. Don't repeat it in the same session, and don't block on it: an `error` (offline) means skip it. The plugin's session-start hook may already have told you; then don't check again.

`gw doctor`. If there's no factory, or a client isn't ready, use the greenware-setup skill: you run every step for the user (they only click the Clay sign-in link and make decisions). In a terminal they can also run `gw start` for the same guided setup. Install gw (with these skills, the Clay CLI and the Herdr plugin): `curl -fsSL greenware.sh | sh`; update with `gw upgrade` (same as `gw update`; `gw update --check` only reports). `gw help <command>` shows one command's usage. To show someone the flow with no account: `gw demo`.

## 1. Onboard a client once (`gw client status <id>` is the checklist)
1. `gw client add <id> --domain <company.com>`, then **the user** runs `gw client login <id>` (a browser sign-in to that client's Clay workspace, then the workspace is pinned); never run it yourself.
2. `gw client research <id>` writes CLAUDE.md, the research brief, workspace facts, the function shortlist and *proposed* standards (a few minutes).
3. `gw client standards <id> --accept` adopts the proposed standards after the user reviews them. These are always-on rules: what a customer is (including sub-brands), who's off-limits, default personas, ICP, the sequencer, the budget.
4. Golden records: real companies every play must handle right. `gw client standard <id> customer.definition --rule "…" --golden "companies:<record id>=excluded as customer"`.
5. Decisions, one line each: `gw client decide <id> outreach.sequencer instantly`, plus `budget.credits`, `slack.connection` and `workflow.read_back`.
6. Optional holdouts for backtests: save the cut as a `[GREENWARE]` audience, then `gw client gold <id> <name> --audience <id>`.
Repeat `gw client status <id>` until it says **ready for plays**. Never edit CLAUDE.md for the user: engine state lives in workspace.json, resources.json, decisions and standards.

## 2. After a client call: the raw ask
`gw idea <id> "<the ask in the client's own words>"`. Don't polish it: Decompose and Clarify do that. The factory:
- breaks the ask into decisions, then **requirements** (canonical keys), resolved from standards → decisions → precedent → workspace → research, so it asks the user only what's truly open (0–3 questions, each with a default);
- plans on **CRM data first**: an existing audience, then a new `[GREENWARE]` filter, then net-new via Clay Search only with a reason; reuses house **functions** from the shortlist; maps every standard to a node.

Answer questions with `gw questions <play>` and `gw answer <play> Q1 "…"`, or `--defaults` (or the greenware-inbox skill).

## 3. Gate A: the plan (the user decides; use greenware-gates)
The user reviews the spec, the pass/fail contract, the plan, the audience plan, the function reuse, the requirements graph (`requirements.mmd`) and the cost. Approving makes the engine create the prerequisite fields and audiences and record the verified answers as precedent. **Blocked requirements always need a ruling.**

## 4. Build → Verify → Audit (no human unless something needs one)
Verify tests on real records and the golden companies, and approves its own test runs within the budget. When something needs the user:
- Accept a finding and keep going: `gw accept <play> --comment "…"` (the user's words).
- Give a ruling that changes the plan: `gw reopen <play> --gate A --comment "…" --approve`. The ruling is the approval unless the planner raises something new.
After Audit, the **go-live pass** applies the plan's `golive.md` edits (such as production mode) and reads them back.

## 5. Gate B, publish, switch ON
The user approves the exact production version. Greenware publishes it (never launching sequences) and writes the deliverables and runbook. Outbound plays go live with the kill switch **OFF**: the first runs hold drafts for review. Turning sending on is a follow-up change described in the runbook.

## Watching
`gw watch <client>/<play>` shows one play live, and `gw board` shows all of them. In Herdr, `gw herdr setup` gives live panes, popups and sidebar status.

## Git
- **Tool repo (greenware):** a branch per change, draft PRs, the owner merges. Never commit client data.
- **Factory folder:** keep it in its own *private* repo if you want history. `gw init` writes a .gitignore that excludes Clay logins, holdouts, ledgers, the `.greenware/` secret and context snapshots, and onboarding work folders. Commit client context, standards, decisions, function shortlists, registries and play artifacts (spec, contract, plan, verification, deliverables): they're the audit trail. One commit per milestone ("sendoso: champion-job-change published").
