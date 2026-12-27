import { bareId, functionRef, type GraphNode, graphNodes } from "./function-contracts.ts";
import type { Called } from "./list-use.ts";
import type { Pin } from "./pins.ts";

/**
 * What the rules about a draft's opt-out lists (list-use.ts) need from Clay besides its graph (ORCHID-762): what a step is
 * declared to give, what the functions it calls do, and what a function hands its caller. All of it is read, never changed.
 */

/** A read of the client's workspace. */
export type Read = (args: string[]) => { exitCode: number; json?: unknown };

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const once = <T>(fn: (key: string) => T): ((key: string) => T) => {
  const kept = new Map<string, T>();
  return (key) => {
    if (!kept.has(key)) kept.set(key, fn(key));
    return kept.get(key)!;
  };
};

/** The published version of each workflow a draft calls, read once. Null: it has none, or it can't be read. */
export const calledVersions = (read: Read): Called => once((id) => {
  const version = (read(["workflows", "get", bareId(id)]).json as { publishedSnapshotId?: unknown } | undefined)?.publishedSnapshotId;
  if (typeof version !== "string") return null;
  const got = read(["workflows", "snapshots", "get", bareId(id), version]);
  return got.exitCode === 0 ? got.json : null;
});

/** A function's graph with what its outputs are bound to: null when that can't be read. */
export function withOutputs(read: Read, workflowId: string, graph: unknown): unknown {
  const outputs = read(["workflows", "get-outputs", workflowId]);
  const refs = outputs.exitCode === 0 ? (outputs.json as { outputRefs?: unknown } | undefined)?.outputRefs : undefined;
  return { ...(graph as object), outputRefs: isRecord(refs) ? refs : null };
}

/** `$.a.b[0]`, `["a"].b` and `a.b[*]` as Clay's own lists write them: `a.b[]`. */
const plain = (path: string) => path.replace(/^\$/, "").replace(/\[["']([^"']+)["']\]/g, ".$1").replace(/\[(?:\d+|\*)\]/g, "[]").replace(/^\./, "");

/** Every field a schema declares, by its path: JSON Schema, or Clay's flat fields. */
function schemaPaths(schema: unknown, at = ""): string[] {
  if (!isRecord(schema)) return [];
  const flat = !at && !isRecord(schema.properties) && schema.type !== "object" && schema.type !== "array";
  const fields = isRecord(schema.properties) ? schema.properties : flat ? schema : {};
  const own = Object.entries(fields).flatMap(([name, x]) => [`${at}${at ? "." : ""}${name}`, ...schemaPaths(x, `${at}${at ? "." : ""}${name}`)]);
  return isRecord(schema.items) ? [...own, ...schemaPaths(schema.items, `${at}[]`)] : own;
}
const underResult = (paths: string[]) => (paths.length ? ["success", "result", ...paths.map((x) => `result.${x}`)] : []);

/** The paths a step is declared to give, by its trigger, its schema, its action or the function it calls. Empty: nothing says. */
function declaredPaths(graph: unknown, id: string, read: Read): string[] {
  const triggers = (graph as { summary?: { triggers?: unknown } } | null)?.summary?.triggers;
  const trigger = (Array.isArray(triggers) ? triggers.filter(isRecord) : []).find((t) => t.nodeId === id);
  if (trigger) {
    const got = read(["workflows", "triggers", "get", String(trigger.id)]).json;
    // An audience's fields are read as `$.fields.email`, and flattened as `$.email`.
    return isRecord(got) ? [got.inputSchema, got.outputSchema].flatMap((x) => (isRecord(x) ? schemaPaths(x) : [])).flatMap((x) => (x.startsWith("fields.") ? [x, x.slice(7)] : [x])) : [];
  }
  const n = graphNodes(graph).find((x) => String(x.id ?? x.nodeId) === id);
  if (!n) return [];
  if (n.nodeType === "code" || n.nodeType === "agent") return schemaPaths(n.outputSchema);
  const outputsOf = (fn: string) => {
    const got = read(["functions", "get", functionRef({ id: fn })]).json;
    return underResult(schemaPaths(isRecord(got) ? got.outputSchema : undefined));
  };
  if (n.nodeType === "subworkflow_call") return typeof n.subworkflowId === "string" ? outputsOf(`workflow:${bareId(n.subworkflowId)}`) : [];
  const [tool, ...more] = n.nodeType === "tool" && Array.isArray(n.tools) ? n.tools.filter(isRecord) : [];
  if (!tool || more.length) return [];
  if (typeof tool.tableId === "string") return outputsOf(tool.tableId);
  if (typeof tool.actionPackageId !== "string" || typeof tool.actionKey !== "string") return [];
  const params = (read(["workflows", "actions", "schema", tool.actionPackageId, tool.actionKey]).json as { outputParameters?: unknown } | undefined)?.outputParameters;
  return underResult((Array.isArray(params) ? params.filter(isRecord) : []).flatMap((x) => (typeof x.outputPath === "string" ? [plain(x.outputPath)] : [])));
}

/** What Clay lists of a step's fields holds a path: the path itself, or a part of a field nothing more is said of. */
function gives(paths: readonly string[], path: string): boolean {
  if (!path || paths.includes(path)) return true;
  const parts = path.replace(/\[\]/g, ".[]").split(".").filter(Boolean);
  for (let i = parts.length - 1; i > 0; i--) {
    const above = parts.slice(0, i).join(".").replace(/\.\[\]/g, "[]");
    if (paths.includes(above)) return !paths.some((x) => x.startsWith(`${above}.`) || x.startsWith(`${above}[]`));
  }
  return false;
}

/**
 * The field an input is pinned to that the step or trigger it comes from isn't declared to give, with the ones it is. Null
 * when it is declared, or nothing says what that step gives.
 */
export function undeclared(graph: unknown, pin: Pin, read: Read): { from: string; path: string; known: string[] } | null {
  const paths = [...new Set(declaredPaths(graph, pin.from, read))];
  if (!paths.length || gives(paths, plain(pin.path))) return null;
  const node = graphNodes(graph).find((x: GraphNode) => String(x.id ?? x.nodeId) === pin.from);
  return { from: node?.name && node.nodeType !== "trigger" ? JSON.stringify(node.name) : "the trigger", path: `$.${pin.path}`, known: paths.filter((x) => x !== "success" && x !== "result").map((x) => `$.${x}`) };
}
