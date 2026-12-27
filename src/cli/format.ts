/**
 * Shared terminal formatting for gw's human output (src/cli/OUTPUT-STYLE.md).
 * Everything here is for people: `--json` output never goes through it.
 * Color is used only when stdout is a terminal and NO_COLOR is unset, so piped output stays plain.
 */
import { canFollow } from "../core/comments.ts";

const useColor = (): boolean => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);

export const bold = paint("1");
export const dim = paint("2");
export const red = paint("31");
export const green = paint("32");
export const yellow = paint("33");
export const cyan = paint("36");

/** Visible length, ignoring ANSI styling and OSC 8 hyperlink wrappers. */
export function visibleLength(s: string): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what we strip
  return s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").length;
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

/** The line every human output that leaves something to do ends with: the exact command to run next. `why` is one that src/core/comments.ts lists for it. */
export function nextLine(command: string, why?: string): string {
  return `${dim("next:")} ${command}${why && canFollow(command, why) ? dim(`   # ${why}`) : ""}`;
}

/**
 * A labelled block, `label:` dimmed and padded so values line up. With `width`, a long value wraps under
 * itself (a hanging indent) instead of running past the terminal.
 */
export function fields(pairs: Array<[string, string | null | undefined]>, width?: number): string {
  const shown = pairs.filter(([, v]) => v !== null && v !== undefined && v !== "");
  const w = Math.max(0, ...shown.map(([k]) => k.length)) + 1;
  return shown
    .map(([k, v]) => {
      const label = `${dim(`${k}:`.padEnd(w))} `;
      if (width === undefined) return `${label}${v}`;
      const [first, ...rest] = wrap(v!, width, " ".repeat(w + 1));
      return [`${label}${first!.slice(w + 1)}`, ...rest].join("\n");
    })
    .join("\n");
}

/** Cut a plain string to `width` by dropping its middle, keeping both ends ("acme/a-tiered-…-heavy-01"). */
export function truncateMiddle(s: string, width: number): string {
  if (s.length <= width) return s;
  if (width <= 1) return truncate(s, width);
  const tail = Math.floor((width - 1) / 2);
  return `${s.slice(0, width - 1 - tail)}…${s.slice(s.length - tail)}`;
}

/**
 * Word-wrap plain text to `width`, each line prefixed with `indent` (counted in the width). A word longer
 * than the line (a path, a URL) keeps its own line rather than being split.
 */
export function wrap(text: string, width = termWidth(), indent = ""): string[] {
  const room = Math.max(10, width - indent.length);
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > room) {
        out.push(indent + line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(indent + line);
  }
  return out;
}

/**
 * Word-wrap plain text to `width` columns. Lines after the first are prefixed with `indent`, so a long value
 * can hang under its column instead of running off the terminal. A word longer than the width is cut.
 */
export function wrapHanging(s: string, width: number, indent = ""): string[] {
  const words = s.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (let w of words) {
    const room = () => width - (lines.length ? indent.length : 0);
    if (line && line.length + 1 + w.length > room()) {
      lines.push(line);
      line = "";
    }
    while (!line && w.length > room()) {
      lines.push(w.slice(0, room()));
      w = w.slice(room());
    }
    line = line ? `${line} ${w}` : w;
  }
  if (line || !lines.length) lines.push(line);
  return lines.map((l, i) => (i ? indent + l : l));
}

/** A play status as the board says it (OUTPUT-STYLE.md rule 7). */
export function playStatusWord(status: string): string {
  const words: Record<string, string> = { waiting_human: "waiting on you", gate: "at a gate", manual: "manual (needs you)" };
  return words[status] ?? status;
}

/**
 * A command that may be longer than the width, as lines a shell still runs when pasted: it breaks before a
 * `--flag` (never inside quotes), ending each broken line with ` \` and indenting the rest. A command that
 * fits, or has nowhere to break, stays one line.
 */
