# Examples

Copy-paste assets for the [cookbook](../docs/cookbook/index.md). Every company, domain, person and record here is made up. Domains use the reserved `.example` top-level domain, so nothing points at a real company.

| Path | What | Used in |
|---|---|---|
| `factory/cheap.yaml` | A low-cost `factory.yaml`: Sonnet on both tiers, low effort on mid stages except Verify, 150-credit ceiling | [Model and effort tuning](../docs/cookbook/12-model-and-effort-tuning.md) |
| `factory/careful.yaml` | High effort on Spec, Plan, Verify and Audit, Opus on the strong tier, 300-credit ceiling | [Model and effort tuning](../docs/cookbook/12-model-and-effort-tuning.md) |
| `factory/agency.yaml` | Herdr runner, a named Herdr session, settings shared by many clients | [One factory, many clients](../docs/cookbook/08-agency-many-clients.md) |
| `client/standards.sh` | Six client standards (the five core keys plus a cooldown), with a golden-record template | [Golden records](../docs/cookbook/06-golden-records-and-holdouts.md), [Champion job change](../docs/cookbook/02-champion-job-change.md) |
| `client/decisions.sh` | Client decisions: handoff, sequencer, routing, budget, cadence, read-backs | [Champion job change](../docs/cookbook/02-champion-job-change.md) |
| `csv/suppression-customers.csv` | Customer and open-opp domains, messy on purpose (URLs, `www.`, a blank row) | [No Audiences](../docs/cookbook/05-no-audiences.md) |
| `csv/suppression-competitors.csv` | Competitor domains under a `Company Website` header | [No Audiences](../docs/cookbook/05-no-audiences.md) |
| `csv/suppression-dnc-emails.csv` | Do-not-contact emails, with a `MAILTO:` value and a bad row | [No Audiences](../docs/cookbook/05-no-audiences.md) |
| `csv/gold-closed-won.csv` | A closed-won holdout with close dates (its `owner_email` column is dropped on import) | [Golden records](../docs/cookbook/06-golden-records-and-holdouts.md) |
| `csv/gold-known-bad.csv` | Accounts every play must reject, and why | [Golden records](../docs/cookbook/06-golden-records-and-holdouts.md) |
| `csv/gold-inbound-history.csv` | Historical inbound leads with routed-to and outcome | [Inbound demo routing](../docs/cookbook/04-inbound-demo-routing.md) |
| `csv/closed-won-seeds.csv` | A weekly closed-won export for a CSV trigger | [No Audiences](../docs/cookbook/05-no-audiences.md) |
| `ideas/ideas.txt` | A week of raw asks, one `<client>\|<idea>` per line | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `automation/queue-ideas.sh` | Queue an ideas file with `gw idea --no-run` | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `automation/advance-plays.sh` | Cron wrapper: `gw run` headless, one run at a time, logged | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `automation/inbox-digest.sh` | What's waiting on a human, optionally posted to your Slack incoming webhook | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `automation/crontab.txt` | Sample cron entries | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `automation/factory-check.yml` | GitHub Actions for a factory repo: files load, plus a twin smoke play | [Headless in cron and CI](../docs/cookbook/09-headless-cron-and-ci.md) |
| `herdr/keys.toml` | Greenware's Herdr keys | [Herdr power use](../docs/cookbook/10-herdr-power-use.md) |
| `claude-code/after-call/SKILL.md` | An example Claude Code skill that turns call notes into queued plays and decisions | [Driving Greenware from Claude Code](../docs/cookbook/11-claude-code-skills.md) |

## Try them on the twin

No Clay account, no model calls, and your real factory untouched. An installed Greenware has this folder at `~/.greenware/app/examples`. Run this in one terminal; the `export` lines end with it:

<!-- walkthrough: examples -->

```bash
export GREENWARE_STATE_DIR=$(mktemp -d) GW_HOME=$(mktemp -d)
gw init "$GW_HOME" --clay twin --runner scripted
gw client add acme --workspace-id ws_demo
bash ~/.greenware/app/examples/client/standards.sh acme
bash ~/.greenware/app/examples/client/decisions.sh acme
gw client suppression acme customers --csv ~/.greenware/app/examples/csv/suppression-customers.csv --yes
gw client gold acme closed_won --csv ~/.greenware/app/examples/csv/gold-closed-won.csv
```

Holdouts and suppression lists are client data in a real factory. Its `.gitignore` keeps `clients/*/gold/` and `clients/*/suppression/` out of git.
