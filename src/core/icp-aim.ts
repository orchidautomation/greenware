import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rowAudienceIds } from "./audience-recipes.ts";
import { barsIn, Masked, type Part, PARTS, sizesOf } from "./icp-read.ts";
import { andList, countryKey, orList, type Rule, sizeInside, type SizeRange, sizeWords, storedSize, valueKey } from "./icp-rule.ts";
import type { Deliverable } from "./schemas.ts";
import { audienceTable, section } from "./validate.ts";
import { readWorkspaceFacts } from "./workspace.ts";

/**
 * Where a play starts, compared with the approved customer profile at Gate A (ORCHID-745). The line claims only what was
 * checked, and names the rest. "Starts inside the approved limits" is a proof: every source of the play was found, gw
 * could follow its filter, and each limit is matched by a limit there. Anything gw can't follow (a negation, another kind
 * of group, a part match, a source with no filter) proves nothing. What the profile says in words, and any companies the
 * workflow finds itself, are never checked, so they are always named.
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
const OPS: ReadonlyArray<[RegExp, "is" | "from" | "over" | "to" | "under" | "between"]> = [
  [/^(?:==?|eq|equals?|in|is|isanyof|anyof)$/, "is"], [/^between$/, "between"],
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
/** Only a whole value names a market: "contains Construct" may let anything through. "America" is how a CRM may spell one country. */
const nameLeaf = (key: (v: string) => string) => ({ op, value }: Leaf): Reach<string> | null => {
  const values = listed(value);
  return does(op) === "is" && values.length && values.every((v) => typeof v === "string" && v.trim()) ? { seen: values.map((v) => key(v as string)), whole: true } : null;
};
const country = (v: string) => countryKey(/^\s*america\s*$/i.test(v) ? "US" : v);
const edge = (a: number | null, b: number | null, pick: (...n: number[]) => number) => (a === null ? b : b === null ? a : pick(a, b));
const meetSizes = (a: Size[], b: Size[]): Size[] =>
  a.flatMap((x) => b.map((y): Size => ({ min: edge(x.min, y.min, Math.max), max: edge(x.max, y.max, Math.min), ...(x.band && y.band ? { band: true } : {}) }))).filter((s) => (s.min ?? 0) <= (s.max ?? Infinity));
const meetNames = (a: string[], b: string[]): string[] => a.filter((x) => b.includes(x));

