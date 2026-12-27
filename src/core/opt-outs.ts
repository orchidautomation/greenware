import { checkedItems, loadCheck } from "./check.ts";
import type { Factory } from "./factory.ts";
import { nodeReach } from "./golive.ts";
import type { InboxItem } from "./inbox.ts";
import { updateListCommand } from "./live-lists.ts";
import { type LivePlay, livePlays, targetOf } from "./live-plays.ts";
import { sharedMap, startsNow } from "./live-starts.ts";
import { provenPause } from "./pause-record.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { specLists } from "./held-lists.ts";
import { buildsFunction } from "./pipeline.ts";
import { playSnapshot } from "./snapshot.ts";
import { planSuppressionHashes, suppressionListDrift, suppressionListHash, suppressionListSince } from "./suppression.ts";

/**
 * Live plays that hold an old opt-out list (ORCHID-762). Build writes each list into the workflow, so saving a new one
 * changes nothing in Clay: until the play is updated, or stopped, people who just opted out are still contacted. Which
 * list a play holds is read from the signed snapshot. Whether anything can start it is read from Clay when a list is
 * saved (listsNow); the inbox makes no Clay call, so it only repeats what the last read found, and says when that was.
 */
export interface OldList {
  live: LivePlay;
  ref: string;
  /** Lists saved again since this workflow was built. */
  lists: string[];
  /** Lists it uses, but no record says which version. */
  unknown: string[];
  /** A step of it can reach outside Clay. Anything Greenware can't prove inside counts. */
  sends: boolean;
}

/** The same, with what Clay said a moment ago. */
export interface ListNow extends OldList {
  /** Nothing can start it: every trigger, caller and schedule read back stopped. */
  stopped: boolean;
  /** Why Greenware can't say it is stopped, though it saw nothing live. It counts as sending. */
  doubt?: string;
  /** Clay says it isn't published, and `doubt` is what could start it all the same. */
  unpublished?: true;
}

const sends = (snap: SnapshotRecord | null) => {
  const steps = Object.entries(snap?.draftNodes ?? {}).filter(([id]) => id !== "(edges)");
  return !steps.length || steps.some(([, n]) => !n.nodeType || !nodeReach(n.nodeType, n.tools).inside);
};

export function oldLists(f: Factory, client?: string): OldList[] {
  return livePlays(f, client).flatMap((entry) => {
    const live = targetOf(entry);
    if (!live) return []; // gw check names a play whose publish record can't be read
    const { snap } = playSnapshot(f, live.play, live.kind === "workflow" ? live.workflowId : undefined);
    const lists = suppressionListDrift(f, live.play, snap?.suppressionHashes);
    const unknown = snap?.suppressionHashes ? [] : buildsFunction(live.play.deliverable) ? specLists(f, live.play) : Object.keys(planSuppressionHashes(f, live.play));
    return lists.length || unknown.length ? [{ live, ref: live.ref, lists, unknown, sends: sends(snap) }] : [];
  });
}

/** Which of them can still start, read from Clay now. A pause record or an earlier check is never taken as the answer. */
export function listsNow(f: Factory, client: string, who = "gw client suppression"): ListNow[] {
  const old = oldLists(f, client);
  if (!old.length) return [];
  const map = sharedMap(f, old[0]!.live.play, who);
  return old.flatMap((x): ListNow[] => {
    try {
      const now = startsNow(f, x.live, map, who);
      const stopped = !now.live.length && !now.problems.length;
      // A retired play was unpublished first: it is worth a line only when something can start it after all.
      if (stopped && x.live.play.status === "retired") return [];
      return [{ ...x, stopped, ...(!now.live.length && now.problems.length ? { doubt: now.problems.join("; "), ...(now.unpublished && !now.unread.length ? { unpublished: true as const } : {}) } : {}) }];
    } catch (e) {
      return [{ ...x, stopped: false, doubt: (e as Error).message }];
    }
  });
}

const named = (names: string[]) => names.map((x) => `"${x}"`).join(", ");
const day = (iso: string) => iso.slice(0, 10);

/** What the last read of Clay found, when it found that nothing starts the play: by gw pause, or by the last gw check. */
function lastSeenStopped(f: Factory, live: LivePlay, checked: readonly InboxItem[]): string | null {
  // A check since then found something that starts it, or couldn't rule it out.
  if (checked.some((x) => x.key === `drift:${live.ref}:unpaused` || x.key === `drift:${live.ref}:unproven`)) return null;
  const paused = provenPause(f, live.play);
  if (paused) return `paused when Clay was last read (${day(paused.verifiedAt)})`;
  if (!checked.some((x) => x.kind === "off" && x.stopped && x.play === live.ref)) return null;
  return `off when gw check last looked (${day(loadCheck(f, live.play.client)?.checkedAt ?? "")})`;
}

/** One item per live play that holds an old list, or one nobody can date. A play last seen stopped is still listed: only a read made now can say it is. */
export function optOutItems(f: Factory, client: string | undefined, checked: readonly InboxItem[]): InboxItem[] {
  const about = (ref: string) => checked.filter((x) => x.play === ref);
  // A retired play was turned off on purpose: it is worth an item once gw check finds that something may start it.
  return oldLists(f, client).filter((x) => x.live.play.status !== "retired" || about(x.ref).some((y) => !y.stopped)).map((x) => {
    const client = x.live.play.client;
    const known = x.lists.length > 0;
    const lists = known ? x.lists : x.unknown;
    const seen = lastSeenStopped(f, x.live, checked);
    const since = lists.flatMap((name) => suppressionListSince(f, client, name) ?? []).sort().at(-1);
    const maybe = !known || about(x.ref).some((y) => y.kind === "off" && !y.stopped);
    const holds = known ? `it still holds the old ${named(lists)} list${lists.length === 1 ? "" : "s"}` : `no record says which version of ${named(lists)} it holds`;
    return {
      key: `opt-out:${x.ref}`, kind: "opt-out" as const, client, play: x.ref,
      title: seen ? `${holds.replace(/^it /, "")}; ${seen}` : !x.sends ? `${holds.replace(/^it /, "")}; it sends nothing outside Clay` : `${maybe ? "may be contacting" : "contacting"} people on the new list: ${holds}`,
      ...(since ? { since } : {}),
      facts: lists.map((name) => `${known ? "" : "unknown:"}${name}:${suppressionListHash(f, client, name) ?? "missing"}`).join(","),
      next: x.live.play.status === "retired" ? `gw pause ${x.ref}` : updateListCommand(client, x.ref, lists[0]!),
      detail: `${known ? "Its live workflow was built with the earlier list." : "Treat it as holding an earlier list."} gw pause ${x.ref} stops it now; the updated play replaces it once it is published and this one is turned off.`,
      ...(seen ? { stopped: true as const } : {}),
    };
  });
}

/** Everything the inbox says about plays that are live. */
export function liveItems(f: Factory, client?: string): InboxItem[] {
  const checked = checkedItems(f, client);
  return [...checked, ...optOutItems(f, client, checked)];
}
