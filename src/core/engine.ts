import { refuseAdvice } from "./advice.ts";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import knownClay from "../clay/commands.json" with { type: "json" };
import { clayBinEnv } from "../clay/bin.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { answerOf, clayPinProblem, clayx, ClayUnavailableError, throwIfClayUnavailable } from "../clay/clayx.ts";
import { createRunner } from "../runner/index.ts";
import { harnessProblem, sweepHarnessFiles } from "../runner/harness.ts";
import { renderStagePrompt } from "../runner/prompt.ts";
import { agentSettings, stageAgent } from "./agents.ts";
import { snapshotVersion } from "./blueprints.ts";
import { prepareStageContext } from "./context.ts";
import { decidedAtStart } from "./decided.ts";
import { ensureWorkspaceFacts } from "./workspace.ts";
import type { Runner, StageContext, StageRunResult } from "../runner/types.ts";
import { clientDir, ensureShim, type Factory, FactoryError, loadClient } from "./factory.ts";
export { ensureShim } from "./factory.ts";
import { moveAside, nowIso, readable, readJson, sha256, writeJson } from "./fsutil.ts";
import { assertionsWithoutPathNode, goLiveNeedsReplan, legacyContractMessage } from "./upgrade.ts";
import { SLACK_ENV } from "./notice-channels.ts";
import { buildsFunction, nextStage, pipelineFor, stageDef } from "./pipeline.ts";
import { isHeld, movingFrom, refuseWhileMoving, stoppedWhileHeld, unfinishedMove } from "./hold.ts";
import { workbookProblem } from "./workbook.ts";
import { appendEvent, assertNotRetired, createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, recordCreated, refString, savePlay, setStatus } from "./play.ts";
import { assumedAnswers, carryAnswersForward, changeCommand, changedPersonAnswers, clearRounds, lastRound, loadQuestions, newPersonAnswers, openQuestions, questionsMayChange, questionsWaiting, restoreFollowUpRound, startFollowUpRound, syncQuestionsMd, refuseInStage } from "./questions.ts";
import { standingErrors } from "./standing-answers.ts";
import { z } from "zod";
import { BuildRecord, BlockedReport, Breakdown, type Outcome, type PlayEvent, type PlayState, QuestionsFile, type Ruling, SearchContract, SearchSize, SegmentContract, SegmentCount, type StageAttempt, type StageId, type Unruled, Verification } from "./schemas.ts";
import { stampBriefs } from "./briefs.ts";
import { planListErrors } from "./saved-lists.ts";
import { nobodySends } from "./send-to.ts";
import { listProblems, planListsMissing, refreshListCode } from "./suppression.ts";
import { audienceResolutionInputs, markedPlanErrors, validateStage } from "./validate.ts";
import { audienceMapNote, audienceMapWarnings, recheckAudienceMap } from "./audience-map.ts";
import { lostRecipes } from "./audience-recipes.ts";
import { AUDIENCES_FILE, completeAudienceResolution, TARGETS_FILE, takeBackAudienceResolution, validateAudienceResolution, wholeTargets } from "./audience-resolution.ts";
import {
  acquireLease,
  attemptChild,
  bootId,
  breakLease,
  HEARTBEAT_MS,
  heldLease,
  hostName,
  inspectRun,
  KILL_GRACE_MS,
  killGroupSync,
  leaseDoubt,
  type Lease,
  type LeaseInfo,
  newRunId,
  openAttempt,
  PlayBusyError,
  onThisHost,
  procStartTime,
  readLease,
  type RunInspection,
  sameProcess,
  signalGroup,
  waitForExitSync,
  withPlayLease,
} from "./lease.ts";
export { inspectRun, PlayBusyError } from "./lease.ts";
import { applyVerification, auditBlockers, auditFixLine, buildFixableFindings, clayDraftErrors, draftErrorsBeforeVerify, fieldMapErrors, fixableFindings, gateCreditWarning, noteCreditFindings, type HumanFinding, humanFindings, noBuildLoopLeft, postBuildChecks, pendingFunction, postFunctionVerifyChecks, readAudit, runPublish, snapshotOf, draftHalfChanged, draftMayStand, keepDraftProblem, onlyUnchanged, recordAsked, recordBuildStart } from "./checks.ts";
import { readSnapshot, shownSnapshot, snapshotMismatch } from "./snapshot.ts";
import { keptDraftShort, startOwed } from "./kept-draft.ts";
import { blockedRequirements, keysLeftBlockedWithoutRuling, loadRequirements, renderRequirementsFiles, requirementsSummary } from "./requirements.ts";
import { personsWords } from "./open-decisions.ts";
import { previewAudienceChanges } from "./gate-asks.ts";
import { agreedErrors, statesAgreed } from "./agreed.ts";
import { keepAccepted, keptAfter, keptBefore } from "./kept.ts";
import { riskErrors } from "./plan-risks.ts";
import { readyFlag } from "./ready-reason.ts";
import { putBackApproved } from "./approved-files.ts";
import { acceptanceIds, earlierFailures, isGateApproved, letReportGo, applyAutoApprove, pendingRulings, keptWaiver, missingGold, gateBCoverage, gateBStandards, gateApprovalProblem, listedAfterGateA, notCheckedLine, loadApproval, ENGINE, replanByItself, voidGateB } from "./gates.ts";
import { clayList, LOOP_FROM, writeList } from "./fix-list.ts";
import { capReasons, changedSinceRefused, type DraftRefusal, earlierPublishes, GO_LIVE_REFUSED, refusedDraft, reopenForDraft, SAME_REFUSAL, savedReasons } from "./publish-refusal.ts";
import { earlierPublish, personSaidGo, saysGo } from "./earlier-publish.ts";
import { leftByPublish, liveAfterRefusal, liveAtGateB, liveWaysOn } from "./live-version.ts";
import { stillOpen } from "./still-open.ts";
import { deletedOnceLive, isDeleted, withWayOn } from "./way-on.ts";
import { overlapNote, publishInTurn } from "./overlap.ts";
import { asksAgain, answered as clarifyAnswered, countAtGateB, endUnapplied, pickUp, voidApproval, wordsOf } from "./pick-up.ts";
import { decidedSinceApproval } from "./shown.ts";
import { writeAtomic } from "./fsutil.ts";
import { SOME_ERROR } from "./error-kind.ts";
import { clayWordsAt, hideAddressesIn } from "./private-errors.ts";
import { engineSkew, staleEngineMessage } from "./engine-version.ts";
import { VERSION } from "../version.ts";
import { SHARED_ARTIFACTS, type SharedArtifact, sharedArtifactStamps, stageArtifactErrors } from "./artifacts.ts";
import { rawIdErrors, sentBackForIds } from "./raw-ids.ts";
import { requireSubstance } from "./reasons.ts";
import { refuseSecrets, shownBack, type Vouched } from "./secrets.ts";
import { goOnWords } from "./typed-flags.ts";
import { addressRule, hidingAddresses, sameCommand, refuseAddresses } from "./kept-addresses.ts";
import { hasFactorySecret, secretHelp, signRecord, verifyRecord } from "./integrity.ts";
import { checkOwedTodos, owedSummary, owedTodos, readDraftValues, refreshOwedDocs } from "./owed.ts";
import { loadPrereqs, pendingBuildTodos, personTodos, playSettings, publishStop } from "./setup.ts";
import { blockedBuildStop, buildStopBeforeAgent, failedRulings, readAsLaunch, reopenedIds, reopenedLine, ruledBefore, settledIds, settledItems, settledPrompt, todoCannotStop, todoNamedIn, underRuling, untrueReasons } from "./blocked-build.ts";
import { NEEDS_RULING_SAYS, REVIEW_SAYS } from "./reps-question.ts";
import { asidePrompt, decisionErrors, decisionsFile, gateDecisions, PLANNER_FILE, plannerWrote, putAside, putBackDecisions, renderDecisions } from "./gate-decisions.ts";
import { beforeRun } from "./kept-out.ts";
import { askForReps, keepRepsOut, leadPlan, repsMissing, repsPlanErrorsNow, repsPrompt, repsUnread, takeOffNeeded } from "./play-reps.ts";
import { loginLinkErrors } from "./login-links.ts";
import { openPlanErrors, SETTINGS_FILE, SETTINGS_NODE, settingsCode, settingsGraphErrors, settingsOutputs } from "./open-settings.ts";
import { plannedUnder, planNeverLive, unsaid } from "./gate-replan.ts";
import { oldRowsPrompt, settleOldRows } from "./old-rows.ts";
import { closePersonRows, notePersonRows } from "./person-rows.ts";
import { guardPersonRows, inventedRows, personRowFiles, rememberedInvented, rememberInvented, testCaseErrors, type TestRowFile, writeTestRows } from "./test-rows.ts";
import { createApprovedSignals, keptSignalsPrompt, SIGNAL_STOP, signalNow } from "./engine-signals.ts";
import { gateBLiveNote } from "./live-workflows.ts";
import { auditAgain, auditedHashes, auditProblem, auditReads, buildFileGone, buildFileStop, changedDuringAudit, filesSaid } from "./audited.ts";
import { confirmGuide, datasetRows, needsSignalEvents, reportHash, verifyRows, verifySources, verifyRunEvidence } from "./verify-evidence.ts";
import { noteDraftSteps } from "./gate-steps.ts";
import { addMadeEvents, MADE_EVENTS_STOP, madeEventsPrompt, madeEventsText, noteEvidence, noteMadeInOps } from "./made-events.ts";
import { checkDeclarations, openDeclarations } from "./declarations.ts";
import { draftFacts } from "./draft-reach.ts";
import { listensToSignal, loadMadeEvents, neverLiveErrors, newPlanCommand, ungatedWrites } from "./made-guard.ts";
import { goLiveEdits, goLiveReplanMessage } from "./golive.ts";
import { gateBAudienceNote, recordDocumentAudiences } from "./live-audience.ts";
import { checkSegmentCount } from "./segments.ts";
import { attemptEnded, startedAgain } from "./same-stop.ts";
import { confirmedLines, noteConfirmed, planHash } from "./confirmed.ts";
import { untestedBecause } from "./untested.ts";
import { failedPrompt, failedSoFar } from "./failed-checks.ts";
import { endSample, samplePrompt, startSample, stillProven } from "./test-sample.ts";
import { cutLine, previewCuts, utc } from "./cuts.ts";
import { andList } from "./icp-rule.ts";
import { sizeSearch } from "./searches.ts";
import { settleSaid } from "./said-done.ts";
import { afterDeath, blockedIfOpen, clayTrouble, clearUntold, type Clock, goOnAfterLogin, lookFirst, loginWait, passingOf, refuseWhileOpen, settled, stoppedToLook, systemClock, tryNow, unknownWrite, pendingWait, waitOrStop, workBegan } from "./wait-out.ts";
import { markLedger } from "./ledger-mark.ts";
import { clayPassing, type Passing } from "./passing.ts";
import { awaitingRuling, carryRulings, confirmFixes, currentRulings, withKept, withRulings } from "./rulings.ts";

export function stageEnv(f: Factory, play: PlayState): Record<string, string> {
  const bin = ensureShim(f);
  const attempt = openAttempt(play);
  return {
    GW_HOME: f.root,
    // A GW_CLIENT exported in the person's shell would otherwise reach the agent and make `gw clay` refuse a play of any other client.
    GW_CLIENT: play.client,
    GW_PLAY: refString(play),
    GW_STAGE: play.stage,
    GW_STAGE_PROOF: attempt?.runId ? signRecord(f.root, { play: refString(play), stage: play.stage, runId: attempt.runId, attempt: attempt.attempt }).mac : "",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    [SLACK_ENV]: "", // whoever has it can post there: no agent gets it
    ...clayBinEnv(),
  };
}

/**
 * A stage blocked because Clay was unreachable while the engine checked the agent's artifacts keeps its output.
 * This marker lets `gw retry` re-run only the checks (same start time, so the Build read-back and the Verify
 * receipts still cover the original attempt) instead of paying for the agent again. It only counts while the
 * play still has exactly the attempts it had when the stage blocked.
 */
const RECHECK_FILE = ".clay-recheck.json";
const Recheck = z.object({ stage: z.string(), startedAt: z.string(), kept: z.number().int(), /** A person said that the draft Build left unchanged stands. */ stands: z.boolean().optional() });

function leaveRecheck(f: Factory, play: PlayRef, marker: z.infer<typeof Recheck>): void {
  writeJson(join(playDir(f, play), RECHECK_FILE), signRecord(f.root, marker));
}

/** The play goes on with the checks of the draft Build already made, after a wait or a retry: no agent runs, so nothing new is built in. */
export const checksOnlyNext = (f: Factory, play: PlayState): boolean => play.stage === "build" && existsSync(join(playDir(f, play), RECHECK_FILE));

/**
 * The marker lives in the play folder, which stage agents write, and it skips an agent: the engine signs it, and
 * an unsigned or unreadable one is no marker (the stage runs its agent as usual).
 */
function takeRecheck(f: Factory, play: PlayState): { startedAt: string; stands: boolean } | undefined {
  const path = join(playDir(f, play), RECHECK_FILE);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  rmSync(path, { force: true });
  if (!hasFactorySecret(f.root)) throw new FactoryError(`can't verify ${RECHECK_FILE}: ${secretHelp(f.root)}`);
  const signed = !!raw && typeof raw === "object" && verifyRecord(f.root, raw as Record<string, unknown>);
  const marker = Recheck.safeParse(raw);
  if (!signed || !marker.success || marker.data.stage !== play.stage || marker.data.kept !== play.attempts.length) return undefined;
  return { startedAt: marker.data.startedAt, stands: marker.data.stands === true };
}

/**
 * Stages whose artifacts a person's correction rewrites (a rejection or reading correction sends the play back to
 * one): a rerun that leaves an output as it found it has redone nothing, and the validators alone would pass the old file.
 */
const REWRITE_STAGES: StageId[] = ["decompose", "research", "spec", "plan"];
const STAMP = new Date(1000);

/**
 * At the start of an attempt, remember each existing output of the stage and backdate its mtime, so that any later
 * write, even of identical bytes, is visible. Returns the files' content hashes.
 */
function stampOutputs(dir: string, names: string[]): Map<string, string> {
  const stamped = new Map<string, string>();
  for (const name of names) {
    const path = join(dir, name);
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    stamped.set(name, sha256([readFileSync(path, "utf8")]));
    utimesSync(path, STAMP, STAMP);
  }
  return stamped;
}

/** Takes `retestOnly` out of the build.json an earlier visit left: Build says it again when it holds for this one. */
function dropRetestOnly(dir: string): void {
  const path = join(dir, "build.json");
  const text = readable(path);
  if (text === null) return;
  try {
    const { retestOnly, ...build } = JSON.parse(text) as Record<string, unknown>;
    if (retestOnly !== undefined) writeJson(path, build);
  } catch {
    /* not JSON: Build writes it anew, and validation reads that */
  }
}

/** The stamped outputs the attempt did not write. A missing file is left to the validators. */
function unrewrittenOutputs(dir: string, stamped: Map<string, string>): string[] {
  const explained = unchangedReasons(dir);
  return [...stamped].filter(([name, hash]) => {
    if (explained.has(name)) return false;
    const path = join(dir, name);
    return existsSync(path) && statSync(path).mtimeMs === STAMP.getTime() && sha256([readFileSync(path, "utf8")]) === hash;
  }).map(([name]) => name);
}

/** A stage may leave a stamped output as-is only with a reason that names a file fact and says why in words. */
const UNCHANGED_REASON_MIN = 40;
/** A path or output name: a token with an artifact extension, so prose like "e.g." is not taken for a file. */
const FILE_FACT = /[\w./-]+\.(?:md|json|jsonl|mmd|csv|txt|ya?ml|log|html)\b/i;

function unchangedReasonIsSpecific(reason: string): boolean {
  return reason.length >= UNCHANGED_REASON_MIN && FILE_FACT.test(reason);
}

function unchangedReasons(dir: string): Set<string> {
  const path = join(dir, "unchanged.md");
  if (!existsSync(path)) return new Set();
  const reasons = new Set<string>();
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*-\s+([^:]+):\s*(.*?)\s*$/.exec(line);
    if (match?.[2] && unchangedReasonIsSpecific(match[2])) reasons.add(match[1]!.trim());
  }
  return reasons;
}

/** Feedback-driven rewrites apply only to outputs the person's current gate feedback names. */
function feedbackOutputNames(f: Factory, play: PlayState, outputs: string[]): Set<string> {
  const feedback = play.gateFeedback;
  if (!feedback) return new Set(outputs);
  const dir = join(playDir(f, play), "feedback");
  if (!existsSync(dir)) return new Set();
  const since = Date.parse(feedback.at);
  let text = "";
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("gate-") || !name.endsWith(".md")) continue;
    const path = join(dir, name);
    const writtenAt = /-(\d{13})\.md$/.exec(name)?.[1];
    if (!statSync(path).isFile() || !Number.isFinite(since) || !writtenAt || Number(writtenAt) < since) continue;
    text += `\n${personsWords(name, readFileSync(path, "utf8"))}`;
  }
  const named = new Set(outputs.filter((name) => text.includes(name)));
  if (named.size) return named;
  // A comment that names no file at all ("fix the plan") is still a person asking for a change: stamp every output
  // rather than none, so an unchanged stage cannot pass and return to the gate unaddressed. A comment that names
  // another file (golive.md, say) leaves this stage's outputs alone.
  return FILE_FACT.test(text) ? new Set() : new Set(outputs);
}

/** What a person says that a stage must then apply; `retryFrom` is the note `gw retry --from` leaves. */
const isPersonEvent = (e: PlayEvent) => ["gate.decided", "gate.reopened", "question.answered"].includes(e.type) || (e.type === "note" && e.data.retryFrom !== undefined);

/**
 * Whether this attempt carries on where an earlier one of the same visit stopped: the last thing on record is that this
 * stage failed, was blocked or was interrupted, and no person has decided, answered or restarted anything since. Read
 * from the event log, because `gw retry` drops failed attempts from the state (ORCHID-731). Anything else that brings a
 * play back to a stage (a rejection, a changed answer, a reading correction, `--from`) starts a new visit, whose outputs
 * must be written again. So does a stage whose last run succeeded: an older gw left no `retryFrom` when it went back.
 */
function continuesVisit(events: PlayEvent[], stage: StageId): boolean {
  const last = events.filter((e) => e.type === "stage.ended" || isPersonEvent(e)).at(-1);
  return last?.type === "stage.ended" && last.stage === stage && last.data.outcome !== "success" && last.data.outcome !== "needs_clarification";
}

/**
 * The outputs this attempt must write again. A new visit owes every one the person's feedback names, or all of them when
 * it names none, or when they changed an answer or ran `gw retry --from` since: either can touch any file. A later
 * attempt of the same visit owes only those no attempt has written since: they still carry the date stampOutputs gave
 * them, however many retries ago.
 */
function outputsToRewrite(f: Factory, play: PlayState, outputs: string[]): string[] {
  const events = readEvents(f, play);
  const decided = play.gateFeedback ? Date.parse(play.gateFeedback.at) : Number.NaN;
  const since = events.some((e) => isPersonEvent(e) && (e.data.replaced !== undefined || e.data.retryFrom !== undefined) && Date.parse(e.ts) > decided);
  const names = play.gateFeedback && !since ? [...feedbackOutputNames(f, play, outputs)] : outputs;
  if (!continuesVisit(events, play.stage)) return names;
  const dir = playDir(f, play);
  const explained = unchangedReasons(dir);
  return names.filter((name) => !explained.has(name) && statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs === STAMP.getTime());
}

