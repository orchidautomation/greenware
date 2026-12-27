/**
 * Who a play leaves out (ORCHID-746): customers, open deals, people who must never be contacted, people contacted lately.
 * Each is everyone on any of several lists and fields, since somebody can opt out in more than one place. A person can let
 * one list back in by name, and sees how many that is. When in doubt somebody is left out: a wrong one costs a lead, a
 * missed one messages a person who said no.
 *
 * What counts Clay's records comes in as a `Reader`, so everything here is rules. The second half says which of these a
 * plan applies: Research, Plan and Gate A ask the same function.
 */
import { conjuncts, covers, disjuncts, exclusionOf, filterKey, holdsEverything, markOf, readFilter, refuses, ROLE_TITLES, type Role, wasSaid, whose, windowMismatch } from "./audience-roles.ts";
import { FactoryError } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { hideFilter } from "./kept-filter.ts";
import { namedBy, savedIn } from "./large-filter.ts";
import { isPlaceholder, oneLine } from "./reasons.ts";
import type { AudienceMap, AudienceMapCut, AudienceMapEntry, AudienceMapPart, AudienceMapUnsure, LeftIn, RefusedCut } from "./schemas.ts";

type Entity = AudienceMapCut["entityType"];

/** What Clay said of every filter that leaves somebody out, asked at once for all groups (audience-map.ts). */
export interface Takes {
  refused: readonly RefusedCut[] | undefined;
  /** The fields a filter asks about that are no longer in Clay, by the names they had. */
  missing(cut: AudienceMapCut): string[];
}
/** What a cut says of its size when Clay can't count all of it at once. `count`: what is known already. */
export const between = (reader: Reader, entity: Entity, filter: unknown, count: number | null | undefined): Pick<AudienceMapCut, "between"> => {
  const known = (count === undefined ? reader.count(entity, filter) : count) === null ? reader.between?.(entity, filter) : null;
  return known ? { between: known } : {};
};
const isRefused = (takes: Takes, c: AudienceMapCut): boolean => c.filter !== undefined && refuses(takes.refused, c.entityType, c.filter);

export interface Reader {
  /** How many records a filter holds now. Null when Clay couldn't say, which the reader reports itself. */
  count(entity: Entity, filter: unknown): number | null;
  /** Where that is null: at least and at most how many, when that much is known. */
  between?(entity: Entity, filter: unknown): [number, number] | null;
  /** Two of the records `cut` holds and `others` don't, by name. */
  like(entity: Entity, cut: AudienceMapCut, others: AudienceMapCut[]): string[];
}

const n = (v: number) => v.toLocaleString("en-US");
export const records = (k: number, entity: Entity) => `${n(k)} ${entity === "companies" ? (k === 1 ? "company" : "companies") : k === 1 ? "person" : "people"}`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const day = (iso: string) => iso.slice(0, 10);

/** A name from Clay, as text inside a sentence or a markdown file: one line, in quotes it can't close. */
export const quoted = (name: string): string => `"${oneLine(name).replace(/["`]/g, "'")}"`;

export const cutId = (c: AudienceMapCut): string => {
  const s = c.source;
  return s.kind === "audience" || s.kind === "table" ? s.id : s.kind === "lists" ? `lists:${s.names.join(",")}` : `filter:${c.entityType}:${filterKey(c.filter)}`;
};
const keyOf = (c: AudienceMapCut) => (c.filter === undefined ? cutId(c) : filterKey(c.filter));
const refusal = (c: AudienceMapCut, label: string, count = c.count) => ({ id: cutId(c), filter: keyOf(c), label, count });

// All of them together ------------------------------------------------------------------------------------------------

const anyOf = (filters: unknown[]) => {
  const items = [...new Map(filters.flatMap(disjuncts).map((d) => [filterKey(d), d])).values()];
  return items.length === 1 ? filters.find((x) => x !== undefined) : { type: "GroupOp", combinationMode: "Or", items };
};

/** Lists that add nothing by their own conditions: every condition of theirs is already one of the others'. */
export function apart(cuts: AudienceMapCut[]): { kept: AudienceMapCut[]; inside: AudienceMapCut[] } {
  const kept = [...cuts];
  const inside: AudienceMapCut[] = [];
  // One that holds several others goes first, then the narrowest, and a filter of Greenware's own before a saved audience that says the same.
  const order = [...cuts].reverse().sort((a, b) => disjuncts(b.filter).length - disjuncts(a.filter).length || conjuncts(b.filter).length - conjuncts(a.filter).length || Number(a.source.kind === "audience") - Number(b.source.kind === "audience"));
  for (const c of order) {
    const others = kept.filter((x) => x !== c);
    if (c.filter === undefined || !covers(others.map((x) => x.filter), c.filter)) continue;
    kept.splice(kept.indexOf(c), 1);
    inside.push(c);
  }
  return { kept, inside };
}

type Held = Pick<AudienceMapPart, "cut" | "new" | "doubt">;

/** An exclusion's cut and what each list adds to it. `saved` may already hold all of them together. */
export function together(reader: Reader, entity: Entity, parts: Held[], saved: AudienceMapCut[], like: boolean): { cut: AudienceMapCut; parts: AudienceMapPart[] } {
  const cuts = parts.map((p) => p.cut);
  if (cuts.length === 1) return { cut: cuts[0]!, parts: [{ ...parts[0]!, alone: cuts[0]!.count }] };
  const at = nowIso();
  if (cuts.some((c) => c.filter === undefined)) {
    // Saved lists and tables have no filter to count together, so somebody on two of them is counted twice.
    const names = cuts.flatMap((c) => (c.source.kind === "lists" ? c.source.names : []));
    const count = cuts.some((c) => c.count === null) ? null : cuts.reduce((k, c) => k + c.count!, 0);
    const says = `on any of these: ${list(cuts.map((c) => c.says))}`;
    return { cut: { ...cuts[0]!, ...(names.length ? { source: { kind: "lists" as const, names } } : {}), says, count, countedAt: at, why: cuts.map((c) => c.why).join("; ") }, parts: parts.map((p) => ({ ...p, alone: p.cut.count })) };
  }
  const filter = anyOf(cuts.map((c) => c.filter));
  const whole = saved.find((c) => !(c.source.kind === "audience" && markOf(c.source.name)) && c.filter !== undefined && covers([c.filter], filter) && covers([filter], c.filter));
  const count = whole?.count ?? reader.count(entity, filter);
  const weighed = parts.map((p): AudienceMapPart => {
    const others = cuts.filter((c) => c !== p.cut);
    const rest = p.cut.count === 0 || count === null ? null : reader.count(entity, anyOf(others.map((c) => c.filter)));
    const alone = p.cut.count === 0 ? 0 : count === null || rest === null ? null : Math.max(0, count - rest);
    const names = like && alone ? reader.like(entity, p.cut, others) : [];
    const { same: _was, ...own } = p as AudienceMapPart;
    return { ...own, alone, ...(names.length ? { like: names } : {}) };
  });
  // Two lists of the same records each add nobody beyond the other, so what both add is weighed together.
  for (const p of like && count !== null ? weighed : []) {
    if (p.alone !== 0 || !p.cut.count || p.same) continue;
    const group = weighed.filter((x) => x === p || (x.alone === 0 && x.cut.count === p.cut.count && reader.count(entity, anyOf([p.cut.filter, x.cut.filter])) === p.cut.count));
    const rest = cuts.filter((c) => !group.some((x) => x.cut === c));
    if (group.length < 2 || !rest.length) continue;
    const others = reader.count(entity, anyOf(rest.map((c) => c.filter)));
    if (others === null || others >= count!) continue;
    const names = reader.like(entity, p.cut, rest);
    for (const x of group) x.same = { ids: group.map((g) => cutId(g.cut)), alone: count! - others };
    if (names.length) p.like = names;
  }
  const cut: AudienceMapCut = whole ?? { source: { kind: "filter" }, entityType: entity, filter, says: `on any of these: ${list(cuts.map((c) => c.says))}`, count, countedAt: count === null ? null : at, ...between(reader, entity, filter, count), why: "everyone on any of these lists; no saved audience holds them all" };
  return { cut, parts: weighed };
}

