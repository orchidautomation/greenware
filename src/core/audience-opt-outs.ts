/**
 * Who must never be contacted (ORCHID-746). Words can't decide it: every saved audience and every field that could say it is
 * shown to a person once, one answer settles them all, and from then on only what is new or changed is named.
 *
 * The rule everything here keeps: every list and field Clay has is named on the client's page, or named as one that couldn't be
 * read, and nothing that wasn't read is ever settled.
 *
 * Greenware's guess (opt-out-words.ts) orders that list and preselects from it. Until a person answers, what is preselected is
 * left out. Reading Clay is audience-map.ts's; everything here is rules.
 */
import { apart, exactly, noneWhy, quoted, type Reader, records, saysYes, together } from "./audience-exclusions.ts";
import { asksOf, conjuncts, covers, type FieldNames, filterKey, optOutField, optOutName, picks, PLAIN_NO, readFilter, ROLE_TITLES, saidIn, windowMismatch } from "./audience-roles.ts";
import type { FactoryError } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { saysOptOut, spaced } from "./opt-out-words.ts";
import { oneLine } from "./reasons.ts";
import type { AudienceMapCut, AudienceMapEntry, AudienceMapPart, OptOutAnswer, OptOutItem, OptOuts, OptOutValue, WorkspaceAudience } from "./schemas.ts";

type Entity = OptOutItem["entityType"];
type Value = OptOutValue["value"];

/** A field with more different values than this is named with how many it has: nobody reads a list of them. */
const FEW_VALUES = 25;
/** Up to this many are kept when one of them looks like an opt-out, so a new one is noticed. Past it only those that look like it are. */
const KEPT_VALUES = 100;
/** A field that isn't one shows its values up to this many, when they take no more room than this. */
const SHORT = 6;
const ROOM = 80;
const NAMED = 10;
const NEWS_NAMED = 5;
/** Company lists cut by the same fields are one count from this many on. */
const FOLDED = 3;

const n = (v: number) => v.toLocaleString("en-US");
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const grouped = <T>(xs: readonly T[], by: (x: T) => string): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const x of xs) out.set(by(x), [...(out.get(by(x)) ?? []), x]);
  return out;
};
const day = (iso: string) => iso.slice(0, 10);
/** What an item is known by: people and companies can have a field with the same id. */
export const itemKey = (i: Pick<OptOutItem, "entityType" | "kind" | "id">): string => `${i.entityType}:${i.kind}:${i.id}`;
const listKey = (l: OptOuts["unread"][number]) => `${l.entityType}:${l.kind}:*`;
export const yesNo = (type: string | undefined): boolean => /^(?:boolean|checkbox)$/i.test(type ?? "");
const isNumber = (type: string | undefined) => /^(?:number|integer|currency|percent)/i.test(type ?? "");

const ROOTS = { companies: ["account_entity_field_values", "ACCOUNT"], people: ["contact_entity_field_values", "CONTACT"], deals: ["opportunity", "CUSTOM"] } as const;
export const leaf = (entity: keyof typeof ROOTS, id: string, operator: string, rest: Record<string, unknown> = {}) => ({ type: "BinOp", key: id, dataPath: [ROOTS[entity][0], "field", id], operator, ...rest, entityType: ROOTS[entity][1] });
export const all = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const any = (items: unknown[]) => (items.length === 1 ? all(items[0]) : { type: "GroupOp", combinationMode: "Or", items });

// What could say it -------------------------------------------------------------------------------------------------------

const looks = (value: Value) => typeof value === "string" && saysOptOut(value) !== null;

/** What an audience's name and filter suggest. `stale`: Clay didn't say how many are on it now. */
export function audienceItem(a: WorkspaceAudience, entityType: Entity, names: FieldNames, stale = false): OptOutItem {
  const asks = asksOf(a.filter, entityType, names);
  const about = (x: (typeof asks)[number]) => (names.concept(x.owner, x.id) === "do_not_contact" ? "yes" : optOutField(x.name));
  const fields = asks.filter((x) => picks(x.node)).map(about);
  const says = optOutName(a.name);
  // Named for it, and yet it picks who didn't: a person looks.
  const turned = asks.some((x) => about(x) && !picks(x.node)) && !fields.some(Boolean);
  const guess = conjuncts(a.filter).length && ((says === "yes" && !turned) || fields.includes("yes")) ? "out" : says || fields.some(Boolean) || asks.some((x) => picks(x.node) && saidIn(x.node).some(looks)) ? "check" : "rest";
  return {
    id: a.id, kind: "audience", entityType, name: oneLine(a.name), count: a.count ?? null, guess,
    ...(stale ? { failed: "how many are on it couldn't be read" } : {}),
    ...(a.filter ? { filter: a.filter, says: readFilter(a.filter, entityType, names).says, uses: Object.fromEntries(asks.map((x) => [`${x.owner}.${x.id}`, oneLine(x.name)])) } : { failed: "its filter couldn't be read" }),
  };
}

/** Whether a field is on the list as an opt-out whatever it holds. */
export const namedForIt = (name: string, mapped: boolean): boolean => mapped || optOutField(name) !== null;

/** What is kept of a field's values. They can be names and notes, so only a short list is, or one a person has to weigh. */
export function keptValues(values: OptOutValue[], always: boolean): Pick<OptOutItem, "values" | "different" | "plain"> {
  if (!values.length) return { values: [], plain: "empty" };
  if (values.length <= FEW_VALUES) return { values };
  const suspect = values.filter((v) => looks(v.value));
  if (values.length <= KEPT_VALUES && (always || suspect.length)) return { values };
  const some = always ? values.filter((v) => suspect.includes(v) || plainNo(v)) : suspect;
  return { ...(some.length ? { values: some } : {}), different: values.length, plain: "many" };
}
const plainNo = (v: OptOutValue) => PLAIN_NO.test(String(v.value).trim());

