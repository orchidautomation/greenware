import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { WRITE_WORDS } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { writeSignedRecord } from "./artifacts.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { type DoorSwitch, nodeFacts, nodeReach, outsideSteps } from "./golive.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { readLedger, signalEventRowIds } from "./ledger.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { playDir, type PlayRef, refString } from "./play.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { declaredWriteSwitches } from "./standard-constraints.ts";

/**
 * No invented fact on a real record (ORCHID-739). A signal event Greenware made says something that never happened. If
 * the draft saves what a run gives it, a test would write an invented employer onto a real person. So an event may use a
 * real record only when no step the trigger can reach writes anything, read from the draft itself:
 *
 *   - a step that may write is reached              → the made-up sample record, never a real one
 *   - one that would add that sample to Audiences   → no event at all; what it would test is reported unproven
 *   - a step or function Greenware can't read       → counts as one that may write
 *
 * A write counts as off only when the tested draft itself holds it off with a fixed value: a declared write switch at
 * its dry-run value, or a rules route on `run_mode` = `live` (or a switch) whose value in the draft is fixed at another
 * one. A value the row brings proves nothing.
 *
 * The rule is applied twice, each time to the draft as it is then: when the events are made (made-events.ts), and in
 * clayx when anything asks Clay to run one, because Build may have changed the draft in between.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Reads Clay: the answer, or undefined when it couldn't be read. */
export type ReadJson = (args: string[]) => unknown;

// ---------------------------------------------------------------------------------------------------------------------
// What a run can write

export interface WriteStep {
  name: string;
  /** In plain words, after the step's name. */
  why: string;
  /** Known to add or change an Audiences record: even a made-up person would be saved. */
  saves: boolean;
}

const UNREAD: WriteStep = { name: "the draft", why: "can't be read in full, so Greenware can't tell what it writes", saves: false };
const FUNCTION = /^(?:clay_function:(?:function:)?([^/]+)\/|subworkflow:(.+)$)/;
const MAX_DEPTH = 5;

/** What one step may write when it runs, or null when it is proven to write nothing. */
function writeOf(body: Raw, switches: readonly DoorSwitch[], read: ReadJson, seen: readonly string[]): WriteStep | null {
  const { nodeType, tools = [] } = nodeFacts(body);
  const name = str(body.name).trim() || str(body.id) || "a step with no name";
  if (!nodeType) return { name, why: "is of a type Greenware doesn't know", saves: false };
  // Every call it makes is a function a declared switch holds in dry run.
  if (tools.length && tools.every((x) => FUNCTION.test(x)) && !outsideSteps([body], [], switches).length) return null;
  let found: WriteStep | null = null;
  const keep = (w: WriteStep) => void (found = found?.saves ? found : w);
  for (const tool of tools) {
    const fn = FUNCTION.exec(tool);
    if (fn) {
      const inside = functionWrites((fn[1] ?? fn[2])!, switches, read, seen);
      if (inside) keep({ name, why: `calls a function that ${inside.name ? `runs "${inside.name}", which ${inside.why}` : inside.why}`, saves: inside.saves });
      continue;
    }
    const action = /^clay_action:[^/]*\/([^?]*)/.exec(tool)?.[1] ?? "";
    if (/(?:^|-)audiences?(?:-|$)/.test(action) && WRITE_WORDS.test(action)) {
      // An update needs a record that exists; every other write can add one.
      keep({ name, why: "writes to Audiences", saves: !action.startsWith("update-") });
      continue;
    }
    const reach = nodeReach(nodeType, [tool]);
    if (!reach.inside) keep({ name, why: "may write or send: Greenware can't prove it only reads", saves: false });
  }
  if (!tools.length && !nodeReach(nodeType, []).inside) keep({ name, why: "may write or send: Greenware can't tell what it does", saves: false });
  return found;
}

/** What a called function may write. A table function's steps can't be read from Clay's CLI, so it always may. */
function functionWrites(id: string, switches: readonly DoorSwitch[], read: ReadJson, seen: readonly string[]): WriteStep | null {
  const unread: WriteStep = { name: "", why: "Greenware can't read, so it may write", saves: false };
  if (!/^wf_[A-Za-z0-9_-]+$/.test(id) || seen.includes(id) || seen.length >= MAX_DEPTH) return unread;
  // The caller runs the published version, and `graph get` shows the draft: they must be the same one.
  const wf = read(["workflows", "get", id]);
  const versions = read(["workflows", "snapshots", "list", id]);
  const published = isRecord(wf) ? str(wf.publishedSnapshotId) : "";
  if (!published || !isRecord(versions) || list(versions.data)[0]?.id !== published) return unread;
  const graph = read(["workflows", "graph", "get", id, "--mode", "full"]);
  if (!isRecord(graph) || !isRecord(graph.summary) || graph.summary.workflowId !== id) return unread;
  const writes = draftWrites(graph, null, switches, read, [...seen, id]);
  return writes.find((w) => w.saves) ?? writes[0] ?? null;
}

