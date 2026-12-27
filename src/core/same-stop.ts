import type { Next } from "./next.ts";
import { type PlayRef, refString } from "./play.ts";
import type { PlayState, StageId } from "./schemas.ts";

/**
 * A stop that a person's `gw retry` or `gw reopen` ends in again (ORCHID-744). Both clear the stage's failed attempts, so
 * the play remembers, for each stage, what it had stopped on when it was started again. When the next stop there is the
 * same one, the next step says so and leads with something else. Nothing is refused: the same command is still offered.
 */
export type StartedBy = "gw retry" | "gw reopen";

const TIME = /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?: ?UTC|Z)?/g;

/** What a play stopped on, as one hash: a failed stage's errors (its message also counts attempts), else what the stop says. */
function stopKey(play: PlayState): string | null {
  if (play.status !== "blocked" && play.status !== "manual") return null;
  const last = play.attempts.at(-1);
  const errors = last?.stage === play.stage && last.outcome === "flawed" ? [...last.errors].sort() : [];
  const said = (errors.length ? errors : [play.statusMessage ?? ""]).map((x) => x.replace(TIME, "<time>"));
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([play.status, ...said])).digest("hex");
}

/** The play's stops with the one it is started again from: `before` is the play as it stood then. */
export function startedAgain(before: PlayState, by: StartedBy): Pick<PlayState, "startedAgain"> {
  const key = stopKey(before);
  if (!key) return { startedAgain: before.startedAgain };
  const last = before.startedAgain?.find((x) => x.stage === before.stage);
  const others = (before.startedAgain ?? []).filter((x) => x.stage !== before.stage);
  return { startedAgain: [...others, { stage: before.stage, key, by, times: last?.key === key ? last.times + 1 : 1 }] };
}

/** How often in a row the play has stopped here the same way, and what started it last; null the first time. */
export function sameStop(play: PlayState): { by: StartedBy; times: number } | null {
  const key = stopKey(play);
  const last = key ? play.startedAgain?.find((x) => x.stage === play.stage && x.key === key) : undefined;
  return last ? { by: last.by, times: last.times + 1 } : null;
}

/** The stages a new plan can change the outcome of: Gate A is behind them, and nothing is published yet. */
const PLANNED: ReadonlySet<StageId> = new Set(["build", "verify", "audit"]);
const COMMENT = / --comment (?:'[^']*'|"[^"<]*")/;

const newWords = (ref: PlayRef, gate: string) => `gw reopen ${refString(ref)} --gate ${gate} --comment "<what to do differently this time>"`;

/** The step of a play that stopped the same way again: it says so, and leads with something other than the command that led back here. */
export function notAgain(play: PlayState, n: Next): Next {
  const same = n.command ? sameStop(play) : null;
  if (!same) return n;
  const ref = refString(play);
  const said = `${same.by} ended in the same stop as last time (${same.times} times now), so the same again will most likely end here too`;
  const stop = { action: "stop" as const, command: `gw stop ${ref} --comment "<why>"`, needsHuman: true, reason: "to leave it here; gw retry resumes it" };
  const others = (n.alternatives ?? []).filter((a) => a.action !== "logs");
  const logs = { action: "logs" as const, command: `gw logs ${ref} --errors`, needsHuman: false, reason: "every error so far" };
  // A reopening with words gw wrote: the same words get the same plan.
  if (n.action === "reopen" && COMMENT.test(n.command!)) {
    const gate = / --gate ([AB])\b/.exec(n.command!)?.[1] ?? "A";
    return { ...n, needsHuman: true, command: newWords(play, gate), reason: `${said}. Say in your own words what should be different. ${n.reason}`, alternatives: [logs, { action: "reopen", command: n.command, needsHuman: true, reason: "to try the same words again" }, ...others, stop] };
  }
  // A stage whose output fails its checks: another run on the same inputs is what was just tried.
  if (n.command === `gw retry ${ref}` && play.status === "manual" && play.attempts.at(-1)?.outcome === "flawed") {
    const again = { action: "retry" as const, command: n.command, needsHuman: true, reason: "to try once more anyway, best after a change in what the stage reads" };
    const planned = PLANNED.has(play.stage);
    return {
      ...n,
      ...(planned ? { action: "reopen" as const, command: newWords(play, "A") } : logs),
      needsHuman: true,
      reason: `${said}. ${planned ? "Reopen Gate A and say what the plan should do differently, or fix what the errors come from: " : ""}${n.reason}`,
      alternatives: [...(planned ? [logs] : []), again, ...others, stop],
    };
  }
  return { ...n, needsHuman: true, reason: `${said}, unless what it needs is done first. ${n.reason}`, alternatives: [...(n.alternatives ?? []), stop] };
}