/** One place a play's records come from. */
interface Source {
  /** As a person finds it: `audience "Leads"` in plan.md. Empty: the file itself. */
  at: string;
  file: string;
  /** Every form gw has its filter in. */
  cuts: Node[];
  /** A form of it has no filter gw could read. */
  blind: boolean;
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
  /** "`count from …` returns 0": it says what isn't there. */
  none: boolean;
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
    return { query: flat(rest.slice(0, end).replace(before && before.length > 1 ? /\\\\/g : /\\(?=["'|])/g, "")), whole: quote >= 0 || (fence !== undefined && !/^[\s;]*(?:and|or|not|union|except|intersect)\b/i.test(rest.slice(end))), none: /^["'`\s]*(?:returns?|returned|is|gives?|gave|finds?|found|counts?|counted|=|:|→|->)\s*(?:0|zero|none)\b(?![.,]\d)/i.test(rest.slice(end)) };
  });
}

const ofQuoted = (q: Quoted): Node => (q.whole ? ofQuery(q.query) : { any: [ofQuery(q.query), UNKNOWN] });

/** An audience's name without its id: "audseg_1 (Leads)" and "Leads (audseg_1)" are "Leads". */
const titled = (x: string) => `audience "${short(x.replace(/[`*]/g, "").replace(/\(?\b(?:aud)?seg_\w+\)?/g, " ").replace(/^\s*\(([^()]*)\)\s*$/, "$1").trim() || x)}"`;
const plain = (x: string) => x.replace(/[`*]/g, "").trim();
const WHERE_IT_RUNS = "## Audiences";

interface Found {
  sources: Source[];
  /** What stops gw from finding them all. */
  problems: Array<{ file: string; why: string }>;
  /** Queries quoted anywhere but in a source's own row: evidence, an estimate, or a source nobody listed. */
  quoted: Node[];
  /** When Clay's saved filters among them were read. */
  readOn: string | null;
}
/** Every source of a play, as its files name them. One source in two files is one, and each form of its filter counts. */
function sourcesOf(dir: string, planFile: string, deliverable: Deliverable): Found {
  const byKey = new Map<string, Source>();
  const problems: Found["problems"] = [];
  const add = (key: string, at: string, file: string, cuts: Node[]) => {
    const known = byKey.get(key);
    if (known) (known.cuts.push(...cuts), (known.blind ||= !cuts.length));
    else byKey.set(key, { at, file, cuts, blind: !cuts.length });
  };
  const cutsOf = (x: Record<string, unknown> | null): Node[] => [...(x?.filter === undefined ? [] : [ofFilter(x.filter)]), ...(typeof x?.query === "string" ? [ofQuery(x.query)] : [])];
  const list = (file: string, key: string): Array<Record<string, unknown> | null> => {
    const x = json(dir, file);
    const items = x === "bad" ? null : (x?.[key] ?? []);
    if (Array.isArray(items)) return items.map(record);
    problems.push({ file, why: `${file} can't be read` });
    return [];
  };
  for (const file of ["segment.json", "search.json"]) {
    const x = json(dir, file);
    if (x === "bad") problems.push({ file, why: `${file} can't be read` });
    else if (x) add(file, "", file, cutsOf(x));
  }

  const plan = existsSync(planFile) ? readFileSync(planFile, "utf8") : "";
  const rows = audienceTable(section(plan, WHERE_IT_RUNS)).rows.map((r) => ({ ...r, is: plain(r.role).toLowerCase(), title: plain(r.audience), ids: rowAudienceIds(r) }));
  const starts = rows.filter((r) => r.is === "source");
  const planned = list("prereqs.json", "audiences").map((x) => {
    const row = rows.find((r) => (typeof x?.id === "string" && r.ids.includes(x.id)) || r.title === x?.name || (typeof x?.name === "string" && titled(r.title) === titled(x.name)));
    // One that doesn't say what it is for counts, unless its key or the plan's own row does.
    const role = x?.role ?? /^audience\.(\w+)\./.exec(String(x?.key))?.[1] ?? row?.is ?? "source";
    return { x, row, source: role === "source" || row?.is === "source" };
  });
  for (const { x, row, source } of planned) if (source) add(row ? (row.ids[0] ?? row.title) : String(x?.id ?? x?.name ?? ""), titled(row?.title ?? String(x?.name ?? x?.id ?? "without a name")), row ? "plan.md" : "prereqs.json", cutsOf(x));

  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const saved = new Map(Object.values(facts?.audiences ?? {}).flat().map((a) => [a.id, a.filter]));
  let readOn: string | null = null;
  const evidence: string[] = [];
  for (const r of starts) {
    const has = (key: string) => byKey.has(key);
    // A query counts in the source's own row, unless it is there to say that nobody matches it.
    const own = queriesIn(r.cells.join("\n"));
    evidence.push(...own.filter((q) => q.none).map((q) => q.query));
    const cuts = own.filter((q) => !q.none).map(ofQuoted);
    for (const id of r.ids) {
      if (saved.get(id)) (add(id, titled(r.title), "plan.md", [ofFilter(saved.get(id))]), (readOn = facts!.collectedAt.slice(0, 10)));
      else if (!has(id)) add(id, titled(r.title), "plan.md", []);
    }
    const key = r.ids[0] ?? r.title;
    if (cuts.length || !has(key)) add(key, titled(r.title), "plan.md", cuts);
  }
  if (deliverable === "workflow" && !starts.length) problems.push({ file: "plan.md", why: "plan.md names no source in its Audiences table" });

  for (const x of list("audiences.json", "roles")) {
    if (typeof x?.role === "string" && !x.role.startsWith("source")) continue;
    // Research's cut is for the plan's own source: the one it chose, or the only one there is.
    const chosen = String(x?.chosen ?? "new");
    const only = starts.length === 1 && chosen === "new" ? (starts[0]!.ids[0] ?? starts[0]!.title) : chosen;
    add(byKey.has(only) ? only : "audiences.json", "the source", "audiences.json", x?.target === undefined ? [] : [ofFilter(x.target)]);
  }
  const prereqs = json(dir, "prereqs.json");
  const listed = (key: string): unknown[] => ((x) => (Array.isArray(x) ? x : []))(prereqs === "bad" ? null : prereqs?.[key]);
  for (const t of listed("existingTables").map(String)) if (t.startsWith("source:") && !starts.some((r) => r.cells.join(" ").includes(t.slice(7)))) add(t, `table ${short(t.slice(7))}`, "prereqs.json", []);
  // A trigger runs on an audience the table has to name.
  const triggers = [...stepsOf(plan).filter((x) => x.kind === "trigger").map((x) => x.text), ...listed("triggers").map((x) => JSON.stringify(x))];
  for (const text of triggers) {
    const named = [...(text.match(/\b(?:aud)?seg_\w+/g) ?? []), ...[...text.matchAll(/\b(?:segment|audience)\s+(?:named\s+)?\\?["“`]([^"”`\\]+)/gi)].map((m) => m[1]!.trim())];
    for (const name of named) if (!rows.some((r) => r.cells.join(" ").toLowerCase().replace(/[`*]/g, "").includes(name.toLowerCase()))) add(`trigger ${name}`, `audience "${short(name)}", which only a trigger names,`, "plan.md", []);
  }

  const others = [...planned.map(({ x }) => flat(String(x?.query))), ...rows.flatMap((r) => queriesIn(r.cells.join("\n")).map((q) => q.query))].filter((q) => !evidence.includes(q));
  return { sources: [...byKey.values()], problems, readOn, quoted: queriesIn(plan).filter((q) => !others.includes(q.query)).map((q) => ofQuery(q.query)) };
}

