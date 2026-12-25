import { moment } from "./audience-filter.ts";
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

/** The first and last moments a four-digit year can write. */
const [FIRST, LAST] = [Date.parse("0000-01-01T00:00:00.000Z"), Date.parse("9999-12-31T23:59:59.999Z")];
const writable = (at: number) => at >= FIRST && at <= LAST;

/** A calendar day as the UTC instants it starts and ends at, or a timestamp as itself. Null when it is neither. */
function span(text: string): [from: number, to: number] | null {
  const day = moment(`${text}T00:00:00Z`);
  if (day !== null) return [day, day + DAY];
  const at = moment(text);
  return at === null || !writable(at) ? null : [at, at + 1];
}

/** A plain decimal, or what String(number) gives, as its digits and exponent: two texts of one number read the same. */
function digits(text: string): string {
  const [, sign, whole, part = "", exp = "0"] = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(text)!;
  const all = `${whole}${part}`.replace(/^0+/, "");
  const kept = all.replace(/0+$/, "");
  return kept && `${sign === "-" ? "-" : ""}${kept}e${Number(exp) - part.length + all.length - kept.length}`;
}

/** The number a text of digits writes; null when a JSON number can't hold it, and another one would be saved for it. */
function exact(text: string): number | null {
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) && digits(String(n)) === digits(text) ? n : null;
}

/** The conditions that say "this field holds this value", in the field's own type; null when the value can't be one. */
export function fieldConditions(dataType: DataType, value: string): Condition[] | null {
  const text = value.trim();
  if (dataType === "boolean") return /^(?:true|yes|1)$/i.test(text) ? [{ operator: "True" }] : /^(?:false|no|0)$/i.test(text) ? [{ operator: "False" }] : null;
  if (dataType === "number") {
    const n = exact(text);
    return n === null ? null : [{ operator: "Equal", value: n }];
  }
  if (dataType === "date") {
    const on = span(text);
    if (!on) return null;
    // Both are strict, so each stands just outside the span. ASSUMED: a day is the UTC day, as today() is in Clay's queries.
    // On the first and last days a date can be, one of them falls outside every year and has nothing to keep out.
    return ([["After", on[0] - 1], ["Before", on[1]]] as const).flatMap(([operator, at]) => (writable(at) ? [{ operator, value: new Date(at).toISOString() }] : []));
  }
  return [{ operator: "Equal", value }];
}

const TAKES: Partial<Record<DataType, [what: string, example: string]>> = {
  boolean: ["true or false", "true"], number: ["a number, in digits only and no more than 15 of them", "1"], date: ["a day, or a timestamp with its time zone", "2026-12-25"],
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
