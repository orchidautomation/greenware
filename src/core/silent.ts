/**
 * A process that holds a play and doesn't answer any more (ORCHID-761): suspended, or hung, with its pid still there, so
 * its lease never expires and nothing goes on. `looksSilent` (lease.ts) only finds a candidate. A computer that was asleep
 * leaves the same old heartbeat for the moment until its processes refresh it, so a lease counts as silent only once
 * somebody watched it for longer than a heartbeat takes and it didn't move. What was found is noted beside the lease for
 * that very heartbeat, so the inbox can list it without watching, and one more heartbeat ends it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { HEARTBEAT_MS, holderName, type LeaseInfo, leaseExpiry, leasePath, looksSilent, onThisHost, readLease, silentPath, unreadLease, unsure } from "./lease.ts";
import { playDir, type PlayRef, refString } from "./play.ts";

export interface SilentRun {
  ref: PlayRef;
  lease: LeaseInfo;
}

/**
 * How long a lease is watched: a healthy process that just woke up refreshes it within one HEARTBEAT_MS. Or
 * GW_SILENT_LOOK_MS when that is a whole number of milliseconds (the tests set it).
 */
function lookMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.GW_SILENT_LOOK_MS;
  return v && /^\d+$/.test(v) ? Number(v) : 1.5 * HEARTBEAT_MS;
}

const current = (f: Factory, ref: PlayRef): LeaseInfo | null => readLease(f, ref) ?? unreadLease(leasePath(f, ref));
const sameBeat = (a: LeaseInfo, b: LeaseInfo) => a.runId === b.runId && a.pid === b.pid && a.heartbeatAt === b.heartbeatAt;
/** One that expired is nobody's: the next run takes it over. One that can't be read is never taken over, so it is never that. */
const held = (l: LeaseInfo) => Boolean(l.unread) || !leaseExpiry(l);

/** Whether this heartbeat was watched and didn't move. */
export function knownSilent(f: Factory, ref: PlayRef, lease: LeaseInfo): boolean {
  if (!looksSilent(lease)) return false;
  try {
    return sameBeat(JSON.parse(readFileSync(silentPath(leasePath(f, ref)), "utf8")) as LeaseInfo, lease);
  } catch {
    return false;
  }
}

/** The plays whose lease is held and hasn't moved for too long, for `watchSilent` to look at. */
export function silentCandidates(f: Factory, client?: string): PlayRef[] {
  const dir = dirname(leasePath(f, { client: "x", id: "x" }));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const m = /^(.+?)--([^.]+)\.lock$/.exec(name);
    const ref = m && { client: m[1]!, id: m[2]! };
    return ref && (!client || ref.client === client) && existsSync(playDir(f, ref)) ? [ref] : [];
  });
}

/**
 * Which of these plays are held by a process that doesn't answer, watching the ones it can't tell yet, all at once. It
 * waits only when there is one, and stops as soon as each has moved. The time is counted in short sleeps, so the
 * computer sleeping in between doesn't use it up. `onWatch` is told once, before the wait.
 */
export async function watchSilent(f: Factory, refs: readonly PlayRef[], onWatch: (x: SilentRun[], ms: number) => void = () => {}): Promise<SilentRun[]> {
  const found = refs.flatMap((ref) => {
    const lease = current(f, ref);
    return lease && held(lease) && looksSilent(lease) ? [{ ref, lease }] : [];
  });
  const known = found.filter((x) => knownSilent(f, x.ref, x.lease));
  let watched = found.filter((x) => !known.includes(x));
  if (!watched.length) return known;
  const ms = lookMs();
  onWatch(watched, ms);
  const step = Math.min(1_000, Math.max(10, Math.floor(ms / 10)));
  const still = (x: SilentRun) => {
    const now = current(f, x.ref);
    return now !== null && held(now) && sameBeat(now, x.lease);
  };
  for (let left = ms; left > 0 && watched.length; left -= step) {
    await Bun.sleep(step);
    watched = watched.filter(still);
  }
  for (const x of watched) writeAtomic(silentPath(leasePath(f, x.ref)), `${JSON.stringify({ runId: x.lease.runId, pid: x.lease.pid, heartbeatAt: x.lease.heartbeatAt })}\n`);
  return [...known, ...watched];
}

export const stopCommand = (ref: PlayRef): string => `gw stop ${refString(ref)} --force --comment "<why>"`;

/** What is wrong, in a few words: who has the play, and since when it says nothing. */
export function silentTitle(lease: LeaseInfo, now = Date.now()): string {
  const ahead = Date.parse(lease.heartbeatAt) > now;
  return `${holderName(lease)} has it and no longer answers: its last sign of life ${ahead ? `is dated ${lease.heartbeatAt}, ahead of this computer's clock` : `was at ${lease.heartbeatAt}`}`;
}

/** The same with what a person does about it. */
export function silentMessage({ ref, lease }: SilentRun): string {
  const title = `${silentTitle(lease)}${unsure(lease)}`;
  if (lease.unread) return `${title}. Make that file readable and run this again. If no gw runs the play, remove the file instead`;
  const stop = `${stopCommand(ref)}, then gw retry ${refString(ref)}`;
  return `${title}. Nothing goes on while it has the play. ${onThisHost(lease) ? `To end it and go on: ${stop}` : `To end it and go on, on ${lease.host}: ${stop}`}`;
}
