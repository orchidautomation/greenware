/**
 * `gw resume`: after a reboot, a kill or a closed terminal, goes on with every play whose run died, and says what it
 * left and why (ORCHID-770). Which plays those are is src/core/resume.ts's; running one is the same as `gw run <play>`,
 * lease included, so a second `gw resume` finds nothing to do and two at once never run a play twice.
 */
import { type Factory } from "../core/factory.ts";
import { nowIso } from "../core/fsutil.ts";
import { PlayBusyError } from "../core/lease.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, refString } from "../core/play.ts";
import { refuseInStage } from "../core/questions.ts";
import { deadRuns, type ResumeItem } from "../core/resume.ts";
import { openPlay, usingHerdr } from "../herdr/commands.ts";
import { detachRun, type Io, landing, type Result, runHere } from "./drive.ts";

export async function resumeCommand(f: Factory, io: Io, detach: boolean): Promise<number> {
  refuseInStage("Resuming plays");
  const items = deadRuns(f);
  const dead = items.filter((x) => x.resume);
  const left = items.filter((x) => !x.resume);
  const say = (line: string) => {
    if (!io.json) io.print(line);
  };
  const where = (x: ResumeItem) => `${refString(x.play)} (${stageDef(x.play.stage, x.play.deliverable).title})`;
  if (!dead.length) say("No run died, so nothing was resumed.");
  const resumed: Record<string, unknown>[] = [];
  let code = 0;
  for (const x of dead) {
    say(`resuming ${where(x)}: ${x.why}`);
    try {
      const r = await goOn(f, x, detach);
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
  for (const x of left) say(`left ${where(x)}: ${x.why}`);
  if (io.json) io.emit({ command: "resume", resumed, left: left.map((x) => ({ ref: refString(x.play), stage: x.play.stage, status: x.play.status, why: x.why })) });
  return code;
}

async function goOn(f: Factory, x: ResumeItem, detach: boolean): Promise<Result> {
  const l = { command: "resume", ref: x.play, from: { stage: x.play.stage, status: x.play.status }, t0: nowIso() };
  if (usingHerdr(f)) {
    // The play's viewer pane recovers the dead run and drives it.
    openPlay(f, x.play);
    return landing(f, { ...l, play: loadPlay(f, x.play) });
  }
  if (!detach) return landing(f, { ...l, play: await runHere(f, x.play) });
  const d = await detachRun(f, x.play);
  return landing(f, { ...l, play: d.play, detached: d.started ? { pid: d.pid, log: d.log } : undefined });
}

/** A failure, then a play that needs a fix, then fine, as in `gw run`. */
const worst = (a: number, b: number) => (a === 1 || b === 1 ? 1 : Math.max(a, b));
