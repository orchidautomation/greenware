import type { ClientCheck } from "../core/check.ts";
import type { Factory } from "../core/factory.ts";
import { type InboxItem, type InboxKind, listInbox } from "../core/inbox.ts";
import { nextLine, red, wrap } from "./format.ts";
import { inboxItemLines } from "./inbox-view.ts";

/** What the inbox says about plays that are live, as opposed to plays waiting to become live. */
const LIVE: ReadonlySet<InboxKind> = new Set(["opt-out", "broken", "off", "drift", "spend", "overlap", "quiet"]);

/**
 * `gw check --quiet`, for a schedule: nothing at all while every live play is fine, so cron has nothing to send. It
 * speaks for a live play that needs a person and for one that couldn't be checked, never for an acknowledged or snoozed
 * item. A damaged play counts: nobody can tell whether it is fine.
 */
export function quietLines(f: Factory, client: string | undefined, results: ClientCheck[], width: number): string[] {
  const items: InboxItem[] = listInbox(f, { client }).filter((x) => LIVE.has(x.kind) || x.damaged);
  const errors = results.flatMap((r) => r.plays.flatMap((p) => (p.error ? [`couldn't check ${p.play}: ${p.error}`] : [])));
  if (!items.length && !errors.length) return [];
  const n = new Set([...items.map((x) => x.play ?? x.client), ...results.flatMap((r) => r.plays.flatMap((p) => (p.error ? [p.play] : [])))]).size;
  return [
    `gw: ${n} live play${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you`,
    ...(items.length ? inboxItemLines(items, width) : []),
    ...errors.flatMap((e) => wrap(e, width).map(red)),
    nextLine(client ? `gw inbox --client ${client}` : "gw inbox"),
  ];
}
