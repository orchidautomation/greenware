/**
 * Acknowledged and snoozed inbox items (ORCHID-280). A person says why an item is fine ("paused for the holidays")
 * and it stops nagging, until its facts change: a new failed run, a different snapshot, a worse overspend.
 *
 * Kept per client in clients/<id>/inbox-acks.json, a committed file, so the whole team sees what was acknowledged
 * and why.
 */
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import type { InboxItem } from "./inbox.ts";

const Ack = z.object({
  /** The item's facts when it was acknowledged; the ack lapses when they change. */
  facts: z.string(),
  reason: z.string().min(1),
  by: z.string(),
  at: z.string(),
  /** A snooze: hidden only until this time (ISO). An ack has none. */
  until: z.string().optional(),
});
export type Ack = z.infer<typeof Ack>;
const AckFile = z.record(z.string(), Ack);

const ackPath = (f: Factory, client: string) => join(clientDir(f, client), "inbox-acks.json");

/** What an item's acknowledgement is tied to: its own facts, or its title when it has none. */
export const itemFacts = (item: InboxItem): string => item.facts ?? item.title;

export function loadAcks(f: Factory, client: string): Record<string, Ack> {
  const path = ackPath(f, client);
  if (!existsSync(path)) return {};
  try {
    return AckFile.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

/** The acknowledgement that hides this item now, or null. A lapsed one (facts changed, snooze over) hides nothing. */
export function activeAck(acks: Record<string, Ack>, item: InboxItem, now: Date = new Date()): Ack | null {
  const a = acks[item.key];
  if (!a || a.facts !== itemFacts(item)) return null;
  if (a.until && Date.parse(a.until) <= now.getTime()) return null;
  return a;
}

/** `3d`, `12h`, `2w` → milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+)\s*([hdw])$/.exec(text.trim());
  if (!m || Number(m[1]) <= 0) throw new FactoryError(`--for takes a number and h, d or w (e.g. 12h, 3d, 2w); got "${text}"`);
  return Number(m[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "h" | "d" | "w"];
}

/** Acknowledge (or, with `untilMs`, snooze) an item as it stands now. */
export function acknowledge(f: Factory, item: InboxItem, reason: string, opts: { untilMs?: number; by?: string; now?: Date } = {}): Ack {
  if (!reason.trim()) throw new FactoryError("A reason is required: say why this item doesn't need anyone (--reason \"…\")");
  const now = opts.now ?? new Date();
  const ack: Ack = {
    facts: itemFacts(item),
    reason: reason.trim(),
    by: opts.by ?? userInfo().username,
    at: opts.now ? now.toISOString() : nowIso(),
    ...(opts.untilMs ? { until: new Date(now.getTime() + opts.untilMs).toISOString() } : {}),
  };
  const acks = loadAcks(f, item.client);
  writeJson(ackPath(f, item.client), { ...acks, [item.key]: ack });
  return ack;
}
