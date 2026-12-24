import { isObject } from "./twin-simulate.ts";

/**
 * How a node reads upstream values: `$.a.b[0]["x y"]` paths, `{{name}}` references, and the `inputMappingConfig` value
 * types (mechanics reference, 4.1 and 4.2).
 */

type Key = string | number | "*";

/** The keys of a JSONPath, or null when it is not one Clay documents. A path without its `$` is read as if it had one. */
export function pathKeys(path: string): Key[] | null {
  let rest = path.trim().replace(/^\$/, "");
  const keys: Key[] = [];
  let first = true;
  while (rest) {
    const m = /^\.?\[(\d+)\]/.exec(rest) ?? /^\.?\[(\*)\]/.exec(rest) ?? /^\.?\["([^"]*)"\]/.exec(rest) ?? /^\.?\['([^']*)'\]/.exec(rest) ?? (first ? /^\.?([^.[\]]+)/ : /^\.([^.[\]]+)/).exec(rest);
    if (!m) return null;
    keys.push(/^\.?\[\d/.test(m[0]) ? Number(m[1]) : m[1]!);
    rest = rest.slice(m[0].length);
    first = false;
  }
  return keys;
}

/** The value at a path; undefined when it leads nowhere. `[*]` collects the value from every item. */
export function readPath(value: unknown, path: string): unknown {
  const keys = pathKeys(path);
  return keys ? walk(value, keys) : undefined;
}

function walk(value: unknown, keys: Key[]): unknown {
  let at = value;
  for (const [i, key] of keys.entries()) {
    if (key === "*") return Array.isArray(at) ? at.map((x) => walk(x, keys.slice(i + 1))).filter((x) => x !== undefined) : undefined;
    if (Array.isArray(at) && typeof key === "number") at = at[key];
    else if (isObject(at) && Object.hasOwn(at, String(key))) at = at[String(key)];
    else return undefined;
  }
  return at;
}

/** Answers a `{{name}}`: the value of a variable, or undefined. */
export type Variables = (name: string) => unknown;

function evaluate(expression: string, variables: Variables, item: unknown): unknown {
  const m = /^\s*(__item|[^.[\]\s]+(?: [^.[\]\s]+)*)([\s\S]*?)\s*$/.exec(expression);
  if (!m) return undefined;
  const head = m[1] === "__item" ? item : variables(m[1]!);
  return m[2] ? readPath(head, `$${m[2]}`) : head;
}

const asText = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** A string with its `{{…}}` filled in. One lone reference keeps its value's type; one inside text becomes text. */
export function fill(text: string, variables: Variables, item?: unknown): unknown {
  const alone = /^\s*\{\{([^{}]+)\}\}\s*$/.exec(text);
  if (alone) return evaluate(alone[1]!, variables, item);
  return text.replace(/\{\{([^{}]+)\}\}/g, (_, e: string) => asText(evaluate(e, variables, item)));
}

/** The names a text refers to with `{{…}}`, without the Repeat item. */
export function namesIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{\s*([^{}.[\]]+?)\s*(?:[.[][^{}]*)?\}\}/g)].map((m) => m[1]!).filter((n) => n !== "__item"))];
}

const empty = (v: unknown) => v === null || v === undefined || v === "";

/** One `inputMappingConfig` value. `read` answers a candidate's own `sourceBindings` (a merge node's). Undefined leaves the input unset. */
export function mapped(mapping: unknown, variables: Variables, item: unknown, read: (nodeId: string, path: string) => unknown): unknown {
  if (!isObject(mapping)) return mapping;
  switch (mapping.type) {
    case "static": return mapping.value;
    case "reference": {
      const bindings = isObject(mapping.sourceBindings) ? mapping.sourceBindings : {};
      const local: Variables = (name) => {
        const b = bindings[name];
        return isObject(b) && typeof b.sourceNodeId === "string" ? read(b.sourceNodeId, String(b.sourcePath ?? "$")) : variables(name);
      };
      return fill(String(mapping.expression ?? ""), local, item);
    }
    case "coalesce": {
      for (const candidate of Array.isArray(mapping.candidates) ? mapping.candidates : []) {
        const v = mapped(candidate, variables, item, read);
        if (!empty(v) || (isObject(candidate) && candidate.type === "static" && candidate.value === null)) return v;
      }
      return undefined;
    }
    case "item": return readPath(item, String(mapping.path ?? "$"));
    case "map": return Object.fromEntries(Object.entries(isObject(mapping.entries) ? mapping.entries : {}).map(([k, v]) => [k, mapped(v, variables, item, read)]));
    case "skip": return undefined;
  }
  return undefined;
}

/** The names a mapping refers to, so an unknown one can be reported. */
export function namesOf(mapping: unknown): string[] {
  if (!isObject(mapping)) return [];
  if (mapping.type === "reference") return namesIn(String(mapping.expression ?? "")).filter((n) => !(isObject(mapping.sourceBindings) && Object.hasOwn(mapping.sourceBindings, n)));
  if (mapping.type === "coalesce" && Array.isArray(mapping.candidates)) return mapping.candidates.flatMap(namesOf);
  if (mapping.type === "map" && isObject(mapping.entries)) return Object.values(mapping.entries).flatMap(namesOf);
  return [];
}

/** A rule's condition over a conditional's inputs (mechanics reference, 2.8). Throws on an operator it doesn't know. */
export function holds(condition: unknown, inputs: Record<string, unknown>, variables: Variables): boolean {
  if (!isObject(condition)) throw new Error("the rule has no condition");
  if (condition.type === "GroupOp") {
    const items = Array.isArray(condition.items) ? condition.items : [];
    if (condition.combinationMode === "Or") return items.some((i) => holds(i, inputs, variables));
    return items.every((i) => holds(i, inputs, variables));
  }
  if (condition.type !== "BinOp") throw new Error(`simulated Clay does not model a ${String(condition.type)} in a rule`);
  const path = (Array.isArray(condition.dataPath) ? condition.dataPath : [condition.dataPath]).map(String);
  const left = path.reduce<unknown>((at, key) => (isObject(at) || Array.isArray(at) ? (at as Record<string, unknown>)[key] : undefined), inputs);
  const right = typeof condition.value === "string" ? fill(condition.value, variables) : condition.value;
  const text = (v: unknown) => asText(v).toLowerCase();
  const compare = (test: (a: number, b: number) => boolean) => !empty(left) && !empty(right) && test(Number(left), Number(right));
  switch (condition.operator) {
    case "Equal": return typeof left === typeof right ? left === right : !empty(left) && !empty(right) && String(left) === String(right);
    case "NotEqual": return !holds({ ...condition, operator: "Equal" }, inputs, variables);
    case "Contain": return text(left).includes(text(right));
    case "NotContain": return !text(left).includes(text(right));
    case "ContainAny": return (Array.isArray(right) ? right : [right]).some((r) => !empty(r) && text(left).includes(text(r)));
    case "StartsWith": return text(left).startsWith(text(right));
    case "NotStartsWith": return !text(left).startsWith(text(right));
    case "EndsWith": return text(left).endsWith(text(right));
    case "NotEndsWith": return !text(left).endsWith(text(right));
    case "Empty": return empty(left);
    case "NotEmpty": return !empty(left);
    case "GreaterThan": return compare((a, b) => a > b);
    case "GreaterThanOrEqual": return compare((a, b) => a >= b);
    case "LessThan": return compare((a, b) => a < b);
    case "LessThanOrEqual": return compare((a, b) => a <= b);
    case "True": return left === true;
    case "False": return left === false;
  }
  throw new Error(`simulated Clay does not model the ${String(condition.operator)} operator`);
}
