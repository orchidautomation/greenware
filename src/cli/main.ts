#!/usr/bin/env bun
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { clayx } from "../clay/clayx.ts";
import { advance, resetForRetry, stopPlay } from "../core/engine.ts";
import { addClient, type Factory, FactoryError, findFactoryRoot, initFactory, listClients, loadClient, loadFactory, rememberedFactory, rememberFactory } from "../core/factory.ts";
import { decideGate, hasPendingRulings, isGateApproved, pendingRulings } from "../core/gates.ts";
import { onboardClient, pinWorkspace } from "../core/onboard.ts";
import { stageDef } from "../core/pipeline.ts";
import { createPlay, listPlays, loadPlay, loadReading, parseRef, type PlayRef, playDir, readEvents, readingLines, refString, setStatus } from "../core/play.ts";
import { acceptAllDefaults, answerQuestion, correctReading, loadQuestions, openQuestions } from "../core/questions.ts";
import type { FactoryConfig, PlayState, StageId } from "../core/schemas.ts";
import { AGENT_STAGES, ClientConfig, PlayState as PlayStateSchema, STAGES } from "../core/schemas.ts";
import { herdrCommand, openPlay, usingHerdr } from "../herdr/commands.ts";
import { runWatch } from "../herdr/watch.ts";
import { VERSION } from "../version.ts";
import { type Parsed, parseCommand, subcommands, UsageError } from "./args.ts";
import { renderBoard } from "./board.ts";
import { clientLogin, researchClient, runShortlist } from "./client-setup.ts";
import { closest, commandHelp, commandNames, suggestCommand } from "./help.ts";
import { finishUpdateNotice, startUpdateNotice } from "./update-check.ts";

const HELP = `gw ${VERSION}: Greenware, from raw idea to verified Clay workflow

Usage:
  gw doctor [--fix]                 check bun, Claude Code, the Clay CLI and logins, Herdr, the factory (--fix installs the Clay CLI)
  gw update [vX.Y.Z]                update this gw: the newest release, or a clean checkout to origin/main (alias: gw upgrade)
  gw update --check [--json]        is a newer release out? (installs nothing; same as gw version --check)
  gw upgrade [vX.Y.Z]               same as gw update
  gw version [--check] [--json]     this gw's version and which copy it is; --check also asks GitHub for the newest release
  gw --version|-V                   just the version number
  gw help <command>                 just that command's usage (also: gw <command> --help)
  gw start                          guided setup: tools, a demo, your factory, your first client and play
  gw demo                           a full play on a simulated Clay (no account, no cost, about a minute)
  gw init [folder] [--runner headless|herdr|scripted] [--clay live|twin] [--remember]
                                    gw remembers it (uses it from any folder) unless another factory is remembered
                                    already; --remember replaces that one (gw init <existing> --remember just switches)
  gw client add <id> [--name <name>] [--domain <company.com>] [--workspace-id <id>] [--clay-config-home <path>]
  gw client research <id> [--domain <company.com>] [--model <m>] [--skip-functions]
                                    onboard: read the workspace (read-only) and research the company,
                                    then write CLAUDE.md (or CLAUDE.proposed.md) and research/brief.md
  gw client login <id> [--workspace <id>] [--yes]
                                    sign the client in to its Clay workspace and pin it (--workspace picks one of
                                    several signed in; --yes pins one whose name doesn't look like the client's)
  gw client pin <id>                pin the workspace the client's Clay login resolves to
  gw client functions <id> [--model <m>] [--force]
                                    shortlist the workspace's Clay functions: which to reuse for
                                    which job, which to avoid (clients/<id>/functions.md)
  gw client status <id>             onboarding checklist: what's done, what's missing, the next command
  gw client refresh <id>            re-read workspace facts (audiences, counts, field ids) into workspace.json
  gw client standard <id> <key> --rule "..." [--impl "..."] [--golden "companies:123=excluded as customer;people:456=…"]
                                    set an always-on client standard (versioned; every plan must map it)
  gw client standards <id> [--accept]   the client's standards; --accept adopts onboarding's proposals
  gw client decide <id> <key> "<value>" [--note "..."]
                                    record a client decision (latest per key wins; agents read decisions.md)
  gw client decisions <id>          the decisions in force
  gw client gold <id> <name> --audience <audience-id> | --csv <file> [--limit <n>] [--keep-contact]
                                    export a saved audience (or, without Audiences, a CRM CSV) into clients/<id>/gold/<name>.jsonl
  gw client suppression <id> [<name> --csv <file> [--column <c>] [--yes]]
                                    save a suppression list (domains or emails) for plays on a plan without Audiences
                                    (holdouts only Verify reads; email and phone fields removed)
  gw client list
  gw idea <client> "<raw idea>" [--id <play-id>] [--no-run]
  gw run [<client>/<play>]          advance every ready play (or one)
  gw status [<client>] [--json] [--watch]
                                    the board (--watch redraws every 2s: terminal only)
  gw show <client>/<play>           state, artifacts, questions, gate
  gw questions <client>/<play>
  gw answer <client>/<play> <Qn> "<answer>" | --defaults [--no-run]
                                    a dash-leading answer goes after --: gw answer <ref> Q2 -- "-5 only"
  gw answer <client>/<play> reading "<what it should be>" [--no-run]
                                    correct how the agent read your idea (while Clarify waits on you)
  gw approve <client>/<play> --gate A|B [--comment "..."] [--no-run]
                                    when the planner asked for rulings (needs-ruling.md) or a requirement is
                                    blocked, --comment "<your rulings>" is required and goes to Build
  gw reject <client>/<play> --gate A|B --comment "what to change" [--approve] [--no-run]
                                    back to Plan (A) or Build (B). --approve (Gate A): your comment is the
                                    ruling and approves the replan, unless the planner raises something new
  gw accept <client>/<play> --comment "..." [--no-run]   accept what Verify or Audit stopped on and continue
                                    (recorded in your name; shown at Gate B)
  gw reopen <client>/<play> --gate A|B --comment "..." [--approve] [--no-run]
                                    void a passed gate from a stopped play: back to Plan (A) or Build (B)
                                    with your rulings as feedback. --approve (Gate A): your ruling approves
                                    the replan, unless the planner raises something new (needs-ruling.md)
  gw retry <client>/<play> [--from <stage>]  re-run a blocked or manual play (fresh budgets; --from build after Gate A),
                                    or resume a stopped one where it was
  gw stop <client>/<play> --comment "why"    take a play off the active board (gw retry resumes it)
  gw logs <client>/<play> [-n 40]
  gw export <client>/<play> [--status completed]
                                    the play's results as deliverables/results.csv (its [GREENWARE] result node, from Clay's run export)
  gw board [--plain]                the board (OpenTUI): plays × stages, inbox, gates, graph, contract, log, cost
  gw watch <client>/<play> [--drive] render one play; --drive also runs its engine (Herdr viewer pane). Terminal only:
                                    an agent or script polls gw show <client>/<play> (or gw status --json)
  gw clay <args...>                 clayx: guarded Clay CLI (stage permissions, workspace check, ledger)
  gw models                         the model and effort each agent runs with, and which factory.yaml key set it

Herdr (runner=herdr): every client is a workspace, every play a tab, every stage a live Claude Code pane.
  gw herdr setup                    check Herdr, link the Greenware plugin, install the Factory view
  gw herdr open <client>/<play>     open (or re-open) a play's tab
  gw herdr inbox|gates|idea|client  the popups behind the plugin's actions (terminal only; elsewhere use
                                    gw answer, gw approve, gw idea)
  gw herdr view                     internal: the plugin's startup hook (installs the Factory view, reopens play tabs)
  gw herdr open-pane <idea|inbox|gates|board|client>
                                    internal: the plugin's actions open their pane with it
  gw herdr doctor                   what Greenware sees in Herdr

Environment: GW_HOME (factory root), GW_RUNNER, GW_CLAY=twin, GW_SCENARIO,
  GW_NO_UPDATE_CHECK=1 (no daily check for a newer release; it's never made in stage agents, pipes or --json).
`;

