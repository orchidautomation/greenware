/**
 * The audience map as the file git takes keeps it (ORCHID-746, ORCHID-765): which field an opt-out asks about, how, and how
 * many values that is, and none of the values. What is hidden, and the mark in its place, are kept-filter.ts's own.
 */
import { hiddenIn, hideFilter } from "./kept-filter.ts";
import { hidePeople, holdsMarker, marker } from "./private-data.ts";
import type { AudienceMap, AudienceMapEntry, OptOutItem } from "./schemas.ts";

/** What an id, a type or a date says is no value of the client's, and the file must still parse. */
const STAYS = new Set(["id", "key", "kind", "entityType", "state", "guess", "plain", "dataType", "hash", "type", "operator", "combinationMode", "dataPath", "timeUnit", "audience", "at", "collectedAt", "countedAt", "by", "recipe", "entry", "who", "title", "side", "standard", "most", "keep"]);
/** A name says which list or field it is, so only an address in it is hidden. */
const NAMES = new Set(["name", "uses"]);
const ADDRESS = /[@.]/;
const never = (key: string) => key === "never_contact" || key === "never_contact_companies";
const isNode = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && typeof (x as { type?: unknown }).type === "string" && ("operator" in x || "items" in x || "condition" in x);

const isOptOut = (i: OptOutItem, out: ReadonlySet<string>) => i.guess !== "rest" || out.has(`${i.kind}:${i.id}`);
const fieldTexts = (i: OptOutItem): string[] => [...(i.values ?? []).map((v) => v.value), ...(i.fine ?? []), ...(i.only ?? [])].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

/** Every text that says who opted out, or that a filter of the map names somebody by. */
function hiddenTexts(map: AudienceMap): Set<string> {
  const texts = new Set<string>();
  const add = (xs: readonly string[]) => { for (const x of xs) if (x.trim().length > 1) texts.add(x); };
  const walk = (x: unknown, every: boolean): void => {
    if (typeof x !== "object" || x === null) return;
    if (isNode(x)) return add(hiddenIn(x, every));
    for (const v of Object.values(x)) walk(v, every);
  };
  for (const e of map.entries) walk(e, never(e.key));
  const o = map.optOuts;
  const out = new Set((o?.settled?.items ?? []).filter((s) => s.out).map((s) => `${s.kind}:${s.id}`));
  for (const i of [...(o?.items ?? []), ...(o?.settled?.items ?? [])]) {
    const every = isOptOut(i, out);
    walk(i.filter, every);
    if (every) add(fieldTexts(i));
  }
  walk(map.choices, false);
  return texts;
}

const escaped = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARK = marker("an opt-out value");
/** Takes those texts out of words: an address wherever it stands, and an ordinary word where it is quoted as a value. */
function without(texts: ReadonlySet<string>): { words: (text: string) => string; names: (text: string) => string } {
  const longest = [...texts].sort((a, b) => b.length - a.length);
  const any = (xs: string[]) => xs.map(escaped).join("|");
  const [addresses, ordinary] = [longest.filter((x) => ADDRESS.test(x)), longest.filter((x) => !ADDRESS.test(x))];
  const bare = addresses.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${any(addresses)})(?![\\p{L}\\p{N}])`, "giu") : null;
  // `"spring"`, and `\"spring\"` in a filter kept as text.
  const quoted = ordinary.length ? new RegExp(`(\\\\*["“])(?:${any(ordinary)})(?=\\\\*["”])`, "giu") : null;
  const names = (text: string) => hidePeople(bare ? text.replace(bare, MARK) : text);
  return { names, words: (text) => (texts.has(text) ? MARK : names(quoted ? text.replace(quoted, (_, open: string) => `${open}${MARK}`) : text)) };
}

/** Words about the map a gate shows whoever decides: no person's address or domain, and a field's new value as the word it is, or nobody could judge it. */
export function withoutAddresses(map: AudienceMap, lines: readonly string[]): string[] {
  const { names } = without(hiddenTexts(map));
  return lines.map(names);
}

/** Words written about a map, for a file git takes. */
export const hiddenWords = (map: AudienceMap, lines: readonly string[]): string[] => hiddenData(map, [...lines]);

/** The same for a record a play kept from before, whose texts can quote them anywhere. */
export function hiddenData<T>(map: AudienceMap, data: T): T {
  const { words } = without(hiddenTexts(map));
  const visit = (x: unknown): unknown => (typeof x === "string" ? words(x) : Array.isArray(x) ? x.map(visit) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, visit(v)])) : x);
  return visit(data) as T;
}

/** The map as git takes it. The same object when it names nobody. */
export function hiddenMap(map: AudienceMap, root: string): AudienceMap {
  const { words, names } = without(hiddenTexts(map));
  const visit = (x: unknown, key: string, every: boolean): unknown => {
    if (typeof x === "string") return STAYS.has(key) ? x : NAMES.has(key) ? names(x) : words(x);
    if (typeof x !== "object" || x === null) return x;
    if (isNode(x)) return hideFilter(x, root, every);
    if (Array.isArray(x)) return x.map((y) => visit(y, key, every));
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, visit(v, key === "uses" ? "uses" : k, every)]));
  };
  const o = map.optOuts;
  const out = new Set((o?.settled?.items ?? []).filter((s) => s.out).map((s) => `${s.kind}:${s.id}`));
  const item = <T extends OptOutItem>(i: T): T => visit(i, "item", isOptOut(i, out)) as T;
  const people = (xs: string[]) => (xs.length ? [marker(`${xs.length} ${xs.length === 1 ? "person" : "people"}`)] : xs);
  const shown: AudienceMap = {
    ...(visit({ ...map, entries: [], optOuts: undefined, examples: [] }, "map", false) as AudienceMap),
    entries: map.entries.map((e) => {
      const y = visit(e, "entry", never(e.key)) as AudienceMapEntry;
      return e.sameEmail ? { ...y, sameEmail: { ...e.sameEmail, names: people(e.sameEmail.names) } } : y;
    }),
    // A company shown because it opted out is one of them.
    examples: map.examples.map((x) => (never(x.entry) ? { ...x, name: marker("a company"), why: words(x.why) } : x)),
  };
  delete shown.optOuts;
  if (o) {
    const { items, settled, ...rest } = o;
    shown.optOuts = { ...(visit(rest, "optOuts", true) as typeof rest), items: items.map(item), ...(settled ? { settled: { ...(visit({ ...settled, items: [] }, "settled", true) as typeof settled), items: settled.items.map(item) } } : {}) };
  }
  return JSON.stringify(shown) === JSON.stringify(map) ? map : shown;
}

/**
 * A map from git whose values aren't on this machine. Nothing is asked of Clay by a mark, so whoever a hidden filter left
 * out is unknown here, and opt-outs aren't settled until somebody reads Clay again and answers.
 */
export function withoutHidden(map: AudienceMap, clientId: string, because = "the values that say it aren't on this machine, because git never takes them"): AudienceMap {
  const hidden = (x: unknown) => holdsMarker(JSON.stringify(x ?? null));
  const why = `${because}: run gw client audience map ${clientId} --refresh, then answer it again`;
  return {
    ...map,
    entries: map.entries.map((e): AudienceMapEntry => (e.cut && hidden([e.cut, e.parts, e.lost]) ? { key: e.key, title: e.title, entityType: e.entityType, state: "gap", cut: null, gap: why, notes: [] } : e)),
    ...(hidden(map.optOuts) ? { optOuts: undefined } : {}),
    ...(hidden(map.choices) ? { choices: undefined } : {}),
  };
}

