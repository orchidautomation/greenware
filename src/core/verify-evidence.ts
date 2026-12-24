import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, clayxReads, throwIfClayUnavailable } from "../clay/clayx.ts";
import { costCap } from "./credits.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { readJson, sha256 } from "./fsutil.ts";
import { type LedgerCall, readLedger, signalEventRowIds } from "./ledger.ts";
import { playDir, refString, type PlayRef } from "./play.ts";
import { SIGNAL_EVENT_TRIGGER, signalEventCommand } from "../clay/triggers.ts";
import { type Assertion, Contract, type PlayState, type SnapshotRecord, Verification } from "./schemas.ts";
import { countableTriggers, holdoutGoldGaps, isRealOrigin, passingRowErrors, rowlessPlay } from "./coverage.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { lacksTestDataset, NODE_TEST_TOOL, type RowlessCheck, rowlessCheck } from "./trigger-plan.ts";

/** The trigger types on the tested draft, from the engine-signed snapshot. */
export function draftTriggerTypes(snap: SnapshotRecord): string[] {
  return Object.values(snap.triggerSettings ?? {}).map((t) => String(t.triggerType ?? ""));
}

/** Verify's answered, successful Clay calls for this play since `since`, from the ledger the agent can't write. */
export function verifyCalls(f: Factory, play: PlayState, since: number): LedgerCall[] {
  return readLedger(f, play.client).calls.filter((e) =>
    e.play === refString(play) && e.stage === "verify" && e.mode === f.config.clay && e.exitCode === 0 && !e.denied &&
    !e.args.includes("--help") && !e.args.includes("-h") && Date.parse(e.ts) >= since);
}

export const isCommand = (e: LedgerCall, ...words: string[]) => words.every((w, i) => e.args[i] === w);

const CHECK_WORDS: Record<RowlessCheck, string> = {
  "node-test": "`workflows nodes test` of that node",
  "code-test": "`workflows code test`",
  graph: "`workflows graph get --mode full` (or `workflows nodes get` of that node)",
};

/**
 * Why a passed verdict proven without rows (ORCHID-604) doesn't hold: the ledger must show Verify ran the
 * assertion's own kind of check on this draft. The engine's own graph reads never ask for `--mode full`.
 */
export function rowlessPassErrors(id: string, check: RowlessCheck, nodeId: string, workflowId: string, calls: readonly LedgerCall[]): string[] {
  const ran = calls.some((e) => {
    if (check === "code-test") return isCommand(e, "workflows", "code", "test");
    if (!e.args.includes(workflowId)) return false;
    if (check === "node-test") return isCommand(e, "workflows", "nodes", "test") && e.args.includes(nodeId);
    return (isCommand(e, "workflows", "nodes", "get") && e.args.includes(nodeId)) ||
      (isCommand(e, "workflows", "graph", "get") && (e.args.includes("--mode=full") || e.args[e.args.indexOf("--mode") + 1] === "full"));
  });
  return ran ? [] : [`verification.json: ${id} passes without rows, but Verify ran no successful ${CHECK_WORDS[check]} on this draft since the latest gate feedback or snapshot. Run it, or mark ${id} unverified`];
}

export function reportHash(f: Factory, ref: PlayRef): string {
  return sha256(["verification.json", "snapshot.json"].map((file) => readFileSync(join(playDir(f, ref), file), "utf8")));
}

