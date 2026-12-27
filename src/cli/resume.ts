/**
 * `gw resume`: after a reboot, a kill or a closed terminal, goes on with every play whose run died, and says what it
 * left and why (ORCHID-770). Which plays those are is src/core/resume.ts's; running one is the same as `gw run <play>`,
 * lease included, so a second `gw resume` finds nothing to do and two at once never run a play twice. Like `gw run`
 * without a play it runs one at a time, in the background too, however many died.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, FactoryError } from "../core/factory.ts";
import { nowIso } from "../core/fsutil.ts";
import { playDamage } from "../core/inbox.ts";
import { inspectRun, knownPid, PlayBusyError } from "../core/lease.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, refString } from "../core/play.ts";
import { refuseInStage } from "../core/questions.ts";
import { type ResumeItem, survey } from "../core/resume.ts";
import { pendingWait, stillInTurn, waiterAlive } from "../core/wait-out.ts";
import { openPlay, usingHerdr } from "../herdr/commands.ts";
import { type Io, landing, leaveWaiting, type Result, runHere, startGw } from "./drive.ts";

export async function resumeCommand(f: Factory, io: Io, detach: boolean): Promise<number> {
  refuseInStage("Resuming plays");
  const { items, damaged } = survey(f);
  const dead = items.filter((x) => x.resume);
  const left = items.filter((x) => !x.resume);
  const say = (line: string) => {
    if (!io.json) io.print(line);
  };
  const where = (x: ResumeItem) => `${refString(x.play)} (${stageDef(x.play.stage, x.play.deliverable).title})`;
  if (!dead.length) say("No run died, so nothing was resumed.");
  const resumed: Record<string, unknown>[] = [];
  // A play gw can't read may be one whose run died: that is never a clean finish.
  let code = damaged.length ? 1 : 0;
  let background: { pid: number | null; log: string } | undefined;
  if (detach && dead.length && !usingHerdr(f)) {
    background = await inBackground(f);
    dead.forEach((x, i) => {
      say(`${i ? "queued" : playDamage(f, x.play) ? "looking at" : "resuming"} ${where(x)}: ${x.why}${i ? "; it stays as it is until the ones before it have run" : ""}`);
      resumed.push({ command: "resume", ref: refString(x.play), ok: true, queued: i > 0, why: x.why });
    });
    say(`one at a time in the background${background.pid ? ` (pid ${background.pid})` : ""}; follow it in ${background.log}`);
  } else {
    for (const x of dead) {
      const damage = playDamage(f, x.play);
      say(damage ? `not resumed ${where(x)}: it can't be read (${damage.problem})` : `resuming ${where(x)}: ${x.why}`);
      try {
        const r = await goOn(f, x);
        if (!io.json) for (const l of r.text) io.print(l);
        resumed.push({ ...r.json, why: x.why });
        code = worst(code, r.code);
      } catch (e) {
        if (e instanceof PlayBusyError) {
          // Another gw took it since the list was made: it runs, which is all this command wants.
          left.push({ ...x, resume: false, why: e.message });
          continue;
        }
        // One play that can't start never keeps the others down.
        const message = e instanceof Error ? e.message : String(e);
        console.error(`gw: ${refString(x.play)}: ${message}`);
        resumed.push({ command: "resume", ref: refString(x.play), ok: false, why: x.why, error: { message } });
        code = 1;
      }
    }
  }
  // The others didn't sit out the wait of one that has to: that is left to the background, as in `gw run`.
  for (const x of dead) leaveWaiting(f, x.play);
  for (const x of left) waitedOut(f, x);
  for (const x of left) say(`left ${where(x)}: ${x.why}`);
  for (const x of damaged) say(`damaged ${refString(x.ref)}: ${x.why}`);
  if (io.json) {
    io.emit({
      command: "resume", resumed,
      left: left.map((x) => ({ ref: refString(x.play), stage: x.play.stage, status: x.play.status, why: x.why })),
      damaged: damaged.map((x) => ({ ref: refString(x.ref), why: x.why })),
      ...(background ? { background } : {}),
    });
  }
  return code;
}

/**
 * A play that waits by itself goes on only while a process sits its wait out. When that one is gone (a reboot, a kill), a
 * new one takes over, as after `gw run`; when none could be started, the line says what to run.
 */
function waitedOut(f: Factory, x: ResumeItem): void {
  const alone = (play = loadPlay(f, x.play)) => {
    const w = pendingWait(play);
    return w !== undefined && w.kind !== "login" && !waiterAlive(w) && !usingHerdr(f) && inspectRun(f, play).state !== "live";
  };
  if (playDamage(f, x.play) || !alone()) return;
  let problem = "";
  try {
    if (leaveWaiting(f, x.play)) x.why = `${x.why.replace(/\.$/, "")}. The process that sat the wait out was gone, so another one does now`;
  } catch (e) {
    problem = ` (${e instanceof Error ? e.message : String(e)})`;
  }
  if (alone()) x.why = `${(x.play.statusMessage ?? "it waits").replace(/\.$/, "")}. No process sits that wait out, and none could be started${problem}. Once it is over: gw run ${refString(x.play)}`;
}

async function goOn(f: Factory, x: ResumeItem): Promise<Result> {
  const l = { command: "resume", ref: x.play, from: { stage: x.play.stage, status: x.play.status }, t0: nowIso() };
  // As in carryOn: a damaged play isn't started, or it would stop at its first Clay call with an attempt spent.
  if (playDamage(f, x.play)) return landing(f, { ...l, play: x.play });
  // Under Herdr the play's viewer pane recovers the dead run and drives it.
  if (usingHerdr(f)) openPlay(f, x.play);
  return landing(f, { ...l, play: usingHerdr(f) ? loadPlay(f, x.play) : await runHere(f, x.play, { onWait: "return", mayGoOn: stillInTurn(f, x.play) }) });
}

/** One `gw resume` in the background: it takes the plays one after another, as this one would. */
async function inBackground(f: Factory): Promise<{ pid: number | null; log: string }> {
  const log = join(f.root, ".greenware", "logs", "resume.log");
  const child = startGw(f, ["resume"], log);
  // A short run can be over already, with the exit code of a play that needs a fix: what it said tells whether it started.
  const began = () => /\n(?:resuming|not resumed) /.test(readFileSync(log, "utf8").split("\n== ").at(-1)!);
  const failed = await new Promise<string | null>((done) => {
    child.on("error", (e) => done(e.message));
    child.on("exit", (code, signal) => done(code === 0 || began() ? null : `it exited ${code ?? signal}`));
    setTimeout(() => done(null), 1_000);
  });
  if (failed) throw new FactoryError(`the background gw resume didn't start (${failed}); see ${log}`);
  return { pid: knownPid(child.pid), log };
}

/** A failure, then a play that needs a fix, then fine, as in `gw run`. */
const worst = (a: number, b: number) => (a === 1 || b === 1 ? 1 : Math.max(a, b));
