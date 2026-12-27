import type { FieldEntity } from "./fields.ts";

/**
 * Reads the conditions of a Clay records query (`count from companies where opportunities.exists(stage = "Closed Won")`)
 * far enough to say which stored values of one field it lets through (ORCHID-763). Whatever it doesn't read stays
 * "unsure" instead of being guessed at, so a caller can tell a certain answer from an open one.
 */

export type Condition =
  | { kind: "and"; of: Condition[] }
  | { kind: "or"; of: Condition[] }
  | { kind: "not"; of: Condition }
  /** `opportunities.exists(…)`: a record of `entity` that meets `of`. */
  | { kind: "exists"; entity: Scope; of: Condition | null }
  | Test;

/** One comparison of a field. `said`: how the query writes one that also holds a "not" (`industry is not null`), which is a `not` around the test here. */
export type Test = { said?: string } & (
  /** `as`: how the query writes it, when that isn't a text compared (`dnc = 1`, or `opted_out = true` read as the value "true"). */
  | { kind: "in"; path: string; values: string[]; as?: string }
  | { kind: "null"; path: string; as?: string }
  /** `bare`: the query has the name alone, with nothing to compare it with. */
  | { kind: "flag"; path: string; on: boolean; bare?: boolean }
  /** Something this reader doesn't know, with the fields it mentions. */
  | { kind: "unsure"; paths: string[]; text: string }
);

/** Whose fields a bare name is: one of the client's records, `other` (a signal), or null when the text doesn't say. */
export type Scope = FieldEntity | "other" | null;

export interface Cut {
  entity: Scope;
  where: Condition | null;
  /** `limit 10`: no more records than these are in it. */
  limit?: number;
}

const OF: Record<string, FieldEntity> = {
  people: "people", person: "people", contacts: "people", contact: "people",
  companies: "companies", company: "companies", accounts: "companies", account: "companies",
  deals: "deals", deal: "deals", opportunities: "deals", opportunity: "deals",
};
export const entityOf = (name: string): Scope => OF[name.toLowerCase()] ?? "other";

interface Token {
  kind: "word" | "text" | "number" | "op" | "(" | ")" | ",";
  text: string;
  at: number;
}

class Unreadable extends Error {}

