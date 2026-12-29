import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type PlanNode, primitiveNodes } from "./standard-constraints.ts";
import { namedLists, nothingToLookUp } from "./suppression.ts";

/**
 * Contract and plan defects found late (ORCHID-438, GitHub #201).
 *
 * Two things Spec/Plan can know before any build spends:
 *
 * 1. A contract assertion can name a capability with a `cap:<id>` tag. The capability table below says
 *    which planned node types provide it. A code node exposes only `get_input` and `transition_to`; the
 *    Clay run id is not handed to any node; code runs the Python standard library only (no network,
 *    no filesystem); and a workflow cannot write Clay table rows. An assertion that needs one of those
 *    at a node that cannot provide it is impossible, so Plan rejects it naming the node and its type.
 *
 * 2. A plan that reads `$.result.…` (or a function output under the wrong prefix) must name the node
 *    that produces it, earlier in `## Primitives`. Function outputs are `$.result.<publishedOutput>`
 *    (knowledge 01, "Workflow function call" and "Data passing"), so a node that reads a function's
 *    output as `$.<name>` is the #201 defect: the build cannot map it.
 *
 * The checks are deterministic and read files only: `contract.json`, `plan.md` and the play's snapshot
 * of the client's `functions.json`.
 */

export type NodeKind = "trigger" | "tool" | "agent" | "code" | "conditional" | "delay" | "message" | "rep_task" | "audiences" | "function_call" | "other";

/** What a node type can provide beyond its inputs (ORCHID-438; knowledge 01 §2.9, §9.1). */
interface CapabilityFact {
  /** Node kinds that can provide it. Empty means no workflow node can. */
  provides: NodeKind[];
  /** Why the node kind the plan named doesn't provide it, for the error a person reads. */
  why: string;
  /** An extra fact to add only when the node is code, never for another kind. */
  codeNote?: string;
  /** What to do instead. */
  fix: string;
}

export const CAPABILITIES: Record<string, CapabilityFact> = {
  run_id: {
    provides: [],
    why: "no workflow node receives the Clay run id",
    codeNote: "exposes only get_input and transition_to",
    fix: "drop the assertion, or have a person read the run id from the CLI receipt",
  },
  network: {
    provides: ["tool", "agent", "function_call"],
    why: "only a tool, agent or workflow-function-call node can make a network request",
    codeNote: "runs the Python standard library only",
    fix: "point pathNode at a tool, agent or workflow-function-call node, or move the request out of this node",
  },
  filesystem: {
    provides: [],
    why: "no workflow node has a filesystem",
    codeNote: "runs the Python standard library only",
    fix: "drop the assertion, or keep the value in a node input or the run output",
  },
  table_write: {
    provides: [],
    why: "no workflow node can write rows to a Clay table",
    fix: "write to a destination the workflow can reach (a CRM action, Slack or the run export), or make the table import a person's to-do",
  },
};

/** The node kind as a person reads it in an error. */
const KIND_NAME: Record<NodeKind, string> = {
  trigger: "trigger",
  tool: "tool node",
  agent: "agent node",
  code: "code node",
  conditional: "conditional node",
  delay: "delay node",
  message: "message node",
  rep_task: "rep task node",
  audiences: "Audiences node",
  function_call: "workflow function call",
  other: "node",
};

