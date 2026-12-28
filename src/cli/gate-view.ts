import { blockLines, type GateBlock, inShort, marked } from "../core/gate-block.ts";
import { type ReviewLine, underLead } from "../core/review.ts";
import { bold, dim, green, red, truncate, wrapReflow, yellow } from "./format.ts";
import { type ReadLine, rowsOf } from "./read-to-end.ts";

/**
 * A gate block for a screen, the same in `gw show`, the popup, the board and the play's pane. It lays out and marks; what
 * is said, and in which order, is the block's (core/gate-block.ts). Nothing is cut.
 */
export type GateLine = ReadLine & { tone?: ReviewLine["tone"] };

const PAINT = { heading: bold, warn: yellow, bad: red, good: green, dim };
export const painted = (l: GateLine): GateLine => (l.tone ? { ...l, style: PAINT[l.tone] } : l);

/** The titles that share a row with their first line: `COST  About 40 credits a run`. */
const SHORT = 5;

export function gateLines(block: GateBlock, part: "decide" | "details" | "all" = "decide"): GateLine[] {
  const out: GateLine[] = [];
  let label: string | null = null;
  let under = false;
  for (const l of blockLines(block, part).map(marked)) {
    if (l.tone === "heading") {
      under = l.text.length < SHORT;
      label = under ? l.text : null;
      if (!under) out.push({ text: l.text, tone: "heading", indent: 2 });
      continue;
    }
    const text = under ? `${" ".repeat(SHORT + 1)}${l.text.slice(2)}` : l.text;
    // A line hangs under its own first word: past its mark too.
    out.push({ text, tone: l.tone, indent: underLead(l) ?? (/^ *[!✓✗?◇Δ] /u.test(text) ? 2 : 0), ...(l.lead ? { kept: l.lead } : {}), ...(label ? { lead: label } : {}) });
    label = null;
  }
  return out;
}

/** Beside a prompt that approves, on one row: the first thing that is wrong, cut where the row ends, then how many lines are marked. */
export function problemRow(block: GateBlock, width: number): string | null {
  const { problem } = inShort(block);
  if (!problem) return null;
  const tail = ` · ${problem.count}`;
  return `${truncate(`! ${problem.first}`, Math.max(10, width - tail.length))}${tail}`;
}

/** The rows of a screen this wide, each with its tone. */
export const gateRows = (lines: readonly GateLine[], width: number): { text: string; tone?: ReviewLine["tone"] }[] =>
  lines.flatMap((l) => rowsOf([{ ...l, style: undefined }], width).map((text) => ({ text, tone: l.tone })));

/** All that stays beside a prompt that approves: why it can't be approved yet; people who may be contacted and shouldn't be, a row each; what failed earlier, on as many rows as it takes; then a row each: what is newer than the plan and which test runs failed, then `problemRow`. */
export function problemRows(block: GateBlock, width: number): string[] {
  const first = problemRow(block, width);
  return [
    ...(block.besideFirst ? [truncate(`! ${block.besideFirst}`, width)] : []),
    ...(block.notLeftOut ?? []).map((x) => truncate(`! ${x}`, width)),
    ...(block.besideWhole ?? []).flatMap((x) => wrapReflow(`! ${x}`, width, 2)),
    ...(block.beside?.length ? [truncate(`! ${block.beside.join("; ")}`, width)] : []),
    ...(first ? [first] : []),
  ];
}