const RUNNERS = ["headless", "herdr", "scripted"] as const satisfies readonly FactoryConfig["runner"][];
const CLAY_MODES = ["live", "twin"] as const satisfies readonly FactoryConfig["clay"][];

/** A missing argument is a usage error (exit 2) that names the command's help. */
function needFor(command: string) {
  return (v: string | undefined, what: string): string => {
    if (!v) throw new UsageError(`Missing ${what}. See \`gw help ${command}\`.`);
    return v;
  };
}

function gateArg(v: string | undefined): "A" | "B" {
  const g = v?.toUpperCase();
  if (g !== "A" && g !== "B") throw new UsageError(v === undefined ? "Missing --gate A|B" : `--gate must be A or B, got "${v}"`);
  return g;
}

/** `<client>/<play>` from the command line; a malformed ref is a usage error. */
function refArg(text: string): PlayRef {
  try {
    return parseRef(text);
  } catch (e) {
    if (e instanceof FactoryError) throw new UsageError(e.message);
    throw e;
  }
}

/** Load the play first, so a read of a missing play fails ("No play acme/nope") instead of printing nothing. */
function existingPlay(f: Factory, text: string): PlayRef {
  const ref = refArg(text);
  loadPlay(f, ref);
  return ref;
}

const ID_HELP = "lowercase letters, digits and dashes";

function clientIdArg(id: string): string {
  if (!ClientConfig.shape.id.safeParse(id).success) throw new UsageError(`client ids are ${ID_HELP}, e.g. "acme"; got "${id}"`);
  return id;
}

function playIdArg(id: string | undefined): string | undefined {
  if (id !== undefined && !PlayStateSchema.shape.id.safeParse(id).success) throw new UsageError(`play ids are ${ID_HELP}, e.g. "lookalikes-01"; got "${id}"`);
  return id;
}

