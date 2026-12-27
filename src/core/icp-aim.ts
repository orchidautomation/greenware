import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rowAudienceIds } from "./audience-recipes.ts";
import { Masked, type Part, PARTS, sizesOf } from "./icp-read.ts";
import { andList, countryKey, orList, type Rule, sizeInside, type SizeRange, sizeWords, storedSize, valueKey } from "./icp-rule.ts";
import type { Deliverable } from "./schemas.ts";
import { audienceTable, section } from "./validate.ts";
import { readWorkspaceFacts } from "./workspace.ts";

/**
 * Which companies a play would reach, compared with the approved customer profile at Gate A (ORCHID-745). "Inside" is a
 * proof: every source of the play was found, gw could follow its filter, and each limit of the profile is matched by a
 * limit there. Anything gw can't follow (a negation, another kind of group, a part match, a source with no filter) proves
 * nothing and is named. What the play says of itself can only warn, never prove.
 */

/** The approved profile's own field ids, by part. */
export type FieldIds = Partial<Record<Part, string>>;

/** `whose`: the field of the company a record is, or of the person it is, who may live elsewhere. */
interface Leaf {
  field: string;
  op: string;
  value: unknown;
  whose: "company" | "person";
}
/** A condition, as a saved filter or a query holds it. `unknown`: it says nothing gw may rely on. */
type Node = { all: Node[] } | { any: Node[] } | Leaf | { unknown: true };
const UNKNOWN: Node = { unknown: true };

const record = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const GROUP_KEYS = new Set(["type", "combinationMode", "items", "id"]);
const LEAF_KEYS = new Set(["type", "key", "dataPath", "rawPathPrefix", "entityType", "operator", "value", "companyRole", "id"]);
/** A saved filter's tree. A node with a property gw doesn't know could mean the opposite, so it is unknown as a whole. */
function ofFilter(x: unknown): Node {
  const o = record(x);
  if (!o) return UNKNOWN;
  const only = (known: ReadonlySet<string>) => Object.entries(o).every(([k, v]) => known.has(k) || v === undefined || v === null || v === false);
  if (o.type === "GroupOp") {
    const mode = String(o.combinationMode).toLowerCase();
    if (!Array.isArray(o.items) || !only(GROUP_KEYS) || (mode !== "and" && mode !== "or")) return UNKNOWN;
    return mode === "and" ? { all: o.items.map(ofFilter) } : { any: o.items.map(ofFilter) };
  }
  const path = Array.isArray(o.dataPath) ? o.dataPath.map(String) : [];
  if (o.type !== "BinOp" || typeof o.key !== "string" || typeof o.operator !== "string" || !only(LEAF_KEYS) || (path.length && path.at(-1) !== o.key) || ![undefined, null, "current"].includes(o.companyRole as string)) return UNKNOWN;
  const entity = o.entityType ?? (path[0]?.startsWith("account") ? "ACCOUNT" : path[0]?.startsWith("contact") ? "CONTACT" : "");
  return entity === "ACCOUNT" || entity === "CONTACT" ? { field: o.key, op: o.operator, value: o.value, whose: entity === "ACCOUNT" ? "company" : "person" } : UNKNOWN;
}

const TOKEN = /\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?\d+(?:\.\d+)?)(?![\w.])|(<=|>=|<>|!=|[=<>(),+-])|([A-Za-z_][\w.]*))/y;
type Token = { text: string; value?: string | number };
/** A query's words, or null when it holds a sign gw doesn't know. */
function tokensOf(text: string): Token[] | null {
  const out: Token[] = [];
  let at = 0;
  while (text.slice(at).trim()) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(text);
    if (!m) return null;
    at = TOKEN.lastIndex;
    const quoted = m[1] ?? m[2];
    out.push(quoted !== undefined ? { text: "", value: quoted.replace(/\\(.)/g, "$1") } : m[3] !== undefined ? { text: "", value: Number(m[3]) } : { text: (m[4] ?? m[5])!.toLowerCase() });
  }
  return out;
}

