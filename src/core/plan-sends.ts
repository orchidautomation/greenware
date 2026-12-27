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
 * action does, here as in a draft. Where the two disagree, that is said, and `nothing` is true only when both say so.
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
  /** Steps nobody can judge yet: no action named, a function or an agent Greenware can't see into. `why` ends the sentence. */
  unknown: (PlanStep & { why: string })[];
  /** Where the plan's words and what it names disagree. */
  disagree: string[];
  /** Both the words and the steps say that nothing leaves Clay. */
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
  /** Functions and agents nobody has said only read. */
  undeclared?: readonly string[];
  twin?: boolean;
}

/** Verbs that send or write, as a plan's sentence uses them. */
const VERBS = "add|adds|append|appends|assign|assigns|create|creates|delete|deletes|enrol|enrols|enroll|enrolls|insert|inserts|invite|invites|log|logs|message|messages|notify|notifies|overwrite|overwrites|post|posts|publish|publishes|push|pushes|remove|removes|reply|replies|save|saves|send|sends|submit|submits|sync|syncs|tell|tells|update|updates|upload|uploads|upsert|upserts|write|writes";
const WRITES = new RegExp(`\\b(?:${VERBS})\\b|\\bemails? (?:each|every|all|the|them|it)\\b`, "i");
/** Somewhere outside Clay. */
const PLACES = new RegExp(`\\b(?:${CONNECTIONS.map((x) => x.replace(/-key-pair$/, "").replace(/-/g, "[ -]?")).join("|")}|crm|gmail|outlook|inbox|mailbox|e-?mails?|sms|text messages?|campaigns?|sequences?|sequencer|webhooks?|https?|google sheets?|spreadsheets?|sheets?|notion|airtable|teams)\\b`, "i");
/** `writes … tests write run outputs only`, `sends nothing`: a sentence about not sending. */
const DENIES = /\b(?:no|not|never|nothing|without|only return|doesn['’]?t|does nothing)\b/i;
const KEY = /[a-z0-9]+(?:-[a-z0-9]+)+/g;

/** A step's text without the paths it reads and gives, which say nothing a person decides on. */
function sayOf(text: string): string {
  const spans: string[] = [];
  const held = oneLine(text).replace(/`[^`]*`/g, (x) => `\u0001${spans.push(x) - 1}\u0001`);
  const bare = held.replace(/[;,.]?\s*\b(?:optional )?(?:inputs?|outputs?|optional|no inputs)\s*:[^;.]*(?=[;.]|$)[;.]?/gi, ".").replace(/;\s*no inputs\b/gi, "");
  return bare.replace(/\u0001(\d+)\u0001/g, (_, i) => spans[Number(i)]!).replace(/(?:\s*\.){2,}/g, ".").replace(/\s+([.,;])/g, "$1").trim();
}

/** The action a tool step names: a key Clay's list has, or one that stands where the plan has to put it. */
function actionOf(text: string, twin: boolean): string | null {
  const line = oneLine(text);
  const known = [...line.matchAll(KEY)].map((m) => m[0]).find((x) => packagesWith(x, twin).length);
  if (known) return known;
  return /^[*_]*tool\s*\([^)]*\/\s*`?([a-z0-9]+(?:-[a-z0-9]+)+)/i.exec(line)?.[1] ?? /^[*_]*tool\s*(?:\([^)]*\))?\s*:?\s*`?([a-z0-9]+(?:-[a-z0-9]+)+)`?\s*(?:\(|:)/i.exec(line)?.[1] ?? /`[^`\s/]+\/([a-z0-9]+(?:-[a-z0-9]+)+)`/.exec(line)?.[1] ?? null;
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

export function planSends(input: PlanSendsInput): PlanSends {
  const { plan, todos = [], switches = [], functions = new Map(), undeclared, twin = false } = input;
  const out: PlanSends = { outside: [], reps: [], audiences: [], unknown: [], disagree: [], nothing: false };
  const items = primitiveNodes(plan);
  for (const item of items) {
    const kind = nodeKind(item.text);
    const said = sayOf(item.text);
    const action = kind === "tool" && !/^\W*tool\s*\(clay_function/i.test(item.text) ? actionOf(item.text, twin) : null;
    const step: PlanStep = { n: item.n, says: withApp(named(said, action), item.text), whole: oneLine(item.text) };
    // The first sentence says what it does; later ones often say what it doesn't.
    const words = step.says.split(/(?<=[.;])\s/).some((x) => WRITES.test(x) && !DENIES.test(x));
    if (kind === "message") out.outside.push(step);
    else if (kind === "rep_task") out.reps.push(step);
    else if (kind === "audiences") out.audiences.push(step);
    else if (kind === "function_call" || (kind === "tool" && /^\W*tool\s*\(clay_function/i.test(item.text))) {
      const id = /\b(?:t|wf)_[A-Za-z0-9_-]+/.exec(item.text)?.[0] ?? [...functions].find(([, name]) => item.text.toLowerCase().includes(name.toLowerCase()))?.[0];
      const writes = switches.filter((w) => (id && w.function.includes(id)) || (w.name && item.text.includes(w.name)));
      if (writes.length) out.outside.push({ ...step, says: `${step.says.replace(/[.\s]+$/, "")}. Its write switch turns on at go-live` });
      else if (words && PLACES.test(step.says)) out.outside.push(step);
      else if (!undeclared || !id || undeclared.includes(id)) out.unknown.push({ ...step, why: "calls a function, and Greenware can't see all it does" });
    } else if (kind === "agent") out.unknown.push({ ...step, why: "is an agent, and the plan doesn't say what its tools may change" });
    else if (kind === "tool") {
      const does: Finding[] | null = action ? namedAction(action, twin) : null;
      if (does?.some((x) => leavesClay(x))) {
        out.outside.push(step);
        if (does.some(isKnown) && !words) out.disagree.push(`Step ${item.n} uses ${action}, which sends or writes outside Clay, but the plan's words don't say so: ${step.says}`);
      } else if (does?.length) out.audiences.push(step);
      else if (words) {
        out.outside.push(step);
        if (does) out.disagree.push(`Step ${item.n} says it writes, but ${action} only reads: ${step.says}`);
      } else if (!does) out.unknown.push({ ...step, why: "names no Clay action that Greenware knows" });
    } else if (kind !== "trigger" && words && PLACES.test(step.says) && !/^\W*(?:use|code|conditional|merge|delay)\b/i.test(item.text)) out.outside.push(step);
    // A step planned as one that can't send, with words that say it does.
    else if (kind === "code" && new RegExp(`^(?:${VERBS})\\b`, "i").test(step.says) && PLACES.test(step.says) && !DENIES.test(step.says)) out.disagree.push(`Step ${item.n} is planned as code, which can't send, but its words say it does: ${step.says}`);
  }
  const told = [...out.outside, ...out.reps, ...out.audiences, ...out.unknown];
  const covers = (name: string) => told.some((x) => { const of = tokens(x.whole); return [...tokens(name)].some((t) => of.has(t)); });
  for (const node of parsePlanNodeTable(plan)?.nodes ?? []) {
    if (!node.type || !/^(?:tool|message|agent|subworkflow)/i.test(node.type) || !WRITES.test(node.name) || covers(node.name)) continue;
    out.disagree.push(`The graph has a step "${oneLine(node.name)}", and no step of the plan says what it sends or writes`);
  }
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
