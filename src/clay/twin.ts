import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../core/factory.ts";
import { readJson, sha256, writeJson } from "../core/fsutil.ts";
import { z } from "zod";
import { commandPath } from "./classes.ts";

/**
 * A stateful digital twin of the Clay Workflows CLI (StrongDM's "digital twin" idea).
 * It reproduces the shapes and the traps agents hit on the real CLI, with no account or credits:
 * - `nodes update` replaces `incomingEdges` wholesale (edges you leave out disappear)
 * - `graph validate` exits 0 with valid=false; conditionals need an `isDefaultRoute` edge;
 *   tool nodes need exactly one `tools` entry; agent nodes need a prompt
 * - `defaultTargetNodeId` passes validation but the run fails with "no default route connected"
 * - every edit takes a snapshot; publish pins the latest snapshot
 * Commands it does not simulate fall back to recorded fixtures (see clayx).
 */

const Edge = z.object({ sourceNode: z.string(), ruleId: z.string().optional(), routeId: z.string().optional(), isDefaultRoute: z.boolean().optional() });
const NodeRec = z.record(z.string(), z.unknown()).and(z.object({ id: z.string(), nodeType: z.string(), name: z.string() }));
const Trigger = z.object({ id: z.string(), nodeId: z.string(), triggerType: z.string() });
const Row = z.object({ id: z.string(), origin: z.string(), data: z.record(z.string(), z.unknown()) });
const Run = z.object({ id: z.string(), workflowId: z.string(), rowId: z.string(), snapshotId: z.string(), status: z.string(), error: z.string().optional(), dataCreditsUsed: z.number(), actionCreditsUsed: z.number() });
const Snapshot = z.object({ id: z.string(), hash: z.string(), createdAt: z.string(), nodeCount: z.number(), edgeCount: z.number() });
const Workflow = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  publishedSnapshotId: z.string().nullable().default(null),
  versions: z.number().default(0),
  triggers: z.array(Trigger).default([]),
  nodes: z.array(NodeRec).default([]),
  snapshots: z.array(Snapshot).default([]),
  testRows: z.array(Row).default([]),
});
const State = z.object({ seq: z.number().default(0), workflows: z.record(z.string(), Workflow).default({}), runs: z.record(z.string(), Run).default({}) });
type State = z.infer<typeof State>;
type Wf = z.infer<typeof Workflow>;
type NodeT = z.infer<typeof NodeRec>;

interface CatalogParam {
  name: string;
  required?: boolean;
  type?: string;
}
interface CatalogAction {
  packageId: string;
  actionKey: string;
  displayName: string;
  category?: string;
  inputParameters: CatalogParam[];
  outputParameters: unknown[];
  creditsPerRun?: number;
  requiresAppAccount?: string;
  writesOutsideClay?: boolean;
}
interface CatalogFunction {
  id: string;
  name: string;
  inputSchema: { required?: string[] };
  [k: string]: unknown;
}
interface Catalog {
  actions: CatalogAction[];
  functions: CatalogFunction[];
  appAccounts: unknown[];
}

let catalogCache: Catalog | null = null;
export function twinCatalog(): Catalog {
  if (!catalogCache) catalogCache = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "default", "catalog.json"), "utf8")) as Catalog;
  return catalogCache;
}

function toolOf(n: NodeT): { toolType?: string; actionKey?: string; actionPackageId?: string; tableId?: string; inputMappingConfig?: Record<string, unknown> } | null {
  const tools = (n as Record<string, unknown>).tools;
  return Array.isArray(tools) && tools.length === 1 ? (tools[0] as never) : null;
}

export interface TwinResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const WS = { id: "ws_demo", name: "Demo Workspace (twin)" };
const ok = (v: unknown): TwinResult => ({ exitCode: 0, stdout: `${JSON.stringify({ ...(v as object), workspace: WS })}\n`, stderr: "" });
const fail = (exitCode: number, code: string, message: string): TwinResult => ({ exitCode, stdout: "", stderr: `${JSON.stringify({ error: { code, message } })}\n` });

