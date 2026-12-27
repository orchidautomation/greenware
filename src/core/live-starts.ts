import { type ClayCallResult } from "../clay/clayx.ts";
import { loadResources } from "../clay/resources.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import type { LivePlay } from "./live-plays.ts";
import { liveReader, readTriggers } from "./live-state.ts";
import type { SavedSchedule, Start } from "./pause-record.ts";
import { type PlayRef, refString } from "./play.ts";
import { visible } from "./reasons.ts";

/**
 * Everything that can start a play's workflow, read from Clay now (ORCHID-762). `gw pause`, `gw resume`, `gw check` and
 * a saved opt-out list all ask this, so none of them says "stopped" from memory: a record says what was done, only a
 * read says what is. What can't be read is a problem to report, never an absence.
 */

export const workflowUrl = (id: string) => `https://app.clay.com/workflows/${id}`;
export const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Every string in a value as one safe line: names and prompts come from Clay, and some end up in a terminal. */
export function clean<T>(v: T): T {
  if (typeof v === "string") return visible(v) as T;
  if (Array.isArray(v)) return v.map(clean) as T;
  return v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) as T) : v;
}

export const reason = (r: Pick<ClayCallResult, "exitCode" | "stderr" | "denied">) => (r.denied ?? r.stderr.trim().split("\n").at(-1) ?? "").slice(0, 200) || `exit ${r.exitCode}`;

/** Every string anywhere in a value. */
export function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  return v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
}
/** Whether a graph names a workflow: a call's id is a whole value, bare or prefixed, wherever Clay keeps it. */
const names = (graph: unknown, id: string) => strings(graph).some((x) => x === id || x === `workflow:${id}` || x === `function:${id}`);

export function pages(read: (args: string[]) => unknown, command: string[], max = 1000): { rows: Record<string, unknown>[]; more: boolean } {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < max; i++) {
    const body = read([...command, ...(cursor ? ["--cursor", cursor] : [])]) as { data?: unknown; cursor?: unknown } | undefined;
    if (!Array.isArray(body?.data)) throw new FactoryError(`Clay returned no list for \`clay ${command.slice(0, 3).join(" ")}\``);
    rows.push(...(body.data as Record<string, unknown>[]));
    if (typeof body.cursor !== "string" || !body.cursor) return { rows, more: false };
    if (seen.has(body.cursor)) throw new FactoryError(`Clay repeated a page of \`clay ${command.slice(0, 3).join(" ")}\``);
    seen.add(body.cursor);
    cursor = body.cursor;
  }
  return { rows, more: true };
}

/** A person's reads of one play's workspace, and what they couldn't read or prove. */
export class Reads {
  readonly ref: string;
  readonly client;
  readonly clay;
  /** What could still start the workflow, or couldn't be read. */
  readonly problems: string[] = [];
  /** The ones of `problems` that are a failed read: Clay may answer next time. */
  readonly unread: string[] = [];
  constructor(readonly f: Factory, readonly play: PlayRef, who: string) {
    this.ref = refString(play);
    this.client = loadClient(f, play.client);
    this.clay = liveReader(f, play.client, who);
  }

  failed(what: string): void {
    this.problems.push(what);
    this.unread.push(what);
  }

  /** `what` as a problem instead of an exception, so one unreadable corner never hides the rest of the answer. */
  attempt<T>(what: string, fn: () => T): T | null {
    try {
      return fn();
    } catch (e) {
      this.failed(`${what}: ${(e as Error).message}`);
      return null;
    }
  }
}

export interface Listed {
  id: string;
  name: string;
  /** The versions that run: the published one, and any older one a live trigger is pinned to. */
  versions: string[];
  fn: boolean;
}
export interface Caller extends Listed {
  /** Its steps that have nothing to do with this play. */
  others: string[];
}
export interface Touched {
  id: string;
  name: string;
  own: boolean;
  fn: boolean;
}

/** `string`: published. `null`: Clay says it isn't. `undefined`: Clay left it out, which its help calls unknown. */
export const publishedVersion = (w: { publishedSnapshotId?: unknown } | null | undefined): string | null | undefined =>
  typeof w?.publishedSnapshotId === "string" ? w.publishedSnapshotId : w?.publishedSnapshotId === null ? null : undefined;

