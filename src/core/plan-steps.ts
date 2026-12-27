import { plain as visible } from "./secrets.ts";
import { oneLine } from "./reasons.ts";

/**
 * What the approved plan says of one step, as whole pieces of its text (ORCHID-796). A piece belongs to a step when it
 * stands in the step's own list item, section or table row; a mention of the step somewhere else doesn't count. An
 * agent may quote part of a sentence, so what a person is shown is always the whole piece, with the lines it hangs under.
 */

interface Block {
  kind: "root" | "heading" | "item" | "text" | "row";
  /** A heading's level, or how far an item is indented. */
  depth: number;
  text: string;
  cells?: string[];
  /** The column names above a row. */
  header?: string[];
  parent: Block | null;
  children: Block[];
}

const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?=\S)/;
const cellsOf = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());

/** The plan as Markdown nests it. A code block stays with the text it stands in. `opens`: a line that starts what is said of a step. */
function parse(plan: string, opens: (line: string) => boolean): Block {
  const root: Block = { kind: "root", depth: 0, text: "", parent: null, children: [] };
  const add = (parent: Block, b: Pick<Block, "kind" | "depth" | "text"> & Partial<Block>): Block => {
    const made: Block = { ...b, parent, children: [] };
    parent.children.push(made);
    return made;
  };
  const up = (b: Block, stop: (x: Block) => boolean): Block => {
    let at = b;
    while (at.kind !== "root" && !stop(at)) at = at.parent!;
    return at;
  };
  const section = (b: Block) => up(b, (x) => x.kind === "heading");
  let at = root;
  let gap = false;
  let fence: string | null = null;
  for (const raw of plan.split(/\r?\n/)) {
    const line = raw.replaceAll("\t", "    ");
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (fence || mark) {
      if (at.kind !== "item" && at.kind !== "text") at = add(at.kind === "row" ? at.parent! : at, { kind: "text", depth: 0, text: "" });
      at.text += `\n${line}`;
      if (!fence) fence = mark!;
      else if (mark?.startsWith(fence)) fence = null;
      continue;
    }
    if (!line.trim()) { gap = true; continue; }
    const indent = line.search(/\S/);
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    const item = ITEM.exec(line);
    /** The list item a line that far in belongs to, else the section. */
    const holder = () => up(at, (x) => (x.kind === "item" && x.depth < indent) || x.kind === "heading");
    if (heading) {
      const level = heading[1]!.length;
      at = add(up(at, (x) => x.kind === "heading" && x.depth < level), { kind: "heading", depth: level, text: heading[2]! });
    } else if (/^\s*\|/.test(line)) {
      const parent = at.kind === "row" && !gap ? at.parent! : at.kind === "item" && !gap ? at : holder();
      const last = !gap && at.kind === "row" ? at : undefined;
      const cells = cellsOf(line);
      // The line of dashes says that the row above it names the columns.
      if (last && !last.header && cells.every((c) => /^:?-+:?$/.test(c))) {
        last.header = last.cells;
        last.cells = undefined;
      } else at = add(parent, { kind: "row", depth: 0, text: line.trim(), cells, header: last?.header });
    } else if (item) {
      at = add(holder(), { kind: "item", depth: indent, text: line.slice(item[0].length) });
    } else if (!gap && (at.kind === "item" || at.kind === "text") && !(/[.!?:;][)*_`"”']*\s*$/.test(at.text) && opens(line))) at.text += `\n${line}`;
    else at = add(indent > 0 ? holder() : at.kind === "root" ? at : section(at), { kind: "text", depth: indent, text: line });
    gap = false;
  }
  return root;
}

const fold = (s: string) => oneLine(visible(s)).toLowerCase();
/** A name as it stands alone in a table cell. */
const bare = (s: string) => fold(s).replace(/^[*_`"“']+|[*_`"”']+$/g, "").trim();
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What may stand before the name of the step a line is about: its number, and what kind of step it is. */
const NUMBER = /^(?:step\s+)?\d+[.):]?\s+/;
const KIND = /^(?:trigger|agent|ai(?: step)?|tool|sub-?workflow|function|code|conditional|condition|merge|delay|rep task|message|waterfall|step)\s*:\s*/;

/**
 * The step whose own text this is: its first words are the step's name, and the name ends there. `Find` is not the start
 * of `Find buyers`, and a line that opens with two steps is about neither alone.
 */
function headOf(text: string, names: readonly string[]): string | undefined {
  const starts = [fold(text)];
  for (const cut of [NUMBER, KIND]) for (const s of [...starts]) if (cut.test(s)) starts.push(s.replace(cut, ""));
  return names.find((name) => starts.some((s) => {
    const m = new RegExp(`^([*_\`"“']*)${escaped(name)}([.:]?)([*_\`"”']*)(.*)$`).exec(s);
    if (!m) return false;
    const [, open, stop, close, rest] = m as unknown as [string, string, string, string, string];
    // `Look up v1` doesn't own a line about `Look up v1.2`.
    if (stop) return !rest || /^\s/.test(rest);
    if (/^\s*(?:$|[:;(–—]|\.(?:\s|$)|-+\s)/.test(rest)) return true;
    return open !== "" && close !== "" && /^\s+(?!(?:and|or|then|to|plus|with)\b)[a-z]/.test(rest);
  }));
}

/** The step a block belongs to: by its own first words, or by the ones it hangs under. */
function ownerOf(b: Block, names: readonly string[]): string | undefined {
  for (let at: Block | null = b; at && at.kind !== "root"; at = at.parent) {
    let own: string | undefined;
    if (at.kind === "row") {
      const cells = at.cells ?? [];
      const column = at.header?.findIndex((h) => /^(?:node|step)(?: name)?$/.test(bare(h))) ?? -1;
      const cell = column >= 0 ? cells[column] : /^\d+[.)]?$/.test(cells[0] ?? "") ? cells[1] : cells[0];
      own = cell === undefined ? undefined : names.find((n) => n === bare(cell));
    } else own = headOf(at.text, names);
    if (own !== undefined) return own;
  }
  return undefined;
}

const everyBlock = (b: Block): Block[] => [b, ...b.children.flatMap(everyBlock)];
const rowText = (b: Block) => (b.cells ?? []).map((c, i) => (b.header?.[i] ? `${b.header[i]}: ${c}` : c)).filter(Boolean).join("; ");
const wholeText = (b: Block): string => [b.kind === "row" ? rowText(b) : b.text, ...b.children.map(wholeText)].filter(Boolean).join(" ");

/** The texts a block hangs under, nearest first: its parents, and the line with a colon that opens its list or table. */
function leadsOf(b: Block): string[] {
  const leads: string[] = [];
  for (let at = b; at.kind !== "root"; at = at.parent!) {
    if (at !== b) leads.push(at.kind === "row" ? rowText(at) : at.text);
    if (at.kind !== "item" && at.kind !== "row") continue;
    const beside = at.parent!.children;
    let n = beside.indexOf(at);
    while (n >= 0 && beside[n]!.kind === at.kind) n--;
    if (beside[n]?.kind === "text" && /:[*_`]*$/.test(beside[n]!.text.trim())) leads.push(beside[n]!.text);
  }
  return leads;
}

/** A piece of text without its emphasis and quotes, for looking up words an agent copied. */
export const asWords = (s: string): string => oneLine(s).replace(/[*`_"“”]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** The sentences of `text` that these words stand in, whole, wherever the words start and end; null when they aren't in it. */
export function sentencesWith(text: string, said: string): string | null {
  const parts = text.split(/(?<=[.!?][)"”'*_`]*)\s+(?=["“'*_`(]*[\p{Lu}\d])/u).map(asWords).filter(Boolean);
  const all = parts.join(" ");
  const hit = new Set<number>();
  for (let i = all.indexOf(said); said && i >= 0; i = all.indexOf(said, i + 1)) {
    let from = 0;
    for (const [n, part] of parts.entries()) {
      if (from < i + said.length && from + part.length > i) hit.add(n);
      from += part.length + 1;
    }
  }
  return hit.size ? [...hit].sort((a, b) => a - b).map((n) => parts[n]).join(" ") : null;
}

export interface Quoted {
  /** The whole sentences the words stand in, for the check of what they ask. */
  sentence: string;
  /** What a person is shown: the whole list item, paragraph or table row, after the lines it hangs under. */
  text: string;
}

/** Every place in the step's own text where these words stand. `names` are all steps of the draft. */
export function quotedOf(plan: string, words: string, step: string, names: Iterable<string>): Quoted[] {
  const said = asWords(words);
  const known = [...new Set([step, ...names].map(fold))].filter(Boolean).sort((a, b) => b.length - a.length);
  const found = new Map<string, Quoted>();
  for (const b of everyBlock(parse(plan, (line) => headOf(line, known) !== undefined))) {
    if (b.kind === "root" || (b.kind === "row" && !b.cells)) continue;
    const own = b.kind === "row" ? b.cells!.filter((c) => asWords(c).includes(said)) : [b.text];
    const sentence = own.map((t) => sentencesWith(t, said)).filter((s) => s !== null).join(" ") || (b.kind === "row" && asWords(b.text).includes(said) ? asWords(b.text) : "");
    if (!sentence || ownerOf(b, known) !== fold(step)) continue;
    // Whatever stands above it says how it is meant, and a line that ends in a colon goes on in it.
    const above: string[] = [];
    let before = "";
    let joined = true;
    for (const lead of leadsOf(b)) {
      above.unshift(oneLine(lead));
      joined &&= /:[*_`]*$/.test(lead.trim());
      if (joined) before = `${asWords(lead.split(/(?<=[.!?])\s+/).at(-1)!).replace(/:$/, "")} ${before}`;
    }
    const text = [...above, oneLine(wholeText(b))].join(" › ");
    found.set(text, { sentence: `${before}${sentence}`, text });
  }
  return [...found.values()];
}
