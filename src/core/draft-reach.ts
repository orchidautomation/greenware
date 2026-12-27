import catalog from "../clay/action-catalog.json" with { type: "json" };
import { WRITE_WORDS, writesAudiences } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import type { Factory } from "./factory.ts";
import { type DoorSwitch, inputKey, isCallTo, literal, nodeFacts, nodeReach, outsideSteps } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { playDir, type PlayRef } from "./play.ts";
import { answered, covers, endDeclarations, loadReadOnly, readOnlyCommand, type ReadOnlyFunction, showsFormula, whatClayShows, whyEnded } from "./read-only-functions.ts";
import { declaredWriteSwitches } from "./standard-constraints.ts";

/**
 * The one reader of a draft: which steps a run reaches, which routes the draft's own values close, what each step does,
 * and what is inside the functions and agents it calls. It decides nothing. The two rules built on it do:
 *
 *   - made-guard.ts (ORCHID-739): nothing invented is saved or sent
 *   - the test guard (ORCHID-752): no test leaves Clay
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

/** Reads Clay: the answer, a short text when Clay itself says that it doesn't show this (answerOf in clayx.ts), or undefined when it couldn't be read. */
export type ReadJson = (args: string[]) => unknown;

/**
 * What a step may do. Known: `sends` sends or writes outside Clay; `saves` can add a record to Audiences; `changes`
 * only updates one that exists. Not known: `unproven` is a function or an agent Clay doesn't show in full, which a
 * person may declare read-only; `unsure` is any other step Greenware can't judge; `unread` is the draft itself.
 */
export type WriteKind = "sends" | "saves" | "changes" | "unproven" | "unsure" | "unread";
/** What a step is known to do. Only for telling a table's writing column from one a person may settle. */
const KNOWN: ReadonlySet<WriteKind> = new Set(["sends", "saves", "changes"]);
/** Whether a step is known to send or write, rather than one Greenware can't judge. */
export const isKnown = (w: Pick<WriteStep, "kind">): boolean => KNOWN.has(w.kind);
/** What is known to stay inside Clay. Any other finding may leave it. */
export const STAYS_IN_CLAY: ReadonlySet<WriteKind> = new Set(["saves", "changes"]);
/** Whether what a step may do could leave Clay. What Greenware can't tell counts. The one policy for made events, typed rows and every test. */
export const leavesClay = (w: Pick<WriteStep, "kind">): boolean => !STAYS_IN_CLAY.has(w.kind);

export interface WriteStep {
  /** The step's id in the draft; none when the draft itself is what can't be read. */
  id?: string;
  name: string;
  /** In plain words, after the step's name: `writes to Audiences`. */
  why: string;
  kind: WriteKind;
  /** The function or agent a person may declare read-only, when that would settle it. */
  declare?: string;
  /** The command that says so. */
  say?: string;
  /** It counts only because a read in Clay failed just now, so the same question may have another answer in a moment. */
  failed?: true;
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
  const readOnly = loadReadOnly(f, play.client).functions;
  const once: ReadJson = (args) => {
    const key = args.join(" ");
    if (!answers.has(key)) {
      const answer = answered(args, read(args));
      answers.set(key, answer);
      // Whatever the rest of the draft decides, a word this answer contradicts is over.
      const now = endDeclarations(f, play.client, readOnly, args, answer);
      if (now !== readOnly) readOnly.splice(0, readOnly.length, ...now);
    }
    return answers.get(key);
  };
  return { switches: declaredWriteSwitches(playDir(f, play)), readOnly, client: play.client, play: play.id, read: once };
}

/** The value the caller of a function fixes on one of its inputs; undefined when it fixes none. */
type Given = (input: string) => unknown;
const NOTHING_FIXED: Given = () => undefined;

export const UNREAD: WriteStep = { name: "the draft", why: "can't be read in full, so Greenware can't tell what it writes", kind: "unread" };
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

