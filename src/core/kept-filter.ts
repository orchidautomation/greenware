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
function hideValues(value: unknown, leavesOut: boolean, field: string, root: string | null, every = false): unknown {
  const all = valuesOf(value);
  if (!all.length || all.every((v) => holdsMarker(v))) return value;
  const people = all.filter(isPerson).length;
  const who = all.some((v) => ADDRESS.test(v));
  const hide = every || people > 0 || (leavesOut ? who || WHO.test(field) || all.length >= 3 : who && all.length >= A_LIST);
  if (!hide) return value;
  const kind = leavesOut || every ? "opt-out value" : people ? "contact" : "company";
  const said = `${all.length} ${all.length === 1 ? kind : kind === "company" ? "companies" : `${kind}s`}`;
  const hash = root === null ? null : keyedHash(root, canonical(value));
  const mark = marker(said, hash ? hash.slice(0, 16) : "");
  return Array.isArray(value) ? [mark] : mark;
}

/**
 * A filter AST with its opt-out values, contacts and keys hidden, each list by its count and keyed hash. The same object when it holds none.
 * `every`: the whole filter says who is left out, so each text it compares with is an opt-out value, whatever the operator (ORCHID-746).
 */
export function hideFilter<T>(filter: T, root: string | null = null, every = false): T {
  const visit = (node: unknown, leavesOut: boolean): unknown => {
    if (Array.isArray(node)) {
      const next = node.map((x) => visit(x, leavesOut));
      return next.every((x, i) => x === node[i]) ? node : next;
    }
    if (!node || typeof node !== "object") return typeof node === "string" && isPerson(node) ? hidePeople(node) : node;
    const n = node as Record<string, unknown>;
    const { negated, field } = conditionOf(n);
    const out = leavesOut || negated;
    const next = Object.fromEntries(Object.entries(n).map(([k, v]) => [k, k === "value" || k === "values" ? (v && typeof v === "object" && !Array.isArray(v) ? visit(v, out) : hideValues(v, out, field, root, every)) : visit(v, out)]));
    return Object.entries(next).every(([k, v]) => v === n[k]) ? node : next;
  };
  return visit(hideClay(filter), false) as T;
}

/** The texts `hideFilter` takes out of a filter, for the words written about it. */
export function hiddenIn(filter: unknown, every = false): string[] {
  const texts = (x: unknown): string[] => (Array.isArray(x) ? x.flatMap(texts) : typeof x === "string" ? [x] : []);
  const walk = (raw: unknown, shown: unknown): string[] => {
    if (raw === shown || !raw || typeof raw !== "object") return [];
    return Object.entries(raw).flatMap(([k, v]) => {
      const now = (shown as Record<string, unknown>)[k];
      return (k === "value" || k === "values") && (typeof v !== "object" || Array.isArray(v)) ? (v === now ? [] : texts(v).flatMap((t) => [t, ...valuesOf(t)])) : walk(v, now);
    });
  };
  return walk(filter, hideFilter(filter, null, every));
}

/** Where a query says `not`, up to the next `and` or `or` of its own level: `not email in (…)`, `not (email in (…) or domain = "…")`. */
function negatedIn(query: string): Array<[from: number, to: number]> {
  const all = [...query.matchAll(/"[^"]*"|'[^']*'|[\w.]+|[()]/g)];
  return all.flatMap((t, i): Array<[number, number]> => {
    if (!/^not$/i.test(t[0])) return [];
    let depth = 0;
    const end = all.slice(i + 1).find(({ 0: x }) => {
      if (x === "(") depth++;
      return (x === ")" && --depth < 0) || (depth === 0 && /^(?:and|or)$/i.test(x));
    });
    return [[t.index, end?.index ?? query.length]];
  });
}

/** The same for a DSL count query: `email not_in ("…", "…")`, `not (email in ("…"))`, `domain != "…"`. */
export function hideQuery(query: string, root: string | null = null, every = false): string {
  const mark = (all: string, start: string, field: string, value: string, end = "") => {
    const items = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
    const safe = hideValues(items, true, field, root, every);
    return safe === items ? all : `${start}"${(safe as string[])[0]}"${end}`;
  };
  /** What a comparison lists where a `not` around it leaves those values out. */
  const inside = (text: string, re: RegExp) => {
    const spans = every ? [[0, text.length] as const] : negatedIn(text);
    return text.replace(re, (all: string, start: string, field: string, value: string, end: string, at: number) => (spans.some(([a, b]) => at >= a && at < b) ? mark(all, start, field, value, end) : all));
  };
  const negated = inside(inside(query, /(([\w.]{1,80})\s{1,8}(?:in|contains|like)\s{0,8}\()([^()]{1,200000})(\))/gi), /(([\w.]{1,80})\s{0,8}(?:=|\b(?:contains|i?like|starts_with|ends_with)\b)\s{0,8})("[^"]{0,2000}"|'[^']{0,2000}')()/gi);
  return hidePeople(
    negated
      .replace(/(([\w.]{1,80})\s{1,8}(?:not_in|not\s{1,8}(?:in|contains|like))\s{0,8}\()([^()]{1,200000})(\))/gi, (all, start: string, field: string, value: string, end: string) => mark(all, start, field, value, end))
      .replace(/(([\w.]{1,80})\s{0,8}(?:!=|<>|\bnot\s{1,8}(?:contains|like)\b)\s{0,8})("[^"]{0,2000}"|'[^']{0,2000}')/gi, (all, start: string, field: string, value: string) => mark(all, start, field, value)),
  );
}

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

export const keepFilter = (root: string, raw: unknown, every = false) => keep(root, raw, (x) => hideFilter(x, root, every));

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

/** The facts as workspace.json keeps them, and the raw filters beside the factory's secret. `out`: the audiences that say who opted out. */
export function keepFacts<T extends { collectedAt: string; audiences: Lists }>(root: string, path: string, facts: T, out: ReadonlySet<string> = new Set()): T {
  const hidden: Record<string, unknown> = {};
  const audiences = Object.fromEntries(Object.entries(facts.audiences).map(([type, list]) => [type, list.map((a) => {
    const filter = hideFilter(a.filter, root, out.has(a.id));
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
