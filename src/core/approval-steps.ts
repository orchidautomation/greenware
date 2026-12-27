import { describeSibling, liveSiblingsAtGateB } from "./live-workflows.ts";
import type { Factory } from "./factory.ts";
import { acceptanceWhy, gateBCoverage, gateBStandards, needsReason, notCheckedLine } from "./gates.ts";
import { addressesNamed } from "./kept-addresses.ts";
import { ackableTodos } from "./owed.ts";
import { buildsFunction } from "./pipeline.ts";
import { changesNothing } from "./own-reason.ts";
import { readyReason } from "./ready-reason.ts";
import { requireSubstance, visible } from "./reasons.ts";
import { shownBack } from "./secrets.ts";
import type { PlayState } from "./schemas.ts";
import type { ApprovalStep } from "./setup.ts";

const LEAVE = "Enter with nothing typed leaves without approving";

/**
 * What approving this gate needs besides the word approve, in the order the popup and the board ask: each is one thing
 * the person takes on, given only by typing its word or a reason. The engine's own refusals stay the rule; this only
 * asks before it refuses. A field budget and a saved audience show up only once the approval has read Clay, so the
 * refusal itself carries those two (`StepNeeded`) when the review didn't show them.
 *
 * Gate A asks for nothing here: its review lists everything approving says yes to (gate-asks.ts), and approve answers
 * all of it at once (ORCHID-739). At Gate B this reads Clay for other live workflows.
 */
export function approvalSteps(f: Factory, play: PlayState, gate: "A" | "B"): ApprovalStep[] {
  const workflow = play.deliverable === "workflow";
  const steps: ApprovalStep[] = [];
  if (gate === "A" || (!workflow && !buildsFunction(play.deliverable))) return steps;
  const coverage = gateBCoverage(f, play);
  const open = needsReason(coverage);
  const address = (words: string) => addressesNamed(f, play, [words]).says || null;
  const how = `type accept, or a reason of your own. ${changesNothing("B")} ${LEAVE}`;
  if (coverage.requiresFailedAcceptance) {
    const ready = readyReason("--accept-failed", open["--accept-failed"]);
    steps.push({ key: "failed", lines: [`Failed: ${coverage.failedIds.join(", ")}.`, `Typing accept records: "${ready}".`], ask: `To publish with ${coverage.failedIds.join(", ")} failed, ${how}`, word: null, ready, address, gives: (acceptFailed) => ({ acceptFailed }) });
  }
  if (coverage.requiresAcceptance) {
    const ids = open["--accept-unverified"].join(", ");
    const ready = readyReason("--accept-unverified", open["--accept-unverified"]);
    steps.push({ key: "unverified", lines: [`Not confirmed on real records: ${ids}.`, ...acceptanceWhy(coverage), ...(coverage.notChecked ? [`${notCheckedLine(coverage.notChecked)}.`] : []), `Typing accept records: "${ready}".`], ask: `To publish with ${ids} unverified, ${how}`, word: null, ready, address, gives: (acceptUnverified) => ({ acceptUnverified }) });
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

type Given = ReturnType<ApprovalStep["gives"]>;
/** What two steps give together: a yes to one reason never drops the yes to another. */
export const givenWith = (a: Given, b: Given): Given => ({ ...a, ...b, ...(a.confirmed || b.confirmed ? { confirmed: [a.confirmed ?? [], b.confirmed ?? []].flat() } : {}) });

/** A reason in their own words, shown back: only yes, typed, gives it. */
function shownBackStep(step: ApprovalStep, words: string): ApprovalStep {
  const address = step.address?.(words);
  return {
    key: step.key,
    lines: [`Nothing is approved yet. Your reason: "${shownBack(words, 400)}"`, changesNothing("B"), ...(address ? [address] : []), "To change what goes live, leave without approving, then reject with those words."],
    ask: `Type yes to approve everything shown, with that reason on record. ${LEAVE}`,
    word: "yes",
    gives: () => ({ ...step.gives(words), confirmed: [words] }),
  };
}

/** What a typed reply to a step does: it gives it, asks for a yes to their own words (`confirm`), or says why it does neither. Nothing typed is never a yes. */
export function takeStep(step: ApprovalStep, typed: string): { gives: Given } | { confirm: ApprovalStep } | { problem: string } {
  const text = typed.trim();
  if (step.word !== null) {
    return text.toLowerCase().replace(/[.!]+$/, "") === step.word ? { gives: step.gives(text) } : { problem: `You didn't type "${step.word}", so nothing was approved.` };
  }
  if (step.ready && text.toLowerCase().replace(/[.!]+$/, "") === "accept") return { gives: step.gives(step.ready) };
  try {
    requireSubstance(text, "Your reason");
  } catch (e) {
    return { problem: (e as Error).message };
  }
  return { confirm: shownBackStep(step, text) };
}
