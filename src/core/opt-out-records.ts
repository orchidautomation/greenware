import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packagesWith } from "../clay/action-reach.ts";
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

/** The step that judges what the lookup found. The two settings on top are all that changes; Greenware recognises the rest word for word. */
export const RECORDS_CHECK = `# [GREENWARE] opt-outs on every record with this email
# Copy it unchanged. Set only the next two lines.
OPT_OUT_FIELDS = ["audf_opt_out"]  # every opt-out field on people, by id
EMAIL_FOUND = False  # True only when an earlier step found this email, so no record may hold it yet


def handler(context):
    email = str(context.get_input("email") or "").strip().lower()
    lookup = context.get_input("lookup")

    def say(reason, records=0):
        return {"clear": reason == "", "reason": reason, "email": email, "records": records}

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
    for record in records:
        fields = record.get("fields") if isinstance(record, dict) else None
        if not isinstance(fields, dict) or str(fields.get("email") or "").strip().lower() != email:
            unclear = True
            continue
        for name in OPT_OUT_FIELDS:
            if fields.get(name) is True:
                return say("opted_out", len(records))
            if name not in fields or fields[name] not in (None, False):
                unclear = True
    return say("cannot_tell" if unclear else "", len(records))
`;

const SETTINGS = /^OPT_OUT_FIELDS = (\[[^\n#]*\])[^\n]*\nEMAIL_FOUND = (True|False)[^\n]*$/m;
const FIELD_ID = /^[A-Za-z][A-Za-z0-9_]*$/;
const rest = (code: string) => code.replace(/\r\n/g, "\n").replace(SETTINGS, "").split("\n").map((l) => l.trimEnd()).filter((l) => l && !/^\s*#/.test(l)).join("\n");
const CHECK = rest(RECORDS_CHECK);

/** The settings of a step that holds the check, or null when its code is anything else. */
export function checkSettings(code: unknown): { fields: string[]; found: boolean } | null {
  if (typeof code !== "string") return null;
  const set = SETTINGS.exec(code.replace(/\r\n/g, "\n"));
  if (!set || rest(code) !== CHECK) return null;
  try {
    const fields: unknown = JSON.parse(set[1]!.replace(/'/g, '"'));
    return Array.isArray(fields) && fields.length && fields.every((x) => typeof x === "string" && FIELD_ID.test(x)) ? { fields, found: set[2] === "True" } : null;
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

interface Check { id: string; name: string; email: From; fields: string[]; found: boolean }

const named = (n: Raw | undefined) => JSON.stringify(str(n?.name) || "a step with no name");
const LOOKUP = "clay_action:pkg_clay/lookup-audiences-record";
const LIVE_LOOKUPS = new Set(packagesWith("lookup-in-audiences").map((p) => `clay_action:${p}/lookup-in-audiences`));

/** The one input of a tool step as the step and path it comes from, or null when it is anything but one plain reference. */
function mappedFrom(n: Raw, set: unknown): From | null {
  if (!isRecord(set) || set.type !== "reference" || set.sourceBindings !== undefined) return null;
  const name = /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(set.expression))?.[1];
  return name ? pinned(properties(n)[name]) : null;
}

/** Why a step is not a lookup of every people record with `email`, or null when it is. */
function lookupDoubt(n: Raw | undefined, email: From): string | null {
  const { nodeType, tools = [] } = n ? nodeFacts(n) : {};
  if (!n || nodeType !== "tool" || tools.length !== 1) return "what it judges isn't one lookup in Audiences";
  if (LIVE_LOOKUPS.has(tools[0]!)) return `${named(n)} is Clay's own lookup, and nothing Greenware has recorded shows that it returns every record`;
  if (tools[0] !== LOOKUP) return "what it judges isn't one lookup in Audiences";
  if (n.listMode === true) return `${named(n)} runs once for each item`;
  const config = (list(n.tools)[0] as Raw).inputMappingConfig;
  const { entity_type: entity, email: by, ...others } = isRecord(config) ? config : {};
  if (!isRecord(entity) || entity.type !== "static" || entity.value !== "people") return `${named(n)} doesn't look people up`;
  const from = mappedFrom(n, by);
  if (!from || !same(from, email)) return `${named(n)} doesn't look up the email that is checked`;
  return Object.keys(others).length ? `${named(n)} is given more than the email, so it can leave records out` : null;
}

export interface RecordsCheck {
  /** Nobody gets to a step that can reach them unless every record with their email was looked up and none has opted out. */
  checked: boolean;
  /** The opt-out fields it reads, by id. */
  fields: string[];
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
 * Whether a run takes each connection of a draft, when `is` says what a conditional's rule comes to: true, false, or
 * null when it can't be told. Null when a connection can't be read.
 */
function routesWhen(graph: unknown, nodes: readonly Raw[], is: (gate: Raw, condition: unknown) => boolean | null): { from: string; to: string; taken: boolean | null }[] | null {
  return draftRoutes(graph)?.map((e) => {
    const gate = nodes.find((n) => idOf(n) === e.from);
    const rules = gate?.nodeType === "conditional" && gate.conditionalMode === "rules" && isRecord(gate.rulesConditionalConfig) ? list(gate.rulesConditionalConfig.rules).filter(isRecord) : [];
    // The default route runs only when no rule is true.
    const answers = e.isDefault ? rules.map((r) => is(gate!, r.condition)) : [];
    if (e.isDefault) return { from: e.from, to: e.to, taken: answers.includes(true) ? false : answers.length && answers.every((x) => x === false) ? true : null };
    const own = e.rule === undefined ? [] : rules.filter((r) => r.id === e.rule);
    return { from: e.from, to: e.to, taken: own.length === 1 ? is(gate!, own[0]!.condition) : null };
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
    if (doubt) doubts.push(`${named(n)}: ${doubt}`);
    return doubt ? [] : [{ id: idOf(n), name: named(n), email: email!, ...settings }];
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
    for (const at of seen) for (const r of routes) if (r.from === at && r.taken !== false) seen.add(r.to);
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
  return { checked: true, fields: [...new Set(holding.flatMap((c) => c.fields))] };
}

/** What Build signs into snapshot.json about opt-outs, from the draft it just read. `read` asks Clay. */
export function builtOptOuts(f: Factory, play: PlayRef, draft: { graph: unknown; rawTriggers: unknown }, edits: readonly GoLiveEdit[], read: (args: string[]) => { exitCode: number; json?: unknown }): Pick<SnapshotRecord, "optOutRecords" | "unusedSuppressions"> {
  const dir = playDir(f, play);
  let check = builtRecordsCheck(draft.graph, edits);
  if (check.checked) {
    // A wrong id is blank on every record, and would clear everybody.
    const r = read(["audiences", "fields", "list", "--entity-type", "people"]);
    const known = new Map(list((r.json as { data?: unknown } | undefined)?.data).filter(isRecord).map((x) => [x.id, x.dataType]));
    const wrong = check.fields.filter((x) => known.get(x) !== "boolean");
    if (r.exitCode !== 0) check = no("Clay didn't show the fields on people, so nobody can say that the check reads an opt-out");
    else if (wrong.length) check = no(`the check reads ${wrong.join(", ")}, which ${wrong.length === 1 ? "isn't a yes-or-no field" : "aren't yes-or-no fields"} on people`);
  }
  const planText = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const setup = loadSetup(f, play);
  const others = (loadPrereqs(dir)?.audiences ?? []).filter((a) => a.role !== "suppression");
  const unused = unusedSuppressions(planText, setup?.audiences ?? {}, JSON.stringify([draft.graph, draft.rawTriggers, others]), "id");
  return { optOutRecords: check, ...(unused.length ? { unusedSuppressions: unused } : {}) };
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

const HALF = "Opt-outs: at most the person's own record is checked, so someone who opted out on another record with the same email can still be contacted";

/** The one line both gates show for a play that may draft, send or enroll; null for one that surely doesn't. */
export function recordsLine(f: Factory, play: PlayState, gate: "A" | "B"): { text: string; warn: boolean } | null {
  const plan = join(playDir(f, play), "plan.md");
  if (gate === "A") {
    if (!existsSync(plan) || !planReaches(readFileSync(plan, "utf8"))) return null;
    return { warn: true, text: `${HALF}. A plan can't show more than that: Gate B reads the built steps.` };
  }
  const snap = snapshotOf(f, play);
  if (!draftReaches(snap)) return null;
  const check = snap?.optOutRecords;
  if (check?.checked) return { warn: false, text: `Opt-outs: every record with the same email is checked (${check.fields.join(", ")}). Someone who opted out on any of them is skipped, and so is anyone the lookup fails for.` };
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
