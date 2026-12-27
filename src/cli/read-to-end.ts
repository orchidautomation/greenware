import { termWidth, wrapColumns } from "./format.ts";

/**
 * What a yes covers has to have been on the person's screen, all of it (ORCHID-739). The board and the Herdr popup both
 * go through here: `pageOf` is one screenful of it and says whether that reaches the end, and `showToEnd` prints a list
 * page by page and says whether its end was shown. A yes counts only then.
 */

/** A line to show: how its rows are painted, how far the rows after its first hang in, and what its first row starts with in place of its spaces. */
export interface ReadLine { text: string; style?: (row: string) => string; indent?: number; lead?: string; /** So many of its first characters stay as they are (wrapColumns). */ kept?: number }

/** Fewer rows than this can't be read as a list, so nothing counts as shown. */
export const LEAST_ROWS = 3;

/** The lines as the rows they take on a screen this wide. */
export const rowsOf = (lines: readonly ReadLine[], columns: number): string[] =>
  lines.flatMap(({ text, style = (x: string) => x, indent = 0, lead = "", kept }) => text.split("\n").flatMap((l) => wrapColumns(l, columns, indent, kept)).map((row, i) => style(i ? row : lead + row.slice(lead.length))));

export interface Page<T = string> { rows: T[]; from: number; of: number; end: boolean }

/** The screenful of `rows` that starts at row `from`, in `room` rows. Empty, and never the end, when there is no room to read. */
export function pageOf<T = string>(rows: readonly T[], room: number, from = 0): Page<T> {
  const fits = rows.length <= room;
  const at = fits ? 0 : Math.max(0, Math.min(rows.length - room, from));
  const shown = fits ? rows.slice() : room >= LEAST_ROWS ? rows.slice(at, at + room) : [];
  return { rows: shown, from: at, of: rows.length, end: fits || (shown.length > 0 && at + shown.length >= rows.length) };
}

export interface Screen {
  /** The terminal as it is now: `rows` is null when the output isn't a terminal and nothing scrolls away. */
  size(): { columns: number; rows: number | null };
  print(row: string): void;
  /** Between two pages: true for the next one, false when the person stops reading. */
  more(where: string): Promise<boolean>;
}

/** Rows a page leaves free: a header above the first one, and the question under each. */
export const KEPT_FREE = 4;

/** Print the lines, a screenful at a time. Whether the end was shown: false when the person stopped before it, or the terminal is too small. */
export async function showToEnd(lines: readonly ReadLine[], screen: Screen): Promise<boolean> {
  let rest = lines.slice();
  let done = 0;
  for (;;) {
    const { columns, rows } = screen.size();
    // Every line is wrapped anew for each page, so a pane resized while it waits never prints rows longer than it is wide.
    const each = rest.map((l) => rowsOf([l], columns));
    const all = each.flat();
    const page = pageOf(all, rows === null ? all.length : rows - KEPT_FREE);
    if (!page.rows.length && all.length) return false;
    for (const row of page.rows) screen.print(row);
    if (page.end) return true;
    // Go on from the line the page ended in: what is left of it is shown from its start, never skipped.
    let left = page.rows.length;
    let i = 0;
    while (left >= each[i]!.length) left -= each[i++]!.length;
    // A line longer than a whole page has only its own rows to go on from.
    if (left && i === 0) rest = [...each[0]!.slice(left).map((text) => ({ text })), ...rest.slice(1)];
    else rest = rest.slice(i);
    done += i;
    if (!(await screen.more(`${done} of ${lines.length} lines shown`))) return false;
  }
}

/** The person's terminal, for a list they answer in it. */
export const terminalSize: Screen["size"] = () => ({ columns: termWidth(), rows: process.stdout.isTTY ? process.stdout.rows || null : null });
