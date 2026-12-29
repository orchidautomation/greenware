import { checkAdvice, ownWords, refuseAdvice } from "./advice.ts";
import { failedOnDisk } from "./failed-checks.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { keepApproved } from "./approved-files.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { confirmedChecks, WEAK, type Weak, weakWords } from "./confirmed.ts";
import { withoutCostCaps } from "./credits.ts";
import { nowIso, readFile, readJson, sha256, StepNeeded, writeAtomic } from "./fsutil.ts";
import { engineSkew, staleEngineMessage } from "./engine-version.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay, setStatus } from "./play.ts";
import { HOLD_ALL, NO_REPS, noteApprovedList, nothingHandedOff, ownerFieldNow, repsBasis, repsReadBack, repsRuling, repsAsShown, repsMovedSincePlan, readRepAnswer, repsSetAside, takeOffNeeded, withoutReps } from "./play-reps.ts";
import { followReps } from "./reps-question.ts";
import { clayList } from "./fix-list.ts";
import { revertGoLive, untestedValues } from "./golive-publish.ts";
import { draftNames, earlierPublishes, refusedDraft, savedReasons } from "./publish-refusal.ts";
import { askedWith } from "./kept-draft.ts";
import { buildsFunction, nextStage, pipelineFor, stageDef } from "./pipeline.ts";
import { canonical, hasFactorySecret, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { type AcceptedByYes, Approval, Contract, Covered, type Deliverable, type FactoryConfig, type PlayState, type StageId, Verification } from "./schemas.ts";
import { holdoutGoldGaps, unverifiedCoverage } from "./coverage.ts";
import { constraintDecisionsIn, constraintFingerprint, type HoldoutsDecision, HOLDOUTS_KEY, holdoutsDecision, holdoutsDecisionLine } from "./decisions.ts";
import { type FieldMap, fieldMapFingerprint, fieldMapIn, loadFieldMap } from "./fields.ts";
import { expectedReplan, hasPlanLimit, replanIssue } from "./replan.ts";
import { reportHash, verifyRows } from "./verify-evidence.ts";
import { auditProblem, auditProblemLine } from "./audited.ts";
import { assertionsWithoutPathNode, goLiveNeedsReplan } from "./upgrade.ts";
import { addReadingQuestion, advisedAnswers, type AnswerRuling, applyRulingAnswers, changeCommand, clearRounds, loadQuestions, questionsMayChange, questionsPrint, type ReadFrom, refuseInStage, refuseUnseenAnswers, rejectPlaceholderAnswers, withLeaseToChange, wordsAgain } from "./questions.ts";
import { bare, bareId, REPS_DECISION, clarifyBasis, type DecisionAction, decisionsText, type DecisionOption, earlierAnswer, gateDecisions, optionNamed, optionsIn, PLANNER_FILE, quotedAside, isPlainYes, SAYS_NO, settledInClarify, yesIsPlain } from "./gate-decisions.ts";
import { agreedAtGate, agreedBasis } from "./agreed.ts";
import { agreedSays, notInPlan } from "./agreed-words.ts";
import { planRisks } from "./plan-risks.ts";
import { askedIn, type Decision, feedbackText, followable, isNumberName, numberName, openInSpec, PLANNER_HEADING, QUESTIONS_HEADING, setsCondition, short } from "./open-decisions.ts";
import { asksToWait, changesWho, classifyReply, isBareAcknowledgement, isGateYes, isPlaceholder, isYes, linesOf, oneLine, quoteArg, rejectPlaceholder, requireSpecific, requireSubstance, rulingAnswers, isSetAside, setAside, unsettled, wordsSetAside, WHAT_IS_WRONG } from "./reasons.ts";
export { setAside } from "./reasons.ts";
import { type Consent, consentsAtA, consentsAtB, type Given, type OpenAtB } from "./consents.ts";
import { costsToApprove, marked } from "./gate-block.ts";
import { audienceMapAtGate, gateReviewLines, type MapAtGate, type ReviewLine } from "./review.ts";
import { blockedRequirements, keysLeftBlockedWithoutRuling, recordPrecedent, type Requirement, unreadableRequirements } from "./requirements.ts";
import { ClayUnavailableError, unansweredCalls } from "../clay/clayx.ts";
import { playDamage } from "./inbox.ts";
import { ledgerNotes } from "./ledger-notes.ts";
import { keepSpent, lostLines } from "./spent-record.ts";
import { withPlayLease } from "./lease.ts";
import { blockedIfOpen, clearUntold, lookFirst, refuseWhileOpen } from "./wait-out.ts";
import { ackableTodos, checkOwedTodos, owedTodos, readDraftValues } from "./owed.ts";
import { applySetup, type ApprovalStep, FieldBudgetError, goLiveProblem, ListChanged, loadPrereqs, loadSetup, missingValues, pendingBuildTodos, type PersonTodo, personTodos, SETUP_REPAIR, setupProblem } from "./setup.ts";
import { recordRecipes } from "./audience-recipes.ts";
import { saysNoPastResults, saysToGoOn, WITHOUT_RESULTS } from "./no-data.ts";
import { askLines, consentAsks, coveredBy, coveredLines, coversNothing, filterMark, type GateAList, gateAList, type GateAsk, missingConsents, noteAudienceChanges, reachMark, rulingsFor, shownFields, withConsents } from "./gate-asks.ts";
import { listedPlanErrors, markedPlanErrors, ONE_VALUE, validateStage } from "./validate.ts";
import { planRows } from "./plan-graph.ts";
import { loadStandards, standardApplies, standardsIn } from "./standards.ts";
import { writeNativeOps } from "./handoff.ts";
import { saveSegment, segmentListErrors } from "./segments.ts";
import { checkSearchSize } from "./searches.ts";
import { startedAgain } from "./same-stop.ts";
import { carryingReviews, kept as keepIfPossible, onceRefused } from "./printed.ts";
import { changesNothing, confirmToken, isConfirmed, type OwnReason, ownReasons, shownBackStep, wholeWords, whys } from "./own-reason.ts";
import { fitsNow, isReady, listChanged, type ReadyFlag, readyFlag, readyReason } from "./ready-reason.ts";
import { type DraftSteps, draftSteps, draftStepLines, type Covered as CoveredReview, comparedSteps, lastReviewHash, neverOnAtPublish, offUnseen, openSteps, neverTurnsOn, staysOffLines } from "./gate-steps.ts";
import { draftDrift, DraftUnread, unknownLists, onlyCutDrift, onlyListFix, rebuildCommand } from "./freeze.ts";
import { approveGoingLive, publishProblem } from "./live-lists.ts";
import { saysGo } from "./earlier-publish.ts";
import { leftByConversion } from "./conversion.ts";
import { leftByPublish, LIVE_ITSELF, liveAtGateB, liveWaysOn } from "./live-version.ts";
import { isDeleted } from "./way-on.ts";
import { goLiveEdits } from "./golive.ts";
import { describeSibling, liveSiblingsAtGateB, recordedLiveItself, recordedLiveSiblings, rewriteLiveItself } from "./live-workflows.ts";
import { changedDecisions, changedParts, COVERS, LINES, MAP_SAYS, mostAtGate, numbersAtGate, onlyRecounted, REP_LIST, SAVED_LISTS, seenAtGate, seenChanged, shownAtGate, shownChanged } from "./shown.ts";
import { decidedChanges, decidedKeys, decidedNow, decidedSinceLines, decidedSincePlan, howToCount } from "./decided.ts";
import { numbersAtGateB } from "./plan-audiences.ts";
import { CUT_COUNTS, type CutCount, cutLine, emptyCuts, expectsNone, loadCutCounts, missingAudiences, previewCuts, utc } from "./cuts.ts";
import { savedLists } from "./list-checks.ts";
import { listChanges, planLists, undecidedAtB } from "./saved-lists.ts";
import { listProblem, listProblems, planSuppressionHashes, suppressionListDrift, suppressionLists } from "./suppression.ts";
import { readSnapshot, recordProblem, shownSnapshot, snapshotMismatch, snapshotOf } from "./snapshot.ts";
import { refuseSecrets, type Vouched, shownBack } from "./secrets.ts";
import { settle } from "./addresses.ts";
import { AddressError, addressRule, type AddressRule, addressesIn, addressesNamed, hidingAddresses, refuseAddresses, refuseBlanks, sameCommand } from "./kept-addresses.ts";
import { flagWords, goOnWords, keptFlags, type TypedFlag, typedWords } from "./typed-flags.ts";
import { workbookProblem } from "./workbook.ts";

/** Artifacts a gate approval is bound to. Changing any of them after approval voids it. */
export const GATE_ARTIFACTS: Record<"A" | "B", string[]> = {
  A: ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json?", "golive.md?", "requirements.json?"],
  B: ["verification.md", "verification.json", "audit.md", "audit.json", "snapshot.json"],
};

/**
 * What Gate A's approval re-checks in the artifacts the person reviewed: the Spec checks, and for a workflow the Plan
 * checks too, with `atGate` so statuses Verify may have written are allowed. Approving refuses while this is non-empty.
 * The real-plan corpus (fixtures/real-plans, test/real-plans.test.ts) runs this same function over every entry.
 */
export function gateAArtifactErrors(dir: string, config: FactoryConfig, play: string, deliverable: Deliverable): string[] {
  const { spec, plan } = gateAStageErrors(dir, config, play, deliverable);
  return [...spec, ...plan];
}

/** gateAArtifactErrors split by stage, so gateAArtifactProblem can say which stage a rejection must go back to. */
function gateAStageErrors(dir: string, config: FactoryConfig, play: string, deliverable: Deliverable): { spec: string[]; plan: string[] } {
  return {
    spec: validateStage("spec", dir, config, play, deliverable, true),
    plan: deliverable === "workflow" ? validateStage("plan", dir, config, play, deliverable, true) : [],
  };
}

/**
 * Gate A of a play that rebuilds a workbook is bound to the workbook as read and to the plan's account of it. Only those
 * plays: a longer list for every play would void the rulings plays in flight already recorded (replanScopeIssue).
 */
const WORKBOOK_ARTIFACTS = ["source-workbook.json", "conversion.json"];

export function gateArtifacts(kind: Deliverable, gate: "A" | "B", workbook: boolean): string[] {
  if (kind === "segment" && gate === "A") return ["spec.md", "segment.json", "segment-count.json"];
  if (kind === "one_off_search" && gate === "A") return ["spec.md", "search.json", "search-size.json"];
  if (buildsFunction(kind)) return gate === "A"
    ? ["spec.md", "contract.json", ...(kind === "routine" ? ["routine.json"] : [])]
    : ["build.json", "verification.md", "verification.json", "snapshot.json"];
  return gate === "A" && workbook ? [...GATE_ARTIFACTS.A, ...WORKBOOK_ARTIFACTS] : GATE_ARTIFACTS[gate];
}

function revisionStage(kind: Deliverable, gate: "A" | "B"): StageId {
  return gate === "B" ? "build" : kind === "workflow" ? "plan" : "spec";
}

export interface GateFingerprint {
  /** The approval hash: every bound artifact plus the Clay mode, workspace, standards and checked decisions. */
  hash: string;
  /** Each bound artifact's own digest (or "missing" or "unreadable" for a required one a rejection hashes), so a mismatch can name what changed. */
  files: Record<string, string>;
}

/** `instead`: what counts as the content of some of the play's files, for a set of them that isn't in its folder yet (approved-files.ts), and as the hash of a list the draft holds (`approvedAsBuilt`). */
export function gateFingerprint(f: Factory, ref: PlayRef, gate: "A" | "B", rejecting = false, instead: Record<string, string> = {}): GateFingerprint {
  const dir = playDir(f, ref);
  const { deliverable, planAsks, workbook } = loadPlay(f, ref);
  const files: Record<string, string> = {};
  const parts = gateArtifacts(deliverable, gate, !!workbook).flatMap((entry) => {
    // A trailing "?" marks an optional artifact: hashed when present, so adding it later voids the approval.
    const optional = entry.endsWith("?");
    const file = optional ? entry.slice(0, -1) : entry;
    const p = join(dir, file);
    const given = instead[file];
    const missing = given === undefined && !existsSync(p);
    if (missing && optional) return [];
    let text: string;
    try {
      text = given ?? readFile(p);
    } catch {
      // Going back approves nothing, so what is lost never holds it up.
      if (rejecting) {
        files[file] = missing ? "missing" : "unreadable";
        return [`${files[file]}: ${file}`];
      }
      throw new FactoryError(`Cannot hash gate ${gate}: ${file} ${missing ? "is missing" : "can't be read"}`);
    }
    // The contract's definitions are what Gate A approves; verdicts written later by the engine are not.
    const part = file === "contract.json" ? `${file}\n${contractDefinitions(text)}` : `${file}\n${text}`;
    // Named apart: what it says about the reps changes with their list (repsBasis), and the reason names that instead.
    files[file] = sha256([gate === "A" && deliverable === "workflow" ? `${file}\n${withoutReps(file, text)}` : part]);
    return [part];
  });
  if (gate === "B" && deliverable === "workflow") {
    // In the form the snapshot records them, so an approval made on an older snapshot still stands. One that isn't the play's
    // own is refused by decideGate and by an approval's own check, so a review of it can still be shown.
    for (const [name, hash] of Object.entries(planSuppressionHashes(f, ref, readSnapshot(f, ref).snap?.suppressionHashes ?? {}))) {
      const held = instead[`suppression/${name}`] ?? hash;
      files[`suppression/${name}`] = held;
      parts.push(`suppression/${name}\n${held}`);
    }
  }
  // All the planner wrote itself is put to the person too. A play without any keeps the hash it had.
  if (gate === "A" && planAsks?.aside) {
    files[PLANNER_FILE] = sha256([planAsks.aside]);
    parts.push(`${PLANNER_FILE}\n${planAsks.aside}`);
  }
  // So are the Clarify answers its decisions name: Gate A shows them, and one the plan keeps isn't asked again.
  const basis = gate === "A" ? clarifyBasis(dir, deliverable, instead) : null;
  if (basis) {
    files["questions.json"] = sha256([basis]);
    parts.push(`clarify\n${basis}`);
  }
  // And how the idea was read, with every question the person settled: Gate A says what became of each. A plan from before
  // it did has no such list, and keeps the hash it had.
  const agreed = gate === "A" && deliverable === "workflow" ? agreedBasis(dir, instead) : null;
  for (const [file, part] of Object.entries(agreed ?? {})) {
    files[file] = sha256([...(files[file] ? [files[file]] : []), part]);
    parts.push(`agreed ${file}\n${part}`);
  }
  // An approval is bound to the Clay mode, the pinned workspace, the client's standards and its machine-checked
  // decisions it was made under. Only `constraint.` decisions enter, so a casual decision never voids a gate.
  parts.unshift(
    refString(ref),
    deliverable,
    gate,
    f.config.clay,
    loadClient(f, ref.client).clayWorkspaceId ?? "",
    canonical(loadStandards(f, ref.client)),
    canonical(constraintFingerprint(f, ref.client)),
    ...fieldMapParts(f, ref, deliverable),
  );
  return { hash: sha256(parts), files };
}

/**
 * The client's field map binds workflow and function approvals (ORCHID-286). A client without one adds nothing,
 * so approvals made before maps existed still stand.
 */
function fieldMapParts(f: Factory, ref: PlayRef, deliverable: Deliverable): string[] {
  if (deliverable !== "workflow" && !buildsFunction(deliverable)) return [];
  const map = fieldMapFingerprint(loadFieldMap(f, ref.client));
  return map.length ? [`fields.yaml\n${canonical(map)}`] : [];
}

/** The concepts whose mapping differs between the live map and the one the play's stages saw; a problem when the snapshot can't be read. */
function fieldMapChanges(f: Factory, ref: PlayRef): { changed: string[]; problem: string | null } {
  const seen = fieldMapIn(playDir(f, ref));
  if (seen.problem) return { changed: [], problem: seen.problem };
  const byConcept = (map: FieldMap) => new Map(fieldMapFingerprint(map).map((e) => [String(e.concept), canonical(e)]));
  const before = byConcept(seen.map);
  const after = byConcept(loadFieldMap(f, ref.client));
  return { changed: [...new Set([...before.keys(), ...after.keys()])].filter((c) => before.get(c) !== after.get(c)).sort(), problem: null };
}

export function gateHash(f: Factory, ref: PlayRef, gate: "A" | "B", rejecting = false, instead?: Record<string, string>): string {
  return gateFingerprint(f, ref, gate, rejecting, instead).hash;
}

/**
 * What a reviewer was shown: the hash they approve with, each artifact's digest, and at Gate A what a yes covers with
 * no word of theirs on it (gate-asks.ts). Kept in the play's gitignored scratch, and signed: an approval that covers
 * anything needs the preview it was shown in. The digests only explain a mismatch. Only the last few are kept.
 */
const GatePreview = z.object({ hash: z.string(), files: z.record(z.string(), z.string()), at: z.string(), covers: Covered.optional(),
  /** The client's decisions as they were then (decided.ts). None in a preview an earlier gw kept. */
  decided: z.record(z.string(), z.string()).optional(),
  /** What it rested on in the client's rep list, for a play that hands work to reps (repsBasis). None in a preview an earlier gw kept. */
  reps: z.string().optional(),
  /** Which field it said a record's owner comes from, in words. */
  ownerField: z.string().nullable().optional(),
  /** Who it said gets each owner's work, so the next screen says who that was. Kept here alone, where git doesn't look. */
  repsShown: z.record(z.string(), z.string()).optional(),
  /** Every number the review gave, as it gave it (shown.ts). */
  numbers: z.record(z.string(), z.string()).optional(),
  /** All it showed besides, part by part (shown.ts). None in a preview an earlier gw kept. */
  seen: z.record(z.string(), z.string()).optional(),
  /** The client's saved opt-out lists as they were then, by fingerprint. None in a preview an earlier gw kept. */
  lists: z.record(z.string(), z.string()).optional(),
  /** The gate hash over those files and the client's settings, when `hash` covers more (Gate B's steps, as Clay shows them). */
  bound: z.string().optional() });
type GatePreview = z.infer<typeof GatePreview>;
export const GatePreviews = z.object({ previews: z.array(GatePreview), mac: z.string().optional() });

const PREVIEW_KEEP = 8;

function previewPath(f: Factory, ref: PlayRef, gate: "A" | "B"): string {
  return join(playDir(f, ref), ".greenware", "gate-preview", `${gate}.json`);
}

function previews(f: Factory, ref: PlayRef, gate: "A" | "B"): GatePreview[] {
  const p = previewPath(f, ref, gate);
  if (!existsSync(p)) return [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = GatePreviews.safeParse(raw);
    return parsed.success && verifyRecord(f.root, raw) ? parsed.data.previews : [];
  } catch {
    return [];
  }
}

/** Whether a review of this play's Gate A that a person was shown had this file. */
export const wasReviewed = (f: Factory, ref: PlayRef, file: string): boolean => previews(f, ref, "A").some((x) => file in x.files);

const UNSEEN = "Gate B: nothing was approved, because you haven't been shown this review yet.";
/** Which review an approval without a hash was about. */
const coveredLine = ({ hash, at }: CoveredReview): string => `This approval covers the Gate B review ${at ? `shown at ${utc(at)}, ` : ""}hash ${hash}`;

/** Keep what a surface has shown, so a refused --expect can name the files that changed. Without the factory's secret nothing is signed, and looking never makes one. */
function keepPreview(f: Factory, ref: PlayRef, gate: "A" | "B", shown: GatePreview): void {
  const kept = previews(f, ref, gate);
  // A view reads this again and again: it writes only what is new.
  if ((kept[0]?.hash === shown.hash && canonical([kept[0].numbers, kept[0].seen]) === canonical([shown.numbers, shown.seen])) || !hasFactorySecret(f.root)) return;
  writeSignedRecord(f, previewPath(f, ref, gate), "gate-preview.json", { previews: [shown, ...kept.filter((x) => x.hash !== shown.hash)].slice(0, PREVIEW_KEEP) });
}

/** The numbers a review gives. Not worth losing the review for. */
function numbersShown(f: Factory, play: PlayState, gate: "A" | "B", map?: MapAtGate): Record<string, string> | undefined {
  try {
    return numbersAtGate(f, play, gate, undefined, map?.print);
  } catch {
    return undefined;
  }
}

/** The plan's audiences that hold another number than in that review. */
function movedSince(read: GatePreview | undefined, now: GateReview): string[] {
  const then = read?.numbers;
  return then ? Object.keys(now.audiences).filter((k) => then[k] !== now.audiences[k]).map((k) => `${k}: ${then[k] ?? "not listed"} → ${now.audiences[k]}`) : [];
}

/** The review an approval is about: the one with the hash it names, else the last one shown on this visit to the gate. */
const reviewRead = (f: Factory, play: PlayState, gate: "A" | "B", expected?: string): GatePreview | undefined =>
  expected === undefined ? previews(f, play, gate).slice(0, 1).find((x) => x.at >= (play.attempts.at(-1)?.endedAt ?? "")) : previews(f, play, gate).find((x) => x.hash === expected);

/** A gate as it stands: what a surface shows, and the hash that approves exactly that. */
export interface GateReview {
  hash: string;
  files: Record<string, string>;
  /** Gate A: the list the person is shown. */
  list: GateAList | null;
  covers: Covered | null;
  /** The client's decisions. The hash holds them. */
  decided: Record<string, string>;
  /** Gate A: the client's rep list as it is, and the question about it (repsBasis). The hash holds it. */
  reps?: string;
  /** The client's saved opt-out lists, by fingerprint. The hash holds them: what a yes says of a list covers no other. */
  lists: Record<string, string>;
  /** Gate B: how many records each audience of the plan holds. The hash holds them. */
  audiences: Record<string, string>;
  /** What the client's audience map says of whom this play leaves out, to show with it. The hash holds it. */
  map: MapAtGate;
  /** Gate B: the draft's steps as Clay showed them for this hash, to show with it. */
  steps?: DraftSteps;
}

/**
 * Read the gate once. The files come first, so one that changes while the list is read gives a hash no approval matches.
 * At Gate A the hash holds what a yes covers too: missing test data, a risk, a filter in Clay can change while every file stays the same.
 * At Gate B it holds the numbers of the plan's audiences, which are counted again on the way there.
 * There it also holds whether the review says that a yes publishes nothing, so a yes to that never counts for one that would.
 * At Gate A of a play that hands work to reps it holds who gets whose work, as the client's list has it.
 * At both it holds what the client's audience map says of whom the play leaves out, but not what it says of other plays (ORCHID-746).
 * At both it holds the client's decisions and saved opt-out lists: a yes says nothing about one made or saved after the
 * review they read. An approval on record is bound to `gateHash` alone, so a later decision never ends one that was
 * applied; it keeps the lists beside it, and Publish looks at them again (saved-lists.ts listsSinceGateB).
 * `read` is the review the person read, when they named it: what the list marks as changed is what changed since that one.
 */
function readGate(f: Factory, ref: PlayRef, gate: "A" | "B", read?: string): GateReview {
  const fp = gateFingerprint(f, ref, gate);
  const seen = gate === "A" ? previews(f, ref, "A") : [];
  const list = gate === "A" ? gateAList(f, loadPlay(f, ref), (seen.find((x) => x.hash === read) ?? seen[0])?.repsShown) : null;
  const covers = list && coveredBy(list);
  const decided = decidedNow(f, ref.client);
  const lists = savedLists(f, ref.client);
  const audiences = gate === "B" ? numbersAtGateB(f, loadPlay(f, ref)) : {};
  const reps = gate === "A" ? repsBasis(f, loadPlay(f, ref)) ?? undefined : undefined;
  const map = audienceMapAtGate(f, loadPlay(f, ref), gate);
  const itself = gate === "B" ? recordedLiveItself(f, ref) : undefined;
  const files = itself ? { ...fp.files, "live-workflows.json": sha256([itself]) } : fp.files;
  const more = [...(covers && !coversNothing(covers) ? [canonical(covers)] : []), ...(Object.keys(decided).length ? [`client decisions\n${canonical(decided)}`] : []), ...(Object.keys(audiences).length ? [`plan audiences\n${canonical(audiences)}`] : []), ...(Object.keys(lists).length ? [`saved opt-out lists\n${canonical(lists)}`] : []), ...(reps ? [`client reps\n${reps}`] : []), ...(map.print ? [`audience map\n${map.print}`] : []), ...(itself ? [`live already\n${itself}`] : [])];
  return { hash: more.length ? sha256([fp.hash, ...more]) : fp.hash, files, list, covers, decided, lists, audiences, map, ...(reps ? { reps } : {}) };
}

/** A review for a person to read. Only one that was `printed` in full counts as shown to them. */
export interface OpenedReview extends GateReview {
  /** Its last line is on the screen: keep it, as it was read then. A kill before this costs one more look. */
  printed(): void;
}

/**
 * Read the gate for a surface that shows it now. Every place that prints an approval, or takes one, goes through here,
 * and calls `printed` after the last line. While Gate B waits this reads the draft's steps from Clay and the hash covers
 * that reading, so the surface shows `steps` and not another one. A pane that only watches never calls this, and neither
 * does a stage: nobody reads what it prints.
 */
export function openReview(f: Factory, ref: PlayRef, gate: "A" | "B"): OpenedReview {
  const { review, record } = readReview(f, ref, gate);
  return { ...review, printed: () => keepIfPossible(record) };
}

/** `openReview` for a view that still has something to show when the gate can't be read: null then. */
export function tryReview(f: Factory, ref: PlayRef, gate: "A" | "B"): OpenedReview | null {
  try {
    return openReview(f, ref, gate);
  } catch {
    return null;
  }
}

function readReview(f: Factory, ref: PlayRef, gate: "A" | "B", read?: string): { review: GateReview; record: () => void } {
  if (gate === "A") followReps(f, ref);
  const play = loadPlay(f, ref);
  const waits = gate === "B" && play.stage === "gate_b" && play.status === "gate";
  if (waits && (process.env.GW_STAGE || process.env.GW_PLAY)) throw new FactoryError("A stage can't open a gate's review: nobody reads what it prints.");
  takeOffNeeded(f, play);
  keepSpent(f, ref); // what this review counts is on record from here on
  const files = readGate(f, ref, gate, read);
  const opened = waits ? openSteps(f, play, files.hash) : null;
  const now: GateReview = opened ? { ...files, hash: opened.hash, steps: opened.list } : files;
  const preview: GatePreview = { hash: now.hash, files: now.files, at: nowIso(), decided: now.decided, lists: now.lists, numbers: numbersShown(f, play, gate, now.map), seen: seenAtGate(f, play, gate), ...(now.covers ? { covers: now.covers } : {}), ...(now.reps ? { reps: now.reps, ownerField: ownerFieldNow(f, play), repsShown: repsAsShown(now.list!.reps) } : {}), ...(opened ? { bound: files.hash } : {}) };
  return {
    review: now,
    record: () => {
      opened?.printed();
      keepPreview(f, ref, gate, preview);
    },
  };
}

/**
 * Run `step`, which records that a to-do is done (the person said so, or Clay shows it), and keep the review they read as the one they
 * read: the gate shows it without that to-do from here on, and the command it printed for both still holds. A review
 * that had changed already, or whose hash changes with this, stays unread. `expected`: the review they named, in place of
 * the last one. `holds`: false when what the step recorded is news to them.
 */
export function stillShown<T>(f: Factory, ref: PlayRef, step: () => T, expected?: string, holds = () => true): T {
  const play = loadPlay(f, ref);
  const gate = play.status !== "gate" ? null : play.stage === "gate_b" ? "B" : play.stage === "gate_a" ? "A" : null;
  const read = gate && previews(f, ref, gate).find((x) => expected === undefined || x.hash === expected);
  const since = () => {
    try {
      return read ? gateChangesSince(f, ref, gate!, read.hash) : null;
    } catch {
      return null; // a gate that can't be read is no review anybody has read
    }
  };
  const held = since()?.same;
  const done = step();
  const now = held && holds() ? since() : null;
  if (read && now && !now.same && now.current === (read.bound ?? read.hash) && !now.files.length && now.rest.every((x) => x === LINES)) {
    keepIfPossible(() => keepPreview(f, ref, gate!, { ...read, seen: seenAtGate(f, loadPlay(f, ref), gate!) }));
  }
  return done;
}

/**
 * Look in the draft for the values the review says nobody has looked for yet, as it says approving does. Once each is
 * found there, only that warning is gone, so the review stays the one they read. One that isn't found is news, and so
 * is one the review said the draft lacks.
 */
function lookForValues(f: Factory, state: PlayState, d: GateDecision): string | null {
  const announced = missingValues(f, state).every((x) => x.how === "unread");
  return readDraftValues(f, state, "human", (note) => stillShown(f, state, note, d.expectedArtifactHash ?? lastReviewHash(f, state), () => announced && !missingValues(f, state).length));
}

/** Gate A's review stays the one they read when this approval counted the plan's audiences again and they only drifted. `counted`: the numbers there were before. */
function keepRecount(f: Factory, state: PlayState, d: GateDecision, counted: Record<string, string>): void {
  const read = previews(f, state, "A").find((x) => d.expectedArtifactHash === undefined || x.hash === d.expectedArtifactHash);
  if (!read?.seen || canonical(numbersShown(f, state, "A") ?? null) === canonical(counted) || !gateChangesSince(f, state, "A", read.hash, counted).same) return;
  const seen = seenAtGate(f, state, "A");
  if (onlyRecounted(read.seen, seen)) keepIfPossible(() => keepPreview(f, state, "A", { ...read, seen }));
}

/** The gate as it stands, kept as shown at once: for a caller that decides by itself and shows nobody anything (a demo, a benchmark, a test). Never for a screen. */
export function reviewGate(f: Factory, ref: PlayRef, gate: "A" | "B"): GateReview {
  const { review, record } = readReview(f, ref, gate);
  record();
  return review;
}

/** `reviewGate`, or null when the gate can't be read. */
export function gateReview(f: Factory, ref: PlayRef, gate: "A" | "B"): GateReview | null {
  try {
    return reviewGate(f, ref, gate);
  } catch {
    return null;
  }
}

/**
 * What changed since the reviewer saw `expected`: the current hash, the files that differ (or that appeared or
 * vanished), the client's decisions and its saved opt-out lists then and now, the plan's audiences that hold another number (Gate B), all else the
 * gate shows otherwise (`rest`), and whether a preview of that hash is on disk. No preview means the files can't be named.
 */
export function gateChangesSince(f: Factory, ref: PlayRef, gate: "A" | "B", expected: string, counted?: Record<string, string>): { current: string; files: string[]; previewFound: boolean; covers: boolean; reps: boolean; ownerField?: string; same: boolean; hashSame: boolean; decided: { then?: Record<string, string>; now: Record<string, string> }; lists: { then?: Record<string, string>; now: Record<string, string> }; moved: string[]; rest: string[]; whole: boolean; map: boolean } {
  const now = readGate(f, ref, gate);
  const preview = previews(f, ref, gate).find((x) => x.hash === expected);
  const ownerField = gate === "A" ? ownerFieldNow(f, loadPlay(f, ref)) : null;
  const files: string[] = [];
  if (preview) {
    for (const name of new Set([...Object.keys(preview.files), ...Object.keys(now.files)])) if (preview.files[name] !== now.files[name]) files.push(name);
  }
  const moved = movedSince(preview, now);
  // Read once, and only when somebody asks: it takes the whole review.
  let compared: ReturnType<typeof seenChanged> | undefined;
  const seen = () => (compared ??= preview?.seen ? seenChanged(preview.seen, seenAtGate(f, loadPlay(f, ref), gate, counted)) : { files: [], rest: [] });
  const hashSame = (preview?.bound ?? expected) === now.hash;
  const covers = !!preview && canonical(preview.covers ?? null) !== canonical(now.covers);
  const map = !!preview?.numbers && (preview.numbers[MAP_SAYS] ?? null) !== now.map.print;
  const reps = !!preview?.reps && preview.reps !== now.reps;
  const from = preview?.ownerField !== undefined && preview.ownerField !== ownerField ? `${ownerField ? `A record's owner comes from ${ownerField} now` : "Nobody knows now which field a record's owner comes from"}${preview.ownerField ? `, and came from ${preview.ownerField} when you reviewed it` : ""}.` : undefined;
  return {
    current: now.hash, previewFound: Boolean(preview), covers, reps, ...(from ? { ownerField: from } : {}), hashSame,
    // The decisions as gw writes them out for a person follow the question about the reps, and the reason names that.
    get files() { return [...new Set([...files, ...seen().files.filter((x) => !(reps && x === NEEDS_RULING))])]; },
    // One an earlier gw showed doesn't say all it showed, so nobody can tell.
    get same() { return hashSame && !!preview?.seen && !seen().files.length && !seen().rest.length; },
    decided: { then: preview?.decided, now: now.decided }, lists: { then: preview?.lists, now: now.lists }, moved, map, whole: !!preview?.seen,
    get rest() { return seen().rest.filter((x) => !moved.includes(x) && !changedDecisions([x]).length && !(covers && x === COVERS) && !(reps && x === REP_LIST) && !(map && x === MAP_SAYS) && !(preview?.lists && x === SAVED_LISTS)); },
  };
}

/** The approved meaning of a contract: assertion definitions without verdict fields, and the decisions put to the person. */
export function contractDefinitions(text: string): string {
  try {
    const raw = JSON.parse(text);
    const c = Contract.parse(raw);
    const assertions = JSON.stringify(c.assertions.map(({ id, statement, kind, evidence, tool, threshold, pathNode }) => ({ id, statement, kind, evidence, tool, threshold, pathNode })));
    // A function's or routine's decisions are approved with it. A contract without any keeps the hash it had.
    return raw.decisions === undefined ? assertions : `${assertions}\n${canonical(raw.decisions)}`;
  } catch {
    return text;
  }
}

export function approvalPath(f: Factory, ref: PlayRef, gate: "A" | "B"): string {
  return join(playDir(f, ref), "approvals", `${gate}.json`);
}

export function loadApproval(f: Factory, ref: PlayRef, gate: "A" | "B"): Approval | null {
  const p = approvalPath(f, ref, gate);
  if (!existsSync(p)) return null;
  // A file cut short, emptied or of another shape is no approval; gateApprovalProblem says so for this play.
  const raw = readRecord(p);
  // Approvals sit in the agent's working folder: only engine-signed ones count.
  if (!raw || !verifyRecord(f.root, raw)) return null;
  const a = Approval.safeParse(raw);
  return a.success ? a.data : null;
}

/** What failed in the report an older gw accepted, for a play that has no record of it (failed-checks.ts). */
export const earlierFailures = (f: Factory, play: PlayState): PlayState["failedChecks"] => failedOnDisk(f, play, loadApproval(f, play, "A")?.at);

/**
 * What changes on a play that lets go of its accepted report. What failed in it is read first, because that takes the
 * plan's approval, the draft and the report's hash as they are. `replace` then deletes or replaces any of those: give it
 * here, never before, so no way back can lose a failure. It is on record before that, for a gw killed right after it.
 */
export function letReportGo(f: Factory, play: PlayState, replace?: () => void): Pick<PlayState, "failedChecks" | "verifiedReportHash" | "auditedHashes"> {
  const failedChecks = earlierFailures(f, play);
  if (replace) {
    if (failedChecks && !play.failedChecks) savePlay(f, { ...loadPlay(f, play), failedChecks });
    replace();
  }
  return { failedChecks, verifiedReportHash: undefined, auditedHashes: undefined };
}

/** A JSON object from disk, or null when the file can't be read as one. */
function readRecord(path: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function currentApproval(f: Factory, ref: PlayRef, gate: "A" | "B", instead?: Record<string, string>): Approval | null {
  try {
    const a = loadApproval(f, ref, gate);
    if (!a || a.gate !== gate || a.decision !== "approved" || a.artifactHash !== gateHash(f, ref, gate, false, instead)) return null;
    if (gate === "A" && loadPlay(f, ref).deliverable === "workflow") {
      // The ids in setup.json were created in one mode and workspace; an approval made under another doesn't cover them.
      const setup = loadSetup(f, ref);
      if (!setup || setup.mode !== f.config.clay || (setup.workspaceId ?? null) !== (loadClient(f, ref.client).clayWorkspaceId ?? null)) return null;
    }
    if (!a.tableConsent && gate === "A" && loadPlay(f, ref).deliverable === "workflow" && loadPrereqs(playDir(f, ref))?.existingTables.length) return null;
    if (a.tableConsent && (a.tableConsent.play !== refString(ref) || a.tableConsent.mode !== f.config.clay || a.tableConsent.workspaceId !== loadClient(f, ref.client).clayWorkspaceId)) return null;
    return a;
  } catch {
    return null;
  }
}

export const STALE_GATE_B = "Gate B's approval no longer counts: ";

/** Gate B was approved, and a file its approval covers isn't as it was. Publish never goes by the new one, and a retry stops here again. */
function staleGateB(f: Factory, ref: PlayRef, reopen: string): string {
  const play = loadPlay(f, ref);
  if (play.deliverable !== "workflow" || play.stage !== "publish") return `Gate B is not approved for the current artifacts (the verified artifacts changed after approval); review and approve again${reopen}`;
  const why = auditProblem(f, play)?.why;
  return `${STALE_GATE_B}${why ?? "a file it covers changed after it"}. To have the draft built, verified and audited again, and then approve that: gw reopen ${refString(ref)} --gate B --comment "the reviewed files changed after the approval: change nothing in the draft, and run the tests again"`;
}

/**
 * Gate B's approval when nothing but a saved opt-out list that the draft holds changed since: it is of that draft, with
 * the lists Build put in. Nothing may be published on it. Only the tested values may go back into the draft.
 */
export const approvedAsBuilt = (f: Factory, ref: PlayRef): Approval | null =>
  currentApproval(f, ref, "B", Object.fromEntries(Object.entries(readSnapshot(f, ref).snap?.suppressionHashes ?? {}).map(([name, hash]) => [`suppression/${name}`, hash])));

/**
 * Why a gate's approval doesn't count, in words that name the actual cause, for when `currentApproval` returns null:
 * an engine-signed file that fails its signature (approvals/<gate>.json, or setup.json for a workflow's Gate A) is
 * named as one, never blamed on a changed spec, contract or plan. Diagnosis only: `currentApproval` decides.
 */
export function gateApprovalProblem(f: Factory, ref: PlayRef, gate: "A" | "B"): string {
  const where = refString(ref);
  const file = `approvals/${gate}.json`;
  const p = approvalPath(f, ref, gate);
  // Without the factory's secret the play can't be read either, and the missing secret is what to say.
  const at = hasFactorySecret(f.root) ? loadPlay(f, ref).stage : null;
  // Said with its command: a retry finds the same approval, so it only stops there again. At Gate B neither a retry nor a reopening is taken.
  const waysBack = (why: string) => (at === "gate_b" ? (gate === "A" ? backToGateA(loadPlay(f, ref), why) : `gw reject ${where} --gate B${loadPlay(f, ref).deliverable === "workflow" ? " --to build" : ""} --comment "${why}"`) : `gw reopen ${where} --gate ${gate} --comment "${why}"`);
  const reopen = `: ${waysBack("<what to re-check>")}`;
  const goOn = at === "gate_b" ? "approve Gate B" : `gw retry ${where}`;
  if (!existsSync(p)) return `Gate ${gate} isn't approved (no ${file}); review and approve it${reopen}`;
  const raw = readRecord(p);
  if (!raw) {
    return `${where}: ${file} is empty, cut short or not JSON, so Gate ${gate} counts as not approved. Restore the file from git, then ${goOn}; or review and approve again: ${waysBack(`approve again, ${file} was damaged`)}`;
  }
  if (!verifyRecord(f.root, raw)) {
    return `${unverifiedRecordProblem(f.root, file)}, so the engine ignores it and Gate ${gate} no longer counts. ${
      hasFactorySecret(f.root) ? `Undo the edit (restore what was changed), then ${goOn}; or review and approve Gate ${gate} again${reopen}` : `Copy the original .greenware/secret in (see above), then gw retry ${where}`
    }`;
  }
  const workflowA = gate === "A" && loadPlay(f, ref).deliverable === "workflow";
  // snapshot.json is engine-signed and one of Gate B's artifacts: a hand edit there is a broken signature too.
  if (gate === "B" && existsSync(join(playDir(f, ref), "snapshot.json"))) {
    let snap: unknown = null;
    try {
      snap = JSON.parse(readFile(join(playDir(f, ref), "snapshot.json")));
    } catch {}
    if (!snap || typeof snap !== "object" || Array.isArray(snap) || !verifyRecord(f.root, snap as Record<string, unknown>)) {
      return `${unverifiedRecordProblem(f.root, "snapshot.json")}, so the engine ignores it and Gate B no longer counts. ${
        hasFactorySecret(f.root)
          ? `Undo the edit (restore what was changed), then gw retry ${where}; or have Build record it again${reopen}`
          : `Copy the original .greenware/secret in (see above), then gw retry ${where}`
      }`;
    }
    const { problem } = readSnapshot(f, ref);
    if (problem) return snapshotMismatch(f, ref, problem);
  }
  const setup = workflowA ? setupProblem(f, ref) : null;
  if (setup) return `${setup}, so the engine ignores it and Gate A no longer counts. ${hasFactorySecret(f.root) ? SETUP_REPAIR(where, setup) : `Copy the original .greenware/secret in (see above), then gw retry ${where}`}`;
  const a = Approval.safeParse(raw);
  if (!a.success || a.data.gate !== gate) return `${file} isn't a Gate ${gate} approval this version of gw reads; review and approve Gate ${gate} again${reopen}`;
  if (a.data.decision !== "approved") return `Gate ${gate} was ${a.data.decision === "rejected" ? "rejected" : "not approved"}; review and approve it${reopen}`;
  let changed = true;
  try {
    changed = a.data.artifactHash !== gateHash(f, ref, gate);
  } catch {}
  if (changed) {
    let fieldMap: string[] = [];
    try {
      const kind = loadPlay(f, ref).deliverable;
      if (gate === "A" && (kind === "workflow" || buildsFunction(kind))) fieldMap = fieldMapChanges(f, ref).changed;
    } catch (e) {
      return `${(e as Error).message} Gate ${gate} can't be checked until then.`;
    }
    if (fieldMap.length) {
      return `The client's field map changed since Gate A was approved (${fieldMap.map((c) => `fields.${c}`).join(", ")}), so the approval no longer counts. Reopen it so the plan is written against the new map: ${waysBack("<what changed>")}`;
    }
    if (gate === "B") {
      const changedLists = suppressionListDrift(f, ref, snapshotOf(f, ref)?.suppressionHashes);
      if (changedLists.length) {
        return `Suppression list${changedLists.length === 1 ? "" : "s"} changed after Build (${changedLists.join(", ")}), so Gate B's approval no longer counts. Rebuild with the updated list: ${at === "gate_b" ? `gw reject ${where} --gate B --to build` : `gw reopen ${where} --gate B`} --comment "rebuild with updated suppression list"`;
      }
    }
    return gate === "A"
      ? `Gate A approval is missing or the approved spec, contract or plan changed since; review and approve again${reopen}`
      : staleGateB(f, ref, reopen);
  }
  if (workflowA) {
    const s = loadSetup(f, ref);
    if (!s) return `setup.json is missing, so Gate A's prerequisites aren't recorded; review and approve Gate A again${reopen}`;
    if (s.mode !== f.config.clay || (s.workspaceId ?? null) !== (loadClient(f, ref.client).clayWorkspaceId ?? null)) {
      return `Gate A was approved under another Clay mode or workspace (setup.json: ${s.mode ?? "?"}, ${s.workspaceId ?? "no workspace"}); review and approve Gate A again${reopen}`;
    }
  }
  return `Gate ${gate}'s approval no longer covers this play (its table consent or Clay workspace changed); review and approve Gate ${gate} again${reopen}`;
}

/** True only when the gate was approved AND the reviewed artifacts are unchanged since. */
export function isGateApproved(f: Factory, ref: PlayRef, gate: "A" | "B"): boolean {
  return currentApproval(f, ref, gate) !== null;
}

export interface GateDecision {
  gate: "A" | "B";
  decision: "approved" | "rejected";
  by?: string;
  comment?: string;
  allowTables?: string[];
  /** Gate A rejections only: authorize the replan within the ruling's recorded artifact scope. */
  approveReplan?: boolean;
  waiveFieldBudget?: string;
  /** The popup and the board read words beside the review, on the same screen: a refusal there doesn't print it again. Their approval itself never says this. */
  onScreen?: boolean;
  /** Gate A workflow approval only: the token for the plan's new fields that duplicate mapped client fields. */
  waiveFieldMap?: string;
  /** A rejection's destination: Gate A takes decompose, research, spec or plan (workflow; native routes decompose or spec), Gate B plan, build or verify. */
  to?: string;
  /** Gate A rejections only: the questions its `Qn: …` lines were read from. Needed once the play's idea was read again. */
  readFrom?: ReadFrom;
  /** Gate B workflow rejection only: test-data row ids Verify must re-run (checked against the draft's test dataset). */
  rows?: string[];
  waiveGold?: string;
  acceptUnverified?: string;
  /** Gate B approval only: the reason to publish with assertions that failed and were accepted. */
  acceptFailed?: string;
  /** Gate B approval only: workflow ids the person knows stay published next to this play's. */
  ackLive?: string[];
  /** Gate B approval only: `PersonNeeded.shown`, once a person at a terminal said yes to the opt-out lists nobody could check. */
  agreed?: string;
  /** Gate B workflow approval only: acknowledge publishing with zero applied client standards (ORCHID-439). */
  ackNoStandards?: boolean;
  /** Set by a standing `--approve` ruling: the ruling is already in feedback/, so it isn't written there again. */
  byRuling?: boolean;
  /** Set by pickUp: the signed approval gw was stopped in the middle of applying. Its words were checked for secrets when they were given. */
  recorded?: Approval;
  /** What `--max-fanout` was given. Accepted so old commands still work, and ignored: runs are sized from measured cost (ORCHID-740). */
  maxFanout?: number;
  /** Workflow approvals. Gate A: the person-owned to-dos Build needs that the person has seen (done, or Build stops on them). Gate B: the ones they publish without. */
  ackTodos?: string[];
  /** Gate A workflow approval only: saved audiences the person lets this approval change to the reviewed filter. */
  updateAudiences?: string[];
  /** Gate A of a workflow, approved or rejected: saved opt-out lists the person says don't apply to this play. */
  withoutLists?: string[];
  /**
   * `--as-is`: approve exactly what the gate shows; the words that aren't a yes or a ruling go on record and change
   * nothing. The only way free text sits on an approval, and only ever the person's own say. A list, from the popup and
   * the board, covers exactly the words the person was shown and let stand, never ones typed after that.
   */
  asIs?: boolean | string[];
  /**
   * The person's second yes to a reason in their own words, after it was shown back (own-reason.ts): the value of
   * `--confirm`, or, from the popup and the board, exactly the words they were shown and typed yes to. gw's own reasons need none.
   */
  confirmed?: string | string[];
  /** Lines the person approving should see as Gate A applies: replaced filters, both counts, a boundary tolerance. */
  report?: (line: string) => void;
  /** Called once Gate B is approved without a hash: which review that covered, to say after the decision. Without this it goes to `report`. */
  covered?: (line: string) => void;
  /** Called once an approval with a comment is recorded: what the comment does, for `--json`. The same sentence goes to `report`. */
  commented?: (c: ApprovalComment) => void;
  /** Called once an approval is recorded over a ledger that lost records: what the gate said of it, for `--json`. The same lines go to `report`. */
  ledgerSaid?: (notes: string[]) => void;
  /** Called once a rejection is recorded: what became of each answer (`Q1: …`) in its comment, for `--json`. The same sentences go to `report`. */
  answered?: (a: AnswerRuling[]) => void;
  /** `--not-a-secret`: the words kept with this decision were read, and hold no password or key. Never covers a known key. */
  vouched?: Vouched;
  /** The gate hash the reviewer was shown (`gw show`, the Herdr popup): refuse if the artifacts moved since. */
  expectedArtifactHash?: string;
}

/** Decisions only the person can make before Gate A passes: the planner's open questions and blocked requirements. */
export interface PendingRulings {
  /** The planner's questions as text: written from the plan's decisions, or needs-ruling.md as an older plan left it. */
  needsRuling: string | null;
  blocked: Requirement[];
  /** Why requirements.json exists but can't be read: it can hide blocked requirements, so the person rules on it. */
  unreadable?: string | null;
  /** Source or suppression cuts that match no records right now (audience-counts.json) and that the plan expected some of: the person rules on running with none. */
  emptyCuts?: CutCount[];
}

export function pendingRulings(f: Factory, ref: PlayRef): PendingRulings {
  const dir = playDir(f, ref);
  const p = join(dir, NEEDS_RULING);
  const play = loadPlay(f, ref);
  const asked = gateDecisions(dir, play.deliverable, play.planAsks?.aside);
  const text = asked.length ? decisionsText(asked, play.planAsks?.aside).trim() : existsSync(p) ? readFileSync(p, "utf8").trim() : "";
  return { needsRuling: text || null, blocked: blockedRequirements(dir), unreadable: unreadableRequirements(dir, Boolean(play.blockedAtResearch?.length)), emptyCuts: emptyCuts(loadCutCounts(dir)).filter((c) => !expectsNone(c)) };
}

/** Something Gate A left open, with what a ruling on it starts with. */
export interface OpenDecision extends Pick<Decision, "name" | "question" | "recommendation" | "quoted" | "follow" | "numberedBy"> {
  /** False for one that another answers: a blocked requirement the planner's question is titled with. */
  asked: boolean;
  /** The other name the same decision goes by, when there is exactly one. */
  alsoBy?: string;
  /** For one the plan holds as data: what else a ruling on it can start with (its id, the requirement it settles), and the options it offers. */
  keys?: string[];
  options?: DecisionOption[];
  /** What the person said about it in Clarify, and what the plan changes. */
  earlier?: string;
  /** It is about all the planner wrote itself (`planAsks.aside`): only a plain yes, or words the person lets stand once gw has shown them back, answers it. */
  planners?: true;
}

/**
 * Every decision Gate A leaves to the person, each on its own: the planner's questions, the blocked requirements, the
 * empty audience cuts, and a function's or routine's open decisions. An approval has to answer all of them. A plan's
 * `decisions` are taken as they are; text is read for questions only in a play that has none (gate-decisions.ts).
 */
export function openDecisions(f: Factory, ref: PlayRef, pending: PendingRulings = pendingRulings(f, ref)): OpenDecision[] {
  const play = loadPlay(f, ref);
  const data = gateDecisions(playDir(f, ref), play.deliverable, play.planAsks?.aside);
  const questions = data.length || !pending.needsRuling ? [] : askedIn(pending.needsRuling);
  const mentions = (title: string, key: string) => new RegExp(`(?<![\\w.])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w]|\\.\\w)`).test(title);
  const blocked = pending.blocked.filter((r) => !data.some((d) => d.settles?.key === r.key)).map((r) => ({ r, by: questions.find((q) => mentions(q.title, r.key)) }));
  const keys = [
    ...blocked.map(({ r, by }) => ({ name: r.key, question: oneLine(r.need), recommendation: oneLine(r.recommendation) || null, quoted: /\brecommend/i.test(r.recommendation), follow: Boolean(oneLine(r.recommendation)) && followable(oneLine(r.recommendation), /\brecommend/i.test(r.recommendation)), asked: !by, alsoBy: by?.name })),
    ...(pending.unreadable ? [{ name: UNREADABLE, question: `can't be read (${oneLine(pending.unreadable)}), so blocked requirements may be hidden`, recommendation: null, follow: false, asked: true }] : []),
    ...keysLeftBlockedWithoutRuling(f, ref).map((name) => ({ name, question: "was blocked after Research and is no longer, and no ruling of yours names it", recommendation: null, follow: false, asked: true })),
    ...(pending.emptyCuts ?? []).map((c) => ({ name: c.name, question: cutLine(c), recommendation: null, follow: false, asked: true })),
  ];
  const spec = join(playDir(f, ref), "spec.md");
  const inSpec = !data.length && buildsFunction(play.deliverable) && existsSync(spec) ? openInSpec(readFileSync(spec, "utf8")) : [];
  /** An id names its decision only where it can't be read as a number, or as something else that is open. */
  const canName = (id: string) => !numberedAs(`${id}: x`) && !THE_REST.test(id) && !keys.some((k) => k.name === id);
  return [
    ...data.map((d): OpenDecision => ({
      name: d.name,
      // Every owner the reps question is about has to be on screen to be answered.
      question: `${d.id === REPS_DECISION ? d.question : short(d.question)}${d.settles ? ` (settles ${d.settles.key}: ${short(d.settles.need)})` : ""}`,
      // Never cut short: `all as recommended` on this list says yes to exactly this text.
      recommendation: d.pick && d.pick.what,
      follow: d.follow,
      asked: true,
      keys: [...(d.id && d.typed && canName(d.id) ? [d.id] : []), ...(d.settles ? [d.settles.key] : [])],
      options: d.options,
      ...(d.clarify ? { earlier: earlierAnswer(d)! } : {}),
      ...(d.planners ? { planners: true as const } : {}),
    })),
    ...[...questions, ...inSpec].map((q) => {
      const titled = blocked.filter((b) => b.by === q);
      const printed = titleName(q.question);
      const only = printed && !titled.length && canName(printed) && [...questions, ...inSpec].filter((x) => titleName(x.question)?.toLowerCase() === printed.toLowerCase()).length === 1;
      return { name: q.name, question: q.question, recommendation: q.recommendation, quoted: q.quoted, follow: q.follow, numberedBy: q.numberedBy, asked: true, alsoBy: titled.length === 1 ? titled[0]!.r.key : undefined, ...(only ? { keys: [printed] } : {}) };
    }),
    ...keys.filter((k, i) => keys.findIndex((x) => x.name === k.name) === i),
  ];
}

/** The name a question's text starts with, where the planner gave it one: `icp-or-wins: Seed from …`. */
const titleName = (question: string): string | null => /^["'`*]*([a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+)["'`*]*\s*(?::|\s[-–—]\s|$)/i.exec(question)?.[1] ?? null;

/** What a ruling on a requirements.json nobody can read starts with. */
const UNREADABLE = "requirements.json";
/** `2. Keep the EU rows?`, `consent.eu: Legal basis for EU`. */
const decisionText = (d: OpenDecision) => (isNumberName(d.name) ? `${d.name}. ${d.question}` : d.question.startsWith("was ") || d.question.startsWith("can't ") ? `${d.name} ${d.question}` : `${d.name}: ${d.question}`);
/** With nothing to take as recommended, what can be answered by name stands beside the question. */
const withoutOne = (d: OpenDecision) => { const named = (d.options ?? []).filter((o) => o.id); return `no recommendation${named.length ? `; besides that, you can answer ${named.map((o) => `${o.id}: ${short(o.what)}`).join(", or ")}` : ""}`; };
export const decisionLine = (d: OpenDecision) => `${decisionText(d)} (${d.recommendation === null ? withoutOne(d) : d.quoted ? `the planner wrote: "${d.recommendation}"` : `recommended: ${d.recommendation}`})`;

/** The questions gw numbered itself, for Gate A to show beside the file: null when the file's own numbers name each one. */
export function ownNumbers(open: OpenDecision[]): { why: string; lines: string[] } | null {
  const by = open.find((d) => d.numberedBy)?.numberedBy;
  if (!by) return null;
  const why = by === "repeated" ? "The file uses a number more than once, so gw numbered its questions as listed here. Rule on them by these numbers" : "The file doesn't number every question, so gw did, as listed here. Rule on them by these numbers";
  return { why, lines: open.filter((d) => isNumberName(d.name)).map(decisionLine) };
}

export function hasPendingRulings(r: PendingRulings): boolean {
  return Boolean(r.needsRuling) || r.blocked.length > 0 || Boolean(r.unreadable) || Boolean(r.emptyCuts?.length);
}

function describePending(r: PendingRulings, open: OpenDecision[] = []): string {
  const parts: string[] = [];
  if (r.needsRuling) parts.push("the planner's questions in needs-ruling.md");
  if (r.unreadable) parts.push(`requirements.json, which can't be read (${r.unreadable}) and can hide blocked requirements`);
  if (r.blocked.length) parts.push(`${r.blocked.length} blocked requirement${r.blocked.length === 1 ? "" : "s"} (${r.blocked.map((x) => x.key).join(", ")})`);
  if (r.emptyCuts?.length) parts.push(`${r.emptyCuts.length} audience cut${r.emptyCuts.length === 1 ? "" : "s"} with no records (${r.emptyCuts.map(cutLine).join("; ")})`);
  const inSpec = r.needsRuling ? [] : open.filter((d) => isNumberName(d.name));
  if (inSpec.length) parts.push(`the spec's open decisions (${inSpec.map((d) => d.name).join(", ")})`);
  const named = [...r.blocked.map((x) => x.key), ...(r.emptyCuts ?? []).map((c) => c.name), UNREADABLE];
  const left = open.filter((d) => !isNumberName(d.name) && !named.includes(d.name));
  if (left.length) parts.push(`${left.map((d) => d.name).join(", ")}, blocked after Research and no longer`);
  return parts.join(" and ");
}

/** Holdouts the contract names whose gold data the client doesn't have, whatever the client decided. */
function goldGaps(f: Factory, ref: PlayRef): string[] {
  const contract = readJson(join(playDir(f, ref), "contract.json"), Contract);
  return holdoutGoldGaps(clientDir(f, ref.client), contract.assertions);
}

/** Gold data Gate A still needs a --waive-gold for: none while the client's standing `verify.holdouts` "none" decision is in force. */
export function missingGold(f: Factory, ref: PlayRef): string[] {
  return holdoutsDecision(f, ref.client) ? [] : goldGaps(f, ref);
}

/** The client's standing "no holdouts" decision when this play's holdouts lack gold data and the decision covers them, or null. */
export function holdoutsCoveredByDecision(f: Factory, ref: PlayRef): HoldoutsDecision | null {
  const d = holdoutsDecision(f, ref.client);
  if (!d || !existsSync(join(playDir(f, ref), "contract.json"))) return null;
  try {
    return goldGaps(f, ref).length ? d : null;
  } catch {
    return null;
  }
}

/**
 * What Gate B approval must be told about. A check confirmed by nothing, only by a step test, or by something nobody can
 * vouch for needs a person's reason, one for all of them (ORCHID-782); so does a holdout that never passed, unless the client's
 * standing decision covers it. Those covered ones still count toward maxUnverifiedShare, and a failed assertion that was
 * accepted needs its own reason. `requiresAcceptance` is what needs --accept-unverified.
 */
export function gateBCoverage(f: Factory, ref: PlayRef) {
  const dir = playDir(f, ref);
  const report = readJson(join(dir, "verification.json"), Verification);
  const judged = withoutCostCaps(f, ref, report.verdicts);
  const coverage = unverifiedCoverage(judged.length ? judged : report.verdicts, f.config.maxUnverifiedShare);
  const gateA = loadApproval(f, ref, "A");
  const contractPath = join(dir, "contract.json");
  const holdouts = existsSync(contractPath) ? readJson(contractPath, Contract).assertions.filter((a) => a.kind === "holdout") : [];
  const verdictFor = (id: string) => report.verdicts.find((v) => v.id === id);
  // Gate A went ahead without gold data: on a person's reason, on their plain yes, or on the client's standing decision.
  const gateAWaived = Boolean(gateA?.waiveGold || gateA?.holdoutsDecision || gateA?.acceptedByYes?.some((x) => x.kind === "gold"));
  // Only the holdouts whose data was missing then and still is. Any other one's check had data, so its own result is what counts. An approval from before that was recorded goes by what is missing now.
  const lacking = gateAWaived ? withoutGold(f, ref) : [];
  const waived = holdouts.filter((a) => lacking.includes(a.id) && (gateA!.missingGold?.includes(a.id) ?? true));
  const notPassedWaived = waived.filter((a) => verdictFor(a.id)?.status !== "passed").map((a) => a.id);
  // While the client's decision stands, those holdouts alone need no reason; revoked, they need one again. They
  // still count toward maxUnverifiedShare, and a failed one still needs --accept-failed.
  const standing = notPassedWaived.length ? holdoutsDecision(f, ref.client) : null;
  const waivedHoldoutIds = standing ? [] : notPassedWaived;
  // A failed verdict is a result.
  const notCheckedIds = notPassedWaived.filter((id) => verdictFor(id)?.status !== "failed");
  // Approved on their plain yes: words they typed first and set aside, or let stand, are no reason, and Gate B still shows them.
  const because = gateA?.waiveGold;
  // gw's own words for going ahead without that data are no reason of theirs either.
  const wrote = because ? (because === WITHOUT_RESULTS ? wroteBeside(gateA.comment) : "") : gateA?.acceptedByYes?.some((x) => x.kind === "gold") ? wroteBeside(gateA.comment) : "";
  const notChecked: NotChecked | null = !notCheckedIds.length ? null : wrote ? { ids: notCheckedIds, wrote } : because ? { ids: notCheckedIds, because } : null;
  // ORCHID-244: any holdout that did not verify (even when gold was supplied at Gate A, e.g. thin gold) still
  // needs a person's reason on record before publishing. Failed holdouts are already gated by --accept-failed.
  const unverifiedHoldouts = holdouts
    .filter((a) => !waived.includes(a))
    .map((a) => ({ id: a.id, verdict: verdictFor(a.id) }))
    .filter(({ verdict }) => verdict?.status !== "passed" && verdict?.status !== "failed")
    .map(({ id, verdict }) => ({ id, evidence: verdict?.evidence ?? "no verdict recorded" }));
  const unverifiedHoldoutIds = unverifiedHoldouts.map((h) => h.id);
  const by = confirmedChecks(f, ref)?.by;
  const weak: Weak = { step_test: by?.step_test ?? [], file: by?.file ?? [], copied: by?.copied ?? [], unread: by?.unread ?? [] };
  const excusedHoldoutIds = standing ? notPassedWaived : [];
  const exceedsShare = coverage.requiresAcceptance && coverage.unverifiedIds.length > 0;
  return {
    ...coverage,
    weak,
    waivedHoldoutIds,
    /** What the person said at Gate A about having no past results, for the checks that then didn't pass. */
    notChecked,
    unverifiedHoldouts,
    unverifiedHoldoutIds,
    excusedHoldoutIds,
    holdoutsDecision: standing,
    exceedsShare,
    requiresAcceptance: exceedsShare || (by?.unverified ?? []).some((id) => !excusedHoldoutIds.includes(id)) ||
      waivedHoldoutIds.length > 0 || unverifiedHoldoutIds.length > 0 || WEAK.some((k) => weak[k].length > 0),
    requiresFailedAcceptance: coverage.failedIds.length > 0,
  };
}

/** Checks that had no data, with the person's reason for that, or what else they wrote at Gate A when they gave none. */
export type NotChecked = { ids: readonly string[] } & ({ because: string } | { wrote: string });

/** What Gate B says of checks a person went ahead without at Gate A, in the words they gave. */
export const notCheckedLine = (x: NotChecked): string =>
  "because" in x && oneLine(x.because) === WITHOUT_RESULTS ? `Not checked, because you went ahead without past results (${x.ids.join(", ")})` : `Not checked against past results${"because" in x ? `, because "${oneLine(x.because)}"` : `: Gate A was approved with no reason given. Written there: "${oneLine(x.wrote)}"`} (${x.ids.join(", ")})`;

/** What a Gate A comment says beside a yes and the answers to its decisions, words set aside included. */
const wroteBeside = (comment: string | undefined): string =>
  linesOf(comment ?? "").map((line) => wordsSetAside(line) ?? line).filter((line) => !isGateYes(line, "A") && !takesRecommendations(line) && !numberedAs(line)).join("; ");

/**
 * Which of the client's standards apply to this workflow's plan (ORCHID-439). Publishing with zero applied
 * standards is allowed only when the person explicitly passes --ack-no-standards at Gate B.
 */
export function gateBStandards(f: Factory, ref: PlayRef): { total: number; applied: string[]; requiresAck: boolean } {
  const standards = loadStandards(f, ref.client);
  const planPath = join(playDir(f, ref), "plan.md");
  const planText = existsSync(planPath) ? readFileSync(planPath, "utf8") : "";
  const applied = standards.filter((s) => standardApplies(planText, s.key)).map((s) => s.key);
  return { total: standards.length, applied, requiresAck: applied.length === 0 };
}

type AcceptanceCoverage = Pick<ReturnType<typeof gateBCoverage>, "total" | "unverifiedIds" | "failedIds" | "waivedHoldoutIds" | "unverifiedHoldouts" | "weak">;

/** Every check the one --accept-unverified reason covers. */
export const acceptanceIds = (c: AcceptanceCoverage): string[] =>
  [...new Set([...c.unverifiedIds, ...c.waivedHoldoutIds, ...c.unverifiedHoldouts.map((h) => h.id), ...WEAK.flatMap((k) => c.weak[k])])];

/** Why Gate B asks for that reason: each check by name first, then what Verify wrote of a holdout, which can be long. */
export function acceptanceWhy(c: AcceptanceCoverage): string[] {
  const waived = c.waivedHoldoutIds;
  return [
    ...(c.unverifiedIds.length ? [`${c.unverifiedIds.length + c.failedIds.length}/${c.total} assertions ${c.failedIds.length ? "not passed" : "unverified"} (${c.unverifiedIds.join(", ")})`] : []),
    ...weakWords(c.weak),
    ...(waived.length ? [`${waived.join(", ")} ${waived.length === 1 ? "is a holdout" : "are holdouts"} whose gold data was missing at Gate A, so ${waived.length === 1 ? "it" : "they"} didn't pass`] : []),
    ...c.unverifiedHoldouts.map((h) => `${h.id} is a holdout that did not pass (${h.evidence.slice(0, 300)})`),
  ];
}

/** The checks an approval of Gate B needs each reason for, as they stand now: what the screen names, and what the reason gw writes names (ready-reason.ts). */
export const needsReason = (c: AcceptanceCoverage & { requiresAcceptance: boolean; requiresFailedAcceptance: boolean }): Record<ReadyFlag, string[]> => ({
  "--accept-unverified": c.requiresAcceptance ? acceptanceIds(c) : [],
  "--accept-failed": c.requiresFailedAcceptance ? c.failedIds : [],
});

/** The refusal Gate B gives when an approval lacks the reason its evidence needs, or null. */
function gateBAcceptanceError(coverage: ReturnType<typeof gateBCoverage>, d: Pick<GateDecision, "acceptUnverified" | "acceptFailed">): string | null {
  if (coverage.requiresFailedAcceptance && !d.acceptFailed) {
    return `Gate B: ${coverage.failedIds.join(", ")} failed. A failed assertion publishes only with a reason on record: review ${coverage.failedIds.length === 1 ? "it" : "them"} and pass${readyFlag("--accept-failed", coverage.failedIds)}, or your own reason.`;
  }
  if (!coverage.requiresAcceptance || d.acceptUnverified) return null;
  return `Gate B: ${acceptanceWhy(coverage).join("; ")}. Review ${acceptanceIds(coverage).join(", ")} and pass${readyFlag("--accept-unverified", acceptanceIds(coverage))}, or your own reason, to publish: one reason covers ${acceptanceIds(coverage).length === 1 ? "it" : "all of them"}.`;
}

/**
 * What Build and Verify must act on after a ruling. Test rows are required only when the person names them with
 * `--rows` (checked against the dataset then); a row id in a comment is just words. Rows still outstanding from an
 * earlier rejection carry forward until Verify passes, unless `carry` is false (a reopen starts over).
 */
function feedbackCheckpoint(state: PlayState, approval: Approval, rows: string[] = [], carry = true) {
  const outstanding = carry && !state.verifiedReportHash ? state.gateFeedback?.rowIds ?? [] : [];
  return { at: approval.at, rowIds: [...new Set([...outstanding, ...rows])], buildPending: true, gate: approval.gate };
}

/** The stages that read questions.json again when a play goes back to them. */
const ANSWER_STAGES: StageId[] = ["decompose", "research", "spec"];

const namesQuestion = (text: string, id: string) => new RegExp(`\\b${id}\\b`).test(text);

/**
 * Where a Gate A rejection with `Qn: …` answers goes when the person names no stage: Research, the stage that reads
 * them. A comment that only rules on questions needs-ruling.md asks about is the planner's to read, so it stays there.
 */
function answersStage(state: PlayState, gate: "A" | "B", comment: string, needsRuling: string | null): StageId | undefined {
  const { answers } = rulingAnswers(comment);
  if (gate !== "A" || state.deliverable !== "workflow" || !answers.length) return undefined;
  return needsRuling && answers.every((a) => namesQuestion(needsRuling, a.id)) ? undefined : "research";
}

/** Agent stages before Gate A that a rejection there may go back to (Clarify is reached through Decompose). */
function gateAStages(kind: Deliverable): StageId[] {
  const order = pipelineFor(kind).map((s) => s.id);
  return order.slice(0, order.indexOf("gate_a")).filter((id) => id !== "clarify");
}

/**
 * Record a human decision at a gate and move the play accordingly. Takes the play lease and reads the state
 * under it, so two decisions at once can't both write (the second gets PlayBusyError, or finds the gate already
 * decided), and a slow approval can't overwrite a rejection.
 */
/** Where a play is, in the board's words, for a refusal a person reads ("at Gate A", "waiting on answers in Clarify"). Wording only. */
function whereNow(state: PlayState): string {
  const title = stageDef(state.stage, state.deliverable).title;
  if (state.status === "gate") return `at ${title}`;
  if (state.status === "waiting_human") return `waiting on answers in ${title}`;
  if (state.status === "running") return `running ${title}`;
  if (state.status === "done" || state.status === "retired") return state.status;
  return `${state.status} at ${title}`;
}

/** The flags an approval was given, which the command a refusal prints must keep. */
export type ApprovalFlags = Partial<Omit<GateDecision, "gate" | "decision" | "comment">>;
declare const forCommand: unique symbol;
/**
 * The hash of a review in a command gw prints: the one the person named, the one they were shown last while it still
 * holds, or the one the same refusal prints. Only `reviewToRead` makes one, and it gives the lines to print with it. The refusal of an
 * address repeats their own command, with the hash they named.
 */
type ReadHash = string & { readonly [forCommand]: true };
type CommandFlags = Omit<ApprovalFlags, "expectedArtifactHash"> & { expectedArtifactHash?: ReadHash };

/**
 * `gw approve` as it was typed: the exact command that approves the gate as it stands, with `words` on record. `own` are
 * the flags whose value gw may have settled since (a reused reason, a to-do it names). Any other flag, one gw takes on
 * later included, goes along as typed.
 */
function approveCommand(f: Factory, state: PlayState, gate: "A" | "B", d: CommandFlags, words?: string, asIs = true): string {
  const text = (value: string | undefined) => (value?.trim() ? [quoteArg(oneLine(value))] : []);
  // Only reasons the person already said yes to go along confirmed; any other is shown back when the command is run.
  const reasons = d.confirmed === undefined || !d.expectedArtifactHash ? [] : wordsToShowBack({ ...d, comment: words });
  const own: Record<string, readonly string[]> = {
    gate: [gate], comment: text(words && asTyped(words)),
    // A reason taken again with --reuse-waive-gold is written out.
    "waive-gold": text(d.waiveGold), "reuse-waive-gold": [], "accept-unverified": text(d.acceptUnverified), "accept-failed": text(d.acceptFailed),
    "ack-no-standards": d.ackNoStandards ? [""] : [], ...Object.fromEntries(Object.entries({
      "ack-live": d.ackLive, "ack-todo": d.ackTodos, "allow-table": d.allowTables, "update-audience": d.updateAudiences, "without-list": d.withoutLists,
      "waive-field-budget": d.waiveFieldBudget ? [d.waiveFieldBudget] : [], "waive-field-map": d.waiveFieldMap ? [d.waiveFieldMap] : [], expect: d.expectedArtifactHash ? [d.expectedArtifactHash] : [],
      confirm: reasons.length ? [confirmToken(f, state, gate, d.expectedArtifactHash!, reasons)] : [],
    }).map(([flag, values]) => [flag, (values ?? []).map((v) => (/^[\w.:/-]+$/.test(v) ? v : quoteArg(oneLine(v))))])),
  };
  const settled = Object.entries(own).flatMap(([flag, values]) => values.map((v) => ` --${flag}${v && ` ${v}`}`)).join("");
  const typed = d.vouched?.typed ?? [];
  // The board and the popup vouch without a typed flag.
  const vouched: TypedFlag[] = d.vouched?.notASecret && !typed.some(([flag]) => flag === "not-a-secret") ? [["not-a-secret"]] : [];
  const others = [...typed.filter(([flag]) => flag !== "as-is" && !Object.hasOwn(own, flag)), ...vouched];
  return `gw approve ${refString(state)}${settled}${flagWords(keptFlags(others, settled + flagWords(others)))}${asIs ? " --as-is" : ""}`;
}

/** The same `gw reject` or `gw reopen` with its words still to write: every other flag as typed. */
function sayWhatIsWrong(command: "reject" | "reopen", ref: PlayRef, gate: "A" | "B", typed: readonly TypedFlag[] = []): string {
  const comment = `--comment "<what is wrong>"`;
  return `gw ${command} ${refString(ref)} --gate ${gate}${flagWords(keptFlags(typed.filter(([flag]) => !["gate", "comment"].includes(flag)), comment))} ${comment}`;
}

/** The lists a rejection of Gate A leaves out, as typed. */
const leavingOut = (lists: readonly string[] | undefined) => flagWords((lists ?? []).map((x) => ["without-list", x] as const));

/** The same `gw reject` or `gw reopen` of Gate A, with these words: for a refusal that needs one thing more. The board and the popup type no flags, so what they chose is written out. */
function sameAgain(command: "reject" | "reopen", ref: PlayRef, d: { vouched?: Vouched; asIs?: boolean | string[]; withoutLists?: string[] }, words: string, chose: { to?: string; approve?: boolean }): string {
  const typed: TypedFlag[] = [...(chose.to ? [["to", chose.to] as const] : []), ...(chose.approve ? [["approve"] as const] : []), ...(d.asIs === true ? [["as-is"] as const] : [])];
  return `gw ${command} ${refString(ref)} --gate A${flagWords(typed)}${command === "reject" ? leavingOut(d.withoutLists) : ""}${goOnWords(d.vouched?.typed, words)} --comment ${words}`;
}

/** What a person typed, for a one-line message or command: its lines, clean, joined so the command reads them apart again. */
const asTyped = (words: string) => linesOf(words).join("; ");

/** Words that send nothing back to be changed: gw reject wouldn't take them alone. */
const saysNotWhat = (comment: string): boolean => !comment.trim() || classifyReply(comment) === "vague" || isBareAcknowledgement(comment);

/** `gw reject` with the person's words, or a placeholder when they don't say what to change, going on as the approval would have. */
export function rejectCommand(f: Factory, state: PlayState, gate: "A" | "B", comment: string, d: ApprovalFlags): string {
  const again = wordsAgain(f, state, comment);
  const words = saysNotWhat(comment) ? `"<what is wrong>"` : quoteArg(asTyped(again.words));
  const who = changesWho(comment);
  // Gate B can go back as far as Plan; before Gate A, who the play targets is settled by Research.
  const to = state.deliverable !== "workflow" || asksToWait(comment) ? "" : gate === "A" ? ` --to ${who ? "research" : "plan"}` : who ? " --to plan" : "";
  return `gw reject ${refString(state)} --gate ${gate}${to}${gate === "A" ? leavingOut(d.withoutLists) : ""}${goOnWords(d.vouched?.typed, words)}${gate === "A" ? again.expect : ""} --comment ${words}`;
}
/** What is asked now, after a printed command whose answers are left to write again (wordsAgain). */
const asksBeside = (f: Factory, state: PlayState, words: string): string => {
  const { asks } = wordsAgain(f, state, words);
  return asks && ` ${asks}.`;
};

/** What approving the gate does at once. */
function approvingDoes(state: PlayState, gate: "A" | "B"): string {
  if (gate === "B") return "publishes the draft right away";
  if (state.deliverable === "segment") return "saves the segment in Clay right away";
  return state.deliverable === "one_off_search" ? "runs the search right away" : "starts Build right away";
}

/**
 * Words on an approval that gw won't take as a yes. Nothing was changed. The CLI prints the message, which ends in the
 * commands to choose from; the popup and the board keep `words` on screen and offer the same choice (`why` is the
 * message without the commands).
 */
export class WordsRefused extends FactoryError {
  constructor(
    readonly why: string,
    /** What a person can run. Where one sends the plan back it is its own value: these texts hold names and words gw didn't write, so none is ever looked for in them. */
    readonly commands: string | { go: string; back: string },
    readonly words: string,
    /** Whether the person can approve with these words on record: not while a decision they don't answer is open. */
    readonly canStand: boolean,
    /** What the popup and the board keep of the words: the rulings that hold and what they pick, the words that don't, those among them shown back as an answer, and the decisions still open. */
    readonly parts: { settled: string[]; means: string[]; left: string[]; asked: string[]; open: string[]; /** It told the person what to type if they have no past results, so that sentence can come next. */ noGold?: boolean } = { settled: [], means: [], left: linesOf(words), asked: [], open: [] },
    /** A reason, or an answer in the person's own words, that the approval can't do without: it can't be set aside. */
    readonly isReason = false,
  ) {
    super(`${why} ${typeof commands === "string" ? commands : [commands.go, commands.back].filter(Boolean).join(" ")}`);
  }
}

/** What the popup and the board both keep while a person decides on words gw didn't take as a yes, so the same reply does the same on each. */
export interface HeldWords {
  /** The answers so far, the ones shown back included: read again with whatever is typed next. */
  answers: string;
  /** The rulings among them that hold as they are. */
  settled: string[];
  /** What those pick, where the words alone don't say it. */
  means: string[];
  /** Answers a later one replaced (laterAnswers): on record as set aside, whatever the person types next. */
  replaced: string[];
  /** Words that answer nothing: on record as set aside once the person types approve. */
  aside: string[];
  /** What is on screen as their words: everything typed that doesn't hold yet. */
  waiting: string[];
  /** Everything, in the order it was typed: what "as is" approves with. */
  said: string;
  /** Whether "as is" can approve: nothing is open. */
  canStand: boolean;
  /** Whether an answer waits for "as is": approve alone would approve without it. */
  needed: boolean;
  open: string[];
}

const fresh = (lines: readonly string[], known: string): string[] => lines.filter((l) => !linesOf(known).includes(l));

/** After a refusal: what of the words holds, what is shown back, and what is only on record. */
export function holdWords(e: WordsRefused, before?: HeldWords): HeldWords {
  const { settled, means, asked, open } = e.parts;
  // The approval that was refused already had the record of what was set aside. `before` holds those words themselves.
  const typed = (lines: string[]) => lines.filter((l) => !before || !isSetAside(l));
  const left = typed(e.parts.left);
  const earlier = fresh(before?.aside ?? [], e.words);
  return { answers: joinWords(...settled, ...asked), settled, means, replaced: fresh(before?.replaced ?? [], e.words), aside: [...earlier, ...left.filter((l) => !asked.includes(l))], waiting: [...earlier, ...left], said: joinWords(...earlier, before ? typed(linesOf(e.words)).join("\n") : e.words), canStand: e.canStand, needed: e.isReason, open };
}

/** After rulings gw took (approvalWords). Words before them that rule on nothing stay on record. */
export function holdRulings(taken: { comment: string; means: string[]; open: string[] }, before?: HeldWords): HeldWords {
  const aside = fresh(before?.aside ?? [], taken.comment);
  return { answers: taken.comment, settled: linesOf(taken.comment), means: taken.means, replaced: fresh(before?.replaced ?? [], taken.comment), aside, waiting: aside, said: joinWords(...aside, taken.comment), canStand: !taken.open.length, needed: false, open: taken.open };
}

/** The comment an approval goes with: every word as typed ("as is"), or the rulings, with the rest set aside. Answers a later one replaced are set aside either way. */
export function approveWith(held: HeldWords | undefined, how: "as is" | "approve"): { comment?: string; asIs?: string[] } {
  if (!held) return {};
  const aside = [...held.replaced, ...(how === "as is" ? [] : held.aside)];
  const kept = aside.length ? setAside(aside.join("\n")) : undefined;
  const said = how === "as is" ? held.said : undefined;
  return { comment: joinWords(...(how === "as is" ? [said] : held.settled), kept) || undefined, asIs: said || kept ? [said, kept].filter((x) => x !== undefined && x !== "") as string[] : undefined };
}

/** Whether the person said this line may stand as it is: `--as-is`, or the choice the popup and the board offer on words they show. */
const letStand = (asIs: GateDecision["asIs"], line: string): boolean => asIs === true || (Array.isArray(asIs) && asIs.some((words) => linesOf(words).includes(line)));

/** An approval's words: the rulings on what is open, and everything else. */
interface SortedWords {
  /** The rulings that hold, as typed: a later one on the same decision has replaced an earlier one. */
  rulings: string[];
  /** What each open decision was given, by its name. */
  answers: Map<string, string>;
  /** The plan's option an answer picks, by the decision's name, where it is one. */
  picked: Map<string, DecisionOption>;
  /** Words that rule on nothing. `refused` are the ones among them the person didn't let stand. */
  rest: string[];
  refused: string[];
  /** The refused ones that answer a decision in the person's own words: right as they are, once they have seen what Build is told. */
  confirm: { line: string; names: string[] }[];
  /** An answer may be about another question than its own, so every answer is shown first. */
  doubt: boolean;
  /** Rulings that name something open and leave it open ("1: ?", "consent.eu: tbd"). */
  unsettled: Unsettled[];
  /** The parts of the words that gave one decision different answers. */
  twice: string[];
  /** The "yes to all" among them, when a yes to one of the questions could mean something else than what it takes. */
  eitherWay?: string;
  /** Lines written as a ruling on a number gw doesn't know. `--as-is` sends them to Build, answering nothing. */
  unplaced: string[];
}
interface Unsettled {
  line: string;
  /** The number or key the line starts with. */
  name: string;
  /** The open decisions that is. */
  names: string[];
  why: "open" | "script" | "stop" | "clock" | "joined" | "both" | "none" | "against" | "elsewhere" | "amount";
  /** For `elsewhere`: the option it names, which approving this version can't give. */
  option?: DecisionOption;
  /** For `both`: the answers that differ, as typed. `line` is the first of them. */
  answers?: string[];
}

/** What follows the number or key in a ruling: `: <answer>`, `= <answer>` or `as recommended`. */
const ANSWER = String.raw`\s*(?:[:=]\s*(.*)|(as recommended\.?))$`;
/** A question's number as a person types it: `1`, `01`, `Q2`, and `D-1`, `1.2`, `b`, which gw reads only to pass them on, on its own or as `(1)`, `[1]`, `#1`, `Question 1`. */
const ID = String.raw`(?:(?:[a-z]{1,3}-?)?\d+(?:\.\d+)*[a-z]?|[ivx]{1,4}|[a-z])`;
const ONE_ID = String.raw`(?:(?:question|decision|ruling)s?\s+)?(?:\(\s*${ID}\s*\)|\[\s*${ID}\s*\]|#?${ID})`;
/** `1: …`, `Q2 = …`, `1-4 as recommended`; and `1. …`, `1) …`, `(1) …`, `#1 …`, as a file itself numbers them. */
const NUMBERED = new RegExp(String.raw`^(${ONE_ID}(?:\s*(?:[-–,&]|\band\b|\bto\b)\s*${ONE_ID})*)${ANSWER}`, "i");
const LISTED = new RegExp(String.raw`^(?:(?:question|decision|ruling)\s+)?(?:\(\s*(${ID})\s*\)|\[\s*(${ID})\s*\]|#(${ID})[.)]?|(${ID})[.)]|(\d+(?:\.\d+)+))\s+(.*)$`, "i");
const IDS = new RegExp(ID, "gi");
/** `consent.eu: …`, `audseg_x: …`. */
const KEYED = new RegExp(String.raw`^([a-z][\w-]*(?:[._][\w-]+)+)${ANSWER}`, "i");
const NAMED = new RegExp(`^${ANSWER}`, "i");
const COUNT = "two|three|four|five|six|seven|eight|nine|ten|\\d{1,2}";
const THE_OTHERS = String.raw`(?:the |all the )?(?:rest|others|other (?:ones|${COUNT}))|everything else`;
/** `all as recommended`, `go with your recommendations`: every open decision; `rest as recommended`: each with no ruling of its own. */
const THE_REST = new RegExp(
  String.raw`^(?:(?:yes|yep|yeah|ok|okay|sure)\b[,.!]? )?(?:and )?(?:the )?(?:` +
    String.raw`(?:all|rest|others|(?:all )?the rest|everything(?: else)?)(?: is| are|:)? (?:as )?(?:you )?recommend(?:ed)?|as (?:you )?recommend(?:ed)?|` +
    String.raw`(?:(?:i(?:'ll|’ll| will)?|let's|let’s|please|just) )?(?:go(?:ing)? with|use|take|accept|follow|keep) (?:all )?(?:(?:of )?(?:your|the|the planner's|the planner’s|its|their) )?(?:recommendations|recommended (?:ones|answers|options)|what (?:you|it|the planner) recommend(?:ed|s)?)(?: (?:for|on) (?:all(?: of them)?|everything|(?:${THE_OTHERS})|all (?:${COUNT})))?|` +
    String.raw`(?:your|the) recommendations(?: are (?:good|fine))?` +
  String.raw`)[.!]?$`, "i");
/** `yes to all`, `yes to all three`, `yes to the rest`: the recommendation of each, but for one a yes could say the opposite of. */
const YES_TO_ALL = new RegExp(String.raw`^(?:yes|yep|yeah|ok|okay)[,:]? (?:to|for|on) (?:(?:all|both|each|every one|everything)(?: of (?:them|it|these|those|the above))?|(?:all|all of the|all of your) (?:${COUNT})(?: of (?:them|these|those))?|all (?:the |your )?(?:questions|decisions|rulings|recommendations)|every (?:question|decision)|${THE_OTHERS})[.!]?$`, "i");
const NUMBER_WORDS = ["both", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** How many decisions "yes to all three" says there are: one that is off means another list than this one. */
function countIn(text: string): number | null {
  const m = new RegExp(`\\b(?:all(?: of (?:the|your))? (${COUNT})|(both))\\b`, "i").exec(text);
  const word = (m?.[1] ?? m?.[2])?.toLowerCase();
  if (!word) return null;
  return /^\d/.test(word) ? Number(word) : Math.max(2, NUMBER_WORDS.indexOf(word) + 1);
}
/** "Approve it." after the answers, or before them: the approval itself, and no part of an answer. */
const APPROVES = String.raw`(?:please )?(?:i )?(?:approved?|go ahead|ship it|do it)(?: it| this| the plan| please)?`;
const APPROVED_AFTER = new RegExp(String.raw`(?:(?<=[.,!?)])\s*|\s+[-–—]\s+)(?:(?:and|so|then) )?${APPROVES}[.!]*$`, "i");
const APPROVED_FIRST = new RegExp(String.raw`^(?:(?:yes|ok|okay|sure|looks good|lgtm)[,.!:]? )?${APPROVES}\s*[.,!:–—-]+\s+(?=\S)`, "i");
/** A whole line that only approves. Beside rulings it adds nothing, and it is no ruling itself. */
const onlyApproves = (text: string): boolean => isYes(text) || new RegExp(`^${APPROVES}[.!]*$`, "i").test(text);

/** A number a person can type in front of an answer with nothing after it: `1 yes`, `Q2 - no`, `1 and 2 yes`. */
const PLAIN_ID = String.raw`(?:(?:question|decision|ruling)s?\s+|#)?[qu]?\d{1,3}(?![\d:.%]?\d)`;
const PLAIN = new RegExp(String.raw`^(${PLAIN_ID}(?:\s*(?:[-–,&]|\band\b|\bto\b)\s*${PLAIN_ID})*)(?:(\s+[-–—>→]+\s*|\s*[-–—→]+\s+|\s*,\s+|\s+is\s+|[.)–—-]+(?=\p{L}))|\s+)(?=\S)(.+)$`, "iu");
/** An answer that is one whatever stands before it, whole up to the next one. */
const CLEAR = /^(?:yes|yep|yeah|no|nope|ok|okay|sure|agreed|(?:as )?(?:you )?recommend(?:ed)?)(?=\s*(?:$|[.,;!]|\s(?:and\s+)?(?:(?:question|decision|ruling)\s+|#)?[qu]?\d))/i;
/** "2 weeks", "3 of them", "10 per day": the number counts something, or may, so gw doesn't take it for a question's. */
const COUNTED = /^(?:\d|[%x×+]|(?:of|or|and|more|less|fewer|other|others|extra|additional|new|different|separate|named|times|per|out|percent|pct|k|m|am|pm|st|nd|rd|th|day|week|month|year|hour|hr|minute|min|second|sec|quarter|credit|dollar|usd|row|lead|contact|person|people|account|company|email|mail|touch|step|message|seat|user|rep|ae|sdr|list|record|test|run|try|retry|field|table|column|click|way|time|thing|point|item|question|decision)\b)/i;
const PLURAL = /^(?!(?:yes|this|always|plus|is|was|has|does|unless|across|business|us|as|its|sales|ours|theirs|yours|status|process)\b)[a-z]{2,}s\b/;
const counted = (answer: string): boolean => COUNTED.test(answer) || PLURAL.test(answer);
/** `10:00 Monday`, `1:25`: a time, or an answer typed without its space. gw doesn't guess which. */
const CLOCK = /^\d{1,2}:[0-5]\d(?!\d)/;
/** A word before a number that points at it ("see 2", "same as 1"), so the number doesn't start an answer. */
const POINTS = /\b(?:see|as|like|than|to|at|of|for|per|from|under|with|in|question|decision|ruling)\s+$/i;

/** What a ruling on it can start with besides a number: a key, a cut's name, the plan's own id. */
const keysOf = (d: OpenDecision): string[] => [...(isNumberName(d.name) ? [] : [d.name]), ...(d.keys ?? [])];
/** What a key can be followed by when nobody typed a colon: `icp-or-wins - yes`, `icp-or-wins yes`. */
const afterKey = (text: string, key: string): string | null => {
  if (text.slice(0, key.length).toLowerCase() !== key.toLowerCase()) return null;
  const rest = text.slice(key.length);
  const said = NAMED.exec(rest);
  if (said) return said[1] ?? said[2]!;
  const m = /^["'`*)]*(\s+[-–—>→]+\s+|\s*,\s+|\s+is\s+|\s+)(\S.*)$/i.exec(rest);
  return m && (/[-–—→]/.test(m[1]!) || CLEAR.test(m[2]!)) ? m[2]! : null;
};
/** Takes the recommendation of a decision the plan holds as data, by saying so. */
const asRecommended = (answer: string): boolean => /^(?:yes\W+)?(?:as )?(?:you )?recommend(?:ed)?$/i.test(bare(answer));
/** An answer that is only the recommendation, by that name: "the default", "ok, as recommended", "go with your recommendation, thanks". */
const NAMES_DEFAULT = /^(?:(?:ok|okay|yes)[\s,]+)?(?:(?:take|use|go with|accept|keep) )?(?:the |your |its |as (?:you )?)?(?:defaults?|recommend(?:ations?|ed)?(?: one)?)(?:\W+(?:please|thanks|thank you))?$/i;
const plainYes = (answer: string): boolean => isYes(answer) || isYes(bare(answer));

/**
 * What an answer to a decision the plan holds as data is (ORCHID-775), and nothing else: an option picked by its name, the
 * recommendation, or the person's own words. gw never judges whether those are a refusal: it shows them back. An option
 * this version can't give is refused wherever its name stands in the words, by its recorded action.
 */
function answerTo(d: OpenDecision, all: readonly OpenDecision[], answer: string): Answer {
  const give = (pick: DecisionOption, unsure = false): Answer => (unsure || pick.doubted ? { pick, unsure: true } : { pick });
  const named = optionNamed(d.options!, answer);
  if (named) return named.gives ? give(named) : named.action === "later" ? { why: "against" } : { why: "elsewhere", option: named };
  const refusing = notGiven(d, all, answer);
  if (refusing) return { why: "elsewhere", option: refusing };
  if (d.planners && isYes(bare(answer))) return "yes";
  const yes = !asRecommended(answer);
  if (yes && !plainYes(answer)) return "own";
  // "Email existing customers too?" can recommend "Keep customers out", and the plan can say a yes means something else again.
  const pick = (yes ? d.options!.find((o) => o.yes) : undefined) ?? d.options!.find((o) => o.recommended);
  // "do it" beside another option called `do-it` could mean either.
  if (optionsIn(d.options!, answer).some((o) => o !== pick)) return "own";
  if (!pick) return { why: "none" };
  if (!pick.gives) return pick.recommended || pick.action === "later" ? { why: "against" } : { why: "elsewhere", option: pick };
  return give(pick, yes && !yesIsPlain(pick));
}
/** `yes` is a plain yes to the planner's own text, which recommends nothing. `unsure`: the person sees what it would build first, because their yes isn't plainly the recommendation or the option's text could mean a no. */
type Answer = { pick: DecisionOption; unsure?: true } | { why: Unsettled["why"]; option?: DecisionOption } | "yes" | "own";

/** An option approving can't give: one of this decision's anywhere in the words, or another decision's when its name is all they say ("drop them all" isn't another question's `all`). */
function notGiven(d: OpenDecision | null, all: readonly OpenDecision[], words: string): DecisionOption | undefined {
  const own = d?.options ?? [];
  const said = own.reduce((text, o) => (o.gives || !o.key ? text : text.replace(turnedDown(o.key), " ")), words.normalize("NFKC"));
  const others = all.filter((x) => x !== d).flatMap((x) => x.options ?? []).filter((o) => o.key && o.key === bareId(words) && !own.some((x) => x.key === o.key));
  return [...optionsIn(own, said), ...others].find((o) => !o.gives);
}
/** "daily, not weekly": the option is named to say it isn't wanted. "Not only weekly" and "why not weekly" name it like any other. */
const turnedDown = (key: string): RegExp => new RegExp(String.raw`(?<!\bwhy )\b(?:not|never|instead of|rather than)\s+(?:the\s+)?["'\x60\u2018\u201c]?${[...key].join(String.raw`[^\p{L}\p{N}]*`)}(?![\p{L}\p{N}])`, "giu");

/** The number a typed line starts with, and what it says about it. */
function numberedAs(text: string): { ids: string; answer: string } | null {
  const m = NUMBERED.exec(text);
  if (m) return { ids: m[1]!, answer: m[2] ?? m[3]! };
  const l = LISTED.exec(text);
  return l && { ids: (l[1] ?? l[2] ?? l[3] ?? l[4] ?? l[5])!, answer: l[6]! };
}
const idsIn = (text: string) => (text.replace(/\b(?:question|decision|ruling|and|to)s?\b/gi, " ").match(IDS) ?? []).map(numberName);

/**
 * One typed line as its separate answers: "1: ?, 2: yes" is two, so each is judged alone. A line is only split where the
 * next answer clearly starts: at an open decision's number or key, or after a comma or full stop at any number. Never at
 * a number inside brackets, or one a word points at ("no (see 2)", "same as 2"): that is part of the ruling.
 */
function answersIn(line: string, open: OpenDecision[]): string[] {
  // Only next to an answer: "Approve it. Only US" stays one line, and is refused as one.
  const middle = line.replace(APPROVED_FIRST, "");
  const core = middle.replace(APPROVED_AFTER, "");
  const parts = core && core !== line ? answersOf(core, open) : [];
  return parts.length && parts.every((p) => isAnswer(p, open)) ? parts : middle !== line && isAnswer(middle, open) ? answersOf(middle, open) : answersOf(line, open);
}
const isAnswer = (text: string, open: OpenDecision[]): boolean => THE_REST.test(text) || YES_TO_ALL.test(text) || numberedAs(text) !== null || open.some((d) => keysOf(d).some((key) => afterKey(text, key) !== null));

/** An open decision's printed name in front of its answer. */
function keyedAs(text: string, open: OpenDecision[]): { ids: string; answer: string; sure: true } | null {
  for (const d of open) for (const key of keysOf(d)) {
    const answer = afterKey(text, key);
    if (answer !== null) return { ids: text.slice(0, key.length), answer, sure: true };
  }
  return null;
}

/** `1 yes`, `1 - yes`: the numbers of open decisions, and what follows them. `sure`: it is an answer whatever the number could count. */
function plainAnswer(text: string, open: OpenDecision[]): { ids: string; answer: string; sure: boolean } | null {
  const m = PLAIN.exec(text);
  if (!m || numberedAs(text)) return null;
  const about = idsIn(m[1]!).map((id) => open.find((d) => d.name === id));
  if (!about.length || about.some((d) => !d)) return null;
  const answer = m[3]!;
  const spaced = m[2] !== undefined && /\s/.test(m[2]);
  // "2-way", "3-day": one word, unless what follows is an answer by itself.
  if (m[2] !== undefined && !spaced && !CLEAR.test(answer)) return null;
  return { ids: m[1]!, answer, sure: CLEAR.test(answer) || plainYes(answer) || !counted(answer) || about.some((d) => d!.options && optionNamed(d!.options, answer)) };
}

/** One line's answers, and each of them with its number and a colon where it was typed without: every check after this reads the one form. */
function answersOf(line: string, open: OpenDecision[]): string[] {
  const cut = (text: string): string[] => {
    const parts: string[] = [];
    let rest = text;
    for (;;) {
      const next = nextPlain(rest, open);
      if (next === null) return [...parts, rest];
      parts.push(rest.slice(0, next).trim().replace(/(?:[,/&–-]|\band)$/i, "").trim());
      rest = rest.slice(next).trim();
    }
  };
  return splitAnswers(line, open).flatMap(cut).map((text) => {
    const plain = plainAnswer(text, open) ?? (KEYED.test(text) ? null : keyedAs(text, open));
    return plain?.sure ? `${plain.ids}: ${plain.answer.replace(/(?<=[^.])\.$/, "")}` : text;
  });
}

const STOPPED = /[.,;!?]\s*$/;
/**
 * Whether this text, which starts with an answer, is a complete one: a yes, a no, the recommendation or an option. Only
 * behind one of those, or a comma or a full stop, does a number start the next answer. Behind any other words the number is
 * theirs: in "1, not 2, 3 yes" and "1 closed-won. Skip 2, 3 yes" the 2 is turned down, and read as the next answer it would
 * be a yes. Such a line is refused, and says which question is open.
 */
function completeAnswer(said: string, open: OpenDecision[]): boolean {
  const so = said.trim().replace(/(?:[,/&–-]|\band)$/i, "").trim();
  const last = plainAnswer(so, open) ?? numberedAs(so) ?? keyedAs(so, open);
  if (!last) return false;
  const answer = last.answer.trim();
  // "1, no 2, 3 yes": the no could be 2's.
  if (/^(?:no|nope)\b/i.test(answer) && /^\s*,/.test(so.slice(last.ids.length))) return false;
  if (isWhole(answer)) return true;
  const ids = idsIn(last.ids);
  return open.some((d) => (ids.includes(d.name) || keysOf(d).includes(last.ids)) && ((d.recommendation && bare(answer).toLowerCase() === bare(d.recommendation).toLowerCase()) || (d.options && optionNamed(d.options, answer))));
}

/**
 * Whether a list of numbers behind this text could be split between two answers, so gw doesn't guess: in "1 yes, not, 2, 3
 * yes" the 2 may be what is turned down, and "1 no 2, 3 yes" may say no to 2.
 */
function listIsUnclear(said: string, open: OpenDecision[]): boolean {
  const so = said.trim().replace(/(?:[.,;!?/&–-]|\band)+$/i, "").trim();
  const last = plainAnswer(so, open) ?? numberedAs(so) ?? keyedAs(so, open);
  if (!last) return true;
  if (!STOPPED.test(said) && !/^[^:]*:/.test(so) && /^(?:no|nope)$/i.test(last.answer.trim())) return true;
  return !completeAnswer(so, open) && /[,;]|[.!?]\s/.test(so.slice(last.ids.length).replace(/^[.)\]:=]+/, ""));
}

/** Where the next answer typed without a colon starts in a text that starts with one; null when it has no other. */
function nextPlain(text: string, open: OpenDecision[]): number | null {
  const first = plainAnswer(text, open);
  if (!first && numberedAs(text) === null && !open.some((d) => keysOf(d).some((key) => afterKey(text, key) !== null))) return null;
  const all = new RegExp(String.raw`(?<=[\s,.;!?)])(?<!\d\.)(?:and\s+)?(?=${PLAIN_ID}(?:\s|\s*[-–—,→&]|[.)]\s))`, "gi");
  // A printed name starts an answer wherever a clear one follows it.
  const named = [...text.matchAll(/(?<=[\s,.;!?)])(?:and\s+)?(?=[a-z])/gi)].filter((m) => {
    const said = m.index && keyedAs(text.slice(m.index + m[0].length), open);
    return said && CLEAR.test(said.answer) && !/[(\[][^)\]]*$/.test(text.slice(0, m.index));
  });
  for (const m of [...text.matchAll(all), ...named].sort((a, b) => a.index - b.index)) {
    if (!m.index) continue;
    const said = text.slice(0, m.index);
    const [stopped, complete] = [STOPPED.test(said), completeAnswer(said, open)];
    if (!stopped && !complete) continue;
    if (named.includes(m)) return m.index + m[0].length;
    const at = m.index + m[0].length;
    const tail = text.slice(at);
    const listed = numberedAs(tail);
    // "1. yes 2. no": the full stop reads as a number's only behind a whole answer.
    const next = plainAnswer(tail, open) ?? (listed && open.some((d) => d.name === numberName(listed.ids)) ? { ids: listed.ids, answer: listed.answer, sure: false } : null);
    if (!next || POINTS.test(said) || /[(\[][^)\]]*$/.test(said)) continue;
    // The number of the answer it would follow, in a list or a range of them, starts nothing.
    if (new RegExp(String.raw`^${PLAIN_ID}(?:\s*(?:[-–,&]|\band\b|\bto\b)\s*${PLAIN_ID})*\s*(?:[-–,&]|\band\b|\bto\b)?\s*$`, "i").test(said)) continue;
    if (idsIn(next.ids).length > 1 && listIsUnclear(said, open)) continue;
    // Behind words that aren't a complete answer, what may count something ("2 weeks") starts nothing.
    if (CLEAR.test(next.answer) || (complete ? next.sure || listed : next.sure && first)) return at;
  }
  return null;
}
const isWhole = (answer: string): boolean => plainYes(answer) || asRecommended(answer) || /^(?:no|nope)[.!]?$/i.test(answer.trim());

/** One line where its answers are typed with their colons, brackets or full stops. */
function splitAnswers(line: string, open: OpenDecision[]): string[] {
  const exact = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = open.flatMap((d) => [...(isNumberName(d.name) ? [d.name.replace(/\d+/g, "0*$&")] : []), ...keysOf(d).map(exact)]).sort((a, b) => b.length - a.length);
  const name = names.length ? `(?:${names.join("|")})` : "(?!)";
  const next = new RegExp(
    String.raw`(?<=[\s,])(?:(?:(?:question|decision|ruling)\s+)?#?${name}((?:\s*[-–&]\s*${name})*)\s*(?:[:=](?!\d\d)|as recommended\b)|(?<=\s)${name}\)\s|(?<=[,.?!)]\s*)(?:${name}[.)]\s|[qu]?\d+\s*(?:[:=](?!\d)|as recommended\b))|[(\[]${name}[)\]]\s*:?\s|(?<=,\s*)(?:and )?(?:the )?(?:rest|others) (?:as )?recommended\b)`,
    "gi",
  );
  const startsAnswer = (text: string) => THE_REST.test(text) || numberedAs(text) !== null || KEYED.test(text) || open.some((d) => keysOf(d).some((key) => text.startsWith(key)));
  const parts: string[] = [];
  let from = 0;
  for (const m of line.matchAll(next)) {
    const said = line.slice(from, m.index);
    const before = said.trim().replace(/(?:[,/&–-]|\band)$/i, "").trim();
    const inside = said.replace(/^\s*[(\[][^)\]]*[)\]]/, "").replace(/[^()[\]]/g, "").replace(/\(\)|\[\]/g, "");
    if (!startsAnswer(before) || /[(\[]/.test(inside) || POINTS.test(said)) continue;
    // One number with its colon starts an answer anywhere; a list of them, or "2 as recommended", only where one can start.
    if ((m[1] || /recommended$/i.test(m[0])) && !STOPPED.test(said) && !completeAnswer(said, open)) continue;
    if (m[1] && listIsUnclear(said, open)) continue;
    parts.push(before);
    from = m.index;
  }
  // "1: drop, go with your recommendations for the rest": the last one names no number.
  const last = line.slice(from).trim();
  for (const m of last.matchAll(/[,.!]\s+(?:and\s+)?|\s+and\s+/gi)) {
    const [so, then] = [last.slice(0, m.index).trim(), last.slice(m.index + m[0].length)];
    if (REST_ONLY.test(then) && (THE_REST.test(then) || YES_TO_ALL.test(then)) && (startsAnswer(so) || plainAnswer(so, open))) return [...parts, so, then];
  }
  return [...parts, last];
}

/** A question whose own words recommend something: a "yes" to it could mean either answer. */
const RECOMMENDS = /\b(?:recommend|suggest)/i;
/**
 * Whether "yes to all" could say something else than its recommendation: "Should we leave customers out?" can recommend
 * "Include them", and "Which contacts should we leave out?" only a few. Only a recommendation that is the yes to its
 * question goes through at once (yesIsPlain), never one guessed from how the question is worded. A plan read from text has
 * no such mark, so its recommendation must be a plain yes.
 */
const yesCouldBeEither = (d: OpenDecision): boolean => {
  if (!d.options) return !isPlainYes(d.recommendation ?? "");
  const pick = d.options.find((o) => o.recommended);
  if (!pick || RECOMMENDS.test(d.question) || d.options.some((o) => o.yes && !o.recommended) || SAYS_NO.test(pick.what)) return true;
  return !yesIsPlain(pick);
};

/** What a typed text names that is open, and what it says about it; null when it names nothing open. No label: `all as recommended`, or the rest. */
interface Said { label: string; names: string[]; answer: string }
type Reader = (text: string) => Said | null;
function readerOf(state: PlayState, pending: PendingRulings, open: OpenDecision[]): Reader {
  const byName = new Set(open.map((d) => d.name));
  const asked = pending.needsRuling ?? "";
  /** The open decisions a list of numbers names, or null when it names one that isn't open. */
  const numbersIn = (ids: string): string[] | null => {
    const typed = idsIn(ids);
    // A function's or routine's spec is prose: a number gw didn't find there still goes to Build, and answers nothing it did find.
    const known = typed.every((id) => byName.has(id) || (/^Q\d/.test(id) && namesQuestion(asked, id)));
    if (!known && !(buildsFunction(state.deliverable) && !pending.needsRuling && typed.every((id) => /\d/.test(id)))) return null;
    const names = typed.filter((id) => byName.has(id));
    for (const [, a, b] of ids.matchAll(/(\d+)\W*(?:[-–]|\bto\b)\W*(\d+)/gi)) for (const d of open) if (/^\d+$/.test(d.name) && +d.name > +a! && +d.name < +b!) names.push(d.name);
    return [...new Set(names)];
  };
  return (text) => {
    if (open.length && (THE_REST.test(text) || YES_TO_ALL.test(text))) {
      const count = countIn(text);
      return count === null || count === open.filter((d) => d.asked).length ? { label: "", names: [], answer: text } : null;
    }
    for (const d of open) {
      for (const key of keysOf(d)) {
        const said = afterKey(text, key);
        if (said !== null) return { label: d.name, names: [d.name], answer: said };
      }
    }
    const numbered = numberedAs(text);
    if (numbered) {
      const names = numbersIn(numbered.ids);
      return names && { label: numbered.ids.replace(/^(?:question|decision|ruling)\s+|[()[\]#]/gi, ""), names, answer: numbered.answer };
    }
    // A key the planner's text names, or any key when requirements.json can't be read, goes to Build too.
    const keyed = KEYED.exec(text);
    return keyed && (asked.includes(keyed[1]!) || pending.unreadable) ? { label: keyed[1]!, names: pending.unreadable ? [UNREADABLE] : [], answer: keyed[2] ?? keyed[3]! } : null;
  };
}

/** `all as recommended` answers every decision with a recommendation; `rest as recommended` only what has no answer of its own. */
const REST_ONLY = /\b(?:rest|others?|else)\b/i;
/** The words gw's own command takes every recommendation with (rulingsFor). */
const AS_PRINTED = /^(?:all|rest) as recommended$/i;
/** The decisions a text answers, each by one name: a question and the blocked requirement it is about are the same one. */
function answersFor(said: Said | null, open: OpenDecision[]): string[] {
  if (!said) return [];
  if (!said.label) return REST_ONLY.test(said.answer) ? [] : open.filter((d) => d.asked && d.recommendation !== null).map((d) => d.name);
  return said.names.map((n) => {
    const d = open.find((x) => x.name === n)!;
    return n === UNREADABLE ? said.label : !d.asked && d.alsoBy && open.find((x) => x.name === d.alsoBy)?.alsoBy === n ? d.alsoBy : n;
  });
}
/** One decision's part of a text that answers several. */
const partOf = (name: string, said: Said): string => (!said.label || /^as recommended/i.test(said.answer) ? `${name} as recommended` : `${name}: ${said.answer}`);

/** Two different answers to one decision in the same words: gw never picks one of them, whatever the person let stand. */
function clashes(typed: { text: string; said: Said | null }[], open: OpenDecision[]): Map<string, string[]> {
  const meaning = (d: OpenDecision | undefined, said: Said): string => {
    const answer = said.label ? said.answer : "as recommended";
    const to = d?.options && answerTo(d, open, answer);
    const option = typeof to === "object" ? ("pick" in to ? to.pick : to.option) : undefined;
    if (option) return `option ${option.key}`;
    return bare(!d?.options && classifyReply(answer) === "default" ? d?.recommendation ?? answer : answer).toLowerCase().replace(/\s+/g, " ");
  };
  const found = new Map<string, Map<string, string>>();
  for (const { text, said } of typed) {
    for (const name of answersFor(said, open)) {
      const answers = found.get(name) ?? new Map<string, string>();
      const is = meaning(open.find((d) => d.name === name), said!);
      if (!answers.has(is)) answers.set(is, text);
      found.set(name, answers);
    }
  }
  return new Map([...found].filter(([, answers]) => answers.size > 1).map(([name, answers]) => [name, [...answers.values()]]));
}

/**
 * Which of the words rule on something Gate A left open: they name it first, by the number or key it has in
 * needs-ruling.md, requirements.json, the audience counts or a function's or routine's spec. Words gw can't place are
 * `rest`, never a guess. So is a ruling that asks for a wait ("1: yes, once legal signs"), which no approval can keep,
 * unless the person said `--as-is`. So is one that settles nothing ("1: ?", "1: ask the client"), or two that differ on
 * one decision, whatever they said: `--as-is` answers nothing that is open. `signed`: words an approval already holds,
 * where the last answer is the one it was given on. `onReview`: the approval names the review it is for (`--expect`), which
 * shows each recommendation whole, so taking all of them in gw's own words is a yes to those texts, whatever they say.
 */
function sortWords(state: PlayState, words: string, pending: PendingRulings, open: OpenDecision[], asIs: GateDecision["asIs"] = false, signed = false, onReview = false): SortedWords {
  const byName = new Map(open.map((d) => [d.name, d]));
  const read = readerOf(state, pending, open);
  const every = linesOf(words).flatMap((line) => answersIn(line, open).map((text) => ({ text, line, said: read(text), stands: letStand(asIs, line), plain: plainAnswer(line, open) !== null })));
  // "Approve it" on a line of its own, beside the answers, is the approval they come with.
  const typed = every.some((x) => x.said) ? every.filter((x) => x.said || !onlyApproves(x.text)) : every;
  const starts = new Set(typed.flatMap(({ said }) => said?.names ?? []));
  /** The other open numbers a ruling may answer too: "1. yes 2. no", or "1: opted in 2: no" when nothing else answers 2. */
  const joined = (text: string, answer: string): string[] =>
    open.filter((d) => {
      const name = d.name.replace(/\W/g, "\\$&");
      return (/^[\w.]+\.\s/.test(text) && new RegExp(`\\s${name}\\.\\s`).test(answer)) || (!starts.has(d.name) && isNumberName(d.name) && new RegExp(`\\s${name}\\s*[:=]\\s`).test(answer.replace(/\([^)]*\)/g, "")));
    }).map((d) => d.name);

  /**
   * Whether this answer leaves another question's in doubt. gw can't tell a refusal from other words, so it never goes on
   * from a guess: an answer in the person's own words approves at once only where every other question has an answer of its
   * own, or where it stands behind its number and a colon, says a single thing, and "rest as recommended" follows on its own.
   * "1 yes, not 2, rest as recommended" and "1, skip 2, 3 yes" are shown back, with every answer.
   */
  const inOwnWords = ({ text, line, said }: (typeof typed)[number]): boolean => {
    if (!said?.label) return false;
    // "Q2: no; all as recommended" on a function's spec, whose question is 2: gw can't place Q2, and the rest would say yes to 2.
    const unplaced = idsIn(said.label).filter((id) => !byName.has(id)).map((id) => id.replace(/^\D+/, ""));
    const own = (d: OpenDecision) => typed.some((x) => x.said?.names.length === 1 && x.said.names[0] === d.name);
    if (open.some((d) => unplaced.includes(d.name) && !own(d) && typed.some((x) => x.said && (!x.said.label || x.said.names.includes(d.name))))) return true;
    const answer = said.answer.trim();
    if (plainYes(answer) || asRecommended(answer) || /^(?:no|nope)[.!]?$/i.test(answer)) return false;
    const about = open.filter((d) => said.names.includes(d.name));
    const chosen = about.length > 0 && about.every((d) => (d.recommendation && bare(answer).toLowerCase() === bare(d.recommendation).toLowerCase()) || (d.options && optionNamed(d.options, answer)));
    // `gw answer` takes the default for "skip", "whatever" and "nope, you decide". Here that would be a yes, and each could as
    // well be a no: only an answer that names the recommendation, and says nothing else, takes it at once.
    // One without a word, such as "-", decides nothing and is asked again.
    if (!chosen && /\p{L}/u.test(answer) && classifyReply(answer) === "default" && !NAMES_DEFAULT.test(bare(answer))) return true;
    const colon = (x: { text: string; line: string }) => x.line.includes(x.text) && /^[^:]*:/.test(x.text);
    // "1: yes, not the customers one" says one thing and then another; "1: 25 a day" says one.
    const goesOn = /^(?:yes|yep|yeah|no|nope|ok|okay|sure|agreed)\b|[,.;(+&]|\s[-–—]\s|\b(?:and|but|not|except|without|[qu]\d+)\b/i.test(answer);
    if (said.names.length > 1 && !chosen && (goesOn || !colon({ text, line }))) return true;
    // Another question named inside this answer, by its number or key. An amount ("within 2 weeks") names none; "leave 2 out of it" does.
    const names = (d: OpenDecision) => !said.names.includes(d.name) && [d.name, ...keysOf(d)].some((name) => [...answer.matchAll(new RegExp(String.raw`(?<![\w.])0*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w%]|[.:]\d)`, "gi"))].some((m) => /^\s*out\b/i.test(answer.slice(m.index + m[0].length)) || !counted(answer.slice(m.index + m[0].length).trim())));
    // "1 yes, 2 yes, 3 yes, but not 2", where that question would get a yes; and "1: yes, but not 2; rest as recommended".
    const saysYes = (d: OpenDecision) => typed.some((x) => x.said?.names.includes(d.name) && (plainYes(x.said.answer) || classifyReply(x.said.answer) === "default"));
    if (!chosen && open.some((d) => names(d) && ((!colon({ text, line }) && saysYes(d)) || (!own(d) && (saysYes(d) || typed.some((x) => x.said && !x.said.label)))))) return true;
    const at = typed.findIndex((x) => x.said?.names.includes(said.names[0]!));
    return typed.some((x, i) => {
      if (!x.said || x.said.names.some((n) => said.names.includes(n))) return false;
      if (!x.said.label) {
        const alone = /^(?:and )?(?:the )?(?:all|rest|others) (?:as )?recommended[.!]?$/i.test(x.text.trim()) && (x.line === x.text || /,\s*$/.test(x.line.slice(0, x.line.indexOf(x.text))));
        return !chosen && !(colon({ text, line }) && alone && !goesOn);
      }
      if (x.said.names.length < 2 || (chosen && i < at)) return false;
      return !(colon({ text, line }) && (colon(x) || (x.line.includes(x.text) && asRecommended(x.said.answer))) && !goesOn && (x.line !== line || i < at || /^\s*[,.;!?]/.test(line.slice(line.indexOf(text) + text.length)) || /[.;!?]$/.test(text)));
    });
  };
  // Then every answer is shown, not only that one: what the list or the rest gives the other question is what to look at.
  const inDoubt = !signed && typed.some((x) => !x.stands && inOwnWords(x));

  const given: { text: string; names: string[]; answer: string; rest: boolean; stands: boolean }[] = [];
  const sorted: SortedWords = { rulings: [], answers: new Map(), picked: new Map(), rest: [], refused: [], confirm: [], unsettled: [], twice: [], unplaced: [], doubt: inDoubt };
  const holder = new Map<string, number>();
  /** Shown back first: right as it is, once the person has seen what Build is told. */
  const showBack = (line: string, names: string[]) => {
    sorted.rest.push(line);
    sorted.refused.push(line);
    sorted.confirm.push({ line, names });
    for (const n of names) holder.set(n, -1);
  };
  const clash = signed ? new Map<string, string[]>() : clashes(typed, open);
  for (const [name, answers] of clash) {
    sorted.unsettled.push({ line: answers[0]!, name, names: byName.has(name) ? [name] : [UNREADABLE], why: "both", answers });
    holder.set(byName.has(name) ? name : UNREADABLE, -1);
  }
  /** What is left of a text without the decisions that got two answers. Its part of those is kept as words that answer nothing. */
  const apart = typed.flatMap((x) => {
    const names = answersFor(x.said, open);
    const both = names.filter((n) => clash.has(n));
    if (!both.length) return [x];
    for (const n of both) {
      const part = names.length === 1 ? x.text : partOf(n, x.said!);
      sorted.rest.push(part);
      sorted.twice.push(part);
      if (!x.stands) sorted.refused.push(part);
    }
    if (!x.said!.label) return [x];
    return names.filter((n) => !clash.has(n)).map((n) => ({ ...x, text: partOf(n, x.said!), said: { ...x.said!, label: n, names: [n] } }));
  });
  for (const { text, said, stands, plain } of apart) {
    const rest = Boolean(said && !said.label);
    const takes = said && !rest && classifyReply(said.answer) === "default";
    const about = said && !rest ? said.names.map((n) => byName.get(n)!) : [];
    // Each decision on its own: "1-2: after-legal" can be an option of one and the person's own words for the other.
    const to = about.filter((d) => d.options).map((d) => answerTo(d, open, said!.answer));
    const problem = to.flatMap((x) => (typeof x === "object" && "why" in x ? [x] : []))[0];
    // Not judged by its words: "none of it" and "mail them" look alike to gw, so the person sees what Build would be told.
    const toConfirm = to.some((x) => x === "own" || (typeof x === "object" && "pick" in x && x.unsure)) || (inDoubt && !rest);
    const picked = to.length > 0 && !toConfirm;
    // "yes but only after legal signs": Build can't be held to it, so the person sees that it starts now.
    const conditional = Boolean(said) && about.some((d) => !d.options) && setsCondition(said!.answer);
    // "1 yes, 2 leads each": the end of the first answer, or the second one.
    const inside = plain && said && !signed ? [...said.answer.matchAll(new RegExp(String.raw`[,.!?]\s+(?:and\s+)?(?=${PLAIN_ID}\s)`, "gi"))].map((m) => plainAnswer(said.answer.slice(m.index + m[0].length), open)).find((x) => x && !x.sure && idsIn(x.ids).some((n) => !starts.has(n))) : undefined;
    if (inside) {
      sorted.unsettled.push({ line: `${inside.ids} ${inside.answer}`, name: inside.ids, names: idsIn(inside.ids), why: "amount" });
      for (const n of idsIn(inside.ids)) holder.set(n, -1);
    }
    const why = !said || rest ? null
      : problem ? problem.why
      : picked ? null
      : CLOCK.test(text) ? "clock"
      // "1. yes 2. no" and "1. cap at 2. Then weekly" look the same.
      : joined(text, said.answer).length ? "joined"
      : !takes || to.length || !/[\p{L}]/u.test(said.answer) ? unsettled(said.answer)
      : about.some((d) => d.recommendation === null) ? "none"
      : about.some((d) => !d.follow) ? "against" : null;
    if (said && why) {
      sorted.unsettled.push({ line: text, name: said.label, names: why === "joined" ? [...said.names, ...joined(text, said.answer)] : said.names, why, ...(problem?.option ? { option: problem.option } : {}) });
      for (const n of said.names) holder.set(n, -1);
    } else if (said && (stands || ((picked || !asksToWait(text)) && !toConfirm && !conditional))) {
      for (const n of said.names) holder.set(n, given.length);
      given.push({ text, names: said.names, answer: said.answer, rest, stands });
      continue;
    } else if (said && (toConfirm || (conditional && !asksToWait(text)))) {
      showBack(text, said.names);
      continue;
    }
    // "2 weeks is too long": question 2's answer, or an amount. gw doesn't guess which, and an answer it has goes before.
    const either = said || signed ? null : plainAnswer(text, open);
    if (either && idsIn(either.ids).some((n) => !starts.has(n))) sorted.unsettled.push({ line: text, name: either.ids, names: idsIn(either.ids), why: "amount" });
    // A ruling on a number gw doesn't know is never dropped: once the person lets it stand, Build reads it too.
    const stray = said ? null : numberedAs(text);
    const refusing = stray && notGiven(null, open, stray.answer);
    if (refusing) sorted.unsettled.push({ line: text, name: stray.ids, names: [], why: "elsewhere", option: refusing });
    if (stray && !refusing && open.some((d) => d.asked) && /\d|^\W*(?:[a-z]|[ivx]{2,4})(?:\W+(?:(?:and|to)\W+)?(?:[a-z]|[ivx]{2,4}))*\W*$/i.test(stray.ids) && !CLOCK.test(text) && unsettled(stray.answer) === null) {
      sorted.unplaced.push(text);
      if (stands) {
        given.push({ text, names: [], answer: stray.answer, rest: false, stands });
        continue;
      }
    }
    sorted.rest.push(text);
    if (!stands) sorted.refused.push(text);
  }
  // "rest as recommended" is for what has no ruling of its own, wherever it stands.
  const restAt = given.findIndex((g) => g.rest);
  if (restAt >= 0) {
    const left = open.filter((d) => !holder.has(d.name) && d.follow && d.asked);
    // What a yes comes to is shown for all of them, once, when for one of them it could be the opposite.
    if (!signed && YES_TO_ALL.test(given[restAt]!.text) && left.some(yesCouldBeEither)) sorted.eitherWay = given[restAt]!.text;
    const seeFirst = (sorted.eitherWay !== undefined || inDoubt) && !given[restAt]!.stands;
    for (const d of left) {
      if (seeFirst) {
        showBack(`${d.name} as recommended`, [d.name]);
        continue;
      }
      const to = given[restAt]!.stands || !d.options || (onReview && AS_PRINTED.test(given[restAt]!.text)) ? null : answerTo(d, open, "as recommended");
      if (typeof to === "object" && to && "pick" in to && to.unsure) showBack(`${d.name} as recommended`, [d.name]);
      else (holder.set(d.name, restAt), given[restAt]!.names.push(d.name));
    }
  }
  const some = given.some((g) => !g.rest && g.names.length);
  given.forEach((g, i) => {
    const held = g.names.filter((n) => holder.get(n) === i);
    for (const n of held) {
      sorted.answers.set(n, g.rest ? "as recommended" : g.answer);
      const d = byName.get(n)!;
      const to = d.options && answerTo(d, open, g.rest ? "as recommended" : g.answer);
      if (typeof to === "object" && "pick" in to) sorted.picked.set(n, to.pick);
    }
    // Written out when it no longer covers all it says, or reads as if it covered what was ruled on alone.
    // "yes to all" says nothing of what it picks to whoever reads it later, so it is always written out.
    const whole = g.rest ? !YES_TO_ALL.test(g.text) && open.every((d) => !d.asked || holder.get(d.name)! >= 0) && !(some && /\ball\b|everything(?! else)|^as\b/i.test(g.text)) : held.length === g.names.length;
    if (whole) return void (g.rest && i !== restAt ? 0 : sorted.rulings.push(g.text));
    for (const n of held) sorted.rulings.push(g.rest || /^as recommended/i.test(g.answer) ? `${n} as recommended` : `${n}: ${g.answer}`);
  });
  for (const d of open) if (d.alsoBy && !sorted.answers.has(d.name) && sorted.answers.has(d.alsoBy) && holder.get(d.name) !== -1) sorted.answers.set(d.name, sorted.answers.get(d.alsoBy)!);
  return sorted;
}

/** The open decisions an approval's words don't answer. */
const unanswered = (open: OpenDecision[], sorted: SortedWords): OpenDecision[] => open.filter((d) => d.asked && !sorted.answers.has(d.name));

/**
 * The live counts Gate A's rulings depend on, read before anything decides what the person's words answer. `justEmptied`
 * are the cuts that were not empty in the counts the person was shown. `forget` puts those counts back, so a refusal
 * leaves the play as it was.
 */
function liveCuts(f: Factory, state: PlayState, gate: "A" | "B", byRuling = false): { cuts: CutCount[]; justEmptied: CutCount[]; pending: PendingRulings; forget: () => void } {
  if (gate !== "A") return { cuts: [], justEmptied: [], pending: { needsRuling: null, blocked: [] }, forget: () => {} };
  const shown = new Set(emptyCuts(loadCutCounts(playDir(f, state))).map((c) => c.name));
  const path = join(playDir(f, state), CUT_COUNTS);
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  const forget = () => (before === null ? rmSync(path, { force: true }) : writeAtomic(path, before));
  try {
    const cuts = state.deliverable === "workflow" ? previewCuts(f, state) : [];
    return { cuts, justEmptied: emptyCuts(cuts).filter((c) => !shown.has(c.name) && (byRuling || !expectsNone(c))), pending: pendingRulings(f, state), forget };
  } catch (e) {
    forget();
    throw e;
  }
}

/** The audience cuts that aren't empty in the recorded counts, and may be by now. */
const mayBeEmpty = (f: Factory, state: PlayState, recorded: PendingRulings): OpenDecision[] =>
  loadCutCounts(playDir(f, state)).filter((c) => !recorded.emptyCuts?.some((e) => e.name === c.name)).map((c) => ({ name: c.name, question: cutLine(c), recommendation: null, follow: false, asked: false }));

/** A person's reasons for missing gold data, in the order they gave them, each once. */
const goldReason = (flag: string | undefined, without: readonly string[]): string => [...new Set([...(flag?.trim() ? [flag.trim()] : []), ...without])].join("; ");

/** The checks of this plan that need past results the client doesn't have, by id. */
export function withoutGold(f: Factory, ref: PlayRef): string[] {
  return existsSync(join(playDir(f, ref), "contract.json")) ? goldGaps(f, ref).map((g) => g.slice(0, g.indexOf(":"))) : [];
}

/** The lines of an approval that say the person has no past results (no-data.ts), taken out of its words: they are the reason that data is missing. */
function wordsWithout(f: Factory, state: PlayState, words: string): { without: string[]; words: string } {
  const lines = linesOf(words);
  const without = lines.filter(saysNoPastResults);
  if (!without.length || !withoutGold(f, state).length) return { without: [], words };
  return { without, words: lines.filter((line) => !without.includes(line)).join("\n") };
}

/**
 * A refusal of the words beside a reason for missing past results keeps that reason. Where none was given, the refusal
 * says what to type and prints the command that goes ahead without that data, so whatever a person wrote about it, one
 * more step takes them on. The reason in it is gw's own, which says only what the person does. An agent may run whatever
 * comes last, so that is the command that sends the plan back, unless their words clearly say to go on.
 */
function besideGold(f: Factory, state: PlayState, gate: "A" | "B", e: WordsRefused, typed: string, without: string[], flags: ApprovalFlags, settled: CommandFlags): WordsRefused {
  // Only Gate A takes that reason: at Gate B the plan is built, and the checks without data are named there.
  if (gate === "B") return e;
  const ids = withoutGold(f, state);
  const { commands } = e;
  if (without.length) return new WordsRefused(e.why, commands, typed, e.canStand, { ...e.parts, settled: [...without, ...e.parts.settled], means: [goldMeans(ids), ...e.parts.means] }, e.isReason);
  if (!ids.length || flags.waiveGold || holdoutsDecision(f, state.client)) return e;
  // Said only beside words that are neither a yes nor a ruling: those could be about this data, and others are not.
  const about = e.parts.left.filter((line) => !numberedAs(line));
  if (!about.length || about.length < e.parts.left.length || e.parts.asked.length) return e;
  const parts = { ...e.parts, noGold: true };
  const why = `${e.why}${e.why.endsWith("\n") ? "" : " "}${aboutGold(ids)}`;
  const open = openDecisions(f, state).filter((d) => e.parts.open.includes(d.name));
  const own = open.filter((d) => !d.follow).map((d) => `${d.name}: <your ruling>`);
  const comment = [...e.parts.settled, ...own, ...(open.length > own.length ? [`${e.parts.settled.length || own.length ? "rest" : "all"} as recommended`] : [])].join("\n");
  const go = approveCommand(f, state, "A", { ...settled, waiveGold: WITHOUT_RESULTS }, comment || undefined, flags.asIs === true);
  const goesAhead = `If you have no past results to check the play against, this goes ahead without them: ${go}`;
  const { go: rest, back } = typeof commands === "string" ? { go: commands, back: "" } : commands;
  const order = saysToGoOn(about.join("\n")) ? { go: [rest, back].filter(Boolean).join(" "), back: goesAhead } : { go: `${rest} ${goesAhead}.`, back: back || `To send it back: ${rejectCommand(f, state, "A", withoutRepAnswers(f, state, e.words), flags)}.` };
  return new WordsRefused(why, order, e.words, e.canStand, parts, e.isReason);
}

const aboutGold = (ids: readonly string[]): string => `This plan would check itself against a list of past results (${ids.join(", ")}), and none is on file. If you have none, say so: type "We have no past results".`;
const goldMeans = (ids: readonly string[]): string => `the past results to check the play against (${ids.join(", ")}) → it goes ahead without them, and Gate B says why`;

/**
 * The one reading of an approval's words, for the CLI, the popup and the board (ORCHID-756). A comment is a yes only when
 * the whole of it is (isYes); at Gate A its lines may also be rulings on what is open. Anything else throws
 * WordsRefused, before Clay is asked anything, unless the person said `--as-is`. Never "it reads like agreement".
 */
function readApproval(f: Factory, state: PlayState, gate: "A" | "B", comment: string | undefined, given: ApprovalFlags): SortedWords & { open: OpenDecision[]; live: ReturnType<typeof liveCuts>; without: string[]; words: string } {
  const typed = comment?.trim() ?? "";
  const { without, words } = gate === "A" && !given.byRuling ? wordsWithout(f, state, typed) : { without: [], words: typed };
  const flags = without.length ? { ...given, waiveGold: goldReason(given.waiveGold, without) } : given;
  const yes = !words || isGateYes(words, gate);
  const sort = (pending: PendingRulings, maybe: OpenDecision[] = []): SortedWords & { open: OpenDecision[] } => {
    const open = gate === "A" ? [...openDecisions(f, state, pending), ...maybe] : [];
    const sorted = sortWords(state, yes ? "" : words, pending, open, flags.asIs, false, flags.expectedArtifactHash !== undefined);
    if (sorted.unsettled.length || sorted.refused.length) throw refusedWords(f, state, gate, words, sorted, open, pending, flags, typed, without);
    return { ...sorted, open };
  };
  // Any audience cut may turn out to be empty; nothing else that can be ruled on depends on Clay.
  const recorded: PendingRulings = gate === "A" ? pendingRulings(f, state) : { needsRuling: null, blocked: [] };
  sort(recorded, gate === "A" ? mayBeEmpty(f, state, recorded) : []);
  const live = liveCuts(f, state, gate, flags.byRuling);
  if (live.justEmptied.length && words) {
    // Shown first: words typed before the person could see it can't be their ruling on it. The new counts stay recorded, so the next approval has seen them.
    const one = live.justEmptied.length === 1;
    const now = reviewToRead(f, state, gate, flags);
    throw new FactoryError(
      `Nothing was approved: ${one ? "an audience cut has" : "audience cuts have"} become empty since you were shown the counts: ${live.justEmptied.map(cutLine).join("; ")}. Decide what to do about ${one ? "it" : "them"}, then approve with --comment "${live.justEmptied[0]!.name}: <your ruling>"${one ? "" : " and a line for each other"}, or reject to replan.${inRefusal(now.lines)}`.trimEnd(),
    );
  }
  try {
    return { ...sort(live.pending), live, without, words };
  } catch (e) {
    live.forget();
    throw e;
  }
}

/** Why nothing the plan has in golive.md would go live, with the replan that says what to change. `typed`: the flags the person used, kept in the command. */
function goLiveRefusal(f: Factory, state: PlayState, typed?: Parameters<typeof goOnWords>[0]): string | null {
  if (state.deliverable !== "workflow") return null;
  const again = (words: string) => `Reject to Plan so it is rewritten: gw reject ${refString(state)} --gate B --to plan${goOnWords(typed)} --comment "${words}"`;
  const shut = neverTurnsOn(f, state);
  if (shut) return `Gate B: nothing was approved. ${shut.why}. ${again(shut.replan)}`;
  const edits = goLiveEdits(f, state);
  return typeof edits === "string" ? `Gate B: nothing was approved. ${edits}. ${again("rewrite golive.md as edits Publish can apply")}` : null;
}

/** A plan no approval can pass is refused as that, whatever was typed: a printed `--as-is` command would only be refused in turn. */
function refuseUnapprovable(f: Factory, state: PlayState, gate: "A" | "B"): void {
  const problem = gate === "A" ? gateAArtifactProblem(f, state, state) : gateAEnded(f, state, state);
  // golive.md changed since Gate A ends that approval too: what is wrong with it says more, as in gateReplan.
  if (problem) throw new FactoryError((gate === "B" && !("undo" in problem && problem.undo) && goLiveRefusal(f, state)) || problem.message);
  const listed = gate === "B" ? listedAfterGateA(f, state, true) : null;
  if (listed) throw new FactoryError(`Gate B: ${listed.message}`);
}

/** How each kind of unsettled ruling is described. */
const UNSETTLED: Record<Unsettled["why"], string> = {
  open: "doesn't say what you decide",
  script: "is in a script gw can't read",
  stop: "says no to the whole play",
  clock: "reads as a clock time",
  joined: "runs several numbers together (put ; between them)",
  both: "gives it more than one answer",
  none: "takes a recommendation the planner didn't give",
  against: "takes a recommendation that says no, waits or sets a condition",
  elsewhere: "names an option this version of the plan can't give",
  amount: "could be an answer or an amount (put a colon after the number if it is the answer)",
};

/** Words that name an option approving can't give: which one, what it does, and the command that does that. */
function namesOption(f: Factory, state: PlayState, u: Unsettled, words: string, flags: ApprovalFlags): string {
  const o = u.option;
  if (!o) return `"${u.line}" ${UNSETTLED[u.why]}`;
  const back = rejectCommand(f, state, "A", words, flags);
  const instead: Record<DecisionAction, string> = {
    replan: `sends the plan back: ${back}`,
    reject: `stops here: gw stop ${refString(state)} --comment ${words.trim() ? quoteArg(asTyped(words)) : `"<why>"`}`,
    wait: `waits here until that is done: leave the gate open, and approve once it is`,
    approve: `builds this version`,
    later: `needs a recommendation that works in this version, so it can't be picked: send the plan back: ${back}`,
  };
  return `"${u.line}" names ${o.id ? `\`${o.id}\`` : "an option"}, which this version can't give. It ${instead[o.action]}`;
}

/** What leaves every row with nobody, and the ways on, when the question that is still open is that one and the refusal doesn't say it yet. */
function noneGetIt(f: Factory, state: PlayState, missing: readonly OpenDecision[], also: string): string {
  const lead = missing.some((d) => d.options?.some((o) => o.id === HOLD_ALL)) ? nothingHandedOff(f, state).find((x) => x.key === NO_REPS) : undefined;
  return lead && !also.includes(lead.text) ? ` ${lead.text}.` : "";
}

/** The refusal of an approval's words. Every command in it carries the same flags, and what those need shown is said in it once. */
function refusedWords(f: Factory, state: PlayState, gate: "A" | "B", words: string, sorted: SortedWords, open: OpenDecision[], pending: PendingRulings, given: ApprovalFlags, typed: string, without: string[]): WordsRefused {
  refuseUnapprovable(f, state, gate);
  // Named here too, so the command below settles everything the approval lacks and isn't refused in turn.
  const settled = withMissingConsents(f, state, gate, given);
  return besideGold(f, state, gate, wordsRefused(f, state, gate, words, sorted, open, pending, settled), typed, without, given, settled.flags);
}

/** The refusal of words that aren't a yes or a ruling, or of rulings that leave something open: what gw read, what still needs an answer, and the commands to choose from. */
function wordsRefused(f: Factory, state: PlayState, gate: "A" | "B", words: string, sorted: SortedWords, open: OpenDecision[], pending: PendingRulings, { flags, also }: Settled): WordsRefused {
  // Who the reps are is never in a command that sends the plan back.
  const back = withoutRepAnswers(f, state, words);
  const withAsIs = sortWords(state, isGateYes(words, gate) ? "" : words, pending, open, true);
  const missing = unanswered(open, withAsIs);
  const leftOpen = new Set(sorted.unsettled.flatMap((u) => u.names));
  const example = exampleOf(missing.find((d) => leftOpen.has(d.name)) ?? missing[0]);
  const still = (missing.length ? ` Still open: ${missing.map(decisionLine).join("; ")}.${example ? ` Answer ${missing.length === 1 ? "it" : "each"} by its number or name, for example "${example}".` : ""}` : "") + also + noneGetIt(f, state, missing, also);
  const settled = { settled: sorted.rulings, means: meaningOf({ ...sorted, open }), asked: sorted.confirm.map((c) => c.line), open: missing.map((d) => d.name) };
  // What the person ruled on stays as typed; what they left out takes the recommendation, or waits for their words.
  // Next to a ruling gw can't place, or an answer that may be about another question, a recommendation filled in could
  // contradict it: each open one waits for their words.
  const doubt = sorted.doubt || (missing.length > 0 && sortWords(state, [...sorted.rulings, ...sorted.confirm.map((c) => c.line), "rest as recommended"].join("\n"), pending, open).doubt);
  // "1: yes; 3: yes; not 2" or "1 yes; no to the rest": a line that is about question 2, and is no answer gw can read.
  const left = sorted.refused.filter((l) => !sorted.confirm.some((c) => c.line === l));
  const named = (d: OpenDecision) => left.some((l) => /\b(?:rest|others?|else|all|everything)\b/i.test(l) || [d.name, ...keysOf(d)].some((n) => new RegExp(String.raw`(?<![\w.])0*${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w%]|[.:]\d)`, "i").test(l)));
  const asks = missing.filter((d) => !d.follow || leftOpen.has(d.name) || sorted.unplaced.length || doubt || named(d));
  const unasked = sorted.unsettled.filter((u) => !numberedAs(`${u.name}: x`)).map((u) => u.name).filter((n) => !missing.some((d) => d.name === n));
  const finish = (kept: string[]) => [...kept, ...[...unasked, ...asks.map((d) => d.name)].map((n) => `${n}: <your ruling>`), ...(missing.length > asks.length ? [`${kept.length || asks.length || unasked.length ? "rest" : "all"} as recommended`] : [])].join("\n");

  if (sorted.unsettled.length) {
    const nameOf = (n: string) => (numberedAs(`${n}: x`) ? `question ${n}` : n);
    const what = sorted.unsettled.filter((u) => !u.option).map((u) => (u.answers ? `${u.answers.map((a) => `"${a}"`).join(" and ")} are different answers to ${nameOf(u.name)} (give one)` : `"${u.line}" ${UNSETTLED[u.why]}`)).join(", ");
    const elsewhere = sorted.unsettled.filter((u) => u.option).map((u) => `${namesOption(f, state, u, back, flags)}.${asksBeside(f, state, back)}`).join(" ");
    const names = [...new Set(sorted.unsettled.map((u) => nameOf(u.name)))];
    // What was said about a decision that is still open is quoted above, and its place in the command waits for one answer.
    const others = sorted.rest.filter((l) => !sorted.unsettled.some((u) => u.line === l) && !sorted.twice.includes(l));
    return new WordsRefused(
      `Nothing was approved${elsewhere ? `. ${elsewhere} ` : ": "}${what ? `${what}, so ` : ""}${what || !elsewhere ? names.join(" and ") : names.join(" and ").replace(/^question/, "Question")} still need${names.length === 1 ? "s" : ""} your decision, and approving ${approvingDoes(state, gate)}.${still}`,
      { go: `To approve, put your decision in: ${approveCommand(f, state, gate, flags, finish([...sorted.rulings, ...others]), flags.asIs === true)}.`, back: `To send it back: ${rejectCommand(f, state, gate, "", flags)}.` },
      words,
      false,
      { ...settled, left: sorted.rest },
    );
  }
  const canStand = !missing.length;
  // What only needs a "yes, I mean that" once it was shown, or can't be kept: `--as-is` is for these. It is never the way past how an answer was written.
  const meant = sorted.refused.filter((l) => !sorted.unplaced.includes(l) && (withAsIs.rulings.includes(l) || sorted.confirm.some((c) => c.line === l)));
  const other = sorted.refused.filter((l) => !meant.includes(l));
  if (other.length && !sorted.confirm.length && (missing.length || other.every((l) => sorted.unplaced.includes(l)))) {
    const asked = open.filter((d) => d.asked);
    const unplaced = other.filter((l) => sorted.unplaced.includes(l));
    const typed = words;
    const beside = other.filter((l) => !unplaced.includes(l));
    const own = withAsIs.rulings.filter((l) => !unplaced.includes(l));
    // One question that gw couldn't tell apart: everything typed answers it, under the one number it has.
    const whole = asked.length === 1 && unplaced.length ? [`${asked[0]!.name}: ${[...own.map((l) => numberedAs(l)?.answer ?? l), ...unplaced].join(" / ")}`] : null;
    const problem = [
      ...(unplaced.length ? [`"${unplaced.join("; ")}" ${unplaced.length === 1 ? "starts" : "start"} with a number that no open decision has (${asked.length === 1 ? "the only one is" : "they are"} ${asked.map((d) => d.name).join(", ")})`] : []),
      ...(beside.length ? [`"${beside.join("; ")}" isn't a plain yes or a ruling that starts with the number or key of an open decision`] : []),
    ].join(", and ");
    const filled = missing.length > asks.length;
    return new WordsRefused(
      `Nothing was approved: ${problem}, and approving ${approvingDoes(state, gate)}.${still}`,
      { go: `To approve, ${whole ? "with your words as the answer to it" : `${own.length ? "keeping your rulings" : filled ? "" : "put your decision in"}${filled ? `${own.length ? " and " : ""}taking the recommendation where you gave no ruling` : ""}`}: ${approveCommand(f, state, gate, flags, whole ? whole[0] : finish(own), meant.length > 0 || flags.asIs === true)}.${beside.length || (unplaced.length && !whole) ? ` It leaves out "${(whole ? beside : other).join("; ")}".` : ""}`, back: `To send it back with your words: ${rejectCommand(f, state, gate, typed, flags)}.${asksBeside(f, state, typed)}` },
      typed,
      canStand,
      { ...settled, left: sorted.refused },
    );
  }
  if (!sorted.refused.length) {
    // Nothing wrong with the words: they just don't cover everything.
    const bare = words && !flags.asIs && isBareAcknowledgement(words) ? `A ruling needs more than an acknowledgement (got "${oneLine(words)}"). ` : "";
    return new WordsRefused(
      `${bare}Gate A has decisions only you can make: ${describePending(pending, open)}. Nothing was approved.${still}`,
      `To approve, ${missing.length > asks.length ? `${sorted.rulings.length ? "keeping your rulings and " : ""}taking the recommendation where you gave no ruling` : "put your decision in"}: ${approveCommand(f, state, gate, flags, finish([...sorted.rulings, ...sorted.rest]), flags.asIs === true)}. Change any answer first: --comment "<number or key>: <your ruling>". To replan instead: gw reject ${refString(state)} --gate A${goOnWords(flags.vouched?.typed)} --comment "<what to change>".`,
      words,
      false,
      { ...settled, left: sorted.rest },
    );
  }
  const isnt = withAsIs.rest.length || sorted.unplaced.length ? `isn't a plain yes${open.some((d) => d.asked) ? " or a ruling that starts with the number or key of an open decision" : ""}` : "asks for a wait, which an approval can't keep";
  const toConfirm = sorted.refused.every((x) => sorted.confirm.some((c) => c.line === x));
  const shown = new Set(sorted.confirm.flatMap((c) => c.names));
  const ruled = ruledOn({ ...withAsIs, open: open.filter((d) => shown.has(d.name)) });
  // Who a rep is gets saved, so the person sees what gw makes of it, and the command says it in full.
  const reps = gate === "A" ? repsReadBack(f, state, withAsIs) : null;
  const inFull = (line: string) => (reps ? line.replaceAll(reps.answer, reps.inFull) : line);
  const told = ruled.map((x) => {
    if (reps && x.name === reps.name) return `${x.question} → the client's rep list`;
    const pick = withAsIs.picked.get(x.name);
    if (!pick) return `${x.question} → "${x.ruling}"`;
    const which = pick.recommended ? "the recommended option" : pick.action === "later" ? "for after go-live" : "not the recommended option";
    const picks = plainYes(withAsIs.answers.get(x.name)!) ? `yes → "${pick.what}" (${which}${pick.id ? `, \`${pick.id}\`` : ""})` : `→ ${x.ruling}`;
    return `${x.question} ${picks}${pick.doubted ? " (this builds this version, whatever its text says)" : ""}`;
  }).concat(sorted.confirm.filter((c) => !c.names.length).map((c) => `"${c.line}" → goes to Build as written, and answers none of the open questions`)).join("; ");
  const own = ruled.some((x) => !withAsIs.picked.has(x.name) && !asRecommended(withAsIs.answers.get(x.name) ?? ""));
  const why = toConfirm
    ? `${reps ? `${reps.reads}. ` : ""}Nothing was approved yet: Build would be told exactly this${own ? ", in your words" : ""}, and ${approvingDoes(state, gate) === "starts Build right away" ? "would start right away" : `approving ${approvingDoes(state, gate)}`}: ${told}. Approve only if that says what should happen.${still}`
    : `${reps ? `${reps.reads}. ` : ""}Nothing was approved: "${sorted.refused.join("; ")}" ${isnt}, and approving ${approvingDoes(state, gate)}.${still}`;
  const vague = classifyReply(words) === "vague" ? `${WHAT_IS_WRONG} ` : "";
  const line = inFull(canStand ? words : finish([...withAsIs.rulings, ...withAsIs.rest]));
  const again = wordsAgain(f, state, line);
  const what = again.asks
    ? "without your answers, which an approval doesn't change"
    : canStand
    ? withAsIs.rulings.length ? "with your rulings going to Build and any other words only on record" : "with your words on record and changing nothing"
    : "with your words on record and every open decision answered";
  return new WordsRefused(
    why,
    // `--as-is` never takes a recommendation the person hasn't been shown: it could be the question they turned down.
    { go: doubt && missing.length && !again.asks
      ? `To approve, put your decision in: ${approveCommand(f, state, gate, flags, again.beside, flags.asIs === true)}.`
      : `To approve exactly what the gate shows, ${what}: ${approveCommand(f, state, gate, flags, again.beside, !again.asks || !!again.beside)}.`, back: `To send it back with your words: ${vague}${rejectCommand(f, state, gate, back, flags)}.${asksBeside(f, state, back)}` },
    words,
    canStand,
    { ...settled, left: sorted.refused },
    sorted.confirm.length > 0,
  );
}

/** One answer to a decision that works as it is typed; null for one that only the person's own words can answer. */
function exampleOf(d: OpenDecision | undefined): string | null {
  if (!d) return null;
  if (d.follow) return `${d.name}: as recommended`;
  // An answer that hands nothing to anyone is never the one gw puts forward: the review names it with what it does.
  if (d.options?.some((o) => o.id === HOLD_ALL)) return null;
  const option = d.options?.find((o) => o.gives && o.id && !o.doubted);
  return option ? `${d.name}: ${option.id}` : null;
}

/**
 * A refusal's reason, for the play's history. Under it a refusal can print the whole review, with the names and addresses
 * of the client's reps and what a saved filter holds, and git takes the history.
 */
export const reasonOnRecord = (message: string): string => message.split("\n")[0]!;

/** A review for a refusal: the hash its command may carry, and what it has to print beside that. */
interface ToRead {
  hash?: ReadHash;
  /** What changed, and the review as it is now. None when the person has read the review this hash is of. */
  lines: string[];
  /** Gate A's list as it is now, when this is the review of now. */
  list?: GateAList | null;
  /** Gate B: the review an approval covers, when Clay still shows what it did. */
  covers?: CoveredReview;
}
type How = "last" | "clay" | "final" | "now";
const changedSince = (gate: "A" | "B", how: How) => (how === "final" ? `Gate ${gate}: nothing was approved, because it changed since the review last shown.` : `Gate ${gate} changed since the review last shown.`);

/**
 * The only place a printed command gets its hash from. A plan that changes before they run the command is refused, not
 * approved; and one that changed already is shown in the refusal itself, so nobody pastes a yes to what they didn't read.
 * - `last`: the hash they named, or the review they were shown last, if nothing changed since. Else the review of now.
 * - `clay`: the same, and at Gate B Clay is asked too, whatever was named.
 * - `final`: the same as `clay`, as an approval's last check, so none is recorded over a file that changed since the
 *   review was shown. What it returns is the whole refusal, so it says that nothing was approved.
 * - `now`: the review of now, whatever was shown. `head` says why, in place of what changed.
 */
function reviewToRead(f: Factory, state: PlayState, gate: "A" | "B", d: ApprovalFlags, how: How = "last", head?: string[]): ToRead {
  const read = (hash: string) => hash as ReadHash;
  const given = d.expectedArtifactHash;
  const last = given ?? (gate === "B" ? lastReviewHash(f, state) : undefined) ?? previews(f, state, gate)[0]?.hash;
  // One a kill cut short was held against all it was given on already (refuseIfNotAsGiven).
  const since = !d.recorded && last !== undefined ? gateChangesSince(f, state, gate, last) : null;
  const moved = since?.previewFound && !since.same ? since : null;
  const seen = d.recorded || since?.same ? last : undefined;
  if (how === "last" && seen !== undefined) return { hash: read(seen), lines: [] };
  const what = moved && whatMoved(f, state, gate, moved, d.vouched?.typed).what;
  const standards = noStandards(f, state, { ...d, gate, decision: "approved" }).also;
  if (gate === "B" && how !== "now" && listsSteps(f, state, { gate, decision: "approved" })) {
    // One a kill cut short was held against all else it showed before this, so here only its steps are.
    const bound = d.recorded ? reviewRead(f, state, "B", given)?.bound : undefined;
    const compared = comparedSteps(f, state, bound ?? readGate(f, state, "B").hash, given ?? (moved ? last : undefined));
    const covered = !compared || "covers" in compared;
    if (covered && seen !== undefined) return { hash: read(seen), lines: [], ...(compared ? { covers: compared.covers } : {}) };
    // The steps are as they were read, and something else isn't: below, the review is printed as a whole.
    if (!covered) {
      const files = readGate(f, state, "B");
      // The steps alone stand for the review only while the rest is as they read it.
      const rest = !compared.first && !moved && previews(f, state, "B").some((x) => x.hash === (given ?? last) && x.bound === files.hash);
      const lines = [
        ...(compared.first ? [`${UNSEEN}${compared.changed.length ? " Since the play reached Gate B:" : ""}`]
          : moved ? [`${changedSince("B", how)} ${what}`]
          : [`Gate B: nothing was approved, because Clay shows something other than the review ${given ? "you read" : "last shown"}:`]),
        ...(moved && compared.same ? [] : compared.changed.map((x) => `- ${x}`)),
        ...standards,
        "The review now:",
        ...asOnScreen(rest ? [...staysOffLines(compared.list), ...draftStepLines(compared.list).map((l) => ({ text: l.text, tone: l.heading ? undefined : "warn" as const }))] : gateReviewLines(f, state, "B", { steps: compared.list, map: files.map })),
      ];
      const preview: GatePreview = { hash: compared.hash, files: files.files, at: nowIso(), decided: files.decided, lists: files.lists, numbers: numbersShown(f, state, "B", files.map), seen: seenAtGate(f, state, "B"), bound: files.hash };
      onceRefused(() => {
        compared.printed();
        keepPreview(f, state, "B", preview);
      }, lines);
      return { hash: read(compared.hash), lines };
    }
  }
  if (how !== "now" && seen !== undefined) return { hash: read(seen), lines: [], ...(gate === "B" && given === undefined ? { covers: { hash: seen, at: previews(f, state, "B").find((x) => x.hash === seen)?.at } } : {}) };
  const { review, record } = readReview(f, state, gate, given);
  const lines = [
    ...(head ?? (moved ? [`${changedSince(gate, how)} ${what}`] : [gate === "B" ? UNSEEN : "You haven't been shown this review yet."])),
    ...standards,
    `${how === "now" && gate === "B" ? "Nothing was approved. " : ""}The review now:`,
    ...asOnScreen(gateReviewLines(f, state, gate, review)),
  ];
  onceRefused(record, lines);
  return { hash: read(review.hash), lines, list: review.list };
}

/**
 * What an approval of Gate B still lacks, for a refusal whose command settles all of it: a yes to each open check, to-do
 * and workflow by name, bound to the review they were shown. Clay is asked only when nobody was shown one: the review is
 * then printed with the refusal. Should Clay show something else by the time the command is run, that is refused and shown.
 */
function withMissingAtB(f: Factory, state: PlayState, given: ApprovalFlags, by: string): Settled {
  const flags: ApprovalFlags = { ...given };
  const needs: string[] = [];
  const first: string[] = [];
  if (state.deliverable === "workflow" || buildsFunction(state.deliverable)) {
    const coverage = gateBCoverage(f, state);
    const open = needsReason(coverage);
    if (open["--accept-failed"].length && !given.acceptFailed?.trim()) {
      flags.acceptFailed = readyReason("--accept-failed", open["--accept-failed"]);
      needs.push(`${failedChecks(open)} (--accept-failed)`);
    }
    if (open["--accept-unverified"].length && !given.acceptUnverified?.trim()) {
      flags.acceptUnverified = readyReason("--accept-unverified", open["--accept-unverified"]);
      needs.push(`${uncheckedChecks(open, coverage)} (--accept-unverified)`);
    }
  }
  if (state.deliverable === "workflow") {
    if (gateBStandards(f, state).requiresAck && !given.ackNoStandards) {
      flags.ackNoStandards = true;
      needs.push("publishing without client standards, because none applies to this plan (--ack-no-standards)");
    }
    const live = recordedLiveSiblings(f, state).filter((x) => !given.ackLive?.includes(x.id));
    if (live.length) {
      flags.ackLive = [...(given.ackLive ?? []), ...live.map((x) => x.id)];
      needs.push(`${live.map(describeSibling).join("; ")} staying live next to this one (--ack-live)`);
    }
    const todos = ackableTodos(f, state).filter((x) => !given.ackTodos?.includes(x.key));
    if (todos.length) {
      flags.ackTodos = [...(given.ackTodos ?? []), ...todos.map((x) => x.key)];
      needs.push(`publishing without ${todos.map((x) => `${x.key} (${x.what}; until then: ${x.without})`).join(" and ")} (--ack-todo)`);
    }
    // No yes gets past a value only they have.
    first.push(...owedTodos(f, state).filter((x) => x.holds && x.needsValue).map((x) => x.command));
  }
  const also = () => `${first.length ? ` Nothing publishes until you have run: ${first.join(" && ")}.` : ""}${needsByName(needs, by)}`;
  const now = reviewToRead(f, state, "B", flags);
  return { flags: { ...flags, expectedArtifactHash: now.hash }, also: `${inRefusal(now.lines)}${also()}`, covers: now.lines.length > 0 };
}
const failedChecks = (open: ReturnType<typeof needsReason>): string => `${open["--accept-failed"].join(", ")}, which failed`;
const uncheckedChecks = (open: ReturnType<typeof needsReason>, coverage: ReturnType<typeof gateBCoverage>): string => `${open["--accept-unverified"].join(", ")}, not confirmed on real records: ${acceptanceWhy(coverage).join("; ")}`;
/** What Gate B has open for this approval, for the list of what it takes on (consents.ts). */
function openAtB(f: Factory, state: PlayState): OpenAtB {
  const workflow = state.deliverable === "workflow";
  const coverage = workflow || buildsFunction(state.deliverable) ? gateBCoverage(f, state) : null;
  const needs = coverage && needsReason(coverage);
  return {
    failed: needs?.["--accept-failed"] ?? [], unverified: needs?.["--accept-unverified"] ?? [],
    standing: coverage?.holdoutsDecision ? { ids: coverage.excusedHoldoutIds, line: holdoutsDecisionLine(coverage.holdoutsDecision) } : null,
    noStandards: workflow && gateBStandards(f, state).requiresAck, siblings: workflow ? recordedLiveSiblings(f, state) : [],
    todos: workflow ? owedTodos(f, state).filter((x) => !x.needsValue) : [], lists: undecidedAtB(f, state), off: workflow ? draftSteps(f, state).off ?? [] : [],
  };
}
/** All that the record of this approval will hold as taken on: what is signed is written from it, and the question at a terminal names it. */
const consentsOf = (f: Factory, state: PlayState, gate: "A" | "B", given: Given): Consent[] => (gate === "A" ? consentsAtA(gateAList(f, state), given) : consentsAtB(openAtB(f, state), given));
/** Their words that go along and are no reason: a yes keeps those too. At Gate B, and at Gate A with nothing to answer, they change nothing. */
function commentTaken(f: Factory, state: PlayState, gate: "A" | "B", comment: string | undefined): string[] {
  if (!comment?.trim() || isGateYes(comment, gate)) return [];
  const answers = gate === "A" && openDecisions(f, state).length > 0;
  return [`your comment "${wholeWords(comment.trim(), true)}"${answers ? "" : ", which is only kept on record"}`];
}
/** What the flags of these reasons accept: the decision itself, which the reason only explains. */
function acceptedWith(f: Factory, state: PlayState, own: readonly OwnReason[]): string {
  const flags = new Set(own.map((x) => x.flag));
  const what: string[] = [];
  const ids = flags.has("--waive-gold") ? withoutGold(f, state) : [];
  if (ids.length) what.push(`${ids.join(", ")}, with no past results to check against`);
  if (flags.has("--accept-failed") || flags.has("--accept-unverified")) {
    const coverage = gateBCoverage(f, state);
    const open = needsReason(coverage);
    if (flags.has("--accept-failed") && open["--accept-failed"].length) what.push(failedChecks(open));
    if (flags.has("--accept-unverified") && open["--accept-unverified"].length) what.push(uncheckedChecks(open, coverage));
  }
  return what.length ? ` What you accept: ${what.join("; ")}.` : "";
}
const needsByName = (needs: readonly string[], by: string): string =>
  needs.length ? ` It also needs your yes to ${needs.length === 1 ? "one thing" : `${needs.length} things`} by name, which ${by} gives: ${needs.join("; ")}.` : "";

interface Settled { flags: CommandFlags; also: string; /** A review, or Gate A's list, stands in `also`: a yes covers all of it too. */ covers: boolean }
/** Lines of their own in the middle of a refusal's sentences. */
const inRefusal = (lines: readonly string[]): string => (lines.length ? `\n${lines.join("\n")}\n` : "");

/** The same flags for the command under this review. The code of `--waive-field-budget` was for the fields of the review before, and a yes to the one printed here covers those it lists. */
const approving = (given: ApprovalFlags, now: ToRead): CommandFlags => ({ ...given, expectedArtifactHash: now.hash, ...(now.lines.length ? { waiveFieldBudget: undefined } : {}) });

/** The approval's flags with a yes to each consent the gate still needs, and the sentence that says what those are: a refusal names all of it, and its command settles all of it. */
function withMissingConsents(f: Factory, state: PlayState, gate: "A" | "B", given: ApprovalFlags, by = "the command below"): Settled {
  // The popup and the board read the words before they decide (no `confirmed` yet): they ask for each thing themselves, and print no command.
  if (gate === "B" && given.confirmed === undefined) return { flags: { ...given, expectedArtifactHash: undefined }, also: "", covers: false };
  if (gate === "B") return withMissingAtB(f, state, given, by);
  const now: ToRead = given.onScreen ? { lines: [] } : reviewToRead(f, state, "A", given);
  const flags = approving(given, now);
  // They were shown it and may not have weighed it, so what a yes covers is named again.
  const covered = given.expectedArtifactHash || now.lines.length ? [] : coveredNow(f, state, flags);
  const covers = now.lines.length ? inRefusal(now.lines) : covered.length ? ` A yes here also covers this:${inRefusal(covered)}` : "";
  const missing = missingConsents(consentAsks(f, state), flags);
  return {
    covers: covers !== "",
    flags: { ...flags, ...withConsents(missing, flags) },
    also: `${covers}${needsByName(missing.map((a) => `${a.text} (${a.flag!.name})`), by)}`,
  };
}
/** Gate A's list, with what is another way than the review they were shown last marked in it. */
const listNow = (f: Factory, state: PlayState): GateAList => readGate(f, state, "A").list!;
const coveredNow = (f: Factory, state: PlayState, given: ApprovalFlags): string[] => [...decidedSinceLines(f, state, "A").map((l) => l.text), ...coveredLines(listNow(f, state), given)];

/** The last two lines of a refusal at Gate A: the one command that says yes to all of the list above it, and the way to change the plan. */
const eitherWay = (state: PlayState, one: boolean, command: string): string[] => [
  `If ${one ? "that is" : "all of that is"} right, this says yes to ${one ? "it" : "each"}: ${command}`,
  `To change the plan instead: gw reject ${refString(state)} --gate A --comment "<what to change>"`,
];

/**
 * The refusal of an approval that leaves out a consent, or that covers something the person wasn't shown: all of it at
 * once, and the one command that says yes to it. Null when there is nothing to refuse.
 */
function notShown(f: Factory, state: PlayState, d: GateDecision, given: ApprovalFlags, reps: { repsNamed: boolean; savesReps: boolean }): FactoryError | null {
  const asks = consentAsks(f, state);
  const missing = missingConsents(asks, d);
  // A saved audience named without the hash: the flag says which one, and not which change to it the person read.
  const unread = d.expectedArtifactHash ? [] : asks.filter((a) => a.change && !missing.includes(a));
  const named = [...missing, ...unread];
  // One being finished has put its own reps on the list, so none there is news.
  const list = d.recorded ? { ...listNow(f, state), reps: [] } : listNow(f, state);
  const covered = d.expectedArtifactHash ? [] : coveredLines(list, { ...given, ...reps });
  // The list may ask nothing of them, and approving still takes a review they were shown, as it is now.
  // One a kill cut short was held against what it was given on already (refuseIfNotAsGiven).
  if (d.recorded && !named.length && !covered.length) return null;
  const now = reviewToRead(f, state, "A", given);
  if (!named.length && !covered.length && !now.lines.length) return null;
  const flags = approving(given, now);
  const shown = now.lines.length ? now.lines : covered;
  const n = named.length;
  return new FactoryError(
    [
      n ? `Gate A needs your yes to ${n === 1 ? "one more thing" : `${n} more things`}, so nothing was approved. Approving ${approvingDoes(state, "A")}:` : `Gate A has something to show you before you say yes, so nothing was approved. Approving ${approvingDoes(state, "A")}:`,
      ...(d.expectedArtifactHash || now.lines.length ? [] : decidedSinceLines(f, state, "A").map((l) => l.text)),
      ...named.map((a) => `- ${a.text}`),
      ...shown,
      ...eitherWay(state, n === 1 && !shown.length, approveCommand(f, state, "A", { ...flags, ...withConsents(named, flags) }, d.comment, d.asIs === true)),
    ].join("\n"),
  );
}

/** Words on an approval that say yes to the plan or its recommendations and nothing else. */
const takesRecommendations = (words: string | undefined): boolean => !words?.trim() || isGateYes(words, "A") || linesOf(words).every((l) => THE_REST.test(l) || YES_TO_ALL.test(l));

/**
 * An approval gw was stopped in the middle of applying is finished only on what it was given on: the files it is bound to,
 * and all else the gate shows (shown.ts). Its own hash can't tell: it is of the list before setup and the client's reps
 * were saved, and both can change that list.
 */
function refuseIfNotAsGiven(f: Factory, state: PlayState, a: Approval): void {
  const now = gateHash(f, state, a.gate);
  const shown = shownAtGate(f, state, a.gate);
  const most = mostAtGate(f, state);
  const files = a.shown ? changedParts(a.shown, shown, most) : [];
  const count = howToCount(f, state, a.gate, changedDecisions(files));
  if (now !== a.artifactHash) throw new FactoryError(`Gate ${a.gate} changed since you reviewed it. ${files.length ? `Changed: ${files.join(", ")}.` : "The approval doesn't say what it was given on, so what changed can't be named."}${count ? ` ${count}.` : ""} Review it again with gw show ${refString(state)}, then approve with the hash it prints (the approval was for ${a.artifactHash}, and it is ${now} now).`);
  const changed = shownChanged(a.shown, shown, most);
  if (changed) throw new FactoryError(`Gate ${a.gate}: ${changed}.${count ? ` ${count}.` : ""}`);
}

/**
 * Refuses an approval whose hash isn't the gate's as it is now: what the person read has changed. It says what changed,
 * and at Gate A shows the whole list as it is now with the command that approves that, so the next yes is to what they
 * just read. Nothing they typed about the old list is carried
 * over: a number or a name may mean something else now. How the play goes on after it (`--no-run`) is.
 * Without a hash only the client's decisions, and at Gate B the plan's audiences, are asked about here, against the last
 * review shown on this visit. Where none was, a decision the play was made without is news to them: Gate A names it once,
 * before their yes counts. The rest is held against that review by the last check of each gate (reviewToRead).
 */
function refuseIfMoved(f: Factory, state: PlayState, d: GateDecision, asksAgain = false): void {
  if (d.recorded) return refuseIfNotAsGiven(f, state, d.recorded);
  const read = reviewRead(f, state, d.gate, d.expectedArtifactHash);
  const expected = d.expectedArtifactHash ?? (read?.decided && read.hash);
  if (expected === undefined) {
    // No review is on record, so the question they may have read somewhere is the one before this.
    if (asksAgain || (d.gate === "A" && repsMovedSincePlan(f, state) && !gateAArtifactProblem(f, state, state))) throw gateANow(f, state, d, `${repsMoved(state)} Nothing was approved.`);
    if (d.gate === "A" && decidedSincePlan(f, state, "A").decisions.length && !gateAArtifactProblem(f, state, state)) throw gateANow(f, state, d, "Gate A has something to show you before you say yes, so nothing was approved.");
    return;
  }
  const since = gateChangesSince(f, state, d.gate, expected);
  const { previewFound, hashSame, decided, lists, moved, map, reps } = since;
  // All else that changed is refused once their words are read (notShown at Gate A, the last check at Gate B): the command it prints keeps them.
  if (d.expectedArtifactHash === undefined && !(decided.then && decidedKeys(decided.then, decided.now).length) && !(lists.then && listChanges(lists.then, lists.now).length) && !moved.length && !reps && !map && !asksAgain) return;
  const steps = listsSteps(f, state, d);
  if (d.gate === "B" && (hashSame || (steps && !previewFound))) return;
  const now = readGate(f, state, d.gate);
  const known = now.covers && !coversNothing(now.covers) ? previews(f, state, d.gate).some((x) => x.hash === expected && canonical(x.covers ?? null) === canonical(now.covers)) : true;
  if (expected === now.hash && known) return;
  const { what, count } = whatMoved(f, state, d.gate, since, d.vouched?.typed, d.gate === "B" && !!read && !read.numbers);
  const why = expected === now.hash ? `Gate A has no record of showing you its list with the hash ${expected}, so nobody can say what you read.` : `Gate ${d.gate} changed since you reviewed it. ${what}`;
  const again = `Review it again with gw show ${refString(state)}, then approve with the hash it prints${steps || expected === now.hash ? "" : ` (you gave ${expected}, and it is ${now.hash} now)`}.`;
  if (d.gate === "B" && isGateApproved(f, state, "A")) {
    const review = reviewToRead(f, state, "B", d, "now", [why]);
    const command = approveCommand(f, state, "B", { ...d, ...noStandards(f, state, d).flags, expectedArtifactHash: review.hash }, d.comment, d.asIs === true);
    throw new ListChanged(why, [...review.lines, `If you want it live as it is${count ? ", without that decision in it" : ""}: ${command}`].join("\n"), command);
  }
  if (d.gate === "B" || gateAArtifactProblem(f, state, state)) throw new ListChanged(why, [`${why} ${again}`, ...notSaved(d)].join("\n"));
  throw gateANow(f, state, d, why, `${why} ${again} Nothing was approved.`);
}

const repsMoved = (state: PlayState): string => `${state.client}'s rep list changed, and with it what Gate A asks about their reps or who gets the work.`;
/** What changed at the gate since a review, in words, with how to have a decision made since count. */
function whatMoved(f: Factory, state: PlayState, gate: "A" | "B", since: ReturnType<typeof gateChangesSince>, typed?: readonly TypedFlag[], uncounted = false): { what: string; count: string; keys: string[] } {
  const { files, previewFound, whole, covers, reps, ownerField, decided, lists, moved, map, rest } = since;
  const keys = decided.then ? decidedKeys(decided.then, decided.now) : [];
  // Shown by a gw that didn't bind the client's decisions, or the counts, to a review yet.
  const unsaid = previewFound && !decided.then && Object.keys(decided.now).length > 0;
  const uncountedNow = uncounted && Object.keys(readGate(f, state, gate).audiences).length > 0;
  const count = howToCount(f, state, gate, keys, typed);
  const saved = lists.then ? listChanges(lists.then, lists.now) : [];
  // The same for the client's saved opt-out lists.
  const unlisted = previewFound && !lists.then && Object.keys(lists.now).length > 0;
  const what = [
    keys.length ? `The client's decisions changed: ${decidedChanges(decided.then!, decided.now)}.` : unsaid ? "A yes covers the client's decisions too, and the gw that showed you this review didn't say so." : uncountedNow ? "A yes covers how many records the plan's audiences hold too, and the gw that showed you this review didn't say so." : "",
    count && `${count}.`,
    saved.length ? `The client's saved opt-out lists changed: ${saved.join(", ")}.` : unlisted ? "A yes covers the client's saved opt-out lists too, and the gw that showed you this review didn't say so." : "",
    moved.length ? `The plan's audiences hold another number of records: ${moved.join("; ")}.` : "",
    reps ? repsMoved(state) : "",
    ownerField ?? "",
    map ? "The client's audience map says something else of whom this play leaves out." : "",
    files.length ? `Changed: ${files.join(", ")}.` : "",
    covers && !reps ? `What a yes covers changed${files.length ? " too" : ""}.` : "",
    rest.length ? `${files.length ? "Also changed" : "Changed"}: ${rest.join("; ")}.` : "",
    files.length || covers || reps || keys.length || saved.length || moved.length || map || rest.length || unsaid || unlisted || uncountedNow ? "" : !previewFound ? "No preview of that hash is recorded, so the changed files can't be named." : !whole ? "The gw that showed you this review didn't keep all it showed, so nobody can tell whether that changed." : "No bound file changed: the client's standards changed.",
  ].filter(Boolean).join(" ");
  return { what, count, keys };
}

/** A review printed in a refusal counts as shown, so it has the marks every screen gives its lines. */
const asOnScreen = (lines: readonly ReviewLine[]): string[] => lines.map((l) => marked(l).text);

/** Gate A refused, with its review as it is now, and the command that approves that. */
function gateANow(f: Factory, state: PlayState, d: GateDecision, why: string, whole = why): ListChanged {
  const now = reviewToRead(f, state, "A", d, "now", [whole, ...notSaved(d)]);
  const words = takesRecommendations(d.comment) ? undefined : "<your rulings on the list above>";
  const command = gateAYes(f, state, now.list!.asks, now.hash!, words, { waiveGold: d.waiveGold, confirmed: d.confirmed, vouched: d.vouched });
  return new ListChanged(why, [...now.lines, ...eitherWay(state, false, command)].join("\n"), command);
}

/** The rulings typed along with a yes that is refused: the command below has a place for them, and nothing else keeps them. */
const notSaved = (d: GateDecision): string[] => (!d.comment?.trim() || isGateYes(d.comment, d.gate) || (d.gate === "A" && takesRecommendations(d.comment)) ? [] : [`What you typed with it wasn't saved: "${oneLine(shownBack(d.comment, 400))}". Type what still holds of it again.`]);

/** Gate B's yes to publishing with no client standard in force, where it is still missing: the refusal, or the line and the flag for one that shows the review too. */
function noStandards(f: Factory, state: PlayState, d: GateDecision): { refusal?: string; also: string[]; flags: { ackNoStandards?: true } } {
  const std = d.gate === "B" && d.decision === "approved" && state.deliverable === "workflow" ? gateBStandards(f, state) : null;
  if (!std?.requiresAck || d.ackNoStandards) return { also: [], flags: {} };
  const why = `no client standards apply (${std.total === 0 ? `${state.client} has no standards in standards.json` : `none of ${state.client}'s ${std.total} standards apply to this plan`})`;
  const add = `add standards with gw client standard ${state.client}`;
  return { refusal: `Gate B: ${why} — approve with --ack-no-standards to publish without them, or ${add}.`, also: [`- It also needs your yes to publishing without client standards, because ${why}. The command below gives it (--ack-no-standards), or ${add}.`], flags: { ackNoStandards: true } };
}

/** Whether an approval of Gate B is about the steps of a draft too, which only Clay can show. */
const listsSteps = (f: Factory, state: PlayState, d: Pick<GateDecision, "gate" | "decision">): boolean =>
  d.gate === "B" && d.decision === "approved" && (state.deliverable === "workflow" || buildsFunction(state.deliverable)) && !!snapshotOf(f, state)?.workflowId;

/** The one command that approves Gate A as its list stands: a yes to every consent and, for every decision, its recommendation, or a place for the person's ruling where there is none. */
const gateAYes = (f: Factory, state: PlayState, asks: readonly GateAsk[], hash: ReadHash, words = rulingsFor(asks), given: Pick<GateDecision, "waiveGold" | "confirmed" | "vouched"> = {}): string =>
  approveCommand(f, state, "A", { ...withConsents(asks), ...given, expectedArtifactHash: hash }, words || undefined, false);
/** The same, for a screen that shows the whole review this list and hash are of. */
export const gateACommand = (f: Factory, state: PlayState, asks: readonly GateAsk[], hash: string): string => gateAYes(f, state, asks, hash as ReadHash);

/**
 * A reason gw wrote for a printed command counts only for the checks it names: once others are open, it is refused with
 * the command for those. Somebody's own words are left to showWordsBack.
 */
function refuseChangedList(f: Factory, state: PlayState, d: GateDecision, flags: ApprovalFlags): void {
  const typed: [ReadyFlag, "acceptUnverified" | "acceptFailed"][] = [["--accept-unverified", "acceptUnverified"], ["--accept-failed", "acceptFailed"]];
  const ours = typed.filter(([flag, key]) => d[key]?.trim() && isReady(flag, d[key]));
  if (!ours.length) return;
  const coverage = gateBCoverage(f, state);
  const open = needsReason(coverage);
  const changed = ours.find(([flag, key]) => !fitsNow(flag, d[key]!, open[flag]));
  if (!changed) return;
  refuseUnapprovable(f, state, "B");
  const [flag, key] = changed;
  const reasons = Object.fromEntries(typed.map(([x, k]) => [k, open[x].length ? (d[k]?.trim() && !ours.some(([, o]) => o === k) ? d[k] : readyReason(x, open[x])) : undefined]));
  const besides = typed.filter(([x, k]) => k !== key && open[x].length && !d[k]?.trim()).map(([x]) => ` The command also accepts ${open[x].join(", ")}, ${x === "--accept-failed" ? "which failed" : "which nothing confirmed on real records"}.`).join("");
  // The review they read is another one too: the command carries the hash of the one there is now, so it is shown with it.
  const now = reviewToRead(f, state, "B", d, "clay");
  const command = approveCommand(f, state, "B", { ...flags, ...(now.lines.length ? noStandards(f, state, d).flags : {}), ...reasons, expectedArtifactHash: now.hash }, d.comment, d.asIs === true);
  throw listChanged(flag, d[key]!, open[flag], flag === "--accept-unverified" ? acceptanceWhy(coverage) : [], command, `${besides}${inRefusal(now.lines)}`);
}

/**
 * A reason that is itself an answer: it starts with the number or key of a decision that is open, takes the
 * recommendations, or answers a Clarify question by its number. As a reason it would answer nothing, so gw asks which was
 * meant. Its form says so, never what its words mean.
 */
function refuseReasonThatAnswers(f: Factory, state: PlayState, d: GateDecision, flags: ApprovalFlags, own: readonly OwnReason[]): void {
  const pending: PendingRulings = d.gate === "A" ? pendingRulings(f, state) : { needsRuling: null, blocked: [] };
  const open = d.gate === "A" ? openDecisions(f, state, pending).filter((x) => x.asked) : [];
  const read = readerOf(state, pending, open);
  const asked = new Set(loadQuestions(f, state)?.questions.map((q) => q.id));
  for (const { flag, words } of own) {
    const rules = open.length > 0 && linesOf(words).some((line) => read(line) !== null);
    if (!rules && !rulingAnswers(words).answers.some((a) => asked.has(a.id))) continue;
    refuseUnapprovable(f, state, d.gate);
    const { waiveGold: _, ...rest } = flags;
    const settled = rules ? withMissingConsents(f, state, "A", rest) : null;
    const meant = settled
      ? `If it is your answer, it goes in --comment: ${approveCommand(f, state, "A", { ...settled.flags, waiveGold: WITHOUT_RESULTS }, [d.comment?.trim(), words].filter(Boolean).join("\n"), d.asIs === true)}`
      : `If it is a new answer, it sends the play back: ${rejectCommand(f, state, d.gate, words, flags)}`;
    throw new FactoryError(`Nothing was approved: ${flag} "${shownBack(words, 400)}" reads as an answer to an open question, not as a reason.${settled?.also ?? ""}${settled?.also.endsWith("\n") ? "" : " "}Which did you mean? ${meant}. If it is your reason, put a word before the number and approve again.`);
  }
}

/**
 * Words of theirs that need a second yes, in an approval: each with its flag, and with why when gw noticed something about
 * it. The one place that says which, so the refusal, the command it prints and the check of the yes all hold the same.
 */
const wordsToShowBack = (d: Pick<GateDecision, "waiveGold" | "acceptUnverified" | "acceptFailed" | "comment">): OwnReason[] => ownReasons(d);

/**
 * Words shown back. `yes` is what the command it prints gives: at a terminal one plain yes gives the same (cli/person.ts).
 * Null when nobody could be shown the review. The popup and the board ask its step, as for anything else an approval needs.
 */
export class ReasonShown extends StepNeeded {
  constructor(readonly shown: string, commands: string, readonly yes: ApprovalFlags | null, /** All that yes accepts, by name. */ readonly accepts: readonly string[], step: ApprovalStep) {
    super(`${shown}\n${commands}`, step);
  }
}

/**
 * Shows a person's own words back once, with why, what they accept and what they don't do. They count only once the person
 * said yes to them (own-reason.ts), on every surface: a command with --confirm, one yes at a terminal, a step in the popup
 * and on the board. Whatever the words are: gw doesn't guess which of them mean a limit, a wait or a no.
 */
export function showWordsBack(f: Factory, state: PlayState, d: GateDecision, flags: ApprovalFlags, own: readonly OwnReason[]): never {
  if (d.byRuling) throw new FactoryError(`${own.map((x) => x.flag).join(" and ")} takes a reason only on your own approval, once you have seen it shown back`);
  refuseUnapprovable(f, state, d.gate);
  const { flags: all, also, covers } = withMissingConsents(f, state, d.gate, { ...flags, confirmed: [] }, "your yes");
  // That a reason holds an address, and where it would be saved, is said beside it.
  own = own.map((x) => ({ ...x, why: [x.why, addressesNamed(f, state, [x.words]).says].filter(Boolean).join(" ") || undefined }));
  // Their words passed the check for secrets before this, or they said these hold none.
  const said = own.map((x) => `${x.flag} "${wholeWords(x.words, true)}"`).join(" and ");
  const what = own.some((x) => x.flag === "--comment") ? "those words" : own.length === 1 ? "that reason" : "those reasons";
  const hash = all.expectedArtifactHash;
  // "no" alone says nothing to a planner: what it was about goes with it, so the command works as pasted.
  const { flag, words } = own[0]!;
  const ids = flag === "--waive-gold" ? withoutGold(f, state) : flag === "--comment" ? [] : needsReason(gateBCoverage(f, state))[flag];
  const sendBack = saysNotWhat(words) && ids.length ? `${flag === "--waive-gold" ? "Going ahead without past results for" : "Publishing with"} ${ids.join(", ")}${flag === "--accept-failed" ? " failed" : flag === "--accept-unverified" ? " not confirmed" : ""}: ${words}` : words;
  // Past results they say they don't have, in the comment, are signed as the reason they are missing (readApproval).
  const beside = d.gate === "A" ? wordsWithout(f, state, d.comment?.trim() ?? "") : { without: [], words: d.comment ?? "" };
  const takes = consentsOf(f, state, d.gate, { ...all, ...(beside.without.length ? { waiveGold: goldReason(all.waiveGold, beside.without) } : {}) });
  const accepts = [...takes.map((x) => x.short), ...(own.some((x) => x.flag === "--comment") ? [] : commentTaken(f, state, d.gate, beside.words)), ...(covers ? ["all else listed above"] : [])];
  throw new ReasonShown(
    `Nothing was approved yet. ${what === "those words" ? "These are your words" : own.length === 1 ? "This is your reason" : "These are your reasons"}: ${said}. ${whys(own).map((x) => `${x} `).join("")}${changesNothing(d.gate)}${acceptedWith(f, state, own)}${also}`,
    `If you want that, this is your yes, with ${what} on record: ${approveCommand(f, state, d.gate, all, d.comment, d.asIs === true)}. To leave it unapproved, run nothing. To send it back with your words: ${rejectCommand(f, state, d.gate, sendBack, flags)}.${asksBeside(f, state, sendBack)}`,
    hash === undefined ? null : { ...all, confirmed: confirmToken(f, state, d.gate, hash, own) },
    accepts,
    shownBackStep(d.gate, own, true),
  );
}

/** What an approval's words do once it is recorded, in the words every surface shows. */
export interface ApprovalComment {
  gate: "A" | "B";
  text: string;
  /** `ruling`: Build follows it where it differs from the plan or spec. `record`: kept as typed, and changes nothing. */
  standing: "ruling" | "record";
  message: string;
  /** The commands that would make the words a change, in order. Empty at Gate B, which publishes. */
  change: string[];
  /** Each decision Gate A left open, and the ruling Build follows on it. */
  rulings: { name: string; question: string; ruling: string }[];
}

/** Each open decision with what was decided on it: a recommendation or an option is written out, so a misunderstanding shows. */
function ruledOn({ open, answers, picked }: Pick<SortedWords, "answers" | "picked"> & { open: OpenDecision[] }): ApprovalComment["rulings"] {
  return open.filter((d) => answers.has(d.name)).map((d) => {
    const said = answers.get(d.name)!;
    const pick = picked.get(d.name);
    if (pick) return { name: d.name, question: decisionText(d), ruling: pick.recommended && optionNamed(d.options!, said) !== pick ? `as recommended: ${d.recommendation}` : pick.action === "later" ? `${pick.id}, after go-live (${pick.what}). This version, as recommended: ${d.recommendation}` : `${pick.id} (${pick.what})` };
    if (d.options) return { name: d.name, question: decisionText(d), ruling: said };
    return { name: d.name, question: decisionText(d), ruling: classifyReply(said) === "default" && d.recommendation ? `as recommended: ${d.quoted ? `"${d.recommendation}"` : d.recommendation}` : said };
  });
}

/** What the rulings that don't spell it out come to: "1: yes" and "as recommended" say nothing of what they pick. */
function meaningOf(read: Pick<SortedWords, "answers" | "picked"> & { open: OpenDecision[] }): string[] {
  return ruledOn(read).flatMap((x) => (x.ruling === read.answers.get(x.name) ? [] : [`${x.question} → ${x.ruling}`]));
}

/** The signed Gate A approval's words, read again against the decisions it was given on. Null when they approved without a ruling. */
function readAgain(f: Factory, state: PlayState): (SortedWords & { open: OpenDecision[] }) | null {
  const words = loadApproval(f, state, "A")?.comment?.trim();
  if (!words || isGateYes(words, "A")) return null;
  const pending = pendingRulings(f, state);
  const open = openDecisions(f, state, pending);
  return { ...sortWords(state, words, pending, open, true, true), open };
}

/** What the person ruled on each decision Gate A left open, by its name and by the requirement it settles. */
export function ruledAtGateA(f: Factory, state: PlayState): Map<string, string> {
  const read = readAgain(f, state);
  return new Map(read ? ruledOn(read).flatMap((r) => [r.name, ...(read.open.find((d) => d.name === r.name)!.keys ?? []), ...(read.open.find((d) => d.name === r.name)!.planners ? [PLANNERS_TEXT] : [])].map((name) => [name, r.ruling] as const)) : []);
}

/** The options the person chose at Gate A for after go-live, which the approved version doesn't do yet. */
export function chosenForLater(f: Factory, state: PlayState): string[] {
  const read = isGateApproved(f, state, "A") ? readAgain(f, state) : null;
  return read ? read.open.flatMap((d) => (read.picked.get(d.name)?.action === "later" ? [`${d.question} → ${read.picked.get(d.name)!.what}`] : [])) : [];
}

/** The id of the person's answer about what the planner wrote itself (ruledAtGateA, settledItems). */
export const PLANNERS_TEXT = "planner-text";

/** What the planner wrote itself, at the end of a feedback file: beside the person's words and never among them (personsWords). */
const plannersText = (aside: string | undefined, about: string, came: string[] = []): string => {
  const parts = [
    // Beside `--approve`, on the plan the answers were given on: "yes to all" says nothing against the next one.
    ...(came.length ? [`What the answers above came to, in the planner's words, on the plan they were given on:\n\n${came.map((x) => `- ${x}`).join("\n")}`] : []),
    ...(aside ? [`${about} It is the planner's text, not a ruling.\n\n${quotedAside(aside)}`] : []),
  ];
  return parts.length ? `\n${PLANNER_HEADING}\n\n${parts.join("\n\n")}\n` : "";
};

/** For Build, which question each number is, when the numbers are gw's and not the file's. The planner's words, so readers of the person's own cut them off (personsWords). */
function questionsByNumber(open: OpenDecision[], read?: SortedWords): string {
  const data = open.filter((d) => d.options);
  if (data.length && read) {
    const ruled = new Map(ruledOn({ ...read, open: data }).map((r) => [r.name, r.ruling]));
    return `\n${QUESTIONS_HEADING}\n\nThe numbers in the rulings above are these, in the order the plan lists its decisions. The questions and options are the planner's, not a ruling. What each ruling came to is after the arrow.\n\n${data.map((d) => `- ${decisionText(d)} → ${ruled.get(d.name) ?? "no ruling"}`).join("\n")}\n`;
  }
  const own = ownNumbers(open);
  const ruled = new Map(read ? ruledOn({ ...read, open }).filter((r) => r.ruling !== read.answers.get(r.name)).map((r) => [r.name, r.ruling]) : []);
  const listed = open.filter((d) => (own && isNumberName(d.name)) || ruled.has(d.name));
  if (!listed.length) return "";
  const why = own ? "The file's own numbers don't name each question, so gw numbered them itself. The numbers in the rulings above are these. " : "The rulings above are on these. ";
  return `\n${QUESTIONS_HEADING}\n\n${why}The text is the planner's, not a ruling.${ruled.size ? " What a ruling came to is after the arrow." : ""}\n\n${listed.map((d) => `- ${decisionText(d)}${!own || d.recommendation === null ? "" : ` (${d.quoted ? "the planner wrote" : "recommended"}: ${d.recommendation})`}${ruled.has(d.name) ? ` → ${ruled.get(d.name)}` : ""}`).join("\n")}\n`;
}

/** What became of an approval's words: null when there were none, or only a yes. */
function approvalComment(f: Factory, state: PlayState, gate: "A" | "B", comment: string | undefined, rulings: string[], rest: string[], decided: ApprovalComment["rulings"], typed: readonly TypedFlag[] | undefined): ApprovalComment | null {
  if (!rulings.length && !rest.length) return null;
  const ref = refString(state);
  const text = asTyped(comment ?? "");
  const again = wordsAgain(f, state, text);
  const later = gate === "A" && nextStage("gate_a", state.deliverable) === "build";
  const change = later ? [`gw stop ${ref} --force --comment "changing the plan"`, `gw reopen ${ref} --gate A${goOnWords(typed, again.words)}${again.expect} --comment ${quoteArg(again.words)}`] : [];
  const message = [
    rulings.length ? `Your ruling goes to Build, which follows it where the ${buildsFunction(state.deliverable) ? "spec" : "plan"} differs: "${rulings.join("; ")}".` : "",
    rest.length ? `Approved as shown. These words are on record and change nothing: "${rest.join("; ")}".` : "",
    later ? `If ${rulings.length ? "the plan itself should change" : "they should"}: ${change.join(" && ")}${again.asks && `. ${again.asks}.`}` : "",
  ].filter(Boolean).join(" ");
  return { gate, text, standing: rulings.length ? "ruling" : "record", message, change, rulings: decided };
}

/** What a person typed in several goes, as one comment. */
export const joinWords = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join("\n");

/** What was held of a person's earlier words once they type more: a new answer replaces an earlier one to the same decision, which stays on record as set aside. */
function laterAnswers(state: PlayState, pending: PendingRulings, open: OpenDecision[], before: HeldWords, words: string): HeldWords {
  const read = readerOf(state, pending, open);
  const texts = (lines: readonly string[]) => lines.flatMap((line) => answersIn(line, open)).map((text) => ({ text, said: read(text), names: answersFor(read(text), open) }));
  const now = new Set(texts(linesOf(words)).flatMap((x) => x.names));
  const replaced = [...before.replaced];
  const still = (lines: readonly string[]) => texts(lines).flatMap(({ text, said, names }) => {
    const over = names.filter((n) => now.has(n));
    if (!over.length) return [text];
    replaced.push(...(over.length === names.length ? [text] : over.map((n) => partOf(n, said!))));
    return names.filter((n) => !now.has(n)).map((n) => partOf(n, said!));
  });
  return { ...before, answers: still(linesOf(before.answers)).join("\n"), aside: still(before.aside), replaced };
}

/**
 * The board and the gates popup approve only on the word approve. When a person types more, this is what the words are:
 * rulings that go along once they type approve alone (`comment`, with `say` listing them and what is still open), or
 * words gw won't take as a yes (`refused`), which stay on screen with the choice. `earlier` is what was typed before, and
 * `before` what is left of it now. `address`: they hold an address the person has to say belongs there; `address` names
 * the lines they said it of. Null when there are no words, or only a yes.
 */
export function approvalWords(f: Factory, state: PlayState, gate: "A" | "B", typed: string, earlier?: HeldWords, address: readonly string[] = []): { comment: string; say: string; means: string[]; open: string[]; before?: HeldWords } | { refused: WordsRefused; before?: HeldWords } | { address: AddressError } | { refusal: string } | null {
  const words = typed.replace(/^\s*approved?\b[\s:,;.–—-]*/i, "").trim();
  // The start of the word, one key included, is a person typing it, not something to say.
  if (!words || isGateYes(words, gate) || isGateYes(typed, gate) || "approve".startsWith(words.toLowerCase())) return null;
  let before = earlier;
  try {
    refuseSecrets(joinWords(earlier?.answers, words), "This comment");
    if (earlier && gate === "A") {
      const pending = pendingRulings(f, state);
      before = laterAnswers(state, pending, [...openDecisions(f, state, pending), ...mayBeEmpty(f, state, pending)], earlier, words);
    }
    const all = joinWords(before?.answers, words);
    const d = checkAddresses(f, state, { gate, decision: "approved", comment: all, vouched: { address } });
    const { live, ...read } = hidingAddresses(f, state, [all], () => readApproval(f, state, gate, all, { asIs: d.asIs, onScreen: true }));
    // Only a preview: the approval reads the counts again.
    live.forget();
    const open = unanswered(read.open, read);
    const rulings = [...read.without, ...read.rulings];
    const one = rulings.length === 1;
    const means = [...(read.without.length ? [goldMeans(withoutGold(f, state))] : []), ...meaningOf(read)];
    const picks = `${means.length ? ` That is: ${means.join("; ")}.` : ""}${before?.replaced.length ? ` Replaced, and only on record: "${before.replaced.join("; ")}".` : ""}`;
    const say = open.length
      ? `Nothing is approved yet. Your rulings so far: "${rulings.join("; ")}".${picks} Still open: ${open.map(decisionLine).join("; ")}. Type a ruling on ${open.length === 1 ? "it" : "each"}, or rest as recommended.`
      : `Nothing is approved yet. Type approve on its own to approve; your ruling${one ? " goes" : "s go"} along: "${rulings.join("; ")}"${picks && `.${picks}`}`;
    return { comment: rulings.join("\n"), say, means, open: open.map((d) => d.name), before };
  } catch (e) {
    if (e instanceof WordsRefused) return { refused: e, before };
    if (e instanceof AddressError) return { address: e };
    if (!(e instanceof FactoryError)) throw e;
    return { refusal: e.message };
  }
}


/** Why approving Gate A would be refused on the play's artifacts alone (see gateAArtifactProblem). */
export interface GateAArtifactProblem {
  /** The refusal exactly as `gw approve` words it. */
  message: string;
  /** The failing checks, one per line. */
  checks: string[];
  /** The earliest stage a rejection must go back to so the artifacts are written again under today's checks. */
  to: "spec" | "plan";
  /** The command that sends it there; `<their …>` is the person's words. */
  command: string;
}

/**
 * The Gate A approval checks that depend only on the play's artifacts and the client's context: the client's
 * standards and checked decisions as the stages saw them, and Spec's and Plan's validation as this gw runs it.
 * decideGate refuses an approval on the first problem found here; views call it to say so before anyone reviews
 * (ORCHID-565). Read-only. Null when the deliverable has no such checks or they all pass.
 */
export function gateAArtifactProblem(f: Factory, ref: PlayRef, state: PlayState): GateAArtifactProblem | null {
  const found = artifactProblem(f, ref, state);
  if (!found) return null;
  // A problem that names what to write in the comment ends its message with that command, and it is the only one.
  if (found.command) return { ...found, command: found.command };
  const command = `gw reject ${refString(ref)} --gate A${state.deliverable === "workflow" ? ` --to ${found.to}` : ""} --comment "<their rulings for the replan>"`;
  return { ...found, message: `${found.message.replace(/[.\s]+$/, "")}. This sends it back: ${command}`, command };
}

function artifactProblem(f: Factory, ref: PlayRef, state: PlayState): (Omit<GateAArtifactProblem, "command"> & { command?: string }) | null {
  if (state.deliverable === "segment" || state.deliverable === "one_off_search") {
    // Written by a gw that let a placeholder through, or edited since: it stands for a value, and nothing can run on it.
    const what = state.deliverable === "segment" ? "segment" : "search";
    const checks = markedPlanErrors(playDir(f, ref));
    const command = `gw reject ${refString(ref)} --gate A --comment 'write each value itself where a placeholder stands now'`;
    if (checks.length) return { message: `Cannot approve the ${what}: ${checks.join("; ")}. To write it again: ${command}`, checks, to: "spec", command };
  }
  if (state.deliverable === "segment") {
    // Counted by a gw that let a list through: whom the segment holds isn't known, so it isn't saved.
    const checks = segmentListErrors(playDir(f, ref));
    const command = `gw reject ${refString(ref)} --gate A --comment '${ONE_VALUE}'`;
    return checks.length ? { message: `Cannot approve the segment: ${checks.join("; ")}. To write it again: ${command}`, checks, to: "spec", command } : null;
  }
  if (!buildsFunction(state.deliverable) && state.deliverable !== "workflow") return null;
  // What the person sees at the gate can have been edited, or the client's standards changed, since the stages ran.
  const dir = playDir(f, ref);
  const workflow = state.deliverable === "workflow";
  const revise = workflow ? "plan" : "spec";
  const workbook = workbookProblem(dir, state);
  if (workbook) return { message: `Cannot approve Gate A: ${workbook}.`, checks: [workbook], to: revise };
  if (canonical(loadStandards(f, ref.client)) !== canonical(standardsIn(dir))) {
    return { message: `Client standards changed. Reject Gate A and revise the ${revise}.`, checks: ["the client's standards changed since the stages ran"], to: revise };
  }
  // Machine-checked decisions are the client's rules too: the plan was validated against the snapshot, so a
  // live decision that differs means this approval would cover a plan written under other rules.
  const decisionsSeen = constraintDecisionsIn(dir);
  if (decisionsSeen.problem) {
    return { message: `Client decisions can't be checked: ${decisionsSeen.problem}. Reject Gate A and revise the ${revise} so the context is written again.`, checks: [`client decisions can't be checked: ${decisionsSeen.problem}`], to: revise };
  }
  const live = new Map(constraintFingerprint(f, ref.client).map((x) => [x.key, x.value]));
  const seen = new Map(decisionsSeen.decisions.map((x) => [x.key, x.value]));
  const changedDecisions = [...new Set([...live.keys(), ...seen.keys()])].filter((k) => live.get(k) !== seen.get(k)).sort();
  if (changedDecisions.length) {
    const keys = changedDecisions.map((k) => `\`${k}\``).join(", ");
    return { message: `Client decisions changed since the ${revise} was written: ${keys}. Reject Gate A and revise the ${revise}.`, checks: [`client decisions changed: ${keys}`], to: revise };
  }
  const fieldMap = fieldMapChanges(f, ref);
  if (fieldMap.problem) {
    return { message: `The client's field map can't be checked: ${fieldMap.problem}. Reject Gate A and revise the ${revise} so the context is written again.`, checks: [`the field map can't be checked: ${fieldMap.problem}`], to: revise };
  }
  if (fieldMap.changed.length) {
    const keys = fieldMap.changed.map((c) => `\`fields.${c}\``).join(", ");
    return { message: `Client field map changed since the ${revise} was written: ${keys}. Reject Gate A and revise the ${revise}.`, checks: [`client field map changed: ${keys}`], to: revise };
  }
  const { spec: specErrors, plan: planErrors } = gateAStageErrors(dir, f.config, refString(ref), state.deliverable);
  const errors = [...specErrors, ...planErrors];
  if (!errors.length) return null;
  // The checks are read by agents too; the command is a person's, so it is said here.
  const command = workflow && listedPlanErrors(dir).length ? `gw reject ${refString(ref)} --gate A --to ${specErrors.length ? "spec" : "plan"} --comment '${ONE_VALUE}'` : undefined;
  return { message: `Cannot approve the ${workflow ? "plan" : "function contract"}: ` + errors.join("; ") + (command ? `. To plan it again: ${command}` : ""), checks: errors, to: specErrors.length ? "spec" : "plan", ...(command ? { command } : {}) };
}

/** The token of a field-map exception: this play, workspace, reviewed artifacts and exact requests. */
export const fieldMapToken = (f: Factory, ref: PlayRef, artifactHash: string, requests: readonly { field: string; concept: string; reason: string }[]): string =>
  sha256([refString(ref), loadClient(f, ref.client).clayWorkspaceId ?? "", artifactHash, JSON.stringify(requests.map(({ field, concept, reason }) => ({ field, concept, reason })))]);

/**
 * Why Publish would refuse this play whatever Gate B says: Gate A's approval doesn't count. It ends when the client's
 * standards change, as a newly approved customer profile does, or a file it covers; one edited by hand never counts.
 * `command` starts the replan that settles it. `undo`: putting the file back settles it too.
 */
export function gateAEnded(f: Factory, ref: PlayRef, state: PlayState): { message: string; check: string; command: string; to?: "spec" | "plan"; undo?: true } | null {
  if ((!buildsFunction(state.deliverable) && state.deliverable !== "workflow") || isGateApproved(f, ref, "A")) return null;
  const byKey = (all: ReturnType<typeof loadStandards>) => new Map(all.map((s) => [s.key, canonical(s)]));
  const [now, planned] = [byKey(loadStandards(f, ref.client)), byKey(standardsIn(playDir(f, ref)))];
  const changed = [...new Set([...now.keys(), ...planned.keys()])].filter((k) => now.get(k) !== planned.get(k)).sort();
  // A record gw signed: only putting it back keeps what it says, so that comes first.
  const lost = !loadApproval(f, ref, "A")
    ? `the record of its Gate A approval (approvals/A.json) is ${existsSync(approvalPath(f, ref, "A")) ? "damaged" : "missing"}`
    : state.deliverable === "workflow" && !existsSync(join(playDir(f, ref), "setup.json")) ? "Gate A's record of what this play has in Clay (setup.json) is missing" : null;
  if (!changed.length && lost) {
    const command = backToGateA(state);
    const check = `${lost}. Restore the file from git`;
    return { message: `Gate B: nothing was approved, because ${check} and approve again, or have the play planned and approved at Gate A again: ${command}`, check, command, undo: true };
  }
  if (!changed.length) {
    const broken = gateAArtifactProblem(f, ref, state);
    const rule = broken?.checks.join("; ");
    const why = rule ? `what Gate A approved no longer holds: ${rule}` : gateApprovalProblem(f, ref, "A");
    // Plan reads what Spec writes, so a contract.json that is gone or can't be read needs Spec.
    const to = broken?.to ?? "plan";
    const command = backToGateA(state, undefined, undefined, to);
    const check = why.replace(/: gw (?:reject|stop) .*$/s, "");
    return { message: `Gate B: ${check.replace(/[.\s]+$/, "")}. Nothing publishes on it. To have it ${to === "spec" ? "written" : "planned"} again: ${command}`, check, command, to };
  }
  const command = backToGateA(state, `plan it again under the changed ${changed.join(", ")}`, "the client's standards changed");
  const check = `the client's standards changed since Gate A was approved (${changed.join(", ")}), so its approval no longer counts and Publish would stop`;
  return { message: `Gate B: ${check}. Have it planned again: ${command}`, check, command };
}

/**
 * A plan's fieldMapRequest (new fields that duplicate mapped client fields) is a person's to allow: the token
 * binds their approval to this play, workspace, reviewed artifacts and the exact requests.
 */
function fieldMapConsent(f: Factory, ref: PlayRef, artifactHash: string, token: string | undefined): Approval["fieldMapWaiver"] {
  const ask = fieldMapAsk(f, ref, artifactHash);
  if (!ask) {
    if (token !== undefined) throw new FactoryError("--waive-field-map: this plan asks for no field-map exception; approve without it.");
    return undefined;
  }
  if (token !== ask.token) {
    throw new FactoryError(
      `Gate A: the plan creates fields that duplicate the client's mapped ones: ${ask.fields.map((r) => `"${r.field}" (fields.${r.concept}: ${r.reason})`).join("; ")}. To allow exactly these, approve with --waive-field-map ${ask.token}; or reject so the plan uses the client's fields.`,
    );
  }
  return ask;
}

/** The exception the plan asks for and the token that allows exactly it, or null when it asks for none. */
export function fieldMapAsk(f: Factory, ref: PlayRef, artifactHash: string): NonNullable<Approval["fieldMapWaiver"]> | null {
  const requests = loadPrereqs(playDir(f, ref))?.fieldMapRequest ?? [];
  if (!requests.length) return null;
  const fields = requests.map(({ field, concept, reason }) => ({ field, concept, reason }));
  return { token: fieldMapToken(f, ref, artifactHash, requests), fields };
}

/** Everything a gate decision keeps in the person's words. They reach approvals/, feedback/, questions.*, plan.md and events.jsonl. */
const KEPT_WORDS = [
  ["comment", "--comment"],
  ["waiveGold", "--waive-gold"],
  ["acceptUnverified", "--accept-unverified"],
  ["acceptFailed", "--accept-failed"],
  ["waiveFieldBudget", "--waive-field-budget"],
  ["waiveFieldMap", "--waive-field-map"],
] as const;

/** A read Clay didn't answer stops the approval, and says to try again: rejecting to Build puts nothing right. */
function atGateB<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw e instanceof DraftUnread ? new DraftUnread(`Gate B: ${e.message}`) : e;
  }
}

export function decideGate(f: Factory, ref: PlayRef, d: GateDecision): Approval {
  // A standing --approve is the person's own earlier decision, applied by the engine.
  if (!d.byRuling) refuseInStage(d.decision === "approved" ? "Approving a gate" : "Rejecting a gate");
  // Before anything reads them: a refusal further on may show the words back in a command. A standing ruling was read when it was given.
  if (!d.byRuling && !d.recorded) for (const [key, flag] of KEPT_WORDS) refuseSecrets(d[key], flag, d.vouched);
  const decide = () => carryingReviews(() =>
    d.decision === "approved"
      ? withPlayLease(f, ref, () => decideGateLocked(f, ref, d))
      : withLeaseToChange(f, ref, d.comment, { answers: rulingAnswers(d.comment ?? "").answers.length > 0, typed: d.vouched?.typed, from: d.readFrom, check: () => refuseUnseenRejection(f, ref, d) }, () => decideGateLocked(f, ref, d)),
  );
  if (d.byRuling || d.recorded) return decide();
  return hidingAddresses(f, ref, [...KEPT_WORDS.map(([key]) => d[key]), ...typedWords(d.vouched?.typed)], (hide) => {
    const { report, commented } = d;
    d = { ...d, ...(report ? { report: (line: string) => report(hide(line)) } : {}), ...(commented ? { commented: (c: ApprovalComment) => commented(hide(c)) } : {}) };
    return decide();
  });
}

/** A decision's flags for the same command again: as typed, or as the popup or the board set them. */
function typedFlags(gate: "A" | "B", vouched: Vouched | undefined, set: readonly TypedFlag[]): string {
  const typed = vouched?.typed ? vouched.typed.filter(([flag]) => !["gate", "comment", "as-is"].includes(flag)) : set;
  return ` --gate ${gate}${flagWords(keptFlags(typed, "<…>"))}`;
}

/** What a refusal of an address in these words says, and what the person said of it. Only their yes to those lines counts: `--as-is` is about the gate. */
function addressTo(f: Factory, state: PlayState, d: GateDecision): Parameters<typeof refuseAddresses>[4] {
  const again = d.decision === "approved"
    // Their own command again: the hash they named, which refuseIfMoved let through, and none where they named none.
    ? approveCommand(f, state, d.gate, { ...d, expectedArtifactHash: d.expectedArtifactHash as ReadHash | undefined }, d.comment?.trim() ? "<the same words>" : undefined, d.asIs === true)
    : sameCommand("reject", state, `${typedFlags(d.gate, d.vouched, [...(d.to ? [["to", d.to] as const] : []), ...(d.rows?.length ? [["rows", d.rows.join(",")] as const] : []), ...(d.approveReplan ? [["approve"] as const] : [])])}${d.asIs === true ? " --as-is" : ""}`);
  // The words gw keeps are asked about by what they are (checkAddresses); every other flag as it was typed.
  const typed = d.vouched?.typed?.filter(([name]) => !KEPT_WORDS.some(([, flag]) => flag === `--${name}`));
  return { nothing: `Nothing was ${d.decision}`, again, vouched: d.vouched && { ...d.vouched, typed } };
}

/** The answers in a line, and what each says to the question about the client's reps when it answers that one alone. Null when the plan can't be read. */
function repAnswersIn(f: Factory, state: PlayState, name: string): { parts: (line: string) => string[]; read: Reader; toReps: (part: string) => string | null } | null {
  try {
    const pending = pendingRulings(f, state);
    const open = openDecisions(f, state, pending);
    const read = readerOf(state, pending, open);
    return {
      parts: (line) => answersIn(line, open),
      read,
      toReps: (part) => {
        const said = read(part);
        const names = answersFor(said, open);
        return said && names.length === 1 && names[0] === name ? said.answer : null;
      },
    };
  } catch {
    return null; // it asks nothing that an answer could be read against
  }
}

/** Words for a command that sends the plan back: an answer that says who a rep is isn't in it. */
function withoutRepAnswers(f: Factory, state: PlayState, words: string): string {
  const rule = addressRule(f, state);
  const by = rule?.asked?.name ? repAnswersIn(f, state, rule.asked.name) : null;
  if (!rule || !by) return words;
  const saysWho = (part: string): boolean => {
    const answer = by.toReps(part);
    if (answer === null) return false;
    try {
      return rule.needs(part).length > 0 || readRepAnswer(rule.asked!.owners, answer).length > 0;
    } catch {
      return false;
    }
  };
  let left = false;
  const kept = linesOf(words).flatMap((line) => {
    if (isSetAside(line)) return [line];
    const parts = by.parts(line);
    const stay = parts.filter((x) => !saysWho(x));
    if (stay.length === parts.length) return [line];
    left = true;
    return stay;
  });
  return left ? kept.join("\n") : words;
}

/**
 * The parts of these words that say who the client's reps are, when every word is an answer to something the gate asks
 * and an address stands only in those. Null for anything else: then only the person can say what the address is.
 */
function repAnswersAlone(f: Factory, state: PlayState, words: string, rule: AddressRule, rejecting: boolean): { said: string[]; rest: string } | null {
  const { asked } = rule;
  const by = asked?.name ? repAnswersIn(f, state, asked.name) : null;
  if (!asked || !by) return null;
  /** An approval says itself what is wrong with an answer to that question, with nothing saved. A rejection only leaves out one it read whole. */
  const whole = (answer: string): boolean => {
    try {
      const reps = readRepAnswer(asked.owners, answer).flatMap((x) => [x.email, x.next]).flatMap((x) => (x ? addressesIn(x) : []));
      return addressesIn(answer).every((x) => reps.includes(x));
    } catch {
      return !rejecting;
    }
  };
  const said: string[] = [];
  const rest: string[] = [];
  for (const line of linesOf(words)) {
    if (isSetAside(line)) {
      if (rule.needs(repsSetAside(line, (w) => by.toReps(w) !== null)).length) return null;
      rest.push(line);
      continue;
    }
    const parts = by.parts(line);
    const stay: string[] = [];
    for (const part of parts) {
      if (rule.needs(part).length) {
        const answer = by.toReps(part);
        if (answer === null || !whole(answer)) return null;
        said.push(part);
      } else if (by.read(part) || (!rejecting && onlyApproves(part))) stay.push(part);
      else return null;
    }
    if (stay.length) rest.push(stay.length === parts.length ? line : stay.join("; "));
  }
  return { said, rest: rest.join("\n") };
}

/**
 * A decision whose words may be kept. While the question about the client's reps is open, words with an address are an
 * answer to it and nothing else, or the person says that the address belongs in them; gw reads no more into them than
 * that (kept-addresses.ts). An approval puts such an answer on the client's list (repsRuling). A rejection puts nobody
 * there, so it leaves the answer out and says so. Their yes to an address says nothing of the gate: what else the words
 * are, a wait or a no, is asked as if they held none. A reason of their own is shown back whole, address and all
 * (showReasonBack), so it isn't asked about here.
 */
function checkAddresses(f: Factory, state: PlayState, d: GateDecision): GateDecision {
  const rule = addressRule(f, state);
  const to = addressTo(f, state, d);
  const own = d.decision === "approved" ? ownReasons(d).map((x) => x.words) : [];
  refuseBlanks(own, to.nothing);
  const others = KEPT_WORDS.flatMap(([key]) => (key === "comment" || (d[key] && own.includes(d[key]!)) ? [] : [d[key]]));
  const needed = rule && d.comment ? rule.needs(d.comment) : [];
  // One broken over two lines is no answer that could be read.
  const whole = needed.length === linesOf(d.comment ?? "").flatMap((line) => rule?.needs(line) ?? []).length;
  const alone = rule && needed.length && whole ? repAnswersAlone(f, state, d.comment!, rule, d.decision === "rejected") : null;
  refuseAddresses(f, state, rule, alone ? others : [d.comment, ...others], to);
  if (!alone || d.decision === "approved") return d;
  const list = `Who the client's reps are goes on their own private list: gw client reps ${state.client}`;
  const quoted = alone.said.map((x) => `"${x}"`).join(", ");
  if (!alone.rest) throw new FactoryError(`Nothing was rejected: ${quoted} only ${alone.said.length === 1 ? "says" : "say"} who the client's reps are, and a rejection keeps its words in the play. ${list}. To send the plan back, say what is wrong with it: ${sayWhatIsWrong("reject", state, d.gate, d.vouched?.typed)}`);
  d.report?.(`Left out of the rejection, because it only says who a rep is: ${quoted}. It isn't saved anywhere`);
  d.report?.(list);
  return { ...d, comment: alone.rest };
}

/** Refuses a rejection's answers to questions the person isn't known to have read, wherever the play is. One already recorded was checked when it was given. */
function refuseUnseenRejection(f: Factory, ref: PlayRef, d: GateDecision): void {
  if (d.byRuling || d.recorded || d.gate !== "A" || d.decision !== "rejected" || !d.comment) return;
  refuseUnseenAnswers(f, ref, d.comment, d.readFrom, (words) => sameAgain("reject", ref, d, words, { to: d.to, approve: d.approveReplan }));
}
/** The same for a reopening. A play at the gate itself is sent back there. */
function refuseUnseenReopening(f: Factory, ref: PlayRef, d: ReopenDecision): void {
  if (d.gate !== "A") return;
  const { stage, status } = loadPlay(f, ref);
  refuseUnseenAnswers(f, ref, d.comment, d.readFrom, (words) => sameAgain(stage === "gate_a" && status === "gate" ? "reject" : "reopen", ref, d, words, { approve: d.approve }));
}

const reportRulings = (rulings: AnswerRuling[], say: ((line: string) => void) | undefined) => rulings.forEach((r) => r.message.split("\n").forEach((line) => say?.(line)));

/**
 * No approval of a play with a file that can't be read, its client's ledger included: what was spent, and whether a call
 * was cut short, must be on record. Asked before anything is read from Clay or created there.
 */
function refuseDamaged(f: Factory, play: PlayState, gate: "A" | "B"): void {
  const damage = playDamage(f, play);
  if (damage) throw new FactoryError(`Gate ${gate}: nothing was approved, because ${refString(play)} is damaged (${damage.problem}). next: gw doctor`);
  const [list] = listProblems(f, play.client);
  if (list) throw new FactoryError(`Gate ${gate}: nothing was approved. ${list.text}`);
  // Publish goes by Gate A's record too, so an approval without one would only stop the play there.
  const ended = gate === "B" && !loadApproval(f, play, "A") ? gateAEnded(f, play, play) : null;
  if (ended) throw new FactoryError(ended.message);
}

/** From Gate B back to a Gate A approval. gw reopen takes only a play that has stopped, and a function's Gate B rejection goes to Build, not Plan. */
export function backToGateA(play: PlayState, why = "<what changed>", stopped = "Gate A no longer holds", to: "spec" | "plan" = "plan"): string {
  const ref = refString(play);
  return play.deliverable === "workflow" ? `gw reject ${ref} --gate B --to ${to} --comment "${why}"` : `gw stop ${ref} --comment "${stopped}" && gw reopen ${ref} --gate A --comment "${why}"`;
}

/** Gate B rests on Audit's result: one that changed since, or that asks for changes nobody ruled on, is never approved. */
function refuseUnaudited(f: Factory, play: PlayState): void {
  snapshotOf(f, play); // throws on one that isn't this play's own, which is the reason to give then
  refuseUnapprovable(f, play, "B"); // before the audit, as every view has it: a play that is planned again is audited again too
  const problem = auditProblem(f, play);
  if (problem) throw new FactoryError(`Gate B: nothing was approved, because ${auditProblemLine(problem)}`);
}

/** Whether Gate B told the person that the draft is live already, so that a yes publishes nothing. */
const saidLiveItself = (f: Factory, play: PlayState): boolean => !!recordedLiveItself(f, play)?.startsWith(LIVE_ITSELF) || !!play.statusMessage?.includes(LIVE_ITSELF);

/**
 * The refusal of a yes to "a yes publishes nothing", when that isn't so any more or Clay doesn't say. The review and the
 * play's message say what is true now before it is thrown, so whoever looks next, on any screen, decides on that.
 */
function notLiveItself(f: Factory, state: PlayState, d: GateDecision, live: Exclude<ReturnType<typeof liveAtGateB>, { same: string }>): FactoryError {
  const unsure = live && "unread" in live ? `${LIVE_ITSELF}, as gw last saw it: when you approved, Clay didn't say whether it still is. Approving looks again: while it is live, a yes puts it on record and publishes nothing again. When it isn't, nothing is approved` : undefined;
  rewriteLiveItself(f, state, unsure);
  const said = state.statusMessage?.split(" · ").flatMap((x) => (x.includes(LIVE_ITSELF) ? (unsure ? [unsure] : []) : [x])).join(" · ");
  savePlay(f, { ...loadPlay(f, state), statusMessage: said });
  const why = `Gate B: nothing was approved. The review said that ${LIVE_ITSELF} and that approving publishes nothing again`;
  if (live && "live" in live) return new FactoryError(`${why}, and that isn't so any more. ${live.live}. ${liveWaysOn(state, "approve again")}`);
  const now = live ? `, and Clay didn't confirm ${live.unread}. Approve again once Clay answers.` : ". Clay shows no version live now, so a yes would publish it.";
  try {
    const review = reviewToRead(f, state, "B", d, "now", [`${why}${now}`]);
    const command = approveCommand(f, state, "B", { ...d, ...noStandards(f, state, d).flags, expectedArtifactHash: review.hash }, d.comment, d.asIs === true);
    return new FactoryError([...review.lines, `If that is what you want: ${command}`].join("\n"));
  } catch {
    return new FactoryError(`${why}${now} The review says so now: gw show ${refString(state)}`);
  }
}

/** Puts a signed decision in the play's history, once: gw may have been stopped between recording it and saying so. */
export function tellDecision(f: Factory, ref: PlayRef, a: Approval, said: { ledger?: string[]; asIs?: boolean; to?: string; rows?: string[] } = {}): void {
  if (readEvents(f, ref).some((e) => e.type === "gate.decided" && e.ts >= a.at && e.data.gate === a.gate && e.data.decision === a.decision)) return;
  appendEvent(f, ref, "gate.decided", { gate: a.gate, decision: a.decision, comment: a.comment, ...said, waiveGold: a.waiveGold, acceptedByYes: a.acceptedByYes, holdoutsDecision: a.holdoutsDecision, acceptUnverified: a.acceptUnverified, acceptFailed: a.acceptFailed, acknowledgedLive: a.acknowledgedLive?.map((x) => x.id), uncheckedCalls: a.uncheckedCalls?.map((x) => x.id), acknowledgedNoStandards: a.acknowledgedNoStandards, acknowledgedTodos: a.acknowledgedTodos, withoutLists: a.withoutLists }, a.gate === "A" ? "gate_a" : "gate_b");
}

/** `--without-list` names lists the client saved, and approves only a plan that has no step for them: a planned step is taken out by a new plan. */
function refuseWithoutLists(f: Factory, state: PlayState, d: GateDecision): void {
  const flag = "--without-list";
  if (d.gate !== "A" || state.deliverable !== "workflow" || d.approveReplan) throw new FactoryError(`${flag} says which saved opt-out lists don't apply to a workflow. It goes with approving or rejecting its plan at Gate A, never with --approve on a rejection.`);
  const saved = suppressionLists(f, state.client);
  const unknown = d.withoutLists!.filter((x) => !saved.includes(x));
  if (unknown.length) throw new FactoryError(`${flag} names ${unknown.map((x) => JSON.stringify(x)).join(", ")}, and ${state.client} has no saved opt-out list by that name (${saved.length ? `saved: ${saved.join(", ")}` : "none saved"}).`);
  const broken = d.withoutLists!.flatMap((x) => listProblem(f, state.client, x) ?? [])[0];
  if (broken) throw new FactoryError(`Nothing was decided: nobody can tell who is on it. ${broken.text}`);
  if (d.decision === "rejected") return;
  const { planned } = planLists(f, state);
  const has = d.withoutLists!.filter((x) => planned.includes(x));
  if (has.length) throw new FactoryError(`This plan applies ${has.join(", ")}, so approving it can't leave ${has.length === 1 ? "that list" : "those lists"} out, and nothing was approved. To have it planned without ${has.length === 1 ? "it" : "them"}: gw reject ${refString(state)} --gate A${has.map((x) => ` ${flag} ${x}`).join("")}${goOnWords(d.vouched?.typed)} --comment "plan it without the opt-out list${has.length === 1 ? "" : "s"} ${has.join(", ")}"`);
}

/** The lists a person decided don't apply to this play, once `a` is recorded. Approving a plan that applies one after all takes that decision back. */
function decidedLists(f: Factory, state: PlayState, a: Approval): PlayState["withoutLists"] {
  const all = { ...state.withoutLists, ...Object.fromEntries((a.withoutLists ?? []).map((x) => [x, { by: a.by, at: a.at, list: a.savedLists?.[x] }])) };
  const planned = a.gate === "A" && a.decision === "approved" && state.deliverable === "workflow" ? planLists(f, state).planned : [];
  const left = Object.entries(all).filter(([x]) => !planned.includes(x));
  return left.length ? Object.fromEntries(left) : undefined;
}

/** The same for an approval that ended before it was applied: that it was given, then why it no longer counts. */
export function tellVoided(f: Factory, ref: PlayRef, a: Approval | null): void {
  if (!a?.voided) return;
  tellDecision(f, ref, { ...a, decision: "approved" });
  if (readEvents(f, ref).some((e) => (e.data.approvalVoided as { at?: string } | undefined)?.at === a.at)) return;
  appendEvent(f, ref, "note", { approvalVoided: { gate: a.gate, by: a.by, at: a.at, comment: a.comment, why: a.voided.why } }, a.gate === "A" ? "gate_a" : "gate_b");
}

function decideGateLocked(f: Factory, ref: PlayRef, d: GateDecision): Approval {
  const state = loadPlay(f, ref);
  rejectPlaceholder(d.comment, "--comment");
  rejectPlaceholder(d.waiveGold, "--waive-gold");
  rejectPlaceholder(d.acceptUnverified, "--accept-unverified");
  rejectPlaceholder(d.acceptFailed, "--accept-failed");
  rejectPlaceholder(d.waiveFieldBudget, "--waive-field-budget");
  rejectPlaceholder(d.waiveFieldMap, "--waive-field-map");
  if (d.comment) rejectPlaceholderAnswers(d.comment);
  // One already recorded was checked when it was given.
  if (!d.byRuling && !d.recorded) {
    for (const [key, flag] of KEPT_WORDS) if (d.decision === "approved" || d.approveReplan || key !== "comment") refuseAdvice(d[key], flag);
    if (d.decision === "rejected") checkAdvice(d.comment);
  }
  refuseUnseenRejection(f, ref, d);
  const skew = engineSkew();
  // A gate decision is the recovery, not `gw retry`: retry refuses a play waiting at a gate.
  if (skew) throw new FactoryError(staleEngineMessage(skew, `then run the same gw ${d.decision === "rejected" ? "reject" : "approve"}`));
  const priorGateAApproval = d.gate === "A" ? loadApproval(f, ref, "A") : null;
  const reusedWaiveGold = d.waiveGold !== undefined && !d.waiveGold.trim() ? priorGateAApproval?.waiveGold : undefined;
  const kept = d.gate === "A" && d.decision === "approved" && !d.byRuling && state.replanned ? state : null;
  let waiveGold = d.waiveGold !== undefined ? (d.waiveGold.trim() || reusedWaiveGold) : kept ? keptWaiver(f, kept) : undefined;
  assertNotRetired(state, "take a gate decision");
  const gateStage = d.gate === "A" ? "gate_a" : "gate_b";
  if (state.stage !== gateStage || state.status !== "gate") {
    // An approval has nothing to redirect; a rejection carries words the person wants acted on.
    const instead = d.decision === "rejected" || state.status === "done" ? ` ${changeCommand(f, state, d.comment?.trim() || undefined, { answers: rulingAnswers(d.comment ?? "").answers.length > 0, typed: d.vouched?.typed, from: d.readFrom })}` : "";
    throw new FactoryError(`${ref.client}/${ref.id} is not waiting at Gate ${d.gate}: it's ${whereNow(state)}.${instead}`);
  }
  let ledger: string[] = [];
  if (d.decision === "approved") {
    refuseDamaged(f, state, d.gate);
    if (d.gate === "B") refuseUnaudited(f, state);
    ledger = ledgerNotes(f, state);
    for (const note of ledger) d.report?.(note); // for one approved without looking at the gate
    keepSpent(f, ref);
  }
  // Verify tests against Build's record of the draft: without one it only stops, and a retry ends at the same record.
  const unusable = d.decision === "rejected" && d.gate === "B" && d.to === "verify" ? recordProblem(f, state) : undefined;
  if (unusable) throw new FactoryError(`Nothing was changed: Verify can't test again. ${snapshotMismatch(f, ref, unusable)}`);
  if (d.decision === "rejected" && !d.comment?.trim()) {
    throw new FactoryError("A rejection needs a comment telling the next stage what to change or retest.");
  }
  if (d.approveReplan && (d.gate !== "A" || d.decision !== "rejected")) {
    throw new FactoryError("--approve on a decision applies to a Gate A rejection only: your ruling approves the replan. Gate B always needs your explicit approval.");
  }
  if (d.expectedArtifactHash !== undefined && !/^[0-9a-f]{64}$/.test(d.expectedArtifactHash)) {
    throw new FactoryError(`--expect wants the 64-character gate hash gw show printed (lowercase hex); ${JSON.stringify(d.expectedArtifactHash)} isn't one.`);
  }
  if (d.expectedArtifactHash !== undefined && d.decision !== "approved") {
    throw new FactoryError("--expect applies only to approving a gate: it names the hash gw show printed, so the approval covers what you read.");
  }
  const evidenceOptions = d.waiveGold !== undefined || d.acceptUnverified !== undefined || d.acceptFailed !== undefined;
  if (state.deliverable !== "workflow" && (d.approveReplan || d.rows !== undefined || d.waiveFieldBudget !== undefined || d.waiveFieldMap !== undefined || (evidenceOptions && !buildsFunction(state.deliverable)))) {
    throw new FactoryError("Native deliverables need an explicit approval or rejection of the reviewed contract or tested draft, without workflow gate options.");
  }
  if (d.waiveFieldBudget !== undefined && (d.gate !== "A" || d.decision !== "approved")) {
    throw new FactoryError("--waive-field-budget applies only to an explicit Gate A approval.");
  }
  if (d.waiveFieldBudget !== undefined && (process.env.GW_STAGE || process.env.GW_PLAY)) {
    throw new FactoryError("--waive-field-budget requires a person at the terminal, outside a play stage.");
  }
  if (d.waiveFieldMap !== undefined && (d.gate !== "A" || d.decision !== "approved")) {
    throw new FactoryError("--waive-field-map applies only to an explicit Gate A approval.");
  }
  if (d.waiveFieldMap !== undefined && (process.env.GW_STAGE || process.env.GW_PLAY)) {
    throw new FactoryError("--waive-field-map requires a person at the terminal, outside a play stage.");
  }
  if (d.to !== undefined) {
    const stages: string[] = d.gate === "A" ? gateAStages(state.deliverable) : state.deliverable === "workflow" ? ["spec", "plan", "build", "verify"] : [];
    if (d.decision !== "rejected" || !stages.includes(d.to)) {
      throw new FactoryError(
        d.gate === "A" && d.decision === "rejected"
          ? `--to ${stages.join("|")} sends a Gate A rejection of a ${state.deliverable.replace(/_/g, " ")} back to that stage; ${d.to} isn't one of them`
          : `--to applies only to a rejection: Gate A takes ${gateAStages(state.deliverable).join("|")}, Gate B (workflows) spec|plan|build|verify`,
      );
    }
  }
  if (d.approveReplan && d.to !== undefined && d.to !== "plan") {
    throw new FactoryError("--approve covers a Plan limit replan only, which goes to Plan: drop --to, or drop --approve and approve the replan at the gate.");
  }
  if (d.rows !== undefined) {
    if (d.gate !== "B" || d.decision !== "rejected" || d.to === "plan" || d.to === "spec") throw new FactoryError("--rows names test rows Verify must re-run: it applies to a Gate B rejection to build or verify.");
    if (!d.rows.length || d.rows.some((r) => !r.trim())) throw new FactoryError("--rows needs test-data row ids, comma-separated (gw clay workflows test-data list <workflow-id>).");
  }
  if (d.to === "verify" && state.goLive === "done") throw new FactoryError("This is the go-live draft. Reject to Build to restore test mode before running rows.");
  if (d.waiveGold !== undefined && (d.gate !== "A" || d.decision !== "approved")) throw new FactoryError('--waive-gold "<reason>" applies only to approval at Gate A');
  if (d.waiveGold !== undefined && !waiveGold) throw new FactoryError('--waive-gold needs a substantive reason; no previous Gate A waiver reason is available to reuse');
  if (d.acceptUnverified !== undefined && (d.gate !== "B" || d.decision !== "approved" || !d.acceptUnverified.trim())) throw new FactoryError('--accept-unverified "<reason>" applies only to approval at Gate B');
  if (d.acceptFailed !== undefined && (d.gate !== "B" || d.decision !== "approved" || !d.acceptFailed.trim())) throw new FactoryError('--accept-failed "<reason>" applies only to approval at Gate B');
  if (d.ackLive?.length && (d.gate !== "B" || d.decision !== "approved" || state.deliverable !== "workflow")) {
    throw new FactoryError("--ack-live applies only to approving a workflow at Gate B.");
  }
  if (d.ackNoStandards) {
    if (d.gate !== "B" || d.decision !== "approved" || state.deliverable !== "workflow") {
      throw new FactoryError("--ack-no-standards applies only to approving a workflow at Gate B.");
    }
    if (process.env.GW_STAGE || process.env.GW_PLAY) {
      throw new FactoryError("--ack-no-standards is the person's acknowledgement: it requires a person at the terminal, outside a play stage.");
    }
  }
  if (d.ackTodos?.length) {
    if (d.decision !== "approved" || state.deliverable !== "workflow") throw new FactoryError("--ack-todo applies only to approving a workflow, at Gate A or Gate B.");
    if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("--ack-todo is the person's word that they've seen their to-do: it requires a person at the terminal, outside a play stage.");
  }
  if (d.updateAudiences?.length) {
    if (d.gate !== "A" || d.decision !== "approved" || state.deliverable !== "workflow") throw new FactoryError("--update-audience applies only to approving a workflow at Gate A.");
    if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) throw new FactoryError("--update-audience changes a saved audience in the client's Clay: it requires a person at the terminal, outside a play stage.");
  }
  // The question about the client's reps is asked as their list is now. Any other answer is judged against the same list the review shows.
  const asksAgain = d.gate === "A" && d.decision === "approved" && !d.byRuling && !d.recorded && followReps(f, state);
  if (d.withoutLists?.length) refuseWithoutLists(f, state, d);
  if (d.asIs === true && d.decision === "rejected" && !d.approveReplan) throw new FactoryError("--as-is approves what the gate shows, so it goes with gw approve, or with --approve on a rejection. A rejection takes your words as they are.");
  // What the person typed is read before anything below reads Clay, which records counts: a refusal writes nothing.
  if (d.decision === "rejected") {
    if (!d.byRuling && !d.recorded) d = checkAddresses(f, state, d);
    requireSubstance(d.comment!, "A rejection comment");
    requireSpecific(d.comment!, sayWhatIsWrong("reject", ref, d.gate, d.vouched?.typed));
  }
  // Only what they typed now: a reason kept from an earlier approval is on the list, and a command doesn't say it for them.
  const reasons = { waiveGold: d.waiveGold === undefined ? undefined : waiveGold, acceptUnverified: d.acceptUnverified, acceptFailed: d.acceptFailed };
  for (const [reason, flag] of [[reasons.waiveGold, "--waive-gold"], [reasons.acceptUnverified, "--accept-unverified"], [reasons.acceptFailed, "--accept-failed"]] as const) if (reason !== undefined) requireSubstance(reason, flag);
  // From here on: set once the person said yes to every reason of their own, so a command printed below keeps that yes.
  const own = wordsToShowBack({ ...reasons, comment: d.comment });
  d = { ...d, confirmed: d.recorded || isConfirmed(f, state, d, own) ? (d.confirmed ?? []) : undefined };
  let flags: ApprovalFlags = { ...d, waiveGold: reasons.waiveGold };
  // The numbers the person read, before anything below counts again: the record says they saw these, and no others.
  const opened = d.decision === "approved" && !d.recorded ? reviewRead(f, state, d.gate, d.expectedArtifactHash) : undefined;
  const counted = d.decision === "approved" && !d.recorded ? numbersShown(f, state, d.gate) : undefined;
  const printed = counted && (opened?.numbers ?? counted);
  // Before their words are read: words about another list mean nothing here.
  const popupShowed = Array.isArray(d.asIs) ? d.asIs : [];
  if (d.decision === "approved" && !d.byRuling && !d.recorded) {
    refuseIfMoved(f, state, d, asksAgain);
    d = checkAddresses(f, state, d);
  }
  if (d.decision === "approved" && !d.byRuling) {
    refuseChangedList(f, state, d, flags);
  }
  // One being finished was signed after its second yes. Any other reason in their own words needs one, whoever approves.
  if (d.decision === "approved" && !d.recorded && d.confirmed === undefined) {
    if (!d.byRuling) refuseReasonThatAnswers(f, state, d, flags, own);
    showWordsBack(f, state, d, flags, own);
  }
  // A standing --approve was read when it was given. A cut that just became empty still declines it.
  let read = d.decision === "approved" ? readApproval(f, state, d.gate, d.comment, d.byRuling ? { asIs: true, byRuling: true } : flags) : null;
  const without = read?.without ?? [];
  const everything = d.comment?.trim() ?? "";
  if (read && without.length) {
    // Their words about missing past results are the reason, exactly as typed; the rest is the comment.
    waiveGold = goldReason(d.waiveGold === undefined ? undefined : waiveGold, without);
    flags = { ...flags, waiveGold };
    d = { ...d, comment: read.words || undefined };
  }
  const live = read?.live;
  const pending = live?.pending ?? (d.gate === "A" ? pendingRulings(f, ref) : { needsRuling: null, blocked: [] });
  let rulings = d.byRuling ? [] : read?.rulings ?? [];
  // What Build does about each decision, for the person to check: read now, before the decision moves the play.
  let decided = d.byRuling || !read ? [] : ruledOn(read);
  let rows: string[] = [];
  if (d.rows) {
    // A row the draft's test dataset doesn't hold (a typo, a deleted row) would fail Verify for good: refuse it now, before anything is written.
    const dataset = verifyRows(f, state);
    rows = [...new Set(d.rows.map((r) => r.trim()))];
    const unknown = rows.filter((r) => !dataset.has(r));
    if (unknown.length) throw new FactoryError(`--rows names ${unknown.join(", ")}, which the draft's test dataset doesn't hold (it holds ${[...dataset.keys()].join(", ") || "no rows"}). Name rows from gw clay workflows test-data list, or describe the rows to add in --comment.`);
  }
  const standing = d.approveReplan ? standingApproval(f, state, d.comment!, d.asIs, "reject", d.vouched?.typed) : undefined;
  // Approving past open rulings would drop them: the person's rulings must be on record (and reach Build via feedback/).
  if (d.gate === "A" && d.decision === "approved" && state.deliverable === "workflow") {
    // An audience that isn't in the workspace stops the approval; an empty cut needs a ruling.
    const missing = missingAudiences(live?.cuts ?? []);
    if (missing.length) throw new FactoryError(`Gate A: plan.md reuses ${missing.map((c) => c.name).join(", ")}, which Clay doesn't have in this workspace. Reject and replan with a saved audience that exists.`);
  }
  if (d.decision === "approved" && read && !d.byRuling && unanswered(read.open, read).length) {
    // Counts that only just became empty stay recorded, and the refusal shows the review with them; else the play is left as it was.
    if (!live?.justEmptied.length) live?.forget();
    throw refusedWords(f, state, d.gate, d.comment?.trim() ?? "", read, read.open, pending, flags, everything, without);
  }
  if (d.gate === "A" && live && counted && !d.byRuling) keepRecount(f, state, d, counted);
  // Who a client's reps are is saved on the client's own private list. From here on the approval says only that the list is used.
  const typed = d.comment;
  // One being finished was signed after that, so its reps are on the list already.
  const repsSaid = d.gate === "A" && !d.recorded && read && state.deliverable === "workflow" ? repsRuling(f, state, read, d.comment, d.by ?? process.env.USER ?? "human", popupShowed, (text, name) => answersFor(readerOf(state, pending, read!.open)(text), read!.open).includes(name)) : null;
  const repsGiven = { repsNamed: !!repsSaid?.named && !repsSaid.matched, savesReps: !!repsSaid?.matched };
  if (repsSaid && read && repsSaid.comment !== d.comment) {
    d = { ...d, comment: repsSaid.comment };
    read = { ...read, ...sortWords(state, repsSaid.comment, pending, read.open, true) };
    rulings = d.byRuling ? [] : read.rulings;
    decided = d.byRuling ? [] : ruledOn(read);
  }
  // Whatever read them: nothing below writes an address of theirs that nobody said belongs there.
  if (d.decision === "approved" && !d.byRuling && !d.recorded) refuseAddresses(f, state, addressRule(f, state), [d.comment, ...without], addressTo(f, state, d));
  // A reason of their own counts only once it was shown back whole and they said yes to it, address and all (showReasonBack).
  if (d.decision === "approved") settle(ownReasons(d).map((x) => x.words));
  if (d.gate === "A" && d.decision === "approved") {
    const left = keysLeftBlockedWithoutRuling(f, ref, rulings.join("\n"));
    if (left.length) {
      throw new FactoryError(`Gate A: ${left.join(", ")} was blocked after Research and is no longer, but no ruling of yours names it. Name it in --comment with your ruling (--comment "${left[0]}: <your ruling>"), or reject to replan.`);
    }
  }
  // An approved Gate A creates the play's prerequisites first; if that fails, nothing is approved.
  const requested = [...new Set([...(d.allowTables ?? []), ...(kept ? keptTables(f, kept) : [])])];
  if (requested.length && (state.deliverable !== "workflow" || d.gate !== "A" || d.decision !== "approved")) {
    throw new FactoryError("--allow-table applies only when approving a workflow at Gate A.");
  }
  const artifactHash = gateHash(f, ref, d.gate, d.decision === "rejected");
  // At Gate B the hash also covers what Clay showed of the steps: that is read again below, once nothing else is in the way.
  const coversSteps = listsSteps(f, state, d);
  // A decision is bound to what the reviewer read, and the live counts above can change that: before anything is written or created, refuse if it moved.
  // Why data is missing doesn't depend on the list, so the command it prints keeps that reason.
  const listsThen = savedLists(f, state.client);
  if (d.decision === "approved" && !d.byRuling) refuseIfMoved(f, state, { ...d, waiveGold: flags.waiveGold });
  let fieldBudgetWaiver: Approval["fieldBudgetWaiver"];
  let fieldMapWaiver: Approval["fieldMapWaiver"];
  let tableConsent: Approval["tableConsent"];
  let acknowledgedLive: Approval["acknowledgedLive"];
  let standingHoldouts: HoldoutsDecision | null = null;
  let lackingGold: string[] = [];
  let undoAudienceUpdates: (() => string | null) | undefined;
  if (d.decision === "approved") refuseUnapprovable(f, state, d.gate);
  let acknowledgedTodos: string[] | undefined;
  /** What approving accepts with no word of the person's. A standing --approve gets none of it: nobody was shown it. */
  let accepted: AcceptedByYes[] = [];
  let shown: Covered | undefined;
  if (d.gate === "A" && d.decision === "approved") {
    if (state.deliverable === "workflow") acknowledgedTodos = acknowledgeBuildTodos(pendingBuildTodos(f, ref), ackedNow(f, ref, [...(d.ackTodos ?? []), ...(kept ? keptTodos(kept, pendingBuildTodos(f, ref)) : [])]));
    if (!d.byRuling) {
      // Nothing is saved yet, so the command it prints keeps what they said about their reps.
      // Every consent at once, and all a yes covers, so an approval is refused for what is missing one time.
      const refusal = notShown(f, state, { ...d, comment: typed }, flags, repsGiven);
      if (refusal) throw refusal;
      const list = gateAList(f, state);
      shown = coveredBy(list);
      // What is signed as accepted is what YOUR ANSWER lists and what the question at a terminal names (consents.ts).
      const takes = consentsAtA(list, { ...d, waiveGold });
      accepted = takes.flatMap((x) => (x.in === "acceptedByYes" && x.accepted ? [x.accepted] : []));
    }
  }
  if (d.gate === "A" && d.decision === "approved" && state.deliverable === "segment") saveSegment(f, ref, d.report);
  if (d.gate === "A" && d.decision === "approved" && state.deliverable === "one_off_search") checkSearchSize(f, ref, "gate_a");
  if (d.gate === "A" && d.decision === "approved" && (state.deliverable === "workflow" || buildsFunction(state.deliverable))) {
    const gaps = goldGaps(f, ref);
    lackingGold = withoutGold(f, ref);
    standingHoldouts = gaps.length && !waiveGold ? holdoutsDecision(f, ref.client) : null;
    if (gaps.length && !waiveGold && !standingHoldouts && !accepted.some((x) => x.kind === "gold")) throw new FactoryError(`Gate A needs gold data: ${gaps.join("; ")}. Only your own approval of this plan goes ahead without it.`);
    // Before setup writes anything: a duplicate of a mapped field is created only on the person's say.
    if (state.deliverable === "workflow") fieldMapWaiver = fieldMapConsent(f, ref, artifactHash, d.waiveFieldMap);
    if (state.deliverable === "workflow") ({ fieldBudgetWaiver, tableConsent, undoAudienceUpdates } = applySetup(f, ref, artifactHash, d.waiveFieldBudget, requested, {
      updateAudiences: d.updateAudiences, report: d.report,
      ...(d.byRuling ? {} : { shownFields: shownFields(f, state) }),
      wasShown: (c) => {
        const was = shown?.audiences.find((x) => x.id === c.id && x.saved === filterMark(c.saved) && x.reviewed === filterMark(c.reviewed));
        return was ? was.reach === reachMark(c.reach) || "reach" : false;
      },
      showInstead: (now) => {
        noteAudienceChanges(f, state, now);
        const { hash, lines } = reviewToRead(f, state, "A", { ...d, expectedArtifactHash: undefined }, "now", []);
        return { review: lines, command: approveCommand(f, state, "A", { ...flags, expectedArtifactHash: hash, updateAudiences: [...new Set([...(d.updateAudiences ?? []), ...now.map((c) => c.id)])] }, typed, d.asIs === true) };
      },
    }));
  }
  // Before anything a person could settle: Publish stops on it, so only a new plan helps.
  if (d.gate === "B" && d.decision === "approved") refuseUnapprovable(f, state, "B");
  if (d.gate === "B" && d.decision === "approved" && state.unruled?.length) {
    // A gw accept --fix rules only on what it names: a needs-a-human finding it left is a person's to rule on before anything publishes.
    const them = state.unruled.length === 1 ? "it" : "them";
    throw new FactoryError(
      `Gate B: ${state.unruled.map((u) => `${u.stage === "verify" ? "Verify" : "Audit"} ${u.finding}: ${u.findingText}`).join("; ")} ${state.unruled.length === 1 ? "has" : "have"} no ruling: a gw accept --fix named other findings and left ${them} for you. Reject so Verify and Audit run again and stop for your ruling on ${them}: gw reject ${refString(ref)} --gate B${state.deliverable === "workflow" ? " --to verify" : ""}${goOnWords(d.vouched?.typed)} --comment "<why>"`,
    );
  }
  if (d.gate === "B" && d.decision === "approved" && (state.deliverable === "workflow" || buildsFunction(state.deliverable))) {
    if (state.deliverable === "workflow" && (!state.verifiedReportHash || reportHash(f, ref) !== state.verifiedReportHash)) throw new FactoryError("The verified report is missing, changed or predates evidence checks. Reject to Verify before approving.");
    const coverage = gateBCoverage(f, ref);
    const acceptance = gateBAcceptanceError(coverage, d);
    if (acceptance) throw new FactoryError(acceptance);
    standingHoldouts = coverage.holdoutsDecision;
  }
  if (d.gate === "B" && d.decision === "approved" && state.deliverable === "workflow") {
    // Publish applies golive.md after this approval; a file it can't read as edits would go live as nobody approved.
    const edits = goLiveEdits(f, ref);
    // Read again: something they connected since the play got here needs no word from them.
    checkOwedTodos(f, state);
    acknowledgedTodos = publishWithout(f, ref, d.ackTodos ?? []);
    const unread = lookForValues(f, state, d);
    const owed = goLiveProblem(f, ref, `run gw reject ${refString(ref)} --gate B --to build${goOnWords(d.vouched?.typed)} --comment "use the values I supplied": Build puts them in, and Verify tests that draft`, { acked: acknowledgedTodos, read: unread });
    if (owed) throw new FactoryError(`Gate B: ${owed}.`);
    if (typeof edits === "string") throw new FactoryError(`Gate B: ${edits}. Reject to Plan so it is rewritten: gw reject ${refString(ref)} --gate B --to plan${goOnWords(d.vouched?.typed)} --comment "rewrite golive.md as edits Publish can apply"`);
  }
  if (d.gate === "B" && d.decision === "approved" && state.deliverable === "workflow") {
    // Publishing adds a workflow; it never replaces one. Anything of this client's that stays live next to it is the person's call.
    const siblings = liveSiblingsAtGateB(f, ref);
    const acked = new Set(d.ackLive ?? []);
    const open = siblings.filter((s) => !acked.has(s.id));
    if (open.length) {
      const them = open.length === 1 ? "it" : "them";
      const now = acked.size ? reviewToRead(f, state, "B", flags) : null;
      throw new FactoryError(
        `Gate B: ${open.length === 1 ? "another workflow" : "other workflows"} of this client would stay live next to this one: ${open.map(describeSibling).join("; ")}. Greenware cannot unpublish: unpublish ${them} in Clay and approve again, or approve with ${open.map((s) => `--ack-live ${s.id}`).join(" ")} to keep ${them} live.${now ? `${inRefusal(now.lines) || " "}The whole command: ${approveCommand(f, state, "B", { ...flags, expectedArtifactHash: now.hash, ackLive: siblings.map((s) => s.id) }, d.comment, d.asIs === true)}` : ""}`,
      );
    }
    if (siblings.length) acknowledgedLive = siblings.map((s) => ({ id: s.id, name: s.name, reasons: s.reasons }));
  }
  let onlyRecords = false;
  if (d.gate === "B" && d.decision === "approved") {
    // The play may have waited here for days, and somebody can have published it in Clay since.
    const live = liveAtGateB(f, state);
    onlyRecords = saidLiveItself(f, state);
    if (onlyRecords && !(live && "same" in live)) throw notLiveItself(f, state, d, live);
    if (live && !("same" in live)) {
      throw new FactoryError("live" in live
        ? `Gate B: nothing was approved. ${live.live}. ${liveWaysOn(state, "approve again")}`
        : `Gate B: nothing was approved, because Clay didn't confirm ${live.unread}. Approve again once Clay answers.`);
    }
  }
  if (d.gate === "B" && d.decision === "approved" && (state.deliverable === "workflow" || buildsFunction(state.deliverable))) {
    const asked = unansweredCalls();
    const away = (why: string) => new ClayUnavailableError(`Clay is unavailable, so Gate B can't compare the draft with what Build recorded and Gate A approved: ${why}. Nothing was approved. Approve again once Clay answers.`);
    let drift: string[];
    try {
      drift = atGateB(() => draftDrift(f, ref, "human"));
    } catch (e) {
      throw e instanceof DraftUnread && unansweredCalls() > asked ? away(e.message) : e;
    }
    // What couldn't be read is no difference, and rejecting to Build would settle nothing.
    if (drift.length && unansweredCalls() > asked) throw away(drift.join("; "));
    if (drift.length) {
      const found = drift.join("; ").replace(/gw (?:reject|reopen) \S+ --gate [AB](?: --to build)?/g, (command) => `${command}${goOnWords(d.vouched?.typed)}`);
      if (onlyListFix(drift)) throw new FactoryError(`Gate B: ${found}.`);
      throw new FactoryError(onlyCutDrift(drift)
        ? `Gate B: ${found}. Restore it and approve again: a changed Gate A cut is a person's to restore, never by Build, so rejecting to Build would only spend another Build and Verify.`
        : `Gate B: the draft no longer matches what Build recorded and Gate A approved: ${found}. Reject to Build to fix or re-record it; a changed Gate A cut among them is restored by a person as above, never by Build.`);
    }
  }
  // Said together with a review they haven't seen, so that both take one more try and not two.
  const standards = noStandards(f, state, d);
  let covers: CoveredReview | undefined;
  if (d.gate === "B" && d.decision === "approved") {
    // The draft can stand still while a function or an agent it calls changes: nobody approves a send they weren't
    // shown. Last of all the checks, so a refusal for a missing flag never costs a second look.
    const now = reviewToRead(f, state, "B", d, "final");
    if (now.lines.length) throw new FactoryError([...now.lines, `If that is what you want live: ${approveCommand(f, state, "B", { ...d, ...standards.flags, expectedArtifactHash: now.hash }, d.comment, !!d.asIs)}`].join("\n"));
    covers = now.covers;
  }
  if (standards.refusal) throw new FactoryError(standards.refusal);
  // After the reading above, so it judges the draft as Clay shows it now.
  const shut = d.gate === "B" && d.decision === "approved" ? goLiveRefusal(f, state, d.vouched?.typed) : null;
  if (shut) throw new FactoryError(shut);
  // Publish sends a play back here before it ends the approval: one a kill left standing in between is never finished.
  const now = d.recorded && d.gate === "B" && state.deliverable === "workflow" ? neverOnAtPublish(f, state) : null;
  const unseen = !now ? null : "off" in now ? offUnseen(now, d.recorded!.staysOff) : "shut" in now ? now.shut.why : now.unread;
  if (unseen) throw new FactoryError(`Gate B: your approval doesn't cover this: ${unseen}`);
  /** Taken last, once setup has changed what the gate lists. Not worth refusing an approval for: without it, one cut short is asked again. */
  const shownNow = () => {
    try {
      return shownAtGate(f, state, d.gate, printed);
    } catch {
      return undefined;
    }
  };
  // Last, because it may ask: every other reason not to approve has been given by now.
  let uncheckedCalls: Approval["uncheckedCalls"];
  if (d.gate === "B" && d.decision === "approved" && (state.deliverable === "workflow" || buildsFunction(state.deliverable))) {
    const edits = state.deliverable === "workflow" ? goLiveEdits(f, ref) : [];
    const snap = snapshotOf(f, ref);
    if (!snap) throw new FactoryError("Gate B: snapshot.json is missing or was not written by the engine");
    const going = { workflowId: snap.workflowId, version: snap.snapshotId, edits: typeof edits === "string" ? [] : edits, unknown: atGateB(() => unknownLists(f, ref, "human", snap)), back: (comment: string) => rebuildCommand(f, ref, "human", comment) };
    if (d.recorded) {
      // One being finished has its yes already: it holds for what it named, and nobody is asked again.
      const open = publishProblem(f, ref, going, d.recorded.uncheckedCalls);
      if (open) throw new FactoryError(`Gate B: your approval doesn't cover this: ${open}`);
      uncheckedCalls = d.recorded.uncheckedCalls;
    } else {
      const open = approveGoingLive(f, ref, going, d.agreed);
      if (open.length) uncheckedCalls = open;
    }
  }
  const recorded = () => Approval.parse({
    gate: d.gate,
    decision: d.decision,
    by: d.by ?? process.env.USER ?? "human",
    at: d.recorded?.at ?? nowIso(),
    comment: d.comment,
    artifactHash,
    reviewHash: d.gate === "A" ? d.expectedArtifactHash : undefined,
    updatedAudiences: d.updateAudiences?.length ? d.updateAudiences : undefined,
    fieldBudgetWaiver,
    fieldMapWaiver,
    waiveGold: waiveGold?.trim() ?? (d.gate === "A" && d.decision === "rejected" ? priorGateAApproval?.waiveGold : undefined),
    acceptedByYes: accepted.length ? accepted : undefined,
    missingGold: lackingGold.length ? lackingGold : undefined,
    holdoutsDecision: standingHoldouts ?? undefined,
    acceptUnverified: d.acceptUnverified?.trim(),
    acceptFailed: d.acceptFailed?.trim(),
    acknowledgedLive,
    onlyRecords: d.recorded ? d.recorded.onlyRecords : onlyRecords || undefined,
    uncheckedCalls,
    acknowledgedNoStandards: d.ackNoStandards ? true : undefined,
    tableConsent,
    review: d.recorded?.review ?? (covers?.at || covers?.hash ? covers : undefined),
    // One being finished keeps what the person was shown, never what is there now.
    staysOff: d.recorded ? d.recorded.staysOff : d.gate === "B" && d.decision === "approved" && state.deliverable === "workflow" ? consentsOf(f, state, "B", d).flatMap((x) => x.off ?? []) : undefined,
    costs: d.recorded ? d.recorded.costs : d.gate === "B" && d.decision === "approved" ? costsToApprove(f, state) : undefined,
    acknowledgedTodos: acknowledgedTodos?.length ? acknowledgedTodos : undefined,
    withoutLists: d.withoutLists?.length ? [...new Set(d.withoutLists)] : undefined,
    // As they were when the person's yes was last held against them: what is saved while Clay answers is news.
    savedLists: d.recorded ? d.recorded.savedLists : listsThen,
    ...(d.decision === "approved" ? { shown: d.recorded ? d.recorded.shown : shownNow() } : { sentBack: { to: d.to, rows: rows.length ? rows : undefined, approve: d.approveReplan || undefined, asIs: d.asIs === true || undefined } }),
  });
  const listsLeftOut = () => ({ withoutLists: decidedLists(f, state, approval) });
  tellVoided(f, ref, loadApproval(f, ref, d.gate)); // the new decision takes its place
  let approval: Approval;
  try {
    if (d.decision === "approved") {
      refuseDamaged(f, state, d.gate); // again: what is above can take minutes in Clay
      if (d.gate === "B") refuseUnaudited(f, state);
    }
    // Before the approval, so Build never starts on a list without them, and so the approval says what the gate shows with them. If it then fails, what the person said about their reps still holds.
    repsSaid?.save().forEach((line) => d.report?.(line));
    approval = recorded();
    if (d.gate === "A" && d.decision === "approved") keepApproved(f, state, artifactHash);
    writeSignedRecord(f, approvalPath(f, ref, d.gate), "approval", approval as unknown as Record<string, unknown>);
  } catch (e) {
    // The update and the decision land together or neither does.
    const stuck = undoAudienceUpdates?.();
    throw stuck ? new FactoryError(`${e instanceof Error ? e.message : String(e)} ${stuck}`) : e;
  }
  if (d.gate === "A" && d.decision === "approved") noteApprovedList(f, state);
  tellDecision(f, ref, approval, { ledger: ledger.length ? ledger : undefined, asIs: (Array.isArray(d.asIs) ? d.asIs.length > 0 : d.asIs) || undefined, to: d.to, rows: rows.length ? rows : undefined });
  if (without.length) d.report?.(`Goes ahead without past results, in your words: "${oneLine(waiveGold!)}". Gate B shows this and asks you for a reason before it publishes.`);
  if (d.gate === "B" && d.decision === "approved") for (const [flag, words] of [["--accept-unverified", approval.acceptUnverified], ["--accept-failed", approval.acceptFailed]] as const) {
    if (words && !isReady(flag, words)) d.report?.(`Recorded as your reason (${flag}): "${oneLine(words)}". It is on record only: what the gate showed is what goes ahead.`);
  }
  // Without a hash nobody said which review they read, so the answer does.
  if (covers && d.expectedArtifactHash === undefined) (d.covered ?? d.report)?.(coveredLine(covers));
  if (d.decision === "rejected" && d.to === "decompose") questionsMayChange(f, ref);
  // What Verify stood behind, and what the person marked standing, becomes precedent for the client's next plays,
  // recorded once Gate B approves the verified draft, never at Gate A on an unverified plan.
  // Precedent is a convenience for later plays: its failure never undoes or strands the approval above.
  let precedentNote = "";
  if (state.deliverable === "workflow" && d.gate === "B" && d.decision === "approved") {
    try {
      const { skipped } = recordPrecedent(f, ref);
      if (skipped.length) precedentNote = ` · skipped unreadable precedent lines: ${skipped.join(", ")}`;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      appendEvent(f, ref, "note", { precedentFailed: why }, gateStage);
      precedentNote = ` · precedent not recorded: ${why}`;
    }
    // Its source and suppression cuts become the client's audience recipes (ORCHID-421), the same way: only on a
    // person's Gate B approval, and a failure is a note, never an undone approval.
    try {
      const { recorded, skipped } = recordRecipes(f, ref, loadPrereqs(playDir(f, ref)), loadSetup(f, ref));
      if (recorded.length) precedentNote += ` · audience recipes: ${recorded.join(", ")}`;
      if (skipped.length) {
        appendEvent(f, ref, "note", { recipesSkipped: skipped }, gateStage);
        precedentNote += ` · recipes not recorded: ${skipped.join("; ")}`;
      }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      appendEvent(f, ref, "note", { recipesFailed: why }, gateStage);
      precedentNote += ` · audience recipes not recorded: ${why}`;
    }
  }
  if (state.deliverable === "segment" && d.gate === "A" && d.decision === "approved") writeNativeOps(f, state);
  if (rulings.length) {
    // Only the rulings are written here. Words that stand as a record change nothing, so they stay on the signed
    // approval, where Gate B quotes them, and no stage is shown them.
    // feedback/ is human authority that later stages obey, so it holds only the person's words; the planner's
    // own text stays in needs-ruling.md and requirements.json, named here for context. A function or routine plan has
    // no pending list, and its open decisions are answered in the comment by number.
    const answers = [
      pending.needsRuling ? `the planner's questions in ${NEEDS_RULING}` : "",
      pending.blocked.length ? `the blocked requirements in requirements.json (${pending.blocked.map((r) => `\`${r.key}\``).join(", ")})` : "",
      pending.emptyCuts?.length ? `the audience cuts with no records (${pending.emptyCuts.map(cutLine).join("; ")})` : "",
      pending.unreadable ? "requirements.json, which couldn't be read" : "",
    ].filter(Boolean);
    const later = [...(read?.picked ?? [])].flatMap(([name, o]) => (o.action === "later" ? [name] : []));
    const answering = answers.length ? `which answer ${answers.join(" and ")}` : "which answer the open decisions in the spec";
    writeAtomic(
      join(playDir(f, ref), "feedback", `gate-A-rulings-${Date.parse(approval.at)}.md`),
      `# Gate A rulings by ${approval.by}, ${approval.at}\n\nThe plan was approved with these rulings, ${answering}. Build must follow them where they differ from the plan or spec${later.length ? `, except ${later.join(" and ")}, chosen for after go-live: this version does what the plan recommends there` : ""}.\n\n${rulings.join("\n")}\n${questionsByNumber(read?.open ?? [], read ?? undefined)}${plannersText(state.planAsks?.aside, `Ruling ${read?.open.find((o) => o.planners)?.name ?? ""} above answers this.`)}`,
    );
  }

  if (d.decision === "rejected") {
    const feedback = join(playDir(f, ref), "feedback", `gate-${d.gate}-${Date.now()}.md`);
    // What the planner wrote itself stays open until the person has answered it: "watch only three accounts" says nothing of it.
    const own = d.gate === "A" && state.planAsks?.aside ? openDecisions(f, state, pending) : [];
    const item = own.find((x) => x.planners);
    const answered = item && sortWords(state, ownWords(d.comment!), pending, own, true).answers.has(item.name);
    const stillOpen = item && !answered ? state.planAsks?.aside : undefined;
    writeAtomic(feedback, `# Gate ${d.gate} feedback\n\n${feedbackText(d.comment!)}\n${plannersText(answered ? state.planAsks?.aside : undefined, `Ruling ${item?.name} above answers this.`, standing?.came)}`);
    const back = (d.to as StageId | undefined) ?? (d.approveReplan ? undefined : answersStage(state, d.gate, d.comment!, pending.needsRuling)) ?? revisionStage(state.deliverable, d.gate);
    // The planner's old questions are answered by this feedback; a replan that still needs one writes it again.
    // They go once the play has moved: a rejection cut short leaves the gate with every question it had.
    const replans = back === "plan" || back === "spec";
    const settled = d.gate === "A" || replans ? (stillOpen ? [NEEDS_RULING] : [NEEDS_RULING, PLANNER_FILE]) : [];
    const gone = letReportGo(f, state, () => {
      if (d.gate === "B" && replans) rmSync(approvalPath(f, ref, "A"), { force: true });
    });
    // A Gate B rejection takes a build loop while one is left; with none left it still goes back, but the play stops for a person to start a fresh budget.
    const exhausted = d.gate === "B" && state.buildLoops >= f.config.maxBuildLoops;
    // Back at Research or earlier, an answer the person gives as "Qn: ..." replaces the assumed one it changes.
    let rulings: AnswerRuling[] = [];
    if (d.gate === "A" && ANSWER_STAGES.includes(back)) {
      rulings = applyRulingAnswers(f, ref, d.comment!, approval.by);
      reportRulings(rulings, d.report);
    } else {
      const answers = rulingAnswers(d.comment!).answers;
      const ids = answers.map((a) => a.id).join(", ");
      if (answers.length && loadQuestions(f, ref)) {
        const message = pending.needsRuling && answers.every((a) => namesQuestion(pending.needsRuling!, a.id))
          ? `${ids}: sent to ${stageDef(back, state.deliverable).title} as your ruling on the planner's question`
          : `${ids} not applied to your answers: ${stageDef(back, state.deliverable).title} doesn't read them again, so ${answers.length === 1 ? "it stays" : "they stay"} feedback. ${changeCommand(f, { ...state, stage: back, status: exhausted ? "manual" : "ready" }, answers.map((a) => `${a.id}: ${a.text}`).join("; "), { answers: true, typed: d.vouched?.typed })}`;
        rulings = answers.map((a) => ({ id: a.id, applied: false, message }));
        d.report?.(message);
      }
      const advised = advisedAnswers(f, ref, d.comment!);
      reportRulings(advised, d.report);
      rulings.push(...advised);
    }
    if (rulings.length) d.answered?.(rulings);
    // Back at Decompose, Clarify starts over with a fresh round budget, as `gw retry --from decompose` does.
    if (back === "decompose") clearRounds(playDir(f, ref));
    const autoApprove = standing ? { gate: d.gate, by: approval.by, at: approval.at, ...standing, decided: decidedAsShown(f, state) } : undefined;
    const loops = state.buildLoops + (d.gate === "B" && !exhausted ? 1 : 0);
    const deleted = d.gate === "B" ? deletedWhileWaiting(f, state) : undefined;
    // The stage and its status in one write: a kill between two would leave the play at a stage that waits for no one.
    setStatus(f, {
      ...state,
      ...decidedSince(state),
      ...(deleted ? { builtGone: deleted } : {}),
      ...listsLeftOut(),
      stage: back,
      autoApprove,
      goLive: undefined,
      testedDraft: undefined,
      ...gone,
      ...(d.gate === "A" || replans ? { planAsks: stillOpen ? { wrote: [], aside: stillOpen } : undefined } : {}),
      gateFeedback: feedbackCheckpoint(state, approval, rows),
      asked: askedWith(state, { gate: d.gate, did: "rejected", at: approval.at, text: d.comment }),
      buildLoops: loops,
      // A re-read starts Clarify afresh: its old "waiting on answers" outcome must not skip it.
      ...(back === "decompose" ? { clarifyRounds: 0, attempts: state.attempts.filter((a) => a.outcome !== "needs_clarification") } : {}),
    }, exhausted ? "manual" : "ready", `Rejected at Gate ${d.gate}: back to ${stageDef(back, state.deliverable).title} with feedback${exhausted ? ` · no build loop left (${loops} of ${f.config.maxBuildLoops} used); gw retry ${refString(state)} --from ${back} for a fresh loop budget` : ""}`);
    for (const name of deleted ? [...settled, "snapshot.json"] : settled) rmSync(join(playDir(f, ref), name), { force: true });
    return approval;
  }

  // Said once the approval is recorded, never before: a failure above leaves nothing approved.
  const said = d.byRuling ? null : approvalComment(f, state, d.gate, d.comment, rulings, read?.rest ?? [], decided, d.vouched?.typed);
  const answered = (): Approval => {
    if (ledger.length) d.ledgerSaid?.(ledger);
    if (said) {
      d.commented?.(said);
      if (said.rulings.length) for (const line of ["Build follows, on each open decision:", ...said.rulings.map((r) => `  ${r.question} → ${r.ruling}`)]) d.report?.(line);
      d.report?.(said.message);
    }
    return approval;
  };
  const next = nextStage(gateStage, state.deliverable);
  if (!next) {
    setStatus(f, state, "done");
    return answered();
  }
  // One write, as for a rejection: an approved play is never left at the next stage with the gate's status.
  const moved: PlayState = { ...state, ...decidedSince(state), ...listsLeftOut(), stage: next, autoApprove: undefined, ...(hasPendingRulings(pending) ? { gateFeedback: feedbackCheckpoint(state, approval), asked: askedWith(state, { gate: d.gate, did: "approved", at: approval.at, text: d.comment }) } : {}) };
  if (!stageDef(next, state.deliverable).implemented) {
    setStatus(f, moved, "blocked", `Gate ${d.gate} approved. The ${stageDef(next, state.deliverable).title} stage is not implemented yet.`);
  } else {
    // Approving Gate B is the person's word to publish; one a kill left unapplied is only carried out.
    setStatus(f, { ...moved, ...(d.recorded ? {} : saysGo(moved)) }, "ready", `Gate ${d.gate} approved${precedentNote}`);
  }
  return answered();
}

/**
 * Reopen a gate that was already approved, from a play that stopped later (blocked, manual, or stopped by a person who
 * changed their mind), e.g. when Verify finds the approved contract needs a human ruling. Voids the approval (a signed `rejected` record
 * with the reason), writes the feedback the planner must obey, and sends the play back to Plan (A; Research when the
 * comment changes an answer, `Q1: …`) or Build (B). Rulings never edit the frozen contract directly: the planner revises it and the human
 * approves the gate again.
 */
/** Written by the planner when a replan needs a decision the person's ruling didn't cover. */
export const NEEDS_RULING = "needs-ruling.md";

export interface ReopenDecision {
  gate: "A" | "B";
  comment: string;
  by?: string;
  approve?: boolean;
  vouched?: Vouched;
  /** Gate A only: as on GateDecision. */
  readFrom?: ReadFrom;
  /** With `approve`: the words that aren't the ruling it covers go on record and change nothing. */
  asIs?: boolean;
  /** Lines the person should see: which of their answers changed and which didn't. */
  report?: (line: string) => void;
  /** The same, one entry per answer, for `--json`. */
  answered?: (a: AnswerRuling[]) => void;
  /** The code of what they looked for in Clay (refuseWhileOpen). */
  looked?: string;
}

export function reopenGate(f: Factory, ref: PlayRef, d: ReopenDecision): void {
  refuseInStage("Reopening a gate");
  refuseSecrets(d.comment, "--comment", d.vouched);
  // Stopping it and going back to Gate A, the way on for other changes, would end the plan's approval for nothing.
  const busy = d.gate === "B" ? `Wait until it stops (gw wait ${refString(ref)}), then run this again` : undefined;
  hidingAddresses(f, ref, [d.comment], () => withLeaseToChange(f, ref, d.comment, { answers: rulingAnswers(d.comment).answers.length > 0, typed: d.vouched?.typed, from: d.readFrom, busy, check: () => refuseUnseenReopening(f, ref, d) }, () => reopenGateLocked(f, ref, d)), d.gate === "A");
}

/** What is missing, and what it would have proven: a reason given for one check says nothing about another with its id and file. */
const waivedGaps = (f: Factory, ref: PlayRef): string[] =>
  readJson(join(playDir(f, ref), "contract.json"), Contract).assertions.flatMap((a) => holdoutGoldGaps(clientDir(f, ref.client), [a]).map((gap) => `${gap} · ${oneLine(a.statement)}`));

/** What a person had already said at Gate A when the play went back to Plan by itself, for the new plan's approval. */
function keptChoices(f: Factory, state: PlayState, approval: Approval | null): NonNullable<PlayState["replanned"]>["kept"] {
  const acked = new Set(approval?.acknowledgedTodos);
  return {
    ...(approval?.waiveGold ? { waiveGold: approval.waiveGold } : {}),
    gaps: approval?.waiveGold ? waivedGaps(f, state) : [],
    todos: personTodos(f, state).filter((x) => acked.has(x.key)).map((x) => ({ key: x.key, what: x.what })),
    tables: approval?.tableConsent?.uses ?? [],
  };
}

/**
 * A person has decided on the play since Greenware sent it back by itself. No view explains that again, and nothing they
 * had said before it is kept any longer: they may have just taken it back, and gw can't tell which words do. What they
 * approved with is in the approval. It stays on record that the play went back by itself, so it doesn't a second time.
 */
const decidedSince = (state: PlayState): Pick<PlayState, "replanned"> => (state.replanned ? { replanned: { ...state.replanned, unseen: false, kept: { gaps: [], todos: [], tables: [] } } } : {});

/** The person's own earlier reason for having no gold data, while the new plan lacks nothing more than the old one did. */
export function keptWaiver(f: Factory, state: PlayState): string | undefined {
  const kept = state.replanned?.kept;
  return kept?.waiveGold && waivedGaps(f, state).every((g) => kept.gaps.includes(g)) ? kept.waiveGold : undefined;
}
/** The to-dos the person had already seen, where the new plan still asks for the same thing. */
export const keptTodos = (state: PlayState, pending: readonly PersonTodo[]): string[] => pending.filter((x) => state.replanned?.kept.todos.some((k) => k.key === x.key && k.what === x.what)).map((x) => x.key);
/** The table uses the person had allowed, where the new plan still asks for exactly that use. */
export const keptTables = (f: Factory, state: PlayState): string[] => (loadPrereqs(playDir(f, state))?.existingTables ?? []).filter((u) => state.replanned?.kept.tables.includes(u));

/**
 * Sends a play back to Plan without a person, because no Build can finish on the plan they approved (ORCHID-739).
 * Nothing goes on without them: Gate A is open again, and the new plan needs their approval like any other. What they
 * had said there is kept. Null when it already happened, or when Publish may have sent the workflow: a person decides.
 * The caller holds the play's lease.
 */
export function replanByItself(f: Factory, ref: PlayRef, why: string, errors: string[]): PlayState | null {
  const state = loadPlay(f, ref);
  if (state.replanned || state.deliverable !== "workflow" || state.stage !== "build" || state.goLive || publishSent(f, state)) return null;
  const prior = loadApproval(f, ref, "A");
  if (prior?.decision !== "approved") return null;
  const planFile = join(playDir(f, ref), "plan.md");
  const oldPlan = existsSync(planFile) ? readFileSync(planFile, "utf8") : "";
  const rows = (planRows(oldPlan) ?? []).map((r) => ({ name: r.name, type: r.type, goes: r.goes.map((g) => ({ to: g.to, on: g.on })), gets: r.gets ?? "" }));
  const replanned = { at: nowIso(), why, errors, unseen: true, kept: keptChoices(f, state, prior), ...(rows.length ? { rows } : {}) };
  const reopened = Approval.parse({ gate: "A", decision: "rejected", by: "greenware", at: replanned.at, comment: `Back to Plan by itself: ${why}`, waiveGold: prior.waiveGold, artifactHash: gateHash(f, ref, "A", true) });
  const gone = letReportGo(f, state, () => writeSignedRecord(f, approvalPath(f, ref, "A"), "approval", reopened as unknown as Record<string, unknown>));
  appendEvent(f, ref, "gate.reopened", { gate: "A", from: state.stage, comment: why, by: "greenware" }, "gate_a");
  // The failed Builds were of a plan that no Build could finish on, so the next one starts with all its tries.
  const attempts = state.attempts.filter((a) => (a.stage !== "plan" && a.stage !== "build") || a.outcome === "success");
  for (const name of [NEEDS_RULING, PLANNER_FILE]) rmSync(join(playDir(f, ref), name), { force: true });
  return setStatus(f, { ...state, stage: "plan", attempts, autoApprove: undefined, planAsks: undefined, replanned, gateFeedback: feedbackCheckpoint(state, reopened), testedDraft: undefined, ...gone }, "ready", `Back to Plan by itself: ${why}`);
}

const FunctionJournal = z.object({ receipt: z.unknown().optional(), requestId: z.string().optional(), refused: z.boolean().optional() });

/**
 * Whether Publish put this play's workflow live, or may have. `published`: it left a record, or the play got past it.
 * `maybe`: Clay was sent the conversion into a function. `unconfirmed`: one with no answer, so Build gets the group back
 * only once it is known that nothing was converted (leftByConversion). A workflow's publish is asked of Clay itself (leftByPublish).
 */
export function publishSent(f: Factory, state: PlayState): "published" | "maybe" | "unconfirmed" | null {
  if (state.stage === "document" || existsSync(join(playDir(f, state), "published.json"))) return "published";
  if (state.stage !== "publish") return null;
  const journal = join(f.root, ".greenware", "function-publish", state.client, `${state.id}.json`);
  if (buildsFunction(state.deliverable)) {
    if (!existsSync(journal)) return null;
    const sent = readJson(journal, FunctionJournal);
    if (sent.refused) return null; // Clay refused the conversion it had held, or a person denied it
    return sent.receipt || sent.requestId ? "maybe" : "unconfirmed";
  }
  return null;
}

/**
 * Before a person's reopening takes the draft from Publish, golive.md's tested values go back into it: Build, Verify and
 * the next plan get the draft that was tested, never one switched to live. The approval it was changed under still stands.
 * Returns what a person has to look at when Build's record of the draft can't be used: without it nobody can tell what
 * Publish had set, and only going back gets a new record.
 */
function restoreTested(f: Factory, state: PlayState): string | null {
  if (state.stage !== "publish" || state.deliverable !== "workflow") return null;
  const { snap, problem } = readSnapshot(f, state);
  if (!snap) {
    if (state.builtGone && state.builtGone === (state.builtDraft?.workflowId ?? state.builtGone)) return null; // that draft was deleted in Clay
    const edits = goLiveEdits(f, state);
    if (typeof edits !== "string" && !edits.length && currentApproval(f, state, "A")) return null; // nothing was to change at go-live
    return `Greenware couldn't check the draft for golive.md's go-live values: ${problem ?? "its snapshot.json is missing"}. They may still be in it, and then a test would run as if it were live. Look at the draft in Clay, and set back what is still at its go-live value`;
  }
  const stays = `${refString(state)} can't be reopened yet: golive.md's go-live values are still in the draft`;
  const approval = approvedAsBuilt(f, state);
  const edits = goLiveEdits(f, state);
  if (approval && typeof edits !== "string" && edits.length) {
    const why = revertGoLive(f, state, snap, approval.artifactHash, edits);
    if (why && isDeleted(f, state, snap.workflowId, "human") === true) return null; // no draft is left that could hold them
    if (why) throw new FactoryError(`${stays}, and putting the tested ones back failed (${why}). Nothing was changed on the play. Run this again, or first set them back in Clay yourself.`);
  }
  // Gate A approved golive.md. When it, or another file a gate covers, was changed or deleted since, it can't say what Publish edited.
  if (approval && currentApproval(f, state, "A")) return null;
  const left = untestedValues(f, state, snap);
  if (typeof left === "string" && isDeleted(f, state, snap.workflowId, "human") === true) return null;
  if (typeof left === "string") throw new FactoryError(`${refString(state)} can't be reopened yet: golive.md's go-live values may still be in the draft, and it couldn't be read (${left}). Nothing was changed on the play. Run this again.`);
  if (left.length) {
    throw new FactoryError(
      `${stays}, and golive.md or another file you approved has changed since, so Greenware can't tell which edits were its own. Nothing was changed on the play. Set these back in Clay, then run this again:\n${left.map((x) => `- ${x}`).join("\n")}\nOr put golive.md and the other approved files back as they were and run this again: Greenware then sets the values back itself.`,
    );
  }
  return null;
}

/** Who a voided approval names when no person took it back. */
export const ENGINE = "greenware";

/** Ends Gate B's approval without a person: Clay refused the draft it was for. */
export function voidGateB(f: Factory, play: PlayState, why: string): void {
  const voided = Approval.parse({ gate: "B", decision: "rejected", by: ENGINE, at: nowIso(), comment: why, artifactHash: gateHash(f, play, "B", true) });
  writeSignedRecord(f, approvalPath(f, play, "B"), "approval", voided as unknown as Record<string, unknown>);
}

/**
 * What stops a workflow past Gate A whose plan compares with a list (validate.ts), and the command that plans it
 * again: a gw before ORCHID-765 approved it, and nothing more is built, tested or published with it. Empty when there
 * is none, or when the publish was already sent, since that plan can't be reopened. `own`: with the values, for what
 * is shown and not saved.
 */
export function listedAfterGateA(f: Factory, play: PlayState, own = false): { errors: string[]; command: string; message: string } | null {
  if (play.deliverable !== "workflow" || !["build", "verify", "audit", "gate_b", "publish"].includes(play.stage) || publishSent(f, play)) return null;
  const errors = listedPlanErrors(playDir(f, play), own);
  if (!errors.length) return null;
  const command = `gw ${play.stage === "gate_b" ? `reject ${refString(play)} --gate B --to plan` : `reopen ${refString(play)} --gate A`} --comment '${ONE_VALUE}'`;
  return { errors, command, message: `${errors.join("; ")}. To plan it again: ${command}` };
}

const toChange = (asNew: string): string => asNew.replace("This play is finished; to change it, start a new one:", "To change it, start a new play:");

function reopenGateLocked(f: Factory, ref: PlayRef, d: ReopenDecision): void {
  rejectPlaceholder(d.comment, "--comment");
  rejectPlaceholderAnswers(d.comment);
  if (d.approve) refuseAdvice(d.comment, "--comment");
  checkAdvice(d.comment);
  refuseUnseenReopening(f, ref, d);
  if (d.approve && d.gate !== "A") throw new FactoryError("--approve applies to Gate A only; Gate B (publishing) always needs your explicit approval");
  let state = loadPlay(f, ref);
  assertNotRetired(state, "be reopened");
  if (state.deliverable !== "workflow" && d.approve) throw new FactoryError("Native deliverables need an explicit approval of the revised contract.");
  const goOn = goOnWords(d.vouched?.typed);
  const order = pipelineFor(state.deliverable).map((s) => s.id);
  const gateStage = d.gate === "A" ? "gate_a" : "gate_b";
  if (state.status === "gate" && state.stage === gateStage) {
    throw new FactoryError(
      `${ref.client}/${ref.id} is waiting at Gate ${d.gate}, so there is nothing to reopen. Rule on it there: gw approve ${ref.client}/${ref.id} --gate ${d.gate}${goOn} --comment "<rulings>", or gw reject ${ref.client}/${ref.id} --gate ${d.gate}${goOn} --comment "<rulings>"${d.gate === "A" ? " [--approve]" : ""}`,
    );
  }
  // A v0.9.0 contract (no pathNode) is stopped before any spend, but a play already at Gate B or ready to run can still be sent back to Spec.
  const legacy = d.gate === "A" && assertionsWithoutPathNode(f, state);
  const words = d.comment.trim() || undefined;
  const instead = () => changeCommand(f, state, words, { answers: rulingAnswers(d.comment).answers.length > 0, typed: d.vouched?.typed, from: d.readFrom });
  // Once Publish has turned the workflow on, the play is as finished as a done one: a new plan would only build a second workflow.
  const sent = state.status === "done" ? null : publishSent(f, state);
  const asNew = changeCommand(f, { ...state, status: "done" }, words, { typed: d.vouched?.typed });
  if (sent === "published") throw new FactoryError(`${ref.client}/${ref.id} is already published. ${asNew}`);
  // Ctrl-C leaves a play ready, whatever Clay didn't answer: it waits for the look in Clay as one that stopped does (refuseWhileOpen).
  state = blockedIfOpen(f, state);
  const requests: NonNullable<PlayState["publishSeen"]>["requests"] = {};
  // What Clay shows, not what the last stop said: the person may have denied a request or recorded an answer since.
  if (state.status !== "done" && state.stage === "publish" && buildsFunction(state.deliverable)) {
    const converted = leftByConversion(f, state) ?? (sent === "maybe" ? { what: "Clay was sent the conversion, and gw has no record that it went through", todo: `To have Clay checked: gw retry ${refString(ref)}` } : null);
    if (converted) throw new FactoryError(`${refString(ref)} may already be published: ${converted.what}. ${converted.todo}.${"again" in converted ? " Then run this again." : ` ${toChange(asNew)}`}`);
  }
  const left = state.status === "done" ? null : leftByPublish(f, state, requests);
  if (left) {
    const code = lookFirst(f, state)?.code; // a bare retry is refused until they say that they looked
    throw new FactoryError(
      `${ref.client}/${ref.id} may already be published: ${left.what}. ${left.todo ? `${left.todo}. Then run this again. ` : ""}${code ? `Once you have looked in Clay, gw retry ${refString(ref)} --looked ${code}` : `gw retry ${refString(ref)}`} checks Clay, and finishes the play when the approved version is live. ${toChange(asNew)}`,
    );
  }
  // A play an upgrade finds ready can need the gate before it runs again: Publish would only stop to say so. The lease
  // held here keeps a run from starting meanwhile, and one that was just started reads the play as this leaves it.
  const asked = state.status === "ready" && (d.gate === "B" ? state.stage === "publish" : !isGateApproved(f, ref, "A") || goLiveNeedsReplan(f, state) !== null || listedAfterGateA(f, state) !== null);
  if (!["blocked", "manual", "stopped"].includes(state.status) && !asked && !(legacy && (state.status === "gate" || state.status === "ready"))) {
    throw new FactoryError(`${ref.client}/${ref.id} is ${whereNow(state)}; reopen is for blocked, manual or stopped plays. ${instead()}`);
  }
  if (!order.includes(gateStage) || order.indexOf(state.stage) <= order.indexOf(gateStage)) {
    throw new FactoryError(`${ref.client}/${ref.id} hasn't passed Gate ${d.gate} yet: it's ${whereNow(state)}. ${instead()}`);
  }
  if (!d.comment.trim()) throw new FactoryError("Reopening a gate needs a comment: the rulings the planner must apply.");
  if (d.asIs && !d.approve) throw new FactoryError("--as-is goes with --approve here: a reopening without it takes your words as they are.");
  refuseAddresses(f, state, addressRule(f, state, d.gate === "A"), [d.comment], { nothing: `Gate ${d.gate} wasn't reopened`, again: sameCommand("reopen", ref, `${typedFlags(d.gate, d.vouched, [...(d.approve ? [["approve"] as const] : [])])}${d.asIs ? " --as-is" : ""}`), vouched: d.vouched });
  requireSubstance(d.comment, "A reopen comment");
  requireSpecific(d.comment, sayWhatIsWrong("reopen", ref, d.gate, d.vouched?.typed));
  // Build reads that file, so it would only stop there, with Gate B's approval gone for nothing.
  const setup = d.gate === "B" && state.deliverable === "workflow" ? setupProblem(f, ref) : null;
  if (setup) throw new FactoryError(`Nothing was changed: ${setup}. ${hasFactorySecret(f.root) ? "Undo the edit (restore what was changed), then run this again" : "Copy the original .greenware/secret in (see above), then run this again"}.`);
  refuseWhileOpen(f, state, d.looked);
  const priorGateAApproval = d.gate === "A" ? loadApproval(f, ref, "A") : null;
  if (d.approve) {
    if (!isGateApproved(f, ref, "A")) {
      throw new FactoryError("--approve can't apply: Gate A's approval no longer covers the current artifacts, so there is nothing for your ruling to authorize. Reopen without --approve and approve the replan at the gate.");
    }
  }
  const standing = d.approve ? standingApproval(f, state, d.comment, d.asIs, "reopen", d.vouched?.typed) : undefined;
  const artifacts = d.gate === "A" ? gateAArtifactProblem(f, ref, state) : null;
  // A refusal Publish couldn't act on yet goes along: Build gets Clay's reasons beside the person's words.
  const waits = state.refusalWaits;
  const refused = waits && shownSnapshot(f, state);
  let mayBeLive: string | null = null;
  let builtGone: string | undefined;
  const gone = letReportGo(f, state, () => {
    mayBeLive = restoreTested(f, state);
    builtGone = builtIsDeleted(f, state);
    if (!builtGone) return;
    mayBeLive = null; // no draft is left that could hold them
    // On record first: a run that is cut off from here on still ends with Build making a new one.
    savePlay(f, { ...loadPlay(f, ref), builtGone });
    rmSync(join(playDir(f, ref), "snapshot.json"), { force: true });
  });
  // The code covers those calls for good: Build doesn't ask about them again after the replan.
  const said = d.looked ? clearUntold(f, { ...state, failedChecks: gone.failedChecks }).said : state.said;
  const voided = Approval.parse({
    gate: d.gate,
    decision: "rejected",
    by: d.by ?? process.env.USER ?? "human",
    at: nowIso(),
    comment: `Reopened from ${state.stage}: ${d.comment.trim()}`,
    waiveGold: priorGateAApproval?.waiveGold,
    artifactHash: gateHash(f, ref, d.gate, true),
    sentBack: { approve: d.approve || undefined, asIs: d.asIs || undefined },
  });
  writeSignedRecord(f, approvalPath(f, ref, d.gate), "approval", voided as unknown as Record<string, unknown>);
  writeAtomic(join(playDir(f, ref), "feedback", `gate-${d.gate}-reopened-${Date.now()}.md`), `# Gate ${d.gate} reopened from ${state.stage}\n\n${feedbackText(d.comment)}\n${mayBeLive ? `\n## Before any test\n\n${mayBeLive}.\n` : ""}${plannersText(undefined, "", standing?.came)}`);
  appendEvent(f, ref, "gate.reopened", { gate: d.gate, from: state.stage, comment: d.comment, ...(mayBeLive ? { mayBeLive } : {}) }, gateStage);
  if (mayBeLive) (d.report ?? console.log)(`${mayBeLive}.`);
  // So does a contract Spec has to write again (gateAEnded).
  const back: StageId = legacy || (d.gate === "A" && state.deliverable === "workflow" && artifacts?.to === "spec") ? "spec" : (d.approve ? undefined : answersStage(state, d.gate, d.comment, null)) ?? revisionStage(state.deliverable, d.gate);
  // With --json, console.log is stderr, so stdout stays one JSON object.
  if (d.gate === "A" && ANSWER_STAGES.includes(back)) {
    const rulings = applyRulingAnswers(f, ref, d.comment, voided.by);
    reportRulings(rulings, d.report ?? console.log);
    if (rulings.length) d.answered?.(rulings);
  }
  const kept = state.attempts.filter((a) => a.stage !== back || a.outcome === "success");
  // Under the same plan, Gate B goes on saying which rulings nothing in the draft was changed for (currentRulings).
  const unsettled = d.gate === "B" ? state.fixed?.filter((x) => x.kept) : undefined;
  for (const name of [NEEDS_RULING, PLANNER_FILE]) rmSync(join(playDir(f, ref), name), { force: true });
  const reasons = refused ? savedReasons(waits, draftNames(refused)) : [];
  if (refused) clayList(f, state, "publish", "a person reopened a gate", reasons);
  const autoApprove = standing ? { gate: d.gate, by: voided.by, at: voided.at, ...standing, decided: decidedAsShown(f, state) } : undefined;
  setStatus(f, { ...state, ...decidedSince(state), ...startedAgain(state, "gw reopen"), said, builtGone: builtGone ?? state.builtGone, stage: back, attempts: kept, buildLoops: 0, autoApprove, refusalWaits: undefined, ...(state.stage === "publish" && state.deliverable === "workflow" ? { publishSeen: { live: null, requests, sent: earlierPublishes(f, state).count, ...(builtGone ? { gone: true as const } : {}) } } : {}), ...(refused ? { publishRefused: refusedDraft(refused, reasons, waits.same) } : {}), planAsks: undefined, gateFeedback: feedbackCheckpoint(state, voided, [], false), asked: askedWith(state, { gate: d.gate, did: "reopened", at: voided.at, text: d.comment }), goLive: undefined, testedDraft: undefined, ...gone, accepted: undefined, fixed: unsettled?.length ? unsettled : undefined }, "ready", `Gate ${d.gate} reopened from ${state.stage}: ${back === "spec" ? "rerunning Spec" : back === "research" ? "rerunning Research on your answers" : "replanning"} with feedback`);
}

/**
 * The workflow a play stopped at Publish was built as, when it has been deleted in Clay: its snapshot.json then describes
 * nothing Build could revise. Refuses when Clay doesn't say, before anything is written.
 */
const builtIsDeleted = (f: Factory, state: PlayState): string | undefined => {
  // Another play's snapshot in its place is what this reopening puts right (snapshotWayBack), so it doesn't stop it.
  const built = state.stage === "publish" ? readSnapshot(f, state).snap?.workflowId ?? (existsSync(join(playDir(f, state), "snapshot.json")) ? state.builtDraft?.workflowId : undefined) : undefined;
  const gone = built ? isDeleted(f, state, built, "human") : false;
  if (typeof gone === "object") throw new FactoryError(`${refString(state)} can't be reopened yet: Clay didn't say whether ${built} is still there (${gone.unread}). Nothing was changed on the play. Try again.`);
  return gone ? built : undefined;
};

/** The same for a play sent back at Gate B. Clay not answering is no reason to refuse that: Build then finds out itself. */
function deletedWhileWaiting(f: Factory, state: PlayState): string | undefined {
  const built = state.deliverable === "workflow" || buildsFunction(state.deliverable) ? readSnapshot(f, state).snap?.workflowId : undefined;
  return built && isDeleted(f, state, built, "human") === true ? built : undefined;
}

/** Thrown when what was typed as a correction confirms the reading ("yes", "looks right"): nothing was wrong, so nothing changed. */
export class ReadingConfirmed extends FactoryError {}

/**
 * The person corrects Decompose's reading of the idea (`gw answer <play> reading "…"`). The reading decides the
 * deliverable, the blueprint and the destinations, so Decompose runs again with the correction and everything
 * after it follows from the new reading. It works while Clarify waits on answers, or at Gate A (a rejection back
 * to Decompose, on every route); once Gate A is approved, `gw reopen` is the way back. A reply that confirms the
 * reading throws ReadingConfirmed, and one that doesn't say what is wrong is refused; neither writes anything. `from` is
 * the questions the person read: a correction that answers one ("Q1: …") is bound by the rule every answer is.
 */
export function correctReading(f: Factory, ref: PlayRef, correction: string, vouched?: Vouched, from?: ReadFrom): void {
  refuseInStage("Correcting the reading");
  refuseSecrets(correction, "This correction", vouched);
  refuseAdvice(correction, "This correction");
  const check = () => refuseUnseenAnswers(f, ref, correction, from, (words) => `gw answer ${refString(ref)} reading${goOnWords(vouched?.typed, words)} ${words}`);
  hidingAddresses(f, ref, [correction], () => withLeaseToChange(f, ref, correction.trim() || undefined, { typed: vouched?.typed, check }, () => {
    const play = loadPlay(f, ref);
    assertNotRetired(play, "take answers");
    check();
    const atClarify = play.stage === "clarify" && play.status === "waiting_human";
    const atGateA = play.stage === "gate_a" && play.status === "gate";
    if (!atClarify && !atGateA) {
      throw new FactoryError(
        `${refString(ref)} is ${play.stage} · ${play.status}; the reading can be corrected while Clarify waits for your answers or while the play waits at Gate A. ${changeCommand(f, play, correction.trim() || undefined, { typed: vouched?.typed })}`,
      );
    }
    if (!correction.trim()) throw new FactoryError("The correction is empty");
    refuseAddresses(f, play, addressRule(f, play), [correction], { nothing: "The correction wasn't recorded", again: sameCommand("answer", ref, ` reading${goOnWords(vouched?.typed, "<…>")}`, ' "<the same words>"'), vouched });
    rejectPlaceholder(correction, "The correction");
    rejectPlaceholderAnswers(correction);
    const kind = classifyReply(correction);
    if (kind === "confirm" || kind === "default") {
      throw new ReadingConfirmed(`The reading of ${refString(ref)} is confirmed: "${oneLine(correction)}" corrects nothing, so nothing changed and Decompose doesn't run again.`);
    }
    if (kind !== "change") {
      throw new FactoryError(`"${oneLine(correction)}" doesn't say what was read wrong, so nothing changed. ${WHAT_IS_WRONG} Say it in the same command: gw answer ${refString(ref)} reading "<what it should be>"`);
    }
    const text = correction.trim();
    // Binding like every answer in questions.json: Research, Spec and Plan obey it.
    addReadingQuestion(f, ref, text);
    if (atGateA) {
      decideGateLocked(f, ref, { gate: "A", decision: "rejected", to: "decompose", comment: `Reading correction: ${text}`, readFrom: { print: questionsPrint(loadQuestions(f, ref)), named: true }, vouched });
      return;
    }
    const dir = playDir(f, ref);
    writeAtomic(join(dir, "feedback", `gate-reading-${Date.now()}.md`), `# Correction of Decompose's reading\n\nThe person says the idea was read wrong. Decide the deliverable kind, the blueprint, the trigger and the destinations from this, not from the earlier reading.\n\n${text}\n`);
    clearRounds(dir);
    questionsMayChange(f, ref);
    appendEvent(f, ref, "note", { readingCorrected: text }, "clarify");
    setStatus(f, { ...play, stage: "decompose", clarifyRounds: 0, attempts: play.attempts.filter((a) => a.outcome !== "needs_clarification") }, "ready", "Re-reading your idea with your correction");
  }));
}

/** The keys acknowledged, less those an older Greenware asked for that are now due before go-live: naming one is harmless. */
function ackedNow(f: Factory, ref: PlayRef, acked: string[]): string[] {
  const later = new Set(personTodos(f, ref).filter((x) => x.readAsLaunch).map((x) => x.key));
  return acked.filter((x) => !later.has(x.trim()));
}

/** Gate B: the open to-dos the person publishes without, by key. A value the workflow needs isn't one of them, and neither is a key the plan doesn't have. */
function publishWithout(f: Factory, ref: PlayRef, acked: string[]): string[] {
  const named = [...new Set(acked.map((x) => x.trim()))];
  const all = personTodos(f, ref);
  const unknown = named.filter((k) => !all.some((x) => x.key === k));
  if (unknown.length) throw new FactoryError(`--ack-todo names ${unknown.join(", ")}, which ${unknown.length === 1 ? "isn't a to-do" : "aren't to-dos"} of this play${all.length ? ` (its to-dos: ${all.map((x) => x.key).join(", ")})` : " (it has none)"}.`);
  const open = owedTodos(f, ref);
  return named.filter((k) => open.some((x) => x.key === k && !x.needsValue));
}

/** The keys the person acknowledged at Gate A: each must be a pending to-do Build needs. A typo, or a to-do that isn't Build's, would otherwise read as consent nobody gave. */
function acknowledgeBuildTodos(pending: PersonTodo[], acked: string[]): string[] {
  const named = [...new Set(acked.map((x) => x.trim()))];
  const extra = named.filter((k) => !pending.some((x) => x.key === k));
  if (extra.length) {
    throw new FactoryError(`--ack-todo names ${extra.join(", ")}, which ${extra.length === 1 ? "isn't a pending to-do" : "aren't pending to-dos"} Build needs${pending.length ? ` (those are: ${pending.map((x) => x.key).join(", ")})` : " (this plan has none)"}.`);
  }
  return named;
}

/**
 * Why a standing --approve can never apply to this play, or null. A standing approval authorizes a Plan limit change
 * and nothing else: it can't waive gold data, a field budget or existing-table consent, or answer a pending ruling.
 * `answersRulings`: the ruling being given replaces needs-ruling.md, so that file isn't a blocker yet.
 */
function autoApproveBlocker(f: Factory, ref: PlayRef, answersRulings: boolean): string | null {
  const pending = pendingRulings(f, ref);
  const open = { needsRuling: answersRulings ? null : pending.needsRuling, blocked: pending.blocked, unreadable: pending.unreadable };
  if (hasPendingRulings(open)) return `Gate A still has decisions only you can make: ${describePending(open)}`;
  if (!answersRulings) {
    const empty = emptyCuts(loadCutCounts(playDir(f, ref)));
    if (empty.length) return `${empty.map((c) => c.name).join(", ")} ${empty.length === 1 ? "matches" : "match"} no records, which only you can approve`;
  }
  // Gate A only shows these, so a plan nobody sees can't rest on them.
  const risks = answersRulings ? [] : planRisks(playDir(f, ref));
  if (risks.length) return `the plan names ${risks.length === 1 ? "a risk" : "risks"} you haven't seen: ${risks.join("; ")}`;
  const out = answersRulings ? [] : notInPlan(agreedSays(agreedAtGate(playDir(f, ref), loadPlay(f, ref).idea)));
  if (out.length) return `not everything you asked for or agreed to has a place in the plan, and you haven't seen this: ${out.join("; ")}`;
  const settled = answersRulings ? [] : settledInClarify(playDir(f, ref), loadPlay(f, ref).deliverable);
  if (settled.length) return `the plan says you already settled ${settled.map((d) => `"${d.question}"`).join(", ")} in Clarify, which only you can check`;
  const gaps = missingGold(f, ref);
  if (gaps.length) return `gold data is missing (${gaps.join("; ")}), which only your own approval of that plan goes ahead without`;
  const prereqs = loadPrereqs(playDir(f, ref));
  if (prereqs?.fieldBudgetRequest) return "prereqs.json asks for a field budget waiver, which needs your explicit approval";
  if (prereqs?.fieldMapRequest?.length) return "prereqs.json asks for a field-map exception, which needs your explicit approval";
  if (prereqs?.existingTables.length) return "prereqs.json uses existing tables, which need your explicit --allow-table consent";
  const state = loadPlay(f, ref);
  const lists = state.deliverable === "workflow" ? planLists(f, state).undecided.map((x) => x.list) : [];
  if (lists.length) return `the plan has no step for the saved opt-out list${lists.length === 1 ? "" : "s"} ${lists.join(", ")}, and only you can decide that ${lists.length === 1 ? "it doesn't" : "they don't"} apply`;
  // Approving a plan with signals has the engine create them in Clay: only the person's own approval of that plan does.
  if (prereqs?.signals.length) return `prereqs.json has the engine create ${prereqs.signals.length === 1 ? "a signal" : `${prereqs.signals.length} signals`} (${prereqs.signals.map((s) => s.key).join(", ")}), paused, which needs your explicit approval`;
  const todos = pendingBuildTodos(f, ref);
  if (todos.length) return `Build needs ${todos.length === 1 ? "a to-do" : "to-dos"} only you can do (${todos.map((x) => x.key).join(", ")}), which need your explicit --ack-todo`;
  return null;
}

/**
 * What a `--approve` ruling authorizes, or a refusal now instead of consuming it silently at Gate A. It approves a plan
 * nobody has seen yet, so a line it doesn't cover ("But wait, …") is refused; with `--as-is` that line is left out of it.
 */
function standingApproval(f: Factory, state: PlayState, typed: string, asIs: GateDecision["asIs"], command: "reject" | "reopen", flags: readonly TypedFlag[] = []): { comment: string; expected: ReturnType<typeof expectedReplan>; came: string[] } {
  const ruling = linesOf(typed).join("\n");
  const why = hasPlanLimit(ruling)
    ? autoApproveBlocker(f, state, true)
    : "only a ruling with a line like `Plan limit: cap 25 -> 10` can be approved unseen; a prose ruling asks for a change, so you need to review the replan";
  if (why) throw new FactoryError(`--approve can't apply: ${why}. Rule without --approve and approve the replan at the gate.`);
  // The directive is checked as typed first: a malformed one is an error of its own.
  const expected = expectedReplan(playDir(f, state), gateArtifacts("workflow", "A", !!state.workbook), ruling);
  const lines = ruling.split("\n");
  const limit = lines.filter(hasPlanLimit).join("\n");
  // An answer to what the planner asked may come along: the replan reads it from feedback/.
  const pending = pendingRulings(f, state);
  const open = openDecisions(f, state, pending);
  const sorted = sortWords(state, lines.filter((l) => !hasPlanLimit(l)).join("\n"), pending, open, asIs);
  const { rulings, refused } = sorted;
  // Shown back at the gate before they count, and nobody would see them here: `--as-is` doesn't change that for an option whose text gw doubts.
  // Nor for a yes to all that could mean the opposite.
  const either = sorted.eitherWay !== undefined ? [sorted.eitherWay] : [];
  const unseen = [...either, ...sorted.confirm.map((c) => c.line).filter((l) => !either.length || !/ as recommended$/.test(l)), ...open.filter((d) => !either.length && sorted.picked.get(d.name)?.doubted).map((d) => `${d.name}: ${sorted.answers.get(d.name)}`)].map((x) => `"${x}"`);
  if (unseen.length) {
    throw new FactoryError(`--approve can't apply: ${unseen.join(" and ")} would be shown back to you at the gate before ${unseen.length === 1 ? "it counts" : "they count"}, and this approves a plan you don't see. Write \`${either.length ? "all " : ""}as recommended\` ${either.length ? "if" : "where"} you mean that and the recommendation doesn't read as a no or a wait, or rule without --approve and approve the replan at the gate.`);
  }
  const twice = sorted.unsettled.find((u) => u.answers);
  if (twice) throw new FactoryError(`--approve can't apply: ${twice.answers!.map((a) => `"${a}"`).join(" and ")} are different answers to ${twice.name}. Give one.`);
  if (refused.length) {
    const send = (words: string, unseen = "") => `gw ${command} ${refString(state)} --gate A${flagWords(keptFlags(flags.filter(([flag]) => !["gate", "comment", "approve", "as-is"].includes(flag)), words))}${unseen} --comment ${quoteArg(asTyped(words))}`;
    throw new WordsRefused(
      `Nothing was approved or sent back: --approve covers the Plan limit line only, and "${refused.join("; ")}" isn't part of it.`,
      `To pre-approve the limit alone: ${send([limit, ...rulings].join("\n"), " --approve")}. To send everything back and review the replan yourself: ${send(ruling)}. To keep --approve with those words on record, changing nothing: add --as-is to the command you ran.`,
      ruling,
      true,
    );
  }
  // A replan that drops a question nobody answered would approve itself. A reopened play's were answered when it was approved.
  const before = command === "reopen" ? readAgain(f, state)?.answers : undefined;
  const left = unanswered(open, sorted).filter((d) => isNumberName(d.name) && !before?.has(d.name));
  // Only the limit may change unseen, so nothing would hold the replan to any other answer: that one needs a review.
  const other = open.filter((d) => d.options && sorted.answers.has(d.name) && !sorted.picked.get(d.name)?.recommended && !(d.planners && isYes(bare(sorted.answers.get(d.name)!))));
  if (other.length) {
    throw new FactoryError(`--approve can't apply: it covers the Plan limit line and the plan as it is recommended, and your answer to ${other.map((d) => d.name).join(" and ")} is another one. Rule without --approve and approve the replan at the gate.`);
  }
  if (left.length) {
    throw new FactoryError(`--approve can't apply: Gate A still has decisions only you can make, and a replan could drop them: ${left.map(decisionLine).join("; ")}. Answer ${left.length === 1 ? "it" : "each"} in the same command (${left[0]!.name}: <your ruling>), or rule without --approve and approve the replan at the gate.`);
  }
  return { comment: limit, expected, came: meaningOf({ ...sorted, open }) };
}

/** The client's decisions the person who gives a standing approval was shown: in the last review of Gate A, or, where nobody opened one, those the play's files were written by. */
const decidedAsShown = (f: Factory, state: PlayState): Record<string, string> => previews(f, state, "A")[0]?.decided ?? state.decidedThen?.spec ?? state.decidedThen?.plan ?? decidedNow(f, state.client);

/**
 * At Gate A, apply a pending `gw reopen --approve`: approve on the person's behalf (attributed to them,
 * citing their ruling) only if the scoped approval and all normal approval conditions still hold. A standing
 * approval is consumed only with its reason in the gate status; Clay being unavailable leaves it standing, and
 * `gw run` tries it again.
 */
export function applyAutoApprove(f: Factory, ref: PlayRef): boolean {
  const play = loadPlay(f, ref);
  const auto = play.autoApprove;
  if (!auto || auto.gate !== "A" || play.stage !== "gate_a" || play.status !== "gate") return false;
  const decline = (why: string) => {
    const current = loadPlay(f, ref);
    setStatus(f, savePlay(f, { ...current, autoApprove: undefined }), "gate", `${current.statusMessage ?? "Gate A: review the plan"} · your --approve did not apply: ${why}`);
    return false;
  };
  const blocker = autoApproveBlocker(f, ref, false);
  if (blocker) return decline(blocker);
  // One recorded by an older gw can carry words it never covered.
  const rest = linesOf(auto.comment).filter((l) => !hasPlanLimit(l));
  if (rest.length) return decline(`it also says "${rest.join("; ")}", which only you can decide`);
  // Nobody sees this plan, so nobody would be told of a decision that came after the review they ruled on, or after the plan.
  const news = [...new Set([...(auto.decided ? decidedKeys(auto.decided, decidedNow(f, ref.client)) : []), ...decidedSincePlan(f, play, "A").decisions.filter((x) => !auto.decided || !x.contractOnly).map((x) => x.key)])].filter((k) => k !== HOLDOUTS_KEY);
  if (news.length) return decline(`the client's ${news.length === 1 ? "decision" : "decisions"} ${news.join(", ")} came after the review you ruled on, and only your own approval covers ${news.length === 1 ? "it" : "them"}`);
  const issue = replanIssue(playDir(f, ref), gateArtifacts("workflow", "A", !!play.workbook), auto.expected, auto.comment);
  if (issue) return decline(issue);
  try {
    decideGate(f, ref, { gate: "A", decision: "approved", by: auto.by, comment: `Approved by ruling (--approve, ${auto.at}): ${auto.comment}`, byRuling: true });
  } catch (e) {
    if (e instanceof ClayUnavailableError) {
      const current = loadPlay(f, ref);
      setStatus(f, current, "gate", `${current.statusMessage ?? "Gate A: review the plan"} · Clay was unavailable while applying your --approve (${e.message}); it is still standing, and gw run ${refString(ref)} tries it again`);
      return false;
    }
    if (e instanceof FactoryError) return decline(reasonOnRecord(e.message));
    throw e;
  }
  return true;
}
