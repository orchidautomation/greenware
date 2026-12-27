import { type DraftFacts, draftRoutes, fixedField, isKnown, leavesClay, stepWrites } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { nodeReach, outsideSteps } from "./golive.ts";
import { type BuiltNode, builtNodes, SETTINGS_NODE } from "./open-settings.ts";
import { nodeKind, type PlanGraphNode, planGraph } from "./plan-graph.ts";
import { type PlayRef, playDir } from "./play.ts";
import { isWho, WHO_NODE } from "./reps.ts";
import type { DraftSend } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * Who gets what a workflow sends or writes outside Clay (ORCHID-772). The plan says it for each step, in the column
 * "Who gets it" of its `## Graph` table. Build checks what can be checked: a `rep` step goes straight to what WHO_NODE
 * says, whose code Greenware wrote, and a `fixed` one to the value the plan names. The gates show the rest with what
 * each step really uses, and say what Greenware didn't check. Nothing is guessed from the name of a field.
 */

type Raw = Record<string, unknown>;
type Route = NonNullable<ReturnType<typeof draftRoutes>>[number];
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------
// The plan

export const GETS_HEADER = "| Node | Type | Goes to | Who gets it |";
const FORMS = "`rep`, `the prospect`, `a system: <name>`, `fixed: <channel or person>`, or `nobody` when it only reads or saves in Clay";
const BY_DEFAULT = /\bowner: (whoever connected [\w .-]*\w)/i;

export interface Gets {
  kind: "rep" | "prospect" | "system" | "fixed" | "nobody";
  /** As the gates show it. */
  says: string;
  /** The plan accepts that a record goes to whoever connected the CRM. */
  byDefault: boolean;
}

/** What a "Who gets it" cell says, or null when it is none of FORMS. */
export function readGets(cell: string): Gets | null {
  const says = cell.replaceAll("`", "").replace(/\s+/g, " ").trim();
  const owner = BY_DEFAULT.exec(says);
  const who = says.replace(BY_DEFAULT, "").replace(/[\s;,]+$/, "").trim();
  const kind = /^(?:the |a )?rep$/i.test(who) ? "rep" : /^(?:the )?prospect$/i.test(who) ? "prospect" : /^(?:a )?system: *\S/i.test(who) || (owner && !who) ? "system" : /^fixed: *\S/i.test(who) ? "fixed" : /^nobody$/i.test(who) ? "nobody" : null;
  return kind && { kind, says, byDefault: !!owner };
}

/** A planned step that may act outside Clay. The plan has no settings to judge it by, so each one says who gets it. */
const mayAct = (n: PlanGraphNode): boolean => /^(?:tool|agent|subworkflow|waterfall|other:.*)$/.test(nodeKind(n.type) ?? "") && !isWho(n.name);
/** These always reach somebody. */
const REACHES = /rep task|message/i;

/** What the plan says of each step, by name; null for a plan written before it had to say. */
export function planned(dir: string): Map<string, Gets | null> | null {
  const nodes = planGraph(dir)?.graph.nodes ?? [];
  return nodes.some((n) => n.gets !== undefined) ? new Map(nodes.map((n) => [norm(n.name), readGets(n.gets ?? "")])) : null;
}

/** What a new plan must get right about who gets what. Run when Plan finishes, never on a plan already approved. */
export function planSendErrors(dir: string): string[] {
  const graph = planGraph(dir)?.graph;
  if (!graph) return [];
  const says = (n: PlanGraphNode) => readGets(n.gets ?? "");
  const row = (n: PlanGraphNode) => `| ${n.name} | ${n.type} | ${graph.edges.filter((e) => e.from === n.name).map((e) => e.to).join(", ") || "—"} | <who gets it> |`;
  const missing = graph.nodes.filter((n) => mayAct(n) && !says(n));
  const errors = missing.length ? [`plan.md "## Graph" doesn't say who gets what ${missing.length === 1 ? "this step sends or writes" : "these steps send or write"} outside Clay. The table's header is \`${GETS_HEADER}\`. Write in the last cell ${FORMS}:\n${missing.map(row).join("\n")}`] : [];
  for (const n of graph.nodes) {
    const kind = says(n)?.kind;
    if (kind === "nobody" && REACHES.test(n.type ?? "")) errors.push(`plan.md "## Graph": "${n.name}" is a ${n.type}, which always reaches somebody. Say who`);
    if (kind === "rep" && !mayAct(n)) errors.push(`plan.md "## Graph": "${n.name}" is a ${n.type} step, which sends nothing. Write \`rep\` on the step that sends`);
    if (kind === "rep" && /rep task/i.test(n.type ?? "")) errors.push(`plan.md "## Graph": ${REP_TASK(n.name)}`);
  }
  return errors;
}
const REP_TASK = (name: string) => `"${name}" is a Clay rep task, which goes to a Clay user, whom the client's rep list doesn't hold. Hand it to the rep in Slack or the CRM, or name one Clay user: \`fixed: <person>\``;

