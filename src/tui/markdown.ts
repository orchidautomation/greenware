/**
 * Markdown helpers for the board's document tabs (ORCHID-287). OpenTUI's `<markdown>` element draws the documents
 * (headings, lists, bold and code without their markers, tables that wrap their cells); these pieces cover what it
 * can't know: a table too wide for the pane, and inline markup in the plain lines of the Now and Review tabs.
 */

/** A piece of a plain line: `**bold**` and `` `code` `` lose their markers and keep their meaning. */
export interface Span {
  text: string;
  bold?: boolean;
  code?: boolean;
}

export function inlineSpans(text: string): Span[] {
  const out: Span[] = [];
  const re = /\*\*(.+?)\*\*|`([^`\n]+)`/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push(m[1] !== undefined ? { text: m[1], bold: true } : { text: m[2]!, code: true });
    at = m.index + m[0].length;
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at) });
  return out;
}

/** The narrowest column a drawn table may give a cell before its words break mid-word. */
export const MIN_TABLE_COLUMN = 14;

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(row: string): string[] {
  const body = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return body.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/**
 * Tables that fit `width` columns stay tables (OpenTUI draws them with wrapped cells). A table that doesn't, a row
 * of cells under `MIN_TABLE_COLUMN` each, becomes one block per row: the row's first cell in bold, then
 * `- header: value` for the rest. Fenced code is left alone.
 */
export function fitTables(md: string, width: number): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const isTable = !fence && line.trim().startsWith("|") && SEPARATOR.test(lines[i + 1] ?? "");
    if (!isTable) {
      out.push(line);
      continue;
    }
    const header = cells(line);
    let end = i + 2;
    while (end < lines.length && lines[end]!.trim().startsWith("|")) end++;
    const fits = header.length * MIN_TABLE_COLUMN + header.length + 1 <= width;
    if (fits) {
      out.push(...lines.slice(i, end));
    } else {
      for (const row of lines.slice(i + 2, end).map(cells)) {
        out.push(`**${row[0] || "—"}**`, "");
        row.slice(1).forEach((value, c) => {
          if (value) out.push(`- ${header[c + 1] ? `${header[c + 1]}: ` : ""}${value}`);
        });
        out.push("");
      }
    }
    i = end - 1;
  }
  return out.join("\n");
}
