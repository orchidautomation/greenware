import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirmedChecks } from "./confirmed.ts";
import { withoutCostCaps } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { readJson, sha256 } from "./fsutil.ts";
import { playDir } from "./play.ts";
import { type Assertion, Contract, type PlayState, Verification } from "./schemas.ts";

/**
 * A check that failed in a report the engine accepted stays on the play's record until a later report proves it on real
 * records, so more tests or a retry can't turn "failed" into "not proven" without a word at Gate B (ORCHID-799). Each has
 * a hash of what the contract asks, so a check that a new plan words otherwise starts over; no evidence is kept, because
 * it may name people. An empty list says that nothing is left; none at all, that no Verify of this gw has started yet.
 */
const asks = (a: Pick<Assertion, "statement">): string => sha256([a.statement]);

function assertionsOf(f: Factory, play: PlayState): Assertion[] {
  const file = join(playDir(f, play), "contract.json");
  return existsSync(file) ? readJson(file, Contract).assertions : [];
}

const failedIn = (f: Factory, play: PlayState): Set<string> => {
  const { verdicts } = readJson(join(playDir(f, play), "verification.json"), Verification);
  return new Set(withoutCostCaps(f, play, verdicts).filter((v) => v.status === "failed").map((v) => v.id));
};
const recorded = (f: Factory, play: PlayState, is: (id: string) => boolean) => assertionsOf(f, play).filter((a) => is(a.id)).map((a) => ({ id: a.id, asks: asks(a) }));

/**
 * As Verify's report is accepted, for the same write that says so: the checks that failed in it, and the earlier ones it
 * doesn't prove. Only real records prove one, or the read of the draft that a check of the draft itself asks for: not a
 * step test on made-up inputs, nor rows nobody can vouch for.
 */
export function failedSoFar(f: Factory, play: PlayState): NonNullable<PlayState["failedChecks"]> {
  const failed = failedIn(f, play);
  const before = new Set(failedBefore(f, play));
  const by = confirmedChecks(f, play)?.by;
  const proven = new Set(by ? [...by.records, ...by.graph] : []);
  return recorded(f, play, (id) => failed.has(id) || (before.has(id) && !proven.has(id)));
}

/**
 * Before Verify's agent writes over the last report: what failed in it, for a play whose report an older gw accepted
 * without this record. The report has to be the accepted one, and of the plan approved now: a new plan's checks are others.
 */
export function failedOnDisk(f: Factory, play: PlayState, last: PlayState["attempts"][number] | undefined, planApproved: string | undefined): NonNullable<PlayState["failedChecks"]> {
  if (play.failedChecks) return play.failedChecks;
  if (last?.outcome !== "success" || !planApproved || Date.parse(planApproved) > Date.parse(last.startedAt) || !existsSync(join(playDir(f, play), "verification.json"))) return [];
  try {
    const failed = failedIn(f, play);
    return recorded(f, play, (id) => failed.has(id));
  } catch {
    return []; // Not a report this gw can read, so not one it can say anything of.
  }
}

/** The checks of this contract that failed in an earlier test and that no accepted report has proven since. */
export function failedBefore(f: Factory, play: PlayState): string[] {
  const kept = new Map((play.failedChecks ?? []).map((x) => [x.id, x.asks]));
  return kept.size ? assertionsOf(f, play).filter((a) => kept.get(a.id) === asks(a)).map((a) => a.id) : [];
}

/** For Verify: which checks to test again first. */
export function failedPrompt(f: Factory, play: PlayState): string {
  const ids = failedBefore(f, play);
  if (!ids.length) return "";
  const one = ids.length === 1;
  return `\n\n## Failed in an earlier test\n\n${ids.join(", ")} failed in an earlier test of this play, and no test on real records has shown ${one ? "it" : "them"} working since. Test ${one ? "it" : "them"} again before the other checks, on real records. Until ${one ? "it passes" : "each passes"} there, Gate B tells the person that it failed earlier: a step test doesn't change that.\n`;
}
