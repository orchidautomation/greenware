import { z } from "zod";
import { ClayUnavailableError, clayx, notFound, refusedOnApproval } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { refString } from "./play.ts";
import { goLiveEdits } from "./golive.ts";
import { earlierPublishes, openPublishes, UNDECIDED } from "./publish-refusal.ts";
import type { PlayState } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";

/**
 * Whether a version is live although Clay refused to publish the play's draft (ORCHID-770). A publish that never got an
 * answer can land minutes later, so one read after the refusal isn't the last word: the play is read again before Build
 * gets the draft, before Gate B asks, when Gate B is approved, before the next publish, and when a person stops it.
 */

/** How the stop starts when a version is live that no record of the play names (next.ts reads it). */
export const WENT_LIVE = "A version of this workflow is live in Clay, although Clay had refused to publish it";

/** The live snapshot, null when Clay shows none, or why it couldn't be read. */
export function liveSnapshot(f: Factory, play: PlayState, workflowId: string, stage: "human" | "publish" = "human"): { snapshotId: string | null; deleted?: true } | { unread: string } {
  let r: ReturnType<typeof clayx>;
  try {
    r = clayx(["workflows", "get", workflowId], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
  } catch (e) {
    if (e instanceof ClayUnavailableError) return { unread: e.message };
    throw e;
  }
  if (notFound(r)) return { snapshotId: null, deleted: true };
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

/** How the stop starts when somebody published the workflow in Clay before Gate B was decided (next.ts reads it). */
export const LIVE_ALREADY = "A version of this workflow is live in Clay already";

/** How Gate B's review starts the line that says a yes publishes nothing, because the draft it is about is live already. */
export const LIVE_ITSELF = "this draft is live in Clay already";

/**
 * What is live of the workflow Gate B is about, for the person to hear before they say yes. `live`: a version Publish
 * would stop at, because it puts nothing over one. `same`: the very draft they decide on, so a yes only records it.
 */
export function liveAtGateB(f: Factory, play: PlayState): { live: string } | { unread: string } | { same: string } | null {
  const refused = liveAfterRefusal(f, play);
  if (play.publishRefused) return refused && "unread" in refused ? { unread: `whether a version is live since Clay refused the last draft (${refused.unread})` } : refused;
  const snap = play.deliverable === "workflow" ? shownSnapshot(f, play) : null;
  if (!snap) return null; // Without one nothing can be approved anyway.
  const now = liveSnapshot(f, play, snap.workflowId);
  if ("unread" in now) return { unread: `whether somebody published the workflow already (${now.unread})` };
  if (!now.snapshotId) return null;
  const edits = goLiveEdits(f, play);
  if (now.snapshotId === snap.snapshotId && typeof edits !== "string" && !edits.length) return { same: `${LIVE_ITSELF}: somebody published it there (${snap.workflowId} at snapshot ${now.snapshotId}). Approving puts it on record and publishes nothing again` };
  return { live: `${LIVE_ALREADY}: ${snap.workflowId} at snapshot ${now.snapshotId}. Somebody published it in Clay, and this play has no record of it. gw never publishes over a live version` };
}

/** The two ways on from a live version nobody recorded. The Clay CLI has no unpublish, so taking it down is done in Clay. */
export const liveWaysOn = (play: PlayState, then: string): string => `Unpublish it in Clay, then ${then}. To keep that version instead, end this play: gw stop ${refString(play)} --comment "<why it stays live>"`;

/** A request Clay holds a publish on, as `approvals get` shows it. */
export const HeldRequest = z.object({ decision: z.enum(["approved", "denied"]).nullable(), result: z.unknown() });

/** What Clay shows of a held publish: undecided (null), approved, denied, approved and then refused, or that it couldn't be read. */
export function approvalDecision(f: Factory, play: PlayState, id: string, stage: "human" | "publish"): "approved" | "denied" | "unread" | "refused" | null {
  let read: ReturnType<typeof clayx>;
  try {
    read = clayx(["approvals", "get", id], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
  } catch (e) {
    if (e instanceof ClayUnavailableError) return "unread";
    throw e;
  }
  const request = HeldRequest.extend({ id: z.literal(id) }).safeParse(read.json);
  if (read.exitCode !== 0 || !request.success) return "unread";
  return request.data.decision === "approved" && refusedOnApproval(request.data.result) ? "refused" : request.data.decision;
}

/** An earlier publish that may still put a version live: what it is, and what a person does about it. */
export interface MayLand {
  what: string;
  todo: string;
  /** Nobody knows what became of a call, so the draft waits for an answer about it. */
  answer?: true;
  /** Clay didn't show the request, so it may be decided already. */
  unread?: true;
}

/** A request nobody decided, or that couldn't be read. */
const requestOut = (id: string, decision: "unread" | null): MayLand =>
  decision ? { what: `Clay approval ${id} couldn't be read, and it may still publish this draft`, todo: "Wait until Clay answers", unread: true } : { what: `Clay approval ${id} ${UNDECIDED}`, todo: `Deny ${id} in Clay` };

/**
 * Why a version may still go live although Clay shows none, or null: an earlier publish of this play that waits for a
 * decision in Clay, or one whose answer never came. No wait ends that, however long: only seeing the version live, the
 * request denied, or a person who looked in Clay and recorded that it didn't happen. `read` gets every request read on
 * the way: it ends at the first that isn't decided.
 */
export function stillOut(f: Factory, play: PlayState, stage: "human" | "publish", read: NonNullable<PlayState["publishSeen"]>["requests"] = {}): MayLand | null {
  const { running, open, held, workflowId } = earlierPublishes(f, play);
  if (running) return { what: "Another gw process is still publishing it", todo: "Wait until that has ended" };
  // What became of an approval is read from its request.
  const ask = open.filter((c) => c.args[0] !== "approvals");
  for (const h of held) {
    const decision = approvalDecision(f, play, h.id, stage);
    read[h.id] = decision ?? "undecided";
    if (!decision || decision === "unread") return requestOut(h.id, decision);
    if (decision === "approved" && !h.settled) ask.push(...h.ask.filter((c) => !ask.includes(c)));
  }
  return ask.length ? { ...openPublishes(play, ask, workflowId ?? "the workflow"), answer: true } : null;
}

/**
 * What a play stopped at Publish leaves in Clay, or null when nothing it sent is live or can still go live. Asked by
 * whoever takes the play out of Publish: `gw reopen`, which gives the draft to Build or Plan, and `gw stop`.
 */
export function leftByPublish(f: Factory, play: PlayState, read?: NonNullable<PlayState["publishSeen"]>["requests"]): (Omit<MayLand, "todo"> & { todo?: string }) | null {
  if (play.stage !== "publish" || play.deliverable !== "workflow") return null;
  const wf = earlierPublishes(f, play).workflowId;
  if (!wf) return null;
  let deleted = false;
  const live = (): { what: string; todo?: string } | null => {
    const now = liveSnapshot(f, play, wf);
    deleted = "deleted" in now;
    if ("unread" in now) return { what: `Clay didn't say whether a version is live (${now.unread})`, todo: `Look at ${wf} in Clay` };
    return now.snapshotId ? { what: `${wf} is live in Clay at snapshot ${now.snapshotId}` } : null;
  };
  // Read again last of all: a publish can land while its request is being read.
  // Nothing of a deleted workflow is live, and nothing sent for it can land.
  return live() ?? (deleted ? null : stillOut(f, play, "human", read) ?? live());
}

/**
 * Every publish of a workflow play that Clay may still carry out, whatever stage the play is at: for `gw stop` and
 * `gw retire`, after which nobody looks again. `published`: the play has a version on record, so only a request Clay
 * still holds is open.
 */
export function openInClay(f: Factory, play: PlayState, published: boolean): MayLand[] {
  const { held, workflowId } = earlierPublishes(f, play);
  if (play.deliverable !== "workflow" || !workflowId) return [];
  // What gw approved itself, with Clay's yes to it, was decided then: only a version that isn't on record leaves it open.
  const mine = published ? held.filter((h) => !h.ask.some((c) => c.args[0] === "approvals" && "exitCode" in c && c.exitCode === 0)) : held;
  if (published && !mine.length) return [];
  const now = liveSnapshot(f, play, workflowId);
  if ("deleted" in now) return []; // nothing sent for it can land
  const read: NonNullable<PlayState["publishSeen"]>["requests"] = {};
  const first = published ? null : stillOut(f, play, "human", read);
  // Once a version is live, a publish without an answer says nothing more.
  const settled = "snapshotId" in now && now.snapshotId !== null;
  const rest = mine.filter((h) => !read[h.id]).flatMap((h) => {
    const decision = approvalDecision(f, play, h.id, "human");
    return !decision || decision === "unread" ? [requestOut(h.id, decision)] : [];
  });
  return [...(first && !(first.answer && settled) ? [first] : []), ...rest];
}
