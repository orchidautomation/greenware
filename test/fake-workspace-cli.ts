/** The program behind test/fake-workspace.ts: a read-only `clay` that answers from one JSON file. A write is an error. */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { FakeWorkspace } from "./fake-workspace.ts";

const [statePath, ...args] = process.argv.slice(2) as [string, ...string[]];
const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeWorkspace;
appendFileSync(`${statePath}.calls`, `${args.join(" ")}\n`);
const flag = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const ok = (v: unknown): never => (console.log(JSON.stringify(v)), process.exit(0));
const fail = (exit: number, code: string, message: string): never => (console.error(JSON.stringify({ error: { code, message } })), process.exit(exit));
if (state.fails?.some((x) => args.join(" ").includes(x))) fail(5, "rate_limited", "Clay is busy");
for (const x of state.answers ?? []) if (args.join(" ").includes(x.to)) fail(x.exit, x.code, x.message);
for (const x of state.breaks ?? []) if (args.join(" ").includes(x.to) && readFileSync(`${statePath}.calls`, "utf8").split("\n").filter((c) => c === args.join(" ")).length <= x.times) fail(1, "internal_error", "Internal server error");
for (const x of state.waits ?? []) if (args.join(" ").includes(x.to)) Bun.sleepSync(x.ms);
if (state.countsAtOnce !== undefined && args.includes("search-count")) {
  const [dir, mine] = [`${statePath}.counting`, `${statePath}.counting/${process.pid}`];
  mkdirSync(dir, { recursive: true });
  writeFileSync(mine, "");
  process.on("exit", () => rmSync(mine, { force: true }));
  Bun.sleepSync(120);
  if (readdirSync(dir).length > state.countsAtOnce) fail(1, "internal_error", "Internal server error");
}
if (state.down) fail(4, "network_error", "Clay can't be reached");

type Node = { type: string; combinationMode?: string; items?: Node[]; dataPath?: string[]; operator?: string; value?: unknown };
const age = (v: unknown) => (Date.now() - Date.parse(String(v))) / 86_400_000;
const test = (held: unknown, x: Node): boolean => {
  // A record without the field is blank in it, like one that holds null.
  const v = held === undefined ? null : held;
  switch (x.operator) {
    case "True": return v === true;
    // As live Clay: a stored "no" and a blank are one.
    case "False": return v !== true;
    case "Equal": return v === x.value;
    case "ContainAny": return (x.value as string[]).some((w) => String(v ?? "").toLowerCase().includes(w.toLowerCase()));
    case "NotEqual": return x.value === null && state.notNull === "nobody" ? false : v !== x.value;
    case "GreaterThan": return v !== undefined && v !== null && Number(v) > Number(x.value);
    case "LessThan": return v !== undefined && v !== null && Number(v) < Number(x.value);
    case "Empty": return v === undefined || v === null || v === "";
    case "NotEmpty": return v !== undefined && v !== null && v !== "";
    case "WithinLast": return v !== null && age(v) >= 0 && age(v) <= Number(x.value);
  }
  return fail(2, "validation_error", `the fixture has no operator ${x.operator}`);
};
const matches = (r: FakeWorkspace["records"]["companies"][number], x: Node): boolean => {
  if (x.type !== "GroupOp") return x.dataPath![0] === "opportunity" ? (r.deals ?? []).some((d) => test(d[x.dataPath![2]!], x)) : r.company === null && x.dataPath![0] === "account_entity_field_values" ? false : test({ ...r.fields, ...r.company }[x.dataPath![2]!], x);
  const items = x.items ?? [];
  if (x.combinationMode === "Or") return items.some((i) => matches(r, i));
  // One And group's deal conditions hold on the same deal, as in Clay.
  const deals = items.filter((i) => i.dataPath?.[0] === "opportunity");
  return items.filter((i) => !deals.includes(i)).every((i) => matches(r, i)) && (!deals.length || (r.deals ?? []).some((d) => deals.every((i) => test(d[i.dataPath![2]!], i))));
};

