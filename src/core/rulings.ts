import type { Factory } from "./factory.ts";
import { savePlay } from "./play.ts";
import type { PlayState, Ruling } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/** One ruling per finding: a new one replaces an earlier one on the same finding, so a re-raised finding is never listed twice. */
const sameFinding = (a: Ruling, b: Ruling) => a.stage === b.stage && a.finding === b.finding && (a.finding !== null || a.snapshotId === b.snapshotId);

/** The accepted and fixed lists with new rulings added, each replacing its earlier one. */
export function withRulings(play: PlayState, added: { accepted: Ruling[]; sent: Ruling[] }): Pick<PlayState, "accepted" | "fixed"> {
  const incoming = [...added.accepted, ...added.sent];
  const kept = (list: Ruling[] = []) => list.filter((x) => !incoming.some((y) => sameFinding(x, y)));
  const accepted = [...kept(play.accepted), ...added.accepted];
  const fixed = [...kept(play.fixed), ...added.sent];
  return { accepted: accepted.length ? accepted : undefined, fixed: fixed.length ? fixed : undefined };
}

/**
 * A later Verify or Audit pass cleared these findings: what was "sent to Build" is now fixed, on the snapshot
 * that passed. `cleared` says, for a finding id, whether the passing run no longer raises it.
 */
export function confirmFixes(f: Factory, play: PlayState, stage: Ruling["stage"], cleared: (finding: string | null) => boolean): PlayState {
  const sent = (play.fixed ?? []).filter((x) => x.stage === stage && x.state !== "fixed" && cleared(x.finding));
  if (!sent.length) return play;
  const at = snapshotOf(f, play)?.snapshotId ?? null;
  return savePlay(f, { ...play, fixed: play.fixed!.map((x) => (sent.includes(x) ? { ...x, state: "fixed" as const, fixedAt: at } : x)) });
}

export interface CurrentRulings {
  /** Accepted on the snapshot Gate B approves. */
  accepted: Ruling[];
  /** Sent to Build, with no later passing run to confirm it. */
  sent: Ruling[];
  /** Confirmed fixed on the snapshot Gate B approves. */
  fixed: Ruling[];
  /** Rulings made about an earlier draft, which Gate B no longer shows as applying. */
  other: number;
}

/** The rulings that are about the draft Gate B approves: a ruling made on another snapshot says nothing about this one. */
export function currentRulings(f: Factory, play: PlayState): CurrentRulings {
  const snapshotId = snapshotOf(f, play)?.snapshotId ?? null;
  const accepted = (play.accepted ?? []).filter((x) => x.snapshotId === null || x.snapshotId === snapshotId);
  const sent = (play.fixed ?? []).filter((x) => x.state !== "fixed");
  const fixed = (play.fixed ?? []).filter((x) => x.state === "fixed" && x.fixedAt === snapshotId);
  const other = (play.accepted?.length ?? 0) - accepted.length + (play.fixed?.length ?? 0) - sent.length - fixed.length;
  return { accepted, sent, fixed, other };
}
