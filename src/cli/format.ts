/**
 * Shared terminal formatting for gw's human output (src/cli/OUTPUT-STYLE.md).
 * Everything here is for people: `--json` output never goes through it.
 * Color is used only when stdout is a terminal and NO_COLOR is unset, so piped output stays plain.
 */

const useColor = (): boolean => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);

export const bold = paint("1");
export const dim = paint("2");
export const red = paint("31");
export const green = paint("32");
export const yellow = paint("33");
export const cyan = paint("36");

/** Visible length, ignoring ANSI styling. */
export function visibleLength(s: string): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what we strip
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

/** The width to lay out for: the terminal's, else $COLUMNS, else 100 (pipes, CI). Never below 40. */
export function termWidth(): number {
  return Math.max(40, process.stdout.columns || Number(process.env.COLUMNS) || 100);
}

/** Cut a plain string to `width` characters, ending in "…" when cut. */
export function truncate(s: string, width: number): string {
  if (width <= 0) return "";
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= width ? flat : `${flat.slice(0, Math.max(0, width - 1))}…`;
}

/** The first sentence or clause of a long message: what a one-line status should show. */
export function headline(s: string, max = 60): string {
  const first = s.split(/(?<=[.:;])\s|\n/)[0] ?? s;
  return truncate(first.replace(/[.:;]$/, ""), max);
}

export interface TableOptions {
  /** Column that shrinks (and is truncated) to fit the width; defaults to the last. */
  flex?: number;
  /** Total width; defaults to termWidth(). */
  width?: number;
  /** Gap between columns. */
  gap?: number;
}

/**
 * A left-aligned table that fits the width: every column takes its widest cell, and the flex column
 * gives up space (its cells truncated with "…") when the row would overflow. Headers are dimmed.
 */
export function table(head: string[], rows: string[][], opts: TableOptions = {}): string {
  const gap = opts.gap ?? 2;
  const width = opts.width ?? termWidth();
  const flex = opts.flex ?? head.length - 1;
  const widths = head.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ""))));
  const fixed = widths.reduce((a, w, i) => (i === flex ? a : a + w), 0) + gap * (head.length - 1);
  widths[flex] = Math.max(8, Math.min(widths[flex]!, width - fixed));
  const cell = (s: string, i: number, last: boolean) => {
    const v = visibleLength(s) > widths[i]! ? truncate(s, widths[i]!) : s;
    return last ? v : v + " ".repeat(Math.max(0, widths[i]! - visibleLength(v)));
  };
  const line = (cells: string[]) => cells.map((c, i) => cell(c ?? "", i, i === cells.length - 1)).join(" ".repeat(gap)).trimEnd();
  return [dim(line(head)), ...rows.map(line)].join("\n");
}

/** The line every human output that leaves something to do ends with: the exact command to run next. */
export function nextLine(command: string, why?: string): string {
  return `${dim("next:")} ${command}${why ? dim(`   # ${why}`) : ""}`;
}

/** A labelled block, `label:` dimmed and padded so values line up. */
export function fields(pairs: Array<[string, string | null | undefined]>): string {
  const shown = pairs.filter(([, v]) => v !== null && v !== undefined && v !== "");
  const w = Math.max(0, ...shown.map(([k]) => k.length)) + 1;
  return shown.map(([k, v]) => `${dim(`${k}:`.padEnd(w))} ${v}`).join("\n");
}

/**
 * Word-wrap plain text to `width` columns, for prose that must be read whole (a question, a reviewer's line)
 * rather than cut. Each input line keeps its own leading spaces, and its continuation lines get those plus
 * `indent` more. A word longer than a line (a path) is split.
 */
export function wrap(s: string, width = termWidth(), indent = 0): string[] {
  const out: string[] = [];
  for (const raw of s.split("\n")) {
    if (raw.length <= width) {
      out.push(raw.trimEnd()); // fits: kept as written, aligned columns included
      continue;
    }
    const lead = /^\s*/.exec(raw)![0];
    // Split at the last space before each word, so runs of spaces (aligned labels) stay with the word before.
    const words = raw.trim().split(/ (?=\S)/).filter(Boolean);
    if (!words.length) {
      out.push("");
      continue;
    }
    const first = lead;
    const rest = lead + " ".repeat(indent);
    let line = first;
    let fresh = true;
    const room = (pre: string) => Math.max(10, width - pre.length);
    for (let w of words) {
      for (;;) {
        const sep = fresh ? "" : " ";
        if (line.length + sep.length + w.length <= width) {
          line += sep + w;
          fresh = false;
          break;
        }
        if (!fresh) {
          out.push(line.trimEnd());
          line = rest;
          fresh = true;
          continue;
        }
        // An empty line and a word still too long: split the word.
        const take = room(line);
        out.push(line + w.slice(0, take));
        w = w.slice(take);
        line = rest;
        if (!w) break;
      }
    }
    if (!fresh) out.push(line.trimEnd());
  }
  return out;
}
