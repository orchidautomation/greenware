import { SHARED_ARTIFACTS, type SharedArtifact, stageArtifactErrors } from "./artifacts.ts";
import { agreedErrors, statesAgreed } from "./agreed.ts";
import { completeAudienceResolution, validateAudienceResolution } from "./audience-resolution.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { decisionErrors } from "./gate-decisions.ts";
import { madeEventDocErrors } from "./made-events.ts";
import { openPlanErrors } from "./open-settings.ts";
import { buildsFunction } from "./pipeline.ts";
import { riskErrors } from "./plan-risks.ts";
import { playDir, refString } from "./play.ts";
import { repsPlanErrors } from "./play-reps.ts";
import { lastRound, loadQuestions } from "./questions.ts";
import { keysLeftBlockedWithoutRuling } from "./requirements.ts";
import { planListErrors } from "./saved-lists.ts";
import type { PlayState } from "./schemas.ts";
import { standingErrors } from "./standing-answers.ts";
import { testCaseErrors } from "./test-rows.ts";
import { audienceResolutionInputs, validateStage } from "./validate.ts";

/**
 * The errors a stage's own files have right now. The engine's check after a stage and `gw validate` both call this,
 * so an agent that runs `gw validate` sees the same errors the engine will. Read-only: it writes nothing and makes
 * no Clay call.
 */
export function stageCheckErrors(f: Factory, play: PlayState, dir = playDir(f, play), completionErrors: readonly string[] = []): string[] {
  const ref = refString(play);
  const found = validateStage(play.stage, dir, f.config, ref, play.deliverable);
  // Which standing answers a question is about is checked against the client's own record, which a play's folder doesn't hold.
  if (play.stage === "clarify" && !found.length) found.push(...standingErrors(f, play.client, loadQuestions(f, play)!, lastRound(dir)));
  if (!completionErrors.length) return found;
  const uncompleted = new Set(validateAudienceResolution(...audienceResolutionInputs(dir)));
  return [...completionErrors, ...found.filter((e) => !uncompleted.has(e))];
}

export interface StageCheckReport {
  errors: string[];
  /** Checks the engine runs after this stage that need a Clay read, so `gw validate` skips them. */
  notRun: string[];
}

/** The engine's post-stage checks that only read a stage's files and the play folder. */
export function stageCheckReport(f: Factory, play: PlayState): StageCheckReport {
  const dir = playDir(f, play);
  const notRun: string[] = [];
  const completionErrors = play.stage === "research" ? completeAudienceResolution(...audienceResolutionInputs(dir), false) : [];
  const base = stageCheckErrors(f, play, dir, completionErrors);
  const agreed = play.deliverable === "workflow" && statesAgreed(play.stage) ? agreedErrors(dir, play.stage, play.idea) : [];
  let errors = [...base, ...agreed];
  if (errors.length) return { errors, notRun };

  // Every existing shared artifact must still parse, whichever stage wrote it.
  const before = Object.fromEntries(SHARED_ARTIFACTS.map((n) => [n, null])) as Record<SharedArtifact, string | null>;
  errors = stageArtifactErrors(dir, before);
  if (errors.length) return { errors, notRun };

  if (play.stage === "plan") {
    if (!existsSync(join(dir, "requirements.json"))) errors = ["requirements.json is missing: Plan may update it, never delete it"];
    else errors = keysLeftBlockedWithoutRuling(f, play);
    if (errors.length) return { errors, notRun };
  }
  if (play.stage === "plan" && play.deliverable === "workflow") {
    errors = [...openPlanErrors(dir), ...decisionErrors(dir, play.deliverable), ...riskErrors(dir), ...testCaseErrors(dir), ...repsPlanErrors(f, play), ...planListErrors(f, play)];
    notRun.push(
      "cited-function reachability for `nobody` steps (needs a Clay read; the engine runs it after Plan)",
      "prerequisite true-reason check (needs a Clay read; the engine runs it after Plan)",
    );
    return { errors, notRun };
  }
  if (play.stage === "spec" && buildsFunction(play.deliverable)) {
    errors = decisionErrors(dir, play.deliverable);
    return { errors, notRun };
  }
  if (play.stage === "spec" && (play.deliverable === "segment" || play.deliverable === "one_off_search")) {
    notRun.push(play.deliverable === "segment" ? "segment count check (needs a Clay read)" : "search size check (needs a Clay read)");
    return { errors, notRun };
  }
  if (play.stage === "build") {
    notRun.push("draft checks against the workflow in Clay and the recorded snapshot (need Clay reads)");
    return { errors, notRun };
  }
  if (play.stage === "verify") {
    notRun.push("run-evidence checks against Clay runs (need Clay reads)");
    return { errors, notRun };
  }
  if (play.stage === "document") errors = madeEventDocErrors(f, play);
  return { errors, notRun };
}

/** What `gw validate` checks: the engine's file-only checks for the play's current stage. */
export function stageCheck(f: Factory, play: PlayState): string[] {
  return stageCheckReport(f, play).errors;
}
