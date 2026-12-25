import catalog from "../clay/action-catalog.json" with { type: "json" };
import { WRITE_WORDS, writesAudiences } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER, TRIGGER_TYPES } from "../clay/triggers.ts";
import type { Factory } from "./factory.ts";
import { type DoorSwitch, inputKey, isCallTo, isDryRun, literal, nodeFacts, nodeReach } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { canonical } from "./integrity.ts";
import { playDir, type PlayRef } from "./play.ts";
import { covers, loadReadOnly, readOnlyCommand, type ReadOnlyFunction, whatClayShows } from "./read-only-functions.ts";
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
 * person may declare read-only; `spreads` is a write to Audiences that something live may start from; `unsure` is any
 * other step Greenware can't judge; `unread` is the draft itself.
 */
export type WriteKind = "sends" | "saves" | "changes" | "spreads" | "unproven" | "unsure" | "unread";
/** What a step is known to do. Only for telling a table's writing column from one a person may settle. */
const KNOWN: ReadonlySet<WriteKind> = new Set(["sends", "saves", "changes"]);
/** Writes to Clay's own Audiences. In a test they count as such only while nothing live could start from them (`inATest`). Any other finding may leave Clay. */
export const STAYS_IN_CLAY: ReadonlySet<WriteKind> = new Set(["saves", "changes"]);
/** Whether what a step may do could leave Clay. What Greenware can't tell counts. The one policy for made events, typed rows and every test. */
export const leavesClay = (w: Pick<WriteStep, "kind">): boolean => !STAYS_IN_CLAY.has(w.kind);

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
  /** Table functions and Claygents a person says only read, each as it was then. Used only where Clay doesn't show what they do. */
  readOnly: readonly ReadOnlyFunction[];
  client: string;
  /** The play's own id: a declaration of something Clay doesn't show in full holds for one play. */
  play: string;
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
  return { switches, readOnly: loadReadOnly(f, play.client).functions.filter((x) => !writers.has(x.id)), client: play.client, play: play.id, read: once };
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

/** What one Clay action does, as nodeFacts records it (`clay_action:<package>/<key>`), or null when it is proven to write nothing. `body` holds its settings. */
function actionWrites(tool: string, nodeType: string, body: unknown): Finding | null {
  const [, id = "", pkg = "", action = ""] = /^clay_action:(([^/]*)\/([^?]*))/.exec(tool) ?? [];
  // An update needs a record that exists; every other write can add one.
  if (writesAudiences(pkg, action)) return { why: "writes to Audiences", kind: action.startsWith("update-") ? "changes" : "saves" };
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
    // A function a declared switch holds in dry run, in every place the step holds its input.
    if (fn && isDryRun(body, tool, facts.switches) && switchedOff(body, [tool], facts.switches)) return [];
    if (fn) return functionWrites((fn[1] ?? fn[2])!, facts, inputs, seen);
    if (tool === "message") return [{ why: "sends a message", kind: "sends" }];
    if (tool === "rep_task") return [{ why: "creates a rep task", kind: "sends" }];
    // An agent reads documents; any other tool it holds is a write unless it is proven to stay inside Clay.
    if (nodeType === "agent" && tool.startsWith("document_source:")) return [];
    const does = actionWrites(tool, nodeType, body);
    return does ? [nodeType === "agent" && does.kind === "unsure" ? { ...does, kind: "unproven" } : does] : [];
  });
  if (nodeType === "agent") found.push(...agentWrites(body, facts));
  // What a step calls says nothing about the rest of it when its type is unknown.
  else if (!found.some(leavesClay) && !(nodeReach(nodeType, []).inside || (tools.length && (["tool", "waterfall"].includes(nodeType) || (nodeType === "subworkflow_call" && tools.every((x) => FUNCTION.test(x)))))))
    found.push({ why: "may write or send: Greenware can't tell what it does", kind: "unsure" });
  // One finding of a kind is enough to name the step.
  return [...new Map(found.map((x) => [`${x.kind}\n${x.declare ?? ""}`, { id, name, ...x }])).values()];
}

/** Whether every place the step holds a declared switch's input holds it at its dry-run value. */
const switchedOff = (body: Raw, tools: readonly string[], switches: readonly DoorSwitch[]): boolean =>
  switches.filter((w) => tools.some((tool) => isCallTo(tool, w.function))).every((w) => Object.entries(w.writesWhen).every(([input, on]) => {
    const { mapped, pins, elsewhere } = placesOf(body, (k) => inputKey(k) === inputKey(input));
    return !elsewhere && !pins.length && mapped.every((m) => literal(m) === !on);
  }));