/** What follows a query's `where`, as the same tree. Where gw loses its way in it, the whole query is unknown. */
function ofQuery(query: string): Node {
  const [, entity, where] = /^\s*(?:select|count)\s+from\s+(companies|people)\s+where\b([\s\S]*)$/i.exec(query) ?? [];
  const tokens = where === undefined ? null : tokensOf(where.replace(/;\s*$/, ""));
  if (!tokens?.length) return UNKNOWN;
  let at = 0;
  let lost = false;
  const is = (...words: string[]) => tokens[at] !== undefined && tokens[at]!.value === undefined && words.includes(tokens[at]!.text);
  const take = (...words: string[]) => is(...words) && Boolean(++at);
  const ends = () => at >= tokens.length || is("and", "or", ")", ",", "limit", "order");
  /** To the end of a condition gw can't follow, past any brackets in it. */
  const skip = (): Node => {
    for (let depth = 0; at < tokens.length && (depth > 0 || !ends()); at++) depth += Number(is("(")) - Number(is(")"));
    return UNKNOWN;
  };
  const values = (): unknown[] | null => {
    if (!take("(")) return tokens[at]?.value === undefined ? null : [tokens[at++]!.value];
    const out: unknown[] = [];
    do {
      if (tokens[at]?.value === undefined) return null;
      out.push(tokens[at++]!.value);
    } while (take(","));
    return take(")") ? out : null;
  };
  const one = (): Node => {
    if (take("not")) return one(), UNKNOWN;
    if (take("(")) {
      const inner = either();
      if (!take(")")) lost = true;
      return inner;
    }
    const field = tokens[at]?.value === undefined ? (tokens[at]?.text ?? "") : "";
    if (!/^[a-z_][\w.]*$/.test(field)) {
      lost = true;
      return at++, skip();
    }
    at++;
    // "people.any(…)" is about some other record, and "country not in (…)" says where not.
    if (is("(", "not")) return skip();
    const op = tokens[at]?.value === undefined ? (tokens[at]?.text ?? "") : "";
    at++;
    const from = at;
    let value = values();
    if (op === "between" && value && take("and")) value = ((to) => (to ? [...value!, ...to] : null))(values());
    if (!value) at = from;
    if (!value || !ends()) return skip();
    // Where a person lives isn't where the company is; "parent.country" is another company.
    const own = /^(?:current_)?(?:account|company)\.\w+$/.test(field) || (entity!.toLowerCase() === "companies" && !field.includes("."));
    return own || !field.includes(".") ? { field: field.split(".").at(-1)!, op, value, whose: own ? "company" : "person" } : UNKNOWN;
  };
  const both = (): Node => {
    const all = [one()];
    while (take("and")) all.push(one());
    return { all };
  };
  const either = (): Node => {
    const any = [both()];
    while (take("or")) any.push(both());
    return any.length === 1 ? any[0]! : { any };
  };
  const tree = either();
  return lost || !(at >= tokens.length || is("limit", "order")) ? UNKNOWN : tree;
}

const OF = "(?:(?:company|org|organi[sz]ation|account|hq|headquarters?|linkedin|current|primary|total|num|number_of)_)*";
/** Names a field of the company itself goes by. "Deal size" and "parent country" are about something else. */
const NAMES: Record<Part, RegExp> = {
  size: new RegExp(`^(?:${OF}(?:employees?|headcount|ftes?|staff_count)(?:_(?:count|range|band|size|number|bucket|total))?|(?:company|org|organi[sz]ation)_size(?:_(?:range|band|bucket))?)$`),
  countries: new RegExp(`^${OF}country(?:_(?:code|name))?$`),
  industries: new RegExp(`^${OF}industry(?:_name)?$`),
};

