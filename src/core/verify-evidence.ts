import { existsSync, readFileSync } from "node:fs";
import { failedSince } from "./failed-checks.ts";
import { join } from "node:path";
import { clayx, clayxReads, throwIfClayUnavailable } from "../clay/clayx.ts";
import { costCap } from "./credits.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { readFile, readJson, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { type LedgerCall, personRowIds, readLedger, signalEventRowIds } from "./ledger.ts";
import { playDir, refString, type PlayRef } from "./play.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { madeEventRows } from "./made-events.ts";
import { Contract, type PlayState, type SnapshotRecord, Verification } from "./schemas.ts";
import { countableTriggers, holdoutGoldGaps, isRealOrigin, passingRowErrors, rowlessPlay } from "./coverage.ts";
import { SETTINGS_NODE } from "./open-settings.ts";
import { loadPrereqs } from "./setup.ts";
import { draftTriggerId, type PathTarget, pathTriggers, resolvePathNode } from "./plan-graph.ts";
import { ListTests } from "./list-tests.ts";
import { noteHandoffs, saysWrongRep } from "./play-reps.ts";
import { type RowSource, rowSources, uploadedFiles } from "./row-source.ts";
import { snapshotOf, snapshotRecord } from "./snapshot.ts";
import { inSource } from "./test-sample.ts";
import { oneLine } from "./reasons.ts";
import { kindSaved } from "./error-kind.ts";
import { checkExpectedStops } from "./expected-stops.ts";
import { lacksTestDataset, NODE_TEST_TOOL, type RowlessCheck, rowlessCheck, stepTestRefusal } from "./trigger-plan.ts";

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

/**
 * For Verify's prompt: what can confirm each assertion of this contract, by the rules its report is checked against, so a
 * check the graph settles is never left waiting for a record (ORCHID-782). Empty when the records can't be read yet.
 */
