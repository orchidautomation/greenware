/**
 * One notice when a play starts to wait for a person or stops, also when no window is open (ORCHID-750).
 *
 * What counts as waiting is the inbox's own rule (inbox.ts), so a play the inbox doesn't list, such as one that will
 * retry by itself, gets no notice. A live play that needs someone goes the same way (ORCHID-762), from what the last
 * `gw check` found and the saved opt-out lists: one notice per play and kind, never one per finding.
 *
 * Each wait gets one notice per channel, then a reminder after 4 and after 24 hours when `gw inbox --notify` runs. The
 * one process that creates the wait's file in `.greenware/notices/` sends it, so two gw processes or a restart never
 * send it twice. A notice that fails is not sent again: the next reminder is the next try. Nothing here writes to the
 * play, and nothing here throws.
 */
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type Factory, listClients } from "./factory.ts";
import { appendJsonl, nowIso, sha256 } from "./fsutil.ts";
import { gateReplan } from "./gate-replan.ts";
import { isHeld } from "./hold.ts";
import { checkProblems, checkWaits } from "./check.ts";
import { type InboxItem, listInbox, LIVE_KINDS, playDamage } from "./inbox.ts";
import { cutShort, leaseExpiry, readLease } from "./lease.ts";
import { nextStep } from "./next.ts";
import { type Channel, type Destination, destinations, type Machine, type Notice, thisMachine } from "./notice-channels.ts";
import { stageDef } from "./pipeline.ts";
import { loadPlay, parseRef, type PlayRef, refString } from "./play.ts";
import { loadQuestions, openQuestions } from "./questions.ts";
import type { PlayState } from "./schemas.ts";
import { waitedFor, waitOf } from "./waits.ts";

const HOUR = 3_600_000;
/** The notice, then the reminders. Only the latest one due is sent, so a wait found after 3 days gets one, not three. */
const DUE = [["24h", 24 * HOUR], ["4h", 4 * HOUR], ["first", 0]] as const;
/** How long a channel may take before gw goes on without it. */
export const NOTICE_TIMEOUT_MS = 5_000;

export interface NoticeOptions {
  machine?: Machine;
  now?: () => Date;
  timeoutMs?: number;
}

export interface NoticeReport {
  /** The channels notices can go to from here. */
  channels: Channel[];
  sent: { play: string; channel: Channel }[];
  failed: { play: string; channel: Channel; error: string }[];
}

/** A play that waits, as a notice sees it. `since` is unknown for a damaged play. */
interface Waiting {
  ref: PlayRef;
  /** What to call it, when it isn't one play. */
  name?: string;
  id: string;
  since?: string;
  /** What to say, read from the play's files as they are now. Null when the play no longer waits for this. */
  say(): Said | null;
}

type Said = Pick<Notice, "need" | "command"> & { stopped: boolean };

/**
 * What a play needs and the one command for it, in gw's own words only. A status message, a question, an idea or a
 * command with a list's name in it can hold what a person typed or a contact's details, so none of them is used.
 */