export function wrapCommand(command: string, width: number, indent = "    "): string[] {
  if (command.length <= width) return [command];
  const parts: string[] = [];
  let quote = "";
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === " " && command.startsWith("--", i + 1)) {
      parts.push(command.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(command.slice(start));
  const lines: string[] = [];
  for (const part of parts) {
    const last = lines.length - 1;
    const room = width - (last > 0 ? indent.length : 0) - 2;
    if (last >= 0 && lines[last]!.length + 1 + part.length <= room) lines[last] = `${lines[last]} ${part}`;
    else lines.push(part);
  }
  return lines.map((l, i) => `${i ? indent : ""}${l}${i < lines.length - 1 ? " \\" : ""}`);
}

/** `nextLine` for a step that may not fit the terminal: wrapped under `next:`, the `why` kept only when it fits. */
export function nextCommand(command: string, why?: string): string {
  const width = termWidth();
  // A command breaks before its flags so it still pastes; a step in words (merge a file…) just wraps.
  const lines = command.startsWith("gw ") ? wrapCommand(command, width - "next: ".length, "  ") : wrapHanging(command, width - "next: ".length);
  const head = lines.length === 1 && why && `next: ${command}   # ${why}`.length > width ? undefined : why;
  return [nextLine(lines[0]!, lines.length === 1 ? head : undefined), ...lines.slice(1).map((l) => `      ${l}`)].join("\n");
}

const GRAPHEMES = new Intl.Segmenter();
/**
 * The columns a text takes on a terminal: a Japanese, Chinese or Korean character and an emoji take two, a combining mark
 * none. An emoji made of several counts as all of them, which is what a terminal that doesn't join them draws.
 */
export const columns = (s: string): number =>
  /^[\x20-\x7e]*$/.test(s) ? s.length : [...GRAPHEMES.segment(s)].reduce((n, { segment: g }) => n + Math.max(Bun.stringWidth(g), [...g].reduce((m, c) => m + Bun.stringWidth(c), 0)), 0);

/** As much of a word as `room` columns take, at least one character, never splitting one. */
function takeColumns(word: string, room: number): string {
  let took = "";
  let n = 0;
  for (const { segment: g } of GRAPHEMES.segment(word)) {
    n += columns(g);
    if (took && n > room) break;
    took += g;
  }
  return took;
}

/**
 * Word-wrap plain text to `width` columns, for prose that must be read whole (a question, a reviewer's line)
 * rather than cut. Each input line keeps its own leading spaces, and its continuation lines get those plus
 * `indent` more. A word longer than a line (a path, a sentence in Japanese) is split.
 */
export function wrapReflow(s: string, width = termWidth(), indent = 0): string[] {
  const out: string[] = [];
  for (const raw of s.split("\n")) {
    if (columns(raw) <= width) {
      out.push(raw.trimEnd()); // fits: kept as written, aligned columns included
      continue;
    }
    // Leading spaces that leave no room for the text are dropped.
    const own = /^\s*/.exec(raw)![0];
    const lead = columns(own) + indent + 10 <= width ? own : "";
    // Split at the last space before each word, so runs of spaces (aligned labels) stay with the word before.
    const words = raw.trim().split(/ (?=\S)/).filter(Boolean);
    if (!words.length) {
      out.push("");
      continue;
    }
    const rest = lead + " ".repeat(indent + 10 <= width ? indent : 0);
    let line = lead;
    let fresh = true;
    for (let w of words) {
      for (;;) {
        const sep = fresh ? "" : " ";
        if (columns(line) + sep.length + columns(w) <= width) {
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
        const part = takeColumns(w, width - columns(line));
        out.push(line + part);
        w = w.slice(part.length);
        line = rest;
        if (!w) break;
      }
    }
    if (!fresh) out.push(line.trimEnd());
  }
  return out;
}

/**
 * One line of text as the rows it takes on a screen `width` columns wide, by what the terminal really draws (a wide
 * character is two columns). Nothing is dropped or shortened: a word longer than a row goes on in the next one. The rows
 * after the first hang `indent` further in. The first `kept` characters stay as they are, however the rest wraps: a line
 * number and the indentation behind it.
 */
export function wrapColumns(text: string, width: number, indent = 0, kept = 0): string[] {
  const room = Math.max(2, width);
  const line = text.replace(/\t/g, "  ").trimEnd();
  if (Bun.stringWidth(line) <= room) return [line]; // fits: kept as written, aligned columns included
  const own = /^ */.exec(line)![0];
  const first = kept > own.length && kept <= room / 2 ? line.slice(0, kept) : own;
  const rows: string[] = [];
  let row = first.slice(0, Math.floor(room / 2));
  let empty = true;
  const end = () => {
    rows.push(row.trimEnd());
    row = `${own}${" ".repeat(indent)}`.slice(0, Math.floor(room / 2));
    empty = true;
  };
  for (const word of line.slice(first.length).trim().split(/\s+/).filter(Boolean)) {
    if (!empty && Bun.stringWidth(`${row} ${word}`) > room) end();
    if (!empty) row += " ";
    for (const { segment } of new Intl.Segmenter().segment(word)) {
      if (!empty && Bun.stringWidth(row + segment) > room) end();
      row += segment;
      empty = false;
    }
  }
  if (!empty || !rows.length) end();
  return rows;
}
