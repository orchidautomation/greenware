import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { actionReach, isUseAi } from "../clay/action-reach.ts";
import type { ClayCallResult } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { canonical } from "./integrity.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { playDir, type PlayRef, refString } from "./play.ts";
import { hideClay, holdsMarker } from "./private-data.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { loadSetup } from "./setup.ts";

/**
 * Go-live edits: what must change between the tested draft and the published workflow (a run mode set to
 * live, a schedule's end date). Plan writes them in golive.md, Gate A approves them, the tested draft
 * never holds them, Gate B shows exactly what will go live, and Publish (the engine, after Gate B) applies them,
 * reads each one back and checks that nothing else changed before it publishes.
 *
 * Every golive.md line with an arrow is one edit, in one of two shapes (values are JSON):
 *   - node "<node name>" <path>: <from> → <to>
 *   - trigger <triggerType> [<"plan trigger name">] <path>: <from> → <to>
 * A node path is read inside the node as `workflows graph get --mode full` returns it; a trigger path inside
 * `workflows triggers get`. The name is the plan's trigger `name` (prereqs.json), and it is required when the plan
 * declares more than one trigger of that type (ORCHID-431); Build records the name → draft id in build.json.
 * Other lines are prose and are ignored.
 */

export const GOLIVE_FILE = "golive.md";

export type GoLiveTarget = { kind: "node"; name: string } | { kind: "trigger"; triggerType: string; name?: string };

export interface GoLiveEdit {
  /** 1-based line in golive.md. */
  line: number;
  target: GoLiveTarget;
  path: string[];
  from: unknown;
  to: unknown;
}

export interface GoLivePlan {
  edits: GoLiveEdit[];
  errors: string[];
}

/** Top-level keys an edit may not touch: identity, wiring and status are never a go-live change. */
const FORBIDDEN: Record<GoLiveTarget["kind"], string[]> = {
  node: ["id", "nodeId", "nodeType", "incomingEdges"],
  trigger: ["id", "workflowNodeId", "triggerType", "status", "webhookUrl", "outputSchema"],
};

const ARROW = /→|->/;
const NODE_LINE = /^\s*(?:[-*]\s+)?node\s+"([^"]+)"\s+(\S+?)\s*:\s*(.*)$/;
const TRIGGER_LINE = /^\s*(?:[-*]\s+)?trigger\s+([a-z][a-z0-9_]*)\s+(?:"([^"]+)"\s+)?(\S+?)\s*:\s*(.*)$/;

/** Split "<from> → <to>" at the first arrow outside a JSON string. */
function splitArrow(text: string): [string, string] | null {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (text.startsWith("→", i)) return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
    else if (text.startsWith("->", i)) return [text.slice(0, i).trim(), text.slice(i + 2).trim()];
  }
  return null;
}

