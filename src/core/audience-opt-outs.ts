/**
 * Who must never be contacted (ORCHID-746). Words can't decide it: every saved audience and every field that could say it is
 * shown to a person once, one answer settles them all, and from then on only what is new or changed is named.
 *
 * The rule everything here keeps: every list and field Clay has is named on the client's page, or named as one that couldn't be
 * read, and nothing that wasn't read is ever settled.
 *
 * Greenware's guess (opt-out-words.ts) orders that list. `out` is only what positively says it, by a field or a filter: a person
 * asked, or contact is forbidden. It is left out until a person answers. `check` only sounds like it, as every name of a list
 * does: "excluded" can mean these are out, or that the others were taken out. Nobody is left out for one, no plain yes settles
 * it, and it is asked about until it has an answer of its own. So is a list that leaves out over a tenth by itself. Reading Clay is audience-map.ts's; everything here is rules.
 */
import { type Applied, apart, AS_SHOWN, between, exactly, noneWhy, quoted, type Reader, records, saysYes, together } from "./audience-exclusions.ts";
import { asksOf, conjuncts, covers, cutKeys, disjuncts, type FieldNames, filterKey, markOf, moving, optOutField, optOutName, picks, PLAIN_NO, readFilter, refuses, ROLE_TITLES, saidIn, usesOf, wasSaid, whose, windowMismatch } from "./audience-roles.ts";
import type { FactoryError } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { saysOptOut, spaced } from "./opt-out-words.ts";
import { isSaved, savedIn } from "./large-filter.ts";
import { oneLine } from "./reasons.ts";
import type { AudienceMap, AudienceMapCut, AudienceMapEntry, AudienceMapPart, OptOutAnswer, OptOutItem, OptOuts, OptOutValue, WorkspaceAudience } from "./schemas.ts";

type Entity = OptOutItem["entityType"];
type Value = OptOutValue["value"];

/** The page shows every value of a field with up to this many. Of any other it says how many there are. */
const FEW_VALUES = 25;
/** Up to this many are kept when one of them looks like an opt-out, so a new one is noticed. Past it only those that look like it are. */
const KEPT_VALUES = 100;
/** A value over this many characters is a text, and isn't kept. */
const TEXT = 1_000;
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
/** The operators Clay lists for these types include NotEmpty. A select, and any type it doesn't list, is asked for each value by name. */
const byValue = (type: string | undefined) => !/^(?:text|longtext|string|email|url|image|json|unknown|number|integer|currency|percent.*|.*date.*)$/i.test(type ?? "unknown");
/** Whether a field is asked for its values one by one, so one added later isn't among them. */
const todayOnly = (i: OptOutItem) => i.kind === "field" && !yesNo(i.dataType) && Boolean(i.only?.length || (byValue(i.dataType) && !i.later));
/** Everybody a field says something of. Null when it holds no value to ask for. */
export const filledIn = (entity: keyof typeof ROOTS, x: { id: string; dataType?: string }, values: readonly Value[]): unknown =>
  !byValue(x.dataType) ? all(leaf(entity, x.id, "NotEmpty")) : values.length ? any(values.map((value) => leaf(entity, x.id, "Equal", { value }))) : null;
const isNumber = (type: string | undefined) => /^(?:number|integer|currency|percent)/i.test(type ?? "");

const ROOTS = { companies: ["account_entity_field_values", "ACCOUNT"], people: ["contact_entity_field_values", "CONTACT"], deals: ["opportunity", "CUSTOM"] } as const;
export const leaf = (entity: keyof typeof ROOTS, id: string, operator: string, rest: Record<string, unknown> = {}) => ({ type: "BinOp", key: id, dataPath: [ROOTS[entity][0], "field", id], operator, ...rest, entityType: ROOTS[entity][1] });
export const all = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const any = (items: unknown[]) => (items.length === 1 ? all(items[0]) : { type: "GroupOp", combinationMode: "Or", items });

// What could say it -------------------------------------------------------------------------------------------------------

export const looks = (value: Value) => typeof value === "string" && saysOptOut(value) !== null;
/** Whether a value says it in so many words. A whole text that says it somewhere may say it of anything. */
const plainlySays = (value: Value) => typeof value === "string" && value.length <= CUT && saysOptOut(value) === "yes";

const SAYS_SO = new Set(["True", "NotEmpty", "WithinLast", "NotWithinLast", "Before", "After", "GreaterThan", "GreaterThanOrEqual"]);
/** Whether a filter holds only people who asked, or whom nobody may contact: each of its alternatives has a condition that says so. */
export function positive(filter: unknown, entity: string, names: FieldNames): boolean {
  if (isSaved(filter)) return filter.sure;
  const ways = disjuncts(filter);
  if (ways.length > 1) return ways.every((x) => positive(x, entity, names));
  const together = conjuncts(filter);
  if (together.length !== 1 || disjuncts(together[0]).length > 1) return together.some((x) => positive(x, entity, names));
  const [ask] = asksOf(together[0], entity, names);
  if (!ask || ask.node !== together[0] || !picks(ask.node)) return false;
  const values = saidIn(ask.node);
  if (values.length && ["Equal", "ContainAny"].includes(String(ask.node.operator)) && values.every(plainlySays)) return true;
  const named = names.concept(ask.owner, ask.id) === "do_not_contact" || optOutField(ask.name) === "yes";
  return named && (SAYS_SO.has(String(ask.node.operator)) || (values.length > 0 && values.every((v) => /^(?:yes|y|true|1)$/i.test(v.trim()))));
}

/** Whether anything a filter asks for has a name or a value that sounds like it. */
export const sounds = (filter: unknown, entity: string, names: FieldNames): boolean =>
  savedIn(filter).some((x) => x.sounds) || asksOf(filter, entity, names).filter((x) => picks(x.node)).some((x) => names.concept(x.owner, x.id) === "do_not_contact" || optOutField(x.name) !== null || saidIn(x.node).some(looks));

/** What an audience's name and filter suggest. `stale`: Clay didn't say how many are on it now. */
export function audienceItem(a: WorkspaceAudience, entityType: Entity, names: FieldNames, stale = false): OptOutItem {
  // No name proves it, and a draft of it isn't one yet.
  const guess = conjuncts(a.filter).length && positive(a.filter, entityType, names) && !markOf(a.name) ? "out" : optOutName(a.name) || sounds(a.filter, entityType, names) ? "check" : "rest";
  return {
    id: a.id, kind: "audience", entityType, name: oneLine(a.name), count: a.count ?? null, guess,
    ...(stale ? { failed: "how many are on it couldn't be read" } : {}),
    ...(a.filter ? { filter: a.filter, says: readFilter(a.filter, entityType, names).says, uses: usesOf(a.filter, entityType, names) } : { failed: "its filter couldn't be read" }),
  };
}

/** Whether a field is on the list as an opt-out whatever it holds. */
export const namedForIt = (name: string, mapped: boolean): boolean => mapped || optOutField(name) !== null;

/** What is kept of a field's values. They can be names and notes, so only a short list is, or one a person has to weigh. One that is asked for by its values keeps them all. */
export function keptValues(values: OptOutValue[], always: boolean, dataType?: string): Pick<OptOutItem, "values" | "different" | "plain"> {
  if (!values.length) return { values: [], plain: "empty" };
  // A field of whole texts: they aren't answers anybody marks one by one, and a page of them is no page.
  const short = values.filter((v) => String(v.value).length <= TEXT);
  if (short.length < values.length) return { ...(always || short.some((v) => looks(v.value)) ? { values: short.slice(0, KEPT_VALUES) } : {}), different: values.length, plain: "many" };
  if (values.length <= FEW_VALUES || (always && byValue(dataType))) return { values };
  const suspect = values.filter((v) => looks(v.value));
  if (values.length <= KEPT_VALUES && (always || suspect.length)) return { values };
  const some = always ? values.filter((v) => suspect.includes(v) || plainNo(v)) : suspect;
  return { ...(some.length ? { values: some } : {}), different: values.length, plain: "many" };
}
const byCount = (values: readonly OptOutValue[]) => [...values].sort((a, b) => b.count - a.count);
const plainNo = (v: OptOutValue) => PLAIN_NO.test(String(v.value).trim());

/** What a field's name and its values suggest. A field a person mapped to "do not contact" is one, whatever it is called. */
export function fieldItem(x: { id: string; name: string; dataType: string }, entityType: Entity, read: Pick<OptOutItem, "values" | "count" | "failed" | "different" | "partly" | "plain" | "unlisted">, mapped: boolean): OptOutItem {
  const says = mapped ? "yes" : optOutField(x.name);
  const values = read.values ?? [];
  const suspect = values.filter((v) => looks(v.value));
  const sure = suspect.filter((v) => plainlySays(v.value));
  // In a field that isn't named for it, only the values that say it are suggested. In a long one those are named, not the rest.
  const only = says !== "yes" && read.different ? (sure.length || says ? sure : suspect).map((v) => v.value) : [];
  const fine = yesNo(x.dataType) ? [false] : only.length ? [] : (says === "yes" || (says && !sure.length) ? values.filter(plainNo) : values.filter((v) => !(sure.length ? sure : suspect).includes(v))).map((v) => v.value);
  return { id: x.id, kind: "field", entityType, name: oneLine(x.name), dataType: x.dataType, ...read, guess: says === "yes" || sure.length ? "out" : says || suspect.length ? "check" : "rest", ...(fine.length ? { fine } : {}), ...(only.length ? { only } : {}) };
}

export const NEVER_LISTED = "Clay never gives the values of some kinds of field (a list, a related field, a source or a sync status)";
/** Whether nobody could be left out by it: it holds every record, or nobody knows whom. */
const holdsNobody = (i: OptOutItem): string | null => (i.kind === "field" ? (i.unlisted ? NEVER_LISTED : filterOf(i) ? null : i.failed ? "its values couldn't be read" : "it holds no value yet that would mean it") : !i.filter ? "its filter couldn't be read" : i.refused ? "Clay refuses its filter now" : conjuncts(i.filter).length ? null : "its filter is empty, so it holds every record");