type Finding = Omit<WriteStep, "name" | "id">;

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
  const name = nameOf(body);
  if (!nodeType) return [{ id, name, why: "is of a type Greenware doesn't know", kind: "unsure" }];
  // Every call it makes is a function a declared switch holds in dry run, in every place the step holds its input.
  if (tools.length && tools.every((x) => FUNCTION.test(x)) && !outsideSteps([body], [], facts.switches).length && switchedOff(body, tools, facts.switches)) return [];
  const found: Finding[] = tools.flatMap((tool): Finding[] => {
    const fn = FUNCTION.exec(tool);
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
  return [...new Map(found.map((x) => [`${x.kind}\n${x.declare ?? ""}\n${x.failed ?? ""}`, { id, name, ...x }])).values()];
}

const nameOf = (body: Raw) => str(body.name).trim() || idOf(body) || "a step with no name";

/** Whether every place the step holds a declared switch's input holds it at its dry-run value. */
const switchedOff = (body: Raw, tools: readonly string[], switches: readonly DoorSwitch[]): boolean =>
  switches.filter((w) => tools.some((tool) => isCallTo(tool, w.function))).every((w) => Object.entries(w.writesWhen).every(([input, on]) => {
    const { mapped, pins, elsewhere } = placesOf(body, (k) => inputKey(k) === inputKey(input));
    return !elsewhere && !pins.length && mapped.every((m) => literal(m) === !on);
  }));

/** Said of anything a read failed on just now. */
export const NO_ANSWER = "Clay gave no answer about";
const COUNTS_MEANWHILE = `${NO_ANSWER} it just now, so until it does it counts as a write`;
/** Clay didn't show it in full, so it counts as a write unless a person declared it as it is now. `calls` names it, and `hides` says what Clay didn't show. */
function unproven(calls: string, hides: string, id: string, facts: DraftFacts): Finding[] {
  const shown = whatClayShows(id, facts.read);
  // Nobody is asked to vouch for what a moment's trouble hides.
  if (shown.unread) return [{ why: `${calls}, and ${COUNTS_MEANWHILE}`, kind: "unproven", declare: id, failed: true }];
  if (covers(facts.readOnly, id, shown, facts.play)) return [];
  const ended = whyEnded(facts.readOnly, id, facts.play);
  const say = readOnlyCommand(facts.client, id, shown.whole ? undefined : facts.play);
  return [{ why: `${calls}${hides}, so it counts as a write. ${ended ? `${ended}. ` : ""}If it only reads, say so with ${say}`, kind: "unproven", declare: id, say }];
}

// ---------------------------------------------------------------------------------------------------------------------
// Inside a function or an agent

/** What a called function may write: a table function by its columns, a workflow function by its published steps. */
function functionWrites(id: string, facts: DraftFacts, inputs: Given, seen: readonly string[]): Finding[] {
  if (!/^wf_[A-Za-z0-9_-]+$/.test(id)) return tableWrites(id, facts);
  const unread: Finding[] = [{ why: `calls the function ${id}, whose published steps Greenware can't read, so it counts as a write`, kind: "unproven" }];
  if (seen.includes(id) || seen.length >= MAX_DEPTH) return unread;
  const failed: Finding[] = [{ why: `calls the function ${id}, and ${COUNTS_MEANWHILE}`, kind: "unproven", failed: true }];
  // The caller runs the published version, and `graph get` shows the draft: they must be the same one.
  const wf = facts.read(["workflows", "get", id]);
  const versions = facts.read(["workflows", "snapshots", "list", id]);
  if (wf === undefined || versions === undefined) return failed;
  const published = isRecord(wf) ? str(wf.publishedSnapshotId) : "";
  // A published function has a version: an empty list is Clay failing to show it.
  if (published && isRecord(versions) && !list(versions.data).length) return failed;
  if (!published || !isRecord(versions) || list(versions.data)[0]?.id !== published) return unread;
  const graph = facts.read(["workflows", "graph", "get", id, "--mode", "full"]);
  if (graph === undefined) return failed;
  if (!isRecord(graph) || !isRecord(graph.summary) || graph.summary.workflowId !== id) return unread;
  // What the caller fixes on the function's inputs is what its own routes see.
  return reached(graph, null, facts, inputs, [...seen, id]).map(({ id: _, name, ...w }) => ({ ...w, why: w.kind === "unread" ? `calls the function ${id}, whose steps can't be read in full, so it counts as a write` : `calls a function that runs "${name.replaceAll('"', "'")}", which ${w.why}` }));
}

/**
 * What a table function may write, by its columns (`tables columns get`). A plain or formula column writes nothing. An
 * action column is judged as a step with that action is. A column that writes decides, whatever a person declared.
 */
export function tableWrites(id: string, facts: DraftFacts): Finding[] {
  const answer = /^t_[A-Za-z0-9_-]+$/.test(id) ? facts.read(["tables", "columns", "get", id]) : undefined;
  const columns = isRecord(answer) && Array.isArray(answer.data) && answer.data.length && answer.data.every(isRecord) ? (answer.data as Raw[]) : null;
  if (!columns) return unproven(`calls the table function ${id}`, ", whose columns Greenware couldn't read in Clay", id, facts);
  const known: Finding[] = [];
  let unclear: string | undefined;
  for (const c of columns) {
    if (c.type === "basic" || c.type === "source" || (c.type === "formula" && showsFormula(c))) continue;
    const settings = isRecord(c.settings) ? c.settings : {};
    const key = str(settings.actionKey);
    const column = `"${(str(c.name).trim() || str(c.id)).replace(/\s+/g, " ").replaceAll('"', "'").slice(0, 80)}"`;
    // A column that calls another function shows no steps of its own.
    const does = c.type === "action" && key && !/subroutine/i.test(key) ? actionWrites(`clay_action:${str(settings.actionPackageId)}/${key.replaceAll("?", "%3F")}`, "tool", undefined) : { why: "", kind: "unsure" as const };
    // An HTTP column may only read: how a column keeps its method isn't documented, so nothing here says which.
    if (does && KNOWN.has(does.kind) && !/(?:^|-)http(?:-|$)/.test(key)) known.push({ kind: does.kind, why: `calls the table function ${id}, whose column ${column} ${does.why}` });
    else if (does) unclear ??= column;
  }
  return known.length ? known : unclear ? unproven(`calls the table function ${id}`, `, and Clay doesn't show what its column ${unclear} does`, id, facts) : [];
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
    const whole = str(body.agentPrompt) !== "" && Array.isArray(body.tools) && !fields.some(([k]) => /claygent|mcp/i.test(k));
    // Its own tools were judged as a step's are.
    return whole ? [] : [{ why: "is an agent whose tools the draft doesn't show, so it counts as a write", kind: "unproven" }];
  }
  return claygentWrites(id, facts, fields.flatMap(([k, v]) => (/version/i.test(k) && /agent/i.test(k) ? [String(v)] : [])));
}

