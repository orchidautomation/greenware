import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirmedChecks } from "./confirmed.ts";
import { costCap, withoutCostCaps } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { nowIso, readJson, sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { playDir } from "./play.ts";
import { type Assertion, Contract, type PlayState, Verification } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";
import { rowlessCheck } from "./trigger-plan.ts";
import { reportHash } from "./verify-evidence.ts";

/**
 * A check that failed in a report the engine accepted stays on the play's record until a later report proves it on real
 * records, so more tests or a retry can't turn "failed" into "not proven" without a word at Gate B (ORCHID-799). Each has
 * a hash of what the contract asks, so a check keeps it under another number and starts over when a new plan words it otherwise; no evidence is kept, because
 * it may name people. An empty list says that nothing is left; none at all, that no report was accepted since gw keeps this.
 */
type Kept = NonNullable<PlayState["failedChecks"]>;
const asks = (a: Pick<Assertion, "statement">): string => sha256([a.statement]);

function assertionsOf(f: Factory, play: PlayState): Assertion[] {
  const file = join(playDir(f, play), "contract.json");
  return existsSync(file) ? readJson(file, Contract).assertions : [];
}

/** What the draft is made of, as Build recorded it; undefined when an older record doesn't say. Its snapshot id also moves when nothing changed. */
function draftOf(f: Factory, play: PlayState): string | undefined {
  const snap = shownSnapshot(f, play);
  if (!snap?.draftNodes || !snap.triggerHashes) return undefined;
  const nodes = Object.entries(snap.draftNodes).map(([id, n]) => [id, n.hash]).sort(([a], [b]) => (a! < b! ? -1 : 1));
  return sha256([canonical([snap.workflowId, nodes, snap.triggerHashes, snap.workflowSettings ?? null])]);
}

/** The checks that failed in the report on disk, and whether reading the draft was all that showed it: a verdict that cites a row or a run saw it happen. */
function failedIn(f: Factory, play: PlayState): Map<string, { draftOnly: boolean }> {
  const { verdicts, runs } = readJson(join(playDir(f, play), "verification.json"), Verification);
  const by = new Map(assertionsOf(f, play).map((a) => [a.id, a]));
  const seen = (evidence: string) => /\bwfr_/i.test(evidence) || runs.some((r) => evidence.includes(r.runId) || evidence.includes(r.rowId));
  return new Map(withoutCostCaps(f, play, verdicts).filter((v) => v.status === "failed").map((v) => {
    const check = by.get(v.id);
    return [v.id, { draftOnly: !!check && rowlessCheck(check) === "graph" && !v.rowIds.length && !seen(v.evidence) }];
  }));
}

/** Found by what the check asks, never by its number alone: a new plan may call A4 A5. */
function keptBy(play: PlayState, assertions: readonly Assertion[]): (a: Assertion) => Kept[number] | undefined {
  const kept = play.failedChecks ?? [];
  const print = new Map(assertions.map((a) => [a.id, asks(a)]));
  return (a) => {
    const same = kept.filter((x) => x.asks === print.get(a.id));
    // Two checks with the same words are told apart by their number, as long as both are still there.
    return same.find((x) => x.id === a.id) ?? same.find((x) => print.get(x.id) !== x.asks);
  };
}

/** Since when a run counts against an earlier failure of this check: from the write that recorded it. Null: no failure is on record. */
export function failedSince(play: PlayState, assertions: readonly Assertion[], a: Assertion): number | null {
  const was = keptBy(play, assertions)(a);
  if (!was) return null;
  // One kept without its time: the runs of the attempt that is on are after it for certain.
  const on = play.attempts.filter((x) => x.stage === "verify").at(-1);
  return Date.parse(was.at ?? on?.wroteFrom ?? on?.startedAt ?? "");
}

/**
 * As Verify's report is accepted, for the same write that says so: the checks that failed in it, and the earlier ones it
 * doesn't prove. What was seen on real records is cleared by `onRecords` alone, which the engine works out: enough
 * different real records whose own runs, started since the failure was recorded, got through the step. A read of the draft
 * clears a failure that nothing but the draft showed, and only on a draft that has changed since: the same draft read
 * again shows nothing new.
 */
export function failedSoFar(f: Factory, play: PlayState): Kept {
  const failed = failedIn(f, play);
  const assertions = assertionsOf(f, play);
  const kept = keptBy(play, assertions);
  const by = confirmedChecks(f, play)?.by;
  const onRecords = new Set(readJson(join(playDir(f, play), "verification.json"), Verification).verdicts.filter((v) => v.status === "passed" && v.onRecords).map((v) => v.id));
  const draft = draftOf(f, play);
  const at = nowIso();
  return assertions.flatMap((a): Kept => {
    const now = failed.get(a.id);
    const was = kept(a);
    const seenBefore = was && !was.draft;
    if (now) return [{ id: a.id, asks: asks(a), at, ...(now.draftOnly && !seenBefore && draft ? { draft } : {}) }];
    const proven = onRecords.has(a.id) || (by?.graph.includes(a.id) && was?.draft && draft && was.draft !== draft);
    return was && !proven ? [{ ...was, id: a.id }] : [];
  });
}

/**
 * What the last accepted report found, for a play whose report an older gw accepted: `accepted` when it is still that one,
 * `readable` when nothing says that it isn't, and null when nobody can say what it found.
 */
function reportStands(f: Factory, play: PlayState, last: PlayState["attempts"][number]): "accepted" | "readable" | null {
  try {
    if (play.verifiedReportHash && play.verifiedReportHash === reportHash(f, play)) return "accepted";
  } catch { return null; }
  // A Verify that started since may have written over it.
  if (play.attempts.slice(play.attempts.indexOf(last) + 1).some((a) => a.stage === "verify")) return null;
  // A decision took the hash away, or Build recorded another draft: neither touches the report.
  const built = shownSnapshot(f, play)?.takenAt;
  return !play.verifiedReportHash || (built && Date.parse(built) > Date.parse(last.startedAt)) ? "readable" : null;
}

/**
 * Before anything takes the last accepted report away: what failed in it, for a play whose report an older gw accepted
 * without this record. `planApproved`: when the plan approved now was; a report on an earlier plan was about other checks.
 * Of a report that is gone, was edited or was written over, what it calls failed counts, and of every other check the
 * earlier result can't be read.
 */
export function failedOnDisk(f: Factory, play: PlayState, planApproved: string | undefined): PlayState["failedChecks"] {
  if (play.failedChecks) return play.failedChecks;
  // One that was blocked, killed or refused says nothing of what the accepted one found.
  const last = play.attempts.filter((a) => a.stage === "verify" && a.outcome === "success").at(-1);
  if (!last || !planApproved || Date.parse(planApproved) > Date.parse(last.startedAt)) return undefined;
  let failed: ReturnType<typeof failedIn> | null = null;
  try {
    failed = failedIn(f, play);
  } catch { /* It can't be read, which is what is said below. */ }
  const stands = failed && reportStands(f, play, last);
  const draft = stands === "accepted" ? draftOf(f, play) : undefined;
  const at = nowIso();
  return assertionsOf(f, play).filter((a) => !costCap(a.statement)).flatMap((a): Kept => {
    const now = failed?.get(a.id);
    if (now) return [{ id: a.id, asks: asks(a), at, ...(now.draftOnly && draft ? { draft } : {}) }];
    return stands ? [] : [{ id: a.id, asks: asks(a), at, unread: true }];
  });
}

function stillAsked(f: Factory, play: PlayState, unread: boolean): string[] {
  if (!play.failedChecks?.length) return [];
  const assertions = assertionsOf(f, play);
  const kept = keptBy(play, assertions);
  return assertions.filter((a) => { const was = kept(a); return !!was && !!was.unread === unread; }).map((a) => a.id);
}

/** The checks of this contract that failed in an earlier test and that no accepted report has proven since. */
export const failedBefore = (f: Factory, play: PlayState): string[] => stillAsked(f, play, false);
/** The ones of which nobody can say whether they did, because the earlier report can't be read. */
export const unreadBefore = (f: Factory, play: PlayState): string[] => stillAsked(f, play, true);

/** For Verify: which checks to test again first. */
export function failedPrompt(f: Factory, play: PlayState): string {
  const [ids, unread] = [failedBefore(f, play), unreadBefore(f, play)];
  if (!ids.length && !unread.length) return "";
  const one = ids.length + unread.length === 1;
  return `\n\n## Failed in an earlier test\n\n${[
    ids.length && `${ids.join(", ")} failed in an earlier test of this play, and no test on real records has shown ${ids.length === 1 ? "it" : "them"} working since.`,
    unread.length && `What an earlier test found of ${unread.join(", ")} can't be read, so ${unread.length === 1 ? "it" : "any of them"} may have failed in it.`,
    `Test ${one ? "it" : "them"} again before the other checks, in new runs on real records, and cite those rows, also for a check that reads the draft. Until ${one ? "it passes" : "each passes"} there, Gate B tells the person about the earlier test: a step test doesn't change that, and neither does reading the same draft again.`,
  ].filter(Boolean).join(" ")}\n`;
}
