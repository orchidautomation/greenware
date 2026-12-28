import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../clay/classes.ts";
import { callName, recordedBy, uncompared } from "../clay/said.ts";
import { ClayUnavailableError, definitelyNotAccepted, readsBackFirst, startsRuns } from "../clay/clayx.ts";
import { couldMake } from "./could-make.ts";
import { loginExpired } from "./cuts.ts";
import { type Factory, FactoryError, factoryAt, loadClient } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { type LedgerCall, type LedgerStart, resolveCallCommand, unanswered } from "./ledger.ts";
import { ledgerSince, markLedger } from "./ledger-mark.ts";
import { acquireLease, bootId, hostName, inspectRun, newRunId, openAttempt, procStartTime, type RunInspection, sameProcess } from "./lease.ts";
import type { Passing } from "./passing.ts";
import { earlierPublish } from "./earlier-publish.ts";
import { stageDef } from "./pipeline.ts";
import { appendEvent, type PlayRef, refString, savePlay, setStatus } from "./play.ts";
import type { LedgerMark, PlayState, PlayWait } from "./schemas.ts";

/**
 * Waiting out what passes with time (ORCHID-761). A stage that failed on the network, a busy service, a usage limit or
 * a lock isn't a failed stage: its attempt closes as `interrupted`, which costs no retry, and the play stays `ready`
 * with `wait` saying what for and until when. Nothing here starts a stage: the engine records the wait, and whoever
 * drives the play (drive.ts, the Herdr viewer, the board, the next `gw run`) starts it again once it is due. The lease
 * is free meanwhile, so a person can stop the play, or try at once.
 *
 * Every wait ends: after MAX_WAIT_MS of waiting, after MAX_AGENT_RUNS agent runs, or at once when a call that may have
 * changed Clay or spent credits has no known result. Then the play stops for a person, with the reason.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The waits between cheap looks (a read that says whether the service is back, or the engine's own checks); the last one repeats. */
export const BACKOFF_MS = [1, 2, 5, 10, 20, 30].map((m) => m * MINUTE);
/** The wait after each agent run that ended this way. One more after the last stops for a person: agent runs cost. */
export const AGENT_WAITS_MS = [1, 15, 90].map((m) => m * MINUTE);
export const MAX_AGENT_RUNS = AGENT_WAITS_MS.length + 1;
/** The most a stage waits in all before a person is asked. Planned waiting counts, so a sleeping laptop uses none of it up. */
export const MAX_WAIT_MS = 4 * HOUR;
/** How long after a usage limit's reset the next try starts. */
const RESET_MARGIN_MS = MINUTE;
/** The longest usage limit is a week's. A later reset is not a wait anyone meant. */
const MAX_RESET_MS = 8 * 24 * HOUR;
/** How often a stage that already paid for test runs starts over by itself: it may pay for them again. */
const MAX_PAID_RESTARTS = 1;
/** How often a step that starts no agent tries again by itself after it asked for the Clay login. */
const MAX_LOGIN_LOOKS = BACKOFF_MS.length;
/** A run that died longer ago than this is a person's to start again: nobody expects it to go on by itself any more. */
export const MAX_DEAD_MS = 24 * HOUR;
/** The longest any wait is planned for. One that ends later was planned by a clock that ran ahead, so it is over. */
const longestWait = (w: Pick<PlayWait, "kind">): number => (w.kind === "usage_limit" ? MAX_RESET_MS + RESET_MARGIN_MS : MAX_WAIT_MS) + MINUTE;
/** The time between two plays that go on after a usage limit: they all wait for the same reset. */
export const TURN_MS = 2 * MINUTE;

/** The time, and waiting for it: a test passes its own, so no test really waits. */
export interface Clock {
  now(): number;
  /** Resolves at `until` (by the wall clock, so a laptop that slept through it goes on at once), when aborted, or early when the clock was set back: look again. */
  sleep(until: number, signal?: AbortSignal): Promise<void>;
}