interface Route { from: string; to: string; rule?: string; isDefault: boolean }

/** Every connection, with its route; null when one has an end that can't be read. A pair a node lists itself isn't taken again from the summary, which may leave the route out. */
function routesOf(nodes: readonly Raw[], summary: unknown): Route[] | null {
  if (!Array.isArray(summary)) return null;
  let complete = true;
  const route = (e: unknown, from: string | null, to: string | null): Route[] => {
    if (!from || !to || !isRecord(e)) {
      complete = false;
      return [];
    }
    const rule = e.ruleId ?? e.routeId ?? (e.routingCriteria === "default" ? undefined : e.routingCriteria);
    return [{ from, to, ...(typeof rule === "string" ? { rule } : {}), isDefault: e.isDefaultRoute === true || e.routingCriteria === "default" }];
  };
  const edges = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const own = nodes.flatMap((n) => edges(n.incomingEdges).flatMap((e) => route(e, edgeSource(e), idOf(n))));
  const listed = new Set(own.map((e) => `${e.from}\n${e.to}`));
  const others = [
    ...nodes.flatMap((n) => edges(n.outgoingEdges).flatMap((e) => route(e, idOf(n), edgeTarget(e)))),
    ...summary.flatMap((e) => route(e, edgeSource(e), edgeTarget(e))),
  ];
  return complete ? [...own, ...others.filter((e) => !listed.has(`${e.from}\n${e.to}`))] : null;
}

const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/** The fixed value a step's input holds in the draft, or undefined when a row, a step or nothing decides it. */
function fixedInput(node: Raw, input: string, byId: ReadonlyMap<string, Raw>): unknown {
  const own = isRecord(node.inputMappingConfig) ? node.inputMappingConfig[input] : undefined;
  if (own !== undefined) return isRecord(own) && own.type === "static" ? own.value : undefined;
  const props = isRecord(node.inputSchema) && isRecord(node.inputSchema.properties) ? node.inputSchema.properties : {};
  const pin = isRecord(props[input]) ? props[input] : {};
  const source = byId.get(str(pin.sourceNodeId));
  const key = /^\$\.([A-Za-z_]\w*)$/.exec(str(pin.sourcePath))?.[1];
  if (!source || !key || source.nodeType !== "merge") return undefined;
  const set = isRecord(source.mergeInputMappingConfig) ? source.mergeInputMappingConfig[key] : undefined;
  if (!isRecord(set)) return undefined;
  if (set.type === "static") return set.value;
  // A merge takes its first value that isn't empty, so only a fixed first one settles it.
  const first = Array.isArray(set.candidates) ? set.candidates[0] : undefined;
  return isRecord(first) && first.type === "static" && first.value !== null && first.value !== "" ? first.value : undefined;
}

/** Whether a rule can't be true in this draft, because it needs `run_mode` live or a declared switch on and the draft fixes another value. */
function neverTrue(condition: unknown, value: (input: string) => unknown, switches: readonly DoorSwitch[]): boolean {
  if (!isRecord(condition)) return false;
  if (condition.type === "GroupOp") {
    const items = Array.isArray(condition.items) ? condition.items : [];
    if (condition.combinationMode === "And") return items.some((i) => neverTrue(i, value, switches));
    return condition.combinationMode === "Or" && items.length > 0 && items.every((i) => neverTrue(i, value, switches));
  }
  if (condition.type !== "BinOp" || !Array.isArray(condition.dataPath) || condition.dataPath.length !== 1) return false;
  const input = String(condition.dataPath[0]);
  if (input === "run_mode") {
    const held = value(input);
    return condition.operator === "Equal" && condition.value === "live" && typeof held === "string" && held.trim() !== "" && held.trim().toLowerCase() !== "live";
  }
  return switches.some((s) => {
    if (!Object.hasOwn(s.writesWhen, input)) return false;
    const on = s.writesWhen[input]!;
    const needsOn = condition.operator === (on ? "True" : "False") || (condition.operator === "Equal" && (condition.value === on || condition.value === String(on)));
    return needsOn && value(input) === !on;
  });
}

