import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ClayCallResult } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { canonical } from "./integrity.ts";
import { playDir, type PlayRef, refString } from "./play.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { loadSetup } from "./setup.ts";

/**
 * Go-live edits: what must change between the tested draft and the published workflow (a run mode set to
 * production, a schedule's end date). Plan writes them in golive.md, Gate A approves them, the tested draft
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
  const lines = text.split("\n");
  const shape = 'write each edit as `- node "<node name>" <path>: <JSON from> → <JSON to>` or `- trigger <triggerType> ["<plan trigger name>"] <path>: <JSON from> → <JSON to>`, naming the trigger when the plan declares more than one of its type';
  lines.forEach((raw, i) => {
    if (!ARROW.test(raw)) return;
    const at = `golive.md line ${i + 1}`;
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
    if (!from.ok || !to.ok) return void errors.push(`${at}: from and to must be JSON values (strings in double quotes, e.g. "test" → "production"); got ${JSON.stringify(parts[0])} → ${JSON.stringify(parts[1])}`);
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
  if (!edits.length && !errors.length) errors.push(`golive.md names no edit; ${shape}, or delete golive.md when nothing changes at go-live`);
  return { edits, errors };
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
  const v = valueAt(obj, path);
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

// ---------- One-way and two-way edits (ORCHID-337) ----------

/**
 * Whether a go-live edit can be taken back. A two-way edit can be set back and nothing outside Clay kept it: a
 * formula, a filter, an enrichment, the run mode, or when and on which records the workflow runs (a trigger's
 * schedule, audience or batch). A one-way edit turns on something people and systems outside Clay see once it runs:
 * a declared write switch going live (ORCHID-296), or a step that reaches outside Clay (sends an email or message,
 * writes a CRM, posts to Slack or a webhook, creates a rep task). The engine labels every edit from the signed
 * snapshot (what Build left each node as) and the client's declared write switches, never from the plan's prose,
 * and a node it can't place is one-way: guessing two-way is the mistake that costs.
 *
 * The rule, in full (the only place it lives), first match wins:
 *   - trigger edit → two-way (when or on which records the workflow runs; set it back to undo)
 *   - node edit of a declared write switch's input, on a node that calls the switched function → one-way when it
 *     sets the value that turns writes on, two-way when it sets the dry-run value
 *   - run-mode edit (its path or node names the run mode) → two-way
 *   - node edit → two-way only when the node is one of INSIDE_CLAY_NODE_TYPES, or a tool or agent node whose every
 *     tool is a Clay action that INSIDE_CLAY_ACTION says stays inside Clay (a tool or agent node with no recorded
 *     tool is one-way: its tools may live outside the node body)
 *   - anything else → one-way: a message or rep task, a Clay action that writes, sends, posts or syncs, a table
 *     function or workflow function (Greenware can't see what they reach), a node type it doesn't know, a node
 *     the snapshot has no record of, and every node of a snapshot recorded before node types were (older plays)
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

/** Node types that run their logic inside Clay and call nothing outside it. */
const INSIDE_CLAY_NODE_TYPES = new Set(["code", "conditional", "merge", "delay", "map", "reduce", "repeat", "fork", "waterfall"]);

/** Clay actions that stay inside Clay: Audiences reads and writes are Clay's own records. */
const INSIDE_CLAY_ACTIONS = new Set(["lookup-audiences-record", "upsert-audiences-record", "use-ai"]);

/** An action key that names a write, send or sync, or a CRM or outreach tool, reaches outside Clay unless INSIDE_CLAY_ACTIONS lists it. */
const OUTSIDE_VERBS = /(?:^|-)(?:send|email|message|slack|post|webhook|http|request|enroll|sequence|campaign|create|update|upsert|delete|write|push|sync|task|notify|tag|assign|log|add|insert|remove|convert|subscribe|unsubscribe|import|export|upload|salesforce|hubspot|outreach|salesloft|pipedrive|attio|zoho|dynamics|marketo|pardot|intercom|zendesk|gmail|outlook|smartlead|instantly|lemlist|heyreach)(?:-|$)/;

