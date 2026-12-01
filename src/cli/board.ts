import type { Factory } from "../core/factory.ts";
import { nextStep } from "../core/next.ts";
import { PIPELINE, pipelineFor } from "../core/pipeline.ts";
import { refString } from "../core/play.ts";
import type { PlayState, PlayStatus } from "../core/schemas.ts";
import { dim, table, termWidth, truncateMiddle } from "./format.ts";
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

/** One row per play, one column per stage: the plain-text board (the OpenTUI board renders the same model). */
export function stageCells(play: PlayState): string[] {
  const idx = PIPELINE.findIndex((s) => s.id === play.stage);
  const route = pipelineFor(play.deliverable);
  return PIPELINE.map((s, i) => {
    if (!route.some((p) => p.id === s.id)) return "–";
    if (play.status === "done") return "✓";
    if (play.status === "retired") return "✕";
    if (i < idx) return "✓";
    if (i === idx) return STATUS_GLYPH[play.status];
    return " ";
  });
}

/** The stage cells as one strip, a glyph per stage: "✓✓✓✓✗·······" (a stage not on this play's route is "–"). */
export function stageStrip(play: PlayState): string {
  return stageCells(play).map((c) => (c === " " ? "·" : c)).join("");
}

/** Plays in board order: what needs someone first (manual, blocked), then waiting on a person, then the rest. */
export function boardOrder(plays: PlayState[]): PlayState[] {
  return plays.map((p, i) => ({ p, i })).sort((a, b) => attentionRank(a.p) - attentionRank(b.p) || a.i - b.i).map((x) => x.p);
}

/**
 * The board: one row per play (PLAY, a stage strip, a short status), fitted to the width. A long play ref
 * gives up its middle so the status keeps room; the full reason is in `gw show`.
 */
export function renderBoard(plays: PlayState[], width = termWidth()): string {
  const ordered = boardOrder(plays);
  const strip = PIPELINE.length;
  const playMax = Math.max(20, width - strip - 4 - 32);
  const rows = ordered.map((p) => [truncateMiddle(refString(p), playMax), stageStrip(p), statusCell(p)]);
  return table(["PLAY", "STAGES", "STATUS"], rows, { width });
}

const MAX_NEXT = 5;

/**
 * `gw status`: the board, then one `next:` line per play that needs a person (or needs running), in board
 * order, so the last line is the step most worth taking.
 */
export function renderStatus(f: Factory, plays: PlayState[], width = termWidth()): string {
  const lines = [renderBoard(plays, width)];
  const steps = boardOrder(plays)
    .filter((p) => !["running", "done", "retired"].includes(p.status))
    .map((p) => humanNext(p, nextStep(f, p), "board"))
    .filter((n): n is NonNullable<typeof n> => n !== null && !n.command.startsWith("gw wait "));
  if (steps.length) {
    lines.push("");
    if (steps.length > MAX_NEXT) lines.push(dim(`${steps.length - MAX_NEXT} more need you: gw status --json lists every next step`));
    // Most urgent last, right above the prompt.
    for (const n of steps.slice(0, MAX_NEXT).reverse()) lines.push(fittedNext(n, width));
  }
  return lines.join("\n");
}
