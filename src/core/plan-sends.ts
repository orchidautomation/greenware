import { packagesWith } from "../clay/action-reach.ts";
import { nodeKind } from "./contract-plan.ts";
import { type Finding, isKnown, leavesClay, namedAction } from "./draft-reach.ts";
import type { DoorSwitch } from "./golive.ts";
import { CONNECTIONS } from "./open-settings.ts";
import { nodeKind as rowKind, parsePlanNodeTable, type PlanGraphNode } from "./plan-graph.ts";
import { oneLine } from "./reasons.ts";
import { primitiveNodes } from "./standard-constraints.ts";

/**
 * What a plan does outside Clay once it is live, before any draft exists (ORCHID-784). Two sources: the plan's own words,
 * in its numbered steps, and what those steps, the graph's node table and the to-dos name. draft-reach.ts judges what an
 * action does, here as in a draft. Where the two disagree, that is said.
 *
 * No type of step is passed over. A step stays inside Clay only by what is declared: the action that stands where the plan
 * has to name it, a person's word about the function it calls, or, for a step that only routes, waits or holds others, that
 * everything it names is a step of the plan (`accounted`). Its sentence may add to what is shown or move it up and never
 * takes anything away, and a step nothing is declared about may send. `nothing` is true only when no such step is left.
 * An action known to send, a message step and a function's write switch win over whatever else the plan says of the step.
 *
 * Pure: it reads the plan's text and what it is given.
 */

export interface PlanStep {
  /** The step's number in `## Primitives`. */
  n: string;
  /** What the plan says it does, on one line, whole but for its inputs and outputs. */
  says: string;
  /** Everything the plan writes about it. */
  whole: string;
}

export interface PlanSends {
  /** Steps that send or write outside Clay. */
  outside: PlanStep[];
  /** Rep tasks: they reach the client's own people. */
  reps: PlanStep[];
  /** Writes to Clay's own Audiences. */
  audiences: PlanStep[];
  /**
   * Steps that may send or write: nothing declared says they don't. `why` ends the sentence. `loud`: it names an app, a
   * message or an agent's tools, so it stands by itself, above the others.
   */
  unknown: (PlanStep & { why: string; loud: boolean })[];
  /** Steps declared to stay inside Clay and to write nothing there. */
  inside: PlanStep[];
  /** Where the plan's words and what it names disagree. */
  disagree: string[];
  /** Every step is declared to stay inside Clay. */
  nothing: boolean;
}

export interface PlanSendsInput {
  plan: string;
  /** The person's to-dos, which connect apps and make campaigns. */
  todos?: readonly { key: string; what: string; connection?: string }[];
  /** Write switches of the client's functions: one that is called writes once it is live. */
  switches?: readonly DoorSwitch[];
  /** Functions the client's list has, by id. */
  functions?: ReadonlyMap<string, string>;
  /** Functions and saved agents that only read, as Clay shows them or a person said, by id. */
  harmless?: readonly string[];
  twin?: boolean;
}