/** What a field's name and its values suggest. A field a person mapped to "do not contact" is one, whatever it is called. */
export function fieldItem(x: { id: string; name: string; dataType: string }, entityType: Entity, read: Pick<OptOutItem, "values" | "count" | "failed" | "different" | "partly" | "plain">, mapped: boolean): OptOutItem {
  const says = mapped ? "yes" : optOutField(x.name);
  const values = read.values ?? [];
  const suspect = values.filter((v) => looks(v.value));
  // In a field that isn't named for it, only the values that look like it are suggested. In a long one those are named, not the rest.
  const only = !says && read.different ? suspect.map((v) => v.value) : [];
  const fine = yesNo(x.dataType) ? [false] : only.length ? [] : (says ? values.filter(plainNo) : values.filter((v) => !suspect.includes(v))).map((v) => v.value);
  return { id: x.id, kind: "field", entityType, name: oneLine(x.name), dataType: x.dataType, ...read, guess: says === "yes" ? "out" : says || suspect.length ? "check" : "rest", ...(fine.length ? { fine } : {}), ...(only.length ? { only } : {}) };
}

/** Whether nobody could be left out by it: it holds every record, or nobody knows whom. */
const holdsNobody = (i: OptOutItem): string | null => (i.kind === "field" ? null : !i.filter ? "its filter couldn't be read" : conjuncts(i.filter).length ? null : "its filter is empty, so it holds every record");

/** Everybody an item says it of. In a field that is every value but the ones marked as fine, so one nobody has used yet counts too. */
function filterOf(i: OptOutItem): unknown {
  const fine = i.fine ?? [];
  if (i.kind === "audience") return i.filter;
  if (yesNo(i.dataType)) return all(leaf(i.entityType, i.id, fine.includes(true) ? "False" : "True"));
  if (i.only?.length) return any(i.only.map((value) => leaf(i.entityType, i.id, "Equal", { value })));
  if (isNumber(i.dataType) && fine.length) {
    // Clay can't say "isn't 0" of a number, so it is everything on either side.
    const at = fine.map(Number).sort((a, b) => a - b);
    const over = (value: number) => leaf(i.entityType, i.id, "GreaterThan", { value });
    const under = (value: number) => leaf(i.entityType, i.id, "LessThan", { value });
    return any([under(at[0]!), ...at.slice(1).map((v, k) => all(over(at[k]!), under(v))), over(at.at(-1)!)]);
  }
  return all(leaf(i.entityType, i.id, "NotEmpty"), ...fine.map((value) => leaf(i.entityType, i.id, "NotEqual", { value })));
}
/** How many that is, as far as its own reading says. */
const leaves = (i: OptOutItem): number | null => (i.failed ? null : i.kind === "audience" || !i.values || yesNo(i.dataType) || (i.different && !i.only) ? i.count : i.values.reduce((k, v) => k + ((i.only ? i.only.includes(v.value) : !i.fine?.includes(v.value)) ? v.count : 0), 0));

// What changed since the answer --------------------------------------------------------------------------------------------

interface Out {
  item: OptOutItem;
  filter: unknown;
  /** Left out until a person answers: it came, or changed, after they did. */
  fresh?: true;
  /** Who a list held when it was agreed; it changed since, or it is gone. */
  old?: true;
}
export interface News {
  key: string;
  says: string;
  /** New, or no longer what a person answered: always named. The rest can be cut to a number. */
  first: boolean;
  /** It couldn't be read, so no yes settles it. */
  unread?: true;
}

const called = (i: OptOutItem) => `${i.kind === "field" ? "the field " : ""}${quoted(i.name)}${i.entityType === "companies" ? " (companies)" : ""}`;
const valueSays = (v: OptOutValue) => `${quoted(String(v.value))} (${n(v.count)})`;
const capital = (text: string) => text.replace(/^./u, (c) => c.toUpperCase());
const shown = (values: OptOutValue[], most: number) => {
  const by = [...values].sort((a, b) => b.count - a.count);
  return `${list(by.slice(0, most).map(valueSays))}${by.length > most ? `, and ${n(by.length - most)} more values (${n(by.slice(most).reduce((k, v) => k + v.count, 0))})` : ""}`;
};
/** A list over a window that moves holds other people every day by itself. */
const moving = (filter: unknown) => /"operator":"(?:Not)?Within(?:Last|Next)"/.test(JSON.stringify(filter ?? null));
/** Half as many again, or somebody on a list that was empty. */
const grew = (was: number | null, now: number | null, out: boolean) => was !== null && now !== null && ((!out && was === 0 && now > 0) || (now - was >= 5 && now >= was * 1.5));
const fell = (was: number | null, now: number | null) => was !== null && now !== null && now < was && (now === 0 || (was - now >= 5 && now < was * 0.8));