/** Everybody an item says it of, or null when Clay can't be asked for them. In a field that is every value but the ones marked as fine, so one nobody has used yet counts too. */
function filterOf(i: OptOutItem): unknown {
  const fine = i.fine ?? [];
  if (i.kind === "audience") return i.filter;
  if (yesNo(i.dataType)) return all(leaf(i.entityType, i.id, fine.includes(true) ? "False" : "True"));
  if (i.unlisted) return null;
  if (i.only?.length) return any(i.only.map((value) => leaf(i.entityType, i.id, "Equal", { value })));
  if (isNumber(i.dataType) && fine.length) {
    // Clay can't say "isn't 0" of a number, so it is everything on either side.
    const at = fine.map(Number).sort((a, b) => a - b);
    const over = (value: number) => leaf(i.entityType, i.id, "GreaterThan", { value });
    const under = (value: number) => leaf(i.entityType, i.id, "LessThan", { value });
    return any([under(at[0]!), ...at.slice(1).map((v, k) => all(over(at[k]!), under(v))), over(at.at(-1)!)]);
  }
  // Not blank, and none of the fine ones: Clay lists no "is filled in" for a select. "Not blank" stands beside the others, so whether Clay counts a blank as another value doesn't matter.
  if (byValue(i.dataType) && i.later) return all(...[null, ...fine].map((value) => leaf(i.entityType, i.id, "NotEqual", { value })));
  if (byValue(i.dataType)) return filledIn(i.entityType, i, (i.values ?? []).map((v) => v.value).filter((v) => !fine.includes(v)));
  return all(leaf(i.entityType, i.id, "NotEmpty"), ...fine.map((value) => leaf(i.entityType, i.id, "NotEqual", { value })));
}
/** The two ways to ask a select for whoever it leaves out: for today's values, and for all but the fine ones. Null for a field that is asked in one way. */
export function bothForms(i: OptOutItem): { today: unknown; later: unknown; filled: unknown } | null {
  if (i.kind !== "field" || yesNo(i.dataType) || !byValue(i.dataType) || i.only?.length || i.failed || !i.values?.length) return null;
  return { today: filterOf({ ...i, later: undefined }), later: filterOf({ ...i, later: true }), filled: filterOf({ ...i, later: true, fine: [] }) };
}
/** Whoever a field that is asked for all but its fine values leaves out by the values it has today. Null where not all of them are known. */
function valuesNow(i: OptOutItem): unknown {
  if (i.kind !== "field" || yesNo(i.dataType) || i.only?.length || (byValue(i.dataType) ? !i.later : /date/i.test(i.dataType ?? "") || i.different || i.partly)) return null;
  const values = (i.values ?? []).map((v) => v.value).filter((v) => !i.fine?.includes(v));
  return values.length ? any(values.map((value) => leaf(i.entityType, i.id, "Equal", { value }))) : null;
}
/** How many that is, as far as its own reading says. */
const leaves = (i: OptOutItem): number | null => (i.failed || (yesNo(i.dataType) && i.fine?.includes(true)) ? null : i.kind === "audience" || !i.values || yesNo(i.dataType) || (i.different && !i.only) ? i.count : i.values.reduce((k, v) => k + ((i.only ? i.only.includes(v.value) : !i.fine?.includes(v.value)) ? v.count : 0), 0));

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
  /** The fields it is about, when they are new values: a gate names every one of them. */
  fields?: string[];
  /** The same in few words, for a gate. */
  short?: string;
  /** Somebody a person agreed to leave out no longer is: said before anything else. */
  lost?: true;
}

const called = (i: OptOutItem) => `${i.kind === "field" ? "the field " : ""}${quoted(i.name)}${i.entityType === "companies" ? " (companies)" : ""}`;
/** A value longer than this is cut on the page, and shorter still at a gate. */
const CUT = 200;
const cutTo = (value: Value, most: number) => quoted(String(value).length > most ? `${String(value).slice(0, most - 1)}…` : String(value));
const valueSays = (v: OptOutValue) => `${cutTo(v.value, CUT)} (${n(v.count)})`;
const capital = (text: string) => text.replace(/^./u, (c) => c.toUpperCase());
/** Values by how many have them: all of up to 25 on a page, the first three at a gate. */
const shown = (values: OptOutValue[], gate = false) => {
  const by = byCount(values);
  const most = gate ? 3 : FEW_VALUES;
  const said = list(by.slice(0, most).map((v) => (gate ? `${cutTo(v.value, 40)} (${n(v.count)})` : valueSays(v))));
  return by.length > most ? `${said}, and ${n(by.length - most)} more${gate ? "" : ` values (${n(by.slice(most).reduce((k, v) => k + v.count, 0))})`}` : said;
};
/** Half as many again, or somebody on a list that was empty. */
const grew = (was: number | null, now: number | null, out: boolean) => was !== null && now !== null && ((!out && was === 0 && now > 0) || (now - was >= 5 && now >= was * 1.5));

/** A field as it reads today, with the values a person marked, never the ones suggested today. */
export function asAgreed(s: OptOutAnswer, now: OptOutItem): OptOutItem {
  const { fine: _fine, only: _only, later: _later, ...rest } = now;
  const same = s.dataType === now.dataType;
  const marked = (xs: readonly Value[]): Value[] => (same ? [...xs] : /date/i.test(now.dataType ?? "") ? [] : isNumber(now.dataType) ? xs.flatMap((x) => (typeof x === "string" && Number.isFinite(Number(x)) ? [Number(x)] : [])) : xs.map(String));
  // Where they named the ones that count, one that looks like it joins them.
  const only = s.only && (same || !yesNo(now.dataType)) ? [...marked(s.only), ...(now.values ?? []).filter((v) => looks(v.value) && !s.values?.some((x) => x.value === v.value)).map((v) => v.value)] : undefined;
  const fine = !same && yesNo(now.dataType) ? [false] : s.fine && marked(s.fine);
  const later = same ? s.later : now.later;
  // One that is asked for by its values is asked for those it had as well.
  const had = byValue(rest.dataType) && !later ? (s.values ?? []).filter((v) => !rest.values?.some((x) => String(x.value) === String(v.value))) : [];
  return { ...rest, ...(had.length ? { values: [...(rest.values ?? []), ...had.map((v) => ({ value: same ? v.value : String(v.value), count: 0 }))] } : {}), ...(fine?.length ? { fine } : {}), ...(only?.length ? { only: [...new Set(only)] } : {}), ...(later ? { later } : {}) };
}
/** The filter a person agreed to. */
const agreedFilter = (s: OptOutAnswer): unknown => (s.old || s.kind === "audience" ? s.filter : filterOf({ ...s, failed: undefined, unlisted: undefined }));
/** Whether another type of field changed what it is asked. */
const retyped = (s: OptOutAnswer, now: OptOutItem): boolean => s.out && now.kind === "field" && !now.unlisted && s.dataType !== now.dataType && filterKey(agreedFilter(s)) !== filterKey(filterOf(asAgreed(s, now)));
/**
 * The ways to ask Clay for whom a person agreed to leave out: `today`, as its list or field reads now, and `agreed`, as it
 * was, which is `needed` beside it where that is something else. `plain` is a dropdown by the values it has, for when Clay
 * stops taking "isn't blank".
 */
function ways(s: OptOutAnswer, now: OptOutItem | undefined): { item?: OptOutItem; today: unknown; plain: unknown; agreed: unknown; needed: boolean } {
  const agreed = agreedFilter(s);
  if (s.old) return { today: null, plain: null, agreed, needed: true };
  if (s.kind === "audience") {
    const today = now && holdsNobody(now) === null ? now.filter : null;
    return { item: now, today, plain: null, agreed, needed: !today || filterKey(today) !== filterKey(agreed) };
  }
  const item = now && asAgreed(s, now);
  const today = item && !item.unlisted ? filterOf(item) : null;
  const by = today ? item! : s;
  return { item, today, plain: by.later ? filterOf({ ...by, later: undefined, failed: undefined, unlisted: undefined }) : null, agreed, needed: !today || retyped(s, now!) };
}
const byKey = (o: OptOuts) => new Map(o.items.map((i) => [itemKey(i), i]));
type Asked = { key: string; entityType: Entity; filter: unknown };
/** Every filter that could leave somebody out: Clay has to take each of them, or it refuses all that stand with it. */
export function filtersOf(o: OptOuts): Asked[] {
  const nows = byKey(o);
  const agreed = (o.settled?.items ?? []).filter((s) => s.out).flatMap((s) => {
    const { today, plain, agreed: was } = ways(s, nows.get(itemKey(s)));
    return [today, plain, was].filter(Boolean).map((filter) => ({ key: itemKey(s), entityType: s.entityType, filter }));
  });
  return [...agreed, ...standing({ ...o, refused: undefined }).outs.map((x) => ({ key: itemKey(x.item), entityType: x.item.entityType, filter: x.filter }))];
}
/** The filters a person agreed to that stand for something gone or changed since: how many each holds is known only by asking. */
export function toAskAgain(o: OptOuts): Asked[] {
  const nows = byKey(o);
  return (o.settled?.items ?? []).filter((s) => s.out).flatMap((s) => {
    const { agreed, needed } = ways(s, nows.get(itemKey(s)));
    return needed && agreed && !refuses(o.refused, s.entityType, agreed) ? [{ key: itemKey(s), entityType: s.entityType, filter: agreed }] : [];
  });
}

