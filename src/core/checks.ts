import { writeArtifact, writeSignedRecord } from "./artifacts.ts";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clayx, definitelyNotAccepted, extractTestRuns, throwIfClayUnavailable } from "../clay/clayx.ts";
import { addResource, loadResources, workflowScope } from "../clay/resources.ts";
import { constraintDecisions, parseConstraintValue } from "./decisions.ts";
import { fieldWriteErrors, loadFieldMap, type WriteSwitchInput } from "./fields.ts";
import { loadStandards } from "./standards.ts";
import { shortlistWriteSwitches } from "./standard-constraints.ts";
import { readWorkspaceFacts } from "./workspace.ts";
import { z } from "zod";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { gateApprovalProblem, isGateApproved, loadApproval } from "./gates.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString, savePlay } from "./play.ts";
import { clientDir } from "./factory.ts";
import { planDescribesData, planSuppressionLists } from "./validate.ts";
import { type LedgerCall, readLedger } from "./ledger.ts";
import { canonical } from "./integrity.ts";
import { sameApproval, unconfirmedMessage } from "./journal.ts";
import { ownLists, publishProblem, rebuildListsCommand, submittedProblem } from "./live-lists.ts";
import { type BuiltLists, builtLists, specLists, stepScript } from "./held-lists.ts";
import { rememberListCheck } from "./list-checks.ts";
import { changedSinceSnapshot, saysSomething } from "./draft-parts.ts";
import { keptDraftNow, startOwed, withBuildStart } from "./kept-draft.ts";
import { withOutputs } from "./list-reads.ts";
import { asideSteps, ListTests } from "./list-tests.ts";
import { functionEvidenceHash, readSnapshot, snapshotOf, snapshotRecord } from "./snapshot.ts";
export { snapshotOf } from "./snapshot.ts";
import { readFileSync } from "node:fs";
import { builtGraph, deltaExample, deltaReasons, describeDifference, differenceLine, draftTriggerId, graphDifferences, pathNodeChoices, type PathTrigger, pathTriggers, planGraph, resolvePathNode, uncoveredDifferences } from "./plan-graph.ts";
import { type Approval, AuditRecord, BuildRecord, Contract, type PlayState, RoutineContract, SnapshotRecord, type StageId, Verification } from "./schemas.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { holdoutGoldGaps, isRealOrigin, passingRowErrors, rowlessPlay } from "./coverage.ts";
import { rowlessCheck } from "./trigger-plan.ts";
import { draftTriggerTypes, isCommand, recordRealRows, rowlessPassErrors, verifyCalls } from "./verify-evidence.ts";
import { runSearch } from "./searches.ts";
import { type DraftFreeze, draftDrift, draftLists, DraftUnread, unknownLists, onlyCutDrift, onlyListFix, needsFreezeRecord, readDraftFreeze, rebuildCommand, recordMissingAudienceFilters } from "./freeze.ts";
import { buildTriggerNames, checkedPlanTriggers, type GoLiveEdit, goLiveBuildErrors, goLiveEdits, goLiveReplanMessage } from "./golive.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { type AppliedEdit, applyGoLive, goLiveJournal, readBackPublished } from "./golive-publish.ts";
import { adviseOnCredits, costCapWarnings, measuredLine, withoutCostCaps } from "./credits.ts";
import { keptSignals } from "./engine-signals.ts";
import { writeNativeOps } from "./handoff.ts";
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

function errorMessage(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error: { message: string } }).error.message;
  } catch {
    return stderr.trim().slice(0, 200);
  }
}

/** A Verify call of a function play: clayx records its dataset runs with their trigger. */
type StageCall = Omit<LedgerCall, "testRuns"> & { testRuns?: { triggerId: string; rowId: string; runId: string }[] };

function stageCalls(f: Factory, play: PlayState, stage: StageId, since: string): StageCall[] {
  return (readLedger(f, play.client).calls as StageCall[]).filter((e) => e.play === refString(play) && e.stage === stage && e.mode === f.config.clay && e.ts >= since);
}

const groupGraph = z.object({ summary: z.object({ workflowId: z.string(), nodeGroups: z.array(z.object({ id: z.string(), nodes: z.array(z.object({ id: z.string().min(1) })).min(2) })) }) });