/** Every field anywhere inside a value, with what it holds. */
const everyField = (v: unknown): [string, unknown][] => (Array.isArray(v) ? v.flatMap(everyField) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => [[k, x] as [string, unknown], ...everyField(x)]) : []);

/** What a saved Claygent may do. `pins` are the versions the step names, none when it names none. */
export function claygentWrites(id: string, facts: DraftFacts, pins: readonly string[] = []): Finding[] {
  const agent = /^[A-Za-z0-9_-]+$/.test(id) ? facts.read(["claygents", "get", id]) : undefined;
  if (!isRecord(agent) || agent.id !== id || !Array.isArray(agent.tools) || !agent.tools.every(isRecord) || !isRecord(agent.version)) return unproven(`is an agent (${id})`, " whose tools Clay didn't show", id, facts);
  const writes = (agent.tools as Raw[]).find((x) => x.type !== "document_source");
  if (writes) return [{ why: `is an agent that can use ${str(writes.key) || (isRecord(writes.routine) ? str(writes.routine.id) : "") || str(writes.type) || "a tool"}, which may write or send`, kind: "sends" }];
  const { id: current, number } = agent.version;
  if (pins.length ? pins.every((v) => v === current || v === String(number)) : number === 1) return [];
  return unproven(`is an agent (${id})`, " of which Clay shows only the current version, and this step may use an older one", id, facts);
}

