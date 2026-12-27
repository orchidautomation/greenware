/** Makes the stand-in for a saved audience's large filter (large-filter.ts says why), with who it holds in a few words. */
import { positive, sounds } from "./audience-opt-outs.ts";
import { asksOf, conjuncts, disjuncts, type FieldNames, filterKey, IDENTITY, inWords, isLarge, moving, PICKED, readFilter, saidIn, usesOf } from "./audience-roles.ts";
import { isSaved, type SavedFilter } from "./large-filter.ts";
import { spaced } from "./opt-out-words.ts";
import { oneLine } from "./reasons.ts";
import type { WorkspaceFacts } from "./schemas.ts";

const n = (v: number) => v.toLocaleString("en-US");
/** The most a filter is described with, and the most any one condition of it is. */
const SAID = 300;
const ONE = 120;
const PARTS = 4;
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
type Ask = ReturnType<typeof asksOf>[number];
const several = (k: number, what: string) => `${n(k)} ${what}${k === 1 ? "" : "s"}`;

/** Conditions on one field that ask the same of it, as one: `"Domain" is any of 1,250 values`. */
function onField(asks: Ask[], together: string): string {
  const [{ name, node }] = asks as [Ask, ...Ask[]];
  const values = asks.flatMap((x) => saidIn(x.node));
  const longest = values.reduce((k, v) => Math.max(k, v.length), 0);
  const of = `${several(values.length, "value")}${longest > ONE ? ` of up to ${several(longest, "character")}` : ""}`;
  const op = String(node.operator);
  const says: Record<string, string> = { Equal: values.length === 1 ? "is" : "is any of", ContainAny: "contains any of", Contain: values.length === 1 ? "contains" : `contains ${together === "or" ? "any" : "all"} of`, NotEqual: values.length === 1 ? "isn't" : "is none of", NotContain: values.length === 1 ? "doesn't contain" : "contains none of" };
  return `"${cut(oneLine(name).replace(/["`]/g, "'"), 60)}" ${says[op] ?? `is compared (${op}) with`} ${of}`;
}

/** What stands together or side by side, with the conditions that only differ in their value as one. */
function some(nodes: unknown[], together: "and" | "or", entity: string, names: FieldNames): string {
  const groups = new Map<string, { asks: Ask[]; node: unknown }>();
  for (const [i, node] of nodes.entries()) {
    const asks = asksOf(node, entity, names);
    const alone = asks.length === 1 && asks[0]!.node === (conjuncts(node)[0] ?? node);
    const key = alone ? `${asks[0]!.owner}.${asks[0]!.id} ${String(asks[0]!.node.operator)}` : `#${i}`;
    const had = groups.get(key);
    if (had) had.asks.push(...asks);
    else groups.set(key, { asks: [...asks], node });
  }
  const said = [...groups.values()].slice(0, PARTS).map(({ asks, node }) => {
    if (asks.length > 1 && asks.every((x) => x.id === asks[0]!.id && x.owner === asks[0]!.owner && x.node.operator === asks[0]!.node.operator)) return onField(asks, disjuncts(node).length > 1 || together === "or" ? "or" : "and");
    if (asks.length > 1) return `${several(asks.length, "condition")} on ${[...new Set(asks.map((x) => `"${cut(oneLine(x.name).replace(/["`]/g, "'"), 40)}"`))].slice(0, 3).join(", ")}`;
    const words = asks.length && (typeof [asks[0]!.node.value].flat()[0] === "string" || saidIn(asks[0]!.node).join("").length > ONE) ? onField(asks, together) : oneLine(inWords(node as Record<string, unknown>, entity, names));
    return cut(words, ONE);
  });
  return `${said.join(` ${together} `)}${groups.size > PARTS ? ` ${together} ${several(groups.size - PARTS, "more condition")}` : ""}`;
}

function inFewWords(filter: unknown, entity: string, names: FieldNames): string {
  const asks = asksOf(filter, entity, names);
  const either = disjuncts(filter);
  const picked = asks.length > 0 && asks.every((x) => ["Equal", "ContainAny"].includes(String(x.node.operator)) && x.id === asks[0]!.id && (IDENTITY.test(spaced(x.name)) || IDENTITY.test(spaced(x.id))));
  if (picked) return `${PICKED}${several(asks.reduce((k, x) => k + saidIn(x.node).length, 0), "record")} picked by hand`;
  return cut(either.length > 1 ? some(either, "or", entity, names) : some(conjuncts(filter), "and", entity, names), SAID);
}

const MADE = new WeakMap<object, SavedFilter>();
/** An audience's filter as the map holds it: itself, or what stands in for a large one. */
export function lean(filter: unknown, audience: string, entity: string, names: FieldNames): unknown {
  if (typeof filter !== "object" || filter === null || isSaved(filter) || !isLarge(filter)) return filter;
  const { role, basis, extras } = readFilter(filter, entity, names);
  const says = inFewWords(filter, entity, names);
  const had = MADE.get(filter);
  if (had && had.audience === audience && had.says === says && had.reading.role === role) return had;
  const made: SavedFilter = {
    type: "SavedFilter", audience, hash: filterKey(filter).slice("saved:".length), size: JSON.stringify(filter).length, conditions: asksOf(filter, entity, names).length, says,
    reading: { role, basis, extras: extras.length ? [cut(some(conjuncts(filter).filter((c) => readFilter(c, entity, names).role !== role), "and", entity, names), SAID)] : [] }, uses: usesOf(filter, entity, names),
    sure: positive(filter, entity, names), sounds: sounds(filter, entity, names), moving: moving(filter),
  };
  MADE.set(filter, made);
  return made;
}

/** The client's facts as the map works with them. The facts themselves are what is saved. */
export const leanFacts = (facts: WorkspaceFacts, names: FieldNames): WorkspaceFacts => ({
  ...facts,
  audiences: Object.fromEntries(Object.entries(facts.audiences).map(([entity, list]) => [entity, list.map((a) => { const filter = lean(a.filter, a.id, entity, names); return filter === a.filter ? a : { ...a, filter }; })])),
});