/** What is different about an item since a person answered, and the values it holds that they have to see. */
function changes(was: OptOutAnswer, now: OptOutItem, gate = false): { said: string[]; first: boolean; whole: boolean; values: OptOutValue[]; quiet: string } {
  const said: string[] = [];
  const renamed = was.name !== now.name;
  if (renamed) said.push(`it is called ${quoted(now.name)} now`);
  const uses = Object.entries(now.uses ?? {}).filter(([id, name]) => was.uses?.[id] !== undefined && was.uses[id] !== name);
  // A field that is gone has no name any more, only its id.
  for (const [id, name] of uses) said.push(`the field ${quoted(was.uses![id]!)} its filter asks about is ${id.slice(id.indexOf(".") + 1) === name ? "no longer in Clay" : `called ${quoted(name)} now`}`);
  // Nothing in its name makes it one, so a person mapped it (fields.yaml).
  const mapped = !was.out && now.kind === "field" && now.guess === "out" && was.guess !== "out" && optOutField(now.name) !== "yes" && !(now.values ?? []).some((v) => plainlySays(v.value));
  if (mapped) said.push('it is mapped to "do not contact" now');
  const filter = now.kind === "audience" && filterKey(was.filter) !== filterKey(now.filter);
  if (filter) said.push(`its filter changed${wasSaid(was.says, now.says)}${was.says === now.says ? "" : `, and is ${now.says}`}`);
  const typed = retyped(was, now);
  if (typed) said.push(`it is a ${now.dataType} field now, and was ${was.dataType}`);
  const fresh = (now.values ?? []).filter((v) => !was.values?.some((x) => String(x.value) === String(v.value)));
  // The person saw no value in it, so they never said what its values mean.
  const filled = !was.out && was.plain === "empty" && now.count ? true : false;
  if (filled) said.push(`it was empty, and is filled in for ${n(now.count!)} now${now.values?.length ? `: ${shown(now.values, gate)}` : now.different ? `, with ${n(now.different)} different values` : ""}`);
  // In a field that is left out every new value is news. In one that isn't, only a value that looks like an opt-out is.
  const news = now.kind !== "field" || filled ? [] : was.out ? (yesNo(now.dataType) || !was.values ? [] : was.only ? fresh.filter((v) => looks(v.value)) : fresh) : now.guess === "rest" ? [] : fresh.filter((v) => looks(v.value) || (namedForIt(now.name, mapped) && !plainNo(v)));
  if (news.length) said.push(yesNo(now.dataType) ? `it says yes for ${n(news[0]!.count)} now, and said it for nobody` : `${news.length === 1 ? "a new value" : `${n(news.length)} new values`}: ${shown(news, gate)}`);
  // The person saw all its values and said it isn't one. A new one is told, and nobody is held for it.
  const plain = !was.out && was.shown && !filled && now.kind === "field" ? (now.different ? `${n(now.different)} values now, and ${n(was.values?.length ?? 0)} when it was shown` : yesNo(now.dataType) && fresh.length ? `yes (${n(fresh[0]!.count)})` : fresh.some((v) => !news.includes(v)) ? shown(fresh.filter((v) => !news.includes(v)), gate) : "") : "";
  if (plain && said.length && !yesNo(now.dataType)) said.push(`also new: ${plain}`);
  // More people of a yes/no field that isn't one is an ordinary day.
  const sized = now.kind === "audience" || (yesNo(now.dataType) && (was.out || now.guess !== "rest"));
  const more = sized && !news.length && !moving(now.filter) && grew(was.count, now.count, was.out);
  if (more) said.push(`it grew from ${n(was.count!)} to ${n(now.count!)}`);
  const whole = renamed || typed || uses.length > 0 || mapped || filter || filled || (yesNo(now.dataType) && news.length > 0);
  return { said, first: whole || (news.length > 0 && (!was.out || Boolean(was.only))), whole: whole || more, values: news, quiet: said.length ? "" : plain };
}

/** Whether a person let it go by its name while it couldn't be read, and it is still that one. */
const letGo = (o: OptOuts, i: OptOutItem): boolean => Boolean(i.failed || i.refused) && (o.settled?.items.some((s) => !s.old && !s.out && (s.failed || s.refused) && itemKey(s) === itemKey(i) && s.name === i.name && filterKey(s.filter) === filterKey(i.filter)) ?? false);
/** An answer given while nobody could see what it holds: once it can be read, it is asked about. */
const blind = (s: OptOutAnswer) => Boolean(s.refused && !s.out) || (Boolean(s.failed) && (s.kind === "field" || !s.filter));
/** Clay gave more values than Greenware can read, so the rest of them can't be told. Where every value counts that changes nothing. */
const cutShort = (i: OptOutItem, out: boolean): boolean => Boolean(i.partly) && (!out || Boolean(i.only));
/** Whether what is known of it is what Clay said just now. */
const unreadable = (o: OptOuts, i: OptOutItem): boolean => Boolean(i.failed) || o.unread.some((l) => l.entityType === i.entityType && l.kind === i.kind);
const listSays = (l: OptOuts["unread"][number]) => `the ${l.entityType === "people" ? "people" : "company"} ${l.kind === "field" ? "fields" : "audiences"}`;

/** A list that leaves out over a tenth of the client's people by itself, or would, and too many of them for that to be chance. */
const TENTH = 0.1;
const FEW_PEOPLE = 100;
const big = (o: OptOuts, i: OptOutItem): boolean => {
  const [has, of] = [leaves(i), o.totals[i.entityType]];
  return has !== null && of !== null && has >= FEW_PEOPLE && has > of * TENTH;
};
/** What takes an answer of its own. `out`: it is left out until then; nobody is for the others. */
interface Open {
  item: OptOutItem;
  big: boolean;
  out: boolean;
}

