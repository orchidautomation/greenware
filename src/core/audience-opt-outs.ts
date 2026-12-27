/**
 * Who must never be contacted (ORCHID-746). Words can't decide it: every saved audience and every field that could say it is
 * shown to a person once, one answer settles them all, and from then on only what is new or changed is named.
 *
 * Greenware's guess (opt-out-words.ts) orders that list and preselects from it. Until a person answers, what is preselected is
 * left out. Reading Clay is audience-map.ts's; everything here is rules.
 */
import { apart, exactly, noneWhy, quoted, type Reader, records, saysYes, together } from "./audience-exclusions.ts";
import { asksOf, conjuncts, covers, type FieldNames, filterKey, optOutField, optOutName, picks, PLAIN_NO, readFilter, ROLE_TITLES, saidIn, windowMismatch } from "./audience-roles.ts";
import type { FactoryError } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { saysOptOut } from "./opt-out-words.ts";
import { oneLine } from "./reasons.ts";
import type { AudienceMapCut, AudienceMapEntry, AudienceMapPart, OptOutAnswer, OptOutItem, OptOuts, OptOutValue, WorkspaceAudience } from "./schemas.ts";

type Entity = OptOutItem["entityType"];
type Value = OptOutValue["value"];

/** A text field with more different values than this is written by hand for each record: no list of them could be read. */
export const FEW_VALUES = 25;
const NAMED = 10;
const NEWS_NAMED = 12;

const n = (v: number) => v.toLocaleString("en-US");
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const day = (iso: string) => iso.slice(0, 10);
export const yesNo = (type: string | undefined): boolean => /^(?:boolean|checkbox)$/i.test(type ?? "");
const isNumber = (type: string | undefined) => /^(?:number|integer|currency|percent)/i.test(type ?? "");

const ROOTS = { companies: ["account_entity_field_values", "ACCOUNT"], people: ["contact_entity_field_values", "CONTACT"], deals: ["opportunity", "CUSTOM"] } as const;
export const leaf = (entity: keyof typeof ROOTS, id: string, operator: string, rest: Record<string, unknown> = {}) => ({ type: "BinOp", key: id, dataPath: [ROOTS[entity][0], "field", id], operator, ...rest, entityType: ROOTS[entity][1] });
export const all = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const any = (items: unknown[]) => (items.length === 1 ? all(items[0]) : { type: "GroupOp", combinationMode: "Or", items });

// What could say it -------------------------------------------------------------------------------------------------------

const looks = (value: Value) => typeof value === "string" && saysOptOut(value) !== null;

/** What an audience's name and filter suggest. */
export function audienceItem(a: WorkspaceAudience, entityType: Entity, names: FieldNames): OptOutItem {
  const asks = asksOf(a.filter, entityType, names);
  const about = (x: (typeof asks)[number]) => (names.concept(x.owner, x.id) === "do_not_contact" ? "yes" : optOutField(x.name));
  const fields = asks.filter((x) => picks(x.node)).map(about);
  const says = optOutName(a.name);
  // Named for it, and yet it picks who didn't: a person looks.
  const turned = asks.some((x) => about(x) && !picks(x.node)) && !fields.some(Boolean);
  const guess = conjuncts(a.filter).length && ((says === "yes" && !turned) || fields.includes("yes")) ? "out" : says || fields.some(Boolean) || asks.some((x) => picks(x.node) && saidIn(x.node).some(looks)) ? "check" : "rest";
  return {
    id: a.id, kind: "audience", entityType, name: oneLine(a.name), count: a.count ?? null, guess,
    ...(a.filter ? { filter: a.filter, says: readFilter(a.filter, entityType, names).says, uses: Object.fromEntries(asks.map((x) => [`${x.owner}.${x.id}`, oneLine(x.name)])) } : { failed: "its filter couldn't be read" }),
  };
}

/** What a field's name and its values suggest. A field a person mapped to "do not contact" is one, whatever it is called. */
export function fieldItem(x: { id: string; name: string; dataType: string }, entityType: Entity, read: { values?: OptOutValue[]; count: number | null; failed?: string }, mapped: boolean): OptOutItem {
  const says = mapped ? "yes" : optOutField(x.name);
  const values = read.values ?? [];
  const suspect = values.filter((v) => looks(v.value));
  // In a field that isn't named for it, only the values that look like it are suggested.
  const fine = yesNo(x.dataType) ? [false] : (says ? values.filter((v) => PLAIN_NO.test(String(v.value).trim())) : values.filter((v) => !suspect.includes(v))).map((v) => v.value);
  return { id: x.id, kind: "field", entityType, name: oneLine(x.name), dataType: x.dataType, ...read, guess: says === "yes" ? "out" : says || suspect.length ? "check" : "rest", ...(fine.length ? { fine } : {}) };
}

