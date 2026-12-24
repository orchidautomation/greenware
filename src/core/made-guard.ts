import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import catalog from "../clay/action-catalog.json" with { type: "json" };
import { WRITE_WORDS } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { isRealOrigin } from "./coverage.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { type DoorSwitch, type GoLiveEdit, nodeFacts, nodeReach, outsideSteps } from "./golive.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { personRowIds, readLedger, signalEventRowIds } from "./ledger.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { readOnlyCommand, readOnlyIds } from "./read-only-functions.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { declaredWriteSwitches } from "./standard-constraints.ts";
import { lacksTestDataset } from "./trigger-plan.ts";

/**
 * No invented fact on a real record, and none sent anywhere (ORCHID-739). A signal event Greenware made, and a test row
 * an agent typed, say things that never happened. A test runs every step for real, so before one runs, Greenware reads
 * the draft itself and finds every step the trigger can reach that isn't held off:
 *
 *   - one known to send or write outside Clay      → no made event at all, not even a made-up sample
 *   - one that saves to Audiences                  → none either: a made-up person would be saved
 *   - a function Greenware can't read              → counts as a write, until a person declares it (read-only-functions.ts)
 *   - an update to an Audiences record, or a step
 *     Greenware can't judge (an agent)             → the made-up sample only, never a real record
 *   - none of these                                → a real record
 *
 * A write counts as held off only when it can't run: the tested draft fixes a value that keeps its route closed
 * (`run_mode` at test, a kill switch at off, a declared write switch at its dry-run value). A value the signal brings
 * proves nothing.
 *
 * Build is held to this first (ungatedWrites), so a finished draft rarely meets it in Verify. It is applied again when
 * the events are made (made-events.ts), and in clayx just before anything asks Clay to run one, because Build may have
 * changed the draft in between.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Reads Clay: the answer, or undefined when it couldn't be read. */
export type ReadJson = (args: string[]) => unknown;

// ---------------------------------------------------------------------------------------------------------------------
// What a run can write

/**
 * `sends`: known to send or write outside Clay. `saves`: can add a record to Audiences. `function` and `unread`: can't
 * be read, so counted as a write. `changes`: only updates a record that exists. `unsure`: a step Greenware can't judge.
 */
export type WriteKind = "sends" | "saves" | "function" | "unread" | "changes" | "unsure";
const WEIGHT: Record<WriteKind, number> = { sends: 5, saves: 4, function: 3, unread: 2, changes: 1, unsure: 0 };
/** What even a made-up sample may not reach. */
const NO_SAMPLE: ReadonlySet<WriteKind> = new Set(["sends", "saves", "function", "unread"]);
/** What a step is known to do, whatever else can't be read. */
const KNOWN: ReadonlySet<WriteKind> = new Set(["sends", "saves", "changes"]);

export interface WriteStep {
  name: string;
  /** In plain words, after the step's name. */
  why: string;
  kind: WriteKind;
}

/** What the draft is read with. */
export interface DraftFacts {
  switches: readonly DoorSwitch[];
  /** Table functions a person says only read, by bare id. */
  readOnly: ReadonlySet<string>;
  client: string;
  read: ReadJson;
}
export const draftFacts = (f: Factory, play: PlayRef, read: ReadJson): DraftFacts => ({ switches: declaredWriteSwitches(playDir(f, play)), readOnly: readOnlyIds(f, play.client), client: play.client, read });

/** The value a trigger's row holds at a path like `run_mode`: null when it holds none, undefined when that isn't known. */
type Given = (path: string) => unknown;

const UNREAD: WriteStep = { name: "the draft", why: "can't be read in full, so Greenware can't tell what it writes", kind: "unread" };
const FUNCTION = /^(?:clay_function:(?:function:)?([^/]+)\/|subworkflow:(.+)$)/;
const MAX_DEPTH = 5;
const heaviest = (ws: readonly WriteStep[]): WriteStep | null => ws.reduce<WriteStep | null>((a, b) => (a && WEIGHT[a.kind] >= WEIGHT[b.kind] ? a : b), null);