/** What is different about an item since a person answered, and the values it holds that they have to see. */
function changes(was: OptOutAnswer, now: OptOutItem): { said: string[]; first: boolean; whole: boolean; values: OptOutValue[] } {
  const said: string[] = [];
  const renamed = was.name !== now.name;
  if (renamed) said.push(`it is called ${quoted(now.name)} now`);
  const uses = Object.entries(now.uses ?? {}).filter(([id, name]) => was.uses?.[id] !== undefined && was.uses[id] !== name);
  for (const [id, name] of uses) said.push(`the field ${quoted(was.uses![id]!)} its filter asks about is called ${quoted(name)} now`);
  // Nothing in its name makes it one, so a person mapped it (fields.yaml).
  const mapped = !was.out && now.kind === "field" && now.guess === "out" && was.guess !== "out" && optOutField(now.name) !== "yes";
  if (mapped) said.push('it is mapped to "do not contact" now');
  const filter = now.kind === "audience" && filterKey(was.filter) !== filterKey(now.filter);
  if (filter) said.push(`its filter changed: it was ${was.says ?? "unreadable"}, and is ${now.says}`);
  const fresh = (now.values ?? []).filter((v) => !was.values?.some((x) => x.value === v.value));
  // The person saw no value in it, so they never said what its values mean.
  const filled = !was.out && was.plain === "empty" && now.count ? true : false;
  if (filled) said.push(`it was empty, and is filled in for ${n(now.count!)} now${now.values?.length ? `: ${shown(now.values, 3)}` : ""}`);
  // In a field that is left out every new value is news. In one that isn't, only a value that looks like an opt-out is.
  const news = now.kind !== "field" || filled ? [] : was.out ? (yesNo(now.dataType) || !was.values ? [] : was.only ? fresh.filter((v) => looks(v.value)) : fresh) : now.guess === "rest" ? [] : fresh.filter((v) => looks(v.value) || (namedForIt(now.name, mapped) && !plainNo(v)));
  if (news.length) said.push(yesNo(now.dataType) ? `it says yes for ${n(news[0]!.count)} now, and said it for nobody` : `${news.length === 1 ? "a new value" : `${n(news.length)} new values`}: ${shown(news, 3)}`);
  // More people of a yes/no field that isn't one is an ordinary day.
  const sized = now.kind === "audience" || (yesNo(now.dataType) && (was.out || now.guess !== "rest"));
  const more = sized && !news.length && !moving(now.filter) && grew(was.count, now.count, was.out);
  if (more) said.push(`it grew from ${n(was.count!)} to ${n(now.count!)}`);
  const less = was.out && !filter && sized && fell(was.count, now.count);
  if (less) said.push(`it fell from ${n(was.count!)} to ${n(now.count!)}`);
  const whole = renamed || uses.length > 0 || mapped || filter || filled || (yesNo(now.dataType) && news.length > 0);
  return { said, first: whole || less || (news.length > 0 && (!was.out || Boolean(was.only))), whole: whole || more, values: news };
}

/** Whether what is known of it is what Clay said just now. */
const unreadable = (o: OptOuts, i: OptOutItem): boolean => Boolean(i.failed) || o.unread.some((l) => l.entityType === i.entityType && l.kind === i.kind);
const listSays = (l: OptOuts["unread"][number]) => `the ${l.entityType === "people" ? "people" : "company"} ${l.kind === "field" ? "fields" : "audiences"}`;

/** Whom the client leaves out now, and what a person has yet to see. */
export function standing(o: OptOuts): { outs: Out[]; news: News[] } {
  const usable = (i: OptOutItem) => holdsNobody(i) === null;
  if (!o.settled) return { outs: o.items.filter((i) => i.guess !== "rest" && usable(i)).map((item) => ({ item, filter: filterOf(item) })), news: [] };
  const outs: Out[] = [];
  const news: News[] = o.unread.map((l) => ({ key: listKey(l), says: `${listSays(l)} couldn't be read, so nothing new in them is known`, first: true, unread: true as const }));
  const was = new Map(o.settled.items.filter((s) => !s.old).map((s) => [itemKey(s), s]));
  const nows = new Map(o.items.map((i) => [itemKey(i), i]));
  for (const { out, old, ...s } of o.settled.items) {
    if (!out) continue;
    const key = itemKey(s);
    const now = nows.get(key);
    // Who a list held before it changed is an item of its own, with its own id to name it by.
    const before = (): Out => ({ item: old ? s : { ...s, id: `was-${sha256([key, filterKey(s.filter)]).slice(0, 8)}` }, filter: s.filter, old: true });
    if (old) outs.push(before());
    else if (s.kind === "field") {
      // The values the person marked, never the ones suggested today. Where they named the ones that count, one that looks like it joins them.
      const { fine: _fine, only: _only, ...rest } = now ?? s;
      const only = s.only && [...s.only, ...(now ? changes({ ...s, out }, now).values : []).map((v) => v.value)];
      const item = { ...rest, ...(s.fine ? { fine: s.fine } : {}), ...(only ? { only } : {}) };
      if (now) outs.push({ item, filter: filterOf(item) });
      else news.push({ key, says: `${called(s)}: it is no longer in Clay, so nobody is left out by it`, first: true });
    } else if (!now || !usable(now)) {
      outs.push(before());
      if (!now?.failed) news.push({ key, says: `${called(s)}: ${now ? holdsNobody(now) : "it is no longer in Clay"}; who it held (${sizeOf(s)}) stays left out`, first: true });
    } else {
      outs.push({ item: now, filter: now.filter });
      if (filterKey(now.filter) !== filterKey(s.filter)) outs.push(before());
    }
  }
  for (const now of o.items) {
    const key = itemKey(now);
    const s = was.get(key);
    if (unreadable(o, now)) {
      const held = !s && now.guess !== "rest" && usable(now);
      if (held) outs.push({ item: now, filter: filterOf(now), fresh: true });
      // A whole list that couldn't be read is one line.
      if (now.failed) news.push({ key, says: `${called(now)} couldn't be read${s?.out ? "; left out as before" : held ? "; left out until it is read" : "; not left out"}`, first: true, unread: true });
      continue;
    }
    if (!s && now.plain === "own") continue;
    const c = s && changes(s, now);
    if (c && !c.said.length) continue;
    const late = !s && [key, listKey(now)].some((k) => o.settled!.unread.includes(k));
    const say = (how: string) => news.push({ key, first: !c || c.first, says: `${called(s ?? now)}${c ? `: ${c.said.join("; ")}` : ` ${late ? "can be read now" : "is new"} (${describe(now)})`}${how}` });
    if (s?.out) {
      if (usable(now)) say("; left out");
      continue;
    }
    // Everybody on it is left out already, so it lets nobody be contacted.
    if (!late && now.kind === "audience" && usable(now) && covers(outs.filter((x) => !x.fresh && x.item.entityType === now.entityType).map((x) => x.filter), now.filter)) continue;
    const { fine: _fine, ...bare } = now;
    const suspect = now.guess === "rest" || !usable(now) ? null : now.kind === "audience" || !c || c.whole ? now : c.values.length ? { ...bare, only: c.values.map((v) => v.value) } : null;
    if (suspect) outs.push({ item: suspect, filter: filterOf(suspect), fresh: true });
    say(suspect ? "; left out until a person answers" : "; not left out");
  }
  // What can be cut to a number comes last.
  return { outs, news: news.sort((a, b) => Number(b.first) - Number(a.first)) };
}