function tokens(query: string): Token[] {
  const out: Token[] = [];
  const re = /\s+|(?<word>[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)|(?<number>\d+(?:\.\d+)?)|(?<text>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(?<op>!=|<>|<=|>=|[^\s"'\w(),])|(?<mark>[(),])/y;
  while (re.lastIndex < query.length) {
    const at = re.lastIndex;
    const g = re.exec(query)?.groups;
    if (!g) {
      if (re.lastIndex > at) continue;
      throw new Unreadable("a quote isn't closed");
    }
    if (g.word) out.push({ kind: "word", text: g.word, at });
    else if (g.number) out.push({ kind: "number", text: g.number, at });
    else if (g.text) out.push({ kind: "text", text: g.text.slice(1, -1).replace(/\\(.)/g, "$1"), at });
    else if (g.op) out.push({ kind: "op", text: g.op, at });
    else if (g.mark) out.push({ kind: g.mark as "(", text: g.mark, at });
  }
  return out;
}

/** The query's conditions, or null when it can't be read at all (a quote or a bracket isn't closed). */
export function readCut(query: string): Cut | null {
  let all: Token[];
  try {
    all = tokens(query);
  } catch {
    return null;
  }
  const is = (i: number, word: string) => all[i]?.kind === "word" && all[i]!.text.toLowerCase() === word;
  let depth = 0;
  let entity: Scope = null;
  let from = 0;
  let to = all.length;
  let said = false;
  let limit: number | undefined;
  for (let i = 0; i < all.length; i++) {
    if (all[i]!.kind === "(") depth++;
    if (all[i]!.kind === ")" && --depth < 0) return null;
    if (depth) continue;
    if (is(i, "from") && all[i + 1]?.kind === "word" && !said) {
      entity = entityOf(all[i + 1]!.text);
      said = true;
      from = all.length;
    } else if (is(i, "where") && from !== i) from = i + 1;
    else if (i > from && to === all.length && (((is(i, "order") || is(i, "group")) && is(i + 1, "by")) || (is(i, "limit") && all[i + 1]?.kind === "number"))) to = i;
    if (i >= to && is(i, "limit") && all[i + 1]?.kind === "number") limit = Number(all[i + 1]!.text);
  }
  const most = limit === undefined ? {} : { limit };
  if (depth) return null;
  if (from >= to) return { entity, where: null, ...most };

  let i = from;
  const ends = () => i >= to || all[i]!.kind === ")" || is(i, "and") || is(i, "or");
  const either = (): Condition => join("or", () => join("and", one));
  const join = (kind: "and" | "or", next: () => Condition): Condition => {
    const of = [next()];
    while (i < to && is(i, kind)) { i++; of.push(next()); }
    return of.length === 1 ? of[0]! : { kind, of };
  };
  const literal = (): string | null => (all[i]?.kind === "text" || all[i]?.kind === "number" ? all[i++]!.text : null);
  /** A number as the query writes it, without the quotes a text has. */
  const numbers = (from: number, text: string): { as?: string } => (all.slice(from, i).some((t) => t.kind === "number") ? { as: text } : {});
  const list = (): string[] | null => {
    if (all[i]?.kind !== "(") return null;
    i++;
    const values: string[] = [];
    for (;;) {
      const v = literal();
      if (v === null) return null;
      values.push(v);
      if (all[i]?.kind === ")") { i++; return values; }
      if (all[i++]?.kind !== ",") return null;
    }
  };
  /** `path = …` and its kin, or null for anything else. */
  const test = (path: string, start: number): Condition | null => {
    if (ends()) return { kind: "flag", path, on: true, bare: true };
    let not = false;
    const wrap = (c: Test): Condition => (not ? { kind: "not", of: { ...c, said: query.slice(all[start]!.at, all[i]?.at ?? query.length).replace(/\s+/g, " ").trim() } } : c);
    if (is(i, "not_in") || is(i, "not") || is(i, "in")) {
      // Clay refuses `not in (…)` (`refusedByClay`), and what it was meant to say is read all the same.
      if (!is(i, "in")) { not = true; if (is(i, "not")) i++; }
      if (!is(i, "in") && !is(i, "not_in")) return null;
      i++;
      const at = i;
      const values = list();
      return values && wrap({ kind: "in", path, values, ...numbers(at, `${path} in (${values.join(", ")})`) });
    }
    if (is(i, "is_null") || is(i, "is_not_null")) {
      not = is(i++, "is_not_null");
      return wrap({ kind: "null", path });
    }
    if (is(i, "is")) {
      i++;
      if (is(i, "not")) { not = true; i++; }
    } else if (all[i]!.kind === "op" && ["=", "!=", "<>"].includes(all[i]!.text)) not = all[i++]!.text !== "=";
    else return null;
    if (is(i, "null")) { i++; return wrap({ kind: "null", path, as: `${path} is null` }); }
    if (is(i, "true") || is(i, "false")) return wrap({ kind: "flag", path, on: is(i++, "true") });
    const at = i;
    const value = literal();
    return value === null ? null : wrap({ kind: "in", path, values: [value], ...numbers(at, `${path} = ${value}`) });
  };
  const one = (): Condition => {
    const start = i;
    const t = all[i];
    if (t && i < to) {
      if (is(i, "not")) { i++; return { kind: "not", of: one() }; }
      if (t.kind === "(") {
        i++;
        const inner = either();
        if (all[i]?.kind === ")") { i++; if (ends()) return inner; }
      } else if (t.kind === "word") {
        i++;
        const base = /^(?:.*\.)?([^.]+)\.exists$/i.exec(t.text)?.[1];
        if (base) {
          if (all[i]?.kind !== "(") { if (ends()) return { kind: "exists", entity: entityOf(base), of: null }; }
          else {
            i++;
            const of = all[i]?.kind === ")" ? null : either();
            if (all[i]?.kind === ")") { i++; if (ends()) return { kind: "exists", entity: entityOf(base), of }; }
          }
        } else {
          const c = test(t.text, start);
          if (c && ends()) return c;
        }
      }
    }
    // Not something this reader knows: pass over it whole, up to the next and, or or closing bracket of this level.
    i = start;
    const paths: string[] = [];
    // `opportunities.count(stage = …)`: a name inside the brackets is one of a deal's fields.
    const whose: string[] = [];
    let between = false;
    for (let deep = 0; i < to; i++) {
      if (!deep && (is(i, "or") || all[i]!.kind === ")" || (is(i, "and") && !between))) break;
      if (is(i, "and")) between = false;
      if (is(i, "between")) between = true;
      const { kind, text } = all[i]!;
      if (kind === "(") {
        deep++;
        const of = i > start && all[i - 1]!.kind === "word" ? /^(.+)\.[^.]+$/.exec(all[i - 1]!.text)?.[1] : undefined;
        whose.push(of ?? whose.at(-1) ?? "");
      }
      if (kind === ")") { deep--; whose.pop(); }
      // A name in quotes before a comparison (`"status" != …`) may be the field, or a text.
      const quotedName = kind === "text" && (all[i + 1]?.kind === "op" || ["in", "not", "not_in", "is", "is_null", "is_not_null"].some((w) => is(i + 1, w)));
      if (kind === "word" || quotedName) paths.push(whose.at(-1) ? `${whose.at(-1)}.${text}` : text);
    }
    if (i === start) i++; // always moves on
    return { kind: "unsure", paths, text: query.slice(all[start]?.at ?? 0, all[i]?.at ?? query.length).trim() };
  };
  const where = either();
  return i < to ? null : { entity, where, ...most };
}

const WORDS_BETWEEN = /^(?:and|or|not|where|in|is|exists)$/i;
/**
 * Where a query puts `not` after a field, which Clay's search language has no place for: `industry not in ("x")` ends in
 * "Expected comparison operator but got NOT" and exit 2 (seen in live Clay, CLI 1.39.0, ORCHID-798). Each with how to
 * write it. `not_in (…)`, `not industry in (…)` and `not (industry in (…))` work, and are one thing.
 */
export function refusedByClay(query: string): string[] {
  let all: Token[];
  try {
    all = tokens(query);
  } catch {
    return [];
  }
  // Before it stands the name of what is counted: `count from accounts not in Salesforce` is somebody's note.
  const where = all.findIndex((x) => x.kind === "word" && x.text.toLowerCase() === "where");
  /** Where the field's name that ends at `i` starts, also one in quotes or brackets. After an operator quotes hold a value. */
  const nameAt = (i: number): number | null => {
    const { kind, text } = all[i]!;
    const opens = kind === "op" ? { "]": "[", "`": "`" }[text] : undefined;
    const start = opens ? all.slice(0, i).map((x) => x.text).lastIndexOf(opens) : kind === "word" ? (WORDS_BETWEEN.test(text) ? -1 : i) : kind === "text" ? i : -1;
    if (start <= where) return null;
    const before = all[start - 1]!;
    if (before.kind === "op" && before.text === ".") return nameAt(start - 2);
    return kind === "text" && before.kind === "op" ? null : start;
  };
  return all.flatMap((t, i) => {
    const [operator, value] = [all[i + 1], all[i + 2]];
    if (where < 0 || i < where + 2 || t.kind !== "word" || t.text.toLowerCase() !== "not" || operator?.kind !== "word" || !value) return [];
    const said = operator.text.toLowerCase();
    if (said === "in" ? value.kind !== "(" : value.kind === "word" && !/^(?:null|true|false)$/i.test(value.text)) return [];
    const start = nameAt(i - 1);
    if (start === null) return [];
    const field = start === i - 1 ? all[start]! : { text: query.slice(all[start]!.at, t.at).trim() };
    return [said === "in"
      ? `Clay refuses "${field.text} not in (…)". Write ${field.text} not_in (…), or not (${field.text} in (…))`
      : `Clay refuses "${field.text} not ${said} …". Put the not in front: not (${field.text} ${said} …)`];
  });
}

export interface Field {
  entityType: FieldEntity;
  id: string;
}

/** Whether a name in this scope is the field: `status` among companies, `account.status` among people. Null: the text doesn't say whose it is. */
export function isField(path: string, scope: Scope, field: Field): boolean | null {
  const same = (a: string) => a.toLowerCase() === field.id.toLowerCase();
  if (same(path)) return scope === null ? null : scope === field.entityType;
  const dot = path.lastIndexOf(".");
  if (dot < 0 || !same(path.slice(dot + 1))) return false;
  return entityOf(path.slice(0, dot).split(".").at(-1)!) === field.entityType;
}

export interface ScopeOf {
  entity: Scope;
  of: Condition;
  /** Records that meet it are left out: it sits behind a `not`. */
  negated: boolean;
  /** The `and`s and `or`s around an `exists`, the nearest first: several of them may say together what each says in part. */
  within: Array<{ of: Condition; negated: boolean }>;
}

/** The query itself and the body of every `exists`: each is one record that has one value in a field. */
export function scopes(cut: Cut): ScopeOf[] {
  const out: ScopeOf[] = [];
  const walk = (c: Condition, negated: boolean, within: ScopeOf["within"]): void => {
    if (c.kind === "and" || c.kind === "or") for (const x of c.of) walk(x, negated, [{ of: c, negated }, ...within]);
    if (c.kind === "not") walk(c.of, !negated, within);
    if (c.kind === "exists" && c.of) {
      out.push({ entity: c.entity, of: c.of, negated, within });
      walk(c.of, negated, []);
    }
  };
  if (cut.where) {
    out.push({ entity: cut.entity, of: cut.where, negated: false, within: [] });
    walk(cut.where, false, []);
  }
  return out;
}

/** Every condition of one scope itself, not of an `exists` inside it. `negated` counts the `not`s around each. */
export function tests(c: Condition, negated = false): Array<{ test: Test; negated: boolean }> {
  if (c.kind === "and" || c.kind === "or") return c.of.flatMap((x) => tests(x, negated));
  if (c.kind === "not") return tests(c.of, !negated);
  return c.kind === "exists" ? [] : [{ test: c, negated }];
}

/** The same with every `exists` inside it read too, each condition with whose fields it names. */
export function testsThrough(c: Condition, entity: Scope, negated = false): Array<{ test: Test; negated: boolean; entity: Scope }> {
  if (c.kind === "and" || c.kind === "or") return c.of.flatMap((x) => testsThrough(x, entity, negated));
  if (c.kind === "not") return testsThrough(c.of, entity, !negated);
  if (c.kind === "exists") return c.of ? testsThrough(c.of, c.entity, negated) : [];
  return [{ test: c, negated, entity }];
}

/** The conditions that must all hold: `a and (b and c)` is three. */
export const conjuncts = (c: Condition): Condition[] => (c.kind === "and" ? c.of.flatMap(conjuncts) : [c]);

/** What a condition asks, whatever the order it is written in. */
function gist(c: Condition): string {
  switch (c.kind) {
    case "and":
    case "or": return JSON.stringify([c.kind, ...new Set(c.of.map(gist))].sort());
    case "not": return JSON.stringify(["not", gist(c.of)]);
    case "exists": return JSON.stringify(["exists", c.entity, c.of && gist(c.of)]);
    case "in": return JSON.stringify(["in", c.path, ...[...new Set(c.values)].sort()]);
    case "unsure": return JSON.stringify(["unsure", c.text.replace(/\s+/g, " ")]);
    default: return JSON.stringify([c.kind, c.path, c.kind === "flag" && c.on]);
  }
}

/** The same condition with each `exists` that is written twice about one record made one object, so that it is read as one condition. */
export function shared(c: Condition, seen = new Map<string, Condition>()): Condition {
  if (c.kind === "and" || c.kind === "or") return { kind: c.kind, of: c.of.map((x) => shared(x, seen)) };
  if (c.kind === "not") return { kind: "not", of: shared(c.of, seen) };
  if (c.kind !== "exists") return c;
  const key = gist(c);
  const one = seen.get(key) ?? { ...c, of: c.of && shared(c.of) };
  seen.set(key, one);
  return one;
}

/** Every `exists` in a condition, however deep. */
export function existsIn(c: Condition | null): Array<Extract<Condition, { kind: "exists" }>> {
  if (!c) return [];
  if (c.kind === "and" || c.kind === "or") return c.of.flatMap(existsIn);
  if (c.kind === "not") return existsIn(c.of);
  return c.kind === "exists" ? [c, ...existsIn(c.of)] : [];
}

/** What a condition can come out as for one value of the field, with everything else free: `t` it can hold, `f` it can fail. */
export interface Outcome {
  t: boolean;
  f: boolean;
}

/** A yes/no field and how it reads on the record. Clay answers a stored no and a field nobody filled in alike, so `on: false` is both (ORCHID-798). */
export type FlagState = Field & { on: boolean };

/** The field with nothing in it. */
export const BLANK: unique symbol = Symbol("nothing in the field");
/** A stored value, null for any value nobody named, or BLANK. */
export type Held = string | null | typeof BLANK;

/**
 * `flags`: yes/no fields whose state on the record is known too. `through`: also read the `exists` tests on the field's
 * own records, as if there were only one.
 */
export function outcome(c: Condition, scope: Scope, field: Field, value: Held, through = false, flags: readonly FlagState[] = []): Outcome {
  const FREE = { t: true, f: true };
  const sure = (t: boolean): Outcome => ({ t, f: !t });
  switch (c.kind) {
    case "and":
    case "or": {
      const of = c.of.map((x) => outcome(x, scope, field, value, through, flags));
      return c.kind === "and" ? { t: of.every((x) => x.t), f: of.some((x) => x.f) } : { t: of.some((x) => x.t), f: of.every((x) => x.f) };
    }
    case "not": {
      const x = outcome(c.of, scope, field, value, through, flags);
      return { t: x.f, f: x.t };
    }
    case "exists":
      return through && c.of && c.entity === field.entityType ? outcome(c.of, c.entity, field, value, through, flags) : FREE;
    case "in":
      return isField(c.path, scope, field) ? sure(typeof value === "string" && c.values.includes(value)) : FREE;
    case "flag": {
      const flag = flags.find((x) => isField(c.path, scope, x));
      return flag ? sure(c.on === flag.on) : FREE;
    }
    case "null": {
      if (isField(c.path, scope, field)) return sure(value === BLANK);
      const flag = flags.find((x) => isField(c.path, scope, x));
      return flag ? sure(!flag.on) : FREE;
    }
    default:
      return FREE;
  }
}
