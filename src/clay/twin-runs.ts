import { AUDIENCE_LOOKUP, lookupAudiences, lookupByIssue } from "./audience-lookup.ts";
import { type CodeBudget, type HandlerCall, type HandlerOptions, type HandlerResult, runHandlers } from "./twin-code.ts";
import { fill, holds, mapped, namesIn, namesOf, readPath, type Variables } from "./twin-paths.ts";
import { nodeFacts } from "../core/golive.ts";
import { toolTypeProblem } from "../core/step-fields.ts";
import { actionReach, writesAudiences } from "./action-reach.ts";
import { handoffAnswer } from "./twin-crm.ts";
import { directoryAnswer } from "./twin-directory.ts";
import { companiesOf, deals, type EntityType, type FieldTypes, RECORDS, type TwinRecord, UnmodelledScope } from "./twin-records.ts";
import { isObject, outputProblem, pick, resultSchema, schemaOf, simulate, simulatedId } from "./twin-simulate.ts";
import { z } from "zod";

/**
 * Runs a draft's graph for simulated Clay and records every step: whether it ran, its inputs, output, error, credits
 * and, for a conditional, the branch it took. Conditions, references, Repeat and code nodes are computed; AI answers a
 * fixed simulated value; searches and enrichment answer from the companies and people the workspace holds
 * (twin-directory.ts), as a step that reads a record does; a write changes nothing. What is simulated says so, and so
 * does each step after it.
 *
 * Clay calls step payloads free-form and records no example of one, so these are the twin's own reading, each marked
 * ASSUMED where it is written: a Repeat's output (`{results: […]}`), a conditional's output, an agent without an output
 * schema (`{response}`), a trigger's output on a record row (its fields both at `$` and under `$.fields`).
 */

export type Node = Record<string, unknown> & { id: string; name: string; nodeType: string };
export interface Edge {
  id?: string;
  sourceNode: string;
  ruleId?: string;
  routeId?: string;
  transitionId?: string;
  isDefaultRoute?: boolean;
}

/** A step that saves to Audiences inside a function: where it is, by step ids, and the names of the calls on the way to it. */
const SaveInside = z.object({
  at: z.string(), name: z.string(), via: z.array(z.string()),
  ran: z.boolean(),
  /** It ran, and that proves nothing: why (see unprovenSave). */
  why: z.string().optional(),
});
const Entry = z.object({ index: z.number(), status: z.enum(["complete", "failed"]), input: z.unknown(), output: z.unknown(), error: z.string().optional(), credits: z.number() });
export const Step = z.object({
  nodeId: z.string(), name: z.string(), nodeType: z.string(),
  status: z.enum(["completed", "failed", "skipped"]),
  /** What a reader should know: the branch taken, what was simulated, a reference that led nowhere. */
  detail: z.string().optional(),
  inputs: z.record(z.string(), z.unknown()).nullable(),
  output: z.unknown(),
  error: z.string().optional(),
  /** Data credits: of every item, for a Repeat. A run costs the sum of its steps (runCost). */
  credits: z.number(),
  /** Action executions: one for a step, one per item for a Repeat, none for a step that did not run. */
  actions: z.number(),
  /** Edges a conditional opened, by their key; "*" is every edge. */
  route: z.string().optional(),
  /** Its answer is simulated, or it runs after a step whose answer is. */
  simulated: z.literal(true).optional(),
  /** Real Clay would fail this step, or one inside the function it calls, and simulated Clay let it pass: why. Verify counts no such step. */
  clayWouldFail: z.string().optional(),
  /**
   * It completed a save to an Audiences record that proves nothing, itself or inside the function it calls: it changed
   * nothing there (for every item of a Repeat), or what real Clay does with it is not recorded (for any item). Verify and
   * Gate B count no such save as tested.
   */
  unprovenSave: z.string().optional(),
  /** Every save to an Audiences record in the function it calls, those that didn't run included. Gate B lists the step until each has run in a test. */
  savesInside: z.array(SaveInside).optional(),
  /** A Repeat step's items. */
  entries: z.array(Entry).optional(),
});
export type Step = z.infer<typeof Step>;
type Entry = z.infer<typeof Entry>;
type SaveInside = z.infer<typeof SaveInside>;

export interface Claygent {
  agentType: string | null;
  prompt?: string;
  outputSchema?: unknown;
}

/** What the executor reads of a catalog action. */
export interface CatalogTool {
  actionKey: string;
  displayName: string;
  inputParameters: { name: string; required?: boolean; typeSettings?: { min?: number; max?: number; defaultValue?: unknown } }[];
  outputParameters: unknown[];
  /** For an action whose definition is recorded from Clay: the inputs it doesn't have, and the container its fields go in. */
  dropped?: (inputs: Record<string, unknown>) => string[];
  container?: string;
}

/** What the executor reads of the workspace around the graph. */
export interface World {
  root: string;
  nodes: Node[];
  triggerIds: string[];
  /** The fields a trigger's own inputSchema declares, by the trigger's node id. */
  declared: Record<string, string[]>;
  edges: (n: Node) => Edge[];
  onNodeFailure: string | null;
  budget: CodeBudget;
  python?: HandlerOptions["python"];
  creditsOf: (n: Node) => number;
  action: (packageId: string, actionKey: string) => CatalogTool | undefined;
  /** The display name of each field on people or companies, by id. */
  fieldNames: (entity: EntityType) => ReadonlyMap<string, string>;
  /** A saved audience by its ID, and the records its filter finds now. `members` throws UnmodelledScope when simulated Clay can't work that out. */
  audience: (id: string) => { entity: string; members: () => ReadonlySet<number> } | undefined;
  /** A table function of the catalog, by id. */
  tableFunction: (id: string) => { name: string; outputSchema?: unknown; columns?: unknown } | undefined;
  /** A workflow function: another draft of this twin, or one the catalog only describes. */
  workflowFunction: (id: string) => { world: World; outputs: Record<string, { sourceNodeId: string; path: string }> } | { outputSchema: unknown } | undefined;
  claygent: (id: string) => Claygent | undefined;
  /** The fields people or companies have in this workspace, by id, with their data type. */
  fieldTypes: (entity: EntityType) => FieldTypes;
  /** Saves fields on a person's or company's record, or on a new one (null), and returns its id. */
  saveRecord: (entity: EntityType, id: number | null, fields: TwinRecord["fields"]) => number;
  /** Notes a step that would have sent or written outside Clay had it been real. */
  sent: (call: { step: string; does: string; times: number }) => void;
}

/** One run to make. */
export interface Job {
  /** What is already known: the row its trigger hands on, by the trigger's node id. */
  outputs: Record<string, unknown>;
  /** A node test: the node it starts at, which runs whatever leads to it, and `--inputs`, which replace the node's own. */
  start?: {
    nodeId: string; given?: Record<string, unknown>;
    /** Of `given`, what `--inputs` typed. Set when the rest is what the source run recorded for the node. */
    typed?: Record<string, unknown>;
  };
  /** A node test's source run: its steps, whose outputs and routes stand for the nodes this run doesn't make. */
  saved?: Step[];
}
export interface Ran {
  steps: Step[];
  error?: string;
  /** The run failed because another tool turned a record down (see Outcome). */
  declined?: true;
  /** A step's answer was simulated, so what the run gives rests on one. */
  simulated?: true;
  /** The saves its steps made, as the step that calls this graph as a function tells them. */
  saves: Save[];
}

/** Functions calling functions: deeper than this the twin stops, as a function that calls itself would never end. */
const MAX_DEPTH = 5;
const OPEN = "*";
const DEFAULT = "default";
const NONE = "none";
const STILL_FAILS = "onNodeFailure continue_empty does not go past this: Clay's help says missing inputs, credits, account problems, misconfigured steps and Clay errors still fail the run (ASSUMED for a failure that could be one of those)";

/** On every step after a simulated one: a held company's name and size look like any other, so nothing else would say it. */
const BAD_SOURCE = "it reads a source run that real Clay would not have finished";
const WOULD_FAIL = "REAL CLAY WOULD FAIL THIS STEP";
const RESTS_ON = "after a simulated step: its values may come from a search, enrichment or AI answer that is not real";