/** Only a blocked.json written during this attempt is a stage stop report. */
function currentBlockedReport(dir: string, startedAt: string): { report?: ReturnType<typeof BlockedReport.parse>; error?: string } {
  const path = join(dir, "blocked.json");
  if (!existsSync(path) || statSync(path).mtimeMs < Date.parse(startedAt)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { error: `blocked.json is invalid JSON: ${(e as Error).message}` };
  }
  const parsed = BlockedReport.safeParse(raw);
  if (!parsed.success) return { error: `blocked.json is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "blocked.json"}: ${issue.message}`).join("; ")}` };
  return { report: parsed.data };
}

/** The stop message: the agent's report plus the facts the engine itself observed (a failure's exit code, a prerequisite). */
function blockedStopMessage(def: { title: string }, play: PlayState, report: BlockedReport, observed: string[]): string {
  const action = report.personAction ?? (report.kind === "plan" ? "say what the plan should use instead" : `gw retry ${refString(play)} to run ${def.title} again`);
  const facts = observed.length ? ` · engine observed: ${observed.join("; ")}` : "";
  return `${def.title} blocked (${report.kind}): ${report.blockedReason}${report.prereq ? ` · prerequisite: ${report.prereq}` : ""}${facts} · do this: ${action}`;
}

/**
 * Why a blocked.json stop cannot stand: the engine can see that the named prerequisite isn't one (prereqs.json
 * doesn't list it, or the signed setup.json records it done), or that the stage's own artifacts are valid, so there
 * was nothing to be blocked on. Null when the stop is legitimate. A draft Clay takes can still be one that can't do what
 * the plan says, so a Build that needs another plan stops whatever its files look like.
 */
function blockedStopRefusal(f: Factory, ref: PlayRef, play: PlayState, report: BlockedReport, artifactErrors: string[]): string | null {
  if (report.kind === "plan" && play.stage !== "build" && play.stage !== "verify") {
    return `blocked.json says the plan has to change, and only Build and Verify work from an approved plan: finish ${stageDef(play.stage).title}, or use another kind`;
  }
  if (report.prereq) {
    const todos = personTodos(f, ref);
    const todo = todos.find((x) => x.key === report.prereq);
    if (!todo) {
      return `blocked.json names prereq "${report.prereq}", but prereqs.json external lists no such to-do (${todos.map((x) => x.key).join(", ") || "it lists none"}): name one of those, or leave prereq out and say in blockedReason and personAction what a person must do`;
    }
    if (todo.done) {
      return `blocked.json says ${stageDef(play.stage).title} is blocked on ${report.prereq}, but the engine records it done: a prerequisite recorded done cannot block the stage, so finish it instead`;
    }
    const early = play.stage === "build" && play.deliverable === "workflow" ? todoCannotStop(todo) : null;
    if (early) return `blocked.json: ${early}`;
  } else if (play.stage === "build" && play.deliverable === "workflow") {
    const named = todoNamedIn(f, play, `${report.blockedReason} ${report.personAction ?? ""}`);
    const early = named && todoCannotStop(named);
    if (early) return `blocked.json: ${early}`;
  }
  if (!artifactErrors.length && !(report.kind === "plan" && play.stage === "build")) {
    return `blocked.json was written, but ${stageDef(play.stage).title}'s artifacts are valid: a stage stops only when it cannot produce a valid artifact, so finish the stage and don't write blocked.json again`;
  }
  return null;
}

/** The engine's own state for a prerequisite a legitimate blocked.json names, for the stop message. */
function prerequisiteObservation(f: Factory, ref: PlayRef, key: string): string | null {
  const todo = personTodos(f, ref).find((x) => x.key === key);
  return todo && !todo.done ? `setup.json does not record ${key} done` : null;
}

function parsedQuestions(text: string | null): QuestionsFile | null {
  if (text === null) return null;
  try {
    return QuestionsFile.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * questions.json holds the person's answers, which bind every later stage, and it sits in the play folder the
 * agent writes. Only Clarify writes it (its validator keeps the person's earlier answers); a later stage that
 * changed it gets it back as it was. `before` is the file as the attempt started (null when there was none),
 * held by this process, so an agent can't forge it. Returns validation errors.
 */
function guardPersonAnswers(stage: StageId, dir: string, before: string | null): string[] {
  if (before === null || stage === "clarify") return [];
  const path = join(dir, "questions.json");
  const now = existsSync(path) ? readFileSync(path, "utf8") : null;
  const was = parsedQuestions(before);
  const nowParsed = parsedQuestions(now);
  if (now === before || (was && nowParsed && JSON.stringify(was) === JSON.stringify(nowParsed))) return [];
  writeFileSync(path, before);
  const changed = changedPersonAnswers(was, nowParsed);
  return [`questions.json was changed by this stage${changed.length ? ` (the person's answers ${changed.join(", ")})` : ""} and has been put back. Only Clarify and the person write it: read it, never edit it, and apply the person's answers as given`];
}

/**
 * The decisions a person approved at Gate A bind every later stage, and they sit in a file its agent can write
 * (ORCHID-775). A stage that dropped or changed them gets them back as the attempt found them. The approval's hash
 * covers them too, so a change this can't undo stops the play.
 */
function guardDecisions(play: PlayState, dir: string, before: string | null): string[] {
  const order = pipelineFor(play.deliverable).map((p) => p.id);
  if (!order.includes("gate_a") || order.indexOf(play.stage) <= order.indexOf("gate_a")) return [];
  const file = decisionsFile(play.deliverable);
  return file && putBackDecisions(dir, file, before) ? [`${file} decisions were changed by this stage and have been put back. The person ruled on them at Gate A: read them, never edit them`] : [];
}

function safeQuestions(f: Factory, play: PlayState) {
  try {
    return loadQuestions(f, play);
  } catch {
    return null;
  }
}

/** The shared artifacts the previous attempt of this stage was refused for, when it ended flawed (ORCHID-568). */
function refusedArtifacts(play: PlayState): SharedArtifact[] {
  const prior = play.attempts.slice(0, -1).reverse().find((a) => a.outcome !== "interrupted");
  if (!prior || prior.stage !== play.stage || prior.outcome !== "flawed") return [];
  return SHARED_ARTIFACTS.filter((name) => prior.errors.some((e) => e.startsWith(`${name}: `) || e.startsWith(`${name} was written by this stage`)));
}

/** The current stage's last attempt that ran to an outcome (an interrupted one says nothing about the stage). */
function lastAttempt(play: PlayState) {
  return [...play.attempts].reverse().find((a) => a.stage === play.stage && a.outcome !== "interrupted");
}

/**
 * This run's result reached a play another process has taken over (it recovered the run as interrupted, or
 * took the lease after this process stopped heartbeating). The result is discarded; nothing was written.
 */
export class RunSupersededError extends FactoryError {
  readonly code = "run_superseded";
}

/** One `advance` (or `runCurrentStage`) run: the lease it holds and the signal that stops its agent. */
interface Run {
  lease: Lease;
  runId: string;
  /** Aborted by the caller's signal or when the lease is lost. */
  signal: AbortSignal;
  /** Aborted only when the lease is lost. */
  lost: AbortSignal;
}

/** The attempt one run started: runs match by runId, so a late writer can never close someone else's attempt. */
interface AttemptKey {
  runId: string;
  stage: StageId;
  attempt: number;
}

function findAttempt(play: PlayState, k: AttemptKey): number {
  for (let i = play.attempts.length - 1; i >= 0; i--) {
    const a = play.attempts[i]!;
    if (a.runId === k.runId && a.stage === k.stage && a.attempt === k.attempt) return i;
  }
  return -1;
}

/** The play, if this run still owns it and its attempt is open; otherwise RunSupersededError. */
function ownedPlay(f: Factory, ref: PlayRef, run: Run, k: AttemptKey): PlayState {
  const play = loadPlay(f, ref);
  const i = findAttempt(play, k);
  if (!run.lease.held() || i < 0 || play.attempts[i]!.endedAt || play.stage !== k.stage) {
    throw new RunSupersededError(`${refString(ref)}: another process took over this run of ${stageDef(k.stage).title} (attempt ${k.attempt} of this visit, ${play.attemptSeq} total); its result was discarded. gw status ${refString(ref)} shows where the play is.`);
  }
  return play;
}

function finishAttempt(f: Factory, ref: PlayRef, run: Run, k: AttemptKey, outcome: Outcome, errors: string[], sessionId?: string, also: Partial<PlayState> = {}): PlayState {
  const play = ownedPlay(f, ref, run, k);
  const attempts = [...play.attempts];
  const i = findAttempt(play, k);
  attempts[i] = { ...attempts[i]!, endedAt: nowIso(), outcome, errors, sessionId: sessionId ?? attempts[i]!.sessionId };
  appendEvent(f, ref, "stage.ended", { outcome, errors }, play.stage);
  return savePlay(f, { ...play, ...attemptEnded(play, outcome), ...also, attempts, ...(outcome === "interrupted" ? {} : settled), autoApprove: outcome === "flawed" && k.stage === "plan" ? undefined : play.autoApprove });
}

/**
 * Close the open attempt as `interrupted` and make the play ready to resume. With `kill`, a stage agent is killed
 * first (SIGTERM, then SIGKILL after 5 s) only while the attempt still names the very process it started: same host,
 * same boot, same start time. An unidentified pid is never signalled. The caller must hold the play's lease (or be
 * the process that owns the run).
 */
function closeInterrupted(f: Factory, play: PlayState, reason: string, kill: boolean): PlayState {
  const open = openAttempt(play);
  const child = attemptChild(open);
  if (kill && child) killGroupSync(child);
  const attempts = [...play.attempts];
  if (open) {
    const i = attempts.lastIndexOf(open);
    attempts[i] = { ...open, endedAt: nowIso(), outcome: "interrupted", errors: [reason] };
    appendEvent(f, play, "stage.ended", { outcome: "interrupted", errors: [reason] }, play.stage);
  }
  return setStatus(f, { ...play, attempts, attention: undefined }, "ready", `Interrupted: ${reason}; gw run resumes`);
}

/** Why a play left `running` is stale, in words a person can check. */
function staleReason(play: PlayState, run?: RunInspection): string {
  const owner = openAttempt(play)?.owner;
  if (run?.lease) return run.reason;
  if (owner) return `the gw process (pid ${owner.pid} on ${owner.host}) running ${stageDef(play.stage).title} stopped without finishing`;
  return `the process running ${stageDef(play.stage).title} stopped without finishing`;
}

function takeLease(f: Factory, ref: PlayRef, runId: string, onLost?: (reason: string) => void): Lease {
  const got = acquireLease(f, ref, runId, { onLost });
  if ("busy" in got) throw new PlayBusyError(ref, got.busy);
  return got;
}

/** Start a run: take the lease (busy → PlayBusyError) and wire its loss to the run's abort signal. */
function startRun(f: Factory, ref: PlayRef, signal?: AbortSignal): Run {
  const runId = newRunId();
  const lost = new AbortController();
  const lease = takeLease(f, ref, runId, (reason) => lost.abort(new Error(reason)));
  return { lease, runId, lost: lost.signal, signal: signal ? AbortSignal.any([signal, lost.signal]) : lost.signal };
}

/** A play the caller found `running` while holding its lease: nobody else runs it, so recover it. */
function recoverIfRunning(f: Factory, play: PlayState, before?: RunInspection): PlayState {
  return play.status === "running" ? closeInterrupted(f, play, staleReason(play, before), true) : play;
}

/** recoverIfRunning for a driver nobody told to go on: a run that keeps dying in one stage stops for a person (wait-out.ts). */
function carryOnIfDead(f: Factory, play: PlayState, before?: RunInspection): PlayState {
  if (play.status !== "running") return play;
  return afterDeath(f, recoverIfRunning(f, play, before), workBegan(f, play));
}

/**
 * Recover a play left `running` by a process that is gone (`inspectRun` says stale): kill its stage agent
 * if it is still alive on this host, close the open attempt as `interrupted` with the reason, and set the
 * play `ready` ("Interrupted: <reason>; gw run resumes"), or `blocked` when it died in this stage before or left a
 * call to Clay with no known result (afterDeath). A play that isn't running is returned as is.
 * Throws PlayBusyError when a live process runs it. `gw retry`, `gw run` and `gw watch --drive` call this
 * (retry and run through resetForRetry / advance, which do it automatically).
 */
export function recoverInterrupted(f: Factory, ref: PlayRef, reason?: string): PlayState {
  const before = loadPlay(f, ref);
  if (before.status !== "running") return before;
  const run = inspectRun(f, before);
  if (run.state === "live") throw new PlayBusyError(ref, run.lease!);
  const lease = takeLease(f, ref, newRunId());
  try {
    const play = loadPlay(f, ref);
    if (play.status !== "running") return play;
    const why = staleReason(play, run);
    return afterDeath(f, closeInterrupted(f, play, reason ? `${reason} (${why})` : why, true), workBegan(f, play));
  } finally {
    lease.release();
  }
}

/**
 * For the CLI's SIGINT/SIGTERM/SIGHUP handlers: synchronously mark the run this process holds on `ref` as
 * interrupted (attempt closed with `reason`, play `ready`) and release its lease. It sends SIGTERM to the
 * stage agent's process group but doesn't wait; the CLI aborts the signal it passed to `advance` to stop the
 * runner. Returns null when this process holds no run on the play.
 */
export function interruptCurrentRun(f: Factory, ref: PlayRef, reason: string): PlayState | null {
  const lease = heldLease(f, ref);
  if (!lease) return null;
  try {
    const play = loadPlay(f, ref);
    // Between two stages: nothing to close, but without a word it would look like a play waiting its turn.
    if (play.status === "ready") return setStatus(f, play, "ready", `Interrupted: ${reason}; gw run resumes`);
    if (play.status !== "running") return play;
    const open = openAttempt(play);
    if (open?.runId && open.runId !== lease.info.runId) return play;
    const child = attemptChild(open);
    if (child) signalGroup(child, "SIGTERM");
    return closeInterrupted(f, play, reason, false);
  } finally {
    lease.release();
  }
}

/**
 * Any error while running or leaving a stage (a bad artifact a gate reads, an unexpected Clay answer, a bug)
 * ends with the play `blocked`: this run's open attempt closed `blocked` with the error, the full stack in
 * `gw logs`, and a status that names `gw retry` (ORCHID-567). Without this the error escaped the driver and
 * left the play `running` with nothing running it, which recovery then turned into a `ready` no command acted on.
 * A run that was aborted (Ctrl-C, its lease lost) or taken over is not an engine error: those rethrow, and
 * their own paths record the interruption.
 */
function blockOnEngineError(f: Factory, ref: PlayRef, run: Run, e: unknown, now: number): PlayState {
  if (e instanceof PlayBusyError || e instanceof RunSupersededError || run.signal.aborted || !run.lease.held()) throw e;
  const raw = e instanceof Error ? e.message : String(e);
  const line = raw.split("\n").find((x) => x.trim())?.trim() ?? "unknown error";
  // gw's own message ends with what to do (a chmod with the folder's path), so it isn't cut short as a stranger's is.
  const most = e instanceof FactoryError ? 1000 : 300;
  const reason = line.length > most ? `${line.slice(0, most - 3)}...` : line;
  let play: PlayState;
  try {
    play = loadPlay(f, ref);
  } catch {
    throw e; // the play's own record can't be read: nothing safe to write, so the original error stands
  }
  const open = openAttempt(play);
  const passing = passingOf(e);
  if (passing && open?.runId === run.runId) {
    const finish = (outcome: "interrupted" | "blocked") => finishAttempt(f, ref, run, { runId: run.runId, stage: open.stage, attempt: open.attempt }, outcome, [reason]);
    return waitOrStop(f, play, { passing, message: reason, now, from: open.ledger, ran: true, finish });
  }
  if (open && open.runId === run.runId) {
    const attempts = [...play.attempts];
    attempts[attempts.lastIndexOf(open)] = { ...open, endedAt: nowIso(), outcome: "blocked", errors: [reason] };
    appendEvent(f, ref, "stage.ended", { outcome: "blocked", errors: [reason] }, play.stage);
    play = savePlay(f, { ...play, attempts });
  }
  appendEvent(f, ref, "note", { engineError: raw.slice(0, 2000), stack: e instanceof Error && e.stack ? e.stack.slice(0, 4000) : null }, play.stage);
  const name = refString(play);
  return setStatus(f, play, "blocked", `${stageDef(play.stage).title} stopped on an engine error: ${reason.replace(/\.$/, "")}. gw logs ${name} has the details; fix the cause, then gw retry ${name}`);
}

/** Gate A's note when the client has no data to test a holdout on: it holds nothing up, and Gate B asks. */
const withoutGold = (gold: readonly string[]): string => `no gold data (${gold.join("; ")}): approving goes ahead without it, and Gate B asks for a reason`;

/** Move to the next stage; gates and unimplemented stages stop the play with a clear status. */
function moveOn(f: Factory, play: PlayState): PlayState {
  const next = nextStage(play.stage, play.deliverable);
  // The play is past this stage: whatever stopped it here is settled, so the same stop another day is a new one.
  play = { ...play, startedAgain: play.startedAgain?.filter((x) => x.stage !== play.stage) };
  if (!next) {
    refreshOwedDocs(f, play);
    noteMadeInOps(f, play);
    return setStatus(f, play, "done", owedSummary(f, play) || undefined);
  }
  const def = stageDef(next);
  const moved: PlayState = { ...play, stage: next, askAgain: undefined };
  // The stage and its status in one write. A gate is `ready` until its summary is worked out, so a run killed in between works it out again.
  if (def.gate) return openGate(f, savePlay(f, { ...moved, status: "ready", statusMessage: `Getting ${def.title} ready` }));
  if (!def.implemented) return setStatus(f, moved, "blocked", `${def.title} is not implemented yet`);
  return setStatus(f, moved, "ready");
}

/** Put the gate the play is at to the person: what they decide on, worked out from the play's files and Clay as they are now. */
function openGate(f: Factory, moved: PlayState): PlayState {
  const play = moved;
  const def = stageDef(moved.stage, moved.deliverable);
  if (def.gate === "A") {
    const keptReason = keptWaiver(f, moved);
    const lastWaiver = keptReason ? undefined : loadApproval(f, moved, "A")?.waiveGold;
    const lastReason = lastWaiver ? ` · last reason: ${lastWaiver}` : "";
    if (play.deliverable === "segment") {
      const dir = playDir(f, moved);
      const { name, count: bounds } = readJson(join(dir, "segment.json"), SegmentContract);
      const { count } = readJson(join(dir, "segment-count.json"), SegmentCount);
      return setStatus(f, moved, "gate", `Gate A: save ${name}? The filter matched ${count} records (contract: ${bounds.min}–${bounds.max}). Review segment.json and segment-count.json.${lastReason}`);
    }
    if (buildsFunction(play.deliverable)) {
      const routine = play.deliverable === "routine" ? " and routine.json (how the tested function will be registered)" : "";
      const gold = missingGold(f, moved);
      return setStatus(f, moved, "gate", `Gate A: review the function spec, standards, and test contract${routine} before building the draft${gold.length ? ` · ${withoutGold(gold)}` : ""}${lastReason}`);
    }
    if (play.deliverable === "one_off_search") {
      const dir = playDir(f, moved);
      const { query, maxResults } = readJson(join(dir, "search.json"), SearchContract);
      const { totalCount, unknownReason } = readJson(join(dir, "search-size.json"), SearchSize);
      const size = totalCount === null ? `size unknown (${unknownReason ?? "no preview"})` : `preview count ${totalCount}`;
      const cap = Math.min(maxResults, f.config.maxSearchResultsPerPlay);
      return setStatus(f, moved, "gate", `Gate A: run ${JSON.stringify(query)} for up to ${cap} records (${size}; each counts against Clay's results quota)? Review spec.md, search.json and search-size.json.${lastReason}`);
    }
    const dir = playDir(f, moved);
    let counts = "";
    try {
      const cuts = previewCuts(f, moved);
      counts = cuts.length ? `live counts: ${cuts.map(cutLine).join("; ")} (read ${utc(nowIso())})` : "";
    } catch (e) {
      counts = `live counts unavailable: ${(e as Error).message.slice(0, 120)}`;
    }
    previewAudienceChanges(f, moved);
    const { needsRuling: ruling, blocked, unreadable, emptyCuts: empty = [] } = pendingRulings(f, moved);
    const reqs = loadRequirements(dir);
    const summary = reqs ? ` · requirements: ${requirementsSummary(reqs)}` : "";
    const message = unreadable
      ? `Gate A: requirements.json can't be read (${unreadable.slice(0, 120)}), so blocked requirements may be hidden: approve with --comment "<rulings>" naming each, or reject to replan${summary}`
      : empty.length && !blocked.length && !ruling
      ? `Gate A: ${empty.length} audience cut${empty.length === 1 ? "" : "s"} with no records (${empty.map((c) => c.name).join(", ")}): approve with --comment "<rulings>" or reject${summary}`
      : blocked.length
      ? `Gate A: ${blocked.length} blocked requirement${blocked.length === 1 ? "" : "s"} (${blocked.map((r) => r.key).join(", ")}): approve with --comment "<rulings>" or reject${summary}`
      : ruling
        ? `Gate A: ${NEEDS_RULING_SAYS}${summary}`
        : `Gate A: ${REVIEW_SAYS}${summary}`;
    const gold = keptReason ? [] : missingGold(f, moved);
    const warning = gateCreditWarning(f, moved, "A");
    const prereqs = loadPrereqs(dir);
    const request = prereqs?.fieldBudgetRequest;
    const signalStates = (prereqs?.signals ?? []).map((s) => ({ key: s.key, state: signalNow(f, moved, s).state }));
    const signals = signalStates.filter((s) => s.state === "none").map((s) => s.key);
    const unsettled = signalStates.filter((s) => s.state === "changed" || s.state === "unknown").map((s) => s.key);
    const assumed = assumedAnswers(loadQuestions(f, moved)).length;
    const todos = pendingBuildTodos(f, moved);
    const later = readAsLaunch(f, moved).filter((x) => !x.done);
    // Clay is asked first, so a person is asked only about what it doesn't show.
    checkDeclarations(f, moved);
    const declare = openDeclarations(f, moved);
    const notes = [
      moved.replanned?.unseen && moved.replanned.why,
      message,
      counts,
      assumed && `${assumed} assumed answer${assumed === 1 ? "" : "s"} to check (gw show ${refString(moved)})`,
      gold.length && withoutGold(gold),
      warning,
      request && `the plan asks for more new fields than this factory's limit: ${request}. Approving accepts the ones gw show lists`,
      prereqs?.fieldMapRequest?.length && `field-map exception requested for ${prereqs.fieldMapRequest.map((r) => r.field).join(", ")} (gw show has the reasons and the command that allows it)`,
      signals.length && `approving also creates ${signals.join(", ")} paused, once, before Build (resuming stays yours; gw show has the exact create)`,
      unsettled.length && `${unsettled.join(", ")} already ${unsettled.length === 1 ? "has a signal" : "have signals"} in Clay made for another config: gw show has both and the command that settles it, and approving is refused until then`,
      todos.length && `Build needs ${todos.length === 1 ? "a to-do" : "to-dos"} only you can do: ${todos.map((x) => x.key).join(", ")}; do ${todos.length === 1 ? "it" : "them"} before Build runs, and approve with ${todos.map((x) => `--ack-todo ${x.key}`).join(" ")} once you've seen ${todos.length === 1 ? "it" : "them"} (gw show)`,
      later.length && `${later.length} to-do${later.length === 1 ? "" : "s"} this plan put before Build ${later.length === 1 ? "is" : "are"} read as due before go-live, so nothing waits for ${later.length === 1 ? "it" : "them"} now: ${later.map((x) => x.key).join(", ")}`,
      declare.length && `to test through ${declare.map((x) => x.name).join(", ")}, say that ${declare.length === 1 ? "it only reads" : "each only reads"} (gw show has the command; nothing waits for it)`,
      lastWaiver && `last reason: ${lastWaiver}`,
      overlapNote(f, moved),
    ].filter(Boolean);
    setStatus(f, moved, "gate", notes.join(" · "));
    applyAutoApprove(f, moved);
    return loadPlay(f, moved);
  }
  if (def.gate === "B") {
    const checked = draftFailsClay(f, moved);
    if ("stopped" in checked) return checked.stopped;
    const ruled = currentRulings(f, moved);
    const plural = (n: number) => (n === 1 ? "" : "s");
    const accepted = ruled.accepted.length ? ` · ${ruled.accepted.length} finding${plural(ruled.accepted.length)} accepted by a person` : "";
    const fixed = [
      ruled.fixed.length && ` · ${ruled.fixed.length} fixed on a person's ruling, confirmed by a later passing run`,
      ruled.kept.length && ` · ${ruled.kept.length} you ruled on, and the draft wasn't changed for ${ruled.kept.length === 1 ? "it" : "them"}`,
      ruled.sent.length && ` · ${ruled.sent.length} sent to Build, not confirmed fixed by a later run`,
      ruled.other && ` · ${ruled.other} earlier ruling${plural(ruled.other)} on other drafts not carried`,
    ].filter(Boolean).join("");
    const live = moved.deliverable === "workflow" ? gateBLiveNote(f, moved, checked.live) : "";
    if (moved.deliverable === "workflow") countAtGateB(f, moved);
    const audience = moved.deliverable === "workflow" ? audienceAtGateB(f, moved) : "";
    // After both counts: what a month costs goes by how many there are.
    const warning = gateCreditWarning(f, moved, "B");
    const under = settledIds(f, moved).size;
    const tested = testedOnMade(f, moved);
    // What Clay can answer is read there first, so the person is asked only for what no lookup can see.
    checkOwedTodos(f, moved);
    const owed = moved.deliverable === "workflow" ? personTodos(f, moved).filter((x) => owedTodos(f, moved).some((o) => o.key === x.key && o.holds)) : [];
    const free = owed.filter((x) => !(x.setting && x.required));
    const values = owed.filter((x) => !free.includes(x));
    const ref = refString(moved);
    const waits = owed.length ? ` · only you can supply ${owed.map((x) => (x.setting ? `${x.setting.name} (${x.key})` : x.key)).join(", ")}, and nothing publishes without ${owed.length === 1 ? "it" : "them"}: ${[
      values.length && `gw todo done ${ref} ${values.length === 1 ? values[0]!.key : "<key>"} --value "<value>" && gw reject ${ref} --gate B --to build --comment "use the values I supplied"`,
      free.length && `once ${free.length === 1 ? "it's" : "they're"} done, ${owedTodos(f, moved).filter((o) => free.some((x) => x.key === o.key)).map((o) => o.command).join(" && ")}, or approve with ${free.map((x) => `--ack-todo ${x.key}`).join(" ")} to publish anyway`,
    ].filter(Boolean).join("; ")}` : "";
    const overlap = overlapNote(f, moved);
    const ended = moved.askAgain ? loadApproval(f, moved, "B") : null;
    const decided = moved.askAgain ? decidedSinceApproval(f, moved, ended?.shown) : [];
    const again = moved.askAgain ? asksAgain(`${moved.askAgain}${ended ? wordsOf(ended) : ""}${decided.length ? ` · Changed since you approved: ${decided.join("; ")}` : ""}`, "") : "";
    return setStatus(f, { ...moved, askAgain: undefined }, "gate", `${again}${gateBMessage(f, moved)}${askedAgain(f, moved)}${tested ? ` · ${tested}` : ""}${waits}${audience}${under ? ` · ${under} finding${plural(under)} under your earlier rulings (gw show)` : ""}${accepted}${fixed}${live}${overlap ? ` · ${overlap}` : ""}${warning ? ` · ${warning}` : ""}`);
  }
  throw new Error(`${def.title} is no gate`);
}