/** Every workflow and function that runs in the workspace, with the versions to read. */
export function listLive(s: Reads): { live: Listed[]; unknown: Listed[]; names: Map<string, string>; whole: boolean } {
  const before = s.unread.length;
  const all = new Map<string, { id: string; name: string; published: string | null | undefined; fn: boolean }>();
  for (const w of s.attempt("couldn't list the client's other workflows, so a caller may still start it", () => pages(s.clay.read, ["workflows", "list", "--limit", "200"]).rows) ?? []) {
    if (typeof w.id === "string") all.set(w.id, { id: w.id, name: String(w.name ?? w.id), published: publishedVersion(w), fn: false });
  }
  for (const fn of s.attempt("couldn't list the client's functions, so one that calls it may still start it", () => pages(s.clay.read, ["functions", "list", "--limit", "100"]).rows) ?? []) {
    const wf = typeof fn.id === "string" && fn.kind === "workflow_function" ? fn.id.replace(/^workflow:/, "") : null;
    if (!wf) continue;
    const known = all.get(wf);
    if (known) known.fn = true;
    else all.set(wf, { id: wf, name: String(fn.name ?? wf), published: undefined, fn: true });
  }
  // A trigger can be pinned to an older version than the published one, which may call something else.
  const pinned = new Map<string, Set<string>>();
  for (const t of s.attempt("couldn't list the workspace's live triggers, so one pinned to an older version may still start it", () => pages(s.clay.read, ["workflows", "triggers", "list", "--scope", "live"]).rows) ?? []) {
    const at = t.reactionSettings as { workflowId?: unknown; snapshotId?: unknown } | undefined;
    if (typeof at?.workflowId === "string" && typeof at.snapshotId === "string") pinned.set(at.workflowId, (pinned.get(at.workflowId) ?? new Set()).add(at.snapshotId));
    if (typeof at?.workflowId === "string" && !all.has(at.workflowId)) all.set(at.workflowId, { id: at.workflowId, name: at.workflowId, published: undefined, fn: false });
  }
  const whole = s.unread.length === before;
  const unknown: Listed[] = [];
  const live = [...all.values()].flatMap((w): Listed[] => {
    let { published } = w;
    if (published === undefined) {
      const failures = s.unread.length;
      const got = s.attempt(`couldn't read whether "${w.name}" (${w.id}) is live, and it may call this one`, () => s.clay.tryRead(["workflows", "get", w.id]) as { publishedSnapshotId?: unknown } | null);
      if (got) published = publishedVersion(got);
      if (got && published === undefined) s.failed(`Clay doesn't say whether "${w.name}" (${w.id}) is live, and it may call this one`);
      if (s.unread.length > failures) unknown.push({ id: w.id, name: w.name, versions: [], fn: w.fn });
    }
    const versions = [...new Set([...(published ? [published] : []), ...(pinned.get(w.id) ?? [])])];
    return versions.length ? [{ id: w.id, name: w.name, versions, fn: w.fn }] : [];
  });
  return { live, unknown, names: new Map([...all.values()].map((w) => [w.id, w.name])), whole };
}

/** The live workflows with the graph of each version that runs. */
export interface LiveMap {
  live: Listed[];
  graphs: ReadonlyMap<string, unknown[]>;
  /** Live, or maybe live, with a version whose steps couldn't be read. */
  unread: ReadonlySet<string>;
  /** The name of every workflow Clay lists, published or not. */
  names: ReadonlyMap<string, string>;
  /** Clay listed every workflow, function and pinned trigger. */
  whole: boolean;
}
const graphReads = (live: Listed[]) => live.flatMap((w) => w.versions.map((v) => ({ w, args: ["workflows", "snapshots", "get", w.id, v] })));
function mapOf(s: Reads, { live, unknown, names, whole }: ReturnType<typeof listLive>, answers: ClayCallResult[]): LiveMap {
  const graphs = new Map<string, unknown[]>();
  const unread = new Set(unknown.map((w) => w.id));
  graphReads(live).forEach(({ w }, i) => {
    const r = answers[i]!;
    if (r.exitCode === 0 && r.json) graphs.set(w.id, [...(graphs.get(w.id) ?? []), r.json]);
    else {
      unread.add(w.id);
      s.failed(`couldn't read the live workflow "${w.name}" (${w.id}), which may call it: ${reason(r)}`);
    }
  });
  return { live: [...live, ...unknown.filter((w) => !live.some((x) => x.id === w.id))], graphs, unread, names, whole };
}
export async function readMap(s: Reads): Promise<LiveMap> {
  const listed = listLive(s);
  return mapOf(s, listed, await s.clay.readAll(graphReads(listed.live).map((x) => x.args)));
}
export function readMapSync(s: Reads): LiveMap {
  const listed = listLive(s);
  return mapOf(s, listed, graphReads(listed.live).map((x) => s.clay.call(x.args)));
}

