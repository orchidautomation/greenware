import { classify } from "../clay/classes.ts";
import { ClayUnavailableError, definitelyNotAccepted, readsBackFirst } from "../clay/clayx.ts";
import { loginExpired } from "./cuts.ts";
import type { Factory } from "./factory.ts";
import { type LedgerCall, type LedgerStart, readLedger, resolveCallCommand } from "./ledger.ts";
import { bootId, hostName, inspectRun, procStartTime, type RunInspection, sameProcess } from "./lease.ts";
import type { Passing } from "./passing.ts";
import { stageDef } from "./pipeline.ts";
import { appendEvent, readEvents, refString, savePlay, setStatus } from "./play.ts";
import type { PlayState, PlayWait } from "./schemas.ts";

/**
 * Waiting out what passes with time (ORCHID-761). A stage that failed on the network, a busy service, a usage limit or
 * a lock isn't a failed stage: its attempt closes as `interrupted`, which costs no retry, and the play stays `ready`
 * with `wait` saying what for and until when. Nothing here starts a stage: the engine records the wait, and whoever
 * drives the play (drive.ts, the Herdr viewer, the board, the next `gw run`) starts it again once it is due. The lease
 * is free meanwhile, so a person can stop the play, or try at once.
 *
 * Every wait ends: after MAX_WAIT_MS of waiting, after MAX_RESETS usage limits, or at once when a call that may have
 * changed Clay has no known result. Then the play stops for a person, with the reason.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The wait before each new try; the last one repeats. */
export const BACKOFF_MS = [1, 2, 5, 10, 20, 30].map((m) => m * MINUTE);
/** The most a stage waits in all before a person is asked. Planned waiting counts, so a sleeping laptop uses none of it up. */
export const MAX_WAIT_MS = 4 * HOUR;
/** How long after a usage limit's reset the next try starts. */
const RESET_MARGIN_MS = MINUTE;
/** The longest usage limit is a week's. A later reset is not a wait anyone meant. */
const MAX_RESET_MS = 8 * 24 * HOUR;
/** Usage limits waited out in a row, with nothing finished in between, before a person is asked. */
export const MAX_RESETS = 5;
/** How often a stage that already paid for test runs starts over by itself: it may pay for them again. */
const MAX_PAID_RESTARTS = 1;

/** The time, and waiting for it: a test passes its own, so no test really waits. */
export interface Clock {
  now(): number;
  /** Resolves at `until` (by the wall clock, so a laptop that slept through it goes on at once), or when aborted. */
  sleep(until: number, signal?: AbortSignal): Promise<void>;
}

const SLICE_MS = 30_000;
export const systemClock: Clock = {
  now: () => Date.now(),
  async sleep(until, signal) {
    for (let left = until - Date.now(); left > 0 && !signal?.aborted; left = until - Date.now()) {
      await new Promise<void>((done) => {
        const end = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", end);
          done();
        };
        const timer = setTimeout(end, Math.min(left, SLICE_MS));
        signal?.addEventListener("abort", end, { once: true });
      });
    }
  },
};

const WHO = { clay: "Clay", model: "Claude" } as const;

/** What went wrong, in words: "Clay's network connection failed". */
function whatFailed(p: Pick<Passing, "kind" | "source">): string {
  const who = WHO[p.source];
  switch (p.kind) {
    case "network":
      return `no answer from ${who} (network)`;
    case "server":
      return `${who} had a server error`;
    case "rate_limit":
      return `${who} is limiting requests`;
    case "usage_limit":
      return "the Claude usage limit is reached";
    case "lock":
      return "another Clay test call of this play is still running";
    case "login":
      return `the ${who} login is missing or has expired`;
  }
}

