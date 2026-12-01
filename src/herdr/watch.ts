import { existsSync } from "node:fs";
import { join } from "node:path";
import { STATUS_GLYPH, stageCells } from "../cli/board.ts";
import { termWidth, truncate, wrap } from "../cli/format.ts";
import { eventSummary, humanNext, statusCell } from "../cli/views.ts";
import { nextStep } from "../core/next.ts";
import { advance, inspectRun, PlayBusyError, recoverInterrupted, RunSupersededError } from "../core/engine.ts";
import type { Factory } from "../core/factory.ts";
import { readJson } from "../core/fsutil.ts";
import { PIPELINE, STAGE_SHORT, stageDef } from "../core/pipeline.ts";
import { appendEvent, loadPlay, loadReading, type PlayRef, playDir, readEvents, readingLines, refString } from "../core/play.ts";
import { assumedAnswers, assumedLine, changeAssumed, loadQuestions, openQuestions } from "../core/questions.ts";
import { Contract, type PlayState } from "../core/schemas.ts";
import type { AgentStatus, Herdr } from "./cli.ts";
import { creditEstimate, creditsShort } from "../core/credits.ts";
import { pendingRulings } from "../core/gates.ts";
import { gateReviewFiles, gateReviewLines } from "../core/review.ts";
import { noBuildLoopLeft, stoppedOn } from "../core/checks.ts";
import { AGENT_LABEL, SOURCE } from "./layout.ts";
import { ensureMaestro, type MaestroHandle, maestroMessage } from "./maestro.ts";

/** One line, cut to the pane width, so long assertions don't wrap into the next row. */
function fit(text: string, width: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  const w = Math.max(30, width);
  return one.length > w ? `${one.slice(0, w - 1)}…` : one;
}

export interface Attention {
  state: AgentStatus;
  message?: string;
}

/** How a play should appear in Herdr's Agents view: blocked whenever it needs a human. */
/** Estimated credits per run for the Herdr sidebar token: one decimal, "?" when not estimated yet. */
export function creditsToken(estimated: number | null | undefined, atLeast = false): string {
  return estimated === null || estimated === undefined ? "?" : `${atLeast ? "≥" : ""}${Math.round(estimated * 10) / 10}`;
}

/** perRun: the engine's per-run cost for a gate message (`creditsShort`), e.g. "~18/run (7 data + 11 action)". */
export function attentionFor(play: PlayState, openCount: number, perRun?: string): Attention {
  if (play.attention) return { state: "blocked", message: play.attention };
  switch (play.status) {
    case "running":
      return { state: "working", message: stageDef(play.stage).title };
    case "ready":
      return { state: "working", message: `${stageDef(play.stage).title} next` };
    case "waiting_human":
      // Plan waits only for suppression lists a person must save (its message names each command).
      if (play.stage === "plan") return { state: "blocked", message: play.statusMessage ?? "Waiting for suppression lists" };
      return { state: "blocked", message: `${openCount} question${openCount === 1 ? "" : "s"} waiting: press the inbox key or run gw answer` };
    case "gate": {
      const g = stageDef(play.stage).gate;
      return { state: "blocked", message: play.statusMessage ?? `Gate ${g}: approve or reject${perRun ? ` · ${perRun}` : ""}` };
    }
    case "manual":
      return { state: "blocked", message: `Needs you: ${play.statusMessage ?? "stage failed"}` };
    case "blocked":
      return { state: "blocked", message: play.statusMessage ?? "blocked" };
    case "done":
      return { state: "idle", message: "done" };
    case "stopped":
      return { state: "idle", message: play.statusMessage ?? "stopped" };
    case "retired":
      return { state: "idle", message: play.statusMessage ?? "retired" };
  }
}

/**
 * A play left `running` with nobody running it (pane closed, Herdr restarted, gw killed) is recovered so
 * the driver can resume it; a live run (another gw, another host) is left alone. One driver at a time is
 * the engine's run lease (src/core/lease.ts): advance() refuses a play another process is running.
 */
