import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { GOLIVE_FILE, parseGoLive } from "./golive.ts";
import { edgeSource, edgeTarget, nodeKind, planGraph } from "./plan-graph.ts";
import { readPlan } from "./plan-people.ts";
import { visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";

/**
 * What a person still owes a play, and how the workflow is built without it (ORCHID-739).
 *
 * A to-do in prereqs.json `external` is due before go-live. It stops Build only for a reason in BUILD_REASONS, each a
 * fact the engine can read in Clay. A value the workflow needs from a person is the to-do's `setting`: Build puts
 * every one in one step, SETTINGS_NODE, whose code the engine generates, so an empty value stays visibly empty. The
 * to-do's `key` is the stable id of what is owed; prereqs.json (bound to Gate A) says what it is, and the signed
 * setup.json says whether it is supplied, by whom and when (`value`, `doneBy`, `doneAt`).
 *
 * These fields are read from the raw file here: the shared Prereqs schema passes over keys it doesn't know.
 */

/** The one workflow step that holds every value a person owes. */
export const SETTINGS_NODE = "[GREENWARE] settings";
/** Its code, written into the play folder before Build. */
export const SETTINGS_FILE = "settings.py";

/** The only reasons a person's to-do may stop Build. The engine reads each one in Clay (blocked-build.ts). */
export const BUILD_REASONS = {
  connection_missing: 'an app connection the workflow needs isn\'t in Clay (name the app in "connection", e.g. "salesforce")',
  clay_login: "Clay isn't logged in for this client",
} as const;
export type BuildReason = keyof typeof BUILD_REASONS;

/** The apps a missing connection can name: Clay's connection types a play writes to or reads from. */
export const CONNECTIONS = [
  "salesforce", "hubspot", "pipedrive", "attio", "dynamics", "outreach", "salesloft", "apollo", "instantly", "smartlead", "lemlist",
  "heyreach", "amplemarket", "gong", "marketo", "pardot", "customerio", "intercom", "zendesk", "slack", "snowflake-key-pair", "bigquery",
  "zoominfo", "linkedin-ads", "google-ads", "meta-ads",
];

export const SETTING_KINDS = ["text", "id", "email", "url", "number", "yes_no", "list"] as const;
export type SettingKind = (typeof SETTING_KINDS)[number];
const SETTING_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** A setting's value is typed into the workflow's code and shown to stages, so a credential is never one. */
const CREDENTIAL = /(^|_)(api_?key|access_key|private_key|secret|password|passwd|token|credentials?)s?(_|$)/;

export interface OpenTodo {
  /** The stable id of what the person owes. */
  key: string;
  what: string;
  /** As the plan wrote it. */
  neededBy: string;
  reason?: string;
  connection?: string;
  /** Go-live waits for it. True unless the plan says otherwise. */
  required: boolean;
  setting?: { name: string; where: string; kind: SettingKind };
  /** What the play does with its rows until this is done, in the plan's words. */
  without?: { rows: RowsWithout; what: string };
}

/** How many of a play's rows get nowhere while a to-do is open. */
export const ROWS_WITHOUT = ["all", "some", "none"] as const;
export type RowsWithout = (typeof ROWS_WITHOUT)[number];

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
export const oneLineOf = (s: string) => s.replace(/\s+/g, " ").trim();

/** prereqs.json as written, or null when it isn't there or isn't a JSON object (its own validation says so). */
export function rawPrereqs(dir: string): Raw | null {
  const p = join(dir, "prereqs.json");
  if (!existsSync(p)) return null;
  try {
    const raw: unknown = JSON.parse(readPlan(p));
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);

/** The person's to-dos with what they owe. Lenient: a plan written before these fields existed has none of them. */
export function openTodos(raw: Raw | null): OpenTodo[] {
  return list(raw?.external).flatMap((x): OpenTodo[] => {
    const key = str(x.key);
    if (!key) return [];
    const s = isRecord(x.setting) ? x.setting : null;
    const name = str(s?.name);
    const kind = SETTING_KINDS.find((k) => k === s?.kind);
    return [{
      key,
      what: str(x.what) ?? key,
      neededBy: str(x.neededBy) ?? "launch",
      ...(str(x.reason) ? { reason: str(x.reason) } : {}),
      ...(str(x.connection) ? { connection: str(x.connection)!.toLowerCase() } : {}),
      // A planner may write it on either; only an explicit false makes it optional.
      required: x.required !== false && s?.required !== false,
      ...(name && SETTING_NAME.test(name) ? { setting: { name, where: str(s?.where) ?? "", kind: kind ?? "text" } } : {}),
      ...withoutOf(x.without),
    }];
  });
}

function withoutOf(v: unknown): Pick<OpenTodo, "without"> {
  const rows = isRecord(v) ? ROWS_WITHOUT.find((r) => r === v.rows) : undefined;
  return rows ? { without: { rows, what: str((v as Raw).what) ?? "" } } : {};
}

const ROW = "(?:rows?|records?|hand-?offs?|leads?|requests?|accounts?|contacts?|companies|company|people|person|events?|moves?|submissions?|tasks?|messages?|deals?|prospects?|champions?|customers?|lookalikes?|drafts?|emails?)";
const STOPS = "(?:holds?|held|drops?|dropped|skips?|skipped|stops?|stopped|waits?|parks?|parked|blocks?|blocked|rejects?|rejected|discards?|discarded)";
/** Ways a plan says that nothing gets through. Read clause by clause, so "every row that has no owner" and "some" stay apart. */
const EVERY_ROW = [
  new RegExp(`\\b(?:every|each|all)(?: of)?(?: the)?(?: [\\w'-]+){0,2} ${ROW}\\b(?! (?:with|without|that|whose|who|which|where|from|in|at)\\b).{0,40}\\b${STOPS}\\b`, "i"),
  new RegExp(`\\b${STOPS} (?:every|each|all)(?: of)?(?: the)? (?:[\\w'-]+ )?${ROW}\\b(?! (?:with|without|that|whose|who|which|where|from|in|at)\\b)`, "i"),
  new RegExp(`\\b(?:nothing|nobody|no one|no ${ROW})\\b(?: (?:is|are|gets?|will|can|be|ever))* (?:sent|routed|created|handed|written|posted|assigned|qualif\\w+|runs?|works?|happens?|goes|passes|reach\\w*|through|watched|delivered|processed)\\b`, "i"),
  /\b(?:list|audience|cut|segment|watchlist|play|workflow|export|sequence)s? (?:ships?|stays?|is|are|runs?|starts?|goes live)(?: [\w-]+)? (?:empty|idle)\b/i,
];

/**
 * What the plan says happens, when a to-do left open holds or drops every row: the sentence that says so, or null.
 * The plan's `without.rows` says so; its own words say so too, because a planner that writes "every handoff holds" has
 * said it whatever it put in the field, and an older plan has only the words.
 */
export function holdsEveryRow(todo: Pick<OpenTodo, "key" | "what" | "without" | "neededBy">): string | null {
  // Turning the finished play on is the person's last step, not something missing from it.
  if (/(^|[._-])(resume|go-?live|switch|launch|turn-?on)$/.test(todo.key)) return null;
  const said = [todo.without?.what ?? "", todo.what];
  if (todo.without?.rows === "all") return oneLineOf(said[0] || said[1]!);
  for (const text of said) {
    const clause = text.split(/(?<=[.;])\s+/).find((c) => EVERY_ROW.some((r) => r.test(c)));
    if (clause) return oneLineOf(clause).replace(/;$/, "");
  }
  return null;
}

const engineSignals = (raw: Raw | null) => new Set(list(raw?.signals).map((s) => str(s.key)));
const listensToSignal = (raw: Raw | null) => list(raw?.triggers).some((t) => t.type === SIGNAL_EVENT_TRIGGER);

/** Why a to-do's reason to stop Build isn't one the engine takes, or null when it is. */
export function reasonProblem(reason: string | undefined, connection: string | undefined): string | null {
  if (!reason) return "it gives no reason";
  if (!(reason in BUILD_REASONS)) return `"${reason}" isn't a reason that can stop Build`;
  if (reason !== "connection_missing") return null;
  if (!connection) return 'connection_missing needs "connection", the app that isn\'t connected';
  return CONNECTIONS.includes(connection) ? null : `"${connection}" isn't an app connection in Clay (${CONNECTIONS.join(", ")})`;
}

export interface DueDate {
  neededBy: string;
  /** The plan put it before Build or Gate A with no reason the engine takes, so it is read as before go-live. */
  readAsLaunch?: true;
}

/**
 * When a to-do is really due. A "before Build" or "before Gate A" one without a valid reason is due before go-live:
 * plans written before the reasons existed keep working, and nothing they list stops Build. The one exception is a
 * signal no plan gave the engine to create: a signal trigger can't be built without its id.
 */
export function dueBy(todo: OpenTodo, raw: Raw | null): DueDate {
  if (todo.neededBy !== "build" && todo.neededBy !== "gate_a") return { neededBy: todo.neededBy };
  if (engineSignals(raw).has(todo.key)) return { neededBy: "build" };
  if (!reasonProblem(todo.reason, todo.connection)) return { neededBy: "build" };
  if (/^signal[._-]/.test(todo.key) && listensToSignal(raw)) return { neededBy: "build" };
  return { neededBy: "launch", readAsLaunch: true };
}

/** A value a person owes, with what they supplied. */
export interface OwedSetting {
  key: string;
  name: string;
  what: string;
  where: string;
  kind: SettingKind;
  required: boolean;
  value: string | null;
  by: string | null;
  at: string | null;
}

/** The entries of the signed setup.json `external` this reads. */
export interface SuppliedTodo {
  key: string;
  what: string;
  status: string;
  value: string | null;
  doneBy?: string;
  doneAt?: string;
}

export function owedSettings(raw: Raw | null, supplied: readonly SuppliedTodo[]): OwedSetting[] {
  return openTodos(raw).flatMap((x) => {
    if (!x.setting) return [];
    const done = supplied.find((s) => s.key === x.key && oneLineOf(s.what) === oneLineOf(x.what) && s.status === "done" && s.value !== null);
    return [{ key: x.key, name: x.setting.name, what: x.what, where: x.setting.where, kind: x.setting.kind, required: x.required, value: done?.value ?? null, by: done?.doneBy ?? null, at: done?.doneAt ?? null }];
  });
}

/** Why a value can't be this kind of setting, or null. Kinds catch a value typed into the wrong to-do, not a wrong value. */
export function settingValueProblem(kind: SettingKind, value: string): string | null {
  if (kind === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `"${value}" isn't an email address`;
  if (kind === "url" && !/^https?:\/\/\S+$/.test(value)) return `"${value}" isn't a URL (https://…)`;
  if (kind === "number" && !/^-?\d+(\.\d+)?$/.test(value)) return `"${value}" isn't a number`;
  if (kind === "yes_no" && !/^(yes|no)$/i.test(value)) return `"${value}" isn't yes or no`;
  if (kind === "id" && /\s/.test(value)) return `"${value}" has spaces, so it isn't an id`;
  return null;
}

/** The value as the step outputs it. Always text: Clay's code outputs can't be null, and "" is what an empty setting reads as. */
function outputValue(s: OwedSetting): string {
  if (s.value === null) return "";
  if (s.kind === "yes_no") return s.value.toLowerCase();
  if (s.kind !== "list") return s.value;
  return /^none$/i.test(s.value) ? "" : s.value.split(",").map((v) => v.trim()).filter(Boolean).join(",");
}

export const missingOutput = (name: string) => `${name}_missing`;

/**
 * The settings step's code, generated so Build copies it and types no value of its own. Each setting has two outputs,
 * both text: `<name>`, and `<name>_missing`, the readable reason a row that needs it is held ("" once a person has
 * supplied it, or when it is optional).
 */
export function settingsCode(settings: readonly OwedSetting[]): string {
  return [
    `# ${SETTINGS_NODE}`,
    "# Generated by Greenware. Copy it unchanged: a value comes only from a person (gw todo done), never from Build.",
    "SETTINGS = [",
    "    # name, value, why a row that needs it is held",
    ...settings.map((s) => {
      const why = `held: setting ${s.name} is empty. ${oneLineOf(s.what)}${s.where ? ` (${oneLineOf(s.where)})` : ""}`;
      return `    (${[s.name, outputValue(s), s.required && s.value === null ? why : ""].map((x) => JSON.stringify(x)).join(", ")}),`;
    }),
    "]",
    "",
    "def handler(context):",
    "    out = {}",
    "    for name, value, why in SETTINGS:",
    "        out[name] = value",
    '        out[name + "_missing"] = why',
    "    return out",
    "",
  ].join("\n");
}

/** The settings step's outputs, for its outputSchema: all text. */
export function settingsOutputs(settings: readonly OwedSetting[]): Record<string, "string"> {
  return Object.fromEntries(settings.flatMap((s) => [[s.name, "string" as const], [missingOutput(s.name), "string" as const]]));
}

interface BuiltNode {
  id: string;
  name: string;
  type: string;
  raw: Raw;
}

/** Every value a node pins from the settings step, by output name; "$" when it takes the whole output. */
function readsFrom(node: Raw, source: string): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isRecord(v)) return;
    const path = str(v.sourcePath) ?? str(v.path);
    if ((v.sourceNodeId === source || v.sourceNode === source) && path) out.add(/^\$?\.?(?:\[["'])?([A-Za-z0-9_]+)/.exec(path)?.[1] ?? "$");
    Object.values(v).forEach(walk);
  };
  walk(node);
  return out;
}

/** Whether a code step's code reads the input it pinned to a setting's reason. */
function usesReason(node: Raw, source: string, name: string): boolean {
  const code = str(node.code) ?? "";
  const inputs = new Set([missingOutput(name)]);
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (isRecord(x) && x.sourceNodeId === source && String(x.sourcePath ?? "").endsWith(missingOutput(name))) inputs.add(k);
      walk(x);
    }
  };
  walk(node);
  return [...inputs].some((i) => new RegExp(`(?<![\\w])${escape(i)}(?![\\w])`).test(code));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LITERAL = `(?:"([^"\\n]+)"|'([^'\\n]+)'|(\\d[\\w.]*))`;

/** A literal another step gives this setting (`fallback_owner_id = "005…"`, `.get("fallback_owner_id", "005…")`), or null. */
function madeUpValue(node: Raw, name: string): string | null {
  const code = str(node.code) ?? "";
  const n = escape(name);
  const patterns = [
    new RegExp(`(?<![\\w])${n}["']?\\]?\\s*(?::|=(?!=))\\s*${LITERAL}`),
    new RegExp(`\\(\\s*["']${n}["']\\s*\\)\\s*or\\s*${LITERAL}`),
    new RegExp(`(?<![\\w])${n}\\s+or\\s+${LITERAL}`),
    new RegExp(`\\(\\s*["']${n}["']\\s*,\\s*${LITERAL}\\s*\\)`),
  ];
  for (const p of patterns) {
    const m = p.exec(code);
    const value = m?.[1] ?? m?.[2] ?? m?.[3];
    // A reason text ("held: …") is what an empty setting should give, not a value for it.
    if (value && !/^(held|missing|empty)\b/i.test(value)) return value;
  }
  let found: string | null = null;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      const last = k.split("|").at(-1);
      if (last === name && isRecord(x) && x.type === "static" && x.value !== null && x.value !== "") found ??= String(x.value);
      walk(x);
    }
  };
  walk({ ...node, code: undefined });
  return found;
}

/**
 * Why a built workflow (`workflows graph get --mode full`) doesn't hold what is owed as settings: the one settings
 * step with the generated code, each required setting read by a step, a hold in front of every step that uses one,
 * and no value typed anywhere else. Empty when nothing is owed.
 */
export function settingsGraphErrors(graph: unknown, settings: readonly OwedSetting[]): string[] {
  if (!settings.length) return [];
  const body = graph as { nodes?: unknown; summary?: { edges?: unknown } } | null;
  const nodes: BuiltNode[] = list(body?.nodes).flatMap((raw) => {
    const id = str(raw.id) ?? str(raw.nodeId);
    return id ? [{ id, name: str(raw.name) ?? id, type: str(raw.nodeType) ?? "", raw }] : [];
  });
  const names = settings.map((s) => s.name).join(", ");
  const steps = nodes.filter((n) => oneLineOf(n.name).toLowerCase() === SETTINGS_NODE.toLowerCase());
  if (steps.length !== 1 || steps[0]!.name !== SETTINGS_NODE || nodeKind(steps[0]!.type) !== "code") {
    return [`the workflow needs exactly one code step named "${SETTINGS_NODE}", which holds the values a person still owes (${names}); it has ${steps.length === 1 ? `"${steps[0]!.name}" (${steps[0]!.type})` : steps.length || "none"}. Create it with the code in settings.py, unchanged`];
  }
  const step = steps[0]!;
  const errors: string[] = [];
  const code = (str(step.raw.code) ?? "").replace(/\r\n/g, "\n");
  if (code !== settingsCode(settings).trim()) {
    const absent = settings.filter((s) => !code.includes(JSON.stringify(s.name)));
    errors.push(`"${SETTINGS_NODE}" doesn't hold settings.py as Greenware wrote it${absent.length ? ` (missing: ${absent.map((s) => s.name).join(", ")})` : ""}. Copy settings.py into the step unchanged: a value only a person has is never filled in by Build`);
  }

  const into = new Map<string, string[]>();
  const wire = (from: string | null, to: string | null) => {
    if (from && to) into.set(to, [...(into.get(to) ?? []), from]);
  };
  for (const n of nodes) {
    for (const e of Array.isArray(n.raw.incomingEdges) ? n.raw.incomingEdges : []) wire(edgeSource(e), n.id);
    for (const e of Array.isArray(n.raw.outgoingEdges) ? n.raw.outgoingEdges : []) wire(n.id, edgeTarget(e));
  }
  for (const e of Array.isArray(body?.summary?.edges) ? body.summary.edges : []) wire(edgeSource(e), edgeTarget(e));

  const reads = new Map(nodes.map((n) => [n.id, readsFrom(n.raw, step.id)]));
  const has = (id: string, output: string) => reads.get(id)!.has(output) || reads.get(id)!.has("$");
  for (const s of settings) {
    const readers = nodes.filter((n) => n.id !== step.id && has(n.id, s.name));
    for (const n of nodes) {
      const value = n.id === step.id ? null : madeUpValue(n.raw, s.name);
      if (value) errors.push(`"${n.name}" gives ${s.name} the value "${value.slice(0, 60)}". Only a person supplies ${s.name}: read it from "${SETTINGS_NODE}" ($.${s.name}) and type no value`);
    }
    if (!s.required) continue;
    if (!readers.length) {
      errors.push(`no step reads ${s.name} from "${SETTINGS_NODE}": pin $.${s.name} in the step that needs it, so an empty value holds the row instead of being worked around`);
      continue;
    }
    // A hold is a conditional that reads the reason: with those taken out, no path from the settings step may still reach a reader.
    const holds = new Set(nodes.filter((n) => nodeKind(n.type) === "conditional" && has(n.id, missingOutput(s.name))).map((n) => n.id));
    for (const reader of readers) {
      // Only code can act on the reason itself: a tool or an agent that pins it still runs.
      if (nodeKind(reader.type) === "code" && has(reader.id, missingOutput(s.name)) && usesReason(reader.raw, step.id, s.name)) continue;
      const seen = new Set<string>();
      const queue = [reader.id];
      let open = false;
      while (queue.length && !open) {
        for (const from of into.get(queue.pop()!) ?? []) {
          if (from === step.id) open = true;
          else if (!holds.has(from) && !seen.has(from)) {
            seen.add(from);
            queue.push(from);
          }
        }
      }
      if (open || !holds.size) {
        errors.push(`"${reader.name}" uses ${s.name} with nothing to hold a row while it is empty: ${nodeKind(reader.type) === "code" ? `also pin $.${missingOutput(s.name)} there and return held when it isn't empty, or` : ""} put a conditional on it before "${reader.name}", and end the row as held with that text as the reason`);
      }
    }
  }
  return errors;
}

/** A person's choice at Gate A, with the answers they can give. */
export interface Decision {
  id: string;
  question: string;
  options: Array<{ id: string; action: string; what: string }>;
  recommended: string;
}

/** What each answer to a Gate A decision means for this version of the plan. */
export const DECISION_ACTIONS = {
  approve: "works when the person approves this version as it stands",
  later: "a better answer the person can move to after go-live",
  replan: "needs a new version of the plan",
  reject: "means not approving this version",
  wait: "needs something done first",
} as const;

const DecisionShape = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/, "lowercase letters, digits, ., _ or -"),
  question: z.string().trim().min(1),
  options: z.array(z.object({
    id: z.string().trim().min(1),
    action: z.enum(Object.keys(DECISION_ACTIONS) as [keyof typeof DECISION_ACTIONS], { error: () => `action must be one of ${Object.entries(DECISION_ACTIONS).map(([k, v]) => `${k} (${v})`).join(", ")}` }),
    what: z.string().trim().min(1),
  })).min(1),
  recommended: z.string().trim().min(1),
});