export const isRepeat = (n: Record<string, unknown>) => n.listMode === true;
const quote = (names: string[]) => names.map((n) => `"${n}"`).join(", ");

/** The nodes in an order where each comes after what feeds it. Nodes on a loop come last: they never become ready. */
function ordered(world: World, only?: ReadonlySet<string>): { order: Node[]; looped: Set<string> } {
  const waiting = new Map(world.nodes.filter((n) => !only || only.has(n.id)).map((n) => [n.id, n]));
  const order: Node[] = [];
  for (let moved = true; moved && waiting.size; ) {
    moved = false;
    for (const [id, n] of waiting) {
      if (world.edges(n).some((e) => e.sourceNode !== id && waiting.has(e.sourceNode))) continue;
      waiting.delete(id);
      order.push(n);
      moved = true;
    }
  }
  return { order: [...order, ...waiting.values()], looped: new Set(waiting.keys()) };
}

/** The branch of a conditional an edge belongs to, by the id it carries, or the edge's own when it carries none. */
const branchOf = (e: Edge) => routeOf(e.ruleId ?? e.routeId ?? e.transitionId ?? e.id);
/** A step's route for a branch id. A rule may itself be called "none" or "default", which must not read as the twin's own marks. */
const routeOf = (id: string | undefined) => (id === OPEN || id === DEFAULT || id === NONE ? `branch:${id}` : id);

/** Which edges out of a step are open: all of an ordinary one's, the taken branch's of a conditional. */
function opens(step: Step | undefined, e: Edge): boolean {
  if (step?.status !== "completed") return false;
  if (step.route === undefined || step.route === OPEN) return true;
  if (step.route === DEFAULT) return e.isDefaultRoute === true;
  return step.route !== NONE && !e.isDefaultRoute && branchOf(e) === step.route;
}

/** What one step did, before it is recorded. */
interface Outcome {
  output?: unknown;
  error?: string;
  /**
   * The failure is another tool turning this record down. Clay's help (`workflows update --help`): under continue_empty
   * "missing inputs, credits, account problems, misconfigured steps, and Clay errors still fail the run". So a failure
   * fails the run unless it says it is this one kind. ASSUMED: that this is the kind Clay goes past.
   */
  declined?: true;
  notes?: string[];
  route?: string;
  /** The answer stands for one that another service or a model would give. */
  simulated?: true;
  /** Why real Clay would fail the step that simulated Clay completes. */
  clayWouldFail?: string;
  /** The saves to Audiences records it made: its own, or those inside the function it called. */
  saves?: Save[];
}
/** One try of a save to an Audiences record. */
interface Save {
  /** Which step made it: "" for the step itself, a path of step ids for one inside a function. */
  at: string;
  /** Why it changed nothing there. */
  nothing?: string;
  /** What Clay's help leaves open about it. */
  open?: string;
}
/**
 * Why these saves prove nothing, each step's judged apart: for any try whose outcome on real Clay isn't recorded, or
 * when no try of that step changed anything. So one blank item of a Repeat is fine, also inside a function.
 */
function unproven(saves: Save[]): string | undefined {
  const why = [...new Set(saves.map((s) => s.at))].flatMap((at) => {
    const tries = saves.filter((s) => s.at === at);
    const open = tries.flatMap((s) => s.open ?? []);
    const nothing = tries.flatMap((s) => s.nothing ?? []);
    return open.length ? open : nothing.length === tries.length ? nothing : [];
  });
  return why.length ? [...new Set(why)].join("; ") : undefined;
}
/** A node ready to run for one job (and one item of a Repeat): the inputs it resolved, and how to read more. */
interface Call {
  inputs: Record<string, unknown>;
  variables: Variables;
  item?: { value: unknown };
  notes: string[];
  /** Why the step can't start at all. */
  refused?: string;
  /** Inputs pinned to a field the trigger declares but this stored test row doesn't hold (a play's own `run_id`). */
  unsupplied: string[];
}

/** What a run costs: the sum of its steps. */
export const runCost = (steps: Step[]) => ({ data: steps.reduce((n, s) => n + s.credits, 0), action: steps.reduce((n, s) => n + s.actions, 0) });

/** Whether one of the tools nodeFacts lists writes to Audiences: an action, or a table function with such a column. */
function savesWith(world: World, tool: string): boolean {
  const action = /^clay_action:([^/]*)\/([^?]*)/.exec(tool);
  if (action) return writesAudiences(action[1]!, action[2]!);
  const table = /^clay_function:([^/]+)\//.exec(tool)?.[1];
  const columns = table ? world.tableFunction(table)?.columns : undefined;
  return Array.isArray(columns) && columns.some((c) => isObject(c) && isObject(c.settings) && writesAudiences(String(c.settings.actionPackageId), String(c.settings.actionKey)));
}
const isSave = (world: World, n: Node): boolean => (nodeFacts(n).tools ?? []).some((t) => savesWith(world, t));

/** Every step that saves to Audiences in the function a step calls, and in the functions called there, that its trigger leads to. */
function savesInside(world: World, call: Node, depth = 0): Omit<SaveInside, "ran" | "why">[] {
  const fn = call.nodeType === "subworkflow_call" ? world.workflowFunction(String(call.subworkflowId ?? "")) : undefined;
  if (!fn || "outputSchema" in fn || depth >= MAX_DEPTH) return [];
  const reached = new Set(fn.world.triggerIds);
  for (let before = -1; before !== reached.size; ) {
    before = reached.size;
    for (const n of fn.world.nodes) if (fn.world.edges(n).some((e) => reached.has(e.sourceNode))) reached.add(n.id);
  }
  return fn.world.nodes.filter((n) => reached.has(n.id)).flatMap((n) => [
    ...(isSave(fn.world, n) ? [{ at: n.id, name: n.name, via: [] }] : []),
    ...savesInside(fn.world, n, depth + 1).map((s) => ({ ...s, at: `${n.id}/${s.at}`, via: [n.name, ...s.via] })),
  ]);
}

