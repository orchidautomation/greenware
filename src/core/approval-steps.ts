import { describeSibling, liveSiblingsAtGateB } from "./live-workflows.ts";
import type { Factory } from "./factory.ts";
import { fieldMapAsk, gateBCoverage, gateBStandards, missingGold } from "./gates.ts";
import { ackableTodos } from "./owed.ts";
import { buildsFunction } from "./pipeline.ts";
import { playDir } from "./play.ts";
import { requireSubstance, visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { type ApprovalStep, loadPrereqs, pendingBuildTodos } from "./setup.ts";

/**
 * What approving this gate needs besides the word approve, in the order the popup and the board ask: each is one thing
 * the person takes on, given only by typing its word or a reason. The engine's own refusals stay the rule; this only
 * asks before it refuses. A field budget and a saved audience show up only once the approval has read Clay, so the
 * refusal itself carries those two (`StepNeeded`).
 *
 * At Gate B this reads Clay for other live workflows. `hash` is the review the person was shown.
 */
export function approvalSteps(f: Factory, play: PlayState, gate: "A" | "B", hash: string | null): ApprovalStep[] {
  const workflow = play.deliverable === "workflow";
  const steps: ApprovalStep[] = [];
  if (!workflow && !buildsFunction(play.deliverable)) return steps;
  if (gate === "A") {
    const gaps = missingGold(f, play);
    if (gaps.length) {
      steps.push({ key: "gold", lines: [`Provide gold data: ${gaps.join("; ")}. Without it, nothing checks the results against known answers.`], ask: "Reason to waive it instead", word: null, gives: (waiveGold) => ({ waiveGold }) });
    }
    if (!workflow) return steps;
    const todos = pendingBuildTodos(f, play);
    if (todos.length) {
      steps.push({ key: "build-todos", lines: todos.map((x) => `Build needs this from you, and stops until it's done: ${x.key}: ${x.what}`), ask: "Type seen to approve and do it before Build gets there", word: "seen", gives: () => ({ ackTodos: todos.map((x) => x.key) }) });
    }
    const tables = loadPrereqs(playDir(f, play))?.existingTables ?? [];
    if (tables.length) {
      steps.push({ key: "tables", lines: [`This play uses tables you already have: ${tables.join(", ")}. A source lets it read the table's rows; a destination is one you import into by hand.`], ask: "Type allow to let it use exactly these", word: "allow", gives: () => ({ allowTables: tables }) });
    }
    const map = hash ? fieldMapAsk(f, play, hash) : null;
    if (map) {
      steps.push({ key: "field-map", lines: map.fields.map((r) => `The plan creates "${r.field}", though ${play.client} already has a field for ${r.concept}. Its reason: ${r.reason}`), ask: "Type duplicate to create it anyway", word: "duplicate", gives: () => ({ waiveFieldMap: map.token }) });
    }
    return steps;
  }
  const coverage = gateBCoverage(f, play);
  if (coverage.requiresFailedAcceptance) {
    steps.push({ key: "failed", lines: [`Failed: ${coverage.failedIds.join(", ")}.`], ask: `Reason to publish with ${coverage.failedIds.join(", ")} failed`, word: null, gives: (acceptFailed) => ({ acceptFailed }) });
  }
  if (coverage.requiresAcceptance) {
    const ids = [...new Set([...coverage.unverifiedIds, ...coverage.waivedHoldoutIds, ...coverage.unverifiedHoldoutIds])].join(", ");
    steps.push({ key: "unverified", lines: [`Not verified: ${ids}.`], ask: `Reason to publish with ${ids} unverified`, word: null, gives: (acceptUnverified) => ({ acceptUnverified }) });
  }
  if (!workflow) return steps;
  const live = liveSiblingsAtGateB(f, play);
  if (live.length) {
    steps.push({ key: "live", lines: [...live.map((s) => `Still published next to this play's workflow: ${describeSibling(s)}`), "Greenware can't unpublish: to replace one, unpublish it in Clay and approve again."], ask: "Type keep to approve with these still live", word: "keep", gives: () => ({ ackLive: live.map((s) => s.id) }) });
  }
  const standards = gateBStandards(f, play);
  if (standards.requiresAck) {
    const why = standards.total ? `None of ${play.client}'s ${standards.total} standards applies to this workflow` : `${play.client} has no standards`;
    steps.push({ key: "standards", lines: [`${why} (who counts as a customer, who never to contact), so nothing checked the workflow against any. To add one first: gw client standard ${play.client}`], ask: "Type no standards to publish without them", word: "no standards", gives: () => ({ ackNoStandards: true }) });
  }
  const owed = ackableTodos(f, play);
  if (owed.length) {
    steps.push({ key: "todos", lines: owed.map((x) => `Still needs you: ${x.key}: ${x.what}. Until then: ${x.without}. Once it's done: ${x.command}`), ask: `Type without to publish without ${owed.length === 1 ? "it" : "them"}`, word: "without", gives: () => ({ ackTodos: owed.map((x) => x.key) }) });
  }
  return steps;
}

/** What a step says, one line for each thing it lists: a line break in a plan's own words can't pass for a line of gw's. */
export const stepLines = (step: ApprovalStep): string[] => step.lines.map(visible);

/** What a typed reply to a step does: it gives it, or says why it doesn't. Nothing typed is never a yes. */
export function takeStep(step: ApprovalStep, typed: string): { gives: ReturnType<ApprovalStep["gives"]> } | { problem: string } {
  const text = typed.trim();
  if (step.word !== null) {
    return text.toLowerCase().replace(/[.!]+$/, "") === step.word ? { gives: step.gives(text) } : { problem: `You didn't type "${step.word}", so nothing was approved.` };
  }
  try {
    requireSubstance(text, "Your reason");
  } catch (e) {
    return { problem: (e as Error).message };
  }
  return { gives: step.gives(text) };
}