/** The operators Clay lists for each type of field (`clay audiences create --help`). A condition with another one is refused, as is a field nobody has. */
const TEXT = ["Equal", "NotEqual", "Contain", "NotContain", "ContainAny", "StartsWith", "EndsWith", "Empty", "NotEmpty"];
const NUMBER = ["GreaterThan", "LessThan", "Equal", "GreaterThanOrEqual", "LessThanOrEqual", "Empty", "NotEmpty"];
const OPERATORS: Record<string, string[]> = {
  date: ["WithinLast", "NotWithinLast", "WithinNext", "NotWithinNext", "Before", "After", "Empty", "NotEmpty"],
  number: NUMBER, currency: NUMBER, boolean: ["True", "False"], select: ["Equal", "NotEqual", "ContainAny"],
  text: TEXT, email: TEXT, url: TEXT, longtext: TEXT, image: TEXT, json: TEXT,
};
const ROOT: Record<string, string> = { account_entity_field_values: "companies", contact_entity_field_values: "people", opportunity: "deals" };
const typeOf = (entity: string, id: string) => state.fields[entity]?.find((x) => x.id === id)?.dataType;
function assertOperators(x: Node): void {
  for (const i of x.items ?? []) assertOperators(i);
  if (x.type === "GroupOp") return;
  const type = typeOf(ROOT[x.dataPath![0]!] ?? "", x.dataPath![2]!);
  if (x.operator === "NotEqual" && x.value === null && state.notNull === "refused") fail(2, "validation_error", "NotEqual needs a value");
  if (type === undefined || state.refuses?.includes(x.dataPath![2]!)) fail(2, "validation_error", `invalid field id: ${x.dataPath![2]}`);
  if (!OPERATORS[type!]?.includes(x.operator!)) fail(2, "validation_error", `the operator ${x.operator} doesn't go with a ${type} field`);
}

const [group, verb] = args;
if (group === "signals") ok({ data: [] });
if (group === "tables") {
  if (!state.tables) fail(3, "auth_forbidden", "this key can't read tables");
  if (verb === "list") ok({ data: state.tables!.map(({ id, name }) => ({ id, name })) });
  const table = state.tables!.find((t) => args.includes(t.id));
  if (!table) fail(6, "not_found", "No table with that id");
  if (verb === "get") ok({ type: "table", id: table!.id, name: table!.name, rowCount: table!.rows });
  ok({ data: table!.columns.map((name, i) => ({ type: "basic", id: `f_${i}`, name })) });
}
if (group !== "audiences") ok({ workspace: { id: "ws_demo" } });
if (state.noAudiences) fail(3, "plan_upgrade_required", "Audiences needs a higher plan");
const entity = (flag("entity-type") ?? "companies") as "companies" | "people" | "deals";
if (verb === "list") {
  const all = state.audiences.filter((a) => a.entityType === entity).map(({ id, name, updatedAt }) => ({ id, name, updatedAt, entityType: entity }));
  const start = Number(flag("cursor") ?? 0);
  ok({ data: all.slice(start, start + 50), ...(start + 50 < all.length ? { cursor: String(start + 50) } : {}) });
}
if (verb === "get") ok(state.audiences.find((a) => a.id === args[2]) ?? fail(6, "not_found", "No audience with that id"));
if (verb === "fields" && args[2] === "list-values") {
  const type = typeOf(entity, args[3]!);
  if (state.unlisted?.includes(args[3]!) || (type && !["text", "email", "url", "longtext", "number", "currency", "select", "date"].includes(type))) fail(2, "validation_error", `unsupported field: ${args[3]}`);
  const rows = entity === "deals" ? state.records.companies.flatMap((r) => r.deals ?? []) : state.records[entity].map((r) => r.fields);
  const values = rows.map((d) => d[args[3]!] ?? null);
  ok({ data: [...new Set(values)].map((value) => ({ value, count: values.filter((v) => v === value).length })) });
}
if (verb === "fields") ok({ data: state.fields[entity] ?? [] });
if (verb === "records") {
  if (entity === "deals") ok({ count: state.records.companies.flatMap((r) => r.deals ?? []).length });
  const rows = state.records[entity as "companies" | "people"];
  if (args[2] === "get") ok({ data: rows.filter((r) => flag("ids")!.split(",").includes(String(r.id))).map((r) => ({ recordId: r.id, fields: r.fields })) });
  const id = flag("audience-id");
  const saved = id ? state.audiences.find((a) => a.id === id) : undefined;
  if (id && !saved) fail(6, "not_found", "No audience with that id");
  const filter = (saved?.filter ?? (flag("filter") ? JSON.parse(flag("filter")!) : { type: "GroupOp", items: [] })) as Node;
  assertOperators(filter);
  const ids = rows.filter((r) => matches(r, filter)).map((r) => r.id);
  if (args[2] === "search-count") ok({ count: ids.length });
  if (args[2] === "search-ids") ok({ data: ids });
}
fail(99, "not_read_only", `the fixture only reads: ${args.join(" ")}`);
