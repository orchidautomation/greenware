import { rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { workflowOwner } from "../clay/actions.ts";
import { carryOut, lateLine } from "../clay/answers.ts";
import { clayErrorCode, clayx, type ClayCallResult, notFound } from "../clay/clayx.ts";
import { type LivePause, pauseArgs } from "../clay/live-pause.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import { canonical } from "./integrity.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { pauseTarget, type PauseTarget } from "./live-plays.ts";
import { type Caller, callersOf, clean, count, type FoundSchedule, otherStarts, pages, publishedVersion, reachedFrom, readMap, Reads, readSchedules, readStarts, reason, savedSchedule, scheduleOwners, startName, strings, type Touched, workflowUrl } from "./live-starts.ts";
import { graphChanges, readLiveState, readSnapshotGraph, readTriggers, snapshotGraph, stateChanges } from "./live-state.ts";
import { type Block, type ListCheck, ListGuard, listRisk, type Unchecked, type WouldRun } from "./live-lists.ts";
import { isPaused, loadPause, type LiveState, otherPauses, pausePath, type PauseRecord, type SavedSchedule, savePause, setPauseAside, type Start } from "./pause-record.ts";
import { loadPlay, type PlayRef, refString } from "./play.ts";
import { shellArg } from "./printable.ts";
import { refuseInStage } from "./questions.ts";
import { oneLine, visible } from "./reasons.ts";

export { startName } from "./live-starts.ts";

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
  /** `--workflow`: the workflow a person confirmed is this play's, when no signed record says so. */
  workflow?: string;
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
  /** Why there was nothing to pause: Clay no longer has the workflow. */
  gone?: string;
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
  /** Said when an earlier pause record couldn't be used, and where it is kept. */
  setAside: string | null;
}

/** The request Clay holds a change under when the workspace asks for approval. */
function heldAs(r: Pick<ClayCallResult, "stderr">): string | null {
  return clayErrorCode(r.stderr.trim().split("\n").at(-1) ?? "") === "approval_required" ? (/\baar_[A-Za-z0-9_]+/.exec(r.stderr)?.[0] ?? "a request in Clay") : null;
}

