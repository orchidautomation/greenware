import catalog from "../clay/action-catalog.json" with { type: "json" };
import { WRITE_WORDS } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER, TRIGGER_TYPES } from "../clay/triggers.ts";
import type { Factory } from "./factory.ts";
import { type DoorSwitch, isDryRun, nodeFacts, nodeReach } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { playDir, type PlayRef } from "./play.ts";
import { readOnlyCommand, readOnlyIds } from "./read-only-functions.ts";
import { declaredWriteSwitches } from "./standard-constraints.ts";

/**
 * The one reader of a draft: which steps a run reaches, which routes the draft's own values close, what each step does,
 * and what is inside the functions and agents it calls. It decides nothing. The two rules built on it do:
 *
 *   - made-guard.ts (ORCHID-739): nothing invented is saved or sent
 *   - test-guard.ts (ORCHID-752): no test leaves Clay
 *
 * Two questions, because the answers differ:
 *
 *   draftWrites  a run of the whole draft. A route is closed when its rule can't be true for the values the draft
 *                itself fixes, and a call is off when a declared write switch holds its dry-run value.
 *   stepWrites   a test of one step (`nodes test`, with or without --from-here). Nothing the draft fixes proves
 *                anything: --inputs replaces a step's inputs, --source-run brings another run's, and no route is taken.
 *
 * A value from a row or from the workflow's own inputs never proves anything, in either. Both answer with every step
 * that isn't proven to write nothing, so an empty list is the only yes. Pure but for `facts.read`, which reads Clay.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Reads Clay: the answer, or undefined when it couldn't be read. */
export type ReadJson = (args: string[]) => unknown;

/**
 * What a step may do. Known: `sends` sends or writes outside Clay; `saves` can add a record to Audiences; `changes`
 * only updates one that exists. Not known: `unproven` is a function or an agent Clay doesn't show in full, which a
 * person may declare read-only; `unsure` is any other step Greenware can't judge; `unread` is the draft itself.
 */
export type WriteKind = "sends" | "saves" | "changes" | "unproven" | "unsure" | "unread";
/** What a step is known to do, whatever else can't be read. */
export const KNOWN: ReadonlySet<WriteKind> = new Set(["sends", "saves", "changes"]);
/** Writes to Clay's own Audiences. They leave Clay only through something live that starts from Audiences (startsFromAudiences). Any other finding may leave it by itself. */
export const STAYS_IN_CLAY: ReadonlySet<WriteKind> = new Set(["saves", "changes"]);

export interface WriteStep {
  /** The step's id, or "" when the draft itself is what can't be read. */
  id: string;
  name: string;
  /** In plain words, after the step's name: `writes to Audiences`. */
  why: string;
  kind: WriteKind;
  /** The function or agent a person may declare read-only, when that would settle it. */
  declare?: string;
}

/** What a draft is read with. */
export interface DraftFacts {
  switches: readonly DoorSwitch[];
  /** Table functions and Claygents a person says only read, by bare id. Used only where Clay doesn't show what they do. */
  readOnly: ReadonlySet<string>;
  client: string;
  read: ReadJson;
}
/** The facts for one judgment. Each answer from Clay is read once and kept, so make new facts to judge again. */
export function draftFacts(f: Factory, play: PlayRef, read: ReadJson): DraftFacts {
  const answers = new Map<string, unknown>();
  const once: ReadJson = (args) => {
    const key = args.join(" ");
    if (!answers.has(key)) answers.set(key, read(args));
    return answers.get(key);
  };
  const switches = declaredWriteSwitches(playDir(f, play));
  // A function the client's own standards say writes is never also one that only reads.
  const writers = new Set(switches.map((w) => w.function));
  return { switches, readOnly: new Set([...readOnlyIds(f, play.client)].filter((id) => !writers.has(id))), client: play.client, read: once };
}

/** The value the caller of a function fixes on one of its inputs; undefined when it fixes none. */
type Given = (input: string) => unknown;
const NOTHING_FIXED: Given = () => undefined;

export const UNREAD: WriteStep = { id: "", name: "the draft", why: "can't be read in full, so Greenware can't tell what it writes", kind: "unread" };
const FUNCTION = /^(?:clay_function:(?:function:)?([^/]+)\/|subworkflow:(.+)$)/;
const MAX_DEPTH = 5;

// ---------------------------------------------------------------------------------------------------------------------
// What a step does

/** The actions Clay's own list gives a label. One that isn't proven to stay inside Clay is known to reach outside it. */
const LABELLED: ReadonlySet<string> = new Set((catalog.actions as { package: string; key: string; labels: string[] }[]).filter((a) => a.labels.length).map((a) => `${a.package}/${a.key}`));

