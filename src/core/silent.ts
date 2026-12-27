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
import { HEARTBEAT_MS, holderName, hostName, type LeaseInfo, leaseExpiry, leasePath, looksSilent, onThisHost, readLease, silentPath, unreadLease, unsure } from "./lease.ts";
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

/** What this process found itself: it counts even where the note beside the lease can't be written. */
const found = new Map<string, LeaseInfo>();

/** Whether this heartbeat was watched and didn't move. */
export function knownSilent(f: Factory, ref: PlayRef, lease: LeaseInfo): boolean {
  if (!looksSilent(lease)) return false;
  const own = found.get(leasePath(f, ref));
  if (own && sameBeat(own, lease)) return true;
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
  const suspects = refs.flatMap((ref) => {
    const lease = current(f, ref);
    return lease && held(lease) && looksSilent(lease) ? [{ ref, lease }] : [];
  });
  const known = suspects.filter((x) => knownSilent(f, x.ref, x.lease));
  let watched = suspects.filter((x) => !known.includes(x));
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
  for (const x of watched) {
    const path = leasePath(f, x.ref);
    found.set(path, x.lease);
    try {
      writeAtomic(silentPath(path), `${JSON.stringify({ runId: x.lease.runId, pid: x.lease.pid, heartbeatAt: x.lease.heartbeatAt })}\n`);
    } catch {
      /* a full disk, or a folder this user can't write: the next command watches again, and this one still says it */
    }
  }
  return [...known, ...watched];
}

const stopHere = (ref: PlayRef): string => `gw stop ${refString(ref)} --force --comment "<why>"`;
/** What ends it from this computer: null when only the computer it is on can, and when nobody can tell which process it is. */
export const stopCommand = ({ ref, lease }: SilentRun): string | null => (lease.unread || !onThisHost(lease) ? null : stopHere(ref));

/** What is wrong, in a few words: who has the play, and since when it says nothing. */
export function silentTitle(lease: LeaseInfo, now = Date.now()): string {
  const ahead = Date.parse(lease.heartbeatAt) > now;
  return `${holderName(lease)} has it and no longer answers${lease.unread || onThisHost(lease) ? "" : `, and can only be stopped on ${lease.host}`}: its last sign of life ${ahead ? `is dated ${lease.heartbeatAt}, ahead of this computer's clock` : `was at ${lease.heartbeatAt}`}`;
}

/** The same with what a person does about it. */
export function silentMessage({ ref, lease }: SilentRun): string {
  const title = `${silentTitle(lease)}${unsure(lease)}`;
  if (lease.unread) return `${title}. Make that file readable and run this again. If no gw runs the play, a person has to look at that file first: the troubleshooting page says how`;
  const here = onThisHost(lease);
  const look = `It may still be working: a computer that slept during a Clay call looks the same. Look first${here ? "" : `, on ${lease.host}`}: ps -o stat,etime,args -p ${lease.pid} (T is suspended)`;
  return `${title}. Nothing else goes on while it has the play. ${look}. If it does nothing, end it${here ? "" : ` there: this can't be done from ${hostName()}. On ${lease.host}`}: ${stopHere(ref)}. That says whether a call to Clay has to be looked at before you go on`;
}
