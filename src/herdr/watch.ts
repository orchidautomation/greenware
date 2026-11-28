import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATUS_GLYPH, stageCells } from "../cli/board.ts";
import { advance } from "../core/engine.ts";
import type { Factory } from "../core/factory.ts";
import { readJson } from "../core/fsutil.ts";
import { PIPELINE, STAGE_SHORT, stageDef } from "../core/pipeline.ts";
import { appendEvent, loadPlay, loadReading, type PlayRef, playDir, readEvents, readingLines, refString, setStatus } from "../core/play.ts";
import { loadQuestions, openQuestions } from "../core/questions.ts";
import { Contract, type PlayState } from "../core/schemas.ts";
import type { AgentStatus, Herdr } from "./cli.ts";
import { pendingRulings } from "../core/gates.ts";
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
export function creditsToken(estimated: number | null | undefined): string {
  return estimated === null || estimated === undefined ? "?" : String(Math.round(estimated * 10) / 10);
}

export function attentionFor(play: PlayState, openCount: number): Attention {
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
      const est = play.spend.estimatedCredits;
      return { state: "blocked", message: play.statusMessage ?? `Gate ${g}: approve or reject${est !== null ? ` · ~${est} cr/run` : ""}` };
    }
    case "manual":
      return { state: "blocked", message: `Needs you: ${play.statusMessage ?? "stage failed"}` };
    case "blocked":
      return { state: "blocked", message: play.statusMessage ?? "blocked" };
    case "done":
      return { state: "idle", message: "done" };
    case "stopped":
      return { state: "idle", message: play.statusMessage ?? "stopped" };
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One driver per play: the engine must never run the same play twice at once. */
export function acquireDriverLock(f: Factory, ref: PlayRef): boolean {
  const lock = join(playDir(f, ref), ".driver.lock");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8").trim());
    if (pid && pid !== process.pid && pidAlive(pid)) return false;
  }
  writeFileSync(lock, String(process.pid));
  return true;
}

export function releaseDriverLock(f: Factory, ref: PlayRef): void {
  const lock = join(playDir(f, ref), ".driver.lock");
  if (existsSync(lock) && readFileSync(lock, "utf8").trim() === String(process.pid)) rmSync(lock);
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
  lines.push(stageCells(play).map((x) => x.padEnd(3)).join(" "));
  lines.push("");
  const glyph = STATUS_GLYPH[play.status];
  const tone = ["waiting_human", "gate"].includes(play.status) ? c.yellow : ["manual", "blocked"].includes(play.status) ? c.red : c.green;
  lines.push(`${tone}${glyph} ${stageDef(play.stage).title} · ${play.status}${c.reset}${play.statusMessage ? `  ${play.statusMessage}` : ""}`);
  if (play.attention) lines.push(`${c.yellow}! ${play.attention}${c.reset}`);
  lines.push(`${c.dim}blueprint: ${play.blueprint ?? "-"} · credits est/run: ${play.spend.estimatedCredits === null ? "unknown" : Math.round(play.spend.estimatedCredits * 10) / 10} · spent in tests: ${Math.round(play.spend.actualCredits * 10) / 10} · build loops: ${play.buildLoops}${c.reset}`, "");

  const open = openQuestions(loadQuestions(f, play));
  if (open.length) {
    const reading = loadReading(f, play);
    if (reading) {
      lines.push(`${c.bold}How the agent read your idea${c.reset}`, ...readingLines(reading).map((l) => `  ${l}`));
      lines.push(`  ${c.dim}wrong? gw answer ${refString(play)} reading "what it should be"${c.reset}`, "");
    }
    lines.push(`${c.bold}Questions for you${c.reset}`);
    for (const q of open) lines.push(`  ${c.cyan}${q.id}${c.reset} [${q.priority}] ${q.question}`, `     ${c.dim}default: ${q.default}${c.reset}`);
    lines.push(`  ${c.dim}answer: gw answer ${refString(play)} Q1 "…"   ·   accept defaults: gw answer ${refString(play)} --defaults${c.reset}`, "");
  }
  if (play.status === "gate") {
    const g = stageDef(play.stage).gate;
    lines.push(`${c.bold}Gate ${g}: review${c.reset}  ${g === "A" ? `${dir}/spec.md · plan.md · workflow.mmd` : `${dir}/verification.md · audit.md · workflow.built.mmd`}`);
    if (g === "B" && play.statusMessage) lines.push(`  ${play.statusMessage}`);
    const cp = join(dir, "contract.json");
    if (existsSync(cp)) {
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
    const ruled = pending.needsRuling || pending.blocked.length ? ` --comment "<your rulings>"` : "";
    lines.push(`  ${c.dim}gw approve ${refString(play)} --gate ${g}${ruled}   ·   gw reject … --comment "what to change"${g === "A" ? " [--approve]" : ""}${c.reset}`, "");
  }
  lines.push(`${c.bold}Activity${c.reset}`);
  for (const e of readEvents(f, play).slice(-10)) {
    const d = e.data as Record<string, unknown>;
    const detail =
      e.type === "agent.tool" ? `${String(d.name)} ${JSON.stringify(d.input ?? {}).slice(0, 70)}` : e.type === "clay.call" ? `clay ${(d.args as string[] | undefined)?.join(" ").slice(0, 60)} → ${String(d.exitCode)}` : JSON.stringify(d).slice(0, 80);
    lines.push(`  ${c.dim}${e.ts.slice(11, 19)}${c.reset} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(15)} ${detail}`);
  }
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
  const driving = o.drive && acquireDriverLock(f, ref);
  if (driving) {
    // A play left "running" with no live driver was interrupted (pane closed, Herdr restarted): resume it.
    const p = loadPlay(f, ref);
    if (p.status === "running") setStatus(f, { ...p, attention: undefined }, "ready", `Resumed ${stageDef(p.stage).title} after an interrupted run`);
  }
  let last = "";
  let lastState: Attention | null = null;
  let advancing: Promise<unknown> | null = null;
  let maestro: MaestroHandle | null = null;
  let maestroKey: string | null | undefined; // undefined: nothing observed yet
  const tellMaestro = (play: PlayState, open: number) => {
    if (!maestro || !o.herdr) return;
    const m = maestroMessage(play, open);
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
    const att = attentionFor(play, open);
    if (o.herdr && o.paneId && (att.state !== lastState?.state || att.message !== lastState?.message)) {
      try {
        o.herdr.reportAgent(o.paneId, { source: SOURCE, agent: AGENT_LABEL, state: att.state, message: att.message, resume: o.resume });
        o.herdr.reportPaneMetadata(o.paneId, {
          source: SOURCE,
          title: refString(play),
          tokens: { stage: STAGE_SHORT[play.stage], status: play.status, credits: creditsToken(play.spend.estimatedCredits) },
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
    if (mayAdvance && driving && play.status === "ready" && !advancing) {
      advancing = advance(f, ref).finally(() => {
        advancing = null;
      });
    }
  };
  const wantMaestro = Boolean(driving && o.herdr && o.paneId && f.config.herdr.maestro);
  try {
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
    if (advancing) await advancing;
  } finally {
    if (driving) releaseDriverLock(f, ref);
  }
}