/** Whom the client leaves out now, and what a person has yet to see. `open`: what no plain yes answers. `broken`: what they agreed to and Clay can't be asked for any more. `fell`: the lists over a window that moves that hold fewer than was agreed. */
export function standing(o: OptOuts): { outs: Out[]; news: News[]; open: Open[]; broken: ReadonlySet<string>; fell: Asked[] } {
  const usable = (i: OptOutItem) => holdsNobody(i) === null;
  const asks = (item: OptOutItem): Open[] => {
    const [is, out] = [big(o, item), item.guess === "out"];
    return !item.failed && usable(item) && (out ? is : item.guess === "check") ? [{ item, big: is, out }] : [];
  };
  if (!o.settled) return { outs: o.items.filter((i) => i.guess === "out" && usable(i)).map((item) => ({ item, filter: filterOf(item) })), news: [], open: o.items.flatMap(asks), broken: new Set(), fell: [] };
  const open: Open[] = [];
  const asked = new Set(o.settled.asked);
  const outs: Out[] = [];
  const news: News[] = o.unread.map((l) => ({ key: listKey(l), says: `${listSays(l)} couldn't be read, so nothing new in them is known`, first: true, unread: true as const }));
  const was = new Map(o.settled.items.filter((s) => !s.old && (!blind(s) || o.items.some((i) => letGo(o, i) && itemKey(i) === itemKey(s)))).map((s) => [itemKey(s), s]));
  const quiet: Array<{ key: string; name: string; says: string; short: string }> = [];
  const never: OptOutItem[] = [];
  const broken = new Set<string>();
  /** Each list and field that holds fewer than when it was agreed. Nobody a person agreed to leave out is let back in without a word. */
  const lost: string[] = [];
  const fell: Asked[] = [];
  /** Those of them that only have people ageing out of their window. */
  const aged: OptOutItem[] = [];
  const holdsFewer = (answer: OptOutAnswer, filter: unknown, has: number | null) => {
    const had = leaves(answer);
    if (had === null || has === null || has >= had) return;
    const says = `${called(answer)} holds ${n(has)} now, and held ${n(had)} when it was agreed`;
    if (!moving(filter)) return void lost.push(says);
    const key = itemKey(answer);
    fell.push({ key, entityType: answer.entityType, filter });
    // Nobody left on it is told however it came about.
    if (!has) return void lost.push(says);
    const [was, is] = [answer.undated, o.undated?.[key]];
    const less = (["without", "dated"] as const).map((k) => (typeof was?.[k] === "number" && typeof is?.[k] === "number" ? is[k] < was[k] : null));
    if (less[0]) lost.push(`${says}, and fewer without its date as well: ${n(is!.without!)}, and ${n(was!.without!)} then`);
    else if (less[1]) lost.push(`${says}, and fewer of them have a date: ${n(is!.dated!)}, and ${n(was!.dated!)} then`);
    else if (less.includes(null)) lost.push(`${says}; couldn't check whether these only aged out`);
    else aged.push(answer);
  };
  const nows = byKey(o);
  /** Why Clay refuses the filter of a list, where the reason can be seen: a field it asks about is gone. */
  const because = (s: OptOutItem): string => {
    const gone = Object.entries(s.uses ?? {}).flatMap(([id, name]) => {
      const [owner, field] = [id.slice(0, id.indexOf(".")), id.slice(id.indexOf(".") + 1)];
      return (owner === "people" || owner === "companies") && !o.unread.some((l) => l.kind === "field" && l.entityType === owner) && !nows.has(itemKey({ entityType: owner, kind: "field", id: field })) ? [quoted(name)] : [];
    });
    return gone.length ? `, because the field${gone.length === 1 ? "" : "s"} ${list(gone)} it asks about ${gone.length === 1 ? "is" : "are"} no longer in Clay` : "";
  };
  /** Lists that changed and are too long for Clay to be asked who they held: whether somebody left them can't be told. */
  const long = new Set<string>();
  for (const answer of o.settled.items) {
    if (!answer.out) continue;
    const { out: _out, old, ...s } = answer;
    const key = itemKey(s);
    const now = nows.get(key);
    const { item, today, plain, agreed, needed } = ways(answer, now);
    const still = o.still?.[key];
    const takes = (filter: unknown) => Boolean(filter) && !refuses(o.refused, s.entityType, filter);
    // Who a list held before it changed is an item of its own, with its own id to name it by.
    const before = (): Out => ({ item: old ? { ...s, count: still?.count ?? s.count } : { ...s, count: still?.count ?? s.count, filter: agreed, id: `was-${sha256([key, filterKey(agreed)]).slice(0, 8)}` }, filter: agreed, old: true });
    // Of a field that is gone Clay may also just say that nobody has it.
    const asBefore = needed && takes(agreed) && !(s.kind === "field" && !old && !now && (!still || still.count === 0));
    const size = leaves(s) === null ? "not counted" : records(leaves(s)!, s.entityType);
    // A dropdown nobody has a value in any more: there is nothing to ask for, and nothing Clay refused.
    if (s.kind === "field" && !old && now && !now.unlisted && !today && !agreed) continue;
    if (takes(today)) outs.push({ item: item!, filter: today });
    if (asBefore) outs.push(s.kind === "field" && now?.unlisted ? { item: { ...item!, ...(s.values ? { values: s.values } : {}) }, filter: agreed } : before());
    else if (!takes(today) && takes(plain)) {
      outs.push({ item: { ...(today ? item! : s), later: undefined }, filter: plain });
      news.push({ key, first: true, says: `${called(s)}: Clay no longer takes "isn't blank" for it, so it leaves out whoever has one of today's values, and no longer a value added later. Say never_contact=${AS_SHOWN} to keep it so` });
    } else if (!takes(today)) {
      broken.add(key);
      const why = s.kind === "field" && !old ? (!now ? "is no longer in Clay" : now.unlisted ? "no longer gives its values, and Clay refuses the filter you agreed to" : "is refused by Clay now") : `${old || now ? "" : "is no longer in Clay, and its filter "}is refused by Clay now${because(s)}`;
      lost.push(`${called(s)}${old ? " as it was agreed" : ""} (${size}) ${why}, so it leaves nobody out`);
    } else if (needed && savedIn(agreed).length) long.add(key);
    else if (needed && agreed) lost.push(`${called(s)} (${size}) can't be asked for as it was agreed, which Clay refuses now${because(s)}, so only who is on it today is left out`);
    if (broken.has(key)) continue;
    if (s.kind === "audience" && !old && (!now || holdsNobody(now)) && !now?.failed) news.push({ key, says: `${called(s)}: ${now ? holdsNobody(now) : "it is no longer in Clay"}; who it held (${sizeOf(s)}) stays left out`, first: true });
    const holds = asBefore ? (still?.count ?? null) : s.kind === "audience" ? (now?.failed ? null : (now?.count ?? null)) : leaves(item ?? s);
    holdsFewer(answer, agreed, holds);
  }
  for (const now of o.items) {
    const key = itemKey(now);
    const s = was.get(key);
    if (broken.has(key) || (now.refused && letGo(o, now))) continue;
    if (unreadable(o, now)) {
      if (letGo(o, now)) continue;
      if (now.unlisted && s?.out) {
        if (!s.unlisted) news.push({ key, first: true, says: `${called(now)}: Clay no longer gives its values, so nobody hears of a new one; left out as before` });
        continue;
      }
      if (now.unlisted) {
        // One that is only a list or another record says nothing by its name, so the page says it once.
        if (now.guess !== "rest") never.push(now);
        continue;
      }
      const held = !s && now.guess === "out" && usable(now);
      if (held) outs.push({ item: now, filter: filterOf(now), fresh: true });
      // A whole list that couldn't be read is one line.
      if (now.failed) news.push({ key, says: `${called(now)} couldn't be read${s?.out ? "; left out as before" : held ? "; left out until it is read" : "; not left out"}`, first: true, unread: true });
      continue;
    }
    if (!s && now.plain === "own") continue;
    const c = s && changes(s, now);
    const brief = s && changes(s, now, true);
    if (c?.quiet) quiet.push({ key, name: called(now).replace(/^the field /, ""), says: c.quiet, short: brief!.quiet });
    if (c && !c.said.length) continue;
    const late = !s && [key, listKey(now)].some((k) => o.settled!.unread.includes(k));
    const say = (how: string) => {
      const of = (x: typeof c, gate: boolean) => `${called(s ?? now)}${x ? `: ${x.said.join("; ")}` : ` ${late ? "can be read now" : "is new"} (${describe(now, gate)})`}${how}`;
      news.push({ key, first: !c || c.first, says: of(c, false), short: of(brief, true), ...(c?.values.length ? { fields: [key] } : {}) });
    };
    if (s?.out) {
      if (usable(now)) say(`; ${long.has(key) ? "it is too long to ask Clay who it held when it was agreed, so Greenware can't tell whether somebody left it; whoever is on it now is " : ""}left out`);
      continue;
    }
    // Everybody on it is left out already, so it lets nobody be contacted.
    if (!late && now.kind === "audience" && usable(now) && covers(outs.filter((x) => !x.fresh && x.item.entityType === now.entityType).map((x) => x.filter), now.filter)) continue;
    const { fine: _fine, ...bare } = now;
    const plain = c?.values.filter((v) => plainlySays(v.value)) ?? [];
    const suspect = now.guess !== "out" || !usable(now) ? null : now.kind === "audience" || !c || c.whole ? now : plain.length ? { ...bare, only: plain.map((v) => v.value) } : optOutField(now.name) === "yes" && c.values.length ? { ...bare, only: c.values.map((v) => v.value) } : null;
    if (suspect) outs.push({ item: suspect, filter: filterOf(suspect), fresh: true });
    const doubt = suspect ? asks(suspect) : c && !c.whole && !c.values.length ? [] : asks(now).filter((x) => !x.out);
    open.push(...doubt);
    if (!s && doubt.length && asked.has(key)) continue;
    say(suspect ? "; left out until a person answers" : doubt.length ? "; nobody is left out for it until a person answers" : "; not left out");
  }
  if (never.length) news.push({ key: "unlisted", first: true, unread: true, says: `${NEVER_LISTED}, so nobody can tell whether one of these says it: ${neverListed(never, o.items)}` });
  if (quiet.length) {
    const say = (of: Array<{ name: string; says: string }>) => `new values in fields that aren't opt-outs, where nobody is left out for them: ${of.map((x) => `${x.name}: ${x.says}`).join("; ")}`;
    news.push({ key: "values", fields: quiet.map((x) => x.key), first: false, says: say(quiet), short: say(quiet.map((x) => ({ name: x.name, says: x.short }))) });
  }
  // Fewer in all, whichever list or field it comes from. What is new since isn't counted in it.
  const fewer = (["people", "companies"] as const).flatMap((t) => {
    const [had, has] = [(broken.size ? o.last?.[t] : null) ?? o.settled!.leaves?.[t] ?? null, o.leaves?.[t] ?? null];
    return had !== null && has !== null && has < had && (lost.length || !aged.some((x) => x.entityType === t)) ? [{ t, by: had - has }] : [];
  });
  if (lost.length || fewer.length) {
    const who = fewer.length ? `${list(fewer.map(({ t, by }) => records(by, t)))} you agreed to leave out no longer ${fewer.length === 1 && fewer[0]!.by === 1 ? "is" : "are"}` : broken.size ? "Part of what you agreed to leave out no longer works" : "Some of what you agreed to leave out holds fewer than it did";
    news.push({ key: "lost", first: true, lost: true, says: `${who}: ${lost.length ? lost.join("; ") : "the lists and fields you agreed to hold fewer in all"}${lost.length && aged.length ? `; some of these may only have aged out of ${list(aged.map(called))}` : ""}. ${broken.size ? 'To keep leaving them out, save an audience in Clay that holds them and answer "also <its name>". ' : ""}Accept the map again only if ${broken.size ? "letting them go" : "that"} is right` });
  }
  if (o.unchecked) news.push({ key: "unchecked", first: true, unread: true, says: `couldn't check whether Clay still takes what was agreed (${o.unchecked}), so it stands as it was` });
  // What can be cut to a number comes last.
  const rank = (x: News) => (x.lost ? 0 : x.key === "unchecked" ? 1 : x.first ? 2 : 3);
  return { outs, news: news.sort((a, b) => rank(a) - rank(b)), open, broken, fell };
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
      const today = x.old ? null : valuesNow(item);
      const cut: AudienceMapCut = {
        source: own ? { kind: "audience", id: item.id, name: item.name } : { kind: "filter" },
        entityType, filter, says: readFilter(filter, entityType, names).says, uses: usesOf(filter, entityType, names),
        count: own && !item.failed ? item.count : reader.count(entityType, filter), countedAt: nowIso(),
        ...between(reader, entityType, filter, own && !item.failed ? item.count : undefined),
        ...(today ? { today } : {}),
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
    const lost = o.settled && !o.settled.none && (o.unread.some((l) => l.entityType === entityType) || o.items.some((i) => i.entityType === entityType && i.failed && !letGo(o, i)));
    if (!kept.length) return lost ? { ...base, state: "gap", cut: null, gap: "a list or field that could say it couldn't be read" } : o.settled ? { ...base, state: "confirmed", cut: null, none: o.settled.none ?? `nothing on the list says it of ${entityType === "people" ? "a person" : "a company"}` } : { ...base, state: "gap", cut: null, gap: "nobody has said yet which saved audiences and fields say it" };
    const { cut, parts } = together(reader, entityType, kept.map((c) => ({ cut: c, ...(fresh.has(filterKey(c.filter)) ? { new: "left out until a person answers" } : {}) })), saved(entityType), false);
    return { ...base, state: o.settled ? "confirmed" : "proposed", cut, parts: parts as AudienceMapPart[], base: { filter: cut.filter, count: cut.count, at: nowIso() } };
  });
}

// Saying it ------------------------------------------------------------------------------------------------------------------

export { AS_SHOWN };
const sizeOf = (i: OptOutItem) => (i.count === null ? "not counted" : records(i.count, i.entityType));

