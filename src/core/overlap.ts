/**
 * Two plays of one client must not reach the same people by accident (ORCHID-766). Three things keep them apart:
 * - `publishInTurn` + `liveBesides`: a client's workflows publish one at a time, and each looks again at what is live
 *   right before it does. Gate B's own check is only as new as the approval.
 * - `overlapNote` + `overlapLines`: both gates list the client's other plays that are unfinished or live, with what each has
 *   in common with this one, and the number of records in both audiences where Clay can count it (a free read).
 * What can't be compared or counted is said on the gate, never left out, and never refuses anything.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type ClayCallResult, clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { canonical, hasFactorySecret } from "./integrity.ts";
import { acquireLease, holderName, hostName, leaseExpiry, leasePath, newRunId } from "./lease.ts";
import { describeSibling, liveSiblings } from "./live-workflows.ts";
import { stageDef } from "./pipeline.ts";
import { listPlaysWithProblems, loadPlay, type PlayRef, playDir, refString, setStatus } from "./play.ts";
import type { ReviewLine } from "./review.ts";
import { type Approval, Breakdown, type PlayState, type Prereqs, SIGNAL_AUDIENCE_REF } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { readSnapshot, signedSnapshot } from "./snapshot.ts";
import { planExistingAudiences } from "./validate.ts";
import { normalizeFilterForComparison } from "./workspace.ts";

// ── Publishing, one at a time ──

/** How long Publish waits for another play of the client. A publish is a handful of Clay calls; one that takes longer is stuck. */
const TURN_MS = 10 * 60_000;

/**
 * Run `publish` as the only one publishing for this client. The lock is a lease (lease.ts) under a name no play can
 * have, so one left by a process that died on this machine is taken over; another machine's never is. `held`: whether this run still owns the play.
 */
export async function publishInTurn(f: Factory, play: PlayState, run: { signal: AbortSignal; held: () => boolean; waitMs?: number }, publish: () => PlayState): Promise<PlayState> {
  const until = Date.now() + (run.waitMs ?? TURN_MS);
  const lock = { client: play.client, id: ".publish" };
  for (let waiting = false; ; ) {
    const turn = acquireLease(f, lock, newRunId(), { keepForeign: true });
    const mine = !("busy" in turn);
    try {
      // Asked again once it has its turn: a stop while it waited means nothing is published.
      if (!run.held()) return loadPlay(f, play);
      if (run.signal.aborted) return setStatus(f, play, "ready", "Interrupted: gw was stopped while Publish waited for its turn; gw run resumes");
      if (mine) return publish();
    } finally {
      if (mine) turn.release();
    }
    const by = `another play of ${play.client} has been publishing since ${turn.busy.startedAt} (${holderName(turn.busy)})`;
    if (turn.busy.host !== hostName() && leaseExpiry(turn.busy)) {
      return setStatus(f, play, "blocked", `Publish: ${by}, and gave no sign since ${turn.busy.heartbeatAt}. This machine can't see whether it still runs, so nothing was published. Once you know it doesn't, delete ${relative(f.root, leasePath(f, lock))}, then gw retry ${refString(play)}`);
    }
    if (Date.now() >= until) {
      return setStatus(f, play, "blocked", `Publish: ${by}, and one publishes at a time. Nothing was published; once it's done, gw retry ${refString(play)}`);
    }
    if (!waiting) play = setStatus(f, play, "running", `Waiting for another play of ${play.client} to finish publishing`);
    waiting = true;
    await Bun.sleep(200);
  }
}

/** One of the client's plays. A damaged one has no state to go by: `broken` says why, and it may be anything, live included. */
interface Any {
  ref: PlayRef;
  play?: PlayState;
  broken?: string;
}

/** The client's plays besides `ref`, damaged ones included, that are or may be workflow plays: only a workflow contacts anyone. */
function otherPlays(f: Factory, ref: PlayRef): Any[] {
  const { plays, problems, unverified } = listPlaysWithProblems(f, ref.client);
  // Without the factory's secret no play can be verified, and none can run either.
  const edited = new Set(hasFactorySecret(f.root) ? unverified.map((x) => x.ref.id) : []);
  return [
    ...plays.flatMap((play): Any[] => (edited.has(play.id) ? [{ ref: play, broken: "its state.json was changed outside gw" }] : play.deliverable === "workflow" ? [{ ref: play, play }] : [])),
    ...problems.map((x): Any => ({ ref: x.ref, broken: "its state.json is damaged or missing" })),
  ].filter((x) => x.ref.id !== ref.id);
}

