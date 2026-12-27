import { creditsSpent, readMeter } from "./meter.ts";
import type { Factory } from "./factory.ts";
import { readLedger } from "./ledger.ts";
import { buildsFunction } from "./pipeline.ts";
import { refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { lostByPlay, lostLines, spentRecordUnsigned } from "./spent-record.ts";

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
  if (spentRecordUnsigned(f, play)) return `${ref}'s signed record of what it spent fails its signature, so ${file} can't be checked against it`;
  const lost = lostLines(f, play);
  if (!lost.length) return unrecorded(f, play) ? `${file} holds no Clay call of ${ref}, though its Build ran: what it spent before isn't known` : null;
  const said = (ledgerOnly: boolean) => {
    const spent = creditsSpent(readMeter(f, play, f.config.clay, { ledgerOnly }), play.spend, f.config.maxCreditsPerPlay).total;
    const open = readLedger(f, play.client, undefined, ledgerOnly ? [] : lost).interrupted.filter((c) => c.play === ref).length;
    return `${count(Math.round(spent * 10) / 10, "credit")} spent and ${count(open, "unanswered call")}`;
  };
  return `${file} has lost ${count(lost.length, "record")} of ${ref}: it says ${said(true)}, and the play's own signed record ${said(false)}`;
}

/** Its Build succeeded, which the engine signs and which can't happen without Clay calls, and the ledger has none of the play. */
function unrecorded(f: Factory, play: PlayState): boolean {
  const built = play.attempts.some((a) => a.stage === "build" && a.outcome === "success");
  if (!built || !(play.deliverable === "workflow" || buildsFunction(play.deliverable))) return false;
  const ref = refString(play);
  const { calls, interrupted, inFlight, resolved } = readLedger(f, play.client);
  return ![...calls, ...interrupted, ...inFlight, ...resolved].some((c) => c.play === ref);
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