function stageArg(v: string | undefined): StageId | undefined {
  if (v === undefined) return undefined;
  const s = v.toLowerCase();
  if (!(STAGES as readonly string[]).includes(s)) throw new UsageError(`--from must be a stage: ${AGENT_STAGES.join(", ")}; got "${v}"`);
  return s as StageId;
}

function printPlay(f: Factory, play: PlayState): void {
  console.log(`${refString(play)}  ${stageDef(play.stage).title} · ${play.status}${play.statusMessage ? ` · ${play.statusMessage}` : ""}`);
}

function nextHint(f: Factory, play: PlayState): string | null {
  const ref = refString(play);
  if (play.status === "waiting_human" && play.stage === "plan") return `Save the lists named above with gw client suppression, then: gw run ${ref}`;
  if (play.status === "waiting_human") return `Answer: gw questions ${ref}  →  gw answer ${ref} Q1 "..."  (or --defaults)`;
  if (play.status === "gate") {
    const g = stageDef(play.stage).gate;
    if (g === "A" && hasPendingRulings(pendingRulings(f, play))) {
      return `Rule on ${playDir(f, play)}/needs-ruling.md (or the blocked requirements), then: gw approve ${ref} --gate A --comment "<your rulings>"  ·  or replan: gw reject ${ref} --gate A --comment "<rulings>" --approve`;
    }
    return `Review ${playDir(f, play)}/${g === "A" ? "plan.md" : "verification.md"}, then: gw approve ${ref} --gate ${g}`;
  }
  if (play.status === "manual" || play.status === "blocked") return `See: gw logs ${ref}`;
  if (play.status === "stopped") return `Resume: gw retry ${ref}`;
  return null;
}

async function cmdShow(f: Factory, ref: PlayRef): Promise<void> {
  const play = loadPlay(f, ref);
  printPlay(f, play);
  console.log(`idea: ${play.idea}`);
  console.log(`blueprint: ${play.blueprint ?? "(none yet)"}`);
  console.log(`folder: ${playDir(f, ref)}`);
  const reading = loadReading(f, ref);
  if (reading) console.log(`reading:\n${readingLines(reading).map((l) => `  ${l}`).join("\n")}`);
  const files = ["breakdown.md", "questions.md", "research.md", "spec.md", "contract.json", "plan.md", "workflow.mmd", "build.json", "snapshot.json", "verification.md", "audit.md", "published.json", "deliverables/README.md"];
  console.log(`artifacts: ${files.filter((x) => existsSync(join(playDir(f, ref), x))).join(", ") || "(none)"}`);
  const open = openQuestions(loadQuestions(f, ref));
  if (open.length) console.log(`open questions: ${open.map((q) => q.id).join(", ")}`);
  if (play.stage === "gate_a") {
    console.log(`gate A approved: ${isGateApproved(f, ref, "A")}`);
    const pending = pendingRulings(f, ref);
    if (pending.needsRuling) console.log(`the planner needs your ruling (needs-ruling.md):\n${pending.needsRuling.replace(/^/gm, "  ")}`);
    for (const b of pending.blocked) console.log(`blocked: ${b.key}: ${b.need}${b.recommendation ? ` (recommended: ${b.recommendation})` : ""}`);
  }
  if (play.stage === "gate_b") console.log(`gate B approved: ${isGateApproved(f, ref, "B")}`);
  console.log(`credits: ~${play.spend.estimatedCredits === null ? "?" : Math.round(play.spend.estimatedCredits * 10) / 10}/run estimated · ${Math.round(play.spend.actualCredits * 10) / 10} spent in tests · build loops ${play.buildLoops}`);
  const hint = nextHint(f, play);
  if (hint) console.log(`next: ${hint}`);
}

