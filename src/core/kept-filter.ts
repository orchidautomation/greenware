/**
 * Saved audience filters and count queries as committed files keep them (ORCHID-765). A filter can list the people and
 * companies who opted out, so a committed file keeps what the filter does, how many values it leaves out and a keyed
 * hash of them; the filter as Clay has it stays in `.greenware/filters/`, which git ignores.
 *
 * Nothing is compared on the hidden form. `sameAsKept` compares the filter Clay answers with a keyed hash of the one
 * that was recorded, so what is hidden, or how, can never make two filters look alike or different.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FactoryError, writeAtomic } from "./fsutil.ts";
import { canonical, keyedHash, secretHint } from "./integrity.ts";
import { hideClay, hidePeople, holdsMarker, marker } from "./private-data.ts";

/** A target list this long is a list of accounts, not a rule. */
const A_LIST = 5;
const NOT_VALUES = /^(?:not|no)?(?:empty|withinlast|withinnext|true|false)$/i;
const LEAVES_OUT = /^(?:not?(?=[A-Z_ ])|not$|does ?_?not|ne$|neq$|nin$|exclud)/i;
const ADDRESS = /^(?:https?:\/\/)?(?:[\p{L}\p{N}-]{1,63}\.){1,6}\p{L}{2,24}(?:[/?#]\S{0,400})?$/iu;
/** Fields that say who, whose values are people and companies whatever they look like. */
const WHO = /(?:^|[^a-z])(?:name|email|domain|website|url|linkedin|phone|company|account|contact|person)s?(?:$|[^a-z])/i;

const isPerson = (v: string) => hidePeople(v) !== v;
const words = (v: unknown): string => (typeof v === "string" ? v.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ") : Array.isArray(v) ? v.map(words).join(" ") : "");

const valuesOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).flatMap((v) => (/[,;\n]/.test(v) ? v.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean) : [v.trim()]));

function conditionOf(n: Record<string, unknown>): { negated: boolean; field: string } {
  const operator = [n.operator, n.op].find((o): o is string => typeof o === "string") ?? "";
  return { negated: LEAVES_OUT.test(operator) && !NOT_VALUES.test(operator), field: [n.key, n.field, n.fieldName, n.column, n.dataPath].map(words).join(" ") };
}

/** The values of one condition, hidden when they are people or companies; the same value otherwise. */
function hideValues(value: unknown, leavesOut: boolean, field: string, root: string | null): unknown {
  const all = valuesOf(value);
  if (!all.length || all.every((v) => holdsMarker(v))) return value;
  const people = all.filter(isPerson).length;
  const who = all.some((v) => ADDRESS.test(v));
  const hide = people > 0 || (leavesOut ? who || WHO.test(field) || all.length >= 3 : who && all.length >= A_LIST);
  if (!hide) return value;
  const kind = leavesOut ? "opt-out value" : people ? "contact" : "company";
  const said = `${all.length} ${all.length === 1 ? kind : kind === "company" ? "companies" : `${kind}s`}`;
  const hash = root === null ? null : keyedHash(root, canonical(value));
  const mark = marker(said, hash ? hash.slice(0, 16) : "");
  return Array.isArray(value) ? [mark] : mark;
}

/** A filter AST with its opt-out values, contacts and keys hidden, each list by its count and keyed hash. The same object when it holds none. */
export function hideFilter<T>(filter: T, root: string | null = null): T {
  const visit = (node: unknown, leavesOut: boolean): unknown => {
    if (Array.isArray(node)) {
      const next = node.map((x) => visit(x, leavesOut));
      return next.every((x, i) => x === node[i]) ? node : next;
    }
    if (!node || typeof node !== "object") return typeof node === "string" && isPerson(node) ? hidePeople(node) : node;
    const n = node as Record<string, unknown>;
    const { negated, field } = conditionOf(n);
    const out = leavesOut || negated;
    const next = Object.fromEntries(Object.entries(n).map(([k, v]) => [k, k === "value" || k === "values" ? (v && typeof v === "object" && !Array.isArray(v) ? visit(v, out) : hideValues(v, out, field, root)) : visit(v, out)]));
    return Object.entries(next).every(([k, v]) => v === n[k]) ? node : next;
  };
  return visit(hideClay(filter), false) as T;
}

interface Part {
  kind: "text" | "word" | "number" | "op" | "(" | ")" | ",";
  text: string;
  at: number;
  end: number;
}
/** Quotes that aren't the query's own, a backslash outside a text and a comment: what follows one can't be told for certain. */
const UNSURE = /[\\“”„‟‘’‚‛«»‹›＂＇]|--|\/\*/y;
const PART = /(?<word>[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}_][\p{L}\p{N}_-]*)*)|(?<number>\d[\w.:-]*)|(?<mark>[(),])|(?<op>[!<>=~≠]+|.)/uy;

