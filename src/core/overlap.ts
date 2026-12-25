/**
 * Two plays of one client must not reach the same people by accident (ORCHID-766). Three things keep them apart:
 * - `publishInTurn` + `liveBesides`: a client's workflows publish one at a time, and each looks again at what is live
 *   right before it does. Gate B's own check is only as new as the approval.
 * - `overlapNote` + `overlapLines`: both gates list the client's other unfinished plays, with what each has in common
 *   with this one, and the number of records in both audiences where Clay can count it (a free read).
 * What can't be compared or counted is said on the gate, never left out, and never refuses anything.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { acquireLease, newRunId } from "./lease.ts";
import { describeSibling, liveSiblings } from "./live-workflows.ts";
import { stageDef } from "./pipeline.ts";
import { listPlays, loadPlay, type PlayRef, playDir, refString, setStatus } from "./play.ts";
import type { ReviewLine } from "./review.ts";
import { type Approval, Breakdown, type PlayState, type Prereqs, SIGNAL_AUDIENCE_REF } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { planExistingAudiences } from "./validate.ts";
import { normalizeFilterForComparison } from "./workspace.ts";

// ── Publishing, one at a time ──

/** How long Publish waits for another play of the client. A publish is a handful of Clay calls; one that takes longer is stuck. */
const TURN_MS = 10 * 60_000;

/**
 * Run `publish` as the only one publishing for this client. The lock is a lease (lease.ts) under a name no play can
 * have, so one left by a process that died is taken over. `held`: whether this run still owns the play.
 */
export async function publishInTurn(f: Factory, play: PlayState, run: { signal: AbortSignal; held: () => boolean; waitMs?: number }, publish: () => PlayState): Promise<PlayState> {
  const until = Date.now() + (run.waitMs ?? TURN_MS);
  for (let waiting = false; ; ) {
    const turn = acquireLease(f, { client: play.client, id: ".publish" }, newRunId());
    if (!("busy" in turn)) {
      try {
        return publish();
      } finally {
        turn.release();
      }
    }
    if (!run.held()) return loadPlay(f, play);
    if (run.signal.aborted) return setStatus(f, play, "ready", "Interrupted: gw was stopped while Publish waited for its turn; gw run resumes");
    if (Date.now() >= until) {
      return setStatus(f, play, "blocked", `Publish: another play of ${play.client} has been publishing since ${turn.busy.startedAt} (pid ${turn.busy.pid} on ${turn.busy.host}), and one publishes at a time. Nothing was published; once it's done, gw retry ${refString(play)}`);
    }
    if (!waiting) play = setStatus(f, play, "running", `Waiting for another play of ${play.client} to finish publishing`);
    waiting = true;
    await Bun.sleep(200);
  }
}

