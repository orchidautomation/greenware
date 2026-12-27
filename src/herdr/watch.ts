import { STATUS_GLYPH, STRIP_LEGEND, stageCells, stageWords } from "../cli/board.ts";
import { terminalGone } from "../cli/terminal-gone.ts";
import { Changes, seePlay } from "../core/changes.ts";
import { headline, termWidth, truncate, wrap, wrapHanging } from "../cli/format.ts";
import { cutShortLine, humanNext, statusCell } from "../cli/views.ts";
import { playNow } from "../core/confirmed.ts";
import { gateReplan } from "../core/gate-replan.ts";
import { gateBNeeds } from "../core/owed.ts";
import { isHeld } from "../core/hold.ts";
import { nextStep, publishNeeds } from "../core/next.ts";
import { advance, inspectRun, PlayBusyError, recoverInterrupted, RunSupersededError } from "../core/engine.ts";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { type Factory, PACKAGE_ROOT, playConfigFile, playConfigMessage } from "../core/factory.ts";
import { tellAboutWait } from "../core/notices.ts";
import { unsentWords } from "../core/pane-text.ts";
import { goesOnUnasked } from "../core/pick-up.ts";
import { stageDef } from "../core/pipeline.ts";
import { oneLine } from "../core/reasons.ts";
import { appendEvent, loadPlay, playDir, type PlayRef, readEvents, readingLines, refString } from "../core/play.ts";
import { currentReading } from "../core/reading.ts";
import { FactoryError } from "../core/fsutil.ts";
import { askingNow, assumedAnswers, changeAssumed, loadQuestions, openQuestions, personAnswers } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import type { AgentStatus, Herdr } from "./cli.ts";
import { creditEstimate, creditsShort, spentCredits } from "../core/credits.ts";
import { pendingRulings } from "../core/gates.ts";
import { gateReviewFiles, gateReviewLines } from "../core/review.ts";
import { buildFixableFindings, noBuildLoopLeft, stoppedOn } from "../core/checks.ts";
import { hyperlink, playUrl } from "./chrome.ts";
import { ChromeReporter } from "./reporter.ts";
import { claimDriver, driverOf, type Lease } from "../core/lease.ts";
import { superseded, tidyLeftWindows, tidyStagePane, titleOldWindow } from "./layout.ts";
import { ensureMaestro, maestroMessage } from "./maestro.ts";
import { noSuspend } from "./no-suspend.ts";
import { MaestroMail } from "./maestro-mail.ts";
import { diedLongAgo, goesOnByItself, pendingWait, readSettingsAgain, sameWait, stillGoesOn, stopWaiting } from "../core/wait-out.ts";
import { codeStamp, type CodeStamp, LOADED_CODE, sameStamp, stampLabel, updateInProgress } from "../core/engine-version.ts";
import { onThisHost, runAsRead, withPlayLease } from "../core/lease.ts";

export interface Attention {
  state: AgentStatus;
  message?: string;
}

/** How a play should appear in Herdr's Agents view: blocked whenever it needs a human. */
/** Credits per run for the Herdr sidebar token: one decimal, "?" when nothing gives a figure yet. */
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
      return { state: "working", message: pendingWait(play) ? play.statusMessage : `${stageDef(play.stage).title} next` };
    case "waiting_human":
      if (isHeld(play)) return { state: "blocked", message: play.statusMessage ?? "Which client is it for?" };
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
  const run = inspectRun(f, p);
  if (p.status !== "running" || run.state !== "stale" || diedLongAgo(p, run)) return;
  try {
    recoverInterrupted(f, ref, "resumed by gw watch");
  } catch (e) {
    if (!(e instanceof PlayBusyError)) throw e; // someone else took it meanwhile
  }
}

const C = { dim: "\x1b[2m", bold: "\x1b[1m", reset: "\x1b[0m", yellow: "\x1b[33m", green: "\x1b[32m", red: "\x1b[31m", cyan: "\x1b[36m" };

/**
 * One event as a person would say it, or null for engine bookkeeping (tool calls, agent results, notes,
 * running/ready flips) that only `gw logs` needs.
 */