/** Clay didn't show it in full, so it counts as a write unless a person declared it as it is now. */
function unproven(what: string, id: string, facts: DraftFacts): Finding[] {
  const shown = whatClayShows(id, facts.read);
  if (covers(facts.readOnly, id, shown, facts.play)) return [];
  return [{ why: `${what}, so it counts as a write. If it only reads, say so with ${readOnlyCommand(facts.client, id, shown.whole ? undefined : facts.play)}`, kind: "unproven", declare: id }];
}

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
  return reached(graph, null, facts, inputs, [...seen, id]).map(({ id: _, name, ...w }) => ({ ...w, why: w.kind === "unread" ? `calls the function ${id}, whose steps can't be read in full, so it counts as a write` : `calls a function that runs "${name.replaceAll('"', "'")}", which ${w.why}` }));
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
  const empty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && !v.length);
  const nodes = (answer.nodes as Raw[]).map(({ nodeConfig, ...n }) => {
    if (!isRecord(nodeConfig)) return n;
    const shown = Object.fromEntries(Object.entries(n).filter(([, v]) => !empty(v)));
    // A setting the version holds twice, with two values, stays in both places: no reader takes either for fixed.
    const differs = Object.keys(shown).some((k) => !empty(nodeConfig[k]) && canonical(nodeConfig[k]) !== canonical(shown[k]));
    return { ...n, ...nodeConfig, ...shown, ...(differs ? { nodeConfig } : {}) };
  });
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
    if (c.type === "source") continue;
    const settings = isRecord(c.settings) ? c.settings : {};
    const key = str(settings.actionKey);
    // Whatever a column holds beside its own action is found as in a step (nodeFacts).
    const nested = nodeFacts({ nodeType: "tool", column: { ...c, settings: Object.values(settings) } }).tools ?? [];
    if (c.type === "basic" && !nested.length) continue;
    const column = `"${(str(c.name).trim() || str(c.id)).replace(/\s+/g, " ").replaceAll('"', "'").slice(0, 80)}"`;
    const own = c.type === "action" && key ? [`clay_action:${str(settings.actionPackageId)}/${key.replaceAll("?", "%3F")}`] : c.type === "basic" ? [] : [""];
    for (const tool of [...own, ...nested]) {
      // One that calls another function shows no steps of its own.
      const does = tool && !/subroutine/i.test(tool) && !FUNCTION.test(tool) ? actionWrites(tool, "tool", undefined) : { why: "", kind: "unsure" as const };
      // An HTTP action may only read: how a column keeps its method isn't documented, so nothing here says which.
      if (does && KNOWN.has(does.kind) && !/^clay_action:[^/]*\/(?:.*-)?http(?:-|$)/.test(tool)) known.push({ kind: does.kind, why: `calls the table function ${id}, whose column ${column} ${does.why}` });
      else if (does) unclear ??= column;
    }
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
  // Clay may keep them on the step or under nodeConfig, so every field is read wherever it is.
  const fields = everyField(body).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length));
  // Tools kept anywhere but on the step itself were judged only when they are actions.
  if (fields.some(([k, v]) => k === "tools" && v !== body.tools)) return [{ why: "is an agent that keeps tools where Greenware can't judge them, so it counts as a write", kind: "unproven" }];
  const ids = [...new Set(fields.flatMap(([k, v]) => (k === "agentClaygentId" ? [str(v)] : [])))];
  if (ids.length > 1 || ids[0] === "") return [{ why: "is an agent that names its Claygent in two places that differ, so it counts as a write", kind: "unproven" }];
  const id = ids[0];
  if (!id) {
    const whole = str(body.agentPrompt) !== "" && Array.isArray(body.tools) && !fields.some(([k]) => /claygent/i.test(k)) && !opensMore(body);
    // Its own tools were judged as a step's are.
    return whole ? [] : [{ why: "is an agent whose tools the draft doesn't show, so it counts as a write", kind: "unproven" }];
  }
  if (opensMore(body)) return [{ why: `is an agent (${id}) whose step turns on a browser or an MCP server, so it counts as a write`, kind: "unproven" }];
  // Clay keeps these itself and doesn't return them (`clay claygents get --help`), whatever id the step names.
  if (fields.some(([k, v]) => k === "agentType" && v === "account")) return unproven(`is an agent with account context (${id}), whose tools Clay doesn't show`, id, facts);
  return claygentWrites(id, facts, fields.flatMap(([k, v]) => (/version/i.test(k) && /agent/i.test(k) ? [String(v)] : [])));
}

