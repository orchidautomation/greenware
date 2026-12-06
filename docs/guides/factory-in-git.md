---
title: "Your factory in git"
description: "Version your factory folder in its own private repository: what gw init keeps out, what to commit, and habits that work."
---

There are two repositories, and they hold very different things.

## 1. The tool (this repo)
- **Feature branches and draft PRs.** A branch per change (`greenware/sNN-<topic>`), stacked when one change needs another. The owner merges; agents never push to `main`, enable auto-merge, or rewrite pushed history without asking.
- **Checks before every push:** `bun run check` (typecheck and tests). Anything touching `src/clay/**` or gates is Critical: run `/security-review` on the stack before a PR leaves draft.
- **Never commit client data:** no Clay logins, holdouts, ledgers, `.env` files or client folders. Client names appear only as examples.
- **Releases:** `scripts/release.sh vX.Y.Z` (maintainers) tags `main` and publishes a GitHub release with `greenware.tar.gz` and `install.sh`, the two files the installer and `gw update` download. `greenware.sh` (the `site/` folder, on Vercel) redirects `curl` to the latest release's `install.sh` and browsers to this repo, so it never needs a redeploy for a release.
- **Docs:** this site is `docs/` (content) and `docs-site/` (the Blume config). A push to `main` that touches either redeploys it; `cd docs-site && bun run validate` checks links first.

## 2. Your factory folder (for example `~/factory`)
It's worth versioning, because play artifacts are your audit trail ("what did we approve, and why?"). Keep it in its **own private repo**, separate from the tool.

```bash
cd ~/factory && git init && git add -A && git commit -m "factory: initial"
gh repo create <you>/<agency>-factory --private --source . --push
```

`gw init` writes a `.gitignore` that keeps out:

| Ignored | Why |
|---|---|
| `clients/*/.clay/` | Clay logins |
| `clients/*/gold/` | holdouts: often personal data, and only Verify may see them |
| `clients/*/suppression/` | suppression lists for [workspaces without Audiences](/guides/no-audiences): customer and do-not-contact domains or emails |
| `clients/*/ledger.jsonl` | the spend and call ledger: large and operational |
| `.greenware/` | the engine's signing secret, cache, locks and shim, and the twin's simulated workspace |
| `plays/*/*/.greenware/` | per-stage context snapshots (copies) |
| `onboarding/`, `prereqs/`, `.env*` | raw web pages, Clay facts and scratch |

Commit everything else. In a factory with a few clients and plays, that's:

| Commit | What it is |
|---|---|
| `factory.yaml`, `.gitignore` | the factory's knobs and these ignores |
| `blueprints/<id>/blueprint.md` | your agency's own blueprints, shared by every client ([Agency playbook](/guides/agency-playbook)) |
| `clients/<id>/client.yaml` | id, name, domain and the pinned workspace |
| `clients/<id>/CLAUDE.md`, `functions.md`, `functions.json` | client context and the function shortlist |
| `clients/<id>/standards.*`, `decisions.*`, `answers.*` | always-on rules, decisions in force, and precedent from earlier plays |
| `clients/<id>/workspace.json`, `resources.json` | workspace facts, and everything Greenware created in the workspace |
| `clients/<id>/research/` | onboarding's brief and the summaries it drew on (deal stages, activity, signals) |
| `plays/<client>/<play>/` | every artifact: `idea.md`, `breakdown.*`, `questions.*`, `research.md`, `requirements.*`, `spec.md`, `contract.json`, `plan.md`, `workflow*.mmd`, `prereqs.json`, `build/`, `verification.*`, `audit.*`, `published.json`, `deliverables/`, `events.jsonl`, `state.json` and the signed `approvals/` |

Three kinds of file are neither ignored nor ready to commit as they are:

- **`*.proposed.*` files** (`CLAUDE.proposed.md`, `standards.proposed.json`). These are what Greenware would change, written next to your file for you to diff. Merge what you want into the real file and delete the proposal, then commit. For context and the function shortlist, `gw client research <id> --accept-proposal` replaces `CLAUDE.md` with its proposal and `--discard-proposal` drops it; the same flags on `gw client functions` do it for `functions.proposed.md`.
- **`blueprints/<id>/blueprint.draft.md` and `scrub-report.md`**, from `gw blueprint promote --accept`. The scrub replaces a client's ids, names, domain, emails and answers, but a draft can still hold a detail it couldn't replace safely (the `check by hand` lines). Review it first ([Agency playbook](/guides/agency-playbook#5-review-the-draft-then-make-it-the-blueprint)). Then rename it to `blueprint.md`, delete `scrub-report.md`, and commit the blueprint. On a team, a branch and pull request with the draft is a good way to get it read.
- **Anything you add by hand** to a client folder (a CRM export, a call transcript). Treat it as client data. Put holdouts in `gold/` and suppression lists in `suppression/`, which are ignored. If you need a file elsewhere, add its path to `.gitignore` yourself.

To check one path, use `git check-ignore -v <path>`. It prints the rule that keeps the path out, or nothing if git would commit it.

**Habits that work:**
- **Commit at milestones, not stages:** "acme: champion-job-change Gate A approved", "… published v1".
- **Commit before switching machines, and copy the secret yourself** (the same steps as [a teammate joining](#a-teammate-joins)). Plays are just folders, but the engine signs each play's `state.json` and approvals with `.greenware/secret`, which is gitignored, so `git pull` alone gives the other machine plays it refuses to run. Copy `.greenware/secret` across by a secure channel (never through git), and put it in place before running any `gw` command there: a command that signs something first (`gw idea`, say) makes a secret of its own, which doesn't match. Until it's in place, `gw status` and `gw doctor` flag every play as unable to run, and `gw show` says the secret is missing. Don't run the same play on two machines at once.
- **Your own edits to `CLAUDE.md` or `functions.md` are normal commits.** Greenware never overwrites them; it writes `*.proposed.*` files for you to diff.
- **If a client leaves,** archive the client folder in git history, delete it from the working tree, and remove its Clay login.
- **Don't share the factory repo with anyone who shouldn't see client data.** It holds client context and decisions even with the ignores.

## When main takes only pull requests

Many orgs protect a repo's `main` with a rule like "Changes must be made through a pull request". Then a client-level change (a standard, a decision, refreshed workspace facts) can't be pushed to `main`; it goes up as its own small pull request. `gw doctor` says so when the signed-in `gh` can see the rule:

```text
✓ factory git                git@github.com:<org>/<agency>-factory.git · main takes changes only through pull requests: make client-level changes on their own branch with --branch (gw client decide <id> <key> "<value>" --branch), then push it and open a pull request
```

Add `--branch` to the command. gw makes a `client/<id>/<change>` branch, writes and commits the change there, and switches you back, so `main`'s working tree is as it was. It prints the push and pull-request commands and never runs them:

```text
$ gw client decide acme outreach.sequencer "instantly" --note "AEs already use it" --branch
acme: outreach.sequencer = instantly (you, 2026-12-02). Every stage reads it from decisions.md.

✓ Committed on client/acme/decide-outreach.sequencer (089c659): clients/acme/decisions.jsonl, clients/acme/decisions.md
  You're back on main, unchanged. To open the pull request (gw doesn't push):
  git push -u origin client/acme/decide-outreach.sequencer
  gh pr create --base main --head client/acme/decide-outreach.sequencer --fill
```

`--branch` works on `gw client research`, `functions`, `refresh`, `standard`, `standards --accept`, `decide` and `precedent --forget`. The branch is named after the change (`standard-customer.definition`, `standards-accept`, `refresh`, …), with `-2`, `-3` added when that name is taken. It commits only what the command wrote under `clients/<id>/`.

It refuses, changing nothing, when:

- the factory isn't a git repo, has no commits yet, or HEAD is detached (switch to the branch the pull request should go into);
- the working tree has uncommitted or untracked changes, so the branch would hold more than this change (commit or stash them first);
- git has no name and email for you;
- the repo's `.gitignore` doesn't keep `clients/<id>/.clay/` (the Clay login) out.

If the command itself fails, a branch with nothing on it is deleted and you're back where you were. If it left partial changes, you stay on its branch with them, and gw prints how to drop them and go back. If a command ever changes a file outside the client's folder, you also stay on the branch, so that file doesn't land on `main`.

## A teammate joins

A teammate, or your own second machine, needs three things git doesn't carry: the signing secret, a remembered factory and the Clay logins.

```bash
git clone git@github.com:<you>/<agency>-factory.git ~/factory
cd ~/factory
# 1. The secret: copy the original .greenware/secret from someone who already runs this factory,
#    by a secure channel (a password manager, never git, chat or email), before any other gw command
mkdir -p .greenware && cp /path/to/received/secret .greenware/secret && chmod 600 .greenware/secret
# 2. Make this the factory gw uses from any folder
gw init ~/factory --remember
# 3. A Clay login for each client you'll work on (live Clay; the twin needs none)
gw client login kestrel
gw doctor
```

Without the secret, `gw status` warns about every play, and `gw doctor` fails `factory secret` once:

```txt
✗ factory secret             the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git. 3 plays can't be run here until it is back (kestrel/lookalikes-01, …).
```

Nothing replaces it for you: only a write the engine signs creates a secret, so no read (`gw status`, `gw show`, `gw doctor`) mints a new one that would make every existing record look edited.

`gw init` on an existing factory changes nothing in it. It only remembers the folder. After that, pull before you start, commit at each milestone and push, and leave a play to one person at a time. The [Agency playbook](/guides/agency-playbook#working-as-a-team) covers the rest.