/** A size a filter sets. `band`: a stored value such as "51-200", whose edges are spelled in more than one way. */
type Size = SizeRange & { band?: true };
/** What a filter lets through of one part. `whole`: it is sure that nothing else gets through. */
interface Reach<T> {
  seen: T[];
  whole: boolean;
}
function reach<T>(n: Node, leaf: (n: Leaf) => Reach<T> | null, meet: (a: T[], b: T[]) => T[]): Reach<T> {
  const go = (x: Node): Reach<T> => {
    if ("field" in x) {
      const r = leaf(x);
      return r ? { seen: r.seen, whole: r.whole && x.whose === "company" } : { seen: [], whole: false };
    }
    if ("unknown" in x) return { seen: [], whole: false };
    const inner = ("all" in x ? x.all : x.any).map(go);
    const limits = inner.filter((r) => r.whole);
    if ("all" in x && limits.length) return { seen: limits.map((r) => r.seen).reduce(meet), whole: true };
    return { seen: inner.flatMap((r) => r.seen), whole: "any" in x && inner.length > 0 && limits.length === inner.length };
  };
  const r = go(n);
  // Two limits that leave nothing are a mistake somewhere, and no proof.
  return { seen: r.seen, whole: r.whole && r.seen.length > 0 };
}

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
/** The operators gw knows, each by what it does. Any other says nothing. */
const OPS: ReadonlyArray<[RegExp, "is" | "part" | "from" | "over" | "to" | "under" | "between"]> = [
  [/^(?:==?|eq|equals?|in|is|isanyof|anyof)$/, "is"], [/^(?:contains?|containsany|startswith|endswith)$/, "part"], [/^between$/, "between"],
  [/^(?:>=|gte|greaterthanorequal(?:to|s)?|atleast)$/, "from"], [/^(?:>|gt|greaterthan)$/, "over"], [/^(?:<=|lte|lessthanorequal(?:to|s)?|atmost)$/, "to"], [/^(?:<|lt|lessthan)$/, "under"],
];
const does = (op: string) => ((x) => OPS.find(([re]) => re.test(x))?.[1])(op.toLowerCase().replace(/_/g, ""));
const numeric = (v: unknown): number | null => (typeof v === "number" || (typeof v === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(v)) ? Number(v) : null);
function sizeLeaf({ op, value }: Leaf): Reach<Size> | null {
  const how = does(op);
  const values = listed(value);
  if (how === "is") {
    const sizes = values.map((v) => ((s) => s && { min: s.lo, max: s.hi === Infinity ? null : s.hi, ...(s.lo === s.hi ? {} : { band: true as const }) })(storedSize(v)));
    return sizes.length && sizes.every((s) => s !== null) ? { seen: sizes as Size[], whole: true } : null;
  }
  const [a, b] = values.map(numeric);
  if (typeof a !== "number" || values.length !== (how === "between" ? 2 : 1)) return null;
  if (how === "between") return typeof b === "number" ? { seen: [{ min: a, max: b }], whole: true } : null;
  const size = { from: { min: a, max: null }, over: { min: Math.floor(a) + 1, max: null }, to: { min: null, max: a }, under: { min: null, max: Math.ceil(a) - 1 } }[how as "from"];
  return size ? { seen: [size], whole: true } : null;
}
const nameLeaf = (key: (v: string) => string) => ({ op, value }: Leaf): Reach<string> | null => {
  const how = does(op);
  const values = listed(value);
  if ((how !== "is" && how !== "part") || !values.length || !values.every((v) => typeof v === "string" && v.trim())) return null;
  // "Contains Construction" lets "Construction Software" through too.
  return { seen: values.map((v) => key(v as string)), whole: how === "is" };
};
const edge = (a: number | null, b: number | null, pick: (...n: number[]) => number) => (a === null ? b : b === null ? a : pick(a, b));
const meetSizes = (a: Size[], b: Size[]): Size[] =>
  a.flatMap((x) => b.map((y): Size => ({ min: edge(x.min, y.min, Math.max), max: edge(x.max, y.max, Math.min), ...(x.band && y.band ? { band: true } : {}) }))).filter((s) => (s.min ?? 0) <= (s.max ?? Infinity));
const meetNames = (a: string[], b: string[]): string[] => a.filter((x) => b.includes(x));