/** A query in its parts. Null: where a value starts or ends can't be told for certain. */
function partsOf(query: string): Part[] | null {
  const out: Part[] = [];
  for (let at = 0; at < query.length; ) {
    const c = query[at]!;
    if (/\s/.test(c)) { at++; continue; }
    if (c === '"' || c === "'") {
      let end = at + 1;
      while (end < query.length && query[end] !== c) end += query[end] === "\\" ? 2 : 1;
      // `"a\" and name != "Northwind"`: the text after a quote that isn't the end of the value stands right beside it.
      if (end >= query.length || /[\p{L}\p{N}_\\"']/u.test(`${query[at - 1] ?? " "}${query[end + 1] ?? " "}`)) return null;
      out.push({ kind: "text", text: query.slice(at + 1, end), at, end: end + 1 });
      at = end + 1;
      continue;
    }
    UNSURE.lastIndex = PART.lastIndex = at;
    if (UNSURE.test(query)) return null;
    const g = PART.exec(query)!.groups!;
    const text = (g.word ?? g.number ?? g.mark ?? g.op)!;
    out.push({ kind: g.word ? "word" : g.number ? "number" : g.mark ? (text as ",") : "op", text, at, end: at + text.length });
    at += text.length;
  }
  return out;
}

/** Words that compare, and words that stand for a value without being a name. */
const COMPARES = /^(?:not|is|in|contains?|i?like|equals?|(?:starts|ends|begins)_?with|(?:not|does_not|is)_\w+)$/i;
const LITERAL = /^(?:true|false|null|empty|today|now|and|or|asc|desc)$/i;
const SAYS_NOT = /(?:^| )(?:not|none|nin|neq?|exclud\w*|without|except)(?: |$)/i;
/** How deep a query's brackets go before gw doesn't read it. */
const DEEPEST = 200;

/** `query` with the names in what it leaves out hidden. Null: it can't be read for certain. */
function withoutNames(query: string, root: string | null): string | null {
  const parts = partsOf(query);
  if (!parts) return null;
  const closes: number[] = [];
  const open: number[] = [];
  for (const [i, x] of parts.entries()) {
    if (x.kind === "(" && open.push(i) > DEEPEST) return null;
    if (x.kind === ")") {
      if (!open.length) return null;
      closes[open.pop()!] = i;
    }
  }
  if (open.length) return null;
  const is = (i: number, re: RegExp) => parts[i]?.kind === "word" && re.test(parts[i]!.text);
  const past = (i: number) => (parts[i]!.kind === "(" ? closes[i]! : i) + 1;
  const marks: Array<{ at: number; end: number; mark: string }> = [];
  let sure = true;

  /** The conditions between two parts, each up to the next `and` or `or` of its own level. */
  const level = (from: number, to: number, leavesOut: boolean, outer: string): void => {
    let start = from;
    let between = false;
    for (let i = from; i < to; i = past(i)) {
      if (is(i, /^between$/i)) between = true;
      else if (between && is(i, /^and$/i)) between = false;
      else if (is(i, /^(?:and|or|where)$/i) || (is(i, /^(?:order|group)$/i) && is(i + 1, /^by$/i)) || (is(i, /^limit$/i) && parts[i + 1]?.kind === "number")) {
        condition(start, i, leavesOut, outer);
        start = i + 1;
      }
    }
    condition(start, to, leavesOut, outer);
  };

  const condition = (from: number, to: number, leavesOut: boolean, outer: string): void => {
    const own: number[] = [];
    const lists: Array<[from: number, to: number]> = [];
    const nested: Array<[from: number, to: number]> = [];
    for (let i = from; i < to; i = past(i)) {
      if (parts[i]!.kind !== "(") { own.push(i); continue; }
      const end = closes[i]!;
      let conditions = false;
      for (let k = i + 1; k < end && !conditions; k = past(k)) conditions = parts[k]!.kind === "op" ? /[!<>=~≠]/.test(parts[k]!.text) : parts[k]!.kind === "(" || is(k, /^(?:and|or|not|in|not_in|select)$/i);
      (conditions ? nested : lists).push([i + 1, end]);
    }
    /** `"org_name" != "x"`: the first is the field, where something to compare it with follows. */
    const isName = (i: number) => {
      if (parts[i + 1]?.text === "." || parts[i - 1]?.text === ".") return true;
      let k = i + 1;
      while (k < to && (parts[k]!.kind === "op" || is(k, COMPARES))) k++;
      return k > i + 1 && k < to && (["text", "number", "("].includes(parts[k]!.kind) || is(k, LITERAL));
    };
    const texts = own.filter((i) => parts[i]!.kind === "text" && !isName(i));
    const first = own.find((i) => parts[i]!.kind === "word" && !/^not$/i.test(parts[i]!.text));
    const negated = leavesOut || own.some((i) => {
      const { kind, text } = parts[i]!;
      if (kind === "op") return /[!≠]|<>/.test(text);
      // `do_not_contact = "x"` starts with a field's name, `not_in(name, "x")` and `name.not_in("x")` with what is asked.
      return kind === "word" && (i !== first || parts[i + 1]?.kind === "(") && SAYS_NOT.test(words(text.split(".").at(-1)));
    });
    const named = [...own.filter((i) => !texts.includes(i)), ...lists.flatMap(([a, b]) => Array.from({ length: b - a }, (_, k) => a + k).filter((i) => parts[i]!.kind === "word"))];
    const field = named.filter((i) => parts[i]!.kind !== "op" && parts[i]!.kind !== ",").map((i) => parts[i]!.text).join(" ") || outer;
    for (const [a, b] of nested) level(a, b, negated, field);
    if (!negated) return;
    // A name without quotes (`org_name != Northwind`) can't be told from another field.
    const bare = (i: number) => parts[i]!.kind === "word" && !LITERAL.test(parts[i]!.text) && parts[i + 1]?.kind !== "(";
    if (own.some((i) => bare(i) && !COMPARES.test(parts[i]!.text) && i > from && (/[<>=~≠]/.test(parts[i - 1]!.kind === "op" ? parts[i - 1]!.text : "") || is(i - 1, /^(?:not_)?(?:in|contains?|i?like|equals?)$/i)))) sure = false;
    if (lists.some(([a, b]) => Array.from({ length: b - a }, (_, k) => a + k).some((i) => bare(i) && (i > a || (a - 2 !== first && is(a - 2, COMPARES)))))) sure = false;
    /** Without a plain field's name to go by, a value is taken for a person's or a company's. */
    const who = /^[\p{L}\p{N}_ .:-]+$/u.test(field) ? field : "name";
    const hide = (list: readonly number[]) => {
      if (!list.length) return;
      const items = list.map((i) => parts[i]!.text);
      const safe = hideValues(items, true, who, root);
      if (safe !== items) marks.push({ at: parts[list[0]!]!.at, end: parts[list.at(-1)!]!.end, mark: (safe as string[])[0]! });
    };
    for (const i of texts) hide([i]);
    for (const [a, b] of lists) hide(Array.from({ length: b - a }, (_, k) => a + k).filter((i) => parts[i]!.kind === "text"));
  };
  level(0, parts.length, false, "");
  if (!sure) return null;
  let out = "";
  let at = 0;
  for (const m of marks.sort((a, b) => a.at - b.at)) {
    out += `${query.slice(at, m.at)}"${m.mark}"`;
    at = m.end;
  }
  return out + query.slice(at);
}

/**
 * The same for a DSL count query: `email not_in ("…", "…")`, `not (email in ("…"))`, `domain != "…"`. One gw can't read
 * for certain (a quote that never closes, curly quotes, a name without quotes) is hidden whole, but for what it counts.
 */
export function hideQuery(query: string, root: string | null = null): string {
  const shown = withoutNames(query, root);
  if (shown !== null) return hidePeople(shown);
  const start = /^\s*(?:count|select)\s+from\s+[a-z]{1,40}\s+where\s/i.exec(query)?.[0] ?? "";
  return `${start}"${marker("a query gw could not read", root === null ? "" : (keyedHash(root, canonical(query)) ?? "").slice(0, 16))}"`;
}

const TEXT = String.raw`"(?:[^"\\\n]|\\.){0,2000}"|'(?:[^'\\\n]|\\.){0,2000}'`;
const LIST = String.raw`\((?:[^()"'\n]|${TEXT}){1,100000}\)`;
/** A condition that leaves something out, as plan.md and the like write one between their own words. */
const CONDITION = new RegExp(String.raw`\bnot\s{0,8}\((?:[^()"'\n]|${TEXT}|${LIST}){1,2000}\)|(?:\bnot\s{1,8})?[\w."]{1,80}\s{0,8}(?:(?:!=|<>|=)|\b(?:not_in|(?:not\s{1,8})?(?:in|contains|i?like))\b)\s{0,8}(?:${LIST}|${TEXT})`, "gi");
/** Whether a text a person reads holds a condition that names who is left out. */
export const namesLeftOut = (text: string): boolean => [...text.matchAll(CONDITION)].some(([x]) => (withoutNames(x, null) ?? x) !== x);

export interface Kept<T> {
  shown: T;
  /** The keyed hash of the whole raw value; absent when nothing in it is hidden and `shown` is all of it. */
  hash?: string;
}

const storePath = (root: string, hash: string) => join(root, ".greenware", "filters", `${hash}.json`);

/** What a committed file keeps of `raw`, once `raw` itself is in `.greenware/filters/`. */
export function keep<T>(root: string, raw: T, hide: (raw: T) => T): Kept<T> {
  const shown = hide(raw);
  if (canonical(shown) === canonical(raw)) return { shown: raw };
  const hash = keyedHash(root, canonical(raw));
  if (!hash) throw new FactoryError(`can't record an audience filter: ${secretHint(root)}`);
  const path = storePath(root, hash);
  if (!existsSync(path)) writeAtomic(path, `${JSON.stringify(raw)}\n`, 0o600);
  return { shown, hash };
}

export const keepFilter = (root: string, raw: unknown) => keep(root, raw, (x) => hideFilter(x, root));

/** The recorded value as it was, or undefined when what was hidden isn't on this machine. */
export function rawOf<T>(root: string, kept: Kept<T>): T | undefined {
  if (!kept.hash) return kept.shown;
  if (!/^[0-9a-f]{64}$/.test(kept.hash)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(storePath(root, kept.hash), "utf8")) as T;
    return keyedHash(root, canonical(raw)) === kept.hash ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `live` is exactly what was recorded, judged on the raw values. */
export const sameAsKept = (root: string, kept: Kept<unknown>, live: unknown): boolean => (kept.hash ? keyedHash(root, canonical(live ?? null)) === kept.hash : canonical(kept.shown ?? null) === canonical(live ?? null));

/** Where a person finds what a committed file hid, for a command that puts it back. */
export const keptAt = (root: string, hash: string) => storePath(root, hash);

// ---------------------------------------------------------------- workspace.json

/**
 * `gw client refresh` writes workspace.json before a factory has its signing secret, so its raw filters are found by
 * the collection they came from, not by a hash.
 */
const factsStore = (path: string) => join(dirname(dirname(dirname(path))), ".greenware", "workspace", `${basename(dirname(path))}.json`);

type Lists = Record<string, Array<{ id: string; filter?: unknown }>>;

/** The facts as workspace.json keeps them, and the raw filters beside the factory's secret. */
export function keepFacts<T extends { collectedAt: string; audiences: Lists }>(root: string, path: string, facts: T): T {
  const hidden: Record<string, unknown> = {};
  const audiences = Object.fromEntries(Object.entries(facts.audiences).map(([type, list]) => [type, list.map((a) => {
    const filter = hideFilter(a.filter, root);
    if (filter === a.filter) return a;
    hidden[a.id] = a.filter;
    return { ...a, filter };
  })]));
  if (!Object.keys(hidden).length) return facts;
  writeAtomic(factsStore(path), `${JSON.stringify({ collectedAt: facts.collectedAt, filters: hidden })}\n`, 0o600);
  return { ...facts, audiences };
}

/** Whether workspace.json counts who a filter names and the filter itself isn't on this machine. */
export function filtersMissing(path: string): boolean {
  try {
    const facts = JSON.parse(readFileSync(path, "utf8")) as { collectedAt: string; audiences: Lists };
    const raw = rawFacts(path, facts);
    return raw !== facts && Object.entries(raw.audiences).some(([type, list]) => list.some((a, i) => a.filter === null && facts.audiences[type]![i]!.filter !== null));
  } catch {
    return false; // its own check says what is wrong with it
  }
}

/** The facts with the filters Clay has. A hidden one that isn't on this machine reads as unknown, never as its marker. */
export function rawFacts<T extends { collectedAt: string; audiences: Lists }>(path: string, facts: T): T {
  if (!Object.values(facts.audiences).some((list) => list.some((a) => holdsMarker(JSON.stringify(a.filter ?? null))))) return facts;
  let filters: Record<string, unknown> = {};
  try {
    const kept = JSON.parse(readFileSync(factsStore(path), "utf8")) as { collectedAt?: unknown; filters?: Record<string, unknown> };
    if (kept.collectedAt === facts.collectedAt && kept.filters) filters = kept.filters;
  } catch {
    // A clone without .greenware: `gw client refresh` reads the filters again.
  }
  const audiences = Object.fromEntries(Object.entries(facts.audiences).map(([type, list]) => [type, list.map((a) => (holdsMarker(JSON.stringify(a.filter ?? null)) ? { ...a, filter: filters[a.id] ?? null } : a))]));
  return { ...facts, audiences };
}