/** A Clay action stays inside Clay: listed as such, or an enrichment or search whose key names no write. */
function insideClayAction(actionKey: string): boolean {
  return INSIDE_CLAY_ACTIONS.has(actionKey) || (actionKey.length > 0 && !OUTSIDE_VERBS.test(actionKey));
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
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    const x = (t ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    tools.push(`${str(x.toolType)}:${str(x.actionPackageId) || str(x.tableId)}/${str(x.actionKey)}`);
  }
  return { ...(nodeType ? { nodeType } : {}), tools };
}

/** One tool, as nodeFacts records it, stays inside Clay. */
function insideClayTool(tool: string): boolean {
  const m = /^clay_action:[^/]*\/(.*)$/.exec(tool);
  return Boolean(m && insideClayAction(m[1]!));
}

/** A node calls a function: a table function by its table id, a workflow function by its subworkflow id. */
const callsFunction = (tools: readonly string[], id: string) =>
  tools.some((x) => x.startsWith(`clay_function:${id}/`) || x.startsWith(`clay_function:function:${id}/`) || x === `subworkflow:${id}`);

/** The door of an edit to a declared write switch's input on a node that calls the switched function, or null. */
function switchDoor(edit: GoLiveEdit, tools: readonly string[], switches: readonly DoorSwitch[]): { door: Door; why: string } | null {
  for (const w of switches) {
    if (!callsFunction(tools, w.function)) continue;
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

/** The door of one go-live edit, and why, against the signed snapshot's record of the draft's nodes and the client's declared write switches. */
export function editDoor(edit: GoLiveEdit, nodes: SnapshotRecord["draftNodes"] | undefined, switches: readonly DoorSwitch[] = []): { door: Door; why: string } {
  const t = edit.target;
  if (t.kind === "trigger") return { door: "two-way", why: "changes when or on which records the workflow runs; set it back to undo" };
  const found = Object.values(nodes ?? {}).filter((n) => n.name === t.name);
  const switched = found.length === 1 ? switchDoor(edit, found[0]!.tools ?? [], switches) : null;
  if (switched) return switched;
  if (RUN_MODE.test(edit.path.join(".")) || RUN_MODE.test(t.name)) return { door: "two-way", why: "sets the run mode; set it back to undo" };
  if (found.length !== 1) return { door: "one-way", why: found.length ? "the snapshot has more than one node by that name" : "the snapshot has no record of this node" };
  const { nodeType, tools } = found[0]!;
  if (!nodeType) return { door: "one-way", why: "the snapshot doesn't record the node's type" };
  const reach = nodeReach(nodeType, tools);
  return { door: reach.inside ? "two-way" : "one-way", why: reach.why };
}

/**
 * Whether a node, by its type and the tools it calls (as nodeFacts records them), stays inside Clay, and why.
 * Anything Greenware can't place is outside: a go-live door is then one-way, and clayx won't run it unnamed.
 */
export function nodeReach(nodeType: string, tools: readonly string[] | undefined): { inside: boolean; why: string } {
  if (INSIDE_CLAY_NODE_TYPES.has(nodeType)) return { inside: true, why: `a ${nodeType} node stays inside Clay` };
  if (nodeType === "tool" || nodeType === "agent") {
    const list = tools ?? [];
    const outside = list.filter((x) => !insideClayTool(x));
    if (outside.length) return { inside: false, why: `calls ${outside.map((x) => x.replace(/^clay_action:[^/]*\//, "")).join(", ")}, which can reach outside Clay` };
    // No recorded tool is absence of evidence, not evidence of none: a Claygent's tools may live outside its node body.
    if (!list.length) return { inside: false, why: `${nodeType === "agent" ? "an agent" : "a tool node"} with no recorded tool: Greenware can't tell what it reaches` };
    return { inside: true, why: `calls ${list.map((x) => x.replace(/^[^/]*\//, "")).join(", ")}, inside Clay` };
  }
  return { inside: false, why: `a ${nodeType} node: Greenware can't tell what it reaches` };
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
    ? `golive.md can't be applied as written: ${plan.errors.join("; ")}. Reject Gate B to Plan (gw reject --gate B --to plan) so it is rewritten as edits Publish can apply`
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
