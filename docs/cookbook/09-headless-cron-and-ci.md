---
title: Headless in cron and CI
description: Queue ideas overnight and find their questions waiting in the morning, answer from anywhere and let a schedule pick it up, post a digest of what needs you, and check your factory repo in CI.
---

The headless runner runs each stage as `claude -p` under your own Claude Code login, with no terminal UI. That makes Greenware schedulable: nothing in a play needs you until it asks a question or reaches a gate, so a machine can do all the waiting.

The scripts this page uses came with Greenware, in `~/.greenware/app/examples/automation/` ([on GitHub](https://github.com/orchidautomation/greenware/tree/main/examples/automation/)). Copy them into your factory, because `gw update` replaces that folder:

```bash
mkdir -p ~/factory/tools
cp ~/.greenware/app/examples/automation/*.sh ~/.greenware/app/examples/ideas/ideas.txt ~/factory/tools/
```

The commands here use `~/factory`; put your own factory's folder in its place. The scripts also need `jq`, a small tool that reads JSON (`brew install jq` on a Mac, `sudo apt install jq` on Ubuntu).

## The pattern: queue at night, decide in the morning

After a week of client calls you have a list of asks. Write them down as you hear them, one per line:

```text
# ~/factory/tools/ideas.txt: <client>|<raw idea>
acme|lookalikes off last 45 days of closed-won, routed to AEs
acme|route inbound demo requests to the right AE in under 5 minutes; existing accounts go to their owner, Gmail signups still get a path
kestrel|score our TAM on fit and engagement, tier 1-3, and ping the owner when an account is promoted to tier 1
```

Queue them without running anything:

```bash
bash ~/factory/tools/queue-ideas.sh ~/factory/tools/ideas.txt
```

Each line becomes `gw idea <client> '<idea>' --no-run`, a play in `ready`. A client with no pinned workspace is refused and named (`not queued: orbitly | …`), so a typo in a client id doesn't vanish. An idea that names another of your clients is saved but not queued: it stays `waiting_human`, no scheduled run starts it, and the list of what waits on you shows it until you say [which client it is for](/reference/troubleshooting#the-idea-names--another-client-here-so-it-is-saved-and-not-started).

At 06:00, cron runs `advance-plays.sh`, which is `gw run` with the headless runner: every ready play goes through Decompose and Clarify, one at a time, until it needs you. By the time you sit down, every play has its reading and its questions waiting:

```text
== waiting on a human:
acme/lookalikes-off-last-45-days-of-closed-01	waiting_human	2 questions waiting for you (Clarify round 1 of 2)
acme/route-inbound-demo-requests-to-the-right-01	waiting_human	2 questions waiting for you (Clarify round 1 of 2)
kestrel/score-our-tam-on-fit-and-engagement-tier-01	waiting_human	2 questions waiting for you (Clarify round 1 of 2)
```

## Answer now, run later

`gw answer`, `gw approve`, `gw reject`, `gw accept` and `gw reopen` run the next stages right away by default, which ties up your terminal for minutes. Add `--no-run` and the play is left `ready` for the next scheduled run (or add `--detach` to start it now in the background, then `gw wait <client>/<play>`; see [Long runs, detach and wait](/reference/cli#long-runs-detach-and-wait)):

```bash
gw answer acme/lookalikes-off-last-45-days-of-closed-01 --defaults --no-run
```

```text
✓ Took the defaults for Q1, Q2 on acme/lookalikes-off-last-45-days-of-closed-01
All questions answered.
acme/lookalikes-off-last-45-days-of-closed-01 is ready to run Clarify: All questions answered
```

A question about something you gave a [standing answer](/guides/onboarding#precedent) to stays open, and `gw` says which: the play waits until you answer it.

The next `advance-plays.sh` takes it through Research, Spec and Plan to Gate A. Approve with `--no-run` and the run after that takes it through Build, Verify and Audit to Gate B. You decide in seconds; the machine does the hours.

`gw run` with a herdr factory opens Herdr tabs instead of running stages. That's why the script sets `GW_RUNNER=headless` (overridable). The environment variable wins over `factory.yaml`, so one factory can be driven from Herdr by day and headless by night.

## The cron entries

Run `crontab -e` and add these lines. They're also in `~/.greenware/app/examples/automation/crontab.txt`:

```txt
# Your Slack incoming webhook, for Greenware's notices and the digest. Keep it on a line of its own: cron writes a job's
# whole line to the system log.
GW_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/XXX/YYY/ZZZ
# Weekdays 06:00: overnight ideas get their questions by morning.
0 6 * * 1-5  GW_HOME=$HOME/factory bash $HOME/factory/tools/advance-plays.sh
# Every 2 hours in working hours: pick up what you answered or approved with --no-run.
0 8-18/2 * * 1-5  GW_HOME=$HOME/factory bash $HOME/factory/tools/advance-plays.sh
# Every hour: check everything live in Clay (read-only, no credits), so the notices below and gw inbox are current.
15 * * * *  GW_HOME=$HOME/factory $HOME/.local/bin/gw check --all --quiet > /dev/null
# Every 15 minutes: one Slack notice for each play that starts to wait for you and each live play that needs you, and
# reminders after 4 and 24 hours.
*/15 * * * *  GW_HOME=$HOME/factory $HOME/.local/bin/gw inbox --notify > /dev/null
# Weekdays 09:00: a digest of what's waiting on you.
0 9 * * 1-5  GW_HOME=$HOME/factory bash $HOME/factory/tools/inbox-digest.sh
```

`gw check --all --quiet` only reads: it never spends credits and logs each call in the client's ledger. While every live play is fine it prints nothing. When one needs a person or couldn't be read (exit `1`), it prints what and the command to run; `gw inbox` shows the same. The line above throws that output away because the notices tell you once. If you'd rather have cron mail it to you every hour, drop `> /dev/null` and leave out the notices line (see [After publish: the inbox](/guides/running-plays#after-publish-the-inbox)).

`gw inbox --notify` sends each notice once, whatever else runs, and exits `1` with the reason when one didn't arrive. `GW_SLACK_WEBHOOK_URL` at the top reaches every job below it, so `advance-plays.sh` sends first notices too, and `inbox-digest.sh` posts there. Don't put it on a job's own line: cron logs that line, and `ps` shows it. Use this name and no other: `gw` keeps this variable from its agents, and only this one. See [Notices](/guides/running-plays#notices-when-a-play-needs-you).

What `advance-plays.sh` takes care of:

- **`GW_HOME` is required.** Cron has no working directory to find the factory from.
- **`PATH`** (the folders the machine looks for commands in). Cron's is minimal, so a bare `gw` isn't found: the hourly line above gives its full path, and the script adds `~/.local/bin` and `~/.bun/bin`, where the installer puts `gw` and Bun. `gw` finds its own Clay CLI. Make sure `claude` is on that `PATH` too.
- **One run at a time.** A stage can take many minutes, and two drivers must never run the same play. `gw` enforces that itself: a run holds a per-play lease, and a second driver of the same play exits `4` instead of starting. The script's `flock` is belt-and-braces on top: it skips the slot if the last cron run is still going, so runs don't pile up. macOS has no `flock` by default (`brew install flock`); without it the script still runs and relies on the lease.
- **Exit codes.** `gw run` exits `3` when a play lands `blocked` or `manual`, or a ready one couldn't start because one of its files is damaged ([exit codes](/reference/cli#exit-codes)). Under `set -e` that would end the script before it logs the waiting list, so it runs `gw run || echo …` and carries on. A play landing at questions or a gate is exit `0`.
- **A play nobody can read.** When a play's `state.json` can't be read, nothing says whether it was due, so `gw run` still exits `0`. In your own job, also check `damaged` in `gw run --json` (`jq -e '.damaged | not'` fails when there is one), or run `gw status`, which exits `1` for every [damaged play](/reference/troubleshooting#a-play-or-a-client-is-damaged).
- **A killed run recovers.** If the machine reboots or the job is killed mid-stage, the play stays `running` with no process behind it. `gw show` reports it as interrupted, and the next `gw run` goes on with it (after more than 24 hours, only `gw retry` does). If it dies again in the same stage, it lands `blocked` and the digest lists it. To go on right after a reboot instead of at the next slot, add this line to the crontab with your own factory folder: `@reboot PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin" GW_HOME=/path/to/factory GW_RUNNER=headless gw resume >> /path/to/factory/.greenware/logs/resume.log 2>&1`.
- **A short outage waits.** When the network drops, Clay or Claude is overloaded, or the Claude usage limit is reached, the play [waits and tries again by itself](/guides/running-plays#when-a-play-waits-by-itself) in a background process, and the other plays go on. After a reboot, the next `gw run` starts it once its wait is over. A usage limit's reset starts the plays that waited for it one by one, 2 minutes apart.
- **Logs** go to `$GW_HOME/.greenware/logs/`, which the factory's `.gitignore` already covers.

## Your own loop

`advance-plays.sh` covers the common case. When you want more (act on exit codes, feed another tool), build on `--json` and the [exit codes](/reference/cli#exit-codes). This loop advances every play that can move, killed runs included, and lists the steps only a person can take:

```bash
#!/usr/bin/env bash
# Drive every play one step, from cron or CI, using only --json and exit codes.
set -uo pipefail
: "${GW_HOME:?set GW_HOME}"
# 1. Advance every ready play to its next stop. A run that was killed, or a wait that is over, goes on too.
gw run --json 2>/dev/null | jq -r '.results[]? | "\(.ref)\t\(.to.stage // "-")\t\(.to.status // .error.message)"'
case ${PIPESTATUS[0]} in
  0) ;;                                   # every play healthy: moving, at questions or a gate, done
  3) echo "a play is blocked, manual or damaged" ;;
  *) echo "gw run failed"; exit 1 ;;
esac
# 2. What needs a person: the next step only a person can take. Print it, never run it.
gw status --json | jq -r '.[] | select(.next.needsHuman) | "\(.ref)\t\(.status)\t\(.next.command // "gw show " + .ref)"'
```

```text
acme/tam-01	clarify	waiting_human
acme/fresh-01	clarify	waiting_human
acme/lookalikes-01	gate	gw approve acme/lookalikes-01 --gate B --accept-unverified "Accepted without confirmation on real records: A2" --ack-no-standards
acme/champ-01	waiting_human	gw questions acme/champ-01
acme/probe	stopped	gw retry acme/probe
acme/tam-01	waiting_human	gw questions acme/tam-01
acme/fresh-01	waiting_human	gw questions acme/fresh-01
```

- `next.command` is `null` when Gate B leaves you a choice, such as an open to-do to do first or go without: the loop then points at `gw show`, which prints each way on.
- `gw status`, `gw show`, `gw questions` and `gw logs` exit `0` whatever state a play is in (`gw status` exits `1` when a play is damaged), so the loop reads `status`, `run.state` and `next.needsHuman` from their JSON rather than their exit code.
- `gw retry` and `gw run` exit `3` when a play lands `blocked` or `manual` (`gw run` also when a ready play is damaged). With a play named, they exit `4` when another process holds it; `gw run` without one leaves that play alone, exits `0`, and lists it in `alreadyRunning` instead of `results`. When that process no longer answers, `gw run` exits `3` and lists the play in `notAnswering`.
- To block on one play instead of looping (a CI job that starts a play and waits for its gate), use `gw <command> --detach` then `gw wait <client>/<play> --timeout 540` in a loop while it exits `124`.

## The inbox digest

```bash
GW_HOME=~/factory bash ~/factory/tools/inbox-digest.sh
```

```text
Greenware: 6 play(s) waiting on you
• acme/when-a-champion-from-a-paying-customer-01 · clarify · waiting_human · 0h · 2 questions waiting for you (Clarify round 1 of 2)
• acme/only-reach-out-when-an-account-shows-3-01 · clarify · waiting_human · 0h · 2 questions waiting for you (Clarify round 1 of 2)
…
```

It reads `gw status --json` (one compact item per play: `ref`, `client`, `id`, `stage`, `status`, `statusMessage`, `updatedAt`, `waitingSince`, `credits`, `next`, and `run` while a process holds the play or a dead one did), keeps the statuses that need a person (`waiting_human`, `gate`, `manual`, `blocked`), and sorts them oldest first by `updatedAt`. With `GW_SLACK_WEBHOOK_URL` set to your own incoming webhook, it posts the same text there. It sends play ids, stages and status messages, never artifacts or client data. Read the status messages before you point it at a channel others can see: they name clients.

## What the machine needs

The machine that runs cron must hold the factory folder itself, not a clone of its repo. Play state (`state.json`) and approvals are signed with the factory's secret, `.greenware/secret`, which is gitignored and must stay out of git. A clone without it can list plays but refuses to run them:

```text
$ gw show acme/lookalikes-01        # in a fresh clone of the factory repo
gw: acme/lookalikes-01: can't verify state.json: the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git. From this factory's folder, with the other computer and its factory folder filled in:
  mkdir -p .greenware && scp <computer>:<factory folder>/.greenware/secret .greenware/secret && chmod 600 .greenware/secret
Don't paste it into a chat or an email, and don't commit it: whoever has it can forge an approval.
```

This is deliberate: stage agents can write files in their play folder, so the engine refuses any record it can't check. To move a factory to a new machine, copy `.greenware/secret` across yourself before you run anything there ([Your factory in git](/guides/factory-in-git#a-teammate-joins)). Starting a play in the clone is refused the same way. An older gw made a new secret there instead; if that happened, replace that one with the original.

The machine also needs each client's Clay login (`clients/<id>/.clay/`, gitignored) and a signed-in Claude Code for the user cron runs as.

## CI for your factory repo

Your factory repo is your audit trail, so check it on every push. [`factory-check.yml`](https://github.com/orchidautomation/greenware/blob/main/examples/automation/factory-check.yml) is a GitHub Actions workflow for that. Add it to your factory repo:

```bash
mkdir -p ~/factory/.github/workflows
cp ~/.greenware/app/examples/automation/factory-check.yml ~/factory/.github/workflows/
```

It does three things:

1. **Installs a pinned `gw`.** `curl -fsSL greenware.sh | sh -s -- v0.21.0`, with `GREENWARE_SKIP_CLAUDE`, `GREENWARE_SKIP_SKILLS`, `GREENWARE_SKIP_HERDR`, `GREENWARE_SKIP_CLAY`, `GREENWARE_NO_START` and `GREENWARE_NO_PROFILE` set, so it installs only the CLI.
2. **Loads every factory file.** `gw status` names a `factory.yaml` or a play's `state.json` that doesn't load, then `gw client standards` and `gw client decisions` run for each client. `gw status` also warns that every play "can't be run here", because a clone never holds the signing secret; the check expects that and ignores it. A hand edit that breaks a file fails the push, not next morning's cron.
3. **Runs a twin smoke play** in a temp factory, so you know the pinned release works end to end before you upgrade the real machine. To try a newer release, change the version in the file.

It can't run your real plays (no secret, no Clay logins, no Claude Code login), and it shouldn't.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Cron ran but nothing moved | No play was `ready`: everything was waiting on you | Check the digest; that's the expected state most of the time |
| `No factory yet` in the cron log | `GW_HOME` unset or wrong | Set it in the crontab line |
| `claude: command not found` in the log | Cron's `PATH` | Add Claude Code's folder to `PATH` in the script, or set `GW_CLAUDE_BIN` to its full path |
| A play `blocked`: `… needs you to sign in` | The Clay or Claude login is missing or has expired, or `HOME` points elsewhere in cron | Run the command it names (`gw client login <client>` or `claude auth login`), as the user cron runs as. The play goes on by itself |
| A play `ready`: `Waiting until …` | The network, Clay or Claude failed for now | Nothing: it [tries again by itself](/guides/running-plays#when-a-play-waits-by-itself) |
| `another advance-plays run holds …; skipping` | The last run is still going | Expected; it runs again next slot |
| `== gw run exited 3` in the log | A play landed `blocked` or `manual` | Expected news: the digest lists it. `gw show <client>/<play>`, then fix and `gw retry` |
| A play says `interrupted · … stopped partway` (`status: running`, `run.state: stale` in `--json`) | The run was killed (reboot, killed job) | Nothing: the next `gw run` goes on with it. `gw resume` does it now for every such play, `gw retry <client>/<play>` for one |
| `… has it and no longer answers` in the log, and `gw run` exits 3 | The process that has the play is suspended or hung | Look at the process first. If it does nothing, run the `gw stop … --force` it prints, and what that says to do ([details](/reference/troubleshooting#a-process-has-a-play-and-no-longer-answers)) |
| `gw run <client>/<play>` exits 4 | Another process (Herdr, a detached run, another cron) is running that play | Wait for it: `gw wait <client>/<play>` |
| `the factory's signing secret (.greenware/secret) is missing` | A fresh clone of the factory repo | Copy the original secret in, or run from the factory's own machine |
| `state.json was modified outside the engine, or this factory's .greenware/secret isn't the one that signed it (signature mismatch)` | A hand edit of `state.json`, or a clone that made its own secret | Never hand-edit play state; put the original secret in place |
| `factory.yaml in … is invalid: runner: Invalid option …` | A hand edit broke a setting; the message names it | Fix that setting, or restore the file from git. Samples are in `~/.greenware/app/examples/factory/` |
