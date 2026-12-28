/**
 * Moving a play from the CLI: run it in this process (with SIGINT/SIGTERM/SIGHUP handlers that leave it
 * recoverable), detach a background `gw run`, wait for one, and report where the play landed as text or
 * `--json` with the exit code from docs/reference/cli.mdx ("Exit codes").
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { clayBinEnv } from "../clay/bin.ts";
import { forget } from "../core/addresses.ts";
import { advance, interruptCurrentRun, PlayBusyError, type RunStageOptions } from "../core/engine.ts";
import { BUN_RUN_FLAGS, type Factory, FactoryError, playConfigFile, playConfigMessage } from "../core/factory.ts";
import { playDamage } from "../core/inbox.ts";
import { attemptChild, inspectRun, killGroupSync, knownPid, openAttempt } from "../core/lease.ts";
import { type Next, nextStep, renderNext, showFirst } from "../core/next.ts";
import { tellAboutWait } from "../core/notices.ts";
import { goesOn } from "../core/pick-up.ts";
import { stageDef } from "../core/pipeline.ts";
import { engineSkew } from "../core/engine-version.ts";
import { withPlayLease } from "../core/lease.ts";
import { type Clock, goesOnByItself, heldByAnother, holdWait, pendingWait, readSettingsAgain, sameWait, stillGoesOn, stopWaiting, systemClock, takeTurn, timeIsUp, waiterAlive } from "../core/wait-out.ts";
import { loadPlay, type PlayRef, playDir, readEvents, refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import { openPlay, usingHerdr } from "../herdr/commands.ts";
import { nextLine, termWidth } from "./format.ts";
import { CHECK_LIVE, liveNowLines } from "./live-now.ts";
import { forReader } from "./next-words.ts";
import { playNow } from "../core/confirmed.ts";
import { playExitCode, playLine, repairStep, runJson, runLines } from "./views.ts";

/** Where output goes: text lines, or (with --json) one JSON object on stdout. */
export interface Io {
  json: boolean;
  print(line: string): void;
  emit(obj: unknown): void;
}

export interface Result {
  code: number;
  json: Record<string, unknown>;
  text: string[];
}

export function emit(io: Io, r: Result): number {
  if (io.json) io.emit(r.json);
  else for (const l of r.text) io.print(l);
  return r.code;
}

/** Text lines for the next step: the `next:` line, and where the files to review are. */
export function nextLines(f: Factory, play: PlayState, n: Next): string[] {
  const lines = [renderNext(forReader(showFirst(n)))];
  if (n.review?.length) lines.push(`review in ${playDir(f, play)}: ${n.review.join(", ")}`);
  return lines;
}

const state = (p: PlayState) => ({ stage: p.stage, status: p.status });

export interface Landing {
  command: string;
  ref: PlayRef;
  play: PlayState;
  from?: { stage: string; status: string };
  created?: boolean;
  /** When the command started (attempts started since then are what it ran). */
  t0: string;
  detached?: { pid: number | null; log: string };
  /** Extra JSON fields and the text lines printed before the play line. */
  extra?: Record<string, unknown>;
  /** The command's own text after it ran (src/cli/decide.ts), in place of the play line and next step. JSON is unaffected. */
  text?: (play: PlayState, next: Next, detached?: { pid: number | null; log: string }) => string[];
}

/** Where a play landed after a command: the play line and next step (text), or the result object (--json). */
export function landing(f: Factory, l: Landing): Result {
  const play = playNow(f, l.play);
  const run = inspectRun(f, play);
  const ran = play.attempts.filter((a) => a.startedAt >= l.t0).map((a) => ({ stage: a.stage, attempt: a.attempt, outcome: a.outcome ?? null }));
  const ref = refString(l.ref);
  if (l.detached) {
    const next: Next = { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: "running in the background; wait for it (exit 124 means still running: wait again)" };
    return {
      code: 0,
      text: l.text ? l.text(play, next, l.detached) : [`started ${ref}${l.detached.pid ? ` (pid ${l.detached.pid})` : ""} · log ${l.detached.log}`, renderNext(next)],
      json: { command: l.command, ref, ok: true, ...(l.created ? { created: true } : {}), from: l.from ?? null, to: { ...state(play), message: play.statusMessage ?? null }, ran, detached: l.detached, ...l.extra, next },
    };
  }
  // Nothing goes on while a file of it can't be read, so no other step is offered, and a script hears of it (3).
  const damage = playDamage(f, play);
  const next = damage ? repairStep(damage) : nextStep(f, play, run);
  const text = l.text ? l.text(play, next) : [playLine(play), ...(play.status === "running" ? runLines(play, run) : []), ...nextLines(f, play, next)];
  const live = !damage && play.status === "done" ? liveNowLines(f, play, termWidth()) : [];
  return {
    code: damage ? 3 : playExitCode(f, play, run),
    // Publish's notes are only in `gw show`, so that stays the next step while there are any. Without them it has nothing to add.
    text: !live.length ? text : play.liveNotes ? [...text.slice(0, -1), "", ...live, "", text.at(-1)!] : [...text.slice(0, -1), ...(l.text ? [] : [next.reason]), "", ...live, "", nextLine(`gw check ${play.client}`, CHECK_LIVE)],
    json: { command: l.command, ref, ok: true, ...(l.created ? { created: true } : {}), from: l.from ?? null, to: { ...state(play), message: play.statusMessage ?? null }, ran, ...l.extra, ...(damage ? { damaged: damage.problem } : {}), next: showFirst(next) },
  };
}

