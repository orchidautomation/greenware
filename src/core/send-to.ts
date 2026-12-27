import { type DraftFacts, draftRoutes, fixedField, leavesClay, stepWrites } from "./draft-reach.ts";
import { type BuiltNode, builtNodes, SETTINGS_NODE } from "./open-settings.ts";
import { nodeKind } from "./plan-graph.ts";
import { WHO_NODE } from "./reps.ts";

/**
 * Who a draft's sends go to (ORCHID-772). A step that writes or sends outside Clay takes its recipient, owner or assignee
 * straight from `send_to` or `send_to_email` of WHO_NODE, whose code Greenware wrote, or from a fixed value the plan names.
 * Nothing in between is judged: whatever else a person's field holds is refused, so no draft has to be understood.
 */

type Raw = Record<string, unknown>;
type Route = NonNullable<ReturnType<typeof draftRoutes>>[number];
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const wordsOf = (s: string) => s.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[\W_]+/g, " ").trim().toLowerCase();

/** The fields of Clay's recorded actions that say who gets it (fixtures/twin/recorded-handoff-actions.json). A CRM record's are named by the CRM: PERSON. */
const RECORDED = new Map<string, readonly string[]>([
  ["slack-send-message-to-dm", ["recipient"]], ["send-message-to-channel-botname", ["targetSlackChannel"]], ["outreach-create-task", ["owner_id"]],
  ["add-lead-to-campaign", []], ["google-sheets-add-row-v2", []],
]);
/** Clay stops a step whose required input is empty. Any other field left empty falls back to somebody: a CRM gives the record to whoever connected it. */
const STOPS_EMPTY = new Set(["slack-send-message-to-dm recipient", "outreach-create-task owner_id"]);
/** A field that holds a person, by the name the tool gives it. */
const PERSON = /\b(?:owner|assign(?:ee|ed)(?: to)?|recipient|user|rep|ae|sdr|bdr|csm|seller|account (?:manager|executive))(?: (?:id|email|lookup|c))*$/;
/** Fields of an action nobody recorded that can't say who gets it. Any other one may. */
const CONTENT = /\b(?:text|body|message|subject|summary|title|description|content|notes?|comments?|reason|status|priority|type|name|company|domain|website|url|link|date|amount|score|account id|record id|company id|deal id|lead id|contact id)$/;
const HTTP = /(?:^|-)http(?:-|$)/;
/** An action whose name says it hands something to somebody. The others save records, or enrol leads. */
const HANDS_OVER = /(?:^|-)(?:send|reply|forward|message|mail|notify|assign|invite|share|push|issue|task)(?:-|$)/;
const EMAIL = /\be?mail\b|recipient|^(?:to|cc|bcc)$/;
const CALL = /(?:^|:)((?:t|wf)_[A-Za-z0-9_-]+)$/;

interface Field { key: string; value: unknown; /** The step's input it is, for a value that isn't mapped. */ pin?: Raw }
interface Call { action: string; fn: string | null; fields: Field[] }

export interface SendsOf {
  graph: unknown;
  facts: DraftFacts;
  /** The WHO_NODE steps of the draft, by id. */
  who: ReadonlySet<string>;
  /** The draft is a function: what it is given as `send_to` was settled by whoever calls it. A `called` one is checked at the call for an empty one too. */
  isFunction?: "play" | "called";
  /** The steps that make up the function, when the draft holds others that only test it. */
  body?: ReadonlySet<string>;
  /** Settings a person fills in, by name. */
  settings?: readonly string[];
  /** Whether the plan names a fixed value, and it is nobody on the rep list. */
  named?: (value: string) => boolean;
}

