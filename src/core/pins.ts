import type { GraphNode } from "./function-contracts.ts";
import { edgeSource } from "./plan-graph.ts";

/** How a step takes a value from another one (ORCHID-762): its pinned inputs, by the step or trigger and the field they name. */

export type Raw = Record<string, unknown>;
export const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);

/** An input taken from a step's output (`{sourceNodeId, sourcePath}`), under the name it is given. */
export interface Pin {
  name: string;
  from: string;
  /** `$` for all of the output, else the field its path starts with, and whether that is all of the path. `?`: a path nobody can read here. */
  field: string;
  exact: boolean;
  path: string;
}
export function pinOf(name: string, v: unknown): Pin | null {
  if (!isRecord(v)) return null;
  const from = edgeSource(v);
  const path = typeof v.sourcePath === "string" ? v.sourcePath : typeof v.path === "string" ? v.path : null;
  if (from === null || (path === null && v.sourceNodeId === undefined)) return null;
  const m = /^\$?\.?(?:\[["'])?([A-Za-z0-9_]+)(?:["']\])?(.*)$/.exec(path ?? "$");
  return { name, from, field: m ? m[1]! : /^\$?$/.test(path ?? "$") ? "$" : "?", exact: !m || m[2] === "", path: (path ?? "$").replace(/^\$?\.?/, "") };
}
/** Every input a step takes from another, wherever it keeps it; its edges are no inputs. */
export function pins(node: Raw): Pin[] {
  const out: Pin[] = [];
  const walk = (v: unknown, key: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (!isRecord(v)) return;
    const pin = pinOf(key, v);
    if (pin) out.push(pin);
    for (const [k, x] of Object.entries(v)) if (!/Edges$/.test(k)) walk(x, k);
  };
  walk(node, "");
  return out;
}
/** Whether a step's schema is flat fields and not JSON Schema. A flat field may itself be named `properties`: then it has a type of its own. */
export const isFlat = (schema: Raw): boolean => schema.type !== "object" && !(isRecord(schema.properties) && typeof schema.properties.type !== "string");
/** The fields of a step's schema, in either form Clay takes: JSON Schema's `properties`, or flat fields, which are the schema itself. */
export function fieldsOf(schema: unknown): Raw {
  if (!isRecord(schema)) return {};
  if (isFlat(schema)) return schema;
  return isRecord(schema.properties) ? schema.properties : {};
}
/** The named inputs of a step. */
export const inputs = (node: Raw): Raw => fieldsOf(node.inputSchema);
/** The inputs a list step looks people up by, as they are pinned. */
export const lookedUp = (n: Raw, fields: readonly string[]): Pin[] => Object.entries(inputs(n)).flatMap(([name, v]) => (fields.includes(name) ? (pinOf(name, v) ?? []) : []));

/** A step that holds a list, with the inputs its code looks people up by. */
export interface ListStep {
  id: string;
  fields: readonly string[];
  /** Its code is the generated one, which looks up each of them that it is given. */
  each?: true;
}
export type Nodes = ReadonlyMap<string, GraphNode>;