/** What it is and how many, in brackets behind its name. */
function describe(i: OptOutItem, gate = false): string {
  if (i.kind === "audience") {
    const odd = i.filter ? windowMismatch(i.name, i.filter) : null;
    return `${i.failed ? "not counted" : sizeOf(i)}, ${holdsNobody(i) ? `can't be left out: ${holdsNobody(i)}` : `${whose(i.says ?? "")}`}${odd ? `; ${odd}` : ""}`;
  }
  if (i.failed) return i.fine?.length || i.only?.length ? "as it was agreed: what it says now couldn't be read" : "everyone it is filled in for: what it says couldn't be read";
  if (yesNo(i.dataType)) return i.fine?.includes(true) ? "whoever it says no of, or who has nothing in it" : `yes for ${sizeOf(i)}`;
  if (i.plain === "empty" && i.guess === "rest") return "empty";
  const many = i.different ? `${n(i.different)}${i.partly ? " or more" : ""} different values${i.partly ? ", not all read" : ""}` : "";
  if (!i.values) return `${many ? `${many}, ` : ""}filled in for ${sizeOf(i)}`;
  if (i.only) return `${many ? `${many}; ` : ""}left out: only ${shown(i.values.filter((v) => i.only!.includes(v.value)), gate)}${many ? "; the others aren't shown, and --values lists them" : ""}`;
  const fine = i.values.filter((v) => i.fine?.includes(v.value));
  const out = i.values.filter((v) => !fine.includes(v));
  if (i.guess === "rest" && !out.length) return `values ${shown(fine, gate)}`;
  if (many) return `${many}, filled in for ${sizeOf(i)}${out.length ? `, like ${shown(out, true)}` : ""}${fine.length ? `; fine: ${shown(fine, gate)}` : ""}; --values lists them`;
  return `left out: ${out.length ? shown(out, gate) : "any value from now on"}${fine.length ? `; fine: ${shown(fine, gate)}` : ""}`;
}
/** An id that names one item: people and companies can share one. */
const handle = (i: OptOutItem, among: readonly OptOutItem[]) => (among.filter((x) => x.id === i.id).length > 1 ? `${i.entityType}:${i.id}` : i.id);
const TYPED = /[;"]|\s(?:except|when)\s|\(leaves out [^()]*\)$/i;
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

/** The answer that says no more of the lists Greenware can't tell of: all but the big ones, which are named. */
const THE_REST = "without the rest";
const DOUBTS_NAMED = 10;
/** One that sounds like it, by how many that would be and what it asks. `compared`: as a yes is compared, without how many records the client has. */
function doubted(o: OptOuts, { item: i }: Open, gate = false, compared = false): string {
  const of = (count: number | null) => (count === null ? "not counted" : share(count, i.entityType, compared ? NO_TOTALS : o.totals));
  const suspects = (i.values ?? []).filter((v) => looks(v.value));
  const says = i.kind === "audience" ? `${of(i.count)}, ${whose(i.says ?? "")}` : yesNo(i.dataType) ? `yes for ${of(i.count)}` : suspects.length && !i.only?.length ? `${shown(suspects, gate)}${compared ? "" : `, of ${of(i.count)} it is filled in for`}` : i.only?.length ? shown((i.values ?? []).filter((v) => i.only!.includes(v.value)), gate) : `filled in for ${of(i.count)}${i.values?.length ? `, with ${shown(i.values, gate)}` : ""}`;
  return `${label(i, o.items)}: ${says}`;
}
/** The two blocks of what no plain yes answers, each list on a line of its own. */
function openLines(o: OptOuts, open: readonly Open[]): OptOutLine[] {
  const block = (key: string, head: string, those: readonly Open[], evidence: string): OptOutLine[] => (those.length ? [{ key, state: "proposed", evidence, says: [head, ...those.map((x, k) => `  ${doubted(o, x)}${k === those.length - 1 ? "." : ";"}`)].join("\n") }] : []);
  const doubts = open.filter((x) => !x.out);
  const large = doubts.filter((x) => x.big);
  return [
    ...block("never_contact.big", 'Over a tenth of them each, so a plain yes doesn\'t confirm these. Left out until you answer "also <name>" or "without <name>":', open.filter((x) => x.out), "a field or a filter says it, of many people"),
    ...block("never_contact.check", `Greenware can't tell whether these mean it. Nobody is left out for them until you say "also <name>", and a plain yes leaves them open. If none of them does: "${THE_REST}"${large.length ? `, and "without <name>" for ${list(large.map((x) => label(x.item, o.items)))}, over a tenth each` : ""}.`, doubts, "their names or values only sound like it"),
  ];
}
/** The one answer that says none of those means it, and confirms the big ones that do. Null when it would be too long to read. */
function noneOfThem(o: OptOuts, open: readonly Open[]): string | null {
  const doubts = open.filter((x) => !x.out);
  const named = [...open.filter((x) => x.out).map((x) => `also ${typed(x.item, o.items)}`), ...doubts.filter((x) => x.big).map((x) => `without ${typed(x.item, o.items)}`)];
  return open.length && named.length <= NEWS_NAMED ? [AS_SHOWN, ...(doubts.some((x) => !x.big) ? [THE_REST] : []), ...named].join("; ") : null;
}

/** What to say of fields whose values Clay never gives: reading them again changes nothing. */
const neverListed = (items: readonly OptOutItem[], among: readonly OptOutItem[]) => `${list(items.map((i) => label(i, among)))}; not left out. If ${items.length === 1 ? "it doesn't" : "none of them does"}, answer "${items.map((i) => `without ${typed(i, among)}`).join("; ")}"; if one does, save an audience in Clay for it`;

const things = (items: readonly OptOutItem[]) => {
  const [audiences, fields] = [items.filter((i) => i.kind === "audience").length, items.filter((i) => i.kind === "field").length];
  return [audiences && `${n(audiences)} saved audience${audiences === 1 ? "" : "s"}`, fields && `${n(fields)} field${fields === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
};
const others = (count: number) => `${n(count)} other list${count === 1 ? "" : "s"}`;

/** Words a list's name can add to its filter's own without saying more. */
const JOINS = new Set(["and", "or", "in", "the", "of", "with", "by", "from", "to", "plus"]);
/** Words that turn a name round, or point it one way: each repeats the filter only where the filter asks the same. */
const TURNS: ReadonlyArray<[RegExp, RegExp]> = [[/^(?:no|missing|only)$/, / is empty\b/], [/^(?:under|below)$/, / is (?:under|at most) /], [/^(?:over|above)$/, / is (?:over|at least) /]];
/** Whether a company list's name says nothing its filter doesn't: "Germany - under 200". */
const repeats = (i: OptOutItem): boolean => {
  const says = i.says ?? "";
  const said = new Set(spaced(says).split(" "));
  const words = spaced(i.name).split(" ");
  // A filter that asks who is not something, under a name that doesn't say so.
  if (/ (?:isn't|doesn't|is no, or)\b/.test(says)) return false;
  if (/ is empty\b/.test(says) && !words.some((w) => TURNS[0]![0].test(w))) return false;
  return words.every((w) => TURNS.find(([word]) => word.test(w))?.[1].test(says) ?? (said.has(w) || JOINS.has(w)));
};
/** The company lists that are only a cut by the same fields, folded into one count for each set of fields. */
function folded(items: readonly OptOutItem[]): { named: OptOutItem[]; folds: string } {
  const by = grouped(items, (i) => (i.entityType === "companies" && repeats(i) ? list([...new Set(Object.values(i.uses ?? {}))].sort().map(quoted)) : ""));
  const folds = [...by].filter(([fields, of]) => fields && of.length >= FOLDED).sort((a, b) => b[1].length - a[1].length);
  const inside = new Set(folds.flatMap(([, of]) => of));
  return { named: items.filter((i) => !inside.has(i)), folds: folds.length ? `${n(inside.size)} whose name only repeats their filter (${folds.map(([fields, of]) => `${n(of.length)} by ${fields}`).join(", ")}; --details names them)` : "" };
}

/** Whether the page shows every value of a field. */
const showsAll = (i: OptOutItem): boolean => !i.different && (i.values ?? []).length <= FEW_VALUES && (i.values ?? []).every((v) => String(v.value).length <= CUT);
const isDate = (i: OptOutItem) => i.plain === "date";
/** Whether it is a field of which the page leaves values unsaid. */
const hides = (i: OptOutItem): boolean => i.kind === "field" && !i.failed && !yesNo(i.dataType) && !isDate(i) && i.plain !== "own" && !showsAll(i);
/** A field that isn't left out, with every value it holds. */
const holds = (i: OptOutItem): string => (yesNo(i.dataType) ? (i.count ? `yes (${n(i.count)})` : "yes for nobody") : i.values?.length ? shown(i.values) : "empty");
const size = (i: OptOutItem) => i.different ?? i.values?.length ?? 0;
/** Why the page doesn't show a field's values: how each line starts that names such fields. */
const NOT_SHOWN = { many: "Not shown, too many values", long: `Not shown, a value of over ${CUT} characters` } as const;
const whyHidden = (i: OptOutItem): keyof typeof NOT_SHOWN => (size(i) > FEW_VALUES ? "many" : "long");
/** The field to list the values of first, for each of these lines by how it starts: the one with the fewest values. */
export const unshownFields = (o: OptOuts, entity: Entity): Array<[line: string, field: string]> => {
  const out = new Set(standing(o).outs.map((x) => itemKey(x.item)));
  const hidden = o.items.filter((i) => i.entityType === entity && hides(i) && !out.has(itemKey(i))).sort((a, b) => size(a) - size(b));
  return (["many", "long"] as const).flatMap((why): Array<[string, string]> => {
    const first = hidden.find((i) => whyHidden(i) === why);
    return first ? [[NOT_SHOWN[why], typed(first, o.items)]] : [];
  });
};
/** Every list and field of one kind of record that isn't left out: one line for each field with its values, then the rest by name. Each line ends as a sentence would, so it reads on one line too. */
function named(items: readonly OptOutItem[], among: readonly OptOutItem[], entity: Entity): string {
  const mine = items.filter((i) => i.entityType === entity);
  if (!mine.length) return "";
  const name = (i: OptOutItem) => `${quoted(i.name)}${unclear(i, among) ? ` [${handle(i, among)}]` : ""}`;
  const { named: lists, folds } = folded(mine.filter((i) => i.kind === "audience" && i.plain !== "own"));
  const own = mine.filter((i) => i.plain === "own");
  const fields = mine.filter((i) => i.kind === "field" && i.plain !== "own");
  const dates = fields.filter(isDate);
  const long = fields.filter(hides).sort((a, b) => size(a) - size(b));
  const whole = fields.filter((i) => !dates.includes(i) && !long.includes(i));
  return [
    `${entity === "people" ? "People" : "Companies"}, not left out unless you say so.`,
    ...(whole.length ? ["Fields, with every value:", ...whole.map((i, k) => `  ${name(i)}: ${holds(i)}${k === whole.length - 1 ? "." : ";"}`)] : []),
    ...(dates.length ? [`Dates: ${dates.map((i) => `${name(i)} (${n(i.count ?? 0)})`).join(", ")}.`] : []),
    ...(["many", "long"] as const).flatMap((why) => {
      const those = long.filter((i) => whyHidden(i) === why);
      return those.length ? [`${NOT_SHOWN[why]} (how many each has): ${those.map((i) => `${name(i)} ${n(size(i))}${i.partly ? " or more, not all read" : ""}`).join(", ")}. --values "<field>" lists them.`] : [];
    }),
    ...(lists.length || folds ? [`Lists: ${[lists.map(name).join(", "), folds].filter(Boolean).join(", and ")}.`] : []),
    ...(own.length ? [`Made by Greenware: ${own.map(name).join(", ")}.`] : []),
  ].join("\n");
}

/** With so few records a share says less than the two numbers do. */
const percent = (count: number, of: number) => (of < FEW_PEOPLE || !count ? "" : ` (${count / of < 0.01 ? "under 1" : Math.round((count / of) * 100)}%)`);
/** Where only the least and the most are known. */
const range = (entity: Entity, [least, most]: readonly [number, number], totals: OptOuts["totals"]) => `between ${n(least)} and ${n(most)}${totals[entity] === null ? "" : ` of ${n(totals[entity]!)}`} ${entity}`;
const share = (count: number, entity: Entity, totals: OptOuts["totals"]) => (totals[entity] === null || totals[entity]! < count ? `the ${records(count, entity)}` : `${n(count)} of ${records(totals[entity]!, entity)}${percent(count, totals[entity]!)}`);
const NO_TOTALS: OptOuts["totals"] = { people: null, companies: null };
/** How many people and companies that is, of how many. Nobody today is still whoever comes to be on them. */
function holding(entries: readonly AudienceMapEntry[], totals: OptOuts["totals"]): string {
  const of = entries.flatMap((e) => (neverKey(e.key) && e.cut && e.cut.count !== 0 ? [e.cut.count === null ? (e.cut.between ? range(e.entityType as Entity, e.cut.between, totals) : `the ${e.entityType} (couldn't be counted)`) : share(e.cut.count, e.entityType as Entity, totals)] : []));
  return of.length ? list(of) : "whoever is (nobody today)";
}
/** How many that is at the least. */
const leastOf = (cut: AudienceMapCut | null): number => cut?.count ?? cut?.between?.[0] ?? 0;
/** The kinds of record of which more than half are left out. */
export const overHalf = (o: OptOuts, entries: readonly AudienceMapEntry[]): Entity[] => entries.flatMap((e) => (neverKey(e.key) && leastOf(e.cut) > (o.totals[e.entityType as Entity] ?? Number.POSITIVE_INFINITY) / 2 ? [e.entityType as Entity] : []));
/** The answers that drop one list, for those another list doesn't still hold: each of them can be given as it is printed. */
const drops = (o: OptOuts, some: readonly Out[], outs: readonly Out[]): string[] => {
  const key = (x: Out) => `${x.item.entityType} ${filterKey(x.filter)}`;
  return [...new Set(some.filter((x) => !x.old && !x.item.failed && outs.some((y) => key(y) !== key(x)) && !outs.some((y) => y !== x && key(y) === key(x))).map((x) => `without ${typed(x.item, o.items)}`))].slice(0, 3);
};
/** The question that asks of it, naming what does that by itself. */
function halfAsk(o: OptOuts, entries: readonly AudienceMapEntry[], outs: readonly Out[]): { question: string; alone: Out[] } | null {
  const over = overHalf(o, entries).filter((t) => !o.settled?.most.includes(t));
  if (!over.length) return null;
  const alone = outs.filter(({ item: i }) => over.includes(i.entityType) && (leaves(i) ?? 0) > o.totals[i.entityType]! / 2);
  return { question: `That is more than half of the client's ${list(over)}${alone.length ? `, and ${list(alone.map(({ item: i }) => `${called(i)} alone leaves out ${n(leaves(i)!)}`))}` : ""}. Is that right, or are some of these no opt-out?`, alone };
}
/** Whether the page asks about more than half, which no plain yes answers. */
export const asksHalf = (o: OptOuts, entries: readonly AudienceMapEntry[]): boolean => halfAsk(o, entries, standing(o).outs) !== null;

/** What couldn't be read, by name. */
const lostOf = (o: OptOuts) => [...o.unread.map(listSays), ...o.items.filter((i) => i.failed && !i.unlisted && !letGo(o, i)).map((i) => label(i, o.items))];

/** Fields nobody will ever read the values of, until a person lets them go by name. */
const neverOf = (o: OptOuts) => o.items.filter((i) => i.unlisted && !letGo(o, i) && !o.settled?.items.some((s) => s.out && itemKey(s) === itemKey(i)));

/** What a yes to the page says of all it doesn't leave out, and of the values it doesn't show. Null when a yes settles nothing here. */
export function yesSays(o: OptOuts, entries: readonly AudienceMapEntry[]): string | null {
  const { outs, news, open } = standing(o);
  if (o.settled && !news.some((x) => !x.unread) && !asksHalf(o, entries)) return null;
  const out = new Map(outs.filter((x) => !x.old && !unreadable(o, x.item)).map((x) => [itemKey(x.item), x.item]));
  const read = o.items.filter((i) => !unreadable(o, i));
  const asked = new Set(open.map((x) => itemKey(x.item)));
  const no = read.filter((i) => !out.has(itemKey(i)) && !cutShort(i, false) && !asked.has(itemKey(i)));
  const hidden = read.map((i) => out.get(itemKey(i)) ?? i).filter(hides);
  const cut = read.map((i) => out.get(itemKey(i)) ?? i).filter((i) => cutShort(i, out.has(itemKey(i))));
  if (!no.length && !hidden.length) return null;
  const one = no.length === 1;
  return [
    no.length ? (out.size || o.settled ? `${asksHalf(o, entries) ? "Your answer" : "A yes"} also says that the other ${one ? "list or field isn't an opt-out" : `${n(no.length)} lists and fields aren't opt-outs`}.` : `Your answer also says that ${one ? "the one list or field here isn't an opt-out, unless you name it" : `whatever you don't name of these ${n(no.length)} lists and fields isn't an opt-out`}.`) : "",
    hidden.length ? `In ${hidden.length === 1 ? "1 field" : `${n(hidden.length)} fields`} you haven't seen every value; --values "<field>" lists them. Greenware found no other opt-out it recognises there, and it can miss one. Later values there are named only if it recognises them.` : "",
    cut.length ? `${list(cut.map((i) => quoted(i.name)))} ${cut.length === 1 ? "has" : "have"} more values than Clay gives, so no yes covers the rest.` : "",
  ].filter(Boolean).join(" ");
}
/** The fields Greenware can't tell of because it couldn't read them to their end: one line at a gate, which holds nothing. */
export function optOutNote(o: OptOuts): string | null {
  if (!o.settled) return null;
  const out = new Map(standing(o).outs.map((x) => [itemKey(x.item), x.item]));
  const cut = o.items.filter((i) => !unreadable(o, i) && cutShort(out.get(itemKey(i)) ?? i, out.has(itemKey(i))));
  return cut.length ? `Not all values of ${list(cut.map((i) => label(i, o.items)))} could be read, so Greenware can't say whether one of them is an opt-out` : null;
}

export interface OptOutLine {
  key: string;
  says: string;
  evidence: string;
  state: "confirmed" | "proposed" | "gap";
  /** `open`: nothing is recommended, so a plain yes doesn't answer it. */
  ask?: { question: string; options: string[]; open?: boolean };
}
/** What an answer about opt-outs doesn't rest on. */
const SOURCES = "Only Clay Audiences was read: Clay tables, deal fields and the unsubscribe list of the tool that sends weren't checked.";
/** The fields asked for today's values alone, for the page and for every gate. */
export function todayOnlySays(o: OptOuts): string[] {
  const names = [...new Set(standing(o).outs.filter((x) => !x.old && todayOnly(x.item)).map((x) => quoted(x.item.name)))];
  return names.length ? [`For ${list(names)} this leaves out only today's values. A value added later is contacted until the play is planned again.`] : [];
}
/** How Greenware asks for a dropdown's later values rests on how Clay takes a blank, which nobody has seen in live Clay. */
function blankSays(o: OptOuts): string {
  const names = [...new Set(standing(o).outs.filter((x) => !x.old && x.item.kind === "field" && byValue(x.item.dataType) && x.item.later).map((x) => quoted(x.item.name)))];
  return names.length ? `How Clay treats a record with nothing in ${list(names)} hasn't been checked in live Clay: if it counts that as a value, this leaves out too many people, not too few.` : "";
}
/** That somebody a person agreed to leave out no longer is, and what to do: before anything else on the page and at each gate. */
export const optOutLost = (o: OptOuts): string | null => standing(o).news.find((x) => x.lost)?.says ?? null;
/** That Clay couldn't be asked whether it still takes what was agreed. */
export const optOutUnchecked = (o: OptOuts): string | null => standing(o).news.find((x) => x.key === "unchecked")?.says ?? null;
/** The map's entries whose agreed filters Clay refuses, with each of those filters and the saved audience it was of. */
const refusedOf = (map: AudienceMap): Array<{ key: string; entityType: string; filter: unknown; id?: string }> => {
  const o = map.optOuts;
  if (!o) return [];
  const { broken } = standing(o);
  const opted = filtersOf(o).filter((x) => broken.has(x.key) || refuses(o.refused, x.entityType, x.filter)).map((x) => ({ key: x.entityType === "people" ? "never_contact" : "never_contact_companies", entityType: x.entityType, filter: x.filter, id: x.key.split(":").slice(2).join(":") }));
  return [...opted, ...map.entries.flatMap((e) => (e.lost?.parts ?? []).map(({ cut }) => ({ key: e.key, entityType: cut.entityType, filter: cut.filter, id: cut.source.kind === "audience" ? cut.source.id : cut.was })))];
};
/**
 * Whether a plan, or what was published, leaves people out by something that leaves nobody out now, whatever group it is of: a
 * filter Clay refuses, or a saved list that is gone and that no older filter stands in for. Then the groups that is, by their
 * keys, as far as the map still has them. Null when it doesn't.
 */
export function usesRefused(map: AudienceMap, applied: Applied): string[] | null {
  const refused = map.optOuts?.refused;
  const of = refusedOf(map);
  const no = (x: { entityType?: string; filter?: unknown }) => Boolean(x.entityType && x.filter && refuses(refused, x.entityType, x.filter));
  const used = [...applied.filters.filter(no), ...(applied.gone ?? []).filter((x) => no(x) || of.some((y) => y.id === x.id))];
  const parts = (y: (typeof of)[number]) => disjuncts(y.filter).filter((d) => refuses(refused, y.entityType, d)).map((d) => ({ entityType: y.entityType as Entity, all: cutKeys(d) }));
  const shared = (x: (typeof used)[number], y: (typeof of)[number]) => (x.id !== undefined && x.id === y.id) || (x.entityType === y.entityType && refuses(parts(y), y.entityType, x.filter));
  return used.length ? [...new Set(of.filter((y) => used.some((x) => shared(x, y))).map((y) => y.key))] : null;
}
const BRACKETS = "A number in brackets is how many people or companies that is.";

/** What a person reads: the whole list once, and after their answer only who is left out and what is new. `more` is what else to know of them. */
export function optOutLines(o: OptOuts, entries: readonly AudienceMapEntry[], more: string): OptOutLine[] {
  const title = ROLE_TITLES.never_contact;
  const { outs, news, open } = standing(o);
  const none = noneOfThem(o, open);
  const answers = [...(none ? [none] : []), ...open.filter((x) => !x.out).slice(0, 1).map((x) => `also ${typed(x.item, o.items)}`)];
  const whole = holding(entries, o.totals);
  const half = halfAsk(o, entries, outs);
  const everything = o.items.map((i) => `${called(i)} [${handle(i, o.items)}] (${i.failed ? `${i.failed}; ` : ""}${describe(i)})${i.values && i.values.length > FEW_VALUES ? `, all its values: ${i.values.map(valueSays).join(", ")}` : ""}`).join("; ");
  const at = (says: string) => [says, more, ...todayOnlySays(o), blankSays(o), ...(o.settled ? [] : [SOURCES, BRACKETS])].filter(Boolean).join(" ");
  const yes = yesSays(o, entries);
  const also: OptOutLine[] = yes ? [{ key: "never_contact.yes", state: "proposed", evidence: "a yes settles the whole list", says: yes }] : [];
  const unanswered = half ? { open: true } : {};
  const lost = lostOf(o);
  const never = neverOf(o);
  const unreadSays = [
    lost.length ? `Couldn't be read, so no answer settles ${lost.length === 1 ? "it" : "them"} yet: ${lost.join("; ")}. --refresh reads the map again.` : "",
    never.length ? `${NEVER_LISTED}, so nobody can tell whether one of these says it: ${neverListed(never, o.items)}.` : "",
  ].filter(Boolean).join(" ");
  const unread: OptOutLine[] = unreadSays ? [{ key: "never_contact.unread", state: "gap", evidence: o.items.filter((i) => i.failed && !letGo(o, i)).map((i) => `${called(i)}: ${i.failed}`).join("; ") || "Clay didn't give them", says: unreadSays }] : [];
  if (!o.settled) {
    // One that looks like it and can't be used is still one to look at.
    const cant = outs.length || open.length ? o.items.filter((i) => i.guess !== "rest" && !i.failed && holdsNobody(i)) : [];
    const plain = o.items.filter((i) => !i.failed && !cant.includes(i) && ![...outs, ...open].some((x) => itemKey(x.item) === itemKey(i)));
    const rest = (["people", "companies"] as const).flatMap((t): OptOutLine[] => {
      const says = named(plain, o.items, t);
      return says ? [{ key: `never_contact.${t}`, state: "proposed", evidence: "Greenware's guess is only that their names and values don't suggest it", says }] : [];
    });
    const first: OptOutLine = outs.length
      ? {
          key: "never_contact", state: "proposed", evidence: everything,
          says: at(`${title}: until you answer, Greenware leaves out ${whole}, because a field or a filter says so: ${lines(outs, outs, o.items)}.`),
          ask: { question: `${half ? half.question : "Is that everyone who said no?"} Look through the names under "not left out unless you say so" too. To change it: "without <name>", "also <name>", "also <field> except <value>, <value>".`, options: [AS_SHOWN, ...answers, ...drops(o, half?.alone ?? [], outs)], ...unanswered },
        }
      : { key: "never_contact", state: "gap", evidence: everything, says: at(`${title}: not settled, and nobody is left out. ${open.length ? 'Answer "also <name>" for each one that means it, or "none: <why nobody opted out>".' : plain.length ? 'Nothing on this list looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it.' : lost.length ? "Nothing that could say it was read." : "The client has no saved audience and no field that could say it."}`) };
    const empty: OptOutLine[] = cant.length ? [{ key: "never_contact.cant", state: "proposed", evidence: "their names or values suggest it", says: `Sounds like it, and can't be left out: ${cant.map((i) => `${label(i, o.items)} (${describe(i)})`).join("; ")}.` }] : [];
    return [first, ...openLines(o, open), ...empty, ...unread, ...rest, ...also];
  }
  const { by, at: when } = o.settled;
  const gone = (i: OptOutItem) => outs.some((x) => itemKey(x.item) === itemKey(i));
  const no = new Set(o.settled.items.filter((s) => !s.old && !s.out).map(itemKey));
  const refused = o.items.filter((i) => i.guess !== "rest" && !i.failed && !gone(i) && no.has(itemKey(i)));
  const quiet = unchanged(o);
  const lostSays = optOutLost(o);
  const told = news.filter((x) => !x.unread && !x.lost);
  const couldnt = news.find((x) => x.key === "unchecked")?.says ?? entries.find((e) => neverKey(e.key) && e.flag?.kind === "unread")?.flag!.says;
  return [
    {
      key: "never_contact", state: lostSays || told.length || half || open.length ? "proposed" : "confirmed", evidence: everything,
      says: at(`${title}: ${lostSays ? `${lostSays}. ` : ""}${couldnt ? `${capital(couldnt)}. ` : ""}${outs.length ? `Greenware leaves out ${whole} on any of these: ${lines(outs, outs, o.items)}.` : `Greenware leaves nobody out${o.settled.none ? ` (${by} said: ${o.settled.none})` : ""}.`}${told.length ? ` New or changed since ${by} answered on ${day(when)}: ${told.map((x) => capital(x.says)).join(". ")}.` : ""}`),
      ...(lostSays || told.length || half || open.length ? { ask: { question: half?.question ?? (lostSays || told.length ? "Is it still right?" : "Do the ones below mean it?"), options: [AS_SHOWN, ...answers, ...drops(o, [...(half?.alone ?? []), ...outs.filter((x) => x.fresh)], outs)], ...unanswered } } : {}),
    },
    ...openLines(o, open),
    ...unread,
    ...(optOutNote(o) ? [{ key: "never_contact.partly", state: "confirmed" as const, evidence: "Clay gives at most 24,999 values of a field", says: `${optOutNote(o)}.` }] : []),
    ...(quiet ? [{ key: "never_contact.rest", state: "confirmed" as const, evidence: o.items.filter((i) => !gone(i)).map((i) => called(i)).join(", ") || "none", says: `${others(quiet)}, settled by ${by} on ${day(when)}${refused.length ? `, among them ${list(refused.map((i) => `${called(i)} (${sizeOf(i)})`))}, which a person said isn't one` : ""}.` }] : []),
    ...also,
  ];
}
/** How many a person answered that aren't left out and haven't changed. */
const unchanged = (o: OptOuts): number => {
  const { outs, news, open } = standing(o);
  const told = new Set([...open.map((x) => itemKey(x.item)), ...news.flatMap((x) => [x.key, ...(x.fields ?? [])]), ...o.items.filter((i) => cutShort(i, false)).map(itemKey), ...outs.map((x) => itemKey(x.item))]);
  return o.settled!.items.filter((i) => !i.out && !told.has(itemKey(i))).length;
};

/**
 * What the gate of every play that sends says: that nobody has answered yet, or what is new since. Nothing new is no line.
 * `compared`: the same lines as a yes to them is compared. How many records the client has in all isn't in them, because a
 * record more or less there changes nobody who is left out.
 */
export function optOutWarnings(o: OptOuts, entries: readonly AudienceMapEntry[], compared = false): string[] {
  const totals = compared ? NO_TOTALS : o.totals;
  const { outs, news, open } = standing(o);
  const half = halfAsk(o, entries, outs);
  // What the news names isn't named twice.
  const still = open.filter((x) => !news.some((y) => y.key === itemKey(x.item)));
  const [doubts, large] = [still.filter((x) => !x.out), still.filter((x) => x.out)];
  const some = (xs: readonly Open[]) => `${xs.slice(0, DOUBTS_NAMED).map((x) => doubted(o, x, true, compared)).join("; ")}${xs.length > DOUBTS_NAMED ? `; and ${n(xs.length - DOUBTS_NAMED)} more on the map` : ""}`;
  const unsure = [
    ...(doubts.length ? [`Opt-outs: Greenware can't tell whether ${doubts.length === 1 ? "this one means" : `these ${n(doubts.length)} mean`} that somebody must not be contacted, and leaves nobody out for ${doubts.length === 1 ? "it" : "them"} until a person answers "also <name>" or "without <name>": ${some(doubts)}`] : []),
    ...(large.length ? [`Opt-outs: over a tenth of them each, left out and not confirmed by a person yet: ${some(large)}`] : []),
  ];
  // A list or another record that isn't named for it is on the page, and nothing a gate can ask about.
  const lost = [...lostOf(o), ...neverOf(o).filter((i) => i.guess !== "rest").map((i) => label(i, o.items))];
  if (!o.settled) {
    const many = outs.length === 1 ? "the one that says so" : `the ${n(outs.length)} that say so`;
    return [`Opt-outs aren't settled: nobody has said yet which of the client's ${things(o.items) || "saved audiences and fields"} say that somebody must not be contacted. ${outs.length ? `Until then Greenware leaves out ${holding(entries, totals)} on ${many}${half ? ", more than half" : ""}` : "Nobody is left out for it"}${lost.length ? `. Couldn't be read: ${lost.join("; ")}` : ""}`, ...unsure];
  }
  // Nobody can see whom they leave out, or whether a plan does.
  const blank = entries.filter((e) => neverKey(e.key) && e.cut && e.cut.count === null && !e.cut.between).map((e) => (e.entityType === "people" ? "people" : "companies"));
  const uncounted = blank.length ? [`Clay couldn't count the ${list(blank)} who opted out, so Greenware can't say how many a play has to leave out, and can't tell that a plan does; --refresh counts them again`] : [];
  const fewer = news.filter((x) => x.lost).map((x) => x.says);
  const other = news.filter((x) => !x.lost);
  if (!other.length && !half) return [...fewer, ...unsure, ...uncounted];
  const quiet = unchanged(o);
  // New, renamed and refiltered ones and fields with new values are never cut: only lists that grew.
  const rest = other.filter((x) => !x.first && !x.fields);
  const said = [...other.filter((x) => x.first), ...other.filter((x) => !x.first && x.fields), ...rest.slice(0, NEWS_NAMED)].map((x) => capital(x.short ?? x.says));
  return [...fewer, ...unsure, ...uncounted, `Opt-outs, since ${o.settled.by} settled them on ${day(o.settled.at)}: ${[...said, ...(rest.length > NEWS_NAMED ? [`And ${n(rest.length - NEWS_NAMED)} more that grew`] : []), ...(half ? [half.question] : entries.some((e) => neverKey(e.key) && e.cut && e.cut.count !== 0) ? [`In all ${holding(entries, totals)} are left out`] : [])].join(". ")}${half ? "" : "."}${quiet ? ` ${others(quiet)}, settled on ${day(o.settled.at)}` : ""}`];
}

/** What a yes settled, so nobody settles eighty lists without knowing it. Null when it settled none. */
export function settledSays(before: OptOuts | undefined, now: OptOuts | undefined, entries: readonly AudienceMapEntry[]): string | null {
  if (!now?.settled || now.settled.at === before?.settled?.at) return null;
  const read = now.settled.items.filter((i) => !i.old && !unreadable(now, i));
  const cut = read.filter((i) => cutShort(i, i.out));
  const items = read.filter((i) => i.out || !cut.includes(i));
  const out = items.filter((i) => i.out).length;
  const lost = lostOf(now);
  const { open } = standing(now);
  const no = items.length - out;
  const says = [out ? `${n(out)} leave${out === 1 ? "s" : ""} out ${holding(entries, now.totals)}` : "", no || !out ? `${n(no)} ${no === 1 ? "isn't an opt-out" : "aren't opt-outs"}` : ""].filter(Boolean);
  const letGoOf = now.items.filter((i) => letGo(now, i)).map((i) => label(i, now.items));
  return [
    `This also settled ${n(items.length)} opt-out ${items.length === 1 ? "list or field" : "lists and fields"}: ${says.join(", and ")}.`,
    open.length ? `Not settled, because a plain yes doesn't answer ${open.length === 1 ? "it" : "them"}: ${open.map((x) => label(x.item, now.items)).join("; ")}.` : "",
    cut.length ? `Not settled, because Clay gives no more of their values: the rest of ${list(cut.map((i) => quoted(i.name)))}.` : "",
    lost.length ? `Not settled, because Clay couldn't be read: ${lost.join("; ")}.` : "",
    neverOf(now).length ? `Not settled, because ${NEVER_LISTED}: ${neverOf(now).map((i) => label(i, now.items)).join("; ")}.` : "",
    letGoOf.length ? `Not left out, as you said, though Clay couldn't be read: ${letGoOf.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
}

/** What an answer adds that leaves out more than half, once a person was asked: how many that is. */
export const LEAVES = /\s*\(leaves out ([^()]*)\)$/i;
/** How many more than half an answer leaves out, when the page it answers didn't show that many. Null when it did. */
export function newlyHalf(o: OptOuts, before: readonly AudienceMapEntry[], after: readonly AudienceMapEntry[]): string | null {
  const of = (entries: readonly AudienceMapEntry[], t: Entity) => entries.find((e) => neverKey(e.key) && e.entityType === t)?.cut ?? null;
  const over = overHalf(o, after).filter((t) => leastOf(of(after, t)) > leastOf(of(before, t)) || !overHalf(o, before).includes(t));
  return over.length ? list(over.map((t) => { const cut = of(after, t); return cut?.count === null && cut.between ? range(t, cut.between, o.totals) : share(leastOf(cut), t, o.totals); })) : null;
}

// A person's answer --------------------------------------------------------------------------------------------------------------

const same = (value: Value, said: string) => (typeof value === "boolean" ? (value ? /^(?:yes|true)$/i : /^(?:no|false)$/i).test(said) : oneLine(String(value)) === said);

/**
 * One answer for the whole list: every item is saved as it was shown, with whether it is an opt-out and which of its values
 * aren't. What couldn't be read keeps the answer it had, or none. `whole` reads every value of a field that was too long to
 * list. Undefined when a bare yes has nothing to say yes to.
 */
export function settleOptOuts(o: OptOuts, answer: string | undefined, whole: (i: OptOutItem) => OptOutItem, bad: (why: string) => FactoryError, by: string, at: string, sameEmail: number | null | undefined): OptOuts | undefined {
  const { outs, news, open, broken } = standing(o);
  const sure = outs.filter((x) => x.old || !unreadable(o, x.item));
  if (answer === undefined && (o.settled ? !news.some((x) => !x.unread) : !sure.length)) return undefined;
  const items = new Map(o.items.map((i) => [itemKey(i), i]));
  /** Each one left out: which of its values are fine, or which alone count. */
  type Marks = Pick<OptOutItem, "fine" | "only">;
  let chosen = new Map<string, Marks>(sure.filter((x) => !x.old).map((x) => [itemKey(x.item), { fine: x.item.fine, only: x.item.only }]));
  let olds: OptOutAnswer[] = outs.filter((x) => x.old).map(({ item }) => ({ ...item, out: true, old: true }));
  const dropped: OptOutItem[] = [];
  let none: string | undefined;
  /** What Clay refuses now leaves nobody out, and any answer to the page that says so lets it go. */
  const lostNow = (o.settled?.items ?? []).filter((s) => s.out && broken.has(itemKey(s)));
  const said = (answer ?? AS_SHOWN).trim();
  /** What takes an answer of its own, and has it: by its name, or by one that says it of all the others. */
  const answered = new Set<string>();
  /** Let go by their names, though nobody can read them now. */
  const released = new Set<string>();
  const here = (name: string, letting = false): OptOutItem | null => {
    const all = [...items.values()];
    const found = olds.find((x) => x.id === name) ?? exactly(name, all.map((i) => ({ id: handle(i, all), name: i.name, i })), bad)?.i ?? null;
    if (found && !letting && !olds.some((x) => x === found) && unreadable(o, found)) throw bad(found.unlisted ? `${called(found)}: ${NEVER_LISTED}, so it can't be left out by itself; save an audience in Clay for who it says it of, or say "without ${typed(found, all)}" if it doesn't mean it` : `${called(found)} couldn't be read, so it can't be settled yet; read the map again with --refresh`);
    return found;
  };
  // Two values can read the same on a screen, and then both are meant.
  const valuesCalled = (i: OptOutItem, x: string): Value[] => {
    if (yesNo(i.dataType) && /^(?:yes|true|no|false)$/i.test(x)) return [/^(?:yes|true)$/i.test(x)];
    const known = (i.values ?? []).filter((v) => same(v.value, x));
    if (!known.length) throw bad(`${called(i)} has no value ${JSON.stringify(x)}; it has ${shown(i.values ?? []) || "none gw could read"}`);
    return known.map((v) => v.value);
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
    for (const x of open) answered.add(itemKey(x.item));
  } else {
    for (const typed of said.match(/(?:"[^"]*"|[^;])+/g) ?? [said]) {
      const clause = typed.trim();
      if (clause === AS_SHOWN) continue;
      if (clause.toLowerCase() === THE_REST && !here("the rest", true)) {
        for (const x of open) if (!x.out && !x.big) answered.add(itemKey(x.item));
        continue;
      }
      const m = /^(without|also|only)\s+(.+)$/i.exec(clause);
      if (!m) throw bad(`${JSON.stringify(clause)} isn't an answer here: say "without <name>", "also <name>" or "only <name>"`);
      const [how, what] = [m[1]!.toLowerCase(), m[2]!.trim()];
      const split = /^(.+?)\s+(except|when)\s+(.+)$/i.exec(what);
      if (how === "without" && lostNow.some((x) => x.id === what || oneLine(x.name) === what)) {
        released.add(itemKey(lostNow.find((x) => x.id === what || oneLine(x.name) === what)!));
        continue;
      }
      const full = here(what, how === "without");
      let i = full ?? (split && here(split[1]!));
      if (!i) throw bad(`${JSON.stringify(what)} isn't one of the saved audiences and fields here`);
      const key = itemKey(i);
      answered.add(key);
      if (how === "without" && unreadable(o, i) && !olds.some((x) => x === i)) {
        released.add(key);
        continue;
      }
      if (how === "without") {
        if (!chosen.has(key) && !olds.some((x) => x.id === i!.id)) {
          if (open.some((x) => itemKey(x.item) === key)) continue;
          throw bad(`${called(i)} isn't left out as it is`);
        }
        if (chosen.has(key)) dropped.push({ ...i, ...chosen.get(key) });
        chosen.delete(key);
        olds = olds.filter((x) => x.id !== i!.id);
        continue;
      }
      // Every value of a field nobody suspects is marked as fine until a person names the field.
      const cant = i.kind === "field" && i.plain === "many" ? null : holdsNobody({ ...i, fine: undefined });
      if (cant) throw bad(`${called(i)} can't be left out: ${cant}`);
      if (how === "only") {
        chosen = new Map();
        olds = olds.filter((x) => x.id === i!.id);
        for (const x of open) answered.add(itemKey(x.item));
      }
      if (olds.some((x) => x.id === i!.id)) continue;
      if (i.kind === "field" && i.plain === "many") items.set(key, (i = whole(i)));
      // Named on its own, a field counts whole, but for the values already marked as fine.
      const doubt = open.some((x) => !x.out && itemKey(x.item) === key);
      let marks: Marks = doubt ? { fine: i.fine, only: i.only } : { fine: yesNo(i.dataType) ? [false] : chosen.get(key)?.fine };
      if (!full && split) {
        if (i.kind === "audience") throw bad(`${called(i)} is a saved audience, so it has no values to choose from`);
        const values = [...split[3]!.matchAll(/\s*"([^"]*)"\s*|[^,]+/g)].flatMap((x) => valuesCalled(i!, oneLine(x[1] ?? x[0])));
        const rest = (i.values ?? []).map((v) => v.value).filter((v) => !values.includes(v));
        const long = (i.values?.length ?? 0) > KEPT_VALUES;
        marks = split[2]!.toLowerCase() === "except" ? { fine: values } : yesNo(i.dataType) ? { fine: [!values[0]] } : long ? { only: values } : { fine: rest };
        if (i.values && !yesNo(i.dataType) && marks.fine?.length === i.values.length) throw bad(`that marks every value of ${called(i)} as fine`);
      }
      // Clay counts a stored no and an empty field as one, so only a yes says it of somebody.
      if (yesNo(i.dataType) && marks.fine?.includes(true)) throw bad(`Clay counts a "no" in ${called(i)} and an empty one as the same, so leaving out its "no" would leave out everybody it isn't filled in for. Only a yes can say it: fill in a yes/no field in Clay whose yes means it, and name that`);
      chosen.set(key, marks);
    }
    if (!chosen.size && !olds.length && !released.size) throw bad('that leaves nobody out: say "none: <why there are none>" if that is right');
    for (const i of dropped) {
      const still = [...chosen.keys()].map((k) => items.get(k)!).find((x) => x.entityType === i.entityType && filterKey(marked(x)) === filterKey(filterOf(i)));
      if (still) throw bad(`${called(i)} is the same people as ${called(still)}, which would still leave them out: say "without" for both`);
    }
  }
  const was = new Map(o.settled?.items.filter((s) => !s.old).map((s) => [itemKey(s), s]));
  const left = new Set(open.map((x) => itemKey(x.item)).filter((key) => !answered.has(key)));
  const settled = [...items].flatMap(([key, { fine: _fine, only: _only, ...i }]): OptOutAnswer[] => {
    // Nobody can have settled what nobody could read.
    // A list or another record that isn't named for it, and one Clay can't be asked for any more, end with a yes to the page that says so.
    if (unreadable(o, i)) return released.has(key) || broken.has(key) || (i.unlisted && i.guess === "rest" && !was.get(key)?.out) ? [{ ...i, failed: i.failed ?? "its list couldn't be read", out: false }] : was.has(key) ? [{ ...was.get(key)!, ...(i.unlisted && was.get(key)!.out ? { unlisted: true } : {}) }] : [];
    // What a plain yes doesn't answer stands as it was.
    if (left.has(key)) return was.has(key) ? [was.get(key)!] : [];
    const { fine, only } = chosen.get(key) ?? {};
    const kept = i.values && i.values.length > KEPT_VALUES && !(byValue(i.dataType) && chosen.has(key)) ? { ...keptValues(i.values, true), values: i.values.filter((v) => looks(v.value) || fine?.includes(v.value) || only?.includes(v.value)) } : {};
    const before = was.get(key);
    // Seen whole on the page, or seen whole before with every value that came since.
    const saw = i.kind === "field" && (before && !blind(before) ? Boolean(before.shown) && !i.different && (i.values ?? []).filter((v) => !before.values?.some((x) => x.value === v.value)).length <= FEW_VALUES : showsAll(i));
    return [{ ...i, ...kept, ...(saw ? { shown: true } : {}), out: chosen.has(key), ...(fine?.length ? { fine } : {}), ...(only?.length ? { only } : {}) }];
  });
  const lost = [...o.unread.map(listKey), ...o.items.filter((i) => i.failed).map(itemKey)];
  return { ...o, settled: { by, at, ...(none ? { none } : {}), items: [...settled, ...olds], unread: lost, ...(left.size ? { asked: [...left] } : {}), most: o.settled?.most ?? [], ...(sameEmail === undefined ? {} : { sameEmail }) } };
}