// ---------------------------------------------------------------------------------------------------------------------
// Which steps a run reaches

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
    const rule = e.ruleId ?? e.routeId ?? e.transitionId ?? (label ? rules.get(from)?.find((r) => r.id === label || r.name === label)?.id : undefined);
    return [{ from, to, ...(typeof rule === "string" ? { rule } : {}), isDefault: e.isDefaultRoute === true || (rule === undefined && /^(?:default|else)$/i.test(label)) }];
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

/** Every connection of a draft and the route it is, or null when one can't be read. */
export const draftRoutes = (graph: unknown): Route[] | null =>
  isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? routesOf(graph.nodes as Raw[], isRecord(graph.summary) ? graph.summary.edges ?? [] : []) : null;

/** The fixed value a step's field holds, through a merge that holds it too, or undefined when nothing settles it. */
export function fixedField(graph: unknown, node: Raw, field: string): unknown {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) ? (graph.nodes as unknown[]).filter(isRecord) : [];
  const value = fixedInput(node, field, { byId: new Map(nodes.map((n) => [idOf(n), n])), triggers: new Set(nodes.filter((n) => n.nodeType === "trigger").map(idOf)), given: NOTHING_FIXED });
  return value instanceof AtMost ? value.held : value;
}

const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/** A draft's steps by id, its triggers, and what the caller fixes on their inputs when the draft is a function's. */
interface Draft { byId: ReadonlyMap<string, Raw>; triggers: ReadonlySet<string>; given: Given }

/** A settings step's value, or nothing when the step fails. So it can be told from another value, never relied on. */
class AtMost { constructor(readonly held: string | number | boolean | null) {} }

/** What the settings step holds, as its message to Build shows it. */
export const settingsStep = (key: string, value: unknown) => `def handler(context):\n    return {${JSON.stringify(key)}: ${typeof value === "boolean" ? (value ? "True" : "False") : JSON.stringify(value)}}`;

/**
 * The fixed values of a settings step, by name, or null when a code step is anything else. One shape proves them: the
 * whole body is `def handler(context)` (or `main`) with one `return` of an object written out, and every value in it is
 * written out too. Whatever else code does, a row may reach a field through it, so nothing it gives is fixed.
 */
