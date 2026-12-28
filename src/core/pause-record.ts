import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Factory, FactoryError } from "./factory.ts";
import { writeJson } from "./fsutil.ts";
import { signRecord, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { acquireLease, newRunId } from "./lease.ts";
import { type PlayRef, refString } from "./play.ts";
import { playSnapshot } from "./snapshot.ts";

/**
 * What `gw pause` stopped, so `gw resume` starts exactly that and nothing else. Signed with the factory's secret and
 * kept in the factory's private folder, where no stage may read or write. It is written before the first change is
 * sent to Clay: clayx lets a pause or a resume name only an id this record holds (src/clay/live-pause.ts).
 */

const PausedTrigger = z.object({
  id: z.string(), type: z.string(), status: z.string(), settings: z.record(z.string(), z.unknown()),
  /** Settings Clay couldn't show, so nothing compares them. */
  unread: z.array(z.string()).optional(),
  /** The version it runs, when Clay names one. */
  pinned: z.string().optional(),
});

/** A live workflow as Clay served it: what resume compares with, and what gw check compares with the approval. */
export const LiveState = z.object({
  workflowId: z.string(),
  name: z.string(),
  publishedSnapshotId: z.string().nullable(),
  settings: z.record(z.string(), z.unknown()),
  triggers: z.array(PausedTrigger),
  /** Each saved audience a trigger runs on. Null when Clay has none with that id. */
  audiences: z.record(z.string(), z.object({ name: z.string(), filter: z.unknown() }).nullable()),
});
export type LiveState = z.infer<typeof LiveState>;

/** One thing that starts the workflow: a trigger (its own or a caller's), or a Clay agent schedule. */
const Start = z.object({
  kind: z.enum(["trigger", "schedule"]),
  id: z.string(),
  /** The trigger's type, or the schedule's title. */
  label: z.string(),
  workflowId: z.string().nullable(),
  workflowName: z.string(),
  /** The play's own: a trigger of its workflow, or a schedule the play made. Anything else may do other work too. */
  own: z.boolean(),
  /** Not its own, and a person said yes to stopping this one by name in the run that is under way. */
  agreed: z.boolean().optional(),
  /** A resume sent it, and Clay hasn't been read since: if it is paused now, a person may have paused it. */
  sent: z.boolean().optional(),
  /** Clay said yes to that. Without it nobody knows whether the start ever reached Clay. */
  accepted: z.boolean().optional(),
  /** True when this pause stopped it. False: it was paused already, or a person left it running, so resume leaves it alone. */
  ours: z.boolean(),
});
export type Start = z.infer<typeof Start>;

/** A Clay schedule as it was: what its agent is told, and when. */
const SavedSchedule = z.object({ id: z.string(), name: z.string(), prompt: z.string(), scheduleConfig: z.unknown(), permissionMode: z.string() });
export type SavedSchedule = z.infer<typeof SavedSchedule>;

export const PauseRecord = z.object({
  play: z.string(),
  client: z.string(),
  mode: z.enum(["live", "twin"]),
  workspaceId: z.string(),
  workflowId: z.string(),
  by: z.string(),
  pausedAt: z.string(),
  /** When gw pause last read everything back. */
  verifiedAt: z.string(),
  /** Clay read back every start as stopped, and nothing else can start it that Greenware knows of. */
  proven: z.boolean(),
  /** What couldn't be stopped or proved, as the person was told. */
  problems: z.array(z.string()),
  /** Not proven only because something else that is live can start it, which a person left running: the play itself is stopped. */
  onlyOthers: z.literal(true).optional(),
  starts: z.array(Start),
  /** Each workflow it touched, as it was before the pause. */
  states: z.array(LiveState),
  /** Each schedule it stopped, as it was before the pause. */
  schedules: z.array(SavedSchedule).default([]),
  /** The sequences the workflow enrolls people in, with their status before the pause. */
  sequences: z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), url: z.string().nullable() })),
  /** Set while a resume is under way: the ids it may start. */
  resuming: z.array(z.string()).optional(),
  mac: z.string().optional(),
});
export type PauseRecord = z.infer<typeof PauseRecord>;

const pauseDir = (f: Factory, client: string) => join(f.root, ".greenware", "pause", client);
export const pausePath = (f: Factory, ref: PlayRef) => join(pauseDir(f, ref.client), `${ref.id}.json`);

/** The play's pause record, or null when gw pause didn't stop it. A record that can't be trusted throws: it is never read as "not paused". */
export function loadPause(f: Factory, ref: PlayRef): PauseRecord | null {
  const path = pausePath(f, ref);
  if (!existsSync(path)) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    throw new FactoryError(`the pause record of ${refString(ref)} can't be read (${path}): ${(e as Error).message}. gw pause ${refString(ref)} stops it again and starts a new record; what the old one stopped is started again in Clay`);
  }
  if (!verifyRecord(f.root, raw)) throw new FactoryError(`the pause record of ${refString(ref)} can't be trusted: ${unverifiedRecordProblem(f.root, path)}. gw pause ${refString(ref)} stops it again and starts a new record; what the old one stopped is started again in Clay`);
  const rec = PauseRecord.safeParse(raw);
  if (!rec.success || rec.data.play !== refString(ref)) throw new FactoryError(`the pause record of ${refString(ref)} isn't one this version of Greenware can read (${path}). gw pause ${refString(ref)} stops it again and starts a new record; what the old one stopped is started again in Clay`);
  return rec.data;
}

