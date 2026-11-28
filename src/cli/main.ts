#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { advance, resetForRetry, stopPlay } from "../core/engine.ts";
import { addClient, type Factory, FactoryError, initFactory, listClients, loadClient, loadFactory } from "../core/factory.ts";
import { decideGate, hasPendingRulings, isGateApproved, pendingRulings } from "../core/gates.ts";
import { onboardClient, pinWorkspace } from "../core/onboard.ts";
import { stageDef } from "../core/pipeline.ts";
import { createPlay, listPlays, loadPlay, loadReading, parseRef, type PlayRef, playDir, readEvents, readingLines, refString, setStatus } from "../core/play.ts";
import { acceptAllDefaults, answerQuestion, correctReading, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState, StageId } from "../core/schemas.ts";
import { STAGES } from "../core/schemas.ts";
import { herdrCommand, openPlay, usingHerdr } from "../herdr/commands.ts";
import { runWatch } from "../herdr/watch.ts";
import { VERSION } from "../version.ts";
import { renderBoard } from "./board.ts";

const HELP = `gw ${VERSION}: Greenware, from raw idea to verified Clay workflow

Usage:
  gw doctor                         check bun, Claude Code, the Clay CLI and logins, Herdr, the factory
  gw update [vX.Y.Z]                update this gw: the newest release, or a clean checkout to origin/main
  gw init [--runner headless|herdr|scripted] [--clay live|twin]
  gw client add <id> [--name <name>] [--domain <company.com>] [--workspace-id <id>] [--clay-config-home <path>]
  gw client research <id> [--domain <company.com>] [--model <m>] [--skip-functions]
                                    onboard: read the workspace (read-only) and research the company,
                                    then write CLAUDE.md (or CLAUDE.proposed.md) and research/brief.md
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
  gw client gold <id> <name> --audience <audience-id> [--limit <n>] [--keep-contact]
                                    export a saved audience into clients/<id>/gold/<name>.jsonl
                                    (holdouts only Verify reads; email and phone fields removed)
  gw client list
  gw idea <client> "<raw idea>" [--id <play-id>] [--no-run]
  gw run [<client>/<play>]          advance every ready play (or one)
  gw status [<client>] [--json]     the board
  gw show <client>/<play>           state, artifacts, questions, gate
  gw questions <client>/<play>
  gw answer <client>/<play> <Qn> "<answer>" | --defaults
  gw answer <client>/<play> reading "<what it should be>"
                                    correct how the agent read your idea (while Clarify waits on you)
  gw approve <client>/<play> --gate A|B [--comment "..."]
                                    when the planner asked for rulings (needs-ruling.md) or a requirement is
                                    blocked, --comment "<your rulings>" is required and goes to Build
  gw reject <client>/<play> --gate A|B --comment "what to change" [--approve]
                                    back to Plan (A) or Build (B). --approve (Gate A): your comment is the
                                    ruling and approves the replan, unless the planner raises something new
  gw accept <client>/<play> --comment "..."   accept what Verify or Audit stopped on and continue
                                    (recorded in your name; shown at Gate B)
  gw reopen <client>/<play> --gate A|B --comment "..." [--approve]
                                    void a passed gate from a stopped play: back to Plan (A) or Build (B)
                                    with your rulings as feedback. --approve (Gate A): your ruling approves
                                    the replan, unless the planner raises something new (needs-ruling.md)
  gw retry <client>/<play> [--from <stage>]  re-run a blocked or manual play (fresh budgets; --from build after Gate A),
                                    or resume a stopped one where it was
  gw stop <client>/<play> --comment "why"    take a play off the active board (gw retry resumes it)
  gw logs <client>/<play> [-n 40]
  gw board [--plain]                the board (OpenTUI): plays × stages, inbox, gates, graph, contract, log, cost
  gw watch <client>/<play> [--drive] render one play; --drive also runs its engine (Herdr viewer pane)
  gw clay <args...>                 clayx: guarded Clay CLI (stage permissions, workspace check, ledger)

Herdr (runner=herdr): every client is a workspace, every play a tab, every stage a live Claude Code pane.
  gw herdr setup                    check Herdr, link the Greenware plugin, install the Factory view
  gw herdr open <client>/<play>     open (or re-open) a play's tab
  gw herdr inbox | gates | idea | client   the popups behind the plugin's actions
  gw herdr doctor                   what Greenware sees in Herdr

Environment: GW_HOME (factory root), GW_RUNNER, GW_CLAY=twin, GW_SCENARIO.
`;