/** The actions Clay's own list gives a label. One that isn't proven to stay inside Clay is known to reach outside it. */
const LABELLED: ReadonlySet<string> = new Set((catalog.actions as { package: string; key: string; labels: string[] }[]).filter((a) => a.labels.length).map((a) => `${a.package}/${a.key}`));

/** Whether every place a step holds this HTTP action fixes a method that only reads. */
function onlyGets(v: unknown, action: string): boolean {
  if (Array.isArray(v)) return v.every((x) => onlyGets(x, action));
  if (!isRecord(v)) return true;
  if (v.actionKey === action) {
    const method = isRecord(v.inputMappingConfig) ? v.inputMappingConfig.method : undefined;
    if (!isRecord(method) || method.type !== "static" || !/^(get|head)$/i.test(str(method.value).trim())) return false;
  }
  return Object.values(v).every((x) => onlyGets(x, action));
}

/** What one step may write when it runs, or null when it is proven to write nothing. `inputs` gives the values the draft fixes on it. */
function writeOf(body: Raw, facts: DraftFacts, inputs: Given, seen: readonly string[]): WriteStep | null {
  const { nodeType, tools = [] } = nodeFacts(body);
  const name = str(body.name).trim() || idOf(body) || "a step with no name";
  if (!nodeType) return { name, why: "is of a type Greenware doesn't know", kind: "unsure" };
  // Every call it makes is a function a declared switch holds in dry run.
  if (tools.length && tools.every((x) => FUNCTION.test(x)) && !outsideSteps([body], [], facts.switches).length) return null;
  const found: WriteStep[] = [];
  for (const tool of tools) {
    const fn = FUNCTION.exec(tool);
    if (fn) {
      const inside = functionWrites((fn[1] ?? fn[2])!, facts, inputs, seen);
      if (inside) found.push({ name, why: inside.name ? `calls a function that runs "${inside.name}", which ${inside.why}` : `calls ${inside.why}`, kind: inside.kind });
      continue;
    }
    if (tool === "message" || tool === "rep_task") {
      found.push({ name, why: tool === "message" ? "sends a message" : "creates a rep task", kind: "sends" });
      continue;
    }
    const [, id = "", action = ""] = /^clay_action:([^/]*\/([^?]*))/.exec(tool) ?? [];
    if (/(?:^|-)audiences?(?:-|$)/.test(action) && WRITE_WORDS.test(action)) {
      // An update needs a record that exists; every other write can add one.
      found.push({ name, why: "writes to Audiences", kind: action.startsWith("update-") ? "changes" : "saves" });
      continue;
    }
    if (nodeReach(nodeType === "agent" ? "tool" : nodeType, [tool]).inside) continue;
    if (/(?:^|-)http(?:-|$)/.test(action)) {
      found.push(onlyGets(body, action) ? { name, why: "calls a web address, and Greenware can't prove that it only reads", kind: "unsure" } : { name, why: `can send to a web address (${action}, with a method that isn't fixed at GET)`, kind: "sends" });
      continue;
    }
    found.push(WRITE_WORDS.test(action) || LABELLED.has(id) ? { name, why: `writes or sends outside Clay (${action})`, kind: "sends" } : { name, why: "may write or send: Greenware can't prove it only reads", kind: "unsure" });
  }
  if ((!tools.length || nodeType === "agent") && !nodeReach(nodeType, []).inside) found.push({ name, why: "may write or send: Greenware can't tell what it does", kind: "unsure" });
  return heaviest(found);
}