/** Whether every place a step holds this HTTP action fixes a method that only reads. */
function onlyGets(v: unknown, action: string): boolean {
  if (Array.isArray(v)) return v.every((x) => onlyGets(x, action));
  if (!isRecord(v)) return true;
  if (v.actionKey === action) {
    const method = isRecord(v.inputMappingConfig) ? v.inputMappingConfig.method : undefined;
    if (!isRecord(method) || method.type !== "static" || !/^(get|head)$/i.test(str(method.value).trim())) return false;
  }
  return Object.values(v).every((x) => onlyGets(x, action));
}

type Finding = Omit<WriteStep, "id" | "name">;

/** Whether an action, as nodeFacts records it, writes to Clay's Audiences. */
function writesAudiences(tool: string): boolean {
  const action = /^clay_action:[^/]*\/([^?]*)/.exec(tool)?.[1] ?? "";
  return /(?:^|-)audiences?(?:-|$)/.test(action) && WRITE_WORDS.test(action);
}

/** What one Clay action does, as nodeFacts records it (`clay_action:<package>/<key>`), or null when it is proven to write nothing. `body` holds its settings. */
function actionWrites(tool: string, nodeType: string, body: unknown): Finding | null {
  const [, id = "", action = ""] = /^clay_action:([^/]*\/([^?]*))/.exec(tool) ?? [];
  // An update needs a record that exists; every other write can add one.
  if (writesAudiences(tool)) return { why: "writes to Audiences", kind: action.startsWith("update-") ? "changes" : "saves" };
  if (nodeReach(nodeType === "agent" ? "tool" : nodeType, [tool]).inside) return null;
  if (/(?:^|-)http(?:-|$)/.test(action)) {
    return onlyGets(body, action) ? { why: "calls a web address, and Greenware can't prove that it only reads", kind: "unsure" } : { why: `can send to a web address (${action}, with a method that isn't fixed at GET)`, kind: "sends" };
  }
  return WRITE_WORDS.test(action) || LABELLED.has(id) ? { why: `writes or sends outside Clay (${action})`, kind: "sends" } : { why: "may write or send: Greenware can't prove it only reads", kind: "unsure" };
}

/** Everything one step may write, empty when it is proven to write nothing. `inputs` gives the values the draft fixes on it. */
function writesOf(body: Raw, facts: DraftFacts, inputs: Given, seen: readonly string[]): WriteStep[] {
  const { nodeType, tools = [] } = nodeFacts(body);
  const id = idOf(body);
  const name = str(body.name).trim() || id || "a step with no name";
  if (!nodeType) return [{ id, name, why: "is of a type Greenware doesn't know", kind: "unsure" }];
  const found: Finding[] = tools.flatMap((tool): Finding[] => {
    const fn = FUNCTION.exec(tool);
    // A function a declared switch holds in dry run.
    if (fn && isDryRun(body, tool, facts.switches)) return [];
    if (fn) return functionWrites((fn[1] ?? fn[2])!, facts, inputs, seen);
    if (tool === "message") return [{ why: "sends a message", kind: "sends" }];
    if (tool === "rep_task") return [{ why: "creates a rep task", kind: "sends" }];
    // An agent reads documents; any other tool it holds is a write unless it is proven to stay inside Clay.
    if (nodeType === "agent" && tool.startsWith("document_source:")) return [];
    const does = actionWrites(tool, nodeType, body);
    return does ? [nodeType === "agent" && does.kind === "unsure" ? { ...does, kind: "unproven" } : does] : [];
  });
  if (nodeType === "agent") found.push(...agentWrites(body, facts));
  else if (!tools.length && !nodeReach(nodeType, []).inside) found.push({ why: "may write or send: Greenware can't tell what it does", kind: "unsure" });
  // One finding of a kind is enough to name the step.
  return [...new Map(found.map((x) => [`${x.kind}\n${x.declare ?? ""}`, { id, name, ...x }])).values()];
}

/** Clay didn't show it in full, so it counts as a write unless a person declared it. */
const unproven = (what: string, id: string, facts: DraftFacts): Finding[] =>
  facts.readOnly.has(id) ? [] : [{ why: `${what}, so it counts as a write. If it only reads, say so once with ${readOnlyCommand(facts.client, id)}`, kind: "unproven", declare: id }];

// ---------------------------------------------------------------------------------------------------------------------
// Inside a function or an agent