/**
 * Clay's own validation of the draft, before a person is asked at Gate B: they are never asked to approve one Clay won't
 * publish (ORCHID-770). `live`: when it passes, and this very draft is live already. A draft it fails goes back to Build; a check that couldn't be read stops
 * the play for a retry, which asks again and runs no stage.
 */
function draftFailsClay(f: Factory, play: PlayState): { stopped: PlayState } | { live?: string } {
  // `running` while Clay is asked: a gw that dies here leaves a play that can be resumed.
  const asking = setStatus(f, play, "running", "Asking Clay whether the draft can be published, before Gate B");
  try {
    const errors = clayDraftErrors(f, asking, "human");
    // Read after the validation, so it's the last thing before Build gets the draft or the person is asked.
    const live = liveAtGateB(f, asking);
    if (live && "live" in live) return { stopped: setStatus(f, asking, "blocked", `${live.live}. Gate B wasn't asked. ${liveWaysOn(play, `gw retry ${refString(play)}`)}`) };
    if (live && "unread" in live) return { stopped: setStatus(f, asking, "blocked", `Clay unavailable: couldn't confirm ${live.unread}, so Gate B wasn't asked. gw retry ${refString(play)} reads it again`) };
    return errors.length ? { stopped: loopToBuild(f, asking, "gate_b", capReasons(errors)) } : live ? { live: live.same } : {};
  } catch (e) {
    if (!(e instanceof ClayUnavailableError)) throw e;
    return { stopped: setStatus(f, asking, "blocked", `Clay unavailable: couldn't check the draft before Gate B, which says nothing about the draft (${e.message}). gw retry ${refString(play)} checks it again`) };
  }
}

/** At Gate B, why a person who approved already is asked again, and what is different (read after draftFailsClay's look for a live version). */
function askedAgain(f: Factory, play: PlayState): string {
  const refused = play.publishRefused;
  if (!refused) return "";
  const why = savedReasons(refused, Object.values(refused.draftNodes ?? {}).map((n) => n.name))[0] ?? "it gave no reason";
  // A gw killed right after Clay's refusal left the old approval standing: it was for a draft that no longer exists.
  const last = loadApproval(f, play, "B");
  if (last?.decision === "approved" && last.at < refused.at) voidGateB(f, play, `Clay refused to publish it: ${why}`);
  const snap = shownSnapshot(f, play);
  return ` · asked again because Clay refused to publish the draft you approved before: ${why} (${clayWordsAt(play)})${snap ? ` · ${changedSinceRefused(refused, snap)}` : ""} · ${buildsFunction(play.deliverable) ? "nothing was converted into a function" : `Clay showed nothing live at ${nowIso().slice(11, 16)} UTC`}`;
}

/**
 * Clay refused to publish the approved draft and shows nothing live (runPublish read it last): the play goes back to Build
 * with Clay's reasons, and Verify, Audit and Gate B run on the new draft. When only golive.md's edits make the draft
 * unpublishable, Build has nothing to fix: the play waits for a person to have the plan changed. When Build changed the
 * draft and Clay gives the same reason, another round would do the same again: a person says what to change.
 */
function draftRefused(f: Factory, play: PlayState, refusal: DraftRefusal): PlayState {
  const first = refusal.reasons[0] ?? "it gave no reason";
  const snap = snapshotOf(f, play)!;
  const before = play.publishRefused;
  const repeated = !refusal.goLive && refusal.same !== undefined && before?.same === refusal.same && (before!.snapshotId !== snap.snapshotId || Boolean(before!.repeated));
  // Saved with the play's next stage, so a gw killed in between never forgets why Gate B asks again.
  const next: PlayState = { ...play, publishRefused: { ...refusedDraft(snap, refusal.reasons, refusal.same), ...(repeated ? { repeated } : {}) } };
  appendEvent(f, play, "note", { publishRefused: refusal }, "publish");
  if (repeated) {
    clayList(f, next, "publish", "the same reason as before, so a person was asked", refusal.reasons);
    return setStatus(f, next, "blocked", `Publish: ${SAME_REFUSAL}: ${first} (${clayWordsAt(play)}). ${buildsFunction(play.deliverable) ? "Nothing was converted" : "Clay shows no published version"}. ${reopenForDraft(play)} gives Build your words with Clay's reason`);
  }
  // The state moves first: a gw killed in between leaves an approval of an older draft, never a play stuck at Publish.
  const back = refusal.goLive
    ? setStatus(f, { ...next, stage: "build", gateFeedback: loopCheckpoint(play) }, "manual", `${GO_LIVE_REFUSED}: ${first} (${clayWordsAt(play)}). The tested draft passes Clay's validation, so Build has nothing to fix, and Clay shows no published version. gw reopen ${refString(play)} --gate A --comment "<what golive.md should change instead>" has Plan write other edits`)
    : loopToBuild(f, next, "publish", refusal.reasons);
  voidGateB(f, back, `Clay refused to publish it: ${first}`);
  return back;
}

/** The audience each trigger will run on, read from Clay as a person's read, beside the plan's (live-audience.ts). */
function audienceAtGateB(f: Factory, play: PlayState): string {
  try {
    return gateBAudienceNote(f, play, (args) => clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay }));
  } catch (e) {
    return ` · could not read the trigger's audience from Clay (${(e as Error).message})`;
  }
}

/** What a play says when it arrives at Gate B. Kept with the play. */
export function gateBMessage(f: Factory, play: PlayState): string {
  const { snap, problem } = readSnapshot(f, play);
  if (problem) return `Gate B can't be approved: ${snapshotMismatch(f, play, problem)}`;
  const coverage = gateBCoverage(f, play);
  const unverified = coverage.unverifiedIds.length;
  const { accepted, earlier, neither } = failedRulings(f, play, coverage.failedIds);
  const failed = [
    accepted.length && ` · ${accepted.length} failed (accepted): ${accepted.join(", ")}`,
    earlier.length && ` · ${earlier.length} failed (you accepted ${earlier.length === 1 ? "it" : "them"} before, when Verify put it in other words): ${earlier.join(", ")}`,
    neither.length && ` · ${neither.length} failed: ${neither.join(", ")}`,
  ].filter(Boolean).join("");
  const std = play.deliverable === "workflow" ? gateBStandards(f, play) : null;
  const required = [
    coverage.requiresAcceptance && readyFlag("--accept-unverified", acceptanceIds(coverage)).trim(),
    coverage.requiresFailedAcceptance && readyFlag("--accept-failed", coverage.failedIds).trim(),
    std?.requiresAck && "--ack-no-standards (no client standards apply)",
  ].filter(Boolean).join(" and ");
  const target = buildsFunction(play.deliverable) ? `group ${snap?.functionTarget?.groupId ?? "?"} of ${snap?.workflowId ?? "the draft"} as a function${play.deliverable === "routine" ? " and registering it as a routine" : ""}` : (snap?.workflowId ?? "the workflow");
  const kept = keptDraftShort(snap?.keptDraft);
  const unchanged = kept ? ` · ${kept}` : play.gateFeedback?.buildPending ? " · Build recorded no Clay changes since the last rejection" : "";
  const edits = play.deliverable === "workflow" ? goLiveEdits(f, play) : [];
  const goLive = typeof edits === "string" ? " · golive.md can't be applied as written: reject to Plan" : edits.length ? ` · Publish then applies ${edits.length} go-live edit${edits.length === 1 ? "" : "s"} from golive.md` : "";
  const listed = listedAfterGateA(f, play) ? " · the plan compares with a list, which Publish refuses: reject to Plan (gw show has the command)" : "";
  const audit = auditProblem(f, play) ? " · the audit on file can't be approved (gw show says why, with the command)" : "";
  const stdNote = std && !std.requiresAck ? ` · ${std.applied.length} client standard${std.applied.length === 1 ? " applies" : "s apply"} (${std.applied.join(", ")})` : "";
  // The first thing a person reads: what was confirmed on real records, and if nothing was, why not (ORCHID-782).
  const confirmed = confirmedLines(f, play);
  // One item, not two: a view shows only the first few, and what approving requires comes after it.
  const notChecked = coverage.notChecked ? notCheckedLine(coverage.notChecked).replace(/^N/, "n") : "";
  const waived = coverage.waivedHoldoutIds.length ? ` · holdout ${coverage.waivedHoldoutIds.join(", ")} had no gold data at Gate A${notChecked && `: ${notChecked}`}` : notChecked && ` · ${notChecked}`;
  return `Gate B: ${confirmed.map((l) => `${l} · `).join("")}approve publishing ${target} at snapshot ${snap?.snapshotId ?? "?"}${unchanged}${audit}${listed}${goLive}${unverified && !confirmed.length ? ` · ${unverified} assertion${unverified === 1 ? "" : "s"} unverified` : ""}${failed}${waived}${coverage.unverifiedHoldoutIds.length ? ` · holdout ${coverage.unverifiedHoldoutIds.join(", ")} did not pass` : ""}${coverage.excusedHoldoutIds.length ? ` · holdout ${coverage.excusedHoldoutIds.join(", ")} has no gold: client decision (verify.holdouts)` : ""}${stdNote}${required ? ` · ${required} required` : ""}`;
}

const findingLine = (x: HumanFinding) => `${x.id}: ${x.text}${x.earlier ? " (raised on an earlier draft and still unruled)" : ""}`;

/** Build must change the draft for the findings it was sent back for: a loop that changes nothing fails, unless a person ruled on all of them (`ruled`). */
const loopCheckpoint = (play: PlayState): NonNullable<PlayState["gateFeedback"]> => ({ at: nowIso(), rowIds: play.verifiedReportHash ? [] : play.gateFeedback?.rowIds ?? [], buildPending: true, loop: true });

/** How a list begins that has only what a person ruled on: nothing in it is for Build to fix by itself. */
const RULED_LIST = 'Audit found nothing here that Build has to fix: a person ruled on each item, and their ruling is below. If it asks for a change to the draft, make it and read each node back. If it asks for none, because what Audit asked for is done outside the draft or the draft already does it, make no edit and set "retestOnly" in build.json to why, in words a person at Gate B can read. Verify and Audit then run again.';

/**
 * Send the play back to Build with a fix list, or stop for a human once every build loop is spent (maxBuildLoops
 * counts fix rounds). A stop still writes the list, which `gw retry --from build` hands to Build, and takes no loop.
 */
function loopToBuild(f: Factory, play: PlayState, from: keyof typeof LOOP_FROM, fixes: string[], ruling?: string, may: { firstStep?: true; ruled?: true } = {}): PlayState {
  const spent = noBuildLoopLeft(f, play);
  const loops = spent ? play.buildLoops : play.buildLoops + 1;
  const ruled = ruling ? `\n\n${ruling}` : "";
  const heading = spent ? `no build loop left, ${play.buildLoops} of ${f.config.maxBuildLoops} used` : `loop ${loops} of ${f.config.maxBuildLoops}`;
  if (from === "publish" || from === "gate_b") clayList(f, play, from, heading, fixes);
  else writeList(f, play, from, `# ${LOOP_FROM[from]} (${heading})\n\n${may.ruled ? RULED_LIST : "Fix every item in the draft workflow, read each node back, then stop."}${ruled}\n\n${fixes.map((x) => `- ${x}`).join("\n")}\n`);
  const clay = from === "publish" ? "Clay refused to publish the draft" : from === "gate_b" ? "Clay says the draft can't be published, so Gate B wasn't asked" : null;
  // Past Verify and Audit there is no finding to accept: the play waits at Build, where a fresh loop budget can start.
  if (spent && clay) return setStatus(f, { ...play, stage: "build", gateFeedback: loopCheckpoint(play) }, "manual", `${clay}, and no build loop left (${loops} of ${f.config.maxBuildLoops} used): ${fixes[0] ?? ""} (${clayWordsAt(play)}). gw retry ${refString(play)} --from build starts a fresh loop budget`);
  if (spent) return setStatus(f, play, "manual", `${loops} build loops without passing ${from}: ${fixes[0] ?? ""}`);
  return setStatus(f, { ...play, buildLoops: loops, stage: "build", gateFeedback: { ...loopCheckpoint(play), ...may } }, "ready", clay ? `Back to Build: ${clay}: ${fixes[0] ?? ""} (${clayWordsAt(play)})` : `Back to Build: ${fixes.length} ${from} finding${fixes.length === 1 ? "" : "s"} to fix`);
}

/**
 * Verify or Audit stops for a person's ruling. When the only findings left are ones an earlier `gw accept --fix` left
 * unruled (this run raised nothing new and nothing Build can fix), the run passed on everything else: what was sent to
 * Build is confirmed fixed first, as on a clean pass.
 */
function stopForRuling(f: Factory, play: PlayState, open: HumanFinding[], confirm: (p: PlayState) => PlayState): PlayState {
  const passedOtherwise = open.every((x) => x.earlier) && !openFixable(f, play).length;
  // A ruling the facts have overtaken comes first, with what changed: that is what the person has to look at again.
  const under = underRuling(f, play);
  const reopened = open.filter((x) => !x.earlier && under.has(x.id));
  const lines = [...reopened.map((x) => reopenedLine(x.id, under.get(x.id)!)), ...open.map((x) => findingLine(x) + (x.earlier || under.has(x.id) ? "" : ruledBefore(f, play, x.id)))];
  return setStatus(f, passedOtherwise ? confirm(play) : play, "manual", `Needs a human: ${lines.join(" · ").slice(0, 900)}`);
}

/** fixableFindings, less what a person already ruled on: Build is never sent to undo a ruling. */
function openFixable(f: Factory, play: PlayState): string[] {
  const settled = settledIds(f, play);
  if (!settled.size) return fixableFindings(f, play);
  return buildFixableFindings(f, play).filter((x) => !settled.has(x.id)).map((x) => (play.stage === "verify" ? `${x.id}: ${x.text}` : x.text));
}

/** The findings still waiting for a person: not carried word for word (carryRulings), and not cited as already ruled on. */
function openFindings(f: Factory, play: PlayState, raised: HumanFinding[]): HumanFinding[] {
  const settled = settledIds(f, play);
  const covered = raised.filter((x) => !x.earlier && settled.has(x.id));
  if (!covered.length) return raised;
  const under = underRuling(f, play);
  appendEvent(f, play, "note", { settled: { stage: play.stage, findings: covered.map((x) => ({ id: x.id, ruling: under.get(x.id)!.ruling.id })) } }, play.stage);
  return raised.filter((x) => !covered.includes(x));
}

/**
 * The first step failed on every real record Verify ran, so nothing was tested and Build has something to answer
 * (ORCHID-782). Null once this plan's Build has been sent it, or with no build loop left: the play goes on, and Gate B's
 * first lines say so.
 */
function firstStepFinding(f: Factory, play: PlayState): { finding: string; note: string; sent: NonNullable<PlayState["firstStepSent"]> } | null {
  if (play.deliverable !== "workflow" || noBuildLoopLeft(f, play)) return null;
  const dir = playDir(f, play);
  const { stopped } = readJson(join(dir, "verification.json"), Verification);
  if (!stopped?.first || !stopped.step) return null;
  const plan = planHash(f, play);
  if (play.firstStepSent?.plan === plan) return null;
  return {
    sent: { plan, step: stopped.step, ...(stopped.errorKind ? { errorKind: stopped.errorKind } : {}), ...(stopped.runId ? { runId: stopped.runId } : {}) },
    finding: `"${stopped.step}", the first step, failed on ${stopped.of === 1 ? `the only ${stopped.kind ? "test row" : "real record"}` : `every one of the ${stopped.of} ${stopped.kind ? "test rows" : "real records"}`} Verify ran${stopped.errorKind && stopped.errorKind !== SOME_ERROR ? `, with ${stopped.errorKind}` : ""}${stopped.runId ? ` (gw clay workflows runs get ${stopped.runId} --nodes has the whole error)` : ""}. Nothing after it was tested`,
    note: `If the step is wrong, fix it. If it is right for the client's own systems${f.config.clay === "twin" ? " and only simulated Clay can't run it" : ""}, change nothing for it: set "retestOnly" in build.json to the reason, in words a person at Gate B can read. Never bend a correct query or call so that a test gets past it. This is sent once: if the step still fails, Gate B says that nothing was tested on real records, with the kind of this error and your reason.`,
  };
}

/** Clarify has asked: the play waits for the person's answers. */
const waitForAnswers = (f: Factory, play: PlayState): PlayState => setStatus(f, play, "waiting_human", questionsWaiting(f, play, loadQuestions(f, play)));