class Session extends Reads {
  readonly still: StillRunning[] = [];
  constructor(f: Factory, play: PlayRef, readonly who: "gw pause" | "gw resume") {
    super(f, play, who);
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

  /** Whose a schedule is goes by what a person recorded, so that is carried out before anything is paused or started. */
  followAnswers(say: (line: string) => void): void {
    for (const x of carryOut(this.f, this.client)) if (x.resource.play === this.ref && x.resource.kind === "schedule" && !x.resource.retiredAt) say(`${lateLine(x)}.`);
  }

  /** For what a pause doesn't stop anyway: not knowing is said there, and doesn't make the pause unproven. */
  look<T>(what: string, fn: () => T): T | null {
    try {
      return fn();
    } catch (e) {
      this.still.push({ what: `${what} (${(e as Error).message})`, stop: "check it in Clay" });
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

/** `"Nightly batch" (wf_x), the play acme/nightly`, or `The Clay schedule "Mondays" (id), which acme/nightly made`. */
export function alsoName(x: Pick<AlsoStarts, "kind" | "id" | "name" | "play">): string {
  const whose = !x.play ? "which no play here made" : x.kind === "schedule" ? `which ${x.play} made` : `the play ${x.play}`;
  return visible(`${x.kind === "schedule" ? "The Clay schedule " : ""}"${x.name}" (${x.id}), ${whose}`);
}

function workflowAlso(s: Session, w: Caller, starts: Start[]): AlsoStarts {
  // Whose it is only helps the person decide: not knowing never holds up the question.
  let play: string | null = null;
  try {
    play = workflowOwner(s.f, s.play.client, w.id);
  } catch {}
  const shown = w.others.slice(0, 3).map((x) => `"${visible(x)}"`).join(", ");
  const more = w.others.length - 3;
  return {
    kind: "workflow", id: w.id, name: w.name, play, starts,
    stops: w.others.length ? `Everything else it does stops too: ${shown}${more > 0 ? ` and ${count(more, "more step")}` : ""}.` : "It has no other steps.",
  };
}

/** An earlier resume started it, by Clay's own answer: paused now, somebody paused it since. */
const startedBefore = (x: Start): boolean => !!x.sent && !!x.accepted;
/** What is said of one that a resume meant to start and has no answer about. It stays this pause's until Clay shows it live. */
const NO_ANSWER = "an earlier gw resume has no answer from Clay for it, and Clay shows it paused: it may never have been started, or someone may have paused it since";

/** Merge what this run found into what an earlier pause recorded: a start it stopped stays its to resume. */
function merged(before: PauseRecord | null, found: Start[]): Start[] {
  const out = new Map((before?.starts ?? []).map((x): [string, Start] => [x.id, x]));
  for (const x of found) {
    const was = out.get(x.id);
    // Found live, so this pause stops it afresh. Found paused, it keeps what an earlier pause or resume left on it.
    out.set(x.id, x.ours ? x : { ...x, ours: was?.ours ?? false, ...(was?.sent ? { sent: true, accepted: was.accepted } : {}) });
  }
  return [...out.values()];
}

/** A yes covers the run it was given in: the next pause asks again. */
const spent = (rec: PauseRecord): PauseRecord => ({ ...rec, starts: rec.starts.map(({ agreed: _agreed, ...x }) => x) });

/** Only published.json says which workflow is the play's, and anyone can edit that file: a person names it. */
function confirmTarget(f: Factory, ref: PlayRef, target: PauseTarget, name: string, given: string | undefined): void {
  const me = refString(ref);
  if (given !== undefined && given !== target.workflowId) throw new FactoryError(`${me} published ${target.workflowId}, not ${oneLine(given)}. Nothing was changed`);
  if (!target.unsigned) return;
  const owner = workflowOwner(f, ref.client, target.workflowId);
  if (owner && owner !== me) throw new FactoryError(`published.json of ${me} names ${target.workflowId}, which is the play ${owner}'s, and ${target.unsigned}. Nothing was changed. To stop that one: gw pause ${owner}`);
  if (given === undefined) {
    throw new FactoryError(`only published.json says which workflow ${me} runs, because ${target.unsigned}. It names "${visible(name)}" (${target.workflowId}). Nothing was changed. Look at it in Clay (${workflowUrl(target.workflowId)}), and if it is this play's: gw pause ${me} --workflow ${shellArg(target.workflowId)}`);
  }
}

export async function pausePlay(f: Factory, ref: PlayRef, opts: PauseOptions = {}): Promise<PauseResult> {
  refuseInStage("Pausing a live play");
  const say = opts.say ?? (() => {});
  const target = pauseTarget(f, loadPlay(f, ref));
  if (typeof target === "string") throw new FactoryError(target);
  return locked(f, ref, async () => {
    const s = new Session(f, ref, "gw pause");
    s.followAnswers(say);
    const workspaceId = s.confirmWorkspace();
    const wf = s.clay.tryRead(["workflows", "get", target.workflowId]) as { name?: unknown; url?: unknown; publishedSnapshotId?: unknown } | null;
    if (!wf) {
      const gone = `Clay has no workflow ${target.workflowId} for ${s.ref} any more, so there is nothing to pause`;
      let damaged = false;
      try {
        loadPause(f, ref);
      } catch {
        damaged = true;
      }
      if (!damaged) throw new FactoryError(gone);
      if (target.unsigned && opts.workflow !== target.workflowId) throw new FactoryError(`${gone}. Only published.json says that is its workflow, because ${target.unsigned}. If you know it is: gw pause ${s.ref} --workflow ${shellArg(target.workflowId)}`);
      // This is what the damaged record's own message asks for: without it, that record would hold other plays up for good.
      const path = setPauseAside(f, ref);
      return clean({ ref: s.ref, workflowId: target.workflowId, name: target.workflowId, url: workflowUrl(target.workflowId), proven: true, gone, stopped: [], already: [], problems: [], still: [], also: [], alsoCommand: null, unused: [], setAside: `Its earlier pause record couldn't be used, so it was set aside: it no longer holds up another play. It is kept at ${path}` });
    }
    const own: Touched = { id: target.workflowId, name: String(wf.name ?? target.workflowId), own: true, fn: target.kind === "function" };
    confirmTarget(f, ref, target, own.name, opts.workflow);
    const touched: Touched[] = [own];
    const result: PauseResult = { ref: s.ref, workflowId: own.id, name: own.name, url: typeof wf.url === "string" ? wf.url : (target.url ?? workflowUrl(own.id)), proven: false, stopped: [], already: [], problems: s.problems, still: s.still, also: [], alsoCommand: null, unused: [], setAside: null };
    const same = earlier();

    /** What an earlier pause of the same workflow recorded. One that can't be used never holds up this pause. */
    function earlier(): PauseRecord | null {
      let why: string;
      try {
        const before = loadPause(f, ref);
        if (!before) return null;
        if (before.mode === f.config.clay && before.workspaceId === workspaceId && before.workflowId === own.id) return spent(before);
        why = `it is of the workflow ${before.workflowId} in workspace ${before.workspaceId}`;
      } catch {
        why = "it isn't as this factory signed it, so it can't be trusted";
      }
      const path = setPauseAside(f, ref);
      result.setAside = `An earlier pause record of ${s.ref} was set aside: ${why}. What that pause stopped and is still paused, gw resume leaves: start it in Clay. The record is kept at ${path}`;
      return null;
    }

    let record: PauseRecord | null = null;
    /** Records every start first, then stops the live ones: a pause cut short still knows what it stopped, and one found paused already is on record as not this pause's. */
    const stop = (found: Start[], schedules: SavedSchedule[] = []) => {
      const live = found.filter((x) => x.ours);
      result.already.push(...found.filter((x) => !x.ours).map((x) => {
        const was = same?.starts.find((y) => y.id === x.id);
        return { ...x, ours: !!was?.ours && !startedBefore(was) };
      }));
      if (!found.length) return;
      const last: PauseRecord | null = record ?? same;
      const states = [...(last?.states ?? [])];
      for (const id of new Set(live.map((x) => x.workflowId!))) {
        if (states.some((x) => x.workflowId === id)) continue;
        const state = attemptState(s, id);
        if (state) states.push(state);
      }
      const saved = [...(last?.schedules ?? [])];
      for (const x of schedules) if (!saved.some((y) => y.id === x.id)) saved.push(x);
      record = savePause(f, ref, {
        play: s.ref, client: ref.client, mode: f.config.clay, workspaceId, workflowId: own.id, by: userInfo().username, pausedAt: same?.pausedAt ?? nowIso(), verifiedAt: nowIso(), proven: false, problems: [],
        sequences: same?.sequences ?? [], states, schedules: saved, starts: merged(last, found),
      });
      for (const x of live) {
        const r = s.send("pause", x);
        held.set(x.id, r);
        if (r.exitCode === 0) say(`Paused ${startName(x)}`);
      }
    };
    const held = new Map<string, ClayCallResult>();

    // The sequences are read first: Clay pauses them itself along with the last trigger.
    const version = publishedVersion(wf);
    if (version === undefined) s.failed(`Clay doesn't say whether "${own.name}" is published, so what it runs isn't known`);
    const graph = version ? s.look("couldn't read the published steps, so what they started elsewhere isn't known", () => readSnapshotGraph(s.clay.read, own.id, version)) : null;
    const sequences = readSequences(s, graph?.nodes ?? []);

    const owners = scheduleOwners(s);
    // The play's own first, and at once: nobody is asked anything while it still runs.
    stop(readStarts(s, own));
    const mine = readSchedules(s, touched, owners).filter((x) => x.start.own);
    stop(mine.map((x) => x.start), mine.map((x) => x.saved));
    // Only now the slow part: every other live workflow is read for a call to this one.
    say("Looking for other live workflows that start it…");
    const named = new Set(opts.also ?? []);
    const seen = new Set<string>();
    /** One thing that isn't the play's own: stopped on a yes to it, else left running and named. */
    const offer = async (x: AlsoStarts, found: Start[], schedules: SavedSchedule[] = []) => {
      seen.add(x.id);
      stop(found.filter((y) => !y.ours), schedules);
      if (!x.starts.length) return;
      if (named.has(x.id) || (await opts.ask?.(clean(x)))) stop(x.starts.map((y) => ({ ...y, agreed: true })), schedules);
      else result.also.push(x);
    };
    for (const w of callersOf(s, await readMap(s), own.id)) {
      const caller = { id: w.id, name: w.name, own: false, fn: w.fn };
      touched.push(caller);
      const found = readStarts(s, caller);
      await offer(workflowAlso(s, w, found.filter((x) => x.ours)), found);
    }
    for (const { start: x, saved, unnamed } of readSchedules(s, touched, owners).filter((y) => !y.start.own)) {
      await offer({ kind: "schedule", id: x.id, name: x.label, play: owners.get(x.id) ?? null, starts: x.ours ? [x] : [], stops: unnamed ? "resources.json lists it as this play's, but its instructions don't name the play's workflow: whatever it was told to do stops." : `It names "${x.workflowName}"; whatever else it was told to do stops too.` }, [x], [saved]);
    }
    result.unused = [...named].filter((id) => !seen.has(id));
    const declined = new Set(result.also.flatMap((x) => x.starts.map((y) => y.id)));
    if (result.also.length) result.alsoCommand = `gw pause ${s.ref} ${result.also.map((x) => `--also ${shellArg(x.id)}`).join(" ")}`;

    // Read back. A trigger still live gets one more try: a rate limit or a dropped connection is not an answer.
    let schedules: FoundSchedule[] = [];
    const stillLive = () => {
      schedules = readSchedules(s, touched, owners);
      return [...touched.flatMap((w) => readStarts(s, w)), ...schedules.map((x) => x.start)].filter((x) => x.ours && !declined.has(x.id));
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
    const others = result.also.map((x) => (x.kind === "schedule" ? `${alsoName(x)}, is still active and can start it` : `${alsoName(x)}, is still live and can start it: ${x.starts.map((y) => `${y.label} trigger ${y.id}`).join(", ")}`));
    s.problems.push(...others);
    const down = (x: Start) => !live.some((y) => y.id === x.id);
    result.stopped = ((record as PauseRecord | null)?.starts ?? []).filter((x) => held.has(x.id) && down(x));

    // What was left running is named once, with the command that stops it. A function has no switch either way.
    const left = new Set(result.also.map((x) => x.id));
    const calls = touched.filter((w) => !w.own);
    const running = calls.filter((w) => left.has(w.id) || live.some((x) => x.workflowId === w.id)).length;
    // Said of what was read back, never of what was asked for.
    otherStarts(s, touched.filter((w) => w.fn || !left.has(w.id)), own, s.unread.length ? "" : !calls.length ? "No live workflow calls it. " : running ? `${count(running, "live workflow")} that call${running === 1 ? "s" : ""} it can still start it. ` : "Every live workflow that calls it is paused. ");
    stillGoing(s, touched.filter((w) => !left.has(w.id)), own, graph, sequences);
    for (const x of schedules.filter((y) => y.running && !declined.has(y.start.id))) {
      s.still.push({ what: `the Clay schedule "${x.start.label}" has a task under way: pausing the schedule doesn't stop that task`, stop: "open the schedule's latest task in Clay and stop it there" });
    }
    // The two read-backs name the same unreadable corner twice.
    const problems = [...new Set(s.problems)];
    s.problems.splice(0, s.problems.length, ...problems);
    result.proven = problems.length === 0;
    const last = (record ?? same) as PauseRecord | null;
    if (last) savePause(f, ref, { ...spent(last), resuming: undefined, verifiedAt: nowIso(), proven: result.proven, problems, onlyOthers: problems.length && problems.every((x) => others.includes(x)) ? true : undefined, sequences: last.sequences.length ? last.sequences : sequences });
    return clean(result);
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
  /** Those of them a cut-off resume may have started before: said, and a person is asked, `--yes` or not. */
  unsure: Array<{ start: Start; why: string }>;
  /** What it stopped but won't start, and why. */
  left: Array<{ start: Start; why: string; keptFor?: PlayRef }>;
  /** What is different from when it was paused. */
  changes: string[];
  /** Any of these, and resume starts nothing. */
  blocked: Block[];
  /** What would run and whose lists nobody can check here: said, and a person is asked, `--yes` or not. */
  unchecked: string[];
  /** What it means when one of those is old, and what to compare. */
  risk?: string;
  /** Not checked here either, and a person said yes to the same version and lists before: said, not asked. */
  settled: string[];
  /** What a yes to `unchecked` is about, for rememberYes. */
  asks: Unchecked[];
  /** What stays stopped: runs and sequences Clay paused along with it. */
  stays: string[];
  /** Fingerprint of everything above, so a yes covers only what was shown. */
  shown: string;
}

/** Where two texts first differ, with a little before it: a long prompt whose end was edited still shows the edit. */
function around(was: string, now: string): string {
  let at = 0;
  while (at < was.length && was[at] === now[at]) at++;
  const from = Math.max(0, at - 30);
  const part = (x: string) => `"${from ? "…" : ""}${visible(x.slice(from, from + 240))}${x.length > from + 240 ? "…" : ""}"`;
  return `${part(was)} → ${part(now)}`;
}

function scheduleChanges(was: SavedSchedule | undefined, now: SavedSchedule): string[] {
  const who = `the Clay schedule "${now.name}"`;
  if (!was) return [`${who}: what it was when it was paused couldn't be recorded, so Greenware can't say what changed since. It is told: ${around("", now.prompt).split(" → ")[1]}`];
  return [
    ...(was.name !== now.name ? [`${who} was renamed, from "${was.name}"`] : []),
    ...(was.prompt !== now.prompt ? [`${who} is told something else: ${around(was.prompt, now.prompt)}`] : []),
    ...(canonical(was.scheduleConfig ?? null) !== canonical(now.scheduleConfig ?? null) ? [`${who} runs at other times: ${around(canonical(was.scheduleConfig ?? null), canonical(now.scheduleConfig ?? null))}`] : []),
    ...(was.permissionMode !== now.permissionMode ? [`${who} may do something else without asking: ${was.permissionMode || "(unset)"} → ${now.permissionMode || "(unset)"}`] : []),
  ];
}

export async function previewResume(f: Factory, ref: PlayRef): Promise<ResumePreview> {
  refuseInStage("Resuming a live play");
  const record = loadPause(f, ref);
  if (!record) throw new FactoryError(`${refString(ref)} wasn't paused by gw pause, so there is nothing for gw resume to start. A trigger paused in Clay is resumed there${["done", "retired"].includes(loadPlay(f, ref).status) ? "" : `. A run that stopped partway goes on with gw retry ${refString(ref)}`}`);
  const s = new Session(f, ref, "gw resume");
  const workspaceId = s.confirmWorkspace();
  if (record.mode !== f.config.clay || record.workspaceId !== workspaceId) throw new FactoryError(`${s.ref} was paused in workspace ${record.workspaceId}, and ${ref.client} is now pinned to ${workspaceId}. Nothing was changed: resume it in Clay`);
  const states = new Map<string, LiveState>();
  const changes: string[] = [];
  const wanted = record.starts.filter((x) => x.ours);
  for (const id of new Set([record.workflowId, ...wanted.flatMap((x) => (x.kind === "trigger" && x.workflowId ? [x.workflowId] : []))])) {
    if (!s.clay.tryRead(["workflows", "get", id])) {
      changes.push(`the workflow ${id} no longer exists in Clay`);
      continue;
    }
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
  const schedules = new Map((wanted.some((x) => x.kind === "schedule") ? pages(s.clay.read, ["schedules", "list"]).rows : []).map((x) => [String(x.id), x]));
  for (const x of wanted.filter((y) => y.kind === "schedule" && schedules.has(y.id))) changes.push(...scheduleChanges(record.schedules.find((y) => y.id === x.id), savedSchedule(schedules.get(x.id)!)));

  const map = await readMap(s);
  const guard = new ListGuard(f, ref.client, map, s.clay.read);
  const retired = loadPlay(f, ref).status === "retired" && map.whole && !map.live.some((w) => w.id === record.workflowId);
  // A pause whose record can't be used still holds what leads to its workflow; it says nothing about any other start.
  const others = otherPauses(f, ref).map((o) => {
    if (o.record) return { ref: o.ref, ids: new Set(o.record.starts.map((x) => x.id)), workflowId: o.record.workflowId as string | null, problem: null, half: !isPaused(o.record) };
    let workflowId: string | null = null;
    try {
      const target = pauseTarget(f, loadPlay(f, o.ref));
      if (typeof target !== "string") workflowId = target.workflowId;
    } catch {}
    return { ref: o.ref, ids: new Set<string>(), workflowId, problem: o.problem ?? null, half: false };
  });
  const starts: Start[] = [];
  const left: ResumePreview["left"] = [];
  const held = new Map<string, Block>();
  let run: WouldRun | undefined;
  for (const x of wanted) {
    const status = x.kind === "schedule" ? schedules.get(x.id)?.status : states.get(x.workflowId!)?.triggers.find((t) => t.id === x.id)?.status;
    // A schedule runs whatever its instructions name now, not only the workflow it was paused for.
    const told = schedules.get(x.id);
    const seeds = [x.workflowId!, ...(told ? guard.named(String(told.prompt ?? "")).ids : [])];
    const runs = new Set(seeds.flatMap((id) => [...reachedFrom(map, id, guard.own()).ids]));
    // Another play a person paused stays paused, whether its own pause found this start or this start only leads to it.
    // Which workflow a damaged pause was of may not be known either: then it may be any of them.
    const shared = others.find((o) => o.ids.has(x.id) || (o.workflowId === null ? !!o.problem : runs.has(o.workflowId)));
    if (status === undefined) left.push({ start: x, why: "it no longer exists in Clay" });
    else if (status !== "paused") left.push({ start: x, why: status === "live" || status === "active" ? "it already runs again in Clay" : `it is "${String(status)}" in Clay now` });
    else if (startedBefore(x)) left.push({ start: x, why: "Clay accepted its start from an earlier gw resume, which couldn't read it back, so someone may have paused it since. Start it in Clay if it should run" });
    else if (shared?.problem) {
      // Not left out of this pause's record: nothing says which pause it would then belong to.
      starts.push(x);
      held.set(refString(shared.ref), { ref: refString(shared.ref), why: `${startName(x)} ${shared.workflowId ? "starts" : "may start"} it too, and ${shared.problem}`, next: `gw pause ${refString(shared.ref)}` });
    }
    else if (shared) left.push({ start: x, why: `it also starts ${refString(shared.ref)}, ${shared.half ? "of which a pause or resume didn't finish" : "which is still paused"}; gw resume ${refString(shared.ref)} starts it`, keptFor: shared.ref });
    else if (retired && x.kind === "trigger" && x.own) left.push({ start: x, why: "the play is retired and unpublished, so its own trigger stays paused" });
    else {
      starts.push(x);
      run = guard.reach(x.kind === "trigger" ? [x.workflowId!] : [], run);
      if (told) run = guard.schedule(savedSchedule(told), run);
      // Whatever its instructions say now, it was stopped because it starts this one.
      if (x.kind === "schedule") for (const id of reachedFrom(map, x.workflowId!, [record.workflowId]).ids) run.ids.add(id);
    }
  }
  // `paused` needs no word here: a start that leads to another paused play is in `left` or `held`, and this play is the one named.
  const lists: Omit<ListCheck, "paused"> = run ? guard.check(run) : { blocked: [], unchecked: [] };
  const blocked = !run ? [...held.values()] : [
    ...held.values(),
    ...lists.blocked,
    ...[...run.unread].map((name) => ({ ref: s.ref, why: `the steps of the live workflow "${name}", which would run too, couldn't be read, so nobody can tell which plays start with it. Try again in a minute`, next: null })),
    ...(map.whole ? [] : [{ ref: s.ref, why: `which plays would start with it couldn't be read: ${s.unread[0]}. Try again in a minute`, next: null }]),
  ];
  const stays = [
    ...record.sequences.flatMap((q) => ((s.clay.tryRead(["sequences", "get", q.id]) as { status?: unknown } | null)?.status === "paused" ? [`the sequence "${q.name}" stays paused: resume it in Clay${q.url ? ` (${q.url})` : ""}`] : [])),
    ...[...states.values()].flatMap((w) => {
      const paused = pages(s.clay.read, ["workflows", "runs", "list", w.workflowId, "--status", "paused", "--limit", "100"], RUN_PAGES);
      return paused.rows.length ? [`${paused.more ? "at least " : ""}${paused.rows.length} paused run${paused.rows.length === 1 ? "" : "s"} of "${w.name}" stay${paused.rows.length === 1 ? "s" : ""} paused: resume or cancel ${paused.rows.length === 1 ? "it" : "them"} in Clay (${workflowUrl(w.workflowId)})`] : [];
    }),
  ];
  const unsure = starts.filter((x) => x.sent).map((start) => ({ start, why: NO_ANSWER }));
  const shown = sha256([canonical({ starts: starts.map((x) => x.id), unsure: unsure.map((x) => x.start.id), left: left.map((x) => [x.start.id, x.why]), changes, blocked, unchecked: lists.unchecked, live: [...states.values()], schedules: wanted.flatMap((x) => (schedules.has(x.id) ? [savedSchedule(schedules.get(x.id)!)] : [])) })]);
  return { ref: s.ref, record, ...clean({ starts, unsure, left, changes, blocked, unchecked: lists.unchecked.map((x) => x.why), settled: lists.settled ?? [], ...(lists.unchecked.length ? { risk: listRisk(f, ref.client, lists.unchecked) } : {}), stays }), asks: lists.unchecked, shown };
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

/** A start another paused play needs stopped becomes that pause's to resume, with what this one knew of it. */
async function handOver(f: Factory, to: PlayRef, start: Start, from: PauseRecord): Promise<void> {
  await locked(f, to, async () => {
    const other = loadPause(f, to);
    if (!other) throw new FactoryError(`${refString(to)} was resumed while you were deciding, so nothing was started. Run gw resume ${from.play} again`);
    const had = other.starts.find((x) => x.id === start.id);
    const mine: Start = { ...start, own: had?.own ?? (start.kind === "trigger" && start.workflowId === other.workflowId), ours: true };
    const add = <T>(list: T[], all: T[], same: (x: T) => boolean) => (list.some(same) ? list : [...list, ...all.filter(same)]);
    savePause(f, to, {
      ...other,
      starts: [...other.starts.filter((x) => x.id !== start.id), mine],
      states: add(other.states, from.states, (x) => x.workflowId === start.workflowId),
      schedules: add(other.schedules, from.schedules, (x) => x.id === start.id),
    });
  });
}

/** Start what the preview showed. A yes covers what was shown: anything different by now is refused. */
export async function resumePlay(f: Factory, ref: PlayRef, approved: Pick<ResumePreview, "shown">): Promise<ResumeResult> {
  refuseInStage("Resuming a live play");
  return locked(f, ref, async () => {
    carryOut(f, loadClient(f, ref.client));
    const p = await previewResume(f, ref);
    if (p.blocked.length) throw new FactoryError(`${p.ref} can't be resumed: ${p.blocked.map((x) => `${x.ref}: ${x.why}`).join("; ")}. Nothing was started`);
    if (p.shown !== approved.shown) throw new FactoryError(`${p.ref} changed in Clay while you were deciding, so nothing was started. Run gw resume ${p.ref} again to see what is different`);
    const s = new Session(f, ref, "gw resume");
    for (const { start, keptFor } of p.left) if (keptFor) await handOver(f, keptFor, start, p.record);
    const gone = new Set(p.left.map((x) => x.start.id));
    let kept: PauseRecord = { ...p.record, starts: p.record.starts.map((x) => (gone.has(x.id) ? { ...x, ours: false, sent: undefined, accepted: undefined } : x)), proven: false, resuming: p.starts.map((x) => x.id) };
    const sent = new Map<string, ClayCallResult>();
    for (const x of p.starts) {
      // Recorded before it is sent: if nothing after this is read back, the next resume knows it may have run since.
      const mark = (accepted?: true) => (kept = savePause(f, ref, { ...kept, starts: kept.starts.map((y) => (y.id === x.id ? { ...y, sent: true, accepted } : y)) }));
      mark();
      const r = s.send("resume", x);
      sent.set(x.id, r);
      if (r.exitCode === 0) mark(true);
    }
    /** What Clay shows of each start now. One that isn't here couldn't be read. */
    const seen = new Map<string, boolean>();
    for (const id of new Set(p.starts.flatMap((x) => (x.kind === "trigger" && x.workflowId ? [x.workflowId] : [])))) {
      const back = s.attempt(`couldn't read back the triggers of ${id}`, () => readTriggers(s.clay.read, id));
      if (back) for (const x of p.starts) if (x.kind === "trigger" && x.workflowId === id) seen.set(x.id, back.some((t) => t.id === x.id && t.status === "live"));
    }
    if (p.starts.some((x) => x.kind === "schedule")) {
      const back = s.attempt("couldn't read back the Clay schedules", () => pages(s.clay.read, ["schedules", "list"]).rows);
      if (back) for (const x of p.starts) if (x.kind === "schedule") seen.set(x.id, back.some((y) => y.id === x.id && y.status === "active"));
    }
    for (const x of p.starts.filter((y) => !seen.get(y.id))) {
      const r = sent.get(x.id)!;
      const waits = heldAs(r);
      s.problems.push(waits ? `${startName(x)} is still paused: Clay holds it for approval (${waits}). Approve it in Clay`
        : !seen.has(x.id) && r.exitCode !== 0 ? `${startName(x)} may still be paused: Clay didn't confirm its start (${reason(r)}), and it couldn't be read back`
        : !seen.has(x.id) ? `${startName(x)} was started, but couldn't be read back, so gw resume won't start it again. Look at it in Clay`
        : `${startName(x)} didn't read back as live${r.exitCode !== 0 ? `: ${notFound(r) ? "it no longer exists in Clay" : reason(r)}` : ""}`);
    }
    // Live: done. Read back paused: still this pause's to start. Not read: `sent` stays on it.
    const waiting = kept.starts.map((x) => (seen.has(x.id) ? { ...x, ours: !seen.get(x.id), sent: undefined, accepted: undefined } : x));
    const finished = !waiting.some((x) => x.ours);
    if (finished) rmSync(pausePath(f, ref), { force: true });
    else savePause(f, ref, { ...kept, starts: waiting, resuming: undefined, onlyOthers: undefined, problems: s.problems });
    return clean({ ref: p.ref, started: p.starts.filter((x) => seen.get(x.id)), problems: s.problems, finished });
  });
}