/** A time on the person's clock, with the date when it isn't today. */
export function clockTime(ms: number, now: number): string {
  const d = new Date(ms);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? time : `${time} on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
}

function span(ms: number): string {
  const min = Math.round(ms / MINUTE);
  const h = Math.floor(min / 60);
  return h ? `${h} h${min % 60 ? ` ${min % 60} min` : ""}` : `${min} min`;
}

/** The command that renews a login. */
export const loginCommand = (play: PlayState, source: Passing["source"]): string => (source === "clay" ? `gw client login ${play.client}` : "claude auth login");

/** What the play waits for by itself, or the login it needs; undefined when it waits for neither. */
export function pendingWait(play: PlayState): PlayWait | undefined {
  const w = play.wait;
  if (!w || w.stage !== play.stage || w.until === null) return undefined;
  return play.status === (w.kind === "login" ? "blocked" : "ready") ? w : undefined;
}

/** The login a stopped play waits for. */
export function loginWait(play: PlayState): PlayWait | undefined {
  const w = pendingWait(play);
  return w?.kind === "login" ? w : undefined;
}

/** Whether something sits the wait out now. Another computer's process can't be seen, so its wait is its own until well past due. */
export function waiterAlive(w: PlayWait, now = Date.now()): boolean {
  if (!w.by) return false;
  return w.by.host === hostName() ? sameProcess(w.by) : now < Date.parse(w.until ?? "") + 5 * MINUTE;
}

/**
 * Whether a driver nobody told to may start this play now: a wait that is over, a login that works again, or a run
 * whose process died (carried on once: see `afterDeath`). A plain `ready` play isn't in it.
 */
export function goesOnByItself(f: Factory, play: PlayState, run: RunInspection = inspectRun(f, play), now = Date.now()): boolean {
  if (run.state === "live") return false;
  if (play.status === "running") return run.state === "stale";
  const w = pendingWait(play);
  if (!w || waiterAlive(w, now)) return false;
  if (w.kind === "login" && w.source === "clay") return f.config.clay === "live" && !loginExpired(f, play.client);
  return now >= Date.parse(w.until!);
}

/**
 * `advance`'s check for a driver nobody told to start the play, made once it holds the play's lease. Two that saw the same
 * wait end, or the same dead run, take the lease in turn: the first goes on, and the second finds the play changed.
 */
export const stillGoesOn = (f: Factory) => (play: PlayState): boolean => goesOnByItself(f, play, { state: play.status === "running" ? "stale" : "idle", reason: "this process holds the lease" });

/** A try is starting: the wait is over, and its count stays until the stage ends another way. */
export function tryNow(f: Factory, play: PlayState): PlayState {
  return play.wait?.until ? savePlay(f, { ...play, wait: { ...play.wait, until: null, by: undefined } }) : play;
}

/** A login was renewed (or a person says go): the stopped stage is ready again, with every attempt it made on record. */
export function goOnAfterLogin(f: Factory, play: PlayState): PlayState {
  return setStatus(f, tryNow(f, play), "ready", `Going on with ${stageDef(play.stage, play.deliverable).title} after the login`);
}

/** Records which process sits the wait out. The caller holds the play's lease. */
export function holdWait(f: Factory, play: PlayState): PlayState {
  return play.wait ? savePlay(f, { ...play, wait: { ...play.wait, by: { pid: process.pid, host: hostName(), bootId: bootId(), start: procStartTime(process.pid) } } }) : play;
}

type NextTry = { wait: PlayWait } | { stop: string };

/** When to try again after `p`, or why not. */
export function nextTry(play: PlayState, p: Passing, now: number, paidTests = false): NextTry {
  const before = play.wait?.stage === play.stage ? play.wait : undefined;
  const tries = (before?.tries ?? 0) + 1;
  // A login keeps the time it was first asked for through the tries gw makes by itself, so it is one ask (and one notice).
  const same = before && (before.kind === "login") === (p.kind === "login") && !(p.kind === "login" && p.source === "clay");
  const base = { kind: p.kind, source: p.source, stage: play.stage, since: same ? before.since : new Date(now).toISOString(), tries, waitedMs: before?.waitedMs ?? 0, resets: before?.resets ?? 0, paid: (before?.paid ?? 0) + (paidTests ? 1 : 0) };
  const at = (ms: number) => new Date(ms).toISOString();
  if (paidTests && p.kind !== "login" && base.paid > MAX_PAID_RESTARTS) return { stop: "it had already started over once after paying for test runs. Starting over again may pay for them again" };
  const reset = p.kind === "usage_limit" ? Date.parse(p.resetsAt ?? "") : Number.NaN;
  if (reset > now) {
    if (reset - now > MAX_RESET_MS) return { stop: `it resets only at ${clockTime(reset, now)}` };
    if (base.resets >= MAX_RESETS) return { stop: `it was reached ${base.resets + 1} times without ${stageDef(play.stage, play.deliverable).title} finishing once` };
    return { wait: { ...base, resets: base.resets + 1, until: at(reset + RESET_MARGIN_MS) } };
  }
  const step = Math.min(Math.max(BACKOFF_MS[Math.min(tries - 1 - base.resets, BACKOFF_MS.length - 1)] ?? BACKOFF_MS[0]!, p.retryAfterMs ?? 0), Math.max(MAX_WAIT_MS - base.waitedMs, 0));
  // Only a person ends a Clay login's wait, and gw client login tells the play. The first try after it starts the count again.
  if (p.kind === "login" && p.source === "clay") return { wait: { ...base, waitedMs: 0, until: at(now) } };
  if (step < (p.retryAfterMs ?? 1)) return { stop: `it still failed after ${tries} tries over ${span(base.waitedMs)} of waiting` };
  return { wait: { ...base, waitedMs: base.waitedMs + step, until: at(now + step) } };
}

/** A call of this play that may have changed Clay, with no known result, that gw doesn't settle by reading before it could be sent again. */
export function unknownWrite(f: Factory, play: PlayState, since: string): { callId?: string; args: string[] } | null {
  const ref = refString(play);
  const { calls, interrupted, inFlight } = readLedger(f, play.client);
  const from = Date.parse(since);
  const ours = (c: LedgerCall | LedgerStart) => {
    if (c.play !== ref || c.stage === "human" || Date.parse(c.ts) < from) return false;
    // A size preview leaves nothing behind. The approved search is one too, but it counts against Clay's quota.
    return c.class !== "read" && (c.class !== "sizing" || c.stage === "publish") && !classify(c.args).help;
  };
  // Publish reads the workflow, and each go-live value, before it sends anything (runPublish, applyGoLive).
  const readFirst = (c: LedgerCall | LedgerStart, answered: boolean) =>
    (c.stage === "publish" && /^workflows (?:publish|nodes update|triggers update) /.test(`${c.args.join(" ")} `)) || readsBackFirst(c.args, answered);
  // Clay named what it refused: the result is known. A 5xx, a lost connection or a timeout leaves it open.
  const open = (c: LedgerCall) => c.exitCode !== 0 && !definitelyNotAccepted({ exitCode: c.exitCode, ...(c.denied ? { denied: c.denied } : {}) }) && (c.exitCode !== 1 || !c.code || c.code === "server_error");
  return [...interrupted, ...inFlight].find((c) => ours(c) && !readFirst(c, false)) ?? calls.find((c) => ours(c) && open(c) && !readFirst(c, true)) ?? null;
}

const unknownWords = (play: PlayState, c: { callId?: string; args: string[] }, unanswered: boolean): string =>
  `\`clay ${c.args.slice(0, 3).join(" ")}\` may or may not have reached Clay, so nothing is sent again by itself. Look in Clay, ${unanswered && c.callId ? `record what you find (${resolveCallCommand(play.client, c.callId)}), ` : ""}then gw retry ${refString(play)}`;

/** Why this play may not go on by itself: a call since `since` with no known result. */
function unsettled(f: Factory, play: PlayState, since: string): string | null {
  const c = unknownWrite(f, play, since);
  return c && unknownWords(play, c, "phase" in c);
}

/**
 * When the play's current work began: its last attempt's start, or for Publish, which has none, when it was set running.
 */
export function workStarted(f: Factory, play: PlayState): string {
  const last = play.attempts.at(-1);
  if (last?.stage === play.stage && !stageDef(play.stage).system) return last.startedAt;
  return [...readEvents(f, play)].reverse().find((e) => e.type === "status.changed" && e.data.to === "running")?.ts ?? play.updatedAt;
}

/** Whether the play's agent started test runs since `since`: an agent that starts over may run them again. */
function paidTests(f: Factory, play: PlayState, since: string): boolean {
  const ref = refString(play);
  const from = Date.parse(since);
  return readLedger(f, play.client).calls.some((c) => c.play === ref && c.class === "spend" && c.exitCode === 0 && (c.stage === "build" || c.stage === "verify") && Date.parse(c.ts) >= from);
}

/** What the play's last Clay call since `since` failed on, when that passes with time. A later call that worked means it has passed. */
export function clayTrouble(f: Factory, play: PlayState, since: string): Passing | null {
  const ref = refString(play);
  const from = Date.parse(since);
  return readLedger(f, play.client).calls.filter((c) => c.play === ref && c.stage !== "human" && Date.parse(c.ts) >= from).at(-1)?.passing ?? null;
}

/** The stage ended with a result of its own: nothing is left of the waits and deaths before it. */
export const settled = { wait: undefined, died: undefined } as const;

/** What a thrown error says passes with time. */
export const passingOf = (e: unknown): Passing | null => (e instanceof ClayUnavailableError ? e.passing : null);

export interface PassingStop {
  passing: Passing;
  /** The stop message a person reads if the play can't wait: the failure in full. */
  message: string;
  now: number;
  /** When the failed work began: calls since then with no known result keep the play from going on. */
  since: string;
  /** Closes the attempt, when the stage has one. */
  finish?: (outcome: "interrupted" | "blocked") => PlayState;
  /** Called with the closed attempts, to keep the agent's finished files for the next try: that one runs only the checks, so it pays for no test. */
  kept?: (play: PlayState, waits: boolean) => void;
}

/** End work that failed on something that passes with time: wait, ask for the login, or stop for a person with the reason. */
export function waitOrStop(f: Factory, play: PlayState, s: PassingStop): PlayState {
  const title = stageDef(play.stage, play.deliverable).title;
  const open = unsettled(f, play, s.since);
  const next: NextTry = open ? { stop: open } : nextTry(play, s.passing, s.now, !s.kept && paidTests(f, play, s.since));
  const waits = "wait" in next;
  const closed = s.finish?.(waits ? "interrupted" : "blocked") ?? play;
  s.kept?.(closed, waits);
  if (!waits) return setStatus(f, { ...closed, wait: undefined }, "blocked", open ? `${title} stopped: ${whatFailed(s.passing)}, and ${open} · ${s.message}` : `${title} stopped waiting: ${whatFailed(s.passing)}, and ${next.stop}. When it works again: gw retry ${refString(play)} · ${s.message}`);
  const { wait } = next;
  const held = { ...closed, wait };
  appendEvent(f, play, "note", { wait: { kind: wait.kind, source: wait.source, until: wait.until, tries: wait.tries, error: s.message.slice(0, 500) } }, play.stage);
  if (wait.kind === "login") {
    const again = wait.source === "clay" ? "goes on by itself once you have" : `tries again by itself until ${clockTime(s.now + MAX_WAIT_MS - wait.waitedMs, s.now)}, next at ${clockTime(Date.parse(wait.until!), s.now)}`;
    return setStatus(f, held, "blocked", `${title} needs you to sign in: ${whatFailed(s.passing)}. Run ${loginCommand(play, wait.source)}; the play ${again}`);
  }
  const limit = wait.kind === "usage_limit" ? "" : `, and stops for you after ${span(MAX_WAIT_MS)} of waiting (${span(wait.waitedMs)} so far)`;
  return setStatus(f, held, "ready", `Waiting until ${clockTime(Date.parse(wait.until!), s.now)}: ${whatFailed(s.passing)}. ${title} then starts again by itself (${wait.tries === 1 ? "1 try" : `${wait.tries} tries`} so far)${limit}`);
}

/**
 * The play's run died and was just closed as interrupted (`closed`, status ready). The first death in a stage is carried
 * on. A second one, or a call whose result nobody knows, stops for a person. `since` is when the dead run began its work.
 */
export function afterDeath(f: Factory, closed: PlayState, since: string): PlayState {
  if (closed.status !== "ready") return closed;
  const title = stageDef(closed.stage, closed.deliverable).title;
  const times = closed.died?.stage === closed.stage ? closed.died.times + 1 : 1;
  const counted = savePlay(f, { ...closed, died: { stage: closed.stage, times } });
  const why = (closed.statusMessage ?? "").replace(/^Interrupted: /, "").replace(/; gw run resumes$/, "");
  const open = unsettled(f, counted, since);
  if (open) return setStatus(f, counted, "blocked", `${title} was cut off (${why}), and ${open}`);
  if (times > 1) return setStatus(f, counted, "blocked", `${title} was cut off ${times} times without finishing, so it isn't started again by itself: ${why}. gw logs ${refString(closed)} has what it was doing; then gw retry ${refString(closed)}`);
  return counted;
}

/** Whether a play stopped here for a person: its wait ran out, its run died twice, or a call to Clay has no known result. */
export const gaveUp = (play: PlayState): boolean => play.status === "blocked" && / stopped waiting: | was cut off |` may or may not have reached Clay, /.test(play.statusMessage ?? "");

/** The plays of a client whose stage waits for its Clay login. */
export const awaitsClayLogin = (play: PlayState, clientId: string): boolean => play.client === clientId && loginWait(play)?.source === "clay";