const CAPABILITY_IDS = Object.keys(CAPABILITIES);
const CAP_TAG = /^[\s`*_]*cap:([A-Za-z0-9_.-]+)(?![A-Za-z0-9_.-])/;

interface AssertionLite {
  id: string;
  statement: string;
  pathNode?: string;
}

interface CatalogFunction {
  id: string;
  name: string;
  outputs: string[];
}

interface AnalyzedNode {
  node: PlanNode;
  index: number;
  kind: NodeKind;
  functions: CatalogFunction[];
  inputs: string[];
  declaredOutputs: string[];
  /** Everything the node can produce, including a called function's published outputs. */
  outputs: string[];
}

function readAssertions(dir: string): AssertionLite[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: unknown };
    if (!Array.isArray(raw.assertions)) return [];
    return raw.assertions.flatMap((value: unknown) => {
      const a = value as Record<string, unknown> | null;
      if (!a || typeof a.statement !== "string") return [];
      return [{ id: typeof a.id === "string" ? a.id : "(no id)", statement: a.statement, pathNode: typeof a.pathNode === "string" ? a.pathNode : undefined }];
    });
  } catch {
    return [];
  }
}

function capabilityOf(statement: string): string | null {
  return CAP_TAG.exec(statement)?.[1] ?? null;
}

/** The client's function catalog as the play snapshotted it; empty when there is none or it can't be read. */
function readCatalog(dir: string): CatalogFunction[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, ".greenware", "context", "client", "functions.json"), "utf8")) as {
      functions?: Array<{ id?: unknown; name?: unknown; outputs?: unknown }>;
    };
    return (raw.functions ?? []).flatMap((fn) => {
      if (typeof fn.id !== "string") return [];
      const outputs = Array.isArray(fn.outputs) ? fn.outputs.filter((x): x is string => typeof x === "string") : [];
      return [{ id: fn.id.replace(/^(?:function|workflow):/, ""), name: typeof fn.name === "string" ? fn.name : fn.id, outputs }];
    });
  } catch {
    return [];
  }
}

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does `text` cite the function's id (`t_…`, `function:t_…`, `workflow:t_…`)? */
function citesFunctionId(text: string, fn: CatalogFunction): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])(?:function:|workflow:)?${escapeRe(fn.id)}(?![A-Za-z0-9_])`).test(text);
}

/** Does `text` name the function outside a backticked JSONPath? `$.result.Work Email` reads an output; it doesn't call "Work Email". */
function namesFunctionByName(text: string, fn: CatalogFunction): boolean {
  if (fn.name.trim().length < 3) return false;
  const prose = text.replace(/`\$[^`\n]*`/g, " ");
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRe(fn.name)}(?![A-Za-z0-9_])`, "i").test(prose);
}

/** Node kinds that can never call a workflow function: they read its outputs at most (ORCHID-563). */
const CANNOT_CALL: ReadonlySet<NodeKind> = new Set(["trigger", "code", "conditional", "delay", "message", "rep_task", "audiences"]);

/**
 * The catalog functions a node calls. A node whose kind can't call one calls none. When any node in the plan
 * cites a function's id, the id decides: a node that only mentions its name is reading its output. Otherwise
 * (plans that name functions only by name) a name outside a `$…` path counts.
 */
function calledFunctions(text: string, kind: NodeKind, catalog: CatalogFunction[], citedIds: ReadonlySet<string>): CatalogFunction[] {
  if (CANNOT_CALL.has(kind)) return [];
  // A step that cites a function's id says which one it calls. Its inputs may share a name with another
  // catalog function (an input named "Company Domain" beside the function "Company Domain"): the id decides.
  const cited = catalog.filter((fn) => citesFunctionId(text, fn));
  if (cited.length) return cited;
  if (/(?<![A-Za-z0-9_])(?:t|wf)_[A-Za-z0-9]{10,}(?![A-Za-z0-9_])/.test(text)) return [];
  return catalog.filter((fn) => !citedIds.has(fn.id) && namesFunctionByName(text, fn));
}