/** Every other live workflow and function that calls this one, directly or through another. */
export function callersOf(s: Reads, map: LiveMap, id: string): Caller[] {
  const callers = new Map<string, Listed>();
  const targets = [id];
  // A caller's callers count too: `targets` grows while it is walked.
  for (const t of targets) for (const w of map.live) if (w.id !== id && !callers.has(w.id) && names(map.graphs.get(w.id), t)) {
    // A function is told from a workflow by its type, which the lists leave out.
    const got = w.fn ? null : s.attempt(`couldn't read "${w.name}" (${w.id}), which calls it`, () => s.clay.read(["workflows", "get", w.id]) as { type?: unknown });
    callers.set(w.id, { ...w, fn: w.fn || got?.type === "subworkflow" });
    targets.push(w.id);
  }
  return [...callers.values()].map((w) => {
    const nodes = (map.graphs.get(w.id) ?? []).flatMap((g) => (g as { nodes?: unknown[] }).nodes ?? []) as Array<{ id?: unknown; name?: unknown } | null>;
    return { ...w, others: [...new Set(nodes.filter((n) => !targets.some((t) => names(n, t))).map((n) => String(n?.name ?? n?.id ?? "a step")))] };
  });
}

/** Every live workflow this one runs, itself included, and any of `also` it calls. `unread`: one of them whose steps couldn't be read. */
export function reachedFrom(map: LiveMap, id: string, also: Iterable<string> = []): { ids: Set<string>; unread: string[] } {
  const known = new Set([...map.live.map((w) => w.id), ...also]);
  const ids = new Set([id]);
  const unread: string[] = [];
  for (const at of ids) {
    if (map.unread.has(at)) unread.push(map.live.find((w) => w.id === at)?.name ?? at);
    for (const to of known) if (names(map.graphs.get(at), to)) ids.add(to);
  }
  return { ids, unread };
}

/**
 * Every workflow with a live trigger that a signal's events (`sig_…`, not the signal's own td_ id) or a saved audience
 * starts. Both of Clay's lists count, as in readTriggers. Clay lists no signal's id with a trigger, so that is read from
 * the trigger itself; one deleted in the draft, or edited there, may still listen to it, so it counts.
 */
export function startedBy(s: Reads, id: string, kind: "signal" | "audience"): Set<string> {
  const out = new Set<string>();
  const asked = new Set<string>();
  for (const scope of [["--scope", "live"], []]) {
    for (const t of pages(s.clay.read, ["workflows", "triggers", "list", ...scope]).rows) {
      const wf = (t.reactionSettings as { workflowId?: unknown } | undefined)?.workflowId;
      if (t.status === "paused" || t.status === "draft") continue;
      if (typeof wf !== "string" || typeof t.id !== "string") throw new FactoryError("Clay listed a live trigger without its workflow");
      if (out.has(wf)) continue;
      if (strings(t.settings).some((x) => mentions(x, id))) out.add(wf);
      else if (kind === "signal" && t.triggerType === "audience_signal" && !asked.has(t.id)) {
        asked.add(t.id);
        const got = s.clay.tryRead(["workflows", "triggers", "get", t.id]) as { signalId?: unknown } | null;
        if (typeof got?.signalId !== "string" || got.signalId === id || t.hasUnpublishedChanges === true) out.add(wf);
      }
    }
  }
  return out;
}