/** The workflow a play built. `unsure`: it built one, or may have, and the record of which is damaged or gone. */
function builtBy(f: Factory, x: Any): { id: string | null; unsure: boolean } {
  // With a damaged state nobody can tell which draft is its last, but a signed snapshot of its own still names a workflow
  // it built. One that is another play's, workflow's or version's names nothing: then the play itself is named.
  const signed = x.play ? null : signedSnapshot(f, x.ref);
  const id = (readSnapshot(f, x.ref).snap ?? (signed && (signed.play ?? refString(x.ref)) === refString(x.ref) ? signed : null))?.workflowId ?? null;
  const past = x.play?.stage === "publish" || x.play?.stage === "document";
  return { id, unsure: !id && (Boolean(x.broken) || past || ["snapshot.json", "published.json"].some((name) => existsSync(join(playDir(f, x.ref), name)))) };
}

/** The play of this client that built a workflow, or null. */
function playOf(f: Factory, play: PlayRef, workflowId: string): string | null {
  const found = otherPlays(f, play).find((x) => builtBy(f, x).id === workflowId);
  return found ? refString(found.ref) : null;
}

/**
 * Of the client's other live workflows, the ones whose play starts from an audience this play starts from too, or can't
 * be compared with it because a file of either is damaged. Where the damage hides which workflow a play built, the play
 * itself is named, unless every live workflow is known to be another play's.
 */
export function besideLive(f: Factory, ref: PlayRef, live: string[]): Map<string, "audience" | "unreadable"> {
  const mine = reachOf(f, { ref });
  const others = otherPlays(f, ref).map((x) => ({ ...x, ...builtBy(f, x) }));
  const unowned = live.some((id) => !others.some((x) => x.id === id));
  return new Map(others.flatMap((x): [string, "audience" | "unreadable"][] => {
    if (x.id ? !live.includes(x.id) : !(x.unsure && unowned)) return [];
    const theirs = reachOf(f, x);
    const why = x.broken || mine.lost || theirs.lost ? "unreadable" : sameSource(mine, theirs).length ? "audience" : null;
    return why ? [[x.id ?? refString(x.ref), why]] : [];
  }));
}

/**
 * Gate B's "already live" check once more, right before Clay is sent the publish: null when nothing is live that the
 * approval doesn't name. A workflow that went live since is the person's call again, so the play goes back to Gate B.
 */
export function liveBesides(f: Factory, play: PlayState, workflowId: string, approval: Approval | null): { error: string; backToGateB?: true } | null {
  const kept = new Set(approval?.acknowledgedLive?.map((x) => x.id));
  let open: ReturnType<typeof liveSiblings>;
  try {
    open = liveSiblings(f, play, workflowId, "Nothing was published; gw retry checks again.").filter((x) => !kept.has(x.id));
  } catch (e) {
    return { error: (e as Error).message };
  }
  if (!open.length) return null;
  const named = open.map((x) => [playOf(f, play, x.id), describeSibling(x)].filter(Boolean).join(": "));
  if (open.every((x) => x.reasons.every((why) => why === "unreadable"))) return { error: `Not published: ${named.join("; ")} may be live, and the Gate B approval doesn't name ${open.length === 1 ? "it" : "them"}, so both could reach the same people`, backToGateB: true };
  return { error: `Not published: ${named.join("; ")} ${open.length === 1 ? "is" : "are"} live now and ${open.length === 1 ? "wasn't" : "weren't"} when Gate B was approved, so both could reach the same people`, backToGateB: true };
}

// ── What two plays have in common ──

type Entity = "people" | "companies";

/** One audience a play starts from. */
interface Source {
  /** How the gate names it. */
  label: string;
  entity: Entity | null;
  /** What makes it the same audience as another play's: a saved audience, a table, a name, a filter or a query. */
  keys: string[];
  /** How Clay is asked for its records. None: only its keys can be compared. */
  cut?: { id?: string; filter?: unknown; query?: string };
}

