import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ClayUnavailableError, clayx, notFound } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { CANT_TELL, MADE_BEFORE } from "./conversion.ts";
import { readJson } from "./fsutil.ts";
import { isGateApproved, loadApproval } from "./gates.ts";
import { goLiveEdits } from "./golive.ts";
import { goLiveJournal } from "./golive-publish.ts";
import { liveSnapshot, liveWaysOn, WENT_LIVE } from "./live-version.ts";
import { buildsFunction } from "./pipeline.ts";
import { appendEvent, refString } from "./play.ts";
import { CUT_OFF, earlierPublishes, MAY_LAND, UNDECIDED } from "./publish-refusal.ts";
import { resolveInterruptedCall } from "./ledger.ts";
import type { PlayState } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";

/**
 * The way on from a stop at Publish that a retry only repeats and a reopening is refused for (ORCHID-794): somebody
 * published the workflow in Clay, edited it while it was being published, or deleted it. What Clay shows decides which
 * it is, never the words of the failure.
 */

/** How a stop starts when Clay shows a version live that Gate B didn't approve (next.ts reads it). */
export const NOT_APPROVED = "Clay shows a version live that Gate B didn't approve";
export const notApproved = (play: PlayState, workflowId: string, detail: string, settingsOnly = false): string =>
  `${NOT_APPROVED}: ${workflowId} ${detail}. gw recorded nothing.${play.deliverable === "workflow" ? ` It runs like that now, so stop it first: ${pauseCommand(play)}.` : ""} ${liveWaysOn(play, `gw retry ${refString(play)}`)}${settingsOnly ? `. Or set those back in Clay and publish it there: gw retry ${refString(play)} then records it` : ""}`;
/** How a stop starts when the approved version is live and Clay can't show any more that its settings are (next.ts reads it). */
export const NEVER_SHOWN = "The approved version is live, and gw can't confirm the settings it runs with";
/** Only a new version settles that, once this one is unpublished. */
export const neverShown = (play: PlayState, workflowId: string, detail: string): string =>
  `${NEVER_SHOWN}: ${workflowId}: ${detail}. gw recorded nothing. It runs like that now, so stop it first: ${pauseCommand(play)}. ${liveWaysOn(play, `gw reopen ${refString(play)} --gate B --comment "The live settings can't be confirmed: build it again"`)}`;

/** How a stop says that the approved version is live and a read that proves its settings failed (next.ts reads it). */
export const LIVE_UNANSWERED = "a read of what it runs with failed";
/** Nothing is wrong with it as far as anybody knows, so nobody is told to pause or unpublish it. */
export const liveUnanswered = (play: PlayState, workflowId: string, snapshotId: string, why: string): string =>
  `${workflowId} is live at the approved snapshot ${snapshotId}, and ${LIVE_UNANSWERED} (${why}). gw recorded nothing. gw retry ${refString(play)} reads it again: while that version is live, it records it and publishes nothing`;

/** The snapshot that goes live under the Gate B approval that stands, by the play's records. Null when they don't say. */
export function approvedToGoLive(f: Factory, play: PlayState): string | null {
  try {
    const approval = isGateApproved(f, play, "B") ? loadApproval(f, play, "B") : null;
    const edits = goLiveEdits(f, play);
    if (!approval || typeof edits === "string") return null;
    return (edits.length ? goLiveJournal(f, play, approval.artifactHash)?.goLiveSnapshotId : shownSnapshot(f, play)?.snapshotId) ?? null;
  } catch {
    return null; // a damaged record says nothing, so no version counts as approved by it
  }
}

export const pauseCommand = (play: PlayState): string => `gw pause ${refString(play)}`;

/** What a stop says when it names the version live itself, and what comes after unpublishing it. */
export const NO_RECORD = "this play has no record of that: somebody published it in Clay";

/** How a stop says that Clay may still show less of a function it has just made than there is (same-stop.ts reads it). */
export const NOT_YET = "a moment ago and doesn't";

/** How a stop says that the workflow is gone (next.ts reads it). */
export const DELETED = "was deleted in Clay, so there is nothing to publish";
export const buildAgain = (play: PlayState): string => `gw reopen ${refString(play)} --gate B --comment "The workflow was deleted in Clay: build it again"`;
export const deletedInClay = (play: PlayState, workflowId: string): string => `${workflowId} ${DELETED}. ${buildAgain(play)} has Build make it again, and asks you at Gate B`;

/** The same once it had gone live: Document finds nothing left to describe. */
export const deletedOnceLive = (play: PlayState, workflowId: string): string => `This play was published, and nothing of it is live any more: ${deletedInClay(play, workflowId)}. To leave it at that, end the play: ${endPlay(play)}`;

/** How a stop says that nothing gw can do finishes this play (next.ts reads it). */
export const CANT_FINISH = "This play can't finish";
export const endPlay = (play: PlayState): string => `gw stop ${refString(play)} --comment "<what Clay shows>"`;
/** Where such a stop goes on from what it says happened. */
export const NOTHING_DONE = "Nothing was recorded, and nothing is sent again";
export const newPlay = (play: PlayState): string => `gw idea ${play.client} "change ${refString(play)}: <what to change>"`;
/** `left`: what is still in Clay that nobody approved, and what the person does about it (functionsLeft, madeSince). */
export const cantFinish = (play: PlayState, left?: string): string =>
  `${NOTHING_DONE}. ${CANT_FINISH}. ${left ? `${left}. Then end` : "End"} the play: ${endPlay(play)}. The way on is a new play: ${newPlay(play)}`;