/** The computer's clock, looked at every `slice` ms while it waits. */
export const wallClock = (slice = 30_000): Clock => ({
  now: () => Date.now(),
  async sleep(until, signal) {
    let was = Number.POSITIVE_INFINITY;
    for (let left = until - Date.now(); left > 0 && left <= was && !signal?.aborted; left = until - Date.now()) {
      was = left;
      await new Promise<void>((done) => {
        const end = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", end);
          done();
        };
        const timer = setTimeout(end, Math.min(left, slice));
        signal?.addEventListener("abort", end, { once: true });
      });
    }
  },
});
export const systemClock = wallClock();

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

/** A time on the person's clock, with the date when it isn't today, and the year when it isn't this one. */
export function clockTime(ms: number, now: number): string {
  const d = new Date(ms);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const year = d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return d.toDateString() === new Date(now).toDateString() ? time : `${time} on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...year })}`;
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

/** Whether the time to wait has passed. */
export function timeIsUp(w: PlayWait, now: number): boolean {
  const left = Date.parse(w.until ?? "") - now;
  return !(left > 0) || left > longestWait(w);
}

/** Whether something sits the wait out now. Another computer's process can't be seen, so its wait is its own until well past due. */
export function waiterAlive(w: PlayWait, now = Date.now()): boolean {
  if (!w.by) return false;
  if (w.by.host === hostName()) return sameProcess(w.by);
  const left = Date.parse(w.until ?? "") - now;
  return left > -5 * MINUTE && left <= longestWait(w);
}

/** Whether the play is still in the wait it was in: nobody stopped it, tried it or moved it on meanwhile. */
export const sameWait = (a: PlayState, b: PlayState): boolean => pendingWait(b) !== undefined && b.wait?.until === a.wait?.until && b.wait?.tries === a.wait?.tries;

/**
 * Whether a driver nobody told to may start this play now: a wait that is over, a login that works again, or a run
 * whose process died (carried on once: see `afterDeath`). A plain `ready` play isn't in it.
 */
export function goesOnByItself(f: Factory, play: PlayState, now = Date.now()): boolean {
  const w = pendingWait(play);
  // Every open window asks this each second, so a play that has to wait longer costs no read.
  if (play.status !== "running" && !(w && isOver(f, play, w, now))) return false;
  const run = inspectRun(f, play, { ps: false });
  if (!w) return run.state === "stale" && !diedLongAgo(play, run, now) && !earlierPublish(f, play);
  return run.state !== "live" && !earlierPublish(f, play) && !waiterAlive(w, now) && (w.kind !== "usage_limit" || nextTurn(f, now) <= now);
}

/** Whether the wait is over: its time has come, or the Clay login works again. */
function isOver(f: Factory, play: PlayState, w: PlayWait, now: number): boolean {
  if (w.kind === "login" && w.source === "clay") return f.config.clay === "live" && !loginExpired(f, play.client);
  return timeIsUp(w, now);
}

/** When a dead run last showed a sign of life. */
function lastAlive(play: PlayState, run: RunInspection): number {
  return Math.max(...[run.lease?.heartbeatAt, openAttempt(play)?.startedAt, play.updatedAt].map((x) => Date.parse(x ?? "")).filter((x) => !Number.isNaN(x)));
}

/** Whether a play is left `running` by a process that died too long ago for it to go on by itself. */
export function diedLongAgo(play: PlayState, run: RunInspection, now = Date.now()): boolean {
  return play.status === "running" && run.state === "stale" && now - lastAlive(play, run) > MAX_DEAD_MS;
}

/** Why nothing starts such a play by itself, in words. */
export const longDead = (play: PlayState, run: RunInspection, now = Date.now()): string =>
  `${stageDef(play.stage, play.deliverable).title} stopped partway at ${clockTime(lastAlive(play, run), now)}: the gw process that ran it is gone. That is more than ${MAX_DEAD_MS / HOUR} hours ago, so it isn't started again by itself`;

const turnPath = (f: Factory): string => join(f.root, ".greenware", "locks", "after-usage-limit.json");

/** When the next play that waited for a usage limit may start. */
function nextTurn(f: Factory, now: number): number {
  try {
    const at = Date.parse((JSON.parse(readFileSync(turnPath(f), "utf8")) as { at: string }).at);
    return at <= now ? at + TURN_MS : 0; // a time ahead is another clock's: it says nothing
  } catch {
    return 0;
  }
}

/**
 * One play at a time goes on after a usage limit, TURN_MS apart: they all waited for the same reset, and together they
 * would use the new allowance up at once. Returns `now` when this play may start (the turn is taken), else when to ask again.
 */
export function takeTurn(f: Factory, now: number): number {
  const lease = acquireLease(f, { client: "gw", id: "after-usage-limit" }, newRunId());
  if ("busy" in lease) return now + 1000;
  try {
    const at = nextTurn(f, now);
    if (at > now) return at;
    writeAtomic(turnPath(f), JSON.stringify({ at: new Date(now).toISOString() }));
    return now;
  } finally {
    lease.release();
  }
}

/**
 * `advance`'s check for a driver nobody told to start the play, made once it holds the play's lease. Two that saw the same
 * wait end, or the same dead run, take the lease in turn: the first goes on, and the second finds the play changed.
 */
export const stillGoesOn = (f: Factory) => (play: PlayState): boolean => {
  if (play.status === "running") return true;
  const now = Date.now();
  const w = pendingWait(play);
  return w !== undefined && !waiterAlive(w, now) && isOver(f, play, w, now) && (w.kind !== "usage_limit" || takeTurn(f, now) <= now);
};

/**
 * The same for a driver that goes through a list of plays (`gw run` without a name, `gw resume`): minutes may pass before
 * a play's turn comes, and another gw may have run it into a wait meanwhile. Trying it then would spend a try, and an
 * agent run, on what isn't back yet. A play listed for another reason that waits for nothing goes on as it is found.
 */
export const stillInTurn = (f: Factory, listed: PlayState) => (play: PlayState): boolean =>
  pendingWait(listed) || listed.status === "running" || pendingWait(play) ? stillGoesOn(f)(play) : true;

/**
 * Read factory.yaml and the client again before a play goes on: the wait may have lasted days, and a credit limit lowered
 * meanwhile holds for the next try. Throws, naming the file, when one can't be read.
 */
export function readSettingsAgain(f: Factory, ref: PlayRef): void {
  const file = join(f.root, "factory.yaml");
  if (!existsSync(file)) throw new Error(`${file} is missing. Restore it from git`);
  Object.assign(f, factoryAt(f.root));
  loadClient(f, ref.client);
}

/** The play can't go on after its wait, for a reason that isn't the one it waited for. */
export function stopWaiting(f: Factory, play: PlayState, why: string): PlayState {
  return setStatus(f, { ...play, wait: undefined }, "blocked", `${stageDef(play.stage, play.deliverable).title} stopped waiting: ${why.replace(/\.$/, "")}. Nothing was started. Then: gw retry ${refString(play)}`);
}

/** A try is starting: the wait is over, and its count stays until the stage ends another way. */
export function tryNow(f: Factory, play: PlayState): PlayState {
  return play.wait?.until ? savePlay(f, { ...play, wait: { ...play.wait, until: null, by: undefined } }) : play;
}

/**
 * A login works again: the stopped stage is ready again, with every attempt it made on record. Only a person who signed in
 * or said go starts its count afresh: a call that worked says nothing of the one that keeps failing.
 */
export function goOnAfterLogin(f: Factory, play: PlayState, byPerson: boolean): PlayState {
  return setStatus(f, byPerson ? { ...play, wait: undefined } : tryNow(f, play), "ready", `Going on with ${stageDef(play.stage, play.deliverable).title} after the login`);
}

/** Records which process sits the wait out (default: this one). The caller holds the play's lease. */
export function holdWait(f: Factory, play: PlayState, pid = process.pid): PlayState {
  return play.wait ? savePlay(f, { ...play, wait: { ...play.wait, by: { pid, host: hostName(), bootId: bootId(), start: procStartTime(pid) } } }) : play;
}

/** Whether another process already sits this wait out. */
export const heldByAnother = (w: PlayWait, now = Date.now()): boolean => waiterAlive(w, now) && !(w.by!.host === hostName() && w.by!.pid === process.pid);

type NextTry = { wait: PlayWait } | { stop: string };

const PAID_TWICE = "it had already started over once after paying for test runs. Starting over again may pay for them again";
/** How often the play's deaths in this stage came after test runs it had paid for. */
const diedPaid = (play: PlayState): number => (play.died?.stage === play.stage ? play.died.paid : 0);

/**
 * When to try again after `p`, or why not. `ran`: the stage's agent ran, so the next try runs it again. Without it, only a
 * read or the engine's own work failed, which costs next to nothing to try again.
 */
export function nextTry(play: PlayState, p: Passing, now: number, ran: boolean, paidTests = false): NextTry {
  const before = play.wait?.stage === play.stage ? play.wait : undefined;
  const tries = (before?.tries ?? 0) + 1;
  // A login keeps the time it was first asked for through the tries gw makes by itself, so it is one ask (and one notice).
  const same = before && (before.kind === "login") === (p.kind === "login");
  const base = { kind: p.kind, source: p.source, stage: play.stage, since: same ? before.since : new Date(now).toISOString(), tries, waitedMs: before?.waitedMs ?? 0, runs: (before?.runs ?? 0) + (ran ? 1 : 0), checks: ran ? 0 : (before?.checks ?? 0) + 1, paid: (before?.paid ?? 0) + (paidTests ? 1 : 0) };
  const title = stageDef(play.stage, play.deliverable).title;
  const at = (ms: number) => new Date(ms).toISOString();
  const tooManyRuns = ran && base.runs >= MAX_AGENT_RUNS;
  if (paidTests && base.paid + diedPaid(play) > MAX_PAID_RESTARTS) return { stop: PAID_TWICE };
  if (tooManyRuns) return { stop: `${title}'s agent ran ${base.runs} times without finishing, over ${span(base.waitedMs)} of waiting. Each run costs, so it isn't started again by itself` };
  // It waits for a person, not for a time. A call that works meanwhile starts it again, and that has an end too.
  if (p.kind === "login" && p.source === "clay") return base.checks > MAX_LOGIN_LOOKS ? { stop: `it still failed after ${tries} tries, though other calls to Clay worked` } : { wait: { ...base, until: at(now) } };
  const reset = p.kind === "usage_limit" ? Date.parse(p.resetsAt ?? "") : Number.NaN;
  if (reset > now) {
    if (reset - now > MAX_RESET_MS) return { stop: `it resets only at ${clockTime(reset, now)}` };
    return { wait: { ...base, until: at(reset + RESET_MARGIN_MS) } };
  }
  const planned = ran ? AGENT_WAITS_MS[base.runs - 1]! : BACKOFF_MS[Math.min(base.checks - (base.runs ? 0 : 1), BACKOFF_MS.length - 1)]!;
  const step = Math.min(Math.max(planned, p.retryAfterMs ?? 0), Math.max(MAX_WAIT_MS - base.waitedMs, 0));
  if (step < (p.retryAfterMs ?? 1)) return { stop: `it still failed after ${tries} tries over ${span(base.waitedMs)} of waiting` };
  return { wait: { ...base, waitedMs: base.waitedMs + step, until: at(now + step) } };
}

type UnknownCall = LedgerCall | LedgerStart;
/** Whether a person can record what became of a call. One nobody can record is settled by their word: `gw retry --looked`. */
const recordable = (c: UnknownCall): boolean => "phase" in c || unanswered(c);

/**
 * A call of this play since `from` that may have changed Clay or spent credits, with no known result, that gw doesn't
 * settle by reading before it could be sent again; "ledger" when the ledger can't say which calls those are.
 * `startsOver`: the stage's agent would run again. It would start its test runs anew, not look for the one that got no
 * answer, so a test run that may have been paid for counts too.
 */
export function unknownWrite(f: Factory, play: PlayState, from: LedgerMark | undefined, startsOver = true): UnknownCall | "ledger" | null {
  const ref = refString(play);
  const ledger = ledgerSince(f, play.client, from, play);
  if (!ledger) return "ledger";
  const { calls, interrupted, inFlight } = ledger;
  const ours = (c: LedgerCall | LedgerStart) => {
    if (c.play !== ref || c.stage === "human") return false;
    // A size preview leaves nothing behind. The approved search is one too, but it counts against Clay's quota.
    return c.class !== "read" && (c.class !== "sizing" || c.stage === "publish") && !classify(c.args).help;
  };
  // Publish reads the workflow, each go-live value, what a conversion left and the routine before it sends anything (runPublish, applyGoLive, publishFunction, registerRoutine).
  const readFirst = (c: LedgerCall | LedgerStart, answered: boolean) =>
    !(startsOver && startsRuns(c.args)) && ((c.stage === "publish" && /^(?:workflows (?:publish|nodes update|triggers update|groups publish-as-function)|routines create workflow) /.test(`${c.args.join(" ")} `)) || readsBackFirst(c.args, answered));
  // Clay named what it refused: the result is known. A 5xx, a lost connection or a timeout leaves it open.
  const open = (c: LedgerCall) => c.exitCode !== 0 && !(startsRuns(c.args) && Array.isArray(c.started)) && !definitelyNotAccepted({ exitCode: c.exitCode, ...(c.denied ? { denied: c.denied } : {}) }) && (c.exitCode !== 1 || !c.code || c.code === "server_error");
  return [...interrupted, ...inFlight].find((c) => ours(c) && !readFirst(c, false)) ?? calls.find((c) => ours(c) && !c.resolution && open(c) && !readFirst(c, true)) ?? null;
}

/** What keeps a play from going on until a person has looked in Clay. */
interface OpenItem {
  /** What is open, what to look for, and what to run then. */
  why: string;
  /** The command that records what became of the call. */
  record: string | null;
  /** For what nobody can record: the word `--looked` takes, which only the message says. */
  code: string | null;
}

export const UNSURE = "If you can't tell, leave it: the play waits, and nothing is sent";

/** A short word for one thing to look at: another call, or another run, has another. */
const codeFor = (play: PlayState, about: unknown): string => createHash("sha256").update(JSON.stringify([refString(play), play.stage, about])).digest("hex").slice(0, 6);

/** The publish Clay holds for approval, when gw ended before it approved it: publishing again would ask for a second approval. */
function heldPublish(f: Factory, play: PlayState, from: LedgerMark | undefined): LedgerCall | null {
  if (play.stage !== "publish") return null;
  const ref = refString(play);
  const ours = ledgerSince(f, play.client, from, play)?.calls.filter((c) => c.play === ref && c.stage === "publish" && !classify(c.args).help) ?? [];
  const held = ours.map((c) => c.code).lastIndexOf("approval_required");
  if (held < 0 || ours[held]!.resolution) return null;
  const approved = (c: LedgerCall) => c.args[0] === "approvals" && c.args[1] === "approve" && (c.exitCode === 0 || c.resolution?.outcome === "happened");
  return ours.slice(held + 1).some(approved) ? null : ours[held]!;
}

/** Why this play may not go on by itself: a call since `from` with no known result, or a publish Clay holds. */
function unsettled(f: Factory, play: PlayState, from: LedgerMark | undefined, startsOver: boolean): OpenItem | null {
  const ref = refString(play);
  const byCode = (why: string, about: unknown): OpenItem => {
    const code = codeFor(play, about);
    return { why: `${why}, then gw retry ${ref} --looked ${code}. ${UNSURE}`, record: null, code };
  };
  const c = unknownWrite(f, play, from, startsOver);
  if (c === "ledger") {
    const made = couldMake(f, play);
    const cause = from ? `clients/${play.client}/ledger.jsonl was replaced, cut short or can't be read since` : "an older gw began it and noted no place in the client's ledger";
    return byCode(`Greenware can't tell which Clay calls it made, because ${cause}. Nothing is sent again by itself. ${made ? `${made}: look in Clay for those` : "Look in Clay for what it may have left there"}`, ["ledger", from ?? null, play.attempts.length]);
  }
  // The call with no answer comes first: an approval cut off halfway is recorded before the request it was for is looked at.
  if (c) {
    const call = `\`clay ${c.args.slice(0, 3).join(" ").replace(/ -.*$/, "")}\` may or may not have reached Clay, so nothing is sent again by itself. Look in Clay`;
    if (!recordable(c)) return byCode(call, ["call", c.callId ?? c.ts]);
    const record = resolveCallCommand(play.client, c.callId!);
    return { why: `${call}, record what you find (${record}), then gw retry ${ref}. ${UNSURE}`, record, code: null };
  }
  const held = heldPublish(f, play, from);
  return held && byCode("Clay holds the publish for approval, so nothing is sent again by itself. Approve or decline it in Clay", ["held", held.callId ?? held.ts]);
}

/**
 * Where the ledger ended when the play's current work began: its last attempt or, for Publish, which has none, its last
 * start. An attempt is on record before its agent starts, so a stage with none made no call: its place is the end.
 */
export function workBegan(f: Factory, play: PlayState): LedgerMark | undefined {
  if (stageDef(play.stage).system) return play.began?.stage === play.stage ? play.began.ledger : undefined;
  const last = play.attempts.at(-1);
  return last?.stage === play.stage ? last.ledger : markLedger(f, play.client);
}

/** Whether the play's agent started test runs since `from`: an agent that starts over may run them again. Ones with no clear answer are unknownWrite's. */
function paidTests(f: Factory, play: PlayState, from: LedgerMark | undefined): boolean {
  const ref = refString(play);
  return ledgerSince(f, play.client, from, play)?.calls.some((c) => c.play === ref && c.stage !== "human" && c.stage !== "publish" && startsRuns(c.args) && (c.exitCode === 0 || Boolean(c.started?.length))) ?? false;
}

/** What the play's last Clay call since `from` failed on, when that passes with time. A later call that worked means it has passed. */
export function clayTrouble(f: Factory, play: PlayState, from: LedgerMark | undefined): Passing | null {
  const ref = refString(play);
  return ledgerSince(f, play.client, from, play)?.calls.filter((c) => c.play === ref && c.stage !== "human").at(-1)?.passing ?? null;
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
  /** Where the ledger ended when the failed work began: calls after it with no known result keep the play from going on. */
  from: LedgerMark | undefined;
  /** The stage's agent ran, and the next try runs it again. */
  ran: boolean;
  /** Closes the attempt, when the stage has one. */
  finish?: (outcome: "interrupted" | "blocked") => PlayState;
  /** Called with the closed attempts, to keep the agent's finished files for the next try: that one runs only the checks, so it pays for no test. */
  kept?: (play: PlayState, waits: boolean) => void;
}

/** End work that failed on something that passes with time: wait, ask for the login, or stop for a person with the reason. */
export function waitOrStop(f: Factory, play: PlayState, s: PassingStop): PlayState {
  const title = stageDef(play.stage, play.deliverable).title;
  const open = unsettled(f, play, s.from, s.ran)?.why;
  const next: NextTry = open ? { stop: open } : nextTry(play, s.passing, s.now, s.ran, s.ran && paidTests(f, play, s.from));
  const waits = "wait" in next;
  const closed = s.finish?.(waits ? "interrupted" : "blocked") ?? play;
  s.kept?.(closed, waits);
  if (!waits) return setStatus(f, { ...closed, wait: undefined }, "blocked", open ? `${title} stopped: ${whatFailed(s.passing)}, and ${open} · ${s.message}` : `${title} stopped waiting: ${whatFailed(s.passing)}, and ${next.stop}. When it works again: gw retry ${refString(play)} · ${s.message}`);
  // Nothing starts Publish by itself while an earlier publish is open: the person looks in Clay first, and says go.
  if (earlierPublish(f, closed)) return setStatus(f, { ...closed, wait: undefined }, "blocked", `${s.message.startsWith(`${title}: `) ? "" : `${title}: `}${s.message}`);
  const { wait } = next;
  const held = { ...closed, wait };
  appendEvent(f, play, "note", { wait: { kind: wait.kind, source: wait.source, until: wait.until, tries: wait.tries, runs: wait.runs, error: s.message.slice(0, 500) } }, play.stage);
  if (wait.kind === "login") {
    const again = wait.source === "clay" ? "goes on by itself once you have" : `tries again by itself until ${clockTime(s.now + MAX_WAIT_MS - wait.waitedMs, s.now)}, next at ${clockTime(Date.parse(wait.until!), s.now)}`;
    return setStatus(f, held, "blocked", `${title} needs you to sign in: ${whatFailed(s.passing)}. Run ${loginCommand(play, wait.source)}; the play ${again}`);
  }
  const limit = wait.kind === "usage_limit" ? "" : `, and stops for you after ${span(MAX_WAIT_MS)} of waiting (${span(wait.waitedMs)} so far)`;
  const used = wait.runs ? `${wait.runs} of ${MAX_AGENT_RUNS} agent runs used` : `${wait.tries === 1 ? "1 try" : `${wait.tries} tries`} so far`;
  return setStatus(f, held, "ready", `Waiting until ${clockTime(Date.parse(wait.until!), s.now)}: ${whatFailed(s.passing)}. ${title} then starts again by itself (${used})${limit}`);
}

/**
 * The play's run died and was just closed as interrupted (`closed`, status ready). The first death in a stage is carried
 * on. A second one, or a call whose result nobody knows, stops for a person. `from` is where the ledger ended when the dead run began.
 */
export function afterDeath(f: Factory, closed: PlayState, from: LedgerMark | undefined): PlayState {
  if (closed.status !== "ready") return closed;
  const title = stageDef(closed.stage, closed.deliverable).title;
  const times = closed.died?.stage === closed.stage ? closed.died.times + 1 : 1;
  const paid = paidTests(f, closed, from);
  const paidBefore = diedPaid(closed) + (closed.wait?.stage === closed.stage ? closed.wait.paid : 0);
  const counted = savePlay(f, { ...closed, died: { stage: closed.stage, times, paid: diedPaid(closed) + (paid ? 1 : 0) } });
  const why = (closed.statusMessage ?? "").replace(/^Interrupted: /, "").replace(/; gw run resumes$/, "");
  const open = unsettled(f, counted, from, true)?.why;
  if (open) return setStatus(f, counted, "blocked", `${title} was cut off (${why}), and ${open}`);
  if (times > 1) return setStatus(f, counted, "blocked", `${title} was cut off ${times} times without finishing, so it isn't started again by itself: ${why}. gw logs ${refString(closed)} has what it was doing; then gw retry ${refString(closed)}`);
  if (paid && paidBefore >= MAX_PAID_RESTARTS) return setStatus(f, counted, "blocked", `${title} was cut off (${why}), and ${PAID_TWICE}. To go on: gw retry ${refString(closed)}`);
  return counted;
}

/** A call recorded as done that gw can't tell from a new one. It keeps no other from being looked at first. */
function untold(f: Factory, play: PlayState): OpenItem | null {
  const calls = uncompared(f, play);
  if (!calls.length) return null;
  const code = codeFor(play, calls.map((c) => c.callId));
  const title = stageDef(play.stage, play.deliverable).title;
  return { why: `${calls.map((c) => `${recordedBy(c)} (\`${callName(c)}\`)`).join("; ")}. ${CANT_TELL} ${calls.length === 1 ? "it" : "them"} from a new call, because an older gw or one with another factory secret sent ${calls.length === 1 ? "it" : "them"}. Nothing is sent again by itself. Look in Clay for what was made and remove it there, since ${title} makes it again, then gw retry ${refString(play)} --looked ${code}. ${UNSURE}`, record: null, code };
}
const CANT_TELL = "Greenware can't tell";

/** What the last run of a play's stage left open in Clay. `onlySaid`: only what a person recorded and gw can't compare. */
export const leftOpen = (f: Factory, play: PlayState, onlySaid = false): OpenItem | null => (onlySaid ? null : unsettled(f, play, workBegan(f, play), true)) ?? untold(f, play);

/** The person gave the code for calls gw can't compare: they removed what those made, so the stage may send them again. */
export function clearUntold(f: Factory, play: PlayState): PlayState {
  if (unsettled(f, play, workBegan(f, play), true)) return play; // the code was for that
  const calls = uncompared(f, play);
  return calls.length ? savePlay(f, { ...play, said: { ...play.said, ...Object.fromEntries(calls.map((c) => [c.callId, { how: "cleared" as const, at: c.resolution.ts, ids: [] }])) } }) : play;
}

/**
 * A play about to go on from a run that was cut short, whoever ended it (a forced stop, Ctrl-C, a kill): blocked when that
 * run left a call to Clay with no known result, as after a death (afterDeath).
 */
export function blockedIfOpen(f: Factory, play: PlayState): PlayState {
  if (play.status !== "ready" || pendingWait(play) || !/^Interrupted: /.test(play.statusMessage ?? "")) return play;
  const open = leftOpen(f, play);
  const why = play.statusMessage!.replace(/^Interrupted: /, "").replace(/; gw run resumes$/, "");
  return open ? setStatus(f, play, "blocked", `${stageDef(play.stage, play.deliverable).title} was cut off (${why}), and ${open.why}`) : play;
}

const LOOK = /` may or may not have reached Clay, | Clay holds the publish for approval, |Greenware can't tell which Clay calls it made, |Greenware can't tell (?:it|them) from a new call, /;
/** Whether a play was stopped on something to look at in Clay. Once refuseWhileOpen lets it pass, `gw retry` starts it, as it does from the block itself. */
export const stoppedToLook = (play: PlayState): boolean => play.status === "stopped" && LOOK.test(play.statusMessage ?? "");
/** What a play that says "look in Clay" still waits for: null once it is recorded, and for a play that never said it. */
export const lookFirst = (f: Factory, play: PlayState): OpenItem | null => (["blocked", "stopped"].includes(play.status) && LOOK.test(play.statusMessage ?? "") ? leftOpen(f, play) : null);

/**
 * Throws while a person has to look in Clay before anything of this play goes on: until they recorded what became of the
 * call or, for what can't be recorded, gave the code its message says (`looked`).
 */
export function refuseWhileOpen(f: Factory, play: PlayState, looked?: string): void {
  const open = lookFirst(f, play);
  if (!open) {
    if (looked) throw new FactoryError(`Nothing was started: nothing of ${refString(play)} waits for --looked. Run it without --looked`);
    return;
  }
  if (open.code && looked === open.code) return;
  // Something else opened since the play stopped: every view shows its message, so that has to be what is open now.
  if (!play.statusMessage?.includes(open.why)) setStatus(f, play, play.status, `${stageDef(play.stage, play.deliverable).title} waits: ${open.why}`);
  throw new FactoryError(`Nothing was started: ${looked && open.code ? `--looked ${looked.slice(0, 20)} isn't the code for what is open now. ` : ""}${open.why}`);
}

/** Whether a play stopped here for a person: its wait ran out, its run died twice, or a call to Clay has no known result. */
export const gaveUp = (play: PlayState): boolean => play.status === "blocked" && / stopped waiting: | was cut off |` may or may not have reached Clay, | Clay holds the publish for approval, |Greenware can't tell which Clay calls it made, /.test(play.statusMessage ?? "");

/** The plays of a client whose stage waits for its Clay login. */
export const awaitsClayLogin = (play: PlayState, clientId: string): boolean => play.client === clientId && loginWait(play)?.source === "clay";