/** What a play reaches, from its files as they are now. */
interface Reach {
  sources: Source[];
  destinations: { key: string; label: string }[];
  /** Why its audience isn't known: it has no plan yet, or its plan can't be read. */
  unknown?: string;
  /** Set when that is because a file of it is damaged or gone, for a play that must have had it. */
  lost?: string;
}

const flat = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const filterKey = (entity: string, filter: unknown) => `filter:${entity}:${canonical(normalizeFilterForComparison(filter))}`;

function sourcesOf(f: Factory, ref: PlayRef, prereqs: Prereqs): Source[] {
  const setup = loadSetup(f, ref);
  const found: Source[] = [];
  const add = (s: Source) => {
    const same = found.find((x) => x.keys.some((k) => s.keys.includes(k)));
    if (!same) return void found.push(s);
    same.keys = [...new Set([...same.keys, ...s.keys])];
    same.entity ??= s.entity;
    same.cut = same.cut || s.cut ? { ...s.cut, ...same.cut } : undefined;
  };
  const planned = (a: Prereqs["audiences"][number]): Source => {
    const id = a.id ?? setup?.audiences[a.name];
    return {
      label: a.name,
      entity: a.entityType,
      keys: [`name:${a.entityType}:${flat(a.name)}`, ...(id ? [`id:${id}`] : []), ...(isObject(a.filter) ? [filterKey(a.entityType, a.filter)] : []), ...(a.query ? [`query:${a.query.replace(/\s+/g, " ").trim()}`] : [])],
      ...(isObject(a.filter) || a.query ? { cut: { ...(id ? { id } : {}), ...(isObject(a.filter) ? { filter: a.filter } : {}), ...(a.query ? { query: a.query } : {}) } } : id ? { cut: { id } } : {}),
    };
  };
  const byId = (id: string): Source => ({ label: id, entity: null, keys: [`id:${id}`], cut: { id } });
  for (const a of prereqs.audiences) if ((a.role ?? "source") === "source") add(planned(a));
  const plan = join(playDir(f, ref), "plan.md");
  if (existsSync(plan)) for (const a of planExistingAudiences(readFileSync(plan, "utf8"))) if (a.role === "source") add(byId(a.id));
  // The audience a signal watches is where its people come from, whatever role the plan gives it.
  for (const watched of prereqs.signals.flatMap((s) => (Array.isArray(s.input.segmentIds) ? s.input.segmentIds.map(String) : []))) {
    const name = SIGNAL_AUDIENCE_REF.exec(watched)?.[1];
    const own = name === undefined ? undefined : prereqs.audiences.find((a) => a.name === name);
    if (own) add(planned(own));
    else if (name === undefined) add(byId(watched));
  }
  for (const use of prereqs.existingTables) if (use.startsWith("source:")) add({ label: `table ${use.slice(7)}`, entity: null, keys: [`table:${use.slice(7)}`] });
  return found;
}

function reachOf(f: Factory, x: Any): Reach {
  const { ref } = x;
  const dir = playDir(f, ref);
  let prereqs: Prereqs | null = null;
  let unknown: string | undefined;
  let lost: string | undefined;
  try {
    prereqs = loadPrereqs(dir);
    if (!prereqs) unknown = "it has no plan yet";
    const gone = prereqs ? "plan.md" : "prereqs.json";
    if (!existsSync(join(dir, gone))) {
      const built = builtBy(f, x);
      if (built.id || built.unsure) lost = `its ${gone} is missing`;
    }
  } catch {
    lost = "its prereqs.json can't be read";
  }
  let sources: Source[] = [];
  try {
    if (prereqs) sources = sourcesOf(f, ref, prereqs);
    if (prereqs && !sources.length) unknown = "its plan names no saved audience as its source";
  } catch {
    lost = "its plan can't be read";
  }
  unknown = lost ?? unknown;
  const destinations = new Map<string, string>();
  const to = (text: string) => {
    const table = /\bt_[A-Za-z0-9]+/.exec(text)?.[0];
    // Every play has a run export of its own, so two of them are not the same place.
    if (table) destinations.set(`table:${table}`, `table ${table}`);
    else if (flat(text) && !/^\s*run export\b/i.test(text)) destinations.set(flat(text), text);
  };
  try {
    for (const d of Breakdown.parse(JSON.parse(readFileSync(join(dir, "breakdown.json"), "utf8"))).destinations) to(d);
  } catch {
    /* not decomposed yet: the plan's tables are all there is */
  }
  for (const use of prereqs?.existingTables ?? []) if (use.startsWith("destination:")) to(use.slice(12));
  return { sources, destinations: [...destinations].map(([key, label]) => ({ key, label })), ...(unknown ? { unknown } : {}), ...(lost ? { lost } : {}) };
}