function needOf(f: Factory, play: PlayState): Said {
  const ref = refString(play);
  const { title, gate } = stageDef(play.stage);
  const show = `gw show ${ref}`;
  const waits = (need: string, command = show) => ({ need, command, stopped: false });
  const stops = (need: string, command = show) => ({ need, command, stopped: true });
  switch (play.status) {
    case "waiting_human": {
      if (isHeld(play)) return waits("Its idea may be for another client: say which one it is for.");
      if (play.stage === "plan") return waits("The plan needs a suppression list that only you can save.");
      const open = openQuestions(loadQuestions(f, play)).length;
      if (!open) return waits("Every question is answered, so it can go on.", `gw run ${ref}`);
      return waits(open === 1 ? "1 question is waiting for your answer." : `${open} questions are waiting for your answers.`, `gw questions ${ref}`);
    }
    case "gate": {
      if (gateReplan(f, play)) return waits(`Gate ${gate}: it can't be approved as it is, and needs a replan.`);
      if (nextStep(f, play).action === "login") return waits(`Gate ${gate}: sign in to Clay again, then review and decide.`, `gw client login ${play.client}`);
      return waits(gate === "B" ? "Gate B: review what was built and tested, then publish or reject." : "Gate A: review the plan, then approve or reject.");
    }
    case "running":
      return stops(`${title} stopped partway: the gw process that ran it is gone.`, `gw retry ${ref}`);
    case "ready": {
      const step = nextStep(f, play);
      return stops(`${title} ${cutShort(f, play) ? "was interrupted" : "hasn't started"}, and nothing is running it.`, step.action === "run" ? `gw run ${ref}` : ((step.action === "open_tab" || step.action === "login") && step.command) || show);
    }
    default:
      // Its command is gw's own (loginCommand), and the play goes on once the person has signed in.
      if (play.wait?.kind === "login") return waits(`${title}: sign in to ${play.wait.source === "clay" ? "Clay" : "Claude"} again, then the play goes on by itself.`, nextStep(f, play).command ?? show);
      return nextStep(f, play).action === "accept_or_reopen" ? stops(`${title} stopped: it needs your ruling.`) : stops(`${title} stopped and can't go on by itself.`);
  }
}

const needsPerson = (x: InboxItem) => x.kind === "waiting" || x.kind === "stopped";

/**
 * What to say about a play right before it is said: a pass can take minutes, and a person may have approved or answered
 * meanwhile. Null while a process holds the play (it runs, or its approval is being applied), and when the play has left
 * this wait: the next pass sees where it landed. The lease is read first, so an approval that ends in between shows.
 */
function sayNow(f: Factory, ref: PlayRef, id: string, damaged: boolean): Said | null {
  const lease = readLease(f, ref);
  if (lease && !leaseExpiry(lease)) return null;
  if (!damaged) {
    const play = loadPlay(f, ref);
    return waitOf(f, play).id === id && !playDamage(f, play) ? needOf(f, play) : null; // damaged since: the next pass says so
  }
  const unread: Said = { need: "One of its files can't be read.", command: "gw doctor", stopped: true };
  try {
    return playDamage(f, loadPlay(f, ref)) ? unread : null;
  } catch {
    return unread;
  }
}

/** Every play the inbox lists as waiting or stopped. One a person hid stays quiet, unless it started to wait again since. */
function waitingPlays(f: Factory, client?: string): Waiting[] {
  return listInbox(f, { client, includeHidden: true }).filter(needsPerson).flatMap((item): Waiting[] => {
    try {
      const ref = parseRef(item.play!); // a damaged play's name is its folder's, which can be anything
      const damaged = `damaged:${item.title}`;
      if (item.damaged) return [{ ref, id: damaged, say: () => sayNow(f, ref, damaged, true) }];
      const wait = waitOf(f, loadPlay(f, ref));
      return item.ack && item.ack.at >= wait.since ? [] : [{ ref, ...wait, say: () => sayNow(f, ref, wait.id, false) }];
    } catch {
      return []; // not a play this factory could run
    }
  });
}

/** What a live play needs, in gw's own words: a finding's own title can hold a name from Clay. */
const LIVE_NEEDS: Record<string, string> = {
  "opt-out": "It is live and may contact people on the opt-out list you saved.",
  broken: "It is live, and its latest runs in Clay failed.",
  off: "It was live, and it is turned off in Clay.",
  drift: "It is live, and what runs in Clay isn't what was approved.",
  unpaused: "Something can still start it, though gw pause stopped it.",
  spend: "It is live, and it spends more than its tests measured.",
  overlap: "It is live, and it writes to the same place as another live play.",
  quiet: "It is live, and it stopped running on its schedule.",
};
const paused = (x: InboxItem) => /:(unpaused|unproven)$/.test(x.key);

/**
 * What the inbox lists for live plays, one notice per play and kind. A failing play fails again every hour and an edited
 * one has five differences: neither is five notices. One a person acknowledged stays quiet, and so does an old list in a
 * play that nothing could start when Clay was last read.
 */