/** The runs move through the graph together, so a code node starts one interpreter for all of them. */
export function runGraph(world: World, jobs: Job[], only?: ReadonlySet<string>, depth = 0): Ran[] {
  const { order, looped } = ordered(world, only);
  const names = new Map(world.nodes.map((n) => [n.id, n.name]));
  const runs = jobs.map((job) => {
    const saved = new Map((job.saved ?? []).map((s) => [s.nodeId, s]));
    const kept = [...saved.values()].filter((s) => s.status === "completed").map((s) => [s.nodeId, s.output]);
    return { job, saved, outputs: { ...Object.fromEntries(kept), ...job.outputs } as Record<string, unknown>, steps: new Map<string, Step>(), saves: [] as Save[], error: undefined as string | undefined, declined: false, simulated: new Set([...saved.values()].filter((s) => s.simulated).map((s) => s.nodeId)) };
  });
  type Run = (typeof runs)[number];
  /** Each run's saved steps that real Clay would not have completed, and why: one it would fail, and what follows from it. */
  const unreal = new Map(runs.map((run) => {
    const why = new Map<string, string>();
    for (const s of run.saved.values()) {
      const node = world.nodes.find((x) => x.id === s.nodeId);
      const from = s.clayWouldFail ?? (node ? world.edges(node).map((e) => why.get(e.sourceNode)).find((x) => x !== undefined) : undefined);
      if (from !== undefined) why.set(s.nodeId, from);
    }
    return [run, why] as const;
  }));

  for (const n of order) {
    const skip = (run: Run, detail: string) =>
      run.steps.set(n.id, { nodeId: n.id, name: n.name, nodeType: n.nodeType, status: "skipped", detail, inputs: null, output: null, credits: 0, actions: 0 });
    const ready: { run: Run; calls: Call[]; items?: unknown[]; reads: Set<string> }[] = [];
    for (const run of runs) {
      if (run.error !== undefined) {
        skip(run, "the run had already failed");
        continue;
      }
      const from = (e: Edge) => run.steps.get(e.sourceNode) ?? run.saved.get(e.sourceNode);
      // A step that failed in a run still going is one onNodeFailure continues past, so what follows it runs.
      const continued = (e: Edge) => run.steps.get(e.sourceNode)?.status === "failed";
      const open = run.job.start?.nodeId === n.id || world.edges(n).some((e) => continued(e) || (from(e) ? opens(from(e), e) : world.triggerIds.includes(e.sourceNode) && Object.hasOwn(run.outputs, e.sourceNode)));
      if (looped.has(n.id)) skip(run, "the step is on a loop, which simulated Clay does not run");
      else if (!open) skip(run, "no branch the run took leads here");
      else ready.push({ run, ...prepare(world, n, run.outputs, run.job.start?.nodeId === n.id ? run.job.start.given : undefined) });
    }
    const outcomes = execute(world, n, ready.flatMap((r) => r.calls), depth);
    let at = 0;
    for (const { run, calls, items, reads } of ready) {
      const mine = outcomes.slice(at, (at += calls.length));
      const step = items ? repeated(world, n, calls, mine, items) : single(world, n, calls[0]!, mine[0]!);
      const wouldFail = [...new Set(mine.flatMap((o) => o.clayWouldFail ?? []))];
      // Under ignore_errors real Clay leaves out the items it fails, and the step fails only when none is left.
      const leavesOut = items !== undefined && goesOn(n, mine);
      if (wouldFail.length && !leavesOut) step.clayWouldFail = wouldFail.join("; ");
      // A save of an item real Clay leaves out is no proof that the save works.
      const saves = mine.flatMap((o) => (o.saves ?? []).filter((s) => s.nothing !== undefined || s.open !== undefined || !(leavesOut && o.clayWouldFail !== undefined)));
      const unprovenSave = unproven(saves);
      if (unprovenSave !== undefined) step.unprovenSave = unprovenSave;
      const held = savesInside(world, n).map((s): SaveInside => {
        const tries = saves.filter((x) => x.at === s.at);
        const why = unproven(tries);
        return { ...s, ran: tries.length > 0, ...(why === undefined ? {} : { why }) };
      });
      if (held.length) step.savesInside = held;
      const inside = (what: string | undefined) => what && `inside the function: ${n.name}: ${what}`;
      run.saves.push(...saves.map((s) => ({ at: s.at ? `${n.id}/${s.at}` : n.id, nothing: inside(s.nothing), open: inside(s.open) })));
      // Inputs the source run recorded came from the same steps the node reads now.
      const { start } = run.job;
      if (start?.nodeId === n.id && start.typed) for (const id of prepare(world, n, run.outputs, start.typed).reads) reads.add(id);
      const why = [...reads].map((id) => (run.steps.has(id) ? undefined : unreal.get(run)!.get(id))).find((x) => x !== undefined) ?? (start?.nodeId === n.id && reuses(n, run.saved.get(n.id), start.typed) ? unreal.get(run)!.get(n.id) : undefined);
      const rests = why === undefined ? [] : [why.includes(BAD_SOURCE) ? why : `${BAD_SOURCE}: ${why}`];
      if (rests.length) {
        step.clayWouldFail = [step.clayWouldFail, ...rests].filter(Boolean).join("; ");
        step.detail = [step.detail, ...rests].filter(Boolean).join("; ");
      }
      const own = mine.some((o) => o.simulated);
      if (own || [...world.edges(n).map((e) => e.sourceNode), ...reads].some((id) => run.simulated.has(id))) {
        run.simulated.add(n.id);
        step.simulated = true;
        if (!own) step.detail = [step.detail, RESTS_ON].filter(Boolean).join("; ");
      }
      const declined = step.status === "failed" && mine.every((o) => o.error === undefined || o.declined);
      if (step.status === "failed" && world.onNodeFailure === "continue_empty" && ["tool", "subworkflow_call"].includes(n.nodeType)) {
        // The step shows its failure either way; past a refusal, the run goes on with nothing from it.
        step.detail = [step.detail, declined ? "the workflow continues with an empty output (onNodeFailure continue_empty; ASSUMED for a record the other tool refuses)" : STILL_FAILS].filter(Boolean).join("; ");
        if (declined) {
          run.steps.set(n.id, step);
          run.outputs[n.id] = {};
          continue;
        }
      }
      run.steps.set(n.id, step);
      if (step.status === "failed") {
        run.error = `${n.name}: ${step.error}`;
        run.declined = declined;
      } else run.outputs[n.id] = step.output;
    }
  }
  return runs.map((r) => ({ steps: [...r.steps.values()], saves: r.saves, ...(r.error === undefined ? {} : { error: r.error }), ...(r.declined ? { declined: true as const } : {}), ...(r.simulated.size ? { simulated: true as const } : {}) }));

  /** The node's inputs for one run: once, or once per item of a Repeat. */
  function prepare(w: World, n: Node, outputs: Record<string, unknown>, given?: Record<string, unknown>): { calls: Call[]; items?: unknown[]; reads: Set<string> } {
    const shared: string[] = [];
    const blank: string[] = [];
    const unsupplied: string[] = [];
    /** The steps it takes a value from: a pin can name one that no edge leads from. */
    const reads = new Set<string>();
    const read = (nodeId: string, path: string) => {
      reads.add(nodeId);
      return readPath(outputs[nodeId], path);
    };
    const pinned: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(schemaOf(n.inputSchema).properties)) {
      if (given && Object.hasOwn(given, name)) pinned[name] = given[name];
      else if (typeof field.sourceNodeId === "string") {
        pinned[name] = read(field.sourceNodeId, String(field.sourcePath ?? "$"));
        if (pinned[name] === undefined && w.declared[field.sourceNodeId]?.some((f) => `$.${f}` === field.sourcePath)) unsupplied.push(name);
        if (pinned[name] === undefined && !given) blank.push(`"${name}" (${String(field.sourcePath ?? "$")} of ${names.get(field.sourceNodeId) ?? (w.triggerIds.includes(field.sourceNodeId) ? "the trigger" : field.sourceNodeId)})`);
      }
    }
    if (blank.length) shared.push(`empty input${blank.length > 1 ? "s" : ""}: ${blank.join(", ")}`);
    // A name the node never pinned: the nearest step above that has it (ASSUMED: Clay's own lookup is not recorded).
    const above = new Map<string, unknown>();
    const nearest = (name: string): unknown => {
      if (above.has(name)) return above.get(name);
      const seen = new Set([n.id]);
      let level = [n.id];
      let found: unknown;
      while (level.length && found === undefined) {
        const parents = level.flatMap((id) => (w.nodes.find((x) => x.id === id) ? w.edges(w.nodes.find((x) => x.id === id)!) : []).map((e) => e.sourceNode)).filter((id) => !seen.has(id));
        for (const id of parents) {
          seen.add(id);
          const out = outputs[id];
          for (const place of isObject(out) ? [out, out.result, out.fields] : []) if (found === undefined && isObject(place) && Object.hasOwn(place, name)) {
            found = place[name];
            reads.add(id);
          }
        }
        level = parents;
      }
      above.set(name, found);
      return found;
    };
    const variables: Variables = (name) => (given && Object.hasOwn(given, name) ? given[name] : Object.hasOwn(pinned, name) ? pinned[name] : nearest(name));

    const mapping = mappingOf(n);
    const referred = [...Object.values(mapping).flatMap(namesOf), ...(typeof n.agentPrompt === "string" ? namesIn(n.agentPrompt) : [])];
    const unpinned = [...new Set(referred)].filter((name) => !Object.hasOwn(pinned, name) && !(given && Object.hasOwn(given, name)));
    const missing = unpinned.filter((name) => nearest(name) === undefined);
    if (missing.length && !given) shared.push(`${quote(missing)} ${missing.length > 1 ? "have" : "has"} no value: nothing above has a field of that name`);
    const call = (item?: { value: unknown }): Call => {
      const inputs: Record<string, unknown> = n.nodeType === "tool" || n.nodeType === "merge" ? {} : { ...pinned };
      for (const name of n.nodeType === "agent" ? unpinned : []) inputs[name] = nearest(name);
      for (const [key, m] of Object.entries(mapping)) inputs[key] = given && Object.hasOwn(given, key) ? given[key] : mapped(m, variables, item?.value, read);
      if (n.nodeType === "tool" && !Object.keys(mapping).length) Object.assign(inputs, pinned);
      return { inputs: { ...inputs, ...given }, variables, notes: [...shared], unsupplied, ...(item ? { item } : {}) };
    };
    if (!isRepeat(n)) return { calls: [call()], reads };
    const ref = isObject(n.listEntriesRef) ? n.listEntriesRef : undefined;
    const list = given && Array.isArray(given.entries) ? given.entries : ref ? read(String(ref.sourceNodeId), String(ref.path ?? "$")) : variables("entries");
    if (!Array.isArray(list)) {
      const why = ref ? `the list to repeat over, ${String(ref.path ?? "$")} of ${names.get(String(ref.sourceNodeId)) ?? String(ref.sourceNodeId)}, is not a list` : 'the step has no listEntriesRef and no "entries" list to repeat over';
      return { calls: [{ inputs: {}, variables, notes: [], unsupplied, refused: why }], reads };
    }
    return { calls: list.map((value) => call({ value })), items: list, reads };
  }
}

