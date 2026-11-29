import type { Approval } from "./schemas.ts";

/**
 * Write-ahead journals (function publish, search runs) and claims (segment saves) fail closed when Clay's answer is
 * ambiguous, so a person's decision has to be able to clear them. These are the shared rules.
 */

/** A journal is stamped with the approval it ran under. One written before the stamp existed counts as the current approval. */
export function sameApproval(journal: { review: string; approvedAt?: string }, approval: Approval): boolean {
  return journal.review === approval.artifactHash && (journal.approvedAt ?? approval.at) === approval.at;
}

/** The blocked-play message for a submission that may have been accepted: it names the one recovery, a new gate approval. */
export function unconfirmedMessage(what: string, gate: "A" | "B", detail: string): string {
  return `${what} may have been accepted by Clay (${detail}), so Greenware will not resubmit it on its own. Check Clay for it. If it isn't there, Reopen Gate ${gate} and re-approve to send it once more; the new approval is the person's confirmation.`;
}

/** The gate a blocked publish message tells the person to reopen, when it came from unconfirmedMessage. */
export function unconfirmedGate(message: string): "A" | "B" | null {
  return (/Reopen Gate ([AB]) and re-approve/.exec(message)?.[1] as "A" | "B" | undefined) ?? null;
}
