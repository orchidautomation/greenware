---
title: "Your factory in git"
description: "Version your factory folder in its own private repository: what gw init keeps out, what to commit, and habits that work."
---

Your factory folder (for example `~/factory`) is worth versioning, because play artifacts are your audit trail ("what did we approve, and why?"). Keep it in its **own private repo**. It holds client context, so never make it public.

## Put your factory in a private repo

```bash
cd ~/factory && git init && git add -A && git commit -m "factory: initial"
gh repo create "<you>/<agency>-factory" --private --source . --push
```

`gw init` writes a `.gitignore` that keeps out:

| Ignored | Why |
|---|---|
| `clients/*/.clay/`, `clients/*/.clay*/`, `clients/*/clay-login/` | Clay logins, including one kept beside the client under another name. `gw client add` refuses a `--clay-config-home` inside the factory under any other name |
| `clients/*/gold/` | holdouts: often personal data, and only Verify may see them |
| `clients/*/suppression/` | [suppression lists](/guides/onboarding#suppression-lists): customer and do-not-contact domains or emails |
| `clients/*/reps/` | the [client's sales reps](/cookbook/route-to-reps#the-clients-rep-list): names and work emails. A clone without it stops before Build and says so |
| `clients/*/ledger.jsonl` | the spend and call ledger: large and operational |
| `.greenware/` | the engine's signing secret, cache, locks and shim, and the twin's simulated workspace |
| `plays/*/*/.greenware/` | per-stage context snapshots (copies), and `errors.jsonl`: what a failing step or Clay said, word for word. It can hold a contact's email, name or phone number, so the files git takes [name only the step, the kind of error, how many rows and the run](/guides/running-plays#what-a-failing-step-said) |
| the files listed in `plays/<client>/<play>/.gitignore` | files a stage's agent wrote that name [one of the client's sales reps](/cookbook/route-to-reps#the-clients-rep-list), such as the code of the step that decides who gets a row. gw writes that list, the gates and `gw show` say which files and which words, and deleting a line lets git take that file. A file that a gate or a later stage needs is never on it, such as `verification.md`: without it the play couldn't go on from a clone, so git takes it even when it names a rep, and the gate says so |
| `plays/*/*/deliverables/*.csv`, `plays/*/*/deliverables/results.json`, `plays/*/*/results.json`, `plays/*/*/.table-export-*/` | the people and companies a play found: client data. The rest of `deliverables/` isn't kept out |
| `plays/*/*/test-rows/`, `plays/*/*/evidence/` | the rows you gave to test with, and what Verify read back |
| `plays/*/*/build/*`, except `build/graph.json` | the payloads Build sent to Clay. They can hold a whole suppression list, and Build sends them again when it runs again, so nothing can be taken out of them. `graph.json`, the record of what was built, isn't kept out |
| Data files anywhere in a play: `*.csv`, `*.tsv`, `*.xls`, `*.xlsx`, `*.ndjson`, `*.parquet`, every `*.jsonl` but `events.jsonl`, and `*.json` files with results, rows, records, people, contacts, leads or accounts in their name | an agent may write what it found under any name |
| `*.tmp` | half-written files |
| `onboarding/`, `prereqs/`, `.env*` | raw web pages, Clay facts and scratch |

In a folder that already has a `.gitignore`, `gw init` keeps it and adds only the lines it lacks. A factory made by an older gw may lack some of these lines, and a later line or a `.gitignore` further down can undo one. `gw doctor` asks git what it would commit and names each line that is needed, and `gw doctor --fix` adds them at the end of the file. That command also makes the other fixes the factory needs, such as installing the Clay CLI, and `gw doctor` lists all of them before you run it ([the list](/reference/cli#gw-doctor)):

```text
  · factory .gitignore         git would commit files that hold client data or logins, because 2
                               lines are missing or undone further down: clients/*/clay-login/,
                               plays/*/*/deliverables/results.json
                               → gw doctor --fix
                                 # adds the missing lines at the end, with the other fixes gw
                                 # doctor lists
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

Commit everything else yourself: gw doesn't commit or push your plays. It commits only a client change you make with [`--branch`](#when-main-takes-only-pull-requests), and never pushes. In a factory with a few clients and plays, that's:

| Commit | What it is |
|---|---|
| `factory.yaml`, `.gitignore` | the factory's knobs and these ignores |
| `blueprints/<id>/blueprint.md` | your agency's own blueprints, shared by every client ([Agency playbook](/guides/agency-playbook)) |
| `clients/<id>/client.yaml` | id, name, domain and the pinned workspace |
| `clients/<id>/CLAUDE.md`, `functions.md`, `functions.json` | client context and the function shortlist |
| `clients/<id>/standards.*`, `decisions.*`, `answers.*` | always-on rules, decisions in force, and precedent from earlier plays |
| `clients/<id>/workspace.json`, `resources.json` | workspace facts, and everything Greenware created in the workspace |
| `clients/<id>/audience-map.*`, `audience-recipes.json`, `audiences.md` | what each audience is for this client, and the cuts approved plays ran on. The map in git holds [no values](#what-the-committed-records-leave-out) |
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
- **Audience filters keep their rule, not who they leave out.** Every text a saved filter or a count query leaves out is hidden, whatever its field is called: `domain NotEqual "[hidden-by-greenware: 1 opt-out value, 3f9c…]"`, `customer != "[hidden-by-greenware: 1 opt-out value, 3f9c…]"`. A condition leaves out unless its operator is one that Greenware knows lets records in, such as `Equal`, `Contain` or `StartsWith`. That goes for `audience-recipes.json`, `audiences.md` and a play's `setup.json`, `audiences.json`, `research.md` and log. Three things stay readable:
  - Days, and numbers and `true` or `false` written without quotes. A number that can be a phone number is hidden, in a filter and in a count query: seven to 15 digits where it is left out, ten to 15 where it is let in. An amount (`revenue > 5000000000`) stays, and so does the id of what is let in (`origin_source_id`). In a saved filter, a number that is left out goes too when its field's name or the way to it says who (`account_id`), or when three or more are left out.
  - The texts of Clay's own fields that hold a kind of record: `industry`, `country`, `state`, `region`, `seniority`, `department`, `stage`, `last_deal_stage`, `opportunity_type`, `status`, `lifecycle_stage` and `activity_type`. An address, email or phone number in one is still hidden. A field your client made (`audf_…`) is never one of them, whatever its name.
  - What a filter lets in, such as `org_name in ("Northwind")`. Emails, phone numbers and lists of five or more values with a web address among them are hidden there too, but in a count query only the emails and phone numbers are.

  A count query with anything in it that Greenware doesn't know, such as another operator, a function, a comment or a quote that never closes, is hidden whole: `count from people where "[hidden-by-greenware: a query gw could not read, 3f9c…]"`. A file that an older `gw` wrote keeps what it has until `gw` writes it again. The filter as Clay has it stays in `.greenware/filters/` and `.greenware/workspace/`, which git ignores, and that is what `gw` compares. On another machine, `gw` reads it from Clay again (`gw client refresh <id>`, and by itself before a stage), or you copy `.greenware/filters/` with the secret. What Clay doesn't answer then stays hidden in `workspace.json`, and the next refresh asks again. Spec and Plan don't start while a value they need is missing.
- **The audience map and the workspace facts hold no values at all.** `audience-map.json`, `audience-map.md` and `workspace.json` have the names and types of audiences and fields, how each filter is built, and the counts. Whatever a filter compares with is left out, for every field and every kind of value, so nobody has to judge which ones are private: `Source equals a value kept on this machine`, and in the JSON `"[hidden-by-greenware: 1 value, 81c0…]"`. What describes a client's saved audiences in a play's `audiences.json`, `research.md` and log is written the same way, and so is the `leavesOut` of its `published.json`. The committed map has no example companies, no reasons and no names of people whose email matches an opt-out either. Names of audiences and fields, and who answered the map, stay, and so do the descriptions of audiences and the names of the signals that watch them, without an email address or a phone number in them. So do the descriptions in `functions.json`. The next `gw client refresh` cleans a `workspace.json` that still has one.
- **A clone has to read the audience map again.** The values are only on the machine that read them: the whole map in `.greenware/audience-maps/<client>/` (the last 20, so one you restore from git still works), and the filters in `.greenware/workspace/`. Git ignores both. `gw client audience map`, the gates and the stages read them there. Without them every group on the map is a gap, never contact first, and Gate A and Gate B say that Greenware can't tell who opted out or which published plays miss them. Run `gw client audience map <id> --refresh` and answer it again, or copy `.greenware/` from the machine that has it. Until a person has answered it there, both gates keep saying so: reading Clay again is no answer. The same goes for a map somebody edited or merged by hand, and for one an earlier `gw` wrote. A map or play from before this opens as it was, and its map is written without values the next time it is saved.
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

  `gw doctor` names the files that can name people: these five, the `segment.json` or `search.json` you approve for a segment or a search, and a `setup.json`, `workspace.json`, `audiences.json`, `research.md`, `published.json` or audience map an older `gw` wrote. That is a note, not a failure, and git should keep them.
- **Read before you commit:** documents a stage writes for people (`research.md`, `spec.md`, `verification.md`) can name a person or an example company, as can a prompt in `build/graph.json`, and `clients/<id>/research/deals-profile.json` lists deal owners as Clay stores them.

An older `gw` logged more. When git tracks such a log, `gw doctor` says so, and `gw doctor --fix` takes the private data out of the file and keeps every event. Then commit it.

Three kinds of file are neither ignored nor ready to commit as they are:

- **`*.proposed.*` files** (`CLAUDE.proposed.md`, `standards.proposed.json`). These are what Greenware would change, written next to your file for you to diff. Merge what you want into the real file and delete the proposal, then commit; approving the [client sheet](/guides/onboarding#4-read-the-client-sheet-and-approve-it) adopts the proposed standards and removes their file. For context and the function shortlist, `gw client research <id> --accept-proposal` replaces `CLAUDE.md` with its proposal and `--discard-proposal` drops it; the same flags on `gw client functions` do it for `functions.proposed.md`.
- **`blueprints/<id>/blueprint.draft.md` and `scrub-report.md`**, from `gw blueprint promote --accept`. The scrub replaces a client's ids, names, domain, emails and answers, but a draft can still hold a detail it couldn't replace safely (the `check by hand` lines). Review it first ([Agency playbook](/guides/agency-playbook#5-review-the-draft-then-make-it-the-blueprint)). Then rename it to `blueprint.md`, delete `scrub-report.md`, and commit the blueprint. On a team, a branch and pull request with the draft is a good way to get it read.
- **Anything you add by hand** to a client folder (a CRM export, a call transcript). Treat it as client data. Put holdouts in `gold/` and suppression lists in `suppression/`, which are ignored. Data files are ignored wherever they are: CSV, TSV, Excel, Numbers, NDJSON and Parquet files, and JSON files whose name ends in `results`, `rows`, `records`, `people`, `contacts`, `leads` or `accounts`. For any other list, `gw doctor` names the file before you commit it and prints the line to add to `.gitignore`.

To check one path, use `git check-ignore -v <path>`. It prints the rule that keeps the path out, or nothing if git would commit it.

**Habits that work:**
- **Commit at milestones, not stages:** "acme: champion-job-change Gate A approved", "… published v1".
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
- the working tree has uncommitted or untracked changes, so the branch would hold more than this change (commit or stash them first);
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
