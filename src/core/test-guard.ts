import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isUseAi } from "../clay/action-reach.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { type DraftFacts, draftWrites, everyStep, inATest, isKnown, leavesClay, type ReadJson, snapshotGraph, stepWrites, triggersOf, type WriteStep } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { inputKey, inRunOrder, nodeFacts, type OutsideStep, stepsBefore } from "./golive.ts";
import { edgesContent, nodeFingerprint } from "./graph-diff.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import type { PlayRef } from "./play.ts";

/**
 * The test guard (ORCHID-752): no test Greenware starts can send a message, enroll a contact or write to a system
 * outside Clay, for any row and any person, whatever the agent was told. clayx asks it last, right before a command that
 * runs something is sent. It reads the draft as it is now, judges every step the command would run, and reads the draft
 * again: a draft that changed in between was not the one judged.
 *
 * What a step does, which steps a run reaches and what counts as leaving Clay (`leavesClay`, `inATest`) is in
 * draft-reach.ts, for this guard, the rule about invented events (made-guard.ts) and Build's check of its draft alike.
 */

/** Those of these a test may not run. `facts.read` keeps Clay's answers for the whole judgment. */
const leaving = (writes: readonly WriteStep[], facts: DraftFacts): WriteStep[] => inATest(writes, facts).filter(leavesClay);

/** What a command runs. */
export type Runs =
  /** The whole draft, once per row or input. */
  | "draft"
  /** One step of the draft, or with `--from-here` that step and everything after it. */
  | "step"
  /** A run Clay held until a person or Build approves it. */
  | "held"
  /** The rest of a run that already started, on the version of the draft it started with. */
  | "started-run"
  /** No workflow step at all. */
  | "nothing"
  /** Something Greenware can't judge from the draft: never from a test. */
  | "refused";

const GLOBAL = ["--intent"];
/**
 * Every command that runs or spends something, and the flags each may carry. One that isn't here is refused until
 * somebody reads its help and adds it (test/test-guard.test.ts holds this list to Clay's own command list).
 */
export const RUNS: Readonly<Record<string, { runs: Runs; flags?: readonly string[] }>> = {
  "workflows test-data run": { runs: "draft", flags: ["--trigger", "--rows", "--wait", "--nodes", "--verbose", "--node-id"] },
  "workflows runs test": { runs: "draft", flags: ["--inputs", "--input"] },
  "workflows nodes test": { runs: "step", flags: ["--source-run", "--inputs", "--from-here"] },
  "approvals approve": { runs: "held" },
  "workflows runs resume": { runs: "started-run" },
  // Fills a test dataset. It may cost credits, but no step of the workflow runs.
  "workflows test-data seed": { runs: "nothing" },
  // Clay runs the code in a sandbox, as it runs a code step.
  "workflows code test": { runs: "nothing" },
  "workflows runs pause": { runs: "nothing" },
  "workflows runs bulk pause": { runs: "nothing" },
  "workflows runs bulk stop": { runs: "nothing" },
  // Only with --dry-run: the price check refuses it otherwise.
  "workflows runs bulk resume": { runs: "nothing" },
  "searches query-mode run": { runs: "nothing" },
  // These run the published version, a row source or one action by name, so a draft proves nothing about them.
  "workflows runs rerun": { runs: "refused" },
  "workflows triggers csv run": { runs: "refused" },
  "workflows actions test": { runs: "refused" },
  "routines runs start": { runs: "refused" },
};

/** A held request, as `approvals get` describes it. */
export interface HeldTest {
  action: string;
  input: Record<string, unknown>;
}

export interface TestCall {
  command: string;
  workflowId?: string;
  /** clayx `argParts` of the call's own arguments. */
  given: readonly [string, string][];
  positionals: readonly string[];
  /** The raw words: a flag that makes a test run more counts wherever it is written. */
  args: readonly string[];
  held?: HeldTest;
}