/**
 * Every step a run can reach that may write, from `workflows graph get --mode full`. `start` holds the trigger's own
 * ids; null means any step may run. A step nothing is wired into counts as reached: the wiring doesn't show what
 * starts it. Empty is the only yes.
 */
export function draftWrites(graph: unknown, start: readonly string[] | null, switches: readonly DoorSwitch[], read: ReadJson, seen: readonly string[] = []): WriteStep[] {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes || !isRecord(graph) || !isRecord(graph.summary) || !nodes.every(idOf)) return [UNREAD];
  const routes = routesOf(nodes, graph.summary.edges);
  const steps = nodes.filter((n) => n.nodeType !== "trigger");
  const writes = (ns: readonly Raw[]) => ns.flatMap((n) => writeOf(n, switches, read, seen) ?? []);
  if (!routes) return [UNREAD, ...writes(steps)];
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const blocked = (e: Route): boolean => {
    const from = byId.get(e.from);
    if (!from || e.isDefault || !e.rule || from.nodeType !== "conditional" || from.conditionalMode !== "rules") return false;
    const rules = isRecord(from.rulesConditionalConfig) ? list(from.rulesConditionalConfig.rules) : [];
    const matching = rules.filter((r) => r.id === e.rule);
    return matching.length === 1 && neverTrue(matching[0]!.condition, (input) => fixedInput(from, input, byId), switches);
  };
  const walk = (from: Iterable<string>, open: (e: Route) => boolean) => {
    const reached = new Set(from);
    for (const id of reached) for (const e of routes) if (e.from === id && open(e)) reached.add(e.to);
    return reached;
  };
  const isStep = (id: string) => byId.has(id) && byId.get(id)!.nodeType !== "trigger";
  // What starts a run: this trigger, when the wiring shows it. Only a known trigger is left out as another way in, and
  // steps no way in leads to count too.
  const entries = new Set(routes.map((e) => e.from).filter((id) => !isStep(id)));
  const triggers = new Set([...list(graph.summary.triggers).flatMap((t) => [str(t.id), str(t.nodeId)]), ...nodes.filter((n) => n.nodeType === "trigger").map(idOf)]);
  const mine = start?.filter((id) => entries.has(id)) ?? [];
  const starts = [...entries].filter((id) => !mine.length || mine.includes(id) || !triggers.has(id));
  const led = walk(entries, () => true);
  const orphans = steps.map(idOf).filter((id) => !led.has(id));
  const reached = walk([...starts, ...orphans], (e) => !blocked(e));
  const missing = [...reached].some((id) => !byId.has(id) && !entries.has(id));
  return [...(missing ? [UNREAD] : []), ...writes(steps.filter((n) => reached.has(idOf(n))))];
}

export type EventSource = "records" | "sample" | "none";
export interface EventRule {
  use: EventSource;
  /** Why it isn't a real record, as a sentence without its full stop. */
  why?: string;
}

const RANK: Record<EventSource, number> = { records: 0, sample: 1, none: 2 };
export const stricter = (a: EventRule, b: EventRule): EventRule => (RANK[b.use] > RANK[a.use] ? b : a);

/** What an event sent to this trigger may be made from, for the draft in `graph`. */
export function eventRule(graph: unknown, trigger: readonly string[], switches: readonly DoorSwitch[], read: ReadJson): EventRule {
  const writes = draftWrites(graph, trigger, switches, read);
  const worst = writes.find((w) => w.saves) ?? writes[0];
  if (!worst) return { use: "records" };
  const step = worst === UNREAD ? "The draft" : `The step "${worst.name.replace(/\s+/g, " ").slice(0, 100)}"`;
  return { use: worst.saves ? "none" : "sample", why: `${step} ${worst.why}${worst.saves ? ", and the tested draft doesn't hold it off, so a test would save a made-up person or company" : ""}` };
}