function functionGroup(f: Factory, play: PlayState, build: BuildRecord): string[] | null {
  const own = loadResources(f, loadClient(f, play.client)).filter((r) => r.stage === "build" && r.play === refString(play));
  if (!own.some((r) => r.kind === "workflow" && r.id === build.workflowId) ||
      !own.some((r) => r.kind === "node-group" && r.workflowId === build.workflowId && r.id === build.functionGroupId)) return null;
  const wf = clay(f, play, play.stage, ["workflows", "get", build.workflowId]);
  const draft = z.object({ id: z.literal(build.workflowId), publishedSnapshotId: z.null() }).safeParse(wf.json);
  if (wf.exitCode || !draft.success) return null;
  const graph = clay(f, play, play.stage, ["workflows", "graph", "get", build.workflowId]);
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
 * a person may say that it stands. Never after a fix list from Verify or Audit, which asks for a change.
 */
export function draftMayStand(f: Factory, play: PlayState): boolean {
  const feedback = play.gateFeedback;
  if (play.stage !== "build" || play.goLive || !feedback?.buildPending || feedback.loop) return false;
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
  // The draft the person knows; before the first one, whatever Build had begun.
  const ids = play.builtDraft ? [play.builtDraft.workflowId] : [...workflowScope(f, loadClient(f, play.client), play).ids];
  const drafts = ids.map((id) => {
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
  const changed = changedSinceSnapshot(snap, now);
  if (!changed) return `gw can't keep the draft as it is: an earlier gw recorded it, without what its steps were. ${ways}`;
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
    errors.push(...(issues.length ? issues.map((m) => `graph validate: ${m}`) : [`graph validate failed: ${errorMessage(v.stderr)}`]));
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
  if (errors.length) return errors;
  const fieldErrors = fieldMapErrors(f, play, "build", wf);
  if (fieldErrors.length) return fieldErrors;

  /** The draft's steps, read once: the graph is checked, and the opt-out lists in it are recorded. */
  let graphBody: unknown;
  // ORCHID-425: a workflow's draft must be the graph Gate A approved, or Build records every difference with a reason.
  // Function plays have no plan graph; their contract assertions carry no pathNode, so this is a workflow check.
  let planDiff: { source: "table"; differences: string[] } | undefined;
  /** Assertions whose pathNode is a trigger, checked against the draft's triggers once their types are read. */
  const triggerPaths: Array<{ id: string; pathNode: string; trigger: PathTrigger }> = [];
  if (play.deliverable === "workflow") {
    const plan = planGraph(dir);
    if (!plan) return ["plan.md's ## Graph has no node table (| Node | Type | Goes to |), so Build cannot show the draft is the graph Gate A approved; replan so the approved graph is machine-readable"];
    const graphRead = checkRead(f, play, "build", ["workflows", "graph", "get", wf, "--mode", "full"]);
    graphBody = graphRead.json;
    const built = graphRead.exitCode === 0 ? builtGraph(graphRead.json) : null;
    if (!built) return [`could not read the built graph to compare it with the plan: ${errorMessage(graphRead.stderr)}`];
    const differences = graphDifferences(plan.graph, built);
    const unrecordedGraph = uncoveredDifferences(differences, build.planDeltas);
    if (unrecordedGraph.length) return unrecordedGraph.map((d) => `${describeDifference(d)}; build it as planned, or record the change in build.json planDeltas as ${deltaExample(d)}`);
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
      if (missing.length) return missing;
    }
    const reasons = deltaReasons(differences, build.planDeltas);
    planDiff = { source: plan.source, differences: differences.map((d) => differenceLine(d, reasons.get(`${d.kind}:${d.key}`))) };
    // ORCHID-249: every planned factory suppression list must sit in the built workflow with its generated code verbatim and wired downstream.
    if (planDescribesData(dir) && existsSync(join(dir, "plan.md"))) {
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
        if (supErrors.length) return supErrors;
      }
    }
  }

  const snaps = checkRead(f, play, "build", ["workflows", "snapshots", "list", wf]);
  const latest = (snaps.json as { data?: Array<{ id: string; hash?: string }> } | undefined)?.data?.[0];
  if (snaps.exitCode !== 0 || !latest) return [`could not read the workflow's snapshots: ${errorMessage(snaps.stderr)}`];
  const rerecord = needsFreezeRecord(f, play);
  const freeze = readDraftFreeze(f, play, wf, "build");
  if (typeof freeze === "string") return [freeze];
  // Not this play's own: Build writes it anew below, whatever the draft was before (needsFreezeRecord).
  const before = readSnapshot(f, play).snap;
  // On content when Build recorded it: Clay re-creates a node's edges (new ids) on any update, so a no-op write
  // moves the snapshot without changing the draft (GitHub #163). Older records fall back to the snapshot.
  // Where a step sits on the canvas is no change either.
  const changedParts = before && before.workflowId === wf ? changedSinceSnapshot(before, freeze) : null;
  const changedDraft = !before || before.workflowId !== wf || (changedParts ? changedParts.length > 0 : before.hash && latest.hash ? before.hash !== latest.hash : before.snapshotId !== latest.id);
  if (stands && before) {
    const problem = keepProblem(f, play, before, freeze);
    if (problem) return [problem];
  }
  const calledSince = (since: string) => buildCalls.filter((e) => e.ts >= since && e.exitCode === 0 && !e.args.some((arg) => /^--dry-run(?:=|$)/.test(arg)));
  let unchanged: string | null = null;
  if (feedback?.buildPending && !rerecord) {
    const changed = calledSince(feedback.at).some((e) => e.class === "segment" || ((e.class === "build" || e.class === "testdata") && e.args.includes(wf) && (changedDraft || e.changedRows)));
    // A ruling may leave nothing to change in the draft: a Gate B rejection that only asks for new test runs, or a Gate A
    // approved again for what this draft already does. Build says so in build.json, or a person does (`stands`), and
    // the play goes on to Verify; Gate B shows either next to what the person asked for (kept-draft.ts). A fix list from
    // Verify or Audit is never that.
    const mayStand = !feedback.loop && (feedback.gate === "A" ? before?.workflowId === wf : feedback.gate === "B" || stands);
    if (!changed && !(mayStand && (stands || saysSomething(build.retestOnly)))) {
      const without = feedback.gate === "B" ? "if it only calls for new test runs" : "if the draft already does all that the approved spec and plan ask for";
      unchanged = `${NO_CHANGES}. Apply the feedback to the draft and read it back${mayStand ? `; ${without}, set "retestOnly" in build.json to the reason and make no edit, and the play goes on to Verify` : ""}.${changedParts?.length ? ` ${HALF_CHANGED}: ${changedParts.join(", ")} changed before it.` : ""}`;
    }
  }
  const unrecorded = recordMissingAudienceFilters(f, play);
  if (unrecorded) return [unrecorded];
  let planTriggers: Record<string, string> | undefined;
  let goLiveChanges: GoLiveEdit[] = [];
  if (play.deliverable === "workflow") {
    // The tested draft keeps the test values: golive.md's edits are Publish's to apply, after Gate B.
    const edits = goLiveEdits(f, play);
    if (typeof edits === "string") return [goLiveReplanMessage(play, edits)];
    goLiveChanges = edits;
    const checked = checkedPlanTriggers(
      buildTriggerNames(dir),
      loadPrereqs(dir)?.triggers ?? [],
      Object.entries(freeze.triggerSettings).map(([id, settings]) => ({ id, triggerType: String(settings.triggerType ?? "") })),
    );
    if (checked.errors.length) return checked.errors;
    planTriggers = checked.planTriggers;
    const draftTriggers = Object.entries(freeze.triggerSettings).map(([id, settings]) => ({ id, type: String(settings.triggerType ?? "") }));
    const recorded = new Map(Object.entries(planTriggers).map(([id, name]) => [name, id]));
    const unbound = triggerPaths.filter((p) => !draftTriggerId(p.trigger, draftTriggers, recorded));
    if (unbound.length) {
      return unbound.map((p) => `contract.json ${p.id} names pathNode "${p.pathNode}", the plan's trigger "${p.trigger.name}" (${p.trigger.type}), but the draft ${draftTriggers.some((t) => t.type === p.trigger.type) ? "has several triggers of that type and build.json doesn't say which it is" : "has no trigger of that type; create it"}. Record it in build.json as "triggers": [${JSON.stringify({ name: p.trigger.name, id: "<the draft trigger's id>" })}]`);
    }
    const goLive = goLiveBuildErrors((args) => checkRead(f, play, "build", args), wf, edits, new Map(Object.entries(planTriggers).map(([id, name]) => [name, id])));
    if (goLive.length) return goLive;
  }
  // Every list the steps hold, planned or not: feedback at Gate B can add one that no plan names.
  let lists: BuiltLists | undefined;
  const read = (args: string[]) => checkRead(f, play, "build", args);
  if (members || play.deliverable === "workflow") {
    if (members) {
      const graph = checkRead(f, play, "build", ["workflows", "graph", "get", wf, "--mode", "full"]);
      if (graph.exitCode !== 0) return [`could not read the built function to record which opt-out lists it holds: ${errorMessage(graph.stderr)}`];
      graphBody = withOutputs(read, wf, graph.json);
    }
    lists = builtLists(f, play, graphBody, read, members ?? undefined, goLiveChanges);
    if (lists.errors.length) return lists.errors;
  }
  // Last, so it stands alone only when nothing else is wrong: what the draft does lack is said first, and keeping the draft
  // as it is (`gw retry --from verify`) is offered only where that works.
  if (unchanged) return [unchanged];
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
      ...(planTriggers ? { planTriggers } : {}),
      workflowSettings: freeze.workflowSettings,
      // Recorded also when it holds none: every later check then knows Build looked.
      ...(lists ? { suppressionHashes: lists.hashes, suppressionFrom: "steps" as const, ...(lists.unknown.length ? { uncheckedLists: lists.unknown, ...(lists.unnamed ? { uncheckedUnnamed: true as const } : {}) } : {}), ...(Object.keys(lists.onlyChecked).length ? { onlyCheckedLists: lists.onlyChecked } : {}), ...(Object.keys(lists.applied).length ? { appliedLists: lists.applied } : {}), ...(Object.keys(lists.steps).length ? { listSteps: lists.steps } : {}) } : {}),
      draftNodes: freeze.draftNodes,
      draftParts: freeze.parts,
      ...(planDiff ? { planGraph: planDiff } : {}),
      ...(keptDraft.length ? { keptDraft } : {}),
      takenAt,
      estimatedCredits: est.exitCode === 0 && ec.success ? ec.data : null,
    }),
  );
  // The signed state names the draft too, so a snapshot.json of another workflow or an earlier Build is told apart.
  savePlay(f, { ...loadPlay(f, play), builtDraft: { workflowId: wf, snapshotId: latest.id, takenAt } });
  const d = clay(f, play, "build", ["workflows", "diagram", wf]);
  const diagram = (d.json as { diagram?: string } | undefined)?.diagram;
  if (diagram) writeAtomic(join(dir, "workflow.built.mmd"), `${diagram}\n`);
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
  const exercised = new Set(target.nodeIds.filter((id) => nodeTests.some((e) => e.args.includes(id))));
  const byNode = new Map<string, Set<string>>();
  const runIds = new Set<string>();
  const realRows = new Set<string>();
  const tests = new ListTests(snap);
  for (const trigger of new Set(receipts.map((r) => r.triggerId))) {
    const rows = checkRead(f, play, "verify", ["workflows", "test-data", "list", wf, "--trigger", trigger]);
    const dataset = z.object({ data: z.array(z.object({ id: z.string(), origin: z.string() })) }).safeParse(rows.json);
    if (rows.exitCode || !dataset.success) return ["Could not read the test rows' origins from Clay"];
    const sourceRows = new Set(dataset.data.data.filter((row) => isRealOrigin(row.origin)).map((row) => row.id));
    for (const { rowId, runId, triggerId } of receipts) {
      const real = sourceRows.has(rowId);
      if (triggerId !== trigger || !validRuns.has(runId) || (!real && !rowless) || runIds.has(runId)) continue;
      const result = clay(f, play, "verify", ["workflows", "runs", "get", runId, tests.detail]);
      const run = z.object({ runId: z.literal(runId), workflow: z.object({ id: z.literal(wf) }), status: z.literal("completed"), nodes: z.array(z.object({ nodeId: z.string(), status: z.string(), outputs: z.unknown().optional() })) }).safeParse(result.json);
      if (result.exitCode || !run.success) continue;
      for (const n of run.data.nodes) {
        if (n.status !== "completed") continue;
        exercised.add(n.nodeId);
        if (real) byNode.set(n.nodeId, (byNode.get(n.nodeId) ?? new Set<string>()).add(rowId));
      }
      runIds.add(runId);
      tests.add(rowId, run.data.nodes);
      if (real) realRows.add(rowId);
    }
  }
  // A node test's run has no ledger receipt, so a routine tested only node by node is bound to the snapshot's completed runs.
  const tested = runIds.size ? [...runIds] : rowless ? [...validRuns] : [];
  // No row of a real source gets to a step that only people on an opt-out list reach. Gate B says it wasn't run.
  const aside = asideSteps(snap);
  const untested = target.nodeIds.filter((id) => !exercised.has(id) && !aside.has(id));
  if (!tested.length || untested.length) {
    const which = untested.length ? `. No test ran ${untested.map((id) => JSON.stringify(snap.draftNodes?.[id]?.name || id)).join(", ")}` : "";
    return [`${rowless
      ? "No completed test run or node test covers every function group member on the reviewed snapshot"
      : "No completed real-source test coverage for every function group member on the reviewed snapshot"}${which}`];
  }
  // The same evidence a workflow's pass needs: enough distinct real rows through the node, and a holdout's gold data on file.
  const contract = readJson(join(dir, "contract.json"), Contract);
  const passed = contract.assertions.filter((a) => report.verdicts.find((v) => v.id === a.id)?.status === "passed");
  const withoutRows = new Set<string>();
  const rowlessErrors = passed.flatMap((a) => {
    const check = rowlessCheck(a);
    // The graph alone proves a deterministic graph check, whatever rows the function has (ORCHID-733).
    if (!check || (!rowless && check !== "graph")) return [];
    const verdict = report.verdicts.find((v) => v.id === a.id)!;
    const nodeId = verdict.nodeId ?? "";
    const problems = target.nodeIds.includes(nodeId)
      ? rowlessPassErrors(a.id, check, nodeId, wf, checked)
      : [`verification.json: ${a.id} passes without rows, so its nodeId must name the function group member it checked`];
    // With a dataset, the rows it cites still prove it when the graph read is missing.
    if (problems.length && !rowless && !passingRowErrors([verdict], byNode, f.config.minRealRowsPerAssertion).length) return [];
    if (!problems.length || rowless) withoutRows.add(a.id); // otherwise the row rule below says what the rows lack too
    return problems;
  });
  const evidence = [...rowlessErrors, ...passingRowErrors(report.verdicts.filter((v) => !withoutRows.has(v.id)), byNode, f.config.minRealRowsPerAssertion), ...holdoutGoldGaps(clientDir(f, play.client), passed)];
  if (evidence.length) return evidence;
  const latest = clay(f, play, "verify", ["workflows", "snapshots", "list", wf]);
  if (latest.exitCode || (latest.json as { data?: { id: string }[] } | undefined)?.data?.[0]?.id !== snap.snapshotId) return ["The function draft changed during verification; rebuild before publishing"];
  // Before the evidence is hashed: the count a person sees is the engine's own.
  recordRealRows(dir, realRows.size);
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
    raised = verdicts.filter((x) => x.status === "failed" && x.needsHuman).map((x) => ({ id: x.id, text: x.fix ?? x.evidence }));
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