/** Stage-specific consequences of a valid stage result. */
function afterSuccess(f: Factory, play: PlayState): PlayState {
  const dir = playDir(f, play);
  if (play.stage === "decompose") {
    const b = readJson(join(dir, "breakdown.json"), Breakdown);
    // The version Decompose matched, from its own snapshot: the snapshot is rebuilt for every stage, so this is the only moment it is known.
    const version = b.blueprint ? snapshotVersion(join(dir, ".greenware", "context", "blueprints"), b.blueprint) : null;
    play = savePlay(f, { ...play, blueprint: b.blueprint, blueprintVersion: version ?? undefined, deliverable: b.requestType });
  }
  if (play.stage === "clarify") {
    syncQuestionsMd(f, play);
    if (openQuestions(loadQuestions(f, play)).length > 0) return waitForAnswers(f, play);
  }
  if (play.stage === "research") {
    renderRequirementsFiles(dir);
    play = savePlay(f, { ...play, blockedAtResearch: blockedRequirements(dir).map((r) => r.key) });
  }
  if (play.stage === "build") {
    const snap = snapshotOf(f, play);
    // Build's answer to the first step it was sent, kept with that error: build.json's next one answers something else.
    const answer = play.gateFeedback?.buildPending && play.gateFeedback.firstStep ? readJson(join(dir, "build.json"), BuildRecord).retestOnly : undefined;
    play = savePlay(f, {
      ...play,
      ...(play.firstStepSent && answer ? { firstStepSent: { ...play.firstStepSent, answer } } : {}),
      ...withKept(play, snap),
      gateFeedback: play.gateFeedback && { ...play.gateFeedback, buildPending: false },
      spend: { ...play.spend, estimatedCredits: snap?.estimatedCredits?.data ?? null, estimatedActionCredits: snap?.estimatedCredits?.action ?? null },
    });
  }
  if (play.stage === "verify") {
    recordAsked(f, play);
    play = savePlay(f, { ...play, verifiedReportHash: reportHash(f, play), testSample: endSample(f, play) });
    applyVerification(f, play);
    const ruled = carryRulings(f, play, humanFindings(f, play), loadApproval(f, play, "A")?.artifactHash, reopenedIds(f, play));
    play = ruled.play;
    const verdicts = readJson(join(dir, "verification.json"), Verification).verdicts;
    const confirm = (p: PlayState) => confirmFixes(f, p, "verify", (id) => ["passed", "step_tested"].includes(verdicts.find((x) => x.id === id)?.status ?? ""));
    const open = openFindings(f, play, ruled.open);
    if (open.length) return stopForRuling(f, play, open, confirm);
    const fixable = openFixable(f, play);
    // With or without other findings, Build hears of a first step no real record got past, once for each plan.
    const firstStep = firstStepFinding(f, play);
    if (firstStep) play = savePlay(f, { ...play, firstStepSent: firstStep.sent });
    // So it does, once for each plan, of what it can fix when that kept every test off the real records (ORCHID-796).
    const untested = readJson(join(dir, "verification.json"), Verification).realRecordsTested ? null : untestedBecause(f, play);
    const send = !!untested?.causes.length && !noBuildLoopLeft(f, play) && play.untestedSent !== planHash(f, play);
    play = savePlay(f, { ...play, untested: untested ? { snapshotId: untested.snapshotId, steps: untested.steps, fixes: untested.fixes, ...(untested.unread ? { unread: true } : {}) } : undefined, ...(send ? { untestedSent: planHash(f, play) } : {}) });
    const causes = send ? untested!.causes.map((x) => `No test could run on a real record, because of this: ${x}`) : [];
    const note = [firstStep?.note, ...(send ? ["What kept the tests off the real records is sent once: if a test is still refused after this, Gate B says that nothing was tested on real records, and why."] : [])].filter(Boolean).join("\n\n");
    if (fixable.length || firstStep || send) return loopToBuild(f, play, "verify", [...(firstStep ? [firstStep.finding] : []), ...causes, ...fixable], note || undefined, firstStep && !fixable.length && !send ? { firstStep: true } : {});
    play = confirm(play);
  }
  if (play.stage === "audit") {
    noteCreditFindings(f, play);
    const ruled = carryRulings(f, play, humanFindings(f, play), loadApproval(f, play, "A")?.artifactHash, reopenedIds(f, play));
    play = ruled.play;
    const open = openFindings(f, play, ruled.open);
    if (open.length) return stopForRuling(f, play, open, (p) => confirmFixes(f, p, "audit", () => true));
    const blockers = openFixable(f, play);
    if (blockers.length) return loopToBuild(f, play, "audit", blockers);
    return afterAuditPassed(f, confirmFixes(f, play, "audit", () => true));
  }
  if (play.stage === "plan") return awaitSuppressionLists(f, play) ?? moveOn(f, play);
  return moveOn(f, play);
}

/**
 * A list the plan applies and the client hasn't saved is for a person to supply, not for the planner to retry: the play waits, naming each `gw client suppression` command, and
 * goes on to Gate A once they all exist (no re-plan). Null when nothing is missing.
 */
function awaitSuppressionLists(f: Factory, play: PlayState): PlayState | null {
  const { missing } = planListsMissing(f, play);
  if (!missing.length) return null;
  return setStatus(
    f,
    play,
    "waiting_human",
    `The plan needs ${missing.length} suppression list${missing.length === 1 ? "" : "s"} ${play.client} hasn't saved: ${missing.map((n) => `gw client suppression ${play.client} ${n} --csv <file>`).join(" · ")}`.slice(0, 600),
  );
}

/** One play checked again after a list was saved: where it is now, and the lists it still waits on (none: the save released it). */
export interface ListRecheck {
  play: PlayState;
  missing: string[];
}

/**
 * After a suppression list is saved: each play of this client that waited on lists is checked again, and
 * goes on to Gate A once every list exists (no re-plan); otherwise it keeps waiting with what's left.
 */
export function releasePlaysWaitingOnLists(f: Factory, clientId: string): ListRecheck[] {
  return listPlays(f, clientId)
    .filter((p) => p.stage === "plan" && p.status === "waiting_human" && lastAttempt(p)?.outcome === "success")
    .map((p) => {
      const waiting = awaitSuppressionLists(f, p);
      return { play: waiting ?? moveOn(f, p), missing: waiting ? planListsMissing(f, p).missing : [] };
    });
}

/** After a list is saved: a function Clay holds for approval was submitted with the list as it was, so its message is written again. */
export function refreshPendingFunctions(f: Factory, clientId: string): PlayState[] {
  return listPlays(f, clientId).flatMap((p) => {
    const said = pendingFunction(f, p);
    return said && `Publish: ${said}` !== p.statusMessage ? [setStatus(f, p, "blocked", `Publish: ${said}`)] : [];
  });
}

/**
 * Audit passed (or a person accepted its findings): Gate B. The plan's go-live edits (golive.md) are not
 * applied here: the draft stays as tested, and Publish applies them after Gate B approves.
 */
function afterAuditPassed(f: Factory, play: PlayState): PlayState {
  noteDraftSteps(f, play);
  return moveOn(f, play);
}

/** Gate B's approval doesn't cover what Publish would put live now: the person is asked again, on the same draft and with nothing published. */
function backToGateB(f: Factory, play: PlayState, why: string): PlayState {
  // The gate and the reason first, the approval after them: a gw killed in between comes back here (runStageHeld).
  const back = savePlay(f, { ...play, stage: "gate_b", status: "ready", statusMessage: why, askAgain: why });
  voidApproval(f, back, "B", why);
  noteDraftSteps(f, back);
  return openGate(f, back);
}

/** What one `gw accept` recorded: finding ids by what happened to them. */
export interface RulingOutcome {
  play: PlayState;
  /** Needs-a-human findings accepted as they are. */
  accepted: string[];
  /** Needs-a-human findings sent back to Build on the person's ruling. */
  sent: string[];
  /** Build-fixable failures, which go back to Build with any ruling: a ruling never waves them through. */
  buildFixable: string[];
  /** Needs-a-human findings a --fix left unruled (play.unruled): Verify or Audit stops on them again after Build. */
  pending: string[];
}

/**
 * A person rules on what a Verify or Audit stage stopped on (`gw accept`), in their name. Without `fix`, every
 * needs-a-human finding is accepted as it is. With `fix` (ids, or "all" for every needs-a-human finding), the
 * named findings go back to Build with the ruling, as one build loop, and every needs-a-human finding it doesn't
 * name stays unruled: it isn't accepted, it is kept in play.unruled, Verify or Audit stops on it again after Build
 * (even when its next run doesn't raise it), and Gate B refuses approval while it is there. A --fix can name a Build-fixable failure (a blocker at Audit, a failed
 * assertion Verify can fix): those go back to Build with any ruling anyway, so naming one rules on nothing a
 * person must decide. A `fix` naming an id the stage didn't raise as either, or a needs-a-human finding already
 * ruled on for this draft, or that finds no build loop left, is refused before anything is recorded. A ruling is a
 * person's: it is refused inside a stage session.
 */
export function acceptFindings(f: Factory, ref: PlayRef, d: { comment: string; by?: string; fix?: "all" | string[]; vouched?: Vouched }): PlayState {
  return acceptFindingsRuled(f, ref, d).play;
}

/** acceptFindings, with what it recorded for each finding (for the CLI's summary line). */
export function acceptFindingsRuled(f: Factory, ref: PlayRef, d: { comment: string; by?: string; fix?: "all" | string[]; vouched?: Vouched }): RulingOutcome {
  // Stage agents are denied gw accept (src/runner/headless.ts); this refuses it wherever the deny list doesn't reach.
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError("A ruling on what Verify or Audit stopped on must be made by a person outside a stage session: run gw accept from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.");
  }
  return hidingAddresses(f, ref, [d.comment], () => {
    refuseSecrets(d.comment, "--comment", d.vouched);
    refuseAdvice(d.comment, "--comment");
    return withPlayLease(f, ref, () => acceptFindingsLocked(f, ref, d));
  });
}

