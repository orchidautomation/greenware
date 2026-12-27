import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answerOf, clayx, clayxReads, throwIfClayUnavailable } from "../clay/clayx.ts";
import { costCap } from "./credits.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { readJson, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { type LedgerCall, personRowIds, readLedger, signalEventRowIds } from "./ledger.ts";
import { playDir, refString, type PlayRef } from "./play.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { madeEventRows } from "./made-events.ts";
import { Contract, type PlayState, type SnapshotRecord, Verification } from "./schemas.ts";
import { countableTriggers, holdoutGoldGaps, isRealOrigin, passingRowErrors, rowlessPlay } from "./coverage.ts";
import { loadPrereqs } from "./setup.ts";
import { draftTriggerId, type PathTarget, pathTriggers, resolvePathNode } from "./plan-graph.ts";
import { noteHandoffs } from "./play-reps.ts";
import { type RowSource, rowSources, uploadedFiles } from "./row-source.ts";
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

/** A node of `runs get --nodes`. `clayWouldFail` is simulated Clay's own: why real Clay would fail this step, which it completed. */
export interface RunNode { nodeId?: string; nodeName?: string; status?: string; clayWouldFail?: string }

/**
 * The nodes of a run that prove something, and those that only simulated Clay got to: the first step real Clay would fail,
 * and every one listed after it, since a run lists its steps in the order it takes them and a failed step ends it.
 */
export function provenNodes<N extends RunNode>(nodes: readonly N[]): { proven: N[]; unproven: Map<string, string> } {
  const completed = nodes.filter((n) => n.status === "completed");
  const at = nodes.findIndex((n) => n.clayWouldFail !== undefined);
  if (at < 0) return { proven: completed, unproven: new Map() };
  const stop = nodes[at]!;
  const beyond = nodes.slice(at).filter((n) => n.status === "completed" && n.nodeId);
  return {
    proven: completed.filter((n) => nodes.indexOf(n) < at),
    unproven: new Map(beyond.map((n) => [n.nodeId!, `only simulated Clay completed "${stop.nodeName ?? stop.nodeId}"${n === stop ? "" : ", an earlier step"}. ${stop.clayWouldFail}`])),
  };
}

const FIX_STEP = "Report the step for Build to fix, or test a record that holds the value, or mark it unverified";
/** The rows a passed verdict cites that reached its node only past a step real Clay would fail. `reached`: the rows that did reach it. */
export function unprovenRowErrors(id: string, rowIds: readonly string[], nodeIds: readonly string[], reached: ReadonlySet<string>, unproven: ReadonlyMap<string, ReadonlyMap<string, string>>): string[] {
  return [...new Set(rowIds)].flatMap((row) => {
    const why = reached.has(row) ? undefined : nodeIds.map((n) => unproven.get(row)?.get(n)).find((x) => x !== undefined);
    return why ? [`verification.json: ${id} can't pass on row ${row}: ${why}. ${FIX_STEP}`] : [];
  });
}

/**
 * Why a node's latest test on this draft proves nothing: it failed, or real Clay would fail it. `runIds` are newest
 * first, finished or failed, and `read` gives a run's nodes. Only simulated Clay completes a step real Clay would fail,
 * so on live Clay nothing is read.
 */
export function unprovenNodeTest(f: Factory, nodeId: string, runIds: Iterable<string>, read: (runId: string) => readonly RunNode[]): string | undefined {
  if (f.config.clay !== "twin") return undefined;
  for (const runId of runIds) {
    const n = read(runId).find((x) => x.nodeId === nodeId && ["completed", "failed"].includes(x.status ?? ""));
    // Its error can hold a row's own values, so it is named by its run and never repeated.
    if (n?.status === "failed") return `its latest node test on this draft failed (gw clay workflows runs get ${runId} --nodes says why), so an earlier one that passed no longer counts`;
    if (n) return n.clayWouldFail === undefined ? undefined : `only simulated Clay completed its node test. ${n.clayWouldFail}`;
  }
  return undefined;
}
export const nodeTestError = (id: string, why: string) => `verification.json: ${id} can't pass: ${why}. ${FIX_STEP}`;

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

/** The draft's test rows with their inputs. Throws when Clay can't list them: a failed read must never pass for a draft without rows. */
export function datasetRows(f: Factory, play: PlayState): { id: string; origin: string; inputs?: unknown }[] {
  return Array.from(readDataset(f, play).rows, ([id, { origin, inputs }]) => ({ id, origin, inputs }));
}

export function verifyRows(f: Factory, play: PlayState): Map<string, string> {
  return new Map([...readDataset(f, play).rows].map(([id, row]) => [id, row.origin]));
}

interface Dataset {
  /** Each test row's origin and inputs, and the trigger whose dataset holds it. */
  rows: Map<string, { origin: string; trigger: string; source: RowSource; inputs?: unknown }>;
  triggers: Array<{ id: string; nodeId?: string; type: string }>;
}