// Proposing and keeping one --------------------------------------------------------------------------------------------

export interface Found {
  /** Every list and field that says it, however narrow. */
  cuts: AudienceMapCut[];
  /** Why one of them, by its id, may not mean it. */
  doubts: Record<string, string>;
  /** What gw can't read the meaning of. */
  unsure: AudienceMapUnsure[];
  notes: string[];
}

type Base = Pick<AudienceMapEntry, "key" | "title" | "entityType">;

/** What a list is called in a sentence that says it is lost. */
const nameOf = (c: AudienceMapCut) => (c.source.kind === "audience" ? quoted(c.source.name) : c.why.split(";")[0]!);
const isField = (c: AudienceMapCut) => c.source.kind === "filter" && !c.was && c.why.startsWith("the field ");
const whyRefused = (takes: Takes, c: AudienceMapCut): string => {
  const gone = takes.missing(c);
  if (gone.length && isField(c)) return "is no longer in Clay";
  return `is refused by Clay now${gone.length ? `, because the field${gone.length === 1 ? "" : "s"} ${list(gone)} it asks about ${gone.length === 1 ? "is" : "are"} no longer in Clay` : ""}`;
};
/** A list Clay refuses that nobody agreed to: named as one gw can't use. */
const unusable = (c: AudienceMapCut): AudienceMapUnsure => ({ id: cutId(c), filter: keyOf(c), label: labelOf(c), count: null, name: nameOf(c), says: `${nameOf(c)} (Clay refuses its filter now)` });
/** What was found without the lists Clay refuses. */
export function usable(found: Found, takes: Takes): Found {
  const no = found.cuts.filter((c) => isRefused(takes, c));
  return no.length ? { ...found, cuts: found.cuts.filter((c) => !no.includes(c)), unsure: [...no.map(unusable), ...found.unsure] } : found;
}

/** What the client's Clay says today, before anybody answered. `nothing` is why there would be no entry. */
export function proposeExclusion(reader: Reader, base: Base, found: Found, saved: AudienceMapCut[], required: boolean, nothing: string): AudienceMapEntry {
  const { kept, inside } = apart(found.cuts);
  const notes = [...inside.map((c) => `${labelOf(c)} adds nobody: its conditions are already in the others`), ...found.notes];
  const common = { ...base, notes, ...(found.unsure.length ? { unsure: found.unsure } : {}) };
  if (!kept.length) return { ...common, state: "gap", cut: null, gap: nothing };
  const { cut, parts } = together(reader, base.entityType, kept.map((c): Held => ({ cut: c, ...(found.doubts[cutId(c)] ? { doubt: found.doubts[cutId(c)] } : {}) })), saved, true);
  if (required && !cut.count) return { ...common, state: "gap", cut, parts, gap: cut.count === null ? "it couldn't be counted" : `${nothing}: ${nobodyOn(parts)}` };
  return { ...common, state: "proposed", cut, parts, base: { filter: cut.filter, count: cut.count, at: nowIso() } };
}
const nobodyOn = (parts: AudienceMapPart[]) => `nobody is on ${list(parts.map((p) => (p.cut.source.kind === "audience" ? quoted(p.cut.source.name) : `the list where ${p.cut.says}`)))}`;

const GONE = " is gone since it was agreed";
/** What Clay holds now under an audience's id. `null`: no longer there. Undefined: this read can't say. */
export type Now = (id: string) => AudienceMapCut | null | undefined;

/**
 * A person's answer against today's Clay. The lists they agreed on stay as they agreed on them: a list that was deleted or
 * emptied is still left out by its old filter, and one whose filter changed is left out both ways. One whose filter Clay
 * refuses leaves nobody out, and stands in `lost` until a person answers or Clay takes it again. What is new is left out too,
 * and asked about.
 */
export function keepExclusion(reader: Reader, prior: AudienceMapEntry, found: AudienceMapEntry, now: Now, saved: AudienceMapCut[], takes: Takes): AudienceMapEntry {
  const { fresh, dropped, grew } = letBackIn(reader, prior, found, takes);
  const kept = keptAs(reader, prior, fresh, grew, now, saved, takes);
  const mine = dropped.filter((d) => !kept.parts?.some((p) => cutId(p.cut) === d.id));
  return { ...kept, dropped: mine.length ? mine : undefined };
}

/**
 * What a person let back in, counted again: one that would let in more people than they were told is asked about again, as a
 * new list is. `fresh` is what was found without the ones that stand.
 */
