import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { bootId, hostName, leaseExpiry, newRunId, pidAlive, procStartTime, refreshHeld } from "./lease.ts";

/**
 * A test and an edit never overlap (ORCHID-752). The test guard judges a draft and then Clay runs it, so an edit that
 * lands in between would run unjudged. Every command that runs a draft holds the drafts from before it reads them until
 * Clay has answered; every command that changes one holds it while the change is sent. One scope covers the client's
 * whole workspace, because a function a draft calls can be another play's.
 *
 * Tests don't stop tests, and edits don't stop edits. Each holder has a file of its own, written before it looks for
 * others, so of a test and an edit that start together at least one sees the other. A test's file stays while it waits
 * for edits already being sent, and an edit steps back for it. One that waits says so in its file, and a newcomer of the
 * other kind lets it go first (YIELD_MS), so tests that follow each other closely never keep an edit out. One that has
 * waited half a minute goes before every newcomer (turnOf), and keeps its place while its command is run again, so plays
 * that test without a pause don't keep it out either.
 *
 * A call without a clear answer (it timed out, the network failed, or its `gw` was killed) may still reach Clay, so what
 * it held stays held for SETTLE_S more. One that lands later still is seen only by the guard's own two reads.
 *
 * It holds off this factory's `gw` only. A person who edits on Clay's own screen isn't seen here: the guard's second
 * read is what is left for them (docs/reference/security.mdx).
 */

export type DraftUse = "test" | "edit";

const Holder = z.object({
  use: z.enum(["test", "edit"]),
  /** The ids it holds; null holds every draft of the client. */
  ids: z.array(z.string()).nullable(),
  pid: z.number(), host: z.string(), runId: z.string(), startedAt: z.string(), heartbeatAt: z.string(),
  bootId: z.string().optional(), pidStart: z.string().nullish(),
  /** It holds nothing yet: it waits for the other kind. */
  waiting: z.boolean().optional(),
  /** Whose command this is, so the same one, run again, takes its place back. */
  who: z.string().optional(),
  /** When it began to wait, in seconds after the machine started, first try included. */
  since: z.number().optional(),
  /** Its call ended without a clear answer, or it gave up waiting and keeps its place: it holds until this many seconds after the machine started, whatever its process does. */
  until: z.number().optional(),
});
type Holder = z.infer<typeof Holder>;

export interface DraftHold {
  /** Whether something else held a draft first, so what was read before this hold may be out of date. */
  readonly waited: boolean;
  /** Holds only these from now on. */
  narrow(ids: readonly string[]): void;
  /** Idempotent. `unclear`: the call it was held for may still reach Clay. */
  release(unclear?: boolean): void;
}

/** Longer than any call through clayx takes. Only a holder on another machine is aged: on this one its process decides. */
const LONGEST_MS = 15 * 60_000;
const POLL_MS = 100;
/** How long a call without a clear answer gets to land in Clay. The request was on its way already, so seconds are enough. */
export const SETTLE_S = 30;
/** The longest a newcomer lets one that already waits go first. What that one waits for can take ten minutes, and nobody else should. */
const YIELD_MS = 10_000;

/** After this long a waiter goes before every newcomer, until TURN_ENDS_S: what it waits for may be a call of ten minutes. */
const TURN_S = 30;
const TURN_ENDS_S = 180;
const KEEPS_MS = 5_000;
const turnOf = (h: Holder): boolean => h.host === hostName() && h.since !== undefined && uptime() - h.since >= TURN_S && uptime() - h.since < TURN_ENDS_S;

const folder = (f: Pick<Factory, "root">, client: string) => join(f.root, ".greenware", "locks", "drafts", client);

/**
 * Whether the process that holds it still runs, here. Told by the process alone, never by a time of day: a laptop that
 * slept or a clock that was set must not end a hold. What can't be read counts as running.
 */
function running(h: Holder): boolean {
  if (!pidAlive(h.pid)) return false;
  const start = h.pidStart ? procStartTime(h.pid) : null;
  return start === null || start === h.pidStart;
}

/** `gone`, or `settling` when its process died after it may have sent its call. */
function stateOf(h: Holder): "holds" | "settling" | "gone" {
  // Only another machine's holder is aged by the time of day: nothing here can tell whether its process runs.
  if (h.host !== hostName()) return leaseExpiry({ ...h, pidStart: h.pidStart ?? null }) ? "gone" : "holds";
  // From before this machine started. Off Linux `bootId` is worked out from the clock, so it says nothing.
  if (h.bootId && !h.bootId.startsWith("boot-") && h.bootId !== bootId()) return "gone";
  if (h.until !== undefined) {
    const left = h.until - uptime();
    // More than it was ever given: the machine was started again.
    return left > 0 && left <= SETTLE_S + 1 ? "holds" : "gone";
  }
  if (running(h)) return "holds";
  // One that waited, or a test that still held every draft because it was being judged, had sent nothing.
  return !h.waiting && (h.use === "edit" || h.ids) ? "settling" : "gone";
}