/** Every field anywhere inside a value, with what it holds. */
const everyField = (v: unknown): [string, unknown][] => (Array.isArray(v) ? v.flatMap(everyField) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => [[k, x] as [string, unknown], ...everyField(x)]) : []);

/** Whether an agent's settings, on its step or its Claygent, turn on a browser or an MCP server. The names of its inputs and outputs aren't settings. */
const opensMore = (v: unknown): boolean =>
  Array.isArray(v) ? v.some(opensMore) : isRecord(v) && Object.entries(v).some(([k, x]) => !/^(?:input|output)Schema$/.test(k) && ((/mcp|browser/i.test(k) && ![null, undefined, "", false].includes(x as null) && !(Array.isArray(x) && !x.length)) || opensMore(x)));

/** What a saved Claygent may do. `pins` are the versions the step names, none when it names none. */
export function claygentWrites(id: string, facts: DraftFacts, pins: readonly string[] = []): Finding[] {
  const agent = /^[A-Za-z0-9_-]+$/.test(id) ? facts.read(["claygents", "get", id]) : undefined;
  if (!isRecord(agent) || agent.id !== id || !Array.isArray(agent.tools) || !agent.tools.every(isRecord) || !isRecord(agent.version)) return unproven(`is an agent (${id}) whose tools Clay didn't show`, id, facts);
  const writes = (agent.tools as Raw[]).find((x) => x.type !== "document_source");
  if (writes) return [{ why: `is an agent that can use ${str(writes.key) || (isRecord(writes.routine) ? str(writes.routine.id) : "") || str(writes.type) || "a tool"}, which may write or send`, kind: "sends" }];
  if (opensMore(agent)) return [{ why: `is an agent (${id}) that can use a browser or an MCP server, so it counts as a write`, kind: "unproven" }];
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
/**
 * Each table takes a Clay call of its own, one after the other, before every test that may save to Audiences, and all of
 * the workspace's lists together get 30 seconds (clayx METER_DEADLINE_MS). A workspace with more counts as unread.
 */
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
function startsFromAudiences(read: ReadJson): string | null {
  const named = (x: Raw) => `"${(str(x.name).trim() || str(x.id)).replace(/[\s\p{Cc}]+/gu, " ").replaceAll('"', "'").slice(0, 80)}"`;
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
  if (!tables) return unread("table");
  if (tables.length > MAX_TABLES) return `Greenware reads the source of at most ${MAX_TABLES} tables before a test and this workspace has ${tables.length}, so one of them may take its rows from Audiences. That limit is Greenware's own: a person deletes the tables nobody uses, or leaves this step to its first live check`;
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

/**
 * What these writes are when a test runs them. One to Audiences leaves Clay after all when something live in the
 * workspace may start from it, or when Clay doesn't show that nothing does. The workspace is read only for such a
 * write. Build's check and the gates judge the draft alone, so they don't ask.
 */
export function inATest(writes: readonly WriteStep[], facts: DraftFacts): WriteStep[] {
  const starts = writes.every(leavesClay) ? null : startsFromAudiences(facts.read);
  return writes.map((w) => (starts && !leavesClay(w) ? { ...w, kind: "spreads", why: `${w.why}, and ${starts}` } : w));
}

interface Route { from: string; to: string; rule?: string; isDefault: boolean }

/**
 * Every connection, with its route; null when one has an end that can't be read. A pair a node lists itself is taken
 * again from another list only for what that list adds: a route the node doesn't show, or one connection more. The
 * summary may leave a route's name out, or label it with something that names no route of that conditional: as many of
 * those as the node shows are the same ones.
 */
function routesOf(nodes: readonly Raw[], summary: unknown): Route[] | null {
  if (!Array.isArray(summary)) return null;
  let complete = true;
  const rules = new Map(nodes.map((n) => [idOf(n), isRecord(n.rulesConditionalConfig) ? list(n.rulesConditionalConfig.rules) : []]));
  const route = (e: unknown, from: string | null, to: string | null): Route[] => {
    if (!from || !to || !isRecord(e)) {
      complete = false;
      return [];
    }
    // Clay's reference says only that the summary's label is a text: it may be the rule's id or its name.
    const label = str(e.routingCriteria);
    const rule = e.ruleId ?? e.routeId ?? (label ? rules.get(from)?.find((r) => r.id === label || r.name === label)?.id : undefined);
    return [{ from, to, ...(typeof rule === "string" ? { rule } : {}), isDefault: e.isDefaultRoute === true || /^default$/i.test(label) }];
  };
  const edges = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const own = nodes.flatMap((n) => edges(n.incomingEdges).flatMap((e) => route(e, edgeSource(e), idOf(n))));
  const added = (others: Route[]): Route[] => {
    const left = [...own];
    /** Takes the node's own connection this one is, and says whether there was one. */
    const known = (is: (o: Route) => boolean): boolean => {
      const at = left.findIndex(is);
      if (at >= 0) left.splice(at, 1);
      return at >= 0;
    };
    const pair = (o: Route, e: Route) => o.from === e.from && o.to === e.to;
    const named = (e: Route) => e.rule !== undefined || e.isDefault;
    const news = others.filter((e) => named(e) && !known((o) => pair(o, e) && o.rule === e.rule && o.isDefault === e.isDefault));
    return [...news, ...others.filter((e) => !named(e) && !known((o) => pair(o, e)))];
  };
  const outgoing = nodes.flatMap((n) => edges(n.outgoingEdges).flatMap((e) => route(e, idOf(n), edgeTarget(e))));
  const summarised = summary.flatMap((e) => route(e, edgeSource(e), edgeTarget(e)));
  return complete ? [...own, ...added(outgoing), ...added(summarised)] : null;
}

const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/** A draft's steps by id, its triggers, and what the caller fixes on their inputs when the draft is a function's. */
interface Draft { byId: ReadonlyMap<string, Raw>; triggers: ReadonlySet<string>; given: Given }

/** A code step's output: this text, or nothing when the step fails. So it can be told from another value, never relied on. */
class AtMost { constructor(readonly text: string) {} }

/**
 * The one text a code step gives a field, or undefined. Only one shape proves it: the step's whole body is a single
 * `return` of an object written out with quoted keys, and the field is there once with a plain quoted text. Whatever
 * else code does, a row may reach the field through it, so it isn't fixed.
 */
function onlyText(code: string, field: string): AtMost | undefined {
  // An escape, a triple quote or a template could write a key or a text another way than it reads.
  if (/\\|"""|'''|`/.test(code)) return undefined;
  const text = code.replace(/^[ \t]*#[^\n]*$/gm, "");
  const open = /^\s*(?:def[ \t]+main[ \t]*\([^()]*\)[ \t]*:\s*)?return[ \t]*\{/.exec(text)?.[0].length;
  if (!open) return undefined;
  const values: string[] = [];
  let at = open;
  const skip = () => { while (/\s/.test(text[at] ?? "")) at++; };
  /** The end of the quoted text that starts here, or -1. */
  const quoted = (from: number): number => {
    const end = text.indexOf(text[from]!, from + 1);
    return end < 0 || text.slice(from, end).includes("\n") ? -1 : end;
  };
  for (;;) {
    skip();
    if (text[at] === "}") break;
    if (text[at] !== '"' && text[at] !== "'") return undefined;
    const end = quoted(at);
    if (end < 0) return undefined;
    const key = text.slice(at + 1, end);
    at = end + 1;
    skip();
    if (text[at++] !== ":") return undefined;
    const from = at;
    const inside: string[] = [];
    for (; inside.length || (text[at] !== "," && text[at] !== "}"); at++) {
      const c = text[at];
      if (c === undefined || c === "#") return undefined;
      if (c === '"' || c === "'") {
        at = quoted(at);
        if (at < 0) return undefined;
      } else if ("([{".includes(c)) inside.push(c);
      else if (")]}".includes(c) && inside.pop() !== { ")": "(", "]": "[", "}": "{" }[c]) return undefined;
    }
    if (key === field) values.push(text.slice(from, at).trim());
    if (text[at] === ",") at++;
  }
  const only = values.length === 1 && /^\s*(?:#[^\n]*)?\s*$/.test(text.slice(at + 1)) ? /^(["'])([^"']*)\1$/.exec(values[0]!)?.[2] : undefined;
  return only === undefined ? undefined : new AtMost(only);
}

/** A text Clay fills in when the step runs. */
const isTemplate = (v: unknown) => typeof v === "string" && /\{\{|\$\{|\{%/.test(v);

/**
 * Every place a step holds an input, wherever Clay keeps it: on the step, under `nodeConfig` or on a tool entry.
 * `elsewhere` is a key of that name Greenware doesn't know the meaning of.
 */
function placesOf(body: Raw, is: (key: string) => boolean): { mapped: unknown[]; merged: unknown[]; pins: Raw[]; elsewhere: boolean } {
  const out = { mapped: [] as unknown[], merged: [] as unknown[], pins: [] as Raw[], elsewhere: false };
  const walk = (v: unknown, under: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, under));
    if (!isRecord(v)) return;
    for (const [key, x] of Object.entries(v)) {
      if (under === "inputMappingConfig" || under === "mergeInputMappingConfig") {
        if (is(key)) out[under === "inputMappingConfig" ? "mapped" : "merged"].push(x);
      } else if (under === "properties") {
        if (is(key) && isRecord(x) && (x.sourceNodeId !== undefined || x.sourcePath !== undefined)) out.pins.push(x);
      } else {
        if (is(key)) out.elsewhere = true;
        walk(x, key);
      }
    }
  };
  walk(body, "");
  return out;
}

/** One value held in several places: theirs when they all agree on one that is known, else undefined. */
function agreed(values: unknown[]): unknown {
  const [first, ...rest] = values;
  const same = (v: unknown) => (first instanceof AtMost ? v instanceof AtMost && v.text === first.text : v === first);
  return first !== undefined && rest.every(same) ? first : undefined;
}

/** The fixed value a step's input holds in the draft, or undefined when nothing known settles it, or two places differ. */
function fixedInput(node: Raw, input: string, draft: Draft, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  /** A mapping's value: its own, or the one the input it names is pinned to. */
  const settle = (at: Raw, mapping: unknown): unknown => {
    if (!isRecord(mapping)) return undefined;
    if (mapping.type === "static") return isTemplate(mapping.value) ? undefined : mapping.value;
    const ref = mapping.type === "reference" ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(mapping.expression))?.[1] : undefined;
    if (!ref) return undefined;
    // Clay may pin the name on the mapping itself, which then decides.
    const bound = isRecord(mapping.sourceBindings) ? mapping.sourceBindings[ref] : undefined;
    return bound === undefined ? agreed(placesOf(at, (k) => k === ref).pins.map(pinned)) : isRecord(bound) ? pinned(bound) : undefined;
  };
  const pinned = (pin: Raw): unknown => {
    const from = str(pin.sourceNodeId);
    const path = /^\$\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(str(pin.sourcePath))?.[1];
    if (!path) return undefined;
    if (draft.triggers.has(from)) return draft.given(path);
    const source = draft.byId.get(from);
    if (!source || path.includes(".")) return undefined;
    if (source.nodeType === "code") {
      const codes = everyField(source).filter(([k]) => k === "code");
      return codes.every(([, v]) => v === source.code) ? onlyText(str(source.code), path) : undefined;
    }
    if (source.nodeType !== "merge") return undefined;
    depth += 1;
    if (depth > MAX_DEPTH) return undefined;
    const { mapped, merged } = placesOf(source, (k) => k === path);
    return mapped.length ? undefined : agreed(merged.map((set) => {
      if (!isRecord(set) || !Array.isArray(set.candidates)) return settle(source, set);
      // A merge takes its first value that isn't empty; one nobody can tell leaves the rest open.
      for (const c of set.candidates) {
        const value = settle(source, c);
        if (value === undefined || value instanceof AtMost) return undefined;
        if (value !== null && value !== "") return value;
      }
      return undefined;
    }));
  };
  const { mapped, pins, elsewhere } = placesOf(node, (k) => k === input);
  return elsewhere ? undefined : agreed([...mapped.map((m) => settle(node, m)), ...pins.map(pinned)]);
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
  if (condition.type !== "BinOp" || !Array.isArray(condition.dataPath) || condition.dataPath.length !== 1 || isTemplate(condition.value)) return null;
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
  // From the trigger, everything runs.
  if (triggersOf(graph).has(nodeId)) return fromHere ? everyStep(graph, facts) : draftWrites(graph, null, facts);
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

/** Every write of a run of the whole draft that brings another run's values: they may decide any route, so each step counts. */
export function everyStep(graph: unknown, facts: DraftFacts): WriteStep[] {
  const run = draftWrites(graph, null, facts);
  return run.some((w) => !w.id) ? run : (graph as { nodes: Raw[] }).nodes.flatMap((n) => writesOf(n, { ...facts, switches: [] }, NOTHING_FIXED, []));
}

/** Every id a graph's triggers go by, as a trigger or as a step. */
export function triggersOf(graph: Raw): Set<string> {
  const listed = isRecord(graph.summary) ? list(graph.summary.triggers).flatMap((t) => [str(t.id), str(t.nodeId)]) : [];
  return new Set([...listed, ...list(graph.nodes).filter((n) => n.nodeType === "trigger").map(idOf)].filter(Boolean));
}

/** draftWrites, for a draft or for a function's published steps, whose caller may fix its inputs. */
function reached(graph: unknown, start: readonly string[] | null, facts: DraftFacts, given: Given, seen: readonly string[]): WriteStep[] {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes || !isRecord(graph) || !isRecord(graph.summary) || !nodes.every(idOf)) return [UNREAD];
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const triggers = triggersOf(graph);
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

