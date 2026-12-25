import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { bootId, hostName, leaseExpiry, newRunId, pidAlive, procStartTime } from "./lease.ts";

/**
 * A test and an edit never overlap (ORCHID-752). The test guard judges a draft and then Clay runs it, so an edit that
 * lands in between would run unjudged. Every command that runs a draft holds the drafts from before it reads them until
 * Clay has answered; every command that changes one holds it while the change is sent. One scope covers the client's
 * whole workspace, because a function a draft calls can be another play's.
 *
 * Tests don't stop tests, and edits don't stop edits. Each holder has a file of its own, written before it looks for
 * others, so of a test and an edit that start together at least one sees the other. A test's file stays while it waits
 * for edits already being sent, and an edit steps back for it.
 *
 * A call whose answer never came (it timed out, or its `gw` was killed) may still reach Clay, so what it held stays held
 * for SETTLE_MS more. One that lands later still is seen only by the guard's own two reads.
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
  /** Its call ended without an answer: it holds until then, whatever its process does. */
  until: z.string().optional(),
});
type Holder = z.infer<typeof Holder>;

export interface DraftHold {
  /** Whether something else held a draft first, so what was read before this hold may be out of date. */
  readonly waited: boolean;
  /** Holds only these from now on. */
  narrow(ids: readonly string[]): void;
  /** Idempotent. `unanswered`: the call it was held for may still reach Clay. */
  release(unanswered?: boolean): void;
}

/** Longer than any call through clayx takes. Only a holder on another machine is aged: on this one its process decides. */
const LONGEST_MS = 15 * 60_000;
const POLL_MS = 100;
/** How long a call that was stopped gets to land in Clay. The request was on its way already, so seconds are enough. */
const SETTLE_MS = 30_000;

const folder = (f: Pick<Factory, "root">, client: string) => join(f.root, ".greenware", "locks", "drafts", client);

/**
 * Whether the process that holds it still runs, here. Told by the process alone, never by a time of day: a laptop that
 * slept or a clock that was set must not end a hold. (Off Linux `bootId` is worked out from the clock, so it says
 * nothing.) What can't be read counts as running.
 */
function running(h: Holder): boolean {
  if (h.bootId && !h.bootId.startsWith("boot-") && h.bootId !== bootId()) return false;
  if (!pidAlive(h.pid)) return false;
  const start = h.pidStart ? procStartTime(h.pid) : null;
  return start === null || start === h.pidStart;
}

/** `gone`, or `settling` when its process died after it may have sent its call. */
function stateOf(h: Holder): "holds" | "settling" | "gone" {
  if (h.until) {
    const left = Date.parse(h.until) - Date.now();
    // More than it was ever given: the clock was set back.
    return left > 0 && left <= SETTLE_MS ? "holds" : "gone";
  }
  if (h.host !== hostName()) return leaseExpiry({ ...h, pidStart: h.pidStart ?? null }) ? "gone" : "holds";
  if (running(h)) return "holds";
  // A test that still held every draft was being judged: it had sent nothing.
  return h.use === "edit" || h.ids ? "settling" : "gone";
}

const settling = (h: Holder): Holder => ({ ...h, until: new Date(Date.now() + SETTLE_MS).toISOString() });
const put = (path: string, h: Holder) => writeAtomic(path, `${JSON.stringify(h)}\n`);

/** The holders of the other kind that hold any of `ids` now. The file of one that is over is removed. */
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

/** Holds these drafts of a client (null: all of them) for a test or an edit, waiting up to `waitMs` for the other kind. */
export function holdDrafts(f: Pick<Factory, "root">, client: string, use: DraftUse, ids: readonly string[] | null, waitMs: number): DraftHold | { busy: Holder } {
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
    bootId: bootId(), pidStart: procStartTime(process.pid),
  };
  const write = () => put(path, holder);
  let over = false;
  const release = (unanswered = false) => {
    if (over) return;
    over = true;
    if (unanswered) put(path, settling(holder));
    else rmSync(path, { force: true });
  };
  try {
    for (let waited = false; ; waited = true) {
      write();
      const [other] = others(dir, use, ids);
      if (!other) return { waited, narrow: (to) => { holder.ids = [...to]; write(); }, release };
      const end = late();
      if (use === "edit" || end) rmSync(path, { force: true });
      if (end) return { busy: other };
      Bun.sleepSync(Math.min(POLL_MS, waitMs));
    }
  } catch (e) {
    release();
    throw e;
  }
}