const sameSource = (a: Reach, b: Reach): Source[] => a.sources.filter((x) => b.sources.some((y) => y.keys.some((k) => x.keys.includes(k))));

// ── Counting ──

/** What Clay counted for two plays, kept in `.greenware/overlap/`, where no stage agent writes. Shown only; nothing decides on it. */
interface Count {
  /** Both plays' cuts, the mode and the workspace: a count of anything else is not shown. */
  of: string;
  at: string;
  shared?: number;
  /** An audience was left out, so there may be more. */
  atLeast?: boolean;
  why?: string;
}
interface Counts {
  counts: Record<string, Count>;
  /** When this play's gate last counted: a zero from before that may be out of date. */
  at?: string;
  /** The plays the last counting didn't get to. */
  left?: string[];
  /** The client's published workflows when they were last listed. */
  live?: string[];
}

const countsFile = (f: Factory, ref: PlayRef) => join(f.root, ".greenware", "overlap", ref.client, `${ref.id}.json`);

function countsOf(f: Factory, ref: PlayRef): Counts {
  try {
    const raw: unknown = JSON.parse(readFileSync(countsFile(f, ref), "utf8"));
    return isObject(raw) && isObject(raw.counts) ? (raw as unknown as Counts) : { counts: {} };
  } catch {
    return { counts: {} };
  }
}

/** What says which records an audience holds. Gate A gives one it creates an id, which changes none of them. */
const contentKeys = (s: Source): string[] => (s.keys.some((k) => /^(?:filter|query):/.test(k)) ? s.keys.filter((k) => !k.startsWith("id:")) : [...s.keys]);

const countKey = (f: Factory, client: string, a: Reach, b: Reach) =>
  sha256([f.config.clay, loadClient(f, client).clayWorkspaceId ?? "", ...[a, b].map((r) => canonical(r.sources.map((s) => contentKeys(s).sort()).sort())).sort()]);

/** At one gate, at most this many Clay reads go into counting: the person waits for them. */
const MAX_READS = 30;

type Cut = { entity: Entity; filter?: unknown; query?: string };
type Shared = Omit<Count, "of" | "at">;
/** One free Clay read. */
type Read = (args: string[]) => ClayCallResult;

/**
 * Counts the records this play's audiences share with each of the others'. Free reads, made as a person's. All the
 * others are asked about in one read, and only a group that shares something is split, so thirty plays of which one
 * overlaps take about ten reads. A play it had no reads left for is missing from the answer.
 */