/** Another machine counts two minutes from `heartbeatAt`. */
const settling = (h: Holder): Holder => ({ ...h, heartbeatAt: new Date().toISOString(), until: uptime() + SETTLE_S });
const put = (path: string, h: Holder) => writeAtomic(path, `${JSON.stringify(h)}\n`);

/** The holders of the other kind on any of `ids`, and those that wait to hold them. The file of one that is over is removed. */
function others(dir: string, use: DraftUse, ids: readonly string[] | null): Holder[] {
  return readdirSync(dir).filter((name) => name.endsWith(".json")).flatMap((name) => {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      return []; // released while this looked
    }
    const { data } = Holder.safeParse(parsed(text));
    // Files here are written whole, so one that can't be read isn't a holder's.
    const state = data ? stateOf(data) : "gone";
    if (!data || state === "gone") {
      rmSync(join(dir, name), { force: true });
      return [];
    }
    if (state === "settling") {
      // It let go and ended while this looked: its call was answered.
      if (!existsSync(join(dir, name))) return [];
      put(join(dir, name), settling(data));
    }
    return data.use !== use && (!ids || !data.ids || data.ids.some((id) => ids.includes(id))) ? [data] : [];
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The place this command kept when it last gave up, with its file. */
function placeOf(dir: string, who: string): { path: string; startedAt: string; since: number } | null {
  for (const name of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      const h = Holder.parse(JSON.parse(readFileSync(join(dir, name), "utf8")));
      if (h.who === who && h.waiting && h.until !== undefined && h.since !== undefined && stateOf(h) === "holds") return { path: join(dir, name), startedAt: h.startedAt, since: h.since };
    } catch {} // released or replaced while this looked
  }
  return null;
}

/**
 * Holds these drafts of a client (null: all of them) for a test or an edit, waiting up to `waitMs` for the other kind.
 * `who` names the command: one that gives up keeps its place for SETTLE_S, and takes it back when it is run again.
 */
export function holdDrafts(f: Pick<Factory, "root">, client: string, use: DraftUse, ids: readonly string[] | null, waitMs: number, who?: string): DraftHold | { busy: Holder } {
  const dir = folder(f, client);
  mkdirSync(dir, { recursive: true });
  const runId = newRunId();
  const path = join(dir, `${runId}.json`);
  const now = Date.now();
  // Not the time of day, which can be set back while this waits.
  const from = performance.now();
  const late = () => performance.now() - from >= waitMs;
  const holder: Holder = {
    use, ids: ids && [...ids], pid: process.pid, host: hostName(), runId, startedAt: new Date(now).toISOString(),
    // A call blocks its own process, so nothing refreshes this: another machine counts from the end of the longest call.
    heartbeatAt: new Date(now + LONGEST_MS).toISOString(),
    bootId: bootId(), pidStart: procStartTime(process.pid), since: uptime(), ...(who ? { who } : {}),
  };
  const place = who ? placeOf(dir, who) : null;
  if (place) {
    holder.startedAt = place.startedAt;
    // One that has had its turn waits for the next.
    if (uptime() - place.since < TURN_ENDS_S) holder.since = place.since;
  }
  const write = () => put(path, holder);
  let over = false;
  const release = (unclear = false) => {
    if (over) return;
    over = true;
    if (unclear) put(path, settling(holder));
    else rmSync(path, { force: true });
  };
  const yieldMs = Math.min(YIELD_MS, waitMs / 2);
  const first = (h: Holder) => h.startedAt < holder.startedAt || (h.startedAt === holder.startedAt && h.runId < runId);
  try {
    holder.waiting = true;
    write();
    if (place) rmSync(place.path, { force: true });
    for (let waited = false; ; ) {
      const found = others(dir, use, ids);
      const holds = found.find((h) => !h.waiting);
      if (!holder.waiting && !holds) return { waited, narrow: (to) => { holder.ids = [...to]; write(); }, release };
      if (holder.waiting) {
        const ahead = found.some((h) => h.waiting && first(h) && (performance.now() - from < yieldMs || turnOf(h)));
        // A test holds from here on, also while an edit that is being sent goes on, so no new edit starts.
        if (!ahead && (use === "test" || !holds)) {
          holder.waiting = undefined;
          write();
          continue;
        }
      } else if (use === "edit") {
        holder.waiting = true;
        write();
      }
      if (late()) {
        // One that hardly waited has no place to keep.
        if (who && waitMs >= KEEPS_MS) put(path, { ...settling(holder), waiting: true });
        else rmSync(path, { force: true });
        return { busy: holds ?? found[0]! };
      }
      refreshHeld(); // this can take minutes, and no timer runs meanwhile
      Bun.sleepSync(Math.min(POLL_MS, waitMs));
      waited = true;
    }
  } catch (e) {
    release();
    throw e;
  }
}
