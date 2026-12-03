/**
 * The functions a published play calls, as Gate B approved them (ORCHID-294, GitHub #148).
 *
 * A function call always runs the function's latest published version: re-publishing a shared function changes
 * every live play that calls it, and Clay has no pin. So when a play publishes (the engine step right after Gate B),
 * the engine records each called function's contract (a hash of its inputs and outputs) and, for a workflow
 * function, the published snapshot of its workflow (its version; Clay reports no function version). `gw check`
 * compares them with what Clay serves now. Read-only: nothing here writes to Clay.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { calledFunctions, type CalledFunction, functionRef, type Read, schemaFields } from "./function-contracts.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { listPlays, playDir, type PlayRef, refString } from "./play.ts";

export const FUNCTION_RECORD = "function-contracts.json";

const RecordedFunction = z.object({
  id: z.string(),
  kind: z.enum(["workflow_function", "table_function"]),
  name: z.string(),
  inputs: z.array(z.string()),
  outputs: z.array(z.string()),
  hash: z.string(),
  /** A workflow function's published snapshot when recorded; null for table functions (Clay reports no version). */
  version: z.string().nullable(),
});
export type RecordedFunction = z.infer<typeof RecordedFunction>;

const FunctionRecord = z.object({
  workflowId: z.string(),
  recordedAt: z.string(),
  functions: z.array(RecordedFunction),
  /** Set when a read failed: the record is incomplete, and `gw check` says so instead of comparing. */
  error: z.string().optional(),
});
export type FunctionRecord = z.infer<typeof FunctionRecord>;

/** The contract's identity: required-marked inputs and outputs, order-free. */
export function contractHash(inputs: string[], outputs: string[]): string {
  return sha256([JSON.stringify({ inputs: [...inputs].sort(), outputs: [...outputs].sort() })]);
}

/** What Clay serves for one function now. Throws when a read fails. */
export function currentFunction(read: Read, fn: Pick<CalledFunction, "id" | "kind">): RecordedFunction {
  const detail = read(["functions", "get", functionRef(fn)]) as { name?: string; inputSchema?: unknown; outputSchema?: unknown } | undefined;
  const inputs = schemaFields(detail?.inputSchema, true);
  const outputs = schemaFields(detail?.outputSchema);
  const version =
    fn.kind === "workflow_function" ? ((read(["workflows", "get", fn.id]) as { publishedSnapshotId?: string | null } | undefined)?.publishedSnapshotId ?? null) : null;
  return { id: fn.id, kind: fn.kind, name: detail?.name ?? fn.id, inputs, outputs, hash: contractHash(inputs, outputs), version };
}

/**
 * Record the contracts of every function `workflowId` calls, in the play's folder. Never throws: Clay has already
 * published, so a failed read is written into the record (and `gw check` reports it) instead of failing Publish.
 */
export function recordFunctionContracts(f: Factory, play: PlayRef, workflowId: string, read: Read): FunctionRecord {
  const record: FunctionRecord = { workflowId, recordedAt: nowIso(), functions: [] };
  try {
    for (const fn of calledFunctions(read(["workflows", "graph", "get", workflowId, "--mode", "full"]))) record.functions.push(currentFunction(read, fn));
  } catch (e) {
    record.error = (e as Error).message;
  }
  writeJson(join(playDir(f, play), FUNCTION_RECORD), record);
  return record;
}

/** The play's record, or null when it has none (published before Greenware recorded contracts) or it can't be read. */
export function loadFunctionRecord(f: Factory, play: PlayRef): FunctionRecord | null {
  const path = join(playDir(f, play), FUNCTION_RECORD);
  if (!existsSync(path)) return null;
  try {
    return FunctionRecord.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

const diffList = (before: string[], after: string[]) => [
  ...after.filter((x) => !before.includes(x)).map((x) => `+${x}`),
  ...before.filter((x) => !after.includes(x)).map((x) => `-${x}`),
];

/** How a function changed since it was recorded, in plain words; null when it didn't. */
export function recordedChange(was: RecordedFunction, now: RecordedFunction): { summary: string; facts: string } | null {
  const parts: string[] = [];
  if (was.hash !== now.hash) {
    const ins = diffList(was.inputs, now.inputs);
    const outs = diffList(was.outputs, now.outputs);
    parts.push(`its contract changed (${[ins.length ? `inputs ${ins.join(" ")}` : "", outs.length ? `outputs ${outs.join(" ")}` : ""].filter(Boolean).join("; ") || "same fields, reordered"})`);
  }
  if (was.version !== now.version) {
    parts.push(`it was re-published (snapshot ${was.version ?? "none"} → ${now.version ?? "none"})${was.hash === now.hash ? ", contract unchanged" : ""}`);
  }
  return parts.length ? { summary: parts.join(" and "), facts: `${now.hash.slice(0, 12)}:${now.version ?? ""}` } : null;
}

export interface FunctionCaller {
  play: string;
  status: string;
  workflowId: string | null;
  /** Where the call was seen: the Gate B record, or the last `gw check` of the play's live graph. */
  source: "gate_b" | "check";
  at: string;
}

/**
 * The plays of a client that call a function: each published play's Gate B record, then plays whose last
 * `gw check` read a graph calling it (plays published before records existed). No Clay call.
 */
export function functionCallers(f: Factory, client: string, functionId: string, checked: Array<{ play: string; workflowId: string; functions?: string[] }>, checkedAt: string | null): FunctionCaller[] {
  const id = functionId.replace(/^(?:function|workflow):/, "");
  const out = new Map<string, FunctionCaller>();
  for (const play of listPlays(f, client)) {
    const rec = loadFunctionRecord(f, play);
    if (rec?.functions.some((x) => x.id === id)) {
      out.set(refString(play), { play: refString(play), status: play.status, workflowId: rec.workflowId, source: "gate_b", at: rec.recordedAt });
    }
  }
  const status = new Map(listPlays(f, client).map((p) => [refString(p), p.status]));
  for (const c of checked) {
    if (!out.has(c.play) && c.functions?.includes(id)) {
      out.set(c.play, { play: c.play, status: status.get(c.play) ?? "unknown", workflowId: c.workflowId, source: "check", at: checkedAt ?? "" });
    }
  }
  return [...out.values()].sort((a, b) => a.play.localeCompare(b.play));
}