/** The planned steps a rep gets something from. */
export const repSteps = (dir: string): string[] => (planGraph(dir)?.graph.nodes ?? []).filter((n) => readGets(n.gets ?? "")?.kind === "rep").map((n) => n.name);

// ---------------------------------------------------------------------------------------------------------------------
// The draft

/**
 * The one field that says who gets it, for the actions Clay's own definitions were recorded for, and which of the two
 * values of WHO_NODE it takes; null when neither fits.
 */
function recipientOf(action: string): { field: string; takes: "send_to" | "send_to_email" | null } | undefined {
  if (action === "slack-send-message-to-dm") return { field: "recipient", takes: "send_to_email" };
  if (action === "send-message-to-channel-botname") return { field: "targetSlackChannel", takes: null };
  if (action === "outreach-create-task") return { field: "owner_id", takes: null };
  if (/^(?:create|update|upsert)-object$/.test(action)) return { field: "object_fields|OwnerId", takes: "send_to" };
  return /^hubspot-(?:create|update|upsert)-object$/.test(action) ? { field: "fields|hubspot_owner_id", takes: "send_to" } : undefined;
}
const MAKES = /^(?:create|upsert)-object$/;
const NO_OWNER = "no owner, so it goes to whoever connected Salesforce";
const CANT_SEE = "Greenware can't see who it writes to";

interface Pin { from: string; path: string }
interface Field { key: string; value: unknown; /** Every output it is made of. */ pins: Pin[]; /** The one it takes as it is. */ straight: Pin | null }
interface Call { action: string; fn: string | null; fields: Field[] }

export interface SendsOf {
  graph: unknown;
  facts: DraftFacts;
  /** What the plan says of each step (`planned`), or null when it doesn't. */
  says: ReadonlyMap<string, Gets | null> | null;
  /** Settings a person fills in, by name. */
  settings?: readonly string[];
  /** Whether a fixed value is somebody on the client's rep list. */
  onList?: (value: string) => boolean;
}

/** Every step of a draft that may act outside Clay, with who gets it and what it uses, and what is wrong with it. */
export function draftSends(d: SendsOf): { sends: DraftSend[]; errors: string[] } {
  const nodes = builtNodes(d.graph);
  const who = new Set(nodes.filter((n) => isWho(n.name)).map((n) => n.id));
  const sends: DraftSend[] = [];
  const errors: string[] = [];
  for (const n of nodes) {
    if (who.has(n.id) || nodeKind(n.type) === "trigger") continue;
    const does = stepWrites(d.graph, n.id, false, d.facts);
    const out = does?.filter(leavesClay);
    const gets = d.says?.get(norm(n.name));
    const wrong = (what: string) => void errors.push(`"${n.name}" ${what}`);
    if (out && !out.length) {
      if (gets?.kind === "rep") wrong("sends nothing outside Clay, and the plan says a rep gets it");
      continue;
    }
    if (d.says) {
      const sure = out?.find(isKnown);
      const again = "Take the step out, or have the plan say who gets it: its approval has to be reopened (gw reopen <client>/<play> --gate A)";
      if (!gets) wrong(`acts outside Clay (it ${out?.[0]?.why ?? "can't be read"}), and the plan's "Who gets it" column doesn't say who gets it. ${again}`);
      else if (gets.kind === "nobody" && sure) wrong(`${sure.why}, and the plan says nobody gets anything from it. ${again}`);
      else errors.push(...stepErrors(d, nodes, who, n, gets).map((x) => `"${n.name}" ${x}`));
    }
    sends.push({ step: n.name, says: gets?.says ?? null, ...usesOf(d, nodes, who, n) });
  }
  return { sends, errors };
}

