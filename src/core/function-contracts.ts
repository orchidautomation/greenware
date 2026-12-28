import { fieldsOf } from "./pins.ts";

/**
 * Function contracts (ORCHID-291, ORCHID-293): how Greenware addresses a Clay function, which functions a workflow
 * calls, and whether a workflow function's published contract still matches what its workflow returns.
 *
 * A play can only map the outputs a function's published contract lists (`clay functions get`). For a workflow
 * function that contract is fixed when the workflow is converted (`workflows groups publish-as-function`):
 * re-publishing the function's workflow does not refresh it (GitHub #147). So a Return node that gains outputs
 * leaves the contract behind, and nothing in Clay says so. This module compares the two; it never writes to Clay.
 *
 * The comparison is pure (`compareContract`); callers fetch the inputs with read-only calls their own way
 * (`gw check` one call at a time, the function catalog in parallel).
 */

/** Catalog ids are bare (`t_…`, `wf_…`); the CLI sometimes answers `function:t_…` or `workflow:wf_…`. */
export function bareId(id: string): string {
  return id.replace(/^(?:function|workflow):/, "");
}

/** A workflow function (published from a workflow with `publish-as-function`), not a table function. */
export function isWorkflowFunction(fn: { id: string; kind?: string }): boolean {
  return fn.kind === "workflow_function" || bareId(fn.id).startsWith("wf_");
}

/**
 * The reference `clay functions get` takes for a catalog entry. Clay CLI 1.23.0 answers `not_found` for a
 * workflow function's bare id (`wf_…`) and reads it only as `workflow:wf_…`; table functions keep the bare id.
 */
export function functionRef(fn: { id: string; kind?: string }): string {
  const id = bareId(fn.id);
  return isWorkflowFunction(fn) ? `workflow:${id}` : id;
}

/** Property names of a JSON schema (`properties`), with `*` after required ones when asked. */
export function schemaFields(s: unknown, requiredMark = false): string[] {
  const o = s as { properties?: Record<string, unknown>; required?: string[] } | undefined;
  const req = new Set(o?.required ?? []);
  return Object.keys(o?.properties ?? {}).map((k) => (requiredMark && req.has(k) ? `${k}*` : k));
}

export interface CalledFunction {
  /** Bare id: the workflow id for a workflow function, the table id for a table function. */
  id: string;
  kind: "workflow_function" | "table_function";
  /** The calling node's name, for messages. */
  node: string;
}

export type GraphNode = Record<string, unknown> & { id?: string; name?: string; nodeType?: string };

/** The per-node configuration of `workflows graph get <wf> --mode full` (top-level `nodes`). */
export function graphNodes(graph: unknown): GraphNode[] {
  const nodes = (graph as { nodes?: unknown } | undefined)?.nodes;
  return Array.isArray(nodes) ? (nodes.filter((n) => n && typeof n === "object") as GraphNode[]) : [];
}

/**
 * The functions a workflow calls, from its full graph: `subworkflow_call` nodes (`subworkflowId`) call workflow
 * functions; tool nodes with a `clay_function` tool (`tableId`) call table functions. Each function once.
 */
export function calledFunctions(graph: unknown): CalledFunction[] {
  const out = new Map<string, CalledFunction>();
  for (const n of graphNodes(graph)) {
    const name = String(n.name ?? n.id ?? "?");
    if (n.nodeType === "subworkflow_call") {
      const id = n.subworkflowId ?? (n.nodeConfig as { subworkflowId?: unknown } | undefined)?.subworkflowId;
      if (typeof id === "string" && id && !out.has(bareId(id))) out.set(bareId(id), { id: bareId(id), kind: "workflow_function", node: name });
    }
    for (const t of Array.isArray(n.tools) ? (n.tools as Array<{ toolType?: unknown; tableId?: unknown }>) : []) {
      if (t?.toolType === "clay_function" && typeof t.tableId === "string" && t.tableId) {
        const id = bareId(t.tableId);
        if (!out.has(id)) out.set(id, { id, kind: "table_function", node: name });
      }
    }
  }
  return [...out.values()];
}

/**
 * The Return node of a workflow function's graph and the outputs it declares. Clay's CLI help documents no
 * Return node type, so this reads a node whose `nodeType` names a return or an output, and takes its declared
 * fields from `outputSchema`, else `inputSchema`. Null when there is no such node: the caller then can't compare.
 */
export function returnNode(nodes: GraphNode[]): { id: string; outputs: string[] } | null {
  const hits = nodes.filter((n) => typeof n.nodeType === "string" && /return|output/i.test(n.nodeType));
  if (hits.length !== 1) return null;
  const n = hits[0]!;
  const outputs = Object.keys(fieldsOf(n.outputSchema));
  return { id: String(n.id ?? ""), outputs: outputs.length ? outputs : Object.keys(fieldsOf(n.inputSchema)) };
}