/** What each step of a draft that may leave Clay gets wrong about who it goes to. */
export function sendToErrors(d: SendsOf, seen: readonly string[] = []): string[] {
  const nodes = builtNodes(d.graph);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sources = (from: string, path: string) => /^\$?\.?send_to(?:_email)?$/.test(path) && (d.who.has(from) || (!!d.isFunction && (!byId.has(from) || nodeKind(byId.get(from)!.type) === "trigger" || d.body?.has(from) === false)));
  const step = d.isFunction ? "the function's own inputs" : `"${WHO_NODE}"`;
  const errors: string[] = [];
  for (const n of nodes) {
    if (d.who.has(n.id) || nodeKind(n.type) === "trigger") continue;
    const does = stepWrites(d.graph, n.id, false, d.facts);
    if (does && !does.some(leavesClay)) continue;
    const say = (what: string) => void errors.push(`"${n.name}" ${what}`);
    // It writes the text of a message, and sends nothing.
    if (n.raw.message && !n.raw.repTask && !callsOf(n).length) continue;
    if (isRecord(n.raw.repTask)) {
      const to = n.raw.repTask.assignee;
      if (!isRecord(to) || to.type !== "user" || typeof to.userId !== "string") say(`gives its rep task to a value that changes. A Clay rep task goes to a Clay user, whom the rep list doesn't hold: name one fixed user the plan names, or hand it over in Slack or the CRM`);
      continue;
    }
    const calls = callsOf(n);
    if (nodeKind(n.type) === "agent" || !calls.length) {
      say(`may send by itself (${does?.find(leavesClay)?.why ?? "Greenware can't read it"}), so nothing fixes who gets it. Give the work to a tool step with a field for who gets it`);
      continue;
    }
    for (const c of calls) {
      const proven = !!does?.some((w) => leavesClay(w) && w.kind !== "unproven");
      const strict = c.fn ? proven : HANDS_OVER.test(c.action) || !!does?.some((w) => w.kind === "unsure");
      // A play that is a function may post anything anywhere: who gets it is checked where a play calls it.
      if (d.isFunction === "play" && HTTP.test(c.action)) continue;
      // A function finds the owner itself in a whole record.
      const people = c.fields.filter((x) => isPerson(c, x.key, strict) || (c.fn && (x.pin ? pinOf(x.pin) : pinFor(n, x.value))?.path === "$"));
      let handed = false;
      const mayRead = c.fn && !proven && /If it only reads, .*$/.exec(does?.find((w) => w.declare === c.fn)?.why ?? "")?.[0];
      for (const { key, value, pin } of people) {
        const at = pin ? pinOf(pin) : pinFor(n, value);
        const from = at && byId.get(at.from);
        if (at && sources(at.from, at.path)) {
          handed = true;
          const wants = EMAIL.test(wordsOf(key)) ? "send_to_email" : "send_to";
          if (!c.fn && !at.path.endsWith(wants)) say(`gives ${key} the wrong one of the two: pin it to $.${wants}`);
          else if (!STOPS_EMPTY.has(`${c.action} ${key}`) && d.isFunction !== "called" && !onlyWithSomeone(d.graph, nodes, n.id, at.from, d.who)) say(`can run with an empty ${key}, and then the work goes to a default, such as whoever connected the CRM. Let its only way in be a conditional on "${from?.name ?? "the trigger"}" whose rule is: send_to NotEqual ""`);
          continue;
        }
        const channel = /channel/i.test(key);
        if (from?.name === SETTINGS_NODE && d.settings?.includes(at!.path.replace(/^\$\./, ""))) continue;
        const fixed = pin ? undefined : fixedField(d.graph, n.raw, key);
        if (fixed !== undefined && fixed !== "" && (channel || !d.named || d.named(String(fixed)))) continue;
        const what = fixed ? `${JSON.stringify(fixed)}, which is on the rep list or isn't in the plan` : !at ? "a value worked out in the step" : at.path === "$" ? `the whole of "${from?.name ?? "the trigger"}"` : `${at.path} of "${from?.name ?? "the trigger"}"`;
        say(`takes ${key} from ${what}. ${channel ? "Use a fixed channel the plan names, or a setting" : `Pin ${key} to ${c.fn ? "$.send_to or $.send_to_email" : `$.${EMAIL.test(wordsOf(key)) ? "send_to_email" : "send_to"}`} of ${step}, with nothing in between, or use a fixed value the plan names`}${mayRead ? `. ${mayRead}` : ""}`);
      }
      const type = String(fixedField(d.graph, n.raw, "object_type") ?? fixedField(d.graph, n.raw, "objectTypeId") ?? "");
      if (/(?:^|-)create-object$/.test(c.action) && /^(?:task|0-27)$/i.test(type) && !people.length) say(`makes a task with no owner, so it goes to whoever connected the CRM. Pin ${type === "0-27" ? "fields|hubspot_owner_id" : "object_fields|OwnerId"} to $.send_to of ${step}`);
      const inside = c.fn ? insideOf(c.fn, handed, d, seen) : null;
      if (inside?.length) say(`calls the function ${c.fn}, which gets this wrong: ${inside[0]}`);
      else if (c.fn && !handed && proven && !inside) say(`calls the function ${c.fn}, which sends, without giving it send_to. Pass $.send_to or $.send_to_email of ${step}, and let the function send to that alone`);
    }
  }
  return errors;
}