function single(world: World, n: Node, call: Call, o: Outcome): Step {
  const notes = [...(o.notes ?? []), ...call.notes];
  return {
    nodeId: n.id, name: n.name, nodeType: n.nodeType, status: o.error === undefined ? "completed" : "failed",
    ...(notes.length ? { detail: notes.join("; ") } : {}), inputs: call.inputs, output: o.output ?? null, ...(o.error === undefined ? {} : { error: o.error }),
    ...(call.refused === undefined ? { credits: world.creditsOf(n), actions: 1 } : { credits: 0, actions: 0 }), ...(o.route === undefined ? {} : { route: o.route }),
  };
}

/** What a tool or merge step's inputs are set to. */
function mappingOf(n: Node): Record<string, unknown> {
  const tool = Array.isArray(n.tools) && n.tools.length === 1 && isObject(n.tools[0]) ? n.tools[0] : undefined;
  const config = n.nodeType === "merge" ? n.mergeInputMappingConfig : (tool?.inputMappingConfig ?? n.inputMappingConfig);
  return isObject(config) ? config : {};
}

/** Whether a mapping gives the same value in every run: it names no step, field or item. */
const isFixed = (mapping: unknown): boolean => isObject(mapping) && mapping.type === "static";

/**
 * Whether a node test takes any input as the source run recorded it, not as `--inputs` typed it. That run can be a test
 * of the node alone, with none of the steps its values came from. A setting the step itself fixes (`limit: 3`) comes from
 * the draft, not from that run.
 */
function reuses(n: Node, recorded: Step | undefined, typed: Record<string, unknown> = {}): boolean {
  if (!recorded) return false;
  // An empty input isn't in the record. A tool records its fields, not its pins.
  const pinned = ["tool", "merge"].includes(n.nodeType) ? [] : Object.entries(schemaOf(n.inputSchema).properties).flatMap(([name, field]) => (typeof field.sourceNodeId === "string" ? [name] : []));
  const mapping = mappingOf(n);
  return [...Object.keys(isObject(recorded.inputs) ? recorded.inputs : {}), ...pinned].some((name) => !Object.hasOwn(typed, name) && !(Object.hasOwn(mapping, name) && isFixed(mapping[name])));
}

/** Whether a Repeat goes on without the items that fail, on real Clay too: it ignores errors, and at least one item is sound. */
const goesOn = (n: Node, outcomes: readonly Outcome[]): boolean => n.listFailureMode === "ignore_errors" && outcomes.some((o) => o.clayWouldFail === undefined && o.error === undefined);

function repeated(world: World, n: Node, calls: Call[], ran: Outcome[], items: unknown[]): Step {
  // An item real Clay would fail is left out like any other that fails, so the next step counts what it would there.
  const outcomes = goesOn(n, ran) ? ran.map((o) => (o.error === undefined && o.clayWouldFail !== undefined ? { ...o, output: null, error: o.clayWouldFail } : o)) : ran;
  const credits = world.creditsOf(n);
  const entries: Entry[] = outcomes.map((o, index) => ({
    index, status: o.error === undefined ? "complete" : "failed", input: { ...calls[index]!.inputs, item: items[index] },
    output: o.output ?? null, ...(o.error === undefined ? {} : { error: o.error }), credits,
  }));
  const failed = entries.filter((e) => e.status === "failed");
  const ignore = n.listFailureMode === "ignore_errors";
  const fails = failed.length > 0 && (!ignore || failed.length === entries.length);
  const notes = [...new Set([...outcomes.flatMap((o) => o.notes ?? []), ...calls.flatMap((c) => c.notes)]), ...(failed.length && !fails ? [`${failed.length} of ${entries.length} items failed and were left out (listFailureMode ignore_errors)`] : [])];
  return {
    nodeId: n.id, name: n.name, nodeType: n.nodeType, status: fails ? "failed" : "completed", ...(notes.length ? { detail: notes.join("; ") } : {}),
    inputs: { entries: items },
    // ASSUMED: the shape of a Repeat's whole output. Its items keep their order; failed ones are left out.
    output: fails ? null : { results: entries.filter((e) => e.status === "complete").map((e) => e.output) },
    ...(fails ? { error: `${failed.length} of ${entries.length} items failed; the first: ${failed[0]!.error}` } : {}),
    credits: credits * entries.length, actions: entries.length, entries,
  };
}

function execute(world: World, n: Node, calls: Call[], depth: number): Outcome[] {
  if (!calls.length) return [];
  if (calls.some((c) => c.refused !== undefined)) {
    const rest = execute(world, n, calls.filter((c) => c.refused === undefined), depth);
    return calls.map((c) => (c.refused === undefined ? rest.shift()! : { error: c.refused }));
  }
  for (const does of outsideCalls(world, n)) world.sent({ step: n.name, does, times: calls.length });
  switch (n.nodeType) {
    case "code": return code(world, n, calls);
    case "conditional": return conditional(world, n, calls);
    case "agent": return calls.map((c) => agent(world, n, c));
    case "tool": return calls.map((c) => {
      const o = tool(world, n, c);
      // A write to Audiences that nothing here judges, such as an activity: it ran, which is all there is to say.
      return o.saves || o.error !== undefined || !isSave(world, n) ? o : { ...o, saves: [{ at: "" }] };
    });
    case "subworkflow_call": return workflowFunction(world, String(n.subworkflowId ?? ""), calls, depth);
    case "merge": return calls.map((c) => {
      const why = outputProblem(n.outputSchema, c.inputs);
      return why ? { error: why } : { output: c.inputs };
    });
    case "delay": return calls.map(() => ({ output: {}, notes: ["simulated: the run did not wait"] }));
  }
  // A Return node hands on what it was given; a node type the twin has no model of does the same, and says so.
  if (/return|output/i.test(n.nodeType)) return calls.map((c) => ({ output: c.inputs }));
  return calls.map((c) => ({ output: isObject(n.outputSchema) ? simulate(n.outputSchema, [n.nodeType, c.inputs]) : c.inputs, notes: [`simulated Clay does not model a ${n.nodeType} node: its output is made up`], simulated: true }));
}

const handlers = (world: World, text: string, calls: Call[]): HandlerResult[] =>
  runHandlers({ root: world.root, code: text, budget: world.budget, ...(world.python === null ? { python: null } : {}), calls: calls.map((c): HandlerCall => ({ inputs: c.inputs, ...(c.item ? { item: c.item } : {}) })) });
const printed = (r: HandlerResult) => (r.print ? [`printed: ${r.print.trim().slice(0, 500)}`] : []);

