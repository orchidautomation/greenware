import { writeArtifact, writeSignedRecord } from "./artifacts.ts";
import { auditAgain } from "./audited.ts";
import { failedSince } from "./failed-checks.ts";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { answersInTheWay } from "../clay/answers.ts";
import { answerOf, ClayUnavailableError, clayx, EXIT_DENIED, extractTestRuns, mayStillLand, notFound, refusedOnApproval, throwIfClayUnavailable } from "../clay/clayx.ts";
import { addResource, loadResources, workflowScope } from "../clay/resources.ts";
import { constraintDecisions, parseConstraintValue } from "./decisions.ts";
import { fieldWriteErrors, loadFieldMap, type WriteSwitchInput } from "./fields.ts";
import { writeBuiltGraph } from "./built-graph.ts";
import { noteDraftValues } from "./draft-values.ts";
import { hideClayText } from "./private-data.ts";
import { clayWordsAt } from "./private-errors.ts";
import { loadStandards } from "./standards.ts";
import { shortlistWriteSwitches } from "./standard-constraints.ts";
import { readWorkspaceFacts } from "./workspace.ts";
import { z } from "zod";
import { type Factory, loadClient, FactoryError } from "./factory.ts";
import { nowIso, readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { gateApprovalProblem, isGateApproved, loadApproval } from "./gates.ts";
import { mapMoved } from "./shown.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString, savePlay } from "./play.ts";
import { clientDir } from "./factory.ts";
import { planSuppressionLists } from "./validate.ts";
import { leavesOutKept } from "./leaves-out.ts";
import { keepGraphOut, onRepList, ownerFieldNames, repsGraphErrors, twoCompaniesCheck } from "./play-reps.ts";
import { draftSends, planned } from "./send-to.ts";
import { draftFacts, functionsIn, holdsWaterfall } from "./draft-reach.ts";
import { type LedgerCall, personRowIds, readLedger, resolveCallCommand } from "./ledger.ts";
import { lostLines } from "./spent-record.ts";
import { canonical } from "./integrity.ts";
import { sameApproval } from "./journal.ts";
import { builtOptOuts } from "./opt-out-records.ts";
import { ownLists, publishProblem, rebuildListsCommand, submittedProblem } from "./live-lists.ts";
import { type BuiltLists, builtLists, specLists, stepScript } from "./held-lists.ts";
import { rememberListCheck } from "./list-checks.ts";
import { agentWords, changedSinceSnapshot, saysSomething } from "./draft-parts.ts";
import { keptDraftNow, startOwed, withBuildStart } from "./kept-draft.ts";
import { listsSinceGateB } from "./saved-lists.ts";
import { listProblems, suppressionListDrift } from "./suppression.ts";
import { withOutputs } from "./list-reads.ts";
import { asideSteps, ListTests } from "./list-tests.ts";
import { functionEvidenceHash, readSnapshot, shownSnapshot, snapshotOf, snapshotRecord } from "./snapshot.ts";
export { snapshotOf } from "./snapshot.ts";
import { readFileSync } from "node:fs";
import { builtGraph, deltaExample, deltaReasons, describeDifference, differenceLine, draftTriggerId, graphDifferences, pathNodeChoices, type PathTrigger, pathTriggers, planGraph, resolvePathNode, uncoveredDifferences } from "./plan-graph.ts";
import { type Approval, AuditRecord, BuildRecord, Contract, type PlayState, RoutineContract, SnapshotRecord, type StageId, Verification } from "./schemas.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { holdoutGoldGaps, isRealOrigin, passingRowErrors, rowlessPlay } from "./coverage.ts";
import { rowlessCheck, stepTestRefusal } from "./trigger-plan.ts";
import { SETTINGS_NODE } from "./open-settings.ts";
import { assumptionReader, draftTriggerTypes, type Earned, endOf, isCommand, nodeTestError, provenNodes, recordRealRows, restsOn, type RowEnd, rowlessPassErrors, runNodes, type RunRead, runsOnSnapshot, type Supply, testRunsOf, toldRows, unprovenNodeTest, unprovenRowErrors, verifyCalls, whereStopped } from "./verify-evidence.ts";
import { type RowSource, rowSources } from "./row-source.ts";
import { runSearch, searchGoesOn } from "./searches.ts";
import { draftDrift, draftLists, DraftUnread, unknownLists, onlyCutDrift, onlyListFix, readFailed, needsFreezeRecord, readDraftFreeze, rebuildCommand, recordMissingAudienceFilters, sameDraft, type DraftFreeze } from "./freeze.ts";
import { buildTriggerNames, checkedPlanTriggers, type GoLiveEdit, goLiveBuildErrors, goLiveEdits, goLiveReplanMessage } from "./golive.ts";
import { givenValues, loadPrereqs, loadSetup, playSettings } from "./setup.ts";
import { type AppliedEdit, applyGoLive, goLiveJournal, movedSince, readBackPublished, revertGoLive } from "./golive-publish.ts";
import { askedOf, type Converted, earlierConversion, functionLeft, functionsLeft, justConverted, leftByConversion, leftUnconfirmed, lookForFunction, looksAgain, madeSince, notAsMade } from "./conversion.ts";
import { NO_RECORD, cantFinish, deletedInClay, endPlay, liveUnanswered, neverShown, notApproved, pauseCommand, settleAccepted, wentLiveSince } from "./way-on.ts";
import { draftOffApproval, liveOffApproval } from "./live-approved.ts";
import { clayPassing, type Passing } from "./passing.ts";
import { earlierPublish } from "./earlier-publish.ts";
import { CUT_OFF, ALREADY_DECIDED, capReasons, clayFailure, draftAtFault, type DraftRefusal, draftNames, draftRefusal, earlierPublishes, errorMessage, keptReasons, keptRefusal, MAY_LAND, NO_ACCESS, type Refused, reopenForDraft, settleSeenLive, UNCLEAR, UNDECIDED } from "./publish-refusal.ts";
import { approvalDecision, HeldRequest, liveWaysOn, type MayLand, stillOut, WENT_LIVE } from "./live-version.ts";
import { describeSibling } from "./live-workflows.ts";
import { liveBesides } from "./overlap.ts";
import { costLimitLines, liveCostLinesOf } from "./gate-block.ts";
import { adviseOnCredits, measuredLine, withoutCostCaps } from "./credits.ts";
import { keptSignals } from "./engine-signals.ts";
import { type AtPublish, firstLiveCheck, liveNotes, neverOnAtPublish, neverOnReopen, offUnseen } from "./gate-steps.ts";
import { writeNativeOps } from "./handoff.ts";
import { sourceNotes } from "./live-source.ts";
import { dropPause, isPaused, isStopped, partOfIt, pausePath, type PauseRecord, standingPause } from "./pause-record.ts";
import { checkExpectedStops } from "./expected-stops.ts";
import { stepFieldErrors } from "./step-fields.ts";
import { recordFunctionContracts } from "./function-records.ts";

/**
 * Deterministic checks the engine runs itself after an agent stage. Agents claim; the engine verifies.
 */

function clay(f: Factory, play: PlayState, stage: StageId, args: string[]) {
  return clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
}

/** A read the engine's own checks depend on: a transport or login failure throws ClayUnavailableError (the stage blocks) instead of scoring the agent's output as invalid. */
function checkRead(f: Factory, play: PlayState, stage: StageId, args: string[]) {
  const r = clay(f, play, stage, args);
  if (r.exitCode !== 0) throwIfClayUnavailable(r);
  return r;
}

/** The approval request id in a Clay `approval_required` error, if that's what this is. */
function approvalRequestId(stderr: string): string | null {
  try {
    const e = (JSON.parse(stderr.trim()) as { error?: { code?: string; details?: { actionApprovalRequestId?: string } } }).error;
    return e?.code === "approval_required" && e.details?.actionApprovalRequestId ? e.details.actionApprovalRequestId : null;
  } catch {
    const m = /"actionApprovalRequestId"\s*:\s*"(aar_[A-Za-z0-9]+)"/.exec(stderr);
    return stderr.includes("approval_required") && m ? m[1]! : null;
  }
}

/** A Verify call of a function play: clayx records its dataset runs with their trigger. */
type StageCall = Omit<LedgerCall, "testRuns"> & { testRuns?: { triggerId: string; rowId: string; runId: string }[] };

function stageCalls(f: Factory, play: PlayState, stage: StageId, since: string): StageCall[] {
  return (readLedger(f, play.client).calls as StageCall[]).filter((e) => e.play === refString(play) && e.stage === stage && e.mode === f.config.clay && e.ts >= since);
}

const groupGraph = z.object({ summary: z.object({ workflowId: z.string(), nodeGroups: z.array(z.object({ id: z.string(), nodes: z.array(z.object({ id: z.string().min(1) })).min(2) })) }) });

/** The steps of the function group Build made, or null when it isn't there as recorded. `unread` hears why when Clay didn't show it. */
function functionGroup(f: Factory, play: PlayState, build: BuildRecord, unread?: (why: string) => void): string[] | null {
  const own = loadResources(f, loadClient(f, play.client)).filter((r) => r.stage === "build" && r.play === refString(play));
  if (!own.some((r) => r.kind === "workflow" && r.id === build.workflowId) ||
      !own.some((r) => r.kind === "node-group" && r.workflowId === build.workflowId && r.id === build.functionGroupId)) return null;
  const wf = clay(f, play, play.stage, ["workflows", "get", build.workflowId]);
  const draft = z.object({ id: z.literal(build.workflowId), publishedSnapshotId: z.null() }).safeParse(wf.json);
  if (wf.exitCode) unread?.(`workflows get exit ${wf.exitCode}`);
  if (wf.exitCode || !draft.success) return null;
  const graph = clay(f, play, play.stage, ["workflows", "graph", "get", build.workflowId]);
  if (graph.exitCode || !(graph.json as { summary?: unknown } | undefined)?.summary) unread?.(`graph get exit ${graph.exitCode}`);
  const data = groupGraph.safeParse(graph.json);
  if (graph.exitCode || !data.success || data.data.summary.workflowId !== build.workflowId) return null;
  const ids = data.data.summary.nodeGroups.find((g) => g.id === build.functionGroupId)?.nodes.map((n) => n.id);
  return ids && new Set(ids).size === ids.length && ids.every((id) => build.nodes.some((n) => n.id === id)) ? ids.sort() : null;
}

/** The write switches the client declares, from its own files: the play folder's copies are agent-writable. */
function liveWriteSwitches(f: Factory, clientId: string): WriteSwitchInput[] {
  const decided = constraintDecisions(f, clientId).flatMap((d) => {
    const parsed = parseConstraintValue(d.key, d.value);
    return parsed.ok ? (parsed.constraint.writeSwitch ?? []) : [];
  });
  const shortlist = join(clientDir(f, clientId), "functions.md");
  return [
    ...loadStandards(f, clientId).flatMap((s) => s.writeSwitch ?? []),
    ...decided,
    ...(existsSync(shortlist) ? shortlistWriteSwitches(readFileSync(shortlist, "utf8")).switches : []),
  ];
}

/**
 * What the draft writes to Audiences, against the client's field map (ORCHID-286). Checked after Build, where the
 * agent can still fix it, and again at Verify, so a later edit can't slip past. A client without a map costs no read.
 */
export function fieldMapErrors(f: Factory, play: PlayState, stage: "build" | "verify", workflowId: string): string[] {
  const map = loadFieldMap(f, play.client);
  if (!Object.keys(map).length) return [];
  const read = checkRead(f, play, stage, ["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const graph = read.json as { nodes?: Array<Record<string, unknown>>; summary?: { edges?: unknown } } | undefined;
  if (read.exitCode !== 0 || !Array.isArray(graph?.nodes)) return [`could not read the draft to check its Audiences writes against the field map: ${errorMessage(read.stderr)}`];
  const facts = readWorkspaceFacts(join(clientDir(f, play.client), "workspace.json"));
  const fields = Object.values(facts?.fields ?? {}).flat();
  const created = loadResources(f, loadClient(f, play.client)).filter((r) => r.kind === "field");
  const own = new Set([
    ...Object.values(loadSetup(f, play)?.fields ?? {}),
    ...created.flatMap((r) => [r.id, r.name]),
    ...fields.filter((x) => x.name.startsWith("[GREENWARE] ")).map((x) => x.id),
  ]);
  const errors = fieldWriteErrors({
    client: play.client,
    map,
    nodes: graph.nodes.map((n) => ({ id: String(n.id ?? n.nodeId), name: typeof n.name === "string" ? n.name : "", body: n })),
    summaryEdges: graph.summary?.edges,
    switches: liveWriteSwitches(f, play.client),
    own,
    names: new Map(fields.map((x) => [x.id, x.name])),
  });
  if (!errors.length) return [];
  const notes = [
    ...(errors.some((e) => e.includes("gw client decide")) ? [`A change to the field map voids Gate A. After one, a person runs gw reopen ${refString(play)} --gate A --comment "<what changed>" so the plan is written against it.`] : []),
    ...(stage === "verify" ? [`Build writes the draft: after a fix, gw retry ${refString(play)} --from build.`] : []),
  ];
  return [...errors, ...notes];
}

/** How Build's stop begins when a ruling sent the play back and the draft in Clay is as it was. */
const NO_CHANGES = "No Clay changes since the last rejection or Gate A ruling";
/** What it says beside that when Build had begun to change the draft before the ruling: then it isn't the draft anybody tested. */
const HALF_CHANGED = "The draft isn't the one Build last recorded, though";
/** Build's checks found nothing wrong with the draft, only that it is as it was. */
export const onlyUnchanged = (errors: string[]): boolean => errors.length === 1 && errors[0]!.startsWith(NO_CHANGES);

/**
 * Build stopped because it changed nothing, and nothing else is wrong with the draft (postBuildChecks says that first):
 * a person may say that it stands. Never after a fix list from Verify or Audit, which asks for a change; one with only
 * what a person ruled on Audit's findings (`ruled`) doesn't.
 */
export function draftMayStand(f: Factory, play: PlayState): boolean {
  const feedback = play.gateFeedback;
  if (play.stage !== "build" || play.goLive || !feedback?.buildPending || (feedback.loop && !feedback.ruled)) return false;
  const last = play.attempts.at(-1);
  return last?.stage === "build" && last.outcome === "flawed" && onlyUnchanged(last.errors) && !last.errors[0]!.includes(HALF_CHANGED) && readSnapshot(f, play).snap !== null;
}

/** Build changed nothing since the last ruling, and left the draft half changed before it: only Build can finish that. */
export function draftHalfChanged(play: PlayState): string | null {
  const last = play.stage === "build" ? play.attempts.at(-1) : undefined;
  return last?.outcome === "flawed" && onlyUnchanged(last.errors) && last.errors[0]!.includes(HALF_CHANGED) ? /though: (.+?) changed before it\./.exec(last.errors[0]!)?.[1] ?? "" : null;
}

const WRITES = new Set(["build", "segment", "testdata"]);

/**
 * Whether Build sent Clay anything that can change it since `at`, from the client's ledger. A call that failed or never
 * answered counts: Clay may have done it. The ledger is outside the play folder, which agents write.
 */
function buildWrites(f: Factory, play: PlayState): (at: string) => boolean {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, play.client);
  const sent = [...calls.filter((e) => !e.denied), ...interrupted, ...inFlight, ...resolved.filter((e) => e.resolution.outcome === "happened")];
  const times = sent.filter((e) => e.play === refString(play) && e.stage === "build" && WRITES.has(e.class) && !e.args.some((arg) => /^--dry-run(?:=|$)/.test(arg))).map((e) => e.ts);
  return (at) => times.some((ts) => ts >= at);
}

/**
 * The draft as it is, kept in the signed state before Build first starts on what a person asked for, so that Gate B can
 * say what Build changed after it. Throws ClayUnavailableError; a workflow Clay doesn't have any more is kept as unread.
 */
export function recordBuildStart(f: Factory, play: PlayState): PlayState {
  if (!startOwed(play)) return play;
  // The draft the person knows first, then whatever else Build had begun: it may go on in a workflow it was stopped in.
  const ids = new Set([...(play.builtDraft ? [play.builtDraft.workflowId] : []), ...workflowScope(f, loadClient(f, play.client), play).ids]);
  const drafts = [...ids].map((id) => {
    const read = readDraftFreeze(f, play, id, "human", true); // no stage runs yet, and only a running Build may call Clay
    return [id, typeof read === "string" ? null : read.parts] as const;
  });
  return savePlay(f, withBuildStart(loadPlay(f, play), Object.fromEntries(drafts)));
}

/** After a Verify that Build didn't run before (a rejection with `--to verify`): what was asked is on the signed record too. */
export function recordAsked(f: Factory, play: PlayState): void {
  const snap = play.asked?.length ? snapshotOf(f, play) : null;
  if (!snap || play.asked!.every((x) => snap.keptDraft?.some((k) => k.at === x.at && k.gate === x.gate))) return;
  writeSignedRecord(f, join(playDir(f, play), "snapshot.json"), "snapshot.json", snapshotRecord({ ...snap, keptDraft: keptDraftNow(play, snap.keptDraft, null, { by: "verify" }) }));
}

/** Why the draft can't be kept as it is, or null: it has to be the one Build recorded, which was tested. */
function keepProblem(f: Factory, play: PlayState, snap: SnapshotRecord, now: DraftFreeze): string | null {
  const name = refString(play);
  const ways = `To let Build finish: gw retry ${name} --from build. To say what to change instead: gw reopen ${name} --gate A --comment "<what to change in the draft>"`;
  const changed = changedSinceSnapshot(f.root, snap, now);
  if (!changed) return `The draft can't be kept as it is: an earlier gw recorded it, without what its steps were. ${ways}`;
  if (!changed.length) return null;
  return buildWrites(f, play)(snap.takenAt)
    ? `The draft can't be kept as it is: Build had started to change it, and it isn't the draft that was tested. Changed so far: ${changed.join(", ")}. ${ways}`
    : `The draft can't be kept as it is: it was changed in Clay after Build recorded it, by no command of Build's. Changed: ${changed.join(", ")}. ${ways}`;
}

/** The same for `gw retry --from verify`, read from Clay now. Throws ClayUnavailableError. */
export function keepDraftProblem(f: Factory, play: PlayState): string | null {
  const snap = snapshotOf(f, play);
  if (!snap) return `Build hasn't recorded a draft of ${refString(play)} yet, so there is none to keep: gw retry ${refString(play)}`;
  const now = readDraftFreeze(f, play, snap.workflowId, "human", true);
  return typeof now === "string" ? `${now}, so nobody can tell whether it is the draft that was tested. gw retry ${refString(play)} --from build` : keepProblem(f, play, snap, now);
}

/**
 * What Clay's own validation finds wrong with the draft Verify is about to test, [] when it passes or gives no verdict.
 * Build passed it once, but an older gw's draft may name inputs Clay no longer takes, and then no test run says anything.
 */
export function draftErrorsBeforeVerify(f: Factory, play: PlayState): string[] {
  const snap = snapshotOf(f, play);
  const wf = snap?.workflowId;
  const verdict = wf ? (clay(f, play, "verify", ["workflows", "graph", "validate", wf]).json as { valid?: unknown; errors?: { message?: unknown }[] } | undefined) : undefined;
  if (verdict?.valid !== false) return [];
  const found = (Array.isArray(verdict.errors) ? verdict.errors : []).flatMap((e) => (typeof e?.message === "string" && e.message ? [e.message] : []));
  return found.length ? capReasons(keptReasons(f, play, snap, found)).map((x) => `Clay refuses the draft: ${x} (${clayWordsAt(play)})`) : ["Clay refuses the draft and names no reason"];
}

/**
 * After Build: the graph must validate, every `nodes update` must have been read back, and the engine
 * records the exact draft (snapshot id, credit estimate, diagram) that Verify, Audit and Gate B review.
 */
export function postBuildChecks(f: Factory, play: PlayState, attemptStartedAt: string, stands = false): string[] {
  const dir = playDir(f, play);
  const build = readJson(join(dir, "build.json"), BuildRecord);
  const errors: string[] = [];
  const wf = build.workflowId;
  if (!workflowScope(f, loadClient(f, play.client), play).ids.has(wf)) return [`workflow ${wf} does not belong to this play; use the workflow created by this play`];
  const members = buildsFunction(play.deliverable) ? functionGroup(f, play, build) : null;
  if (buildsFunction(play.deliverable) && !members) return ["build.json: functionGroupId must name a group created by this play in its own unpublished workflow; list its member nodes"];

  const v = checkRead(f, play, "build", ["workflows", "graph", "validate", wf]);
  if (members && (v.json as { valid?: boolean } | undefined)?.valid !== true) errors.push("Clay did not confirm the function draft is valid");
  if (v.exitCode !== 0) {
    const issues = ((v.json as { errors?: Array<{ message: string }> } | undefined)?.errors ?? []).map((e) => e.message);
    // The steps Build just made aren't in snapshot.json yet, so their names come from its own build.json.
    errors.push(...(issues.length ? keptReasons(f, play, null, issues, `build ${attemptStartedAt}`, build.nodes.map((n) => n.name)).map((m) => `graph validate: ${m} (${clayWordsAt(play)})`) : [`graph validate failed: ${errorMessage(v.stderr)}`]));
  }

  // Read-back discipline: `nodes update` replaces incomingEdges wholesale, so every update must be followed
  // by a read of that node (or the graph) before the stage ends. Read from the client's ledger, which clayx
  // writes outside the play folder (the play's events.jsonl is agent-writable).
  const buildCalls = readLedger(f, play.client).calls.filter((e) => e.play === refString(play) && e.stage === "build");
  const feedback = play.gateFeedback;
  const calls = buildCalls.filter((e) => e.ts >= attemptStartedAt);
  calls.forEach((e, i) => {
    const args = e.args ?? [];
    // A help call (`nodes update --help`) edits nothing; only a real update with a node id needs a read-back.
    const isHelp = args.includes("--help") || args.includes("-h");
    if (args[0] === "workflows" && args[1] === "nodes" && args[2] === "update" && e.exitCode === 0 && !isHelp && args[4]) {
      const node = args[4];
      const readBack = calls.slice(i + 1).some((later) => {
        const a = later.args ?? [];
        return (a[1] === "nodes" && a[2] === "get" && a[4] === node) || (a[1] === "graph" && a[2] === "get");
      });
      if (!readBack) errors.push(`node ${node} was updated but never read back (nodes update replaces incomingEdges wholesale)`);
    }
  });
  // After the ledger is read, so this read is never taken for Build's own. Its errors come first, because they name the
  // field: Clay may keep a wrongly named one without a word (ORCHID-796).
  const graphRead = checkRead(f, play, "build", ["workflows", "graph", "get", wf, "--mode", "full"]);
  errors.unshift(...stepFieldErrors(graphRead.json));
  if (errors.length) return errors;
  const fieldErrors = fieldMapErrors(f, play, "build", wf);
  if (fieldErrors.length) return fieldErrors;

  /** The draft's steps, read once: the graph is checked, and the opt-out lists in it are recorded. */
  let graphBody: unknown;
  // ORCHID-425: a workflow's draft must be the graph Gate A approved, or Build records every difference with a reason.
  // Function plays have no plan graph; their contract assertions carry no pathNode, so this is a workflow check.
  let repsHash: string | undefined;
  let repsUnchecked: boolean | undefined;
  let ownerFieldUnseen: string[] | undefined;
  let steps: unknown;
  /** What is wrong with the draft, all of it: a Build gets one retry, and fixes only what it is told. */
  const wrong: string[] = [];
  let planDiff: { source: "table"; differences: string[] } | undefined;
  /** Assertions whose pathNode is a trigger, checked against the draft's triggers once their types are read. */
  const triggerPaths: Array<{ id: string; pathNode: string; trigger: PathTrigger }> = [];
  if (play.deliverable === "workflow") {
    const plan = planGraph(dir);
    if (!plan) return ["plan.md's ## Graph has no node table (| Node | Type | Goes to |), so Build cannot show the draft is the graph Gate A approved; replan so the approved graph is machine-readable"];
    graphBody = graphRead.json;
    const built = graphRead.exitCode === 0 ? builtGraph(graphRead.json) : null;
    if (!built) return [`could not read the built graph to compare it with the plan: ${errorMessage(graphRead.stderr)}`];
    steps = graphRead.json;
    const differences = graphDifferences(plan.graph, built);
    const unrecordedGraph = uncoveredDifferences(differences, build.planDeltas);
    wrong.push(...unrecordedGraph.map((d) => `${describeDifference(d)}; build it as planned, or record the change in build.json planDeltas as ${deltaExample(d)}`));
    const contractFile = join(dir, "contract.json");
    if (existsSync(contractFile)) {
      let contract: Contract | null = null;
      try {
        contract = Contract.parse(JSON.parse(readFileSync(contractFile, "utf8")));
      } catch {
        contract = null;
      }
      if (!contract) return ["contract.json is unreadable, so Build cannot check that each assertion's pathNode exists in the built graph"];
      const scope = { nodes: built.nodes, ...pathTriggers(dir, loadPrereqs(dir)?.triggers ?? []) };
      const missing: string[] = [];
      for (const a of contract.assertions) {
        if (!a.pathNode) continue;
        const target = resolvePathNode(a.pathNode, scope);
        if (target.kind === "trigger") triggerPaths.push({ id: a.id, pathNode: a.pathNode, trigger: target.trigger });
        else if (target.kind === "none") missing.push(`contract.json ${a.id} names pathNode "${a.pathNode}", but the built graph has no node by that name (it has ${pathNodeChoices(scope)}); build the node the contract names, or replan so ${a.id} names a node that exists (a plan delta cannot waive this)`);
        else if (target.kind === "ambiguous") missing.push(`contract.json ${a.id} names pathNode "${a.pathNode}", which fits more than one name in the built graph and its triggers (${target.matches.join(", ")}); keep the contract's name on the one that proves ${a.id} and rename the others`);
      }
      wrong.push(...missing);
    }
    const reasons = deltaReasons(differences, build.planDeltas);
    planDiff = { source: plan.source, differences: differences.map((d) => differenceLine(d, reasons.get(`${d.kind}:${d.key}`))) };
    // ORCHID-249: every planned factory suppression list must sit in the built workflow with its generated code verbatim and wired downstream.
    if (existsSync(join(dir, "plan.md"))) {
      const lists = planSuppressionLists(readFileSync(join(dir, "plan.md"), "utf8"));
      if (lists.length) {
        // Node and edge reads go through builtGraph, the one parser of Clay's graph shapes; only `code` comes from the raw node.
        const raw = graphRead.json as { nodes?: unknown[]; summary?: { nodes?: unknown[] } } | undefined;
        const rawNodes = (Array.isArray(raw?.nodes) ? raw.nodes : Array.isArray(raw?.summary?.nodes) ? raw.summary.nodes : []) as Array<Record<string, unknown> & { name?: string }>;
        const supErrors: string[] = [];
        for (const name of lists) {
          const expectedName = `[GREENWARE] suppress: ${name}`;
          if (!built?.nodes.some((n) => n.name === expectedName && n.type === "code")) {
            supErrors.push(`the built workflow has no code node named "${expectedName}" for planned suppression list "${name}"`);
            continue;
          }
          const pyPath = join(clientDir(f, play.client), "suppression", `${name}.py`);
          if (existsSync(pyPath)) {
            const expectedCode = readFileSync(pyPath, "utf8").trim();
            const node = rawNodes.find((n) => n.name === expectedName);
            const script = node ? stepScript(node) : null;
            // Not read is not "wrong": it is recorded as not known below, and a person answers for it at Gate B.
            if (script !== null && script.trim() !== expectedCode) {
              supErrors.push(`node "${expectedName}" does not hold clients/${play.client}/suppression/${name}.py verbatim; copy the generated handler unchanged`);
            }
          }
          if (!built.edges.some((e) => e.from === expectedName)) {
            supErrors.push(`node "${expectedName}" has no outgoing edge: downstream steps must act on its \`clear\` output`);
          }
        }
        wrong.push(...supErrors);
      }
    }
    const reps = repsGraphErrors(f, play, graphRead.json, attemptStartedAt);
    wrong.push(...reps.errors);
    repsHash = reps.hash;
    repsUnchecked = reps.trustsList;
    ownerFieldUnseen = reps.ownerUnseen;
  }
  // Who gets what it sends or writes outside Clay (ORCHID-772): checked against the plan, and kept for Gate B to show.
  if (!steps) {
    const read = checkRead(f, play, "build", ["workflows", "graph", "get", wf, "--mode", "full"]);
    if (read.exitCode !== 0) return [`could not read the draft's steps to check who gets what: ${errorMessage(read.stderr)}`];
    steps = read.json;
  }
  const facts = draftFacts(f, play, (args) => answerOf(checkRead(f, play, "build", args)));
  const { sends, errors: sendErrors } = draftSends({
    graph: steps, facts, says: play.deliverable === "workflow" ? planned(dir) : null,
    settings: play.deliverable === "workflow" ? playSettings(f, play).map((x) => x.name) : [],
    onList: onRepList(f, play.client),
    ownerFields: play.deliverable === "workflow" ? ownerFieldNames(f, play) : [],
    ref: refString(play),
  });
  wrong.push(...sendErrors);

  const snaps = checkRead(f, play, "build", ["workflows", "snapshots", "list", wf]);
  const latest = (snaps.json as { data?: Array<{ id: string; hash?: string }> } | undefined)?.data?.[0];
  if (snaps.exitCode !== 0 || !latest) return [...wrong, `could not read the workflow's snapshots: ${errorMessage(snaps.stderr)}`];
  const rerecord = needsFreezeRecord(f, play);
  const freeze = readDraftFreeze(f, play, wf, "build");
  if (typeof freeze === "string") return [...wrong, freeze];
  // Not this play's own: Build writes it anew below, whatever the draft was before (needsFreezeRecord).
  const before = readSnapshot(f, play).snap;
  // On content when Build recorded it: Clay re-creates a node's edges (new ids) on any update, so a no-op write
  // moves the snapshot without changing the draft (GitHub #163). Older records fall back to the snapshot.
  // Where a step sits on the canvas is no change either.
  const changedParts = before && before.workflowId === wf ? changedSinceSnapshot(f.root, before, freeze) : null;
  const changedDraft = !before || before.workflowId !== wf || (changedParts ? changedParts.length > 0 : before.hash && latest.hash ? before.hash !== latest.hash : before.snapshotId !== latest.id);
  if (stands && before) {
    const problem = keepProblem(f, play, before, freeze);
    if (problem) return [...wrong, problem];
  }
  const calledSince = (since: string) => buildCalls.filter((e) => e.ts >= since && e.exitCode === 0 && !e.args.some((arg) => /^--dry-run(?:=|$)/.test(arg)));
  let unchanged: string | null = null;
  let ruledUnchanged: SnapshotRecord["ruledUnchanged"];
  if (feedback?.buildPending && !rerecord) {
    const changed = calledSince(feedback.at).some((e) => e.class === "segment" || ((e.class === "build" || e.class === "testdata") && e.args.includes(wf) && (changedDraft || e.changedRows)));
    // A ruling may leave nothing to change in the draft: a Gate B rejection that only asks for new test runs, or a Gate A
    // approved again for what this draft already does. Build says so in build.json, or a person does (`stands`), and
    // the play goes on to Verify; Gate B shows either next to what the person asked for (kept-draft.ts). A fix list from
    // Verify or Audit is never that, with two exceptions. One is a first step that failed on every real record: Build may
    // find that the step is right (ORCHID-782). The other has only what a person ruled on Audit's findings, which may be
    // settled outside the draft (ORCHID-744): then the draft has to be exactly the one Audit read.
    const ruled = feedback.ruled === true && !changedDraft;
    const mayStand = feedback.firstStep === true || ruled || (!feedback.loop && (feedback.gate === "A" ? before?.workflowId === wf : feedback.gate === "B" || stands));
    if (!changed && !(mayStand && (stands || saysSomething(build.retestOnly)))) {
      const without = feedback.firstStep ? "if the step is right as it is" : feedback.ruled ? "if the person's ruling on Audit's findings needs no change to the draft" : feedback.gate === "B" ? "if it only calls for new test runs" : "if the draft already does all that the approved spec and plan ask for";
      unchanged = `${NO_CHANGES}. Apply the feedback to the draft and read it back${mayStand ? `; ${without}, set "retestOnly" in build.json to why and make no edit, and the play goes on to Verify` : ""}.${changedParts?.length ? ` ${HALF_CHANGED}: ${changedParts.join(", ")} changed before it.` : ""}`;
    } else if (ruled && before) { // test rows are no change to the draft
      const reason = agentWords(build.retestOnly ?? "", 400);
      ruledUnchanged = { snapshotId: before.snapshotId, ...(stands ? { by: "person" } : { by: "build", ...(reason ? { reason } : {}) }) };
    }
  }
  const unrecorded = recordMissingAudienceFilters(f, play);
  if (unrecorded) return [...wrong, unrecorded];
  let planTriggers: Record<string, string> | undefined;
  let optOuts: Pick<SnapshotRecord, "optOuts" | "unusedSuppressions"> = {};
  let goLiveChanges: GoLiveEdit[] = [];
  if (play.deliverable === "workflow") {
    // The tested draft keeps the test values: golive.md's edits are Publish's to apply, after Gate B.
    const edits = goLiveEdits(f, play);
    if (typeof edits === "string") return [...wrong, goLiveReplanMessage(play, edits)];
    goLiveChanges = edits;
    const checked = checkedPlanTriggers(
      buildTriggerNames(dir),
      loadPrereqs(dir)?.triggers ?? [],
      Object.entries(freeze.triggerSettings).map(([id, settings]) => ({ id, triggerType: String(settings.triggerType ?? "") })),
    );
    if (checked.errors.length) return [...wrong, ...checked.errors];
    planTriggers = checked.planTriggers;
    const draftTriggers = Object.entries(freeze.triggerSettings).map(([id, settings]) => ({ id, type: String(settings.triggerType ?? "") }));
    const recorded = new Map(Object.entries(planTriggers).map(([id, name]) => [name, id]));
    const unbound = triggerPaths.filter((p) => !draftTriggerId(p.trigger, draftTriggers, recorded));
    if (unbound.length) {
      wrong.push(...unbound.map((p) => `contract.json ${p.id} names pathNode "${p.pathNode}", the plan's trigger "${p.trigger.name}" (${p.trigger.type}), but the draft ${draftTriggers.some((t) => t.type === p.trigger.type) ? "has several triggers of that type and build.json doesn't say which it is" : "has no trigger of that type; create it"}. Record it in build.json as "triggers": [${JSON.stringify({ name: p.trigger.name, id: "<the draft trigger's id>" })}]`));
    }
    const goLive = goLiveBuildErrors((args) => checkRead(f, play, "build", args), wf, edits, new Map(Object.entries(planTriggers).map(([id, name]) => [name, id])));
    wrong.push(...goLive);
    if (!wrong.length) optOuts = builtOptOuts(f, play, freeze, edits, new Map(Object.entries(planTriggers).map(([id, name]) => [name, id])), (args) => checkRead(f, play, "build", args));
  }
  // Every list the steps hold, planned or not: feedback at Gate B can add one that no plan names.
  let lists: BuiltLists | undefined;
  const read = (args: string[]) => checkRead(f, play, "build", args);
  if (members || play.deliverable === "workflow") {
    if (members) {
      const graph = checkRead(f, play, "build", ["workflows", "graph", "get", wf, "--mode", "full"]);
      if (graph.exitCode !== 0) return [...wrong, `could not read the built function to record which opt-out lists it holds: ${errorMessage(graph.stderr)}`];
      graphBody = withOutputs(read, wf, graph.json);
    }
    lists = builtLists(f, play, graphBody, read, members ?? undefined, goLiveChanges);
    wrong.push(...lists.errors);
  }
  if (wrong.length) return wrong;
  // Last, so it stands alone only when nothing else is wrong: what the draft does lack is said first, and keeping the draft
  // as it is (`gw retry --from verify`) is offered only where that works.
  if (unchanged) return [unchanged];
  if (buildsFunction(play.deliverable)) optOuts = builtOptOuts(f, play, freeze, [], new Map(), (args) => checkRead(f, play, "build", args));
  const called = [...new Set(Object.values(freeze.draftNodes).flatMap((n) => functionsIn(n.tools)))].map((id) => ({ id, holds: holdsWaterfall(id, facts) }));
  const takenAt = nowIso();
  const keptDraft = keptDraftNow(play, before?.keptDraft, { workflowId: wf, parts: freeze.parts, wroteSince: buildWrites(f, play) }, stands ? { by: "person" } : { by: "build", reason: build.retestOnly });
  const est = clay(f, play, "build", ["workflows", "estimate-credits", wf, "--snapshot-id", latest.id]);
  const ec = SnapshotRecord.shape.estimatedCredits.safeParse((est.json as { estimatedCredits?: unknown } | undefined)?.estimatedCredits);
  writeSignedRecord(
    f,
    join(dir, "snapshot.json"),
    "snapshot.json",
    snapshotRecord({
      play: refString(play),
      workflowId: wf,
      snapshotId: latest.id,
      ...(members ? { functionTarget: { play: refString(play), mode: f.config.clay, workspaceId: loadClient(f, play.client).clayWorkspaceId, groupId: build.functionGroupId, nodeIds: members } } : {}),
      hash: latest.hash,
      triggerSettings: freeze.triggerSettings,
      triggerHashes: freeze.triggerHashes,
      ...(planTriggers ? { planTriggers } : {}),
      workflowSettings: freeze.workflowSettings,
      ...optOuts,
      // Recorded also when it holds none: every later check then knows Build looked.
      ...(lists ? { suppressionHashes: lists.hashes, suppressionFrom: "steps" as const, ...(lists.unknown.length ? { uncheckedLists: lists.unknown, ...(lists.unnamed ? { uncheckedUnnamed: true as const } : {}) } : {}), ...(Object.keys(lists.onlyChecked).length ? { onlyCheckedLists: lists.onlyChecked } : {}), ...(Object.keys(lists.applied).length ? { appliedLists: lists.applied } : {}), ...(Object.keys(lists.steps).length ? { listSteps: lists.steps } : {}) } : {}),
      ...(repsHash ? { repsHash } : {}),
      ...(repsUnchecked ? { repsUnchecked: true as const } : {}),
      ...(ownerFieldUnseen ? { ownerFieldUnseen } : {}),
      sends,
      draftNodes: freeze.draftNodes,
      draftParts: freeze.parts,
      ...(planDiff ? { planGraph: planDiff } : {}),
      ...(keptDraft.length ? { keptDraft } : {}),
      ...(ruledUnchanged ? { ruledUnchanged } : {}),
      waterfallsInFunctions: { holds: called.filter((x) => x.holds).map((x) => x.id), unsure: called.filter((x) => x.holds === null).map((x) => x.id) },
      takenAt,
      estimatedCredits: est.exitCode === 0 && ec.success ? ec.data : null,
    }),
  );
  writeBuiltGraph(f, play, { workflowId: wf, snapshotId: latest.id }, freeze.graph);
  keepGraphOut(f, play, { written: true });
  // The signed state names the draft too, so a snapshot.json of another workflow or an earlier Build is told apart.
  savePlay(f, { ...loadPlay(f, play), builtDraft: { workflowId: wf, snapshotId: latest.id, takenAt } });
  if (play.deliverable === "workflow") noteDraftValues(f, play, latest.id, freeze.graph, givenValues(f, play), Object.values(freeze.rawTriggers));
  const d = clay(f, play, "build", ["workflows", "diagram", wf]);
  const diagram = (d.json as { diagram?: string } | undefined)?.diagram;
  if (diagram) writeAtomic(join(dir, "workflow.built.mmd"), hideClayText(`${diagram}\n`));
  return [];
}

export interface VerificationOutcome {
  failed: Verification["verdicts"];
  unverified: Verification["verdicts"];
}

/** A run starting isn't a pass. Independently check its input provenance, snapshot and completed group steps. */
export function postFunctionVerifyChecks(f: Factory, play: PlayState, attemptStartedAt: string): string[] {
  const dir = playDir(f, play);
  const snap = snapshotOf(f, play);
  const target = snap?.functionTarget;
  let build: BuildRecord;
  let report: Verification;
  try {
    build = readJson(join(dir, "build.json"), BuildRecord);
    report = readJson(join(dir, "verification.json"), Verification);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!snap || !target || target.mode !== f.config.clay || target.workspaceId !== loadClient(f, play.client).clayWorkspaceId || target.play !== refString(play) || build.workflowId !== snap.workflowId || build.functionGroupId !== target.groupId ||
      report.snapshotId !== snap.snapshotId || JSON.stringify(functionGroup(f, play, build)) !== JSON.stringify(target.nodeIds)) {
    return ["Verify must test the play's own, engine-recorded function group and snapshot"];
  }
  const wf = snap.workflowId;
  const calls = stageCalls(f, play, "verify", snap.takenAt).filter((e) => e.args[3] === wf);
  const receipts = calls.filter((e) => e.ts >= attemptStartedAt && e.exitCode === 0).flatMap((e) => e.testRuns ?? []);
  /** When each run was asked for. A test a person approved in Clay may be from an earlier attempt. */
  const askedAt = new Map(calls.flatMap((e) => (e.testRuns ?? []).map((r) => [r.runId, Date.parse(e.ts)] as const)));
  for (const call of calls.filter((e) => e.heldTestId)) {
    const id = call.heldTestId!;
    const value = (key: string) => call.args.find((a) => a.startsWith(key + "="))?.slice(key.length + 1) ?? (call.args.includes(key) ? call.args[call.args.indexOf(key) + 1] : undefined);
    const rows = value("--rows")?.split(",").sort();
    const trigger = value("--trigger");
    const read = checkRead(f, play, "verify", ["approvals", "get", id]);
    const held = z.object({
      id: z.literal(id), action: z.literal("workflows.test-data.run"), decision: z.enum(["approved", "denied"]).nullable(), result: z.unknown(),
      input: z.object({ workflowId: z.literal(wf), input: z.object({ triggerId: z.string(), rowIds: z.array(z.string()) }).strict() }),
    }).safeParse(read.json);
    if (read.exitCode || !held.success || !rows?.length || JSON.stringify(rows) !== JSON.stringify([...held.data.input.input.rowIds].sort()) ||
        (trigger && held.data.input.input.triggerId !== trigger)) return [`Cannot confirm the bounded test rows and target of Clay approval ${id}; inspect it in Clay, do not resubmit`];
    if (held.data.decision === null) return [`Test approval ${id} is pending. Review that bounded test in Clay, then retry Verify without submitting a second test`];
    if (held.data.decision === "denied") continue;
    const runs = extractTestRuns(held.data.result);
    const result = z.object({ status: z.literal(200).optional(), body: z.object({
      failedRowIds: z.array(z.unknown()).max(0),
    }) }).safeParse(held.data.result);
    // This held test named exact rows, so a run with no row cannot account for one of them.
    const rowRuns = runs.filter((r): r is { rowId: string; runId: string } => r.rowId !== null);
    if (!result.success || JSON.stringify(rowRuns.map((r) => r.rowId).sort()) !== JSON.stringify(rows)) {
      return [`Approved test ${id} did not return run IDs for its exact rows; inspect the executed request in Clay, do not resubmit`];
    }
    for (const r of rowRuns) askedAt.set(r.runId, Date.parse(call.ts));
    receipts.push(...rowRuns.map((r) => ({ runId: r.runId, rowId: r.rowId, triggerId: held.data.input.input.triggerId })));
  }
  // A routine or function started by hand (ORCHID-604) has no source of real rows: its group must still run, on any
  // rows, and its graph-check assertions are proven by the check. A dataset-backed trigger keeps the real-row rule.
  const rowless = rowlessPlay(draftTriggerTypes(snap), []);
  const checked = verifyCalls(f, play, Date.parse(snap.takenAt));
  const nodeTests = rowless ? checked.filter((e) => isCommand(e, "workflows", "nodes", "test") && e.args.includes(wf)) : [];
  if (!receipts.length && !nodeTests.length) return ["No successful test-data run of this function draft through gw clay during Verify"];
  const list = checkRead(f, play, "verify", ["workflows", "runs", "list", wf, "--status", "completed", "--snapshot-id", snap.snapshotId]);
  const completed = z.object({ data: z.array(z.object({ runId: z.string(), status: z.string(), workflow: z.object({ id: z.string() }), workflowSnapshot: z.object({ id: z.string() }) })) }).safeParse(list.json);
  if (list.exitCode || !completed.success) return ["Could not read completed Clay runs with their workflow and snapshot IDs"];
  const validRuns = new Set(completed.data.data.filter((r) => r.status === "completed" && r.workflow.id === wf && r.workflowSnapshot.id === snap.snapshotId).map((r) => r.runId));
  // A node test that failed counts too, against its member. Only the simulator's tests are read back (unprovenNodeTest).
  /** The members whose latest node test proves nothing, and why. */
  const badTests = new Map<string, string>();
  let meant: Verification["expectedStops"];
  if (report.expectedStops?.length || (nodeTests.length && f.config.clay === "twin")) {
    try {
      const ended = [...runsOnSnapshot(f, play, wf, snap.snapshotId)];
      const stops = checkExpectedStops(f, play, report.expectedStops, {
        contract: readJson(join(dir, "contract.json"), Contract), names: new Map(Object.entries(snap.draftNodes ?? {}).map(([id, n]) => [id, n.name])), onDraft: new Set(ended),
        rowRuns: new Set([...testRunsOf(f, play, Date.parse(snap.takenAt)).runs, ...receipts].map((r) => r.runId)), read: (runId) => runNodes(f, play, runId),
      });
      if (stops.errors.length) return stops.errors;
      meant = stops.kept;
      for (const id of target.nodeIds.filter((x) => nodeTests.some((e) => e.args.includes(x)))) {
        const why = unprovenNodeTest(f, id, ended, (runId) => runNodes(f, play, runId), stops.byStep.get(id));
        if (why !== undefined) badTests.set(id, why);
      }
    } catch (e) {
      if (e instanceof ClayUnavailableError || !(e instanceof FactoryError)) throw e;
      return [e.message];
    }
  }
  const exercised = new Set(target.nodeIds.filter((id) => !badTests.has(id) && nodeTests.some((e) => e.args.includes(id))));
  const byNode = new Map<string, Set<string>>();
  /** The nodes each run of a real row got through. */
  const byRun = new Map<string, ReadonlySet<string>>();
  /** For each row, the nodes it reached only past a step real Clay would fail, and why. */
  const unproven = new Map<string, Map<string, string>>();
  const runIds = new Set<string>();
  const realRows = new Set<string>();
  /** Who supplied each row listed, for a pass that rests on it and for the runs that failed. */
  const supplies = new Map<string, Supply>();
  const theirs = personRowIds(f, play.client, refString(play), f.config.clay);
  const sourceOf = rowSources(f, play, wf);
  /** Of each real row that ran: its trigger, and who supplied it. */
  const counted = new Map<string, { source: RowSource; trigger: string }>();
  const tests = new ListTests(snap);
  for (const trigger of new Set(receipts.map((r) => r.triggerId))) {
    const rows = checkRead(f, play, "verify", ["workflows", "test-data", "list", wf, "--trigger", trigger]);
    const dataset = z.object({ data: z.array(z.looseObject({ id: z.string(), origin: z.string() })) }).safeParse(rows.json);
    if (rows.exitCode || !dataset.success) return ["Could not read the test rows' origins from Clay"];
    const sourceRows = new Map(dataset.data.data.flatMap((row) => (isRealOrigin(row.origin) && sourceOf(row) !== "typed" ? [[row.id, sourceOf(row)] as const] : [])));
    for (const [id, source] of sourceRows) supplies.set(id, theirs.has(id) ? "real" : source === "csv" ? "file" : source === "run" ? "copied" : "real");
    for (const { rowId, runId, triggerId } of receipts) {
      const real = sourceRows.has(rowId);
      if (triggerId !== trigger || !validRuns.has(runId) || (!real && !rowless) || runIds.has(runId)) continue;
      const result = clay(f, play, "verify", ["workflows", "runs", "get", runId, tests.detail]);
      const run = z.object({ runId: z.literal(runId), workflow: z.object({ id: z.literal(wf) }), status: z.literal("completed"), nodes: z.array(z.object({ nodeId: z.string(), nodeName: z.string().optional().catch(undefined), status: z.string(), clayWouldFail: z.string().optional(), unprovenSave: z.string().optional(), outputs: z.unknown().optional() })) }).safeParse(result.json);
      if (result.exitCode || !run.success) continue;
      const { proven, unproven: beyond } = provenNodes(run.data.nodes);
      if (beyond.size) unproven.set(rowId, beyond);
      tests.add(rowId, proven);
      if (real) byRun.set(runId, new Set(proven.map((n) => n.nodeId)));
      for (const n of proven) {
        exercised.add(n.nodeId);
        if (real) byNode.set(n.nodeId, (byNode.get(n.nodeId) ?? new Set<string>()).add(rowId));
      }
      runIds.add(runId);
      if (supplies.get(rowId) === "real") realRows.add(rowId);
      if (real && !theirs.has(rowId)) counted.set(rowId, { source: sourceRows.get(rowId)!, trigger });
    }
  }
  // A node test's run has no ledger receipt, so a routine tested only node by node is bound to the snapshot's completed runs.
  const tested = runIds.size ? [...runIds] : rowless ? [...validRuns] : [];
  // No row of a real source gets to a step that only people on an opt-out list reach. Gate B says it wasn't run.
  const aside = asideSteps(snap);
  const untested = target.nodeIds.filter((id) => !exercised.has(id) && !aside.has(id));
  if (!tested.length || untested.length) {
    const why = untested.flatMap((id) => badTests.get(id) ?? [...unproven.values()].flatMap((m) => m.get(id) ?? []).slice(0, 1));
    if (why.length) return [...new Set(why)].map((w) => `Verify can't count a function group member as tested: ${w}. Send the step back to Build, or test a record that holds the value`);
    const which = untested.length ? `. No test ran ${untested.map((id) => JSON.stringify(snap.draftNodes?.[id]?.name || id)).join(", ")}` : "";
    return [`${rowless
      ? "No completed test run or node test covers every function group member on the reviewed snapshot"
      : "No completed real-source test coverage for every function group member on the reviewed snapshot"}${which}`];
  }
  // The same evidence a workflow's pass needs: enough distinct real rows through the node, and a holdout's gold data on file.
  const contract = readJson(join(dir, "contract.json"), Contract);
  const passed = contract.assertions.filter((a) => ["passed", "step_tested"].includes(report.verdicts.find((v) => v.id === a.id)?.status ?? ""));
  const withoutRows = new Set<string>();
  const earned = new Map<string, Earned>();
  const rowlessErrors = passed.flatMap((a) => {
    const check = rowlessCheck(a);
    const verdict = report.verdicts.find((v) => v.id === a.id)!;
    const nodeId = verdict.nodeId ?? "";
    const claimsRows = verdict.status === "passed";
    // Rows prove any check they reached; the graph alone proves a deterministic graph check, whatever rows the function has
    // (ORCHID-733); a test of a code or conditional step alone is its own result (ORCHID-782), as in a workflow's Verify.
    const refusal = check === "graph" || (check && rowless) ? null : stepTestRefusal(a, [snap.draftNodes?.[nodeId]?.nodeType]);
    if (claimsRows && check !== "graph" && !passingRowErrors([verdict], byNode, f.config.minRealRowsPerAssertion).length) return [];
    if (!check || refusal) return claimsRows ? [] : [`verification.json: ${a.id} can't rest on a step test: ${refusal}. Pass it on real rows, or mark it unverified`];
    const problems = target.nodeIds.includes(nodeId)
      ? [...(check === "node-test" && badTests.has(nodeId) ? [nodeTestError(a.id, badTests.get(nodeId)!)] : []), ...rowlessPassErrors(a.id, check, nodeId, wf, checked)]
      : [`verification.json: ${a.id} passes without rows, so its nodeId must name the function group member it checked`];
    // With a dataset, the rows it cites still prove it when the graph read is missing.
    if (problems.length && !rowless && claimsRows && !passingRowErrors([verdict], byNode, f.config.minRealRowsPerAssertion).length) return [];
    if (!problems.length) earned.set(a.id, check === "graph" ? { status: "passed", confirmedBy: "graph" } : { status: "step_tested" });
    if (!problems.length || rowless) withoutRows.add(a.id); // otherwise the row rule below says what the rows lack too
    return problems;
  });
  const pastFailure = report.verdicts.filter((v) => v.status === "passed" && !withoutRows.has(v.id)).flatMap((v) => unprovenRowErrors(v.id, v.rowIds ?? [], v.nodeId ? [v.nodeId] : [], byNode.get(v.nodeId ?? "") ?? new Set(), unproven));
  const evidence = [...rowlessErrors, ...pastFailure, ...passingRowErrors(report.verdicts.filter((v) => !withoutRows.has(v.id)), byNode, f.config.minRealRowsPerAssertion), ...holdoutGoldGaps(clientDir(f, play.client), passed)];
  if (evidence.length) return evidence;
  const latest = clay(f, play, "verify", ["workflows", "snapshots", "list", wf]);
  if (latest.exitCode || (latest.json as { data?: { id: string }[] } | undefined)?.data?.[0]?.id !== snap.snapshotId) return ["The function draft changed during verification; rebuild before publishing"];
  // Before the evidence is hashed: the count a person sees is the engine's own.
  const assumed = assumptionReader(f, play, wf, snap.draftNodes ?? {});
  for (const a of passed) {
    const was = earned.get(a.id);
    if (was && was.confirmedBy !== "graph") continue;
    const verdict = report.verdicts.find((v) => v.id === a.id)!;
    const nodes = verdict.nodeId ? [verdict.nodeId] : [];
    const rested = [...new Set(verdict.rowIds)].filter((id) => byNode.get(verdict.nodeId ?? "")?.has(id)).map((id) => supplies.get(id) ?? "other");
    // As in a workflow's Verify: different real rows, each in a run of its own since the check last failed.
    const since = failedSince(play, contract.assertions, a) ?? 0;
    const through = receipts.filter((r) => askedAt.get(r.runId)! >= since && verdict.rowIds.includes(r.rowId) && byRun.get(r.runId)?.has(verdict.nodeId ?? ""));
    const enough = restsOn([...new Set(through.map((r) => r.rowId))].map((id) => supplies.get(id) ?? "other"), f.config.minRealRowsPerAssertion) === "records";
    const onRecords = enough && !Object.keys(assumed(through.map((r) => r.runId), nodes)).length ? { onRecords: true as const } : {};
    earned.set(a.id, was ? { ...was, ...onRecords } : { status: "passed", confirmedBy: restsOn(rested, f.config.minRealRowsPerAssertion), ...onRecords, ...assumed(receipts.filter((r) => runIds.has(r.runId) && verdict.rowIds.includes(r.rowId)).map((r) => r.runId), nodes) });
  }
  // Every test run on this draft that Greenware has a receipt for, the failed ones the report leaves out included.
  const onDraft = runsOnSnapshot(f, play, wf, snap.snapshotId);
  const { runs, unnamed } = testRunsOf(f, play, Date.parse(snap.takenAt));
  const startedRuns = new Map([...runs.filter((x) => onDraft.has(x.runId) || x.at >= Date.parse(snap.takenAt)), ...receipts].map((x) => [x.runId, x.rowId]));
  const sent = new Map(runs.map((x) => [x.runId, x.at]));
  const ends: RowEnd[] = [];
  const setup = new Set(Object.entries(snap.draftNodes ?? {}).filter(([, n]) => n.nodeType === "merge" || n.name === SETTINGS_NODE).map(([id]) => id));
  for (const [runId, rowId] of startedRuns) {
    const read = clay(f, play, "verify", ["workflows", "runs", "get", runId, "--nodes"]);
    throwIfClayUnavailable(read);
    const run = read.exitCode === 0 ? (read.json as RunRead | undefined) : undefined;
    if (run?.runId === runId && ["completed", "failed"].includes(run.status ?? "")) ends.push({ rowId, supply: supplies.get(rowId) ?? "other", ...endOf(run, setup, sent.get(runId)) });
  }
  recordRealRows(dir, realRows.size, toldRows(f, play, [...counted.values()]), { earned, stopped: whereStopped(ends, byNode.size), runsUnread: unnamed + startedRuns.size - ends.length, meant });
  const artifactsHash = functionEvidenceHash(dir);
  if (!artifactsHash) return ["The function build or verification evidence disappeared during Verify"];
  writeSignedRecord(f, join(dir, "snapshot.json"), "snapshot.json", snapshotRecord({ ...snap, functionTarget: { ...target, tested: { runIds: tested, artifactsHash } }, ...tests.record() }));
  return [];
}

/** A finding Verify or Audit stopped on for a person, with the id `gw accept --fix` names it by. */
export interface HumanFinding {
  /** Verify: the assertion id (A3). Audit: F<n>, the finding's place in audit.json (F1 first). */
  id: string;
  text: string;
  /** Audit's own label and severity for it. */
  area?: string;
  severity?: string;
  /** Verify says that only another plan settles it. */
  needsPlan?: true;
  /** Raised by an earlier run and left unruled by a `gw accept --fix` (play.unruled); this run didn't raise it again. */
  earlier?: true;
}

/**
 * The needs-a-human findings in the result of the play's current stage (Verify or Audit), then any a `gw accept --fix`
 * left unruled that this result doesn't raise again: those wait for a person whatever a later run says. At Verify they
 * keep their assertion id. At Audit they keep their F<n> unless this audit.json uses it, and are then numbered after it.
 */
export function humanFindings(f: Factory, play: PlayState): HumanFinding[] {
  const dir = playDir(f, play);
  let raised: HumanFinding[];
  let taken: string[];
  if (play.stage === "verify") {
    const verdicts = verdictsThatStop(f, play);
    raised = verdicts.filter((x) => x.status === "failed" && x.needsHuman).map((x) => ({ id: x.id, text: x.fix ?? x.evidence, ...(x.needsPlan ? { needsPlan: true as const } : {}) }));
    taken = raised.map((x) => x.id);
  } else if (play.stage === "audit") {
    const findings = readAudit(f, play).findings;
    raised = findings.flatMap((x, i) => (x.severity === "needs_human" ? [{ id: `F${i + 1}`, text: auditFixLine(x), area: x.area, severity: x.severity }] : []));
    taken = findings.map((_, i) => `F${i + 1}`);
  } else return [];
  // Verify's ids are its assertions, so the same id is the same finding; Audit's are places in the file, so its words are.
  const again = (u: { finding: string; findingText: string }) => raised.some((x) => (play.stage === "verify" ? x.id === u.finding : x.text === u.findingText));
  const earlier = (play.unruled ?? []).filter((u) => u.stage === play.stage && !again(u));
  let next = taken.length;
  const out = [...raised];
  for (const u of earlier) {
    let id = u.finding;
    if (play.stage === "audit" && (taken.includes(id) || out.some((x) => x.id === id))) {
      do id = `F${++next}`;
      while (taken.includes(id) || out.some((x) => x.id === id));
    }
    out.push({ id, text: u.findingText, ...(u.area ? { area: u.area } : {}), ...(u.severity ? { severity: u.severity } : {}), earlier: true });
  }
  return out;
}

/** Verify's verdicts, less any on a cost cap: being over one is shown at Gate B, never fixed by a rebuild or stopped on. */
const verdictsThatStop = (f: Factory, play: PlayState) => withoutCostCaps(f, play, readJson(join(playDir(f, play), "verification.json"), Verification).verdicts);

/** The blockers in an audit: the loop and `gw accept` both take them from the findings' severities, never from the verdict. */
export const auditBlockers = (a: AuditRecord) => a.findings.filter((x) => x.severity === "blocker");

export const auditFixLine = (x: AuditRecord["findings"][number]) => `[${x.area}] ${x.finding}${x.fix ? ` → ${x.fix}` : ""}`;

/** The failures the stage's own agent can fix in the draft: what a trip back to Build is for. Read-only. */
export function fixableFindings(f: Factory, play: PlayState): string[] {
  if (play.stage === "verify") {
    return verdictsThatStop(f, play)
      .filter((x) => x.status === "failed" && !x.needsHuman)
      .map((x) => `${x.id}: ${x.fix ?? x.evidence}`);
  }
  return play.stage === "audit" ? auditBlockers(readAudit(f, play)).map(auditFixLine) : [];
}

/**
 * The same Build-fixable failures as fixableFindings, with the ids `gw accept --fix` names them by: Verify's
 * assertion id (A3), or F<n> at Audit, numbered with every other finding in audit.json (F1 first). Read-only.
 */
export function buildFixableFindings(f: Factory, play: PlayState): HumanFinding[] {
  if (play.stage === "verify") {
    return verdictsThatStop(f, play)
      .filter((x) => x.status === "failed" && !x.needsHuman)
      .map((x) => ({ id: x.id, text: x.fix ?? x.evidence }));
  }
  if (play.stage !== "audit") return [];
  return readAudit(f, play).findings.flatMap((x, i) => (x.severity === "blocker" ? [{ id: `F${i + 1}`, text: auditFixLine(x) }] : []));
}

/** Every build loop the play may take is spent (maxBuildLoops counts fix rounds, so N loops are N rounds). */
export const noBuildLoopLeft = (f: Factory, play: PlayState): boolean => play.buildLoops >= f.config.maxBuildLoops;

/** For views: what a play stopped at Verify or Audit waits on a person for; empty otherwise, or when the stage's result can't be read or isn't what the stage left. */
export function stoppedOn(f: Factory, play: PlayState): HumanFinding[] {
  if (play.status !== "manual" || (play.stage !== "verify" && play.stage !== "audit")) return [];
  try {
    return auditAgain(f, play) ? [] : humanFindings(f, play);
  } catch {
    return [];
  }
}

/** The contract with the verdicts of a Verify report in it. */
export function withVerdicts(contract: Contract, v: Verification): Contract {
  for (const a of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === a.id)!;
    a.status = verdict.status;
    a.verdictEvidence = verdict.evidence;
  }
  return contract;
}

/** Only the engine writes verdicts into the frozen contract, from the Verify stage's verification.json. */
export function applyVerification(f: Factory, play: PlayState): VerificationOutcome {
  const dir = playDir(f, play);
  const v = readJson(join(dir, "verification.json"), Verification);
  writeArtifact(dir, "contract.json", withVerdicts(readJson(join(dir, "contract.json"), Contract), v));
  return { failed: v.verdicts.filter((x) => x.status === "failed"), unverified: v.verdicts.filter((x) => x.status === "unverified") };
}

export function readAudit(f: Factory, play: PlayState): AuditRecord {
  return adviseOnCredits(readJson(join(playDir(f, play), "audit.json"), AuditRecord)).audit;
}

/** Puts in the event log each credits finding the auditor raised above a suggestion, and that it stops nothing. */
export function noteCreditFindings(f: Factory, play: PlayState): void {
  for (const finding of adviseOnCredits(readJson(join(playDir(f, play), "audit.json"), AuditRecord)).downgraded) {
    appendEvent(f, play, "note", { message: `audit finding about credits kept as a suggestion (cost never blocks a play; Gate B shows what was measured): ${finding}` }, "audit");
  }
}

const FunctionReceipt = z.object({ operation: z.literal("published"), workflow: z.object({ id: z.string().min(1), name: z.string() }) });
const FunctionSubmission = z.object({ review: z.string(), approvedAt: z.string().optional(), requestId: z.string().regex(/^aar_[A-Za-z0-9]+$/).optional(), receipt: FunctionReceipt.optional(), refused: z.boolean().optional() });
/**
 * `draft`: Clay refused the draft itself and shows nothing live, so the play goes back to Build instead of waiting for a
 * retry. `unclear`: Clay's reasons, when they don't show whether the draft is at fault; a person decides. `waits`: the
 * refusal, while an earlier publish may still put the draft live; the next Publish goes on from it. `final`: running
 * Publish again would not continue this, whatever failed, so the play never tries again by itself (wait-out.ts). `passing`:
 * what the publish itself failed on, when that passes with time, whatever Clay answered since. `backToGateB`: Gate
 * B's approval doesn't cover what would go live now, so the person is asked again, and `error` is what they are told.
 */
type PublishResult = { ok: true; versionNumber: number | null; notes?: PlayState["liveNotes"] } | { ok: false; error: string; draft?: DraftRefusal; unclear?: string[]; waits?: NonNullable<PlayState["refusalWaits"]>; backToGateB?: true; final?: true; passing?: Passing | null };

/**
 * Clay's own validation of the play's draft: what it finds wrong (keptReasons), [] when it passes. Throws ClayUnavailableError when
 * Clay gives no verdict, because a check that couldn't be read says nothing about the draft.
 */
export function clayDraftErrors(f: Factory, play: PlayState, stage: "human" | "publish"): string[] {
  const snap = snapshotOf(f, play);
  if (!snap) return []; // Gate B and Publish refuse a missing snapshot themselves
  const r = clayx(["workflows", "graph", "validate", snap.workflowId], { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
  const verdict = z.object({ valid: z.boolean(), errors: z.array(z.object({ message: z.string() })).catch([]) }).safeParse(r.json);
  if (!verdict.success) throw new ClayUnavailableError(`clay workflows graph validate gave no verdict on ${snap.workflowId} (exit ${r.exitCode}): ${errorMessage(r.stderr) || "no answer"}`);
  if (verdict.data.valid) return [];
  const found = verdict.data.errors.map((e) => e.message.replace(/\s+/g, " ").trim().slice(0, 400)).filter(Boolean);
  return found.length ? keptReasons(f, play, snap, found) : ["Clay says the draft isn't valid and names no error"];
}

/** The same, for a refusal that already has Clay's reason: null when Clay gives no verdict. */
function draftErrorsIfRead(f: Factory, play: PlayState): string[] | null {
  try {
    return clayDraftErrors(f, play, "publish");
  } catch (e) {
    if (e instanceof ClayUnavailableError) return null;
    throw e;
  }
}

/** Clay refused to convert the group: sorted as a refused workflow is, once Clay shows that nothing was converted. */
function functionRefused(f: Factory, play: PlayState, snap: SnapshotRecord, failure: string, answer: Parameters<typeof draftRefusal>[0]): PublishResult {
  const refusal = keptRefusal(f, play, snap, draftRefusal(answer, draftNames(snap)));
  if (!refusal) return { ok: false, error: `${failure}. Clay refused it, so nothing was submitted; gw retry submits it again.` };
  const found = refusal.about === "access" ? null : draftErrorsIfRead(f, play);
  // A conversion leaves a new source snapshot, so the tested one being the latest shows there was none.
  const now = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
  const latest = (now.json as { data?: { id: string }[] } | undefined)?.data?.[0]?.id;
  if (now.exitCode !== 0 || latest !== snap.snapshotId) return { ok: false, error: `Clay refused the draft (${capReasons(refusal.reasons).join("; ")}), but Clay didn't confirm that nothing was converted (snapshots list exit ${now.exitCode}, latest ${latest ?? "unknown"}). gw retry reads Clay before anything is sent again.` };
  const reasons = capReasons([...refusal.reasons, ...(found ?? [])]);
  if (draftAtFault(refusal, found)) return { ok: false, error: `Clay refused the draft: ${reasons[0]}`, draft: { reasons, same: refusal.same } };
  return { ok: false, error: personDecides(play, refusal, failure, "Nothing was converted"), unclear: reasons };
}

/** Clay named the function, and it can't be confirmed as the one Gate B approved. Only what Clay couldn't show is worth another look. */
function notConfirmed(f: Factory, play: PlayState, snap: SnapshotRecord, fn: string, found: Exclude<Converted, { publishedSnapshotId: string }>): string {
  const why = found === "none" ? "" : "unread" in found ? `: ${found.unread}` : "ask" in found ? `: ${found.ask}` : "other" in found ? `: ${found.other}` : `: ${snap.workflowId} was deleted in Clay`;
  const says = `Cannot confirm that function ${fn} is published and its conversion immediately followed source snapshot ${snap.snapshotId}${why}.`;
  if (found !== "none" && "unread" in found) return `${says} ${looksAgain(play, found.soon)}`;
  return `${says} ${cantFinish(play, found !== "none" && "other" in found ? functionsLeft(found.live) : functionLeft(f, play, fn))}`;
}

/** Whether published.json names this function as the one made of the tested snapshot. */
function isRecorded(dir: string, snap: SnapshotRecord, fn: string): boolean {
  const path = join(dir, "published.json");
  if (!existsSync(path)) return false;
  const was = PublishedFunction.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
  return was?.functionId === fn && was.sourceWorkflowId === snap.workflowId && was.testedSnapshotId === snap.snapshotId;
}

/** The function an approved request made when Clay's answer to it names none, as the source workflow shows it. */
function madeOnApproval(f: Factory, play: PlayState, snap: SnapshotRecord, id: string): z.infer<typeof FunctionReceipt> | Extract<PublishResult, { ok: false }> {
  const says = `Clay approved ${id} but did not return a confirmed new function ID`;
  const found = lookForFunction(f, play, snap);
  if (found !== "none" && "publishedSnapshotId" in found) return { operation: "published", workflow: found.fn };
  if (found !== "none" && "ask" in found) return { ok: false, error: `${says}, and gw can't tell whether it made this one: ${found.ask}. ${cantFinish(play, askedOf(found.fn))}` };
  if (found !== "none" && "other" in found) return { ok: false, error: `${says}, and gw can't confirm what it made: ${found.other}. ${cantFinish(play, leftUnconfirmed(f, play, snap, found.live))}` };
  if (found !== "none" && "deleted" in found) return { ok: false, error: `${says}, and ${snap.workflowId} was deleted in Clay. ${cantFinish(play, madeSince(f, play, snap))}` };
  return { ok: false, error: `${says}, and ${found === "none" ? `${snap.workflowId} still holds the tested group` : found.unread}. ${looksAgain(play, found === "none" ? undefined : found.soon)}` };
}

const functionJournal = (f: Factory, play: PlayRef) => join(f.root, ".greenware", "function-publish", play.client, `${play.id}.json`);

/** What changed, or can't be checked, about the opt-out lists of a function Clay holds for approval. `stage`: who reads Clay, Publish or a person. */
function submittedLists(f: Factory, play: PlayState, snap: SnapshotRecord, stage: "publish" | "human"): { old?: string; unknown?: string } {
  const lists = draftLists(f, play, stage, snap);
  const calls = submittedProblem(f, play, { workflowId: snap.workflowId, version: snap.snapshotId, edits: [], unknown: lists.unknown, back: () => rebuildListsCommand(play.client, refString(play)) }, loadApproval(f, play, "B")?.uncheckedCalls);
  const old = [...lists.old.map((x) => x.replace(/; Build puts the updated list in.*$/, "")), ...(calls.old ? [calls.old] : [])].join("; ");
  // Not read is not known: a denied function is never submitted again, so only a list known to be old asks for that.
  const unknown = [...(lists.unread ? [lists.unread] : []), ...(calls.unknown ? [calls.unknown] : [])].join(". ");
  return { ...(old ? { old } : {}), ...(unknown ? { unknown } : {}) };
}

const newVersion = (play: PlayState) => `A new version puts it right: ${rebuildListsCommand(play.client, refString(play))}`;

/** What a person is told while Clay waits for a decision about a submitted function. */
function pendingText(play: PlayState, snap: SnapshotRecord, id: string, { old, unknown }: ReturnType<typeof submittedLists>): string {
  if (old) return `Clay approval ${id} is pending: don't approve it. ${old}. Deny it in Clay: approving makes the function live as it was submitted. ${newVersion(play)}`;
  return `Clay approval ${id} is pending. Check that the source is still snapshot ${snap.snapshotId} before deciding it in Clay${unknown ? `, and check this too, which Greenware can't: ${unknown}${/[.!]$/.test(unknown) ? "" : "."} Then` : ";"} gw retry reads that decision without submitting again.`;
}

/** The pending message of a play whose function Clay still holds, against the lists saved now. Null when it waits for none. Reads Clay, and changes nothing there. */
export function pendingFunction(f: Factory, play: PlayState): string | null {
  if (play.stage !== "publish" || play.status !== "blocked" || !buildsFunction(play.deliverable)) return null;
  // Once decided, gw retry says what happened.
  const id = /^Publish: Clay approval (aar_[A-Za-z0-9]+) is pending/.exec(play.statusMessage ?? "")?.[1];
  const { snap } = readSnapshot(f, play);
  return id && snap ? pendingText(play, snap, id, submittedLists(f, play, snap, "human")) : null;
}

/** What Build is told when the tested group was converted, ungrouped or changed by hand. */
const GROUP_CHANGED = "The function group was changed in Clay: build it again";

/** What a list saved while Publish was at work means for the yes at Gate B, or null: one the draft doesn't hold, or a newer version of one it does. Read from the client's files, right before the call that publishes. */
function listsJustSaved(f: Factory, play: PlayState, snap: SnapshotRecord, approval: Approval | null): string | null {
  const old = suppressionListDrift(f, play, snap.suppressionHashes);
  return listsSinceGateB(f, play, approval?.savedLists) ?? (old.length ? `the saved opt-out list${old.length === 1 ? "" : "s"} ${old.join(", ")} changed after Build, and the draft still holds ${old.length === 1 ? "the earlier one" : "the earlier ones"}.` : null);
}

function publishFunction(f: Factory, play: PlayState, snap: SnapshotRecord): PublishResult {
  const dir = playDir(f, play);
  const target = snap.functionTarget;
  const approval = loadApproval(f, play, "B")!;
  if (!isGateApproved(f, play, "A") || !target?.tested || target.mode !== f.config.clay || target.workspaceId !== loadClient(f, play.client).clayWorkspaceId ||
      target.play !== refString(play) || functionEvidenceHash(dir) !== target.tested.artifactsHash) {
    return { ok: false, error: "The approved function build and verification must match the engine's tested group, workspace and mode; re-verify before publishing" };
  }
  const journal = functionJournal(f, play);
  let submission: z.infer<typeof FunctionSubmission> = { review: approval.artifactHash, approvedAt: approval.at };
  /** Takes what became of a submission without an answer into the journal, or says why Publish stops. */
  const goOnFrom = (sentNow = false): PublishResult | null => {
    const went = earlierConversion(f, play, snap, approval.at);
    if ("stop" in went) return { ok: false, error: went.stop, ...(went.asks ? { final: true as const } : {}) };
    if ("clear" in went) {
      rmSync(journal, { force: true });
      if (sentNow) return { ok: false, final: true, error: `Clay gave no clear answer to the conversion, and nothing was converted. gw retry ${refString(play)} sends it once more, without new tests` };
    }
    else {
      submission = { ...submission, ...went };
      writeJson(journal, submission);
    }
    return null;
  };
  if (existsSync(journal)) {
    const prior = readJson(journal, FunctionSubmission);
    // A request that was denied, or that Clay refused once approved, converted nothing: a new approval starts over.
    if (!prior.receipt && prior.refused && !sameApproval(prior, approval)) rmSync(journal);
    else if (prior.receipt || prior.requestId) {
      submission = prior;
      if (submission.review !== approval.artifactHash) return { ok: false, error: `A prior function submission has a different Gate B review; inspect it in Clay before starting a new play. To end this one: ${endPlay(play)}` };
    }
  }
  // No answer is on record, whether or not one was sent: what Clay shows, or a person, decides whether it is sent.
  if (!submission.receipt && !submission.requestId) {
    const went = goOnFrom();
    if (went) return went;
  }
  if (!existsSync(journal)) {
    // Asked only before it is sent: once the function is made, a later edit of its source changes nothing that was approved.
    const drift = draftDrift(f, play, "publish", snap);
    if (drift.length) return { ok: false, error: driftError(drift) };
    const build = readJson(join(dir, "build.json"), BuildRecord);
    let unread = "";
    if (build.workflowId !== snap.workflowId || build.functionGroupId !== target.groupId || JSON.stringify(functionGroup(f, play, build, (why) => void (unread = why))) !== JSON.stringify(target.nodeIds)) {
      if (unread) return { ok: false, error: `Clay didn't show the tested function group in ${snap.workflowId} (${unread}). Nothing was published. gw retry ${refString(play)} reads it again` };
      return { ok: false, error: `The tested function group isn't in ${snap.workflowId} any more as it was approved: somebody converted, ungrouped or changed it in Clay. Nothing was published. ${rebuildCommand(f, play, "publish", GROUP_CHANGED)} has Build make it again, and asks you at Gate B` };
    }
    const list = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
    if (list.exitCode) return { ok: false, error: driftError([`cannot read ${snap.workflowId}'s snapshots (exit ${list.exitCode})`]) };
    if ((list.json as { data?: { id: string }[] } | undefined)?.data?.[0]?.id !== snap.snapshotId) return { ok: false, error: "The function draft changed after Gate B; re-verify and re-approve" };
    // Last: a group somebody converted by hand would read here as a call to a function nobody checked.
    const calls = publishProblem(f, play, { workflowId: snap.workflowId, version: snap.snapshotId, edits: [], unknown: unknownLists(f, play, "publish", snap), back: (comment) => rebuildCommand(f, play, "publish", comment) }, approval.uncheckedCalls);
    if (calls) return { ok: false, error: `${calls}. Nothing was published` };
    const late = listsJustSaved(f, play, snap, approval);
    if (late) return { ok: false, backToGateB: true, error: `Publish came back and published nothing, because your approval doesn't cover this: ${late}` };
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify(submission), { flag: "wx", mode: 0o600 });
    const result = clayx(["workflows", "groups", "publish-as-function", snap.workflowId, target.groupId], {
      factory: f, client: loadClient(f, play.client), stage: "publish", play, mode: f.config.clay, engineSubmission: true,
    });
    if (result.exitCode) {
      const id = approvalRequestId(result.stderr);
      if (!id || !/^aar_[A-Za-z0-9]+$/.test(id)) {
        if (!mayStillLand(result)) {
          rmSync(journal);
          return functionRefused(f, play, snap, `publish-as-function failed: ${clayFailure(f, play, snap, result)}`, result);
        }
        const went = goOnFrom(true);
        if (went) return went;
      } else {
        submission.requestId = id;
        writeJson(journal, submission);
      }
    } else {
      submission.receipt = FunctionReceipt.safeParse(result.json).data;
      if (submission.receipt && submission.receipt.workflow.id !== snap.workflowId) writeJson(journal, submission);
      else {
        submission.receipt = undefined;
        const went = goOnFrom(true);
        if (went) return went;
      }
    }
  }
  if (!submission.receipt) {
    const id = submission.requestId!;
    const read = clay(f, play, "publish", ["approvals", "get", id]);
    const input = z.object({ workflowId: z.literal(snap.workflowId), nodeGroupId: z.literal(target.groupId) }).strict();
    const request = z.object({
      id: z.literal(id), action: z.literal("workflow-node-groups.publish-as-function"), decision: z.enum(["approved", "denied"]).nullable(),
      input: z.union([input, z.object({ input, workspaceId: z.coerce.string().pipe(z.literal(target.workspaceId)).optional() }).strict()]), result: z.unknown(),
    }).safeParse(read.json);
    if (read.exitCode || !request.success) return { ok: false, error: `Cannot confirm the action and target of Clay approval ${id}. Inspect it in Clay; no resubmission.` };
    const { old, unknown } = request.data.decision === "approved" ? {} as ReturnType<typeof submittedLists> : submittedLists(f, play, snap, "publish");
    if (!request.data.decision) return { ok: false, error: pendingText(play, snap, id, { old, unknown }) };
    const answer = request.data.decision === "denied" ? null : refusedOnApproval(request.data.result);
    if (request.data.decision === "denied" || answer) {
      submission.refused = true;
      writeJson(journal, submission);
      if (answer) return functionRefused(f, play, snap, `Clay refused the conversion once approval ${id} was given: ${clayFailure(f, play, snap, answer)}`, answer);
      return { ok: false, error: `Clay approval ${id} was denied, so nothing was converted, and this play will not resubmit it under this approval. ${reopenForDraft(play)} has Build change it, and asks you again${old ? `. ${old}: Build puts the lists in as they are saved now` : ""}` };
    }
    const receipt = z.union([
      FunctionReceipt,
      z.object({ status: z.number().min(200).max(299).optional(), body: z.union([FunctionReceipt, z.object({ result: FunctionReceipt }).transform((v) => v.result)]) }).transform((v) => v.body),
    ]).safeParse(request.data.result);
    const shown = receipt.success && receipt.data.workflow.id !== snap.workflowId ? receipt.data : madeOnApproval(f, play, snap, id);
    if ("ok" in shown) return shown;
    submission.receipt = shown;
    writeJson(journal, submission);
  }
  const fn = submission.receipt.workflow;
  addResource(f, loadClient(f, play.client), {
    kind: "function", id: fn.id, name: fn.name, workflowId: snap.workflowId, createdAt: nowIso(), stage: "publish", play: refString(play),
    workspaceId: target.workspaceId, mode: f.config.clay,
  });
  // On record since an earlier run, which stopped at the routine: what happened to the source since changes nothing.
  if (isRecorded(dir, snap, fn.id)) return { ok: true, versionNumber: null };
  const made = lookForFunction(f, play, snap, fn);
  if (made === "none" || !("publishedSnapshotId" in made)) return { ok: false, error: notConfirmed(f, play, snap, fn.id, made) };
  writeJson(join(dir, "published.json"), {
    deliverable: play.deliverable, functionId: fn.id, functionName: fn.name, publishedSnapshotId: made.publishedSnapshotId,
    sourceWorkflowId: snap.workflowId, functionGroupId: target.groupId, testedSnapshotId: snap.snapshotId,
    publishedAt: nowIso(), approvedBy: approval.by, clayApprovalId: submission.requestId,
  });
  return { ok: true, versionNumber: null };
}

const PublishedFunction = z.looseObject({ functionId: z.string().min(1), sourceWorkflowId: z.string(), testedSnapshotId: z.string(), publishedSnapshotId: z.string().optional() });
const RoutineReceipt = z.object({ id: z.string(), type: z.literal("workflow"), name: z.string() });

/**
 * A routine play registers its published workflow function as a Clay routine (`routines create workflow`),
 * covered by the same Gate B approval. The routine id is fixed by the function id, so a retry reads it first
 * and never registers twice.
 */
function registerRoutine(f: Factory, play: PlayState, snap: SnapshotRecord): PublishResult {
  const dir = playDir(f, play);
  const published = readJson(join(dir, "published.json"), PublishedFunction);
  const routine = readJson(join(dir, "routine.json"), RoutineContract);
  if (published.sourceWorkflowId !== snap.workflowId || published.testedSnapshotId !== snap.snapshotId) {
    return { ok: false, error: "published.json does not name the function tested at Gate B; inspect it before registering a routine" };
  }
  const id = `workflow:${published.functionId}`;
  /** A routine runs whatever version its function has live, so that has to be the approved one before and after it is registered. */
  const changed = (): PublishResult | null => {
    const now = clay(f, play, "publish", ["workflows", "get", published.functionId]);
    const deleted = notFound(now);
    const live = (now.json as { publishedSnapshotId?: unknown } | undefined)?.publishedSnapshotId;
    const early = (deleted || live === null) && justConverted(f, play, snap);
    if (early || (!deleted && (now.exitCode !== 0 || live === undefined))) return { ok: false, error: `Function ${published.functionId} is published, and Clay didn't show which version it runs (workflows get exit ${now.exitCode}). Nothing was recorded; gw retry ${refString(play)} reads it again` };
    const off = deleted ? { other: `it was deleted in Clay since` } : live === published.publishedSnapshotId ? notAsMade((args) => clay(f, play, "publish", args), published.functionId, String(live)) : { other: `it runs snapshot ${String(live)} now, not ${published.publishedSnapshotId}, which Gate B approved` };
    if (!off) return null;
    if ("unread" in off) return { ok: false, error: `Function ${published.functionId} is published, and Clay couldn't show that it is as approved: ${off.unread}. Nothing was recorded; gw retry ${refString(play)} reads it again` };
    return { ok: false, error: `Function ${published.functionId} was published, and ${off.other}, so its routine isn't what Gate B approved. ${cantFinish(play, functionLeft(f, play, published.functionId))}` };
  };
  const before = changed();
  if (before) return before;
  let read = clay(f, play, "publish", ["routines", "get", id]);
  if (read.exitCode === 6) {
    const next = rebuildListsCommand(play.client, refString(play));
    const lists = draftLists(f, play, "publish", snap, published.functionId);
    const not = `Function ${published.functionId} is published and recorded, but not registered as the routine ${id}`;
    // Not read isn't changed: a new version would hold the same lists.
    if (lists.unread) return { ok: false, error: `${not}: ${lists.unread}. Try again once Clay answers: gw retry ${refString(play)}` };
    const calls = publishProblem(f, play, { workflowId: published.functionId, version: snap.snapshotId, edits: [], unknown: lists.unknown, back: () => next }, loadApproval(f, play, "B")?.uncheckedCalls);
    const old = [...lists.old, ...(calls ? [calls] : [])];
    if (old.length) return { ok: false, error: `${not}: ${old.join("; ")}. A new version puts it right: ${next}` };
    const created = clayx(["routines", "create", "workflow", published.functionId, "--name", routine.name, ...(routine.description ? ["--description", routine.description] : [])], {
      factory: f, client: loadClient(f, play.client), stage: "publish", play, mode: f.config.clay, engineSubmission: true,
    });
    read = clay(f, play, "publish", ["routines", "get", id]);
    // An answer that got lost: the routine is there all the same.
    if (created.exitCode && read.exitCode !== 0) {
      const gone = changed();
      if (gone) return gone;
      return { ok: false, error: `Function ${published.functionId} is published, but registering routine ${id} failed: ${errorMessage(created.stderr)}. If Clay asked for approval, decide it in Clay; gw retry reads the routine before registering again.` };
    }
  }
  const confirmed = RoutineReceipt.safeParse(read.json);
  if (read.exitCode || !confirmed.success || confirmed.data.id !== id || confirmed.data.name !== routine.name) {
    return { ok: false, error: `Cannot confirm routine ${id} named "${routine.name}" for function ${published.functionId}. Inspect routines in Clay; Greenware will not rename or replace one.${confirmed.success && confirmed.data.id === id ? ` Clay calls it "${confirmed.data.name}": rename it to "${routine.name}" there, then gw retry ${refString(play)}. To keep that name instead, end the play: ${endPlay(play)}` : ""}` };
  }
  const after = changed();
  if (after) return after;
  writeJson(join(dir, "published.json"), { ...published, routineId: id, routineName: routine.name, registeredAt: nowIso() });
  return { ok: true, versionNumber: null };
}

/** Publish found a trigger of the play live, so an earlier pause of it no longer holds: nobody is told that it does. */
function notPaused(f: Factory, play: PlayState, readAt: string): void {
  const kept = dropPause(f, play, readAt);
  if (kept) appendEvent(f, play, "note", { message: `An earlier pause record of ${refString(play)} was set aside: Clay shows a trigger of the play live. What that pause stopped and is still paused, gw resume leaves: start it in Clay. The record is kept at ${kept}` }, "publish");
}

/** ops.md's line for a play that is recorded while gw pause has it stopped: nothing runs until a person resumes it. */
function pausedLine(f: Factory, play: PlayState): string {
  let was: PauseRecord | null = null;
  try {
    was = standingPause(f, play);
  } catch {} // Whether it is can't be told, which gw show says.
  if (was && !isStopped(was)) return `- **Paused${isPaused(was) ? "" : " in part"}:** ${partOfIt(play.client, was).replace(/gw check \S+/, "`$&`")}.\n`;
  return was ? `- **Paused:** gw pause stopped it before this was recorded, and nothing starts it until you run \`gw resume ${refString(play)}\`. \`gw show ${refString(play)}\` says whether it is still paused.\n` : "";
}

/** ops.md lines for workflows a person kept live at Gate B: this publish added a workflow, it replaced none. */
function stillLive(approval: Approval | null): string {
  const kept = approval?.acknowledgedLive ?? [];
  if (!kept.length) return "";
  return `
## Still live; unpublish in Clay

These published workflows share this play's name, trigger or source audience, or are named in its idea, and were still live when ${approval?.by ?? "a person"} approved Gate B (\`--ack-live\`). Greenware has no unpublish command and this play did not touch them: until a person unpublishes them in Clay, they keep running next to this one (double credits, duplicate CRM writes). \`gw clay workflows get <id>\` shows \`publishedSnapshotId: null\` once one is unpublished.

${kept.map((x) => `- ${describeSibling(x)}: still live; unpublish in Clay${x.reasons.every((r) => r === "named") ? " if this play replaces it" : ""}`).join("\n")}\n`;
}


export { planEstimate } from "./credits.ts";

const CREDIT_WARNING_END = "It doesn't stop the play: approve it as it is, or reject for a cheaper design.";
/** The message a play got when it reached Gate B, without that warning: the review says the same with the figures of now. */
export function withoutCreditWarning(message: string): string {
  const to = message.indexOf(CREDIT_WARNING_END);
  const from = to < 0 ? -1 : message.lastIndexOf("Warning: ", to);
  return from < 0 ? message : message.slice(0, from) + message.slice(to + CREDIT_WARNING_END.length);
}

/**
 * What a person must know about cost before deciding, or null. Never a refusal. Gate A has nothing measured yet, so
 * nothing to warn about; at Gate B it is each limit a person set that isn't known to be kept, in the review's own words.
 */
export function gateCreditWarning(f: Factory, ref: PlayRef, gate: "A" | "B"): string | null {
  const lines = gate === "B" ? costLimitLines(f, loadPlay(f, ref)) : [];
  return lines.length ? `Warning: ${lines.join("; ")}. ${CREDIT_WARNING_END}` : null;
}

/**
 * Publish (a system stage, no agent): only with a Gate B approval of the current artifacts, only if the
 * workflow's latest snapshot is still the one Gate B approved, and never launching draft sequences. `owed`: what the
 * person still owes. Nothing is sent then, but a version an earlier publish put live is recorded all the same.
 */
export function runPublish(f: Factory, play: PlayState, o: PublishRun = {}): PublishResult & { seen?: PlayState["publishSeen"] } {
  let r: PublishResult;
  const look: Look = { requests: {} };
  try {
    r = publishPlay(f, play, o, look);
  } catch (e) {
    // Clay didn't answer one of the checks: the message says how to try again.
    if (!(e instanceof DraftUnread)) throw e;
    r = { ok: false, error: e.message };
  }
  // A record of an earlier run that was killed before the play moved on says nothing about what this one found.
  if (!r.ok && play.deliverable === "workflow" && existsSync(join(playDir(f, play), "published.json"))) for (const file of ["published.json", "ops.md"]) rmSync(join(playDir(f, play), file), { force: true });
  // Every end leaves on record what Clay showed, also of the requests this end didn't need to ask about.
  if (!r.ok && look.seen) {
    if (earlierPublishes(f, play).held.some((h) => !look.requests[h.id])) stillOut(f, play, "publish", look.requests);
    return { ...r, seen: { ...look.seen, requests: look.requests } };
  }
  if (r.ok && (play.deliverable === "workflow" || buildsFunction(play.deliverable))) recordLive(f, play);
  return r;
}

interface PublishRun {
  /** What the person still owes: Publish then only says what comes first. */
  owed?: string;
  /** Nobody said go for this run: with an earlier publish open it only looks, and records a version that is live. */
  unasked?: boolean;
}

/** What a run of Publish saw in Clay: the last read of the workflow, and every request it read. */
interface Look {
  seen?: { live: string | null; sent: number; approvedLive?: true };
  requests: NonNullable<PlayState["publishSeen"]>["requests"];
}

/** Signs which version went live, so what Build recorded of its lists is never taken for another version's. A yes to lists nobody could check goes with it. */
function recordLive(f: Factory, play: PlayState): void {
  const snap = shownSnapshot(f, play); // it is live already: that is recorded whatever became of the file
  const live = z.object({ workflowId: z.string().optional(), functionId: z.string().optional(), publishedSnapshotId: z.string() }).safeParse(readJson(join(playDir(f, play), "published.json"), z.unknown())).data;
  const workflowId = live?.functionId ?? live?.workflowId;
  if (!snap || !workflowId || !live) return;
  const edits = play.deliverable === "workflow" ? goLiveEdits(f, play) : [];
  // An edit of a step's code changes what the version holds: its steps are read instead.
  if (typeof edits === "string" || edits.some((e) => e.path.some((x) => /code|script/i.test(x)))) return;
  savePlay(f, { ...loadPlay(f, play), wentLive: { workflowId, snapshotId: live.publishedSnapshotId, builtSnapshotId: snap.snapshotId } });
  const approval = loadApproval(f, play, "B");
  const yes = approval?.uncheckedCalls?.find((x) => x.id === ownLists(play));
  if (approval && yes?.lists) rememberListCheck(f, play.client, { workflowId, version: live.publishedSnapshotId, lists: yes.lists }, yes.why, approval.by, approval.at);
}

/** Why a yes given on "a yes publishes nothing" is asked again: the draft it was to put on record isn't what is live. */
const yesOnlyRecords = (live: string | null): string =>
  `when you approved, this draft was live in Clay already and your yes only put it on record. ${live ? `Clay shows snapshot ${live} live now` : "Clay shows no version live now, so another yes publishes it"}`;

function publishPlay(f: Factory, play: PlayState, { owed, unasked }: PublishRun, look: Look): PublishResult {
  if (play.deliverable === "one_off_search") {
    try {
      const error = runSearch(f, play);
      return error ? { ok: false, error, ...(searchGoesOn(f, play) ? {} : { final: true as const }) } : { ok: true, versionNumber: null };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
  const snap = snapshotOf(f, play);
  // A reopening found the workflow deleted, and was cut off before the play left Publish.
  if (!snap && play.builtGone) return { ok: false, error: deletedInClay(play, play.builtGone) };
  const [damaged] = listProblems(f, play.client);
  if (damaged) return { ok: false, error: `${damaged.text}, then gw retry ${refString(play)}. gw published nothing now` };
  if (!isGateApproved(f, play, "B")) {
    // Without that file the approval doesn't count either, and approving again would have Build make the function twice.
    const lost = !snap && buildsFunction(play.deliverable) ? leftByConversion(f, play, "publish") : null;
    return { ok: false, error: lost ? `${lost.what}. gw sent nothing now. ${lost.todo}. Once that file is back: gw retry ${refString(play)}` : gateApprovalProblem(f, play, "B") };
  }
  const unfollowed = answersInTheWay(f, play);
  if (unfollowed) return { ok: false, error: unfollowed };
  if (!snap) return { ok: false, error: "snapshot.json is missing or was not written by the engine" };
  if (buildsFunction(play.deliverable)) {
    const published = publishFunction(f, play, snap);
    const result = published.ok && play.deliverable === "routine" ? registerRoutine(f, play, snap) : published;
    if (!result.ok) return result;
    const notes = sourceNotes(f, play);
    writeNativeOps(f, play, [...(notes?.lines ?? []), ...(notes?.unsure ?? [])]);
    return { ...result, ...(notes ? { notes } : {}) };
  }
  const readWorkflow = (): { publishedSnapshotId: string | null; url: string | null } | string => {
    const r = clay(f, play, "publish", ["workflows", "get", snap.workflowId]);
    const wf = z.object({ id: z.literal(snap.workflowId), publishedSnapshotId: z.string().min(1).nullable(), url: z.string().nullish() }).safeParse(r.json);
    if (r.exitCode === 0 && wf.success) look.seen = { live: wf.data.publishedSnapshotId, sent: earlierPublishes(f, play).count };
    return r.exitCode === 0 && wf.success ? { publishedSnapshotId: wf.data.publishedSnapshotId, url: wf.data.url ?? null } : `cannot read ${snap.workflowId} to see whether it is published (workflows get exit ${r.exitCode})`;
  };
  const dir = playDir(f, play);
  const approval = loadApproval(f, play, "B");
  /** What the draft said before this run changed or sent anything; a publish that is only recorded now is read when it is. */
  let found: AtPublish | undefined;
  const record = (confirmed: { publishedSnapshotId: string | null; url: string | null }, version: { id: string; number: number | null } | null, recovered: boolean, applied: AppliedEdit[], offNow: () => PublishResult | null): PublishResult => {
    const notes = liveNotes(f, play, found ?? neverOnAtPublish(f, play));
    // The functions this workflow calls, as Gate B approved them: gw check warns when one changes (ORCHID-294).
    recordFunctionContracts(f, play, snap.workflowId, (args) => {
      const r = clay(f, play, "publish", args);
      if (r.exitCode !== 0) throw new Error(`\`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode})`);
      return r.json;
    });
    // Those reads take a while, so what is live is compared again after them. Nothing says "published" before that, so a kill leaves no record to take back.
    const off = offNow();
    if (off) return off;
    const publication = {
      workflowId: snap.workflowId,
      publishedSnapshotId: confirmed.publishedSnapshotId,
      version,
      url: confirmed.url,
      publishedAt: nowIso(),
      approvedBy: approval?.by ?? null,
      sequencesLaunched: false,
      // Whom this version leaves out: plan.md can change while it goes on sending (ORCHID-746).
      ...leavesOutKept(f, play),
      ...(applied.length ? { goLive: { testedSnapshotId: snap.snapshotId, edits: applied } } : {}),
      ...(recovered ? { recoveredAfterInterruption: true } : {}),
    };
    const publishedLine = recovered
      ? `Published from snapshot ${confirmed.publishedSnapshotId}. Clay already showed it live when Greenware recorded it (an earlier publish landed, or somebody published it in Clay), with the approved settings, so the version number is unknown`
      : `Published version: ${version?.number ?? "?"} from snapshot ${confirmed.publishedSnapshotId}`;
    const wentLive = applied.length
      ? `\n## Went live as\n\nThe tested draft was snapshot ${snap.snapshotId}. After Gate B, Publish applied golive.md's edits and read each one back from Clay after publishing:\n\n${applied.map((a) => `- ${a.edit} (${a.target}; reads back ${JSON.stringify(a.readBack)})`).join("\n")}\n`
      : "";
    writeAtomic(
      join(dir, "ops.md"),
      `# Operations\n\n- Workflow: ${snap.workflowId}${confirmed.url ? ` (${confirmed.url})` : ""}\n- ${publishedLine}\n- Approved at Gate B by: ${approval?.by ?? "?"} at ${approval?.at ?? "?"}\n${pausedLine(f, play)}- Draft sequences were **not** launched (\`--no-launch-sequences\`). Launch them deliberately in Clay.\n${keptSignals(f, play).map((x) => `- Signal it listens to, kept by a person in place of the plan's own: ${x}\n`).join("")}- Measured credits per run: ${measuredLine(f, play)}\n- What it costs once live:\n${liveCostLinesOf(f, play).map((l) => `  - ${l.text}\n`).join("")}\n## Watch it\n\n- \`gw clay --client ${play.client} workflows runs list ${snap.workflowId}\`\n- \`gw clay --client ${play.client} workflows analysis runs ${snap.workflowId}\`\n- Roll back: \`gw clay --client ${play.client} workflows snapshots list ${snap.workflowId}\` then restore in Clay\n${wentLive}${notes?.lines.length ? `\n## Not all of it runs\n\n${notes.lines.map((l) => `- ${l}`).join("\n")}\n` : ""}${notes?.unsure ? `\n## What Greenware couldn't check\n\n${notes.unsure.map((l) => `- ${l}`).join("\n")}\n` : ""}${firstLiveCheck(f, play, confirmed.url ?? `workflow ${snap.workflowId} in Clay`, `gw clay --client ${play.client} workflows runs list ${snap.workflowId}`)}${twoCompaniesCheck(f, play)}${stillLive(approval)}`,
    );
    writeJson(join(dir, "published.json"), publication);
    settleSeenLive(f, play, confirmed.publishedSnapshotId ?? "?");
    return { ok: true, versionNumber: version?.number ?? null, ...(notes ? { notes } : {}) } as const;
  };
  /** The approved version is live, and all that is missing is an answer from Clay: the next step is a retry, and nothing in Clay. */
  const readLater = (snapshotId: string, why: string): PublishResult => {
    if (look.seen) look.seen.approvedLive = true;
    return { ok: false, error: liveUnanswered(play, snap.workflowId, snapshotId, why) };
  };
  /** The version is live as sent, but doesn't hold what Gate B approved: not recorded, and a person acts in Clay. */
  const liveButWrong = (snapshotId: string, back: Parameters<typeof wentLiveWrong>[3]): PublishResult => {
    settleSeenLive(f, play, snapshotId, true);
    if (typeof back === "string" && readFailed(back)) return readLater(snapshotId, back);
    return { ok: false, error: wentLiveWrong(play, snap.workflowId, snapshotId, back) };
  };
  /** Records the live version once its settings, which its snapshot id says nothing about, are the approved ones too. */
  const recordApproved = (now: { publishedSnapshotId: string | null; url: string | null }, version: { id: string; number: number | null } | null, recovered: boolean, applied: AppliedEdit[] = []): PublishResult => {
    const id = now.publishedSnapshotId!;
    const offNow = (): PublishResult | null => {
      const readAt = nowIso();
      const off = liveOffApproval(f, play, snap, edits as Exclude<typeof edits, string>, id, (live) => {
        // Clay keeps a companion next to a trigger that works by hand: it starts nothing by itself.
        if (existsSync(pausePath(f, play)) && live.some((t) => t.status === "live" && t.triggerType !== "audience_manual")) notPaused(f, play, readAt);
      });
      return off && offApproved(id, off);
    };
    return offNow() ?? record(now, version, recovered, applied, offNow);
  };
  const offApproved = (id: string, off: NonNullable<ReturnType<typeof liveOffApproval>>): PublishResult => {
    settleSeenLive(f, play, id, true);
    if ("differs" in off && off.lost) return { ok: false, error: neverShown(play, snap.workflowId, off.differs.join("; ")) };
    if ("unread" in off && off.unanswered) return readLater(id, off.unread);
    if ("unread" in off) return { ok: false, error: `${snap.workflowId} is live at the approved snapshot ${id}, and Clay couldn't show all the settings it runs with (${off.unread}). gw recorded nothing. gw retry ${refString(play)} reads them again. To stop it meanwhile: ${pauseCommand(play)}` };
    return { ok: false, error: notApproved(play, snap.workflowId, `is live at snapshot ${id} with the approved steps, but ${off.differs.join("; ")}`, true) };
  };
  const edits = goLiveEdits(f, play);
  if (typeof edits === "string") return { ok: false, error: `${edits}; gw changed and published nothing now. gw reopen ${refString(play)} --gate A --comment "rewrite golive.md as edits" has Plan write it again` };
  // The go-live edits are applied to the draft just before publishing, so what goes live is a later snapshot than the one tested.
  const journal = edits.length && approval ? goLiveJournal(f, play, approval.artifactHash) : null;
  const goesLive = edits.length ? journal?.goLiveSnapshotId : snap.snapshotId;
  // Read before acting: a run that died after Clay confirmed the publish must record it, never publish a second version.
  const before = readWorkflow();
  if (typeof before === "string") return { ok: false, error: before };
  if (approval?.onlyRecords && (edits.length || before.publishedSnapshotId !== snap.snapshotId)) {
    const why = yesOnlyRecords(before.publishedSnapshotId);
    const out = stillOut(f, play, "publish", look.requests);
    return out
      ? { ok: false, final: true, error: `Publish needs another yes: ${why}. gw published nothing now. ${out.what}. ${out.todo}. ${thenGateB(play)}` }
      : { ok: false, backToGateB: true, error: `Publish came back and published nothing: ${why}` };
  }
  if (goesLive && before.publishedSnapshotId === goesLive) {
    if (!edits.length) return recordApproved(before, null, true);
    const back = readBackPublished(f, play, snap.workflowId, edits);
    if (typeof back === "string" || back.errors.length) return liveButWrong(goesLive, back);
    return recordApproved(before, null, true, back.applied);
  }
  // Clay refused a draft of this play before: what is live now is a publish that landed late, and a second would hide it.
  if (play.publishRefused && before.publishedSnapshotId) return { ok: false, error: `${WENT_LIVE}: ${snap.workflowId} at snapshot ${before.publishedSnapshotId}. An earlier publish may have landed late, or somebody published it in Clay. gw published nothing now. ${liveWaysOn(play, `gw retry ${refString(play)}`)}` };
  let publishing = goesLive ?? snap.snapshotId;
  /** golive.md's edits as read back from the draft `publishing` is a snapshot of. */
  let goingLive: AppliedEdit[] = [];
  const readsFirst = "gw retry reads the workflow before publishing again, so it never publishes a second version of this draft";
  /** A publish Clay didn't accept: what is live is read from Clay, never worked out from the failure. */
  const notPublished = (failure: string, refusal: Refused | null, decided?: string, passing: Passing | null = null): PublishResult => {
    const r = afterRefusal(failure, refusal, decided, passing);
    // Whatever keeps the play here (a read that failed, values that couldn't be put back, a publish still out), Clay's
    // refusal is known: the next retry goes on from it, and a reopening gives Build its reasons.
    return !r.ok && refusal && !r.draft && !r.unclear ? { ...r, waits: { snapshotId: snap.snapshotId, approvedAt: approval!.at, failure, about: refusal.about, reasons: refusal.reasons, same: refusal.same } } : r;
  };
  const afterRefusal = (failure: string, refusal: Refused | null, decided: string | undefined, passing: Passing | null): PublishResult => {
    /** What a read of the workflow settles by itself: null when Clay shows nothing live. */
    const settled = (applied: () => AppliedEdit[] | Parameters<typeof wentLiveWrong>[3]): PublishResult | null => {
      const now = readWorkflow();
      if (typeof now === "string") return { ok: false, error: `${failure}, and gw ${now}. A version may be live; ${readsFirst}.` };
      if (now.publishedSnapshotId === publishing) {
        const held = applied();
        return Array.isArray(held) ? recordApproved(now, null, true, held) : liveButWrong(publishing, held);
      }
      return now.publishedSnapshotId ? { ok: false, error: `${failure}, and Clay shows ${snap.workflowId} live at another snapshot, ${now.publishedSnapshotId}. Nothing was recorded, and the play stays here while that version is live: look at it in Clay and unpublish it if it shouldn't run, then gw retry.` } : null;
    };
    const readBack = (): AppliedEdit[] | Parameters<typeof wentLiveWrong>[3] => {
      if (!edits.length) return [];
      const back = readBackPublished(f, play, snap.workflowId, edits);
      return typeof back === "string" || back.errors.length ? back : back.applied;
    };
    const first = settled(readBack);
    if (first) return first;
    if (!refusal && !decided) return { ok: false, error: `${failure}. Clay shows no published version; ${readsFirst}.`, passing };
    // Until every publish of this draft has a known answer, the draft stays as it was sent: what goes live is the draft
    // as it is when Clay gets to it, so nobody may change it, neither gw nor Build.
    const unsure = stillOut(f, play, "publish", look.requests);
    if (!refusal) return { ok: false, error: `${failure}. ${unsure ? `${unsure.what}. ${unsure.todo}. Then` : "Clay shows no published version."} ${reopenForDraft(play)}: Build makes another draft, and your approval of that one sends a new request` };
    if (unsure && refusal.about === "access") return { ok: false, error: `${failure}. Clay shows no published version. ${NO_ACCESS}: fix that in Clay, then gw retry ${refString(play)} publishes the same draft. If it's the draft after all: ${unsure.what}. ${unsure.todo}. Then ${reopenForDraft(play)}` };
    if (unsure) return { ok: false, error: `${failure}. ${staysFor(play, unsure)}` };
    const found = refusal.about === "access" ? null : draftErrorsIfRead(f, play);
    const sent = goingLive.length ? goingLive : readBack();
    if (edits.length) {
      // Build and Verify get the draft as it was tested, in test mode, also when a person reopens Gate B from here.
      const why = revertGoLive(f, play, snap, approval!.artifactHash, edits);
      if (why) return { ok: false, error: `${failure}. Clay shows nothing live, but golive.md's edits are still in the draft and putting the tested values back failed: ${why}. The play stays here until they are back: gw retry ${refString(play)} tries again, or set them back in Clay yourself first.` };
    }
    const goLive = edits.length > 0 && Boolean(found?.length) && draftErrorsIfRead(f, play)?.length === 0;
    // Read once more, last of all: Clay may have shown the workflow late. A snapshot never changes, so what went live
    // holds the values read back when it was made, although the draft holds the tested ones again.
    const last = settled(() => sent);
    if (last) return last;
    const reasons = capReasons([...refusal.reasons, ...(found ?? [])]);
    if (draftAtFault(refusal, found)) return { ok: false, error: failure, draft: { reasons, same: refusal.same, ...(goLive ? { goLive } : {}) } };
    return { ok: false, error: personDecides(play, refusal, failure, "Clay shows no published version"), unclear: reasons };
  };
  // Clay refused this very draft on an earlier try, and Build couldn't have it yet: go on from that answer. Publishing it
  // again would only be held or refused again, unless an account or the plan was in the way and is fixed by now.
  const waits = play.refusalWaits;
  if (waits && waits.about !== "access" && waits.snapshotId === snap.snapshotId && waits.approvedAt === approval?.at) {
    if (waits.same !== undefined) return notPublished(waits.failure, waits);
    const refusal = keptRefusal(f, play, snap, waits)!;
    return notPublished(`publish failed: ${refusal.reasons[0]} (${clayWordsAt(play)})`, refusal);
  }
  /** What Clay may have live although gw published nothing: a version nobody recorded, or an earlier publish with no answer. */
  const elsewhere = (): string | null => {
    if (before.publishedSnapshotId) return `Clay shows ${snap.workflowId} live at snapshot ${before.publishedSnapshotId}${before.publishedSnapshotId === snap.snapshotId ? ", the draft as it was tested" : ""}, and ${NO_RECORD}, or an earlier publish landed. Unpublish it there if it shouldn't run`;
    const out = stillOut(f, play, "publish", look.requests);
    return out && `${out.what}${/ still (?:go live|publish)/.test(out.what) ? "" : ", so a version may still go live"}. ${out.todo}`;
  };
  const known = () => elsewhere() ?? "Clay shows no version live";
  // It isn't live. A publish gw was killed in may still wait in Clay for approval, and no Clay command lists those.
  const { interrupted, inFlight } = readLedger(f, play.client, undefined, lostLines(f, play));
  const unanswered = [...interrupted, ...inFlight].find((c) => c.play === refString(play) && c.stage === "publish" && c.mode === f.config.clay && c.args[0] === "workflows" && c.args[1] === "publish" && c.args[2] === snap.workflowId);
  if (unanswered) return { ok: false, final: true, error: `${CUT_OFF} ${snap.workflowId}. It isn't live, but Clay may hold that request for approval, so nothing is sent again. Look for it in Clay and approve or decline it, record what you found (${resolveCallCommand(play.client, unanswered.callId)}), then gw retry ${refString(play)}` };
  if (owed) {
    const live = elsewhere();
    return { ok: false, final: true, error: `${owed}. gw published nothing now${live ? `. ${live}` : ""}` };
  }
  // Clay was read just now, so this is what it shows: with nothing open, the play goes on by itself.
  if (unasked) {
    elsewhere();
    const first = earlierPublish(f, { ...play, publishSeen: { ...look.seen!, requests: look.requests } });
    if (first) return { ok: false, final: true, error: `${first.why}. gw published nothing now. Then gw retry ${refString(play)}` };
  }
  // Gate B refuses this now, but a play an older gw took past it is only stopped here. Nothing was changed or sent.
  found = neverOnAtPublish(f, play);
  if ("shut" in found) return { ok: false, final: true, error: `${found.shut.why}. gw published nothing now. ${known()}. ${neverOnReopen(play)}` };
  if ("unread" in found) return { ok: false, passing: found.passing, error: `${found.unread}. gw published nothing now. ${known()}. gw retry ${refString(play)} reads it again${found.wrong ? `. If that keeps failing: ${neverOnReopen(play).replace(/^H/, "h")}` : ""}` };
  // What stays off and whom it leaves out are the person's to decide, and they decided on what Gate B showed them.
  const off = [offUnseen(found, approval?.staysOff), mapMoved(f, play, approval?.shown)].filter(Boolean).join(" And ") || null;
  // What the draft calls, and the lists nobody could check: before anything is sent, and after a publish that already happened was recorded.
  const calls = off ? null : publishProblem(f, play, { workflowId: snap.workflowId, version: snap.snapshotId, edits, unknown: unknownLists(f, play, "publish", snap), back: (comment) => rebuildCommand(f, play, "publish", comment) }, approval?.uncheckedCalls);
  /** Back to Gate B with nothing published, and with golive.md's edits out of the draft. `request`: the one this publish waits for in Clay, which gw hasn't approved. */
  const notCovered = (unseen: string, request?: string): PublishResult => {
    // Saved again, a list the draft holds ends the approval, and a retry would only stop there.
    const held = suppressionListDrift(f, play, snap.suppressionHashes);
    const [then, way] = held.length ? ["Build puts the updated list in", rebuildCommand(f, play, "publish", `rebuild with the updated ${held.join(", ")} suppression list`)] : ["the play goes back to Gate B", `gw retry ${refString(play)}`];
    const open = request ? approvalDecision(f, play, request, "publish") : undefined;
    const live = open === null || open === "unread" ? `Clay holds the request ${request} for this publish, and gw didn't approve it. Deny ${request} in Clay: approving it there publishes this draft as it is` : elsewhere();
    if (live) return { ok: false, final: true, error: `Gate B's approval doesn't cover this: ${unseen} gw published nothing now. ${live}. Then ${then}: ${way}` };
    const why = edits.length ? revertGoLive(f, play, snap, approval!.artifactHash, edits) : null;
    if (why) return { ok: false, error: `Gate B's approval doesn't cover this: ${unseen} gw published nothing now. golive.md's edits are still in the draft, and putting the tested values back failed: ${why}. This tries again, and then ${then}: ${way}` };
    return { ok: false, backToGateB: true, error: `Publish came back and published nothing, because your approval doesn't cover this: ${unseen}` };
  };
  // So is a list saved, or saved again, since they approved: this play doesn't apply it.
  const unseen = off ?? (calls ? null : listsSinceGateB(f, play, approval?.savedLists));
  if (unseen) return notCovered(unseen);
  if (calls) {
    const live = elsewhere();
    return { ok: false, error: live ? `${calls}. gw published nothing now. ${live}` : `${calls}. Nothing was published` };
  }
  // Last of all, so it is as new as it can be: a play approved beside this one may have gone live since.
  const beside = liveBesides(f, play, snap.workflowId, approval);
  const landing = beside?.backToGateB && elsewhere();
  if (landing) return { ok: false, final: true, error: `${beside!.error}. gw published nothing now. ${landing}. ${journal ? `Then gw retry ${refString(play)}` : thenGateB(play)}` };
  if (beside) return { ok: false, ...beside, ...(journal ? { error: `${beside.error}. Its go-live edits are already in the draft, so unpublish it in Clay and gw retry ${refString(play)}, or gw reopen ${refString(play)} --gate B to decide again`, backToGateB: undefined } : {}) };
  // Publishing would replace what somebody put live: they are told before, never after.
  if (before.publishedSnapshotId) return { ok: false, error: notApproved(play, snap.workflowId, `is live at snapshot ${before.publishedSnapshotId}, and ${NO_RECORD}, or an earlier publish landed. gw published nothing over it`) };
  // Exactly the tested draft: no drift, and its latest snapshot is the one Gate B approved.
  const tested = (): string | null => {
    const drift = draftDrift(f, play, "publish", snap);
    if (drift.length) return driftError(drift);
    const snaps = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
    const latest = (snaps.json as { data?: Array<{ id: string }> } | undefined)?.data?.[0]?.id;
    if (snaps.exitCode !== 0) return driftError([`cannot read ${snap.workflowId}'s snapshots (exit ${snaps.exitCode})`]);
    return latest !== snap.snapshotId ? `the draft changed after Gate B (approved ${snap.snapshotId}, latest ${latest ?? "unknown"}); gw reopen --gate B, then re-verify and re-approve` : null;
  };
  if (!edits.length) {
    const why = tested();
    if (why) return { ok: false, error: why };
  } else {
    const prepared = applyGoLive(f, play, snap, approval!.artifactHash, edits, tested);
    if (typeof prepared === "string") {
      const live = elsewhere();
      return { ok: false, error: live ? `${prepared}. ${live}` : prepared };
    }
    publishing = prepared.goLiveSnapshotId;
    goingLive = prepared.applied;
  }
  // Clay was asked a lot since the map and the lists were read, and somebody may have answered or saved one meanwhile.
  const late = [mapMoved(f, play, approval?.shown), listsJustSaved(f, play, snap, approval)].filter(Boolean).join(" And ");
  if (late) return notCovered(late);
  let r = clay(f, play, "publish", ["workflows", "publish", snap.workflowId, "--no-launch-sequences", "--name", `greenware ${play.id}`]);
  let out = r.json as { workflow?: { publishedSnapshotId?: string }; publishedVersion?: { id: string; number: number | null } } | undefined;
  // Workspaces that require approval for publishing answer with an approval request. Gate B is the
  // person's consent to publish this exact draft, so approve it (clayx checks action, workflow and Gate B).
  const pending = approvalRequestId(r.stderr);
  const names = draftNames(snap);
  if (r.exitCode !== 0 && pending) {
    // Approving publishes the draft as it is then, and it stood open while Clay held it.
    const moved = movedSince((args) => clay(f, play, "publish", args), snap.workflowId, publishing);
    if (moved) return { ok: false, final: true, error: `Clay holds this publish for approval, and ${moved}. gw didn't approve it. Clay approval ${pending} ${UNDECIDED}, so the play stays here: deny ${pending} in Clay, then gw retry ${refString(play)}` };
    const off = draftOffApproval(f, play, snap, edits);
    if (off) return { ok: false, final: true, error: `Clay holds this publish for approval, and ${"unread" in off ? `Clay didn't show the settings it would go live with (${off.unread})` : `somebody changed what it would go live with: ${off.differs.join("; ")}`}. gw didn't approve it. Clay approval ${pending} ${UNDECIDED}, so the play stays here: deny ${pending} in Clay, then gw retry ${refString(play)}` };
    // Making the request took a while too: a list saved since isn't in the draft it would put live.
    const since = listsJustSaved(f, play, snap, approval);
    if (since) return notCovered(since, pending);
    r = clay(f, play, "publish", ["approvals", "approve", pending]);
    // Saved in the moment between: clayx refused the approval for it.
    const meanwhile = r.exitCode === EXIT_DENIED ? listsJustSaved(f, play, snap, approval) : null;
    if (meanwhile) return notCovered(meanwhile, pending);
    const result = (r.json as { result?: { body?: unknown } | null } | undefined)?.result;
    const refused = r.exitCode !== 0 ? r : refusedOnApproval(result);
    if (refused) {
      // Publishing again would ask Clay for a second approval while this one is still open.
      const stops = (r: PublishResult): PublishResult => (r.ok ? r : { ...r, final: true });
      const refusal = keptRefusal(f, play, snap, draftRefusal(refused, names));
      // Clay can answer with a request it already had, and that one runs nothing any more.
      const decided = refusal || mayStillLand(refused) ? null : approvalDecision(f, play, pending, "publish");
      if (decided && decided !== "unread") return stops(notPublished(`${ALREADY_DECIDED} ${pending}, which is already ${decided}, so approving it does nothing`, null, decided));
      return stops(notPublished(`publish needs Clay approval ${pending}, and approving it failed: ${clayFailure(f, play, snap, refused)}`, refusal));
    }
    out = ((result as { body?: unknown } | null)?.body ?? result ?? {}) as typeof out;
  } else if (r.exitCode !== 0) return notPublished(`publish failed: ${clayFailure(f, play, snap, r)}`, keptRefusal(f, play, snap, draftRefusal(r, names)), undefined, clayPassing(r));
  // Clay's answer is a claim; only a read of the workflow shows what is live.
  const after = readWorkflow();
  if (typeof after === "string") return { ok: false, error: `Clay accepted the publish, but ${after}. Nothing was recorded; ${readsFirst}.` };
  if (!after.publishedSnapshotId) return { ok: false, error: `Clay accepted the publish${pending ? ` (approval ${pending})` : ""}, but ${snap.workflowId} still shows no published version. Nothing was recorded; ${readsFirst}.` };
  const claimed = out?.workflow?.publishedSnapshotId;
  if (after.publishedSnapshotId !== publishing || (claimed && claimed !== after.publishedSnapshotId)) {
    const expected = publishing === snap.snapshotId ? `the snapshot ${snap.snapshotId} Gate B approved` : `the snapshot ${publishing} Publish made by applying golive.md to the tested ${snap.snapshotId}`;
    // What was live before says nothing about the publish Clay just accepted: that one can still land.
    if (after.publishedSnapshotId === before.publishedSnapshotId || !wentLiveSince(f, play, snap.workflowId, after.publishedSnapshotId, publishing)) {
      return { ok: false, final: true, error: notApproved(play, snap.workflowId, `still runs snapshot ${after.publishedSnapshotId}, which is older than what gw sent. Clay accepted the publish${claimed ? ` as snapshot ${claimed}` : ""} and doesn't show it, ${MAY_LAND}`) };
    }
    settleAccepted(f, play, after.publishedSnapshotId);
    return { ok: false, error: notApproved(play, snap.workflowId, `is published at snapshot ${after.publishedSnapshotId}${claimed && claimed !== after.publishedSnapshotId ? ` (the publish answer said ${claimed})` : ""}, not ${expected}`) };
  }
  if (!edits.length) return recordApproved(after, out?.publishedVersion ?? null, false);
  // What went live is read back from Clay, never assumed from the edit having been sent.
  const back = readBackPublished(f, play, snap.workflowId, edits);
  if (typeof back === "string" || back.errors.length) return liveButWrong(publishing, back);
  return recordApproved(after, out?.publishedVersion ?? null, false, back.applied);
}

/** How a stop ends when Gate B asks again, once nothing of an earlier publish is open any more: the person decides on what can't change under them. */
const thenGateB = (play: PlayState): string => `Then the play goes back to Gate B: gw retry ${refString(play)}`;

/** A refusal a person has to sort out: something outside the draft, or an answer that doesn't show what it is about. */
const personDecides = (play: PlayState, refusal: Refused, failure: string, shown: string): string =>
  refusal.about === "access"
    ? `${failure}. ${shown}. ${NO_ACCESS}: fix that in Clay, then gw retry ${refString(play)} publishes the same draft. If it's the draft after all, ${reopenForDraft(play)}`
    : `${failure}. ${shown}. ${UNCLEAR}. If it is, ${reopenForDraft(play)}; if something else is, fix that, then gw retry ${refString(play)}`;

/** Why the play stays at Publish while an earlier publish may still land, and what ends that. */
const staysFor = (play: PlayState, u: MayLand): string => {
  const again = `gw retry ${refString(play)}`;
  return u.answer
    ? `${u.what}, and Build doesn't get the draft until that is known. ${u.todo}. Then, or if one is live, ${again}`
    : `${u.what}, so the play stays here: ${u.todo.charAt(0).toLowerCase()}${u.todo.slice(1)}, then ${again}`;
};

/** Publish stopped because the live workflow doesn't hold what Gate B approved going live. It is live: a person acts in Clay. */
function wentLiveWrong(play: PlayState, workflowId: string, snapshotId: string, back: string | { errors: string[] }): string {
  const why = typeof back === "string" ? `the go-live read-back failed (${back})` : `the go-live read-back differs: ${back.errors.join("; ")}`;
  return `${workflowId} is published at snapshot ${snapshotId}, but ${why}. Nothing was recorded. It is live as it stands: fix it or unpublish it in Clay, then gw retry reads it back again. To stop it meanwhile: ${pauseCommand(play)}`;
}

/** Why Publish stopped on drift. A changed Gate A cut is a person's to restore (then gw retry); any other drift reopens Gate B. */
function driftError(drift: string[]): string {
  if (onlyListFix(drift)) return `${drift.join("; ")}. Nothing was published`;
  // No answer isn't a change: sending the play back for it would pay for its tests again.
  if (drift.every((d) => /^[Cc]annot read /.test(d) && !d.includes("exit 6)"))) return `Clay didn't show all of the draft, so gw can't tell whether it is still the one that was approved (${drift.join("; ")}). gw published nothing now; gw retry reads it again`;
  return onlyCutDrift(drift)
    ? `a Gate A cut changed in Clay after Gate B (${drift.join("; ")}); restore it as shown, then gw retry`
    // Some already say the command that reopens it, with why; a second one without a comment would only be refused.
    : drift.some((d) => /gw reopen \S+ --gate B --comment /.test(d)) ? `the reviewed draft can't go live as it is. That builds and tests it again, and you approve it again. Why: ${drift.join("; ")}`
    : `the reviewed draft changed after Gate B (${drift.join("; ")}); gw reopen --gate B, then re-verify and re-approve`;
}