/** What a called function may write. A table function's steps can't be read from Clay's CLI, so it always may, unless a person says otherwise. */
function functionWrites(id: string, facts: DraftFacts, inputs: Given, seen: readonly string[]): WriteStep | null {
  if (!/^wf_[A-Za-z0-9_-]+$/.test(id)) {
    if (facts.readOnly.has(id)) return null;
    return { name: "", why: `the table function ${id}, which Greenware can't read, so it counts as a write. If it only reads, say so once with ${readOnlyCommand(facts.client, id)}`, kind: "function" };
  }
  const unread: WriteStep = { name: "", why: `the function ${id}, whose published steps Greenware can't read, so it counts as a write`, kind: "function" };
  if (seen.includes(id) || seen.length >= MAX_DEPTH) return unread;
  // The caller runs the published version, and `graph get` shows the draft: they must be the same one.
  const wf = facts.read(["workflows", "get", id]);
  const versions = facts.read(["workflows", "snapshots", "list", id]);
  const published = isRecord(wf) ? str(wf.publishedSnapshotId) : "";
  if (!published || !isRecord(versions) || list(versions.data)[0]?.id !== published) return unread;
  const graph = facts.read(["workflows", "graph", "get", id, "--mode", "full"]);
  if (!isRecord(graph) || !isRecord(graph.summary) || graph.summary.workflowId !== id) return unread;
  // What the caller fixes on the function's inputs is what its own routes see.
  return heaviest(draftWrites(graph, null, facts, { given: inputs }, [...seen, id]));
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

/** A draft's steps by id, and what is known of the row its trigger starts from. */
interface Draft { byId: ReadonlyMap<string, Raw>; triggers: ReadonlySet<string>; given?: Given }

/** What is known beside the draft: the row its trigger starts from, and rules a person's go-live edit opens (`<step>\n<rule>`). */
interface Known { given?: Given; switched?: ReadonlySet<string> }

/** The fixed value a step's input holds in the draft, or undefined when nothing known settles it. */
function fixedInput(node: Raw, input: string, draft: Draft, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  /** A mapping's value: its own, or the one the input it names is pinned to. */
  const settle = (at: Raw, mapping: unknown): unknown => {
    if (!isRecord(mapping)) return undefined;
    if (mapping.type === "static") return mapping.value;
    const ref = mapping.type === "reference" ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(mapping.expression))?.[1] : undefined;
    if (!ref) return undefined;
    // Clay may pin the name on the mapping itself, which then decides.
    const bound = isRecord(mapping.sourceBindings) ? mapping.sourceBindings[ref] : undefined;
    return fixedInput({ inputSchema: bound === undefined ? at.inputSchema : { properties: { [ref]: bound } } }, ref, draft, depth + 1);
  };
  const pinned = (): unknown => {
    const props = isRecord(node.inputSchema) && isRecord(node.inputSchema.properties) ? node.inputSchema.properties : {};
    const pin = isRecord(props[input]) ? props[input] : {};
    const from = str(pin.sourceNodeId);
    const path = /^\$\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(str(pin.sourcePath))?.[1];
    if (!path) return undefined;
    if (draft.triggers.has(from)) return draft.given?.(path);
    const source = draft.byId.get(from);
    if (!source || source.nodeType !== "merge" || path.includes(".")) return undefined;
    const set = isRecord(source.mergeInputMappingConfig) ? source.mergeInputMappingConfig[path] : undefined;
    if (!isRecord(set) || !Array.isArray(set.candidates)) return settle(source, set);
    // A merge takes its first value that isn't empty; one nobody can tell leaves the rest open.
    for (const c of set.candidates) {
      const value = settle(source, c);
      if (value === undefined) return undefined;
      if (value !== null && value !== "") return value;
    }
    return undefined;
  };
  const own = isRecord(node.inputMappingConfig) ? node.inputMappingConfig[input] : undefined;
  return own !== undefined ? settle(node, own) : pinned();
}

type Held = string | number | boolean;
/** Whether Clay could take two values for the same one: case, spaces and the type they are written in are ignored. */
const alike = (a: Held, b: Held) => {
  const [x, y] = [String(a).trim().toLowerCase(), String(b).trim().toLowerCase()];
  return x === y || (x !== "" && y !== "" && Number(x) === Number(y));
};

/**
 * Whether a rule is settled by the values the draft fixes: false when it can't be true, true when it always is, null
 * when a row decides. Read by what it compares, not by the input's name, so a kill switch fixed at off counts as
 * `run_mode` fixed at test does.
 */