/** What a called function may write: a table function by its columns, a workflow function by its published steps. */
function functionWrites(id: string, facts: DraftFacts, inputs: Given, seen: readonly string[]): Finding[] {
  if (!/^wf_[A-Za-z0-9_-]+$/.test(id)) return tableWrites(id, facts);
  const unread: Finding[] = [{ why: `calls the function ${id}, whose published steps Greenware can't read, so it counts as a write`, kind: "unproven" }];
  if (seen.includes(id) || seen.length >= MAX_DEPTH) return unread;
  // The caller runs the published version, so that one is read. The draft proves nothing about it, even when the newest
  // version is the published one: a draft edited back to an older version makes no new version.
  const wf = facts.read(["workflows", "get", id]);
  const published = isRecord(wf) ? str(wf.publishedSnapshotId) : "";
  const graph = published ? snapshotGraph(facts.read(["workflows", "snapshots", "get", id, published]), id, published) : null;
  if (!graph?.nodes.length) return unread;
  // What the caller fixes on the function's inputs is what its own routes see.
  return reached(graph, null, facts, inputs, [...seen, id]).map(({ id: _, name, ...w }) => ({ ...w, why: w.kind === "unread" ? `calls the function ${id}, whose steps can't be read in full, so it counts as a write` : `calls a function that runs "${name}", which ${w.why}` }));
}

/**
 * `workflows snapshots get` as `graph get` shows a graph, or null when it isn't the version asked for. The fields of a
 * node and a connection are Clay's own (its help). ASSUMED: `nodeConfig` holds a step's settings under the names
 * `graph get` uses, a default route's handle is "default", and what a connection starts from without being a step is a
 * trigger. Settings under other names prove nothing: the step they would settle counts as a write, the route as open.
 */
export function snapshotGraph(answer: unknown, workflowId: string, snapshotId: string): { nodes: Raw[]; summary: { edges: Raw[]; triggers: Raw[] } } | null {
  if (!isRecord(answer) || answer.id !== snapshotId || !isRecord(answer.workflow) || answer.workflow.id !== workflowId) return null;
  if (!Array.isArray(answer.nodes) || !answer.nodes.every(isRecord) || !Array.isArray(answer.edges) || !answer.edges.every(isRecord)) return null;
  const nodes = (answer.nodes as Raw[]).map((n) => ({ ...(isRecord(n.nodeConfig) ? n.nodeConfig : {}), ...Object.fromEntries(Object.entries(n).filter(([, v]) => v !== null && v !== undefined)) }));
  const edges = (answer.edges as Raw[]).map((e): Raw => {
    const handle = isRecord(e.metadata) ? e.metadata.conditionalSourceHandle : undefined;
    return typeof handle === "string" ? { routingCriteria: handle, ...e } : e;
  });
  const steps = new Set(nodes.map(idOf));
  const from = new Set(edges.flatMap((e) => edgeSource(e) ?? []).filter((id) => !steps.has(id)));
  return { nodes, summary: { edges, triggers: [...from].map((id) => ({ id })) } };
}

/**
 * What a table function may write, by its columns (`tables columns get`). A plain or formula column writes nothing. An
 * action column is judged as a step with that action is. A column that writes decides, whatever a person declared.
 */
export function tableWrites(id: string, facts: DraftFacts): Finding[] {
  const answer = /^t_[A-Za-z0-9_-]+$/.test(id) ? facts.read(["tables", "columns", "get", id]) : undefined;
  const columns = isRecord(answer) && !str(answer.cursor) && answer.hasMore !== true && answer.truncated !== true && Array.isArray(answer.data) && answer.data.length && answer.data.every(isRecord) ? (answer.data as Raw[]) : null;
  if (!columns) return unproven(`calls the table function ${id}, whose columns Greenware couldn't read in Clay`, id, facts);
  const known: Finding[] = [];
  let unclear: string | undefined;
  for (const c of columns) {
    if (c.type === "basic" || c.type === "source") continue;
    const settings = isRecord(c.settings) ? c.settings : {};
    const key = str(settings.actionKey);
    const column = `"${(str(c.name).trim() || str(c.id)).replace(/\s+/g, " ").slice(0, 80)}"`;
    // A column that calls another function shows no steps of its own.
    const does = c.type === "action" && key && !/subroutine/i.test(key) ? actionWrites(`clay_action:${str(settings.actionPackageId)}/${key.replaceAll("?", "%3F")}`, "tool", undefined) : { why: "", kind: "unsure" as const };
    // An HTTP column may only read: how a column keeps its method isn't documented, so nothing here says which.
    if (does && KNOWN.has(does.kind) && !/(?:^|-)http(?:-|$)/.test(key)) known.push({ kind: does.kind, why: `calls the table function ${id}, whose column ${column} ${does.why}` });
    else if (does) unclear ??= column;
  }
  return known.length ? known : unclear ? unproven(`calls the table function ${id}, and Clay doesn't show what its column ${unclear} does`, id, facts) : [];
}

/**
 * What an agent may do. Its tools are on its Claygent, never on the step (`clay claygents get --help`), and that command
 * shows the current version only. So the tools count for the step when it can use no other version: it names the
 * current one, or there has only ever been one. Searching the web and reading documents are safe; any other tool is a
 * write. An agent with no Claygent has its whole configuration on the step.
 */
