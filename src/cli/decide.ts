/**
 * Human output for the deciding commands (answer, approve, reject, accept, reopen, retry, stop), per
 * src/cli/OUTPUT-STYLE.md: one `✓` line saying what was recorded, one line saying where the play is now,
 * then `next:` with the command most people want. `--json` never comes through here.
 */
import type { Factory } from "../core/factory.ts";
import { FactoryError } from "../core/factory.ts";
import { resultsLine } from "../core/gate-b-ways.ts";
import { playDamage } from "../core/inbox.ts";
import type { RunInspection } from "../core/lease.ts";
import { type Next, nextStep, showFirst } from "../core/next.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, type PlayRef, refString } from "../core/play.ts";
import { refusalPrinted } from "../core/printed.ts";
import type { PlayState } from "../core/schemas.ts";
import { ListChanged } from "../core/setup.ts";
import { isSampleLine } from "../core/test-sample.ts";
import { flagWords, GO_ON, type TypedFlag } from "../core/typed-flags.ts";
import { commandOf } from "./args.ts";
import { docsFor } from "./docs-links.ts";
import type { Io } from "./drive.ts";
import { forReader } from "./next-words.ts";
import { printLine, wasRead } from "./raw-output.ts";
import { dim, green, headline, nextLine, red, termWidth, truncate, visibleLength, wrapCommand, wrapHanging, wrapReflow, yellow } from "./format.ts";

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

/**
 * The short reason for the status. A stop that needs a person (`manual`/`blocked`) gets the engine's own
 * reason, which carries the validation error or the refusal; the other statuses keep the short message.
 */
