import { allOf, type DraftFacts, draftRoutes, fixedField, isKnown, isTemplate, leavesClay, stepWrites, type WriteStep } from "./draft-reach.ts";
import { namesSend } from "../clay/action-reach.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import { type BuiltNode, builtNodes, SETTINGS_NODE } from "./open-settings.ts";
import { type GraphEdge, nodeKind, type PlanGraphNode, planGraph } from "./plan-graph.ts";
import { type PlayRef, playDir } from "./play.ts";
import { isWho, loadReps, ownerKey, WHO_NODE } from "./reps.ts";
import type { DraftSend } from "./schemas.ts";
import { oneLine, quoteArg } from "./reasons.ts";
import { holdsSecret } from "./secrets.ts";
import { shownSnapshot } from "./snapshot.ts";

/**
 * Who gets what a workflow sends or writes outside Clay (ORCHID-772). The plan says it for each step, in the column
 * "Who gets it" of its `## Graph` table. Build checks what can be checked: a `rep` step goes straight to what WHO_NODE
 * says, whose code Greenware wrote, and a `fixed` one to the value the plan names. The gates show the rest with what
 * each step really uses, and say what Greenware didn't check. Which field says who gets it is known for a few tools
 * (RECIPIENTS); for any other the plan names it (`rep, in to`), and nothing is guessed from the name of a field.
 */

type Raw = Record<string, unknown>;
type Route = NonNullable<ReturnType<typeof draftRoutes>>[number];
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------
// The plan

export const GETS_HEADER = "| Node | Type | Goes to | Who gets it |";
const FORMS = "`rep`, `the prospect`, `a system: <name>`, `fixed: <channel or person>`, `a Clay user` for a rep task, or `nobody` when it only reads or saves in Clay. For a tool that isn't Slack, Salesforce, HubSpot, Outreach or Smartlead, add the field that holds it: `rep, in to`";
const BY_DEFAULT = /\bowner: (whoever connected [\w .-]*\w)/i;

export interface Gets {
  kind: "rep" | "prospect" | "system" | "fixed" | "user" | "nobody";
  /** As the gates show it, without the field. */
  says: string;
  /** The step's own field that holds who gets it, when the plan names it. */
  field?: string;
  /** The plan accepts that a record goes to whoever connected the CRM. */
  byDefault: boolean;
}

const IN_FIELD = /[,;]\s*in\s+(?:the\s+field\s+)?([A-Za-z_][\w.$-]*)$/i;

/** What a "Who gets it" cell says, or null when it is none of FORMS. */
export function readGets(cell: string): Gets | null {
  const all = cell.replaceAll("`", "").replace(/\s+/g, " ").trim();
  const field = IN_FIELD.exec(all)?.[1];
  const says = all.replace(IN_FIELD, "").trim();
  const owner = BY_DEFAULT.exec(says);
  const who = says.replace(BY_DEFAULT, "").replace(/[\s;,]+$/, "").trim();
  const kind = /^(?:the |a )?rep$/i.test(who) ? "rep" : /^(?:the )?prospect$/i.test(who) ? "prospect" : /^(?:a )?system: *\S/i.test(who) || (owner && !who) ? "system" : /^fixed: *\S/i.test(who) ? "fixed" : /^(?:a )?clay user$/i.test(who) ? "user" : /^nobody$/i.test(who) ? "nobody" : null;
  if (!kind || (field && (kind === "nobody" || kind === "user"))) return null;
  return { kind, says, ...(field ? { field } : {}), byDefault: !!owner };
}

/** The types that can't send, by every word they may be written with. Any other word clears nothing. */
const CANT_SEND = /^(?:(?:rules?|agentic|python|node|step|conditional|condition|code|merge|join|reduce|collect|delay|wait)(?: |$))+$/;

/**
 * A planned step that must say who gets it, because it may act outside Clay. The plan has no settings to judge it by. A
 * row typed "webhook" or "schedule" is a trigger only when nothing leads to it. A loop, a map or a fork does whatever is
 * in it, so its type says nothing.
 */
