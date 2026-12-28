---
title: One factory, many clients
description: An agency setup. One factory folder, one isolated Clay login and pinned workspace per client, per-client standards and decisions, and shared playbooks. When to split into several factories instead.
---

An agency's risk isn't a bad workflow. It's a good workflow built in the wrong client's workspace. Greenware is built so that can't happen quietly: one client, one Clay login, one pinned workspace, asserted on every Clay call.

## The shape

```text
~/factory/
  factory.yaml                 # one set of knobs for every client (models, budgets, Herdr)
  blueprints/
    lookalikes/blueprint.md    # your agency's own blueprints, shared by every client
  clients/
    kestrel/                   # Kestrel HR
      client.yaml              # id, name, domain, pinned workspace
      .clay/                   # Kestrel's own Clay login (gitignored)
      CLAUDE.md                # company, ICP, personas, systems: yours to edit
      standards.json / .md     # always-on rules, versioned
      decisions.jsonl / .md    # decisions in force, latest per key wins
      functions.md             # which of Kestrel's Clay functions to reuse
      workspace.json           # audiences, record counts, field ids
      resources.json           # everything Greenware created in Kestrel's workspace
      gold/  suppression/  reps/   # holdouts, do-not-reach lists and sales reps (gitignored)
    orbitly/
      …
  plays/
    kestrel/inbound-01/        # one folder per play: state, events, artifacts, approvals
    orbitly/lookalikes-01/
```

What's shared: the tool itself (stage prompts, the 16 shipped blueprints, the practitioner knowledge, the Clay twin), `factory.yaml`, and your agency's own blueprints in `blueprints/<id>/`, which every client's plays can match. What's per client: everything under `clients/<id>/`, and every play. Precedent is per client too: what a play verified about the client itself (not a choice only that play made), and the answers the person marked standing, become precedent for that client's next plays when Gate B is approved, not another client's (`gw client precedent <client>` lists and forgets it).

## Onboarding a client

```bash
gw client add kestrel --name 'Kestrel HR' --domain kestrel-hr.example
gw client login kestrel           # opens Clay sign-in in this client's own login, then pins its workspace
gw client research kestrel        # reads the workspace (read-only) and researches the company
gw client status kestrel          # what's left
gw client sheet kestrel           # one page to read; it ends with the command that approves it
```

Each client's Clay login lives in `clients/<id>/.clay/` by default (the CLI's `CLAY_CONFIG_HOME`). You don't need `--clay-config-home` unless you keep logins elsewhere. The default folder is gitignored, and a path outside the factory is outside its git repo anyway.

**Pinning is checked.** If a client's login is signed in to several workspaces, `gw client login` lists them and you choose one (`--workspace <id>` when there's no terminal to ask). If the pinned workspace's name doesn't look like the client's (a personal workspace, say), it asks before pinning: "Every play for kestrel would read and build there." Only a person at a terminal can say yes (`--yes` is refused without one). `gw client pin`, `gw client research` and `gw idea` refuse the same workspace until you have. The confirmation is kept in `client.yaml`, so it's asked once.

**Unpinned clients can't start plays.** A play would stop at Build, so `gw idea` refuses up front:

```text
$ gw idea kestrel 'route inbound demo requests to the right AE' --id inbound-01 --no-run
gw: Client kestrel has no Clay workspace pinned, so a play would stop at Build. Run gw client login kestrel (checklist: gw client status kestrel)
```

**One workspace belongs to one client.** Greenware refuses to pin a workspace another client already has, so two clients can never share one by mistake.

### Practice it on simulated Clay

The same setup with two made-up clients, no Clay account and no cost. `--runner scripted --clay twin` is what keeps this factory simulated:

<!-- walkthrough: two-clients -->

```bash
gw init ~/agency-practice --runner scripted --clay twin
cd ~/agency-practice
gw client add kestrel --name 'Kestrel HR' --domain kestrel-hr.example
gw client login kestrel                 # simulated: pins a workspace without a sign-in
gw client research kestrel
```

That ends with kestrel's page. In a terminal it stops at each screenful: press Enter until you are back at the prompt. Then paste the rest. Its second line says who Kestrel sells to: gw couldn't read that in the simulated workspace, so it asks instead of taking research's guess.

<!-- walkthrough: two-clients-rest -->

```bash
gw client standards kestrel --accept
gw client standard kestrel icp.company.default --rule 'HR teams at companies with 200-2,000 employees'
gw client add orbitly --name 'Orbitly' --domain orbitly.example
gw client login orbitly
gw client list
```

`gw client list` shows each client with its own workspace:

```text
2 clients: 1 ready for plays, 1 still onboarding

CLIENT   NAME                             CLAY WORKSPACE               STATUS      PLAYS
kestrel  Kestrel HR (kestrel-hr.example)  Kestrel HR (twin) · ws_demo  ready       none
orbitly  Orbitly (orbitly.example)        Orbitly (twin) · ws_demo2    onboarding  none
```

