/** When a play started to wait for a person, and what tells one wait from the next. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { readFile } from "./fsutil.ts";
import { isHeld } from "./hold.ts";
import { inspectRun } from "./lease.ts";
import { playDir } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/** Statuses where the play waits on someone. */
const WAITING: readonly PlayState["status"][] = ["waiting_human", "gate", "manual", "blocked", "stopped"];

/**
 * When the play reached the status it has now: the first of the trailing status changes to it, so a second message
 * about the same gate doesn't restart the clock. A `ready` play waits only once its run is cut short, and stays `ready`
 * when that happens again before a stage starts, so there it is the latest one. Read from the end of the log, which can
 * hold every Clay call.
 */
function enteredAt(f: Factory, play: PlayState): string | undefined {
  const path = join(playDir(f, play), "events.jsonl");
  if (!existsSync(path)) return undefined;
  const lines = readFile(path).split("\n");
  let at: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"status.changed"')) continue;
    try {
      const e = JSON.parse(lines[i]!) as { ts?: unknown; type?: unknown; data?: { to?: unknown } };
      if (e.type !== "status.changed") continue;
      if (e.data?.to !== play.status) break;
      const ts = new Date(String(e.ts));
      if (!Number.isNaN(ts.getTime())) at = ts.toISOString();
      if (at && play.status === "ready") break;
    } catch {
      /* a line cut short */
    }
  }
  return at;
}

/** When the play reached its current waiting status, or undefined when it isn't waiting. */
export function waitingSince(f: Factory, play: PlayState): string | undefined {
  return WAITING.includes(play.status) ? (enteredAt(f, play) ?? (isHeld(play) ? play.createdAt : play.updatedAt)) : undefined;
}

export interface Wait {
  /**
   * The same for as long as this wait lasts, whoever asks. Coming back to the same gate is a new wait: the play left
   * the status in between.
   */
  id: string;
  since: string;
}

/** The wait a play is in now: at a question, a gate or a stop, or `running` or `ready` with the process that ran it gone. */
export function waitOf(f: Factory, play: PlayState): Wait {
  // A login is asked for once: gw tries again by itself meanwhile, and `since` stays the same through every try (wait-out.ts).
  if (play.status === "blocked" && play.wait?.kind === "login") return { id: `login:${play.stage}:${play.wait.since}`, since: play.wait.since };
  const entered = enteredAt(f, play);
  const lease = play.status === "running" || play.status === "ready" ? inspectRun(f, play).lease : undefined;
  // A ready play may have waited its turn for days before the run that died, so that run's lease tells its waits apart.
  const id = `${play.status}:${play.stage}:${(play.status === "ready" && lease?.runId) || (entered ?? `attempt ${play.attemptSeq}`)}`;
  const last = Date.parse(lease?.heartbeatAt ?? "");
  if (!Number.isNaN(last)) return { id, since: new Date(last).toISOString() };
  return { id, since: (play.status === "running" ? undefined : (entered ?? waitingSince(f, play))) ?? play.updatedAt };
}

const MIN = 60_000;

/** How long a wait has lasted, in words: "just now", "12 min", "5 hours", "3 days". */
export function waitedFor(since: string, now: Date): string {
  const mins = Math.floor((now.getTime() - Date.parse(since)) / MIN);
  if (!(mins >= 1)) return "just now";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.floor(hours / 24)} days`;
}
