import { packagesWith } from "../clay/action-reach.ts";
import { nodeKind } from "./contract-plan.ts";
import { type Finding, isKnown, leavesClay, namedAction } from "./draft-reach.ts";
import type { DoorSwitch } from "./golive.ts";
import { CONNECTIONS } from "./open-settings.ts";
import { parsePlanNodeTable } from "./plan-graph.ts";
import { oneLine } from "./reasons.ts";
import { primitiveNodes } from "./standard-constraints.ts";

/**
 * What a plan does outside Clay once it is live, before any draft exists (ORCHID-784). Two sources: the plan's own words,
 * in its numbered steps, and what those steps, the graph's node table and the to-dos name. draft-reach.ts judges what an
 * action does, here as in a draft. Where the two disagree, that is said.
 *
 * A step is harmless only by what is declared: its type, the action that stands where the plan has to name it, or a
 * person's word about the function it calls. Its sentence may add to what is shown and never takes anything away, and
 * a step nothing is declared about may send. `nothing` is true only when no such step is left.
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
  /** Steps that may send or write: nothing declared says they don't. `why` ends the sentence. */
  unknown: (PlanStep & { why: string })[];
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

/** Types of a graph's rows that can send or write. */
const ACTING = /^(?:tool|message|agent|claygent|subworkflow|rep task|waterfall|workflow function)\b/i;
/** Steps that only move data, by the type they start with. */
const INSIDE = /^\W*(?:merge|map|reduce|collect|fork|join|repeat|loop)\b/i;

export function planSends(input: PlanSendsInput): PlanSends {
  const { plan, todos = [], switches = [], functions = new Map(), harmless = [], twin = false } = input;
  const out: PlanSends = { outside: [], reps: [], audiences: [], unknown: [], disagree: [], nothing: false };
  const items = primitiveNodes(plan);
  let acting = 0;
  for (const item of items) {
    const kind = nodeKind(item.text);
    const called = /^\W*tool\s*\(clay_function/i.test(item.text) ? "function_call" : kind;
    if (["trigger", "conditional", "delay"].includes(kind)) continue;
    const said = sayOf(item.text);
    const action = called === "tool" ? actionOf(item.text) : null;
    const step: PlanStep = { n: item.n, says: withApp(kind === "agent" ? said : named(said, action), item.text), whole: oneLine(item.text) };
    const words = step.says.split(/(?<=[.;])\s/).some((x) => WRITES.test(x));
    if (kind === "code") {
      // Planned as a step that can't send, with words that say it does.
      if (new RegExp(`^(?:${VERBS})\\b`, "i").test(step.says) && PLACES.test(step.says)) out.disagree.push(`Step ${item.n} is planned as code, which can't send, but its words say it does: ${step.says}`);
      continue;
    }
    if (kind === "other" && INSIDE.test(item.text)) continue;
    acting++;
    if (kind === "message") out.outside.push(step);
    else if (kind === "rep_task") out.reps.push(step);
    else if (kind === "audiences") out.audiences.push(step);
    else if (called === "function_call") {
      const calls = callsOf(item.text, functions);
      const writes = switches.filter((w) => calls.some((id) => w.function.includes(id)) || (w.name && item.text.includes(w.name)));
      if (writes.length) out.outside.push({ ...step, says: `${step.says.replace(/[.\s]+$/, "")}. Its write switch turns on at go-live` });
      else if (!calls.length || calls.some((id) => !harmless.includes(id))) out.unknown.push({ ...step, why: "calls a function, and Greenware can't see all it does" });
    } else if (called === "tool") {
      const does: Finding[] | null = action ? namedAction(action, twin) : null;
      const others = actionsIn(item.text, twin).filter((x) => x !== action).flatMap((x) => namedAction(x, twin) ?? []);
      if (does?.some((x) => leavesClay(x))) {
        out.outside.push(step);
        if (does.some(isKnown) && !words) out.disagree.push(`Step ${item.n} uses ${action}, which sends or writes outside Clay, but the plan's words don't say so: ${step.says}`);
      } else if (others.some((x) => leavesClay(x))) out.outside.push(step);
      else if (!does) out.unknown.push({ ...step, why: action ? "names an action Greenware doesn't know" : "names no Clay action" });
      else if (does.length) out.audiences.push(step);
      else if (words) out.disagree.push(`Step ${item.n} says it writes, but ${action} only reads: ${step.says}`);
    } else if (kind === "agent") {
      const calls = callsOf(item.text, functions).filter((id) => id.startsWith("c_"));
      if (!calls.length || calls.some((id) => !harmless.includes(id)) || actionsIn(item.text, twin).length) out.unknown.push({ ...step, why: "is an agent, and the plan doesn't say what its tools may change" });
    } else out.unknown.push({ ...step, why: "is of a type Greenware doesn't know" });
  }
  // What says that it writes comes first; the others are listed all the same.
  const loud = (x: PlanStep) => Number(WRITES.test(x.says));
  out.unknown.sort((a, b) => loud(b) - loud(a));
  const told = [...out.outside, ...out.reps, ...out.audiences, ...out.unknown];
  const rows = (parsePlanNodeTable(plan)?.nodes ?? []).filter((x) => x.type && ACTING.test(x.type));
  const covers = (name: string) => [...told.map((x) => x.whole), ...items.map((x) => x.text)].some((x) => { const of = tokens(x); return [...tokens(name)].some((t) => of.has(t)); });
  const bare = rows.filter((x) => !covers(x.name));
  for (const x of bare) out.disagree.push(`The graph has a step "${oneLine(x.name)}", and no step of the plan says what it sends or writes`);
  // More rows that can act than steps that say what they do: which one is left out can't be told by its name.
  if (!bare.length && rows.length > acting) out.disagree.push(`The graph has ${rows.length} steps that can act, and the plan says what ${acting} of them do${acting === 1 ? "es" : ""}`);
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