export interface TestGuard {
  /** What one judgment reads a draft with (draft-reach.ts `draftFacts`). */
  facts: (read: ReadJson) => DraftFacts;
  /** Reads Clay: the answer, Clay's own "I don't show this" as a text, undefined when it couldn't be read. */
  read: ReadJson;
  /** Whether a run was started by a test of this same play. */
  ownRun: (runId: string) => boolean;
  /** `--inputs` as an object; undefined when it can't be read here. */
  inputs: (value: string) => unknown;
  /**
   * Told what is known of the draft's steps, by fingerprint: those that write nothing, why another may not run in a
   * test, and those that save to Audiences, which count once a run shows that the step ran.
   */
  judged?: (proven: string[], refused: Record<string, string>, saves: Record<string, string>) => void;
  /** Another rule on the same draft, asked once nothing in it can leave Clay. `read` answers with the draft judged here. */
  also?: (read: ReadJson) => TestRefusal | null;
}

export interface TestRefusal {
  /** `test_writes_outside`, `test_unverifiable` or `test_call_unclear` when this guard refuses. */
  code: string;
  message: string;
  retryable: boolean;
  hint: string;
  outsideSteps?: OutsideStep[];
  /** Commands that test every step before the refused ones, then show what each of those would receive. */
  testInstead?: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const CONTINUE = "Record the refused step as \"not run for real\" with this message, and go on: a person starts its first live check after publishing";

/** Why this call may not run, or null when everything it would run is proven to stay inside Clay. */
export function testRefusal(call: TestCall, guard: TestGuard): TestRefusal | null {
  const known = Object.hasOwn(RUNS, call.command) ? RUNS[call.command]! : undefined;
  const unclear = (message: string, hint: string): TestRefusal => ({ code: "test_call_unclear", message, retryable: true, hint });
  if (!known || known.runs === "refused") {
    return {
      code: "test_writes_outside", retryable: false,
      message: `\`clay ${call.command}\` runs something Greenware can't check for messages and writes outside Clay, so no test may use it`,
      hint: "test this play's own draft instead: gw clay workflows test-data run <workflowId> --rows <row ids>, or one step with gw clay workflows nodes test <workflowId> <nodeId> --inputs '<json>'",
    };
  }
  if (known.runs === "nothing") return null;
  if (known.flags) {
    const names = call.given.map(([flag]) => flag);
    const other = names.find((flag) => ![...known.flags!, ...GLOBAL].includes(flag));
    if (other) return unclear(`\`clay ${call.command}\` has ${other.slice(0, 40)}, which Greenware hasn't reviewed for what it makes a test run`, `use only ${known.flags.join(", ")}`);
    const twice = names.find((flag, i) => names.indexOf(flag) !== i);
    if (twice) return unclear(`\`clay ${call.command}\` has ${twice} more than once, so which one Clay uses is unclear`, `give ${twice} once`);
  }
  const wf = call.workflowId;
  if (!wf) return unclear(`\`clay ${call.command}\` doesn't name the workflow it runs`, "put the play's workflow id right after the command");
  if (known.runs === "started-run") return resumeRefusal(call, wf, guard);

  const scope = scopeOf(call, wf, guard);
  if (scope === null) return null;
  if ("refused" in scope) return unclear(scope.refused, scope.hint);

  let missed = false;
  const facts = guard.facts((args) => {
    const answer = guard.read(args);
    missed ||= answer === undefined;
    return answer;
  });
  const before = draftOf(guard.read, wf);
  if (!before) return unverifiable("the draft's graph could not be read from Clay, so which steps this test would run is unknown");
  const writes = findings(before, scope, facts);
  if (!writes || writes.some((w) => !w.id)) return unverifiable("the draft's graph was read, but not all of its steps and connections could be, so which steps this test would run is unknown");
  const refusedNow = leaving(writes, facts);
  const outside = perStep(before, refusedNow);
  const retry = missed;
  // Gate B lists what no test ran for real, with the reason. A step whose own test could leave Clay stays on that list,
  // whatever holds it off here. One that writes to Audiences leaves it once a run shows that it ran (recordRan).
  const proven: string[] = [];
  const refused: Record<string, string> = {};
  const saves: Record<string, string> = {};
  for (const n of before.nodes.filter((x) => x.nodeType !== "trigger")) {
    const own = stepWrites(before, idOf(n), false, facts);
    const why = perStep(before, own?.filter(leavesClay) ?? [])[0]?.why ?? outside.find((x) => x.id === idOf(n))?.why;
    if (own && !own.length) proven.push(nodeFingerprint(n));
    else if (own && why) refused[nodeFingerprint(n)] = why;
    else if (own && writes.some((w) => w.id === idOf(n))) saves[nodeFingerprint(n)] = perStep(before, own)[0]!.why;
  }
  guard.judged?.(proven, refused, saves);
  if (outside.length) return writesOutside(before, wf, scope, outside, call, retry, refusedNow);
  const other = guard.also?.((args) => (args.join(" ") === graphOf(wf).join(" ") ? before : facts.read(args)));
  if (other) return other;
  const after = draftOf(guard.read, wf);
  if (!after) return unverifiable("the draft's graph could not be read a second time, so it may have changed since it was checked");
  if (fingerprint(after) !== fingerprint(before)) return unverifiable("the draft changed while this test was being checked");
  return null;
}

const unverifiable = (message: string): TestRefusal => ({
  code: "test_unverifiable", message: `${message}; nothing was started`, retryable: true,
  hint: "retry the same call in a moment, once nothing else is editing the draft. If it keeps failing, record what is untested in your artifact and go on",
});

type Raw = Record<string, unknown>;
type Graph = { nodes: Raw[]; summary: Raw };
const idOf = (n: Raw): string => [n.id, n.nodeId].find((v): v is string => typeof v === "string" && v !== "") ?? "";
const graphOf = (wf: string) => ["workflows", "graph", "get", wf, "--mode", "full"];

/** What a call runs of a draft: all of it, or one step and with `fromHere` everything after it. */
type RunScope = { kind: "whole"; /** With values of another run, which may decide any route. */ replay?: true } | { kind: "step"; nodeId: string; fromHere: boolean; aiSettled: boolean };

/** Every write the call would run; null when that can't be read. */
function findings(graph: Graph, scope: RunScope, facts: DraftFacts): WriteStep[] | null {
  if (scope.kind === "whole") return scope.replay ? everyStep(graph, facts) : draftWrites(graph, null, facts);
  const writes = stepWrites(graph, scope.nodeId, scope.fromHere, facts);
  if (triggersOf(graph).has(scope.nodeId)) return writes;
  const node = graph.nodes.find((n) => idOf(n) === scope.nodeId);
  if (!writes || !node) return null;
  const ai = (nodeFacts(node).tools ?? []).some((tool) => {
    const action = /^clay_action:([^/]*)\/([^?]*)/.exec(tool);
    return !!action && isUseAi(action[1]!, action[2]!);
  });
  if (!ai || scope.aiSettled || writes.some((w) => w.id === scope.nodeId)) return writes;
  return [...writes, { id: scope.nodeId, name: String(node.name || scope.nodeId), why: "is an AI step, and the inputs this test gives it could change what it does", kind: "unsure" }];
}

/** One entry for each step, in the order they run, with all it may do. */
function perStep(graph: Graph, found: readonly WriteStep[]): OutsideStep[] {
  const steps = new Map<string, OutsideStep>();
  for (const { id = "", name, why } of found) {
    const had = steps.get(id);
    if (!had) steps.set(id, { id, name, why });
    else if (!had.why.includes(why)) had.why += `, and ${why}`;
  }
  return inRunOrder([...steps.values()], wiresOf(graph));
}

/** Each step with every step before it. */
const wiresOf = (graph: Graph) => [...(stepsBefore(graph.nodes, graph.summary.edges) ?? [])].flatMap(([id, before]) => before.map((from) => [from, id] as const));

/** The steps before any of these, in the order they run, without these themselves. */
function stepsLeadingTo(graph: Graph, ids: readonly string[]): string[] {
  const wires = wiresOf(graph);
  const before = new Set(wires.flatMap(([from, to]) => (ids.includes(to) ? [from] : [])));
  return inRunOrder(graph.nodes.filter((n) => n.nodeType !== "trigger" && before.has(idOf(n)) && !ids.includes(idOf(n))).map((n) => ({ id: idOf(n) })), wires).map((x) => x.id);
}

/** Whether these `--inputs` can't change what a Use AI step does. */
const aiSettled = (inputs: unknown): boolean => isRecord(inputs) && !Object.keys(inputs).some((k) => /usecase|tool|mcp|claygent|browser|model/.test(inputKey(k)));

function draftOf(read: ReadJson, wf: string): Graph | null {
  const graph = read(graphOf(wf));
  if (!isRecord(graph) || !isRecord(graph.summary) || graph.summary.workflowId !== wf) return null;
  return Array.isArray(graph.nodes) && graph.nodes.every(isRecord) && Array.isArray(graph.summary.edges) ? (graph as unknown as Graph) : null;
}

/** The draft's steps and wiring, without what Clay changes by itself. */
const fingerprint = (g: Graph) => canonical([g.nodes.map(nodeFingerprint).sort(), edgesContent(g.summary.edges), Array.isArray(g.summary.triggers) ? g.summary.triggers.map((x) => (isRecord(x) ? nodeFingerprint(x) : x)) : null]);

/** What the call runs of the draft; null when it runs no step. */
function scopeOf(call: TestCall, wf: string, guard: TestGuard): RunScope | null | { refused: string; hint: string } {
  if (call.command === "approvals approve") return heldScope(call.held, wf, guard);
  if (RUNS[call.command]!.runs === "draft") return { kind: "whole" };
  const nodeId = call.positionals[1];
  if (call.positionals.length !== 2 || call.positionals[0] !== wf || !nodeId) {
    return { refused: `\`clay ${call.command}\` must name one workflow and one step, and nothing else`, hint: `write it as gw clay workflows nodes test ${wf} <nodeId> --inputs '<json>'` };
  }
  const flags = new Map(call.given);
  const source = flags.get("--source-run");
  const settled = (!flags.has("--inputs") || aiSettled(guard.inputs(flags.get("--inputs")!))) && (source === undefined || guard.ownRun(source));
  return { kind: "step", nodeId, fromHere: call.args.some((a) => a === "--from-here" || a.startsWith("--from-here=")), aiSettled: settled };
}

/** What a held request may say (`clay approvals get`), beside the version it names. Anything else could make it run more. */
const HELD_FIELDS: ReadonlySet<string> = new Set(["workflowId", "nodeId", "startingNodeId", "inputs", "input", "preserveSuppliedInputs", "sourceRunId", "seedSourceContext", "triggerId", "rowIds", "rows", "recordIds", "limit"]);

/** What a held request runs once approved. ASSUMED: Clay runs it on the draft as it is then, unless the request names a version. */
function heldScope(held: HeldTest | undefined, wf: string, guard: TestGuard): ReturnType<typeof scopeOf> {
  if (!held) return { refused: "what the held request runs could not be read", hint: "deny it in Clay and start the test again" };
  if (held.action === "workflows.code.test") return null;
  const again = "a person denies it in Clay (gw clay approvals get shows it), then the test is started again on the draft as it is now";
  if (held.action === "workflows.actions.test") return { refused: "the held request runs one action by name, which no draft proves safe", hint: again };
  const names = /snapshot|version|published|live/i;
  const other = Object.keys(held.input).find((k) => !HELD_FIELDS.has(k) && !names.test(k));
  if (other !== undefined) return { refused: `the held request has a field Greenware doesn't know ("${other.replace(/[^\w.-]/g, "").slice(0, 40)}"), so what it runs is unclear`, hint: again };
  const version = Object.entries(held.input).find(([k, v]) => names.test(k) && v !== null && v !== undefined && v !== false && v !== "" && v !== "draft");
  if (version) {
    const latest = guard.read(["workflows", "snapshots", "list", wf]);
    const id = isRecord(latest) && Array.isArray(latest.data) && isRecord(latest.data[0]) ? latest.data[0].id : undefined;
    if (typeof id !== "string" || version[1] !== id) return { refused: `the held request names a version of the workflow (${version[0]}) that isn't the draft as it is now`, hint: again };
  }
  const nodes = [held.input.startingNodeId, held.input.nodeId].filter((v) => v !== undefined && v !== null);
  // A held test that reuses a run may be a --from-here one, and Clay's record of one isn't known to say so.
  const reused = [held.input.sourceRunId, held.input.seedSourceContext].some((v) => v !== undefined && v !== null && v !== false);
  if (!nodes.length) return { kind: "whole", ...(reused ? { replay: true } : {}) };
  const [nodeId] = nodes;
  if (typeof nodeId !== "string" || nodes.some((n) => n !== nodeId)) return { refused: "the held request doesn't name one step to start from", hint: again };
  return { kind: "step", nodeId, fromHere: reused, aiSettled: !reused && aiSettled(held.input.inputs ?? {}) };
}

/** A run that goes on uses the version of the draft it started with, so that one is judged. */
function resumeRefusal(call: TestCall, wf: string, guard: TestGuard): TestRefusal | null {
  const run = guard.read(["workflows", "runs", "get", call.positionals[1] ?? ""]);
  const snapshot = isRecord(run) && isRecord(run.workflowSnapshot) && typeof run.workflowSnapshot.id === "string" ? run.workflowSnapshot.id : null;
  const graph = snapshot && snapshotGraph(guard.read(["workflows", "snapshots", "get", wf, snapshot]), wf, snapshot);
  if (!graph || !graph.nodes.length) return { ...unverifiable("the version of the draft this run uses could not be read, so which steps are left to run is unknown"), hint: "leave the run paused and start a new test of the draft instead" };
  const facts = guard.facts(guard.read);
  const found = leaving(findings(graph, { kind: "whole" }, facts) ?? [], facts);
  if (!found.length) return null;
  const outside = perStep(graph, found);
  return {
    code: "test_writes_outside", retryable: false, outsideSteps: outside,
    message: `resuming this run could reach ${named(outside)}`,
    hint: `leave the run paused and start a new test of the draft. ${CONTINUE}`,
  };
}

const named = (steps: readonly OutsideStep[]) =>
  `${steps.slice(0, 5).map((s) => `the step "${s.name}"${s.id && s.id !== s.name ? ` (${s.id})` : ""}, which ${s.why}`).join("; ")}${steps.length > 5 ? `; and ${steps.length - 5} more` : ""}`;

/** The most commands a refusal lists: a long draft's would bury the message. */
const MAX_COMMANDS = 25;

function writesOutside(graph: Graph, wf: string, scope: RunScope, outside: OutsideStep[], call: TestCall, missed: boolean, found: readonly WriteStep[]): TestRefusal {
  const before = stepsLeadingTo(graph, outside.map((s) => s.id));
  const testInstead = [
    ...before.map((id) => `gw clay workflows nodes test ${wf} ${id} --inputs '<json>'`),
    ...outside.map((s) => `gw clay workflows nodes get ${wf} ${s.id}`),
  ].slice(0, MAX_COMMANDS);
  const what = call.held ? "approving this held test" : scope.kind === "step" && !scope.fromHere ? "this one-step test" : "this test";
  const how = `${before.length ? "test each step before it on its own, using the step before's output as its --inputs, then read" : "read"} the refused step with nodes get to see the message or record it would receive (testInstead lists the commands)`;
  // The same rule as prompts/stages/verify.md: which live-run check is off, and why one step alone never proves it.
  const sure = found.some((w) => isKnown(w) || w.kind === "spreads");
  const lookup = found.some((w) => !isKnown(w) && w.kind !== "spreads") ? `. ${sure ? "A refused step" : "One"} that only looks something up needs no live-run check, so never add one to get it tested: it stays not tested, and Gate B lists it` : "";
  const route = scope.kind === "step"
    ? ". A test of one step skips the live-run check before a write, so never test the writing step itself: only a run of the whole draft ends at a check that is off"
    : scope.replay ? ". This request reuses another run, whose values may open any live-run check, so a check that is off proves nothing here: deny it in Clay and start the test again without a source run"
    : !sure ? "" : ". To run the whole draft in one test, Build puts a live-run check right before each refused step that sends or writes: a rules step that goes on to it only when run_mode is \"live\", with run_mode fixed to \"test\" in a merge step. The check is off only when the draft itself fixes that value, not when the row or a workflow input decides it";
  return {
    code: "test_writes_outside",
    message: `${what} would run ${named(outside)}. Greenware never runs a step from a test unless it is proven to stay inside Clay`,
    // A function or Claygent Clay didn't answer for may be fine on the next try.
    retryable: missed,
    hint: `${missed ? "Clay didn't answer one of the reads: retry once. Otherwise " : ""}${how}${route}${lookup}. ${CONTINUE}`,
    outsideSteps: outside,
    testInstead,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// What the guard has proven, for Gate B

/**
 * What is known of a play's steps, by fingerprint, as the newest judgment or run left it: `steps` need no first live
 * check, `refused` do, with the reason. No step is in both. `waits` are those of `refused` that only wait for a run.
 */
export const ProvenSteps = z.object({ play: z.string(), mode: z.string(), steps: z.array(z.string()), refused: z.record(z.string(), z.string()).optional(), waits: z.array(z.string()).optional(), mac: z.string().optional() });

/** One published version's graph, as Clay answered. */
export const CachedVersion = z.object({ workspaceId: z.string(), workflowId: z.string(), snapshotId: z.string(), answer: z.unknown(), mac: z.string().optional() });

const provenPath = (f: Factory, ref: PlayRef, mode: string) => join(f.root, ".greenware", "test-guard", mode, ref.client, `${ref.id}.json`);

/** What the guard recorded of this play's steps. Anything unreadable or unsigned is nothing. */
export function judgedSteps(f: Factory, ref: PlayRef, mode: string = f.config.clay): { proven: ReadonlySet<string>; refused: ReadonlyMap<string, string>; waits: ReadonlySet<string> } {
  const none = { proven: new Set<string>(), refused: new Map<string, string>(), waits: new Set<string>() };
  try {
    const record = JSON.parse(readFileSync(provenPath(f, ref, mode), "utf8")) as Record<string, unknown>;
    const { data } = ProvenSteps.safeParse(record);
    if (!data || !verifyRecord(f.root, record) || data.play !== `${ref.client}/${ref.id}` || data.mode !== mode) return none;
    return { proven: new Set(data.steps), refused: new Map(Object.entries(data.refused ?? {})), waits: new Set(data.waits ?? []) };
  } catch {
    return none;
  }
}

/**
 * Records a judgment. The newest one wins: a step keeps its fingerprint when the function it calls is published again,
 * and that version may send. A step that `saves` to Audiences stays listed until a run shows that it ran.
 */
export function recordJudged(f: Factory, ref: PlayRef, mode: string, steps: readonly string[], refused: Readonly<Record<string, string>>, saves: Readonly<Record<string, string>> = {}): void {
  const held = judgedSteps(f, ref, mode);
  const waiting = Object.entries(saves).filter(([s]) => !held.proven.has(s)).map(([s, w]) => [s, `${w}, and no test has run it yet`] as const);
  const why = { ...Object.fromEntries(waiting), ...refused };
  if (steps.every((s) => held.proven.has(s)) && Object.entries(why).every(([s, w]) => held.refused.get(s) === w)) return;
  const now = new Set(steps);
  mkdirSync(join(provenPath(f, ref, mode), ".."), { recursive: true });
  writeSignedRecord(f, provenPath(f, ref, mode), "test-guard proof", { play: `${ref.client}/${ref.id}`, mode, steps: [...new Set([...held.proven, ...steps])].filter((s) => !Object.hasOwn(why, s)), refused: Object.fromEntries([...held.refused, ...Object.entries(why)].filter(([s]) => !now.has(s))), waits: [...new Set([...held.waits].filter((s) => !Object.hasOwn(refused, s)).concat(waiting.map(([s]) => s)))].filter((s) => !now.has(s)) });
}

/** The steps Clay's own record of a finished run says ran, by fingerprint. It settles only those that waited for one: a run from before a refusal never undoes it. */
export const recordRan = (f: Factory, ref: PlayRef, mode: string, steps: readonly string[]): void => {
  const { waits } = judgedSteps(f, ref, mode);
  recordJudged(f, ref, mode, steps.filter((s) => waits.has(s)), {});
};

/** A published version never changes, so its graph is read once. Signed, in the factory's private folder: a changed file is read again from Clay. */
export function cachedSnapshots(f: Factory, workspaceId: string, read: ReadJson): ReadJson {
  return (args) => {
    const [a, b, c, wf, snapshot] = args;
    if (`${a} ${b} ${c}` !== "workflows snapshots get" || args.length !== 5 || ![workspaceId, wf, snapshot].every((x) => /^[A-Za-z0-9_-]+$/.test(x ?? ""))) return read(args);
    const path = join(f.root, ".greenware", "test-guard", "versions", workspaceId, `${wf}.${snapshot}.json`);
    if (existsSync(path)) {
      try {
        const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        if (verifyRecord(f.root, record) && record.workspaceId === workspaceId && record.workflowId === wf && record.snapshotId === snapshot) return record.answer;
      } catch {}
    }
    const answer = read(args);
    if (snapshotGraph(answer, wf!, snapshot!)) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeSignedRecord(f, path, "workflow version", { workspaceId, workflowId: wf, snapshotId: snapshot, answer });
    }
    return answer;
  };
}
