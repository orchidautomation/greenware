import { z } from "zod";
import { ClayUnavailableError, clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/**
 * Whether a version is live although Clay refused to publish the play's draft (ORCHID-770). A publish that never got an
 * answer can land minutes later, so one read after the refusal isn't the last word: the play is read again before Build
 * gets the draft, before Gate B asks, when Gate B is approved, before the next publish, and when a person stops it.
 */

/** How the stop starts when a version is live that no record of the play names (next.ts reads it). */
export const WENT_LIVE = "A version of this workflow is live in Clay, although Clay had refused to publish it";

/** The live snapshot, null when Clay shows none, or why it couldn't be read. */
export function liveSnapshot(f: Factory, play: PlayState, workflowId: string, stage: "human" | "publish" = "human"): { snapshotId: string | null } | { unread: string } {
  let r: ReturnType<typeof clayx>;
  try {
    r = clayx(["workflows", "get", workflowId], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
  } catch (e) {
    if (e instanceof ClayUnavailableError) return { unread: e.message };
    throw e;
  }
  const wf = z.object({ id: z.literal(workflowId), publishedSnapshotId: z.string().min(1).nullable() }).safeParse(r.json);
  return r.exitCode === 0 && wf.success ? { snapshotId: wf.data.publishedSnapshotId } : { unread: `workflows get ${workflowId} exited ${r.exitCode} without saying whether it is published` };
}

/** What a play whose draft Clay refused has to be stopped for, or null: nothing was refused, or Clay shows nothing live. */
export function liveAfterRefusal(f: Factory, play: PlayState): { live: string } | { unread: string } | null {
  if (!play.publishRefused) return null;
  const now = liveSnapshot(f, play, play.publishRefused.workflowId);
  if ("unread" in now) return now;
  return now.snapshotId ? { live: `${WENT_LIVE}: ${play.publishRefused.workflowId} at snapshot ${now.snapshotId}. An earlier publish may have landed late, or somebody published it in Clay; this play has no record of it` } : null;
}

/** The two ways on from a live version nobody recorded. The Clay CLI has no unpublish, so taking it down is done in Clay. */
export const liveWaysOn = (play: PlayState, then: string): string => `Unpublish it in Clay, then ${then}. To keep that version instead, end this play: gw stop ${refString(play)} --comment "<why it stays live>"`;