const mayAct = (n: PlanGraphNode, edges: readonly GraphEdge[]): boolean => {
  if (isWho(n.name)) return false;
  if (nodeKind(n.type) === "trigger") return edges.some((e) => norm(e.to) === norm(n.name));
  return !CANT_SEND.test((n.type ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());
};
/** These always reach somebody. */
const REACHES = /rep task|message/i;
const isTask = (type: string | null | undefined, says: string | null | undefined): boolean => /\brep tasks?\b/i.test(`${type ?? ""} ${says ?? ""}`) || readGets(says ?? "")?.kind === "user";

/** What the plan says of each step, by name; null for a plan written before it had to say. */
export function planned(dir: string): Map<string, Gets | null> | null {
  const nodes = planGraph(dir)?.graph.nodes ?? [];
  return nodes.some((n) => n.gets !== undefined) ? new Map(nodes.map((n) => [norm(n.name), readGets(n.gets ?? "")])) : null;
}

/** Words that say a step sends. "Ready to send?" and "save to the send queue" don't, and Clay's own Audiences is no send. */
const SENDS = /(?<!\bto (?:the )?)\bsend(?:s|ing)?\b(?!\?| to (?:clay )?audiences)|\bnotif(?:y|ies)\b|\benroll?s?\b|\bposts? (?:\S+ ){0,3}(?:to|in)\b|\be-?mails? (?:the|each|every|them)\b|\bdms?\b/i;
const WRITES = /\b(?:create|update|upsert|write|add|push|sync|assign|log)s?\b/i;
const CRM = /\b(?:hubspot|salesforce|outreach|smartlead|crm)\b/i;
/** Words that say code calls the web. */
const WEB = /\b(?:https?|apis?|fetch(?:es)?|curl|webhooks?|endpoints?)\b/i;

/**
 * What a row's own words say of it, whatever its cell says. `sends`: it names an action, a method or a type that sends
 * or writes outside Clay. `may`: only the step's name talks of sending. Words add doubt, and never take any away. A
 * function known only by its id says nothing here: Build reads it in Clay.
 */
function tells(n: PlanGraphNode, edges: readonly GraphEdge[]): "sends" | "may" | null {
  const type = n.type ?? "";
  if (isWho(n.name)) return null;
  if (REACHES.test(type) || SENDS.test(type) || (WRITES.test(type) && CRM.test(type)) || namesSend(type) || namesSend(n.name)) return "sends";
  if (/webhook/i.test(type) && mayAct(n, edges)) return "sends";
  return SENDS.test(n.name) && (mayAct(n, edges) || nodeKind(type) === "code") ? "may" : null;
}

/** What a plan declares of one of its steps (ORCHID-772). */
export interface DeclaredSend {
  step: string;
  /**
   * - `recipient`, `system`: the plan says who or what gets something from it.
   * - `nobody`: the plan says that nobody does, for the step and, when the step is a loop, a map or a fork, for every
   *   step after it: the table doesn't say where such a step ends.
   * - `flow`: a trigger, a check or plain code. It only decides or computes, and the steps after it answer for themselves.
   * - `sends`: the plan says `nobody`, and the step names an action, a method or a type that sends. Plan refuses it.
   * - null: not declared, and the step may send.
   *
   * These are the plan's words, and nothing here was checked. When every step is `nobody` or `flow`, a gate may say
   * "The plan says nothing leaves Clay", and never that nothing does.
   */
  declares: "recipient" | "system" | "nobody" | "flow" | "sends" | null;
  /** Null only because of the steps it leads to: a loop, a map or a fork that sends nothing itself. Those steps answer for themselves. */
  holds?: true;
  /** The step's own cell as read: which recipient or system, and the field that holds it. Null when it says none of them. */
  gets: Gets | null;
}

/** Types whose rows stand for themselves alone. Any other may hold the steps it leads to. */
const ALONE = new Set(["trigger", "tool", "agent", "subworkflow", "waterfall", "code", "merge", "delay"]);

/** What the plan declares of each of its steps: who gets what it sends, a system it writes to, nobody, or nothing. `unknown` when the plan has no graph to read. */
export function declaredSends(dir: string): DeclaredSend[] | "unknown" {
  const graph = planGraph(dir)?.graph;
  if (!graph) return "unknown";
  const { nodes, edges } = graph;
  // Only the first of two rows with one name is read, so neither says anything of the step.
  const twice = new Set((graph.repeated ?? []).map(norm));
  const flows = (n: PlanGraphNode) => !twice.has(norm(n.name)) && !mayAct(n, edges) && !tells(n, edges) && !(nodeKind(n.type) === "code" && WEB.test(n.name));
  const quiet = (n: PlanGraphNode) => { const gets = readGets(n.gets ?? ""); return !twice.has(norm(n.name)) && (gets ? gets.kind === "nobody" && !tells(n, edges) : flows(n)); };
  const inside = (n: PlanGraphNode): boolean => {
    const names = new Set([norm(n.name)]);
    if (!ALONE.has(nodeKind(n.type) ?? "")) for (const name of names) for (const e of edges) if (norm(e.from) === name) names.add(norm(e.to));
    return nodes.every((x) => !names.has(norm(x.name)) || quiet(x));
  };
  const declares = (n: PlanGraphNode, gets: Gets | null): DeclaredSend["declares"] => {
    if (twice.has(norm(n.name))) return null;
    if (gets && gets.kind !== "nobody") return gets.kind === "system" ? "system" : "recipient";
    if (gets && tells(n, edges) === "sends") return "sends";
    return gets && inside(n) ? "nobody" : flows(n) ? "flow" : null;
  };
  // A step named only under "Goes to" is a node too, with nothing said of it.
  return nodes.map((n) => { const gets = twice.has(norm(n.name)) ? null : readGets(n.gets ?? ""); const says = declares(n, gets); return { step: n.name, declares: says, gets, ...(says === null && gets?.kind === "nobody" && quiet(n) ? { holds: true as const } : {}) }; });
}

/** What a new plan must get right about who gets what. Run when Plan finishes, never on a plan already approved. */
export function planSendErrors(dir: string): string[] {
  const graph = planGraph(dir)?.graph;
  if (!graph) return [];
  const says = (n: PlanGraphNode) => readGets(n.gets ?? "");
  const row = (n: PlanGraphNode) => `| ${n.name} | ${n.type ?? "<type>"} | ${graph.edges.filter((e) => e.from === n.name).map((e) => e.to).join(", ") || "—"} | <who gets it> |`;
  const missing = graph.nodes.filter((n) => mayAct(n, graph.edges) && !says(n));
  const errors = missing.length ? [`plan.md "## Graph" doesn't say who gets what ${missing.length === 1 ? "this step sends or writes" : "these steps send or write"} outside Clay. The table's header is \`${GETS_HEADER}\`. Write in the last cell ${FORMS}. Every step another step leads to needs a row; where nothing follows, "Goes to" is \`End\` or \`—\`:\n${missing.map(row).join("\n")}`] : [];
  for (const name of graph.repeated ?? []) errors.push(`plan.md "## Graph" has two rows for "${name}", and only the first is read. Give each step one row, with every step it leads to in "Goes to", or a name of its own`);
  for (const n of graph.nodes) {
    const kind = says(n)?.kind;
    if (kind === "nobody" && tells(n, graph.edges) === "sends") errors.push(`plan.md "## Graph": "${n.name}" (${n.type}) sends or writes outside Clay, and its row says \`nobody\`. Say who gets it, or name the step and its type for what it does`);
    else if (kind && kind !== "user" && kind !== "fixed" && isTask(n.type, null)) errors.push(`plan.md "## Graph": ${REP_TASK(n.name)}`);
    if (kind === "rep" && !mayAct(n, graph.edges)) errors.push(`plan.md "## Graph": "${n.name}" is a ${n.type} step, which sends nothing. Write \`rep\` on the step that sends`);
  }
  return errors;
}
const REP_TASK = (name: string) => `"${name}" is a Clay rep task, which goes to a Clay user, whom the client's rep list doesn't hold. Hand it to the rep in Slack or the CRM, or write \`a Clay user\`, or one of them: \`fixed: <person>\``;

/** The planned steps a rep gets something from. */
export const repSteps = (dir: string): string[] => (planGraph(dir)?.graph.nodes ?? []).filter((n) => readGets(n.gets ?? "")?.kind === "rep").map((n) => n.name);

// ---------------------------------------------------------------------------------------------------------------------
// The draft

/**
 * The one field that says who gets it, for the actions Clay's own definitions were recorded for, and which of the two
 * values of WHO_NODE it takes; null when neither fits. For any other action nobody knows which field it is.
 */
const RECIPIENTS: readonly { pkg: string; action: RegExp; field: string; takes: "send_to" | "send_to_email" | null }[] = [
  { pkg: "ad402586-6ea0-418c-8f42-3eae964728e9", action: /^slack-send-message-to-dm$/, field: "recipient", takes: "send_to_email" },
  { pkg: "ad402586-6ea0-418c-8f42-3eae964728e9", action: /^send-message-to-channel-botname$/, field: "targetSlackChannel", takes: null },
  { pkg: "a4b885be-3778-4a54-a812-27f770a6c203", action: /^outreach-create-task$/, field: "owner_id", takes: null },
  { pkg: "6e7ab2da-0d97-49ab-ba78-a6b2f3bf2029", action: /^add-lead-to-campaign$/, field: "email", takes: null },
  { pkg: "d0c0a70d-7c1e-40de-b214-9d8d82672770", action: /^(?:create|update|upsert)-object$/, field: "object_fields|OwnerId", takes: "send_to" },
  { pkg: "a2584689-b965-4a25-847d-17b7abcddca3", action: /^hubspot-(?:create|update)-object$/, field: "fields|hubspot_owner_id", takes: "send_to" },
];
/** A record a CRM keeps: it reaches a person only through its owner. */
const IS_RECORD = /-object$/;
const recipientOf = (c: Pick<Call, "action" | "pkg">) => RECIPIENTS.find((x) => x.action.test(c.action) && (!c.pkg || c.pkg === x.pkg));
const MAKES = /^(?:create|upsert)-object$/;
interface Pin { from: string; path: string; /** The name a text calls it by. */ as?: string }
interface Field { key: string; value: unknown; /** Every output it is made of. */ pins: Pin[]; /** The one it takes as it is. */ straight: Pin | null }
interface Call { action: string; pkg: string; fn: string | null; fields: Field[] }

export interface SendsOf {
  graph: unknown;
  facts: DraftFacts;
  /** What the plan says of each step (`planned`), or null when it doesn't. */
  says: ReadonlyMap<string, Gets | null> | null;
  /** The play, as commands name it. */
  ref?: string;
  /** Settings a person fills in, by name. */
  settings?: readonly string[];
  /** Whether a fixed value is somebody on the client's rep list. */
  onList?: (value: string) => boolean;
  /** The fields the plan reads a record's owner from, by their own names. */
  ownerFields?: readonly string[];
}

/** How an error says that a step the plan gives to nobody can reach somebody, and that Build may not be able to settle it. */
const NOBODY = "the plan says nobody gets anything from it, and it ";
const ONLY_PLAN = "only a new plan can settle that";
/** Why such a step can't stay: all that it could send with, or that Greenware can't read. Null when what it holds only reads, as far as Clay's own steps can be known to (`ordinary`). */
function notNobody(name: string, found: readonly WriteStep[] | undefined): string | null {
  const able = found?.filter((w) => !w.ordinary);
  if (able && !able.length) return null;
  if (able?.every((w) => w.failed)) return `"${name}": ${NOBODY}${allOf(able.map(plainly))}, so Greenware can't check that yet. It reads it again after the next try`;
  return `"${name}": ${NOBODY}${able ? allOf(able.map(plainly)) : "can't be read"}. Take that out of the step: Clay's own research, enrichment and lookups, and an HTTP call with its method fixed at GET, a row's values only in its address and query fields (\`queryString|domain\`), no body, and no header or field that names another method, only read. If the step needs it, ${ONLY_PLAN}: in "## Graph", the row of "${name}" says under "Who gets it" who or what gets something from it, never \`nobody\``;
}
/** Without what a person could say about it: Build and Plan settle this between them. */
const plainly = (w: WriteStep): WriteStep => ({ ...w, why: (w.bare ?? w.why).replace(/, so it counts as a write(?:\. .*)?$/s, "") });

/** The errors that say so, when a new plan may be what settles them, each with the step's name. */
export const nobodySends = (errors: readonly string[]): { step: string; error: string }[] =>
  errors.flatMap((error) => { const at = error.indexOf(`": ${NOBODY}`); return error.startsWith('"') && at > 0 && error.includes(ONLY_PLAN, at) ? [{ step: oneLine(error.slice(1, at)), error }] : []; });

const REPLAN = "To change the plan, a person runs: ";
/** How an error says that the plan may be what is wrong, with the whole command: a step's name is the agent's text, so it is quoted for a shell. */
const replan = (d: SendsOf, step: string, words: string) => (d.ref ? `${REPLAN}gw reopen ${d.ref} --gate A --comment ${quoteArg(oneLine(`"${step}": ${words}`))}` : "Have the plan changed");
/**
 * The command that gets a play on when Build can't do what the plan says of a send, or null. The errors only say
 * whether there is one: they hold the agent's own text, and no command is ever cut out of that.
 */
export const sendReplan = (ref: string, errors: readonly string[]): string | null => (errors.some((e) => e.includes(REPLAN)) || nobodySends(errors).length ? `gw reopen ${ref} --gate A --comment "say who gets what each step sends"` : null);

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
      else if (gets && gets.kind !== "nobody") sends.push({ id: n.id, step: n.name, says: gets.says, uses: [], idle: true });
      continue;
    }
    if (d.says) {
      const able = gets?.kind === "nobody" ? notNobody(n.name, out) : null;
      const again = `Take the step out, or have the plan say who gets it. ${replan(d, n.name, "say who gets what it sends")}`;
      if (!gets) wrong(`acts outside Clay (it ${out?.[0]?.why ?? "can't be read"}), and the plan's "Who gets it" column doesn't say who gets it. ${again}`);
      else if (able) errors.push(able);
      else errors.push(...stepErrors(d, nodes, who, n, gets).map((x) => `"${n.name}" ${x}`));
    }
    sends.push({ id: n.id, step: n.name, says: gets?.says ?? null, ...usesOf(d, nodes, who, n, gets ?? null) });
  }
  return { sends, errors };
}