export function confirmGuide(f: Factory, play: PlayState): string {
  const dir = playDir(f, play);
  const snap = snapshotOf(f, play);
  if (!snap || !existsSync(join(dir, "contract.json"))) return "";
  const { assertions } = readJson(join(dir, "contract.json"), Contract);
  const declared = play.deliverable === "workflow" ? loadPrereqs(dir)?.triggers : [];
  const rowless = !!declared && rowlessPlay(draftTriggerTypes(snap), declared);
  const steps = Object.entries(snap.draftNodes ?? {}).filter(([id]) => !id.startsWith("("));
  const scope = { nodes: steps.map(([, n]) => ({ name: n.name, type: n.nodeType ?? null })), ...pathTriggers(dir, declared ?? []) };
  const lines = assertions.filter((a) => !costCap(a.statement)).map((a) => {
    const target: PathTarget = a.pathNode ? resolvePathNode(a.pathNode, scope) : { kind: "none" };
    const types = target.kind === "nodes" ? target.names.map((name) => steps.find(([, n]) => n.name === name)?.[1].nodeType) : [];
    const check = rowlessCheck(a);
    const rows = `${f.config.minRealRowsPerAssertion} real rows that finish ${a.pathNode ? `"${a.pathNode}"` : "its pathNode"}`;
    if (check === "graph") return `- ${a.id}: the graph. Read it in full; no row is needed.`;
    const refusal = check ? (rowless ? null : stepTestRefusal(a, types)) : "";
    if (check && !refusal) return `- ${a.id}: a test of the step alone (\`${check === "code-test" ? "workflows code test" : "workflows nodes test"}\`), which is \`step_tested\`${rowless ? "" : `; or ${rows}, which is \`passed\``}.`;
    return `- ${a.id}: ${rows}.${refusal ? ` A step test can't confirm it: ${refusal}.` : ""}`;
  });
  return lines.length ? `\n\n## How each check can be confirmed\n\n${lines.join("\n")}\n` : "";
}

/** A node of `runs get --nodes`. `clayWouldFail` is simulated Clay's own: why real Clay would fail this step, which it completed. So is `unprovenSave`: why a save that completed proves nothing. */
export interface RunNode { nodeId?: string; nodeName?: string; status?: string; clayWouldFail?: string; unprovenSave?: string; errors?: unknown }

/**
 * The nodes of a run that prove something, and those that only simulated Clay got to: the first step real Clay would fail,
 * and every one listed after it, since a run lists its steps in the order it takes them and a failed step ends it. A
 * save that changed nothing, or that Clay's help leaves open, proves nothing either; the steps after it ran all the same.
 */
export function provenNodes<N extends RunNode>(nodes: readonly N[]): { proven: N[]; unproven: Map<string, string> } {
  const all = nodes.filter((n) => n.status === "completed");
  const completed = all.filter((n) => n.unprovenSave === undefined);
  const empty = all.flatMap((n) => (n.unprovenSave !== undefined && n.nodeId ? [[n.nodeId, `"${n.nodeName ?? n.nodeId}" completed, but ${n.unprovenSave}`] as const] : []));
  const at = nodes.findIndex((n) => n.clayWouldFail !== undefined);
  if (at < 0) return { proven: completed, unproven: new Map(empty) };
  const stop = nodes[at]!;
  const beyond = nodes.slice(at).filter((n) => n.status === "completed" && n.nodeId);
  return {
    proven: completed.filter((n) => nodes.indexOf(n) < at),
    unproven: new Map([...empty, ...beyond.map((n) => [n.nodeId!, `only simulated Clay completed "${stop.nodeName ?? stop.nodeId}"${n === stop ? "" : ", an earlier step"}. ${stop.clayWouldFail}`] as const)]),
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
 * so on live Clay nothing is read, unless Verify declared a stop: then a test in which the step works must be there too.
 * `meant`: the runs in which this step stopped as declared (expected-stops.ts), which say nothing against it.
 */
export function unprovenNodeTest(f: Factory, nodeId: string, runIds: Iterable<string>, read: (runId: string) => readonly RunNode[], meant: ReadonlySet<string> = new Set()): string | undefined {
  if (f.config.clay !== "twin" && !meant.size) return undefined;
  for (const runId of runIds) {
    if (meant.has(runId)) continue;
    const n = read(runId).find((x) => x.nodeId === nodeId && ["completed", "failed"].includes(x.status ?? ""));
    // Its error can hold a row's own values, so it is named by its run and never repeated.
    if (n?.status === "failed") return `its latest node test on this draft failed (gw clay workflows runs get ${runId} --nodes says why), so an earlier one that passed no longer counts`;
    if (n) return n.clayWouldFail !== undefined ? `only simulated Clay completed its node test. ${n.clayWouldFail}` : n.unprovenSave !== undefined ? `its latest node test on this draft completed, but ${n.unprovenSave}` : undefined;
  }
  if (meant.size) return "the only tests of it on this draft are ones it was meant to stop in, and no test shows it working";
  return undefined;
}
export const nodeTestError = (id: string, why: string) => `verification.json: ${id} can't pass: ${why}. ${FIX_STEP}`;

export function reportHash(f: Factory, ref: PlayRef): string {
  return sha256(["verification.json", "snapshot.json"].map((file) => readFile(join(playDir(f, ref), file))));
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

/** The rows that are the source's own, neither typed by an agent nor a person's; null when Clay doesn't show them. */
export function sourceRowIds(f: Factory, play: PlayState): Set<string> | null {
  try {
    return new Set([...readDataset(f, play).rows].flatMap(([id, row]) => (row.source === "typed" || row.source === "person" ? [] : [id])));
  } catch {
    return null;
  }
}

/** Who supplied each test row, for the lines Greenware writes on what the evidence was. */
export function verifySources(f: Factory, play: PlayState): Map<string, RowSource> {
  const theirs = personRowIds(f, play.client, refString(play), f.config.clay);
  return new Map([...readDataset(f, play).rows].map(([id, row]) => [id, row.source !== "typed" && theirs.has(id) ? "person" : row.source]));
}

/** Verify's stop when snapshot.json can't be used; next.ts names the way on. */
export const NO_SNAPSHOT = "Verify needs an engine-signed snapshot";

interface Dataset {
  /** Each test row's origin and inputs, and the trigger whose dataset holds it. */
  rows: Map<string, { origin: string; trigger: string; source: RowSource; inputs?: unknown; record?: number }>;
  triggers: Array<{ id: string; nodeId?: string; type: string }>;
}

function readDataset(f: Factory, play: PlayState): Dataset {
  const snap = snapshotOf(f, play);
  if (!snap) throw new FactoryError(NO_SNAPSHOT);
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
    const result = readClay(f, play, ["workflows", "test-data", "list", snap.workflowId, "--trigger", trigger], what) as { data?: { id: string; origin: string; inputs?: unknown; record?: { id?: unknown } }[] } | undefined;
    if (!Array.isArray(result?.data)) throw new FactoryError(`Cannot read ${what}`);
    for (const r of result.data) {
      if (typeof r?.id !== "string" || typeof r.origin !== "string") throw new FactoryError(`Missing test row id or origin for ${trigger}`);
      // A row an agent typed counts as typed, whatever it said of itself.
      const source = sourceOf(r);
      rows.set(r.id, { origin: isRealOrigin(r.origin) && source === "typed" ? "manual" : r.origin, trigger, source, inputs: r.inputs, ...(typeof r.record?.id === "number" ? { record: r.record.id } : {}) });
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
  return readJson(join(playDir(f, play), "contract.json"), Contract).assertions.some((a) => !costCap(a.statement) && !NODE_TEST_TOOL.test(a.tool ?? ""));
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

export interface RunRead { runId?: string; workflow?: { id?: string }; startedAt?: string; status?: string; error?: unknown; nodes?: RunNode[] }

/** The step a run failed at; `nodeId` is missing when Clay named none. `first`: it failed before any step after the trigger finished, so its row tested nothing. */
export interface Stop { step: string; nodeId?: string; errorKind?: string; runId?: string; first: boolean }

const errorText = (e: unknown): string | undefined => {
  const one = Array.isArray(e) ? e[0] : e;
  const said = typeof one === "string" ? one : (one as { message?: unknown } | null | undefined)?.message;
  return typeof said === "string" && oneLine(said) ? said : undefined;
};

/** `setup`: the steps that finishing says nothing of a record, its trigger and the ones that only hand on fixed values. */
export function stopOf(run: RunRead, setup: ReadonlySet<string>): Stop | null {
  if (run.status !== "failed") return null;
  const steps = (run.nodes ?? []).filter((n) => !setup.has(n.nodeId ?? ""));
  const failed = steps.find((n) => n.status === "failed");
  const error = errorText(failed?.errors) ?? errorText(run.error);
  // Only its kind and the run go on from here: the text can hold the record's own values, and clayx has kept it (private-errors.ts).
  const errorKind = error && kindSaved(error);
  return { step: oneLine(failed?.nodeName ?? ""), ...(failed?.nodeId ? { nodeId: failed.nodeId } : {}), first: !steps.some((n) => n.status === "completed"), ...(errorKind ? { errorKind } : {}), ...(run.runId ? { runId: run.runId } : {}) };
}

/** Who supplied a test row, as far as a pass resting on it goes: only `real` ones confirm a check on real records. */
export type Supply = "real" | "file" | "copied" | "other";

/** What a pass on these rows rests on: real records when enough of them got there, else the least anybody can vouch for. */
export function restsOn(supplies: readonly Supply[], minRows: number): "records" | "file" | "copied" | "made_events" {
  if (supplies.filter((s) => s === "real").length >= minRows) return "records";
  return supplies.includes("file") ? "file" : supplies.includes("copied") ? "copied" : "made_events";
}

/** How one run of a row ended. `at` is missing when nobody can say when it ran. */
export interface RowEnd {
  rowId: string;
  supply: Supply;
  stop: Stop | null;
  at?: number;
  /** Of a run that finished, by step id. Finishing says nothing of a step the run skipped, or that failed in it. `done` is empty when real Clay would have failed the run. */
  finished?: { done: ReadonlySet<string>; failed: ReadonlySet<string>; reached: ReadonlySet<string>; listed: boolean };
}

/** `sent`: when Greenware's ledger has the call that started the run, for a run whose own start Clay doesn't give. */
export function endOf(run: RunRead, setup: ReadonlySet<string>, sent?: number): Pick<RowEnd, "stop" | "at" | "finished"> {
  const started = Date.parse(run.startedAt ?? "");
  const at = Number.isFinite(started) ? started : sent;
  const nodes = run.nodes ?? [];
  const ids = (status: string) => new Set(nodes.flatMap((n) => (n.nodeId && n.status === status ? [n.nodeId] : [])));
  const [completed, failed] = [ids("completed"), ids("failed")];
  const done = nodes.some((n) => n.clayWouldFail !== undefined) ? [] : [...completed].filter((id) => !failed.has(id));
  return {
    stop: stopOf(run, setup),
    ...(at === undefined ? {} : { at }),
    ...(run.status === "completed" ? { finished: { done: new Set(done), failed, reached: new Set([...completed, ...failed]), listed: nodes.length > 0 } } : {}),
  };
}

/** What became of one row's failures. Null when it never failed. */
function failureOf(runs: readonly RowEnd[]): (Stop & { onlyFirst: boolean; passedLater: boolean; notReached: boolean }) | null {
  const stops = runs.flatMap((r) => (r.stop ? [r.stop] : []));
  if (!stops.length) return null;
  const failedAgain = (r: RowEnd) => stops.some((s) => s.nodeId !== undefined && r.finished?.failed.has(s.nodeId));
  // A failure nobody can date is never taken as made good.
  const last = Math.max(...runs.filter((r) => r.stop || failedAgain(r)).map((r) => r.at ?? Infinity));
  const later = runs.flatMap((r) => (r.finished && r.at !== undefined && r.at > last ? [r.finished] : []));
  const open = stops.filter((s) => s.nodeId === undefined || !later.some((r) => r.done.has(s.nodeId!)));
  const among = open.length ? open : stops;
  const stop = among.find((s) => !s.first) ?? among[0]!;
  return {
    ...stop,
    onlyFirst: stops.every((s) => s.first),
    passedLater: !open.length,
    notReached: open.length > 0 && stop.nodeId !== undefined && later.length > 0 && later.every((r) => r.listed && !r.reached.has(stop.nodeId!)),
  };
}

/**
 * Where the most rows failed, over every run read. A row that failed once is counted, whatever a later run of it did. It
 * counts as passed later only when every step it failed at completed in a run that finished after its last failure. A step
 * with a row that hasn't passed since comes before one every row got past. Real records come first; `tested` is how many
 * rows from Clay got a step done.
 */
export function whereStopped(ends: readonly RowEnd[], tested: number): Verification["stopped"] {
  const rows = new Map<string, RowEnd[]>();
  for (const end of ends) rows.set(end.rowId, [...(rows.get(end.rowId) ?? []), end]);
  const all = [...rows.values()].map((runs) => ({ supply: runs.at(-1)!.supply, failure: failureOf(runs) }));
  const group = (of: typeof all) => ({ of, failed: of.flatMap((x) => (x.failure ? [x.failure] : [])) });
  type Failed = ReturnType<typeof group>["failed"];
  const later = (failed: Failed) => failed.filter((x) => x.passedLater).length;
  const real = group(all.filter((x) => x.supply === "real"));
  const listed = group(all.filter((x) => x.supply !== "other"));
  const first = tested === 0 && listed.of.length > 0 && listed.failed.length === listed.of.length && listed.failed.every((s) => s.onlyFirst && !s.passedLater);
  const main = first ? listed : real.failed.length ? real : group(all.filter((x) => x.supply !== "real"));
  if (!main.failed.length) return undefined;
  // By id, because two steps can share a name.
  const at = (x: Stop) => main.failed.filter((s) => s.nodeId === x.nodeId && s.step === x.step);
  const open = (x: Stop) => at(x).length - later(at(x));
  const [worst] = [...main.failed].sort((x, y) => Number(!open(x)) - Number(!open(y)) || Number(!x.step) - Number(!y.step) || open(y) - open(x) || at(y).length - at(x).length);
  const here = at(worst!);
  /** The run that is named for all of them: one that says what went wrong, and of a row that hasn't passed since. */
  const named = here.find((s) => s.errorKind && !s.passedLater) ?? here.find((s) => s.errorKind) ?? here.find((s) => !s.passedLater) ?? here[0]!;
  const others = group(all.filter((x) => !main.of.includes(x)));
  const passed = { here: later(here), all: later(main.failed), others: later(others.failed) };
  const notReached = here.filter((x) => x.notReached).length;
  return {
    step: worst!.step, rows: here.length, of: main.of.length, first, ...(named.errorKind ? { errorKind: named.errorKind } : {}), ...(named.runId ? { runId: named.runId } : {}),
    ...(main.failed.length > here.length ? { failed: main.failed.length } : {}),
    ...(passed.here ? { passedLater: passed.here } : {}),
    ...(notReached ? { notReached } : {}),
    ...(passed.all > passed.here ? { morePassedLater: passed.all - passed.here } : {}),
    ...(main.of.every((x) => x.supply === "real") ? { ...(others.failed.length ? { others: { rows: others.failed.length, of: others.of.length, ...(passed.others ? { passedLater: passed.others } : {}) } } : {}) } : { kind: "other" as const }),
  };
}

/** Every `simulatorAssumption` in a step's output, however deep (a Repeat keeps one for each item). */
function assumptionsIn(value: unknown, found: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const x of value) assumptionsIn(x, found);
  else if (value && typeof value === "object") {
    for (const [key, x] of Object.entries(value)) {
      if (key === "simulatorAssumption" && typeof x === "string" && x.trim()) found.add(x.replace(/\s+/g, " ").trim());
      else assumptionsIn(x, found);
    }
  }
  return found;
}

/** The steps a path rests on: its own and everything wired before them. Every step when the snapshot doesn't record the wiring. */
function upstreamOf(ids: readonly string[], nodes: NonNullable<SnapshotRecord["draftNodes"]>): Set<string> {
  const steps = Object.entries(nodes).filter(([id]) => !id.startsWith("("));
  if (steps.some(([, n]) => !n.from)) return new Set(steps.map(([id]) => id));
  const seen = new Set<string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(nodes[id]?.from ?? []));
  }
  return seen;
}

/** What a verdict earned: the engine's own word for it, whatever Verify called it. */
export interface Earned {
  status: "passed" | "step_tested";
  confirmedBy?: Verification["verdicts"][number]["confirmedBy"];
  onRecords?: true;
  assumptions?: string[];
  unread?: string;
}

/**
 * What simulated Clay assumed in the steps that led each row-proven verdict to its path (ORCHID-782), and `unread` when a
 * run's steps can't be read, so nobody can say. Clay itself assumes nothing, so a live play has neither.
 */
export function assumptionReader(f: Factory, play: PlayState, workflowId: string, nodes: NonNullable<SnapshotRecord["draftNodes"]>): (runIds: readonly string[], pathIds: readonly string[]) => Pick<Earned, "assumptions" | "unread"> {
  const read = new Map<string, { nodeId?: string; status?: string; stepOutputs?: unknown }[] | null>();
  return (runIds, pathIds) => {
    if (f.config.clay !== "twin" || !pathIds.length) return {};
    const on = upstreamOf(pathIds, nodes);
    const found = new Set<string>();
    let unread: string | undefined;
    for (const id of runIds) {
      if (!read.has(id)) {
        const r = clayx(["workflows", "runs", "steps", workflowId, id], { factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify" });
        if (r.exitCode !== 0) throwIfClayUnavailable(r);
        const data = r.exitCode === 0 ? (r.json as { data?: { nodeId?: string; status?: string; stepOutputs?: unknown }[] } | undefined)?.data : undefined;
        read.set(id, Array.isArray(data) && data.length ? data : null);
      }
      const steps = read.get(id);
      if (!steps) unread ??= `Greenware couldn't read the steps of run ${id}, so it can't say what simulated Clay assumed in them`;
      for (const s of steps ?? []) if (s.status === "completed" && on.has(s.nodeId ?? "")) assumptionsIn(s.stepOutputs, found);
    }
    return { ...(found.size ? { assumptions: [...found] } : {}), ...(unread ? { unread } : {}) };
  };
}

/** One test run Greenware's ledger names. `receipt`: Verify or a person started it on a row the ledger names, so a verdict may cite it. */
export interface TestRun { runId: string; rowId: string; at: number; receipt: boolean }

/**
 * Every test run this play started on the Clay it is on now, once each, whichever stage started it and whichever draft it
 * ran on. A play rehearsed on simulated Clay keeps that workflow, and a run there is none of its live draft's. `unnamed` is how
 * many may have started since `since` in a call whose answer never named them.
 */
export function testRunsOf(f: Factory, play: PlayState, since: number): { runs: TestRun[]; unnamed: number } {
  const runs = new Map<string, TestRun>();
  let unnamed = 0;
  const { calls, interrupted } = readLedger(f, play.client);
  const ours = (e: { play: string | null; mode: string }) => e.play === refString(play) && e.mode === f.config.clay;
  const rowsOf = (args: string[]) => (args.find((a) => a.startsWith("--rows="))?.slice(7) ?? (args.includes("--rows") ? args[args.indexOf("--rows") + 1] : undefined))?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
  const tests = (args: string[]) => ["test-data run", "runs test"].includes(args.slice(1, 3).join(" ")) && args[0] === "workflows";
  for (const e of calls.filter(ours)) {
    const at = Date.parse(e.ts);
    const receipt = e.stage === "verify" || (e.stage === "human" && e.operation === "run");
    for (const r of e.testRuns ?? []) runs.set(r.runId, { runId: r.runId, rowId: r.rowId, at, receipt });
    if (!tests(e.args) && !e.held) continue;
    const rows = rowsOf(e.args);
    // A run with no row named still has to be read: how it ended is said at Gate B, and it can carry no verdict.
    for (const id of e.started ?? []) if (!runs.has(id)) runs.set(id, { runId: id, rowId: rows.length === 1 && e.started!.length === 1 ? rows[0]! : `run:${id}`, at, receipt: false });
    if (e.started === null && at >= since) unnamed += rows.length || 1;
  }
  for (const e of interrupted.filter(ours)) if (tests(e.args) && Date.parse(e.ts) >= since) unnamed += rowsOf(e.args).length || 1;
  return { runs: [...runs.values()], unnamed };
}

export async function verifyRunEvidence(f: Factory, play: PlayState): Promise<string[]> {
  const v = readJson(join(playDir(f, play), "verification.json"), Verification);
  const snap = snapshotOf(f, play);
  if (!snap || v.snapshotId !== snap.snapshotId) return ["Verify needs the engine-recorded draft snapshot"];
  const feedback = play.gateFeedback;
  const tested = snap;
  // `gw test-more` goes on with the same draft: the runs behind what it has proven still count.
  const cutoff = feedback?.goesOn ? feedback.goesOn.since : feedback?.at;
  const latest = Math.max(Date.parse(cutoff ?? tested.takenAt), Date.parse(tested.takenAt));
  const receipts = new Map<string, string>();
  /** Every test run this play ever started, whenever that was: the ones on this draft are read below, cited or not. */
  const started = testRunsOf(f, play, Date.parse(tested.takenAt));
  for (const r of started.runs) if (r.receipt && r.at >= latest) receipts.set(r.runId, r.rowId);
  const errors: string[] = [];
  const covered = new Set<string>();
  const real = new Set<string>();
  /** Rows of a file, or copied from a run, that got a step done: they can carry a pass, but nobody can show they are the client's own. */
  const unshown = new Set<string>();
  const byNode = new Map<string, Set<string>>();
  /** The nodes each cited run got through, for what a run shows by itself. */
  const byRun = new Map<string, ReadonlySet<string>>();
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
  const theirs = personRowIds(f, play.client, refString(play), f.config.clay);
  const supplyOf = (rowId: string): Supply => {
    if (signalRows.has(rowId)) return "real";
    const origin = dataset.get(rowId) ?? "";
    if (!isRealOrigin(origin)) return "other";
    // A person who knows the rows of a file, or of a run, adds them with `gw test-data add`, and is on record for them.
    if (theirs.has(rowId)) return "real";
    const source = held.rows.get(rowId)?.source ?? origin;
    return source === "csv" ? "file" : source === "run" ? "copied" : "real";
  };
  const draft = readClay(f, play, ["workflows", "snapshots", "list", snap.workflowId]) as { data?: { id?: string }[] } | undefined;
  if (draft?.data?.[0]?.id !== snap.snapshotId) return [`The draft changed during Verify (snapshot.json records ${snap.snapshotId}, latest is ${draft?.data?.[0]?.id ?? "unknown"}). Verify never edits the draft: send the change back to Build in your fix list, or retry Verify on the recorded snapshot`];
  const onTested = runsOnSnapshot(f, play, tested.workflowId, tested.snapshotId);
  const cited = new Map<string, string>();
  for (const { runId, rowId } of v.runs) {
    if (receipts.get(runId) === rowId) cited.set(runId, rowId);
    else errors.push(`No matching test run for ${runId} on ${rowId} since the latest gate feedback or snapshot`);
  }
  const pairs = [...cited];
  const tests = new ListTests(snap);
  const readRuns = (ids: readonly string[]) => clayxReads(ids.map((id) => ["workflows", "runs", "get", id, tests.detail]), {
    factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify",
  });
  const results = await readRuns(pairs.map(([id]) => id));
  const setupSteps = new Set([
    ...held.triggers.flatMap((t) => [t.id, ...(t.nodeId ? [t.nodeId] : [])]),
    ...Object.entries(snap.draftNodes ?? {}).filter(([, n]) => n.nodeType === "merge" || n.name === SETTINGS_NODE).map(([id]) => id),
  ]);
  /** How each run ended that could be read: a row whose first step failed was run, not tested. */
  const ends: RowEnd[] = [];
  for (const [i, [runId, rowId]] of pairs.entries()) {
    if (results[i]!.exitCode !== 0) {
      throwIfClayUnavailable(results[i]!);
      errors.push(`Could not read cited run ${runId}`);
      continue;
    }
    const result = results[i]!.json as RunRead | undefined;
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
    tests.add(rowId, provenNodes(result.nodes ?? []).proven);
    const supply = supplyOf(rowId);
    const end = endOf(result, setupSteps);
    const { stop } = end;
    ends.push({ rowId, supply, ...end });
    // An event Greenware made can support a verdict, but it is never one of the real records tested.
    if (supply === "other" && !made.has(rowId)) continue;
    // A row that failed before any step finished tested nothing: it isn't a tested record, and it proves nothing of the trigger either.
    if (supply !== "other" && stop?.first) continue;
    if (supply === "real") real.add(rowId);
    else if (supply !== "other") unshown.add(rowId);
    const entered = held.rows.get(rowId)?.trigger;
    if (entered) byTrigger.set(entered, (byTrigger.get(entered) ?? new Set<string>()).add(rowId));
    for (const n of result.nodes ?? []) if (n.nodeId && n.nodeName && n.status === "completed") nodeNames.set(n.nodeId, n.nodeName);
    const { proven, unproven: beyond } = provenNodes(result.nodes ?? []);
    byRun.set(runId, new Set(proven.flatMap((n) => n.nodeId ?? [])));
    if (beyond.size) unproven.set(rowId, beyond);
    for (const n of proven) {
      if (!n.nodeId || !n.nodeName) continue;
      const set = byNode.get(n.nodeId) ?? new Set<string>();
      set.add(rowId);
      byNode.set(n.nodeId, set);
    }
  }
  for (const x of feedback?.goesOn?.proven ?? []) {
    // Its rows may have been deleted while Verify ran: then nothing can show it again, and it may be unverified.
    if (!x.rowIds.every((id) => held.rows.has(id))) continue;
    if (v.verdicts.find((y) => y.id === x.id)?.status === "unverified") errors.push(`verification.json: ${x.id} is proven on this draft already${x.rowIds.length ? ` (rows ${x.rowIds.join(", ")})` : ""}: keep that verdict and its runs, or mark it failed when a new run shows it is wrong`);
  }
  for (const id of feedback?.rowIds ?? []) if (!covered.has(id)) errors.push(`Gate feedback requires a fresh test run on row ${id}`);
  const contract = readJson(join(playDir(f, play), "contract.json"), Contract);
  // A play no trigger of which can supply real rows proves its node-test, code-test and graph-check assertions by the
  // check itself; every other assertion, and every other play, still needs its real rows.
  const prereqs = loadPrereqs(playDir(f, play));
  const rowless = !!prereqs && rowlessPlay(draftTriggerTypes(snap), prereqs.triggers);
  const calls = verifyCalls(f, play, latest);
  const stops = checkExpectedStops(f, play, v.expectedStops, { contract, names: nodeNames, onDraft: onTested, rowRuns: new Set(started.runs.map((r) => r.runId)), read: (runId) => runNodes(f, play, runId) });
  errors.push(...stops.errors);
  const minRows = f.config.minRealRowsPerAssertion;
  const scope = {
    // A run's steps include its trigger, under whatever name the canvas gives it: that is the trigger, not another node.
    nodes: [...nodeNames].filter(([id]) => !held.triggers.some((t) => t.nodeId === id || t.id === id)).map(([id, name]) => ({ name, type: snap.draftNodes?.[id]?.nodeType ?? null })),
    ...pathTriggers(playDir(f, play), prereqs?.triggers ?? []),
  };
  const recordedTriggers = new Map(Object.entries(snap.planTriggers ?? {}).map(([id, name]) => [name, id]));
  const earned = new Map<string, Earned>();
  const assumed = assumptionReader(f, play, snap.workflowId, snap.draftNodes ?? {});
  const startedAt = new Map(started.runs.map((r) => [r.runId, r.at]));
  for (const assertion of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === assertion.id);
    if (verdict?.status !== "passed" && verdict?.status !== "step_tested") continue;
    errors.push(...holdoutGoldGaps(clientDir(f, play.client), [assertion]));
    const target: PathTarget = assertion.pathNode ? resolvePathNode(assertion.pathNode, scope) : { kind: "none" };
    // Clay's node ids for the path: every node it names must be reached, or the trigger itself.
    const pathIds = target.kind === "nodes" ? target.names.map((name) => [...nodeNames].filter(([, n]) => n === name).map(([id]) => id)) : [];
    const triggerId = target.kind === "trigger" ? draftTriggerId(target.trigger, held.triggers, recordedTriggers) : null;
    const triggerNode = held.triggers.find((t) => t.id === triggerId)?.nodeId;
    const onPath = triggerId ? [undefined, triggerId, triggerNode].includes(verdict.nodeId) : pathIds.flat().includes(verdict.nodeId ?? "");
    const rowsNode = verdict.nodeId ?? triggerId ?? "";
    const reached = triggerId ? (byTrigger.get(triggerId) ?? new Set<string>()) : rowsThroughAll(rowsNode, pathIds, byNode);
    const byRows = (): string[] => [
      ...(onPath ? [] : [`${assertion.id}: rows must reach the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`]),
      ...(triggerId ? [] : unprovenRowErrors(assertion.id, verdict.rowIds, [rowsNode, ...pathIds.flat()], reached, unproven)),
      ...passingRowErrors([{ ...verdict, status: "passed", nodeId: rowsNode }], new Map([[rowsNode, reached]]), minRows),
    ];
    /** For every pass, whatever it rests on: see `onRecords` in schemas.ts. An old run never vouches for a new one of the same row. */
    const onRecords = (): Pick<Earned, "onRecords"> => {
      const since = failedSince(play, contract.assertions, assertion) ?? 0;
      const through = pairs.filter(([run, row]) => {
        const nodes = byRun.get(run);
        return nodes && startedAt.get(run)! >= since && verdict.rowIds.includes(row) && (triggerId ? reached.has(row) : [[rowsNode], ...pathIds].every((ids) => ids.some((id) => nodes.has(id))));
      });
      const enough = onPath && restsOn([...new Set(through.map(([, row]) => row))].map(supplyOf), minRows) === "records";
      return enough && !Object.keys(assumed(through.map(([run]) => run), pathIds.flat())).length ? { onRecords: true } : {};
    };
    const check = rowlessCheck(assertion);
    const offPath = onPath ? [] : [`${assertion.id}: the verdict's nodeId must be the contract's pathNode (${assertion.pathNode ?? "not specified; replan or mark unverified"})`];
    // A deterministic graph read is proven by the graph in any play (ORCHID-733).
    const graphErrors = check === "graph" ? [...offPath, ...rowlessPassErrors(assertion.id, check, verdict.nodeId ?? "", snap.workflowId, calls)] : null;
    if (graphErrors && !graphErrors.length) {
      earned.set(assertion.id, { status: "passed", confirmedBy: "graph", ...onRecords() });
      continue;
    }
    // Rows prove any check they reached, a graph or step test's included. Verify's own "step_tested" claims none.
    const rowErrors = verdict.status === "passed" ? byRows() : null;
    if (rowErrors && !rowErrors.length) {
      const rows = new Set(verdict.rowIds);
      // A record confirms the check only if it got there: one that failed earlier is cited, and shows nothing of it.
      const confirmedBy = restsOn([...rows].filter((row) => reached.has(row)).map(supplyOf), minRows);
      earned.set(assertion.id, { status: "passed", confirmedBy, ...onRecords(), ...assumed(pairs.filter(([, row]) => rows.has(row)).map(([run]) => run), pathIds.flat()) });
      continue;
    }
    if (graphErrors) {
      errors.push(...new Set([...graphErrors, ...(rowless ? [] : rowErrors ?? [])]));
      continue;
    }
    // A test of the step alone is its own result (ORCHID-782). A play no trigger of which can supply real rows may rest any
    // node or code test on it (ORCHID-604); one with real rows only what the step's own logic decides.
    const refusal = check && rowless ? null : stepTestRefusal(assertion, pathIds.flat().map((id) => snap.draftNodes?.[id]?.nodeType));
    if (!check || refusal) {
      errors.push(...(rowErrors ?? []), ...(check || !rowErrors ? [`verification.json: ${assertion.id} can't rest on a step test: ${refusal}. Pass it on ${minRows} real rows, or mark it unverified`] : []));
      continue;
    }
    const tested = rowless ? [verdict.nodeId ?? ""] : pathIds.map((ids) => ids.find((id) => !rowlessPassErrors(assertion.id, check, id, snap.workflowId, calls).length) ?? ids[0] ?? "");
    // Only simulated Clay completes a step real Clay would fail, and says when a save changed nothing, so such a test proves nothing.
    const badTests = check === "node-test" ? new Set(tested.flatMap((id) => { const why = unprovenNodeTest(f, id, onTested, (runId) => runNodes(f, play, runId), stops.byStep.get(id)); return why ? [nodeTestError(assertion.id, why)] : []; })) : [];
    const testErrors = [...badTests, ...offPath, ...new Set(tested.flatMap((id) => rowlessPassErrors(assertion.id, check, id, snap.workflowId, calls)))];
    if (testErrors.length) errors.push(...testErrors, ...(rowless ? [] : rowErrors ?? []));
    else earned.set(assertion.id, { status: "step_tested" });
  }
  /** The newest finished run of each real row that the report leaves out, when it ran after the one cited for that row, or there is none. */
  const leftOut = new Map<string, { run: string; at: number }>();
  if (!errors.length) {
    // The runs Verify didn't cite prove nothing, but each that failed is said at Gate B, so none can be left out.
    // This draft was the newest from the moment it was recorded, so a run started since ran on it, listed or not.
    const uncited = started.runs.filter((r) => !cited.has(r.runId) && (onTested.has(r.runId) || r.at >= Date.parse(tested.takenAt)));
    let runsUnread = started.unnamed;
    for (const [i, r] of (await readRuns(uncited.map((x) => x.runId))).entries()) {
      throwIfClayUnavailable(r); // An outage passes, and the check runs again; a run that is gone stays unread.
      const run = r.exitCode === 0 ? (r.json as RunRead | undefined) : undefined;
      if (run?.runId !== uncited[i]!.runId || !["completed", "failed"].includes(run.status ?? "")) runsUnread++;
      else {
        const { rowId, runId, at } = uncited[i]!;
        const supply = supplyOf(rowId);
        ends.push({ rowId, supply, ...endOf(run, setupSteps, at) });
        const newest = Math.max(leftOut.get(rowId)?.at ?? 0, ...started.runs.filter((x) => cited.has(x.runId) && x.rowId === rowId).map((x) => x.at));
        if (supply !== "real" || at < newest) continue;
        leftOut.set(rowId, { run: runId, at });
        for (const n of provenNodes(run.nodes ?? []).proven) if (n.nodeId) byNode.set(n.nodeId, (byNode.get(n.nodeId) ?? new Set<string>()).add(runId));
      }
    }
    const told = toldRows(f, play, [...real, ...unshown].flatMap((id) => { const row = held.rows.get(id); return row && !theirs.has(id) ? [row] : []; }));
    // Read last, and only for a report that stands.
    const fromSource = real.size ? inSource(f, play, [...real].flatMap((id) => held.rows.get(id) ?? [])) : undefined;
    recordRealRows(playDir(f, play), real.size, { ...told, ...(fromSource === undefined ? {} : { fromSource }) }, { earned, stopped: whereStopped(ends, real.size + unshown.size), runsUnread, meant: stops.kept });
  }
  if (!errors.length && snap.repsHash) {
    const graph = readClay(f, play, ["workflows", "graph", "get", snap.workflowId, "--mode", "full"], "the draft's handoff steps");
    const wrong = await noteHandoffs(f, play, snap.snapshotId, graph, new Map(pairs.flatMap(([run, row]) => (real.has(row) ? [[row, run] as const] : []))), byNode, new Map([...leftOut].map(([row, x]) => [row, x.run])));
    // A report that fails a check for this reason goes back to Build with it already. One that failed for another says nothing of it.
    if (wrong && !v.verdicts.some((x) => x.status === "failed" && saysWrongRep(`${x.evidence} ${x.fix ?? ""}`))) errors.push(`verification.json: ${wrong}`);
  }
  if (errors.length) return errors;
  // Signed beside the draft it is about: Gate B shows how many test rows each opt-out list stopped, and why.
  const { listTests } = tests.record();
  if (listTests) writeSignedRecord(f, join(playDir(f, play), "snapshot.json"), "snapshot.json", snapshotRecord({ ...snap, listTests }));
  return errors;
}

/** The real rows that completed every node of a path: a row that stopped at the first of two nodes didn't take it. */
function rowsThroughAll(nodeId: string, path: readonly string[][], byNode: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const rows = [...(byNode.get(nodeId) ?? [])];
  return new Set(rows.filter((row) => path.every((ids) => ids.some((id) => byNode.get(id)?.has(row)))));
}

const REAL_ROWS_HEADING = "## Real records tested";

type ToldRows = Pick<Verification, "csvRows" | "ownRows" | "runRows" | "suppliersRead" | "fromSource">;

/** What Gate B has to say of the tested rows that aren't plainly the client's own records: whose file they came from, or that they were copied from a run. */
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
export function recordRealRows(dir: string, counted: number, told: ToldRows = {}, found: { earned: ReadonlyMap<string, Earned>; stopped?: Verification["stopped"]; runsUnread?: number; meant?: Verification["expectedStops"] } = { earned: new Map() }): void {
  const file = join(dir, "verification.json");
  const report = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  // Where the rows came from is the engine's to say too, never Verify's.
  const { csvRows, ownRows, runRows, stopped, runsUnread, suppliersRead, fromSource, expectedStops, ...rest } = report;
  const right = report.realRecordsTested === counted;
  // So is what each verdict rests on: a step test Verify called a pass is recorded as one here.
  const verdicts = ((report.verdicts ?? []) as Record<string, unknown>[]).map(({ confirmedBy, onRecords, assumptions, unread, ...verdict }) => ({ ...verdict, ...found.earned.get(String(verdict.id)) }));
  const next = { ...rest, verdicts, realRecordsTested: counted, ...told, ...(found.stopped ? { stopped: found.stopped } : {}), ...(found.runsUnread ? { runsUnread: found.runsUnread } : {}), ...(found.meant?.length ? { expectedStops: found.meant } : {}) };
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