/** Every trigger of a workflow that is live or paused. `ours`: live, so stopping it would be this pause's doing. */
export function readStarts(s: Reads, w: Touched): Start[] {
  const triggers = s.attempt(`couldn't read the triggers of "${w.name}" (${w.id})`, () => readTriggers(s.clay.read, w.id)) ?? [];
  return triggers.filter((t) => t.status !== "draft").map((t) => {
    if (t.status !== "live" && t.status !== "paused") s.problems.push(`the ${t.triggerType} trigger ${t.id} of "${w.name}" is "${t.status}", which Greenware doesn't know`);
    return { kind: "trigger" as const, id: t.id, label: t.triggerType, workflowId: w.id, workflowName: w.name, own: w.own, ours: t.status === "live" };
  });
}

/** The play that made each schedule, from the client's registry. */
export function scheduleOwners(s: Reads): Map<string, string | null> {
  const listed = s.attempt("couldn't read which Clay schedules are this play's own", () => loadResources(s.f, s.client)) ?? [];
  return new Map(listed.filter((r) => r.kind === "schedule").map((r) => [r.id, r.play]));
}

/** What an agent on a schedule is told, and when: what resume compares. */
export const savedSchedule = (x: Record<string, unknown>): SavedSchedule => ({ id: String(x.id), name: String(x.name ?? ""), prompt: String(x.prompt ?? ""), scheduleConfig: x.scheduleConfig ?? null, permissionMode: String(x.permissionMode ?? "") });

export interface FoundSchedule {
  start: Start;
  saved: SavedSchedule;
  /** resources.json lists it as this play's, and its instructions don't name the play's workflow: that file isn't signed, so a person is asked. */
  unnamed?: true;
  /** A task of it is under way now, whatever the schedule's own status. */
  running: boolean;
}

const bounded = (needle: string, inside: string, flags = "") => new RegExp(`(?<!${inside})${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${inside})`, flags);
/** Whether a text holds this exact id, not a longer one that starts with it. */
export const mentions = (text: string, id: string) => bounded(id, "[A-Za-z0-9_-]").test(text);
/** Whether a text names a workflow the way a person would write it. A single short word is too common to mean one. */
export const says = (text: string, name: string, least = 8) => (name.trim().length >= least || /\s/.test(name.trim())) && bounded(name.trim(), "[\\p{L}\\p{N}]", "iu").test(text);

/** Clay agent schedules the play made, or whose instructions name one of the workflows. Clay lists only the ones this login made. */
export function readSchedules(s: Reads, touched: Touched[], owners: ReadonlyMap<string, string | null>): FoundSchedule[] {
  const rows = s.attempt("couldn't list the Clay schedules that may start it", () => pages(s.clay.read, ["schedules", "list"]).rows) ?? [];
  return rows.flatMap((x) => {
    if (typeof x.id !== "string") return [];
    const listed = owners.get(x.id) === s.ref;
    const prompt = String(x.prompt ?? "");
    // Its own only when both say so: anyone can edit resources.json, and only its own is paused without asking.
    const own = listed && touched.some((t) => t.own && mentions(prompt, t.id));
    const w = (own ? touched.find((t) => t.own) : undefined) ?? touched.find((t) => mentions(JSON.stringify(x), t.id)) ?? touched.find((t) => says(prompt, t.name)) ?? (listed ? touched.find((t) => t.own) : undefined);
    const running = !!x.currentTask;
    if (!w || (x.status === "completed" && !running)) return [];
    if (!["active", "paused", "completed"].includes(String(x.status))) s.problems.push(`the Clay schedule "${String(x.name ?? x.id)}" (${x.id}) is "${String(x.status)}", which Greenware doesn't know`);
    return [{ start: { kind: "schedule" as const, id: x.id, label: String(x.name || "Clay schedule"), workflowId: w.id, workflowName: w.name, own, ours: x.status === "active" }, saved: savedSchedule(x), running, ...(listed && !own ? { unnamed: true as const } : {}) }];
  });
}

