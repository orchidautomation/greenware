import { gateReplan, type PlayDamage } from "../core/gate-replan.ts";
import { gateBNeeds } from "../core/owed.ts";
import type { Factory } from "../core/factory.ts";
import { inOnePass } from "../core/hold.ts";
import { playDamage } from "../core/inbox.ts";
import { inspectRun, unrun } from "../core/lease.ts";
import { nextStep, pausedStep } from "../core/next.ts";
import { PIPELINE, pipelineFor, stageDef } from "../core/pipeline.ts";
import { refString } from "../core/play.ts";
import type { PlayState, PlayStatus } from "../core/schemas.ts";
import { hyperlink, playUrl } from "../herdr/chrome.ts";
import { cyan, dim, green, red, table, termWidth, truncateMiddle, wrapHanging, yellow } from "./format.ts";
import { attentionRank, fittedNext, humanNext, statusCell } from "./views.ts";

export const STATUS_GLYPH: Record<PlayStatus, string> = {
  ready: "·",
  running: "◐",
  waiting_human: "?",
  gate: "⛨",
  manual: "✗",
  blocked: "⊘",
  done: "✓",
  stopped: "■",
  retired: "✕",
};

/**
 * One row per play, one column per stage: the plain-text board (the OpenTUI board renders the same model). `dead`: the
 * process running it is gone, so its stage is marked stopped, not working.
 */
export function stageCells(play: PlayState, dead = false): string[] {
  const idx = PIPELINE.findIndex((s) => s.id === play.stage);
  const route = pipelineFor(play.deliverable);
  return PIPELINE.map((s, i) => {
    if (!route.some((p) => p.id === s.id)) return "–";
    if (play.status === "done") return "✓";
    if (play.status === "retired") return "✕";
    if (i < idx) return "✓";
    if (i === idx) return STATUS_GLYPH[dead ? "manual" : play.status];
    return " ";
  });
}

/** The stage cells as one strip, a glyph per stage: "✓✓✓✓✗·······" (a stage not on this play's route is "–"). */
export function stageStrip(play: PlayState, dead = false): string {
  return stageCells(play, dead).map((c) => (c === " " ? "·" : c)).join("");
}

/** What the stage strip's marks mean. Each mark keeps its word when the legend wraps. */
export const STRIP_LEGEND = ["✓ done", "◐ working", "? asks you", "⛨ gate", "✗ stopped", "· to do"];

/** One play's place in the pipeline, in words: "Gate A · 6 of 12", or just "Gate A" in `room` columns. */
export function stageWords(play: PlayState, cells: string[], room: number): string {
  const on = cells.filter((c) => c !== "–");
  const at = play.status === "done" ? on.length : on.findIndex((c) => c !== "✓") + 1;
  const title = stageDef(play.stage, play.deliverable).title;
  const full = `${title} · ${Math.max(1, at)} of ${on.length}`;
  return full.length <= room ? full : title;
}

/**
 * Plays in board order: what needs someone first (manual, blocked), then waiting on a person (questions, a gate),
 * then running, then stopped, then done; each group keeps the plays' own order. With the factory, a play whose
 * run died counts as needing someone.
 */