export function settingsOf(code: string): ReadonlyMap<string, AtMost | undefined> | null {
  const text = code.replace(/\r\n/g, "\n");
  // An escape, a triple quote or a template could write a key or a text another way than it reads. So could a line
  // break Python takes for one and a person doesn't, or the other way round, or a character nobody sees.
  if (/\\|"""|'''|`/.test(text) || /[^\n\t\P{C}]|[\u2028\u2029]/u.test(text)) return null;
  let at = 0;
  const take = (is: RegExp): string | undefined => {
    is.lastIndex = at;
    const found = is.exec(text)?.[0];
    at += found?.length ?? 0;
    return found;
  };
  const skip = () => void take(/(?:[ \t\n]|#[^\n]*)*/y);
  const quoted = () => take(/"[^"\n]*"|'[^'\n]*'/y)?.slice(1, -1);
  /** One value written out: `held` for a text, a number or a yes or no, nothing for a list or an object. False for anything else. */
  const literalAt = (): { held?: AtMost } | false => {
    const said = quoted();
    if (said !== undefined) return isTemplate(said) ? {} : { held: new AtMost(said) };
    const word = take(/(?:-?(?:0|[1-9]\d*)(?:\.\d+)?|True|False|None)(?![\w.])/y);
    if (word) return { held: new AtMost(word === "None" ? null : word === "True" || word === "False" ? word === "True" : Number(word)) };
    if (text[at] === "[") return items("]", () => literalAt() !== false) ? {} : false;
    return text[at] === "{" && fields() ? {} : false;
  };
  const items = (close: string, one: () => boolean): boolean => {
    for (at++; ; ) {
      skip();
      if (text[at] === close) return !!++at;
      if (!one()) return false;
      skip();
      if (text[at] === ",") at++;
      else if (text[at] !== close) return false;
    }
  };
  const fields = (): Map<string, AtMost | undefined> | null => {
    const out = new Map<string, AtMost | undefined>();
    return items("}", () => {
      const key = quoted();
      skip();
      if (key === undefined || out.has(key) || text[at++] !== ":") return false;
      skip();
      const value = literalAt();
      if (value) out.set(key, value.held);
      return value !== false;
    }) ? out : null;
  };
  skip();
  if (!take(/def[ \t]+(?:handler|main)[ \t]*\([ \t]*(?:[A-Za-z_]\w*[ \t]*(?:,[ \t]*[A-Za-z_]\w*[ \t]*)*)?\)[ \t]*:/y)) return null;
  skip();
  if (!take(/return[ \t]*(?=\{)/y)) return null;
  const out = fields();
  skip();
  return at === text.length ? out : null;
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
  const same = (v: unknown) => (first instanceof AtMost ? v instanceof AtMost && v.held === first.held : v === first);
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
      return codes.every(([, v]) => v === source.code) ? settingsOf(str(source.code))?.get(path) : undefined;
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
  // A settings step that says "live" can't make a rule for "off" true. It can fail and leave the field empty, so it
  // makes none true, and proves nothing of a rule that an empty field would meet.
  if (held instanceof AtMost) return settled(condition, () => null) === false && settled(condition, () => held.held) === false ? false : null;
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

/** A draft and the way through it, for one trigger or any. Null when its steps can't be read. */
interface Way {
  draft: Draft;
  steps: Raw[];
  /** Null when a connection can't be read, and then every step counts as reached. */
  routes: Route[] | null;
  /** Whether the values the draft fixes close this route. */
  blocked: (e: Route) => boolean;
  /** The steps a run gets to, when it takes the routes `open` allows. */
  run: (open: (e: Route) => boolean) => Set<string>;
  /** A connection leads to a step that isn't there. */
  missing: (run: ReadonlySet<string>) => boolean;
}

function wayThrough(graph: unknown, start: readonly string[] | null, given: Given): Way | null {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  if (!nodes || !isRecord(graph) || !isRecord(graph.summary) || !nodes.every(idOf)) return null;
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  const triggers = new Set([...list(graph.summary.triggers).flatMap((t) => [str(t.id), str(t.nodeId)]), ...nodes.filter((n) => n.nodeType === "trigger").map(idOf)].filter(Boolean));
  const draft: Draft = { byId, triggers: start ? new Set(start) : triggers, given };
  const routes = routesOf(nodes, graph.summary.edges);
  const steps = nodes.filter((n) => n.nodeType !== "trigger");
  const blocked = (e: Route): boolean => {
    const from = byId.get(e.from);
    const is = (r: Raw) => settled(r.condition, (input) => fixedInput(from!, input, draft));
    // The default route runs only when no rule is true.
    if (from && e.isDefault) return !e.rule && rulesOf(from).some((r) => is(r) === true);
    const rule = from && ruleOf(from, e);
    return !!rule && is(rule) === false;
  };
  const walk = (from: Iterable<string>, open: (e: Route) => boolean) => {
    const met = new Set(from);
    for (const id of met) for (const e of routes ?? []) if (e.from === id && open(e)) met.add(e.to);
    return met;
  };
  const isStep = (id: string) => byId.has(id) && byId.get(id)!.nodeType !== "trigger";
  // What starts a run: this trigger, when the wiring shows it. Only a known trigger is left out as another way in, and
  // steps no way in leads to count too.
  const entries = new Set((routes ?? []).map((e) => e.from).filter((id) => !isStep(id)));
  const mine = start?.filter((id) => entries.has(id)) ?? [];
  const starts = [...entries].filter((id) => !mine.length || mine.includes(id) || !triggers.has(id));
  const led = walk(entries, () => true);
  const orphans = steps.map(idOf).filter((id) => !led.has(id));
  return { draft, steps, routes, blocked, run: (open) => walk([...starts, ...orphans], open), missing: (run) => [...run].some((id) => !byId.has(id) && !entries.has(id)) };
}

/** The rules of a rules conditional; none for any other step. */
const rulesOf = (n: Raw): Raw[] => (n.nodeType === "conditional" && n.conditionalMode === "rules" && isRecord(n.rulesConditionalConfig) ? list(n.rulesConditionalConfig.rules) : []);
/** The one rule a route stands for, when it does and isn't the default one. */
const ruleOf = (from: Raw, e: Route): Raw | undefined => {
  const matching = e.rule && !e.isDefault ? rulesOf(from).filter((r) => r.id === e.rule) : [];
  return matching.length === 1 ? matching[0] : undefined;
};

/** draftWrites, for a draft or for a function's published steps, whose caller may fix its inputs. */
function reached(graph: unknown, start: readonly string[] | null, facts: DraftFacts, given: Given, seen: readonly string[]): WriteStep[] {
  const way = wayThrough(graph, start, given);
  if (!way) return [UNREAD];
  const run = way.routes ? way.run((e) => !way.blocked(e)) : null;
  const steps = way.steps.filter((n) => !run || run.has(idOf(n)));
  const writes = steps.flatMap((n) => writesOf(n, facts, (path) => (path.includes(".") ? undefined : fixedInput(n, path, way.draft)), seen));
  return [...(!run || way.missing(run) ? [UNREAD] : []), ...writes];
}

// ---------------------------------------------------------------------------------------------------------------------
// What holds a step off, for the message to Build

/** One comparison of a gate's rule: the input it reads, what it is compared with, and what the draft gives it. */
export interface Check {
  gate: string;
  gateId: string;
  input: string;
  operator: string;
  wanted: unknown;
  /** Whether the step sits on the default route, which needs the rule to be true to stay shut. */
  onDefault: boolean;
  /** The value the draft fixes, undefined when nothing does. */
  held?: unknown;
  /** The step the value comes from, when the draft says. */
  from?: { name: string; nodeType: string };
}

const comparisons = (condition: unknown): Raw[] => (!isRecord(condition) ? [] : condition.type === "BinOp" ? [condition] : Array.isArray(condition.items) ? condition.items.flatMap(comparisons) : []);

function checksOf(way: Way, e: Route): Check[] {
  const gate = way.draft.byId.get(e.from);
  if (!gate) return [];
  const rule = ruleOf(gate, e);
  return (e.isDefault ? rulesOf(gate) : rule ? [rule] : []).flatMap((r) => comparisons(r.condition)).map((c): Check => {
    const input = String(Array.isArray(c.dataPath) ? c.dataPath[0] : "");
    const held = fixedInput(gate, input, way.draft);
    const { pins } = placesOf(gate, (k) => k === input);
    const source = pins.length === 1 ? way.draft.byId.get(str(pins[0]!.sourceNodeId)) : undefined;
    return {
      gate: nameOf(gate), gateId: idOf(gate), input, operator: str(c.operator), wanted: c.value, onDefault: e.isDefault,
      ...(held === undefined ? {} : { held: held instanceof AtMost ? held.held : held }),
      ...(source ? { from: { name: nameOf(source), nodeType: str(source.nodeType) } } : {}),
    };
  });
}

/** One route from a conditional to another step: whether the draft's fixed values keep it shut in a test, and which of the inputs it tests are fixed and which come from the row. */
export interface RouteTest { rule?: string; isDefault: boolean; shut: boolean; /** Its rules can be read; code and an agent's choice can't. */ read: boolean; fixed: string[]; row: string[] }

export function routeTests(graph: unknown, from: string, to: string): RouteTest[] {
  const way = wayThrough(graph, null, NOTHING_FIXED);
  return (way?.routes ?? []).filter((e) => e.from === from && e.to === to).map((e) => {
    const gate = way!.draft.byId.get(from);
    const read = !!gate && rulesOf(gate).length > 0;
    const props = gate && isRecord(gate.inputSchema) && isRecord(gate.inputSchema.properties) ? Object.keys(gate.inputSchema.properties) : [];
    const inputs = [...new Set(read ? checksOf(way!, e).map((c) => c.input) : props)];
    const isFixed = (x: string) => !!gate && fixedInput(gate, x, way!.draft) !== undefined;
    return { ...(e.rule ? { rule: e.rule } : {}), isDefault: e.isDefault, shut: way!.blocked(e), read, fixed: inputs.filter(isFixed), row: inputs.filter((x) => !isFixed(x)) };
  });
}

/** The value a draft fixes on a step's input, by the step's id; undefined when a row gives it. */
export function fixedInputOf(graph: unknown, nodeId: string, input: string): unknown {
  const draft = wayThrough(graph, null, NOTHING_FIXED)?.draft;
  const node = draft?.byId.get(nodeId);
  const value = node && fixedInput(node, input, draft!);
  return value instanceof AtMost ? value.held : value;
}

/** The rules of a conditional in their order, with the steps each leads to and whether the draft's fixed values keep it false. None for one written in code. */
export function rulesInOrder(graph: unknown, gateId: string): { id: string; to: string[]; shut: boolean }[] {
  const way = wayThrough(graph, null, NOTHING_FIXED);
  const gate = way?.draft.byId.get(gateId);
  return gate ? rulesOf(gate).map((x) => ({ id: str(x.id), to: (way!.routes ?? []).filter((e) => e.from === gateId && !e.isDefault && e.rule === x.id).map((e) => e.to), shut: settled(x.condition, (input) => fixedInput(gate, input, way!.draft)) === false })) : [];
}

/** What the code of a conditional reads: its inputs, without those it never asks for when that can be told. */
export function codeReads(graph: unknown, gateId: string): string[] {
  const gate = wayThrough(graph, null, NOTHING_FIXED)?.draft.byId.get(gateId);
  const inputs = gate && isRecord(gate.inputSchema) && isRecord(gate.inputSchema.properties) ? Object.keys(gate.inputSchema.properties) : [];
  const code = gate ? str(gate.code) : "";
  const ASKS = /\bcontext\.get_input\(\s*(["'])(\w+)\1/g;
  // Any other use of `context` than asking for one input by name, or taking a route, could read them all.
  const plain = /^\s*(?:#[^\n]*\n\s*)*def handler\(context\):/.test(code) && !/\bcontext\b/.test(code.replace("handler(context)", "").replace(ASKS, "").replace(/\bcontext\.transition_to\(/g, ""));
  const asked = new Set([...code.matchAll(ASKS)].map((m) => m[2]!));
  return plain ? inputs.filter((x) => asked.has(x)) : inputs;
}

/** The checks every way to a step goes through, which hold nothing off as the draft stands. */
export function checksBefore(graph: unknown, id: string): Check[] {
  const way = wayThrough(graph, null, NOTHING_FIXED);
  if (!way?.routes) return [];
  const same = (a: Route, b: Route) => a.from === b.from && a.rule === b.rule && a.isDefault === b.isDefault;
  const seen: Route[] = [];
  return way.routes.flatMap((e) => {
    if (seen.some((x) => same(x, e))) return [];
    seen.push(e);
    const checks = checksOf(way, e);
    return checks.length && !way.run((x) => !same(x, e) && !way.blocked(x)).has(id) ? checks : [];
  });
}

/** Steps that would never run once live, because the same gate keeps them off before and after the go-live edits. */
export interface NeverLive {
  /** The step that calls the function they are in, when they are in one. */
  inside?: string;
  /** What keeps the route shut after the go-live edits. */
  checks: Check[];
  steps: { id: string; name: string; write?: WriteStep }[];
}

/**
 * What stays off for good: `graph` is the tested draft and `live` the same draft with golive.md's edits. A route shut in
 * both is one nothing opens, and `is` says which of those to look at. A step any other way leads to isn't listed. The
 * published steps of a workflow function count with the values each caller fixes.
 */
export const neverLive = (graph: unknown, live: unknown, facts: DraftFacts, is: (check: Check) => boolean): NeverLive[] =>
  shutInBoth(wayThrough(graph, null, NOTHING_FIXED), wayThrough(live, null, NOTHING_FIXED), facts, is, []);

function shutInBoth(before: Way | null, after: Way | null, facts: DraftFacts, is: (check: Check) => boolean, seen: readonly string[]): NeverLive[] {
  if (!before?.routes || !after?.routes) return [];
  const key = (e: Route) => JSON.stringify([e.from, e.to, e.rule ?? "", e.isDefault]);
  const shut = new Set(before.routes.filter(before.blocked).map(key));
  const closers = new Map<Route, Check[]>();
  for (const e of after.routes) {
    if (!shut.has(key(e)) || !after.blocked(e)) continue;
    const checks = checksOf(after, e).filter((c) => c.held !== undefined && settled({ type: "BinOp", dataPath: [c.input], operator: c.operator, value: c.wanted }, () => c.held) === e.isDefault && is(c));
    if (checks.length) closers.set(e, checks);
  }
  const runs = after.run((e) => !closers.has(e));
  const off = new Map(after.steps.filter((n) => !runs.has(idOf(n))).map((n) => [idOf(n), n]));
  const told = new Set<string>();
  const here = [...closers].flatMap(([e, checks]): NeverLive[] => {
    const behind = new Set([e.to]);
    for (const id of behind) for (const x of after.routes!) if (x.from === id) behind.add(x.to);
    const steps = [...behind].filter((id) => off.has(id) && !told.has(id));
    for (const id of steps) told.add(id);
    return steps.length ? [{ checks, steps: steps.map((id) => {
      const write = writesOf(off.get(id)!, facts, NOTHING_FIXED, []).find(isKnown);
      return { id, name: nameOf(off.get(id)!), ...(write ? { write } : {}) };
    }) }] : [];
  });
  const inside = after.steps.filter((n) => runs.has(idOf(n))).flatMap((n) => {
    const was = before.draft.byId.get(idOf(n));
    return (nodeFacts(n).tools ?? []).flatMap((tool): NeverLive[] => {
      const fn = /^wf_[A-Za-z0-9_-]+$/.exec(FUNCTION.exec(tool)?.[1] ?? FUNCTION.exec(tool)?.[2] ?? "")?.[0];
      if (!fn || !was || seen.includes(fn) || seen.length >= MAX_DEPTH) return [];
      const graph = facts.read(["workflows", "graph", "get", fn, "--mode", "full"]);
      const as = (node: Raw, way: Way) => wayThrough(graph, null, (path) => (path.includes(".") ? undefined : fixedInput(node, path, way.draft)));
      return shutInBoth(as(was, before), as(n, after), facts, is, [...seen, fn]).map((x) => ({ ...x, inside: x.inside ?? nameOf(n) }));
    });
  });
  return [...here, ...inside];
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