// Whom that leaves out ------------------------------------------------------------------------------------------------------

export const NEVER = ["never_contact", "never_contact_companies"] as const;
export const neverKey = (key: string): boolean => (NEVER as readonly string[]).includes(key);

/** The map's two entries: everyone on any of them, of each kind of record. */
export function optOutEntries(o: OptOuts, reader: Reader, names: FieldNames, saved: (entity: Entity) => AudienceMapCut[]): AudienceMapEntry[] {
  const { outs } = standing(o);
  return NEVER.map((key): AudienceMapEntry => {
    const entityType: Entity = key === "never_contact" ? "people" : "companies";
    const base = { key, title: `${ROLE_TITLES.never_contact}${entityType === "companies" ? " (companies)" : ""}`, entityType, notes: [] as string[], ...(o.settled ? { by: o.settled.by, at: o.settled.at } : {}) };
    const fresh = new Set<string>();
    const cuts = outs.filter((x) => x.item.entityType === entityType).map(({ item, filter, ...x }): AudienceMapCut => {
      const own = item.kind === "audience" && !x.old;
      const cut: AudienceMapCut = {
        source: own ? { kind: "audience", id: item.id, name: item.name } : { kind: "filter" },
        entityType, filter, says: readFilter(filter, entityType, names).says,
        count: own && !item.failed ? item.count : reader.count(entityType, filter), countedAt: nowIso(),
        why: own ? `the saved audience ${quoted(item.name)} (${item.id})` : x.old ? `who ${quoted(item.name)} held when it was agreed` : `the field ${quoted(item.name)}`,
      };
      if (x.fresh) {
        fresh.add(filterKey(filter));
        base.notes.push(`${cut.why} is new or changed since that answer: left out until a person has seen it`);
      }
      return cut;
    });
    const { kept, inside } = apart(cuts);
    base.notes.push(...inside.map((c) => `${c.why} adds nobody: its conditions are already in the others`));
    // "Nobody" is only true of what was read.
    const lost = o.settled && !o.settled.none && (o.unread.some((l) => l.entityType === entityType) || o.items.some((i) => i.entityType === entityType && i.failed));
    if (!kept.length) return lost ? { ...base, state: "gap", cut: null, gap: "a list or field that could say it couldn't be read" } : o.settled ? { ...base, state: "confirmed", cut: null, none: o.settled.none ?? `nothing on the list says it of ${entityType === "people" ? "a person" : "a company"}` } : { ...base, state: "gap", cut: null, gap: "nobody has said yet which saved audiences and fields say it" };
    const { cut, parts } = together(reader, entityType, kept.map((c) => ({ cut: c, ...(fresh.has(filterKey(c.filter)) ? { new: "left out until a person answers" } : {}) })), saved(entityType), false);
    return { ...base, state: o.settled ? "confirmed" : "proposed", cut, parts: parts as AudienceMapPart[], base: { filter: cut.filter, count: cut.count, at: nowIso() } };
  });
}

// Saying it ------------------------------------------------------------------------------------------------------------------

export const AS_SHOWN = "right as shown";
const sizeOf = (i: OptOutItem) => (i.count === null ? "not counted" : records(i.count, i.entityType));

/** What it is and how many, in brackets behind its name. */
function describe(i: OptOutItem): string {
  if (i.kind === "audience") {
    const odd = i.filter ? windowMismatch(i.name, i.filter) : null;
    return `${i.failed ? "not counted" : sizeOf(i)}, ${holdsNobody(i) ? `can't be left out: ${holdsNobody(i)}` : `where ${i.says}`}${odd ? `; ${odd}` : ""}`;
  }
  if (i.failed) return "everyone it is filled in for: what it says couldn't be read";
  if (yesNo(i.dataType)) return i.fine?.includes(true) ? "whoever it says no of" : `yes for ${sizeOf(i)}`;
  if (i.plain === "empty" && i.guess === "rest") return "empty";
  const many = i.different ? `${n(i.different)}${i.partly ? " or more" : ""} different values${i.partly ? ", not all read" : ""}` : "";
  if (!i.values) return `${many ? `${many}, ` : ""}filled in for ${sizeOf(i)}`;
  if (i.only) return `${many ? `${many}; ` : ""}left out: only ${shown(i.values.filter((v) => i.only!.includes(v.value)), NAMED)}`;
  const fine = i.values.filter((v) => i.fine?.includes(v.value));
  const out = i.values.filter((v) => !fine.includes(v));
  if (i.guess === "rest" && !out.length) return `values ${shown(fine, NAMED)}`;
  if (many) return `${many}, filled in for ${sizeOf(i)}${out.length ? `, like ${shown(out, 3)}` : ""}${fine.length ? `; fine: ${shown(fine, NAMED)}` : ""}`;
  return `left out: ${out.length ? shown(out, NAMED) : "any value from now on"}${fine.length ? `; fine: ${shown(fine, NAMED)}` : ""}`;
}
/** An id that names one item: people and companies can share one. */
const handle = (i: OptOutItem, among: readonly OptOutItem[]) => (among.filter((x) => x.id === i.id).length > 1 ? `${i.entityType}:${i.id}` : i.id);
const TYPED = /;|\s(?:except|when)\s/i;
const unclear = (i: OptOutItem, among: readonly OptOutItem[]) => among.filter((x) => oneLine(x.name) === i.name).length > 1 || TYPED.test(i.name) || saysYes(i.name) || /^none\b/i.test(i.name);
/** What to type for an item: its name, or its id when the name is another's too or would read as something else. */
const typed = (i: OptOutItem, among: readonly OptOutItem[]) => (unclear(i, among) ? handle(i, among) : i.name);
const label = (i: OptOutItem, among: readonly OptOutItem[], old = false) => `${called(i)}${old || unclear(i, among) ? ` [${handle(i, among)}]` : ""}${old ? " as it was when it was agreed" : ""}`;

