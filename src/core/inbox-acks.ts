/**
 * Acknowledged and snoozed inbox items (ORCHID-280). A person says why an item is fine ("paused for the holidays")
 * and it stops nagging, until its facts change: a new failed run, a different snapshot, a worse overspend.
 *
 * Kept per client in clients/<id>/inbox-acks.json, a committed file, so the whole team sees what was acknowledged
 * and why.
 */
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { nowIso, readFile, writeJson } from "./fsutil.ts";
import type { InboxItem } from "./inbox.ts";
import { addressRule, refuseAddresses, refuseClientAddresses } from "./kept-addresses.ts";
import { loadPlay, parseRef } from "./play.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";
import { confirmSaved, parseClientJson, withClientLock } from "./standards.ts";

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

/** The client's acknowledgements. A file that can't be read throws, so a new one never replaces the others in it. */
function readAcks(f: Factory, client: string): Record<string, Ack> {
  const path = ackPath(f, client);
  return existsSync(path) ? parseClientJson(readFile(path), AckFile, client, "inbox-acks.json") : {};
}

/** What the inbox hides. With a file nobody can read it hides nothing, so every item still shows. */
export function loadAcks(f: Factory, client: string): Record<string, Ack> {
  try {
    return readAcks(f, client);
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
export function acknowledge(f: Factory, item: InboxItem, reason: string, opts: { untilMs?: number; /** `untilMs` as it was typed, for the same command again. */ for?: string; by?: string; now?: Date; vouched?: Vouched } = {}): Ack {
  if (!reason.trim()) throw new FactoryError("A reason is required: say why this item doesn't need anyone (--reason \"…\")");
  refuseSecrets(reason, "--reason", opts.vouched); // committed with the client's files
  if (item.play) {
    const o = { nothing: `${item.play} wasn't hidden`, again: `gw inbox ${opts.untilMs ? "snooze" : "ack"} ${item.key} --reason "<the same words>"${opts.untilMs && opts.for ? ` --for ${opts.for.trim()}` : ""}`, vouched: opts.vouched };
    // A damaged play may not be read: then what holds for the client's own settings holds for the reason.
    if (item.damaged) refuseClientAddresses(f, item.client, [reason], o);
    else {
      const play = loadPlay(f, parseRef(item.play));
      refuseAddresses(f, play, addressRule(f, play), [reason], o);
    }
  }
  const now = opts.now ?? new Date();
  const ack: Ack = {
    facts: itemFacts(item),
    reason: reason.trim(),
    by: opts.by ?? userInfo().username,
    at: opts.now ? now.toISOString() : nowIso(),
    ...(opts.untilMs ? { until: new Date(now.getTime() + opts.untilMs).toISOString() } : {}),
  };
  return withClientLock(f, item.client, () => {
    writeJson(ackPath(f, item.client), { ...readAcks(f, item.client), [item.key]: ack });
    confirmSaved(item.client, "inbox-acks.json", item.key, ack, readAcks(f, item.client)[item.key]);
    return ack;
  });
}