function countShared(call: Read, mine: Reach, others: { of: string; reach: Reach }[]): Map<string, Shared> {
  let reads = 0;
  const ask = (args: string[]) => (reads++, call(args));
  const saved = new Map<string, Cut | null>();
  const read = (id: string) => {
    if (!saved.has(id)) {
      const got = ask(["audiences", "get", id]);
      const a = got.exitCode === 0 && isObject(got.json) ? got.json : null;
      saved.set(id, a && isObject(a.filter) && (a.entityType === "people" || a.entityType === "companies") ? { entity: a.entityType, filter: a.filter } : null);
    }
    return saved.get(id)!;
  };
  const cutsOf = (r: Reach) => {
    const all = r.sources.map((s): Cut | null => (s.cut && (s.cut.filter || s.cut.query) && s.entity ? { entity: s.entity, filter: s.cut.filter, query: s.cut.query } : s.cut?.id ? read(s.cut.id) : null));
    return { cuts: all.filter((c): c is Cut => c !== null), missing: all.includes(null) };
  };
  const count = (args: string[]): number | null => {
    const r = ask(["audiences", "records", "search-count", ...args]);
    const n = r.exitCode === 0 && isObject(r.json) ? r.json.count : null;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const conditions = (query: string) => /\bwhere\s+([\s\S]+)$/i.exec(query)?.[1]?.trim();
  /** The records in any of a play's cuts and in any of the others', asked as a query where every cut has one, else as a filter. */
  const both = (entity: Entity, a: Cut[], b: Cut[]): number | null => {
    if ([...a, ...b].every((c) => c.query)) {
      const any = (cuts: Cut[]) => (cuts.every((c) => conditions(c.query!)) ? [`(${cuts.map((c) => `(${conditions(c.query!)})`).join(" or ")})`] : []);
      const where = [...any(a), ...any(b)];
      const n = count(["--query", `count from ${entity}${where.length ? ` where ${where.join(" and ")}` : ""}`]);
      if (n !== null) return n;
    }
    if (![...a, ...b].every((c) => c.filter)) return null;
    const any = (cuts: Cut[]) => (cuts.length === 1 ? cuts[0]!.filter : { type: "GroupOp", combinationMode: "Or", items: cuts.map((c) => c.filter) });
    const same = canonical(normalizeFilterForComparison(any(a))) === canonical(normalizeFilterForComparison(any(b)));
    return count(["--entity-type", entity, "--filter", JSON.stringify(same ? any(a) : { type: "GroupOp", combinationMode: "And", items: [any(a), any(b)] })]);
  };

  const found = new Map<string, Shared>();
  const own = cutsOf(mine);
  if (!own.cuts.length) {
    for (const x of others) found.set(x.of, { why: "Clay has no filter to count this play's audience by" });
    return found;
  }
  const asked: { of: string; cuts: Cut[]; missing: boolean; n: Partial<Record<Entity, number | null>> }[] = [];
  for (const x of others) {
    if (reads >= MAX_READS) break;
    const { cuts, missing } = cutsOf(x.reach);
    if (!cuts.length) found.set(x.of, { why: "Clay has no filter to count that play's audience by" });
    else if (!cuts.some((c) => own.cuts.some((o) => o.entity === c.entity))) found.set(x.of, { why: "one starts from people and the other from companies" });
    else asked.push({ of: x.of, cuts, missing, n: {} });
  }
  for (const entity of ["people", "companies"] as const) {
    const at = (cuts: Cut[]) => cuts.filter((c) => c.entity === entity);
    const split = (group: typeof asked): void => {
      if (!group.length || reads >= MAX_READS) return;
      const n = both(entity, at(own.cuts), group.flatMap((x) => at(x.cuts)));
      if (group.length === 1 || n === 0) return group.forEach((x) => void (x.n[entity] = n));
      split(group.slice(0, group.length >> 1));
      split(group.slice(group.length >> 1));
    };
    if (at(own.cuts).length) split(asked.filter((x) => at(x.cuts).length));
  }
  for (const x of asked) {
    const wanted = (["people", "companies"] as const).filter((e) => [own.cuts, x.cuts].every((cuts) => cuts.some((c) => c.entity === e)));
    if (wanted.some((e) => x.n[e] === undefined)) continue;
    const shared = wanted.reduce((sum, e) => sum + (x.n[e] ?? 0), 0);
    const partly = own.missing || x.missing || wanted.some((e) => x.n[e] === null) || new Set([...own.cuts, ...x.cuts].map((c) => c.entity)).size > wanted.length;
    if (wanted.every((e) => x.n[e] === null)) found.set(x.of, { why: "Clay couldn't count the records in both" });
    else if (!shared && partly) found.set(x.of, { why: "Clay could count only part of the two audiences, and that part shares none" });
    else found.set(x.of, { shared, ...(partly ? { atLeast: true } : {}) });
  }
  return found;
}

// ── At the gate ──

/** Another workflow play of the client, unfinished or live, and what it has in common with this one. */
interface Beside extends Any {
  /** Its workflow, when the play is finished or damaged: it runs next to this one. */
  live?: string;
  /** It may have a live workflow, and which one can't be read. */
  maybe?: true;
  sources: Source[];
  destinations: string[];
  /** The records in both, or why there is no number. */
  count?: Count;
  uncounted?: string;
  reach: Reach;
  of: string;
  /** It needs no line: a play a person stopped may stay that way for good, and this gate's own count found nothing in both. */
  hidden: boolean;
}

function besides(f: Factory, play: PlayState): { mine: Reach; others: Beside[] } | null {
  // Only a workflow contacts anyone: a segment, a function and a search leave that to the play that uses them.
  if (play.deliverable !== "workflow") return null;
  const mine = reachOf(f, { ref: play, play });
  const own = countsOf(f, play);
  const all = otherPlays(f, play);
  const owned = new Set([{ ref: play, play }, ...all].map((x) => builtBy(f, x).id));
  // Unless every live workflow is known to be another play's.
  const unowned = own.live?.some((id) => !owned.has(id)) ?? true;
  const others = all.flatMap((p): Beside[] => {
    const over = p.play?.status === "done" || p.play?.status === "retired";
    const built = over || p.broken ? builtBy(f, p) : null;
    // A finished play still contacts people while its workflow is published. Clay says whether it is; before it was asked, a done one counts as live.
    const live = built?.id && (own.live ? own.live.includes(built.id) : p.play?.status === "done") ? built.id : null;
    const maybe = Boolean(built?.unsure) && unowned;
    if (over && !live && !maybe) return [];
    const reach: Reach = p.broken ? { sources: [], destinations: [], unknown: p.broken, lost: p.broken } : reachOf(f, p);
    const of = countKey(f, play.client, mine, reach);
    const kept = [own.counts[p.ref.id], countsOf(f, p.ref).counts[play.id]].filter((c) => c !== undefined);
    const count = kept.filter((c) => c.of === of).sort((a, b) => b.at.localeCompare(a.at))[0];
    const uncounted = mine.unknown?.replace(/^its/, "this play's").replace(/^it /, "this play ") ?? reach.unknown ?? count?.why
      ?? (kept.length ? "one of the two plans changed since they were counted" : own.left?.includes(p.ref.id) ? `a gate makes at most ${MAX_READS} Clay reads for this, and starts with this play next time` : "they haven't been counted yet");
    const x: Omit<Beside, "hidden"> = { ...p, ...(reach.lost ? { broken: reach.lost } : {}), reach, of, sources: sameSource(mine, reach), destinations: mine.destinations.filter((d) => reach.destinations.some((y) => y.key === d.key)).map((d) => d.label), ...(live ? { live } : {}), ...(maybe ? { maybe } : {}), ...(!reach.lost && count?.shared !== undefined ? { count } : { uncounted }) };
    return [{ ...x, hidden: p.play?.status === "stopped" && !overlaps(x) && x.count !== undefined && own.at !== undefined && x.count.at >= own.at }];
  });
  const rank = (x: Beside) => (x.count?.shared ? 0 : overlaps(x) ? 1 : x.count ? 3 : 2);
  return { mine, others: others.sort((a, b) => rank(a) - rank(b) || (b.count?.shared ?? 0) - (a.count?.shared ?? 0) || a.ref.id.localeCompare(b.ref.id)) };
}

const overlaps = (x: Pick<Beside, "sources" | "destinations" | "count">): boolean => x.sources.length > 0 || x.destinations.length > 0 || Boolean(x.count?.shared);

const inBoth = (c: Count): string => `${c.atLeast ? "at least " : ""}${c.shared!.toLocaleString("en-US")} record${c.shared === 1 ? "" : "s"} in both`;

/** The client's published workflows, or undefined when Clay can't list them. */
function liveNow(call: Read): string[] | undefined {
  const live: string[] = [];
  for (let cursor: string | undefined, page = 0; ; page++) {
    const r = call(["workflows", "list", ...(cursor ? ["--cursor", cursor] : [])]);
    const got = r.exitCode === 0 && isObject(r.json) && Array.isArray(r.json.data) ? r.json : null;
    if (!got || page === 100) return undefined;
    for (const w of got.data as unknown[]) if (isObject(w) && typeof w.id === "string" && w.publishedSnapshotId) live.push(w.id);
    cursor = (got.data as unknown[]).length && typeof got.cursor === "string" ? got.cursor : undefined;
    if (!cursor) return live;
  }
}

/**
 * Counts the records the play shares with each of the client's other plays, for its gate to show, and returns those that
 * overlap. A count stands until one of the plans changes or it is made again; the plays without one are counted first.
 */
export function countOthers(f: Factory, play: PlayState, call: Read): Beside[] {
  const before = countsOf(f, play);
  const built = otherPlays(f, play).some((x) => (x.broken || x.play?.status === "done" || x.play?.status === "retired") && Object.values(builtBy(f, x)).some(Boolean));
  const live = built ? liveNow(call) : undefined;
  writeJson(countsFile(f, play), { ...before, live });
  const found = besides(f, play);
  if (!found?.others.length) return [];
  // Every one of them, also those the gate has no line for: what they share may have grown since.
  const known = found.mine.unknown ? [] : found.others.filter((x) => !x.reach.unknown);
  // Uncounted before counted, the ones that share nothing yet known before the rest, then the oldest count.
  const order = [...known].sort((a, b) => Number(Boolean(a.count)) - Number(Boolean(b.count)) || Number(overlaps(a)) - Number(overlaps(b)) || (a.count?.at ?? "").localeCompare(b.count?.at ?? ""));
  const shared = countShared(call, found.mine, [...new Map(order.map((x) => [x.of, { of: x.of, reach: x.reach }])).values()]);
  const at = nowIso();
  const counts = { ...before.counts, ...Object.fromEntries(known.flatMap((x) => (shared.has(x.of) ? [[x.ref.id, { of: x.of, at, ...shared.get(x.of)! }]] : []))) };
  writeJson(countsFile(f, play), { counts, at, left: known.filter((x) => !shared.has(x.of)).map((x) => x.ref.id), live });
  return besides(f, play)!.others.filter(overlaps);
}

/** Run when the play reaches a gate: countOthers, as the gate's status message says it ("" when none is known to overlap). Never throws. */
export function overlapNote(f: Factory, play: PlayState): string {
  try {
    const now = countOthers(f, play, (args) => clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay }));
    if (!now.length) return "";
    const named = now.slice(0, 3).map((x) => {
      const about = [x.live ? "live" : "", x.count ? inBoth(x.count) : ""].filter(Boolean);
      return `${refString(x.ref)}${about.length ? ` (${about.join("; ")})` : ""}`;
    });
    return `may reach the same people as ${named.join(", ")}${now.length > 3 ? ` and ${now.length - 3} more` : ""} (gw show ${refString(play)})`;
  } catch (e) {
    return `could not compare this play with ${play.client}'s other plays (${(e as Error).message.split("\n")[0]!.slice(0, 160)})`;
  }
}