export function agentWrites(body: Raw, facts: DraftFacts): Finding[] {
  const id = str(body.agentClaygentId);
  if (!id) {
    const whole = str(body.agentPrompt) !== "" && Array.isArray(body.tools) && !Object.entries(body).some(([k, v]) => /claygent|mcp/i.test(k) && v !== null && v !== "" && v !== undefined);
    // Its own tools were judged as a step's are.
    return whole ? [] : [{ why: "is an agent whose tools the draft doesn't show, so it counts as a write", kind: "unproven" }];
  }
  // Clay keeps these itself and doesn't return them (`clay claygents get --help`), whatever id the step names.
  if (body.agentType === "account") return unproven(`is an agent with account context (${id}), whose tools Clay doesn't show`, id, facts);
  return claygentWrites(id, facts, Object.entries(body).flatMap(([k, v]) => (/version/i.test(k) && /agent/i.test(k) && v !== null && v !== undefined ? [String(v)] : [])));
}

/** What a saved Claygent may do. `pins` are the versions the step names, none when it names none. */
export function claygentWrites(id: string, facts: DraftFacts, pins: readonly string[] = []): Finding[] {
  const agent = /^[A-Za-z0-9_-]+$/.test(id) ? facts.read(["claygents", "get", id]) : undefined;
  if (!isRecord(agent) || agent.id !== id || !Array.isArray(agent.tools) || !agent.tools.every(isRecord) || !isRecord(agent.version)) return unproven(`is an agent (${id}) whose tools Clay didn't show`, id, facts);
  const writes = (agent.tools as Raw[]).find((x) => x.type !== "document_source");
  if (writes) return [{ why: `is an agent that can use ${str(writes.key) || (isRecord(writes.routine) ? str(writes.routine.id) : "") || str(writes.type) || "a tool"}, which may write or send`, kind: "sends" }];
  const { id: current, number } = agent.version;
  if (pins.length ? pins.every((v) => v === current || v === String(number)) : number === 1) return [];
  return unproven(`is an agent (${id}) of which Clay shows only the current version, and this step may use an older one`, id, facts);
}

// ---------------------------------------------------------------------------------------------------------------------
// What a write to Audiences can set off

/** Triggers that a change in Audiences can fire: a segment's members, the next sweep of one, or a signal on its records. */
const FROM_AUDIENCES: ReadonlySet<string> = new Set(["audience_segment", "audience_scheduled", SIGNAL_EVENT_TRIGGER]);
/** Triggers that only a person, a time, a request, a file or another source fires. A type that is in neither list counts as one that may. */
const FROM_ELSEWHERE: ReadonlySet<string> = new Set([...TRIGGER_TYPES.filter((x) => !FROM_AUDIENCES.has(x)), "webhook_subscription"]);
/** Clay's own words (its help) for one that isn't running. Any other status counts as running. */
const STOPPED_SIGNAL: ReadonlySet<unknown> = new Set(["Paused", "Errored", "Disabled", "Testing"]);
const STOPPED_SYNC: ReadonlySet<unknown> = new Set(["DRAFT", "PAUSED"]);
const ENDED_SYNC: ReadonlySet<unknown> = new Set(["DONE", "FAILED", "BULK_ENRICHMENT_FAILED"]);
const MAX_PAGES = 5;
/** Each table takes a read of its own, and every test waits for them. A workspace with more counts as unread. */
const MAX_TABLES = 20;

/** Every row of a list, or null when it can't be read to its end. */
function everyRow(read: ReadJson, args: readonly string[]): Raw[] | null {
  const rows: Raw[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = read([...args, ...(cursor ? ["--cursor", cursor] : [])]);
    if (!isRecord(answer) || !Array.isArray(answer.data) || !answer.data.every(isRecord) || answer.hasMore === true || answer.truncated === true) return null;
    rows.push(...(answer.data as Raw[]));
    cursor = str(answer.cursor);
    if (!cursor) return rows;
  }
  return null;
}

/**
 * What in the workspace is live and starts from Audiences records, a segment or a field change, in words that finish
 * "writes to Audiences, and …"; null when Clay shows there is nothing. A test's row can be a real person, and what it
 * saves could make another workflow message them. What can't be read counts, so null is the only yes.
 *
 * Clay shows it in five lists (each command's help): published workflow triggers, signals, active sequences, ad syncs,
 * and tables, whose source is only on the table itself. A draft's own trigger isn't live, so a play never stops itself.
 */
