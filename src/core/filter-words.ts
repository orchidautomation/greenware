/**
 * A saved audience's filter in words, for the person who approves it (ORCHID-765). It says what the filter says and
 * nothing about what follows from it, with one exception: a plain list of conditions that all have to hold. There,
 * `email is not a` leaves out the records whose email is exactly a, whatever the others say. Even there it
 * names only a value that is exactly one address or domain: anything else may be several, and then leaves nobody out.
 */
import { listConditions, oneAddress } from "./filter-lists.ts";
import { holdsMarker } from "./private-data.ts";

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);

/** A field's name for a person, from the field ids Clay gives. */
export type FieldName = (id: string) => string | undefined;

const OPERATORS: Record<string, string> = {
  Equal: "is", NotEqual: "is not", Contain: "contains", NotContain: "does not contain", ContainAny: "contains any of", NotContainAny: "contains none of", StartsWith: "starts with", EndsWith: "ends with",
  Empty: "is empty", NotEmpty: "is not empty", True: "is yes", False: "is no, or not filled in", GreaterThan: "is more than", GreaterThanOrEqual: "is at least", LessThan: "is less than", LessThanOrEqual: "is at most",
  WithinLast: "is within the last", NotWithinLast: "is not within the last", WithinNext: "is within the next", NotWithinNext: "is not within the next", Before: "is before", After: "is after",
  AnyItems: "has any where", NoItems: "has none where", AllItems: "has only ones where",
};
const said = (value: unknown): string => (Array.isArray(value) && value.length && value.every((v) => typeof v !== "object") ? value.map((v) => JSON.stringify(v)).join(", ") : JSON.stringify(value));
/** The parts of a path that say where Clay keeps fields, not which one it is. */
const PLACES = new Set(["contact_entity_field_values", "account_entity_field_values", "field"]);

function fieldOf(n: Node): string | undefined {
  const own = [n.key, n.field, n.fieldName, n.fieldId, n.column].find((v): v is string => typeof v === "string" && v.length > 0);
  const path = Array.isArray(n.dataPath) ? n.dataPath.map(String).filter((p) => !PLACES.has(p)) : [];
  return path.length > 1 ? path.join(".") : (own ?? path[0]);
}

/** A deal's field is under `opportunity`, and Clay names it by its own id. */
const nameOf = (field: string, name: FieldName) => name(field) ?? name(field.split(".").at(-1)!);
const calledOf = (field: string, name: FieldName) => {
  const called = nameOf(field, name);
  return called && called !== field ? `${called} [${field}]` : field;
};

const isGroup = (n: unknown): n is Node & { items: unknown[] } => isNode(n) && n.type === "GroupOp" && Array.isArray(n.items) && typeof n.combinationMode === "string" && /^(?:and|or)$/i.test(n.combinationMode);
/** What a node may hold and still read as words; with anything else in it, it is shown as it is saved. */
const ONLY = (n: Node, ...keys: string[]) => Object.keys(n).every((k) => ["type", "id", "entityType", ...keys].includes(k));

/** One filter in words, whole, with its own and/or. */
export function filterWords(filter: unknown, name: FieldName = () => undefined): string {
  if (typeof filter === "string") {
    const short = /^field:([^=]+)=([\s\S]*)$/.exec(filter);
    return short ? `${short[1]} is ${JSON.stringify(short[2])}` : JSON.stringify(filter);
  }
  if (!isNode(filter)) return JSON.stringify(filter) ?? "nothing";
  if (isGroup(filter) && ONLY(filter, "combinationMode", "items")) {
    if (!filter.items.length) return "every record";
    const or = /^or$/i.test(filter.combinationMode as string);
    return filter.items.map((x) => (isGroup(x) && x.items.length > 1 && filter.items.length > 1 ? `(${filterWords(x, name)})` : filterWords(x, name))).join(or ? " or " : " and ");
  }
  const field = fieldOf(filter);
  const operator = typeof filter.operator === "string" ? OPERATORS[filter.operator] : undefined;
  if (field === undefined || operator === undefined || !ONLY(filter, "key", "field", "fieldName", "fieldId", "column", "dataPath", "operator", "value", "timeUnit", "condition")) return JSON.stringify(filter);
  const value = filter.value === undefined ? "" : ` ${said(filter.value)}${typeof filter.timeUnit === "string" ? ` ${filter.timeUnit}${filter.value === 1 || filter.timeUnit.endsWith("s") ? "" : "s"}` : ""}`;
  return `${calledOf(field, name)} ${operator}${value}${filter.condition === undefined ? "" : ` (${filterWords(filter.condition, name)})`}`;
}

/** A filter with no value of the client's in it: every record, or the ones Greenware's own field marks. */
export const namesNobody = (filter: unknown): boolean => (typeof filter === "string" ? /^field:\[GREENWARE\] /.test(filter) : isGroup(filter) && ONLY(filter, "combinationMode", "items") && !filter.items.length);

