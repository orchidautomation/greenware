import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, playDir, type PlayRef, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * Every play Greenware put live, whatever its status now: one that stopped in Document, or was reopened, still runs in
 * Clay (ORCHID-762). A publish record is what makes a play live, so one that can't be read is a problem to show, never
 * a play to skip.
 */
export interface LivePlay {
  play: PlayState;
  ref: string;
  /** A function (a function or routine play) is started by what calls it, and has no approved triggers of its own. */
  kind: "workflow" | "function";
  /** What runs in Clay: the published workflow, or the published function's own workflow. */
  workflowId: string;
  publishedSnapshotId: string | null;
  publishedAt: string;
  url: string | null;
}
export interface UnreadLivePlay {
  play: PlayState;
  ref: string;
  problem: string;
}

const At = { publishedSnapshotId: z.string().nullish(), publishedAt: z.string().refine((x) => Number.isFinite(Date.parse(x)), "publishedAt isn't a date") };
const PublishedWorkflow = z.looseObject({ workflowId: z.string().min(1), url: z.string().nullish(), ...At });
const PublishedFunction = z.looseObject({ functionId: z.string().min(1), ...At });

export const isUnread = (x: LivePlay | UnreadLivePlay): x is UnreadLivePlay => "problem" in x;

/** A play's publish record, or null when it published nothing that keeps running (a segment, a one-off search). */
export function livePlay(f: Factory, play: PlayState): LivePlay | UnreadLivePlay | null {
  const fn = buildsFunction(play.deliverable);
  if (!fn && play.deliverable !== "workflow") return null;
  const path = join(playDir(f, play), "published.json");
  if (!existsSync(path)) return null;
  const ref = refString(play);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { play, ref, problem: `its publish record can't be read (published.json: ${(e as Error).message}), so nobody can tell whether it still runs` };
  }
  const rec = (fn ? PublishedFunction : PublishedWorkflow).safeParse(raw);
  if (!rec.success) return { play, ref, problem: `its publish record names no live ${fn ? "function" : "workflow"} (published.json), so nobody can tell whether it still runs` };
  const d = rec.data as { workflowId?: string; functionId?: string; url?: string | null; publishedSnapshotId?: string | null; publishedAt: string };
  return { play, ref, kind: fn ? "function" : "workflow", workflowId: (fn ? d.functionId : d.workflowId)!, publishedSnapshotId: d.publishedSnapshotId ?? null, publishedAt: d.publishedAt, url: d.url ?? null };
}

export function livePlays(f: Factory, client?: string): Array<LivePlay | UnreadLivePlay> {
  return listPlays(f, client).flatMap((p) => livePlay(f, p) ?? []);
}

/**
 * The workflow `gw pause` acts on. A publish that Clay confirmed but Greenware never recorded still runs, so a workflow
 * play past Gate B without a record falls back to its signed snapshot. A string is why there is none.
 */
export function pauseTarget(f: Factory, play: PlayState): Pick<LivePlay, "kind" | "workflowId" | "url"> | string {
  const ref: PlayRef = play;
  const live = livePlay(f, play);
  const snap = snapshotOf(f, ref);
  if (live && !isUnread(live)) {
    if (live.kind === "workflow" && snap && snap.workflowId !== live.workflowId) return `published.json names ${live.workflowId}, but the signed snapshot names ${snap.workflowId}, so Greenware can't tell which one is live. Nothing was changed: pause it in Clay`;
    return live;
  }
  if (play.deliverable === "workflow" && snap && (live || play.stage === "publish")) return { kind: "workflow", workflowId: snap.workflowId, url: null };
  if (live) return `${live.problem}. Nothing was changed: pause it in Clay`;
  return `${refString(ref)} hasn't published anything that runs in Clay, so there is nothing to pause`;
}
