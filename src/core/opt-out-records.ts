import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packagesWith } from "../clay/action-reach.ts";
import { AUDIENCE_LOOKUP } from "../clay/audience-lookup.ts";
import { rowAudienceIds } from "./audience-recipes.ts";
import { draftRoutes } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { type GoLiveEdit, nodeFacts, nodeReach, withValueAt } from "./golive.ts";
import { playDir, type PlayRef } from "./play.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { primitiveNodes } from "./standard-constraints.ts";
import { audienceTable, section, SUPPRESSION_REF } from "./validate.ts";

/**
 * An opt-out belongs to the person, and a person can be on two records (ORCHID-792). Reading it only on the record a
 * run started from lets someone who opted out on the other one be contacted. The recipe is three steps
 * (knowledge/synthesis/08-opt-outs.md): look up every record with the email, judge them all, go on only when clear.
 *
 * Both gates say whether a play does that. "Every record with the same email is checked" is a claim a person relies
 * on, so it is read from the built steps alone: which action the lookup is, what it is given, the exact code that
 * judges its answer, and every path a run can take when that code doesn't say clear. A step's name proves nothing, and
 * what can't be told counts as not checked. The line never stops a play.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/**
 * The step that judges what the lookup found. The three settings on top are all that changes; Greenware recognises the
 * rest word for word. It reads `success`, `result.records[]` and each record's `fields`, which Clay's published skills
 * describe and no run on real Clay has shown yet (audience-lookup.ts). They say that a field is held by its display
 * name, so the code takes a field by its id or that name. Any other answer is `lookup_failed` or `cannot_tell`: nobody is contacted.
 */
export const RECORDS_CHECK = `# [GREENWARE] opt-outs on every record with this email
# Copy it unchanged. Set only the next three lines. A field is written as its id, then its display name.
EMAIL_FIELD = ["email", "Email"]
OPT_OUT_FIELDS = [["audf_opt_out", "Email Opt-Out"]]  # every opt-out field on people
EMAIL_FOUND = False  # True only when an earlier step found this email, so no record may hold it yet


def handler(context):
    email = str(context.get_input("email") or "").strip().lower()
    lookup = context.get_input("lookup")

    def say(reason, records=0):
        return {"clear": reason == "", "reason": reason, "email": email, "records": records}

    def held(fields, field):
        return [fields[name] for name in field if name in fields] if isinstance(fields, dict) else []

    if email.count("@") != 1:
        return say("no_email")
    if not isinstance(lookup, dict) or lookup.get("success") is not True:
        return say("lookup_failed")
    result = lookup.get("result")
    records = result.get("records") if isinstance(result, dict) else None
    if not isinstance(records, list):
        return say("lookup_failed")
    if not records and not EMAIL_FOUND:
        return say("no_records")
    unclear = not OPT_OUT_FIELDS
    if len(records) >= ${AUDIENCE_LOOKUP.max}:
        unclear = True  # the lookup returns no more than this, so there may be others
    for record in records:
        fields = record.get("fields") if isinstance(record, dict) else None
        emails = held(fields, EMAIL_FIELD)
        if not emails or any(str(x or "").strip().lower() != email for x in emails):
            unclear = True
            continue
        for field in OPT_OUT_FIELDS:
            values = held(fields, field)
            if any(x is True for x in values):
                return say("opted_out", len(records))
            if not values or any(x is not None and x is not False for x in values):
                unclear = True
    return say("cannot_tell" if unclear else "", len(records))
`;