/** The type phrase `prompts/stages/plan.md` requires each `## Primitives` item to start with. */
export function nodeKind(text: string): NodeKind {
  const t = text.replace(/[*_`]/g, "").trim().toLowerCase();
  if (/^trigger\b/.test(t)) return "trigger";
  if (/^(subworkflow|workflow function|function call)\b/.test(t)) return "function_call";
  if (/^tool\b/.test(t)) return "tool";
  if (/^code\b/.test(t)) return "code";
  if (/^conditional\b/.test(t)) return "conditional";
  if (/^(agent|claygent)\b/.test(t)) return "agent";
  if (/^delay\b/.test(t)) return "delay";
  if (/^message\b/.test(t)) return "message";
  if (/^rep task\b/.test(t)) return "rep_task";
  if (/^(write|update|look up) (to|in) audiences\b/.test(t)) return "audiences";
  return "other";
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const nodeLabel = (node: PlanNode) => {
  const one = node.text.split("\n")[0]!.replace(/`/g, "").replace(/\s+/g, " ").trim();
  return one.length > 60 ? `${one.slice(0, 57)}...` : one;
};

/** Every backticked JSONPath a text writes (`$.a`, `$.a.b[0]`); `$` alone and shell variables are not paths. */
function pathsIn(text: string): string[] {
  return [...text.matchAll(/`(\$[^`\n]*)`/g)].map((m) => m[1]!.trim()).filter((p) => p === "$" || p.startsWith("$.") || p.startsWith("$["));
}

/** The backticked paths under each `inputs:` / `outputs:` clause of one node. */
function pathClauses(text: string): { inputs: string[]; outputs: string[] } {
  const out = { inputs: [] as string[], outputs: [] as string[] };
  const labels = [...text.matchAll(/\b(inputs?|outputs?)\s*:/gi)];
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const end = labels[i + 1]?.index ?? text.length;
    (label[1]!.toLowerCase().startsWith("in") ? out.inputs : out.outputs).push(...pathsIn(text.slice(start, end)));
  }
  return out;
}

/** Does an output path `out` satisfy a reference to `ref` (whole objects and parent paths included)? */
function produces(out: string, ref: string): boolean {
  if (out === ref || out === "$") return true;
  return ref.startsWith(`${out}.`) || ref.startsWith(`${out}[`) || out.startsWith(`${ref}.`) || out.startsWith(`${ref}[`);
}

function analyze(dir: string, planText: string): AnalyzedNode[] {
  const catalog = readCatalog(dir);
  const planNodes = primitiveNodes(planText);
  const citedIds = new Set(catalog.filter((fn) => planNodes.some((node) => citesFunctionId(node.text, fn))).map((fn) => fn.id));
  return planNodes.map((node, index) => {
    const kind = nodeKind(node.text);
    const functions = calledFunctions(node.text, kind, catalog, citedIds);
    const clauses = pathClauses(node.text);
    const published = functions.flatMap((fn) => fn.outputs.map((o) => `$.result.${o}`));
    // A trigger defines the paths its run starts with; every other node produces its declared outputs and
    // whatever function it calls publishes.
    const outputs = kind === "trigger" ? pathsIn(node.text) : [...new Set([...clauses.outputs, ...published])];
    return { node, index, kind, functions, inputs: clauses.inputs, declaredOutputs: clauses.outputs, outputs };
  });
}

/** The first earlier node that calls a function whose published output `ref` names without `$.result.`. */
function wrongFunctionPath(ref: string, nodes: AnalyzedNode[], reader: AnalyzedNode): { producer: AnalyzedNode; fn: CatalogFunction; output: string } | null {
  for (const producer of nodes) {
    if (producer.index >= reader.index) continue;
    for (const fn of producer.functions) {
      for (const output of fn.outputs) {
        if (output === "result") continue; // `$.result` itself is the whole published object
        if (ref === `$.${output}` || ref.startsWith(`$.${output}.`) || ref.startsWith(`$.${output}[`)) return { producer, fn, output };
      }
    }
  }
  return null;
}

function knownCapabilityError(assertion: AssertionLite, capability: string): string {
  return `contract.json: ${assertion.id} starts with cap:${capability}, which isn't a capability Greenware can check (known: ${CAPABILITY_IDS.join(", ")}). Drop the tag or use one of those ids`;
}

/** Spec: a `cap:` tag must name a known capability, so a typo cannot silently skip the Plan check. */
export function checkContractCapabilityTags(dir: string): string[] {
  const errors: string[] = [];
  for (const assertion of readAssertions(dir)) {
    const capability = capabilityOf(assertion.statement);
    if (capability && !CAPABILITIES[capability]) errors.push(knownCapabilityError(assertion, capability));
  }
  return errors;
}

/** Plan: check every `cap:` assertion against the type of its `pathNode`, then every output path against its producer. */
export function checkContractAgainstPlan(dir: string): string[] {
  const planFile = join(dir, "plan.md");
  if (!existsSync(planFile)) return [];
  const nodes = analyze(dir, readFileSync(planFile, "utf8"));
  const errors = checkContractCapabilityTags(dir);

  for (const assertion of readAssertions(dir)) {
    const capability = capabilityOf(assertion.statement);
    if (!capability || !CAPABILITIES[capability]) continue;
    const fact = CAPABILITIES[capability]!;
    if (!assertion.pathNode?.trim()) {
      errors.push(`contract.json: ${assertion.id} needs capability ${capability} but names no pathNode; point it at the planned node real rows must reach`);
      continue;
    }
    const key = norm(assertion.pathNode);
    const named = nodes.filter((n) => norm(n.node.text).includes(key) || norm(assertion.pathNode!) === `node ${n.node.n}` || assertion.pathNode === n.node.n);
    if (!named.length) {
      errors.push(`contract.json: ${assertion.id} needs capability ${capability}, but its pathNode "${assertion.pathNode}" names no node under plan.md "## Primitives". Name the planned node real rows must reach`);
      continue;
    }
    if (named.some((n) => fact.provides.includes(n.kind))) continue;
    const node = named[0]!;
    const fix = fact.fix.charAt(0).toUpperCase() + fact.fix.slice(1);
    const codeNote = node.kind === "code" && fact.codeNote ? ` A code node ${fact.codeNote}.` : "";
    errors.push(
      `contract.json: ${assertion.id} needs capability ${capability} at node ${node.node.n} ("${nodeLabel(node.node)}", ${node.kind}), but the ${KIND_NAME[node.kind]} cannot provide it: ${fact.why}.${codeNote} ${fix}`,
    );
  }

  errors.push(...outputPathErrors(nodes), ...listInputErrors(nodes));
  return [...new Set(errors)];
}

/** An opt-out list step reads one field of an earlier node: one no node names would look up nobody (ORCHID-762). */
function listInputErrors(nodes: AnalyzedNode[]): string[] {
  return nodes.filter((n) => namedLists(n.node.text.split("\n")[0]!, true).length > 0).flatMap((n) =>
    n.inputs.filter((ref) => ref !== "$" && !ref.startsWith("$.result")).flatMap((ref) => {
      const earlier = nodes.slice(0, n.index);
      if (earlier.some((x) => x.outputs.some((out) => produces(out, ref)))) return [];
      const known = [...new Set(earlier.flatMap((x) => x.outputs))].filter((x) => x !== "$");
      return [`plan.md: node ${n.node.n}, an opt-out list step, reads ${ref}, and no earlier node gives that, so it would clear nobody. ${known.length ? `The earlier nodes give ${known.slice(0, 12).join(", ")}` : "No earlier node names what it gives"}. Point it at one of them, or add ${ref} under the \`outputs:\` of the node that gives it. If no row of this play has one, take the step and its rule out and write under "## Graph": ${nothingToLookUp(namedLists(n.node.text.split("\n")[0]!, true)[0]!)}`];
    }));
}

function outputPathErrors(nodes: AnalyzedNode[]): string[] {
  const errors: string[] = [];

  // A function call can only publish `$.result.<output>`; a plan that declares another path would build
  // an input mapping Clay can't serve (#201's `$.<name>` vs `$.result`).
  for (const node of nodes) {
    for (const fn of node.functions) {
      const expected = fn.outputs.map((o) => `$.result.${o}`);
      if (!expected.length) continue;
      for (const declared of node.declaredOutputs) {
        if (expected.some((e) => produces(e, declared))) continue;
        errors.push(
          `plan.md: node ${node.node.n} calls ${fn.id}, whose published outputs are ${expected.join(", ")}; it declares ${declared}. A function call publishes its outputs under $.result`,
        );
      }
    }
  }

  for (const node of nodes) {
    const refs = new Set([...node.inputs, ...pathsIn(node.node.text).filter((p) => !node.outputs.includes(p))]);
    for (const ref of refs) {
      if (ref === "$") continue;
      if (nodes.slice(0, node.index).some((producer) => producer.outputs.some((out) => produces(out, ref)))) continue;
      const wrong = wrongFunctionPath(ref, nodes, node);
      if (wrong) {
        errors.push(
          `plan.md: node ${node.node.n} reads ${ref}, but node ${wrong.producer.node.n} calls ${wrong.fn.id}, which publishes $.result.${wrong.output}; use $.result.${wrong.output}`,
        );
        continue;
      }
      // A trigger field can look like `$.domain`; only a path that is clearly a node output (`$.result.…`)
      // is required to have a producer here.
      if (!ref.startsWith("$.result")) continue;
      const later = nodes.slice(node.index + 1).filter((producer) => producer.outputs.some((out) => produces(out, ref)));
      if (later.length) {
        errors.push(`plan.md: node ${node.node.n} reads ${ref}, but the only node that produces it is node ${later[0]!.node.n}; a producer must come before the node that reads it`);
      } else {
        errors.push(`plan.md: node ${node.node.n} reads ${ref}, but no earlier node produces it. Declare it under the producer's outputs: \`outputs: ${ref}\``);
      }
    }
  }
  return errors;
}