function settled(condition: unknown, value: (input: string) => unknown): boolean | null {
  if (!isRecord(condition)) return null;
  if (condition.type === "GroupOp") {
    const items = (Array.isArray(condition.items) ? condition.items : []).map((i) => settled(i, value));
    if (!items.length) return null;
    if (condition.combinationMode === "And") return items.includes(false) ? false : items.every((x) => x === true) ? true : null;
    if (condition.combinationMode === "Or") return items.includes(true) ? true : items.every((x) => x === false) ? false : null;
    return null;
  }
  if (condition.type !== "BinOp" || !Array.isArray(condition.dataPath) || condition.dataPath.length !== 1) return null;
  const held = value(String(condition.dataPath[0]));
  // A row known to hold nothing here equals no value and is not true.
  if (held === null) return condition.operator === "True" || (condition.operator === "Equal" && ["string", "number"].includes(typeof condition.value) && String(condition.value).trim() !== "") ? false : null;
  if (!["string", "number", "boolean"].includes(typeof held) || (typeof held === "string" && !held.trim())) return null;
  if (condition.operator === "True" || condition.operator === "False") return typeof held === "boolean" ? held === (condition.operator === "True") : null;
  const wanted = condition.value;
  if (!["string", "number", "boolean"].includes(typeof wanted) || (condition.operator !== "Equal" && condition.operator !== "NotEqual")) return null;
  const same = held === wanted ? true : alike(held as Held, wanted as Held) ? null : false;
  return same === null ? null : condition.operator === "Equal" ? same : !same;
}

/**
 * Every step a run can reach that may write, from `workflows graph get --mode full`. `start` holds the trigger's own
 * ids; null means any trigger may start it. A step nothing is
 * wired into counts as reached: the wiring doesn't show what starts it. Empty is the only yes.
 */
export function draftWrites(graph: unknown, start: readonly string[] | null, facts: DraftFacts, { given, switched }: Known = {}, seen: readonly string[] = []): WriteStep[] {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes || !isRecord(graph) || !isRecord(graph.summary) || !nodes.every(idOf)) return [UNREAD];
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const triggers = new Set([...list(graph.summary.triggers).flatMap((t) => [str(t.id), str(t.nodeId)]), ...nodes.filter((n) => n.nodeType === "trigger").map(idOf)].filter(Boolean));
  const draft: Draft = { byId, triggers: start ? new Set(start) : triggers, ...(given ? { given } : {}) };
  const routes = routesOf(nodes, graph.summary.edges);
  const steps = nodes.filter((n) => n.nodeType !== "trigger");
  const writes = (ns: readonly Raw[]) => ns.flatMap((n) => writeOf(n, facts, (path) => (path.includes(".") ? undefined : fixedInput(n, path, draft)), seen) ?? []);
  if (!routes) return [UNREAD, ...writes(steps)];
  const blocked = (e: Route): boolean => {
    const from = byId.get(e.from);
    if (!from || from.nodeType !== "conditional" || from.conditionalMode !== "rules") return false;
    const rules = isRecord(from.rulesConditionalConfig) ? list(from.rulesConditionalConfig.rules) : [];
    const is = (r: Raw) => (switched?.has(`${str(from.name)}\n${rules.indexOf(r)}`) ? false : settled(r.condition, (input) => fixedInput(from, input, draft)));
    // The default route runs only when no rule is true.
    if (e.isDefault) return !e.rule && rules.some((r) => is(r) === true);
    const matching = rules.filter((r) => r.id === e.rule);
    return !!e.rule && matching.length === 1 && is(matching[0]!) === false;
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
  const mine = start?.filter((id) => entries.has(id)) ?? [];
  const starts = [...entries].filter((id) => !mine.length || mine.includes(id) || !triggers.has(id));
  const led = walk(entries, () => true);
  const orphans = steps.map(idOf).filter((id) => !led.has(id));
  const reached = walk([...starts, ...orphans], (e) => !blocked(e));
  const missing = [...reached].some((id) => !byId.has(id) && !entries.has(id));
  return [...(missing ? [UNREAD] : []), ...writes(steps.filter((n) => reached.has(idOf(n))))];
}

const nameOf = (w: WriteStep) => `"${w.name.replace(/\s+/g, " ").slice(0, 100)}"`;