/**
 * Whether the record is of what the play runs now: it names one of the triggers Build signed last, or their workflow when
 * it names no trigger of the play's own. A play built again since has triggers that nobody paused.
 */
function stands(f: Factory, ref: PlayRef, rec: PauseRecord): boolean {
  const { snap } = playSnapshot(f, ref);
  if (!snap || snap.functionTarget) return true;
  const now = Object.keys(snap.triggerSettings ?? {});
  const named = rec.starts.filter((x) => x.kind === "trigger" && x.own).map((x) => x.id);
  return snap.workflowId === rec.workflowId && (!now.length || !named.length || named.some((id) => now.includes(id)));
}

/** The pause a view may speak of. loadPause is for what changes the record itself: gw pause, gw resume and clayx. */
export function standingPause(f: Factory, ref: PlayRef): PauseRecord | null {
  const rec = loadPause(f, ref);
  return rec && stands(f, ref, rec) ? rec : null;
}

/**
 * Sets the record aside when a read of Clay begun at `readAt` showed one of the play's triggers live: it isn't paused, whatever
 * the record says. One that a gw pause or gw resume works on, or wrote since, stays. Returns where it is kept.
 */
export function dropPause(f: Factory, ref: PlayRef, readAt: string): string | null {
  const lease = acquireLease(f, { ...ref, id: `${ref.id}.pause` }, newRunId());
  if ("busy" in lease) return null;
  try {
    const rec = loadPause(f, ref);
    return rec && !rec.resuming && rec.verifiedAt < readAt ? setPauseAside(f, ref) : null;
  } catch {
    return null; // Not read, so not known: gw pause sets that one aside.
  } finally {
    lease.release();
  }
}

export function savePause(f: Factory, ref: PlayRef, rec: PauseRecord): PauseRecord {
  const signed = signRecord(f.root, PauseRecord.parse(rec) as unknown as Record<string, unknown>) as unknown as PauseRecord;
  writeJson(pausePath(f, ref), signed);
  return signed;
}

/**
 * Keep a pause record that can't be used next to where it was, so a new pause can start one. Pausing always works; what
 * the old record stopped is no longer known to be this play's, so resume leaves it.
 */
export function setPauseAside(f: Factory, ref: PlayRef): string {
  const path = pausePath(f, ref);
  let to = "";
  for (let i = 1; !to || existsSync(to); i++) to = `${path}.set-aside-${i}`;
  renameSync(path, to);
  return to;
}

/** Every other pause of the client's plays, for a start two paused plays share. `problem`: its record can't be used, so only its workflow says what it shares. */
export function otherPauses(f: Factory, ref: PlayRef): Array<{ ref: PlayRef; record: PauseRecord | null; problem?: string }> {
  const dir = pauseDir(f, ref.client);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((x) => x.endsWith(".json") && x !== `${ref.id}.json`).flatMap((x): Array<{ ref: PlayRef; record: PauseRecord | null; problem?: string }> => {
    const other = { client: ref.client, id: x.slice(0, -5) };
    try {
      const record = loadPause(f, other);
      return record ? [{ ref: other, record }] : [];
    } catch (e) {
      return [{ ref: other, record: null, problem: (e as Error).message }];
    }
  });
}

/**
 * What a view may say of a pause record. Only gw pause proves that nothing starts the play, and a resume ends that proof
 * before it sends anything. Without it, some of what starts the play may be live: a pause Clay refused part of, or a resume
 * that started part or couldn't read it back.
 */
export const isStopped = (rec: PauseRecord): boolean => rec.proven && !rec.resuming;
/** That gw pause got through for all that is the play's own, or for more: it is paused, whatever else can still start it. */
export const isPaused = (rec: PauseRecord): boolean => isStopped(rec) || (rec.onlyOthers === true && !rec.resuming);
/** What is said of one that isn't stopped. */
export const partOfIt = (client: string, rec: PauseRecord): string =>
  `${isPaused(rec) ? `still paused, but not everything that can start it is: ${rec.problems.join("; ")}` : "a pause or resume of it didn't finish, so part of it may be running"}${isPaused(rec) ? "." : ":"} gw check ${client} says what runs`;

/** Whether gw pause stopped this play and proved it, for views that must not raise a paused play as a problem. */
export function provenPause(f: Factory, ref: PlayRef): PauseRecord | null {
  try {
    const rec = standingPause(f, ref);
    return rec && isStopped(rec) ? rec : null;
  } catch {
    return null;
  }
}
