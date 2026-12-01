---
title: Herdr power use
description: Run the factory as a live terminal workspace. Clients as Herdr workspaces, plays as tabs, every stage a Claude Code pane you can watch or steer, a maestro to talk to, and keys for ideas, questions, gates and the board.
---

**Verification:** walked end to end in an isolated, named Herdr session with a twin factory: setup, keys, a play's tab from idea to Gate A, the inbox and gates popups, and two factories. Not run: real Claude Code stage panes and the phone plugins (details at the bottom).

In Herdr, the factory stops being a list of commands and becomes a place. Every client is a workspace, every play a tab, and every stage a live Claude Code pane. Plays that need you turn up in Herdr's Agents sidebar as **blocked**, with the reason.

## Set it up once

```bash
herdr                                 # start Herdr
cd ~/factory && gw herdr setup        # links the plugin, points its popups at this factory, installs the Factory view, sets runner: herdr
herdr server reload-config            # only if you just added the keys setup printed: a running Herdr reads config.toml at start or reload
gw doctor --fix                       # trusts the factory folder in Claude Code, so stage panes don't stop at the trust prompt
gw herdr doctor                       # what Greenware sees: binary, session, which factory the popups open, plugin, each play's tab and viewer
```

You need a factory with a client first (`gw start`). `gw herdr setup` switches `factory.yaml` to `runner: herdr`. If your Herdr config has no Greenware keys, it prints the snippet to add; if one is taken, it names what holds it. The installer adds the keys when Herdr was installed first. The snippet is also in [`examples/herdr/keys.toml`](https://github.com/orchidautomation/greenware/blob/main/examples/herdr/keys.toml). Key conflicts, folder trust and running two factories are in [the Herdr guide](/guides/herdr).

## The layout

| Greenware | Herdr |
|---|---|
| Client | A workspace named `gw:<client>`. Its first tab, `board`, is the client's board (`gw board --client <client>`) |
| Play | A tab named after the play id |
| Maestro | The tab's left pane: a Claude Code session you talk to about this play |
| Viewer | Top right: renders the play, reports its state to Herdr, and **drives the engine** (`gw watch <play> --drive`) |
| Working | A live Claude Code pane under the viewer, open only while its stage runs (a failed stage's pane stays, titled `stopped`, until you retry or move on) |

The viewer is the play's driver. Close it and the play stops advancing. `gw herdr open <client>/<play>` brings the tab back, and the plugin's **Greenware: reopen every active play** action reopens all of them. When Herdr starts, the plugin's startup hook restores every active play's tab by itself.

## Keys

| Key | Action | Opens |
|---|---|---|
| `prefix+i` | Greenware: new idea | A popup to type the raw ask; it picks the client from where you are, or asks |
| `prefix+u` | Greenware: answer questions | The inbox popup: in a play's tab that play's questions, in a client's workspace that client's, elsewhere every play's; default one key away |
| `prefix+y` | Greenware: review gates | The gates popup: what's waiting at A and B (in a play's tab, that play's review directly), with the plan or verification summary |
| `prefix+m` | Greenware: board | In a client's workspace its board tab; elsewhere the factory board in a tab, refreshing every 2 seconds |

Gates sit on `y` because `prefix+g` is Herdr's goto, and the inbox on `u` because `prefix+a` is herdr-projects' popup. The gates popup shows the same cost and credit-ceiling warning as the board before you approve, and asks for gold data (or a reason to waive it) when a holdout check needs it. Onboarding a client from its domain is a plugin action too (**Greenware: onboard a client from its domain**). It has no key by default.

## Working with the maestro

The maestro is the fastest way through a play. Ask it "where is this?", "what are you asking me?", "summarize Gate A". It:

- shows you how the agent read your idea first, and records your correction if you have one (`gw answer <play> reading "…"`);
- asks the questions one at a time with the default as its recommendation, and records only what you say;
- summarizes each gate: what gets built, the cost, the risks, any rulings the planner needs;
- explains failures from `gw logs` and the play folder.

What it can and can't do on its own is fixed in code. It runs `gw show`, `gw questions`, `gw status`, `gw logs` and `gw answer` without asking. `gw approve`, `reject`, `reopen`, `accept`, `retry` and `stop` always stop at Claude Code's permission prompt for you. The maestro never decides a gate.

Turn it off per factory with `herdr.maestro: false` in `factory.yaml` if you'd rather drive with popups and keys.

## Steering a stage

A stage pane is a real Claude Code session with the stage's prompt and permissions. Watch it work, or type into it to steer: "use the existing `t_suppress` function instead of a new suppression node", "the contacts action is `find-people-v2`, check its schema". The engine still validates whatever the stage writes. Steering can't get an invalid artifact past the validator, or a Clay call past `clayx`'s permissions.

Each stage reads a snapshot of its context from `.greenware/context/` inside the play folder, so it never asks for extra folder access. The snapshot never includes holdouts or Clay logins.

## A power-user morning

1. Herdr starts, and every active play's tab comes back.
2. The Agents sidebar shows three plays **blocked**: two with questions, one at Gate A.
3. `prefix+u`: answer the questions in the inbox, accepting defaults where they're right. Those plays start running at once.
4. `prefix+y`: open Gate A. Read the cost and the contract, and approve with a ruling the planner asked for.
5. `prefix+i`: drop in the ask from your 9:30 call. A new tab opens, and its Decompose pane starts.
6. While Build runs on one play, switch to its stage pane and tell it which existing function to reuse.

Through Herdr's phone and Telegram plugins, blocked plays reach your phone as well.

## Factory settings for Herdr

```yaml
runner: herdr
herdr:
  session: ""              # a named Herdr session; empty means the default (or HERDR_SESSION)
  stageTimeoutMs: 2700000  # 45 minutes before the runner gives up on a stage pane
  maestro: true
```

Herdr by day, headless by night: `GW_RUNNER=headless` overrides `runner:` for one command, so cron can drive the same factory (see [Headless in cron and CI](09-headless-cron-and-ci.md)). Don't drive the same play from both at once. A play has one viewer, and the cron script skips while its own last run holds the lock, but it can't see a Herdr viewer.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| A stage pane sits at Claude Code's trust prompt | The factory folder isn't trusted | `gw doctor --fix`, or trust the folder once in the pane |
| `gw idea` says Herdr isn't running | runner is herdr and no Herdr server | Start `herdr`; the play waits in its own tab |
| A play stopped moving after you closed panes | You closed its viewer, the driver | `gw herdr open <play>` |
| `plugin: not linked (run gw herdr setup)` in `gw herdr doctor` | The plugin isn't linked to this factory | `gw herdr setup` from the factory folder |
| Keys do nothing | No keys in your Herdr config, or Herdr hasn't reloaded it | Add `examples/herdr/keys.toml`, then `herdr server reload-config` |
| One Greenware key does nothing | Another binding holds that key, and Herdr keeps the first | `gw herdr setup` names it; give the Greenware binding a free key, then `herdr server reload-config` |
| The inbox or gates popup says nothing is waiting while a tab shows questions or a gate | The popups open another factory: the last one `gw herdr setup` ran in | `gw herdr doctor` shows which; `gw herdr setup` in the factory you want |
| `gw doctor --fix` says Claude Code hasn't run yet | No `~/.claude.json` to record trust in | Run `claude` once, then `gw doctor --fix` |

## Verification

**Walked** on 2026-11-30 (ORCHID-262), Greenware 0.12.0 and Herdr 0.9.1, in a scratch HOME with isolated named Herdr sessions, a twin factory (`GW_CLAY=twin`) and the scripted runner in the viewer. `gw herdr setup` linked the plugin, recorded the factory, installed the Factory view and printed the keys; a deliberate `prefix+m` conflict was named by setup, `herdr config check` and `gw doctor`, and cleared after a rebind and `herdr server reload-config`. `gw idea` opened `gw:acme` with the client board tab and the play's tab (viewer and maestro); the play showed **blocked** in the Agents sidebar with its questions. The inbox popup answered them with defaults, the viewer drove the play to Gate A, and the gates popup showed the review and asked for gold data on approve. A second factory's `gw herdr setup` moved the popups to it (they then reported nothing waiting while the first factory's play sat at Gate A); a second session started with `GW_HOME` opened the second factory while the first session kept the recorded one. Popups were run through the plugin's launcher in a terminal, as a key press runs them.

**Not run:** real Claude Code stage panes (the scripted runner wrote the artifacts), the maestro conversation, steering a stage, the idea popup creating a play from inside Herdr, and the phone and Telegram plugins.
