import type { Factory } from "../core/factory.ts";
import { UsageError } from "./args.ts";
import { alsoName, type AlsoStarts, pausePlay, type PauseResult, previewResume, resumePlay, type ResumePreview, type ResumeResult, startName } from "../core/pause.ts";
import type { PlayRef } from "../core/play.ts";
import type { Asker } from "../herdr/interactive.ts";
import { rememberYes } from "../core/live-lists.ts";
import { cyan, dim, green, nextLine, red, termWidth, wrap, yellow } from "./format.ts";
import { yesOr } from "./yes.ts";

/** `gw pause` and `gw resume` at the terminal: what stopped, what didn't, what still runs, and the way back. */

interface Out {
  json: boolean;
  print: (line: string) => void;
  emit: (obj: unknown) => void;
}

const bullet = (text: string, width: number, tone: (s: string) => string = (s) => s) => wrap(text, width - 4).map((l, i) => tone(`${i ? "    " : "  - "}${l}`));

export function pauseLines(r: PauseResult, width: number): string[] {
  const out: string[] = [];
  const all = [...r.stopped, ...r.already];
  const shows = `Clay shows ${all.length === 1 ? `the one thing that starts "${r.name}"` : `all ${all.length} things that start "${r.name}"`} as stopped.`;
  if (r.gone) {
    out.push(`${r.gone}.`);
  } else if (r.proven) {
    out.push(r.stopped.length ? `${green("✓")} Paused ${r.ref}. ${shows}`
      : all.length ? `${green("✓")} ${r.ref} is already paused. ${shows}`
      : `${green("✓")} Nothing starts ${r.ref} by itself: "${r.name}" has no live trigger, and no live workflow calls it.`);
  } else {
    out.push(red(`✗ ${r.ref} is not proven stopped.`));
  }
  if (r.stopped.length) out.push("", "Stopped now:", ...r.stopped.flatMap((x) => bullet(startName(x), width)));
  const before = r.already.filter((x) => !r.stopped.some((y) => y.id === x.id));
  if (before.length) out.push("", "Paused already:", ...before.flatMap((x) => bullet(`${startName(x)}${x.ours ? "" : dim(" (not by gw pause, so gw resume leaves it)")}`, width)));
  if (r.problems.length) out.push("", "Could still start it:", ...r.problems.flatMap((x) => bullet(x, width, red)));
  if (r.still.length) out.push("", "Still running, and how to stop it:", ...r.still.flatMap((x) => [...bullet(`${x.what}.`, width, yellow), ...wrap(x.stop, width - 4).map((l) => `    ${l}`)]));
  if (r.setAside) out.push("", ...wrap(`${r.setAside}.`, width).map(yellow));
  if (r.unused.length) out.push("", ...wrap(`${r.unused.join(", ")} doesn't start ${r.ref}, so nothing was done to ${r.unused.length === 1 ? "it" : "them"}.`, width));
  if (all.length) out.push("", ...wrap("A person can still run it by hand in Clay.", width).map(dim));
  if (r.alsoCommand) out.push(nextLine(r.alsoCommand, "also stops what is named above"));
  else if (!r.proven) out.push(nextLine(`gw pause ${r.ref}`, "once that is fixed"));
  else if (all.some((x) => x.ours) || r.stopped.length) out.push(nextLine(`gw resume ${r.ref}`, "when it should run again"));
  return out;
}

/** One thing that starts the play and isn't its own: what it is, what stops with it, and the question. */
export function alsoLines(x: AlsoStarts, width: number): string[] {
  return ["", ...wrap(`${alsoName(x)}, can still start this one.`, width).map(yellow), ...x.starts.flatMap((y) => bullet(`would pause: ${startName(y)}`, width)), ...wrap(x.stops, width - 2).map((l) => `  ${l}`)];
}

/** `ask`: a person is at the terminal, so each thing that isn't the play's own is put to them. Without it (cron, a script, --json) each is left running and named. */
export async function pauseCommand(f: Factory, io: Out, ref: PlayRef, opts: { also?: readonly string[]; workflow?: string; ask?: () => Asker } = {}): Promise<number> {
  const { ask } = opts;
  const r = await pausePlay(f, ref, {
    also: opts.also,
    workflow: opts.workflow,
    ...(io.json ? {} : { say: (line: string) => io.print(dim(line)) }),
    ...(ask && !io.json ? { ask: async (x: AlsoStarts) => {
      for (const l of alsoLines(x, termWidth())) io.print(l);
      const asker = ask();
      try {
        return yesOr(await asker.question(`Pause ${x.kind === "schedule" ? "this schedule" : "this whole workflow"} too? [y/N] › `), false);
      } finally {
        asker.close();
      }
    } } : {}),
  });
  if (io.json) io.emit({ command: "pause", ...r });
  else for (const l of pauseLines(r, termWidth())) io.print(l);
  return r.proven ? 0 : 1;
}