/** Whether nobody could be left out by it: it holds every record, or nobody knows whom. */
const holdsNobody = (i: OptOutItem): string | null => (i.kind === "field" ? null : !i.filter ? "its filter couldn't be read" : conjuncts(i.filter).length ? null : "its filter is empty, so it holds every record");

/** Everybody an item says it of. In a field that is every value but the ones marked as fine, so one nobody has used yet counts too. */
function filterOf(i: OptOutItem): unknown {
  const fine = i.fine ?? [];
  if (i.kind === "audience") return i.filter;
  if (yesNo(i.dataType)) return all(leaf(i.entityType, i.id, fine.includes(true) ? "False" : "True"));
  if (isNumber(i.dataType) && fine.length) {
    // Clay can't say "isn't 0" of a number, so it is everything on either side.
    const at = fine.map(Number).sort((a, b) => a - b);
    const over = (value: number) => leaf(i.entityType, i.id, "GreaterThan", { value });
    const under = (value: number) => leaf(i.entityType, i.id, "LessThan", { value });
    return any([under(at[0]!), ...at.slice(1).map((v, k) => all(over(at[k]!), under(v))), over(at.at(-1)!)]);
  }
  return all(leaf(i.entityType, i.id, "NotEmpty"), ...fine.map((value) => leaf(i.entityType, i.id, "NotEqual", { value })));
}
const only = (i: OptOutItem, values: OptOutValue[]) => any(values.map((v) => leaf(i.entityType, i.id, "Equal", { value: v.value })));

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
  item: OptOutItem;
  says: string;
}

const called = (i: OptOutItem) => `${i.kind === "field" ? "the field " : ""}${quoted(i.name)}${i.entityType === "companies" ? " (companies)" : ""}`;
const valueSays = (v: OptOutValue) => `${quoted(String(v.value))} (${n(v.count)})`;
const capital = (text: string) => text.replace(/^./u, (c) => c.toUpperCase());
const shown = (values: OptOutValue[], most: number) => {
  const by = [...values].sort((a, b) => b.count - a.count);
  return `${list(by.slice(0, most).map(valueSays))}${by.length > most ? `, and ${n(by.length - most)} more values (${n(by.slice(most).reduce((k, v) => k + v.count, 0))})` : ""}`;
};
/** Half as many again, or somebody on a list that was empty. */
const grew = (was: number | null, now: number | null, out: boolean) => was !== null && now !== null && ((!out && was === 0 && now > 0) || (now - was >= 5 && now >= was * 1.5));
const fell = (was: number | null, now: number | null) => was !== null && now !== null && now < was && (now === 0 || (was - now >= 5 && now < was * 0.8));

/** What is different about an item since a person answered, and the values it holds that they didn't see. */
function changes(was: OptOutAnswer, now: OptOutItem): { said: string[]; renamed: boolean; filter: boolean; grew: boolean; values: OptOutValue[] } {
  const said: string[] = [];
  const renamed = was.name !== now.name;
  if (renamed) said.push(`it is called ${quoted(now.name)} now`);
  const uses = Object.entries(now.uses ?? {}).filter(([id, name]) => was.uses?.[id] !== undefined && was.uses[id] !== name);
  for (const [id, name] of uses) said.push(`the field ${quoted(was.uses![id]!)} its filter asks about is called ${quoted(name)} now`);
  // Nothing in its name makes it one, so a person mapped it (fields.yaml).
  const mapped = now.kind === "field" && now.guess === "out" && was.guess !== "out" && optOutField(now.name) !== "yes";
  if (mapped && !was.out) said.push('it is mapped to "do not contact" now');
  const filter = now.kind === "audience" && Boolean(now.filter) && (!was.filter || filterKey(was.filter) !== filterKey(now.filter));
  if (filter) said.push(`its filter changed: it was ${was.says ?? "unreadable"}, and is ${now.says}`);
  // A yes in a field that says it in yes and no is what the person chose; in any other a new value is news.
  const values = now.kind === "field" && now.values && !(was.out && yesNo(now.dataType)) ? now.values.filter((v) => !was.values?.some((x) => x.value === v.value)) : [];
  if (values.length) said.push(yesNo(now.dataType) ? `it says yes for ${n(values[0]!.count)} now, and said it for nobody` : `${values.length === 1 ? "a new value" : `${n(values.length)} new values`}: ${shown(values, 3)}`);
  const sized = now.kind === "audience" || yesNo(now.dataType);
  const more = sized && !values.length && grew(was.count, now.count, was.out);
  if (more) said.push(`it grew from ${n(was.count!)} to ${n(now.count!)}`);
  if (was.out && !filter && sized && fell(was.count, now.count)) said.push(`it fell from ${n(was.count!)} to ${n(now.count!)}`);
  if (now.failed && !was.failed) said.push(`it couldn't be read just now (${now.failed})`);
  return { said, renamed: renamed || uses.length > 0 || mapped, filter, grew: more, values };
}

