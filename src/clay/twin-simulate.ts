import { sha256 } from "../core/fsutil.ts";
import { canonical } from "../core/integrity.ts";

/**
 * Values for the steps simulated Clay can't compute (enrichment, AI, searches): shaped by the step's own output schema,
 * the same for the same input, and marked as simulated wherever the type leaves room (`simulated …`, a `.example`
 * domain). Also reads the two forms a node's schema comes in, and checks an output against one as Clay does at run time.
 */

export const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export type FieldSchema = Record<string, unknown> & { type?: string };
export interface Fields {
  properties: Record<string, FieldSchema>;
  required: string[];
}

/**
 * The fields of an inputSchema or outputSchema: JSON Schema (`{type:"object", properties}`, its own `required`), or flat
 * fields (`{name: "string"}` or `{name: {type}}`), which are all required (`workflows code test --help`).
 */
export function schemaOf(schema: unknown): Fields {
  if (!isObject(schema)) return { properties: {}, required: [] };
  const json = isObject(schema.properties) || schema.type === "object";
  const raw = json ? (isObject(schema.properties) ? schema.properties : {}) : schema;
  const properties = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? { type: v } : isObject(v) ? (v as FieldSchema) : {}]));
  return { properties, required: json ? (Array.isArray(schema.required) ? schema.required.map(String) : []) : Object.keys(properties) };
}

/** The types live Clay takes for a flat field; a list or an object needs JSON Schema. */
const FLAT_TYPES = ["string", "number", "boolean", "email", "url", "select"];

/**
 * Why live Clay refuses the schemas a step is written with, in its words, or null. Seen on Clay CLI 1.39.0 with
 * `workflows nodes create`: JSON Schema is taken, and a flat field is an object, which in an outputSchema has one of
 * these types and a description. What it says of a flat input that is an object without a description wasn't seen, so
 * that is let through.
 */
export function schemaProblem(spec: Record<string, unknown>): string | null {
  const why = (["inputSchema", "outputSchema"] as const).flatMap((key) => {
    const schema = spec[key];
    if (!isObject(schema) || schema.type === "object" || isObject(schema.properties)) return [];
    return Object.entries(schema).flatMap(([name, field]) => {
      const at = `${key}.${name}`;
      if (!isObject(field)) return [`[${at}] Invalid input: expected object, received ${typeName(field).replace("nothing", "undefined")}`];
      if (key === "inputSchema") return [];
      return [
        ...(FLAT_TYPES.includes(field.type as string) ? [] : [`[${at}.type] Invalid option: expected one of ${FLAT_TYPES.map((x) => `"${x}"`).join("|")}`]),
        ...(typeof field.description === "string" ? [] : [`[${at}.description] Invalid input: expected string, received ${typeName(field.description).replace("nothing", "undefined")}`]),
      ];
    });
  });
  return why.length ? `Validation failed: ${why.join("; ")}` : null;
}

const typeName = (v: unknown) => (v === null ? "null" : v === undefined ? "nothing" : Array.isArray(v) ? "array" : typeof v);
/** Flat output types that hold text (mechanics reference, 2.2). */
const TEXT_TYPES = new Set(["string", "text", "email", "url", "select", "date", "longtext"]);

/**
 * What is wrong with an output, or null. Clay enforces type, required, number minimum/maximum and array
 * minItems/maxItems, and stores the rest unchecked (`workflows code test --help`). Its wording is not recorded.
 * With `blanksAllowed`, a missing or null field is no problem.
 */
export function outputProblem(schema: unknown, value: unknown, blanksAllowed = false): string | null {
  const { properties, required } = schemaOf(schema);
  const check = (field: FieldSchema, v: unknown, at: string): string | null => {
    const type = field.type;
    const wrong = () => `output schema mismatch: ${at} should be ${type}, got ${typeName(v)}`;
    if (type === undefined) return null;
    if (TEXT_TYPES.has(type)) return typeof v === "string" ? null : wrong();
    if (type === "boolean") return typeof v === "boolean" ? null : wrong();
    if (type === "number" || type === "integer") {
      if (typeof v !== "number" || (type === "integer" && !Number.isInteger(v))) return wrong();
      if (typeof field.minimum === "number" && v < field.minimum) return `output schema mismatch: ${at} is ${v}, below the minimum ${field.minimum}`;
      if (typeof field.maximum === "number" && v > field.maximum) return `output schema mismatch: ${at} is ${v}, above the maximum ${field.maximum}`;
      return null;
    }
    if (type === "array") {
      if (!Array.isArray(v)) return wrong();
      if (typeof field.minItems === "number" && v.length < field.minItems) return `output schema mismatch: ${at} has ${v.length} items, fewer than ${field.minItems}`;
      if (typeof field.maxItems === "number" && v.length > field.maxItems) return `output schema mismatch: ${at} has ${v.length} items, more than ${field.maxItems}`;
      if (!isObject(field.items)) return null;
      for (const [i, x] of v.entries()) {
        const why = check(field.items as FieldSchema, x, `${at}[${i}]`);
        if (why) return why;
      }
      return null;
    }
    if (type === "object") {
      if (!isObject(v)) return wrong();
      return isObject(field.properties) ? object(schemaOf(field), v, `${at}.`) : null;
    }
    return null;
  };
  const object = (s: Fields, v: Record<string, unknown>, prefix: string): string | null => {
    const missing = s.required.find((k) => v[k] === undefined || v[k] === null);
    if (missing !== undefined && !blanksAllowed) return `output schema mismatch: ${prefix}${missing} is required`;
    for (const [k, f] of Object.entries(s.properties)) {
      if (v[k] === undefined || (v[k] === null && blanksAllowed)) continue;
      const why = check(f, v[k], `${prefix}${k}`);
      if (why) return why;
    }
    return null;
  };
  if (!isObject(value)) return `the handler must return an object, got ${typeName(value)}`;
  return object({ properties, required }, value, "");
}

