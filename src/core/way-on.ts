import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ClayUnavailableError, clayx, notFound } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readJson } from "./fsutil.ts";
import { liveSnapshot, liveWaysOn, WENT_LIVE } from "./live-version.ts";
import { buildsFunction } from "./pipeline.ts";
import { appendEvent, refString } from "./play.ts";
import { CUT_OFF, earlierPublishes, MAY_LAND, UNDECIDED } from "./publish-refusal.ts";
import { resolveInterruptedCall } from "./ledger.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * The way on from a stop at Publish that a retry only repeats and a reopening is refused for (ORCHID-794): somebody
 * published the workflow in Clay, edited it while it was being published, or deleted it. What Clay shows decides which
 * it is, never the words of the failure.
 */

/** How a stop starts when Clay shows a version live that Gate B didn't approve (next.ts reads it). */
export const NOT_APPROVED = "Clay shows a version live that Gate B didn't approve";
export const notApproved = (play: PlayState, workflowId: string, detail: string): string =>
  `${NOT_APPROVED}: ${workflowId} ${detail}. gw recorded nothing. ${liveWaysOn(play, `gw retry ${refString(play)}`)}`;

/** What a stop says when it names the version live itself, and what comes after unpublishing it. */
export const NO_RECORD = "this play has no record of that: somebody published it in Clay";

/** How a stop says that the workflow is gone (next.ts reads it). */
export const DELETED = "was deleted in Clay, so there is nothing to publish";
export const buildAgain = (play: PlayState): string => `gw reopen ${refString(play)} --gate B --comment "The workflow was deleted in Clay: build it again"`;
export const deletedInClay = (play: PlayState, workflowId: string): string => `${workflowId} ${DELETED}. ${buildAgain(play)} has Build make it again, and asks you at Gate B`;

/** How a stop says that nothing gw can do finishes this play (next.ts reads it). */
export const CANT_FINISH = "This play can't finish";
export const endPlay = (play: PlayState): string => `gw stop ${refString(play)} --comment "<what Clay shows>"`;
export const cantFinish = (play: PlayState): string =>
  `Nothing was recorded, and nothing is sent again. ${CANT_FINISH}: look at it in Clay, and delete there what shouldn't be used. Then end the play: ${endPlay(play)}. To have it built again, start a new play: gw idea ${play.client} "change ${refString(play)}: <what to change>"`;

/** Whether Clay says this workflow doesn't exist. An answer that couldn't be read says nothing. */
export function isDeleted(f: Factory, play: PlayState, workflowId: string, stage: "human" | "publish"): boolean {
  try {
    return notFound(clayx(["workflows", "get", workflowId], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay }));
  } catch (e) {
    if (e instanceof ClayUnavailableError) return false;
    throw e;
  }
}

/** A publish Clay accepted has landed once a version is live, whichever it is: nobody has to say what became of it. */
export function settleAccepted(f: Factory, play: PlayState, snapshotId: string): void {
  for (const c of earlierPublishes(f, play).open) {
    if (c.resolution || !("exitCode" in c) || c.exitCode !== 0) continue;
    resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", seenLive: true, note: `Clay accepted this publish, and Greenware read snapshot ${snapshotId} live after it` });
  }
}

/** Stops that already say what the person does in Clay first. A workflow deleted since makes the first ones moot. */
const LIVE_SAID = [WENT_LIVE, NOT_APPROVED, NO_RECORD, "the go-live read-back"];
const SETTLED = [DELETED, CANT_FINISH, MAY_LAND, UNDECIDED, CUT_OFF];

/** Whether Clay made this play's function, or holds the request for it: what became of the source since is no way on. */
function functionSent(f: Factory, play: PlayState): boolean {
  const journal = join(f.root, ".greenware", "function-publish", play.client, `${play.id}.json`);
  if (!buildsFunction(play.deliverable) || !existsSync(journal)) return false;
  const sent = readJson(journal, z.object({ receipt: z.unknown().optional(), requestId: z.string().optional(), refused: z.boolean().optional() }));
  return Boolean(sent.receipt || (sent.requestId && !sent.refused));
}

type Stopped = { ok: false; error: string; draft?: unknown; backToGateB?: true };

/**
 * A stop at Publish, with the way on that works when the workflow was deleted, or is live without this play having
 * recorded it. `passes`: what stopped it passes with time, so Publish runs again by itself and nothing is read here.
 */
export function withWayOn<R extends { ok: true } | Stopped>(f: Factory, play: PlayState, r: R, passes: () => boolean): R {
  const snap = snapshotOf(f, play);
  if (functionSent(f, play)) return r;
  if (r.ok || r.draft || r.backToGateB || !snap || play.deliverable === "one_off_search" || SETTLED.some((x) => r.error.includes(x)) || passes()) return r;
  const say = (error: string): R => {
    appendEvent(f, play, "note", { message: `Publish stopped: ${r.error}` }, "publish");
    return { ...r, error };
  };
  if (isDeleted(f, play, snap.workflowId, "publish")) return say(deletedInClay(play, snap.workflowId));
  const now = liveSnapshot(f, play, snap.workflowId, "publish");
  // What already says to unpublish it and to retry is the way on.
  if (LIVE_SAID.some((x) => r.error.includes(x)) || "unread" in now || !now.snapshotId || (/unpublish/i.test(r.error) && !/gw re(open|ject)|[Rr]eopen(s|ing)? Gate/.test(r.error))) return r;
  settleAccepted(f, play, now.snapshotId);
  return say(notApproved(play, snap.workflowId, `is at snapshot ${now.snapshotId}, and this play has no record of publishing that. Somebody published it in Clay, or edited it while gw published it`));
}