/** For views: what a play stopped at Verify or Audit waits on a person for; empty otherwise, or when the stage's result can't be read. */
export function stoppedOn(f: Factory, play: PlayState): HumanFinding[] {
  if (play.status !== "manual" || (play.stage !== "verify" && play.stage !== "audit")) return [];
  try {
    return humanFindings(f, play);
  } catch {
    return [];
  }
}

/** Only the engine writes verdicts into the frozen contract, from the Verify stage's verification.json. */
export function applyVerification(f: Factory, play: PlayState): VerificationOutcome {
  const dir = playDir(f, play);
  const v = readJson(join(dir, "verification.json"), Verification);
  const contract = readJson(join(dir, "contract.json"), Contract);
  for (const a of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === a.id)!;
    a.status = verdict.status;
    a.verdictEvidence = verdict.evidence;
  }
  writeArtifact(dir, "contract.json", contract);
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
const FunctionSubmission = z.object({ review: z.string(), approvedAt: z.string().optional(), requestId: z.string().regex(/^aar_[A-Za-z0-9]+$/).optional(), receipt: FunctionReceipt.optional() });
type PublishResult = { ok: true; versionNumber: number | null } | { ok: false; error: string };

const functionJournal = (f: Factory, play: PlayRef) => join(f.root, ".greenware", "function-publish", play.client, `${play.id}.json`);