If this is your first factory, `gw` now uses it from every folder. Once you make your real one, run `gw init ~/factory --remember` so `gw` uses that instead.

## Working across clients

```bash
gw client list                    # every client and its pinned workspace
gw status                         # every play, every client
gw status kestrel                 # one client's board
gw board                          # full-screen, all plays
gw board --client kestrel         # full-screen, one client: its plays, what needs you, onboarding gaps
```

Inside a play's stages, `gw clay …` already knows the client (stages run with the play's client). From your own terminal, name the client with `--client` (or set `GW_CLIENT`). With more than one client and neither set, `gw clay` refuses to guess and lists the client ids (`client_ambiguous`):

```bash
gw clay --client orbitly audiences list --entity-type companies
GW_CLIENT=orbitly gw clay audiences list --entity-type companies     # the same
```

In Herdr every client is its own workspace, `gw:<client>`, whose first tab, `board`, runs that client's board (`gw board --client <client>`), so switching clients is switching workspaces.

## Per-client rules that matter most for agencies

Record these as decisions so no play has to ask:

```bash
gw client decide kestrel alerts.slack.connection '<connection id>, Kestrel'\''s own Slack tenant (checked)'
gw client decide kestrel outreach.sequencer 'none: AE rep tasks only'
gw client decide kestrel budget.credits '2,000 credits per month across factory plays'
```

Check the Slack tenant before you record it: a connection in the client's workspace can sit on the agency's Slack, not the client's. `gw clay --client kestrel app-accounts list --filter type=slack` shows what's connected.

Write `CLAUDE.md`'s "Existing work in this workspace" section for every client: the workflows agents must not touch, and the naming conventions. Greenware only edits what it created (`resources.json`), always named `[GREENWARE] …`, but the planner still needs to know what's already there.

## One factory or several?

`factory.yaml` is per factory, so every client in one factory shares one credit ceiling per play (`maxCreditsPerPlay`), one set of models and effort, one clarify budget and one Herdr session. Split into several factories when clients need different values for those, or when different people should see different clients (a factory is one git repo).

```bash
gw init ~/factories/enterprise
cp ~/.greenware/app/examples/factory/careful.yaml ~/factories/enterprise/factory.yaml
gw init ~/factories/smb
cp ~/.greenware/app/examples/factory/cheap.yaml ~/factories/smb/factory.yaml
GW_HOME=~/factories/smb gw status # GW_HOME picks the factory for one command
```

**Both of these are live factories:** real agents on real Clay workspaces, as any `gw init` without `--clay twin` makes. Creating one spends nothing. Agents run, and Clay is read or changed, only once you add a client, sign it in and start something.

Without `GW_HOME`, `gw` uses the factory folder you're in, then the one it remembers. It remembers the first factory you made, and a later `gw init` doesn't change that. To switch, run `gw init <folder> --remember`.

A starting `factory.yaml` for an agency is in `~/.greenware/app/examples/factory/agency.yaml` ([see it on GitHub](https://github.com/orchidautomation/greenware/blob/main/examples/factory/agency.yaml)). It runs plays in Herdr on live Clay.

## Git for an agency factory

Keep the factory in its own private repo. `gw init` writes a `.gitignore` that keeps out Clay logins, holdouts, suppression lists, ledgers, data files and test rows, the engine's signing secret and per-stage context copies. Commit the rest: your blueprints, client context, standards, decisions and every play's artifacts and approvals. Together they're your audit trail when a client asks "what did we approve, and why?". [Your factory in git](/guides/factory-in-git) lists exactly what to commit and how a teammate joins.

## Your best plays, shared across clients

When a play works for one client, make it the starting point for every client: keep it as a factory blueprint (`blueprints/<id>/blueprint.md`), see which clients used which version with `gw blueprint show <id>`, and turn a play that passed Gate B into the blueprint's next version with `gw blueprint promote <client>/<play>`. The [Agency playbook](/guides/agency-playbook) walks the whole lifecycle and what stays per client.

## Failure modes

| What you see | What it means | What to do |
|---|---|---|
| `Not pinned: … may not be <client>'s workspace` | The login's workspace name doesn't match the client | Sign the client in to its own workspace; if it really is theirs, run `gw client login <id>` in your terminal and answer yes |
| `… is signed in to 3 workspaces … Choose one` | A shared Clay login | `gw client login <id> --workspace <id>`, or better, a login per client |
| A play for one client reads another client's data | It can't. Every Clay call asserts the pinned workspace | If you see a workspace error mid-play, someone changed the login. Re-pin with `gw client pin <id>` |
| Two clients need different budgets | `maxCreditsPerPlay` is per factory | Two factories |
| `Clay workspace … is already pinned to client …` | Two clients were given the same workspace id | Add the client without `--workspace-id`, then `gw client login <id>` to sign it in to its own |
| `gw clay` refuses with `client_ambiguous` | Several clients, and no `--client` or `GW_CLIENT` | `gw clay --client <id> …` |