/** Lines a gate has for this. Plays that overlap have up to MAX_OVERLAPS, so nothing pushes one of them out. */
const MAX_LINES = 8;
const MAX_OVERLAPS = 20;

/** How many plays one line names. */
const NAMED = 30;
const named = (xs: Beside[], name: (x: Beside) => string = (x) => refString(x.ref)) => `${xs.slice(0, NAMED).map(name).join(", ")}${xs.length > NAMED ? ` and ${xs.length - NAMED} more` : ""}`;

/** Where a play is: what tells the person whether it contacts anyone now. */
const where = (x: Beside): string => (x.live ? `live: ${x.live}` : `${x.play ? `${stageDef(x.play.stage, x.play.deliverable).title}, ${x.play.status.replace("_", " ")}` : "damaged"}${x.maybe ? ", may be live" : ""}`);
const labels = (x: Beside): string => x.sources.map((s) => s.label).join(", ");
const going = (x: Beside): string => (x.destinations.length ? `same destination ${x.destinations.map((d) => `"${d}"`).join(", ")}` : "");
const minute = (at: string): string => at.slice(0, 16).replace("T", " ");

function line(x: Beside): ReviewLine {
  const count = x.broken ? `not compared, because ${x.broken}` : x.count ? `${inBoth(x.count)} source audiences (Clay, ${minute(x.count.at)} UTC)` : `records in both: not known, because ${x.uncounted}`;
  return { text: `  ${refString(x.ref)} (${where(x)}): ${[x.sources.length ? `same source audience ${labels(x)}` : "", going(x), count].filter(Boolean).join("; ")}`, tone: overlaps(x) || !x.count ? "warn" : "dim" };
}