/** Those that leave people out, each of these people once: lists and fields with the very same condition are named together. */
function lines(outs: readonly Out[], of: readonly Out[], among: readonly OptOutItem[]): string {
  const same = (x: Out) => `${x.item.entityType} ${filterKey(x.filter)}`;
  const groups = grouped(outs, same);
  return [...groups].map(([key, [first, ...more]]) => {
    const names = [first!, ...more].map((x) => label(x.item, among, x.old));
    const elsewhere = of.find((x) => same(x) === key && !outs.includes(x));
    if (elsewhere) return `${list(names)} (the same people as ${called(elsewhere.item)})`;
    if (more.length) return `${list(names)} (the same ${describe(first!.item)})`;
    const { item, filter } = first!;
    const inside = item.kind === "audience" && !first!.old && !item.failed && item.count && covers(of.filter((x) => x.item.entityType === item.entityType && same(x) !== key).map((x) => x.filter), filter);
    return `${names[0]} (${inside ? `${sizeOf(item)}, already on the others` : describe(item)})`;
  }).join("; ");
}

const things = (items: readonly OptOutItem[]) => {
  const [audiences, fields] = [items.filter((i) => i.kind === "audience").length, items.filter((i) => i.kind === "field").length];
  return [audiences && `${n(audiences)} saved audience${audiences === 1 ? "" : "s"}`, fields && `${n(fields)} field${fields === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
};
const others = (count: number) => `${n(count)} other list${count === 1 ? "" : "s"}`;

/** Words a list's name can add to its filter's own without saying more. */
const JOINS = new Set(["and", "or", "in", "the", "of", "with", "by", "from", "under", "over", "above", "below", "to", "plus", "no", "missing", "only"]);
/** Whether a company list's name says nothing its filter doesn't: "Germany - under 200". */
const repeats = (i: OptOutItem): boolean => {
  const said = new Set(spaced(i.says ?? "").split(" "));
  return spaced(i.name).split(" ").every((w) => said.has(w) || JOINS.has(w));
};
/** The company lists that are only a cut by the same fields, folded into one count for each set of fields. */
function folded(items: readonly OptOutItem[]): { named: OptOutItem[]; folds: string } {
  const by = grouped(items, (i) => (i.entityType === "companies" && repeats(i) ? list([...new Set(Object.values(i.uses ?? {}))].sort().map(quoted)) : ""));
  const folds = [...by].filter(([fields, of]) => fields && of.length >= FOLDED).sort((a, b) => b[1].length - a[1].length);
  const inside = new Set(folds.flatMap(([, of]) => of));
  return { named: items.filter((i) => !inside.has(i)), folds: folds.length ? `${n(inside.size)} whose name only repeats their filter (${folds.map(([fields, of]) => `${n(of.length)} by ${fields}`).join(", ")}; --details names them)` : "" };
}

const brief = (value: Value) => quoted(String(value).length > 40 ? `${String(value).slice(0, 39)}…` : String(value));
/** A field that isn't left out, with what it holds when that is short. */
function holds(i: OptOutItem): string {
  if (yesNo(i.dataType)) return i.count ? ` (yes for ${n(i.count)})` : " (yes for nobody)";
  if (i.plain === "many") return ` (${n(i.different!)}${i.partly ? " or more" : ""} values${i.partly ? ", not all read" : ""})`;
  if (i.plain === "date") return ` (a date, on ${n(i.count ?? 0)})`;
  if (i.plain === "empty") return " (empty)";
  const values = [...(i.values ?? [])].sort((a, b) => b.count - a.count);
  const all = values.map((v) => brief(v.value)).join(", ");
  return ` (${values.length > SHORT || (values.length > 1 && all.length > ROOM) ? `${n(values.length)} values` : all})`;
}
/** Every list and field of one kind of record that isn't left out, by its name. */
function named(items: readonly OptOutItem[], among: readonly OptOutItem[], entity: Entity): string {
  const mine = items.filter((i) => i.entityType === entity);
  const say = (of: OptOutItem[], more: (i: OptOutItem) => string = () => "") => of.map((i) => `${quoted(i.name)}${unclear(i, among) ? ` [${handle(i, among)}]` : ""}${more(i)}`).join(", ");
  const { named: lists, folds } = folded(mine.filter((i) => i.kind === "audience" && i.plain !== "own"));
  const fields = mine.filter((i) => i.kind === "field" && i.plain !== "own");
  const own = mine.filter((i) => i.plain === "own");
  const who = entity === "people" ? "people" : "company";
  return [
    lists.length || folds ? `${who} lists: ${[say(lists), folds].filter(Boolean).join(", and ")}` : "",
    fields.length ? `${who} fields: ${say(fields, holds)}` : "",
    own.length ? `made by Greenware: ${say(own)}` : "",
  ].filter(Boolean).map(capital).join(". ");
}

const share = (count: number, entity: Entity, totals: OptOuts["totals"]) => (totals[entity] === null || totals[entity]! < count ? `the ${records(count, entity)}` : `${n(count)} of ${records(totals[entity]!, entity)}`);
/** How many people and companies that is, of how many. Nobody today is still whoever comes to be on them. */
function holding(entries: readonly AudienceMapEntry[], totals: OptOuts["totals"]): string {
  const of = entries.flatMap((e) => (neverKey(e.key) && e.cut && e.cut.count !== 0 ? [e.cut.count === null ? `the ${e.entityType} (couldn't be counted)` : share(e.cut.count, e.entityType as Entity, totals)] : []));
  return of.length ? list(of) : "whoever is (nobody today)";
}
/** The kinds of record of which more than half are left out. */
export const overHalf = (o: OptOuts, entries: readonly AudienceMapEntry[]): Entity[] => entries.flatMap((e) => (neverKey(e.key) && e.cut?.count && e.cut.count > (o.totals[e.entityType as Entity] ?? Number.POSITIVE_INFINITY) / 2 ? [e.entityType as Entity] : []));
/** The question that asks of it, naming what does that by itself, and an answer that keeps its most common value. */
function halfAsk(o: OptOuts, entries: readonly AudienceMapEntry[], outs: readonly Out[]): { question: string; options: string[] } | null {
  const over = overHalf(o, entries).filter((t) => !o.settled?.most.includes(t));
  if (!over.length) return null;
  const alone = outs.map((x) => x.item).filter((i) => over.includes(i.entityType) && (leaves(i) ?? 0) > o.totals[i.entityType]! / 2);
  const top = (i: OptOutItem) => (i.kind === "field" && !yesNo(i.dataType) && !i.only ? i.values?.filter((v) => !i.fine?.includes(v.value)).sort((a, b) => b.count - a.count) : undefined);
  const options = alone.flatMap((i) => {
    const [most, next] = top(i) ?? [];
    return most && next && !/["\n]/.test(String(most.value)) ? [`also ${typed(i, o.items)} except ${[...(i.fine ?? []), most.value].map((v) => (/[,;:]/.test(String(v)) ? `"${v}"` : String(v))).join(", ")}`] : [];
  });
  return { question: `That is more than half of the client's ${list(over)}${alone.length ? `, and ${list(alone.map((i) => `${called(i)} alone leaves out ${n(leaves(i)!)}`))}` : ""}. Is that right, or are some of these no opt-out?`, options };
}

/** What couldn't be read, by name. */
const lostOf = (o: OptOuts) => [...o.unread.map(listSays), ...o.items.filter((i) => i.failed).map((i) => label(i, o.items))];

export interface OptOutLine {
  key: string;
  says: string;
  evidence: string;
  state: "confirmed" | "proposed" | "gap";
  ask?: { question: string; options: string[] };
}

/** What a person reads: the whole list once, and after their answer only who is left out and what is new. `more` is what else to know of them. */
export function optOutLines(o: OptOuts, entries: readonly AudienceMapEntry[], more: string): OptOutLine[] {
  const title = ROLE_TITLES.never_contact;
  const { outs, news } = standing(o);
  const whole = holding(entries, o.totals);
  const half = halfAsk(o, entries, outs);
  const everything = o.items.map((i) => `${called(i)} [${handle(i, o.items)}] (${i.failed ? `${i.failed}; ` : ""}${describe(i)})${i.values && i.values.length > NAMED ? `, all its values: ${i.values.map(valueSays).join(", ")}` : ""}`).join("; ");
  const at = (says: string) => [says, more].filter(Boolean).join(" ");
  const lost = lostOf(o);
  const unread: OptOutLine[] = lost.length ? [{ key: "never_contact.unread", state: "gap", evidence: o.items.filter((i) => i.failed).map((i) => `${called(i)}: ${i.failed}`).join("; ") || "Clay didn't give them", says: `Couldn't be read, so no answer settles ${lost.length === 1 ? "it" : "them"} yet: ${lost.join("; ")}. --refresh reads the map again.` }] : [];
  if (!o.settled) {
    const [out, check] = (["out", "check"] as const).map((g) => outs.filter((x) => x.item.guess === g)) as [Out[], Out[]];
    // One that looks like it and can't be used is still one to look at.
    const cant = outs.length ? o.items.filter((i) => i.guess !== "rest" && !i.failed && holdsNobody(i)) : [];
    const plain = o.items.filter((i) => !i.failed && !cant.includes(i) && !outs.some((x) => itemKey(x.item) === itemKey(i)));
    const rest = (["people", "companies"] as const).flatMap((t): OptOutLine[] => {
      const says = named(plain, o.items, t);
      return says ? [{ key: `never_contact.${t}`, state: "proposed", evidence: "Greenware's guess is only that their names and values don't suggest it", says: `Not left out unless you say so. ${says}.` }] : [];
    });
    const first: OptOutLine = outs.length
      ? {
          key: "never_contact", state: "proposed", evidence: everything,
          says: at(`${title}: until you answer, Greenware leaves out ${whole} on any of these. ${out.length ? `By name: ${lines(out, outs, o.items)}.` : "None of them is named for it."}`),
          ask: { question: `${half ? half.question : "Is that everyone who said no?"} Look through the names below too. To change it: "without <name>", "also <name>", "also <field> except <value>, <value>".`, options: [AS_SHOWN, ...(half?.options ?? []), ...check.filter((x) => !x.item.failed).slice(0, 3).map((x) => `without ${typed(x.item, o.items)}`)] },
        }
      : { key: "never_contact", state: "gap", evidence: everything, says: at(`${title}: not settled, and nobody is left out. ${plain.length ? 'Nothing below looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it.' : lost.length ? "Nothing that could say it was read." : "The client has no saved audience and no field that could say it."}`) };
    const looking = [check.length ? `left out until you answer: ${lines(check, outs, o.items)}` : "", cant.length ? `not left out: ${cant.map((i) => `${label(i, o.items)} (${describe(i)})`).join("; ")}` : ""].filter(Boolean);
    return [first, ...(looking.length ? [{ key: "never_contact.check", state: "proposed" as const, evidence: "their names or values suggest it", says: `Looks like it, please check. ${looking.map(capital).join(". ")}.` }] : []), ...unread, ...rest];
  }
  const { by, at: when } = o.settled;
  const gone = (i: OptOutItem) => outs.some((x) => itemKey(x.item) === itemKey(i));
  const refused = o.items.filter((i) => i.guess !== "rest" && !i.failed && !gone(i));
  const quiet = unchanged(o);
  const told = news.filter((x) => !x.unread);
  return [
    {
      key: "never_contact", state: told.length || half ? "proposed" : "confirmed", evidence: everything,
      says: at(`${title}: ${outs.length ? `Greenware leaves out ${whole} on any of these: ${lines(outs, outs, o.items)}.` : `Greenware leaves nobody out${o.settled.none ? ` (${by} said: ${o.settled.none})` : ""}.`}${told.length ? ` New or changed since ${by} answered on ${day(when)}: ${told.map((x) => capital(x.says)).join(". ")}.` : ""}`),
      ...(told.length || half ? { ask: { question: half?.question ?? "Is it still right?", options: [AS_SHOWN, ...(half?.options ?? []), ...outs.filter((x) => x.fresh && !x.item.failed).slice(0, 3).map((x) => `without ${typed(x.item, o.items)}`)] } } : {}),
    },
    ...unread,
    ...(quiet ? [{ key: "never_contact.rest", state: "confirmed" as const, evidence: o.items.filter((i) => !gone(i)).map((i) => called(i)).join(", ") || "none", says: `${others(quiet)}, settled by ${by} on ${day(when)}${refused.length ? `, among them ${list(refused.map((i) => `${called(i)} (${sizeOf(i)})`))}, which a person said isn't one` : ""}.` }] : []),
  ];
}
/** How many a person answered that aren't left out and haven't changed. */
const unchanged = (o: OptOuts): number => {
  const { outs, news } = standing(o);
  const told = new Set([...news.map((x) => x.key), ...outs.map((x) => itemKey(x.item))]);
  return o.settled!.items.filter((i) => !i.out && !told.has(itemKey(i))).length;
};

/** What the gate of every play that sends says: that nobody has answered yet, or what is new since. Nothing new is no line. */
export function optOutWarnings(o: OptOuts, entries: readonly AudienceMapEntry[]): string[] {
  const { outs, news } = standing(o);
  const half = halfAsk(o, entries, outs);
  const lost = lostOf(o);
  if (!o.settled) {
    const many = outs.length === 1 ? "one that looks" : `${n(outs.length)} that look`;
    return [`Opt-outs aren't settled: nobody has said yet which of the client's ${things(o.items) || "saved audiences and fields"} say that somebody must not be contacted. ${outs.length ? `Until then Greenware leaves out ${holding(entries, o.totals)} on the ${many} like it${half ? ", more than half" : ""}` : "Nobody is left out for it"}${lost.length ? `. Couldn't be read: ${lost.join("; ")}` : ""}`];
  }
  if (!news.length && !half) return [];
  const quiet = unchanged(o);
  // New, renamed and refiltered ones are never cut.
  const rest = news.filter((x) => !x.first);
  const said = [...news.filter((x) => x.first), ...rest.slice(0, NEWS_NAMED)].map((x) => capital(x.says));
  return [`Opt-outs, since ${o.settled.by} settled them on ${day(o.settled.at)}: ${[...said, ...(rest.length > NEWS_NAMED ? [`And ${n(rest.length - NEWS_NAMED)} more with new values or more people`] : []), ...(half ? [half.question] : entries.some((e) => neverKey(e.key) && e.cut && e.cut.count !== 0) ? [`In all ${holding(entries, o.totals)} are left out`] : [])].join(". ")}${half ? "" : "."}${quiet ? ` ${others(quiet)}, settled on ${day(o.settled.at)}` : ""}`];
}

/** What a yes settled, so nobody settles eighty lists without knowing it. Null when it settled none. */
export function settledSays(before: OptOuts | undefined, now: OptOuts | undefined, entries: readonly AudienceMapEntry[]): string | null {
  if (!now?.settled || now.settled.at === before?.settled?.at) return null;
  const items = now.settled.items.filter((i) => !i.old && !unreadable(now, i));
  const out = items.filter((i) => i.out).length;
  const lost = lostOf(now);
  return `This also settled ${n(items.length)} opt-out lists and fields: ${out ? `${n(out)} leave${out === 1 ? "s" : ""} out ${holding(entries, now.totals)}, and ` : ""}${n(items.length - out)} ${items.length - out === 1 ? "isn't an opt-out" : "aren't opt-outs"}.${lost.length ? ` Not settled, because Clay couldn't be read: ${lost.join("; ")}.` : ""}`;
}

// A person's answer --------------------------------------------------------------------------------------------------------------

const same = (value: Value, said: string) => (typeof value === "boolean" ? (value ? /^(?:yes|true)$/i : /^(?:no|false)$/i).test(said) : oneLine(String(value)) === said);

/**
 * One answer for the whole list: every item is saved as it was shown, with whether it is an opt-out and which of its values
 * aren't. What couldn't be read keeps the answer it had, or none. `whole` reads every value of a field that was too long to
 * list. Undefined when a bare yes has nothing to say yes to.
 */
export function settleOptOuts(o: OptOuts, answer: string | undefined, whole: (i: OptOutItem) => OptOutItem, bad: (why: string) => FactoryError, by: string, at: string, sameEmail: number | null | undefined): OptOuts | undefined {
  const { outs, news } = standing(o);
  const sure = outs.filter((x) => x.old || !unreadable(o, x.item));
  if (answer === undefined && (o.settled ? !news.some((x) => !x.unread) : !sure.length)) return undefined;
  const items = new Map(o.items.map((i) => [itemKey(i), i]));
  /** Each one left out: which of its values are fine, or which alone count. */
  type Marks = Pick<OptOutItem, "fine" | "only">;
  let chosen = new Map<string, Marks>(sure.filter((x) => !x.old).map((x) => [itemKey(x.item), { fine: x.item.fine, only: x.item.only }]));
  let olds: OptOutAnswer[] = outs.filter((x) => x.old).map(({ item }) => ({ ...item, out: true, old: true }));
  const dropped: OptOutItem[] = [];
  let none: string | undefined;
  const said = (answer ?? AS_SHOWN).trim();
  const here = (name: string): OptOutItem | null => {
    const all = [...items.values()];
    const found = olds.find((x) => x.id === name) ?? exactly(name, all.map((i) => ({ id: handle(i, all), name: i.name, i })), bad)?.i ?? null;
    if (found && !olds.some((x) => x === found) && unreadable(o, found)) throw bad(`${called(found)} couldn't be read, so it can't be settled yet; read the map again with --refresh`);
    return found;
  };
  const value = (i: OptOutItem, x: string): Value => {
    if (yesNo(i.dataType) && /^(?:yes|true|no|false)$/i.test(x)) return /^(?:yes|true)$/i.test(x);
    const known = (i.values ?? []).find((v) => same(v.value, x));
    if (!known) throw bad(`${called(i)} has no value ${JSON.stringify(x)}; it has ${shown(i.values ?? [], 20) || "none gw could read"}`);
    return known.value;
  };
  const marked = (i: OptOutItem): unknown => filterOf({ ...i, fine: undefined, only: undefined, ...chosen.get(itemKey(i)) });
  if (saysYes(said) || said === AS_SHOWN) {
    here(said);
    if (!sure.length && !o.settled) throw bad("nothing here is left out yet, so there is nothing to say yes to");
    none = o.settled?.none;
  } else if (!here(said) && /^none\b/i.test(said)) {
    none = noneWhy(said, bad) ?? undefined;
    if (!none) throw bad(`${JSON.stringify(said)} isn't an answer here`);
    chosen = new Map();
    olds = [];
  } else {
    for (const clause of said.split(/\s*;\s*/)) {
      const m = /^(without|also|only)\s+(.+)$/i.exec(clause);
      if (!m) throw bad(`${JSON.stringify(clause)} isn't an answer here: say "without <name>", "also <name>" or "only <name>"`);
      const [how, what] = [m[1]!.toLowerCase(), m[2]!.trim()];
      const split = /^(.+?)\s+(except|when)\s+(.+)$/i.exec(what);
      const full = here(what);
      let i = full ?? (split && here(split[1]!));
      if (!i) throw bad(`${JSON.stringify(what)} isn't one of the saved audiences and fields here`);
      const key = itemKey(i);
      if (how === "without") {
        if (!chosen.has(key) && !olds.some((x) => x.id === i!.id)) throw bad(`${called(i)} isn't left out as it is`);
        if (chosen.has(key)) dropped.push({ ...i, ...chosen.get(key) });
        chosen.delete(key);
        olds = olds.filter((x) => x.id !== i!.id);
        continue;
      }
      const cant = holdsNobody(i);
      if (cant) throw bad(`${called(i)} can't be left out: ${cant}`);
      if (how === "only") {
        chosen = new Map();
        olds = olds.filter((x) => x.id === i!.id);
      }
      if (olds.some((x) => x.id === i!.id)) continue;
      if (i.kind === "field" && i.plain === "many") items.set(key, (i = whole(i)));
      // Named on its own, a field counts whole, but for the values already marked as fine.
      let marks: Marks = { fine: yesNo(i.dataType) ? [false] : chosen.get(key)?.fine };
      if (!full && split) {
        if (i.kind === "audience") throw bad(`${called(i)} is a saved audience, so it has no values to choose from`);
        const values = [...split[3]!.matchAll(/\s*"([^"]*)"\s*|[^,]+/g)].map((x) => value(i!, oneLine(x[1] ?? x[0])));
        const rest = (i.values ?? []).map((v) => v.value).filter((v) => !values.includes(v));
        const long = (i.values?.length ?? 0) > KEPT_VALUES;
        marks = split[2]!.toLowerCase() === "except" ? { fine: values } : yesNo(i.dataType) ? { fine: [!values[0]] } : long ? { only: values } : { fine: rest };
        if (i.values && !yesNo(i.dataType) && marks.fine?.length === i.values.length) throw bad(`that marks every value of ${called(i)} as fine`);
      }
      chosen.set(key, marks);
    }
    if (!chosen.size && !olds.length) throw bad('that leaves nobody out: say "none: <why there are none>" if that is right');
    for (const i of dropped) {
      const still = [...chosen.keys()].map((k) => items.get(k)!).find((x) => x.entityType === i.entityType && filterKey(marked(x)) === filterKey(filterOf(i)));
      if (still) throw bad(`${called(i)} is the same people as ${called(still)}, which would still leave them out: say "without" for both`);
    }
  }
  const was = new Map(o.settled?.items.filter((s) => !s.old).map((s) => [itemKey(s), s]));
  const settled = [...items].flatMap(([key, { fine: _fine, only: _only, ...i }]): OptOutAnswer[] => {
    // Nobody can have settled what nobody could read.
    if (unreadable(o, i)) return was.has(key) ? [was.get(key)!] : [];
    const { fine, only } = chosen.get(key) ?? {};
    const kept = i.values && i.values.length > KEPT_VALUES ? { ...keptValues(i.values, true), values: i.values.filter((v) => looks(v.value) || fine?.includes(v.value) || only?.includes(v.value)) } : {};
    return [{ ...i, ...kept, out: chosen.has(key), ...(fine?.length ? { fine } : {}), ...(only?.length ? { only } : {}) }];
  });
  const lost = [...o.unread.map(listKey), ...o.items.filter((i) => i.failed).map(itemKey)];
  return { ...o, settled: { by, at, ...(none ? { none } : {}), items: [...settled, ...olds], unread: lost, most: o.settled?.most ?? [], ...(sameEmail === undefined ? {} : { sameEmail }) } };
}