/** Whether a step, by its type and what it calls, isn't sure to stay inside Clay. */
const mayLeave = (raw: Record<string, unknown>): boolean => { const { nodeType, tools } = nodeFacts(raw); return !nodeType || !nodeReach(nodeType, tools).inside; };

/** The steps that act outside Clay and take a WHO_NODE step's answer as it is, each with the steps it takes it from, by id. */
export function handsOver(graph: unknown): { id: string; name: string; from: string[] }[] {
  const nodes = builtNodes(graph);
  const who = new Set(nodes.filter((n) => isWho(n.name)).map((n) => n.id));
  return nodes.filter((n) => mayLeave(n.raw)).flatMap((n) => {
    const from = callsOf(n).calls.flatMap((c) => c.fields.flatMap((x) => (x.straight && who.has(x.straight.from) && ANSWER.test(x.straight.path) ? [x.straight.from] : [])));
    return from.length ? [{ id: n.id, name: n.name, from }] : [];
  });
}
const ANSWER = /^\$\.send_to(?:_email)?$/;

function stepErrors(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode, gets: Gets): string[] {
  const errors: string[] = [];
  const { calls } = callsOf(n);
  const rep = gets.kind === "rep";
  const names = (x: unknown) => typeof x !== "object" && (gets.says.split(/[\s,;()]+/).some((w) => w.toLowerCase() === String(x).toLowerCase()) || norm(gets.says.replace(/^fixed:/i, "")) === norm(String(x)));
  const setting = (x: Field) => !!x.straight && nodes.find((y) => y.id === x.straight!.from)?.name === SETTINGS_NODE && !!d.settings?.includes(x.straight.path.replace(/^\$\./, ""));
  if (isRecord(n.raw.repTask)) {
    if (gets.kind === "fixed") return userOf(d, n) ? [] : [`gives its rep task to a Clay user who changes from row to row, and the plan says ${gets.says}`];
    return isTask(null, gets.says) ? [] : [REP_TASK(n.name).replace(/^"[^"]*" /, "")];
  }
  if (gets.kind === "user") return ["isn't a Clay rep task, and the plan says a Clay user gets it"];
  for (const c of calls) {
    const to = recipientOf(c);
    const field = theField(d, n, c, gets);
    const named = gets.field ? byName(c, gets.field) : undefined;
    if (gets.field && to && gets.kind !== "system" && named?.key !== to.field) {
      errors.push(`takes who gets it in ${to.field}, and the plan says in ${gets.field}. ${replan(d, n.name, `who gets it is in ${to.field.split("|").at(-1)}`)}`);
      continue;
    }
    if (gets.field && !to && !field) {
      errors.push(`${named ? `leaves ${named.key} empty` : `has no field ${gets.field}`}, where the plan says who gets it is${named ? "" : ` (it has ${c.fields.map((x) => x.key).join(", ") || "none"})`}. Fill that field in. ${replan(d, n.name, "name the field that holds who gets it")}`);
      continue;
    }
    if (gets.kind === "prospect" && field && !IS_RECORD.test(c.action)) {
      if (field.straight && who.has(field.straight.from) && ANSWER.test(field.straight.path)) errors.push(`sends to the rep in ${field.key}, and the plan says the prospect gets it`);
      else if (fixedField(d.graph, n.raw, field.key) !== undefined) errors.push(`always sends to ${valueOf(d, nodes, who, n, field, !!to).text} in ${field.key}, whatever the row, and the plan says the prospect gets it. Bind it to their own address`);
    }
    if (to && !field && (MAKES.test(c.action) || (rep && /-create-object$/.test(c.action))) && !gets.byDefault) {
      errors.push(`makes a record with no owner, so ${MAKES.test(c.action) ? "it goes to whoever connected Salesforce" : "it belongs to nobody"}. Bind ${to.field}${rep ? ` to $.send_to of "${WHO_NODE}"` : MAKES.test(c.action) ? ', or have the plan say "owner: whoever connected Salesforce" for it' : ""}${rep || !MAKES.test(c.action) ? "" : `. ${replan(d, n.name, "say owner: whoever connected Salesforce, or whose record it is")}`}`);
      continue;
    }
    if (gets.kind === "fixed" && field) {
      const value = fixedField(d.graph, n.raw, field.key);
      if (setting(field) ? false : value === undefined || !names(value)) errors.push(`sends to ${valueOf(d, nodes, who, n, field, !!to).text}, and the plan says ${gets.says}`);
      else if (!setting(field) && d.onList?.(String(value))) errors.push(`always sends to ${String(value)}, who is on the client's rep list and may leave. ${replan(d, n.name, "say `rep`: they are on the rep list")}`);
    }
    if (!rep) continue;
    if (c.action === "outreach-create-task") {
      errors.push(`needs Outreach's own number for the user in owner_id, which the client's rep list doesn't hold. Hand it to the rep in Slack or the CRM, or have the plan name one Outreach user: \`fixed: <number>\`. ${replan(d, n.name, "hand it to the rep in Slack or the CRM")}`);
      continue;
    }
    const answers = c.fields.filter((x) => x.straight && who.has(x.straight.from) && ANSWER.test(x.straight.path));
    const wants = to?.takes ?? null;
    const pin = `$.${wants ?? "send_to or $.send_to_email"} of "${WHO_NODE}", with nothing in between`;
    if (field && !answers.includes(field)) errors.push(`takes ${field.key} from ${valueOf(d, nodes, who, n, field, !!to).text}. Pin ${field.key} to ${pin}`);
    else if (!answers.length) errors.push(`doesn't take who gets it from "${WHO_NODE}". Pin the field that says who gets it to ${pin}`);
    else if (field && wants && !field.straight!.path.endsWith(wants)) errors.push(`gives ${field.key} the wrong one of the two: pin it to $.${wants}`);
    else if (!(field ? [field] : answers).some((x) => onlyWithSomeone(d.graph, nodes, n.id, x.straight!.from))) errors.push(`can run with nobody in ${(field ?? answers[0]!).key}, and nobody knows what the tool does then: a CRM gives the work to whoever connected it. Let its only way in be a conditional on "${WHO_NODE}" whose rule is: send_to NotEqual ""`);
    const inside = c.fn ? insideErrors(d, c) : [];
    if (inside.length) errors.push(`calls the function ${c.fn}, which gets this wrong: ${inside[0]}`);
  }
  if (gets.kind === "fixed" && !errors.length && !calls.some((c) => theField(d, n, c, gets) || c.fields.some((x) => setting(x) || names(fixedField(d.graph, n.raw, x.key) ?? {})))) {
    errors.push(`holds what the plan names in no field, and the plan says ${gets.says}. Put that very value in the field that says who gets it, or have the plan say who gets it instead. ${replan(d, n.name, `say who gets it: the step holds "${gets.says.replace(/^fixed: */i, "")}" in no field`)}`);
  }
  return errors;
}

/** What a called workflow function gets wrong for a rep: whoever its own steps write to has to be the send_to it was given. Nothing when its steps can't be read, which the gates say. */
function insideErrors(d: SendsOf, c: Call): string[] {
  const nodes = stepsInside(d, c.fn!);
  if (!nodes) return [];
  const given = (x: Field) => !!x.straight && ANSWER.test(x.straight.path) && !nodes.some((n) => n.id === x.straight!.from && nodeKind(n.type) !== "trigger");
  const sending = nodes.flatMap((n) => callsOf(n).calls.map((call) => ({ n, call, to: recipientOf(call) })));
  const wrong = sending.flatMap(({ n, call, to }) => { const x = to?.takes && call.fields.find((y) => y.key === to.field); return x && !given(x) ? [`"${n.name}" takes ${x.key} from ${valueOf({ ...d, graph: { nodes: nodes.map((y) => y.raw) } }, nodes, new Set(), n, x, true).text}, not from the function's own input send_to or send_to_email`] : []; });
  return wrong.length || sending.some(({ call }) => call.fields.some(given)) ? wrong : ["no step in it takes the function's input send_to or send_to_email"];
}
const stepsInside = (d: SendsOf, fn: string): BuiltNode[] | null => {
  const nodes = fn.startsWith("wf_") ? builtNodes(d.facts.read(["workflows", "graph", "get", fn, "--mode", "full"])) : [];
  return nodes.length ? nodes : null;
};

/** Whether a function's every step that acts outside Clay hands it to the send_to it was given, in a field known to say who gets it. */
function sureInside(d: SendsOf, c: Call): boolean {
  const nodes = c.fn ? stepsInside(d, c.fn) : null;
  if (!nodes || insideErrors(d, c).length) return false;
  return nodes.filter((n) => mayLeave(n.raw)).every((n) => { const { calls, seen } = callsOf(n); return seen && calls.every((x) => !!recipientOf(x)?.takes && x.fields.some((y) => y.key === recipientOf(x)!.field)); });
}

const byName = (c: Call, name: string): Field | undefined => [(k: string) => k, (k: string) => k.split("|").at(-1)!, (k: string) => k.split("|").at(-1)!.toLowerCase()].flatMap((as, i) => c.fields.filter((x) => as(x.key) === (i === 2 ? name.toLowerCase() : name)))[0];
/** The field of a call that says who gets it, when Greenware knows it or the plan names it, and it holds something. */
const theField = (d: SendsOf, n: BuiltNode, c: Call, gets?: Gets | null): Field | undefined => {
  const to = recipientOf(c);
  const field = to ? c.fields.find((x) => x.key === to.field) : gets?.field ? byName(c, gets.field) : undefined;
  return field && fixedField(d.graph, n.raw, field.key) !== "" ? field : undefined;
};
/** The input that says whom a rep task goes to, when its settings leave that to one: Clay takes a user's ID or a member's email there. */
const ASSIGNEE = ["assignee", "assigneeId"];
/** Those of them this step has anything in, wherever it stands. */
function assigneeInputs(d: Pick<SendsOf, "graph">, n: BuiltNode): string[] {
  const { repTask: _, ...rest } = n.raw;
  const has = (v: unknown, key: string): boolean => (Array.isArray(v) ? v.some((x) => has(x, key)) : isRecord(v) && (key in v || Object.values(v).some((x) => has(x, key))));
  return ASSIGNEE.filter((x) => has(rest, x) && fixedField(d.graph, n.raw, x) !== "");
}
/**
 * The one Clay user a rep task goes to, whatever the row, by id or email. Only a plain value settles it: a template is
 * filled in by row, and of two inputs that could name different people nobody knows which one Clay takes.
 */
function userOf(d: Pick<SendsOf, "graph">, n: BuiltNode): string | null {
  const said = isRecord(n.raw.repTask) && isRecord(n.raw.repTask.assignee) ? n.raw.repTask.assignee : null;
  if (!said) return null;
  const values = said.type === "input" ? assigneeInputs(d, n).map((x) => fixedField(d.graph, n.raw, x)) : [said.userId];
  const [one, ...more] = values.map((v) => ((typeof v === "string" || typeof v === "number") && !isTemplate(v) ? String(v).trim() : ""));
  return one && more.every((x) => x === one) ? one : null;
}

/** The CRMs' own fields for a record's owner. */
const CRM_OWNERS = ["OwnerId", "hubspot_owner_id"];
const escaped = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Whom a rep task goes to, by what the draft does. It is the record's owner only where a step can be seen to read one of
 * the owner fields and hand it on: a path that ends in it, code that gives what it read there, or the very value that
 * WHO_NODE is given as the owner, from a step that reads that field. A name alone ("Account owner", `owner_id`) shows nothing.
 */
function assigneeOf(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode): NonNullable<DraftSend["assignee"]> {
  const fixed = userOf(d, n);
  if (fixed) return { by: "fixed", value: fixed };
  const taken = isRecord(n.raw.repTask) && isRecord(n.raw.repTask.assignee) && n.raw.repTask.assignee.type === "input" ? assigneeInputs(d, n) : [];
  const pins = taken.map((x) => callsOf(n).calls.flatMap((c) => c.fields.filter((y) => y.key === x))[0]?.straight ?? pinOf(isRecord(n.raw.inputSchema) ? n.raw.inputSchema[x] : null));
  const at = pins.every((p) => p && p.from === pins[0]!.from && p.path === pins[0]!.path) ? pins[0] : null;
  if (!at) return { by: "unknown" };
  const fields = [...new Set([...(d.ownerFields ?? []), ...CRM_OWNERS])].map((x) => x.split(".").at(-1)!);
  const field = `(?:${fields.map(escaped).join("|")})`;
  const read = `(?:(?:\\.get|get_input)\\(\\s*["']${field}["']|\\[\\s*["']${field}["']\\s*\\])`;
  const isOwners = (p: Pin) => nodes.some((y) => who.has(y.id) && (({ from, path }) => from === p.from && path === p.path)(pinOf(propsOf(y).owner_id) ?? { from: "", path: "" }));
  const follow = (p: Pin, met: ReadonlySet<string>): "id" | "address" | "list-id" | "list-address" | null => {
    if (who.has(p.from)) return ANSWER.test(p.path) ? (p.path.endsWith("_email") ? "list-address" : "list-id") : null;
    const step = nodes.find((y) => y.id === p.from);
    if (!step || met.has(step.id)) return null;
    const kind = nodeKind(step.type);
    if (kind === "tool" || kind === "trigger") {
      if (new RegExp(`(?:^|\\.)${field}$`).test(p.path)) return "id";
      if (/(?:^|\.)Owner\.Email$/.test(p.path)) return "address";
      return isOwners(p) && new RegExp(`(?<!\\w)${field}(?!\\w)`).test(JSON.stringify(step.raw.tools ?? null)) ? "id" : null;
    }
    // A merge or an agent hands on what it got under any name.
    if (kind !== "code") return null;
    const code = typeof step.raw.code === "string" ? step.raw.code.replace(/^\s*#.*$/gm, "") : "";
    const key = /^\$\.(\w+)$/.exec(p.path)?.[1];
    if (!key) return null;
    // What it gives under that name: one of its inputs as it is, or what it read in the owner's field.
    const all = [...code.matchAll(new RegExp(`["']${key}["']\\s*:\\s*([^\\n]*)`, "g"))];
    const given = all.length === 1 ? all[0]![1]! : "";
    const input = /^context\.get_input\(\s*["'](\w+)["']\s*\)(?:\s*or\s*(?:""|''|None))?\s*(?:[,}]|$)/.exec(given)?.[1];
    const from = input ? pinOf(propsOf(step)[input]) : null;
    if (from && (code.match(/\breturn\b/g) ?? []).length === 1) return follow(from, new Set([...met, step.id]));
    return new RegExp(`^[^,}]*${read}`).test(given) || (isOwners(p) && new RegExp(read).test(code)) ? "id" : null;
  };
  const found = follow(at, new Set());
  if (!found) return { by: "unknown" };
  const what = found.endsWith("address") ? ("address" as const) : ("id" as const);
  return found.startsWith("list") ? { by: "list", what } : { by: "owner", step: nodes.find((y) => y.id === at.from)!.name, what };
}

/** What a step uses for who gets it, in words, whether the record's owner is among it, and what Greenware can't tell. */
function usesOf(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode, gets: Gets | null): Omit<DraftSend, "id" | "step" | "says"> {
  const { calls, seen } = callsOf(n);
  const uses: string[] = [];
  const also: string[] = [];
  const varies: string[] = [];
  let owner = false;
  let noOwner = false;
  let blind: DraftSend["blind"];
  const task = isRecord(n.raw.repTask);
  for (const c of calls) {
    const to = recipientOf(c);
    const field = theField(d, n, c, gets);
    const values = c.fields.map((x) => ({ x, ...valueOf(d, nodes, who, n, x, x === field ? !!to || gets?.kind === "fixed" : !!to && IS_RECORD.test(c.action) && "short") }));
    const own = values.filter(({ x, owner: o }) => o || x === field || (task && ASSIGNEE.includes(x.key)));
    const named = values.find(({ x }) => !to && x === field);
    // Where neither Greenware nor the plan knows which field says who gets it, each of them may be it: all are shown. Of a step that reaches nobody, those that hold somebody.
    const shown = gets?.kind === "nobody" ? values.filter((v) => v.holds && v.holds !== "maybe") : named ? [named] : (to || task) && own.length ? own : values;
    uses.push(...shown.map(({ x, text }) => `${title(x)} = ${text}`));
    // The plan may name the wrong field, so nothing else that may say who gets it goes unsaid, nor anything that changes by row.
    const rest = named ? values.filter((v) => v !== named && v.text !== named.text && fixedField(d.graph, n.raw, v.x.key) !== "") : [];
    const other = rest.filter((v) => v.holds || SAYS_WHO.test(wordsOf(v.x.key)));
    also.push(...other.map(({ x, text }) => `${title(x)} = ${text}`));
    varies.push(...rest.filter((v) => !other.includes(v) && (v.x.pins.length || v.text === UNREADABLE)).map(({ x, text }) => `${title(x)} = ${text}`));
    if (named && !SAYS_WHO.test(wordsOf(named.x.key)) && gets?.kind !== "system" && rest.some((v) => SAYS_WHO.test(wordsOf(v.x.key)))) blind ??= "field";
    owner ||= named ? named.owner : values.some((x) => x.owner);
    noOwner ||= !!to && !field && MAKES.test(c.action);
    if (task) continue;
    if (c.fn ? !(gets?.kind === "rep" && sureInside(d, c)) : !seen) blind = "who";
    else if (!c.fn && !named && (!to || (!field && !IS_RECORD.test(c.action)))) blind ??= "field";
  }
  const user = task ? userOf(d, n) : null;
  if (user) uses.push(`the Clay user ${user}`);
  if (task && user ? gets?.kind === "fixed" && !gets.says.split(/[\s,;()]+/).includes(user) : task && !uses.length) blind = user ? "user" : "who";
  return { uses: [...new Set(uses)], ...(also.length ? { also: [...new Set(also)] } : {}), ...(varies.length ? { varies: [...new Set(varies)] } : {}), ...(owner ? { owner: true as const } : {}), ...(noOwner ? { noOwner: true as const } : {}), ...(task ? { task: true as const, assignee: assigneeOf(d, nodes, who, n) } : {}), ...(blind ? { blind } : {}) };
}
const UNREADABLE = "a value Greenware can't read";
const wordsOf = (key: string) => key.split("|").at(-1)!.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(" ");
/** Fields whose name says who gets it: `to`, `cc`, `owner_id`, `channel`. Used only to warn; a sender or a reply address isn't one. */
const SAYS_WHO = /^(?!(?:reply|from|sender)\b)(?:.* )?(?:to|cc|bcc|recipients?|e?mails?|owners?|assignees?|assigned|channels?|users?|members?|phones?|persons?|contacts?)(?: (?:ids?|e?mails?|address(?:es)?|numbers?|list|key))*$/;
const title = (x: Field) => `\`${x.key.split("|").at(-1)}\``;

/** Every text in a value. */
const texts = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(texts) : isRecord(v) ? Object.values(v).flatMap(texts) : []);
const ADDRESS = /[\p{L}\p{N}._%+'-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/gu;
/** The email addresses in a text. The login of a web address (`user:password@host`) isn't one. */
function addressesIn(text: string): string[] {
  const plain = text.replace(/%40/gi, "@").replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1");
  return [...new Set([...plain.matchAll(ADDRESS)].flatMap((m) => {
    const before = plain.slice(0, m.index);
    return /@$/.test(before) || /%3a/i.test(m[0]) || (/:$/.test(before) && !/(?:mailto|to|cc|bcc|from|e-?mail|recipient|address)["']?:$/i.test(before)) ? [] : [m[0]];
  }))];
}
/** A web address up to its host: what follows may be a key. Null for any other text, and when a row gives the host. */
const hostOf = (text: string): string | null => {
  const m = /^(https?:\/\/)(?:[^\s/?#]*@)?([\p{L}\p{N}.-]+(?::\d+)?)([/?#]\S*)?$/iu.exec(text.trim().replace(/\{\{[^}]*\}\}/g, "{{}}"));
  return m && !m[2]!.includes("{") ? `${m[1]}${m[2]}${m[3] ? "/…" : ""}` : null;
};
/** Channel and user ids: Slack's and Salesforce's own shapes, and a channel by name. */
const AN_ID = /^(?:[CGDUW]\d[A-Z0-9]{5,10}|005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?|#[a-z0-9][a-z0-9_-]{0,79})$/;
const KEY_WORDS = /^(?:pass|password|passwd|passphrase|passcode|pwd|pw|secret|secrets|token|tokens|key|apikey|auth|authorization|authentication|credential|credentials|signature|bearer|cookie|pin)$/;
/** Whether a field is named for a password or key: `api_key`, `X-Auth-Token`, `clientSecret`. */
const forSecret = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => KEY_WORDS.test(w));
const NOT_SHOWN = "a fixed value, not shown";

/**
 * A fixed value as a gate and the play's files show it. Tools take passwords and keys in any field, so only what says
 * who gets something is shown: an email address, a channel or user id, or a web address cut to its host. A value the
 * plan or the tool's own definition says is the recipient (`whole`) is shown as it is, and so is a `short` one of a
 * CRM record, whose fields are known to hold no password.
 */
function fixedText(key: string, value: unknown, whole: boolean | "short"): string {
  const all = texts(value);
  const line = (typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)).replace(/\s+/g, " ").trim();
  if (/^method$/i.test(key) && /^(?:get|head|post|put|patch|delete)$/i.test(line)) return line;
  if (forSecret(key) || holdsSecret([`${key.split("|").at(-1)}: ${line}`])) return NOT_SHOWN;
  if (whole === true || (whole && line.length <= 200)) return line;
  const addresses = all.flatMap(addressesIn);
  if (all.length === 1 && (AN_ID.test(line) || (addresses.length && !line.replace(ADDRESS, "").replace(/[\s,;<>]/g, "")))) return line;
  const host = all.length === 1 ? hostOf(line) : null;
  return `${host ?? NOT_SHOWN}${addresses.length ? `${host ? "" : ","} that holds ${addresses.join(", ")}` : ""}`;
}

/** What a field holds, in words. `holds`: the record's owner, what WHO_NODE answers, a fixed address, or an output that is named for one. */
interface Value { text: string; owner: boolean; holds?: "owner" | "rep" | "address" | "maybe" }

/** A field's value in words, and whether the record's owner is in it: it takes what also feeds WHO_NODE's owner_id, or a path under an owner. */
function valueOf(d: SendsOf, nodes: readonly BuiltNode[], who: ReadonlySet<string>, n: BuiltNode, x: Field, whole: boolean | "short" = false): Value {
  const owners = nodes.filter((y) => who.has(y.id)).flatMap((y) => { const at = pinOf(propsOf(y).owner_id); return at ? [at] : []; });
  const isOwner = (p: Pin) => !who.has(p.from) && (owners.some((o) => o.from === p.from && (o.path === p.path || o.path.startsWith(p.path === "$" ? "$" : `${p.path}.`))) || p.path.split(/[.[\]]+/).some((part) => /^owner/i.test(part)));
  const isRep = (p: Pin) => who.has(p.from) && ANSWER.test(p.path);
  const say = (p: Pin) => {
    if (!p.from) return `\`${p.path}\``;
    const at = `\`${p.path}\` of "${nodes.find((y) => y.id === p.from)?.name ?? "the trigger"}"`;
    return isRep(p) ? `\`${p.path.slice(2)}\`` : isOwner(p) ? `the record's owner (${at})` : p.path === "$" ? `the whole output of "${nodes.find((y) => y.id === p.from)?.name ?? "the trigger"}"` : at;
  };
  const owner = x.pins.some(isOwner);
  const people = owner ? "owner" : x.pins.some(isRep) ? "rep" : null;
  if (x.straight) {
    const holds = people ?? (/e-?mail|address/i.test(x.straight.path.split(".").at(-1)!) ? "maybe" : null);
    return { text: say(x.straight), owner, ...(holds ? { holds } : {}) };
  }
  if (x.pins.length) {
    const said = isRecord(x.value) && typeof x.value.expression === "string" ? x.value.expression : x.value;
    const addresses = forSecret(x.key) ? [] : texts(said).flatMap(addressesIn);
    const inIt = [...new Set([...x.pins.filter((p) => p.from).map(say), ...addresses])];
    const text = (typeof said === "string" ? hostOf(said) : null) ?? "a text";
    return { text: inIt.length ? `${text} with ${inIt.length > 1 ? `${inIt.slice(0, -1).join(", ")} and ${inIt.at(-1)}` : inIt[0]} in it` : text, owner, ...(people ?? (addresses.length ? "address" : null) ? { holds: people ?? ("address" as const) } : {}) };
  }
  const fixed = typeof x.value === "string" ? x.value : fixedField(d.graph, n.raw, x.key);
  if (fixed === undefined || fixed === "") return { text: UNREADABLE, owner };
  return { text: fixedText(x.key, fixed, whole), owner, ...(!forSecret(x.key) && texts(fixed).some((y) => addressesIn(y).length) ? { holds: "address" as const } : {}) };
}

const propsOf = (n: BuiltNode): Raw => (isRecord(n.raw.inputSchema) && isRecord(n.raw.inputSchema.properties) ? n.raw.inputSchema.properties : {});
const pinOf = (v: unknown): Pin | null => (isRecord(v) && typeof v.sourceNodeId === "string" ? { from: v.sourceNodeId, path: String(v.sourcePath ?? "$") } : null);

/** What a step calls, with the fields of each call. `seen` is false when who it writes to isn't in them: an agent chooses by itself. */
function callsOf(n: BuiltNode): { calls: Call[]; seen: boolean } {
  const props = propsOf(n);
  const own = Object.entries(props).map(([key, value]): Field => { const at = pinOf(value); return { key, value, pins: at ? [at] : [], straight: at }; });
  const mapped = (config: Raw) => Object.entries(config).map(([key, value]): Field => {
    const bound = isRecord(value) && isRecord(value.sourceBindings) ? value.sourceBindings : {};
    const at = (name: string): Pin => ({ ...(pinOf(bound[name] ?? props[name]) ?? { from: "", path: `{{${name}}}` }), as: name });
    const only = isRecord(value) && value.type === "reference" ? /^\s*\{\{\s*([A-Za-z_]\w*)\s*\}\}\s*$/.exec(String(value.expression ?? ""))?.[1] : undefined;
    const pins = only ? [at(only)] : isRecord(value) && value.type === "static" ? [] : [...JSON.stringify(value ?? null).matchAll(/\{\{\s*([A-Za-z_]\w*)/g)].map((m) => at(m[1]!));
    return { key, value, pins, straight: only ? pins[0]! : null };
  });
  const call = (action: string, config: unknown, pkg: unknown = ""): Call => ({ action, pkg: String(pkg ?? ""), fn: /(?:^|:)((?:t|wf)_[A-Za-z0-9_-]+)$/.exec(action)?.[1] ?? null, fields: isRecord(config) ? mapped(config) : own });
  const tools = (Array.isArray(n.raw.tools) ? n.raw.tools : []).filter(isRecord);
  const sub = n.raw.subworkflowId ?? (isRecord(n.raw.nodeConfig) ? n.raw.nodeConfig.subworkflowId : undefined);
  // An agent decides by itself what it gives its tools.
  const agent = nodeKind(n.type) === "agent";
  const prompt = agent && typeof n.raw.agentPrompt === "string" && addressesIn(n.raw.agentPrompt).length ? mapped({ agentPrompt: n.raw.agentPrompt }) : [];
  const calls = agent ? [] : [...tools.map((x) => call(String(x.actionKey ?? x.tableId ?? ""), x.inputMappingConfig, x.actionPackageId)), ...(typeof sub === "string" ? [call(sub, null)] : [])];
  return { calls: calls.length ? calls : [{ action: "", pkg: "", fn: null, fields: [...own, ...prompt] }], seen: calls.length > 0 };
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

/** Whether a rule of a gate is false for every row this WHO_NODE step gives to somebody: it needs an empty send_to. */
export function shutForSomeone(graph: unknown, gateId: string, ruleId: string, who: string): boolean {
  const gate = builtNodes(graph).find((n) => n.id === gateId);
  const rules = gate && isRecord(gate.raw.rulesConditionalConfig) && Array.isArray(gate.raw.rulesConditionalConfig.rules) ? gate.raw.rulesConditionalConfig.rules.filter(isRecord).filter((r) => r.id === ruleId) : [];
  return rules.length === 1 && needs(gate!, who)(rules[0]!.condition, (x) => x.operator === "Empty" || (x.operator === "Equal" && x.value === ""));
}

/** The inputs of a gate that only ask what a row for this WHO_NODE step's person already answers: send_to isn't empty. */
export function asksForSomeone(graph: unknown, gateId: string, e: { rule?: string; isDefault: boolean }, who: string): string[] {
  const gate = builtNodes(graph).find((n) => n.id === gateId);
  if (!gate || !opensForSomeone(gate, e, who)) return [];
  return Object.entries(propsOf(gate)).filter(([, v]) => { const at = pinOf(v); return at?.from === who && ANSWER.test(at.path); }).map(([k]) => k);
}

/** Whether a gate's input is what this WHO_NODE step answers. */
const readsAnswer = (gate: BuiltNode, who: string) => (input: unknown): boolean => { const at = pinOf(propsOf(gate)[String(input)]); return at?.from === who && ANSWER.test(at.path); };
/** Whether a condition can't be true unless one of these comparisons of send_to is. */
const needs = (gate: BuiltNode, who: string) => {
  const reads = readsAnswer(gate, who);
  const test = (c: unknown, is: (x: Raw) => boolean, all = "And", any = "Or"): boolean => {
    if (!isRecord(c)) return false;
    if (!Array.isArray(c.items)) return Array.isArray(c.dataPath) && c.dataPath.length === 1 && reads(c.dataPath[0]) && is(c);
    return c.combinationMode === all ? c.items.some((x) => test(x, is, all, any)) : c.combinationMode === any && c.items.length > 0 && c.items.every((x) => test(x, is, all, any));
  };
  return test;
};

function opensForSomeone(gate: BuiltNode, e: { rule?: string; isDefault: boolean }, who: string): boolean {
  const reads = readsAnswer(gate, who);
  const asks = needs(gate, who);
  if (typeof gate.raw.code === "string") {
    const m = /^(?:\s*#[^\n]*\n)*\s*def handler\(context\):\s+if context\.get_input\("(\w+)"\)(?: and context\.get_input\("run_mode"\) == "live")?:\s+context\.transition_to\("[^"\n]+", "([^"\n]+)"\)\s*$/.exec(gate.raw.code);
    return !!m && reads(m[1]) && !e.isDefault && e.rule === m[2];
  }
  const rules = isRecord(gate.raw.rulesConditionalConfig) && Array.isArray(gate.raw.rulesConditionalConfig.rules) ? gate.raw.rulesConditionalConfig.rules.filter(isRecord) : [];
  // The default route runs only when no rule is true, so one that is true for every empty send_to keeps those off it.
  if (e.isDefault) return rules.some((r) => asks(r.condition, (x) => x.operator === "Empty" || (x.operator === "Equal" && x.value === ""), "Or", "And"));
  const rule = rules.filter((r) => r.id === e.rule);
  return rule.length === 1 && asks(rule[0]!.condition, (x) => x.operator === "NotEmpty" || (x.operator === "NotEqual" && x.value === ""));
}

// ---------------------------------------------------------------------------------------------------------------------
// What the gates show

export interface SendLine { text: string; tone?: "warn" | "heading" }

/** What is known of a step that acts outside Clay: what the plan says of it, and once it is built what it uses. */
type Known = Pick<DraftSend, "step" | "says" | "task"> & { /** The field the plan names, at Gate A. */ field?: string; /** Why "nobody" doesn't settle it: the step's own words, or a step after it. */ but?: "sends" | "after"; built?: DraftSend };

/** Each step that acts outside Clay once the play is live, with who gets it: as planned at Gate A, and as built at Gate B. */
export function sendLines(f: Factory, play: PlayRef, gate: "A" | "B"): SendLine[] {
  const known = gate === "A" ? plannedSends(playDir(f, play)) : builtSends(shownSnapshot(f, play));
  const lines = linesOf(known, namedOn(f, play.client));
  return lines.length ? [{ text: "Once live, this acts outside Clay:", tone: "heading" }, ...lines.map((x) => ({ ...x, text: `  ${x.text}` }))] : [];
}

/** Who the client's rep list says an ID or an address is, or null. */
function namedOn(f: Factory, clientId: string): (value: string) => string | null {
  return (value) => {
    let reps: ReturnType<typeof loadReps>["reps"];
    try {
      reps = loadReps(f, clientId).reps;
    } catch (e) {
      if (e instanceof FactoryError) return null; // a list nobody can read names nobody, and its own line says so
      throw e;
    }
    const rep = reps.find((x) => ownerKey(x.ownerId) === ownerKey(value) || x.email === value.toLowerCase());
    return rep?.name ? `${rep.name}${rep.status === "left" ? ", who left" : ""}` : null;
  };
}

function plannedSends(dir: string): Known[] {
  const graph = planGraph(dir)?.graph;
  const all = declaredSends(dir);
  const settled = new Set(all === "unknown" ? [] : all.filter((x) => x.declares === "nobody" || x.declares === "flow").map((x) => x.step));
  const but = (n: PlanGraphNode) => (settled.has(n.name) ? {} : { but: tells(n, graph!.edges) || graph!.repeated?.length ? ("sends" as const) : ("after" as const) });
  // Whatever a row is typed, it is shown when it names somebody.
  return (graph?.nodes ?? []).flatMap((n) => {
    const says = readGets(n.gets ?? "");
    return (says && says.kind !== "nobody") || mayAct(n, graph!.edges) ? [{ step: n.name, says: says?.says ?? null, ...(says?.field ? { field: says.field } : {}), ...(says?.kind === "nobody" ? but(n) : {}), ...(says && isTask(n.type, says.says) ? { task: true as const } : {}) }] : [];
  });
}

function builtSends(snap: ReturnType<typeof shownSnapshot>): Known[] {
  // Where no step names the owner's field, nothing the draft holds is known to be the record's owner (ownerUnseenLine).
  const plain = (all: string[]) => (snap?.ownerFieldUnseen ? all.map((x) => x.replace(/the record's owner \((`[^`]*` of "[^"]*")\)/g, "$1")) : all);
  if (snap?.sends) return snap.sends.map((x) => ({ ...x, built: { ...x, uses: plain(x.uses), ...(x.also ? { also: plain(x.also) } : {}) } }));
  // Built by a gw that didn't record it: the steps are known, and what they use isn't.
  return Object.entries(snap?.draftNodes ?? {}).filter(([id, n]) => id !== "(edges)" && n.nodeType !== "trigger" && !nodeReach(n.nodeType ?? "", n.tools).inside).map(([, n]) => ({ step: n.name, says: null }));
}

/** The one place that says who gets what, for both gates. Steps nobody gets anything from, as far as anyone can tell, share a line. */
export function linesOf(known: readonly Known[], named: (value: string) => string | null = () => null): SendLine[] {
  const silent = known.filter((x) => x.says && readGets(x.says)?.kind === "nobody" && !x.but && !x.built?.uses.length);
  // A plan written before it had to say: one line, with every step in it.
  const unsaid = known.filter((x) => !x.says && !x.but && !x.built);
  const [these, only] = silent.length === 1 ? ["this", "reads or saves"] : ["these", "read or save"];
  return [
    ...known.filter((x) => !silent.includes(x) && (unsaid.length < 2 || !unsaid.includes(x))).map((x) => lineOf(x, named)),
    ...(unsaid.length > 1 ? [{ text: `${unsaid.map((x) => x.step).join(", ")} → may send or write. The plan doesn't say who gets it, and Greenware didn't check it.`, tone: "warn" as const }] : []),
    // At Gate B only the steps Greenware can't see into are left here, and only the plan says that they send nothing.
    // Short, because on the board each wrapped row pushes Verify's verdict further down the panel. What to do comes first, because the watch pane cuts a line at its edge.
    ...(silent.length ? [silent.some((x) => x.built)
      ? { text: `NOT CHECKED, look in Clay before you approve: ${silent.map((x) => x.step).join(", ")} → nobody, says the plan`, tone: "warn" as const }
      : { text: `${silent.map((x) => x.step).join(", ")} → nobody: the plan says ${these} only ${only} in Clay; Build refuses any it can see sending.` }] : []),
  ];
}

const BLIND = {
  who: "Greenware can't see who it writes to.",
  field: "Greenware can't tell which field says who gets it.",
  user: "Greenware can't tell whether that is the person the plan names.",
};

/** Whom a built rep task goes to: one statement, of what the draft does. */
function taskGoes(a: DraftSend["assignee"], named: (value: string) => string | null): string {
  const unchecked = (what: "id" | "address") => `Greenware didn't check that this ${what === "id" ? "ID is a Clay user" : "address is a Clay user's"}.`;
  switch (a?.by) {
    case "owner": return `the owner${a.what === "id" ? " ID" : "'s email address"} that "${a.step}" gives for each record. Your rep list isn't used, so it can go to someone who left. ${unchecked(a.what)}`;
    case "list": return `whoever your rep list names for each record, by their ${a.what === "id" ? "owner ID" : "email address"}. ${unchecked(a.what)}`;
    case "fixed": { const who = named(a.value); return `always the same person, whatever the record: the Clay user ${a.value}${who ? ` (${who}, by your rep list)` : ""}.`; }
    default: return "Greenware can't tell from the draft who gets it.";
  }
}

function lineOf({ step, says, field, task, but, built }: Known, named: (value: string) => string | null): SendLine {
  if (but === "after") return { text: `${step} → nobody itself, says the plan. The steps after it are listed on their own.` };
  if (but) return { text: `${step} → nobody, says the plan, and the plan's own words for it say that it may send. Check what it does.`, tone: "warn" };
  const gets = says ? readGets(says) : null;
  const changes = task && gets && gets.kind !== "fixed";
  if (task && built && !built.idle && gets?.kind !== "fixed") return { text: `${step} → ${taskGoes(built.assignee, named)}${says ? "" : " The plan doesn't say who gets it."}`, tone: "warn" };
  const to = !says ? (built ? "" : "may send or write") : changes ? "a Clay user, who may change with each record" : gets?.kind === "nobody" ? "nobody, says the plan" : `${says}${field ? ` (in \`${field}\`)` : ""}${gets?.kind === "rep" && !built ? ", as the client's rep list says, or nobody" : ""}`;
  if (built?.idle) return { text: `${step} → ${to}, says the plan. As built, it sends nothing outside Clay.` };
  const warnings = [
    ...(says ? [] : ["The plan doesn't say who gets it, and Greenware didn't check it."]),
    ...(gets?.kind === "nobody" ? ["Greenware can't tell whether it only reads."] : []),
    ...(built?.blind && gets?.kind !== "nobody" ? [BLIND[built.blind]] : []),
    ...(built?.owner && says && !changes ? ["Not checked against your rep list."] : []),
    ...(changes ? ["Your rep list isn't used, so it can go to someone who left."] : []),
    ...(built?.also ? [`It also holds ${built.also.join(", ")}: check whether they get it too.`] : []),
  ];
  // Said without a warning: a subject or a body that changes by row is what most messages have.
  const varies = built?.varies ? [`Also changes by row: ${built.varies.join(", ")}.`] : [];
  const uses = [...(built?.uses ?? []), ...(built?.noOwner && !gets?.byDefault ? ["no owner, so it goes to whoever connected Salesforce"] : [])];
  const text = `${step} → ${[to, ...uses].filter(Boolean).join(", ")}`;
  return { text: warnings.length || uses.length ? [`${text}.`, ...warnings, ...varies].join(" ") : text, ...(warnings.length || changes || gets?.byDefault || built?.noOwner ? { tone: "warn" as const } : {}) };
}
