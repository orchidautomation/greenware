<img src="assets/icon.svg" width="64" height="64" alt="">

# Greenware

**From raw idea to verified Clay workflow.**

Greenware is an open-source, local-first factory for GTM engineers. You drop in a raw ask the way a client said it on a call. Agents take it the rest of the way, the way a software factory works, except the output is a **Clay Workflow** instead of code.

```bash
gw idea acme 'lookalikes off last 45 days of closed-won, routed to AEs in Salesforce'
```

```
Decompose → Clarify → Research → Spec + Contract → Plan
   ◆ Gate A: you approve the spec, the pass/fail contract and the plan
Build (official clay CLI) → Verify (an independent agent, on real records and holdouts) → Audit
   ◆ Gate B: you approve going live for one exact snapshot
Publish (never launches sequences) → Document
```

You make the decisions: answers to the few questions that block the plan, and the two approvals. Everything else is the agents' job.

If the ask is for a **saved segment**, the factory checks the proposed filter's count against its contract and waits for your approval to save it. For a **reusable workflow function**, it builds and tests a draft group, then waits for your approval to publish just that group as a function. Both routes use the client's standards without requiring a full workflow plan.

**Docs: [docs.greenware.sh](https://docs.greenware.sh)**

## Why

- **Asks only what blocks the plan.** Every question that changes the plan, plus at most 5 smaller ones, each with a recommended default you can accept with one key. Gate A shows every answer it assumed.
- **Agents propose, the engine verifies.** Deterministic code checks every stage's output, never an LLM.
- **The verifier is independent.** It never sees the builder's reasoning, and only it can read your holdout data. Failures go back to Build with a fix list.
- **Safe by construction.** Every Clay call goes through `clayx`: permissions per stage, scoped workflow writes, one client per login per workspace, a per-play credit limit over data and action credits (tests can go over by one run), a ledger of every call, and publish only with Gate B approval of the current snapshot.
- **Herdr-native.** Each play is a tab and each stage a live Claude Code pane you can watch or take over.
- **Twin mode.** A stateful twin of the Clay Workflows CLI runs the whole pipeline with no Clay account and no credits.

## Start in 60 seconds

```bash
curl -fsSL greenware.sh | sh
```

Then open Claude Code and say **"set up Greenware"**, or run `gw start` in a terminal. Setup shows you a one-minute demo of a full play on a simulated Clay (no account, no cost), then sets up your factory folder, your first client and your first play.

Just the demo:

```bash
gw demo
```

No Clay account yet? After the demo, walk the same play yourself on a twin factory, one command at a time: [step by step in twin mode](https://docs.greenware.sh/install#step-by-step-in-twin-mode). `gw start` is for real Clay workspaces and asks you to sign in.

You need macOS or Linux and [Claude Code](https://code.claude.com) signed in. Real workspaces need a Clay account. [Herdr](https://herdr.dev) is optional.

> Status: early. Everything runs end to end on the twin, and with real Claude Code agents in Herdr. Live Clay builds need a signed-in Clay CLI that matches the exact version in [the command catalog](src/clay/commands.json). `gw doctor` checks the version and offers `--fix`.

## Read more

| | |
| --- | --- |
| [Install and first run](https://docs.greenware.sh/install) | The installer, `gw start`, the demo, twin mode step by step |
| [Concepts](https://docs.greenware.sh/concepts) | Factory, client, play, stages, gates, contract, clayx, twin, runners, the maestro |
| [Onboarding a client](https://docs.greenware.sh/guides/onboarding) | Clay login, research, standards, decisions, holdouts |
| [Running plays](https://docs.greenware.sh/guides/running-plays) | Questions, both gates, accept, reopen, retry, the board |
| [Herdr](https://docs.greenware.sh/guides/herdr) and [Claude Code](https://docs.greenware.sh/guides/claude-code) | The two ways to drive it |
| [CLI](https://docs.greenware.sh/reference/cli) and [configuration](https://docs.greenware.sh/reference/configuration) | Every command, flag and `factory.yaml` key |
| [Security model](https://docs.greenware.sh/reference/security) | What agents can and can't touch |
| [Troubleshooting](https://docs.greenware.sh/reference/troubleshooting) | Fixes for problems people have hit |
| [Cookbook](https://docs.greenware.sh/cookbook) | 13 advanced recipes: plays, holdouts, agencies, cron and CI, Herdr, model tuning; assets in [examples/](examples/) |

The docs are also here in the repo under [docs/](docs/), and the site serves `llms.txt` and an MCP server at `/mcp` for coding agents.

## Develop

```bash
git clone https://github.com/orchidautomation/greenware greenware && cd greenware && bun install
bun link              # puts `gw` on your PATH (~/.bun/bin)
bun run check         # typecheck + every test (over three hours)
bun run check:changed # typecheck + only the tests your change reaches
```

Agents working on this repository start at [AGENTS.md](AGENTS.md); CI and merges are in [MAINTAINING.md](MAINTAINING.md).

The docs site is [Blume](https://useblume.dev) in [docs-site/](docs-site/), reading [docs/](docs/): `cd docs-site && bun install && bun run dev`.

## License

MIT
