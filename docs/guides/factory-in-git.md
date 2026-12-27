---
title: "Your factory in git"
description: "Version your factory folder in its own private repository: what gw init keeps out, what to commit, and habits that work."
---

Your factory folder (for example `~/factory`) is worth versioning, because play artifacts are your audit trail ("what did we approve, and why?"). Keep it in its **own private repo**. It holds client context, so never make it public.

## Let gw save every play

Choose once where plays are saved. `gw start` asks, and `gw save` shows the choice and lets you change it. Until you choose, `gw` commits nothing and sends nothing.

1. **A private GitHub repository, with a pull request per play** (recommended). It needs `git`, and `gh` signed in (`gh auth login`).
2. **This computer only:** the same branches, in the factory's own git repository. Nothing is sent.

```text
$ gw save --to github --repo acme-gtm/factory
✓ Made the factory folder a git repository
Goes to:      github.com/acme-gtm/factory, private
Can read it:  sam, riley
Sent now:     25 files: the factory's settings, 1 client (acme) and 1 play
From then on: every play, when its idea is accepted, at both gates and when it is published
All clients share this one repository: whoever can read it reads every client's plays.
A play's plan, spec.md, contract.json and golive.md can name the people and companies it reaches or leaves out, so those names go too.
Only files Greenware writes are sent. Your other files in this folder stay here.
Send it? [y/N] y
✓ Sent 25 files to github.com/acme-gtm/factory
✓ Plays are saved to acme-gtm/factory from now on
✓ Each has its own branch, and a draft pull request from Gate A on. You merge it
```

Nothing is sent, and nothing is chosen, until you say yes. Close the terminal at the question and nothing has changed on GitHub or in `factory.yaml`. Without a terminal (an agent running it for you, say), `gw` prints the same lines and stops; the same command with `--confirm` is the yes. If the repository isn't there yet, add `--create`: `gw` makes it, private, after your yes. Plays already there when you choose are saved at their next milestone, or all at once with `gw save --all`. A finished play has no next milestone, so save it with `gw save --all` or `gw save <client>/<play>`.

