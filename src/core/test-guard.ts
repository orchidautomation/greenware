import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { aiSettled, reachesOutside, type ReadJson, type RunScope, snapshotGraph, stepsLeadingTo } from "./test-reach.ts";
import type { Factory } from "./factory.ts";
import { writeJson } from "./fsutil.ts";
import type { DoorSwitch, OutsideStep } from "./golive.ts";
import { edgesContent, nodeFingerprint } from "./graph-diff.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import type { PlayRef } from "./play.ts";

/**
 * The test guard (ORCHID-752): no test Greenware starts can send a message, enroll a contact or write to a system
 * outside Clay, whatever the agent was told. clayx asks it last, right before a command that runs something is sent. It
 * reads the draft as it is now, judges every step the command would run (test-reach.ts), and reads the draft again: a
 * draft that changed in between was not the one judged.
 */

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
  /** The play's declared write switches (standard-constraints.ts `declaredWriteSwitches`). */
  switches: readonly DoorSwitch[];
  /** Reads Clay: null when Clay says there is no such thing, undefined when it couldn't be read. */
  read: ReadJson;
  /** Whether a run was started by a test of this same play. */
  ownRun: (runId: string) => boolean;
  /** `--inputs` as an object; undefined when it can't be read here. */
  inputs: (value: string) => unknown;
  /** Told each step proven to stay inside Clay, by its fingerprint. */
  proven?: (fingerprints: string[]) => void;
}

export interface TestRefusal {
  code: "test_writes_outside" | "test_unverifiable" | "test_call_unclear";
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
  const read: ReadJson = (args) => {
    const answer = guard.read(args);
    missed ||= answer === undefined;
    return answer;
  };
  const before = draftOf(guard.read, wf);
  if (!before) return unverifiable("the draft's graph could not be read from Clay, so which steps this test would run is unknown");
  const proven: string[] = [];
  const outside = reachesOutside(before, scope, { switches: guard.switches, read, proven: (body) => proven.push(nodeFingerprint(body)) });
  guard.proven?.(proven);
  const unread = outside.find((s) => !s.id);
  if (unread) return unverifiable(`the draft's graph was read, but ${unread.why}`);
  if (outside.length) return writesOutside(before, wf, scope, outside, call, missed);
  const after = draftOf(guard.read, wf);
  if (!after) return unverifiable("the draft's graph could not be read a second time, so it may have changed since it was checked");
  if (fingerprint(after) !== fingerprint(before)) return unverifiable("the draft changed while this test was being checked");
  return null;
}

const unverifiable = (message: string): TestRefusal => ({
  code: "test_unverifiable", message: `${message}; nothing was started`, retryable: true,
  hint: "retry the same call in a moment, once nothing else is editing the draft. If it keeps failing, record what is untested in your artifact and go on",
});

type Graph = { nodes: Record<string, unknown>[]; summary: Record<string, unknown> };

function draftOf(read: ReadJson, wf: string): Graph | null {
  const graph = read(["workflows", "graph", "get", wf, "--mode", "full"]);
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
  if (call.args.some((a) => a === "--from-here" || a.startsWith("--from-here="))) return { kind: "from", nodeId };
  const flags = new Map(call.given);
  const source = flags.get("--source-run");
  const settled = (!flags.has("--inputs") || aiSettled(guard.inputs(flags.get("--inputs")!))) && (source === undefined || guard.ownRun(source));
  return { kind: "node", nodeId, aiSettled: settled };
}

/** What a held request runs once approved. ASSUMED: Clay runs it on the draft as it is then, unless the request names a version. */
function heldScope(held: HeldTest | undefined, wf: string, guard: TestGuard): ReturnType<typeof scopeOf> {
  if (!held) return { refused: "what the held request runs could not be read", hint: "deny it in Clay and start the test again" };
  if (held.action === "workflows.code.test") return null;
  const again = "a person denies it in Clay (gw clay approvals get shows it), then the test is started again on the draft as it is now";
  if (held.action === "workflows.actions.test") return { refused: "the held request runs one action by name, which no draft proves safe", hint: again };
  const version = Object.entries(held.input).find(([k, v]) => /snapshot|version|published|live/i.test(k) && v !== null && v !== undefined && v !== false && v !== "" && v !== "draft");
  if (version) {
    const latest = guard.read(["workflows", "snapshots", "list", wf]);
    const id = isRecord(latest) && Array.isArray(latest.data) && isRecord(latest.data[0]) ? latest.data[0].id : undefined;
    if (typeof id !== "string" || version[1] !== id) return { refused: `the held request names a version of the workflow (${version[0]}) that isn't the draft as it is now`, hint: again };
  }
  const nodes = [held.input.startingNodeId, held.input.nodeId].filter((v) => v !== undefined && v !== null);
  if (!nodes.length) return { kind: "whole" };
  const [nodeId] = nodes;
  if (typeof nodeId !== "string" || nodes.some((n) => n !== nodeId)) return { refused: "the held request doesn't name one step to start from", hint: again };
  // A held test that reuses a run may be a --from-here one, and Clay's record of one isn't known to say so.
  if (held.input.sourceRunId || held.input.seedSourceContext) return { kind: "from", nodeId, replaced: true };
  return { kind: "node", nodeId, aiSettled: aiSettled(held.input.inputs ?? {}) };
}