function acceptFindingsLocked(f: Factory, ref: PlayRef, d: { comment: string; by?: string; fix?: "all" | string[]; vouched?: Vouched }): RulingOutcome {
  const play = loadPlay(f, ref);
  assertNotRetired(play, "accept findings");
  if (play.status !== "manual" || (play.stage !== "verify" && play.stage !== "audit")) {
    throw new FactoryError(`${refString(play)} is ${play.stage} · ${play.status}; accept applies to a play that Verify or Audit stopped for a human`);
  }
  const title = stageDef(play.stage).title;
  const again = auditAgain(f, play);
  if (again) throw new FactoryError(`${again.why}. ${again.command.includes("--from") ? "To have Build write it again, and Verify and Audit run after it" : "Run Audit again"}: ${again.command}`);
  if (buildsFunction(play.deliverable) && lastAttempt(play)?.outcome !== "success") {
    throw new FactoryError("Function testing did not complete successfully; retry Verify instead of accepting invalid or missing test evidence.");
  }
  if (play.attempts.at(-1)?.outcome === "flawed" || (play.stage === "verify" && (!play.verifiedReportHash || play.verifiedReportHash !== reportHash(f, play)))) {
    throw new FactoryError(`${title} did not produce a valid unchanged report; retry the stage before ruling on findings`);
  }
  if (!d.comment.trim()) {
    throw new FactoryError(d.fix ? "Sending findings back to Build needs a comment: your ruling, which Build follows." : "Accepting findings needs a comment: what you accept and why.");
  }
  const settled = settledIds(f, play);
  const stopped = humanFindings(f, play).filter((x) => x.earlier || !settled.has(x.id));
  const repairable = buildFixableFindings(f, play);
  const snapshotId = snapshotOf(f, play)?.snapshotId ?? null;
  // A needs-a-human finding whose acceptance carried onto this draft (raised again unchanged) is already ruled on.
  const ruled = (x: HumanFinding) => (play.accepted ?? []).some((r) => r.stage === play.stage && r.finding === x.id && r.findingText === x.text && r.snapshotId === snapshotId);
  const named = d.fix === "all" ? stopped.filter((x) => !ruled(x)).map((x) => x.id) : [...new Set((d.fix ?? []).map((x) => x.trim().toUpperCase()).filter(Boolean))];
  if (d.fix) {
    if (!stopped.length && !repairable.length) throw new FactoryError(`${title} stopped on no finding, so --fix has nothing to send back to Build`);
    if (d.fix === "all" && !named.length) {
      throw new FactoryError(`${title} stopped on no needs-a-human finding waiting on a ruling, so --fix all has nothing to send back to Build${repairable.length ? ` (Build-fixable: ${repairable.map((x) => x.id).join(", ")}; name them to send them)` : ""}`);
    }
    const kinds = [
      stopped.length ? `needs a person: ${stopped.map((x) => x.id).join(", ")}` : "",
      repairable.length ? `Build-fixable: ${repairable.map((x) => x.id).join(", ")}` : "",
    ].filter(Boolean).join("; ");
    const unknown = named.filter((id) => !stopped.some((x) => x.id === id) && !repairable.some((x) => x.id === id));
    if (!named.length || unknown.length) {
      throw new FactoryError(`--fix takes all or ids of the findings ${title} raised (${kinds})${unknown.length ? `; ${unknown.join(", ")} isn't one` : ""}`);
    }
    const already = stopped.filter((x) => named.includes(x.id) && ruled(x));
    if (already.length) {
      throw new FactoryError(`${already.map((x) => x.id).join(", ")} ${already.length === 1 ? "is" : "are"} already ruled on for this draft: a person accepted ${already.length === 1 ? "it" : "them"} and ${title} raised ${already.length === 1 ? "it" : "them"} again unchanged. --fix sends only findings still waiting on a ruling, or Build-fixable ones.`);
    }
  }
  // Failures Build can fix go back to Build with the ruling, and a spent budget has nowhere to send them: refuse before anything is recorded.
  const fixable = openFixable(f, play);
  if (noBuildLoopLeft(f, play) && (fixable.length || d.fix)) {
    const name = refString(play);
    const spent = `${name} has no build loop left (${play.buildLoops} used, maxBuildLoops ${f.config.maxBuildLoops})`;
    const retry = `gw retry ${name} --from build for a fresh loop budget`;
    throw new FactoryError(
      fixable.length
        ? `${spent}, and ${title} still has failures Build could fix (${fixable.map((x) => x.split(":")[0]).join(", ")}): accepting would only send them back to a Build that can't run, and wave nothing through. Run ${retry}${stopped.length ? ", and rule on the needs-a-human findings if it stops on them again" : ""}.`
        : `${spent}, so --fix can't send findings back to Build. Accept them instead, or ${retry} and rule again when it stops.`,
    );
  }
  const by = d.by ?? process.env.USER ?? "human";
  requireSubstance(d.comment, d.fix ? "Your ruling" : "Accepting findings");
  refuseAddresses(f, play, addressRule(f, play), [d.comment], { nothing: d.fix ? "Nothing was sent back to Build" : "Nothing was accepted", again: sameCommand("accept", ref, `${d.fix ? ` --fix ${d.fix === "all" ? "all" : named.join(",")}` : ""}${goOnWords(d.vouched?.typed, "<…>")}`), vouched: d.vouched });
  const comment = d.comment.trim();
  // Only a finding the person named is ruled on: a --fix leaves every needs-a-human finding it doesn't name pending.
  const fixed = stopped.filter((x) => named.includes(x.id));
  const accepted = d.fix ? [] : stopped;
  const pending = d.fix ? stopped.filter((x) => !named.includes(x.id) && !ruled(x)) : [];
  const fixes = [...fixable, ...fixed.map(findingLine)];
  // A --fix always sends something back to Build (it names at least one finding): it never moves the play on toward Gate B.
  if (d.fix && !fixes.length) throw new FactoryError("--fix named nothing Build can be sent; nothing was recorded");
  const list = (head: string, xs: HumanFinding[]) => (xs.length ? `\n\n${head}\n${xs.map((x) => `- ${findingLine(x)}`).join("\n")}` : "");
  writeAtomic(
    join(playDir(f, play), "feedback", `accepted-${play.stage}-${Date.now()}.md`),
    `# Ruling at ${play.stage} by ${by}, ${nowIso()}\n\nStopped on: ${play.statusMessage ?? "(no message)"}\n\n${comment}${list("Accepted as they are:", accepted)}${list("Sent back to Build to fix:", fixed)}${list("Not ruled on (still waiting for a person; not accepted):", pending)}\n`,
  );
  appendEvent(
    f,
    ref,
    "note",
    {
      accepted: {
        stage: play.stage, by, comment, stoppedOn: play.statusMessage ?? null,
        accepted: accepted.map((x) => x.id), fixed: fixed.map((x) => x.id), buildFixable: repairable.map((x) => x.id), pending: pending.map((x) => x.id),
      },
    },
    play.stage,
  );
  const entry = (x: HumanFinding) => `${title} ${findingLine(x)} (${by}: ${comment})`;
  // Rulings are keyed by the snapshot they were made on, and a --fix is only "sent to Build" until a later passing run confirms it.
  const approvedPlan = loadApproval(f, play, "A")?.artifactHash;
  const plan = approvedPlan ? { plan: approvedPlan } : {};
  const filed = (x: HumanFinding) => ({ ...(x.area ? { area: x.area } : {}), ...(x.severity ? { severity: x.severity } : {}) });
  const rule = (x: HumanFinding): Ruling => ({ finding: x.id, stage: play.stage as Ruling["stage"], text: entry(x), findingText: x.text, ...filed(x), said: comment, by, snapshotId, ...plan });
  // A stop with no needs-a-human finding (a spent loop budget) is accepted as a whole, in the person's words.
  const acceptedNow = d.fix ? [] : stopped.length ? accepted.map(rule) : [{ finding: null, stage: play.stage as Ruling["stage"], text: `${play.stage}: ${comment}`, said: comment, by, snapshotId, ...plan }];
  // What --fix left unruled is kept until a person rules on it; whatever was ruled on now leaves the list.
  const same = (x: HumanFinding, u: Unruled) => u.stage === play.stage && (play.stage === "verify" ? x.id === u.finding : x.text === u.findingText);
  const fresh = pending.filter((x) => !x.earlier);
  const unruled = [
    ...(play.unruled ?? []).filter((u) => ![...accepted, ...fixed, ...fresh].some((x) => same(x, u))),
    ...fresh.map((x): Unruled => ({ finding: x.id, stage: play.stage as Unruled["stage"], findingText: x.text, ...filed(x), snapshotId })),
  ];
  const rulings = withRulings(play, { accepted: acceptedNow, sent: fixed.map((x) => ({ ...rule(x), state: "sent" as const, fixedAt: null })) });
  // Audit numbers its findings afresh each run, so a new F1 is another finding: accepting it leaves the old F1's ruling standing.
  const standing = (play.accepted ?? []).filter((r) => r.stage === "audit" && r.findingText && !rulings.accepted?.includes(r) && ![...accepted, ...fixed].some((x) => x.text === r.findingText));
  const cleared = savePlay(f, {
    ...play,
    ...rulings,
    ...(standing.length ? { accepted: [...standing, ...(rulings.accepted ?? [])] } : {}),
    unruled: unruled.length ? unruled : undefined,
    // Its Audit ran under an older gw, which kept no record: the person's ruling is on the files as they are.
    ...(play.stage === "audit" && !play.auditedHashes ? { auditedHashes: auditedHashes(f, play) } : {}),
  });
  const ruling = `A person ruled on what ${title} stopped on (${by}): ${comment}`;
  const outcome = (next: PlayState): RulingOutcome => ({
    play: next, accepted: accepted.map((x) => x.id), sent: fixed.map((x) => x.id), buildFixable: repairable.map((x) => x.id), pending: pending.map((x) => x.id),
  });
  if (play.stage === "verify") return outcome(fixes.length ? loopToBuild(f, cleared, "verify", fixes, ruling) : moveOn(f, cleared));
  // Nothing Build has to fix is on the list: no failure it can fix, and none a person named.
  const onlyRuled = !fixable.length && !repairable.some((x) => named.includes(x.id));
  return outcome(fixes.length ? loopToBuild(f, cleared, "audit", fixes, ruling, onlyRuled ? { ruled: true } : {}) : afterAuditPassed(f, cleared));
}

/**
 * A play an older Greenware left in its go-live pass (golive.md applied to the draft before Gate B). Go-live edits
 * now wait for Publish, so Build sets the draft back to its tested values, and Verify and Audit run again on it.
 */
function leaveOldGoLivePass(f: Factory, play: PlayState): PlayState {
  writeAtomic(
    join(playDir(f, play), "feedback", `golive-restore-${Date.now()}.md`),
    "# Restore the tested draft\n\nAn older Greenware applied golive.md to the draft before Gate B. Go-live edits now apply at Publish, after Gate B approves, and the draft must hold the tested values. Set every value golive.md changes back to its tested value (the left side of each edit), read each node back, and change nothing else.\n",
  );
  appendEvent(f, play, "note", { goLive: "left the pre-Gate B go-live pass; Build restores the tested values" }, play.stage);
  return savePlay(f, { ...play, stage: "build", goLive: undefined, testedDraft: undefined, ...letReportGo(f, play) });
}

/** A deterministic engine stage (no agent). */
function runSystemStage(f: Factory, ref: PlayRef, now: number, asked: boolean): PlayState {
  let play = loadPlay(f, ref);
  const from = markLedger(f, play.client);
  if (play.stage === "publish") {
    // A person's word to publish is for this run alone: whatever ends it, the next one is asked for again.
    if (play.publishGo) play = savePlay(f, { ...play, publishGo: undefined });
    // An approval that doesn't count is what runPublish says first. After an earlier publish, Clay is read before anything else is asked.
    const approved = isGateApproved(f, play, "B");
    // Only a value found in the draft counts as there, so an approval an older gw took is looked up first.
    const unread = approved ? readDraftValues(f, play, "publish") : null;
    if (unread) {
      const message = `Publish: gw couldn't read the draft to see whether it holds the values you gave (${unread}). gw published nothing now. Once Clay answers: gw retry ${refString(play)}`;
      const passing = clayTrouble(f, play, from);
      if (passing) return waitOrStop(f, play, { passing, message, now, from, ran: false });
      // Clay may not show the draft because it was deleted, and then reading it again gets nobody on.
      const r = withWayOn(f, play, { ok: false as const, error: message.replace(/^Publish: /, "") }, () => false);
      return setStatus(f, { ...play, ...(r.seen ? { publishSeen: r.seen } : {}) }, "blocked", `Publish: ${r.error}`);
    }
    const owed = approved ? publishStop(f, play)?.problem : undefined;
    if (owed && !earlierPublishes(f, play).workflowId) return setStatus(f, { ...play, publishSeen: undefined }, "blocked", `Publish: ${owed}. gw published nothing now`);
    play = setStatus(f, { ...play, began: { stage: play.stage, ledger: from } }, "running", play.deliverable === "one_off_search" ? "Running the approved search" : "Publishing the approved snapshot");
    const r = withWayOn(f, play, runPublish(f, play, { owed, unasked: !asked }), () => clayTrouble(f, play, from) !== null);
    if (!r.ok && r.seen) savePlay(f, { ...loadPlay(f, ref), publishSeen: r.seen });
    if (!r.ok && r.backToGateB) return backToGateB(f, { ...loadPlay(f, ref), ...settled }, r.error);
    // A refusal Clay gave stays on record until the play leaves with it: a read that fails in between answers nothing.
    if (!r.ok && !r.draft && !r.unclear) {
      play = { ...loadPlay(f, ref), ...(r.waits ? { refusalWaits: r.waits } : {}) };
      // One that may have reached Clay, or that running again wouldn't continue, stops with the message that says what to do.
      // So does one after Clay refused the draft: what is left then can be a person's to settle, and gw retry goes on from the refusal.
      const passing = r.final || play.refusalWaits || unknownWrite(f, play, from) ? null : r.passing ?? clayTrouble(f, play, from);
      return passing ? waitOrStop(f, play, { passing, message: `Publish: ${r.error}`, now, from, ran: false }) : setStatus(f, play, "blocked", `Publish: ${r.error}`);
    }
    if (play.refusalWaits) savePlay(f, { ...loadPlay(f, ref), refusalWaits: undefined });
    if (!r.ok && r.draft) return draftRefused(f, savePlay(f, { ...loadPlay(f, ref), ...settled }), r.draft);
    if (!r.ok) {
      // Kept for a person who reopens Gate B: Build then gets Clay's reasons beside their words.
      const at = loadPlay(f, ref);
      clayList(f, at, "publish", "a person decides what to do", r.unclear!);
      return setStatus(f, { ...at, publishRefused: refusedDraft(snapshotOf(f, at)!, r.unclear!) }, "blocked", `Publish: ${r.error}`);
    }
    refreshOwedDocs(f, ref);
    noteMadeInOps(f, loadPlay(f, ref));
    appendEvent(f, ref, "note", { published: true, version: r.versionNumber, ...(r.notes ? { notes: [...r.notes.lines, ...(r.notes.unsure ?? [])] } : {}) }, "publish");
    // What was asked is in the version that is live now, or was approved without it.
    return moveOn(f, savePlay(f, { ...loadPlay(f, ref), asked: undefined, buildStarts: undefined, publishRefused: undefined, liveNotes: r.notes, ...settled }));
  }
  return setStatus(f, play, "blocked", `${stageDef(play.stage).title} has no system handler`);
}

/** End a Build attempt that stopped on a person's to-do: the play is blocked with the to-do and what to do, once. */
function stopBlockedBuild(f: Factory, ref: PlayRef, run: Run, key: AttemptKey, stop: { message: string; key: string | null }, sessionId?: string): PlayState {
  const play = finishAttempt(f, ref, run, key, "blocked", [stop.message], sessionId);
  appendEvent(f, ref, "note", { buildBlocked: { todo: stop.key } }, "build");
  return setStatus(f, play, "blocked", stop.message);
}

/** Verify's report isn't the one its checks passed: Gate B refuses it, whatever Audit says of the draft. A play from an older gw has no record. */
function reportMoved(f: Factory, play: PlayState): boolean {
  if (play.deliverable !== "workflow" || !play.verifiedReportHash || !readSnapshot(f, play).snap) return false;
  try {
    return reportHash(f, play) !== play.verifiedReportHash;
  } catch {
    return true;
  }
}

/** Has Verify write its report again before Audit is paid for. By itself once: each time runs the tests again, so when the new report is changed too, a person looks first. */
function backToVerify(f: Factory, play: PlayState): PlayState {
  const since = play.attempts.slice(play.attempts.map((a) => a.stage !== "verify" && a.stage !== "audit").lastIndexOf(true) + 1);
  const again = since.filter((a) => a.stage === "verify" && a.outcome === "success").length > 1;
  // What failed before is read while the hash still shows that this report isn't the accepted one.
  const next: PlayState = { ...play, stage: "verify", ...letReportGo(f, play) };
  const why = "verification.json changed after Verify's checks passed, so Gate B couldn't be approved on it";
  return again
    ? setStatus(f, next, "blocked", `Verify: ${why}, and it isn't the first time. Find out what writes to it, such as an agent left open in another pane. Then have Verify test the draft again, and Audit after it: gw retry ${refString(play)}`)
    : setStatus(f, next, "ready", `Back to Verify: ${why}`);
}

/** Trailing consecutive flawed attempts of the current stage (its retry budget for this visit). */
function trailingFlawed(play: PlayState): number {
  let n = 0;
  for (let i = play.attempts.length - 1; i >= 0; i--) {
    const a = play.attempts[i]!;
    if (a.stage === play.stage && a.outcome === "interrupted") continue; // a killed run isn't a failed one
    if (a.stage !== play.stage || a.outcome !== "flawed") break;
    n++;
  }
  return n;
}

/**
 * The attempt this failure repeats, or null. An attempt is handed the previous attempt's validation errors; when it
 * fails with exactly those errors again (in any order), the fix changed nothing the checks read, and another attempt
 * would run on the same inputs (GitHub #163). The play stops instead of spending it.
 */
function repeatsLastFailure(play: PlayState, errors: string[]): number | null {
  const ran = play.attempts.filter((a) => a.stage === play.stage && a.outcome !== "interrupted");
  const previous = ran.at(-2); // ran.at(-1) is the attempt that just failed
  if (previous?.outcome !== "flawed" || !errors.length) return null;
  const key = (list: string[]) => JSON.stringify([...list].sort());
  return key(previous.errors) === key(errors) ? previous.attempt : null;
}

/** Whether this is the stage that writes the play's decisions, so what its agent left in needs-ruling.md is settled with it. */
const asksHere = (play: PlayState) => play.stage === (buildsFunction(play.deliverable) ? "spec" : "plan");

/** Write needs-ruling.md for the plan as it is now, and keep all the planner wrote there itself: in the signed state first, so no crash loses it. */
function settleRulingFile(f: Factory, play: PlayState): { play: PlayState; found: boolean } {
  const dir = playDir(f, play);
  const aside = putAside(dir, play.deliverable, play.planAsks);
  const found = aside !== play.planAsks?.aside;
  const save = (planAsks: PlayState["planAsks"]) => savePlay(f, { ...loadPlay(f, play), planAsks });
  if (found) {
    save({ wrote: play.planAsks?.wrote ?? [], aside });
    appendEvent(f, play, "note", { message: `The planner wrote needs-ruling.md itself; its text is in ${PLANNER_FILE}, and Gate A shows it` }, play.stage);
  }
  return { play: save(renderDecisions(dir, play.deliverable, aside)), found };
}

export interface RunStageOptions {
  runner?: Runner;
  onEvent?: StageContext["onEvent"];
  /** Abort to stop the run: the stage agent is killed and its attempt recorded as `interrupted`. */
  signal?: AbortSignal;
  /** For tests: the clock the waits are planned by (default: the machine's). */
  clock?: Pick<Clock, "now">;
  /** For a driver nobody told to go on (wait-out.ts): `advance` asks it once it holds the lease, and leaves the play alone on false. */
  mayGoOn?: (play: PlayState) => boolean;
  /** Told what the run changed in the play's own files before its stage started. */
  say?: (line: string) => void;
}

const clockNow = (opts: RunStageOptions): number => (opts.clock ?? systemClock).now();

/**
 * Run the current stage once (one attempt) and apply the transition, holding the play's lease. Throws
 * PlayBusyError when another live process runs the play.
 */
export async function runCurrentStage(f: Factory, ref: PlayRef, opts: RunStageOptions = {}): Promise<PlayState> {
  const before = loadPlay(f, ref);
  assertNotRetired(before, "run");
  const inspected = before.status === "running" ? inspectRun(f, before) : undefined;
  const run = startRun(f, ref, opts.signal);
  try {
    const found = loadPlay(f, ref);
    const play = carryOnIfDead(f, found, inspected);
    if (found.status === "running" && play.status !== "ready") return play;
    try {
      return await runStageHeld(f, ref, opts, run);
    } catch (e) {
      return blockOnEngineError(f, ref, run, e, clockNow(opts));
    }
  } finally {
    run.lease.release();
  }
}

/** A v0.9.0 contract can't pass Verify: stop the play before it spends anything, naming the Spec rerun. Null when the play is fine. */
function holdLegacyContract(f: Factory, play: PlayState): PlayState | null {
  const ids = assertionsWithoutPathNode(f, play);
  return ids ? setStatus(f, play, "blocked", legacyContractMessage(f, play, ids)) : null;
}

/**
 * A golive.md Publish can't apply (one an older Greenware planned as notes) stops the play before any stage runs,
 * including Build's pass that leaves the old go-live pass: only a new plan fixes it (ORCHID-338). Null when fine.
 */
function holdOldGoLive(f: Factory, play: PlayState): PlayState | null {
  const problem = goLiveNeedsReplan(f, play);
  if (!problem) return null;
  return setStatus(f, play, "blocked", goLiveReplanMessage(play, problem, { held: true }));
}

/** Why this stage can't run here: what it has to act on is a mark, not the value. */
async function valuesLeftOut(f: Factory, play: PlayState): Promise<string | null> {
  const ref = refString(play);
  const dir = playDir(f, play);
  if (play.stage === "spec" || play.stage === "plan") {
    const { missing } = wholeTargets(dir);
    if (missing) return `${missing}. Copy plays/${ref}/.greenware/${TARGETS_FILE} and .greenware/secret from the machine that ran Research, then gw retry ${ref}. Or run Research again here: gw retry ${ref} --from research`;
    await ensureWorkspaceFacts(f, play.client);
    const lost = lostRecipes(f, play.client);
    if (lost) {
      const forget = lost.keys.map((key) => `gw client audience forget ${play.client} ${key}`).join(", then ");
      return `${lost.why}. ${lost.live ? `Read them from Clay: gw client refresh ${play.client}, then gw retry ${ref}. If that doesn't bring them back, drop the recipe` : `Clay can't give them either: ${play.client}'s workspace has no Audiences now. Copy .greenware/filters/ from the machine that recorded it, or drop the recipe`}: ${forget}, then gw retry ${ref}`;
    }
  }
  const marked = play.stage === "build" ? markedPlanErrors(dir).map((e) => e.split(" ")[0]) : [];
  return marked.length ? `${marked.join(", ")} ${marked.length === 1 ? "holds" : "hold"} "[hidden-by-greenware: …]" where Build needs the value itself. Plan again: gw reopen ${ref} --gate A --comment "<the values the marks stand for>"` : null;
}

/** Where a stage reads whom the play's audiences leave out: the committed files only count them. */
const wholeTargetsPrompt = (dir: string, stage: StageId) =>
  stage === "research" || !wholeTargets(dir).whole ? "" : `\n\n## Who the audiences leave out\n\n\`${AUDIENCES_FILE}\` and \`research.md\` can be committed, so where a filter names people or companies they say \`[hidden-by-greenware: …]\` and a count. The whole filters are in \`.greenware/context/research/${AUDIENCES_FILE}\`. When you write or build an audience, use those values exactly, every one of them. A placeholder is never a value: a plan that holds one is refused.\n`;

/** What the engine knows about this play that a stage needs beside its prompt: owed settings, test rows, settled rulings. */
/** What a play that went back to Plan by itself needs of every plan after it. */
function replannedPrompt(play: PlayState): string {
  if (!play.replanned) return "";
  const nobody = nobodySends(play.replanned.errors);
  if (nobody.length) return `\n\n## Why this plan is written again\n\nThe person had approved this plan, and Build couldn't finish on it: its table gives steps to \`nobody\` that can reach somebody. Greenware sent it back, not the person. Keep everything else as they approved it, and ask them nothing they have already answered. For each step below, either plan it with what only reads (say in \`## Primitives\` which action), or write in "Who gets it" who or what gets something from it. When any step reaches somebody, every saved opt-out list needs its step and rule before it. What the check said:\n\n${nobody.map((x) => `- ${x.error}`).join("\n")}\n`;
  return `\n\n## Why this plan is written again\n\nThe person had approved this plan, and no Build could finish on it: golive.md didn't say how what it holds off in tests is switched on after Gate B. Greenware sent it back, not the person. Keep everything else as they approved it, and ask them nothing they have already answered. Write golive.md so that its edits open each of these, and make plan.md agree with it. What the check said:\n\n${play.replanned.errors.map((e) => `- ${e.split(". A person runs: ")[0]}`).join("\n")}\n`;
}

function stageAddendum(f: Factory, play: PlayState): string {
  const dir = playDir(f, play);
  if (play.stage === "verify" || play.stage === "audit") {
    // A signal trigger's rows are the events the engine already added (made-events.ts); the agent adds the others.
    const signals = play.stage === "verify" && needsSignalEvents(f, play) ? (loadPrereqs(dir)?.triggers ?? []).filter((t) => t.type === SIGNAL_EVENT_TRIGGER).map((t) => t.name) : [];
    const rows = play.stage === "verify" && play.deliverable === "workflow" ? testRowsPrompt(testRowsFor(f, play).filter((x) => !signals.includes(x.trigger)), "verify") + madeEventsPrompt(f, play) : "";
    return (play.stage === "verify" ? confirmGuide(f, play) + samplePrompt(f, play) + failedPrompt(f, play) : "") + rows + keptSignalsPrompt(f, play) + settledPrompt(settledItems(f, play), play.stage);
  }
  if (play.stage === "document") {
    const tested = testedOnMade(f, play);
    const owed = owedTodos(f, play);
    const confirmed = confirmedLines(f, play, { published: true });
    return [
      confirmed.length ? `\n\n## What was confirmed\n\n${confirmed.map((l) => `- ${l}`).join("\n")}\n\nGreenware puts these lines at the top of deliverables/README.md itself. Don't write that section, and never say more than it does: a step test ran one step alone on made-up inputs, so it is never a test on real records.\n` : "",
      tested ? `\n\n## What this was tested on\n\nThis workflow was ${tested}.${tested.startsWith("not") ? "" : " Those events were made, not observed."} Put these words in deliverables/README.md exactly: "${tested}". Never call them real events.\n` : "",
      keptSignalsPrompt(f, play),
      owed.length ? `\n\n## Still open, for a person\n\n${owed.map((x) => `- \`${x.key}\`: ${x.what}. Until then: ${x.without}.`).join("\n")}\n\nGreenware adds these to the end of README.md itself, with their commands. Don't write that section, and never write that one of them is done.\n` : "",
    ].join("");
  }
  if (asksHere(play)) return asidePrompt(play.deliverable, play.planAsks?.aside) + replannedPrompt(play);
  if (play.stage !== "build" || play.deliverable !== "workflow") return "";
  const settings = playSettings(f, play);
  const parts: string[] = [];
  if (settings.length) {
    writeAtomic(join(dir, SETTINGS_FILE), settingsCode(settings));
    parts.push(
      `\n\n## Values a person owes\n\n${settings.map((s) => `- \`${s.name}\` (${s.kind}${s.required ? "" : ", optional"}): ${s.what}. ${s.value === null ? "Empty: only they can supply it" : "Supplied"}`).join("\n")}\n\n` +
      `Greenware wrote \`${SETTINGS_FILE}\` in the play folder. Create one code step named exactly \`${SETTINGS_NODE}\` with that code unchanged and this outputSchema: \`${JSON.stringify(settingsOutputs(settings))}\`. The engine compares it with the draft.\n`,
    );
  }
  const later = readAsLaunch(f, play).filter((x) => !x.done && !x.setting);
  if (later.length) {
    parts.push(`\n\n## Not done yet, and not a reason to stop\n\nThe plan put these before Build, but they are due before go-live. Build without them: guess nothing, and end a row that needs one as held, with the reason.\n\n${later.map((x) => `- \`${x.key}\`: ${x.what}`).join("\n")}\n`);
  }
  return parts.join("") + keptSignalsPrompt(f, play) + testRowsPrompt(testRowsFor(f, play), "build");
}

/** Write the play's test rows, and keep what Greenware invented on file: a replan writes others, and the old ones stay in Clay. */
function testRowsFor(f: Factory, play: PlayState): TestRowFile[] {
  const dir = playDir(f, play);
  rememberInvented(f, play, dir);
  return writeTestRows(dir, suppliedNames(f, play));
}

/** The engine's words for the made events Verify cited, or null when it cited none. */
function testedOnMade(f: Factory, play: PlayState): string | null {
  const file = join(playDir(f, play), "verification.json");
  const rec = loadMadeEvents(f, play);
  if (play.deliverable !== "workflow" || !rec || !existsSync(file)) return null;
  const { runs } = readJson(file, Verification);
  if (rec.source === "none" && !runs.length) return "not tested on any signal event";
  return madeEventsText(f, play, runs.map((r) => r.rowId));
}

/** The operator docs say what the workflow was tested on in the engine's words, so made events never read as observed ones. */
function madeEventDocErrors(f: Factory, play: PlayState): string[] {
  const tested = testedOnMade(f, play);
  if (!tested) return [];
  const readme = readFileSync(join(playDir(f, play), "deliverables", "README.md"), "utf8").replace(/\s+/g, " ");
  return readme.toLowerCase().includes(tested.toLowerCase()) ? [] : [`deliverables/README.md must say the workflow was "${tested}"${tested.startsWith("not") ? "" : ": those events were made, not observed"}`];
}

const suppliedNames = (f: Factory, play: PlayState): Set<string> => new Set(playSettings(f, play).filter((s) => s.value !== null).map((s) => s.name));

function testRowsPrompt(files: readonly TestRowFile[], stage: "build" | "verify"): string {
  if (!files.length) return "";
  const list = files.map((x) => `- trigger \`${x.trigger}\`: \`${x.file}\`, ${x.rows} row${x.rows === 1 ? "" : "s"}${x.from === "person" ? ` the person supplied (from \`${x.csv}\`)` : ""}`).join("\n");
  return `\n\n## Test rows\n\n${list}\n\n${stage === "build"
    ? "Greenware wrote these; ask nobody for a test file. They show the inputs the trigger must accept and where each row should end."
    : "Load each file with `gw clay workflows test-data add <wf> --trigger <id> --rows <file>` and run its rows. Each label says where the row should end. Rows Greenware wrote are invented: run them last, after every real row has finished. They show what the draft does, and a verdict only they support is `unverified`, never `passed`."}\n`;
}

/**
 * What Build left undone, read from the draft in Clay: every value a person owes is an empty, held setting
 * (settingsGraphErrors), every step known to write or send is held off in a test (ungatedWrites), and golive.md opens
 * every live-run gate (neverLiveErrors). In a function too, no step makes a record's link on Salesforce's sign-in page
 * (loginLinkErrors).
 */
function draftErrors(f: Factory, play: PlayState): string[] {
  const workflowId = play.deliverable === "workflow" || buildsFunction(play.deliverable) ? snapshotOf(f, play)?.workflowId : undefined;
  if (!workflowId) return [];
  const settings = playSettings(f, play);
  const read = (args: string[]) => clayx(args, { factory: f, client: loadClient(f, play.client), stage: "build", play, mode: f.config.clay });
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  if (graph.exitCode !== 0) {
    throwIfClayUnavailable(graph);
    return [`Greenware could not read the draft's graph to check what a test of it would write (exit ${graph.exitCode})`];
  }
  const links = loginLinkErrors(graph.json);
  if (play.deliverable !== "workflow") return links;
  const facts = draftFacts(f, play, (args) => {
    const r = read(args);
    return answerOf(r);
  });
  const edits = goLiveEdits(f, play);
  const planned = typeof edits === "string" ? [] : edits; // a golive.md that can't be read has its own error
  return [...links, ...(settings.length ? settingsGraphErrors(graph.json, settings) : []), ...ungatedWrites(graph.json, facts, listensToSignal(f, play), planned), ...neverLiveErrors(graph.json, facts, planned)];
}

/** A passing verdict can't rest on rows Greenware invented, however they reached Clay (a CSV upload would make them look real). */
function inventedRowErrors(f: Factory, play: PlayState): string[] {
  const { verdicts } = readJson(join(playDir(f, play), "verification.json"), Verification);
  const rows = datasetRows(f, play);
  const uploaded = new Set(rows.filter((r) => r.origin === "csv").map((r) => r.id));
  if (!verdicts.some((x) => x.status === "passed" && x.rowIds.some((id) => uploaded.has(id)))) return [];
  return inventedRows(playDir(f, play), rows, verdicts, rememberedInvented(f, play));
}

/** The stages that work on the draft Build recorded in snapshot.json. */
const AFTER_BUILD: ReadonlySet<StageId> = new Set(["verify", "audit", "publish", "document"]);

