import { BUILD_BLOCKED } from "./blocked-build.ts";
import type { Factory } from "./factory.ts";
import { type Ledger, readLedger } from "./ledger.ts";
import { ledgerUntil } from "./ledger-mark.ts";
import type { Next } from "./next.ts";
import { refString } from "./play.ts";
import type { Outcome, PlayState } from "./schemas.ts";
import { loadSetup, OWED_STOP, publishStop } from "./setup.ts";
import { NOT_YET } from "./way-on.ts";

/**
 * A stop that a person's `gw retry` or `gw reopen` ends in again (ORCHID-744). Both clear the stage's failed attempts, so
 * the play remembers, for each stage, what it had stopped on when it was started again. When the next stop there is the
 * same one, the next step says so and leads with something else. Nothing is refused: the same command is still offered.
 * A stage the play moves on from is forgotten (moveOn), and so is a failed check once an attempt of its stage succeeds
 * (attemptEnded), so only stops with no success in between count as the same.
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

/** An attempt whose output passed its checks. Clarify's may leave questions open. */
const PASSED: ReadonlySet<Outcome | undefined> = new Set(["success", "needs_clarification"]);

/**
 * An attempt of this stage ended: when it passed its checks, a stop on a failed one is settled, also where what the stage
 * found then sends the play back to Build. A stop after that (a spent loop budget, gw's own error) stays: it can come back the same way.
 */
export function attemptEnded(play: PlayState, outcome: Outcome): Pick<PlayState, "startedAgain"> {
  return { startedAgain: PASSED.has(outcome) ? play.startedAgain?.filter((x) => x.stage !== play.stage || x.passed) : play.startedAgain };
}

/** The play's stops with the one it is started again from: `before` is the play as it stood then. */
export function startedAgain(before: PlayState, by: StartedBy): Pick<PlayState, "startedAgain"> {
  const key = stopKey(before);
  if (!key) return { startedAgain: before.startedAgain };
  const again = before.startedAgain?.find((x) => x.stage === before.stage && x.key === key);
  const others = (before.startedAgain ?? []).filter((x) => x.stage !== before.stage);
  const attempt = before.attempts.at(-1);
  const passed = attempt?.stage === before.stage && PASSED.has(attempt.outcome);
  return { startedAgain: [...others, { stage: before.stage, key, times: again ? again.times + 1 : 1, ...(passed ? { passed } : {}), ...(by === "gw reopen" || again?.reopened ? { reopened: true } : {}) }] };
}

/** Whether a person has recorded that this call did not happen. */
const didNotHappen = ({ calls, resolved }: Ledger, id: string): boolean => [...calls, ...resolved].some((c) => c.callId === id && c.resolution?.outcome === "did-not-happen");

/**
 * Whether what the stop asks the person for is on record by now: their to-do done, or that a call Clay never answered did
 * not happen. gw doesn't stop on either once it is, so the next try is not the last one again. A call that was on record
 * before the work that stopped began is no news: only an agent's own words name such a one. That goes by its place in the
 * ledger, not by its time: the person may record it on a machine with another clock.
 */
function onRecord(f: Factory, play: PlayState): boolean {
  const said = play.statusMessage ?? "";
  // Build stops on a to-do, a connection or a login, never on a call, even when the to-do's words name one.
  if (said.startsWith(BUILD_BLOCKED)) return loadSetup(f, play)?.external.some((x) => x.status === "done" && said.startsWith(`${BUILD_BLOCKED}your to-do ${x.key}.`)) ?? false;
  // Publish waits for everything a person owes at once. A value on record may still have to be built in: that is another stop.
  if (play.stage === "publish" && OWED_STOP.test(said)) {
    const owed = publishStop(f, play);
    return !owed || (!owed.record && said.includes("only you can supply"));
  }
  const call = /gw client resolve-call \S+ (\S+)/.exec(said)?.[1];
  // gw asks for one only where it leaves the play blocked. In any other stop the words come from elsewhere, such as a step's name.
  if (play.status !== "blocked" || !call || !didNotHappen(readLedger(f, play.client), call)) return false;
  // Publish has no attempts. A stage that stopped before its agent started has none either: the last work was the stage before it.
  const began = (play.began?.stage === play.stage ? play.began : play.attempts.at(-1))?.ledger;
  const before = ledgerUntil(f, play.client, began);
  return !before || !didNotHappen(before, call);
}