async function runAndReport(f: Factory, ref: PlayRef): Promise<void> {
  const play = await advance(f, ref, {
    onEvent: (type, data) => {
      if (type === "agent.tool") console.error(`  · ${String(data.name)} ${JSON.stringify(data.input ?? {}).slice(0, 100)}`);
    },
  });
  printPlay(f, play);
  const hint = nextHint(f, play);
  if (hint) console.log(`next: ${hint}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    if (cmd === "help" && rest.length) return printCommandHelp(rest);
    console.log(HELP);
    return 0;
  }
  // `gw <command> --help`; `gw clay --help` is the Clay CLI's own help. Words after `--` are arguments, not flags.
  const options = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (cmd !== "clay" && (options.includes("--help") || options.includes("-h"))) return printCommandHelp([cmd, ...options.filter((a) => !a.startsWith("-"))]);
  if (cmd === "--version" || cmd === "-V") {
    console.log(VERSION);
    return 0;
  }

  // `gw clay` passes args through untouched.
  if (cmd === "clay") {
    const f = loadFactory();
    const playEnv = process.env.GW_PLAY;
    const ref = playEnv ? parseRef(playEnv) : undefined;
    const stageEnv = process.env.GW_STAGE as StageId | undefined;
    const stage = stageEnv && (STAGES as readonly string[]).includes(stageEnv) ? stageEnv : "human";
    const clientId = ref?.client ?? process.env.GW_CLIENT ?? listClients(f)[0];
    if (!clientId) throw new FactoryError("Missing client (set GW_CLIENT). See `gw --help`.");
    const client = loadClient(f, clientId);
    const r = clayx(rest, { factory: f, client, stage, play: ref, mode: f.config.clay });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return r.exitCode;
  }

  // A typo gets a suggestion, not "No factory yet". Every command has a usage line (test/help.test.ts checks).
  if (!commandNames(HELP).includes(cmd)) throw new UsageError(unknownCommand(cmd));
  // Every flag and argument is checked against the command's spec (src/cli/args.ts) before anything runs.
  const p = parseCommand(cmd, rest, (sub) => unknownSubcommand(cmd, sub));
  const need = needFor(p.command);

  if (cmd === "doctor") {
    const { runDoctor, printDoctor } = await import("./doctor.ts");
    if (p.bool("fix")) {
      // The one fix that needs no decision: the Clay CLI (Bun install into ~/.greenware, no sudo).
      const { clayVersion, installClayCli, launcherDir } = await import("./claycli.ts");
      if (!clayVersion()) {
        console.log(`✓ Clay CLI installed → ${installClayCli((l) => console.log(l))}`);
        process.env.PATH = `${launcherDir()}:${process.env.PATH ?? ""}`;
      }
      // Asking for --fix is the consent: trust the factory folder so Herdr stage panes don't stop at the prompt.
      const root = findFactoryRoot();
      const { factoryTrustCheck } = await import("./doctor.ts");
      if (root && factoryTrustCheck(loadFactory(root)).ok === false) {
        const { trustFolder, TrustError } = await import("../runner/claude-trust.ts");
        try {
          const r = trustFolder(root);
          console.log(`✓ Claude Code trusts ${r.dir} (backup: ${r.backup})`);
        } catch (e) {
          if (!(e instanceof TrustError)) throw e;
          console.log(`✗ ${e.message}`);
        }
      }
    }
    const { versionCheckLine, versionReport } = await import("./update-check.ts");
    return printDoctor([...runDoctor(), versionCheckLine(await versionReport())]);
  }
  if (cmd === "start") {
    if (!process.stdin.isTTY) {
      console.log("gw start asks you a few questions, so run it in a terminal. The same steps by hand:");
      console.log("  gw demo · gw init ~/factory · gw client add <id> --domain <company.com> · gw client login <id> · gw client research <id> · gw client standards <id> --accept · gw idea <id> \"<ask>\"");
      return 0;
    }
    const { runStart } = await import("./start.ts");
    return runStart();
  }
  if (cmd === "demo") {
    const { runDemo } = await import("./demo.ts");
    await runDemo();
    console.log("\nReady for the real thing? gw start");
    return 0;
  }
  if (cmd === "update" || cmd === "upgrade" || cmd === "version") {
    const check = await import("./update-check.ts");
    const json = p.bool("json");
    if (cmd === "version" && p.bool("hook")) {
      const out = await check.claudeHookOutput();
      if (out) console.log(out);
      return 0;
    }
    if (p.bool("check")) return check.runVersionCheck(json);
    if (cmd === "version") {
      if (json) console.log(JSON.stringify({ version: VERSION, install: (await import("./update.ts")).installKind() }, null, 2));
      else console.log(check.versionLine());
      return 0;
    }
    const { runUpdate } = await import("./update.ts");
    return runUpdate(p.positional[0]);
  }

  if (cmd === "init") {
    const runner = p.str("runner");
    const clay = p.str("clay");
    if (runner !== undefined && !(RUNNERS as readonly string[]).includes(runner)) throw new UsageError(`--runner must be one of ${RUNNERS.join(", ")}; got "${runner}"`);
    if (clay !== undefined && !(CLAY_MODES as readonly string[]).includes(clay)) throw new UsageError(`--clay must be one of ${CLAY_MODES.join(", ")}; got "${clay}"`);
    const root = resolve(p.positional[0] ?? process.env.GW_HOME ?? process.cwd());
    const remembered = rememberedFactory();
    // `gw init <existing factory> --remember`: switch the remembered factory without re-initializing.
    if (p.bool("remember") && existsSync(join(root, "factory.yaml")) && runner === undefined && clay === undefined) {
      rememberFactory(root);
      console.log(`gw now uses ${root} from any folder${remembered && remembered !== root ? ` (was ${remembered})` : ""}.`);
      return 0;
    }
    mkdirSync(root, { recursive: true });
    const f = initFactory(root, { runner: runner as FactoryConfig["runner"] | undefined, clay: clay as FactoryConfig["clay"] | undefined });
    console.log(`Initialized a Greenware factory in ${f.root} (runner=${f.config.runner}, clay=${f.config.clay})`);
    // Never silently replace the factory a person already works in (a test or a second factory would hijack it).
    if (!remembered || remembered === f.root || p.bool("remember")) {
      rememberFactory(f.root);
      console.log("gw now uses it from any folder.");
    } else {
      console.log(`Your remembered factory stays ${remembered}; use GW_HOME=${f.root} or gw init ${f.root} --remember`);
    }
    console.log("Next: gw client add <id> --domain <company.com>   (or run `gw start` for a guided setup)");
    return 0;
  }

  const f = loadFactory();

  switch (cmd) {
    case "client":
      return clientCommand(f, p, need);
    case "idea": {
      const client = need(p.positional[0], "client");
      const idea = need(p.text() || undefined, "idea text");
      const play = createPlay(f, client, idea, { id: playIdArg(p.str("id")) });
      console.log(`Created ${refString(play)}`);
      if (p.bool("no-run")) return 0;
      if (usingHerdr(f)) {
        const { herdrFor } = await import("../herdr/layout.ts");
        if (!herdrFor(f).available()) {
          console.log("Herdr isn't running. Open Herdr and the play appears in its own tab, ready to go (or run `gw run` once it's up).");
          return 0;
        }
        openPlay(f, play);
        return 0;
      }
      await runAndReport(f, play);
      return 0;
    }
    case "run": {
      if (usingHerdr(f)) {
        // In Herdr each play's viewer pane drives its own engine: make sure every active play has one.
        const active = p.positional[0] ? [loadPlay(f, refArg(p.positional[0]))] : listPlays(f).filter((x) => x.status !== "done" && x.status !== "stopped");
        if (!active.length) console.log("No active plays.");
        for (const x of active) openPlay(f, x);
        return 0;
      }
      const refs = p.positional[0] ? [refArg(p.positional[0])] : listPlays(f).filter((x) => x.status === "ready");
      if (!refs.length) console.log("No ready plays.");
      for (const r of refs) await runAndReport(f, r);
      return 0;
    }
    case "models": {
      const { renderAgentSettings } = await import("../core/agents.ts");
      console.log(renderAgentSettings(f));
      return 0;
    }
    case "status": {
      const client = p.positional[0];
      if (client !== undefined) loadClient(f, client); // `gw status nope` is an unknown client, not an empty board
      if (p.bool("watch")) {
        if (!process.stdout.isTTY) throw new UsageError("status --watch needs a terminal; poll gw status --json instead");
        for (;;) {
          const plays = listPlays(f, client);
          process.stdout.write(`\x1b[H\x1b[2J${plays.length ? renderBoard(plays) : "No plays yet."}\n\n\x1b[2mrefreshing every 2s · ctrl+c to close\x1b[0m\n`);
          await Bun.sleep(2000);
        }
      }
      const plays = listPlays(f, client);
      if (p.bool("json")) console.log(JSON.stringify(plays, null, 2));
      else console.log(plays.length ? renderBoard(plays) : "No plays yet. Try: gw idea <client> \"<raw idea>\"");
      return 0;
    }
    case "show":
      await cmdShow(f, refArg(need(p.positional[0], "play")));
      return 0;
    case "export": {
      const { exportResults } = await import("../core/results.ts");
      const r = exportResults(f, refArg(need(p.positional[0], "play")), { status: p.str("status") });
      console.log(`✓ Results of ${r.workflowId} (node ${r.nodeId}) → ${r.path}`);
      return 0;
    }
    case "questions": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const q = loadQuestions(f, ref);
      if (!q) {
        console.log("No questions yet.");
        return 0;
      }
      const reading = loadReading(f, ref);
      if (reading) {
        console.log(`How the agent read your idea:\n${readingLines(reading).map((l) => `  ${l}`).join("\n")}`);
        console.log(`  wrong? gw answer ${refString(ref)} reading "what it should be"\n`);
      }
      for (const x of q.questions) {
        console.log(`${x.id} [${x.priority}, ${x.status}${x.answeredBy ? ` by ${x.answeredBy}` : ""}] ${x.question}`);
        console.log(`    default: ${x.default}`);
        if (x.answer) console.log(`    answer:  ${x.answer}`);
      }
      return 0;
    }
    case "answer": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      if (p.bool("defaults")) {
        if (p.positional.length > 1) {
          throw new UsageError(`--defaults takes every open question's default, so it takes no question or answer (got ${p.positional.slice(1).map((x) => JSON.stringify(x)).join(" ")}). One question: gw answer ${refString(ref)} ${p.positional[1]} -`);
        }
        acceptAllDefaults(f, ref);
      } else if (p.positional[1]?.toLowerCase() === "reading") correctReading(f, ref, need(p.text() || undefined, "the correction"));
      else {
        const id = need(p.positional[1], "question id (e.g. Q1)").toUpperCase();
        const text = p.text();
        answerQuestion(f, ref, id, text === "-" ? null : need(text || undefined, "answer text (or - for the default)"));
      }
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !p.bool("no-run") && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "approve":
    case "reject": {
      const ref = refArg(need(p.positional[0], "play"));
      decideGate(f, ref, {
        gate: gateArg(p.str("gate")),
        decision: cmd === "approve" ? "approved" : "rejected",
        comment: p.str("comment"),
        approveReplan: cmd === "reject" && p.bool("approve"),
      });
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !p.bool("no-run") && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "accept": {
      const ref = refArg(need(p.positional[0], "play"));
      const { acceptFindings } = await import("../core/engine.ts");
      acceptFindings(f, ref, { comment: need(p.str("comment"), '--comment "<what you accept and why>"') });
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !p.bool("no-run") && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "reopen": {
      const ref = refArg(need(p.positional[0], "play"));
      const { reopenGate } = await import("../core/gates.ts");
      reopenGate(f, ref, { gate: gateArg(p.str("gate")), comment: need(p.str("comment"), '--comment "<rulings>"'), approve: p.bool("approve") });
      const play = loadPlay(f, ref);
      if (!p.bool("no-run") && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "retry": {
      const ref = refArg(need(p.positional[0], "play"));
      const reset = resetForRetry(f, ref, stageArg(p.str("from")));
      if (usingHerdr(f)) openPlay(f, reset);
      else await runAndReport(f, ref);
      return 0;
    }
    case "stop": {
      const ref = refArg(need(p.positional[0], "play"));
      const play = stopPlay(f, ref, { comment: need(p.str("comment"), '--comment "<why>"') });
      printPlay(f, play);
      console.log(`next: ${nextHint(f, play)}`);
      return 0;
    }
    case "board": {
      if (p.bool("plain") || !process.stdout.isTTY) {
        console.log(renderBoard(listPlays(f)));
        return 0;
      }
      const { spawnSync } = await import("node:child_process");
      const { PACKAGE_ROOT } = await import("../core/factory.ts");
      const preload = Bun.resolveSync("@opentui/solid/preload", PACKAGE_ROOT);
      const r = spawnSync(process.execPath, ["--preload", preload, join(PACKAGE_ROOT, "src", "tui", "main.tsx")], {
        stdio: "inherit",
        env: { ...process.env, GW_HOME: f.root },
      });
      return r.status ?? 0;
    }
    case "watch": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const inHerdr = process.env.HERDR_ENV === "1" && Boolean(process.env.HERDR_PANE_ID);
      // It redraws forever: in a pipe it would hang an agent and fill its context with escape codes.
      // A Herdr viewer pane (`gw watch <ref> --drive`) is how Herdr drives a play, so it always runs.
      if (!process.stdout.isTTY && !(inHerdr && p.bool("drive"))) throw new UsageError(`watch needs a terminal; poll gw show ${refString(ref)} (or gw status --json)`);
      const { herdrFor } = await import("../herdr/layout.ts");
      await runWatch(f, ref, {
        drive: p.bool("drive"),
        herdr: inHerdr ? herdrFor(f) : null,
        paneId: process.env.HERDR_PANE_ID,
      });
      return 0;
    }
    case "herdr":
      return herdrCommand(f, p.command.slice("herdr ".length), p.positional);
    case "logs": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const n = p.int("n") ?? 40;
      for (const e of readEvents(f, ref).slice(-n)) {
        console.log(`${e.ts.slice(11, 19)} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(15)} ${JSON.stringify(e.data).slice(0, 160)}`);
      }
      return 0;
    }
    default:
      throw new UsageError(unknownCommand(cmd));
  }
}

async function clientCommand(f: Factory, p: Parsed, need: ReturnType<typeof needFor>): Promise<number> {
  const sub = p.command.slice("client ".length);
  const id = p.positional[0];
  if (sub === "add") {
    const c = addClient(f, {
      id: clientIdArg(need(id, "client id")),
      name: p.str("name"),
      domain: p.str("domain"),
      clayWorkspaceId: p.str("workspace-id") ?? null,
      clayConfigHome: p.str("clay-config-home"),
    });
    console.log(`Added client ${c.id}.`);
    console.log(c.clayWorkspaceId ? `Next: gw client research ${c.id}${c.domain ? "" : " --domain <company.com>"}` : `Next: gw client login ${c.id}   (signs in to its Clay workspace and pins it)`);
    return 0;
  }
  if (sub === "list") {
    const clients = listClients(f);
    if (!clients.length) console.log("No clients yet. Add one: gw client add <id> --domain <company.com>");
    for (const c of clients) {
      const cfg = loadClient(f, c);
      console.log(`${c}\tworkspace=${cfg.clayWorkspaceId ?? "(unpinned)"}`);
    }
    return 0;
  }
  // Every other subcommand acts on an existing client: an unknown id fails here, before anything prints.
  const cid = need(id, "client id");
  loadClient(f, cid);
  if (sub === "pin") {
    const { client, workspace } = pinWorkspace(f, cid);
    console.log(`${client.id} → workspace ${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}`);
    return 0;
  }
  if (sub === "research") {
    await researchClient(f, cid, { domain: p.str("domain"), model: p.str("model"), skipFunctions: p.bool("skip-functions") });
    console.log(`Next: gw client status ${cid}   (accept the proposed standards, then start a play)`);
    return 0;
  }
  if (sub === "login") {
    const { ttyAsker } = await import("./tty.ts");
    const asker = process.stdin.isTTY ? ttyAsker() : undefined;
    try {
      await clientLogin(f, cid, { workspace: p.str("workspace"), yes: p.bool("yes"), ask: asker?.question });
    } finally {
      asker?.close();
    }
    console.log(`Next: gw client research ${cid}`);
    return 0;
  }
  if (sub === "status") {
    const { clientReadiness } = await import("../core/readiness.ts");
    const r = clientReadiness(f, cid);
    const mark = { done: "✓", pending: "~", missing: "✗" } as const;
    for (const i of r.items) {
      console.log(`${mark[i.state]} ${i.title}${i.required ? "" : " (optional)"}: ${i.detail}`);
      if (i.next) console.log(`    next: ${i.next}`);
    }
    console.log(r.ready ? `\n${cid} is ready for plays: gw idea ${cid} "<raw ask>"` : `\n${cid} is not ready yet: finish the ✗/~ items marked required.`);
    return 0;
  }
  if (sub === "refresh") {
    const { audiencesNote, refreshWorkspace } = await import("../core/workspace.ts");
    const w = await refreshWorkspace(f, cid);
    const n = (o: Record<string, unknown[]>) => Object.values(o).reduce((a, x) => a + x.length, 0);
    const note = audiencesNote(w);
    if (note) {
      console.log(`${cid}: ${note} → ${join(f.root, "clients", cid, "workspace.json")}`);
      return 0;
    }
    console.log(
      `${cid}: ${Object.entries(w.recordCounts).map(([k, v]) => `${k} ${v ?? "?"}`).join(", ")}; ${n(w.audiences)} saved audiences; ${n(w.fields)} fields → ${join(f.root, "clients", cid, "workspace.json")}`,
    );
    return 0;
  }
  if (sub === "standard") {
    const { parseGolden, setStandard } = await import("../core/standards.ts");
    const golden = p.list("golden").flatMap((g) => g.split(";")).filter((g) => g.trim()).map(parseGolden);
    const s = setStandard(f, cid, {
      key: need(p.positional[1], "standard key (e.g. customer.definition)"),
      rule: need(p.str("rule"), '--rule "<the rule>"'),
      implementation: p.str("impl"),
      golden: golden.length ? golden : undefined,
    });
    console.log(`${cid}: ${s.key} v${s.version} set. Every plan must map it; Verify runs its ${s.golden.length} golden record(s).`);
    return 0;
  }
  if (sub === "standards") {
    const { acceptProposedStandards, loadStandards } = await import("../core/standards.ts");
    if (p.bool("accept")) {
      const adopted = acceptProposedStandards(f, cid);
      for (const s of adopted) console.log(`${s.key} v${s.version}\t${s.rule}`);
      console.log(`Adopted ${adopted.length} standards. Add golden records with: gw client standard ${cid} <key> --rule "…" --golden "companies:<id>=<expected>"`);
      return 0;
    }
    const all = loadStandards(f, cid);
    if (!all.length) console.log("No standards yet. Add one: gw client standard <id> <key> --rule \"...\" [--impl \"...\"] [--golden \"companies:123=excluded as customer\"]");
    for (const s of all) console.log(`${s.key} v${s.version}\t${s.rule}${s.golden.length ? `\t(${s.golden.length} golden)` : ""}`);
    return 0;
  }
  if (sub === "decide") {
    const { decide } = await import("../core/decisions.ts");
    const d = decide(f, cid, { key: need(p.positional[1], "decision key (e.g. outreach.sequencer)"), value: need(p.text() || undefined, "decision value"), note: p.str("note") });
    console.log(`${cid}: ${d.key} = ${d.value} (${d.by}, ${d.at.slice(0, 10)}). Every stage reads it from decisions.md.`);
    return 0;
  }
  if (sub === "decisions") {
    const { currentDecisions } = await import("../core/decisions.ts");
    const all = currentDecisions(f, cid);
    if (!all.length) console.log("No decisions yet. Record one: gw client decide <id> <key> \"<value>\"");
    for (const d of all) console.log(`${d.key}\t${d.value}${d.note ? `\t(${d.note})` : ""}\t${d.by} ${d.at.slice(0, 10)}`);
    return 0;
  }
  if (sub === "functions") {
    await runShortlist(f, cid, p.str("model"), p.bool("force"));
    return 0;
  }
  if (sub === "gold") {
    const { exportGold, importGoldCsv } = await import("../core/gold.ts");
    const name = need(p.positional[1], "gold name (e.g. closed_won)");
    const limit = p.int("limit");
    const keepContact = p.bool("keep-contact");
    const csv = p.str("csv");
    const r = csv
      ? importGoldCsv(f, cid, name, csv, { limit, keepContact })
      : exportGold(f, cid, name, { audienceId: need(p.str("audience"), "--audience <audience-id> (or --csv <file> when the plan has no Audiences)"), limit, keepContact });
    console.log(`Exported ${r.records}${r.total !== null ? ` of ${r.total}` : ""} ${r.entityType} from "${r.audience}" → ${r.path}`);
    console.log("Only the Verify stage reads gold/. Plays name the holdout they need in their spec.");
    return 0;
  }
  if (sub === "suppression") {
    const { readSuppressionCsv, saveSuppressionList, suppressionLists } = await import("../core/suppression.ts");
    if (!p.positional[1]) {
      const lists = suppressionLists(f, cid);
      console.log(lists.length ? lists.join("\n") : `No suppression lists. Add one: gw client suppression ${cid} <name> --csv <file>`);
      return 0;
    }
    const list = readSuppressionCsv(p.positional[1], need(p.str("csv"), "--csv <file>"), { column: p.str("column") });
    console.log(`${list.values.length} ${list.kind}s from ${list.source}${list.skipped ? ` (${list.skipped} ${list.skipped === 1 ? "row has" : "rows have"} no usable ${list.kind}, skipped)` : ""}, e.g. ${list.values.slice(0, 3).join(", ")}`);
    // A person confirms what every play will exclude: at the terminal, or with --yes.
    let ok = p.bool("yes");
    if (!ok && process.stdin.isTTY) {
      const { ttyAsker } = await import("./tty.ts");
      const r = ttyAsker();
      try {
        ok = /^y(es)?$/i.test(((await r.question(`Save it as ${cid}'s "${list.name}" suppression list? Plays will never reach these ${list.kind}s. [y/N] › `)) ?? "").trim());
      } finally {
        r.close();
      }
    }
    if (!ok) {
      console.error(process.stdin.isTTY ? "Not saved." : "gw: Not saved: confirm with --yes.");
      return 1;
    }
    const saved = saveSuppressionList(f, cid, list);
    console.log(`✓ ${saved.csv}\n  Build turns it into a [GREENWARE] suppress: ${list.name} code node (${saved.code}).`);
    const { releasePlaysWaitingOnLists } = await import("../core/engine.ts");
    for (const x of releasePlaysWaitingOnLists(f, cid)) {
      console.log(x.stage === "plan" ? `  ${refString(x)} still waits: ${x.statusMessage}` : `  ${refString(x)} had every list it needs: ${x.statusMessage}`);
    }
    return 0;
  }
  throw unknownSubcommand("client", sub);
}

function unknownSubcommand(cmd: string, sub: string | undefined): UsageError {
  const what = sub === undefined || sub.startsWith("-") ? `Missing ${cmd} subcommand` : `Unknown ${cmd} subcommand "${sub}"`;
  const s = sub ? closest(sub, subcommands(cmd)) : null;
  return new UsageError(`${what}.${s ? ` Did you mean \`gw ${cmd} ${s}\`?` : ""} Usage:\n${commandHelp(HELP, [cmd])}`);
}

function unknownCommand(cmd: string): string {
  const s = suggestCommand(HELP, cmd);
  return `Unknown command "${cmd}".${s ? ` Did you mean \`gw ${s}\`?` : ""} See \`gw --help\`.`;
}

function printCommandHelp(words: string[]): number {
  const h = commandHelp(HELP, words);
  if (!h) throw new UsageError(`No command "${words.join(" ")}". See \`gw --help\`.`);
  console.log(h);
  return 0;
}

/**
 * One line on stderr and an exit code: 2 for a usage error (unknown flag, bad value, missing or invalid
 * argument), 1 for a refused or failed command, 1 for a bug (its stack with GW_DEBUG=1).
 */
function reportError(e: unknown): number {
  if (e instanceof UsageError) {
    console.error(`gw: ${e.message}`);
    return 2;
  }
  if (e instanceof FactoryError) {
    console.error(`gw: ${e.message}`);
    return 1;
  }
  if (e instanceof z.ZodError) {
    // Input the command validated through a schema (an id, a value): name the field, not the stack.
    console.error(`gw: invalid ${e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
    return 2;
  }
  const err = e instanceof Error ? e : new Error(String(e));
  console.error(`gw: internal error: ${err.message.split("\n")[0]} (set GW_DEBUG=1 for the stack)`);
  if (process.env.GW_DEBUG) console.error(err.stack);
  return 1;
}

// The daily newer-release check runs alongside the command and prints after it (only in a terminal).
const updateNotice = startUpdateNotice(process.argv.slice(2));
main(process.argv.slice(2)).then(
  async (code) => {
    await finishUpdateNotice(updateNotice);
    process.exit(code);
  },
  async (e: unknown) => {
    const code = reportError(e);
    await finishUpdateNotice(updateNotice);
    process.exit(code);
  },
);