/** A run that goes on uses the version of the draft it started with, so that one is judged. */
function resumeRefusal(call: TestCall, wf: string, guard: TestGuard): TestRefusal | null {
  const run = guard.read(["workflows", "runs", "get", call.positionals[1] ?? ""]);
  const snapshot = isRecord(run) && isRecord(run.workflowSnapshot) && typeof run.workflowSnapshot.id === "string" ? run.workflowSnapshot.id : null;
  const graph = snapshot && snapshotGraph(guard.read(["workflows", "snapshots", "get", wf, snapshot]), wf, snapshot);
  if (!graph || !graph.nodes.length) return { ...unverifiable("the version of the draft this run uses could not be read, so which steps are left to run is unknown"), hint: "leave the run paused and start a new test of the draft instead" };
  const outside = reachesOutside(graph, { kind: "whole" }, { switches: guard.switches, read: guard.read });
  if (!outside.length) return null;
  return {
    code: "test_writes_outside", retryable: false, outsideSteps: outside,
    message: `resuming this run could reach ${named(outside)}`,
    hint: `leave the run paused and start a new test of the draft. ${CONTINUE}`,
  };
}

const named = (steps: readonly OutsideStep[]) =>
  `${steps.slice(0, 5).map((s) => `"${s.name}"${s.id && s.id !== s.name ? ` (${s.id})` : ""}: ${s.why}`).join("; ")}${steps.length > 5 ? `; and ${steps.length - 5} more` : ""}`;

/** The most commands a refusal lists: a long draft's would bury the message. */
const MAX_COMMANDS = 25;

function writesOutside(graph: Graph, wf: string, scope: RunScope, outside: OutsideStep[], call: TestCall, missed: boolean): TestRefusal {
  const before = stepsLeadingTo(graph, outside.map((s) => s.id));
  const testInstead = [
    ...before.map((id) => `gw clay workflows nodes test ${wf} ${id} --inputs '<json>'`),
    ...outside.map((s) => `gw clay workflows nodes get ${wf} ${s.id}`),
  ].slice(0, MAX_COMMANDS);
  const what = call.held ? "approving this held test" : scope.kind === "node" ? "this one-step test" : "this test";
  const how = `${before.length ? "test each step before it on its own, using the step before's output as its --inputs, then read" : "read"} the refused step with nodes get to see the message or record it would receive (testInstead lists the commands)`;
  const route = scope.kind === "node" ? "" : ". To run the whole draft in one test, Build puts a rules step before the refused one that goes on only when run_mode is \"live\", with run_mode fixed to \"test\" in a merge step";
  return {
    code: "test_writes_outside",
    message: `${what} would run ${named(outside)}. Greenware never runs a step from a test unless it is proven to stay inside Clay`,
    // A function or Claygent Clay didn't answer for may be fine on the next try.
    retryable: missed,
    hint: `${missed ? "Clay didn't answer one of the reads: retry once. Otherwise " : ""}${how}${route}. ${CONTINUE}`,
    outsideSteps: outside,
    testInstead,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// What the guard has proven, for Gate B

const provenPath = (f: Factory, ref: PlayRef, mode: string) => join(f.root, ".greenware", "test-guard", mode, ref.client, `${ref.id}.json`);

/** Fingerprints of this play's steps a test proved stay inside Clay. Anything unreadable or unsigned is none. */
export function provenSteps(f: Factory, ref: PlayRef, mode: string = f.config.clay): ReadonlySet<string> {
  try {
    const record = JSON.parse(readFileSync(provenPath(f, ref, mode), "utf8")) as Record<string, unknown>;
    if (!verifyRecord(f.root, record) || record.play !== `${ref.client}/${ref.id}` || record.mode !== mode || !Array.isArray(record.steps)) return new Set();
    return new Set(record.steps.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

export function recordProven(f: Factory, ref: PlayRef, mode: string, steps: readonly string[]): void {
  const held = provenSteps(f, ref, mode);
  if (steps.every((s) => held.has(s))) return;
  mkdirSync(join(provenPath(f, ref, mode), ".."), { recursive: true });
  writeJson(provenPath(f, ref, mode), signRecord(f.root, { play: `${ref.client}/${ref.id}`, mode, steps: [...new Set([...held, ...steps])] }));
}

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
      writeJson(path, signRecord(f.root, { workspaceId, workflowId: wf, snapshotId: snapshot, answer }));
    }
    return answer;
  };
}
