import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { costCap } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { missingOutput, oneLineOf, openTodos, rawPrereqs } from "./open-settings.ts";
import { readPlan } from "./plan-people.ts";
import { type PlayRef, refString } from "./play.ts";
import type { Assertion } from "./schemas.ts";
import { parseCsv } from "./suppression.ts";
import { holdsTestDataset } from "./trigger-plan.ts";

/**
 * The test rows Greenware writes for a play (ORCHID-739), so nobody writes a test file: one per case the plan lists
 * (prereqs.json `testCases`), and one for each contract assertion no case covers. Every address is on a reserved
 * domain, so a test never reaches a real company or person. They are saved per trigger in the play folder as
 * `test-rows/<trigger>.json`, ready for `workflows test-data add --rows`.
 *
 * They are invented rows and are marked so (origin `ai`): they show what the draft does, and never count as the real
 * records a passing verdict needs. A person's own `test-rows/<trigger>.csv` replaces the ones written here.
 */

export const TEST_ROWS_DIR = "test-rows";
/** Clay's cap on one trigger's test dataset. */
const MAX_ROWS = 50;
/** Triggers Clay fills from their own source: real records come from there, so only listed cases are written for them. */
const OWN_SOURCE = ["audience_segment", "audience_scheduled", "action_source_scheduled"];

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export interface TestCase {
  id: string;
  asserts: string[];
  /** The owed setting this row runs into while it is empty: the row must end held. */
  holds?: string;
  trigger?: string;
  inputs: Raw;
  expect: string;
}

export interface TestRow {
  label: string;
  origin?: "ai";
  inputs: Raw;
}

/** RFC 2606 and 6761: names nobody can own, so nothing sent to them reaches anyone. */
export function isReservedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return /(^|\.)example\.(com|net|org)$/.test(h) || /(^|\.)(example|test|invalid)$/.test(h);
}

const HOST_KEY = /domain|site|url|web|host|linkedin/i;
const BARE_HOST = /^(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?:\/\S*)?$/i;
const COMMON_TLD = /\.(com|io|net|org|co|ai|app|dev|us|uk|ca)$/i;

