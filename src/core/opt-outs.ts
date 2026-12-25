import { checkedItems } from "./check.ts";
import type { Factory } from "./factory.ts";
import { nodeReach } from "./golive.ts";
import type { InboxItem } from "./inbox.ts";
import { isUnread, type LivePlay, livePlays } from "./live-plays.ts";
import { provenPause } from "./pause-record.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";
import { planSuppressionHashes, suppressionListDrift, suppressionListHash } from "./suppression.ts";

/**
 * Live plays that hold an old opt-out list (ORCHID-762). Build writes each list into the workflow, so saving a new one
 * changes nothing in Clay: until the play is updated, or stopped, people who just opted out are still contacted. Read
 * from the signed snapshot and the saved lists, with no Clay call, so the inbox says it the moment a list is saved.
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
  /** gw pause stopped it, and proved it. */
  paused: boolean;
  /** The last gw check found it turned off in Clay. */
  off: boolean;
}

/** Plays the last check found turned off in Clay. */
export const offPlays = (items: readonly InboxItem[]): ReadonlySet<string> => new Set(items.flatMap((x) => (x.kind === "off" && x.play ? [x.play] : [])));

const sends = (snap: SnapshotRecord | null) => {
  const steps = Object.entries(snap?.draftNodes ?? {}).filter(([id]) => id !== "(edges)");
  return !steps.length || steps.some(([, n]) => !n.nodeType || !nodeReach(n.nodeType, n.tools).inside);
};

export function oldLists(f: Factory, client?: string, off = offPlays(checkedItems(f, client))): OldList[] {
  return livePlays(f, client).flatMap((live) => {
    // Retiring needs the workflow unpublished first, so a retired play contacts nobody; gw check says so if it is live again.
    if (isUnread(live) || live.play.status === "retired") return [];
    const snap = snapshotOf(f, live.play);
    const lists = suppressionListDrift(f, live.play, snap?.suppressionHashes);
    const unknown = snap?.suppressionHashes ? [] : Object.keys(planSuppressionHashes(f, live.play));
    if (!lists.length && !unknown.length) return [];
    return [{ live, ref: live.ref, lists, unknown, sends: sends(snap), paused: provenPause(f, live.play) !== null, off: off.has(live.ref) }];
  });
}

/** The play that brings a live workflow's list up to date: a change to a live play is a new play, approved like any other. */
export const updateListCommand = (client: string, ref: string, list: string) => `gw idea ${client} "change ${ref}: use the updated ${list} suppression list"`;

const quoted = (names: string[]) => names.map((x) => `"${x}"`).join(", ");

/** One item per live play that holds an old list, until it is paused, or updated and turned off. */
export function optOutItems(f: Factory, client: string | undefined, off: ReadonlySet<string>): InboxItem[] {
  return oldLists(f, client, off).filter((x) => x.lists.length && !x.paused && !x.off).map((x) => {
    const client = x.live.play.client;
    return {
      key: `opt-out:${x.ref}`, kind: "opt-out", client, play: x.ref,
      title: x.sends ? `contacting people on the new list: it still holds the old ${quoted(x.lists)}` : `still holds the old ${quoted(x.lists)} list; it sends nothing outside Clay`,
      facts: x.lists.map((name) => `${name}:${suppressionListHash(f, client, name) ?? "missing"}`).join(","),
      next: updateListCommand(client, x.ref, x.lists[0]!),
      detail: `Its live workflow was built with the earlier list. gw pause ${x.ref} stops it now; the updated play replaces it once it is published and this one is turned off.`,
    };
  });
}