/**
 * Why Build isn't done: every step that writes or sends and that a test would really run (ORCHID-739). For a play on a
 * signal that is every write, and only a value the draft fixes holds one off: its tests run on invented events. Any
 * other play is tested on real records, so what counts is a write outside Clay, and two more things hold one off: a row
 * that doesn't say `live`, and a rule whose own value golive.md changes at Publish, which Gate A approved as the switch
 * (`"off"` in the draft, `"live"` after). A function nobody can read isn't Build's mistake; Gate A and Gate B say what to do about it.
 */
export function ungatedWrites(graph: unknown, facts: DraftFacts, signal: boolean, edits: readonly GoLiveEdit[] = []): string[] {
  const switched = new Set(edits.flatMap((e) => (e.target.kind === "node" && e.path[0] === "rulesConditionalConfig" && e.path[1] === "rules" && e.path[3] === "condition" ? [`${e.target.name}\n${e.path[2]}`] : [])));
  const lenient: Known = { given: (path) => (path === "run_mode" ? "test" : undefined), switched };
  const writes = draftWrites(graph, null, facts, signal ? {} : lenient).filter((w) => (signal ? KNOWN.has(w.kind) : w.kind === "sends"));
  return [...new Map(writes.map((w) => [`${w.name}\n${w.why}`, w])).values()].map((w) => `The draft's step ${nameOf(w)} ${w.why}, and nothing holds it off in a test. Reach it only through a rules conditional: one rule, run_mode Equal "live", with ${nameOf(w)} wired to that rule's route and not to the default one. Set run_mode to the fixed value "test" in a merge step before it, and let golive.md change that to live`);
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
export function eventRule(graph: unknown, trigger: readonly string[], facts: DraftFacts): EventRule {
  const writes = draftWrites(graph, trigger, facts);
  const worst = heaviest(writes);
  if (!worst) return { use: "records" };
  if (!NO_SAMPLE.has(worst.kind)) return { use: "sample", why: whyNot(worst) };
  const others = [...new Set(writes.filter((w) => NO_SAMPLE.has(w.kind) && w !== worst && w !== UNREAD).map(nameOf))].filter((n) => n !== nameOf(worst));
  return { use: "none", why: `${whyNot(worst)}${others.length ? `. The same goes for ${others.slice(0, 5).join(", ")}${others.length > 5 ? ` and ${others.length - 5} more` : ""}` : ""}` };
}

function whyNot(w: WriteStep): string {
  if (w === UNREAD) return `The draft ${w.why}`;
  const tail = w.kind === "sends" ? ", and the tested draft doesn't hold it off, so a test would really do it" : w.kind === "saves" ? ", and the tested draft doesn't hold it off, so a test would save a made-up person or company" : "";
  return `The step ${nameOf(w)} ${w.why}${tail}`;
}

interface DraftTrigger { id: string; ids: string[]; settings: Raw; signal: boolean }

/** Each trigger of a draft that isn't sure to be something else than wanted, with every id its connections may use; null when they can't be read. */
function draftTriggers(graph: unknown, read: ReadJson, signalsOnly: boolean): DraftTrigger[] | null {
  if (!isRecord(graph) || !isRecord(graph.summary) || !Array.isArray(graph.summary.triggers)) return null;
  const out: DraftTrigger[] = [];
  for (const t of graph.summary.triggers) {
    if (!isRecord(t) || !str(t.id)) return null;
    if (signalsOnly && str(t.triggerType) && t.triggerType !== SIGNAL_EVENT_TRIGGER) continue;
    const settings = read(["workflows", "triggers", "get", str(t.id)]);
    if (!isRecord(settings)) return null;
    out.push({ id: str(t.id), ids: [str(t.id), str(t.nodeId), str(settings.workflowNodeId)].filter(Boolean), settings, signal: (str(t.triggerType) || settings.triggerType) === SIGNAL_EVENT_TRIGGER });
  }
  return signalsOnly ? out.filter((t) => t.signal) : out;
}

/** Each signal trigger of a draft; null when they can't be read. */
export const signalTriggers = (graph: unknown, read: ReadJson) => draftTriggers(graph, read, true);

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
  /** It carries its own inputs instead of naming rows, or beside the run it reuses. */
  typed?: boolean;
  /** Those inputs, when they could be read. */
  inputs?: unknown;
  /** A person asked for it. Their own typed rows are their call. */
  human: boolean;
}
export interface TestRefusal { code: string; message: string; hint: string; retryable: boolean }

