/**
 * What Herdr's chrome says about a play (ORCHID-278): the sidebar row, the pane titles, the window title,
 * the toasts and the client's workspace token. Pure: a play's state in, words out. The viewer
 * (watch.ts) reports them; the config rows that show them come from herdr-config.ts.
 *
 * One meaning per color everywhere: amber needs you, red stopped, green done, blue working, cyan ids and
 * links, dim secondary. The words carry the meaning on their own (Herdr's rules color by text).
 */
import { headline } from "../cli/format.ts";
import { isHeld, movingFrom } from "../core/hold.ts";
import { stageDef } from "../core/pipeline.ts";
import { refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";

export type Tone = "needs" | "stopped" | "done" | "working" | "quiet";

/** Herdr sidebar colors (strict #RRGGBB), one per tone. */
export const TONE_COLOR = { needs: "#f9e2af", stopped: "#f38ba8", done: "#a6e3a1", working: "#89b4fa", ids: "#89dceb" } as const;

/** The question counts a play's chrome needs. */
export interface QuestionCounts {
  open: number;
  /** The question the maestro is asking now (Q3), when it is asking one. */
  asking?: string | null;
}

export interface PlayChrome {
  ref: string;
  /** Herdr's display name for the pane: "acme · la-01". */
  displayName: string;
  /** The short state: "Gate A", "3 questions", "stopped", "Plan". */
  state: string;
  tone: Tone;
  /** The stage's title ("Clarify"). */
  stage: string;
  /** The board (viewer) pane's title: "acme/la-01 · Gate A · needs you". */
  boardTitle: string;
  /** The maestro pane's title: "maestro · asking Q3 · 2 open". */
  maestroTitle: string;
  /** The terminal window's title while this play is focused. */
  windowTitle: string;
  /** Herdr's state labels: the text shown for each agent status instead of "blocked" or "working". */
  stateLabels: Record<string, string>;
  /** Pane tokens the sidebar rows read ($gw_name, $gw_stage, $gw_state). */
  tokens: Record<string, string>;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The short state and its tone. The words decide the sidebar color (see sidebarRows). */
export function chromeState(play: PlayState, q: QuestionCounts): { state: string; tone: Tone } {
  const title = stageDef(play.stage).title;
  if (play.attention && !["done", "stopped", "retired"].includes(play.status)) return { state: "needs you", tone: "needs" };
  switch (play.status) {
    case "running":
      return { state: title, tone: "working" };
    case "ready":
      return { state: `${title} next`, tone: "working" };
    case "waiting_human":
      if (isHeld(play)) return { state: movingFrom(play) ? "unfinished move" : "which client?", tone: "needs" };
      return play.stage === "plan" ? { state: "suppression lists", tone: "needs" } : { state: plural(q.open, "question"), tone: "needs" };
    case "gate":
      return { state: `Gate ${stageDef(play.stage).gate}`, tone: "needs" };
    case "manual":
      return { state: "stopped", tone: "stopped" };
    case "blocked":
      return { state: "blocked", tone: "stopped" };
    case "done":
      return { state: "done", tone: "done" };
    case "stopped":
      return { state: "stopped", tone: "stopped" };
    case "retired":
      return { state: "retired", tone: "quiet" };
  }
}

function maestroTitle(play: PlayState, q: QuestionCounts, state: string, tone: Tone): string {
  if (play.status === "waiting_human" && play.stage !== "plan" && q.open > 0) {
    return q.asking ? `maestro · asking ${q.asking} · ${q.open} open` : `maestro · ${plural(q.open, "question")}`;
  }
  if (play.status === "gate") return `maestro · ${state} review`;
  if (tone === "stopped") return "maestro · stopped";
  if (tone === "done") return "maestro · done";
  return "maestro";
}

export function playChrome(play: PlayState, q: QuestionCounts): PlayChrome {
  const ref = refString(play);
  const { state, tone } = chromeState(play, q);
  const stage = stageDef(play.stage).title;
  const suffix = tone === "needs" && state !== "needs you" ? " · needs you" : tone === "working" ? " · working" : "";
  return {
    ref,
    displayName: `${play.client} · ${play.id}`,
    state,
    tone,
    stage,
    boardTitle: `${ref} · ${state}${suffix}`,
    maestroTitle: maestroTitle(play, q, state, tone),
    windowTitle: `Greenware · ${ref} · ${state}`,
    // Herdr shows these instead of its own status word; "working" stays the stage that runs.
    stateLabels: { blocked: state, working: tone === "working" ? state : stage, idle: state, done: state },
    tokens: { gw_name: `${play.client} · ${play.id}`, gw_stage: stage, gw_state: state },
  };
}

/** What a toast compares: the play as the viewer last reported it. */
export interface ToastSnapshot {
  status: PlayState["status"];
  stage: PlayState["stage"];
  open: number;
  attention: string | null;
}

export function toastSnapshot(play: PlayState, open: number): ToastSnapshot {
  return { status: play.status, stage: play.stage, open, attention: play.attention ?? null };
}

export interface Toast {
  title: string;
  body: string;
  sound: "request" | "done" | "none";
}

const STOPPED = new Set(["manual", "blocked"]);

/**
 * The toast for a change between two snapshots, or null. Nothing on the first look (the viewer just
 * started: the state isn't news), and once per transition: new questions, Gate A, Gate B, stopped, done.
 */
export function toastFor(prev: ToastSnapshot | null, next: ToastSnapshot, ref: string, statusMessage?: string | null): Toast | null {
  if (!prev) return null;
  const moved = prev.status !== next.status || prev.stage !== next.stage;
  if (next.attention && next.attention !== prev.attention) return { title: `Needs you · ${ref}`, body: headline(next.attention, 120), sound: "request" };
  if (next.status === "gate" && moved) {
    const g = stageDef(next.stage).gate;
    return { title: `Gate ${g} · ${ref}`, body: g === "A" ? "Review the plan and its cost, then approve or reject." : "Review what was built and verified, then publish or reject.", sound: "request" };
  }
  if (next.status === "waiting_human") {
    if (next.stage === "plan") return moved ? { title: `Suppression lists · ${ref}`, body: headline(statusMessage ?? "The plan needs a suppression list saved.", 120), sound: "request" } : null;
    const added = moved ? next.open : next.open - prev.open;
    if (added > 0) return { title: `${plural(added, "new question")} · ${ref}`, body: `${plural(next.open, "question")} waiting: press the inbox key or run gw answer.`, sound: "request" };
    return null;
  }
  if (STOPPED.has(next.status) && !STOPPED.has(prev.status)) return { title: `Stopped · ${ref}`, body: headline(statusMessage ?? "A stage failed. The reason is in gw show.", 120), sound: "request" };
  if (next.status === "done" && prev.status !== "done") return { title: `Done · ${ref}`, body: "The play finished.", sound: "done" };
  return null;
}

/** Plays that need a person right now. */
export function needsPerson(play: PlayState): boolean {
  return Boolean(play.attention) || ["waiting_human", "gate", "manual", "blocked"].includes(play.status);
}

/** A client workspace's token: "2 waiting · 5 plays", or "5 plays" when nothing waits. Retired plays don't count; a damaged one waits for a person, as in the inbox. */
export function clientToken(plays: PlayState[], damaged: string[] = []): string {
  const live = plays.filter((p) => p.status !== "retired");
  const waiting = new Set([...live.filter(needsPerson).map(refString), ...damaged]).size;
  const count = plural(new Set([...live.map(refString), ...damaged]).size, "play");
  return waiting ? `${waiting} waiting · ${count}` : count;
}

/** The link a board puts on a play's ref; Ctrl-click runs the plugin's link handler (`gw herdr focus`). */
export function playUrl(ref: string): string {
  return `gw://play/${ref}`;
}

/** An OSC 8 hyperlink around `text` (terminals without OSC 8 show the text alone). */
export function hyperlink(url: string, text: string): string {
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/**
 * The play a clicked link names: `gw://play/acme/la-01`, `gw://acme/la-01`, or a bare `acme/la-01`.
 * Null for anything else (the handler then says what it can open).
 */
export function refFromLink(link: string): string | null {
  const s = link.trim();
  const pair = "([a-z0-9][a-z0-9_-]*)\\/([a-z0-9][a-z0-9_.-]*)";
  const shape = s.startsWith("gw://play/") ? `^gw:\\/\\/play\\/${pair}\\/?$` : s.startsWith("gw://") ? `^gw:\\/\\/${pair}\\/?$` : `^${pair}$`;
  const m = new RegExp(shape, "i").exec(s);
  return m ? `${m[1]}/${m[2]}` : null;
}
