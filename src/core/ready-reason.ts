import { FactoryError } from "./factory.ts";
import { oneLine, quoteArg } from "./reasons.ts";

/**
 * The reason gw writes itself for approving Gate B past checks nothing confirmed, or that failed (ORCHID-793): it
 * states exactly what is accepted, from the same list the screen shows, so the command a gate prints works as printed.
 * It holds no judgment of gw's: running it is the person's yes to that list, and it counts only while that list is what
 * is open. A reason in somebody's own words is read by reasonInDoubt (no-data.ts).
 */
export type ReadyFlag = "--accept-unverified" | "--accept-failed";

const SAYS: Record<ReadyFlag, string> = {
  "--accept-unverified": "Accepted without confirmation on real records: ",
  "--accept-failed": "Accepted although failed: ",
};

/** The reason for these checks, as one line. */
export const readyReason = (flag: ReadyFlag, ids: readonly string[]): string => `${SAYS[flag]}${ids.map(oneLine).join(", ")}`;

/** ` --accept-unverified "Accepted without …: A6, A7"`, ready to paste; empty when nothing needs it. */
export const readyFlag = (flag: ReadyFlag, ids: readonly string[]): string => (ids.length ? ` ${flag} ${quoteArg(readyReason(flag, ids))}` : "");

/** The checks a reason names, when the whole of it is one gw writes; null for somebody's own words, and for gw's with anything added. */
function named(flag: ReadyFlag, reason: string): string[] | null {
  const text = oneLine(reason);
  if (!text.startsWith(SAYS[flag])) return null;
  const ids = text.slice(SAYS[flag].length).split(", ");
  return ids.every((id) => /^[\w.:-]+$/.test(id)) ? ids : null;
}

/** Whether a typed reason is one gw writes, whatever checks it names. */
export const isReady = (flag: ReadyFlag, reason: string | undefined): boolean => reason !== undefined && named(flag, reason) !== null;

/** gw's sentence with something added or changed: it names checks nobody compared, so it is shown back like words in doubt. */
export const isAltered = (flag: ReadyFlag, reason: string): boolean => oneLine(reason).startsWith(SAYS[flag].trim()) && !isReady(flag, reason);

/** Whether the reason gw wrote names exactly the checks that need one now. */
export function fitsNow(flag: ReadyFlag, reason: string, open: readonly string[]): boolean {
  const ids = new Set(named(flag, reason));
  const now = new Set(open.map(oneLine));
  return ids.size === now.size && [...now].every((id) => ids.has(id));
}

/** The refusal of a reason gw wrote for another list than the one open now. `command` approves with the one that fits. */
export function listChanged(flag: ReadyFlag, reason: string, open: readonly string[], why: readonly string[], command: string, besides = ""): FactoryError {
  const what = flag === "--accept-failed" ? "failed" : "not confirmed on real records";
  const now = open.length ? `Now ${open.join(", ")} ${open.length === 1 ? "is" : "are"} ${what}${why.length ? `: ${why.join("; ")}` : ""}` : "Now no check needs that reason";
  return new FactoryError(`Gate B: nothing was approved, because the checks that ${flag} "${oneLine(reason)}" names aren't the ones open now. ${now}.${besides} If that is what you accept: ${command}`);
}