const HINT = "don't look for another way to run it. Mark the assertions that need it unverified, with this reason as the evidence, and go on. To make it testable, Build reaches every write only through a rules route on run_mode = live and sets run_mode to a fixed \"test\" in a merge step";
const unreadable = (what: string): TestRefusal => ({
  code: "made_event_unverifiable", retryable: true, message: `${what} can't be read, so whether this test would save or send something invented is unknown`, hint: "retry in a moment; if it keeps failing, mark what it would test unverified and go on",
});

/** Whether the play may have a signal trigger. Files that can't be read say it may. */
export function listensToSignal(f: Factory, play: PlayRef): boolean {
  const dir = playDir(f, play);
  if (existsSync(join(dir, MADE_EVENTS_FILE))) return true;
  try {
    return Object.values(snapshotOf(f, play)?.triggerSettings ?? {}).some((t) => t.triggerType === SIGNAL_EVENT_TRIGGER) || (loadPrereqs(dir)?.triggers ?? []).some((t) => t.type === SIGNAL_EVENT_TRIGGER);
  } catch {
    return true;
  }
}

/** What a row holds at a path; `without` is the answer for a path it lacks: empty for a row Clay lists, unknown for typed inputs. */
const givenBy = (inputs: unknown, without: null | undefined): Given => (path) => path.split(".").reduce<unknown>((v, k) => (isRecord(v) ? v[k] ?? without : without), inputs);

/**
 * Why a test may not run, or null. A row on a signal trigger that isn't a person's own event or a sample Greenware made
 * counts as an invented event on a real record, whoever typed it. So does a row or an input an agent typed on any other
 * trigger, on any play: it may name a real record and say anything about it.
 */