function livePlaysWaiting(f: Factory, client?: string): Waiting[] {
  const now = () => listInbox(f, { client }).filter((x) => LIVE_KINDS.has(x.kind) && x.play && !(x.kind === "opt-out" && x.stopped));
  const word = (x: InboxItem) => (paused(x) ? "unpaused" : x.kind);
  const groups = new Map<string, InboxItem[]>();
  for (const x of now()) groups.set(`${x.play} ${word(x)}`, [...(groups.get(`${x.play} ${word(x)}`) ?? []), x]);
  return [...groups.values()].flatMap((items): Waiting[] => {
    const [first] = items as [InboxItem];
    const ref = parseRef(first.play!);
    const waits = checkWaits(f, first.client).found;
    // The latest one starts the clock again: another edit in Clay is news, and so is a list saved again.
    const since = items.map((x) => waits[x.key] ?? (x.kind === "opt-out" ? x.since : undefined)).filter((x) => x !== undefined).sort().at(-1);
    const id = `live:${word(first)}:${since ?? first.facts ?? ""}`;
    const stop = first.kind === "opt-out" || paused(first);
    return [{
      ref, id, since,
      say: () => (now().some((x) => x.play === first.play && word(x) === word(first)) ? { need: LIVE_NEEDS[word(first)]!, command: stop ? `gw pause ${first.play}` : `gw inbox --client ${first.client}`, stopped: false } : null),
    }];
  });
}

/** Live plays the last check couldn't read: one notice for the client, because one expired login stops them all. */
function uncheckedWaiting(f: Factory, client?: string): Waiting[] {
  return (client ? [client] : listClients(f)).flatMap((c): Waiting[] => {
    const since = checkWaits(f, c).unreadSince;
    const plays = () => new Set(checkProblems(f, c).map((x) => x.play)).size;
    if (!since || !plays()) return [];
    return [{
      ref: { client: c, id: ".check" }, name: c, id: `unread:${since}`, since,
      say: () => (plays() ? { need: `${plays() === 1 ? "A live play" : `${plays()} live plays`} couldn't be checked in Clay, so nobody knows whether ${plays() === 1 ? "it is" : "they are"} fine.`, command: `gw check ${c}`, stopped: false } : null),
    }];
  });
}

const everyWait = (f: Factory, client?: string): Waiting[] => [...waitingPlays(f, client), ...livePlaysWaiting(f, client), ...uncheckedWaiting(f, client)];

/** A file this code made, by its name: which wait (a hash), which level, which channel. It is always empty. */
const CLAIM = /^[0-9a-f]{16}\.(?:first|4h|24h)\.(?:desktop|slack)$/;

/** Deletes the claims of waits that ended over a day ago: only this code's own files, and never through a link. */
function clearOldClaims(root: string, inside: readonly string[], keys: ReadonlySet<string>, now: Date): void {
  try {
    const dir = join(root, ...inside);
    if (realpathSync(dir) !== join(realpathSync(root), ...inside)) return;
    for (const name of readdirSync(dir)) {
      if (!CLAIM.test(name) || keys.has(name.split(".")[0]!)) continue;
      const old = lstatSync(join(dir, name));
      if (old.isFile() && old.size === 0 && now.getTime() - old.mtimeMs > 24 * HOUR) unlinkSync(join(dir, name));
    }
  } catch {
    /* an old claim left behind changes nothing */
  }
}

/**
 * True for the one process that gets to send this. The disk decides: only one can create the file. The file stays empty,
 * so a full disk can't leave a claim behind for a notice that was never sent.
 */
