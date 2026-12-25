import { blockLines, type GateBlock, marked } from "../core/gate-block.ts";
import type { ReviewLine } from "../core/review.ts";
import { wrapHanging } from "./format.ts";

/**
 * A gate block as the rows of a screen, for every view that prints text: `gw show`, the popup and the play's pane. It
 * wraps and marks; what is said, and in which order, is the block's (core/gate-block.ts).
 */
export interface GateRow {
  text: string;
  tone?: ReviewLine["tone"];
}

/** The titles that share a row with their first line. */
const SHORT = 5;

/** Nothing is cut: a word longer than the row goes on below it. */
export function gateRows(block: GateBlock, width: number, part: "decide" | "details" | "all" = "decide"): GateRow[] {
  const rows: GateRow[] = [];
  const lines = blockLines(block, part).map(marked);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const indent = /^ */.exec(l.text)![0];
    const text = l.text.slice(indent.length);
    const label = l.tone === "heading" && text.length < SHORT && lines[i + 1] && lines[i + 1]!.tone !== "heading" ? text : null;
    if (label) {
      // `COST  About 40 credits a run`: the rest of the section stands under its first word.
      while (lines[i + 1] && lines[i + 1]!.tone !== "heading") {
        const next = lines[++i]!;
        const first = !rows.length || lines[i - 1] === l;
        wrapped(next.text.slice(2), width - SHORT - 1).forEach((x, at) => rows.push({ text: `${(first && !at ? label : "").padEnd(SHORT + 1)}${x}`, tone: next.tone }));
      }
      continue;
    }
    rows.push(...wrapped(l.text, width).map((x) => ({ text: x, tone: l.tone })));
  }
  return rows;
}

/** Wrapped under its own first word: past the spaces it starts with, and past its mark. */
function wrapped(text: string, width: number): string[] {
  const lead = /^( *)((?:[!✓✗?Δ] )?)/u.exec(text)!;
  const room = Math.max(10, width - lead[0].length);
  return wrapHanging(text.slice(lead[0].length), room).map((x, i) => `${i ? " ".repeat(lead[0].length) : lead[0]}${x}`);
}