export function madeEventRefusal(f: Factory, play: PlayRef, call: TestCall, read: ReadJson): TestRefusal | null {
  const signalPlay = listensToSignal(f, play);
  // A person's own typed rows are their call, and a function's draft has no Gate A plan or trigger of its own.
  if (!signalPlay && (call.human || loadPlay(f, play).deliverable !== "workflow")) return null;
  const rec = loadMadeEvents(f, play);
  const made = rec ? [...rec.events, ...rec.earlier] : [];
  const readGraph = () => read(["workflows", "graph", "get", call.workflowId, "--mode", "full"]);
  if (call.nodeId !== undefined) return call.human && call.command !== "approvals approve" ? null : stepRefusal(f, play, call, readGraph(), made, draftFacts(f, play, read), signalPlay);

  const first = readGraph();
  // Nothing in it is known to write, whatever a row says: the usual draft of a play without a signal.
  if (!signalPlay && isRecord(first) && !draftWrites(first, null, draftFacts(f, play, read)).some((w) => KNOWN.has(w.kind))) return null;
  const triggers = draftTriggers(first, read, false);
  if (!triggers) return made.some((e) => e.recordId !== null) || !call.human ? unreadable("the draft") : null;
  const theirs = new Set([...signalEventRowIds(f, play.client, refString(play), f.config.clay), ...personRowIds(f, play.client, refString(play), f.config.clay)]);
  const samples = new Set(made.flatMap((e) => (e.recordId === null && e.rowId ? [e.rowId] : [])));
  const known = new Set(made.flatMap((e) => (e.recordId !== null && e.rowId ? [e.rowId] : [])));
  const sent: { trigger: DraftTrigger; sample: boolean; given?: Given }[] = [];
  for (const t of triggers) {
    if (call.typed) {
      sent.push({ trigger: t, sample: false, ...(call.inputs !== undefined ? { given: givenBy(call.inputs, undefined) } : {}) });
      continue;
    }
    const data = read(["workflows", "test-data", "list", call.workflowId, "--trigger", t.id]);
    if (!isRecord(data) || !Array.isArray(data.data)) {
      // Clay keeps no test rows for some triggers, and a call that names rows can't mean one of those.
      if (!t.signal && lacksTestDataset(str(t.settings.triggerType))) continue;
      return unreadable("the draft's test rows");
    }
    for (const r of list(data.data)) {
      const id = str(r.id);
      if ((call.rows && !call.rows.includes(id)) || theirs.has(id) || (!t.signal && isRealOrigin(str(r.origin)))) continue;
      const sample = samples.has(id);
      if (sample || !call.human || known.has(id) || str(r.label).startsWith(MADE_LABEL)) sent.push({ trigger: t, sample, given: givenBy(r.inputs, null) });
    }
  }
  if (!sent.length) return null;
  // Read again, last: the draft may have changed while its rows were read, and this is the one that runs.
  const graph = readGraph();
  if (!isRecord(graph)) return unreadable("the draft");
  const answers = new Map<string, unknown>();
  const once: ReadJson = (args) => {
    const key = args.join(" ");
    if (!answers.has(key)) answers.set(key, read(args));
    return answers.get(key);
  };
  const facts = draftFacts(f, play, once);
  for (const { trigger, sample, given } of sent) {
    if (trigger.signal) {
      const rule = eventRule(graph, trigger.ids, facts);
      if (rule.use === "records" || (rule.use === "sample" && sample)) continue;
      return { code: "made_event_write", retryable: false, hint: HINT, message: `${rule.why}. This test holds an event nobody observed${sample ? "" : " on a record that isn't Greenware's sample: the run could save an invented fact to a real person or company"}` };
    }
    // The row is read, so a route its own values close is closed. On a play without a signal only a known write counts:
    // its tests run on real records, and a lookup in a table function is an ordinary step of one.
    const worst = heaviest(draftWrites(graph, trigger.ids, facts, { ...(given ? { given } : {}) }).filter((w) => KNOWN.has(w.kind) || (signalPlay && NO_SAMPLE.has(w.kind))));
    if (worst) return { code: "made_event_write", retryable: false, hint: HINT, message: `${whyNot(worst)}. This test holds a row that an agent typed, so what it says may never have happened: the run could save or send it` };
  }
  return null;
}

/** A step test skips the routes before the step, so a write the draft holds off would still run. */
function stepRefusal(f: Factory, play: PlayRef, call: TestCall, graph: unknown, made: readonly MadeEvent[], facts: DraftFacts, signalPlay: boolean): TestRefusal | null {
  // On a play without a signal, a step test on a finished run's results holds a real record's facts.
  if (!signalPlay && !call.typed) return null;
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
  const draft: Draft = { byId: new Map(nodes.map((n) => [idOf(n), n])), triggers: new Set() };
  const writes = steps.flatMap((n) => writeOf(n, facts, (path) => (path.includes(".") ? undefined : fixedInput(n, path, draft)), []) ?? []);
  // Typed inputs are invented whichever run the call also names. Otherwise the reused run's row says whose facts these
  // are, and a run Greenware has no receipt for counts as a real record's.
  const row = !call.typed && call.sourceRun ? readLedger(f, play.client).calls.flatMap((c) => (c.play === refString(play) ? c.testRuns ?? [] : [])).find((r) => r.runId === call.sourceRun)?.rowId : undefined;
  if (row && signalEventRowIds(f, play.client, refString(play), f.config.clay).has(row)) return null;
  const sample = !!row && made.some((e) => e.rowId === row && e.recordId === null);
  const worst = heaviest(writes.filter((w) => (call.typed || !call.sourceRun ? KNOWN.has(w.kind) || (signalPlay && NO_SAMPLE.has(w.kind)) : sample ? NO_SAMPLE.has(w.kind) : true)));
  if (!worst) return null;
  return {
    code: "made_event_write", retryable: false, hint: HINT,
    message: `The step ${nameOf(worst)} ${worst.why}, and testing one step skips the routes that hold it off. ${call.typed || !call.sourceRun ? "The inputs were typed for this test" : "This play is tested on events nobody observed"}, so the test could save or send something that never happened`,
  };
}