/** The first real-world address in a value (an email, URL or domain off the reserved names), or null. */
export function realAddress(value: unknown, key = ""): string | null {
  if (Array.isArray(value)) return value.map((v) => realAddress(v, key)).find(Boolean) ?? null;
  if (isRecord(value)) return Object.entries(value).map(([k, v]) => realAddress(v, k)).find(Boolean) ?? null;
  if (typeof value !== "string") return null;
  const hosts = [...value.matchAll(/@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi), ...value.matchAll(/https?:\/\/(?:[^\s/@]*@)?([^\s/:?#]+)/gi)].map((m) => m[1]!);
  const bare = BARE_HOST.exec(value.trim())?.[1];
  if (bare && (HOST_KEY.test(key) || COMMON_TLD.test(bare))) hosts.push(bare);
  return hosts.find((h) => !isReservedHost(h)) ?? null;
}

const listed = (raw: Raw | null): Raw[] => (Array.isArray(raw?.testCases) ? raw.testCases.filter(isRecord) : []);

export function testCases(raw: Raw | null): TestCase[] {
  return listed(raw).flatMap((x) => {
    const id = str(x.id);
    if (!id || !isRecord(x.inputs)) return [];
    const holds = str(x.holds);
    return [{ id, asserts: Array.isArray(x.asserts) ? x.asserts.filter((a): a is string => typeof a === "string") : [], ...(holds ? { holds } : {}), ...(str(x.trigger) ? { trigger: str(x.trigger) } : {}), inputs: x.inputs, expect: str(x.expect) ?? "" }];
  });
}

interface Trigger {
  name: string;
  type: string;
}

const triggers = (raw: Raw | null): Trigger[] =>
  (Array.isArray(raw?.triggers) ? raw.triggers.filter(isRecord) : []).flatMap((t) => (str(t.name) && str(t.type) && holdsTestDataset(str(t.type)!) ? [{ name: str(t.name)!, type: str(t.type)! }] : []));

/** The trigger a case runs on when it names none: the first one a row can be typed into. */
const defaultTrigger = (all: Trigger[]) => all.find((t) => !OWN_SOURCE.includes(t.type)) ?? all[0];

const CASE_EXAMPLE = '{"id":"customer-with-csm","asserts":["A1"],"inputs":{"email":"dana@customer.example","company_name":"Customer Example"},"expect":"goes to the customer\'s CSM"}';

/** Why a plan's `testCases` can't be turned into rows. Run when Plan finishes; a plan without them is fine. */
export function testCaseErrors(dir: string): string[] {
  const raw = rawPrereqs(dir);
  if (!raw) return [];
  const errors: string[] = [];
  if (raw.testCases !== undefined && !Array.isArray(raw.testCases)) return [`prereqs.json: testCases must be an array, e.g. [${CASE_EXAMPLE}]`];
  const known = triggers(raw);
  const ids = new Set(assertions(dir).map((a) => a.id));
  const settings = openTodos(raw).flatMap((x) => (x.setting ? [{ name: x.setting.name, required: x.required }] : []));
  const seen = new Set<string>();
  for (const [i, entry] of (raw.testCases as unknown[] | undefined ?? []).entries()) {
    const x = isRecord(entry) ? entry : {};
    const id = str(x.id);
    const at = `prereqs.json: test case ${id ?? i + 1}`;
    if (!id || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${at}: id must be lowercase letters, digits, - or _. Example: ${CASE_EXAMPLE}`);
    else if (seen.has(id)) errors.push(`${at}: listed twice`);
    if (id) seen.add(id);
    if (!isRecord(x.inputs) || !Object.keys(x.inputs).length) errors.push(`${at}: inputs must be an object keyed by the trigger's input names. Example: ${CASE_EXAMPLE}`);
    if (!str(x.expect) && !str(x.holds)) errors.push(`${at}: expect must say where the row should end`);
    const off = (Array.isArray(x.asserts) ? x.asserts : []).filter((a) => typeof a !== "string" || (ids.size && !ids.has(a)));
    if (off.length) errors.push(`${at}: asserts names ${off.join(", ")}, which contract.json doesn't have`);
    if (str(x.holds) && !settings.some((s) => s.name === str(x.holds))) errors.push(`${at}: holds names "${str(x.holds)}", which is no to-do's setting${settings.length ? ` (${settings.map((s) => s.name).join(", ")})` : ""}`);
    const trigger = str(x.trigger);
    if (trigger && !known.some((t) => t.name === trigger)) errors.push(`${at}: trigger "${trigger}" isn't a declared trigger with test rows (${known.map((t) => t.name).join(", ") || "none"})`);
    const real = realAddress(x.inputs);
    if (real) errors.push(`${at} uses ${real}, a real address. Test rows use only example.com, .example and .test names, so nobody is ever contacted. For a personal email, write someone@personal.test and put personal.test on the workflow's free-mail list`);
  }
  for (const s of settings.filter((x) => x.required && !testCases(raw).some((c) => c.holds === x.name))) {
    errors.push(`prereqs.json: no test case reaches the empty setting ${s.name}. Add one whose row needs it, e.g. {"id":"no-${s.name.replace(/_/g, "-")}","holds":"${s.name}","inputs":{…}}; it must end held`);
  }
  return errors;
}

/** Read leniently, as an older contract may be: its own validation judges it. */
function assertions(dir: string): Pick<Assertion, "id" | "statement" | "kind">[] {
  try {
    const raw = (JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as Raw).assertions;
    return (Array.isArray(raw) ? raw.filter(isRecord) : []).flatMap((a) => (str(a.id) && str(a.statement) ? [{ id: str(a.id)!, statement: str(a.statement)!, kind: a.kind as Assertion["kind"] }] : []));
  } catch {
    return [];
  }
}

/** The input names plan.md gives a trigger: the `outputs:` paths of its numbered line under ## Primitives. */
export function triggerFields(plan: string, type: string): string[] {
  const line = plan.split("\n").find((l) => /^\s*\d+\.\s/.test(l) && /trigger/i.test(l) && new RegExp(`(?<![\\w])${type}(?![\\w])`).test(l) && /outputs:/i.test(l));
  const outputs = line?.slice(line.search(/outputs:/i)) ?? "";
  return [...new Set([...outputs.matchAll(/\$\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!))];
}

function sample(field: string, id: string): string {
  const slug = id.toLowerCase();
  const f = field.toLowerCase();
  if (/e?mail/.test(f)) return `test.${slug}@${slug}.example`;
  if (/linkedin|url|website/.test(f)) return `https://${slug}.example`;
  if (/domain/.test(f)) return `${slug}.example`;
  if (/first.?name/.test(f)) return "Test";
  if (/last.?name/.test(f)) return id;
  if (/company|account|org/.test(f)) return `Test Company ${id}`;
  if (/name/.test(f)) return `Test ${id}`;
  return `test-${slug}`;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Every row Greenware writes, by trigger. `supplied` names the settings a person has filled in: a case written to run
 * into an empty one is then expected to go on.
 */
export function generatedRows(dir: string, supplied: ReadonlySet<string> = new Set()): Map<string, TestRow[]> {
  const raw = rawPrereqs(dir);
  const all = triggers(raw);
  const first = defaultTrigger(all);
  const rows = new Map<string, TestRow[]>();
  if (!first) return rows;
  const add = (trigger: string, id: string, expect: string, inputs: Raw) => {
    // A real address can only get here through a hand edit after Plan checked the cases: never send it to a test.
    if (realAddress(inputs)) return;
    rows.set(trigger, [...(rows.get(trigger) ?? []), { label: cut(oneLineOf(`${id} · expect: ${expect}`), 300), origin: "ai", inputs }]);
  };
  const cases = testCases(raw);
  for (const c of cases) {
    const held = c.holds && !supplied.has(c.holds);
    add(all.find((t) => t.name === c.trigger)?.name ?? first.name, c.id, held ? `held, because setting ${c.holds} is empty (its ${missingOutput(c.holds!)} text is the reason)` : c.expect || "goes on: its setting is filled in", c.inputs);
  }
  if (!OWN_SOURCE.includes(first.type)) {
    const plan = existsSync(join(dir, "plan.md")) ? readPlan(join(dir, "plan.md")) : "";
    const fields = triggerFields(plan, first.type);
    const covered = new Set(cases.flatMap((c) => c.asserts));
    const signal = Array.isArray(raw?.signals) && isRecord(raw.signals[0]) ? str(raw.signals[0].type) : undefined;
    for (const a of assertions(dir)) {
      if (a.kind === "holdout" || costCap(a.statement) || covered.has(a.id)) continue;
      const record = Object.fromEntries((fields.length ? fields : ["domain", "company_name"]).map((name) => [name, sample(name, a.id)]));
      add(first.name, a.id.toLowerCase(), a.statement, first.type === SIGNAL_EVENT_TRIGGER ? { fields: record, signal: { type: signal ?? "News" } } : record);
    }
  }
  for (const [name, list] of rows) rows.set(name, list.slice(0, MAX_ROWS));
  return rows;
}

function personRows(path: string): TestRow[] {
  const [header, ...body] = parseCsv(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  if (!header) return [];
  return body.slice(0, MAX_ROWS).map((cells, i) => ({ label: `your row ${i + 1}`, inputs: Object.fromEntries(header.map((h, j) => [h.trim(), (cells[j] ?? "").trim()])) }));
}

export interface TestRowFile {
  trigger: string;
  /** Relative to the play folder. */
  file: string;
  from: "greenware" | "person";
  /** The person's own file, when `from` is person. */
  csv?: string;
  rows: number;
}

/** Write each trigger's rows into the play folder. A person's own CSV for a trigger wins: only its rows are used. */
export function writeTestRows(dir: string, supplied: ReadonlySet<string> = new Set()): TestRowFile[] {
  const generated = generatedRows(dir, supplied);
  const out: TestRowFile[] = [];
  for (const { name } of triggers(rawPrereqs(dir))) {
    const file = join(TEST_ROWS_DIR, `${name}.json`);
    const own = join(dir, TEST_ROWS_DIR, `${name}.csv`);
    const mine = existsSync(own) ? personRows(own) : [];
    const rows = mine.length ? mine : generated.get(name) ?? [];
    if (!rows.length) {
      rmSync(join(dir, file), { force: true });
      continue;
    }
    mkdirSync(join(dir, TEST_ROWS_DIR), { recursive: true });
    writeAtomic(join(dir, file), `${JSON.stringify(rows, null, 2)}\n`);
    out.push({ trigger: name, file, from: mine.length ? "person" : "greenware", ...(mine.length ? { csv: `${TEST_ROWS_DIR}/${name}.csv` } : {}), rows: rows.length });
  }
  return out;
}

/** Whether the plan's own test cases give its signal trigger events, so Verify needs none from a person. */
export function casesCoverSignal(dir: string): boolean {
  const raw = rawPrereqs(dir);
  const all = triggers(raw);
  const signals = all.filter((t) => t.type === SIGNAL_EVENT_TRIGGER).map((t) => t.name);
  return testCases(raw).some((c) => signals.includes(all.find((t) => t.name === c.trigger)?.name ?? defaultTrigger(all)?.name ?? ""));
}

/** The CSVs a person put in test-rows/, as a stage finds them. */
export function personRowFiles(dir: string): Map<string, string> {
  const at = join(dir, TEST_ROWS_DIR);
  if (!existsSync(at)) return new Map();
  return new Map(readdirSync(at).filter((n) => n.endsWith(".csv")).sort().map((n) => [n, readFileSync(join(at, n), "utf8")]));
}

/**
 * For Gate A: what a person's own CSVs will be used for under this plan. A file goes by its trigger's name alone, so a
 * replan that changes the trigger, or its name, shows here before it is approved.
 */
export function personRowUses(dir: string): { text: string; warn: boolean }[] {
  const raw = rawPrereqs(dir);
  const plan = existsSync(join(dir, "plan.md")) ? readPlan(join(dir, "plan.md")) : "";
  return [...personRowFiles(dir)].map(([name, text]) => {
    const t = triggers(raw).find((x) => `${x.name}.csv` === name);
    const file = `${TEST_ROWS_DIR}/${oneLineOf(name)}`;
    if (!t) return { text: `Your ${file} is not used: this plan has no trigger of that name with test rows`, warn: true };
    const [header = [], ...body] = parseCsv(text.replace(/^\uFEFF/, ""));
    const missing = triggerFields(plan, t.type).filter((x) => !header.some((h) => h.trim() === x));
    const rows = Math.min(body.length, MAX_ROWS);
    return { text: `Your ${file} (${rows} row${rows === 1 ? "" : "s"}) is what tests trigger ${t.name} (${t.type})${missing.length ? `, and it has no ${missing.join(", ")} column, which this plan reads` : ""}`, warn: missing.length > 0 };
  });
}

/**
 * A CSV in test-rows/ is a person's word. One that changed while a stage ran is put back, and one that appeared is
 * set aside, never deleted: a person may have saved it at that moment.
 */
export function guardPersonRows(dir: string, before: ReadonlyMap<string, string>): string[] {
  const at = join(dir, TEST_ROWS_DIR);
  const now = personRowFiles(dir);
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter((n) => before.get(n) !== now.get(n));
  return changed.map((n) => {
    const aside = `${n}.set-aside`;
    if (now.has(n)) renameSync(join(at, n), join(at, aside));
    if (before.has(n)) {
      mkdirSync(at, { recursive: true });
      writeAtomic(join(at, n), before.get(n)!);
    }
    return `${TEST_ROWS_DIR}/${n} ${before.has(n) ? "was changed by this stage and has been put back" : `appeared while this stage ran and is set aside as ${aside}`}. Only a person supplies test rows there (if it is yours, rename it back while nothing runs); use the rows Greenware wrote`;
  });
}

/** Every input Greenware invented for a play, under any of its plans: kept outside the play folder, where no stage writes. */
const inventedPath = (f: Factory, ref: PlayRef) => join(f.root, ".greenware", "invented-rows", `${sha256([refString(ref)])}.json`);

export function rememberedInvented(f: Factory, ref: PlayRef): Raw[] {
  const p = inventedPath(f, ref);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Raw[]) : [];
}

export function rememberInvented(f: Factory, ref: PlayRef, dir: string): void {
  const before = rememberedInvented(f, ref);
  const known = new Set(before.map((x) => canonical(x)));
  const fresh = [...generatedRows(dir).values()].flat().map((r) => r.inputs).filter((x) => !known.has(canonical(x)));
  if (!fresh.length) return;
  mkdirSync(join(f.root, ".greenware", "invented-rows"), { recursive: true });
  writeAtomic(inventedPath(f, ref), JSON.stringify([...before, ...fresh]));
}

/** The dataset rows whose inputs are ones Greenware wrote, for this plan or an earlier one (`earlier`), whatever origin Clay shows for them. */
export function writtenByGreenware(dir: string, dataset: ReadonlyArray<{ id: string; inputs?: unknown }>, earlier: readonly Raw[] = []): Set<string> {
  // Clay may fill in inputs a row left out, and a CSV upload turns every value into text.
  const wrote = [...[...generatedRows(dir).values()].flat().map((r) => r.inputs), ...earlier].filter((w) => Object.values(w).some((v) => v !== "" && v != null));
  const same = (have: unknown, want: unknown) => (typeof want === "object" && want !== null ? canonical(have ?? null) === canonical(want) : String(have ?? "") === String(want ?? ""));
  return new Set(dataset.filter((row) => isRecord(row.inputs) && wrote.some((w) => Object.entries(w).every(([k, v]) => same((row.inputs as Raw)[k], v)))).map((row) => row.id));
}

/** Passing verdicts that count a row Greenware invented because a CSV upload made Clay call it real. */
export function inventedRows(dir: string, dataset: ReadonlyArray<{ id: string; origin?: string; inputs?: unknown }>, verdicts: ReadonlyArray<{ id: string; status: string; rowIds: readonly string[] }>, earlier: readonly Raw[] = []): string[] {
  const invented = writtenByGreenware(dir, dataset.filter((r) => r.origin === "csv"), earlier);
  return verdicts.flatMap((v) => {
    const bad = v.status === "passed" ? v.rowIds.filter((id) => invented.has(id)) : [];
    return bad.length ? [`${v.id}: ${bad.join(", ")} ${bad.length === 1 ? "is a row" : "are rows"} Greenware wrote in ${TEST_ROWS_DIR}/, uploaded as a CSV. An invented row never counts as a real one: mark ${v.id} unverified, or pass it on real rows`] : [];
  });
}