function reasonOf(play: PlayState, n: Next | undefined, max: number): string {
  if (play.status === "done") return n?.command ? "" : headline((n?.reason ?? "").replace(/^done; /, ""), max);
  const msg = (play.statusMessage ?? "")
    .split(" · ")[0]!
    .replace(/^Gate [AB]: /, "")
    .replace(/^Stopped by [^:]+: /, "")
    .replace(/ waiting for you\b/, "");
  const engine = n?.reason ? headline(forReader(n).reason, max) : "";
  if ((play.status === "manual" || play.status === "blocked") && engine) return engine;
  return msg ? headline(msg, max) : engine;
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
 * `next:` with the engine's reason, the step's exact command, and any alternatives it computed. Everything
 * that fits stays on one line (`next: <reason> → <command>`); a longer reason wraps and the command stays
 * whole on its own line, still pasteable. With no command (a finished play) it points at `gw show`.
 */
export function nextFor(play: PlayState, step: Next, width = termWidth()): string {
  const n = forReader(showFirst(step));
  if (!n.command) return nextLine(`gw show ${refString(play)}`);
  const alts = (n.alternatives ?? []).filter((a) => a.command);
  const head = `${n.reason} → ${n.command}`;
  const out: string[] = [];
  if (!alts.length && visibleLength(`next: ${head}`) <= width) return nextLine(head);
  if (visibleLength(`next: ${head}`) <= width) out.push(nextLine(head));
  else {
    // The reason wraps under `next:`; the command is never cut, and breaks before a flag so it still pastes.
    const reason: string[] = [];
    let line = "";
    for (const word of n.reason.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)) {
      if (line && line.length + 1 + word.length > width - 6) {
        reason.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) reason.push(line);
    out.push(`${dim("next:")} ${reason[0] ?? ""}`.trimEnd());
    out.push(...reason.slice(1).map((l) => `      ${l}`));
    const command = wrapCommand(n.command, width - 6, "      ");
    out.push(`  → ${command[0]}`);
    out.push(...command.slice(1));
  }
  for (const alt of alts) {
    const lines = wrapCommand(alt.command!, width - 6, "    ");
    out.push(`  or ${lines[0]}`);
    out.push(...lines.slice(1));
    // The reason gets its own wrapped line(s) rather than a cut fragment after a long command.
    if (alt.reason) for (const l of wrapHanging(`(${alt.reason})`, width - 6, "     ")) out.push(`     ${l}`);
  }
  return out.join("\n");
}

/**
 * The rest of the engine's status message after its first clause (requirements, gold data still missing, a
 * credit warning), dimmed and wrapped so nothing a person decides on is hidden; warnings are red.
 * Past `max` parts the rest is counted, except a part that names a flag: the decision needs it, so it is
 * always here, and before how much was tested (ORCHID-799). A part that says something failed or was refused is always here
 * too, and so are the sample's lines, which take no other's place.
 * The full text stays in `gw show`.
 */
export function detailLines(play: PlayState, width = termWidth(), max = 5): string[] {
  const parts: string[] = [];
  // " · " also separates counts inside one part ("2 verified · 1 inferred"): a bare count continues the part before.
  for (const piece of (play.statusMessage ?? "").split(" · ").slice(1)) {
    if (/^\d+ \w+$/.test(piece) && parts.length) parts[parts.length - 1] += ` · ${piece}`;
    else parts.push(piece);
  }
  // What failed, was refused or isn't so is never one of "3 more". gw writes these lines itself, in English.
  const wrong = (x: string) => /\b(?:fail|refus)|\b(?:stopped|unverified|unreadable|not|no)\b|n['’]t\b/i.test(x);
  // Wrapped, not cut: these can carry the exact flag or file the decision needs.
  const flag = (x: string) => /(^|\s)--[a-z]/.test(x);
  const sample = parts.findIndex(isSampleLine);
  const needed = sample < 0 ? [] : parts.slice(sample).filter((x) => flag(x) && !isSampleLine(x));
  const ordered = sample < 0 ? parts : [...parts.slice(0, sample), ...needed, ...parts.slice(sample).filter((x) => !needed.includes(x))];
  const first = new Set(ordered.filter((x) => !isSampleLine(x)).slice(0, max));
  const kept = ordered.filter((x) => first.has(x) || flag(x) || isSampleLine(x) || wrong(x));
  const lines = kept.flatMap((x) => wrapReflow(`  · ${x}`, width, 2).map((l) => (/^warning\b/i.test(x) ? red(l) : dim(l))));
  if (parts.length > kept.length) lines.push(dim(`  · ${parts.length - kept.length} more: gw show ${refString(play)}`));
  return lines;
}

/** The lines after the `✓` line: where the play is now, any secondary detail (dimmed), and `next:`. */
export function landedText(play: PlayState, n: Next, opts: { detached?: { pid: number | null; log: string }; width?: number } = {}): string[] {
  const width = opts.width ?? termWidth();
  if (opts.detached) {
    return [`${refString(play)} is running in the background${opts.detached.pid ? ` ${dim(`(pid ${opts.detached.pid})`)}` : ""}`, dim(truncate(`log: ${opts.detached.log}`, width)), nextLine(`gw wait ${refString(play)}`)];
  }
  if (play.stage === "gate_b" && play.status === "gate") {
    // What was confirmed on real records is never cut to the width, and neither is why nothing was (ORCHID-782).
    const first = (play.statusMessage ?? "").split(" · ")[0]!.replace(/^Gate B: /, "");
    return [...wrapReflow(`${refString(play)} is ${statusPhrase(play)}${first ? `: ${first}` : ""}`, width).map(yellow), ...detailLines(play, width, 8), nextFor(play, n, width)];
  }
  // A finished play's reason names the file to read, so it is never cut.
  const where = play.status === "done" && !n.command ? wrapReflow(`${refString(play)} is ${statusPhrase(play)}: ${n.reason.replace(/^done; /, "")}`, width).map(green) : [whereLine(play, n, width)];
  const results = play.status === "done" ? (n.results ?? []).map((c) => resultsLine(c, true)) : [];
  return [...where, ...detailLines(play, width), ...results, nextFor(play, n, width)];
}

/** A step's command with how the refused one was to go on (`--no-run`), where it takes that: pasted, it holds back the same. */
function goingOn(command: string, typed: readonly TypedFlag[]): string {
  const last = command.split(" && ").at(-1)!;
  const takes = last.startsWith("gw ") ? commandOf(last.slice(3).split(" "))?.spec.boolean : undefined;
  return `${command}${flagWords(typed.filter(([name]) => (GO_ON as readonly string[]).includes(name) && takes?.includes(name)))}`;
}

/**
 * A refusal from the engine, for a person: the one `gw:` line on stderr (unchanged, so scripts and `--json`
 * see what they always did) and `next:` on stdout, from where the play actually is, going on as `typed` says. Anything else is rethrown.
 */
export function refused(f: Factory, io: Io, ref: PlayRef, e: unknown, typed: readonly TypedFlag[] = [], run?: RunInspection): number {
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
    // Nothing else can be offered on a damaged play, and its refusal can say so itself.
    if (playDamage(f, play)) next = e.message.endsWith("next: gw doctor") ? "" : nextLine("gw doctor");
    else {
      const step = nextStep(f, play, run);
      const kept = <T extends { command: string | null }>(x: T): T => (x.command ? { ...x, command: goingOn(x.command, typed) } : x);
      const n = { ...kept(step), ...(step.alternatives ? { alternatives: step.alternatives.map(kept) } : {}) };
      // The approval that was refused, with what it needs added, rather than one that would be refused the same way.
      next = nextFor(play, e instanceof ListChanged && e.command ? { ...n, command: e.command } : n);
    }
  } catch {
    next = nextLine(`gw show ${refString(play)}`);
  }
  printLine(2, `gw: ${e.message}`);
  if (!io.json) console.error(`docs: ${docsFor(e.message)}`);
  if (next) io.print(next);
  if (wasRead(2)) refusalPrinted(e);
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