function letBackIn(reader: Reader, prior: AudienceMapEntry, found: AudienceMapEntry, takes: Takes): { fresh: AudienceMapEntry; dropped: NonNullable<AudienceMapEntry["dropped"]>; grew: Map<string, string> } {
  const grew = new Map<string, string>();
  const dropped: NonNullable<AudienceMapEntry["dropped"]> = [];
  const gone = new Set<string>();
  const left = (prior.parts ?? []).filter((p) => !p.new && !isRefused(takes, p.cut)).map((p) => p.cut);
  const filters = left.every((c) => c.filter !== undefined) ? left.map((c) => c.filter) : [];
  let base: number | null | undefined;
  const alone = (c: AudienceMapCut): number | null => {
    if (!filters.length || c.filter === undefined || !c.count) return c.count;
    base ??= reader.count(c.entityType, anyOf(filters));
    const all = reader.count(c.entityType, anyOf([...filters, c.filter]));
    return base === null || all === null ? null : Math.max(0, all - base);
  };
  for (const d of prior.dropped ?? []) {
    const part = found.parts?.find((p) => cutId(p.cut) === d.id && keyOf(p.cut) === d.filter);
    const unsure = found.unsure?.find((u) => u.id === d.id && u.filter === d.filter);
    const count = part ? alone(part.cut) : unsure ? unsure.count : d.count;
    if (count !== null && (d.count === null || count > d.count)) {
      const why = `${d.count === null ? "it couldn't be counted" : `it was ${n(d.count)}`} when a person let these back in, and is ${n(count)} now`;
      if (part) grew.set(d.id, why);
      if (part || unsure) continue;
    }
    // Its filter changed since: it is another list now, and is told as one.
    if (!part && !unsure && (found.parts?.some((p) => cutId(p.cut) === d.id) || found.unsure?.some((u) => u.id === d.id))) continue;
    gone.add(d.id);
    dropped.push({ ...d, now: count === d.count ? undefined : count });
  }
  const unsure = found.unsure?.filter((u) => !gone.has(u.id));
  return { fresh: { ...found, unsure: unsure?.length ? unsure : undefined }, dropped, grew };
}

/** Whether a person said yes to lists here, of which some still work or all are lost. */
export const isAgreed = (e: AudienceMapEntry): boolean => e.state === "confirmed" && Boolean(e.parts?.length || e.lost);

function keptAs(reader: Reader, prior: AudienceMapEntry, fresh: AudienceMapEntry, grew: Map<string, string>, now: Now, saved: AudienceMapCut[], takes: Takes): AudienceMapEntry {
  // They saw these lists and still said none. Anything new on them, or a new list, ends that.
  const seen = (c: AudienceMapCut) => prior.rejected?.some((r) => r.id === cutId(c) && r.filter === keyOf(c) && r.count !== null && c.count !== null && c.count <= r.count);
  const back = (c: AudienceMapCut) => !grew.has(cutId(c)) && prior.dropped?.some((d) => d.id === cutId(c) && d.filter === keyOf(c));
  const some = Boolean(fresh.cut && fresh.parts?.some((p) => p.cut.count !== 0 && !seen(p.cut) && !back(p.cut)));
  const none = prior.none ? { why: prior.none, by: prior.by ?? "a person", at: prior.at ?? nowIso() } : prior.saidNone;
  if (none) {
    if (!some) return { ...fresh, state: "confirmed", cut: null, parts: undefined, gap: undefined, base: undefined, ask: undefined, saidNone: undefined, rejected: prior.rejected, none: none.why, by: none.by, at: none.at };
    return { ...fresh, state: "proposed", ask: undefined, rejected: prior.rejected, saidNone: none, flag: { kind: "new", says: `${none.by} said on ${day(none.at)} that there are none (${none.why}), and now there are`, at: nowIso() } };
  }
  if (prior.rejected?.length && prior.state !== "confirmed") {
    const known = (c: AudienceMapCut) => prior.rejected!.some((r) => r.id === cutId(c) && r.filter === keyOf(c));
    const offered = fresh.parts?.map((p) => p.cut) ?? (fresh.ask?.options ?? []).flatMap((o) => (o.cut ? [o.cut] : []));
    return offered.every(known) ? notKnown(fresh, prior.rejected, prior.by, prior.at) : { ...fresh, rejected: prior.rejected };
  }
  if (!isAgreed(prior)) return fresh;

  const next: Held[] = [];
  const lost: NonNullable<AudienceMapEntry["lost"]>["parts"] = [];
  const unsure = [...(fresh.unsure ?? [])];
  const said: string[] = [];
  const old = (c: AudienceMapCut, name: string, since: string): AudienceMapCut => ({ ...c, source: { kind: "filter" }, was: cutId(c), count: reader.count(c.entityType, c.filter), countedAt: nowIso(), why: `who ${name} held when it was agreed; ${since}` });
  for (const p of [...(prior.parts ?? []), ...(prior.lost?.parts ?? []).map(({ cut }): Held => ({ cut }))]) {
    const c = p.cut;
    if (isRefused(takes, c)) {
      if (!p.new) lost.push({ cut: c, why: whyRefused(takes, c) });
      // What a saved audience asks now can be something else, which Clay may take.
      const live = c.source.kind === "audience" ? now(cutId(c)) : null;
      if (!live || holdsEverything(live.filter) || filterKey(live.filter) === filterKey(c.filter)) continue;
      if (isRefused(takes, live)) unsure.push(unusable(live));
      else next.push({ cut: live, new: `its filter changed${wasSaid(c.says, live.says)}` });
    } else if (c.source.kind === "filter") {
      next.push({ ...p, cut: { ...c, count: reader.count(c.entityType, c.filter), countedAt: nowIso() } });
    } else keep(p, now(cutId(c)));
  }
  // A list that was agreed to and asks something else since stays named while Clay refuses that, and is a question once Clay takes it.
  for (const { cut: c } of [...next, ...lost]) {
    const live = c.was && !next.some((x) => cutId(x.cut) === c.was) && !prior.dropped?.some((d) => d.id === c.was) ? now(c.was) : null;
    if (!live || holdsEverything(live.filter) || filterKey(live.filter) === filterKey(c.filter)) continue;
    if (isRefused(takes, live)) unsure.push(unusable(live));
    else next.push({ cut: live, new: `its filter changed${wasSaid(c.says, live.says)}` });
  }
  function keep(p: Held, live: AudienceMapCut | null | undefined): void {
    const c = p.cut;
    if (live === undefined) next.push(p);
    else if (c.source.kind !== "audience") {
      if (live) next.push({ ...p, cut: live });
      else said.push(`the saved list ${labelOf(c)}${GONE}`);
    } else if (live === null || holdsEverything(live.filter)) {
      if (!p.new) next.push({ cut: old(c, quoted(c.source.name), live ? "its filter is empty now" : "it is no longer in Clay") });
    } else {
      const was = c.source.name;
      const name = live.source.kind === "audience" ? live.source.name : was;
      const marked = name !== was && markOf(name) ? `it was called ${quoted(was)} when it was agreed` : undefined;
      const changed = filterKey(live.filter) !== filterKey(c.filter) ? `its filter changed${wasSaid(c.says, live.says)}` : undefined;
      if (changed && !p.new) next.push({ cut: old(c, quoted(was), "its filter changed since") });
      if (isRefused(takes, live)) unsure.push(unusable(live));
      else next.push({ cut: live, ...(p.doubt ? { doubt: p.doubt } : {}), ...(p.new || changed || marked ? { new: changed ?? marked ?? p.new } : {}) });
    }
  }
  const have = (c: AudienceMapCut) => next.some((x) => cutId(x.cut) === cutId(c));
  const agreed = next.filter((x) => !x.new).map((x) => x.cut);
  for (const { cut, doubt } of fresh.parts ?? []) {
    if (have(cut) || back(cut) || (cut.filter !== undefined && covers(agreed.map((c) => c.filter), cut.filter))) continue;
    next.push({ cut, ...(doubt ? { doubt } : {}), new: grew.get(cutId(cut)) ?? (prior.at ? `it wasn't there on ${day(prior.at)}` : "it wasn't there before") });
  }
  const { flag: _flag, gap: _gap, unsure: _unsure, ask: _ask, dropped: _dropped, lost: _lost, ...rest } = prior;
  // One a person agreed to is named as lost, not as one nobody can read.
  const unread = [...new Map(unsure.filter((u) => !lost.some((x) => cutId(x.cut) === u.id && keyOf(x.cut) === u.filter)).map((u) => [u.id, u])).values()];
  const beside = {
    notes: [...prior.notes.filter((x) => x.endsWith(GONE)), ...said, ...fresh.notes],
    ...(unread.length ? { unsure: unread } : {}),
    ...(lost.length ? { lost: { had: prior.lost?.had ?? prior.cut?.count ?? prior.base?.count ?? null, parts: lost } } : {}),
  };
  if (!next.length) return lost.length ? { ...rest, ...beside, cut: null, parts: undefined } : { ...fresh, state: "gap", cut: null, parts: undefined, gap: said.join("; ") || "nothing it rested on is left" };
  const settled = settledParts(next);
  const { cut, parts } = together(reader, prior.entityType, settled, saved, false);
  const before = prior.base?.count ?? null;
  const asks = parts.filter((p) => p.new);
  const at = nowIso();
  // More people on a list they agreed on is no question. Far fewer is one: somebody could be contacted again.
  const fell = !lost.length && before !== null && cut.count !== null && cut.count < before && (before - cut.count) / before > 0.2;
  const flag = asks.length
    ? { kind: "new" as const, says: list(asks.map((p) => `${labelOf(p.cut)} ${grew.has(cutId(p.cut)) ? "is more people than was agreed" : "is new here"} (${p.new})`)), at }
    : fell
      ? { kind: "count" as const, says: `it held ${n(before)} on ${day(prior.base!.at)} and holds ${n(cut.count!)} now`, count: cut.count, at }
      : undefined;
  return { ...rest, ...beside, cut, parts, ...(flag ? { flag } : {}) };
}

