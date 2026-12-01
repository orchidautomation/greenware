# Greenware

Greenware is an open-source, local-first factory that takes a GTM engineer's raw idea ("lookalikes off last 45 days of closed-won, routed to AEs") to a verified, documented **Clay Workflow**. Agents decompose the idea, ask only blocking questions, research, write a spec and a pass/fail contract, plan the graph and cost, wait for human approval (Gate A), build through the official `clay` CLI, verify independently, wait for approval (Gate B), publish and document. Herdr is the flagship runtime and UI; the engine also runs headless.

## Routing

- Check commands, risk paths, shared files and Linear routing: `agent.yaml`. Plans for larger changes go in `.agent-artifacts/plan.md` (gitignored).
- Maintainers' agents: when the Orchid Relay skills are installed (`orchid-work`, `orchid-linear`, `orchid-pr`, `orchid-review`, `orchid-history`), load the matching one first and follow it without being asked. Every task follows `orchid-work`: a Linear issue (team and project in `agent.yaml`), a plan published on it, then the build; PRs follow `orchid-pr` and link the issue key.
- Everyone else: the Orchid skills and Linear are optional. If they aren't installed, skip that bullet; this file and `agent.yaml` are all you need, and nothing here assumes Linear access.

## Working here

- Default branch: `main`. Work on feature branches; open PRs. Maintainers merge.
- Install and checks: the `quality` commands in `agent.yaml` (`bun install`, `bun test`, `bun run check`).
- Run locally: `bun src/cli/main.ts --help` (the `gw` CLI). Twin mode needs no Clay account: `GW_RUNNER=scripted GW_CLAY=twin`.

## Architecture (keep these boundaries)

- `src/core/`: the engine. File-based: a play is a folder (`state.json`, `events.jsonl`, artifacts). The engine owns stage transitions, validation and gates. Views (CLI, Herdr plugin, board) read and write play files through `src/core/*` functions, never by re-implementing rules.
- `src/runner/`: how a stage's agent runs (`headless` = `claude -p`, `herdr` = interactive pane, `scripted` = fixtures for tests). Runners produce artifact files; they never decide transitions.
- `src/clay/`: `clayx`, the only path to the `clay` CLI. Classifies commands, enforces per-stage permissions, asserts the client's workspace, writes the ledger, replays twin fixtures. Agents call it as `gw clay …`; raw `clay` is denied.
- `src/herdr/`: the only module that talks to Herdr (CLI via `HERDR_BIN_PATH`).
- `prompts/stages/*.md`: stage prompts. `blueprints/<id>/`: blueprint definitions. `knowledge/synthesis/`: reference files agents read.
- Schemas live in `src/core/schemas.ts` (zod). Change a schema there and its fixtures together.

## Conventions

- TypeScript strict, Bun runtime, `bun test`. Test through public module functions; fake only external processes (`claude`, `clay`, `herdr`).
- Artifact validation is deterministic code (`src/core/validate.ts`), never an LLM judgment.
- Never add a fallback that hides a failed stage: an invalid artifact makes the stage `flawed` (one retry with the validation errors), then `manual`.

## Documentation

A change that adds or changes something a person sees or runs (a command, a flag, an output, a config key, a gate rule, a Herdr feature) isn't done until it's documented where people look for it, in the same PR:

- `docs/reference/cli.mdx` for every command and flag (`test/cli-docs.test.ts` checks the help text matches).
- The guide where someone would go to use it (`docs/guides/*`: running plays, onboarding, Herdr, the agency playbook), with a real example of what it prints. A reference entry alone is not enough.
- `docs/concepts.mdx` for a new idea, `docs/reference/troubleshooting.mdx` for each new error or warning a person can hit, and any cookbook page whose commands, figures or output the change makes wrong.
- The Claude Code skills in `claude-plugin/skills/` when agents should use it.

Link pages by their slug (`/cookbook/headless-cron-and-ci`, no numeric prefix); in `.mdx`, put any `<placeholder>` in backticks. Validate the site before pushing: `cd docs-site && bun install && bun run validate` (CI's `build` job runs it).

## Privacy

- Never commit secrets, `.env` files, client data, Clay credentials (`clients/*/.clay/`) or session files.
- Bulk third-party corpora and `knowledge/private/` are gitignored; regenerate with `scripts/ingest/`.
- Local scratch goes in `.agent-artifacts/` (gitignored).

## Deploy

No deploys. Releases (GitHub releases, the Herdr and Claude Code plugins) are cut by maintainers.
