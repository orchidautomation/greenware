---
title: Headless in cron and CI
description: Queue ideas overnight and find their questions waiting in the morning, answer from anywhere and let a schedule pick it up, post a digest of what needs you, and check your factory repo in CI.
---

**Verification:** the scripts were run on the twin with `GW_RUNNER=scripted`, and on a twin factory with `runner: headless` (real `claude -p` stages). Real cron and GitHub Actions were not run (details at the bottom).

The headless runner runs each stage as `claude -p` under your own Claude Code login, with no terminal UI. That makes Greenware schedulable: nothing in a play needs you until it asks a question or reaches a gate, so a machine can do all the waiting.

The scripts this page uses are in [`examples/automation/`](https://github.com/orchidautomation/greenware/tree/main/examples/automation/).

## The pattern: queue at night, decide in the morning

After a week of client calls you have a list of asks. Write them down as you hear them, one per line:

```text
# examples/ideas/ideas.txt: <client>|<raw idea>
acme|lookalikes off last 45 days of closed-won, routed to AEs
acme|route inbound demo requests to the right AE in under 5 minutes; existing accounts go to their owner, Gmail signups still get a path
kestrel|score our TAM on fit and engagement, tier 1-3, and ping the owner when an account is promoted to tier 1
```

Queue them without running anything:

```bash
bash examples/automation/queue-ideas.sh examples/ideas/ideas.txt
```

Each line becomes `gw idea <client> "<idea>" --no-run`, a play in `ready`. A client with no pinned workspace is refused and named (`not queued: orbitly | …`), so a typo in a client id doesn't vanish.

At 06:00, cron runs `advance-plays.sh`, which is `gw run` with the headless runner: every ready play goes through Decompose and Clarify, one at a time, until it needs you. By the time you sit down, every play has its reading and its questions waiting:

```text
== waiting on a human:
acme/lookalikes-off-last-45-days-of-closed-01      waiting_human  2 questions waiting for you
acme/route-inbound-demo-requests-to-the-right-01   waiting_human  2 questions waiting for you
kestrel/score-our-tam-on-fit-and-engagement-tier-01 waiting_human 2 questions waiting for you
```

## Answer now, run later

`gw answer`, `gw approve`, `gw reject`, `gw accept` and `gw reopen` run the next stages right away by default, which ties up your terminal for minutes. Add `--no-run` and the play is left `ready` for the next scheduled run (or add `--detach` to start it now in the background, then `gw wait <client>/<play>`; see [Long runs, detach and wait](/reference/cli#long-runs-detach-and-wait)):

```bash
gw answer acme/lookalikes-off-last-45-days-of-closed-01 --defaults --no-run
# acme/lookalikes-off-last-45-days-of-closed-01  Clarify · ready · All questions answered
```

The next `advance-plays.sh` takes it through Research, Spec and Plan to Gate A. Approve with `--no-run` and the run after that takes it through Build, Verify and Audit to Gate B. You decide in seconds; the machine does the hours.

`gw run` with a herdr factory opens Herdr tabs instead of running stages. That's why the script sets `GW_RUNNER=headless` (overridable). The environment variable wins over `factory.yaml`, so one factory can be driven from Herdr by day and headless by night.

## The cron entries

```txt
# Weekdays 06:00: overnight ideas get their questions by morning.
0 6 * * 1-5  GW_HOME=$HOME/factory bash $HOME/factory/tools/advance-plays.sh
# Every 2 hours in working hours: pick up what you answered or approved with --no-run.
0 8-18/2 * * 1-5  GW_HOME=$HOME/factory bash $HOME/factory/tools/advance-plays.sh
# Every hour: check published workflows in Clay (read-only, no credits), so gw inbox is current.
15 * * * *  GW_HOME=$HOME/factory gw check --all --json > /dev/null
# Weekdays 09:00: a digest of what's waiting on you.
0 9 * * 1-5  GW_HOME=$HOME/factory SLACK_WEBHOOK_URL=https://hooks.slack.com/services/XXX/YYY/ZZZ bash $HOME/factory/tools/inbox-digest.sh
```

`gw check --all` only reads: it never spends credits and logs each call in the client's ledger. It exits `1` when a workflow couldn't be read, so cron's mail tells you; `gw inbox` shows what it found (see [After publish: the inbox](/guides/running-plays#after-publish-the-inbox)).

What `advance-plays.sh` takes care of:

- **`GW_HOME` is required.** Cron has no working directory to find the factory from.
- **`PATH`.** Cron's is minimal, so the script adds `~/.local/bin` and `~/.bun/bin`, where the installer puts `gw`, Bun and the Clay CLI. Make sure `claude` is on that `PATH` too.
- **One run at a time.** A stage can take many minutes, and two drivers must never run the same play. `gw` enforces that itself: a run holds a per-play lease, and a second driver of the same play exits `4` instead of starting. The script's `flock` is belt-and-braces on top: it skips the slot if the last cron run is still going, so runs don't pile up. macOS has no `flock` by default (`brew install flock`); without it the script still runs and relies on the lease.
- **Exit codes.** `gw run` exits `3` when a play lands `blocked` or `manual` ([exit codes](/reference/cli#exit-codes)). Under `set -e` that would end the script before it logs the waiting list, so it runs `gw run || echo …` and carries on. A play landing at questions or a gate is exit `0`.
- **A killed run recovers.** If the machine reboots or the job is killed mid-stage, the play stays `running` with no process behind it. `gw show` reports it as interrupted, and `gw retry <client>/<play>` recovers it. Its status still says `running`, so the digest doesn't list it, and `advance-plays.sh` doesn't retry it: `gw status --json` marks it `"run":{"state":"stale"}`. [Your own loop](#your-own-loop) below recovers it automatically.
- **Logs** go to `$GW_HOME/.greenware/logs/`, which the factory's `.gitignore` already covers.

## Your own loop

`advance-plays.sh` covers the common case. When you want more (recover killed runs, act on exit codes, feed another tool), build on `--json` and the [exit codes](/reference/cli#exit-codes). This loop was run on the twin; it recovers interrupted runs, advances every ready play, and lists the steps only a person can take:

```bash
#!/usr/bin/env bash
# Drive every play one step, from cron or CI, using only --json and exit codes.
set -uo pipefail
: "${GW_HOME:?set GW_HOME}"
# 1. Recover runs whose process died (a reboot, a killed job): status running, run.state stale.
for ref in $(gw status --json | jq -r '.[] | select(.run.state == "stale") | .ref'); do
  gw retry "$ref" --json >/dev/null 2>&1; echo "recovered $ref (exit $?)"
done
# 2. Advance every ready play to its next stop.
gw run --json 2>/dev/null | jq -r '.results[]? | "\(.ref)\t\(.to.stage)\t\(.to.status)"'
case ${PIPESTATUS[0]} in
  0) ;;                                   # every play healthy: moving, at questions or a gate, done
  3) echo "a play is blocked or manual" ;;
  4) echo "another process is running a play; next slot" ;;
  *) echo "gw run failed"; exit 1 ;;
esac
# 3. What needs a person: the next step only a person can take.
gw status --json | jq -r '.[] | select(.next.needsHuman) | "\(.ref)\t\(.status)\t\(.next.command)"'
```

```text
recovered acme/tam-01 (exit 3)
acme/probe	stopped	gw retry acme/probe
acme/manual-01	gate	gw approve acme/manual-01 --gate B --accept-unverified "<the user's reason>" --ack-live <workflow id, only if the user keeps it live>
acme/champ-01	waiting_human	gw questions acme/champ-01
```

- `gw status`, `gw show`, `gw questions` and `gw logs` exit `0` whatever state a play is in, so the loop reads `status`, `run.state` and `next.needsHuman` from their JSON rather than their exit code.
- `gw retry` and `gw run` exit `3` when a play lands `blocked` or `manual` (the recovered play above went on to stop `manual`), and `4` when another process holds it.
- To block on one play instead of looping (a CI job that starts a play and waits for its gate), use `gw <command> --detach` then `gw wait <client>/<play> --timeout 540` in a loop while it exits `124`.

## The inbox digest

```bash
GW_HOME=~/factory bash examples/automation/inbox-digest.sh
```

```text
Greenware: 7 play(s) waiting on you
• acme/lookalikes-off-last-45-days-of-closed-01 · clarify · waiting_human · 0h · 2 questions waiting for you
• acme/when-a-champion-from-a-paying-customer-01 · clarify · waiting_human · 0h · 2 questions waiting for you
…
```

It reads `gw status --json` (one compact item per play: `ref`, `client`, `id`, `stage`, `status`, `statusMessage`, `updatedAt`, `waitingSince`, `credits`, `next`, and `run` while a process holds the play or a dead one did), keeps the statuses that need a person (`waiting_human`, `gate`, `manual`, `blocked`), and sorts them oldest first by `updatedAt`. With `SLACK_WEBHOOK_URL` set to your own incoming webhook, it posts the same text there. It sends play ids, stages and status messages, never artifacts or client data. Read the status messages before you point it at a channel others can see: they name clients.

## What the machine needs

The machine that runs cron must hold the factory folder itself, not a clone of its repo. Play state (`state.json`) and approvals are signed with the factory's secret, `.greenware/secret`, which is gitignored and must stay out of git. A clone without it can list plays but refuses to run them:

```text
$ gw show acme/lookalikes-01        # in a fresh clone of the factory repo
gw: acme/lookalikes-01: state.json was modified outside the engine (signature mismatch); refusing to run it
```

This is deliberate: stage agents can write files in their play folder, so the engine refuses any record it didn't sign. To move a factory to a new machine, copy `.greenware/secret` across yourself, over a secure channel, and never through the repo. A clone that ran `gw` first has already made a secret of its own. Replace it with the original.

The machine also needs each client's Clay login (`clients/<id>/.clay/`, gitignored) and a signed-in Claude Code for the user cron runs as.

## CI for your factory repo

Your factory repo is your audit trail, so check it on every push. [`examples/automation/factory-check.yml`](https://github.com/orchidautomation/greenware/blob/main/examples/automation/factory-check.yml) is a GitHub Actions workflow that:

1. **Installs a pinned `gw`.** `curl -fsSL greenware.sh | sh -s -- v0.15.0`, with `GREENWARE_SKIP_CLAUDE`, `GREENWARE_SKIP_SKILLS`, `GREENWARE_SKIP_HERDR`, `GREENWARE_SKIP_CLAY`, `GREENWARE_NO_START` and `GREENWARE_NO_PROFILE` set, so it installs only the CLI.
2. **Loads every factory file.** `gw status` fails if `factory.yaml` or any `state.json` doesn't parse. Then `gw client standards` and `gw client decisions` for each client. A hand edit that breaks a file fails the push, not next morning's cron.
3. **Runs a twin smoke play** in a temp factory, so you know the pinned release works end to end before you upgrade the real machine.

It can't run your real plays (no secret, no Clay logins, no Claude Code login), and it shouldn't.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| Cron ran but nothing moved | No play was `ready`: everything was waiting on you | Check the digest; that's the expected state most of the time |
| `No factory yet` in the cron log | `GW_HOME` unset or wrong | Set it in the crontab line |
| `claude: command not found` in the log | Cron's `PATH` | Add Claude Code's folder to `PATH` in the script, or set `GW_CLAUDE_BIN` to its full path |
| A play `blocked` at its first stage: `Not logged in · Please run /login` | Claude Code isn't signed in for the user cron runs as (or `HOME` points elsewhere) | Run `claude` as that user and `/login`, then `gw retry <client>/<play>` |
| `date: invalid argument 's' for -I` at the top of the log | An older `advance-plays.sh` on macOS (`date -Is` is GNU-only) | Update the script from `examples/automation/`; the run itself was unaffected |
| `another advance-plays run holds …; skipping` | The last run is still going | Expected; it runs again next slot |
| `== gw run exited 3` in the log | A play landed `blocked` or `manual` | Expected news: the digest lists it. `gw show <client>/<play>`, then fix and `gw retry` |
| A play says `running` but nothing is running | The run was killed (reboot, killed job) | `gw show <client>/<play>` says it was interrupted; `gw retry <client>/<play>` |
| `gw run <client>/<play>` exits 4 | Another process (Herdr, a detached run, another cron) is running that play | Wait for it: `gw wait <client>/<play>` |
| `state.json was modified outside the engine (signature mismatch)` | A clone without the original secret, or a hand edit of `state.json` | Run from the factory's own machine; never hand-edit play state |
| `factory.yaml in … is invalid: [` | A hand edit broke the schema; v0.7.0 cut the message at its first line; v0.8.0 prints the failing path | Check the field you changed against `examples/factory/*.yaml` |

## Verification

**Run on the twin** (isolated factory, `gw` on `PATH` through a shim to this checkout): `queue-ideas.sh examples/ideas/ideas.txt` queued 7 plays and named the 2 for an unpinned client; `GW_RUNNER=scripted advance-plays.sh` ran every ready play to Clarify and logged the waiting list to `.greenware/logs/`; `inbox-digest.sh` printed the digest above; `gw answer … --defaults --no-run` left the play `ready` and the next `advance-plays.sh` took it to Gate A; `gw approve --gate A --no-run` then `advance-plays.sh` took it to Gate B. The CI file's two check steps were run locally as shell: the factory-files step passed on a copy of the factory without `.greenware/`, and the twin smoke step ended with `jq -e` reporting `true`. A copy without the secret refused `gw show` with the signature-mismatch error, and a broken `runner:` value made `gw status` exit 1.

**Run on the twin, v0.12.0** (scratch `HOME` and factory, `gw` from a checkout): the loop above, including recovering a play whose background run was killed with `kill -9`; `advance-plays.sh` and `inbox-digest.sh` on macOS (which surfaced the `date -Is` and `flock` notes); a factory with `runner: headless`, where the first stage blocked with `Not logged in · Please run /login` under a `HOME` with no Claude Code login and ran through Decompose and Clarify once Claude Code was signed in, followed by `gw retry`, `gw answer --defaults --detach` and `gw wait` (exit `124` while running).

**Not run:** real cron, a Slack post, the installer inside GitHub Actions.