const LIST = String.raw`(\[(?:"[^"\\\n]*"|'[^'"\\\n]*'|[ ,\[\]])*\]) *(?:#[^\n]*)?`;
const SETTINGS = new RegExp(`^EMAIL_FIELD = ${LIST}\nOPT_OUT_FIELDS = ${LIST}\nEMAIL_FOUND = (True|False) *(?:#[^\n]*)?$`, "m");
/** The rule for an answer as long as the lookup can give. */
const FULL = /^    if len\(records\) >= (\d+):\n        unclear = True[^\n]*\n/m;
const FIELD_ID = /^[A-Za-z][A-Za-z0-9_]*$/;
const rest = (code: string) => code.replace(SETTINGS, "").split("\n").map((l) => l.trimEnd()).filter((l) => l && !/^\s*#/.test(l)).join("\n");
const CHECK = rest(RECORDS_CHECK);
const WITHOUT_FULL = CHECK.replace(FULL, "");

/** A field on people as the check names it. */
export interface Field { id: string; name: string }
const fieldOf = (v: unknown): Field | null => (Array.isArray(v) && v.length === 2 && FIELD_ID.test(str(v[0])) && str(v[1]).trim() ? { id: v[0], name: v[1] } : null);
const listed = (text: string): unknown[] => list(JSON.parse(text.replace(/"[^"]*"|'([^']*)'/g, (whole, inner?: string) => (inner === undefined ? whole : `"${inner}"`))));

/** The settings of a step that holds the check, or null when its code is anything else. `full`: it stops when as many records come back as the lookup can return. */
export function checkSettings(code: unknown): { fields: Field[]; found: boolean; full: boolean } | null {
  if (typeof code !== "string") return null;
  const text = code.replace(/\r\n/g, "\n");
  const set = SETTINGS.exec(text);
  const body = rest(text);
  // The rule counts only where the check has it: anywhere else it may do nothing.
  const most = Number(FULL.exec(body)?.[1] ?? Infinity);
  const full = most <= AUDIENCE_LOOKUP.max && body.replace(`>= ${most}:`, `>= ${AUDIENCE_LOOKUP.max}:`) === CHECK;
  if (!set || (!full && body.replace(FULL, "") !== WITHOUT_FULL)) return null;
  try {
    const fields = listed(set[2]!).map(fieldOf);
    return fieldOf(listed(set[1]!)) && fields.length && fields.every((x) => x !== null) ? { fields, found: set[3] === "True", full } : null;
  } catch {
    return null;
  }
}

/** Where a value comes from: a step's id and the path in its output, without `$.`; "" is all of it. */
interface From { id: string; path: string }
const same = (a: From, b: From) => a.id === b.id && a.path === b.path;
/** A value taken from another step, under every name the step holds it by; `from` is null when the draft doesn't say which step gives it. */
interface Taken { names: string[]; from: From | null }

const pinned = (v: unknown): From | null => (isRecord(v) && typeof v.sourceNodeId === "string" && v.sourceNodeId ? { id: v.sourceNodeId, path: str(v.sourcePath ?? v.path).replace(/^\$\.?/, "") } : null);
/** The names a text asks Clay to fill in. `ai:` is a text the step writes itself. */
const asked = (text: string) => [...text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((m) => m[1]!).filter((x) => !x.startsWith("ai:"));
const properties = (n: Raw): Raw => (isRecord(n.inputSchema) && isRecord(n.inputSchema.properties) ? n.inputSchema.properties : {});

/** Everything a step takes from the steps before it. */
function takes(n: Raw): Taken[] {
  const pins = Object.entries(properties(n)).flatMap(([name, v]) => { const from = pinned(v); return from ? [{ names: [name], from }] : []; });
  const out: Taken[] = [...pins];
  const walk = (v: unknown, key: string): void => {
    if (typeof v === "string") {
      for (const said of asked(v)) {
        const pin = pins.find((p) => p.names[0] === said.split(/[.[]/)[0]);
        if (pin) pin.names.push(key, said);
        else out.push({ names: [key, said], from: null });
      }
      return;
    }
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (!isRecord(v)) return;
    const from = pinned(v);
    if (from) out.push({ names: [key], from });
    // Inside a mapping, `type` and `value` say nothing of what the input is.
    const bound = isRecord(v.sourceBindings) ? v.sourceBindings : {};
    out.push(...Object.entries(bound).map(([name, at]) => ({ names: [key, name], from: pinned(at) })));
    for (const [k, x] of Object.entries(v)) {
      if (k === "sourceBindings" || (k === "expression" && asked(str(x)).length && asked(str(x)).every((name) => Object.hasOwn(bound, name)))) continue;
      if (!/Edges$|^(?:code|outputSchema)$/.test(k)) walk(x, /^(?:expression|value|candidates)$/.test(k) ? key : k);
    }
  };
  for (const [k, v] of Object.entries(n)) if (!/Edges$|^(?:code|outputSchema|inputSchema|name)$/.test(k)) walk(v, k);
  return out;
}

/** A name or a path that may hold an address to write to. Only ever a reason to doubt, never a proof. */
const MAY_BE_ADDRESS = /mail|address|recipient|(?:^|[^a-z])(?:to|cc|bcc)(?:$|[^a-z])/i;
/** Steps that only pass on what they are given, so what they take is looked at instead. */
const PASSES_ON: ReadonlySet<unknown> = new Set(["code", "merge", "conditional"]);

interface Check { id: string; name: string; email: From; fields: Field[]; found: boolean }

const named = (n: Raw | undefined) => JSON.stringify(str(n?.name) || "a step with no name");
const LOOKUP = `clay_action:${AUDIENCE_LOOKUP.packageId}/${AUDIENCE_LOOKUP.key}`;

/** The one input of a tool step as the step and path it comes from, or null when it is anything but one plain reference. */
function mappedFrom(n: Raw, set: unknown): From | null {
  if (!isRecord(set) || set.type !== "reference" || set.sourceBindings !== undefined) return null;
  const name = /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(set.expression))?.[1];
  return name ? pinned(properties(n)[name]) : null;
}

/** Why a step is not a lookup of people records by `email` alone, or null when it is. */
function lookupDoubt(n: Raw | undefined, email: From): string | null {
  const { nodeType, tools = [] } = n ? nodeFacts(n) : {};
  if (!n || nodeType !== "tool" || tools.length !== 1 || tools[0] !== LOOKUP) return "what it judges isn't one lookup in Audiences";
  if (n.listMode === true) return `${named(n)} runs once for each item`;
  const { entityType: entity, "fields|email": by, limit: _limit, ...others } = lookupInputs(n);
  if (!isRecord(entity) || entity.type !== "static" || entity.value !== "CONTACT") return `${named(n)} doesn't look people up`;
  const from = mappedFrom(n, by);
  if (!from || !same(from, email)) return `${named(n)} doesn't look up the email that is checked`;
  return Object.keys(others).length ? `${named(n)} is given more than the email, so it can leave records out` : null;
}
const lookupInputs = (n: Raw): Raw => { const config = (list(n.tools)[0] as Raw).inputMappingConfig; return isRecord(config) ? config : {}; };

/** What is missing for the lookup to show every record, or to notice that it didn't. */
function limitDoubts(n: Raw, full: boolean): string[] {
  const { max, byDefault } = AUDIENCE_LOOKUP;
  const { limit } = lookupInputs(n);
  const value = isRecord(limit) && limit.type === "static" ? limit.value : undefined;
  const asks = limit === undefined ? `sets no limit, so Clay returns ${byDefault} records at most: set it to ${max}`
    : value === undefined ? `takes its limit from a run, and Clay needs a fixed number: set it to ${max}`
    : value !== max ? `has a limit of ${JSON.stringify(value)}: set it to ${max}, the most Clay returns` : null;
  return [...(asks ? [`${named(n)} ${asks}`] : []), ...(full ? [] : [`the check doesn't skip a person when ${max} records come back, and there may be more`])];
}

export interface RecordsCheck {
  /** Nobody gets to a step that can reach them unless every record with their email was looked up and none has opted out. */
  checked: boolean;
  /** The opt-out fields it reads. */
  fields: Field[];
  /** Why not, as part of a sentence. */
  why?: string;
}
const no = (why: string): RecordsCheck => ({ checked: false, fields: [], why });

/** Whether a condition can still hold when the check doesn't say clear: false when it can't. */
function without(condition: unknown, clear: ReadonlySet<string>): boolean | null {
  if (!isRecord(condition)) return null;
  if (condition.type === "GroupOp") {
    const items = list(condition.items).map((x) => without(x, clear));
    if (condition.combinationMode === "And") return items.includes(false) ? false : null;
    return condition.combinationMode === "Or" && items.length && items.every((x) => x === false) ? false : null;
  }
  // The check may not have run at all, so only what asks for a yes is surely false.
  return condition.type === "BinOp" && condition.operator === "True" && Array.isArray(condition.dataPath) && condition.dataPath.length === 1 && clear.has(String(condition.dataPath[0])) ? false : null;
}

/**
 * Every connection of a draft, `shut` when it is a conditional's rule that `is` says can't hold. The default route is
 * never shut: it is where a run goes that no rule let through. Null when a connection can't be read.
 */
function routesWhen(graph: unknown, nodes: readonly Raw[], is: (gate: Raw, condition: unknown) => boolean | null): { from: string; to: string; shut: boolean }[] | null {
  return draftRoutes(graph)?.map((e) => {
    const gate = nodes.find((n) => idOf(n) === e.from);
    const rules = isRecord(gate?.rulesConditionalConfig) && !e.isDefault && e.rule !== undefined ? list(gate.rulesConditionalConfig.rules).filter(isRecord).filter((r) => r.id === e.rule) : [];
    return { from: e.from, to: e.to, shut: rules.length === 1 && is(gate!, rules[0]!.condition) === false };
  }) ?? null;
}

/** Whether a step may write a draft, send, enroll or contact anybody. What can't be told counts. */
const reaches = (n: Raw): boolean => {
  const { nodeType = "", tools } = nodeFacts(n);
  return nodeType !== "trigger" && !nodeReach(nodeType, tools).inside;
};

/** Reads `workflows graph get --mode full`. */
export function recordsCheck(graph: unknown): RecordsCheck {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes?.length) return no("the draft's steps can't be read");
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const doubts: string[] = [];
  const checks = nodes.flatMap((n): Check[] => {
    // A version may keep its settings apart, and then Clay runs one of two codes.
    const settings = n.nodeType === "code" && !(isRecord(n.nodeConfig) && n.nodeConfig.code !== undefined && n.nodeConfig.code !== n.code) ? checkSettings(n.code) : null;
    if (!settings) return [];
    const email = pinned(properties(n).email);
    const lookup = pinned(properties(n).lookup);
    const doubt = n.listMode === true ? "it runs once for each item" : !email || !email.path || !lookup || lookup.path ? "its email or its lookup isn't pinned to a step" : lookupDoubt(byId.get(lookup.id), email);
    const missing = doubt ? [doubt] : limitDoubts(byId.get(lookup!.id)!, settings.full);
    if (missing.length) doubts.push(`${named(n)}: ${missing.join(", and ")}`);
    return missing.length ? [] : [{ id: idOf(n), name: named(n), email: email!, fields: settings.fields, found: settings.found }];
  });
  if (!checks.length) return no(doubts[0] ?? "no step looks up every record with the same email");

  const holding: Check[] = [];
  for (const check of checks) {
    const routes = routesWhen(graph, nodes, (gate, condition) => {
      if (gate.nodeType !== "conditional" || gate.conditionalMode !== "rules" || gate.listMode === true) return null;
      const clear = new Set(Object.entries(properties(gate)).flatMap(([name, v]) => { const from = pinned(v); return from && same(from, { id: check.id, path: "clear" }) ? [name] : []; }));
      return without(condition, clear);
    });
    if (!routes) return no("the draft's connections can't be read");
    const into = new Set(routes.map((r) => r.to));
    const seen = new Set([...routes.map((r) => r.from).filter((x) => !byId.has(x)), ...nodes.filter((n) => n.nodeType === "trigger" || !into.has(idOf(n))).map(idOf)]);
    // The two ends may be connected more than once: one open connection is enough.
    for (const at of seen) for (const r of routes) if (r.from === at && !r.shut) seen.add(r.to);
    const past = nodes.find((n) => seen.has(idOf(n)) && reaches(n));
    if (past) doubts.push(`${named(past)} can run for someone ${check.name} didn't clear`);
    else holding.push(check);
  }
  if (!holding.length) return no(doubts.at(-1)!);
  // An email nobody holds yet says nothing of the record the person is on.
  if (!holding.some((c) => !c.found)) return no(`${holding[0]!.name} checks an email that a step found, and no step checks the one on the person's own record`);

  const cleared = (from: From) => holding.some((c) => same(from, c.email) || same(from, { id: c.id, path: "email" }));
  /** What a step may take an address from that no check cleared, looking through the steps that only pass one on. */
  const unchecked = (n: Raw, seen: Set<string>): string | null => {
    for (const { names, from } of takes(n)) {
      const says = [...names, from?.path ?? ""].some((x) => MAY_BE_ADDRESS.test(x));
      if (!from) {
        if (says) return `${named(n)} uses ${JSON.stringify(names.at(-1))}, and the draft doesn't show which step gives it`;
        continue;
      }
      if (cleared(from) || holding.some((c) => c.id === from.id)) continue;
      const source = byId.get(from.id);
      if (source && PASSES_ON.has(source.nodeType)) {
        if (seen.has(from.id)) continue;
        seen.add(from.id);
        const deeper = unchecked(source, seen);
        if (deeper) return deeper;
      } else if (says || !from.path || source?.nodeType === "waterfall") return `${named(n)} may use an email from ${source ? named(source) : "the trigger"} that no step checked`;
    }
    return null;
  };
  for (const n of nodes.filter(reaches)) {
    const { nodeType, tools = [] } = nodeFacts(n);
    if (nodeType === "subworkflow_call" || tools.some((x) => /^(?:clay_function|subworkflow):/.test(x))) return no(`${named(n)} calls a function, and Greenware can't tell whether that finds another email`);
    const doubt = unchecked(n, new Set());
    if (doubt) return no(doubt);
  }
  return { checked: true, fields: [...new Map(holding.flatMap((c) => c.fields).map((x) => [`${x.id} ${x.name}`, x])).values()] };
}

/** What Build signs into snapshot.json about opt-outs, from the draft it just read. `read` asks Clay. */
export function builtOptOuts(f: Factory, play: PlayRef, draft: { graph: unknown; rawTriggers: unknown }, edits: readonly GoLiveEdit[], read: (args: string[]) => { exitCode: number; json?: unknown }): Pick<SnapshotRecord, "optOutRecords" | "unusedSuppressions"> {
  const dir = playDir(f, play);
  let check = builtRecordsCheck(draft.graph, edits);
  if (check.checked) {
    // A wrong field is blank on every record, and would clear everybody.
    const r = read(["audiences", "fields", "list", "--entity-type", "people"]);
    const known = list((r.json as { data?: unknown } | undefined)?.data).filter(isRecord);
    const wrong = check.fields.filter((x) => known.find((k) => k.id === x.id)?.dataType !== "boolean");
    const other = check.fields.find((x) => known.some((k) => (k.id === x.id) !== (k.name === x.name)) || known.some((k) => k.id === x.name && k.id !== x.id));
    if (r.exitCode !== 0) check = no("Clay didn't show the fields on people, so nobody can say that the check reads an opt-out");
    else if (wrong.length) check = no(`the check reads ${wrong.map((x) => x.id).join(", ")}, which ${wrong.length === 1 ? "isn't a yes-or-no field" : "aren't yes-or-no fields"} on people`);
    else if (other) check = no(`the check calls ${other.id} ${JSON.stringify(other.name)}, and on people that isn't the name of that field alone`);
  }
  const planText = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const setup = loadSetup(f, play);
  const others = (loadPrereqs(dir)?.audiences ?? []).filter((a) => a.role !== "suppression");
  const unused = unusedSuppressions(planText, setup?.audiences ?? {}, JSON.stringify([draft.graph, draft.rawTriggers, others]), "id");
  return { optOutRecords: { ...check, fields: [...new Set(check.fields.map((x) => x.id))] }, ...(unused.length ? { unusedSuppressions: unused } : {}) };
}

/** The same for what goes live: the draft as tested, and with its go-live edits. */
export function builtRecordsCheck(graph: unknown, edits: readonly GoLiveEdit[]): RecordsCheck {
  const tested = recordsCheck(graph);
  if (!tested.checked || !edits.length) return tested;
  const nodes = (graph as { nodes: Raw[] }).nodes.map((n) => edits.reduce<Raw>((body, e) => {
    if (e.target.kind !== "node" || e.target.name !== n.name) return body;
    try {
      return withValueAt(body, e.path, e.to) as Raw;
    } catch {
      return body; // nothing there to set: Build and Publish both refuse such an edit
    }
  }, n));
  const live = recordsCheck({ ...(graph as Raw), nodes });
  return live.checked ? tested : no(`with golive.md's edits, ${live.why}`);
}

/** Whether a plan names a step that may write a draft, send or enroll. A plan has no built steps, so only what is surely harmless doesn't count. */
export function planReaches(planText: string): boolean {
  const steps = primitiveNodes(planText);
  if (!steps.length) return true;
  return steps.some(({ text }) => {
    if (/\b(?:claygent|agent|message|rep task|clay_function|subworkflow|http|use-ai)\b/i.test(text)) return true;
    if (/\bwrite to audiences\b/i.test(text)) return false;
    const keys = [...text.matchAll(/(?<![\w-])[a-z0-9]+(?:-[a-z0-9]+)+(?![\w-])/g)].map((m) => m[0]);
    const actions = keys.flatMap((key) => packagesWith(key, true).map((p) => `clay_action:${p}/${key}`));
    if (actions.length && !nodeReach("tool", actions).inside) return true;
    return /\b(?:tool|clay_action|waterfall)\b/i.test(text) ? !actions.length : !/\b(?:code|conditional|delay|merge|trigger)\b/i.test(text);
  });
}

/** Whether a step of the plan is the recipe's lookup: Clay's action, by email, with the most records it returns. */
export const planLooksUp = (planText: string): boolean =>
  primitiveNodes(planText).some(({ text }) => text.includes(AUDIENCE_LOOKUP.key) && text.includes("fields|email") && new RegExp(`\\blimit\\W{1,6}${AUDIENCE_LOOKUP.max}\\b`).test(text));

const HALF = "Opt-outs: at most the person's own record is checked, so someone who opted out on another record with the same email can still be contacted";

/** The one line both gates show for a play that may draft, send or enroll; null for one that surely doesn't. `seen`: when a real run showed what Clay's lookup returns. */
export function recordsLine(f: Factory, play: PlayState, gate: "A" | "B", seen: string | null = AUDIENCE_LOOKUP.answerSeen): { text: string; warn: boolean } | null {
  const plan = join(playDir(f, play), "plan.md");
  if (gate === "A") {
    const text = existsSync(plan) ? readFileSync(plan, "utf8") : null;
    if (text === null || !planReaches(text)) return null;
    if (planLooksUp(text)) return { warn: false, text: "Opt-outs: the plan looks up every record with the same email. Gate B says whether the built steps do it." };
    return { warn: true, text: `${HALF}. No step of the plan is the lookup that finds the others.` };
  }
  const snap = snapshotOf(f, play);
  if (!draftReaches(snap)) return null;
  const check = snap?.optOutRecords;
  if (check?.checked && (f.config.clay === "twin" || seen)) return { warn: false, text: `Opt-outs: every record with the same email is checked (${check.fields.join(", ")}). Someone who opted out on any of them is skipped, and so is anyone the lookup fails for.` };
  if (check?.checked) return { warn: true, text: "Opt-outs: the built steps look up every record with the same email, but Greenware hasn't confirmed on a real run that Clay's lookup returns them all. Until then, someone who opted out on another record could still be contacted." };
  if (play.deliverable !== "workflow") return { warn: true, text: `${HALF}. This play builds a function, so the workflow that calls it has to check them.` };
  return { warn: true, text: `${HALF}. ${check?.why ? `Why Greenware can't say more: ${check.why}.` : "Greenware has no record of the built steps that shows more."}` };
}

/**
 * Audiences the plan leaves people out by that nothing names: a plan can list an opt-out audience and then use it
 * nowhere. `text` is all that could use one: the plan's own steps at Gate A, where a name will do, and the built steps
 * and triggers after Build, which hold ids.
 */
export function unusedSuppressions(planText: string, ids: Readonly<Record<string, string>>, text: string, by: "name" | "id"): string[] {
  const rows = audienceTable(section(planText, "## Audiences")).rows.filter((r) => /^suppression$/i.test(r.role.trim()) && !SUPPRESSION_REF.test(r.cells.join(" ")));
  return rows.flatMap((r) => {
    const name = r.audience.replace(/[`*]/g, "").trim();
    const saved = rowAudienceIds(r);
    const own = ids[name];
    if (!saved.length && !own && !/^[\s`*]*new\b/i.test(r.origin)) return []; // delivered with the run, or a table
    const known = [...saved, ...(own ? [own] : [])];
    const bare = name.replace(/\(?\b(?:audseg|seg)_\w+\)?/g, "").trim();
    const words = by === "id" ? known : [...known, ...(r.key ? [r.key] : []), ...(bare.length > 3 ? [bare] : [])];
    return words.some((w) => text.toLowerCase().includes(w.toLowerCase())) ? [] : [known.length && !name.includes(known[0]!) ? `${name} (${known[0]})` : name];
  });
}

/** Everything in a plan that could say how an audience is used: all of it but the table that lists them. */
export function planOutsideAudiences(planText: string): string {
  const listed = section(planText, "## Audiences");
  return listed ? planText.replace(listed, "\n") : planText;
}

const draftReaches = (snap: SnapshotRecord | null): boolean => {
  const steps = Object.entries(snap?.draftNodes ?? {}).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger");
  return !steps.length || steps.some(([, n]) => !n.nodeType || !nodeReach(n.nodeType, n.tools).inside);
};
