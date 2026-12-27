import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirmedChecks } from "./confirmed.ts";
import { costCap, withoutCostCaps } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { readJson, sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { playDir } from "./play.ts";
import { type Assertion, Contract, type PlayState, Verification } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";
import { rowlessCheck } from "./trigger-plan.ts";
import { reportHash } from "./verify-evidence.ts";

/**
 * A check that failed in a report the engine accepted stays on the play's record until a later report proves it on real
 * records, so more tests or a retry can't turn "failed" into "not proven" without a word at Gate B (ORCHID-799). Each has
 * a hash of what the contract asks, so a check that a new plan words otherwise starts over; no evidence is kept, because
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

const keptBy = (play: PlayState) => new Map((play.failedChecks ?? []).map((x) => [x.id, x]));

/**
 * As Verify's report is accepted, for the same write that says so: the checks that failed in it, and the earlier ones it
 * doesn't prove. Real records prove one, also a check that a read of the draft confirms anyway: then in new runs. A read of the draft does only for a failure that nothing but the draft showed,
 * and only on a draft that has changed since: the same draft read again shows nothing new. A step test on made-up inputs
 * never does, nor do rows nobody can vouch for.
 */
export function failedSoFar(f: Factory, play: PlayState): Kept {
  const failed = failedIn(f, play);
  const kept = keptBy(play);
  const by = confirmedChecks(f, play)?.by;
  const onRecords = new Set(readJson(join(playDir(f, play), "verification.json"), Verification).verdicts.filter((v) => v.onRecords).map((v) => v.id));
  const draft = draftOf(f, play);
  return assertionsOf(f, play).flatMap((a): Kept => {
    const now = failed.get(a.id);
    const was = kept.get(a.id)?.asks === asks(a) ? kept.get(a.id) : undefined;
    const seenBefore = was && !was.draft;
    if (now) return [{ id: a.id, asks: asks(a), ...(now.draftOnly && !seenBefore && draft ? { draft } : {}) }];
    const proven = by?.records.includes(a.id) || onRecords.has(a.id) || (by?.graph.includes(a.id) && was?.draft && draft && was.draft !== draft);
    return was && !proven ? [was] : [];
  });
}

/**
 * Before anything takes the last accepted report away: what failed in it, for a play whose report an older gw accepted
 * without this record. `planApproved`: when the plan approved now was; a report on an earlier plan was about other checks.
 * A report that isn't the accepted one any more, or that can't be checked against it, clears nobody: what it calls failed
 * counts, and of every other check the earlier result can't be read.
 */
export function failedOnDisk(f: Factory, play: PlayState, planApproved: string | undefined): PlayState["failedChecks"] {
  if (play.failedChecks) return play.failedChecks;
  // One that was blocked, killed or refused says nothing of what the accepted one found.
  const last = play.attempts.filter((a) => a.stage === "verify" && a.outcome === "success").at(-1);
  if (!last || !planApproved || Date.parse(planApproved) > Date.parse(last.startedAt)) return undefined;
  let failed: ReturnType<typeof failedIn> | null = null;
  let accepted = false;
  try {
    failed = failedIn(f, play);
    accepted = !!play.verifiedReportHash && play.verifiedReportHash === reportHash(f, play);
  } catch { /* It can't be read, which is what is said below. */ }
  const draft = accepted ? draftOf(f, play) : undefined;
  return assertionsOf(f, play).filter((a) => !costCap(a.statement)).flatMap((a): Kept => {
    const now = failed?.get(a.id);
    if (now) return [{ id: a.id, asks: asks(a), ...(now.draftOnly && draft ? { draft } : {}) }];
    return accepted ? [] : [{ id: a.id, asks: asks(a), unread: true }];
  });
}

const stillAsked = (f: Factory, play: PlayState, unread: boolean): string[] => {
  const kept = keptBy(play);
  return kept.size ? assertionsOf(f, play).filter((a) => kept.get(a.id)?.asks === asks(a) && !!kept.get(a.id)!.unread === unread).map((a) => a.id) : [];
};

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