export function decisions(raw: Raw | null): Decision[] {
  return list(raw?.decisions).flatMap((d) => {
    const r = DecisionShape.safeParse(d);
    return r.success ? [r.data] : [];
  });
}

const DECISION_EXAMPLE = '{"id":"watch-scope","question":"Who is watched?","options":[{"id":"all","action":"approve","what":"Watch everyone at customer accounts"},{"id":"champions","action":"later","what":"Load the champion list, then watch only champions"}],"recommended":"all"}';

/** Each Gate A decision needs a recommended answer that works on this very version of the plan. */
export function decisionErrors(raw: Raw | null): string[] {
  if (raw?.decisions === undefined) return [];
  if (!Array.isArray(raw.decisions)) return [`prereqs.json: decisions must be an array, e.g. [${DECISION_EXAMPLE}]`];
  const seen = new Set<string>();
  return raw.decisions.flatMap((d, i) => {
    const parsed = DecisionShape.safeParse(d);
    if (!parsed.success) return [`prereqs.json: decisions[${i}]: ${parsed.error.issues.map((x) => `${x.path.join(".") || "entry"}: ${x.message}`).join("; ")}. Example: ${DECISION_EXAMPLE}`];
    const { id, options, recommended } = parsed.data;
    if (seen.has(id)) return [`prereqs.json: two decisions have id "${id}"`];
    seen.add(id);
    const pick = options.find((o) => o.id === recommended);
    if (!pick) return [`prereqs.json: decision ${id} recommends "${recommended}", which isn't one of its options (${options.map((o) => o.id).join(", ")})`];
    if (pick.action === "approve") return [];
    return [`prereqs.json: decision ${id} recommends "${recommended}", whose action is ${pick.action} (${DECISION_ACTIONS[pick.action]}). The recommended answer must work when the person approves this version: plan a workable default, recommend that option with action "approve", and keep "${recommended}" as an option with action "later"`];
  });
}