/** Without a filter kept from before that a list here still says. */
function settledParts(parts: Held[]): Held[] {
  const seen = new Map<string, Held>();
  for (const p of parts) {
    const had = seen.get(keyOf(p.cut));
    if (!had) seen.set(keyOf(p.cut), p);
    // Two ways to say the same people: the saved audience is the one to keep, and nobody is asked about it twice.
    else if (had.cut.source.kind === "filter" || (had.new && !p.new)) seen.set(keyOf(p.cut), { ...(had.doubt && p.doubt ? { doubt: had.doubt } : {}), cut: p.cut.source.kind === "filter" ? had.cut : p.cut, ...(had.new && p.new ? { new: had.new } : {}) });
  }
  return [...seen.values()];
}

const notKnown = (e: AudienceMapEntry, rejected: AudienceMapEntry["rejected"], by?: string, at?: string): AudienceMapEntry => ({ ...e, state: "gap", cut: null, parts: undefined, base: undefined, flag: undefined, ask: undefined, none: undefined, saidNone: undefined, gap: "a person said none of the lists found is right", rejected, by, at });
export { notKnown };

// Saying it --------------------------------------------------------------------------------------------------------------

export const EVERYONE = "everyone on any of these";
export const LEAVE_OUT = "leave them out";
export const NONE = "none of these";
/** The answer to a page that says something changed. */
export const AS_SHOWN = "right as shown";

/** What a list is called where it stands beside others: its name and id, or its condition. */
export const labelOf = (c: AudienceMapCut): string => (c.source.kind === "audience" || c.source.kind === "table" ? `${quoted(c.source.name)} (${c.source.id})` : c.source.kind === "lists" ? list(c.source.names) : c.says);
const plain = (says: string) => says.replaceAll('"', "");
/** Whether words stand for one list in an answer: a ";" would end it, and these endings mean something else. */
const typable = (words: string) => !words.includes(";") && !/\(lets [\d,]+ back in\)/i.test(words);
/** The same, for a person to type back: the bare name when only one is called that, else what always names it. */
const short = (p: AudienceMapPart, parts: AudienceMapPart[]): string => {
  const s = p.cut.source;
  if (s.kind !== "audience") return typable(labelOf(p.cut)) ? plain(labelOf(p.cut)) : codeName(p.cut);
  return typable(s.name) && parts.filter((x) => x.cut.source.kind === "audience" && x.cut.source.name === s.name).length === 1 ? oneLine(s.name) : s.id;
};
/** A name for a list whose own words can't be typed back. */
const codeName = (c: AudienceMapCut) => (c.source.kind === "table" ? c.source.id : `list-${sha256([cutId(c)]).slice(0, 8)}`);
const without = (p: AudienceMapPart, parts: AudienceMapPart[]) => {
  const out = p.same ? parts.filter((x) => p.same!.ids.includes(cutId(x.cut))) : [p];
  const back = p.same?.alone ?? p.alone;
  return `${out.map((x) => `without ${short(x, parts)}`).join("; ")}${back === null ? "" : ` (lets ${n(back)} back in)`}`;
};

export function partSays(p: AudienceMapPart): string {
  const c = p.cut;
  const size = c.count === null ? (c.between ? `between ${n(c.between[0])} and ${n(c.between[1])}` : "not counted") : n(c.count);
  if (c.source.kind !== "audience") return `${c.says} (${size})`;
  const odd = windowMismatch(c.source.name, c.filter);
  return `${quoted(c.source.name)} (${size}, ${whose(c.says)}${odd ? `; ${odd}` : ""})`;
}