/** Each signal trigger of a draft, with every id its connections may use; null when they can't be read. */
export function signalTriggers(graph: unknown, read: ReadJson): { id: string; ids: string[]; settings: Raw }[] | null {
  if (!isRecord(graph) || !isRecord(graph.summary) || !Array.isArray(graph.summary.triggers)) return null;
  const out: { id: string; ids: string[]; settings: Raw }[] = [];
  for (const t of graph.summary.triggers) {
    if (!isRecord(t) || !str(t.id)) return null;
    if (str(t.triggerType) && t.triggerType !== SIGNAL_EVENT_TRIGGER) continue;
    const settings = read(["workflows", "triggers", "get", str(t.id)]);
    if (!isRecord(settings)) return null;
    if ((str(t.triggerType) || settings.triggerType) !== SIGNAL_EVENT_TRIGGER) continue;
    out.push({ id: str(t.id), ids: [str(t.id), str(t.nodeId), str(settings.workflowNodeId)].filter(Boolean), settings });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The engine's record of the events it made

export const MADE_EVENTS_FILE = "made-events.json";
export const MADE_LABEL = "Greenware made ";

const MadeEvent = z.object({ triggerId: z.string(), branch: z.string(), recordId: z.number().nullable(), label: z.string(), digest: z.string(), rowId: z.string().nullable() });
export type MadeEvent = z.infer<typeof MadeEvent>;
export const MadeEvents = z.object({
  at: z.string(),
  workflowId: z.string(),
  /** `records`: made from records of the watched audience. `sample`: a made-up record. `none`: none may be sent. `why` says why for the last two. */
  source: z.enum(["records", "sample", "none"]),
  why: z.string().optional(),
  /** What the events were made for: the plan's cases and the parts of an event the build reads. Another key means make them again. */
  key: z.string(),
  events: z.array(MadeEvent),
  /** Events made before and replaced. Their rows are still in Clay, so clayx still has to know them. */
  earlier: z.array(MadeEvent).default([]),
});
export type MadeEvents = z.infer<typeof MadeEvents>;

/** The engine's record of the events it made, or null: one that is missing, edited or unsigned counts for nothing. */
export function loadMadeEvents(f: Factory, play: PlayRef): MadeEvents | null {
  const p = join(playDir(f, play), MADE_EVENTS_FILE);
  if (!existsSync(p)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(p, "utf8"));
    if (!isRecord(raw) || !verifyRecord(f.root, raw)) return null;
    const parsed = MadeEvents.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const saveMadeEvents = (f: Factory, play: PlayRef, rec: MadeEvents) => void writeSignedRecord(f, join(playDir(f, play), MADE_EVENTS_FILE), MADE_EVENTS_FILE, rec);

export const digestOf = (inputs: unknown) => sha256([canonical(inputs ?? null)]);

// ---------------------------------------------------------------------------------------------------------------------
// The check at send time

/** A Clay call that would start a run, as clayx reads it. */
export interface TestCall {
  command: string;
  workflowId: string;
  /** The rows it names; undefined when it doesn't say which. */
  rows?: string[];
  /** One step is tested, and with `fromHere` everything after it. */
  nodeId?: string;
  fromHere?: boolean;
  /** The run whose results the step test reuses. */
  sourceRun?: string;
  /** It carries its own inputs instead of naming rows. */
  typed?: boolean;
  /** A person asked for it. Their own typed rows are their call. */
  human: boolean;
}
export interface TestRefusal { code: string; message: string; hint: string; retryable: boolean }

const HINT = "don't look for another way to run it. Mark the assertions that need it unverified, with this reason as the evidence, and go on. To make it testable, Build puts every write behind a rules route on run_mode = live and sets run_mode to a fixed \"test\" in a merge step";
const unreadable = (what: string): TestRefusal => ({
  code: "made_event_unverifiable", retryable: true, message: `${what} can't be read, so whether this test would save an invented fact to a real record is unknown`, hint: "retry in a moment; if it keeps failing, mark what it would test unverified and go on",
});

/** Whether the play may have a signal trigger. Files that can't be read say it may. */
function listensToSignal(f: Factory, play: PlayRef, dir: string): boolean {
  if (existsSync(join(dir, MADE_EVENTS_FILE))) return true;
  try {
    return Object.values(snapshotOf(f, play)?.triggerSettings ?? {}).some((t) => t.triggerType === SIGNAL_EVENT_TRIGGER) || (loadPrereqs(dir)?.triggers ?? []).some((t) => t.type === SIGNAL_EVENT_TRIGGER);
  } catch {
    return true;
  }
}

/**
 * Why a test may not run, or null. It covers a play with a signal trigger: a row on that trigger that isn't a person's
 * own event or a sample Greenware made counts as an invented event on a real record, whoever typed it.
 */
export function madeEventRefusal(f: Factory, play: PlayRef, call: TestCall, read: ReadJson): TestRefusal | null {
  const dir = playDir(f, play);
  if (!listensToSignal(f, play, dir)) return null;
  const rec = loadMadeEvents(f, play);
  const made = rec ? [...rec.events, ...rec.earlier] : [];
  const onRecord = made.some((e) => e.recordId !== null);
  const switches = declaredWriteSwitches(playDir(f, play));
  const graph = read(["workflows", "graph", "get", call.workflowId, "--mode", "full"]);
  if (call.nodeId !== undefined) return (call.human && call.command !== "approvals approve") || !existsSync(join(playDir(f, play), MADE_EVENTS_FILE)) ? null : stepRefusal(f, play, call, graph, made, switches, read);

  const triggers = signalTriggers(graph, read);
  if (!triggers) return onRecord || !call.human ? unreadable("the draft") : null;
  if (!triggers.length) return null;
  const theirs = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const samples = new Set(made.flatMap((e) => (e.recordId === null && e.rowId ? [e.rowId] : [])));
  const known = new Set(made.flatMap((e) => (e.recordId !== null && e.rowId ? [e.rowId] : [])));
  for (const t of triggers) {
    let sent: { invented: boolean; sample: boolean };
    if (call.typed) sent = { invented: true, sample: false };
    else {
      const data = read(["workflows", "test-data", "list", call.workflowId, "--trigger", t.id]);
      if (!isRecord(data) || !Array.isArray(data.data)) return unreadable("the draft's test rows");
      const rows = list(data.data).filter((r) => !call.rows || call.rows.includes(str(r.id))).filter((r) => !theirs.has(str(r.id)));
      const sample = rows.filter((r) => samples.has(str(r.id)));
      const invented = rows.filter((r) => !samples.has(str(r.id)) && (!call.human || known.has(str(r.id)) || str(r.label).startsWith(MADE_LABEL)));
      sent = { invented: invented.length > 0, sample: sample.length > 0 };
    }
    if (!sent.invented && !sent.sample) continue;
    const rule = eventRule(graph, t.ids, switches, read);
    if (rule.use === "records" || (rule.use === "sample" && !sent.invented)) continue;
    return {
      code: "made_event_write", retryable: false, hint: HINT,
      message: `${rule.why}. This test holds an event nobody observed${sent.invented ? " on a record that isn't Greenware's sample: the run could save an invented fact to a real person or company" : ""}`,
    };
  }
  return null;
}

/** A step test skips the routes before the step, so a write the draft holds off would still run. */
function stepRefusal(f: Factory, play: PlayRef, call: TestCall, graph: unknown, made: readonly MadeEvent[], switches: readonly DoorSwitch[], read: ReadJson): TestRefusal | null {
  if (!isRecord(graph) || !Array.isArray(graph.nodes)) return unreadable("the draft");
  const nodes = list(graph.nodes);
  const ids = new Set([call.nodeId!]);
  if (call.fromHere) {
    const routes = routesOf(nodes, isRecord(graph.summary) ? graph.summary.edges : undefined);
    if (!routes) return unreadable("the draft's connections");
    for (const id of ids) for (const e of routes) if (e.from === id) ids.add(e.to);
  }
  const steps = nodes.filter((n) => ids.has(idOf(n)));
  if (steps.length !== ids.size) return unreadable("the step's place in the draft");
  const writes = steps.flatMap((n) => writeOf(n, switches, read, []) ?? []);
  const worst = writes.find((w) => w.saves) ?? writes[0];
  if (!worst) return null;
  // The reused run's row says whose facts these are. A run Greenware has no receipt for counts as a real record's.
  const row = call.sourceRun ? readLedger(f, play.client).calls.flatMap((c) => (c.play === refString(play) ? c.testRuns ?? [] : [])).find((r) => r.runId === call.sourceRun)?.rowId : undefined;
  const event = row ? made.find((e) => e.rowId === row) : undefined;
  const sample = !!event && event.recordId === null;
  const theirs = !!row && signalEventRowIds(f, play.client, refString(play), f.config.clay).has(row);
  if (theirs) return null;
  // Typed inputs reach a known write only: a step that merely can't be read is often what a step test is for.
  if (sample || !call.sourceRun ? !worst.saves && !/writes to Audiences$/.test(worst.why) : false) return null;
  return {
    code: "made_event_write", retryable: false, hint: HINT,
    message: `The step "${worst.name}" ${worst.why}, and testing one step skips the routes that hold it off. This play is tested on events nobody observed, so the test could save an invented fact`,
  };
}
