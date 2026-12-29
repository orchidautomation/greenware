import { completeAudienceResolution, validateAudienceResolution } from "./audience-resolution.ts";
import type { Factory } from "./factory.ts";
import { playDir, refString } from "./play.ts";
import { lastRound, loadQuestions } from "./questions.ts";
import type { PlayState } from "./schemas.ts";
import { standingErrors } from "./standing-answers.ts";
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

/** What `gw validate` checks: the play's current stage, plus Research's audience-resolution completion. */
export function stageCheck(f: Factory, play: PlayState): string[] {
  const dir = playDir(f, play);
  const completionErrors = play.stage === "research" ? completeAudienceResolution(...audienceResolutionInputs(dir)) : [];
  return stageCheckErrors(f, play, dir, completionErrors);
}