const letGo = (e: AudienceMapEntry) => (e.lost?.parts ?? []).map(({ cut }) => `without ${short({ cut, alone: null }, everyPart(e))}`);
const everyPart = (e: AudienceMapEntry): AudienceMapPart[] => [...(e.parts ?? []), ...(e.lost?.parts ?? []).map(({ cut }) => ({ cut, alone: null }))];
/** Whom a person agreed to leave out and is no longer, because Clay refuses the filter, and what to answer. Null when nobody. */
export function exclusionLost(e: AudienceMapEntry): string | null {
  if (!e.lost) return null;
  const left = e.cut ? e.cut.count : 0;
  const by = e.lost.had === null || left === null ? 0 : e.lost.had - left;
  const who = by > 0 ? `${records(by, e.entityType)} you agreed to leave out no longer ${by === 1 ? "is" : "are"}` : "Part of what you agreed to leave out no longer works";
  return `${who}: ${e.lost.parts.map(({ cut, why }) => `${nameOf(cut)} (${cut.count === null ? "not counted" : records(cut.count, cut.entityType)}) ${why}, so it leaves nobody out`).join("; ")}. To keep leaving them out, save an audience in Clay that holds them and answer "also <its name>". Accept the map again, or answer "${letGo(e).join("; ")}", only if letting them go is right`;
}

/** Who is left out, and by which lists. `verb` is how sure that is: "will leave out". */
export function exclusionSays(e: AudienceMapEntry, verb: string): string {
  const gone = exclusionLost(e);
  if (!e.cut) return [`${e.title}: ${gone}. Until then Greenware leaves nobody out for it.`, ...asides(e)].join(" ");
  const c = e.cut;
  const parts = e.parts ?? [];
  const seen = parts.filter((p) => p.cut.count !== 0);
  const who = c.count === null ? (c.between ? `between ${n(c.between[0])} and ${n(c.between[1])} ${e.entityType}` : `the ${e.entityType} (couldn't be counted)`) : c.count === 0 ? "nobody today" : `the ${records(c.count, e.entityType)}`;
  const main = seen.length === 1 && seen[0]!.cut.source.kind === "table" && c.count !== null ? `the ${n(c.count)} ${seen[0]!.cut.says}` : seen.length > 1 ? `${who} on any of these: ${seen.map(partSays).join("; ")}` : `${who} ${c.count === 0 ? "" : seen.length === 1 && parts.length === 1 ? on(seen[0]!) : seen[0] ? on(seen[0]) : ""}`.trim();
  return [
    `${e.title}: ${gone ? `${gone}. ` : ""}Greenware ${verb} ${main}.`,
    e.flag ? `${e.flag.kind === "unread" ? "Note" : "Changed"}: ${e.flag.says}.${e.flag.kind === "new" ? " Left out until you answer." : ""}` : "",
    ...asides(e),
  ].filter(Boolean).join(" ");
}
function on(p: AudienceMapPart): string {
  const c = p.cut;
  const odd = c.source.kind === "audience" ? windowMismatch(c.source.name, c.filter) : null;
  return c.source.kind === "audience" ? `in ${quoted(c.source.name)}, ${whose(c.says)}${odd ? ` (${odd})` : ""}` : c.source.kind === "filter" ? `where ${c.says}` : c.says;
}
export const sameEmailSays = (e: AudienceMapEntry): string =>
  e.sameEmail ? (e.sameEmail.count === null ? "Too many to check for a second record with the same email." : e.sameEmail.count ? `${records(e.sameEmail.count, "people")} more share${e.sameEmail.count === 1 ? "s" : ""} an email with somebody on these lists${e.sameEmail.names.length ? ` (${e.sameEmail.names.join(", ")}${e.sameEmail.count > e.sameEmail.names.length ? ", …" : ""})` : ""}; Greenware can't leave them out by itself.` : "") : "";

/** The lists and fields a person has yet to say something of: one they added is told. */
export const unreadOf = (e: AudienceMapEntry): AudienceMapUnsure[] => (e.unsure ?? []).filter((u) => !e.parts?.some((p) => cutId(p.cut) === u.id));
/** One of them as a person saw it, so the same one under another name is told again. */
export const seenAs = (u: AudienceMapUnsure): string => `${u.id} ${u.name}`;
/** Each by its name and size: what nobody read must never be silent. */
export const unreadSays = (unsure: AudienceMapUnsure[]): string => `Greenware can't tell whether ${unsure.length === 1 ? "this means" : "these mean"} it too, so nobody is left out for ${unsure.length === 1 ? "it" : "them"}: ${list(unsure.map((u) => u.says))}.`;
/** Whom only a won deal calls a customer: Clay's deals don't say whether their contract still runs, so a person hears it before they agree. */
function maybeFormer(e: AudienceMapEntry): string {
  if (e.key !== "customers" || e.state === "confirmed" || e.state === "gap") return "";
  const parts = (e.parts ?? []).filter((p) => p.cut.count !== 0);
  const won = parts.filter((p) => p.alone !== 0 && conjuncts(p.cut.filter).some((x) => JSON.stringify(x).includes('"opportunity"')));
  if (!won.length) return "";
  const who = won.length === parts.length ? `some of them` : won.map((p) => `the ${p.alone ? records(p.alone, e.entityType) : e.entityType} ${p.cut.source.kind === "audience" ? `only ${quoted(p.cut.source.name)} has` : `there only because ${p.cut.says}`}`).join(" and ");
  return `A won deal says that they bought, not that their contract still runs: ${who} may be former customers.`;
}
/** What gw can't tell, whatever the entry's state. */
export const asides = (e: AudienceMapEntry): string[] => {
  const unsure = unreadOf(e);
  const doubtful = (e.parts ?? []).filter((p) => p.doubt && p.cut.count !== 0);
  return [
    e.state !== "gap" && doubtful.length ? `In doubt, and left out until you say otherwise: ${doubtful.map((p) => `${labelOf(p.cut)}${p.cut.count === null ? "" : ` (${n(p.cut.count)})`}, because ${p.doubt}`).join("; ")}.` : "",
    e.dropped?.length ? `Not left out, because a person said so: ${list(e.dropped.map((d) => ({ ...d, size: d.now ?? d.count })).map((d) => `${d.label}${d.size === null ? "" : ` (${n(d.size)})`}`))}.` : "",
    e.none && e.rejected?.some((r) => r.count) ? `Not left out, because a person said so: ${list(e.rejected.filter((r) => r.count).map((r) => `${r.label} (${n(r.count!)})`))}.` : "",
    unsure.length ? unreadSays(unsure) : "",
    maybeFormer(e),
    sameEmailSays(e),
  ].filter(Boolean);
};