/** True once an earlier run sent the conversion to Clay and got an answer: a receipt, or an approval to wait for. */
function functionSubmitted(f: Factory, play: PlayRef): boolean {
  const journal = functionJournal(f, play);
  if (!existsSync(journal)) return false;
  const { receipt, requestId } = readJson(journal, FunctionSubmission);
  return !!(receipt || requestId);
}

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
  if (existsSync(journal)) {
    const prior = readJson(journal, FunctionSubmission);
    if (!prior.receipt && !prior.requestId && !sameApproval(prior, approval)) rmSync(journal);
    else {
      submission = prior;
      if (submission.review !== approval.artifactHash) return { ok: false, error: "A prior function submission has a different Gate B review; inspect it in Clay before starting a new play" };
      if (!submission.receipt && !submission.requestId) return { ok: false, error: unconfirmedMessage("The conversion", "B", "its submission has no confirmed receipt") };
    }
  }
  if (!existsSync(journal)) {
    const build = readJson(join(dir, "build.json"), BuildRecord);
    if (build.workflowId !== snap.workflowId || build.functionGroupId !== target.groupId || JSON.stringify(functionGroup(f, play, build)) !== JSON.stringify(target.nodeIds)) {
      return { ok: false, error: "The reviewed function group or its membership changed; re-verify before publishing" };
    }
    const list = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
    if (list.exitCode || (list.json as { data?: { id: string }[] } | undefined)?.data?.[0]?.id !== snap.snapshotId) return { ok: false, error: "The function draft changed after Gate B; re-verify and re-approve" };
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify(submission), { flag: "wx", mode: 0o600 });
    const result = clayx(["workflows", "groups", "publish-as-function", snap.workflowId, target.groupId], {
      factory: f, client: loadClient(f, play.client), stage: "publish", play, mode: f.config.clay, engineSubmission: true,
    });
    if (result.exitCode) {
      const id = approvalRequestId(result.stderr);
      if (!id || !/^aar_[A-Za-z0-9]+$/.test(id)) {
        if (!definitelyNotAccepted(result)) return { ok: false, error: unconfirmedMessage("The conversion", "B", `publish-as-function failed: ${errorMessage(result.stderr)}`) };
        rmSync(journal);
        return { ok: false, error: `publish-as-function failed: ${errorMessage(result.stderr)}. Clay refused it, so nothing was submitted; gw retry submits it again.` };
      }
      submission.requestId = id;
      writeJson(journal, submission);
    } else {
      submission.receipt = FunctionReceipt.safeParse(result.json).data;
      if (!submission.receipt || submission.receipt.workflow.id === snap.workflowId) return { ok: false, error: unconfirmedMessage("The conversion", "B", "Clay did not confirm a new published function") };
      writeJson(journal, submission);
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
    const next = newVersion(play);
    if (!request.data.decision) return { ok: false, error: pendingText(play, snap, id, { old, unknown }) };
    if (request.data.decision === "denied") return { ok: false, error: `Clay approval ${id} was denied. The function was not confirmed; this play will not resubmit it.${old ? ` ${old}. ${next}` : ""}` };
    const receipt = z.union([
      FunctionReceipt,
      z.object({ status: z.number().min(200).max(299).optional(), body: z.union([FunctionReceipt, z.object({ result: FunctionReceipt }).transform((v) => v.result)]) }).transform((v) => v.body),
    ]).safeParse(request.data.result);
    if (!receipt.success || receipt.data.workflow.id === snap.workflowId) return { ok: false, error: `Clay approved ${id} but did not return a confirmed new function ID. Inspect the executed request and source graph in Clay; no resubmission.` };
    submission.receipt = receipt.data;
    writeJson(journal, submission);
  }
  const fn = submission.receipt.workflow;
  addResource(f, loadClient(f, play.client), {
    kind: "function", id: fn.id, name: fn.name, workflowId: snap.workflowId, createdAt: nowIso(), stage: "publish", play: refString(play),
    workspaceId: target.workspaceId, mode: f.config.clay,
  });
  const versions = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
  const history = (versions.json as { data?: { id: string }[] } | undefined)?.data;
  const published = clay(f, play, "publish", ["workflows", "get", fn.id]);
  const confirmed = z.object({ id: z.literal(fn.id), type: z.literal("subworkflow"), publishedSnapshotId: z.string().min(1) }).safeParse(published.json);
  const graph = clay(f, play, "publish", ["workflows", "graph", "get", snap.workflowId, "--mode", "full"]);
  const replaced = z.object({
    summary: z.object({ workflowId: z.literal(snap.workflowId), nodeGroups: z.array(z.object({ id: z.string() })).optional() }),
    nodes: z.array(z.object({ nodeType: z.string(), subworkflowId: z.string().nullish(), nodeConfig: z.object({ subworkflowId: z.string().nullish() }).nullish() })),
  }).safeParse(graph.json);
  if (versions.exitCode || !history?.[0]?.id || history[0].id === snap.snapshotId || history[1]?.id !== snap.snapshotId || published.exitCode || !confirmed.success ||
      graph.exitCode || !replaced.success || replaced.data.summary.nodeGroups?.some((g) => g.id === target.groupId) ||
      !replaced.data.nodes.some((n) => n.nodeType === "subworkflow_call" && (n.subworkflowId ?? n.nodeConfig?.subworkflowId) === fn.id)) {
    return { ok: false, error: `Cannot confirm that function ${fn.id} is published and its conversion immediately followed source snapshot ${snap.snapshotId}. Inspect both workflows in Clay; no resubmission.` };
  }
  writeJson(join(dir, "published.json"), {
    deliverable: play.deliverable, functionId: fn.id, functionName: fn.name, publishedSnapshotId: confirmed.data.publishedSnapshotId,
    sourceWorkflowId: snap.workflowId, functionGroupId: target.groupId, testedSnapshotId: snap.snapshotId,
    publishedAt: nowIso(), approvedBy: approval.by, clayApprovalId: submission.requestId,
  });
  return { ok: true, versionNumber: null };
}