/** Verbs that send or write, as a plan's sentence uses them. */
const VERBS = "add|adds|append|appends|assign|assigns|create|creates|delete|deletes|enrol|enrols|enroll|enrolls|insert|inserts|invite|invites|log|logs|message|messages|notify|notifies|overwrite|overwrites|post|posts|publish|publishes|push|pushes|remove|removes|reply|replies|save|saves|send|sends|submit|submits|sync|syncs|tell|tells|update|updates|upload|uploads|upsert|upserts|write|writes";
const WRITES = new RegExp(`\\b(?:${VERBS})\\b|\\bemails? (?:each|every|all|the|them|it)\\b`, "i");
/** The same in the middle of a sentence: "after writing the owner to HubSpot". */
const DOING = new RegExp(`${WRITES.source}|\\b(?:adding|appending|assigning|calling|creating|deleting|inserting|logging|overwriting|publishing|pushing|removing|saving|setting|submitting|syncing|updating|uploading|upserting|writing|written)\\b`, "i");
/** Words for reaching somebody. They only move a step up. */
const SENDS = /\b(?:sends?|sending|sent|e-?mail(?:s|ed|ing)?|messag(?:es?|ed|ing)|notif(?:y|ies|ied|ying|ication|ications)|invit(?:es?|ed|ing)|texted|posted|posting|repl(?:y|ies)|enrol(?:l|s|ls|ling|ment)?|posts? (?:to|in|on|it|them|each|every|the|a)|dms?|sms|texts? (?:to|each|every|the|them)|calls? (?:each|every|them|the (?:buyer|lead|contact|person))|pings?|whatsapp|telegram|discord|twilio|mailchimp|sendgrid|rep task|webhook out)\b/i;
/** The same said as an order, for a step whose own name or condition may be about an email: "Work email?" sends nothing. */
const TELLS = /\b(?:sends?|sending|notif(?:y|ies)|invites?|enrol(?:l|s|ls)?|(?:posts?|e-?mails?|messages?|texts?|dms?|calls?|pings?|repl(?:y|ies)) (?:to|in|on|it|them|each|every|all|the|a|an|this|that|our|their))\b/i;
/** Somewhere outside Clay. */
const PLACES = new RegExp(`\\b(?:${CONNECTIONS.map((x) => x.replace(/-key-pair$/, "").replace(/-/g, "[ -]?")).join("|")}|crm|gmail|outlook|inbox|mailbox|e-?mails?|sms|text messages?|campaigns?|sequences?|sequencer|webhooks?|https?|google sheets?|spreadsheets?|sheets?|notion|airtable|teams)\\b`, "i");
const KEY = /[a-z0-9]+(?:-[a-z0-9]+)+/g;

/** A step's text without the paths it reads and gives, which say nothing a person decides on. */
function sayOf(text: string): string {
  const spans: string[] = [];
  const held = oneLine(text).replace(/`[^`]*`/g, (x) => `\u0001${spans.push(x) - 1}\u0001`);
  const bare = held.replace(/[;,.]?\s*\b(?:optional )?(?:inputs?|outputs?|optional|no inputs)\s*:[^;.]*(?=[;.]|$)[;.]?/gi, ".").replace(/;\s*no inputs\b/gi, "");
  return bare.replace(/\u0001(\d+)\u0001/g, (_, i) => spans[Number(i)]!).replace(/(?:\s*\.){2,}/g, ".").replace(/\s+([.,;])/g, "$1").trim();
}

/** The action a tool step uses, where the plan has to put it: `(clay_action pkg / key)`, `key (App):` or `pkg/key`. */
function actionOf(text: string): string | null {
  const line = oneLine(text);
  return /^[*_]*tool\s*\([^)]*\/\s*`?([a-z0-9]+(?:-[a-z0-9]+)+)/i.exec(line)?.[1] ?? /^[*_]*tool\s*(?:\([^)]*\))?\s*:?\s*`?([a-z0-9]+(?:-[a-z0-9]+)+)`?\s*(?:\(|:)/i.exec(line)?.[1] ?? /`[^`\s/]+\/([a-z0-9]+(?:-[a-z0-9]+)+)`/.exec(line)?.[1] ?? null;
}
/** Every action of Clay's list that a step names anywhere. */
const actionsIn = (text: string, twin: boolean): string[] => [...new Set([...oneLine(text).matchAll(KEY)].map((m) => m[0]))].filter((x) => packagesWith(x, twin).length);

const TYPE = /^[*_\s]*(?:tool|agent|claygent|workflow function|subworkflow|function call)[*_]*\s*(?:\([^)]*\))?\s*:?\s*/i;
/** The functions and saved agents a step calls: every id in it, and the name that stands first after its type. */
function callsOf(text: string, functions: ReadonlyMap<string, string>): string[] {
  const ids = [...text.matchAll(/(?<![A-Za-z0-9_])(?:t|wf|c)_[A-Za-z0-9][A-Za-z0-9_-]*/g)].map((m) => m[0]);
  const rest = oneLine(text).replace(TYPE, "").replace(/^[`"*_\s]+/, "").toLowerCase();
  const byName = [...functions].filter(([, name]) => rest.startsWith(name.toLowerCase()) && !/^[\w-]/.test(rest.slice(name.length))).map(([id]) => id);
  return [...new Set([...ids, ...byName])];
}

