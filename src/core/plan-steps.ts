import { plain as visible } from "./secrets.ts";
import { oneLine } from "./reasons.ts";

/**
 * Where the approved plan speaks of one step (ORCHID-796). Words an agent quotes count only in the step's own list item,
 * section or table row. What a person is shown is never picked from around them: it is the whole section they stand in,
 * and every other line that names the step, because any of it may turn the quoted words round.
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
  /** Its own first and last line, from 0; a section's are its heading's. */
  from: number;
  to: number;
}

/** The lines of a plan, as every part of this file counts them. */
export const linesOf = (plan: string): string[] => plan.split(/\r?\n/);

const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?=\S)/;
const cellsOf = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());

/** The plan as Markdown nests it. A code block stays with the text it stands in. `opens`: a line that starts what is said of a step. */
function parse(plan: string, opens: (line: string) => boolean): Block {
  const root: Block = { kind: "root", depth: 0, text: "", parent: null, children: [], from: 0, to: -1 };
  let n = -1;
  const add = (parent: Block, b: Pick<Block, "kind" | "depth" | "text"> & Partial<Block>): Block => {
    const made: Block = { ...b, parent, children: [], from: n, to: n };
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
  for (const raw of linesOf(plan)) {
    n++;
    const line = raw.replaceAll("\t", "    ");
    // Inside a block only a bare fence ends it, and a fence with more of itself after it on the line opens none.
    const mark: string | undefined = (fence ? /^\s*(`{3,}|~{3,})\s*$/ : /^\s*(`{3,}(?=[^`]*$)|~{3,})/).exec(line)?.[1];
    if (fence || mark) {
      if (at.kind !== "item" && at.kind !== "text") at = add(at.kind === "row" ? at.parent! : at, { kind: "text", depth: 0, text: "" });
      at.text += `\n${line}`;
      at.to = n;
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
    } else if (!gap && (at.kind === "item" || at.kind === "text") && !(/[.!?:;][)*_`"”']*\s*$/.test(at.text) && opens(line))) {
      at.text += `\n${line}`;
      at.to = n;
    }
    else at = add(indent > 0 ? holder() : at.kind === "root" ? at : section(at), { kind: "text", depth: indent, text: line });
    gap = false;
  }
  return root;
}

/** Markdown writes a sign it would act on with a backslash before it: `look\_up\_owner`. */
const unescaped = (s: string) => s.replace(/\\(?=[!-/:-@[-`{-~])/g, "");
const fold = (s: string) => oneLine(unescaped(visible(s))).toLowerCase();
/** The same without its marks, wherever they stand: `**Enrich** company`. An underscore inside a word is part of it. */
const unmarked = (s: string) => fold(s).replace(/[*`"“”]|~~|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "").replace(/\s+/g, " ").trim();
/** A name as it stands alone in a table cell. */
const bare = (s: string) => fold(s).replace(/^[*_`"“']+|[*_`"”']+$/g, "").trim();
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What may stand before the name of the step a line is about: its number, and what kind of step it is. */
const NUMBER = /^(?:(?:step|node)\s+)?#?(\d+)[.):]?\s+/;
const KIND = /^(?:trigger|agent|ai(?: step)?|tool|sub-?workflow|function|code|conditional|condition|merge|delay|rep task|message|waterfall|step)\s*(?:\([^()]{0,200}\)\s*)?:\s*/;

/**
 * The step whose own text this is: its first words are the step's name, and the name ends there. `Find` is not the start
 * of `Find buyers`, and a line that opens with two steps is about neither alone.
 */
function headOf(text: string, names: readonly string[]): string | undefined {
  const starts = [...new Set([fold(text), unmarked(text)])];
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

/** The step a block's own first words name, or the cell of its row that names one. */
function ownStep(b: Block, names: readonly string[]): string | undefined {
  if (b.kind !== "row") return headOf(b.text, names);
  const cells = b.cells ?? [];
  const column = b.header?.findIndex((h) => /^(?:node|step)(?: name)?$/.test(bare(h))) ?? -1;
  const cell = column >= 0 ? cells[column] : /^\d+[.)]?$/.test(cells[0] ?? "") ? cells[1] : cells[0];
  return cell === undefined ? undefined : names.find((n) => n === bare(cell) || unmarked(n) === unmarked(cell));
}

/** The step a block belongs to: by its own first words, or by the ones it hangs under. */
function ownerOf(b: Block, names: readonly string[]): string | undefined {
  for (let at: Block | null = b; at && at.kind !== "root"; at = at.parent) {
    const own = ownStep(at, names);
    if (own !== undefined) return own;
  }
  return undefined;
}

const everyBlock = (b: Block): Block[] => [b, ...b.children.flatMap(everyBlock)];
/** A piece of text without its emphasis and quotes, for looking up words an agent copied. */
export const asWords = (s: string): string => oneLine(unescaped(s)).replace(/[*`_"“”]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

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

/** The names of the draft's steps as the lookups below take them: folded, the longest first. */
const known = (step: string, names: Iterable<string>) => [...new Set([step, ...names].map(fold))].filter(Boolean).sort((a, b) => b.length - a.length);
const parsed = (plan: string, names: readonly string[]) => parse(plan, (line) => headOf(line, names) !== undefined);

export interface Quoted {
  /** The whole sentences the words stand in, for the check of what they ask. */
  sentence: string;
  /** The lines they stand on, from 0. */
  from: number;
  to: number;
}

/** Every place in the step's own text where these words stand. `names` are all steps of the draft. */
export function quotedOf(plan: string, words: string, step: string, names: Iterable<string>): Quoted[] {
  const said = asWords(words);
  const steps = known(step, names);
  const lines = linesOf(plan);
  return everyBlock(parsed(plan, steps)).flatMap((b): Quoted[] => {
    if (b.kind === "root" || (b.kind === "row" && !b.cells)) return [];
    const own = b.kind === "row" ? b.cells!.filter((c) => asWords(c).includes(said)) : [b.text];
    const sentence = own.map((t) => sentencesWith(t, said)).filter((x) => x !== null).join(" ") || (b.kind === "row" && asWords(b.text).includes(said) ? asWords(b.text) : "");
    if (!sentence || ownerOf(b, steps) !== fold(step)) return [];
    // The fewest of its lines that hold the words.
    const holds = (from: number, to: number) => asWords(lines.slice(from, to + 1).join("\n")).includes(said);
    let { from, to } = b;
    while (from < to && holds(from + 1, to)) from++;
    while (from < to && holds(from, to - 1)) to--;
    return [{ sentence, from, to }];
  });
}

/** Lines of the plan, from 0, both ends included. */
export interface Lines { from: number; to: number }

/**
 * The whole section line `at` stands in, in the order of the plan: from its nearest heading to the next one of the same
 * or a higher level, or, when a heading above that one is the step's own, everything under that. Before it, each heading
 * it hangs under with the text that opens it, since that may say how the rest is meant. A plan without headings is one section.
 */
export function sectionOf(plan: string, at: number, step: string, names: Iterable<string>): Lines[] {
  const steps = known(step, names);
  const all = everyBlock(parsed(plan, steps));
  const headings = all.filter((b) => b.kind === "heading");
  const last = linesOf(plan).length - 1;
  const before = (stop: Block | undefined) => (stop ? stop.from - 1 : last);
  let own = headings.filter((h) => h.from <= at).at(-1);
  if (!own) return trimmed(plan, [{ from: 0, to: last }]);
  const above: Block[] = [];
  for (let h = own.parent; h && h.kind === "heading"; h = h.parent) {
    above.unshift(h);
    if (headOf(h.text, steps) === fold(step)) {
      own = h;
      above.length = 0;
    }
  }
  const next = (h: Block) => headings[headings.indexOf(h) + 1];
  const end = headings.slice(headings.indexOf(own) + 1).find((h) => h.depth <= own.depth);
  return trimmed(plan, [{ from: 0, to: headings[0]!.from - 1 }, ...above.map((h) => ({ from: h.from, to: before(next(h)) })), { from: own.from, to: before(end) }]);
}

/** Without the blank lines at the end of each part, and without a part that has no others. */
function trimmed(plan: string, parts: readonly Lines[]): Lines[] {
  const lines = linesOf(plan);
  return parts.flatMap(({ from, to }) => {
    while (to >= from && !lines[to]!.trim()) to--;
    return to < from ? [] : [{ from, to }];
  });
}

/** The numbers the plan gives this step where it speaks of it: `3. Code: Enrich`, `### Node 3: Enrich`, a row's first cell. */
export function numbersOf(plan: string, step: string, names: Iterable<string>): number[] {
  const steps = known(step, names);
  const lines = linesOf(plan);
  const found = everyBlock(parsed(plan, steps)).filter((b) => b.kind !== "root" && ownStep(b, steps) === fold(step)).flatMap((b) => [
    b.kind === "item" ? /^\s*(\d+)[.)]\s/.exec(lines[b.from]!)?.[1] : undefined,
    b.kind === "row" ? /^(?:(?:step|node)\s+)?#?(\d+)[.)]?$/.exec(bare(b.cells?.[0] ?? ""))?.[1] : NUMBER.exec(unmarked(b.text))?.[1],
  ]);
  return [...new Set(found.filter((n) => n !== undefined).map(Number))].sort((a, b) => a - b);
}

const AND = "(?:\\s*(?:,|&|/|-|\\band\\b|\\bor\\b|\\bto\\b|\\bthrough\\b))+\\s*";
/** "node 3", "step #3", "steps 1, 3 and 5", "nodes 2-4". */
const BY_NUMBER = new RegExp(`(?<![\\p{L}\\p{N}])(?:nodes?|steps?)[\\s-]*(?:(?:no\\.?|number)\\s*)?#?(\\d{1,4}(?:${AND}(?:(?:nodes?|steps?)\\s*)?#?\\d{1,4})*)`, "gu");
function numbersIn(text: string): (n: number) => boolean {
  const spans = [...text.matchAll(BY_NUMBER)].flatMap((m) => {
    const all = [...m[1]!.matchAll(/\d+/g)];
    return all.map((x, i) => {
      const from = Number(x[0]);
      const next = all[i + 1];
      const to = next && /^(?:[^,&/]*(?:-|\bto\b|\bthrough\b))[^,&/]*$/.test(m[1]!.slice(x.index + x[0].length, next.index)) ? Number(next[0]) : from;
      return [from, Math.max(from, to)] as const;
    });
  });
  return (n) => spans.some(([from, to]) => from <= n && n <= to);
}

/** Every line that names exactly this step, by its name or by its number, also with either broken over two lines, and the heading it stands under. */
export function namesStep(plan: string, step: string, names: Iterable<string>): { line: number; under?: string }[] {
  const steps = known(step, names);
  const own = unmarked(step);
  const whole = (name: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(name)}(?![\\p{L}\\p{N}_]|\\.\\d)`, "gu");
  const longer = steps.map(unmarked).filter((x) => x !== own && x.includes(own)).map(whole);
  const numbers = numbersOf(plan, step, steps);
  const named = (raw: string) => {
    const text = unmarked(raw);
    const has = numbersIn(text);
    // `Find` isn't named by "Find buyers", so the longer names are taken out first.
    return numbers.some(has) || (own !== "" && whole(own).test(longer.reduce((t, x) => t.replace(x, "\u0000"), text)));
  };
  const lines = linesOf(plan);
  const headings = everyBlock(parsed(plan, steps)).filter((b) => b.kind === "heading");
  return lines.flatMap((l, line) => {
    const next = lines[line + 1];
    if (!named(l) && !(next !== undefined && !named(next) && named(`${l} ${next.trim()}`))) return [];
    const under = headings.filter((h) => h.from <= line).at(-1)?.text;
    return [{ line, ...(under ? { under: oneLine(under) } : {}) }];
  });
}
