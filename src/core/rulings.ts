import { auditAgain } from "./audited.ts";
import { type HumanFinding, humanFindings } from "./checks.ts";
import type { Factory } from "./factory.ts";
import { loadApproval } from "./gates.ts";
import { appendEvent, savePlay } from "./play.ts";
import type { PlayState, Ruling, SnapshotRecord } from "./schemas.ts";
import { HIDDEN } from "./secrets.ts";
import { readSnapshot, snapshotOf } from "./snapshot.ts";
import { reportHash } from "./verify-evidence.ts";

/**
 * One ruling per finding: a new one replaces an earlier one on the same finding, so a re-raised finding is never listed
 * twice. Verify's id is its assertion. Audit numbers its findings afresh each run, so there the words say which one it
 * is; the number does only for a ruling recorded before gw kept the words. Words with an address taken out don't say
 * which address, so a ruling on them gives way only to one on the same number and draft, and never once the draft was
 * kept as it is for it.
 */
function replaces(b: Ruling, a: Ruling): boolean {
  if (a.stage !== b.stage) return false;
  if (a.finding === null || b.finding === null) return a.finding === b.finding && a.snapshotId === b.snapshotId;
  if (a.stage === "audit" && a.findingText !== undefined && b.findingText !== undefined) {
    return a.findingText === b.findingText && (!a.findingText.includes(HIDDEN) || (a.finding === b.finding && a.snapshotId === b.snapshotId && !a.kept));
  }
  return a.finding === b.finding;
}