function json(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const describeTarget = (t: GoLiveTarget) => (t.kind === "node" ? `node "${t.name}"` : `trigger ${t.triggerType}${t.name ? ` "${t.name}"` : ""}`);
export const editLabel = (e: GoLiveEdit) => `${describeTarget(e.target)} ${e.path.join(".")}`;
export const show = (v: unknown) => (v === undefined ? "(unset)" : JSON.stringify(v));
export const editLine = (e: GoLiveEdit) => `${editLabel(e)}: ${show(e.from)} → ${show(e.to)}`;

/** Read golive.md's edits. Every line with an arrow must be a well-formed edit, so no edit is silently dropped. */
export function parseGoLive(text: string): GoLivePlan {
  const edits: GoLiveEdit[] = [];
  const errors: string[] = [];
  // The planner can't take a file away once it is there, so it says none in so many words. Anything else it can't read is an error.
  if (/^\s*(?:#+ go-?live(?: edits| changes)?[ \t]*\r?\n\s*)?none\.?\s*$/i.test(text)) return { edits, errors };
  const lines = text.split("\n");
  const shape = 'write each edit as `- node "<node name>" <path>: <JSON from> → <JSON to>` or `- trigger <triggerType> ["<plan trigger name>"] <path>: <JSON from> → <JSON to>`, naming the trigger when the plan declares more than one of its type';
  lines.forEach((raw, i) => {
    if (!ARROW.test(raw)) return;
    const at = `golive.md line ${i + 1}`;
    if (holdsMarker(raw)) return void errors.push(`${at} holds a placeholder Greenware put where Clay has a credential, and going live would write it over the working value; edit a setting that holds no credential, or leave this one for a person to change in Clay`);
    const node = NODE_LINE.exec(raw);
    const trigger = node ? null : TRIGGER_LINE.exec(raw);
    const m = node ?? trigger;
    if (!m) return void errors.push(`${at} has an arrow but is not an edit (${JSON.stringify(raw.trim().slice(0, 120))}); ${shape}. Every line with an arrow is read as an edit`);
    const target: GoLiveTarget = node
      ? { kind: "node", name: m[1]! }
      : { kind: "trigger", triggerType: m[1]!, ...(trigger?.[2] ? { name: trigger[2] } : {}) };
    const rawPath = node ? m[2]! : trigger![3]!;
    const rawValue = node ? m[3]! : trigger![4]!;
    const path = rawPath.split(".");
    if (path.some((p) => !p)) return void errors.push(`${at}: path "${rawPath}" has an empty segment`);
    if (FORBIDDEN[target.kind].includes(path[0]!)) return void errors.push(`${at}: ${path[0]} is not a go-live change (a ${target.kind} edit may not touch ${FORBIDDEN[target.kind].join(", ")})`);
    const parts = splitArrow(rawValue);
    if (!parts) return void errors.push(`${at}: ${shape}`);
    const from = json(parts[0]);
    const to = json(parts[1]);
    if (!from.ok || !to.ok) return void errors.push(`${at}: from and to must be JSON values (strings in double quotes, e.g. "test" → "live"); got ${JSON.stringify(parts[0])} → ${JSON.stringify(parts[1])}`);
    if (isDeepStrictEqual(from.value, to.value)) return void errors.push(`${at}: from and to are the same value, so nothing changes`);
    edits.push({ line: i + 1, target, path, from: from.value, to: to.value });
  });
  for (let i = 0; i < edits.length; i++) {
    for (let j = i + 1; j < edits.length; j++) {
      const a = edits[i]!;
      const b = edits[j]!;
      if (describeTarget(a.target) !== describeTarget(b.target)) continue;
      const n = Math.min(a.path.length, b.path.length);
      if (a.path.slice(0, n).join(".") === b.path.slice(0, n).join(".")) errors.push(`golive.md lines ${a.line} and ${b.line} edit the same value (${editLabel(a)} and ${editLabel(b)}); write one edit`);
    }
  }
  if (!edits.length && !errors.length) errors.push(`golive.md names no edit; ${shape}, or write only the word none when nothing changes at go-live`);
  return { edits, errors };
}

/** The one run mode that goes live. Build's live-run check asks for exactly this, and so does the client's field map (fields.ts). */
export const LIVE_RUN = "live";

/** Every fixed value something set at go-live holds: `{type, value}`, a merge step's candidates, or the value itself. */
function literals(v: unknown): unknown[] {
  if (Array.isArray(v)) return v.flatMap(literals);
  if (!isRecord(v)) return [v];
  return "value" in v ? literals(v.value) : "candidates" in v ? literals(v.candidates) : [];
}

export const isRunMode = (key: string) => inputKey(key) === "runmode";
/** What an edit sets a run mode to, whether its path names the run mode or it replaces a value around it. */
function runModesSet(path: readonly string[], to: unknown): unknown[] {
  if (path.some(isRunMode)) return path.at(-1) === "type" ? [] : literals(to);
  if (Array.isArray(to)) return to.flatMap((v) => runModesSet([], v));
  return isRecord(to) ? Object.entries(to).flatMap(([k, v]) => runModesSet([k], v)) : [];
}

/** Every value an edit sets a run mode to; none when it sets no run mode. */
export const runModeSetBy = (e: GoLiveEdit): unknown[] => runModesSet(e.path, e.to);

/** A conditional on the run mode in plan.md's node list or table (never its prose). */
const RUN_MODE_GATE = /^\s*(?:\d+[.)]|[-*|])(?=.*\brun[\s_-]?mode\b).*\bconditional\b/i;
const runModeIs = (value: string) => new RegExp(`\\brun[\\s_-]?mode\\b[\`"\\s]*(?:equals?|==?|is)[\`"\\s]*${value}(?![\\w-])`, "i");
const [IS_LIVE, IS_PRODUCTION] = [runModeIs("live"), runModeIs("prod(?:uction)?")];
/** The run mode check in this line opens for "production" and not for "live". Another field may have a value of that name: a tier `production` that leads to somebody. */
const testsProduction = (line: string): boolean =>
  !IS_LIVE.test(line) && (IS_PRODUCTION.test(line) || (/`"?prod(?:uction)?"?`\s*(?:→|->)/i.test(line) && !/`"?live"?`|"live"/.test(line)));

/** Or for "live", also beside another mode. */
const testsLive = (line: string): boolean => IS_LIVE.test(line) || /`"?live"?`|"live"/.test(line);
const ONE_NAME = `Greenware uses "${LIVE_RUN}" as the one name for it, so use "${LIVE_RUN}" in both golive.md and the check`;

/**
 * A run mode that would never go live: golive.md sets it to one value and the live-run check asks for another, so every
 * step behind the check stays off for good, and nothing fails. There is one value, "live", in the edit and in the check.
 * The value belongs in a merge step. A step that calls something may take a `run_mode` of its own with other values, so an
 * edit anywhere else counts only when the plan has a live-run check that no edit opens. `built`: asked about steps the
 * draft keeps off, so its check doesn't ask for what golive.md says, whatever the plan wrote.
 */
export function runModeErrors(edits: readonly GoLiveEdit[], planText: string, built = false): string[] {
  const lines = planText.split("\n");
  const set = edits.filter((e) => e.target.kind === "node").map((edit) => ({ edit, to: runModesSet(edit.path, edit.to) })).filter((x) => x.to.length);
  const opened = set.some((x) => x.to.every((v) => v === LIVE_RUN));
  const gates = lines.filter((l) => RUN_MODE_GATE.test(l));
  const checked = gates.length > 0;
  // The two may well agree with each other: then no step would stay off, and the word itself is what's wrong.
  const bothSay = !built && gates.some(testsProduction) && !gates.some((l) => !testsProduction(l) && testsLive(l));
  return [
    ...set.filter(({ edit, to }) => to.some((v) => v !== LIVE_RUN) && (edit.path[0] === "mergeInputMappingConfig" || (checked && !opened))).map(({ edit, to }) =>
      `golive.md line ${edit.line} sets the run mode to ${show(to.find((v) => v !== LIVE_RUN))} at go-live${bothSay ? `. ${ONE_NAME}` : `, but the live-run check asks for "${LIVE_RUN}", so the steps behind it would never run. Set it to "${LIVE_RUN}", and have the check test run_mode Equal "${LIVE_RUN}"`}`),
    ...lines.flatMap((l, i) => (RUN_MODE_GATE.test(l) && testsProduction(l) ? [`plan.md line ${i + 1} has the live-run check test the run mode for "production". ${opened ? `Test for "${LIVE_RUN}", the value golive.md sets` : ONE_NAME}`] : [])),
  ];
}

/** golive.md in a play folder, or null when the plan declared none. */
export function loadGoLive(dir: string): GoLivePlan | null {
  const p = join(dir, GOLIVE_FILE);
  return existsSync(p) ? parseGoLive(readFileSync(p, "utf8")) : null;
}

/** golive.md's edits for a play the engine is about to act on; a file that can't be read is the error. */
export function goLiveEdits(f: Factory, ref: PlayRef): GoLiveEdit[] | string {
  const plan = loadGoLive(playDir(f, ref));
  if (!plan) return [];
  return plan.errors.length ? `golive.md can't be applied as written: ${plan.errors.join("; ")}` : plan.edits;
}

/**
 * What to do about a golive.md that can't be read as edits, past Gate A. Plays planned before 0.15.0 wrote it as
 * notes; only a new plan fixes that, so every place that finds it (the hold before a stage runs, the post-Build
 * check) names the same command.
 */
export function goLiveReplanMessage(ref: PlayRef, problem: string, opts: { held?: boolean } = {}): string {
  return `${problem}.${opts.held ? " No stage ran." : ""} A play planned before Greenware 0.15.0 wrote golive.md as notes; go-live edits now apply at Publish, after Gate B, and Plan writes each one as an edit. Reopen Gate A to revise the plan: gw reopen ${refString(ref)} --gate A --comment "rewrite golive.md as edits"`;
}

export const MISSING = Symbol("missing");

/** The value at a path, or MISSING when a key on the way isn't there. */
export function valueAt(obj: unknown, path: string[]): unknown {
  let v: unknown = obj;
  for (const key of path) {
    if (v === null || typeof v !== "object" || !Object.hasOwn(v as object, key)) return MISSING;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

/** A missing key reads as null, so `null → "2027-01-31"` sets an end date that isn't there yet. */
export function holds(obj: unknown, path: string[], value: unknown): boolean {
  const v = valueAt(obj, path);
  return isDeepStrictEqual(v === MISSING ? null : v, value);
}

export const shown = (obj: unknown, path: string[]) => {
  const v = valueAt(hideClay(obj), path);
  return v === MISSING ? "(unset)" : show(v);
};

/**
 * A copy of `obj` with the value at `path` replaced (MISSING deletes the key). The parent of the last key must
 * exist: an edit changes a value, it doesn't invent structure.
 */
export function withValueAt(obj: unknown, path: string[], value: unknown): unknown {
  const copy = structuredClone(obj) as Record<string, unknown>;
  let parent: unknown = copy;
  for (const key of path.slice(0, -1)) {
    parent = (parent as Record<string, unknown> | null)?.[key];
    if (parent === null || typeof parent !== "object") throw new Error(`no ${path.slice(0, -1).join(".")} to hold ${path.at(-1)}`);
  }
  const last = path.at(-1)!;
  if (value === MISSING) delete (parent as Record<string, unknown>)[last];
  else (parent as Record<string, unknown>)[last] = value;
  return copy;
}

/** Fields Clay recomputes on any write; they say nothing about what goes live. */
const VOLATILE = new Set(["updatedAt", "createdAt", "lastRunAt", "lastTriggeredAt", "webhookUrl", "outputSchema"]);
export const stable = (obj: unknown) => (obj && typeof obj === "object" && !Array.isArray(obj) ? Object.fromEntries(Object.entries(obj).filter(([k]) => !VOLATILE.has(k))) : obj);

// ---------- One-way and two-way edits (ORCHID-337, ORCHID-752) ----------

/**
 * Whether a go-live edit can be taken back. A two-way edit can be set back and nothing outside Clay kept what ran in
 * between. A one-way edit changes what people and systems outside Clay see once the workflow runs: it turns a declared
 * write switch on (ORCHID-296), or it changes a step at or before one that sends or writes outside Clay (an email or
 * message, a CRM, Slack, a webhook, a rep task). Setting the value back doesn't recall what was sent. The engine labels
 * every edit from the signed snapshot (what Build left each node as) and the client's declared write switches, never
 * from the plan's prose, and an edit it can't place is one-way: guessing two-way is the mistake that costs.
 *
 * The rule, in full (the only place it lives), first match wins:
 *   - trigger edit (its schedule, audience, batch) → two-way only when no step in the draft can reach outside Clay
 *   - an edit of a node the snapshot has no record of, or has twice → one-way
 *   - node edit of a declared write switch's input, on a node that calls the switched function → one-way when it
 *     sets the value that turns writes on, two-way when it sets the dry-run value
 *   - node edit that changes what the step calls (its action, function, AI use case or tools) → one-way: the snapshot
 *     says what the step called when it was tested, not what it will call
 *   - any other node edit, the run mode and a sends_enabled value included → two-way only when neither the node nor
 *     any step after it can reach outside Clay (nodeReach)
 * "After it" is read from the wiring the snapshot records. A snapshot that doesn't record it makes every step count.
 */
export type Door = "one-way" | "two-way";

/** A declared write switch as Gate B reads it (standard-constraints.ts declaredWriteSwitches). */
export interface DoorSwitch {
  /** The bare function id (t_… or wf_…). */
  function: string;
  /** Each switch input and the real boolean that turns writes on. */
  writesWhen: Record<string, boolean>;
  /** Where it is declared: "standard `crm.writes` (v2)" or "the write switch functions.md declares for t_…". */
  label: string;
  /** The function's catalog name, when the play's context has one. */
  name?: string;
}

/** An input name as Clay may key it: case, spaces and separators ignored (`Dry Run` = `dryRun` = `dry_run`). */
export const inputKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Node types that run their logic inside Clay and call nothing outside it by themselves. An action nested in one (a
 * waterfall's providers) is recorded by nodeFacts as a tool, and decides instead.
 */
const INSIDE_CLAY_NODE_TYPES = new Set(["trigger", "code", "conditional", "merge", "delay", "map", "reduce", "repeat", "fork", "waterfall"]);

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The value a mapped input holds as a literal (`{type:"static", value}`), or undefined when it is a reference or unset. */
export const literal = (v: unknown) => (isRecord(v) && v.type === "static" ? v.value : undefined);

/** What nodeFacts adds to a Use AI step it read and found to be Classify: it sorts into fixed categories and has no tools. */
const CLASSIFY = "?useCase=decision";

/** A Use AI step is Classify, with no tool or MCP connection in its settings. Any other Use AI step may act on its own. */
function isClassify(config: unknown): boolean {
  if (!isRecord(config) || literal(config.useCase) !== "decision") return false;
  return !Object.entries(config).some(([k, v]) => /tool|mcp|claygent|browser/i.test(k) && v !== null && !(isRecord(v) && v.value === null));
}

function toolFact(x: Record<string, unknown>): string {
  const pkg = str(x.actionPackageId) || str(x.tableId);
  // The marker is Greenware's to add, never a key's to carry.
  const key = str(x.actionKey).replaceAll("?", "%3F");
  return `${str(x.toolType)}:${pkg}/${key}${str(x.toolType) === "clay_action" && isUseAi(pkg, key) && isClassify(x.inputMappingConfig) ? CLASSIFY : ""}`;
}

/** Every action or tool configured anywhere inside a value, in the order found: a waterfall's providers and validation, a nested step. */
function nestedTools(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(nestedTools);
  if (!isRecord(v)) return [];
  const own = typeof v.actionKey === "string" || typeof v.toolType === "string" ? [toolFact({ toolType: "clay_action", ...v })] : [];
  return [...own, ...Object.values(v).flatMap(nestedTools)];
}

/** What the snapshot records about a node for the rule: its type and the tools it calls. */
export function nodeFacts(body: Record<string, unknown>): { nodeType?: string; tools?: string[] } {
  const nodeType = typeof body.nodeType === "string" ? body.nodeType : undefined;
  const tools: string[] = [];
  if (body.message) tools.push("message");
  if (body.repTask) tools.push("rep_task");
  // Clay keeps a workflow function's id on the node or under nodeConfig (as function-contracts.ts reads it); bare, so a prefixed id still matches.
  const sub = body.subworkflowId ?? (body.nodeConfig as { subworkflowId?: unknown } | undefined)?.subworkflowId;
  if (typeof sub === "string" && sub) tools.push(`subworkflow:${sub.replace(/^workflow:/, "")}`);
  const { tools: own, ...rest } = body;
  for (const t of Array.isArray(own) ? own : []) tools.push(toolFact((t ?? {}) as Record<string, unknown>));
  // An entry may hold another action: a fallback, a next step.
  for (const t of Array.isArray(own) ? own : []) for (const x of nestedTools(Object.values(isRecord(t) ? t : {}))) if (!tools.includes(x)) tools.push(x);
  // A trigger's own source (Find leads) only brings records in.
  if (nodeType !== "trigger") tools.push(...new Set(nestedTools(rest)));
  return { ...(nodeType ? { nodeType } : {}), tools };
}

/** One tool, as nodeFacts records it, stays inside Clay. */
function insideClayTool(tool: string): boolean {
  const m = /^clay_action:([^/]*)\/([^?]*)(.*)$/.exec(tool);
  if (!m) return false;
  if (m[3] === CLASSIFY) return isUseAi(m[1]!, m[2]!);
  return !m[3] && actionReach(m[1]!, m[2]!).reach === "inside";
}

/** A tool nodeFacts could name: a Clay action by its key, a function by its id, a message or a task. */
const KNOWN_TOOL = /^(?:clay_action:[^/]*\/[^?]|clay_function:[^/]|subworkflow:|message$|rep_task$)/;

/** A tool as a person reads it: the action's key, or the function it calls. */
const toolName = (tool: string) => tool.replace(/^clay_action:[^/]*\//, "").replace(CLASSIFY, "");

/** A tool is a call to a function: a table function by its table id, a workflow function by its subworkflow id. */
export const isCallTo = (tool: string, id: string) => tool.startsWith(`clay_function:${id}/`) || tool.startsWith(`clay_function:function:${id}/`) || tool === `subworkflow:${id}`;

/** The door of an edit to a declared write switch's input on a node that calls the switched function, or null. */
function switchDoor(edit: GoLiveEdit, tools: readonly string[], switches: readonly DoorSwitch[]): { door: Door; why: string } | null {
  for (const w of switches) {
    if (!tools.some((x) => isCallTo(x, w.function))) continue;
    for (const [input, on] of Object.entries(w.writesWhen)) {
      if (!edit.path.some((seg) => inputKey(seg) === inputKey(input))) continue;
      const fn = w.name ? `${w.name} (${w.function})` : w.function;
      if (edit.to === on) return { door: "one-way", why: `turns on writes: ${fn} writes to its system of record once \`${input}\` is ${on}, per ${w.label}` };
      if (edit.to === !on) return { door: "two-way", why: `keeps ${fn} in dry run (\`${input}: ${!on}\`), per ${w.label}` };
    }
  }
  return null;
}

const RUN_MODE = /run[\s_-]*mode/i;

/** A field that decides what a step calls, wherever it sits in the node. */
const CALLS = /^(?:toolType|actionKey|actionPackageId|tableId|subworkflowId|message|repTask|useCase|providers|validation|agentClaygentId)$|tool|mcp|claygent|browser/i;

/** Every key anywhere inside a value. */
const keysIn = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysIn) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => [k, ...keysIn(x)]) : []);

/** An edit that changes what the step calls: one of those fields, by path or inside the value it sets, or a whole tool entry. */
const changesCall = (edit: GoLiveEdit) => {
  const inTools = edit.path[0] === "tools";
  // Under `tools` the first segment only says which list; what is set there decides.
  return (inTools && edit.path.length <= 2) || [...edit.path.slice(inTools ? 1 : 0), ...keysIn(edit.to)].some((k) => CALLS.test(k));
};

/** The snapshot's record of a draft's nodes, by id. `from` (stepsBefore) is there when Build recorded the wiring. */
export type DoorNodes = Readonly<Record<string, { name: string; nodeType?: string; tools?: readonly string[]; from?: readonly string[] }>>;

/** The pseudo-node that fingerprints the graph's wiring (freeze.ts); it is not a step. */
const EDGES = "(edges)";

const factsReach = (n: { nodeType?: string; tools?: readonly string[] }) =>
  n.nodeType ? nodeReach(n.nodeType, n.tools) : { inside: false, why: "the snapshot doesn't record the node's type" };

type Wire = readonly [from: string, to: string];

/** A node's id as `graph get` returns it, or "". */
const idOf = (body: Record<string, unknown>) => str(body.id) || str(body.nodeId);

/**
 * Every connection of a draft, read the way clayx's downstream check reads it: `summary.edges` and each node's own
 * incomingEdges and outgoingEdges, in either key spelling. `complete` is false when one has an end that can't be read.
 */
function wiringOf(nodes: ReadonlyArray<Record<string, unknown>>, edges: readonly unknown[]): { wires: Wire[]; complete: boolean } {
  const wired: Array<[string | null, string | null]> = edges.map((e) => [edgeSource(e), edgeTarget(e)]);
  for (const body of nodes) {
    const id = idOf(body) || null;
    for (const e of Array.isArray(body.incomingEdges) ? body.incomingEdges : []) wired.push([edgeSource(e), id]);
    for (const e of Array.isArray(body.outgoingEdges) ? body.outgoingEdges : []) wired.push([id, edgeTarget(e)]);
  }
  const wires = wired.filter((w): w is [string, string] => w[0] !== null && w[1] !== null);
  return { wires, complete: wires.length === wired.length };
}

/**
 * The ids of the steps wired into each step, for the snapshot to record as `from`; null when the wiring can't be read
 * in full, so nothing is recorded and every step in the draft counts as running after an edited one.
 */
export function stepsBefore(nodes: unknown, edges: unknown): Map<string, string[]> | null {
  if (!Array.isArray(nodes) || !nodes.every(isRecord) || !Array.isArray(edges)) return null;
  const { wires, complete } = wiringOf(nodes, edges);
  if (!complete) return null;
  return new Map(nodes.map((n) => [idOf(n), [...new Set(wires.filter(([, to]) => to === idOf(n)).map(([from]) => from))].sort()]));
}

/** Every id reached from `start` along the wiring, `start` included. */
function reachedFrom(start: string, wired: readonly Wire[]): Set<string> {
  const reached = new Set([start]);
  for (const id of reached) for (const [from, to] of wired) if (from === id) reached.add(to);
  return reached;
}

/** Why an edit can't be taken back: the first step it feeds that can reach outside Clay. Null when there is none. */
function feedsOutside(nodes: DoorNodes, start?: string): string | null {
  const steps = Object.entries(nodes).filter(([id]) => id !== EDGES);
  const wired = steps.every(([, n]) => n.from) ? steps.flatMap(([id, n]) => n.from!.map((from) => [from, id] as const)) : null;
  const after = start && wired ? reachedFrom(start, wired) : null;
  for (const [id, n] of steps) {
    if (id === start || (after && !after.has(id))) continue;
    const reach = factsReach(n);
    if (reach.inside) continue;
    if (start && !after) return `the snapshot doesn't record what runs after it, and the draft has "${n.name}": ${reach.why}`;
    return `it feeds "${n.name}": ${reach.why}`;
  }
  return null;
}

/** The door of one go-live edit, and why, against the signed snapshot's record of the draft's nodes and the client's declared write switches. */
export function editDoor(edit: GoLiveEdit, nodes: DoorNodes | undefined, switches: readonly DoorSwitch[] = []): { door: Door; why: string } {
  const t = edit.target;
  const steps = Object.entries(nodes ?? {}).filter(([id]) => id !== EDGES);
  if (t.kind === "trigger") {
    const outside = steps.length ? feedsOutside(nodes!) : "the snapshot has no record of the steps it starts";
    if (outside) return { door: "one-way", why: `changes when or on which records the workflow runs, and ${outside}` };
    return { door: "two-way", why: "changes when or on which records the workflow runs; set it back to undo" };
  }
  const found = steps.filter(([, n]) => n.name === t.name);
  if (found.length !== 1) return { door: "one-way", why: found.length ? "the snapshot has more than one node by that name" : "the snapshot has no record of this node" };
  const [id, node] = found[0]!;
  const switched = switchDoor(edit, node.tools ?? [], switches);
  if (switched) return switched;
  const reach = factsReach(node);
  if (!reach.inside) return { door: "one-way", why: reach.why };
  if (changesCall(edit)) return { door: "one-way", why: "changes what the step calls, which the tested draft doesn't show" };
  const outside = feedsOutside(nodes!, id);
  if (outside) return { door: "one-way", why: outside };
  return { door: "two-way", why: RUN_MODE.test(edit.path.join(".")) || RUN_MODE.test(t.name) ? "sets the run mode; set it back to undo" : reach.why };
}

/**
 * Whether a node, by its type and the tools it calls (as nodeFacts records them), stays inside Clay, and why.
 * Anything Greenware can't place is outside: a go-live door is then one-way, and clayx won't run it unnamed.
 */
export function nodeReach(nodeType: string, tools: readonly string[] | undefined): { inside: boolean; why: string } {
  const list = tools ?? [];
  const isStep = nodeType === "tool" || nodeType === "agent";
  if (!isStep && !INSIDE_CLAY_NODE_TYPES.has(nodeType) && !list.length) return { inside: false, why: `a ${nodeType} node: Greenware can't tell what it reaches` };
  const outside = list.filter((x) => !insideClayTool(x));
  // A tool whose type or name can't be read may be anything, so it isn't said to reach out.
  if (outside.length && outside.every((x) => !KNOWN_TOOL.test(x))) return { inside: false, why: "holds a tool with no type or name that Greenware knows: Greenware can't tell what it reaches" };
  if (outside.length) return { inside: false, why: `calls ${outside.map(toolName).join(", ")}, which can reach outside Clay` };
  // No recorded tool is absence of evidence, not evidence of none.
  if (isStep && !list.length) return { inside: false, why: `${nodeType === "agent" ? "an agent" : "a tool node"} with no recorded tool: Greenware can't tell what it reaches` };
  if (nodeType === "waterfall" && !list.length) return { inside: false, why: "a waterfall with no recorded provider: Greenware can't tell what it reaches" };
  // A Claygent's tools (MCP servers, functions) are set on the Claygent, never on its node, so the node can't prove it has none.
  if (nodeType === "agent") return { inside: false, why: "an agent, whose own tools its step doesn't show: Greenware can't tell what it reaches" };
  if (isStep || (INSIDE_CLAY_NODE_TYPES.has(nodeType) && list.length)) return { inside: true, why: `calls ${list.map(toolName).join(", ")}, inside Clay` };
  if (INSIDE_CLAY_NODE_TYPES.has(nodeType)) return { inside: true, why: `a ${nodeType} node stays inside Clay` };
  return { inside: false, why: `a ${nodeType} node: Greenware can't tell what it reaches` };
}

// ---------- What a test run would reach (ORCHID-752) ----------

/** A step that can send or write outside Clay when it runs. */
export interface OutsideStep {
  /** The node's id, or "" when the graph itself is what can't be read. */
  id: string;
  /** What a person calls it: the node's name, or its id when it has none. */
  name: string;
  why: string;
}

/** A function call whose every declared write switch input holds its dry-run value as a real boolean on this node, so it writes nothing. */
export function isDryRun(body: Record<string, unknown>, tool: string, switches: readonly DoorSwitch[]): boolean {
  const declared = switches.filter((w) => isCallTo(tool, w.function));
  if (!declared.length) return false;
  // A table function's inputs are on its tool entry; a workflow function's are on the node.
  const calls = tool.startsWith("subworkflow:")
    ? [body.inputMappingConfig, isRecord(body.nodeConfig) ? body.nodeConfig.inputMappingConfig : undefined].filter((c) => c !== undefined)
    : (Array.isArray(body.tools) ? body.tools : []).filter((t) => isRecord(t) && toolFact(t) === tool).map((t) => (t as Record<string, unknown>).inputMappingConfig);
  return calls.length > 0 && calls.every((config) => isRecord(config) && declared.every((w) => {
    const inputs = Object.entries(w.writesWhen);
    return inputs.length > 0 && inputs.every(([input, on]) => {
      const held = Object.entries(config).filter(([k]) => inputKey(k) === inputKey(input));
      return held.length > 0 && held.every(([, v]) => literal(v) === !on);
    });
  }));
}

/** Steps so that each comes after every step wired into it; a loop, and steps with nothing between them, keep the graph's order. */
export function inRunOrder<T extends { id: string }>(steps: readonly T[], wired: readonly Wire[]): T[] {
  const left = [...steps];
  const out: T[] = [];
  while (left.length) {
    const waiting = new Set(left.map((s) => s.id));
    const next = left.findIndex((s) => !wired.some(([from, to]) => to === s.id && from !== s.id && waiting.has(from)));
    out.push(...left.splice(Math.max(next, 0), 1));
  }
  return out;
}

// ---------- Reading the draft ----------

export type Read = (args: string[]) => ClayCallResult;

export interface DraftView {
  /** Each node as `graph get --mode full` returns it (`body`, which the snapshot's fingerprint hashes). */
  nodes: Array<{ id: string; name: string; body: Record<string, unknown> }>;
  triggers: Array<{ id: string; triggerType: string; settings: Record<string, unknown> }>;
}

export function readDraft(read: Read, workflowId: string): DraftView | string {
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const body = graph.json as { summary?: { triggers?: { id?: unknown; triggerType?: unknown }[] }; nodes?: Record<string, unknown>[] } | undefined;
  if (graph.exitCode !== 0 || !Array.isArray(body?.nodes) || !Array.isArray(body?.summary?.triggers)) return `cannot read the draft's graph (graph get exit ${graph.exitCode})`;
  const nodes: DraftView["nodes"] = [];
  for (const n of body.nodes) {
    const id = n.id ?? n.nodeId;
    if (typeof id !== "string") return "the draft has a node without an id";
    nodes.push({ id, name: typeof n.name === "string" ? n.name : "", body: n });
  }
  const triggers: DraftView["triggers"] = [];
  for (const t of body.summary.triggers) {
    if (typeof t.id !== "string") return "the draft has a trigger without an id";
    const got = read(["workflows", "triggers", "get", t.id]);
    if (got.exitCode !== 0 || !got.json || typeof got.json !== "object") return `cannot read trigger ${t.id} (triggers get exit ${got.exitCode})`;
    const settings = got.json as Record<string, unknown>;
    triggers.push({ id: t.id, triggerType: String(settings.triggerType ?? t.triggerType ?? ""), settings });
  }
  return { nodes, triggers };
}

export type Resolved = { edit: GoLiveEdit; kind: "node"; id: string; body: Record<string, unknown> } | { edit: GoLiveEdit; kind: "trigger"; id: string; body: Record<string, unknown> };

/** Each edit's one target in the draft, or why it has none. `triggerNames` maps a plan trigger name to the draft trigger id Build recorded. */
export function resolve(draft: DraftView, edits: GoLiveEdit[], triggerNames: ReadonlyMap<string, string> = new Map()): Resolved[] | string[] {
  const out: Resolved[] = [];
  const errors: string[] = [];
  for (const edit of edits) {
    const t = edit.target;
    if (t.kind === "trigger" && t.name && !triggerNames.has(t.name)) {
      errors.push(`golive.md line ${edit.line} names trigger ${t.triggerType} "${t.name}", but build.json records no trigger with that name; add {"name":"${t.name}","id":"<trigger id>"} to build.json "triggers"`);
      continue;
    }
    const namedId = t.kind === "trigger" && t.name ? triggerNames.get(t.name) : undefined;
    const found = t.kind === "node"
      ? draft.nodes.filter((n) => n.name === t.name).map((n) => ({ id: n.id, body: n.body }))
      : draft.triggers.filter((x) => (namedId ? x.id === namedId : x.triggerType === t.triggerType)).map((x) => ({ id: x.id, body: x.settings }));
    if (found.length === 1 && t.kind === "trigger") {
      const actual = String(found[0]!.body.triggerType ?? t.triggerType);
      if (actual !== t.triggerType) {
        errors.push(`golive.md line ${edit.line} names ${describeTarget(t)}, but build.json ties that name to ${found[0]!.id}, a ${actual}`);
        continue;
      }
    }
    if (found.length !== 1) {
      errors.push(`golive.md line ${edit.line} names ${describeTarget(t)}, and the draft has ${found.length === 0 ? "none" : `${found.length} (${found.map((x) => x.id).join(", ")})`}; an edit needs exactly one`);
      continue;
    }
    out.push({ edit, kind: t.kind, ...found[0]! });
  }
  return errors.length ? errors : out;
}

/** build.json's plan trigger name → draft trigger id, as Build declares it. Build-time check only: Gate B and Publish resolve through {@link signedTriggerNames}. */
export function buildTriggerNames(dir: string): Map<string, string> {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { triggers?: unknown };
    return new Map((Array.isArray(raw.triggers) ? raw.triggers : []).flatMap((t) => {
      const { name, id } = (t ?? {}) as { name?: unknown; id?: unknown };
      return typeof name === "string" && typeof id === "string" ? [[name, id] as const] : [];
    }));
  } catch {
    return new Map();
  }
}

/** The engine-signed snapshot's plan trigger name → draft trigger id. Gate B and Publish use only this map. */
export function signedTriggerNames(snap: SnapshotRecord | null): Map<string, string> {
  return new Map(Object.entries(snap?.planTriggers ?? {}).map(([id, name]) => [name, id]));
}

/**
 * Build's declared plan trigger name → draft id, checked against the plan and the draft before the engine signs it
 * into snapshot.json. Only an entry whose name is a prereqs.json trigger and whose draft trigger has that type is
 * recorded, so an unsigned build.json cannot point a plan name at the wrong trigger after Gate A (ORCHID-431).
 */
export function checkedPlanTriggers(
  declared: ReadonlyMap<string, string>,
  plan: readonly { name: string; type: string }[],
  draftTriggers: ReadonlyArray<{ id: string; triggerType: string }>,
): { planTriggers: Record<string, string>; errors: string[] } {
  const errors: string[] = [];
  const planTriggers: Record<string, string> = {};
  for (const [name, id] of declared) {
    const want = plan.find((t) => t.name === name);
    const got = draftTriggers.find((t) => t.id === id);
    if (!want) errors.push(`build.json: trigger "${name}" is not a plan trigger; record only names from prereqs.json triggers`);
    else if (!got) errors.push(`build.json: trigger "${name}" maps to ${id}, which is not a trigger in this draft`);
    else if (got.triggerType !== want.type) errors.push(`build.json: trigger "${name}" maps to ${id}, a ${got.triggerType}, but the plan declares a ${want.type}`);
    else planTriggers[id] = name;
  }
  return { planTriggers, errors };
}

/**
 * After Build: every go-live edit's target exists in the draft and still holds its tested value. A draft that
 * already holds the go-live value is refused: go-live edits are applied by Publish, after Gate B, never earlier.
 */
export function goLiveBuildErrors(read: Read, workflowId: string, edits: GoLiveEdit[], triggerNames: ReadonlyMap<string, string> = new Map()): string[] {
  if (!edits.length) return [];
  const draft = readDraft(read, workflowId);
  if (typeof draft === "string") return [`go-live check: ${draft}`];
  const resolved = resolve(draft, edits, triggerNames);
  if (typeof resolved[0] === "string") return (resolved as string[]).map((e) => `${e}. Build the node and trigger names golive.md uses; a named trigger is the draft trigger build.json "triggers" maps that name to`);
  const errors: string[] = [];
  for (const r of resolved as Resolved[]) {
    const { edit } = r;
    if (holds(r.body, edit.path, edit.to) && !holds(r.body, edit.path, edit.from)) {
      errors.push(`${editLabel(edit)} already holds the go-live value ${show(edit.to)}. Go-live edits are applied by Publish after Gate B, never in the draft: set it back to the tested value ${show(edit.from)}`);
    } else if (!holds(r.body, edit.path, edit.from)) {
      errors.push(`${editLabel(edit)} is ${shown(r.body, edit.path)}, but golive.md (line ${edit.line}) says the tested draft holds ${show(edit.from)}. Build it so that path holds ${show(edit.from)}, or reject at Gate B to revise the plan`);
    } else if (edit.path.length > 1 && valueAt(r.body, edit.path.slice(0, -1)) === MISSING) {
      errors.push(`${editLabel(edit)}: the draft has no ${edit.path.slice(0, -1).join(".")} for Publish to set ${edit.path.at(-1)} in`);
    }
  }
  return errors;
}

// ---------- Gate B: what will go live ----------

export interface GoLiveView {
  /** golive.md can't be read as edits (an older free-form file): Gate B refuses until it is rewritten. */
  problem: string | null;
  /** Each edit as `from → to`, one-way edits first (the engine's label, editDoor). */
  edits: string[];
  doors: Array<{ door: Door; why: string }>;
  runMode: string;
  triggers: Array<{ id: string; type: string; audience: string | null; schedule: string | null; batch: string | null; endDate: string | null; live?: string[] }>;
}

function formatSchedule(config: unknown): { schedule: string | null; endDate: string | null } {
  if (config === null || config === undefined) return { schedule: null, endDate: null };
  const c = config as { recurrenceType?: string; value?: Record<string, unknown> };
  const v = c.value ?? {};
  const end = typeof v.endDate === "string" ? v.endDate : null;
  const from = [typeof v.startDate === "string" ? `from ${v.startDate}` : "", typeof v.timezone === "string" ? `(${v.timezone})` : ""].filter(Boolean).join(" ");
  if (c.recurrenceType === "simple" && typeof v.periodUnit === "string") return { schedule: `${v.periodUnit}${from ? ` ${from}` : ""}`, endDate: end };
  if (c.recurrenceType === "custom" && typeof v.customPeriodType === "string") {
    const at = Array.isArray(v.timesOfDay) ? ` at ${v.timesOfDay.join(", ")}` : "";
    return { schedule: `every ${v.customPeriodInterval ?? 1} ${v.customPeriodType}${at}${from ? ` ${from}` : ""}`, endDate: end };
  }
  const text = canonical(config);
  return { schedule: text.length > 120 ? `${text.slice(0, 117)}...` : text, endDate: end };
}

/** The saved audience a trigger runs on (`segmentId`, or `audienceId`), or null. */
export function triggerAudience(settings: Record<string, unknown>): string | null {
  return typeof settings.segmentId === "string" ? settings.segmentId : typeof settings.audienceId === "string" ? settings.audienceId : null;
}

/** The tested snapshot's triggers as they will go live: golive.md's trigger edits applied to the recorded settings. */
export function goLiveTriggers(snap: SnapshotRecord | null, edits: GoLiveEdit[], triggerNames: ReadonlyMap<string, string> = new Map()): Array<{ id: string; type: string; settings: Record<string, unknown> }> {
  return Object.entries(snap?.triggerSettings ?? {}).map(([id, tested]) => {
    let settings: Record<string, unknown> = tested;
    const type = String(tested.triggerType ?? "trigger");
    for (const e of edits) {
      if (e.target.kind !== "trigger") continue;
      if (e.target.name ? triggerNames.get(e.target.name) !== id : e.target.triggerType !== type) continue;
      try {
        settings = withValueAt(settings, e.path, e.to) as Record<string, unknown>;
      } catch {
        // goLiveBuildErrors refused this at Build; the view shows the tested value.
      }
    }
    return { id, type, settings };
  });
}

/**
 * What Gate B approves going live: the tested snapshot's triggers with golive.md's edits applied, the run mode
 * the edits set, and every edit from → to. Read from golive.md and the engine-signed snapshot, never from a
 * stage's notes.
 */
export function goLiveView(f: Factory, ref: PlayRef, snap: SnapshotRecord | null, switches: readonly DoorSwitch[] = []): GoLiveView {
  const plan = loadGoLive(playDir(f, ref));
  const edits = plan && !plan.errors.length ? plan.edits : [];
  const names = signedTriggerNames(snap);
  const unsigned = edits.flatMap((e) => (e.target.kind === "trigger" && e.target.name && !names.has(e.target.name) ? [`trigger ${e.target.triggerType} "${e.target.name}"`] : []));
  const problem = plan?.errors.length
    ? `golive.md can't be applied as written: ${plan.errors.join("; ")}. Reject Gate B to Plan (gw reject ${refString(ref)} --gate B --to plan --comment "write golive.md again as edits Publish can apply") so it is rewritten as edits Publish can apply`
    : unsigned.length
      ? `golive.md names ${unsigned.join(", ")}, but this snapshot has no signed record of that plan trigger. Build records each plan trigger's name and draft id in the signed snapshot; editing build.json after Build does not retarget an edit. Reject Gate B to Build to rebuild it`
      : null;
  const runEdits = edits.filter((e) => RUN_MODE.test(e.path.join(".")) || (e.target.kind === "node" && RUN_MODE.test(e.target.name)));
  const runMode = runEdits.length
    ? runEdits.map((e) => `${show(e.to)} (tested as ${show(e.from)}; ${editLabel(e)})`).join("; ")
    : "as tested: golive.md changes no run mode";
  let ids: Map<string, string> = new Map();
  try {
    ids = new Map(Object.entries(loadSetup(f, ref)?.audiences ?? {}).map(([name, id]) => [id, name]));
  } catch {
    // An unreadable setup.json only costs the audience's name here; the id is still shown.
  }
  const triggers = goLiveTriggers(snap, edits, names).map(({ id, type, settings }) => {
    const segment = triggerAudience(settings);
    const { schedule, endDate } = formatSchedule(settings.scheduleConfig);
    const batch = type !== "audience_scheduled" ? null
      : settings.batchProcessing && typeof settings.batchProcessing === "object" && typeof (settings.batchProcessing as { batchSize?: unknown }).batchSize === "number"
        ? `${(settings.batchProcessing as { batchSize: number }).batchSize} per run`
        : "none: every run processes the whole segment";
    return { id, type, audience: segment ? `${ids.get(segment) ?? "audience"} (${segment})` : null, schedule, batch, endDate };
  });
  const labelled = edits.map((e) => ({ line: editLine(e), ...editDoor(e, snap?.draftNodes, switches) }));
  // One-way edits first: those are the ones a person can't take back.
  labelled.sort((a, b) => (a.door === b.door ? 0 : a.door === "one-way" ? -1 : 1));
  return { problem, edits: labelled.map((x) => x.line), doors: labelled.map(({ door, why }) => ({ door, why })), runMode, triggers };
}

export function goLiveLines(v: GoLiveView): string[] {
  const lines = [v.edits.length ? `Will go live as (golive.md applied by Publish after you approve; the tested draft keeps the test values):` : "Will go live as (no golive.md: the tested draft, unchanged):"];
  lines.push(`  Run mode: ${v.runMode}`);
  for (const t of v.triggers) {
    lines.push(`  Trigger ${t.type} (${t.id})${t.audience ? ` · audience ${t.audience}` : ""}`);
    if (t.schedule !== null || t.type.includes("scheduled")) lines.push(`    Schedule: ${t.schedule ?? "none"} · end date: ${t.endDate ?? "none"}`);
    if (t.batch) lines.push(`    Batch: ${t.batch}`);
    for (const l of t.live ?? []) lines.push(`    ${l}`);
  }
  v.edits.forEach((e, i) => {
    const d = v.doors[i];
    lines.push(d ? `  Go-live edit [${d.door}]: ${e} (${d.why})` : `  Go-live edit: ${e}`);
  });
  return lines;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a line states a boolean go-live value of an edit. "true" and "value" are ordinary words in a dry-run
 * confirmation (ORCHID-604), so the line must assign the value to what the edit sets: `dryRun: false`,
 * `writeEnabled is true`. A trailing `value` in the path names nothing, so the key before it does.
 */
function statesBoolean(line: string, edit: GoLiveEdit, value: string): boolean {
  const key = [...edit.path].reverse().find((k) => !/^(?:value|\d+)$/i.test(k)) ?? edit.path.at(-1)!;
  const names = [key, ...(edit.target.kind === "node" ? [edit.target.name] : [])].map((n) => escapeRegExp(n.toLowerCase())).join("|");
  const assigns = `(?<![\\w])(?:${names})[\`*"'\\]]*(?:\\.value)?(?:\\s+value)?\\s*(?:(?:is|was|as|=|:|→|->|set|to|passes|sends)\\s*){0,3}(?:(?:a|the)\\s+)?(?:(?:real|literal)\\s+)?(?:boolean\\s+)?[\`*"']*${value}(?![\\w])`;
  return new RegExp(assigns).test(line);
}

/**
 * Lines in a stage's notes that state a go-live value as if the draft held it. Verify and Audit test the
 * test-mode draft; what goes live is the engine's to say (goLiveView), so such a line is flagged at Gate B.
 */
export function goLiveClaims(dir: string, edits: GoLiveEdit[]): string[] {
  const out: string[] = [];
  for (const file of ["verification.md", "audit.md"]) {
    const p = join(dir, file);
    if (!existsSync(p)) continue;
    readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      const low = line.toLowerCase();
      for (const e of edits) {
        const value = (typeof e.to === "string" ? e.to : JSON.stringify(e.to)).toLowerCase();
        const names = [e.path.at(-1)!, ...(e.target.kind === "node" ? [e.target.name] : [])].map((x) => x.toLowerCase());
        const stated = value === "true" || value === "false"
          ? statesBoolean(low, e, value)
          : value.length >= 2 && low.includes(value) && names.some((n) => low.includes(n));
        if (stated) {
          out.push(`${file} line ${i + 1} states go-live state ("${line.trim().slice(0, 100)}"), but the tested draft holds ${editLabel(e)} = ${show(e.from)}; what goes live is the "Will go live as" block, applied by Publish after approval`);
          break;
        }
      }
    });
  }
  return out;
}
