import { rmSync } from "node:fs";
import { userInfo } from "node:os";
import { clayx, clayErrorCode, type ClayCallResult, notFound } from "../clay/clayx.ts";
import { workflowOwner } from "../clay/actions.ts";
import { type LivePause, pauseArgs } from "../clay/live-pause.ts";
import { loadResources } from "../clay/resources.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import { canonical } from "./integrity.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { pauseTarget } from "./live-plays.ts";
import { graphChanges, liveReader, readLiveState, readSnapshotGraph, readTriggers, snapshotGraph, stateChanges } from "./live-state.ts";
import { loadPause, type LiveState, otherPauses, pausePath, type PauseRecord, savePause, type Start } from "./pause-record.ts";
import { loadPlay, type PlayRef, refString } from "./play.ts";
import { printable, shellArg } from "./printable.ts";
import { refuseInStage } from "./questions.ts";
import { snapshotOf } from "./snapshot.ts";
import { suppressionListDrift } from "./suppression.ts";

/**
 * `gw pause` and `gw resume` (ORCHID-762). Pausing is the one change to a client's live workflow a person makes in a
 * single step, so it is built to be believed: it stops every start of the play's own, reads each one back, and says
 * plainly when something could still start the workflow. Another live workflow that calls it may do other work for the
 * client, so it is stopped only when a person says yes to that one by name. Clay has no command that unpublishes a workflow, and no
 * switch on a function, a routine or a table column: those are named as what is left, never counted as stopped.
 */

/** Statuses of a run that will still do something. */
const UNFINISHED = ["pending", "running", "waiting"];
/** Pages of unfinished runs counted before the answer is "at least". */
const RUN_PAGES = 10;
const workflowUrl = (id: string) => `https://app.clay.com/workflows/${id}`;

/** What keeps going after a pause, and how a person stops it. */
export interface StillRunning {
  what: string;
  stop: string;
}

/** Something else that can still start the workflow, and does other work: stopped only on a person's yes to this one. */
export interface AlsoStarts {
  kind: "workflow" | "schedule";
  /** What `--also` takes. */
  id: string;
  name: string;
  /** The play it belongs to, when Greenware knows. */
  play: string | null;
  /** What would be paused. */
  starts: Start[];
  /** What else stops with it. */
  stops: string;
}

export interface PauseOptions {
  say?: (line: string) => void;
  /** Ids the person already named with `--also`. */
  also?: readonly string[];
  /** Puts one to the person. Without it nobody is there to ask, so each is left running. */
  ask?: (x: AlsoStarts) => Promise<boolean>;
}

export interface PauseResult {
  ref: string;
  workflowId: string;
  name: string;
  url: string;
  /** Nothing that could be paused is still live, and nothing else Greenware knows of can start it. */
  proven: boolean;
  /** Stopped by this run. */
  stopped: Start[];
  /** Found paused already. `ours` ones are an earlier gw pause's. */
  already: Start[];
  problems: string[];
  still: StillRunning[];
  /** Can still start it, and left running: nobody said yes to stopping it. */
  also: AlsoStarts[];
  /** The command that stops exactly those too. */
  alsoCommand: string | null;
  /** Ids given with `--also` that don't start it, so nothing was done to them. */
  unused: string[];
}

interface Listed {
  id: string;
  name: string;
  publishedSnapshotId: string | null;
  fn: boolean;
}
interface Caller extends Listed {
  /** Its steps that have nothing to do with this play. */
  others: string[];
}

const reason = (r: Pick<ClayCallResult, "exitCode" | "stderr" | "denied">) => (r.denied ?? r.stderr.trim().split("\n").at(-1) ?? "").slice(0, 200) || `exit ${r.exitCode}`;

/** The request Clay holds a change under when the workspace asks for approval. */
function heldAs(r: Pick<ClayCallResult, "stderr">): string | null {
  return clayErrorCode(r.stderr.trim().split("\n").at(-1) ?? "") === "approval_required" ? (/\baar_[A-Za-z0-9_]+/.exec(r.stderr)?.[0] ?? "a request in Clay") : null;
}

/** Every string anywhere in a value. */
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  return v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
}
/** Whether a graph names a workflow: a call's id is a whole value, bare or prefixed, wherever Clay keeps it. */
const names = (graph: unknown, id: string) => strings(graph).some((x) => x === id || x === `workflow:${id}` || x === `function:${id}`);