function claim(f: Factory, w: Waiting, all: readonly Waiting[], level: string, channel: Channel, now: Date): boolean {
  const inside = [".greenware", "notices", w.ref.client, w.ref.id];
  const keyOf = (x: Waiting) => sha256([x.id]).slice(0, 16);
  const key = keyOf(w);
  mkdirSync(join(f.root, ...inside), { recursive: true, mode: 0o700 });
  // A live play can wait for more than one thing at a time: none of those has ended.
  clearOldClaims(f.root, inside, new Set(all.filter((x) => refString(x.ref) === refString(w.ref)).map(keyOf)), now);
  try {
    closeSync(openSync(join(f.root, ...inside, `${key}.${level}.${channel}`), "wx", 0o600));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/** One line in `.greenware/notices/failed.jsonl`, which only the user can read. */
function logFailure(f: Factory, failure: NoticeReport["failed"][number]): void {
  const dir = join(f.root, ".greenware", "notices");
  const path = join(dir, "failed.jsonl");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  appendJsonl(path, { ts: nowIso(), ...failure });
}

async function deliver(d: Destination, n: Notice, ms: number): Promise<string | null> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((done) => {
    timer = setTimeout(() => {
      done(`no answer in ${ms / 1000} seconds`);
      stop.abort();
    }, ms);
  });
  try {
    return await Promise.race([d.send(n, stop.signal), late]);
  } catch {
    return "it could not be sent";
  } finally {
    clearTimeout(timer);
  }
}

async function send(f: Factory, waiting: Waiting[], to: Destination[], opts: NoticeOptions): Promise<NoticeReport> {
  const report: NoticeReport = { channels: to.map((d) => d.channel), sent: [], failed: [] };
  const failed = (play: string, channel: Channel, error: string) => {
    report.failed.push({ play, channel, error });
    try {
      logFailure(f, { play, channel, error });
    } catch {
      /* a disk that takes no log takes no claim either, and the report says so */
    }
  };
  await Promise.all(to.map(async (d) => {
    for (const w of waiting) {
      const play = w.name ?? refString(w.ref);
      const now = opts.now?.() ?? new Date();
      const age = w.since ? now.getTime() - Date.parse(w.since) : 0;
      const level = DUE.find(([, after]) => age >= after)?.[0] ?? "first";
      let said: Said | null;
      try {
        said = w.say();
      } catch {
        continue; // a file of this play changed under us: the next pass sees it whole, or as damaged
      }
      if (!said) continue;
      try {
        if (!claim(f, w, waiting, level, d.channel, now)) continue;
      } catch {
        failed(play, d.channel, "nothing was sent: .greenware/notices could not be written");
        continue; // this play's record only: the next one may still work
      }
      const waited = w.since && age >= HOUR ? ` Waiting for ${waitedFor(w.since, now)}.` : "";
      const error = await deliver(d, { title: `${play} ${said.stopped ? "stopped" : "needs you"}`, need: `${said.need}${waited}`, command: said.command }, opts.timeoutMs ?? NOTICE_TIMEOUT_MS);
      if (error === null) report.sent.push({ play, channel: d.channel });
      else {
        failed(play, d.channel, error);
        break; // the rest would wait for the same broken channel: they stay unclaimed for the next pass
      }
    }
  }));
  return report;
}

/**
 * Called when a run of a play ends, whatever it ended on: tells the person when the play now waits for them or stopped.
 * Call it with the play's lease released. It never throws, and a channel that hangs costs its caller 5 seconds at most.
 */
export async function tellAboutWait(f: Factory, ref: PlayRef, opts: NoticeOptions = {}): Promise<void> {
  try {
    const to = destinations(f.config, opts.machine ?? thisMachine());
    if (to.length) await send(f, everyWait(f, ref.client).filter((w) => refString(w.ref) === refString(ref)), to, opts);
  } catch {
    /* nothing about a notice may stop a run */
  }
}

/** `gw inbox --notify`: the notices and reminders due now, for every play that waits and every live one that needs someone. */
export async function notifyWaiting(f: Factory, opts: NoticeOptions & { client?: string } = {}): Promise<NoticeReport> {
  const to = destinations(f.config, opts.machine ?? thisMachine());
  return send(f, to.length ? everyWait(f, opts.client) : [], to, opts);
}