/** Plays that all start from the same audience, on one line. What isn't the same for all of them stands with each name. */
function groupLine(xs: Beside[]): ReviewLine {
  const same = (of: (x: Beside) => string) => xs.every((x) => of(x) === of(xs[0]!));
  const counted = (x: Beside) => (x.count ? inBoth(x.count) : `records in both: not known, because ${x.uncounted}`);
  const [to, count] = [same(going), same(counted)];
  const oldest = xs.map((x) => x.count?.at ?? "").sort()[0]!;
  const all = [`same source audience ${labels(xs[0]!)}`, to ? going(xs[0]!) : "", count ? `${counted(xs[0]!)}${oldest ? ` source audiences (Clay, ${minute(oldest)} UTC)` : ""}` : ""].filter(Boolean);
  return { text: `  ${xs.length} plays with the ${all.join("; ")}: ${named(xs, (x) => `${refString(x.ref)} (${[where(x), to ? "" : going(x), count ? "" : counted(x)].filter(Boolean).join("; ")})`)}`, tone: "warn" };
}

/** Plays on one audience from this many on share a line. */
const GROUP = 3;

/** One row per line, in the order given: a group stands where its first play did. */
function rowsOf(xs: Beside[]): Beside[][] {
  const on = new Map<string, Beside[]>();
  for (const x of xs) if (x.sources.length) on.set(labels(x), [...(on.get(labels(x)) ?? []), x]);
  return xs.flatMap((x) => {
    const group = x.sources.length ? on.get(labels(x))! : [];
    return group.length < GROUP ? [[x]] : group[0] === x ? [group] : [];
  });
}

