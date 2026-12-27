import type { Factory } from "./factory.ts";
import { readLedger } from "./ledger.ts";

/** `3 lines of clients/acme/ledger.jsonl can't be read (lines 4, 9 and 12)`, or null when every line reads. */
export function unreadLines(f: Factory, clientId: string): string | null {
  const { unread } = readLedger(f, clientId);
  if (!unread.length) return null;
  const shown = unread.slice(0, 5).join(", ");
  return `${unread.length} line${unread.length === 1 ? "" : "s"} of clients/${clientId}/ledger.jsonl can't be read (line${unread.length === 1 ? "" : "s"} ${shown}${unread.length > 5 ? ", …" : ""})`;
}

/** What a person deciding at a gate must know first about the record of what was spent. Empty when it reads whole. */
export function ledgerNotes(f: Factory, clientId: string): string[] {
  const unread = unreadLines(f, clientId);
  return unread ? [`${unread}, so more may have been spent, or left unanswered, than is counted here. gw doctor says what to do.`] : [];
}