/** Document found the published workflow deleted in Clay: the record that it is live goes, and the play waits at Publish for a person. */
function unpublishDeleted(f: Factory, play: PlayState, workflowId: string): PlayState {
  for (const file of ["published.json", "ops.md"]) rmSync(join(playDir(f, play), file), { force: true });
  return setStatus(f, { ...play, stage: "publish", wentLive: undefined }, "blocked", deletedOnceLive(play, workflowId));
}

async function runStageHeld(f: Factory, ref: PlayRef, opts: RunStageOptions, run: Run): Promise<PlayState> {
  let play = tryNow(f, loadPlay(f, ref));
  // Before anything reads the plan: a damaged file would be taken for an old or a changed one.
  const stuck = putBackApproved(f, play, opts.say);
  if (stuck) return setStatus(f, play, "blocked", stuck);
  const held = holdLegacyContract(f, play) ?? holdOldGoLive(f, play);
  if (held) return held;
  if (play.goLive === "applying") play = leaveOldGoLivePass(f, play);
  const def = stageDef(play.stage, play.deliverable);
  if (def.gate) return play.askAgain ? backToGateB(f, play, play.askAgain) : openGate(f, play);
  if (!def.implemented) return setStatus(f, play, "blocked", `${def.title} is not implemented yet`);
  // Everything after Gate A runs only on an engine-signed approval of the unchanged spec, contract and plan.
  const order = pipelineFor(play.deliverable).map((p) => p.id);
  if (order.includes("gate_a") && order.indexOf(play.stage) > order.indexOf("gate_a") && !isGateApproved(f, ref, "A")) {
    return setStatus(f, play, "blocked", gateApprovalProblem(f, ref, "A"));
  }
  // Environmental stops before any attempt is spent: this process outlived `gw update` (GitHub #194), or a live
  // factory's Clay CLI no longer matches the reviewed pin (GitHub #190).
  const skew = engineSkew();
  if (skew) return setStatus(f, play, "blocked", staleEngineMessage(skew));
  if (f.config.clay === "live") {
    const pin = clayPinProblem();
    if (pin) return setStatus(f, play, "blocked", `${def.title} blocked (environment): ${pin}`);
  }
  // Approved by a gw that let a list through: whom the audience leaves out isn't known, so nothing is built, tested or
  // published with it. A play whose publish was already sent to Clay finishes, since its plan can't be reopened.
  const listed = listedAfterGateA(f, play);
  if (listed) return setStatus(f, play, "blocked", listed.message);
  // A plan from an older gw that no Build can finish on goes back before one is spent on it, as it would after (below).
  const never = existsSync(join(playDir(f, play), RECHECK_FILE)) ? null : planNeverLive(f, play);
  const again = never && replanByItself(f, ref, `${unsaid(plannedUnder(f, play, "plan"))} Plan wrote it again; your earlier answers are kept.`, [never]);
  if (again) return again;
  // The signals Gate A approved are created paused by the engine before Build's agent runs (and only then): a signal
  // that isn't confirmed paused and recorded stops the play here, with what the person does, and Build doesn't run.
  if (play.stage === "build" && play.deliverable === "workflow") {
    let stop: string | null;
    const from = markLedger(f, play.client);
    try {
      stop = createApprovedSignals(f, ref);
    } catch (e) {
      if (!(e instanceof FactoryError)) throw e;
      stop = `${SIGNAL_STOP}${e.message}`;
    }
    play = loadPlay(f, ref);
    // A create that may have reached Clay stops with the message that says how to settle it.
    const passing = stop && !unknownWrite(f, play, from) ? clayTrouble(f, play, from) : null;
    if (stop && passing) return waitOrStop(f, play, { passing, message: stop, now: clockNow(opts), from, ran: false });
    if (stop) return setStatus(f, play, "blocked", stop);
    // What only a person can put right is asked of Clay and setup.json, not of an agent: no attempt, no model call.
    const missing = existsSync(join(playDir(f, play), RECHECK_FILE)) ? null : buildStopBeforeAgent(f, play);
    if (missing) {
      appendEvent(f, ref, "note", { buildBlocked: { todo: missing.key, agentRan: false } }, "build");
      return setStatus(f, play, "blocked", missing.message);
    }
  }
  // Build copies the saved lists into its steps: in the form this gw checks for, whichever gw saved them.
  if (play.stage === "build") refreshListCode(f, play.client);
  if (AFTER_BUILD.has(play.stage)) {
    // Every one of these reads the draft Build recorded: another play's, or another version's, is never read for it.
    const { problem } = readSnapshot(f, play);
    if (problem) return setStatus(f, play, "blocked", snapshotMismatch(f, play, problem));
  }
  if (play.stage === "verify" || play.stage === "audit") {
    // Before anything is paid for: Audit can't pass without it, and neither stage writes it.
    const gone = buildFileGone(f, play);
    if (gone) return setStatus(f, play, "blocked", `${def.title}: ${buildFileStop(gone)}`);
  }
  takeOffNeeded(f, play);
  if (def.system) {
    // Before it waits for its turn: another play's publish can take longer than the person's word stands.
    const asked = personSaidGo(play);
    const system = () => {
      run.lease.heartbeat(); // a system stage runs synchronously: start it with a fresh heartbeat
      return runSystemStage(f, ref, clockNow(opts), asked);
    };
    return play.deliverable === "workflow" ? publishInTurn(f, play, { signal: run.signal, held: () => run.lease.held() }, system) : system();
  }

  // No agent plans or builds from a value Greenware left out: it could write to someone who opted out.
  const unread = await valuesLeftOut(f, play);
  if (unread) return setStatus(f, play, "blocked", unread);

  const recheck = takeRecheck(f, play);
  if (play.stage === "verify" && play.deliverable === "workflow" && !recheck) {
    // Retrying Verify can't mend a draft Clay refuses, so it goes to Build before an attempt is spent.
    const refused = draftErrorsBeforeVerify(f, play);
    if (refused.length) return loopToBuild(f, play, "verify", refused);
  }
  if (play.stage === "build" && !recheck && startOwed(play)) {
    try {
      play = recordBuildStart(f, play);
    } catch (e) {
      if (!(e instanceof ClayUnavailableError)) throw e;
      return setStatus(f, play, "blocked", `Build hasn't started: gw reads the draft first, to say at Gate B what Build changed, and Clay didn't answer (${e.message})`);
    }
  }
  if (play.stage === "audit" && reportMoved(f, play)) return backToVerify(f, play);
  const prior = play.attempts.filter((a) => a.stage === play.stage);
  const attempt = prior.length + 1;
  const lastRan = prior.filter((a) => a.outcome !== "interrupted").at(-1);
  let previousErrors = lastRan?.outcome === "flawed" ? lastRan.errors : [];
  const runner = opts.runner ?? createRunner(f);
  const key: AttemptKey = { runId: run.runId, stage: play.stage, attempt };
  const attemptStartedAt = nowIso();
  const from = markLedger(f, play.client);
  const totalAttempt = play.attemptSeq + 1;
  const selfStart = procStartTime(process.pid);
  const settings = agentSettings(f, stageAgent(play.stage));
  const attemptStamp = {
    engine: VERSION,
    promptHash: null as string | null,
    model: settings.model.value ?? null,
    effort: settings.effort.value ?? null,
    clayVersion: knownClay.version,
    mode: f.config.clay,
    workspaceId: loadClient(f, play.client).clayWorkspaceId ?? null,
  };

  // What an earlier visit said about its own feedback is no answer to this one's.
  if (play.stage === "build" && !recheck && !trailingFlawed(play)) dropRetestOnly(playDir(f, play));
  // Before the attempt is on record: one killed in between must not look like a run that already dated the files.
  const stamped = recheck || !REWRITE_STAGES.includes(play.stage) ? new Map<string, string>() : stampOutputs(playDir(f, play), outputsToRewrite(f, play, def.outputs));
  play = savePlay(f, {
    ...play,
    // In the write that opens the attempt: from here on Build changes the draft that report was about, or Verify the report.
    failedChecks: earlierFailures(f, play),
    attempts: [
      ...play.attempts,
      { stage: play.stage, attempt, startedAt: attemptStartedAt, ...(recheck ? { wroteFrom: recheck.startedAt } : {}), ledger: from, errors: [], runner: runner.name, engine: VERSION, stamp: attemptStamp, runId: run.runId, owner: { pid: process.pid, host: hostName(), bootId: bootId(), ...(selfStart ? { start: selfStart } : {}) } },
    ],
    attemptSeq: totalAttempt,
    // What an earlier Audit passed says nothing once one of the stages it rests on runs again.
    ...(["build", "verify", "audit"].includes(play.stage) ? { auditedHashes: undefined } : {}),
    ...(play.stage === "build" && play.spend.buildTestPending ? { spend: { ...play.spend, buildTestPending: undefined } } : {}),
  });
  const round = play.stage === "clarify" ? ` round ${play.clarifyRounds + 1} of ${f.config.maxClarifyRounds}` : "";
  play = setStatus(f, play, "running", `${def.title}${round} (attempt ${attempt} of this visit, ${totalAttempt} total)`);
  appendEvent(f, ref, "stage.started", { attempt, totalAttempt, runner: runner.name, engine: VERSION }, play.stage);
  /** End this attempt on something that passes with time: no retry is used, and the stage starts again by itself (wait-out.ts). */
  let agentRan = false;
  const waitOut = (passing: Passing, message: string, sessionId?: string, kept?: (p: PlayState, waits: boolean) => void) =>
    waitOrStop(f, play, { passing, message, now: clockNow(opts), from, ran: agentRan && !kept, kept, finish: (outcome) => finishAttempt(f, ref, run, key, outcome, [message], sessionId) });

  // A machine whose agent settings or version would let a stage out of its rules doesn't run it (src/runner/harness.ts).
  // Nor does a play whose workbook snapshot isn't the one the engine wrote: every stage takes the logic from it.
  const problem = workbookProblem(playDir(f, play), play) ?? (recheck ? null : harnessProblem(f.config.runner, def.title, refString(play), f.root));
  if (problem) {
    play = finishAttempt(f, ref, run, key, "blocked", [problem]);
    return setStatus(f, play, "blocked", problem);
  }
  if (["plan", "build", "verify"].includes(play.stage) && (play.deliverable === "workflow" || play.deliverable === "function")) {
    // A damaged opt-out list can't be applied or said to be: a person saves it again before anything is spent.
    const [damaged] = listProblems(f, play.client);
    if (damaged) {
      const said = `${damaged.text}, then gw retry ${refString(play)}`;
      play = finishAttempt(f, ref, run, key, "blocked", [said]);
      return setStatus(f, play, "blocked", said);
    }
  }
  if (play.stage === "verify" && play.deliverable === "workflow") {
    // A signal trigger has no test rows of its own: the engine makes its events, so nobody has to (ORCHID-739).
    let problem: string | null;
    try {
      problem = addMadeEvents(f, play);
    } catch (e) {
      const why = (e as Error).message;
      problem = why.startsWith(MADE_EVENTS_STOP) ? why : `${MADE_EVENTS_STOP}${why}. gw retry ${refString(ref)} tries again`;
    }
    if (problem) {
      play = finishAttempt(f, ref, run, key, "blocked", [problem]);
      return setStatus(f, play, "blocked", problem);
    }
  }
  if (play.stage === "build") {
    // Said before anything is spent: without the list every handoff would be held, and nobody would know why.
    const problem = repsMissing(f, play);
    if (problem) {
      play = finishAttempt(f, ref, run, key, "blocked", [problem]);
      return setStatus(f, play, "blocked", problem);
    }
  }
  let oldRows = "";
  if (play.stage === "verify" && !recheck) {
    try {
      oldRows = oldRowsPrompt(settleOldRows(f, play));
    } catch (e) {
      // The rows stay in doubt, which only ever counts against them.
      appendEvent(f, ref, "note", { oldTestRows: { error: (e as Error).message } }, play.stage);
    }
  }
  if (asksHere(play) && !recheck) {
    // What an attempt that never finished, or an older gw, left in needs-ruling.md is settled before the agent sees it.
    // An older gw told the planner to delete the file, which it can't.
    previousErrors = previousErrors.filter((e) => !/^needs-ruling\.md is(?:n't what| written by)/.test(e));
    play = settleRulingFile(f, play).play;
  }
  // Whatever happened to the files since the last stage ended, this one reads what the person agreed to.
  const { kept, changed } = keptBefore(f, play);
  if (changed.length) appendEvent(f, ref, "note", { agreedPutBack: changed.map((x) => `${x.what}: ${x.how}`) }, play.stage);
  await ensureWorkspaceFacts(f, play.client);
  if (play.stage === "research" && !recheck) {
    // Research starts from the audience map, so what changed since a person agreed it is flagged first (ORCHID-746).
    const map = await recheckAudienceMap(f, play.client);
    const warnings = map ? audienceMapWarnings(map).length : 0;
    // git takes the log, and a warning can name whoever opted out: Gate A shows them.
    if (warnings) appendEvent(f, ref, "note", { audienceMap: audienceMapNote(warnings, play.client) }, play.stage);
  }
  // Read before the copy its agent reads, so a decision that lands in between is named at the gate, never missed.
  const decided = decidedAtStart(f, play, recheck !== undefined);
  const dirs = prepareStageContext(f, play, { includeGold: play.stage === "verify" });
  if (play.stage === "verify") play = savePlay(f, { ...ownedPlay(f, ref, run, key), testSample: startSample(f, play), gateFeedback: stillProven(f, play) });
  const prompt = renderStagePrompt(f, play, play.stage, previousErrors, dirs) + stageAddendum(f, play) + repsPrompt(f, play) + wholeTargetsPrompt(playDir(f, play), play.stage) + oldRows;
  const promptHash = sha256([prompt]);
  {
    const cur = ownedPlay(f, ref, run, key);
    const idx = findAttempt(cur, key);
    if (idx >= 0) {
      const attempts = [...cur.attempts];
      const entry = attempts[idx]!;
      attempts[idx] = { ...entry, stamp: { ...(entry.stamp ?? attemptStamp), promptHash } };
      play = savePlay(f, { ...cur, ...decided, attempts });
    }
  }
  const ctx: StageContext = {
    factory: f,
    play,
    stage: play.stage,
    dir: playDir(f, play),
    attempt,
    previousErrors,
    prompt,
    model: settings.model.value,
    effort: settings.effort.value,
    env: stageEnv(f, play),
    onEvent: (type, data) => {
      appendEvent(f, ref, type, data, play.stage);
      opts.onEvent?.(type, data);
    },
    setAttention: (message) => {
      if (!run.lease.held()) return; // superseded: this run no longer writes the play
      const cur = loadPlay(f, ref);
      savePlay(f, { ...cur, attention: message ?? undefined });
      appendEvent(f, ref, "note", { attention: message }, cur.stage);
    },
    updateHerdr: (patch) => {
      if (!run.lease.held()) return;
      const cur = loadPlay(f, ref);
      savePlay(f, { ...cur, herdr: { ...cur.herdr, ...patch } });
    },
    signal: run.signal,
    onChildPid: (pid) => {
      if (!run.lease.held()) return;
      const cur = loadPlay(f, ref);
      const i = findAttempt(cur, key);
      if (i < 0 || cur.attempts[i]!.endedAt) return;
      const attempts = [...cur.attempts];
      const childStart = procStartTime(pid);
      attempts[i] = { ...attempts[i]!, childPid: pid, ...(childStart ? { childStart } : {}) };
      savePlay(f, { ...cur, attempts });
    },
    timeoutMs: f.config.agents.stageTimeoutMs,
  };

  if (play.stage === "verify") {
    try {
      const testDataRows = Array.from(verifyRows(f, play), ([id, origin]) => ({ id, origin }));
      const attempts = [...play.attempts];
      attempts[attempts.length - 1] = { ...attempts.at(-1)!, testDataRows };
      play = savePlay(f, { ...play, attempts, verifiedReportHash: undefined });
      ctx.play = play;
    } catch (e) {
      const message = (e as Error).message;
      const passing = passingOf(e);
      if (passing) return waitOut(passing, message);
      play = finishAttempt(f, ref, run, key, "blocked", [message]);
      return setStatus(f, play, "blocked", message);
    }
  }
  if (play.stage === "document" && play.deliverable === "workflow") {
    // The operator docs describe the audience the published workflow runs on, read from Clay now, not the plan's.
    const { snap, problem } = readSnapshot(f, play);
    const why = problem
      ? snapshotMismatch(f, play, problem)
      : snap
      ? recordDocumentAudiences(f, play, (args) => clayx(args, { factory: f, client: loadClient(f, play.client), stage: "document", play, mode: f.config.clay }), snap.workflowId)
      : "Document needs the published workflow's id, but snapshot.json is missing";
    const passing = why && clayTrouble(f, play, from);
    if (why && passing) return waitOut(passing, why);
    if (why) {
      play = finishAttempt(f, ref, run, key, "blocked", [why]);
      if (snap && isDeleted(f, play, snap.workflowId, "document") === true) return unpublishDeleted(f, play, snap.workflowId);
      return setStatus(f, play, "blocked", `${why}. Check Clay is reachable, then gw retry ${refString(play)}`);
    }
  }
  if (play.stage === "clarify") restoreFollowUpRound(f, play);
  // Clarify's first round over an existing questions.json is a re-read of the idea: the person's answers carry over.
  const priorAnswers = play.stage === "clarify" && play.clarifyRounds === 0 && kept.questions.length ? { round: 1, questions: kept.questions } : null;
  const questionsFile = join(ctx.dir, "questions.json");
  const questionsBefore = existsSync(questionsFile) ? readFileSync(questionsFile, "utf8") : null;
  const decidedIn = join(ctx.dir, decisionsFile(play.deliverable) ?? "");
  const decisionsBefore = decisionsFile(play.deliverable) && existsSync(decidedIn) ? readFileSync(decidedIn, "utf8") : null;
  // The agent couldn't write its result where a pipe or a folder stands.
  if (play.stage === "build" || play.stage === "verify" || play.stage === "audit") {
    // The engine writes snapshot.json itself, from what Build made.
    for (const name of [...def.outputs, ...(play.stage === "build" ? ["snapshot.json"] : [])]) {
      const aside = moveAside(join(ctx.dir, name));
      if (aside) appendEvent(f, ref, "note", { message: `${name} wasn't an ordinary file, so ${def.title} couldn't write it: it is now ${basename(aside)}` }, play.stage);
    }
  }
  // What an earlier attempt stopped on is in the play's record. Its file goes: the agent can't delete it, and whatever it
  // wrote over it to say that the stop is settled would count as a report of this attempt (ORCHID-744).
  if (!recheck) rmSync(join(ctx.dir, "blocked.json"), { recursive: true, force: true });
  // Every shared artifact as the attempt found it: whatever the agent creates or changes must parse (ORCHID-568).
  const artifactsBefore = sharedArtifactStamps(ctx.dir);
  const personRows = personRowFiles(ctx.dir);
  notePersonRows(f, ref, personRows);
  // Settings files a killed run left behind may hold the user's API key: clear them before this stage writes its own
  // (this play's lease is held, so its own files are kept; any play with a live lease keeps its files).
  if (!recheck) sweepHarnessFiles(f);
  // Last thing before the agent: until here a stop leaves the finished files whole. The files keep their dates, so what
  // is owed stays owed; the stamps follow the content, so the engine's own change isn't taken for the agent's.
  if (!recheck && play.stage === "research") {
    const [dir, facts] = audienceResolutionInputs(ctx.dir);
    takeBackAudienceResolution(dir, facts);
    for (const name of stamped.keys()) stamped.set(name, sha256([readFileSync(join(dir, name), "utf8")]));
  }
  agentRan = !recheck;
  const filesBefore = beforeRun(ctx.dir);
  // A run that was killed left files nobody looked at.
  const killed = play.attempts.slice(0, -1).reverse();
  const unseen = killed.slice(0, Math.max(0, killed.findIndex((a) => a.outcome !== "interrupted"))).at(-1)?.startedAt;
  const readByAudit = play.stage === "audit" ? auditReads(f, play) : null;
  const result: StageRunResult = recheck ? { ok: true } : await runner.runStage(ctx);
  // However the run ended, what it wrote is on disk, and the person may commit it now.
  const keepOut = () => keepRepsOut(f, play, filesBefore, unseen ? Date.parse(unseen) : undefined);
  // Holdouts are Verify's while its agent runs, and no longer: however the run ended, the copy leaves the play folder
  // (a stopped Verify can wait days on a person while another play of the client builds next to it).
  if (play.stage === "verify") rmSync(join(dirs.client, "gold"), { recursive: true, force: true });
  if (run.lost.aborted) ownedPlay(f, ref, run, key); // throws: another process has the play now
  if (result.interrupted || run.signal.aborted) {
    // Stopped by the caller's signal. interruptCurrentRun may have recorded it already (and released the lease).
    const cur = loadPlay(f, ref);
    const i = findAttempt(cur, key);
    if (i < 0 || cur.attempts[i]!.endedAt || !run.lease.held()) return cur;
    keepOut();
    hideAddressesIn(f, play, play.stage);
    // The next run would take what this one left for how it found it.
    guardPersonAnswers(play.stage, ctx.dir, questionsBefore);
    keptAfter(f, play, kept);
    const why = run.signal.reason instanceof Error ? run.signal.reason.message : typeof run.signal.reason === "string" ? run.signal.reason : (result.error ?? "the run was stopped");
    return closeInterrupted(f, cur, why, false);
  }
  play = ownedPlay(f, ref, run, key);
  keepOut();
  if (play.attention) play = savePlay(f, { ...play, attention: undefined });
  // Before anything else, so a tampered file is put back even when the run itself failed.
  const answerErrors = [...guardPersonAnswers(play.stage, ctx.dir, questionsBefore), ...keptAfter(f, play, kept), ...guardPersonRows(ctx.dir, personRows), ...guardDecisions(play, ctx.dir, decisionsBefore)];
  closePersonRows(f, ref);
  let wroteItself = false;
  if (asksHere(play) && result.ok) {
    const told = Boolean(play.planAsks?.aside);
    const { play: settled, found } = settleRulingFile(f, play);
    play = settled;
    // Said once, while an attempt is left to act on it. Either way the person is shown the text.
    const lastTry = trailingFlawed({ ...play, attempts: play.attempts.slice(0, -1) }) + 1 >= f.config.maxStageAttempts;
    wroteItself = found && !told && !lastTry;
  }
  const movedOn = readByAudit ? changedDuringAudit(f, play, readByAudit) : [];
  // Judged on what the agent left, before the engine writes anything: its own write must never make a stale file look fresh.
  const unrewritten = unrewrittenOutputs(ctx.dir, stamped);
  // Before anything reads them, and whatever the checks say next: the person may commit these files now.
  hideAddressesIn(f, play, play.stage);
  // Taken before the result is checked, and saved with its success: whatever writes to one of these files later is seen.
  const audited = play.stage === "audit" ? { auditedHashes: auditedHashes(f, play) } : {};
  // Research's agent writes its judgment; the engine writes what it can compute from it (ORCHID-731). What only the
  // agent can put right comes back as errors, in place of the ones the validator would find in the uncompleted file.
  const completionErrors = result.ok && play.stage === "research" && !unrewritten.length ? completeAudienceResolution(...audienceResolutionInputs(ctx.dir)) : [];
  const stageErrors = (): string[] => {
    const found = validateStage(play.stage, ctx.dir, f.config, refString(play), play.deliverable);
    // Which standing answers a question is about is checked against the client's own record, which a play's folder doesn't hold.
    if (play.stage === "clarify" && !found.length) found.push(...standingErrors(f, play.client, loadQuestions(f, ref)!, lastRound(ctx.dir)));
    if (!completionErrors.length) return found;
    const uncompleted = new Set(validateAudienceResolution(...audienceResolutionInputs(ctx.dir)));
    return [...completionErrors, ...found.filter((e) => !uncompleted.has(e))];
  };
  // A shared artifact this attempt wrote that its readers can't parse, whichever stage owns it (ORCHID-568).
  // A file an earlier flawed attempt of this stage was refused for is judged too: it stays on disk until fixed.
  const schemaErrors = stageArtifactErrors(ctx.dir, artifactsBefore, refusedArtifacts(play));
  // Read before the runner's own failure so a stop records both the agent's report and the engine's exit code.
  const blockedReport = currentBlockedReport(ctx.dir, attemptStartedAt);
  if (!result.ok) {
    const observed = [result.error ?? "runner failed"];
    if (blockedReport.report) {
      const message = blockedStopMessage(def, play, blockedReport.report, observed);
      play = finishAttempt(f, ref, run, key, "blocked", [message], result.sessionId);
      return setStatus(f, play, "blocked", message);
    }
    if (result.passing) return waitOut(result.passing, observed[0]!, result.sessionId);
    play = finishAttempt(f, ref, run, key, "blocked", observed, result.sessionId);
    return setStatus(f, play, "blocked", `${def.title}: ${observed[0]}`);
  }

  // A Build that stopped on a person's to-do is a stop for the person, not a failed validation: no retry.
  const blockedStop = blockedBuildStop(f, play, recheck?.startedAt ?? play.attempts.at(-1)?.startedAt ?? nowIso());
  if (blockedStop && "message" in blockedStop) return stopBlockedBuild(f, ref, run, key, blockedStop, result.sessionId);

  let forcedErrors: string[] | undefined;
  if (blockedReport.report) {
    const report = blockedReport.report;
    // The engine checks the stop itself: a stage that also produced valid artifacts had nothing to be blocked on, and a
    // named prerequisite must exist in prereqs.json and still be unfinished in the signed setup.json.
    const artifactErrors = [
      ...answerErrors,
      ...unrewritten.map((name) => `${name} was not rewritten by this run`),
      ...stageErrors(),
    ];
    const refusal = blockedStopRefusal(f, ref, play, report, artifactErrors);
    if (refusal) forcedErrors = [refusal];
    else {
      const observed = report.prereq ? [prerequisiteObservation(f, ref, report.prereq)] : [];
      const message = blockedStopMessage(def, play, report, observed.filter((x): x is string => !!x));
      // The agent says its environment stopped it, and the ledger's last call says what on: that decides, not its words.
      const passing = report.prereq || report.kind === "person_todo" ? null : clayTrouble(f, play, from);
      if (passing && (report.kind === "environment" || passing.kind === "login")) return waitOut(passing, message, result.sessionId);
      const stopped = finishAttempt(f, ref, run, key, "blocked", [message], result.sessionId);
      return setStatus(f, stopped, "blocked", message);
    }
  }

  const lost = play.stage === "audit" ? buildFileGone(f, play) : null;
  if (lost) {
    play = finishAttempt(f, ref, run, key, "blocked", [`${lost.why}, so there is nothing this audit can stand on`], result.sessionId);
    return setStatus(f, play, "blocked", `${def.title}: ${buildFileStop(lost)}`);
  }

  let errors: string[];
  try {
    errors = forcedErrors ?? (blockedReport.error ? [blockedReport.error] : unrewritten.map((name) => `${name} was not rewritten by this run: it still holds what an earlier run wrote, so the feedback in feedback/ hasn't been applied to it. Rewrite ${name} to reflect it (rewrite it as it stands only if the feedback changes nothing there, and explain why in unchanged.md using the format - ${name}: <a sentence naming the file or output it is about>)`));
    if (!errors.length) errors = answerErrors;
    if (!errors.length && blockedStop) errors = blockedStop.errors;
    if (!errors.length && movedOn.length) errors = [`${filesSaid(movedOn)} changed while Audit ran, so this audit may not be about what ${movedOn.length === 1 ? "it says" : "they say"} now. Audit only reads ${movedOn.length === 1 ? "that file" : "those files"}: review the draft again and write only audit.json and audit.md`];
    // What became of each thing the person agreed to is asked of the stage that just ran, never of an older play's files (ORCHID-744).
    if (!errors.length) errors = [...stageErrors(), ...(play.deliverable === "workflow" && statesAgreed(play.stage) ? agreedErrors(ctx.dir, play.stage, play.idea) : [])];
    // After the stage's own validation, whose messages are more specific: anything else it wrote must still parse.
    if (!errors.length) errors = schemaErrors;
    if (!errors.length && play.stage === "plan") {
      if (!existsSync(join(ctx.dir, "requirements.json"))) errors = ["requirements.json is missing: Plan may update it, never delete it"];
      else errors = keysLeftBlockedWithoutRuling(f, play).map((k) => `requirements.json: ${k} was blocked after Research and isn't now, but no ruling of the person names it. Only the person rules on a blocked requirement: keep it blocked, with your recommendation`);
    }
    if (!errors.length && play.stage === "plan" && play.deliverable === "workflow") errors = [...openPlanErrors(ctx.dir), ...decisionErrors(ctx.dir, play.deliverable), ...riskErrors(ctx.dir), ...testCaseErrors(ctx.dir), ...await repsPlanErrorsNow(f, play), ...planListErrors(f, play)];
    if (!errors.length && play.stage === "spec" && buildsFunction(play.deliverable)) errors = decisionErrors(ctx.dir, play.deliverable);
    if (!errors.length && play.stage === "plan" && play.deliverable === "workflow") errors = untrueReasons(f, play);
    // Beside whatever else is wrong, so one more attempt can settle all of it. Sent back once, while an attempt is left: a
    // question asked badly is still one the person can answer, so it never stops the play.
    if (play.stage === "clarify" && existsSync(join(ctx.dir, "questions.json"))) {
      const before = { ...play, attempts: play.attempts.slice(0, -1) };
      const flawed = trailingFlawed(before);
      const told = flawed > 0 && before.attempts.filter((a) => a.stage === "clarify" && a.outcome === "flawed").slice(-flawed).some((a) => sentBackForIds(a.errors));
      if (!told && flawed + 1 < f.config.maxStageAttempts) errors = [...errors, ...rawIdErrors(safeQuestions(f, play)?.questions ?? [])];
    }
    if (wroteItself) errors = [...errors, plannerWrote(play.deliverable)];
    if (!errors.length && play.deliverable === "segment" && play.stage === "spec") errors = checkSegmentCount(f, play);
    if (!errors.length && play.deliverable === "one_off_search" && play.stage === "spec") errors = sizeSearch(f, play);
    const started = recheck?.startedAt ?? play.attempts.at(-1)?.startedAt ?? nowIso();
    if (!errors.length && play.stage === "build") errors = postBuildChecks(f, play, started, recheck?.stands);
    if (play.stage === "build" && (!errors.length || onlyUnchanged(errors))) {
      const draft = draftErrors(f, play);
      if (draft.length) errors = draft;
    }
    if (!errors.length && play.stage === "document") errors = madeEventDocErrors(f, play);
    if (!errors.length && buildsFunction(play.deliverable) && play.stage === "verify") {
      errors = postFunctionVerifyChecks(f, play, started);
    } else if (!errors.length && play.stage === "verify") {
      try {
        errors = await verifyRunEvidence(f, play);
        if (!errors.length) errors = inventedRowErrors(f, play);
        if (!errors.length) noteEvidence(f, play, verifySources(f, play));
      } catch (e) {
        if (e instanceof ClayUnavailableError) throw e;
        errors = [(e as Error).message];
      }
    }
    if (!errors.length && play.stage === "verify" && (play.deliverable === "workflow" || buildsFunction(play.deliverable))) {
      const draft = snapshotOf(f, play)?.workflowId;
      if (draft) errors = fieldMapErrors(f, play, "verify", draft);
    }
  } catch (e) {
    if (!(e instanceof ClayUnavailableError)) throw e;
    const message = `Clay unavailable during the ${def.title} checks: ${e.message}`;
    // The agent's files are finished: whether it goes on by itself or by gw retry, only the checks run again.
    const mark = (p: PlayState, waits: boolean) =>
      leaveRecheck(f, p, { stage: p.stage, startedAt: recheck?.startedAt ?? p.attempts.at(-1)!.startedAt, kept: waits ? p.attempts.length : keptOnRetry(p, p.stage).length, ...(recheck?.stands ? { stands: true } : {}) });
    if (e.passing) return waitOut(e.passing, message, result.sessionId, mark);
    play = finishAttempt(f, ref, run, key, "blocked", [message], result.sessionId);
    mark(play, false);
    return setStatus(f, play, "blocked", message);
  }
  if (errors.length) {
    play = finishAttempt(f, ref, run, key, "flawed", errors, result.sessionId);
    // No Build can pass this one, so neither a retry nor another command than the one named here gets anywhere.
    const newPlan = play.stage === "build" ? newPlanCommand(refString(ref), errors) : null;
    if (newPlan) {
      return replanByItself(f, ref, `${unsaid(plannedUnder(f, play, "plan"))} Plan wrote it again; your earlier answers are kept.`, errors) ??
        setStatus(f, loadPlay(f, ref), "manual", `Build can't finish on this plan: it doesn't say how the workflow is switched on after Gate B, and only a new plan can. Run: ${newPlan}`);
    }
    if (play.stage === "clarify") restoreFollowUpRound(f, play);
    // Another Audit on a report Gate B refuses is paid for and wasted.
    if (movedOn.length && reportMoved(f, play)) return backToVerify(f, play);
    const flawed = trailingFlawed(loadPlay(f, ref));
    const repeated = repeatsLastFailure(loadPlay(f, ref), errors);
    // Build was told to take out what can send and couldn't, so the plan is what is wrong: Plan says who gets it.
    const able = play.stage === "build" && (repeated !== null || flawed >= f.config.maxStageAttempts) ? nobodySends(errors) : [];
    const back = able.length ? replanByItself(f, ref, `The approved plan said that nobody gets anything from ${andList(able.map((x) => `"${x.step}"`))}, and what Build made of ${able.length === 1 ? "it" : "them"} can reach somebody. Plan wrote it again; your earlier answers are kept.`, able.map((x) => x.error)) : null;
    if (back) return back;
    if (repeated !== null) return setStatus(f, play, "manual", `${def.title} failed validation ${flawed} times: attempt ${attempt} failed with the same errors as attempt ${repeated}, so another attempt on the same inputs can't pass: ${errors[0]} (attempt ${attempt} of this visit, ${play.attemptSeq} total)`);
    if (flawed < f.config.maxStageAttempts) {
      appendEvent(f, ref, "stage.retry", { attempt: attempt + 1, errors }, play.stage);
      return setStatus(f, play, "ready", `${def.title} output failed validation; retrying with the errors`);
    }
    return setStatus(f, play, "manual", `${def.title} failed validation ${flawed} times: ${errors[0]}`);
  }

  if (play.stage === "plan" && play.deliverable === "workflow") {
    // The plan is good: what only the client can say about its reps goes to the person with it.
    const unread = repsUnread(f, play);
    if (unread) {
      play = finishAttempt(f, ref, run, key, "blocked", [unread], result.sessionId);
      return setStatus(f, play, "blocked", unread);
    }
    await askForReps(f, play);
    leadPlan(f, play);
    play = settleRulingFile(f, play).play;
  }
  // The role briefs record what they were written from, so a later change to an input shows them stale (ORCHID-279).
  if (play.stage === "document") {
    noteConfirmed(f, play);
    stampBriefs(f, play);
  }
  // After validation: the carried answers are the person's own, which the validator treats as the agent's to leave alone.
  if (priorAnswers) carryAnswersForward(f, play, priorAnswers);
  keepAccepted(f, play);
  const outcome: Outcome = play.stage === "clarify" && openQuestions(loadQuestions(f, play)).length ? "needs_clarification" : "success";
  // A round counts from the write that records what it asked, so one killed right after it isn't asked again. What failed in
  // Verify's report is on record from the write that accepts it: killed right after it, the next report is written over this one.
  const also: Partial<PlayState> = play.stage === "clarify" ? { clarifyRounds: play.clarifyRounds + 1 } : play.stage === "verify" ? { failedChecks: failedSoFar(f, play) } : audited;
  play = finishAttempt(f, ref, run, key, outcome, [], result.sessionId, also);
  return afterSuccess(f, play);
}

export interface RetryOptions {
  clearRows?: boolean;
  freshBudget?: boolean;
  /** The code of what the person looked for in Clay (refuseWhileOpen). */
  looked?: string;
  /** The person did something else that lets the play go on (a new login): not their word to publish past what is open in Clay. */
  unasked?: boolean;
}

/**
 * Make a blocked or manual play ready to re-run. `from` restarts at an earlier agent stage (never before a gate the
 * play has already passed) and, like `freshBudget`, gives it a fresh build-loop budget; a plain retry keeps the count.
 * A play left `running` by a process that is gone is recovered first (its attempt closed as interrupted);
 * a live run throws PlayBusyError naming its pid, host and start time.
 */
export function resetForRetry(f: Factory, ref: PlayRef, from?: StageId, opts: RetryOptions = {}): PlayState {
  const before = loadPlay(f, ref);
  assertNotRetired(before, "be retried");
  const inspected = before.status === "running" ? inspectRun(f, before) : undefined;
  const lease = takeLease(f, ref, newRunId());
  try {
    let stopped = loadPlay(f, ref);
    putBackOrStop(f, stopped); // here too, so that gw retry can say so
    // At Publish a retry only looks again and goes on if nothing is in the way, so putting the block back and leaving it to a second retry gains nothing.
    if (stopped.status === "stopped" && stopped.stage === "publish" && !from && !opts.looked && !stoppedToLook(stopped) && stoppedFrom(f, stopped)?.from === "blocked") stopped = resumeStopped(f, stopped);
    const reset = resetHeld(f, ref, from, inspected, opts);
    const go = opts.unasked || reset.status !== "ready" ? {} : saysGo(reset);
    return stopped.status === "blocked" || stopped.status === "manual" ? savePlay(f, { ...reset, ...startedAgain(stopped, "gw retry"), ...go }) : go.publishGo ? savePlay(f, { ...reset, ...go }) : reset;
  } finally {
    lease.release();
  }
}

function putBackOrStop(f: Factory, play: PlayState): void {
  const stuck = putBackApproved(f, play);
  if (stuck) throw new FactoryError(`${refString(play)}: ${stuck}`);
}

/** For a retry that only runs a cut-off play on: its approved files are put back first, so that gw retry can say so. A run that has the play does it itself. */
export function putBackFirst(f: Factory, ref: PlayRef): void {
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) return;
  try {
    putBackOrStop(f, loadPlay(f, ref));
    const play = loadPlay(f, ref);
    if (play.stage === "publish") savePlay(f, { ...play, ...saysGo(play) });
  } finally {
    lease.release();
  }
}

/**
 * The attempts a retry keeps: every attempt of another stage, every success, and every blocked stop. A blocked attempt
 * is a fact about the play, not a failed validation to discard, so it stays in the signed record and the stored
 * attempts keep agreeing with `attemptSeq`.
 */
function keptOnRetry(play: PlayState, stage: StageId): StageAttempt[] {
  return play.attempts.filter((a) => a.stage !== stage || a.outcome === "success" || a.outcome === "blocked");
}

/** A dropped Verify may have written over the accepted report, and nothing else shows that it did: what failed is read while it is still there. */
function retried(f: Factory, play: PlayState, stage: StageId): Pick<PlayState, "attempts"> & Partial<Pick<PlayState, "failedChecks">> {
  const attempts = keptOnRetry(play, stage);
  return { attempts, ...(play.attempts.some((a) => a.stage === "verify" && !attempts.includes(a)) ? { failedChecks: earlierFailures(f, play) } : {}) };
}

/** `resetForRetry` for a caller that holds the play's lease. `save`: how the play is saved once it is ready again, for a caller that changes more of it in the same write. */
export function resetHeld(f: Factory, ref: PlayRef, from: StageId | undefined, inspected?: RunInspection, opts: RetryOptions & { save?: (play: PlayState) => PlayState } = {}): PlayState {
  let play = loadPlay(f, ref);
  assertNotRetired(play, "be retried");
  refuseWhileMoving(f, play);
  const recovered = play.status === "running";
  play = blockedIfOpen(f, recoverIfRunning(f, play, inspected));
  refuseWhileOpen(f, play, opts.looked);
  if (opts.looked) play = clearUntold(f, play);
  // A recovered run resumes where it was killed; the interrupted attempt stays on record and costs no retry.
  if (play.died) play = opts.save ? { ...play, died: undefined } : savePlay(f, { ...play, died: undefined }); // a person says go: a run that dies again is counted afresh
  if (recovered && play.status === "ready" && !from && !opts.freshBudget) return play;
  if (play.status === "ready" && pendingWait(play) && (from || opts.freshBudget || opts.clearRows)) {
    const name = refString(play);
    const flags = `${from ? ` --from ${from}` : ""}${opts.freshBudget ? " --fresh-budget" : ""}${opts.clearRows ? " --clear-rows" : ""}`;
    throw new FactoryError(`${name} is waiting to try again by itself, so nothing was changed. Stop it first: gw stop ${name} --comment "retrying it myself" && gw retry ${name}${flags}`);
  }
  // Signed in again: the stage goes on from the attempts and finished files it has, as it does by itself.
  if (loginWait(play) && !opts.save && !from && !opts.freshBudget && !opts.clearRows) return goOnAfterLogin(f, play, true);
  // A play that was held for a person to say whose it is goes back to that: only gw run <client>/<play> starts it.
  if (play.status === "stopped" && !stoppedToLook(play) && (!from || stoppedWhileHeld(f, play))) {
    const back = resumeStopped(f, play);
    return opts.freshBudget ? savePlay(f, { ...back, buildLoops: 0 }) : back;
  }
  // A retry that died before it ran left the play ready, and only another one says go again.
  if (play.status === "ready" && !from && earlierPublish(f, play)) return play;
  if (!recovered && play.status !== "blocked" && play.status !== "manual" && play.status !== "stopped") {
    throw new FactoryError(`${refString(play)} is ${play.status}; only blocked, manual or stopped plays can be retried.${play.status === "done" ? ` ${changeCommand(f, play)}` : ""}`);
  }
  // A needs-a-human stop is decided by a person: re-running the stage would drop it and could pass with nobody having ruled.
  const waiting = from ? [] : awaitingRuling(f, play);
  if (waiting.length) {
    const name = refString(play);
    throw new FactoryError(
      `${name} stopped at ${stageDef(play.stage).title} for a ruling (${waiting.map((x) => x.id).join(", ")}), and a plain retry would re-run it and drop the stop with no ruling on record. Rule on it: gw accept ${name} --comment "<ruling>" to accept as they are, or gw accept ${name} --fix all --comment "<ruling>" to have Build fix them; gw reopen ${name} --gate A revises the contract. To re-run on purpose: gw retry ${name} --from ${play.stage}.`,
    );
  }
  // Build would stop on the same plan again, and what it reports then may hide the one command that gets on.
  const newPlan = play.status === "manual" && play.replanned && (from ?? play.stage) === "build" ? newPlanCommand(refString(play), play.attempts.at(-1)?.errors ?? []) : null;
  if (newPlan) throw new FactoryError(`Build can't finish on this plan, so retrying it changes nothing: it doesn't say how the workflow is switched on after Gate B, and only a new plan can. Run: ${newPlan}`);
  // Rows a person required with `--rows` stay required across retries; `--clear-rows` drops them (one was deleted, or the person changed their mind).
  if (opts.clearRows) {
    if (!play.gateFeedback?.rowIds.length) throw new FactoryError(`${refString(play)} has no required test rows to clear.`);
    play = savePlay(f, { ...play, gateFeedback: { ...play.gateFeedback, rowIds: [] } });
    appendEvent(f, ref, "note", { rowsCleared: true }, play.stage);
  }
  // Starting Build over on purpose is the person's word that what it stopped on is dealt with.
  const stub = join(playDir(f, play), "build.json");
  if (from === "build" && statSync(stub, { throwIfNoEntry: false })?.isFile() && /"blocked"\s*:\s*true/.test(readFileSync(stub, "utf8"))) rmSync(stub);
  let stage = play.stage;
  if (from === "verify" && mayKeepDraft(f, play)) {
    // A person says that the draft stands as it is. That covers only that nothing was changed: the ruling, a new spec or a
    // list saved since may ask for something the draft doesn't have. So Build's other checks run on it, without its agent,
    // and the play then goes on to Verify. If one refuses, Build runs again with that error.
    refuseInStage("Keeping the draft as it is");
    let problem: string | null;
    try {
      problem = keepDraftProblem(f, play);
    } catch (e) {
      if (!(e instanceof ClayUnavailableError)) throw e;
      problem = `The draft has to be read before it can be kept as it is, and Clay didn't answer (${e.message}). Run this again once it does`;
    }
    if (problem) throw new FactoryError(problem);
    const attempts = keptOnRetry(play, "build");
    appendEvent(f, ref, "note", { retryFrom: from, draftStands: true }, "build");
    const moved = savePlay(f, { ...play, attempts, buildLoops: 0 });
    leaveRecheck(f, play, { stage: "build", startedAt: play.gateFeedback!.at, kept: attempts.length, stands: true });
    return setStatus(f, moved, "ready", "Retrying Verify: the draft stays as it is, so only Build's checks run first");
  }
  if (from) {
    const route = pipelineFor(play.deliverable);
    const order = route.map((p) => p.id);
    const target = order.indexOf(from);
    const lastGate = Math.max(...route.map((p, i) => (p.gate && i < order.indexOf(play.stage) ? i : -1)));
    // A segment, function, routine or search play skips stages a workflow has: name the ones it has, not a position.
    if (target < 0) throw new FactoryError(`--from ${from} isn't a stage of a ${play.deliverable.replace(/_/g, " ")} play; it runs ${route.filter((p) => !p.gate && !p.system).map((p) => p.id).join(", ")}`);
    if (target > order.indexOf(play.stage)) throw new FactoryError(`--from must be ${play.stage} or an earlier stage`);
    if (target <= lastGate) throw new FactoryError(`--from ${from} would undo an approved gate. ${changeCommand(f, play)}`);
    if (stageDef(from).gate || stageDef(from).system) throw new FactoryError(`--from must be an agent stage`);
    stage = from;
  }
  if (from) appendEvent(f, ref, "note", { retryFrom: from }, from);
  // Starting over at Clarify (or before it) gives Clarify a fresh round budget, and it may ask something else.
  const freshRounds = from === "decompose" || from === "clarify";
  if (freshRounds) {
    clearRounds(playDir(f, play));
    questionsMayChange(f, play);
  }
  // The loop budget resets only when a person starts over on purpose (--from, --fresh-budget): a crash or a Clay error retried in the middle of the loops keeps its count.
  const fresh = from || opts.freshBudget ? { buildLoops: 0 } : {};
  // Build loops only exist from Build on: a Plan or Research retry has no loop count to show.
  const inLoop = stage === "build" || stage === "verify" || stage === "audit";
  const loopCount = fresh.buildLoops ?? play.buildLoops;
  const budget = !inLoop ? "" : loopCount === 0 ? ` (build loops 0/${f.config.maxBuildLoops})` : ` (Build change ${loopCount} of ${f.config.maxBuildLoops})`;
  const next: PlayState = { ...play, stage, ...retried(f, play, stage), wait: undefined, ...fresh, ...(freshRounds ? { clarifyRounds: 0 } : {}) };
  return opts.save ? opts.save(next) : setStatus(f, next, "ready", `Retrying ${stageDef(stage).title}${budget}`);
}

/**
 * Resume a clarify stage whose questions have all been answered. Clarify runs another round (up to
 * maxClarifyRounds) when the person answered in their own words, so it can follow up on those answers;
 * otherwise the play moves on without re-running it. Null means Clarify runs now.
 */
function resumeAnsweredClarify(f: Factory, play: PlayState): PlayState | null {
  if (play.stage !== "clarify") return null;
  const last = lastAttempt(play);
  // Killed once the round was recorded and before the play moved: nothing ran since, and a round a person starts over has a count of 0.
  const justAsked = play.clarifyRounds > 0 && last !== undefined && last === play.attempts.filter((a) => a.outcome !== "interrupted").at(-1);
  if (justAsked && last.outcome === "success") return afterSuccess(f, play);
  if (last?.outcome !== "needs_clarification") return null;
  const q = loadQuestions(f, play);
  const dir = playDir(f, play);
  if (lastRound(dir)?.round === play.clarifyRounds) return null; // the follow-up round already started
  if (openQuestions(q).length) return justAsked ? waitForAnswers(f, play) : null;
  if (play.clarifyRounds >= f.config.maxClarifyRounds || !newPersonAnswers(dir, q).length) return moveOn(f, play);
  startFollowUpRound(f, play);
  return null;
}

/**
 * Before a try nobody asked for: a cheap look at whether what the play waited for is back, so an outage doesn't cost an
 * agent run each time (wait-out.ts). Returns the play, waiting again or stopped, when it isn't; null when it is, or when
 * nothing cheap tells.
 */
async function stillAway(f: Factory, play: PlayState, opts: RunStageOptions): Promise<PlayState | null> {
  const w = pendingWait(play);
  // Publish and a stage whose agent has finished begin with reads of their own, and a lock is asked for before it costs anything.
  if (!w || stageDef(play.stage, play.deliverable).system || w.kind === "lock" || existsSync(join(playDir(f, play), RECHECK_FILE))) return null;
  let passing: Passing | null = null;
  if (w.source === "clay") {
    if (w.kind === "login") return null; // the ledger said it works again
    passing = clayPassing(clayx(["whoami"], { factory: f, client: loadClient(f, play.client), play, stage: play.stage, mode: f.config.clay }));
  } else if (await (opts.runner ?? createRunner(f)).stillAway?.(w.kind)) passing = { kind: w.kind, source: "model" };
  return passing && waitOrStop(f, play, { passing, message: "gw looked before starting the agent again, and it isn't back", now: clockNow(opts), from: markLedger(f, play.client), ran: false });
}

/**
 * Advance a play until it needs a human, finishes, or hits a stop. Holds the play's run lease throughout:
 * a second concurrent advance throws PlayBusyError (CLI exit 4). A play left `running` by a dead process
 * is recovered first. Aborting `opts.signal` kills the stage agent and leaves the play `ready` with the
 * attempt recorded as `interrupted`. After a failure that passes with time it returns at once, with the play
 * waiting (`pendingWait`, wait-out.ts); calling it on a waiting play tries now. With `opts.mayGoOn` it does so only when that says yes.
 */
export async function advance(f: Factory, ref: PlayRef, opts: RunStageOptions & { maxSteps?: number } = {}): Promise<PlayState> {
  const before = loadPlay(f, ref);
  assertNotRetired(before, "run");
  const inspected = before.status === "running" ? inspectRun(f, before) : undefined;
  const run = startRun(f, ref, opts.signal);
  try {
    const found = loadPlay(f, ref);
    if (opts.mayGoOn && !opts.mayGoOn(found)) return found;
    const away = opts.mayGoOn ? await stillAway(f, found, opts) : null;
    if (away) return away;
    let play = blockedIfOpen(f, carryOnIfDead(f, found, inspected));
    if (opts.mayGoOn && loginWait(play)) play = goOnAfterLogin(f, play, false);
    play = pickUp(f, play);
    if (play.status === "gate" && play.stage === "gate_a" && play.autoApprove) {
      // A standing --approve that Clay's unavailability left unapplied.
      applyAutoApprove(f, play);
      play = loadPlay(f, ref);
    }
    const held = play.status === "ready" || play.status === "gate" ? holdLegacyContract(f, play) : null;
    if (held) return held;
    for (let step = 0; step < (opts.maxSteps ?? 20); step++) {
      if (play.status !== "ready" || run.signal.aborted || !run.lease.held()) return play;
      try {
        const resumed = resumeAnsweredClarify(f, play);
        if (!resumed) {
          play = settleSaid(f, play);
          if (play.status !== "ready") return play;
        }
        play = resumed ?? (await runStageHeld(f, ref, opts, run));
      } catch (e) {
        return blockOnEngineError(f, ref, run, e, clockNow(opts));
      }
      if (pendingWait(play)) return play; // whoever drives it starts it again once the wait is over
    }
    return play;
  } finally {
    run.lease.release();
  }
}

/**
 * Stop a play (`gw stop`): it leaves the board's active set and no driver advances it until `gw retry`.
 * A play left `running` by a dead process is recovered, then stopped. A live run is refused with
 * PlayBusyError, unless `force`: then its gw process and stage agent (same host only) get SIGTERM (SIGKILL
 * after 5 s), the attempt is recorded as interrupted, and the play stops.
 */
/** `killGraceMs` (default KILL_GRACE_MS) is how long a forced stop waits between SIGTERM and SIGKILL. */
export function stopPlay(f: Factory, ref: PlayRef, d: { comment: string; by?: string; force?: boolean; killGraceMs?: number; vouched?: Vouched; alsoStopped?: (copy: PlayRef) => void; unsignalled?: (why: string) => void }): PlayState {
  refuseInStage("Stopping a play");
  refuseSecrets(d.comment, "--comment", d.vouched);
  const before = loadPlay(f, ref);
  assertNotRetired(before, "be stopped");
  if (before.status === "done" || (before.status === "stopped" && !unfinishedMove(f, before))) throw new FactoryError(`${refString(before)} is already ${before.status}.`);
  if (!d.comment.trim()) throw new FactoryError("Stopping a play needs a comment: why.");
  requireSubstance(d.comment, "A stop comment");
  refuseAddresses(f, before, addressRule(f, before), [d.comment], { nothing: `${refString(ref)} wasn't stopped`, again: sameCommand("stop", ref, d.force ? " --force" : ""), vouched: d.vouched });
  const by = d.by ?? process.env.USER ?? "human";
  const inspected = inspectRun(f, before);
  let reason: string | undefined;
  let forced: ReturnType<typeof openAttempt>;
  let unsignalled = "";
  if (inspected.state === "live") {
    const lease = inspected.lease!;
    if (!d.force) throw new PlayBusyError(ref, lease, `stop it when the stage finishes, or force it: gw stop ${refString(ref)} --force --comment "<why>"`);
    if (!onThisHost(lease)) {
      throw new PlayBusyError(ref, lease, "it runs on another host, so it can't be killed from here; stop it there, or wait for its lease to go stale (2 min without a heartbeat, longer during a long Clay call)");
    }
    const doubt = leaseDoubt(lease);
    forceEnd(f, before, lease, d.killGraceMs ?? KILL_GRACE_MS);
    // Said, not hidden: nothing was signalled, so "stopped" alone would read as if the process had been ended.
    if (doubt) unsignalled = `pid ${lease.pid} was not signalled: ${doubt}. If that is the run, it stops at its next heartbeat, within ${HEARTBEAT_MS / 1000} s; look at it with: ps -p ${lease.pid}`;
    reason = `stopped by ${by} (--force)`;
    forced = openAttempt(before);
  }
  const lease = takeLease(f, ref, newRunId());
  try {
    let play = loadPlay(f, ref);
    if (play.status === "running") play = closeInterrupted(f, play, reason ?? staleReason(play, inspected), true);
    if (forced) {
      // The driver may have seen its agent die first and closed the attempt itself (blocked, flawed …): this stop ended it,
      // unless the stage had already finished. It saves the attempt before the play's status, so killed in between it
      // leaves the attempt closed and the play still `running`: closeInterrupted has nothing to close then. A later
      // attempt means this one ended by itself before the kill: its outcome is a real one and stays on record.
      const i = play.attempts.findIndex((a) => a.stage === forced!.stage && a.attempt === forced!.attempt && a.runId === forced!.runId);
      if (i >= 0 && i === play.attempts.length - 1 && !["interrupted", "success", "needs_clarification"].includes(play.attempts[i]!.outcome ?? "")) {
        const attempts = [...play.attempts];
        attempts[i] = { ...attempts[i]!, outcome: "interrupted", errors: [reason!] };
        appendEvent(f, play, "stage.ended", { outcome: "interrupted", errors: [reason!] }, play.stage);
        play = setStatus(f, { ...play, attempts, attention: undefined }, "ready", `Interrupted: ${reason}; gw run resumes`);
      }
    }
    // A move of it that was cut short is dropped with it: the play it had made there first, so that it can't be left behind.
    const move = unfinishedMove(f, play);
    if (move?.from === refString(play)) {
      stopPlay(f, move.to, { ...d, alsoStopped: undefined });
      d.alsoStopped?.(move.to);
      if (play.status === "stopped") return play;
    }
    if (play.status === "done" || play.status === "stopped") throw new FactoryError(`${refString(play)} is already ${play.status}.`);
    if (unsignalled) d.unsignalled?.(unsignalled);
    // What the run left open in Clay is said now, and gw retry and gw reopen hold to it: the run would start over, and send it again.
    play = blockedIfOpen(f, play);
    const open = lookFirst(f, play);
    let stopped = recordStop(f, play, by, d.comment.trim(), unsignalled);
    if (open) stopped = setStatus(f, stopped, "stopped", `${stopped.statusMessage} · ${open.why}`);
    // Whoever takes the play off the board has to know when a version of it runs on, or may start to.
    const left = leftByPublish(f, play);
    const live = left ? null : liveAfterRefusal(f, stopped);
    const says = [
      ...(left ? [`${left.what}. ${left.todo ?? "It keeps running until somebody unpublishes it in Clay"}`] : []),
      ...(live ? ["live" in live ? `${live.live}. It keeps running until somebody unpublishes it in Clay` : `Clay didn't answer whether a version is live since it refused the last draft (${live.unread}): look at ${play.publishRefused!.workflowId} in Clay`] : []),
      ...stillOpen(f, play).filter((x) => x.what !== left?.what && !open?.why.includes(x.what)).map((x) => `${x.what}. ${x.todo}`),
    ];
    return says.length ? setStatus(f, stopped, "stopped", `${stopped.statusMessage} · ${says.join(". ")}`) : stopped;
  } finally {
    lease.release();
  }
}

/** What stopping leaves behind. The caller holds the play's lease. */
function recordStop(f: Factory, play: PlayState, by: string, comment: string, unsignalled = ""): PlayState {
  // First, so a stop that is itself cut short leaves no approval to go on with.
  play = endUnapplied(f, play, `${by} stopped the play: ${comment}`);
  // The person's reason reaches the stage that runs after `gw retry`: statusMessage is replaced by the next attempt,
  // so a stop comment kept only in events.jsonl would never reach its agent.
  let at = Date.now();
  while (existsSync(join(playDir(f, play), "feedback", `stop-${at}.md`))) at++;
  writeAtomic(
    join(playDir(f, play), "feedback", `stop-${at}.md`),
    `# Stopped by ${by}, ${nowIso()}\n\nStopped on: ${play.statusMessage ?? "(no message)"}\n\n${comment}\n`,
  );
  appendEvent(f, play, "note", { stopped: { by, comment, from: play.status, message: play.statusMessage ?? null } }, play.stage);
  // Stopping withdraws a standing "approve the replan" (--approve): a later retry must not approve a plan unseen.
  return setStatus(f, savePlay(f, { ...play, autoApprove: undefined }), "stopped", `Stopped by ${by}: ${comment}${unsignalled ? ` (${unsignalled})` : ""}`);
}

/** Refuses to move a play that isn't waiting for a person to say which client it is for, unless its move was cut short. */
export function assertHeld(f: Factory, play: PlayState): void {
  if (isHeld(play) || unfinishedMove(f, play)) return;
  const name = refString(play);
  const why = play.status === "stopped" && play.statusMessage ? ` (${shownBack(play.statusMessage, 100)})` : "";
  throw new FactoryError(`--from takes a play that waits for you to say which client it is for, and ${name} isn't one${why}, so nothing was started.\nnext: gw show ${name}`);
}

/**
 * `gw idea <client> --from <client>/<play>`: a person says a held play is for another client. Its words, as the engine
 * signed them, become a play there that can't run yet, then the held one is stopped, then the new one may run. When the
 * new play can't be created, the held one still waits and nothing is lost. Cut short in between, the same move finishes
 * it, with the play it had made (unfinishedMove in hold.ts), and gw stop drops it.
 */
export function moveHeld(f: Factory, ref: PlayRef, client: string, opts: { id?: string; by?: string } = {}): PlayState {
  refuseInStage("Which client an idea is for");
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    const name = refString(play);
    assertHeld(f, play);
    const begun = unfinishedMove(f, play);
    if (begun && (begun.from !== name || client !== begun.to.client || (opts.id ?? begun.to.id) !== begun.to.id)) refuseWhileMoving(f, play);
    if (client === play.client) throw new FactoryError(`${name} is ${client}'s already, so nothing was moved.\nnext: gw run ${name}`);
    // Its words were checked, or cleared by a person, when they were saved. A known key is refused all the same.
    const words = { notASecret: true, movedFrom: ref };
    const copy = begun ? loadPlay(f, begun.to) : createPlay(f, client, play.idea, { ...words, id: opts.id });
    if (!readEvents(f, copy).some((e) => e.type === "play.created")) recordCreated(f, copy, words);
    if (play.status !== "stopped") recordStop(f, play, opts.by ?? process.env.USER ?? "human", `Moved to ${refString(copy)}`);
    // Last, because from here on the new play can run.
    return withPlayLease(f, copy, () => {
      const now = loadPlay(f, copy);
      if (movingFrom(now) !== name) throw new FactoryError(`${refString(copy)} is ${now.status} already, so nothing was started.\nnext: gw show ${refString(copy)}`);
      return setStatus(f, now, "ready", `Moved from ${name}`);
    });
  });
}