/** `Tool (clay_action) add-lead-to-campaign (Smartlead): add every buyer` as `Smartlead: add every buyer (add-lead-to-campaign)`. */
function named(says: string, action: string | null): string {
  const rest = says.replace(/^[*_]*(?:tool|agent|claygent|code|message|workflow function|subworkflow|function call)[*_]*\s*(?:\([^)]*\))?\s*:?\s*/i, "").replace(/\s*\[(?:to )?verif[^\]]*\]/gi, "");
  if (!action) return rest || says;
  const key = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const app = new RegExp(`^\`?${key}\`?\\s*\\(([^)]*)\\)\\s*:?\\s*`, "i").exec(rest);
  const left = app ? `${app[1]}: ${rest.slice(app[0].length)}` : rest.replace(new RegExp(`^\`?${key}\`?\\s*:?\\s*`, "i"), "");
  return `${left.replace(/[.\s]+$/, "")}${left.includes(action) ? "" : ` (${action})`}`;
}

const CASED: Record<string, string> = { hubspot: "HubSpot", customerio: "Customer.io", heyreach: "HeyReach", bigquery: "BigQuery", zoominfo: "ZoomInfo" };
/** Which app it is, when the step names it anywhere but in the words shown: `pkg_salesforce / create-task` reads as Salesforce. */
function withApp(says: string, whole: string): string {
  const text = says.replace(/`/g, "");
  const app = CONNECTIONS.map((x) => x.replace(/-key-pair$/, "")).find((x) => new RegExp(`(?<![a-z])${x.replace(/-/g, "[ -]?")}(?![a-z])`, "i").test(whole.replace(/_/g, " ")));
  return !app || new RegExp(app.replace(/-/g, "[ -]?"), "i").test(text) ? text : `${CASED[app] ?? app.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase())}: ${text}`;
}

const STOP = new Set(["the", "and", "for", "each", "every", "all", "with", "from", "into", "this", "that", "their", "add", "tell", "send", "new"]);
const tokens = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((x) => x.length > 2 && !STOP.has(x)).map((x) => x.replace(/s$/, "")));

/** Types of step that can't send by themselves, as Clay runs them. What stands inside a loop or a map can. */
const INERT: ReadonlySet<string | null> = new Set(["trigger", "code", "conditional", "merge", "delay"]);
/** A step that only routes, waits, joins or holds others, by the type it starts with. */
const HOLDS = /^\W*(conditional|delay|merge|map|reduce|collect|fork|join|repeat|loop)\b[*_`]*(?:\s+node\b)?\s*(?:\((?:rules|agentic|code)\))?\s*:?\s*/i;
/** The paths a step reads and gives, and nothing but paths. */
const PATHS = /\b(?:optional )?(?:inputs?|outputs?)\s*:\s*(?:(?:`[^`]*`|\((?:`[^`]*`|[\s,|]|or\b)*\)|[\s,]|and\b)+)(?=[.;]|$)|\bno inputs\b/gi;
const fold = (x: string) => x.replace(/≥/g, ">=").replace(/≤/g, "<=").replace(/^\W*write to\s+/i, "").toLowerCase().replace(/[^a-z0-9<>=?]+/g, "");
const GOES_ON = /^(?:continue|end|end of run|stop|skip)$/i;
/** Where one branch or one thing a step says ends, and the next begins. */
const CLAUSES = /[;.](?=\s|$)|,\s*(?=[^,→]*→)/;
const STEPS = /^(?:over\s+)?steps?\s+\d+(?:\s*(?:,|and|to|through|-|–)\s*\d+)*$/i;

/** Whether the words of a step that routes, waits or holds others say that it reaches somebody: in where a branch goes, or as an order. */
function tellsOf(text: string, rows: readonly PlanGraphNode[]): boolean {
  const line = oneLine(text).replace(PATHS, "").replace(/\$\.[\w.]+/g, "");
  const goes = [...line.matchAll(/(?:→|->|\bthen\b)\s*([^→;.]*)/g)].map((m) => m[1]!).filter((x) => !rows.some((n) => fold(n.name) === fold(x)));
  const when = line.replace(HOLDS, "").split(CLAUSES).map((x) => x.split(/→|->/)[0]!.trim()).filter((x) => !rows.some((n) => fold(n.name) === fold(x)));
  return TELLS.test(line) || when.some((x) => DOING.test(x) && PLACES.test(x)) || (/→|->/.test(line) ? goes : [line]).some((x) => (HOLDS.exec(text)?.[1]?.toLowerCase() === "conditional" && !goes.length ? TELLS : SENDS).test(x) || PLACES.test(x));
}