function readDataset(f: Factory, play: PlayState): Dataset {
  const snap = snapshotOf(f, play);
  if (!snap) throw new FactoryError("Verify needs an engine-signed snapshot");
  const sourceOf = rowSources(f, play, snap.workflowId);
  const graph = readClay(f, play, ["workflows", "graph", "get", snap.workflowId]) as { summary?: { triggers?: { id?: string; nodeId?: string; triggerType?: string }[] } } | undefined;
  if (!Array.isArray(graph?.summary?.triggers) || !graph.summary.triggers.length) throw new FactoryError("Cannot enumerate the draft's triggers");
  const rows: Dataset["rows"] = new Map();
  const triggers: Dataset["triggers"] = [];
  for (const { id: trigger, nodeId, triggerType: named } of graph.summary.triggers) {
    if (!trigger) throw new FactoryError("Missing trigger id while recording the test dataset");
    const triggerType = named ?? readTriggerType(f, play, trigger);
    triggers.push({ id: trigger, ...(nodeId ? { nodeId } : {}), type: triggerType ?? "" });
    // Clay holds no test dataset for a scheduled trigger, a Clay table, a lead form, a Reps sequence or a manual
    // audience, and refuses the whole read for one: skip those and keep reading the triggers that hold samples
    // (ORCHID-410). A type the engine doesn't know is still read, never silently dropped.
    if (triggerType && lacksTestDataset(triggerType)) continue;
    const what = `the test dataset of trigger ${trigger} (${triggerType ?? "type unknown"})`;
    const result = readClay(f, play, ["workflows", "test-data", "list", snap.workflowId, "--trigger", trigger], what) as { data?: { id: string; origin: string; inputs?: unknown }[] } | undefined;
    if (!Array.isArray(result?.data)) throw new FactoryError(`Cannot read ${what}`);
    for (const r of result.data) {
      if (typeof r?.id !== "string" || typeof r.origin !== "string") throw new FactoryError(`Missing test row id or origin for ${trigger}`);
      // A row an agent typed counts as typed, whatever it said of itself.
      const source = sourceOf(r);
      rows.set(r.id, { origin: isRealOrigin(r.origin) && source === "typed" ? "manual" : r.origin, trigger, source, inputs: r.inputs });
    }
  }
  return { rows, triggers };
}

/**
 * Whether only signal events can give this play rows a pass can rest on, so the engine makes them (made-events.ts): the plan listens to a signal, no other declared
 * trigger has real rows of its own, and some assertion isn't a node or code test.
 */
export function needsSignalEvents(f: Factory, play: PlayState): boolean {
  if (play.deliverable !== "workflow") return false;
  const triggers = loadPrereqs(playDir(f, play))?.triggers ?? [];
  if (!triggers.some((t) => t.type === SIGNAL_EVENT_TRIGGER)) return false;
  if (countableTriggers(triggers.filter((t) => t.type !== SIGNAL_EVENT_TRIGGER)).length) return false;
  return readJson(join(playDir(f, play), "contract.json"), Contract).assertions.some((a) => !costCap(a.statement) && !NODE_TEST_TOOL.test(a.tool));
}

/** The nodes of one run. Throws when Clay doesn't show them: a run that can't be read must never pass for one that reached nothing. */
export function runNodes(f: Factory, play: PlayState, runId: string): RunNode[] {
  const nodes = (readClay(f, play, ["workflows", "runs", "get", runId, "--nodes"], `run ${runId}`) as { nodes?: RunNode[] } | undefined)?.nodes;
  if (!Array.isArray(nodes)) throw new FactoryError(`Cannot read the steps of run ${runId}`);
  return nodes;
}

/** Every page of a Clay list. A cursor seen before ends it, also one that comes back after others (a, b, a, b). */
export function* everyPage<P extends { cursor?: string }>(read: (cursor: string[]) => P): Generator<P> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = read(cursor ? ["--cursor", cursor] : []);
    yield page;
    cursor = page.cursor && !seen.has(page.cursor) ? page.cursor : undefined;
    if (cursor) seen.add(cursor);
  } while (cursor);
}

/**
 * Every run of the workflow on one snapshot, however it ended, newest first, from `runs list --snapshot-id`: live
 * `runs get` names no snapshot, so this is the only proof a cited run tested that draft.
 */