/** Fields that are who a record is. An owner's email is on many records, so it isn't one. */
const WHO_IT_IS = /^(?:(?:work|business|primary|company|account|contact|full) )?(?:name|e ?mail|email address|domain|website|linkedin url|phone|phone number|company|account)$/;
/** Clay's own numbers for a record, which say nothing to a person. */
const RECORD = /^(?:id|(?:record|entity|person|people|contact|company|account|owner|user)[ _]?(?:record[ _]?)?ids?)$/i;

const plainName = (field: string) => field.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\s]+/g, " ").toLowerCase();

/**
 * The comparison, not the person: whether Clay ignores capitals isn't known, and a value may be of another kind than
 * the field holds (a domain where names are), so the line names the field and the exact value.
 */
const exactly = (what: "left out" | "reached", field: string, values: string[]) =>
  `${what} where ${field} is exactly: ${values.join(", ")} (other capitals may ${what === "reached" ? "not" : "still"} be reached)`;

/** Every line `gw show` prints about one audience: who it surely reaches or leaves out, then its conditions, whole. */
export function audienceLines(who: string, role: string | undefined, filter: unknown, name: FieldName = () => undefined): string[] {
  const lines: string[] = [];
  let rest: unknown = filter;
  const unsure = new Set<string>();
  if (isGroup(filter) && ONLY(filter, "combinationMode", "items") && /^and$/i.test(filter.combinationMode as string) && filter.items.every((x) => isNode(x) && x.type === "BinOp" && ONLY(x, "key", "dataPath", "operator", "value"))) {
    const items = filter.items as Node[];
    // Who the value names is certain only for one whole address or domain, in a field that holds that kind.
    const sure = (n: Node, operator: "Equal" | "NotEqual" | "NotContain"): string | null => {
      const field = fieldOf(n);
      const value = n.value;
      if (n.operator !== operator || !field || typeof value !== "string" || !value || holdsMarker(value) || field.includes(".")) return null;
      const called = plainName(name(field) ?? field);
      if (!WHO_IT_IS.test(called)) return null;
      const kind = oneAddress(value);
      // No email is only a domain, though one may contain it, and no domain is an email.
      if (kind && !(kind === "domain" && /mail/.test(called) && operator !== "NotContain") && !(kind === "email" && /domain|website/.test(called))) return value;
      if (!listConditions(n).length) unsure.add(value);
      return null;
    };
    if (role === "source") {
      const out = (operator: "NotEqual" | "NotContain") => items.flatMap((n) => {
        const value = sure(n, operator);
        return value === null ? [] : [{ field: calledOf(fieldOf(n)!, name), value }];
      });
      const byField = (found: Array<{ field: string; value: string }>) => [...new Set(found.map((x) => x.field))].map((field) => ({ field, values: [...new Set(found.filter((x) => x.field === field).map((x) => x.value))] }));
      for (const { field, values } of byField(out("NotEqual"))) lines.push(`${who}, ${exactly("left out", field, values)}`);
      // `globex.example` leaves mail.globex.example out too, so the line says how each is compared.
      for (const { field, values } of byField(out("NotContain"))) lines.push(`${who}, left out where ${field} contains: ${values.join(", ")}`);
      rest = { ...filter, items: items.filter((n) => sure(n, "NotEqual") === null && sure(n, "NotContain") === null) };
    }
    const only = items.length === 1 && (role === "source" || role === "suppression") ? sure(items[0]!, "Equal") : null;
    if (only !== null) return [`${who}, ${exactly(role === "source" ? "reached" : "left out", calledOf(fieldOf(items[0]!)!, name), [only])}`];
    // Nothing is said of the others: whether Clay keeps a record whose email or domain is blank isn't known.
    if (lines.length && !(rest as { items: unknown[] }).items.length) return lines;
  }
  const words = filterWords(rest, name);
  lines.push(`${who}: ${words}`);
  if (listConditions(rest).length) lines.push(`${who}: gw can't say whom this reaches or leaves out, because Clay's help doesn't say what a list of values does there`);
  if (unsure.size) lines.push(`${who}: gw can't say whom this reaches or leaves out by ${[...unsure].map((v) => JSON.stringify(v)).join(", ")}, because only a whole address or domain says who it is`);
  if (holdsMarker(words)) lines.push(`${who}: gw can't name the values shown as [hidden-by-greenware: …], because they aren't on this machine`);
  const numbers = recordNumbers(rest, name);
  if (numbers.length) lines.push(`${who}: gw can't say who ${numbers.length === 1 ? "record" : "records"} ${numbers.join(", ")} ${numbers.length === 1 ? "is" : "are"}; look in Clay`);
  return lines;
}

/** The records a filter names by number only. */
function recordNumbers(node: unknown, name: FieldName): string[] {
  if (Array.isArray(node)) return [...new Set(node.flatMap((x) => recordNumbers(x, name)))];
  if (!isNode(node)) return [];
  const field = fieldOf(node);
  const own = field !== undefined && (RECORD.test(field) || RECORD.test(nameOf(field, name) ?? "")) ? (Array.isArray(node.value) ? node.value : [node.value]).filter((v) => /^\d+$/.test(String(v))).map(String) : [];
  return [...new Set([...own, ...recordNumbers(node.items ?? [], name), ...recordNumbers(node.condition ?? [], name)])];
}