/** The numbers `steps 3 to 5 and 7` names. */
function numbersIn(text: string): string[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(\d+)(?:\s*(?:to|through|-|–)\s*(\d+))?/g)) for (let n = Number(m[1]); n <= Math.min(Number(m[2] ?? m[1]), Number(m[1]) + 200); n++) out.push(n);
  return out.map(String);
}

/**
 * What a step that only routes, waits or holds others says of itself, when all of it is declared: its own name in the
 * graph's table under that type, paths, a time to wait, and where each branch goes, which has to be a step of the plan.
 * Null when anything else stands in it. `holds`: the steps it runs, by number.
 */
function accounted(text: string, rows: readonly PlanGraphNode[]): { holds: string[] } | null {
  const line = oneLine(text);
  const type = HOLDS.exec(line)?.[1]?.toLowerCase();
  if (!type) return null;
  const named = (x: string, only?: string) => rows.some((n) => fold(n.name) === fold(x) && (!only || rowKind(n.type) === only));
  const rest = line.replace(HOLDS, "").replace(PATHS, "");
  const holds: string[] = [];
  for (const clause of rest.split(CLAUSES).map((x) => x.trim()).filter((x) => /[a-z0-9]/i.test(x))) {
    const [from, ...to] = clause.split(/→|->/).map((x) => x.trim());
    if (to.length) {
      if (type !== "conditional" || !from || DOING.test(from) || !to.every((x) => GOES_ON.test(x) || named(x))) return null;
    } else if (STEPS.test(clause)) holds.push(...numbersIn(clause));
    else if (!(type === "delay" && /^\d+\s*(?:minutes?|hours?|days?|weeks?)$/i.test(clause)) && !named(clause, type === "loop" ? "repeat" : type)) return null;
  }
  // A conditional, a delay and a merge hold nothing. The others are only what they run, so they have to say what that is.
  return ["conditional", "delay", "merge"].includes(type) || holds.length ? { holds } : null;
}

type Judged = { at: "outside" | "reps" | "audiences" | "inside" } | { at: "unknown"; why: string; loud?: boolean };