export function activitySentence(e: { type: string; stage?: string | null; data: unknown }): string | null {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const title = e.stage ? stageDef(e.stage as Parameters<typeof stageDef>[0]).title : "";
  switch (e.type) {
    case "play.created":
      return "Play created";
    case "stage.started":
      return Number(d.attempt) > 1 ? `${title} started again (attempt ${d.attempt})` : `${title} started`;
    case "stage.retry":
      return `${title} is trying again with the checks' errors`;
    case "stage.ended": {
      const outcome = String(d.outcome ?? "");
      if (outcome === "success") return `${title} finished`;
      if (outcome === "needs_clarification") return `${title} finished: it has questions for you`;
      if (outcome === "flawed") return `${title}'s output didn't pass the checks`;
      if (outcome === "interrupted") return `${title} was interrupted`;
      return `${title} ended: ${outcome.replace(/_/g, " ")}`;
    }
    case "status.changed": {
      const to = String(d.to ?? "");
      if (!["waiting_human", "gate", "manual", "blocked", "done", "stopped"].includes(to)) return null;
      const said = d.message ? headline(String(d.message), 70) : "";
      const word = { waiting_human: "waiting on you", gate: "at a gate", manual: "needs you", blocked: "blocked", done: "done", stopped: "stopped" }[to];
      if (said) return !title || said.startsWith(title) ? said : `${title}: ${said}`;
      return `${title ? `${title} ` : ""}${word}`;
    }
    case "gate.decided":
      return `Gate ${String(d.gate ?? "?")} ${String(d.decision ?? "decided")}`;
    case "note":
      // The driver picked up an update (ORCHID-289) or waits to, or left something open for the person; every other note is bookkeeping.
      if (d.maestro === "left an old pane") return "Left an old maestro pane open: Greenware can't tell that nobody uses it. Close it when you're done with it";
      if (d.why === "stashed draft") return "Left a finished stage's pane open: a draft of yours is stashed there. Press Ctrl+S in it to get it back, copy it, then close the pane";
      if (d.stagePane === "left open" && d.why !== "shell in use") return "Left a finished stage's pane open: Greenware can't read all of what stands in Claude's box there, and it may be yours. Copy it, then close the pane";
      if (d.stagePane === "left open") return "Left a stage's pane open: it's in use, so it's yours now. Close it when you're done with it";
      if (d.stagePane === "still working") return "The Claude in the pane left open is still working, and can change this play's files. Press Esc there, once every few seconds, until it stops. If its box then shows the stage's instructions, don't press Enter: that starts the work again";
      if (d.stagePane === "may still work") return "Herdr didn't say whether the Claude in the pane left open still works. Look at that pane: its title starts with \"yours\". While text above its box still moves, it works and can change this play's files: press Esc there, once every few seconds, until it stops. If its box then shows the stage's instructions, don't press Enter: that starts the work again";
      if (d.stagePane === "stopped working") return "Stopped the Claude in the pane left open. If its box shows the stage's instructions, don't press Enter: that starts the work again";
      if (d.stagePane === "moved") return "Moved a pane that's yours to its own tab, to make room for the next stage. Close it when you're done with it";
      if (d.stagePane === "closed with unsent words") return "Closed a finished stage's pane. You had typed something there and not sent it: it's kept for two weeks in .greenware/panes in the factory's folder";
      if (d.stagePane === "closed, box unclear") return "Closed a finished stage's pane. Text stood in Claude's box there, and Greenware can't tell whether it was yours or Claude's suggestion. What the pane showed last is in .greenware/panes in the factory's folder";
      if (d.maestro === "stays in the old tab") return "The maestro is still in this play's old tab, with your conversation: Greenware moves no pane you're in";
      if (d.herdr === "left a stage's Claude") return "Left a stage's Claude open in this play's old tab. It closes when the play goes on, and words you haven't sent there are kept";
      if (d.herdr === "left a tab open") return "Left this play's old tab open: it has a pane Greenware didn't make, or one in use";
      if (d.reload === "waiting") return reloadWaitsFor(String(d.file ?? "the file it names"));
      return typeof d.reload === "string" && d.reload !== "failed" ? `Picked up the updated Greenware (${d.reload})` : null;
    case "clay.call": {
      const args = Array.isArray(d.args) ? (d.args as unknown[]).map(String).slice(0, 3).join(" ") : "";
      return args ? `Clay: ${args}` : null;
    }
    default:
      return null;
  }
}