// Whom the workflow finds itself.

interface Step {
  kind: string;
  /** Its name, without what it reads and gives. */
  text: string;
}
/** The steps a plan lists: its graph's rows, then its numbered steps. */
function stepsOf(plan: string): Array<Step & { from: "graph" | "list" }> {
  const graph = section(plan, "## Graph").split("\n").filter((l) => /^\s*\|/.test(l) && !/^\s*\|\s*(?::?-|node\s*\|)/i.test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, 3).map(plain));
  const list = section(plan, "## Primitives").split("\n").flatMap((l) => /^\s*\d+[.)]\s+(.*)$/.exec(l)?.[1] ?? []).map(plain);
  return [
    ...graph.map(([text = "", kind = ""]) => ({ kind: kind.toLowerCase(), text, from: "graph" as const })),
    ...list.map((l) => ({ kind: /^[a-z ]+/i.exec(l)?.[0].trim().toLowerCase() ?? "", text: l.split(/;|\binputs?:/)[0]!, from: "list" as const })),
  ];
}
const FINDS = /\blook-?\s?alikes?\b|\bsimilar (?:compan|people|account|firm)|\b(?:find|search|sourc|discover|scrap|prospect)\w*\b.{0,30}\b(?:compan|account|people|person|contact|buyer|lead|prospect|firm|decision)\w*/i;
/** Steps that work on the record they are given. */
const WORKS_ON_ONE = /^(?:enrich|look ?up|(?:check )?suppress|write|upsert|update|send|verify|validate|audiences?:|rep task|slack|email|find (?:work |personal )?(?:email|phone|mobile)|create (?:\w+ )?(?:task|record|note))/i;
const WITHIN = /^(?:code|conditional|merge|delay|message|rep task)$/;
const GIVEN = /\b(?:audience_(?:segment|scheduled|manual)|csv(?:_upload)?|webhook|manual|clay_table|ad_lead_form|reps_sequence)\b/i;
/** Whether the workflow finds companies or people beyond its sources. "Maybe" wherever the plan doesn't rule it out. */
export function findsMore(dir: string, planFile: string, deliverable: Deliverable): "yes" | "maybe" | "no" {
  // These are their own source: nothing runs after it.
  if (deliverable === "segment" || deliverable === "one_off_search") return "no";
  if (deliverable !== "workflow" || !existsSync(planFile)) return "maybe";
  const plan = readFileSync(planFile, "utf8");
  const steps = stepsOf(plan);
  const origins = audienceTable(section(plan, WHERE_IT_RUNS)).rows.map((r) => plain(r.origin));
  const triggers = json(dir, "prereqs.json");
  const types = [...steps.filter((x) => x.kind === "trigger" && x.from === "graph").map((x) => x.text), ...(triggers !== "bad" && Array.isArray(triggers?.triggers) ? triggers.triggers.map((x) => String(record(x)?.type)) : [])];
  if (steps.some((x) => x.kind !== "trigger" && !WITHIN.test(x.kind) && FINDS.test(x.text)) || types.some((x) => /\baction_source_scheduled\b/.test(x)) || origins.some((x) => /^(?:net-new|search)\b/i.test(x))) return "yes";
  const graph = steps.filter((x) => x.from === "graph");
  const sure = (x: Step) => (x.kind === "trigger" ? GIVEN.test(x.text) : (WITHIN.test(x.kind) && !FINDS.test(x.text)) || (x.kind === "tool" && WORKS_ON_ONE.test(x.text)));
  return graph.length > 0 && graph.every(sure) && types.every((x) => GIVEN.test(x)) ? "no" : "maybe";
}