/** Which plays have a line of their own, and which are only named, or counted, on the last one. */
function listed(others: Beside[]) {
  const all = rowsOf(others);
  const n = Math.max(Math.min(all.filter((r) => overlaps(r[0]!)).length, MAX_OVERLAPS), MAX_LINES);
  const rest = all.slice(n).flat();
  const [over, open] = [rest.filter(overlaps), rest.filter((x) => !overlaps(x) && !x.count)];
  return { rows: all.slice(0, n), rest, over, open, none: rest.length - over.length - open.length };
}

/** Both gates: the client's other plays that are unfinished or live, the ones that overlap first. Reads files only. */
export function overlapLines(f: Factory, play: PlayState): ReviewLine[] {
  let others: Beside[];
  try {
    others = besides(f, play)?.others.filter((x) => !x.hidden) ?? [];
  } catch (e) {
    return [{ text: `Could not compare this play with ${play.client}'s other plays: ${(e as Error).message}`, tone: "warn" }];
  }
  if (!others.length) return [];
  const { rows, rest, over, open, none } = listed(others);
  const more = [over.length ? `${over.length} that overlap${over.length === 1 ? "s" : ""}: ${named(over, (x) => `${refString(x.ref)}${x.count ? ` (${inBoth(x.count)})` : ""}`)}` : "", open.length ? `${open.length} not compared, which may overlap: ${named(open)}` : "", none ? `${none} with no records in both` : ""].filter(Boolean);
  return [
    { text: `${play.client}'s other plays, unfinished or live, and whether they could reach the same people:`, tone: "heading" },
    ...rows.map((r) => (r.length > 1 ? groupLine(r) : line(r[0]!))),
    ...(more.length ? [{ text: `  and ${rest.length} more: ${more.join("; ")}`, tone: over.length || open.length ? ("warn" as const) : ("dim" as const) }] : []),
    { text: "  Destinations are compared as each play wrote them. This list stops nothing: to keep two plays apart, finish or stop one, or reject this one with what to leave out.", tone: "dim" },
  ];
}

/** How overlapFacts names the records two plays share, and what it says without a number: the second when the gate listed them as overlapping anyway. */
export const SHARED = "records shared with ";
export const UNKNOWN = "not known";
export const UNKNOWN_BUT_LISTED = "not known, though the two plays were listed as overlapping";
/** What the list says, without what changes by itself (when it was counted, how far each play is), and each number apart. */
export function overlapFacts(f: Factory, play: PlayState): { plays: unknown; shared: Record<string, string> } {
  const others = besides(f, play)?.others ?? [];
  const { rows, over } = listed(others.filter((x) => !x.hidden));
  // Only numbers the list prints: a line names so many plays and counts the rest.
  const uncounted = new Set([...over.slice(NAMED), ...rows.filter((r) => r.length > 1).flatMap((r) => r.slice(NAMED))]);
  return {
    plays: others.map((x) => [x.ref.id, x.live ?? x.maybe ?? null, x.sources.map((y) => y.label), x.destinations, x.broken ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    shared: Object.fromEntries(others.filter((x) => !x.hidden).map((x) => [`${SHARED}${refString(x.ref)}`, x.count && !uncounted.has(x) ? inBoth(x.count).replace(/ in both$/, "") : overlaps(x) ? UNKNOWN_BUT_LISTED : UNKNOWN])),
  };
}
