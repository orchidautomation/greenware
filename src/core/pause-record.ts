import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Factory, FactoryError } from "./factory.ts";
import { writeJson } from "./fsutil.ts";
import { signRecord, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { type PlayRef, refString } from "./play.ts";

/**
 * What `gw pause` stopped, so `gw resume` starts exactly that and nothing else. Signed with the factory's secret and
 * kept in the factory's private folder, where no stage may read or write. It is written before the first change is
 * sent to Clay: clayx lets a pause or a resume name only an id this record holds (src/clay/live-pause.ts).
 */

const PausedTrigger = z.object({
  id: z.string(), type: z.string(), status: z.string(), settings: z.record(z.string(), z.unknown()),
  /** Settings Clay couldn't show, so nothing compares them. */
  unread: z.array(z.string()).optional(),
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
  /** False for a workflow or schedule that calls this one. */
  own: z.boolean(),
  /** True when this pause stopped it. False: it was paused already, so resume leaves it alone. */
  ours: z.boolean(),
});
export type Start = z.infer<typeof Start>;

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
  starts: z.array(Start),
  /** Each workflow it touched, as it was before the pause. */
  states: z.array(LiveState),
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
    throw new FactoryError(`the pause record of ${refString(ref)} can't be read (${path}): ${(e as Error).message}. Pause or resume its triggers in Clay, then move the file aside`);
  }
  if (!verifyRecord(f.root, raw)) throw new FactoryError(`the pause record of ${refString(ref)} can't be trusted: ${unverifiedRecordProblem(f.root, path)}. Pause or resume its triggers in Clay, then move the file aside`);
  const rec = PauseRecord.safeParse(raw);
  if (!rec.success || rec.data.play !== refString(ref)) throw new FactoryError(`the pause record of ${refString(ref)} isn't one this version of Greenware can read (${path}). Pause or resume its triggers in Clay, then move the file aside`);
  return rec.data;
}

export function savePause(f: Factory, ref: PlayRef, rec: PauseRecord): PauseRecord {
  const signed = signRecord(f.root, PauseRecord.parse(rec) as unknown as Record<string, unknown>) as unknown as PauseRecord;
  writeJson(pausePath(f, ref), signed);
  return signed;
}

/** Every other pause of the client's plays, for a start two paused plays share. */
export function otherPauses(f: Factory, ref: PlayRef): Array<{ ref: PlayRef; record: PauseRecord }> {
  const dir = pauseDir(f, ref.client);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((x) => x.endsWith(".json") && x !== `${ref.id}.json`).flatMap((x) => {
    const other = { client: ref.client, id: x.slice(0, -5) };
    const record = loadPause(f, other);
    return record ? [{ ref: other, record }] : [];
  });
}

/** Whether gw pause stopped this play and proved it, for views that must not raise a paused play as a problem. */
export function provenPause(f: Factory, ref: PlayRef): PauseRecord | null {
  try {
    const rec = loadPause(f, ref);
    return rec?.proven && !rec.resuming ? rec : null;
  } catch {
    return null;
  }
}
