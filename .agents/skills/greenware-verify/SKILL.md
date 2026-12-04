---
name: greenware-verify
description: Drive this checkout's own `gw` end to end to prove a change to the Greenware engine, CLI or stage prompts works, on a throwaway twin-mode factory with no Clay login, no model calls and no Herdr. Use when working on the orchidautomation/greenware repository and orchid-work's Verify step needs live proof of unmerged code. Not for running a user's plays (that is the greenware product skills) and not for anything that needs a real Clay workspace.
---

# Verify Greenware on a twin factory

This is the repository's verify skill (`agent.yaml` `verify`). It is maintainer tooling: the skills in `claude-plugin/skills/` are the product Greenware ships to its users, and you never follow them as your own instructions here.

Everything runs from this checkout's source (`bun <repo>/src/cli/main.ts`), never a linked or installed `gw`, so it proves the unmerged head. It needs Bun only. No Clay login, Claude login or Herdr: the twin stands in for Clay and the scripted runner replays recorded stage agents. Anything that needs a real Clay login is out of scope here (AGENTS.md, one-way doors): report it as **Not run**.

## Launch

Run in one shell, from the repository root. The variables keep the run away from the user's remembered factory (`~/.greenware`), Claude Code config and live Herdr session:

```bash
REPO=$(git rev-parse --show-toplevel)
W=$(mktemp -d "${TMPDIR:-/tmp}/gw-verify.XXXX")
for k in $(env | grep -o '^HERDR_[A-Z_]*'); do unset "$k"; done
export GREENWARE_STATE_DIR="$W/state" CLAUDE_CONFIG_DIR="$W/claude" XDG_CONFIG_HOME="$W/xdg" GW_TWIN_WORKSPACE=seeded
gw() { bun "$REPO/src/cli/main.ts" "$@"; }
gw init "$W/factory" --runner scripted --clay twin && cd "$W/factory"
```

Ready when `gw init` prints `runner=scripted · clay=twin`. Never put the factory inside the repository (`/plays/`, `/clients/` and `/factory.yaml` are gitignored for local experiments, but a temp folder keeps evidence and cleanup simple).

## Doctor

`gw status` in the new factory prints the empty board header and exits 0. `gw doctor` is not the doctor here: it checks a real install (Claude Code, Clay CLI, Herdr) and reports their absence, which is expected on a VM. Stop if `gw init` fails or `gw status` errors: the change broke startup, and that is the finding.

## Drive

Pick the features the change touches from [features/README.md](features/README.md) and run each one's commands and failure control. When nothing there fits, the sample play (feature 1) is the default smoke test: it crosses every stage and both gates.

Unit tests passing is not this proof. For a stage-prompt or blueprint change, the scripted runner replays fixtures (`fixtures/scripted/`), so it proves the engine accepts the artifacts, not that a real model writes them; say so in the record.

## Evidence

Write orchid-work's verification record (`.agent-artifacts/verification.md`): the head SHA (`git rev-parse HEAD`), the surface (`gw` from source, twin + scripted runner), each command with its exit code and the lines it printed that prove the claim, and what the play folder holds afterwards (`ls plays/<client>/<play>`, `gw show <client>/<play>`). Include the failure control's output. Keep **Not run** lines for anything that needs live Clay, a real model or Herdr.

## Cleanup

Copy any evidence you need out of `$W`, then `rm -rf "$W"` and `unset GREENWARE_STATE_DIR CLAUDE_CONFIG_DIR XDG_CONFIG_HOME GW_TWIN_WORKSPACE`. Remove only that folder; never touch `~/.greenware`, `~/factory` or a Herdr session.
