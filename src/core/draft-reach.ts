import catalog from "../clay/action-catalog.json" with { type: "json" };
import { actionReach, isUseAi, packagesWith, WRITE_WORDS, writesAudiences } from "../clay/action-reach.ts";
import { SIGNAL_EVENT_TRIGGER, TRIGGER_TYPES } from "../clay/triggers.ts";
import type { Factory } from "./factory.ts";
import { type DoorSwitch, inputKey, isCallTo, isDryRun, literal, nodeFacts, nodeReach } from "./golive.ts";
import { nodeFingerprint } from "./graph-diff.ts";
import { columnCall, httpCall, testBodyOf } from "./http-step.ts";
import { lookupAddress } from "./lookup-address.ts";
import { fieldsOf, inputs as inputsOf } from "./pins.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { canonical } from "./integrity.ts";
import { playDir, type PlayRef } from "./play.ts";
import { answered, contentOf, inOrder, covers, endDeclarations, loadReadOnly, readOnlyCommand, type ReadOnlyFunction, showsFormula, whatClayShows, whyEnded } from "./read-only-functions.ts";
import { declaredWriteSwitches } from "./standard-constraints.ts";
import { hiddenBy } from "./step-fields.ts";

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

/** Reads Clay: the answer, a short text when Clay itself says that it doesn't show this (answerOf in clayx.ts), or undefined when it couldn't be read. */
export type ReadJson = (args: string[]) => unknown;

/**
 * What a step may do. Known: `sends` sends or writes outside Clay; `saves` can add a record to Audiences; `changes`
 * only updates one that exists. Not known: `unproven` is a function or an agent Clay doesn't show in full, or a GET to
 * one address, which a person may declare read-only; `spreads` is a write to Audiences that something live may start from; `unsure` is any
 * other step Greenware can't judge; `unread` is the draft itself.
 */
export type WriteKind = "sends" | "saves" | "changes" | "spreads" | "unproven" | "unsure" | "unread";
/** What a step is known to do. Only for telling a table's writing column from one a person may settle. */
const KNOWN: ReadonlySet<WriteKind> = new Set(["sends", "saves", "changes"]);
/** Whether a step is known to send or write, rather than one Greenware can't judge. */
export const isKnown = (w: Pick<WriteStep, "kind">): boolean => KNOWN.has(w.kind);
/** Writes to Clay's own Audiences. In a test they count as such only while nothing live could start from them (`inATest`). Any other finding may leave Clay. */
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
  /** The function, agent or web address a person may declare read-only, when that would settle it. */
  declare?: string;
  /** The command that says so. */
  say?: string;
  /** It counts only because a read in Clay failed just now, so the same question may have another answer in a moment. */
  failed?: true;
  /** What does it, in a few words, for a line with more on it than anyone would read in full: its own name, then where it is. */
  what?: string;
  /** A field of the step, or of one in a function it calls, is wrongly named or missing (step-fields.ts). `wrongFields` says which, and so who can put it right. */
  field?: true;
  /** `why` without what to do about it, for a sentence about something that calls this. */
  bare?: string;
  /** What the body of its call to a web address says of the mode, when that is "test": `"mode": "test"`. */
  testBody?: string;
  /** Not proven, and still something an ordinary lookup or Clay's own research does: a GET, Clay's AI step with no tools, an account agent as Clay makes it. Said for a step the plan gives to nobody (send-to.ts); any other check counts it as it counts the rest. */
  ordinary?: true;
  /** A save to Audiences that something it calls makes, or that an agent decides on: that the step completed doesn't say that it happened. */
  inside?: true;
}
const savedInside = <W extends Pick<WriteStep, "kind">>(w: W): W & { inside?: true } => (leavesClay(w) ? w : { ...w, inside: true });

/** A name from Clay as one short line that can't end the quotes it stands in, marked where it is cut. */
const quoted = (name: string, max = 80): string => {
  const line = name.replace(/[\s\p{C}]+/gu, " ").replaceAll('"', "'").trim();
  return `"${line.length > max ? `${line.slice(0, max)}…` : line}"`;
};
const all = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** The most of these that one line names. One that has more says how many it leaves out. */
const MAX_NAMES = 60;
/** Every name, in one order; one that several things have says how many. */
function allNames(names: readonly string[]): string {
  const each = [...new Set(names)].sort().map((n) => [n, names.filter((x) => x === n).length] as const).map(([n, times]) => (times > 1 ? `${n} (${times} of them)` : n));
  return each.length > MAX_NAMES ? `${each.slice(0, MAX_NAMES).join(", ")} and ${each.length - MAX_NAMES} more that aren't named here` : all(each);
}

/** How many reasons one step's line gives in full. The others are named. */
const IN_FULL = 5;
/** What decides first: what is known to act outside Clay, what may, then what stays in Clay. */
const ORDER: readonly WriteKind[] = ["sends", "unread", "unsure", "unproven", "spreads", "saves", "changes"];
/**
 * All that these writes of one step may do, as one text after its name: the heaviest first, and in one order whatever
 * order Clay lists them in. Each one that sends or can't be judged is in it, by name when there are too many to explain.
 */
export function allOf(writes: readonly WriteStep[]): string {
  const each = [...new Map(writes.map((w) => [w.why, w])).values()].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || (a.why < b.why ? -1 : 1));
  const [full, rest] = each.length <= IN_FULL ? [each, []] : [each.slice(0, IN_FULL - 1), each.slice(IN_FULL - 1)];
  // A reason of several sentences ends before the next one starts.
  const told = full.reduce((said, { why }, i) => (i ? `${said}${full[i - 1]!.why.includes(". ") ? ". It also " : ", and "}${why}` : why), "");
  return rest.length ? `${told}. It may also write or send through ${allNames(rest.map((w) => w.what ?? w.why))}` : told;
}