export function previewLines(p: ResumePreview, width: number): string[] {
  const by = `${p.ref} was paused ${p.record.pausedAt.slice(0, 16).replace("T", " ")} UTC by ${p.record.by}.`;
  const out = [by];
  if (p.changes.length) out.push("", yellow("Changed since:"), ...p.changes.flatMap((x) => bullet(x, width, yellow)));
  else out.push("Nothing in the workflow changed since.");
  if (p.starts.length) out.push("", p.blocked.length ? "Stays stopped until that is fixed:" : "Would start:", ...p.starts.flatMap((x) => bullet([startName(x), ...p.unsure.flatMap((y) => (y.start.id === x.id ? [y.why] : []))].join(": "), width)));
  if (p.left.length) out.push("", "Won't start:", ...p.left.flatMap((x) => bullet(`${startName(x.start)}: ${x.why}`, width)));
  if (p.unchecked.length) out.push("", yellow("Opt-out lists not checked:"), ...p.unchecked.flatMap((x) => bullet(x, width, yellow)), ...(p.risk ? wrap(p.risk, width) : []));
  if (p.settled.length) out.push("", "Opt-out lists a person checked before, with nothing changed since:", ...p.settled.flatMap((x) => bullet(x, width)));
  if (p.stays.length) out.push("", "Stays stopped:", ...p.stays.flatMap((x) => bullet(x, width)));
  return out;
}

/** Why nothing may start, and the command that puts each right. */
export function blockedLines(p: ResumePreview, width: number): string[] {
  return ["", red(`✗ Nothing was started: ${p.ref} can't be resumed yet.`), ...p.blocked.flatMap((x) => [...bullet(`${x.ref}: ${x.why}.`, width, red), ...(x.next ? [`    ${dim("fix it:")} ${cyan(x.next)}`] : [])])];
}

function resumedLines(r: ResumeResult, width: number): string[] {
  const out = r.problems.length ? [red(`✗ ${r.ref} is only partly running again.`)] : [r.started.length ? `${green("✓")} Resumed ${r.ref}, so it is sending again. Clay shows ${r.started.length === 1 ? "what starts it" : `all ${r.started.length} things that start it`} live again.` : `Nothing was started: ${r.ref} has nothing left that gw pause stopped.`];
  if (r.problems.length) out.push(...r.problems.flatMap((x) => bullet(x, width, red)), nextLine(`gw resume ${r.ref}`));
  return out;
}

export async function resumeCommand(f: Factory, io: Out, ref: PlayRef, opts: { yes: boolean; tty: boolean; ask: () => Asker }): Promise<number> {
  const name = `${ref.client}/${ref.id}`;
  if (opts.yes && !opts.tty) throw new UsageError(`--yes needs a terminal: a person starts a live workflow again, and an agent never does. Ask the user to run this in their own terminal and answer its prompt:\n  gw resume ${name}`);
  const p = await previewResume(f, ref);
  const width = termWidth();
  if (!io.json) for (const l of previewLines(p, width)) io.print(l);
  if (p.blocked.length) {
    // No override, --yes included: starting it could contact somebody who opted out.
    if (io.json) io.emit({ command: "resume", ref: p.ref, started: [], starts: p.starts, unsure: p.unsure, left: p.left, changes: p.changes, blocked: p.blocked, unchecked: p.unchecked, stays: p.stays, needsPerson: true });
    else for (const l of blockedLines(p, width)) io.print(l);
    return 1;
  }
  // --yes was given before anyone saw what couldn't be checked or known, so it doesn't answer for that.
  let ok = !p.starts.length || (opts.yes && !p.unchecked.length && !p.unsure.length);
  if (!ok && opts.tty && !io.json) {
    const asker = opts.ask();
    try {
      ok = yesOr(await asker.question(`\n${p.unchecked.length ? "Did you check those opt-out lists yourself, and " : ""}${p.unchecked.length ? "start" : "Start"} ${p.starts.length === 1 ? "it" : `these ${p.starts.length}`} again? [y/N] › `), false);
    } finally {
      asker.close();
    }
  }
  if (!ok) {
    if (io.json) io.emit({ command: "resume", ref: p.ref, started: [], starts: p.starts, unsure: p.unsure, left: p.left, changes: p.changes, blocked: p.blocked, unchecked: p.unchecked, stays: p.stays, needsPerson: true });
    else if (opts.tty) io.print("Nothing was started.");
    else for (const l of ["", red("Nothing was started: a person says yes to this at a terminal."), ...wrap("Ask the user to run it in their own terminal and answer its prompt (don't pass --yes):", width), `  gw resume ${name}`]) io.print(l);
    return 1;
  }
  const r = await resumePlay(f, ref, p);
  // The same version on the same lists isn't asked about at the next start. Kept only now: resumePlay looks again, and must see what was shown.
  rememberYes(f, ref.client, p.asks);
  if (io.json) io.emit({ command: "resume", ...r });
  else for (const l of ["", ...resumedLines(r, width)]) io.print(l);
  return r.problems.length ? 1 : 0;
}

/** After an opt-out list is saved: offer to pause the live plays that still send to people on it. Enter, or no answer, pauses none. */
export async function pauseThese(refs: readonly PlayRef[], ask: () => Asker, pause: (ref: PlayRef) => Promise<number>): Promise<number> {
  const asker = ask();
  let yes: boolean;
  try {
    yes = yesOr(await asker.question(`\nPause ${refs.length === 1 ? "it" : `the ${refs.length} that send`} now, until updated? [y/N] › `), false);
  } finally {
    asker.close();
  }
  if (!yes) {
    console.log("Not paused. To stop one later:");
    for (const r of refs) console.log(`  gw pause ${r.client}/${r.id}`);
    return 0;
  }
  let code = 0;
  for (const r of refs) {
    try {
      code = Math.max(code, await pause(r));
    } catch (e) {
      // One that can't be paused must not leave the next one sending.
      console.log(red(`✗ ${r.client}/${r.id} was not paused: ${(e as Error).message}`));
      code = 1;
    }
  }
  return code;
}