/** That part of the stop, for the next step. */
export const leftOf = (said: string): string | undefined => new RegExp(`${CANT_FINISH}\\. (.*)\\. Then end the play: `).exec(said)?.[1];

/** Whether Clay says this workflow doesn't exist. `unread`: it said neither, and that is never taken for an answer. */
export function isDeleted(f: Factory, play: PlayState, workflowId: string, stage: "human" | "publish" | "document"): boolean | { unread: string } {
  try {
    const r = clayx(["workflows", "get", workflowId], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
    if (notFound(r)) return true;
    return r.exitCode === 0 && (r.json as { id?: unknown } | undefined)?.id === workflowId ? false : { unread: `workflows get ${workflowId} exited ${r.exitCode}` };
  } catch (e) {
    if (e instanceof ClayUnavailableError) return { unread: e.message };
    throw e;
  }
}

/**
 * Whether the live version is newer than what gw sent (`sent`), or that itself. An older one was live before, so an
 * accepted publish may still land after it. False too when Clay doesn't show it.
 */
export function wentLiveSince(f: Factory, play: PlayState, workflowId: string, live: string, sent: string): boolean {
  if (live === sent) return true;
  const list = clayx(["workflows", "snapshots", "list", workflowId], { factory: f, client: loadClient(f, play.client), stage: "publish", play, mode: f.config.clay });
  const ids = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(list.json).data?.data.map((x) => x.id) ?? [];
  return list.exitCode === 0 && ids.includes(live) && ids.includes(sent) && ids.indexOf(live) < ids.indexOf(sent);
}

/** A publish Clay accepted has landed once a version is live that wasn't before it (wentLiveSince): nobody has to say what became of it. */
export function settleAccepted(f: Factory, play: PlayState, snapshotId: string): void {
  for (const c of earlierPublishes(f, play).open) {
    if (c.resolution || !("exitCode" in c) || c.exitCode !== 0) continue;
    resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", seenLive: true, note: `Clay accepted this publish, and Greenware read snapshot ${snapshotId} live after it` });
  }
}

/** Stops that already say what the person does in Clay first. A workflow deleted since makes the first ones moot. */
const liveSaid = () => [WENT_LIVE, NOT_APPROVED, NEVER_SHOWN, NO_RECORD, "the go-live read-back"];
const settledSaid = () => [DELETED, CANT_FINISH, CANT_TELL, MADE_BEFORE, MAY_LAND, UNDECIDED, CUT_OFF];

/** Whether Clay made this play's function, or holds the request for it: what became of the source since is no way on. */
function functionSent(f: Factory, play: PlayState): boolean {
  const journal = join(f.root, ".greenware", "function-publish", play.client, `${play.id}.json`);
  if (!buildsFunction(play.deliverable) || !existsSync(journal)) return false;
  const sent = readJson(journal, z.object({ receipt: z.unknown().optional(), requestId: z.string().optional(), refused: z.boolean().optional() }));
  return Boolean(sent.receipt || (sent.requestId && !sent.refused));
}

type Stopped = { ok: false; error: string; draft?: unknown; backToGateB?: true };
type Seen = { seen?: PlayState["publishSeen"] };

/**
 * A stop at Publish, with the way on that works when the workflow was deleted, or is live without this play having
 * recorded it. `passes`: what stopped it passes with time, so Publish runs again by itself and nothing is read here.
 */
export function withWayOn<R extends { ok: true } | Stopped>(f: Factory, play: PlayState, r: R, passes: () => boolean): R & Seen {
  const snap = shownSnapshot(f, play);
  if (functionSent(f, play)) return r;
  if (r.ok || r.draft || r.backToGateB || !snap || play.deliverable === "one_off_search" || settledSaid().some((x) => r.error.includes(x)) || passes()) return r;
  const say = (error: string): R => {
    appendEvent(f, play, "note", { message: `Publish stopped: ${r.error}` }, "publish");
    return { ...r, error };
  };
  if (isDeleted(f, play, snap.workflowId, "publish") === true) {
    const gone: Seen = { seen: { live: null, requests: {}, sent: earlierPublishes(f, play).count, gone: true } }; // nothing sent for it can go live any more
    return { ...say(deletedInClay(play, snap.workflowId)), ...gone };
  }
  const now = liveSnapshot(f, play, snap.workflowId, "publish");
  // What already says to unpublish it and to retry is the way on.
  if (liveSaid().some((x) => r.error.includes(x)) || "unread" in now || !now.snapshotId || (/unpublish/i.test(r.error) && !/gw re(open|ject)|[Rr]eopen(s|ing)? Gate/.test(r.error))) return r;
  // The approved version itself is live: what stopped this says what is missing.
  const approval = loadApproval(f, play, "B");
  const goes = (approval && goLiveJournal(f, play, approval.artifactHash)?.goLiveSnapshotId) ?? snap.snapshotId;
  if (play.deliverable === "workflow" && now.snapshotId === goes) return r;
  if (wentLiveSince(f, play, snap.workflowId, now.snapshotId, goes)) settleAccepted(f, play, now.snapshotId);
  return say(notApproved(play, snap.workflowId, `is at snapshot ${now.snapshotId}, and this play has no record of publishing that. Somebody published it in Clay, or edited it while gw published it`));
}