/**
 * `gw stop --force`: end a live same-host run (its gw process, then its stage agent's group) and drop its lease. Each
 * gets `graceMs` between SIGTERM and SIGKILL. Only processes the records still identify are signalled — the lease's
 * owner and the attempt's own agent, in this boot, with the start time recorded then. A pid that now belongs to some
 * other process is never signalled, and the lease is still dropped so the play is free.
 */
function forceEnd(f: Factory, play: PlayState, lease: LeaseInfo, graceMs: number): void {
  const open = openAttempt(play);
  const runId = lease.runId;
  const other = lease.pid !== process.pid && sameProcess({ pid: lease.pid, host: lease.host, bootId: lease.bootId, start: lease.pidStart });
  if (other) {
    try {
      process.kill(lease.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const child = attemptChild(open);
  if (child) killGroupSync(child, graceMs);
  if (other && !waitForExitSync(lease.pid, graceMs)) {
    try {
      process.kill(lease.pid, "SIGKILL");
    } catch {
      /* gone */
    }
    waitForExitSync(lease.pid, Math.min(1_000, graceMs));
  }
  if (lease.pid === process.pid) heldLease(f, play)?.release();
  if (readLease(f, play)?.runId === runId) breakLease(f, play, lease);
}

/**
 * Whether a person may say at Build that the draft stays as it is: once Build found nothing to change, or straight after a
 * Gate B rejection, whose draft was tested already. Never after a fix list from Verify or Audit that Build has to fix.
 */
function mayKeepDraft(f: Factory, play: PlayState): boolean {
  if (draftMayStand(f, play) || draftHalfChanged(play) !== null) return true;
  const feedback = play.gateFeedback;
  return play.stage === "build" && !play.goLive && feedback?.buildPending === true && feedback.gate !== "A" && !feedback.loop && readSnapshot(f, play).snap !== null;
}

/** Where a person's last `gw stop` found the play, and what it said then. */
const stoppedFrom = (f: Factory, play: PlayState) =>
  readEvents(f, play)
    .filter((e) => e.type === "note" && (e.data as { stopped?: unknown }).stopped)
    .at(-1)?.data.stopped as { from?: PlayState["status"]; message?: string | null } | undefined;

/** Put a stopped play back exactly where it was (waiting on questions, at a gate, ready, blocked …). */
function resumeStopped(f: Factory, play: PlayState): PlayState {
  const stop = stoppedFrom(f, play);
  const from = stop?.from && stop.from !== "running" && stop.from !== "stopped" ? stop.from : "ready";
  // Whether Clarify still waits on the person is in questions.json, which they may have answered while it was stopped.
  if (from === "waiting_human" && clarifyAnswered(f, play)) return setStatus(f, play, "ready", "All questions answered");
  // Stopped while it waited by itself: a person says go now, and the count of tries starts again.
  if (from === "ready" && play.wait) return setStatus(f, { ...play, wait: undefined }, "ready", `Resumed ${stageDef(play.stage).title}`);
  const asks = from === "waiting_human" && play.stage === "clarify" ? questionsWaiting(f, play, loadQuestions(f, play)) : undefined;
  return setStatus(f, play, from, asks ?? stop?.message ?? `Resumed ${stageDef(play.stage).title}`);
}