/** One place a play's records come from. `cuts`: every form gw has its filter in; none: gw has no filter for it, or `why` it found none. */
interface Source {
  name: string;
  cuts: Node[];
  why?: string;
}
const short = (x: string) => ((t) => (t.length > 60 ? `${t.slice(0, 59)}…` : t))(x.replace(/[`*"]/g, "").replace(/\s+/g, " ").trim());
const flat = (query: string) => query.replace(/\s+/g, " ").replace(/\s*;?\s*$/, "").trim();

/** A file of the play's: null when there is none, `bad` when it can't be read. */
function json(dir: string, file: string): Record<string, unknown> | "bad" | null {
  if (!existsSync(join(dir, file))) return null;
  try {
    return record(JSON.parse(readFileSync(join(dir, file), "utf8"))) ?? "bad";
  } catch {
    return "bad";
  }
}

interface Quoted {
  query: string;
  /** Where it ends is certain: more of it could widen what it takes. */
  whole: boolean;
}
/** Every query a text quotes, in backticks, in a block of code or in the open. */
function queriesIn(text: string): Quoted[] {
  const fences = [...text.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:^[ \t]*\1|(?![\s\S]))/gm)].map((m) => [m.index, m.index + m[0].length] as const);
  return [...text.matchAll(/\b(?:select|count)\s+from\s+(?:companies|people)\b/gi)].map((m) => {
    const fence = fences.find(([from, to]) => m.index > from && m.index < to);
    const before = text.slice(0, m.index).match(/(\\?["'`])\s*$/)?.[1];
    const rest = text.slice(m.index, fence?.[1]);
    // To the quote it stands in; in a block, to a blank line, the next query or the block's end; in the open, to the end of the line.
    const next = /[\s\S]\b(?:select|count)\s+from\s+(?:companies|people)\b/i.exec(rest)?.index ?? rest.length;
    const quote = before === undefined ? -1 : before.length > 1 ? rest.indexOf(before) : rest.search(new RegExp(`(?<!\\\\)${before}`));
    const end = quote >= 0 ? quote : fence ? Math.min(...[rest.search(/\n\s*\n/), rest.search(/^[ \t]*(?:`{3,}|~{3,})/m), rest.indexOf(";"), next + 1].filter((x) => x > 0), rest.length) : Math.min(...[rest.indexOf("`"), rest.indexOf("\n")].filter((x) => x > 0), rest.length);
    return { query: flat(rest.slice(0, end).replace(before && before.length > 1 ? /\\\\/g : /\\(?=["'|])/g, "")), whole: quote >= 0 || (fence !== undefined && !/^[\s;]*(?:and|or|not|union|except|intersect)\b/i.test(rest.slice(end))) };
  });
}

const ofQuoted = (q: Quoted): Node => (q.whole ? ofQuery(q.query) : { any: [ofQuery(q.query), UNKNOWN] });

/** Every source of a play, as its files name them: a source in two files counts twice, and both have to stay inside. */
function sourcesOf(dir: string, planFile: string, deliverable: Deliverable): Source[] {
  const out: Source[] = [];
  const cutsOf = (x: Record<string, unknown> | null): Node[] => [...(x?.filter === undefined ? [] : [ofFilter(x.filter)]), ...(typeof x?.query === "string" ? [ofQuery(x.query)] : [])];
  const list = (file: string, key: string): Array<Record<string, unknown> | null> => {
    const x = json(dir, file);
    const items = x === "bad" ? null : (x?.[key] ?? []);
    if (Array.isArray(items)) return items.map(record);
    out.push({ name: file, cuts: [], why: "can't be read" });
    return [];
  };
  for (const [file, name] of [["segment.json", "the segment"], ["search.json", "the search"]] as const) {
    const x = json(dir, file);
    if (x) out.push({ name, cuts: x === "bad" ? [] : cutsOf(x) });
  }

  const plan = existsSync(planFile) ? readFileSync(planFile, "utf8") : "";
  const bare = (x: string) => x.replace(/[`*]/g, "").trim();
  const rows = audienceTable(section(plan, "## Audiences")).rows.map((r) => ({ ...r, is: bare(r.role).toLowerCase(), title: bare(r.audience), ids: rowAudienceIds(r) }));
  const planned = list("prereqs.json", "audiences").map((x) => {
    const row = rows.find((r) => (typeof x?.id === "string" && r.ids.includes(x.id)) || r.title === x?.name);
    // One that doesn't say what it is for counts, unless its key or the plan's own row does.
    const role = x?.role ?? /^audience\.(\w+)\./.exec(String(x?.key))?.[1] ?? row?.is ?? "source";
    return { x, source: role === "source" || row?.is === "source" };
  });
  for (const { x, source } of planned) if (source) out.push({ name: `audience "${short(String(x?.name ?? x?.id ?? "without a name"))}"`, cuts: cutsOf(x) });

  const saved = new Map(Object.values(readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))?.audiences ?? {}).flat().map((a) => [a.id, a.filter]));
  for (const r of rows.filter((x) => x.is === "source")) {
    const name = `audience "${short(r.title)}"`;
    const has = (id: string | null) => planned.some(({ x }) => (id === null ? x?.name === r.title : x?.id === id));
    if (r.ids.length) for (const id of r.ids) saved.get(id) ? out.push({ name, cuts: [ofFilter(saved.get(id))] }) : !has(id) && out.push({ name, cuts: [] });
    else if (!has(null)) out.push({ name, cuts: queriesIn(r.cells.join("\n")).map(ofQuoted) });
  }
  if (deliverable === "workflow" && !rows.some((r) => r.is === "source")) out.push({ name: "plan.md", cuts: [], why: "no source in its Audiences table" });

  for (const x of list("audiences.json", "roles")) if (typeof x?.role !== "string" || x.role.startsWith("source")) out.push({ name: "the source in audiences.json", cuts: x?.target === undefined ? [] : [ofFilter(x.target)] });
  const prereqs = json(dir, "prereqs.json");
  for (const t of prereqs !== "bad" && Array.isArray(prereqs?.existingTables) ? prereqs.existingTables.map(String) : []) if (t.startsWith("source:") && !rows.some((r) => r.cells.join(" ").includes(t.slice(7)))) out.push({ name: `table ${short(t.slice(7))}`, cuts: [] });

  // A query the plan quotes counts too, but for the ones that are no source's by the plan's own files.
  const others = planned.filter((x) => !x.source).map(({ x }) => flat(String(x?.query)));
  const elsewhere = rows.filter((r) => r.is !== "source").flatMap((r) => queriesIn(r.cells.join("\n")).map((q) => q.query));
  const known = [...others, ...elsewhere, ...planned.map(({ x }) => flat(String(x?.query)))];
  return [...out, ...queriesIn(plan).filter((q) => !known.includes(q.query)).map((q) => ({ name: "a query the plan quotes", cuts: [ofQuoted(q)] }))];
}

/** What a play says it aims at, with the answers it points to: "the answer to Q1". */
function saidIn(dir: string, answer: string): string {
  const file = json(dir, "questions.json");
  const questions = file !== "bad" && Array.isArray(file?.questions) ? file.questions.map(record) : [];
  return [answer, ...(answer.match(/\bQ\d+\b/g) ?? []).map((id) => ((q) => String(q?.answer ?? q?.default ?? ""))(questions.find((x) => x?.id === id)))].join("\n");
}

const LABEL: Record<Part, string> = { size: "size", countries: "country", industries: "industry" };
const span = (sizes: readonly SizeRange[]): string => {
  const [min, max] = [Math.min(...sizes.map((s) => s.min ?? 0)), Math.max(...sizes.map((s) => s.max ?? Infinity))];
  return min || max < Infinity ? sizeWords({ min: min || null, max: max === Infinity ? null : max }) : "any size";
};

/** Where a play stands to a profile. It is inside when all three are empty. */
export interface Standing {
  /** Where its filters point outside. */
  aims: string[];
  /** The words of its answer that do, as they stand there. */
  says: string[];
  /** Each source gw couldn't check in full, and what is missing. */
  open: string[];
}
export function standingOf(dir: string, planFile: string, deliverable: Deliverable, answer: string, rule: Rule, ids: FieldIds): Standing {
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const titles = new Map((facts?.fields.companies ?? []).map((x) => [x.id, x.name]));
  const about = <T>(part: Part, leaf: (n: Leaf) => Reach<T> | null) => (n: Leaf) =>
    n.field === ids[part] || NAMES[part].test((titles.get(n.field) ?? n.field).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_")) ? leaf(n) : null;
  const wide = (s: Size, said = false) => (s.band || said ? sizeInside({ lo: s.min ?? 0, hi: s.max ?? Infinity }, rule.size!) !== true : (s.min ?? 0) < (rule.size!.min ?? 0) || (s.max ?? Infinity) > (rule.size!.max ?? Infinity));
  const outside = (part: "countries" | "industries", xs: readonly string[]) => (rule[part] ? xs.filter((x) => !rule[part]!.includes(x)) : []);

  const sources = sourcesOf(dir, planFile, deliverable);
  const [sizes, countries, industries] = [new Array<Size>(), new Set<string>(), new Set<string>()];
  const missing = new Map<string, Set<Part> | string>();
  for (const { name, cuts, why } of sources) {
    if (!cuts.length) missing.set(name, why ?? "no filter gw can read");
    for (const cut of cuts) {
      const [size, country, industry] = [reach(cut, about("size", sizeLeaf), meetSizes), reach(cut, about("countries", nameLeaf(countryKey)), meetNames), reach(cut, about("industries", nameLeaf(valueKey)), meetNames)];
      if (rule.size && size.seen.some((s) => wide(s))) sizes.push(...size.seen);
      outside("countries", country.seen).forEach((x) => countries.add(x));
      outside("industries", industry.seen).forEach((x) => industries.add(x));
      const whole: Record<Part, boolean> = { size: size.whole, countries: country.whole, industries: industry.whole };
      const gone = PARTS.filter((p) => rule[p] && !whole[p]);
      const before = missing.get(name);
      if (gone.length && typeof before !== "string") missing.set(name, new Set([...(before ?? []), ...gone]));
    }
  }
  const open = [...missing].map(([name, parts]) => `${name}: ${typeof parts === "string" ? parts : `no ${orList(PARTS.filter((p) => parts.has(p)).map((p) => LABEL[p]))} limit gw can read`}`);

  // "New Jersey" is no country. What a filter already shows isn't said twice.
  const { items } = new Masked(saidIn(dir, answer).replace(/\bnew (?:jersey|mexico)\b/gi, " "), rule.industries ?? []);
  const tooWide = rule.size !== null && !sizes.length && sizesOf(items).some((s) => wide(s, true));
  const says = items.filter((i) => (i.kind === "size" ? tooWide && wide(i.size!, true) : rule.countries !== null && (i.kind === "region" || (i.kind === "countries" && outside("countries", i.values).some((x) => !countries.has(x))))));
  return {
    aims: [...(sizes.length ? [span(sizes)] : []), ...(countries.size ? [orList([...countries])] : []), ...(industries.size ? [orList([...industries].map((x) => `"${x}"`))] : [])],
    says: [...new Set(says.map((i) => `"${i.raw.replace(/\s+/g, " ")}"`))],
    open: sources.length ? open : ["no source found to check"],
  };
}

const SHOWN = 3;
/** The one line of Gate A about the profile. Only a filter or words that point outside make it a warning. */
export function standingLine({ aims, says, open }: Standing, limits: string): { text: string; warn: boolean } {
  const rest = open.length ? `${open.slice(0, SHOWN).join("; ")}${open.length > SHOWN ? `; and ${open.length - SHOWN} more` : ""}` : "";
  const out = [...(aims.length ? [`it aims at ${aims.join(", and at ")}`] : []), ...(says.length ? [`its answer says ${andList(says)}`] : [])].join("; ");
  if (out) return { text: `${aims.length ? "Departs" : "May depart"} from the approved profile (${limits}): ${out}${rest ? `. Not fully checked: ${rest}` : ""}`, warn: true };
  if (rest) return { text: `Not fully checked against the approved profile (${limits}): ${rest}`, warn: false };
  return { text: `Inside the approved profile (${limits}): every source of this play keeps to it`, warn: false };
}