export function startsFromAudiences(read: ReadJson): string | null {
  const named = (x: Raw) => `"${(str(x.name).trim() || str(x.id)).replace(/[\s\p{Cc}]+/gu, " ").slice(0, 80)}"`;
  const unread = (what: string) => `Clay didn't show every ${what} in this workspace, so something live may start from Audiences`;

  const triggers = ["workflows", "triggers", "list"];
  const published = read([...triggers, "--scope", "live"]);
  const live = isRecord(published) && published.scope === "live" ? everyRow(() => published, triggers) : null;
  // The live list holds published triggers only, so there just a paused one is stopped. It leaves out a published one
  // whose settings Clay can't work out (its help); the other list has it, with the version that is live.
  const all = live && everyRow(read, triggers);
  if (!live || !all) return unread("published trigger");
  const ids = new Set(live.map((x) => str(x.id)));
  const starts = [...live, ...all.filter((x) => !ids.has(str(x.id)) && (x.status !== "draft" || !!x.liveVersionId))].find((x) => x.status !== "paused" && !FROM_ELSEWHERE.has(str(x.triggerType)));
  if (starts) {
    const wf = isRecord(starts.reactionSettings) ? str(starts.reactionSettings.workflowId) : "";
    return `the live workflow ${wf || "behind trigger " + str(starts.id)} ${FROM_AUDIENCES.has(str(starts.triggerType)) ? "starts" : "may start"} from Audiences (${str(starts.triggerType) || "an unknown"} trigger)`;
  }

  const signals = everyRow(read, ["signals", "list"]);
  if (!signals) return unread("signal");
  const signal = signals.find((x) => !STOPPED_SIGNAL.has(x.runStatus) && (!isRecord(x.input) || (x.input.audiences !== null && x.input.audiences !== undefined) || (isRecord(x.signal) && x.signal.type === "AudienceFieldChange")));
  if (signal) return `the running signal ${named(signal)} watches Audiences records`;

  const sequences = everyRow(read, ["sequences", "list", "--filter", "status=active", "--limit", "100"]);
  if (!sequences) return unread("active sequence");
  const sequence = sequences.find((x) => x.audience !== null && x.audience !== undefined);
  if (sequence) return `the active sequence ${named(sequence)} takes its leads from an audience`;

  const syncs = everyRow(read, ["ad-syncs", "list", "--limit", "100"]);
  if (!syncs) return unread("ad sync");
  const sync = syncs.find((x) => !STOPPED_SYNC.has(x.status) && !(ENDED_SYNC.has(x.status) && isRecord(x.schedule) && x.schedule.scheduleType === "ONE_TIME"));
  if (sync) return `the ad sync ${named(sync)} pushes an audience to an ad platform`;

  const tables = everyRow(read, ["tables", "list", "--limit", "100"]);
  if (!tables || tables.length > MAX_TABLES) return unread("table");
  for (const table of tables) {
    const columns = /^t_[A-Za-z0-9_-]+$/.test(str(table.id)) ? everyRow(read, ["tables", "columns", "get", str(table.id)]) : null;
    if (!columns?.length) return unread("table's source");
    const sources = columns.filter((c) => c.type === "source").map((c) => (Array.isArray(c.sources) && c.sources.every(isRecord) ? (c.sources as Raw[]) : null));
    if (sources.includes(null)) return unread("table's source");
    if (sources.some((x) => x!.some((s) => (s.audience !== null && s.audience !== undefined) || /audience/i.test(str(s.sourceType))))) return `the table ${named(table)} takes its rows from an audience`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Which steps a run reaches

interface Route { from: string; to: string; rule?: string; isDefault: boolean }

/** Every connection, with its route; null when one has an end that can't be read. A pair a node lists itself isn't taken again from the summary, which may leave the route out, unless that names another route. */
function routesOf(nodes: readonly Raw[], summary: unknown): Route[] | null {
  if (!Array.isArray(summary)) return null;
  let complete = true;
  const route = (e: unknown, from: string | null, to: string | null): Route[] => {
    if (!from || !to || !isRecord(e)) {
      complete = false;
      return [];
    }
    const rule = e.ruleId ?? e.routeId ?? (e.routingCriteria === "default" ? undefined : e.routingCriteria);
    return [{ from, to, ...(typeof rule === "string" ? { rule } : {}), isDefault: e.isDefaultRoute === true || e.routingCriteria === "default" }];
  };
  const edges = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const own = nodes.flatMap((n) => edges(n.incomingEdges).flatMap((e) => route(e, edgeSource(e), idOf(n))));
  const listed = new Set(own.map((e) => `${e.from}\n${e.to}`));
  const others = [
    ...nodes.flatMap((n) => edges(n.outgoingEdges).flatMap((e) => route(e, idOf(n), edgeTarget(e)))),
    ...summary.flatMap((e) => route(e, edgeSource(e), edgeTarget(e))),
  ];
  // Another known route between the same two steps is a second way in.
  const rules = new Map(nodes.map((n) => [idOf(n), new Set(list(isRecord(n.rulesConditionalConfig) ? n.rulesConditionalConfig.rules : undefined).map((x) => x.id))]));
  const same = (e: Route) => own.some((o) => o.from === e.from && o.to === e.to && (e.isDefault ? o.isDefault : o.rule === e.rule));
  const adds = (e: Route) => !listed.has(`${e.from}\n${e.to}`) || ((e.isDefault || (e.rule !== undefined && !!rules.get(e.from)?.has(e.rule))) && !same(e));
  return complete ? [...own, ...others.filter(adds)] : null;
}

const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/** A draft's steps by id, its triggers, and what the caller fixes on their inputs when the draft is a function's. */
interface Draft { byId: ReadonlyMap<string, Raw>; triggers: ReadonlySet<string>; given: Given }

/** A code step's output: this text, or nothing when the step fails. So it can be told from another value, never relied on. */
class AtMost { constructor(readonly text: string) {} }

/** Ways code can set a field without spelling its name next to a value: a spread, a merge, a key that is computed. */
const LOOSE_KEYS = [
  /\*\*|\.\.\.|\|=?|\\[xuN]/,
  /\b(?:update|setdefault|fromkeys|assign|fromEntries|zip|loads?|parse|exec|eval|setattr|globals|locals)\b|\bdict\s*\(/,
  /\bfor\b[^\n]*\bin\b[^\n}]*\}/,
  /[{,]\s*(?:\[|[A-Za-z_][\w.]*\s*:)/,
  /\[\s*[A-Za-z_][^\]'"]*\]\s*=(?!=)/,
  /['"]\s*[+%]?\s*f?['"]\w*['"]\s*[:\]]/,
];

/** Whether code starts with one object written out in full, with nothing after it that could swap it for another value. */
function objectAlone(code: string): boolean {
  if (code[0] !== "{") return false;
  let depth = 0;
  for (const m of code.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[{}]/g)) {
    depth += m[0] === "{" ? 1 : m[0] === "}" ? -1 : 0;
    if (!depth) return /^[ \t]*(?:[\n#;}]|$)/.test(code.slice(m.index + m[0].length));
  }
  return false;
}

/**
 * The one text a code step ever gives a field, or undefined. Its name appears only beside that text, nothing else could
 * set it, and everything the step returns is an object spelled out in the code, never one a row brought.
 */
function onlyText(code: string, field: string): AtMost | undefined {
  if (LOOSE_KEYS.some((x) => x.test(code))) return undefined;
  const named = code.split(new RegExp(`\\b${field}\\b`)).length - 1;
  const set = [...code.matchAll(new RegExp(`(['"])${field}\\1\\s*(?::|\\]\\s*=(?!=))\\s*(['"])([^'"\\\\\\n{}]*)\\2\\s*(?=[,}\\n#;]|$)`, "g"))].map((m) => m[3]!);
  if (!named || set.length !== named || new Set(set).size !== 1) return undefined;
  const main = code.slice(Math.max(0, code.search(/\bdef\s+main\b/)));
  const spelledOut = (value: string): boolean => {
    if (value.startsWith("{")) return objectAlone(value);
    const name = /^([A-Za-z_]\w*)\s*(?:[\n#;}]|$)/.exec(value)?.[1];
    const given = name ? [...code.matchAll(new RegExp(`(?<![\\w.\\]])${name}\\s*=(?!=)\\s*`, "g"))] : [];
    return given.length > 0 && given.every((m) => objectAlone(code.slice(m.index + m[0].length)));
  };
  const returned = [...main.matchAll(/\breturn\b[ \t]*/g)].map((m) => main.slice(m.index + m[0].length));
  return returned.length && returned.every(spelledOut) ? new AtMost(set[0]!) : undefined;
}

/** The fixed value a step's input holds in the draft, or undefined when nothing known settles it. */
function fixedInput(node: Raw, input: string, draft: Draft, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  /** A mapping's value: its own, or the one the input it names is pinned to. */
  const settle = (at: Raw, mapping: unknown): unknown => {
    if (!isRecord(mapping)) return undefined;
    if (mapping.type === "static") return mapping.value;
    const ref = mapping.type === "reference" ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(mapping.expression))?.[1] : undefined;
    if (!ref) return undefined;
    // Clay may pin the name on the mapping itself, which then decides.
    const bound = isRecord(mapping.sourceBindings) ? mapping.sourceBindings[ref] : undefined;
    return fixedInput({ inputSchema: bound === undefined ? at.inputSchema : { properties: { [ref]: bound } } }, ref, draft, depth + 1);
  };
  const pinned = (): unknown => {
    const props = isRecord(node.inputSchema) && isRecord(node.inputSchema.properties) ? node.inputSchema.properties : {};
    const pin = isRecord(props[input]) ? props[input] : {};
    const from = str(pin.sourceNodeId);
    const path = /^\$\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(str(pin.sourcePath))?.[1];
    if (!path) return undefined;
    if (draft.triggers.has(from)) return draft.given(path);
    const source = draft.byId.get(from);
    if (!source || path.includes(".")) return undefined;
    if (source.nodeType === "code") return onlyText(str(source.code), path);
    if (source.nodeType !== "merge") return undefined;
    const set = isRecord(source.mergeInputMappingConfig) ? source.mergeInputMappingConfig[path] : undefined;
    if (!isRecord(set) || !Array.isArray(set.candidates)) return settle(source, set);
    // A merge takes its first value that isn't empty; one nobody can tell leaves the rest open.
    for (const c of set.candidates) {
      const value = settle(source, c);
      if (value === undefined || value instanceof AtMost) return undefined;
      if (value !== null && value !== "") return value;
    }
    return undefined;
  };
  const own = isRecord(node.inputMappingConfig) ? node.inputMappingConfig[input] : undefined;
  return own !== undefined ? settle(node, own) : pinned();
}

type Held = string | number | boolean;
/** Whether Clay could take two values for the same one: case, spaces and the type they are written in are ignored. */
const alike = (a: Held, b: Held) => {
  const [x, y] = [String(a).trim().toLowerCase(), String(b).trim().toLowerCase()];
  return x === y || (x !== "" && y !== "" && Number(x) === Number(y));
};

/**
 * Whether a rule is settled by the values the draft fixes: false when it can't be true, true when it always is, null
 * when a row decides. Read by what it compares, not by the input's name, so a kill switch fixed at off counts as
 * `run_mode` fixed at test does.
 */
function settled(condition: unknown, value: (input: string) => unknown): boolean | null {
  if (!isRecord(condition)) return null;
  if (condition.type === "GroupOp") {
    const items = (Array.isArray(condition.items) ? condition.items : []).map((i) => settled(i, value));
    if (!items.length) return null;
    if (condition.combinationMode === "And") return items.includes(false) ? false : items.every((x) => x === true) ? true : null;
    if (condition.combinationMode === "Or") return items.includes(true) ? true : items.every((x) => x === false) ? false : null;
    return null;
  }
  if (condition.type !== "BinOp" || !Array.isArray(condition.dataPath) || condition.dataPath.length !== 1) return null;
  const held = value(String(condition.dataPath[0]));
  // A code step that only ever says "live" can't make a rule for "off" true. It can fail, so it makes none true either.
  if (held instanceof AtMost) return condition.operator === "Equal" && ["string", "number"].includes(typeof condition.value) && String(condition.value).trim() !== "" && !alike(held.text, condition.value as Held) ? false : null;
  // An empty value equals no value and is not true.
  if (held === null) return condition.operator === "True" || (condition.operator === "Equal" && ["string", "number"].includes(typeof condition.value) && String(condition.value).trim() !== "") ? false : null;
  if (!["string", "number", "boolean"].includes(typeof held) || (typeof held === "string" && !held.trim())) return null;
  if (condition.operator === "True" || condition.operator === "False") return typeof held === "boolean" ? held === (condition.operator === "True") : null;
  const wanted = condition.value;
  if (!["string", "number", "boolean"].includes(typeof wanted) || (condition.operator !== "Equal" && condition.operator !== "NotEqual")) return null;
  const same = held === wanted ? true : alike(held as Held, wanted as Held) ? null : false;
  return same === null ? null : condition.operator === "Equal" ? same : !same;
}

/**
 * Every step a run of the whole draft can reach that may write, from `workflows graph get --mode full`. `start` holds
 * the trigger's own ids; null means any trigger may start it. A step nothing is wired into counts as reached: the
 * wiring doesn't show what starts it. Empty is the only yes.
 */
export const draftWrites = (graph: unknown, start: readonly string[] | null, facts: DraftFacts): WriteStep[] => reached(graph, start, facts, NOTHING_FIXED, []);

/**
 * Every write a test of one step can make: that step, and with `fromHere` every step after it, whatever routes lie
 * between. Null when the step or its connections can't be read. Empty is the only yes.
 */
export function stepWrites(graph: unknown, nodeId: string, fromHere: boolean, facts: DraftFacts): WriteStep[] | null {
  if (!isRecord(graph) || !Array.isArray(graph.nodes) || !graph.nodes.every(isRecord)) return null;
  const nodes = graph.nodes as Raw[];
  const ids = new Set([nodeId]);
  if (fromHere) {
    const routes = routesOf(nodes, isRecord(graph.summary) ? graph.summary.edges : undefined);
    if (!routes) return null;
    for (const id of ids) for (const e of routes) if (e.from === id) ids.add(e.to);
  }
  const steps = nodes.filter((n) => ids.has(idOf(n)));
  // No declared switch either: the test's own inputs decide what it holds.
  return steps.length === ids.size ? steps.flatMap((n) => writesOf(n, { ...facts, switches: [] }, NOTHING_FIXED, [])) : null;
}

/** draftWrites, for a draft or for a function's published steps, whose caller may fix its inputs. */
function reached(graph: unknown, start: readonly string[] | null, facts: DraftFacts, given: Given, seen: readonly string[]): WriteStep[] {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes || !isRecord(graph) || !isRecord(graph.summary) || !nodes.every(idOf)) return [UNREAD];
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const triggers = new Set([...list(graph.summary.triggers).flatMap((t) => [str(t.id), str(t.nodeId)]), ...nodes.filter((n) => n.nodeType === "trigger").map(idOf)].filter(Boolean));
  const draft: Draft = { byId, triggers: start ? new Set(start) : triggers, given };
  const routes = routesOf(nodes, graph.summary.edges);
  const steps = nodes.filter((n) => n.nodeType !== "trigger");
  const writes = (ns: readonly Raw[]) => ns.flatMap((n) => writesOf(n, facts, (path) => (path.includes(".") ? undefined : fixedInput(n, path, draft)), seen));
  // Two steps with one id can't be told apart, so neither can their routes.
  if (!routes || byId.size !== nodes.length) return [UNREAD, ...writes(steps)];
  const blocked = (e: Route): boolean => {
    const from = byId.get(e.from);
    if (!from || from.nodeType !== "conditional" || from.conditionalMode !== "rules") return false;
    const rules = isRecord(from.rulesConditionalConfig) ? list(from.rulesConditionalConfig.rules) : [];
    const is = (r: Raw) => settled(r.condition, (input) => fixedInput(from, input, draft));
    // The default route runs only when no rule is true.
    if (e.isDefault) return !e.rule && rules.some((r) => is(r) === true);
    const matching = rules.filter((r) => r.id === e.rule);
    return !!e.rule && matching.length === 1 && is(matching[0]!) === false;
  };
  const walk = (from: Iterable<string>, open: (e: Route) => boolean) => {
    const met = new Set(from);
    for (const id of met) for (const e of routes) if (e.from === id && open(e)) met.add(e.to);
    return met;
  };
  const isStep = (id: string) => byId.has(id) && byId.get(id)!.nodeType !== "trigger";
  // What starts a run: this trigger, when the wiring shows it. Only a known trigger is left out as another way in, and
  // steps no way in leads to count too.
  const entries = new Set(routes.map((e) => e.from).filter((id) => !isStep(id)));
  const mine = start?.filter((id) => entries.has(id)) ?? [];
  const starts = [...entries].filter((id) => !mine.length || mine.includes(id) || !triggers.has(id));
  const led = walk(entries, () => true);
  const orphans = steps.map(idOf).filter((id) => !led.has(id));
  const run = walk([...starts, ...orphans], (e) => !blocked(e));
  const missing = [...run].some((id) => !byId.has(id) && !entries.has(id));
  return [...(missing ? [UNREAD] : []), ...writes(steps.filter((n) => run.has(idOf(n))))];
}

// ---------------------------------------------------------------------------------------------------------------------
// What starts a run

export interface DraftTrigger { id: string; ids: string[]; settings: Raw; signal: boolean }

/** Each trigger of a draft that isn't sure to be something else than wanted, with every id its connections may use; null when they can't be read. */
export function draftTriggers(graph: unknown, read: ReadJson, signalsOnly: boolean): DraftTrigger[] | null {
  if (!isRecord(graph) || !isRecord(graph.summary) || !Array.isArray(graph.summary.triggers)) return null;
  const out: DraftTrigger[] = [];
  for (const t of graph.summary.triggers) {
    if (!isRecord(t) || !str(t.id)) return null;
    if (signalsOnly && str(t.triggerType) && t.triggerType !== SIGNAL_EVENT_TRIGGER) continue;
    const settings = read(["workflows", "triggers", "get", str(t.id)]);
    if (!isRecord(settings)) return null;
    out.push({ id: str(t.id), ids: [str(t.id), str(t.nodeId), str(settings.workflowNodeId)].filter(Boolean), settings, signal: (str(t.triggerType) || settings.triggerType) === SIGNAL_EVENT_TRIGGER });
  }
  return signalsOnly ? out.filter((t) => t.signal) : out;
}

/** Each signal trigger of a draft; null when they can't be read. */
export const signalTriggers = (graph: unknown, read: ReadJson) => draftTriggers(graph, read, true);