/** The one question an exclusion needs, or null when it is settled. */
export function exclusionAsk(e: AudienceMapEntry): { question: string; options: string[] } | null {
  const parts = e.parts ?? [];
  if (e.lost) return { question: "Is it still right?", options: [AS_SHOWN, letGo(e).join("; "), ...parts.filter((p) => p.new && p.alone !== 0 && parts.length > 1).map((p) => without(p, parts))] };
  if (!parts.length || e.state === "gap") return null;
  const all = parts.length > 1 ? EVERYONE : LEAVE_OUT;
  if (e.flag?.kind === "new") {
    const asked = e.saidNone ? [] : parts.filter((p) => p.new);
    return { question: e.saidNone ? "Leave them out?" : `Leave out ${asked.length === 1 ? "these" : "all of these"} too?`, options: [all, ...(parts.length > 1 ? (e.saidNone ? parts : asked).filter((p) => p.alone !== 0).map((p) => without(p, parts)) : []), ...(e.saidNone || parts.length === 1 ? [NONE] : [])] };
  }
  if (e.flag?.kind === "count") return { question: "Is it still right?", options: [all, NONE] };
  if (e.state === "confirmed") return null;
  if (e.ask) return { question: e.ask.question, options: [all, NONE] };
  // Two lists of opted-out people are both right. Two lists of customers may not be.
  const differ = parts.filter((p) => (p.same ? p.same.ids[0] === cutId(p.cut) : p.alone !== 0));
  if (exclusionOf(e.key) === "never_contact" || parts.length < 2 || !differ.length) return null;
  const like = differ.find((p) => p.like?.length);
  return { question: `The lists don't agree${like ? `: only ${short(like, parts)} has ${list(like.like!)}` : ""}. Leave out everyone on any of them?`, options: [all, ...differ.map((p) => without(p, parts)), NONE] };
}

// A person's answer ------------------------------------------------------------------------------------------------------

const YES = /^(?:yes|y|right|ok|recommended)$/i;
export const saysYes = (value: string): boolean => YES.test(value) || value === EVERYONE || value === LEAVE_OUT;

/** The reason in "none: <why>", the only way to say there are none. */
export function noneWhy(value: string, bad: (why: string) => FactoryError): string | null {
  const m = /^none\s*:\s*(.*)$/is.exec(value);
  if (!m) {
    if (/^none$/i.test(value)) throw bad('"none" needs its reason, like "none: they have no customers yet"');
    return null;
  }
  const why = oneLine(m[1]!);
  if (!why || isPlaceholder(why) || /^(?:n\/?a|none|no|-|\.)$/i.test(why)) throw bad('"none" needs its reason, like "none: they have no customers yet"');
  return why;
}

/**
 * What an answer names among `named`: an exact id first, then an exact name. Two of that name, or a name that reads as yes
 * or no, is refused, and so is one that differs only in its case.
 */
export function exactly<T extends { id: string; name: string }>(value: string, named: readonly T[], bad: (why: string) => FactoryError): T | null {
  const byId = named.find((x) => x.id === value);
  if (byId) return byId;
  const same = named.filter((x) => oneLine(x.name) === oneLine(value));
  const loose = named.filter((x) => oneLine(x.name).toLowerCase() === oneLine(value).toLowerCase());
  const ids = (xs: readonly T[]) => xs.map((x) => `${quoted(x.name)} is ${x.id}`).join(", ");
  if (loose.length && (YES.test(value) || /^none\s*(?::|$)/i.test(value))) throw bad(`${JSON.stringify(value)} is an answer and also the name of a saved audience: use its id (${ids(loose)})`);
  if (same.length > 1) throw bad(`${same.length} are called ${JSON.stringify(value)}: use the id (${ids(same)})`);
  if (!same.length && loose.length) throw bad(`${JSON.stringify(value)} isn't exactly a name here: ${ids(loose)}`);
  return same[0] ?? null;
}