const SIGNUM: Record<"SIGHUP" | "SIGINT" | "SIGTERM", number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

export interface RunHereOptions {
  /** What to do when the play waits by itself (wait-out.ts): sit it out and go on (default), or return the waiting play. */
  onWait?: "sit" | "return";
  /** The keeper: started by gw itself, not by a person, to carry a play on. It sits a wait for the Claude login out too. */
  keep?: boolean;
  /** Nobody told this gw to run the play: checked once it holds the lease (RunStageOptions). */
  mayGoOn?: RunStageOptions["mayGoOn"];
  runner?: RunStageOptions["runner"];
  clock?: Clock;
  /** Where the line that says it waits goes (default: stderr). */
  say?: (line: string) => void;
}

/** Change the play under its lease, or null when another process holds it for longer than a moment. */
async function changePlay(f: Factory, ref: PlayRef, change: (now: PlayState) => PlayState): Promise<PlayState | null> {
  for (const until = Date.now() + 2_000; ; await Bun.sleep(50)) {
    try {
      return withPlayLease(f, ref, () => change(loadPlay(f, ref)));
    } catch (e) {
      if (!(e instanceof PlayBusyError)) throw e;
      if (Date.now() > until) return null;
    }
  }
}

/**
 * Run a play on, and sit out each wait for something that passes with time (wait-out.ts). No lease is held while waiting, so a
 * person can stop the play or try at once; whoever does ends this wait. A Clay login is never waited for here: `gw
 * client login` starts the play again.
 */
async function driveOn(f: Factory, ref: PlayRef, signal: AbortSignal, o: RunHereOptions): Promise<PlayState> {
  const clock = o.clock ?? systemClock;
  const opts: RunStageOptions = {
    signal,
    clock,
    runner: o.runner,
    say: (line) => (o.say ?? console.error)(`${refString(ref)}: ${line}`),
    onEvent: (type, data) => {
      if (type === "agent.tool") console.error(`  · ${String(data.name)} ${JSON.stringify(data.input ?? {}).slice(0, 100)}`);
    },
  };
  let play = loadPlay(f, ref);
  /** What the person set while the play waited holds for its next try. The play as it stops, when that can't be read. */
  const settingsProblem = async (as: PlayState): Promise<PlayState | null> => {
    try {
      readSettingsAgain(f, ref);
      return null;
    } catch (e) {
      return (await changePlay(f, ref, (p) => (sameWait(as, p) ? stopWaiting(f, p, (e as Error).message) : p))) ?? loadPlay(f, ref);
    }
  };
  const sits = o.keep && pendingWait(play) && !goesOnByItself(f, play);
  if (o.mayGoOn && pendingWait(play)) {
    const stopped = await settingsProblem(play); // gw run read them before it ran the plays ahead of this one
    if (stopped) return stopped;
  }
  if (!sits) play = await advance(f, ref, { ...opts, mayGoOn: o.keep ? stillGoesOn(f) : o.mayGoOn });
  for (;;) {
    const wait = pendingWait(play);
    if (!wait || o.onWait === "return" || (wait.kind === "login" && (!o.keep || wait.source === "clay"))) return play;
    const taken = await changePlay(f, ref, (now) => (sameWait(play, now) && !heldByAnother(now.wait!) ? holdWait(f, now) : now));
    if (!taken) return loadPlay(f, ref); // someone else is on it
    play = taken;
    if (pendingWait(play)?.until !== wait.until || heldByAnother(play.wait!)) return play;
    (o.say ?? console.error)(`${refString(ref)}: ${play.statusMessage}`);
    let now: PlayState;
    // It wakes early when the clock was set back: the time left is then another one, or over (timeIsUp).
    do {
      await clock.sleep(Date.parse(wait.until!), signal);
      now = loadPlay(f, ref);
    } while (!signal.aborted && sameWait(play, now) && !timeIsUp(wait, clock.now()));
    if (wait.kind === "usage_limit") {
      // The other plays waited for the same reset: one goes on at a time.
      for (let turn = 0; !signal.aborted && sameWait(play, now) && (turn = takeTurn(f, clock.now())) > clock.now(); now = loadPlay(f, ref)) await clock.sleep(turn, signal);
    }
    if (signal.aborted || !sameWait(play, now)) return now;
    // `gw update` ran meanwhile: this process has the old code, so a new one goes on.
    if (engineSkew()) {
      leaveWaiting(f, ref);
      return now;
    }
    const stopped = await settingsProblem(now);
    if (stopped) return stopped;
    try {
      play = await advance(f, ref, { ...opts, mayGoOn: (p) => sameWait(now, p) });
    } catch (e) {
      if (e instanceof PlayBusyError) return loadPlay(f, ref);
      throw e;
    }
  }
}