/** Sample "real" source rows for test-data seed (origin=source, not ai). */
const SEED_ROWS = [
  { domain: "northbeam.io", name: "Northbeam", employees: 180, country: "US", industry: "Software Development" },
  { domain: "ledgerly.com", name: "Ledgerly", employees: 420, country: "US", industry: "Financial Services" },
  { domain: "pathwise.ai", name: "Pathwise", employees: 65, country: "CA", industry: "Software Development" },
  { domain: "brightloop.co.uk", name: "Brightloop", employees: 240, country: "GB", industry: "Software Development" },
  { domain: "acme-agency.com", name: "Acme Agency", employees: 30, country: "US", industry: "Marketing Services" },
];

function flag(args: string[], name: string): string | undefined {
  const key = `--${name}`;
  const i = args.findIndex((a) => a === key || a.startsWith(`${key}=`));
  const match = args[i];
  return match === key ? args[i + 1] : match?.slice(key.length + 1);
}

function positionals(args: string[], pathLen: number): string[] {
  const out: string[] = [];
  for (let i = pathLen; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (!a.includes("=")) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function readInput(raw: string | undefined, cwd: string): unknown {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  if (t === "-") return JSON.parse(readFileSync(0, "utf8"));
  const p = isAbsolute(t) ? t : resolve(cwd, t);
  return JSON.parse(readFileSync(p, "utf8"));
}

function edgesOf(n: NodeT): z.infer<typeof Edge>[] {
  const e = (n as Record<string, unknown>).incomingEdges;
  return Array.isArray(e) ? (e as unknown[]).map((x) => Edge.parse(x)) : [];
}

function allEdges(wf: Wf): Array<{ sourceNodeId: string; targetNodeId: string; routingCriteria?: string; isDefaultRoute?: boolean }> {
  return wf.nodes.flatMap((n) =>
    edgesOf(n).map((e) => ({
      sourceNodeId: e.sourceNode,
      targetNodeId: n.id,
      routingCriteria: e.isDefaultRoute ? "default" : (e.ruleId ?? e.routeId),
      isDefaultRoute: e.isDefaultRoute,
    })),
  );
}

interface Issue {
  code: string;
  message: string;
  nodeId?: string;
}

export function validateGraph(wf: Wf): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const ids = new Set([...wf.nodes.map((n) => n.id), ...wf.triggers.map((t) => t.nodeId)]);
  const edges = allEdges(wf);
  if (!wf.triggers.length) errors.push({ code: "no_trigger", message: "Workflow has no trigger" });
  for (const t of wf.triggers) {
    if (!edges.some((e) => e.sourceNodeId === t.nodeId)) errors.push({ code: "unwired_trigger", message: `Trigger ${t.id} has no outgoing edge (rows fail with "Workflow has no initial node")`, nodeId: t.nodeId });
  }
  for (const e of edges) {
    if (!ids.has(e.sourceNodeId)) errors.push({ code: "dangling_edge", message: `Edge into ${e.targetNodeId} comes from unknown node ${e.sourceNodeId}`, nodeId: e.targetNodeId });
  }
  for (const n of wf.nodes) {
    const rec = n as Record<string, unknown>;
    if (n.nodeType === "tool" && !rec.message && !rec.repTask) {
      const tool = toolOf(n);
      if (!tool) errors.push({ code: "tool_not_configured", message: `Tool node "${n.name}" needs exactly one tools entry`, nodeId: n.id });
      else {
        const mapped = Object.keys(tool.inputMappingConfig ?? {});
        let required: string[] = [];
        if (tool.toolType === "clay_action") {
          const a = twinCatalog().actions.find((x) => x.actionKey === tool.actionKey && x.packageId === tool.actionPackageId);
          if (!a) errors.push({ code: "unknown_action", message: `Tool node "${n.name}" uses ${tool.actionPackageId}/${tool.actionKey}, which is not in the workspace catalog`, nodeId: n.id });
          else required = a.inputParameters.filter((p) => p.required).map((p) => p.name);
        } else if (tool.toolType === "clay_function") {
          const fn = twinCatalog().functions.find((x) => x.id === tool.tableId);
          if (!fn) errors.push({ code: "unknown_function", message: `Tool node "${n.name}" calls function ${tool.tableId}, which does not exist`, nodeId: n.id });
          else required = fn.inputSchema.required ?? [];
        }
        for (const r of required) {
          if (!mapped.includes(r)) errors.push({ code: "missing_required_input", message: `Tool node "${n.name}" does not map required input "${r}" (tools[0].inputMappingConfig)`, nodeId: n.id });
        }
      }
    }
    if (n.nodeType === "agent" && !rec.agentPrompt && !rec.agentClaygentId) {
      errors.push({ code: "agent_no_prompt", message: `Agent node "${n.name}" has no prompt (send agentName and agentPrompt together)`, nodeId: n.id });
    }
    if (n.nodeType === "conditional") {
      const out = edges.filter((e) => e.sourceNodeId === n.id);
      if (!out.some((e) => e.isDefaultRoute)) {
        if (rec.defaultTargetNodeId) warnings.push({ code: "default_target_node_id", message: `Conditional "${n.name}" uses defaultTargetNodeId; runs fail with "no default route connected". Add an isDefaultRoute edge.`, nodeId: n.id });
        else errors.push({ code: "conditional_no_default_route", message: `Conditional "${n.name}" has no isDefaultRoute edge`, nodeId: n.id });
      }
    }
    if (!edgesOf(n).length) warnings.push({ code: "unreachable", message: `Node "${n.name}" has no incoming edge`, nodeId: n.id });
  }
  return { errors, warnings };
}

function mermaid(wf: Wf): string {
  const lines = ["flowchart TD"];
  const label = (s: string) => s.replace(/["[\]{}()]/g, "");
  for (const t of wf.triggers) lines.push(`  ${t.nodeId}(["${label(t.triggerType)}"])`);
  for (const n of wf.nodes) {
    const shape = n.nodeType === "conditional" ? [`{"`, `"}`] : n.nodeType === "code" ? [`[["`, `"]]`] : n.nodeType === "tool" ? [`("`, `")`] : [`["`, `"]`];
    lines.push(`  ${n.id}${shape[0]}${label(n.name)}${shape[1]}`);
  }
  for (const e of allEdges(wf)) lines.push(`  ${e.sourceNodeId} -->${e.routingCriteria ? `|${label(e.routingCriteria)}|` : ""} ${e.targetNodeId}`);
  return lines.join("\n");
}

function estimate(wf: Wf) {
  let data = 0;
  for (const n of wf.nodes) {
    const tool = n.nodeType === "tool" ? toolOf(n) : null;
    if (tool?.toolType === "clay_action") data += twinCatalog().actions.find((a) => a.actionKey === tool.actionKey)?.creditsPerRun ?? 2;
    else if (tool?.toolType === "clay_function") data += 1;
    if (n.nodeType === "agent") data += 1;
    if (n.nodeType === "conditional" && (n as Record<string, unknown>).conditionalMode === "agentic") data += 1;
  }
  return { data, action: wf.nodes.length, isEstimate: true, hasFanOut: wf.nodes.some((n) => ["repeat", "map", "fork"].includes(n.nodeType)) };
}

export class ClayTwin {
  private readonly path: string;
  constructor(factoryRoot: string) {
    this.path = join(factoryRoot, ".greenware", "twin", "state.json");
  }

  private load(): State {
    return existsSync(this.path) ? readJson(this.path, State) : State.parse({});
  }
  private save(s: State) {
    writeJson(this.path, s);
  }
  private id(s: State, prefix: string) {
    s.seq += 1;
    return `${prefix}_twin${s.seq}`;
  }
  private snapshot(s: State, wf: Wf) {
    const edges = allEdges(wf);
    wf.snapshots.unshift({
      id: this.id(s, "snap"),
      hash: sha256([JSON.stringify(wf.triggers), JSON.stringify(wf.nodes)]).slice(0, 16),
      createdAt: new Date().toISOString(),
      nodeCount: wf.nodes.length,
      edgeCount: edges.length,
    });
  }

  /** Simulate a `clay` call. Returns null when the twin has no model of the command (caller falls back to fixtures). */
  exec(args: string[], cwd: string): TwinResult | null {
    // Help is answered by clayx from the command list; the twin never runs a command for a help request.
    if (args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
    const path = commandPath(args);
    const key = path.join(" ");
    const cat = twinCatalog();
    const pos0 = positionals(args, path.length);
    switch (key) {
      case "workflows actions list":
        return ok({ data: cat.actions.map((a) => ({ actionKey: a.actionKey, actionPackageId: a.packageId, name: a.displayName, category: a.category })) });
      case "workflows actions search": {
        const q = (flag(args, "query") ?? pos0.join(" ")).toLowerCase();
        const words = q.split(/\s+/).filter(Boolean);
        const hits = cat.actions.filter((a) => words.some((w) => `${a.displayName} ${a.actionKey} ${a.category ?? ""}`.toLowerCase().includes(w)));
        return ok({ data: hits.map((a) => ({ actionKey: a.actionKey, actionPackageId: a.packageId, name: a.displayName, category: a.category })) });
      }
      case "workflows actions schema": {
        const a = cat.actions.find((x) => x.packageId === pos0[0] && x.actionKey === pos0[1]);
        if (!a) return fail(6, "not_found", `No action ${pos0[0]}/${pos0[1]} in this workspace`);
        const { creditsPerRun: _c, category: _k, ...schema } = a;
        return ok({ ...schema, inputOptionsIncluded: args.includes("--include-options"), dynamicParameters: [] });
      }
      case "functions list":
        return ok({ data: cat.functions.map((f) => ({ id: f.id, name: f.name, kind: f.kind, description: f.description })) });
      case "functions get": {
        // Clay accepts the id with or without its "function:" prefix.
        const bare = (id: string | undefined) => (id ?? "").replace(/^function:/, "");
        const fn = cat.functions.find((x) => bare(x.id) === bare(pos0[0]));
        if (!fn) return fail(6, "not_found", `No function ${pos0[0]}`);
        return ok(fn);
      }
      case "app-accounts list":
        return ok({ data: cat.appAccounts });
    }
    if (!key.startsWith("workflows") && !key.startsWith("approvals")) return null;
    const s = this.load();
    const pos = positionals(args, path.length);
    const getWf = (id: string | undefined): Wf | TwinResult => (id && s.workflows[id]) || fail(6, "not_found", `No workflow with id ${id ?? "(missing)"}`);
    let input: unknown;
    try {
      input = readInput(flag(args, "input") ?? (key === "workflows test-data add" ? flag(args, "rows") : undefined), cwd);
    } catch (e) {
      return fail(2, "validation_error", `--input is not valid JSON: ${(e as Error).message}`);
    }
    const done = (r: TwinResult) => {
      if (r.exitCode === 0) this.save(s);
      return r;
    };

    switch (key) {
      case "workflows list":
        return ok({ data: Object.values(s.workflows).map((w) => ({ id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId })) });
      case "workflows create": {
        const name = flag(args, "name") ?? "Untitled workflow";
        const id = this.id(s, "wf");
        s.workflows[id] = Workflow.parse({ id, name, createdAt: new Date().toISOString() });
        const w = s.workflows[id]!;
        return done(ok({ id, name, description: null, publishedSnapshotId: null, url: `https://app.clay.com/workflows/${id}`, createdAt: w.createdAt, creator: { id: "usr_demo" } }));
      }
      case "workflows get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId, url: `https://app.clay.com/workflows/${w.id}` });
      }
      case "workflows update": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const name = flag(args, "name");
        if (name) w.name = name;
        return done(ok({ id: w.id, name: w.name }));
      }
      case "workflows triggers create": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const spec = (input ?? {}) as { triggerType?: string };
        if (!spec.triggerType) return fail(2, "validation_error", "--input must include triggerType");
        const t = { id: this.id(s, "trg"), nodeId: this.id(s, "tn"), triggerType: spec.triggerType };
        w.triggers.push(t);
        this.snapshot(s, w);
        return done(ok({ resourceType: "trigger", resourceId: t.id, workflowNodeId: t.nodeId, operation: "created" }));
      }
      case "workflows triggers list": {
        const id = flag(args, "workflow-id");
        const workflows = Object.values(s.workflows).filter((w) => !id || w.id === id);
        return ok({ data: workflows.flatMap((w) => w.triggers.map((t) => ({ ...t, reactionSettings: { workflowId: w.id } }))) });
      }
      case "workflows triggers update": {
        const w = Object.values(s.workflows).find((w) => w.triggers.some((t) => t.id === pos[0]));
        const trigger = w?.triggers.find((t) => t.id === pos[0]);
        if (!w || !trigger) return fail(6, "not_found", `No trigger ${pos[0]}`);
        this.snapshot(s, w);
        return done(ok({ resourceType: "trigger", resourceId: trigger.id, workflowNodeId: trigger.nodeId, operation: "updated" }));
      }
      case "workflows nodes create":
      case "workflows nodes insert": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const spec = (input ?? {}) as Record<string, unknown>;
        if (typeof spec.nodeType !== "string" || typeof spec.name !== "string") {
          return fail(2, "validation_error", "node spec needs nodeType and name (not type/title)");
        }
        if (spec.nodeType === "classify") return fail(2, "validation_error", 'There is no "classify" nodeType. A Classify step is a Use AI tool node.');
        for (const e of (spec.incomingEdges as unknown[] | undefined) ?? []) {
          const r = Edge.safeParse(e);
          if (!r.success) return fail(2, "validation_error", "incomingEdges entries use { sourceNode } (sourceNodeId exists only on the read side)");
        }
        const node = { ...spec, id: this.id(s, "nd") } as NodeT;
        w.nodes.push(node);
        this.snapshot(s, w);
        return done(ok({ nodeId: node.id, operation: "created", appliedUpdates: Object.keys(spec).map((field) => ({ field, success: true })) }));
      }
      case "workflows nodes get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        return ok({ node: n });
      }
      case "workflows nodes update": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        const spec = (input ?? {}) as Record<string, unknown>;
        // Like the real CLI: top-level fields replace; incomingEdges is a FULL replacement, not a merge.
        Object.assign(n, spec, { id: n.id });
        this.snapshot(s, w);
        return done(ok({ nodeId: n.id, operation: Object.keys(spec).length ? "updated" : "noop", appliedUpdates: Object.keys(spec).map((field) => ({ field, success: true })) }));
      }
      case "workflows nodes delete": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const before = w.nodes.length;
        w.nodes = w.nodes.filter((x) => x.id !== pos[1]);
        if (w.nodes.length === before) return fail(6, "not_found", `No node ${pos[1]}`);
        this.snapshot(s, w);
        return done(ok({ nodeId: pos[1], operation: "deleted" }));
      }
      case "workflows graph get": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const full = flag(args, "mode") === "full";
        return ok({
          mode: full ? "full" : "summary",
          summary: {
            workflowId: w.id,
            workflowName: w.name,
            workflowUrl: `https://app.clay.com/workflows/${w.id}`,
            triggers: w.triggers.map((t) => ({ id: t.id, nodeId: t.nodeId, triggerType: t.triggerType })),
            nodeCount: w.nodes.length,
            nodes: w.nodes.map((n) => ({ id: n.id, name: n.name, nodeType: n.nodeType, contentPreview: null })),
            edges: allEdges(w).map(({ isDefaultRoute: _d, ...e }) => e),
          },
          nodes: full ? w.nodes : undefined,
        });
      }
      case "workflows graph validate": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const { errors, warnings } = validateGraph(w);
        return ok({ valid: errors.length === 0, errors, warnings, suggestions: [] }); // exit 0 either way, like the real CLI
      }
      case "workflows diagram": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ format: "mermaid", diagram: mermaid(w) });
      }
      case "workflows estimate-credits": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const nodeId = flag(args, "node");
        const nodes = nodeId ? w.nodes.filter((n) => n.id === nodeId) : w.nodes;
        return ok({ workflow: { id: w.id }, version: args.includes("--published") ? "published" : "draft", estimatedCredits: nodes.length ? estimate({ ...w, nodes }) : null });
      }
      case "workflows snapshots list": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ data: w.snapshots });
      }
      case "workflows snapshots restore": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return fail(2, "validation_error", "The twin does not keep full graph history; rebuild the node instead.");
      }
      case "workflows test-data seed": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        if (w.testRows.length) return fail(2, "validation_error", "Test dataset is not empty");
        w.testRows = SEED_ROWS.map((data) => ({ id: this.id(s, "wfts"), origin: "source", data }));
        return done(ok({ trigger: { id: flag(args, "trigger") ?? w.triggers[0]?.id }, data: w.testRows.map((r) => ({ id: r.id, label: String(r.data.domain), origin: r.origin })) }));
      }
      case "workflows test-data list": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ data: w.testRows.map((r) => ({ id: r.id, label: String(r.data.domain), origin: r.origin, data: r.data })) });
      }
      case "workflows test-data add": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const rows = Array.isArray(input) ? input : [input];
        if (w.testRows.length + rows.length > 50) return fail(2, "validation_error", "A test dataset holds at most 50 rows");
        const added = rows.map((data) => ({ id: this.id(s, "wfts"), origin: "user", data: (data ?? {}) as Record<string, unknown> }));
        w.testRows.push(...added);
        return done(ok({ data: added.map((r) => ({ id: r.id, origin: r.origin })) }));
      }
      case "workflows test-data delete": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const ids = flag(args, "rows")?.split(",");
        if (!ids?.length) return fail(2, "validation_error", "--rows must name the rows to delete");
        const prior = w.testRows.length;
        w.testRows = w.testRows.filter((r) => !ids.includes(r.id));
        return done(ok({ deletedCount: prior - w.testRows.length }));
      }
      case "workflows test-data run": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const want = flag(args, "rows");
        const rows = want ? w.testRows.filter((r) => want.split(",").includes(r.id)) : w.testRows;
        if (!rows.length) return fail(2, "validation_error", "No test rows to run; seed or add rows first");
        const { errors, warnings } = validateGraph(w);
        const est = estimate(w);
        const snap = w.snapshots[0]?.id ?? "snap_none";
        const data = rows.map((r) => {
          const broken = errors.length > 0 || warnings.some((x) => x.code === "default_target_node_id");
          const run = {
            id: this.id(s, "wfr"),
            workflowId: w.id,
            rowId: r.id,
            snapshotId: snap,
            status: broken ? "failed" : "completed",
            error: errors[0]?.message ?? (broken ? "no default route connected" : undefined),
            dataCreditsUsed: broken ? 0 : est.data,
            actionCreditsUsed: broken ? 0 : est.action,
          };
          s.runs[run.id] = run;
          return { row: { id: r.id }, run: { id: run.id } };
        });
        return done(ok({ trigger: { id: w.triggers[0]?.id }, data, failedRows: [] }));
      }
      case "workflows runs get": {
        const run = s.runs[pos[0] ?? ""];
        if (!run) return fail(6, "not_found", `No run ${pos[0]}`);
        const w = s.workflows[run.workflowId]!;
        const row = w.testRows.find((r) => r.id === run.rowId);
        return ok({
          runId: run.id,
          workflow: { id: w.id, name: w.name },
          status: run.status,
          startedAt: new Date().toISOString(),
          duration: "4s",
          error: run.error,
          dataCreditsUsed: run.dataCreditsUsed,
          actionCreditsUsed: run.actionCreditsUsed,
          progress: { completed: run.status === "completed" ? w.nodes.length : 0, active: 0, waiting: 0, failed: run.status === "failed" ? 1 : 0, pending: 0, paused: 0, total: w.nodes.length, percentage: run.status === "completed" ? 100 : 0 },
          input: row?.data,
          nodes: w.nodes.map((n) => ({ nodeId: n.id, nodeName: n.name, nodeType: n.nodeType, status: run.status === "completed" ? "completed" : "skipped" })),
        });
      }
      case "workflows runs list": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        return ok({ data: Object.values(s.runs).filter((r) => r.workflowId === w.id).map((r) => ({ runId: r.id, status: r.status })) });
      }
      case "workflows nodes test": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        const n = w.nodes.find((x) => x.id === pos[1]);
        if (!n) return fail(6, "not_found", `No node ${pos[1]}`);
        const est = estimate({ ...w, nodes: [n] });
        const runId = this.id(s, "wfr");
        s.runs[runId] = { id: runId, workflowId: w.id, rowId: "partial", snapshotId: w.snapshots[0]?.id ?? "snap_none", status: "completed", dataCreditsUsed: est.data, actionCreditsUsed: est.action };
        return done(ok({ runId, workflow: { id: w.id }, nodeId: n.id, status: "completed" }));
      }
      // GW_TWIN_PUBLISH_APPROVAL=1 models a workspace that requires approval to publish: publish answers
      // approval_required, and approving the request performs the publish.
      case "approvals get": {
        const m = /^aar_twinpub(.+)$/.exec(pos[0] ?? "");
        if (!m) return fail(6, "not_found", `No approval request ${pos[0]}`);
        const w = s.workflows[`wf_${m[1]}`];
        return ok({ id: pos[0], action: "workflows.publish", input: { workflowId: `wf_${m[1]}`, input: { launchSequences: false } }, decision: w?.publishedSnapshotId ? "approved" : null });
      }
      case "approvals approve": {
        const m = /^aar_twinpub(.+)$/.exec(pos[0] ?? "");
        const w = m ? s.workflows[`wf_${m[1]}`] : undefined;
        if (!w) return fail(6, "not_found", `No approval request ${pos[0]}`);
        w.versions += 1;
        w.publishedSnapshotId = w.snapshots[0]?.id ?? null;
        return done(ok({ id: pos[0], decision: "approved", result: { body: { workflow: { id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId }, publishedVersion: { id: `ver_${w.versions}`, number: w.versions } } } }));
      }
      case "workflows publish": {
        const w = getWf(pos[0]);
        if ("exitCode" in w) return w;
        if (process.env.GW_TWIN_PUBLISH_APPROVAL === "1") {
          return { exitCode: 1, stdout: "", stderr: `${JSON.stringify({ error: { code: "approval_required", message: "Approval required for this action.", details: { actionApprovalRequestId: `aar_twinpub${w.id.slice(3)}` } } })}\n` };
        }
        const { errors } = validateGraph(w);
        if (errors.length) return fail(2, "validation_error", `Cannot publish: ${errors[0]!.message}`);
        w.versions += 1;
        w.publishedSnapshotId = w.snapshots[0]?.id ?? null;
        return done(
          ok({
            workflow: { id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId, url: `https://app.clay.com/workflows/${w.id}` },
            publishedVersion: { id: `ver_${w.versions}`, number: w.versions, name: flag(args, "name") ?? null, publishedAt: new Date().toISOString() },
            sequenceLaunches: args.includes("--no-launch-sequences") ? undefined : { launched: [] },
          }),
        );
      }
      default:
        return null;
    }
  }
}