/** The accepted and fixed lists with new rulings added, each replacing its earlier one. */
export function withRulings(play: PlayState, added: { accepted: Ruling[]; sent: Ruling[] }): Pick<PlayState, "accepted" | "fixed"> {
  const incoming = [...added.accepted, ...added.sent];
  const kept = (list: Ruling[] = []) => list.filter((x) => !incoming.some((y) => replaces(y, x)));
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

/** The rulings sent to Build, once it has run: what it changed nothing for is marked so, with whose word that is. */
export function withKept(play: PlayState, snap: SnapshotRecord | null): Pick<PlayState, "fixed"> {
  const same = snap?.ruledUnchanged;
  if (!same || !play.gateFeedback?.ruled) return {};
  const { snapshotId, ...kept } = same;
  return { fixed: play.fixed?.map((x) => (x.stage === "audit" && x.state !== "fixed" && !x.kept && x.snapshotId === snapshotId ? { ...x, kept } : x)) };
}

/**
 * Whether a ruling can be about a finding on this draft at all. One on a finding with an address taken out of it
 * (private-errors.ts) holds for its own draft only: another finding that differs just by the address reads the same.
 */
export const mayStand = (r: Ruling, snapshotId: string | null): boolean => r.snapshotId === snapshotId || !r.findingText?.includes(HIDDEN);

/**
 * A finding Verify or Audit raises again with the same id and the same words as one a person already accepted
 * (on an earlier draft) is under that ruling: it is recorded again on this snapshot, naming the person's
 * comment, and doesn't stop the play a second time. One in `moved` does: the stage says the facts changed since. So does
 * one accepted under another plan (`plan`, the hash of Gate A's approval in force): the same words are about other work.
 * And one whose words had an address taken out (`mayStand`).
 * Returns the play and the findings still open.
 */
export function carryRulings(f: Factory, play: PlayState, raised: HumanFinding[], plan: string | undefined, moved: ReadonlySet<string> = new Set()): { play: PlayState; open: HumanFinding[] } {
  const snapshotId = snapshotOf(f, play)?.snapshotId ?? null;
  const earlier = (x: HumanFinding) => (play.accepted ?? []).find((r) => r.stage === play.stage && r.finding === x.id && r.findingText === x.text && plan !== undefined && r.plan === plan && mayStand(r, snapshotId));
  const carried = raised.flatMap((x) => {
    const ruling = moved.has(x.id) && !x.earlier ? undefined : earlier(x);
    return ruling ? [{ id: x.id, ruling }] : [];
  });
  if (!carried.length) return { play, open: raised };
  const kept = carried.map(({ ruling }) => ({ ...ruling, snapshotId, text: ruling.snapshotId === snapshotId ? ruling.text : `${ruling.text} · raised again on ${snapshotId ?? "this draft"} unchanged, so the ruling carries` }));
  appendEvent(f, play, "note", { carried: { stage: play.stage, findings: carried.map((x) => x.id), snapshotId } }, play.stage);
  const next = savePlay(f, { ...play, ...withRulings(play, { accepted: kept, sent: [] }) });
  return { play: next, open: raised.filter((x) => !carried.some((c) => c.id === x.id)) };
}

/**
 * What a play that Verify or Audit stopped on is waiting on a person for: the needs-a-human findings of a valid,
 * unchanged report. Empty for any other stop, a spent loop budget and a failed validation included.
 */
export function awaitingRuling(f: Factory, play: PlayState): HumanFinding[] {
  if (play.status !== "manual" || play.attempts.at(-1)?.outcome === "flawed" || (play.stage !== "verify" && play.stage !== "audit")) return [];
  try {
    if (play.stage === "verify" && (!play.verifiedReportHash || play.verifiedReportHash !== reportHash(f, play))) return [];
    if (auditAgain(f, play)) return [];
    return humanFindings(f, play);
  } catch {
    return [];
  }
}

export interface CurrentRulings {
  /** Accepted on the snapshot Gate B approves. */
  accepted: Ruling[];
  /** Sent to Build, with no later passing run to confirm it. */
  sent: Ruling[];
  /** Confirmed fixed on the snapshot Gate B approves. */
  fixed: Ruling[];
  /** Not raised again by a later Audit, and nothing in the draft was changed for it: said on every later draft of the plan it was given under. */
  kept: Ruling[];
  /** Rulings made about an earlier draft, which Gate B no longer shows as applying. */
  other: number;
}

/**
 * Whether a person's ruling is on this failure of an assertion, and not on another one it had: the id alone says only
 * which assertion. `words` are what a ruling on it would be recorded with (its fix, or its evidence).
 */
export function ruledOnFailure(r: Pick<Ruling, "stage" | "finding" | "findingText" | "text">, id: string, words: string): boolean {
  const line = (s: string) => s.replace(/\s+/g, " ").trim();
  if (r.stage !== "verify" || (r.finding !== id && r.finding !== null)) return false;
  return r.findingText === undefined ? !!line(words) && line(r.text).includes(line(words)) : line(r.findingText) === line(words);
}

/** The rulings that are about the draft Gate B approves: a ruling made on another snapshot says nothing about this one. */
export function currentRulings(f: Factory, play: PlayState): CurrentRulings {
  // A view: a snapshot.json that isn't this play's is Gate B's own problem line (gateBReport), and no ruling is on it.
  const snapshotId = readSnapshot(f, play).snap?.snapshotId ?? null;
  const accepted = (play.accepted ?? []).filter((x) => x.snapshotId === null || x.snapshotId === snapshotId);
  const sent = (play.fixed ?? []).filter((x) => x.state !== "fixed");
  const confirmed = (play.fixed ?? []).filter((x) => x.state === "fixed");
  const fixed = confirmed.filter((x) => !x.kept && x.fixedAt === snapshotId);
  // Nothing was fixed for these, so a later change to the draft for something else doesn't settle them.
  const plan = confirmed.some((x) => x.kept) ? loadApproval(f, play, "A")?.artifactHash : undefined;
  const kept = confirmed.filter((x) => x.kept && (x.fixedAt === snapshotId || x.plan === plan));
  const other = (play.accepted?.length ?? 0) - accepted.length + (play.fixed?.length ?? 0) - sent.length - fixed.length - kept.length;
  return { accepted, sent, fixed, kept, other };
}