function readClay(f: Factory, play: PlayState, args: string[], what = "verification evidence") {
  const r = clayx(args, { factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify" });
  if (r.exitCode !== 0) throwIfClayUnavailable(r);
  if (r.exitCode !== 0) throw new FactoryError(`Cannot read ${what}: gw clay ${args.join(" ")} (exit ${r.exitCode})`);
  return r.json;
}

/**
 * A trigger's type when `graph get` doesn't name it. The twin names it (`summary.triggers[].triggerType`), but the
 * live `graph get` shape is only confirmed for `id`; `triggers get` returns the trigger's own fields, `triggerType`
 * among them. If that lookup fails, the caller falls back to reading the dataset (the pre-ORCHID-410 behaviour), so
 * an unresolved type never silently drops rows.
 */
export function readTriggerType(f: Factory, play: PlayState, trigger: string): string | undefined {
  const r = clayx(["workflows", "triggers", "get", trigger], { factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify" });
  const type = r.exitCode === 0 ? (r.json as { triggerType?: unknown } | undefined)?.triggerType : undefined;
  return typeof type === "string" ? type : undefined;
}

export function verifyRows(f: Factory, play: PlayState): Map<string, string> {
  const snap = snapshotOf(f, play);
  if (!snap) throw new FactoryError("Verify needs an engine-signed snapshot");
  const graph = readClay(f, play, ["workflows", "graph", "get", snap.workflowId]) as { summary?: { triggers?: { id?: string; triggerType?: string }[] } } | undefined;
  if (!Array.isArray(graph?.summary?.triggers) || !graph.summary.triggers.length) throw new FactoryError("Cannot enumerate the draft's triggers");
  const rows = new Map<string, string>();
  for (const { id: trigger, triggerType: named } of graph.summary.triggers) {
    if (!trigger) throw new FactoryError("Missing trigger id while recording the test dataset");
    const triggerType = named ?? readTriggerType(f, play, trigger);
    // Clay holds no test dataset for a scheduled trigger, a Clay table, a lead form, a Reps sequence or a manual
    // audience, and refuses the whole read for one: skip those and keep reading the triggers that hold samples
    // (ORCHID-410). A type the engine doesn't know is still read, never silently dropped.
    if (triggerType && lacksTestDataset(triggerType)) continue;
    const what = `the test dataset of trigger ${trigger} (${triggerType ?? "type unknown"})`;
    const result = readClay(f, play, ["workflows", "test-data", "list", snap.workflowId, "--trigger", trigger], what) as { data?: { id: string; origin: string }[] } | undefined;
    if (!Array.isArray(result?.data)) throw new FactoryError(`Cannot read ${what}`);
    for (const r of result.data) {
      if (typeof r?.id !== "string" || typeof r.origin !== "string") throw new FactoryError(`Missing test row id or origin for ${trigger}`);
      rows.set(r.id, r.origin);
    }
  }
  return rows;
}

/**
 * Whether only a person's signal events can give this play real rows: the plan listens to a signal, no other declared
 * trigger has real rows of its own, and some assertion isn't a node or code test.
 */
export function needsSignalEvents(f: Factory, play: PlayState): boolean {
  if (play.deliverable !== "workflow") return false;
  const triggers = loadPrereqs(playDir(f, play))?.triggers ?? [];
  if (!triggers.some((t) => t.type === SIGNAL_EVENT_TRIGGER)) return false;
  if (countableTriggers(triggers.filter((t) => t.type !== SIGNAL_EVENT_TRIGGER)).length) return false;
  return readJson(join(playDir(f, play), "contract.json"), Contract).assertions.some((a) => !costCap(a.statement) && !NODE_TEST_TOOL.test(a.tool));
}

/** How the engine's Verify stop for missing signal events starts; `next.ts` reads it. */
export const SIGNAL_EVENTS_STOP = "Verify needs real signal events: ";

/**
 * Why Verify can't start yet (GitHub #196): the dataset holds fewer of a person's signal events than a pass needs.
 * Stopping here spends no agent run and no test credits on verdicts that could only be unverified.
 */
export function missingSignalEvents(f: Factory, play: PlayState, datasetRowIds: readonly string[]): string | null {
  if (!needsSignalEvents(f, play)) return null;
  const supplied = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const have = datasetRowIds.filter((id) => supplied.has(id)).length;
  const need = f.config.minRealRowsPerAssertion;
  if (have >= need) return null;
  const ref = refString(play);
  return `${SIGNAL_EVENTS_STOP}the draft listens to a signal, which has no test rows of its own, and its dataset holds ${have} of the ${need} a pass needs. A person adds them with ${signalEventCommand(ref)}, then gw retry ${ref}`;
}

/** Every run of the workflow on one snapshot, from `runs list --snapshot-id`: live `runs get` names no snapshot, so this is the only proof a cited run tested that draft. */
function runsOnSnapshot(f: Factory, play: PlayState, workflowId: string, snapshotId: string): Set<string> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = readClay(f, play, ["workflows", "runs", "list", workflowId, "--snapshot-id", snapshotId, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]) as
      { data?: { runId?: string; workflowSnapshot?: { id?: string } }[]; cursor?: string } | undefined;
    if (!Array.isArray(page?.data)) throw new FactoryError(`Cannot read the runs on snapshot ${snapshotId}`);
    for (const r of page.data) if (r.runId && r.workflowSnapshot?.id === snapshotId) ids.add(r.runId);
    cursor = page.cursor && page.cursor !== cursor ? page.cursor : undefined;
  } while (cursor);
  return ids;
}

export async function verifyRunEvidence(f: Factory, play: PlayState): Promise<string[]> {
  const v = readJson(join(playDir(f, play), "verification.json"), Verification);
  const snap = snapshotOf(f, play);
  if (!snap || v.snapshotId !== snap.snapshotId) return ["Verify needs the engine-recorded draft snapshot"];
  const feedback = play.gateFeedback;
  const tested = snap;
  const latest = Math.max(Date.parse(feedback?.at ?? tested.takenAt), Date.parse(tested.takenAt));
  const receipts = new Map<string, string>();
  for (const entry of readLedger(f, play.client).calls) {
    if ((entry.stage === "verify" || (entry.stage === "human" && entry.operation === "run")) && entry.play === refString(play) && Date.parse(entry.ts) >= latest) {
      for (const r of entry.testRuns ?? []) receipts.set(r.runId, r.rowId);
    }
  }
  const errors: string[] = [];
  const covered = new Set<string>();
  const real = new Set<string>();
  const byNode = new Map<string, Set<string>>();
  const nodeNames = new Map<string, string>();
  const dataset = new Map(play.attempts.at(-1)?.testDataRows?.map(({ id, origin }) => [id, origin]));
  for (const [id, origin] of verifyRows(f, play)) dataset.set(id, origin);
  const signalRows = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const draft = readClay(f, play, ["workflows", "snapshots", "list", snap.workflowId]) as { data?: { id?: string }[] } | undefined;
  if (draft?.data?.[0]?.id !== snap.snapshotId) return [`The draft changed during Verify (snapshot.json records ${snap.snapshotId}, latest is ${draft?.data?.[0]?.id ?? "unknown"}). Verify never edits the draft: send the change back to Build in your fix list, or retry Verify on the recorded snapshot`];
  const onTested = runsOnSnapshot(f, play, tested.workflowId, tested.snapshotId);
  const cited = new Map<string, string>();
  for (const { runId, rowId } of v.runs) {
    if (receipts.get(runId) === rowId) cited.set(runId, rowId);
    else errors.push(`No matching test run for ${runId} on ${rowId} since the latest gate feedback or snapshot`);
  }
  const pairs = [...cited];
  const results = await clayxReads(pairs.map(([id]) => ["workflows", "runs", "get", id, "--nodes"]), {
    factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify",
  });
  for (const [i, [runId, rowId]] of pairs.entries()) {
    if (results[i]!.exitCode !== 0) {
      throwIfClayUnavailable(results[i]!);
      errors.push(`Could not read cited run ${runId}`);
      continue;
    }
    const result = results[i]!.json as
      { runId?: string; workflow?: { id?: string }; startedAt?: string; status?: string; nodes?: { status?: string; nodeId?: string; nodeName?: string }[] } | undefined;
    const started = Date.parse(result?.startedAt ?? "");
    if (result?.runId !== runId || result.workflow?.id !== snap.workflowId || !onTested.has(runId) || !Number.isFinite(started) || started < latest) {
      errors.push(`${runId} is stale, from another draft, or has no verifiable start time`);
      continue;
    }
    if (!["completed", "failed"].includes(result.status ?? "")) {
      errors.push(`${runId} hasn't finished`);
      continue;
    }
    if (!dataset.has(rowId)) {
      errors.push(`${runId}: ${rowId} was not in this draft's test dataset at the start or end of Verify`);
      continue;
    }
    covered.add(rowId);
    if (!isRealOrigin(dataset.get(rowId)!) && !signalRows.has(rowId)) continue;
    real.add(rowId);
    for (const n of result.nodes ?? []) {
      if (!n.nodeId || !n.nodeName || n.status !== "completed") continue;
      nodeNames.set(n.nodeId, n.nodeName);
      const set = byNode.get(n.nodeId) ?? new Set<string>();
      set.add(rowId);
      byNode.set(n.nodeId, set);
    }
  }
  for (const id of feedback?.rowIds ?? []) if (!covered.has(id)) errors.push(`Gate feedback requires a fresh test run on row ${id}`);
  if (v.realRecordsTested !== real.size) errors.push(`verification.json: realRecordsTested must equal the ${real.size} distinct real rows tested`);
  const contract = readJson(join(playDir(f, play), "contract.json"), Contract);
  // A play no trigger of which can supply real rows proves its node-test, code-test and graph-check assertions by the
  // check itself; every other assertion, and every other play, still needs its real rows.
  const prereqs = loadPrereqs(playDir(f, play));
  const rowless = !!prereqs && rowlessPlay(draftTriggerTypes(snap), prereqs.triggers);
  const calls = rowless ? verifyCalls(f, play, latest) : [];
  const withoutRows = new Set<string>();
  for (const assertion of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === assertion.id);
    if (verdict?.status !== "passed") continue;
    errors.push(...holdoutGoldGaps(clientDir(f, play.client), [assertion]));
    const check = rowless ? rowlessCheck(assertion) : null;
    if (!check) {
      if (!assertion.pathNode || nodeNames.get(verdict.nodeId ?? "") !== assertion.pathNode) errors.push(`${assertion.id}: rows must reach the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`);
      continue;
    }
    withoutRows.add(assertion.id);
    errors.push(...pathNodeErrors(assertion, verdict.nodeId, snap), ...rowlessPassErrors(assertion.id, check, verdict.nodeId ?? "", snap.workflowId, calls));
  }
  errors.push(...passingRowErrors(v.verdicts.filter((x) => !withoutRows.has(x.id)), byNode, f.config.minRealRowsPerAssertion));
  return errors;
}

/** A verdict without rows still names the contract's pathNode, by the signed snapshot's own node names. */
function pathNodeErrors(assertion: Assertion, nodeId: string | undefined, snap: SnapshotRecord): string[] {
  if (assertion.pathNode && snap.draftNodes?.[nodeId ?? ""]?.name === assertion.pathNode) return [];
  return [`${assertion.id}: the verdict's nodeId must be the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`];
}
