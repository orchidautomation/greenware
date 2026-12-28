/**
 * What a person recorded about a create is the truth, and the registry follows it (ORCHID-787). The answer is written to
 * the ledger first, so gw may have died, or found the registry locked, before resources.json said the same. Whatever
 * decides whose something is, or changes a play's things in Clay, carries out the saved answers first (`carryOut`); a view
 * that may record nothing reads the registry as it will be (`resourcesNow`).
 */
import { type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { type Ledger, type LedgerCall, type LedgerResolution, type LedgerStart, readLedger, putsLive, unanswered } from "../core/ledger.ts";
import { type PlayRef, refString } from "../core/play.ts";
import type { ClientConfig } from "../core/schemas.ts";
import { namedInSetup, SETUP_REPAIR, setupProblem } from "../core/setup.ts";
import { whatItCreates } from "./clayx.ts";
import { CLOCKS_APART_MS } from "./made-by.ts";
import { type FactoryResource, loadResources, reopened, type ResourceKind, updateResources } from "./resources.ts";
import { namesId } from "./said.ts";

export type AnyCall = (LedgerCall | LedgerStart) & { resolution?: LedgerResolution };
type Answered = AnyCall & { callId: string; resolution: LedgerResolution };

/** A create in the ledger. `cut off`: gw never recorded how it ended. `clean`: Clay answered with what it made. */
interface Create { c: AnyCall; kind: ResourceKind; name: string; at: number; how: "clean" | "unclear" | "cut off" }
function createsIn(ledger: Ledger): Create[] {
  return [...ledger.calls, ...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved].flatMap((c): Create[] => {
    // A line edited by hand, or cut short, can hold less than a call does.
    // What became of a conversion is judged where the function is looked up (core/conversion.ts), not by the registry.
    const made = Array.isArray(c.args) && !putsLive(c) ? whatItCreates(c.args) : null;
    const how = "phase" in c ? "cut off" : unanswered(c) ? "unclear" : c.exitCode === 0 ? "clean" : null;
    return made && how ? [{ c, ...made, at: Date.parse(c.ts), how }] : [];
  });
}

/** An entry is written right beside its call's line. Further apart than this, it can't be told which call it was. */
const BESIDE_MS = 60_000;
/** The call that made something of the registry. `unsure`: an unclear create of its kind may have, and nothing says so. */
export type Maker = { c: AnyCall & { callId: string }; own: boolean } | "unsure" | null;
/**
 * An entry gw took for an unclear create names the call. One an earlier gw took doesn't, so it goes by kind, name, play and
 * time. `own`: Clay's own answer to the call named it. Null: a create that Clay answered made it, or none on record.
 */
function makerOf(r: FactoryResource, creates: Create[], all: FactoryResource[]): Maker {
  if (r.pending) return null;
  if (r.fromCall) {
    const c = creates.find((x) => x.c.callId === r.fromCall)?.c;
    return c ? { c: c as AnyCall & { callId: string }, own: false } : null;
  }
  // A call whose question is still open, or that made something else, didn't make this one.
  const spoken = new Set(all.flatMap((x) => (x.pending ? (x.call ?? []) : (x.fromCall ?? []))));
  const near = creates.filter((x) => x.kind === r.kind && x.c.play === r.play && (!r.mode || x.c.mode === r.mode) && (!x.name || x.name === r.name) && !(x.c.callId && spoken.has(x.c.callId)))
    .map((x) => ({ ...x, apart: x.how === "cut off" ? Date.parse(r.createdAt) - x.at : Math.abs(Date.parse(r.createdAt) - x.at) }))
    .filter((x) => x.how !== "cut off" || (x.apart >= 0 && Date.parse(r.createdAt) <= Date.parse((x.c as LedgerStart).deadline)))
    .sort((a, b) => a.apart - b.apart);
  const [first] = near;
  if (first && (first.how === "cut off" || first.apart <= BESIDE_MS)) return first.how === "clean" || !first.c.callId ? null : { c: first.c as AnyCall & { callId: string }, own: first.how === "cut off" };
  return near.some((x) => x.how === "unclear") ? "unsure" : null;
}

/**
 * Whether the play has changed something in Clay with what a call made, or may have: any call that names it anywhere,
 * except a read. One that can't be told counts once the call was answered or gw took the thing by itself: before that,
 * nothing had been taken for what it made. When an earlier gw took it isn't known, so there every such call counts.
 */
export function changedSince(f: Factory, ledger: Ledger, c: AnyCall, r: Pick<FactoryResource, "id"> & Partial<FactoryResource>): boolean {
  if (r.retiredAt) return true;
  const sent = [...ledger.calls.filter((x) => x.exitCode === 0 || unanswered(x)), ...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved];
  const known = [c.resolution?.firstAt ?? c.resolution?.ts, r.takenAt, r.kind && !r.fromCall && !r.takenAt ? c.ts : undefined];
  const from = Math.min(...known.map((x) => (x ? Date.parse(x) : Infinity)));
  return sent.some((x: LedgerCall | LedgerStart) => {
    // A line without an id is of a call that gw answered itself: nothing went to Clay.
    if (!x.callId || x.play !== c.play || x.mode !== c.mode || x.callId === c.callId || ["read", "sizing"].includes(x.class) || Date.parse(x.ts) < Date.parse(c.ts) || !Array.isArray(x.args)) return false;
    return namesId(f.root, x, r.id) ?? Date.parse(x.ts) >= from;
  });
}

/** A saved answer that can't be carried out any more: something was already changed in Clay with what gw had taken. */
export interface Late { resource: FactoryResource; call: Answered }
export interface Followed { resources: FactoryResource[]; late: Late[]; differs: Answered[] }

/** The registry as the saved answers say it is. Nothing is recorded. */
export function followed(f: Factory, client: ClientConfig, all: FactoryResource[] = loadResources(f, client)): Followed {
  const out: Followed = { resources: all, late: [], differs: [] };
  if (!all.some((r) => !r.pending)) return out;
  const ledger = readLedger(f, client.id);
  const creates = createsIn(ledger);
  if (!creates.some((x) => x.c.resolution)) return out;
  const opened: FactoryResource[] = [];
  const kept = all.filter((r) => {
    const maker = makerOf(r, creates, all);
    // What Clay named in its own answer to the call is the play's, whatever an earlier gw recorded: out of the registry, it could run on with nobody told.
    if (!maker || maker === "unsure" || maker.own || !maker.c.resolution) return true;
    const call = maker.c as Answered;
    const { outcome, use } = call.resolution;
    if (outcome === "happened" && (!use || use === r.id)) return true;
    if (changedSince(f, ledger, call, r)) {
      out.late.push({ resource: r, call });
      return true;
    }
    out.differs.push(call);
    // Named by its id only, it can't be looked for again.
    if (outcome === "happened" && r.name && r.name !== r.id && !all.some((x) => x.id === use && x.fromCall === call.callId)) opened.push(reopened(r, call.callId));
    return false;
  });
  if (out.differs.length) out.resources = [...kept.filter((r) => !opened.some((x) => x.id === r.id && x.kind === r.kind)), ...opened];
  return out;
}

/** What a play owns, as the saved answers say. Something a person said isn't the play's is left out, also when it is too late to undo what was done with it. */
export function resourcesNow(f: Factory, client: ClientConfig): FactoryResource[] {
  const { resources, late } = followed(f, client);
  return resources.filter((r) => r.kind === "workflow" || !late.some((x) => x.resource === r));
}

/** Brings the registry in line with every saved answer of this client. Returns those that come too late. Throws, before anything in Clay is changed, when the registry can't be written. */
export function carryOut(f: Factory, client: ClientConfig): Late[] {
  const { differs, late } = followed(f, client);
  if (!differs.length) return late;
  let after = late;
  try {
    updateResources(f, client, (all) => {
      const now = followed(f, client, all);
      after = now.late;
      return now.resources;
    });
  } catch (e) {
    throw new FactoryError(`${[...new Set(differs.map(saidOf))].join("; ")}, and Greenware couldn't bring resources.json in line with that: ${(e as Error).message.replace(/\.$/, "")}. Nothing was changed in Clay.`);
  }
  return after;
}

/** `pat recorded on 2026-12-27 that call c1 made nothing`. */
export const saidOf = (c: Answered): string => `${c.resolution.by} recorded on ${c.resolution.ts.slice(0, 10)} that call ${c.callId} made ${c.resolution.outcome === "happened" ? c.resolution.use : "nothing"}`;
/** What is said of an answer that comes too late. */
export const lateLine = ({ resource: r, call }: Late): string =>
  `${saidOf(call)}, but Greenware had taken the ${r.kind} ${r.id} for it, and ${r.retiredAt ? "it was archived, hidden, paused or deleted for this play since" : `${call.play} has changed something in Clay with it since`}. It isn't this play's, so Greenware leaves it as it is. Put back in Clay yourself what was changed`;

/** What is said of something Clay named in its answer to a call, when an answer on record says that the call made nothing, or something else. */
export function contradicted(f: Factory, client: ClientConfig, r: FactoryResource): string | null {
  const maker = makerOf(r, createsIn(readLedger(f, client.id)), loadResources(f, client));
  if (!maker || maker === "unsure" || !maker.own || !maker.c.resolution) return null;
  const call = maker.c as Answered;
  if (call.resolution.outcome === "happened" && (!call.resolution.use || call.resolution.use === r.id)) return null;
  return `${saidOf(call)}, but Clay's own answer to that call named the ${r.kind} ${r.id}, so it is this play's and may still be in use or running`;
}

/** What gw has on record for what a call made: `unsure` when an earlier gw's entry may be it, and nothing says so. */
export function takenFor(f: Factory, client: ClientConfig, callId: string): { resource: FactoryResource; own: boolean; unsure?: true } | undefined {
  const all = loadResources(f, client);
  const creates = createsIn(readLedger(f, client.id));
  const makers = all.map((r) => ({ r, maker: makerOf(r, creates, all) }));
  for (const { r, maker } of makers) if (maker && maker !== "unsure" && maker.c.callId === callId) return { resource: r, own: maker.own };
  const asked = creates.find((x) => x.c.callId === callId && x.how === "unclear");
  // A question that is still open has nothing on record yet.
  if (!asked || all.some((r) => r.pending && r.call === callId)) return undefined;
  const maybe = makers.find(({ r, maker }) => maker === "unsure" && r.kind === asked.kind && r.play === asked.c.play && (!asked.name || asked.name === r.name));
  return maybe && { resource: maybe.r, own: false, unsure: true };
}

/** The call an entry was taken for without anybody confirming that very one. Null when a person did, or Clay's own answer named it. */
export function unconfirmed(f: Factory, client: ClientConfig, r: FactoryResource): { call?: AnyCall & { callId: string }; changed: boolean } | null {
  const ledger = readLedger(f, client.id);
  const all = loadResources(f, client);
  const creates = createsIn(ledger);
  const maker = makerOf(r, creates, all);
  if (!maker || (maker !== "unsure" && maker.own)) return null;
  if (creates.some(({ c }) => c.play === r.play && c.resolution?.outcome === "happened" && (c.resolution.use === r.id || c.resolution.showed === r.id))) return null;
  return maker === "unsure" ? { changed: true } : { call: maker.c, changed: changedSince(f, ledger, maker.c, r) };
}

/**
 * What a person said isn't this play's, in an answer about another call of it: never taken for what a later create made.
 * `may`: whether something made then can be what an answer meant that was given without Greenware knowing what Clay showed.
 */
export function notOurs(f: Factory, clientId: string, x: { kind: ResourceKind; name?: string; play: string | null; call?: string }): { ids: Set<string>; may: (createdAt: unknown) => boolean } {
  const others = createsIn(readLedger(f, clientId)).filter(({ c }) => c.resolution && c.play === x.play && (x.call === undefined || c.callId !== x.call));
  const ids = new Set(others.flatMap(({ c }) => [...(c.resolution!.not ?? []), ...(c.resolution!.outcome === "did-not-happen" ? (c.resolution!.clayShows ?? []) : [])]));
  const blind = others.filter(({ c, kind, name }) => kind === x.kind && (!name || !x.name || name === x.name) && c.resolution!.outcome === "did-not-happen" && !c.resolution!.not && !c.resolution!.clayShows)
    .map(({ c }) => ({ from: Date.parse(("began" in c && c.began) || c.ts) - 2 * CLOCKS_APART_MS, to: Date.parse(c.resolution!.ts) + CLOCKS_APART_MS }));
  return { ids, may: (createdAt) => blind.some(({ from, to }) => typeof createdAt !== "string" || (Date.parse(createdAt) >= from && Date.parse(createdAt) <= to)) };
}

/**
 * Whether a play may use something of Clay's because it has the name the plan asks for: not when a person said that it isn't
 * the play's, or may have. What Greenware made for any play of the client is no longer in question. Returns why not.
 */
export function saidOfNamed(f: Factory, client: ClientConfig, play: PlayRef, kind: ResourceKind, row: { id: string; name: string; createdAt?: unknown }): string | null {
  const { ids, may } = notOurs(f, client.id, { kind, name: row.name, play: refString(play) });
  if (!(ids.has(row.id) || may(row.createdAt)) || resourcesNow(f, client).some((r) => !r.pending && r.kind === kind && r.id === row.id)) return null;
  return `Clay's ${kind} ${JSON.stringify(row.name)} (${row.id}) ${ids.has(row.id) ? "isn't this play's, as a person recorded with gw client resolve-call" : "was there when a person recorded that an earlier create of that name made nothing, so it may not be this play's"}`;
}

/** What an answer on record says against using something as this play's, when it does. An older answer names nothing, so it only may be meant. */
export function saidAgainst(f: Factory, play: PlayRef, kind: ResourceKind, id: string): string | null {
  const { ids, may } = notOurs(f, play.client, { kind, play: refString(play) });
  if (ids.has(id)) return `a person recorded that it isn't ${refString(play)}'s`;
  return may(undefined) ? `a person recorded that an earlier create of this kind made nothing, so it may not be ${refString(play)}'s` : null;
}

/** How the message starts that only a new plan settles: next.ts goes by it. */
export const SETUP_USES_IT = "The approved setup uses it, and the play could change it or write into it";

/** Why a stage of this play can't change anything in Clay until a saved answer is carried out, or because one no longer can be. */
export function answersInTheWay(f: Factory, play: PlayRef): string | null {
  let late: Late[];
  try {
    late = carryOut(f, loadClient(f, play.client));
  } catch (e) {
    if (e instanceof FactoryError) return `${e.message} Then gw retry ${refString(play)}`;
    throw e;
  }
  const mine = late.filter((x) => x.resource.play === refString(play) && !x.resource.retiredAt);
  if (!mine.length) {
    // Gate A may have put it into the setup before the person said so.
    let used: ReturnType<typeof namedInSetup>;
    try {
      used = namedInSetup(f, play);
    } catch (e) {
      // One that fails its signature reads as none: the Gate A check stops the stage and says so.
      const problem = setupProblem(f, play) ?? `setup.json can't be read (${(e as Error).message})`;
      return `${problem}, so Greenware can't tell what the play uses in Clay. ${SETUP_REPAIR(refString(play), problem)}`;
    }
    const client = loadClient(f, play.client);
    const theirs = used.flatMap((x) => {
      const why = saidOfNamed(f, client, play, x.kind, { ...x, createdAt: "" });
      return why ? [{ kind: x.kind, why }] : [];
    });
    const kinds = [...new Set(theirs.map((x) => x.kind))].join(" and the ");
    return theirs.length ? `${theirs.map((x) => x.why).join(". ")}. ${SETUP_USES_IT}. Have Plan use another name: gw reopen ${refString(play)} --gate A --comment "give the ${kinds} another name"` : null;
  }
  return `${mine.map(lateLine).join(". ")}. This play was made to work with it, so it can't go on: stop it (gw stop ${refString(play)}) and give the idea to a new one`;
}