/** How often in a row the play has stopped here the same way, and whether it was reopened in between; null the first time. */
export function sameStop(play: PlayState): { times: number; reopened: boolean } | null {
  const key = stopKey(play);
  const last = key ? play.startedAgain?.find((x) => x.stage === play.stage && x.key === key) : undefined;
  return last ? { times: last.times + 1, reopened: last.reopened ?? false } : null;
}

const COMMENT = / --comment (?:'[^']*'|"[^"<]*")/;
/** The files Gate A approved the plan by, or the plan itself, in an error of a check. */
const ABOUT_PLAN = /\b(?:plan\.md|prereqs\.json|golive\.md|the (?:approved )?plan)\b/;

/** Reopening a gate, in the person's words: the last way on, because it gives up an approval and what was built and tested on it. */
function reopening(play: PlayState, gate: "A" | "B"): Next {
  const ruled = play.accepted?.length || play.fixed?.some((x) => gate === "A" || !x.kept);
  const again = gate === "B" ? "Build" : play.deliverable === "workflow" ? "Plan, Build" : "Spec, Build";
  return {
    action: "reopen",
    command: `gw reopen ${refString(play)} --gate ${gate} --comment "<what to do differently this time>"`,
    needsHuman: true,
    reason: `This ends your Gate ${gate} approval: ${again} and the tests run again, and you approve again.${ruled ? " It also clears what you ruled with gw accept." : ""}`,
  };
}

/** Whether another plan could change this failed stage's outcome: at Build always, at Verify and Audit only when an error is about the plan. */
const planMayHelp = (play: PlayState): boolean =>
  play.stage === "build" || ((play.stage === "verify" || play.stage === "audit") && (play.attempts.at(-1)?.errors ?? []).some((e) => ABOUT_PLAN.test(e)));

/** The step of a play that stopped the same way again: it says so, and leads with the errors instead of the command that led back here. */
export function notAgain(f: Factory, play: PlayState, n: Next): Next {
  const same = n.command ? sameStop(play) : null;
  // A play that can't finish has no other way on, and what Clay doesn't show yet comes with time.
  if (!same || n.action === "stop" || (play.statusMessage ?? "").includes(NOT_YET) || onRecord(f, play)) return n;
  const ref = refString(play);
  // Which command started it isn't said: gw client login and gw todo recreate start a play again through gw retry's code.
  const said = `This play ended in the same stop as last time (${same.times} times now)`;
  const likely = "so the same again will most likely end here too";
  const logs = { action: "logs" as const, command: `gw logs ${ref} --errors`, needsHuman: true };
  const others = (n.alternatives ?? []).filter((a) => a.action !== "logs");
  const stop: Next[] = others.some((a) => a.action === "stop") ? [] : [{ action: "stop", command: `gw stop ${ref} --comment "<why>"`, needsHuman: true, reason: "to leave it here; gw retry resumes it" }];
  // A reopening with words gw wrote: the same words get the same plan. Where a retry is refused, the step has none to offer.
  // While nobody has tried a reopening at this stop, only retries, it stays the step.
  if (same.reopened && n.action === "reopen" && COMMENT.test(n.command!)) {
    const reopen = reopening(play, / --gate B\b/.test(n.command!) ? "B" : "A");
    const asBefore: Next = { ...reopen, command: n.command, reason: "the same, with the words gw wrote for it" };
    return { ...n, ...logs, reason: `${said}, ${likely}. ${n.reason}`, alternatives: [...others, reopen, asBefore, ...stop] };
  }
  // A stage whose output fails its checks: another run on the same inputs is what was just tried.
  if (n.command === `gw retry ${ref}` && play.status === "manual" && play.attempts.at(-1)?.outcome === "flawed") {
    const again: Next = { action: "retry", command: n.command, needsHuman: true, reason: "to try once more, best after a change in what the stage reads" };
    return { ...n, ...logs, reason: `${said}, ${likely}. ${n.reason}`, alternatives: [again, ...others, ...(planMayHelp(play) ? [reopening(play, "A")] : []), ...stop] };
  }
  // The stop names what it needs (a to-do, a login, a limit): that comes first, and its commands stay.
  return { ...n, needsHuman: true, reason: `${n.reason.replace(/\.$/, "")}. ${said}, ${likely} unless that is done first`, alternatives: [...(n.alternatives ?? []), ...stop] };
}