function recoverIfStale(f: Factory, ref: PlayRef): void {
  const p = loadPlay(f, ref);
  if (p.status !== "running" || inspectRun(f, p).state !== "stale") return;
  try {
    recoverInterrupted(f, ref, "resumed by gw watch");
  } catch (e) {
    if (!(e instanceof PlayBusyError)) throw e; // someone else took it meanwhile
  }
}

const C = { dim: "\x1b[2m", bold: "\x1b[1m", reset: "\x1b[0m", yellow: "\x1b[33m", green: "\x1b[32m", red: "\x1b[31m", cyan: "\x1b[36m" };

/** Plain terminal rendering of one play (the viewer pane). The OpenTUI board replaces this in S3. */
export function renderPlay(f: Factory, play: PlayState, opts: { color?: boolean; driving?: boolean } = {}): string {
  const c = opts.color === false ? Object.fromEntries(Object.keys(C).map((k) => [k, ""])) as typeof C : C;
  const dir = playDir(f, play);
  const lines: string[] = [];
  lines.push(`${c.bold}greenware · ${refString(play)}${c.reset}  ${c.dim}${opts.driving ? "driving" : "viewing"}${c.reset}`);
  lines.push(`${c.dim}${play.idea}${c.reset}`, "");
  lines.push(PIPELINE.map((s) => STAGE_SHORT[s.id].padEnd(3)).join(" "));
  lines.push(stageCells(play).map((x) => x.padEnd(3)).join(" ").trimEnd());
  lines.push("");
  const glyph = STATUS_GLYPH[play.status];
  const tone = ["waiting_human", "gate"].includes(play.status) ? c.yellow : ["manual", "blocked"].includes(play.status) ? c.red : c.green;
  // One fitted status line (the summary), and the engine's full words wrapped under it.
  const width = termWidth();
  lines.push(`${tone}${truncate(`${glyph} ${stageDef(play.stage).title} · ${statusCell(play)}`, width)}${c.reset}`);
  if (play.statusMessage && play.status !== "gate" && (play.statusMessage.length > 60 || ["manual", "blocked"].includes(play.status))) for (const l of wrap(play.statusMessage, width, "  ")) lines.push(`${c.dim}${l}${c.reset}`);
  if (play.attention) lines.push(`${c.yellow}! ${play.attention}${c.reset}`);
  const facts = `blueprint: ${play.blueprint ?? "-"} · credits est/run: ${creditsShort(creditEstimate(f, play)).replace(/\/run/, "")} · spent in tests: ${Math.round(play.spend.actualCredits * 10) / 10} · build loops: ${play.buildLoops}/${f.config.maxBuildLoops}`;
  lines.push(...wrap(facts, width).map((l) => `${c.dim}${l}${c.reset}`), "");

  const open = openQuestions(loadQuestions(f, play));
  if (open.length) {
    const reading = loadReading(f, play);
    if (reading) {
      lines.push(`${c.bold}How the agent read your idea${c.reset}`, ...readingLines(reading).flatMap((l) => wrap(l, width, "  ")));
      lines.push(`  ${c.dim}wrong? gw answer ${refString(play)} reading "what it should be"${c.reset}`, "");
    }
    lines.push(`${c.bold}Questions for you${c.reset}`);
    for (const q of open) {
      const [first, ...rest] = wrap(`[${q.priority}] ${q.question}`, width, `  ${" ".repeat(q.id.length + 1)}`);
      lines.push(`  ${c.cyan}${q.id}${c.reset} ${first!.trimStart()}`, ...rest, ...wrap(`default: ${q.default}`, width, "     ").map((l) => `${c.dim}${l}${c.reset}`));
    }
    lines.push(`  ${c.dim}answer: gw answer ${refString(play)} ${open[0]!.id} "<your answer>"${c.reset}`, `  ${c.dim}accept defaults: gw answer ${refString(play)} --defaults${c.reset}`, "");
  }
  const assumed = assumedAnswers(loadQuestions(f, play));
  const change = changeAssumed(play);
  if (assumed.length && change) {
    lines.push(`${c.bold}Assumed answers${c.reset} ${c.dim}(defaults and the agent's own answers)${c.reset}`);
    for (const x of assumed) lines.push(...wrap(assumedLine(x), width, "  "));
    lines.push(`  ${c.dim}change one: ${change}${c.reset}`, "");
  }
  const stopped = stoppedOn(f, play);
  if (stopped.length) {
    lines.push(`${c.bold}${stageDef(play.stage).title} needs your ruling${c.reset}`);
    for (const x of stopped) lines.push(`  ${c.cyan}${x.id}${c.reset} ${fit(x.text, (process.stdout.columns ?? 120) - x.id.length - 4)}`);
    const fix = noBuildLoopLeft(f, play) ? "" : `   ·   have Build fix them: gw accept ${refString(play)} --fix all|<ids> --comment "<ruling>"`;
    lines.push(`  ${c.dim}accept: gw accept ${refString(play)} --comment "<ruling>"${fix}${c.reset}`, "");
  }
  if (play.status === "gate") {
    const g = stageDef(play.stage).gate;
    const review = gateReviewFiles(f, play, g!).join(" · ");
    lines.push(`${c.bold}Gate ${g}: review${c.reset}  ${dir}/${review}`);
    if (g === "B" && play.statusMessage) lines.push(`  ${play.statusMessage}`);
    // The engine's own records: cost (data + action), what approving creates (A) or each verdict from verification.json and audit.json (B).
    const tone = { heading: c.bold, dim: c.dim, good: c.green, bad: c.red, warn: c.yellow } as const;
    for (const l of gateReviewLines(f, play, g!)) lines.push(`  ${l.tone ? tone[l.tone] : ""}${fit(l.text, (process.stdout.columns ?? 120) - 4)}${l.tone ? c.reset : ""}`);
    const cp = join(dir, "contract.json");
    if (g === "A" && existsSync(cp)) {
      try {
        const mark = { pending: " ", claimed: "·", passed: `${c.green}✓${c.reset}`, failed: `${c.red}✗${c.reset}`, unverified: `${c.yellow}?${c.reset}` } as const;
        for (const a of readJson(cp, Contract).assertions) lines.push(`  ${mark[a.status]} ${a.id} ${c.dim}${a.kind.padEnd(13)}${c.reset} ${fit(a.statement, (process.stdout.columns ?? 120) - 24)}`);
      } catch {
        /* contract is validated by the engine; tolerate mid-write reads */
      }
    }
    const pending = g === "A" ? pendingRulings(f, play) : { needsRuling: null, blocked: [] };
    if (pending.needsRuling) {
      lines.push(`${c.yellow}The planner needs your ruling${c.reset} ${c.dim}(needs-ruling.md)${c.reset}`);
      for (const l of pending.needsRuling.split("\n").filter((x) => x.trim()).slice(0, 12)) lines.push(`  ${fit(l, (process.stdout.columns ?? 120) - 4)}`);
    }
    for (const b of pending.blocked) lines.push(`  ${c.red}✗${c.reset} ${b.key}: ${fit(`${b.need}${b.recommendation ? ` (recommended: ${b.recommendation})` : ""}`, (process.stdout.columns ?? 120) - b.key.length - 8)}`);
    const ruled = pending.needsRuling || pending.blocked.length || pending.unreadable ? ` --comment "<your rulings>"` : "";
    lines.push(`  ${c.dim}gw approve ${refString(play)} --gate ${g}${ruled}   ·   gw reject … --comment "what to change"${c.reset}`, "");
  }
  lines.push(`${c.bold}Activity${c.reset}`);
  for (const e of readEvents(f, play).slice(-10)) {
    const head = `  ${e.ts.slice(11, 19)} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(14)} `;
    lines.push(`  ${c.dim}${e.ts.slice(11, 19)}${c.reset} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(14)} ${truncate(eventSummary(e), Math.max(10, width - head.length))}`);
  }
  const step = humanNext(play, nextStep(f, play));
  if (step) lines.push("", `${c.dim}next:${c.reset} ${step.command}${step.hint && step.command.length + step.hint.length + 11 <= width ? `${c.dim}   # ${step.hint}${c.reset}` : ""}`);
  return lines.join("\n");
}

export interface WatchOptions {
  drive: boolean;
  herdr?: Herdr | null;
  /** HERDR_PANE_ID of the viewer pane (reports land on this pane). */
  paneId?: string;
  intervalMs?: number;
  /** For tests: stop after N ticks. */
  maxTicks?: number;
  render?: (screen: string) => void;
  resume?: string[];
}

/**
 * The viewer/driver loop that runs in a play's root pane:
 * render the play, mirror its attention state into Herdr, notify on new attention, and (when driving)
 * advance the engine whenever the play is ready.
 */
export async function runWatch(f: Factory, ref: PlayRef, o: WatchOptions): Promise<void> {
  const driving = o.drive;
  if (driving) recoverIfStale(f, ref);
  let last = "";
  let lastState: Attention | null = null;
  let advancing: Promise<unknown> | null = null;
  let maestro: MaestroHandle | null = null;
  let maestroKey: string | null | undefined; // undefined: nothing observed yet
  const tellMaestro = (play: PlayState, open: number) => {
    if (!maestro || !o.herdr) return;
    const m = maestroMessage(f, play, open);
    const key = m?.key ?? null;
    if (key === maestroKey) return;
    // The state at startup is covered by the intro (fresh maestro) or already known (reused one).
    const first = maestroKey === undefined;
    maestroKey = key;
    if (!m || first) return;
    try {
      o.herdr.agentSend(maestro.name, m.text);
    } catch {
      /* busy, blocked or closed by the user: the viewer still shows the state */
    }
  };
  const tick = async (mayAdvance: boolean) => {
    const play = loadPlay(f, ref);
    const open = openQuestions(loadQuestions(f, play)).length;
    tellMaestro(play, open);
    const priced = creditEstimate(f, play);
    const att = attentionFor(play, open, priced ? creditsShort(priced) : undefined);
    if (o.herdr && o.paneId && (att.state !== lastState?.state || att.message !== lastState?.message)) {
      try {
        o.herdr.reportAgent(o.paneId, { source: SOURCE, agent: AGENT_LABEL, state: att.state, message: att.message, resume: o.resume });
        o.herdr.reportPaneMetadata(o.paneId, {
          source: SOURCE,
          title: refString(play),
          tokens: { stage: STAGE_SHORT[play.stage], status: play.status, credits: creditsToken(priced?.total, priced?.atLeast) },
        });
        if (att.state === "blocked" && lastState?.state !== "blocked") o.herdr.notify(`Greenware · ${refString(play)}`, att.message, "request");
        if (play.status === "done" && lastState && lastState.state !== "idle") o.herdr.notify(`Greenware · ${refString(play)}`, "Play finished", "done");
      } catch {
        /* Herdr hiccups must never stop the driver */
      }
      lastState = att;
    }
    const screen = renderPlay(f, play, { driving });
    if (screen !== last) {
      (o.render ?? ((s) => process.stdout.write(`\x1b[H\x1b[2J${s}\n`)))(screen);
      last = screen;
    }
    if (mayAdvance && driving && play.status === "running" && !advancing) recoverIfStale(f, ref);
    if (mayAdvance && driving && play.status === "ready" && !advancing) {
      advancing = advance(f, ref)
        .catch((e) => {
          // Another process runs it (or took it over): this viewer keeps watching.
          if (!(e instanceof PlayBusyError) && !(e instanceof RunSupersededError)) throw e;
        })
        .finally(() => {
          advancing = null;
        });
    }
  };
  const wantMaestro = Boolean(driving && o.herdr && o.paneId && f.config.herdr.maestro);
  for (let n = 0; o.maxTicks === undefined || n < o.maxTicks; n++) {
    // The first tick only renders; the maestro starts before any stage, so stage panes open in the right column, under the viewer.
    await tick(n > 0 || !wantMaestro);
    if (n === 0 && wantMaestro) {
      try {
        maestro = await ensureMaestro(f, o.herdr!, loadPlay(f, ref), o.paneId!);
      } catch (e) {
        maestro = null; // the play runs without one: stages split off the viewer as before
        appendEvent(f, ref, "note", { maestro: "failed to start", error: (e as Error).message.slice(0, 300) });
      }
      continue;
    }
    await Bun.sleep(o.intervalMs ?? 1000);
  }
  if (advancing) await advancing; // advance() releases the run lease itself
}
