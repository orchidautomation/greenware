import { creditLimit, creditsSpent, readMeter } from "./meter.ts";
import type { Factory } from "./factory.ts";
import { readLedger } from "./ledger.ts";
import { buildsFunction } from "./pipeline.ts";
import { refString } from "./play.ts";
import type { PlayState, StageAttempt } from "./schemas.ts";
import { lostByPlay, lostLines, spentRecordProblem } from "./spent-record.ts";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** `3 lines of clients/acme/ledger.jsonl can't be read (lines 4, 9 and 12)`, or null when every line reads. */
export function unreadLines(f: Factory, clientId: string): string | null {
  const { unread } = readLedger(f, clientId);
  if (!unread.length) return null;
  const shown = unread.slice(0, 5).join(", ");
  return `${count(unread.length, "line")} of clients/${clientId}/ledger.jsonl can't be read (line${unread.length === 1 ? "" : "s"} ${shown}${unread.length > 5 ? ", …" : ""})`;
}

/**
 * What the ledger has lost of this play, or null. By lines, not by the total: Clay corrects a cost downwards, and a
 * person can record that a call never happened, and neither is a loss.
 */
export function shortLedger(f: Factory, play: PlayState): string | null {
  const ref = refString(play);
  const file = `clients/${play.client}/ledger.jsonl`;
  const problem = spentRecordProblem(f, play);
  if (problem) return `${problem === "unreadable" ? `your user has no permission to read ${ref}'s signed record of what it spent` : `${ref}'s signed record of what it spent fails its signature`}, so ${file} can't be checked against it`;
  const lost = lostLines(f, play);
  const missing = unrecordedBuilds(f, play, lost);
  const builds = missing.length > 1 ? `${missing.length} Builds, the first on` : "Build of";
  const from = missing.length ? `Clay call from ${ref}'s ${builds} ${missing[0]!.startedAt.slice(0, 16).replace("T", " ")} UTC` : "";
  if (!lost.length) return from ? `${file} holds no ${from}, though ${missing.length > 1 ? "they" : "it"} succeeded: what was spent then isn't known` : null;
  const said = (ledgerOnly: boolean) => {
    const spent = creditsSpent(readMeter(f, play, f.config.clay, { ledgerOnly }), play.spend, creditLimit(f, play)).total;
    const open = readLedger(f, play.client, undefined, ledgerOnly ? [] : lost).interrupted.filter((c) => c.play === ref).length;
    return `${count(Math.round(spent * 10) / 10, "credit")} spent and ${count(open, "unanswered call")}`;
  };
  return `${file} has lost ${count(lost.length, "record")} of ${ref}: it says ${said(true)}, and the play's own signed record ${said(false)}${from ? `. Neither holds a ${from}, so more may have been spent` : ""}`;
}

/**
 * The successful Builds, which the engine signs and which can't happen without Clay calls, that have none on record between
 * their start and end. By Build, not by play: gw's own reads at a gate add calls of the play that say nothing of those before.
 */
function unrecordedBuilds(f: Factory, play: PlayState, lost: readonly unknown[]): StageAttempt[] {
  if (!(play.deliverable === "workflow" || buildsFunction(play.deliverable))) return [];
  // One that ends before it starts had its clock set back: when its calls were made can't be told.
  const builds = play.attempts.filter((a) => a.stage === "build" && a.outcome === "success" && a.endedAt && Date.parse(a.endedAt) >= Date.parse(a.startedAt));
  if (!builds.length) return [];
  const ref = refString(play);
  const { calls, interrupted, inFlight, resolved } = readLedger(f, play.client, undefined, lost);
  const times = [...calls, ...interrupted, ...inFlight, ...resolved].filter((c) => c.play === ref).map((c) => Date.parse(c.ts));
  return builds.filter((b) => !times.some((ts) => ts >= Date.parse(b.startedAt) && ts <= Date.parse(b.endedAt!)));
}

/** What a person deciding at a gate must know first about the record of what was spent. Empty when it holds all that is known. */
export function ledgerNotes(f: Factory, play: PlayState): string[] {
  const short = shortLedger(f, play);
  const lost = lostByPlay(f, play.client);
  const others = [...lost.keys()].filter((ref) => ref !== refString(play)).length;
  const unread = unreadLines(f, play.client);
  return [
    ...(short ? [`${short}.${lost.has(refString(play)) ? " What the record says counts against the limit." : ""} gw doctor says what to do.`] : []),
    ...(others ? [`clients/${play.client}/ledger.jsonl has lost records of ${count(others, "other play")} of ${play.client} too: gw doctor names them.`] : []),
    ...(unread ? [`${unread}, so more may have been spent, or left unanswered, than is counted here. gw doctor says what to do.`] : []),
  ];
}