/** The output keys a run's Return node step produced (`workflows runs get <run> --verbose`), or null when absent. */
export function runReturnKeys(run: unknown, nodeId: string): string[] | null {
  const nodes = (run as { nodes?: Array<{ nodeId?: string; outputs?: unknown }> } | undefined)?.nodes;
  const step = Array.isArray(nodes) ? nodes.find((n) => n?.nodeId === nodeId) : undefined;
  const o = step?.outputs;
  return o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o) : null;
}

export interface ContractDrift {
  /** Fields the workflow returns that the published contract doesn't list: plays can't map them. */
  returnedNotInContract: string[];
  /** Fields the contract lists that the workflow's Return node no longer declares: plays map a value that never comes. */
  inContractNotReturned: string[];
  /** What the contract was compared with: the Return node, and the run whose outputs were read. */
  comparedWith: string;
}

export type ContractCheck = { status: "same"; comparedWith: string } | ({ status: "drift" } & ContractDrift) | { status: "unknown"; reason: string };

/**
 * Compare a workflow function's published outputs with its workflow. `graph` is `workflows graph get --mode full`
 * of the function's workflow (null when it couldn't be read); `run` is the newest completed run read with
 * `--verbose`, null when there is none, or why it couldn't be read. A run whose Return step shares no field with
 * the contract or the Return node is not read as drift (its outputs aren't in a shape this can match), only noted.
 */
export function compareContract(contract: string[], graph: unknown, run: { id: string; detail: unknown } | null | string): ContractCheck {
  if (graph === null || graph === undefined) return { status: "unknown", reason: "its workflow couldn't be read" };
  const ret = returnNode(graphNodes(graph));
  if (!ret) return { status: "unknown", reason: "no single Return node was found in its workflow's graph" };
  if (!ret.outputs.length) return { status: "unknown", reason: "its Return node declares no outputs Greenware can read" };
  const declared = new Set(ret.outputs);
  const listed = new Set(contract);
  const read = typeof run === "object" && run !== null ? run : null;
  const keys = read ? runReturnKeys(read.detail, ret.id) : null;
  const usable = keys?.some((k) => listed.has(k) || declared.has(k)) ? keys : null;
  const comparedWith = `its Return node${
    typeof run === "string" ? ` (its latest run couldn't be read: ${run})`
    : !read ? " (no completed run yet)"
    : usable ? ` and run ${read.id}`
    : keys ? ` (run ${read.id}'s outputs didn't match either list, so they weren't compared)`
    : ` (run ${read.id} shows no Return step outputs)`
  }`;
  const returned = new Set([...declared, ...(usable ?? [])]);
  const returnedNotInContract = [...returned].filter((k) => !listed.has(k)).sort();
  const inContractNotReturned = contract.filter((k) => !declared.has(k)).sort();
  if (!returnedNotInContract.length && !inContractNotReturned.length) return { status: "same", comparedWith };
  return { status: "drift", returnedNotInContract, inContractNotReturned, comparedWith };
}

/** The fix every drift message carries. */
export const REFRESH_FIX = "re-convert the function (publishing does not refresh its contract)";

/** One line for a person: what drifted, in plain words. */
export function driftSummary(d: ContractDrift): string {
  const parts: string[] = [];
  if (d.returnedNotInContract.length) parts.push(`returns ${d.returnedNotInContract.join(", ")} but the published contract lacks ${d.returnedNotInContract.length === 1 ? "it" : "them"}`);
  if (d.inContractNotReturned.length) parts.push(`the contract lists ${d.inContractNotReturned.join(", ")}, which the workflow no longer returns`);
  return parts.join("; ");
}

/** Read-only calls, failing loudly (a non-zero exit throws). */
export type Read = (args: string[]) => unknown;

/** Fetch what `compareContract` needs for one workflow function, one call at a time. */
export function checkWorkflowFunction(read: Read, id: string, contract: string[]): ContractCheck {
  let graph: unknown;
  try {
    graph = read(["workflows", "graph", "get", id, "--mode", "full"]);
  } catch (e) {
    return { status: "unknown", reason: `its workflow couldn't be read (${(e as Error).message})` };
  }
  let run: { id: string; detail: unknown } | null | string = null;
  try {
    const latest = (read(["workflows", "runs", "list", id, "--status", "completed", "--limit", "1"]) as { data?: Array<{ runId?: string }> } | undefined)?.data?.[0]?.runId;
    if (latest) run = { id: latest, detail: read(["workflows", "runs", "get", latest, "--verbose"]) };
  } catch (e) {
    run = (e as Error).message; // the Return node alone still decides; comparedWith says the run wasn't read
  }
  return compareContract(contract, graph, run);
}