/** The play of this client that built a workflow, or null. */
function playOf(f: Factory, client: string, workflowId: string): string | null {
  const found = listPlays(f, client).find((p) => {
    try {
      return p.deliverable === "workflow" && snapshotOf(f, p)?.workflowId === workflowId;
    } catch {
      return false;
    }
  });
  return found ? refString(found) : null;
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
  const named = open.map((x) => [playOf(f, play.client, x.id), describeSibling(x)].filter(Boolean).join(": "));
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

function reachOf(f: Factory, ref: PlayRef): Reach {
  const dir = playDir(f, ref);
  let prereqs: Prereqs | null = null;
  let unknown: string | undefined;
  try {
    prereqs = loadPrereqs(dir);
    if (!prereqs) unknown = "it has no plan yet";
  } catch {
    unknown = "its plan can't be read";
  }
  let sources: Source[] = [];
  try {
    if (prereqs) sources = sourcesOf(f, ref, prereqs);
    if (prereqs && !sources.length) unknown = "its plan names no saved audience as its source";
  } catch {
    unknown = "its plan can't be read";
  }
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
  return { sources, destinations: [...destinations].map(([key, label]) => ({ key, label })), ...(unknown ? { unknown } : {}) };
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

const countsFile = (f: Factory, ref: PlayRef) => join(f.root, ".greenware", "overlap", ref.client, `${ref.id}.json`);

function countsOf(f: Factory, ref: PlayRef): Record<string, Count> {
  try {
    const raw: unknown = JSON.parse(readFileSync(countsFile(f, ref), "utf8"));
    return isObject(raw) ? (raw as Record<string, Count>) : {};
  } catch {
    return {};
  }
}

const countKey = (f: Factory, client: string, a: Reach, b: Reach) =>
  sha256([f.config.clay, loadClient(f, client).clayWorkspaceId ?? "", ...[a, b].map((r) => canonical(r.sources.map((s) => [...s.keys].sort()).sort())).sort()]);

/** At one gate, at most this many other plays are counted: each count is a Clay call the person waits for. */
const MAX_COUNTED = 10;

/** Counts the records two plays' audiences share. Free reads, made as a person's. Never throws: what went wrong is the answer. */
function counter(f: Factory, play: PlayState) {
  const options = { factory: f, client: loadClient(f, play.client), stage: "human" as const, play, mode: f.config.clay };
  const saved = new Map<string, { entity: Entity; filter: unknown } | null>();
  const read = (id: string) => {
    if (!saved.has(id)) {
      const got = clayx(["audiences", "get", id], options);
      const a = got.exitCode === 0 && isObject(got.json) ? got.json : null;
      saved.set(id, a && isObject(a.filter) && (a.entityType === "people" || a.entityType === "companies") ? { entity: a.entityType, filter: a.filter } : null);
    }
    return saved.get(id)!;
  };
  const cutsOf = (r: Reach) => r.sources.map((s) => {
    if (s.cut && (s.cut.filter || s.cut.query) && s.entity) return { entity: s.entity, filter: s.cut.filter, query: s.cut.query };
    const a = s.cut?.id ? read(s.cut.id) : null;
    return a ? { entity: a.entity, filter: a.filter, query: undefined } : null;
  });
  const count = (args: string[]): number | null => {
    const r = clayx(["audiences", "records", "search-count", ...args], options);
    const n = r.exitCode === 0 && isObject(r.json) ? r.json.count : null;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  type Cut = NonNullable<ReturnType<typeof cutsOf>[number]>;
  const conditions = (query: string) => /\bwhere\s+([\s\S]+)$/i.exec(query)?.[1]?.trim();
  /** The records in any of a play's cuts and in any of the other's, asked as a query where every cut has one, else as a filter. */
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
  return (mine: Reach, theirs: Reach): Omit<Count, "of" | "at"> => {
    const [all, allOther] = [cutsOf(mine), cutsOf(theirs)];
    const [a, b] = [all, allOther].map((cuts) => cuts.filter((c): c is Cut => c !== null)) as [Cut[], Cut[]];
    if (!a.length || !b.length) return { why: `Clay has no filter to count ${!a.length ? "this play's" : "that play's"} audience by` };
    let shared = 0;
    let left = a.length < all.length || b.length < allOther.length;
    let counted = false;
    for (const entity of ["people", "companies"] as const) {
      const [x, y] = [a.filter((c) => c.entity === entity), b.filter((c) => c.entity === entity)];
      if (x.length !== y.length && (!x.length || !y.length)) left = true;
      if (!x.length || !y.length) continue;
      const n = both(entity, x, y);
      if (n === null) return { why: "Clay couldn't count the records in both" };
      shared += n;
      counted = true;
    }
    if (!counted) return { why: "one starts from people and the other from companies" };
    return { shared, ...(left ? { atLeast: true } : {}) };
  };
}

// ── At the gate ──

/** Every other unfinished workflow play of the client, and what it has in common with this one. */
interface Beside {
  play: PlayState;
  sources: Source[];
  destinations: string[];
  /** The records in both, or why there is no number. */
  count?: Count;
  uncounted?: string;
}

function besides(f: Factory, play: PlayState): { mine: Reach; others: Array<Beside & { reach: Reach; of: string }> } | null {
  // Only a workflow contacts anyone: a segment, a function and a search leave that to the play that uses them.
  if (play.deliverable !== "workflow") return null;
  const mine = reachOf(f, play);
  const own = countsOf(f, play);
  const others = listPlays(f, play.client)
    .filter((p) => p.id !== play.id && p.deliverable === "workflow" && p.status !== "done" && p.status !== "retired")
    .map((p) => {
      const reach = reachOf(f, p);
      const of = countKey(f, play.client, mine, reach);
      const count = [own[p.id], countsOf(f, p)[play.id]].filter((c) => c?.of === of).sort((a, b) => b!.at.localeCompare(a!.at))[0];
      const uncounted = mine.unknown?.replace(/^its/, "this play's").replace(/^it /, "this play ") ?? reach.unknown ?? count?.why;
      return { play: p, reach, of, sources: sameSource(mine, reach), destinations: mine.destinations.filter((d) => reach.destinations.some((x) => x.key === d.key)).map((d) => d.label), ...(count?.shared !== undefined ? { count } : {}), ...(count?.shared === undefined && uncounted ? { uncounted } : {}) };
    })
    // A play a person stopped may stay that way for good: it is worth a line only for what it is known to share.
    .filter((x) => x.play.status !== "stopped" || overlaps(x));
  const rank = (x: Beside) => (overlaps(x) ? 0 : x.count ? 2 : 1);
  return { mine, others: others.sort((a, b) => rank(a) - rank(b) || a.play.id.localeCompare(b.play.id)) };
}

const overlaps = (x: Beside): boolean => x.sources.length > 0 || x.destinations.length > 0 || Boolean(x.count?.shared);

const inBoth = (c: Count): string => `${c.atLeast ? "at least " : ""}${c.shared!.toLocaleString("en-US")} record${c.shared === 1 ? "" : "s"} in both`;

/**
 * Run when the play reaches a gate: counts the records it shares with each other unfinished play, for the gate to show,
 * and returns the plays that overlap for the gate's status message ("" when none is known to). Never throws.
 */
export function overlapNote(f: Factory, play: PlayState): string {
  try {
    const found = besides(f, play);
    if (!found?.others.length) return "";
    const shared = counter(f, play);
    const counts: Record<string, Count> = {};
    for (const x of found.others.filter((o) => !found.mine.unknown && !o.reach.unknown).slice(0, MAX_COUNTED)) counts[x.play.id] = { of: x.of, at: nowIso(), ...shared(found.mine, x.reach) };
    writeJson(countsFile(f, play), counts);
    const now = besides(f, play)!.others.filter(overlaps);
    if (!now.length) return "";
    const named = now.slice(0, 3).map((x) => `${refString(x.play)}${x.count ? ` (${inBoth(x.count)})` : ""}`);
    return `may reach the same people as ${named.join(", ")}${now.length > 3 ? ` and ${now.length - 3} more` : ""}, not finished yet either (gw show ${refString(play)})`;
  } catch (e) {
    return `could not compare this play with ${play.client}'s other unfinished plays (${(e as Error).message.split("\n")[0]!.slice(0, 160)})`;
  }
}

const MAX_LINES = 8;

/** Both gates: the client's other unfinished plays, the ones that overlap first. Reads files only. */
export function overlapLines(f: Factory, play: PlayState): ReviewLine[] {
  let found: ReturnType<typeof besides>;
  try {
    found = besides(f, play);
  } catch (e) {
    return [{ text: `Could not compare this play with ${play.client}'s other unfinished plays: ${(e as Error).message}`, tone: "warn" }];
  }
  if (!found?.others.length) return [];
  const line = (x: Beside): ReviewLine => {
    const same = [
      x.sources.length ? `same source audience ${x.sources.map((s) => s.label).join(", ")}` : "",
      x.destinations.length ? `same destination ${x.destinations.map((d) => `"${d}"`).join(", ")}` : "",
    ].filter(Boolean);
    const count = x.count ? `${inBoth(x.count)} source audiences (Clay, ${x.count.at.slice(0, 16).replace("T", " ")} UTC)` : `records in both: not known, because ${x.uncounted ?? "they weren't counted since one of the two plans was written"}`;
    return { text: `  ${refString(x.play)} (${stageDef(x.play.stage, x.play.deliverable).title}, ${x.play.status.replace("_", " ")}): ${[...same, count].join("; ")}`, tone: overlaps(x) || !x.count ? "warn" : "dim" };
  };
  const more = found.others.length - MAX_LINES;
  return [
    { text: `${play.client}'s other unfinished plays, and whether they could reach the same people:`, tone: "heading" },
    ...found.others.slice(0, MAX_LINES).map(line),
    ...(more > 0 ? [{ text: `  and ${more} more: gw status` }] : []),
    { text: "  Destinations are compared as each play wrote them. Nothing here stops the play: to keep two apart, finish or stop one, or reject this one with what to leave out.", tone: "dim" },
  ];
}