interface Parsed {
  positional: string[];
  flags: Record<string, string | true>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !["no-run", "defaults", "json", "watch", "drive", "keep-contact", "skip-functions", "force", "approve", "accept"].includes(key)) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else if (a === "-n") {
      flags.n = argv[++i] ?? "40";
    } else positional.push(a);
  }
  return { positional, flags };
}

async function runShortlist(f: Factory, clientId: string, model?: string, force = false): Promise<void> {
  const { shortlistFunctions } = await import("../core/functions.ts");
  const r = await shortlistFunctions(f, clientId, {
    model,
    force,
    log: (l) => console.log(l),
    onEvent: (type, data) => {
      if (type !== "agent.tool") return;
      const input = (data.input ?? {}) as Record<string, unknown>;
      console.log(`  · ${String(data.name)} ${String(input.file_path ?? input.pattern ?? "").slice(0, 110)}`);
    },
  });
  console.log(`Function shortlist${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}: ${r.path}`);
  if (r.installed === "functions.proposed.md") console.log("  Your functions.md was edited by hand, so it was left alone; diff and merge the proposal.");
  console.log(`  ${r.functions} functions placed. Plans read it and must say which they reuse.`);
}

function str(v: string | true | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function need(v: string | undefined, what: string): string {
  if (!v) throw new FactoryError(`Missing ${what}. See \`gw --help\`.`);
  return v;
}

function gateArg(v: string | true | undefined): "A" | "B" {
  const g = str(v)?.toUpperCase();
  if (g !== "A" && g !== "B") throw new FactoryError("--gate must be A or B");
  return g;
}

function printPlay(f: Factory, play: PlayState): void {
  console.log(`${refString(play)}  ${stageDef(play.stage).title} · ${play.status}${play.statusMessage ? ` · ${play.statusMessage}` : ""}`);
}

function nextHint(f: Factory, play: PlayState): string | null {
  const ref = refString(play);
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
    console.log(HELP);
    return 0;
  }
  if (cmd === "doctor") {
    const { runDoctor, printDoctor } = await import("./doctor.ts");
    return printDoctor(runDoctor());
  }
  if (cmd === "update") {
    const { runUpdate } = await import("./update.ts");
    return runUpdate(rest[0]);
  }
  if (cmd === "--version" || cmd === "version") {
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
    const client = loadClient(f, need(clientId, "client (set GW_CLIENT)"));
    const r = clayx(rest, { factory: f, client, stage, play: ref, mode: f.config.clay });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return r.exitCode;
  }

  const { positional, flags } = parseArgs(rest);

  if (cmd === "init") {
    const runner = str(flags.runner) as "headless" | "herdr" | "scripted" | undefined;
    const clay = str(flags.clay) as "live" | "twin" | undefined;
    const f = initFactory(process.env.GW_HOME ?? process.cwd(), { runner, clay });
    console.log(`Initialized a Greenware factory in ${f.root} (runner=${f.config.runner}, clay=${f.config.clay})`);
    console.log("Next: gw client add <id> --workspace-id <clay-workspace-id>");
    return 0;
  }

  const f = loadFactory();

  switch (cmd) {
    case "client": {
      const [sub, id] = positional;
      if (sub === "add") {
        const c = addClient(f, {
          id: need(id, "client id"),
          name: str(flags.name),
          domain: str(flags.domain),
          clayWorkspaceId: str(flags["workspace-id"]) ?? null,
          clayConfigHome: str(flags["clay-config-home"]),
        });
        console.log(`Added client ${c.id}. Sign in to the client's Clay workspace:`);
        console.log(`  CLAY_CONFIG_HOME=${join(f.root, "clients", c.id, c.clayConfigHome)} clay login --device`);
        console.log(
          c.domain
            ? `Then onboard it: gw client research ${c.id}   (writes CLAUDE.md and a research brief)`
            : `Then onboard it: gw client research ${c.id} --domain <company.com>   (or fill in clients/${c.id}/CLAUDE.md by hand)`,
        );
        return 0;
      }
      if (sub === "pin") {
        const { client, workspace } = pinWorkspace(f, need(id, "client id"));
        console.log(`${client.id} → workspace ${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}`);
        return 0;
      }
      if (sub === "research") {
        const r = await onboardClient(f, need(id, "client id"), {
          domain: str(flags.domain),
          model: str(flags.model),
          log: (l) => console.log(l),
          onEvent: (type, data) => {
            if (type !== "agent.tool") return;
            const input = (data.input ?? {}) as Record<string, unknown>;
            const what = input.url ?? input.query ?? input.file_path ?? input.pattern ?? "";
            console.log(`  · ${String(data.name)} ${String(what).slice(0, 110)}`);
          },
        });
        const dir = join(f.root, "clients", id!);
        console.log(`\nDone${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}.`);
        console.log(
          r.installed === "CLAUDE.md"
            ? `  Client context: ${join(dir, "CLAUDE.md")}`
            : `  Proposed context: ${join(dir, "CLAUDE.proposed.md")} (your CLAUDE.md was edited by hand, so it was left alone; diff and merge)`,
        );
        console.log(`  Research brief: ${r.briefPath}`);
        console.log(`  Evidence:       ${r.workDir}`);
        const { refreshWorkspace } = await import("../core/workspace.ts");
        await refreshWorkspace(f, id!);
        console.log(`  Workspace facts: ${join(dir, "workspace.json")}`);
        if (flags["skip-functions"] !== true) {
          console.log("");
          await runShortlist(f, id!, str(flags.model));
        }
        console.log("Resolve the (confirm) items, add gold/ data, then: gw idea <client> \"<idea>\" (the brief has paste-ready ideas).");
        return 0;
      }
      if (sub === "status") {
        const { clientReadiness } = await import("../core/readiness.ts");
        const r = clientReadiness(f, need(id, "client id"));
        const mark = { done: "✓", pending: "~", missing: "✗" } as const;
        for (const i of r.items) {
          console.log(`${mark[i.state]} ${i.title}${i.required ? "" : " (optional)"}: ${i.detail}`);
          if (i.next) console.log(`    next: ${i.next}`);
        }
        console.log(r.ready ? `\n${id} is ready for plays: gw idea ${id} "<raw ask>"` : `\n${id} is not ready yet: finish the ✗/~ items marked required.`);
        return 0;
      }
      if (sub === "refresh") {
        const { refreshWorkspace } = await import("../core/workspace.ts");
        const w = await refreshWorkspace(f, need(id, "client id"));
        const n = (o: Record<string, unknown[]>) => Object.values(o).reduce((a, x) => a + x.length, 0);
        console.log(
          `${id}: ${Object.entries(w.recordCounts).map(([k, v]) => `${k} ${v ?? "?"}`).join(", ")}; ${n(w.audiences)} saved audiences; ${n(w.fields)} fields → ${join(f.root, "clients", id!, "workspace.json")}`,
        );
        return 0;
      }
      if (sub === "standard") {
        const { parseGolden, setStandard } = await import("../core/standards.ts");
        const golden = [str(flags.golden)].filter(Boolean).flatMap((g) => g!.split(";")).map(parseGolden);
        const s = setStandard(f, need(id, "client id"), {
          key: need(positional[2], "standard key (e.g. customer.definition)"),
          rule: need(str(flags.rule), '--rule "<the rule>"'),
          implementation: str(flags.impl),
          golden: golden.length ? golden : undefined,
        });
        console.log(`${id}: ${s.key} v${s.version} set. Every plan must map it; Verify runs its ${s.golden.length} golden record(s).`);
        return 0;
      }
      if (sub === "standards" && flags.accept === true) {
        const { acceptProposedStandards } = await import("../core/standards.ts");
        const adopted = acceptProposedStandards(f, need(id, "client id"));
        for (const s of adopted) console.log(`${s.key} v${s.version}\t${s.rule}`);
        console.log(`Adopted ${adopted.length} standards. Add golden records with: gw client standard ${id} <key> --rule "…" --golden "companies:<id>=<expected>"`);
        return 0;
      }
      if (sub === "standards") {
        const { loadStandards } = await import("../core/standards.ts");
        const all = loadStandards(f, need(id, "client id"));
        if (!all.length) console.log("No standards yet. Add one: gw client standard <id> <key> --rule \"...\" [--impl \"...\"] [--golden \"companies:123=excluded as customer\"]");
        for (const s of all) console.log(`${s.key} v${s.version}\t${s.rule}${s.golden.length ? `\t(${s.golden.length} golden)` : ""}`);
        return 0;
      }
      if (sub === "decide") {
        const { decide } = await import("../core/decisions.ts");
        const d = decide(f, need(id, "client id"), { key: need(positional[2], "decision key (e.g. outreach.sequencer)"), value: need(positional[3], "decision value"), note: str(flags.note) });
        console.log(`${id}: ${d.key} = ${d.value} (${d.by}, ${d.at.slice(0, 10)}). Every stage reads it from decisions.md.`);
        return 0;
      }
      if (sub === "decisions") {
        const { currentDecisions } = await import("../core/decisions.ts");
        const all = currentDecisions(f, need(id, "client id"));
        if (!all.length) console.log("No decisions yet. Record one: gw client decide <id> <key> \"<value>\"");
        for (const d of all) console.log(`${d.key}\t${d.value}${d.note ? `\t(${d.note})` : ""}\t${d.by} ${d.at.slice(0, 10)}`);
        return 0;
      }
      if (sub === "functions") {
        await runShortlist(f, need(id, "client id"), str(flags.model), flags.force === true);
        return 0;
      }
      if (sub === "gold") {
        const { exportGold } = await import("../core/gold.ts");
        const r = exportGold(f, need(id, "client id"), need(positional[2], "gold name (e.g. closed_won)"), {
          audienceId: need(str(flags.audience), "--audience <audience-id>"),
          limit: str(flags.limit) ? Number(str(flags.limit)) : undefined,
          keepContact: flags["keep-contact"] === true,
        });
        console.log(`Exported ${r.records}${r.total !== null ? ` of ${r.total}` : ""} ${r.entityType} from "${r.audience}" → ${r.path}`);
        console.log("Only the Verify stage reads gold/. Plays name the holdout they need in their spec.");
        return 0;
      }
      if (sub === "list") {
        for (const c of listClients(f)) {
          const cfg = loadClient(f, c);
          console.log(`${c}\tworkspace=${cfg.clayWorkspaceId ?? "(unpinned)"}`);
        }
        return 0;
      }
      throw new FactoryError("Usage: gw client add <id> | gw client research <id> | gw client pin <id> | gw client functions <id> | gw client gold <id> <name> --audience <id> | gw client list");
    }
    case "idea": {
      const client = need(positional[0], "client");
      const idea = need(positional.slice(1).join(" ").trim() || undefined, "idea text");
      const play = createPlay(f, client, idea, { id: str(flags.id) });
      console.log(`Created ${refString(play)}`);
      if (flags["no-run"]) return 0;
      if (usingHerdr(f)) {
        openPlay(f, play);
        return 0;
      }
      await runAndReport(f, play);
      return 0;
    }
    case "run": {
      if (usingHerdr(f)) {
        // In Herdr each play's viewer pane drives its own engine: make sure every active play has one.
        const active = positional[0] ? [loadPlay(f, parseRef(positional[0]))] : listPlays(f).filter((p) => p.status !== "done" && p.status !== "stopped");
        if (!active.length) console.log("No active plays.");
        for (const p of active) openPlay(f, p);
        return 0;
      }
      const refs = positional[0] ? [parseRef(positional[0])] : listPlays(f).filter((p) => p.status === "ready");
      if (!refs.length) console.log("No ready plays.");
      for (const r of refs) await runAndReport(f, r);
      return 0;
    }
    case "status": {
      if (flags.watch) {
        for (;;) {
          const plays = listPlays(f, positional[0]);
          process.stdout.write(`\x1b[H\x1b[2J${plays.length ? renderBoard(plays) : "No plays yet."}\n\n\x1b[2mrefreshing every 2s · ctrl+c to close\x1b[0m\n`);
          await Bun.sleep(2000);
        }
      }
      const plays = listPlays(f, positional[0]);
      if (flags.json) console.log(JSON.stringify(plays, null, 2));
      else console.log(plays.length ? renderBoard(plays) : "No plays yet. Try: gw idea <client> \"<raw idea>\"");
      return 0;
    }
    case "show":
      await cmdShow(f, parseRef(need(positional[0], "play")));
      return 0;
    case "questions": {
      const ref = parseRef(need(positional[0], "play"));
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
      const ref = parseRef(need(positional[0], "play"));
      if (flags.defaults) acceptAllDefaults(f, ref);
      else if (positional[1]?.toLowerCase() === "reading") correctReading(f, ref, need(positional.slice(2).join(" ") || undefined, "the correction"));
      else {
        const id = need(positional[1], "question id (e.g. Q1)").toUpperCase();
        const text = positional.slice(2).join(" ");
        answerQuestion(f, ref, id, text === "-" ? null : need(text || undefined, "answer text (or - for the default)"));
      }
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !flags["no-run"] && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "approve":
    case "reject": {
      const ref = parseRef(need(positional[0], "play"));
      decideGate(f, ref, {
        gate: gateArg(flags.gate),
        decision: cmd === "approve" ? "approved" : "rejected",
        comment: str(flags.comment),
        approveReplan: flags.approve === true,
      });
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !flags["no-run"] && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "accept": {
      const ref = parseRef(need(positional[0], "play"));
      const { acceptFindings } = await import("../core/engine.ts");
      acceptFindings(f, ref, { comment: need(str(flags.comment), '--comment "<what you accept and why>"') });
      const play = loadPlay(f, ref);
      if (play.status === "ready" && !flags["no-run"] && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "reopen": {
      const ref = parseRef(need(positional[0], "play"));
      const { reopenGate } = await import("../core/gates.ts");
      reopenGate(f, ref, { gate: gateArg(flags.gate), comment: need(str(flags.comment), '--comment "<rulings>"'), approve: flags.approve === true });
      const play = loadPlay(f, ref);
      if (!flags["no-run"] && !usingHerdr(f)) await runAndReport(f, ref);
      else printPlay(f, play);
      return 0;
    }
    case "retry": {
      const ref = parseRef(need(positional[0], "play"));
      const from = str(flags.from) as StageId | undefined;
      const reset = resetForRetry(f, ref, from);
      if (usingHerdr(f)) openPlay(f, reset);
      else await runAndReport(f, ref);
      return 0;
    }
    case "stop": {
      const ref = parseRef(need(positional[0], "play"));
      const play = stopPlay(f, ref, { comment: need(str(flags.comment), '--comment "<why>"') });
      printPlay(f, play);
      console.log(`next: ${nextHint(f, play)}`);
      return 0;
    }
    case "board": {
      if (flags.plain || !process.stdout.isTTY) {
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
      const ref = parseRef(need(positional[0], "play"));
      const inHerdr = process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID;
      const { herdrFor } = await import("../herdr/layout.ts");
      await runWatch(f, ref, {
        drive: Boolean(flags.drive),
        herdr: inHerdr ? herdrFor(f) : null,
        paneId: process.env.HERDR_PANE_ID,
      });
      return 0;
    }
    case "herdr":
      return herdrCommand(f, positional, flags);
    case "logs": {
      const ref = parseRef(need(positional[0], "play"));
      const n = Number(str(flags.n) ?? "40");
      for (const e of readEvents(f, ref).slice(-n)) {
        console.log(`${e.ts.slice(11, 19)} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(15)} ${JSON.stringify(e.data).slice(0, 160)}`);
      }
      return 0;
    }
    default:
      throw new FactoryError(`Unknown command "${cmd}". See \`gw --help\`.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof FactoryError) {
      console.error(`gw: ${e.message}`);
      process.exit(1);
    }
    console.error(e);
    process.exit(1);
  },
);

