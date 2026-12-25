import { type ClientCheck, couldNotCheck } from "../core/check.ts";
import type { Factory } from "../core/factory.ts";
import { type InboxItem, listInbox, LIVE_KINDS } from "../core/inbox.ts";
import { nextLine, red, wrap } from "./format.ts";
import { inboxItemLines } from "./inbox-view.ts";

/**
 * `gw check --quiet`, for a schedule: nothing at all while every live play is fine, so cron has nothing to send. It
 * speaks for a live play that needs a person and for anything that couldn't be read, never for an acknowledged or
 * snoozed item. A damaged play counts: nobody can tell whether it is fine. An old opt-out list in a play this very check
 * found stopped is left out: nobody is contacted until a resume, which refuses.
 */
export function quietLines(f: Factory, client: string | undefined, results: ClientCheck[], width: number): string[] {
  const checked = results.flatMap((r) => r.plays);
  const stopped = new Set(checked.filter((p) => !p.error && (p.paused || p.items.some((x) => x.kind === "off" && x.stopped))).map((p) => p.play));
  const items: InboxItem[] = listInbox(f, { client }).filter((x) => LIVE_KINDS.has(x.kind) || x.damaged).filter((x) => !(x.kind === "opt-out" && x.stopped && x.play && stopped.has(x.play)));
  const unread = checked.flatMap((p) => couldNotCheck(p).map((why) => ({ play: p.play, why })));
  if (!items.length && !unread.length) return [];
  const n = new Set([...items.map((x) => x.play ?? x.client), ...unread.map((x) => x.play)]).size;
  return [
    `gw: ${n} live play${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you`,
    ...(items.length ? inboxItemLines(items, width) : []),
    ...unread.flatMap((x) => wrap(`couldn't check ${x.play}: ${x.why}`, width).map(red)),
    nextLine(client ? `gw inbox --client ${client}` : "gw inbox"),
  ];
}
