import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, type PlayRef, playDir, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { playSnapshot, signedSnapshot } from "./snapshot.ts";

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
  /** What it published, when the signed records still say so and something else about the record is wrong. */
  live?: LivePlay;
}

const At = { publishedSnapshotId: z.string().nullish(), publishedAt: z.string().refine((x) => Number.isFinite(Date.parse(x)), "publishedAt isn't a date") };
const PublishedWorkflow = z.looseObject({ workflowId: z.string().min(1), url: z.string().nullish(), ...At });
const PublishedFunction = z.looseObject({ functionId: z.string().min(1), sourceWorkflowId: z.string().nullish(), ...At });
const Receipt = z.looseObject({ receipt: z.looseObject({ workflow: z.looseObject({ id: z.string().min(1) }) }) });

/** How far ahead of this machine's clock a publish may be: two machines' clocks differ by minutes, not by days. */
const CLOCKS_DIFFER_MS = 10 * 60_000;

export const isUnread = (x: LivePlay | UnreadLivePlay): x is UnreadLivePlay => "problem" in x;
/** What a play has live, whatever else is wrong with its record; null when nobody can tell. */
export const targetOf = (x: LivePlay | UnreadLivePlay): LivePlay | null => (isUnread(x) ? (x.live ?? null) : x);

/**
 * The workflow this factory's own records say the play published: the signed snapshot, or for a function the receipt
 * Publish keeps in the factory's private folder. published.json is a plain file anyone can edit, so it is never enough
 * by itself to change something in Clay.
 */
function signedTarget(f: Factory, play: PlayState): string | null {
  if (!buildsFunction(play.deliverable)) return playSnapshot(f, play).snap?.workflowId ?? null;
  return receiptWorkflow(f, play);
}

/** The workflow Clay made of a function play, by the receipt Publish keeps. */
function receiptWorkflow(f: Factory, ref: PlayRef): string | null {
  try {
    return Receipt.parse(JSON.parse(readFileSync(join(f.root, ".greenware", "function-publish", ref.client, `${ref.id}.json`), "utf8"))).receipt.workflow.id;
  } catch {
    return null;
  }
}

/** Every workflow the signed records name as this play's, also when its state.json or published.json can't be read. */
export function signedWorkflows(f: Factory, ref: PlayRef): string[] {
  const snap = signedSnapshot(f, ref);
  const own = snap?.play === undefined || snap.play === refString(ref) ? snap?.workflowId : undefined;
  return [...new Set([receiptWorkflow(f, ref) ?? own].filter((x) => x !== undefined))];
}

/** A play that got past Publish: it has something live, or had. */
const published = (play: PlayState) => play.stage === "document" || play.status === "done";

/** A play's publish record, or null when it published nothing that keeps running (a segment, a one-off search). */
export function livePlay(f: Factory, play: PlayState): LivePlay | UnreadLivePlay | null {
  const fn = buildsFunction(play.deliverable);
  if (!fn && play.deliverable !== "workflow") return null;
  const path = join(playDir(f, play), "published.json");
  const ref = refString(play);
  const unsure = "so nobody can tell whether it still runs";
  if (!existsSync(path)) return published(play) ? { play, ref, problem: `it finished, but its publish record (published.json) is missing, ${unsure}` } : null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { play, ref, problem: `its publish record can't be read (published.json: ${(e as Error).message}), ${unsure}` };
  }
  const rec = (fn ? PublishedFunction : PublishedWorkflow).safeParse(raw);
  if (!rec.success) return { play, ref, problem: `its publish record names no live ${fn ? "function" : "workflow"} (published.json), ${unsure}` };
  const d = rec.data as { workflowId?: string; functionId?: string; url?: string | null; publishedSnapshotId?: string | null; publishedAt: string };
  const live: LivePlay = { play, ref, kind: fn ? "function" : "workflow", workflowId: (fn ? d.functionId : d.workflowId)!, publishedSnapshotId: d.publishedSnapshotId ?? null, publishedAt: d.publishedAt, url: d.url ?? null };
  const signed = signedTarget(f, play);
  if (signed && signed !== live.workflowId) return { play, ref, problem: `published.json names ${live.workflowId}, but ${fn ? "Publish's receipt" : "the signed snapshot"} names ${signed}, so Greenware can't tell which one is live` };
  if (Date.parse(live.publishedAt) > Date.now() + CLOCKS_DIFFER_MS) return { play, ref, live, problem: `published.json says it was published at ${live.publishedAt}, which is still to come, so its runs since can't be checked` };
  return live;
}

export function livePlays(f: Factory, client?: string): Array<LivePlay | UnreadLivePlay> {
  return listPlays(f, client).flatMap((p) => livePlay(f, p) ?? []);
}

export interface PauseTarget extends Pick<LivePlay, "kind" | "workflowId" | "url"> {
  /** Why only published.json says this workflow is the play's: a person has to confirm it. */
  unsigned?: string;
}

/**
 * The workflow `gw pause` acts on. A publish that Clay confirmed but Greenware never recorded still runs, so a workflow
 * play past Gate B without a record falls back to its signed snapshot. A string is why there is none.
 */
export function pauseTarget(f: Factory, play: PlayState): PauseTarget | string {
  const got = livePlay(f, play);
  const live = got && targetOf(got);
  const signed = signedTarget(f, play);
  if (live) {
    if (signed) return live;
    const problem = live.kind === "workflow" ? playSnapshot(f, play).problem : undefined;
    return { ...live, unsigned: problem ?? `it has no ${live.kind === "function" ? "publish receipt" : "signed snapshot"}: an older version of Greenware published it, or the file is gone` };
  }
  // published.json is there and disagrees with the signed record: one of the two was changed, and neither is picked.
  if (got && isUnread(got) && got.problem.startsWith("published.json names")) return `${got.problem}. Nothing was changed: pause it in Clay`;
  if (signed && (got || play.stage === "publish")) return { kind: buildsFunction(play.deliverable) ? "function" : "workflow", workflowId: signed, url: null };
  if (got && isUnread(got)) return `${refString(play)}: ${got.problem}. Nothing was changed: pause it in Clay`;
  return `${refString(play)} hasn't published anything that runs in Clay, so there is nothing to pause`;
}
