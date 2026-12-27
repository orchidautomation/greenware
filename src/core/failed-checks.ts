import { existsSync } from "node:fs";
import { join } from "node:path";
import { withoutCostCaps } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { readJson, sha256 } from "./fsutil.ts";
import { playDir } from "./play.ts";
import { type Assertion, Contract, type PlayState, Verification } from "./schemas.ts";

/**
 * A check that failed in a report the engine accepted stays on the play's record until a later report proves it, so more
 * tests or a retry can't turn "failed" into "not proven" without a word at Gate B (ORCHID-799). Each has a hash of what
 * the contract asks, so a check that a new plan words otherwise starts over; no evidence is kept, because it may name people.
 */
const asks = (a: Pick<Assertion, "statement">): string => sha256([a.statement]);

function assertionsOf(f: Factory, play: PlayState): Assertion[] {
  const file = join(playDir(f, play), "contract.json");
  return existsSync(file) ? readJson(file, Contract).assertions : [];
}

/** As Verify's report is accepted: the checks that failed in it, and the earlier ones it doesn't prove. */
export function failedSoFar(f: Factory, play: PlayState): PlayState["failedChecks"] {
  const { verdicts } = readJson(join(playDir(f, play), "verification.json"), Verification);
  const status = new Map(withoutCostCaps(f, play, verdicts).map((v) => [v.id, v.status]));
  const before = new Set(failedBefore(f, play));
  const failed = assertionsOf(f, play).filter((a) => status.get(a.id) === "failed" || (before.has(a.id) && status.get(a.id) !== "passed" && status.get(a.id) !== "step_tested"));
  return failed.length ? failed.map((a) => ({ id: a.id, asks: asks(a) })) : undefined;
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
  return `\n\n## Failed in an earlier test\n\n${ids.join(", ")} failed in an earlier test of this play, and no test has shown ${one ? "it" : "them"} working since. Test ${one ? "it" : "them"} again before the other checks. If ${one ? "it stays" : "one stays"} \`unverified\`, Gate B tells the person that it failed earlier.\n`;
}
