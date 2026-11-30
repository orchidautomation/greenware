import { PIPELINE, pipelineFor, STAGE_SHORT } from "../core/pipeline.ts";
import type { PlayState, PlayStatus } from "../core/schemas.ts";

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

export function renderBoard(plays: PlayState[]): string {
  const name = (p: PlayState) => `${p.client}/${p.id}`;
  const w = Math.max(4, ...plays.map((p) => name(p).length));
  const header = `${"PLAY".padEnd(w)}  ${PIPELINE.map((s) => STAGE_SHORT[s.id].padEnd(3)).join(" ")}  STATUS`;
  const rows = plays.map(
    (p) => `${name(p).padEnd(w)}  ${stageCells(p).map((c) => c.padEnd(3)).join(" ")}  ${p.status}${p.statusMessage ? `: ${p.statusMessage}` : ""}`,
  );
  return [header, ...rows].join("\n");
}