const PublishedFunction = z.looseObject({ functionId: z.string().min(1), sourceWorkflowId: z.string(), testedSnapshotId: z.string() });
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
    if (created.exitCode) {
      return { ok: false, error: `Function ${published.functionId} is published, but registering routine ${id} failed: ${errorMessage(created.stderr)}. If Clay asked for approval, decide it in Clay; gw retry reads the routine before registering again.` };
    }
    read = clay(f, play, "publish", ["routines", "get", id]);
  }
  const confirmed = RoutineReceipt.safeParse(read.json);
  if (read.exitCode || !confirmed.success || confirmed.data.id !== id || confirmed.data.name !== routine.name) {
    return { ok: false, error: `Cannot confirm routine ${id} named "${routine.name}" for function ${published.functionId}. Inspect routines in Clay; Greenware will not rename or replace one.` };
  }
  writeJson(join(dir, "published.json"), { ...published, routineId: id, routineName: routine.name, registeredAt: nowIso() });
  return { ok: true, versionNumber: null };
}

/** ops.md lines for workflows a person kept live at Gate B: this publish added a workflow, it replaced none. */
function stillLive(approval: Approval | null): string {
  const kept = approval?.acknowledgedLive ?? [];
  if (!kept.length) return "";
  return `
## Still live; unpublish in Clay

These published workflows share this play's name or trigger and were still live when ${approval?.by ?? "a person"} approved Gate B (\`--ack-live\`). Greenware has no unpublish command and this play did not touch them: until a person unpublishes them in Clay, they keep running next to this one (double credits, duplicate CRM writes). \`gw clay workflows get <id>\` shows \`publishedSnapshotId: null\` once one is unpublished.

${kept.map((x) => `- ${x.id} "${x.name}" (same ${x.reasons.join(" and ")}): still live; unpublish in Clay`).join("\n")}\n`;
}