function pages(read: (args: string[]) => unknown, command: string[], max = 1000): { rows: Record<string, unknown>[]; more: boolean } {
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

class Session {
  readonly ref: string;
  readonly client;
  readonly clay;
  readonly problems: string[] = [];
  readonly still: StillRunning[] = [];
  constructor(readonly f: Factory, readonly play: PlayRef, readonly who: "gw pause" | "gw resume") {
    this.ref = refString(play);
    this.client = loadClient(f, play.client);
    this.clay = liveReader(f, play.client, who);
  }

  /** The login's workspace is the client's pinned one. clayx checks it before every change too; this says so even when there is nothing to change. */
  confirmWorkspace(): string {
    const pinned = this.client.clayWorkspaceId;
    if (!pinned) throw new FactoryError(`${this.play.client} has no pinned Clay workspace, so ${this.who} can't tell whose workflow it would change. Nothing was changed: gw client login ${this.play.client}`);
    const at = (this.clay.read(["whoami"]) as { workspace?: { id?: unknown } } | undefined)?.workspace?.id;
    if (at !== pinned) throw new FactoryError(`the Clay login is in workspace ${String(at ?? "(unknown)")}, but ${this.play.client} is pinned to ${pinned}. Nothing was changed: gw client login ${this.play.client}`);
    return pinned;
  }

  send(action: LivePause["action"], s: Start): ClayCallResult {
    return clayx(pauseArgs(s.kind, action, s.id), { factory: this.f, client: this.client, stage: "human", play: this.play, mode: this.f.config.clay, livePause: { action } });
  }

  /** `what` as a problem instead of an exception, so one unreadable corner never hides the rest of the answer. */
  attempt<T>(what: string, fn: () => T): T | null {
    return this.caught(fn, (why) => this.problems.push(`${what}: ${why}`));
  }

  /** The same for what a pause doesn't stop anyway: not knowing is said there, and doesn't make the pause unproven. */
  look<T>(what: string, fn: () => T): T | null {
    return this.caught(fn, (why) => this.still.push({ what: `${what} (${why})`, stop: "check it in Clay" }));
  }

  private caught<T>(fn: () => T, tell: (why: string) => void): T | null {
    try {
      return fn();
    } catch (e) {
      tell((e as Error).message);
      return null;
    }
  }
}

function locked<T>(f: Factory, ref: PlayRef, fn: () => Promise<T>): Promise<T> {
  // Its own lock, never the play's run lease: a play can be paused while a stage of it runs.
  const lease = acquireLease(f, { ...ref, id: `${ref.id}.pause` }, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy, "another gw pause or gw resume of it is running; nothing was changed");
  return fn().finally(() => lease.release());
}

/** Every other published workflow and function that calls this one, directly or through another function. */
async function findCallers(s: Session, id: string): Promise<Caller[]> {
  const all = new Map<string, Listed>();
  const listed = s.attempt("couldn't list the client's other workflows, so a caller may still start it", () => pages(s.clay.read, ["workflows", "list", "--limit", "200"]).rows);
  for (const w of listed ?? []) if (typeof w.id === "string") all.set(w.id, { id: w.id, name: String(w.name ?? w.id), publishedSnapshotId: typeof w.publishedSnapshotId === "string" ? w.publishedSnapshotId : null, fn: false });
  const fns = s.attempt("couldn't list the client's functions, so one that calls it may still start it", () => pages(s.clay.read, ["functions", "list", "--limit", "100"]).rows);
  for (const fn of fns ?? []) {
    const wf = typeof fn.id === "string" && fn.kind === "workflow_function" ? fn.id.replace(/^workflow:/, "") : null;
    if (!wf) continue;
    const name = String(fn.name ?? wf);
    const known = all.get(wf);
    if (known) known.fn = true;
    else {
      const got = s.attempt(`couldn't read the function ${name} (${wf}), which may call it`, () => s.clay.tryRead(["workflows", "get", wf]) as { publishedSnapshotId?: unknown } | null);
      if (got) all.set(wf, { id: wf, name, publishedSnapshotId: typeof got.publishedSnapshotId === "string" ? got.publishedSnapshotId : null, fn: true });
    }
  }
  const live = [...all.values()].filter((w) => w.publishedSnapshotId && w.id !== id);
  const reads = await s.clay.readAll(live.map((w) => ["workflows", "snapshots", "get", w.id, w.publishedSnapshotId!]));
  const graphs = new Map<string, unknown>();
  reads.forEach((r, i) => {
    const w = live[i]!;
    if (r.exitCode === 0 && r.json) graphs.set(w.id, r.json);
    else s.problems.push(`couldn't read the live workflow "${w.name}" (${w.id}), which may call it: ${reason(r)}`);
  });
  const callers = new Map<string, Listed>();
  const targets = [id];
  // A caller's callers count too: `targets` grows while it is walked.
  for (const t of targets) for (const w of live) if (!callers.has(w.id) && graphs.has(w.id) && names(graphs.get(w.id), t)) {
    // A function is told from a workflow by its type, which the lists leave out.
    const got = w.fn ? null : s.attempt(`couldn't read "${w.name}" (${w.id}), which calls it`, () => s.clay.read(["workflows", "get", w.id]) as { type?: unknown });
    callers.set(w.id, { ...w, fn: w.fn || got?.type === "subworkflow" });
    targets.push(w.id);
  }
  return [...callers.values()].map((w) => {
    const nodes = (graphs.get(w.id) as { nodes?: unknown } | undefined)?.nodes;
    const others = Array.isArray(nodes) ? nodes.filter((n) => !targets.some((t) => names(n, t))).map((n: Node) => String(n?.name ?? n?.id ?? "a step")) : [];
    return { ...w, others };
  });
}

interface Touched {
  id: string;
  name: string;
  own: boolean;
  fn: boolean;
}

function readStarts(s: Session, w: Touched): Start[] {
  const triggers = s.attempt(`couldn't read the triggers of "${w.name}" (${w.id})`, () => readTriggers(s.clay.read, w.id)) ?? [];
  return triggers.filter((t) => t.status !== "draft").map((t) => {
    if (t.status !== "live" && t.status !== "paused") s.problems.push(`the ${t.triggerType} trigger ${t.id} of "${w.name}" is "${t.status}", which Greenware doesn't know`);
    return { kind: "trigger" as const, id: t.id, label: t.triggerType, workflowId: w.id, workflowName: w.name, own: w.own, ours: t.status === "live" };
  });
}

/** The play that made each schedule, from the client's registry. */
function scheduleOwners(s: Session): Map<string, string | null> {
  const listed = s.attempt("couldn't read which Clay schedules are this play's own", () => loadResources(s.f, s.client)) ?? [];
  return new Map(listed.filter((r) => r.kind === "schedule").map((r) => [r.id, r.play]));
}

/** Clay agent schedules the play made, or whose instructions name one of the workflows. Clay lists only the ones this login made. */
function readSchedules(s: Session, touched: Touched[], owners: ReadonlyMap<string, string | null>): Array<Start & { active: boolean }> {
  const rows = s.attempt("couldn't list the Clay schedules that may start it", () => pages(s.clay.read, ["schedules", "list"]).rows) ?? [];
  return rows.flatMap((x) => {
    const own = typeof x.id === "string" && owners.get(x.id) === s.ref;
    const w = touched.find((t) => JSON.stringify(x).includes(t.id)) ?? (own ? touched[0] : undefined);
    if (!w || typeof x.id !== "string" || (x.status !== "active" && x.status !== "paused")) return [];
    return [{ kind: "schedule" as const, id: x.id, label: String(x.name ?? x.title ?? "Clay schedule"), workflowId: w.id, workflowName: w.name, own, ours: x.status === "active", active: x.status === "active" }];
  });
}

export const startName = (x: Start) => printable(`${x.kind === "schedule" ? `Clay schedule "${x.label}"` : `${x.label} trigger`} (${x.id})${x.own ? "" : x.kind === "schedule" ? `, which names "${x.workflowName}"` : ` of "${x.workflowName}"`}`);

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `"Nightly batch" (wf_x), the play acme/nightly`: names come from Clay, so nothing in one can act on the terminal. */
export function alsoName(x: Pick<AlsoStarts, "kind" | "id" | "name" | "play">): string {
  return printable(`${x.kind === "schedule" ? "Clay schedule " : ""}"${x.name}" (${x.id}), ${x.play ? `the play ${x.play}` : "which no play here made"}`);
}

function workflowAlso(s: Session, w: Caller, starts: Start[]): AlsoStarts {
  // Whose it is only helps the person decide: not knowing never holds up the question.
  let play: string | null = null;
  try {
    play = workflowOwner(s.f, s.play.client, w.id);
  } catch {}
  const shown = w.others.slice(0, 3).map((x) => `"${printable(x)}"`).join(", ");
  const more = w.others.length - 3;
  return {
    kind: "workflow", id: w.id, name: w.name, play, starts,
    stops: w.others.length ? `Everything else it does stops too: ${shown}${more > 0 ? ` and ${count(more, "more step")}` : ""}.` : "It has no other steps.",
  };
}

/** Merge what this run found into what an earlier pause recorded: a start it stopped stays its to resume. */
function merged(before: PauseRecord | null, found: Start[]): Start[] {
  const out = new Map((before?.starts ?? []).map((x): [string, Start] => [x.id, x]));
  for (const x of found) out.set(x.id, { ...x, ours: x.ours || (out.get(x.id)?.ours ?? false) });
  return [...out.values()];
}

/** A yes covers the run it was given in: the next pause asks again. */
const spent = (rec: PauseRecord): PauseRecord => ({ ...rec, starts: rec.starts.map(({ agreed: _agreed, ...x }) => x) });

export async function pausePlay(f: Factory, ref: PlayRef, opts: PauseOptions = {}): Promise<PauseResult> {
  refuseInStage("Pausing a live play");
  const say = opts.say ?? (() => {});
  const target = pauseTarget(f, loadPlay(f, ref));
  if (typeof target === "string") throw new FactoryError(target);
  return locked(f, ref, async () => {
    const s = new Session(f, ref, "gw pause");
    const before = loadPause(f, ref);
    const workspaceId = s.confirmWorkspace();
    const wf = s.clay.tryRead(["workflows", "get", target.workflowId]) as { name?: unknown; url?: unknown; publishedSnapshotId?: unknown } | null;
    if (!wf) throw new FactoryError(`Clay has no workflow ${target.workflowId} for ${s.ref} any more, so there is nothing to pause`);
    const own: Touched = { id: target.workflowId, name: String(wf.name ?? target.workflowId), own: true, fn: target.kind === "function" };
    const touched: Touched[] = [own];
    const result: PauseResult = { ref: s.ref, workflowId: own.id, name: own.name, url: typeof wf.url === "string" ? wf.url : (target.url ?? workflowUrl(own.id)), proven: false, stopped: [], already: [], problems: s.problems, still: s.still, also: [], alsoCommand: null, unused: [] };
    const same = before && before.mode === f.config.clay && before.workspaceId === workspaceId && before.workflowId === own.id ? spent(before) : null;

    let record: PauseRecord | null = null;
    /** Records the starts first, then stops the live ones: a pause cut short still knows what it stopped. */
    const stop = (found: Start[]) => {
      const live = found.filter((x) => x.ours);
      result.already.push(...found.filter((x) => !x.ours).map((x) => ({ ...x, ours: same?.starts.find((y) => y.id === x.id)?.ours ?? false })));
      if (!live.length) return;
      const states = [...(record ?? same)?.states ?? []];
      for (const id of new Set(live.map((x) => x.workflowId!))) {
        if (states.some((x) => x.workflowId === id)) continue;
        const state = attemptState(s, id);
        if (state) states.push(state);
      }
      record = savePause(f, ref, {
        play: s.ref, client: ref.client, mode: f.config.clay, workspaceId, workflowId: own.id, by: userInfo().username, pausedAt: same?.pausedAt ?? nowIso(), verifiedAt: nowIso(), proven: false, problems: [],
        sequences: same?.sequences ?? [], states, starts: merged(record ?? same, found),
      });
      for (const x of live) {
        const r = s.send("pause", x);
        held.set(x.id, r);
        if (r.exitCode === 0) say(`Paused ${startName(x)}`);
      }
    };
    const held = new Map<string, ClayCallResult>();

    // The sequences are read first: Clay pauses them itself along with the last trigger.
    const graph = typeof wf.publishedSnapshotId === "string" ? s.look("couldn't read the published steps, so what they started elsewhere isn't known", () => readSnapshotGraph(s.clay.read, own.id, wf.publishedSnapshotId as string)) : null;
    const sequences = readSequences(s, graph?.nodes ?? []);

    const owners = scheduleOwners(s);
    const bare = ({ active: _active, ...x }: Start & { active: boolean }): Start => x;
    // The play's own first, and at once: nobody is asked anything while it still runs.
    stop(readStarts(s, own));
    stop(readSchedules(s, touched, owners).filter((x) => x.own).map(bare));
    // Only now the slow part: every other live workflow is read for a call to this one.
    say("Looking for other live workflows that start it…");
    const named = new Set(opts.also ?? []);
    const seen = new Set<string>();
    /** One thing that isn't the play's own: stopped on a yes to it, else left running and named. */
    const offer = async (x: AlsoStarts, found: Start[]) => {
      seen.add(x.id);
      stop(found.filter((y) => !y.ours));
      if (!x.starts.length) return;
      if (named.has(x.id) || (await opts.ask?.(x))) stop(x.starts.map((y) => ({ ...y, agreed: true })));
      else result.also.push(x);
    };
    for (const w of await findCallers(s, own.id)) {
      const caller = { id: w.id, name: w.name, own: false, fn: w.fn };
      touched.push(caller);
      const found = readStarts(s, caller);
      await offer(workflowAlso(s, w, found.filter((x) => x.ours)), found);
    }
    for (const x of readSchedules(s, touched, owners).filter((y) => !y.own).map(bare)) {
      await offer({ kind: "schedule", id: x.id, name: x.label, play: owners.get(x.id) ?? null, starts: x.ours ? [x] : [], stops: `It names "${printable(x.workflowName)}"; whatever else it was told to do stops too.` }, [x]);
    }
    result.unused = [...named].filter((id) => !seen.has(id));
    const declined = new Set(result.also.flatMap((x) => x.starts.map((y) => y.id)));
    if (result.also.length) result.alsoCommand = `gw pause ${s.ref} ${result.also.map((x) => `--also ${shellArg(x.id)}`).join(" ")}`;

    // Read back. A trigger still live gets one more try: a rate limit or a dropped connection is not an answer.
    const stillLive = () => {
      const live: Start[] = [];
      for (const w of touched) live.push(...readStarts(s, w).filter((x) => x.ours));
      live.push(...readSchedules(s, touched, owners).filter((x) => x.active));
      return live.filter((x) => !declined.has(x.id));
    };
    let live = stillLive();
    const again = live.filter((x) => held.has(x.id) && !heldAs(held.get(x.id)!));
    if (again.length) {
      for (const x of again) held.set(x.id, s.send("pause", x));
      live = stillLive();
    }
    for (const x of live) {
      const r = held.get(x.id);
      const waits = r && heldAs(r);
      s.problems.push(waits ? `${startName(x)} is still live: Clay holds the pause for approval (${waits}). Approve it in Clay, then run gw pause ${s.ref} again`
        : `${startName(x)} is still live${r && r.exitCode !== 0 ? `: Clay refused to pause it (${reason(r)})` : r ? ": Clay accepted the pause but still shows it live" : ": it started while this ran"}. Pause it in Clay: ${workflowUrl(x.workflowId ?? own.id)}`);
    }
    for (const x of result.also) s.problems.push(`${alsoName(x)}, is still live and can start it: ${x.starts.map((y) => (y.kind === "schedule" ? "it is active" : `${y.label} trigger ${y.id}`)).join(", ")}`);
    const down = (x: Start) => !live.some((y) => y.id === x.id);
    result.stopped = ((record as PauseRecord | null)?.starts ?? []).filter((x) => held.has(x.id) && down(x));

    // What was left running is named once, with the command that stops it. A function has no switch either way.
    const left = new Set(result.also.map((x) => x.id));
    otherStarts(s, touched.filter((w) => w.fn || !left.has(w.id)), own);
    stillGoing(s, touched.filter((w) => !left.has(w.id)), own, graph, sequences);
    // The two read-backs name the same unreadable corner twice.
    const problems = [...new Set(s.problems)];
    s.problems.splice(0, s.problems.length, ...problems);
    result.proven = problems.length === 0;
    const last = (record ?? same) as PauseRecord | null;
    if (last) savePause(f, ref, { ...spent(last), resuming: undefined, verifiedAt: nowIso(), proven: result.proven, problems, sequences: last.sequences.length ? last.sequences : sequences });
    return result;
  });
}

/** The workflow before it is paused. Not reading it costs only the comparison at resume, so it never holds up the pause. */
function attemptState(s: Session, id: string): LiveState | null {
  try {
    return readLiveState(s.clay.read, s.clay.tryRead, id);
  } catch {
    return null;
  }
}

/** Starts no trigger list shows, and Clay gives no command to stop. */
function otherStarts(s: Session, touched: Touched[], own: Touched): void {
  const sync = s.attempt("couldn't list the routines the API may start", () => pages(s.clay.read, ["routines", "list", "--filter", "mode=sync", "--limit", "100"]).rows) ?? [];
  for (const w of touched) {
    const id = `workflow:${w.id}`;
    const routine = s.attempt(`couldn't read whether "${w.name}" is registered as a routine`, () => s.clay.tryRead(["routines", "get", id]));
    if (routine || sync.some((x) => x.id === id)) s.problems.push(`"${w.name}" is registered as a Clay routine, so an API call or a Clay agent may still start it, and Clay has no command to pause a routine. Remove it from Routines in Clay, or stop whatever calls it`);
    if (w.fn) s.problems.push(`"${w.name}" is a function: a Clay table, an agent or a person can still call it, and Clay has no command to pause a function or list its callers. ${w === own ? "The workflows that call it are paused; unpublish it in Clay to stop the rest" : "Unpublish it in Clay to be sure"}: ${workflowUrl(w.id)}`);
  }
}

type Node = Record<string, unknown> & { id?: string; name?: string };
const toolsOf = (n: Node) => (Array.isArray(n.tools) ? (n.tools as Array<Record<string, unknown>>) : []);
const enrolls = (n: Node) => toolsOf(n).some((t) => t?.actionKey === "enroll-lead-in-sequence");

function readSequences(s: Session, nodes: Node[]): PauseRecord["sequences"] {
  const ids = new Set(nodes.filter(enrolls).flatMap((n) => strings(n).filter((x) => /^campaign_[A-Za-z0-9]+$/.test(x))));
  return [...ids].map((id) => {
    const got = s.look(`couldn't read the sequence ${id}`, () => s.clay.tryRead(["sequences", "get", id]) as Record<string, unknown> | null);
    return { id, name: String(got?.name ?? id), status: String(got?.status ?? "unknown"), url: typeof got?.url === "string" ? got.url : null };
  });
}

/** What a pause doesn't take back: runs under way, people already enrolled, signals that keep checking. */
function stillGoing(s: Session, touched: Touched[], own: Touched, graph: { nodes: Node[]; edges: unknown[] } | null, sequences: PauseRecord["sequences"]): void {
  for (const w of touched) {
    const runs = s.look(`couldn't read the unfinished runs of "${w.name}"`, () => pages(s.clay.read, ["workflows", "runs", "list", w.id, ...UNFINISHED.flatMap((x) => ["--status", x]), "--limit", "100"], RUN_PAGES));
    if (!runs?.rows.length) continue;
    const n = `${runs.more ? "at least " : ""}${runs.rows.length} run${runs.rows.length === 1 ? "" : "s"} of "${w.name}"`;
    s.still.push({ what: `${n} already under way: ${runs.rows.length === 1 ? "it finishes" : "they finish"}, and may still send`, stop: `stop ${runs.rows.length === 1 ? "it" : "them"} under Runs in Clay: ${workflowUrl(w.id)}` });
  }
  for (const was of sequences) {
    const now = s.look(`couldn't read the sequence ${was.id}`, () => s.clay.tryRead(["sequences", "get", was.id]) as { status?: unknown } | null);
    if (now?.status === "active") s.still.push({ what: `the sequence "${was.name}" is still active: people already enrolled keep getting its messages`, stop: `pause the sequence in Clay${was.url ? `: ${was.url}` : ""}` });
  }
  const nodes = graph?.nodes ?? [];
  if (nodes.some((n) => enrolls(n) && !strings(n).some((x) => /^campaign_[A-Za-z0-9]+$/.test(x)))) {
    s.still.push({ what: "it enrolls people in a sequence Greenware couldn't name", stop: "check Sequences in Clay for people it already enrolled" });
  }
  // What already left Clay carries on where it went: another sequencer, a CRM automation.
  const outside = nodes.filter((n) => {
    const { nodeType, tools } = nodeFacts(n);
    return !enrolls(n) && nodeType && tools?.some((t) => t.startsWith("clay_action:")) && !nodeReach(nodeType, tools).inside && nodeType !== "agent";
  });
  if (outside.length) {
    s.still.push({ what: `anything ${outside.slice(0, 4).map((n) => `"${n.name ?? n.id}"`).join(", ")}${outside.length > 4 ? ` and ${outside.length - 4} more steps` : ""} already sent to another tool carries on there`, stop: "pause the campaign or automation in that tool" });
  }
  const signalIds = new Set(s.look("couldn't read the signal it listens to", () => readLiveState(s.clay.read, s.clay.tryRead, own.id).triggers.flatMap((t) => (typeof t.settings.signalId === "string" ? [t.settings.signalId] : []))) ?? []);
  if (!signalIds.size) return;
  const signals = s.look("couldn't list the client's signals", () => pages(s.clay.read, ["signals", "list"]).rows) ?? [];
  for (const x of signals) {
    if (!signalIds.has(String((x.signal as { id?: unknown } | undefined)?.id)) || x.runStatus !== "Active") continue;
    s.still.push({ what: `the signal "${String(x.name ?? x.id)}" keeps checking, and spending credits`, stop: `gw action ${s.ref} --confirm -- clay signals pause ${String(x.id)}` });
  }
}

export interface ResumePreview {
  ref: string;
  record: PauseRecord;
  /** What this pause stopped and resume will start. */
  starts: Start[];
  /** What it stopped but won't start, and why. */
  left: Array<{ start: Start; why: string; keptFor?: PlayRef }>;
  /** What is different from when it was paused. */
  changes: string[];
  /** Saved opt-out lists the workflow doesn't hold: resuming contacts the people on them. */
  staleLists: string[];
  /** What stays stopped: runs and sequences Clay paused along with it. */
  stays: string[];
  /** Fingerprint of everything above, so a yes covers only what was shown. */
  shown: string;
}

export function previewResume(f: Factory, ref: PlayRef): ResumePreview {
  refuseInStage("Resuming a live play");
  const record = loadPause(f, ref);
  if (!record) throw new FactoryError(`${refString(ref)} wasn't paused by gw pause, so there is nothing for gw resume to start. A trigger paused in Clay is resumed there`);
  const s = new Session(f, ref, "gw resume");
  const workspaceId = s.confirmWorkspace();
  if (record.mode !== f.config.clay || record.workspaceId !== workspaceId) throw new FactoryError(`${s.ref} was paused in workspace ${record.workspaceId}, and ${ref.client} is now pinned to ${workspaceId}. Nothing was changed: resume it in Clay`);
  const states = new Map<string, LiveState>();
  const changes: string[] = [];
  const wanted = record.starts.filter((x) => x.ours);
  for (const id of new Set([record.workflowId, ...wanted.flatMap((x) => x.workflowId ?? [])])) {
    // Without knowing what is live there is nothing to show, so an unreadable workflow stops the resume here.
    const now = readLiveState(s.clay.read, s.clay.tryRead, id);
    states.set(id, now);
    const was = record.states.find((x) => x.workflowId === id);
    const who = id === record.workflowId ? "" : `"${now.name}": `;
    if (!was) {
      if (wanted.some((x) => x.workflowId === id)) changes.push(`${who}what it was when it was paused couldn't be recorded, so Greenware can't say what changed since`);
      continue;
    }
    changes.push(...versionChanges(s, was, now).map((x) => who + x), ...stateChanges(was, now).map((x) => who + x.text));
  }
  const schedules = wanted.some((x) => x.kind === "schedule") ? pages(s.clay.read, ["schedules", "list"]).rows : [];
  const others = otherPauses(f, ref);
  const starts: Start[] = [];
  const left: ResumePreview["left"] = [];
  for (const x of wanted) {
    const status = x.kind === "schedule" ? schedules.find((y) => y.id === x.id)?.status : states.get(x.workflowId!)?.triggers.find((t) => t.id === x.id)?.status;
    const shared = others.find((o) => o.record.starts.some((y) => y.id === x.id));
    if (status === undefined) left.push({ start: x, why: "it no longer exists in Clay" });
    else if (status !== "paused") left.push({ start: x, why: status === "live" || status === "active" ? "someone already resumed it in Clay" : `it is "${String(status)}" in Clay now` });
    else if (shared) left.push({ start: x, why: `it also starts ${refString(shared.ref)}, which is still paused; gw resume ${refString(shared.ref)} starts it`, keptFor: shared.ref });
    else starts.push(x);
  }
  const staleLists = suppressionListDrift(f, ref, snapshotOf(f, ref)?.suppressionHashes);
  const stays = [
    ...record.sequences.flatMap((q) => ((s.clay.tryRead(["sequences", "get", q.id]) as { status?: unknown } | null)?.status === "paused" ? [`the sequence "${q.name}" stays paused: resume it in Clay${q.url ? ` (${q.url})` : ""}`] : [])),
    ...[...states.values()].flatMap((w) => {
      const paused = pages(s.clay.read, ["workflows", "runs", "list", w.workflowId, "--status", "paused", "--limit", "100"], RUN_PAGES);
      return paused.rows.length ? [`${paused.more ? "at least " : ""}${paused.rows.length} paused run${paused.rows.length === 1 ? "" : "s"} of "${w.name}" stay${paused.rows.length === 1 ? "s" : ""} paused: resume or cancel ${paused.rows.length === 1 ? "it" : "them"} in Clay (${workflowUrl(w.workflowId)})`] : [];
    }),
  ];
  const shown = sha256([canonical({ starts: starts.map((x) => x.id), left: left.map((x) => [x.start.id, x.why]), changes, staleLists, live: [...states.values()] })]);
  return { ref: s.ref, record, starts, left, changes, staleLists, stays, shown };
}

function versionChanges(s: Session, was: LiveState, now: LiveState): string[] {
  if (was.publishedSnapshotId === now.publishedSnapshotId) return [];
  if (!now.publishedSnapshotId) return ["it was unpublished in Clay"];
  if (!was.publishedSnapshotId) return ["it was published in Clay"];
  let steps: string[];
  try {
    steps = graphChanges(snapshotGraph(s.clay.read(["workflows", "snapshots", "get", was.workflowId, was.publishedSnapshotId]), was.publishedSnapshotId), readSnapshotGraph(s.clay.read, now.workflowId, now.publishedSnapshotId));
  } catch (e) {
    return [`another version was published in Clay (${now.publishedSnapshotId}), and what changed in it couldn't be read: ${(e as Error).message}`];
  }
  return [`another version was published in Clay: ${steps.length ? steps.join("; ") : "no step differs"}`];
}

export interface ResumeResult {
  ref: string;
  started: Start[];
  problems: string[];
  /** Everything this pause stopped is accounted for, so its record is gone. */
  finished: boolean;
}

/** Start what the preview showed. A yes covers what was shown: anything different by now is refused. */
export async function resumePlay(f: Factory, ref: PlayRef, approved: Pick<ResumePreview, "shown">): Promise<ResumeResult> {
  refuseInStage("Resuming a live play");
  return locked(f, ref, async () => {
    const p = previewResume(f, ref);
    if (p.shown !== approved.shown) throw new FactoryError(`${p.ref} changed in Clay while you were deciding, so nothing was started. Run gw resume ${p.ref} again to see what is different`);
    const s = new Session(f, ref, "gw resume");
    // A start another paused play needs stopped becomes that pause's to resume.
    for (const { start, keptFor } of p.left) {
      const other = keptFor && loadPause(f, keptFor);
      if (other) savePause(f, keptFor, { ...other, starts: other.starts.map((x) => (x.id === start.id ? { ...x, ours: true } : x)) });
    }
    const gone = new Set(p.left.map((x) => x.start.id));
    const kept = { ...p.record, starts: p.record.starts.map((x) => (gone.has(x.id) ? { ...x, ours: false } : x)), proven: false, resuming: p.starts.map((x) => x.id) };
    savePause(f, ref, kept);
    const sent = new Map(p.starts.map((x) => [x.id, s.send("resume", x)]));
    const live = new Set<string>();
    for (const id of new Set(p.starts.flatMap((x) => (x.kind === "trigger" && x.workflowId ? [x.workflowId] : [])))) {
      for (const t of s.attempt(`couldn't read back the triggers of ${id}`, () => readTriggers(s.clay.read, id)) ?? []) if (t.status === "live") live.add(t.id);
    }
    if (p.starts.some((x) => x.kind === "schedule")) {
      for (const x of s.attempt("couldn't read back the Clay schedules", () => pages(s.clay.read, ["schedules", "list"]).rows) ?? []) if (x.status === "active") live.add(String(x.id));
    }
    for (const x of p.starts.filter((y) => !live.has(y.id))) {
      const r = sent.get(x.id)!;
      const waits = heldAs(r);
      s.problems.push(waits ? `${startName(x)} is still paused: Clay holds it for approval (${waits}). Approve it in Clay` : `${startName(x)} didn't read back as live${r.exitCode !== 0 ? `: ${notFound(r) ? "it no longer exists in Clay" : reason(r)}` : ""}`);
    }
    const waiting = kept.starts.map((x) => (live.has(x.id) ? { ...x, ours: false } : x));
    const finished = !waiting.some((x) => x.ours);
    if (finished) rmSync(pausePath(f, ref), { force: true });
    else savePause(f, ref, { ...kept, starts: waiting, resuming: undefined, problems: s.problems });
    return { ref: p.ref, started: p.starts.filter((x) => live.has(x.id)), problems: s.problems, finished };
  });
}