/** Whom the client leaves out now, and what a person has yet to see. */
export function standing(o: OptOuts): { outs: Out[]; news: News[] } {
  const usable = (i: OptOutItem) => holdsNobody(i) === null;
  if (!o.settled) return { outs: o.items.filter((i) => i.guess !== "rest" && usable(i)).map((item) => ({ item, filter: filterOf(item) })), news: [] };
  const outs: Out[] = [];
  const news: News[] = [];
  const was = new Map(o.settled.items.map((s) => [s.id, s]));
  for (const { out, old, ...s } of o.settled.items) {
    if (!out) continue;
    const now = o.items.find((i) => i.id === s.id);
    // Who a list held before it changed is an item of its own, with its own id to name it by.
    const before = (): Out => ({ item: old ? s : { ...s, id: `was-${sha256([s.id, filterKey(s.filter)]).slice(0, 8)}` }, filter: s.filter, old: true });
    if (old) outs.push(before());
    else if (s.kind === "field") {
      // The values the person marked, never the ones suggested today.
      const item = now && { ...now, fine: s.fine };
      if (item) outs.push({ item, filter: filterOf(item) });
      else news.push({ item: s, says: `${called(s)}: it is no longer in Clay, so nobody is left out by it` });
    } else if (!now || !usable(now)) {
      outs.push(before());
      news.push({ item: s, says: `${called(s)}: ${now ? holdsNobody(now) : "it is no longer in Clay"}; who it held (${sizeOf(s)}) stays left out` });
    } else {
      outs.push({ item: now, filter: now.filter });
      if (filterKey(now.filter) !== filterKey(s.filter)) outs.push(before());
    }
  }
  for (const now of o.items) {
    const s = was.get(now.id);
    const c = s && changes(s, now);
    if (c && !c.said.length) continue;
    const say = (how: string) => news.push({ item: now, says: `${called(s ?? now)}${c ? `: ${c.said.join("; ")}` : ` is new (${describe(now)})`}${how}` });
    if (s?.out) {
      if (usable(now)) say("; left out");
      continue;
    }
    // Everybody on it is left out already, so it lets nobody be contacted.
    if (now.kind === "audience" && usable(now) && covers(outs.filter((x) => !x.fresh && x.item.entityType === now.entityType).map((x) => x.filter), now.filter)) continue;
    const suspect = now.guess === "rest" || !usable(now) ? null : now.kind === "audience" || !c || c.renamed || c.grew ? filterOf(now) : c.values.some((v) => looks(v.value) || optOutField(now.name)) ? only(now, c.values) : null;
    if (suspect) outs.push({ item: now, filter: suspect, fresh: true });
    say(suspect ? "; left out until a person answers" : "; not left out");
  }
  return { outs, news };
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
        count: own ? item.count : reader.count(entityType, filter), countedAt: nowIso(),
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
    if (!kept.length) return o.settled ? { ...base, state: "confirmed", cut: null, none: o.settled.none ?? `nothing on the list says it of ${entityType === "people" ? "a person" : "a company"}` } : { ...base, state: "gap", cut: null, gap: "nobody has said yet which saved audiences and fields say it" };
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
    return `${sizeOf(i)}, ${holdsNobody(i) ? `can't be left out: ${holdsNobody(i)}` : `where ${i.says}`}${odd ? `; ${odd}` : ""}`;
  }
  if (yesNo(i.dataType)) return i.fine?.includes(true) ? "whoever it says no of" : `yes for ${sizeOf(i)}`;
  if (i.failed) return `everyone it is filled in for: its values couldn't be read`;
  if (!i.values) return `filled in for ${sizeOf(i)}`;
  const fine = i.values.filter((v) => i.fine?.includes(v.value));
  const out = i.values.filter((v) => !fine.includes(v));
  if (i.guess === "rest" && !out.length) return fine.length ? `values ${shown(fine, NAMED)}` : "empty";
  return `left out: ${out.length ? shown(out, NAMED) : "any value from now on"}${fine.length ? `; fine: ${shown(fine, NAMED)}` : ""}`;
}
const TYPED = /;|\s(?:except|when)\s/i;
/** What to type for an item: its name, or its id when the name is another's too or would read as something else. */
const typed = (i: OptOutItem, among: readonly OptOutItem[]) => (among.filter((x) => oneLine(x.name) === i.name).length > 1 || TYPED.test(i.name) || saysYes(i.name) || /^none\b/i.test(i.name) ? i.id : i.name);
const line = (i: OptOutItem, among: readonly OptOutItem[], old = false) => `${called(i)}${old || typed(i, among) === i.id ? ` [${i.id}]` : ""}${old ? " as it was when it was agreed" : ""} (${describe(i)})`;