**What goes to GitHub is only what `gw` puts there:** the files Greenware writes (`factory.yaml`, `.gitignore`, the guide for agents, your blueprints, each client's context, standards, decisions and answers, and the plays), in commits `gw` makes for GitHub. Other files in the folder stay on this computer. So does the folder's own git history, because an old commit can hold a file you have since deleted.

In a play's folder that is a fixed list of names: `spec.md`, `plan.md`, `approvals/A.json` and the others [listed below](#put-your-factory-in-a-private-repo-yourself). A file you put there yourself stays, whatever is in it. You see its name before you say yes, and `gw` says it once for each file you add later:

```text
acme/lookalikes-01  Not saved, because Greenware didn't write it: salary-talk.md. It stays in the play's folder
```

A file with a key in it isn't saved. A long mixed value with nothing beside it that says what it is may be a key, and is as often the id of a sheet or a list. That doesn't stop a save, but `gw` names the file. Say an idea ends with "Acme login" and such a value:

```text
! acme/lookalikes-02  These may hold a key: check them (plays/acme/lookalikes-02/idea.md, plays/acme/lookalikes-02/state.json, plays/acme/lookalikes-02/events.jsonl, index/acme/lookalikes-02.md)
```

You read it above the question the first time, as "check them before you say yes". After that you read it when a play is created, and with the save of a gate or of `gw save`. `gw` names each file once for each such value, never shows the value, and doesn't wait for an answer: the play goes to GitHub with its next save. If it is a key, revoke it where it was made, because what is saved stays in git's history.

### What happens at each milestone

`gw` commits the play to its own branch, `greenware/<client>/<play>`:

| When | Commit | On GitHub |
|---|---|---|
| Its idea is accepted | `acme/lookalikes-01: idea accepted` | the branch |
| You approve Gate A | `acme/lookalikes-01: Gate A approved` | a draft pull request opens |
| You approve Gate B | `acme/lookalikes-01: Gate B approved` | the pull request is brought up to date |
| It is published and documented | `acme/lookalikes-01: published and documented` | the same |

```text
$ gw approve acme/lookalikes-01 --gate A --no-run
✓ Approved Gate A for acme/lookalikes-01
Saved on this computer, and on its way to GitHub: github.com/acme-gtm/factory, branch greenware/acme/lookalikes-01
acme/lookalikes-01 is ready to run Build: Gate A approved
next: ready to run; stages take minutes, so detach and wait → gw run acme/lookalikes-01 --detach
```

An approval never waits on GitHub: the play is saved on this computer, and sent in the background. `gw save` shows its pull request a few seconds later. If it didn't go out, the next `gw` command says so once, and the inbox keeps it.

The pull request is written from the play's own files: what it does, who it is for, what it costs, who approved what, what was tested and what wasn't, and what was learned. You can change its title; `gw` rewrites its text. GitHub has no draft pull requests in a free account's private repositories, so there it is a normal one whose title starts with `Draft:`.

`gw` commits beside your work, never in it. Your branch, your changed files and what you have staged stay as they are, and a commit holds only that play's files plus what its Gate B added for the client. It never saves while a stage runs.

### After you merge one

`gw` never merges. Merge a play's pull request when it is published, so `main` on GitHub shows what is approved and live. There is nothing to run afterwards: `gw` works from the files in your folder, and builds the next save on what GitHub has then.

**When GitHub shows a conflict on another play.** Plays of one client add to the same files (`answers.jsonl`, `audience-recipes.json` and their pages), so after you merge one, GitHub may say that the next has conflicts in `clients/<id>/`. Don't resolve it in GitHub's editor: these files are written by `gw`, and `audience-recipes.json` is signed. Save the other play again, and it keeps both plays' entries:

```bash
gw save acme/champions-02
```

Its next milestone does the same. A finished play has none, so there you run it yourself.

### A change made on GitHub stays

If someone changed or deleted a file on GitHub since `gw` last saved it, `gw` leaves that file as it is there, saves the rest, and names it:

```text
$ gw save acme/lookalikes-01
✓ acme/lookalikes-01  Saved: pull request https://github.com/acme-gtm/factory/pull/2. But someone changed plays/acme/lookalikes-01/spec.md on GitHub, so gw left that file as it is there. To compare them and use this computer's: gw save acme/lookalikes-01 --use-mine
```

`gw` knows its own files from a person's by what it wrote down before each push, so a connection that drops halfway doesn't confuse the two. If a colleague adds commits to a play's branch, or you squash-merge it, the next save builds on that and never puts an older version back. You can also commit and push the folder by hand: a commit made in this folder counts as `gw`'s too.

What counts is who put the text on GitHub, not whether this folder once had the same. A line a colleague puts back stays, also when it is word for word an older version from here. So does a change that came with a `git pull` or `git reset`, as long as this folder's git log (`git reflog`) shows that it did: `gw` leaves GitHub's version and names the file, unless your file has all of the change already.

**When the log can't say.** The log can be off, deleted or expired (git keeps about 90 days), and in a fresh clone it starts at the clone. For a commit from before it starts, `gw` can't know whether you or a colleague made it. It takes it for yours, so a new laptop simply goes on: **what is here replaces GitHub's version, and `gw` names the file.** It says so after the save:

```text
✓ acme/lookalikes-01  Saved: pull request https://github.com/acme-gtm/factory/pull/2. What is here took the place of GitHub's plays/acme/lookalikes-01/spec.md, and this folder's git log doesn't say who made that version: if someone else works there, look at the changes on GitHub
```

When you choose a repository that has a factory already, the same files are listed before you say yes (`Replaced there by what is here, at the next save: …`). Say no if you copied an older folder over a clone: compare those files first. GitHub keeps the replaced version in its history.

**Two computers.** An audience belongs to the play that recorded it last. When the computer you save from is behind, `gw` leaves the newer audience on GitHub and names `audience-recipes.json`. It does the same when the two times are equal, or one is ahead of this computer's clock, because then it can't tell which is newer. When the play you save did record it later, its audience takes the other play's place, and `gw` says so:

```text
✓ acme/champions-02  Saved: pull request https://github.com/acme-gtm/factory/pull/3. An audience this play recorded later took the place of another play's in clients/acme/audience-recipes.json
```

Your copy here doesn't change either. You have two ways on:

- **GitHub's version is right:** make the same change here. The next save sees that both are the same.
- **This computer's version is right:** `--use-mine` shows how the files differ and asks. GitHub keeps the other version in its history.

```text
$ gw save acme/lookalikes-01 --use-mine
plays/acme/lookalikes-01/spec.md  (- on GitHub, + on this computer)
  @@ -1 +1 @@
  -# Lookalikes, corrected on GitHub
  +# Lookalikes of closed-won
Put this computer's version of 1 file on GitHub? [y/N] y
✓ acme/lookalikes-01  Saved: pull request https://github.com/acme-gtm/factory/pull/2
✓ GitHub has this computer's version of plays/acme/lookalikes-01/spec.md. The other one stays in the history there
```

Without a terminal it stops after showing them, and the same command with `--confirm` is the yes. That yes is only for what was shown: if either side changes in between, also while the question is open, `gw` replaces nothing of that file and shows it again. For the client's own files it is `gw save --files --use-mine`.

It shows at most 200 lines per file, and says before the question how many more there are; `--full` shows them all:

```text
  103 more lines of this file aren't shown. All of them: gw save acme/lookalikes-01 --use-mine --full
```

In `audience-recipes.json`, only this play's audiences are replaced. Those of other plays stay as `gw` last signed them, also when this computer doesn't have them. One that somebody typed in on GitHub was never signed, so it goes, and the difference shows that.

**When `audience-recipes.json` was edited here.** `gw` signs that file and doesn't send one whose signature fails. Everything else is saved, and the save says `But clients/acme/audience-recipes.json was left out, because …`. Restore the file from git, or delete it and plan again the plays that reuse its audiences.

A play someone removed from GitHub whole isn't put back until you run `gw save <client>/<play>` for it.

A client's own files (`CLAUDE.md`, standards, decisions), `factory.yaml` and blueprints are yours to change, so no milestone sends them. `gw save --files` puts them in one pull request of their own. Drafts you haven't taken yet (`*.proposed.*`, `blueprint.draft.md`, `scrub-report.md`) are left out.

A file you pushed to GitHub by hand, and `gw` never saved, stays there when you delete it here: remove it on GitHub yourself. The same goes for a client you removed here after cloning the repository. `gw save --files` names it:

```text
$ gw save --files
✓ The factory's own files are in git as they are now
! Still on GitHub, and not in this folder: client globex. What is there stays: if it has to go, delete its folders under clients/, plays/ and index/ on GitHub
```

### For next time

Before you approve Gate B, `gw show` lists what this play leaves for the client's later ones, each with the file that keeps it. Approving Gate B accepts the list; there is no extra step.

```text
  For next time: approving Gate B also keeps these for acme's later plays:
  choice: crm.customer.flag: suppression_check (t_suppress) status customer [answers.md]
  audience: source: audseg_closedwon45d (Closed-won last 45d) (recipe closed-won-45d: the client's
  saved closed-won cut, reused as is) [audiences.md]
  correction: Sent back at Gate A: "Leave out companies under 50 people, they never renew" → redone
  and shown again at the gate (2026-12-25) [lessons/lookalikes-01.md]
```

Choices, corrections and problems go to `clients/<id>/lessons/<play>.md`, one file per play. Every later play for the client reads them, and says which it used: Gate A prints `Builds on lesson lookalikes-01#2: …`, and its pull request names it too. Only lines you accepted at Gate B count: one that something else wrote into the file is not a lesson. Delete a line that no longer holds and it stays deleted, even when you approve Gate B again. This works whether or not plays are saved to git.

### The map for other agents

`gw init` writes `AGENTS.md`, and a `CLAUDE.md` that points to it: where things are, which files are signed and must not be edited, how to find similar plays, and how commits and pull requests work here. Choosing where to save writes them for an older factory. A file you already have is never replaced. `index/<client>/<play>.md` is one short page per play, so an agent with only the repository can answer what is live for a client, why it was built that way and what to reuse:

```text
# acme/lookalikes-01

- Now: live: workflow wf_8f2 published on 2026-12-25
- Client: Acme (acme)
- Does: Weekly net-new lookalike accounts from recent closed-won, approved by AEs before outreach
- Cost: 13 credits (5 data + 8 action), the mean of 3 completed test runs; about 423 credits a month at the plan's 33 runs a month
- Tested: 4 of 4 checks passed on 3 real records
- For next time: 2 lessons in `clients/acme/lessons/lookalikes-01.md`
```

### What it refuses

- **What you type into an idea.** Names, email addresses and phone numbers in an idea go to the private repository with the play's files.
- **Private data.** Every file is checked before each commit for logins, keys and the signing secret, and for lists of people (emails, phone numbers, LinkedIn profiles) or companies, with the same rules `gw doctor` uses. One bad file stops the save of that play, and `gw` names it. A value that only looks like a key [is named](#let-gw-save-every-play), and stops nothing. The exceptions are the files that must [name the people a play reaches or leaves out](#what-the-committed-records-leave-out): `plan.md`, `spec.md`, `contract.json`, `prereqs.json`, `golive.md`, `setup.json` and `audiences.json`, and the client's `workspace.json` and `audience-recipes.json`. They are sent with those names in them, which is one more reason to keep the repository private.
- **A play with a file you ignore.** `gw` follows every `.gitignore` in the factory, also one in a play's own folder, and [saves a play whole or not at all](#a-file-you-keep-out-of-git). A client's file you ignore just stays on this computer.
- **A name that says too much.** File and folder names go through the same check as what is in the files: a client folder named after an email address or a key stops the save. Rename it.
- **Files it can't read.** One of Greenware's own files that isn't plain text any more (a PDF saved as `ops.md`, say) can hold a contact list nobody can check, so it stops the save too.
- **A repository that isn't private.** `gw` asks GitHub when a save starts and again right before the push. If it is public, open to a whole organization, moved to another name, or GitHub doesn't say, nothing is sent.
- **A repository you didn't choose on this computer.** `factory.yaml` holds the choice, but a factory copied from someone else can't send your plays anywhere until you run `gw save --to github` yourself.
- **Anything planted in the folder's git settings.** For these saves `gw` runs git in a private folder of its own, which never reads the factory's `.git/config`: no hook, filter, credential helper, include or remote in it can run or redirect anything.
- **Replacing work.** `gw` never force-pushes, and never undoes [a change made on GitHub](#a-change-made-on-github-stays). Commits a colleague adds to a play's branch are kept.

A save that fails never stops the play. `gw inbox` lists it as `unsaved` with the reason, and `gw` tries again at the next milestone, or when you run `gw save <client>/<play>`. A finished play has no next milestone, so there only `gw save <client>/<play>` tries again. [Every reason and its fix](/reference/troubleshooting#not-saved-yet-a-play-isnt-in-git-or-on-github).

Until a save gets through, GitHub holds the play as it was at an earlier one, and `gw` says so. Don't carry on with it on another computer until then: that copy may not know what Build made, and Build there would make a second workflow in Clay.

### A file you keep out of git

`gw` saves a play whole or not at all, so a file on GitHub never says something else than the one here. When a line in a `.gitignore` covers any file a play can have, `gw` doesn't save that play, also while the file isn't there yet:

```text
$ gw save acme/lookalikes-01
! acme/lookalikes-01  Not saved yet: a play is saved whole or not at all, and line 2 of plays/acme/lookalikes-01/.gitignore (/audit.json) keeps audit.json out of git. To save it, delete that line and run gw save acme/lookalikes-01. The play goes on; gw tries again at its next milestone
next: gw save acme/lookalikes-01
```

- **The play goes on**, and other plays and the client's own files are still saved. `gw` says it once per cause, and any time in `gw save` and `gw show`.
- **Nothing from the play goes elsewhere.** Its page in `index/`, and any play that used one of its lessons, say "not saved". Its lessons, answers and audience recipes stay here.
- **What GitHub has from an earlier save stays as it was**, and `gw` says that it is behind. Don't carry on with the play on another computer until a save gets through.
- **`gw` may have written the line itself**, over a file an agent wrote that names the client's sales reps, and then says so. Take the reps out of the file, or leave them in, and delete the line. When it can't write that line over `build/graph.json`, or can't read the client's rep list to tell, it doesn't save the play either.
- **The same goes for a file `gw` refuses or can't trust:** one with a key or contacts in it, one that is damaged, or a signed one that was changed by hand. The message names the file and what to do: put it right, or run the command that has the stage write it again.
- **An agent can repeat what it read.** A later play that builds on an unsaved one can quote it in its own `research.md` or `plan.md`, and those are saved with the later play.

**A file that isn't on this computer.** A play from git may lack a file somebody left out of a commit made by hand. A gate counts only for the files it was given for, so the play stops and names it, with a command that has the stage write it again:

```text
verification.md is missing from plays/acme/lookalikes-01/, so nothing goes on without it. Another computer may keep it out of git with .gitignore. Either copy it into plays/acme/lookalikes-01/ from the computer that has it, or have Verify write it again: gw reopen acme/lookalikes-01 --gate B --comment "write verification.md again, because this computer doesn't have it".
```

A play made by an older `gw` has no list of its files. The one file `gw` can't know about then is `golive.md`, which many plays don't have, so Gate A says when it isn't there.

## Put your factory in a private repo yourself

`gw save --to github` does this for you. By hand:

```bash
cd ~/factory && git init && git add -A && git commit -m "factory: initial"
gh repo create "<you>/<agency>-factory" --private --source . --push
```

`gw init` writes a `.gitignore` that keeps out:

| Ignored | Why |
|---|---|
| `clients/*/.clay/`, `clients/*/.clay*/`, `clients/*/clay-login/` | Clay logins, including one kept beside the client under another name. `gw client add` refuses a `--clay-config-home` inside the factory under any other name |
| `clients/*/gold/` | holdouts: often personal data, and only Verify may see them |
| `clients/*/suppression/` | suppression lists for [workspaces without Audiences](/guides/no-audiences): customer and do-not-contact domains or emails |
| `clients/*/reps/` | the [client's sales reps](/cookbook/route-to-reps#the-clients-rep-list): names and work emails. A clone without it stops before Build and says so |
| `clients/*/ledger.jsonl` | the spend and call ledger: large and operational |
| `.greenware/` | the engine's signing secret, cache, locks and shim, and the twin's simulated workspace |
| `plays/*/*/.greenware/` | per-stage context snapshots (copies) |
| the files listed in `plays/<client>/<play>/.gitignore` | files a stage's agent wrote that name [one of the client's sales reps](/cookbook/route-to-reps#the-clients-rep-list), such as the code of the step that decides who gets a row. gw writes that list, the gates and `gw show` say which files and which words, and deleting a line commits that file. A file that a gate or a later stage needs is never on it, such as `verification.md`: without it the play couldn't go on from a clone, so it is committed even when it names a rep, and the gate says so |
| `plays/*/*/deliverables/*.csv`, `plays/*/*/deliverables/results.json`, `plays/*/*/results.json`, `plays/*/*/.table-export-*/` | the people and companies a play found: client data. The rest of `deliverables/` is committed |
| `plays/*/*/test-rows/`, `plays/*/*/evidence/` | the rows you gave to test with, and what Verify read back |
| `plays/*/*/build/*`, except `build/graph.json` | the payloads Build sent to Clay. They can hold a whole suppression list, and Build sends them again when it runs again, so nothing can be taken out of them. `graph.json` is the committed record of what was built |
| Data files anywhere in a play: `*.csv`, `*.tsv`, `*.xls`, `*.xlsx`, `*.ndjson`, `*.parquet`, every `*.jsonl` but `events.jsonl`, and `*.json` files with results, rows, records, people, contacts, leads or accounts in their name | an agent may write what it found under any name |
| `*.tmp` | half-written files |
| `onboarding/`, `prereqs/`, `.env*` | raw web pages, Clay facts and scratch |

In a folder that already has a `.gitignore`, `gw init` keeps it and adds only the lines it lacks. A factory made by an older gw may lack some of these lines, and a later line or a `.gitignore` further down can undo one. `gw doctor` asks git what it would commit and names each line that is needed, and `gw doctor --fix` adds them at the end of the file and changes nothing else in it:

```text
  · factory .gitignore         git would commit files that hold client data or logins, because 2
                               lines are missing or undone further down: clients/*/clay-login/,
                               plays/*/*/deliverables/results.json
                               → gw doctor --fix
                                 # adds the missing lines at the end, and takes private data out of older event logs
```

In a git repository, a login or the signing secret that git would commit is a failure (`✗`), not a note. When a line in another `.gitignore` is at fault, adding lines can't help, so `gw doctor` names that file and line for you to delete ([every case](/reference/troubleshooting#gw-doctor-says-git-would-commit-files-that-hold-client-data-or-logins)).

An ignore line doesn't take out a file git already tracks. `gw doctor` names tracked files that hold a login, a key, client data or a list of contacts, and prints the command that stops tracking them. The files stay on your disk when you run it, but the next pull of that commit deletes them, on this computer too once it is merged, so copy them somewhere first. Never do it to a play file that a gate or a later stage needs, such as `verification.md`: the play couldn't go on.

```text
  · factory .gitignore         git already has a file with private data in:
                               plays/acme/lookalikes-01/out/people.csv (client data)
                               → git -C ~/factory rm -r --cached -- plays/acme/lookalikes-01/out/people.csv &&
                                 git -C ~/factory commit -m "stop tracking private data"
```

Greenware never rewrites git history, so what an earlier commit holds stays there. If a key was ever committed, revoke it where it was made.

Commit everything else. In a factory with a few clients and plays, that's:

| Commit | What it is |
|---|---|
| `factory.yaml`, `.gitignore` | the factory's knobs and these ignores |
| `blueprints/<id>/blueprint.md` | your agency's own blueprints, shared by every client ([Agency playbook](/guides/agency-playbook)) |
| `clients/<id>/client.yaml` | id, name, domain and the pinned workspace |
| `clients/<id>/CLAUDE.md`, `functions.md`, `functions.json` | client context and the function shortlist |
| `clients/<id>/standards.*`, `decisions.*`, `answers.*` | always-on rules, decisions in force, and precedent from earlier plays |
| `clients/<id>/workspace.json`, `resources.json` | workspace facts, and everything Greenware created in the workspace |
| `clients/<id>/lessons/<play>.md`, `index/<client>/<play>.md`, `AGENTS.md`, `CLAUDE.md` | what each play taught, one page per play, and the map for agents ([above](#let-gw-save-every-play)) |
| `clients/<id>/fields.yaml`, `audience-recipes.json`, `audiences.md`, `read-only-functions.json`, `inbox-acks.json` | the client's field map, its reusable audiences, the functions a person said only read, and the inbox items someone hid |
| `clients/<id>/research/` | onboarding's brief and the summaries it drew on (deal stages, activity, signals) |
| `plays/<client>/<play>/` | every artifact: `idea.md`, `breakdown.*`, `questions.*`, `research.md`, `requirements.*`, `spec.md`, `contract.json`, `plan.md`, `workflow*.mmd`, `prereqs.json`, `build.*`, `build/graph.json`, `verification.*`, `audit.*`, `published.json`, `deliverables/` (without its CSVs and `results.json`), `events.jsonl`, `state.json` and the signed `approvals/` |

### What the committed records leave out

`events.jsonl` says what happened in a play, never the contents. This is what a stage's calls look like in it:

```text
agent.tool  {"name":"Write","input":{"file_path":"build/score.json","content":"[hidden-by-greenware: 2310 characters of content]"}}
agent.tool  {"name":"Bash","input":{"command":"gw clay workflows nodes update wf_1 wfn_2 --input '[hidden-by-greenware: input]'"}}
clay.call   {"args":["workflows","nodes","update","wf_1","wfn_2","--input","[hidden-by-greenware: input]"],"class":"build","exitCode":0}
```

- **Kept:** the stage, the tool, file paths, the Clay command with its ids, flags and row ids, exit codes, errors and status messages.
- **Left out:** file text, and a Clay call's inputs, filters, queries, headers and rows. Emails, phone numbers, keys and private webhook addresses are taken out of what agents and Clay said.
- **What was built is kept:** the engine writes `build/graph.json` when Build passes: every node with its settings, the triggers and the wiring, as Clay holds them. Keys, emails, phone numbers and the companies and people on the client's suppression lists are taken out. So is the code of the steps that decide which rep gets a row (`[GREENWARE] who gets this` and `[GREENWARE] who to look up`), because it holds the client's rep list, and Greenware writes those two steps again from the list; the file says in its place that the code was left out. A step someone renamed, copied or edited in Clay counts too, when its code has a `REPS` list, an email address, a Salesforce user ID or anyone on the client's rep list, and where that isn't certain the code is left out. A rep named in a step's name or description isn't taken out: when their work email or owner ID is close by, `gw` keeps the whole file out of git until it is written without them, as any [file that names the client's reps](/reference/troubleshooting#greenware-keeps-2-files-of-this-play-out-of-git-because-they-name-the-clients-reps). It looks again whenever the play goes on or is shown, so a file from an earlier `gw` counts too, and when it can't keep the file out, Gate B and `gw show` [say so](/reference/troubleshooting#buildgraphjson-names-the-clients-reps-and-greenware-couldnt-keep-it-out-of-git). No stage can edit it. Go-live edits come later and are in `golive.md`.
- **Audience filters keep their rule, not who they leave out.** A saved filter that lists opt-outs is written as `domain NotEqual "[hidden-by-greenware: 1 opt-out value, 3f9c…]"` in `workspace.json`, `audience-recipes.json`, `audiences.md` and a play's `setup.json`, `audiences.json`, `research.md` and log. The filter as Clay has it stays in `.greenware/filters/` and `.greenware/workspace/`, which git ignores, and that is what `gw` compares. On another machine, `gw` reads it from Clay again (`gw client refresh <id>`), or you copy `.greenware/filters/` with the secret. Spec and Plan don't start while a value they need is missing.
- **`snapshot.json` keeps each trigger's settings without keys, private addresses, emails and phone numbers**, and beside them hashes made with the factory's secret. A hidden value that changes after Build still stops Gate B and Publish.
- **Your own words stay as you wrote them:** ideas, answers and gate comments are the audit trail, names and addresses included. `gw` refuses them when they hold a key.
- **The plan names people, so keep the repository private.** `plan.md` and `prereqs.json` hold the exact filters you approve at Gate A, with every person and company in them, on every machine. A count there could let through someone who opted out. `spec.md`, `contract.json` and `golive.md` are approved too, and can name people such as record owners. At Gate A, `gw show` prints each audience's filter whole, in words:

  ```text
      [GREENWARE] Fit (source), left out where email is exactly: stop@globex.example (other capitals may still be reached)
      [GREENWARE] Fit (source), left out where domain contains: globex.example
      [GREENWARE] Fit (source): country is "United States"
      [GREENWARE] Renewals (source): owner_email is not "jo@acme.example" or country is "Canada"
      [GREENWARE] Said no (suppression), left out where email is exactly: never@initech.example (other capitals may still be reached)
  ```

  It says "left out" or "reached" only where that is certain: the value is exactly one address or one domain, in a plain list of conditions that all have to hold. They name the field that is compared and its exact value: Clay's help doesn't say whether capitals count, so `Jo@acme.example` may not match `jo@acme.example`. Anything else is printed as the filter says it, for you to judge. Recipes and saved audiences the plan reuses are listed the same way.

  `gw doctor` names the files that can name people: these five, and a `setup.json`, `workspace.json`, `audiences.json` or `research.md` an older `gw` wrote. That is a note, not a failure, and git should keep them.
- **Read before you commit:** documents a stage writes for people (`research.md`, `spec.md`, `verification.md`) can name a person or an example company, as can a prompt in `build/graph.json`, and `clients/<id>/research/deals-profile.json` lists deal owners as Clay stores them.

An older `gw` logged more. When git tracks such a log, `gw doctor` says so, and `gw doctor --fix` takes the private data out of the file and keeps every event. Then commit it.

Three kinds of file are neither ignored nor ready to commit as they are:

- **`*.proposed.*` files** (`CLAUDE.proposed.md`, `standards.proposed.json`). These are what Greenware would change, written next to your file for you to diff. Merge what you want into the real file and delete the proposal, then commit; approving the [client sheet](/guides/onboarding#4-read-the-client-sheet-and-approve-it) adopts the proposed standards and removes their file. For context and the function shortlist, `gw client research <id> --accept-proposal` replaces `CLAUDE.md` with its proposal and `--discard-proposal` drops it; the same flags on `gw client functions` do it for `functions.proposed.md`.
- **`blueprints/<id>/blueprint.draft.md` and `scrub-report.md`**, from `gw blueprint promote --accept`. The scrub replaces a client's ids, names, domain, emails and answers, but a draft can still hold a detail it couldn't replace safely (the `check by hand` lines). Review it first ([Agency playbook](/guides/agency-playbook#5-review-the-draft-then-make-it-the-blueprint)). Then rename it to `blueprint.md`, delete `scrub-report.md`, and commit the blueprint. On a team, a branch and pull request with the draft is a good way to get it read.
- **Anything you add by hand** to a client folder (a CRM export, a call transcript). Treat it as client data. Put holdouts in `gold/` and suppression lists in `suppression/`, which are ignored. Data files are ignored wherever they are: CSV, TSV, Excel, Numbers, NDJSON and Parquet files, and JSON files whose name ends in `results`, `rows`, `records`, `people`, `contacts`, `leads` or `accounts`. For any other list, `gw doctor` names the file before you commit it and prints the line to add to `.gitignore`.

To check one path, use `git check-ignore -v <path>`. It prints the rule that keeps the path out, or nothing if git would commit it.

**Habits that work:**
- **Commit at milestones, not stages** ("acme: champion-job-change Gate A approved"), or [let gw do it](#let-gw-save-every-play).
- **Commit before switching machines, and copy the secret yourself** (the same steps as [a teammate joining](#a-teammate-joins)). Plays are just folders, but the engine signs each play's `state.json` and approvals with `.greenware/secret`, which is gitignored, so `git pull` alone gives the other machine plays it refuses to run. Copy `.greenware/secret` across by a secure channel (never through git). Until it's in place, `gw status` and `gw doctor` flag every play as unable to run, `gw show` and `gw idea` say the secret is missing and how to copy it, and nothing is changed. Don't run the same play on two machines at once.
- **Your own edits to `CLAUDE.md` or `functions.md` are normal commits.** Greenware never overwrites them; it writes `*.proposed.*` files for you to diff.
- **If a client leaves,** archive the client folder in git history, delete `clients/<id>/` and `plays/<id>/` from the working tree, and remove its Clay login. While either folder is there, `gw client add <id>` refuses that id, so the next client can't inherit them.
- **Don't share the factory repo with anyone who shouldn't see client data.** It holds client context and decisions even with the ignores.

## When main takes only pull requests

Many orgs protect a repo's `main` with a rule like "Changes must be made through a pull request". Then a client-level change (a standard, a decision, refreshed workspace facts) can't be pushed to `main`; it goes up as its own small pull request. `gw doctor` says so when the signed-in `gh` can see the rule:

```text
  ✓ factory git                git@github.com:<org>/<agency>-factory.git · main takes changes only through pull requests: make client-level changes on their own branch with --branch (gw client decide <id> <key> "<value>" --branch), then push it and open a pull request
```

Add `--branch` to the command. gw makes a `client/<id>/<change>` branch, writes and commits the change there, and switches you back, so `main`'s working tree is as it was. It prints the push and pull-request commands and never runs them:

```text
$ gw client decide acme outreach.sequencer 'instantly' --note 'AEs already use it' --branch
acme: outreach.sequencer = instantly (human, 2026-12-24). Every stage reads it from decisions.md.

✓ Committed on client/acme/decide-outreach.sequencer (f0586fc): clients/acme/decisions.jsonl, clients/acme/decisions.md
  You're back on main, unchanged. To open the pull request (gw doesn't push):
  git push -u origin client/acme/decide-outreach.sequencer
  gh pr create --base main --head client/acme/decide-outreach.sequencer --fill
```

`--branch` works on `gw client research`, `functions`, `refresh`, `standard`, `standards --accept`, `approve`, `decide` and `precedent --forget`. The branch is named after the change (`standard-customer.definition`, `standards-accept`, `refresh`, …), with `-2`, `-3` added when that name is taken. It commits only what the command wrote under `clients/<id>/`.

It refuses, changing nothing, when:

- the factory isn't a git repo, has no commits yet, or HEAD is detached (switch to the branch the pull request should go into);
- the working tree has uncommitted or untracked changes, so the branch would hold more than this change (commit or stash them first). Plays that `gw` keeps on branches of their own don't count;
- git has no name and email for you;
- the repo's `.gitignore` doesn't keep `clients/<id>/.clay/` (the Clay login) out.

If the command itself fails, a branch with nothing on it is deleted and you're back where you were. If it left partial changes, you stay on its branch with them, and gw prints how to drop them and go back. If a command ever changes a file outside the client's folder, you also stay on the branch, so that file doesn't land on `main`.

## A teammate joins

A teammate, or your own second machine, needs three things git doesn't carry: the signing secret, a remembered factory and the Clay logins.

```bash
git clone "git@github.com:<you>/<agency>-factory.git" ~/factory
cd ~/factory
# 1. The secret: copy the original .greenware/secret from someone who already runs this factory,
#    by a secure channel (scp or a password manager, never git, chat or email)
mkdir -p .greenware && scp <computer>:<factory folder>/.greenware/secret .greenware/secret && chmod 600 .greenware/secret
# 2. Make this the factory gw uses from any folder
gw init ~/factory --remember
# 3. A Clay login for each client you'll work on (live Clay; the twin needs none)
gw client login kestrel
gw doctor
```

Without the secret, `gw status` warns about every play, and `gw doctor` fails `factory secret` once:

```txt
  ✗ factory secret             the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git. 1 play can't be run here until it is back (kestrel/lookalikes-01).
                               next: copy the original .greenware/secret into this factory (a secure channel, never git), then run gw doctor again
```

Nothing replaces it for you: gw makes a secret only in a factory that holds no plays, with the first one. Where there are plays it refuses instead, because a new secret would make every existing record look edited:

```txt
$ gw idea kestrel 'route demo requests to reps'
gw: No play was started: the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git. From this factory's folder, with the other computer and its factory folder filled in:
  mkdir -p .greenware && scp <computer>:<factory folder>/.greenware/secret .greenware/secret && chmod 600 .greenware/secret
Don't paste it into a chat or an email, and don't commit it: whoever has it can forge an approval.
```

`gw init` on an existing factory changes nothing in it. It only remembers the folder. After that, pull before you start, commit at each milestone and push, and leave a play to one person at a time. The [Agency playbook](/guides/agency-playbook#working-as-a-team) covers the rest.