/** A number from any JSON values, the same for the same values. */
const seedOf = (...parts: unknown[]) => sha256(parts.map((p) => canonical(p ?? null)));

function optionsOf(field: FieldSchema): unknown[] {
  if (Array.isArray(field.enum)) return field.enum;
  let options: unknown = field.options;
  if (typeof options === "string") {
    try {
      options = JSON.parse(options); // a flat `select` carries its options as a JSON-encoded string (mechanics, 2.2)
    } catch {
      return [];
    }
  }
  return Array.isArray(options) ? options.map((o) => (isObject(o) ? (o.text ?? o.value) : o)).filter((o) => o !== undefined) : [];
}

const LIST_LENGTH = 3;

/** One simulated value of a field's type. `seed` is what it depends on; `count` is how many items a list gets. */
function valueOf(name: string, field: FieldSchema, seed: string, count: number): unknown {
  const tag = sha256([seed, name]).slice(0, 8);
  const n = Number.parseInt(tag.slice(0, 6), 16);
  const options = optionsOf(field);
  if (options.length) return options[n % options.length];
  const min = typeof field.minimum === "number" ? field.minimum : 0;
  const max = typeof field.maximum === "number" ? field.maximum : Math.max(min, 100);
  switch (field.type) {
    case "number": case "integer": return min + (n % (Math.floor(max - min) + 1));
    case "boolean": return n % 2 === 0;
    case "array": {
      const least = typeof field.minItems === "number" ? field.minItems : 0;
      const most = typeof field.maxItems === "number" ? field.maxItems : count;
      const item = isObject(field.items) ? (field.items as FieldSchema) : { type: "string" };
      return Array.from({ length: Math.max(least, Math.min(most, count)) }, (_, i) => valueOf(name, item, `${seed}:${i}`, 1));
    }
    case "object": return Object.fromEntries(Object.entries(schemaOf(field).properties).map(([k, f]) => [k, valueOf(k, f, `${seed}.${name}`, count)]));
    case "null": return null;
  }
  const kind = `${field.type ?? ""} ${field.format ?? ""} ${field.semanticType ?? ""} ${name}`.toLowerCase();
  if (/e-?mail/.test(kind)) return `simulated-${tag}@simulated.example`;
  if (/domain/.test(kind)) return `simulated-${tag}.example`;
  if (/ur[li]\b|_url|website/.test(kind)) return `https://simulated-${tag}.example`;
  if (/\bdate\b|date-time|_at\b/.test(kind)) return "2000-01-01";
  return `simulated ${name} ${tag}`;
}

/** A simulated object that fits a schema, fixed by `input`. */
export function simulate(schema: unknown, input: unknown, count = LIST_LENGTH): Record<string, unknown> {
  const seed = seedOf(input);
  return Object.fromEntries(Object.entries(schemaOf(schema).properties).map(([k, f]) => [k, valueOf(k, f, seed, count)]));
}

/** One of `choices`, fixed by `input`. */
export function pick<T>(choices: readonly T[], input: unknown): T | undefined {
  return choices.length ? choices[Number.parseInt(seedOf(input).slice(0, 8), 16) % choices.length] : undefined;
}

export const simulatedId = (prefix: string, input: unknown): string => `${prefix}_simulated_${seedOf(input).slice(0, 10)}`;

/** An action's outputParameters (`companies[].domain`, `record.fields`) as the JSON Schema of its result. */
export function resultSchema(outputs: unknown[]): FieldSchema {
  const root: FieldSchema = { type: "object", properties: {} };
  for (const raw of outputs) {
    if (!isObject(raw) || typeof raw.outputPath !== "string") continue;
    let at = root;
    const parts = raw.outputPath.split(".");
    for (const [i, part] of parts.entries()) {
      const list = /\[\d*\]$/.test(part);
      const key = part.replace(/\[\d*\]$/, "");
      const properties = (at.properties ??= {}) as Record<string, FieldSchema>;
      const last = i === parts.length - 1;
      const own = (properties[key] ??= last && !list ? { type: String(raw.type ?? "string"), ...(raw.semanticType ? { semanticType: raw.semanticType } : {}) } : { type: list ? "array" : "object" });
      if (last) break;
      if (list) at = (own.items ??= { type: "object", properties: {} }) as FieldSchema;
      else at = own;
    }
  }
  return root;
}