/** `resolve` finds a saved audience, field or list that isn't on the entry yet, and throws when there is none. */
export function answerExclusion(reader: Reader, e: AudienceMapEntry, value: string, resolve: (typed: string) => AudienceMapCut, saved: AudienceMapCut[], bad: (why: string) => FactoryError, by: string, at: string): AudienceMapEntry {
  const parts = e.parts ?? [];
  const { flag: _f, gap: _g, none: _n, saidNone: _s, ask: _a, rejected: _r, lost: _l, ...rest } = e;
  const lost = (e.lost?.parts ?? []).map(({ cut }): AudienceMapPart => ({ cut, alone: null }));
  const named = [...parts, ...lost].map((p) => ({ id: cutId(p.cut), name: short(p, [...parts, ...lost]), p }));
  const part = (typed: string) => named.find((x) => x.name === typed || labelOf(x.p.cut) === typed || (x.p.cut.source.kind !== "audience" && (plain(x.name) === plain(typed) || codeName(x.p.cut) === typed)))?.p ?? exactly(typed, named.map((x) => ({ ...x, name: x.p.cut.source.kind === "audience" ? x.p.cut.source.name : x.name })), bad)?.p ?? null;
  // Something gw couldn't read, that the person says isn't one: it stays out of the way until more people are on it.
  const unread = (typed: string): AudienceMapUnsure | null => exactly(typed, unreadOf(e).map((u) => ({ ...u, id: u.field ?? u.id, was: u })), bad)?.was ?? null;
  // `still`: what Clay refuses and they didn't speak of, which stays lost until they do.
  const done = (kept: AudienceMapPart[], dropped: AudienceMapEntry["dropped"], still: AudienceMapPart[] = []): AudienceMapEntry => {
    const unsure = e.unsure?.filter((u) => !dropped?.some((d) => d.id === u.id));
    const left = still.length ? { lost: { had: e.lost!.had, parts: e.lost!.parts.filter((x) => still.some((p) => p.cut === x.cut)) } } : {};
    if (!kept.length && lost.length && !parts.length) return { ...rest, ...left, unsure: unsure?.length ? unsure : undefined, parts: undefined, cut: null, by, at, ...(still.length ? {} : { state: "gap" as const, base: undefined, gap: `Clay refuses what said it, and ${by} let that go on ${day(at)}` }) };
    if (!kept.length) throw bad('that leaves nobody out: say "none: <why there are none>" if that is right');
    const all = together(reader, e.entityType, kept.map((p) => ({ cut: p.cut })), saved, false);
    if (all.cut.count === 0 && dropped?.some((d) => d.count && parts.some((p) => cutId(p.cut) === d.id))) throw bad('that leaves nobody out: say "none: <why there are none>" if that is right');
    return { ...rest, ...left, ...all, unsure: unsure?.length ? unsure : undefined, dropped: dropped?.length ? dropped : undefined, state: "confirmed", base: { filter: all.cut.filter, count: all.cut.count, at }, by, at };
  };

  const whole = value.replace(/ \(lets [\d,]+ back in\)$/, "");
  const it = part(whole);
  if (it && lost.includes(it)) throw bad(`Clay refuses it now, so it leaves nobody out: say "without ${short(it, [...parts, ...lost])}" to let it go, or name a saved audience that holds them with "also"`);
  if (it) {
    if (parts.length === 1) return done(parts, e.dropped);
    throw bad(`say "only ${short(it, parts)}" to let everyone else back in, or "without ${short(it, parts)}" to let these back in`);
  }
  if (saysYes(value) || (lost.length && value === AS_SHOWN)) {
    exactly(value, savedNames(saved), bad);
    if (lost.length && (!parts.length || e.cut!.count !== null)) return done(parts, e.dropped);
    // Nobody on it today is still an answer: whoever is tomorrow is left out. Where there must be somebody it is a gap.
    if (!parts.length || e.state === "gap" || e.cut!.count === null) throw bad("there is nothing to say yes to");
    return done(parts, e.dropped);
  }
  if (value === NONE) return notKnown(rest, [...parts.map((p) => refusal(p.cut, short(p, parts))), ...(e.ask?.options ?? []).flatMap((o) => (o.cut ? [refusal(o.cut, o.label)] : []))], by, at);
  if (!savedNames(saved).some((x) => oneLine(x.name) === oneLine(value))) {
    const none = noneWhy(value, bad);
    if (none) return { ...rest, parts: undefined, state: "confirmed", cut: null, base: undefined, sameEmail: undefined, none, rejected: parts.length ? parts.map((p) => refusal(p.cut, labelOf(p.cut))) : undefined, by, at };
  }
  const clauses = whole.split(/\s*;\s*/).map((x) => /^(without|also|only)\s+(.+?)(?: \(lets [\d,]+ back in\))?$/i.exec(x));
  if (clauses.every((m) => m)) {
    let kept = parts;
    let dropped = e.dropped ?? [];
    // Another list for them answers for every one that is lost.
    let still = clauses.some((m) => m![1]!.toLowerCase() !== "without") ? [] : lost;
    for (const m of clauses) {
      const how = m![1]!.toLowerCase();
      const mine = part(m![2]!);
      if (mine && lost.includes(mine)) {
        if (how !== "without") throw bad(`${labelOf(mine.cut)} can't be left out: Clay refuses its filter now`);
        still = still.filter((p) => p !== mine);
        continue;
      }
      if (how === "also") {
        const cut = mine?.cut ?? resolve(m![2]!);
        dropped = dropped.filter((d) => d.id !== cutId(cut));
        if (!kept.some((p) => cutId(p.cut) === cutId(cut))) kept = [...kept, { cut, alone: null }];
        continue;
      }
      const aside = mine || how !== "without" ? null : unread(m![2]!);
      if (aside) {
        dropped = [...dropped.filter((d) => d.id !== aside.id), { id: aside.id, filter: aside.filter, label: aside.label, count: aside.count }];
        continue;
      }
      const chosen = mine ?? (how === "only" ? { cut: resolve(m![2]!), alone: null } : null);
      if (!chosen) throw bad(`${JSON.stringify(m![2]!)} isn't one of the lists here`);
      const out = how === "without" ? kept.filter((p) => p === chosen) : kept.filter((p) => p !== chosen);
      dropped = [...dropped.filter((d) => !out.some((p) => cutId(p.cut) === d.id)), ...out.map((p) => refusal(p.cut, labelOf(p.cut), p.alone))];
      kept = how === "without" ? kept.filter((p) => p !== chosen) : [chosen];
    }
    // Lists of the same records let nobody back in until the last of them is dropped.
    // Only things gw couldn't read, of an entry that isn't known: that is no answer to who they are.
    if (e.state === "gap" && kept === parts) {
      const unsure = e.unsure?.filter((u) => !dropped.some((d) => d.id === u.id));
      return { ...e, dropped, unsure: unsure?.length ? unsure : undefined };
    }
    const last = (d: { id: string }) => parts.find((p) => cutId(p.cut) === d.id)?.same;
    return done(kept, dropped.map((d) => (last(d)?.ids.every((id) => dropped.some((x) => x.id === id)) ? { ...d, count: last(d)!.alone } : d)), still);
  }
  const cut = resolve(whole);
  if (parts.length) throw bad(`say "also ${oneLine(value)}" to leave them out as well, or "only ${oneLine(value)}" to let everyone else back in`);
  return done([{ cut, alone: null }], undefined);
}
const savedNames = (saved: AudienceMapCut[]) => saved.flatMap((c) => (c.source.kind === "audience" ? [{ id: c.source.id, name: c.source.name }] : []));

// What a plan applies ------------------------------------------------------------------------------------------------------

export interface Applied {
  /** Each filter the plan leaves people out by, with the kind of record it holds, and the saved audience it reuses. */
  filters: Array<{ entityType: string; filter: unknown; id?: string }>;
  /** Saved suppression lists it applies, on a plan with no Audiences. */
  lists: string[];
  /** The map entry its source is: lost deals bring customers with them. A source that is itself an exclusion owes a reason too: seeds for lookalikes and people to contact look the same here. */
  source?: string;
  leftIn: readonly LeftIn[];
  /** The saved audiences it leaves people out by that are no longer in Clay. They leave nobody out. */
  gone?: Array<{ id: string; entityType?: string; filter?: unknown }>;
}

export interface Debt {
  entry: AudienceMapEntry;
  /** The lists nothing in the plan covers. */
  missing: AudienceMapPart[];
  /** How many people that is; null when it isn't known. */
  people: number | null;
  /** Why this play may reach them, in the plan's words. */
  why?: string;
  /** The fields the plan leaves out by the values they have today: whoever gets one added later isn't left out. Nobody else is missed. */
  today?: string[];
}

/** Words that only say again that they may be reached: "We may reach them", "it is fine to contact these people". */
const SAID_AGAIN = new Set("we they them these those this that it its he she you us our their play plan workflow agent greenware may might can could will would shall should must do does is are was be been being to the an of on in at for with and or so ok okay fine good allowed allow permitted all any some reach reached reaching contact contacted contacting email emailed emailing mail message send leave left leaving out include included including exclude excluded not no yes people person companies company customer customers client clients contacts records list lists here there now then too also just really because reason want wants need needs needed intended intentional intentionally purpose fit ones anyone everyone them".split(" "));
/** A reason somebody could weigh: not "n/a", and not the claim said again. */
export const isReason = (why: string): boolean => {
  const said = (why.toLowerCase().match(/\p{L}{2,}/gu) ?? []);
  return !isPlaceholder(why) && said.length >= 3 && said.some((w) => !SAID_AGAIN.has(w));
};