/** An event's time on the person's clock (HH:MM), not UTC. */
function localTime(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts.slice(11, 16) : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** What the person should know right now, in one or two sentences. `died`: why nobody runs a play that says it runs. */
function nowLines(f: Factory, play: PlayState, open: number, maestro: boolean, died?: string): string[] {
  const title = stageDef(play.stage).title;
  if (died) return [cutShortLine(play), `Why: ${died}.`];
  switch (play.status) {
    case "running":
      return [`${title} is running.${play.attention ? "" : " Nothing needed from you."}`];
    case "ready": {
      const needs = publishNeeds(f, play);
      if (needs) return [`${title} waits for you: ${headline(needs, 160)}.`];
      return [`${pendingWait(play) ? play.statusMessage : `${title} is next.`}${play.attention ? "" : " Nothing needed from you."}`];
    }
    case "waiting_human":
      if (isHeld(play)) return [play.statusMessage ?? "Which client is it for?", "What it needs is in gw show."];
      if (play.stage === "plan") return [headline(play.statusMessage ?? "Plan is waiting for a suppression list.", 120)];
      return [`${open} question${open === 1 ? "" : "s"} only you can answer.`, ...(maestro ? ["The maestro on the left asks them one at a time."] : [])];
    case "gate": {
      const g = stageDef(play.stage).gate;
      return [`Gate ${g}: review ${g === "A" ? "the plan and its cost" : "what was built and verified"}, then approve or reject.`, ...(maestro ? ["The maestro on the left walks you through it."] : [])];
    }
    case "manual":
    case "blocked":
      return [`Stopped: ${headline(play.statusMessage ?? "a stage failed", 100)}.`, "The full reason is in gw show."];
    case "done":
      return ["Done."];
    case "stopped":
      return [`Stopped${play.statusMessage ? `: ${headline(play.statusMessage, 100)}` : ""}.`];
    case "retired":
      return ["Retired."];
  }
}

/**
 * A command on as many lines as the pane needs, broken only at spaces outside quotes and with a trailing backslash, so
 * the lines still paste as one command.
 */
export function commandLines(command: string, width: number): string[] {
  const words = command.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'])+|\S+/g) ?? [command];
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + 1 + word.length + 2 > width) {
      lines.push(`${line} \\`);
      line = `  ${word}`;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}

/** Where a finished play's files for the person are, from the factory's folder: its README, or else the folder. */
function deliverables(f: Factory, play: PlayState): string | null {
  const dir = join(playDir(f, play), "deliverables");
  const readme = join(dir, "README.md");
  return existsSync(readme) ? relative(f.root, readme) : existsSync(dir) ? relative(f.root, dir) : null;
}

/**
 * The play's live view (the viewer pane). A glanceable status, not a transcript: where the play is, what it
 * needs now, the open questions one line each, and recent activity in plain words, fitted to the pane.
 * Full text lives in gw questions and gw show. The OpenTUI board replaces this in S3.
 */
export function renderPlay(f: Factory, play: PlayState, opts: { color?: boolean; driving?: boolean; width?: number; height?: number } = {}): string {
  const c = opts.color === false ? Object.fromEntries(Object.keys(C).map((k) => [k, ""])) as typeof C : C;
  const width = opts.width ?? termWidth();
  const height = opts.height ?? (process.stdout.rows || 40);
  const ref = refString(play);
  /** Prose wrapped to the pane, continuation lines hanging under the text (never cut with "…"). */
  const hang = (lead: string, text: string) => wrapHanging(text, width - lead.length).map((l, i) => (i ? " ".repeat(lead.length) : lead) + l);
  /** A label and the command it introduces: one line when it fits, else the command alone on the next, so it never breaks mid-word. */
  const withCommand = (label: string, command: string) => (`  ${label} ${command}`.length <= width ? [`  ${label} ${command}`] : [`  ${label}`, ...commandLines(command, width - 4).map((l) => `    ${l}`)]);
  const one = (text: string, indent = "") => `${indent}${truncate(text, width - indent.length)}`;
  const top: string[] = [];
  // With color (a terminal), the ref is a gw:// link: Ctrl-click focuses the play (the plugin's link handler).
  top.push(`${c.bold}${opts.color === false ? one(ref) : hyperlink(playUrl(ref), one(ref))}${c.reset}`);
  top.push(...wrapHanging(play.idea, width).map((l) => `${c.dim}${l}${c.reset}`), "");
  const run = play.status === "running" ? inspectRun(f, play, { ps: false }) : undefined;
  const died = run?.state === "stale" ? run.reason : undefined;
  const cells = stageCells(play, Boolean(died));
  const cellTone = (x: string) => (x === "✓" ? c.green : x === "◐" ? c.cyan : x === "?" || x === "⛨" ? c.yellow : x === "✗" || x === "⊘" ? c.red : c.dim);
  const strip = cells.map((x) => `${cellTone(x)}${x === " " ? "·" : x}${c.reset}`).join("");
  top.push(`${strip} ${truncate(stageWords(play, cells, width - cells.length - 1), width - cells.length - 1)}`);
  // The legend, where the pane has room for it on one line.
  const legend = STRIP_LEGEND.join("  ");
  if (legend.length <= width) top.push(`${c.dim}${legend}${c.reset}`);
  const glyph = STATUS_GLYPH[died ? "manual" : play.status];
  // A gate its approval would refuse reads "replan needed", in red: there's nothing to review (ORCHID-565/569).
  const replan = gateReplan(f, play);
  const tone = replan || died || ["manual", "blocked"].includes(play.status) ? c.red : ["waiting_human", "gate"].includes(play.status) ? c.yellow : c.green;
  top.push("", `${tone}${one(`${glyph} ${stageDef(play.stage).title} · ${statusCell(play, replan, run, gateBNeeds(f, play)?.short)}`)}${c.reset}`);
  const priced = creditEstimate(f, play);
  const { total: spent, assumed: unshown } = spentCredits(f, play);
  const facts = [play.blueprint ? `blueprint ${play.blueprint}` : null, priced?.total == null ? "cost per run not known yet" : `cost ${creditsShort(priced)}`, `${spent} credit${spent === 1 ? "" : "s"} spent${unshown ? ` (${unshown} assumed)` : ""}`].filter(Boolean).join(" · ");
  top.push(...wrapHanging(facts, width).map((l) => `${c.dim}${l}${c.reset}`));

  const questions = loadQuestions(f, play);
  const open = openQuestions(questions);
  const maestro = Boolean(opts.driving && f.config.herdr.maestro);
  const assumed = assumedAnswers(questions);
  const byAgent = assumed.filter((x) => x.answeredBy === "agent").length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const assumedCount = `${plural(assumed.length, "assumed answer")} (${byAgent} by the agent, ${plural(assumed.length - byAgent, "default")})`;
  const change = changeAssumed(f, play);
  const now: string[] = ["", `${c.bold}Now${c.reset}`];
  for (const l of nowLines(f, play, open.length, maestro, died)) now.push(...wrap(l, width, "  "));
  // Whole: it may end with what to do.
  if (play.attention) now.push(...wrap(`! ${play.attention}`, width, "  ").map((l) => `${c.yellow}${l}${c.reset}`));
  const step = humanNext(play, nextStep(f, play));
  for (const { words, file } of unsentWords(f, play).slice(0, 1)) {
    const what = words === null ? "You had typed something to a stage's agent and not sent it when its pane closed. It looks like it holds a password or key, so it isn't shown here." : `You hadn't sent this to a stage's agent when its pane closed: "${truncate(oneLine(words), 300)}"`;
    now.push(...wrap(`${what} It's kept in ${file}.`, width, "  "));
  }
  if (play.status === "done") {
    const made = deliverables(f, play);
    if (made) now.push(...withCommand("deliverables:", made));
  }
  // A command is never cut: it has to paste whole.
  if (step) now.push(...withCommand("next:", step.command).map((l) => l.replace("next:", `${c.dim}next:${c.reset}`)));

  // Each section with the command that shows all of it, for the overflow line when the pane cuts it short.
  const sections: Array<{ lines: string[]; more: string; unit: string }> = [];
  if (open.length) {
    const answered = personAnswers(questions);
    const asking = askingNow(f, play, questions);
    const heading = `Questions ${open.length} open${answered.length ? ` · ${answered.length} answered` : ""}${assumed.length ? ` · ${assumedCount}` : ""}`;
    const q: string[] = ["", ...wrapHanging(heading, width, "  ").map((l, i) => (i ? `${c.dim}${l}${c.reset}` : `${c.bold}Questions${c.reset}${c.dim}${l.slice("Questions".length)}${c.reset}`))];
    // In id order: what you answered (your words), the one being asked now, then the rest.
    const byId = [...answered, ...open].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    for (const x of byId) {
      if (x.status === "answered") q.push(`  ${c.green}✓ ${x.id}${c.reset} ${c.dim}${truncate(x.answer ?? "", width - x.id.length - 5)}${c.reset}`);
      else if (x.id === asking) q.push(...hang(`→ ${x.id} `, x.question).map((l) => `${c.yellow}${l}${c.reset}`));
      else q.push(...hang(`  ${x.id} `, x.question).map((l) => l.replace(x.id, `${c.cyan}${x.id}${c.reset}`)));
    }
    q.push(...withCommand("all of them, with defaults:", `gw questions ${ref}`).map((l) => `${c.dim}${l}${c.reset}`));
    if (assumed.length && change) q.push(...withCommand("change an assumed one:", change).map((l) => `${c.dim}${l}${c.reset}`));
    sections.push({ lines: q, more: `gw questions ${ref}`, unit: "line" });
    const reading = currentReading(f, play);
    if (reading) sections.push({ lines: ["", `${c.bold}How the agent read your idea${c.reset}`, ...readingLines(reading).flatMap((l) => hang("  ", l.trim()))], more: `gw show ${ref}`, unit: "line" });
  }
  const stopped = stoppedOn(f, play);
  if (stopped.length) {
    const r = ["", `${c.bold}${stageDef(play.stage).title} needs your ruling${c.reset}`];
    for (const x of stopped) r.push(...hang(`  ${x.id} `, `${x.text}${x.earlier ? " (raised on an earlier draft and still unruled)" : ""}`).map((l) => l.replace(x.id, `${c.cyan}${x.id}${c.reset}`)));
    r.push(`  ${c.dim}accept them all:${c.reset}`, `    gw accept ${ref} --comment "<ruling>"`);
    if (!noBuildLoopLeft(f, play)) {
      r.push(`  ${c.dim}or fix them all:${c.reset}`, `    gw accept ${ref} --fix all --comment "<ruling>"`);
      // The Build-fixable failures alone, with no ruling on the findings above (#160).
      const fixable = (() => {
        try {
          // An id that also names a needs-a-human finding would rule on it: only the purely Build-fixable ones.
          return buildFixableFindings(f, play).map((x) => x.id).filter((id) => !stopped.some((x) => x.id === id));
        } catch {
          return [];
        }
      })();
      if (fixable.length) r.push(`  ${c.dim}or send only Build-fixable ${fixable.join(", ")} (rules on none of these):${c.reset}`, `    gw accept ${ref} --fix ${fixable.join(",")} --comment "<ruling>"`);
    }
    sections.push({ lines: r, more: `gw show ${ref}`, unit: "line" });
  }
  if (play.status === "gate") {
    const g = stageDef(play.stage).gate!;
    const tones = { heading: c.bold, dim: c.dim, good: c.green, bad: c.red, warn: c.yellow } as const;
    const r = ["", `${c.bold}Gate ${g}${c.reset} ${c.dim}${truncate(`review ${gateReviewFiles(f, play, g).join(", ")}`, width - 8)}${c.reset}`];
    // A line is cut to the width here, so the plan's text about a declared stop is only named, never shown in part.
    for (const l of gateReviewLines(f, play, g, null, { planLines: 0 })) r.push(`${l.tone ? tones[l.tone] : ""}${one(l.text, "  ")}${l.tone ? c.reset : ""}`);
    const pending = g === "A" ? pendingRulings(f, play) : { needsRuling: null, blocked: [] as Array<{ key: string; need: string }> };
    if (pending.needsRuling) r.push(`  ${c.yellow}The planner needs your ruling${c.reset} ${c.dim}(needs-ruling.md)${c.reset}`);
    for (const b of pending.blocked) r.push(`  ${c.red}✗${c.reset} ${truncate(`${b.key}: ${b.need}`, width - 4)}`);
    // Approving builds on the assumed answers: say how many, and how to change one, without listing them.
    if (assumed.length && change) r.push(...wrap(`${assumedCount} · change one:`, width, "  ").map((l) => `${c.yellow}${l}${c.reset}`), `    ${change}`);
    sections.push({ lines: r, more: `gw show ${ref}`, unit: "line" });
  }
  const activity: string[] = [];
  for (const e of readEvents(f, play)) {
    const said = activitySentence(e);
    if (said) activity.push(...wrapHanging(said, width - 8).map((l, i) => (i ? "        " : `  ${c.dim}${localTime(e.ts)}${c.reset} `) + l));
  }

  // Fit the pane: status, Now and the activity header always show; sections give way from the bottom,
  // questions are cut with a count, and activity keeps the most recent lines that fit.
  const fixed = top.length + now.length + 2;
  let room = Math.max(0, height - fixed - 3);
  const middle: string[] = [];
  for (const sec of sections) {
    if (room <= 0) break;
    if (sec.lines.length <= room) {
      middle.push(...sec.lines);
      room -= sec.lines.length;
    } else {
      const keep = Math.max(0, room - 1);
      const cut = sec.lines.length - keep;
      middle.push(...sec.lines.slice(0, keep), `  ${c.dim}${truncate(`… ${cut} more · ${sec.more}`, width - 2)}${c.reset}`);
      room = 0;
    }
  }
  const recent = activity.slice(-Math.max(2, Math.min(6, room + 2)));
  return [...top, ...now, ...middle, "", `${c.bold}Activity${c.reset}`, ...recent].join("\n");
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
  /**
   * How the driver hands over to updated code. Default: re-exec this process in place (same pid, same pane, same
   * command line) with process.execve. Tests pass a stub; after it returns, runWatch returns.
   */
  reload?: () => void;
  /** How long a changed install must stay unchanged before the driver reloads it (default 10 s). */
  settleMs?: number;
  /** For tests: what the driver calls to move the play on (default: the engine's advance). */
  advance?: typeof advance;
  /** When the driver closes the old windows nobody uses (default 20 s after it starts: a Herdr that restarted has its shells up by then). */
  tidyAfterMs?: number;
}

const TIDY_AFTER_MS = 20_000;

/** The wait for a reload in one line, for the play's activity and Herdr's agent list (which keeps 200 characters). */
const reloadWaitsFor = (file: string) => `Waiting to load the updated Greenware: delete ${file}`;

/** How long a changed install must stay unchanged before a driver reloads it: a checkout's pull lands before its bun install. */
export const RELOAD_SETTLE_MS = 10_000;

/**
 * The argv a reloading driver execs: Bun, its own flags, then the same script and arguments. Bun keeps its flags in
 * execArgv, not argv, so they are passed on explicitly; the driver runs in the play folder, which stage agents
 * write, so the reloaded Bun never reads a bunfig.toml (its preload runs code) or .env from there (ORCHID-332). The
 * new copy's own empty runtime config is pinned when it ships one.
 */
export function reloadArgv(argv: readonly string[], execArgv: readonly string[], root: string = PACKAGE_ROOT): string[] {
  const config = join(root, "src", "runtime.bunfig.toml");
  const kept: string[] = [];
  const given: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const a = execArgv[i]!;
    if (a === "--no-env-file") continue;
    if (/^(?:--config|-c)=/.test(a)) given.push(a);
    else if (a === "--config" || a === "-c") given.push(`--config=${execArgv[++i] ?? ""}`);
    else kept.push(a);
  }
  const pinned = existsSync(config) ? [`--config=${config}`] : given;
  return [argv[0] ?? process.execPath, ...kept, ...pinned, "--no-env-file", ...argv.slice(1)];
}