export function planSends(input: PlanSendsInput): PlanSends {
  const { plan, todos = [], switches = [], functions = new Map(), harmless = [], twin = false } = input;
  const out: PlanSends = { outside: [], reps: [], audiences: [], unknown: [], inside: [], disagree: [], nothing: false };
  const items = primitiveNodes(plan);
  const rows = parsePlanNodeTable(plan)?.nodes ?? [];
  const judged = new Map<string, { step: PlanStep; as: Judged }>();
  /** Steps that hold others wait for what those are. */
  const holders: { n: string; holds: string[] }[] = [];
  let acting = 0;
  for (const item of items) {
    const kind = nodeKind(item.text);
    const called = /^\W*tool\s*\(clay_function/i.test(item.text) ? "function_call" : kind;
    const said = sayOf(item.text);
    const action = called === "tool" ? actionOf(item.text) : null;
    const step: PlanStep = { n: item.n, says: withApp(kind === "agent" ? said : named(said, action), item.text), whole: oneLine(item.text) };
    const writes = step.says.split(/(?<=[.;])\s/).some((x) => WRITES.test(x));
    // All of the step is read for it, its inputs and outputs too.
    const speaks = SENDS.test(step.whole) || (WRITES.test(step.whole) && PLACES.test(step.whole));
    const does: Finding[] | null = action ? namedAction(action, twin) : null;
    const sending = [...new Set([...(action ? [action] : []), ...actionsIn(item.text, twin)])].filter((x) => namedAction(x, twin)?.some((y) => leavesClay(y)));
    const calls = callsOf(item.text, functions);
    const switched = switches.some((w) => calls.some((id) => w.function.includes(id)) || (called === "function_call" && w.name && item.text.includes(w.name)));
    const known = calls.length > 0 && calls.every((id) => harmless.includes(id));
    const judge = (): Judged => {
      if (kind === "code") {
        // Planned as a step that can't send, with words or an action that say it does.
        if (sending.length) {
          step.says = `${step.says.replace(/[.\s]+$/, "")}. The plan calls this step code, and it names ${sending.join(", ")}, which sends or writes outside Clay`;
          return { at: "outside" };
        }
        const starts = new RegExp(`^(?:${VERBS}|e-?mails?|enrol\\w*) +\\w`, "i");
        if (step.says.replace(/\$\.[\w.]+/g, "").split(/[.;,]\s*|\b(?:and|then)\s+/).some((x) => starts.test(x.trim()) && (PLACES.test(x) || SENDS.test(x)))) out.disagree.push(`Step ${item.n} is planned as code, which can't send, but its words say it does: ${step.says}`);
        return { at: "inside" };
      }
      if (kind === "message") return { at: "outside" };
      if (switched) {
        step.says = `${step.says.replace(/[.\s]+$/, "")}. Its write switch turns on at go-live`;
        return { at: "outside" };
      }
      if (sending.length) {
        if (does?.some((x) => leavesClay(x)) && does.some(isKnown) && !writes) out.disagree.push(`Step ${item.n} uses ${action}, which sends or writes outside Clay, but the plan's words don't say so: ${step.says}`);
        return { at: "outside" };
      }
      if (kind === "rep_task") return { at: "reps" };
      if (kind === "agent") {
        if (known && !speaks && !actionsIn(item.text, twin).length) return { at: "inside" };
        return { at: "unknown", why: "is an agent, and the plan doesn't say what its tools may change", loud: speaks || PLACES.test(step.whole) || /\b(?:tools?|actions?|mcp|connect\w*)\b/i.test(step.whole) };
      }
      if (called === "function_call") {
        if (!known) return { at: "unknown", why: "calls a function, and Greenware can't see all it does" };
        return speaks ? { at: "unknown", why: "says that it sends, and the function it calls is one a person said only reads" } : { at: "inside" };
      }
      if (called === "tool") {
        if (!does) return { at: "unknown", why: action ? "names an action Greenware doesn't know" : "names no Clay action" };
        if (does.length) return speaks ? { at: "unknown", why: "writes to Audiences, and its words say that it sends too" } : { at: "audiences" };
        if (writes || speaks) out.disagree.push(`Step ${item.n} says it writes, but ${action} only reads: ${step.says}`);
        return { at: "inside" };
      }
      if (kind === "audiences") return speaks ? { at: "unknown", why: "writes to Audiences, and its words say that it sends too" } : { at: "audiences" };
      if (kind === "trigger") return speaks && step.says.split(/[.;,]\s*|→|\b(?:and|then)\s+/).slice(1).some((x) => SENDS.test(x) || (WRITES.test(x) && PLACES.test(x))) ? { at: "unknown", why: "starts the play, and its words say that it sends too" } : { at: "inside" };
      const all = accounted(item.text, rows);
      const holds = HOLDS.exec(item.text)?.[1]?.toLowerCase();
      const tells = holds ? tellsOf(item.text, rows) : speaks || PLACES.test(step.whole);
      if (!all || tells || calls.length) return { at: "unknown", why: holds ? `is a ${holds} step, and the plan doesn't declare everything in it` : "starts with no type of step that Greenware knows", loud: tells };
      if (all.holds.length) holders.push({ n: item.n, holds: all.holds });
      return { at: "inside" };
    };
    const as = judge();
    if (!INERT.has(kind)) acting += kind === "other" && /^\W*merge\b/i.test(item.text) ? 0 : 1;
    judged.set(item.n, { step, as });
  }
  // One that runs other steps is declared only when each of them is; one that runs itself, or a step that isn't there, never is.
  for (let changed = true; changed; ) {
    changed = false;
    for (const h of holders) {
      const me = judged.get(h.n)!;
      if (me.as.at !== "inside" || h.holds.every((n) => n !== h.n && ["inside", "audiences"].includes(judged.get(n)?.as.at ?? ""))) continue;
      me.as = { at: "unknown", why: `runs ${h.holds.length === 1 ? "step" : "steps"} ${h.holds.join(", ")}, and not all of that is declared to stay inside Clay` };
      changed = true;
    }
  }
  for (const { step, as } of judged.values()) {
    if (as.at === "unknown") out.unknown.push({ ...step, why: as.why, loud: as.loud ?? (SENDS.test(step.whole) || PLACES.test(step.whole)) });
    else out[as.at].push(step);
  }
  // What names somebody or somewhere it may reach comes first; the others are listed all the same.
  out.unknown.sort((a, b) => Number(b.loud) - Number(a.loud));
  // A row of the graph that can act needs a step that says what it does. A step that can't act says nothing about it.
  const inert = (x: { text: string }) => INERT.has(nodeKind(x.text));
  const covers = (name: string, by: readonly { text: string }[]) => by.some((x) => { const of = tokens(x.text); return [...tokens(name)].some((t) => of.has(t)); });
  const act = rows.filter((x) => x.type && !INERT.has(rowKind(x.type)));
  // As many steps of a loop's own type as the graph has rows of it: each row has its step, whatever it is called there.
  const typed = (kind: string | null) => !!kind && items.filter((y) => HOLDS.exec(y.text)?.[1]?.toLowerCase().replace("loop", "repeat") === kind).length >= rows.filter((y) => rowKind(y.type) === kind).length;
  const bare = [...act.filter((x) => !covers(x.name, items.filter((y) => !inert(y))) && !typed(rowKind(x.type))), ...rows.filter((x) => !x.type && !covers(x.name, items))];
  for (const x of bare) out.disagree.push(`The graph has a step "${oneLine(x.name)}", and no step of the plan says what it sends or writes`);
  // More rows that can act than steps that say what they do: which one is left out can't be told by its name.
  if (!bare.length && act.length > acting) out.disagree.push(`The graph has ${act.length} steps that can act, and the plan says what ${acting} of them do${acting === 1 ? "es" : ""}`);
  const everything = items.map((x) => x.text).join("\n").toLowerCase();
  const apps = new Map<string, string[]>();
  for (const x of todos) {
    const app = x.connection ?? CONNECTIONS.find((c) => new RegExp(`\\b${c.replace(/-key-pair$/, "").replace(/-/g, "[ -]?")}\\b`, "i").test(`${x.key.replace(/[._]/g, " ")} ${x.what}`));
    const name = app?.replace(/-key-pair$/, "").replace(/-/g, " ");
    if (name && !everything.includes(name) && !everything.includes(app!)) apps.set(name, [...(apps.get(name) ?? []), x.key]);
  }
  for (const [name, keys] of apps) out.disagree.push(`You are asked to set up ${name} (${keys.map(oneLine).join(", ")}), and no step of the plan says what it does there`);
  out.nothing = !out.outside.length && !out.reps.length && !out.unknown.length && !out.disagree.length && items.length > 0;
  return out;
}

/** A name that asks for a person's word, or keeps somebody out. It only makes a step count for more. */
export const GUARDS = /\b(?:approv\w*|consent\w*|yes|sign[- ]?offs?|waits?|human|person|confirm\w*|opt(?:ed)?[- ]?outs?|unsubscrib\w*|suppress\w*|exclud\w*|do[- ]not)\b/i;

/**
 * Which steps of the approved graph send, write outside Clay or wait for a person, or can't be shown not to: when Build
 * leaves one out, that is a line of its own. By the type the graph gives it and what planSends found of its step.
 */
export function plannedToAct(plan: string, sends: PlanSends): string[] {
  const settled = (name: string) => sends.inside.some((x) => !INERT.has(nodeKind(x.whole)) && fold(x.whole).includes(fold(name)));
  return (parsePlanNodeTable(plan)?.nodes ?? []).filter((x) => {
    if (GUARDS.test(x.name)) return true;
    const kind = rowKind(x.type);
    // A time to wait is what keeps the next step from running at once.
    if (kind !== null && kind !== "delay" && INERT.has(kind)) return false;
    return !/^\W*(?:write to )?audiences\b/i.test(x.name) && !settled(x.name);
  }).map((x) => x.name);
}