/** What a called workflow function gets wrong itself, or null when its steps can't be read. When it was given nobody, not even its own send_to counts. */
function insideOf(fn: string, handed: boolean, d: SendsOf, seen: readonly string[]): string[] | null {
  if (!fn.startsWith("wf_") || seen.includes(fn)) return null;
  const graph = d.facts.read(["workflows", "graph", "get", fn, "--mode", "full"]);
  return builtNodes(graph).length ? sendToErrors({ graph, facts: d.facts, who: new Set(), ...(handed ? { isFunction: "called" as const } : {}) }, [...seen, fn]) : null;
}

function callsOf(n: BuiltNode): Call[] {
  const tools = (Array.isArray(n.raw.tools) ? n.raw.tools : []).filter(isRecord);
  const props = isRecord(n.raw.inputSchema) && isRecord(n.raw.inputSchema.properties) ? n.raw.inputSchema.properties : {};
  const inputs = Object.entries(props).map(([key, value]) => ({ key, value, pin: isRecord(value) ? value : {} }));
  const calls = tools.flatMap((x): Call[] => {
    const action = String(x.actionKey ?? x.tableId ?? "");
    const fn = CALL.exec(action)?.[1] ?? null;
    if (isRecord(x.inputMappingConfig)) return action ? [{ action, fn, fields: Object.entries(x.inputMappingConfig).map(([key, value]) => ({ key, value })) }] : [];
    // With nothing mapped, a function takes the step's own inputs.
    return fn ? [{ action, fn, fields: inputs }] : [];
  });
  // One that can't be read hides who gets it.
  if (calls.length !== tools.length) return [];
  const sub = n.raw.subworkflowId ?? (isRecord(n.raw.nodeConfig) ? n.raw.nodeConfig.subworkflowId : undefined);
  return typeof sub === "string" ? [...calls, { action: sub, fn: sub.replace(/^workflow:/, ""), fields: inputs }] : calls;
}

/** Whether a field may say who gets it. What Greenware doesn't know counts, where the call is known to send. */
function isPerson(c: Call, key: string, strict: boolean): boolean {
  const [container, field] = key.includes("|") ? [true, key.slice(key.indexOf("|") + 1)] : [false, key];
  const name = wordsOf(field);
  const known = RECORDED.get(c.action);
  if (known) return known.includes(key);
  if (HTTP.test(c.action)) return !isGet(c);
  // Bound beside the container and not under it, a CRM drops it.
  if (/(?:^|-)(?:create|update|upsert)-object$/.test(c.action)) return container && PERSON.test(name);
  if (PERSON.test(name)) return true;
  return !container && strict && !CONTENT.test(name);
}

const isGet = (c: Call) => { const m = c.fields.find((x) => x.key === "method")?.value; return isRecord(m) && m.type === "static" && /^(?:get|head)$/i.test(String(m.value)); };
const pinOf = (v: unknown): { from: string; path: string } | null => (isRecord(v) && typeof v.sourceNodeId === "string" ? { from: v.sourceNodeId, path: String(v.sourcePath ?? "$") } : null);
/** The one output a mapped field takes as it is, or null when it is made of anything else. */
function pinFor(n: BuiltNode, value: unknown): { from: string; path: string } | null {
  const name = isRecord(value) && value.type === "reference" ? /^\s*\{\{\s*([A-Za-z_]\w*)\s*\}\}\s*$/.exec(String(value.expression ?? ""))?.[1] : undefined;
  if (!name) return null;
  const bound = isRecord((value as Raw).sourceBindings) ? ((value as Raw).sourceBindings as Raw)[name] : undefined;
  const props = isRecord(n.raw.inputSchema) ? n.raw.inputSchema.properties : undefined;
  return pinOf(bound ?? (isRecord(props) ? props[name] : undefined));
}

// ---------------------------------------------------------------------------------------------------------------------
// Never with nobody

/** Whether every way to a step passes this WHO_NODE step, and then a conditional's route that runs only when its send_to isn't empty. */
function onlyWithSomeone(graph: unknown, nodes: readonly BuiltNode[], step: string, from: string, who: ReadonlySet<string>): boolean {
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
    const gate = nodes.find((n) => n.id === e.from)!;
    return !!gate && nodeKind(gate.type) === "conditional" && opensForSomeone(gate, e, from) && (!who.has(from) || !around(gate.id, (x) => x.from === from));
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