export function boardOrder(plays: PlayState[], f?: Factory, o: { ps?: boolean } = {}): PlayState[] {
  const rank = (p: PlayState) => (f && runDied(f, p, o) ? 0 : attentionRank(p));
  return plays.map((p, i) => ({ p, i, r: rank(p) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.p);
}

/** Its state says running, but the engine finds nobody running it; or nobody has started it (unrun). */
const runDied = (f: Factory, play: PlayState, o: { ps?: boolean } = {}): boolean => inspectRun(f, play, o).state === "stale" || unrun(f, play);

/**
 * Whether play refs are links: color is on (a terminal, NO_COLOR unset), the same rule as format.ts's colors,
 * so a pipe, a script or NO_COLOR gets plain text.
 */
export function linksOn(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

/** A play ref as shown: with links on, an OSC 8 link to `gw://play/<ref>` (Ctrl-click focuses its Herdr tab). */
export function playRefCell(ref: string, shown: string, links: boolean): string {
  return links ? hyperlink(playUrl(ref), shown) : shown;
}

export interface BoardOptions {
  width?: number;
  /** Wrap play refs in OSC 8 links; defaults to linksOn(). */
  links?: boolean;
  /** The factory the plays are in: with it, a play at a gate its approval would refuse reads `replan needed`. */
  factory?: Factory;
  /** Damaged plays (damagedPlays), shown first. By default those among `plays`, when there's a factory to read. */
  damaged?: PlayDamage[];
}

/**
 * The board: one row per play (PLAY, a stage strip, a short status), fitted to the width. A long play ref
 * gives up its middle so the status keeps room; the full reason is in `gw show`.
 */
export function renderBoard(plays: PlayState[], width: number | BoardOptions = termWidth()): string {
  const o = typeof width === "number" ? { width } : width;
  const w = o.width ?? termWidth();
  const links = o.links ?? linksOn();
  const f = o.factory;
  const damaged = damageAmong(plays, o);
  const strip = PIPELINE.length;
  const playMax = Math.max(20, w - strip - 4 - 32);
  const refCell = (ref: string) => playRefCell(ref, truncateMiddle(ref, playMax), links);
  const rows = [
    ...damaged.map((d) => {
      const p = plays.find((x) => refString(x) === d.ref);
      return [refCell(d.ref), p ? stageStrip(p) : "", `damaged · ${d.problem}`];
    }),
    ...boardOrder(undamaged(plays, damaged), f).map((p) => [refCell(refString(p)), stageStrip(p, f ? runDied(f, p) : false), statusCell(p, f ? gateReplan(f, p) : null, f ? (unrun(f, p) ? { state: "stale", reason: "" } : inspectRun(f, p)) : undefined, f ? gateBNeeds(f, p)?.short : null)]),
  ];
  return table(["PLAY", "STAGES", "STATUS"], rows, { width: w });
}

const damageAmong = (plays: PlayState[], o: BoardOptions): PlayDamage[] => o.damaged ?? (o.factory ? plays.flatMap((p) => playDamage(o.factory!, p) ?? []) : []);

function undamaged(plays: PlayState[], damaged: PlayDamage[]): PlayState[] {
  const bad = new Set(damaged.map((d) => d.ref));
  return plays.filter((p) => !bad.has(refString(p)));
}

/** A panel line from the board's model (src/tui): text and a tone, one meaning per color. */
export interface PanelLine {
  text: string;
  tone?: "heading" | "dim" | "good" | "bad" | "warn" | "work" | "id";
}

/** Panel lines (the TUI's Now and client panels) as plain terminal text, wrapped to the width. */
export function renderPanel(lines: PanelLine[], width = termWidth()): string {
  const paint = { heading: (s: string) => s, dim, good: green, bad: red, warn: yellow, work: (s: string) => s, id: cyan } as const;
  return lines
    .flatMap((l) => {
      if (!l.text) return [""];
      // A command must paste whole and a path must stay one word: those lines are never wrapped.
      const indent = l.text.match(/^\s*/)?.[0] ?? "";
      const whole = /^\s*next: /.test(l.text) || l.text.split(/\s+/).some((w) => w.length > width - indent.length);
      // Wrapped lines hang two columns in, under the line's text.
      const body = whole ? [l.text] : wrapHanging(l.text.trim(), width - indent.length, "  ").map((x) => indent + x);
      return body.map((x) => (l.tone ? paint[l.tone](x) : x));
    })
    .join("\n");
}

const MAX_NEXT = 5;

/**
 * `gw status`: the board, then one `next:` line per play that needs a person (or needs running), in board
 * order, so the last line is the step most worth taking. Damaged plays share one step, after all the others.
 */
export const renderStatus = (f: Factory, plays: PlayState[], width: number | BoardOptions = termWidth()): string => inOnePass(f, () => statusLines(f, plays, width));

function statusLines(f: Factory, plays: PlayState[], width: number | BoardOptions): string {
  const o = typeof width === "number" ? { width } : width;
  const w = o.width ?? termWidth();
  const damaged = damageAmong(plays, { ...o, factory: f });
  const lines = [renderBoard(plays, { ...o, width: w, factory: f, damaged })];
  const steps = boardOrder(undamaged(plays, damaged), f)
    .filter((p) => (!["done", "retired"].includes(p.status) || pausedStep(f, p) !== null) && (p.status !== "running" || runDied(f, p)))
    .map((p) => humanNext(p, nextStep(f, p), "board"))
    .filter((n): n is NonNullable<typeof n> => n !== null && !n.command.startsWith("gw wait "));
  if (steps.length || damaged.length) lines.push("");
  if (steps.length) {
    if (steps.length > MAX_NEXT) lines.push(dim(`${steps.length - MAX_NEXT} more need you: gw status --json lists every next step`));
    // Most urgent last, right above the prompt.
    for (const n of steps.slice(0, MAX_NEXT).reverse()) lines.push(fittedNext(n, w));
  }
  if (damaged.length) lines.push(fittedNext({ command: "gw doctor", hint: `${damaged.length} damaged play${damaged.length === 1 ? "" : "s"}: which file, and how to put it back` }, w));
  return lines.join("\n");
}