/** Replace this process with a fresh one running the same command (`gw watch <ref> --drive`) on the code installed now. */
function execSelf(): void {
  if (typeof process.execve !== "function") throw new Error("this Bun has no process.execve");
  process.execve(process.execPath, reloadArgv(process.argv, process.execArgv), process.env);
}

/**
 * The viewer/driver loop that runs in a play's root pane:
 * render the play, mirror it into Herdr's chrome (reporter.ts: sidebar row, titles, toasts), and (when driving)
 * advance the engine whenever the play is ready.
 *
 * One process drives a play: it reports in first (lease.ts claimDriver) and until it ends no other window does more than
 * show the play. One whose tab was opened anew meanwhile stops, so a window that wakes up late never runs the play twice.
 */
export async function runWatch(f: Factory, ref: PlayRef, o: WatchOptions): Promise<void> {
  const driving = o.drive;
  let driver: Lease | null = null;
  let canSuspend = driving ? noSuspend() : null;
  const began = Date.now();
  let tidied = false;
  let last = "";
  let advancing: Promise<unknown> | null = null;
  let tidying: Promise<void> | null = null;
  let mail: MaestroMail | null = null;
  let reloadFailed = false; // a failed reload stops this driver starting stages (ORCHID-289)
  // Why the updated code can't load yet (ORCHID-720). Until it can, this driver starts no stage: the play waits, as it is.
  let reloadWaits: { file: string; why: string } | null = null;
  const waitsOn = () => reloadWaits?.file;
  let driverError: Error | null = null; // an advance() that failed outside the engine's own handling stops the driver
  let shown: PlayState | null = null; // as last read
  // In a play's tab, gw's command stays in the pane's history: once this viewer has ended, that line and the prompt after it
  // say that nobody typed there since (backAtPrompt). So what the pane shows is scrolled up, not wiped, before the first
  // screen and whenever the size changed: a pane that grows takes lines back from its history.
  let drawnAt = "";
  let again = false; // read on the next tick though no file moved: a run ended, or what stops this driver changed
  // A run whose process died moves no file, so a running play's lease is looked at every time (not this driver's own).
  const run = () => (shown?.status === "running" && !advancing ? runAsRead(f, shown, { ps: false }).state : "");
  // Nor does a wait that ends, so a driver asks that every time too. It costs a look at the clock until then.
  const goes = () => (driving && !advancing && shown !== null && shown.status !== "running" && goesOnByItself(f, shown) ? "goes on" : "");
  // The pane's size too: the view is fitted to it.
  const changes = new Changes((see) => seePlay(see, f, ref), () => `${process.stdout.columns}x${process.stdout.rows} ${run()} ${goes()}`);
  let socket: string | undefined;
  const chrome = o.herdr && o.paneId ? new ChromeReporter(f, o.herdr, o.paneId, { resume: o.resume, socketPath: () => (socket ??= o.herdr!.socketPath()) }) : null;
  const tick = async (mayAdvance: boolean, n: number) => {
    const play = loadPlay(f, ref);
    shown = play;
    const open = openQuestions(loadQuestions(f, play)).length;
    const said = playNow(f, play); // Gate B's opening line, whichever Greenware brought the play here
    mail?.read(maestroMessage(f, said, open));
    const priced = creditEstimate(f, play);
    // A gate or a question is still what the play needs first; the wait matters once the next stage could start.
    const own: Attention = driving && reloadWaits && play.status === "ready" ? { state: "blocked", message: reloadWaitsFor(reloadWaits.file) } : attentionFor(said, open, priced ? creditsShort(priced) : undefined);
    // Claude Code's sign-in and trust screens look idle to Herdr, and the maestro can't say anything before them.
    const att: Attention = mail?.held && mail.needsPerson && own.state !== "blocked" ? { state: "blocked", message: mail.held } : own;
    chrome?.tick(said, att, creditsToken(priced?.total, priced?.atLeast), n);
    const waits = [reloadWaits?.why, mail?.held].flatMap((why) => (why ? wrap(why, termWidth()) : []));
    const screen = [renderPlay(f, said, { driving, ...(waits.length ? { height: (process.stdout.rows || 40) - waits.length - 1 } : {}) }), ...(waits.length ? ["", ...waits.map((l) => `${C.yellow}${l}${C.reset}`)] : [])].join("\n");
    const size = `${process.stdout.columns}x${process.stdout.rows}`;
    if (screen !== last || (driving && size !== drawnAt)) {
      (o.render ?? ((s) => process.stdout.write(`${driving && size !== drawnAt ? "\n".repeat(process.stdout.rows || 0) : ""}\x1b[H\x1b[2J${s}\n`)))(screen);
      drawnAt = size;
      last = screen;
    }
    // The driver keeps the tab's layout: a stage's pane goes once its agent ended, or the play has moved past it.
    if (driver && o.herdr && play.herdr.stagePaneId && !advancing && !tidying) {
      // Herdr unreachable: the pane stays until the next look or the next stage.
      tidying = tidyStagePane(f, o.herdr, ref).then(() => {}, () => {}).finally(() => {
        tidying = null;
        if (play.status === "ready") again = true; // the next stage waited for the pane's place
      });
    }
    const goesOn = goesOnByItself(f, play); // a wait that is over, or a login that works again
    if (mayAdvance && driver && ((goesOnUnasked(f, play) && !pendingWait(play)) || (goesOn && play.status !== "running")) && !advancing && !tidying && !reloadFailed && !reloadWaits) {
      if (goesOn && pendingWait(play)) {
        // The wait may have lasted days: what the person set meanwhile holds for this try.
        try {
          readSettingsAgain(f, ref);
        } catch (e) {
          try {
            withPlayLease(f, ref, () => {
              const now = loadPlay(f, ref);
              if (sameWait(play, now)) stopWaiting(f, now, (e as Error).message); // else someone moved it on
            });
          } catch (x) {
            if (!(x instanceof PlayBusyError)) throw x;
          }
          void tellAboutWait(f, ref);
          return;
        }
      }
      advancing = (o.advance ?? advance)(f, ref, goesOn ? { mayGoOn: stillGoesOn(f) } : {})
        .catch((e) => {
          // Another process runs it (or took it over): this viewer keeps watching.
          if (e instanceof PlayBusyError || e instanceof RunSupersededError) return;
          // Anything else stops this driver cleanly (no unhandled rejection, no stack in the pane): the error goes
          // to gw logs, the loop ends, and `gw herdr open` sees a dead viewer and starts it again (ORCHID-564).
          driverError = e instanceof Error ? e : new Error(String(e));
          appendEvent(f, ref, "note", { driver: "stopped", error: driverError.message.slice(0, 2000), stack: driverError.stack?.slice(0, 4000) ?? null });
        })
        .then(() => tellAboutWait(f, ref))
        .finally(() => {
          advancing = null;
          again = true;
        });
    }
  };
  // `gw update` replaces the code under a long-running driver (ORCHID-289). Between stages, once the new copy has
  // settled, the driver re-execs itself in place so the play's next stage runs on the new code. Never mid-stage.
  const loaded = LOADED_CODE;
  let seen: { stamp: CodeStamp; since: number } | null = null;
  const reloadIfUpdated = (): boolean => {
    if (!loaded || reloadFailed || advancing || tidying) return false;
    const now = codeStamp();
    if (!now || updateInProgress()) {
      seen = null; // a wait for an earlier update stays: this driver's code is still the old one
      return false;
    }
    if (sameStamp(now, loaded)) {
      seen = null;
      reloadWaits = null;
      return false;
    }
    if (!seen || !sameStamp(seen.stamp, now)) seen = { stamp: now, since: Date.now() };
    if (Date.now() - seen.since < (o.settleMs ?? RELOAD_SETTLE_MS)) return false;
    // A run this process still holds (advance() releasing its lease) waits for the next tick.
    const lease = inspectRun(f, loadPlay(f, ref)).lease;
    if (lease && lease.pid === process.pid && onThisHost(lease)) return false;
    const change = `${stampLabel(loaded)} → ${stampLabel(now)}`;
    // The new Bun starts in this folder, the play's own. Over a tsconfig.json there it doesn't start: this driver stays
    // up on the code it has and looks again on every tick, so deleting the file is all a person does.
    const config = playConfigFile(process.cwd());
    if (config) {
      const why = playConfigMessage(config, `and this tab loads the updated Greenware by itself${driving ? ". The play is safe; its next stage waits until then" : ""}`);
      if (driving && config !== reloadWaits?.file) appendEvent(f, ref, "note", { reload: "waiting", change, file: config });
      reloadWaits = { file: config, why };
      return false;
    }
    reloadWaits = null;
    if (driving) appendEvent(f, ref, "note", { reload: change, from: loaded.version, to: now.version });
    // The new copy is this same process, and reports in itself.
    driver?.release();
    driver = null;
    canSuspend?.();
    try {
      (o.reload ?? execSelf)();
      return true;
    } catch (e) {
      canSuspend = driving ? noSuspend() : null;
      // Stop starting stages: the engine's version check catches a changed version, but not a pull that keeps it,
      // so this driver keeps watching on the old code and the person restarts the pane (the note says why).
      reloadFailed = true;
      if (driving) appendEvent(f, ref, "note", { reload: "failed", change, error: (e as Error).message.slice(0, 300) });
      return false;
    }
  };
  const wantMaestro = Boolean(driving && o.herdr && o.paneId && f.config.herdr.maestro);
  let maestroTried = false;
  let lost = false; // another window took the play over: this one drives it no more, whatever becomes of that one
  const replaced = () => driving && !advancing && !tidying && (lost || Boolean(o.herdr && o.paneId && superseded(o.herdr, loadPlay(f, ref), o.paneId)));
  try {
    for (let n = 0; o.maxTicks === undefined || n < o.maxTicks; n++) {
      const moved = changes.due();
      // Paused all the same (kill -STOP), and another window took the play over meanwhile.
      if (driver && !driver.held()) {
        driver = null;
        lost = driverOf(f, ref) !== null;
        again = true;
      }
      // Now and then the claim itself is tried: only that sees a reused pid everywhere, and it may start a `ps`.
      const free = driving && !driver && (n % 30 === 0 || !driverOf(f, ref, { ps: false }));
      if ((moved || again || free) && replaced()) {
        console.log(`${refString(ref)} runs in its other tab now, so this window stopped. You can close it.`);
        if (o.herdr && o.paneId) titleOldWindow(o.herdr, ref, o.paneId);
        return;
      }
      if (free && (driver = claimDriver(f, ref))) {
        recoverIfStale(f, ref);
        again = true;
      }
      const read = moved || again;
      // The first tick only renders; the maestro starts before any stage, so stage panes open in the right column, under the viewer.
      const mayAdvance = driver !== null && (maestroTried || !wantMaestro);
      if (read) {
        again = false;
        await tick(mayAdvance, n);
      } else chrome?.idle(n);
      // After a read too: recoverIfStale also sees a reused pid, which run() can't everywhere.
      if (mayAdvance && !advancing && (read || (run() === "stale" && !diedLongAgo(shown!, runAsRead(f, shown!, { ps: false }))))) recoverIfStale(f, ref);
      if (driverError || terminalGone()) break;
      if (await mail?.deliver(n)) again = true;
      const waited = waitsOn();
      if (n > 0 && reloadIfUpdated()) return;
      if (waitsOn() !== waited) again = true;
      if (driver && wantMaestro && !maestroTried) {
        maestroTried = true;
        try {
          const maestro = await ensureMaestro(f, o.herdr!, loadPlay(f, ref), o.paneId!);
          mail = new MaestroMail(f, o.herdr!, ref, maestro);
          if (chrome) chrome.maestroPaneId = maestro.paneId;
        } catch (e) {
          // The play runs without one: stages split off the viewer as before.
          appendEvent(f, ref, "note", { maestro: "failed to start", error: (e as Error).message.slice(0, 300) });
        }
        again = true;
        continue;
      }
      if (driver && o.herdr && !tidied && Date.now() - began >= (o.tidyAfterMs ?? TIDY_AFTER_MS)) {
        tidied = true;
        try {
          tidyLeftWindows(f, o.herdr, ref.client);
        } catch {
          /* Herdr unreachable: at the next start */
        }
      }
      await Bun.sleep(o.intervalMs ?? 1000);
    }
    // A closed window too: the run goes on, stage after stage, until the play needs a person. advance() releases the lease.
    if (tidying) await tidying;
    if (advancing) await advancing;
    if (driverError) {
      const name = refString(ref);
      const line = (driverError as Error).message.split("\n")[0]!.slice(0, 300);
      throw new FactoryError(`The driver for ${name} stopped: ${line}. gw logs ${name} has the details; gw herdr open ${name} starts it again.`);
    }
  } finally {
    canSuspend?.();
    driver?.release();
  }
}