export { planEstimate } from "./credits.ts";

/**
 * What a person must know about cost before deciding, or null. Never a refusal. Gate A has nothing measured yet, so
 * nothing to warn about; at Gate B it is each cap a person set that the measured cost is above.
 */
export function gateCreditWarning(f: Factory, ref: PlayRef, gate: "A" | "B"): string | null {
  const over = gate === "B" ? costCapWarnings(f, ref) : [];
  return over.length ? `Warning: over a cost cap. ${over.join("; ")}. It doesn't stop the play: approve it as it is, or reject for a cheaper design.` : null;
}

/**
 * Publish (a system stage, no agent): only with a Gate B approval of the current artifacts, only if the
 * workflow's latest snapshot is still the one Gate B approved, and never launching draft sequences.
 */
export function runPublish(f: Factory, play: PlayState): PublishResult {
  let r: PublishResult;
  try {
    r = publishPlay(f, play);
  } catch (e) {
    // Clay didn't answer one of the checks: the message says how to try again.
    if (!(e instanceof DraftUnread)) throw e;
    return { ok: false, error: e.message };
  }
  if (r.ok && (play.deliverable === "workflow" || buildsFunction(play.deliverable))) recordLive(f, play);
  return r;
}

/** Signs which version went live, so what Build recorded of its lists is never taken for another version's. A yes to lists nobody could check goes with it. */
function recordLive(f: Factory, play: PlayState): void {
  const snap = snapshotOf(f, play);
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

function publishPlay(f: Factory, play: PlayState): PublishResult {
  if (play.deliverable === "one_off_search") {
    try {
      const error = runSearch(f, play);
      return error ? { ok: false, error } : { ok: true, versionNumber: null };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
  if (!isGateApproved(f, play, "B")) return { ok: false, error: gateApprovalProblem(f, play, "B") };
  const snap = snapshotOf(f, play);
  if (!snap) return { ok: false, error: "snapshot.json is missing or was not written by the engine" };
  if (buildsFunction(play.deliverable)) {
    // Once the conversion is submitted, Clay may have made the function: it is read back and recorded whatever its lists
    // hold. A routine is still not registered on an old one.
    const submitted = functionSubmitted(f, play);
    const drift = draftDrift(f, play, "publish", snap, !submitted);
    if (drift.length) return { ok: false, error: driftError(drift) };
    const calls = submitted ? null : publishProblem(f, play, { workflowId: snap.workflowId, version: snap.snapshotId, edits: [], unknown: unknownLists(f, play, "publish", snap), back: (comment) => rebuildCommand(f, play, "publish", comment) }, loadApproval(f, play, "B")?.uncheckedCalls);
    if (calls) return { ok: false, error: `${calls}. Nothing was published` };
    const published = publishFunction(f, play, snap);
    const result = published.ok && play.deliverable === "routine" ? registerRoutine(f, play, snap) : published;
    if (result.ok) writeNativeOps(f, play);
    return result;
  }
  const readWorkflow = (): { publishedSnapshotId: string | null; url: string | null } | string => {
    const r = clay(f, play, "publish", ["workflows", "get", snap.workflowId]);
    const wf = z.object({ id: z.literal(snap.workflowId), publishedSnapshotId: z.string().min(1).nullable(), url: z.string().nullish() }).safeParse(r.json);
    return r.exitCode === 0 && wf.success ? { publishedSnapshotId: wf.data.publishedSnapshotId, url: wf.data.url ?? null } : `cannot read ${snap.workflowId} to see whether it is published (workflows get exit ${r.exitCode})`;
  };
  const dir = playDir(f, play);
  const approval = loadApproval(f, play, "B");
  const record = (confirmed: { publishedSnapshotId: string | null; url: string | null }, version: { id: string; number: number | null } | null, recovered: boolean, applied: AppliedEdit[] = []) => {
    writeJson(join(dir, "published.json"), {
      workflowId: snap.workflowId,
      publishedSnapshotId: confirmed.publishedSnapshotId,
      version,
      url: confirmed.url,
      publishedAt: nowIso(),
      approvedBy: approval?.by ?? null,
      sequencesLaunched: false,
      ...(applied.length ? { goLive: { testedSnapshotId: snap.snapshotId, edits: applied } } : {}),
      ...(recovered ? { recoveredAfterInterruption: true } : {}),
    });
    const publishedLine = recovered
      ? `Published from snapshot ${confirmed.publishedSnapshotId}. Clay already showed it live when Greenware recorded it (an earlier run published it and stopped before saving this record), so the version number is unknown`
      : `Published version: ${version?.number ?? "?"} from snapshot ${confirmed.publishedSnapshotId}`;
    const wentLive = applied.length
      ? `\n## Went live as\n\nThe tested draft was snapshot ${snap.snapshotId}. After Gate B, Publish applied golive.md's edits and read each one back from Clay after publishing:\n\n${applied.map((a) => `- ${a.edit} (${a.target}; reads back ${JSON.stringify(a.readBack)})`).join("\n")}\n`
      : "";
    writeAtomic(
      join(dir, "ops.md"),
      `# Operations\n\n- Workflow: ${snap.workflowId}${confirmed.url ? ` (${confirmed.url})` : ""}\n- ${publishedLine}\n- Approved at Gate B by: ${approval?.by ?? "?"} at ${approval?.at ?? "?"}\n- Draft sequences were **not** launched (\`--no-launch-sequences\`). Launch them deliberately in Clay.\n${keptSignals(f, play).map((x) => `- Signal it listens to, kept by a person in place of the plan's own: ${x}\n`).join("")}- Measured credits per run: ${measuredLine(f, play)}\n\n## Watch it\n\n- \`gw clay --client ${play.client} workflows runs list ${snap.workflowId}\`\n- \`gw clay --client ${play.client} workflows analysis runs ${snap.workflowId}\`\n- Roll back: \`gw clay --client ${play.client} workflows snapshots list ${snap.workflowId}\` then restore in Clay\n${wentLive}${stillLive(approval)}`,
    );
    // The functions this workflow calls, as Gate B approved them: gw check warns when one changes (ORCHID-294).
    recordFunctionContracts(f, play, snap.workflowId, (args) => {
      const r = clay(f, play, "publish", args);
      if (r.exitCode !== 0) throw new Error(`\`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode})`);
      return r.json;
    });
    return { ok: true, versionNumber: version?.number ?? null } as const;
  };
  const edits = goLiveEdits(f, play);
  if (typeof edits === "string") return { ok: false, error: `${edits}; nothing was changed or published. gw reopen ${refString(play)} --gate B --comment "rewrite golive.md as edits", then replan` };
  // The go-live edits are applied to the draft just before publishing, so what goes live is a later snapshot than the one tested.
  const journal = edits.length && approval ? goLiveJournal(f, play, approval.artifactHash) : null;
  const goesLive = edits.length ? journal?.goLiveSnapshotId : snap.snapshotId;
  // Read before acting: a run that died after Clay confirmed the publish must record it, never publish a second version.
  const before = readWorkflow();
  if (typeof before === "string") return { ok: false, error: before };
  if (goesLive && before.publishedSnapshotId === goesLive) {
    if (!edits.length) return record(before, null, true);
    const back = readBackPublished(f, play, snap.workflowId, edits);
    if (typeof back === "string" || back.errors.length) return { ok: false, error: wentLiveWrong(snap.workflowId, goesLive, back) };
    return record(before, null, true, back.applied);
  }
  // Exactly the tested draft: no drift, and its latest snapshot is the one Gate B approved.
  const tested = (): string | null => {
    const drift = draftDrift(f, play, "publish", snap);
    if (drift.length) return driftError(drift);
    const snaps = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
    const latest = (snaps.json as { data?: Array<{ id: string }> } | undefined)?.data?.[0]?.id;
    return snaps.exitCode !== 0 || latest !== snap.snapshotId ? `the draft changed after Gate B (approved ${snap.snapshotId}, latest ${latest ?? "unknown"}); gw reopen --gate B, then re-verify and re-approve` : null;
  };
  // Before anything is sent, and after a publish that already happened was recorded.
  const calls = publishProblem(f, play, { workflowId: snap.workflowId, version: snap.snapshotId, edits, unknown: unknownLists(f, play, "publish", snap), back: (comment) => rebuildCommand(f, play, "publish", comment) }, approval?.uncheckedCalls);
  if (calls) return { ok: false, error: `${calls}. Nothing was published` };
  let publishing = snap.snapshotId;
  if (!edits.length) {
    const why = tested();
    if (why) return { ok: false, error: why };
  } else {
    const prepared = applyGoLive(f, play, snap, approval!.artifactHash, edits, tested);
    if (typeof prepared === "string") return { ok: false, error: prepared };
    publishing = prepared.goLiveSnapshotId;
  }
  let r = clay(f, play, "publish", ["workflows", "publish", snap.workflowId, "--no-launch-sequences", "--name", `greenware ${play.id}`]);
  let out = r.json as { workflow?: { publishedSnapshotId?: string }; publishedVersion?: { id: string; number: number | null } } | undefined;
  // Workspaces that require approval for publishing answer with an approval request. Gate B is the
  // person's consent to publish this exact draft, so approve it (clayx checks action, workflow and Gate B).
  const pending = approvalRequestId(r.stderr);
  if (r.exitCode !== 0 && pending) {
    r = clay(f, play, "publish", ["approvals", "approve", pending]);
    if (r.exitCode !== 0) return { ok: false, error: `publish needs Clay approval ${pending}, and approving it failed: ${errorMessage(r.stderr)}` };
    const result = (r.json as { result?: { body?: unknown } | null } | undefined)?.result;
    out = ((result as { body?: unknown } | null)?.body ?? result ?? {}) as typeof out;
  } else if (r.exitCode !== 0) return { ok: false, error: `publish failed: ${errorMessage(r.stderr)}` };
  // Clay's answer is a claim; only a read of the workflow shows what is live.
  const after = readWorkflow();
  const retry = "gw retry reads the workflow before publishing again, so it never publishes twice";
  if (typeof after === "string") return { ok: false, error: `Clay accepted the publish, but ${after}. Nothing was recorded; ${retry}.` };
  if (!after.publishedSnapshotId) return { ok: false, error: `Clay accepted the publish${pending ? ` (approval ${pending})` : ""}, but ${snap.workflowId} still shows no published version. Nothing was recorded; ${retry}.` };
  const claimed = out?.workflow?.publishedSnapshotId;
  if (after.publishedSnapshotId !== publishing || (claimed && claimed !== after.publishedSnapshotId)) {
    const expected = publishing === snap.snapshotId ? `the snapshot ${snap.snapshotId} Gate B approved` : `the snapshot ${publishing} Publish made by applying golive.md to the tested ${snap.snapshotId}`;
    return { ok: false, error: `Clay shows ${snap.workflowId} published at snapshot ${after.publishedSnapshotId}${claimed && claimed !== after.publishedSnapshotId ? ` (the publish answer said ${claimed})` : ""}, not ${expected}. Nothing was recorded; inspect the workflow in Clay.` };
  }
  if (!edits.length) return record(after, out?.publishedVersion ?? null, false);
  // What went live is read back from Clay, never assumed from the edit having been sent.
  const back = readBackPublished(f, play, snap.workflowId, edits);
  if (typeof back === "string" || back.errors.length) return { ok: false, error: wentLiveWrong(snap.workflowId, publishing, back) };
  return record(after, out?.publishedVersion ?? null, false, back.applied);
}

/** Publish stopped because the live workflow doesn't hold what Gate B approved going live. It is live: a person acts in Clay. */
function wentLiveWrong(workflowId: string, snapshotId: string, back: string | { errors: string[] }): string {
  const why = typeof back === "string" ? `the go-live read-back failed (${back})` : `the go-live read-back differs: ${back.errors.join("; ")}`;
  return `${workflowId} is published at snapshot ${snapshotId}, but ${why}. Nothing was recorded. It is live as it stands: fix it or unpublish it in Clay, then gw retry reads it back again`;
}

/** Why Publish stopped on drift. A changed Gate A cut is a person's to restore (then gw retry); any other drift reopens Gate B. */
function driftError(drift: string[]): string {
  if (onlyListFix(drift)) return `${drift.join("; ")}. Nothing was published`;
  return onlyCutDrift(drift)
    ? `a Gate A cut changed in Clay after Gate B (${drift.join("; ")}); restore it as shown, then gw retry`
    : `the reviewed draft changed after Gate B (${drift.join("; ")}); gw reopen --gate B, then re-verify and re-approve`;
}
