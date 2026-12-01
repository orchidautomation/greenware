/**
 * Role briefs for a published play (ORCHID-279): one short document per reader at the client, each opening
 * with an ASCII flow at that reader's level, written by Document at publish under deliverables/briefs/.
 *
 * Shared contract for the parallel lanes: the briefs lane implements briefInputs() and staleBriefs(); the inbox
 * lane turns staleBriefs() into "stale" items. Keep these signatures stable.
 */
import type { Factory } from "./factory.ts";
import type { PlayState } from "./schemas.ts";

/** The readers a play gets a brief for, in the order they're listed. The ops runbook stays deliverables/README.md. */
export const BRIEF_ROLES = ["decision-maker", "crm-admin", "reps"] as const;
export type BriefRole = (typeof BRIEF_ROLES)[number];

/**
 * What a brief was written from. A brief is stale when any of these differ from the play's current inputs:
 * the published workflow version, the client's standards and decisions, or the plan.
 */
export interface BriefInputs {
  publishedSnapshotId: string | null;
  standardsVersion: string;
  decisionsVersion: string;
  planHash: string;
}

/** The play's current inputs, for stamping a new brief and for comparing old ones. The briefs lane implements this. */
export function briefInputs(_f: Factory, _play: PlayState): BriefInputs | null {
  return null;
}

/** The roles whose brief is out of date (an input changed since it was written), with what changed. Empty until the briefs lane lands. */
export function staleBriefs(_f: Factory, _play: PlayState): Array<{ role: BriefRole; changed: Array<keyof BriefInputs> }> {
  return [];
}