const things = (items: readonly OptOutItem[]) => {
  const [audiences, fields] = [items.filter((i) => i.kind === "audience").length, items.filter((i) => i.kind === "field").length];
  return [audiences && `${n(audiences)} saved audience${audiences === 1 ? "" : "s"}`, fields && `${n(fields)} field${fields === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
};
const others = (count: number) => `${n(count)} other list${count === 1 ? "" : "s"}`;

/** The rest by name alone, on one line. */
function named(items: readonly OptOutItem[], all: readonly OptOutItem[]): string {
  return (["people", "companies"] as const)
    .flatMap((t) => (["audience", "field"] as const).map((kind) => ({ t, kind, of: items.filter((i) => i.entityType === t && i.kind === kind) })))
    .filter((x) => x.of.length)
    .map((x) => `${x.t === "people" ? "people" : "company"} ${x.kind === "audience" ? "audiences" : "fields"}: ${x.of.map((i) => `${quoted(i.name)}${typed(i, all) === i.id ? ` [${i.id}]` : ""}${i.failed ? " (couldn't be read)" : ""}`).join(", ")}`)
    .join("; ");
}
const PASSED: Record<OptOuts["passed"][number]["why"], (k: number) => string> = {
  // Whoever reads "nothing says it" has to know what nobody read.
  many: (k) => `${n(k)} field${k === 1 ? "" : "s"} with more than ${FEW_VALUES} different values`,
  empty: (k) => `${n(k)} empty text field${k === 1 ? "" : "s"}`,
  date: (k) => `${n(k)} date or number field${k === 1 ? "" : "s"}`,
  own: (k) => `${n(k)} that Greenware made`,
};
const passedSays = (o: OptOuts) => {
  const kinds = (Object.keys(PASSED) as Array<keyof typeof PASSED>).flatMap((why) => {
    const k = o.passed.filter((x) => x.why === why).length;
    return k ? [PASSED[why](k)] : [];
  });
  return kinds.length ? ` Not on this list: ${list(kinds)}.` : "";
};

/** How many people and companies that is. Nobody today is still whoever comes to be on them. */
function holding(entries: readonly AudienceMapEntry[]): string {
  const of = entries.flatMap((e) => (neverKey(e.key) && e.cut && e.cut.count !== 0 ? [e.cut.count === null ? `the ${e.entityType} (couldn't be counted)` : `the ${records(e.cut.count, e.entityType)}`] : []));
  return of.length ? list(of) : "whoever is (nobody today)";
}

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
  const whole = holding(entries);
  const everything = o.items.map((i) => `${called(i)} [${i.id}] (${describe(i)})${i.values && i.values.length > NAMED ? `, all its values: ${i.values.map(valueSays).join(", ")}` : ""}`).join("; ");
  const at = (says: string) => [says, more].filter(Boolean).join(" ");
  if (!o.settled) {
    const [out, check, rest] = (["out", "check", "rest"] as const).map((g) => o.items.filter((i) => i.guess === g)) as [OptOutItem[], OptOutItem[], OptOutItem[]];
    // With nobody left out there is one line, and nothing on it to say yes to.
    const plain = outs.length ? rest : o.items;
    const others = plain.length || o.passed.length ? `Not left out unless you say so: ${named(plain, o.items) || "nothing else"}.${passedSays(o)}` : "";
    const first: OptOutLine = outs.length
      ? {
          key: "never_contact", state: "proposed", evidence: everything,
          says: at(`${title}: until you answer, Greenware leaves out ${whole} on any of these. ${out.length ? `By name: ${out.map((i) => line(i, o.items)).join("; ")}.` : "None of them is named for it."}`),
          ask: { question: 'Is that everyone who said no? Look through the names below too. To change it: "without <name>", "also <name>", "also <field> except <value>, <value>".', options: [AS_SHOWN, ...check.filter((i) => !holdsNobody(i)).slice(0, 3).map((i) => `without ${typed(i, o.items)}`)] },
        }
      : { key: "never_contact", state: "gap", evidence: everything, says: at(`${title}: not settled, and nobody is left out. ${o.items.length ? `Nothing below looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it. ${others}` : "The client has no saved audience and no field that could say it."}`) };
    return [
      first,
      ...(check.length && outs.length ? [{ key: "never_contact.check", state: "proposed" as const, evidence: "their names or values suggest it", says: `Looks like it, please check (left out until you answer): ${check.map((i) => line(i, o.items)).join("; ")}.` }] : []),
      ...(others && outs.length ? [{ key: "never_contact.rest", state: "proposed" as const, evidence: "Greenware's guess is only that their names and values don't suggest it", says: others }] : []),
    ];
  }
  const { by, at: when } = o.settled;
  const refused = o.items.filter((i) => i.guess !== "rest" && !outs.some((x) => x.item.id === i.id));
  const quiet = unchanged(o);
  return [
    {
      key: "never_contact", state: news.length ? "proposed" : "confirmed", evidence: everything,
      says: at(`${title}: ${outs.length ? `Greenware leaves out ${whole} on any of these: ${outs.map((x) => line(x.item, o.items, x.old)).join("; ")}.` : `Greenware leaves nobody out${o.settled.none ? ` (${by} said: ${o.settled.none})` : ""}.`}${news.length ? ` New or changed since ${by} answered on ${day(when)}: ${news.map((x) => capital(x.says)).join(". ")}.` : ""}`),
      ...(news.length ? { ask: { question: "Is it still right?", options: [AS_SHOWN, ...outs.filter((x) => x.fresh).slice(0, 3).map((x) => `without ${typed(x.item, o.items)}`)] } } : {}),
    },
    ...(quiet ? [{ key: "never_contact.rest", state: "confirmed" as const, evidence: named(o.items.filter((i) => !outs.some((x) => x.item.id === i.id)), o.items) || "none", says: `${others(quiet)}, settled by ${by} on ${day(when)}${refused.length ? `, among them ${list(refused.map((i) => `${called(i)} (${sizeOf(i)})`))}, which a person said isn't one` : ""}.` }] : []),
  ];
}
/** How many a person answered that aren't left out and haven't changed. */
const unchanged = (o: OptOuts): number => {
  const { outs, news } = standing(o);
  return o.items.filter((i) => !news.some((x) => x.item.id === i.id) && !outs.some((x) => x.item.id === i.id)).length;
};

/** What the gate of every play that sends says: that nobody has answered yet, or what is new since. Nothing new is no line. */
export function optOutWarnings(o: OptOuts, entries: readonly AudienceMapEntry[]): string[] {
  const { outs, news } = standing(o);
  if (!o.settled) {
    return [`Opt-outs aren't settled: nobody has said yet which of the client's ${things(o.items) || "saved audiences and fields"} say that somebody must not be contacted. ${outs.length ? `Until then Greenware leaves out ${holding(entries)} on the ${outs.length === 1 ? "one that looks" : `${n(outs.length)} that look`} like it` : "Nobody is left out for it"}`];
  }
  if (!news.length) return [];
  const quiet = unchanged(o);
  return [`Opt-outs, since ${o.settled.by} settled them on ${day(o.settled.at)}: ${news.slice(0, NEWS_NAMED).map((x) => capital(x.says)).join(". ")}.${news.length > NEWS_NAMED ? ` And ${n(news.length - NEWS_NAMED)} more.` : ""}${quiet ? ` ${others(quiet)}, settled on ${day(o.settled.at)}` : ""}`];
}

// A person's answer --------------------------------------------------------------------------------------------------------------

const same = (value: Value, said: string) => (typeof value === "boolean" ? (value ? /^(?:yes|true)$/i : /^(?:no|false)$/i).test(said) : oneLine(String(value)) === said);

/**
 * One answer for the whole list: every item is saved as it was shown, with whether it is an opt-out and which of its values
 * aren't. `find` brings a field that was too long to list. Undefined when a bare yes has nothing to say yes to.
 */
export function settleOptOuts(o: OptOuts, answer: string | undefined, find: (said: string) => OptOutItem | null, bad: (why: string) => FactoryError, by: string, at: string, sameEmail: number | null | undefined): OptOuts | undefined {
  const { outs, news } = standing(o);
  if (answer === undefined && (o.settled ? !news.length : !outs.length)) return undefined;
  const items = [...o.items];
  /** Each one left out, by its id: which of its values are fine. */
  let chosen = new Map(outs.filter((x) => !x.old).map((x) => [x.item.id, x.item.fine]));
  let olds: OptOutAnswer[] = outs.filter((x) => x.old).map(({ item }) => ({ ...item, out: true, old: true }));
  let none: string | undefined;
  const said = (answer ?? AS_SHOWN).trim();
  const here = (name: string): OptOutItem | null => olds.find((x) => x.id === name) ?? exactly(name, items, bad);
  const pick = (name: string): OptOutItem | null => {
    const found = here(name) ?? find(name);
    if (found && !here(found.id)) items.push(found);
    return found;
  };
  const value = (i: OptOutItem, x: string): Value => {
    if (yesNo(i.dataType) && /^(?:yes|true|no|false)$/i.test(x)) return /^(?:yes|true)$/i.test(x);
    const known = (i.values ?? []).find((v) => same(v.value, x));
    if (!known) throw bad(`${called(i)} has no value ${JSON.stringify(x)}; it has ${shown(i.values ?? [], 20) || "none gw could read"}`);
    return known.value;
  };
  if (saysYes(said) || said === AS_SHOWN) {
    exactly(said, items, bad);
    if (!outs.length && !o.settled) throw bad("nothing here is left out yet, so there is nothing to say yes to");
    none = o.settled?.none;
  } else if (!exactly(said, items, bad) && /^none\b/i.test(said)) {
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
      const whole = here(what);
      const i = whole ?? (split && pick(split[1]!)) ?? pick(what);
      if (!i) throw bad(`${JSON.stringify(what)} isn't one of the saved audiences and fields here`);
      if (how === "without") {
        if (!chosen.delete(i.id) && !olds.some((x) => x.id === i.id)) throw bad(`${called(i)} isn't left out as it is`);
        olds = olds.filter((x) => x.id !== i.id);
        continue;
      }
      const cant = holdsNobody(i);
      if (cant) throw bad(`${called(i)} can't be left out: ${cant}`);
      if (how === "only") {
        chosen = new Map();
        olds = olds.filter((x) => x.id === i.id);
      }
      let fine: Value[] | undefined = yesNo(i.dataType) ? [false] : chosen.get(i.id);
      if (!whole && split) {
        if (i.kind === "audience") throw bad(`${called(i)} is a saved audience, so it has no values to choose from`);
        const marked = [...split[3]!.matchAll(/\s*"([^"]*)"\s*|[^,]+/g)].map((x) => value(i, oneLine(x[1] ?? x[0])));
        fine = split[2]!.toLowerCase() === "except" ? marked : yesNo(i.dataType) ? [!marked[0]] : (i.values ?? []).map((v) => v.value).filter((v) => !marked.includes(v));
        if (i.values && !yesNo(i.dataType) && fine.length === i.values.length) throw bad(`that marks every value of ${called(i)} as fine`);
      }
      if (!olds.some((x) => x.id === i.id)) chosen.set(i.id, fine);
    }
    if (!chosen.size && !olds.length) throw bad('that leaves nobody out: say "none: <why there are none>" if that is right');
  }
  const settled = items.map(({ fine: _suggested, ...i }): OptOutAnswer => ({ ...i, out: chosen.has(i.id), ...(chosen.get(i.id)?.length ? { fine: chosen.get(i.id) } : {}) }));
  return { ...o, items, settled: { by, at, ...(none ? { none } : {}), items: [...settled, ...olds], ...(sameEmail === undefined ? {} : { sameEmail }) } };
}
