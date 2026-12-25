import { fieldKey } from "./field-budget.ts";
import type { Prereqs } from "./schemas.ts";

/**
 * The short filter of a staging, held or output audience on a field its own plan creates: `field:<name>=<value>`. The
 * field has no id before Gate A creates it, so the engine writes the real filter then, with the operators Clay's help
 * (`audiences create --help`) lists for the field's type: Equal with text or a number, True and False for a yes/no field,
 * and After and Before for a date, which has no Equal.
 */

type DataType = Prereqs["fields"][number]["dataType"];
type Condition = { operator: string; value?: string | number };

export function fieldFilter(filter: unknown): { field: string; value: string } | null {
  const [, field, value] = (typeof filter === "string" && /^field:(.+?)=(.*)$/.exec(filter)) || [];
  return field === undefined ? null : { field, value: value! };
}

const DAY = 86_400_000;

/** A calendar day as the UTC instants it starts and ends at, or a timestamp as itself. Null when it is neither. */
function span(text: string): [from: number, to: number] | null {
  const m = /^(\d{4}-\d\d-\d\d)(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/i.exec(text);
  const day = m ? Date.parse(`${m[1]}T00:00:00Z`) : NaN;
  // 2026-02-30 is no day, though some parsers read it as March.
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== m![1]) return null;
  if (text === m![1]) return [day, day + DAY];
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : [at, at + 1];
}

/** The conditions that say "this field holds this value", in the field's own type; null when the value can't be one. */
export function fieldConditions(dataType: DataType, value: string): Condition[] | null {
  const text = value.trim();
  if (dataType === "boolean") return /^(?:true|yes|1)$/i.test(text) ? [{ operator: "True" }] : /^(?:false|no|0)$/i.test(text) ? [{ operator: "False" }] : null;
  if (dataType === "number") return /^[+-]?\d+(?:\.\d+)?$/.test(text) ? [{ operator: "Equal", value: Number(text) }] : null;
  if (dataType === "date") {
    const on = span(text);
    // Both are strict, so each stands just outside the span. ASSUMED: a day is the UTC day, as today() is in Clay's queries.
    return on && [{ operator: "After", value: new Date(on[0] - 1).toISOString() }, { operator: "Before", value: new Date(on[1]).toISOString() }];
  }
  return [{ operator: "Equal", value }];
}

const TAKES: Partial<Record<DataType, [what: string, example: string]>> = {
  boolean: ["true or false", "true"], number: ["a number, in digits only", "1"], date: ["a day, or a timestamp with its time zone", "2026-12-25"],
};

/** Audiences whose short filter gives a field a value of another type, so no filter Clay takes could say it. */
export function fieldFilterErrors(prereqs: Pick<Prereqs, "audiences" | "fields">): string[] {
  const types = new Map(prereqs.fields.map((f) => [fieldKey(f.entityType, f.name), f.dataType]));
  return prereqs.audiences.flatMap((a) => {
    const short = fieldFilter(a.filter);
    const type = short && types.get(fieldKey(a.entityType, short.field));
    if (!short || !type || fieldConditions(type, short.value)) return [];
    const [what, example] = TAKES[type]!;
    return [`prereqs.json: audience "${a.name}" filters on "${short.field}", a ${type} field, with ${JSON.stringify(short.value)}. It takes ${what}: write "filter":"field:${short.field}=${example}", or give the field dataType "text".`];
  });
}