/**
 * Run a play in this process until it needs a person. A SIGINT/SIGTERM/SIGHUP (a closed terminal, a caller's timeout)
 * aborts the run, records the attempt as interrupted (the play is `ready` again), kills the stage agent's process group,
 * and exits 128+n, so the play never stays `running` with nobody behind it.
 */
export async function runHere(f: Factory, ref: PlayRef, o: RunHereOptions = {}): Promise<PlayState> {
  // What the person typed was saved or refused by now. A stage may write the same address, and nobody has to be asked about that.
  forget();
  const ac = new AbortController();
  const handlers = (Object.keys(SIGNUM) as (keyof typeof SIGNUM)[]).map((sig) => {
    const h = () => {
      const reason = `gw received ${sig}`;
      ac.abort(new Error(reason));
      let child: number | null = null;
      try {
        child = attemptChild(openAttempt(loadPlay(f, ref)));
      } catch {
        /* unreadable: nothing to kill */
      }
      try {
        interruptCurrentRun(f, ref, reason);
      } catch {
        /* the lease or state was taken meanwhile: the next driver recovers it */
      }
      if (child) killGroupSync(child, 2_000);
      console.error(`interrupted ${refString(ref)}; gw retry ${refString(ref)} resumes`);
      process.exit(128 + SIGNUM[sig]);
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  let play: PlayState;
  try {
    play = await driveOn(f, ref, ac.signal, o);
  } finally {
    for (const [sig, h] of handlers) process.off(sig, h);
  }
  await tellAboutWait(f, ref);
  return play;
}

export function logPath(f: Factory, ref: PlayRef): string {
  return join(f.root, ".greenware", "logs", `${ref.client}--${ref.id}.log`);
}

const MAIN = join(import.meta.dir, "main.ts");

/**
 * How a running gw starts Bun again (`gw run` in the background, `gw board` and its plays, `gw start`'s first play):
 * `args` are Bun's, after the flags every Greenware process gets. The gw that asks may have been open for hours in a
 * play folder, so what its launcher checked no longer holds: the new one starts in the factory folder, which no stage
 * can write to. When `ref` names the play it will run and that play's folder holds a tsconfig.json or jsconfig.json,
 * this throws before anything starts, so the play stays ready instead of spending an attempt on a stage whose every
 * `gw clay` is refused (ORCHID-720).
 */
export function bunProcess(f: Factory, args: string[], ref?: PlayRef): { argv: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const file = playConfigFile(f.root) ?? (ref ? playConfigFile(playDir(f, ref)) : null);
  if (file) throw new FactoryError(playConfigMessage(file, ref ? `then run gw run ${refString(ref)}` : undefined));
  return { argv: [process.execPath, ...BUN_RUN_FLAGS, ...args], cwd: f.root, env: { ...process.env, ...clayBinEnv(), GW_HOME: f.root } };
}

/** bunProcess for another gw: `args` are the command and its arguments. */
export const gwProcess = (f: Factory, args: string[], ref?: PlayRef) => bunProcess(f, [MAIN, ...args], ref);

/** Another gw in the background: its own process group, its output appended to `log`. */
export function startGw(f: Factory, args: string[], log: string, ref?: PlayRef, more: NodeJS.ProcessEnv = {}): ReturnType<typeof spawn> {
  const { argv, cwd, env } = gwProcess(f, args, ref);
  mkdirSync(join(f.root, ".greenware", "logs"), { recursive: true });
  const fd = openSync(log, "a");
  try {
    writeSync(fd, `\n== ${new Date().toISOString()} gw ${args.join(" ")} (detached by pid ${process.pid})\n`);
    const child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio: ["ignore", fd, fd], env: { ...env, GW_NO_UPDATE_CHECK: "1", ...more } });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

/**
 * Start `gw run <ref>` in the background (its own process group, output appended to the play's log) and
 * wait up to `ms` for it to take the play's run lease. If the run already finished in that window, the
 * play it left is returned with `started: false`.
 */
export async function detachRun(f: Factory, ref: PlayRef, ms = 3_000): Promise<{ pid: number | null; log: string; play: PlayState; started: boolean }> {
  const { child, log } = spawnRun(f, ref);
  let exited: number | null = null;
  child.on("exit", (code, sig) => {
    exited = code ?? (sig ? 128 + (SIGNUM[sig as keyof typeof SIGNUM] ?? 9) : 1);
  });
  child.on("error", () => {
    exited ??= 1;
  });
  const pid = knownPid(child.pid);
  const until = Date.now() + ms;
  for (;;) {
    const gone = exited !== null;
    const play = loadPlay(f, ref);
    const run = inspectRun(f, play);
    if (run.state === "live") return { pid, log, play, started: true };
    if (!goesOn(f, play) && !(play.status === "running" && !gone)) return { pid, log, play, started: false };
    if (gone) {
      const tail = readFileSync(log, "utf8").trim().split("\n").slice(-3).join(" | ");
      throw new FactoryError(`the background gw run of ${refString(ref)} exited ${exited} without taking the play (${tail}); see ${log}`);
    }
    if (Date.now() > until) return { pid, log, play, started: true };
    await Bun.sleep(100);
  }
}

/** `gw run <ref>` in its own process group, its output appended to the play's log. With `keep` it sits the play's wait out first. */
function spawnRun(f: Factory, ref: PlayRef, keep = false): { child: ReturnType<typeof spawn>; log: string } {
  const log = logPath(f, ref);
  return { child: startGw(f, ["run", refString(ref)], log, ref, keep ? { [KEEP_WAITING]: "1" } : {}), log };
}

/** Set for the `gw run <play>` that a gw leaves behind to sit a wait out (leaveWaiting). */
export const KEEP_WAITING = "GW_KEEP_WAITING";

/**
 * A play that waits for something that passes with time, with no process sitting it out, gets one in the background, so it
 * goes on after this command ends. Not for a Clay login (`gw client login` starts the play), nor in Herdr, where the
 * play's own tab does it. True when one was started.
 */
export function leaveWaiting(f: Factory, ref: PlayRef): boolean {
  const alone = (play: PlayState): boolean => {
    const wait = pendingWait(play);
    return wait !== undefined && !(wait.kind === "login" && wait.source === "clay") && !heldByAnother(wait);
  };
  if (usingHerdr(f) || !alone(loadPlay(f, ref))) return false;
  try {
    // Started and put on record under the lease, so two gw that leave the same play waiting start one process.
    return withPlayLease(f, ref, () => {
      const play = loadPlay(f, ref);
      if (!alone(play)) return false;
      const { child } = spawnRun(f, ref, true);
      child.on("error", () => {});
      if (child.pid) holdWait(f, play, child.pid);
      return true;
    });
  } catch (e) {
    if (e instanceof PlayBusyError) return false; // it runs, or another gw is doing this
    throw e;
  }
}

/**
 * After a command's change: run the play on (here, detached, or in its Herdr tab) if it's now ready, and
 * report where it landed. `--no-run` and a play that isn't ready just report.
 */
export async function carryOn(
  f: Factory,
  io: Io,
  l: Omit<Landing, "play" | "detached">,
  opts: { noRun?: boolean; detach?: boolean; herdrOpen?: boolean; lines?: string[] },
): Promise<number> {
  let play = loadPlay(f, l.ref);
  const run = inspectRun(f, play);
  const say = (lines: string[] = []) => {
    if (!io.json) for (const x of lines) io.print(x);
  };
  say(opts.lines);
  const runnable = goesOn(f, play) || (play.status === "running" && run.state === "stale");
  if (!opts.noRun && play.status === "running" && run.state === "live" && l.command === "run") throw new PlayBusyError(l.ref, run.lease!);
  // A damaged play isn't started: its stage would stop at its first Clay call, with an attempt spent.
  if (opts.noRun || !runnable || playDamage(f, play)) return emit(io, landing(f, { ...l, play }));
  if (usingHerdr(f)) {
    if (opts.herdrOpen) {
      const { herdrFor } = await import("../herdr/layout.ts");
      if (!herdrFor(f).available()) say(["Herdr isn't running. Open Herdr and the play appears in its own tab, ready to go (or run `gw run` once it's up)."]);
      else openPlay(f, play);
    }
    return emit(io, landing(f, { ...l, play: loadPlay(f, l.ref) }));
  }
  if (opts.detach) {
    const d = await detachRun(f, l.ref);
    return emit(io, landing(f, { ...l, play: d.play, detached: d.started ? { pid: d.pid, log: d.log } : undefined, extra: { ...l.extra, ...(d.started ? {} : { log: d.log }) } }));
  }
  play = await runHere(f, l.ref);
  leaveWaiting(f, l.ref);
  return emit(io, landing(f, { ...l, play }));
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** A ready play with nothing running it for this long is reported, not waited on forever. */
export const IDLE_MS = 10_000;

/** IDLE_MS, or GW_WAIT_IDLE_MS when it is a whole number of milliseconds (tests set it so they don't wait 10 s). */
export function idleMs(env: Record<string, string | undefined> = process.env): number {
  const v = env.GW_WAIT_IDLE_MS;
  return v !== undefined && /^\d+$/.test(v) ? Number(v) : IDLE_MS;
}

/**
 * `gw wait`: poll until the play stops moving (not ready or running, or its run went stale), a ready play
 * sits with nothing running it for `idle` ms (IDLE_MS; exit 3 when its last attempt was interrupted, else 0), or the
 * timeout passes (exit 124).
 */
export async function waitFor(f: Factory, io: Io, ref: PlayRef, timeoutSec: number, pollMs = 2_000, idle = idleMs()): Promise<number> {
  const t0 = Date.now();
  const startIso = new Date(t0).toISOString();
  let idleSince: number | null = null;
  for (;;) {
    const play = loadPlay(f, ref);
    const run = inspectRun(f, play);
    if (play.status === "running" && run.state === "idle") continue; // it ended as this looked: read where it landed
    const now = Date.now();
    // A wait someone sits out moves by itself, so gw wait stays with it.
    const waits = pendingWait(play);
    if (play.status === "ready" && run.state !== "live" && !(waits && (waiterAlive(waits, now) || usingHerdr(f)))) {
      idleSince ??= now;
      if (now - idleSince >= idle) {
        const interrupted = !waits && play.attempts.at(-1)?.outcome === "interrupted";
        const idle = landing(f, { command: "wait", ref, play, t0: startIso, extra: { idle: true, ...(interrupted ? { interrupted } : {}), waited: Math.round((now - t0) / 1000) } });
        return emit(io, interrupted ? { ...idle, code: 3 } : idle);
      }
    } else idleSince = null;
    const moving = (goesOn(f, play) || play.status === "running") && run.state === "live";
    if (!moving && play.status !== "ready") return emit(io, landing(f, { command: "wait", ref, play, t0: startIso, extra: { waited: Math.round((now - t0) / 1000) } }));
    if (now - t0 >= timeoutSec * 1000) return emit(io, timedOut(f, play, run, now - t0));
    // Wake no later than the timeout, or the moment an idle play has been idle long enough.
    await Bun.sleep(Math.max(50, Math.min(pollMs, timeoutSec * 1000 - (now - t0), idleSince === null ? Infinity : idle - (now - idleSince))));
  }
}

function timedOut(f: Factory, state: PlayState, run: ReturnType<typeof inspectRun>, waitedMs: number): Result {
  const play = playNow(f, state);
  const ref = refString(play);
  const open = openAttempt(play);
  const last = readEvents(f, play).at(-1);
  const elapsed = open ? duration(Date.now() - Date.parse(open.startedAt)) : duration(waitedMs);
  const doing = play.status === "running" ? `still running ${stageDef(play.stage).title} (attempt ${open?.attempt ?? "?"}, ${elapsed}` : pendingWait(play) ? `${play.statusMessage} (${elapsed}` : `still ${play.status} at ${stageDef(play.stage).title} (${elapsed}`;
  const message = `${doing}; last event ${last ? `${last.ts} ${last.type}` : "none"})`;
  const next: Next = { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: "the run is still going; wait again" };
  return {
    code: 124,
    text: [message, renderNext(next)],
    json: {
      command: "wait",
      ref,
      ok: false,
      error: { code: "timeout", message },
      to: { stage: play.stage, status: play.status, message: play.statusMessage ?? null },
      run: runJson(play, run),
      lastEvent: last ? { ts: last.ts, type: last.type } : null,
      waited: Math.round(waitedMs / 1000),
      next,
    },
  };
}
