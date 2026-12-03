/**
 * Human output for the deciding commands (answer, approve, reject, accept, reopen, retry, stop), per
 * src/cli/OUTPUT-STYLE.md: one `✓` line saying what was recorded, one line saying where the play is now,
 * then `next:` with the command most people want. `--json` never comes through here.
 */
import type { Factory } from "../core/factory.ts";
import { FactoryError } from "../core/factory.ts";
import type { RunInspection } from "../core/lease.ts";
import { type Next, nextStep } from "../core/next.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, type PlayRef, refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import type { Io } from "./drive.ts";
import { dim, green, headline, nextLine, red, termWidth, truncate, visibleLength, wrapReflow, yellow } from "./format.ts";

/** `✓ <what was recorded>`, cut to the width. */
export function done(what: string, width = termWidth()): string {
  return `${green("✓")} ${truncate(what, width - 2)}`;
}

/** `✓ Stopped acme/la-01 at Clarify. Nothing runs it until you retry.`, without the second sentence when it doesn't fit. */
export function stoppedLine(play: PlayState, width = termWidth()): string {
  const stopped = `Stopped ${refString(play)} at ${stageDef(play.stage, play.deliverable).title}`;
  const full = `${stopped}. Nothing runs it until you retry.`;
  return done(full.length + 2 <= width ? full : stopped, width);
}

/** The board's status words (OUTPUT-STYLE.md rule 7), for a sentence: "acme/la-01 is <this>". */
export function statusPhrase(play: Pick<PlayState, "stage" | "status" | "deliverable">): string {
  const title = stageDef(play.stage, play.deliverable).title;
  switch (play.status) {
    case "gate":
      return `at ${title}`;
    case "waiting_human":
      return `waiting on you in ${title}`;
    case "running":
      return `running ${title}`;
    case "ready":
      return `ready to run ${title}`;
    case "manual":
      return `manual (needs you) at ${title}`;
    case "blocked":
      return `blocked at ${title}`;
    case "stopped":
      return `stopped at ${title}`;
    default:
      return play.status;
  }
}

/** The short reason for the status: the first clause of the engine's message, without repeating the status words. */
function reasonOf(play: PlayState, n: Next | undefined, max: number): string {
  if (play.status === "done") return n?.command ? "" : headline((n?.reason ?? "").replace(/^done; /, ""), max);
  const msg = (play.statusMessage ?? "")
    .split(" · ")[0]!
    .replace(/^Gate [AB]: /, "")
    .replace(/^Stopped by [^:]+: /, "")
    .replace(/ waiting for you\b/, "");
  return msg ? headline(msg, max) : "";
}

/** "acme/la-01 is at Gate A: review spec, contract and plan, then approve or reject", fitted to the width. */
export function whereLine(play: PlayState, n?: Next, width = termWidth()): string {
  const head = `${refString(play)} is ${statusPhrase(play)}`;
  const room = width - head.length - 2;
  const why = room >= 12 ? reasonOf(play, n, room) : "";
  const line = truncate(why ? `${head}: ${why}` : head, width);
  if (play.status === "manual" || play.status === "blocked") return red(line);
  if (play.status === "gate" || play.status === "waiting_human") return yellow(line);
  return play.status === "done" ? green(line) : line;
}

/**
 * `next:` with the step's exact command: a command is never cut, so a very long one may wrap. With no command
 * (a finished play) it points at `gw show`. At a gate, a hint says where rejecting is described, when it fits.
 */
export function nextFor(play: PlayState, n: Next, width = termWidth()): string {
  if (!n.command) return nextLine(`gw show ${refString(play)}`);
  const hint = play.status === "gate" ? "or reject: see gw show" : undefined;
  return hint && visibleLength(`next: ${n.command}   # ${hint}`) <= width ? nextLine(n.command, hint) : nextLine(n.command);
}