/** What a draft is read with. */
export interface DraftFacts {
  switches: readonly DoorSwitch[];
  /** Table functions, Claygents and web addresses a person says only read, each as it was then. Used only where Clay doesn't show what they do. */
  readOnly: readonly ReadOnlyFunction[];
  client: string;
  /** The play's own id: a declaration of something Clay doesn't show in full holds for one play. */
  play: string;
  /** The answers come from simulated Clay, whose made-up actions count as what they are there. Real Clay has none of them. */
  twin?: boolean;
  read: ReadJson;
  /** Only one step is tested: its inputs may replace what the draft fixes on it, the address it calls included. */
  oneStep?: true;
}
/** The facts for one judgment. Each answer from Clay is read once and kept, so make new facts to judge again. */
export function draftFacts(f: Factory, play: PlayRef, read: ReadJson): DraftFacts {
  const answers = new Map<string, unknown>();
  // A function the client's own standards say writes is never also one that only reads.
  const writers = new Set(declaredWriteSwitches(playDir(f, play)).map((w) => w.function));
  const usable = (all: readonly ReadOnlyFunction[]) => all.filter((x) => !writers.has(x.id));
  let declared = loadReadOnly(f, play.client).functions;
  const readOnly = usable(declared);
  const once: ReadJson = (args) => {
    const key = args.join(" ");
    if (!answers.has(key)) {
      const answer = answered(args, read(args));
      answers.set(key, answer);
      // Whatever the rest of the draft decides, a word this answer contradicts is over.
      const now = endDeclarations(f, play.client, declared, args, answer);
      if (now !== declared) readOnly.splice(0, readOnly.length, ...usable((declared = now)));
    }
    return answers.get(key);
  };
  const switches = declaredWriteSwitches(playDir(f, play));
  return { switches, readOnly, client: play.client, play: play.id, twin: f.config.clay === "twin", read: once };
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

/** An input of an HTTP action that decides what the request is, whatever Clay calls the group it is in. */
const REQUEST = /^(?:method|url|endpoint|headers?|body|params?|query.*)$/i;
/** How it is sent, never what: only on, off and numbers. */
const SENDING = /^(?:followRedirects|removeNull|shouldRetry|includeRawBody|retr(?:y|ies)\w*|timeout\w*|rateLimit\w*)$/i;
const nothing = (v: unknown) => v === null || v === undefined || (isRecord(v) && (v.type === "skip" || (v.type === "static" && (v.value === null || v.value === "" || (typeof v.value === "object" && !Object.keys(v.value!).length)))));

/**
 * The one address a step only GETs, when the draft fixes all of it: method, address and headers, with only values of
 * query fields coming from a record. Undefined for anything else, a body or a setting it doesn't know included. The
 * address holds every query field and every header, so it is all there is to vouch for. With each of those values fixed, http-step.ts has
 * to find a plain GET: whatever else it can't tell for sure, nobody is asked to vouch for.
 */
function getsOnly(body: Raw): string | undefined {
  const { nodeType, tools = [] } = nodeFacts(body);
  const tool = list(body.tools)[0];
  if (nodeType !== "tool" || tools.length !== 1 || !tool || !/(?:^|-)http(?:-|$)/.test(str(tool.actionKey))) return undefined;
  const group = (key: string) => key.split("|")[0]!;
  const { mapped, merged, pins, elsewhere } = placesOf(body, (k) => REQUEST.test(group(k)));
  const config = isRecord(tool.inputMappingConfig) ? tool.inputMappingConfig : {};
  // Another copy of an input, or one read from an earlier step by its name, could be the one Clay sends.
  if (elsewhere || merged.length || pins.length || mapped.length !== Object.keys(config).filter((k) => REQUEST.test(group(k))).length) return undefined;
  const fixed = (v: unknown): string | undefined => (typeof v === "string" ? (isTemplate(v) ? undefined : v) : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
  let address: string | undefined;
  const query: [string, string | null][] = [];
  const settled: Raw = {};
  const headers: [string, string][] = [];
  for (const [key, set] of Object.entries(config)) {
    if (nothing(set)) continue;
    const name = key.split("|").slice(1).join("|");
    const value = literal(set);
    const fields = name ? [[name, value] as const] : isRecord(value) ? Object.entries(value) : null;
    if (key === "method") continue; // httpCall reads it
    if (/^(?:url|endpoint)$/i.test(key)) {
      if (address !== undefined || fixed(value) === undefined) return undefined;
      address = fixed(value);
    } else if (/^headers?$/i.test(group(key))) {
      if (!fields?.every(([, v]) => fixed(v) !== undefined)) return undefined;
      headers.push(...fields.map(([k, v]): [string, string] => [k, fixed(v)!]));
    } else if (/^(?:params?|query.*)$/i.test(group(key))) {
      if (name && isRecord(set) && set.type === "reference") {
        query.push([name, null]);
        settled[key] = { type: "static", value: "row" };
      }
      else if (!fields?.every(([, v]) => fixed(v) !== undefined)) return undefined;
      else query.push(...fields.map(([k, v]): [string, string] => [k, fixed(v)!]));
    } else if (!SENDING.test(key) || (typeof value !== "boolean" && typeof value !== "number")) return undefined;
  }
  const plain = { ...body, tools: [{ ...tool, inputMappingConfig: { ...config, ...settled } }] };
  return address === undefined || httpCall(plain, str(tool.actionKey)).does !== "reads" ? undefined : (lookupAddress(address, query, headers) ?? undefined);
}

export type Finding = Omit<WriteStep, "name" | "id">;

/** How the reason starts for a step with a wrongly named field. */
export const CANT_READ = "is a step Greenware can't read";
/**
 * The workflow functions that hold such a step, from what is said of a draft's steps, and whether one of the draft's own
 * steps is so. Only the draft's own is Build's to correct: a function is corrected in Clay, and its callers run what is published.
 */
export function wrongFields(why: string): { own: boolean; functions: string[] } {
  const inside = new RegExp(`calls the function (wf_[\\w-]+), whose step "[^"]*" ${CANT_READ}`, "g");
  // A step's own name proves nothing, whatever it says.
  return { own: why.replace(inside, "").replace(/"[^"]*"/g, "").includes(CANT_READ), functions: [...new Set([...why.matchAll(inside)].map((m) => m[1]!))] };
}

/** Why nobody can say whether an action writes. Only an AI step is known to be able to: its tools are its own. */
function cantTellAction(pkg: string, action: string, tool: string): string {
  if (isUseAi(pkg, action)) return `may write or send (${action}): Greenware can't prove it only reads`;
  if (!action) return `holds a tool, and Greenware can't tell what it does: ${tool.startsWith("clay_action:") ? "it names no action" : `its type ${quoted(tool.split(":")[0] ?? "")} isn't one Greenware knows`}`;
  return `runs the action ${quoted(action)}, and Greenware can't tell whether it only reads: ${actionReach(pkg, action).why}`;
}

/** What one Clay action does, as nodeFacts records it (`clay_action:<package>/<key>`), or null when it is proven to write nothing. `body` holds its settings. */
function actionWrites(tool: string, nodeType: string, body: unknown): Finding | null {
  const [, id = "", pkg = "", action = ""] = /^clay_action:(([^/]*)\/([^?]*))/.exec(tool) ?? [];
  // An update needs a record that exists; every other write can add one.
  const what = quoted(action || tool);
  if (writesAudiences(pkg, action)) return { why: "writes to Audiences", kind: action.startsWith("update-") ? "changes" : "saves", what };
  if (nodeReach(nodeType === "agent" ? "tool" : nodeType, [tool]).inside) return null;
  if (/(?:^|-)http(?:-|$)/.test(action)) {
    if (body === undefined) return { why: "calls a web address, and Greenware can't prove that it only reads", kind: "unsure", what };
    const { does, get, overridden, shown } = httpCall(body, action);
    if (does === "sends") return { why: `can send to a web address (${shown}): ${overridden ? "a header or a parameter can turn its method into another" : "its method isn't fixed at GET everywhere the step holds one"}`, kind: "sends", what: `a web address (${shown})` };
    return { why: `calls a web address (${shown}), and Greenware ${does === "reads" ? "can't prove that it only reads" : "can't tell what its settings make of the call"}`, kind: "unsure", what: `a web address (${shown})`, ...(get ? { ordinary: true as const } : {}) };
  }
  return WRITE_WORDS.test(action) || LABELLED.has(id) ? { why: `writes or sends outside Clay (${action})`, kind: "sends", what } : { why: cantTellAction(pkg, action, tool), kind: "unsure", what, ...(isUseAi(pkg, action) && body !== undefined && !givesTools(body) ? { ordinary: true as const } : {}) };
}

/** A setting that gives an AI step something to act with, by its name. */
const GIVES = /mcp|browser|tool|claygent|connectors|integrations|^(?:connector|integration)$/i;
/**
 * Whether a step's settings give Clay's AI step anything to act with: a tool, an MCP server, a connector, a browser or
 * a saved Claygent, also in settings kept as JSON text under another name. The names of its inputs and outputs aren't
 * settings, and the step's own list of actions (`own`) is no tool of the AI step in it.
 */
function givesTools(v: unknown, own = true): boolean {
  if (typeof v === "string" && /^\s*[[{]/.test(v)) {
    try {
      return givesTools(JSON.parse(v), false);
    } catch {
      // Not JSON as it stands, because a row's value goes into it: the names in it still say what it sets.
      return [...v.matchAll(/["']([^"'\n]{1,60})["']\s*:/g)].some((m) => GIVES.test(m[1]!) && m[1] !== "toolType");
    }
  }
  if (Array.isArray(v)) return v.some((x) => givesTools(x, false));
  return isRecord(v) && Object.entries(v).some(([k, x]) => {
    if (/^(?:(?:input|output)Schema|toolType)$/.test(k)) return false;
    if (own && k === "nodeConfig") return givesTools(x);
    if (own && k === "tools" && Array.isArray(x)) return x.some((y) => !isRecord(y) || givesTools(y, false));
    return (GIVES.test(k) && !holdsNothing(x)) || givesTools(x, false);
  });
}
const holdsNothing = (v: unknown): boolean =>
  v === null || v === undefined || v === false || (typeof v === "string" && /^\s*(?:\[\s*\]|\{\s*\})?\s*$/.test(v)) || (Array.isArray(v) && !v.length) || (isRecord(v) && (v.type === "skip" || !Object.keys(v).length || ("value" in v && holdsNothing(v.value))));

/**
 * What an action may do once live, by its key alone, for a plan that names it before a draft exists: judged as a draft's
 * step with it is, by every package that has the key. Null when nobody knows the key; empty when it only reads.
 */
export function namedAction(key: string, twin = false): Finding[] | null {
  const listed = packagesWith(key, twin);
  if (!listed.length && !WRITE_WORDS.test(key) && !/(?:^|-)http(?:-|$)/.test(key)) return null;
  return (listed.length ? listed : [""]).flatMap((pkg) => actionWrites(`clay_action:${pkg}/${key}`, "tool", undefined) ?? []);
}

/** Whether a tool, as a snapshot records it, is known to send or write outside Clay. False also means that this can't be told from its name. */
export const toolSends = (tool: string): boolean => tool === "message" || tool === "rep_task" || actionWrites(tool, "tool", undefined)?.kind === "sends";

/** Everything one step may write, empty when it is proven to write nothing. `inputs` gives the values the draft fixes on it. */
function writesOf(body: Raw, facts: DraftFacts, inputs: Given, seen: readonly string[]): WriteStep[] {
  const { nodeType, tools = [] } = nodeFacts(body);
  const id = idOf(body);
  const name = nameOf(body);
  // A wrongly named field is what stands between Greenware and the step, so that is said, not what the step might do.
  const hidden = hiddenBy(body);
  const unreadable: Finding | undefined = hidden ? { why: `${CANT_READ}, so it can't tell what it does: it ${hidden}`, kind: "unsure", what: "a step with a wrongly named field", field: true } : undefined;
  if (!nodeType) return [{ id, name, ...(unreadable ?? { why: "is of a type Greenware doesn't know", kind: "unsure" }) }];
  const found: Finding[] = tools.flatMap((tool): Finding[] => {
    const fn = FUNCTION.exec(tool);
    // A function a declared switch holds in dry run, in every place the step holds its input. An agent picks the inputs itself.
    if (fn && nodeType !== "agent" && isDryRun(body, tool, facts.switches) && switchedOff(body, [tool], facts.switches)) return [];
    if (fn) return functionWrites((fn[1] ?? fn[2])!, facts, inputs, seen).map(savedInside);
    if (tool === "message") return [{ why: "sends a message", kind: "sends" }];
    if (tool === "rep_task") return [{ why: "creates a rep task", kind: "sends" }];
    // An agent reads documents; any other tool it holds is a write unless it is proven to stay inside Clay. One that is no Clay action is named below.
    if (nodeType === "agent" && !tool.startsWith("clay_action:")) return [];
    const does = actionWrites(tool, nodeType, body);
    const address = does?.kind === "unsure" && !facts.oneStep ? getsOnly(body) : undefined;
    if (address) return unproven(`asks for ${address}`, ", and Greenware can't prove that this only looks something up", address, facts).map((w) => ({ ...w, ordinary: true as const }));
    return does ? [nodeType === "agent" ? savedInside(does.kind === "unsure" ? { ...does, kind: "unproven" } : does) : does] : [];
  });
  const others = nodeType === "agent" ? list(body.tools).filter((x) => !/^(?:clay_action|clay_function|document_source)$/.test(str(x.toolType) || str(x.type))) : [];
  // One that sits in another entry, or that names no function, is told as Clay keeps it.
  const known = new Set(others.map((x) => `${str(x.toolType)}:${str(x.actionPackageId) || str(x.tableId)}/${str(x.actionKey).replaceAll("?", "%3F")}`));
  const odd = nodeType === "agent" ? tools.filter((x) => !/^(?:message|rep_task)$|^(?:clay_action|document_source):/.test(x) && !FUNCTION.test(x) && !known.has(x)) : [];
  if (others.length || odd.length) {
    const its = allNames([...others.map(toolName), ...odd.map((x) => quoted(x))]);
    found.push({ why: `is an agent that can use ${its}, and ${cantTell(others.length + odd.length)}, so it counts as a write`, kind: "unproven", what: its });
  }
  if (nodeType === "agent") found.push(...agentWrites(body, facts, seen).map(savedInside));
  // What a step calls says nothing about the rest of it when its type is unknown.
  else if (!found.some(leavesClay) && !(nodeReach(nodeType, []).inside || (tools.length && (["tool", "waterfall"].includes(nodeType) || (nodeType === "subworkflow_call" && tools.every((x) => FUNCTION.test(x)))))))
    found.push({ why: `is a ${quoted(nodeType)} step, and Greenware can't tell what that does`, kind: "unsure" });
  if (unreadable) found.splice(0, found.length, ...found.filter((x) => x.kind !== "unsure"), unreadable);
  // Each one counts: a person has to see everything a step may send or write with.
  const testBody = nodeType !== "agent" && /http/i.test([nodeType, ...tools].join(" ")) ? testBodyOf(body) : undefined;
  return [...new Map(found.map((x) => [`${x.kind}\n${x.declare ?? ""}\n${x.failed ?? ""}\n${x.why}`, { id, name, ...x, ...(testBody ? { testBody } : {}) }])).values()];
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
/**
 * Clay didn't show it in full, so it counts as a write unless a person declared it as it is now. `calls` names it, and
 * `hides` says what Clay didn't show. `settles` is false when something else about it stands in the way whatever a person
 * says, so no command is named that wouldn't help.
 */
function unproven(calls: string, hides: string, id: string, facts: DraftFacts, settles = true): Finding[] {
  const shown = whatClayShows(id, facts.read);
  // Nobody is asked to vouch for what a moment's trouble hides.
  if (shown.unread) return [{ why: `${calls}, and ${COUNTS_MEANWHILE}`, bare: `${calls}, and ${NO_ANSWER} it just now`, kind: "unproven", declare: id, failed: true, what: id }];
  if (covers(facts.readOnly, id, shown, facts.play)) return [];
  const said = { bare: `${calls}${hides}`, kind: "unproven" as const, what: id };
  if (!settles) return [{ ...said, why: `${calls}${hides}, so it counts as a write` }];
  const ended = whyEnded(facts.readOnly, id, facts.play);
  const say = readOnlyCommand(facts.client, id, shown.whole ? undefined : facts.play);
  return [{ ...said, why: `${calls}${hides}, so it counts as a write. ${ended ? `${ended}. ` : ""}If it only reads, say so with ${say}`, declare: id, say }];
}
const cantTell = (many: number) => `Greenware can't tell what ${many === 1 ? "that does" : "those do"}`;

// ---------------------------------------------------------------------------------------------------------------------
// Inside a function or an agent

/**
 * What is being read already is in `seen`, by id. A workflow function read with the values one caller fixes on it says
 * nothing about another caller: only one read with nothing fixed stands for every call of it, and is marked so.
 */
const forAnyCaller = (id: string) => `${id} for any caller`;
/** Whether what this may do, whoever calls it with whatever inputs, is being read already, so it is found there. Nothing but a workflow function takes routes by its inputs. */
const readForAny = (seen: readonly string[], id: string) => seen.includes(id.startsWith("wf_") ? forAnyCaller(id) : id);

/** What a called function may write: a table function by its columns, a workflow function by its published steps. */
function functionWrites(id: string, facts: DraftFacts, inputs: Given, seen: readonly string[]): Finding[] {
  if (!/^wf_[A-Za-z0-9_-]+$/.test(id)) return tableWrites(id, facts, seen);
  const unread: Finding[] = [{ why: `calls the function ${id}, whose published steps Greenware can't read, so it counts as a write`, bare: `calls the function ${id}, whose published steps Greenware can't read`, kind: "unproven", what: id }];
  const any = inputs === NOTHING_FIXED;
  // One that calls itself is read again only for any caller, and only once, so this ends.
  if (seen.includes(forAnyCaller(id)) || (!any && seen.includes(id)) || seen.length >= MAX_DEPTH) return unread;
  const graph = publishedGraph(id, facts);
  if (graph === "failed") return [{ why: `calls the function ${id}, and ${COUNTS_MEANWHILE}`, bare: `calls the function ${id}, and ${NO_ANSWER} it just now`, kind: "unproven", failed: true, what: id }];
  if (!graph) return unread;
  // What the caller fixes on the function's inputs is what its own routes see.
  return reached(graph, null, facts, inputs, [...seen, any ? forAnyCaller(id) : id]).map(({ id: _, name, bare, ...w }): Finding => w.kind === "unread"
    ? { ...w, why: `calls the function ${id}, whose steps can't be read in full, so it counts as a write`, bare: `calls the function ${id}, whose steps can't be read in full`, what: id }
    : w.field && w.why.startsWith(CANT_READ) ? { ...w, why: `calls the function ${id}, whose step ${quoted(name, 100)} ${w.why}`, what: `${w.what} in ${quoted(name)} in ${id}` }
    : { ...w, why: `calls a function that runs ${quoted(name, 100)}, which ${w.why}`, ...(bare ? { bare: `calls a function that runs ${quoted(name, 100)}, which ${bare}` } : {}), what: `${w.what ? `${w.what} in ` : ""}${quoted(name)} in ${id}` });
}

/**
 * The published steps of a workflow function: null when Clay doesn't show them, "failed" when a read failed just now.
 * The caller runs the published version, so that one is read. The draft proves nothing about it, even when the newest
 * version is the published one: a draft edited back to an older version makes no new version.
 */
function publishedGraph(id: string, facts: DraftFacts): ReturnType<typeof snapshotGraph> | "failed" {
  const wf = facts.read(["workflows", "get", id]);
  if (wf === undefined) return "failed";
  const published = isRecord(wf) ? str(wf.publishedSnapshotId) : "";
  if (!published) return null;
  const version = ["workflows", "snapshots", "get", id, published];
  const answer = answered(version, facts.read(version));
  if (answer === undefined) return "failed";
  const graph = snapshotGraph(answer, id, published);
  return graph?.nodes.length ? graph : null;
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
  // A version keeps a tool's action under `toolData`, beside Clay's description of its inputs; `graph get` has it on the tool.
  const flat = (t: unknown): unknown => {
    if (!isRecord(t) || !isRecord(t.toolData) || t.actionKey !== undefined) return t;
    const { toolData, ...own } = t;
    const { type, parameters: _described, ...data } = toolData as Raw;
    return { ...data, toolType: type, ...own };
  };
  const nodes = (answer.nodes as Raw[]).map(({ nodeConfig, ...raw }) => {
    const n: Raw = Array.isArray(raw.tools) ? { ...raw, tools: raw.tools.map(flat) } : raw;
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

/** A column's action, as nodeFacts records it, that hands its work to a function or an agent. */
const CALLS_ON = new RegExp(`${FUNCTION.source}|subroutine|claygent|(?:^|[^a-z])(?:agent|routine)(?:$|[^a-z])`, "i");
/** The ids of what such a column calls. How Clay keeps them in a column isn't documented, so each one its settings name counts. */
const calledBy = (column: Raw, tool: string): string[] => {
  const fn = FUNCTION.exec(tool);
  return fn ? [(fn[1] ?? fn[2])!] : [...new Set([...JSON.stringify(column.settings ?? {}).matchAll(/(?<![A-Za-z0-9_])(?:t|wf|c)_[A-Za-z0-9][A-Za-z0-9-]{2,}/g)].map((m) => m[0]))].sort();
};

/**
 * What a table function may write, by its columns (`tables columns get`). A plain or formula column writes nothing. An
 * action column is judged as a step with that action is. A column that writes decides, whatever a person declared, and so
 * does one that calls a function which writes. What such a column calls is read too, so that a change in it is noticed.
 */
export function tableWrites(id: string, facts: DraftFacts, seen: readonly string[] = []): Finding[] {
  const answer = /^t_[A-Za-z0-9_-]+$/.test(id) ? facts.read(["tables", "columns", "get", id]) : undefined;
  const rows = isRecord(answer) && Array.isArray(answer.data) && answer.data.length && answer.data.every(isRecord) ? (answer.data as Raw[]) : null;
  // A list that Clay cut off still shows what its first columns do.
  const columns = rows && isRecord(answer) && !str(answer.cursor) && answer.hasMore !== true && answer.truncated !== true ? rows : null;
  const known: Finding[] = [];
  /** The columns that Clay doesn't show the work of. */
  const unclear = new Set<string>();
  let failed: string | undefined;
  const calls: string[] = [];
  let web = false;
  /** What its columns call, as sentences. */
  const others = new Set<string>();
  // In one order, whatever order Clay lists them in.
  for (const c of inOrder(rows ?? [])) {
    if (c.type === "source") continue;
    const settings = isRecord(c.settings) ? c.settings : {};
    const key = str(settings.actionKey);
    // Whatever a column holds beside its own action is found as in a step (nodeFacts).
    const nested = nodeFacts({ nodeType: "tool", column: { ...c, settings: Object.values(settings) } }).tools ?? [];
    // A plain column, or a formula that says what it computes, writes nothing.
    const plain = c.type === "basic" || (c.type === "formula" && showsFormula(c));
    if (plain && !nested.length) continue;
    const column = quoted(str(c.name).trim() || str(c.id));
    const own = c.type === "action" && key ? [`clay_action:${str(settings.actionPackageId)}/${key.replaceAll("?", "%3F")}`] : plain ? [] : [""];
    for (const tool of [...own, ...nested]) {
      /** What it calls was read to its end, and it sends: that says all there is to say of it. */
      let settled = false;
      // One that calls another function shows no steps of its own.
      const called = tool && CALLS_ON.test(tool) ? calledBy(c, tool).filter((x) => x !== id) : null;
      if (called && !called.length) others.add(`Clay doesn't show which function or agent ${column} calls, so Greenware can't notice when that one changes`);
      for (const x of called ?? []) {
        // What a column gives it isn't known, so it is read for any caller.
        const deeper = readForAny(seen, x) ? [] : seen.length + 1 >= MAX_DEPTH ? null : x.startsWith("c_") ? claygentWrites(x, facts, [], [...seen, id]) : functionWrites(x, facts, NOTHING_FIXED, [...seen, id]);
        const [sends, doubts] = [deeper?.filter((w) => w.kind === "sends") ?? [], deeper?.filter((w) => w.kind !== "sends") ?? []];
        settled ||= sends.length > 0 && !doubts.length;
        if (!sends.length || doubts.length) others.add(`Its column ${column} calls ${x}${!deeper ? ", which is too deep for Greenware to read, so it can't notice when that changes" : doubts.map((w) => `, which ${w.bare ?? w.why}`).join(" and")}`);
        for (const w of sends) known.push({ kind: "sends", why: `calls the table function ${id}, whose column ${column} ${w.why}`, what: `${w.what ? `${w.what} in ` : ""}${column} in ${id}` });
        if (doubts.some((w) => w.failed)) failed ??= `calls the table function ${id}, whose column ${column} calls ${x}`;
      }
      const does = tool && !/subroutine/i.test(tool) && !FUNCTION.test(tool) ? actionWrites(tool, "tool", undefined) : { why: "", kind: "unsure" as const };
      // An HTTP action may only read: how a column keeps its method isn't documented, so nothing here says which.
      const http = /^clay_action:[^/]*\/(?:.*-)?http(?:-|$)/.test(tool);
      if (does && http) calls.push(`${column} (${columnCall(settings)})`);
      if (does && KNOWN.has(does.kind) && !http) known.push({ kind: does.kind, why: `calls the table function ${id}, whose column ${column} ${does.why}`, what: `${column} in ${id}` });
      else if (does && !http && !settled) unclear.add(column);
      else if (does && http) web = true;
    }
  }
  const table = `calls the table function ${id}`;
  const told = [...(calls.length ? [`It calls ${calls.length === 1 ? "a web address" : "web addresses"} in ${calls.join(" and ")}`] : []), ...others].map((x) => `. ${x}`).join("");
  const hidden = [...unclear, ...(web && !unclear.size ? calls.map((x) => x.slice(0, x.indexOf('"', 1) + 1)) : [])];
  const hides = hidden.length ? `Clay doesn't show what its column${hidden.length === 1 ? "" : "s"} ${allNames(hidden)} ${hidden.length === 1 ? "does" : "do"}` : "";
  if (known.some(leavesClay)) {
    // What else is in it is told beside a column that is known to send: every address, every call and what Clay hides.
    const beside = calls.length ? `, and which calls ${calls.length === 1 ? "a web address" : "web addresses"} in ${calls.join(" and ")}` : "";
    const rest = [...(unclear.size ? [hides] : []), ...(columns ? [] : ["Clay didn't show all of its columns"]), ...others];
    const at = known.findIndex(leavesClay);
    return known.map((w, i) => (i === at ? { ...w, why: `${w.why}${beside}${rest.map((x) => `. ${x}`).join("")}` } : w));
  }
  // A column that saves to Audiences says nothing about one that Clay hides. A person's word is about what Clay shows,
  // so it doesn't cover what a read that failed just now would have shown.
  if (failed) return [...known, { why: `${failed}, and ${COUNTS_MEANWHILE}`, bare: `${failed}, and ${NO_ANSWER} it just now`, kind: "unproven", declare: id, failed: true, what: id }];
  if (!columns) return [...known, ...unproven(table, `, whose columns Greenware couldn't read in Clay${rows ? " to the end" : ""}${told}`, id, facts)];
  return [...known, ...(hides ? unproven(table, `, and ${hides}${told}`, id, facts) : [])];
}

/**
 * Whether a function holds a waterfall, at any depth: Clay's estimate of one is the average of its providers, so a record
 * can cost more. Null when Clay doesn't show enough to tell. Clay's docs don't say how a table keeps a waterfall; one tries
 * several actions in turn, so a table with at most one action has none.
 */
export function holdsWaterfall(id: string, facts: DraftFacts, seen: readonly string[] = []): boolean | null {
  if (seen.includes(id)) return false;
  if (seen.length >= MAX_DEPTH) return null;
  const inner: string[] = [];
  let unsure = false;
  if (/^wf_[A-Za-z0-9_-]+$/.test(id)) {
    const graph = publishedGraph(id, facts);
    if (!graph || graph === "failed") return null;
    if (graph.nodes.some((n) => n.nodeType === "waterfall")) return true;
    inner.push(...graph.nodes.flatMap((n) => functionsIn(nodeFacts(n).tools)));
  } else {
    const answer = /^t_[A-Za-z0-9_-]+$/.test(id) ? facts.read(["tables", "columns", "get", id]) : undefined;
    if (!isRecord(answer) || !Array.isArray(answer.data) || !answer.data.length || !answer.data.every(isRecord)) return null;
    const columns = (answer.data as Raw[]).filter((c) => c.type !== "source" && c.type !== "basic");
    if (columns.some((c) => /waterfall/i.test(JSON.stringify([c.type, c.settings])))) return true;
    unsure = !!str(answer.cursor) || answer.hasMore === true || answer.truncated === true || columns.filter((c) => c.type !== "formula").length > 1;
    inner.push(...columns.flatMap((c) => calledBy(c, (nodeFacts({ nodeType: "tool", column: c }).tools ?? []).find((t) => FUNCTION.test(t)) ?? "")).filter((x) => !x.startsWith("c_") && x !== id));
  }
  const found = [...new Set(inner)].map((x) => holdsWaterfall(x, facts, [...seen, id]));
  return found.includes(true) ? true : unsure || found.includes(null) ? null : false;
}

/** The ids of the functions among a step's tools, as nodeFacts records them. */
export const functionsIn = (tools: readonly string[] | undefined): string[] =>
  (tools ?? []).flatMap((tool) => { const m = FUNCTION.exec(tool); return m ? [(m[1] ?? m[2])!] : []; });

/**
 * What an agent may do. Its tools are on its Claygent, never on the step (`clay claygents get --help`), and that command
 * shows the current version only. So the tools count for the step when it can use no other version: it names the
 * current one, or there has only ever been one. Searching the web and reading documents are safe; any other tool is
 * judged by what it is (toolWrites). An agent with no Claygent has its whole configuration on the step.
 */
export function agentWrites(body: Raw, facts: DraftFacts, seen: readonly string[] = []): Finding[] {
  // Clay may keep them on the step or under nodeConfig, so every field is read wherever it is.
  const fields = everyField(body).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length));
  // Tools kept anywhere but on the step itself were judged only when they are actions.
  const elsewhere = fields.flatMap(([k, v]) => (k === "tools" && v !== body.tools ? list(v) : []));
  const found: Finding[] = fields.some(([k, v]) => k === "tools" && v !== body.tools)
    ? [{ why: `is an agent that keeps tools where Greenware can't judge them${elsewhere.length ? ` (${allNames(elsewhere.map(toolName))})` : ""}, so it counts as a write`, kind: "unproven", what: "an agent's tools" }] : [];
  const ids = [...new Set(fields.flatMap(([k, v]) => (k === "agentClaygentId" ? [str(v)] : [])))];
  if (ids.length > 1 || ids[0] === "") return [...found, { why: "is an agent that names its Claygent in two places that differ, so it counts as a write", kind: "unproven", what: "an agent" }];
  const id = ids[0];
  if (!id) {
    const whole = str(body.agentPrompt) !== "" && Array.isArray(body.tools) && !fields.some(([k]) => /claygent/i.test(k)) && !opensMore(body);
    // Its own tools were judged as a step's are.
    return whole || found.length ? found : [{ why: "is an agent whose tools the draft doesn't show, so it counts as a write", kind: "unproven", what: "an agent" }];
  }
  if (opensMore(body)) found.push({ why: `is an agent (${id}) whose step turns on a browser or an MCP server (${opened(body)}), so it counts as a write`, kind: "unproven", what: `${opened(body)} on ${id}` });
  // Clay keeps these itself and doesn't return them (`clay claygents get --help`), whatever id the step names.
  if (fields.some(([k, v]) => k === "agentType" && v === "account")) return [...found, ...unproven(`is an agent with account context (${id})`, ", whose tools Clay doesn't show", id, facts, !found.length).map((w) => ({ ...w, ...(found.length ? {} : { ordinary: true as const }) }))];
  // Its saved tools count too, beside what the step itself turns on.
  return [...found, ...claygentWrites(id, facts, fields.flatMap(([k, v]) => (/version/i.test(k) && /agent/i.test(k) ? [String(v)] : [])), seen, !found.length)];
}

/** Every field anywhere inside a value, with what it holds. */
const everyField = (v: unknown): [string, unknown][] => (Array.isArray(v) ? v.flatMap(everyField) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => [[k, x] as [string, unknown], ...everyField(x)]) : []);

/** Whether an agent's settings, on its step or its Claygent, turn on a browser or an MCP server. The names of its inputs and outputs aren't settings. */
const opensMore = (v: unknown): boolean => openings(v).length > 0;
/** Each such setting, with the names it holds. */
const openings = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap(openings) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => {
    if (/^(?:input|output)Schema$/.test(k)) return [];
    if (!/mcp|browser/i.test(k) || [null, undefined, "", false].includes(x as null) || (Array.isArray(x) && !x.length)) return openings(x);
    const names = (y: unknown): string[] => (typeof y === "string" ? [quoted(y)] : Array.isArray(y) ? y.flatMap(names) : isRecord(y) ? [y.name, y.key, y.label, y.id].filter((z): z is string => typeof z === "string" && z !== "").slice(0, 1).map((z) => quoted(z)) : []);
    return [`${k}${names(x).length ? ` ${allNames(names(x))}` : ""}`];
  }) : [];
const opened = (v: unknown): string => allNames(openings(v));

/** An agent's tool, by the name Clay shows for it. */
const toolName = (x: Raw): string => {
  const type = str(x.type) || str(x.toolType);
  return `${type === "mcp_server" ? "the MCP server " : ""}${quoted(str(x.key) || str(x.actionKey) || (isRecord(x.routine) ? str(x.routine.id) : "") || str(x.name) || type || "a tool with no name")}`;
};

/** Every text anywhere inside a value. */
const textsIn = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(textsIn) : isRecord(v) ? Object.values(v).flatMap(textsIn) : []);
/**
 * Whether an integration's entry says more than its key does: a package that Clay's list doesn't have the key in, or
 * settings that name another action, a function, an agent, a method that isn't a read or somewhere to call.
 */
function saysMore(x: Raw, listed: readonly string[], twin: boolean): boolean {
  const { key: _, type: __, appAccount: ___, ...rest } = x;
  if (everyField(rest).some(([k, v]) => /package/i.test(k) && typeof v === "string" && v !== "" && !listed.includes(v))) return true;
  if ((nodeFacts({ nodeType: "tool", rest }).tools ?? []).some((tool) => FUNCTION.test(tool) || !!actionWrites(tool, "tool", undefined))) return true;
  if (everyField(rest).some(([k, v]) => /webhook|callback|mcp|browser/i.test(k) && ![null, undefined, "", false].includes(v as null))) return true;
  return textsIn(rest).some((t) => {
    if (/^(?:post|put|patch|delete|send)$/i.test(t.trim()) || /(?<![A-Za-z0-9_])(?:t|wf|c)_[A-Za-z0-9]{3}/.test(t)) return true;
    // A text shaped like an action's key is one: another lookup is fine, anything else isn't known to be.
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(t)) return false;
    return packagesWith(t, twin).length ? packagesWith(t, twin).some((pkg) => actionWrites(`clay_action:${pkg}/${t}`, "tool", undefined)) : WRITE_WORDS.test(t);
  });
}

/**
 * What a Claygent may do with one tool: null when it only reads, what it is known to do, or "unknown" when only a person
 * can tell. An integration is a Clay action and is judged as a step with it is. Clay shows its key without the package,
 * so every package that has the key counts. A save to Audiences counts as sending: what an agent saves, and when, no
 * test can hold off. A routine is a function, and what it may do is read like one.
 */
function toolWrites(x: Raw, facts: DraftFacts, seen: readonly string[]): { sends: string } | "unknown" | Finding[] {
  if (x.type === "document_source") return [];
  const key = str(x.key);
  if (x.type === "integration" && key) {
    const listed = packagesWith(key, facts.twin);
    const does = (listed.length ? listed : [""]).flatMap((pkg) => actionWrites(`clay_action:${pkg}/${key}`, "tool", undefined) ?? []);
    const known = does.find(isKnown);
    return known ? { sends: known.why } : does.length || saysMore(x, listed, !!facts.twin) ? "unknown" : [];
  }
  const [, fn] = /^(?:function|workflow):((?:t|wf)_[A-Za-z0-9_-]+)$/.exec(x.type === "routine" && isRecord(x.routine) ? str(x.routine.id) : "") ?? [];
  if (!fn) return "unknown";
  // An agent picks the inputs itself, so what a caller that fixes them was told says nothing here.
  if (readForAny(seen, fn)) return [];
  if (seen.length >= MAX_DEPTH) return "unknown";
  return functionWrites(fn, facts, NOTHING_FIXED, seen).map((w) => (isKnown(w) ? { ...w, kind: "sends" } : w));
}

/**
 * What a saved Claygent may do. `pins` are the versions the step names, none when it names none; `seen` is what called
 * it. `settles` is false when a person's word about it wouldn't let a test run anyway.
 */
export function claygentWrites(id: string, facts: DraftFacts, pins: readonly string[] = [], seen: readonly string[] = [], settles = true): Finding[] {
  const agent = /^[A-Za-z0-9_-]+$/.test(id) ? facts.read(["claygents", "get", id]) : undefined;
  if (!isRecord(agent) || agent.id !== id || !Array.isArray(agent.tools) || !agent.tools.every(isRecord) || !isRecord(agent.version)) return unproven(`is an agent (${id})`, " whose tools Clay didn't show", id, facts, settles);
  // One that something it calls uses again is being read already: its tools are found there. Which version is used differs by the caller.
  const again = seen.includes(id);
  const tools = again ? [] : inOrder(agent.tools as Raw[]).map((x) => ({ x, does: toolWrites(x, facts, [...seen, id]) }));
  const found: Finding[] = [];
  // What is known to send decides, whatever a person declared. Tools that do the same are named together.
  const same = new Map<string, Raw[]>();
  for (const { x, does } of tools) if (typeof does === "object" && "sends" in does) same.set(does.sends.replace(` (${str(x.key)})`, ""), [...(same.get(does.sends.replace(` (${str(x.key)})`, "")) ?? []), x]);
  for (const [does, by] of same) {
    const names = allNames(by.map(toolName));
    found.push({ why: `is an agent (${id}) that can use ${names}, ${by.length === 1 ? `which ${tools.flatMap((t) => (t.x === by[0] && typeof t.does === "object" && "sends" in t.does ? [t.does.sends] : [])).join("")}` : `each of which ${does}`}`, kind: "sends", what: names });
  }
  for (const { does } of tools) if (Array.isArray(does)) found.push(...does.map((w) => ({ ...w, why: `is an agent (${id}) that ${w.why}`, ...(w.bare ? { bare: `is an agent (${id}) that ${w.bare}` } : {}) })));
  if (!again && opensMore(agent)) found.push({ why: `is an agent (${id}) that can use a browser or an MCP server (${opened(agent)}), so it counts as a write`, bare: `is an agent (${id}) that can use a browser or an MCP server (${opened(agent)})`, kind: "unproven", what: `${opened(agent)} on ${id}` });
  const { id: current, number } = agent.version;
  const older = !(pins.length ? pins.every((v) => v === current || v === String(number)) : number === 1);
  const unknown = tools.flatMap(({ x, does }) => (does === "unknown" ? [toolName(x)] : []));
  // Something else that no word about this agent settles.
  const helps = settles && found.every((w) => w.declare);
  if (unknown.length) return [...found, ...unproven(`is an agent (${id}) that can use ${allNames(unknown)}`, `, and ${cantTell(unknown.length)}${older ? ", nor what an older version that this step may use does" : ""}`, id, facts, helps).map((w) => ({ ...w, what: allNames(unknown) }))];
  return [...found, ...(older ? unproven(`is an agent (${id})`, " of which Clay shows only the current version, and this step may use an older one", id, facts, helps).map((w) => ({ ...w, ...(pins.length ? {} : { ordinary: true as const }) })) : [])];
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

/** The rows of a list that Clay showed, and whether that is all of them. */
function everyRow(read: ReadJson, args: readonly string[]): { rows: Raw[]; whole: boolean } {
  const rows: Raw[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = read([...args, ...(cursor ? ["--cursor", cursor] : [])]);
    if (!isRecord(answer) || !Array.isArray(answer.data)) return { rows, whole: false };
    rows.push(...list(answer.data));
    if (!answer.data.every(isRecord) || answer.hasMore === true || answer.truncated === true) return { rows, whole: false };
    cursor = str(answer.cursor);
    if (!cursor) return { rows, whole: true };
  }
  return { rows, whole: false };
}

/** What is live and starts from Audiences: in words, and by id, for telling two with one name apart. */
interface Starts { found: string[]; ids: string[]; unread: string[] }

/**
 * What in the workspace is live and starts from Audiences records, a segment or a field change, in words that finish
 * "writes to Audiences, and …"; nothing `found` and nothing `unread` when Clay shows there is nothing. A test's row can be a real person, and what it
 * saves could make another workflow message them. What can't be read counts, so an empty answer is the only yes.
 *
 * Clay shows it in five lists (each command's help): published workflow triggers, signals, active sequences, ad syncs,
 * and tables, whose source is only on the table itself. A draft's own trigger isn't live, so a play never stops itself.
 *
 * One thing found settles a test, so there the lists after it aren't read. Gate B shows a person what a save sets off,
 * so `whole` goes on through the signals, sequences and ad syncs. Tables take a call each: they are read only while
 * nothing else is found, and the answer says when they weren't. Everything of a kind is named, in one order, whatever
 * order Clay lists it in. A list that Clay shows in part still says what is in that part, and which list it is.
 */
function startsFromAudiences(read: ReadJson, whole: boolean): Starts {
  const found: string[] = [];
  const ids: string[] = [];
  /** The lists Clay didn't show to the end. */
  const short: string[] = [];
  const done = () => found.length > 0 && !whole;
  const end = (...more: string[]): Starts => ({
    found, ids: ids.sort(),
    unread: [...(short.length ? [`Clay didn't show every ${all(short)} in this workspace, so something ${found.length ? "else " : ""}live may start from Audiences`] : []), ...more],
  });
  /** The rows of one list, as far as Clay shows them. */
  const rowsOf = (what: string, args: readonly string[]): Raw[] => {
    const { rows, whole: every } = everyRow(read, args);
    if (!every) short.push(what);
    return rows;
  };
  const add = (rows: readonly Raw[], one: (names: string) => string, many: (names: string) => string): void => {
    if (!rows.length) return;
    const name = (x: Raw) => quoted(str(x.name).trim() || str(x.id));
    const names = rows.map((x) => (str(x.id) && rows.some((y) => y !== x && name(y) === name(x)) ? `${name(x)} (${str(x.id)})` : name(x)));
    found.push(rows.length === 1 ? one(names[0]!) : many(allNames(names)));
    ids.push(...rows.map((x) => str(x.id) || str(x.name)));
  };

  // The live list holds published triggers only, so there just a paused one is stopped. It leaves out a published one
  // whose settings Clay can't work out (its help); the other list has it, with the version that is live.
  const triggers = ["workflows", "triggers", "list"];
  const answer = read([...triggers, "--scope", "live"]);
  const live = isRecord(answer) && answer.scope === "live" ? everyRow((args) => (args.includes("--cursor") ? undefined : answer), triggers) : { rows: [], whole: false };
  const listed = everyRow(read, triggers);
  if (!live.whole || !listed.whole) short.push("published trigger");
  const known = new Set(live.rows.map((x) => str(x.id)).filter(Boolean));
  const starts = [...live.rows, ...listed.rows.filter((x) => !known.has(str(x.id)) && (x.status !== "draft" || !!x.liveVersionId))].filter((x) => x.status !== "paused" && !FROM_ELSEWHERE.has(str(x.triggerType)));
  for (const sure of [true, false]) {
    const these = starts.filter((x) => FROM_AUDIENCES.has(str(x.triggerType)) === sure);
    const flows = these.map((x) => `${(isRecord(x.reactionSettings) && str(x.reactionSettings.workflowId)) || `behind trigger ${str(x.id)}`}\n${str(x.triggerType) || "unknown"}`);
    const each = [...new Set(flows)].sort().map((x) => {
      const [flow, type] = x.split("\n") as [string, string];
      const many = flows.filter((y) => y === x).length;
      return { flow, by: many > 1 ? `(${many} ${type} triggers)` : `(${type === "unknown" ? "an unknown" : type} trigger)` };
    });
    if (each.length === 1) found.push(`the live workflow ${each[0]!.flow} ${sure ? "starts" : "may start"} from Audiences ${each[0]!.by}`);
    else if (each.length) found.push(`the live workflows ${allNames(each.map((x) => `${x.flow} ${x.by}`))} ${sure ? "start" : "may start"} from Audiences`);
    ids.push(...these.map((x) => str(x.id) || str(x.triggerType)));
  }
  if (done()) return end();

  const watching = rowsOf("signal", ["signals", "list"]).filter((x) => !STOPPED_SIGNAL.has(x.runStatus) && (!isRecord(x.input) || (x.input.audiences !== null && x.input.audiences !== undefined) || (isRecord(x.signal) && x.signal.type === "AudienceFieldChange")));
  add(watching, (x) => `the running signal ${x} watches Audiences records`, (x) => `the running signals ${x} watch Audiences records`);
  if (done()) return end();

  const sequences = rowsOf("active sequence", ["sequences", "list", "--filter", "status=active", "--limit", "100"]);
  add(sequences.filter((x) => x.audience !== null && x.audience !== undefined), (x) => `the active sequence ${x} takes its leads from an audience`, (x) => `the active sequences ${x} take their leads from an audience`);
  if (done()) return end();

  const pushing = rowsOf("ad sync", ["ad-syncs", "list", "--limit", "100"]).filter((x) => !STOPPED_SYNC.has(x.status) && !(ENDED_SYNC.has(x.status) && isRecord(x.schedule) && x.schedule.scheduleType === "ONE_TIME"));
  add(pushing, (x) => `the ad sync ${x} pushes an audience to an ad platform`, (x) => `the ad syncs ${x} push an audience to an ad platform`);
  if (done()) return end();
  if (found.length) return end("Greenware didn't check whether a table takes its rows from Audiences too");
  // What isn't known already stops a test, so its tables need no call each.
  if (short.length && !whole) return end();

  const tables = rowsOf("table", ["tables", "list", "--limit", "100"]);
  if (tables.length > MAX_TABLES) return end(`Greenware reads the source of at most ${MAX_TABLES} tables before a test and this workspace has ${tables.length}, so one of them may take its rows from Audiences. That limit is Greenware's own: a person deletes the tables nobody uses, or leaves this step to its first live check`);
  const fed: Raw[] = [];
  // In one order, so which one a test names doesn't hang on the order of the list.
  for (const table of [...tables].sort((a, b) => (str(a.id) < str(b.id) ? -1 : 1))) {
    const { rows, whole: every } = /^t_[A-Za-z0-9_-]+$/.test(str(table.id)) ? everyRow(read, ["tables", "columns", "get", str(table.id)]) : { rows: [], whole: false };
    const sources = rows.filter((c) => c.type === "source").map((c) => (Array.isArray(c.sources) && c.sources.every(isRecord) ? (c.sources as Raw[]) : null));
    if (sources.some((x) => x?.some((s) => (s.audience !== null && s.audience !== undefined) || /audience/i.test(str(s.sourceType))))) fed.push(table);
    else if (!every || !rows.length || sources.includes(null)) short.includes("table's source") || short.push("table's source");
    if (!whole && (fed.length || short.length)) break;
  }
  add(fed, (x) => `the table ${x} takes its rows from an audience`, (x) => `the tables ${x} take their rows from an audience`);
  return end();
}

// ---------------------------------------------------------------------------------------------------------------------
// Which steps a run reaches

/**
 * What these writes are when a test runs them. One to Audiences leaves Clay after all when something live in the
 * workspace may start from it, or when Clay doesn't show that nothing does. The workspace is read only for such a
 * write. Build's check and the gates judge the draft alone, so they don't ask.
 */
export function inATest(writes: readonly WriteStep[], facts: DraftFacts): WriteStep[] {
  const starts = writes.every(leavesClay) ? null : audiencesStart(facts.read);
  return writes.map((w) => (starts && !leavesClay(w) ? { ...w, kind: "spreads", why: `${w.why}, and ${starts.why}`, ...(starts.failed ? { failed: true as const } : {}) } : w));
}

/** One read, by name. Which page of a list it was isn't part of it: Clay's page marks differ from one answer to the next. */
const readName = (args: readonly string[]): string => (args.includes("--cursor") ? args.slice(0, args.indexOf("--cursor")) : args).join(" ");

/** What a write to Audiences can start (audiencesStart): `why` in words, `ids` which things those are, `unread` the reads that gave no answer. */
export interface AudiencesStart { why: string; failed?: true; ids: string[]; unread: string[] }
/**
 * What a write to Audiences can start now (startsFromAudiences); `failed` when nothing was found and a read didn't
 * answer. `own` is a workflow whose own triggers don't count: the play that writes. `whole` goes on after the first find.
 */
export function audiencesStart(ask: ReadJson, own?: string, whole = false): AudiencesStart | null {
  const unread = new Set<string>();
  const starts = startsFromAudiences((args) => {
    const answer = ask(args);
    if (answer === undefined) unread.add(readName(args));
    const others = (x: unknown) => !isRecord(x) || !isRecord(x.reactionSettings) || x.reactionSettings.workflowId !== own;
    return own && args[1] === "triggers" && isRecord(answer) && Array.isArray(answer.data) ? { ...answer, data: answer.data.filter(others) } : answer;
  }, whole);
  const why = [...starts.found, ...starts.unread].join(", and ");
  return why ? { why, ...(unread.size && !starts.found.length ? { failed: true as const } : {}), ids: starts.ids, unread: [...unread].sort() } : null;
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

/** The id and the name of the rule a connection stands for, as its condition has them; the id alone when it lists no such rule. */
export function ruleNames(graph: { nodes: readonly Raw[] }, { from, rule }: Route): string[] {
  if (rule === undefined) return [];
  const config = graph.nodes.find((n) => idOf(n) === from)?.rulesConditionalConfig;
  const name = isRecord(config) ? str(list(config.rules).find((r) => r.id === rule)?.name) : "";
  return [rule, ...(name && name !== rule ? [name] : [])];
}

/** Every connection of a draft and the route it is, or null when one can't be read. */
export const draftRoutes = (graph: unknown): Route[] | null =>
  isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? routesOf(graph.nodes as Raw[], isRecord(graph.summary) ? graph.summary.edges ?? [] : []) : null;

/**
 * The fixed value a step's field holds, through a merge that holds it too, or undefined when nothing settles it. A rep
 * task whose settings leave the user to its input says so under the input's own name (`assignee`): that is no value.
 */
export function fixedField(graph: unknown, step: Raw, field: string): unknown {
  const { assignee, ...task } = isRecord(step.repTask) ? step.repTask : {};
  const node = isRecord(assignee) && assignee.type === "input" ? { ...step, repTask: task } : step;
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
export const isTemplate = (v: unknown) => typeof v === "string" && /\{\{|\$\{|\{%/.test(v);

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
        if (key === "inputSchema") walk(fieldsOf(x), "properties");
        else walk(x, key);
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

/** The pins a mapping takes its value from, when all it does is name one input of its step; else none. */
function pinsOf(at: Raw, mapping: Raw): Raw[] {
  const ref = mapping.type === "reference" ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(str(mapping.expression))?.[1] : undefined;
  if (!ref) return [];
  // Clay may pin the name on the mapping itself, which then decides.
  const bound = isRecord(mapping.sourceBindings) ? mapping.sourceBindings[ref] : undefined;
  return bound === undefined ? placesOf(at, (k) => k === ref).pins : isRecord(bound) ? [bound] : [];
}
/** The field a pin reads: `run_mode` for `$.run_mode`. */
const pathOf = (pin: Raw): string | undefined => /^\$\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(str(pin.sourcePath))?.[1];

/** The fixed value a step's input holds in the draft, or undefined when nothing known settles it, or two places differ. */
function fixedInput(node: Raw, input: string, draft: Draft, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  /** A mapping's value: its own, or the one the input it names is pinned to. */
  const settle = (at: Raw, mapping: unknown): unknown => {
    if (!isRecord(mapping)) return undefined;
    if (mapping.type === "static") return isTemplate(mapping.value) ? undefined : mapping.value;
    return agreed(pinsOf(at, mapping).map(pinned));
  };
  const pinned = (pin: Raw): unknown => {
    const from = str(pin.sourceNodeId);
    const path = pathOf(pin);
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

/** What a step fixes on the inputs of a function it calls. An agent picks them itself, so what its step holds fixes none. */
const givenBy = (n: Raw, draft: Draft): Given => (n.nodeType === "agent" ? NOTHING_FIXED : (path) => (path.includes(".") ? undefined : fixedInput(n, path, draft)));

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
  // From the trigger, everything runs.
  if (triggersOf(graph).has(nodeId)) return fromHere ? everyStep(graph, facts) : draftWrites(graph, null, facts);
  const ids = new Set([nodeId]);
  if (fromHere) {
    const routes = routesOf(nodes, isRecord(graph.summary) ? graph.summary.edges : undefined);
    if (!routes) return null;
    for (const id of ids) for (const e of routes) if (e.from === id) ids.add(e.to);
  }
  const steps = nodes.filter((n) => ids.has(idOf(n)));
  // No declared switch or address either: the test's own inputs decide what it holds.
  return steps.length === ids.size ? steps.flatMap((n) => writesOf(n, { ...facts, switches: [], oneStep: true }, NOTHING_FIXED, [])) : null;
}

/** A step as it is now, and what is behind it: what a test's record and Gate B are compared by. */
export interface StepNow {
  id: string;
  name: string;
  /** Its own settings and wiring. */
  step: string;
  /** What Clay shows of each function and Claygent it calls, however deep, by the read that shows it. */
  behind: Record<string, string>;
  /** The reads behind it that Clay gave no answer to. */
  unread: string[];
  /** What it may write when nothing holds it off. */
  writes: WriteStep[];
}

/** Every step of a draft but its triggers, as it is now. */
export function stepsNow(graph: unknown, facts: DraftFacts): StepNow[] {
  if (!isRecord(graph) || !Array.isArray(graph.nodes) || !graph.nodes.every(isRecord)) return [];
  return (graph.nodes as Raw[]).filter((n) => n.nodeType !== "trigger" && idOf(n)).map((n) => {
    const behind: Record<string, string> = {};
    const unread = new Set<string>();
    const read: ReadJson = (args) => {
      const answer = facts.read(args);
      if (answer === undefined) unread.add(args.join(" "));
      const shown = contentOf(args, answer);
      if (shown !== undefined) behind[args.join(" ")] = shown;
      return answer;
    };
    const writes = writesOf(n, { ...facts, read, switches: [] }, NOTHING_FIXED, []);
    return { id: idOf(n), name: nameOf(n), step: nodeFingerprint(n).slice(0, 16), behind, unread: [...unread].sort(), writes };
  });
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
  const triggers = triggersOf(graph);
  const draft: Draft = { byId, triggers: start ? new Set(start) : triggers, given };
  // Two steps with one id can't be told apart, so neither can their routes.
  const routes = byId.size === nodes.length ? routesOf(nodes, graph.summary.edges) : null;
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

/** The steps a run of the whole draft gets to, by the values the draft fixes. Null when a step or a connection can't be read. */
export function stepsRun(graph: unknown): Set<string> | null {
  const way = wayThrough(graph, null, NOTHING_FIXED);
  return way?.routes ? way.run((e) => !way.blocked(e)) : null;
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
  const writes = steps.flatMap((n) => writesOf(n, facts, givenBy(n, way.draft), seen));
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
  /**
   * The setting it reads, as it is called where it is: a gate's `mode` may read `run_mode`. `step` is where a person finds
   * it, and there is none when whatever calls the function gives it: `call` is then the step whose call does. Missing when
   * the draft doesn't show one such place.
   */
  setting?: { key: string; step?: string; call?: string };
  /** The step that calls the function that place is in, when it is in one. */
  in?: string;
}

/** Where the value of a gate's input comes from. */
function readFrom(gate: Raw, input: string, draft: Draft): Pick<Check, "from" | "setting"> {
  const { mapped, pins } = placesOf(gate, (k) => k === input);
  const all = [...pins, ...mapped.flatMap((m) => (isRecord(m) ? pinsOf(gate, m) : []))];
  const steps = [...new Set(all.map((p) => str(p.sourceNodeId)))];
  const source = steps.length === 1 ? draft.byId.get(steps[0]!) : undefined;
  const from = source && !draft.triggers.has(steps[0]!) ? { from: { name: nameOf(source), nodeType: str(source.nodeType) } } : {};
  // Written on the gate itself.
  if (!all.length) return mapped.length === 1 ? { setting: { key: input, step: nameOf(gate) } } : {};
  const key = pathOf(all[0]!);
  if (!key || steps.length > 1 || all.some((p) => pathOf(p) !== key) || mapped.some((m) => !isRecord(m) || !pinsOf(gate, m).length)) return from;
  if (draft.triggers.has(steps[0]!)) return { setting: { key } };
  const has = source?.nodeType === "merge" ? placesOf(source, (k) => k === key).merged.length > 0 : source?.nodeType === "code" && !!settingsOf(str(source.code))?.has(key);
  return has ? { ...from, setting: { key, step: nameOf(source!) } } : from;
}

const comparisons = (condition: unknown): Raw[] => (!isRecord(condition) ? [] : condition.type === "BinOp" ? [condition] : Array.isArray(condition.items) ? condition.items.flatMap(comparisons) : []);

function checksOf(way: Way, e: Route): Check[] {
  const gate = way.draft.byId.get(e.from);
  if (!gate) return [];
  const rule = ruleOf(gate, e);
  return (e.isDefault ? rulesOf(gate) : rule ? [rule] : []).flatMap((r) => comparisons(r.condition)).map((c): Check => {
    const input = String(Array.isArray(c.dataPath) ? c.dataPath[0] : "");
    const held = fixedInput(gate, input, way.draft);
    return {
      gate: nameOf(gate), gateId: idOf(gate), input, operator: str(c.operator), wanted: c.value, onDefault: e.isDefault,
      ...(held === undefined ? {} : { held: held instanceof AtMost ? held.held : held }),
      ...readFrom(gate, input, way.draft),
    };
  });
}

/** A check in the function that `n` calls, as it is seen from where `n` is: a value the function is given may be set by this call, or by what calls the function `n` is in. */
function fromCall(c: Check, n: Raw, draft: Draft): Check {
  if (!c.setting || c.setting.step || c.setting.call) return { ...c, in: c.in ?? nameOf(n) };
  const up = readFrom(n, c.setting.key, draft).setting;
  return { ...c, setting: up && !up.step ? up : { key: c.setting.key, call: nameOf(n) } };
}

/** One route from a conditional to another step: whether the draft's fixed values keep it shut in a test, and which of the inputs it tests are fixed and which come from the row. */
export interface RouteTest { rule?: string; isDefault: boolean; shut: boolean; /** Its rules can be read; code and an agent's choice can't. */ read: boolean; fixed: string[]; row: string[] }

export function routeTests(graph: unknown, from: string, to: string): RouteTest[] {
  const way = wayThrough(graph, null, NOTHING_FIXED);
  return (way?.routes ?? []).filter((e) => e.from === from && e.to === to).map((e) => {
    const gate = way!.draft.byId.get(from);
    const read = !!gate && rulesOf(gate).length > 0;
    const props = gate ? Object.keys(inputsOf(gate)) : [];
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
  const inputs = gate ? Object.keys(inputsOf(gate)) : [];
  const code = gate ? str(gate.code) : "";
  const ASKS = /\bcontext\.get_input\(\s*(["'])(\w+)\1/g;
  // Any other use of `context` than asking for one input by name, or taking a route, could read them all.
  const plain = /^\s*(?:#[^\n]*\n\s*)*def handler\(context\):/.test(code) && !/\bcontext\b/.test(code.replace("handler(context)", "").replace(ASKS, "").replace(/\bcontext\.transition_to\(/g, ""));
  const asked = new Set([...code.matchAll(ASKS)].map((m) => m[2]!));
  return plain ? inputs.filter((x) => asked.has(x)) : inputs;
}

/** Those of a shut route's checks that keep it shut. */
const closing = (way: Way, e: Route): Check[] =>
  checksOf(way, e).filter((c) => c.held !== undefined && settled({ type: "BinOp", dataPath: [c.input], operator: c.operator, value: c.wanted }, () => c.held) === e.isDefault);

/** What keeps a step from writing in a draft as it stands. `inside`: the step that calls the function where the checks are. */
export interface Shut {
  checks: Check[];
  inside?: string;
  /** The steps held off in the functions this one calls, whatever else those functions do. Their ids are the draft's step's id and theirs. */
  within?: { id: string; name: string; writes: WriteStep[]; checks: Check[] }[];
}
/**
 * For each step no run gets to, or whose call writes nothing as it is made, the checks that have to turn for it to act.
 * `graph` is the draft with golive.md's edits in.
 */
export const shutSteps = (graph: unknown, facts: DraftFacts): Map<string, Shut> => shutIn(wayThrough(graph, null, NOTHING_FIXED), facts, []);

function shutIn(way: Way | null, facts: DraftFacts, seen: readonly string[]): Map<string, Shut> {
  const out = new Map<string, Shut>();
  if (!way?.routes) return out;
  const runs = way.run((e) => !way.blocked(e));
  const closers = way.routes.filter(way.blocked);
  const once = (checks: Check[]) => [...new Map(checks.map((c) => [`${c.gateId} ${c.input} ${String(c.wanted)}`, c])).values()];
  for (const n of way.steps) {
    const id = idOf(n);
    if (!runs.has(id)) {
      // Each one it can't be reached without. Where one of several would do, the first.
      const needed = closers.filter((c) => !way.run((e) => e !== c).has(id));
      const some = needed.length ? needed : closers.filter((c) => way.run((e) => !way.blocked(e) || e === c).has(id)).slice(0, 1);
      out.set(id, { checks: once(some.flatMap((e) => closing(way, e))) });
      continue;
    }
    const tools = nodeFacts(n).tools ?? [];
    const dry = facts.switches.filter((w) => tools.some((tool) => isCallTo(tool, w.function))).flatMap((w) => Object.entries(w.writesWhen).map(([input, on]): Check => ({ gate: nameOf(n), gateId: id, input, operator: "Equal", wanted: on, onDefault: false, held: !on, setting: { key: input, step: nameOf(n) } })));
    if (dry.length && switchedOff(n, tools, facts.switches)) {
      out.set(id, { checks: dry });
      continue;
    }
    const within: NonNullable<Shut["within"]> = [];
    for (const tool of tools) {
      const fn = /^wf_[A-Za-z0-9_-]+$/.exec(FUNCTION.exec(tool)?.[1] ?? FUNCTION.exec(tool)?.[2] ?? "")?.[0];
      if (!fn || seen.includes(fn) || seen.length >= MAX_DEPTH) continue;
      const inner = wayThrough(publishedGraph(fn, facts), null, givenBy(n, way.draft));
      const held = shutIn(inner, facts, [...seen, fn]);
      for (const x of inner?.steps ?? []) {
        const off = held.get(idOf(x));
        const seenHere = (checks: Check[]) => checks.map((c) => fromCall(c, n, way.draft));
        if (off?.within) within.push(...off.within.map((w) => ({ ...w, id: `${id}/${w.id}`, checks: seenHere(w.checks) })));
        if (!off?.checks.length || off.inside) continue;
        const writes = writesOf(x, { ...facts, switches: [] }, NOTHING_FIXED, []).filter((w) => isKnown(w) || leavesClay(w));
        if (writes.length) within.push({ id: `${id}/${idOf(x)}`, name: nameOf(x), writes, checks: seenHere(off.checks) });
      }
    }
    if (within.length) out.set(id, { checks: within[0]!.checks, inside: nameOf(n), within });
  }
  return out;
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
  /** The step that calls the function they are in, when they are in one, and its id in the draft. */
  inside?: string;
  caller?: string;
  /** The function they are in sets what holds them off itself, so nothing in the draft or golive.md can change it. */
  own?: true;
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
    const checks = closing(after, e).filter(is);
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
      const graph = publishedGraph(fn, facts);
      const as = (node: Raw, way: Way) => wayThrough(graph, null, givenBy(node, way.draft));
      return shutInBoth(as(was, before), as(n, after), facts, is, [...seen, fn]).map((x) => ({ ...x, inside: x.inside ?? nameOf(n), caller: idOf(n), ...(x.inside || x.checks.some((c) => c.from || c.setting?.step) ? { own: true as const } : {}) }));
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