/** What a play says it aims at, with the answers it points to: "the answer to Q1". */
function saidIn(dir: string, answer: string): string {
  const file = json(dir, "questions.json");
  const questions = file !== "bad" && Array.isArray(file?.questions) ? file.questions.map(record) : [];
  return [answer, ...(answer.match(/\bQ\d+\b/g) ?? []).map((id) => ((q) => String(q?.answer ?? q?.default ?? ""))(questions.find((x) => x?.id === id)))].join("\n");
}

const spaced = (x: string) => ` ${x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const MANY: Record<Part, string> = { size: "sizes", countries: "countries", industries: "industries" };
const span = (sizes: readonly SizeRange[]): string => {
  const [min, max] = [Math.min(...sizes.map((s) => s.min ?? 0)), Math.max(...sizes.map((s) => s.max ?? Infinity))];
  return min || max < Infinity ? sizeWords({ min: min || null, max: max === Infinity ? null : max }) : "any size";
};

/** Where a play stands to a profile, and all that wasn't compared. */
export interface Standing {
  /** What its filters take that the profile doesn't. */
  departs: string[];
  /** The same of its answer, and of queries that are no source's. */
  may: string[];
  /** The sources gw couldn't read in full, by where a person finds them, and what is missing there. */
  open: { look: Array<{ at: string; file: string }>; parts: Part[]; why: string[] };
  /** What the profile says beyond its limits, as the client said it. */
  words: string[];
  finds: "yes" | "maybe" | "no";
  readOn: string | null;
}
export function standingOf(dir: string, planFile: string, deliverable: Deliverable, answer: string, rule: Rule, words: readonly string[], ids: FieldIds): Standing {
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const titles = new Map((facts?.fields.companies ?? []).map((x) => [x.id, x.name]));
  const about = <T>(part: Part, leaf: (n: Leaf) => Reach<T> | null) => (n: Leaf) =>
    n.field === ids[part] || NAMES[part].test((titles.get(n.field) ?? n.field).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_")) ? leaf(n) : null;
  const wide = (s: Size, said = false) => (s.band || said ? sizeInside({ lo: s.min ?? 0, hi: s.max ?? Infinity }, rule.size!) !== true : (s.min ?? 0) < (rule.size!.min ?? 0) || (s.max ?? Infinity) > (rule.size!.max ?? Infinity));
  const outside = (part: "countries" | "industries", xs: readonly string[]) => (rule[part] ? xs.filter((x) => !rule[part]!.includes(x)) : []);
  const reaches = (cut: Node) => ({ size: reach(cut, about("size", sizeLeaf), meetSizes), countries: reach(cut, about("countries", nameLeaf(country)), meetNames), industries: reach(cut, about("industries", nameLeaf(valueKey)), meetNames) });
  /** What some filters take that the profile doesn't, in words, and the countries among it. */
  const beyond = (all: ReadonlyArray<ReturnType<typeof reaches>>) => {
    const sizes = all.flatMap((r) => (rule.size && r.size.seen.some((s) => wide(s)) ? r.size.seen : []));
    const [countries, industries] = [new Set(all.flatMap((r) => r.countries.seen)), new Set(all.flatMap((r) => r.industries.seen))];
    // Ruled out in the profile's own words, by the very value the filter names.
    const ruled = words.flatMap((said) => {
      const bars = barsIn([said], [...industries]);
      const hit = [...bars.countries.filter((x) => countries.has(x)), ...bars.industries.filter((x) => industries.has(x) && spaced(said).includes(spaced(x))).map((x) => `"${x}"`), ...bars.sizes.filter((x) => all.some((r) => r.size.seen.some((s) => s.min === x.min && s.max === x.max))).map(sizeWords)];
      return hit.length ? [{ hit, said }] : [];
    });
    const named = new Set(ruled.flatMap((x) => x.hit));
    const [c, i] = [outside("countries", [...countries]).filter((x) => !named.has(x)), outside("industries", [...industries]).map((x) => `"${x}"`).filter((x) => !named.has(x))];
    return { names: [...(sizes.length ? [span(sizes)] : []), ...(c.length ? [orList(c)] : []), ...(i.length ? [orList(i)] : [])], ruled, sizes, countries };
  };

  const { sources, problems, quoted, readOn } = sourcesOf(dir, planFile, deliverable);
  const read = sources.map((s) => ({ ...s, cuts: s.cuts.map(reaches) }));
  const taken = beyond(read.flatMap((s) => s.cuts));
  const quotes = beyond(quoted.map(reaches));
  const short = read.map((s) => ({ ...s, parts: PARTS.filter((p) => rule[p] && (s.blind || s.cuts.some((c) => !c[p].whole))) })).filter((s) => s.blind || s.parts.length);

  // "New Jersey" is no country. What a filter already shows isn't said twice.
  const { items } = new Masked(saidIn(dir, answer).replace(/\bnew (?:jersey|mexico)\b/gi, " "), rule.industries ?? []);
  const tooWide = rule.size !== null && !taken.sizes.length && sizesOf(items).some((s) => wide(s, true));
  const says = items.filter((i) => (i.kind === "size" ? tooWide && wide(i.size!, true) : rule.countries !== null && (i.kind === "region" || (i.kind === "countries" && outside("countries", i.values).some((x) => !taken.countries.has(x))))));
  const asked = [...quotes.names.filter((x) => !taken.names.includes(x)), ...quotes.ruled.flatMap((x) => x.hit)];
  return {
    departs: [...(taken.names.length ? [`it aims at ${taken.names.join(", and at ")}`] : []), ...taken.ruled.map((x) => `it aims at ${orList(x.hit)}, and the profile says "${x.said}"`)],
    may: [...(says.length ? [`its answer says ${andList([...new Set(says.map((i) => `"${i.raw.replace(/\s+/g, " ")}"`))])}`] : []), ...(asked.length ? [`the plan quotes a query for ${andList([...new Set(asked)])}`] : [])],
    open: {
      look: [...short, ...problems.map((x) => ({ at: "", file: x.file }))].map(({ at, file }) => ({ at, file })), parts: PARTS.filter((p) => short.some((s) => s.parts.includes(p))),
      why: [...problems.map((x) => x.why), ...(sources.length || problems.length ? [] : ["The play names no source to compare"])],
    },
    words: words.filter((x) => !taken.ruled.some((y) => y.said === x)),
    finds: findsMore(dir, planFile, deliverable), readOn,
  };
}

const SHOWN = 3;
const LONG = 100;
const FOUND = "any companies the workflow finds itself";
/**
 * A line with what nobody compared, by name. `where`: the file that holds all of the profile's words. Whom a play finds
 * matters more than the list it starts from, so that comes first when it surely finds some.
 */
export function withRest(line: string, words: readonly string[], finds: Standing["finds"], where: string): string {
  const some = words.slice(0, SHOWN).map((x) => x.replace(/\s+/g, " ")).map((x) => (x.length > LONG ? `"${x.slice(0, LONG)}…"` : `"${x}"`));
  const more = words.length - some.length;
  const cut = more > 0 || some.some((x) => x.endsWith('…"'));
  const said = some.length ? `${more > 0 ? `${some.join(", ")} and ${more} more` : andList(some)}${cut ? ` (all of it: ${where})` : ""}` : "";
  const all = [said, ...(finds === "maybe" ? [FOUND] : [])].filter(Boolean);
  const first = finds === "yes";
  return `${first ? `Not checked: ${FOUND}. ` : ""}${line}${all.length ? ` ${first ? "Also not" : "Not"} checked: ${all.join(", and ")}.` : ""}`;
}
/** Where a person looks, and what gw couldn't see there. */
function lookAt({ look, parts, why }: Standing["open"]): string {
  const places = [...new Map(look.map((x) => [`${x.at} ${x.file}`, x])).values()];
  const shown = places.slice(0, SHOWN);
  const files = [...new Set(shown.map((x) => x.file))].map((file) => ((names) => `${names.length ? `${andList(names)} in ` : ""}${file}`)(shown.flatMap((x) => (x.file === file && x.at ? [x.at] : []))));
  const more = places.length - shown.length;
  const see = parts.length ? [`gw can't see which ${orList(parts.map((p) => MANY[p]))} ${places.length - why.length > 1 ? "they take" : "it takes"}`] : [];
  return [...(places.length ? [`look at ${andList([...files, ...(more > 0 ? [`${more} more`] : [])])} yourself`] : []), ...why, ...see].join(". ").replace(/,(?= yourself)/, "");
}

/** The one line of Gate A about the profile. Only a filter or words that point outside make it a warning. */
export function standingLine(s: Standing, limits: string, where: string): { text: string; warn: boolean } {
  const out = [...s.departs, ...s.may].join("; ");
  const open = s.open.look.length || s.open.why.length ? lookAt(s.open) : "";
  const main = out
    ? `${s.departs.length ? "Departs" : "May depart"} from the approved profile (${limits}): ${out}.${open ? ` Not fully checked: ${open}.` : ""}`
    : open ? `Not fully checked against the approved profile (${limits}): ${open}.` : `Starts inside the approved limits (${limits}).`;
  return { text: `${withRest(main, s.words, s.finds, where)}${s.readOn ? ` Saved audiences as gw read them on ${s.readOn}.` : ""}`, warn: Boolean(out) };
}