function code(world: World, n: Node, calls: Call[]): Outcome[] {
  if (typeof n.code !== "string" || !n.code.trim()) {
    // What a node still being sketched did before runs recorded steps; whether Clay fails it is not recorded.
    return calls.map(() => ({ output: {}, notes: ["the node has no code yet, so nothing ran and its output is empty"] }));
  }
  const declared = isObject(n.inputSchema);
  return handlers(world, n.code, calls).map((r, i) => {
    if (!r.ok) return { error: r.error ?? "the code failed", notes: printed(r) };
    const why = outputProblem(n.outputSchema, r.output);
    if (!why) return { output: r.output, notes: printed(r) };
    // Two blanks are the twin's test data's doing, not the code's: a node that declares no inputs, and a field only a live
    // run is given. The step completes, and says that Clay would refuse this output.
    const { unsupplied } = calls[i]!;
    const cause = !declared ? "the node declares no inputs, so its code reads only blanks" : unsupplied.length ? `the trigger declares ${quote(unsupplied)} but this test row does not hold ${unsupplied.length > 1 ? "them" : "it"}` : undefined;
    if (cause && outputProblem(n.outputSchema, r.output, true) === null) {
      const clayWouldFail = `${WOULD_FAIL}: ${why}. Simulated Clay lets it pass because ${cause}`;
      return { output: r.output, notes: [...printed(r), clayWouldFail], clayWouldFail };
    }
    return { output: r.output, error: why, notes: printed(r) };
  });
}