const DECISIONS_TITLE = "# Decisions at Gate A";
const NEEDS_RULING = "needs-ruling.md";
/** Where the engine keeps all the planner wrote to needs-ruling.md itself. */
export const PLANNER_FILE = "planner-questions.md";
type PlanAsks = NonNullable<PlayState["planAsks"]>;

const ASIDE = "The planner also wrote this.";
const asideAsks = (decided: number) => `Is everything in it settled by ${decided ? "the decisions above" : "the plan as it stands"}, or what should happen?`;
/** More than a person reads at a gate; the rest stays in PLANNER_FILE. */
const ASIDE_CHARS = 10_000;
const ASIDE_LINES = 300;

/** The planner's own text as a quote: with every line marked, nothing in it can add a heading, a number or a ruling to what it stands in. */
export function quotedAside(aside: string, indent = ""): string {
  const shown = aside.split("\n").slice(0, ASIDE_LINES).join("\n").slice(0, ASIDE_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  const left = aside.length - shown.length;
  return [...shown.split("\n").map((l) => `${indent}> ${l}`.trimEnd()), ...(left > 0 ? [`${indent}Cut here: ${left} more characters. All of it is in ${PLANNER_FILE}.`] : [])].join("\n");
}

/** The one question the planner's own text makes at Gate A, as needs-ruling.md puts it. */
const asideBlock = (aside: string, decided: number) => `**${ASIDE} ${asideAsks(decided)}**\n${quotedAside(aside, "   ")}`;

/** needs-ruling.md's questions as this version of the plan makes them, each one paragraph, without its number. */
function rulingBlocks(dir: string, aside: string | undefined): string[] {
  const asked = decisions(rawPrereqs(dir)).map((d) => {
    const pick = d.options.find((o) => o.id === d.recommended);
    const rest = d.options.filter((o) => o !== pick);
    return [
      `**${oneLineOf(d.question)}** (\`${d.id}\`)`,
      ...rest.map((o) => `   ${o.action === "later" ? "Later, after go-live:" : o.action === "approve" ? "Or, in this version:" : "Instead, with a new plan:"} ${oneLineOf(o.what)}`),
      // Last, because Gate A takes everything after it as the recommendation (open-decisions.ts).
      ...(pick ? [`   **Recommended:** ${oneLineOf(pick.what)}`] : []),
    ].join("\n");
  });
  return aside ? [...asked, asideBlock(aside, asked.length)] : asked;
}

/**
 * needs-ruling.md taken apart: the decisions, which are read as questions, and the item about the planner's own text,
 * which never is. The item is added when the file has lost it: the signed state says what was put aside.
 */
export function rulingParts(dir: string, text: string, aside: string | undefined): { decided: string; item: { name: string; question: string; block: string } | null } {
  if (!aside) return { decided: text, item: null };
  const at = [...text.matchAll(/^(\d+)\. \*\*The planner also wrote this\./gm)].at(-1);
  const count = decisions(rawPrereqs(dir)).length;
  const kept = at && text.includes(quotedAside(aside, "   ")) ? at : null;
  return {
    decided: (kept ? text.slice(0, kept.index) : text).trim().replace(new RegExp(`^${DECISIONS_TITLE}$`), ""),
    item: { name: kept?.[1] ?? String(count + 1), question: `The planner also wrote what is in ${PLANNER_FILE}. ${asideAsks(count)}`, block: kept ? text.slice(kept.index) : `${count + 1}. ${asideBlock(aside, count)}` },
  };
}

const hashOf = (block: string) => sha256([block]);
/** Safe to print, with every line and word where the planner put it; only runs of blank lines are shortened. */
const printable = (text: string) => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((l) => visible(l.replaceAll("\t", "  ")).trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
/** Nothing is judged from what the planner's text says, except that it is empty or this one line. */
const NOTHING = /^\s*(?:none|nothing to rule on)\.?\s*$/i;
const wrote = (text: string) => (NOTHING.test(printable(text)) ? "" : printable(text));

/** What needs-ruling.md holds that Greenware didn't write: all of a file with nothing of Greenware's in it, else each paragraph Greenware didn't write as it stands. */
function plannersOwn(dir: string, text: string, kept: PlanAsks | null | undefined): string {
  const known = new Set([...(kept?.wrote ?? []), ...rulingBlocks(dir, kept?.aside).map(hashOf)]);
  const all = text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/);
  const own = all.filter((x) => !known.has(hashOf(x.trim().replace(/^\d+\. (?=\*\*)/, ""))));
  return own.length === all.length ? wrote(text) : printable(own.filter((x) => x.trim() !== DECISIONS_TITLE).join("\n\n"));
}

/**
 * All the planner has written for the person outside `decisions`, in needs-ruling.md or PLANNER_FILE, with what was put
 * aside before; undefined when it wrote nothing. It only reads: the caller signs the answer into the state first, so a
 * run killed before the files are written loses nothing.
 */
export function putAside(dir: string, kept?: PlanAsks | null): string | undefined {
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const holds = (a: string, b: string) => `\n${a}\n`.includes(`\n${b}\n`);
  let aside = kept?.aside ?? "";
  for (const text of [wrote(read(PLANNER_FILE)), plannersOwn(dir, read(NEEDS_RULING), kept)]) {
    if (!text || holds(aside, text)) continue;
    aside = !aside || holds(text, aside) ? text : `${aside}\n\n---\n\n${text}`;
  }
  return aside || undefined;
}

/**
 * Write needs-ruling.md from the plan's decisions, so the person reads exactly what the engine checked, and last, word
 * for word, what the planner wrote itself. `wrote` says what Greenware wrote there last: that is always replaced,
 * however the plan has changed since.
 */
export function renderDecisions(dir: string, kept?: PlanAsks | null): PlanAsks {
  const aside = kept?.aside;
  const blocks = rulingBlocks(dir, aside);
  const put = (name: string, text: string) => (text ? writeAtomic(join(dir, name), text) : rmSync(join(dir, name), { force: true }));
  put(PLANNER_FILE, aside ? `${aside}\n` : "");
  put(NEEDS_RULING, blocks.length ? `${DECISIONS_TITLE}\n\n${blocks.map((x, i) => `${i + 1}. ${x}`).join("\n\n")}\n` : "");
  return { wrote: blocks.map(hashOf), ...(aside ? { aside } : {}) };
}

const ASK_THEM = `Put every question in it into prereqs.json "decisions", each with a recommended answer that works if the person approves. Leave both files alone. The person is shown the text at Gate A as well, and asked whether your decisions settle all of it. Example of a decision: ${DECISION_EXAMPLE}`;
/** What an attempt that wrote the file is told. There is nothing for it to delete or undo. */
export const PLANNER_WROTE = `you wrote ${NEEDS_RULING} yourself. Greenware writes that file, and has put your text in ${PLANNER_FILE}. ${ASK_THEM}`;
/** The planner's own text, for the next Plan attempt. */
export const asidePrompt = (aside: string | undefined): string => (aside ? `\n\n## What an earlier attempt wrote to ${NEEDS_RULING} itself\n\nGreenware writes that file, and keeps this text in ${PLANNER_FILE}. ${ASK_THEM}\n\n${quotedAside(aside)}\n` : "");

const TODO_FIX = 'Set neededBy "launch". If the workflow needs a value from it, add "setting":{"name":"fallback_owner_id","where":"<where the person finds it>","kind":"id"}: Build leaves it empty and holds the rows that reach it';

function todoErrors(raw: Raw): string[] {
  const errors: string[] = [];
  const names = new Map<string, string>();
  const signals = engineSignals(raw);
  for (const entry of list(raw.external)) {
    const key = str(entry.key) ?? "?";
    const at = `prereqs.json: to-do ${key}`;
    const neededBy = str(entry.neededBy);
    if ((neededBy === "build" || neededBy === "gate_a") && !signals.has(key)) {
      const why = reasonProblem(str(entry.reason), str(entry.connection)?.toLowerCase());
      if (/^signal[._-]/.test(key) && listensToSignal(raw)) {
        errors.push(`${at}: a signal the workflow listens to never waits for a person. Add its create to "signals" with key "${key}", and the engine makes it, paused, before Build`);
      } else if (why || neededBy === "gate_a") {
        errors.push(`${at} says neededBy "${neededBy}", but ${why ?? "nothing is due before the person approves the plan"}. ${TODO_FIX}. Only these stop Build, with neededBy "build" and "reason": ${Object.entries(BUILD_REASONS).map(([k, v]) => `${k} (${v})`).join("; ")}`);
      }
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") errors.push(`${at}: required is true or false`);
    if (entry.setting === undefined) continue;
    const s = entry.setting;
    if (!isRecord(s)) {
      errors.push(`${at}: setting must be an object like {"name":"fallback_owner_id","where":"Salesforce > Setup > Users > the person's page","kind":"id"}`);
      continue;
    }
    const name = str(s.name) ?? "";
    if (!SETTING_NAME.test(name) || name.endsWith("_missing")) errors.push(`${at}: setting.name must be lowercase letters, digits and _ (not ending in _missing), e.g. fallback_owner_id; got ${JSON.stringify(s.name ?? null)}`);
    else if (names.has(name)) errors.push(`${at}: setting ${name} is already owed by ${names.get(name)}; one to-do per value`);
    names.set(name, key);
    if (CREDENTIAL.test(name)) errors.push(`${at}: ${name} is a credential, and a setting's value is written into the workflow for anyone to read. Use the app's own connection in Clay; if Clay has none, make this to-do neededBy "build" with "reason":"connection_missing" and no setting`);
    if (!str(s.where)) errors.push(`${at}: setting.where must say where the person finds the value`);
    if (!SETTING_KINDS.some((k) => k === s.kind)) errors.push(`${at}: setting.kind must be one of ${SETTING_KINDS.join(", ")}; got ${JSON.stringify(s.kind ?? null)}`);
    const filled = ["value", "default", "example", "placeholder"].filter((k) => s[k] !== undefined && s[k] !== null && s[k] !== "");
    if (filled.length) errors.push(`${at}: setting has ${filled.join(" and ")}. Only the person supplies ${name || "it"}: leave the value out`);
    if (signals.has(key)) errors.push(`${at}: the engine creates this signal, so it owes no setting`);
  }
  return errors;
}

/**
 * What a new plan must get right about what a person owes and decides. Run when Plan finishes, never at Gate A: a
 * plan written before these rules is read leniently (dueBy) and never fails on them.
 */
export function openPlanErrors(dir: string): string[] {
  const raw = rawPrereqs(dir);
  if (!raw) return [];
  const errors = [...todoErrors(raw), ...decisionErrors(raw)];
  const owed = openTodos(raw).filter((x) => x.setting);
  if (owed.length && existsSync(join(dir, "plan.md"))) {
    const node = planGraph(dir)?.graph.nodes.find((n) => n.name === SETTINGS_NODE);
    if (!node || nodeKind(node.type) !== "code") {
      errors.push(`plan.md: a person still owes ${owed.map((x) => x.setting!.name).join(", ")}, so the ## Graph table needs the step that holds them, before any step that reads one: | ${SETTINGS_NODE} | code | <next node> |`);
    }
  }
  const golive = join(dir, GOLIVE_FILE);
  if (existsSync(golive) && parseGoLive(readFileSync(golive, "utf8")).edits.some((e) => e.target.kind === "node" && e.target.name === SETTINGS_NODE)) {
    errors.push(`${GOLIVE_FILE}: no edit may touch "${SETTINGS_NODE}". Its values come from the person (gw todo done), never from the plan`);
  }
  return errors;
}