/** The steps that act outside Clay and take a WHO_NODE step's answer as it is, each with the steps it takes it from, by id. */
export function handsOver(graph: unknown): { id: string; from: string[] }[] {
  const nodes = builtNodes(graph);
  const who = new Set(nodes.filter((n) => isWho(n.name)).map((n) => n.id));
  const outside = new Set(outsideSteps(nodes.map((n) => n.raw), []).map((x) => x.id));
  return nodes.filter((n) => outside.has(n.id)).flatMap((n) => {
    const from = callsOf(n).calls.flatMap((c) => c.fields.flatMap((x) => (x.straight && who.has(x.straight.from) && ANSWER.test(x.straight.path) ? [x.straight.from] : [])));
    return from.length ? [{ id: n.id, from }] : [];
  });
}
const ANSWER = /^\$\.send_to(?:_email)?$/;

function stepErrors(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode, gets: Gets): string[] {
  const errors: string[] = [];
  const { calls } = callsOf(n);
  const rep = gets.kind === "rep";
  if (rep && isRecord(n.raw.repTask)) return [REP_TASK(n.name).replace(/^"[^"]*" /, "")];
  for (const c of calls) {
    const to = recipientOf(c.action);
    const field = to && c.fields.find((x) => x.key === to.field && fixedField(d.graph, n.raw, x.key) !== "");
    if (to && !field && (MAKES.test(c.action) || (rep && /-create-object$/.test(c.action))) && !gets.byDefault) {
      errors.push(`makes a record with no owner, so ${MAKES.test(c.action) ? "it goes to whoever connected Salesforce" : "it belongs to nobody"}. Bind ${to.field}${rep ? ` to $.send_to of "${WHO_NODE}"` : MAKES.test(c.action) ? ', or have the plan say "owner: whoever connected Salesforce" for it' : ""}`);
      continue;
    }
    if (gets.kind === "fixed" && field) {
      const value = fixedField(d.graph, n.raw, field.key);
      const setting = field.straight && nodes.find((x) => x.id === field.straight!.from)?.name === SETTINGS_NODE ? field.straight.path.replace(/^\$\./, "") : null;
      const names = (x: string) => gets.says.split(/[\s,;()]+/).some((w) => w.toLowerCase() === x.toLowerCase()) || norm(gets.says.replace(/^fixed:/i, "")) === norm(x);
      if (setting ? !d.settings?.includes(setting) : value === undefined || !names(String(value))) errors.push(`sends to ${valueOf(d, nodes, who, n, field).text}, and the plan says ${gets.says}`);
      else if (!setting && d.onList?.(String(value))) errors.push(`always sends to ${String(value)}, who is on the client's rep list and may leave. The plan has to say \`rep\``);
    }
    if (!rep) continue;
    if (c.action === "outreach-create-task") {
      errors.push("needs Outreach's own number for the user in owner_id, which the client's rep list doesn't hold. Hand it to the rep in Slack or the CRM, or have the plan name one Outreach user: `fixed: <number>`");
      continue;
    }
    const answers = c.fields.filter((x) => x.straight && who.has(x.straight.from) && ANSWER.test(x.straight.path));
    const wants = to?.takes ?? null;
    const pin = `$.${wants ?? "send_to or $.send_to_email"} of "${WHO_NODE}", with nothing in between`;
    if (field && !answers.includes(field)) errors.push(`takes ${field.key} from ${valueOf(d, nodes, who, n, field).text}. Pin ${field.key} to ${pin}`);
    else if (!answers.length) errors.push(`doesn't take who gets it from "${WHO_NODE}". Pin the field that says who gets it to ${pin}`);
    else if (field && wants && !field.straight!.path.endsWith(wants)) errors.push(`gives ${field.key} the wrong one of the two: pin it to $.${wants}`);
    else if (!answers.some((x) => onlyWithSomeone(d.graph, nodes, n.id, x.straight!.from))) errors.push(`can run with nobody in ${(field ?? answers[0]!).key}, and nobody knows what the tool does then: a CRM gives the work to whoever connected it. Let its only way in be a conditional on "${WHO_NODE}" whose rule is: send_to NotEqual ""`);
    const inside = c.fn ? insideErrors(d, c) : [];
    if (inside.length) errors.push(`calls the function ${c.fn}, which gets this wrong: ${inside[0]}`);
  }
  return errors;
}

/** What a called workflow function gets wrong for a rep: whoever its own steps write to has to be the send_to it was given. Nothing when its steps can't be read, which the gates say. */
function insideErrors(d: SendsOf, c: Call): string[] {
  const nodes = stepsInside(d, c.fn!);
  if (!nodes) return [];
  const given = (x: Field) => !!x.straight && ANSWER.test(x.straight.path) && !nodes.some((n) => n.id === x.straight!.from && nodeKind(n.type) !== "trigger");
  const sending = nodes.flatMap((n) => callsOf(n).calls.map((call) => ({ n, call, to: recipientOf(call.action) })));
  const wrong = sending.flatMap(({ n, call, to }) => { const x = to?.takes && call.fields.find((y) => y.key === to.field); return x && !given(x) ? [`"${n.name}" takes ${x.key} from ${valueOf({ ...d, graph: { nodes: nodes.map((y) => y.raw) } }, nodes, new Set(), n, x).text}, not from the function's own input send_to or send_to_email`] : []; });
  return wrong.length || sending.some(({ call }) => call.fields.some(given)) ? wrong : ["no step in it takes the function's input send_to or send_to_email"];
}
const stepsInside = (d: SendsOf, fn: string): BuiltNode[] | null => {
  const nodes = fn.startsWith("wf_") ? builtNodes(d.facts.read(["workflows", "graph", "get", fn, "--mode", "full"])) : [];
  return nodes.length ? nodes : null;
};

/** What a step uses for who gets it, in words, and whether the record's owner is among it. */
function usesOf(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode): Pick<DraftSend, "uses" | "owner"> {
  const { calls, seen } = callsOf(n);
  const uses: string[] = [];
  let owner = false;
  for (const c of calls) {
    const to = recipientOf(c.action);
    const values = c.fields.map((x) => ({ x, ...valueOf(d, nodes, who, n, x) }));
    const own = values.filter(({ x, owner: o }) => o || x.key === to?.field);
    if (to && MAKES.test(c.action) && !values.some(({ x }) => x.key === to.field)) uses.push(NO_OWNER);
    const shown = own.length ? own : values.filter(({ x }) => x.pins.length);
    uses.push(...shown.slice(0, 4).map(({ x, text }) => `\`${x.key.split("|").at(-1)}\` = ${text}`), ...(shown.length > 4 ? [`and ${shown.length - 4} more`] : []));
    owner ||= values.some((x) => x.owner);
    if (c.fn && !stepsInside(d, c.fn)) uses.push(CANT_SEE);
  }
  const task = n.raw.repTask;
  if (isRecord(task)) uses.push(isRecord(task.assignee) && typeof task.assignee.userId === "string" ? `the Clay user ${task.assignee.userId}` : "a Clay user who changes from row to row");
  else if (!seen) uses.push(CANT_SEE);
  return { uses: [...new Set(uses)], ...(owner ? { owner: true as const } : {}) };
}

/** A field's value in words, and whether the record's owner is in it: it takes what also feeds WHO_NODE's owner_id, or a path under an owner. */
function valueOf(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode, x: Field): { text: string; owner: boolean } {
  const owners = nodes.filter((y) => who.has(y.id)).flatMap((y) => { const at = pinOf(propsOf(y).owner_id); return at ? [at] : []; });
  const isOwner = (p: Pin) => !who.has(p.from) && (owners.some((o) => o.from === p.from && (o.path === p.path || o.path.startsWith(p.path === "$" ? "$" : `${p.path}.`))) || p.path.split(/[.[\]]+/).some((part) => /^owner/i.test(part)));
  const say = (p: Pin) => {
    if (!p.from) return `\`${p.path}\``;
    const at = `\`${p.path}\` of "${nodes.find((y) => y.id === p.from)?.name ?? "the trigger"}"`;
    return who.has(p.from) && ANSWER.test(p.path) ? `\`${p.path.slice(2)}\`` : isOwner(p) ? `the record's owner (${at})` : p.path === "$" ? `the whole output of "${nodes.find((y) => y.id === p.from)?.name ?? "the trigger"}"` : at;
  };
  const owner = x.pins.some(isOwner);
  if (x.straight) return { text: say(x.straight), owner };
  if (x.pins.length) return { text: `a text with ${x.pins.map(say).join(" and ")}`, owner };
  const fixed = fixedField(d.graph, n.raw, x.key);
  return { text: fixed === undefined || fixed === "" ? "a value Greenware can't read" : String(fixed).slice(0, 80), owner };
}

const propsOf = (n: BuiltNode): Raw => (isRecord(n.raw.inputSchema) && isRecord(n.raw.inputSchema.properties) ? n.raw.inputSchema.properties : {});
const pinOf = (v: unknown): Pin | null => (isRecord(v) && typeof v.sourceNodeId === "string" ? { from: v.sourceNodeId, path: String(v.sourcePath ?? "$") } : null);

/** What a step calls, with the fields of each call. `seen` is false when who it writes to isn't in them: an agent chooses by itself. */
function callsOf(n: BuiltNode): { calls: Call[]; seen: boolean } {
  const props = propsOf(n);
  const own = Object.entries(props).map(([key, value]): Field => { const at = pinOf(value); return { key, value, pins: at ? [at] : [], straight: at }; });
  const mapped = (config: Raw) => Object.entries(config).map(([key, value]): Field => {
    const bound = isRecord(value) && isRecord(value.sourceBindings) ? value.sourceBindings : {};
    const at = (name: string) => pinOf(bound[name] ?? props[name]) ?? { from: "", path: `{{${name}}}` };
    const only = isRecord(value) && value.type === "reference" ? /^\s*\{\{\s*([A-Za-z_]\w*)\s*\}\}\s*$/.exec(String(value.expression ?? ""))?.[1] : undefined;
    const pins = only ? [at(only)] : isRecord(value) && value.type === "static" ? [] : [...JSON.stringify(value ?? null).matchAll(/\{\{\s*([A-Za-z_]\w*)/g)].map((m) => at(m[1]!));
    return { key, value, pins, straight: only ? pins[0]! : null };
  });
  const call = (action: string, config: unknown): Call => ({ action, fn: /(?:^|:)((?:t|wf)_[A-Za-z0-9_-]+)$/.exec(action)?.[1] ?? null, fields: isRecord(config) ? mapped(config) : own });
  const tools = (Array.isArray(n.raw.tools) ? n.raw.tools : []).filter(isRecord);
  const sub = n.raw.subworkflowId ?? (isRecord(n.raw.nodeConfig) ? n.raw.nodeConfig.subworkflowId : undefined);
  // An agent decides by itself what it gives its tools.
  const agent = nodeKind(n.type) === "agent";
  const calls = agent ? [] : [...tools.map((x) => call(String(x.actionKey ?? x.tableId ?? ""), x.inputMappingConfig)), ...(typeof sub === "string" ? [call(sub, null)] : [])];
  return { calls: calls.length ? calls : [{ action: "", fn: null, fields: own }], seen: calls.length > 0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Never with nobody

/** Whether every way to a step passes this WHO_NODE step, and then a conditional's route that runs only when its send_to isn't empty. */
function onlyWithSomeone(graph: unknown, nodes: readonly BuiltNode[], step: string, from: string): boolean {
  const routes = draftRoutes(graph);
  if (!routes) return false;
  const ids = new Set(nodes.map((n) => n.id));
  const starts = [...ids].filter((id) => !routes.some((e) => e.to === id && e.from !== id && ids.has(e.from)));
  /** Whether a run can get there without one of the routes `through` picks. */
  const around = (id: string, through: (e: Route) => boolean): boolean => {
    const met = new Set(starts.length ? starts : ids);
    for (const at of met) for (const e of routes) if (e.from === at && !through(e)) met.add(e.to);
    return met.has(id);
  };
  const opens = (e: Route): boolean => {
    const gate = nodes.find((n) => n.id === e.from);
    return !!gate && nodeKind(gate.type) === "conditional" && opensForSomeone(gate, e, from) && !around(gate.id, (x) => x.from === from);
  };
  return !around(step, opens);
}

function opensForSomeone(gate: BuiltNode, e: { rule?: string; isDefault: boolean }, who: string): boolean {
  const props = isRecord(gate.raw.inputSchema) && isRecord(gate.raw.inputSchema.properties) ? gate.raw.inputSchema.properties : {};
  const reads = (input: unknown) => { const at = pinOf(props[String(input)]); return at?.from === who && /^\$\.send_to(?:_email)?$/.test(at.path); };
  /** Whether a condition can't be true unless one of these comparisons is. */
  const needs = (c: unknown, is: (x: Raw) => boolean, all = "And", any = "Or"): boolean => {
    if (!isRecord(c)) return false;
    if (!Array.isArray(c.items)) return Array.isArray(c.dataPath) && c.dataPath.length === 1 && reads(c.dataPath[0]) && is(c);
    return c.combinationMode === all ? c.items.some((x) => needs(x, is, all, any)) : c.combinationMode === any && c.items.length > 0 && c.items.every((x) => needs(x, is, all, any));
  };
  if (typeof gate.raw.code === "string") {
    const m = /^(?:\s*#[^\n]*\n)*\s*def handler\(context\):\s+if context\.get_input\("(\w+)"\)(?: and context\.get_input\("run_mode"\) == "live")?:\s+context\.transition_to\("[^"\n]+", "([^"\n]+)"\)\s*$/.exec(gate.raw.code);
    return !!m && reads(m[1]) && !e.isDefault && e.rule === m[2];
  }
  const rules = isRecord(gate.raw.rulesConditionalConfig) && Array.isArray(gate.raw.rulesConditionalConfig.rules) ? gate.raw.rulesConditionalConfig.rules.filter(isRecord) : [];
  // The default route runs only when no rule is true, so one that is true for every empty send_to keeps those off it.
  if (e.isDefault) return rules.some((r) => needs(r.condition, (x) => x.operator === "Empty" || (x.operator === "Equal" && x.value === ""), "Or", "And"));
  const rule = rules.filter((r) => r.id === e.rule);
  return rule.length === 1 && needs(rule[0]!.condition, (x) => x.operator === "NotEmpty" || (x.operator === "NotEqual" && x.value === ""));
}

// ---------------------------------------------------------------------------------------------------------------------
// What the gates show

export interface SendLine { text: string; tone?: "warn" | "heading" }

const NOT_SAID = "The plan doesn't say who gets it, and Greenware didn't check it.";

/** Each step that acts outside Clay once the play is live, with who gets it: as planned at Gate A, and as built at Gate B. */
export function sendLines(f: Factory, play: PlayRef, gate: "A" | "B"): SendLine[] {
  const dir = playDir(f, play);
  const lines = gate === "A" ? plannedLines(dir) : builtLines(snapshotOf(f, play));
  return lines.length ? [{ text: "Once live, this acts outside Clay:", tone: "heading" }, ...lines.map((x) => ({ ...x, text: `  ${x.text}` }))] : [];
}

function plannedLines(dir: string): SendLine[] {
  const says = planned(dir);
  const may = (planGraph(dir)?.graph.nodes ?? []).filter(mayAct);
  if (!says) return may.map((n) => ({ text: `${n.name} → may send or write. ${NOT_SAID}`, tone: "warn" }));
  return may.flatMap((n): SendLine[] => {
    const gets = says.get(norm(n.name));
    if (!gets) return [{ text: `${n.name} → may send or write. ${NOT_SAID}`, tone: "warn" }];
    return gets.kind === "nobody" ? [] : [{ text: `${n.name} → ${gets.says}${gets.kind === "rep" ? ", as the client's rep list says, or nobody" : ""}`, ...(gets.byDefault ? { tone: "warn" as const } : {}) }];
  });
}

function builtLines(snap: ReturnType<typeof snapshotOf>): SendLine[] {
  if (!snap) return [];
  // Built by a gw that didn't record it: the steps are known, and what they use isn't.
  if (!snap.sends) return Object.entries(snap.draftNodes ?? {}).filter(([id, n]) => id !== "(edges)" && n.nodeType !== "trigger" && !nodeReach(n.nodeType ?? "", n.tools).inside).map(([, n]) => ({ text: `${n.name} → may send or write. ${NOT_SAID} It was built by an earlier gw, so what it uses isn't recorded.`, tone: "warn" }));
  const silent = snap.sends.filter((x) => x.says && readGets(x.says)?.kind === "nobody");
  return [
    ...snap.sends.filter((x) => !silent.includes(x)).map((x): SendLine => {
      const why = !x.says ? ` ${NOT_SAID}` : x.owner ? " Not checked against your rep list." : "";
      const uses = readGets(x.says ?? "")?.byDefault ? x.uses.filter((u) => u !== NO_OWNER) : x.uses;
      return { text: `${x.step} → ${[x.says, ...uses].filter(Boolean).join(", ")}.${why}`, ...(why || x.uses.includes(CANT_SEE) || x.uses.includes(NO_OWNER) ? { tone: "warn" as const } : {}) };
    }),
    ...(silent.length ? [{ text: `${silent.map((x) => x.step).join(", ")} → nobody, says the plan. Greenware can't tell whether ${silent.length === 1 ? "it only reads" : "they only read"}.`, tone: "warn" as const }] : []),
  ];
}