/**
 * The rest of the engine's status message after its first clause (requirements, gold data still missing, a
 * credit warning), dimmed and wrapped so nothing a person decides on is hidden; warnings are red.
 * The full text stays in `gw show`.
 */
export function detailLines(play: PlayState, width = termWidth(), max = 5): string[] {
  const parts: string[] = [];
  // " · " also separates counts inside one part ("2 verified · 1 inferred"): a bare count continues the part before.
  for (const piece of (play.statusMessage ?? "").split(" · ").slice(1)) {
    if (/^\d+ \w+$/.test(piece) && parts.length) parts[parts.length - 1] += ` · ${piece}`;
    else parts.push(piece);
  }
  // Wrapped, not cut: these can carry the exact flag or file the decision needs.
  const lines = parts.slice(0, max).flatMap((x) => wrapReflow(`  · ${x}`, width, 2).map((l) => (/^warning\b/i.test(x) ? red(l) : dim(l))));
  if (parts.length > max) lines.push(dim(`  · ${parts.length - max} more: gw show ${refString(play)}`));
  return lines;
}

/** The lines after the `✓` line: where the play is now, any secondary detail (dimmed), and `next:`. */
export function landedText(play: PlayState, n: Next, opts: { detached?: { pid: number; log: string }; width?: number } = {}): string[] {
  const width = opts.width ?? termWidth();
  if (opts.detached) {
    return [`${refString(play)} is running in the background ${dim(`(pid ${opts.detached.pid})`)}`, dim(truncate(`log: ${opts.detached.log}`, width)), nextLine(`gw wait ${refString(play)}`)];
  }
  return [whereLine(play, n, width), ...detailLines(play, width), nextFor(play, n, width)];
}

/**
 * A refusal from the engine, for a person: the one `gw:` line on stderr (unchanged, so scripts and `--json`
 * see what they always did) and `next:` on stdout, from where the play actually is. Anything else is rethrown.
 */
export function refused(f: Factory, io: Io, ref: PlayRef, e: unknown, run?: RunInspection): number {
  if (io.json || !(e instanceof FactoryError) || (e as { code?: unknown }).code !== undefined) throw e;
  let play: PlayState;
  try {
    play = loadPlay(f, ref);
  } catch {
    throw e;
  }
  // The refusal is the answer; a next step that can't be worked out (the artifact the refusal names is unreadable) points at gw show.
  let next: string;
  try {
    next = nextFor(play, nextStep(f, play, run));
  } catch {
    next = nextLine(`gw show ${refString(play)}`);
  }
  console.error(`gw: ${e.message}`);
  io.print(next);
  return 1;
}

/**
 * What one `gw accept` recorded, finding by finding: accepted, sent to Build, Build-fixable (which go back with
 * any ruling), and the needs-a-human findings a --fix left unruled, which the stage stops on again.
 */
export function rulingLines(
  name: string,
  r: { accepted: string[]; sent: string[]; buildFixable: string[]; pending: string[] },
  width = termWidth(),
): string[] {
  const parts = [
    r.accepted.length ? `accepted ${r.accepted.join(", ")} as ${r.accepted.length === 1 ? "it is" : "they are"}` : "",
    r.sent.length ? `Build fixes ${r.sent.join(", ")}` : "",
    r.buildFixable.length ? `Build-fixable ${r.buildFixable.join(", ")} go${r.buildFixable.length === 1 ? "es" : ""} back to Build` : "",
  ].filter(Boolean);
  const head = parts.length ? `Recorded your ruling on ${name}: ${parts.join("; ")}` : `Accepted what stopped ${name}`;
  const out = [done(head, width)];
  if (r.pending.length) {
    out.push(yellow(`  Not ruled on: ${r.pending.join(", ")}. ${r.pending.length === 1 ? "It waits" : "They wait"} for your ruling: the stage stops on ${r.pending.length === 1 ? "it" : "them"} again after Build.`));
  }
  return out;
}