function conditional(world: World, n: Node, calls: Call[]): Outcome[] {
  const leads = (route: string) => {
    const open = { status: "completed", route } as Step;
    return world.nodes.filter((m) => world.edges(m).some((e) => e.sourceNode === n.id && opens(open, e))).map((m) => m.name);
  };
  // ASSUMED: a conditional's output. The branch is also in the step's detail.
  const took = (route: string, label: string, notes: string[] = [], simulated = false): Outcome => {
    const to = leads(route);
    if (route === DEFAULT && !to.length) return { error: "no default route connected", notes };
    return { route, output: { branchId: route.replace(/^branch:/, ""), branchName: label, nextNodes: to }, notes: [`took ${route === DEFAULT ? "the default branch" : `branch "${label}"`} to ${to.length ? quote(to) : "nothing: no edge leaves it"}`, ...notes], ...(simulated ? { simulated: true } : {}) };
  };
  const rules = isObject(n.rulesConditionalConfig) && Array.isArray(n.rulesConditionalConfig.rules) ? (n.rulesConditionalConfig.rules as Record<string, unknown>[]) : undefined;
  const routes = isObject(n.agentConditionalConfig) && Array.isArray(n.agentConditionalConfig.routes) ? (n.agentConditionalConfig.routes as Record<string, unknown>[]) : undefined;
  if (n.conditionalMode === "code" && typeof n.code === "string") {
    return handlers(world, n.code, calls).map((r) => {
      if (!r.ok) return { error: r.error ?? "the code failed", notes: printed(r) };
      if (!r.transition) return took(DEFAULT, "default", printed(r));
      const { node, branch } = r.transition;
      const branches = world.nodes.flatMap((m) => world.edges(m).filter((e) => e.sourceNode === n.id).map((e) => ({ to: m.name, route: e.isDefaultRoute ? DEFAULT : String(branchOf(e)), given: e.ruleId ?? e.routeId ?? e.transitionId })));
      const hits = branches.filter((b) => b.to === node && (branch === null || b.given === branch));
      if (hits.length === 1) return took(hits[0]!.route, node, printed(r));
      // Following no edge would end the run with every later step skipped, as if that had been decided.
      const asked = `transition_to(${[node, ...(branch === null ? [] : [branch])].map((x) => JSON.stringify(x)).join(", ")})`;
      const there = branches.map((b) => `${JSON.stringify(b.to)} (${b.route === DEFAULT ? DEFAULT : b.given === undefined ? "no branch id" : JSON.stringify(b.given)})`).join(", ");
      return { error: `${asked} matches ${hits.length ? `${hits.length} branches` : "no branch"} of this step. Its branches: ${there || "none, no edge leaves it"}`, notes: printed(r) };
    });
  }
  if (n.conditionalMode === "agentic" && routes?.length) {
    return calls.map((c) => {
      const route = pick(routes, [n.agentConditionalConfig, c.inputs])!;
      return took(routeOf(String(route.id))!, String(route.name ?? route.id), ["the choice is simulated: no model ran"], true);
    });
  }
  if (!rules) {
    // Before runs recorded steps, every branch ran. Drafts whose conditional has no configuration keep that, said out loud.
    return calls.map(() => ({ route: OPEN, output: { branchId: null, branchName: null, nextNodes: leads(OPEN) }, notes: ["this conditional has no rules, so nothing was decided: simulated Clay followed EVERY branch, which real Clay does not. Add rulesConditionalConfig.rules"] }));
  }
  const stops = !!(n.rulesConditionalConfig as Record<string, unknown>).endRunOnNoMatch;
  return calls.map((c) => {
    try {
      const unread = [...new Set(rules.flatMap((r) => fieldsRead(r.condition)))].filter((f) => !Object.hasOwn(c.inputs, f));
      const notes = unread.length ? [`its rules read ${quote(unread)}, which the node's inputSchema does not pin, so ${unread.length > 1 ? "they are" : "it is"} empty`] : [];
      const hit = rules.find((r) => holds(r.condition, c.inputs, c.variables));
      if (hit) return took(routeOf(String(hit.id))!, String(hit.name ?? hit.id), notes);
      if (stops) return { route: NONE, output: { branchId: null, branchName: null, nextNodes: [] }, notes: ["no rule matched, so the run ends here (endRunOnNoMatch)", ...notes] };
      return took(DEFAULT, "default", notes);
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
}

function fieldsRead(condition: unknown): string[] {
  if (!isObject(condition)) return [];
  if (Array.isArray(condition.items)) return condition.items.flatMap(fieldsRead);
  return [String(Array.isArray(condition.dataPath) ? condition.dataPath[0] : condition.dataPath)];
}

type Fields = Record<string, unknown>;
const companyOf = (domain: unknown) => (typeof domain === "string" ? RECORDS.companies.find((r) => r.fields.domain === domain.trim().toLowerCase()) : undefined);
/** A company's deals, the won one first, then the latest closed. */
const dealsOf = (companyId: number) => deals().filter((d) => d.companyId === companyId)
  .sort((a, b) => Number(b.fields.is_won) - Number(a.fields.is_won) || String(b.fields.close_date).localeCompare(String(a.fields.close_date)));

/** The stored value an account agent's output field names (`deal_owner` reads the deal's owner_id); undefined when none does. */
function storedValue(name: string, company: Fields, dealFields: Fields[]): { value: unknown } | undefined {
  const key = name.toLowerCase();
  const own = [key, key.replace(/^(?:company|account)_/, ""), `org_${key.replace(/^(?:company|account)_/, "")}`].find((k) => Object.hasOwn(company, k));
  if (own) return { value: company[own] };
  const bare = key.replace(/^(?:deal|opportunity|opp)_/, "");
  const known = deals()[0]!.fields;
  const owner = /(?:^|_)owner(?:_id)?$/.test(key);
  // Deals without an owner have none to give. Asked for the account's, it is the company's own.
  if (owner && !Object.hasOwn(known, "owner_id")) {
    const at = /^(?:deal|opportunity|opp)_/.test(key) ? undefined : Object.keys(company).find((k) => /_owner_id$/.test(k));
    return { value: at ? company[at] : null };
  }
  const field = owner ? "owner_id" : [key, bare, `${bare}_id`, `is_${bare}`, `opportunity_${bare}`].find((k) => Object.hasOwn(known, k));
  return field ? { value: dealFields[0]?.[field] ?? null } : undefined;
}

function agent(world: World, n: Node, c: Call): Outcome {
  const linked = typeof n.agentClaygentId === "string" ? world.claygent(n.agentClaygentId) : undefined;
  const schema = n.outputSchema ?? linked?.outputSchema;
  const prompt = typeof n.agentPrompt === "string" ? n.agentPrompt : linked?.prompt;
  const asked = prompt === undefined ? null : fill(prompt, c.variables, c.item?.value);
  const fields = schemaOf(schema).properties;
  // ASSUMED: the output of an agent with no output schema.
  const shaped = simulate(Object.keys(fields).length ? schema : { response: "string" }, [asked, c.inputs, c.item?.value ?? null]);
  if (n.agentType !== "account" && linked?.agentType !== "account") return { output: shaped, notes: ["simulated answer: no model ran"], simulated: true };
  const id = c.inputs.accountId;
  const company = RECORDS.companies.find((r) => r.id === Number(id));
  if (id === undefined || id === null || id === "" || !company) return { error: `accountId ${id === undefined ? "has no value" : JSON.stringify(id)}${id === undefined ? "" : " is not a company in this workspace"}: the account agent needs the numeric Audiences account id` };
  const held = dealsOf(company.id).map((d) => d.fields);
  const read: string[] = [];
  for (const name of Object.keys(fields)) {
    const stored = storedValue(name, company.fields, held);
    if (!stored) continue;
    shaped[name] = stored.value;
    read.push(name);
  }
  return { output: shaped, notes: [`${read.length ? `${quote(read)} read from company ${company.id} and its ${held.length} stored deal${held.length === 1 ? "" : "s"}; ` : ""}anything else is a simulated answer: no model ran`], simulated: true };
}

/** What a step would send or write outside Clay when it runs, whatever led to it: only known writes, never an AI step that might. */
function outsideCalls(world: World, n: Node): string[] {
  const isOutside = (pkg: unknown, key: unknown) => key !== "use-ai" && actionReach(String(pkg), String(key)).reach === "outside";
  return (nodeFacts(n).tools ?? []).flatMap((tool) => {
    if (tool === "message" || tool === "rep_task") return [tool];
    const table = /^clay_function:([^/]+)\//.exec(tool)?.[1];
    if (table) {
      const columns = world.tableFunction(table)?.columns;
      return (Array.isArray(columns) ? columns : []).flatMap((c) => (isObject(c) && c.type === "action" && isObject(c.settings) && isOutside(c.settings.actionPackageId, c.settings.actionKey) ? [`${table}: ${String(c.settings.actionKey)}`] : []));
    }
    const action = /^clay_action:([^/]*)\/([^?]*)/.exec(tool);
    return action && isOutside(action[1], action[2]) ? [action[2]!] : [];
  });
}

const NOTHING_SENT = "simulated: nothing was sent or changed";

function tool(world: World, n: Node, c: Call): Outcome {
  if (isObject(n.message)) return message(n.message, c);
  if (isObject(n.repTask)) return { output: { success: true, result: simulate({ taskId: "string", status: "string", created: "boolean", assigneeUserId: "string", dueAt: "date" }, [n.repTask, c.inputs]) }, notes: ["simulated: no task was created"] };
  const t = Array.isArray(n.tools) && n.tools.length === 1 && isObject(n.tools[0]) ? n.tools[0] : undefined;
  if (!t) return { error: "the tool node needs exactly one tools entry" };
  const done = (result: unknown, note: string): Outcome => ({ output: { success: true, result }, notes: [note] });
  if (t.toolType === "clay_function") {
    const fn = world.tableFunction(String(t.tableId));
    if (!fn) return { error: `function ${String(t.tableId)} does not exist` };
    if (t.tableId === "function:t_suppress") {
      const company = companyOf(c.inputs.domain);
      const held = company ? dealsOf(company.id) : [];
      const reason = held.some((d) => d.fields.is_won) ? "customer" : held.some((d) => !d.fields.is_closed) ? "open_opportunity" : "none";
      return done({ suppressed: reason !== "none", reason }, `answered from the ${held.length} stored deals of ${JSON.stringify(c.inputs.domain ?? null)}`);
    }
    return { ...done(simulate(fn.outputSchema, [fn.name, c.inputs]), "simulated result: the function did not run"), simulated: true };
  }
  // ASSUMED: Clay runs only the two types its documentation names (its answer to another isn't recorded).
  if (t.toolType !== "clay_action") return { error: `the tool node ${toolTypeProblem(t) ?? "has a tools entry of an unknown type"}` };
  const action = world.action(String(t.actionPackageId), String(t.actionKey));
  if (!action) return { error: `${String(t.actionPackageId)}/${String(t.actionKey)} is not in the workspace catalog` };
  if (/^(?:upsert|update)-audiences-record$/.test(action.actionKey)) return audienceWrite(world, c.inputs, done);
  if (action.actionKey === "lookup-audiences-record") {
    const entity: EntityType = /contact|people|person/i.test(String(c.inputs.entity_type ?? "")) ? "people" : "companies";
    const domain = String(c.inputs.domain ?? "").trim().toLowerCase();
    const hits = domain ? RECORDS[entity].filter((r) => (entity === "people" ? r.fields.company_domain : r.fields.domain) === domain) : [];
    const records = hits.map((r) => ({ fields: { id: r.id, ...r.fields } }));
    // `found` and `record` are the catalog's outputs; `records[]` is where the mechanics reference (4.4) reads them.
    return done({ found: hits.length > 0, record: records[0] ?? null, records }, `read from this workspace's stored ${entity}`);
  }
  if (action.actionKey === "use-ai" && c.inputs.useCase === "decision") return { ...classify(c, done), simulated: true };
  if (action.actionKey === AUDIENCE_LOOKUP.key) return recordedAction(world, action, action.dropped ?? (() => []), c, isObject(t.inputMappingConfig) ? t.inputMappingConfig : {});
  if (action.dropped) return recordedAction(world, action, action.dropped, c);
  return fromDirectory(action, c.inputs) ?? { ...done(simulate(resultSchema(action.outputParameters), [action.actionKey, c.inputs, c.item?.value ?? null]), didNotRun(action)), simulated: true };
}
const didNotRun = (action: CatalogTool) => `simulated result: ${action.displayName} did not run`;

/** A search or enrichment step, answered from the companies and people this workspace holds. */
function fromDirectory(action: CatalogTool, inputs: Fields, notes: string[] = []): Outcome | undefined {
  const found = directoryAnswer(action.actionKey, inputs);
  return found && { output: { success: true, result: found.result, simulatorAssumption: action.outputParameters.length ? found.assumed : `${found.assumed}. ${UNDECLARED}` }, notes: [`${didNotRun(action)}; ${found.note}`, ...notes], simulated: true };
}
const UNDECLARED = "Clay declares no output for this action, so this shape is the simulator's own. Read the real paths from `runs steps` of a test in the client's workspace";

/** An action whose definition is recorded from Clay (twin-crm.ts says what else is recorded of it). */
function recordedAction(world: World, action: CatalogTool, droppedOf: (inputs: Fields) => string[], c: Call, mapping: Fields = {}): Outcome {
  const dropped = droppedOf(c.inputs);
  const inputs = Object.fromEntries(Object.entries(c.inputs).filter(([k]) => !dropped.includes(k)));
  const notes = dropped.length ? [`${quote(dropped)} ${dropped.length > 1 ? "are" : "is"} not an input of ${action.actionKey}, so Clay drops ${dropped.length > 1 ? "them" : "it"}${action.container ? `: bind a field as ${action.container}|<field>` : ""}`] : [];
  const empty = action.inputParameters.filter((p) => p.required && (inputs[p.name] === undefined || inputs[p.name] === null || inputs[p.name] === "")).map((p) => p.name);
  // ASSUMED: Clay stops a step whose required input is empty. Passing it on could search for, or write, a blank.
  if (empty.length) return { error: `the required input${empty.length > 1 ? "s" : ""} ${quote(empty)} of ${action.actionKey} ${empty.length > 1 ? "are" : "is"} empty`, notes };
  if (action.actionKey === AUDIENCE_LOOKUP.key) {
    const found = audienceLookup(world, action, inputs, mapping);
    return { ...found, notes: [...(found.notes ?? []), ...notes] };
  }
  const answer = handoffAnswer(action.actionKey, inputs);
  if (answer?.error !== undefined) return { error: answer.error, ...(answer.declined ? { declined: true } : {}), notes: [answer.note, ...notes] };
  if (answer) return { output: { success: true, result: answer.result, ...(answer.assumed ? { simulatorAssumption: answer.assumed } : {}) }, notes: [answer.note, ...notes] };
  const held = fromDirectory(action, inputs, notes);
  if (held) return held;
  if (action.actionKey === "outreach-create-task") {
    const odd = ["subject_id", "owner_id"].filter((k) => !(Number(inputs[k]) >= 1));
    if (odd.length) return { error: `${quote(odd)} must be a number: Outreach's own id, not an email or a CRM id`, notes: [NOTHING_SENT, ...notes] };
  }
  const result = simulate(resultSchema(action.outputParameters), [action.actionKey, inputs, c.item?.value ?? null]);
  return { output: { success: true, result }, notes: [action.actionKey === "outreach-create-task" ? NOTHING_SENT : didNotRun(action), ...notes], simulated: true };
}

/** What a lookup in Audiences answers rests on Clay's published skills, not on a run anybody has seen. */
const LOOKUP_ASSUMED = "Clay declares no output for this lookup, and no real run of it is recorded. Its published skills say that it returns `records`, each with `fields` by display name and an `id`, that every field given has to match, and that no match is an empty list. The rest is the simulator's own: it refuses a call that doesn't list its fields in fields|fieldsToFilterBy, a blank value finds nobody, capitals and spaces around a value don't count, every record that matches comes back up to the limit, and a blank field is there as null";

/** A record's own ID as a field to look it up by, in Clay's schema of the action, read on 2026-12-27. It has no field `id`. */
const OWN_ID = "__entity_id__";

const WITHIN_ASSUMED = "The lookup is limited to saved audiences: here their members are who their filters find now, and in Clay they are who was there at each audience's last refresh";

/** Who is in at least one of these saved audiences, or why that can't be said. ASSUMED: that Clay fails the step for an ID it doesn't have. */
function membersOf(world: World, entity: EntityType, ids: string[]): ReadonlySet<number> | string {
  const all = new Set<number>();
  for (const id of ids) {
    const audience = world.audience(id);
    if (!audience) return `this workspace has no saved audience ${id}`;
    if (audience.entity !== entity) return `the saved audience ${id} holds ${audience.entity}, and this lookup is for ${entity}`;
    try {
      for (const member of audience.members()) all.add(member);
    } catch (e) {
      if (e instanceof UnmodelledScope) return `simulated Clay can't tell who is in the saved audience ${id}: it does not model ${e.message}`;
      throw e;
    }
  }
  return all;
}

/** Clay's own Look up in Audiences. Its inputs and the range of its limit are recorded (recorded-handoff-actions.json, `readings`). */
function audienceLookup(world: World, action: CatalogTool, inputs: Fields, mapping: Fields): Outcome {
  const entity: EntityType | null = inputs.entityType === "CONTACT" ? "people" : inputs.entityType === "ACCOUNT" ? "companies" : null;
  if (!entity) return { error: `${action.actionKey} takes entityType "CONTACT" or "ACCOUNT"` };
  const { min = 1, max = Infinity, defaultValue } = action.inputParameters.find((p) => p.name === "limit")!.typeSettings!;
  const limit = Number(inputs.limit ?? defaultValue);
  if (!Number.isInteger(limit) || limit < min || limit > max) return { error: `the limit of ${action.actionKey} must be a whole number from ${min} to ${max}` };
  const { ids, issue } = lookupAudiences(mapping);
  if (issue) return { error: issue };
  const within = ids.length ? membersOf(world, entity, ids) : null;
  if (typeof within === "string") return { error: within };
  const names = world.fieldNames(entity);
  const by = lookupByIssue(inputs[AUDIENCE_LOOKUP.by], Object.keys(inputs));
  if (by) return { error: by };
  const wanted = Object.entries(inputs).filter(([k]) => k.startsWith("fields|") && k !== AUDIENCE_LOOKUP.by).map(([k, v]) => [k.slice("fields|".length), String(v ?? "").trim().toLowerCase()] as const);
  const unknown = wanted.map(([id]) => id).filter((id) => id !== OWN_ID && !names.has(id));
  if (unknown.length) return { error: `${quote(unknown)} ${unknown.length > 1 ? "are" : "is"} not a field of ${entity} in this workspace` };
  const held = (r: { id: number; fields: Fields }, id: string) => String((id === OWN_ID ? r.id : r.fields[id]) ?? "").trim().toLowerCase();
  const hits = RECORDS[entity].filter((r) => (!within || within.has(r.id)) && wanted.every(([id, v]) => v !== "" && held(r, id) === v));
  const records = hits.slice(0, limit).map((r) => ({ fields: { id: r.id, ...Object.fromEntries([...names].map(([id, name]) => [name, r.fields[id] ?? null])) } }));
  return { output: { success: true, result: { records }, simulatorAssumption: `${LOOKUP_ASSUMED}${within ? `. ${WITHIN_ASSUMED}` : ""}` }, notes: [`read from this workspace's stored ${entity}${within ? ` that are in ${quote(ids)}` : ""}${hits.length > limit ? `; ${hits.length - limit} more matched than the limit of ${limit} lets through` : ""}`] };
}

/** Fields every Clay workspace has by its help (`audiences records write --help`), and the records here don't hold. */
const NOT_HELD = new Set(["linkedin_url", "phone", "external_source_id", "clay_company_id"]);
const WRITE_MODES = new Set(["always_write", "write_if_empty", "always_write_including_blanks"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** Whether a value is one the field's type holds, by the kinds of values Clay's help names. A text field takes any. */
const fitsType = (type: string | undefined, v: unknown): boolean =>
  type === "number" ? (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v))
  : type === "date" ? typeof v === "string" && ISO_DATE.test(v) && Number.isFinite(Date.parse(v))
  : type === "boolean" ? typeof v === "boolean" || v === "true" || v === "false"
  : true;

/**
 * A write to a person's or company's record: kept in the workspace, so later steps, runs, counts and filters read it.
 * A blank value changes nothing, and `write_if_empty` keeps what is there (the write modes of `audiences records write
 * --help`). What that help leaves open is not guessed: that part of the save is not kept, and the step is marked, so no
 * test of it counts as proof. ASSUMED: a list or an object is kept as its JSON, text in a number or a yes/no field as
 * that number or yes/no, and an unknown field fails the step.
 */
function audienceWrite(world: World, inputs: Fields, done: (result: unknown, note: string) => Outcome): Outcome {
  const entity: EntityType = inputs.entityType === "CONTACT" ? "people" : "companies";
  const picked = (group: "lookupFields" | "recordFields", list: string) => (Array.isArray(inputs[`${group}|${list}`]) ? (inputs[`${group}|${list}`] as unknown[]).map(String) : []).map((id) => [id, inputs[`${group}|${id}`]] as const);
  const blank = (v: unknown) => v === undefined || v === null || v === "";
  const lookups = picked("lookupFields", "selectedLookupFields");
  const given = picked("recordFields", "selectedRecordFields");
  const types = world.fieldTypes(entity);
  const absent = [...new Set([...lookups.map(([id]) => id).filter((id) => id !== "id"), ...given.map(([id]) => id)])].filter((id) => !types.has(id));
  const unknown = absent.filter((id) => !NOT_HELD.has(id));
  if (unknown.length) return { error: `this workspace has no ${entity} field ${quote(unknown)}. Its ${entity} fields: ${[...types.keys()].join(", ")}` };
  const wanted = lookups.filter(([, v]) => !blank(v));
  if (!wanted.length) return { error: `the write has no value to match a record on (${quote(lookups.map(([id]) => id))})` };
  const match = RECORDS[entity].find((r) => wanted.some(([id, v]) => (id === "id" ? String(r.id) === String(v) : String(r.fields[id] ?? "").toLowerCase() === String(v).toLowerCase())));

  /** What Clay's help doesn't say about this save. A field's value is a row's own, so it is never repeated. */
  const open = absent.map((id) => `"${id}" is Clay's own field, and simulated records don't hold it`);
  const onlyId = !match && wanted.every(([id]) => id === "id");
  if (onlyId) open.push(`no ${entity} record has the id it looks up, and it looks up by nothing else`);
  /** Searches read a yes/no field by its yes and a number field by its number, so text that says either is kept as that. */
  const kept = (id: string, v: unknown): string | number | boolean =>
    types.get(id) === "boolean" ? v === true || v === "true" : types.get(id) === "number" ? Number(v) : typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : JSON.stringify(v);
  const leftOpen = (what: string): [] => {
    open.push(what);
    return [];
  };
  const values = given.filter(([id]) => types.has(id)).flatMap(([id, v]): [string, string | number | boolean][] => {
    const mode = blank(inputs[`recordFields|writeMode|${id}`]) ? "always_write" : String(inputs[`recordFields|writeMode|${id}`]);
    if (!WRITE_MODES.has(mode)) return leftOpen(`"${id}" has a write mode Clay's help doesn't name`);
    if (blank(v)) return mode === "always_write_including_blanks" ? leftOpen(`it clears "${id}", which Clay does only where the workspace allows it`) : [];
    if (mode === "write_if_empty" && !blank(match?.fields[id])) return [];
    if (!fitsType(types.get(id), v)) return leftOpen(`the value for "${id}" isn't one a ${types.get(id)} field holds`);
    return [[id, kept(id, v)]];
  });
  if (onlyId) {
    const id = String(wanted[0]![1]);
    return { saves: [{ at: "", open: unrecorded(open) }], ...done({ recordId: id, created: false, entityId: id }, `simulated write: it saved nothing. ${unrecorded(open)}`) };
  }
  const id = world.saveRecord(entity, match?.id ?? null, Object.fromEntries([...(match ? [] : wanted.filter(([k]) => k !== "id" && types.has(k)).map(([k, v]) => [k, kept(k, v)] as const)), ...values]));
  const saved = values.length ? `saved ${quote(values.map(([k]) => k))}` : "saved nothing";
  // Clay finishes such a step all the same. A field that write_if_empty found filled is a save that worked.
  const blanks = !open.length && given.every(([, v]) => blank(v)) ? `it saved nothing on ${entity} record ${id}: ${given.length ? `${quote(given.map(([k]) => k))} ${given.length > 1 ? "were" : "was"} blank, and Clay keeps what a record holds when the new value is blank` : "it names no field to save"}. Whatever reads that record later finds no trace of this step` : undefined;
  return {
    saves: [{ at: "", ...(open.length ? { open: unrecorded(open) } : blanks ? { nothing: blanks } : {}) }],
    ...done({ recordId: String(id), created: !match, entityId: String(id) }, `simulated write: it ${match ? `${saved} on` : `created and ${saved} on`} ${entity} record ${id} of this simulated workspace, where later runs read it${open.length ? `. ${unrecorded(open)}` : ""}`),
  };
}
const unrecorded = (open: string[]) => `what real Clay does with this save is not recorded: ${open.join("; ")}. Simulated Clay kept nothing of that part`;

function classify(c: Call, done: (result: unknown, note: string) => Outcome): Outcome {
  let config: unknown;
  try {
    config = JSON.parse(String(c.inputs.decisionConfig));
  } catch {
    return { error: "decisionConfig is not a JSON string" };
  }
  const categories = isObject(config) && Array.isArray(config.categories) ? config.categories.flatMap((x) => (isObject(x) && typeof x.id === "string" ? [x.id] : [])) : [];
  if (categories.length < 2) return { error: "decisionConfig needs at least 2 categories" };
  return done({ categoryId: pick(categories, [config, c.inputs.prompt ?? null, c.item?.value ?? null]), usedUncertain: false }, "the category is simulated: no model ran");
}

function message(m: Fields, c: Call): Outcome {
  const ai = isObject(m.aiText) ? m.aiText : {};
  const render = (text: unknown) => String(fill(String(text ?? "").replace(/\{\{ai:([^{}]+)\}\}/g, (_, id: string) => `[simulated ${isObject(ai[id]) ? String((ai[id] as Fields).label ?? id) : id}]`), c.variables) ?? "");
  const body = render(m.body);
  return { output: { success: true, result: { subject: render(m.subject), bodyMarkdown: body, bodyHtml: `<p>${body.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`, bodyPlainText: body } }, notes: ["the text of AI parts is simulated; nothing was sent"] };
}

function workflowFunction(world: World, id: string, calls: Call[], depth: number): Outcome[] {
  const fn = world.workflowFunction(id);
  if (!fn) return calls.map(() => ({ error: `workflow function ${id || "(none)"} does not exist` }));
  if ("outputSchema" in fn) return calls.map((c) => ({ output: { success: true, result: simulate(fn.outputSchema, [id, c.inputs]) }, notes: ["simulated result: the function did not run"], simulated: true as const }));
  if (depth >= MAX_DEPTH) return calls.map(() => ({ error: `functions call each other more than ${MAX_DEPTH} deep` }));
  const ran = runGraph(fn.world, calls.map((c) => ({ outputs: Object.fromEntries(fn.world.triggerIds.map((t) => [t, c.inputs])) })), undefined, depth + 1);
  return ran.map(({ steps, saves, error, declined, simulated }) => {
    // The caller's step is all a reader sees of the function, so it carries what its simulated steps say of themselves,
    // every step real Clay would fail, and every save.
    const said = (s: Step, what: string | undefined) => (what ? [`inside the function: ${s.name}: ${what}`] : []);
    const inside = steps.flatMap((s) => said(s, s.simulated && !s.detail?.includes(RESTS_ON) ? s.detail : s.clayWouldFail ?? (s.detail?.includes(WOULD_FAIL) ? s.detail : undefined)));
    const wouldFail = steps.flatMap((s) => said(s, s.clayWouldFail)).join("; ");
    const carried = { saves, ...(wouldFail ? { clayWouldFail: wouldFail } : {}) };
    if (error !== undefined) return { error: `the function failed at ${error}`, notes: inside, ...carried, ...(declined ? { declined: true as const } : {}), ...(simulated ? { simulated } : {}) };
    const outputs = Object.fromEntries(steps.map((s) => [s.nodeId, s.output]));
    const returned = steps.find((s) => s.status === "completed" && /return|output/i.test(s.nodeType));
    const bound = Object.entries(fn.outputs);
    const result = bound.length ? Object.fromEntries(bound.map(([k, ref]) => [k, readPath(outputs[ref.sourceNodeId], ref.path)])) : (returned?.output ?? {});
    return { output: { success: true, result }, notes: [...(bound.length || returned ? [] : ["the function declares no outputs"]), ...inside], ...carried, ...(simulated ? { simulated } : {}) };
  });
}

/**
 * What a trigger hands the first step. A person comes as `{ fields, accounts: [{ id }] }`, and each account's ID is Clay's own
 * company record ID, with no owner and no domain (seen in real runs on 2026-12-27; some also gave `name`). ASSUMED: `accounts`
 * holds all of a person's companies: every person seen had one there. ASSUMED for a company's row: its fields at `$` and again
 * under `$.fields`, the two forms the mechanics reference reads.
 */
export function triggerOutput(row: { inputs: Record<string, unknown>; record?: { id: number } }, entity: EntityType = "companies"): Record<string, unknown> {
  if (!row.record || isObject(row.inputs.fields)) return { ...row.inputs };
  const { id } = row.record;
  const person = entity === "people" ? RECORDS.people.find((r) => r.id === id) : undefined;
  if (entity === "people") return { fields: { id, ...row.inputs }, accounts: person ? companiesOf(person).map((c) => ({ id: c.id })) : [] };
  return { id: row.record.id, ...row.inputs, fields: { id: row.record.id, ...row.inputs } };
}