/** Starts no trigger list shows, and Clay gives no command to stop. `callers`: what the read-back said of the workflows that call a function. */
export function otherStarts(s: Reads, touched: Touched[], own: Touched, callers: string, off = false): void {
  const sync = s.attempt("couldn't list the routines the API may start", () => pages(s.clay.read, ["routines", "list", "--filter", "mode=sync", "--limit", "100"]).rows) ?? [];
  for (const w of touched) {
    const id = `workflow:${w.id}`;
    const routine = s.attempt(`couldn't read whether "${w.name}" is registered as a routine`, () => s.clay.tryRead(["routines", "get", id]));
    if (routine || sync.some((x) => x.id === id)) s.problems.push(`"${w.name}" is registered as a Clay routine, so an API call or a Clay agent may still start it, and Clay has no command to pause a routine. Remove it from Routines in Clay, or stop whatever calls it`);
    if (w.fn && w.own && off) s.problems.push(`"${w.name}" is an unpublished function; not confirmed that a Clay table or an agent can't still call it`);
    else if (w.fn) s.problems.push(`"${w.name}" is a function: a Clay table, an agent or a person can still call it, and Clay has no command to pause a function or list its callers. ${w.id === own.id ? `${callers}Unpublish it in Clay to stop the rest` : "Unpublish it in Clay to be sure"}: ${workflowUrl(w.id)}`);
  }
}

export const startName = (x: Start) => visible(`${x.kind === "schedule" ? `Clay schedule "${x.label}"` : `${x.label} trigger`} (${x.id})${x.own ? "" : x.kind === "schedule" ? `, which names "${x.workflowName}"` : ` of "${x.workflowName}"`}`);

/** What can start a live play right now, for something that only reads. */
export interface StartsNow {
  /** Live this moment. */
  live: Start[];
  /** What Clay has no switch for (a function, a routine), and what couldn't be read. */
  problems: string[];
  unread: string[];
  /** Clay says it isn't published. Whether anything can still start it then is a guess until it is tried in Clay, so it is never called stopped for that alone. */
  unpublished: boolean;
}

/** `map` is read once for all of a client's plays. */
export function startsNow(f: Factory, live: LivePlay, map: () => { map: LiveMap; problems: string[]; unread: string[] }, who: string): StartsNow {
  const s = new Reads(f, live.play, who);
  const shared = map();
  s.problems.push(...shared.problems);
  s.unread.push(...shared.unread);
  const own: Touched = { id: live.workflowId, name: live.ref, own: true, fn: live.kind === "function" };
  const touched = [own, ...callersOf(s, shared.map, own.id).map((w) => ({ id: w.id, name: w.name, own: false, fn: w.fn }))];
  // Every list was read, and Clay says it isn't published.
  const unpublished = shared.map.whole && !shared.map.live.some((w) => w.id === own.id);
  const found = [...touched.flatMap((w) => readStarts(s, w)), ...readSchedules(s, touched, scheduleOwners(s)).map((x) => x.start)].filter((x) => x.ours);
  let started = found;
  if (unpublished) {
    // What only its draft calls live: nobody has confirmed whether that starts anything.
    const serving = new Set((s.attempt(`couldn't read the published triggers of "${own.name}" (${own.id})`, () => readTriggers(s.clay.read, own.id, false)) ?? []).filter((t) => t.status === "live").map((t) => t.id));
    const draft = found.filter((x) => x.kind === "trigger" && x.own && !serving.has(x.id));
    started = found.filter((x) => !draft.includes(x));
    if (draft.length) s.problems.push(`unpublished; not confirmed that its live trigger${draft.length === 1 ? "" : "s"} can't start it (${draft.map((x) => `${x.label} ${x.id}`).join(", ")})`);
  }
  otherStarts(s, touched, own, "", unpublished);
  return { live: started, problems: [...new Set(s.problems)], unread: [...new Set(s.unread)], unpublished };
}

/** One reading of the client's live workflows, made the first time it is asked for. */
export function sharedMap(f: Factory, play: PlayRef, who: string): () => { map: LiveMap; problems: string[]; unread: string[] } {
  let got: { map: LiveMap; problems: string[]; unread: string[] } | undefined;
  return () => {
    if (!got) {
      const s = new Reads(f, play, who);
      got = { map: readMapSync(s), problems: s.problems, unread: s.unread };
    }
    return got;
  };
}