/** Each exclusion the client's map knows that the plan leaves somebody of in. By its filters, never by what the plan calls them, and by none that Clay refuses. */
export function notApplied(map: AudienceMap, applied: Applied): Debt[] {
  return map.entries.flatMap((entry): Debt[] => {
    if (!exclusionOf(entry.key) || entry.state === "gap" || !entry.cut || entry.cut.count === 0) return [];
    const parts = entry.parts ?? [{ cut: entry.cut, alone: entry.cut.count }];
    const mine = applied.filters.filter((x) => x.entityType === entry.entityType && !refuses(map.optOuts?.refused, x.entityType, x.filter)).map((x) => x.filter);
    const missing = parts.filter(({ cut }) => (cut.source.kind === "lists" ? !cut.source.names.every((x) => applied.lists.includes(x)) : cut.filter === undefined || !covers(mine, cut.filter)));
    if (!missing.length) return [];
    const why = applied.leftIn.find((x) => x.entry === entry.key && isReason(x.why))?.why;
    // A field nobody has a value in today misses nobody either.
    const later = missing.every(({ cut }) => (cut.today !== undefined && covers(mine, cut.today)) || (isField(cut) && cut.count === 0));
    return [{ entry, missing, ...(later ? { today: missing.map(({ cut }) => cut.why) } : {}), people: missing.length === parts.length ? entry.cut.count : missing.length === 1 ? missing[0]!.alone : null, ...(why ? { why: oneLine(why) } : {}) }];
  });
}

const cutText = (text: string) => (text.length > 2_000 ? `${text.slice(0, 200)}…` : text);
/** One plain fix for a plan that leaves somebody out by a filter Clay refuses: Clay refuses the whole audience for it. */
export function refusedErrors(map: AudienceMap | null, applied: Applied, file: string): string[] {
  const refused = map?.optOuts?.refused;
  return applied.filters.filter((x) => x.filter !== undefined && refuses(refused, x.entityType, x.filter)).map((x) => `${file} leaves ${x.entityType} out by ${x.id ? `the saved audience ${x.id}, whose filter Clay refuses now` : `a filter that Clay refuses now: ${cutText(JSON.stringify(hideFilter(x.filter, null, true)))}`}. It leaves nobody out: use the filters audience-map.md gives for each group, and none for a group it says can't be left out now`);
}

/** What Research or Plan owes: opt-outs, every other exclusion a person confirmed, and customers whenever the play starts from lost deals. */
export function owedExclusions(map: AudienceMap | null, applied: Applied): Debt[] {
  if (!map) return [];
  const always = new Set(map.entries.find((e) => e.key === applied.source)?.leaveOut?.map((x) => x.entry));
  // A table has no filter a plan could apply: Gate A says it, and nobody is sent back for it.
  // Who may have opted out is left out before anybody confirms it; the other exclusions once somebody has.
  return notApplied(map, applied).filter((d) => !d.why && (d.entry.state === "confirmed" || exclusionOf(d.entry.key) === "never_contact" || always.has(d.entry.key)) && d.missing.some((p) => p.cut.source.kind !== "table"));
}

export const howMany = (d: Debt, called: (c: AudienceMapCut) => string = labelOf): string => (d.people === null ? list(d.missing.map((p) => `${p.cut.count === null ? "the people" : records(p.cut.count, d.entry.entityType)} on ${called(p.cut)}`)) : records(d.people, d.entry.entityType));
export const titleOf = (e: AudienceMapEntry): string => (ROLE_TITLES[exclusionOf(e.key) as Role] ?? e.title).toLowerCase();

/** What a list is called in a file git takes: a filter by its fields and how they are compared, without the values. */
function namedInGit(c: AudienceMapCut): string {
  if (c.source.kind !== "filter") return labelOf(c);
  if (c.filter === undefined || savedIn(c.filter).length) return "a filter of the map";
  return readFilter(hideFilter(c.filter, null, true), c.entityType, { name: (owner, id) => c.uses?.[`${owner}.${id}`] ?? null, concept: () => null }).says;
}
/** A play keeps its errors in files git takes, so a filter that compares with a value is said by where it stands. */
const filterSaid = (filter: unknown, e: AudienceMapEntry) => (hideFilter(filter, null, true) === filter ? `the filter ${JSON.stringify(filter)}` : `the filter that the client's audience-map.md has under \`${e.key}\``);
/** One plain fix per exclusion. */
export function debtError(d: Debt, where: "research" | "plan" | "data plan"): string {
  const { entry, missing } = d;
  // One too large to copy is left out by its audience, never by a filter somebody writes again.
  const large = missing.filter((p) => savedIn(p.cut.filter).length);
  const filters = missing.flatMap((p) => (p.cut.filter === undefined || large.includes(p) ? [] : [p.cut.filter]));
  const names = missing.flatMap((p) => (p.cut.source.kind === "lists" ? p.cut.source.names : []));
  const by = names.length ? `the saved list${names.length === 1 ? "" : "s"} ${names.map((x) => `suppression/${x}`).join(", ")}` : filters.length ? filterSaid(anyOf(filters), entry) : "";
  const audiences = list(large.map((p) => (p.cut.source.kind === "audience" ? labelOf(p.cut) : savedIn(p.cut.filter).map((x) => x.audience).join(", "))));
  // A saved audience that already holds them is the shorter fix.
  const saved = missing.length === (entry.parts?.length ?? 1) && entry.cut!.source.kind === "audience" ? [entry.cut!] : missing.every((p) => p.cut.source.kind === "audience") ? missing.map((p) => p.cut) : [];
  const [file, how, reason] = where === "research"
    ? ["audiences.json", `add a suppression_${entry.key} role (${entry.entityType}) with its expected count and a one-sentence reason, whose target is ${by}${saved.length === 1 ? ` and whose chosen audience is ${labelOf(saved[0]!)}` : ""}`, "audiences.json"]
    : ['plan.md "## Audiences"', names.length ? `add a suppression row for ${by}` : where === "data plan" ? `this plan's rows are no audiences, so check ${by} on each record before anything reaches it` : saved.length ? `add an existing suppression row for ${list(saved.map(labelOf))}` : `add a new suppression row, and its prereqs.json audience (role "suppression", ${entry.entityType}) with its count query and ${by}`, "prereqs.json"];
  const alone = `for ${audiences} ${where === "research" ? `a role of its own, whose chosen audience is that one and whose target is ${large.map((p) => savedIn(p.cut.filter).map(namedBy).join(" or ")).join(", ")}` : where === "data plan" ? "check that audience on each record" : "an existing suppression row"}`;
  const fix = !large.length || (saved.length && where === "plan") ? how : by ? `${how}, and ${alone}` : `add ${alone}`;
  const says = d.today ? `leaves out ${entry.key} only by the values ${list(d.today)} has today, so whoever gets one added later is contacted` : `doesn't leave out ${entry.key} (${titleOf(entry)}: ${howMany(d, namedInGit)}), which the client's audience map says every play leaves out`;
  return `${file} ${says}: ${fix}. If this play may reach them${where === "data plan" ? ", or which node checks them" : ""}, say ${where === "data plan" ? "so" : "why"} in ${reason}: "leftIn": [{"entry":"${entry.key}","why":"…"}]`;
}