export function runsOnSnapshot(f: Factory, play: PlayState, workflowId: string, snapshotId: string): Set<string> {
  const ids = new Set<string>();
  const pages = everyPage((cursor) => {
    const page = readClay(f, play, ["workflows", "runs", "list", workflowId, "--snapshot-id", snapshotId, "--limit", "100", ...cursor]) as
      { data?: { runId?: string; workflowSnapshot?: { id?: string } }[]; cursor?: string } | undefined;
    if (!Array.isArray(page?.data)) throw new FactoryError(`Cannot read the runs on snapshot ${snapshotId}`);
    return { data: page.data, cursor: page.cursor };
  });
  for (const { data } of pages) for (const r of data) if (r.runId && r.workflowSnapshot?.id === snapshotId) ids.add(r.runId);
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
  /** For each row, the nodes it reached only past a step real Clay would fail, and why. */
  const unproven = new Map<string, Map<string, string>>();
  /** Rows by the trigger they entered through, the events Greenware made included: a finished run on a trigger's row started at that trigger. */
  const byTrigger = new Map<string, Set<string>>();
  const nodeNames = new Map(Object.entries(snap.draftNodes ?? {}).filter(([id]) => !id.startsWith("(")).map(([id, n]) => [id, n.name]));
  const dataset = new Map(play.attempts.at(-1)?.testDataRows?.map(({ id, origin }) => [id, origin]));
  const held = readDataset(f, play);
  for (const [id, { origin }] of held.rows) dataset.set(id, origin);
  const signalRows = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const made = madeEventRows(f, play);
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
      { runId?: string; workflow?: { id?: string }; startedAt?: string; status?: string; nodes?: RunNode[] } | undefined;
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
    const isReal = isRealOrigin(dataset.get(rowId)!) || signalRows.has(rowId);
    // An event Greenware made can support a verdict, but it is never one of the real records tested.
    if (!isReal && !made.has(rowId)) continue;
    if (isReal) real.add(rowId);
    const entered = held.rows.get(rowId)?.trigger;
    if (entered) byTrigger.set(entered, (byTrigger.get(entered) ?? new Set<string>()).add(rowId));
    for (const n of result.nodes ?? []) if (n.nodeId && n.nodeName && n.status === "completed") nodeNames.set(n.nodeId, n.nodeName);
    const { proven, unproven: beyond } = provenNodes(result.nodes ?? []);
    if (beyond.size) unproven.set(rowId, beyond);
    for (const n of proven) {
      if (!n.nodeId || !n.nodeName) continue;
      const set = byNode.get(n.nodeId) ?? new Set<string>();
      set.add(rowId);
      byNode.set(n.nodeId, set);
    }
  }
  for (const id of feedback?.rowIds ?? []) if (!covered.has(id)) errors.push(`Gate feedback requires a fresh test run on row ${id}`);
  const contract = readJson(join(playDir(f, play), "contract.json"), Contract);
  // A play no trigger of which can supply real rows proves its node-test, code-test and graph-check assertions by the
  // check itself; every other assertion, and every other play, still needs its real rows.
  const prereqs = loadPrereqs(playDir(f, play));
  const rowless = !!prereqs && rowlessPlay(draftTriggerTypes(snap), prereqs.triggers);
  const calls = verifyCalls(f, play, latest);
  const minRows = f.config.minRealRowsPerAssertion;
  const scope = {
    // A run's steps include its trigger, under whatever name the canvas gives it: that is the trigger, not another node.
    nodes: [...nodeNames].filter(([id]) => !held.triggers.some((t) => t.nodeId === id || t.id === id)).map(([id, name]) => ({ name, type: snap.draftNodes?.[id]?.nodeType ?? null })),
    ...pathTriggers(playDir(f, play), prereqs?.triggers ?? []),
  };
  const recordedTriggers = new Map(Object.entries(snap.planTriggers ?? {}).map(([id, name]) => [name, id]));
  for (const assertion of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === assertion.id);
    if (verdict?.status !== "passed") continue;
    errors.push(...holdoutGoldGaps(clientDir(f, play.client), [assertion]));
    const target: PathTarget = assertion.pathNode ? resolvePathNode(assertion.pathNode, scope) : { kind: "none" };
    // Clay's node ids for the path: every node it names must be reached, or the trigger itself.
    const pathIds = target.kind === "nodes" ? target.names.map((name) => [...nodeNames].filter(([, n]) => n === name).map(([id]) => id)) : [];
    const triggerId = target.kind === "trigger" ? draftTriggerId(target.trigger, held.triggers, recordedTriggers) : null;
    const triggerNode = held.triggers.find((t) => t.id === triggerId)?.nodeId;
    const onPath = triggerId ? [undefined, triggerId, triggerNode].includes(verdict.nodeId) : pathIds.flat().includes(verdict.nodeId ?? "");
    const byRows = (): string[] => {
      const nodeId = verdict.nodeId ?? triggerId ?? "";
      const reached = triggerId ? (byTrigger.get(triggerId) ?? new Set<string>()) : rowsThroughAll(nodeId, pathIds, byNode);
      return [
        ...(onPath ? [] : [`${assertion.id}: rows must reach the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`]),
        ...(triggerId ? [] : unprovenRowErrors(assertion.id, verdict.rowIds ?? [], [nodeId, ...pathIds.flat()], reached, unproven)),
        ...passingRowErrors([{ ...verdict, nodeId }], new Map([[nodeId, reached]]), minRows),
      ];
    };
    const check = rowlessCheck(assertion);
    // A deterministic graph read is proven by the graph in any play (ORCHID-733); a node or code test only in a play no
    // trigger of which can supply real rows (ORCHID-604).
    if (!check || (!rowless && check !== "graph")) {
      errors.push(...byRows());
      continue;
    }
    const badTest = check === "node-test" ? unprovenNodeTest(f, verdict.nodeId ?? "", onTested, (id) => runNodes(f, play, id)) : undefined;
    const graphErrors = [
      ...(badTest ? [nodeTestError(assertion.id, badTest)] : []),
      ...(onPath ? [] : [`${assertion.id}: the verdict's nodeId must be the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`]),
      ...rowlessPassErrors(assertion.id, check, verdict.nodeId ?? "", snap.workflowId, calls),
    ];
    if (!graphErrors.length) continue;
    // Where the play has real rows, the rows a verdict cites still prove it when the graph read is missing.
    const rowErrors = rowless ? [] : byRows();
    if (rowless || rowErrors.length) errors.push(...new Set([...graphErrors, ...rowErrors]));
  }
  if (!errors.length) {
    const theirs = personRowIds(f, play.client, refString(play), f.config.clay);
    recordRealRows(playDir(f, play), real.size, toldRows(f, play, [...real].flatMap((id) => { const row = held.rows.get(id); return row && !theirs.has(id) ? [row] : []; })));
  }
  if (!errors.length && snap.repsHash) {
    const graph = readClay(f, play, ["workflows", "graph", "get", snap.workflowId, "--mode", "full"], "the draft's handoff steps");
    await noteHandoffs(f, play, snap.snapshotId, graph, new Map(pairs.flatMap(([run, row]) => (real.has(row) ? [[row, run] as const] : []))), byNode, (args) => answerOf(clayx(args, { factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify" })));
  }
  return errors;
}

/** The real rows that completed every node of a path: a row that stopped at the first of two nodes didn't take it. */
function rowsThroughAll(nodeId: string, path: readonly string[][], byNode: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const rows = [...(byNode.get(nodeId) ?? [])];
  return new Set(rows.filter((row) => path.every((ids) => ids.some((id) => byNode.get(id)?.has(row)))));
}

const REAL_ROWS_HEADING = "## Real records tested";

type ToldRows = Pick<Verification, "csvRows" | "ownRows" | "runRows" | "suppliersRead">;

/** What Gate B has to say of the counted rows that aren't plainly the client's own records: whose file they came from, or that they were copied from a run. */
export function toldRows(f: Factory, play: PlayRef, rows: readonly { source: RowSource; trigger: string }[]): ToldRows {
  const from = (source: RowSource) => rows.filter((r) => r.source === source);
  const csv = from("csv");
  return {
    suppliersRead: true,
    ...(csv.length ? { csvRows: { rows: csv.length, files: [...new Set(csv.map((r) => r.trigger))].flatMap((t) => uploadedFiles(f, play.client, t)) } } : {}),
    ...(from("person").length ? { ownRows: from("person").length } : {}),
    ...(from("run").length ? { runRows: from("run").length } : {}),
  };
}

/**
 * Write the engine's own count of distinct real rows over Verify's (ORCHID-733): the engine reads the runs, so a wrong or
 * missing `realRecordsTested` is never a reason to fail, and Gate B must show the counted number. verification.md
 * gets a line saying so, since its prose may still give the other one.
 */
export function recordRealRows(dir: string, counted: number, told: ToldRows = {}): void {
  const file = join(dir, "verification.json");
  const report = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  // Where the rows came from is the engine's to say too, never Verify's.
  const { csvRows, ownRows, runRows, suppliersRead, ...rest } = report;
  const right = report.realRecordsTested === counted;
  const next = { ...rest, realRecordsTested: counted, ...told };
  if (canonical(report) !== canonical(next)) writeJson(file, next);
  if (right) return;
  const said = typeof report.realRecordsTested === "number" ? `verification.json said ${report.realRecordsTested}` : "verification.json gave no number";
  const prose = join(dir, "verification.md");
  if (!existsSync(prose)) return;
  const note = `Greenware counted ${counted} distinct real record${counted === 1 ? "" : "s"} in the cited runs (${said}).`;
  const lines = readFileSync(prose, "utf8").split("\n").filter((l) => !/^Greenware counted \d+ distinct real records? /.test(l));
  const at = lines.findIndex((l) => l.trim() === REAL_ROWS_HEADING);
  if (at < 0) return;
  lines.splice(at + 1, 0, note);
  writeAtomic(prose, lines.join("\n"));
}
